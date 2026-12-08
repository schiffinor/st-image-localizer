// Pure helpers for finding and rewriting media references in card text.
// No SillyTavern imports, so this module runs (and is tested) under plain Node.
//
// The core idea: never re-format the author's markup. We locate the exact
// character span of every media URL (markdown, HTML attributes, CSS url()),
// then splice replacements into those spans only. Markdown stays markdown,
// <img style="..."> keeps every attribute, CSS keeps its quoting.

// File extensions we treat as "obviously media" for contexts that may also
// point at web pages (plain links, <a href>, markdown reference definitions).
const MEDIA_EXT_RE = /\.(?:png|apng|jpe?g|jfif|gif|webp|avif|bmp|svg|ico|mp4|m4v|webm|mov|ogv|mp3|m4a|ogg|oga|wav|flac)$/i;

// Balanced brackets one level deep, so `![a [b] c](x)` and the outer link of
// `[![alt](img)](link)` both parse.
const BRACKETS = String.raw`\[(?:[^\[\]\\]|\\.|\[(?:[^\[\]\\]|\\.)*\])*\]`;
// SillyTavern's showdown accepts spaces/tabs between `]` and `(`:
// `![alt] (url)` renders like `![alt](url)`. The gap is captured so it can be
// normalized away.
const GAP = String.raw`(?<gap>[ \t]*)`;
// Markdown destination: <angle form> or a bare run with one level of balanced
// parens (wiki-style `File_(1).png`), then showdown's optional `=WxH` size
// (parseImgDimensions is on in ST), then an optional title.
const DEST = String.raw`\(\s*(?:<(?<a>[^<>\n]+)>|(?<b>(?:[^\s()\\]|\\.|\((?:[^\s()\\]|\\.)*\))+))(?:\s+=[*\d]+[A-Za-z%]{0,4}x[*\d]+[A-Za-z%]{0,4})?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)`;

const MD_IMAGE_RE = new RegExp('!' + BRACKETS + GAP + DEST, 'gd');
const MD_LINK_RE = new RegExp('(?<!!)' + BRACKETS + GAP + DEST, 'gd');
const MD_REF_USE_RE = /!\[([^\]\n]*)\](?:\[([^\]\n]*)\])?/g;
const MD_REF_DEF_RE = /^[ \t]{0,3}\[(?<id>[^\]\n]+)\]:[ \t]*(?:<(?<a>[^<>\n]+)>|(?<b>\S+))/gmd;

const TAG_RE = /<(?<name>[a-zA-Z][\w:-]*)(?<attrs>(?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*\/?>/gd;
const ATTR_RE = /(?<n>[^\s"'>\/=]+)(?:\s*=\s*(?:"(?<dq>[^"]*)"|'(?<sq>[^']*)'|(?<uq>[^\s"'=<>`]+)))?/gd;

// CSS url(...) in style attributes, <style> blocks or loose CSS. The &quot;
// form appears when CSS sits inside a double-quoted HTML attribute.
const CSS_URL_RE = /url\(\s*(?:"(?<dq>[^"]*)"|'(?<sq>[^']*)'|&quot;(?<eq>.*?)&quot;|(?<uq>[^)'"\s]*))\s*\)/gid;
const CSS_IMAGE_SET_RE = /image-set\((?<args>[^)]*)\)/gid;
const CSS_STRING_RE = /"(?<dq>[^"]*)"|'(?<sq>[^']*)'/gd;

// Code is shown as text, not rendered, so leave it alone.
const FENCED_CODE_RE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[`~]*[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /(`+)(?!`)[^\n]*?[^`\n]\1(?!`)|`[^`\n]`/g;

// Which tag/attribute pairs carry media. src on <script>/<iframe> is not media.
const SRC_TAGS = new Set(['img', 'source', 'video', 'audio', 'input', 'embed', 'image']);
const SRC_ATTRS = new Set(['src', 'data-src', 'data-original', 'data-lazy-src', 'lowsrc']);
const SRCSET_ATTRS = new Set(['srcset', 'data-srcset', 'imagesrcset']);
const SVG_HREF_TAGS = new Set(['image', 'use', 'feimage']);

const ENTITY_MAP = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', '#39': "'" };

/**
 * Decode the handful of HTML entities that show up inside attribute URLs.
 * @param {string} s
 * @returns {string}
 */
export function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
        const k = e.toLowerCase();
        if (k[0] === '#') {
            const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : m;
        }
        return ENTITY_MAP[k] ?? m;
    });
}

/**
 * Is this a remote URL we can download? Accepts http(s) and protocol-relative.
 * @param {string} url
 */
export function isRemote(url) {
    return /^(?:https?:)?\/\/[^/\s]/i.test(url);
}

/**
 * Absolute, fetchable form of a remote URL (protocol-relative -> https).
 * @param {string} url
 */
export function toFetchUrl(url) {
    return url.startsWith('//') ? 'https:' + url : url;
}

/**
 * Does the URL's path end in a media file extension?
 * @param {string} url
 */
export function looksLikeMedia(url) {
    const path = url.replace(/[?#].*$/, '');
    return MEDIA_EXT_RE.test(path);
}

/**
 * Collect [start, end) ranges of code blocks and inline code.
 * @param {string} text
 * @returns {Array<[number, number]>}
 */
function codeRanges(text) {
    const ranges = [];
    for (const m of text.matchAll(FENCED_CODE_RE)) ranges.push([m.index, m.index + m[0].length]);
    for (const m of text.matchAll(INLINE_CODE_RE)) {
        const s = m.index, e = s + m[0].length;
        if (!ranges.some(([a, b]) => s >= a && e <= b)) ranges.push([s, e]);
    }
    return ranges;
}

/**
 * @typedef {object} MediaRef
 * @property {number} start  offset of the URL in the text
 * @property {number} end    end offset (exclusive)
 * @property {string} raw    text.slice(start, end), exactly as written
 * @property {string} url    decoded URL (entities resolved, angle brackets removed)
 * @property {string} kind   'markdown' | 'html' | 'css'
 */

/**
 * Find every media URL in a block of text, with its exact span.
 *
 * Covers markdown images (inline and reference style, nested inside links),
 * links that point straight at media files, HTML media attributes (src, srcset,
 * poster, background, SVG href, ...) on any tag order, and CSS url()/image-set()
 * anywhere (style attributes, <style> blocks). Code blocks and inline code are
 * skipped. Overlapping matches are resolved in favor of the earliest/longest.
 *
 * @param {string} text
 * @param {{remoteOnly?: boolean}} [opts] remoteOnly (default true) drops local/data: refs
 * @returns {MediaRef[]}
 */
export function findMediaRefs(text, { remoteOnly = true } = {}) {
    if (typeof text !== 'string' || !text) return [];

    const skip = codeRanges(text);
    const inCode = (pos) => skip.some(([a, b]) => pos >= a && pos < b);
    const refs = [];

    const add = (start, raw, kind, mustLookLikeMedia = false) => {
        if (!raw || inCode(start)) return;
        const url = decodeEntities(raw.trim());
        if (/^data:/i.test(url)) return;
        if (remoteOnly && !isRemote(url)) return;
        if (mustLookLikeMedia && !looksLikeMedia(url)) return;
        const lead = raw.length - raw.trimStart().length;
        const trimmed = raw.trim();
        refs.push({ start: start + lead, end: start + lead + trimmed.length, raw: trimmed, url, kind });
    };
    const addGroup = (m, kind, mustLookLikeMedia = false) => {
        for (const g of ['a', 'b', 'dq', 'sq', 'eq', 'uq']) {
            const span = m.indices.groups?.[g];
            if (span) { add(span[0], m.groups[g], kind, mustLookLikeMedia); return; }
        }
    };

    // Markdown
    for (const m of text.matchAll(MD_IMAGE_RE)) addGroup(m, 'markdown');
    for (const m of text.matchAll(MD_LINK_RE)) addGroup(m, 'markdown', true);

    const imageRefIds = new Set();
    for (const m of text.matchAll(MD_REF_USE_RE)) {
        imageRefIds.add(((m[2] || m[1]) ?? '').trim().toLowerCase());
    }
    for (const m of text.matchAll(MD_REF_DEF_RE)) {
        const used = imageRefIds.has(m.groups.id.trim().toLowerCase());
        addGroup(m, 'markdown', !used);
    }

    // HTML
    for (const tag of text.matchAll(TAG_RE)) {
        const name = tag.groups.name.toLowerCase();
        const attrsStart = tag.indices.groups.attrs[0];
        for (const a of tag.groups.attrs.matchAll(ATTR_RE)) {
            const attr = a.groups.n.toLowerCase();
            const g = ['dq', 'sq', 'uq'].find(k => a.groups[k] !== undefined);
            if (!g) continue;
            const value = a.groups[g];
            const valueStart = attrsStart + a.indices.groups[g][0];

            if (SRC_ATTRS.has(attr) && (SRC_TAGS.has(name) || attr !== 'src')) {
                add(valueStart, value, 'html');
            } else if (attr === 'poster' || attr === 'background') {
                add(valueStart, value, 'html');
            } else if (SRCSET_ATTRS.has(attr)) {
                // "url 1x, url2 600w" -- each candidate URL is its own span
                for (const c of value.matchAll(/[^\s,][^\s]*/g)) {
                    const token = c[0].replace(/,$/, '');
                    if (/^\d+(?:\.\d+)?[wx]$/i.test(token)) continue;
                    add(valueStart + c.index, token, 'html');
                }
            } else if (attr === 'href' || attr === 'xlink:href') {
                add(valueStart, value, 'html', !SVG_HREF_TAGS.has(name));
            }
        }
    }

    // CSS
    for (const m of text.matchAll(CSS_URL_RE)) addGroup(m, 'css');
    for (const m of text.matchAll(CSS_IMAGE_SET_RE)) {
        const argsStart = m.indices.groups.args[0];
        for (const s of m.groups.args.matchAll(CSS_STRING_RE)) {
            const g = s.groups.dq !== undefined ? 'dq' : 'sq';
            add(argsStart + s.indices.groups[g][0], s.groups[g], 'css');
        }
    }

    // Sort, then drop duplicates/overlaps (e.g. a URL matched both as a
    // markdown image and as the destination of its enclosing link).
    refs.sort((x, y) => x.start - y.start || y.end - x.end);
    const out = [];
    for (const r of refs) {
        const prev = out[out.length - 1];
        if (prev && r.start < prev.end) continue;
        out.push(r);
    }
    return out;
}

/**
 * Replace media URL spans in `text`. `replacer` gets each ref and returns the
 * new URL text, or undefined/null to leave it unchanged.
 *
 * @param {string} text
 * @param {(ref: MediaRef) => string|undefined|null} replacer
 * @param {{remoteOnly?: boolean}} [opts]
 * @returns {string}
 */
export function rewriteMediaRefs(text, replacer, opts) {
    const refs = findMediaRefs(text, opts);
    if (!refs.length) return text;
    let out = '';
    let last = 0;
    for (const ref of refs) {
        const next = replacer(ref);
        if (next == null || next === ref.raw) continue;
        out += text.slice(last, ref.start) + next;
        last = ref.end;
    }
    return last === 0 ? text : out + text.slice(last);
}

/**
 * Regularize `![alt] (url)` to `![alt](url)`: drop the spaces/tabs between `]`
 * and `(` of markdown images, and of links whose target is a media file (the
 * same links findMediaRefs picks up). Code is left alone.
 *
 * @param {string} text
 * @returns {string}
 */
export function normalizeMarkdownSpacing(text) {
    if (typeof text !== 'string' || !/\][ \t]+\(/.test(text)) return text;
    const skip = codeRanges(text);
    const inCode = (pos) => skip.some(([a, b]) => pos >= a && pos < b);
    const gaps = new Map();
    const collect = (re, isImage) => {
        for (const m of text.matchAll(re)) {
            const [s, e] = m.indices.groups.gap;
            if (s === e || inCode(m.index)) continue;
            const url = decodeEntities((m.groups.a ?? m.groups.b).trim());
            if (isImage || looksLikeMedia(url)) gaps.set(s, e);
        }
    };
    collect(MD_IMAGE_RE, true);
    collect(MD_LINK_RE, false);
    if (!gaps.size) return text;
    let out = '';
    let last = 0;
    for (const [s, e] of [...gaps].sort((x, y) => x[0] - y[0])) {
        out += text.slice(last, s);
        last = e;
    }
    return out + text.slice(last);
}

/**
 * Map every string in a JSON-like value, returning a new value (input untouched).
 * Keys in `skipKeys` are copied as-is.
 *
 * @param {*} value
 * @param {(s: string) => string} fn
 * @param {Set<string>} [skipKeys]
 * @returns {*}
 */
export function mapStrings(value, fn, skipKeys = new Set()) {
    if (typeof value === 'string') return fn(value);
    if (Array.isArray(value)) return value.map(v => mapStrings(v, fn, skipKeys));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            out[k] = skipKeys.has(k) ? v : mapStrings(v, fn, skipKeys);
        }
        return out;
    }
    return value;
}

/**
 * Map every string inside an object/array IN PLACE (keeps object identity, for
 * live state such as chat messages that other code holds references to).
 *
 * @param {object|Array} value
 * @param {(s: string) => string} fn
 * @returns {number} how many strings changed
 */
export function mapStringsInPlace(value, fn) {
    let changed = 0;
    if (!value || typeof value !== 'object') return 0;
    for (const k of Object.keys(value)) {
        const v = value[k];
        if (typeof v === 'string') {
            const next = fn(v);
            if (next !== v) { value[k] = next; changed++; }
        } else if (v && typeof v === 'object') {
            changed += mapStringsInPlace(v, fn);
        }
    }
    return changed;
}

/**
 * Visit every string in a JSON-like value.
 * @param {*} value
 * @param {(s: string) => void} fn
 * @param {Set<string>} [skipKeys]
 */
export function forEachString(value, fn, skipKeys = new Set()) {
    mapStrings(value, (s) => { fn(s); return s; }, skipKeys);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Minimal patch turning `before` into `after`, shaped for SillyTavern's
 * /api/characters/merge-attributes (deep-merges objects, replaces arrays and
 * scalars). Returns undefined when nothing changed.
 *
 * @param {*} before
 * @param {*} after
 * @returns {*}
 */
export function diffForMerge(before, after) {
    if (isPlainObject(before) && isPlainObject(after)) {
        const patch = {};
        for (const k of Object.keys(after)) {
            const d = diffForMerge(before[k], after[k]);
            if (d !== undefined) patch[k] = d;
        }
        return Object.keys(patch).length ? patch : undefined;
    }
    return JSON.stringify(before) === JSON.stringify(after) ? undefined : after;
}

/**
 * Comparison key for local image paths that tolerates the ways they get mangled
 * (underscores stripped or collapsed, spaces vs %20, case).
 * @param {string} path
 */
export function squashPath(path) {
    return decodeEntities(path).replace(/%20|[\s_]/g, '').toLowerCase();
}
