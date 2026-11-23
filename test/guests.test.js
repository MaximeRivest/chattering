'use strict';
// Other agents as answerers (design/114): what Chattering knows of
// Antigravity's and Muse Code's headless modes, checked against lines the
// real programs wrote (test/fixtures/guests, recorded 2026-11-19 with agy
// 1.3.4 and Muse Code 1.4.6 inside the "look only" wall: read a file, run
// a command, fail to create a file).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const guests = require('../harness/guests.js');
const fanoutMerge = require('../fanoutmerge.js');

const lines = name => fs.readFileSync(path.join(__dirname, 'fixtures', 'guests', name), 'utf8').split('\n').filter(Boolean);
function play(harness, name, model) {
  const t = guests.createTranslator(harness, { provider: harness, model });
  const events = [];
  for (const line of lines(name)) events.push(...t.feed(line));
  return { events, sum: t.summary() };
}

test('a provider is another agent, or not', () => {
  assert.deepEqual(guests.guestOfProvider('agy'), { harness: 'agy', account: 'default' });
  assert.deepEqual(guests.guestOfProvider('muse'), { harness: 'muse', account: 'default' });
  assert.deepEqual(guests.guestOfProvider('agy-bigspin'), { harness: 'agy', account: 'bigspin' });
  for (const p of ['anthropic', 'claude-code', 'claude-code-bigspin', 'codex', 'meta', 'agy-', 'agy-Big', 'muse-work', '', null]) assert.equal(guests.guestOfProvider(p), null, String(p));
  assert.equal(guests.providerOf('agy', 'bigspin'), 'agy-bigspin');
  assert.equal(guests.providerOf('muse'), 'muse');
});

test('Antigravity\'s real lines become the live card\'s events and one answer', () => {
  const { events, sum } = play('agy', 'agy-look-only.jsonl', 'gemini-4-hydrogen-low');
  const tools = events.filter(e => e.type === 'tool_execution_start').map(e => e.toolName);
  assert.deepEqual(tools, ['read_file', 'run_command', 'write_file']);
  const ends = events.filter(e => e.type === 'tool_execution_end');
  assert.deepEqual(ends.map(e => e.isError), [false, false, true]);
  assert.match(ends[1].result.content[0].text, /Linux/);
  assert.match(ends[2].result.content[0].text, /read-only file system/);
  // Every start has its end, under the same id.
  assert.deepEqual(events.filter(e => e.type === 'tool_execution_start').map(e => e.toolCallId), ends.map(e => e.toolCallId));
  // Text streams as deltas inside one message at a time.
  let open = 0;
  for (const e of events) {
    if (e.type === 'message_start') { assert.equal(open, 0); open++; assert.equal(e.message.provider, 'agy'); }
    if (e.type === 'message_update') assert.equal(open, 1, 'a delta outside a message');
    if (e.type === 'message_end') { open--; assert.equal(e.message.stopReason, 'stop'); }
  }
  assert.equal(open, 0);
  assert.match(sum.text, /HERON/);
  assert.match(sum.text, /read-only file system/);
  assert.equal(sum.error, null);
  assert.equal(sum.ended, true);
  assert.match(sum.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(sum.model, 'gemini-4-hydrogen-low');
  assert.ok(sum.usage.total > 0 && sum.usage.input > 0);
});

test('Antigravity refused an action for want of a permission: said, and no answer invented', () => {
  const { sum } = play('agy', 'agy-denied.jsonl', 'gemini-4-hydrogen-low');
  assert.deepEqual(sum.denied, ['RunCommand']);
  assert.equal(sum.error, null);
  assert.equal(sum.ended, true);
});

test('Muse Code\'s real lines: tools by task, a failed write as a failed step, its closing text', () => {
  const { events, sum } = play('muse', 'muse-look-only.jsonl', 'muse-spark-1.3');
  const starts = events.filter(e => e.type === 'tool_execution_start'), ends = events.filter(e => e.type === 'tool_execution_end');
  assert.deepEqual(starts.map(e => e.toolName), ['read_file', 'bash', 'write_file']);
  assert.deepEqual(ends.map(e => e.isError), [false, false, true]);
  assert.match(ends[2].result.content[0].text, /Read-only file system/);
  assert.match(sum.text, /HERON/);
  assert.equal(sum.error, null);
  assert.equal(sum.model, 'muse-spark-1.3');
  assert.match(sum.sessionId, /^[0-9a-f-]{36}$/);
  const text = events.filter(e => e.type === 'message_update').map(e => e.assistantMessageEvent.delta).join('');
  assert.equal(text.trim(), sum.text);
});

test('a run that ends badly says so in the program\'s words', () => {
  const agy = guests.createTranslator('agy', { provider: 'agy', model: 'x' });
  agy.feed(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'invalid model selection (--model "x")' } }));
  assert.match(agy.summary().error, /invalid model selection/);
  const muse = guests.createTranslator('muse', { provider: 'muse', model: 'x' });
  muse.feed(JSON.stringify({ payload_type: 'run.terminal.failed', payload: { terminal: 'failed', reason: 'usage limit reached', text: '' } }));
  assert.equal(muse.summary().error, 'usage limit reached');
  // Lines that are not JSON (a progress line, a warning) are passed over.
  assert.deepEqual(agy.feed('warning: something'), []);
  assert.deepEqual(agy.feed('{not json'), []);
});

test('the lists of models each program gives', () => {
  assert.deepEqual(guests.parseAgyModels('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-opus-5-5-low\tClaude Opus 5.5 (Low)\n'),
    [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { id: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' }]);
  const cat = { rows: [
    { model_id: 'muse-spark-1.3', display_label: 'muse-spark-1.3', visibility: 'visible', context_limit: 1000, reasoning_effort_variants: [{ tier: 'high' }, { tier: 'max' }] },
    { model_id: 'muse-image-1.0', display_label: 'Muse Image', visibility: 'hidden', context_limit: null },
    { model_id: 'muse-wonder-1.0', display_label: 'muse-wonder-1.0', visibility: 'visible', context_limit: 2000, is_default: true, is_current: true, reasoning_effort_variants: [{ tier: 'high' }] },
    { model_id: 'x-contributor', visibility: 'hidden', context_limit: 5 },
  ] };
  const models = guests.parseMuseCatalog(cat);
  assert.deepEqual(models.map(m => m.id), ['muse-wonder-1.0', 'muse-spark-1.3']);
  assert.deepEqual(models[1].efforts, ['high', 'max']);
  assert.deepEqual(guests.parseMuseCatalog(null), []);
  assert.deepEqual(guests.splitModel('muse', 'muse-wonder-1.0:max'), { model: 'muse-wonder-1.0', effort: 'max' });
  assert.deepEqual(guests.splitModel('muse', 'muse-wonder-1.0'), { model: 'muse-wonder-1.0', effort: null });
  assert.deepEqual(guests.splitModel('agy', 'gemini-4-neon-high'), { model: 'gemini-4-neon-high', effort: null });
});

test('how each program is started, and the wall of "look only"', () => {
  const agy = guests.guestArgs('agy', { model: 'gemini-4-neon-high' });
  // -p= keeps the next flag from being taken as the prompt (agy 1.3.4 does that with a bare -p).
  assert.equal(agy[0], '-p=');
  assert.ok(agy.includes('--dangerously-skip-permissions') && agy.includes('stream-json'));
  assert.deepEqual(agy.slice(-2), ['--model', 'gemini-4-neon-high']);
  const stdin = JSON.parse(guests.guestStdin('agy', 'Question?'));
  assert.equal(stdin.event, 'user');
  assert.deepEqual(stdin.message.content, [{ type: 'text', text: 'Question?' }]);
  const muse = guests.guestArgs('muse', { model: 'muse-wonder-1.0', effort: 'max', promptFile: '/t/q.md', images: ['/t/1.png'] });
  assert.deepEqual(muse, ['exec', '--json', '--yolo', '--model', 'muse-wonder-1.0', '--reasoning-effort', 'max', '--image', '/t/1.png', '--prompt-file', '/t/q.md']);
  assert.equal(guests.guestStdin('muse', 'Question?'), '');

  const wall = guests.wallArgs({ cwd: '/work', writable: ['/home/u/.gemini', '/home/u/absent'], runtimeDir: '/run/user/1000', exists: p => p !== '/home/u/absent', binds: [['/home/u/.gemini-accounts/work', '/home/u/.gemini/antigravity-cli']] });
  const at = (...seq) => wall.findIndex((_, i) => seq.every((v, j) => wall[i + j] === v));
  // Everything read-only first, the program's own folder writable after it.
  assert.equal(at('--ro-bind', '/', '/'), 0);
  assert.ok(at('--bind', '/home/u/.gemini', '/home/u/.gemini') > 0);
  assert.equal(at('--bind', '/home/u/absent', '/home/u/absent'), -1);
  assert.ok(at('--bind', '/home/u/.gemini-accounts/work', '/home/u/.gemini/antigravity-cli') > at('--bind', '/home/u/.gemini', '/home/u/.gemini'), 'the other sign-in is placed over the usual folder');
  assert.ok(at('--tmpfs', '/tmp') > 0 && at('--tmpfs', '/run/user/1000') > 0);
  assert.ok(wall.includes('--unshare-pid') && wall.includes('--die-with-parent'));
  assert.ok(!wall.includes('--dev-bind'), 'no way to write outside through a writable root');
  assert.deepEqual(guests.stateDirs('muse', { home: '/home/u', env: { XDG_DATA_HOME: '/data' } }), ['/home/u/.config/muse', '/data/muse', '/home/u/.cache/muse', '/home/u/.local/state/muse']);
});

test('the words a guest reads: instructions, the conversation so far, context, the question last', () => {
  const history = guests.historyText([{ role: 'user', text: 'What is 2+2?' }, { role: 'assistant', text: '[Answer by Pi]\n4', agent: 'Pi' }]);
  assert.match(history, /### The person\nWhat is 2\+2\?/);
  assert.match(history, /### Answer \(Pi\)/);
  assert.equal(guests.historyText([]), '');
  const prompt = guests.guestPrompt({ modePrefix: 'MODE', history, context: 'a file', pictures: ['/t/1.png'], question: ' And 3+3? ' });
  assert.ok(prompt.indexOf('MODE') < prompt.indexOf('### The person'));
  assert.ok(prompt.indexOf('a file') > prompt.indexOf('### Answer'));
  assert.ok(prompt.endsWith('And 3+3?'));
  assert.match(prompt, /- \/t\/1\.png/);
  assert.equal(guests.guestPrompt({ question: 'Just this' }), 'Just this');
});

test('an answer written into a copy folds home like a parallel answer', () => {
  let n = 0;
  const newId = () => 'g' + (++n);
  const root = [
    { type: 'session', version: 3, id: 's', cwd: '/w' },
    { type: 'message', id: 'q0', parentId: null, message: { role: 'user', content: 'Earlier' } },
    { type: 'message', id: 'a0', parentId: 'q0', message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] } },
  ];
  const piFork = [...root,
    { type: 'model_change', id: 'm1', parentId: 'a0', provider: 'anthropic', modelId: 'fable' },
    { type: 'message', id: 'p1', parentId: 'm1', message: { role: 'user', content: [{ type: 'text', text: 'Same question' }] } },
    { type: 'message', id: 'r1', parentId: 'p1', message: { role: 'assistant', model: 'fable', content: [{ type: 'text', text: 'Fable says' }] } }];
  const guest = { v: 1, harness: 'agy', account: 'default', access: 'look', model: 'gemini', steps: [{ name: 'bash', text: 'ls', result: 'a b' }], record: { id: 'x', key: null } };
  const { entries, promptId, answerId } = guests.answerEntries({ parentId: 'a0', prompt: 'Same question', author: { id: 'u1', name: 'Max', input: 'keyboard' }, provider: 'agy', model: 'gemini-4-neon-high', text: 'Gemini says', thinking: 'hmm', guest, newId, now: new Date('2026-11-19T12:00:00Z') });
  assert.deepEqual(entries.map(e => e.type + ':' + (e.customType || e.message.role)), ['custom:chattering-author', 'message:user', 'message:assistant']);
  assert.equal(entries[0].parentId, 'a0');
  const answer = entries.find(e => e.id === answerId);
  assert.equal(answer.parentId, promptId);
  assert.deepEqual(answer.message.content.map(b => b.type), ['thinking', 'text']);
  assert.equal(answer.message.provider, 'agy');
  assert.equal(answer.message.usage.totalTokens, 0, 'Pi sizes its own context from these: never another program\'s numbers');
  assert.deepEqual(answer.chatteringGuest, guest);
  const guestFork = [...root, ...entries];
  const raw = list => list.map(e => JSON.stringify(e)).join('\n') + '\n';
  const merged = fanoutMerge.computeFanoutMerge(raw(root), [raw(piFork), raw(guestFork)], { fanoutId: 'fan:1' });
  const out = merged.content.trim().split('\n').map(l => JSON.parse(l));
  const prompts = out.filter(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes('Same question'));
  assert.equal(prompts.length, 1, 'one question, not one per answerer');
  assert.equal(prompts[0].parentId, 'a0');
  const byId = new Map(out.map(e => [e.id, e]));
  const upTo = id => { const seen = []; for (let cur = byId.get(id); cur; cur = byId.get(cur.parentId)) seen.push(cur.id); return seen; };
  assert.ok(upTo('r1').includes(prompts[0].id), 'Pi\'s answer hangs from the question');
  assert.ok(upTo(answerId).includes(prompts[0].id), 'the guest\'s answer hangs from the same question');
  assert.deepEqual(byId.get(answerId).chatteringGuest, guest, 'what it did stays on its entry');
  // Again from the same files: the same result.
  assert.equal(fanoutMerge.computeFanoutMerge(merged.content, [raw(piFork), raw(guestFork)], { fanoutId: 'fan:1' }).changed, false);
});

test('its own record of the run as short notes', () => {
  const messages = [
    { role: 'user', text: 'q' },
    { role: 'thinking', text: 'let me look' },
    { role: 'tool', id: 't1', name: 'bash', text: 'ls' }, { role: 'toolresult', tid: 't1', text: 'a\nb' },
    { role: 'tool', id: 't2', name: 'write', text: 'x.txt' }, { role: 'toolresult', tid: 't2', text: 'Read-only file system', err: true },
    { role: 'tool', id: 't3', name: 'read', path: 'y.txt' },
    { role: 'assistant', text: 'done' },
  ];
  assert.deepEqual(guests.stepsOf(messages), { steps: [{ name: 'bash', text: 'ls', result: 'a\nb' }, { name: 'write', text: 'x.txt', result: 'Read-only file system', err: true }, { name: 'read', text: 'y.txt' }], more: 0 });
  assert.equal(guests.thinkingOf(messages), 'let me look');
  const many = Array.from({ length: 70 }, (_, i) => ({ role: 'tool', id: 'k' + i, name: 'bash', text: 'c' + i }));
  assert.equal(guests.stepsOf(many).steps.length, 60);
  assert.equal(guests.stepsOf(many).more, 10);
  assert.deepEqual(guests.stepsOf(null), { steps: [], more: 0 });
});
