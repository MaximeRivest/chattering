'use strict';
// Antigravity SQLite `.db` diffs, StepChanges integration (both `.db` and Codex
// `response_item`), brain/<id>/ RequestFeedback artifacts, and invoke_subagent
// child trajectory extraction.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { parseAgyConversation, STATUS } = require('../harness/agy-transcript.js');
const { agyEditOps, agyToolList } = require('../harness/agy-diffs.js');
const { createStepChanges } = require('../step-changes.js');

function varint(n) { const out = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); }
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([varint(no * 8), varint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([varint(no * 8 + 2), varint(b.length), b]);
  }));
}
const ts = sec => pb([[1, sec]]);
const call = (id, name, args) => pb([[1, id], [2, name], [3, JSON.stringify(args)]]);
const userStep = (text, sec) => ({ type: 14, status: STATUS.DONE, payload: pb([[1, 14], [4, STATUS.DONE], [5, pb([[1, ts(sec)]])], [19, pb([[2, text]])]]) });
const modelStep = ({ status = STATUS.DONE, thinking = '', text = '', calls = [], sec }) => ({
  type: 15, status,
  payload: pb([[1, 15], [4, status], [5, pb([[1, ts(sec)]])], [20, pb([...(thinking ? [[3, thinking]] : []), ...(text ? [[1, text]] : []), ...calls.map(c => [7, c])])]]),
});
const toolStep = ({ status = STATUS.DONE, id, name, args, result = '', sec }) => ({
  type: 132, status,
  payload: pb([[1, 132], [4, status], [5, pb([[1, ts(sec)], [4, call(id, name, args)]])],
    [140, pb([...Object.entries(args).map(([k, v]) => [1, pb([[1, k], [2, typeof v === 'string' ? v : JSON.stringify(v)]])]), ...(result ? [[2, pb([[1, result]])]] : [])])]]),
});

function makeAgyDb(t, { id = '22222222-3333-4444-8555-666666666666', cwd, steps }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-diffs-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const convDir = path.join(root, 'conversations');
  const brainDir = path.join(root, 'brain', id);
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });
  const file = path.join(convDir, id + '.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob);');
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(id, pb([[1, ts(1795000000)], [7, pb([[1, 'file://' + cwd]])]]));
  const resolved = typeof steps === 'function' ? steps({ brainDir, convDir, root }) : steps;
  const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  resolved.forEach((s, i) => ins.run(i, s.type, s.status, s.payload));
  db.close();
  return { root, id, file, brainDir };
}

test('agyEditOps and agyToolList extract write_file, edit_file, multi_replace_file_content, and run_command outcomes', t => {
  const cwd = '/home/maxime/Projects/demo';
  const { file } = makeAgyDb(t, {
    cwd,
    steps: [
      userStep('Refactor demo', 1795000001),
      toolStep({
        id: 'c-write', name: 'write_file', sec: 1795000002,
        args: { Path: path.join(cwd, 'a.js'), Content: 'const x = 1;\n' },
        result: 'Created a.js',
      }),
      toolStep({
        id: 'c-edit', name: 'edit_file', sec: 1795000003,
        args: { Path: path.join(cwd, 'a.js'), Target: 'const x = 1;', Replacement: 'const x = 2;' },
        result: 'Made 1 replacement',
      }),
      toolStep({
        id: 'c-multi', name: 'multi_replace_file_content', sec: 1795000004,
        args: {
          TargetFile: path.join(cwd, 'b.js'),
          ReplacementChunks: [
            { TargetContent: 'foo()', ReplacementContent: 'bar()' },
            { TargetContent: 'baz()', ReplacementContent: 'qux()' },
          ],
        },
        result: 'Updated b.js',
      }),
      toolStep({
        id: 'c-fail', status: STATUS.ERROR, name: 'edit_file', sec: 1795000005,
        args: { Path: path.join(cwd, 'c.js'), Target: 'missing', Replacement: 'x' },
        result: 'Target not found',
      }),
      toolStep({
        id: 'c-cmd', name: 'run_command', sec: 1795000006,
        args: { CommandLine: 'cp a.js d.js', toolSummary: 'Copy file' },
        result: 'The command exited with code 0.',
      }),
    ],
  });

  const ops = agyEditOps(file, { cwd });
  assert.equal(ops.length, 6);
  assert.equal(ops[0].kind, 'write');
  assert.equal(ops[0].path, path.join(cwd, 'a.js'));
  assert.equal(ops[0].outcome, 'applied');
  assert.equal(ops[1].kind, 'edit');
  assert.equal(ops[1].oldText, 'const x = 1;');
  assert.equal(ops[1].newText, 'const x = 2;');
  assert.equal(ops[2].kind, 'multi-edit');
  assert.equal(ops[3].kind, 'multi-edit');
  assert.equal(ops[4].outcome, 'failed');
  assert.equal(ops[5].kind, 'shell');
  assert.equal(ops[5].command, 'cp a.js d.js');

  const { tools } = agyToolList(file);
  assert.equal(tools.length, 5);
  assert.equal(tools[0].id, 'c-write');
  assert.equal(tools[3].success, false);
  assert.equal(tools[4].name, 'bash');
});

test('StepChanges computes turn-level diffs for both Antigravity .db and Codex response_item sessions', async t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'step-changes-agy-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const target = path.join(work, 'mod.js');
  fs.writeFileSync(target, 'export const v = 42;\n');

  const { file: dbFile } = makeAgyDb(t, {
    cwd: work,
    steps: [
      userStep('Update v', 1795000010),
      toolStep({
        id: 'call-1', name: 'edit_file', sec: 1795000012,
        args: { Path: target, Target: 'export const v = 1;', Replacement: 'export const v = 42;' },
        result: 'Made 1 replacement',
      }),
      modelStep({ text: 'Updated v to 42.', sec: 1795000015 }),
    ],
  });

  const codexFile = path.join(work, 'codex.jsonl');
  fs.writeFileSync(codexFile, [
    JSON.stringify({ timestamp: '2026-11-21T20:00:01.000Z', type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'cx-call-1', name: 'apply_patch', input: '*** Begin Patch\n*** Update File: mod.js\n' } }),
    JSON.stringify({ timestamp: '2026-11-21T20:00:02.000Z', type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'cx-call-1', output: JSON.stringify({ output: 'Success.', metadata: { exit_code: 0 } }) } }),
  ].join('\n') + '\n');

  const sc = createStepChanges({
    store: () => ({
      boundariesByCalls: async () => [],
      snapshotHeads: async () => new Map(),
      diffTrees: async () => new Map(),
    }),
    readTools: f => agyToolList(f),
    session: key => ({ file: key === 'agy:demo' ? dbFile : codexFile, cwd: work, source: key.split(':')[0] }),
    recorded: async key => key === 'agy:demo' ? [{
      id: 'ev1', key, path: target, kind: 'edit',
      oldText: 'export const v = 1;', newText: 'export const v = 42;',
      ts: new Date(1795000012 * 1000).toISOString(), editIndex: 0, callId: 'call-1', outcome: 'applied',
    }] : [{
      id: 'ev2', key, path: target, kind: 'edit',
      oldText: 'export const v = 1;', newText: 'export const v = 42;',
      ts: '2026-11-21T20:00:02.000Z', editIndex: 0, callId: 'cx-call-1', outcome: 'applied',
    }],
  });

  const agyRes = await sc.changes('agy:demo', [['call-1']]);
  assert.equal(agyRes.groups[0].files.length, 1);
  assert.equal(agyRes.groups[0].files[0].path, target);
  assert.equal(agyRes.groups[0].files[0].how, 'recorded');

  const cxRes = await sc.changes('codex:demo', [['cx-call-1']]);
  assert.equal(cxRes.groups[0].files.length, 1);
  assert.equal(cxRes.groups[0].files[0].path, target);
});

test('parseAgyConversation surfaces brain/<id>/ RequestFeedback artifacts, invoke_subagent links, and unfinished flags', t => {
  const cwd = '/home/maxime/Projects/demo';
  const id = '33333333-4444-4555-8666-777777777777';
  const subId = '44444444-5555-4666-8777-888888888888';
  const { file } = makeAgyDb(t, {
    id,
    cwd,
    steps: ({ brainDir }) => [
      userStep('Plan & audit', 1795000001),
      toolStep({
        id: 'call-plan', name: 'write_file', sec: 1795000002,
        args: {
          Path: path.join(brainDir, 'plan.md'),
          Content: '# Plan\n',
          ArtifactMetadata: { Summary: 'Execution Plan', UserFacing: true, RequestFeedback: true },
        },
        result: 'Wrote plan.md',
      }),
      toolStep({
        id: 'call-sub', name: 'invoke_subagent', sec: 1795000003,
        args: { TypeName: 'research', Role: 'Auditor', Prompt: 'Check files' },
        result: JSON.stringify({ conversationId: subId }),
      }),
      modelStep({ status: STATUS.GENERATING, thinking: 'Still thinking live...', text: 'Drafting...', sec: 1795000004 }),
    ],
  });

  const parsed = parseAgyConversation(file);
  const planTool = parsed.messages.find(m => m.id === 'call-plan');
  assert.ok(planTool && planTool.artifact, 'brain plan is surfaced as an artifact');
  assert.equal(planTool.artifact.title, 'Execution Plan');
  assert.equal(planTool.artifact.requestFeedback, true);

  const subTool = parsed.messages.find(m => m.id === 'call-sub');
  assert.deepEqual(subTool.subagent, { id: subId, role: 'Auditor', type: 'research', prompt: 'Check files' });

  const liveMsgs = parsed.messages.filter(m => m.eid === 's3');
  assert.ok(liveMsgs.length >= 2 && liveMsgs.every(m => m.unfinished === true), 'unfinished steps are marked unfinished');
});
