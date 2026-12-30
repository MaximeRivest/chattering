'use strict';
// ai-gateway.js — Company AI Gateway core, provider catalog, 5-harness wiring,
// real-time cost estimation, multi-dimensional budget & circuit-breaker engine,
// SSE/JSON usage parsing, and per-person tool credential schemas (design/125).
//
// PURE MODULE: zero `fs`, zero `child_process`, zero network I/O.
// 100% disk-ratchet clean by construction.

const crypto = require('node:crypto');

// ---- Constants & Provider Catalog -----------------------------------------

const PROVIDER_TYPES = Object.freeze([
  'anthropic',
  'openai',
  'google-gemini',
  'google-vertex',
  'openrouter',
  'aws-bedrock-compatible',
  'openai-compatible',
  'anthropic-compatible',
]);

const AUTH_MODES = Object.freeze([
  'x-api-key',
  'bearer',
  'x-goog-api-key',
  'custom-header',
  'none',
]);

const BILLING_MODES = Object.freeze(['company-pool', 'byo-own', 'hybrid']);
const HARNESS_IDS = Object.freeze(['pi', 'claude', 'codex', 'agy', 'muse']);

const PROVIDER_CATALOG = Object.freeze({
  anthropic: Object.freeze({
    type: 'anthropic',
    label: 'Anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    authMode: 'x-api-key',
    authHeaderName: 'x-api-key',
    apiFormat: 'anthropic-messages',
    probePath: '/v1/models',
    defaultModels: Object.freeze([
      'claude-opus-4-7',
      'claude-sonnet-4-6',
      'claude-haiku-4-5',
    ]),
    description: 'Pooled Anthropic Messages API key (x-api-key) for Claude Code, Pi, Muse, and compatible clients.',
  }),
  openai: Object.freeze({
    type: 'openai',
    label: 'OpenAI',
    defaultBaseUrl: 'https://api.openai.com/v1',
    authMode: 'bearer',
    authHeaderName: 'authorization',
    apiFormat: 'openai-responses',
    probePath: '/models',
    defaultModels: Object.freeze([
      'gpt-5.4',
      'gpt-5.4-mini',
      'o4-mini',
      'text-embedding-3-small',
    ]),
    description: 'Pooled OpenAI API key (Bearer) for Codex, Pi, Muse, and auxiliary STT/TTS/Embeddings.',
  }),
  'google-gemini': Object.freeze({
    type: 'google-gemini',
    label: 'Google Gemini API',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    authMode: 'x-goog-api-key',
    authHeaderName: 'x-goog-api-key',
    apiFormat: 'google-generative-ai',
    probePath: '/v1beta/models',
    defaultModels: Object.freeze([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]),
    description: 'Pooled Google AI Studio / Gemini API key (x-goog-api-key).',
  }),
  'google-vertex': Object.freeze({
    type: 'google-vertex',
    label: 'Google Vertex AI',
    defaultBaseUrl: 'https://aiplatform.googleapis.com',
    authMode: 'bearer',
    authHeaderName: 'authorization',
    apiFormat: 'google-vertex',
    probePath: '/v1/models',
    defaultModels: Object.freeze([
      'gemini-2.5-pro',
      'gemini-2.5-flash',
    ]),
    description: 'Google Cloud Vertex AI gateway endpoint (Bearer token or Vertex API key).',
  }),
  openrouter: Object.freeze({
    type: 'openrouter',
    label: 'OpenRouter',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    authMode: 'bearer',
    authHeaderName: 'authorization',
    apiFormat: 'openai-completions',
    probePath: '/models',
    defaultModels: Object.freeze([
      'anthropic/claude-sonnet-4-6',
      'openai/gpt-5.4',
    ]),
    description: 'Multi-provider OpenRouter API key (Bearer) across Anthropic, OpenAI, Google, and open-weight models.',
  }),
  'aws-bedrock-compatible': Object.freeze({
    type: 'aws-bedrock-compatible',
    label: 'AWS Bedrock (Compatible)',
    defaultBaseUrl: '',
    authMode: 'bearer',
    authHeaderName: 'authorization',
    apiFormat: 'openai-completions',
    probePath: '/models',
    defaultModels: Object.freeze([]),
    description: 'AWS Bedrock Access Gateway, Bedrock bearer API key endpoint, or LiteLLM Bedrock proxy.',
  }),
  'openai-compatible': Object.freeze({
    type: 'openai-compatible',
    label: 'OpenAI-Compatible Endpoint',
    defaultBaseUrl: '',
    authMode: 'bearer',
    authHeaderName: 'authorization',
    apiFormat: 'openai-completions',
    probePath: '/models',
    defaultModels: Object.freeze([]),
    description: 'LiteLLM, Azure OpenAI (use custom header api-key), local vLLM, Groq, Fireworks, or Ollama.',
  }),
  'anthropic-compatible': Object.freeze({
    type: 'anthropic-compatible',
    label: 'Anthropic-Compatible Endpoint',
    defaultBaseUrl: '',
    authMode: 'x-api-key',
    authHeaderName: 'x-api-key',
    apiFormat: 'anthropic-messages',
    probePath: '/v1/models',
    defaultModels: Object.freeze([]),
    description: 'Any Anthropic Messages API-compatible gateway (LiteLLM Anthropic bridge, internal proxy, Bedrock adapter).',
  }),
});

const DEFAULT_CIRCUIT_BREAKERS = Object.freeze({
  enabled: true,
  softWarnPct: 80,
  maxRunUsd: 15,
  maxRunRequests: 120,
  maxRunTokens: null,
  maxRequestsPerMinute: 30,
  maxIdenticalErrors: 5,
  errorWindowSec: 120,
  maxRapidIdenticalRequests: 8,
  rapidRequestWindowSec: 60,
});

// USD per 1,000,000 tokens (conservative reference list prices; admin-overridable).
const DEFAULT_MODEL_PRICING = Object.freeze({
  // Anthropic
  'claude-opus-4-7': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4-6': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-opus-4': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-fable-5-1': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-7-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-3-5-sonnet': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  'claude-3-5-haiku': { input: 0.8, output: 4, cacheRead: 0.08, cacheWrite: 1 },
  // OpenAI
  'gpt-6': { input: 5, output: 20, cacheRead: 0.5, cacheWrite: 0 },
  'gpt-5.4': { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0 },
  'gpt-5.4-mini': { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0 },
  'gpt-5': { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 0 },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  'o3': { input: 10, output: 40, cacheRead: 2.5, cacheWrite: 0 },
  'o3-mini': { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  'o4-mini': { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  'text-embedding-3-small': { input: 0.02, output: 0, cacheRead: 0, cacheWrite: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0, cacheRead: 0, cacheWrite: 0 },
  'gpt-4o-mini-transcribe': { input: 1.25, output: 5, cacheRead: 0, cacheWrite: 0 },
  'gpt-4o-mini-tts': { input: 0.6, output: 12, cacheRead: 0, cacheWrite: 0 },
  'whisper-1': { input: 1.0, output: 0, cacheRead: 0, cacheWrite: 0 },
  // Google Gemini
  'gemini-4-argon': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 },
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-2.5-pro': { input: 1.25, output: 10, cacheRead: 0.31, cacheWrite: 0 },
  'gemini-2.5-flash': { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0 },
});

const FALLBACK_MODEL_PRICING = Object.freeze({
  input: 3.0,
  output: 15.0,
  cacheRead: 0.3,
  cacheWrite: 3.75,
});

// ---- Per-Person Tool Credentials Schema -----------------------------------

const TOOL_CREDENTIAL_KINDS = Object.freeze([
  'github',
  'gitlab',
  'linear',
  'jira',
  'mcp-bearer',
  'git-identity',
]);

const TOOL_CREDENTIAL_CATALOG = Object.freeze({
  github: Object.freeze({
    kind: 'github',
    label: 'GitHub PAT / OAuth Token',
    secretRequired: true,
    envVars: Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN']),
    metaFields: Object.freeze(['host']),
    placeholder: 'ghp_… or github_pat_…',
    description: 'Injected into your isolated agent runs so `gh` and GitHub API calls act as you.',
  }),
  gitlab: Object.freeze({
    kind: 'gitlab',
    label: 'GitLab Personal Access Token',
    secretRequired: true,
    envVars: Object.freeze(['GITLAB_TOKEN', 'GL_TOKEN']),
    metaFields: Object.freeze(['host']),
    placeholder: 'glpat-…',
    description: 'Injected into your isolated runs for GitLab CLI and API actions under your account.',
  }),
  linear: Object.freeze({
    kind: 'linear',
    label: 'Linear Personal API Key',
    secretRequired: true,
    envVars: Object.freeze(['LINEAR_API_KEY']),
    metaFields: Object.freeze([]),
    placeholder: 'lin_api_…',
    description: 'Lets your agents update Linear issues and comments attributed to you.',
  }),
  jira: Object.freeze({
    kind: 'jira',
    label: 'Jira Personal Token',
    secretRequired: true,
    envVars: Object.freeze(['JIRA_API_TOKEN']),
    metaFields: Object.freeze(['email', 'baseUrl']),
    placeholder: 'ATATT3x…',
    description: 'Personal Atlassian/Jira token paired with your email and Jira base URL.',
  }),
  'mcp-bearer': Object.freeze({
    kind: 'mcp-bearer',
    label: 'MCP Server Bearer Token',
    secretRequired: true,
    envVars: Object.freeze([]),
    metaFields: Object.freeze(['serverName', 'envVar']),
    placeholder: 'Bearer token…',
    description: 'Personal bearer token for an external MCP server, injected into a safe custom env var.',
  }),
  'git-identity': Object.freeze({
    kind: 'git-identity',
    label: 'Git Author Identity',
    secretRequired: false,
    envVars: Object.freeze(['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']),
    metaFields: Object.freeze(['name', 'email']),
    placeholder: '',
    description: 'Sets GIT_AUTHOR_NAME/EMAIL and GIT_COMMITTER_NAME/EMAIL so commits carry your real attribution.',
  }),
});

const FORBIDDEN_TOOL_ENV_KEYS = new Set([
  'PATH',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'NODE_OPTIONS',
  'PYTHONSTARTUP',
  'PERL5OPT',
  'RUBYOPT',
  'BASH_ENV',
  'ENV',
  'IFS',
  'SHELL',
  'HOME',
  'USER',
  'LOGNAME',
  'SUDO_USER',
  'CHATTERING_TOKEN',
  'CHATTERING_TOKEN_FILE',
  'CHATTERING_PORT',
  'CHATTERING_SESSION',
  'CHATTERING_DELEGATION',
  'CHATTERING_ENV_VAULT_KEY',
  'CHATTERING_AI_GATEWAY_KEY',
  'CHATTERING_SECRETS_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'OPENROUTER_API_KEY',
]);

const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const HEADER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const ENV_VAR_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s/]+(?:\/\S*)?$/i;
const GRANT_TOKEN_PREFIX = 'cgw_';
const GRANT_TOKEN_RE = /^cgw_[A-Za-z0-9_-]{16,128}$/;

// ---- Utility Helpers ------------------------------------------------------

function cleanStr(v, max = 200) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function cleanPositiveUsd(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 10000) / 10000;
}

function cleanPositiveInt(v, { min = 1, max = 1_000_000_000 } = {}) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  const i = Math.round(n);
  if (i < min || i > max) return null;
  return i;
}

function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return { configured: false, hint: '' };
  if (s.length >= 8) return { configured: true, hint: '...' + s.slice(-4) };
  return { configured: true, hint: '••••' };
}

function redactGatewaySecrets(input) {
  if (input == null) return '';
  let s = String(input);
  const patterns = [
    /\b(cgw_[A-Za-z0-9_-]{8,})\b/g,
    /\b(sk-ant-[A-Za-z0-9_-]{10,})\b/g,
    /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
    /\b(ghp_[A-Za-z0-9]{12,})\b/g,
    /\b(gho_[A-Za-z0-9]{12,})\b/g,
    /\b(github_pat_[A-Za-z0-9_]{12,})\b/g,
    /\b(glpat-[A-Za-z0-9_-]{10,})\b/g,
    /\b(lin_api_[A-Za-z0-9]{10,})\b/g,
    /\b(AIza[0-9A-Za-z_-]{20,})\b/g,
  ];
  for (const re of patterns) {
    s = s.replace(re, m => m.slice(0, Math.min(8, m.length)) + '…[REDACTED]');
  }
  return s;
}

function isBlockedMetadataHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if ([
    '169.254.169.254', '169.254.170.2', '169.254.169.253',
    '100.100.100.200', 'metadata.google.internal', 'metadata.goog',
    'metadata.azure.internal', 'fd00:ec2::254',
  ].includes(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h) || /^::ffff:169\.254\./.test(h) || /^::ffff:a9fe:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  return false;
}

function normalizeHttpUrl(raw) {
  const s = cleanStr(raw, 500).replace(/\/+$/, '');
  if (!s || !HTTP_URL_RE.test(s)) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (u.username || u.password) return '';
    if (isBlockedMetadataHost(u.hostname)) return '';
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function utcDayKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function utcMonthKey(ts = Date.now()) {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function nextUtcDayIso(ts = Date.now()) {
  const d = new Date(ts);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0)).toISOString();
}

function nextUtcMonthIso(ts = Date.now()) {
  const d = new Date(ts);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0)).toISOString();
}

// ---- Config Validation & Normalization (Non-Secret) -----------------------

const BLOCKED_EXTRA_HEADERS = new Set([
  'host',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'connection',
  'content-length',
  'transfer-encoding',
  'proxy-authorization',
]);

function normalizeExtraHeaders(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const name = cleanStr(k, 64);
    const val = cleanStr(v, 500);
    if (!name || !val) continue;
    if (!HEADER_NAME_RE.test(name)) continue;
    if (BLOCKED_EXTRA_HEADERS.has(name.toLowerCase())) continue;
    out[name] = val;
    if (Object.keys(out).length >= 16) break;
  }
  return out;
}

function normalizeProviderConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanStr(raw.id, 48).toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) return null;
  const type = PROVIDER_TYPES.includes(raw.type) ? raw.type : 'openai-compatible';
  const meta = PROVIDER_CATALOG[type];
  const baseUrl = normalizeHttpUrl(raw.baseUrl || meta.defaultBaseUrl || '');
  const authMode = AUTH_MODES.includes(raw.authMode) ? raw.authMode : meta.authMode;
  const rawAuthHdr = cleanStr(raw.authHeaderName || meta.authHeaderName || 'authorization', 64).toLowerCase();
  const authHeaderName = HEADER_NAME_RE.test(rawAuthHdr) ? rawAuthHdr : meta.authHeaderName;
  const apiFormat = ['anthropic-messages', 'openai-responses', 'openai-completions', 'google-generative-ai', 'google-vertex'].includes(raw.apiFormat)
    ? raw.apiFormat
    : meta.apiFormat;
  const models = Array.isArray(raw.models)
    ? [...new Set(raw.models.map(m => cleanStr(typeof m === 'string' ? m : (m && m.id), 160)).filter(Boolean))].slice(0, 200)
    : [];
  const defaultModel = cleanStr(raw.defaultModel, 160) || models[0] || (meta.defaultModels[0] || '');
  const probePathRaw = cleanStr(raw.probePath || meta.probePath || '/models', 160);
  const probePath = probePathRaw.startsWith('/') && !probePathRaw.includes('..') ? probePathRaw : meta.probePath;
  const label = cleanStr(raw.label, 80) || meta.label || id;
  return {
    id,
    type,
    label,
    baseUrl,
    enabled: raw.enabled !== false,
    authMode,
    authHeaderName,
    apiFormat,
    probePath,
    models,
    defaultModel,
    extraHeaders: normalizeExtraHeaders(raw.extraHeaders),
    isDefaultForOpenAi: raw.isDefaultForOpenAi === true,
    isDefaultForAnthropic: raw.isDefaultForAnthropic === true,
    updatedAt: cleanStr(raw.updatedAt, 40) || null,
  };
}

function validateProviderConfig(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Provider config must be an object.' };
  const id = cleanStr(raw.id, 48).toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) {
    return { ok: false, error: 'Provider id must be 1-48 lowercase letters, digits, dots, underscores, or dashes.' };
  }
  if (raw.type !== undefined && !PROVIDER_TYPES.includes(raw.type)) {
    return { ok: false, error: `Unknown provider type: ${raw.type}. Expected one of: ${PROVIDER_TYPES.join(', ')}` };
  }
  const type = raw.type || 'openai-compatible';
  const meta = PROVIDER_CATALOG[type];
  const candidateUrl = raw.baseUrl || meta.defaultBaseUrl || '';
  const baseUrl = normalizeHttpUrl(candidateUrl);
  if (!baseUrl) {
    return { ok: false, error: `Provider "${id}" requires a valid http:// or https:// baseUrl without embedded credentials.` };
  }
  if (raw.authMode !== undefined && !AUTH_MODES.includes(raw.authMode)) {
    return { ok: false, error: `Invalid authMode: ${raw.authMode}` };
  }
  if (raw.authHeaderName !== undefined && raw.authHeaderName !== '' && !HEADER_NAME_RE.test(String(raw.authHeaderName).trim())) {
    return { ok: false, error: 'Invalid authHeaderName.' };
  }
  const normalized = normalizeProviderConfig({ ...raw, id, type, baseUrl });
  return { ok: true, provider: normalized };
}

function normalizeWindowLimit(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    dailyUsd: cleanPositiveUsd(src.dailyUsd),
    monthlyUsd: cleanPositiveUsd(src.monthlyUsd),
  };
}

function normalizeScopeBudgetMap(raw, keyRe = /^[A-Za-z0-9_.:/@ -]{1,120}$/) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = cleanStr(k, 120);
    if (!key || !keyRe.test(key)) continue;
    const lim = normalizeWindowLimit(v);
    if (lim.dailyUsd != null || lim.monthlyUsd != null) {
      out[key] = lim;
    }
  }
  return out;
}

function normalizeBudgetsConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    company: normalizeWindowLimit(src.company),
    defaultPerson: normalizeWindowLimit(src.defaultPerson),
    defaultProject: normalizeWindowLimit(src.defaultProject),
    people: normalizeScopeBudgetMap(src.people, /^[A-Za-z0-9_-]{1,80}$/),
    projects: normalizeScopeBudgetMap(src.projects),
    groups: normalizeScopeBudgetMap(src.groups, /^[a-z0-9_.-]{1,64}$/i),
  };
}

function normalizeCircuitBreakersConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const softWarn = cleanPositiveInt(src.softWarnPct, { min: 50, max: 99 });
  return {
    enabled: src.enabled !== false,
    softWarnPct: softWarn != null ? softWarn : DEFAULT_CIRCUIT_BREAKERS.softWarnPct,
    maxRunUsd: src.maxRunUsd === null ? null : (cleanPositiveUsd(src.maxRunUsd) ?? DEFAULT_CIRCUIT_BREAKERS.maxRunUsd),
    maxRunRequests: src.maxRunRequests === null ? null : (cleanPositiveInt(src.maxRunRequests, { min: 1, max: 10000 }) ?? DEFAULT_CIRCUIT_BREAKERS.maxRunRequests),
    maxRunTokens: src.maxRunTokens === null || src.maxRunTokens === '' || src.maxRunTokens === undefined
      ? null
      : cleanPositiveInt(src.maxRunTokens, { min: 1000, max: 1_000_000_000 }),
    maxRequestsPerMinute: src.maxRequestsPerMinute === null ? null : (cleanPositiveInt(src.maxRequestsPerMinute, { min: 1, max: 6000 }) ?? DEFAULT_CIRCUIT_BREAKERS.maxRequestsPerMinute),
    maxIdenticalErrors: src.maxIdenticalErrors === null ? null : (cleanPositiveInt(src.maxIdenticalErrors, { min: 2, max: 200 }) ?? DEFAULT_CIRCUIT_BREAKERS.maxIdenticalErrors),
    errorWindowSec: cleanPositiveInt(src.errorWindowSec, { min: 10, max: 3600 }) ?? DEFAULT_CIRCUIT_BREAKERS.errorWindowSec,
    maxRapidIdenticalRequests: src.maxRapidIdenticalRequests === null ? null : (cleanPositiveInt(src.maxRapidIdenticalRequests, { min: 2, max: 500 }) ?? DEFAULT_CIRCUIT_BREAKERS.maxRapidIdenticalRequests),
    rapidRequestWindowSec: cleanPositiveInt(src.rapidRequestWindowSec, { min: 5, max: 600 }) ?? DEFAULT_CIRCUIT_BREAKERS.rapidRequestWindowSec,
  };
}

function normalizeBillingRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const mode = BILLING_MODES.includes(raw.mode) ? raw.mode : null;
  const allowedProviders = Array.isArray(raw.allowedProviders)
    ? [...new Set(raw.allowedProviders.map(p => cleanStr(p, 48).toLowerCase()).filter(p => PROVIDER_ID_RE.test(p)))]
    : null;
  if (!mode && !allowedProviders) return null;
  return {
    ...(mode ? { mode } : {}),
    ...(allowedProviders ? { allowedProviders } : {}),
  };
}

function normalizeBillingPolicy(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const defaultMode = BILLING_MODES.includes(src.defaultMode) ? src.defaultMode : 'byo-own';
  const allowedProviders = Array.isArray(src.allowedProviders)
    ? [...new Set(src.allowedProviders.map(p => cleanStr(p, 48).toLowerCase()).filter(p => PROVIDER_ID_RE.test(p)))]
    : null; // null = all enabled company providers
  const groups = {};
  if (src.groups && typeof src.groups === 'object' && !Array.isArray(src.groups)) {
    for (const [gid, rule] of Object.entries(src.groups)) {
      const k = cleanStr(gid, 64).toLowerCase();
      const norm = normalizeBillingRule(rule);
      if (k && norm) groups[k] = norm;
    }
  }
  const people = {};
  if (src.people && typeof src.people === 'object' && !Array.isArray(src.people)) {
    for (const [uid, rule] of Object.entries(src.people)) {
      const k = cleanStr(uid, 80);
      const norm = normalizeBillingRule(rule);
      if (k && norm) people[k] = norm;
    }
  }
  return { defaultMode, allowedProviders, groups, people };
}

function normalizePricingOverrides(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [modelKey, rate] of Object.entries(raw)) {
    const k = cleanStr(modelKey, 160).toLowerCase();
    if (!k || !rate || typeof rate !== 'object') continue;
    const input = cleanPositiveUsd(rate.input);
    const output = cleanPositiveUsd(rate.output);
    const cacheRead = cleanPositiveUsd(rate.cacheRead);
    const cacheWrite = cleanPositiveUsd(rate.cacheWrite);
    if (input != null || output != null) {
      out[k] = {
        input: input ?? 0,
        output: output ?? 0,
        cacheRead: cacheRead ?? 0,
        cacheWrite: cacheWrite ?? 0,
      };
    }
  }
  return out;
}

function normalizeAiGatewayConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const providers = {};
  const rawProviders = src.providers && typeof src.providers === 'object' ? src.providers : {};
  if (Array.isArray(rawProviders)) {
    for (const item of rawProviders) {
      const norm = normalizeProviderConfig(item);
      if (norm) providers[norm.id] = norm;
    }
  } else {
    for (const [key, item] of Object.entries(rawProviders)) {
      const norm = normalizeProviderConfig({ ...(item || {}), id: (item && item.id) || key });
      if (norm) providers[norm.id] = norm;
    }
  }
  return {
    enabled: src.enabled === true || Object.values(providers).some(p => p.enabled),
    providers,
    billingPolicy: normalizeBillingPolicy(src.billingPolicy),
    budgets: normalizeBudgetsConfig(src.budgets),
    circuitBreakers: normalizeCircuitBreakersConfig(src.circuitBreakers),
    pricingOverrides: normalizePricingOverrides(src.pricingOverrides),
  };
}

// ---- Coexistence & Billing Policy Resolution ------------------------------

function resolveEffectiveBillingPolicy(config, { userId = null, groups = [] } = {}) {
  const cfg = normalizeAiGatewayConfig(config);
  const bp = cfg.billingPolicy;
  const enabledProviderIds = Object.values(cfg.providers).filter(p => p.enabled).map(p => p.id);

  let mode = bp.defaultMode;
  let allowed = bp.allowedProviders; // null means all enabled
  let source = 'company-default';

  const userGroups = Array.isArray(groups) ? groups.map(g => String(g || '').trim().toLowerCase()).filter(Boolean) : [];
  const matchedGroups = userGroups.filter(g => Object.prototype.hasOwnProperty.call(bp.groups, g)).sort();
  if (matchedGroups.length > 0) {
    // Deterministic merge: if any group mandates company-pool, company-pool wins over hybrid over byo-own.
    const rank = { 'company-pool': 3, hybrid: 2, 'byo-own': 1 };
    let pickedMode = null;
    let unionAllowed = null;
    for (const g of matchedGroups) {
      const rule = bp.groups[g];
      if (rule.mode && (!pickedMode || rank[rule.mode] > rank[pickedMode])) {
        pickedMode = rule.mode;
      }
      if (Array.isArray(rule.allowedProviders)) {
        unionAllowed = unionAllowed ? [...new Set([...unionAllowed, ...rule.allowedProviders])] : [...rule.allowedProviders];
      }
    }
    if (pickedMode) mode = pickedMode;
    if (unionAllowed) allowed = unionAllowed;
    source = 'group:' + matchedGroups.join(',');
  }

  if (userId && Object.prototype.hasOwnProperty.call(bp.people, userId)) {
    const rule = bp.people[userId];
    if (rule.mode) mode = rule.mode;
    if (Array.isArray(rule.allowedProviders)) allowed = [...rule.allowedProviders];
    source = 'person:' + userId;
  }

  const effectiveProviders = mode === 'byo-own'
    ? []
    : (allowed === null
        ? enabledProviderIds
        : enabledProviderIds.filter(id => allowed.includes(id)));

  return {
    mode,
    source,
    useCompanyPool: mode !== 'byo-own' && effectiveProviders.length > 0,
    allowByo: mode !== 'company-pool',
    allowedProviders: effectiveProviders,
  };
}

// ---- 5-Harness & Auxiliary Service Injection Builders ---------------------

function pickProviderByTypes(providers, allowedIds, types, preferredId = null) {
  const allowedSet = new Set(allowedIds || []);
  const list = Object.values(providers || {}).filter(p => p && p.enabled && (!allowedIds || allowedSet.has(p.id)));
  if (preferredId) {
    const pref = list.find(p => p.id === preferredId);
    if (pref) return pref;
  }
  for (const t of types) {
    const hit = list.find(p => p.type === t);
    if (hit) return hit;
  }
  return null;
}

/**
 * Builds per-harness environment & overlay configuration routing requests
 * through the local Company AI Gateway using ONLY the short-lived `cgw_...`
 * grant placeholder — NEVER a raw upstream key.
 */
function buildHarnessGatewayConfig({
  harness,
  gatewayUrl,
  grantToken,
  providers = {},
  preferredProvider = null,
  billingPolicy = null,
} = {}) {
  const h = String(harness || 'pi').toLowerCase();
  const base = String(gatewayUrl || '').replace(/\/+$/, '');
  const token = String(grantToken || '').trim();
  const mode = (billingPolicy && billingPolicy.mode) || 'hybrid';
  const allowedIds = (billingPolicy && Array.isArray(billingPolicy.allowedProviders))
    ? billingPolicy.allowedProviders
    : Object.values(providers).filter(p => p && p.enabled).map(p => p.id);

  if (mode === 'byo-own' || !base || !token || !allowedIds.length) {
    return {
      harness: h,
      mode,
      routed: false,
      providers: [],
      env: {},
      configArgs: [],
      piModelsOverlay: null,
      piAuthOverlay: null,
      notes: mode === 'byo-own'
        ? 'BYO mode active: using person’s own harness credentials.'
        : 'No enabled company gateway providers assigned to this person.',
    };
  }

  const anthropicP = pickProviderByTypes(providers, allowedIds, ['anthropic', 'anthropic-compatible'], preferredProvider);
  const openaiP = pickProviderByTypes(providers, allowedIds, ['openai', 'openai-compatible', 'openrouter', 'aws-bedrock-compatible'], preferredProvider);
  const geminiP = pickProviderByTypes(providers, allowedIds, ['google-gemini', 'google-vertex'], preferredProvider);
  const openrouterP = pickProviderByTypes(providers, allowedIds, ['openrouter'], preferredProvider);

  const env = {
    CHATTERING_AI_GATEWAY_URL: base,
    CHATTERING_AI_GATEWAY_MODE: mode,
  };
  const configArgs = [];
  const routedProviders = [];
  let piModelsOverlay = null;
  let piAuthOverlay = null;
  const notes = [];

  if (h === 'claude') {
    if (anthropicP) {
      env.ANTHROPIC_BASE_URL = `${base}/p/${encodeURIComponent(anthropicP.id)}`;
      env.ANTHROPIC_API_KEY = token;
      if (mode === 'company-pool') {
        // Prevent Claude Code from bypassing company gateway via personal OAuth env token.
        env.CLAUDE_CODE_OAUTH_TOKEN = '';
      }
      routedProviders.push(anthropicP.id);
    } else {
      notes.push('No Anthropic or anthropic-compatible company provider allowed for Claude Code.');
    }
  } else if (h === 'codex') {
    if (openaiP) {
      const openaiUrl = `${base}/p/${encodeURIComponent(openaiP.id)}/v1`;
      env.OPENAI_BASE_URL = openaiUrl;
      env.OPENAI_API_KEY = token;
      env.CODEX_API_KEY = token;
      configArgs.push('-c', 'model_provider=openai', '-c', `openai_base_url=${openaiUrl}`);
      routedProviders.push(openaiP.id);
    } else {
      notes.push('No OpenAI or openai-compatible company provider allowed for Codex.');
    }
  } else if (h === 'pi') {
    const modelsProviders = {};
    const authProviders = {};
    for (const id of allowedIds) {
      const p = providers[id];
      if (!p || !p.enabled) continue;
      const pUrl = `${base}/p/${encodeURIComponent(p.id)}`;
      modelsProviders[p.id] = {
        baseUrl: p.apiFormat === 'openai-completions' || p.apiFormat === 'openai-responses' ? `${pUrl}/v1` : pUrl,
        api: p.apiFormat,
        apiKey: token,
        models: (p.models && p.models.length ? p.models : (PROVIDER_CATALOG[p.type]?.defaultModels || [])).map(m => ({ id: m })),
      };
      authProviders[p.id] = { type: 'api_key', key: token };
      routedProviders.push(p.id);
    }
    if (anthropicP) {
      env.ANTHROPIC_BASE_URL = `${base}/p/${encodeURIComponent(anthropicP.id)}`;
      env.ANTHROPIC_API_KEY = token;
    }
    if (openaiP) {
      env.OPENAI_BASE_URL = `${base}/p/${encodeURIComponent(openaiP.id)}/v1`;
      env.OPENAI_API_KEY = token;
    }
    if (geminiP) {
      env.GOOGLE_GEMINI_BASE_URL = `${base}/p/${encodeURIComponent(geminiP.id)}`;
      env.GEMINI_API_KEY = token;
    }
    if (openrouterP) {
      env.OPENROUTER_BASE_URL = `${base}/p/${encodeURIComponent(openrouterP.id)}/v1`;
      env.OPENROUTER_API_KEY = token;
    }
    piModelsOverlay = { providers: modelsProviders };
    piAuthOverlay = authProviders;
  } else if (h === 'agy') {
    if (geminiP) {
      env.GOOGLE_GEMINI_BASE_URL = `${base}/p/${encodeURIComponent(geminiP.id)}`;
      env.GEMINI_API_KEY = token;
      if (geminiP.type === 'google-vertex') {
        env.GOOGLE_VERTEX_BASE_URL = `${base}/p/${encodeURIComponent(geminiP.id)}`;
      }
      routedProviders.push(geminiP.id);
    }
    if (anthropicP) {
      env.ANTHROPIC_BASE_URL = `${base}/p/${encodeURIComponent(anthropicP.id)}`;
      env.ANTHROPIC_API_KEY = token;
      routedProviders.push(anthropicP.id);
    }
    if (openaiP) {
      env.OPENAI_BASE_URL = `${base}/p/${encodeURIComponent(openaiP.id)}/v1`;
      env.OPENAI_API_KEY = token;
      routedProviders.push(openaiP.id);
    }
    if (mode === 'hybrid') {
      notes.push('Antigravity CLI OAuth accounts remain available in hybrid mode; Gemini/Vertex API calls route via gateway.');
    }
  } else if (h === 'muse') {
    if (openaiP) {
      env.OPENAI_BASE_URL = `${base}/p/${encodeURIComponent(openaiP.id)}/v1`;
      env.OPENAI_API_KEY = token;
      routedProviders.push(openaiP.id);
    }
    if (anthropicP) {
      env.ANTHROPIC_BASE_URL = `${base}/p/${encodeURIComponent(anthropicP.id)}`;
      env.ANTHROPIC_API_KEY = token;
      routedProviders.push(anthropicP.id);
    }
    if (geminiP) {
      env.GOOGLE_GEMINI_BASE_URL = `${base}/p/${encodeURIComponent(geminiP.id)}`;
      env.GEMINI_API_KEY = token;
      routedProviders.push(geminiP.id);
    }
  }

  return {
    harness: h,
    mode,
    routed: routedProviders.length > 0,
    providers: [...new Set(routedProviders)],
    env: routedProviders.length > 0 ? env : {},
    configArgs,
    piModelsOverlay,
    piAuthOverlay,
    notes: notes.join(' '),
  };
}

/**
 * Drop-in OpenAI-compatible config for Mission 7 (`ai-service-providers.js`)
 * so STT, TTS, and Embeddings route through the Company AI Gateway & budgets.
 */
function buildAiServicesGatewayConfig({ gatewayUrl, grantToken, providerId = null, providers = {} } = {}) {
  const base = String(gatewayUrl || '').replace(/\/+$/, '');
  const token = String(grantToken || '').trim();
  if (!base || !token) return null;
  const target = providerId && providers[providerId] && providers[providerId].enabled
    ? providers[providerId]
    : (Object.values(providers).find(p => p && p.enabled && p.isDefaultForOpenAi)
      || Object.values(providers).find(p => p && p.enabled && (p.type === 'openai' || p.type === 'openai-compatible' || p.type === 'openrouter')));
  if (!target) return null;
  return {
    provider: 'openai-compatible',
    providerId: target.id,
    configured: true,
    baseUrl: `${base}/p/${encodeURIComponent(target.id)}/v1`,
    apiKey: token,
  };
}

// ---- Request Routing, Grant Extraction & Upstream Auth Swap ---------------

function extractGrantToken(headers = {}, searchParams = null) {
  const h = headers || {};
  const candidates = [];
  if (h.authorization) {
    const raw = String(h.authorization).trim();
    const bearer = /^Bearer\s+(.+)$/i.exec(raw);
    candidates.push(bearer ? bearer[1].trim() : raw);
  }
  for (const name of ['x-api-key', 'x-goog-api-key', 'api-key', 'x-chattering-gateway-key']) {
    if (h[name]) candidates.push(String(h[name]).trim());
  }
  if (searchParams && typeof searchParams.get === 'function') {
    const qk = searchParams.get('key');
    if (qk) candidates.push(String(qk).trim());
  }
  for (const c of candidates) {
    if (GRANT_TOKEN_RE.test(c)) return c;
  }
  return null;
}

function defaultProviderForPath(pathname, providers) {
  const list = Object.values(providers || {}).filter(p => p && p.enabled);
  if (/^\/v1\/messages(?:\/|$)/.test(pathname)) {
    return list.find(p => p.isDefaultForAnthropic)
      || list.find(p => p.type === 'anthropic')
      || list.find(p => p.type === 'anthropic-compatible')
      || null;
  }
  if (/^\/v1beta\/models(?:\/|$)/.test(pathname)) {
    return list.find(p => p.type === 'google-gemini')
      || list.find(p => p.type === 'google-vertex')
      || null;
  }
  if (/^\/v1(?:\/|$)/.test(pathname)) {
    return list.find(p => p.isDefaultForOpenAi)
      || list.find(p => p.type === 'openai')
      || list.find(p => p.type === 'openai-compatible')
      || list.find(p => p.type === 'openrouter')
      || null;
  }
  return null;
}

function parseGatewayRequestPath(rawUrl, providers = {}) {
  const s = String(rawUrl || '/');
  // Refuse absolute-URI proxy smuggling (`http://evil.com/...`), protocol-relative (`//evil.com/...`), or CR/LF/NUL/tab
  if (!s.startsWith('/') || s.startsWith('//') || s.includes('\\') || /[\0\r\n\t]/.test(s)) {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Malformed gateway request path.' };
  }
  // Inspect raw AND percent-decoded path (including double-encoded) BEFORE WHATWG URL normalization can collapse `/%2e%2e/`!
  const rawPathOnly = s.split(/[?#]/, 1)[0];
  let decodedRaw = rawPathOnly;
  try { decodedRaw = decodeURIComponent(rawPathOnly); } catch {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Invalid percent-encoding in path.' };
  }
  let doubleDecoded = decodedRaw;
  try { doubleDecoded = decodeURIComponent(decodedRaw); } catch {}
  if (
    /(?:^|\/)\.\.(?:\/|$)/.test(rawPathOnly)
    || /(?:^|\/)\.\.(?:\/|$)/.test(decodedRaw)
    || /(?:^|\/)\.\.(?:\/|$)/.test(doubleDecoded)
    || decodedRaw.includes('\0')
    || decodedRaw.includes('\\')
    || doubleDecoded.includes('\0')
    || doubleDecoded.includes('\\')
  ) {
    return { ok: false, status: 400, code: 'PATH_TRAVERSAL', error: 'Path traversal is forbidden.' };
  }
  let parsed;
  try {
    parsed = new URL(s, 'http://gateway.local');
  } catch {
    return { ok: false, status: 400, code: 'INVALID_PATH', error: 'Malformed gateway request URL.' };
  }
  const pathname = parsed.pathname;

  // Strip gateway placeholder `?key=cgw_...` before forwarding upstream
  const forwardedParams = new URLSearchParams(parsed.searchParams);
  if (forwardedParams.has('key') && GRANT_TOKEN_RE.test(String(forwardedParams.get('key') || ''))) {
    forwardedParams.delete('key');
  }
  const cleanSearch = forwardedParams.toString() ? '?' + forwardedParams.toString() : '';

  // Route form 1: /p/<providerId>/...
  const explicit = /^\/p\/([^/]+)(\/.*)?$/.exec(pathname);
  if (explicit) {
    const providerId = decodeURIComponent(explicit[1]).toLowerCase();
    const restPath = explicit[2] || '/';
    return {
      ok: true,
      providerId,
      restPath,
      search: cleanSearch,
      originalSearchParams: parsed.searchParams,
      defaultRouted: false,
    };
  }

  // Route form 2: /v1/... or /v1beta/... drop-in default routing (supports Mission 7!)
  const def = defaultProviderForPath(pathname, providers);
  if (def) {
    return {
      ok: true,
      providerId: def.id,
      restPath: pathname,
      search: cleanSearch,
      originalSearchParams: parsed.searchParams,
      defaultRouted: true,
    };
  }

  // Route form 3: /<providerId>/... shorthand matching a known provider id
  const shorthand = /^\/([^/]+)(\/.*)?$/.exec(pathname);
  if (shorthand) {
    const candidate = decodeURIComponent(shorthand[1]).toLowerCase();
    if (providers && providers[candidate]) {
      return {
        ok: true,
        providerId: candidate,
        restPath: shorthand[2] || '/',
        search: cleanSearch,
        originalSearchParams: parsed.searchParams,
        defaultRouted: false,
      };
    }
  }

  return { ok: false, status: 404, code: 'UNKNOWN_PROVIDER', error: `No company AI gateway provider matches path ${pathname}.` };
}

function resolveUpstreamUrl(provider, restPath = '/', search = '') {
  const base = normalizeHttpUrl(provider && provider.baseUrl);
  if (!base) {
    throw Object.assign(new Error('Provider has no valid upstream baseUrl.'), { status: 502, code: 'INVALID_UPSTREAM' });
  }
  const baseUrl = new URL(base);
  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  let tail = String(restPath || '/');
  if (!tail.startsWith('/')) tail = '/' + tail;

  // Deduplicate `/v1` when both provider baseUrl (e.g. https://api.openai.com/v1)
  // and client restPath (e.g. /v1/chat/completions) carry `/v1`.
  if (basePath.endsWith('/v1') && (tail === '/v1' || tail.startsWith('/v1/'))) {
    tail = tail.slice(3) || '/';
  }
  if (basePath.endsWith('/v1beta') && (tail === '/v1beta' || tail.startsWith('/v1beta/'))) {
    tail = tail.slice(7) || '/';
  }

  const joined = `${baseUrl.origin}${basePath}${tail === '/' && basePath ? '' : tail}${search || ''}`;
  const out = new URL(joined);
  // Guarantee origin never changed
  if (out.origin !== baseUrl.origin) {
    throw Object.assign(new Error('Upstream URL origin mismatch.'), { status: 400, code: 'INVALID_UPSTREAM' });
  }
  return out;
}

const STRIP_INBOUND_HEADERS = new Set([
  'host',
  'connection',
  'proxy-connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'x-chattering-gateway-key',
]);

function buildUpstreamHeaders(inboundHeaders, provider, upstreamSecret, { forUpgrade = false } = {}) {
  const out = {};
  // Honor RFC 7230 §6.1: strip any custom headers named in the inbound `Connection:` header.
  const dynamicHop = new Set();
  const connRaw = inboundHeaders && (inboundHeaders.connection || inboundHeaders.Connection);
  if (connRaw) {
    const connList = Array.isArray(connRaw) ? connRaw.join(',') : String(connRaw);
    for (const tok of connList.split(',')) {
      const name = tok.trim().toLowerCase();
      if (name && !(forUpgrade && name === 'upgrade')) dynamicHop.add(name);
    }
  }
  for (const [rawKey, val] of Object.entries(inboundHeaders || {})) {
    const k = String(rawKey).toLowerCase();
    if (val === undefined) continue;
    if (dynamicHop.has(k)) continue;
    if (STRIP_INBOUND_HEADERS.has(k)) {
      if (forUpgrade && (k === 'connection' || k === 'upgrade')) {
        out[k] = val;
      }
      continue;
    }
    // Never forward any header whose value contains a cgw_ grant token
    const strVal = Array.isArray(val) ? val.join(', ') : String(val);
    if (strVal.includes(GRANT_TOKEN_PREFIX)) continue;
    out[k] = val;
  }

  // Apply non-secret provider extra headers first
  for (const [k, v] of Object.entries((provider && provider.extraHeaders) || {})) {
    const lk = k.toLowerCase();
    if (!BLOCKED_EXTRA_HEADERS.has(lk)) out[lk] = v;
  }

  // Default anthropic-version if targeting Anthropic and client omitted it
  if ((provider.type === 'anthropic' || provider.type === 'anthropic-compatible') && !out['anthropic-version']) {
    out['anthropic-version'] = '2023-06-01';
  }

  // Inject real upstream secret strictly in memory
  const secret = String(upstreamSecret || '').trim();
  const mode = provider.authMode || PROVIDER_CATALOG[provider.type]?.authMode || 'bearer';
  if (secret && mode !== 'none') {
    if (mode === 'x-api-key') {
      out['x-api-key'] = secret;
    } else if (mode === 'x-goog-api-key') {
      out['x-goog-api-key'] = secret;
    } else if (mode === 'custom-header') {
      const hdr = (provider.authHeaderName || 'api-key').toLowerCase();
      out[hdr] = secret;
    } else {
      out.authorization = 'Bearer ' + secret;
    }
  }

  return out;
}

// ---- Pricing & Real-Time Cost Estimation ----------------------------------

function resolveModelPricing(providerType, model, pricingOverrides = {}) {
  const rawModel = String(model || '').trim().toLowerCase();
  const rawType = String(providerType || '').trim().toLowerCase();
  const overrides = pricingOverrides && typeof pricingOverrides === 'object' ? pricingOverrides : {};

  // Strip provider prefix (e.g. "anthropic/claude-sonnet-4-6" -> "claude-sonnet-4-6")
  const slashIdx = rawModel.indexOf('/');
  const bareModel = slashIdx > 0 ? rawModel.slice(slashIdx + 1) : rawModel;

  // 1. Exact admin overrides (`provider/model`, `rawModel`, `bareModel`)
  for (const key of [`${rawType}/${bareModel}`, rawModel, bareModel]) {
    if (key && overrides[key]) {
      return { ...overrides[key], source: 'override' };
    }
  }
  // 2. Prefix admin overrides (longest prefix wins)
  let bestOverrideKey = '';
  for (const k of Object.keys(overrides)) {
    if (k && (rawModel.startsWith(k) || bareModel.startsWith(k)) && k.length > bestOverrideKey.length) {
      bestOverrideKey = k;
    }
  }
  if (bestOverrideKey) {
    return { ...overrides[bestOverrideKey], source: 'override-prefix' };
  }

  // 3. Built-in exact match
  if (bareModel && DEFAULT_MODEL_PRICING[bareModel]) {
    return { ...DEFAULT_MODEL_PRICING[bareModel], source: 'builtin' };
  }
  // 4. Built-in prefix match (e.g., claude-sonnet-4-6-20260514 -> claude-sonnet-4-6)
  let bestBuiltin = '';
  for (const k of Object.keys(DEFAULT_MODEL_PRICING)) {
    if (bareModel.startsWith(k) && k.length > bestBuiltin.length) {
      bestBuiltin = k;
    }
  }
  if (bestBuiltin) {
    return { ...DEFAULT_MODEL_PRICING[bestBuiltin], source: 'builtin-prefix' };
  }

  return { ...FALLBACK_MODEL_PRICING, source: 'fallback' };
}

function numNonNeg(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function estimateRequestCost({
  providerType = '',
  model = '',
  usage = null,
  pricingOverrides = {},
  endpoint = '',
  requestBytes = 0,
  responseBytes = 0,
} = {}) {
  const rates = resolveModelPricing(providerType, model, pricingOverrides);
  const u = usage && typeof usage === 'object' ? usage : {};
  const inputTokens = numNonNeg(u.inputTokens);
  const outputTokens = numNonNeg(u.outputTokens);
  const cacheReadTokens = numNonNeg(u.cacheReadTokens);
  const cacheWriteTokens = numNonNeg(u.cacheWriteTokens);
  const reasoningTokens = numNonNeg(u.reasoningTokens);

  let inputUsd = (inputTokens * rates.input) / 1e6;
  let outputUsd = (outputTokens * rates.output) / 1e6;
  let cacheReadUsd = (cacheReadTokens * (rates.cacheRead || 0)) / 1e6;
  let cacheWriteUsd = (cacheWriteTokens * (rates.cacheWrite || 0)) / 1e6;
  let estimated = false;

  // Auxiliary audio/TTS endpoints that do not return token usage
  const totalReported = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
  if (totalReported === 0 && endpoint) {
    if (/\/audio\/speech(?:\/|$)/.test(endpoint) && requestBytes > 0) {
      // ~$15 / 1M chars (~1 byte/char rough estimate for JSON input)
      inputUsd = (Math.max(1, requestBytes) * 15) / 1e6;
      estimated = true;
    } else if (/\/audio\/transcriptions(?:\/|$)/.test(endpoint) && requestBytes > 0) {
      // Rough estimate: 16kHz 16-bit PCM = 32 KB/s, ~$0.006/min
      const estMinutes = Math.max(0.1, requestBytes / (32000 * 60));
      inputUsd = estMinutes * 0.006;
      estimated = true;
    } else if (responseBytes > 0 && /\/(messages|chat\/completions|responses|generateContent)/.test(endpoint)) {
      // Conservative safety fallback if an OpenAI-compatible stream omitted usage
      const estOut = Math.ceil(responseBytes / 4);
      outputUsd = (estOut * rates.output) / 1e6;
      estimated = true;
    }
  }

  const totalUsd = Math.round((inputUsd + outputUsd + cacheReadUsd + cacheWriteUsd) * 1e8) / 1e8;
  return {
    inputUsd,
    outputUsd,
    cacheReadUsd,
    cacheWriteUsd,
    totalUsd,
    estimated,
    priceSource: rates.source,
  };
}

// ---- Usage Extraction (JSON + Incremental SSE) ----------------------------

function extractModelFromRequest(pathname, bodyText = '') {
  const gemMatch = /\/models\/([^/:?#]+)/.exec(String(pathname || ''));
  if (gemMatch) return decodeURIComponent(gemMatch[1]);
  if (bodyText && bodyText.length <= 2 * 1024 * 1024) {
    try {
      const parsed = JSON.parse(bodyText);
      if (parsed && typeof parsed.model === 'string' && parsed.model.trim()) {
        return parsed.model.trim().slice(0, 160);
      }
    } catch {}
  }
  return '';
}

function emptyUsage(model = '') {
  return {
    model: String(model || ''),
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    found: false,
  };
}

function finalizeUsageTotals(u) {
  u.totalTokens = u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  return u;
}

function applyUsageObject(target, rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return false;
  let found = false;

  // Anthropic format: input_tokens (non-cached), cache_read_input_tokens, cache_creation_input_tokens, output_tokens
  if (
    rawUsage.cache_read_input_tokens !== undefined
    || rawUsage.cache_creation_input_tokens !== undefined
    || (rawUsage.input_tokens !== undefined && rawUsage.prompt_tokens === undefined && !rawUsage.input_tokens_details)
  ) {
    if (rawUsage.input_tokens !== undefined) {
      target.inputTokens = numNonNeg(rawUsage.input_tokens);
      found = true;
    }
    if (rawUsage.output_tokens !== undefined) {
      target.outputTokens = numNonNeg(rawUsage.output_tokens);
      found = true;
    }
    if (rawUsage.cache_read_input_tokens !== undefined) {
      target.cacheReadTokens = numNonNeg(rawUsage.cache_read_input_tokens);
      found = true;
    }
    if (rawUsage.cache_creation_input_tokens !== undefined) {
      target.cacheWriteTokens = numNonNeg(rawUsage.cache_creation_input_tokens);
      found = true;
    }
    if (found) target.found = true;
    return found;
  }

  // OpenAI Responses API format: input_tokens (includes cached_tokens), output_tokens (includes reasoning_tokens)
  if (rawUsage.input_tokens !== undefined || rawUsage.input_tokens_details) {
    const cached = numNonNeg(rawUsage.input_tokens_details && rawUsage.input_tokens_details.cached_tokens);
    const rawIn = numNonNeg(rawUsage.input_tokens);
    target.cacheReadTokens = cached;
    target.inputTokens = Math.max(0, rawIn - cached);
    target.outputTokens = numNonNeg(rawUsage.output_tokens);
    target.reasoningTokens = numNonNeg(rawUsage.output_tokens_details && rawUsage.output_tokens_details.reasoning_tokens);
    target.found = true;
    return true;
  }

  // OpenAI Chat Completions / Embeddings format: prompt_tokens (includes cached), completion_tokens
  if (rawUsage.prompt_tokens !== undefined || rawUsage.completion_tokens !== undefined) {
    const cached = numNonNeg(rawUsage.prompt_tokens_details && rawUsage.prompt_tokens_details.cached_tokens);
    const rawPrompt = numNonNeg(rawUsage.prompt_tokens);
    target.cacheReadTokens = cached;
    target.inputTokens = Math.max(0, rawPrompt - cached);
    target.outputTokens = numNonNeg(rawUsage.completion_tokens);
    target.reasoningTokens = numNonNeg(rawUsage.completion_tokens_details && rawUsage.completion_tokens_details.reasoning_tokens);
    target.found = true;
    return true;
  }

  // Google Gemini / Vertex usageMetadata format
  if (rawUsage.promptTokenCount !== undefined || rawUsage.candidatesTokenCount !== undefined) {
    const cached = numNonNeg(rawUsage.cachedContentTokenCount);
    const rawPrompt = numNonNeg(rawUsage.promptTokenCount);
    target.cacheReadTokens = cached;
    target.inputTokens = Math.max(0, rawPrompt - cached);
    target.outputTokens = numNonNeg(rawUsage.candidatesTokenCount);
    target.reasoningTokens = numNonNeg(rawUsage.thoughtsTokenCount);
    target.found = true;
    return true;
  }

  return false;
}

function extractUsageFromJson(providerType, payload, fallbackModel = '') {
  const out = emptyUsage(fallbackModel);
  if (!payload || typeof payload !== 'object') return out;
  if (typeof payload.model === 'string' && payload.model) out.model = payload.model;
  else if (typeof payload.modelVersion === 'string' && payload.modelVersion) out.model = payload.modelVersion;
  else if (payload.message && typeof payload.message.model === 'string') out.model = payload.message.model;
  else if (payload.response && typeof payload.response.model === 'string') out.model = payload.response.model;

  if (payload.usage) applyUsageObject(out, payload.usage);
  if (payload.usageMetadata) applyUsageObject(out, payload.usageMetadata);
  if (payload.message && payload.message.usage) applyUsageObject(out, payload.message.usage);
  if (payload.response && payload.response.usage) applyUsageObject(out, payload.response.usage);
  return finalizeUsageTotals(out);
}

function createSseUsageAccumulator(providerType, fallbackModel = '') {
  const state = emptyUsage(fallbackModel);
  let carry = '';
  let dataLines = [];

  function processEventPayload(raw) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let obj;
    try { obj = JSON.parse(trimmed); } catch { return; }
    if (!obj || typeof obj !== 'object') return;

    if (typeof obj.model === 'string' && obj.model) state.model = obj.model;
    if (typeof obj.modelVersion === 'string' && obj.modelVersion) state.model = obj.modelVersion;

    // Anthropic SSE: message_start carries input + cache tokens; message_delta carries cumulative output_tokens
    if (obj.type === 'message_start' && obj.message) {
      if (obj.message.model) state.model = obj.message.model;
      if (obj.message.usage) applyUsageObject(state, obj.message.usage);
      return;
    }
    if (obj.type === 'message_delta' && obj.usage) {
      if (obj.usage.output_tokens !== undefined) {
        state.outputTokens = numNonNeg(obj.usage.output_tokens);
        state.found = true;
      }
      if (obj.usage.input_tokens !== undefined && state.inputTokens === 0) {
        state.inputTokens = numNonNeg(obj.usage.input_tokens);
        state.found = true;
      }
      return;
    }

    // OpenAI Responses API SSE: response.completed
    if ((obj.type === 'response.completed' || obj.type === 'response.done') && obj.response) {
      if (obj.response.model) state.model = obj.response.model;
      if (obj.response.usage) applyUsageObject(state, obj.response.usage);
      return;
    }

    // OpenAI Chat Completions SSE (usage chunk)
    if (obj.usage) applyUsageObject(state, obj.usage);

    // Google Gemini SSE
    if (obj.usageMetadata) applyUsageObject(state, obj.usageMetadata);
  }

  function flushEvent() {
    if (!dataLines.length) return;
    const joined = dataLines.join('\n');
    dataLines = [];
    processEventPayload(joined);
  }

  function pushText(chunkText) {
    if (!chunkText) return;
    carry += chunkText;
    let idx;
    while ((idx = carry.indexOf('\n')) !== -1) {
      const line = carry.slice(0, idx).replace(/\r$/, '');
      carry = carry.slice(idx + 1);
      if (line === '') {
        flushEvent();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    // Bound partial line buffer against pathological non-newline streams
    if (carry.length > 256 * 1024) carry = carry.slice(-64 * 1024);
  }

  function finish() {
    if (carry.startsWith('data:')) {
      dataLines.push(carry.slice(5).trimStart());
    }
    carry = '';
    flushEvent();
    return finalizeUsageTotals({ ...state });
  }

  return { pushText, finish };
}

// ---- Multi-Dimensional Spend & Circuit-Breaker Engine ---------------------

/**
 * Evaluates all applicable spend budgets (company, person, project, groups ×
 * daily/monthly) and active-run circuit breakers (`maxRunUsd`, `maxRunRequests`,
 * `maxRunTokens`).
 */
function evaluateBudgetStanding({
  config,
  legacyBudgets = null,
  spend = {},
  runState = null,
  context = {},
  now = Date.now(),
} = {}) {
  const cfg = normalizeAiGatewayConfig(config);
  const budgets = cfg.budgets;
  const breakers = cfg.circuitBreakers;
  const softPct = breakers.softWarnPct || 80;
  const userId = context.userId ? String(context.userId) : '';
  const projectId = context.projectId ? String(context.projectId) : '';
  const groups = Array.isArray(context.groups)
    ? [...new Set(context.groups.map(g => String(g || '').trim().toLowerCase()).filter(Boolean))]
    : [];

  const dayReset = nextUtcDayIso(now);
  const monthReset = nextUtcMonthIso(now);

  const checks = [];
  const hardViolations = [];
  const softWarnings = [];

  function checkUsdLimit({ dimension, scopeId, label, window, spentUsd, limitUsd, resetsAt }) {
    if (limitUsd == null) return;
    const spent = Math.max(0, Number(spentUsd) || 0);
    const limit = Math.max(0, Number(limitUsd));
    const pct = limit === 0 ? (spent > 0 ? 100 : 100) : Math.round((spent / limit) * 10000) / 100;
    const remainingUsd = Math.max(0, Math.round((limit - spent) * 10000) / 10000);
    const exceeded = limit === 0 ? true : spent >= limit;
    const warning = !exceeded && pct >= softPct;
    const status = exceeded ? 'exceeded' : (warning ? 'warning' : 'ok');
    const item = {
      dimension,
      scopeId,
      label,
      window,
      spentUsd: Math.round(spent * 10000) / 10000,
      limitUsd: limit,
      pct,
      remainingUsd,
      resetsAt,
      status,
    };
    checks.push(item);
    if (exceeded) {
      hardViolations.push({
        ...item,
        code: 'BUDGET_EXCEEDED',
        message: `${label} ${window} AI budget exceeded ($${spent.toFixed(2)} / $${limit.toFixed(2)}). Resets ${resetsAt}.`,
      });
    } else if (warning) {
      softWarnings.push({
        ...item,
        code: 'BUDGET_SOFT_WARN',
        message: `${label} ${window} AI budget reached ${Math.round(pct)}% ($${spent.toFixed(2)} / $${limit.toFixed(2)}).`,
      });
    }
  }

  // 1. Company total (daily + monthly)
  const compSpend = spend.company || {};
  checkUsdLimit({ dimension: 'company', scopeId: 'company', label: 'Company', window: 'daily', spentUsd: compSpend.dailyUsd, limitUsd: budgets.company.dailyUsd, resetsAt: dayReset });
  checkUsdLimit({ dimension: 'company', scopeId: 'company', label: 'Company', window: 'monthly', spentUsd: compSpend.monthlyUsd, limitUsd: budgets.company.monthlyUsd, resetsAt: monthReset });

  // 2. Person (daily + monthly; falls back to defaultPerson and legacy settings.budgets)
  if (userId) {
    const pRule = budgets.people[userId] || {};
    const legacyMonthly = legacyBudgets && typeof legacyBudgets === 'object'
      ? ((legacyBudgets.people && legacyBudgets.people[userId] != null)
          ? legacyBudgets.people[userId]
          : (legacyBudgets.monthlyPerPerson != null ? legacyBudgets.monthlyPerPerson : null))
      : null;
    const dailyLim = pRule.dailyUsd != null ? pRule.dailyUsd : budgets.defaultPerson.dailyUsd;
    const monthlyLim = pRule.monthlyUsd != null
      ? pRule.monthlyUsd
      : (budgets.defaultPerson.monthlyUsd != null ? budgets.defaultPerson.monthlyUsd : legacyMonthly);
    const pSpend = spend.person || {};
    const pLabel = context.userName ? `Person (${context.userName})` : `Person (${userId})`;
    checkUsdLimit({ dimension: 'person', scopeId: userId, label: pLabel, window: 'daily', spentUsd: pSpend.dailyUsd, limitUsd: dailyLim, resetsAt: dayReset });
    checkUsdLimit({ dimension: 'person', scopeId: userId, label: pLabel, window: 'monthly', spentUsd: pSpend.monthlyUsd, limitUsd: monthlyLim, resetsAt: monthReset });
  }

  // 3. Project (daily + monthly; falls back to defaultProject)
  if (projectId) {
    const projRule = budgets.projects[projectId] || {};
    const dailyLim = projRule.dailyUsd != null ? projRule.dailyUsd : budgets.defaultProject.dailyUsd;
    const monthlyLim = projRule.monthlyUsd != null ? projRule.monthlyUsd : budgets.defaultProject.monthlyUsd;
    const projSpend = spend.project || {};
    checkUsdLimit({ dimension: 'project', scopeId: projectId, label: `Project (${projectId})`, window: 'daily', spentUsd: projSpend.dailyUsd, limitUsd: dailyLim, resetsAt: dayReset });
    checkUsdLimit({ dimension: 'project', scopeId: projectId, label: `Project (${projectId})`, window: 'monthly', spentUsd: projSpend.monthlyUsd, limitUsd: monthlyLim, resetsAt: monthReset });
  }

  // 4. Team groups (daily + monthly for every group the user belongs to)
  const groupSpends = spend.groups || {};
  for (const gid of groups) {
    const gRule = budgets.groups[gid];
    if (!gRule) continue;
    const gs = groupSpends[gid] || {};
    checkUsdLimit({ dimension: 'group', scopeId: gid, label: `Group (${gid})`, window: 'daily', spentUsd: gs.dailyUsd, limitUsd: gRule.dailyUsd, resetsAt: dayReset });
    checkUsdLimit({ dimension: 'group', scopeId: gid, label: `Group (${gid})`, window: 'monthly', spentUsd: gs.monthlyUsd, limitUsd: gRule.monthlyUsd, resetsAt: monthReset });
  }

  // 5. Active run mid-run circuit breaker caps
  if (breakers.enabled && runState) {
    const maxRunUsd = runState.maxRunUsd !== undefined ? runState.maxRunUsd : breakers.maxRunUsd;
    if (maxRunUsd != null) {
      checkUsdLimit({
        dimension: 'run',
        scopeId: runState.runId || 'run',
        label: 'Active run',
        window: 'run',
        spentUsd: runState.costUsd || 0,
        limitUsd: maxRunUsd,
        resetsAt: null,
      });
    }
    const maxRunReqs = runState.maxRunRequests !== undefined ? runState.maxRunRequests : breakers.maxRunRequests;
    if (maxRunReqs != null && (runState.requests || 0) >= maxRunReqs) {
      hardViolations.push({
        dimension: 'run',
        scopeId: runState.runId || 'run',
        label: 'Active run',
        window: 'run',
        code: 'BUDGET_EXCEEDED',
        spentUsd: Math.round((runState.costUsd || 0) * 10000) / 10000,
        limitUsd: maxRunUsd,
        observed: runState.requests || 0,
        limit: maxRunReqs,
        message: `Active run request cap exceeded (${runState.requests} / ${maxRunReqs} model calls).`,
      });
    }
    const maxRunTokens = breakers.maxRunTokens;
    if (maxRunTokens != null && (runState.totalTokens || 0) >= maxRunTokens) {
      hardViolations.push({
        dimension: 'run',
        scopeId: runState.runId || 'run',
        label: 'Active run',
        window: 'run',
        code: 'BUDGET_EXCEEDED',
        spentUsd: Math.round((runState.costUsd || 0) * 10000) / 10000,
        limitUsd: maxRunUsd,
        observed: runState.totalTokens || 0,
        limit: maxRunTokens,
        message: `Active run token cap exceeded (${runState.totalTokens} / ${maxRunTokens} tokens).`,
      });
    }
  }

  return {
    allowed: hardViolations.length === 0,
    hardViolations,
    softWarnings,
    checks,
  };
}

/**
 * Evaluates runaway-loop circuit breakers for an active run BEFORE forwarding:
 *   1. Excessive calls per minute (`maxRequestsPerMinute`)
 *   2. Rapid identical upstream errors (`maxIdenticalErrors` within `errorWindowSec`)
 *   3. Rapid identical request payloads (`maxRapidIdenticalRequests` within `rapidRequestWindowSec`)
 */
function evaluateRunawayLoop({ breakers, runState, requestFingerprint = '', now = Date.now() } = {}) {
  const cfg = normalizeCircuitBreakersConfig(breakers);
  if (!cfg.enabled || !runState) {
    return { tripped: false };
  }

  // 1. Calls per minute (sliding 60s window)
  if (cfg.maxRequestsPerMinute != null) {
    const cutoff = now - 60_000;
    const recent = (runState.requestTimestamps || []).filter(ts => ts >= cutoff);
    if (recent.length >= cfg.maxRequestsPerMinute) {
      return {
        tripped: true,
        code: 'RUNAWAY_LOOP_TRIPPED',
        reason: 'rate_limit',
        metric: 'requests_per_minute',
        observed: recent.length + 1,
        limit: cfg.maxRequestsPerMinute,
        message: `Runaway loop circuit breaker tripped: ${recent.length + 1} calls in 60s exceeds limit of ${cfg.maxRequestsPerMinute}/min.`,
      };
    }
  }

  // 2. Identical consecutive / windowed errors
  if (cfg.maxIdenticalErrors != null && Array.isArray(runState.recentErrors) && runState.recentErrors.length >= cfg.maxIdenticalErrors) {
    const errCutoff = now - (cfg.errorWindowSec || 120) * 1000;
    const counts = new Map();
    for (const e of runState.recentErrors) {
      if (!e || e.ts < errCutoff) continue;
      const sig = String(e.sig || e.status || 'err');
      const next = (counts.get(sig) || 0) + 1;
      counts.set(sig, next);
      if (next >= cfg.maxIdenticalErrors) {
        return {
          tripped: true,
          code: 'RUNAWAY_LOOP_TRIPPED',
          reason: 'identical_errors',
          metric: 'identical_errors',
          observed: next,
          limit: cfg.maxIdenticalErrors,
          message: `Runaway loop circuit breaker tripped: ${next} identical upstream errors (${sig}) in ${cfg.errorWindowSec}s.`,
        };
      }
    }
  }

  // 3. Rapid identical request payloads
  if (cfg.maxRapidIdenticalRequests != null && requestFingerprint) {
    const reqCutoff = now - (cfg.rapidRequestWindowSec || 60) * 1000;
    const sameCount = (runState.recentFingerprints || []).filter(x => x && x.ts >= reqCutoff && x.fp === requestFingerprint).length;
    if (sameCount + 1 >= cfg.maxRapidIdenticalRequests) {
      return {
        tripped: true,
        code: 'RUNAWAY_LOOP_TRIPPED',
        reason: 'identical_requests',
        metric: 'identical_requests',
        observed: sameCount + 1,
        limit: cfg.maxRapidIdenticalRequests,
        message: `Runaway loop circuit breaker tripped: ${sameCount + 1} identical model requests within ${cfg.rapidRequestWindowSec}s.`,
      };
    }
  }

  return { tripped: false };
}

function fingerprintRequest(providerId, pathname, bodyBuffer) {
  const h = crypto.createHash('sha256');
  h.update(String(providerId || ''));
  h.update('\0');
  h.update(String(pathname || ''));
  h.update('\0');
  if (bodyBuffer && bodyBuffer.length) {
    h.update(bodyBuffer.length > 65536 ? bodyBuffer.subarray(0, 65536) : bodyBuffer);
  }
  return h.digest('hex').slice(0, 24);
}

// ---- Per-Person Tool Credentials Validation & Env Builder -----------------

function validateToolCredentialInput({ kind, label = '', secret = '', meta = {} } = {}) {
  const k = cleanStr(kind, 40).toLowerCase();
  if (!TOOL_CREDENTIAL_KINDS.includes(k)) {
    return { ok: false, error: `Unknown tool credential kind: ${kind}. Expected one of: ${TOOL_CREDENTIAL_KINDS.join(', ')}` };
  }
  const spec = TOOL_CREDENTIAL_CATALOG[k];
  const cleanLabel = cleanStr(label, 80) || spec.label;
  const rawMeta = meta && typeof meta === 'object' && !Array.isArray(meta) ? meta : {};
  const cleanMeta = {};

  if (k === 'git-identity') {
    const name = cleanStr(rawMeta.name || '', 100);
    const email = cleanStr(rawMeta.email || '', 160);
    if (!name || !email) {
      return { ok: false, error: 'Git identity requires both name and email.' };
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: 'Git identity email does not look like a valid email address.' };
    }
    cleanMeta.name = name;
    cleanMeta.email = email;
    return { ok: true, kind: k, label: cleanLabel, secret: '', meta: cleanMeta };
  }

  const secretStr = typeof secret === 'string' ? secret.trim() : '';
  if (spec.secretRequired && !secretStr) {
    return { ok: false, error: `${spec.label} requires a non-empty token or secret.` };
  }
  if (/[\0\r\n]/.test(secretStr)) {
    return { ok: false, error: 'Credential value must not contain NUL or newline characters.' };
  }
  if (Buffer.byteLength(secretStr, 'utf8') > 16 * 1024) {
    return { ok: false, error: 'Credential value exceeds maximum size (16 KiB).' };
  }

  if (k === 'github' || k === 'gitlab') {
    const host = cleanStr(rawMeta.host || '', 120);
    if (host) {
      if (!/^[a-z0-9.-]+(?::\d+)?$/i.test(host)) {
        return { ok: false, error: 'Host must be a valid hostname (e.g. github.com or git.company.internal).' };
      }
      cleanMeta.host = host;
    }
  } else if (k === 'jira') {
    const email = cleanStr(rawMeta.email || '', 160);
    const baseUrl = rawMeta.baseUrl ? normalizeHttpUrl(rawMeta.baseUrl) : '';
    if (rawMeta.baseUrl && !baseUrl) {
      return { ok: false, error: 'Jira baseUrl must be a valid http:// or https:// URL.' };
    }
    if (email) cleanMeta.email = email;
    if (baseUrl) cleanMeta.baseUrl = baseUrl;
  } else if (k === 'mcp-bearer') {
    const serverName = cleanStr(rawMeta.serverName || '', 64);
    let envVar = cleanStr(rawMeta.envVar || '', 64).toUpperCase();
    if (!envVar && serverName) {
      envVar = 'MCP_BEARER_' + serverName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    }
    if (!envVar || !ENV_VAR_RE.test(envVar)) {
      return { ok: false, error: 'MCP bearer credential requires a valid envVar (e.g. MCP_BEARER_NOTION) or serverName.' };
    }
    if (FORBIDDEN_TOOL_ENV_KEYS.has(envVar)) {
      return { ok: false, error: `Environment variable "${envVar}" is reserved and cannot be overridden by a personal tool credential.` };
    }
    cleanMeta.serverName = serverName || envVar;
    cleanMeta.envVar = envVar;
  }

  return { ok: true, kind: k, label: cleanLabel, secret: secretStr, meta: cleanMeta };
}

function buildToolEnvFromCredentials(decryptedCreds = []) {
  const env = {};
  for (const cred of Array.isArray(decryptedCreds) ? decryptedCreds : []) {
    if (!cred || !cred.kind) continue;
    const meta = cred.meta || {};
    const secret = String(cred.secret || '').trim();
    const put = (k, v) => {
      if (!k || !v || FORBIDDEN_TOOL_ENV_KEYS.has(k)) return;
      if (/[\0\r\n]/.test(String(v))) return;
      env[k] = String(v);
    };

    if (cred.kind === 'github' && secret) {
      put('GH_TOKEN', secret);
      put('GITHUB_TOKEN', secret);
      if (meta.host) put('GH_HOST', meta.host);
    } else if (cred.kind === 'gitlab' && secret) {
      put('GITLAB_TOKEN', secret);
      put('GL_TOKEN', secret);
      if (meta.host) put('GITLAB_HOST', meta.host);
    } else if (cred.kind === 'linear' && secret) {
      put('LINEAR_API_KEY', secret);
    } else if (cred.kind === 'jira' && secret) {
      put('JIRA_API_TOKEN', secret);
      if (meta.email) put('JIRA_EMAIL', meta.email);
      if (meta.baseUrl) put('JIRA_BASE_URL', meta.baseUrl);
    } else if (cred.kind === 'mcp-bearer' && secret && meta.envVar && ENV_VAR_RE.test(meta.envVar)) {
      put(meta.envVar, secret);
    } else if (cred.kind === 'git-identity') {
      if (meta.name) {
        put('GIT_AUTHOR_NAME', meta.name);
        put('GIT_COMMITTER_NAME', meta.name);
      }
      if (meta.email) {
        put('GIT_AUTHOR_EMAIL', meta.email);
        put('GIT_COMMITTER_EMAIL', meta.email);
      }
    }
  }
  return env;
}

module.exports = {
  PROVIDER_TYPES,
  AUTH_MODES,
  BILLING_MODES,
  HARNESS_IDS,
  PROVIDER_CATALOG,
  DEFAULT_CIRCUIT_BREAKERS,
  DEFAULT_MODEL_PRICING,
  FALLBACK_MODEL_PRICING,
  TOOL_CREDENTIAL_KINDS,
  TOOL_CREDENTIAL_CATALOG,
  FORBIDDEN_TOOL_ENV_KEYS,
  GRANT_TOKEN_PREFIX,
  GRANT_TOKEN_RE,
  maskSecret,
  redactGatewaySecrets,
  normalizeHttpUrl,
  utcDayKey,
  utcMonthKey,
  nextUtcDayIso,
  nextUtcMonthIso,
  normalizeProviderConfig,
  validateProviderConfig,
  normalizeBudgetsConfig,
  normalizeCircuitBreakersConfig,
  normalizeBillingPolicy,
  normalizePricingOverrides,
  normalizeAiGatewayConfig,
  resolveEffectiveBillingPolicy,
  buildHarnessGatewayConfig,
  buildAiServicesGatewayConfig,
  extractGrantToken,
  parseGatewayRequestPath,
  resolveUpstreamUrl,
  buildUpstreamHeaders,
  resolveModelPricing,
  estimateRequestCost,
  extractModelFromRequest,
  extractUsageFromJson,
  createSseUsageAccumulator,
  evaluateBudgetStanding,
  evaluateRunawayLoop,
  fingerprintRequest,
  validateToolCredentialInput,
  buildToolEnvFromCredentials,
};
