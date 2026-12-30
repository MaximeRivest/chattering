'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  buildHandoffContext,
  buildPiImportLines,
  renderUserPartsAsBlocks,
  renderUserPartsIntoPrompt,
} = require('../protocol/handoff.js');
const { HARNESS_MAX_PROMPT_BYTES, utf8ByteLength } = require('../protocol/project-memory.js');
const agyWireFilter = require('../hands/adapters/agy-wire-filter.js');
const agy = require('../hands/adapters/agy.js');
const traceEngine = require('../hands/trace-engine.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { makeAdapterDescriptor } = require('../protocol/schema.js');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';

function wait(ms) { return new Promise(r => setTimeout(r, ms)); }

test('handoff: recency-weighted tool diffs, preserved steer blocks, carried images & honest omissions, Pi JSONL images', () => {
  const nodes = [];
  // Build 6 turns so turns 0-1 are older (compact) and turns 2-5 are recent (detailed)
  for (let i = 0; i < 6; i++) {
    const uid = `u_${i}`;
    const aid = `a_${i}`;
    nodes.push({
      id: uid,
      kind: 'user',
      text: `Turn ${i} user request`,
      parts: i === 5
        ? [{ kind: 'image', label: 'diagram.png', mimeType: 'image/png', data: TINY_PNG_B64 }]
        : (i === 0 ? [{ kind: 'image', label: 'old.png', mimeType: 'image/png', data: TINY_PNG_B64 }] : []),
    });
    const longOutput = `HEADER_${i}\n` + 'x'.repeat(900) + `\nTAIL_${i}`;
    const diffText = `--- a/file${i}.js\n+++ b/file${i}.js\n@@ -1 +1 @@\n-old_${i}\n+new_${i}`;
    nodes.push({
      id: aid,
      kind: 'assistant',
      agent_id: 'claude',
      model_label: 'Claude Opus',
      status: 'completed',
      text: `Final answer ${i}`,
      blocks: [
        { kind: 'thinking', text: `Secret thinking ${i}` },
        {
          kind: 'tool',
          callId: `call_${i}`,
          name: 'edit_file',
          args: { path: `src/file${i}.js`, old_string: `old_${i}`, new_string: `new_${i}` },
          output: longOutput,
          diff: diffText,
          isError: false,
        },
        ...(i === 4 ? [{ kind: 'steer', text: 'Actually keep backward compatibility!' }] : []),
        { kind: 'text', text: `Final answer ${i}` },
      ],
    });
  }

  // 1. Target supports images: carries both images, preserves diffs on recent turns (2..5) & steer on turn 4
  const hWithImg = buildHandoffContext(nodes, {
    targetAgentName: 'Antigravity',
    budgetChars: 120000,
    targetSupportsImages: true,
  });
  assert.equal(hWithImg.receipt.carriedImages, 2);
  assert.ok(!hWithImg.receipt.omissions.some(o => /image/i.test(o)), 'no image omission when all carried');
  assert.ok(hWithImg.receipt.omissions.some(o => /reasoning/i.test(o)), 'still reports omitted reasoning blocks');

  const userWithImg = hWithImg.turns.filter(t => t.role === 'user' && Array.isArray(t.images) && t.images.length > 0);
  assert.equal(userWithImg.length, 2);
  assert.equal(userWithImg[1].images[0].data, TINY_PNG_B64);

  const assistants = hWithImg.turns.filter(t => t.role === 'assistant');
  assert.equal(assistants.length, 6);
  // Turn 0 is outside the recent 4-turn window: no diff snippet in text, toolBlocks[0].detailed === false
  assert.equal(assistants[0].toolBlocks[0].detailed, false);
  assert.ok(!assistants[0].text.includes('+new_0'), 'older turn stays compact without diff');
  // Turn 5 is inside the recent 4-turn window: includes diff + head/tail output
  assert.equal(assistants[5].toolBlocks[0].detailed, true);
  assert.ok(assistants[5].text.includes('+new_5'), 'recent turn includes diff');
  assert.ok(assistants[5].text.includes('HEADER_5') && assistants[5].text.includes('TAIL_5'), 'recent turn preserves head+tail');
  // Turn 4 preserves mid-turn steer
  assert.ok(assistants[4].text.includes('[Mid-turn user steer]: Actually keep backward compatibility!'));
  assert.ok(assistants[4].answerText.includes('Actually keep backward compatibility!'));

  // Pi JSONL import carries real image content blocks
  const piLines = buildPiImportLines({ sessionId: 'pi_test_1', cwd: '/tmp', turns: hWithImg.turns, targetAgentName: 'Pi' });
  const imgMsg = piLines.find(e => e.type === 'message' && e.message && e.message.role === 'user' && Array.isArray(e.message.content) && e.message.content.some(c => c.type === 'image'));
  assert.ok(imgMsg, 'Pi JSONL import emits real image block for carried historical image');
  assert.equal(imgMsg.message.content.find(c => c.type === 'image').data, TINY_PNG_B64);

  // 2. Target does NOT support images: omits images AND reports honest omission receipt (previously silent!)
  const hNoImg = buildHandoffContext(nodes, {
    targetAgentName: 'TextOnly',
    budgetChars: 120000,
    targetSupportsImages: false,
  });
  assert.ok(!hNoImg.receipt.carriedImages);
  assert.ok(hNoImg.receipt.omissions.some(o => /2 earlier images?/.test(o)), `expected honest image omission, got: ${JSON.stringify(hNoImg.receipt.omissions)}`);
  assert.ok(hNoImg.turns.every(t => !t.images || t.images.length === 0));

  // 3. renderUserPartsAsBlocks matches renderUserPartsIntoPrompt and supports custom linkReason & earlier-user-messages
  const sampleParts = [
    { kind: 'project-memory', label: 'Proj', text: 'MEM_BODY' },
    { kind: 'earlier-user-messages', label: 'Earlier', text: '<earlier_user_messages>\n1. Hi\n</earlier_user_messages>' },
    { kind: 'file', path: 'big.txt', mode: 'link', linkReason: 'Exceeds 192KB limit.' },
  ];
  const split = renderUserPartsAsBlocks('My question', sampleParts);
  assert.equal(split.blocks.length, 3);
  assert.equal(split.body, 'My question');
  assert.ok(split.blocks[2].text.includes('Exceeds 192KB limit.'));
  assert.equal(
    renderUserPartsIntoPrompt('My question', sampleParts),
    split.blocks.map(b => b.text).join('\n\n') + '\n\nMy question',
  );
});

test('agy-wire-filter: JS & Python addon hydrate multi-turn history, >250KB context parts, inlineData images, and block cross-conv spoofing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-hyd-'));
  try {
    const cacheRoot = path.join(tmpDir, 'cache');
    const hugeFileText = `<attached_file path="huge.log">\nSTART_250K\n${'A'.repeat(255000)}\nEND_250K\n</attached_file>`;

    const savedGood = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_alpha',
      prefixContents: [
        { role: 'user', parts: [{ text: 'Earlier turn question' }] },
        {
          role: 'model',
          parts: [
            {
              functionCall: { name: 'run_command', args: { CommandLine: 'echo ok' } },
              thoughtSignature: 'skip_thought_signature_validator',
            },
          ],
        },
        {
          role: 'user',
          parts: [{ functionResponse: { name: 'run_command', response: { output: 'ok' } } }],
        },
        { role: 'model', parts: [{ text: 'Earlier turn answer' }] },
      ],
      contextParts: [
        { kind: 'project-memory', label: 'Demo', text: '<project_memory label="Demo">\nINTENT\n</project_memory>' },
        { kind: 'file', path: 'huge.log', text: hugeFileText },
      ],
      inlineImages: [
        { mimeType: 'image/png', data: TINY_PNG_B64, label: 'shot.png' },
      ],
      manifest: '[Chattering context: 1 prior turn, project memory, 1 file, 1 image · 250 KB]',
    });

    const savedOtherConv = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_beta',
      contextParts: [{ kind: 'file', path: 'secret.txt', text: 'SECRET_OTHER_CONV' }],
      manifest: '[secret]',
    });

    // Access control: conv_alpha cannot load conv_beta's payload
    assert.ok(agyWireFilter.loadHydrationPayload(savedGood.ctxDir, savedGood.ctxId, { expectedConvId: 'conv_alpha' }));
    assert.equal(agyWireFilter.loadHydrationPayload(savedGood.ctxDir, savedOtherConv.ctxId, { expectedConvId: 'conv_alpha' }), null);

    const requestBody = JSON.stringify({
      request: {
        systemInstruction: { parts: [{ text: 'Base prompt <subagents>built-in</subagents>' }] },
        tools: [{ functionDeclarations: [{ name: 'read_file' }, { name: 'invoke_subagent' }] }],
        contents: [
          {
            role: 'user',
            parts: [{
              text: `<USER_REQUEST>\n${savedGood.sentinel}\n\n${savedOtherConv.sentinel}\n\nWhat is at END_250K?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>cwd=/tmp</ADDITIONAL_METADATA>`,
            }],
          },
        ],
      },
    });

    // 1. JS rewrite check
    const jsRes = agyWireFilter.rewriteAgyRequestPayload(requestBody, {
      chatteringNote: 'Chattering note',
      modeText: '',
      stripSubagents: true,
      loadCtx: id => agyWireFilter.loadHydrationPayload(savedGood.ctxDir, id, {
        expectedConvId: 'conv_alpha',
        allowedCtxIds: [savedGood.ctxId],
      }),
    });
    assert.equal(jsRes.changed, true);
    assert.deepEqual(jsRes.hydratedIds, [savedGood.ctxId]);
    const jsParsed = JSON.parse(jsRes.body);
    const jsContents = jsParsed.request.contents;
    assert.equal(jsContents.length, 5, '4 prefixContents + 1 hydrated user turn');
    assert.equal(jsContents[0].parts[0].text, 'Earlier turn question');
    assert.equal(jsContents[1].parts[0].functionCall.name, 'run_command');
    assert.equal(jsContents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
    assert.equal(jsContents[2].parts[0].functionResponse.response.output, 'ok');
    assert.equal(jsContents[3].parts[0].text, 'Earlier turn answer');

    const userParts = jsContents[4].parts;
    assert.equal(userParts.length, 4, 'project_memory + huge file + inlineData image + cleaned USER_REQUEST');
    assert.ok(userParts[0].text.includes('<project_memory label="Demo">'));
    assert.ok(userParts[1].text.includes('END_250K'));
    assert.equal(utf8ByteLength(userParts[1].text) > 250000, true);
    assert.equal(userParts[2].inlineData.mimeType, 'image/png');
    assert.equal(userParts[2].inlineData.data, TINY_PNG_B64);
    assert.ok(userParts[3].text.includes('What is at END_250K?'));
    assert.ok(userParts[3].text.includes('<ADDITIONAL_METADATA>cwd=/tmp</ADDITIONAL_METADATA>'));
    assert.ok(!userParts[3].text.includes(savedGood.ctxId), 'hydrated sentinel stripped');
    assert.ok(!JSON.stringify(jsContents).includes('SECRET_OTHER_CONV'), 'cross-conv payload NOT hydrated');

    // 0-tool internal helper call is skipped untouched
    const zeroToolBody = JSON.stringify({
      request: {
        tools: [],
        contents: [{ role: 'user', parts: [{ text: savedGood.sentinel }] }],
      },
    });
    const zeroRes = agyWireFilter.rewriteAgyRequestPayload(zeroToolBody, {
      loadCtx: id => agyWireFilter.loadHydrationPayload(savedGood.ctxDir, id),
    });
    assert.equal(zeroRes.changed, false);

    // 2. Real Python addon execution parity check
    const runsDir = path.join(tmpDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_test1.json'), JSON.stringify({
      chatteringNote: 'Chattering note',
      modeText: '',
      stripSubagents: true,
      convId: 'conv_alpha',
      ctxDir: savedGood.ctxDir,
      allowedCtxIds: [savedGood.ctxId],
    }));
    const addonSrc = agyWireFilter.buildMitmAddonPython(runsDir, { eventPort: 0, eventToken: '' });
    const addonPath = path.join(tmpDir, 'addon.py');
    fs.writeFileSync(addonPath, addonSrc);
    const reqPath = path.join(tmpDir, 'req.json');
    fs.writeFileSync(reqPath, requestBody);

    const pyScript = `
import base64, json, sys, types
sys.path.insert(0, ${JSON.stringify(tmpDir)})
m = types.ModuleType('mitmproxy')
m.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules['mitmproxy'] = m
sys.modules['mitmproxy.http'] = m.http
import addon
class Req:
    def __init__(self, body):
        self.method = 'POST'
        self.pretty_host = 'daily-cloudcode-pa.googleapis.com'
        self.path = '/v1internal:streamGenerateContent'
        self.headers = {
            'Proxy-Authorization': 'Basic ' + base64.b64encode(b'run_test1:').decode(),
            'content-type': 'application/json',
        }
        self.content = body.encode('utf-8')
    def get_text(self, strict=False):
        return self.content.decode('utf-8')
    def set_text(self, t):
        self.content = t.encode('utf-8')
class Flow:
    def __init__(self, body):
        self.request = Req(body)
        self.client_conn = None
        self.metadata = {}
f = Flow(open(${JSON.stringify(reqPath)}, 'r', encoding='utf-8').read())
addon.ChatteringAgyFilter().request(f)
sys.stdout.write(f.request.get_text())
`;
    const pyOut = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    const pyParsed = JSON.parse(pyOut);
    assert.deepEqual(pyParsed.request.contents, jsParsed.request.contents, 'Python addon and JS hydrateAgyContents produce identical contents[]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy adapter: core tool mapping, Gemini contents alternation, >160KB raw user spillover, and 192KB link-mode fallback', () => {
  // 1. Tool mapping
  const shell = agy.mapToolBlockToAgyCall({ name: 'bash', args: { command: 'git status' }, output: 'clean', detailed: true });
  assert.equal(shell.name, 'run_command');
  assert.equal(shell.args.CommandLine, 'git status');

  const read = agy.mapToolBlockToAgyCall({ name: 'read', args: { file_path: '/tmp/a.js', offset: 10, limit: 20 }, output: 'code' });
  assert.equal(read.name, 'read_file');
  assert.equal(read.args.Path, '/tmp/a.js');
  assert.equal(read.args.StartLine, 10);
  assert.equal(read.args.EndLine, 29);

  const edit = agy.mapToolBlockToAgyCall({ name: 'edit_file', args: { path: '/tmp/a.js', old_string: 'a', new_string: 'b' }, output: 'ok' });
  assert.equal(edit.name, 'edit_file');
  assert.equal(edit.args.Target, 'a');
  assert.equal(edit.args.Replacement, 'b');

  const mcp = agy.mapToolBlockToAgyCall({ name: 'mcp__chattering__records_search', args: { query: 'auth' }, output: 'hits' });
  assert.equal(mcp.name, 'call_mcp_tool');
  assert.equal(mcp.args.ServerName, 'chattering');
  assert.equal(mcp.args.ToolName, 'records_search');

  assert.equal(agy.mapToolBlockToAgyCall({ name: 'WebSearch', args: { query: 'news' } }), null, 'unmappable tool stays in prose');
  assert.equal(agy.mapToolBlockToAgyCall({ name: 'apply_patch', args: { patch: '...' } }), null, 'apply_patch stays in prose');

  // 2. mapHandoffTurnsToAgyContents
  const contents = agy.mapHandoffTurnsToAgyContents([
    { role: 'user', text: 'Check repo', images: [{ mimeType: 'image/png', data: TINY_PNG_B64 }] },
    {
      role: 'assistant',
      who: 'Claude Opus via claude',
      text: '[Answer by Claude Opus via claude]\nAll clean.',
      answerText: 'All clean.',
      toolBlocks: [
        { name: 'bash', args: { command: 'git status' }, output: 'nothing to commit', detailed: true },
        { name: 'WebSearch', args: { query: 'docs' }, output: 'found', detailed: true },
      ],
    },
  ]);
  assert.equal(contents.length, 4);
  assert.equal(contents[0].role, 'user');
  assert.equal(contents[0].parts[1].inlineData.data, TINY_PNG_B64);
  assert.equal(contents[1].role, 'model');
  assert.equal(contents[1].parts[0].functionCall.name, 'run_command');
  assert.equal(contents[1].parts[0].thoughtSignature, 'skip_thought_signature_validator');
  assert.equal(contents[2].role, 'user');
  assert.equal(contents[2].parts[0].functionResponse.name, 'run_command');
  assert.equal(contents[3].role, 'model');
  assert.ok(contents[3].parts[0].text.includes('WebSearch'), 'unmapped tool remains documented in prose');
  assert.ok(contents[3].parts[0].text.includes('All clean.'));

  // 3. extractAgyTurnContext spills >160KB rawUserText into contextParts
  const hugeRaw = 'PASTED_LOG\n' + 'Z'.repeat(170000) + '\nLOG_END';
  const spilled = agy.extractAgyTurnContext({ rawUserText: hugeRaw, userParts: [] });
  assert.equal(spilled.hasHydratableContext, true);
  assert.equal(spilled.userText, '');
  assert.equal(spilled.contextParts.length, 1);
  assert.equal(spilled.contextParts[0].kind, 'user-input');
  assert.ok(spilled.contextParts[0].text.includes('LOG_END'));

  // 4. buildFallbackAgyPrompt demotes oversized @ files to mode="link" while preserving user question
  const bigFile = 'L'.repeat(210000);
  const fallback = agy.buildFallbackAgyPrompt({
    rawUserText: 'FINAL_USER_QUESTION_MUST_SURVIVE',
    userParts: [
      { kind: 'file', path: 'src/huge.js', absPath: '/repo/src/huge.js', text: bigFile },
      { kind: 'file', path: 'src/small.js', absPath: '/repo/src/small.js', text: 'const small = 1;' },
    ],
  });
  assert.ok(utf8ByteLength(fallback) <= HARNESS_MAX_PROMPT_BYTES.agy, 'fallback stays under 186KB cap');
  assert.ok(fallback.includes('mode="link"'), 'huge file demoted to link-mode');
  assert.ok(fallback.includes('/repo/src/huge.js'), 'keeps path for read_file');
  assert.ok(fallback.includes('const small = 1;'), 'small file stays inlined');
  assert.ok(fallback.includes('FINAL_USER_QUESTION_MUST_SURVIVE'), 'user question at tail preserved intact');
});

test('Coordinator: wireHydration bypasses 186KB cap, post-compaction carry-over triggers once, and mergeAnswers carries history', async () => {
  const nb = new MasterNotebook(':memory:');
  const dispatchedSpecs = [];
  let runSeq = 0;

  const hands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'agy',
            name: 'Antigravity',
            maker: 'Google',
            available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', contextWindow: 512000 }],
            capabilities: {
              nativeContinue: { state: 'supported' },
              images: { state: 'supported', mode: 'agy-wire-inline-data' },
              wireHydration: { state: 'supported', mode: 'mitmproxy-contents' },
            },
          }),
          makeAdapterDescriptor({
            id: 'claude',
            name: 'Claude Code',
            maker: 'Anthropic',
            available: true,
            models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200000 }],
            capabilities: {
              nativeContinue: { state: 'supported' },
              images: { state: 'supported' },
            },
          }),
        ];
      }
      return null;
    },
    async startRun(spec, handlers) {
      dispatchedSpecs.push(spec);
      const seq = ++runSeq;
      const sid = spec.nativeSessionId || `sess_${spec.agentId}_${seq}`;
      setTimeout(() => {
        handlers.onEvent({ kind: 'native_session', sessionId: sid });
        // Simulate a native compaction during Turn 1
        if (seq === 1) {
          handlers.onEvent({ kind: 'compaction', summary: 'Compacted earlier steps', beforeTokens: 120000, afterTokens: 20000 });
        }
        handlers.onEvent({ kind: 'text_delta', delta: `Reply ${seq}` });
        handlers.onDone({
          status: 'completed',
          nativeSessionId: sid,
          text: `Reply ${seq}`,
          usage: seq === 1 ? { inputTokens: 20000, outputTokens: 100, contextTokens: 20000, compacted: true } : null,
        });
      }, 5);
      return { started: true };
    },
  };

  const coord = new AgentCoordinator({ notebook: nb, hands });
  await coord.discover();
  const conv = nb.createConversation({ title: 'WireHydration + Compaction + Merge', cwd: '/tmp' });

  // 1. Send >230KB <project_memory> + @ file to wireHydration-capable agy: NOT clamped to 186KB!
  const bigMem = '# Project overview\n' + 'M'.repeat(160000) + '\nMEM_TAIL';
  const bigFile = 'F'.repeat(100000) + '\nFILE_TAIL';
  const t1 = await coord.sendMessage(conv.id, {
    text: 'Turn 1 question with huge context',
    parts: [
      { kind: 'project-memory', label: 'BigProj', text: bigMem },
      { kind: 'file', path: 'big.js', text: bigFile },
    ],
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await wait(40);
  assert.equal(dispatchedSpecs.length, 1);
  assert.ok(utf8ByteLength(dispatchedSpecs[0].promptText) > 250000, 'wireHydration agy keeps >250KB context unclamped');
  assert.equal(dispatchedSpecs[0].rawUserText, 'Turn 1 question with huge context');
  assert.equal(dispatchedSpecs[0].userParts.length, 2);
  assert.ok(dispatchedSpecs[0].userParts[0].text.includes('MEM_TAIL'));
  assert.ok(dispatchedSpecs[0].userParts[1].text.includes('FILE_TAIL'));

  // 2. Turn 2 warm native continuation after Turn 1's native compaction: auto-carries <project_memory> & earlier user messages ONCE!
  const t2 = await coord.sendMessage(conv.id, {
    text: 'Turn 2 follow-up after compaction',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await wait(40);
  assert.equal(dispatchedSpecs.length, 2);
  assert.equal(dispatchedSpecs[1].nativeSessionId, 'sess_agy_1', 'warm native continuation');
  assert.ok(dispatchedSpecs[1].promptText.includes('<project_memory'), 're-carried project memory after compaction');
  assert.ok(dispatchedSpecs[1].promptText.includes('<earlier_user_messages'), 're-carried earlier user messages after compaction');
  assert.ok(dispatchedSpecs[1].userParts.some(p => p.kind === 'project-memory'));
  assert.ok(dispatchedSpecs[1].userParts.some(p => p.kind === 'earlier-user-messages'));
  const t2Node = nb.getNode(t2.assistantNodes[0].id);
  assert.equal(t2Node.handoffReceipt.compactionCarryOver, true);

  // 3. Turn 3 warm native continuation: NO duplicate carry-over!
  const t3 = await coord.sendMessage(conv.id, {
    text: 'Turn 3 normal follow-up',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await wait(40);
  assert.equal(dispatchedSpecs.length, 3);
  assert.ok(!dispatchedSpecs[2].promptText.includes('<earlier_user_messages'), 'does not repeat carry-over on Turn 3');
  assert.equal(nb.getNode(t3.assistantNodes[0].id).handoffReceipt, null);

  // 4. Turn 4 fan-out (agy + claude) followed by mergeAnswers: merger receives prior history (handoffTurns) & attached file!
  const fan = await coord.sendMessage(conv.id, {
    text: 'Compare two designs',
    parts: [{ kind: 'file', path: 'spec.md', text: 'SPEC_CONTENT' }],
    targets: [
      { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
      { agentId: 'claude', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' },
    ],
  });
  await wait(40);
  const merged = await coord.mergeAnswers(conv.id, fan.userNode.id, {
    target: { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
  });
  await wait(40);
  const mergeSpec = dispatchedSpecs[dispatchedSpecs.length - 1];
  assert.ok(Array.isArray(mergeSpec.handoffTurns) && mergeSpec.handoffTurns.length >= 4, 'mergeAnswers carries prior turns instead of amnesiac session');
  assert.ok(mergeSpec.promptText.includes('SPEC_CONTENT'), 'mergeAnswers preserves userNode attached files');
  assert.equal(nb.getNode(merged.mergeNode.id).kind, 'merge');
  assert.ok(nb.getNode(merged.mergeNode.id).handoffReceipt, 'mergeNode records honest handoffReceipt');

  nb.close();
});

test('Trace Studio: Antigravity Gemini REST view expands wire-hydrated sentinels into contents[] and sections, and flags pruned bundles', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-trace-hyd-'));
  try {
    const cacheRoot = path.join(tmpDir, 'cache');
    const saved = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_trace',
      prefixContents: [
        { role: 'user', parts: [{ text: 'Prior handoff question' }] },
        { role: 'model', parts: [{ text: 'Prior handoff answer' }] },
      ],
      contextParts: [
        { kind: 'project-memory', label: 'Chattering', text: '<project_memory label="Chattering">\nMEMORY_TRACE_TOKEN\n</project_memory>' },
        { kind: 'file', path: 'app.js', text: '<attached_file path="app.js">\nconsole.log("hello");\n</attached_file>' },
      ],
      inlineImages: [
        { mimeType: 'image/png', data: TINY_PNG_B64, label: 'ui.png' },
      ],
      manifest: '[Chattering context: 1 prior turn, project memory, 1 file, 1 image]',
    });

    const missingSentinel = agyWireFilter.formatContextSentinel('ctx_deadbeef12345678', '[expired]');
    const parsedAgy = {
      harness: 'agy',
      model: 'gemini-4-neon',
      concreteModel: 'gemini-4-neon-high',
      contextWindow: 512000,
      maxOutput: 65536,
      compactions: [],
      entries: [
        {
          kind: 'call',
          id: 'agy-s1',
          stepIdx: 1,
          ts: Date.now(),
          usage: { contextTokens: 4200, inputNew: 4200, cacheRead: 0, output: 120 },
        },
      ],
      fullGm: {
        hasFullPrompt: true,
        systemPrompt: 'System prompt',
        systemSections: [{ name: 'identity', text: 'System prompt', tokens: 20 }],
        tools: [{ name: 'read_file', description: 'Read file', parameters: {}, tokens: 50 }],
        tokenTree: { totalTokens: 120, categories: [{ name: 'Chat Messages', tokens: 50 }] },
        wireMessages: [
          {
            idx: 0,
            roleCode: 1,
            role: 'user',
            stepIdx: 0,
            tokens: 25,
            text: `<USER_REQUEST>\n${saved.sentinel}\n\n${missingSentinel}\n\nInspect app.js\n</USER_REQUEST>`,
          },
          {
            idx: 1,
            roleCode: 2,
            role: 'model',
            stepIdx: 1,
            tokens: 15,
            text: 'Looks good.',
          },
        ],
      },
    };

    const view = traceEngine.buildAgyCallView(parsedAgy, 0, 'gemini-rest', {
      env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
    });

    assert.equal(view.fidelity.badge, '◐ Verbatim + wire-hydrated');
    assert.ok(view.fidelity.explanation.includes('Expanded 1 Chattering wire-hydration context bundle'));
    assert.ok(view.fidelity.omissions.some(o => o.includes('ctx_deadbeef12345678')), 'flags pruned sentinel honestly');

    // Payload contents[] has 2 prefix turns + hydrated user turn (4 parts) + model reply = 4 entries
    assert.equal(view.payload.contents.length, 4);
    assert.equal(view.payload.contents[0].parts[0].text, 'Prior handoff question');
    assert.equal(view.payload.contents[1].parts[0].text, 'Prior handoff answer');
    assert.equal(view.payload.contents[2].parts.length, 4);
    assert.ok(view.payload.contents[2].parts[0].text.includes('MEMORY_TRACE_TOKEN'));
    assert.ok(view.payload.contents[2].parts[1].text.includes('console.log("hello")'));
    assert.equal(view.payload.contents[2].parts[2].inlineData.data, TINY_PNG_B64);
    assert.ok(view.payload.contents[2].parts[3].text.includes('Inspect app.js'));
    assert.ok(!view.payload.contents[2].parts[3].text.includes(saved.ctxId));

    // Native view preserves unhydrated DB view honestly
    const nativeView = traceEngine.buildAgyCallView(parsedAgy, 0, 'native', {
      env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
    });
    assert.equal(nativeView.payload.messages.length, 2);
    assert.ok(nativeView.payload.messages[0].text.includes(saved.ctxId));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Trace Studio: Antigravity verbatim wire capture records SHA-256 verified post-proxy payload, strips <subagents> + 3 tools, redacts secrets, and deduplicates blobs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-vtrace-'));
  try {
    const cacheRoot = path.join(tmpDir, 'cache');
    const runsDir = path.join(tmpDir, 'runs');
    const traceDir = agyWireFilter.wireTraceDirFor(cacheRoot);
    fs.mkdirSync(runsDir, { recursive: true });
    fs.mkdirSync(traceDir, { recursive: true });

    const saved = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_vtrace',
      contextParts: [{ kind: 'file', path: 'notes.md', text: '<attached_file path="notes.md">\nEXACT_WIRE_MARKER\n</attached_file>' }],
      manifest: '[Chattering context: 1 file]',
    });

    fs.writeFileSync(path.join(runsDir, 'run_vt1.json'), JSON.stringify({
      chatteringNote: 'Chattering delegation rule only.',
      modeText: 'Active mode: careful.',
      stripSubagents: true,
      convId: 'conv_vtrace',
      nativeSessionId: '11111111-2222-3333-4444-555555555555',
      ctxDir: saved.ctxDir,
      traceDir,
      allowedCtxIds: [saved.ctxId],
    }));

    const addonPath = path.join(tmpDir, 'addon.py');
    fs.writeFileSync(addonPath, agyWireFilter.buildMitmAddonPython(runsDir, 0, ''));

    const sessionId = '11111111-2222-3333-4444-555555555555';
    const makeReqBody = (stepIdx, contents) => JSON.stringify({
      project: 'aicode-consumers',
      requestId: `agent/${sessionId}/1798402366759/req-${stepIdx}/${stepIdx}`,
      model: 'gemini-4-neon-xhigh',
      userAgent: 'antigravity',
      requestType: 'agent',
      request: {
        systemInstruction: {
          parts: [{
            text: '<identity>You are Antigravity.</identity>\n<subagents>Use invoke_subagent here.</subagents>\n<guidelines>Be concise.</guidelines>',
          }],
        },
        tools: [
          { functionDeclarations: [{ name: 'read_file', description: 'Read a file', parameters: {} }] },
          { functionDeclarations: [{ name: 'invoke_subagent', description: 'Built-in subagent', parameters: {} }] },
          { functionDeclarations: [{ name: 'define_subagent', description: 'Built-in define', parameters: {} }] },
          { functionDeclarations: [{ name: 'manage_subagents', description: 'Built-in manage', parameters: {} }] },
          { functionDeclarations: [{ name: 'run_command', description: 'Run command', parameters: {} }] },
        ],
        contents,
        generationConfig: { maxOutputTokens: 65536, thinkingConfig: { includeThoughts: true, thinkingLevel: 100 } },
      },
    });

    const req1 = makeReqBody(1, [{ role: 'user', parts: [{ text: `<USER_REQUEST>\n${saved.sentinel}\n\nHello\n</USER_REQUEST>` }] }]);
    const req2 = makeReqBody(3, [
      { role: 'user', parts: [{ text: `<USER_REQUEST>\n${saved.sentinel}\n\nHello\n</USER_REQUEST>` }] },
      { role: 'model', parts: [{ thought: true, text: 'Let me check' }, { text: 'Hi!' }] },
      { role: 'user', parts: [{ text: '<USER_REQUEST>\nFollow-up\n</USER_REQUEST>' }] },
    ]);
    fs.writeFileSync(path.join(tmpDir, 'req1.json'), req1);
    fs.writeFileSync(path.join(tmpDir, 'req2.json'), req2);

    const pyScript = `
import base64, json, sys, types
sys.path.insert(0, ${JSON.stringify(tmpDir)})
m = types.ModuleType('mitmproxy')
m.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules['mitmproxy'] = m
sys.modules['mitmproxy.http'] = m.http
import addon

class Req:
    def __init__(self, body):
        self.method = 'POST'
        self.pretty_host = 'daily-cloudcode-pa.googleapis.com'
        self.path = '/v1internal:streamGenerateContent?alt=sse'
        self.pretty_url = 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse'
        self.headers = {
            'Proxy-Authorization': 'Basic ' + base64.b64encode(b'run_vt1:').decode(),
            'Authorization': 'Bearer super_secret_token_xyz',
            'content-type': 'application/json',
        }
        self.content = body.encode('utf-8')
    def get_text(self, strict=False):
        return self.content.decode('utf-8')
    def set_text(self, t):
        self.content = t.encode('utf-8')

class Resp:
    def __init__(self):
        self.status_code = 200
        self.headers = {'content-type': 'text/event-stream; charset=utf-8', 'set-cookie': 'secret_cookie=1'}
        self.stream = None

class Flow:
    def __init__(self, body):
        self.request = Req(body)
        self.response = Resp()
        self.client_conn = None
        self.metadata = {}

filt = addon.ChatteringAgyFilter()
for idx, fp in enumerate([${JSON.stringify(path.join(tmpDir, 'req1.json'))}, ${JSON.stringify(path.join(tmpDir, 'req2.json'))}], 1):
    f = Flow(open(fp, 'r', encoding='utf-8').read())
    filt.request(f)
    filt.responseheaders(f)
    sse = ('data: ' + json.dumps({
        'response': {
            'modelVersion': 'gemini-4-neon',
            'candidates': [{'finishReason': 'STOP', 'content': {'parts': [{'text': 'ok'}]}}],
            'usageMetadata': {
                'promptTokenCount': 5000 * idx,
                'cachedContentTokenCount': 4000 if idx == 2 else 0,
                'candidatesTokenCount': 120,
                'thoughtsTokenCount': 30,
            }
        }
    }) + '\\n\\n').encode('utf-8')
    assert callable(f.response.stream), 'expected SSE tap callable'
    f.response.stream(sse)
    f.response.stream(b'')
`;
    execFileSync('python3', ['-c', pyScript], { encoding: 'utf8' });

    const tracePath = agyWireFilter.wireTracePathFor(cacheRoot, sessionId);
    assert.ok(fs.existsSync(tracePath), 'wire-trace.jsonl written');
    const rawFile = fs.readFileSync(tracePath, 'utf8');
    assert.ok(!rawFile.includes('super_secret_token_xyz'), 'Bearer token redacted before writing to disk');
    assert.ok(!rawFile.includes('secret_cookie=1'), 'Set-Cookie redacted before writing to disk');
    const recs = rawFile.trim().split('\n').map(l => JSON.parse(l));
    // Shape written ONCE across 2 calls; Turn 1 user blob written ONCE across 2 calls!
    assert.equal(recs.filter(r => r.type === 'wire-shape').length, 1, 'wire-shape deduplicated across calls');
    assert.equal(recs.filter(r => r.type === 'wire-blob').length, 3, 'contents[0] deduplicated across Call 1 and Call 2');
    assert.equal(recs.filter(r => r.type === 'wire-call').length, 2);
    assert.equal(recs.filter(r => r.type === 'wire-response').length, 2);

    const env = { ...process.env, XDG_CACHE_HOME: cacheRoot };
    const tr = await traceEngine.inspectConversationTrace({
      harness: 'agy',
      nativeSessionId: sessionId,
      modelId: 'gemini-4-neon',
      modeKey: 'careful',
      modeInstructions: 'Active mode: careful.',
      env,
    });
    assert.equal(tr.calls.length, 2);
    assert.equal(tr.fidelity.level, 'verified_wire');
    assert.equal(tr.fidelity.badge, '✓ Verbatim wire capture');
    assert.equal(tr.fidelity.digestVerified, true);
    assert.equal(tr.fidelity.omissions.length, 0);
    // No fake synthetic chattering:mode section when verified_wire
    assert.ok(!tr.selectedCall.sections.some(s => s.id === 'chattering:mode'));

    const sysGroup = tr.selectedCall.sections.find(s => s.id === 'group:system');
    const sysLabels = sysGroup.children.map(c => c.label);
    assert.ok(sysLabels.includes('<identity>'));
    assert.ok(sysLabels.includes('<guidelines>'));
    assert.ok(sysLabels.includes('<chattering>'), 'injected <chattering> section visible verbatim');
    assert.ok(!sysLabels.includes('<subagents>'), 'stripped <subagents> section NOT shown in Trace Studio!');

    const toolGroup = tr.selectedCall.sections.find(s => s.id === 'group:tools');
    const toolNames = toolGroup.children.map(c => c.label);
    assert.deepEqual(toolNames, ['read_file', 'run_command'], 'only exact post-proxy tools shown');

    // Call 2 diff: contents[0] was cached from Call 1, contents[1] & contents[2] are addedInCall
    const msgGroup = tr.selectedCall.sections.find(s => s.kind === 'messages_group' || s.id === 'group:messages' || (s.children && s.children.some(c => c.id === 'msg:0')));
    assert.ok(msgGroup);
    assert.equal(tr.selectedCall.contextTokens, 10000);
    assert.equal(tr.selectedCall.breakdown.cacheRead, 4000);

    // Exact wire payload & unwrapped gemini-rest view
    const wireEnv = await traceEngine.inspectConversationTraceWire({
      harness: 'agy',
      nativeSessionId: sessionId,
      format: 'v1internal-wire',
      env,
    });
    assert.equal(wireEnv.fidelity.digestVerified, true);
    assert.equal(wireEnv.payload.project, 'aicode-consumers');
    assert.equal(wireEnv.payload.request.tools.length, 2, 'empty functionDeclarations wrappers removed cleanly');
    assert.ok(JSON.stringify(wireEnv.payload.request.contents[0]).includes('EXACT_WIRE_MARKER'));

    const wireRest = await traceEngine.inspectConversationTraceWire({
      harness: 'agy',
      nativeSessionId: sessionId,
      format: 'gemini-rest',
      env,
    });
    assert.equal(wireRest.payload.tools.length, 2);
    assert.ok(wireRest.payload.systemInstruction.parts[0].text.includes('<chattering>'));
    assert.ok(!wireRest.payload.systemInstruction.parts[0].text.includes('<subagents>'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-wire-filter Python addon: wire_request_start, zero toolConfig mutation, byte-for-byte SSE pass-through, keepalives, wire_tool_call & 512KB cap, and passive partialArgs reassembly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-wire-live-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_live1.json'), JSON.stringify({
      stripSubagents: false,
      chatteringNote: '',
      modeText: '',
    }));

    const pyScript = `
import base64, json, os, socket, sys, threading, time, types

# 1. Start a real loopback TCP NDJSON receiver on an ephemeral port
srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', 0))
port = srv.getsockname()[1]
srv.listen(8)
events = []
ev_lock = threading.Lock()
stop_flag = threading.Event()

def accept_loop():
    srv.settimeout(0.2)
    while not stop_flag.is_set():
        try:
            conn, _ = srv.accept()
        except socket.timeout:
            continue
        except OSError:
            break
        def reader(c):
            buf = b''
            try:
                c.settimeout(0.5)
                while not stop_flag.is_set():
                    try:
                        d = c.recv(65536)
                    except socket.timeout:
                        continue
                    if not d:
                        break
                    buf += d
                    while b'\\n' in buf:
                        line, buf = buf.split(b'\\n', 1)
                        if line.strip():
                            with ev_lock:
                                events.append(json.loads(line.decode('utf-8')))
            finally:
                try: c.close()
                except Exception: pass
        threading.Thread(target=reader, args=(conn,), daemon=True).start()

t_srv = threading.Thread(target=accept_loop, daemon=True)
t_srv.start()

# Write generated addon pointing at our live ephemeral port
addon_src = open(${JSON.stringify(path.join(tmpDir, 'addon_tmpl.py'))}, 'r', encoding='utf-8').read()
addon_src = addon_src.replace('999999', str(port))
addon_path = os.path.join(${JSON.stringify(tmpDir)}, 'addon_live.py')
open(addon_path, 'w', encoding='utf-8').write(addon_src)

sys.path.insert(0, ${JSON.stringify(tmpDir)})
m = types.ModuleType('mitmproxy')
m.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules['mitmproxy'] = m
sys.modules['mitmproxy.http'] = m.http
import addon_live as addon

# Controllable monotonic clock for deterministic throttle checks
clock = [100.0]
addon.time.monotonic = lambda: clock[0]

req_obj = {
    'model': 'gemini-4-neon',
    'request': {
        'systemInstruction': {'parts': [{'text': 'sys'}]},
        'tools': [{'functionDeclarations': [{'name': 'write_to_file'}, {'name': 'edit_file'}]}],
        'toolConfig': {'functionCallingConfig': {'mode': 'AUTO'}},
        'contents': [{'role': 'user', 'parts': [{'text': 'hi'}]}],
    },
}

class Req:
    def __init__(self, body):
        self.method = 'POST'
        self.pretty_host = 'daily-cloudcode-pa.googleapis.com'
        self.path = '/v1internal:streamGenerateContent?alt=sse'
        self.headers = {
            'Proxy-Authorization': 'Basic ' + base64.b64encode(b'run_live1:').decode(),
            'content-type': 'application/json',
        }
        self.content = body.encode('utf-8')
    def get_text(self, strict=False):
        return self.content.decode('utf-8')
    def set_text(self, t):
        self.content = t.encode('utf-8')

class Resp:
    def __init__(self):
        self.status_code = 200
        self.headers = {'content-type': 'text/event-stream; charset=utf-8'}
        self.stream = None

class Flow:
    def __init__(self, body):
        self.request = Req(body)
        self.response = Resp()
        self.client_conn = None
        self.metadata = {}

flt = addon.ChatteringAgyFilter()
flow = Flow(json.dumps(req_obj))
flt.request(flow)
post_req = json.loads(flow.request.get_text())

flt.responseheaders(flow)
assert callable(flow.response.stream), 'responseheaders must attach _SseThoughtTap'

# Stream raw SSE chunks and assert exact byte-for-byte identity
big_code = ('const x = 1;\\n' * 800) # ~10.4KB
huge_code = 'H' * 600000             # >512KB triggers _wireTruncated cap

sse_chunks = [
    b': ping-1\\n\\n',
    # Immediate second keepalive within 1s must be throttled
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': []}}]}}).encode('utf-8') + b'\\n\\n',
    # Advance clock by 1.2s before next keepalive -> should emit second sse_keepalive
    ('ADVANCE', 1.2),
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': []}}]}}).encode('utf-8') + b'\\n\\n',
    # Thought chunk
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'thought': True, 'text': 'Planning edit'}]}}]} }).encode('utf-8') + b'\\n\\n',
    # Standard complete functionCall (~10.4KB untruncated)
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'functionCall': {'id': 'fc_write_1', 'name': 'write_to_file', 'args': {'TargetFile': '/tmp/a.js', 'CodeContent': big_code}}}]}}]}}).encode('utf-8') + b'\\n\\n',
    # Huge >512KB functionCall -> safely capped with _wireTruncated: True
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'functionCall': {'id': 'fc_huge_1', 'name': 'write_to_file', 'args': {'TargetFile': '/tmp/huge.js', 'CodeContent': huge_code}}}]}}]}}).encode('utf-8') + b'\\n\\n',
    # Passive Gemini partialArgs RFC JSONPath reassembly across multiple frames
    ('ADVANCE', 0.1),
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'functionCall': {'id': 'fc_pa_1', 'name': 'multi_replace_file_content', 'willContinue': True, 'partialArgs': [{'jsonPath': '$.TargetFile', 'stringValue': '/tmp/b.js'}, {'jsonPath': '$.ReplacementChunks[0].TargetContent', 'stringValue': 'oldFn()'}]}}]}}]}}).encode('utf-8') + b'\\n\\n',
    ('ADVANCE', 0.1),
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'functionCall': {'id': 'fc_pa_1', 'willContinue': True, 'partialArgs': [{'jsonPath': '$.ReplacementChunks[0].ReplacementContent', 'stringValue': 'newFn("ok")'}]}}]}}]}}).encode('utf-8') + b'\\n\\n',
    ('ADVANCE', 0.1),
    b'data: ' + json.dumps({'response': {'candidates': [{'content': {'parts': [{'functionCall': {'id': 'fc_pa_1', 'willContinue': False, 'partialArgs': [{'jsonPath': '$.ReplacementChunks[0].ReplacementContent', 'stringValue': '; // done'}]}}]}}]}}).encode('utf-8') + b'\\n\\n',
    b'',
]

passthrough_ok = True
for item in sse_chunks:
    if isinstance(item, tuple) and item[0] == 'ADVANCE':
        clock[0] += item[1]
        continue
    out = flow.response.stream(item)
    if out != item:
        passthrough_ok = False

addon._GLOBAL_EVENT_SENDER.close()
time.sleep(0.15)
stop_flag.set()
srv.close()

sys.stdout.write(json.dumps({
    'passthrough_ok': passthrough_ok,
    'toolConfig': post_req['request']['toolConfig'],
    'events': events,
}))
`;

    // Generate addon template with placeholder port 999999 so Python substitutes its ephemeral port
    const addonTmpl = agyWireFilter.buildMitmAddonPython(runsDir, 999999, 'live_tok_1');
    fs.writeFileSync(path.join(tmpDir, 'addon_tmpl.py'), addonTmpl);

    const out = execFileSync('python3', ['-c', pyScript], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    const res = JSON.parse(out);

    assert.equal(res.passthrough_ok, true, 'SSE stream passed through every byte identically');
    assert.deepEqual(
      res.toolConfig,
      { functionCallingConfig: { mode: 'AUTO' } },
      'toolConfig must NOT be mutated with streamFunctionCallArguments'
    );

    const evs = res.events;
    assert.ok(evs.every(e => e.token === 'live_tok_1' && e.runId === 'run_live1'), 'all events carry auth token and runId');

    const reqStart = evs.find(e => e.type === 'wire_request_start');
    assert.ok(reqStart, 'emits wire_request_start');
    assert.equal(reqStart.model, 'gemini-4-neon');

    const sseStarts = evs.filter(e => e.type === 'sse_start');
    assert.equal(sseStarts.length, 1, 'emits exactly one sse_start on HTTP 200 headers');

    const keepalives = evs.filter(e => e.type === 'sse_keepalive');
    assert.equal(keepalives.length, 2, 'emits keepalives on both :comment and empty data frames with 1s throttling');

    const thoughts = evs.filter(e => e.type === 'thought');
    assert.equal(thoughts.length, 1);
    assert.equal(thoughts[0].text, 'Planning edit');

    const wireTools = evs.filter(e => e.type === 'wire_tool_call');
    assert.equal(wireTools.length, 3, 'emits wire_tool_call for normal, huge-capped, and completed partialArgs calls');

    const normalWrite = wireTools.find(e => e.callId === 'fc_write_1');
    assert.ok(normalWrite);
    assert.equal(normalWrite.args.TargetFile, '/tmp/a.js');
    assert.equal(normalWrite.args.CodeContent.length, 13 * 800, '10.4KB write_to_file content arrives untruncated');
    assert.ok(!normalWrite.args._wireTruncated);

    const hugeWrite = wireTools.find(e => e.callId === 'fc_huge_1');
    assert.ok(hugeWrite);
    assert.equal(hugeWrite.args._wireTruncated, true, 'huge >512KB payload sets _wireTruncated flag');
    assert.equal(hugeWrite.args.TargetFile, '/tmp/huge.js');
    assert.ok(hugeWrite.args.CodeContent.length <= 65536, 'huge string field safely capped');

    const partialDeltas = evs.filter(e => e.type === 'tool_args_delta' && e.callId === 'fc_pa_1');
    assert.equal(partialDeltas.length, 2, 'passive partialArgs emits live tool_args_delta frames');
    assert.equal(partialDeltas[0].phase, 'args');
    assert.ok(partialDeltas[1].rawArgs.includes('newFn(\\"ok\\")'));

    const partialFinal = wireTools.find(e => e.callId === 'fc_pa_1');
    assert.ok(partialFinal, 'partialArgs flushes final wire_tool_call when willContinue becomes false');
    assert.deepEqual(partialFinal.args, {
      TargetFile: '/tmp/b.js',
      ReplacementChunks: [
        { TargetContent: 'oldFn()', ReplacementContent: 'newFn("ok"); // done' },
      ],
    });

    assert.ok(evs.some(e => e.type === 'sse_end'), 'emits sse_end on EOF');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy createAgyStreamMerger: activity hints, passive partialArgs, FIFO wire_tool_call correlation, and orphan cleanup on result', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(ev => events.push(ev));

  // 1. Wire lifecycle hints
  merger.feedWireEvent({ type: 'wire_request_start', model: 'gemini-4-neon' });
  merger.feedWireEvent({ type: 'sse_start' });
  merger.feedWireEvent({ type: 'sse_keepalive' });
  const hints = events.filter(e => e.kind === 'activity_hint');
  assert.equal(hints.length, 3);
  assert.deepEqual(hints.map(h => h.phase), ['request', 'buffering', 'buffering']);
  assert.equal(hints[2].keepalive, true);

  // 2. Passive partialArgs -> wire_tool_call (with diff) -> step_update FIFO correlation
  merger.feedWireEvent({
    type: 'tool_args_delta',
    callId: 'wire_edit_1',
    name: 'edit_file',
    rawArgs: '{"Path":"/repo/app.js","Target":"const a = 1;","Replacement":"const a = ',
    phase: 'args',
  });
  merger.feedWireEvent({
    type: 'wire_tool_call',
    callId: 'wire_edit_1',
    name: 'edit_file',
    args: { Path: '/repo/app.js', Target: 'const a = 1;', Replacement: 'const a = 2;' },
  });
  const readyDelta = events.find(e => e.kind === 'tool_args_delta' && e.phase === 'ready' && e.callId === 'wire_edit_1');
  assert.ok(readyDelta, 'wire_tool_call emits phase=ready tool_args_delta immediately');
  assert.ok(readyDelta.diff && readyDelta.diff.includes('-const a = 1;') && readyDelta.diff.includes('+const a = 2;'), 'precomputes inline diff from wire args');
  assert.deepEqual(readyDelta.diffStats, { add: 1, del: 1 });

  // Matching step_update arrives with a truncated summary — must correlate to wire_edit_1 and keep full args + diff!
  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_index: 3,
    step_type: 'TOOL_CALL',
    tool_name: 'edit_file',
    summary: '/repo/app.js',
    status: 'RUNNING',
  }));
  const editStart = events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s3');
  assert.ok(editStart, 'step_update emits tool_start with agy_s3');
  assert.equal(editStart.tempCallId, 'wire_edit_1', 'correlates wire_edit_1 -> agy_s3 so coordinator upgrades in place');
  assert.equal(editStart.args.Path, '/repo/app.js', 'preserves file metadata path in compact args');
  assert.equal(editStart.args.Replacement, undefined, 'compacts large file-write body out of args (kept in diff instead)');
  assert.ok(editStart.diff && editStart.diff.includes('-const a = 1;') && editStart.diff.includes('+const a = 2;'), 'preserves precomputed diff');
  assert.deepEqual(editStart.diffStats, { add: 1, del: 1 }, 'preserves exact diffStats');

  // 3. Two parallel identical run_command wire calls match step_updates in strict FIFO order
  const longCmd1 = 'echo FIRST_CMD && ' + 'x'.repeat(300);
  const longCmd2 = 'echo SECOND_CMD && ' + 'y'.repeat(300);
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_sh_1', name: 'run_command', args: { CommandLine: longCmd1 } });
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_sh_2', name: 'run_command', args: { CommandLine: longCmd2 } });
  // Plus a third unmatched orphan wire tool call (e.g. denied/aborted before step_update)
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_orphan_3', name: 'run_command', args: { CommandLine: 'echo NEVER_RAN' } });

  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_index: 4,
    step_type: 'RUN_COMMAND',
    tool_name: 'run_command',
    summary: 'echo FIRST_CMD && xxx...',
    status: 'RUNNING',
  }));
  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_index: 5,
    step_type: 'RUN_COMMAND',
    tool_name: 'run_command',
    summary: 'echo SECOND_CMD && yyy...',
    status: 'RUNNING',
  }));

  const sh1 = events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s4');
  const sh2 = events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s5');
  assert.equal(sh1.tempCallId, 'wire_sh_1', 'FIFO correlation #1');
  assert.equal(sh1.args.CommandLine, longCmd1, 'untruncated command #1 preserved');
  assert.equal(sh2.tempCallId, 'wire_sh_2', 'FIFO correlation #2');
  assert.equal(sh2.args.CommandLine, longCmd2, 'untruncated command #2 preserved');

  // 4. Turn ends -> unmatched wire_orphan_3 closes cleanly with tool_end
  merger.feedStreamLine(JSON.stringify({ event: 'result', conversation_id: 'agy-conv-1' }));
  const orphanEnd = events.find(e => e.kind === 'tool_end' && e.callId === 'wire_orphan_3');
  assert.ok(orphanEnd, 'unmatched orphan wire tool closes cleanly on result');
});

test('agy-wire-filter + Trace Studio: compaction checkpoints deduplicate stacked project_memory, skip pre-compaction prefixContents, preserve prompt cache, and match Python 1-for-1', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-comp-dedup-'));
  try {
    const cacheRoot = path.join(tmpDir, 'cache');
    const TINY_JPG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');

    const memV1 = '<project_memory label="Project Memory · demo">\nVERSION_1\n</project_memory>';
    const memV2 = '<project_memory label="Project Memory · demo">\nVERSION_2_FRESH\n</project_memory>';
    const memV3 = '<project_memory label="Project Memory · demo">\nVERSION_3_UPDATED\n</project_memory>';
    const earlier8 = '<earlier_user_messages count="8">\n1. first\n</earlier_user_messages>';
    const earlier17 = '<earlier_user_messages count="17">\n1. first\n17. seventeenth\n</earlier_user_messages>';
    const earlier18 = '<earlier_user_messages count="18">\n1. first\n18. eighteenth\n</earlier_user_messages>';

    // Turn 0 had a cross-harness handoff (`prefixContents`) + project_memory v1
    const c1 = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      prefixContents: [
        { role: 'user', parts: [{ text: 'PRE_COMPACTION_HANDOFF_MUST_NOT_RETURN' }] },
        { role: 'model', parts: [{ text: 'Pre-compaction reply' }] },
      ],
      contextParts: [{ kind: 'project-memory', label: 'Project Memory · demo', text: memV1 }],
      manifest: '[Chattering context: 1 prior turn, project memory]',
    });
    // Compaction #1 carry-over: v1 + earlier 8
    const c2 = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      contextParts: [
        { kind: 'project-memory', label: 'Project Memory · demo', text: memV1 },
        { kind: 'earlier-user-messages', label: 'Earlier User Messages', text: earlier8 },
      ],
      manifest: '[Chattering context: project memory, 1 context block]',
    });
    // Compaction #2 carry-over: v2 + earlier 17 + user JPEG
    const c3 = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      contextParts: [
        { kind: 'project-memory', label: 'Project Memory · demo', text: memV2 },
        { kind: 'earlier-user-messages', label: 'Earlier User Messages', text: earlier17 },
      ],
      inlineImages: [{ mimeType: 'image/jpeg', data: TINY_JPG_B64, label: 'photo.jpg' }],
      manifest: '[Chattering context: project memory, 1 context block, 1 image]',
    });
    // Compaction #3 carry-over: identical v2 + earlier 18 + duplicate same JPEG
    const c4 = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      contextParts: [
        { kind: 'project-memory', label: 'Project Memory · demo', text: memV2 },
        { kind: 'earlier-user-messages', label: 'Earlier User Messages', text: earlier18 },
      ],
      inlineImages: [{ mimeType: 'image/jpeg', data: TINY_JPG_B64, label: 'photo.jpg' }],
      manifest: '[Chattering context: project memory, 1 context block]',
    });
    // Next turn after Compaction #4 carrying identical v2 (should stay in contents[0] for prompt cache!)
    const c5Same = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      contextParts: [
        { kind: 'project-memory', label: 'Project Memory · demo', text: memV2 },
        { kind: 'earlier-user-messages', label: 'Earlier User Messages', text: earlier18 },
      ],
      manifest: '[Chattering context: project memory, 1 context block]',
    });
    // Next turn carrying UPDATED v3 (should drop stale v2 from contents[0] and place v3 in follow-up)
    const c6Updated = agyWireFilter.saveHydrationPayload({
      cacheRoot,
      convId: 'conv_snowball',
      contextParts: [{ kind: 'project-memory', label: 'Project Memory · demo', text: memV3 }],
      manifest: '[Chattering context: project memory]',
    });

    const summaryTextWithUserReqs = [
      '<CONTEXT_SUMMARY>',
      'The following is a summary of the conversation history that has been truncated to fit within the context window:',
      '',
      '# User Requests',
      `1. ${c1.sentinel}\nDo you know what granola is?`,
      `9. ${c2.sentinel}\nContinue`,
      `18. ${c3.sentinel}\nCheck this photo`,
      `19. ${c4.sentinel}\nTake a screenshot`,
      '</CONTEXT_SUMMARY>',
    ].join('\n');

    const runPy = (bodyStr) => {
      const runsDir = path.join(tmpDir, 'runs');
      fs.mkdirSync(runsDir, { recursive: true });
      fs.writeFileSync(path.join(runsDir, 'run_cmp.json'), JSON.stringify({
        chatteringNote: '',
        modeText: '',
        stripSubagents: true,
        convId: 'conv_snowball',
        ctxDir: c1.ctxDir,
        allowedCtxIds: [],
      }));
      const addonPath = path.join(tmpDir, 'addon.py');
      fs.writeFileSync(addonPath, agyWireFilter.buildMitmAddonPython(runsDir, 0, ''));
      const reqPath = path.join(tmpDir, 'req_cmp.json');
      fs.writeFileSync(reqPath, bodyStr);
      const pyScript = `
import base64, json, sys, types
sys.path.insert(0, ${JSON.stringify(tmpDir)})
m = types.ModuleType('mitmproxy'); m.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules['mitmproxy'] = m; sys.modules['mitmproxy.http'] = m.http
import importlib, addon
importlib.reload(addon)
class Req:
    def __init__(self, body):
        self.method = 'POST'; self.pretty_host = 'daily-cloudcode-pa.googleapis.com'; self.path = '/v1internal:streamGenerateContent'
        self.headers = {'Proxy-Authorization': 'Basic ' + base64.b64encode(b'run_cmp:').decode(), 'content-type': 'application/json'}
        self.content = body.encode('utf-8')
    def get_text(self, strict=False): return self.content.decode('utf-8')
    def set_text(self, t): self.content = t.encode('utf-8')
class Flow:
    def __init__(self, body): self.request = Req(body); self.client_conn = None; self.metadata = {}
fl = Flow(open(${JSON.stringify(reqPath)}, 'r', encoding='utf-8').read())
addon.ChatteringAgyFilter().request(fl)
sys.stdout.write(fl.request.get_text())
`;
      return JSON.parse(execFileSync('python3', ['-c', pyScript], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
    };

    const makeBody = (contents) => JSON.stringify({
      request: {
        tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
        systemInstruction: { parts: [{ text: 'Sys' }] },
        contents,
      },
    });
    const load = id => agyWireFilter.loadHydrationPayload(c1.ctxDir, id, { expectedConvId: 'conv_snowball' });

    // Case 1: Stacked checkpoint + follow-up with IDENTICAL project_memory v2 -> 1x v2 in contents[0], 0 in follow-up (cache-safe!)
    const bodySame = makeBody([
      { role: 'user', parts: [{ text: summaryTextWithUserReqs }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [{ text: `<USER_REQUEST>\n${c5Same.sentinel}\n\nNext question\n</USER_REQUEST>` }] },
    ]);
    const jsSame = JSON.parse(agyWireFilter.rewriteAgyRequestPayload(bodySame, { loadCtx: load }).body);
    const pySame = runPy(bodySame);
    assert.deepEqual(pySame.request.contents, jsSame.request.contents, 'JS and Python match 1-for-1 on stacked compaction + same-memory follow-up');

    const contentsSame = jsSame.request.contents;
    assert.equal(contentsSame.length, 3, 'prefixContents from pre-compaction c1 was NOT re-spliced into compaction summary');
    assert.ok(!JSON.stringify(contentsSame).includes('PRE_COMPACTION_HANDOFF_MUST_NOT_RETURN'));
    const allMemPartsSame = contentsSame.flatMap(c => c.parts).filter(p => p.text && p.text.includes('<project_memory'));
    assert.equal(allMemPartsSame.length, 1, 'exactly 1 <project_memory> across all 5 sentinels');
    assert.ok(allMemPartsSame[0].text.includes('VERSION_2_FRESH'), 'kept latest v2, dropped stale v1');
    assert.ok(contentsSame[0].parts.some(p => p.text && p.text.includes('VERSION_2_FRESH')), 'kept unchanged v2 at contents[0] to preserve prompt cache');
    assert.ok(!contentsSame[2].parts.some(p => p.text && p.text.includes('<project_memory')), 'skipped duplicate v2 on follow-up turn');
    assert.ok(!contentsSame[0].parts.some(p => p.text && p.text.includes('<earlier_user_messages')), 'omitted redundant earlier_user_messages inside <CONTEXT_SUMMARY> with # User Requests');
    assert.equal(contentsSame[0].parts.filter(p => p.inlineData).length, 1, 'deduplicated identical inline image inside checkpoint');
    assert.ok(contentsSame[2].parts.some(p => p.text && p.text.includes('count="18"')), 'follow-up turn still delivers earlier_user_messages without touching contents[0]');

    // Case 2: Follow-up with UPDATED project_memory v3 -> drops stale v2 from contents[0], keeps v3 once in follow-up
    const bodyUpdated = makeBody([
      { role: 'user', parts: [{ text: summaryTextWithUserReqs }] },
      { role: 'model', parts: [{ text: 'Ready.' }] },
      { role: 'user', parts: [{ text: `<USER_REQUEST>\n${c6Updated.sentinel}\n\nRefresh memory\n</USER_REQUEST>` }] },
    ]);
    const jsUpd = JSON.parse(agyWireFilter.rewriteAgyRequestPayload(bodyUpdated, { loadCtx: load }).body);
    const pyUpd = runPy(bodyUpdated);
    assert.deepEqual(pyUpd.request.contents, jsUpd.request.contents, 'JS and Python match 1-for-1 on updated project_memory follow-up');
    const allMemPartsUpd = jsUpd.request.contents.flatMap(c => c.parts).filter(p => p.text && p.text.includes('<project_memory'));
    assert.equal(allMemPartsUpd.length, 1);
    assert.ok(allMemPartsUpd[0].text.includes('VERSION_3_UPDATED'));
    assert.ok(!jsUpd.request.contents[0].parts.some(p => p.text && p.text.includes('<project_memory')), 'stale v2 dropped from contents[0]');
    assert.ok(jsUpd.request.contents[2].parts.some(p => p.text && p.text.includes('VERSION_3_UPDATED')), 'fresh v3 delivered on follow-up');

    // Case 3: Compaction summary WITHOUT `# User Requests` keeps single latest earlier_user_messages
    const summaryNoUserReqs = `<CONTEXT_SUMMARY>\nSummary only:\n${c2.sentinel}\n${c4.sentinel}\n</CONTEXT_SUMMARY>`;
    const bodyNoReqs = makeBody([{ role: 'user', parts: [{ text: summaryNoUserReqs }] }]);
    const jsNoReqs = JSON.parse(agyWireFilter.rewriteAgyRequestPayload(bodyNoReqs, { loadCtx: load }).body);
    const pyNoReqs = runPy(bodyNoReqs);
    assert.deepEqual(pyNoReqs.request.contents, jsNoReqs.request.contents, 'JS and Python match when # User Requests absent');
    const earlierParts = jsNoReqs.request.contents[0].parts.filter(p => p.text && p.text.includes('<earlier_user_messages'));
    assert.equal(earlierParts.length, 1, 'keeps single latest earlier_user_messages when # User Requests is absent');
    assert.ok(earlierParts[0].text.includes('count="18"'));

    // Case 4: Trace Studio fallback view matches the exact same compaction deduplication
    const parsedAgy = {
      harness: 'agy',
      model: 'gemini-4-neon',
      contextWindow: 512000,
      compactions: [],
      entries: [{ kind: 'call', id: 'agy-s890', stepIdx: 890, ts: Date.now(), usage: { contextTokens: 125000 } }],
      fullGm: {
        hasFullPrompt: true,
        systemPrompt: 'Sys',
        systemSections: [{ name: 'identity', text: 'Sys', tokens: 5 }],
        tools: [{ name: 'read_file', description: 'Read file', parameters: {}, tokens: 20 }],
        tokenTree: { totalTokens: 100, categories: [] },
        wireMessages: [
          { idx: 0, roleCode: 1, role: 'user', stepIdx: 889, tokens: 50, text: `# Resuming from a compaction\n\n# User Requests\n1. ${c1.sentinel}\n9. ${c2.sentinel}\n18. ${c3.sentinel}\n19. ${c4.sentinel}` },
          { idx: 1, roleCode: 2, role: 'model', stepIdx: 890, tokens: 10, text: 'Ready.' },
        ],
      },
    };
    const traceView = traceEngine.buildAgyCallView(parsedAgy, 0, 'gemini-rest', {
      env: { ...process.env, XDG_CACHE_HOME: cacheRoot },
    });
    assert.equal(traceView.payload.contents.length, 2, 'Trace Studio skips pre-compaction prefixContents inside checkpoint');
    const traceMem = traceView.payload.contents[0].parts.filter(p => p.text && p.text.includes('<project_memory'));
    assert.equal(traceMem.length, 1, 'Trace Studio deduplicates stacked project_memory to 1x');
    assert.ok(traceMem[0].text.includes('VERSION_2_FRESH'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-wire-filter: wire guard catches malformed PNG/base64 media, auto-fixes mismatched image extensions, preserves valid media, and matches Python 1-for-1', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-media-guard-'));
  try {
    const validPngBytes = Buffer.from(TINY_PNG_B64, 'base64');
    const warningPrefix = Buffer.from(
      '[Warning] Multiple displays were found, but no display id was specified! Defaulting to the first display found.\n' +
      'A display ID can be specified with the [-d display-id] option.\n',
      'utf8'
    );
    const corruptFoldPngB64 = Buffer.concat([warningPrefix, validPngBytes]).toString('base64');
    const validJpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64');
    const validSvgB64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', 'utf8').toString('base64');

    const bodyStr = JSON.stringify({
      request: {
        tools: [{ functionDeclarations: [{ name: 'read_file' }] }],
        systemInstruction: { parts: [{ text: 'Sys' }] },
        contents: [
          // Top-level user turn: invalid base64 + mislabeled JPEG-as-PNG + valid SVG
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: 'image/png', data: '!!!not-base64!!!' } },
              { inlineData: { mimeType: 'image/png', data: validJpegB64 } },
              { inlineData: { mimeType: 'image/svg+xml', data: validSvgB64 } },
              { text: '<USER_REQUEST>\nInspect screenshots\n</USER_REQUEST>' },
            ],
          },
          // Model functionResponse with ONLY the corrupt Fold screenshot (reproduces exact 400 crash)
          {
            role: 'model',
            parts: [{
              functionResponse: {
                name: 'read_file',
                response: { output: 'Showing binary file of type image/png' },
                parts: [{ inlineData: { mimeType: 'image/png', data: corruptFoldPngB64 } }],
              },
            }],
          },
          // Model functionResponse mixing a valid PNG + corrupt PNG
          {
            role: 'model',
            parts: [{
              functionResponse: {
                name: 'read_file',
                response: { output: 'Two images' },
                parts: [
                  { inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 } },
                  { inlineData: { mimeType: 'image/png', data: Buffer.from('<html>404 Not Found</html>').toString('base64') } },
                ],
              },
            }],
          },
        ],
      },
    });

    const jsRes = agyWireFilter.rewriteAgyRequestPayload(bodyStr, {});
    const jsParsed = JSON.parse(jsRes.body);
    assert.equal(jsRes.sanitizedMedia.length, 4);

    // 1. User parts: invalid base64 replaced with text note; mislabeled JPEG auto-fixed to image/jpeg; SVG untouched
    const uParts = jsParsed.request.contents[0].parts;
    assert.equal(uParts.length, 4);
    assert.ok(uParts[0].text && uParts[0].text.includes('Chattering wire guard') && uParts[0].text.includes('base64'));
    assert.equal(uParts[1].inlineData.mimeType, 'image/jpeg', 'auto-corrected mismatched image/png -> image/jpeg');
    assert.equal(uParts[1].inlineData.data, validJpegB64);
    assert.equal(uParts[2].inlineData.mimeType, 'image/svg+xml', 'SVG left untouched');

    // 2. Fold corrupt PNG functionResponse: parts removed entirely, clear diagnostic appended to response.output
    const frFold = jsParsed.request.contents[1].parts[0].functionResponse;
    assert.equal(frFold.parts, undefined, 'empty functionResponse.parts removed');
    assert.ok(frFold.response.output.includes('Showing binary file of type image/png'));
    assert.ok(frFold.response.output.includes('Chattering wire guard'));
    assert.ok(frFold.response.output.includes('[Warning] Multiple displays were found'));
    assert.ok(frFold.response.output.includes(`byte offset ${warningPrefix.length}`));

    // 3. Mixed functionResponse: keeps valid PNG, omits HTML-masquerading-as-PNG, appends diagnostic
    const frMix = jsParsed.request.contents[2].parts[0].functionResponse;
    assert.equal(frMix.parts.length, 1);
    assert.equal(frMix.parts[0].inlineData.data, TINY_PNG_B64);
    assert.ok(frMix.response.output.includes('404 Not Found'));

    // 4. Python mitmproxy addon produces 100% identical contents[]
    const runsDir = path.join(tmpDir, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'run_mg.json'), JSON.stringify({
      chatteringNote: '',
      modeText: '',
      stripSubagents: true,
      convId: '',
      ctxDir: '',
      allowedCtxIds: [],
    }));
    fs.writeFileSync(path.join(tmpDir, 'addon.py'), agyWireFilter.buildMitmAddonPython(runsDir, 0, ''));
    const reqPath = path.join(tmpDir, 'req_mg.json');
    fs.writeFileSync(reqPath, bodyStr);
    const pyOut = execFileSync('python3', ['-c', `
import base64, json, sys, types
sys.path.insert(0, ${JSON.stringify(tmpDir)})
m = types.ModuleType('mitmproxy'); m.http = types.SimpleNamespace(HTTPFlow=object)
sys.modules['mitmproxy'] = m; sys.modules['mitmproxy.http'] = m.http
import addon
class Req:
    def __init__(self, body):
        self.method = 'POST'; self.pretty_host = 'daily-cloudcode-pa.googleapis.com'; self.path = '/v1internal:streamGenerateContent'
        self.headers = {'Proxy-Authorization': 'Basic ' + base64.b64encode(b'run_mg:').decode(), 'content-type': 'application/json'}
        self.content = body.encode('utf-8')
    def get_text(self, strict=False): return self.content.decode('utf-8')
    def set_text(self, t): self.content = t.encode('utf-8')
class Flow:
    def __init__(self, body): self.request = Req(body); self.client_conn = None; self.metadata = {}
fl = Flow(open(${JSON.stringify(reqPath)}, 'r', encoding='utf-8').read())
addon.ChatteringAgyFilter().request(fl)
sys.stdout.write(fl.request.get_text())
`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    const pyParsed = JSON.parse(pyOut);
    assert.deepEqual(pyParsed.request.contents, jsParsed.request.contents, 'Python wire guard and JS sanitizeAgyContentsMedia produce identical contents[]');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('handoff: separates trimmed notes from omitted items in receipt summary and preserves camelCase errorText on failed turns', () => {
  const bigMem = '# Overview\n' + 'M'.repeat(40000);
  const nodes = [
    {
      id: 'u1',
      kind: 'user',
      text: 'Start project',
      parts: [{ kind: 'project-memory', label: 'Project Memory · chattering', text: bigMem }],
    },
    {
      id: 'a1',
      kind: 'assistant',
      agentId: 'agy',
      modelLabel: 'Gemini Neon',
      status: 'failed',
      text: '',
      errorText: 'INVALID_ARGUMENT (code 400): Unable to process input: media corrupted',
      blocks: [
        { kind: 'thinking', text: 'Private reasoning' },
        { kind: 'tool', callId: 'c1', name: 'read_file', args: { Path: 'bad.png' }, output: '' },
      ],
    },
  ];
  const h = buildHandoffContext(nodes, {
    targetAgentName: 'Antigravity',
    budgetChars: 30000,
    projectMemoryBudgetChars: 8000,
  });
  assert.ok(h.receipt.summary.includes('1 private reasoning block omitted; project memory trimmed to fit handoff budget'), `unexpected summary: ${h.receipt.summary}`);
  assert.ok(!h.receipt.summary.includes('trimmed to fit handoff budget omitted'), 'never appends "omitted" onto a trim note');
  const aTurn = h.turns.find(t => t.role === 'assistant');
  assert.ok(aTurn && aTurn.text.includes('(Failed: INVALID_ARGUMENT (code 400)'), 'failed turn carries camelCase errorText into fresh handoff');
});
