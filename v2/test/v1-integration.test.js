'use strict';
// End-to-end verification of the Chattering v2 Heart Transplant inside v1's
// real `server.js` + `app.html`:
//   1. Branch-preserving Pi JSONL tree import (no linear flattening)
//   2. Coordinator prompt modes, Regenerate, Ask Again, and /compact checkpointing
//   3. Real v1 server.js: /api/v2/* routes, /api/v2/ws, /api/search integration
//   4. Strict multi-user isolation (Owner vs Member cannot see each other's v2 chats)
//   5. Real headless Chromium against v1 app.html: 1-click v2 toggle, rich v1
//      markdown + tables, smooth zero-wipe in-place DOM reconciliation,
//      Context Finder bridge, and 1-click return to Classic view.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { buildHandoffContext } = require('../protocol/handoff.js');
const { parseExternalSessionFile } = require('../hands/external-sessions.js');

const ROOT = path.join(__dirname, '..', '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

const until = async (fn, ms = 25000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 120));
  }
};

function findChrome() {
  for (const bin of ['chromium', 'google-chrome', 'chromium-browser']) {
    try {
      const p = execFileSync('which', [bin], { encoding: 'utf8' }).trim();
      if (p) return p;
    } catch {}
  }
  return null;
}

test('Branch-preserving Pi JSONL import preserves sibling edits and parallel branches', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-pi-tree-'));
  const file = path.join(tmp, 'session.jsonl');
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-tree-1', cwd: '/tmp/proj' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'First question' } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', provider: 'anthropic', model: 'claude', content: [{ type: 'text', text: 'Answer A' }] } }),
    JSON.stringify({ type: 'message', id: 'a2', parentId: 'u1', message: { role: 'assistant', provider: 'google', model: 'gemini', content: [{ type: 'text', text: 'Answer B' }] } }),
    JSON.stringify({ type: 'message', id: 'u2', parentId: 'a2', message: { role: 'user', content: 'Follow up on B' } }),
  ];
  fs.writeFileSync(file, lines.join('\n') + '\n');

  const nb = new MasterNotebook(':memory:');
  try {
    const parsed = await parseExternalSessionFile('pi', file);
    assert.equal(parsed.isTree, true);
    assert.equal(parsed.nodes.length, 4);

    const conv = nb.importParsedConversation({
      sourceKey: 'pi:' + file,
      harness: 'pi',
      sourcePath: file,
      title: 'Tree test',
      cwd: '/tmp/proj',
      projectId: 'proj',
    }, parsed, { ownerId: 'owner' });

    const nodes = nb.getConversationNodes(conv.id);
    assert.equal(nodes.length, 4);
    const u1 = nodes.find(n => n.text === 'First question');
    const a1 = nodes.find(n => n.text === 'Answer A');
    const a2 = nodes.find(n => n.text === 'Answer B');
    const u2 = nodes.find(n => n.text === 'Follow up on B');
    assert.equal(a1.parentId, u1.id);
    assert.equal(a2.parentId, u1.id);
    assert.equal(u2.parentId, a2.id);
    assert.equal(conv.headNodeId, u2.id);

    const binding = nb.getNativeBinding(conv.id, 'pi', 'default', u2.id);
    assert.ok(binding && binding.nativeSessionId === 'pi-tree-1');
  } finally {
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Coordinator: prompt modes, regenerate sibling, ask-again, and /compact handoff slicing', async () => {
  const nb = new MasterNotebook(':memory:');
  const promptsSeen = [];
  const specsSeen = [];
  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [{
          connectionId: 'agy:default',
          agentId: 'agy',
          account: 'default',
          accountLabel: 'Antigravity',
          available: true,
          defaultModelId: 'gemini-4-neon',
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
          capabilities: {
            look: { state: 'supported' },
            ask: { state: 'unsupported', reason: 'use fallback' },
            full: { state: 'supported' },
            images: { state: 'supported' },
          },
        }];
      }
      return {};
    },
    async startRun(spec, handlers) {
      promptsSeen.push(spec.promptText);
      specsSeen.push(spec);
      if (spec.promptText.includes('STUCK_TURN') && promptsSeen.length === 1) {
        // Stay stuck with 0 output until aborted
        this._stuck = { runId: spec.runId, handlers };
        return { started: true };
      }
      setTimeout(() => {
        const reply = spec.promptText.includes('Summarize this conversation')
          ? 'COMPACT SUMMARY: decided on heart transplant.'
          : `Reply #${promptsSeen.length}`;
        handlers.onEvent({ kind: 'text_delta', delta: reply });
        handlers.onDone({ status: 'completed', text: reply, nativeSessionId: 'sess-' + promptsSeen.length });
      }, 15);
      return { started: true };
    },
    async abortRun(runId) {
      if (this._stuck && this._stuck.runId === runId) {
        const h = this._stuck.handlers;
        this._stuck = null;
        h.onDone({ status: 'cancelled', text: '' });
      }
      return { ok: true };
    },
    async respondApproval() { return { ok: true }; },
  };

  const coord = new AgentCoordinator({
    notebook: nb,
    hands: fakeHands,
    resolveMode: key => key === 'coding' ? { key: 'coding', label: 'Coding', instructions: 'Be concise and practical.' } : null,
  });

  try {
    const conv = nb.createConversation({ title: 'Power test', cwd: '/tmp', ownerId: 'owner' });

    // 1. Prompt mode passed via spec.modeStep (for system-prompt delivery, keeping user prompt clean)
    const r1 = await coord.sendMessage(conv.id, {
      text: 'STUCK_TURN hello',
      modeKey: 'coding',
      accessMode: 'full',
      targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', effort: 'normal' }],
    });
    assert.ok(specsSeen[0].modeStep, 'modeStep passed to adapter for system prompt');
    assert.match(specsSeen[0].modeStep.text, /Current prompt mode: Coding/);
    assert.match(specsSeen[0].modeStep.text, /Be concise and practical/);
    assert.doesNotMatch(promptsSeen[0], /chattering-mode/, 'user prompt stays clean without mode wrapper');

    const retry = await coord.askAgain(conv.id, r1.assistantNodes[0].id);
    await until(() => nb.getNode(retry.assistantNode.id).status === 'completed', 5000, 'askAgain completion');
    assert.equal(nb.getNode(r1.assistantNodes[0].id).status, 'cancelled');
    assert.equal(nb.getNode(retry.assistantNode.id).parentId, r1.userNode.id);

    // 2. Regenerate creates another sibling on the same user turn
    const regen = await coord.regenerateAnswer(conv.id, r1.userNode.id);
    await until(() => nb.getNode(regen.assistantNode.id).status === 'completed', 5000, 'regenerate completion');
    const siblings = nb.getConversationNodes(conv.id).filter(n => n.parentId === r1.userNode.id);
    assert.equal(siblings.length, 3);

    // 3. Compact creates a `compact` checkpoint node and slices handoff history from it!
    const comp = await coord.compactConversation(conv.id);
    await until(() => nb.getNode(comp.compactNode.id).status === 'completed', 5000, 'compact completion');
    const pathNodes = nb.getPathToNode(conv.id, comp.compactNode.id);
    const handoff = buildHandoffContext(pathNodes, { targetAgentName: 'Claude' });
    assert.equal(handoff.turns.length, 2);
    assert.match(handoff.turns[0].text, /COMPACT SUMMARY: decided on heart transplant/);
  } finally {
    nb.close();
  }
});

test('Real v1 server.js + Chromium E2E: multi-user isolation, /api/search, v2 toggle, rich markdown, and zero-wipe streaming', { timeout: 90000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-v1-int-'));
  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{}');

  const port = await freePort();
  const tlsPort = await freePort();
  const { homeEnv } = require('../../test/helpers/home-env.js');

  // Exercise the real server -> account host -> Hands -> CLI boundary. The
  // standalone smoke test inherited process.env and missed the integrated
  // launch dropping HOME/PATH in favour of the two identity variables.
  const fakeAgy = path.join(home, 'agy-fixture');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
const assert = require('node:assert/strict');
assert.equal(process.env.HOME, ${JSON.stringify(home)});
assert.ok(process.env.PATH, 'PATH must reach the CLI');
assert.equal(process.env.XDG_CACHE_HOME, ${JSON.stringify(path.join(home, '.cache'))});
assert.ok(process.env.CHATTERING_USER, 'identity must reach the CLI too');
if (process.argv.includes('--version')) { console.log('fixture-agy'); process.exit(0); }
if (process.argv.includes('models')) {
  console.log(JSON.stringify({command:{data:{models:[{id:'gemini-4-neon-high',label:'Gemini 4 Neon (High)'}]}}}));
  process.exit(0);
}
if (process.argv.includes('/usage')) { console.log('{}'); process.exit(0); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  assert.equal(msg.event, 'user');
  const txt = JSON.stringify(msg);
  if (txt.includes('SHOW_WIDGET_TRUNCATED')) {
    const fs = require('node:fs'), path = require('node:path');
    const { DatabaseSync } = require('node:sqlite');
    const convDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const cid = 'fixture-agy-widget';
    const db = new DatabaseSync(path.join(convDir, cid + '.db'));
    db.exec('create table if not exists steps (idx integer primary key, step_type integer, status integer, step_payload blob)');
    const encVarint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
    const encField = (num, buf) => Buffer.concat([encVarint((num << 3) | 2), encVarint(buf.length), buf]);
    const encStr = (num, s) => encField(num, Buffer.from(String(s), 'utf8'));
    const fullHtml = '<!doctype html><html><head><style>' + '/* css-pad */\\n'.repeat(60) + '</style></head><body><h1 id="ok">Widget Rendered Full</h1></body></html>';
    const callBuf = Buffer.concat([encStr(1, 'call_w_99'), encStr(2, 'call_mcp_tool'), encStr(3, JSON.stringify({ ServerName: 'chattering', ToolName: 'show', Arguments: { title: 'Live Widget', html: fullHtml } }))]);
    db.prepare('insert or replace into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(2, 25, 3, encField(5, encField(4, callBuf)));
    db.close();
    console.log(JSON.stringify({event:'init',conversation_id:cid}));
    console.log(JSON.stringify({event:'step_update',step_update:{step_index:2,tool_info:{name:'call_mcp_tool',parameters:{ServerName:'chattering',ToolName:'show',Arguments:{title:'Live Widget',html:fullHtml.slice(0,512)+'…'}}},state:'DONE'}}));
    console.log(JSON.stringify({event:'step_update',step_update:{step_index:3,text_delta:'Here is your widget!',state:'DONE'}}));
    console.log(JSON.stringify({event:'result',result:{conversation_id:cid,status:'SUCCESS'}}));
    return;
  }
  console.log(JSON.stringify({event:'init',conversation_id:'fixture-agy-env'}));
  if (txt.includes('SLOW_SIDEBAR_RUN')) {
    setTimeout(() => {
      console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:'Slow run finished',state:'DONE'}}));
      console.log(JSON.stringify({event:'result',result:{conversation_id:'fixture-agy-env',status:'SUCCESS'}}));
    }, 600);
    return;
  }
  console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:'Antigravity environment OK',state:'DONE'}}));
  console.log(JSON.stringify({event:'result',result:{conversation_id:'fixture-agy-env',status:'SUCCESS'}}));
});
`, { mode: 0o755 });
  const unusedCli = path.join(home, 'unused-cli');
  fs.writeFileSync(unusedCli, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });

  const previewPort = await freePort();
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: String(tlsPort),
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_DIR: agentDir,
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'test-tok',
      CHATTERING_AGY: fakeAgy,
      CHATTERING_CLAUDE: unusedCli,
      CHATTERING_CODEX: unusedCli,
      CHATTERING_PI: unusedCli,
      CHATTERING_MUSE: unusedCli,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  t.after(async () => {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const ownerAuth = { Authorization: 'Bearer test-tok' };
  const get = (p, cookie) => fetch(base + p, { headers: cookie ? { Cookie: cookie } : ownerAuth });
  const post = (p, body, cookie) => fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : ownerAuth) },
    body: JSON.stringify(body),
  });

  try {
    await until(async () => {
      try { return (await get('/api/v2/health')).ok; } catch { return false; }
    }, 30000, 'v1 server with v2 bridge');
  } catch (e) {
    throw new Error(e.message + '\n--- server log ---\n' + log.slice(-3000));
  }

  // 1. Health + Modes + Plan Limits endpoints
  const health = await (await get('/api/v2/health')).json();
  assert.equal(health.ok, true);
  assert.equal(health.embedded, true);

  const modesRes = await (await get('/api/v2/modes')).json();
  assert.ok(Array.isArray(modesRes.modes), 'returns prompt modes list');

  const put = (p, body, cookie) => fetch(base + p, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : ownerAuth) },
    body: JSON.stringify(body),
  });
  const patch = (p, body, cookie) => fetch(base + p, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : ownerAuth) },
    body: JSON.stringify(body),
  });

  // 2. Multi-user isolation + explicit sharing (PUT /api/access) + shared project memory
  const sharedProjDir = path.join(home, 'Projects', 'shared-lab');
  fs.mkdirSync(sharedProjDir, { recursive: true });
  fs.writeFileSync(path.join(sharedProjDir, 'AGENTS.md'), 'Shared lab local instructions.\n');
  const crypto = require('node:crypto');
  const sharedSlug = `shared-lab-${crypto.createHash('sha256').update('shared-lab').digest('hex').slice(0, 8)}`;
  const hubMemDir = path.join(home, 'notes', 'chattering', 'projects', sharedSlug);
  fs.mkdirSync(hubMemDir, { recursive: true });
  fs.writeFileSync(path.join(hubMemDir, 'overview.md'), 'Hub shared overview for shared-lab.\n');

  const ownerConv = (await (await post('/api/v2/conversations', { title: 'Owner private roadmap', cwd: home })).json()).conversation;
  assert.ok(ownerConv && ownerConv.id);

  const agents = await (await get('/api/v2/agents')).json();
  const agyConnection = agents.connections.find(c => c.agentId === 'agy' && c.account === 'default');
  assert.ok(agyConnection && agyConnection.available, agyConnection?.unavailableReason || 'Antigravity must be available');
  assert.equal(agyConnection.defaultModelId, 'gemini-4-neon');
  const sent = await post(`/api/v2/conversations/${ownerConv.id}/send`, {
    text: 'Check the launch environment', accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
  });
  assert.equal(sent.status, 200, await sent.text());
  const answered = await until(async () => {
    const snap = await (await get(`/api/v2/conversations/${ownerConv.id}`)).json();
    return snap.nodes.find(n => n.kind === 'assistant' && n.status !== 'running');
  }, 5000, 'Antigravity reply through the integrated Hands worker');
  assert.equal(answered.status, 'completed', answered.errorText);
  assert.equal(answered.text, 'Antigravity environment OK');

  const added = await (await post('/api/users/add', { name: 'LillyTest' })).json();
  assert.ok(added.inviteLink, 'invite link created: ' + JSON.stringify(added));
  const tok = new URL(added.inviteLink).searchParams.get('token');
  const signIn = await fetch(base + '/?token=' + encodeURIComponent(tok), { redirect: 'manual' });
  const lillyCookie = (signIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(lillyCookie, 'Lilly received session cookie');

  // Household sharing model (design/46):
  //   - Household members on the same machine see & act on unhidden conversations by default.
  //   - Hiding a conversation (`mode: 'listed', listed: {}`) removes it from lists, search, and direct reads.
  //   - Explicit `see` -> read-only (`canAct: false`, PATCH 403); `act` -> writable; back to `everyone` -> shared again!
  //   - Owner always sees every conversation on this machine (even hidden member chats).
  const lillyDefault = await get(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, lillyCookie);
  assert.equal(lillyDefault.status, 200, 'Household member sees unhidden owner v2 chat by default');
  assert.equal((await lillyDefault.json()).canAct, true, 'Household member can act by default');

  const hideFromLilly = await put('/api/access', {
    id: 'v2:' + ownerConv.id,
    mode: 'listed',
    listed: {},
  });
  assert.equal(hideFromLilly.status, 200, 'Owner hides v2 conversation from household');

  const lillyList = await (await get('/api/v2/conversations', lillyCookie)).json();
  assert.equal(lillyList.conversations.some(c => c.id === ownerConv.id), false, 'Lilly must not see hidden owner v2 chats');
  const lillyPeek = await get(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, lillyCookie);
  assert.equal(lillyPeek.status, 403, 'Lilly direct fetch of hidden owner v2 chat must return 403');
  const lillyRecords = await (await get('/api/records/search?q=Antigravity', lillyCookie)).json();
  assert.equal((lillyRecords.hits || []).some(h => h.key === 'v2:' + ownerConv.id), false, 'Lilly /api/records/search must not leak hidden owner v2 chat');
  const lillyMoveDenied = await put('/api/conversation/project', { id: 'v2:' + ownerConv.id, project: 'shared-lab' }, lillyCookie);
  assert.equal(lillyMoveDenied.status, 403, 'Lilly PUT /api/conversation/project must be 403 on hidden owner v2 chat');

  // Explicit sharing via /api/access: Owner grants Lilly read-only ('see'), then read-write ('act'), then 'everyone'!
  const grantSee = await put('/api/access', {
    id: 'v2:' + ownerConv.id,
    mode: 'listed',
    listed: { ['user:' + added.user.id]: 'see' },
  });
  assert.equal(grantSee.status, 200, 'Owner can share v2 conversation via /api/access');
  const lillySee = await get(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, lillyCookie);
  assert.equal(lillySee.status, 200, 'Lilly can read explicitly shared v2 chat');
  const lillySeeData = await lillySee.json();
  assert.equal(lillySeeData.canAct, false, 'read-only shared chat marks canAct=false');
  const lillyMutateDenied = await patch(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, { title: 'Nope' }, lillyCookie);
  assert.equal(lillyMutateDenied.status, 403, 'read-only shared chat refuses mutations');

  const grantAct = await put('/api/access', {
    id: 'v2:' + ownerConv.id,
    mode: 'listed',
    listed: { ['user:' + added.user.id]: 'act' },
  });
  assert.equal(grantAct.status, 200);
  const lillyMutateOk = await patch(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, { title: 'Shared roadmap (edited)' }, lillyCookie);
  assert.equal(lillyMutateOk.status, 200, 'act-shared v2 chat allows edits');

  // Switching back to "everyone on this machine" must keep it shared with household members (not hide it!)
  const backToEveryone = await put('/api/access', {
    id: 'v2:' + ownerConv.id,
    mode: 'everyone',
    listed: {},
  });
  assert.equal(backToEveryone.status, 200);
  const lillyAfterEveryone = await get(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, lillyCookie);
  assert.equal(lillyAfterEveryone.status, 200, 'Switching share rule back to everyone keeps v2 chat visible to household');

  // Hub shared project memory loads for Lilly via /api/v2/projects/memory!
  const memRes = await (await get(`/api/v2/projects/memory?cwd=${encodeURIComponent(sharedProjDir)}&projectId=shared-lab`, lillyCookie)).json();
  assert.ok(memRes.memory && memRes.memory.text.includes('Hub shared overview for shared-lab'), 'hub NOTES_DIR project memory loads for Lilly');
  assert.ok(memRes.memory.text.includes('Shared lab local instructions'), 'local AGENTS.md also merged');

  // Lilly creates her own v2 conversation and hides it: Owner ALWAYS sees everything on this machine (design/46),
  // while another household member (or guest) cannot!
  const lillyConv = (await (await post('/api/v2/conversations', { title: 'Lilly quantum spectroscopy notes', cwd: home }, lillyCookie)).json()).conversation;
  assert.ok(lillyConv && lillyConv.id);
  const lillyHide = await put('/api/access', { id: 'v2:' + lillyConv.id, mode: 'listed', listed: {} }, lillyCookie);
  assert.equal(lillyHide.status, 200, 'Lilly can hide her own v2 conversation');
  const ownerList = await (await get('/api/v2/conversations')).json();
  assert.equal(ownerList.conversations.some(c => c.id === lillyConv.id), true, 'Owner sees all conversations on this machine');

  const lillySearch = await (await get('/api/search?q=spectroscopy', lillyCookie)).json();
  assert.ok(lillySearch.groups.some(g => g.v2 && g.v2Id === lillyConv.id), 'v1 /api/search finds Lilly v2 chat');

  // Invited Guest flow (POST /api/invites + /invite/claim):
  //   - Guest sees ONLY their invited project (`shared-lab`), never unshared conversations
  //   - Guest GET /api/v2/agents (even with no query params!) and /api/v2/projects/memory succeed (not 403!)
  //   - Guest reading a shared v2 conversation gets canAct=false on read-only invite
  const sharedConv = (await (await post('/api/v2/conversations', { title: 'Shared lab kickoff', cwd: sharedProjDir, projectId: 'shared-lab' })).json()).conversation;
  assert.ok(sharedConv && sharedConv.id);
  const sharedSend = await post(`/api/v2/conversations/${sharedConv.id}/send`, {
    text: 'Kickoff note for shared-lab', accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
  });
  assert.equal(sharedSend.status, 200, await sharedSend.text());
  await until(async () => {
    const snap = await (await get(`/api/v2/conversations/${sharedConv.id}`)).json();
    return snap.nodes.find(n => n.kind === 'assistant' && n.status !== 'running');
  }, 5000, 'shared-lab kickoff reply');
  const invRes = await (await post('/api/invites', { project: 'shared-lab', right: 'see', name: 'GuestViewer' })).json();
  assert.ok(invRes.link, 'project invite link created: ' + JSON.stringify(invRes));
  const invSecret = new URL(invRes.link).searchParams.get('invite');
  const claimRes = await fetch(base + '/invite/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ invite: invSecret, name: 'GuestViewer' }).toString(),
    redirect: 'manual',
  });
  const guestCookie = (claimRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(guestCookie, 'Guest claimed invite and received session cookie');

  const guestBlockedLoose = await get(`/api/v2/conversations/${encodeURIComponent(ownerConv.id)}`, guestCookie);
  assert.equal(guestBlockedLoose.status, 403, 'Guest cannot see unshared owner v2 chat');
  const guestBlockedLilly = await get(`/api/v2/conversations/${encodeURIComponent(lillyConv.id)}`, guestCookie);
  assert.equal(guestBlockedLilly.status, 403, 'Guest cannot see Lilly v2 chat');
  const guestSharedSnap = await get(`/api/v2/conversations/${encodeURIComponent(sharedConv.id)}`, guestCookie);
  assert.equal(guestSharedSnap.status, 200, 'Guest sees v2 chat inside their invited project');
  assert.equal((await guestSharedSnap.json()).canAct, false, 'Read-only guest gets canAct=false');
  const guestMutateBlocked = await patch(`/api/v2/conversations/${encodeURIComponent(sharedConv.id)}`, { title: 'Guest hijack' }, guestCookie);
  assert.equal(guestMutateBlocked.status, 403, 'Read-only guest cannot mutate shared v2 chat');
  const guestMem = await get(`/api/v2/projects/memory?cwd=${encodeURIComponent(sharedProjDir)}&projectId=shared-lab`, guestCookie);
  assert.equal(guestMem.status, 200, 'Guest /api/v2/projects/memory returns 200 (not 403)');
  const guestMemData = await guestMem.json();
  assert.ok(guestMemData.memory && guestMemData.memory.text.includes('Hub shared overview for shared-lab'), 'Guest loads shared project memory');
  const guestAgents = await get('/api/v2/agents', guestCookie);
  assert.equal(guestAgents.status, 200, 'Guest GET /api/v2/agents without query params does not 403');
  const guestAgentsData = await guestAgents.json();
  assert.ok((guestAgentsData.connections || []).every(c => c.agentId === 'pi'), 'Guest /api/v2/agents exposes Pi only');

  // Public share-by-link (snapshot & live) works cleanly on a v2 conversation and serves messages to a visitor!
  const v2ShareSnap = await post('/api/shares', { kind: 'conversation', key: 'v2:' + ownerConv.id, mode: 'snapshot' });
  assert.equal(v2ShareSnap.status, 200, 'POST /api/shares snapshot works on v2 conversation');
  const v2ShareData = await v2ShareSnap.json();
  assert.ok(v2ShareData.share && v2ShareData.share.id, 'v2 share created');
  const v2Scan = await get('/api/shares/scan?key=' + encodeURIComponent('v2:' + ownerConv.id));
  assert.equal(v2Scan.status, 200, 'GET /api/shares/scan works on v2 conversation');
  const localShareLink = (v2ShareData.share.links || []).find(l => l.where === 'local');
  assert.ok(localShareLink && localShareLink.url, 'v2 share has local link');
  const shareUrlObj = new URL(localShareLink.url);
  const shareSecret = shareUrlObj.hash.replace(/^#(k=)?/, '');
  const shareBase = shareUrlObj.origin + shareUrlObj.pathname.replace(/\/$/, '');
  const openVisitor = await fetch(shareBase + '/open', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: shareSecret }),
  });
  assert.equal(openVisitor.status, 200, 'Visitor opens v2 share link');
  const visitorCookie = (openVisitor.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(visitorCookie, 'Visitor received share session cookie');
  const visitorSess = await (await fetch(shareBase + '/api/session', { headers: { Cookie: visitorCookie } })).json();
  assert.ok(Array.isArray(visitorSess.messages) && visitorSess.messages.some(m => /Antigravity environment OK/.test(m.text || '')), 'Visitor reads v2 conversation messages through share link');

  // 3. Real Headless Chromium E2E against v1 app.html + v2 Heart Transplant!
  const chrome = findChrome();
  if (!chrome) return;

  const debugPort = await freePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-v1-chrome-'));
  const chromeProc = spawn(chrome, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore' });

  t.after(() => {
    try { chromeProc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });

  const wsUrl = await until(async () => {
    try {
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
      const page = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
      return page ? page.webSocketDebuggerUrl : null;
    } catch { return null; }
  }, 15000, 'Chromium CDP');

  const cdp = new WebSocket(wsUrl);
  t.after(() => {
    try { cdp.close(); } catch {}
  });
  await new Promise((resolve, reject) => {
    cdp.addEventListener('open', resolve, { once: true });
    cdp.addEventListener('error', reject, { once: true });
  });
  let cdpId = 1;
  const cdpWait = new Map();
  const consoleErrors = [];
  cdp.addEventListener('message', ev => {
    const msg = JSON.parse(ev.data);
    if (msg.id && cdpWait.has(msg.id)) {
      const { resolve, reject } = cdpWait.get(msg.id);
      cdpWait.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params.exceptionDetails.text || 'Runtime exception');
    }
  });
  const sendCdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = cdpId++;
    cdpWait.set(id, { resolve, reject });
    cdp.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expr => {
    const r = await sendCdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  };

  await sendCdp('Runtime.enable');
  await sendCdp('Page.enable');
  await sendCdp('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await sendCdp('Page.navigate', { url: base + '/?token=test-tok' });

  // Wait for v1 app.html to finish initial boot & route dispatch
  await until(() => evalJs(`window.appBooted === true && Boolean(document.getElementById('newLoose'))`), 15000, 'v1 app shell');

  // Verify NO competing v2 toggle button clutter, and clicking '+ new' goes straight into unified v2 chat!
  const hasToggleClutter = await evalJs(`Boolean(document.getElementById('v2ToggleBtn') || document.getElementById('sideV2Btn'))`);
  assert.equal(hasToggleClutter, false, 'No duplicate v2/Classic toggle buttons in header or sidebar');

  await evalJs(`document.getElementById('newLoose').click()`);
  await until(() => evalJs(`Boolean(document.querySelector('.v2-chat-root.v2-embedded [data-input]') && window.__chatteringV2)`), 15000, 'embedded v2 chat mount');

  // Verify ZERO duplicate inner sidebar inside embedded v2!
  const hasInnerSidebar = await evalJs(`Boolean(document.querySelector('.v2-chat-root.v2-embedded .sidebar'))`);
  assert.equal(hasInnerSidebar, false, 'Embedded v2 must NOT render a duplicate inner sidebar');

  // Verify v2 composer floats scoped inside .main-col and is NOT hijacked by v1's fixed-position composer-dock!
  const compGeo = await evalJs(`(() => {
    const dock = document.querySelector('.v2-chat-root .composer-dock');
    const col = document.querySelector('.v2-chat-root .main-col');
    const dr = dock.getBoundingClientRect();
    const cr = col.getBoundingClientRect();
    return { pos: getComputedStyle(dock).position, inside: dr.left >= cr.left - 1 && dr.right <= cr.right + 1 };
  })()`);
  assert.equal(compGeo.pos, 'absolute', 'v2 composer-dock floats absolutely inside .main-col (not fixed)');
  assert.equal(compGeo.inside, true, 'v2 composer-dock stays bounded within .main-col');

  // Verify rich v1 markdown (tables + code) AND zero-wipe in-place streaming reconciliation!
  const streamCheck = await evalJs(`(async () => {
    const h = window.__chatteringV2;
    const s = h.store;
    // Exercise the classic .toolgroup.v2-steps surface here (Step Ribbon is on by default
    // and tested in v2/test/step-ribbon.test.js).
    s.setStepDisplayMode('classic');
    s.activeConvId = 'sim_conv';
    s.conversation = { id: 'sim_conv', title: 'Sim', cwd: '/tmp', headNodeId: 'a2' };
    s.nodes = new Map([
      ['u1', { id: 'u1', parentId: null, kind: 'user', status: 'completed', text: 'Turn 1', updatedAt: '2026-11-23T10:00:00Z' }],
      ['a1', { id: 'a1', parentId: 'u1', kind: 'assistant', status: 'completed', agentId: 'agy', modelLabel: 'Gemini 4 Neon', text: '| A | B |\\n|---|---|\\n| 1 | 2 |', blocks: [{ kind: 'text', text: '| A | B |\\n|---|---|\\n| 1 | 2 |' }], updatedAt: '2026-11-23T10:00:01Z' }],
      ['u2', { id: 'u2', parentId: 'a1', kind: 'user', status: 'completed', text: 'Turn 2', updatedAt: '2026-11-23T10:00:02Z' }],
      ['a2', { id: 'a2', parentId: 'u2', kind: 'assistant', status: 'running', agentId: 'agy', modelLabel: 'Gemini 4 Neon', text: 'Hel', blocks: [{ kind: 'thinking', text: 'Deep thought' }, { kind: 'text', text: 'Hel' }], updatedAt: '2026-11-23T10:00:03Z' }],
    ]);
    s.emit('timeline');

    const turn1ElBefore = document.querySelector('[data-node-id="a1"]');
    const hasTable = Boolean(turn1ElBefore && turn1ElBefore.querySelector('table'));
    const det = document.querySelector('[data-node-id="a2"] details');
    if (det) det.open = false; // user collapses thinking mid-stream!

    // Simulate streaming chunk on a2 (including an edit tool and a delegate tool):
    s.nodes.set('a2', {
      id: 'a2', parentId: 'u2', kind: 'assistant', status: 'running', agentId: 'agy', modelLabel: 'Gemini 4 Neon',
      text: 'Hello streaming world!',
      blocks: [
        { kind: 'thinking', text: 'Deep thought' },
        { kind: 'tool', callId: 't_ed1', name: 'edit', args: { path: '/tmp/demo/app.js', oldText: 'const a = 1;', newText: 'const a = 2;\\nconst b = 3;' }, output: 'ok', done: true },
        { kind: 'tool', callId: 't_dg1', name: 'delegate', args: { title: 'Parallel worker' }, output: '{"id":"11111111-1111-4111-8111-111111111111"}', done: true },
        { kind: 'tool', callId: 't_sub1', name: 'invoke_subagent', args: { Role: 'PR Loop Maintainer', TypeName: 'self', Model: 'flash' }, output: '', done: true, subagents: [{ id: 't_sub1', title: 'PR Loop Maintainer', role: 'self', model: 'flash', status: 'running', stepCount: 52, summary: 'Polling PR #2899 checks…', steps: ['schedule: Poll PR #2899'], sessionId: '3373bc87-46a8-46a0-b48c-b656e70ca4e3' }] },
        { kind: 'text', text: 'Hello streaming world!' },
      ],
      updatedAt: '2026-11-23T10:00:04Z',
    });
    s.emit('timeline');

    const turn1ElAfter = document.querySelector('[data-node-id="a1"]');
    const detAfter = document.querySelector('[data-node-id="a2"] details.toolgroup.v2-steps');
    const a2Text = document.querySelector('[data-node-id="a2"] .md-body')?.textContent || '';
    const a1Style = turn1ElAfter ? getComputedStyle(turn1ElAfter) : null;
    const v2Root = document.querySelector('.v2-chat-root.v2-embedded');
    const v2Font = v2Root ? getComputedStyle(v2Root).getPropertyValue('--font-sans').trim() : '';
    const v1Font = getComputedStyle(document.documentElement).getPropertyValue('--font').trim();
    const a1HasMdClass = Boolean(turn1ElAfter && turn1ElAfter.querySelector('.md.md-body'));
    const a2HasToolgroup = Boolean(detAfter);
    const a2HasStepChanges = Boolean(
      document.querySelector('[data-node-id="a2"] .sc-strip .sc-row[data-file-diff="/tmp/demo/app.js"][data-sc-calls]')
      || document.querySelector('[data-node-id="a2"] .v2-sc-strip .v2-sc-row')
    );
    const a2HasDelegateCard = Boolean(document.querySelector('[data-node-id="a2"] .dg-cards .dg-card[data-dg-id="11111111-1111-4111-8111-111111111111"]'));
    const a2SubPopoutEl = document.querySelector('[data-node-id="a2"] .v2-sub-popouts .v2-sub-popout');
    const a2HasSubagentPopout = Boolean(a2SubPopoutEl && a2SubPopoutEl.dataset.tone === 'live' && a2SubPopoutEl.querySelector('[data-open-subagent-id="3373bc87-46a8-46a0-b48c-b656e70ca4e3"]') && a2SubPopoutEl.textContent.includes('52 steps'));
    const liveStripEl = document.querySelector('.v2-chat-root [data-v2-live-strip]');
    const liveStripVisible = Boolean(liveStripEl && !liveStripEl.hidden);
    const liveStripText = liveStripEl ? (liveStripEl.querySelector('[data-v2-ls-sum]')?.textContent || '') : '';
    const lsLine = document.querySelector('.v2-chat-root [data-v2-ls-line]');
    if (lsLine) lsLine.click();
    const glassWallEl = document.querySelector('.v2-chat-root [data-v2-ls-full]');
    const glassWallOpened = Boolean(glassWallEl && !glassWallEl.hidden && glassWallEl.textContent.includes('Deep thought'));
    if (lsLine) lsLine.click();

    // Floating corners (#filesToggle / #sideUnfold) must cover zero clickable v2 controls
    const checkCornerOverlaps = () => {
      const floats = [...document.querySelectorAll('#filesToggle, #sideUnfold')]
        .filter(e => e.checkVisibility()).map(e => e.getBoundingClientRect());
      const hits = [];
      for (const el of document.querySelectorAll('.v2-chat-root button, .v2-chat-root input, .v2-chat-root summary')) {
        if (!el.checkVisibility()) continue;
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (floats.some(f => r.left < f.right && r.right > f.left && r.top < f.bottom && r.bottom > f.top)) {
          hits.push(el.tagName + '.' + el.className);
        }
      }
      return hits;
    };
    const overlapsOpen = checkCornerOverlaps();
    if (typeof setSideFold === 'function') setSideFold(true);
    const overlapsFolded = checkCornerOverlaps();
    if (typeof setSideFold === 'function') setSideFold(false);

    return {
      hasTable,
      sameTurn1DomNode: turn1ElBefore === turn1ElAfter,
      detailsStayedClosed: detAfter ? detAfter.open === false : false,
      a2Text,
      singleProseBorderless: a1Style ? a1Style.borderTopWidth === '0px' : false,
      answerWhiteSpaceNormal: a1Style ? a1Style.whiteSpace === 'normal' : false,
      fontInherited: !v1Font || v2Font.includes(v1Font.split(',')[0].trim()),
      a1HasMdClass,
      a2HasToolgroup,
      a2HasStepChanges,
      a2HasDelegateCard,
      a2HasSubagentPopout,
      liveStripVisible,
      liveStripText,
      glassWallOpened,
      overlapsOpen,
      overlapsFolded,
    };
  })()`);

  assert.equal(streamCheck.hasTable, true, 'v1 mdRender renders tables inside v2');
  assert.equal(streamCheck.sameTurn1DomNode, true, 'Turn 1 DOM node is NOT wiped during Turn 2 streaming');
  assert.equal(streamCheck.detailsStayedClosed, true, 'Live steps stay calmly folded while streaming');
  assert.match(streamCheck.a2Text, /Hello streaming world!/);
  assert.equal(streamCheck.singleProseBorderless, true, 'Single assistant reply renders as quiet borderless prose');
  assert.equal(streamCheck.answerWhiteSpaceNormal, true, '.answer-card overrides global .msg pre-wrap to prevent whitespace leaks');
  assert.equal(streamCheck.fontInherited, true, 'Embedded v2 inherits Chattering --font');
  assert.equal(streamCheck.a1HasMdClass, true, 'Embedded v2 uses v1 .md class for markdown parity');
  assert.equal(streamCheck.a2HasToolgroup, true, 'Thinking/tool steps group into Classic .toolgroup pill');
  assert.equal(streamCheck.a2HasStepChanges, true, 'Edited files render inline StepChanges strip below the step pill');
  assert.equal(streamCheck.a2HasDelegateCard, true, 'delegate tool calls pop out as inline .dg-card rows below the step pill');
  assert.equal(streamCheck.a2HasSubagentPopout, true, 'Antigravity invoke_subagent pops out as live .v2-sub-popout card with step count and Open button');
  assert.equal(streamCheck.liveStripVisible, true, 'Bottom Live Strip appears while a turn is running');
  assert.match(streamCheck.liveStripText, /PR Loop Maintainer.*52 steps/, 'Bottom Live Strip surfaces live subagent progress');
  assert.equal(streamCheck.glassWallOpened, true, 'Clicking the Bottom Live Strip opens the append-only Glass Wall');
  assert.deepEqual(streamCheck.overlapsOpen, [], 'Floating corner buttons do not cover v2 controls (sidebar open)');
  assert.deepEqual(streamCheck.overlapsFolded, [], 'Floating corner buttons do not cover v2 controls (sidebar folded)');

  // Verify clicking the subagent popout "Open ↗" button actually invokes /api/v2/open-subagent
  // without toggling the enclosing <details> card.
  const openSubClick = await evalJs(`(async () => {
    const origFetch = window.fetch;
    let captured = null;
    window.fetch = async (url, opts) => {
      if (String(url).includes('/api/v2/open-subagent')) {
        captured = { url: String(url), method: opts && opts.method, body: opts && opts.body ? JSON.parse(opts.body) : null };
        return new Response(JSON.stringify({ conversation: null }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return origFetch(url, opts);
    };
    try {
      const pop = document.querySelector('[data-node-id="a2"] .v2-sub-popouts .v2-sub-popout');
      const btn = pop && pop.querySelector('[data-open-subagent-id="3373bc87-46a8-46a0-b48c-b656e70ca4e3"]');
      const wasOpen = Boolean(pop && pop.open);
      if (btn) btn.click();
      await new Promise(r => setTimeout(r, 30));
      return {
        captured,
        stayedClosed: Boolean(pop && pop.open === wasOpen),
        hasDelegGraphHandler: Boolean(document.querySelector('[data-v2="timelineList"]')?._handlers?.onOpenDelegationGraph),
      };
    } finally {
      window.fetch = origFetch;
    }
  })()`);
  assert.equal(openSubClick.captured && openSubClick.captured.method, 'POST', 'Clicking Open ↗ dispatches POST /api/v2/open-subagent');
  assert.equal(openSubClick.captured && openSubClick.captured.body && openSubClick.captured.body.sessionId, '3373bc87-46a8-46a0-b48c-b656e70ca4e3', 'POST /api/v2/open-subagent receives the subagent sessionId');
  assert.equal(openSubClick.captured && openSubClick.captured.body && openSubClick.captured.body.agentId, 'agy', 'POST /api/v2/open-subagent receives agentId=agy');
  assert.equal(openSubClick.stayedClosed, true, 'Clicking Open ↗ inside <summary> does not toggle the <details> card');
  assert.equal(openSubClick.hasDelegGraphHandler, true, 'timeline list handlers retain onOpenDelegationGraph');

  // Verify Context Finder API bridge works for v2: preserves full descriptors, doesn't clobber project-memory,
  // persists to /api/conversation/attached-context, allows v2:draft & v2:<id> preview, and @ hotkey opens finder!
  const ctxBridgeOk = await evalJs(`(() => {
    const h = window.__chatteringV2;
    h.mainComposer.setProjectMemory({ id: 'pm_demo', kind: 'project-memory', label: 'Project Memory · demo', text: 'Keep me intact' });
    const api = window.contextFinderApi('v2:sim_conv');
    api.add({ type: 'note', label: 'Architecture Note', text: 'Key decision' });
    const items = api.items();
    const stillHasMem = h.mainComposer.getParts().some(p => p.kind === 'project-memory' && p.text === 'Keep me intact');
    const hasDraftEl = Boolean(typeof api.draftElement === 'function' && api.draftElement());
    return items.some(x => x.label === 'Architecture Note') && stillHasMem && hasDraftEl;
  })()`);
  assert.equal(ctxBridgeOk, true, 'Context Finder bridge attaches chips to v2 composer without clobbering project-memory');

  // Verify GET/PUT /api/conversation/attached-context and POST /api/conversation/context-preview work for v2:draft and v2:<id>!
  const draftPut = await put('/api/conversation/attached-context', {
    id: 'v2:draft',
    context: [{ type: 'note', text: 'Draft context rule' }],
  });
  assert.equal(draftPut.status, 200, 'PUT /api/conversation/attached-context succeeds for v2:draft');
  const draftGet = await get('/api/conversation/attached-context?id=v2:draft');
  assert.equal(draftGet.status, 200, 'GET /api/conversation/attached-context succeeds for v2:draft');
  const draftGetBody = await draftGet.json();
  assert.equal(draftGetBody.context[0].text, 'Draft context rule');
  const prevRes = await post('/api/conversation/context-preview', {
    id: 'v2:' + ownerConv.id,
    context: [{ type: 'note', text: 'Preview rule for v2' }],
  });
  assert.equal(prevRes.status, 200, 'POST /api/conversation/context-preview accepts v2: ids');
  const prevBody = await prevRes.json();
  assert.match(prevBody.text, /Preview rule for v2/);

  // Verify pressing '@' outside composer in v2 opens Context Finder beside!
  await evalJs(`(() => {
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '@', bubbles: true, cancelable: true }));
  })()`);
  await until(() => evalJs(`Beside.shown() && Beside.active()?.spec?.kind === 'context'`), 5000, '@ hotkey outside v2 composer opens Context Finder');
  await evalJs(`Beside.close()`);

  // Verify typing '@' inside v2 composer opens mention popover with Context Finder bridge!
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root .composer-textarea');
    ta.focus();
    ta.value = '@';
    ta.selectionStart = ta.selectionEnd = 1;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => evalJs(`Boolean(document.querySelector('.v2-chat-root [data-mention-cf]'))`), 5000, 'Inline @ in v2 composer shows Context Finder bridge row');
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root .composer-textarea');
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  // Verify v1 mdRender lazy-loads vendored KaTeX and typesets $...$ / $$...$$ inside embedded v2!
  await evalJs(`(() => {
    const s = window.__chatteringV2.store;
    const a1 = s.nodes.get('a1');
    const md = '### 1. Eval ($K = 50$) & Propensity ($\\\\pi_{u,s}$)\\n- $35\\\\text{–}40$ stores at $25 AOV\\n\\n$$\\\\hat{\\\\tau} = \\\\sum_{u,s} Y_{u,s} / \\\\pi_{u,s}$$';
    s.nodes.set('a1', { ...a1, text: md, blocks: [{ kind: 'text', text: md }], updatedAt: '2026-11-23T10:00:05Z' });
    s.emit('timeline');
  })()`);
  await until(
    () => evalJs(`window.__katexReady === true && document.querySelectorAll('[data-node-id="a1"] .md-math[data-math-done="1"] .katex').length === 4`),
    10000,
    'v1 mdRender lazy-loaded KaTeX and rendered all 4 equations inside embedded v2'
  );

  // Verify /api/made works cleanly for v2 conversations without crashing!
  const madeRes = await get(`/api/made?key=${encodeURIComponent('v2:' + ownerConv.id)}`);
  assert.equal(madeRes.status, 200, '/api/made succeeds for v2 conversation');

  // Verify Left Side Panel & Gantt Chart full integration with v2!
  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)})`);
  await until(() => evalJs(`(() => {
    const row = document.querySelector('#agentsUnread .ag-row[data-key=${JSON.stringify('v2:' + ownerConv.id)}]');
    return Boolean(row && row.classList.contains('current') && !row.classList.contains('unread'));
  })()`), 8000, 'v2 conversation listed & highlighted .current in Left Side Panel without bogus unread dot');

  // Verify v2 header Share button (◎) appears, opens Share dialog, and Share by link shows the real v2 title!
  await until(() => evalJs(`(() => {
    const btn = document.querySelector('.v2-chat-root [data-v2="shareBtn"]');
    return Boolean(btn && !btn.hidden && btn.textContent.trim() === '◎');
  })()`), 8000, 'v2 header ◎ share button visible');
  await evalJs(`document.querySelector('.v2-chat-root [data-v2="shareBtn"]').click()`);
  await until(() => evalJs(`Boolean(document.getElementById('shareByLink'))`), 5000, 'v2 share dialog opens');
  await evalJs(`document.getElementById('shareByLink').click()`);
  const shareByLinkHeading = await until(() => evalJs(`(() => {
    const h = document.querySelector('.sh-ui .dialog h3');
    return h ? h.textContent : '';
  })()`), 5000, 'Share by link dialog opens');
  assert.match(shareByLinkHeading, /Shared roadmap \(edited\)/, 'Share by link dialog carries real v2 conversation title (never blank)');
  await evalJs(`document.getElementById('shClose')?.click()`);

  // Verify live conversation presence renders inside v2 header (`[data-v2="convPresence"]`)!
  const presenceOk = await evalJs(`(() => {
    peopleState.people = [{
      user: { id: ${JSON.stringify(added.user.id)}, name: 'LillyTest', glyph: 'L', color: '#4a7' },
      route: ${JSON.stringify('conversation:v2:' + ownerConv.id)},
      kind: 'typing',
      at: Date.now(),
    }];
    renderConversationPresence();
    const el = document.querySelector('.v2-chat-root [data-v2="convPresence"]');
    const out = { visible: Boolean(el && !el.hidden), text: el ? el.textContent : '' };
    peopleState.people = [];
    renderConversationPresence();
    return out;
  })()`);
  assert.equal(presenceOk.visible, true, 'v2 header displays live presence indicator');
  assert.match(presenceOk.text, /LillyTest is typing/, 'v2 header presence shows live typing state');

  // Regression: concurrent composeShareCheck() calls must NEVER double-bind collabBindTextarea (no tripled keystrokes!)
  const typedText = await evalJs(`(async () => {
    composeShareDetach();
    // Fire 3 concurrent attaches while collabJoin is in flight
    window.peopleSyncV2();
    window.peopleSyncV2();
    window.peopleSyncV2();
    await new Promise(r => setTimeout(r, 400));
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.focus();
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    for (const ch of 'hello') {
      ta.value += ch;
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 40));
    }
    await new Promise(r => setTimeout(r, 300));
    const finalVal = ta.value;
    ta.value = '';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return finalVal;
  })()`);
  assert.equal(typedText, 'hello', 'Concurrent peopleSyncV2 calls must not duplicate keystrokes in v2 composer');

  // Verify read-only mode (`canAct: false`) shows calm .v2-readonly-bar and disables title edit
  const roCheck = await evalJs(`(() => {
    const h = window.__chatteringV2;
    h.store.canAct = false;
    h.store.emit('conversation_opened');
    const bar = document.querySelector('.v2-chat-root .v2-readonly-bar');
    const box = document.querySelector('.v2-chat-root [data-composer-box]');
    const title = document.querySelector('.v2-chat-root [data-v2="convTitleInput"]');
    const out = { barVisible: Boolean(bar && !bar.hidden), boxHidden: Boolean(box && box.hidden), titleDisabled: Boolean(title && title.disabled) };
    h.store.canAct = true;
    h.store.emit('conversation_opened');
    return out;
  })()`);
  assert.equal(roCheck.barVisible, true, 'Read-only v2 conversation displays calm .v2-readonly-bar');
  assert.equal(roCheck.boxHidden, true, 'Read-only v2 conversation hides writable composer');
  assert.equal(roCheck.titleDisabled, true, 'Read-only v2 conversation locks title editing');

  // Verify Beside / Artifacts remembers what is open (or closed) per conversation!
  const besideFile = path.join(sharedProjDir, 'AGENTS.md');
  await evalJs(`Beside.open({ kind: 'files', key: ${JSON.stringify('v2:' + ownerConv.id)}, path: ${JSON.stringify(besideFile)}, title: 'Owner Artifact', type: 'markdown' }, { origin: 'middle' })`);
  await until(() => evalJs(`Beside.shown() && Beside.active()?.spec?.title === 'Owner Artifact'`), 5000, 'Owner artifact opened beside ownerConv');
  await evalJs(`open(${JSON.stringify('v2:' + sharedConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + sharedConv.id)}`), 5000, 'switched to sharedConv');
  await evalJs(`Beside.showLists('artifacts'); Beside.toggle();`);
  await until(() => evalJs(`Beside.hidden() === true && !Beside.shown()`), 5000, 'Beside explicitly closed on sharedConv');
  // Returning to ownerConv must automatically bring ownerConv's artifact back open!
  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + ownerConv.id)} && Beside.shown() && Beside.active()?.spec?.title === 'Owner Artifact'`), 5000, 'Returning to ownerConv restores its open artifact');
  // Returning to sharedConv must keep Beside closed as remembered!
  await evalJs(`open(${JSON.stringify('v2:' + sharedConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + sharedConv.id)} && Beside.hidden() === true && !Beside.shown()`), 5000, 'Returning to sharedConv keeps Beside closed');
  // Closing the last visible tab via ✕ (Beside.close) must also remember closed even if a pinned lists tab is later opened elsewhere!
  await evalJs(`Beside.toggle(); Beside.close();`);
  await until(() => evalJs(`Beside.hidden() === true && !Beside.shown()`), 5000, 'Beside.close() on last tab marks place closed');
  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + ownerConv.id)} && Beside.shown()`), 5000, 'ownerConv still opens Beside');
  await evalJs(`Beside.showLists('artifacts');`);
  await evalJs(`open(${JSON.stringify('v2:' + sharedConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + sharedConv.id)} && Beside.hidden() === true && !Beside.shown()`), 5000, 'sharedConv stays closed even with pinned lists tab open on ownerConv');
  // Rendering a historical completed file artifact on a closed conversation must NOT auto-pop Beside open!
  await evalJs(`(() => {
    const st = window.__chatteringV2.store;
    const lastAsst = [...st.nodes.values()].reverse().find(n => n.kind === 'assistant');
    if (lastAsst) {
      lastAsst.status = 'completed';
      lastAsst.blocks = [
        { kind: 'tool', callId: 'call_hist_art_1', name: 'artifact', args: { path: ${JSON.stringify(besideFile)}, title: 'Historical Plan', type: 'markdown' }, done: true },
        ...(lastAsst.blocks || []),
      ];
      lastAsst.updatedAt = new Date().toISOString();
      st.emit('node_updated');
    }
  })()`);
  await until(() => evalJs(`!!document.querySelector('.v2-chat-root .art-card[data-art-call="call_hist_art_1"]')`), 5000, 'historical artifact card rendered inline');
  assert.equal(await evalJs(`Beside.shown()`), false, 'historical artifact must not pop Beside open on revisit');
  // Clean up back to ownerConv for remaining assertions
  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)});`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + ownerConv.id)}`), 5000, 'back on ownerConv');
  await evalJs(`while (Beside.shown()) Beside.close();`);

  // Trigger a live v2 run and verify Left Side Panel shows live .working typing dots!
  await evalJs(`(() => {
    const h = window.__chatteringV2;
    h.store.selectedTargets = [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }];
    h.mainComposer.sync();
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = 'SLOW_SIDEBAR_RUN';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('.v2-chat-root [data-send-btn]').click();
  })()`);
  await until(() => evalJs(`(() => {
    const row = document.querySelector('#agentsUnread .ag-row[data-key=${JSON.stringify('v2:' + ownerConv.id)}]');
    return Boolean(row && row.classList.contains('working') && row.querySelector('.ag-typing'));
  })()`), 8000, 'Left Side Panel shows live .working typing indicator during active v2 run');

  // Wait for slow run to settle, then verify Gantt Chart renders v2 mark & source filter 'agy' matches it!
  await until(() => evalJs(`(() => {
    const row = document.querySelector('#agentsUnread .ag-row[data-key=${JSON.stringify('v2:' + ownerConv.id)}]');
    return Boolean(row && !row.classList.contains('working'));
  })()`), 8000, 'Left Side Panel clears .working once v2 run finishes');

  // Verify returning Home unmounts v2 cleanly and renders the v2 conversation on the Gantt Chart!
  await evalJs(`if (window.Welcome) localStorage.setItem('chattering.welcomed', '1'); goHome();`);
  await until(() => evalJs(`!document.body.classList.contains('v2-view') && !document.querySelector('.v2-chat-root')`), 5000, 'return home unmounts v2 cleanly');
  await until(() => evalJs(`(() => {
    const s = sessions.find(x => x.key === ${JSON.stringify('v2:' + ownerConv.id)});
    return Boolean(s && s.v2Agent === 'agy' && document.querySelector('#list .tmark'));
  })()`), 8000, 'Gantt Chart renders v2 conversation with v2Agent metadata');
  const ganttFilterMatchesAgy = await evalJs(`(() => {
    document.getElementById('src').value = 'agy';
    applyFilter();
    const matched = shown.some(x => x.key === ${JSON.stringify('v2:' + ownerConv.id)});
    document.getElementById('src').value = '';
    applyFilter();
    return matched;
  })()`);
  assert.equal(ganttFilterMatchesAgy, true, 'Gantt source filter matches v2 conversation by real AI agent');

  // Verify audit cross-surfaces: search hit <mark>, Reading View (r), helpNow(), Back/Forward nav, and Folder Picker modal!
  await evalJs(`transcriptQuery = 'Slow run'; open(${JSON.stringify('v2:' + ownerConv.id)}, 'hit:0')`);
  await until(() => evalJs(`document.querySelectorAll('.v2-chat-root mark.v2-search-hit').length > 0`), 8000, 'Search hit <mark> highlighted inside v2');
  const crossSurfaceCheck = await evalJs(`(() => {
    const titleDesc = describeRoute('v2=' + encodeURIComponent(${JSON.stringify(ownerConv.id)}));
    const helpSections = helpNow().map(s => s.label);
    openReadingView();
    const readOpen = !document.getElementById('readOverlay').hidden && /Slow run finished/.test(document.getElementById('readBody').textContent);
    closeReadingView();
    return { titleDesc, helpSections, readOpen };
  })()`);
  assert.equal(crossSurfaceCheck.titleDesc.kind, 'v2');
  assert.match(crossSurfaceCheck.titleDesc.title, /Shared roadmap \(edited\)/);
  assert.ok(crossSurfaceCheck.helpSections.includes('conversation'), 'helpNow() includes conversation shortcuts on v2');
  assert.equal(crossSurfaceCheck.readOpen, true, 'openReadingView() opens last v2 reply');

  // Click the Live Strip `abort` button during an active run and verify it stops cleanly (no 404 /cancel toast)!
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = 'SLOW_SIDEBAR_RUN';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('.v2-chat-root [data-send-btn]').click();
  })()`);
  await until(() => evalJs(`(() => {
    const btn = document.querySelector('.v2-chat-root [data-v2-ls-abort]');
    return Boolean(btn && !btn.hidden);
  })()`), 5000, 'Live Strip abort button visible while running');
  await evalJs(`document.querySelector('.v2-chat-root [data-v2-ls-abort]').click()`);
  const abortedNode = await until(async () => {
    const snap = await (await get(`/api/v2/conversations/${ownerConv.id}`)).json();
    const last = snap.nodes[snap.nodes.length - 1];
    return last && last.status !== 'running' ? last : null;
  }, 8000, 'aborted v2 run settles');
  assert.equal(abortedNode.status, 'cancelled', 'Clicking Live Strip abort transitions active run to cancelled');
  await until(() => evalJs(`(() => {
    const row = document.querySelector('#agentsUnread .ag-row[data-key=${JSON.stringify('v2:' + ownerConv.id)}]');
    return Boolean(row && !row.classList.contains('working'));
  })()`), 8000, 'Left Side Panel clears .working once aborted v2 run stops');
  const unknownToast = await evalJs(`(document.getElementById('toast')?.textContent || '').includes('Unknown v2 route')`);
  assert.equal(unknownToast, false, 'Clicking Live Strip abort produces no Unknown v2 route error');

  await evalJs(`showV2Chat({})`);
  await until(() => evalJs(`!activeRel && viewKind === 'v2' && !!document.querySelector('[data-v2="folderBadge"]')`), 5000, 'v2 blank draft opened');
  await evalJs(`document.querySelector('[data-v2="folderBadge"]').click()`);
  await until(() => evalJs(`!document.querySelector('[data-v2="modalBackdrop"]').hidden && !!document.querySelector('[data-fp-filter]')`), 5000, 'v2 folder picker modal opens on badge click');
  await until(() => evalJs(`document.querySelectorAll('[data-fp-pick-path]').length > 0`), 5000, 'v2 folder picker lists projects');
  await evalJs(`document.querySelector('[data-fp-pick-path]').click()`);
  await until(() => evalJs(`document.querySelector('[data-v2="modalBackdrop"]').hidden && Boolean(window.__chatteringV2.store.draftCwd)`), 5000, 'picking a project updates v2 draftCwd');

  const askTargetRes = await (await get('/api/files/ask-target?path=' + encodeURIComponent(path.join(sharedProjDir, 'AGENTS.md')))).json();
  assert.equal(askTargetRes.error, undefined, '/api/files/ask-target succeeds');

  // Verify v2 composer snippets: project + global /api/snippets resolution, inline `;;` autofill,
  // tab-stop walking ($1 -> $2), Escape preserving typed text, and Alt+; detached picker!
  fs.mkdirSync(path.join(agentDir, 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'prompts', 'brief.md'), '---\ndescription: Keep it short\nkind: snippet\n---\nCompare $1 with $2.\n');
  fs.mkdirSync(path.join(sharedProjDir, '.pi', 'prompts'), { recursive: true });
  fs.writeFileSync(path.join(sharedProjDir, '.pi', 'prompts', 'proj-check.md'), '---\ndescription: Project lint\nkind: snippet\n---\nRun project checks.\n');
  const snipApi = await (await get(`/api/snippets?id=${encodeURIComponent('v2:' + ownerConv.id)}`)).json();
  assert.equal(snipApi.trigger, ';;', '/api/snippets returns configured trigger');
  assert.ok(snipApi.items.some(s => s.name === 'brief' && s.scope === 'global'), '/api/snippets lists global snippet');
  const snipCwdApi = await (await get(`/api/snippets?cwd=${encodeURIComponent(sharedProjDir)}`)).json();
  assert.ok(snipCwdApi.items.some(s => s.name === 'proj-check' && s.scope === 'project'), '/api/snippets resolves project snippets from cwd');

  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)})`);
  await until(() => evalJs(`activeRel === ${JSON.stringify('v2:' + ownerConv.id)} && !!document.querySelector('.v2-chat-root [data-input]')`), 5000, 'reopened ownerConv for snippet check');
  // 1. Inline `;;br` opens popover, Enter inserts snippet and selects first blank ($1), Tab selects $2.
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.focus();
    ta.value = 'Please ;;br';
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => evalJs(`(() => {
    const pop = document.querySelector('.v2-chat-root [data-snippet]');
    return Boolean(pop && !pop.hidden && pop.querySelector('.snippet-row .snippet-name')?.textContent === 'brief');
  })()`), 5000, 'typing ;;br opens v2 snippet popover with ranked match');
  const snipAfterEnter = await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const firstSel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    const secondSel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
    const popHidden = document.querySelector('.v2-chat-root [data-snippet]').hidden;
    return { value: ta.value, firstSel, secondSel, popHidden };
  })()`);
  assert.equal(snipAfterEnter.popHidden, true, 'snippet popover closes after insert');
  assert.equal(snipAfterEnter.value, 'Please Compare $1 with $2. ', ';;br expanded into snippet body');
  assert.equal(snipAfterEnter.firstSel, '$1', 'first blank $1 selected automatically');
  assert.equal(snipAfterEnter.secondSel, '$2', 'Tab advances to second blank $2');

  // 2. Escape closes inline popover while keeping typed text; Alt+; opens detached picker.
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = ';;br';
    ta.setSelectionRange(4, 4);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await until(() => evalJs(`!document.querySelector('.v2-chat-root [data-snippet]').hidden`), 5000, 'inline snippet popover opens again');
  const escAndAlt = await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    const afterEscHidden = document.querySelector('.v2-chat-root [data-snippet]').hidden;
    const afterEscVal = ta.value;
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: ';', code: 'Semicolon', altKey: true, bubbles: true, cancelable: true }));
    const detachedOpen = !document.querySelector('.v2-chat-root [data-snippet]').hidden && !!document.querySelector('.v2-chat-root [data-snip-search]');
    const inp = document.querySelector('.v2-chat-root [data-snip-search]');
    if (inp) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    ta.value = '';
    return { afterEscHidden, afterEscVal, detachedOpen };
  })()`);
  assert.equal(escAndAlt.afterEscHidden, true, 'Escape closes inline snippet popover');
  assert.equal(escAndAlt.afterEscVal, ';;br', 'Escape keeps typed trigger text intact');
  assert.equal(escAndAlt.detachedOpen, true, 'Alt+; opens detached snippet picker in v2');

  // Verify shadowed native SSE updates & interrupted recovery entries never pop a duplicate row into the Left Side Panel!
  const noShadowDup = await evalJs(`(() => {
    const v2Key = ${JSON.stringify('v2:' + ownerConv.id)};
    const v2Row = sessions.find(s => s.key === v2Key);
    if (!v2Row) return { ok: false, reason: 'missing v2Row' };
    const fakeShadowKey = 'agy:fixture-shadow-test.db';
    v2Row.v2NativeKey = fakeShadowKey;
    agentReadState.opened[fakeShadowKey] = Date.now() - 60000;
    // Simulate a late v1 file-watcher SSE update arriving for the shadowed native key
    live.onmessage({ data: JSON.stringify({ type: 'update', key: fakeShadowKey, title: v2Row.title, mtimeMs: Date.now(), lastTs: new Date().toISOString() }) });
    const shadowInserted = sessions.some(s => s.key === fakeShadowKey);
    // Simulate an interrupted recovery entry keyed by the shadowed v1 key
    const prevInt = agentsRecovery.interrupted;
    agentsRecovery.interrupted = [{ id: 'rec-shadow-1', key: fakeShadowKey, title: v2Row.title, kind: 'stopped', createdAt: Date.now() }];
    renderAgentsPop(false);
    const dupRow = document.querySelector('#agentsUnread .ag-row[data-key="' + fakeShadowKey + '"]');
    const mappedOnV2 = document.querySelector('#agentsUnread .ag-row[data-key="' + v2Key + '"].stopped');
    agentsRecovery.interrupted = prevInt;
    renderAgentsPop(false);
    return { ok: !shadowInserted && !dupRow && Boolean(mappedOnV2), shadowInserted, hasDupRow: Boolean(dupRow), mappedOnV2: Boolean(mappedOnV2) };
  })()`);
  assert.equal(noShadowDup.ok, true, 'Shadowed v1 SSE update & recovery entry must never pop a duplicate sidebar row: ' + JSON.stringify(noShadowDup));

  // Verify inline Resume button on an incomplete node calls /api/v2/conversations/:id/send cleanly with zero errors!
  await evalJs(`open(${JSON.stringify('v2:' + ownerConv.id)})`);
  await until(() => evalJs(`window.__chatteringV2 && window.__chatteringV2.store.activeConvId === ${JSON.stringify(ownerConv.id)} && window.__chatteringV2.store.nodes.size > 0`), 5000, 'ownerConv reopened in v2');
  const prevNodeCount = await evalJs(`window.__chatteringV2.store.nodes.size`);
  await evalJs(`(() => {
    const st = window.__chatteringV2.store;
    const lastAsst = [...st.nodes.values()].reverse().find(n => n.kind === 'assistant');
    lastAsst.status = 'incomplete';
    lastAsst.errorText = 'Server restarted while this reply was in progress.';
    st.emit('node_updated');
  })()`);
  await until(() => evalJs(`!!document.querySelector('.v2-chat-root .v2-resume-btn')`), 5000, 'inline Resume button rendered inside .error-banner');
  await evalJs(`document.querySelector('.v2-chat-root .v2-resume-btn').click()`);
  await until(() => evalJs(`window.__chatteringV2.store.nodes.size > ${prevNodeCount}`), 8000, 'clicking inline Resume sends a continuation turn');

  // Verify Project Picker (#sideProject) & Beside follow v2 conversation focus AND Artifacts render & open Beside!
  const secondProjDir = path.join(home, 'Projects', 'second-proj');
  fs.mkdirSync(secondProjDir, { recursive: true });
  const demoArtifactPath = path.join(secondProjDir, 'report.md');
  fs.writeFileSync(demoArtifactPath, '# Demo Artifact\n\nRendered beside v2!\n');
  const secondConv = (await (await post('/api/v2/conversations', {
    title: 'Second project chat',
    cwd: secondProjDir,
    projectId: 'second-proj',
  })).json()).conversation;
  await post(`/api/v2/conversations/${secondConv.id}/send`, {
    text: 'Hello second project',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
  });
  await until(async () => {
    const snap = await (await get(`/api/v2/conversations/${secondConv.id}`)).json();
    return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
  }, 6000, 'secondConv settled');

  await evalJs(`load().then(() => openPanelConversation(${JSON.stringify('v2:' + secondConv.id)}))`);
  await until(() => evalJs(`workspaceScope() === 'second-proj' && document.getElementById('sideProject')?.textContent.includes('second-proj') && window.Beside?.place() === ${JSON.stringify('v2:' + secondConv.id)}`), 8000, '#sideProject and Beside.place() follow v2 conversation focus');

  // Inject a completed v2 `artifact` tool block (`b.kind === 'tool'`) and verify .art-card renders & opens #artifactPane Beside!
  await evalJs(`(() => {
    const st = window.__chatteringV2.store;
    const lastAsst = [...st.nodes.values()].reverse().find(n => n.kind === 'assistant');
    lastAsst.blocks = [
      { kind: 'tool', callId: 'call_art_1', name: 'artifact', args: { path: ${JSON.stringify(demoArtifactPath)}, title: 'Demo Report', type: 'markdown' }, done: true },
      ...(lastAsst.blocks || []),
    ];
    lastAsst.updatedAt = new Date().toISOString();
    st.emit('node_updated');
  })()`);
  await until(() => evalJs(`!!document.querySelector('.v2-chat-root .art-card .art-open')`), 6000, 'v2 assistant turn renders inline .art-card');
  await evalJs(`document.querySelector('.v2-chat-root .art-card .art-open').click()`);
  await until(() => evalJs(`document.body.classList.contains('artifact-open') && !!document.getElementById('artifactPane')`), 8000, 'clicking .art-open opens #artifactPane Beside v2 conversation');

  // Verify Antigravity stream-json 512-char truncation is hydrated with full HTML from native .db,
  // serves full HTML via /api/artifacts/widget, renders the widget iframe, and preserves the iframe via moveBefore on re-render!
  const wConvRes = await (await post('/api/v2/conversations', { cwd: secondProjDir, projectId: 'second-proj', title: 'Widget Recovery Test' })).json();
  const wConv = wConvRes.conversation;
  const wSend = await post(`/api/v2/conversations/${wConv.id}/send`, {
    text: 'SHOW_WIDGET_TRUNCATED',
    targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon-high', modelLabel: 'Gemini 4 Neon', effort: 'high' }],
    accessMode: 'full',
  });
  assert.equal(wSend.status, 200);
  await until(async () => {
    const snap = await (await get(`/api/v2/conversations/${wConv.id}`)).json();
    return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
  }, 8000, 'widget conversation settled');
  const wApi = await (await get(`/api/artifacts/widget?id=${encodeURIComponent('v2:' + wConv.id)}&call=agy_s2`)).json();
  assert.equal(wApi.title, 'Live Widget');
  assert.match(wApi.html || '', /Widget Rendered Full/, 'widget API returns full untruncated HTML from native DB');

  await evalJs(`load().then(() => openPanelConversation(${JSON.stringify('v2:' + wConv.id)}))`);
  await until(() => evalJs(`!!document.querySelector('.v2-chat-root .art-widget[data-loaded="1"] iframe.art-frame')`), 8000, 'widget mounts and loads iframe in Chromium');
  const survivedMoveBefore = await evalJs(`(() => {
    window.__wFrame0 = document.querySelector('.v2-chat-root .art-widget[data-loaded="1"] iframe.art-frame');
    const st = window.__chatteringV2.store;
    const lastAsst = [...st.nodes.values()].reverse().find(n => n.kind === 'assistant');
    lastAsst.text = (lastAsst.text || '') + ' (streamed update)';
    lastAsst.updatedAt = new Date().toISOString();
    st.emit('node_updated');
    const f1 = document.querySelector('.v2-chat-root .art-widget[data-loaded="1"] iframe.art-frame');
    return !!window.__wFrame0 && f1 === window.__wFrame0;
  })()`);
  assert.equal(survivedMoveBefore, true, 'loaded widget iframe survives live row re-render via atomic moveBefore without reloading');

  // First-class v2 conversation fork (API + /api/fork delegation + Chromium turn button + Shift+T tree toggle)
  const forkViaLegacy = await post('/api/fork', { id: 'v2:' + wConv.id });
  assert.equal(forkViaLegacy.status, 200, 'legacy /api/fork delegates v2:* keys cleanly');
  const legacyForkBody = await forkViaLegacy.json();
  assert.ok(legacyForkBody.conversation && legacyForkBody.conversation.id !== wConv.id);
  assert.match(legacyForkBody.conversation.title, /^⤔ /);

  // Shift+T inside v2 opens v2's right-panel tree (never falls through to Classic /api/tree 404)
  const shiftTDiag = await evalJs(`(() => {
    document.body.focus();
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', shiftKey: true, bubbles: true, cancelable: true }));
    const rp = document.querySelector('.v2-chat-root [data-v2="rightPanel"]');
    return {
      viewKind,
      hasHandle: !!window._v2ChatHandle,
      hasToggle: typeof window._v2ChatHandle?.toggleTreePanel,
      agentsTray: typeof agentsTrayOpen === 'function' ? agentsTrayOpen() : null,
      rpFound: !!rp,
      rpHidden: rp ? rp.hidden : null,
      treeForks: rp ? rp.querySelectorAll('[data-tree-fork]').length : 0,
      nodesSize: window._v2ChatHandle?.store?.nodes?.size ?? null,
    };
  })()`);
  assert.equal(shiftTDiag.rpHidden, false, 'Shift+T opens v2 tree drawer: ' + JSON.stringify(shiftTDiag));
  assert.ok(shiftTDiag.treeForks > 0, 'v2 tree drawer has fork buttons: ' + JSON.stringify(shiftTDiag));

  // Click the per-turn `fork` button in the v2 timeline -> creates & opens a separate forked conversation
  const forkedConvId = await evalJs(`(async () => {
    const prevId = window.__chatteringV2.store.activeConvId;
    const btn = document.querySelector('.v2-chat-root [data-fork-node]');
    if (!btn) return null;
    btn.click();
    return prevId;
  })()`);
  assert.equal(forkedConvId, wConv.id);
  await until(() => evalJs(`(() => {
    const st = window.__chatteringV2 && window.__chatteringV2.store;
    return !!st && !!st.activeConvId && st.activeConvId !== ${JSON.stringify(wConv.id)} && !!document.querySelector('.v2-chat-root .v2-fork-origin');
  })()`), 8000, 'clicking turn fork button creates and opens independent forked conversation with provenance banner');

  assert.deepEqual(consoleErrors, [], 'Zero uncaught runtime errors in Chromium: ' + consoleErrors.join('; ') + '\n--- server log ---\n' + log.slice(-1500));
  cdp.close();
});

test('Sandbox Just look mode resolves symlinked agent session folders (multi-account layout)', async () => {
  const { expandWritablePaths, wrapCommand, findBwrap } = require('../hands/sandbox.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-symlink-sandbox-'));
  try {
    const fakeHome = path.join(tmp, 'home', 'lilly');
    const peopleTarget = path.join(tmp, 'people', 'lilly', 'sessions');
    const claudeTarget = path.join(tmp, 'people', 'lilly', 'claude');
    const projDir = path.join(fakeHome, 'Projects', 'demo');
    fs.mkdirSync(path.join(fakeHome, '.pi', 'agent'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.claude'), { recursive: true });
    fs.mkdirSync(peopleTarget, { recursive: true });
    fs.mkdirSync(claudeTarget, { recursive: true });
    fs.mkdirSync(projDir, { recursive: true });
    fs.symlinkSync(peopleTarget, path.join(fakeHome, '.pi', 'agent', 'sessions'));
    fs.symlinkSync(claudeTarget, path.join(fakeHome, '.claude', 'projects'));

    const fakeEnv = { ...process.env, HOME: fakeHome };
    const piWritable = expandWritablePaths([path.join(fakeHome, '.pi')], { agentId: 'pi', env: fakeEnv });
    assert.ok(piWritable.includes(fs.realpathSync(peopleTarget)), 'resolves symlinked Pi sessions target: ' + JSON.stringify(piWritable));
    const claudeWritable = expandWritablePaths([path.join(fakeHome, '.claude')], { agentId: 'claude', env: fakeEnv });
    assert.ok(claudeWritable.includes(fs.realpathSync(claudeTarget)), 'resolves symlinked Claude projects target: ' + JSON.stringify(claudeWritable));

    if (findBwrap(fakeEnv)) {
      const wrapped = wrapCommand('/bin/sh', ['-c', `echo ok > "${path.join(fakeHome, '.pi', 'agent', 'sessions', 'probe.txt')}" && (echo bad > "${path.join(projDir, 'blocked.txt')}" 2>/dev/null && echo WROTE_PROJ || echo BLOCKED_PROJ)`], {
        agentId: 'pi',
        cwd: projDir,
        access: 'look',
        env: fakeEnv,
      });
      const { execFileSync } = require('node:child_process');
      const out = execFileSync(wrapped.file, wrapped.args, { env: fakeEnv, encoding: 'utf8' });
      assert.match(out, /BLOCKED_PROJ/, 'Just look blocks project writes');
      assert.equal(fs.readFileSync(path.join(peopleTarget, 'probe.txt'), 'utf8').trim(), 'ok', 'Just look allows writing through symlinked session folder');
      assert.equal(fs.existsSync(path.join(projDir, 'blocked.txt')), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
