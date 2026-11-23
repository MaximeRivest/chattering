'use strict';
// Antigravity CLI (`agy`) hosted runs inside Chattering: the glue between
// person-ops ('agy.run.*' -> harness/agy-host.js), dual-stream translation
// (harness/agy-events.js), and Chattering's live run machinery (jobs,
// runEventForwarder -> #liveReplies, follow-up queue, context/mode hook
// delivery, re-indexing, zero-flash settlement).
//
// Pure hub glue: touches NO disk and spawns NO processes directly (all
// process and file work goes through `actorOfPrincipal(principal)`).

const crypto = require('node:crypto');
const path = require('node:path');
const { createAgyTranslator, resolveAgyModel } = require('./agy-events.js');

const POLL_MS = 80;

const ACCESS = {
  full: { mode: 'full' },
  'accept-edits': { mode: 'accept-edits' },
  plan: { mode: 'plan' },
  look: { mode: 'look' },
};

const ACCESS_LABELS = {
  full: 'Full access (never asks)',
  'accept-edits': 'Accept edits (asks for commands)',
  plan: 'Plan mode (research & plan first)',
  look: 'Look only (read-only sandbox)',
};

function createAgyRuns(deps) {
  const {
    index,
    headlessRuns,
    agentRunJobs,
    prefs,
    actorOfPrincipal,
    ensureAgySettings,
    prepareAgyTurnHooks,
    agyLiveDirFor,
    agyMenusFor,
    sessionPathsFor,
    jobChanged,
    runEventForwarder,
    reindexIfChanged,
    refreshUsageForKey,
    endLiveRunTail,
    broadcastRunFinal,
    speakRunDone,
    recordAuthorship,
    indexNewSessionFile,
    withSessionOp = (_p, f) => f(),
    sleep = ms => new Promise(r => setTimeout(r, ms)),
    assertReady = () => {},
    pathHere = p => p,
    repaintRun = () => {},
    extraArgsFor = () => [],
  } = deps;

  const followUps = new Map(); // sessionPath → [{ message, images, principal, ... }]

  function assertOwner(principal) {
    if (principal && (principal.guest || (principal.walls && principal.walls.kind !== 'account'))) {
      throw Object.assign(new Error('Antigravity runs from Chattering as this machine\'s account or as a person\'s own account. Guests use Pi conversations.'), { status: 403 });
    }
    assertReady(principal);
  }

  function prefsOf(key) {
    const p = (key && prefs.get(key)) || {};
    const e = key && index[key];
    const entryModel = e && e.ctx && e.ctx.model ? e.ctx.model : null;
    return {
      model: p.model || entryModel || null,
      effort: p.effort || null,
      access: ACCESS[p.access] ? p.access : 'full',
      account: p.account || 'default',
    };
  }

  function newJob({ key, modelLabel, message, images }) {
    return {
      id: 'run:' + crypto.randomUUID().slice(0, 8),
      type: 'agent-run',
      key,
      harness: 'agy',
      title: (modelLabel ? modelLabel + ' · ' : '') + (images && images.length ? '[' + images.length + ' img] ' : '') + String(message).replace(/\s+/g, ' ').slice(0, 60),
      status: 'running',
      statusText: 'starting',
      startedAt: Date.now(),
      recoveryAttempts: 0,
      model: modelLabel ? 'agy/' + modelLabel : 'agy',
      node: null,
      intent: null,
      recoveryEligible: false,
    };
  }

  async function resolveTurnModel(cwd, principal, requestedModel, requestedEffort, account = 'default') {
    let families = [];
    try {
      const m = await agyMenusFor(cwd, principal, { account });
      families = (m && m.models) || [];
    } catch {}
    return resolveAgyModel(families, requestedModel, requestedEffort);
  }

  async function drive({
    job, record, sessionPath, key, sessionId = null, cwd,
    resolvedModel, access, account = 'default',
    message, images = [], brief = null,
    author = null, principal, input = 'keyboard', coauthors = null,
    handoffPrefix = null, beforeIndex = null,
    onDbReady = null,
  }) {
    const actor = actorOfPrincipal(principal);
    let aborted = false;
    let runId = null;

    const finish = async (status, statusText, error) => {
      for (const [k, r] of [...headlessRuns]) if (r === record) headlessRuns.delete(k);
      const queuePath = record.sessionPath || sessionPath;
      job.status = status;
      job.statusText = statusText;
      job.uiRequests = [];
      if (error) job.error = error;
      job.finishedAt = Date.now();
      if (job.key) {
        await reindexIfChanged(job.key).catch(() => {});
        refreshUsageForKey(job.key);
      }
      if (status === 'done' && !record.yielded) job.doneSpeechSource = job.lastAssistantText || '';
      endLiveRunTail(job.id);
      jobChanged(job);
      broadcastRunFinal(job, job.key);
      speakRunDone(job);
      const queue = followUps.get(queuePath);
      if (queue && queue.length && job.key) {
        const next = queue.shift();
        if (!queue.length) followUps.delete(queuePath);
        send(job.key, next).catch(e => console.error('[agy] follow-up failed:', e.message));
      }
    };

    record.handle = {
      pid: null,
      respondUi: () => false,
      abort: async () => {
        aborted = true;
        if (runId) await actor.op('agy.run.stop', runId).catch(() => {});
      },
      done: null,
    };

    try {
      await ensureAgySettings(principal);
      const modeFile = await prepareAgyTurnHooks(key, principal);
      const liveDir = agyLiveDirFor(principal);

      let fullPrompt = String(message || '');
      if (brief && String(brief).trim()) {
        fullPrompt = `Instructions from Chattering for this request:\n\n${String(brief).trim()}\n\n---\n\n${fullPrompt}`;
      }
      if (handoffPrefix && String(handoffPrefix).trim()) {
        fullPrompt = `${String(handoffPrefix).trim()}\n\n${fullPrompt}`;
      }

      const started = await actor.op('agy.run.start', {
        cwd,
        sessionId,
        prompt: fullPrompt,
        images,
        model: resolvedModel.modelArg || null,
        effort: resolvedModel.effortArg || null,
        access,
        account,
        modeFile,
        liveDir,
        extraArgs: extraArgsFor(),
      });
      runId = started.id;
      record.handle.pid = started.pid || null;
      if (author && (key || job.key)) {
        recordAuthorship(key || job.key, author, { via: 'agy', chars: String(message || '').length, input, coauthors });
      }

      const forward = runEventForwarder(job);
      const translator = createAgyTranslator({ model: resolvedModel.modelArg || resolvedModel.familyId || 'agy', cwd });
      job.statusText = 'running';
      jobChanged(job);

      let nextLine = 0;
      let indexedNew = !!job.key;

      for (;;) {
        const snap = await actor.op('agy.run.read', runId, nextLine);
        if (snap.lines && snap.lines.length) {
          for (const line of snap.lines) {
            for (const ev of translator.feedLine(line)) {
              if (ev.type === 'message_update' && ev.assistantMessageEvent && ev.assistantMessageEvent.type === 'text_delta') {
                job.lastAssistantText = (job.lastAssistantText || '') + (ev.assistantMessageEvent.delta || '');
              }
              if (ev.type === 'message_end' && ev.message && ev.message.errorMessage) {
                job.errorMessage = ev.message.errorMessage;
              }
              forward(ev);
            }
          }
          nextLine = snap.next;
        }
        if (snap.live || (snap.background && snap.background.length)) {
          for (const ev of translator.feedLiveStep(snap.live, snap.background || [])) forward(ev);
        }

        if (!indexedNew && snap.dbPath) {
          const localDb = pathHere(snap.dbPath, principal);
          try {
            if (beforeIndex) beforeIndex(localDb);
            const newKey = await indexNewSessionFile(localDb);
            if (newKey) {
              indexedNew = true;
              job.key = newKey;
              record.key = newKey;
              record.sessionPath = path.resolve(localDb);
              if (headlessRuns.get(sessionPath) === record) {
                headlessRuns.delete(sessionPath);
                headlessRuns.set(record.sessionPath, record);
              }
              if (onDbReady) onDbReady({ key: newKey, path: localDb, sessionId: snap.sessionId });
              jobChanged(job);
              repaintRun(job);
            }
          } catch {}
        }

        if (snap.done) {
          if (snap.error && !aborted && !translator.info.error) {
            job.errorMessage = snap.error;
          }
          break;
        }
        await sleep(POLL_MS);
      }

      if (translator.info.response && !job.lastAssistantText) {
        job.lastAssistantText = translator.info.response;
      }

      if (record.yielded) await finish('done', 'stopped — ' + record.yielded);
      else if (aborted) await finish('done', 'stopped');
      else if (job.errorMessage) await finish('error', job.errorMessage, job.errorMessage);
      else await finish('done', 'settled');
      return { aborted, sessionId: translator.info.sessionId || sessionId };
    } catch (e) {
      await finish('error', e.message, e.message);
      throw e;
    }
  }

  // Send a message on an existing Antigravity conversation.
  async function send(key, {
    message, images = [], principal, model = null, effort = null,
    author = null, input = 'keyboard', coauthors = null,
    allowQueue = false, brief = null,
  }) {
    assertOwner(principal);
    const { entry, sessionPath, cwd } = sessionPathsFor(key);
    if (!entry || !entry.sessionId) throw new Error('This Antigravity conversation has no session id.');
    if (!String(message || '').trim() && !(images && images.length)) throw new Error('empty prompt');
    const p = prefsOf(key);

    if (headlessRuns.has(sessionPath)) {
      if (!allowQueue) throw new Error('Antigravity is already answering in this conversation. Wait or stop it.');
      if (!followUps.has(sessionPath)) followUps.set(sessionPath, []);
      followUps.get(sessionPath).push({ message, images, principal, model, effort, author, input, coauthors });
      const running = agentRunJobs.get(headlessRuns.get(sessionPath).jobId);
      if (running) { running.statusText = 'follow-up queued'; jobChanged(running); }
      return { queued: true, job: running || null };
    }

    const resolvedModel = await resolveTurnModel(cwd, principal, model || p.model, effort || p.effort, p.account);
    const modelLabel = resolvedModel.modelArg || resolvedModel.familyId || 'agy';
    const job = newJob({ key, modelLabel, message, images });
    agentRunJobs.set(job.id, job);
    jobChanged(job);

    const record = { jobId: job.id, key, startedAt: job.startedAt, model: job.model, handle: null, yielded: null, harness: 'agy', sessionPath };
    headlessRuns.set(sessionPath, record);
    record.completion = withSessionOp(sessionPath, () => drive({
      job, record, sessionPath, key, sessionId: entry.sessionId, cwd,
      resolvedModel, access: p.access, account: p.account,
      message, images, brief, author, principal, input, coauthors,
    }).catch(() => {}));
    return job;
  }

  // Start a brand-new Antigravity conversation from Chattering's draft screen
  // (or from Ctrl+K file ask / handoff).
  async function start({
    folder, message, images = [], principal, model = null, effort = null,
    access = 'full', account = 'default', brief = null,
    author = null, input = 'keyboard', coauthors = null,
    describeStartFolder, handoffPrefix = null, beforeIndex = null,
    tempKey = null,
  }) {
    assertOwner(principal);
    if (!String(message || '').trim() && !(images && images.length)) throw new Error('write the first message');
    const where = await describeStartFolder(folder || '');
    if (!where.exists) throw new Error('folder not found: ' + where.display);
    const resolvedAccess = ACCESS[access] ? access : 'full';
    const resolvedModel = await resolveTurnModel(where.path, principal, model, effort, account);
    const modelLabel = resolvedModel.modelArg || resolvedModel.familyId || 'agy';

    const job = newJob({ key: null, modelLabel, message, images });
    agentRunJobs.set(job.id, job);
    jobChanged(job);

    const pendingPath = 'agy-new:' + job.id;
    const hookKey = tempKey || pendingPath;
    const record = { jobId: job.id, key: null, startedAt: job.startedAt, model: job.model, handle: null, yielded: null, harness: 'agy', sessionPath: pendingPath };
    headlessRuns.set(pendingPath, record);

    let resolveDb, rejectDb;
    const dbReady = new Promise((res, rej) => { resolveDb = res; rejectDb = rej; });

    const runPromise = drive({
      job, record, sessionPath: pendingPath, key: hookKey, sessionId: null, cwd: where.path,
      resolvedModel, access: resolvedAccess, account,
      message, images, brief, author: null, principal, input, coauthors,
      handoffPrefix, beforeIndex,
      onDbReady: info => resolveDb(info),
    });
    record.completion = runPromise.catch(() => {});
    runPromise.catch(e => rejectDb(e));

    const found = await Promise.race([
      dbReady,
      runPromise.then(() => {
        if (job.key) return { key: job.key, path: record.sessionPath, sessionId: index[job.key] && index[job.key].sessionId };
        throw new Error(job.error || 'Antigravity did not create the conversation database.');
      }),
    ]);

    if (author && found.key) {
      recordAuthorship(found.key, author, { via: 'agy', chars: String(message || '').length, input, coauthors });
    }
    prefs.set(found.key, {
      model: resolvedModel.familyId || model || null,
      effort: resolvedModel.effort || effort || null,
      access: resolvedAccess,
      account,
    });
    return { key: found.key, job, cwd: where.path, sessionId: found.sessionId, tempKey: hookKey };
  }

  return { send, start, prefsOf, ACCESS, ACCESS_LABELS, followUps };
}

module.exports = { createAgyRuns, ACCESS, ACCESS_LABELS };
