'use strict';
// The reading list (design/111): what a saved page is (reading.js), and how
// a library is kept (reading-store.js, through person-ops.js as an actor).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const R = require('../reading.js');
const ops = require('../person-ops.js');

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reading-')));
const store = (method, root, ...args) => ops.call('reading', method, root, ...args);

test('identifiers: DOIs, arXiv ids and folder names', () => {
  assert.equal(R.doiFrom('https://www.nejm.org/doi/full/10.1056/NEJMoa2032183'), '10.1056/nejmoa2032183');
  assert.equal(R.doiFrom('https://doi.org/10.1038/s41586-021-03819-2.'), '10.1038/s41586-021-03819-2');
  assert.equal(R.doiFrom('doi: 10.1145/3292500.3330701, see'), '10.1145/3292500.3330701');
  assert.equal(R.doiFrom('no identifier here'), null);
  assert.equal(R.arxivFrom('https://arxiv.org/pdf/1706.03762v7'), '1706.03762');
  assert.equal(R.arxivFrom('https://arxiv.org/abs/hep-th/9901001'), 'hep-th/9901001');
  assert.equal(R.slugify('Attention Is All You Need: été'), 'attention-is-all-you-need-ete');
  assert.ok(R.slugify('x'.repeat(200)).length <= 60);
  assert.equal(R.slugify('!!!'), 'untitled');
});

test('a page says what it is: citation tags, Open Graph, the title', () => {
  const m = R.pageMeta(`<html lang="en"><head><title>Ignored &amp; site</title>
    <meta name="citation_title" content="Real &amp; title"><meta name="citation_author" content="Ada Lovelace">
    <meta name=citation_author content='Alan Turing'><meta name="citation_doi" content="10.1234/abcd.5678">
    <meta name="citation_pdf_url" content="/pdf/x.pdf"><meta property="og:site_name" content="Journal"></head><body><meta name="citation_title" content="not in the head"></body></html>`);
  assert.equal(m.title, 'Real & title');
  assert.deepEqual(m.authors, ['Ada Lovelace', 'Alan Turing']);
  assert.equal(m.doi, '10.1234/abcd.5678');
  assert.equal(m.pdfUrl, '/pdf/x.pdf');
  assert.equal(m.site, 'Journal');
  assert.equal(m.lang, 'en');
  const c = R.fromCapture({ url: 'https://arxiv.org/abs/1706.03762v7', title: 'Attention', projects: ['a', 'a', 'b'] });
  assert.equal(c.doi, '10.48550/arxiv.1706.03762');
  assert.equal(c.pdfUrl, 'https://arxiv.org/pdf/1706.03762');
  assert.deepEqual(c.projects, ['a', 'b']);
  assert.equal(R.fromCapture({ url: 'javascript:alert(1)' }).url, null);
});

test('an article: its pictures kept with it, its text as Markdown', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const html = `<p>Hello <b>world</b>.</p><img src="data:image/png;base64,${png.toString('base64')}" srcset="a 1x"><img src="https://example.com/a.png" alt="far">`;
  const kept = await R.keepImages(html, async src => (src === 'https://example.com/a.png' ? { type: 'image/png', bytes: png } : null));
  assert.deepEqual(Object.keys(kept.parts), ['images/001.png', 'images/002.png']);
  assert.match(kept.html, /src="images\/001\.png"/);
  assert.match(kept.html, /src="images\/002\.png"/);
  assert.doesNotMatch(kept.html, /srcset/);
  const md = R.htmlToMarkdown('<h2>Hi</h2><p>Some <b>bold</b> and <a href="https://a.b">a link</a></p><ul><li>one</li><li>two</li></ul><pre>x = 1\ny = 2</pre><blockquote><p>q</p></blockquote>');
  assert.match(md, /^## Hi/m);
  assert.match(md, /\*\*bold\*\* and \[a link\]\(https:\/\/a\.b\)/);
  assert.match(md, /^- one$/m);
  assert.match(md, /^```\nx = 1\ny = 2\n```$/m);
  assert.match(md, /^> q$/m);
  const art = R.extractArticle(`<html><head><title>T</title></head><body><nav>menu menu</nav><article><h1>Heading</h1><p>${'Readable words here. '.repeat(60)}</p><p>${'More text follows. '.repeat(40)}</p></article><footer>foot</footer></body></html>`, 'https://example.com/post');
  assert.ok(art && art.content.includes('Readable words here'));
});

test('the web\u2019s markup, made well-formed the way a browser reads it', () => {
  assert.equal(R.tidyHtml('<ul><li>a<li>b</ul><p>x<p>y<div>z</div><img src=a.png alt=hi><br>t &amp; </span> < 3'),
    '<ul><li>a</li><li>b</li></ul><p>x</p><p>y</p><div>z</div><img src="a.png" alt="hi"/><br/>t &amp;  &lt; 3');
  assert.equal(R.tidyHtml('<table><tr><td>1<td>2<tr><td>3</table>'), '<table><tr><td>1</td><td>2</td></tr><tr><td>3</td></tr></table>');
  assert.equal(R.tidyHtml('<p a="1" a="2" b=\'x"y\' c>t'), '<p a="1" b="x&quot;y" c="">t</p>');
  // A page as found in the wild: unclosed, implied, stray; its article comes out.
  const page = `<!doctype html><html><head><title>A post</title><script>var x = '<p>';</script></head><body><nav><ul><li><a href=/>home<li><a href=/a>a</ul></nav>
    <main><article><h1>A post</h1>${Array.from({ length: 12 }, (_, i) => `<p>Paragraph ${i} has words that a reader wants to keep, and more of them.<br>`).join('')}</article></main></div></span><footer>f</body></html>`;
  const art = R.extractArticle(page, 'https://example.org/post');
  assert.ok(art && /Paragraph 11/.test(art.textContent), JSON.stringify(art && art.textContent.slice(0, 200)));
});

test('which project: sure by words only when the item names the project; else suggestions', () => {
  const projects = [
    { name: 'predatorprey', text: 'population dynamics of predators and prey, Lotka-Volterra models, ecology field data' },
    { name: 'recorn', text: 'corn plants segmentation from drone images, leaf counting, plant phenotyping' },
    { name: 'segbench', text: 'a benchmark of segmentation models on plant images' },
    { name: 'empty', text: 'interaction' },
  ];
  const sure = R.guessProjects('Predator prey cycles: a Lotka-Volterra model of lynx and hare populations', projects);
  assert.equal(sure.suggestions[0].project, 'predatorprey');
  assert.equal(sure.sure, true);
  // Shared words point, they do not file.
  const torn = R.guessProjects('Segmentation of plant images from drone flights', projects);
  assert.equal(torn.sure, false);
  assert.ok(torn.suggestions.some(s => s.project === 'recorn') && torn.suggestions.some(s => s.project === 'segbench'));
  // A project of which one word is known never wins on that word (a paper on
  // human-AI interaction was filed that way, 2026-11-09).
  const thin = R.guessProjects('From explainable to interactive AI: a literature review on current trends in human-AI interaction', projects);
  assert.equal(thin.sure, false);
  assert.deepEqual(R.guessProjects('', projects), { suggestions: [], sure: false });
});

test('only the public internet is fetched for someone', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.4', '192.168.2.24', '172.20.1.1', '100.86.49.54', '169.254.169.254', '0.0.0.0', '::1', 'fd7a:115c:a1e0::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(R.isPublicAddress(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '2606:4700::1111']) assert.equal(R.isPublicAddress(ip), true, ip);
  await assert.rejects(R.safeFetch('http://127.0.0.1:1/'), /public internet/);
  await assert.rejects(R.safeFetch('http://localhost:1/'), /public internet/);
  await assert.rejects(R.safeFetch('file:///etc/passwd'), /http and https/);
  await assert.rejects(R.safeFetch('http://user:pw@example.com/'), /password/);
});

test('a PDF says which paper it is: the DOI of its metadata, never one from its pages', () => {
  const zlib = require('node:zlib');
  const xmp = doi => `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description>${doi ? `<prism:doi>${doi}</prism:doi>` : ''}<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${doi ? 'The paper&apos;s real title' : 'logo.eps'}</rdf:li></rdf:Alt></dc:title></rdf:Description></rdf:RDF></x:xmpmeta>`;
  // An embedded picture's packet first, then the document's: the one with the DOI names it.
  const a = Buffer.from(`%PDF-1.7\n1 0 obj<</Type/Metadata>>stream\n${xmp('')}\nendstream\n2 0 obj<</Type/Metadata>>stream\n${xmp('10.1016/J.IJHCS.2024.103301')}\nendstream\n3 0 obj<</URI(https://doi.org/10.9999/a.reference)>>endobj\n%%EOF\n`);
  assert.deepEqual(R.pdfInfo(a), { doi: '10.1016/j.ijhcs.2024.103301', title: 'The paper\'s real title' });
  // The information dictionary's doi, as written and inside a compressed object stream.
  assert.equal(R.pdfInfo(Buffer.from('%PDF-1.4\n5 0 obj<</Title(x)/doi(10.1234/abc\\(1\\)def)>>endobj\n%%EOF\n')).doi, '10.1234/abc(1)def');
  const packed = zlib.deflateSync(Buffer.from('7 0 <</Producer(p)/doi(10.5555/in.objstm)>>'));
  const b = Buffer.concat([Buffer.from(`%PDF-1.5\n6 0 obj<</Type/ObjStm/N 1/First 4/Filter/FlateDecode/Length ${packed.length}>>stream\n`), packed, Buffer.from('\nendstream endobj\n%%EOF\n')]);
  assert.equal(R.pdfInfo(b).doi, '10.5555/in.objstm');
  // A DOI that only appears on the pages (a reference's link) is not the paper's.
  assert.deepEqual(R.pdfInfo(Buffer.from('%PDF-1.4\n3 0 obj<</URI(https://doi.org/10.9999/a.reference)>>endobj\n%%EOF\n')), { doi: null, title: null });
  assert.deepEqual(R.pdfInfo(Buffer.from('not a pdf')), { doi: null, title: null });
});

test('a library: saved once, changed, marked, put away and back', async () => {
  const root = path.join(tmp(), 'reading');
  const a = await store('create', root, { title: 'Attention Is All You Need', url: 'https://arxiv.org/abs/1706.03762', authors: ['Vaswani'], projects: ['ai'] },
    { 'article.html': '<p>We propose the Transformer.</p>', 'article.md': 'We propose the Transformer.\n' });
  assert.match(a.id, /^\d{4}-\d\d-\d\d-attention-is-all-you-need$/);
  assert.equal(a.kind, 'article');
  assert.deepEqual(a.projects, ['ai']);
  assert.equal(a.state, 'unread');
  // The same address again: the same item, given the PDF it lacked.
  const again = await store('create', root, { url: 'https://arxiv.org/abs/1706.03762' }, { 'paper.pdf': Buffer.from('%PDF-1.4\n%%EOF\n') });
  assert.equal(again.again, true);
  assert.equal(again.id, a.id);
  assert.equal(again.kind, 'pdf');
  assert.equal((await store('list', root)).length, 1);
  // A person changes what is theirs; what a paper is stays the server's.
  const u = await store('update', root, a.id, { state: 'reading', place: { page: 3, pages: 11, device: 'phone' }, authors: ['Someone else'], projects: ['ai', 'ml'] });
  assert.equal(u.state, 'reading');
  assert.deepEqual(u.authors, ['Vaswani']);
  assert.deepEqual(u.projects, ['ai', 'ml']);
  assert.equal(u.place.page, 3);
  const s = await store('update', root, a.id, { authors: ['A', 'B'] }, { who: 'server' });
  assert.deepEqual(s.authors, ['A', 'B']);
  // Marks, and the notes an agent reads.
  const m = await store('mark', root, a.id, { add: { quote: 'propose the Transformer', note: 'the key idea', prefix: 'We ', suffix: '.' } });
  await store('mark', root, a.id, { change: { id: m.mark.id, color: 'green' } });
  await store('mark', root, a.id, { pdf: [{ page: 2, kind: 'highlight', text: 'scaled dot-product attention', note: 'why the scaling' }, { page: 4, kind: 'ink' }] });
  const notes = fs.readFileSync(path.join(root, a.id, 'notes.md'), 'utf8');
  assert.match(notes, /^# Attention Is All You Need/);
  assert.match(notes, /> propose the Transformer\n\nNote: the key idea/);
  assert.match(notes, /Page 2, highlight:\n> scaled dot-product attention\nNote: why the scaling/);
  assert.match(notes, /Projects: ai, ml/);
  assert.equal((await store('get', root, a.id)).item.marks, 3);
  // Names are checked: nothing outside the item, nothing but its parts.
  await assert.rejects(store('put', root, a.id, '../escape.txt', 'x'), /not a part/);
  await assert.rejects(store('put', root, a.id, 'paper.marked.pdf', 'not a pdf'), /not a PDF/);
  await assert.rejects(store('get', root, '../x'), /no such item/);
  await store('put', root, a.id, 'paper.marked.pdf', Buffer.from('%PDF-1.7\n%%EOF\n'));
  assert.equal((await store('get', root, a.id)).item.files.marked, true);
  // Removed: kept in the trash, and back.
  await store('remove', root, a.id);
  assert.equal((await store('list', root)).length, 0);
  assert.ok(fs.readdirSync(path.join(root, '.trash')).some(n => n.startsWith(a.id + '--')));
  await store('restore', root, a.id);
  assert.equal((await store('list', root)).length, 1);
  // A note about it: a folder the notes code recognises as a notes folder.
  const dir = await store('notesFolder', root, a.id);
  assert.equal(require('../ink-notes.js').isNotePath(path.join(dir, '2026-11-09-1405.md')), true);
});

test('the same PDF saved twice, with no address, is one item', async () => {
  const root = path.join(tmp(), 'reading');
  const pdf = Buffer.from('%PDF-1.4\nthe same bytes\n%%EOF\n');
  const a = await store('create', root, { title: 'A local paper' }, { 'paper.pdf': pdf });
  const b = await store('create', root, { title: 'a-local-paper (1)' }, { 'paper.pdf': Buffer.from(pdf) });
  assert.equal(b.again, true);
  assert.equal(b.id, a.id);
  const c = await store('create', root, { title: 'Another' }, { 'paper.pdf': Buffer.from('%PDF-1.4\nother bytes\n%%EOF\n') });
  assert.notEqual(c.id, a.id);
  assert.equal((await store('list', root)).length, 2);
});

test('two changes at once to one item: neither is lost', async () => {
  const root = path.join(tmp(), 'reading');
  const it = await store('create', root, { title: 'Busy', url: 'https://example.com/busy' }, { 'article.html': '<p>x</p>' });
  await Promise.all([
    store('update', root, it.id, { place: { fraction: 0.5 } }),
    store('mark', root, it.id, { add: { quote: 'x', note: 'one' } }),
    store('mark', root, it.id, { add: { quote: 'x', note: 'two' } }),
    store('update', root, it.id, { projects: ['p'] }),
  ]);
  const got = await store('get', root, it.id);
  assert.equal(got.marks.article.length, 2);
  assert.equal(got.item.place.fraction, 0.5);
  assert.deepEqual(got.item.projects, ['p']);
});

test('a zip of the browser extension opens as one', () => {
  const zlib = require('node:zlib');
  const buf = require('../zip-write.js').zip([{ name: 'a/x.txt', data: 'hello hello hello hello' }, { name: 'b.bin', data: Buffer.from([1, 2, 3]) }]);
  assert.equal(buf.readUInt32LE(0), 0x04034b50);
  const end = buf.length - 22;
  assert.equal(buf.readUInt32LE(end), 0x06054b50);
  assert.equal(buf.readUInt16LE(end + 10), 2);
  // The first entry, read back by its local header.
  const method = buf.readUInt16LE(8), size = buf.readUInt32LE(18), nameLen = buf.readUInt16LE(26);
  const data = buf.subarray(30 + nameLen, 30 + nameLen + size);
  assert.equal((method === 8 ? zlib.inflateRawSync(data) : data).toString(), 'hello hello hello hello');
  assert.equal(buf.readUInt32LE(14), zlib.crc32('hello hello hello hello') >>> 0);
});
