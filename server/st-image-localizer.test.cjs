const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _internals: { sniffExtension, isUnsafeSvg, findIdentical, writeNumbered } } = require('./st-image-localizer.js');

const bytes = (...parts) => Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : Buffer.from(p))));

test('sniffs common media types by magic bytes', () => {
    assert.equal(sniffExtension(bytes([0x89], 'PNG\r\n\x1a\n')), 'png');
    assert.equal(sniffExtension(bytes([0xFF, 0xD8, 0xFF, 0xE0])), 'jpg');
    assert.equal(sniffExtension(bytes('GIF89a')), 'gif');
    assert.equal(sniffExtension(bytes('RIFF\0\0\0\0WEBPVP8 ')), 'webp');
    assert.equal(sniffExtension(bytes('\0\0\0\x1cftypavif')), 'avif');
    assert.equal(sniffExtension(bytes('\0\0\0\x18ftypisom')), 'mp4');
    assert.equal(sniffExtension(bytes([0x1A, 0x45, 0xDF, 0xA3])), 'webm');
    assert.equal(sniffExtension(bytes('<?xml version="1.0"?>\n<svg xmlns="x"></svg>')), 'svg');
});

test('rejects HTML error pages and junk', () => {
    assert.equal(sniffExtension(bytes('<!DOCTYPE html><html>Cloudflare</html>')), null);
    assert.equal(sniffExtension(bytes('{"error":1}')), null);
    assert.equal(sniffExtension(bytes('ab')), null);
});

test('flags scriptable SVGs', () => {
    assert.ok(isUnsafeSvg(bytes('<svg><script>alert(1)</script></svg>')));
    assert.ok(isUnsafeSvg(bytes('<svg onload="x()"></svg>')));
    assert.ok(!isUnsafeSvg(bytes('<svg><circle r="1"/></svg>')));
});

test('writeNumbered takes the first free number; findIdentical dedupes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stil-'));
    try {
        const a = bytes('aaaa'), b = bytes('bbbb');
        assert.equal(writeNumbered(dir, 0, 'png', a), '0.png');
        assert.equal(writeNumbered(dir, 0, 'png', b), '1.png');
        assert.equal(writeNumbered(dir, 5, 'png', b), '5.png');
        assert.equal(findIdentical(dir, bytes('aaaa')), '0.png');
        assert.equal(findIdentical(dir, bytes('cccc')), null);
        assert.equal(findIdentical(path.join(dir, 'missing'), a), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
