'use strict';
// Chattering v2 AgentCoordinator — the single server authority.
//
// Responsibilities:
//   - Idempotent send envelopes (never double-fires on flaky Wi-Fi retries)
//   - Strict single-timeline ordering (queued messages ALWAYS stay below running runs)
//   - Unified single-model AND parallel multi-model fan-out on the same tree
//   - Automatic native session binding reuse OR clean cross-agent handoff with honest receipts
//   - Clickable approval lifecycle (validate pending -> forward to Hands -> update timeline)
//   - Branching, editing earlier turns, Include All, and Merge synthesis
//   - Smooth delta coalescing (~35ms) into Master Notebook SQLite + WebSocket EventBus

const crypto = require('node:crypto');
const { ACCESS_IDS, normalizeTextForDisplay, normalizeUsage, inferModelContextWindow, providerErrorText } = require('../protocol/schema.js');
const {
  buildHandoffContext,
  handoffBudgetForContextWindow,
  renderUserPartsIntoPrompt,
  findPendingNativeCompaction,
  buildCompactionCarryOver,
} = require('../protocol/handoff.js');
const {
  MIN_MEMORY_BUDGET_CHARS,
  memoryBudgetForContextWindow,
  maxPromptBytesForAgent,
  utf8ByteLength,
  fitProjectMemoryPart,
} = require('../protocol/project-memory.js');
const {
  normalizeExecutionTarget,
  isRemoteExecutionTarget,
  executionTargetKey,
} = require('../protocol/hands-transport.js');
const { makeId } = require('./notebook.js');
const { mirrorLive, diffLive } = require('./live-patch.js');

const FLUSH_INTERVAL_MS = 35;
// Durable snapshots of a running answer (SQLite + the numbered node event used
// for catch-up) follow the live patches at a calmer pace: at least every
// second, and for big turns about one per 100 KB of answer so their cost stays
// near 100 KB/s whatever the size. Screens get every change within
// FLUSH_INTERVAL_MS through `node_stream` patches meanwhile.
const DURABLE_MIN_MS = 1000;
const DURABLE_MAX_MS = 5000;
// Live tool-argument text kept while a model writes a call (a file's content,
// a command). Past this, screens show the first part and say it was cut.
const RAW_ARGS_MAX = 262144;
// Silence allowed while the provider's stream stays open and keeps sending
// keep-alive frames: a model writing a very large call through Antigravity
// sends nothing else for minutes (one captured call: 3 min 11 s). Bounded,
// because a server that only ever sends keep-alives is stuck all the same.
const PROVIDER_ALIVE_STALL_MS = 15 * 60 * 1000;
const KEEPALIVE_FRESH_MS = 2 * 60 * 1000;

// Arguments a model is still writing arrive either as the whole text so far
// (`rawArgs`) or as the next piece (`argsDelta` at `argsOffset`); pieces keep
// harness-to-hub traffic proportional to what the model writes.
function applyStreamedArgs(blk, ev) {
  if (typeof ev.argsDelta === 'string') {
    const cur = typeof blk.rawArgs === 'string' ? blk.rawArgs : '';
    const off = Number.isInteger(ev.argsOffset) ? ev.argsOffset : cur.length;
    if (off <= cur.length) {
      const fresh = ev.argsDelta.slice(cur.length - off);
      if (fresh) {
        const next = cur + fresh;
        if (next.length > RAW_ARGS_MAX) blk.argsTruncated = true;
        blk.rawArgs = next.slice(0, RAW_ARGS_MAX);
      } else if (typeof blk.rawArgs !== 'string') {
        blk.rawArgs = cur;
      }
    }
    // off > cur.length: a piece was lost in transit; keep what we have, the
    // complete arguments arrive with the tool's start.
  } else if (typeof ev.rawArgs === 'string') {
    blk.rawArgs = ev.rawArgs.slice(0, RAW_ARGS_MAX);
  }
  if (ev.argsTruncated) blk.argsTruncated = true;
}

function digestEnvelope(env) {
  return crypto.createHash('sha256').update(JSON.stringify(env)).digest('hex');
}

function autoTitleFromText(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return 'New conversation';
  return s.length > 68 ? s.slice(0, 67) + '…' : s;
}

function buildStoredParts(parts, images) {
  const stored = [...(parts || [])];
  for (let i = 0; i < (images || []).length; i++) {
    const img = images[i];
    if (!img) continue;
    stored.push({
      kind: 'image',
      label: img.label || `Image ${i + 1}`,
      mimeType: img.mimeType || 'image/png',
      preview: img.preview || (img.data ? `data:${img.mimeType || 'image/png'};base64,${img.data}` : null),
    });
  }
  return stored;
}

function extractStoredImages(parts) {
  const out = [];
  for (let i = 0; i < (parts || []).length; i++) {
    const p = parts[i];
    if (!p || p.kind !== 'image') continue;
    let data = typeof p.data === 'string' && p.data ? p.data : null;
    let mimeType = p.mimeType || 'image/png';
    if (!data && typeof p.preview === 'string') {
      const m = /^data:([^;,]+);base64,(.+)$/s.exec(p.preview);
      if (m) {
        mimeType = m[1] || mimeType;
        data = m[2];
      }
    }
    if (!data) continue;
    out.push({
      label: p.label || `Image ${out.length + 1}`,
      mimeType,
      data,
      preview: p.preview || `data:${mimeType};base64,${data}`,
    });
  }
  return out;
}

class AgentCoordinator {
  constructor({
    notebook,
    hands,
    resolveHands = null,
    osAccount = '',
    resolveMode = null,
    resolvePiSessionDir = null,
    resolveDefaultCwd = null,
    prepareExecutionTarget = null,
    releaseExecutionTarget = null,
    prepareRunEnv = null,
    releaseRunEnv = null,
    onUsage = null,
    onPlanEvent = null,
    onConversationSynced = null,
    onRunStateChange = null,
    onRunTextDelta = null,
    chatteringPort = null,
    chatteringToken = null,
  }) {
    this.notebook = notebook;
    this.hands = hands;
    this.resolveHands = typeof resolveHands === 'function' ? resolveHands : null;
    this.osAccount = String(osAccount || '');
    this.resolveMode = resolveMode;
    this.resolvePiSessionDir = resolvePiSessionDir;
    this.resolveDefaultCwd = resolveDefaultCwd;
    this.prepareExecutionTarget = prepareExecutionTarget;
    this.releaseExecutionTarget = releaseExecutionTarget;
    this.prepareRunEnv = prepareRunEnv;
    this.releaseRunEnv = releaseRunEnv;
    this.onUsage = onUsage;
    this.onPlanEvent = onPlanEvent;
    this.onConversationSynced = onConversationSynced;
    this.onRunStateChange = onRunStateChange;
    this.onRunTextDelta = onRunTextDelta;
    this.chatteringPort = chatteringPort ? Number(chatteringPort) : null;
    this.chatteringToken = chatteringToken ? String(chatteringToken) : null;
    this.activeRuns = new Map();       // runId -> runState
    this.activeByConv = new Map();     // conversationId -> Set<runId>
    this.catalogCache = null;
    this.catalogCacheByTarget = new Map(); // executionTargetKey -> connections[]
    this.catalogCacheAtByTarget = new Map(); // executionTargetKey -> timestamp ms
    this._discoverInflight = new Map();    // `${key}:${refresh?1:0}` -> Promise<connections[]>
  }

  setServerEndpoint({ port = null, token = null } = {}) {
    if (port != null) this.chatteringPort = Number(port) || null;
    if (token != null) this.chatteringToken = String(token || '') || null;
  }

  getActiveNodeForConversation(conversationId) {
    const set = this.activeByConv.get(conversationId);
    if (!set || !set.size) return null;
    let latest = null;
    for (const runId of set) {
      const r = this.activeRuns.get(runId);
      if (r && r.nodeId) latest = r;
    }
    return latest ? this.notebook.getNode(latest.nodeId) : null;
  }

  _notifySynced(conversationId) {
    if (typeof this.onConversationSynced === 'function') {
      try { this.onConversationSynced(conversationId); } catch {}
    }
  }

  _notifyRunState(info) {
    if (typeof this.onRunStateChange === 'function') {
      try { this.onRunStateChange(info); } catch {}
    }
  }

  _resolveExecutionTarget(conv, explicit = null) {
    if (explicit !== undefined && explicit !== null) {
      return normalizeExecutionTarget(explicit, { strict: true });
    }
    if (conv && conv.meta && conv.meta.executionTarget) {
      return normalizeExecutionTarget(conv.meta.executionTarget, { strict: false });
    }
    return { kind: 'local' };
  }

  _handsFor(executionTarget, { conv = null, identity = null } = {}) {
    const norm = normalizeExecutionTarget(executionTarget, { strict: false });
    if (norm.kind !== 'local' && this.resolveHands) {
      const resolved = this.resolveHands(norm, { conv, identity });
      if (resolved) return resolved;
    }
    return this.hands;
  }

  _bindingScopeFor(executionTarget, activeHands = null) {
    if (isRemoteExecutionTarget(executionTarget)) return `remote:${executionTarget.nodeId}`;
    if (activeHands && activeHands.isRemote && activeHands.nodeId) return `remote:${activeHands.nodeId}`;
    return this.osAccount;
  }

  _catalogFor(executionTarget = null) {
    const key = executionTargetKey(executionTarget);
    if (key === 'local') return this.catalogCache || this.catalogCacheByTarget.get('local') || null;
    return this.catalogCacheByTarget.get(key) || null;
  }

  invalidateCatalog(executionTarget = null) {
    if (executionTarget) {
      const norm = normalizeExecutionTarget(executionTarget, { strict: false });
      const key = executionTargetKey(norm);
      this.catalogCacheByTarget.delete(key);
      this.catalogCacheAtByTarget.delete(key);
      if (key === 'local') this.catalogCache = null;
      return;
    }
    this.catalogCache = null;
    this.catalogCacheByTarget.clear();
    this.catalogCacheAtByTarget.clear();
  }

  async discover({ cwd = null, refresh = false, executionTarget = null, identity = null } = {}) {
    const norm = normalizeExecutionTarget(executionTarget, { strict: false });
    const key = executionTargetKey(norm);
    const CATALOG_FRESH_MS = 60 * 1000;
    const CATALOG_SWR_MS = 10 * 60 * 1000;

    const runFetch = forceRefresh => {
      const flightKey = `${key}:${forceRefresh ? '1' : '0'}`;
      if (this._discoverInflight.has(flightKey)) {
        return this._discoverInflight.get(flightKey);
      }
      const activeHands = this._handsFor(norm, { identity });
      const effectiveCwd = (norm.kind === 'remote-node' && norm.cwd) ? norm.cwd : cwd;
      const promise = (async () => {
        const connections = await activeHands.call('discover', [{ cwd: effectiveCwd, refresh: forceRefresh }], 30000);
        if (Array.isArray(connections) && connections.length) {
          this.catalogCacheByTarget.set(key, connections);
          this.catalogCacheAtByTarget.set(key, Date.now());
          if (key === 'local') this.catalogCache = connections;
        }
        return connections;
      })().finally(() => {
        if (this._discoverInflight.get(flightKey) === promise) {
          this._discoverInflight.delete(flightKey);
        }
      });
      this._discoverInflight.set(flightKey, promise);
      return promise;
    };

    if (!refresh) {
      const cached = this.catalogCacheByTarget.get(key) || (key === 'local' ? this.catalogCache : null);
      const cachedAt = this.catalogCacheAtByTarget.get(key) || 0;
      if (Array.isArray(cached) && cached.length && cachedAt > 0) {
        const age = Date.now() - cachedAt;
        if (age < CATALOG_FRESH_MS) return cached;
        if (age < CATALOG_SWR_MS) {
          runFetch(false).catch(() => {});
          return cached;
        }
      }
    }

    return runFetch(refresh);
  }

  _connectionFor(agentId, accountId = 'default', executionTarget = null) {
    const cat = this._catalogFor(executionTarget);
    if (!Array.isArray(cat)) return null;
    return cat.find(c => c.agentId === agentId && (c.account || 'default') === (accountId || 'default')) || null;
  }

  _modelDescriptorFor(agentId, accountId = 'default', modelId = null, executionTarget = null) {
    const conn = this._connectionFor(agentId, accountId, executionTarget);
    if (!conn || !Array.isArray(conn.models)) return null;
    const want = modelId || conn.defaultModelId || null;
    if (!want) return null;
    return conn.models.find(m =>
      m && (
        m.id === want
        || m.modelId === want
        || (m.variantByEffort && Object.values(m.variantByEffort).includes(want))
      )
    ) || null;
  }

  _resolveTargetContextWindow(target, conn) {
    const modelId = (target && target.modelId) || (conn && conn.defaultModelId) || '';
    const agentId = (target && target.agentId) || (conn && conn.agentId) || '';
    if (conn && Array.isArray(conn.models) && modelId) {
      const hit = conn.models.find(m => m && (m.id === modelId || m.modelId === modelId));
      if (hit && Number(hit.contextWindow) > 0) return Math.round(Number(hit.contextWindow));
    }
    return inferModelContextWindow(modelId, agentId);
  }

  _maxPromptBytesForTarget(target, conn) {
    if (conn && conn.capabilities && conn.capabilities.wireHydration && conn.capabilities.wireHydration.state === 'supported') {
      return null;
    }
    const agentId = (target && target.agentId) || (conn && conn.agentId) || '';
    return maxPromptBytesForAgent(agentId);
  }

  _fitPartsForTarget(parts, target, conn, { promptText = '', modePrefix = '' } = {}) {
    if (!Array.isArray(parts) || !parts.length) return [];
    const targetWin = this._resolveTargetContextWindow(target, conn);
    const memBudget = memoryBudgetForContextWindow(targetWin);
    const maxPromptBytes = this._maxPromptBytesForTarget(target, conn);

    let maxMemBytes = null;
    if (maxPromptBytes != null && parts.some(p => p && p.kind === 'project-memory' && p.text)) {
      const nonMemParts = parts.filter(p => !(p && p.kind === 'project-memory'));
      const nonMemRendered = String(modePrefix || '') + renderUserPartsIntoPrompt(promptText, nonMemParts);
      const memCount = parts.filter(p => p && p.kind === 'project-memory' && p.text).length;
      // Reserve bytes for `<project_memory label="...">...</project_memory>` wrapper + separators
      const wrapperReserve = memCount * 220 + 512;
      const avail = maxPromptBytes - utf8ByteLength(nonMemRendered) - wrapperReserve;
      maxMemBytes = Math.floor(avail / Math.max(1, memCount));
    }

    let changed = false;
    const fitted = [];
    for (const p of parts) {
      if (p && p.kind === 'project-memory' && p.text) {
        if (maxMemBytes != null && maxMemBytes < 2048) {
          // User's own prompt/attachments already fill the harness's single-message byte cap:
          // omit project-memory rather than letting the harness truncate the user's request.
          changed = true;
          continue;
        }
        const needFit = p.text.length > memBudget || (maxMemBytes != null && utf8ByteLength(p.text) > maxMemBytes);
        if (needFit) {
          const next = fitProjectMemoryPart(p, memBudget, { maxUtf8Bytes: maxMemBytes });
          if (next !== p) changed = true;
          if (next && next.text) fitted.push(next);
          else changed = true;
          continue;
        }
      }
      fitted.push(p);
    }
    return changed ? fitted : parts;
  }

  isConversationBusy(conversationId) {
    const s = this.activeByConv.get(conversationId);
    return !!(s && s.size > 0);
  }

  _trackRun(conversationId, runState) {
    this.activeRuns.set(runState.runId, runState);
    let set = this.activeByConv.get(conversationId);
    if (!set) { set = new Set(); this.activeByConv.set(conversationId, set); }
    set.add(runState.runId);
  }

  _untrackRun(runState) {
    this.activeRuns.delete(runState.runId);
    const set = this.activeByConv.get(runState.conversationId);
    if (set) {
      set.delete(runState.runId);
      if (set.size === 0) this.activeByConv.delete(runState.conversationId);
    }
  }

  // Send a user message (either immediately or queued below an active run).
  async sendMessage(conversationId, rawEnvelope = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });

    const text = normalizeTextForDisplay(rawEnvelope.text || '').trim();
    const parts = Array.isArray(rawEnvelope.parts) ? rawEnvelope.parts : [];
    const images = Array.isArray(rawEnvelope.images) ? rawEnvelope.images : [];
    if (!text && !parts.length && !images.length) {
      throw Object.assign(new Error('Message text or attachment is required.'), { status: 400 });
    }

    const accessMode = ACCESS_IDS.has(rawEnvelope.accessMode) ? rawEnvelope.accessMode : 'full';
    const targets = Array.isArray(rawEnvelope.targets) && rawEnvelope.targets.length
      ? rawEnvelope.targets
      : [{
          agentId: rawEnvelope.agentId || 'agy',
          accountId: rawEnvelope.accountId || 'default',
          modelId: rawEnvelope.modelId || null,
          modelLabel: rawEnvelope.modelLabel || rawEnvelope.modelId || rawEnvelope.agentId || 'AI',
          effort: rawEnvelope.effort || 'normal',
        }];

    const executionTarget = this._resolveExecutionTarget(conv, rawEnvelope.executionTarget !== undefined ? rawEnvelope.executionTarget : null);
    const activeHands = this._handsFor(executionTarget, { conv, identity: rawEnvelope.identity || null });

    // Validate capabilities honestly BEFORE creating nodes!
    if (!this._catalogFor(executionTarget)) {
      await this.discover({ cwd: executionTarget.cwd || conv.cwd, executionTarget, identity: rawEnvelope.identity || null }).catch(() => {});
    }
    for (const t of targets) {
      const conn = this._connectionFor(t.agentId, t.accountId, executionTarget);
      if (conn && !conn.available) {
        throw Object.assign(new Error(`${conn.accountLabel}: ${conn.unavailableReason || 'not available'}`), { status: 409, code: 'AGENT_UNAVAILABLE' });
      }
      if (conn && conn.capabilities && conn.capabilities[accessMode] && conn.capabilities[accessMode].state !== 'supported') {
        throw Object.assign(new Error(`${conn.accountLabel}: ${conn.capabilities[accessMode].reason}`), { status: 409, code: 'CAPABILITY_UNSUPPORTED' });
      }
    }

    const parentId = rawEnvelope.parentId !== undefined ? rawEnvelope.parentId : conv.headNodeId;
    const modeKey = rawEnvelope.modeKey !== undefined ? String(rawEnvelope.modeKey || '') : (conv.modeKey || '');
    const callerEnvelope = {
      text,
      parts,
      images,
      accessMode,
      targets,
      modeKey,
      explicitParentId: rawEnvelope.parentId !== undefined ? rawEnvelope.parentId : null,
      intent: rawEnvelope.intent || 'send',
      ...(executionTarget.kind !== 'local' ? { executionTarget } : {}),
    };
    const envelope = {
      ...callerEnvelope,
      executionTarget,
      parentId,
      authorUser: rawEnvelope.authorUser || null,
      ...(rawEnvelope.identity ? { identity: rawEnvelope.identity } : {}),
      ...(rawEnvelope.flushIntervalMs !== undefined ? { flushIntervalMs: rawEnvelope.flushIntervalMs } : {}),
      ...(rawEnvelope.stallTimeoutMs !== undefined ? { stallTimeoutMs: rawEnvelope.stallTimeoutMs } : {}),
      ...(rawEnvelope.autoApproveReadTools ? { autoApproveReadTools: true } : {}),
      ...(rawEnvelope.cgRunId ? { cgRunId: String(rawEnvelope.cgRunId) } : {}),
      ...(rawEnvelope.cgNodeId ? { cgNodeId: String(rawEnvelope.cgNodeId) } : {}),
    };

    // Idempotency check (hashed on caller's requested fields, never mutable server headNodeId)
    const idemKey = rawEnvelope.idempotencyKey ? String(rawEnvelope.idempotencyKey) : null;
    const hash = digestEnvelope(callerEnvelope);
    if (idemKey) {
      const prior = this.notebook.checkIdempotency(idemKey);
      if (prior) {
        if (prior.envelopeHash !== hash) {
          throw Object.assign(new Error('Idempotency key reused with a different message.'), { status: 409 });
        }
        return prior.response;
      }
    }

    // If this conversation already has an active run and the user isn't explicitly branching:
    // either steer the active run natively (when requested & supported) or queue cleanly below it!
    if (this.isConversationBusy(conversationId) && envelope.intent !== 'branch') {
      if (envelope.intent === 'steer' && activeHands && typeof activeHands.steerRun === 'function') {
        const activeIds = [...(this.activeByConv.get(conversationId) || [])];
        if (activeIds.length === 1) {
          const runState = this.activeRuns.get(activeIds[0]);
          const steerHands = (runState && runState.hands) || activeHands;
          const activeNode = runState ? this.notebook.getNode(runState.nodeId) : null;
          const runConn = runState ? this._connectionFor(runState.agentId, runState.accountId, runState.executionTarget || executionTarget) : null;
          const steerAllowed = !runConn
            || !runConn.capabilities
            || !runConn.capabilities.steer
            || runConn.capabilities.steer.state === 'supported';
          if (runState && !runState.aborted && activeNode && activeNode.status === 'running' && steerAllowed && typeof steerHands.steerRun === 'function') {
            const steerParts = this._fitPartsForTarget(
              envelope.parts,
              { agentId: runState.agentId, modelId: activeNode.modelId },
              runConn,
              { promptText: envelope.text },
            );
            const steerPrompt = renderUserPartsIntoPrompt(envelope.text, steerParts);
            const steerRes = await steerHands.steerRun(runState.runId, steerPrompt, envelope.images || []);
            if (steerRes && steerRes.ok) {
              if (typeof runState.appendSteerBlock === 'function') {
                runState.appendSteerBlock({
                  text: envelope.text,
                  parts: buildStoredParts(envelope.parts, envelope.images),
                });
              }
              const resp = { steered: true, queued: false, runId: runState.runId, nodeId: runState.nodeId };
              if (idemKey) this.notebook.recordIdempotency(idemKey, conversationId, hash, resp);
              return resp;
            }
            // If the turn settled while steering was in flight, dispatch immediately instead of queueing.
            if (!this.isConversationBusy(conversationId)) {
              const latestConv = this.notebook.getConversation(conversationId) || conv;
              const resp = await this._dispatchEnvelope(latestConv, { ...envelope, parentId: latestConv.headNodeId });
              if (idemKey) this.notebook.recordIdempotency(idemKey, conversationId, hash, resp);
              return resp;
            }
          }
        }
      }
      const item = this.notebook.enqueueMessage({
        conversationId,
        targetParentId: null, // resolves to latest head when dispatched
        idempotencyKey: idemKey,
        envelope,
      });
      const resp = { queued: true, queueItem: item };
      if (idemKey) this.notebook.recordIdempotency(idemKey, conversationId, hash, resp);
      return resp;
    }

    const resp = await this._dispatchEnvelope(conv, envelope);
    if (idemKey) this.notebook.recordIdempotency(idemKey, conversationId, hash, resp);
    return resp;
  }

  async _dispatchEnvelope(conv, envelope) {
    const parentId = envelope.parentId !== undefined ? envelope.parentId : conv.headNodeId;
    const pathBeforeUser = parentId ? this.notebook.getPathToNode(conv.id, parentId) : [];

    // Update default title on first user turn, and persist prompt mode if changed.
    const convPatch = {};
    const titleSource = envelope.text || (envelope.parts || []).find(p => p && p.kind === 'pasted' && p.text)?.text || '';
    if (conv.title === 'New conversation' && titleSource) {
      convPatch.title = autoTitleFromText(titleSource);
    }
    const prevModeKey = conv.modeKey || '';
    const nextModeKey = envelope.modeKey !== undefined ? String(envelope.modeKey || '') : prevModeKey;
    if (nextModeKey !== prevModeKey) {
      convPatch.modeKey = nextModeKey;
    }
    if (Object.keys(convPatch).length) {
      this.notebook.updateConversation(conv.id, convPatch);
    }

    // Resolve active prompt mode instructions for system-prompt delivery by every harness.
    // Never prepend `<!-- chattering-mode -->` into the user message: each adapter places
    // `modeStep` in its real system prompt (or system-message hook / Muse session opener).
    const modePrefix = '';
    let modeStep = null;
    if (nextModeKey && typeof this.resolveMode === 'function') {
      const modeObj = this.resolveMode(nextModeKey);
      if (modeObj && modeObj.instructions) {
        modeStep = {
          id: `${modeObj.key}:${crypto.createHash('sha256').update(String(modeObj.instructions)).digest('hex').slice(0, 12)}`,
          key: modeObj.key,
          label: modeObj.label || modeObj.key,
          text: `# Current prompt mode: ${modeObj.label || modeObj.key}\n${String(modeObj.instructions).trim()}`,
          changed: pathBeforeUser.length === 0 || nextModeKey !== prevModeKey,
        };
      }
    }

    // Store images metadata in parts (never duplicating huge base64 strings twice).
    const storedParts = buildStoredParts(envelope.parts, envelope.images);

    const userNode = this.notebook.createNode({
      conversationId: conv.id,
      parentId,
      kind: 'user',
      status: 'completed',
      author: (envelope.authorUser && envelope.authorUser.id) ? `user:${envelope.authorUser.id}` : 'user',
      accessMode: envelope.accessMode,
      text: envelope.text,
      parts: storedParts,
      setHead: true,
    });
    if (envelope.authorUser && envelope.authorUser.id) {
      const aid = String(envelope.authorUser.id);
      const aname = String(envelope.authorUser.name || '');
      const aglyph = envelope.authorUser.glyph ? String(envelope.authorUser.glyph) : undefined;
      const acolor = envelope.authorUser.color ? String(envelope.authorUser.color) : undefined;
      const ascope = envelope.authorUser.scope ? String(envelope.authorUser.scope) : undefined;
      const curMeta = (conv.meta && typeof conv.meta === 'object') ? conv.meta : {};
      const prevParts = Array.isArray(curMeta.participants) ? curMeta.participants : [];
      const idx = prevParts.findIndex(p => p && String(p.id) === aid);
      const nextRec = {
        id: aid,
        name: aname,
        ...(aglyph ? { glyph: aglyph } : {}),
        ...(acolor ? { color: acolor } : {}),
        ...(ascope ? { scope: ascope } : {}),
      };
      if (idx < 0 || prevParts[idx].name !== aname || (aglyph && prevParts[idx].glyph !== aglyph) || (acolor && prevParts[idx].color !== acolor)) {
        const nextParts = idx < 0
          ? [...prevParts, nextRec]
          : prevParts.map((p, k) => (k === idx ? { ...p, ...nextRec } : p));
        conv = this.notebook.updateConversation(conv.id, { meta: { ...curMeta, participants: nextParts } }) || conv;
      }
    }
    this._notifySynced(conv.id);

    const assistantNodes = [];
    const executionTarget = this._resolveExecutionTarget(conv, envelope.executionTarget);
    const activeHands = this._handsFor(executionTarget, { conv, identity: envelope.identity || null });
    const bindingScope = this._bindingScopeFor(executionTarget, activeHands);

    // Snapshot which (agentId, accountId) had `parentId` as tip BEFORE any sibling in a
    // parallel fan-out claims the tip session, so 2nd+ siblings on the same harness know
    // `parentId` is still the clean tip (`isTip: true`) and can fork without leaking later turns.
    const wasTipAtDispatch = new Set();
    if (parentId) {
      for (const t of envelope.targets) {
        const acct = t.accountId || 'default';
        const key = `${t.agentId}:${acct}`;
        if (wasTipAtDispatch.has(key)) continue;
        const tipCheck = this.notebook.getNativeBinding(conv.id, t.agentId, acct, parentId, {
          osAccount: bindingScope,
          onlyIfTip: true,
        });
        if (tipCheck) wasTipAtDispatch.add(key);
      }
    }

    for (let i = 0; i < envelope.targets.length; i++) {
      const target = envelope.targets[i];
      const accountId = target.accountId || 'default';
      const conn = this._connectionFor(target.agentId, accountId, executionTarget);
      const agentLabel = (conn && conn.accountLabel) || target.agentId;
      const targetParts = this._fitPartsForTarget(envelope.parts, target, conn, {
        promptText: envelope.text,
        modePrefix,
      });
      const basePromptText = modePrefix + renderUserPartsIntoPrompt(envelope.text, targetParts);
      const {
        canNativeContinue,
        binding,
        forkFrom,
        handoffTurns,
        handoffReceipt: baseHandoffReceipt,
      } = this._resolveTurnContinuity({
        conv,
        parentId,
        pathBeforeUser,
        target,
        accountId,
        conn,
        agentLabel,
        bindingScope,
        wasTip: wasTipAtDispatch.has(`${target.agentId}:${accountId}`),
        currentPromptBytes: utf8ByteLength(basePromptText),
      });
      const {
        effectiveParts: effectiveTargetParts,
        effectivePromptText: promptText,
        effectiveReceipt: handoffReceipt,
      } = this._applyPendingCompactionCarryOver({
        pathBeforeUser,
        target,
        accountId,
        conn,
        targetParts,
        promptText: basePromptText,
        binding,
        forkFrom,
        handoffReceipt: baseHandoffReceipt,
      });

      const assistantNode = this.notebook.createNode({
        conversationId: conv.id,
        parentId: userNode.id,
        kind: envelope.isMerge ? 'merge' : 'assistant',
        status: 'running',
        author: target.agentId,
        agentId: target.agentId,
        accountId,
        modelId: target.modelId || (conn && conn.defaultModelId) || null,
        modelLabel: target.modelLabel || target.modelId || agentLabel,
        effort: target.effort || 'normal',
        accessMode: envelope.accessMode,
        text: '',
        blocks: [],
        handoffReceipt,
        setHead: i === 0,
      });
      assistantNodes.push(assistantNode);

      await this._launchRun({
        conv,
        node: assistantNode,
        target,
        accountId,
        promptText,
        rawUserText: envelope.text,
        userParts: effectiveTargetParts,
        images: envelope.images || [],
        accessMode: envelope.accessMode,
        binding,
        forkFrom,
        canNativeContinue,
        handoffTurns,
        authorUser: envelope.authorUser || null,
        modeStep,
        flushIntervalMs: envelope.flushIntervalMs,
        stallTimeoutMs: envelope.stallTimeoutMs,
        autoApproveReadTools: Boolean(envelope.autoApproveReadTools),
        cgRunId: envelope.cgRunId || null,
        cgNodeId: envelope.cgNodeId || null,
        executionTarget,
        runHands: activeHands,
      });
    }

    return {
      queued: false,
      userNode,
      assistantNodes,
    };
  }

  _resolveTurnContinuity({ conv, parentId, pathBeforeUser, target, accountId, conn, agentLabel, bindingScope = this.osAccount, wasTip = false, currentPromptBytes = 0 }) {
    const canNativeContinue = !conn || !conn.capabilities || !conn.capabilities.nativeContinue
      ? true
      : conn.capabilities.nativeContinue.state === 'supported';
    const canNativeFork = !!(conn && conn.capabilities && conn.capabilities.nativeFork && conn.capabilities.nativeFork.state === 'supported');

    const binding = (parentId && canNativeContinue)
      ? this.notebook.getNativeBinding(conv.id, target.agentId, accountId, parentId, {
          osAccount: bindingScope,
          onlyIfTip: true,
        })
      : null;

    let forkFrom = null;
    if (!binding && parentId && canNativeFork) {
      const sourceBind = this.notebook.getNativeBinding(conv.id, target.agentId, accountId, parentId, {
        osAccount: bindingScope,
        onlyIfTip: false,
        excludeFailed: true,
      });
      if (sourceBind && sourceBind.nativeSessionId) {
        const m = sourceBind.meta || {};
        const hasExactBoundary = Boolean(m.nativeTurnId || Number.isInteger(m.nativeLineCount) || m.nativeEntryId);
        if (wasTip || hasExactBoundary) {
          forkFrom = {
            nativeSessionId: sourceBind.nativeSessionId,
            nativeSessionPath: sourceBind.nativeSessionPath || null,
            nativeTurnId: m.nativeTurnId || null,
            nativeLineCount: Number.isInteger(m.nativeLineCount) ? m.nativeLineCount : null,
            nativeEntryId: m.nativeEntryId || null,
            isTip: !!wasTip,
          };
        }
      }
    }

    let handoffTurns = null;
    let handoffReceipt = null;
    if (!binding && pathBeforeUser.length > 0) {
      const targetWin = this._resolveTargetContextWindow(target, conn);
      let budgetChars = handoffBudgetForContextWindow(targetWin);
      let projectMemoryBudgetChars = memoryBudgetForContextWindow(targetWin);
      const maxPromptBytes = this._maxPromptBytesForTarget(target, conn);
      if (maxPromptBytes != null) {
        // Harnesses like Antigravity flatten `handoffTurns` + `promptText` into a single
        // USER_INPUT step capped at 192,000 UTF-8 bytes; size handoff history to stay
        // safely below `maxPromptBytes` while reserving space for the current prompt & headers.
        const availForHistory = Math.max(8000, Math.floor((maxPromptBytes - Number(currentPromptBytes || 0) - 2048) * 0.92));
        budgetChars = Math.min(budgetChars, availForHistory);
        projectMemoryBudgetChars = Math.min(
          projectMemoryBudgetChars,
          Math.max(MIN_MEMORY_BUDGET_CHARS, Math.floor(budgetChars * 0.72)),
        );
      }
      const h = buildHandoffContext(pathBeforeUser, {
        targetAgentName: agentLabel,
        budgetChars,
        projectMemoryBudgetChars,
        targetSupportsImages: !!(conn && conn.capabilities && conn.capabilities.images && conn.capabilities.images.state === 'supported'),
      });
      handoffTurns = h.turns;
      handoffReceipt = forkFrom
        ? {
            summary: `Forked native ${agentLabel} session`,
            nativeFork: true,
            forkedFromSessionId: forkFrom.nativeSessionId,
          }
        : h.receipt;
    }

    return { canNativeContinue, binding, forkFrom, handoffTurns, handoffReceipt };
  }

  _applyPendingCompactionCarryOver({
    pathBeforeUser,
    target,
    accountId,
    conn,
    targetParts,
    promptText,
    binding,
    forkFrom,
    handoffReceipt,
  }) {
    if ((!binding && !forkFrom) || !Array.isArray(pathBeforeUser) || !pathBeforeUser.length) {
      return {
        effectiveParts: targetParts,
        effectivePromptText: promptText,
        effectiveReceipt: handoffReceipt,
      };
    }
    const pending = findPendingNativeCompaction(pathBeforeUser, {
      agentId: target && target.agentId,
      accountId,
    });
    if (!pending) {
      return {
        effectiveParts: targetParts,
        effectivePromptText: promptText,
        effectiveReceipt: handoffReceipt,
      };
    }
    const carryOver = buildCompactionCarryOver(pathBeforeUser, {
      targetAgentId: (target && target.agentId) || '',
      targetContextWindow: this._resolveTargetContextWindow(target, conn),
      currentPromptBytes: utf8ByteLength(promptText),
      hasExplicitProjectMemory: (targetParts || []).some(p => p && p.kind === 'project-memory' && p.text),
      maxPromptBytes: this._maxPromptBytesForTarget(target, conn),
    });
    if (!carryOver) {
      return {
        effectiveParts: targetParts,
        effectivePromptText: promptText,
        effectiveReceipt: handoffReceipt,
      };
    }
    const carriedParts = [];
    if (carryOver.carriedMemory && carryOver.carriedMemory.text) {
      carriedParts.push(carryOver.carriedMemory);
    }
    if (carryOver.carriedUserMessages && carryOver.carriedUserMessages.text) {
      carriedParts.push({
        kind: 'earlier-user-messages',
        label: 'Earlier User Messages',
        text: carryOver.carriedUserMessages.text,
      });
    }
    const effectiveParts = carriedParts.length ? [...carriedParts, ...(targetParts || [])] : (targetParts || []);
    const effectivePromptText = carryOver.prefixText + promptText;
    const effectiveReceipt = handoffReceipt
      ? {
          ...handoffReceipt,
          ...carryOver.receipt,
          summary: handoffReceipt.summary
            ? `${handoffReceipt.summary} · ${carryOver.receipt.summary}`
            : carryOver.receipt.summary,
        }
      : carryOver.receipt;
    return { effectiveParts, effectivePromptText, effectiveReceipt };
  }

  async _launchRun({ conv, node, target, accountId, promptText, rawUserText = null, userParts = null, images, accessMode, binding, forkFrom = null, canNativeContinue = true, handoffTurns, authorUser = null, modeStep = null, flushIntervalMs = undefined, stallTimeoutMs: overrideStallMs = undefined, autoApproveReadTools = false, cgRunId = null, cgNodeId = null, executionTarget = null, runHands = null }) {
    const activeHands = runHands || this._handsFor(executionTarget || this._resolveExecutionTarget(conv));
    const effectiveTarget = normalizeExecutionTarget(executionTarget || this._resolveExecutionTarget(conv), { strict: false });
    const isRemoteRun = isRemoteExecutionTarget(effectiveTarget) || Boolean(activeHands && activeHands.isRemote);
    const bindingScope = this._bindingScopeFor(effectiveTarget, activeHands);
    const runId = makeId('run');
    const blocks = [];
    const toolIndexById = new Map();
    let fullText = '';
    let dirty = false;
    let nativeSessionId = binding ? binding.nativeSessionId : null;
    let nativeSessionPath = binding ? binding.nativeSessionPath : null;
    let nativeTurnId = null;
    let nativeLineCount = null;
    let nativeEntryId = null;
    let nativeAltPaths = Array.isArray(binding && binding.meta && binding.meta.altPaths) ? [...binding.meta.altPaths] : [];
    let latestUsage = null;
    let sawCompaction = false;
    // Find previous assistant context fill on this branch so we can compute exact per-turn contextDelta.
    const prevContextTokens = (() => {
      if (!node || !node.parentId) return null;
      const chain = this.notebook.getPathToNode(conv.id, node.parentId);
      for (let i = chain.length - 1; i >= 0; i--) {
        const n = chain[i];
        if (!n) continue;
        if (n.kind === 'compact') return null; // reset after compaction
        if ((n.kind === 'assistant' || n.kind === 'merge') && n.usage) {
          const nu = normalizeUsage(n.usage, { agentId: n.agentId || '', modelId: n.modelId || '' });
          if (nu && !nu.isCumulative && nu.contextTokens > 0) return nu.contextTokens;
        }
      }
      return null;
    })();

    const buildBindingMeta = (extraMeta = null) => ({
      ...(nativeAltPaths.length ? { altPaths: nativeAltPaths } : {}),
      ...(nativeTurnId ? { nativeTurnId } : {}),
      ...(Number.isInteger(nativeLineCount) ? { nativeLineCount } : {}),
      ...(nativeEntryId ? { nativeEntryId } : {}),
      ...(extraMeta && typeof extraMeta === 'object' ? extraMeta : {}),
    });

    let turnCheckpoint = null;
    const buildBookmark = () => ((nativeSessionId || turnCheckpoint) ? {
      ...(nativeSessionId ? {
        sessionId: nativeSessionId,
        sessionPath: nativeSessionPath,
        ...(nativeTurnId ? { turnId: nativeTurnId } : {}),
        ...(Number.isInteger(nativeLineCount) ? { lineCount: nativeLineCount } : {}),
        ...(nativeEntryId ? { entryId: nativeEntryId } : {}),
      } : {}),
      ...(turnCheckpoint ? { checkpoint: turnCheckpoint } : {}),
    } : null);

    const persistBindingNow = (extraMeta = null) => {
      if (!canNativeContinue || node.kind === 'compact' || !nativeSessionId) return;
      this.notebook.setNativeBinding({
        conversationId: conv.id,
        agentId: target.agentId,
        accountId,
        osAccount: bindingScope,
        syncedNodeId: node.id,
        nativeSessionId,
        nativeSessionPath,
        meta: buildBindingMeta(extraMeta),
      });
    };

    persistBindingNow();

    let retryStatus = '';
    const effectiveFlushMs = Number.isFinite(Number(flushIntervalMs)) && Number(flushIntervalMs) >= 10
      ? Math.min(5000, Math.floor(Number(flushIntervalMs)))
      : FLUSH_INTERVAL_MS;

    // Two halves of streaming (design: v2/brain/live-patch.js):
    //  - live patches: every FLUSH_INTERVAL_MS, only what changed, to screens;
    //  - durable snapshots: the whole node to SQLite and the numbered event log,
    //    at the DURABLE_* pace, and at once when state must be exact (approval
    //    waits, retries, the end of the run).
    // `liveSeq` numbers the patches; every snapshot of this node carries the
    // `liveSeq` it includes, so a screen can tell which patches it still needs.
    let liveSeq = 0;
    let runFinished = false; // set by onDone/onError: late events must not rewrite the final answer
    let streamTimer = null;
    let durableTimer = null;
    let durableBytes = 0;
    const liveBlocks = () => (retryStatus ? [...blocks, { kind: 'retry', text: retryStatus }] : blocks);
    let liveMirror = mirrorLive({ text: fullText, blocks: liveBlocks(), usage: latestUsage });
    const streamNow = () => {
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
      if (runFinished) return;
      let diff;
      try {
        diff = diffLive(liveMirror, { text: fullText, blocks: liveBlocks(), usage: latestUsage });
      } catch {
        // Never let the live view break a run: send the whole state instead.
        dirty = true;
        flush('node_updated', { reset: true });
        return;
      }
      liveMirror = diff.mirror;
      if (!diff.ops.length) return;
      liveSeq++;
      this.notebook.emitTransient(conv.id, 'node_stream', { nodeId: node.id, liveSeq, ops: diff.ops });
    };
    const scheduleStream = () => {
      if (!streamTimer && !runFinished) streamTimer = setTimeout(streamNow, effectiveFlushMs);
    };
    const stopStreamTimers = () => {
      if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
      if (durableTimer) { clearTimeout(durableTimer); durableTimer = null; }
    };
    // Durable snapshot now. `reset` is for changes patches cannot express
    // (blocks removed by a retry): it starts a new patch numbering instead.
    const flush = (forceType = 'node_updated', { reset = false } = {}) => {
      if (durableTimer) { clearTimeout(durableTimer); durableTimer = null; }
      if (runFinished) return;
      if (reset) {
        if (streamTimer) { clearTimeout(streamTimer); streamTimer = null; }
        liveSeq++;
        liveMirror = mirrorLive({ text: fullText, blocks: liveBlocks(), usage: latestUsage });
      } else {
        streamNow();
        if (!dirty && forceType === 'node_updated') return;
      }
      dirty = false;
      const snapBlocks = [...liveBlocks()];
      const blocksJson = JSON.stringify(snapBlocks);
      durableBytes = blocksJson.length + fullText.length;
      this.notebook.updateNode(node.id, {
        text: fullText,
        blocks: snapBlocks,
        usage: latestUsage,
        nativeBookmark: buildBookmark(),
      }, { eventType: forceType, liveSeq, blocksJson });
    };
    const scheduleDurable = () => {
      if (durableTimer || runFinished) return;
      const delay = Math.min(DURABLE_MAX_MS, Math.max(DURABLE_MIN_MS, Math.round(durableBytes / 100)));
      durableTimer = setTimeout(() => { durableTimer = null; flush('node_updated'); }, delay);
      if (durableTimer.unref) durableTimer.unref();
    };
    // A token-level change (text, thinking, arguments, live output).
    const scheduleFlush = () => {
      dirty = true;
      scheduleStream();
      scheduleDurable();
    };
    // A structural change (a tool starts or ends, a steer message lands):
    // screens see it at once; the durable snapshot follows on its pace.
    const flushStructural = () => {
      dirty = true;
      streamNow();
      scheduleDurable();
    };
    this.notebook.registerLiveNode(node.id, conv.id, {
      snapshot: () => {
        streamNow();
        return { text: fullText, blocks: [...liveBlocks()], usage: latestUsage, liveSeq };
      },
    });
    // The empty starting state, numbered 0, so screens can apply patch 1.
    dirty = true;
    flush('node_updated');

    const runStartedAt = Date.now();
    let firstEventAt = null;
    let firstTextAt = null;
    let lastTextAt = null;
    let textChars = 0;
    let textTimedChars = 0;
    let textChunks = 0;
    let firstThinkAt = null;
    let lastThinkAt = null;
    let thinkChars = 0;
    let thinkTimedChars = 0;
    let thinkChunks = 0;
    let openToolCount = 0;
    let lastActivityAt = runStartedAt;
    const liveAct = {
      phase: 'waiting',
      phaseSince: runStartedAt,
      keepaliveCount: 0,
      lastDeltaAt: runStartedAt,
      updatedAt: runStartedAt,
      model: node.modelId || node.modelLabel || '',
    };
    let lastLiveActEmitAt = 0;
    let lastKeepaliveAt = 0;
    let lastLiveActPhase = '';
    const emitLiveActivity = (patch = null, force = false) => {
      if (patch && typeof patch === 'object') Object.assign(liveAct, patch);
      const nowMs = Date.now();
      const phaseChanged = liveAct.phase !== lastLiveActPhase;
      if (!force && !phaseChanged && (nowMs - lastLiveActEmitAt) < 500) return;
      lastLiveActEmitAt = nowMs;
      lastLiveActPhase = liveAct.phase;
      if (typeof this.notebook.setLiveActivity === 'function') {
        this.notebook.setLiveActivity(conv.id, node.id, { ...liveAct });
      }
    };
    const stallTimeoutMs = (() => {
      if (overrideStallMs !== undefined && overrideStallMs !== null && Number.isFinite(Number(overrideStallMs))) {
        const n = Math.floor(Number(overrideStallMs));
        if (n === 0) return 0;
        if (n >= 5000) return n;
      }
      const raw = Number(process.env.CHATTERING_STALL_TIMEOUT_MS || process.env.AICONVO_MODEL_ACTIVITY_TIMEOUT_MS || 0);
      if (Number.isFinite(raw) && raw === 0 && (process.env.CHATTERING_STALL_TIMEOUT_MS === '0' || process.env.AICONVO_MODEL_ACTIVITY_TIMEOUT_MS === '0')) return 0;
      if (Number.isFinite(raw) && raw >= 5000) return raw;
      return 4 * 60 * 1000;
    })();
    let stallTimer = null;
    const clearStallTimer = () => {
      if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
    };
    const buildTimingMeta = (finishedAtMs, usageObj) => {
      const durMs = Math.max(1, finishedAtMs - runStartedAt);
      const waitMs = firstTextAt != null ? Math.max(0, firstTextAt - runStartedAt) : null;
      const startMs = firstEventAt != null ? Math.max(0, firstEventAt - runStartedAt) : null;
      const textMs = (firstTextAt != null && lastTextAt != null && lastTextAt > firstTextAt) ? (lastTextAt - firstTextAt) : 0;
      const thinkMs = (firstThinkAt != null && lastThinkAt != null && lastThinkAt > firstThinkAt) ? (lastThinkAt - firstThinkAt) : 0;
      const outTok = Number((usageObj && (usageObj.turnOutputTotal || usageObj.output)) || 0);
      const tokPerSec = (textMs >= 250 && textTimedChars >= 12)
        ? Math.round(((textTimedChars / 4) / (textMs / 1000)) * 10) / 10
        : (outTok > 0 && durMs >= 500 ? Math.round((outTok / (durMs / 1000)) * 10) / 10 : null);
      return {
        startedAt: runStartedAt,
        finishedAt: finishedAtMs,
        durationMs: durMs,
        ...(waitMs != null ? { waitMs } : {}),
        ...(startMs != null ? { startMs } : {}),
        text: { chars: textChars, timedChars: textTimedChars, ms: textMs, chunks: textChunks },
        thinking: { chars: thinkChars, timedChars: thinkTimedChars, ms: thinkMs, chunks: thinkChunks },
        tool: { chars: 0, timedChars: 0, ms: 0, chunks: 0 },
        ...(tokPerSec != null ? { tokPerSec } : {}),
      };
    };

    const runState = {
      runId,
      conversationId: conv.id,
      nodeId: node.id,
      agentId: target.agentId,
      accountId,
      hands: activeHands,
      executionTarget: effectiveTarget,
      aborted: false,
      appendSteerBlock: ({ text = '', parts = [] } = {}) => {
        blocks.push({
          kind: 'steer',
          text: String(text || ''),
          parts: Array.isArray(parts) ? parts : [],
          ts: new Date().toISOString(),
        });
        flushStructural();
      },
    };
    this._trackRun(conv.id, runState);
    if (stallTimeoutMs > 0) {
      stallTimer = setInterval(() => {
        if (runState.aborted || openToolCount > 0) return;
        try {
          const pending = this.notebook.listPendingApprovals(conv.id);
          if (Array.isArray(pending) && pending.some(a => a && a.runId === runId)) return;
        } catch {}
        const nowMs = Date.now();
        const idleMs = nowMs - lastActivityAt;
        const providerAlive = liveAct.keepaliveCount > 0 && nowMs - lastKeepaliveAt < KEEPALIVE_FRESH_MS;
        const limitMs = providerAlive ? Math.max(stallTimeoutMs, PROVIDER_ALIVE_STALL_MS) : stallTimeoutMs;
        if (idleMs >= limitMs) {
          clearStallTimer();
          runState.abortReason = 'stall';
          this.abortRunById(runId).catch(() => {});
        }
      }, Math.min(15000, Math.max(1000, Math.floor(stallTimeoutMs / 4))));
      if (stallTimer.unref) stallTimer.unref();
    }
    this._notifySynced(conv.id);
    this._notifyRunState({
      runId,
      conversationId: conv.id,
      title: conv.title || 'Conversation',
      nodeId: node.id,
      agentId: target.agentId,
      modelLabel: node.modelLabel || node.modelId || target.agentId,
      authorUser: authorUser || null,
      status: 'running',
      statusText: 'working',
      abort: () => this.abortRunById(runId),
    });

    const onEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
      const evNow = Date.now();
      // Ephemeral wire/provider activity hints MUST be handled before touching
      // `lastActivityAt` so keepalives from a wedged upstream never defeat the
      // stall timer, and they never write to SQLite.
      if (ev.kind === 'activity_hint') {
        const prevPhase = liveAct.phase;
        if (typeof ev.phase === 'string' && ev.phase) liveAct.phase = ev.phase;
        if (liveAct.phase !== prevPhase) {
          liveAct.phaseSince = evNow;
          if (liveAct.phase === 'request' || (liveAct.phase === 'buffering' && !ev.keepalive)) {
            liveAct.keepaliveCount = 0;
          }
        }
        if (ev.keepalive) {
          liveAct.keepaliveCount = (liveAct.keepaliveCount || 0) + 1;
          lastKeepaliveAt = evNow;
        }
        if (typeof ev.model === 'string' && ev.model) liveAct.model = ev.model;
        liveAct.updatedAt = evNow;
        emitLiveActivity(null, liveAct.phase !== prevPhase);
        return;
      }
      lastActivityAt = evNow;
      if (['thinking_delta', 'text_delta', 'tool_args_delta', 'tool_start', 'tool_update', 'tool_end', 'subagent_event'].includes(ev.kind)) {
        const phaseChanged = liveAct.phase !== 'streaming';
        liveAct.lastDeltaAt = evNow;
        liveAct.updatedAt = evNow;
        if (phaseChanged || liveAct.keepaliveCount > 0) {
          liveAct.phase = 'streaming';
          liveAct.phaseSince = evNow;
          liveAct.keepaliveCount = 0;
          emitLiveActivity(null, true);
        } else if (evNow - lastLiveActEmitAt >= 2500) {
          emitLiveActivity(null, true);
        }
      }
      if (firstEventAt == null && ['thinking_delta', 'text_delta', 'tool_args_delta', 'tool_start'].includes(ev.kind)) {
        firstEventAt = evNow;
      }
      if (ev.kind === 'native_session') {
        const discovered = [];
        if (ev.sessionId) nativeSessionId = ev.sessionId;
        if (ev.sessionPath) {
          nativeSessionPath = ev.sessionPath;
          discovered.push(ev.sessionPath);
        }
        if (Array.isArray(ev.altPaths)) {
          for (const p of ev.altPaths) {
            if (p && !nativeAltPaths.includes(p)) nativeAltPaths.push(p);
            if (p) discovered.push(p);
          }
        }
        persistBindingNow();
        // Claim ownership of newly-created native files immediately so the v1
        // file watcher suppresses duplicate sidebar/search rows during Turn 1.
        if (discovered.length && typeof this.notebook.recordOwnedNativePaths === 'function') {
          if (this.notebook.recordOwnedNativePaths(conv.id, discovered)) {
            this._notifySynced(conv.id);
          }
        }
        return;
      }
      if (ev.kind === 'retry') {
        // Retract just the failed attempt's streamed fragments. Preserve
        // completed steps, including any intervening steering messages.
        const remaining = { text: ev.textChars || 0, thinking: ev.thinkingChars || 0 };
        if (remaining.text) fullText = fullText.slice(0, -remaining.text);
        for (let i = blocks.length - 1; i >= 0 && (remaining.text || remaining.thinking); i--) {
          const b = blocks[i];
          if ((b.kind !== 'text' && b.kind !== 'thinking') || !remaining[b.kind]) continue;
          const count = Math.min(b.text.length, remaining[b.kind]);
          remaining[b.kind] -= count;
          b.text = b.text.slice(0, b.text.length - count);
          if (!b.text) blocks.splice(i, 1);
        }
        retryStatus = `Retrying ${ev.attempt} of ${ev.maxAttempts}${ev.reason ? ' · ' + ev.reason : ''}`;
        dirty = true;
        flush('node_updated', { reset: true });
        this._notifyRunState({ runId, conversationId: conv.id, status: 'running', statusText: retryStatus });
        return;
      }
      if (retryStatus && ['thinking_delta', 'text_delta', 'tool_args_delta', 'tool_start'].includes(ev.kind)) {
        retryStatus = '';
        this._notifyRunState({ runId, conversationId: conv.id, status: 'running', statusText: 'working' });
      }
      if (ev.kind === 'thinking_delta' && ev.delta) {
        if (firstThinkAt == null) firstThinkAt = evNow;
        else thinkTimedChars += ev.delta.length;
        lastThinkAt = evNow;
        thinkChars += ev.delta.length;
        thinkChunks++;
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'thinking') last.text += ev.delta;
        else blocks.push({ kind: 'thinking', text: ev.delta });
        scheduleFlush();
        return;
      }
      if (ev.kind === 'text_delta' && ev.delta) {
        if (firstTextAt == null) firstTextAt = evNow;
        else textTimedChars += ev.delta.length;
        lastTextAt = evNow;
        textChars += ev.delta.length;
        textChunks++;
        fullText += ev.delta;
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'text') last.text += ev.delta;
        else blocks.push({ kind: 'text', text: ev.delta });
        scheduleFlush();
        if (typeof this.onRunTextDelta === 'function') {
          try {
            this.onRunTextDelta({
              runId,
              conversationId: conv.id,
              nodeId: node.id,
              delta: ev.delta,
              fullText,
              done: false,
            });
          } catch {}
        }
        return;
      }
      if (ev.kind === 'tool_args_delta') {
        const callId = ev.callId || makeId('tc');
        let idx = toolIndexById.get(callId);
        if (idx == null && ev.tempCallId && toolIndexById.has(ev.tempCallId)) {
          idx = toolIndexById.get(ev.tempCallId);
          toolIndexById.delete(ev.tempCallId);
          toolIndexById.set(callId, idx);
        }
        if (idx != null && blocks[idx]) {
          const blk = blocks[idx];
          blk.callId = callId;
          if (ev.name && ev.name !== '?') blk.name = ev.name;
          if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
            blk.args = ev.args;
          }
          if (ev.summary) blk.summary = ev.summary;
          if (ev.diff) blk.diff = ev.diff;
          if (ev.diffStats) blk.diffStats = ev.diffStats;
          applyStreamedArgs(blk, ev);
          if (!blk.done && blk.phase !== 'running') blk.phase = ev.phase || 'args';
          scheduleFlush();
        } else {
          const block = {
            kind: 'tool',
            callId,
            name: ev.name || 'tool',
            args: (ev.args && typeof ev.args === 'object') ? ev.args : {},
            summary: ev.summary || '',
            rawArgs: '',
            phase: ev.phase || 'args',
            argsStartedAt: evNow,
            output: '',
            isError: false,
            diff: ev.diff || null,
            ...(ev.diffStats ? { diffStats: ev.diffStats } : {}),
            done: false,
          };
          applyStreamedArgs(block, ev);
          toolIndexById.set(callId, blocks.length);
          blocks.push(block);
          // A new step appears on screens at once, like a tool start.
          flushStructural();
        }
        return;
      }
      if (ev.kind === 'tool_start') {
        openToolCount++;
        const callId = ev.callId || makeId('tc');
        let idx = toolIndexById.get(callId);
        if (idx == null && ev.tempCallId && toolIndexById.has(ev.tempCallId)) {
          idx = toolIndexById.get(ev.tempCallId);
          toolIndexById.delete(ev.tempCallId);
          toolIndexById.set(callId, idx);
        }
        if (idx != null && blocks[idx]) {
          const blk = blocks[idx];
          blk.callId = callId;
          if (ev.name) blk.name = ev.name;
          if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
            blk.args = ev.args;
          }
          if (ev.summary) blk.summary = ev.summary;
          if (ev.diff) blk.diff = ev.diff;
          if (ev.diffStats) blk.diffStats = ev.diffStats;
          blk.phase = 'running';
          blk.startedAt = evNow;
          blk.done = false;
        } else {
          const block = {
            kind: 'tool',
            callId,
            name: ev.name || 'tool',
            args: ev.args || {},
            summary: ev.summary || '',
            phase: 'running',
            startedAt: evNow,
            output: '',
            isError: false,
            diff: ev.diff || null,
            ...(ev.diffStats ? { diffStats: ev.diffStats } : {}),
            done: false,
          };
          toolIndexById.set(block.callId, blocks.length);
          blocks.push(block);
        }
        flushStructural();
        this._notifyRunState({
          runId,
          conversationId: conv.id,
          status: 'running',
          statusText: ev.name ? 'running ' + ev.name : 'working',
        });
        return;
      }
      if (ev.kind === 'tool_update') {
        const idx = toolIndexById.get(ev.callId);
        if (idx != null && blocks[idx]) {
          if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
            blocks[idx].args = { ...(blocks[idx].args || {}), ...ev.args };
          }
          if (ev.summary) blocks[idx].summary = ev.summary;
          if (ev.diff) blocks[idx].diff = ev.diff;
          if (ev.diffStats) blocks[idx].diffStats = ev.diffStats;
          if (typeof ev.phase === 'string' && ev.phase && !blocks[idx].done && blocks[idx].phase !== ev.phase) {
            blocks[idx].phase = ev.phase;
            if (ev.phase === 'background' && !blocks[idx].backgroundedAt) {
              blocks[idx].backgroundedAt = evNow;
            }
          }
          if (ev.output !== undefined) {
            blocks[idx].output = String(ev.output || '').slice(-12000);
          }
          scheduleFlush();
        }
        return;
      }
      if (ev.kind === 'tool_end') {
        let idx = toolIndexById.get(ev.callId);
        if (idx == null && ev.tempCallId && toolIndexById.has(ev.tempCallId)) {
          idx = toolIndexById.get(ev.tempCallId);
          toolIndexById.delete(ev.tempCallId);
          toolIndexById.set(ev.callId, idx);
        }
        if (idx != null && blocks[idx]) {
          if (!blocks[idx].done) openToolCount = Math.max(0, openToolCount - 1);
          if (ev.callId) blocks[idx].callId = ev.callId;
          if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
            blocks[idx].args = ev.args;
          }
          blocks[idx].output = String(ev.output || blocks[idx].output || '').slice(-16000);
          blocks[idx].isError = !!ev.isError;
          if (ev.diff) blocks[idx].diff = ev.diff;
          if (ev.diffStats) blocks[idx].diffStats = ev.diffStats;
          blocks[idx].phase = 'done';
          blocks[idx].finishedAt = evNow;
          blocks[idx].done = true;
          delete blocks[idx].rawArgs;
          delete blocks[idx].argsTruncated;
        } else {
          openToolCount = Math.max(0, openToolCount - 1);
          blocks.push({
            kind: 'tool',
            callId: ev.callId || makeId('tc'),
            name: ev.name || 'tool',
            args: (ev.args && typeof ev.args === 'object') ? ev.args : {},
            summary: '',
            phase: 'done',
            finishedAt: evNow,
            output: String(ev.output || '').slice(-16000),
            isError: !!ev.isError,
            diff: ev.diff || null,
            ...(ev.diffStats ? { diffStats: ev.diffStats } : {}),
            done: true,
          });
        }
        flushStructural();
        let nextFg = null;
        let nextBg = null;
        for (let i = blocks.length - 1; i >= 0; i--) {
          const b = blocks[i];
          if (!b || b.kind !== 'tool' || b.done) continue;
          if (b.phase === 'background') { if (!nextBg) nextBg = b; }
          else { nextFg = b; break; }
        }
        this._notifyRunState({
          runId,
          conversationId: conv.id,
          status: 'running',
          statusText: nextFg && nextFg.name
            ? 'running ' + nextFg.name
            : nextBg && nextBg.name
              ? 'running ' + nextBg.name + ' (background)'
              : 'working',
        });
        return;
      }
      if (ev.kind === 'subagent_event') {
        const subId = String(ev.subagentId || ev.parentCallId || makeId('sub'));
        let hostBlock = null;
        if (ev.parentCallId && toolIndexById.has(ev.parentCallId)) {
          hostBlock = blocks[toolIndexById.get(ev.parentCallId)];
        }
        if (!hostBlock) {
          hostBlock = blocks.find(b => b.kind === 'tool' && Array.isArray(b.subagents) && b.subagents.some(s => s.id === subId));
          if (!hostBlock) {
            hostBlock = {
              kind: 'tool',
              callId: ev.parentCallId || subId,
              name: 'subagent',
              args: {},
              summary: ev.title || ev.role || 'Subagent',
              output: '',
              isError: ev.status === 'failed',
              diff: null,
              done: ev.status === 'completed' || ev.status === 'failed',
              subagents: [],
            };
            toolIndexById.set(hostBlock.callId, blocks.length);
            blocks.push(hostBlock);
          }
        }
        if (!Array.isArray(hostBlock.subagents)) hostBlock.subagents = [];
        let sub = hostBlock.subagents.find(s => s.id === subId);
        if (!sub) {
          sub = {
            id: subId,
            title: ev.title || ev.role || 'Subagent',
            role: ev.role || '',
            model: ev.model || '',
            status: ev.status || 'running',
            thinking: '',
            text: '',
            steps: [],
            stepCount: Number.isFinite(ev.stepCount) ? ev.stepCount : 0,
            summary: '',
            sessionId: ev.sessionId || null,
          };
          hostBlock.subagents.push(sub);
        }
        if (ev.title) sub.title = ev.title;
        if (ev.role) sub.role = ev.role;
        if (ev.model) sub.model = ev.model;
        if (ev.status) sub.status = ev.status;
        if (ev.sessionId) sub.sessionId = ev.sessionId;
        if (Number.isFinite(ev.stepCount)) sub.stepCount = Math.max(Number(sub.stepCount || 0), ev.stepCount);
        if (ev.thinkingDelta) sub.thinking = (sub.thinking + ev.thinkingDelta).slice(-6000);
        if (ev.textDelta) sub.text = (sub.text + ev.textDelta).slice(-8000);
        if (ev.toolSummary && (!sub.steps.length || sub.steps[sub.steps.length - 1] !== ev.toolSummary)) {
          sub.steps.push(String(ev.toolSummary).slice(0, 180));
          if (sub.steps.length > 24) sub.steps = sub.steps.slice(-24);
        }
        if (ev.summary) sub.summary = String(ev.summary).slice(0, 2000);
        scheduleFlush();
        return;
      }
      if (ev.kind === 'approval_request') {
        flush('node_updated');
        this.notebook.updateNode(node.id, { status: 'waiting_approval' }, { eventType: 'node_status' });
        this.notebook.createApproval({
          conversationId: conv.id,
          nodeId: node.id,
          runId,
          agentId: target.agentId,
          nativeRequestId: ev.nativeRequestId,
          kind: ev.approvalKind || 'permission',
          subject: ev.subject || 'Approval requested',
          detail: ev.detail || {},
          choices: ev.choices || [],
        });
        this._notifyRunState({
          runId,
          conversationId: conv.id,
          status: 'waiting_approval',
          statusText: 'waiting for your OK',
          subject: ev.subject || 'Approval requested',
        });
        this._notifySynced(conv.id);
        return;
      }
      if (ev.kind === 'compaction') {
        sawCompaction = true;
        blocks.push({
          kind: 'compaction',
          summary: String(ev.summary || 'Compacted earlier conversation history.'),
          beforeTokens: Number(ev.beforeTokens || 0),
          afterTokens: Number(ev.afterTokens || 0),
          ...(ev.stepIdx != null ? { stepIdx: Number(ev.stepIdx) } : {}),
          ...(ev.preservedUserCount ? { preservedUserCount: Number(ev.preservedUserCount) } : {}),
          ...(ev.tasksCount ? { tasksCount: Number(ev.tasksCount) } : {}),
          ...(ev.fileDiffsCount ? { fileDiffsCount: Number(ev.fileDiffsCount) } : {}),
          source: ev.source || `${target.agentId}-compact`,
        });
        flushStructural();
        return;
      }
      if (ev.kind === 'rate_limit' && typeof this.onPlanEvent === 'function') {
        try {
          this.onPlanEvent({
            conversationId: conv.id,
            nodeId: node.id,
            agentId: target.agentId,
            accountId,
            modelId: node.modelId,
            ...(ev.claudeEvent ? { claudeEvent: ev.claudeEvent } : {}),
            ...(ev.codexLimits ? { codexLimits: ev.codexLimits } : {}),
          });
        } catch {}
        return;
      }
      if (ev.kind === 'usage' && ev.usage) {
        const norm = normalizeUsage(ev.usage, {
          agentId: target.agentId,
          modelId: node.modelId || '',
          prevContextTokens,
        });
        latestUsage = norm ? { ...norm, ...(sawCompaction ? { compacted: true } : {}) } : ev.usage;
        // Backfill afterTokens on the latest compaction block once the post-compaction call reports usage.
        if (sawCompaction && latestUsage && latestUsage.contextTokens > 0) {
          for (let bi = blocks.length - 1; bi >= 0; bi--) {
            if (blocks[bi] && blocks[bi].kind === 'compaction' && !blocks[bi].afterTokens) {
              blocks[bi].afterTokens = latestUsage.contextTokens;
              break;
            }
          }
        }
        scheduleFlush();
      }
    };

    let executionLease = null;
    let runEnvLease = null;
    const releaseExecution = () => {
      if (executionLease && !executionLease.released) {
        executionLease.released = true;
        if (typeof this.releaseExecutionTarget === 'function') {
          try { this.releaseExecutionTarget({ conv, runId, lease: executionLease }); } catch {}
        }
      }
      if (runEnvLease && !runEnvLease.released) {
        runEnvLease.released = true;
        if (typeof this.releaseRunEnv === 'function') {
          try { this.releaseRunEnv({ conv, runId, lease: runEnvLease }); } catch {}
        }
      }
    };

    const onDone = outcome => {
      clearStallTimer();
      if (runFinished) return; // the first final report of a run wins
      runFinished = true;
      releaseExecution();
      stopStreamTimers();
      this.notebook.unregisterLiveNode(node.id);
      this._untrackRun(runState);
      if (typeof this.notebook.clearLiveActivity === 'function') this.notebook.clearLiveActivity(node.id);
      this.notebook.cancelPendingApprovalsForRun(runId);

      if (outcome && outcome.nativeSessionId) nativeSessionId = outcome.nativeSessionId;
      if (outcome && outcome.nativeSessionPath) nativeSessionPath = outcome.nativeSessionPath;
      if (outcome && outcome.nativeTurnId) nativeTurnId = outcome.nativeTurnId;
      if (outcome && Number.isInteger(outcome.nativeLineCount)) nativeLineCount = outcome.nativeLineCount;
      if (outcome && outcome.nativeEntryId) nativeEntryId = outcome.nativeEntryId;
      if (outcome && (outcome.checkpoint || outcome.checkpoints)) turnCheckpoint = outcome.checkpoint || outcome.checkpoints;
      if (outcome && Array.isArray(outcome.altPaths)) {
        for (const p of outcome.altPaths) if (p && !nativeAltPaths.includes(p)) nativeAltPaths.push(p);
      }
      if (outcome && outcome.usage) {
        const norm = normalizeUsage(outcome.usage, {
          agentId: target.agentId,
          modelId: node.modelId || '',
          prevContextTokens,
        });
        latestUsage = norm ? { ...norm, ...(sawCompaction ? { compacted: true } : {}) } : outcome.usage;
      }

      const rawFinalStatus = (outcome && outcome.status) || (runState.aborted ? 'cancelled' : 'completed');
      const isShutdownAbort = runState.abortReason === 'shutdown' && rawFinalStatus !== 'completed';
      const isStallAbort = runState.abortReason === 'stall' && rawFinalStatus !== 'completed';
      const isGatewayAbort = (runState.abortReason === 'budget' || runState.abortReason === 'circuit-breaker') && rawFinalStatus !== 'completed';
      const finalStatus = isShutdownAbort ? 'incomplete' : ((isStallAbort || isGatewayAbort) ? 'failed' : rawFinalStatus);
      const finalErrorText = isShutdownAbort
        ? 'Server restarted while this reply was in progress.'
        : isStallAbort
          ? 'Model stream stalled with no activity; run was stopped automatically.'
          : isGatewayAbort
            ? (runState.abortMessage || 'Stopped by Company AI Gateway budget/circuit breaker.')
            : (outcome && outcome.errorText ? providerErrorText(outcome.errorText) : null);
      const finalCleanText = (fullText || (outcome && outcome.text) || '').replace(/\n+$/, '');
      if (latestUsage || textChars > 0) {
        const timing = buildTimingMeta(Date.now(), latestUsage);
        latestUsage = { ...(latestUsage || {}), timing, ...(timing.tokPerSec != null ? { tokPerSec: timing.tokPerSec } : {}) };
      }
      if (typeof this.onRunTextDelta === 'function' && finalCleanText) {
        try {
          this.onRunTextDelta({
            runId,
            conversationId: conv.id,
            nodeId: node.id,
            delta: '',
            fullText: finalCleanText,
            done: true,
          });
        } catch {}
      }
      if (!blocks.some(b => b.kind === 'text') && finalCleanText) {
        blocks.push({ kind: 'text', text: finalCleanText });
      }
      for (const b of blocks) {
        if (b && b.kind === 'tool') {
          if (b.rawArgs !== undefined) delete b.rawArgs;
          if (b.argsTruncated !== undefined) delete b.argsTruncated;
        }
        if (b && Array.isArray(b.subagents)) {
          for (const s of b.subagents) {
            if (s && s.status === 'running') {
              s.status = finalStatus === 'completed' ? 'completed' : 'failed';
            }
          }
        }
      }

      this.notebook.updateNode(node.id, {
        status: finalStatus,
        text: finalCleanText,
        blocks,
        usage: latestUsage,
        nativeBookmark: buildBookmark(),
        ...(finalErrorText ? { errorText: finalErrorText } : {}),
      }, { eventType: 'node_status' });

      if ((finalStatus === 'completed' || finalStatus === 'cancelled' || finalStatus === 'incomplete') && nativeSessionId) {
        persistBindingNow();
        if (nativeSessionPath && activeHands && typeof activeHands.call === 'function') {
          const syncPath = nativeSessionPath;
          activeHands.call('statExternalSession', [syncPath], 3000)
            .then(st => {
              if (st && st.exists && st.mtimeMs) {
                this.notebook.markNativePathSynced(conv.id, syncPath, st.mtimeMs);
              }
            })
            .catch(() => {});
        }
      } else if (finalStatus === 'failed' && nativeSessionId) {
        // Keep the binding row stamped `failed: true` rather than deleting it:
        // (1) `getNativeBinding(..., { onlyIfTip: true })` will never resume a
        //     failed/poisoned native session when continuing from this node;
        // (2) earlier nodes on the same `native_session_id` still see that the
        //     native session advanced on disk so retrying them starts clean;
        // (3) external session sync & Trace Studio still recognize ownership.
        persistBindingNow({
          failed: true,
          ...(finalErrorText ? { errorText: String(finalErrorText).slice(0, 240) } : {}),
        });
      }

      if (finalStatus === 'completed' && latestUsage && typeof this.onUsage === 'function') {
        try {
          this.onUsage({
            conversationId: conv.id,
            nodeId: node.id,
            agentId: target.agentId,
            accountId,
            modelId: node.modelId,
            usage: latestUsage,
          });
        } catch {}
      }
      if (finalStatus === 'failed' && outcome && outcome.errorText && typeof this.onPlanEvent === 'function') {
        try {
          this.onPlanEvent({
            conversationId: conv.id,
            nodeId: node.id,
            agentId: target.agentId,
            accountId,
            modelId: node.modelId,
            error: providerErrorText(outcome.errorText),
          });
        } catch {}
      }

      this._notifySynced(conv.id);
      this._notifyRunState({
        runId,
        conversationId: conv.id,
        nodeId: node.id,
        authorUser: authorUser || null,
        status: finalStatus,
        errorText: finalErrorText || undefined,
        lastAssistantText: finalCleanText,
        final: true,
      });

      if (finalStatus === 'cancelled' || finalStatus === 'incomplete' || finalStatus === 'failed') {
        this.notebook.holdQueue(conv.id);
      } else {
        this._maybeDrainQueue(conv.id);
      }
    };

    const onError = err => {
      clearStallTimer();
      if (runFinished) return; // the first final report of a run wins
      runFinished = true;
      releaseExecution();
      stopStreamTimers();
      this.notebook.unregisterLiveNode(node.id);
      this._untrackRun(runState);
      if (typeof this.notebook.clearLiveActivity === 'function') this.notebook.clearLiveActivity(node.id);
      this.notebook.cancelPendingApprovalsForRun(runId);

      const isShutdownAbort = runState.abortReason === 'shutdown';
      const isStallAbort = runState.abortReason === 'stall';
      const isGatewayAbort = runState.abortReason === 'budget' || runState.abortReason === 'circuit-breaker';
      const errStatus = isShutdownAbort ? 'incomplete' : ((isStallAbort || isGatewayAbort) ? 'failed' : (runState.aborted ? 'cancelled' : 'failed'));
      const errMsg = isShutdownAbort
        ? 'Server restarted while this reply was in progress.'
        : isStallAbort
          ? 'Model stream stalled with no activity; run was stopped automatically.'
          : isGatewayAbort
            ? (runState.abortMessage || 'Stopped by Company AI Gateway budget/circuit breaker.')
            : (runState.aborted ? 'Stopped by you.' : providerErrorText((err && err.message) || err || 'Run failed'));
      for (const b of blocks) {
        if (b && b.kind === 'tool') {
          if (b.rawArgs !== undefined) delete b.rawArgs;
          if (b.argsTruncated !== undefined) delete b.argsTruncated;
        }
        if (b && Array.isArray(b.subagents)) {
          for (const s of b.subagents) {
            if (s && s.status === 'running') s.status = 'failed';
          }
        }
      }
      this.notebook.updateNode(node.id, {
        status: errStatus,
        text: fullText.replace(/\n+$/, ''),
        blocks,
        ...(latestUsage ? { usage: latestUsage } : {}),
        nativeBookmark: buildBookmark(),
        errorText: errMsg,
      }, { eventType: 'node_status' });

      if (errStatus === 'failed' && nativeSessionId) {
        persistBindingNow({
          failed: true,
          ...(errMsg ? { errorText: String(errMsg).slice(0, 240) } : {}),
        });
      }

      if (!runState.aborted && errMsg && typeof this.onPlanEvent === 'function') {
        try {
          this.onPlanEvent({
            conversationId: conv.id,
            nodeId: node.id,
            agentId: target.agentId,
            accountId,
            modelId: node.modelId,
            error: errMsg,
          });
        } catch {}
      }

      this._notifySynced(conv.id);
      this._notifyRunState({
        runId,
        conversationId: conv.id,
        nodeId: node.id,
        authorUser: authorUser || null,
        status: errStatus,
        errorText: errMsg,
        final: true,
      });

      // Hold queued follow-ups on failure so we never blindly fire after an error.
      this.notebook.holdQueue(conv.id);
    };

    try {
      let resolvedTarget = effectiveTarget;
      let extraEnv = null;
      let effectiveCwd = isRemoteRun
        ? ((resolvedTarget.cwd || conv.cwd || '').trim())
        : (conv.cwd
          || (typeof this.resolveDefaultCwd === 'function' ? this.resolveDefaultCwd(conv) : '')
          || '');
      if (!isRemoteRun && typeof this.prepareExecutionTarget === 'function' && resolvedTarget.kind === 'project-env') {
        const prepared = await this.prepareExecutionTarget({ conv, runId, executionTarget: resolvedTarget });
        if (prepared) {
          if (prepared.cwd) effectiveCwd = prepared.cwd;
          if (prepared.executionTarget) resolvedTarget = normalizeExecutionTarget(prepared.executionTarget, { strict: false });
          if (prepared.extraEnv && typeof prepared.extraEnv === 'object') extraEnv = prepared.extraEnv;
          if (prepared.lease) executionLease = prepared.lease;
        }
      }
      if (typeof this.prepareRunEnv === 'function') {
        const prepEnv = await this.prepareRunEnv({
          conv,
          runId,
          target,
          executionTarget: resolvedTarget,
          isRemoteRun,
        });
        if (prepEnv) {
          if (prepEnv.extraEnv && typeof prepEnv.extraEnv === 'object' && Object.keys(prepEnv.extraEnv).length) {
            extraEnv = { ...(extraEnv || {}), ...prepEnv.extraEnv };
          }
          if (prepEnv.lease) runEnvLease = prepEnv.lease;
        }
      }
      const piSessionDir = !isRemoteRun && target.agentId === 'pi' && typeof this.resolvePiSessionDir === 'function'
        ? this.resolvePiSessionDir(effectiveCwd)
        : null;
      const modelDescriptor = this._modelDescriptorFor(target.agentId, accountId, node.modelId, resolvedTarget);
      await activeHands.startRun({
        runId,
        chatteringKey: 'v2:' + conv.id,
        conversationId: conv.id,
        nodeId: node.id,
        ...(!isRemoteRun && this.chatteringPort ? { chatteringPort: this.chatteringPort } : {}),
        ...(!isRemoteRun && this.chatteringToken ? { chatteringToken: this.chatteringToken } : {}),
        agentId: target.agentId,
        accountId,
        modelId: node.modelId,
        ...(modelDescriptor ? { modelDescriptor } : {}),
        effort: node.effort,
        accessMode,
        ...(autoApproveReadTools ? { autoApproveReadTools: true } : {}),
        ...(cgRunId ? { cgRunId } : {}),
        ...(cgNodeId ? { cgNodeId } : {}),
        cwd: effectiveCwd,
        executionTarget: resolvedTarget,
        ...(extraEnv ? { extraEnv } : {}),
        promptText,
        ...(rawUserText != null ? { rawUserText } : {}),
        ...(Array.isArray(userParts) && userParts.length ? { userParts } : {}),
        images,
        nativeSessionId,
        nativeSessionPath,
        forkFrom,
        piSessionDir,
        handoffTurns,
        authorUser,
        modeStep,
      }, { onEvent, onDone, onError });
    } catch (e) {
      onError(e);
    }
  }

  _maybeDrainQueue(conversationId) {
    if (this.isConversationBusy(conversationId)) return;
    const next = this.notebook.popNextQueued(conversationId);
    if (!next) return;
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) return;
    const env = { ...next.envelope, parentId: conv.headNodeId };
    this._dispatchEnvelope(conv, env).catch(() => {});
  }

  async respondApproval(approvalId, choiceId, extra = {}) {
    const approval = this.notebook.getApproval(approvalId);
    if (!approval) throw Object.assign(new Error('Approval request not found.'), { status: 404 });
    if (approval.state !== 'pending') {
      throw Object.assign(new Error(`This approval is already ${approval.state}.`), { status: 409 });
    }
    const freeText = extra && typeof extra.freeText === 'string' && extra.freeText.trim()
      ? extra.freeText.trim()
      : null;
    const allowsCustom = approval.kind === 'question' || (approval.detail && approval.detail.allowFreeText);
    const choice = (choiceId === '__custom__' && allowsCustom && freeText)
      ? { id: '__custom__', label: freeText.slice(0, 240), effect: 'other', scope: 'once' }
      : (approval.choices || []).find(c => c.id === choiceId);
    if (!choice) throw Object.assign(new Error('Unknown approval choice.'), { status: 400 });

    // Atomically mark resolved BEFORE forwarding to Hands so fast run completion
    // cannot race and overwrite the user's answer with 'cancelled'.
    const resolved = this.notebook.resolveApproval(approvalId, {
      state: 'resolved',
      resolution: { choiceId, label: choice.label, effect: choice.effect, scope: choice.scope },
    });
    if (!resolved) {
      throw Object.assign(new Error('This approval is no longer pending.'), { status: 409 });
    }
    const node = this.notebook.getNode(approval.nodeId);
    if (node && node.status === 'waiting_approval') {
      this.notebook.updateNode(node.id, { status: 'running' }, { eventType: 'node_status' });
    }
    this._notifyRunState({
      runId: approval.runId,
      conversationId: approval.conversationId,
      status: 'running',
      statusText: 'working',
    });

    const activeRun = this.activeRuns.get(approval.runId);
    const targetHands = (activeRun && activeRun.hands) || this.hands;
    const res = await targetHands.respondApproval(approval.runId, approval.nativeRequestId, choiceId, extra);
    if (!res || !res.ok) {
      throw Object.assign(new Error('The agent run is no longer waiting for this approval.'), { status: 409 });
    }
    return resolved;
  }

  async abortRunById(runId, opts = null) {
    const r = this.activeRuns.get(runId);
    if (!r) return false;
    r.aborted = true;
    if (opts && typeof opts === 'object') {
      if (opts.reason) r.abortReason = String(opts.reason);
      if (opts.message) r.abortMessage = String(opts.message);
    }
    await (r.hands || this.hands).abortRun(runId);
    this.notebook.holdQueue(r.conversationId);
    return true;
  }

  async stopConversation(conversationId, nodeId = null, { reason = 'user' } = {}) {
    const set = this.activeByConv.get(conversationId);
    if (!set || !set.size) return { stopped: 0 };
    let stopped = 0;
    for (const runId of [...set]) {
      const r = this.activeRuns.get(runId);
      if (!r) continue;
      if (nodeId && r.nodeId !== nodeId) continue;
      r.aborted = true;
      r.abortReason = reason || 'user';
      stopped++;
      await (r.hands || this.hands).abortRun(runId);
    }
    if (stopped > 0) this.notebook.holdQueue(conversationId);
    return { stopped };
  }

  selectHead(conversationId, nodeId) {
    const node = this.notebook.getNode(nodeId);
    if (!node || node.conversationId !== conversationId) {
      throw Object.assign(new Error('Node not found in this conversation.'), { status: 404 });
    }
    const updated = this.notebook.updateConversation(conversationId, { headNodeId: nodeId });
    this._notifySynced(conversationId);
    return updated;
  }

  // Synthesize a single merged answer from sibling multi-model replies to `userNodeId`.
  async mergeAnswers(conversationId, userNodeId, { target, accessMode = 'look', executionTarget = undefined, identity = null } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const execTarget = this._resolveExecutionTarget(conv, executionTarget);
    const activeHands = this._handsFor(execTarget, { conv, identity });
    const all = this.notebook.getConversationNodes(conversationId);
    const userNode = all.find(n => n.id === userNodeId && n.kind === 'user');
    if (!userNode) throw Object.assign(new Error('User turn not found.'), { status: 404 });

    const siblings = all.filter(n => n.parentId === userNodeId && n.kind === 'assistant' && n.text.trim());
    if (siblings.length < 2) {
      throw Object.assign(new Error('Need at least two completed answers to merge.'), { status: 400 });
    }

    const bundle = siblings.map((s, idx) =>
      `### Answer ${idx + 1}: ${s.modelLabel || s.agentId}\n${s.text.trim()}`
    ).join('\n\n---\n\n');

    const mergePromptBody = `The user asked:\n${userNode.text}\n\nMultiple AI models answered side by side:\n\n${bundle}\n\nSynthesize one clear, accurate, best-of-all combined answer. Highlight any real disagreement briefly instead of glossing over it.`;

    const chosen = target || {
      agentId: siblings[0].agentId,
      accountId: siblings[0].accountId || 'default',
      modelId: siblings[0].modelId,
      modelLabel: siblings[0].modelLabel,
      effort: 'deep',
    };
    const accountId = chosen.accountId || 'default';
    if (!this._catalogFor(execTarget)) await this.discover({ cwd: execTarget.cwd || conv.cwd, executionTarget: execTarget, identity }).catch(() => {});
    const conn = this._connectionFor(chosen.agentId, accountId, execTarget);
    const agentLabel = (conn && conn.accountLabel) || chosen.agentId;
    const canNativeContinue = !conn || !conn.capabilities || !conn.capabilities.nativeContinue
      ? true
      : conn.capabilities.nativeContinue.state === 'supported';

    const mergeImages = extractStoredImages(userNode.parts);
    const mergeParts = this._fitPartsForTarget(
      (userNode.parts || []).filter(p => p.kind !== 'image'),
      chosen,
      conn,
      { promptText: mergePromptBody },
    );
    const promptText = renderUserPartsIntoPrompt(mergePromptBody, mergeParts);

    // Carry prior conversation history into the merge session so BOTH the merge
    // itself and any subsequent warm continuation on `mergeNode`'s native binding
    // retain full conversation memory instead of becoming an amnesiac session.
    const pathBeforeUser = userNode.parentId ? this.notebook.getPathToNode(conv.id, userNode.parentId) : [];
    let handoffTurns = null;
    let handoffReceipt = null;
    if (pathBeforeUser.length > 0) {
      const targetWin = this._resolveTargetContextWindow(chosen, conn);
      let budgetChars = handoffBudgetForContextWindow(targetWin);
      let projectMemoryBudgetChars = memoryBudgetForContextWindow(targetWin);
      const maxPromptBytes = this._maxPromptBytesForTarget(chosen, conn);
      if (maxPromptBytes != null) {
        const availForHistory = Math.max(8000, Math.floor((maxPromptBytes - utf8ByteLength(promptText) - 2048) * 0.92));
        budgetChars = Math.min(budgetChars, availForHistory);
        projectMemoryBudgetChars = Math.min(
          projectMemoryBudgetChars,
          Math.max(MIN_MEMORY_BUDGET_CHARS, Math.floor(budgetChars * 0.72)),
        );
      }
      const h = buildHandoffContext(pathBeforeUser, {
        targetAgentName: agentLabel,
        budgetChars,
        projectMemoryBudgetChars,
        targetSupportsImages: !!(conn && conn.capabilities && conn.capabilities.images && conn.capabilities.images.state === 'supported'),
      });
      handoffTurns = h.turns;
      handoffReceipt = h.receipt;
    }

    const mergeNode = this.notebook.createNode({
      conversationId: conv.id,
      parentId: userNodeId,
      kind: 'merge',
      status: 'running',
      author: chosen.agentId,
      agentId: chosen.agentId,
      accountId,
      modelId: chosen.modelId,
      modelLabel: `Merged by ${chosen.modelLabel || chosen.agentId}`,
      effort: chosen.effort || 'deep',
      accessMode,
      text: '',
      blocks: [],
      handoffReceipt,
      setHead: true,
    });

    await this._launchRun({
      conv,
      node: mergeNode,
      target: chosen,
      accountId,
      promptText,
      rawUserText: mergePromptBody,
      userParts: mergeParts,
      images: mergeImages,
      accessMode,
      binding: null,
      canNativeContinue,
      handoffTurns,
      executionTarget: execTarget,
      runHands: activeHands,
    });

    return { mergeNode };
  }

  resumeQueue(conversationId) {
    this.notebook.resumeQueue(conversationId);
    this._maybeDrainQueue(conversationId);
    return { queue: this.notebook.listQueue(conversationId) };
  }

  // Regenerate a sibling answer for an existing user node (creates a side-by-side sibling).
  async regenerateAnswer(conversationId, userNodeId, { target = null, accessMode = null, executionTarget = undefined, identity = null } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const execTarget = this._resolveExecutionTarget(conv, executionTarget);
    const activeHands = this._handsFor(execTarget, { conv, identity });
    const bindingScope = this._bindingScopeFor(execTarget, activeHands);
    const userNode = this.notebook.getNode(userNodeId);
    if (!userNode || userNode.conversationId !== conversationId || userNode.kind !== 'user') {
      throw Object.assign(new Error('User turn not found.'), { status: 404 });
    }
    const existingSiblings = this.notebook.getConversationNodes(conversationId)
      .filter(n => n.parentId === userNodeId && n.kind === 'assistant');
    const prev = existingSiblings[existingSiblings.length - 1] || null;
    const chosen = target || (prev ? {
      agentId: prev.agentId || 'agy',
      accountId: prev.accountId || 'default',
      modelId: prev.modelId || null,
      modelLabel: prev.modelLabel || prev.modelId || prev.agentId || 'AI',
      effort: prev.effort || 'normal',
    } : { agentId: 'agy', accountId: 'default', modelId: null, modelLabel: 'AI', effort: 'normal' });

    const effectiveAccess = ACCESS_IDS.has(accessMode)
      ? accessMode
      : (prev && ACCESS_IDS.has(prev.accessMode) ? prev.accessMode : (userNode.accessMode || 'full'));

    if (!this._catalogFor(execTarget)) await this.discover({ cwd: execTarget.cwd || conv.cwd, executionTarget: execTarget, identity }).catch(() => {});
    const accountId = chosen.accountId || 'default';
    const conn = this._connectionFor(chosen.agentId, accountId, execTarget);
    const agentLabel = (conn && conn.accountLabel) || chosen.agentId;

    const pathBeforeUser = userNode.parentId ? this.notebook.getPathToNode(conv.id, userNode.parentId) : [];
    const wasTip = Boolean(
      userNode.parentId &&
      this.notebook.getNativeBinding(conv.id, chosen.agentId, accountId, userNode.parentId, {
        osAccount: bindingScope,
        onlyIfTip: true,
      })
    );
    const modePrefix = '';
    let modeStep = null;
    if (conv.modeKey && typeof this.resolveMode === 'function') {
      const modeObj = this.resolveMode(conv.modeKey);
      if (modeObj && modeObj.instructions) {
        modeStep = {
          id: `${modeObj.key}:${crypto.createHash('sha256').update(String(modeObj.instructions)).digest('hex').slice(0, 12)}`,
          key: modeObj.key,
          label: modeObj.label || modeObj.key,
          text: `# Current prompt mode: ${modeObj.label || modeObj.key}\n${String(modeObj.instructions).trim()}`,
          changed: pathBeforeUser.length === 0,
        };
      }
    }
    const regenImages = extractStoredImages(userNode.parts);
    const regenParts = this._fitPartsForTarget(
      (userNode.parts || []).filter(p => p.kind !== 'image'),
      chosen,
      conn,
      { promptText: userNode.text, modePrefix },
    );
    const basePromptText = modePrefix + renderUserPartsIntoPrompt(userNode.text, regenParts);
    const {
      canNativeContinue,
      binding,
      forkFrom,
      handoffTurns,
      handoffReceipt: baseHandoffReceipt,
    } = this._resolveTurnContinuity({
      conv,
      parentId: userNode.parentId,
      pathBeforeUser,
      target: chosen,
      accountId,
      conn,
      agentLabel,
      bindingScope,
      wasTip,
      currentPromptBytes: utf8ByteLength(basePromptText),
    });
    const {
      effectiveParts: effectiveRegenParts,
      effectivePromptText: promptText,
      effectiveReceipt: handoffReceipt,
    } = this._applyPendingCompactionCarryOver({
      pathBeforeUser,
      target: chosen,
      accountId,
      conn,
      targetParts: regenParts,
      promptText: basePromptText,
      binding,
      forkFrom,
      handoffReceipt: baseHandoffReceipt,
    });

    const assistantNode = this.notebook.createNode({
      conversationId: conv.id,
      parentId: userNode.id,
      kind: 'assistant',
      status: 'running',
      author: chosen.agentId,
      agentId: chosen.agentId,
      accountId,
      modelId: chosen.modelId || (conn && conn.defaultModelId) || null,
      modelLabel: chosen.modelLabel || chosen.modelId || agentLabel,
      effort: chosen.effort || 'normal',
      accessMode: effectiveAccess,
      text: '',
      blocks: [],
      handoffReceipt,
      setHead: true,
    });

    await this._launchRun({
      conv,
      node: assistantNode,
      target: chosen,
      accountId,
      promptText,
      rawUserText: userNode.text,
      userParts: effectiveRegenParts,
      images: regenImages,
      accessMode: effectiveAccess,
      binding,
      forkFrom,
      canNativeContinue,
      handoffTurns,
      modeStep,
      executionTarget: execTarget,
      runHands: activeHands,
    });

    return { assistantNode };
  }

  // "Ask again": aborts a stuck run (0 output) or retries a failed reply on the same user turn.
  async askAgain(conversationId, nodeId, { identity = null } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const stuck = this.notebook.getNode(nodeId);
    if (!stuck || stuck.conversationId !== conversationId || !stuck.parentId) {
      throw Object.assign(new Error('Running reply not found.'), { status: 404 });
    }
    if (stuck.status === 'running' || stuck.status === 'waiting_approval') {
      await this.stopConversation(conversationId, nodeId);
      this.notebook.updateNode(nodeId, {
        status: 'cancelled',
        errorText: 'Timed out waiting for first word — asked again.',
      }, { eventType: 'node_status' });
    }
    return this.regenerateAnswer(conversationId, stuck.parentId, {
      target: {
        agentId: stuck.agentId || 'agy',
        accountId: stuck.accountId || 'default',
        modelId: stuck.modelId || null,
        modelLabel: stuck.modelLabel || stuck.modelId || stuck.agentId || 'AI',
        effort: stuck.effort || 'normal',
      },
      accessMode: stuck.accessMode || 'full',
      identity,
    });
  }

  // Compact the active branch into a single crisp summary checkpoint node.
  async compactConversation(conversationId, { target = null, instructions = '', executionTarget = undefined, identity = null } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const execTarget = this._resolveExecutionTarget(conv, executionTarget);
    const activeHands = this._handsFor(execTarget, { conv, identity });
    if (!conv.headNodeId) throw Object.assign(new Error('Nothing to compact yet.'), { status: 400 });
    const pathNodes = this.notebook.getPathToNode(conversationId, conv.headNodeId);
    if (pathNodes.length < 2) throw Object.assign(new Error('Conversation is already short.'), { status: 400 });

    const lastAssistant = [...pathNodes].reverse().find(n => n.kind === 'assistant' || n.kind === 'merge');
    const chosen = target || (lastAssistant ? {
      agentId: lastAssistant.agentId || 'agy',
      accountId: lastAssistant.accountId || 'default',
      modelId: lastAssistant.modelId || null,
      modelLabel: lastAssistant.modelLabel || lastAssistant.modelId || lastAssistant.agentId || 'AI',
      effort: 'normal',
    } : { agentId: 'agy', accountId: 'default', modelId: null, modelLabel: 'AI', effort: 'normal' });

    const chosenConn = this._connectionFor(chosen.agentId, chosen.accountId || 'default', execTarget);
    const chosenWin = this._resolveTargetContextWindow(chosen, chosenConn);
    const chosenMaxBytes = this._maxPromptBytesForTarget(chosen, chosenConn);
    const compactBudget = chosenMaxBytes != null
      ? Math.min(handoffBudgetForContextWindow(chosenWin), Math.max(12000, Math.floor((chosenMaxBytes - 2048) * 0.92)))
      : handoffBudgetForContextWindow(chosenWin);
    const h = buildHandoffContext(pathNodes, {
      targetAgentName: chosen.modelLabel || chosen.agentId,
      budgetChars: compactBudget,
      projectMemoryBudgetChars: Math.min(memoryBudgetForContextWindow(chosenWin), Math.floor(compactBudget * 0.5)),
    });
    const transcript = h.turns.map(t => `${t.role === 'user' ? 'USER' : 'ASSISTANT'}:\n${t.text}`).join('\n\n---\n\n');
    const extra = instructions && String(instructions).trim() ? `\nExtra focus requested by user: ${String(instructions).trim()}\n` : '';
    const promptText = `Summarize this conversation so another AI can seamlessly pick up right where it left off. Keep: key goals, decisions made, files modified or inspected (exact paths), commands/tests run and their results, and open next steps. Be concise, accurate, and structured.${extra}\n\n${transcript}`;

    const compactNode = this.notebook.createNode({
      conversationId: conv.id,
      parentId: conv.headNodeId,
      kind: 'compact',
      status: 'running',
      author: chosen.agentId,
      agentId: chosen.agentId,
      accountId: chosen.accountId || 'default',
      modelId: chosen.modelId,
      modelLabel: `Compacted by ${chosen.modelLabel || chosen.agentId}`,
      effort: chosen.effort || 'normal',
      accessMode: 'look',
      text: '',
      blocks: [],
      setHead: true,
    });

    await this._launchRun({
      conv,
      node: compactNode,
      target: chosen,
      accountId: chosen.accountId || 'default',
      promptText,
      images: [],
      accessMode: 'look',
      binding: null,
      handoffTurns: null,
      executionTarget: execTarget,
      runHands: activeHands,
    });

    return { compactNode };
  }
}

module.exports = { AgentCoordinator };
