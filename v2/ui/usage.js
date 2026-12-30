// Shared browser-side canonical usage parser & formatter for Chattering v2.
// Handles both newly normalized `node.usage` objects and legacy raw payloads
// already stored in MasterNotebook across all 5 harnesses (Agy, Pi, Claude, Codex, Muse).

import { findMatchingModel } from './state.js';

export function fmtTokens(n, upper = true) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(num >= 100_000 ? 0 : 1).replace(/\.0$/, '') + (upper ? 'K' : 'k');
  return String(Math.round(num));
}

export function fmtDelta(n, upper = true) {
  const num = Number(n);
  if (!Number.isFinite(num) || num === 0) return '';
  const sign = num > 0 ? '+' : '−';
  return sign + fmtTokens(Math.abs(num), upper);
}

export function inferClientContextWindow(store, modelId = '', agentId = '') {
  const targets = (store && store.selectedTargets) || [];
  const t = targets[0];
  const ag = String(agentId || (t && t.agentId) || '').toLowerCase();
  const want = String(modelId || (t && t.modelId) || '').toLowerCase();

  if (store && Array.isArray(store.agents)) {
    const conn = store.agents.find(c =>
      c && c.agentId === (agentId || (t && t.agentId))
      && (!t || !agentId || (c.account || 'default') === (t.accountId || 'default'))
    );
    const m = conn && Array.isArray(conn.models)
      ? findMatchingModel(conn.models, modelId || (t && t.modelId))
      : null;
    if (m && Number(m.contextWindow) > 0) return Number(m.contextWindow);
  }

  if (ag === 'agy') {
    if (/flash/.test(want)) return 256_000;
    if (/gemini-4|neon|carbon|argon|hydrogen/.test(want)) return 512_000;
    if (/claude|opus|sonnet/.test(want)) return 200_000;
    if (/gpt-oss/.test(want)) return 128_000;
  }
  if (/gemini/.test(want)) return 1_000_000;
  if (/gpt-5|gpt-6|astra|codex/.test(want)) return 258_400;
  if (/claude|opus|sonnet|haiku|fable/.test(want)) return 200_000;
  if (/o1|o3|o4/.test(want)) return 200_000;
  if (/muse/.test(want)) return 200_000;
  return 0;
}

function posInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function costNum(raw) {
  if (raw == null) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw === 'object') {
    const n = Number(raw.total ?? raw.totalUsd ?? raw.totalCostUSD ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function parseClientUsage(raw, { agentId = '', modelId = '', contextWindow = 0 } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const ag = String(agentId || '').toLowerCase();

  let contextTokens = 0;
  let inputNew = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let thinking = 0;
  let win = posInt(contextWindow || raw.contextWindow || raw.modelContextWindow || raw.model_context_window);
  const cost = costNum(raw.cost) || costNum(raw.total_cost_usd) || costNum(raw.totalCostUSD);
  let isCumulative = Boolean(raw.isCumulative);
  const compacted = Boolean(raw.compacted);
  const contextDelta = typeof raw.contextDelta === 'number' && Number.isFinite(raw.contextDelta)
    ? Math.round(raw.contextDelta)
    : null;

  if (typeof raw.contextTokens === 'number' && Number.isFinite(raw.contextTokens) && (raw.contextTokens > 0 || raw.output > 0 || raw.isCumulative)) {
    contextTokens = posInt(raw.contextTokens);
    inputNew = posInt(raw.inputNew);
    cacheRead = posInt(raw.cacheRead);
    cacheWrite = posInt(raw.cacheWrite);
    output = posInt(raw.output);
    thinking = posInt(raw.thinking);
    if (!inputNew && contextTokens > 0) inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
  } else if (raw.last && typeof raw.last === 'object') {
    const l = raw.last;
    const lastIn = posInt(l.inputTokens ?? l.input_tokens);
    cacheRead = posInt(l.cachedInputTokens ?? l.cached_input_tokens ?? l.cacheRead);
    cacheWrite = posInt(l.cacheWriteInputTokens ?? l.cache_write_input_tokens ?? l.cacheWrite);
    output = posInt(l.outputTokens ?? l.output_tokens);
    thinking = posInt(l.reasoningOutputTokens ?? l.reasoning_output_tokens);
    contextTokens = lastIn || posInt(l.totalTokens ?? l.total_tokens);
    inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
  } else if (ag === 'muse' || raw.promptTokens !== undefined || raw.cached_tokens !== undefined) {
    contextTokens = posInt(raw.promptTokens ?? raw.input ?? raw.inputTokens ?? raw.input_tokens);
    cacheRead = posInt(raw.cacheRead ?? raw.cache_read_tokens ?? raw.cached_tokens);
    cacheWrite = posInt(raw.cacheWrite ?? raw.cache_write_tokens);
    output = posInt(raw.output ?? raw.outputTokens ?? raw.output_tokens);
    thinking = posInt(raw.thinking ?? raw.reasoning_tokens ?? raw.reasoningTokens);
    inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
  } else if (ag === 'agy' && ('input_tokens' in raw || 'cache_read_tokens' in raw)) {
    const rawIn = posInt(raw.input_tokens);
    const rawCache = posInt(raw.cache_read_tokens);
    output = posInt(raw.output_tokens);
    thinking = posInt(raw.thinking_tokens);
    const estWin = win || (/flash/i.test(modelId) ? 256_000 : 512_000);
    if (rawIn + rawCache > estWin * 1.15) {
      isCumulative = true;
      inputNew = rawIn;
      cacheRead = rawCache;
      contextTokens = 0;
    } else {
      inputNew = rawIn;
      cacheRead = rawCache;
      contextTokens = rawIn + rawCache;
    }
  } else {
    inputNew = posInt(raw.input ?? raw.inputTokens ?? raw.input_tokens);
    cacheRead = posInt(raw.cacheRead ?? raw.cache_read_input_tokens ?? raw.cache_read_tokens);
    cacheWrite = posInt(raw.cacheWrite ?? raw.cache_creation_input_tokens ?? raw.cache_write_tokens);
    output = posInt(raw.output ?? raw.outputTokens ?? raw.output_tokens);
    thinking = posInt(raw.thinking ?? raw.thinking_tokens ?? (raw.output_tokens_details && raw.output_tokens_details.thinking_tokens));
    contextTokens = inputNew + cacheRead + cacheWrite;
    if (!contextTokens) {
      const tot = posInt(raw.totalTokens ?? raw.total_tokens);
      if (tot > output) contextTokens = tot - output;
    }
  }

  if (!contextTokens && !output && !cost && !isCumulative) return null;
  const cacheHitPct = contextTokens > 0 && cacheRead > 0
    ? Math.min(100, Math.round((cacheRead / contextTokens) * 100))
    : 0;
  return {
    contextTokens,
    contextWindow: win,
    inputNew,
    cacheRead,
    cacheWrite,
    output,
    thinking,
    cost,
    contextDelta,
    compacted,
    isCumulative,
    cacheHitPct,
  };
}

export function formatTurnUsage(raw, { agentId = '', modelId = '', prevContextTokens = null, hasVisibleThinking = null } = {}) {
  const u = parseClientUsage(raw, { agentId, modelId });
  if (!u) return { text: '', title: '', parsed: null };
  const parts = [];
  if (u.contextTokens > 0) {
    const delta = u.contextDelta != null
      ? u.contextDelta
      : (typeof prevContextTokens === 'number' && prevContextTokens > 0 ? u.contextTokens - prevContextTokens : null);
    const deltaStr = delta ? ` (${fmtDelta(delta, false)})` : '';
    parts.push(`ctx ${fmtTokens(u.contextTokens, false)}${deltaStr}`);
    if (u.cacheHitPct >= 5) parts.push(`${u.cacheHitPct}% cached`);
  } else if (u.isCumulative) {
    parts.push('inspect ctx');
  }
  if (u.output > 0) parts.push(`${fmtTokens(u.output, false)} out`);
  if (u.thinking > 0 && hasVisibleThinking === false) {
    parts.push(`${fmtTokens(u.thinking, false)} thought (hidden)`);
  }
  if (u.cost > 0) parts.push(`$${u.cost >= 0.1 ? u.cost.toFixed(2) : u.cost.toFixed(3)}`);

  const tipParts = [];
  if (u.contextTokens > 0) {
    tipParts.push(`Context: ${u.contextTokens.toLocaleString()} tokens` + (u.contextWindow ? ` of ${u.contextWindow.toLocaleString()}` : ''));
    if (u.cacheRead > 0) tipParts.push(`Cache read: ${u.cacheRead.toLocaleString()} (${u.cacheHitPct}%) · New input: ${u.inputNew.toLocaleString()}`);
    if (u.cacheWrite > 0) tipParts.push(`Cache write: ${u.cacheWrite.toLocaleString()}`);
  } else if (u.isCumulative) {
    tipParts.push('Legacy cumulative usage record — click to inspect exact per-step context from the session database.');
  }
  if (u.output > 0) tipParts.push(`Output: ${u.output.toLocaleString()}` + (u.thinking > 0 ? ` (${u.thinking.toLocaleString()} thinking)` : ''));
  if (u.thinking > 0 && hasVisibleThinking === false) {
    tipParts.push(`Reasoning: ${u.thinking.toLocaleString()} tokens spent, kept hidden/encrypted by provider`);
  }
  tipParts.push('Click to open Context Inspector');

  return { text: parts.join(' · '), title: tipParts.join('\n'), parsed: u };
}
