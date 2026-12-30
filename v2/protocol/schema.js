'use strict';
// Canonical Chattering v2 domain types, capability contracts, effort mapping,
// and display-event definitions. Zero I/O, zero vendor imports.

const ACCESS_MODES = Object.freeze([
  { id: 'look', label: 'Just look', short: 'Look', description: 'Read-only sandbox: the AI can inspect files and run read-only checks, never change files.' },
  { id: 'ask', label: 'Ask me first', short: 'Ask', description: 'The AI pauses and shows a clickable Allow/Deny card right in chat before editing or running commands.' },
  { id: 'full', label: 'Full access', short: 'Full', description: 'The AI can edit files and run commands directly in the workspace without stopping to ask.' },
]);

const EFFORT_LEVELS = Object.freeze([
  { id: 'quick', label: 'Quick', native: ['low', 'minimal', 'off'] },
  { id: 'normal', label: 'Normal', native: ['medium', 'normal'] },
  { id: 'deep', label: 'Deep', native: ['high'] },
  { id: 'max', label: 'Max', native: ['xhigh', 'max', 'ultra'] },
]);

const ACCESS_IDS = new Set(ACCESS_MODES.map(m => m.id));
const EFFORT_IDS = new Set(EFFORT_LEVELS.map(e => e.id));

const NODE_KINDS = new Set(['user', 'assistant', 'merge', 'system']);
const NODE_STATUSES = new Set([
  'queued', 'running', 'waiting_approval', 'completed', 'incomplete', 'cancelled', 'failed',
]);

// Shared executionTarget contract across local Hands, standardized cloud
// project environments (design/121), and networked remote nodes.
const EXECUTION_TARGET_KINDS = Object.freeze(['local', 'project-env', 'remote-node']);
const EXECUTION_TARGET_KIND_SET = new Set(EXECUTION_TARGET_KINDS);

function normalizeExecutionTarget(raw, { strict = false } = {}) {
  if (raw == null || raw === '') return { kind: 'local' };
  if (typeof raw === 'string') {
    const kind = raw.trim().toLowerCase();
    if (kind === 'local') return { kind: 'local' };
    if (kind === 'project-env') return { kind: 'project-env' };
    if (strict) throw Object.assign(new Error(`Invalid executionTarget: ${raw}`), { status: 400, code: 'INVALID_EXECUTION_TARGET' });
    return { kind: 'local' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw Object.assign(new Error('executionTarget must be an object.'), { status: 400, code: 'INVALID_EXECUTION_TARGET' });
    return { kind: 'local' };
  }
  const kind = String(raw.kind || 'local').trim().toLowerCase();
  if (!EXECUTION_TARGET_KIND_SET.has(kind)) {
    if (strict) {
      throw Object.assign(
        new Error(`Unsupported executionTarget.kind "${kind}". Expected one of: ${EXECUTION_TARGET_KINDS.join(', ')}.`),
        { status: 400, code: 'INVALID_EXECUTION_TARGET' }
      );
    }
    return { kind: 'local' };
  }
  if (kind === 'local') return { kind: 'local' };
  if (kind === 'project-env') {
    const out = { kind: 'project-env' };
    const envId = raw.envId != null ? String(raw.envId).trim() : '';
    const workspaceId = raw.workspaceId != null ? String(raw.workspaceId).trim() : '';
    const projectPath = raw.projectPath != null ? String(raw.projectPath).trim() : '';
    if (envId) out.envId = envId.slice(0, 160);
    if (workspaceId) out.workspaceId = workspaceId.slice(0, 120);
    if (projectPath) out.projectPath = projectPath.slice(0, 1024);
    return out;
  }
  // kind === 'remote-node'
  const nodeId = raw.nodeId != null ? String(raw.nodeId).trim() : '';
  if (!nodeId && strict) {
    throw Object.assign(new Error('executionTarget.nodeId is required when kind is "remote-node".'), { status: 400, code: 'INVALID_EXECUTION_TARGET' });
  }
  const out = { kind: 'remote-node', nodeId: nodeId.slice(0, 160) };
  const cwd = raw.cwd != null ? String(raw.cwd).trim() : '';
  if (cwd) out.cwd = cwd.slice(0, 1024);
  return out;
}

// Map a unified effort id ('quick'|'normal'|'deep'|'max') to the closest
// native effort supported by a model/agent, or null if unsupported.
function mapEffortToNative(unifiedEffort, supportedNative) {
  if (!Array.isArray(supportedNative) || !supportedNative.length) return null;
  const normalized = supportedNative.map(s => String(s).toLowerCase());
  const raw = String(unifiedEffort || '').toLowerCase();
  if (normalized.includes(raw)) return supportedNative[normalized.indexOf(raw)];
  const entry = EFFORT_LEVELS.find(e => e.id === raw);
  if (entry) {
    for (const candidate of entry.native) {
      const idx = normalized.indexOf(candidate);
      if (idx >= 0) return supportedNative[idx];
    }
  }
  // Nearest sensible fallback within supportedNative (ordered low -> max)
  if (raw === 'max') return supportedNative[supportedNative.length - 1];
  if (raw === 'quick') return supportedNative[0];
  if (raw === 'deep') return supportedNative[Math.min(supportedNative.length - 1, Math.max(0, supportedNative.length - 2))];
  return supportedNative[Math.floor(supportedNative.length / 2)];
}

// Map a native effort string back to a unified effort id.
function mapNativeToUnifiedEffort(nativeEffort) {
  const n = String(nativeEffort || '').toLowerCase();
  for (const e of EFFORT_LEVELS) {
    if (e.id === n || e.native.includes(n)) return e.id;
  }
  return 'normal';
}

function capabilitySupported(evidence = 'v2') {
  return { state: 'supported', evidence };
}

function capabilityUnsupported(reason, evidence = 'v2') {
  return { state: 'unsupported', reason: String(reason || 'Not supported by this agent.'), evidence };
}

function capabilityBlocked(reason, evidence = 'v2') {
  return { state: 'blocked', reason: String(reason || 'Blocked by policy or environment.'), evidence };
}

// A gateway may return a web page instead of a provider error. Never show
// its markup, client address, or arbitrary page text as a run diagnostic.
function providerErrorText(value) {
  const text = String(value || '');
  const page = text.search(/<!doctype\s+html\b|<html\b|<body\b/i);
  if (page < 0) return text;
  const code = text.match(/(?:cf-error-|error reference number:\s*)([45]\d\d)\b/i)?.[1]
    || text.slice(0, page).match(/\b([45]\d\d)\b/)?.[1]
    || text.match(/<(?:title|h1)\b[^>]*>\s*([45]\d\d)\b/i)?.[1]
    || (/gateway time[ -]?out/i.test(text) ? '504' : '');
  const ray = text.match(/\bRay ID:\s*([a-f0-9]{16,32})\b/i)?.[1];
  const message = code === '504' ? 'The model service timed out (HTTP 504).'
    : `The model service returned an error page${code ? ` (HTTP ${code})` : ''}.`;
  return message + (ray ? ` Cloudflare Ray ID: ${ray}` : '');
}

function normalizeTextForDisplay(text) {
  return String(text == null ? '' : text).replace(/\r\n/g, '\n');
}

// Conservative fallback context windows when a harness does not report its
// exact window (e.g., Antigravity gen_metadata / Codex modelContextWindow /
// Pi --list-models / Claude modelUsage).
function inferModelContextWindow(modelId = '', agentId = '') {
  const want = String(modelId || '').toLowerCase();
  const ag = String(agentId || '').toLowerCase();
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

function numOrZero(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function costOf(raw) {
  if (raw == null) return 0;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw > 0 ? raw : 0;
  if (typeof raw === 'object') {
    const t = Number(raw.total ?? raw.totalUsd ?? raw.totalCostUSD ?? 0);
    return Number.isFinite(t) && t > 0 ? t : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// Normalize usage payloads from ALL 5 harnesses (live RPC/stream-json, native
// disk logs, and legacy rows in MasterNotebook) into ONE canonical shape:
//   {
//     contextTokens,      // actual context window fill on the LATEST model call
//     contextWindow,      // real ceiling reported by the harness (0 if unknown)
//     input,              // alias of contextTokens (backwards compat)
//     inputNew,           // uncached new input tokens on latest call
//     cacheRead,          // cached prefix tokens read on latest call
//     cacheWrite,         // cache-creation tokens on latest call
//     output,             // output tokens on latest call (or turn if only turn total exists)
//     thinking,           // reasoning/thinking tokens if reported
//     cost,               // numeric USD cost (0 when unknown / subscription)
//     contextDelta,       // change vs previous turn/call contextTokens (if known)
//     compacted,          // true if native compaction occurred during this turn
//     isCumulative,       // true ONLY for legacy cumulative-only blobs (e.g. old agy result.usage)
//     source,             // origin tag for diagnostics
//     calls,              // optional per-model-call context curve
//   }
function normalizeUsage(raw, {
  agentId = '',
  modelId = '',
  contextWindow = 0,
  prevContextTokens = null,
  source = null,
} = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const ag = String(agentId || '').toLowerCase();

  let contextTokens = 0;
  let inputNew = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let output = 0;
  let thinking = 0;
  let win = numOrZero(contextWindow || raw.contextWindow || raw.modelContextWindow || raw.model_context_window);
  let cost = costOf(raw.cost) || costOf(raw.total_cost_usd) || costOf(raw.totalCostUSD);
  let isCumulative = Boolean(raw.isCumulative);
  let turnInputTotal = numOrZero(raw.turnInputTotal);
  let turnOutputTotal = numOrZero(raw.turnOutputTotal);
  const compacted = Boolean(raw.compacted);
  const calls = Array.isArray(raw.calls) ? raw.calls : null;

  // 1. Already canonical shape (has explicit contextTokens)
  if (typeof raw.contextTokens === 'number' && Number.isFinite(raw.contextTokens) && raw.contextTokens >= 0 && (raw.contextTokens > 0 || raw.output > 0 || raw.isCumulative)) {
    contextTokens = numOrZero(raw.contextTokens);
    inputNew = numOrZero(raw.inputNew);
    cacheRead = numOrZero(raw.cacheRead);
    cacheWrite = numOrZero(raw.cacheWrite);
    output = numOrZero(raw.output);
    thinking = numOrZero(raw.thinking);
    if (!inputNew && contextTokens > 0) inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
  }
  // 2. Codex nested shape ({ last: { inputTokens, cachedInputTokens, outputTokens, ... }, total: {...}, modelContextWindow })
  else if (raw.last && typeof raw.last === 'object') {
    const l = raw.last;
    const t = raw.total && typeof raw.total === 'object' ? raw.total : null;
    // In Codex, `last.inputTokens` ALREADY includes `cachedInputTokens`.
    const lastIn = numOrZero(l.inputTokens ?? l.input_tokens);
    cacheRead = numOrZero(l.cachedInputTokens ?? l.cached_input_tokens ?? l.cacheRead);
    cacheWrite = numOrZero(l.cacheWriteInputTokens ?? l.cache_write_input_tokens ?? l.cacheWrite);
    output = numOrZero(l.outputTokens ?? l.output_tokens);
    thinking = numOrZero(l.reasoningOutputTokens ?? l.reasoning_output_tokens);
    contextTokens = lastIn || numOrZero(l.totalTokens ?? l.total_tokens);
    inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
    if (t) {
      turnInputTotal = numOrZero(t.inputTokens ?? t.input_tokens);
      turnOutputTotal = numOrZero(t.outputTokens ?? t.output_tokens);
    }
  }
  // 3. Codex rollout flat `last_token_usage`
  else if (raw.last_token_usage && typeof raw.last_token_usage === 'object') {
    return normalizeUsage({
      last: raw.last_token_usage,
      total: raw.total_token_usage,
      modelContextWindow: raw.model_context_window,
    }, { agentId: ag || 'codex', modelId, contextWindow: win, prevContextTokens, source });
  }
  // 4. Muse inclusive shape (`promptTokens` / `input_tokens` already includes `cache_read_tokens`)
  else if (ag === 'muse' || raw.promptTokens !== undefined || raw.cached_tokens !== undefined) {
    const inp = numOrZero(raw.promptTokens ?? raw.input ?? raw.inputTokens ?? raw.input_tokens);
    cacheRead = numOrZero(raw.cacheRead ?? raw.cache_read_tokens ?? raw.cached_tokens);
    cacheWrite = numOrZero(raw.cacheWrite ?? raw.cache_write_tokens);
    output = numOrZero(raw.output ?? raw.outputTokens ?? raw.output_tokens);
    thinking = numOrZero(raw.thinking ?? raw.reasoning_tokens ?? raw.reasoningTokens);
    contextTokens = inp;
    inputNew = Math.max(0, contextTokens - cacheRead - cacheWrite);
  }
  // 5. Antigravity raw `result.usage` (snake_case, cumulative across all model calls!)
  else if (ag === 'agy' && ('input_tokens' in raw || 'cache_read_tokens' in raw) && !('contextTokens' in raw)) {
    const rawIn = numOrZero(raw.input_tokens);
    const rawCache = numOrZero(raw.cache_read_tokens);
    const rawOut = numOrZero(raw.output_tokens);
    const rawThink = numOrZero(raw.thinking_tokens);
    const estWin = win || inferModelContextWindow(modelId, 'agy') || 512_000;
    // Detect cumulative session totals (e.g. cache_read_tokens > 1.2x window)
    if (rawIn + rawCache > estWin * 1.15) {
      isCumulative = true;
      turnInputTotal = rawIn + rawCache;
      turnOutputTotal = rawOut;
      inputNew = rawIn;
      cacheRead = rawCache;
      output = rawOut;
      thinking = rawThink;
      contextTokens = 0;
    } else {
      inputNew = rawIn;
      cacheRead = rawCache;
      output = rawOut;
      thinking = rawThink;
      contextTokens = rawIn + rawCache;
    }
  }
  // 6. Additive shapes: Pi (`input`, `cacheRead`, `cacheWrite`, `output`, `cost`) and Claude (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`)
  else {
    inputNew = numOrZero(raw.input ?? raw.inputTokens ?? raw.input_tokens);
    cacheRead = numOrZero(raw.cacheRead ?? raw.cache_read_input_tokens ?? raw.cache_read_tokens ?? raw.cacheReadInputTokens);
    cacheWrite = numOrZero(raw.cacheWrite ?? raw.cache_creation_input_tokens ?? raw.cache_write_tokens ?? raw.cacheCreationInputTokens);
    output = numOrZero(raw.output ?? raw.outputTokens ?? raw.output_tokens);
    thinking = numOrZero(
      raw.thinking
      ?? raw.thinking_tokens
      ?? raw.thinkingTokens
      ?? (raw.output_tokens_details && raw.output_tokens_details.thinking_tokens)
      ?? raw.reasoningOutputTokens
      ?? raw.reasoning_tokens
    );
    // In additive providers (Pi, Anthropic, Agy step), total context = uncached + cacheRead + cacheWrite.
    // Note: imported Pi sessions stored pre-summed `input` with no `cacheRead`/`cacheWrite`, which still gives `inputNew + 0 + 0`.
    contextTokens = inputNew + cacheRead + cacheWrite;
    if (!contextTokens) {
      const tot = numOrZero(raw.totalTokens ?? raw.total_tokens);
      if (tot > output) contextTokens = tot - output;
    }
    if (!win && raw.modelUsage && typeof raw.modelUsage === 'object') {
      for (const mv of Object.values(raw.modelUsage)) {
        const mw = numOrZero(mv && (mv.contextWindow || mv.context_window));
        if (mw > 0) { win = mw; break; }
      }
    }
  }

  if (!win) win = inferModelContextWindow(modelId, ag);
  if (!contextTokens && !output && !cost && !isCumulative && !turnInputTotal) return null;

  let contextDelta = typeof raw.contextDelta === 'number' && Number.isFinite(raw.contextDelta)
    ? Math.round(raw.contextDelta)
    : null;
  if (contextDelta == null && !isCumulative && contextTokens > 0 && typeof prevContextTokens === 'number' && prevContextTokens > 0) {
    contextDelta = contextTokens - prevContextTokens;
  }

  const out = {
    contextTokens,
    ...(win > 0 ? { contextWindow: win } : {}),
    input: contextTokens || inputNew,
    inputNew,
    cacheRead,
    cacheWrite,
    output,
    ...(thinking > 0 ? { thinking } : {}),
    ...(cost > 0 ? { cost: Math.round(cost * 1e6) / 1e6 } : {}),
    ...(contextDelta != null ? { contextDelta } : {}),
    ...(compacted ? { compacted: true } : {}),
    ...(isCumulative ? { isCumulative: true } : {}),
    ...(turnInputTotal > 0 ? { turnInputTotal } : {}),
    ...(turnOutputTotal > 0 ? { turnOutputTotal } : {}),
    ...(source || raw.source ? { source: source || raw.source } : {}),
    ...(calls && calls.length ? { calls } : {}),
  };
  return out;
}

// Build a clean default capability descriptor for an adapter.
function makeAdapterDescriptor({
  id,
  name,
  maker,
  account = 'default',
  accountLabel = null,
  available = false,
  unavailableReason = null,
  version = null,
  models = [],
  defaultModelId = null,
  capabilities = {},
  quota = null,
  observedAt = new Date().toISOString(),
}) {
  return {
    id,
    connectionId: account && account !== 'default' ? `${id}:${account}` : id,
    agentId: id,
    account,
    name,
    maker: maker || '',
    accountLabel: accountLabel || (account && account !== 'default' ? `${name} (${account})` : name),
    available: !!available,
    unavailableReason: available ? null : (unavailableReason || 'Not available'),
    version: version || null,
    models: Array.isArray(models) ? models : [],
    defaultModelId: defaultModelId || (models[0] ? models[0].id : null),
    capabilities: {
      streaming: capabilitySupported(),
      images: capabilityUnsupported('Image attachments are not supported by this agent.'),
      thinking: capabilityUnsupported('Reasoning stream not exposed.'),
      look: capabilitySupported(),
      ask: capabilityUnsupported('Interactive approval cards are not supported in headless mode by this agent.'),
      full: capabilitySupported(),
      nativeContinue: capabilitySupported(),
      nativeFork: capabilityUnsupported('Branching uses Chattering Master Notebook catch-up.'),
      steer: capabilityUnsupported('This agent finishes its current turn before taking your next message.'),
      ...capabilities,
    },
    quota: quota || null,
    observedAt,
  };
}

module.exports = {
  ACCESS_MODES,
  EFFORT_LEVELS,
  ACCESS_IDS,
  EFFORT_IDS,
  NODE_KINDS,
  NODE_STATUSES,
  EXECUTION_TARGET_KINDS,
  normalizeExecutionTarget,
  mapEffortToNative,
  mapNativeToUnifiedEffort,
  capabilitySupported,
  capabilityUnsupported,
  capabilityBlocked,
  normalizeTextForDisplay,
  providerErrorText,
  inferModelContextWindow,
  normalizeUsage,
  makeAdapterDescriptor,
};
