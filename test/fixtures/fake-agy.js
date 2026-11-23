#!/usr/bin/env node
'use strict';
// Stand-in for Antigravity CLI (`agy` 1.3.4) for deterministic tests (no model calls).
// Supports:
//  - `agy --output-format json models` & `agy models`
//  - `agy -p /config --output-format json`
//  - `agy -p /usage --output-format json`
//  - `agy -p /skills --output-format json`
//  - `agy -p= --input-format stream-json --output-format stream-json [--conversation ID] [--model M] [--reasoning-effort E] [--mode MODE]`
//    Executes hooks in ~/.gemini/config/hooks.json (`PreInvocation`, `PostInvocation`, `Stop`),
//    writes a real SQLite trajectory `.db` in `~/.gemini/antigravity-cli/conversations/<id>.db`,
//    and streams NDJSON (`init`, incremental `message` deltas, `result`).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const args = process.argv.slice(2);
const home = process.env.HOME || os.homedir();

function flagVal(name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) return args[i + 1];
    if (args[i].startsWith(name + '=')) return args[i].slice(name.length + 1);
  }
  return null;
}

const outFmt = flagVal('--output-format');
const promptVal = flagVal('-p') ?? flagVal('--prompt');

const MODELS = [
  { id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
  { id: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro (Low)' },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
  { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
];

// If invoked interactively (no `-p` and no subcommand), delegate to fake-terminal-agent.js!
if (promptVal == null && !args.includes('models')) {
  process.env.FAKE_AGENT_STYLE = 'agy';
  process.env.FAKE_AGENT_HOOKS = '1';
  require('./fake-terminal-agent.js');
  return;
}

if (args.includes('models')) {
  if (outFmt === 'json') {
    process.stdout.write(JSON.stringify({
      schema_version: '1.0',
      status: 'ok',
      command: { name: 'models', data: { models: MODELS } },
    }) + '\n');
  } else {
    process.stdout.write('Available models:\n' + MODELS.map(m => `  ${m.id.padEnd(28)} ${m.label}`).join('\n') + '\n');
  }
  process.exit(0);
}

if (promptVal === '/config' && outFmt === 'json') {
  process.stdout.write(JSON.stringify({
    schema_version: '1.0',
    status: 'ok',
    command: {
      name: 'config',
      data: {
        config: {
          model: 'Gemini 3.1 Pro (High)',
          mode: 'agent',
          toolPermission: 'auto',
          trustedWorkspaces: [process.cwd()],
        },
      },
    },
  }) + '\n');
  process.exit(0);
}

if (promptVal === '/usage' && outFmt === 'json') {
  process.stdout.write(JSON.stringify({
    schema_version: '1.0',
    status: 'ok',
    command: {
      name: 'usage',
      data: {
        groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { window: '5h', remaining_fraction: 0.84, reset_time: '2026-11-22T04:00:00Z' },
            { window: 'weekly', remaining_fraction: 0.72, reset_time: '2026-11-28T00:00:00Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { window: '5h', remaining_fraction: 0.91, reset_time: '2026-11-22T04:00:00Z' },
            { window: 'weekly', remaining_fraction: 0.65, reset_time: '2026-11-28T00:00:00Z' },
          ],
        },
        ],
      },
    },
  }) + '\n');
  process.exit(0);
}

if (promptVal === '/skills' && outFmt === 'json') {
  process.stdout.write(JSON.stringify({
    schema_version: '1.0',
    status: 'ok',
    command: {
      name: 'skills',
      data: {
        skills: [
          { name: 'workshop', description: 'Design and verify physical CAD parts', scope: 'global' },
          { name: 'scholars-search', description: 'Search OpenAlex scientific literature', scope: 'global' },
        ],
      },
    },
  }) + '\n');
  process.exit(0);
}

// ---- Protobuf helpers matching agy 1.3.4 SQLite schema ----
function varint(n) {
  const out = [];
  let v = n;
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return Buffer.from(out);
}
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([varint(no * 8), varint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([varint(no * 8 + 2), varint(b.length), b]);
  }));
}
const tsMsg = sec => {
  const s = Math.floor(sec);
  const nanos = Math.round((sec - s) * 1e9);
  return pb([[1, s], ...(nanos > 0 ? [[2, nanos]] : [])]);
};
const callMsg = (id, name, obj) => pb([[1, id], [2, name], [3, JSON.stringify(obj)]]);

function metaBlob({ cwd, createdSec, parentId = null, nesting = 0, rootId = null }) {
  const ws = pb([[1, 'file://' + cwd], ...(parentId ? [] : [[4, 'main']])]);
  return pb([
    [1, ws],
    [2, tsMsg(createdSec)],
    ...(parentId ? [[5, parentId]] : []),
    ...(rootId ? [[6, rootId]] : []),
    ...(nesting ? [[17, nesting]] : []),
  ]);
}

function userStep(text, sec) {
  return { type: 14, status: 3, payload: pb([[1, 14], [4, 3], [5, pb([[1, tsMsg(sec)]])], [19, pb([[2, text]])]]) };
}
function sysStep(text, sec) {
  return { type: 101, status: 3, payload: pb([[1, 101], [4, 3], [5, pb([[1, tsMsg(sec)]])], [114, pb([[1, 'The following system message was injected by a PreInvocation hook:\n' + text]])]]) };
}
function modelStep({ status = 3, thinking = '', text = '', calls = [], sec, usage = null }) {
  return {
    type: 15,
    status,
    payload: pb([
      [1, 15],
      [4, status],
      [5, pb([
        [1, tsMsg(sec)],
        ...(usage ? [[9, pb([[2, usage.input], [3, usage.output], [5, usage.cacheRead]])]] : []),
      ])],
      [20, pb([
        ...(thinking ? [[3, thinking]] : []),
        ...(text ? [[1, text]] : []),
        ...calls.map(c => [7, c]),
      ])],
    ]),
  };
}
function toolStep({ status = 3, id, name, toolArgs, result = '', sec }) {
  return {
    type: 132,
    status,
    payload: pb([
      [1, 132],
      [4, status],
      [5, pb([[1, tsMsg(sec)], [4, callMsg(id, name, toolArgs)]])],
      [140, pb([
        ...Object.entries(toolArgs).map(([k, v]) => [1, pb([[1, k], [2, typeof v === 'string' ? v : JSON.stringify(v)]])]),
        ...(result ? [[2, pb([[1, result]])]] : []),
      ])],
    ]),
  };
}

function runHooks(eventName, payload) {
  const hooksFile = path.join(home, '.gemini', 'config', 'hooks.json');
  let groups;
  try { groups = JSON.parse(fs.readFileSync(hooksFile, 'utf8')) || {}; } catch { return []; }
  const input = JSON.stringify(payload);
  const messages = [];
  for (const group of Object.values(groups)) {
    for (const h of (group && group[eventName]) || []) {
      if (!h || !h.command) continue;
      let said = {};
      try {
        said = JSON.parse(execSync(h.command, { input, shell: '/bin/sh', encoding: 'utf8', timeout: (h.timeout || 5) * 1000 }) || '{}');
      } catch { continue; }
      for (const step of said.injectSteps || []) {
        const text = step && step.systemMessage && step.systemMessage.systemMessage;
        if (typeof text === 'string') messages.push(text);
      }
      if (typeof said.systemMessage === 'string') messages.push(said.systemMessage);
    }
  }
  return messages;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  let prompt = promptVal === '=' ? '' : (promptVal || '');
  if (flagVal('--input-format') === 'stream-json') {
    const raw = fs.readFileSync(0, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line);
        const msgContent = d.message && Array.isArray(d.message.content)
          ? d.message.content.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n')
          : (d.message && typeof d.message.content === 'string' ? d.message.content : null);
        const text = msgContent ?? (typeof d.message === 'string' ? d.message : null) ?? (typeof d.content === 'string' ? d.content : null) ?? (typeof d.prompt === 'string' ? d.prompt : null);
        if (typeof text === 'string') prompt = text;
      } catch {}
    }
  }

  const cwd = process.cwd();
  const model = flagVal('--model') || 'gemini-3.1-pro-high';
  const effort = flagVal('--effort') || flagVal('--reasoning-effort') || '';
  const mode = flagVal('--mode') || 'agent';
  const agyBase = path.join(home, '.gemini', 'antigravity-cli');
  const convDir = path.join(agyBase, 'conversations');
  const brainBase = path.join(agyBase, 'brain');
  fs.mkdirSync(convDir, { recursive: true });
  // Ensure oauth token marker exists so any readiness checks pass
  const tokFile = path.join(agyBase, 'antigravity-oauth-token');
  if (!fs.existsSync(tokFile)) fs.writeFileSync(tokFile, JSON.stringify({ email: 'test@example.com' }));

  const sessionId = flagVal('--conversation') || crypto.randomUUID();
  const dbPath = path.join(convDir, sessionId + '.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE IF NOT EXISTS trajectory_metadata_blob (id text, data blob);');

  const sec0 = Date.now() / 1000;
  const existingCount = Number((db.prepare('SELECT count(*) AS n FROM steps').get() || {}).n || 0);
  if (existingCount === 0) {
    db.prepare('INSERT OR REPLACE INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      metaBlob({ cwd, createdSec: sec0, rootId: sessionId })
    );
  }
  let nextIdx = existingCount;
  const putStep = (idx, step) => {
    db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(idx, step.type, step.status, step.payload);
  };

  const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n');
  emit({ event: 'init', conversation_id: sessionId, init: { model, cwd, permission_mode: mode } });

  // 1. User step
  const userIdx = nextIdx++;
  putStep(userIdx, userStep(prompt, sec0));
  emit({ event: 'step_update', step_update: { step_index: userIdx, conversation_id: sessionId, step_type: 'user_input', state: 'DONE' } });

  // 2. Run PreInvocation hooks (injects Chattering note + attached context + prompt mode + live model info)
  const sysMsgs = runHooks('PreInvocation', {
    conversationId: sessionId,
    workspacePaths: [cwd],
    modelName: model,
    invocationNum: 0,
    initialNumSteps: nextIdx,
  });
  for (const sm of sysMsgs) putStep(nextIdx++, sysStep(sm, sec0));

  // 3. Live thinking step (STATUS_GENERATING = 8) in SQLite WAL
  const thinkIdx = nextIdx++;
  const thought = `Reasoning carefully with ${model}${effort ? ' (' + effort + ')' : ''} in mode=${mode} about: ${prompt.slice(0, 60)}`;
  putStep(thinkIdx, modelStep({ status: 8, thinking: thought, sec: sec0 + 1 }));
  await sleep(160);

  if (prompt.includes('SLOW_TEST')) {
    let stopped = false;
    process.on('SIGINT', () => { stopped = true; });
    process.on('SIGTERM', () => { stopped = true; });
    for (let i = 0; i < 60 && !stopped; i++) await sleep(100);
    putStep(thinkIdx, modelStep({ status: 6, thinking: thought, text: 'Partial before stop.', sec: sec0 + 2 }));
    db.close();
    process.exit(0);
  }

  const calls = [];
  if (prompt.includes('EDIT_TEST')) {
    const targetFile = path.join(cwd, 'hello.txt');
    const oldText = fs.existsSync(targetFile) ? fs.readFileSync(targetFile, 'utf8') : 'hello world\n';
    const newText = oldText.replace('world', 'antigravity');
    fs.writeFileSync(targetFile, newText);
    const callArgs = { Path: targetFile, Target: oldText, Replacement: newText };
    calls.push(callMsg('call-edit-1', 'edit_file', callArgs));
    putStep(thinkIdx, modelStep({ status: 3, thinking: thought, calls, sec: sec0 + 1, usage: { input: 1200, output: 80, cacheRead: 400 } }));
    const tIdx = nextIdx++;
    putStep(tIdx, toolStep({ status: 2, id: 'call-edit-1', name: 'edit_file', toolArgs: callArgs, sec: sec0 + 2 }));
    await sleep(100);
    putStep(tIdx, toolStep({ status: 3, id: 'call-edit-1', name: 'edit_file', toolArgs: callArgs, result: 'Made 1 replacement in ' + targetFile, sec: sec0 + 2 }));
  }

  if (prompt.includes('PLAN_TEST')) {
    const planDir = path.join(brainBase, sessionId);
    fs.mkdirSync(planDir, { recursive: true });
    const planPath = path.join(planDir, 'implementation_plan.md');
    const planBody = '# Implementation Plan\n\n1. Unify dual-stream adapter\n2. Verify zero DOM wipes\n';
    fs.writeFileSync(planPath, planBody);
    const callArgs = {
      Path: planPath,
      Content: planBody,
      ArtifactMetadata: { Summary: 'Implementation Plan for Unified Harness', UserFacing: true, RequestFeedback: true },
    };
    calls.push(callMsg('call-plan-1', 'write_file', callArgs));
    putStep(thinkIdx, modelStep({ status: 3, thinking: thought, calls, sec: sec0 + 1, usage: { input: 1400, output: 110, cacheRead: 500 } }));
    const tIdx = nextIdx++;
    putStep(tIdx, toolStep({ status: 3, id: 'call-plan-1', name: 'write_file', toolArgs: callArgs, result: 'Wrote ' + planPath, sec: sec0 + 2 }));
  }

  if (prompt.includes('SUBAGENT_TEST')) {
    const subId = crypto.randomUUID();
    const subDbPath = path.join(convDir, subId + '.db');
    const subDb = new DatabaseSync(subDbPath);
    subDb.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob);');
    subDb.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      metaBlob({ cwd, createdSec: sec0 + 1, parentId: sessionId, nesting: 1, rootId: sessionId })
    );
    const subPut = (idx, st) => subDb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(idx, st.type, st.status, st.payload);
    subPut(0, userStep('Audit harness files', sec0 + 1));
    subPut(1, modelStep({ status: 3, thinking: 'Scanning files...', text: 'Subagent audit complete: 3 modules inspected.', sec: sec0 + 2, usage: { input: 500, output: 45, cacheRead: 0 } }));
    subDb.close();

    const callArgs = { TypeName: 'research', Role: 'Harness Auditor', Prompt: 'Audit harness files' };
    calls.push(callMsg('call-sub-1', 'invoke_subagent', callArgs));
    putStep(thinkIdx, modelStep({ status: 3, thinking: thought, calls, sec: sec0 + 1, usage: { input: 1500, output: 95, cacheRead: 600 } }));
    const tIdx = nextIdx++;
    putStep(tIdx, toolStep({
      status: 3,
      id: 'call-sub-1',
      name: 'invoke_subagent',
      toolArgs: callArgs,
      result: JSON.stringify({ conversationId: subId, status: 'completed', summary: 'Subagent audit complete.' }),
      sec: sec0 + 2,
    }));
  }

  const reply = `Answered by ${model}${effort ? ' [' + effort + ']' : ''} (mode=${mode}): ${prompt.replace(/\s+/g, ' ').slice(0, 120)}`;
  const mid = Math.ceil(reply.length / 2);
  const finalIdx = calls.length ? nextIdx++ : thinkIdx;
  emit({ event: 'step_update', step_update: { step_index: finalIdx, conversation_id: sessionId, step_type: 'agent_response', state: 'ACTIVE', text_delta: reply.slice(0, mid) } });
  await sleep(70);
  // Real `agy` stream-json appends a trailing newline on the DONE delta while
  // SQLite stores the response without it. Mirror that exact wire shape here.
  emit({ event: 'step_update', step_update: { step_index: finalIdx, conversation_id: sessionId, step_type: 'agent_response', state: 'DONE', text_delta: reply.slice(mid) + '\n', usage: { input_tokens: 2048, output_tokens: 128, cache_read_tokens: 4096 } } });

  putStep(finalIdx, modelStep({
    status: 3,
    thinking: calls.length ? '' : thought,
    text: reply,
    sec: sec0 + 3,
    usage: { input: 2048, output: 128, cacheRead: 4096 },
  }));

  runHooks('PostInvocation', { conversationId: sessionId, workspacePaths: [cwd], modelName: model, invocationNum: 0 });
  runHooks('Stop', { conversationId: sessionId, workspacePaths: [cwd], executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });

  emit({
    event: 'result',
    result: {
      conversation_id: sessionId,
      status: 'SUCCESS',
      response: reply,
      usage: {
        input_tokens: 2048,
        output_tokens: 128,
        cache_read_tokens: 4096,
      },
      denied_actions: [],
    },
  });

  db.close();
}

main().catch(e => {
  process.stderr.write((e && e.stack) || String(e));
  process.exit(1);
});
