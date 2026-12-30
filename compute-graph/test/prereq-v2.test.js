'use strict';
// compute-graph/test/prereq-v2.test.js — Verifies the 3 Chattering v2
// prerequisite fixes from Packet 0:
//   1. `account-manager.js:createHost` per-call `callWithTimeout`
//   2. `v2/brain/coordinator.js` configurable `flushIntervalMs` + `autoApproveReadTools`
//   3. `v2/hands/adapters/claude.js` `look` mode `autoApproveReadTools` without breaking mutations

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createHost } = require('../../account-manager.js');
const { MasterNotebook } = require('../../v2/brain/notebook.js');
const { AgentCoordinator } = require('../../v2/brain/coordinator.js');
const claudeAdapter = require('../../v2/hands/adapters/claude.js');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('prereq 1: account-manager createHost honors per-call callWithTimeout (both shorter and longer than default)', async () => {
  const dir = mkTmp('cg-host-timeout-');
  const scriptPath = path.join(dir, 'echo-worker.js');
  fs.writeFileSync(scriptPath, `
    process.on('message', m => {
      if (!m || typeof m !== 'object') return;
      if (m.type === 'shutdown') process.exit(0);
      if (m.op === 'sleep') {
        setTimeout(() => process.send({ id: m.id, ok: true, result: { waited: m.args[0] } }), m.args[0]);
      }
    });
    process.send({ type: 'ready' });
  `);

  const walls = {
    account: { name: 'test' },
    launch: (bin, args) => ({ file: bin, args, env: process.env }),
  };

  // Default callMs is deliberately tiny (120ms) so we can verify callWithTimeout(600, ...) overrides it!
  const host = createHost(walls, {
    appDir: dir,
    script: 'echo-worker.js',
    nodePath: () => process.execPath,
    callMs: 120,
    idleMs: 0,
  });

  try {
    // Default call() times out when worker sleeps 220ms > 120ms
    await assert.rejects(() => host.call('sleep', 220), /timed out/i);

    // callWithTimeout(800, ...) succeeds cleanly even though 220ms > default 120ms!
    const ok = await host.callWithTimeout(800, 'sleep', 220);
    assert.deepEqual(ok, { waited: 220 });
  } finally {
    host.stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('prereq 2: coordinator honors flushIntervalMs and forwards autoApproveReadTools to hands.startRun', async () => {
  const dir = mkTmp('cg-coord-prereq-');
  const nb = new MasterNotebook(path.join(dir, 'nb.db'));
  let capturedSpec = null;
  let updateNodeEvents = 0;

  nb.onEvent(e => {
    if (e.type === 'node_updated') updateNodeEvents++;
  });

  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [{
          id: 'claude',
          name: 'Claude Code',
          account: 'default',
          accountLabel: 'Claude Code',
          available: true,
          defaultModelId: 'claude-opus-5-6',
          models: [{ id: 'claude-opus-5-6' }],
          capabilities: {
            look: { state: 'supported' },
            ask: { state: 'supported' },
            full: { state: 'supported' },
            nativeContinue: { state: 'supported' },
            nativeFork: { state: 'supported' },
            images: { state: 'supported' },
          },
        }];
      }
      return null;
    },
    async startRun(spec, handlers) {
      capturedSpec = spec;
      // Emit 12 rapid text deltas within ~24ms, then finish
      for (let i = 0; i < 12; i++) {
        handlers.onEvent({ kind: 'text_delta', delta: `chunk${i} ` });
      }
      setTimeout(() => {
        handlers.onDone({ status: 'completed', text: 'done' });
      }, 30);
    },
    abortRun: async () => ({ ok: true }),
    respondApproval: async () => ({ ok: true }),
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Test', cwd: dir });

  await coord.sendMessage(conv.id, {
    text: 'Research something',
    agentId: 'claude',
    accessMode: 'look',
    flushIntervalMs: 300,
    autoApproveReadTools: true,
  });

  await new Promise(r => setTimeout(r, 80));

  assert.equal(capturedSpec.autoApproveReadTools, true);
  // With flushIntervalMs=300 and run finishing in 30ms, zero intermediate streaming flushes should have fired!
  assert.equal(updateNodeEvents, 0, `Expected 0 intermediate streaming flushes with 300ms throttle, got ${updateNodeEvents}`);

  nb.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('prereq 3: claude adapter auto-approves WebSearch/Read in look mode when autoApproveReadTools=true while still blocking Bash', async () => {
  const dir = mkTmp('cg-claude-look-');
  const fakeBin = path.join(dir, 'fake-claude.js');

  // Fake Claude CLI speaking the exact control_request stdio protocol of v2/hands/adapters/claude.js
  fs.writeFileSync(fakeBin, `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const decisions = {};
let stage = 0;

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

send({ type: 'system', subtype: 'init', session_id: 'fake-sess-1' });

rl.on('line', line => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'user' && stage === 0) {
    stage = 1;
    // Ask permission for WebSearch (should be auto-approved when autoApproveReadTools=true)
    send({ type: 'control_request', request_id: 'req_web', request: { subtype: 'can_use_tool', tool_name: 'WebSearch', input: { query: 'test' } } });
  } else if (msg.type === 'control_response') {
    const rid = msg.response && msg.response.request_id;
    const behavior = msg.response && msg.response.response && msg.response.response.behavior;
    decisions[rid] = behavior;
    if (rid === 'req_web') {
      // Now try Bash (MUST be denied in look mode even when autoApproveReadTools=true!)
      send({ type: 'control_request', request_id: 'req_bash', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' } } });
    } else if (rid === 'req_bash') {
      send({ type: 'assistant', message: { content: [{ type: 'text', text: JSON.stringify(decisions) }] } });
      send({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify(decisions), session_id: 'fake-sess-1' });
      process.exit(0);
    }
  }
});
`, { mode: 0o755 });

  const approvalPrompts = [];
  const run = claudeAdapter.runTurn(
    {
      cwd: dir,
      accessMode: 'look',
      autoApproveReadTools: true,
      promptText: 'search web',
      env: { ...process.env, CHATTERING_CLAUDE: fakeBin, CHATTERING_BWRAP: '/nonexistent-bwrap-for-test' },
    },
    ev => {
      if (ev.kind === 'approval_request') approvalPrompts.push(ev);
    }
  );

  const outcome = await run.done;
  assert.equal(outcome.status, 'completed');
  assert.equal(approvalPrompts.length, 0, 'WebSearch in look mode with autoApproveReadTools=true must not pause for user approval');
  const decisions = JSON.parse(outcome.text);
  assert.equal(decisions.req_web, 'allow');
  assert.equal(decisions.req_bash, 'deny');

  // Verify default (autoApproveReadTools omitted) STILL emits approval_request for WebSearch (backward compatibility!)
  const defaultApprovals = [];
  const run2 = claudeAdapter.runTurn(
    {
      cwd: dir,
      accessMode: 'look',
      promptText: 'search web',
      env: { ...process.env, CHATTERING_CLAUDE: fakeBin, CHATTERING_BWRAP: '/nonexistent-bwrap-for-test' },
    },
    ev => {
      if (ev.kind === 'approval_request') {
        defaultApprovals.push(ev);
        run2.respondApproval(ev.nativeRequestId, 'allow_once');
      }
    }
  );
  const outcome2 = await run2.done;
  assert.equal(outcome2.status, 'completed');
  assert.equal(defaultApprovals.length, 1, 'Without autoApproveReadTools, interactive approval_request must be preserved');

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});

test('prereq 4: codex adapter approves Chattering MCP read/report tools in look mode and full mode', async () => {
  const codexAdapter = require('../../v2/hands/adapters/codex.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-codex-mcp-'));
  const codexHome = path.join(dir, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  const argvLog = path.join(codexHome, 'argv.json');
  const fakeCodex = path.join(dir, 'fake-codex');
  fs.writeFileSync(fakeCodex, `#!/usr/bin/env node
const fs = require('fs');
fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
process.exit(0);
`, { mode: 0o755 });

  // 1. look mode: must approve cg_submit_artifact & records_search explicitly, NOT blanket default_tools_approval_mode
  const lookRun = codexAdapter.runTurn({
    cwd: dir,
    accessMode: 'look',
    promptText: 'plan',
    cgRunId: 'cgrun_test',
    cgNodeId: 'vision_plan',
    env: { ...process.env, CODEX_HOME: codexHome, CHATTERING_CODEX: fakeCodex, CHATTERING_PORT: '7433' },
  }, () => {});
  await lookRun.done.catch(() => {});
  const lookArgs = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.ok(lookArgs.includes('mcp_servers.chattering.tools.cg_submit_artifact.approval_mode="approve"'), 'look mode must approve cg_submit_artifact');
  assert.ok(lookArgs.includes('mcp_servers.chattering.tools.records_search.approval_mode="approve"'), 'look mode must approve records_search');
  assert.ok(!lookArgs.includes('mcp_servers.chattering.default_tools_approval_mode="approve"'), 'look mode should not blanket-approve delegate');

  // 2. full mode: approves all Chattering MCP tools via default_tools_approval_mode="approve"
  const fullRun = codexAdapter.runTurn({
    cwd: dir,
    accessMode: 'full',
    promptText: 'implement',
    cgRunId: 'cgrun_test',
    cgNodeId: 'impl_1',
    env: { ...process.env, CODEX_HOME: codexHome, CHATTERING_CODEX: fakeCodex, CHATTERING_PORT: '7433' },
  }, () => {});
  await fullRun.done.catch(() => {});
  const fullArgs = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.ok(fullArgs.includes('mcp_servers.chattering.default_tools_approval_mode="approve"'), 'full mode must approve all chattering MCP tools');

  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
});
