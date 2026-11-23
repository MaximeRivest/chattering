'use strict';
// Antigravity CLI (`agy`) dual-stream event translator, model/effort catalog
// grouper, and plan-usage parser.
//
// Pure (no fs or child_process): feed `stream-json` lines and optional SQLite
// `.db-wal` liveStep snapshots in order, and receive Chattering's live-run
// events (`message_start`, `message_update` with `text_delta` and
// `thinking_delta`, `tool_execution_start/update/end`, `harness_info`,
// `harness_limits`, `run_note`, `agent_end`).
//
// Why dual-stream:
//   1. `agy -p= --input-format stream-json --output-format stream-json` emits
//      real-time `<100 ms` `text_delta` tokens, tool start/done, usage, and
//      denied actions, while writing the real `conversations/<id>.db`.
//   2. `.db-wal` `liveStep` sideband supplies incremental `thinking_delta`
//      during model reasoning and `tool_execution_update` live stdout while a
//      shell command runs, keyed by the same `step_index` so nothing ever
//      duplicates.

const path = require('node:path');
const { fileURLToPath } = require('node:url');

const PROVIDER = 'agy';
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_DESCRIPTIONS = {
  minimal: 'fastest, minimal reasoning',
  low: 'quick reasoning for straightforward work',
  medium: 'balanced speed and depth',
  high: 'deep reasoning for multi-step engineering',
  xhigh: 'extended reasoning for hard architecture & proofs',
  max: 'maximum reasoning budget',
};

function splitModelEffort(id, label = '') {
  const rawId = String(id || '').trim();
  const rawLabel = String(label || rawId).trim();
  const m = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i.exec(rawId);
  if (!m) {
    return { id: rawId, familyId: rawId, familyName: rawLabel, effort: null };
  }
  const effort = m[2].toLowerCase();
  const familyId = m[1];
  const familyName = rawLabel.replace(/\s*\((?:minimal|low|medium|high|xhigh|max)\)\s*$/i, '').trim() || familyId;
  return { id: rawId, familyId, familyName, effort };
}

// Group Antigravity's flat model list (`gemini-4-carbon-low`, `-medium`, `-high`)
// into clean model families, each advertising its exact supported efforts and
// mapping `(familyId, effort)` back to the concrete `agy --model` id.
function modelsOfAgy(rawModels, { defaultModelLabel = null, defaultEffort = null } = {}) {
  const rows = Array.isArray(rawModels) ? rawModels : [];
  const byFamily = new Map();
  const defaultClean = typeof defaultModelLabel === 'string' ? defaultModelLabel.trim().toLowerCase() : '';
  let matchedDefaultFamily = null, matchedDefaultEffort = null;

  for (const r of rows) {
    if (!r || typeof r.id !== 'string' || !r.id.trim()) continue;
    const label = String(r.label || r.name || r.id).trim();
    const parts = splitModelEffort(r.id, label);
    let fam = byFamily.get(parts.familyId);
    if (!fam) {
      fam = {
        id: parts.familyId,
        displayName: parts.familyName,
        description: '',
        isDefault: false,
        defaultEffort: null,
        images: true,
        variants: new Map(), // effort → concrete model id
        exactId: parts.effort ? null : parts.id,
      };
      byFamily.set(parts.familyId, fam);
    }
    if (parts.effort) fam.variants.set(parts.effort, parts.id);
    if (defaultClean && (r.id.toLowerCase() === defaultClean || label.toLowerCase() === defaultClean)) {
      matchedDefaultFamily = parts.familyId;
      matchedDefaultEffort = parts.effort;
    }
  }

  const out = [];
  for (const fam of byFamily.values()) {
    const sortedEfforts = [...fam.variants.keys()].sort((a, b) => {
      const ia = EFFORT_ORDER.indexOf(a), ib = EFFORT_ORDER.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    const directEfforts = !sortedEfforts.length && /thinking/i.test(fam.id + ' ' + fam.displayName)
      ? ['low', 'medium', 'high', 'max']
      : [];
    const allEfforts = sortedEfforts.length ? sortedEfforts : directEfforts;
    const isDefault = matchedDefaultFamily ? fam.id === matchedDefaultFamily : out.length === 0;
    const defEff = (isDefault && matchedDefaultEffort && fam.variants.has(matchedDefaultEffort))
      ? matchedDefaultEffort
      : (defaultEffort && allEfforts.includes(defaultEffort)) ? defaultEffort
      : allEfforts.includes('high') ? 'high'
      : allEfforts.includes('medium') ? 'medium'
      : allEfforts[allEfforts.length - 1] || null;
    const concreteDefault = (defEff && fam.variants.get(defEff)) || fam.exactId || fam.id;
    out.push({
      id: fam.id,
      concreteId: concreteDefault,
      displayName: fam.displayName,
      description: allEfforts.length ? `efforts: ${allEfforts.join(', ')}` : 'Antigravity model',
      isDefault,
      defaultEffort: defEff,
      images: true,
      efforts: allEfforts.map(effort => ({
        effort,
        modelId: fam.variants.get(effort) || null,
        description: EFFORT_DESCRIPTIONS[effort] || '',
      })),
    });
  }
  return out;
}

// Resolve a user's `(model, effort)` selection (either a family id like
// `gemini-4-carbon` + `high`, or an already-concrete id like
// `gemini-4-carbon-high`) into `{ modelArg, effortArg, familyId, effort, displayName }`.
function resolveAgyModel(families, requestedModel, requestedEffort) {
  const list = Array.isArray(families) ? families : [];
  const raw = String(requestedModel || '').trim();
  const eff = requestedEffort ? String(requestedEffort).trim().toLowerCase() : null;

  if (!raw) {
    const def = list.find(f => f.isDefault) || list[0] || null;
    if (!def) return { modelArg: null, effortArg: eff, familyId: null, effort: eff, displayName: 'default' };
    const chosenEff = (eff && def.efforts.find(e => e.effort === eff)) ? eff : def.defaultEffort;
    const v = def.efforts.find(e => e.effort === chosenEff);
    return {
      modelArg: (v && v.modelId) || def.concreteId || def.id,
      effortArg: v ? null : eff,
      familyId: def.id,
      effort: chosenEff || eff,
      displayName: def.displayName,
    };
  }

  // Exact family match.
  let fam = list.find(f => f.id === raw);
  let parsedEffort = null;
  if (!fam) {
    // Concrete variant match (e.g. `gemini-4-carbon-high`).
    for (const f of list) {
      const hit = (f.efforts || []).find(e => e.modelId === raw);
      if (hit) { fam = f; parsedEffort = hit.effort; break; }
    }
  }
  if (!fam) {
    const sp = splitModelEffort(raw, raw);
    fam = list.find(f => f.id === sp.familyId) || null;
    parsedEffort = sp.effort;
  }
  if (!fam) {
    const sp = splitModelEffort(raw, raw);
    return {
      modelArg: eff && sp.effort && sp.familyId ? `${sp.familyId}-${eff}` : raw,
      effortArg: sp.effort ? null : eff,
      familyId: sp.familyId || raw,
      effort: eff || sp.effort || null,
      displayName: sp.familyName || raw,
    };
  }
  const wantEffort = eff || parsedEffort || fam.defaultEffort || null;
  const variant = wantEffort ? (fam.efforts || []).find(e => e.effort === wantEffort) : null;
  return {
    modelArg: (variant && variant.modelId) || fam.concreteId || raw,
    effortArg: variant && variant.modelId ? null : wantEffort,
    familyId: fam.id,
    effort: (variant && variant.effort) || wantEffort,
    displayName: fam.displayName,
  };
}

// Parse `agy -p /usage --output-format json` (`command.data.groups`) into a
// structured quota view + concise status bar text.
function parseAgyUsage(usageData) {
  const groups = Array.isArray(usageData && usageData.groups) ? usageData.groups : [];
  if (!groups.length) return null;
  const parsedGroups = groups.map(g => {
    const buckets = (Array.isArray(g && g.buckets) ? g.buckets : []).map(b => {
      const rem = Number(b && b.remaining_fraction);
      const valid = Number.isFinite(rem) && rem >= 0 && rem <= 1;
      const usedPercent = valid ? Math.max(0, Math.min(100, Math.round((1 - rem) * 100))) : null;
      const windowMins = b.window === '5h' ? 300 : b.window === 'weekly' ? 10080 : null;
      return {
        id: b.id || '',
        name: b.name || '',
        window: b.window || '',
        windowDurationMins: windowMins,
        remainingFraction: valid ? rem : null,
        usedPercent,
        resetAt: b.reset_time || null,
      };
    });
    return { name: String((g && g.name) || 'Models'), description: String((g && g.description) || ''), buckets };
  });

  const gemini = parsedGroups.find(g => /gemini/i.test(g.name)) || parsedGroups[0];
  const b5h = gemini.buckets.find(b => b.window === '5h') || gemini.buckets[0] || null;
  const bWeek = gemini.buckets.find(b => b.window === 'weekly') || null;
  const bits = ['Antigravity plan'];
  if (b5h && b5h.usedPercent != null) bits.push(`${b5h.usedPercent}% of 5h`);
  if (bWeek && bWeek.usedPercent != null) bits.push(`${bWeek.usedPercent}% of weekly used`);
  else if (b5h && b5h.usedPercent != null) bits[bits.length - 1] += ' used';

  return {
    groups: parsedGroups,
    primary: b5h ? { usedPercent: b5h.usedPercent, windowDurationMins: b5h.windowDurationMins, resetAt: b5h.resetAt } : null,
    secondary: bWeek ? { usedPercent: bWeek.usedPercent, windowDurationMins: bWeek.windowDurationMins, resetAt: bWeek.resetAt } : null,
    text: bits.join(' · '),
  };
}

function cleanPath(raw, cwd) {
  if (typeof raw !== 'string' || !raw) return '';
  let p = raw;
  if (p.startsWith('file://')) {
    try { p = fileURLToPath(p); } catch {}
  }
  return cwd ? path.resolve(cwd, p) : p;
}

// Normalize Antigravity tool names and arguments into Chattering's canonical
// live-tool shape so `StreamingTool`, `Artifacts.liveStrip`, and `StepChanges`
// render unified diffs, shell previews, and live widgets inline.
function normalizeLiveTool(rawName, rawParams, { cwd = null } = {}) {
  const p = rawParams && typeof rawParams === 'object' ? rawParams : {};
  if (rawName === 'call_mcp_tool' && p.ServerName === 'chattering' && typeof p.ToolName === 'string') {
    let inner = p.Arguments;
    if (typeof inner === 'string') { try { inner = JSON.parse(inner); } catch { inner = {}; } }
    inner = inner && typeof inner === 'object' ? inner : {};
    return { name: p.ToolName, args: inner };
  }
  const target = cleanPath(p.Path || p.TargetFile || p.AbsolutePath || p.FilePath || p.DirectoryPath || p.SearchPath || '', cwd);
  if (rawName === 'run_command') {
    return { name: 'bash', args: { command: String(p.CommandLine || ''), ...(p.toolSummary ? { summary: p.toolSummary } : {}) } };
  }
  if (rawName === 'read_file' || rawName === 'view_file') {
    const lineRange = p.StartLine ? ':' + p.StartLine + (p.EndLine ? '-' + p.EndLine : '') : '';
    return { name: 'read', args: { file_path: target + lineRange, path: target, ...(p.StartLine ? { offset: p.StartLine } : {}), ...(p.EndLine && p.StartLine ? { limit: p.EndLine - p.StartLine + 1 } : {}) } };
  }
  if (rawName === 'write_file' || rawName === 'write_to_file' || rawName === 'create_file') {
    const content = typeof p.Content === 'string' ? p.Content : typeof p.CodeContent === 'string' ? p.CodeContent : '';
    return { name: 'write', args: { path: target, content, ...(p.ArtifactMetadata ? { ArtifactMetadata: p.ArtifactMetadata } : {}) } };
  }
  if (rawName === 'edit_file' || rawName === 'replace_file_content') {
    const oldText = typeof p.Target === 'string' ? p.Target : typeof p.TargetContent === 'string' ? p.TargetContent : '';
    const newText = typeof p.Replacement === 'string' ? p.Replacement : typeof p.ReplacementContent === 'string' ? p.ReplacementContent : '';
    return { name: 'edit', args: { path: target, oldText, newText } };
  }
  if (rawName === 'multi_replace_file_content') {
    let chunks = p.ReplacementChunks || [];
    if (typeof chunks === 'string') { try { chunks = JSON.parse(chunks); } catch { chunks = []; } }
    const first = Array.isArray(chunks) && chunks[0] ? chunks[0] : {};
    return {
      name: 'edit',
      args: {
        path: target,
        oldText: String(first.TargetContent || first.Target || ''),
        newText: String(first.ReplacementContent || first.Replacement || ''),
      },
    };
  }
  if (rawName === 'invoke_subagent') {
    return { name: 'invoke_subagent', args: { role: p.Role || '', type: p.TypeName || '', prompt: p.Prompt || '' } };
  }
  return { name: rawName || 'tool', args: target ? { ...p, path: target } : p };
}

function usageOf(u) {
  if (!u || typeof u !== 'object') return null;
  const n = k => Number(u[k]) || 0;
  const input = n('input_tokens'), output = n('output_tokens'), thinking = n('thinking_tokens'), cacheRead = n('cache_read_tokens');
  return { input, output, thinking, cacheRead, totalTokens: input + cacheRead + output };
}

function createAgyTranslator({ now = () => Date.now(), model = null, cwd = null } = {}) {
  const info = {
    sessionId: null,
    model: model || null,
    cwd: cwd || null,
    tools: [],
    permissionMode: null,
    usage: null,
    denied: [],
    ended: false,
    error: null,
    response: '',
  };

  let openMsg = null; // { stepIdx, text, think, hasStreamText }
  let maxStepIdx = -1;
  const closedModelSteps = new Set();  // stepIdx already closed (never re-open from stale WAL)
  const streamedTextSteps = new Set(); // stepIdx that received text_delta from stream-json
  const streamedThinkSteps = new Set(); // stepIdx that received thinking_delta from stream-json
  const startedTools = new Map(); // stepIdx → { id, name, out, closed }
  const activeBg = new Map();     // pid → { id, command, out }
  const sidebandThink = new Map(); // stepIdx → string emitted so far
  const sidebandText = new Map();  // stepIdx → string emitted so far

  function closeOpenToolsBefore(ev, uptoIdx = Infinity) {
    for (const [k, t] of startedTools) {
      if (k < uptoIdx && !t.closed) {
        t.closed = true;
        ev.push({
          type: 'tool_execution_end',
          toolCallId: t.id,
          toolName: t.name,
          result: { content: [{ type: 'text', text: String(t.out || '') }] },
          isError: false,
        });
      }
    }
  }

  function closeAllBg(ev) {
    for (const [pid, bg] of activeBg) {
      activeBg.delete(pid);
      ev.push({
        type: 'tool_execution_end',
        toolCallId: bg.id,
        toolName: 'background task',
        result: { content: [{ type: 'text', text: String(bg.out || '') }] },
        isError: false,
      });
    }
  }

  function ensureMsg(ev, stepIdx) {
    if (openMsg && openMsg.stepIdx === stepIdx) return openMsg;
    closeMsg(ev);
    openMsg = { stepIdx, text: '', think: '', hasStreamText: false };
    ev.push({
      type: 'message_start',
      message: { role: 'assistant', provider: PROVIDER, model: info.model || 'agy', content: [], timestamp: now() },
    });
    return openMsg;
  }

  function emitThinkingDelta(ev, stepIdx, delta) {
    if (!delta) return;
    const m = ensureMsg(ev, stepIdx);
    m.think += delta;
    ev.push({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta } });
  }

  function emitTextDelta(ev, stepIdx, delta, fromStream = false) {
    if (!delta) return;
    const m = ensureMsg(ev, stepIdx);
    if (fromStream) m.hasStreamText = true;
    m.text += delta;
    ev.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta } });
  }

  function closeMsg(ev, stopReason = 'stop') {
    if (!openMsg) return;
    const m = openMsg;
    openMsg = null;
    if (m.stepIdx >= 0) closedModelSteps.add(m.stepIdx);
    const content = [];
    if (m.think.trim()) {
      ev.push({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: m.think } });
      content.push({ type: 'thinking', thinking: m.think });
    }
    if (m.text.trim()) {
      ev.push({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1, content: m.text } });
      content.push({ type: 'text', text: m.text });
      info.response = m.text;
    }
    ev.push({
      type: 'message_end',
      message: { role: 'assistant', provider: PROVIDER, model: info.model || 'agy', content, stopReason, timestamp: now() },
    });
  }

  function feedRecord(d) {
    const ev = [];
    if (!d || typeof d !== 'object') return ev;

    if (d.event === 'init') {
      info.sessionId = d.conversation_id || info.sessionId;
      if (d.init && typeof d.init === 'object') {
        info.model = d.init.model || info.model;
        info.cwd = d.init.cwd || info.cwd;
        if (Array.isArray(d.init.tools)) info.tools = d.init.tools;
        info.permissionMode = d.init.permission_mode || info.permissionMode;
      }
      ev.push({ type: 'harness_info', harness: PROVIDER, sessionId: info.sessionId, model: info.model, permissionMode: info.permissionMode });
      ev.push({ type: 'turn_start' });
      return ev;
    }

    if (d.event === 'step_update' && d.step_update) {
      const s = d.step_update;
      const idx = Number.isInteger(s.step_index) ? s.step_index : -1;
      info.sessionId = s.conversation_id || info.sessionId;

      if (s.step_type === 'user_input') {
        ev.push({ type: 'message_end', message: { role: 'user', content: [], timestamp: now() } });
        return ev;
      }

      if (s.step_type === 'agent_response') {
        closeAllBg(ev);
        if (s.usage) info.usage = usageOf(s.usage) || info.usage;
        // Ignore stale or already-closed model steps so an earlier response can
        // never re-open after a later tool or step has already begun.
        if (idx >= 0 && (closedModelSteps.has(idx) || idx < maxStepIdx)) {
          if (s.state === 'DONE') closedModelSteps.add(idx);
          return ev;
        }
        if (idx >= 0) {
          if (idx > maxStepIdx) maxStepIdx = idx;
          closeOpenToolsBefore(ev, idx);
        }
        if (typeof s.thinking_delta === 'string' && s.thinking_delta) {
          if (idx >= 0) streamedThinkSteps.add(idx);
          sidebandThink.set(idx, (sidebandThink.get(idx) || '') + s.thinking_delta);
          emitThinkingDelta(ev, idx, s.thinking_delta);
        }
        if (typeof s.text_delta === 'string' && s.text_delta) {
          if (idx >= 0) streamedTextSteps.add(idx);
          emitTextDelta(ev, idx, s.text_delta, true);
        }
        if (s.state === 'DONE') {
          if (idx >= 0) closedModelSteps.add(idx);
          closeMsg(ev, 'stop');
        }
        return ev;
      }

      if (s.step_type === 'tool') {
        closeAllBg(ev);
        // Never close earlier still-running tools here: parallel tool calls share
        // consecutive step indices and finish in any order.
        if (openMsg && (idx < 0 || openMsg.stepIdx < idx)) closeMsg(ev, 'toolUse');
        if (idx >= 0 && idx > maxStepIdx) maxStepIdx = idx;
        const infoObj = s.tool_info || {};
        const callId = infoObj.id || ('s' + idx);
        let t = startedTools.get(idx);
        if (!t) {
          const norm = normalizeLiveTool(s.tool_name || infoObj.name || 'tool', infoObj.parameters, { cwd: info.cwd });
          t = { id: callId, name: norm.name, out: '', closed: false };
          startedTools.set(idx, t);
          ev.push({ type: 'tool_execution_start', toolCallId: callId, toolName: norm.name, args: norm.args });
        }
        if (s.state && s.state !== 'ACTIVE' && !t.closed) {
          t.closed = true;
          const err = infoObj.error || s.error || null;
          const errMsg = err && (err.message || (typeof err === 'string' ? err : JSON.stringify(err)));
          const outText = typeof infoObj.output === 'string' ? infoObj.output : (errMsg || t.out || '');
          const isErr = !!err || s.state === 'ERROR' || s.state === 'FAILED';
          ev.push({
            type: 'tool_execution_end',
            toolCallId: t.id,
            toolName: t.name,
            result: { content: [{ type: 'text', text: String(outText) }] },
            isError: isErr,
          });
        }
        return ev;
      }
      return ev;
    }

    if (d.event === 'result' && d.result) {
      const r = d.result;
      closeAllBg(ev);
      closeOpenToolsBefore(ev, Infinity);
      info.sessionId = r.conversation_id || info.sessionId;
      if (r.usage) info.usage = usageOf(r.usage) || info.usage;
      info.denied = Array.isArray(r.denied_actions)
        ? r.denied_actions.map(a => String((a && (a.display_name || a.action)) || '')).filter(Boolean)
        : [];
      // Backfill response if no deltas streamed (e.g. a cached/instant reply).
      if (typeof r.response === 'string' && r.response.trim() && (!openMsg || !openMsg.text) && !info.response) {
        emitTextDelta(ev, -999, r.response, true);
      }
      closeMsg(ev, 'stop');
      if (info.denied.length) {
        ev.push({
          type: 'run_note',
          text: `Antigravity paused because permission was needed for: ${info.denied.join(', ')}. Switch Mode to Full access (or Accept edits) in the + menu below, or pick “Continue in Antigravity's own program” to approve interactively.`,
        });
      }
      const failed = !!(r.status && r.status !== 'SUCCESS');
      if (failed) {
        info.error = String(r.error || `Antigravity ended with status ${r.status}`).slice(0, 1200);
        ev.push({
          type: 'message_end',
          message: { role: 'assistant', provider: PROVIDER, model: info.model || 'agy', content: [], stopReason: 'error', errorMessage: info.error, timestamp: now() },
        });
      }
      info.ended = true;
      ev.push({ type: 'agent_end', harness: PROVIDER, sessionId: info.sessionId, failed, usage: info.usage, denied: info.denied });
      return ev;
    }

    return ev;
  }

  function feedLine(line) {
    const s = String(line || '').trim();
    if (!s || s[0] !== '{') return [];
    let d;
    try { d = JSON.parse(s); } catch { return []; }
    return feedRecord(d);
  }

  // Feed a liveStep() snapshot from `<id>.db-wal` (plus any running background
  // child commands) to fill in streaming thoughts, immediate tool starts, live
  // command stdout, and reactive-wakeup background tasks.
  function feedLiveStep(snap, background = []) {
    const ev = [];
    if (info.ended) return ev;
    const st = snap && typeof snap === 'object' ? snap.step : null;
    if (!st) {
      const bgList = Array.isArray(background) ? background : [];
      const seenPids = new Set(bgList.map(b => b && b.pid).filter(Boolean));
      for (const [pid, bg] of activeBg) {
        if (!seenPids.has(pid)) {
          activeBg.delete(pid);
          ev.push({
            type: 'tool_execution_end',
            toolCallId: bg.id,
            toolName: 'background task',
            result: { content: [{ type: 'text', text: String(bg.out || '') }] },
            isError: false,
          });
        }
      }
      for (const b of bgList) {
        if (!b || !b.pid) continue;
        let cur = activeBg.get(b.pid);
        if (!cur) {
          closeMsg(ev, 'toolUse');
          cur = { id: 'bg:' + b.pid, command: String(b.command || ''), out: '' };
          activeBg.set(b.pid, cur);
          ev.push({
            type: 'tool_execution_start',
            toolCallId: cur.id,
            toolName: 'background task',
            args: { command: cur.command },
          });
        }
        if (typeof b.out === 'string' && b.out && b.out !== cur.out) {
          cur.out = b.out;
          ev.push({
            type: 'tool_execution_update',
            toolCallId: cur.id,
            partialResult: { content: [{ type: 'text', text: b.out }] },
          });
        }
      }
      return ev;
    }

    closeAllBg(ev);
    const idx = Number.isInteger(st.idx) ? st.idx : -1;

    if (st.kind === 'model') {
      // .db-wal lags stream-json by 2-3 s: never re-open a closed model step
      // or an older step after a newer step has already started.
      if (idx >= 0 && (idx < maxStepIdx || closedModelSteps.has(idx))) return ev;
      if (idx >= 0) {
        if (idx > maxStepIdx) maxStepIdx = idx;
        closeOpenToolsBefore(ev, idx);
      }
      const rawThink = typeof st.think === 'string' ? st.think.replace(/^\u2026/, '') : '';
      if (rawThink && !streamedThinkSteps.has(idx)) {
        const prev = sidebandThink.get(idx) || '';
        if (rawThink.startsWith(prev) && rawThink.length > prev.length) {
          const delta = rawThink.slice(prev.length);
          sidebandThink.set(idx, rawThink);
          emitThinkingDelta(ev, idx, delta);
        } else if (!prev) {
          sidebandThink.set(idx, rawThink);
          emitThinkingDelta(ev, idx, rawThink);
        }
      }
      // Only use DB text as fallback if stream-json hasn't streamed text for this step.
      if (typeof st.text === 'string' && st.text && !streamedTextSteps.has(idx) && !(openMsg && openMsg.stepIdx === idx && openMsg.hasStreamText)) {
        const cleanText = st.text.replace(/^\u2026/, '');
        const prevText = sidebandText.get(idx) || '';
        if (cleanText.startsWith(prevText) && cleanText.length > prevText.length) {
          const delta = cleanText.slice(prevText.length);
          sidebandText.set(idx, cleanText);
          emitTextDelta(ev, idx, delta, false);
        } else if (!prevText) {
          sidebandText.set(idx, cleanText);
          emitTextDelta(ev, idx, cleanText, false);
        }
      }
    } else if (st.kind === 'tool') {
      let t = startedTools.get(idx);
      // Stale WAL snapshot for an older step: only stream live output for a
      // parallel tool that is still open, never start a new older tool.
      if (idx >= 0 && idx < maxStepIdx) {
        if (t && !t.closed && typeof st.out === 'string' && st.out && st.out !== t.out) {
          t.out = st.out;
          ev.push({
            type: 'tool_execution_update',
            toolCallId: t.id,
            partialResult: { content: [{ type: 'text', text: st.out }] },
          });
        }
        return ev;
      }
      if (idx >= 0 && idx > maxStepIdx) maxStepIdx = idx;
      if (!t && (st.rawName || (st.tool && st.tool.name))) {
        if (openMsg && (idx < 0 || openMsg.stepIdx < idx)) closeMsg(ev, 'toolUse');
        const callId = st.callId || ('s' + idx);
        const norm = normalizeLiveTool(st.rawName || st.tool.name, st.rawArgs || {}, { cwd: info.cwd });
        if (norm.name === 'bash' && !norm.args.command && st.tool && st.tool.text) {
          norm.args = { ...norm.args, command: st.tool.text };
        }
        t = { id: callId, name: norm.name, out: '', closed: false };
        startedTools.set(idx, t);
        ev.push({ type: 'tool_execution_start', toolCallId: callId, toolName: norm.name, args: norm.args });
      }
      if (t && !t.closed && typeof st.out === 'string' && st.out && st.out !== t.out) {
        t.out = st.out;
        ev.push({
          type: 'tool_execution_update',
          toolCallId: t.id,
          partialResult: { content: [{ type: 'text', text: st.out }] },
        });
      }
    }
    return ev;
  }

  return { feedLine, feedRecord, feedLiveStep, info };
}

module.exports = {
  PROVIDER,
  EFFORT_ORDER,
  splitModelEffort,
  modelsOfAgy,
  resolveAgyModel,
  parseAgyUsage,
  normalizeLiveTool,
  createAgyTranslator,
};
