'use strict';
// Tests for mdRender in app.html: lists (nesting, continuation, tasks),
// blockquotes, tables, rules. The function lives inside app.html, so we
// extract its source text and evaluate it with small stubs.
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const html = fs.readFileSync(path.join(__dirname, '..', 'app.html'), 'utf8');
const start = html.indexOf('function mdRender');
const end = html.indexOf('function noteViewer');
assert.ok(start > 0 && end > start, 'mdRender source found in app.html');

// Stubs for the app-scope helpers mdRender uses.
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const termRegex = q => new RegExp(q.trim().split(/\s+/).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
const fenceLang = s => (s.split(/\s+/)[0] || 'txt');
const highlightCodeLine = l => esc(l);
// eslint-disable-next-line no-eval
const mdRender = eval('(' + html.slice(start, end).replace(/^function mdRender/, 'function') + ')');

const squash = h => h.replace(/\n/g, '');

test('nested bullet lists follow indentation', () => {
  const h = squash(mdRender('- a\n  - b\n    - c\n  - d\n- e'));
  assert.strictEqual(h,
    '<ul><li>a<ul><li>b<ul><li>c</li></ul></li><li>d</li></ul></li><li>e</li></ul>');
});

test('numbered list nests a bullet sublist', () => {
  const h = squash(mdRender('1. one\n   - sub\n2. two'));
  assert.strictEqual(h, '<ol><li>one<ul><li>sub</li></ul></li><li>two</li></ol>');
});

test('a blank line does not split a list', () => {
  const h = squash(mdRender('- a\n\n- b'));
  assert.strictEqual(h, '<ul><li>a</li><li>b</li></ul>');
});

test('a plain line after a list closes it', () => {
  const h = squash(mdRender('- a\nafter'));
  assert.strictEqual(h, '<ul><li>a</li></ul><p>after</p>');
});

test('an indented line continues the open item', () => {
  const h = squash(mdRender('- item one\n  continues here\n- two'));
  assert.strictEqual(h, '<ul><li>item one continues here</li><li>two</li></ul>');
});

test('an ordered list keeps its start number', () => {
  assert.match(mdRender('3. three\n4. four'), /<ol start="3">/);
});

test('a bullet list and a numbered list at one level stay separate', () => {
  const h = squash(mdRender('- bullet\n1. number'));
  assert.strictEqual(h, '<ul><li>bullet</li></ul><ol><li>number</li></ol>');
});

test('task items render as disabled checkboxes', () => {
  const h = mdRender('- [ ] todo\n- [x] done');
  assert.match(h, /<input type="checkbox" disabled> todo/);
  assert.match(h, /<input type="checkbox" disabled checked> done/);
});

test('a quote before a list closes cleanly', () => {
  const h = squash(mdRender('> quoted\n- item'));
  assert.strictEqual(h, '<blockquote><p>quoted</p></blockquote><ul><li>item</li></ul>');
});

test('tables, rules, and headings still work', () => {
  assert.match(mdRender('| a |\n| --- |\n| 1 |'), /<th>a<\/th>.*<td>1<\/td>/s);
  assert.match(mdRender('___'), /<hr>/);
  assert.match(mdRender('## Title'), /<h2>Title<\/h2>/);
});

test('fenced code is untouched by list logic', () => {
  const h = mdRender('```js\n- not a list\n```');
  assert.match(h, /<pre class="md-code"/);
  assert.ok(!h.includes('<li>'));
});

test('search marks apply inside list items', () => {
  assert.match(mdRender('- find me', 'find'), /<mark>find<\/mark>/);
});

test('a bare URL inside bold or code becomes a link', () => {
  const h = mdRender('Open **https://portal.azure.com/#view/Billing/Sub** now');
  assert.strictEqual(squash(h),
    '<p>Open <b><a href="https://portal.azure.com/#view/Billing/Sub" target="_blank" rel="noopener">https://portal.azure.com/#view/Billing/Sub</a></b> now</p>');
  assert.match(mdRender('run `https://localhost:7433/x`'), /<code><a href="https:\/\/localhost:7433\/x"/);
});

test('trailing punctuation and quotes stay outside the link', () => {
  assert.match(mdRender('see https://a.io/b.'), /<a href="https:\/\/a\.io\/b"[^>]*>https:\/\/a\.io\/b<\/a>\./);
  // The test stub escapes quotes; the app's esc does not. Both must link.
  assert.match(mdRender('go to "https://a.io/b", then'), /("|&quot;)<a href="https:\/\/a\.io\/b"[^>]*>https:\/\/a\.io\/b<\/a>("|&quot;), then/);
  assert.match(mdRender('(https://a.io/b)'), /\(<a href="https:\/\/a\.io\/b"[^>]*>https:\/\/a\.io\/b<\/a>\)/);
  assert.match(mdRender('https://en.wikipedia.org/wiki/Foo_(bar) ok'), /<a href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/);
});

test('query strings keep their ampersands and a markdown link is not re-linked', () => {
  assert.match(mdRender('https://a.io/?x=1&y=2'), /<a href="https:\/\/a\.io\/\?x=1&amp;y=2"[^>]*>https:\/\/a\.io\/\?x=1&amp;y=2<\/a>/);
  const h = mdRender('[https://a.io](https://a.io)');
  assert.strictEqual((h.match(/<a /g) || []).length, 1);
  assert.match(h, /<a href="https:\/\/a\.io"[^>]*>https:\/\/a\.io<\/a>/);
});

// relPathCandidate lives next to mdRender: same extraction trick.
const rpStart = html.indexOf('function relPathCandidate');
const rpEnd = html.indexOf('// Small markdown renderer');
// eslint-disable-next-line no-eval
const relPathCandidate = eval('(' + html.slice(rpStart, rpEnd).replace(/^function relPathCandidate/, 'function') + ')');

test('relative file mentions in code spans are candidates', () => {
  for (const ok of ['README.md', 'GUIDE.md', 'contract/spec/errors.md', 'plans/', 'src/a.py:12', 'src/a.py:12:3', './lib/x.js', 'Makefile', '.gitignore', 'src/lib'])
    assert.ok(relPathCandidate(ok), 'expected candidate: ' + ok);
  for (const no of ['plan.describe()', 'lmcc_std.install(registry=None)', 'json_object', '/abs/path.md', '~/x.md', 'a b.md', '../x.md', 'x=1', '1.2.3', 'a&amp;b.md', '<b>x</b>.md', 'Streaming'])
    assert.strictEqual(relPathCandidate(no), '', 'unexpected candidate: ' + no);
  assert.strictEqual(relPathCandidate('./lib/x.js'), 'lib/x.js');
});

test('mdRender marks path-like code spans as candidates only', () => {
  const h = mdRender('read `README.md` and `plan.describe()`');
  assert.match(h, /<code data-path-candidate="README\.md">README\.md<\/code>/);
  assert.match(h, /<code>plan\.describe\(\)<\/code>/);
  assert.ok(!h.includes('data-transcript-path'));
});

test('markdown links to relative files are candidates that keep their text', () => {
  const h = mdRender('[Read the revised homepage](website/index.md) and [the review](./website/reviews/hormozi-lens.md "notes")');
  assert.match(h, /<a class="md-file" data-path-candidate="website\/index\.md" title="website\/index\.md">Read the revised homepage<\/a>/);
  assert.match(h, /<a class="md-file" data-path-candidate="website\/reviews\/hormozi-lens\.md" title="\.\/website\/reviews\/hormozi-lens\.md">the review<\/a>/);
  assert.ok(!h.includes('['), 'no bracket syntax leaks through');
  // Parent references are explicit in a link, so they stay candidates too.
  assert.match(mdRender('[up](../other/x.md)'), /data-path-candidate="\.\.\/other\/x\.md"/);
});

test('markdown links to absolute paths become open buttons with the link text', () => {
  const h = mdRender('[the log](/tmp/build.log) and [home](~/notes/a.md)');
  assert.match(h, /<button type="button" class="msg-path" data-transcript-path="\/tmp\/build\.log" title="Open \/tmp\/build\.log">the log<\/button>/);
  assert.match(h, /data-transcript-path="~\/notes\/a\.md"[^>]*>home<\/button>/);
  assert.strictEqual((h.match(/msg-path/g) || []).length, 2, 'the path inside the link is not linked a second time');
});

test('bare absolute paths still become open buttons and anchors stay text', () => {
  assert.match(mdRender('see /home/me/x/y.md.'), /<button[^>]*data-transcript-path="\/home\/me\/x\/y\.md"[^>]*>\/home\/me\/x\/y\.md<\/button>\./);
  assert.strictEqual(squash(mdRender('[top](#top)')), '<p>top</p>');
});

test('indented fenced code block stays nested inside its list item and dedents cleanly', () => {
  const src = [
    '1. **Create the group + policy once:** `group.json` for `InsightRow`:',
    '   ```json',
    '   "judge": {',
    '     "InsightRow": { "noun": "insight" }',
    '   }',
    '   ```',
    '2. **Define the shared named types** (`types.json`)',
  ].join('\n');
  const h = mdRender(src);
  assert.ok(!h.includes('```'), 'no literal triple backticks leak into output');
  assert.strictEqual((h.match(/<ol\b/g) || []).length, 1, 'stays one continuous ordered list');
  assert.match(h, /<li><b>Create the group \+ policy once:<\/b>.*<pre class="md-code" data-lang="json"><code class="lang-json">&quot;judge&quot;: \{\n  &quot;InsightRow&quot;: \{ &quot;noun&quot;: &quot;insight&quot; \}\n\}<\/code><\/pre>\n<\/li>\n<li><b>Define the shared named types<\/b>/s);
});

test('unclosed streaming indented code fence inside a list item still renders as code', () => {
  const src = '1. Step one:\n   ```json\n   {\n     "ok": true';
  const h = mdRender(src);
  assert.ok(!h.includes('```'));
  assert.match(h, /<ol>\n<li>Step one:\n<pre class="md-code" data-lang="json"><code class="lang-json">\{\n  &quot;ok&quot;: true<\/code><\/pre>\n<\/li>\n<\/ol>/);
});

test('indented fenced code block nests inside a sublist and column-0 fence closes the list', () => {
  const nested = '1. Outer\n   - Inner\n     ```js\n     const x = 1;\n     ```\n   - Next inner\n2. Outer two';
  const h1 = squash(mdRender(nested));
  assert.strictEqual((h1.match(/<ol\b/g) || []).length, 1);
  assert.strictEqual((h1.match(/<ul\b/g) || []).length, 1);
  assert.match(h1, /<ul><li>Inner<pre class="md-code" data-lang="js"><code class="lang-js">const x = 1;<\/code><\/pre><\/li><li>Next inner<\/li><\/ul>/);

  const topLevel = '- one\n```txt\nhello\n```';
  const h2 = squash(mdRender(topLevel));
  assert.match(h2, /<ul><li>one<\/li><\/ul><pre class="md-code"/);
});

test('inline code spans protect *, **, and ~~ from emphasis formatting', () => {
  const h = mdRender('use `a * b * c` and `**kwargs` and `~~x~~` and `` foo `bar` ``');
  assert.ok(!h.includes('<i>') && !h.includes('<b>') && !h.includes('<s>'));
  assert.match(h, /<code>a \* b \* c<\/code>/);
  assert.match(h, /<code>\*\*kwargs<\/code>/);
  assert.match(h, /<code>~~x~~<\/code>/);
  assert.match(h, /<code>foo `bar`<\/code>/);
});

test('v2 standalone renderMarkdownBuiltin also nests indented fenced code inside list items', async () => {
  const { renderMarkdownBuiltin } = await import('../v2/ui/markdown.js');
  const src = '1. First:\n   ```json\n   {\n     "a": 1\n   }\n   ```\n2. Second';
  const h = renderMarkdownBuiltin(src);
  assert.ok(!h.includes('```'));
  assert.strictEqual((h.match(/<ol\b/g) || []).length, 1);
  assert.match(h, /<li>First:<pre><button[^>]*>Copy<\/button><code class="lang-json">\{\n  &quot;a&quot;: 1\n\}<\/code><\/pre><\/li><li>Second<\/li>/);
});

test('inline and display LaTeX math render via vendored KaTeX in both v1 mdRender and v2 renderMarkdownBuiltin', async () => {
  const { renderMarkdownBuiltin } = await import('../v2/ui/markdown.js');
  const katex = require('../vendor/katex/0.19.1/katex.min.js');
  const prevKatex = globalThis.katex;
  globalThis.katex = katex;
  try {
    const sample = [
      '### 1. Fix the Statistical Design: Depth on Eval ($K = 50$), Breadth on Train ($M = 800+$), and Exact Propensity Weights ($\\pi_{u,s}$)',
      '',
      '- **Eval needs depth ($35\\text{–}40$ stratified held-out stores $\\times 50$ visits $\\approx 1,800$ visits):**',
      '  - At $n = 12$ visits/store, a 65% buy rate has a $\\pm 27\\%$ 95% CI.',
      '  - At **$n = 50$ visits/store**, you can split humans $25$ vs. $25$ on every held-out store ($\\pm 7\\%$ SE).',
      '  - Subsets along **two axes** ($M \\in \\{25, 50, 100\\}$ stores $\\times K \\in \\{1, 2, 5\\}$) with probability $1.0$ vs $\\sim 0.3$.',
    ].join('\n');

    for (const [name, fn] of [['mdRender', mdRender], ['v2Builtin', renderMarkdownBuiltin]]) {
      const h = fn(sample);
      assert.ok(!h.includes('$K = 50$'), `${name}: raw $K = 50$ should not remain`);
      assert.ok(!h.includes('$\\pi_{u,s}$'), `${name}: raw $\\pi_{u,s}$ should not remain`);
      assert.ok(!h.includes('$35\\text{–}40$'), `${name}: raw $35\\text{–}40$ should not remain`);
      assert.ok(!h.includes('$\\pm 27\\%$'), `${name}: raw $\\pm 27\\%$ should not remain`);
      assert.ok(h.includes('class="katex"'), `${name}: expected rendered KaTeX markup`);
      assert.strictEqual((h.match(/data-math-done="1"/g) || []).length, 16, `${name}: all 16 inline math expressions rendered`);
    }

    // Emphasis inside math ($A^*$, $a * b * c$) must not collide with *italic*, and $x$/$y$ pairs cleanly
    const starMath = mdRender('Compare **$A^*$** with $a * b * c$ and $x$/$y$.');
    assert.ok(!starMath.includes('<i>'), 'asterisks inside math must not become <i>');
    assert.strictEqual((starMath.match(/data-math-done="1"/g) || []).length, 4);

    // Display math blocks ($$...$$, \[...\], ```math) including indented inside an ordered list
    const disp = [
      '1. Propensity estimator:',
      '   $$',
      '   \\hat{\\tau} = \\sum_{u,s} \\frac{Y_{u,s}}{\\pi_{u,s}}',
      '   $$',
      '2. Next step:',
      '   ```math',
      '   \\begin{pmatrix} x < y & a > b \\end{pmatrix}',
      '   ```',
    ].join('\n');
    for (const fn of [mdRender, renderMarkdownBuiltin]) {
      const h = fn(disp);
      assert.strictEqual((h.match(/<ol\b/g) || []).length, 1, 'indented display math keeps ordered list intact');
      assert.strictEqual((h.match(/class="katex-display"/g) || []).length, 2, 'both display blocks rendered');
    }
  } finally {
    globalThis.katex = prevKatex;
  }
});

test('currency, shell variables, code spans, and tables with math or prices do not false-trigger', async () => {
  const { renderMarkdownBuiltin } = await import('../v2/ui/markdown.js');
  const katex = require('../vendor/katex/0.19.1/katex.min.js');
  const prevKatex = globalThis.katex;
  globalThis.katex = katex;
  try {
    const prose = [
      'It costs $25 for basic and $50 for pro.',
      'Range: $25-$50 or ($25) and ($50) or US$25/US$50.',
      'Shell vars $FOO/$BAR and `$K = 50$` stay literal, and \\$25 to \\$50 unescapes.',
    ].join('\n');
    for (const fn of [mdRender, renderMarkdownBuiltin]) {
      const h = fn(prose);
      assert.ok(!h.includes('md-math'), 'currency and code spans must not trigger math: ' + h);
      assert.ok(h.includes('$25 to $50'), 'escaped \\$25 unescapes to $25');
      assert.ok(h.includes('<code>$K = 50$</code>'), 'math inside backticks stays code');
    }

    // Mixed currency + real math on the same line
    const mixed = mdRender('At $25 AOV, ($K = 50$) and *$\\pi = 3$* hold.');
    assert.ok(mixed.includes('At $25 AOV, ('), 'leading $25 currency preserved');
    assert.strictEqual((mixed.match(/data-math-done="1"/g) || []).length, 2, 'both real math spans rendered');

    // GFM tables with pipes inside math ($\|x\|_2$, $P(A | B)$) and currency ($25)
    const tbl = [
      '| Item | Value | Notes |',
      '| --- | --- | --- |',
      '| Norm | $\\|x\\|_2$ | $P(A | B)$ |',
      '| Plan | $25 | monthly |',
    ].join('\n');
    for (const fn of [mdRender, renderMarkdownBuiltin]) {
      const h = fn(tbl);
      assert.strictEqual((h.match(/<td>/g) || []).length, 6, 'pipes inside math do not split table cells');
      assert.strictEqual((h.match(/data-math-done="1"/g) || []).length, 2);
      assert.ok(h.includes('<td>$25</td>'));
    }

    // Search query matching inside math highlights raw TeX source safely
    const searched = mdRender('Weight $\\pi_{u,s}$ here', 'pi');
    assert.match(searched, /<code class="md-math-src">\\<mark>pi<\/mark>_\{u,s\}<\/code>/);
  } finally {
    globalThis.katex = prevKatex;
  }
});
