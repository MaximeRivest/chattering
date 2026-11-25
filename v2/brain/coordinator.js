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
const { ACCESS_IDS, normalizeTextForDisplay } = require('../protocol/schema.js');
const { buildHandoffContext, renderUserPartsIntoPrompt } = require('../protocol/handoff.js');
const { makeId } = require('./notebook.js');

const FLUSH_INTERVAL_MS = 35;

function digestEnvelope(env) {
  return crypto.createHash('sha256').update(JSON.stringify(env)).digest('hex');
}

function autoTitleFromText(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return 'New conversation';
  return s.length > 68 ? s.slice(0, 67) + '…' : s;
}

class AgentCoordinator {
  constructor({
    notebook,
    hands,
    osAccount = '',
    resolveMode = null,
    resolvePiSessionDir = null,
    resolveDefaultCwd = null,
    onUsage = null,
    onConversationSynced = null,
    onRunStateChange = null,
  }) {
    this.notebook = notebook;
    this.hands = hands;
    this.osAccount = String(osAccount || '');
    this.resolveMode = resolveMode;
    this.resolvePiSessionDir = resolvePiSessionDir;
    this.resolveDefaultCwd = resolveDefaultCwd;
    this.onUsage = onUsage;
    this.onConversationSynced = onConversationSynced;
    this.onRunStateChange = onRunStateChange;
    this.activeRuns = new Map();       // runId -> runState
    this.activeByConv = new Map();     // conversationId -> Set<runId>
    this.catalogCache = null;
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

  async discover({ cwd = null, refresh = false } = {}) {
    const connections = await this.hands.call('discover', [{ cwd, refresh }], 30000);
    this.catalogCache = connections;
    return connections;
  }

  _connectionFor(agentId, accountId = 'default') {
    if (!Array.isArray(this.catalogCache)) return null;
    return this.catalogCache.find(c => c.agentId === agentId && (c.account || 'default') === (accountId || 'default')) || null;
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

    // Validate capabilities honestly BEFORE creating nodes!
    if (!this.catalogCache) await this.discover({ cwd: conv.cwd }).catch(() => {});
    for (const t of targets) {
      const conn = this._connectionFor(t.agentId, t.accountId);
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
    };
    const envelope = {
      ...callerEnvelope,
      parentId,
      authorUser: rawEnvelope.authorUser || null,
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
    // queue cleanly below the active turn!
    if (this.isConversationBusy(conversationId) && envelope.intent !== 'branch') {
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
    if (conv.title === 'New conversation' && envelope.text) {
      convPatch.title = autoTitleFromText(envelope.text);
    }
    const prevModeKey = conv.modeKey || '';
    const nextModeKey = envelope.modeKey !== undefined ? String(envelope.modeKey || '') : prevModeKey;
    if (nextModeKey !== prevModeKey) {
      convPatch.modeKey = nextModeKey;
    }
    if (Object.keys(convPatch).length) {
      this.notebook.updateConversation(conv.id, convPatch);
    }

    // Inject prompt mode instructions when starting a fresh session or switching mode.
    let modePrefix = '';
    let modeStep = null;
    if (nextModeKey && typeof this.resolveMode === 'function') {
      const modeObj = this.resolveMode(nextModeKey);
      if (modeObj && modeObj.instructions) {
        modeStep = {
          id: `${modeObj.key}:${crypto.createHash('sha256').update(String(modeObj.instructions)).digest('hex').slice(0, 12)}`,
          key: modeObj.key,
          label: modeObj.label || modeObj.key,
          text: `# Current prompt mode: ${modeObj.label || modeObj.key}\n${String(modeObj.instructions).trim()}`,
        };
        if (pathBeforeUser.length === 0 || nextModeKey !== prevModeKey) {
          const hdr = `<!-- chattering-mode ${JSON.stringify({ key: modeObj.key, label: modeObj.label || modeObj.key })} -->`;
          modePrefix = `${hdr}\n${modeStep.text}\n<!-- /chattering-mode -->\n\n`;
        }
      }
    }

    // Store images metadata in parts (never duplicating huge base64 strings twice).
    const storedParts = [...(envelope.parts || [])];
    for (let i = 0; i < (envelope.images || []).length; i++) {
      const img = envelope.images[i];
      if (!img) continue;
      storedParts.push({
        kind: 'image',
        label: img.label || `Image ${i + 1}`,
        mimeType: img.mimeType || 'image/png',
        preview: img.preview || (img.data ? `data:${img.mimeType || 'image/png'};base64,${img.data}` : null),
      });
    }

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
    this._notifySynced(conv.id);

    const promptText = modePrefix + renderUserPartsIntoPrompt(envelope.text, envelope.parts);
    const assistantNodes = [];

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
          osAccount: this.osAccount,
          onlyIfTip: true,
        });
        if (tipCheck) wasTipAtDispatch.add(key);
      }
    }

    for (let i = 0; i < envelope.targets.length; i++) {
      const target = envelope.targets[i];
      const accountId = target.accountId || 'default';
      const conn = this._connectionFor(target.agentId, accountId);
      const agentLabel = (conn && conn.accountLabel) || target.agentId;
      const {
        canNativeContinue,
        binding,
        forkFrom,
        handoffTurns,
        handoffReceipt,
      } = this._resolveTurnContinuity({
        conv,
        parentId,
        pathBeforeUser,
        target,
        accountId,
        conn,
        agentLabel,
        wasTip: wasTipAtDispatch.has(`${target.agentId}:${accountId}`),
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
        images: envelope.images || [],
        accessMode: envelope.accessMode,
        binding,
        forkFrom,
        canNativeContinue,
        handoffTurns,
        authorUser: envelope.authorUser || null,
        modeStep,
      });
    }

    return {
      queued: false,
      userNode,
      assistantNodes,
    };
  }

  _resolveTurnContinuity({ conv, parentId, pathBeforeUser, target, accountId, conn, agentLabel, wasTip = false }) {
    const canNativeContinue = !conn || !conn.capabilities || !conn.capabilities.nativeContinue
      ? true
      : conn.capabilities.nativeContinue.state === 'supported';
    const canNativeFork = !!(conn && conn.capabilities && conn.capabilities.nativeFork && conn.capabilities.nativeFork.state === 'supported');

    const binding = (parentId && canNativeContinue)
      ? this.notebook.getNativeBinding(conv.id, target.agentId, accountId, parentId, {
          osAccount: this.osAccount,
          onlyIfTip: true,
        })
      : null;

    let forkFrom = null;
    if (!binding && parentId && canNativeFork) {
      const sourceBind = this.notebook.getNativeBinding(conv.id, target.agentId, accountId, parentId, {
        osAccount: this.osAccount,
        onlyIfTip: false,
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
      const h = buildHandoffContext(pathBeforeUser, {
        targetAgentName: agentLabel,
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

  async _launchRun({ conv, node, target, accountId, promptText, images, accessMode, binding, forkFrom = null, canNativeContinue = true, handoffTurns, authorUser = null, modeStep = null }) {
    const runId = makeId('run');
    const blocks = [];
    const toolIndexById = new Map();
    let fullText = '';
    let dirty = false;
    let flushTimer = null;
    let nativeSessionId = binding ? binding.nativeSessionId : null;
    let nativeSessionPath = binding ? binding.nativeSessionPath : null;
    let nativeTurnId = null;
    let nativeLineCount = null;
    let nativeEntryId = null;
    let nativeAltPaths = Array.isArray(binding && binding.meta && binding.meta.altPaths) ? [...binding.meta.altPaths] : [];
    let latestUsage = null;

    const buildBindingMeta = () => ({
      ...(nativeAltPaths.length ? { altPaths: nativeAltPaths } : {}),
      ...(nativeTurnId ? { nativeTurnId } : {}),
      ...(Number.isInteger(nativeLineCount) ? { nativeLineCount } : {}),
      ...(nativeEntryId ? { nativeEntryId } : {}),
    });

    const buildBookmark = () => (nativeSessionId ? {
      sessionId: nativeSessionId,
      sessionPath: nativeSessionPath,
      ...(nativeTurnId ? { turnId: nativeTurnId } : {}),
      ...(Number.isInteger(nativeLineCount) ? { lineCount: nativeLineCount } : {}),
      ...(nativeEntryId ? { entryId: nativeEntryId } : {}),
    } : null);

    const persistBindingNow = () => {
      if (!canNativeContinue || node.kind === 'compact' || !nativeSessionId) return;
      this.notebook.setNativeBinding({
        conversationId: conv.id,
        agentId: target.agentId,
        accountId,
        osAccount: this.osAccount,
        syncedNodeId: node.id,
        nativeSessionId,
        nativeSessionPath,
        meta: buildBindingMeta(),
      });
    };

    persistBindingNow();

    const flush = (forceType = 'node_updated') => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      if (!dirty && forceType === 'node_updated') return;
      dirty = false;
      this.notebook.updateNode(node.id, {
        text: fullText,
        blocks: [...blocks],
        usage: latestUsage,
        nativeBookmark: buildBookmark(),
      }, { eventType: forceType });
    };

    const scheduleFlush = () => {
      dirty = true;
      if (!flushTimer) {
        flushTimer = setTimeout(() => flush('node_updated'), FLUSH_INTERVAL_MS);
      }
    };

    const runState = {
      runId,
      conversationId: conv.id,
      nodeId: node.id,
      agentId: target.agentId,
      accountId,
      aborted: false,
    };
    this._trackRun(conv.id, runState);
    this._notifySynced(conv.id);
    this._notifyRunState({
      runId,
      conversationId: conv.id,
      title: conv.title || 'Conversation',
      nodeId: node.id,
      agentId: target.agentId,
      modelLabel: node.modelLabel || node.modelId || target.agentId,
      status: 'running',
      statusText: 'working',
      abort: () => this.abortRunById(runId),
    });

    const onEvent = ev => {
      if (!ev || typeof ev !== 'object') return;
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
      if (ev.kind === 'thinking_delta' && ev.delta) {
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'thinking') last.text += ev.delta;
        else blocks.push({ kind: 'thinking', text: ev.delta });
        scheduleFlush();
        return;
      }
      if (ev.kind === 'text_delta' && ev.delta) {
        fullText += ev.delta;
        const last = blocks[blocks.length - 1];
        if (last && last.kind === 'text') last.text += ev.delta;
        else blocks.push({ kind: 'text', text: ev.delta });
        scheduleFlush();
        return;
      }
      if (ev.kind === 'tool_start') {
        const block = {
          kind: 'tool',
          callId: ev.callId || makeId('tc'),
          name: ev.name || 'tool',
          args: ev.args || {},
          summary: ev.summary || '',
          output: '',
          isError: false,
          diff: null,
          done: false,
        };
        toolIndexById.set(block.callId, blocks.length);
        blocks.push(block);
        dirty = true;
        flush('node_updated');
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
          blocks[idx].output = String(ev.output || '').slice(-12000);
          scheduleFlush();
        }
        return;
      }
      if (ev.kind === 'tool_end') {
        const idx = toolIndexById.get(ev.callId);
        if (idx != null && blocks[idx]) {
          if (ev.args && typeof ev.args === 'object' && Object.keys(ev.args).length > 0) {
            blocks[idx].args = ev.args;
          }
          blocks[idx].output = String(ev.output || blocks[idx].output || '').slice(-16000);
          blocks[idx].isError = !!ev.isError;
          if (ev.diff) blocks[idx].diff = ev.diff;
          blocks[idx].done = true;
        } else {
          blocks.push({
            kind: 'tool',
            callId: ev.callId || makeId('tc'),
            name: ev.name || 'tool',
            args: (ev.args && typeof ev.args === 'object') ? ev.args : {},
            summary: '',
            output: String(ev.output || '').slice(-16000),
            isError: !!ev.isError,
            diff: ev.diff || null,
            done: true,
          });
        }
        dirty = true;
        flush('node_updated');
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
        });
        this._notifySynced(conv.id);
        return;
      }
      if (ev.kind === 'usage' && ev.usage) {
        latestUsage = ev.usage;
      }
    };

    const onDone = outcome => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      this._untrackRun(runState);
      this.notebook.cancelPendingApprovalsForRun(runId);

      if (outcome && outcome.nativeSessionId) nativeSessionId = outcome.nativeSessionId;
      if (outcome && outcome.nativeSessionPath) nativeSessionPath = outcome.nativeSessionPath;
      if (outcome && outcome.nativeTurnId) nativeTurnId = outcome.nativeTurnId;
      if (outcome && Number.isInteger(outcome.nativeLineCount)) nativeLineCount = outcome.nativeLineCount;
      if (outcome && outcome.nativeEntryId) nativeEntryId = outcome.nativeEntryId;
      if (outcome && Array.isArray(outcome.altPaths)) {
        for (const p of outcome.altPaths) if (p && !nativeAltPaths.includes(p)) nativeAltPaths.push(p);
      }
      if (outcome && outcome.usage) latestUsage = outcome.usage;

      const finalStatus = (outcome && outcome.status) || (runState.aborted ? 'cancelled' : 'completed');
      const finalCleanText = (fullText || (outcome && outcome.text) || '').replace(/\n+$/, '');
      if (!blocks.some(b => b.kind === 'text') && finalCleanText) {
        blocks.push({ kind: 'text', text: finalCleanText });
      }
      for (const b of blocks) {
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
      }, { eventType: 'node_status' });

      if ((finalStatus === 'completed' || finalStatus === 'cancelled' || finalStatus === 'incomplete') && nativeSessionId) {
        persistBindingNow();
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

      this._notifySynced(conv.id);
      this._notifyRunState({
        runId,
        conversationId: conv.id,
        status: finalStatus,
        final: true,
      });

      if (finalStatus === 'cancelled') {
        this.notebook.holdQueue(conv.id);
      } else {
        this._maybeDrainQueue(conv.id);
      }
    };

    const onError = err => {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      this._untrackRun(runState);
      this.notebook.cancelPendingApprovalsForRun(runId);

      const errMsg = runState.aborted ? 'Stopped by you.' : String((err && err.message) || err || 'Run failed');
      for (const b of blocks) {
        if (b && Array.isArray(b.subagents)) {
          for (const s of b.subagents) {
            if (s && s.status === 'running') s.status = 'failed';
          }
        }
      }
      this.notebook.updateNode(node.id, {
        status: runState.aborted ? 'cancelled' : 'failed',
        text: fullText.replace(/\n+$/, ''),
        blocks,
        errorText: errMsg,
      }, { eventType: 'node_status' });

      this._notifySynced(conv.id);
      this._notifyRunState({
        runId,
        conversationId: conv.id,
        status: runState.aborted ? 'cancelled' : 'failed',
        errorText: errMsg,
        final: true,
      });

      // Hold queued follow-ups on failure so we never blindly fire after an error.
      this.notebook.holdQueue(conv.id);
    };

    try {
      const effectiveCwd = conv.cwd
        || (typeof this.resolveDefaultCwd === 'function' ? this.resolveDefaultCwd(conv) : '')
        || '';
      const piSessionDir = target.agentId === 'pi' && typeof this.resolvePiSessionDir === 'function'
        ? this.resolvePiSessionDir(effectiveCwd)
        : null;
      await this.hands.startRun({
        runId,
        chatteringKey: 'v2:' + conv.id,
        conversationId: conv.id,
        agentId: target.agentId,
        accountId,
        modelId: node.modelId,
        effort: node.effort,
        accessMode,
        cwd: effectiveCwd,
        promptText,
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

    const res = await this.hands.respondApproval(approval.runId, approval.nativeRequestId, choiceId, extra);
    if (!res || !res.ok) {
      throw Object.assign(new Error('The agent run is no longer waiting for this approval.'), { status: 409 });
    }
    return resolved;
  }

  async abortRunById(runId) {
    const r = this.activeRuns.get(runId);
    if (!r) return false;
    r.aborted = true;
    await this.hands.abortRun(runId);
    this.notebook.holdQueue(r.conversationId);
    return true;
  }

  async stopConversation(conversationId, nodeId = null) {
    const set = this.activeByConv.get(conversationId);
    if (!set || !set.size) return { stopped: 0 };
    let stopped = 0;
    for (const runId of [...set]) {
      const r = this.activeRuns.get(runId);
      if (!r) continue;
      if (nodeId && r.nodeId !== nodeId) continue;
      r.aborted = true;
      stopped++;
      await this.hands.abortRun(runId);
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
  async mergeAnswers(conversationId, userNodeId, { target, accessMode = 'look' } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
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

    const promptText = `The user asked:\n${userNode.text}\n\nMultiple AI models answered side by side:\n\n${bundle}\n\nSynthesize one clear, accurate, best-of-all combined answer. Highlight any real disagreement briefly instead of glossing over it.`;

    const chosen = target || {
      agentId: siblings[0].agentId,
      accountId: siblings[0].accountId || 'default',
      modelId: siblings[0].modelId,
      modelLabel: siblings[0].modelLabel,
      effort: 'deep',
    };

    const mergeNode = this.notebook.createNode({
      conversationId: conv.id,
      parentId: userNodeId,
      kind: 'merge',
      status: 'running',
      author: chosen.agentId,
      agentId: chosen.agentId,
      accountId: chosen.accountId || 'default',
      modelId: chosen.modelId,
      modelLabel: `Merged by ${chosen.modelLabel || chosen.agentId}`,
      effort: chosen.effort || 'deep',
      accessMode,
      text: '',
      blocks: [],
      setHead: true,
    });

    await this._launchRun({
      conv,
      node: mergeNode,
      target: chosen,
      accountId: chosen.accountId || 'default',
      promptText,
      images: [],
      accessMode,
      binding: null,
      handoffTurns: null,
    });

    return { mergeNode };
  }

  resumeQueue(conversationId) {
    this.notebook.resumeQueue(conversationId);
    this._maybeDrainQueue(conversationId);
    return { queue: this.notebook.listQueue(conversationId) };
  }

  // Regenerate a sibling answer for an existing user node (creates a side-by-side sibling).
  async regenerateAnswer(conversationId, userNodeId, { target = null, accessMode = null } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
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

    if (!this.catalogCache) await this.discover({ cwd: conv.cwd }).catch(() => {});
    const accountId = chosen.accountId || 'default';
    const conn = this._connectionFor(chosen.agentId, accountId);
    const agentLabel = (conn && conn.accountLabel) || chosen.agentId;

    const pathBeforeUser = userNode.parentId ? this.notebook.getPathToNode(conv.id, userNode.parentId) : [];
    const wasTip = Boolean(
      userNode.parentId &&
      this.notebook.getNativeBinding(conv.id, chosen.agentId, accountId, userNode.parentId, {
        osAccount: this.osAccount,
        onlyIfTip: true,
      })
    );
    const {
      canNativeContinue,
      binding,
      forkFrom,
      handoffTurns,
      handoffReceipt,
    } = this._resolveTurnContinuity({
      conv,
      parentId: userNode.parentId,
      pathBeforeUser,
      target: chosen,
      accountId,
      conn,
      agentLabel,
      wasTip,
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

    const promptText = renderUserPartsIntoPrompt(userNode.text, (userNode.parts || []).filter(p => p.kind !== 'image'));
    await this._launchRun({
      conv,
      node: assistantNode,
      target: chosen,
      accountId,
      promptText,
      images: [],
      accessMode: effectiveAccess,
      binding,
      forkFrom,
      canNativeContinue,
      handoffTurns,
    });

    return { assistantNode };
  }

  // "Ask again": aborts a stuck run (0 output) and retries cleanly on the same user turn.
  async askAgain(conversationId, nodeId) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    const stuck = this.notebook.getNode(nodeId);
    if (!stuck || stuck.conversationId !== conversationId || !stuck.parentId) {
      throw Object.assign(new Error('Running reply not found.'), { status: 404 });
    }
    await this.stopConversation(conversationId, nodeId);
    this.notebook.updateNode(nodeId, {
      status: 'cancelled',
      errorText: 'Timed out waiting for first word — asked again.',
    }, { eventType: 'node_status' });
    return this.regenerateAnswer(conversationId, stuck.parentId, {
      target: {
        agentId: stuck.agentId || 'agy',
        accountId: stuck.accountId || 'default',
        modelId: stuck.modelId || null,
        modelLabel: stuck.modelLabel || stuck.modelId || stuck.agentId || 'AI',
        effort: stuck.effort || 'normal',
      },
      accessMode: stuck.accessMode || 'full',
    });
  }

  // Compact the active branch into a single crisp summary checkpoint node.
  async compactConversation(conversationId, { target = null, instructions = '' } = {}) {
    const conv = this.notebook.getConversation(conversationId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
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

    const h = buildHandoffContext(pathNodes, { targetAgentName: chosen.modelLabel || chosen.agentId });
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
    });

    return { compactNode };
  }
}

module.exports = { AgentCoordinator };
