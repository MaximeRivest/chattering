'use strict';
// Chattering Universal Goal & Cross-Pollinating Autoresearch Manager.
//
// Zero direct `fs` or `child_process` calls (100% disk-ratchet clean, design/106).
// Orchestrates long-running autonomous goals and population-based autoresearch
// across ALL 5 harnesses (Antigravity, Claude Code, Codex, Pi, Muse) and ALL
// configured subscription accounts:
//   - `failover`: ordered harness/account pool with automatic rate/plan-limit
//     failover, reset-time waiting (`waiting_reset`), and context compaction.
//   - `compete`: parallel multi-harness attempts in isolated git worktrees
//     scored by deterministic verifier commands and/or independent cross-harness
//     read-only judges.
//   - `cross_pollinate`: evolutionary multi-round competition where every round
//     branches from the current Champion commit AND feeds every peer's
//     hypotheses, diffs, measurements, failures, and ideas-to-steal into the
//     next round's harnesses — plus on-demand multi-branch Crossover synthesis.

const { ACCESS_RANK, normalizeAccessMode, normalizeAgentId } = require('./delegation-manager.js');
const { providerErrorText } = require('../protocol/schema.js');

const RATE_LIMIT_RE = /\b(429|503|rate[ -]?limit|usage[ -]?limit|quota|resource[ _-]?exhausted|too many requests|credit balance|plan(?:'s)? .*limit|overloaded|no capacity|high traffic|service unavailable)\b/i;
const AUTH_FAILURE_RE = /\b(401|403|unauthorized|unauthenticated|invalid[ _-]?api[ _-]?key|invalid_grant|authentication[ _-]?(?:failed|required|error)|not[ _-]?logged[ _-]?in|not[ _-]?signed[ _-]?in|login[ _-]?required|please[ _-]?log ?in|token[ _-]?expired|refresh[ _-]?token.*expired|session[ _-]?expired|re-?authenticate|credentials? (?:missing|invalid|expired)|oauth.*(?:expired|revoked|invalid|failed)|account.*not signed in)\b/i;
const DEFAULT_COOLDOWN_MS = 3 * 60 * 1000;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 25 * 60 * 1000;
const DEFAULT_JUDGE_TIMEOUT_MS = 5 * 60 * 1000;

const EXPLORATION_LENSES = [
  'Focus on the cleanest, most principled architectural solution with minimal complexity and strong invariants.',
  'Focus on maximum measurable leverage (algorithmic, structural, or performance improvement) — avoid timid incremental tweaks.',
  'Challenge implicit assumptions and explore a structurally distinct alternative approach from the obvious first idea.',
  'Focus on edge cases, robustness, verification thoroughness, and eliminating hidden failure modes.',
];

function seatKey(s) {
  if (!s) return '';
  return `${s.agentId || ''}:${s.accountId || 'default'}:${s.modelId || ''}`;
}

function seatLabel(s) {
  if (!s) return 'AI';
  const acct = s.accountId && s.accountId !== 'default' ? ` (${s.accountId})` : '';
  const model = s.modelLabel && s.modelLabel !== s.agentId ? ` · ${s.modelLabel}` : (s.modelId && s.modelId !== s.agentId ? ` · ${s.modelId}` : '');
  return `${s.agentId || 'ai'}${acct}${model}`;
}

function isBetterMetric(candidate, best, direction = 'maximize') {
  if (candidate == null || !Number.isFinite(Number(candidate))) return false;
  if (best == null || !Number.isFinite(Number(best))) return true;
  return direction === 'minimize' ? Number(candidate) < Number(best) : Number(candidate) > Number(best);
}

function meetsMetricTarget(value, target, direction = 'maximize') {
  if (value == null || target == null) return false;
  const v = Number(value);
  const t = Number(target);
  if (!Number.isFinite(v) || !Number.isFinite(t)) return false;
  return direction === 'minimize' ? v <= t : v >= t;
}

function parseJudgeOutput(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidates = [fenced ? fenced[1].trim() : null, raw];
  const braceStart = raw.indexOf('{');
  const braceEnd = raw.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    candidates.push(raw.slice(braceStart, braceEnd + 1));
  }
  for (const c of candidates) {
    if (!c) continue;
    try {
      const obj = JSON.parse(c);
      if (obj && typeof obj === 'object') {
        const verdictRaw = String(obj.verdict || (obj.achieved ? 'achieved' : 'continue')).toLowerCase();
        const verdict = ['achieved', 'continue', 'blocked', 'discard'].includes(verdictRaw) ? verdictRaw : (obj.achieved ? 'achieved' : 'continue');
        const score = obj.score != null && Number.isFinite(Number(obj.score)) ? Number(obj.score) : null;
        return {
          achieved: Boolean(obj.achieved || verdict === 'achieved'),
          verdict,
          score,
          strengths: Array.isArray(obj.strengths) ? obj.strengths.map(String) : (obj.strengths ? [String(obj.strengths)] : []),
          weaknesses: Array.isArray(obj.weaknesses) ? obj.weaknesses.map(String) : (obj.weaknesses ? [String(obj.weaknesses)] : []),
          ideasToSteal: Array.isArray(obj.ideas_to_steal || obj.ideasToSteal)
            ? (obj.ideas_to_steal || obj.ideasToSteal).map(String)
            : [],
          summary: String(obj.summary || obj.reason || '').trim(),
        };
      }
    } catch {}
  }
  const achieved = /\bGOAL_ACHIEVED\b|\bachieved\s*:\s*true\b/i.test(raw);
  return {
    achieved,
    verdict: achieved ? 'achieved' : 'continue',
    score: null,
    strengths: [],
    weaknesses: [],
    ideasToSteal: [],
    summary: raw.slice(0, 600),
  };
}

function extractInsightFromText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const m = /(?:key[_ ]insight|approach|summary|takeaway)\s*[:\-]\s*(.+)/i.exec(s);
  if (m && m[1]) return m[1].trim().slice(0, 400);
  const firstPara = s.split(/\n\s*\n/).find(p => p.trim().length > 20) || s;
  return firstPara.replace(/\s+/g, ' ').trim().slice(0, 320);
}

class GoalManager {
  constructor({
    notebook,
    delegations,
    onConversationSynced = null,
    attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
    judgeTimeoutMs = DEFAULT_JUDGE_TIMEOUT_MS,
  } = {}) {
    this.notebook = notebook;
    this.delegations = delegations;
    this.onConversationSynced = onConversationSynced;
    this.attemptTimeoutMs = Math.max(200, Number(attemptTimeoutMs) || DEFAULT_ATTEMPT_TIMEOUT_MS);
    this.judgeTimeoutMs = Math.max(200, Number(judgeTimeoutMs) || DEFAULT_JUDGE_TIMEOUT_MS);
    this._activeLoops = new Map(); // goalId -> { controller, waitTimer, ctx, seatCooldowns: Map, seatAuthFailures: Map, activeDelegationIds: Set }
    this._activeCrossovers = new Map(); // goalId -> Set<tempLoop>
    this._attemptSignals = new Map(); // childConvId -> { status, summary, evidence }
  }

  close() {
    for (const [, loop] of this._activeLoops) {
      if (loop.waitTimer) clearTimeout(loop.waitTimer);
      try { loop.controller.abort(); } catch {}
    }
    this._activeLoops.clear();
    for (const [, set] of this._activeCrossovers) {
      for (const tempLoop of set) {
        try { tempLoop.controller.abort(); } catch {}
      }
    }
    this._activeCrossovers.clear();
  }

  stopUser(ownerId) {
    if (!ownerId) return 0;
    const target = String(ownerId);
    let stopped = 0;
    for (const [goalId, loop] of [...this._activeLoops]) {
      const loopOwner = (loop && loop.ctx && loop.ctx.ownerId) ? String(loop.ctx.ownerId) : '';
      const goal = this.notebook.getGoal(goalId);
      const conv = goal ? this.notebook.getConversation(goal.conversationId) : null;
      if (loopOwner !== target && (!conv || String(conv.ownerId || '') !== target)) continue;
      if (loop.waitTimer) clearTimeout(loop.waitTimer);
      try { loop.controller.abort(); } catch {}
      this._activeLoops.delete(goalId);
      const xset = this._activeCrossovers.get(goalId);
      if (xset) {
        for (const tempLoop of xset) { try { tempLoop.controller.abort(); } catch {} }
        this._activeCrossovers.delete(goalId);
      }
      if (goal && !['achieved', 'cancelled', 'failed', 'stopped'].includes(goal.status)) {
        try { this.notebook.updateGoal(goalId, { status: 'stopped', nextWork: 'Stopped (access revoked).' }); } catch {}
      }
      stopped++;
    }
    for (const [goalId, set] of [...this._activeCrossovers]) {
      const goal = this.notebook.getGoal(goalId);
      const conv = goal ? this.notebook.getConversation(goal.conversationId) : null;
      if (!conv || String(conv.ownerId || '') !== target) continue;
      for (const tempLoop of set) {
        try { tempLoop.controller.abort(); } catch {}
        stopped++;
      }
      this._activeCrossovers.delete(goalId);
    }
    return stopped;
  }

  _notifySynced(convId) {
    if (typeof this.onConversationSynced === 'function' && convId) {
      try { this.onConversationSynced(convId); } catch {}
    }
  }

  isRunning(goalId) {
    return this._activeLoops.has(goalId);
  }

  // Called by MCP/Pi `goal_progress` tool from any running attempt/worker!
  reportProgress({
    conversationId,
    currentWork = '',
    nextWork = '',
    percentComplete = null,
    hypothesis = '',
    keyInsight = '',
    snoozeMinutes = null,
  } = {}) {
    const goal = this.notebook.getGoalByConversation(conversationId);
    if (!goal) throw Object.assign(new Error('No active Chattering goal found for this conversation.'), { status: 404 });

    const att = this.notebook.getGoalAttemptByChild(conversationId);
    if (att) {
      this.notebook.updateGoalAttempt(att.id, {
        ...(hypothesis ? { hypothesis: String(hypothesis) } : {}),
        ...(keyInsight ? { keyInsight: String(keyInsight) } : {}),
      });
    }

    const patch = {};
    if (currentWork) patch.currentWork = String(currentWork);
    if (nextWork) patch.nextWork = String(nextWork);
    if (percentComplete != null && Number.isFinite(Number(percentComplete))) {
      patch.percentComplete = Math.max(0, Math.min(100, Math.round(Number(percentComplete))));
    }
    if (snoozeMinutes != null && Number.isFinite(Number(snoozeMinutes))) {
      const mins = Math.max(0, Math.min(60, Math.round(Number(snoozeMinutes))));
      patch.meta = { ...(goal.meta || {}), snoozeUntilMs: mins > 0 ? Date.now() + mins * 60000 : null };
    }
    const updated = Object.keys(patch).length ? this.notebook.updateGoal(goal.id, patch) : goal;
    return { goal: updated, attempt: att ? this.notebook.getGoalAttempt(att.id) : null };
  }

  // Called by MCP/Pi `goal_complete` tool from a worker to signal achieved/blocked!
  declareOutcome({ conversationId, status = 'complete', summary = '', evidence = '' } = {}) {
    const goal = this.notebook.getGoalByConversation(conversationId);
    if (!goal) throw Object.assign(new Error('No active Chattering goal found for this conversation.'), { status: 404 });
    const cleanStatus = String(status || 'complete').toLowerCase() === 'blocked' ? 'blocked' : 'complete';
    this._attemptSignals.set(conversationId, {
      status: cleanStatus,
      summary: String(summary || '').slice(0, 3000),
      evidence: String(evidence || '').slice(0, 3000),
      at: Date.now(),
    });
    const att = this.notebook.getGoalAttemptByChild(conversationId);
    if (att && summary) {
      this.notebook.updateGoalAttempt(att.id, { keyInsight: att.keyInsight || String(summary).slice(0, 500) });
    }
    if (cleanStatus === 'complete') {
      this.notebook.updateGoal(goal.id, { percentComplete: 100 });
    }
    return { goal: this.notebook.getGoal(goal.id), recorded: cleanStatus };
  }

  getGoalContextText(conversationId) {
    const goal = this.notebook.getGoalByConversation(conversationId);
    if (!goal) return 'No active Chattering goal for this conversation.';
    const attempts = this.notebook.listGoalAttempts(goal.id);
    const lines = [
      `Chattering Goal ${goal.id} [${goal.mode} · ${goal.strategy} · ${goal.status}]`,
      `Objective: ${goal.objective}`,
      `Round: ${goal.currentRound}/${goal.maxRounds} · Progress: ${goal.percentComplete}% · Tokens: ${goal.tokensUsed}${goal.maxTokens ? '/' + goal.maxTokens : ''} · Time: ${goal.timeUsedSeconds}s`,
    ];
    if (goal.metricName || goal.bestMetric != null) {
      lines.push(`Metric: ${goal.metricName || 'score'} (${goal.metricDirection})${goal.bestMetric != null ? ` · Best: ${goal.bestMetric}` : ''}${goal.metricTarget != null ? ` · Target: ${goal.metricTarget}` : ''}`);
    }
    if (goal.verifyCmd) lines.push(`Verifier command: ${goal.verifyCmd}`);
    if (goal.currentWork) lines.push(`Current work: ${goal.currentWork}`);
    if (goal.nextWork) lines.push(`Next work: ${goal.nextWork}`);
    if (goal.lastDigest) lines.push('\nLatest Cross-Pollination Digest:\n' + goal.lastDigest);
    else if (attempts.length) {
      lines.push(`\nAttempts so far (${attempts.length}):`);
      for (const a of attempts.slice(-8)) {
        lines.push(`  - R${a.roundNum} ${seatLabel(a)} [${a.status}]${a.metricValue != null ? ` metric=${a.metricValue}` : ''}${a.keyInsight ? ` — ${a.keyInsight.slice(0, 140)}` : ''}`);
      }
    }
    return lines.join('\n');
  }

  async normalizeRoster(coordinator, cwd, rawRoster = [], accessMode = 'full', allowNonPi = true) {
    const list = Array.isArray(rawRoster) && rawRoster.length ? rawRoster : [];
    const resolved = [];
    const seen = new Set();

    if (list.length) {
      for (const item of list) {
        if (!item) continue;
        const agentId = normalizeAgentId(item.agentId || item.agent || '');
        if (!allowNonPi && agentId && agentId !== 'pi') {
          throw Object.assign(new Error('Guests can only include Pi in a goal roster.'), { status: 403 });
        }
        const target = await this.delegations.resolveTarget(coordinator, {
          cwd,
          agentId,
          accountId: item.accountId || item.account || 'default',
          modelId: item.modelId || item.model || null,
          effort: item.effort || 'normal',
          accessMode,
        });
        const k = seatKey(target);
        if (!seen.has(k)) {
          seen.add(k);
          resolved.push(target);
        }
      }
    }

    if (!resolved.length) {
      const agents = await this.delegations.listAvailableAgents(coordinator, { cwd });
      const eligible = agents.filter(a => a.available && (allowNonPi || a.agentId === 'pi'));
      if (!eligible.length) {
        throw Object.assign(new Error('No available AI harnesses found to run this goal.'), { status: 409 });
      }
      const first = eligible[0];
      resolved.push({
        agentId: first.agentId,
        accountId: first.account || 'default',
        modelId: first.defaultModelId || (first.models[0] && first.models[0].id) || null,
        modelLabel: (first.models[0] && first.models[0].label) || first.defaultModelId || first.accountLabel || first.agentId,
        effort: 'normal',
      });
    }
    return resolved;
  }

  async startGoal({
    conversationId,
    objective,
    mode = 'goal',
    strategy = '',
    metricName = '',
    metricDirection = 'maximize',
    metricRegex = '',
    metricTarget = null,
    verifyCmd = '',
    verifyTimeoutSec = 120,
    roster = [],
    judge = null,
    accessMode = 'full',
    maxRounds = 12,
    maxTokens = null,
    maxMinutes = null,
    plateauRounds = 0,
    autoApply = false,
    // Runtime context injected by bridge/server
    coordinator,
    hands,
    ownerId = '',
    ownerAccount = '',
    authorUser = null,
    allowNonPi = true,
    getPlanLimits = null,
    onBeforeLaunch = null,
    stopConversation = null,
    loadProjectMemory = null,
  }) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const cleanObjective = String(objective || '').trim();
    if (!cleanObjective) throw Object.assign(new Error('Goal objective is required.'), { status: 400 });

    // Stop any previous active goal loop on this conversation first
    const prev = this.notebook.getDirectGoalForConversation(conversationId);
    if (prev && this._activeLoops.has(prev.id)) {
      await this.pauseGoal(prev.id, { stopConversation });
    }

    const effAccess = normalizeAccessMode(accessMode) || 'full';
    const normRoster = await this.normalizeRoster(coordinator, conv.cwd, roster, effAccess, allowNonPi);

    let normJudge = null;
    if (judge && (judge.agentId || judge.agent || judge.modelId || judge.model)) {
      const jAgent = normalizeAgentId(judge.agentId || judge.agent || '');
      if (!allowNonPi && jAgent && jAgent !== 'pi') {
        throw Object.assign(new Error('Guests can only use Pi as an independent judge.'), { status: 403 });
      }
      normJudge = await this.delegations.resolveTarget(coordinator, {
        cwd: conv.cwd,
        agentId: jAgent,
        accountId: judge.accountId || judge.account || 'default',
        modelId: judge.modelId || judge.model || null,
        effort: judge.effort || 'normal',
        accessMode: 'look',
      });
    }

    let effStrategy = ['failover', 'compete', 'cross_pollinate'].includes(strategy)
      ? strategy
      : (normRoster.length >= 2 ? 'cross_pollinate' : 'failover');

    const gitInfo = conv.cwd
      ? await hands.call('goalGitProbe', [conv.cwd]).catch(() => ({ isGit: false }))
      : { isGit: false };

    let notice = '';
    const canWorktree = Boolean(gitInfo && gitInfo.isGit && gitInfo.headCommit);
    if ((effStrategy === 'compete' || effStrategy === 'cross_pollinate') && normRoster.length > 1 && !canWorktree && effAccess !== 'look') {
      notice = 'Workspace is not a committed git repo — running multi-harness pool in sequential cross-pollinating rounds so agents never overwrite each other.';
    } else if (canWorktree && gitInfo.dirty) {
      notice = 'Workspace has uncommitted changes; isolated competitor worktrees branch from HEAD and leave your working tree untouched until you click Apply Champion.';
    }

    const goal = this.notebook.createGoal({
      conversationId: conv.id,
      objective: cleanObjective,
      mode: mode === 'autoresearch' ? 'autoresearch' : 'goal',
      strategy: effStrategy,
      status: 'active',
      metricName,
      metricDirection: metricDirection === 'minimize' ? 'minimize' : 'maximize',
      metricRegex,
      metricTarget,
      verifyCmd,
      verifyTimeoutSec,
      roster: normRoster,
      judge: normJudge,
      accessMode: effAccess,
      maxRounds,
      maxTokens,
      maxMinutes,
      plateauRounds,
      autoApply: Boolean(autoApply),
      baseCommit: canWorktree ? gitInfo.headCommit : null,
      meta: {
        isGit: canWorktree,
        repoRoot: canWorktree ? gitInfo.repoRoot : null,
        branch: (gitInfo && gitInfo.branch) || '',
        dirtyAtStart: Boolean(gitInfo && gitInfo.dirty),
        notice,
        roundDigests: {},
        seatStatus: {},
      },
    });

    this._notifySynced(conv.id);

    const runtimeCtx = {
      coordinator,
      hands,
      ownerId: ownerId || conv.ownerId || '',
      ownerAccount: ownerAccount || conv.ownerAccount || '',
      authorUser,
      getPlanLimits,
      onBeforeLaunch,
      stopConversation,
      loadProjectMemory,
    };

    this._launchLoop(goal.id, runtimeCtx);
    return { goal: this.notebook.getGoal(goal.id), attempts: [] };
  }

  _launchLoop(goalId, runtimeCtx) {
    if (this._activeLoops.has(goalId)) return;
    const loopState = {
      controller: new AbortController(),
      waitTimer: null,
      ctx: runtimeCtx,
      seatCooldowns: new Map(), // seatKey -> readyAtMs
      seatAuthFailures: new Map(), // seatKey -> { errorText, failedAt }
      activeDelegationIds: new Set(),
    };
    this._activeLoops.set(goalId, loopState);

    this._runGoalLoop(goalId, loopState)
      .catch(err => {
        const cur = this.notebook.getGoal(goalId);
        if (cur && !['paused', 'cancelled', 'achieved'].includes(cur.status)) {
          this.notebook.updateGoal(goalId, {
            status: 'failed',
            errorText: providerErrorText((err && err.message) || String(err)),
          });
        }
      })
      .finally(() => {
        if (loopState.waitTimer) clearTimeout(loopState.waitTimer);
        if (this._activeLoops.get(goalId) === loopState) {
          this._activeLoops.delete(goalId);
        }
      });
  }

  _seatCredAndProvider(seat) {
    const acct = String(seat.accountId || 'default').trim() || 'default';
    if (seat.agentId === 'claude') {
      const prov = acct === 'default' ? 'claude-code' : `claude-code-${acct}`;
      return { cred: `claude:${acct}`, prov };
    }
    if (seat.agentId === 'codex') {
      const cred = acct === 'default' ? 'codex' : `codex:${acct}`;
      return { cred, prov: cred };
    }
    if (seat.agentId === 'agy') {
      const cred = acct === 'default' ? 'agy' : `agy:${acct}`;
      return { cred, prov: cred };
    }
    if (seat.agentId === 'muse') {
      const cred = acct === 'default' ? 'muse' : `muse:${acct}`;
      return { cred, prov: cred };
    }
    if (seat.agentId === 'pi') {
      const raw = String(seat.modelId || '');
      const piProv = raw.includes('/') ? raw.split('/')[0] : '';
      if (piProv === 'claude-code') return { cred: 'claude:default', prov: 'claude-code' };
      const cm = /^claude-code-([a-z0-9][a-z0-9-]*)$/.exec(piProv);
      if (cm) return { cred: `claude:${cm[1]}`, prov: piProv };
      return { cred: piProv ? `pi:${piProv}` : '', prov: piProv };
    }
    return { cred: '', prov: '' };
  }

  async _seatCooldownFromPlanLimits(seat, getPlanLimits) {
    if (typeof getPlanLimits !== 'function') return null;
    try {
      const pl = await Promise.resolve(getPlanLimits());
      if (!pl || typeof pl !== 'object') return null;
      const now = Date.now();
      const { cred: wantCred, prov: wantProv } = this._seatCredAndProvider(seat);

      // 1. Direct provider/route & model-scoped view returned by real `planLimits.view()`
      if (wantProv && pl.models && typeof pl.models === 'object' && seat.modelId) {
        const shortModel = String(seat.modelId).split('/').pop();
        const ms = pl.models[`${wantProv}/${shortModel}`] || pl.models[`${wantProv}/${seat.modelId}`];
        if (ms && (ms.state === 'limited' || Number(ms.usedPercent || 0) >= 98)) {
          const resetMs = Number(ms.until || ms.resetsAt || 0);
          return resetMs > now ? resetMs : (now + DEFAULT_COOLDOWN_MS);
        }
      }
      if (wantProv && pl.providers && typeof pl.providers === 'object' && pl.providers[wantProv]) {
        const ps = pl.providers[wantProv];
        if (ps && (ps.state === 'limited' || Number(ps.usedPercent || 0) >= 98)) {
          const resetMs = Number(ps.until || ps.resetsAt || 0);
          return resetMs > now ? resetMs : (now + DEFAULT_COOLDOWN_MS);
        }
      }

      const pools = Array.isArray(pl.pools) ? pl.pools : (Array.isArray(pl.plans) ? pl.plans : []);
      for (const p of pools) {
        if (!p) continue;
        // 2. Real `planLimits.view().pools` entries carry `routes: [{ cred, providers }]` and `windows: [...]`
        const routeMatch = Array.isArray(p.routes) && p.routes.some(r =>
          r && ((wantCred && r.cred === wantCred)
            || (wantProv && Array.isArray(r.providers) && r.providers.includes(wantProv)))
        );
        if (routeMatch) {
          const wins = Array.isArray(p.windows) ? p.windows : [];
          const blocking = wins.filter(w => w && (w.state === 'limited' || w.limited || Number(w.usedPercent || 0) >= 98));
          if (p.state === 'limited' || blocking.length > 0) {
            const resetMs = Math.max(0, ...blocking.map(w => Number(w.resetsAt || 0)));
            return resetMs > now ? resetMs : (now + DEFAULT_COOLDOWN_MS);
          }
          continue;
        }

        // 3. Simplified pool objects (e.g. direct mocks / legacy shape)
        const prov = String(p.provider || p.harness || p.agentId || p.id || '').toLowerCase();
        const matches = (seat.agentId === 'claude' && prov.includes('claude'))
          || (seat.agentId === 'codex' && (prov.includes('codex') || prov.includes('openai') || prov.includes('chatgpt')))
          || (seat.agentId === 'agy' && (prov.includes('agy') || prov.includes('antigravity') || prov.includes('gemini')))
          || (seat.agentId === 'muse' && prov.includes('muse'))
          || (seat.agentId === 'pi' && seat.modelId && prov && seat.modelId.toLowerCase().includes(prov));
        if (!matches) continue;
        const acct = String(p.account || 'default');
        const seatAcct = String(seat.accountId || 'default');
        if (acct !== seatAcct && !(acct === 'default' && !p.account && seatAcct === 'default')) continue;
        if (p.state === 'limited' || Number(p.usedPercent || 0) >= 98) {
          const resetMs = Number(p.resetsAt || p.resets_at || p.until || 0);
          return resetMs > now ? resetMs : (now + DEFAULT_COOLDOWN_MS);
        }
      }
    } catch {}
    return null;
  }

  async _getHealthySeats(goal, loopState) {
    const now = Date.now();
    const healthy = [];
    const seatStatus = {};
    let earliestReady = Infinity;
    let authFailedCount = 0;
    let coolingDownCount = 0;

    for (let i = 0; i < (goal.roster || []).length; i++) {
      const seat = goal.roster[i];
      const key = seatKey(seat);
      const authFail = loopState.seatAuthFailures && loopState.seatAuthFailures.get(key);
      if (authFail) {
        authFailedCount++;
        seatStatus[key] = { state: 'auth_failed', resetsAt: null, error: authFail.errorText || 'Authentication failed' };
        continue;
      }
      let readyAt = loopState.seatCooldowns.get(key) || 0;
      if (readyAt <= now) {
        const plReset = await this._seatCooldownFromPlanLimits(seat, loopState.ctx.getPlanLimits);
        if (plReset && plReset > now) {
          readyAt = plReset;
          loopState.seatCooldowns.set(key, plReset);
        }
      }
      if (readyAt > now) {
        coolingDownCount++;
        seatStatus[key] = { state: 'cooling_down', resetsAt: readyAt };
        if (readyAt < earliestReady) earliestReady = readyAt;
      } else {
        seatStatus[key] = { state: 'ready', resetsAt: null };
        healthy.push({ seat, seatIndex: i });
      }
    }
    const allAuthFailed = (goal.roster || []).length > 0 && healthy.length === 0 && coolingDownCount === 0 && authFailedCount > 0;
    return {
      healthy,
      seatStatus,
      earliestReady: Number.isFinite(earliestReady) ? earliestReady : null,
      allAuthFailed,
    };
  }

  _checkBudgets(goal, startedAtMs) {
    if (goal.maxTokens && goal.tokensUsed >= goal.maxTokens) {
      return { hit: true, reason: `Token budget reached (${goal.tokensUsed} / ${goal.maxTokens} tokens).` };
    }
    if (goal.maxMinutes) {
      const elapsedSec = Math.max(goal.timeUsedSeconds, Math.floor((Date.now() - startedAtMs) / 1000));
      if (elapsedSec >= goal.maxMinutes * 60) {
        return { hit: true, reason: `Wall-clock time limit reached (${Math.round(elapsedSec / 60)} / ${goal.maxMinutes} min).` };
      }
    }
    if (goal.currentRound >= goal.maxRounds) {
      return { hit: true, reason: `Maximum rounds reached (${goal.currentRound} / ${goal.maxRounds}).` };
    }
    if (goal.plateauRounds > 0 && goal.noImproveRounds >= goal.plateauRounds && goal.bestAttemptId) {
      return { hit: true, reason: `Metric plateau reached (${goal.noImproveRounds} consecutive rounds without beating Champion).` };
    }
    return { hit: false, reason: null };
  }

  _buildCrossPollinationDigest(goal, allAttempts, roundNum) {
    const prevRoundAttempts = allAttempts.filter(a => a.roundNum === roundNum);
    if (!prevRoundAttempts.length) return '';
    const champ = goal.bestAttemptId ? allAttempts.find(a => a.id === goal.bestAttemptId) : null;
    const lines = [`### Cross-Pollination Digest (after Round ${roundNum})`];
    if (champ) {
      const metricPart = champ.metricValue != null ? ` · ${goal.metricName || 'metric'}=${champ.metricValue}` : '';
      lines.push(`**Current Champion:** R${champ.roundNum} ${seatLabel(champ)} (${champ.id})${metricPart}${champ.passed === true ? ' · verifier PASSED' : ''}`);
      if (champ.diffStat) lines.push(`Champion diff:\n\`\`\`\n${champ.diffStat.split('\n').slice(0, 10).join('\n')}\n\`\`\``);
      if (champ.keyInsight) lines.push(`Champion insight: ${champ.keyInsight}`);
    } else {
      lines.push('**Current Champion:** None yet (no candidate has passed all verification gates).');
    }
    lines.push('\n**What each harness/account tried in Round ' + roundNum + ':**');
    for (const a of prevRoundAttempts) {
      const bits = [
        `status=${a.status}`,
        a.passed != null ? `verify=${a.passed ? 'PASS' : 'FAIL'}` : null,
        a.metricValue != null ? `${goal.metricName || 'metric'}=${a.metricValue}` : null,
        a.judgeScore != null ? `judge=${a.judgeScore}` : null,
      ].filter(Boolean).join(' · ');
      lines.push(`- **${seatLabel(a)}** (${a.id}) [${bits}]`);
      if (a.hypothesis) lines.push(`  - Hypothesis: ${a.hypothesis}`);
      if (a.keyInsight) lines.push(`  - Key insight: ${a.keyInsight}`);
      else if (a.summary) lines.push(`  - Summary: ${a.summary.replace(/\s+/g, ' ').slice(0, 260)}`);
      if (a.judgeNotes) lines.push(`  - Judge notes: ${a.judgeNotes.slice(0, 280)}`);
      if (a.errorText) lines.push(`  - Failure/error: ${a.errorText.slice(0, 200)}`);
    }
    return lines.join('\n');
  }

  _buildCandidatePrompt({ goal, roundNum, seatIndex, totalSeats, seat, allAttempts, isParallel }) {
    const lines = [
      '<!-- chattering-goal-turn -->',
      `# Chattering ${goal.mode === 'autoresearch' ? 'Autoresearch' : 'Goal'} — Round ${roundNum}/${goal.maxRounds}`,
      isParallel
        ? `You are Competitor #${seatIndex + 1} of ${totalSeats} (${seatLabel(seat)}) running in an isolated git worktree.`
        : `You are running as ${seatLabel(seat)} in an autonomous multi-turn goal loop.`,
      '',
      '## Objective',
      '<objective>',
      goal.objective,
      '</objective>',
      '',
      '## Verification & Success Contract',
    ];

    if (goal.mode === 'autoresearch') {
      lines.push(`- Optimization target: **${goal.metricDirection}** \`${goal.metricName || 'metric'}\`${goal.bestMetric != null ? ` (current Champion best: **${goal.bestMetric}**)` : ''}${goal.metricTarget != null ? ` (stop target: **${goal.metricTarget}**)` : ''}.`);
      lines.push('- A working baseline is NOT the finish line: test bold, structurally distinct hypotheses and strictly beat the current best measurement without breaking correctness.');
    } else {
      lines.push('- Keep the full original objective intact. Do not shrink scope or settle for a partial/easier approximation.');
      lines.push('- Verify every concrete requirement against real current-state evidence (files, test runs, build output) before declaring completion.');
    }
    if (goal.verifyCmd) {
      lines.push(`- Automated verifier command (will be run after your turn): \`${goal.verifyCmd}\`${goal.metricRegex ? ` (metric regex: \`${goal.metricRegex}\`)` : ''}. Run it yourself to verify before concluding!`);
    }
    if (goal.maxTokens) {
      lines.push(`- Token budget: ${goal.tokensUsed} used / ${goal.maxTokens} max (${Math.max(0, goal.maxTokens - goal.tokensUsed)} remaining).`);
    }

    if (isParallel && roundNum === 1 && totalSeats > 1) {
      const lens = EXPLORATION_LENSES[seatIndex % EXPLORATION_LENSES.length];
      lines.push('', '## Exploration Angle (for population diversity)', lens);
    }

    if (goal.strategy === 'cross_pollinate' && goal.lastDigest) {
      lines.push(
        '',
        '## Cross-Pollination from Previous Round',
        goal.championCommit
          ? 'Your worktree starts directly from the **current Champion\'s verified commit**.'
          : 'No candidate passed all checks yet; study why earlier peers failed so you do not repeat the same mistakes.',
        '',
        goal.lastDigest,
        '',
        '### Cross-Pollination Directive',
        '- Study what the other harnesses/accounts tried above — especially promising techniques from non-winning attempts that have NOT yet been combined with the current Champion!',
        '- Synthesize winning ideas across peers AND explore a genuinely distinct improvement rather than repeating an identical tweak.',
        `- Your distinct exploration angle this round: ${EXPLORATION_LENSES[(seatIndex + roundNum - 1) % EXPLORATION_LENSES.length]}`
      );
    } else if (!isParallel && allAttempts.length > 0) {
      const prev = allAttempts[allAttempts.length - 1];
      lines.push(
        '',
        '## Previous Turn Context',
        `Previous turn (${seatLabel(prev)}, status: ${prev.status}${prev.metricValue != null ? `, metric: ${prev.metricValue}` : ''}):`,
        prev.verifyOutput ? `Verifier output tail:\n\`\`\`\n${prev.verifyOutput.slice(-1500)}\n\`\`\`` : '',
        prev.judgeNotes ? `Judge feedback: ${prev.judgeNotes}` : '',
        prev.errorText ? `Error: ${prev.errorText}` : ''
      );
    }

    lines.push(
      '',
      '## Reporting & Completion Protocol',
      '- Call `goal_progress` with your `hypothesis`, `current_work`, `next_work`, `percent_complete`, and distilled `key_insight` so peer harnesses in the next round can cross-pollinate from your findings.',
      '- When your work is verified and complete (or if you hit an unrecoverable blocker after real attempts), call `goal_complete` with `status: "complete"` (or `"blocked"`) and concrete `evidence`.',
      '- End your response with a concise `Key insight: ...` line summarizing what worked, what did not, and what should be tried next.',
      '<!-- /chattering-goal-turn -->'
    );

    return lines.filter(l => l !== undefined).join('\n');
  }

  _buildCrossoverPrompt({ goal, sourceAttempts, baseAttempt }) {
    const lines = [
      '<!-- chattering-goal-crossover -->',
      `# Chattering Cross-Pollination Synthesis`,
      `Your job is to **combine the strongest verified ideas** from multiple competing harness attempts into ONE superior solution on this fresh worktree (starting from ${baseAttempt ? `${seatLabel(baseAttempt)} (${baseAttempt.id})` : 'base HEAD'}).`,
      '',
      '## Objective',
      '<objective>',
      goal.objective,
      '</objective>',
      '',
      '## Competing Attempts to Synthesize',
    ];

    for (const a of sourceAttempts) {
      const mStr = a.metricValue != null ? ` · ${goal.metricName || 'metric'}=${a.metricValue}` : '';
      lines.push(`### Attempt ${a.id} — R${a.roundNum} ${seatLabel(a)} [${a.status}${mStr}]`);
      if (a.hypothesis) lines.push(`- **Hypothesis:** ${a.hypothesis}`);
      if (a.keyInsight) lines.push(`- **Key insight:** ${a.keyInsight}`);
      if (a.judgeNotes) lines.push(`- **Judge notes:** ${a.judgeNotes}`);
      if (a.diffStat) lines.push(`- **Changed files:**\n\`\`\`\n${a.diffStat}\n\`\`\``);
      if (a.diffPreview) lines.push(`- **Diff excerpt:**\n\`\`\`diff\n${a.diffPreview.slice(0, 6000)}\n\`\`\``);
      if (a.summary) lines.push(`- **Summary:** ${a.summary.slice(0, 1200)}`);
      lines.push('');
    }

    if (goal.verifyCmd) {
      lines.push(`## Verification`, `Run \`${goal.verifyCmd}\` to confirm your combined solution passes cleanly and beats every individual input attempt.`);
    }
    lines.push(
      '',
      'Call `goal_progress` with your synthesis `hypothesis` and `key_insight`, and call `goal_complete` once verified.',
      '<!-- /chattering-goal-crossover -->'
    );
    return lines.join('\n');
  }

  async _runIndependentJudge({ goal, attempt, workCwd, loopState }) {
    if (!goal.judge) return null;
    const judgePrompt = [
      '<!-- chattering-goal-judge -->',
      'You are an independent, read-only verifier/judge auditing a candidate attempt for a Chattering Goal.',
      'Do NOT edit files. Inspect the actual workspace files, git diff, and verifier output carefully.',
      '',
      '## Objective',
      goal.objective,
      '',
      `## Candidate: R${attempt.roundNum} ${seatLabel(attempt)}`,
      attempt.diffStat ? `Diff stat:\n\`\`\`\n${attempt.diffStat}\n\`\`\`` : 'No git diff recorded.',
      attempt.diffPreview ? `Diff preview:\n\`\`\`diff\n${attempt.diffPreview.slice(0, 6000)}\n\`\`\`` : '',
      attempt.verifyOutput ? `Verifier (exit ${attempt.verifyExitCode}, passed=${attempt.passed}${attempt.metricValue != null ? `, metric=${attempt.metricValue}` : ''}):\n\`\`\`\n${attempt.verifyOutput.slice(-3000)}\n\`\`\`` : '',
      attempt.summary ? `Candidate report:\n${attempt.summary.slice(0, 2000)}` : '',
      '',
      'Respond with a single JSON object (inside ```json ... ```):',
      '{ "achieved": boolean, "verdict": "achieved"|"continue"|"blocked"|"discard", "score": 0..100, "strengths": [string], "weaknesses": [string], "ideas_to_steal": [string], "summary": string }',
    ].filter(Boolean).join('\n');

    const conv = this.notebook.getConversation(goal.conversationId);
    const res = await this.delegations.spawnDelegation({
      parentConversationId: goal.conversationId,
      parentAgentId: 'goal-judge',
      title: `Judge R${attempt.roundNum} · ${attempt.agentId}`,
      role: 'Independent Judge',
      prompt: judgePrompt,
      agentId: goal.judge.agentId,
      accountId: goal.judge.accountId || 'default',
      modelId: goal.judge.modelId || null,
      effort: goal.judge.effort || 'normal',
      accessMode: 'look',
      cwd: workCwd,
      memoryCwd: (conv && conv.cwd) || (goal.meta && goal.meta.repoRoot) || workCwd,
      projectId: (conv && conv.projectId) || '',
      area: (conv && conv.meta && conv.meta.focusArea) || '',
      projectMemory: 'core',
      wait: false,
      coordinator: loopState.ctx.coordinator,
      ownerId: loopState.ctx.ownerId,
      ownerAccount: loopState.ctx.ownerAccount,
      authorUser: loopState.ctx.authorUser,
      onBeforeLaunch: loopState.ctx.onBeforeLaunch,
      loadProjectMemory: loopState.ctx.loadProjectMemory || null,
    });
    const judgeDelId = res && res.delegation && res.delegation.id;
    if (!judgeDelId) return null;
    loopState.activeDelegationIds.add(judgeDelId);
    let waitRes;
    try {
      waitRes = await this.delegations.waitForDelegations({
        ids: [judgeDelId],
        mode: 'all',
        timeoutMs: this.judgeTimeoutMs,
        signal: loopState.controller.signal,
      });
    } finally {
      loopState.activeDelegationIds.delete(judgeDelId);
    }
    if (waitRes && (waitRes.timedOut || waitRes.aborted)) {
      await this.delegations.controlDelegation(judgeDelId, 'cancel', {
        stopConversation: loopState.ctx.stopConversation,
      }).catch(() => {});
      return null;
    }
    const del = (waitRes && waitRes.delegations && waitRes.delegations[0]) || this.notebook.getDelegation(judgeDelId);
    const judgeTokens = Number((del && del.stats && ((del.stats.contextTokens || 0) + (del.stats.outputTokens || 0))) || 0);
    const parsed = parseJudgeOutput(del && del.resultSummary);
    return { parsed, judgeTokens, delegationId: del && del.id };
  }

  async _executeOneAttempt({
    goal,
    roundNum,
    seatIndex,
    totalSeats,
    seat,
    kind = 'candidate',
    parentAttemptIds = [],
    prompt,
    baseCommit = null,
    useWorktree = false,
    loopState,
  }) {
    const conv = this.notebook.getConversation(goal.conversationId);
    const repoRoot = (goal.meta && goal.meta.repoRoot) || (conv && conv.cwd) || '';
    const attempt = this.notebook.createGoalAttempt({
      goalId: goal.id,
      conversationId: goal.conversationId,
      roundNum,
      seatIndex,
      kind,
      agentId: seat.agentId,
      accountId: seat.accountId || 'default',
      modelId: seat.modelId || null,
      modelLabel: seat.modelLabel || seat.modelId || seat.agentId,
      effort: seat.effort || 'normal',
      parentAttemptIds,
      baseCommit,
      status: 'running',
    });

    let workCwd = (conv && conv.cwd) || '';
    let worktreePath = null;
    let refName = null;
    const startedAt = Date.now();

    try {
      if (useWorktree && repoRoot && baseCommit) {
        const wt = await loopState.ctx.hands.call('goalWorktreeCreate', [{
          repoRoot,
          goalId: goal.id,
          attemptId: attempt.id,
          baseCommit,
        }]);
        worktreePath = wt.worktreePath;
        refName = wt.refName;
        workCwd = worktreePath;
        this.notebook.updateGoalAttempt(attempt.id, { worktreePath, branchName: refName });
      }

      const roleLabel = kind === 'crossover'
        ? `Crossover R${roundNum}`
        : (totalSeats > 1 ? `Competitor ${seatIndex + 1}/${totalSeats} · R${roundNum}` : `Goal Worker · R${roundNum}`);

      const delRes = await this.delegations.spawnDelegation({
        parentConversationId: goal.conversationId,
        parentAgentId: 'chattering-goal',
        title: `${kind === 'crossover' ? '⇄ Synthesize' : `R${roundNum}`} · ${seatLabel(seat)}`,
        role: roleLabel,
        prompt,
        agentId: seat.agentId,
        accountId: seat.accountId || 'default',
        modelId: seat.modelId || null,
        effort: seat.effort || 'normal',
        accessMode: goal.accessMode,
        cwd: workCwd,
        memoryCwd: (conv && conv.cwd) || repoRoot || workCwd,
        projectId: (conv && conv.projectId) || '',
        area: (conv && conv.meta && conv.meta.focusArea) || '',
        projectMemory: 'core',
        wait: false,
        coordinator: loopState.ctx.coordinator,
        ownerId: loopState.ctx.ownerId,
        ownerAccount: loopState.ctx.ownerAccount,
        authorUser: loopState.ctx.authorUser,
        onBeforeLaunch: loopState.ctx.onBeforeLaunch,
        loadProjectMemory: loopState.ctx.loadProjectMemory || null,
      });

      const delId = delRes.delegation.id;
      const childConvId = delRes.delegation.childConversationId;
      loopState.activeDelegationIds.add(delId);
      this.notebook.updateGoalAttempt(attempt.id, {
        delegationId: delId,
        childConversationId: childConvId,
      });

      // Wait for this competitor turn to finish (abort-safe)
      const waitRes = await this.delegations.waitForDelegations({
        ids: [delId],
        mode: 'all',
        timeoutMs: this.attemptTimeoutMs,
        signal: loopState.controller.signal,
      });
      loopState.activeDelegationIds.delete(delId);

      // Never leave timed-out or aborted subagents running in the worktree!
      if (waitRes.timedOut || waitRes.aborted) {
        await this.delegations.controlDelegation(delId, 'cancel', {
          stopConversation: loopState.ctx.stopConversation,
        }).catch(() => {});
      }

      const finalDel = (waitRes.delegations && waitRes.delegations[0]) || this.notebook.getDelegation(delId);
      const durationSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      const st = (finalDel && finalDel.stats) || {};
      const attemptTokens = Number((st.outputTokens || 0) + (st.contextTokens || 0));

      if (waitRes.timedOut) {
        return this.notebook.updateGoalAttempt(attempt.id, {
          status: 'failed',
          durationSec,
          tokensUsed: attemptTokens,
          errorText: `Subagent timed out after ${Math.max(1, Math.round(this.attemptTimeoutMs / 1000))}s and was cancelled.`,
          summary: (finalDel && finalDel.resultSummary) || null,
        });
      }

      if (waitRes.aborted || (finalDel && finalDel.status === 'cancelled')) {
        return this.notebook.updateGoalAttempt(attempt.id, {
          status: 'cancelled',
          durationSec,
          tokensUsed: attemptTokens,
          errorText: 'Stopped.',
        });
      }

      const rawErr = (finalDel && finalDel.errorText) || '';
      if (finalDel && finalDel.status === 'failed' && RATE_LIMIT_RE.test(rawErr)) {
        const plReset = await this._seatCooldownFromPlanLimits(seat, loopState.ctx.getPlanLimits);
        loopState.seatCooldowns.set(seatKey(seat), plReset || (Date.now() + DEFAULT_COOLDOWN_MS));
        return this.notebook.updateGoalAttempt(attempt.id, {
          status: 'rate_limited',
          durationSec,
          tokensUsed: attemptTokens,
          errorText: rawErr,
        });
      }

      if (finalDel && finalDel.status === 'failed' && AUTH_FAILURE_RE.test(rawErr)) {
        if (loopState.seatAuthFailures) {
          loopState.seatAuthFailures.set(seatKey(seat), { errorText: rawErr, failedAt: Date.now() });
        }
        return this.notebook.updateGoalAttempt(attempt.id, {
          status: 'failed',
          durationSec,
          tokensUsed: attemptTokens,
          errorText: rawErr,
          summary: (finalDel && finalDel.resultSummary) || null,
        });
      }

      if (!finalDel || finalDel.status !== 'completed') {
        return this.notebook.updateGoalAttempt(attempt.id, {
          status: 'failed',
          durationSec,
          tokensUsed: attemptTokens,
          errorText: rawErr || `Subagent ended with status: ${finalDel ? finalDel.status : 'unknown'}`,
          summary: (finalDel && finalDel.resultSummary) || null,
        });
      }

      // 1. Snapshot candidate edits into pinned git commit
      this.notebook.updateGoalAttempt(attempt.id, { status: 'verifying' });
      let snap = { headCommit: baseCommit, refName, hasChanges: false, diffStat: '', diffPreview: '' };
      if (useWorktree && worktreePath && baseCommit) {
        snap = await loopState.ctx.hands.call('goalWorktreeSnapshot', [{
          repoRoot,
          worktreePath,
          baseCommit,
          goalId: goal.id,
          attemptId: attempt.id,
          label: `R${roundNum} ${seatLabel(seat)}`,
        }]);
      }

      // 2. Run deterministic verifier / benchmark command if configured
      let ver = { exitCode: null, passed: null, metricValue: null, output: null, durationSec: 0 };
      if (goal.verifyCmd && workCwd) {
        const vTimeoutSec = goal.verifyTimeoutSec || 120;
        ver = await loopState.ctx.hands.call('goalVerifyCommand', [{
          cwd: workCwd,
          command: goal.verifyCmd,
          timeoutSec: vTimeoutSec,
          metricRegex: goal.metricRegex || '',
        }], Math.max(30000, (vTimeoutSec + 15) * 1000));
      }

      const latestAtt = this.notebook.getGoalAttempt(attempt.id) || attempt;
      const summary = (finalDel && finalDel.resultSummary) || '';
      const insight = latestAtt.keyInsight || extractInsightFromText(summary);
      const signal = this._attemptSignals.get(childConvId) || null;
      this._attemptSignals.delete(childConvId);

      // Update pre-judge attempt fields so Judge sees real diff & verifier output
      const preJudge = this.notebook.updateGoalAttempt(attempt.id, {
        headCommit: snap.headCommit || baseCommit || null,
        branchName: snap.refName || refName || null,
        diffStat: snap.diffStat || null,
        diffPreview: snap.diffPreview || null,
        verifyExitCode: ver.exitCode,
        verifyOutput: ver.output,
        passed: ver.passed,
        metricValue: ver.metricValue,
        summary,
        keyInsight: insight,
        tokensUsed: attemptTokens,
        durationSec: durationSec + Number(ver.durationSec || 0),
      });

      // 3. Run optional independent cross-harness judge (only if verifier didn't already fail in goal mode, or always when configured)
      let judgeScore = null;
      let judgeVerdict = signal ? (signal.status === 'complete' ? 'achieved' : 'blocked') : null;
      let judgeNotes = signal && signal.evidence ? signal.evidence : null;
      let extraTokens = 0;

      if (goal.judge && !loopState.controller.signal.aborted) {
        const j = await this._runIndependentJudge({ goal, attempt: preJudge, workCwd, loopState }).catch(() => null);
        if (j && j.parsed) {
          extraTokens = j.judgeTokens || 0;
          judgeScore = j.parsed.score;
          judgeVerdict = j.parsed.verdict;
          const noteParts = [
            j.parsed.summary,
            j.parsed.strengths.length ? 'Strengths: ' + j.parsed.strengths.join('; ') : '',
            j.parsed.weaknesses.length ? 'Weaknesses: ' + j.parsed.weaknesses.join('; ') : '',
            j.parsed.ideasToSteal.length ? 'Ideas to steal: ' + j.parsed.ideasToSteal.join('; ') : '',
          ].filter(Boolean);
          judgeNotes = noteParts.join('\n');
        }
      }

      // Compute preliminary attempt status (Champion promotion happens at round ranking!)
      const verifierPassed = goal.verifyCmd ? Boolean(ver.passed) : true;
      const status = !verifierPassed
        ? 'discarded'
        : (judgeVerdict === 'discard' ? 'discarded' : 'passed');

      return this.notebook.updateGoalAttempt(attempt.id, {
        status,
        passed: verifierPassed,
        judgeScore,
        judgeVerdict,
        judgeNotes,
        tokensUsed: attemptTokens + extraTokens,
        durationSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      });
    } catch (err) {
      const msg = providerErrorText((err && err.message) || String(err));
      const isRl = RATE_LIMIT_RE.test(msg);
      const isAuth = !isRl && AUTH_FAILURE_RE.test(msg);
      if (isRl) {
        loopState.seatCooldowns.set(seatKey(seat), Date.now() + DEFAULT_COOLDOWN_MS);
      } else if (isAuth && loopState.seatAuthFailures) {
        loopState.seatAuthFailures.set(seatKey(seat), { errorText: msg, failedAt: Date.now() });
      }
      return this.notebook.updateGoalAttempt(attempt.id, {
        status: isRl ? 'rate_limited' : 'failed',
        errorText: msg,
        durationSec: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
      });
    }
  }

  _rankAndPromoteRound(goal, roundAttempts, allAttempts) {
    const passing = roundAttempts.filter(a => a && a.status === 'passed' && a.passed !== false);
    if (!passing.length) {
      return { winner: null, improved: false, achieved: false };
    }

    // Sort candidates best-first
    const sorted = [...passing].sort((a, b) => {
      if (goal.mode === 'autoresearch' || a.metricValue != null || b.metricValue != null) {
        const aHas = a.metricValue != null;
        const bHas = b.metricValue != null;
        if (aHas && !bHas) return -1;
        if (!aHas && bHas) return 1;
        if (aHas && bHas && a.metricValue !== b.metricValue) {
          return goal.metricDirection === 'minimize'
            ? a.metricValue - b.metricValue
            : b.metricValue - a.metricValue;
        }
      }
      const aAch = a.judgeVerdict === 'achieved' ? 1 : 0;
      const bAch = b.judgeVerdict === 'achieved' ? 1 : 0;
      if (aAch !== bAch) return bAch - aAch;
      const aSc = a.judgeScore != null ? a.judgeScore : -1;
      const bSc = b.judgeScore != null ? b.judgeScore : -1;
      if (aSc !== bSc) return bSc - aSc;
      return 0;
    });

    const top = sorted[0];
    let improved = false;
    let achieved = false;

    if (goal.mode === 'autoresearch') {
      if (top.metricValue != null) {
        improved = isBetterMetric(top.metricValue, goal.bestMetric, goal.metricDirection);
      } else if (!goal.bestAttemptId) {
        improved = true;
      }
      if (improved && goal.metricTarget != null && top.metricValue != null) {
        achieved = meetsMetricTarget(top.metricValue, goal.metricTarget, goal.metricDirection);
      }
    } else {
      // Binary goal mode: promote passing candidate if first champion, better judge score, or achieved
      const prevChamp = goal.bestAttemptId ? allAttempts.find(a => a.id === goal.bestAttemptId) : null;
      improved = !prevChamp
        || (top.judgeVerdict === 'achieved' && prevChamp.judgeVerdict !== 'achieved')
        || (top.metricValue != null && isBetterMetric(top.metricValue, goal.bestMetric, goal.metricDirection))
        || (top.judgeScore != null && (prevChamp.judgeScore == null || top.judgeScore > prevChamp.judgeScore));
      // Goal is achieved if:
      //  - Judge explicitly said achieved, OR
      //  - No judge configured AND (worker called goal_complete OR deterministic verifyCmd passed!)
      achieved = top.judgeVerdict === 'achieved'
        || (!goal.judge && Boolean(goal.verifyCmd) && top.passed === true);
    }

    if (improved) {
      // Demote previous champion row to 'improved' so only ONE row carries 'champion' badge
      if (goal.bestAttemptId && goal.bestAttemptId !== top.id) {
        this.notebook.updateGoalAttempt(goal.bestAttemptId, { status: 'improved' });
      }
      this.notebook.updateGoalAttempt(top.id, { status: 'champion' });
      for (const other of sorted.slice(1)) {
        if (goal.mode === 'autoresearch' && other.metricValue != null && isBetterMetric(other.metricValue, goal.bestMetric, goal.metricDirection)) {
          this.notebook.updateGoalAttempt(other.id, { status: 'improved' });
        }
      }
    } else if (goal.mode === 'autoresearch') {
      // Did not beat Champion in autoresearch -> mark as discarded (never regress!)
      for (const a of sorted) {
        this.notebook.updateGoalAttempt(a.id, { status: 'discarded' });
      }
    }

    return { winner: improved ? this.notebook.getGoalAttempt(top.id) : null, topPassing: top, improved, achieved };
  }

  async _runGoalLoop(goalId, loopState) {
    const loopStartedAt = Date.now();

    while (!loopState.controller.signal.aborted) {
      const goal = this.notebook.getGoal(goalId);
      if (!goal || !['active', 'verifying', 'waiting_reset'].includes(goal.status)) break;

      const budgetCheck = this._checkBudgets(goal, loopStartedAt);
      if (budgetCheck.hit) {
        const openEndedSuccess = goal.mode === 'autoresearch'
          && Boolean(goal.bestAttemptId)
          && goal.metricTarget == null;
        this.notebook.updateGoal(goal.id, {
          status: openEndedSuccess ? 'achieved' : 'budget_exhausted',
          errorText: budgetCheck.reason,
          currentWork: budgetCheck.reason,
        });
        break;
      }

      const { healthy, seatStatus, earliestReady, allAuthFailed } = await this._getHealthySeats(goal, loopState);
      this.notebook.updateGoal(goal.id, {
        meta: { ...(goal.meta || {}), seatStatus },
      }, { emitEvent: true });

      if (!healthy.length) {
        if (allAuthFailed) {
          const failedSeats = Object.entries(seatStatus)
            .filter(([, st]) => st && st.state === 'auth_failed')
            .map(([k, st]) => `${k} (${st.error || 'auth failed'})`);
          const reason = `All configured harnesses/accounts failed authentication: ${failedSeats.join('; ')}. Sign in or edit the goal roster, then resume.`;
          this.notebook.updateGoal(goal.id, {
            status: 'paused',
            waitUntilMs: null,
            errorText: reason,
            currentWork: reason,
          });
          this._notifySynced(goal.conversationId);
          break;
        }
        const waitMs = Math.max(5000, Math.min(60 * 60 * 1000, (earliestReady || (Date.now() + DEFAULT_COOLDOWN_MS)) - Date.now()));
        const waitUntilMs = Date.now() + waitMs;
        this.notebook.updateGoal(goal.id, {
          status: 'waiting_reset',
          waitUntilMs,
          currentWork: 'All harnesses/accounts rate-limited — waiting for plan reset…',
        });
        await new Promise(resolve => {
          const onAbort = () => { clearTimeout(loopState.waitTimer); resolve(); };
          loopState.controller.signal.addEventListener('abort', onAbort, { once: true });
          loopState.waitTimer = setTimeout(() => {
            loopState.controller.signal.removeEventListener('abort', onAbort);
            resolve();
          }, waitMs);
          if (loopState.waitTimer.unref) loopState.waitTimer.unref();
        });
        if (loopState.controller.signal.aborted) break;
        const fresh = this.notebook.getGoal(goal.id);
        if (!fresh || fresh.status !== 'waiting_reset') break;
        this.notebook.updateGoal(goal.id, { status: 'active', waitUntilMs: null });
        continue;
      }

      const nextRound = goal.currentRound + 1;
      const canWorktree = Boolean(goal.meta && goal.meta.isGit && goal.baseCommit);
      const wantParallel = (goal.strategy === 'compete' || goal.strategy === 'cross_pollinate') && healthy.length > 1;
      const runInParallel = wantParallel && (canWorktree || goal.accessMode === 'look');

      // Select seats for this round: all healthy seats in parallel mode, OR rotate one healthy seat in failover/non-git mode
      const roundSeats = runInParallel
        ? healthy
        : [healthy[(goal.activeSeatIndex || 0) % healthy.length]];

      this.notebook.updateGoal(goal.id, {
        status: 'active',
        currentRound: nextRound,
        waitUntilMs: null,
        errorText: null,
        activeSeatIndex: roundSeats[0].seatIndex,
        currentWork: runInParallel
          ? `Round ${nextRound}: ${roundSeats.length} harnesses competing (${roundSeats.map(x => x.seat.agentId).join(', ')})`
          : `Round ${nextRound}: running ${seatLabel(roundSeats[0].seat)}`,
      });

      const allAttemptsBefore = this.notebook.listGoalAttempts(goal.id);
      const roundBaseCommit = goal.championCommit || goal.baseCommit || null;
      const roundStartMs = Date.now();

      const attemptPromises = roundSeats.map(({ seat, seatIndex }) => {
        const prompt = this._buildCandidatePrompt({
          goal: this.notebook.getGoal(goal.id),
          roundNum: nextRound,
          seatIndex,
          totalSeats: roundSeats.length,
          seat,
          allAttempts: allAttemptsBefore,
          isParallel: runInParallel,
        });
        return this._executeOneAttempt({
          goal: this.notebook.getGoal(goal.id),
          roundNum: nextRound,
          seatIndex,
          totalSeats: roundSeats.length,
          seat,
          kind: runInParallel ? 'candidate' : 'single',
          parentAttemptIds: goal.bestAttemptId ? [goal.bestAttemptId] : [],
          prompt,
          baseCommit: roundBaseCommit,
          useWorktree: canWorktree && (runInParallel || goal.strategy !== 'failover'),
          loopState,
        });
      });

      const roundResults = await Promise.all(attemptPromises);
      if (loopState.controller.signal.aborted) break;

      const curGoal = this.notebook.getGoal(goal.id);
      if (!curGoal || ['paused', 'cancelled'].includes(curGoal.status)) break;

      const roundTokens = roundResults.reduce((s, a) => s + Number((a && a.tokensUsed) || 0), 0);
      const roundSec = Math.max(1, Math.round((Date.now() - roundStartMs) / 1000));
      const allAttempts = this.notebook.listGoalAttempts(goal.id);

      // Rank candidates & promote Champion
      const ranked = this._rankAndPromoteRound(curGoal, roundResults, allAttempts);
      const allBlocked = roundResults.length > 0 && roundResults.every(a => a && a.judgeVerdict === 'blocked');
      const allRateLimited = roundResults.length > 0 && roundResults.every(a => a && a.status === 'rate_limited');
      const allAuthErrored = roundResults.length > 0 && roundResults.every(a => a && a.status === 'failed' && AUTH_FAILURE_RE.test(a.errorText || ''));
      const nonProductiveRound = allRateLimited || allAuthErrored;
      const nextBlockedStreak = allBlocked ? (curGoal.blockedStreak + 1) : 0;
      const nextNoImprove = ranked.improved ? 0 : (nonProductiveRound ? curGoal.noImproveRounds : (curGoal.noImproveRounds + 1));

      const updatedGoalPreDigest = this.notebook.updateGoal(goal.id, {
        ...(nonProductiveRound ? { currentRound: goal.currentRound } : {}),
        tokensUsed: curGoal.tokensUsed + roundTokens,
        timeUsedSeconds: curGoal.timeUsedSeconds + roundSec,
        noImproveRounds: nextNoImprove,
        blockedStreak: nextBlockedStreak,
        activeSeatIndex: (curGoal.activeSeatIndex + 1) % Math.max(1, curGoal.roster.length),
        ...(ranked.winner ? {
          bestAttemptId: ranked.winner.id,
          bestMetric: ranked.winner.metricValue != null ? ranked.winner.metricValue : curGoal.bestMetric,
          championCommit: ranked.winner.headCommit || curGoal.championCommit,
          championBranch: ranked.winner.branchName || curGoal.championBranch,
          championWorktree: ranked.winner.worktreePath || curGoal.championWorktree,
        } : {}),
      }, { emitEvent: false });

      // Build Cross-Pollination Digest for next round & UI
      const freshAll = this.notebook.listGoalAttempts(goal.id);
      const digest = this._buildCrossPollinationDigest(updatedGoalPreDigest, freshAll, nextRound);
      const nextRoundDigests = { ...((updatedGoalPreDigest.meta && updatedGoalPreDigest.meta.roundDigests) || {}), [String(nextRound)]: digest };

      if (ranked.achieved) {
        let applyNote = '';
        if (updatedGoalPreDigest.autoApply && updatedGoalPreDigest.championCommit && updatedGoalPreDigest.baseCommit && updatedGoalPreDigest.meta && updatedGoalPreDigest.meta.repoRoot) {
          try {
            await loopState.ctx.hands.call('goalWorktreeApply', [{
              repoRoot: updatedGoalPreDigest.meta.repoRoot,
              baseCommit: updatedGoalPreDigest.baseCommit,
              championCommit: updatedGoalPreDigest.championCommit,
            }]);
            applyNote = 'Champion applied to workspace.';
          } catch (e) {
            applyNote = 'Champion ready (auto-apply skipped: ' + (e && e.message) + ')';
          }
        }
        this.notebook.updateGoal(goal.id, {
          status: 'achieved',
          percentComplete: 100,
          lastDigest: digest,
          currentWork: applyNote || 'Goal achieved!',
          nextWork: '',
          meta: { ...(updatedGoalPreDigest.meta || {}), roundDigests: nextRoundDigests },
        });
        this._notifySynced(goal.conversationId);
        break;
      }

      if (nextBlockedStreak >= 3) {
        this.notebook.updateGoal(goal.id, {
          status: 'blocked',
          lastDigest: digest,
          currentWork: 'Blocked for 3 consecutive rounds — needs your input.',
          meta: { ...(updatedGoalPreDigest.meta || {}), roundDigests: nextRoundDigests },
        });
        break;
      }

      // Persist cross-pollination digest and loop into next round!
      this.notebook.updateGoal(goal.id, {
        status: 'active',
        lastDigest: digest,
        currentWork: allRateLimited
          ? `Seats hit rate limits — failing over / checking reset window…`
          : allAuthErrored
            ? `Seat authentication failed — checking remaining seats…`
            : ranked.winner
              ? `Round ${nextRound} won by ${seatLabel(ranked.winner)}${ranked.winner.metricValue != null ? ` (${ranked.winner.metricValue})` : ''} — cross-pollinating into Round ${nextRound + 1}`
              : `Round ${nextRound} complete — cross-pollinating into Round ${nextRound + 1}`,
        meta: { ...(updatedGoalPreDigest.meta || {}), roundDigests: nextRoundDigests },
      });
      this._notifySynced(goal.conversationId);
    }
  }

  // On-demand explicit Crossover / Synthesis combining selected attempts into one verified candidate!
  async triggerCrossover(goalId, {
    attemptIds = [],
    target = null,
    coordinator,
    hands,
    ownerId = '',
    ownerAccount = '',
    authorUser = null,
    allowNonPi = true,
    onBeforeLaunch = null,
    stopConversation = null,
    loadProjectMemory = null,
  } = {}) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    const all = this.notebook.listGoalAttempts(goal.id);
    let chosen = Array.isArray(attemptIds) && attemptIds.length
      ? attemptIds.map(id => all.find(a => a.id === id)).filter(Boolean)
      : [];
    if (chosen.length < 2) {
      // Pick Champion + most recent distinct-harness peers
      const champ = goal.bestAttemptId ? all.find(a => a.id === goal.bestAttemptId) : null;
      const seen = new Set(champ ? [champ.id] : []);
      chosen = champ ? [champ] : [];
      for (const a of [...all].reverse()) {
        if (seen.has(a.id) || a.status === 'cancelled' || a.status === 'rate_limited') continue;
        seen.add(a.id);
        chosen.push(a);
        if (chosen.length >= 3) break;
      }
    }
    if (chosen.length < 2) {
      throw Object.assign(new Error('Need at least 2 attempts to cross-pollinate / synthesize.'), { status: 400 });
    }

    if (target && (target.agentId || target.agent)) {
      const tAgent = normalizeAgentId(target.agentId || target.agent);
      if (!allowNonPi && tAgent && tAgent !== 'pi') {
        throw Object.assign(new Error('Guests can only run Pi for synthesis.'), { status: 403 });
      }
    }
    const seat = target && (target.agentId || target.agent)
      ? await this.delegations.resolveTarget(coordinator, {
          cwd: (this.notebook.getConversation(goal.conversationId) || {}).cwd || '',
          agentId: target.agentId || target.agent,
          accountId: target.accountId || target.account || 'default',
          modelId: target.modelId || target.model || null,
          effort: target.effort || 'deep',
          accessMode: goal.accessMode,
        })
      : (goal.roster[0] || { agentId: chosen[0].agentId, accountId: chosen[0].accountId || 'default', modelId: chosen[0].modelId, modelLabel: chosen[0].modelLabel, effort: 'deep' });

    const baseAttempt = (goal.bestAttemptId && all.find(a => a.id === goal.bestAttemptId)) || chosen[0];
    const baseCommit = (baseAttempt && baseAttempt.headCommit) || goal.championCommit || goal.baseCommit || null;
    const canWorktree = Boolean(goal.meta && goal.meta.isGit && baseCommit);
    const nextRound = goal.currentRound + 1;

    const tempLoop = {
      controller: new AbortController(),
      seatCooldowns: new Map(),
      seatAuthFailures: new Map(),
      activeDelegationIds: new Set(),
      ctx: { coordinator, hands, ownerId, ownerAccount, authorUser, onBeforeLaunch, stopConversation, loadProjectMemory },
    };

    let crossSet = this._activeCrossovers.get(goal.id);
    if (!crossSet) {
      crossSet = new Set();
      this._activeCrossovers.set(goal.id, crossSet);
    }
    crossSet.add(tempLoop);

    const prompt = this._buildCrossoverPrompt({ goal, sourceAttempts: chosen, baseAttempt });
    this.notebook.updateGoal(goal.id, {
      currentRound: nextRound,
      currentWork: `Cross-pollinating ${chosen.length} approaches using ${seatLabel(seat)}…`,
    });

    let result;
    try {
      result = await this._executeOneAttempt({
        goal,
        roundNum: nextRound,
        seatIndex: 0,
        totalSeats: 1,
        seat,
        kind: 'crossover',
        parentAttemptIds: chosen.map(a => a.id),
        prompt,
        baseCommit,
        useWorktree: canWorktree,
        loopState: tempLoop,
      });
    } finally {
      crossSet.delete(tempLoop);
      if (crossSet.size === 0) this._activeCrossovers.delete(goal.id);
    }

    const freshAll = this.notebook.listGoalAttempts(goal.id);
    const ranked = this._rankAndPromoteRound(this.notebook.getGoal(goal.id), [result], freshAll);
    const digest = this._buildCrossPollinationDigest(this.notebook.getGoal(goal.id), freshAll, nextRound);
    const curGoal = this.notebook.getGoal(goal.id);

    const updatedGoal = this.notebook.updateGoal(goal.id, {
      tokensUsed: curGoal.tokensUsed + Number(result.tokensUsed || 0),
      timeUsedSeconds: curGoal.timeUsedSeconds + Number(result.durationSec || 0),
      lastDigest: digest,
      ...(ranked.winner ? {
        bestAttemptId: ranked.winner.id,
        bestMetric: ranked.winner.metricValue != null ? ranked.winner.metricValue : curGoal.bestMetric,
        championCommit: ranked.winner.headCommit || curGoal.championCommit,
        championBranch: ranked.winner.branchName || curGoal.championBranch,
        championWorktree: ranked.winner.worktreePath || curGoal.championWorktree,
      } : {}),
      ...(ranked.achieved ? { status: 'achieved', percentComplete: 100 } : {}),
    });

    return { goal: updatedGoal, attempt: this.notebook.getGoalAttempt(result.id), promoted: Boolean(ranked.winner) };
  }

  async pauseGoal(goalId, { stopConversation = null } = {}) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    const loop = this._activeLoops.get(goalId);
    if (loop) {
      if (loop.waitTimer) clearTimeout(loop.waitTimer);
      try { loop.controller.abort(); } catch {}
      for (const delId of [...loop.activeDelegationIds]) {
        try { await this.delegations.controlDelegation(delId, 'cancel', { stopConversation }); } catch {}
      }
      this._activeLoops.delete(goalId);
    }
    const crossSet = this._activeCrossovers.get(goalId);
    if (crossSet) {
      for (const tempLoop of [...crossSet]) {
        try { tempLoop.controller.abort(); } catch {}
        for (const delId of [...tempLoop.activeDelegationIds]) {
          try { await this.delegations.controlDelegation(delId, 'cancel', { stopConversation }); } catch {}
        }
      }
      this._activeCrossovers.delete(goalId);
    }
    const updated = this.notebook.updateGoal(goal.id, {
      status: 'paused',
      waitUntilMs: null,
      currentWork: 'Paused by user.',
    });
    return { goal: updated };
  }

  async resumeGoal(goalId, runtimeCtx) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    const updated = this.notebook.updateGoal(goal.id, {
      status: 'active',
      blockedStreak: 0,
      noImproveRounds: 0,
      waitUntilMs: null,
      errorText: null,
      currentWork: 'Resuming goal…',
    });
    this._launchLoop(goal.id, runtimeCtx);
    return { goal: updated };
  }

  async editGoal(goalId, patch = {}, { allowNonPi = true, coordinator = null } = {}) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    const conv = this.notebook.getConversation(goal.conversationId);
    const allowed = {};
    if (patch.objective !== undefined && String(patch.objective).trim()) allowed.objective = String(patch.objective).trim();
    if (patch.mode !== undefined) allowed.mode = patch.mode === 'autoresearch' ? 'autoresearch' : 'goal';
    if (patch.strategy !== undefined && ['failover', 'compete', 'cross_pollinate'].includes(patch.strategy)) allowed.strategy = patch.strategy;
    if (patch.verifyCmd !== undefined) allowed.verifyCmd = String(patch.verifyCmd);
    if (patch.verifyTimeoutSec !== undefined && Number.isFinite(Number(patch.verifyTimeoutSec))) {
      allowed.verifyTimeoutSec = Math.max(5, Math.min(3600, Number(patch.verifyTimeoutSec)));
    }
    if (patch.metricName !== undefined) allowed.metricName = String(patch.metricName);
    if (patch.metricDirection !== undefined) allowed.metricDirection = patch.metricDirection === 'minimize' ? 'minimize' : 'maximize';
    if (patch.metricRegex !== undefined) allowed.metricRegex = String(patch.metricRegex);
    if (patch.metricTarget !== undefined) allowed.metricTarget = patch.metricTarget != null && patch.metricTarget !== '' ? Number(patch.metricTarget) : null;
    if (patch.maxRounds !== undefined) allowed.maxRounds = Math.max(1, Number(patch.maxRounds) || 12);
    if (patch.maxTokens !== undefined) allowed.maxTokens = patch.maxTokens != null && patch.maxTokens !== '' ? Number(patch.maxTokens) : null;
    if (patch.maxMinutes !== undefined) allowed.maxMinutes = patch.maxMinutes != null && patch.maxMinutes !== '' ? Number(patch.maxMinutes) : null;
    if (patch.plateauRounds !== undefined) allowed.plateauRounds = Math.max(0, Number(patch.plateauRounds) || 0);
    if (patch.autoApply !== undefined) allowed.autoApply = Boolean(patch.autoApply);
    if (Array.isArray(patch.roster) && patch.roster.length) {
      if (coordinator) {
        allowed.roster = await this.normalizeRoster(coordinator, (conv && conv.cwd) || '', patch.roster, goal.accessMode, allowNonPi);
      } else {
        for (const item of patch.roster) {
          const aid = normalizeAgentId(item && (item.agentId || item.agent || ''));
          if (!allowNonPi && aid && aid !== 'pi') {
            throw Object.assign(new Error('Guests can only include Pi in a goal roster.'), { status: 403 });
          }
        }
        allowed.roster = patch.roster;
      }
    }
    if (patch.judge !== undefined) {
      if (patch.judge && (patch.judge.agentId || patch.judge.agent || patch.judge.modelId || patch.judge.model)) {
        const jAid = normalizeAgentId(patch.judge.agentId || patch.judge.agent || '');
        if (!allowNonPi && jAid && jAid !== 'pi') {
          throw Object.assign(new Error('Guests can only use Pi as an independent judge.'), { status: 403 });
        }
        allowed.judge = coordinator
          ? await this.delegations.resolveTarget(coordinator, {
              cwd: (conv && conv.cwd) || '',
              agentId: jAid,
              accountId: patch.judge.accountId || patch.judge.account || 'default',
              modelId: patch.judge.modelId || patch.judge.model || null,
              effort: patch.judge.effort || 'normal',
              accessMode: 'look',
            })
          : patch.judge;
      } else {
        allowed.judge = null;
      }
    }
    const updated = this.notebook.updateGoal(goal.id, allowed);
    return { goal: updated };
  }

  async applyChampion(goalId, { hands, attemptId = null } = {}) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    const repoRoot = goal.meta && goal.meta.repoRoot;
    const targetAttempt = attemptId
      ? this.notebook.getGoalAttempt(attemptId)
      : (goal.bestAttemptId ? this.notebook.getGoalAttempt(goal.bestAttemptId) : null);
    const commit = (targetAttempt && targetAttempt.headCommit) || goal.championCommit;
    const base = goal.baseCommit;
    if (!repoRoot || !commit || !base) {
      throw Object.assign(new Error('No isolated git Champion commit exists to apply.'), { status: 400 });
    }
    const res = await hands.call('goalWorktreeApply', [{ repoRoot, baseCommit: base, championCommit: commit }]);
    this.notebook.updateGoal(goal.id, {
      meta: { ...(goal.meta || {}), appliedCommit: commit, appliedAt: new Date().toISOString() },
    });
    return { ...res, commit, attemptId: targetAttempt ? targetAttempt.id : null };
  }

  async clearGoal(goalId, { hands = null, stopConversation = null } = {}) {
    const goal = this.notebook.getGoal(goalId);
    if (!goal) throw Object.assign(new Error('Goal not found.'), { status: 404 });
    await this.pauseGoal(goalId, { stopConversation });
    const attempts = this.notebook.listGoalAttempts(goal.id);
    const wtPaths = attempts.map(a => a.worktreePath).filter(Boolean);
    if (hands && goal.meta && goal.meta.repoRoot) {
      await hands.call('goalWorktreeCleanup', [{
        repoRoot: goal.meta.repoRoot,
        goalId: goal.id,
        worktreePaths: wtPaths,
      }]).catch(() => {});
    }
    this.notebook.deleteGoal(goal.id);
    this._notifySynced(goal.conversationId);
    return { cleared: true, goalId: goal.id };
  }
}

module.exports = {
  GoalManager,
  isBetterMetric,
  meetsMetricTarget,
  parseJudgeOutput,
  RATE_LIMIT_RE,
  AUTH_FAILURE_RE,
};
