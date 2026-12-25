'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const {
  inspectConversationTrace,
  inspectConversationTraceWire,
  sha256Canon,
  redactHeaders,
} = require('../hands/trace-engine.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');

// ---- Minimal protobuf encoder for Antigravity full gen_metadata fixtures ----
function encodeVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
function pbVarint(fieldNo, val) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(val)]);
}
function pbBytes(fieldNo, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
}

function makeClaudeMultiCallJsonl(filePath) {
  const sys0 = { type: 'text', text: '<identity>You are Claude Code.</identity>\n<rules>Verify every edit with tests.</rules>' };
  const sys1 = { type: 'text', text: 'Project workspace: /tmp/demo\nAlways keep diffs crisp.' };
  const tools = [
    {
      name: 'Read',
      description: 'Read a file from the local filesystem.',
      input_schema: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to read' },
          limit: { type: 'integer', description: 'Maximum line count' },
        },
        required: ['file_path'],
      },
    },
  ];
  const params = {
    model: 'claude-sonnet-4-6',
    max_tokens: 16000,
    betas: ['claude-code-20250219', 'prompt-caching-2024-07-31'],
    thinking: { type: 'enabled', budget_tokens: 4000 },
  };
  const shapeObj = { system: [sys0, sys1], tools };
  const shapeHash = sha256Canon(shapeObj);

  const m0 = { role: 'user', content: [{ type: 'text', text: 'Read README.md and summarize it.' }] };
  const m1 = {
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'I will call Read on README.md first.', signature: 'sig_abc123' },
      { type: 'tool_use', id: 'toolu_01', name: 'Read', input: { file_path: '/tmp/demo/README.md', limit: 50 } },
    ],
  };
  const m2 = {
    role: 'user',
    content: [
      { type: 'tool_result', tool_use_id: 'toolu_01', content: '# Demo Project\nThis repo tests Trace Studio.\n' + 'detail line\n'.repeat(120) },
    ],
  };

  // Call 1 exact payload (matches real Claude Code requestDigest canonical JSON object)
  const call1Payload = {
    ...params,
    system: [sys0, { ...sys1, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    tools,
    messages: [
      { role: 'user', content: [{ type: 'text', text: m0.content[0].text, cache_control: { type: 'ephemeral' } }] },
    ],
  };
  const call1Digest = sha256Canon(call1Payload);

  // Call 2 exact payload
  const call2Payload = {
    ...params,
    system: [sys0, { ...sys1, cache_control: { type: 'ephemeral', ttl: '1h' } }],
    tools,
    messages: [
      m0,
      m1,
      { role: 'user', content: [{ ...m2.content[0], cache_control: { type: 'ephemeral' } }] },
    ],
  };
  const call2Digest = sha256Canon(call2Payload);

  const m0Hash = sha256Canon(m0);
  const m1Hash = sha256Canon(m1);
  const m2Hash = sha256Canon(m2);

  const rows = [
    { type: 'api-request-shape', shapeHash, shape: shapeObj, timestamp: '2026-12-24T10:00:00.000Z' },
    { type: 'api-request-blob', hash: m0Hash, message: m0, timestamp: '2026-12-24T10:00:00.100Z' },
    {
      type: 'api-request',
      id: 'req_01',
      shapeHash,
      params,
      base: null,
      keep: 0,
      tail: [m0Hash],
      cacheControl: [
        { path: ['system', 1], value: { type: 'ephemeral', ttl: '1h' } },
        { path: ['messages', 0, 'content', 0], value: { type: 'ephemeral' } },
      ],
      requestDigest: call1Digest,
      timestamp: '2026-12-24T10:00:01.000Z',
    },
    // Coalesced assistant blocks (split across 2 JSONL entries sharing message.id — exact real Claude Code pattern!)
    {
      type: 'assistant',
      message: {
        id: 'msg_01',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: null,
        content: [m1.content[0]],
        usage: { input_tokens: 1200, cache_creation_input_tokens: 8000, cache_read_input_tokens: 0, output_tokens: 120 },
      },
      timestamp: '2026-12-24T10:00:02.000Z',
    },
    {
      type: 'assistant',
      message: {
        id: 'msg_01',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'tool_use',
        content: [m1.content[1]],
        usage: { input_tokens: 1200, cache_creation_input_tokens: 8000, cache_read_input_tokens: 0, output_tokens: 340 },
      },
      timestamp: '2026-12-24T10:00:02.500Z',
    },
    // User tool_result entry (NOT duplicated in api-request-blob — resolved via canonical JSON hash!)
    {
      type: 'user',
      message: m2,
      timestamp: '2026-12-24T10:00:03.000Z',
    },
    {
      type: 'api-request',
      id: 'req_02',
      shapeHash,
      params,
      base: 'req_01',
      keep: 1,
      tail: [m1Hash, m2Hash],
      cacheControl: [
        { path: ['system', 1], value: { type: 'ephemeral', ttl: '1h' } },
        { path: ['messages', 2, 'content', 0], value: { type: 'ephemeral' } },
      ],
      requestDigest: call2Digest,
      timestamp: '2026-12-24T10:00:04.000Z',
    },
    {
      type: 'assistant',
      message: {
        id: 'msg_02',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'README.md describes the Demo Project for testing Trace Studio.' }],
        usage: { input_tokens: 950, cache_creation_input_tokens: 450, cache_read_input_tokens: 9200, output_tokens: 510 },
      },
      timestamp: '2026-12-24T10:00:06.000Z',
    },
  ];

  fs.writeFileSync(filePath, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return { call1Digest, call2Digest };
}

function makeRichAgyDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
  `);
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', pbBytes(1, pbBytes(1, 'file:///tmp/demo')));

  const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  insertStep.run(0, 14, 3, Buffer.concat([pbVarint(1, 14), pbVarint(4, 3), pbBytes(19, pbBytes(1, 'Inspect server.js'))]));
  const u1 = Buffer.concat([pbVarint(2, 1200), pbVarint(3, 400), pbVarint(5, 6800), pbVarint(9, 150), pbVarint(10, 250)]);
  insertStep.run(1, 15, 3, Buffer.concat([pbVarint(1, 15), pbVarint(4, 3), pbBytes(5, pbBytes(9, u1)), pbBytes(20, pbBytes(1, 'Calling read_file.'))]));
  const u2 = Buffer.concat([pbVarint(2, 2400), pbVarint(3, 600), pbVarint(5, 8100), pbVarint(9, 200), pbVarint(10, 400)]);
  insertStep.run(2, 15, 3, Buffer.concat([pbVarint(1, 15), pbVarint(4, 3), pbBytes(5, pbBytes(9, u2)), pbBytes(20, pbBytes(1, 'Server listens on port 3000.'))]));

  const fullSys = '<identity>You are Antigravity.</identity>\n<guidelines>Stay concise.</guidelines>';
  const sec1 = Buffer.concat([pbBytes(1, 'identity'), pbBytes(2, '<identity>You are Antigravity.</identity>')]);
  const sec2 = Buffer.concat([pbBytes(1, 'guidelines'), pbBytes(2, '<guidelines>Stay concise.</guidelines>')]);
  const toolSchema = JSON.stringify({
    type: 'object',
    properties: { Path: { type: 'string', description: 'Absolute file path' } },
    required: ['Path'],
  });
  const tool1 = Buffer.concat([pbBytes(1, 'read_file'), pbBytes(2, 'Read a file from disk.'), pbBytes(3, toolSchema)]);

  const msgUser = Buffer.concat([
    pbBytes(1, 'bot_0'),
    pbVarint(2, 1),
    pbBytes(3, 'Inspect server.js'),
    pbVarint(4, 42),
    pbVarint(18, 0),
  ]);
  const tc1 = Buffer.concat([
    pbBytes(1, 'call_read_1'),
    pbBytes(2, 'read_file'),
    pbBytes(3, JSON.stringify({ Path: '/tmp/demo/server.js' })),
    pbBytes(7, Buffer.from('thought_sig_bytes')),
  ]);
  const msgModelTool = Buffer.concat([
    pbBytes(1, 'bot_1'),
    pbVarint(2, 2),
    pbBytes(3, ''),
    pbVarint(4, 185),
    pbBytes(6, tc1),
    pbBytes(11, 'Let me read server.js first.'),
    pbVarint(18, 1),
  ]);
  const msgToolRes = Buffer.concat([
    pbBytes(1, 'bot_2'),
    pbVarint(2, 4),
    pbBytes(3, 'const http = require("http");\nhttp.createServer().listen(3000);'),
    pbVarint(4, 310),
    pbBytes(7, 'call_read_1'),
    pbVarint(18, 1),
  ]);
  const msgModelFinal = Buffer.concat([
    pbBytes(1, 'bot_3'),
    pbVarint(2, 2),
    pbBytes(3, 'Server listens on port 3000.'),
    pbVarint(4, 28),
    pbVarint(18, 2),
  ]);

  const tokChild = (name, tokens) => Buffer.concat([
    pbBytes(1, name),
    pbVarint(3, tokens),
  ]);
  const tokCat = (name, tokens, kids = []) => Buffer.concat([
    pbBytes(1, name),
    pbVarint(4, tokens),
    ...kids.map(k => pbBytes(5, k)),
  ]);
  const tokTreeRoot = Buffer.concat([
    pbBytes(1, tokCat('System Prompt', 5200, [
      tokChild('identity', 3000),
      tokChild('guidelines', 2200),
    ])),
    pbBytes(1, tokCat('Tools', 4735, [
      tokChild('read_file', 4735),
    ])),
    pbBytes(1, tokCat('Chat Messages', 565, [
      tokChild('step_0', 42),
      tokChild('step_1', 495),
      tokChild('step_2', 28),
    ])),
    pbVarint(2, 10500),
  ]);
  const f1 = Buffer.concat([
    pbBytes(1, fullSys),
    pbBytes(2, msgUser),
    pbBytes(2, msgModelTool),
    pbBytes(2, msgToolRes),
    pbBytes(2, msgModelFinal),
    pbBytes(8, tool1),
    pbBytes(9, pbBytes(10, pbBytes(3, tokTreeRoot))),
    pbBytes(16, sec1),
    pbBytes(16, sec2),
  ]);
  const genData = Buffer.concat([
    pbBytes(1, f1),
    pbBytes(5, Buffer.concat([pbBytes(4, 'gemini-2.5-pro'), pbBytes(5, 'gemini-2.5-pro')])),
  ]);
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(2, genData, genData.length);
  db.close();
}

// ---- CDP helper for real Chromium browser E2E ----
async function launchCdpPage(t, url) {
  const bin = chromiumBinary();
  if (!bin) throw new Error('Chromium binary not found');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v2-trace-chrome-'));
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1360,860',
    url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let wsUrl = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium DevTools')), 15000);
    const onData = chunk => {
      const m = String(chunk).match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        wsUrl = m[1];
        clearTimeout(timer);
        resolve();
      }
    };
    proc.stderr.on('data', onData);
    proc.stdout.on('data', onData);
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`Chromium exited ${code}`)); });
  });

  const { port } = new URL(wsUrl);
  const targets = await new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${port}/json/list`, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve(JSON.parse(body)));
    }).on('error', reject);
  });
  const pageTarget = targets.find(x => x.type === 'page');
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  let seq = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params.exceptionDetails.text || 'Runtime exception');
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await send('Runtime.enable');
  await send('Page.enable');

  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result ? r.result.value : undefined;
  };
  const waitFor = async (expr, timeoutMs = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const v = await evalJs(`Boolean(${expr})`);
      if (v) return true;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`waitFor timed out: ${expr}`);
  };
  t.after(() => {
    try { ws.close(); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  });
  return { evalJs, waitFor, pageErrors };
}

// ============================================================================
// 1. Claude Code multi-call SHA-256 verification + dual wire formats + sections
// ============================================================================
test('Trace Engine: Claude Code multi-turn SHA-256 verification, cache breakpoints, and dual wire formats', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-claude-'));
  try {
    const logPath = path.join(tmp, 'claude-session.jsonl');
    const { call1Digest, call2Digest } = makeClaudeMultiCallJsonl(logPath);

    const trace = await inspectConversationTrace({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: logPath,
      notebookNodes: [],
    });

    assert.equal(trace.fidelity.level, 'verified_wire');
    assert.equal(trace.fidelity.digestVerified, true);
    assert.equal(trace.meta.callCount, 2);
    assert.equal(trace.selectedCall.idx, 1);
    assert.equal(trace.selectedCall.seq, 2);
    assert.ok(trace.selectedCall.diffFromPrev, 'call #2 has diffFromPrev');
    assert.equal(trace.selectedCall.diffFromPrev.changedSystem, false);
    assert.equal(trace.selectedCall.diffFromPrev.changedTools, false);
    assert.ok(trace.selectedCall.diffFromPrev.addedCount >= 2, 'added assistant + tool_result items');
    assert.ok(trace.selectedCall.cacheBoundary.breakpoints.length >= 2, 'detected cache_control breakpoints');

    // Format 1: Anthropic HTTP API (/v1/messages) — betas moved to header, stream: true
    const wireHttp = await inspectConversationTraceWire({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: logPath,
      callIdx: 1,
      format: 'native',
      notebookNodes: [],
    });
    assert.equal(wireHttp.http.method, 'POST');
    assert.equal(wireHttp.http.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(wireHttp.payload.stream, true);
    assert.equal(wireHttp.payload.betas, undefined, 'betas moved out of JSON body to anthropic-beta header');
    assert.match(wireHttp.http.headers['anthropic-beta'], /claude-code-20250219/);
    assert.match(wireHttp.curl, /\$ANTHROPIC_API_KEY/);
    assert.equal(wireHttp.payload.messages.length, 3);

    // Format 2: SHA-256 Verified Record — hashes bit-for-bit to recorded requestDigest!
    const wireExact = await inspectConversationTraceWire({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: logPath,
      callIdx: 1,
      format: 'verified-record',
      notebookNodes: [],
    });
    assert.equal(sha256Canon(wireExact.payload), call2Digest);

    const wireCall1 = await inspectConversationTraceWire({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: logPath,
      callIdx: 0,
      format: 'verified-record',
      notebookNodes: [],
    });
    assert.equal(sha256Canon(wireCall1.payload), call1Digest);

    // Untruncated single-section fetch returns full content + exact wireSlice
    const sysSec = trace.selectedCall.sections[0].children[0];
    const secRes = await inspectConversationTraceWire({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: logPath,
      callIdx: 1,
      format: 'native',
      sectionId: sysSec.id,
      notebookNodes: [],
    });
    assert.equal(secRes.sectionId, sysSec.id);
    assert.match(secRes.text, /<identity>You are Claude Code\.<\/identity>/);
    assert.ok(secRes.wireSlice, 'returned wireSlice for section');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. Pi verbatim wire-trace.jsonl capture + secret redaction + key order
// ============================================================================
test('Trace Engine: Pi wire-trace.jsonl exact SHA-256 capture, keyOrder preservation, and secret redaction', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-pi-'));
  try {
    const sessPath = path.join(tmp, 'pi-sess.jsonl');
    const piAgentDir = path.join(tmp, 'pi-agent');
    const spDir = path.join(piAgentDir, 'cache', 'sysprompt');
    fs.mkdirSync(spDir, { recursive: true });
    const wireTracePath = path.join(spDir, 'pi-1-wire-trace.jsonl');

    const payload = {
      model: 'gpt-5.4',
      instructions: 'You are Pi running in /tmp/demo.',
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'Check git status.' }] },
      ],
      reasoning: { effort: 'medium' },
      stream: true,
    };
    const digest = sha256Canon(payload);
    const shapeHash = sha256Canon({ systemKey: 'instructions', system: payload.instructions });
    const mHash = sha256Canon(payload.input[0]);

    const redacted = redactHeaders({
      'content-type': 'application/json',
      authorization: 'Bearer sk-super-secret-value-123456',
      'x-api-key': 'sk-ant-secret-99999',
      'x-custom-trace': 'ok',
    });
    assert.equal(redacted.authorization, '<redacted>');
    assert.equal(redacted['x-api-key'], '<redacted>');
    assert.equal(redacted['x-custom-trace'], 'ok');

    fs.writeFileSync(sessPath, [
      JSON.stringify({ type: 'session', id: 'pi-1', cwd: '/tmp/demo' }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'assistant',
          provider: 'openai-codex',
          model: 'gpt-5.4',
          content: [{ type: 'text', text: 'Clean working tree.' }],
          usage: { input: 200, cacheRead: 1000, output: 15, totalTokens: 1215 },
        },
      }),
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(wireTracePath, [
      JSON.stringify({ type: 'wire-shape', hash: shapeHash, systemKey: 'instructions', system: payload.instructions }),
      JSON.stringify({ type: 'wire-blob', hash: mHash, item: payload.input[0] }),
      JSON.stringify({
        type: 'wire-call',
        seq: 1,
        ts: '2026-12-24T11:00:00.000Z',
        provider: 'openai-codex',
        api: 'openai-codex-responses',
        model: 'gpt-5.4',
        url: 'https://api.openai.com/v1/responses',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-super-secret-value-123456',
          'x-api-key': 'sk-ant-secret-99999',
        },
        shapeHash,
        params: { model: 'gpt-5.4', reasoning: { effort: 'medium' }, stream: true },
        messageKey: 'input',
        messageHashes: [mHash],
        keyOrder: ['model', 'instructions', 'input', 'reasoning', 'stream'],
        requestDigest: digest,
      }),
      JSON.stringify({
        type: 'wire-response',
        seq: 1,
        status: 200,
        headers: { 'x-request-id': 'req_pi_99', 'set-cookie': 'session=secret-cookie' },
      }),
    ].join('\n') + '\n', 'utf8');

    const env = { ...process.env, PI_CODING_AGENT_DIR: piAgentDir };
    const trace = await inspectConversationTrace({
      harness: 'pi',
      modelId: 'openai-codex/gpt-5.4',
      nativeSessionPath: sessPath,
      notebookNodes: [],
      env,
    });
    assert.equal(trace.fidelity.level, 'verified_wire');
    assert.equal(trace.fidelity.digestVerified, true);
    assert.equal(trace.meta.callCount, 1);

    const wire = await inspectConversationTraceWire({
      harness: 'pi',
      modelId: 'openai-codex/gpt-5.4',
      nativeSessionPath: sessPath,
      callIdx: 0,
      notebookNodes: [],
      env,
    });
    assert.deepEqual(Object.keys(wire.payload), ['model', 'instructions', 'input', 'reasoning', 'stream']);
    assert.equal(sha256Canon(wire.payload), digest);
    assert.equal(wire.response.status, 200);
    assert.doesNotMatch(wire.httpRaw, /sk-super-secret/);
    assert.doesNotMatch(wire.httpRaw, /sk-ant-secret/);
    assert.doesNotMatch(wire.curl, /sk-super-secret/);
    assert.doesNotMatch(JSON.stringify(wire.response), /secret-cookie/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Antigravity rich gen_metadata decoding + exact Google token tree + formats
// ============================================================================
test('Trace Engine: Antigravity full gen_metadata decodes system sections, tools, exact Google tokens & Gemini REST wire', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-agy-'));
  try {
    const dbPath = path.join(tmp, 'agy-rich.pb');
    makeRichAgyDb(dbPath);

    const trace = await inspectConversationTrace({
      harness: 'agy',
      modelId: 'gemini-2.5-pro',
      nativeSessionPath: dbPath,
      notebookNodes: [],
    });
    assert.equal(trace.fidelity.level, 'verbatim_snapshot');
    assert.equal(trace.meta.callCount, 2);

    const sysGroup = trace.selectedCall.sections.find(s => s.id === 'group:system');
    assert.ok(sysGroup, 'system group present');
    assert.equal(sysGroup.tokens, 5200);
    assert.equal(sysGroup.tokensExact, true);
    assert.equal(sysGroup.children.length, 2);
    assert.equal(sysGroup.children[0].label, '<identity>');
    assert.equal(sysGroup.children[0].tokens, 3000);

    const toolsGroup = trace.selectedCall.sections.find(s => s.id === 'group:tools');
    assert.ok(toolsGroup, 'tools group present');
    assert.equal(toolsGroup.tokens, 4735);
    assert.equal(toolsGroup.children[0].label, 'read_file');

    // Gemini REST wire format
    const wireRest = await inspectConversationTraceWire({
      harness: 'agy',
      modelId: 'gemini-2.5-pro',
      nativeSessionPath: dbPath,
      callIdx: 1,
      format: 'gemini-rest',
      notebookNodes: [],
    });
    assert.match(wireRest.http.url, /generativelanguage\.googleapis\.com.*gemini-2\.5-pro:streamGenerateContent/);
    assert.match(wireRest.payload.systemInstruction.parts[0].text, /You are Antigravity/);
    assert.equal(wireRest.payload.tools[0].functionDeclarations[0].name, 'read_file');
    assert.ok(wireRest.payload.contents.length >= 3);
    assert.match(wireRest.curl, /\$GEMINI_API_KEY/);

    // Native Cortex decoded snapshot format
    const wireNative = await inspectConversationTraceWire({
      harness: 'agy',
      modelId: 'gemini-2.5-pro',
      nativeSessionPath: dbPath,
      callIdx: 1,
      format: 'native',
      notebookNodes: [],
    });
    assert.equal(wireNative.payload.prompt_sections.length, 2);
    assert.equal(wireNative.payload.tools.length, 1);

    // Earlier call #0 slices prefix cleanly
    const traceCall0 = await inspectConversationTrace({
      harness: 'agy',
      modelId: 'gemini-2.5-pro',
      nativeSessionPath: dbPath,
      callIdx: 0,
      notebookNodes: [],
    });
    assert.equal(traceCall0.selectedCall.idx, 0);
    assert.equal(traceCall0.selectedCall.contextTokens, 8000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Codex rollout + Muse session + MasterNotebook fallback
// ============================================================================
test('Trace Engine: Codex, Muse, and MasterNotebook fallback produce honest wire payloads', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-codex-muse-'));
  try {
    // Codex
    const codexPath = path.join(tmp, 'rollout-01.jsonl');
    fs.writeFileSync(codexPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-1', cwd: '/tmp/demo', base_instructions: { text: 'You are Codex.' } } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4', effort: 'high' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run tests' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 258400, last_token_usage: { input_tokens: 4200, cached_input_tokens: 3000, output_tokens: 180 } } } }),
    ].join('\n') + '\n', 'utf8');

    const codexTrace = await inspectConversationTrace({ harness: 'codex', modelId: 'gpt-5.4', nativeSessionPath: codexPath, notebookNodes: [] });
    assert.equal(codexTrace.fidelity.level, 'reconstructed');
    assert.ok(codexTrace.fidelity.omissions.some(o => /tool/i.test(o)));
    const codexWire = await inspectConversationTraceWire({ harness: 'codex', modelId: 'gpt-5.4', nativeSessionPath: codexPath, callIdx: 0, notebookNodes: [] });
    assert.equal(codexWire.http.url, 'https://api.openai.com/v1/responses');
    assert.equal(codexWire.payload.instructions, 'You are Codex.');
    assert.equal(codexWire.payload.reasoning.effort, 'high');
    assert.equal(codexWire.payload.input.length, 1);

    // Muse
    const musePath = path.join(tmp, 'muse-session.jsonl');
    fs.writeFileSync(musePath, [
      JSON.stringify({
        payload_type: 'runtime.session.metadata',
        payload: { record: { model_id: 'claude-sonnet-4-6' } },
      }),
      JSON.stringify({
        payload_type: 'runtime.session',
        payload: {
          event: {
            kind: 'model_request_configured',
            base_instructions: '<identity>You are Muse.</identity>',
            run_context_messages: [{ order: 1, key: 'repo-map', content: 'Repo has server.js' }],
            toolset: { active_tools: [{ name: 'bash', description: 'Run bash commands', input_schema: { type: 'object', properties: {} } }] },
          },
        },
      }),
      JSON.stringify({
        payload_type: 'runtime.session',
        payload: {
          event: {
            kind: 'model_input_trace_recorded',
            bounded: {
              aggregates: [
                {
                  logical_lane: { value: 'system_prompt' },
                  provider_wire_destination: { value: 'system' },
                  source: { value: 'base_instructions' },
                  byte_count: 120,
                },
              ],
            },
          },
        },
      }),
      JSON.stringify({
        payload_type: 'runtime.user_intent.accepted',
        payload: { surface: 'main', refill_blocks: [{ kind: 'text', text: 'Hello Muse' }] },
      }),
      JSON.stringify({
        payload_type: 'runtime.session',
        payload: {
          event: {
            kind: 'model_completed',
            usage: { input_tokens: 900, cache_read_input_tokens: 500, output_tokens: 40 },
          },
        },
      }),
    ].join('\n') + '\n', 'utf8');

    const museTrace = await inspectConversationTrace({ harness: 'muse', modelId: 'claude-sonnet-4-6', nativeSessionPath: musePath, notebookNodes: [] });
    assert.equal(museTrace.meta.callCount, 1);
    assert.ok(museTrace.manifest && museTrace.manifest.lanes.length === 1);
    const museWire = await inspectConversationTraceWire({ harness: 'muse', modelId: 'claude-sonnet-4-6', nativeSessionPath: musePath, callIdx: 0, notebookNodes: [] });
    assert.equal(museWire.http.url, 'https://api.muse.meta.com/v1/responses');

    // MasterNotebook fallback (no nativeSessionPath)
    const nbTrace = await inspectConversationTrace({
      harness: 'claude',
      modelId: 'claude-sonnet-4-6',
      nativeSessionPath: '',
      notebookNodes: [
        { id: 'n1', kind: 'user', text: 'Explain caching' },
        { id: 'n2', kind: 'assistant', text: 'Prompt caching reuses stable prefixes.', usage: { contextTokens: 1200, output: 45 } },
      ],
    });
    assert.equal(nbTrace.fidelity.level, 'notebook_only');
    assert.equal(nbTrace.meta.callCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Multi-user guest isolation via createV2Bridge
// ============================================================================
test('Trace Studio routes: guest user never reads owner nativeSessionPath on /trace or /trace/wire', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-guest-'));
  const secretLog = path.join(tmp, 'owner-private-claude.jsonl');
  makeClaudeMultiCallJsonl(secretLog);

  let lastSpec = null;
  const bridge = createV2Bridge({
    dbPath: path.join(tmp, 'bridge.sqlite'),
    appDir: path.resolve(__dirname, '..', '..'),
    createHost: () => ({
      async call(op, ...args) {
        if (op === 'inspectConversationTrace') {
          lastSpec = args[0];
          return inspectConversationTrace(args[0]);
        }
        if (op === 'inspectConversationTraceWire') {
          lastSpec = args[0];
          return inspectConversationTraceWire(args[0]);
        }
        return [];
      },
      stop() {},
    }),
    principalFor: id => ({
      user: id.user,
      guest: id.role === 'guest',
      walls: id.role === 'guest'
        ? { kind: 'sandbox', id: 'g1', launch: (f, a) => ({ file: f, args: a, env: {} }) }
        : { kind: 'account', account: { name: id.account || 'maxime' }, launch: (f, a) => ({ file: f, args: a, env: {} }) },
    }),
    isOwnerTier: id => id.role === 'owner',
    isGuestUser: id => id.role === 'guest',
    canAccessConversation: (_id, _c, right) => right === 'see',
  });

  try {
    const conv = bridge.notebook.createConversation({ title: 'Shared Chat', cwd: tmp, ownerId: 'owner', ownerAccount: 'maxime' });
    const u1 = bridge.notebook.createNode({ conversationId: conv.id, parentId: null, kind: 'user', text: 'Public user question', setHead: true });
    const a1 = bridge.notebook.createNode({ conversationId: conv.id, parentId: u1.id, kind: 'assistant', status: 'completed', agentId: 'claude', modelId: 'claude-sonnet-4-6', text: 'Public answer', setHead: true });
    bridge.notebook.setNativeBinding({
      conversationId: conv.id,
      agentId: 'claude',
      accountId: 'default',
      osAccount: 'maxime',
      syncedNodeId: a1.id,
      nativeSessionId: 'secret-sess-1',
      nativeSessionPath: secretLog,
    });

    const runReq = async (urlPath, identity) => {
      let status = 0;
      let body = '';
      const urlObj = new URL(`http://127.0.0.1${urlPath}`);
      const fakeReq = { method: 'GET', url: urlPath, headers: {} };
      const fakeRes = { writeHead(s) { status = s; }, end(b) { body = String(b || ''); } };
      await bridge.handleRequest(fakeReq, fakeRes, urlObj, identity);
      return { status, json: JSON.parse(body) };
    };

    // Owner on same OS account gets exact SHA-256 verified native trace
    const ownerRes = await runReq(`/api/v2/conversations/${conv.id}/trace`, { role: 'owner', account: 'maxime', user: { id: 'owner' } });
    assert.equal(ownerRes.status, 200, JSON.stringify(ownerRes.json));
    assert.equal(ownerRes.json.trace.fidelity.level, 'verified_wire');
    assert.equal(lastSpec.nativeSessionPath, secretLog);

    // Collaborator on a separate OS account never reads owner's private native log
    const collabRes = await runReq(`/api/v2/conversations/${conv.id}/trace`, { role: 'member', account: 'lilly', user: { id: 'lilly' } });
    assert.equal(collabRes.status, 200, JSON.stringify(collabRes.json));
    assert.equal(lastSpec.nativeSessionPath, '');
    assert.equal(collabRes.json.trace.fidelity.level, 'notebook_only');
    assert.doesNotMatch(JSON.stringify(collabRes.json), /Verify every edit with tests/);

    // Guest gets MasterNotebook fallback only — NEVER reads secretLog!
    const guestTrace = await runReq(`/api/v2/conversations/${conv.id}/trace`, { role: 'guest', user: { id: 'guest-1' } });
    assert.equal(guestTrace.status, 200);
    assert.equal(lastSpec.nativeSessionPath, '');
    assert.equal(guestTrace.json.trace.fidelity.level, 'notebook_only');
    assert.doesNotMatch(JSON.stringify(guestTrace.json), /Verify every edit with tests/);

    const guestWire = await runReq(`/api/v2/conversations/${conv.id}/trace/wire?call=0`, { role: 'guest', user: { id: 'guest-1' } });
    assert.equal(guestWire.status, 200);
    assert.equal(lastSpec.nativeSessionPath, '');
    assert.equal(guestWire.json.wire.fidelity.level, 'notebook_only');
    assert.doesNotMatch(JSON.stringify(guestWire.json), /Verify every edit with tests/);
  } finally {
    bridge.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. Real Headless Chromium E2E: full Trace Studio workflow + Split + E-Ink
// ============================================================================
test('Trace Studio Browser E2E: open, scrub calls, zoom ribbon, search, wire render modes, split dock, e-ink, keyboard guards', { skip: !chromiumAvailable() }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-e2e-'));
  const nb = new MasterNotebook(path.join(tmp, 'nb.sqlite'));
  const claudeLog = path.join(tmp, 'claude-e2e.jsonl');
  makeClaudeMultiCallJsonl(claudeLog);

  const fakeHands = {
    async call(op, args) {
      if (op === 'agentsList') {
        return [{ agentId: 'claude', account: 'default', accountLabel: 'Claude', available: true, models: [{ modelId: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', contextWindow: 200000 }] }];
      }
      if (op === 'projectsList') return [];
      if (op === 'inspectConversationTrace') return inspectConversationTrace(args[0]);
      if (op === 'inspectConversationTraceWire') return inspectConversationTraceWire(args[0]);
      return null;
    },
    async startRun() {},
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Trace Studio E2E', cwd: tmp });
  const u1 = nb.createNode({ conversationId: conv.id, parentId: null, kind: 'user', text: 'Read README.md and summarize it.', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'claude',
    modelId: 'claude-sonnet-4-6',
    modelLabel: 'Claude Sonnet 4.6',
    text: 'README.md describes the Demo Project for testing Trace Studio.',
    usage: { contextTokens: 10600, contextWindow: 200000, inputNew: 950, cacheRead: 9200, cacheWrite: 450, output: 510 },
    setHead: true,
  });
  nb.setNativeBinding({
    conversationId: conv.id,
    agentId: 'claude',
    accountId: 'default',
    osAccount: '',
    syncedNodeId: a1.id,
    nativeSessionId: 'claude-sess-e2e',
    nativeSessionPath: claudeLog,
  });

  const srv = createV2Server({ notebook: nb, hands: fakeHands, coordinator: coord });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;

  try {
    const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
    await waitFor(`document.querySelector('[data-open-conv="${conv.id}"]')`);
    await evalJs(`document.querySelector('[data-open-conv="${conv.id}"]').click()`);
    await waitFor(`!document.querySelector('#traceBtn').hidden`);

    // 1. Open Trace Studio via header `◫ Trace` button
    await evalJs(`document.querySelector('#traceBtn').click()`);
    await waitFor(`document.querySelector('.ts-studio.is-full') && document.querySelector('.ts-fid-pill')`);
    const fidText = await evalJs(`document.querySelector('.ts-fid-pill').textContent`);
    assert.match(fidText, /SHA-256 verified wire/);

    // 2. Scrubber shows 2 calls; step back to Call #1 and back to Call #2
    const callLbl2 = await evalJs(`document.querySelector('.ts-call-label').textContent`);
    assert.match(callLbl2, /Call 2 \/ 2/);
    await evalJs(`document.querySelector('[data-ts-call="0"]').click()`);
    await waitFor(`document.querySelector('.ts-call-label')?.textContent.includes('Call 1 / 2')`);
    await evalJs(`document.querySelector('[data-ts-act="next-call"]').click()`);
    await waitFor(`document.querySelector('.ts-call-label')?.textContent.includes('Call 2 / 2')`);

    // 3. Zoom into System Prompt via proportional ribbon & zoom back out via breadcrumb
    await evalJs(`document.querySelector('.ts-seg[data-ts-select="group:system"]').click()`);
    await waitFor(`document.querySelectorAll('.ts-crumb').length >= 2`);
    const crumbsText = await evalJs(`document.querySelector('.ts-crumbs').textContent`);
    assert.match(crumbsText, /System Prompt/);
    await evalJs(`document.querySelector('.ts-crumb[data-ts-zoom=""]').click()`);
    await waitFor(`document.querySelectorAll('.ts-crumb').length === 1`);

    // 4. Sort by Heaviest, search for "Read", check highlight mark
    await evalJs(`document.querySelector('[data-ts-sort="heavy"]').click()`);
    await evalJs(`(() => { const el = document.querySelector('[data-ts-search]'); el.value = 'Read'; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await waitFor(`document.querySelector('mark.ts-hl')`);
    await evalJs(`(() => { const el = document.querySelector('[data-ts-search]'); el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await evalJs(`document.querySelector('[data-ts-sort="wire"]').click()`);

    // 5. Inspect tool schema section -> renders parameter table, then jump to Provider Wire
    await evalJs(`document.querySelector('[data-ts-act="expand-all"]').click()`);
    await waitFor(`document.querySelector('.ts-row[data-ts-select^="tool:0"]')`);
    await evalJs(`document.querySelector('.ts-row[data-ts-select^="tool:0"]').click()`);
    await waitFor(`document.querySelector('.ts-param-table')`);
    const paramText = await evalJs(`document.querySelector('.ts-param-table').textContent`);
    assert.match(paramText, /file_path/);

    // Jump straight to Provider Wire
    await evalJs(`document.querySelector('[data-ts-jump-wire^="tool:0"]').click()`);
    await waitFor(`document.querySelector('.ts-wire-banner') && document.querySelector('.ts-json-tree')`);
    const focusedCount = await evalJs(`document.querySelectorAll('[data-ts-wire-focus="1"]').length`);
    assert.ok(focusedCount >= 1, 'wire JSON tree highlighted focused wirePath');

    // 6. Cycle wire views: Raw JSON, HTTP Request, curl Replay, Model Reading Order, and switch wire format
    await evalJs(`document.querySelector('[data-ts-wire-view="raw-json"]').click()`);
    await waitFor(`document.querySelector('.ts-pre-raw')?.textContent.includes('"claude-sonnet-4-6"')`);
    await evalJs(`document.querySelector('[data-ts-wire-view="http"]').click()`);
    await waitFor(`document.querySelector('.ts-pre-raw')?.textContent.includes('POST /v1/messages')`);
    await evalJs(`document.querySelector('[data-ts-wire-view="curl"]').click()`);
    await waitFor(`document.querySelector('.ts-pre-raw')?.textContent.includes('$ANTHROPIC_API_KEY')`);
    await evalJs(`document.querySelector('[data-ts-wire-view="linear"]').click()`);
    await waitFor(`document.querySelector('.ts-linear-block')`);

    // Switch format to SHA-256 Verified Record
    await evalJs(`document.querySelector('[data-ts-wire-fmt="verified-record"]').click()`);
    await waitFor(`document.querySelector('[data-ts-wire-fmt="verified-record"].active')`);

    // 7. Call Diff & Cache tab -> clicking an added item switches cleanly back to Section Zoom!
    await evalJs(`document.querySelector('[data-ts-tab="diff"]').click()`);
    await waitFor(`document.querySelector('.ts-diff-wrap')?.textContent.includes('Delta vs Call #1')`);
    await evalJs(`document.querySelector('.ts-diff-wrap [data-ts-select]').click()`);
    await waitFor(`document.querySelector('.ts-dtab[data-ts-tab="section"].active')`);

    // 8. Toggle Split dock mode -> Trace Studio docks beside live chat timeline!
    await evalJs(`document.querySelector('[data-ts-act="toggle-dock"]').click()`);
    await waitFor(`document.querySelector('.ts-studio.is-split')`);
    const splitGeom = await evalJs(`(() => {
      const m = document.querySelector('#mainCol').getBoundingClientRect();
      const s = document.querySelector('#traceStudio').getBoundingClientRect();
      return { mainW: Math.round(m.width), studioW: Math.round(s.width), sideBySide: s.left >= m.right - 2 };
    })()`);
    assert.ok(splitGeom.mainW > 200, `mainCol stays visible in split mode (${splitGeom.mainW}px)`);
    assert.ok(splitGeom.studioW > 350, `traceStudio has spacious split width (${splitGeom.studioW}px)`);
    assert.equal(splitGeom.sideBySide, true, 'Trace Studio docked cleanly beside mainCol');

    // Toggle back to Full mode
    await evalJs(`document.querySelector('[data-ts-act="toggle-dock"]').click()`);
    await waitFor(`document.querySelector('.ts-studio.is-full')`);

    // 9. Switch to 1-bit E-Ink theme -> zero errors
    await evalJs(`document.documentElement.setAttribute('data-theme', 'eink')`);
    await waitFor(`document.documentElement.getAttribute('data-theme') === 'eink'`);

    // 10. Close via Escape, verify Shift+X respects typing guard in composer
    await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`document.querySelector('#traceStudio').hidden`);

    // Focus composer textarea -> Shift+X must NOT open Trace Studio
    await evalJs(`(() => {
      const ta = document.querySelector('.composer-textarea');
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true }));
    })()`);
    assert.equal(await evalJs(`document.querySelector('#traceStudio').hidden`), true, 'Shift+X did not fire while typing in composer');

    // Blur composer -> Shift+X opens Trace Studio!
    await evalJs(`(() => {
      document.activeElement.blur();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'X', shiftKey: true, bubbles: true }));
    })()`);
    await waitFor(`!document.querySelector('#traceStudio').hidden`);

    assert.deepEqual(pageErrors, []);
  } finally {
    await srv.close();
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
