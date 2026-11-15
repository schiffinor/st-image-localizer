// Server plugin for the st-image-localizer extension (CommonJS).
// Install: copy this file to <SillyTavern>/plugins/st-image-localizer.js and set
// `enableServerPlugins: true` in config.yaml, then restart SillyTavern.
//
// POST /api/plugins/st-image-localizer/fetch-image
//   { url, dir: ["Char_Name", "2"], index: 0 }
//   -> { path: "/user/images/Char_Name/2/0.png", reused: false }
//
// The server downloads the file itself, so the bytes never round-trip through
// the browser (no CORS proxy, no base64), verifies by magic bytes that it is
// really media (not an HTML error page), and reuses an identical file that is
// already in the folder instead of writing a duplicate.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Images live in <SillyTavern>/public/user/images, served at /user/images.
const IMAGES_ROOT = path.resolve(__dirname, '..', 'public', 'user', 'images');
const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Identify a media file from its leading bytes.
 * @param {Buffer} buf
 * @returns {string|null} file extension, or null if not a recognized media type
 */
function sniffExtension(buf) {
    const ascii = (start, end) => buf.toString('latin1', start, end);
    if (buf.length < 4) return null;
    if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return 'png';
    if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'jpg';
    if (ascii(0, 4) === 'GIF8') return 'gif';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
    if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'wav';
    if (ascii(4, 8) === 'ftyp') {
        const brand = ascii(8, 12);
        if (brand === 'avif' || brand === 'avis') return 'avif';
        if (brand === 'qt  ') return 'mov';
        if (/^M4A/.test(brand)) return 'm4a';
        return 'mp4';
    }
    if (buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3) return 'webm';
    if (ascii(0, 4) === 'OggS') return 'ogg';
    if (ascii(0, 4) === 'fLaC') return 'flac';
    if (ascii(0, 3) === 'ID3' || (buf[0] === 0xFF && (buf[1] & 0xE0) === 0xE0)) return 'mp3';
    if (ascii(0, 2) === 'BM') return 'bmp';
    if (buf[0] === 0 && buf[1] === 0 && buf[2] === 1 && buf[3] === 0) return 'ico';
    const head = buf.toString('utf8', 0, Math.min(buf.length, 2048)).trimStart();
    if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'svg';
    return null;
}

/**
 * SVGs are served same-origin, so refuse ones that can run script if opened directly.
 * @param {Buffer} buf
 */
function isUnsafeSvg(buf) {
    const s = buf.toString('utf8');
    return /<script\b|<foreignObject\b|\son[a-z]+\s*=|javascript:/i.test(s);
}

const sha1 = (buf) => crypto.createHash('sha1').update(buf).digest('hex');

/**
 * Return the existing file in `dir` with identical content, if any.
 * @param {string} dir absolute folder
 * @param {Buffer} buf
 * @returns {string|null} file name
 */
function findIdentical(dir, buf) {
    if (!fs.existsSync(dir)) return null;
    let hash = null;
    for (const name of fs.readdirSync(dir)) {
        const abs = path.join(dir, name);
        let stat;
        try { stat = fs.statSync(abs); } catch { continue; }
        if (!stat.isFile() || stat.size !== buf.length) continue;
        hash ??= sha1(buf);
        if (sha1(fs.readFileSync(abs)) === hash) return name;
    }
    return null;
}

/**
 * Write `buf` as `<n>.<ext>` in `dir`, starting at `index` and taking the first
 * free number. 'wx' makes the claim atomic, so parallel requests never clobber
 * each other.
 * @returns {string} file name written
 */
function writeNumbered(dir, index, ext, buf) {
    fs.mkdirSync(dir, { recursive: true });
    for (let n = index; ; n++) {
        const name = `${n}.${ext}`;
        try {
            fs.writeFileSync(path.join(dir, name), buf, { flag: 'wx' });
            return name;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
        }
    }
}

/**
 * Download a URL into a Buffer with a timeout and size cap.
 * @param {string} url
 * @returns {Promise<Buffer>}
 */
async function download(url) {
    const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
            'Accept': 'image/avif,image/webp,image/*,video/*,audio/*,*/*;q=0.8',
        },
    });
    if (!res.ok) throw Object.assign(new Error(`Upstream responded ${res.status}`), { status: 502 });
    const declared = Number(res.headers.get('content-length'));
    if (declared > MAX_BYTES) throw Object.assign(new Error('File too large'), { status: 413 });
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw Object.assign(new Error('File too large'), { status: 413 });
    return buf;
}

/**
 * Initialize plugin.
 * @param {import('express').Router} router Express router
 */
async function init(router) {
    router.post('/fetch-image', async (req, res) => {
        try {
            const { url, dir, index = 0 } = req.body || {};

            if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
                return res.status(400).send({ error: 'url must be an http(s) URL' });
            }
            if (!Array.isArray(dir) || !dir.length || !dir.every(s => typeof s === 'string' && SEGMENT_RE.test(s))) {
                return res.status(400).send({ error: 'dir must be an array of [A-Za-z0-9_-] segments' });
            }
            const start = Number.isInteger(index) && index >= 0 ? index : 0;

            const absDir = path.join(IMAGES_ROOT, ...dir);
            if (!absDir.startsWith(IMAGES_ROOT + path.sep)) {
                return res.status(400).send({ error: 'Invalid destination' });
            }

            const buf = await download(url);
            const ext = sniffExtension(buf);
            if (!ext) return res.status(415).send({ error: 'Not a recognized image/video/audio file' });
            if (ext === 'svg' && isUnsafeSvg(buf)) return res.status(415).send({ error: 'SVG contains scripting; refusing to store it' });

            const existing = findIdentical(absDir, buf);
            const name = existing ?? writeNumbered(absDir, start, ext, buf);
            const clientPath = '/' + ['user', 'images', ...dir, name].join('/');

            console.info(`[st-image-localizer] ${existing ? 'Reused' : 'Saved'} ${url} -> ${clientPath}`);
            return res.send({ path: clientPath, reused: Boolean(existing) });
        } catch (err) {
            const status = err.status ?? (err.name === 'TimeoutError' ? 504 : 500);
            console.warn('[st-image-localizer] fetch-image failed:', err.message);
            return res.status(status).send({ error: err.message });
        }
    });

    console.log('[st-image-localizer] Plugin loaded');
}

async function exit() {}

module.exports = {
    init,
    exit,
    info: {
        id: 'st-image-localizer',
        name: 'ST Image Localizer Helper',
        description: 'Downloads remote card media into public/user/images/<Char>/... for the image-localizer extension.',
    },
    // exported for tests
    _internals: { sniffExtension, isUnsafeSvg, findIdentical, writeNumbered },
};
