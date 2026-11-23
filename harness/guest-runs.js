'use strict';
// One answer from another agent (design/114): the glue between its
// headless run and Chattering's run machinery (jobs, live cards, stop,
// parallel answers folding home). The server hands its machinery in as
// `deps`; nothing here reaches into server.js, the disk or a program: the
// agent is started and read by the person's actor (person-ops.js
// 'guest.*', harness/guest-host.js), as them.
//
// A guest always answers on a copy of the conversation made for it (the
// same copies Pi's parallel answers use, startFanOut): it is given the
// copy's history as text before the question, and its answer is appended
// to the copy as the question and one assistant entry. The copy then folds
// home like any parallel answer (fanoutmerge.js). The conversation itself
// is never written while a guest works.

const crypto = require('node:crypto');
const guests = require('./guests.js');

const POLL_MS = 120;
const lastLines = (text, n = 3) => String(text || '').split('\n').map(s => s.trim()).filter(Boolean).slice(-n).join(' · ');

function createGuestRuns(deps) {
  const {
    headlessRuns, agentRunJobs,
    sessionPathsFor, jobChanged, runEventForwarder, reindexIfChanged, refreshUsageForKey,
    endLiveRunTail, broadcastRunFinal, speakRunDone, settleFanout = () => {}, recordAuthorship = () => {},
    withSessionOp = (_p, f) => f(), lastEntryIdOf, appendEntries,
    // assertRuns(principal, guest, access): refuses, with the reason.
    assertRuns = () => {},
    // actorFor(principal): who starts the program (its .op runs person-ops).
    // programFor(harness, principal) → { bin, env }: the program and the
    // environment it starts with (env null: the actor's own).
    actorFor, programFor = () => ({ bin: null, env: null }),
    // The words before the question: historyBlock(key, guest) → text ('' for
    // a first message); modePrefix(key) → text; contextText(items, principal).
    historyBlock = async () => '', modePrefix = async () => '', contextText = async () => '',
    // keepRecord({ file, harness, rootKey, principal }) → its key in the
    // index, or null: its own record of the run, kept out of the lists.
    keepRecord = async () => null,
    // expectRecord(harness, id): its record of this run is being written
    // (said as soon as the program names it), so it never shows in a list.
    expectRecord = () => {},
    sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => Date.now(),
  } = deps;

  function newJob({ key, provider, modelId, message, images, fanout, harness, access, askedBy }) {
    return {
      id: 'run:' + crypto.randomUUID().slice(0, 8), type: 'agent-run', key, harness, guestAccess: access,
      title: modelId + ' · ' + (images && images.length ? '[' + images.length + ' img] ' : '') + String(message).replace(/\s+/g, ' ').slice(0, 60),
      status: 'running', statusText: 'starting', startedAt: now(), recoveryAttempts: 0,
      model: provider + '/' + modelId, node: null, intent: null, recoveryEligible: false, canAskAgain: false, askedBy: askedBy || null,
      ...(fanout ? { fanoutId: fanout.id, fanoutRootKey: fanout.rootKey, fanoutNode: fanout.node, fanoutIndex: fanout.index, fanoutCount: fanout.count } : {}),
    };
  }

  async function drive({ job, record, key, sessionPath, cwd, guest, provider, modelId, effort, access, message, images, principal, author, contextItems, rootKey, brief }) {
    const forward = runEventForwarder(job);
    const name = guests.GUESTS[guest.harness].name;
    let finished = false;
    const finish = async (status, statusText, error) => {
      if (finished) return; finished = true;
      if (headlessRuns.get(sessionPath) === record) headlessRuns.delete(sessionPath);
      job.status = status; job.statusText = statusText; job.uiRequests = [];
      if (error) job.error = error;
      job.finishedAt = now();
      await reindexIfChanged(key).catch(() => {});
      refreshUsageForKey(key);
      if (status === 'done' && !record.yielded) job.doneSpeechSource = job.lastAssistantText || '';
      endLiveRunTail(job.id);
      jobChanged(job);
      broadcastRunFinal(job, key);
      try { await settleFanout(job); } catch (e) { console.error('guest answer did not fold home:', e.message); }
      speakRunDone(job);
    };
    const t0 = now();
    try {
      // What it reads before the question.
      const [history, mode, context] = await Promise.all([historyBlock(key, guest), modePrefix(rootKey || key), contextText(contextItems, principal)]);
      if (record.yielded) return await finish('done', 'stopped — ' + record.yielded);
      const actor = actorFor(principal);
      const { bin, env } = programFor(guest.harness, principal);
      const asked = guests.splitModel(guest.harness, modelId);
      const started = await actor.op('guest.start', {
        harness: guest.harness, account: guest.account, access, model: asked.model, effort: effort || asked.effort || null,
        // Instructions for this request only (the file ask box's) ride with the context.
        prompt: { modePrefix: mode, history, context: [context, brief && String(brief).trim() ? 'Instructions for this request:\n\n' + String(brief).trim() : ''].filter(Boolean).join('\n\n'), question: message }, images: (images || []).map(i => ({ data: i.data, mimeType: i.mimeType })),
        cwd, bin, env,
      });
      const translator = guests.createTranslator(guest.harness, { provider, model: modelId });
      let aborted = false, resolveDone;
      const done = new Promise(r => { resolveDone = r; });
      record.handle = {
        pid: started.pid, respondUi: () => false, done,
        abort: () => { aborted = true; actor.op('guest.stop', started.id).catch(() => {}); return done; },
      };
      if (record.yielded) record.handle.abort();
      if (author) recordAuthorship(rootKey || key, author, { via: guest.harness, chars: String(message || '').length, input: author.input, coauthors: author.coauthors });
      // Antigravity's headless mode takes words only.
      if (guest.harness === 'agy' && started.pictures) forward({ type: 'run_note', text: name + ' was given the ' + started.pictures + ' picture' + (started.pictures === 1 ? '' : 's') + ' as files to open: without its screen it takes words only.' });
      job.statusText = 'running'; jobChanged(job);
      forward({ type: 'turn_start' });
      let next = 0, end = null, named = false;
      for (;;) {
        const r = await actor.op('guest.read', started.id, next);
        for (const line of r.lines) for (const ev of translator.feed(line)) forward(ev);
        next = r.next;
        if (!named && r.lines.length) { const id = translator.summary().sessionId; if (id) { named = true; expectRecord(guest.harness, id); } }
        if (r.done) { end = r; break; }
        await sleep(POLL_MS);
      }
      resolveDone(end);
      const sum = translator.summary();
      const stopped = aborted || !!record.yielded;
      // What went wrong, in the program's own words when it gave any.
      let error = null;
      if (!stopped) {
        if (end.error) error = name + ' could not be started: ' + end.error;
        else if (sum.error) error = sum.error;
        else if (!sum.text.trim()) error = name + ' gave no answer' + (end.code ? ' (exit ' + end.code + ')' : '') + (lastLines(end.stderr) ? ': ' + lastLines(end.stderr) : '.');
      }
      // Its own record of the run: the steps it took, its reasoning.
      let own = null;
      if (sum.sessionId) {
        try {
          own = await actor.op('guest.record', { harness: guest.harness, account: guest.account, sessionId: sum.sessionId });
          if (own && own.file) own.key = await keepRecord({ file: own.file, harness: guest.harness, account: guest.account, rootKey: rootKey || key, principal });
        } catch (e) { forward({ type: 'run_note', text: name + '\u2019s own record of this answer could not be read: ' + e.message }); }
      }
      const { steps, more } = guests.stepsOf(own && own.messages);
      const guestInfo = {
        v: 1, harness: guest.harness, account: guest.account, access, model: sum.model || asked.model || modelId, ...(effort || asked.effort ? { effort: effort || asked.effort } : {}),
        steps, ...(more ? { moreSteps: more } : {}), ...(sum.denied.length ? { denied: sum.denied } : {}),
        ...(sum.usage ? { usage: sum.usage } : own && own.used ? { usage: { total: own.used } } : {}), ms: now() - t0,
        record: { id: sum.sessionId || null, key: own && own.key || null },
      };
      // The answer, in the copy: nothing when it gave no word (stopped
      // early, or failed: the run's card says why).
      if (sum.text.trim()) {
        const { entries } = guests.answerEntries({
          parentId: await lastEntryIdOf(sessionPath), prompt: message, images, author, provider, model: modelId,
          text: sum.text, thinking: guests.thinkingOf(own && own.messages), guest: guestInfo,
          stopReason: error ? 'error' : stopped ? 'aborted' : 'stop', errorMessage: error,
          now: new Date(now()), newId: () => crypto.randomBytes(4).toString('hex'),
        });
        await appendEntries(sessionPath, entries);
      }
      if (sum.text.trim()) job.lastAssistantText = sum.text;
      if (sum.denied.length) forward({ type: 'run_note', text: name + ' was refused: ' + sum.denied.join(', ') + '.' });
      if (error) {
        // As a Pi run reports a refused or failed model call (plan limits read it).
        forward({ type: 'message_end', message: { role: 'assistant', provider, model: modelId, content: [], stopReason: 'error', errorMessage: error } });
        await finish('error', error, error);
      } else if (stopped) await finish('done', record.yielded ? 'stopped — ' + record.yielded : 'stopped');
      else await finish('done', 'settled');
    } catch (e) {
      if (record.handle && record.handle.done) { /* the poll failed: the run's state is unknown */ }
      await finish(record.yielded ? 'done' : 'error', record.yielded ? 'stopped — ' + record.yielded : e.message, record.yielded ? null : e.message);
    }
  }

  // One answer, on the copy `key`. Returns its job at once; the run goes on.
  async function start(key, { provider, modelId, effort = null, access = 'look', message, images = [], fanout = null, principal, author = null, contextItems = [], rootKey = null, brief = null }) {
    const guest = guests.guestOfProvider(provider);
    if (!guest) throw new Error('not another agent\u2019s model: ' + provider);
    if (!guests.ACCESS.includes(access)) access = 'look';
    if (!String(message || '').trim()) throw new Error('empty prompt');
    await assertRuns(principal, guest, access);
    const { sessionPath, cwd } = sessionPathsFor(key);
    if (headlessRuns.has(sessionPath)) throw new Error('A run is already active on this copy.');
    const job = newJob({ key, provider, modelId, message, images, fanout, harness: guest.harness, access, askedBy: principal && principal.user && principal.user.id });
    agentRunJobs.set(job.id, job); jobChanged(job);
    const record = { jobId: job.id, key, startedAt: job.startedAt, model: job.model, handle: null, yielded: null, harness: guest.harness, sessionPath };
    headlessRuns.set(sessionPath, record);
    record.completion = withSessionOp(sessionPath, () => drive({ job, record, key, sessionPath, cwd, guest, provider, modelId, effort, access, message, images, principal, author, contextItems, rootKey, brief }))
      .catch(e => console.error('guest run failed:', e.message));
    return job;
  }

  return { start };
}

module.exports = { createGuestRuns };
