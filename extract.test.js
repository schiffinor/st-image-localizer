import test from 'node:test';
import assert from 'node:assert/strict';
import { findMediaRefs, rewriteMediaRefs, normalizeMarkdownSpacing, mapStrings, mapStringsInPlace, diffForMerge, squashPath, looksLikeMedia } from './extract.js';

const urls = (text, opts) => findMediaRefs(text, opts).map(r => r.url);
const A = 'https://cdn.example.com/a.png';
const B = 'https://cdn.example.com/b.webp?width=600';

test('markdown images: plain, title, angle brackets, balanced parens, nested alt', () => {
    assert.deepEqual(urls(`![x](${A})`), [A]);
    assert.deepEqual(urls(`![x](${A} "title")`), [A]);
    assert.deepEqual(urls(`![x](<${A}>)`), [A]);
    assert.deepEqual(urls('![x](https://w.org/File_(1).png)'), ['https://w.org/File_(1).png']);
    assert.deepEqual(urls(`![a [b] c](${A})`), [A]);
});

test('linked image: inner image always, outer link only when it is media', () => {
    assert.deepEqual(urls(`[![x](${A})](https://site.com/page)`), [A]);
    assert.deepEqual(urls(`[![x](${A})](${B})`), [A, B]);
    assert.deepEqual(urls('[a page](https://site.com/page)'), []);
    assert.deepEqual(urls(`[full size](${A})`), [A]);
});

test('markdown reference images', () => {
    const text = `![pic][hero]\n\n[hero]: ${'https://x.com/noext'}\n[other]: https://x.com/page`;
    assert.deepEqual(urls(text), ['https://x.com/noext']);
});

test('html: any attribute order, extra attrs, self-closing, unquoted, entities', () => {
    assert.deepEqual(urls(`<img alt="a" style="width:50%" src="${A}"/>`), [A]);
    assert.deepEqual(urls(`<IMG SRC='${A}'>`), [A]);
    assert.deepEqual(urls(`<img src=${A} alt=x>`), [A]);
    assert.deepEqual(urls('<img src="https://x.com/a.png?w=1&amp;h=2">'), ['https://x.com/a.png?w=1&h=2']);
});

test('html: srcset, poster, video/source, svg href, but not script/iframe or page links', () => {
    assert.deepEqual(urls(`<img srcset="${A} 1x, ${B} 2x">`), [A, B]);
    assert.deepEqual(urls(`<video poster="${A}"><source src="https://x.com/v.mp4"></video>`), [A, 'https://x.com/v.mp4']);
    assert.deepEqual(urls(`<svg><image href="https://x.com/noext"/></svg>`), ['https://x.com/noext']);
    assert.deepEqual(urls('<script src="https://x.com/a.js"></script><iframe src="https://x.com/e"></iframe>'), []);
    assert.deepEqual(urls(`<a href="https://x.com/page"><img src="${A}"></a>`), [A]);
    assert.deepEqual(urls(`<a href="${B}"><img src="${A}"></a>`), [B, A]);
});

test('css: style attributes (all quote styles), <style> blocks, image-set', () => {
    assert.deepEqual(urls(`<div style="background:url('${A}')">`), [A]);
    assert.deepEqual(urls(`<div style="background-image: url(&quot;${A}&quot;)">`), [A]);
    assert.deepEqual(urls(`<style>.x{background:url(${A})}</style>`), [A]);
    assert.deepEqual(urls(`.x{background-image:image-set("${A}" 1x, '${B}' 2x)}`), [A, B]);
});

test('code blocks and inline code are left alone', () => {
    assert.deepEqual(urls('```html\n<img src="' + A + '">\n```'), []);
    assert.deepEqual(urls('use `![x](' + A + ')` to embed'), []);
});

test('local, data: and protocol-relative handling', () => {
    assert.deepEqual(urls('<img src="/user/images/A_B/0.png">'), []);
    assert.deepEqual(urls('<img src="/user/images/A_B/0.png">', { remoteOnly: false }), ['/user/images/A_B/0.png']);
    assert.deepEqual(urls('<img src="data:image/png;base64,AAAA">', { remoteOnly: false }), []);
    assert.deepEqual(urls('<img src="//x.com/a.png">'), ['//x.com/a.png']);
});

test('rewrite splices only the URL span and keeps all surrounding markup', () => {
    const text = `Intro ![x](${A} "t")\n<img alt="a" src="${B}" style="width:50%">\n<div style="background:url('${A}')">`;
    const map = { [A]: '/user/images/C/0.png', [B]: '/user/images/C/1.webp' };
    const out = rewriteMediaRefs(text, r => map[r.url]);
    assert.equal(out, 'Intro ![x](/user/images/C/0.png "t")\n<img alt="a" src="/user/images/C/1.webp" style="width:50%">\n<div style="background:url(\'/user/images/C/0.png\')">');
    // idempotent: nothing remote left
    assert.equal(rewriteMediaRefs(out, r => map[r.url]), out);
});

test('rewrite resolves entity-encoded URLs by their decoded form', () => {
    const out = rewriteMediaRefs('<img src="https://x.com/a.png?w=1&amp;h=2">', r => (r.url === 'https://x.com/a.png?w=1&h=2' ? '/l.png' : null));
    assert.equal(out, '<img src="/l.png">');
});

test('mapStrings walks nested objects/arrays and honors skipKeys', () => {
    const obj = { a: 'x', b: ['x', { c: 'x' }], findRegex: 'x', n: 1 };
    assert.deepEqual(mapStrings(obj, s => s + '!', new Set(['findRegex'])), { a: 'x!', b: ['x!', { c: 'x!' }], findRegex: 'x', n: 1 });
});

test('mapStringsInPlace mutates nested strings and keeps object identity', () => {
    const inner = { mes: 'a' };
    const msg = { mes: 'a', swipes: ['a', 'b'], continueHistory: [{ swipes: [inner] }], n: 1 };
    assert.equal(mapStringsInPlace(msg, s => (s === 'a' ? 'A' : s)), 3);
    assert.equal(msg.continueHistory[0].swipes[0], inner);
    assert.deepEqual(msg, { mes: 'A', swipes: ['A', 'b'], continueHistory: [{ swipes: [{ mes: 'A' }] }], n: 1 });
});

test('diffForMerge: only changed keys, arrays replaced whole', () => {
    const before = { name: 'n', data: { first_mes: 'a', alternate_greetings: ['x', 'y'], tags: ['t'] } };
    const after = { name: 'n', data: { first_mes: 'b', alternate_greetings: ['x', 'z'], tags: ['t'] } };
    assert.deepEqual(diffForMerge(before, after), { data: { first_mes: 'b', alternate_greetings: ['x', 'z'] } });
    assert.equal(diffForMerge(before, structuredClone(before)), undefined);
});

test('squashPath matches underscore-mangled local paths', () => {
    const real = '/user/images/Michael__Archangel/0.png';
    assert.equal(squashPath('/user/images/MichaelArchangel/0.png'), squashPath(real));
    assert.equal(squashPath('/user/images/Michael_Archangel/0.png'), squashPath(real));
    assert.notEqual(squashPath('/user/images/Michael__Archangel/1.png'), squashPath(real));
});

test('looksLikeMedia ignores query strings', () => {
    assert.ok(looksLikeMedia(B));
    assert.ok(!looksLikeMedia('https://x.com/page?img=a.png'));
});

test('spaced markdown `![alt] (url)` (rendered by ST) is found and rewritten', () => {
    assert.deepEqual(urls(`![x] (${A})`), [A]);
    assert.deepEqual(urls(`![x]\t(${A} "t")`), [A]);
    assert.deepEqual(urls(`[![x] (${A})]  (${B})`), [A, B]);
    assert.deepEqual(urls('[a note] (https://site.com/page)'), []);
    assert.deepEqual(urls(`![x]\n(${A})`), []); // showdown does not allow a newline here
    assert.equal(rewriteMediaRefs(`![x] (${A})`, () => '/l.png'), '![x] (/l.png)');
});

test('normalizeMarkdownSpacing regularizes images and media links, nothing else', () => {
    assert.equal(normalizeMarkdownSpacing(`![x] (${A}) and ![y]\t (/user/images/C/0.png "t")`), `![x](${A}) and ![y](/user/images/C/0.png "t")`);
    assert.equal(normalizeMarkdownSpacing(`[![x] (${A})] (${B})`), `[![x](${A})](${B})`);
    assert.equal(normalizeMarkdownSpacing(`[![x] (${A})] (https://site.com/page)`), `[![x](${A})] (https://site.com/page)`);
    const untouched = '[a note] (see https://site.com) `![x] (' + A + ')` ![ok](' + A + ')';
    assert.equal(normalizeMarkdownSpacing(untouched), untouched);
});

test('showdown image dimensions `=WxH` are supported', () => {
    assert.deepEqual(urls(`![x](${A} =200x100)`), [A]);
    assert.deepEqual(urls(`![x](${A} =50%x* "title")`), [A]);
    assert.equal(rewriteMediaRefs(`![x](${A} =200x100)`, () => '/l.png'), '![x](/l.png =200x100)');
});
