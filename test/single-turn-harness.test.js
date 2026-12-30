// Run: node --test test/single-turn-harness.test.js
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { registerConsole, consoleFetch } = require('./helpers/console-fetch.js');
const { homeEnv } = require('./helpers/home-env.js');
const { stopAndRemove } = require('./helpers/cleanup.js');
const settings = require('../settings.js');
const singleTurn = require('../harness/single-turn.js');

const ROOT = path.join(__dirname, '..');
const TEST_TOKEN = 'test-single-turn-token';

function mkBin(dir, name, code) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/usr/bin/env node\n' + code, { mode: 0o755 });
  return file;
}

async function waitRun(id, onEvent = () => {}) {
  let next = 0;
  for (let i = 0; i < 400; i++) {
    const snap = singleTurn.read(id, next);
    for (const ev of snap.events) onEvent(ev);
    next = snap.next;
    if (snap.done) return snap;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('single-turn run timed out');
}

// ---- 1. settings.js harness-model normalization ------------------------------

test('settings supports non-Pi harness+model pairs for main model and per-feature slots', () => {
  const s = settings.normalizeSettings({
    usePiDefault: false,
    harness: 'agy',
    account: 'work',
    model: 'gemini-4-neon',
    thinking: 'high',
    aiCommands: { harness: 'agy', model: 'gemini-4-neon', thinking: 'low' },
    plainSteps: { on: true, harness: 'claude', model: 'claude-haiku-4-5' },
    contextSummary: { harness: 'codex', account: 'team', model: 'gpt-5.4' },
  });
  assert.equal(s.usePiDefault, false);
  assert.equal(s.harness, 'agy');
  assert.equal(s.account, 'work');
  assert.equal(s.provider, '');
  assert.equal(s.model, 'gemini-4-neon');
  assert.equal(s.thinking, 'high');
  assert.equal(settings.modelLabel(s), 'agy(work)/gemini-4-neon');
  assert.equal(settings.resolveContextTokens(s, []), 1_000_000);

  assert.deepEqual(s.aiCommands, { harness: 'agy', provider: '', model: 'gemini-4-neon', thinking: 'low' });
  assert.deepEqual(s.plainSteps, { on: true, harness: 'claude', provider: '', model: 'claude-haiku-4-5' });
  assert.deepEqual(s.contextSummary, { harness: 'codex', account: 'team', provider: '', model: 'gpt-5.4' });
  assert.equal(settings.targetLabel(s.aiCommands), 'agy/gemini-4-neon');
  assert.equal(settings.targetLabel(s.plainSteps), 'claude/claude-haiku-4-5');
  assert.equal(settings.targetLabel(s.contextSummary), 'codex(team)/gpt-5.4');

  // Invalid non-Pi model falls back cleanly to Pi default.
  const bad = settings.normalizeSettings({ harness: 'agy', model: 'bad model with spaces' });
  assert.equal(bad.usePiDefault, true);
  assert.equal(bad.harness, 'pi');
  assert.equal(bad.model, '');
});

// ---- 2. agy effort resolution & hook behavior --------------------------------

test('resolveAgyTarget maps thinking levels onto nearest family effort variant', () => {
  const families = [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      concreteId: 'gemini-4-neon-high',
      defaultEffort: 'high',
      efforts: [
        { effort: 'low', modelId: 'gemini-4-neon-low' },
        { effort: 'medium', modelId: 'gemini-4-neon-medium' },
        { effort: 'high', modelId: 'gemini-4-neon-high' },
        { effort: 'xhigh', modelId: 'gemini-4-neon-xhigh' },
      ],
    },
  ];
  assert.equal(singleTurn.resolveAgyTarget(families, 'gemini-4-neon', 'off').modelArg, 'gemini-4-neon-low');
  assert.equal(singleTurn.resolveAgyTarget(families, 'gemini-4-neon', 'high').modelArg, 'gemini-4-neon-high');
  assert.equal(singleTurn.resolveAgyTarget(families, 'gemini-4-neon', 'max').modelArg, 'gemini-4-neon-xhigh');
});

test('agy-single-turn-hook denies all tools and injects system prompt once only', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-agy-hook-'));
  try {
    const hook = path.join(ROOT, 'harness', 'agy-single-turn-hook.js');
    const denied = JSON.parse(execFileSync(process.execPath, [hook, '--deny-tool'], { input: '{}', encoding: 'utf8' }));
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /tools are disabled/i);

    const sysFile = path.join(tmp, 'system.txt');
    fs.writeFileSync(sysFile, 'You are editing a notebook.');
    const env = { ...process.env, CHATTERING_SINGLE_TURN_SYSTEM_FILE: sysFile };
    const first = JSON.parse(execFileSync(process.execPath, [hook], { input: '{}', env, encoding: 'utf8' }));
    assert.equal(first.injectSteps[0].systemMessage.systemMessage, 'You are editing a notebook.');
    const second = JSON.parse(execFileSync(process.execPath, [hook], { input: '{}', env, encoding: 'utf8' }));
    assert.deepEqual(second, {});
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 3. single-turn streaming for agy, claude, and codex ---------------------

test('single-turn streams agy, claude, and codex and preserves exact leading whitespace', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-st-test-'));
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, HOME: homeDir, XDG_CACHE_HOME: path.join(homeDir, '.cache') };

  try {
    // Fake agy CLI
    const fakeAgy = mkBin(tmp, 'fake-agy', `
      const fs = require('fs');
      const args = process.argv.slice(2);
      if (args.includes('models')) {
        console.log(JSON.stringify({ command: { data: { models: [
          { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
          { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
        ] } } }));
        process.exit(0);
      }
      if (args.includes('/config') || args.includes('/usage') || args.includes('/skills')) {
        console.error('single-turn must not invoke slow menu probes: ' + args.join(' '));
        process.exit(4);
      }
      let stdin = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => stdin += c);
      process.stdin.on('end', () => {
        const mIdx = args.indexOf('--model');
        const model = mIdx >= 0 ? args[mIdx + 1] : 'agy';
        console.log(JSON.stringify({ event: 'init', conversation_id: '11111111-1111-1111-1111-111111111111', init: { model } }));
        console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', thinking_delta: 'checking', text_delta: ' leading' } }));
        console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: ' space', state: 'DONE', usage: { input_tokens: 10, output_tokens: 4 } } }));
        console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: '11111111-1111-1111-1111-111111111111', response: ' leading space', usage: { input_tokens: 10, output_tokens: 4 } } }));
      });
    `);

    const agyDeltas = [];
    const agyRun = await singleTurn.start({
      harness: 'agy', model: 'gemini-4-neon', thinking: 'off',
      system: 'Edit carefully.', input: 'hello', bin: fakeAgy, env, noBwrap: true,
    });
    const agySnap = await waitRun(agyRun.id, ev => agyDeltas.push(ev));
    assert.equal(agySnap.error, null);
    assert.equal(agySnap.message.provider, 'agy');
    assert.equal(agySnap.message.model, 'gemini-4-neon-low');
    assert.equal(agySnap.message.content.find(c => c.type === 'text').text, ' leading space');
    assert.equal(agySnap.message.content.find(c => c.type === 'thinking').thinking, 'checking');
    assert.equal(agySnap.message.usage.input, 10);
    assert.equal(agySnap.message.usage.output, 4);
    assert.ok(agyDeltas.some(e => e.type === 'text_delta' && e.delta === ' leading'));

    // Fake claude CLI
    const fakeClaude = mkBin(tmp, 'fake-claude', `
      const args = process.argv.slice(2);
      if (!args.includes('--no-session-persistence') || !args.includes('--strict-mcp-config')) {
        console.error('missing isolation flags');
        process.exit(2);
      }
      const tIdx = args.indexOf('--tools');
      if (tIdx < 0 || args[tIdx + 1] !== '') {
        console.error('tools not disabled');
        process.exit(2);
      }
      let stdin = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => stdin += c);
      process.stdin.on('end', () => {
        console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-sonnet-4-6' }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' fixed' } } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: ' fixed', usage: { input_tokens: 12, output_tokens: 3, cache_read_input_tokens: 5 } }));
      });
    `);

    const claudeRun = await singleTurn.start({
      harness: 'claude', model: 'claude-sonnet-4-6', thinking: 'low',
      system: 'Fix grammar.', input: 'text', bin: fakeClaude, env,
    });
    const claudeSnap = await waitRun(claudeRun.id);
    assert.equal(claudeSnap.error, null);
    assert.equal(claudeSnap.message.provider, 'claude');
    assert.equal(claudeSnap.message.model, 'claude-sonnet-4-6');
    assert.equal(claudeSnap.message.content.find(c => c.type === 'text').text, ' fixed');
    assert.equal(claudeSnap.message.usage.cacheRead, 5);

    // Fake codex CLI
    const fakeCodex = mkBin(tmp, 'fake-codex', `
      const args = process.argv.slice(2);
      if (args[0] !== 'exec' || !args.includes('--ephemeral') || !args.includes('--json')) {
        console.error('bad codex args: ' + args.join(' '));
        process.exit(2);
      }
      let stdin = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', c => stdin += c);
      process.stdin.on('end', () => {
        console.log(JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'plan' } }));
        console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'codex answer' } }));
        console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 4, output_tokens: 6 } }));
      });
    `);

    const codexRun = await singleTurn.start({
      harness: 'codex', model: 'gpt-5.4', thinking: 'medium',
      system: 'Answer.', input: 'q', bin: fakeCodex, env,
    });
    const codexSnap = await waitRun(codexRun.id);
    assert.equal(codexSnap.error, null);
    assert.equal(codexSnap.message.provider, 'codex');
    assert.equal(codexSnap.message.model, 'gpt-5.4');
    assert.equal(codexSnap.message.content.find(c => c.type === 'text').text, 'codex answer');
    assert.equal(codexSnap.message.usage.totalTokens, 30);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 4. Real server end-to-end: AI commands + v2 notebook derivation via agy -

test('server routes /api/doc/ai and v2 /api/doc/notebook-from-answer through agy + gemini-4-neon with zero ghost sessions', async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-st-srv-')));
  const proj = path.join(home, 'Projects', 'demo');
  const agent = path.join(home, '.pi', 'agent');
  const cacheDir = path.join(home, '.cache', 'chattering');
  const dataDir = path.join(home, '.local', 'share', 'chattering');
  const agyConvsDir = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  fs.mkdirSync(agyConvsDir, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini', 'config'), { recursive: true });

  const docFile = path.join(proj, 'analysis.md');
  const docText = '# Analysis\n\nTheir going to run the plot.\n';
  fs.writeFileSync(docFile, docText);
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=T', '-c', 'user.email=t@example.test', 'commit', '-qm', 'init']]) {
    assert.equal(spawnSync('git', args, { cwd: proj }).status, 0, 'git ' + args[0]);
  }

  const fakeAgy = mkBin(home, 'fake-agy', `
    const fs = require('fs');
    const path = require('path');
    const args = process.argv.slice(2);
    if (args.includes('models')) {
      console.log(JSON.stringify({ command: { data: { models: [
        { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
        { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
        { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      ] } } }));
      process.exit(0);
    }
    if (args.includes('/config') || args.includes('/usage') || args.includes('/skills')) {
      console.log(JSON.stringify({ command: { data: {} } }));
      process.exit(0);
    }
    let stdin = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => stdin += c);
    process.stdin.on('end', () => {
      // Verify bwrap overlay hooks.json uses Antigravity's exact flat PreInvocation schema
      // and nested PreToolUse matcher schema.
      const hooksPath = path.join(process.env.HOME, '.gemini', 'config', 'hooks.json');
      if (fs.existsSync(hooksPath)) {
        const h = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
        const pre = h['chattering-single-turn-sys'] && h['chattering-single-turn-sys'].PreInvocation;
        if (!Array.isArray(pre) || !pre[0] || pre[0].type !== 'command' || typeof pre[0].command !== 'string') {
          console.error('bad PreInvocation hook schema: ' + JSON.stringify(pre));
          process.exit(3);
        }
        const deny = h['chattering-single-turn-deny'] && h['chattering-single-turn-deny'].PreToolUse;
        if (!Array.isArray(deny) || !deny[0] || deny[0].matcher !== '.*' || !Array.isArray(deny[0].hooks)) {
          console.error('bad PreToolUse hook schema: ' + JSON.stringify(deny));
          process.exit(3);
        }
      }
      const mIdx = args.indexOf('--model');
      const model = mIdx >= 0 ? args[mIdx + 1] : 'gemini-4-neon-low';
      // Simulate agy writing a conversation db inside ~/.gemini/antigravity-cli/conversations
      // (under bwrap this lands in the ephemeral tmpdir, NEVER in real home!).
      const convDir = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations');
      try { fs.mkdirSync(convDir, { recursive: true }); fs.writeFileSync(path.join(convDir, '22222222-2222-2222-2222-222222222222.db'), 'fake'); } catch {}
      const isNotebook = stdin.includes('Turn the final assistant answer above into the self-standing Markdown notebook');
      const isSelectionAsk = stdin.includes('make it formal');
      const isFixWriting = stdin.includes('i has went');
      const reply = isNotebook
        ? '---\\ntitle: Quick Plot\\nrat:\\n  python:\\n    dependencies:\\n      - numpy\\n---\\n# Quick Plot\\n\\n\`\`\`python\\nimport numpy as np\\nprint(np.arange(3))\\n\`\`\`\\n'
        : isSelectionAsk
          ? '<kind>\\nreplace\\n</kind>\\n<result>\\nWe will proceed with the analysis. [' + model + ']\\n</result>'
          : isFixWriting
            ? '<fixed_text>\\nI have gone to the store. [' + model + ']\\n</fixed_text>'
            : "They're going to run the plot.";
      console.log(JSON.stringify({ event: 'init', conversation_id: '22222222-2222-2222-2222-222222222222', init: { model } }));
      console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', text_delta: reply, state: 'DONE', usage: { input_tokens: 15, output_tokens: 8 } } }));
      console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: '22222222-2222-2222-2222-222222222222', response: reply, usage: { input_tokens: 15, output_tokens: 8 } } }));
    });
  `);

  const sock = net.createServer();
  await new Promise(r => sock.listen(0, '127.0.0.1', r));
  const port = sock.address().port;
  await new Promise(r => sock.close(r));
  registerConsole(port, TEST_TOKEN);

  const callsDir = path.join(home, 'functai-calls');
  let srvLog = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '',
      CHATTERING_TOKEN: TEST_TOKEN,
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DATA_DIR: dataDir,
      CHATTERING_V2_DB: path.join(dataDir, 'v2-notebook.db'),
      CHATTERING_CACHE_DIR: cacheDir,
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      CHATTERING_AGY: fakeAgy,
      PI_CODING_AGENT_DIR: agent,
      PI_AGENT_DIR: agent,
      FUNCTAI_LOG_CALLS: callsDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { srvLog += d; });
  child.stderr.on('data', d => { srvLog += d; });
  t.after(() => stopAndRemove(child, home));

  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let i = 0; i < 200; i++) {
    try { if ((await consoleFetch(base + '/api/settings')).ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(ready, 'server did not become ready:\n' + srvLog);

  // Configure AI commands & notebooks to use agy + gemini-4-neon.
  const putRes = await consoleFetch(base + '/api/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aiCommands: { harness: 'agy', model: 'gemini-4-neon', thinking: 'low' } }),
  });
  assert.equal(putRes.status, 200);
  const saved = await putRes.json();
  assert.deepEqual(saved.settings.aiCommands, { harness: 'agy', provider: '', model: 'gemini-4-neon', thinking: 'low' });

  // GET /api/doc/ai reports agy/gemini-4-neon.
  const info = await (await consoleFetch(base + '/api/doc/ai')).json();
  assert.equal(info.available, true);
  assert.equal(info.model, 'agy/gemini-4-neon');

  // POST /api/doc/ai runs an inline grammar command through agy and streams NDJSON.
  const from = docText.indexOf('Their going to run the plot.');
  const to = from + 'Their going to run the plot.'.length;
  const aiRes = await consoleFetch(base + '/api/doc/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      doc: docFile,
      command: 'grammar',
      request: {
        command: 'grammar',
        scope: 'prose',
        instruction: '',
        target: { from, to, text: 'Their going to run the plot.' },
        block: { type: 'prose', text: 'Their going to run the plot.' },
        document: docText,
      },
    }),
  });
  assert.equal(aiRes.status, 200);
  const events = (await aiRes.text()).trim().split('\n').map(l => JSON.parse(l));
  const done = events.find(e => e.type === 'done');
  assert.ok(done, 'expected done event, got: ' + JSON.stringify(events));
  assert.equal(done.text, "They're going to run the plot.");
  assert.equal(done.model, 'agy/gemini-4-neon');

  // Zero ghost conversations created in real ~/.gemini/antigravity-cli/conversations!
  assert.deepEqual(fs.readdirSync(agyConvsDir), []);

  // Create a v2 conversation with a user+assistant turn and derive a notebook from it using agy!
  const created = await (await consoleFetch(base + '/api/v2/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cwd: proj, projectId: 'demo', title: 'Plot check' }),
  })).json();
  assert.ok(created.conversation && created.conversation.id);
  const convId = created.conversation.id;

  // Seed a completed user + assistant turn in the test server's isolated v2 notebook SQLite db.
  const { DatabaseSync } = require('node:sqlite');
  const v2Db = new DatabaseSync(path.join(dataDir, 'v2-notebook.db'));
  const now = Date.now();
  v2Db.prepare(`INSERT INTO nodes (id, conversation_id, parent_id, kind, status, text, created_at, updated_at) VALUES (?, ?, NULL, 'user', 'completed', ?, ?, ?)`)
    .run('u_1', convId, 'Show me a numpy array', now, now);
  v2Db.prepare(`INSERT INTO nodes (id, conversation_id, parent_id, kind, status, agent_id, model_id, text, created_at, updated_at) VALUES (?, ?, 'u_1', 'assistant', 'completed', 'agy', 'gemini-4-neon-high', ?, ?, ?)`)
    .run('a_1', convId, 'Here is the code:\n```python\nimport numpy as np\nprint(np.arange(3))\n```', now + 1, now + 1);
  v2Db.prepare(`UPDATE conversations SET head_node_id = 'a_1' WHERE id = ?`).run(convId);
  v2Db.close();

  const nbRes = await (await consoleFetch(base + '/api/doc/notebook-from-answer', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: 'v2:' + convId, entryId: 'a_1' }),
  })).json();
  assert.equal(nbRes.error, undefined, 'notebook-from-answer failed: ' + nbRes.error);
  assert.ok(nbRes.path && fs.existsSync(nbRes.path), 'derived notebook file exists');
  assert.match(nbRes.model, /agy|gemini-4-neon/);
  const written = fs.readFileSync(nbRes.path, 'utf8');
  assert.match(written, /title: Quick Plot/);
  assert.match(written, /conversation: "v2:/);
  assert.match(written, /entry: "a_1"/);
  // Still zero ghost agy conversations!
  assert.deepEqual(fs.readdirSync(agyConvsDir), []);

  // ---- 5. Hotkeys & Frog's Book (Super+Q) routed directly to agy + gemini-4-neon ----
  // Keep global Settings → Model on Pi default to prove per-frog and per-hotkey
  // harness+model overrides work independently of global Settings → Model!
  const starterRes = await consoleFetch(base + '/api/hotkeys/starter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'fix_writing' }),
  });
  assert.equal(starterRes.status, 200);
  const starterView = await starterRes.json();
  const binding = starterView.bindings.find(b => b.program === 'fix_writing');
  assert.ok(binding, 'fix_writing binding created');

  // Pin fix_writing to agy/gemini-4-neon (medium effort) and Frog's Book to agy/gemini-4-neon (default fast/low).
  const putBindings = await consoleFetch(base + '/api/hotkeys', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      version: starterView.version,
      bindings: [{ ...binding, model: { harness: 'agy', model: 'gemini-4-neon', thinking: 'medium' } }],
    }),
  });
  assert.equal(putBindings.status, 200);
  const afterBindings = await putBindings.json();
  assert.deepEqual(afterBindings.bindings[0].model, { harness: 'agy', provider: '', model: 'gemini-4-neon', thinking: 'medium' });

  const putFrog = await consoleFetch(base + '/api/hotkeys/frog', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: { harness: 'agy', model: 'gemini-4-neon' } }),
  });
  assert.equal(putFrog.status, 200);
  const afterFrog = await putFrog.json();
  assert.deepEqual(afterFrog.frog.model, { harness: 'agy', provider: '', model: 'gemini-4-neon' });

  // Link a computer and run both Frog Ask (selection_ask) and Hotkey Run (fix_writing).
  const pair = await (await fetch(base + '/api/hotkeys/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'testbox', os: 'linux', desktop: 'Hyprland' }),
  })).json();
  const approved = await consoleFetch(base + '/api/hotkeys/approve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pair.code }),
  });
  assert.equal(approved.status, 200);
  const linked = await (await fetch(base + '/api/hotkeys/pair/poll', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairing: pair.pairing }),
  })).json();
  assert.equal(linked.state, 'linked');
  const devHeaders = { Authorization: 'Bearer ' + linked.credential, 'Content-Type': 'application/json' };

  const devView = await (await fetch(base + '/api/hotkeys/device?since=-1', { headers: { Authorization: devHeaders.Authorization } })).json();
  assert.equal(devView.frog.askModel, 'agy/gemini-4-neon');

  const askRes = await fetch(base + '/api/hotkeys/device/ask', {
    method: 'POST', headers: devHeaders,
    body: JSON.stringify({ request: 'make it formal', text: 'we gonna run the analysis' }),
  });
  assert.equal(askRes.status, 200);
  const askBody = await askRes.json();
  assert.equal(askBody.kind, 'replace');
  assert.equal(askBody.text, 'We will proceed with the analysis. [gemini-4-neon-low]');
  assert.equal(askBody.model, 'agy/gemini-4-neon');

  const runRes = await fetch(base + '/api/hotkeys/device/run', {
    method: 'POST', headers: devHeaders,
    body: JSON.stringify({ id: binding.id, text: 'i has went to the store' }),
  });
  assert.equal(runRes.status, 200);
  const runBody = await runRes.json();
  assert.equal(runBody.text, 'I have gone to the store. [gemini-4-neon-medium]');
  assert.equal(runBody.model, 'agy/gemini-4-neon');

  // Verify FunctAI call log recorded the actual agy model for both selection_ask and fix_writing (madeCall lm fix).
  const fixRuns = await (await consoleFetch(base + '/api/programs/runs?name=fix_writing&module=programs')).json();
  const fixRow = (fixRuns.runs || fixRuns.rows || []).find(r => r.caller && r.caller.kind === 'hotkey');
  assert.ok(fixRow, 'fix_writing hotkey run logged in FunctAI calls: ' + JSON.stringify(fixRuns));
  assert.match(String(fixRow.model || ''), /agy\/gemini-4-neon/);

  // Still zero ghost agy conversations!
  assert.deepEqual(fs.readdirSync(agyConvsDir), []);
});
