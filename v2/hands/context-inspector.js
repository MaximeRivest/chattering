'use strict';
// Unified "What's in Context" Inspector — runs inside each person's OS-account
// Hands worker (100% design/106 compliant) and reads native session telemetry
// read-only for ALL 5 harnesses (Antigravity, Pi, Claude Code, Codex, Muse),
// merged cleanly with MasterNotebook active-branch facts.

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { normalizeUsage, inferModelContextWindow } = require('../protocol/schema.js');
const agyTranscript = require('./adapters/agy-transcript.js');

const MAX_SECTION_CHARS = 32000;
const MAX_TRAJECTORY_POINTS = 120;

function estTokens(strOrChars) {
  const n = typeof strOrChars === 'number' ? strOrChars : String(strOrChars || '').length;
  return n > 0 ? Math.ceil(n / 4) : 0;
}

function clip(s, n = MAX_SECTION_CHARS) {
  const str = String(s == null ? '' : s);
  return str.length > n ? str.slice(0, n) + `\n… (${(str.length - n).toLocaleString()} more chars truncated)` : str;
}

function brief(s, n = 120) {
  const clean = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return clean.length > n ? clean.slice(0, n - 1) + '…' : clean;
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(b => {
      if (!b) return '';
      if (typeof b === 'string') return b;
      if (typeof b.text === 'string') return b.text;
      if (typeof b.thinking === 'string') return b.thinking;
      if (typeof b.content === 'string') return b.content;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function rankHeaviest(items, limit = 18) {
  return items
    .filter(it => it && (it.chars > 0 || it.estTokens > 0))
    .sort((a, b) => (b.estTokens || estTokens(b.chars)) - (a.estTokens || estTokens(a.chars)))
    .slice(0, limit)
    .map(it => ({
      kind: it.kind,
      label: it.label,
      detail: it.detail || '',
      chars: it.chars || 0,
      estTokens: it.estTokens || estTokens(it.chars || 0),
      ...(it.measuredDelta != null ? { measuredDelta: it.measuredDelta } : {}),
      preview: brief(it.preview || '', 200),
    }));
}

function buildBreakdown(u) {
  if (!u) return null;
  const ctx = Number(u.contextTokens || 0);
  const cacheRead = Number(u.cacheRead || 0);
  const cacheWrite = Number(u.cacheWrite || 0);
  const inputNew = Number(u.inputNew || Math.max(0, ctx - cacheRead - cacheWrite));
  const output = Number(u.output || 0);
  const thinking = Number(u.thinking || 0);
  const cacheHitPct = ctx > 0 ? Math.min(100, Math.round((cacheRead / ctx) * 100)) : 0;
  return { inputNew, cacheRead, cacheWrite, output, thinking, cacheHitPct };
}

// ---- 1. Antigravity (.db SQLite) ----
function inspectAgy(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const parsed = agyTranscript.parseAgyConversation(nativePath, { includeAllSystem: true });
  const meta = parsed.meta || {};
  const agyMeta = meta.agy || {};
  const model = agyMeta.concreteModel || agyMeta.model || modelId || 'Antigravity';
  const contextWindow = agyMeta.contextWindow || inferModelContextWindow(model, 'agy');

  const trajectory = [];
  const compactions = [];
  const systemSections = [];
  const liveWindowItems = []; // reset after each compaction
  let lastUsage = null;
  let lastTriggerLabel = 'Start';
  let lastCtx = 0;
  let activeTurns = 0;
  let activeTools = 0;
  let activeSystemCount = 0;

  for (const m of parsed.messages || []) {
    if (!m) continue;
    if (m.role === 'user') {
      const txt = String(m.text || '');
      lastTriggerLabel = 'User: ' + (brief(txt, 60) || '(image)');
      activeTurns++;
      liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
    } else if (m.role === 'tool') {
      const nm = String(m.name || 'tool');
      lastTriggerLabel = `${nm}: ${brief(m.summary || m.text || m.path || '', 55)}`;
      activeTools++;
    } else if (m.role === 'toolresult') {
      const txt = String(m.text || '');
      liveWindowItems.push({ kind: 'tool', label: lastTriggerLabel, detail: m.err ? 'error output' : 'tool output', chars: txt.length, preview: txt });
    } else if (m.role === 'assistant') {
      const txt = String(m.text || '');
      if (txt) {
        liveWindowItems.push({ kind: 'assistant', label: 'Assistant reply', detail: brief(txt, 72), chars: txt.length, preview: txt });
      }
      if (m.usage) {
        const u = normalizeUsage(m.usage, { agentId: 'agy', modelId: model, contextWindow, prevContextTokens: lastCtx || null });
        if (u && u.contextTokens > 0) {
          trajectory.push({
            seq: trajectory.length + 1,
            kind: 'call',
            stepIdx: m.usage.stepIdx,
            label: lastTriggerLabel,
            contextTokens: u.contextTokens,
            delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
            inputNew: u.inputNew,
            cacheRead: u.cacheRead,
            output: u.output,
            thinking: u.thinking || 0,
            ts: m.ts || null,
          });
          lastCtx = u.contextTokens;
          lastUsage = u;
        }
      }
    } else if ((m.role === 'thinking' || m.role === 'usage') && m.usage) {
      const u = normalizeUsage(m.usage, { agentId: 'agy', modelId: model, contextWindow, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        // Avoid duplicating same stepIdx if both thinking and assistant emitted from same planner step
        const prevPt = trajectory[trajectory.length - 1];
        if (!prevPt || prevPt.stepIdx !== m.usage.stepIdx) {
          trajectory.push({
            seq: trajectory.length + 1,
            kind: 'call',
            stepIdx: m.usage.stepIdx,
            label: lastTriggerLabel,
            contextTokens: u.contextTokens,
            delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
            inputNew: u.inputNew,
            cacheRead: u.cacheRead,
            output: u.output,
            thinking: u.thinking || 0,
            ts: m.ts || null,
          });
          lastCtx = u.contextTokens;
          lastUsage = u;
        }
      }
    } else if (m.role === 'compaction') {
      const cp = {
        idx: compactions.length + 1,
        stepIdx: m.stepIdx,
        source: m.source || 'agy-checkpoint',
        beforeTokens: m.beforeTokens || lastCtx || 0,
        afterTokens: m.afterTokens || 0,
        ts: m.ts || null,
        summary: clip(m.text || '', MAX_SECTION_CHARS),
        preservedUserIntents: (m.preservedUserIntents || []).slice(0, 20),
        preservedUserCount: m.preservedUserCount || (m.preservedUserIntents || []).length,
        tasksCount: m.tasksCount || 0,
        fileDiffsCount: m.fileDiffsCount || 0,
      };
      compactions.push(cp);
      trajectory.push({
        seq: trajectory.length + 1,
        kind: 'compaction',
        stepIdx: m.stepIdx,
        label: 'Antigravity compacted',
        contextTokens: cp.afterTokens || 0,
        beforeTokens: cp.beforeTokens,
        delta: cp.beforeTokens && cp.afterTokens ? cp.afterTokens - cp.beforeTokens : null,
        ts: m.ts || null,
      });
      // Reset active-window accounting to the compaction summary
      liveWindowItems.length = 0;
      activeTurns = 0;
      activeTools = 0;
      activeSystemCount = 0;
      const sumTxt = String(m.text || '');
      if (sumTxt) {
        liveWindowItems.push({ kind: 'compaction', label: `Compaction summary (step ${m.stepIdx})`, detail: `${cp.preservedUserCount} user intents preserved`, chars: sumTxt.length, preview: sumTxt });
      }
      lastTriggerLabel = 'Post-compaction';
    } else if (m.role === 'event') {
      const txt = String(m.text || '');
      if (!txt.trim()) continue;
      const badge = m.customType === 'context-given' ? 'attached context'
        : m.customType === 'mode-switch' ? 'mode switch'
        : m.customType === 'agy-hook' ? 'PreInvocation hook'
        : m.customType === 'agy-subagent-report' ? 'subagent report'
        : m.customType === 'agy-task-notice' ? 'background task'
        : 'system notice';
      const title = m.label || (m.customType === 'context-given' ? `Attached context (${(m.labels || []).join(', ') || 'bundle'})` : badge);
      systemSections.push({
        id: `agy-sys-${m.eid || systemSections.length}`,
        title,
        badge,
        chars: txt.length,
        estTokens: m.tokens || estTokens(txt),
        ts: m.ts || null,
        text: clip(txt, 16000),
      });
      activeSystemCount++;
      liveWindowItems.push({ kind: 'system', label: title, detail: badge, chars: txt.length, preview: txt });
      lastTriggerLabel = title;
    }
  }

  const fullGm = agyTranscript.readFullGenMetadata(nativePath);
  const fullSysSections = [];
  if (fullGm && Array.isArray(fullGm.systemSections) && fullGm.systemSections.length) {
    for (const sec of fullGm.systemSections) {
      fullSysSections.push({
        id: `agy-gm-sec-${sec.name}`,
        title: `System section: <${sec.name}>`,
        badge: 'wire system',
        chars: sec.text.length,
        estTokens: sec.tokens || estTokens(sec.text),
        text: clip(sec.text, MAX_SECTION_CHARS),
      });
    }
  } else if (fullGm && fullGm.systemPrompt) {
    fullSysSections.push({
      id: 'agy-gm-sysprompt',
      title: 'Full system prompt (gen_metadata)',
      badge: 'wire system',
      chars: fullGm.systemPrompt.length,
      estTokens: estTokens(fullGm.systemPrompt),
      text: clip(fullGm.systemPrompt, MAX_SECTION_CHARS),
    });
  }
  const hasFullSys = fullSysSections.length > 0;
  const manifestOut = agyMeta.manifest || (fullGm && fullGm.manifest) || null;
  const mergedManifest = (manifestOut || (fullGm && fullGm.tools && fullGm.tools.length))
    ? {
        ...(manifestOut || {}),
        ...(fullGm && fullGm.tools && fullGm.tools.length ? { tools: fullGm.tools.map(t => t.name) } : {}),
      }
    : null;

  const contextTokens = lastUsage ? lastUsage.contextTokens : 0;
  return {
    harness: 'agy',
    model: agyMeta.model || modelId || 'Antigravity',
    concreteModel: agyMeta.concreteModel || null,
    contextTokens,
    contextWindow,
    pctUsed: contextWindow > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : null,
    breakdown: buildBreakdown(lastUsage),
    costUsd: 0,
    trajectory: trajectory.slice(-MAX_TRAJECTORY_POINTS),
    heaviestItems: rankHeaviest(liveWindowItems),
    system: {
      fullSystemPromptAvailable: hasFullSys,
      note: hasFullSys
        ? `Full verbatim system prompt (${fullSysSections.length} named sections) and ${(fullGm.tools || []).length} tool declarations decoded directly from Antigravity’s gen_metadata snapshot, plus every injected SYSTEM_MESSAGE step.`
        : 'No full prompt snapshot in gen_metadata for this database. Shown below are the active prompt sections, skills, middlewares, and subagents from gen_metadata, plus every injected SYSTEM_MESSAGE step.',
      manifest: mergedManifest,
      sections: [...fullSysSections, ...systemSections].slice(0, 60),
    },
    compactions,
    activeWindow: {
      sinceCompactionIdx: compactions.length ? compactions[compactions.length - 1].stepIdx : null,
      turnCount: activeTurns,
      toolCallCount: activeTools,
      systemInjectionCount: activeSystemCount,
    },
  };
}

// ---- 2. Pi (JSONL + prompt-capture cache) ----
async function inspectPi(nativePath, { nativeSessionId = '', modelId = '', env = process.env } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let sessionId = nativeSessionId || path.basename(nativePath, '.jsonl');
  let model = modelId || '';
  const trajectory = [];
  const compactions = [];
  const systemSections = [];
  const liveWindowItems = [];
  let lastUsage = null;
  let lastCtx = 0;
  let totalCost = 0;
  let lastTriggerLabel = 'Start';
  let activeTurns = 0;
  let activeTools = 0;
  let activeSystemCount = 0;

  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'session') {
      if (rec.id) sessionId = rec.id;
      continue;
    }
    if (rec.type === 'compaction') {
      const summary = String(rec.summary || rec.text || '').trim();
      const cp = {
        idx: compactions.length + 1,
        source: 'pi-compaction',
        beforeTokens: Number(rec.tokensBefore || lastCtx || 0),
        afterTokens: 0,
        ts: rec.timestamp || null,
        summary: clip(summary || 'Pi compacted earlier conversation history.', MAX_SECTION_CHARS),
      };
      compactions.push(cp);
      trajectory.push({
        seq: trajectory.length + 1,
        kind: 'compaction',
        label: 'Pi compacted',
        contextTokens: 0,
        beforeTokens: cp.beforeTokens,
        ts: rec.timestamp || null,
      });
      liveWindowItems.length = 0;
      activeTurns = 0;
      activeTools = 0;
      activeSystemCount = 0;
      if (summary) liveWindowItems.push({ kind: 'compaction', label: 'Pi compaction summary', detail: '', chars: summary.length, preview: summary });
      lastTriggerLabel = 'Post-compaction';
      continue;
    }
    if (rec.type === 'custom_message' || (rec.type === 'custom' && rec.customType)) {
      const txt = typeof rec.content === 'string' ? rec.content : (rec.data ? JSON.stringify(rec.data, null, 2) : '');
      if (txt.trim()) {
        systemSections.push({
          id: `pi-cust-${rec.id || systemSections.length}`,
          title: rec.customType || 'Custom entry',
          badge: rec.type === 'custom_message' ? 'injected message' : 'custom',
          chars: txt.length,
          estTokens: estTokens(txt),
          ts: rec.timestamp || null,
          text: clip(txt, 16000),
        });
        activeSystemCount++;
      }
      continue;
    }
    if (rec.type !== 'message' || !rec.message) continue;
    const m = rec.message;
    if (m.role === 'system') {
      const txt = extractText(m.content);
      if (txt.trim()) {
        systemSections.push({
          id: `pi-sys-${rec.id || systemSections.length}`,
          title: 'System message',
          badge: 'system',
          chars: txt.length,
          estTokens: estTokens(txt),
          ts: rec.timestamp || null,
          text: clip(txt, 16000),
        });
        activeSystemCount++;
      }
    } else if (m.role === 'user') {
      const txt = extractText(m.content);
      lastTriggerLabel = 'User: ' + (brief(txt, 60) || '(attachment)');
      activeTurns++;
      liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
    } else if (m.role === 'toolResult') {
      const txt = extractText(m.content);
      const tName = m.toolName || 'tool';
      lastTriggerLabel = `${tName} result`;
      activeTools++;
      liveWindowItems.push({ kind: 'tool', label: `${tName} output`, detail: m.isError ? 'error' : '', chars: txt.length, preview: txt });
    } else if (m.role === 'assistant') {
      if (m.provider && m.model) model = `${m.provider}/${m.model}`;
      else if (m.model) model = m.model;
      const txt = extractText(m.content);
      if (txt) liveWindowItems.push({ kind: 'assistant', label: 'Assistant reply', detail: brief(txt, 72), chars: txt.length, preview: txt });
      if (m.usage && typeof m.usage === 'object') {
        const u = normalizeUsage(m.usage, { agentId: 'pi', modelId: model, prevContextTokens: lastCtx || null });
        if (u) {
          if (u.cost > 0) totalCost += u.cost;
          if (u.contextTokens > 0) {
            if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
              compactions[compactions.length - 1].afterTokens = u.contextTokens;
            }
            trajectory.push({
              seq: trajectory.length + 1,
              kind: 'call',
              label: lastTriggerLabel,
              contextTokens: u.contextTokens,
              delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
              inputNew: u.inputNew,
              cacheRead: u.cacheRead,
              cacheWrite: u.cacheWrite,
              output: u.output,
              ts: rec.timestamp || null,
            });
            lastCtx = u.contextTokens;
            lastUsage = u;
          }
        }
      }
    }
  }

  // Read prompt-capture.ts wire & pending captures if present!
  const piAgentDir = env.PI_CODING_AGENT_DIR || env.PI_AGENT_DIR || path.join(env.HOME || os.homedir(), '.pi', 'agent');
  const spDir = path.join(piAgentDir, 'cache', 'sysprompt');
  const readCapture = suffix => {
    try {
      const fp = path.join(spDir, `${sessionId}-${suffix}`);
      if (!fs.existsSync(fp)) return null;
      return fs.readFileSync(fp, 'utf8');
    } catch { return null; }
  };
  const wireRaw = readCapture('wire.md');
  const pendingRaw = readCapture('pending.md');
  const wireMetaRaw = readCapture('wire-meta.json');
  let wireMeta = null;
  if (wireMetaRaw) { try { wireMeta = JSON.parse(wireMetaRaw); } catch {} }

  const stripCaptureHdr = txt => String(txt || '').replace(/^<!--[^\n]*-->\n/, '');
  const wireText = wireRaw ? stripCaptureHdr(wireRaw) : '';
  const pendingText = pendingRaw ? stripCaptureHdr(pendingRaw) : '';

  const capturedSections = [];
  if (wireText) {
    capturedSections.push({
      id: 'pi-wire-sysprompt',
      title: 'Wire system prompt (exact payload sent to provider)',
      badge: 'wire',
      chars: wireText.length,
      estTokens: estTokens(wireText),
      text: clip(wireText, MAX_SECTION_CHARS),
    });
  }
  if (pendingText && pendingText !== wireText) {
    capturedSections.push({
      id: 'pi-pending-sysprompt',
      title: 'Pending system prompt (assembled before provider hooks)',
      badge: wireText ? 'pending (differs from wire)' : 'pending',
      chars: pendingText.length,
      estTokens: estTokens(pendingText),
      text: clip(pendingText, MAX_SECTION_CHARS),
    });
  }

  const contextTokens = lastUsage ? lastUsage.contextTokens : 0;
  const contextWindow = (lastUsage && lastUsage.contextWindow) || inferModelContextWindow(model, 'pi');
  return {
    harness: 'pi',
    model: model || 'Pi',
    concreteModel: null,
    contextTokens,
    contextWindow,
    pctUsed: contextWindow > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : null,
    breakdown: buildBreakdown(lastUsage),
    costUsd: Math.round(totalCost * 1e6) / 1e6,
    trajectory: trajectory.slice(-MAX_TRAJECTORY_POINTS),
    heaviestItems: rankHeaviest(liveWindowItems),
    system: {
      fullSystemPromptAvailable: Boolean(wireText || pendingText),
      note: wireText
        ? (wireMeta ? `Exact wire capture from prompt-capture.ts (${wireMeta.messageCount || 0} messages, ${wireMeta.toolCount || 0} tools, ~${estTokens(wireMeta.totalPayloadChars || 0).toLocaleString()} payload tokens).` : 'Exact wire system prompt captured by prompt-capture.ts.')
        : 'No wire system-prompt capture yet for this session — prompt-capture.ts will record it on the next Pi turn.',
      manifest: wireMeta && Array.isArray(wireMeta.toolNames) && wireMeta.toolNames.length
        ? { tools: wireMeta.toolNames }
        : null,
      sections: [...capturedSections, ...systemSections].slice(0, 40),
    },
    compactions,
    activeWindow: {
      sinceCompactionIdx: compactions.length || null,
      turnCount: activeTurns,
      toolCallCount: activeTools,
      systemInjectionCount: activeSystemCount,
    },
  };
}

// ---- 3. Claude Code (JSONL: api-request-shape, api-request-blob, attachment, cost-state) ----
async function inspectClaude(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let model = modelId || '';
  let contextWindow = 0;
  let totalCostUsd = 0;
  const trajectory = [];
  const compactions = [];
  const systemSections = [];
  const seenShapes = new Set();
  const seenBlobs = new Set();
  const attachmentTypes = new Map();
  const liveWindowItems = [];
  let lastUsage = null;
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  let activeTurns = 0;
  let activeTools = 0;
  let activeSystemCount = 0;

  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }

    if (rec.type === 'api-request-shape' && rec.shape && !seenShapes.has(rec.shapeHash || 'default')) {
      seenShapes.add(rec.shapeHash || 'default');
      const sysText = extractText(rec.shape.system);
      if (sysText.trim()) {
        systemSections.push({
          id: `claude-shape-${seenShapes.size}`,
          title: `System prompt (wire shape${seenShapes.size > 1 ? ' #' + seenShapes.size : ''})`,
          badge: 'wire system',
          chars: sysText.length,
          estTokens: estTokens(sysText),
          ts: rec.timestamp || null,
          text: clip(sysText, MAX_SECTION_CHARS),
        });
      }
      continue;
    }

    if (rec.type === 'api-request-blob' && rec.message && !seenBlobs.has(rec.hash || line.slice(0, 40))) {
      seenBlobs.add(rec.hash || line.slice(0, 40));
      const txt = extractText(rec.message.content);
      if (txt.trim() && (txt.includes('<system-reminder>') || rec.message.role === 'system')) {
        systemSections.push({
          id: `claude-blob-${seenBlobs.size}`,
          title: 'Injected instructions / <system-reminder>',
          badge: 'wire blob',
          chars: txt.length,
          estTokens: estTokens(txt),
          text: clip(txt, 16000),
        });
        activeSystemCount++;
      }
      continue;
    }

    if (rec.type === 'attachment' && rec.attachment && rec.attachment.type) {
      const at = String(rec.attachment.type);
      attachmentTypes.set(at, (attachmentTypes.get(at) || 0) + 1);
      if (at === 'instructions' || at === 'session_context' || at === 'mcp_instructions_delta') {
        const txt = JSON.stringify(rec.attachment, null, 2);
        systemSections.push({
          id: `claude-att-${systemSections.length}`,
          title: `Attachment: ${at}`,
          badge: 'attachment',
          chars: txt.length,
          estTokens: estTokens(txt),
          text: clip(txt, 12000),
        });
      }
      continue;
    }

    if (rec.type === 'cost-state') {
      if (Number(rec.totalCostUSD) > 0) totalCostUsd = Number(rec.totalCostUSD);
      if (rec.modelUsage && typeof rec.modelUsage === 'object') {
        for (const [mName, mv] of Object.entries(rec.modelUsage)) {
          if (!model && mName) model = mName;
          if (mv && Number(mv.contextWindow) > 0) contextWindow = Number(mv.contextWindow);
        }
      }
      continue;
    }

    if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      const preTok = Number((rec.compactMetadata && rec.compactMetadata.preTokens) || lastCtx || 0);
      const cp = {
        idx: compactions.length + 1,
        source: 'claude-compact',
        beforeTokens: preTok,
        afterTokens: 0,
        ts: rec.timestamp || null,
        summary: String(rec.summary || 'Claude Code compacted earlier conversation history.'),
      };
      compactions.push(cp);
      trajectory.push({
        seq: trajectory.length + 1,
        kind: 'compaction',
        label: 'Claude Code compacted',
        contextTokens: 0,
        beforeTokens: preTok,
        ts: rec.timestamp || null,
      });
      liveWindowItems.length = 0;
      activeTurns = 0;
      activeTools = 0;
      activeSystemCount = 0;
      lastTriggerLabel = 'Post-compaction';
      continue;
    }

    if (rec.type === 'user' && rec.message) {
      const content = rec.message.content;
      if (rec.isCompactSummary) {
        const sumTxt = extractText(content).trim();
        if (sumTxt && compactions.length) {
          compactions[compactions.length - 1].summary = clip(sumTxt, MAX_SECTION_CHARS);
          liveWindowItems.push({ kind: 'compaction', label: 'Compaction summary', detail: '', chars: sumTxt.length, preview: sumTxt });
        }
        continue;
      }
      if (Array.isArray(content) && content.every(c => c && c.type === 'tool_result')) {
        for (const tr of content) {
          const txt = extractText(tr.content);
          activeTools++;
          lastTriggerLabel = 'Tool result';
          liveWindowItems.push({ kind: 'tool', label: 'Tool result', detail: tr.is_error ? 'error' : '', chars: txt.length, preview: txt });
        }
      } else if (!rec.isMeta) {
        const txt = extractText(content);
        if (txt.trim()) {
          activeTurns++;
          lastTriggerLabel = 'User: ' + brief(txt, 60);
          liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
        }
      }
    } else if (rec.type === 'assistant' && rec.message) {
      const m = rec.message;
      if (m.model) model = m.model;
      const txt = extractText(m.content);
      if (txt) liveWindowItems.push({ kind: 'assistant', label: 'Assistant reply', detail: brief(txt, 72), chars: txt.length, preview: txt });
      if (m.usage && typeof m.usage === 'object') {
        const u = normalizeUsage(m.usage, { agentId: 'claude', modelId: model, contextWindow, prevContextTokens: lastCtx || null });
        if (u && u.contextTokens > 0) {
          if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
            compactions[compactions.length - 1].afterTokens = u.contextTokens;
          }
          trajectory.push({
            seq: trajectory.length + 1,
            kind: 'call',
            label: lastTriggerLabel,
            contextTokens: u.contextTokens,
            delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
            inputNew: u.inputNew,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            output: u.output,
            thinking: u.thinking || 0,
            ts: rec.timestamp || null,
          });
          lastCtx = u.contextTokens;
          lastUsage = u;
        }
      }
    }
  }

  const contextTokens = lastUsage ? lastUsage.contextTokens : 0;
  const effWin = contextWindow || inferModelContextWindow(model, 'claude');
  return {
    harness: 'claude',
    model: model || 'Claude Code',
    concreteModel: null,
    contextTokens,
    contextWindow: effWin,
    pctUsed: effWin > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / effWin) * 100)) : null,
    breakdown: buildBreakdown(lastUsage),
    costUsd: Math.round(totalCostUsd * 1e6) / 1e6,
    trajectory: trajectory.slice(-MAX_TRAJECTORY_POINTS),
    heaviestItems: rankHeaviest(liveWindowItems),
    system: {
      fullSystemPromptAvailable: seenShapes.size > 0,
      note: seenShapes.size > 0
        ? 'Verbatim wire system prompt and injected <system-reminder> blobs read directly from Claude Code’s native JSONL log.'
        : 'No api-request-shape recorded in this Claude Code JSONL file.',
      manifest: attachmentTypes.size
        ? { attachments: [...attachmentTypes.entries()].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)) }
        : null,
      sections: systemSections.slice(0, 40),
    },
    compactions,
    activeWindow: {
      sinceCompactionIdx: compactions.length || null,
      turnCount: activeTurns,
      toolCallCount: activeTools,
      systemInjectionCount: activeSystemCount,
    },
  };
}

// ---- 4. Codex (rollout-*.jsonl) ----
async function inspectCodex(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let model = modelId || '';
  let contextWindow = 0;
  let latestTurnCtx = null;
  const trajectory = [];
  const compactions = [];
  const systemSections = [];
  const liveWindowItems = [];
  let lastUsage = null;
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  let activeTurns = 0;
  let activeTools = 0;
  let activeSystemCount = 0;

  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const p = rec.payload || {};

    if (rec.type === 'session_meta') {
      if (p.model) model = p.model;
      const baseInstr = p.base_instructions && p.base_instructions.text;
      if (typeof baseInstr === 'string' && baseInstr.trim()) {
        systemSections.push({
          id: 'codex-base-instructions',
          title: 'Base instructions (system prompt)',
          badge: 'system',
          chars: baseInstr.length,
          estTokens: estTokens(baseInstr),
          ts: rec.timestamp || null,
          text: clip(baseInstr, MAX_SECTION_CHARS),
        });
      }
      continue;
    }

    if (rec.type === 'turn_context') {
      if (p.model) model = p.model;
      latestTurnCtx = {
        model: p.model || model,
        effort: p.effort || (p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.reasoning_effort) || null,
        approvalPolicy: p.approval_policy || null,
        sandbox: (p.sandbox_policy && p.sandbox_policy.type) || null,
        personality: p.personality || null,
        cwd: p.cwd || null,
      };
      continue;
    }

    if (rec.type === 'compacted' || (rec.type === 'event_msg' && p.type === 'context_compacted')) {
      const cp = {
        idx: compactions.length + 1,
        source: 'codex-compact',
        beforeTokens: lastCtx || 0,
        afterTokens: 0,
        ts: rec.timestamp || null,
        summary: clip(String(p.message || p.summary || 'Codex compacted earlier conversation history.'), MAX_SECTION_CHARS),
      };
      compactions.push(cp);
      trajectory.push({
        seq: trajectory.length + 1,
        kind: 'compaction',
        label: 'Codex compacted',
        contextTokens: 0,
        beforeTokens: cp.beforeTokens,
        ts: rec.timestamp || null,
      });
      liveWindowItems.length = 0;
      activeTurns = 0;
      activeTools = 0;
      activeSystemCount = 0;
      lastTriggerLabel = 'Post-compaction';
      continue;
    }

    if (rec.type === 'event_msg' && p.type === 'token_count' && p.info) {
      const u = normalizeUsage(p.info, { agentId: 'codex', modelId: model, prevContextTokens: lastCtx || null });
      if (u && u.contextWindow) contextWindow = u.contextWindow;
      if (u && u.contextTokens > 0) {
        if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
          compactions[compactions.length - 1].afterTokens = u.contextTokens;
        }
        trajectory.push({
          seq: trajectory.length + 1,
          kind: 'call',
          label: lastTriggerLabel,
          contextTokens: u.contextTokens,
          delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
          inputNew: u.inputNew,
          cacheRead: u.cacheRead,
          output: u.output,
          thinking: u.thinking || 0,
          ts: rec.timestamp || null,
        });
        lastCtx = u.contextTokens;
        lastUsage = u;
      }
      continue;
    }

    if (rec.type === 'response_item') {
      if (p.type === 'message' && (p.role === 'developer' || p.role === 'system')) {
        const txt = extractText(p.content);
        if (txt.trim()) {
          const title = txt.includes('<skills_instructions>') ? 'Skills instructions'
            : txt.includes('<multi_agent_role>') ? 'Multi-agent role'
            : 'Developer instructions';
          systemSections.push({
            id: `codex-dev-${systemSections.length}`,
            title,
            badge: p.role,
            chars: txt.length,
            estTokens: estTokens(txt),
            ts: rec.timestamp || null,
            text: clip(txt, 16000),
          });
          activeSystemCount++;
          liveWindowItems.push({ kind: 'system', label: title, detail: p.role, chars: txt.length, preview: txt });
        }
      } else if (p.type === 'message' && p.role === 'user') {
        const txt = extractText(p.content);
        if (txt.trim()) {
          activeTurns++;
          lastTriggerLabel = 'User: ' + brief(txt, 60);
          liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
        }
      } else if (p.type === 'message' && p.role === 'assistant') {
        const txt = extractText(p.content);
        if (txt.trim()) {
          liveWindowItems.push({ kind: 'assistant', label: 'Assistant reply', detail: brief(txt, 72), chars: txt.length, preview: txt });
        }
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output' || p.type === 'local_shell_call_output') {
        const txt = typeof p.output === 'string' ? p.output : JSON.stringify(p.output || '');
        activeTools++;
        lastTriggerLabel = 'Tool output';
        liveWindowItems.push({ kind: 'tool', label: 'Tool output', detail: p.call_id ? String(p.call_id).slice(0, 16) : '', chars: txt.length, preview: txt });
      }
    }
  }

  const contextTokens = lastUsage ? lastUsage.contextTokens : 0;
  const effWin = contextWindow || inferModelContextWindow(model, 'codex');
  return {
    harness: 'codex',
    model: model || 'Codex',
    concreteModel: null,
    contextTokens,
    contextWindow: effWin,
    pctUsed: effWin > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / effWin) * 100)) : null,
    breakdown: buildBreakdown(lastUsage),
    costUsd: 0,
    trajectory: trajectory.slice(-MAX_TRAJECTORY_POINTS),
    heaviestItems: rankHeaviest(liveWindowItems),
    system: {
      fullSystemPromptAvailable: systemSections.length > 0,
      note: 'Base system prompt and developer instructions read directly from Codex’s native rollout JSONL.',
      manifest: latestTurnCtx
        ? { turnContext: Object.entries(latestTurnCtx).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`) }
        : null,
      sections: systemSections.slice(0, 40),
    },
    compactions,
    activeWindow: {
      sinceCompactionIdx: compactions.length || null,
      turnCount: activeTurns,
      toolCallCount: activeTools,
      systemInjectionCount: activeSystemCount,
    },
  };
}

// ---- 5. Muse Code (session.jsonl: base_instructions, context_block_diagnostic, model_input_trace_recorded) ----
async function inspectMuse(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let model = modelId || '';
  const trajectory = [];
  const compactions = [];
  const systemSections = [];
  const contextBlocks = new Map();
  let latestLanes = null;
  const liveWindowItems = [];
  let lastUsage = null;
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  let activeTurns = 0;
  let activeTools = 0;
  let seenBaseInstr = false;

  const processRecord = rec => {
    if (!rec || typeof rec !== 'object') return;
    const p = rec.payload || {};
    const type = rec.payload_type;
    if (type === 'runtime.session.metadata' && p.record && p.record.model_id) model = p.record.model_id;
    if (type === 'run.model.configured' && p.record && p.record.model_id) model = p.record.model_id;
    if (type === 'runtime.user_intent.accepted' && (!p.surface || p.surface === 'main')) {
      const blocks = Array.isArray(p.refill_blocks) ? p.refill_blocks : [];
      const txt = blocks.filter(b => b && b.kind === 'text').map(b => b.text).join('\n');
      if (txt.trim()) {
        activeTurns++;
        lastTriggerLabel = 'User: ' + brief(txt, 60);
        liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
      }
      return;
    }
    if (type !== 'runtime.session' || !p.event) return;
    const ev = p.event;
    if (ev.kind === 'model_request_configured' && typeof ev.base_instructions === 'string' && !seenBaseInstr) {
      seenBaseInstr = true;
      systemSections.push({
        id: 'muse-base-instructions',
        title: 'Base instructions (system prompt)',
        badge: 'system',
        chars: ev.base_instructions.length,
        estTokens: estTokens(ev.base_instructions),
        text: clip(ev.base_instructions, MAX_SECTION_CHARS),
      });
    } else if (ev.kind === 'context_block_diagnostic' && ev.block_id) {
      contextBlocks.set(ev.block_id, {
        id: ev.block_id,
        source: ev.source || ev.block_id,
        bytes: Number(ev.text_bytes || 0),
        lifecycle: ev.lifecycle || '',
        message: ev.message || '',
      });
    } else if (ev.kind === 'model_input_trace_recorded' && ev.bounded && Array.isArray(ev.bounded.aggregates)) {
      latestLanes = ev.bounded.aggregates.map(a => ({
        lane: (a.logical_lane && a.logical_lane.value) || 'lane',
        destination: (a.provider_wire_destination && a.provider_wire_destination.value) || '',
        source: (a.source && a.source.value) || '',
        bytes: Number(a.byte_count || 0),
        estTokens: estTokens(Number(a.byte_count || 0)),
      }));
    } else if (ev.kind === 'tool_result_batch_committed') {
      for (const r of ev.results || []) {
        const txt = String((r && r.text) || '');
        activeTools++;
        lastTriggerLabel = 'Tool result';
        liveWindowItems.push({ kind: 'tool', label: 'Tool result', detail: '', chars: txt.length, preview: txt });
      }
    } else if (ev.kind === 'assistant_message_committed' && typeof ev.text === 'string' && ev.text.trim()) {
      liveWindowItems.push({ kind: 'assistant', label: 'Assistant reply', detail: brief(ev.text, 72), chars: ev.text.length, preview: ev.text });
    } else if (ev.kind === 'model_completed') {
      if (ev.model) model = ev.model;
      const u = normalizeUsage(ev.usage, { agentId: 'muse', modelId: model, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        trajectory.push({
          seq: trajectory.length + 1,
          kind: 'call',
          label: lastTriggerLabel,
          contextTokens: u.contextTokens,
          delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
          inputNew: u.inputNew,
          cacheRead: u.cacheRead,
          output: u.output,
          thinking: u.thinking || 0,
        });
        lastCtx = u.contextTokens;
        lastUsage = u;
      }
    }
  };

  for (const line of lines) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.retained_frame && Array.isArray(d.children)) {
      for (const c of d.children) {
        try { processRecord(JSON.parse(c.record_json)); } catch {}
      }
    } else {
      processRecord(d);
    }
  }

  if (contextBlocks.size) {
    const summaryText = [...contextBlocks.values()]
      .map(b => `- ${b.id} (${b.source}, ${b.lifecycle || 'session'}): ${b.bytes.toLocaleString()} bytes (~${estTokens(b.bytes).toLocaleString()} tok)`)
      .join('\n');
    systemSections.push({
      id: 'muse-context-blocks',
      title: `Context blocks loaded (${contextBlocks.size})`,
      badge: 'diagnostics',
      chars: summaryText.length,
      estTokens: [...contextBlocks.values()].reduce((s, b) => s + estTokens(b.bytes), 0),
      text: summaryText,
    });
  }

  const contextTokens = lastUsage ? lastUsage.contextTokens : 0;
  const contextWindow = inferModelContextWindow(model, 'muse');
  return {
    harness: 'muse',
    model: model || 'Muse Code',
    concreteModel: null,
    contextTokens,
    contextWindow,
    pctUsed: contextWindow > 0 && contextTokens > 0 ? Math.min(100, Math.round((contextTokens / contextWindow) * 100)) : null,
    breakdown: buildBreakdown(lastUsage),
    costUsd: 0,
    trajectory: trajectory.slice(-MAX_TRAJECTORY_POINTS),
    heaviestItems: rankHeaviest(liveWindowItems),
    system: {
      fullSystemPromptAvailable: seenBaseInstr,
      note: 'Base instructions, context-block diagnostics, and per-lane input byte traces read directly from Muse’s session.jsonl.',
      manifest: latestLanes ? { lanes: latestLanes } : null,
      sections: systemSections,
    },
    compactions,
    activeWindow: {
      sinceCompactionIdx: null,
      turnCount: activeTurns,
      toolCallCount: activeTools,
      systemInjectionCount: contextBlocks.size,
    },
  };
}

// ---- Fallback / Overlay from MasterNotebook active path ----
function summarizeNotebook(notebookNodes = [], { harness = '', modelId = '' } = {}) {
  const nodes = Array.isArray(notebookNodes) ? notebookNodes : [];
  const attachedParts = [];
  const handoffs = [];
  const compactions = [];
  const trajectory = [];
  const liveWindowItems = [];
  let lastUsage = null;
  let lastCtx = 0;
  let totalCost = 0;
  let activeTurns = 0;
  let activeTools = 0;

  for (const n of nodes) {
    if (!n) continue;
    if (n.kind === 'compact') {
      const sum = String(n.text || '');
      compactions.push({
        idx: compactions.length + 1,
        source: 'chattering-compact',
        beforeTokens: lastCtx || 0,
        afterTokens: 0,
        ts: n.createdAt || null,
        summary: clip(sum, MAX_SECTION_CHARS),
      });
      liveWindowItems.length = 0;
      activeTurns = 0;
      activeTools = 0;
      if (sum) liveWindowItems.push({ kind: 'compaction', label: 'Chattering /compact summary', detail: '', chars: sum.length, preview: sum });
      continue;
    }
    if (n.kind === 'user') {
      activeTurns++;
      const txt = String(n.text || '');
      if (txt) liveWindowItems.push({ kind: 'user', label: 'User message', detail: brief(txt, 72), chars: txt.length, preview: txt });
      for (const p of n.parts || []) {
        if (!p || p.kind === 'image') continue;
        const pTxt = String(p.text || '');
        attachedParts.push({
          kind: p.kind,
          label: p.label || p.path || p.kind,
          chars: pTxt.length,
          estTokens: estTokens(pTxt),
          nodeId: n.id,
          preview: brief(pTxt, 160),
        });
        if (pTxt) {
          liveWindowItems.push({ kind: 'attachment', label: `${p.kind}: ${p.label || p.path || 'attachment'}`, detail: '', chars: pTxt.length, preview: pTxt });
        }
      }
    } else if (n.kind === 'assistant' || n.kind === 'merge') {
      if (n.handoffReceipt && n.handoffReceipt.summary) {
        handoffs.push({
          nodeId: n.id,
          agentId: n.agentId || '',
          modelLabel: n.modelLabel || n.modelId || '',
          summary: n.handoffReceipt.summary,
          nativeFork: Boolean(n.handoffReceipt.nativeFork),
          carriedTurns: n.handoffReceipt.carriedTurns || 0,
          carriedChars: n.handoffReceipt.carriedChars || 0,
          omissions: n.handoffReceipt.omissions || [],
          preview: n.handoffReceipt.preview || '',
        });
      }
      for (const b of n.blocks || []) {
        if (!b) continue;
        if (b.kind === 'tool') {
          activeTools++;
          const out = String(b.output || '');
          if (out) liveWindowItems.push({ kind: 'tool', label: `${b.name || 'tool'}${b.summary ? ': ' + brief(b.summary, 48) : ''}`, detail: b.isError ? 'error' : '', chars: out.length, preview: out });
        } else if (b.kind === 'compaction') {
          compactions.push({
            idx: compactions.length + 1,
            source: b.source || 'native-compact',
            beforeTokens: Number(b.beforeTokens || 0),
            afterTokens: Number(b.afterTokens || 0),
            ts: n.updatedAt || null,
            summary: clip(b.summary || '', MAX_SECTION_CHARS),
            preservedUserCount: b.preservedUserCount || 0,
          });
          liveWindowItems.length = 0;
          activeTurns = 0;
          activeTools = 0;
        }
      }
      const txt = String(n.text || '');
      if (txt) liveWindowItems.push({ kind: 'assistant', label: n.modelLabel || 'Assistant reply', detail: brief(txt, 72), chars: txt.length, preview: txt });
      if (n.usage) {
        const u = normalizeUsage(n.usage, { agentId: n.agentId || harness, modelId: n.modelId || modelId, prevContextTokens: lastCtx || null });
        if (u) {
          if (u.cost > 0) totalCost += u.cost;
          if (u.contextTokens > 0 && !u.isCumulative) {
            trajectory.push({
              seq: trajectory.length + 1,
              kind: 'turn',
              label: n.modelLabel || n.agentId || 'Turn',
              contextTokens: u.contextTokens,
              delta: u.contextDelta != null ? u.contextDelta : (lastCtx > 0 ? u.contextTokens - lastCtx : u.contextTokens),
              inputNew: u.inputNew,
              cacheRead: u.cacheRead,
              cacheWrite: u.cacheWrite,
              output: u.output,
              thinking: u.thinking || 0,
              ts: n.finishedAt || n.updatedAt || null,
            });
            lastCtx = u.contextTokens;
            lastUsage = u;
          }
        }
      }
    }
  }

  return {
    attachedParts,
    handoffs,
    compactions,
    trajectory,
    heaviestItems: rankHeaviest(liveWindowItems),
    lastUsage,
    totalCost: Math.round(totalCost * 1e6) / 1e6,
    activeTurns,
    activeTools,
  };
}

async function inspectConversationContext({
  harness = '',
  nativeSessionId = '',
  nativeSessionPath = '',
  modelId = '',
  modeKey = '',
  modeLabel = '',
  modeInstructions = '',
  notebookNodes = [],
  env = process.env,
} = {}) {
  const h = String(harness || '').toLowerCase();
  let nativeReport = null;
  try {
    if (h === 'agy') nativeReport = inspectAgy(nativeSessionPath, { modelId });
    else if (h === 'pi') nativeReport = await inspectPi(nativeSessionPath, { nativeSessionId, modelId, env });
    else if (h === 'claude') nativeReport = await inspectClaude(nativeSessionPath, { modelId });
    else if (h === 'codex') nativeReport = await inspectCodex(nativeSessionPath, { modelId });
    else if (h === 'muse') nativeReport = await inspectMuse(nativeSessionPath, { modelId });
  } catch (e) {
    nativeReport = { _error: e.message };
  }

  const nb = summarizeNotebook(notebookNodes, { harness: h, modelId });
  const base = (nativeReport && !nativeReport._error) ? nativeReport : {
    harness: h || 'v2',
    model: modelId || h || 'Conversation',
    concreteModel: null,
    contextTokens: nb.lastUsage ? nb.lastUsage.contextTokens : 0,
    contextWindow: (nb.lastUsage && nb.lastUsage.contextWindow) || inferModelContextWindow(modelId, h),
    pctUsed: null,
    breakdown: buildBreakdown(nb.lastUsage),
    costUsd: nb.totalCost,
    trajectory: nb.trajectory,
    heaviestItems: nb.heaviestItems,
    system: {
      fullSystemPromptAvailable: false,
      note: nativeReport && nativeReport._error
        ? `Could not read native session log (${nativeReport._error}). Showing MasterNotebook view.`
        : 'No native session file bound yet — showing MasterNotebook context view.',
      manifest: null,
      sections: [],
    },
    compactions: nb.compactions,
    activeWindow: {
      sinceCompactionIdx: null,
      turnCount: nb.activeTurns,
      toolCallCount: nb.activeTools,
      systemInjectionCount: 0,
    },
  };

  if (base.pctUsed == null && base.contextWindow > 0 && base.contextTokens > 0) {
    base.pctUsed = Math.min(100, Math.round((base.contextTokens / base.contextWindow) * 100));
  }
  if (!base.costUsd && nb.totalCost > 0) base.costUsd = nb.totalCost;

  // Always include Chattering prompt mode instructions if active on this conversation
  if (modeKey && modeInstructions) {
    const alreadyHasMode = (base.system.sections || []).some(s => s && s.id === 'chattering-active-mode');
    if (!alreadyHasMode) {
      base.system.sections = [
        {
          id: 'chattering-active-mode',
          title: `Active prompt mode: ${modeLabel || modeKey}`,
          badge: 'chattering mode',
          chars: modeInstructions.length,
          estTokens: estTokens(modeInstructions),
          text: clip(modeInstructions, 16000),
        },
        ...(base.system.sections || []),
      ];
    }
  }

  // Merge Chattering /compact nodes if not already represented
  const chatteringCompacts = nb.compactions.filter(c => c.source === 'chattering-compact');
  if (chatteringCompacts.length && base.compactions !== nb.compactions) {
    base.compactions = [...(base.compactions || []), ...chatteringCompacts];
  }

  base.activeWindow = {
    ...(base.activeWindow || {}),
    attachedParts: nb.attachedParts,
    handoffs: nb.handoffs,
  };
  base.nativeSessionPath = nativeSessionPath || null;
  base.nativeSessionId = nativeSessionId || null;
  return base;
}

module.exports = {
  inspectConversationContext,
  inspectAgy,
  inspectPi,
  inspectClaude,
  inspectCodex,
  inspectMuse,
};
