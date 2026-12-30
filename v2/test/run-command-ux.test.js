'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable } = require('node:stream');

const StreamingTool = require('../../streaming-tool.js');
const agy = require('../hands/adapters/agy.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { EventBus } = require('../brain/event-bus.js');

test('StreamingTool.preview recognizes Antigravity CommandLine and Codex shell', () => {
  const agyPreview = StreamingTool.preview(
    JSON.stringify({ CommandLine: 'python3 train.py --epochs 80', WaitMsBeforeAsync: 5000 }),
    'run_command'
  );
  assert.equal(agyPreview.kind, 'bash');
  assert.equal(agyPreview.command, 'python3 train.py --epochs 80');

  const agyRenamed = StreamingTool.preview(
    JSON.stringify({ CommandLine: 'echo hello && ls -la' }),
    'bash'
  );
  assert.equal(agyRenamed.kind, 'bash');
  assert.equal(agyRenamed.command, 'echo hello && ls -la');

  const codexPreview = StreamingTool.preview(
    JSON.stringify({ command: 'cargo test' }),
    'shell'
  );
  assert.equal(codexPreview.kind, 'bash');
  assert.equal(codexPreview.command, 'cargo test');
});

test('agy.readTaskLogTail streams growing task log and caps tail size cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-tasklog-'));
  try {
    const logPath = path.join(dir, 'task-42.log');
    assert.equal(agy.readTaskLogTail(logPath, -1), null);

    fs.writeFileSync(logPath, 'line 1\nline 2\n', 'utf8');
    const r1 = agy.readTaskLogTail(logPath, -1);
    assert.ok(r1);
    assert.equal(r1.text, 'line 1\nline 2\n');
    // Unchanged size returns null
    assert.equal(agy.readTaskLogTail(logPath, r1.size), null);

    // Append more output
    fs.appendFileSync(logPath, 'line 3\n', 'utf8');
    const r2 = agy.readTaskLogTail(logPath, r1.size);
    assert.ok(r2);
    assert.equal(r2.text, 'line 1\nline 2\nline 3\n');

    // Large file: tail-read caps at maxBytes and drops partial first line
    const big = Array.from({ length: 400 }, (_, i) => `epoch ${i}: loss=0.${i}\n`).join('');
    fs.writeFileSync(logPath, big, 'utf8');
    const r3 = agy.readTaskLogTail(logPath, r2.size, 512);
    assert.ok(r3);
    assert.ok(r3.text.length <= 512);
    assert.ok(r3.text.includes('epoch 399: loss=0.399'));
    assert.ok(r3.text.startsWith('epoch '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('coordinator updates both args and output on tool_update', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-coord-cmd-'));
  try {
    const notebook = new MasterNotebook(path.join(dir, 'nb.db'));
    const bus = new EventBus(notebook);
    const conv = notebook.createConversation({ cwd: dir, title: 'Cmd Test' });

    let capturedHandlers = null;
    const hands = {
      async listAgents() {
        return [{ id: 'agy', name: 'Antigravity', accounts: [{ id: 'default', models: [{ id: 'gemini-4-neon', label: 'Gemini Neon' }] }] }];
      },
      startRun(_req, handlers) {
        capturedHandlers = handlers;
        return { cancel() {} };
      },
    };

    const coord = new AgentCoordinator({ notebook, bus, hands, flushIntervalMs: 10 });
    const res = await coord.sendMessage(conv.id, {
      text: 'Run script',
      accessMode: 'full',
      targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon' }],
    });
    const nodeId = res.assistantNodes[0].id;
    assert.ok(capturedHandlers);
    capturedHandlers.onEvent({ kind: 'tool_start', callId: 'agy_s10', name: 'run_command', args: { CommandLine: 'short…' }, summary: 'short…' });
    capturedHandlers.onEvent({ kind: 'tool_update', callId: 'agy_s10', args: { CommandLine: 'python3 -c "print(12345)"', Cwd: dir } });
    capturedHandlers.onEvent({ kind: 'tool_update', callId: 'agy_s10', output: 'step 1\nstep 2\n' });
    capturedHandlers.onEvent({ kind: 'tool_end', callId: 'agy_s10', name: 'run_command', output: 'step 1\nstep 2\ndone\n', isError: false });
    capturedHandlers.onEvent({ kind: 'text_delta', delta: 'All done.' });
    capturedHandlers.onDone({ status: 'completed' });

    const ans = notebook.getNode(nodeId);
    const toolBlk = ans.blocks.find(b => b.kind === 'tool' && b.callId === 'agy_s10');
    assert.ok(toolBlk);
    assert.equal(toolBlk.args.CommandLine, 'python3 -c "print(12345)"');
    assert.equal(toolBlk.args.Cwd, dir);
    assert.equal(toolBlk.output, 'step 1\nstep 2\ndone\n');
    assert.equal(toolBlk.done, true);
    notebook.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('POST /api/v2/conversations/:id/explain-tool uses authoritative node command and caches results', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-explain-'));
  let bridge;
  try {
    const aiCalls = [];
    bridge = createV2Bridge({
      dbPath: path.join(dir, 'v2.db'),
      appDir: path.resolve(__dirname, '..', '..'),
      isOwnerTier: () => true,
      canAccessConversation: () => true,
      runAiProgram: async (_identity, name, inputs) => {
        aiCalls.push({ name, inputs });
        return {
          outputs: {
            summary: 'Fits the vocal-tract body parameters on GPU 1.',
            details: ['Sets CUDA_VISIBLE_DEVICES=1', 'Runs inline Python optimization script'],
            sideEffects: 'Uses GPU 1 and writes output/body_sagan.json',
          },
        };
      },
    });

    const conv = bridge.notebook.createConversation({ cwd: dir, title: 'Explain Test' });
    const userNode = bridge.notebook.createNode({
      conversationId: conv.id,
      parentId: null,
      kind: 'user',
      status: 'completed',
      text: 'Please fit Carl Sagan body now',
    });
    const asstNode = bridge.notebook.createNode({
      conversationId: conv.id,
      parentId: userNode.id,
      kind: 'assistant',
      status: 'running',
      agentId: 'agy',
      blocks: [
        { kind: 'thinking', text: 'I will run the body fitting script on GPU 1.' },
        {
          kind: 'tool',
          callId: 'agy_s186',
          name: 'run_command',
          args: { CommandLine: 'CUDA_VISIBLE_DEVICES=1 python3 fit_body.py --out output/body_sagan.json', Cwd: dir },
          summary: 'CUDA_VISIBLE_DEVICES=1 python3 fit_body.py',
          output: '',
          done: false,
        },
      ],
    });

    async function postExplain(bodyObj) {
      const payload = Buffer.from(JSON.stringify(bodyObj), 'utf8');
      const req = Readable.from([payload]);
      req.method = 'POST';
      req.url = `/api/v2/conversations/${conv.id}/explain-tool`;
      req.headers = { 'content-type': 'application/json' };
      let status = 0;
      let raw = '';
      const res = {
        req,
        writableEnded: false,
        writeHead(code) { status = code; },
        end(chunk) { if (chunk) raw += String(chunk); this.writableEnded = true; },
        on() {},
      };
      await bridge.handleRequest(req, res, new URL(`http://127.0.0.1${req.url}`), { user: { id: 'owner' } });
      assert.equal(res.writableEnded, true);
      return { status, body: JSON.parse(raw) };
    }

    const r1 = await postExplain({ nodeId: asstNode.id, callId: 'agy_s186' });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.cached, false);
    assert.equal(r1.body.summary, 'Fits the vocal-tract body parameters on GPU 1.');
    assert.equal(r1.body.details.length, 2);
    assert.equal(aiCalls.length, 1);
    assert.equal(aiCalls[0].name, 'explain_command');
    assert.equal(aiCalls[0].inputs.command, 'CUDA_VISIBLE_DEVICES=1 python3 fit_body.py --out output/body_sagan.json');
    assert.ok(aiCalls[0].inputs.context.includes('GPU 1'));
    assert.ok(aiCalls[0].inputs.request.includes('Carl Sagan'));

    // Second request hits cache without another AI call
    const r2 = await postExplain({ nodeId: asstNode.id, callId: 'agy_s186' });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.cached, true);
    assert.equal(aiCalls.length, 1);
  } finally {
    if (bridge) await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
