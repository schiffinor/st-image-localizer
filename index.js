import {
    chat,
    getRequestHeaders,
    saveChatConditional,
    select_selected_character,
    updateMessageBlock,
} from "../../../../script.js";

import {SlashCommand} from '../../../slash-commands/SlashCommand.js';
import {SlashCommandNamedArgument, ARGUMENT_TYPE} from '../../../slash-commands/SlashCommandArgument.js';
import {SlashCommandParser} from '../../../slash-commands/SlashCommandParser.js';

import {
    diffForMerge,
    findMediaRefs,
    forEachString,
    mapStrings,
    mapStringsInPlace,
    normalizeMarkdownSpacing,
    rewriteMediaRefs,
    squashPath,
} from './extract.js';

/**
 * SillyTavern extension: st-image-localizer
 *
 * /li (aka /localizeimages, /locimg):
 *  1. reads the current character's raw card JSON
 *  2. finds every remote media URL in EVERY string field of the card
 *     (markdown, nested markdown links, HTML attributes, srcset, CSS url(), ...)
 *  3. has the server plugin download each one into
 *         public/user/images/<Char_Name>/<avatar number>/<n>.<ext>
 *     (served at /user/images/...), deduplicating identical files
 *  4. splices the local paths into the exact URL spans -- markup is untouched
 *     (except that `![alt] (url)` is regularized to `![alt](url)`)
 *  5. saves only the changed fields via /api/characters/merge-attributes
 *  6. refreshes the character in memory and in the editor, and fixes up the
 *     open chat: remote URLs become local, and local image paths that got
 *     mangled (e.g. underscores stripped) are pointed back at the real file
 */

const PLUGIN_URL = "/api/plugins/st-image-localizer/fetch-image";
const LOG = "[localizeImages]";
const CONCURRENCY = 4;

// Card keys that are never prose: copying them through untouched keeps us from
// rewriting regex patterns or bookkeeping fields.
const SKIP_KEYS = new Set(["json_data", "avatar", "chat", "create_date", "findRegex", "trimStrings"]);

// ----- helpers ---------------------------------------------------------------

async function postJson(url, body) {
    const res = await fetch(url, {
        method: "POST",
        headers: getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        let message = text;
        try { message = JSON.parse(text).error ?? text; } catch { /* plain text */ }
        throw Object.assign(new Error(message || `HTTP ${res.status}`), { status: res.status });
    }
    return res;
}

/**
 * Run `fn` over `items` with at most `limit` in flight. Results keep input order.
 */
async function mapPool(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            results[i] = await fn(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/**
 * Folder segments for a character: ["Char_Name"] or ["Char_Name", "2"] where 2
 * is the number SillyTavern appended to the avatar file ("Char Name2.png").
 * Matches the layout of images localized by earlier versions, except that
 * leading/trailing underscores are trimmed: SillyTavern's markdown italics
 * pass (showdown-underscore.js) runs over rendered HTML and turns
 * "/_Name_/" inside src attributes into "/<em>Name</em>/", breaking the image.
 */
function folderFor(charName, avatar) {
    const avatarName = avatar.replace(/\.[^.]+$/, "");
    const charNumber = avatarName.replace(charName, "").replace(/[^0-9]/g, "");
    const safeChar = charName.replace(/[^a-z0-9_-]/gi, "_").replace(/^_+|_+$/g, "") || "Unknown";
    return charNumber ? [safeChar, charNumber] : [safeChar];
}

/**
 * Remote URLs in the card, in order of first appearance.
 */
function collectRemoteUrls(card) {
    const urls = new Set();
    forEachString(card, (s) => findMediaRefs(s).forEach(r => urls.add(r.url)), SKIP_KEYS);
    return [...urls];
}

/**
 * Every local /user/images path referenced by the card, keyed by squashPath()
 * so mangled variants can be matched back. Ambiguous keys map to null.
 */
function collectLocalPaths(card) {
    const byKey = new Map();
    forEachString(card, (s) => {
        for (const r of findMediaRefs(s, { remoteOnly: false })) {
            if (!r.url.startsWith("/user/images/")) continue;
            const key = squashPath(r.url);
            const prev = byKey.get(key);
            byKey.set(key, prev === undefined || prev === r.url ? r.url : null);
        }
    }, SKIP_KEYS);
    return byKey;
}

/**
 * Build the replacer used for both the card and chat messages: remote URLs go
 * to their downloaded copy; broken local /user/images paths go to the real
 * path they were mangled from.
 */
function makeReplacer(urlMap, localPaths) {
    return (ref) => {
        const local = urlMap.get(ref.url);
        if (local) return local;
        if (!ref.url.startsWith("/user/images/")) return null;
        const real = localPaths.get(squashPath(ref.url));
        return real && real !== ref.url ? real : null;
    };
}

// ----- steps -----------------------------------------------------------------

async function downloadAll(urls, dir) {
    const urlMap = new Map();
    const failed = [];
    let reused = 0;

    await mapPool(urls, CONCURRENCY, async (url, index) => {
        try {
            const res = await postJson(PLUGIN_URL, { url, dir, index });
            const out = await res.json();
            urlMap.set(url, out.path);
            if (out.reused) reused++;
        } catch (err) {
            if (err.status === 404) {
                throw new Error("Server plugin endpoint not found. Copy server/st-image-localizer.js into SillyTavern/plugins, enable server plugins, and restart SillyTavern.");
            }
            console.warn(LOG, "Failed:", url, err.message);
            failed.push({ url, error: err.message });
        }
    });

    return { urlMap, failed, reused };
}

async function saveCard(avatar, before, after) {
    const patch = diffForMerge(before, after);
    if (!patch) return 0;
    await postJson("/api/characters/merge-attributes", { avatar, ...patch });
    return Object.keys(patch).length;
}

/**
 * Re-read the character so memory and the open editor show the saved card.
 * (Never re-submit the editor form here: it may still hold the old text and
 * would overwrite what we just saved.)
 */
async function refreshCharacter(context, chid, avatar) {
    await context.getOneCharacter(avatar);
    if (String(context.characterId) === String(chid) && $("#form_create").attr("actiontype") === "editcharacter") {
        select_selected_character(chid, { switchMenu: false });
    }
}

/**
 * Apply the replacer to every string of every message in the open chat: the
 * text, swipes, and anything extensions keep alongside (e.g. continue history).
 * @returns {number} messages changed
 */
async function fixOpenChat(replacer) {
    const rewrite = (s) => rewriteMediaRefs(normalizeMarkdownSpacing(s), replacer, { remoteOnly: false });
    let changed = 0;
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (msg && mapStringsInPlace(msg, rewrite)) {
            changed++;
            updateMessageBlock(i, msg);
        }
    }
    if (changed) await saveChatConditional();
    return changed;
}

// ----- main ------------------------------------------------------------------

/**
 * Localize all media in the current character card (and fix the open chat).
 *
 * @param {{dry?: boolean}} [opts] dry: only report what would be downloaded
 * @returns {Promise<number>} 1 = something changed, 0 = nothing to do, -1 = failure
 */
async function localizeImages({ dry = false } = {}) {
    const context = SillyTavern.getContext();
    const chid = context.characterId;
    const char = chid == null ? null : context.characters[chid];
    if (!char) {
        toastr.warning("Select a character first.", "Image Localizer");
        return -1;
    }

    const avatar = char.avatar;
    const charName = char.data?.name || char.name || "Unknown";

    try {
        const card = await (await postJson("/api/characters/get", { avatar_url: avatar, format: "json" })).json();
        const urls = collectRemoteUrls(card);
        console.log(LOG, `Found ${urls.length} remote media URL(s)`, urls);

        if (dry) {
            toastr.info(urls.length ? `${urls.length} remote file(s) would be localized. See the browser console for the list.` : "No remote media in this card.", "Image Localizer");
            return urls.length ? 1 : 0;
        }

        let urlMap = new Map(), failed = [], reused = 0;
        if (urls.length) {
            toastr.info(`Downloading ${urls.length} file(s)...`, "Image Localizer", { timeOut: 2500 });
            ({ urlMap, failed, reused } = await downloadAll(urls, folderFor(charName, avatar)));
        }

        // Rewrite the card, then fix the chat against the card's final local paths.
        const replaceRemote = (ref) => urlMap.get(ref.url) ?? null;
        const updated = mapStrings(card, (s) => rewriteMediaRefs(normalizeMarkdownSpacing(s), replaceRemote), SKIP_KEYS);
        const fields = await saveCard(avatar, card, updated);
        if (fields) await refreshCharacter(context, chid, avatar);

        const fixedMessages = await fixOpenChat(makeReplacer(urlMap, collectLocalPaths(updated)));

        const parts = [];
        if (urlMap.size) parts.push(`${urlMap.size} file(s) localized${reused ? ` (${reused} already on disk)` : ""}`);
        if (fields) parts.push(`${fields} card field(s) updated`);
        if (fixedMessages) parts.push(`${fixedMessages} chat message(s) fixed`);
        if (failed.length) {
            console.warn(LOG, "Failed downloads:", failed);
            toastr.warning(`${failed.length} file(s) could not be downloaded and were left as remote links. See the console for details.`, "Image Localizer");
        }
        if (!parts.length) {
            if (!failed.length) toastr.info("Nothing to localize: no remote media, and the chat is already consistent.", "Image Localizer");
            return failed.length ? -1 : 0;
        }
        toastr.success(parts.join(", ") + ".", "Image Localizer");
        return 1;
    } catch (err) {
        console.error(LOG, err);
        toastr.error(err.message, "Image Localizer");
        return -1;
    }
}

// ----- slash command ---------------------------------------------------------

SlashCommandParser.addCommandObject(SlashCommand.fromProps({
    name: "localizeimages",
    aliases: ["locimg", "li"],
    helpString:
        "Downloads every remote image/video/audio in the current character card (all fields: markdown, HTML, CSS) " +
        "to /user/images, rewrites the links in place, and fixes links in the open chat. " +
        "<code>dry=true</code> only lists what would be downloaded.",
    returns: "1 = changed, 0 = nothing to do, -1 = failure",
    namedArgumentList: [
        SlashCommandNamedArgument.fromProps({
            name: "dry",
            description: "only report what would be localized",
            typeList: [ARGUMENT_TYPE.BOOLEAN],
            defaultValue: "false",
        }),
    ],
    unnamedArgumentList: [],
    callback: async (args) => String(await localizeImages({ dry: String(args?.dry) === "true" })),
}));
