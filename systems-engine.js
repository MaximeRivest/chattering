'use strict';
// systems-engine.js — hub-side Signals & Autonomous Persistent Systems engine (design/118).
//
// ZERO direct `fs` or `child_process` calls (100% disk-ratchet clean, design/106).
// Every file, SQLite DB, credential, `gh`/`notmuch`/IMAP/Slack/`agent-browser` call,
// and local system check runs strictly through the person's own actor (`signalsOp`,
// `systemsOp`, `connectorOp`).
//
// Orchestrates:
//   1. Signal ingestion → deterministic rules + project guess → idempotent store →
//      FTS5/ColBERT search index → optional AI classification (Context/Intentions/Command) →
//      matching Autonomous Systems evaluation!
//   2. Three-tier execution funnel (0-token filter → optional FunctAI `system_gate` →
//      v2 multi-harness conversation run across Pi/Claude/Codex/AGY/Muse).
//   3. Quiet-by-default attention (`system_notify` tool + `NOTIFY:` / `QUIET:` convention).
//   4. Restart-safe background scheduler polling connectors, cron/interval schedules,
//      and local system check probes for every active household member.

const crypto = require('node:crypto');
const S = require('./signals.js');
const Sys = require('./systems.js');

const DEFAULT_TICK_MS = 30 * 1000;

function createSystemsEngine({
  signalsLibOf,      // (identity) => { person, actor, root }
  systemsLibOf,      // (identity) => { person, actor, root }
  listPeople,        // () => [{ id, name, ... }] (household members)
  identityOfPerson,  // (person) => identity
  signalsOp,         // (lib, method, ...args) => Promise
  systemsOp,         // (lib, method, ...args) => Promise
  connectorOp,       // (lib, method, ...args) => Promise
  indexSignal,       // (lib, signal, opts) => void
  flushSemanticIndex,// () => void
  removeSignalIndex, // (personId, signalId) => void
  projectAboutList,  // (person) => [{ name, title, text, recent }]
  resolveProjectCwd, // (identity, projectName) => string | ''
  aiProgram,         // (name, input, opts) => Promise
  backgroundAllowed, // (identity) => boolean
  programPerson,     // (identity) => string
  launchV2Turn,      // (identity, opts) => Promise<{ conversation, key, assistantNodes }>
  notifyPerson,      // (personId, { title, body, key, url, tag, kind }) => Promise|void
  broadcast,         // (personId, eventObj) => void
  log = (...a) => console.error('[systems]', ...a),
  tickMs = DEFAULT_TICK_MS,
} = {}) {
  let timer = null;
  let ticking = false;
  const connectorNextPoll = new Map(); // `${personId}:${connectorId}` -> ms epoch
  const connectorInFlight = new Map(); // `${personId}:${connectorId}` -> Promise
  const activeRunWatchers = new Map(); // runId -> { personId, system, lib }
  const repoMapCache = new Map();      // personId -> { at, map }
  const classifyQueue = [];            // bounded concurrency=1 AI classification queue
  let classifyDraining = false;

  function enqueueAutoClassify(identity, sig) {
    if (classifyQueue.length >= 12) return;
    classifyQueue.push({ identity, sig });
    if (classifyDraining) return;
    classifyDraining = true;
    (async () => {
      try {
        while (classifyQueue.length) {
          const item = classifyQueue.shift();
          try { await classifySignalAi(item.identity, item.sig); }
          catch (e) { log('classify error:', e.message); }
        }
      } finally {
        classifyDraining = false;
      }
    })();
  }

  async function getRepoToProjectMap(sLib, projects) {
    if (!connectorOp || !projects || !projects.length) return {};
    const pid = sLib.person.id;
    const cached = repoMapCache.get(pid);
    if (cached && (Date.now() - cached.at) < 10 * 60 * 1000) return cached.map;
    const withDirs = projects.filter(p => p && p.name && p.dir).map(p => ({ name: p.name, dir: p.dir }));
    if (!withDirs.length) return {};
    const map = await connectorOp(sLib, 'repoMap', withDirs).catch(() => ({}));
    repoMapCache.set(pid, { at: Date.now(), map: map || {} });
    return map || {};
  }

  // Gather compact cross-source context (recent emails, Slack, GitHub, meetings,
  // Prolific, calendar) related to the triggering event's project, sender, or terms.
  async function gatherRelatedContext(sLib, signal, { project = null, limit = 12, windowDays = 14 } = {}) {
    if (!sLib || !signalsOp) return [];
    const since = new Date(Date.now() - windowDays * 86400 * 1000).toISOString();
    const seen = new Set(signal && signal.id ? [signal.id] : []);
    const bucket = [];
    const addList = res => {
      const list = Array.isArray(res) ? res : (res && Array.isArray(res.items) ? res.items : []);
      for (const s of list) {
        if (!s || !s.id || seen.has(s.id)) continue;
        seen.add(s.id);
        bucket.push(s);
      }
    };

    // 1. Recent signals across ALL sources in the same project (GitHub + Slack + Email + Meetings + Prolific)
    if (project) {
      const byProj = await signalsOp(sLib, 'list', { project, since, limit: 12 }).catch(() => []);
      addList(byProj);
    }

    // 2. Recent signals involving the same person/sender across sources (e.g. David on Email + Slack + Meetings)
    if (signal && signal.sender) {
      const senderTerm = String(signal.sender).replace(/<[^>]+>/g, '').replace(/\(.*?\)/g, '').trim().split(/\s+/).slice(0, 2).join(' ');
      if (senderTerm.length >= 3 && !/^(github|unknown|slack|prolific|you)$/i.test(senderTerm)) {
        const bySender = await signalsOp(sLib, 'list', { q: senderTerm, since, limit: 8 }).catch(() => []);
        addList(bySender);
      }
    }

    // 3. FTS5 keyword overlap from triggering signal's title/channel
    if (signal && (signal.title || signal.channel)) {
      const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'have', 'been', 'failed', 'notif', 'mention', 'inbox', 'reply']);
      const terms = `${signal.channel || ''} ${signal.title || ''}`
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 4 && !stop.has(w));
      const uniqueTerms = [...new Set(terms)].slice(0, 3);
      if (uniqueTerms.length) {
        const byQuery = await signalsOp(sLib, 'list', { q: uniqueTerms.join(' OR '), since, limit: 8 }).catch(() => []);
        addList(byQuery);
      }
    }

    bucket.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
    return bucket.slice(0, limit);
  }

  // ---- Signal Ingestion & Classification -----------------------------------

  async function ingestSignals(identity, rawItems, { skipClassify = false, skipSystems = false, sourceHint = null } = {}) {
    const sLib = signalsLibOf(identity);
    const list = (Array.isArray(rawItems) ? rawItems : [rawItems]).filter(x => x && typeof x === 'object');
    if (!list.length) return { insertedCount: 0, skipped: 0, items: [] };

    // Fast path: normalize first and skip already-ingested dedupeKeys BEFORE scanning projects or running TF-IDF!
    const normalized = list.map(raw => S.normalizeSignal(sourceHint && !raw.source ? { ...raw, source: sourceHint } : raw));
    const existingList = await signalsOp(sLib, 'existingDedupeKeys', normalized.map(s => s.dedupeKey)).catch(() => []);
    const existingSet = new Set(Array.isArray(existingList) ? existingList : []);
    const fresh = [];
    const batchSeen = new Set();
    for (const sig of normalized) {
      if (existingSet.has(sig.dedupeKey) || batchSeen.has(sig.dedupeKey)) continue;
      batchSeen.add(sig.dedupeKey);
      fresh.push(sig);
    }
    if (!fresh.length) {
      return { insertedCount: 0, skipped: normalized.length, items: [] };
    }

    const rules = await signalsOp(sLib, 'getRules').catch(() => ({ trustRules: [], projectRules: [] }));
    const projects = typeof projectAboutList === 'function' ? projectAboutList(sLib.person) : [];
    const repoToProject = await getRepoToProjectMap(sLib, projects);
    const projectNames = projects.map(p => p.name).filter(Boolean);
    let projectCorpus = null;

    const prepared = fresh.map(base => {
      const enriched = S.applyRules(base, rules);
      // 1. Deterministic structured match (exact git remote repo slug, org prefix, or work email/Slack domain)
      if (!enriched.projects.length && projectNames.length) {
        const struct = S.matchStructuredProjects(enriched, { repoToProject, projectNames });
        if (struct.length) {
          enriched.projects = struct;
          enriched.classification = {
            ...enriched.classification,
            project: struct[0],
            certain: true,
            by: enriched.classification.by || 'rule',
            at: new Date().toISOString(),
          };
        }
      }
      // 2. Pre-compiled deterministic TF-IDF project guess fallback (compiled once per batch)
      if (!enriched.projects.length && projects.length) {
        if (!projectCorpus) projectCorpus = S.buildProjectCorpus(projects);
        const guess = S.guessProjectsDeterministic(enriched, projectCorpus);
        if (guess.certain && guess.project) {
          enriched.projects = [guess.project];
          enriched.classification = {
            ...enriched.classification,
            project: guess.project,
            certain: true,
            by: enriched.classification.by || 'rule',
            at: new Date().toISOString(),
          };
        } else if (guess.suggestions && guess.suggestions.length) {
          enriched.raw = { ...(enriched.raw || {}), projectSuggestions: guess.suggestions };
        }
      }
      return enriched;
    });

    const result = await signalsOp(sLib, 'ingest', prepared);
    result.skipped = (result.skipped || 0) + (normalized.length - fresh.length);
    const inserted = result.items || [];

    for (const sig of inserted) {
      try { if (typeof indexSignal === 'function') indexSignal(sLib, sig, { skipSemantic: true }); } catch {}
    }
    if (inserted.length > 0 && typeof flushSemanticIndex === 'function') {
      try { flushSemanticIndex(); } catch {}
    }

    if (inserted.length > 0 && typeof broadcast === 'function') {
      broadcast(sLib.person.id, { type: 'signals', action: 'ingested', count: inserted.length, latestId: inserted[0].id });
    }

    // Evaluate systems + rate-limited AI classification (max 3 fresh non-newsletter signals per batch, concurrency=1)
    let queuedClassify = 0;
    const freshCutoffMs = Date.now() - 6 * 3600 * 1000;
    for (const sig of inserted) {
      if (!skipClassify && queuedClassify < 3 && shouldAutoClassify(sig, identity, freshCutoffMs)) {
        queuedClassify++;
        enqueueAutoClassify(identity, sig);
      }
      if (!skipSystems) {
        evaluateSystemsForSignal(identity, sig).catch(e => log('eval signal error:', e.message));
      }
    }

    return result;
  }

  function shouldAutoClassify(sig, identity, freshCutoffMs = 0) {
    if (!sig || !aiProgram) return false;
    if (sig.classification && sig.classification.by === 'rule' && sig.classification.kind !== 'unclassified') return false;
    if (sig.raw && sig.raw.isNewsletter) return false;
    if (sig.source === 'calendar') return false;
    if (freshCutoffMs && sig.ts && Date.parse(sig.ts) < freshCutoffMs) return false;
    if (typeof backgroundAllowed === 'function' && !backgroundAllowed(identity)) return false;
    return true;
  }

  async function classifySignalAi(identity, sig) {
    const sLib = signalsLibOf(identity);
    const projects = (typeof projectAboutList === 'function' ? projectAboutList(sLib.person) : []).slice(0, 40);
    const projInputs = projects.map(p => ({ name: p.name, about: String(p.text || p.title || '').slice(0, 400) }));
    const res = await aiProgram('signal_classify', {
      source: sig.source,
      account: sig.account || '',
      channel: sig.channel || '',
      sender: sig.sender || '',
      trust: sig.trust || 'external',
      title: sig.title || '',
      body: String(sig.body || '').slice(0, 3000),
      projects: projInputs,
    }, {
      identity,
      person: programPerson ? programPerson(identity) : undefined,
      caller: { kind: 'chattering', role: 'signal_classify', signal: sig.id },
    });
    if (!res || typeof res !== 'object') return null;

    const validProj = res.project && res.project !== 'none' && projects.some(p => p.name === res.project)
      ? res.project
      : null;
    // Security invariant: external signals cannot self-classify as an auto-executable `command`
    let kind = S.CLASS_SET.has(res.kind) ? res.kind : 'context';
    if (kind === 'command' && sig.trust !== 'self') {
      kind = 'intention';
    }
    const updated = await signalsOp(sLib, 'update', sig.id, {
      ...(validProj && res.certain === 'yes' ? { project: validProj } : {}),
      classification: {
        kind,
        project: validProj,
        certain: res.certain === 'yes',
        summary: S.cleanStr(res.summary || '', 500),
        actionable: res.actionable === 'yes',
        by: 'ai',
        at: new Date().toISOString(),
      },
    });
    try { if (typeof indexSignal === 'function') indexSignal(sLib, updated); } catch {}
    if (typeof broadcast === 'function') {
      broadcast(sLib.person.id, { type: 'signals', action: 'classified', id: sig.id, signal: updated });
    }
    return updated;
  }

  // ---- Systems Evaluation & 3-Tier Execution Funnel ------------------------

  async function evaluateSystemsForSignal(identity, signal) {
    const sysLib = systemsLibOf(identity);
    const systems = await systemsOp(sysLib, 'listSystems');
    const triggered = [];
    for (const sys of systems) {
      if (!sys || !sys.enabled) continue;
      const matched = (sys.triggers || []).some(t => t && t.kind === 'signal' && S.matchSignalFilter(signal, t.filter || {}));
      if (!matched) continue;
      const run = await fireSystem(identity, sys, {
        triggerKind: 'signal',
        signal,
        dedupeKey: signal.dedupeKey,
        threadKey: signal.threadId || signal.id,
      });
      if (run) triggered.push(run);
    }
    return triggered;
  }

  async function fireSystem(identity, system, triggerCtx = {}) {
    const sysLib = systemsLibOf(identity);
    const isManual = triggerCtx.triggerKind === 'manual';
    const dedupeKey = triggerCtx.dedupeKey || null;
    const threadKey = triggerCtx.threadKey || (triggerCtx.signal && triggerCtx.signal.threadId) || null;

    // 1. Check concurrency / cooldown / daily cap / dedupe (skipped for explicit manual Run Now)
    if (!isManual) {
      const lim = await systemsOp(sysLib, 'checkLimits', system.id, {
        ...(system.limits || {}),
        dedupeKey,
      });
      if (!lim.allowed) {
        log(`system ${system.slug} skipped: ${lim.reason}`);
        return null;
      }
    }

    // 2. Optional Tier-1 AI Gate (cheap FunctAI call logged & ratable in #programs)
    if (!isManual && system.gate && system.gate.enabled && system.gate.condition && aiProgram) {
      if (typeof backgroundAllowed !== 'function' || backgroundAllowed(identity)) {
        try {
          const eventPreview = triggerCtx.signal
            ? S.renderSignalContext(triggerCtx.signal, { maxBodyChars: 2400 })
            : JSON.stringify(triggerCtx.checkResult || triggerCtx.webhookPayload || {}).slice(0, 2400);
          const gateRes = await aiProgram('system_gate', {
            system_name: system.name,
            condition: system.gate.condition,
            event: eventPreview,
          }, {
            identity,
            person: programPerson ? programPerson(identity) : undefined,
            caller: { kind: 'chattering', role: 'system_gate', system: system.id },
          });
          if (gateRes && gateRes.should_trigger === 'no') {
            const skippedRun = await systemsOp(sysLib, 'createRun', {
              systemId: system.id,
              systemSlug: system.slug,
              triggerKind: triggerCtx.triggerKind || 'signal',
              signalId: triggerCtx.signal ? triggerCtx.signal.id : null,
              dedupeKey,
              threadKey,
              status: 'skipped_gate',
              summary: S.cleanStr(gateRes.reason || 'Gate decided not to trigger', 400),
              finishedAt: new Date().toISOString(),
            });
            if (typeof broadcast === 'function') {
              broadcast(sysLib.person.id, { type: 'systems', action: 'run', systemId: system.id, run: skippedRun });
            }
            return skippedRun;
          }
        } catch (e) {
          log(`gate error on ${system.slug} (falling through):`, e.message);
        }
      }
    }

    // 3. Trust Ceiling Enforcement (prompt injection defense)
    const access = Sys.effectiveAccessMode(system, triggerCtx);

    // 4. Resolve existing v2 conversation if sessionPolicy is `per_thread` or `persistent`
    let conversationId = null;
    const sessPolicy = (system.execution && system.execution.sessionPolicy) || 'fresh';
    const sessionLookupKey = sessPolicy === 'persistent'
      ? '__persistent__'
      : (sessPolicy === 'per_thread' && threadKey ? threadKey : null);
    if (sessionLookupKey) {
      conversationId = await systemsOp(sysLib, 'getThreadSession', system.id, sessionLookupKey).catch(() => null);
    }

    const runId = Sys.makeRunId();
    const run = await systemsOp(sysLib, 'createRun', {
      id: runId,
      systemId: system.id,
      systemSlug: system.slug,
      triggerKind: triggerCtx.triggerKind || 'manual',
      signalId: triggerCtx.signal ? triggerCtx.signal.id : null,
      dedupeKey,
      threadKey: sessionLookupKey || threadKey,
      conversationId,
      status: 'running',
      summary: access.clamped ? access.reason : '',
      meta: {
        accessMode: access.accessMode,
        accessClamped: access.clamped,
        agentId: (system.execution && system.execution.agentId) || 'pi',
        modelId: (system.execution && system.execution.modelId) || null,
      },
    });

    if (typeof broadcast === 'function') {
      broadcast(sysLib.person.id, { type: 'systems', action: 'run', systemId: system.id, run });
    }

    // 5. Dynamic project/cwd routing + cross-source context hydration + v2 turn launch
    const effectiveProject = system.project
      || (triggerCtx.signal && Array.isArray(triggerCtx.signal.projects) && triggerCtx.signal.projects[0])
      || (triggerCtx.signal && triggerCtx.signal.classification && triggerCtx.signal.classification.project)
      || null;
    const sLib = signalsLibOf(identity);
    const relatedSignals = await gatherRelatedContext(sLib, triggerCtx.signal || null, {
      project: effectiveProject,
      limit: 12,
      windowDays: 14,
    }).catch(() => []);
    const prompt = Sys.buildSystemTurnPrompt(system, triggerCtx, {
      runId,
      effectiveProject,
      relatedSignals,
    });
    const cwd = system.cwd || (effectiveProject && typeof resolveProjectCwd === 'function' ? resolveProjectCwd(identity, effectiveProject) : '') || '';
    const execCfg = system.execution || {};
    const target = {
      agentId: execCfg.agentId || 'pi',
      accountId: execCfg.accountId || 'default',
      modelId: execCfg.modelId || null,
      effort: execCfg.effort || 'normal',
    };

    try {
      const launched = await launchV2Turn(identity, {
        conversationId,
        title: `${system.name}${effectiveProject && !system.project ? ` (${effectiveProject})` : ''}${triggerCtx.signal ? ' · ' + S.cleanStr(triggerCtx.signal.title, 42) : ''}`,
        cwd,
        projectId: effectiveProject || '',
        text: prompt,
        targets: [target],
        accessMode: access.accessMode,
        projectMemory: execCfg.projectMemory || 'core',
        meta: {
          systemId: system.id,
          systemSlug: system.slug,
          systemName: system.name,
          systemRunId: runId,
          triggerKind: triggerCtx.triggerKind || 'manual',
          signalId: triggerCtx.signal ? triggerCtx.signal.id : null,
          relatedCount: relatedSignals.length,
          silentByDefault: true,
        },
      });

      const convId = (launched && launched.conversation && launched.conversation.id) || conversationId || null;
      if (convId && sessionLookupKey) {
        await systemsOp(sysLib, 'setThreadSession', system.id, sessionLookupKey, convId).catch(() => {});
      }
      const updated = await systemsOp(sysLib, 'updateRun', runId, { conversationId: convId });
      activeRunWatchers.set(runId, { personId: sysLib.person.id, system, lib: sysLib, conversationId: convId });

      // If launchV2Turn returned a completion promise (or settles immediately in tests), finalize on settle
      if (launched && launched.completion && typeof launched.completion.then === 'function') {
        launched.completion
          .then(out => finalizeRun(identity, runId, out))
          .catch(err => finalizeRun(identity, runId, { error: err && err.message ? err.message : String(err) }));
      }
      return updated;
    } catch (err) {
      const failed = await systemsOp(sysLib, 'updateRun', runId, {
        status: 'failed',
        error: err && err.message ? err.message : String(err),
        finishedAt: new Date().toISOString(),
      });
      if (typeof broadcast === 'function') {
        broadcast(sysLib.person.id, { type: 'systems', action: 'run', systemId: system.id, run: failed });
      }
      return failed;
    }
  }

  // Called by `system_notify` tool/endpoint OR on run completion to deliver a notification cleanly.
  async function notifyFromRun(identity, { runId = null, conversationId = null, title = '', body = '', urgency = 'normal' } = {}) {
    const sysLib = systemsLibOf(identity);
    let run = null;
    if (runId) {
      const runs = await systemsOp(sysLib, 'listRuns', { limit: 100 });
      run = runs.find(r => r.id === runId) || null;
    }
    if (!run && conversationId) {
      const cleanId = String(conversationId).replace(/^v2:/, '');
      run = await systemsOp(sysLib, 'findRunByConversation', cleanId);
    }
    const sys = run ? await systemsOp(sysLib, 'getSystem', run.systemSlug).catch(() => null) : null;
    const finalTitle = S.cleanStr(title || (sys ? sys.name : 'Chattering System'), 140);
    const finalBody = S.cleanStr(body || '', 600);
    const convKey = (run && run.conversationId) ? 'v2:' + run.conversationId : (conversationId || null);

    if (run) {
      await systemsOp(sysLib, 'updateRun', run.id, {
        notified: true,
        summary: finalBody || finalTitle,
        meta: { notifiedTitle: finalTitle, urgency },
      });
    }

    if (typeof notifyPerson === 'function') {
      await notifyPerson(sysLib.person.id, {
        kind: urgency === 'high' ? 'attention' : 'reply',
        title: finalTitle,
        body: finalBody,
        key: convKey,
        url: convKey ? `/#chat=${encodeURIComponent(convKey)}` : '/#systems',
        tag: sys ? `system:${sys.id}` : `system:${run ? run.id : 'alert'}`,
      });
    }
    if (typeof broadcast === 'function') {
      broadcast(sysLib.person.id, { type: 'systems', action: 'notified', runId: run && run.id, systemId: sys && sys.id, title: finalTitle, body: finalBody, key: convKey });
    }
    return { ok: true, notified: true, runId: run && run.id, key: convKey };
  }

  async function finalizeRun(identity, runId, { text = '', error = null } = {}) {
    const watcher = activeRunWatchers.get(runId);
    activeRunWatchers.delete(runId);
    const sysLib = (watcher && watcher.lib) || systemsLibOf(identity);
    const runs = await systemsOp(sysLib, 'listRuns', { limit: 100 });
    const run = runs.find(r => r.id === runId);
    if (!run) return null;
    const sys = (watcher && watcher.system) || await systemsOp(sysLib, 'getSystem', run.systemSlug).catch(() => null);
    const finishedAt = new Date().toISOString();

    if (error) {
      const updated = await systemsOp(sysLib, 'updateRun', runId, {
        status: 'failed',
        error: String(error).slice(0, 600),
        finishedAt,
      });
      if (typeof broadcast === 'function') {
        broadcast(sysLib.person.id, { type: 'systems', action: 'run', systemId: run.systemId, run: updated });
      }
      return updated;
    }

    const answer = String(text || '').trim();
    const notifyLine = /^NOTIFY:\s*(.+)$/im.exec(answer);
    const quietLine = /^QUIET:\s*(.+)$/im.exec(answer);
    const policy = (sys && sys.notify && sys.notify.policy) || 'noteworthy';
    let alreadyNotified = Boolean(run.notified);

    if (!alreadyNotified && (policy === 'always' || (policy === 'noteworthy' && notifyLine))) {
      const msg = (notifyLine && notifyLine[1]) || answer.split('\n')[0] || 'Completed';
      await notifyFromRun(identity, {
        runId,
        conversationId: run.conversationId,
        title: sys ? sys.name : 'System update',
        body: msg.slice(0, 400),
      });
      alreadyNotified = true;
    }

    const summary = run.summary
      || (notifyLine && notifyLine[1])
      || (quietLine && quietLine[1])
      || answer.split('\n').find(l => l.trim()) || 'Completed';
    const status = alreadyNotified ? 'notified' : (policy === 'noteworthy' || quietLine ? 'quiet' : 'completed');

    const updated = await systemsOp(sysLib, 'updateRun', runId, {
      status,
      notified: alreadyNotified,
      summary: S.cleanStr(summary, 500),
      finishedAt,
    });
    if (typeof broadcast === 'function') {
      broadcast(sysLib.person.id, { type: 'systems', action: 'run', systemId: run.systemId, run: updated });
    }
    return updated;
  }

  // ---- Connector Polling & Scheduler Tick ----------------------------------

  async function pollOneConnector(identity, connectorId) {
    const sLib = signalsLibOf(identity);
    const flightKey = `${sLib.person.id}:${connectorId}`;
    const existing = connectorInFlight.get(flightKey);
    if (existing) return existing;
    const run = (async () => {
      const conn = await signalsOp(sLib, 'getConnector', connectorId, { redact: false });
      if (!conn) throw S.fail('connector not found', 404);
      const cursors = await signalsOp(sLib, 'getCursors').catch(() => ({}));
      const cursor = cursors[conn.id] || {};
      const prevSnapshot = conn.kind === 'web' || (conn.kind === 'slack' && conn.config && conn.config.mode === 'web')
        ? await signalsOp(sLib, 'getSnapshot', conn.id).catch(() => '')
        : '';

      try {
        const res = await connectorOp(sLib, 'poll', conn, { cursor, prevSnapshot });
        if (res.nextSnapshot !== undefined && res.nextSnapshot !== prevSnapshot) {
          await signalsOp(sLib, 'saveSnapshot', conn.id, res.nextSnapshot).catch(() => {});
        }
        await signalsOp(sLib, 'setCursor', conn.id, {
          ...(res.nextCursor || {}),
          lastError: null,
          needsSignIn: Boolean(res.needsSignIn),
          signinUrl: res.signinUrl || null,
        });

        // Notify once if a Web Watcher session expired instead of silently failing
        if (res.needsSignIn && !cursor.needsSignIn && typeof notifyPerson === 'function') {
          await notifyPerson(sLib.person.id, {
            kind: 'attention',
            title: `${conn.name} needs sign-in`,
            body: `Your browser session for ${conn.name} redirected to login. Sign in on ${(conn.config && conn.config.browserHost) || 'your browser'} to resume watching.`,
            url: '/#systems',
            tag: `signin:${conn.id}`,
          });
        }

        const ingested = (res.signals && res.signals.length)
          ? await ingestSignals(identity, res.signals)
          : { insertedCount: 0, skipped: 0, items: [] };

        return {
          ok: !res.needsSignIn,
          needsSignIn: Boolean(res.needsSignIn),
          signinUrl: res.signinUrl || null,
          fetched: (res.signals || []).length,
          inserted: ingested.insertedCount,
          skipped: ingested.skipped,
        };
      } catch (err) {
        await signalsOp(sLib, 'setCursor', conn.id, {
          status: 'error',
          lastError: err && err.message ? err.message : String(err),
        }).catch(() => {});
        throw err;
      }
    })();
    connectorInFlight.set(flightKey, run);
    try { return await run; } finally {
      if (connectorInFlight.get(flightKey) === run) connectorInFlight.delete(flightKey);
    }
  }

  async function tickPerson(identity, now = new Date()) {
    const sLib = signalsLibOf(identity);
    const sysLib = systemsLibOf(identity);
    const nowMs = now.getTime();
    const summary = { connectorsPolled: 0, schedulesFired: 0, checksFired: 0 };

    // 1. Poll due pull-based connectors
    const connectors = await signalsOp(sLib, 'listConnectors', { redact: false }).catch(() => []);
    for (const conn of connectors) {
      if (!conn || !conn.enabled) continue;
      if (conn.kind === 'android' || conn.kind === 'desktop') continue;
      const key = `${sLib.person.id}:${conn.id}`;
      const dueAt = connectorNextPoll.get(key) || 0;
      if (nowMs < dueAt) continue;
      connectorNextPoll.set(key, nowMs + Math.max(15, Number(conn.pollIntervalSec) || 120) * 1000);
      summary.connectorsPolled++;
      try {
        await pollOneConnector(identity, conn.id);
      } catch (e) {
        log(`connector ${conn.name} (${conn.kind}) poll error:`, e.message);
      }
    }

    // 2. Evaluate schedule & local check triggers on enabled Systems
    const systems = await systemsOp(sysLib, 'listSystems').catch(() => []);
    for (const sys of systems) {
      if (!sys || !sys.enabled) continue;
      const triggers = Array.isArray(sys.triggers) ? sys.triggers : [];
      for (let idx = 0; idx < triggers.length; idx++) {
        const t = triggers[idx];
        if (!t) continue;
        if (t.kind === 'schedule') {
          const st = await systemsOp(sysLib, 'getTriggerState', sys.id, idx);
          let due = false;
          let nextKey = '';
          if (t.cron) {
            const parts = Sys.datePartsInTz(now, t.tz || '');
            nextKey = parts.minuteKey;
            if (st.last_key !== nextKey && Sys.cronMatchesDate(t.cron, now, t.tz || '')) {
              due = true;
            }
          } else if (t.intervalSec > 0) {
            const lastMs = st.last_run_at ? Date.parse(st.last_run_at) : 0;
            if (!lastMs || (nowMs - lastMs) >= t.intervalSec * 1000) {
              due = true;
              nextKey = String(Math.floor(nowMs / 1000));
            }
          }
          if (due) {
            await systemsOp(sysLib, 'setTriggerState', sys.id, idx, { last_key: nextKey, last_run_at: now.toISOString() });
            await fireSystem(identity, sys, {
              triggerKind: 'schedule',
              dedupeKey: `sched:${sys.id}:${idx}:${nextKey}`,
              threadKey: `sched:${sys.id}`,
            });
            summary.schedulesFired++;
          }
        } else if (t.kind === 'check' && t.command) {
          const st = await systemsOp(sysLib, 'getTriggerState', sys.id, idx);
          const lastMs = st.last_run_at ? Date.parse(st.last_run_at) : 0;
          if (lastMs && (nowMs - lastMs) < (t.intervalSec || 300) * 1000) continue;

          const cwd = t.cwd || sys.cwd || (sys.project && typeof resolveProjectCwd === 'function' ? resolveProjectCwd(identity, sys.project) : '') || undefined;
          const res = await connectorOp(sLib, 'check', { command: t.command, cwd }).catch(e => ({
            ok: false, exitCode: 1, stdout: '', stderr: e.message, ms: 0,
          }));
          const outHash = crypto.createHash('sha256').update(`${res.exitCode}\0${res.stdout}\0${res.stderr}`).digest('hex').slice(0, 16);
          await systemsOp(sysLib, 'setTriggerState', sys.id, idx, {
            last_hash: outHash,
            last_exit: res.exitCode,
            last_run_at: now.toISOString(),
          });

          let shouldFire = false;
          if (t.triggerOn === 'always') shouldFire = true;
          else if (t.triggerOn === 'nonzero') shouldFire = res.exitCode !== 0;
          else if (t.triggerOn === 'change') shouldFire = Boolean(st.last_hash) && st.last_hash !== outHash;
          else if (t.triggerOn === 'match' && t.match) {
            const combined = `${res.stdout}\n${res.stderr}`;
            try { shouldFire = new RegExp(t.match, 'i').test(combined); }
            catch { shouldFire = combined.toLowerCase().includes(t.match.toLowerCase()); }
          }

          if (shouldFire) {
            await fireSystem(identity, sys, {
              triggerKind: 'check',
              checkResult: { ...res, command: t.command },
              dedupeKey: `check:${sys.id}:${idx}:${outHash}`,
              threadKey: `check:${sys.id}`,
            });
            summary.checksFired++;
          }
        }
      }
    }
    return summary;
  }

  async function tickAll(now = new Date()) {
    if (ticking) return;
    ticking = true;
    try {
      const people = typeof listPeople === 'function' ? listPeople() : [];
      for (const person of people) {
        if (!person) continue;
        const identity = identityOfPerson ? identityOfPerson(person) : { tier: 'member', user: person };
        try {
          await tickPerson(identity, now);
        } catch (e) {
          log(`tickPerson(${person.id}) error:`, e.message);
        }
      }
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tickAll().catch(() => {}); }, Math.max(5000, Number(tickMs) || DEFAULT_TICK_MS));
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  // ---- High-level AI Drafting (Prompt → Editable System Definition) --------

  async function draftSystemFromPrompt(identity, rawPrompt) {
    const text = String(rawPrompt || '').trim();
    if (!text) throw S.fail('describe what you want the system to watch and do');
    const sLib = signalsLibOf(identity);
    const projects = typeof projectAboutList === 'function' ? projectAboutList(sLib.person) : [];
    const connectors = await signalsOp(sLib, 'listConnectors', { redact: true }).catch(() => []);

    if (aiProgram && (typeof backgroundAllowed !== 'function' || backgroundAllowed(identity))) {
      try {
        const res = await aiProgram('system_draft', {
          request: text,
          projects: projects.slice(0, 30).map(p => p.name),
          connectors: connectors.map(c => ({ id: c.id, kind: c.kind, name: c.name, account: c.account })),
        }, {
          identity,
          person: programPerson ? programPerson(identity) : undefined,
          caller: { kind: 'chattering', role: 'system_draft' },
        });
        if (res && typeof res === 'object' && res.name) {
          const triggers = [];
          const tKind = String(res.trigger_kind || 'signal').toLowerCase();
          if (tKind === 'schedule') {
            triggers.push({ kind: 'schedule', cron: res.cron || '0 9 * * *' });
          } else if (tKind === 'check') {
            triggers.push({ kind: 'check', command: res.check_command || 'true', intervalSec: 300, triggerOn: 'nonzero' });
          } else if (tKind === 'webhook') {
            triggers.push({ kind: 'webhook', label: res.name });
          } else {
            triggers.push({
              kind: 'signal',
              filter: {
                sources: Array.isArray(res.sources) ? res.sources.filter(s => S.SOURCE_SET.has(s)) : [],
                channels: Array.isArray(res.channels) ? res.channels : [],
                senders: Array.isArray(res.senders) ? res.senders : [],
                contains: Array.isArray(res.contains) ? res.contains : [],
              },
            });
          }
          const drafted = Sys.normalizeSystem({
            name: res.name,
            summary: res.summary || text.slice(0, 180),
            enabled: false,
            project: res.project && res.project !== 'none' ? res.project : null,
            triggers,
            gate: {
              enabled: Boolean(res.gate_condition && String(res.gate_condition).trim()),
              condition: res.gate_condition || '',
            },
            execution: {
              agentId: res.agent_id || 'pi',
              accessMode: res.access_mode || 'ask',
              sessionPolicy: res.session_policy || 'fresh',
            },
            notify: { policy: res.notify_policy || 'noteworthy' },
            prompt: res.prompt || text,
          });
          return { draft: drafted, by: 'ai' };
        }
      } catch (e) {
        log('system_draft AI fallback:', e.message);
      }
    }

    return { draft: Sys.heuristicDraftSystem(text, { projects }), by: 'heuristic' };
  }

  async function draftWebExtractor(identity, { browserHost = 'spark', url, goal = '' } = {}) {
    const sLib = signalsLibOf(identity);
    const page = await connectorOp(sLib, 'inspectWebPage', { browserHost, url });
    if (aiProgram && (typeof backgroundAllowed !== 'function' || backgroundAllowed(identity))) {
      try {
        const res = await aiProgram('web_extractor_draft', {
          url: (page && page.url) || url,
          title: (page && page.title) || '',
          goal: goal || 'Extract new messages, notifications, orders, or activity items from this page.',
          samples: JSON.stringify((page && page.samples) || []).slice(0, 6000),
        }, {
          identity,
          person: programPerson ? programPerson(identity) : undefined,
          caller: { kind: 'chattering', role: 'web_extractor_draft' },
        });
        if (res && res.extract_js) {
          return { page, extractJs: res.extract_js, waitSelector: res.wait_selector || '', notes: res.notes || '', by: 'ai' };
        }
      } catch (e) {
        log('web_extractor_draft AI fallback:', e.message);
      }
    }
    return {
      page,
      extractJs: '',
      waitSelector: '',
      notes: 'Using zero-code smart text-diff mode (no custom JS needed).',
      by: 'fallback',
    };
  }

  return {
    ingestSignals,
    classifySignalAi,
    evaluateSystemsForSignal,
    fireSystem,
    notifyFromRun,
    finalizeRun,
    pollOneConnector,
    tickPerson,
    tickAll,
    start,
    stop,
    draftSystemFromPrompt,
    draftWebExtractor,
  };
}

module.exports = { createSystemsEngine };
