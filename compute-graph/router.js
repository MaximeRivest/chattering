'use strict';
// compute-graph/router.js — Verified Capability-Aware Harness × Model × Quota Router.
//
// Enforces exact capability fit in BOTH directions:
//   - Never starves a node of a capability it genuinely needs (e.g. `web_search`
//     never routes to tool-less `ai-programs.js` or `pi` read-only `look` mode).
//   - Never over-provisions a simple zero-tool or mechanical step with a heavy
//     coding-agent loop.
//
// Baseline profiles are verified directly against `v2/hands/adapters/*.js`,
// `v2/protocol/project-memory.js`, and `harness/single-turn.js`.
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const { HARNESS_MAX_PROMPT_BYTES } = require('../v2/protocol/project-memory.js');

// Verified capability baselines grounded in actual Chattering adapters.
const EXECUTOR_PROFILES = Object.freeze({
  mechanical: Object.freeze({
    kind: 'mechanical',
    provides: Object.freeze(['repo_read', 'repo_write', 'shell_exec', 'records_read']),
    maxPromptBytes: null,
    nativeFork: false,
    steer: false,
    supportsLook: true,
    supportsAsk: true,
    supportsFull: true,
  }),
  tool_less: Object.freeze({
    kind: 'tool_less',
    // Strictly zero tools (`ai-programs.js` TEXT_ONLY; `agy-single-turn-hook.js --deny-tool`).
    provides: Object.freeze([]),
    maxPromptBytes: null,
    nativeFork: false,
    steer: false,
    supportsLook: true,
    supportsAsk: true,
    supportsFull: true,
    supportedHarnesses: Object.freeze(['pi', 'agy', 'claude', 'codex', 'jev', 'voice']),
  }),
  agy: Object.freeze({
    kind: 'agent',
    provides: Object.freeze(['web_search', 'repo_read', 'repo_write', 'shell_exec', 'records_read', 'images']),
    maxPromptBytes: HARNESS_MAX_PROMPT_BYTES.agy || 186000,
    nativeFork: false,
    steer: false,
  }),
  claude: Object.freeze({
    kind: 'agent',
    provides: Object.freeze(['web_search', 'repo_read', 'repo_write', 'shell_exec', 'records_read', 'native_fork', 'images']),
    maxPromptBytes: null,
    nativeFork: true,
    steer: false,
  }),
  codex: Object.freeze({
    kind: 'agent',
    provides: Object.freeze(['web_search', 'repo_read', 'repo_write', 'shell_exec', 'records_read', 'native_fork', 'steer', 'images']),
    maxPromptBytes: null,
    nativeFork: true,
    steer: true,
  }),
  pi: Object.freeze({
    kind: 'agent',
    // Verified `v2/hands/adapters/pi.js:488`: `look` mode uses `--tools read,grep,find,ls` (NO native web_search).
    provides: Object.freeze(['repo_read', 'repo_write', 'shell_exec', 'records_read', 'native_fork', 'steer', 'images']),
    maxPromptBytes: null,
    nativeFork: true,
    steer: true,
  }),
  muse: Object.freeze({
    kind: 'agent',
    provides: Object.freeze(['repo_read', 'repo_write', 'shell_exec', 'records_read', 'native_fork', 'images']),
    maxPromptBytes: null,
    nativeFork: true,
    steer: false,
  }),
});

function inferModelFamily(harness, modelId = '') {
  const s = String(modelId || '').toLowerCase();
  if (/claude|anthropic|opus|sonnet|haiku|fable/.test(s)) return 'anthropic';
  if (/gpt|openai|codex|astra|\bsol\b|\bluna\b|\bterra\b|\bo[134]\b/.test(s)) return 'openai';
  if (/gemini|google|neon|carbon|argon|hydrogen|helium|vertex|gemma/.test(s)) return 'google';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/qwen/.test(s)) return 'qwen';
  if (/llama|meta/.test(s)) return 'meta';
  if (/mistral|codestral|devstral/.test(s)) return 'mistral';
  if (/grok|xai/.test(s)) return 'xai';
  if (/kimi|moonshot|(?:^|\/)k[23](?:\.\d+)?(?=$|[-/])/.test(s)) return 'moonshot';
  if (/glm/.test(s)) return 'zhipu';
  if (/muse/.test(s)) return 'muse';
  if (/jev/.test(s)) return 'typesafe';
  const h = String(harness || '').toLowerCase();
  if (h === 'claude') return 'anthropic';
  if (h === 'codex') return 'openai';
  if (h === 'agy') return 'google';
  return h || 'unknown';
}

const PRIMARY_PI_PROVIDERS = new Set([
  'claude-code',
  'openai-codex',
  'antigravity',
  'google-antigravity',
  'anthropic',
  'openai',
  'google-vertex',
  'google',
  'gemini',
  'xai',
  'kimi-coding',
  'moonshotai',
  'deepseek',
  'mistral',
]);

const SUBSCRIPTION_PI_PROVIDERS = new Set([
  'claude-code',
  'openai-codex',
  'antigravity',
  'google-antigravity',
]);

function piProviderPrefix(harness, modelId = '') {
  if (harness !== 'pi') return '';
  const s = String(modelId || '');
  const idx = s.indexOf('/');
  return idx > 0 ? s.slice(0, idx).toLowerCase() : '';
}

/**
 * Detect named alternate / work accounts that must NEVER be silently selected
 * by automatic routing (only allowed when explicitly chosen in `pinSeat`,
 * `roster`, or `rolePreferences`).
 */
function isNamedAlternateSeat(harness, account = 'default', modelId = '') {
  const acct = String(account || 'default').trim().toLowerCase();
  if (acct && acct !== 'default') return true;
  if (harness === 'pi') {
    const prov = piProviderPrefix(harness, modelId);
    if (/^(claude-code|openai-codex|antigravity|google-antigravity)-.+/.test(prov)) {
      return true;
    }
  }
  return false;
}

/**
 * Detect secondary aggregator / local-small / specialty Pi providers (e.g.
 * `openrouter`, `fireworks`, `homelab`, `lightning`, `recordant`). Kept out of
 * automatic frontier routing whenever primary seats exist, unless explicitly
 * chosen in `pinSeat` or `roster`.
 */
function isSecondaryPiProvider(harness, modelId = '') {
  if (harness !== 'pi') return false;
  const prov = piProviderPrefix(harness, modelId);
  if (!prov) return false;
  if (isNamedAlternateSeat(harness, 'default', modelId)) return false;
  return !PRIMARY_PI_PROVIDERS.has(prov);
}

/**
 * Shared subscription / billing pool key used both for quota cooldown checks
 * and for spreading concurrent workers across distinct real subscriptions.
 */
function subscriptionPoolKey(harness, account = 'default', modelId = '') {
  const acct = String(account || 'default').trim() || 'default';
  if (harness === 'pi') {
    const prov = piProviderPrefix(harness, modelId);
    if (prov === 'claude-code') return 'pool:claude:default';
    if (prov.startsWith('claude-code-')) return `pool:claude:${prov.slice('claude-code-'.length)}`;
    if (prov === 'openai-codex') return 'pool:codex:default';
    if (prov.startsWith('openai-codex-')) return `pool:codex:${prov.slice('openai-codex-'.length)}`;
    if (prov === 'antigravity' || prov === 'google-antigravity') return 'pool:agy:default';
    return `pool:pi:${acct}:${prov || 'default'}`;
  }
  return `pool:${harness}:${acct}`;
}

function isSubscriptionBackedSeat(harness, modelId = '') {
  if (harness === 'codex' || harness === 'agy' || harness === 'claude' || harness === 'muse') return true;
  if (harness === 'pi') {
    const prov = piProviderPrefix(harness, modelId);
    if (!prov || SUBSCRIPTION_PI_PROVIDERS.has(prov)) return true;
    if (/^(claude-code|openai-codex|antigravity|google-antigravity)-.+/.test(prov)) return true;
  }
  return false;
}

/**
 * Parse a comparable numeric generation number from a model identifier while
 * stripping provider prefixes, release dates, context-window sizes, and tags.
 * Examples:
 *   - `claude-code/claude-opus-5-6` -> 5.6
 *   - `claude-opus-4-6`             -> 4.6
 *   - `gpt-6.3-astra`               -> 6.3
 *   - `gemini-4-neon`               -> 4.0
 *   - `xai/grok-4.7`                -> 4.7
 *   - `kimi-coding/k3.1-pro`        -> 3.1
 *   - `gemini-helium`               -> null
 */
function extractModelVersion(modelId = '') {
  let slug = String(modelId || '').trim().toLowerCase();
  if (!slug) return null;
  const lastSlash = slug.lastIndexOf('/');
  if (lastSlash >= 0) slug = slug.slice(lastSlash + 1);
  slug = slug.replace(/:.*$/, '');
  // Strip ISO / release date stamps, revision counters, parameter/context sizes, and tags
  slug = slug.replace(/-20\d{6}(?=$|-)/g, '');
  slug = slug.replace(/-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?=$|-)/g, '');
  slug = slug.replace(/-\d+(?:\.\d+)?[kmb](?=$|-)/g, '');
  slug = slug.replace(/-(?:preview|exp|latest|customtools|highspeed|it|thinking|code)(?=$|-)/g, '');
  slug = slug.replace(/-\d{3,4}$/g, '');

  const toNum = (majStr, minStr = '0') => {
    const maj = Number(majStr);
    const min = Number(minStr);
    if (!Number.isFinite(maj) || maj < 0 || maj > 99) return null;
    if (!Number.isFinite(min) || min < 0) return maj;
    return maj + (min >= 10 ? min / 100 : min / 10);
  };

  let m = /v(\d+)p(\d+)(?=$|[^0-9])/.exec(slug);
  if (m) return toNum(m[1], m[2]);

  m = /(?:^|[-_a-z])(\d+)\.(\d+)(?=$|[^0-9])/.exec(slug);
  if (m) return toNum(m[1], m[2]);

  m = /-(\d+)-(\d+)(?=$|[^0-9])/.exec(slug);
  if (m) return toNum(m[1], m[2]);

  m = /(?:^|[-_a-z])(\d+)(?=$|[-_])/.exec(slug);
  if (m) return toNum(m[1], '0');

  return null;
}

function isLightModel(modelId = '') {
  const s = String(modelId || '').toLowerCase();
  return /(?:^|[-_/])(haiku|flash|mini|luna|helium|hydrogen|argon|spark|fast|nano|lite|jev)(?=$|[-_/])/.test(s);
}

function modelTierScore(modelId = '') {
  const s = String(modelId || '').toLowerCase();
  if (isLightModel(s)) return 8;
  if (/opus|astra|neon|wonder-full|ultra|(?:^|[-_/])pro(?=$|[-_/])|grok-(?:4\.[5-9]|[5-9])/.test(s)) return 32;
  if (/sonnet|fable|\bsol\b|\bterra\b|carbon|wonder|codestral|devstral/.test(s)) return 20;
  return 16;
}

function normalizeRoster(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const harness = String(item.harness || item.agentId || item.id || '').trim();
    if (!harness) continue;
    const account = String(item.account || item.accountId || 'default').trim() || 'default';
    const model = item.model || item.modelId ? String(item.model || item.modelId).trim() : null;
    const effort = item.effort ? String(item.effort).trim() : null;
    out.push({ harness, account, model, effort });
  }
  return out;
}

function matchRosterEntry(roster, harness, account, modelId) {
  let accountMatch = null;
  for (const r of roster) {
    if (r.harness !== harness) continue;
    if (r.account !== account) continue;
    if (r.model && r.model === modelId) return { kind: 'exact', entry: r };
    if (!r.model && !accountMatch) accountMatch = { kind: 'account', entry: r };
  }
  return accountMatch;
}

function isExplicitlyAllowedSeat({ harness, account, modelId, pin, roster, rolePref }) {
  if (pin) {
    if (pin.account && pin.account === account) return true;
    if (pin.model && pin.model === modelId) return true;
  }
  if (rolePref) {
    if (rolePref.account && rolePref.account === account) return true;
    if (rolePref.model && rolePref.model === modelId) return true;
  }
  if (roster.length) {
    const m = matchRosterEntry(roster, harness, account, modelId);
    if (m) return true;
    // Also match if user explicitly listed a Pi provider/model under pi:default
    if (harness === 'pi' && roster.some(r => r.harness === 'pi' && r.model === modelId)) return true;
  }
  return false;
}

/**
 * Compute the live frontier version per model family from the currently
 * discovered catalog so generation scoring stays self-updating forever.
 */
function computeFamilyFrontiers(descriptors) {
  const byFamily = new Map();
  for (const desc of descriptors || []) {
    if (!desc || !desc.id || desc.available === false) continue;
    const harness = desc.id;
    const account = desc.account || 'default';
    const rawModels = Array.isArray(desc.models) && desc.models.length
      ? desc.models
      : (desc.defaultModelId ? [{ id: desc.defaultModelId }] : []);
    for (const m of rawModels) {
      const modelId = typeof m === 'string' ? m : (m && m.id);
      if (!modelId) continue;
      if (isNamedAlternateSeat(harness, account, modelId)) continue;
      if (isSecondaryPiProvider(harness, modelId)) continue;
      const ver = extractModelVersion(modelId);
      if (ver == null) continue;
      const family = inferModelFamily(harness, modelId);
      const light = isLightModel(modelId);
      let rec = byFamily.get(family);
      if (!rec) {
        rec = { flagshipMax: null, allMax: null };
        byFamily.set(family, rec);
      }
      if (rec.allMax == null || ver > rec.allMax) rec.allMax = ver;
      if (!light && (rec.flagshipMax == null || ver > rec.flagshipMax)) rec.flagshipMax = ver;
    }
  }
  return byFamily;
}

function frontierVersionScore(family, modelId, version, familyFrontiers) {
  if (version == null || !familyFrontiers) return { bonus: 0, label: null };
  const rec = familyFrontiers.get(family);
  if (!rec) return { bonus: 0, label: null };
  const ref = isLightModel(modelId)
    ? (rec.allMax != null ? rec.allMax : rec.flagshipMax)
    : (rec.flagshipMax != null ? rec.flagshipMax : rec.allMax);
  if (ref == null) return { bonus: 0, label: null };
  const lag = Math.max(0, ref - version);
  if (lag <= 0.01) return { bonus: 26, label: `v${version} frontier` };
  if (lag <= 0.15) return { bonus: 18, label: `v${version} near-frontier` };
  if (lag <= 0.35) return { bonus: 6, label: `v${version}` };
  const penalty = -Math.min(48, Math.round(lag * 32));
  return { bonus: penalty, label: `v${version} stale(-${lag.toFixed(1)})` };
}

function effectiveAgentProvides(harness, descriptor, accessMode) {
  const profile = EXECUTOR_PROFILES[harness];
  if (!profile) return new Set();
  const caps = new Set(profile.provides);
  const live = (descriptor && descriptor.capabilities) || {};

  if (live.nativeFork && live.nativeFork.state !== 'supported') caps.delete('native_fork');
  if (live.steer && live.steer.state !== 'supported') caps.delete('steer');
  if (live.images && live.images.state !== 'supported') caps.delete('images');
  if (live.webSearch && live.webSearch.state === 'supported') caps.add('web_search');
  if (live.webSearch && live.webSearch.state !== 'supported') caps.delete('web_search');

  // Read-only `look` mode NEVER provides write or shell mutation capabilities.
  if (accessMode === 'look') {
    caps.delete('repo_write');
    caps.delete('shell_exec');
  }
  return caps;
}

function seatQuotaState(harness, account, modelId, ctx = {}) {
  const nowMs = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  const reservePct = Number.isFinite(Number(ctx.reservePct)) ? Number(ctx.reservePct) : 10;
  const limits = ctx.planLimits || {};

  // Check explicit cooldowns map (`cooldowns[key] = ms`) plus underlying shared
  // subscription pool keys (e.g. `pi` using `claude-code/*` shares `claude:default`).
  const keys = [
    `${harness}:${account}:${modelId}`,
    `${harness}:${account}`,
    harness,
  ];
  if (harness === 'pi' && typeof modelId === 'string' && modelId.includes('/')) {
    const slash = modelId.indexOf('/');
    const prov = modelId.slice(0, slash).toLowerCase();
    const bare = modelId.slice(slash + 1);
    if (prov === 'claude-code') {
      keys.push(`claude:default:${bare}`, 'claude:default');
    } else if (prov.startsWith('claude-code-')) {
      const a = prov.slice('claude-code-'.length);
      keys.push(`claude:${a}:${bare}`, `claude:${a}`);
    } else if (prov === 'openai-codex') {
      keys.push(`codex:default:${bare}`, 'codex:default');
    } else if (prov === 'antigravity' || prov === 'google-antigravity') {
      keys.push(`agy:default:${bare}`, 'agy:default');
    }
  }

  const cooldowns = ctx.cooldowns || {};
  for (const k of keys) {
    const until = Number(cooldowns[k] || 0);
    if (until > nowMs) {
      return { ok: false, reason: 'cooldown', waitUntilMs: until, remainingPct: 0 };
    }
  }

  for (const k of keys) {
    const info = limits[k];
    if (!info || typeof info !== 'object') continue;
    const resetAt = Number(info.resetAtMs || info.exhaustedUntilMs || 0);
    const rem = info.remainingPct !== undefined && info.remainingPct !== null ? Number(info.remainingPct) : null;
    if (info.exhausted || (rem !== null && Number.isFinite(rem) && rem <= reservePct)) {
      return {
        ok: false,
        reason: rem !== null && rem <= reservePct ? `quota_below_reserve(${rem}%<=${reservePct}%)` : 'quota_exhausted',
        waitUntilMs: resetAt > nowMs ? resetAt : nowMs + 60000,
        remainingPct: rem != null ? rem : 0,
      };
    }
    if (rem !== null && Number.isFinite(rem)) {
      return { ok: true, remainingPct: rem };
    }
  }
  return { ok: true, remainingPct: 100 };
}

function roleAffinityScore(role, harness, modelId, needs, frontierBonus = 0) {
  let score = 0;
  const tier = modelTierScore(modelId);
  const light = isLightModel(modelId);

  if (role === 'research' || (needs && needs.includes('web_search'))) {
    if (harness === 'agy') score += 24;
    else if (harness === 'codex') score += 22;
    else if (harness === 'claude') score += 22;
    score += Math.round(tier * 0.6) + Math.round(frontierBonus * 0.8);
  } else if (role === 'plan' || role === 'propose' || role === 'audit') {
    score += tier + frontierBonus; // Prefer latest frontier reasoning models
    if (harness === 'codex' || harness === 'pi' || harness === 'claude' || harness === 'agy') score += 10;
    else if (harness === 'muse') score += 4;
  } else if (role === 'implement' || role === 'simplify') {
    score += tier + frontierBonus;
    if (harness === 'codex' || harness === 'pi' || harness === 'claude') score += 12;
    else if (harness === 'agy') score += 10;
    else if (harness === 'muse') score += 5;
  } else if (role === 'classify' || role === 'present') {
    // Anti-over-provisioning: prefer lighter/faster models for simple text/classification roles
    score += (light ? 30 : 12) + Math.round(frontierBonus * 0.3);
  } else {
    score += Math.round(tier * 0.6) + Math.round(frontierBonus * 0.6);
  }
  return score;
}

/**
 * Resolve the best eligible execution seat for a single compute-graph node.
 *
 * Guarantees:
 * - Hard capability matching (`needs ⊆ provides`) — never fakes a missing tool.
 * - Strict respect for `pinSeat` and account isolation — named alternate/work
 *   accounts (`account !== 'default'`, `claude-code-<name>/*`) are NEVER
 *   selected automatically unless explicitly chosen in `pinSeat`, `roster`, or
 *   `rolePreferences`.
 * - Self-updating frontier generation scoring derived from live `descriptors`.
 * - Parallel load & family spreading across active/recent seats.
 * - Explicit machine-readable rejection reasons when no seat qualifies.
 */
function resolveNodeSeat(node, ctx = {}) {
  const needs = Array.isArray(node.needs) ? node.needs : [];
  const accessMode = node.accessMode || (needs.includes('repo_write') || needs.includes('shell_exec') ? 'full' : 'look');
  const rejections = [];

  // 1. Deterministic mechanical node (0 LLM tokens)
  if (node.kind === 'mechanical') {
    const prof = EXECUTOR_PROFILES.mechanical;
    const provides = new Set(prof.provides);
    const missing = needs.filter(c => !provides.has(c));
    if (missing.length) {
      return {
        ok: false,
        code: 'CAPABILITY_MISMATCH',
        message: `Mechanical node "${node.id}" cannot provide: ${missing.join(', ')}.`,
        rejections: [{ candidate: 'mechanical', code: 'CAPABILITY_MISMATCH', missing }],
      };
    }
    return {
      ok: true,
      seat: {
        executor: 'mechanical',
        harness: null,
        account: null,
        model: null,
        family: null,
        effort: null,
        accessMode,
        provides: [...provides],
      },
      requiresFileSpill: false,
      whyChosen: 'Deterministic mechanical op (0 tokens).',
      candidates: [],
    };
  }

  // 2. Strictly tool-less FunctAI / single-turn node (`ai-programs.js`)
  if (node.kind === 'tool_less') {
    if (needs.length > 0) {
      return {
        ok: false,
        code: 'CAPABILITY_MISMATCH',
        message: `Tool-less node "${node.id}" (ai-programs.js) cannot provide tools: ${needs.join(', ')}. Use kind "agent" with a capable harness instead.`,
        rejections: [{ candidate: 'tool_less', code: 'CAPABILITY_MISMATCH', missing: needs }],
      };
    }
    const pin = node.pinSeat || ctx.defaultToolLessSeat || { harness: 'pi', account: 'default', model: 'default' };
    const harness = pin.harness || 'pi';
    if (!EXECUTOR_PROFILES.tool_less.supportedHarnesses.includes(harness)) {
      return {
        ok: false,
        code: 'UNSUPPORTED_SINGLE_TURN_HARNESS',
        message: `Tool-less node "${node.id}" cannot run on harness "${harness}" (supported: ${EXECUTOR_PROFILES.tool_less.supportedHarnesses.join(', ')}).`,
        rejections: [{ candidate: harness, code: 'UNSUPPORTED_SINGLE_TURN_HARNESS' }],
      };
    }
    const maxBytes = harness === 'agy' ? EXECUTOR_PROFILES.agy.maxPromptBytes : null;
    if (maxBytes && node.promptBytes && node.promptBytes > maxBytes) {
      return {
        ok: false,
        code: 'PROMPT_BYTES_EXCEEDED',
        message: `Tool-less node "${node.id}" promptBytes (${node.promptBytes}) exceeds ${harness} cap (${maxBytes}) and tool-less calls cannot read spilled files.`,
        rejections: [{ candidate: `tool_less:${harness}`, code: 'PROMPT_BYTES_EXCEEDED', maxBytes, promptBytes: node.promptBytes }],
      };
    }
    const family = inferModelFamily(harness, pin.model);
    const excludeFamilies = new Set(ctx.excludeFamilies || []);
    if (excludeFamilies.has(family)) {
      return {
        ok: false,
        code: 'FAMILY_CONFLICT',
        message: `Tool-less node "${node.id}" pinned model family "${family}" conflicts with differentFamilyFrom.`,
        rejections: [{ candidate: `tool_less:${harness}/${pin.model}`, code: 'FAMILY_CONFLICT', family }],
      };
    }
    return {
      ok: true,
      seat: {
        executor: 'tool_less',
        harness,
        account: pin.account || 'default',
        model: pin.model || 'default',
        family,
        effort: pin.effort || 'low',
        accessMode: 'look',
        provides: [],
      },
      requiresFileSpill: false,
      whyChosen: `Tool-less FunctAI node (0 tools needed) on ${harness}/${pin.model || 'default'}.`,
      candidates: [],
    };
  }

  // 3. Full v2 coding-harness agent node (`v2/hands/adapters/*`)
  const descriptors = Array.isArray(ctx.descriptors) ? ctx.descriptors : [];
  if (!descriptors.length) {
    return {
      ok: false,
      code: 'NO_HARNESSES_DISCOVERED',
      message: `No agent harness descriptors available to schedule node "${node.id}".`,
      rejections: [],
    };
  }

  const pin = node.pinSeat || null;
  const excludeFamilies = new Set(ctx.excludeFamilies || []);
  const excludeFamilyCounts = ctx.excludeFamilyCounts || {};
  const lastExcludedFamily = ctx.lastExcludedFamily || null;
  const allowFamilyFallback = Boolean(ctx.allowFamilyFallback || node.allowFamilyFallback);
  const rolePref = (ctx.rolePreferences && ctx.rolePreferences[node.role]) || null;
  const roster = normalizeRoster(ctx.roster);
  const familyFrontiers = computeFamilyFrontiers(descriptors);

  const activeSeatCounts = ctx.activeSeatCounts || {};
  const activePoolCounts = ctx.activePoolCounts || {};
  const activeFamilyCounts = ctx.activeFamilyCounts || {};
  const recentSeatCounts = ctx.recentSeatCounts || {};
  const recentPoolCounts = ctx.recentPoolCounts || {};
  const recentFamilyCounts = ctx.recentFamilyCounts || {};
  const spreadRoles = new Set(['implement', 'simplify', 'research', 'audit']);
  const applySpread = !pin && spreadRoles.has(node.role);

  const eligiblePrimary = [];
  const eligibleSecondary = [];
  const familyFallbackPrimary = [];
  const familyFallbackSecondary = [];
  const quotaBlocked = [];

  for (const desc of descriptors) {
    if (!desc || !desc.id) continue;
    const harness = desc.id;
    const account = desc.account || 'default';
    const profile = EXECUTOR_PROFILES[harness];
    if (!profile || profile.kind !== 'agent') continue;

    // Strict pinSeat filtering (never silently switch harness/account)
    if (pin && pin.harness && pin.harness !== harness) {
      rejections.push({ candidate: `${harness}:${account}`, code: 'PIN_MISMATCH', detail: `pinned to harness ${pin.harness}` });
      continue;
    }
    if (pin && pin.account && pin.account !== account) {
      rejections.push({ candidate: `${harness}:${account}`, code: 'PIN_MISMATCH', detail: `pinned to account ${pin.account}` });
      continue;
    }
    if (desc.available === false) {
      rejections.push({ candidate: `${harness}:${account}`, code: 'UNAVAILABLE', detail: desc.unavailableReason || 'unavailable' });
      continue;
    }

    // Access mode capability check (e.g., `agy` `look` requires Linux bwrap)
    const liveAccess = desc.capabilities && desc.capabilities[accessMode];
    if (liveAccess && liveAccess.state !== 'supported') {
      rejections.push({
        candidate: `${harness}:${account}`,
        code: 'ACCESS_UNSUPPORTED',
        detail: liveAccess.reason || `accessMode "${accessMode}" unsupported`,
      });
      continue;
    }

    // Hard capability check: needs ⊆ provides
    const provides = effectiveAgentProvides(harness, desc, accessMode);
    const missing = needs.filter(c => !provides.has(c));
    if (missing.length) {
      rejections.push({
        candidate: `${harness}:${account}`,
        code: 'CAPABILITY_MISMATCH',
        missing,
        detail: `missing ${missing.join(', ')}`,
      });
      continue;
    }

    // Single-prompt UTF-8 byte ceiling (e.g. `agy` 186 KB)
    const maxBytes = profile.maxPromptBytes;
    let requiresFileSpill = false;
    if (maxBytes && node.promptBytes && node.promptBytes > maxBytes) {
      if (!node.allowFileSpill || !provides.has('repo_read')) {
        rejections.push({
          candidate: `${harness}:${account}`,
          code: 'PROMPT_BYTES_EXCEEDED',
          maxBytes,
          promptBytes: node.promptBytes,
          detail: `prompt ${node.promptBytes}B > ${harness} cap ${maxBytes}B`,
        });
        continue;
      }
      requiresFileSpill = true;
    }

    // Expand candidate models for this descriptor
    const rawModels = Array.isArray(desc.models) && desc.models.length
      ? desc.models
      : (desc.defaultModelId ? [{ id: desc.defaultModelId }] : [{ id: harness }]);

    for (const m of rawModels) {
      const modelId = typeof m === 'string' ? m : (m && m.id);
      if (!modelId) continue;
      if (pin && pin.model && pin.model !== modelId) continue;

      const explicit = isExplicitlyAllowedSeat({ harness, account, modelId, pin, roster, rolePref });

      // Account safety boundary: NEVER silently route to named alternate/work accounts
      if (isNamedAlternateSeat(harness, account, modelId) && !explicit) {
        rejections.push({
          candidate: `${harness}:${account}:${modelId}`,
          code: 'NAMED_ALTERNATE_ACCOUNT',
          detail: 'named alternate/work account requires explicit selection in pinSeat or roster',
        });
        continue;
      }

      const secondaryPi = isSecondaryPiProvider(harness, modelId) && !explicit;

      const family = inferModelFamily(harness, modelId);
      const isExcludedFamily = excludeFamilies.has(family);
      if (isExcludedFamily && !allowFamilyFallback) {
        rejections.push({
          candidate: `${harness}:${account}:${modelId}`,
          code: 'FAMILY_CONFLICT',
          family,
          detail: `same model family (${family}) as excluded reference node`,
        });
        continue;
      }

      const q = seatQuotaState(harness, account, modelId, ctx);
      if (!q.ok) {
        quotaBlocked.push({
          candidate: `${harness}:${account}:${modelId}`,
          waitUntilMs: q.waitUntilMs,
          reason: q.reason,
        });
        rejections.push({
          candidate: `${harness}:${account}:${modelId}`,
          code: 'QUOTA_EXHAUSTED',
          waitUntilMs: q.waitUntilMs,
          detail: q.reason,
        });
        continue;
      }

      const version = extractModelVersion(modelId);
      const frontier = frontierVersionScore(family, modelId, version, familyFrontiers);
      const subBacked = isSubscriptionBackedSeat(harness, modelId);
      const poolKey = subscriptionPoolKey(harness, account, modelId);
      const seatKey = `${harness}:${account}:${modelId}`;
      const rosterMatch = roster.length ? matchRosterEntry(roster, harness, account, modelId) : null;

      // Compute deterministic preference score
      let score = roleAffinityScore(node.role, harness, modelId, needs, frontier.bonus);
      // Prefer flat-rate native & subscription seats over pay-per-token API providers
      if (harness !== 'pi') score += 22;
      else if (subBacked) score += 20;
      else if (secondaryPi) score -= 6;

      if (desc.defaultModelId && modelId === desc.defaultModelId) {
        score += (node.role === 'implement' || node.role === 'simplify') ? 2 : 3;
      }
      if (requiresFileSpill) score -= 8; // Prefer harnesses that take inline pack cleanly when otherwise equal
      score += Math.round((q.remainingPct || 0) * 0.1);

      if (rosterMatch) {
        score += rosterMatch.kind === 'exact' ? 90 : 45;
      }
      if (rolePref) {
        if (rolePref.harness && rolePref.harness === harness) score += 40;
        if (rolePref.account && rolePref.account === account) score += 20;
        if (rolePref.model && rolePref.model === modelId) score += 50;
      }

      // Parallel load & family spreading across live / recent nodes
      if (applySpread) {
        const actSeat = Number(activeSeatCounts[seatKey] || 0);
        const actPool = Number(activePoolCounts[poolKey] || 0);
        const actFam = Number(activeFamilyCounts[family] || 0);
        const recSeat = Number(recentSeatCounts[seatKey] || 0);
        const recPool = Number(recentPoolCounts[poolKey] || 0);
        const recFam = Number(recentFamilyCounts[family] || 0);
        score -= (actSeat * 3) + (actPool * 10) + (actFam * 5) + (recSeat * 2) + (recPool * 3) + (recFam * 2);
      }

      const candidate = {
        score,
        version: version != null ? version : -1,
        isDefaultAccount: account === 'default',
        frontierLabel: frontier.label,
        subBacked,
        matchedRoster: Boolean(rosterMatch),
        familyFallback: isExcludedFamily,
        familyOverlapCount: Number(excludeFamilyCounts[family] || (isExcludedFamily ? 1 : 0)),
        sameAsLastExcluded: Boolean(lastExcludedFamily && family === lastExcludedFamily),
        requiresFileSpill,
        seat: {
          executor: 'agent',
          harness,
          account,
          model: modelId,
          family,
          poolKey,
          effort: (pin && pin.effort)
            || node.effort
            || (rosterMatch && rosterMatch.entry && rosterMatch.entry.effort)
            || (node.role === 'classify' || node.role === 'present' ? 'low' : 'high'),
          accessMode,
          provides: [...provides].sort(),
          maxPromptBytes: maxBytes,
        },
      };

      if (isExcludedFamily) {
        if (secondaryPi) familyFallbackSecondary.push(candidate);
        else familyFallbackPrimary.push(candidate);
      } else if (secondaryPi) {
        eligibleSecondary.push(candidate);
      } else {
        eligiblePrimary.push(candidate);
      }
    }
  }

  const eligible = eligiblePrimary.length
    ? eligiblePrimary
    : (eligibleSecondary.length
        ? eligibleSecondary
        : (familyFallbackPrimary.length ? familyFallbackPrimary : familyFallbackSecondary));
  if (!eligible.length) {
    if (quotaBlocked.length) {
      const earliest = Math.min(...quotaBlocked.map(x => x.waitUntilMs));
      return {
        ok: false,
        code: 'QUOTA_EXHAUSTED_WAITABLE',
        waitUntilMs: earliest,
        message: `All eligible seats for node "${node.id}" are currently cooling down / below quota reserve.`,
        rejections,
      };
    }
    return {
      ok: false,
      code: 'NO_ELIGIBLE_SEAT',
      message: `No eligible harness/model satisfies node "${node.id}" (needs: [${needs.join(', ')}], accessMode: ${accessMode}).`,
      rejections,
    };
  }

  // Deterministic sort: least-overlapping family (when in fallback), highest score, newest version, default account, canonical string
  eligible.sort((a, b) => {
    if (a.familyFallback !== b.familyFallback) return a.familyFallback ? 1 : -1;
    if (a.familyFallback && b.familyFallback) {
      if (a.familyOverlapCount !== b.familyOverlapCount) return a.familyOverlapCount - b.familyOverlapCount;
      if (a.sameAsLastExcluded !== b.sameAsLastExcluded) return a.sameAsLastExcluded ? 1 : -1;
    }
    if (b.score !== a.score) return b.score - a.score;
    if (b.version !== a.version) return b.version - a.version;
    if (a.isDefaultAccount !== b.isDefaultAccount) return a.isDefaultAccount ? -1 : 1;
    const ka = `${a.seat.harness}:${a.seat.account}:${a.seat.model}`;
    const kb = `${b.seat.harness}:${b.seat.account}:${b.seat.model}`;
    return ka.localeCompare(kb);
  });

  const best = eligible[0];
  const reasonParts = [
    `role=${node.role}`,
    needs.length ? `needs=[${needs.join(',')}]` : 'needs=[]',
    `family=${best.seat.family}`,
    ...(best.familyFallback ? ['family-fallback'] : []),
    ...(best.matchedRoster ? ['roster'] : []),
    ...(best.frontierLabel ? [best.frontierLabel] : []),
    best.subBacked ? 'subscription' : 'api',
    best.requiresFileSpill ? 'file-spill' : 'inline',
  ];

  return {
    ok: true,
    seat: best.seat,
    requiresFileSpill: best.requiresFileSpill,
    whyChosen: `Selected ${best.seat.harness} (${best.seat.account}) · ${best.seat.model} (${reasonParts.join(', ')}).`,
    candidates: eligible.slice(0, 5).map(e => ({
      harness: e.seat.harness,
      account: e.seat.account,
      model: e.seat.model,
      score: e.score,
    })),
    rejections,
  };
}

function formatSeatModelLabel(harness, m) {
  const id = typeof m === 'string' ? m : (m && m.id) || '';
  const rawLabel = (m && typeof m === 'object' && m.label) ? String(m.label) : id;
  if (harness !== 'pi' || !id.includes('/')) return rawLabel;
  const slash = id.indexOf('/');
  const prov = id.slice(0, slash);
  const bare = rawLabel.includes('/') ? rawLabel.slice(rawLabel.lastIndexOf('/') + 1) : rawLabel;
  const pLower = prov.toLowerCase();
  if (SUBSCRIPTION_PI_PROVIDERS.has(pLower)) return `${prov} · ${bare}`;
  if (/^(claude-code|openai-codex|antigravity|google-antigravity)-.+/.test(pLower)) return `${prov} (named) · ${bare}`;
  if (PRIMARY_PI_PROVIDERS.has(pLower)) return `${prov} (API) · ${bare}`;
  return `${prov} · ${bare}`;
}

/**
 * Single source of truth for the Launch Modal and Auto-Frontier preview.
 * Uses the exact same frontier, subscription, and account-safety rules as
 * `resolveNodeSeat` so the UI always matches what the orchestrator actually runs.
 */
function recommendFrontierSeats({ descriptors = [], planLimits = {}, now = () => Date.now() } = {}) {
  const list = Array.isArray(descriptors) ? descriptors : [];
  const familyFrontiers = computeFamilyFrontiers(list);
  const ctx = { descriptors: list, planLimits, now };

  const evaluateDescriptor = (desc, coveredFamilies = new Set()) => {
    const harness = desc.id || desc.agentId;
    const account = desc.account || 'default';
    const profile = EXECUTOR_PROFILES[harness];
    if (!profile || profile.kind !== 'agent' || desc.available === false) return null;
    const rawModels = Array.isArray(desc.models) && desc.models.length
      ? desc.models
      : (desc.defaultModelId ? [{ id: desc.defaultModelId, label: desc.defaultModelId }] : []);
    if (!rawModels.length) return null;

    const isNamedAcct = account !== 'default';
    const provides = effectiveAgentProvides(harness, desc, 'full');
    const hasWebSearch = provides.has('web_search');

    const scored = [];
    for (const m of rawModels) {
      const modelId = typeof m === 'string' ? m : (m && m.id);
      if (!modelId) continue;
      const namedModel = isNamedAlternateSeat(harness, account, modelId);
      const secondaryPi = isSecondaryPiProvider(harness, modelId);
      const family = inferModelFamily(harness, modelId);
      const version = extractModelVersion(modelId);
      const frontier = frontierVersionScore(family, modelId, version, familyFrontiers);
      const subBacked = isSubscriptionBackedSeat(harness, modelId);
      const light = isLightModel(modelId);
      const q = seatQuotaState(harness, account, modelId, ctx);

      let score = roleAffinityScore('implement', harness, modelId, ['repo_read', 'repo_write', 'shell_exec'], frontier.bonus);
      if (harness !== 'pi') score += 22;
      else if (subBacked) score += 20;
      else if (secondaryPi) score -= 24;
      if (desc.defaultModelId && modelId === desc.defaultModelId) score += 2;
      score += Math.round((q.remainingPct || 0) * 0.1);
      if (namedModel && !isNamedAcct) score -= 40;
      // For multi-provider Pi, prefer a frontier family not already covered by a frontier native harness
      const uncoveredBonus = (harness === 'pi' && !namedModel && !secondaryPi && subBacked && frontier.bonus >= 18 && !coveredFamilies.has(family))
        ? 12
        : 0;

      const recFam = familyFrontiers.get(family);
      const refVer = recFam ? (light ? (recFam.allMax ?? recFam.flagshipMax) : (recFam.flagshipMax ?? recFam.allMax)) : null;
      const stale = version != null && refVer != null && (refVer - version) > 0.35;

      scored.push({
        id: modelId,
        label: formatSeatModelLabel(harness, m),
        family,
        version,
        refVer,
        stale,
        light,
        subBacked,
        namedModel,
        secondaryPi,
        frontierLabel: frontier.label,
        quotaOk: q.ok,
        score,
        pickScore: score + uncoveredBonus,
      });
    }

    scored.sort((a, b) => {
      if (b.pickScore !== a.pickScore) return b.pickScore - a.pickScore;
      if (b.score !== a.score) return b.score - a.score;
      if ((b.version ?? -1) !== (a.version ?? -1)) return (b.version ?? -1) - (a.version ?? -1);
      return a.id.localeCompare(b.id);
    });

    const best = scored[0];
    if (!best) return null;

    // Limit Pi dropdown to top 48 models (prioritizing subscriptions, primary providers, and frontier versions)
    const displayModels = (harness === 'pi' && scored.length > 48)
      ? scored.slice(0, 48)
      : scored;

    const isRecommended = !isNamedAcct && !best.namedModel && !best.secondaryPi && !best.stale && !best.light;
    let tag = null;
    let reason = null;
    if (isNamedAcct) {
      tag = 'named account';
      reason = 'Named/work account — never used automatically unless explicitly picked.';
    } else if (best.stale) {
      tag = best.version != null && best.refVer != null
        ? `outdated (v${best.version} vs v${best.refVer})`
        : 'outdated';
      reason = `Behind the live ${best.family} frontier (v${best.refVer}) — skipped by Auto frontier.`;
    } else if (best.light) {
      tag = 'lightweight';
      reason = 'Only lightweight models discovered on this account.';
    } else if (best.secondaryPi) {
      tag = 'secondary provider';
      reason = 'Aggregator / local provider — skipped by Auto frontier when primary subscriptions exist.';
    }

    return {
      agentId: harness,
      accountId: account,
      accountLabel: desc.accountLabel || (isNamedAcct ? `${desc.name || harness} (${account})` : (desc.name || harness)),
      bestModelId: best.id,
      bestModelLabel: best.label,
      family: best.family,
      frontierLabel: best.frontierLabel,
      hasWebSearch,
      subBacked: best.subBacked,
      score: best.score,
      recommended: isRecommended,
      tag,
      reason,
      models: displayModels.map(x => ({
        id: x.id,
        label: x.label,
        family: x.family,
        stale: x.stale,
        subBacked: x.subBacked,
      })),
    };
  };

  // Pass 1: evaluate non-Pi native harnesses first to see which frontier families are already covered natively
  const nativeEntries = [];
  const piDescriptors = [];
  for (const d of list) {
    if (!d) continue;
    const h = d.id || d.agentId;
    if (h === 'pi') piDescriptors.push(d);
    else {
      const ev = evaluateDescriptor(d);
      if (ev) nativeEntries.push(ev);
    }
  }
  const coveredFrontierFamilies = new Set(
    nativeEntries.filter(e => e.recommended).map(e => e.family)
  );
  const piEntries = [];
  for (const d of piDescriptors) {
    const ev = evaluateDescriptor(d, coveredFrontierFamilies);
    if (ev) piEntries.push(ev);
  }

  const all = [...nativeEntries, ...piEntries];
  const recommended = all
    .filter(e => e.recommended)
    .sort((a, b) => b.score - a.score || a.agentId.localeCompare(b.agentId));
  const other = all
    .filter(e => !e.recommended)
    .sort((a, b) => {
      // Stale default accounts before named alternate accounts
      const aNamed = a.accountId !== 'default' ? 1 : 0;
      const bNamed = b.accountId !== 'default' ? 1 : 0;
      if (aNamed !== bNamed) return aNamed - bNamed;
      return b.score - a.score || a.accountLabel.localeCompare(b.accountLabel);
    });

  const planLocal = resolveNodeSeat(
    { id: '_preview_plan', kind: 'agent', role: 'plan', needs: ['repo_read', 'records_read'], accessMode: 'look' },
    ctx
  );
  const planWeb = resolveNodeSeat(
    { id: '_preview_plan_web', kind: 'agent', role: 'plan', needs: ['repo_read', 'records_read', 'web_search'], accessMode: 'look' },
    ctx
  );
  const summarizePick = res => {
    if (!res || !res.ok || !res.seat) return null;
    const s = res.seat;
    const match = all.find(e => e.agentId === s.harness && e.accountId === (s.account || 'default'));
    const modelObj = match && match.models.find(m => m.id === s.model);
    return {
      agentId: s.harness,
      accountId: s.account || 'default',
      accountLabel: (match && match.accountLabel) || s.harness,
      modelId: s.model,
      modelLabel: (modelObj && modelObj.label) || formatSeatModelLabel(s.harness, { id: s.model }),
      family: s.family,
    };
  };

  return {
    recommended,
    other,
    primaryPlanner: summarizePick(planLocal),
    primaryWebPlanner: summarizePick(planWeb),
  };
}

module.exports = {
  EXECUTOR_PROFILES,
  inferModelFamily,
  extractModelVersion,
  isNamedAlternateSeat,
  isSecondaryPiProvider,
  subscriptionPoolKey,
  computeFamilyFrontiers,
  effectiveAgentProvides,
  seatQuotaState,
  resolveNodeSeat,
  recommendFrontierSeats,
};
