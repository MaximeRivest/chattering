'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { chatteringToolNote, composeSystemPromptAddendum } = require('../hands/adapters/base.js');
const agyInstructions = require('../hands/adapters/agy-instructions.js');
const {
  rewriteAgyRequestPayload,
  resolveUnwrappedAgy,
} = require('../hands/adapters/agy-wire-filter.js');

test('composeSystemPromptAddendum combines Chattering note, delegate rule, and active mode', () => {
  const note = chatteringToolNote('mcp__chattering__');
  assert.match(note, /mcp__chattering__delegate/);
  assert.match(note, /built-in in-process subagent tool/i);

  const full = composeSystemPromptAddendum({
    prefix: 'chattering:',
    modeStep: { id: 'm1', key: 'research', label: 'Research', text: '# Current prompt mode: Research\nCite sources.' },
    includeChatteringNote: true,
  });
  assert.match(full, /chattering:delegate/);
  assert.match(full, /# Current prompt mode: Research/);
  assert.match(full, /Cite sources\./);

  const modeOnly = composeSystemPromptAddendum({
    prefix: 'mcp__chattering__',
    modeStep: { id: 'm1', key: 'coding', label: 'Coding', text: '# Current prompt mode: Coding\nBe terse.' },
    includeChatteringNote: false,
  });
  assert.equal(modeOnly, '# Current prompt mode: Coding\nBe terse.');
});

test('agy-instructions NOTE explicitly directs agy to prefer Chattering delegate over invoke_subagent', () => {
  assert.match(agyInstructions.NOTE, /delegate/);
  assert.match(agyInstructions.NOTE, /invoke_subagent/);
});

test('rewriteAgyRequestPayload strips <subagents> + subagent tools, injects Chattering + mode, and skips 0-tool calls', () => {
  // 1. 0-tool internal helper call must NOT be modified
  const helperReq = JSON.stringify({
    request: {
      systemInstruction: { parts: [{ text: 'Generate a 4-word title.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    },
  });
  const helperRes = rewriteAgyRequestPayload(helperReq, {
    chatteringNote: 'CHATTERING_NOTE',
    modeText: '# Current prompt mode: Coding',
  });
  assert.equal(helperRes.changed, false);
  assert.equal(helperRes.body, helperReq);

  // 2. Real agent turn with functionDeclarations gets cleanly rewritten
  const agentReq = JSON.stringify({
    request: {
      systemInstruction: {
        parts: [{
          text: '<identity>Antigravity</identity>\n<subagents>\nUse invoke_subagent.\n</subagents>\n<guidelines>Be helpful.</guidelines>',
        }],
      },
      tools: [{
        functionDeclarations: [
          { name: 'read_file', description: 'Read file' },
          { name: 'invoke_subagent', description: 'Launch subagent' },
          { name: 'define_subagent', description: 'Define subagent' },
          { name: 'manage_subagents', description: 'Manage subagents' },
          { name: 'call_mcp_tool', description: 'Call MCP' },
        ],
      }],
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    },
  });
  const res = rewriteAgyRequestPayload(agentReq, {
    chatteringNote: 'Use Chattering delegate.',
    modeText: '# Current prompt mode: Architect\nThink deeply.',
    stripSubagents: true,
  });
  assert.equal(res.changed, true);
  assert.deepEqual(res.strippedTools.sort(), ['define_subagent', 'invoke_subagent', 'manage_subagents']);
  const parsed = JSON.parse(res.body);
  const sysText = parsed.request.systemInstruction.parts[0].text;
  assert.doesNotMatch(sysText, /<subagents>/);
  assert.doesNotMatch(sysText, /invoke_subagent/);
  assert.match(sysText, /<guidelines>Be helpful\.<\/guidelines>/);
  assert.match(sysText, /<chattering>/);
  assert.match(sysText, /Use Chattering delegate\./);
  assert.match(sysText, /# Current prompt mode: Architect/);
  const toolNames = parsed.request.tools[0].functionDeclarations.map(f => f.name);
  assert.deepEqual(toolNames, ['read_file', 'call_mcp_tool']);
});

test('resolveUnwrappedAgy extracts real binary and upstream proxy from lm15-gateway wrapper', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-unwrap-'));
  try {
    const fakeRaw = path.join(dir, 'agy');
    fs.writeFileSync(fakeRaw, '#!/bin/sh\necho raw\n', { mode: 0o755 });
    const fakeWrap = path.join(dir, 'agy-wrapper');
    fs.writeFileSync(
      fakeWrap,
      `#!/bin/bash\nexec /nix/store/x-lm15-gateway/bin/lm15-gateway intercept run --quiet --proxy http://127.0.0.1:4336 -- ${fakeRaw} "$@"\n`,
      { mode: 0o755 }
    );
    const r = resolveUnwrappedAgy(fakeWrap);
    assert.equal(r.rawBin, fakeRaw);
    assert.equal(r.upstreamProxy, 'http://127.0.0.1:4336');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agy wire filter: trust bundle carries system roots plus the interception CA', () => {
  const { buildTrustBundle } = require('../hands/adapters/agy-wire-filter.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-ca-'));
  try {
    assert.equal(buildTrustBundle(dir, {}), null, 'no CA cert -> no bundle (filter stays off)');
    const fakeCa = '-----BEGIN CERTIFICATE-----\nTESTCAINTERCEPT\n-----END CERTIFICATE-----\n';
    fs.writeFileSync(path.join(dir, 'mitmproxy-ca-cert.pem'), fakeCa);
    const sys = path.join(dir, 'system.pem');
    fs.writeFileSync(sys, '-----BEGIN CERTIFICATE-----\nSYSTEMROOT\n-----END CERTIFICATE-----\n');
    const bundle = buildTrustBundle(dir, { SSL_CERT_FILE: sys });
    assert.match(bundle, /SYSTEMROOT/);
    assert.match(bundle, /TESTCAINTERCEPT/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agy wire filter: recognises TLS/proxy failures that are safe to retry without it', () => {
  const { isWireFilterFailure } = require('../hands/adapters/agy-wire-filter.js');
  assert.ok(isWireFilterFailure('Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": tls: failed to verify certificate: x509: certificate signed by unknown authority'));
  assert.ok(isWireFilterFailure('proxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused'));
  assert.ok(!isWireFilterFailure('RESOURCE_EXHAUSTED: quota'));
  assert.ok(!isWireFilterFailure('The model returned an empty response.'));
});

test('agy wire filter: extractAgySseThoughts extracts only thought=true parts from wrapped and bare SSE payloads', () => {
  const { extractAgySseThoughts } = require('../hands/adapters/agy-wire-filter.js');
  const wrapped = JSON.stringify({
    response: {
      candidates: [{
        content: {
          parts: [
            { thought: true, text: '**Step 1**\nCheck files.' },
            { text: 'Normal reply text' },
            { thought: true, text: 'More thinking.' },
            { thought: false, text: 'Not a thought' },
          ],
        },
      }],
    },
  });
  assert.deepEqual(extractAgySseThoughts(wrapped), ['**Step 1**\nCheck files.', 'More thinking.']);
  const bare = JSON.stringify({
    candidates: [{ content: { parts: [{ thought: true, text: 'Bare thought' }] } }],
  });
  assert.deepEqual(extractAgySseThoughts(bare), ['Bare thought']);
  assert.deepEqual(extractAgySseThoughts('not json'), []);
});

test('agy wire filter: generated Python addon streams responses in responseheaders and taps SSE thoughts byte-transparently', async t => {
  const net = require('node:net');
  const { execFile } = require('node:child_process');
  const { buildMitmAddonPython } = require('../hands/adapters/agy-wire-filter.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-py-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const runsDir = path.join(tmp, 'runs');
  fs.mkdirSync(runsDir);
  fs.writeFileSync(path.join(runsDir, 'run_test123.json'), JSON.stringify({
    chatteringNote: 'NOTE',
    modeText: '',
    stripSubagents: true,
  }));

  const received = [];
  const token = 'tok_secret_123';
  const srv = net.createServer(conn => {
    let buf = '';
    conn.setEncoding('utf8');
    conn.on('data', d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) received.push(JSON.parse(line));
      }
    });
  });
  await new Promise(res => srv.listen(0, '127.0.0.1', res));
  t.after(() => srv.close());
  const eventPort = srv.address().port;

  const addonPath = path.join(tmp, 'addon.py');
  fs.writeFileSync(addonPath, buildMitmAddonPython(runsDir, eventPort, token));

  // Exercise the real Python addon class (request + responseheaders + uncompressed & gzip chunked SSE)
  const driverPy = path.join(tmp, 'driver.py');
  fs.writeFileSync(driverPy, `
import base64, gzip, importlib.util, json

spec = importlib.util.spec_from_file_location("addon", ${JSON.stringify(addonPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
flt = mod.addons[0]

class Req:
    def __init__(self, headers, text):
        self.headers = headers
        self._text = text
        self.content = text.encode("utf-8")
    def get_text(self):
        return self._text
    def set_text(self, s):
        self._text = s
        self.content = s.encode("utf-8")

class Resp:
    def __init__(self, headers):
        self.headers = headers
        self.stream = False

class Conn:
    def __init__(self, cid):
        self.id = cid

class Flow:
    def __init__(self, req, resp, cid="c1"):
        self.request = req
        self.response = resp
        self.client_conn = Conn(cid)
        self.metadata = {}

auth = "Basic " + base64.b64encode(b"run_test123:").decode("ascii")
agent_body = json.dumps({
    "request": {
        "systemInstruction": {"parts": [{"text": "base"}]},
        "tools": [{"functionDeclarations": [{"name": "read_file"}, {"name": "invoke_subagent"}]}],
    }
})

# 1. Real agent SSE flow (uncompressed, split mid-line and mid-UTF8)
f1 = Flow(Req({"proxy-authorization": auth, "content-type": "application/json"}, agent_body), Resp({"content-type": "text/event-stream"}))
flt.http_connect(f1)
flt.request(f1)
flt.responseheaders(f1)
assert callable(f1.response.stream), "agent SSE must attach streaming thought tap"
sse_plain = (
    'data: ' + json.dumps({"response": {"candidates": [{"content": {"parts": [{"thought": True, "text": "**Plan** — café"}]}}]}}) + '\\n\\n' +
    'data: ' + json.dumps({"response": {"candidates": [{"content": {"parts": [{"text": "Final answer"}]}}]}}) + '\\n\\n' +
    'data: ' + json.dumps({"response": {"candidates": [{"content": {"parts": [{"thought": True, "text": "Second thought"}]}}]}}) + '\\n\\n'
).encode("utf-8")
out1 = b""
for i in range(0, len(sse_plain), 17):
    c = sse_plain[i:i+17]
    r = f1.response.stream(c)
    assert r == c, "tap must return raw chunk untouched"
    out1 += r
assert f1.response.stream(b"") == b""
assert out1 == sse_plain

# 2. Real agent SSE flow with gzip content-encoding
f2 = Flow(Req({"proxy-authorization": auth, "content-type": "application/json"}, agent_body), Resp({"content-type": "text/event-stream", "content-encoding": "gzip"}))
flt.request(f2)
flt.responseheaders(f2)
assert callable(f2.response.stream)
gz_bytes = gzip.compress(('data: ' + json.dumps({"response": {"candidates": [{"content": {"parts": [{"thought": True, "text": "Gzipped thought"}]}}]}}) + '\\n\\n').encode("utf-8"))
out2 = b""
for i in range(0, len(gz_bytes), 13):
    c = gz_bytes[i:i+13]
    out2 += f2.response.stream(c)
f2.response.stream(b"")
assert out2 == gz_bytes

# 3. Non-agent / 0-tool helper SSE flow must still stream (True) without tapping
helper_body = json.dumps({"request": {"contents": [{"parts": [{"text": "title"}]}]}})
f3 = Flow(Req({"proxy-authorization": auth, "content-type": "application/json"}, helper_body), Resp({"content-type": "text/event-stream"}))
flt.request(f3)
flt.responseheaders(f3)
assert f3.response.stream is True, "helper response must stream pass-through without buffering"

# 4. Non-SSE JSON response must also stream (True) without buffering
f4 = Flow(Req({"proxy-authorization": auth, "content-type": "application/json"}, agent_body), Resp({"content-type": "application/json"}))
flt.request(f4)
flt.responseheaders(f4)
assert f4.response.stream is True
print("PY_OK")
`);

  const pyOut = await new Promise((resolve, reject) => {
    execFile('python3', [driverPy], { timeout: 10000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve(stdout.trim());
    });
  });
  assert.equal(pyOut, 'PY_OK');
  // Allow loopback TCP packets to flush
  await new Promise(res => setTimeout(res, 60));

  assert.ok(received.every(m => m.token === token && m.runId === 'run_test123'));
  assert.deepEqual(
    received.filter(m => m.type === 'thought').map(m => m.text),
    ['**Plan** — café', 'Second thought', 'Gzipped thought']
  );
  assert.equal(received.filter(m => m.type === 'sse_start').length, 2);
  assert.equal(received.filter(m => m.type === 'sse_end').length, 2);
});
