'use strict';
// Chattering's tools, links and note for Antigravity (design/87,
// "Chattering's tools in Antigravity"), piece by piece:
//   - its conversation read back: 1.3.4's file tools (read_file, write_file,
//     edit_file with Path) link their files; Chattering's MCP tools through
//     call_mcp_tool are an artifact and a widget, the widget's page read
//     whole from the database;
//   - the tools server: its instructions, and each call's conversation from
//     Antigravity's _meta when no conversation was named at its start;
//   - Antigravity's settings written as the account (person-ops.js
//     'agy.settings'): Chattering's entries added, everything else kept, a
//     broken file left alone;
//   - the note: given first, once, and again only when its words change.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const agy = require('../harness/agy-transcript.js');
const ai = require('../harness/agy-instructions.js');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Antigravity's database, written by field number (as harness/agy-transcript.js reads it).
const varint = n => { const o = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); };
const pb = pairs => Buffer.concat(pairs.map(([no, v]) => typeof v === 'number' ? Buffer.concat([varint(no * 8), varint(v)])
  : (b => Buffer.concat([varint(no * 8 + 2), varint(b.length), b]))(Buffer.isBuffer(v) ? v : Buffer.from(String(v)))));
const time = () => pb([[1, 1795190000]]);
function writeDb(file, cwd, steps) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob)');
  db.prepare('insert into trajectory_metadata_blob (id, data) values (?, ?)').run('main', pb([[1, pb([[1, 'file://' + cwd]])], [2, time()]]));
  steps.forEach((s, idx) => db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(idx, s.type, 3, s.payload));
  db.close();
}
const user = text => ({ type: 14, payload: pb([[1, 14], [4, 3], [5, pb([[1, time()]])], [19, pb([[2, text]])]]) });
const tool = (id, name, args, result) => ({ type: 21, payload: pb([[1, 21], [4, 3], [5, pb([[1, time()], [4, pb([[1, id], [2, name], [3, JSON.stringify(args)]])]])], [140, pb([[2, pb([[1, result]])]])]]) });
const mcp = (id, server, toolName, args) => tool(id, 'call_mcp_tool', { Arguments: args, ServerName: server, ToolName: toolName }, 'ok');

test('its conversation read back: file tools link their files; Chattering\u2019s tools are an artifact and a widget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tools-'));
  try {
    const cwd = path.join(dir, 'work'), file = path.join(dir, '11111111-2222-4333-8444-555555555555.db');
    const page = '<!doctype html>' + 'x'.repeat(5000);
    writeDb(file, cwd, [
      user('go'),
      tool('c1', 'read_file', { Path: 'src/a.py', StartLine: 1, EndLine: 9 }, '1: a'),
      tool('c2', 'write_file', { Path: path.join(cwd, 'b.md'), Content: '# b' }, 'Created file.'),
      tool('c3', 'edit_file', { Path: path.join(cwd, 'b.md'), Target: '# b', Replacement: '# B' }, 'Edited.'),
      mcp('c4', 'chattering', 'artifact', { path: 'site/index.html', title: 'The site' }),
      mcp('c5', 'chattering', 'show', { html: page, title: 'Chart' }),
      mcp('c6', 'other', 'lookup', { q: 'x' }),
    ]);
    const { messages } = agy.parseAgyConversation(file);
    const tools = Object.fromEntries(messages.filter(m => m.role === 'tool').map(m => [m.id, m]));
    assert.equal(tools.c1.name, 'read'); assert.equal(tools.c1.path, path.join(cwd, 'src/a.py'));
    assert.equal(tools.c2.name, 'write'); assert.deepEqual(tools.c2.writes, [path.join(cwd, 'b.md')]);
    assert.equal(tools.c3.name, 'edit'); assert.deepEqual(tools.c3.writes, [path.join(cwd, 'b.md')]);
    assert.equal(tools.c4.name, 'artifact');
    assert.deepEqual(tools.c4.artifact, { kind: 'files', path: 'site/index.html', title: 'The site', type: 'auto' });
    assert.equal(tools.c4.path, path.join(cwd, 'site/index.html'));
    assert.equal(tools.c5.name, 'show');
    assert.deepEqual(tools.c5.artifact, { kind: 'widget', title: 'Chart', bytes: page.length });
    assert.equal(tools.c5.text, 'Chart', 'the transcript keeps the title, not the page');
    assert.equal(tools.c6.name, 'call_mcp_tool', 'another server\u2019s tool stays as it was');
    assert.equal(tools.c6.artifact, undefined);
    // The widget's page, whole, by its step or by its call alone (including v2's synthetic agy_s<idx> callId).
    assert.deepEqual(agy.agyToolArgs(file, tools.c5.eid, 'c5'), { server: 'chattering', tool: 'show', args: { html: page, title: 'Chart' } });
    assert.equal(agy.agyToolArgs(file, '', 'c5').args.html, page);
    assert.deepEqual(agy.agyToolArgs(file, '', 'agy_' + tools.c5.eid), { server: 'chattering', tool: 'show', args: { html: page, title: 'Chart' } });
    assert.equal(agy.agyToolArgs(file, '', 'nope'), null);
    assert.equal(agy.agyToolArgs(path.join(dir, 'missing.db'), '', 'c5'), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the tools server: its instructions; each call\u2019s conversation from Antigravity\u2019s _meta, where Chattering finds it', { timeout: 20000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // A person's conversations folder is a link into the people folder.
  const real = path.join(home, 'people', 'agy'); fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  fs.symlinkSync(real, path.join(home, '.gemini', 'antigravity-cli', 'conversations'));
  const id = '11111111-2222-4333-8444-555555555556';
  fs.writeFileSync(path.join(real, id + '.db'), '');
  const work = path.join(home, 'work'); fs.mkdirSync(work); fs.writeFileSync(path.join(work, 'page.html'), '<h1>hi</h1>');
  fs.writeFileSync(path.join(home, 'token'), 'tok\n');
  const seen = [];
  const server = http.createServer((req, res) => { let body = ''; req.on('data', d => body += d); req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null }); res.setHeader('Content-Type', 'application/json'); res.end(req.url.startsWith('/api/records') ? '{"text":"found"}' : '{"urls":[]}'); }); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const child = spawn(process.execPath, [path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js')], { cwd: work, env: { PATH: process.env.PATH, HOME: home, CHATTERING_PORT: String(server.address().port), CHATTERING_TOKEN_FILE: path.join(home, 'token') } });
  t.after(() => child.kill());
  let buf = ''; const got = new Map();
  child.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); got.set(m.id, m); } });
  const call = async (n, method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); for (let i = 0; i < 200 && !got.has(n); i++) await sleep(20); return got.get(n); };
  const init = await call(1, 'initialize', { protocolVersion: '2025-06-18' });
  assert.match(init.result.instructions, /call artifact with their path/);
  const meta = { 'antigravity.google/conversation_id': id, 'antigravity.google/artifacts_dir': '/x' };
  assert.match((await call(2, 'tools/call', { name: 'artifact', arguments: { path: 'page.html' }, _meta: meta })).result.content[0].text, /Opened/);
  const declared = seen.find(s => s.url === '/api/artifacts/declare');
  assert.equal(declared.body.session, path.join(real, id + '.db'), 'the conversation, where Chattering reads it');
  assert.equal(declared.body.path, path.join(work, 'page.html'));
  assert.equal(declared.auth, 'Bearer tok');
  await call(3, 'tools/call', { name: 'records_search', arguments: { q: 'kestrel' }, _meta: meta });
  const search = new URL('http://x' + seen.find(s => s.url.startsWith('/api/records/search')).url);
  assert.equal(search.searchParams.get('excludePath'), path.join(real, id + '.db'), 'its own conversation left out of its search');
  // A call that names no conversation (or not one of Antigravity's ids): none.
  await call(4, 'tools/call', { name: 'artifact', arguments: { path: 'page.html' }, _meta: { 'antigravity.google/conversation_id': '../x' } });
  assert.equal(seen.filter(s => s.url === '/api/artifacts/declare')[1].body.session, '');
});

test('Antigravity\u2019s settings, written as the account: Chattering\u2019s entries added, theirs kept, a broken file left alone', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-settings-'));
  try {
    const dir = path.join(home, '.gemini', 'config');
    const run = spec => JSON.parse(execFileSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(ROOT, 'person-ops.js'))}).call('agy.settings', ${JSON.stringify(spec)}).then(r => process.stdout.write(JSON.stringify(r)))`], { env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' }));
    const spec = {
      hooks: { 'chattering-modes': ai.modesHookGroup('/n/node', '/app/harness/agy-mode-hook.js') },
      mcp: { chattering: ai.mcpServer({ node: '/n/node', script: '/app/harness/terminal/chattering-mcp.js', port: 7433, tokenFile: '/h/.cache/token' }) },
    };
    // Nothing there yet (an empty mcp_config.json is how Antigravity leaves it).
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mcp_config.json'), '');
    assert.deepEqual(run(spec), { ok: true, problems: [] });
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcpCfg, { mcpServers: { chattering: { command: '/n/node', args: ['/app/harness/terminal/chattering-mcp.js'], env: { CHATTERING_PORT: '7433', CHATTERING_TOKEN_FILE: '/h/.cache/token' } } } });
    assert.match(JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'))['chattering-modes'].PreInvocation[0].command, /^\[ -z "\$CHATTERING_MODE_FILE" \] && echo "\{\}" \|\| "\/n\/node" "\/app\/harness\/agy-mode-hook\.js"$/);
    // Theirs: kept, beside an updated entry of Chattering's.
    fs.writeFileSync(path.join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { github: { url: 'https://x/mcp' }, chattering: { command: 'old' } }, extra: 1 }));
    fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ mine: { Stop: [] }, 'chattering-modes': { PreInvocation: [] } }));
    run(spec);
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(Object.keys(after.mcpServers).sort(), ['chattering', 'github']);
    assert.equal(after.extra, 1);
    assert.deepEqual(after.mcpServers.chattering, spec.mcp.chattering);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'))).sort(), ['chattering-modes', 'mine']);
    // Unchanged: not written again.
    const before = fs.statSync(path.join(dir, 'mcp_config.json')).mtimeMs;
    run(spec);
    assert.equal(fs.statSync(path.join(dir, 'mcp_config.json')).mtimeMs, before);
    // Broken: left as it is, and said.
    fs.writeFileSync(path.join(dir, 'mcp_config.json'), '{not json');
    const broken = run(spec);
    assert.equal(broken.ok, false);
    assert.match(broken.problems[0], /mcp_config\.json is not readable JSON/);
    assert.equal(fs.readFileSync(path.join(dir, 'mcp_config.json'), 'utf8'), '{not json');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the note: first, once; given again only when its words change; never mistaken for a context or a mode', () => {
  const note = ai.noteStep();
  assert.match(note.id, /^note-[0-9a-f]{16}$/);
  assert.equal(ai.noteStep().id, note.id, 'the same words, the same id');
  for (const words of ['`artifact` tool of the `chattering` MCP server', '`show`', 'records_search', 'file:// link', '#L12', '## References', 'https://doi.org/']) assert.ok(note.text.includes(words), words);
  const file = ai.hookFile({ chattering: note, context: { id: 'c', text: 'C' }, mode: { id: 'm', text: 'M' } });
  assert.deepEqual(file.steps.map(s => s.slot), ['chattering', 'context', 'mode']);
  let r = ai.pendingSteps(file, '');
  assert.deepEqual(r.steps.map(s => s.slot), ['chattering', 'context', 'mode']);
  r = ai.pendingSteps(file, JSON.stringify(r.sent));
  assert.deepEqual(r.steps, []);
  // A conversation from before the note (a v1 record: its mode): the note now.
  assert.deepEqual(ai.pendingSteps(ai.hookFile({ chattering: note, mode: { id: 'm', text: 'M' } }), 'm').steps.map(s => s.slot), ['chattering']);
  assert.equal(ai.contextOf(note.text), undefined);
  assert.equal(require('../agent-modes.js').switchOf(note.text), undefined);
});
