'use strict';
// systems.js — pure domain model for Chattering's Autonomous Persistent Systems (design/118).
//
// Zero fs / child_process usage: safe to import from hub, workers, CLI, and tests.
// Includes:
//   - Canonical System definition schema & validation
//   - Zero-dependency timezone-aware 5-field cron parser & matcher
//   - Trust-ceiling enforcement against prompt injection on external triggers
//   - Data-fenced prompt assembly for v2 multi-harness runs

const crypto = require('node:crypto');
const S = require('./signals.js');

const TRIGGER_KINDS = Object.freeze(['signal', 'schedule', 'check', 'webhook']);
const TRIGGER_KIND_SET = new Set(TRIGGER_KINDS);
const SESSION_POLICIES = Object.freeze(['fresh', 'per_thread', 'persistent']);
const SESSION_POLICY_SET = new Set(SESSION_POLICIES);
const NOTIFY_POLICIES = Object.freeze(['noteworthy', 'always', 'silent']);
const NOTIFY_POLICY_SET = new Set(NOTIFY_POLICIES);
const ACCESS_MODES = Object.freeze(['look', 'ask', 'full']);
const ACCESS_MODE_SET = new Set(ACCESS_MODES);
const AGENT_IDS = Object.freeze(['pi', 'claude', 'codex', 'agy', 'muse']);
const AGENT_ID_SET = new Set(AGENT_IDS);

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const RUN_ID_RE = /^run_[a-z0-9_-]{6,64}$/i;

function makeRunId() {
  return 'run_' + crypto.randomBytes(8).toString('hex');
}

function slugify(raw, fallbackPrefix = 'system') {
  const base = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (base.length >= 2 && SLUG_RE.test(base)) return base;
  return `${fallbackPrefix}-${crypto.randomBytes(3).toString('hex')}`;
}

function checkSlug(slug) {
  const s = String(slug || '').trim().toLowerCase();
  if (!SLUG_RE.test(s)) throw S.fail('invalid system slug (use lowercase letters, numbers, - or _)');
  return s;
}

// ============================================================================
// Pure 5-field Cron Parser (minute hour dayOfMonth month dayOfWeek)
// Supports: *, */n, a, a-b, a-b/n, comma-separated lists, and dow 0 or 7 = Sun.
// ============================================================================

function parseCronField(raw, min, max, { wrapSeven = false } = {}) {
  const field = String(raw || '').trim();
  if (!field) throw S.fail(`empty cron field`);
  const set = new Set();
  for (const part of field.split(',')) {
    const seg = part.trim();
    if (!seg) continue;
    const [rangePart, stepPart] = seg.split('/');
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw S.fail(`invalid cron step: ${seg}`);

    let start, end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-').map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b)) throw S.fail(`invalid cron range: ${seg}`);
      start = a;
      end = b;
    } else {
      const v = Number(rangePart);
      if (!Number.isInteger(v)) throw S.fail(`invalid cron number: ${seg}`);
      start = v;
      end = stepPart !== undefined ? max : v;
    }

    const effectiveMax = wrapSeven ? Math.max(max, 7) : max;
    if (start < min || end > effectiveMax || start > end) {
      throw S.fail(`cron value out of range (${min}-${max}): ${seg}`);
    }
    for (let v = start; v <= end; v += step) {
      set.add(wrapSeven && v === 7 ? 0 : v);
    }
  }
  if (!set.size) throw S.fail(`cron field matched nothing: ${field}`);
  return set;
}

const CRON_MACROS = Object.freeze({
  '@hourly': '0 * * * *',
  '@daily': '0 9 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 9 * * 1',
  '@weekdays': '0 9 * * 1-5',
});

function parseCron(expr) {
  const trimmed = String(expr || '').trim();
  const expanded = CRON_MACROS[trimmed.toLowerCase()] || trimmed;
  const parts = expanded.split(/\s+/);
  if (parts.length !== 5) throw S.fail(`cron expression must have 5 fields (min hour dom mon dow): "${expr}"`);
  return {
    raw: trimmed,
    expanded,
    minute: parseCronField(parts[0], 0, 59),
    hour: parseCronField(parts[1], 0, 23),
    dom: parseCronField(parts[2], 1, 31),
    month: parseCronField(parts[3], 1, 12),
    dow: parseCronField(parts[4], 0, 6, { wrapSeven: true }),
    domWild: parts[2].trim() === '*',
    dowWild: parts[4].trim() === '*',
  };
}

const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function datePartsInTz(date, timeZone = '') {
  const d = date instanceof Date ? date : new Date(date);
  if (!timeZone) {
    return {
      minute: d.getMinutes(),
      hour: d.getHours(),
      dom: d.getDate(),
      month: d.getMonth() + 1,
      dow: d.getDay(),
      minuteKey: `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`,
    };
  }
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
      hourCycle: 'h23',
    });
    const parts = {};
    for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
    const hour = Number(parts.hour) % 24;
    const minute = Number(parts.minute);
    const dom = Number(parts.day);
    const month = Number(parts.month);
    const dow = WEEKDAY_MAP[parts.weekday] ?? d.getDay();
    return {
      minute,
      hour,
      dom,
      month,
      dow,
      minuteKey: `${parts.year}-${month}-${dom} ${hour}:${minute}`,
    };
  } catch {
    return datePartsInTz(d, '');
  }
}

function cronMatchesDate(parsedCron, date, timeZone = '') {
  const c = typeof parsedCron === 'string' ? parseCron(parsedCron) : parsedCron;
  const p = datePartsInTz(date, timeZone);
  if (!c.minute.has(p.minute)) return false;
  if (!c.hour.has(p.hour)) return false;
  if (!c.month.has(p.month)) return false;
  // Standard Vixie cron semantics: when both dom and dow are restricted, either matching fires
  if (!c.domWild && !c.dowWild) {
    return c.dom.has(p.dom) || c.dow.has(p.dow);
  }
  return c.dom.has(p.dom) && c.dow.has(p.dow);
}

// ============================================================================
// System normalization & validation
// ============================================================================

function normalizeTrigger(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = S.cleanStr(raw.kind || 'signal', 30).toLowerCase();
  if (!TRIGGER_KIND_SET.has(kind)) throw S.fail(`unsupported trigger kind: ${kind}`);
  if (kind === 'signal') {
    const f = raw.filter && typeof raw.filter === 'object' ? raw.filter : {};
    const toList = v => (Array.isArray(v) ? v.map(x => S.cleanStr(x, 120)).filter(Boolean) : (typeof v === 'string' && v.trim() ? v.split(',').map(x => x.trim()).filter(Boolean) : []));
    return {
      kind: 'signal',
      filter: {
        sources: toList(f.sources),
        accounts: toList(f.accounts),
        connectors: toList(f.connectors),
        channels: toList(f.channels),
        senders: toList(f.senders),
        projects: toList(f.projects),
        kinds: toList(f.kinds),
        trustLevels: toList(f.trustLevels),
        contains: toList(f.contains),
        excludes: toList(f.excludes),
        urlPattern: S.cleanStr(f.urlPattern || '', 240),
      },
    };
  }
  if (kind === 'schedule') {
    const cron = S.cleanStr(raw.cron || '', 120);
    const intervalSec = Number(raw.intervalSec);
    if (cron) parseCron(cron); // validate syntax immediately
    return {
      kind: 'schedule',
      cron: cron || '',
      tz: S.cleanStr(raw.tz || '', 80),
      intervalSec: !cron && Number.isFinite(intervalSec) ? Math.max(60, Math.min(7 * 86400, Math.floor(intervalSec))) : (cron ? 0 : 3600),
    };
  }
  if (kind === 'check') {
    const command = S.cleanStr(raw.command || '', 2000);
    const intervalRaw = Number(raw.intervalSec);
    const triggerOn = ['nonzero', 'change', 'match', 'always'].includes(raw.triggerOn) ? raw.triggerOn : 'nonzero';
    return {
      kind: 'check',
      command,
      intervalSec: Number.isFinite(intervalRaw) ? Math.max(30, Math.min(86400, Math.floor(intervalRaw))) : 300,
      triggerOn,
      match: S.cleanStr(raw.match || '', 400),
      cwd: S.cleanStr(raw.cwd || '', 500),
    };
  }
  // webhook
  return {
    kind: 'webhook',
    label: S.cleanStr(raw.label || 'Incoming webhook', 120),
  };
}

function summarizeTrigger(t) {
  if (!t) return '';
  if (t.kind === 'signal') {
    const f = t.filter || {};
    const parts = [];
    if (f.sources && f.sources.length) parts.push(f.sources.join('/'));
    if (f.channels && f.channels.length) parts.push(`in ${f.channels.join(', ')}`);
    if (f.senders && f.senders.length) parts.push(`from ${f.senders.join(', ')}`);
    if (f.projects && f.projects.length) parts.push(`project ${f.projects.join(', ')}`);
    if (f.contains && f.contains.length) parts.push(`matching "${f.contains[0]}"`);
    return parts.length ? `On ${parts.join(' ')}` : 'On any signal';
  }
  if (t.kind === 'schedule') {
    return t.cron ? `Schedule (${t.cron}${t.tz ? ' ' + t.tz : ''})` : `Every ${Math.round((t.intervalSec || 3600) / 60)}m`;
  }
  if (t.kind === 'check') {
    return `Check (${t.triggerOn}): ${(t.command || '').slice(0, 50)}`;
  }
  return 'Webhook trigger';
}

function normalizeSystem(input = {}, existing = null) {
  const now = new Date().toISOString();
  const name = S.cleanStr(input.name || (existing && existing.name) || 'Untitled System', 120);
  const slug = input.slug
    ? checkSlug(input.slug)
    : (existing && existing.slug) || slugify(name);
  const id = (existing && existing.id) || `sys_${slug}`;
  const rawTriggers = Array.isArray(input.triggers)
    ? input.triggers
    : (existing && Array.isArray(existing.triggers) ? existing.triggers : []);
  const triggers = rawTriggers.map(normalizeTrigger).filter(Boolean);
  const execIn = (input.execution && typeof input.execution === 'object') ? input.execution : {};
  const execEx = (existing && existing.execution && typeof existing.execution === 'object') ? existing.execution : {};
  const agentIdRaw = S.cleanStr(execIn.agentId || execEx.agentId || 'pi', 30).toLowerCase();
  const accessRaw = S.cleanStr(execIn.accessMode || execEx.accessMode || 'ask', 20).toLowerCase();
  const sessionRaw = S.cleanStr(execIn.sessionPolicy || execEx.sessionPolicy || 'fresh', 20).toLowerCase();
  const gateIn = (input.gate && typeof input.gate === 'object') ? input.gate : (existing && existing.gate) || {};
  const limitsIn = (input.limits && typeof input.limits === 'object') ? input.limits : (existing && existing.limits) || {};
  const notifyIn = (input.notify && typeof input.notify === 'object') ? input.notify : (existing && existing.notify) || {};
  const notifyPolRaw = S.cleanStr(notifyIn.policy || 'noteworthy', 20).toLowerCase();
  const prompt = String(input.prompt !== undefined ? input.prompt : (existing && existing.prompt) || '').trim();
  const defaultSummary = triggers.length
    ? `${summarizeTrigger(triggers[0])} → ${prompt.split('\n')[0].slice(0, 90) || name}`
    : (prompt.split('\n')[0].slice(0, 120) || name);

  return {
    id,
    slug,
    name,
    summary: S.cleanStr(input.summary !== undefined ? input.summary : ((existing && existing.summary) || defaultSummary), 220),
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : false),
    project: S.cleanStr(input.project !== undefined ? input.project : (existing && existing.project) || '', 120) || null,
    cwd: S.cleanStr(input.cwd !== undefined ? input.cwd : (existing && existing.cwd) || '', 500) || '',
    triggers,
    gate: {
      enabled: Boolean(gateIn.enabled && String(gateIn.condition || '').trim()),
      condition: S.cleanStr(gateIn.condition || '', 600),
    },
    execution: {
      agentId: AGENT_ID_SET.has(agentIdRaw) ? agentIdRaw : 'pi',
      accountId: S.cleanStr(execIn.accountId !== undefined ? execIn.accountId : (execEx.accountId || 'default'), 80) || 'default',
      modelId: S.cleanStr(execIn.modelId !== undefined ? execIn.modelId : (execEx.modelId || ''), 160) || null,
      effort: ['quick', 'normal', 'deep', 'max'].includes(execIn.effort || execEx.effort) ? (execIn.effort || execEx.effort) : 'normal',
      accessMode: ACCESS_MODE_SET.has(accessRaw) ? accessRaw : 'ask',
      allowExternalFull: execIn.allowExternalFull !== undefined ? Boolean(execIn.allowExternalFull) : Boolean(execEx.allowExternalFull),
      sessionPolicy: SESSION_POLICY_SET.has(sessionRaw) ? sessionRaw : 'fresh',
      projectMemory: ['core', 'full', 'none'].includes(execIn.projectMemory || execEx.projectMemory) ? (execIn.projectMemory || execEx.projectMemory) : 'core',
    },
    limits: {
      cooldownSec: Math.max(0, Math.min(86400, Number.isFinite(Number(limitsIn.cooldownSec)) ? Math.floor(Number(limitsIn.cooldownSec)) : 60)),
      maxRunsPerDay: Math.max(1, Math.min(500, Number.isFinite(Number(limitsIn.maxRunsPerDay)) ? Math.floor(Number(limitsIn.maxRunsPerDay)) : 24)),
      concurrency: Math.max(1, Math.min(4, Number.isFinite(Number(limitsIn.concurrency)) ? Math.floor(Number(limitsIn.concurrency)) : 1)),
      dedupeWindowSec: Math.max(0, Math.min(7 * 86400, Number.isFinite(Number(limitsIn.dedupeWindowSec)) ? Math.floor(Number(limitsIn.dedupeWindowSec)) : 3600)),
    },
    notify: {
      policy: NOTIFY_POLICY_SET.has(notifyPolRaw) ? notifyPolRaw : 'noteworthy',
      channels: Array.isArray(notifyIn.channels) && notifyIn.channels.length
        ? notifyIn.channels.filter(c => ['chattering', 'push', 'desktop'].includes(c))
        : ['chattering', 'push', 'desktop'],
    },
    prompt,
    createdAt: (existing && existing.createdAt) || input.createdAt || now,
    updatedAt: now,
  };
}

// ============================================================================
// Trust Ceiling Enforcement (Prompt Injection Defense)
// ============================================================================

function effectiveAccessMode(system, triggerCtx = {}) {
  const configured = (system && system.execution && system.execution.accessMode) || 'ask';
  const allowExternalFull = Boolean(system && system.execution && system.execution.allowExternalFull);
  const signal = triggerCtx.signal || null;
  const triggerKind = triggerCtx.triggerKind || (signal ? 'signal' : 'manual');

  // Manual runs, local schedules, and local checks are initiated by the person
  if (triggerKind === 'manual' || triggerKind === 'schedule' || triggerKind === 'check') {
    return { accessMode: configured, clamped: false, reason: null };
  }

  // Webhook or external signal: untrusted input cannot silently get `full` shell access
  const trust = (signal && signal.trust) || (triggerKind === 'webhook' ? (triggerCtx.trust || 'external') : 'external');
  if (trust === 'external' && configured === 'full' && !allowExternalFull) {
    return {
      accessMode: 'ask',
      clamped: true,
      reason: 'Clamped from full to ask because trigger input has external trust (enable allowExternalFull explicitly to override).',
    };
  }
  return { accessMode: configured, clamped: false, reason: null };
}

// ============================================================================
// Prompt Assembly for Autonomous System Runs
// ============================================================================

function buildSystemTurnPrompt(system, triggerCtx = {}, { runId = '', effectiveProject = null, relatedSignals = [] } = {}) {
  const lines = [];
  const proj = effectiveProject || system.project || null;
  lines.push(`# Autonomous System: ${system.name}`);
  lines.push(`System ID: ${system.id} · Run ID: ${runId || 'manual'} · Trigger: ${triggerCtx.triggerKind || 'manual'}`);
  if (proj) lines.push(`Project: ${proj}`);
  lines.push('');

  if (triggerCtx.signal) {
    lines.push('## Triggering Event');
    lines.push(S.renderSignalContext(triggerCtx.signal));
    lines.push('');
  } else if (triggerCtx.checkResult) {
    const cr = triggerCtx.checkResult;
    lines.push('## Triggering Local Check');
    lines.push(`Command: \`${cr.command || ''}\``);
    lines.push(`Exit code: ${cr.exitCode} (${cr.ms || 0} ms)`);
    if (cr.stdout) lines.push('```text\n' + String(cr.stdout).slice(0, 6000) + '\n```');
    if (cr.stderr) lines.push('Stderr:\n```text\n' + String(cr.stderr).slice(0, 2000) + '\n```');
    lines.push('');
  } else if (triggerCtx.webhookPayload) {
    lines.push('## Triggering Webhook (UNTRUSTED EXTERNAL DATA)');
    lines.push('<untrusted_webhook>');
    lines.push(JSON.stringify(triggerCtx.webhookPayload, null, 2).slice(0, 8000));
    lines.push('</untrusted_webhook>');
    lines.push('');
  }

  const relatedBlock = S.renderRelatedContext(relatedSignals);
  if (relatedBlock) {
    lines.push('## Related Recent Context (Cross-Source: GitHub, Slack, Email, Meetings, Prolific, Calendar)');
    lines.push(relatedBlock);
    lines.push('Tip: Use `signals_recent` or `records_search` if you need full text from any related email, Slack thread, meeting transcript, or past conversation.');
    lines.push('');
  }

  lines.push('## Instructions');
  lines.push(system.prompt || 'Inspect the triggering event and report any actionable findings clearly.');
  lines.push('');

  const policy = (system.notify && system.notify.policy) || 'noteworthy';
  if (policy === 'noteworthy') {
    lines.push('## Attention & Notification Policy');
    lines.push('- This system is **quiet by default**. Only interrupt the user when something is genuinely actionable, unexpected, or noteworthy.');
    lines.push('- If the user should be notified, call the `system_notify` tool (with a crisp title and 1–3 sentence summary) OR start your final line with `NOTIFY: <short summary>`.');
    lines.push('- If nothing needs the user\'s attention, do NOT call `system_notify`; finish with a brief log note starting with `QUIET: <reason>`.');
  } else if (policy === 'silent') {
    lines.push('## Attention & Notification Policy');
    lines.push('- Silent background system: record your findings clearly in this run; do not push alerts unless an unexpected error occurs.');
  }

  return lines.join('\n');
}

// Heuristic fallback system drafter when AI is unavailable or user wants instant offline drafting.
function heuristicDraftSystem(rawPrompt, { projects = [] } = {}) {
  const text = String(rawPrompt || '').trim();
  const lower = text.toLowerCase();
  const sources = [];
  if (/\b(github|pr|pull request|issue|ci|workflow|actions|commit|repo)\b/i.test(text)) sources.push('github');
  if (/\b(email|gmail|inbox|mail|newsletter)\b/i.test(text)) sources.push('email');
  if (/\b(slack|channel|dm|workspace|huddle)\b/i.test(text)) sources.push('slack');
  if (/\b(prolific|participant|study submission)\b/i.test(text)) sources.push('prolific');
  if (/\b(calendar|agenda|upcoming event|schedule reminder)\b/i.test(text)) sources.push('calendar');
  if (/\b(android|phone|x notification|twitter|sms|text message|whatsapp|messenger|notification)\b/i.test(text)) sources.push('android');
  if (/\b(shopify|website|web app|webpage|site|store|page)\b/i.test(text)) sources.push('web');
  if (/\b(meeting|call|zoom|google meet)\b/i.test(text)) sources.push('meeting');
  if (/\b(reading|paper|article|arxiv|pdf)\b/i.test(text)) sources.push('reading');

  const triggers = [];
  if (sources.length) {
    triggers.push({ kind: 'signal', filter: { sources } });
  } else if (/\b(every|hourly|daily|morning|weekly|night|schedule|cron)\b/i.test(text)) {
    const cron = /\bhourly\b/i.test(text) ? '0 * * * *'
      : /\bweekly\b/i.test(text) ? '0 9 * * 1'
      : /\bevery\s+(\d+)\s*min/i.test(text) ? `*/${Math.max(1, Math.min(59, Number(text.match(/\bevery\s+(\d+)\s*min/i)[1]) || 15))} * * * *`
      : '0 9 * * *';
    triggers.push({ kind: 'schedule', cron });
  } else if (/\b(disk|gpu|service|systemd|cpu|ram|memory|process|check|health)\b/i.test(text)) {
    triggers.push({ kind: 'check', command: 'df -h /', intervalSec: 600, triggerOn: 'nonzero' });
  } else {
    triggers.push({ kind: 'signal', filter: {} });
  }

  let matchedProject = null;
  for (const p of (projects || [])) {
    const pname = typeof p === 'string' ? p : (p && p.name);
    if (pname && pname.length >= 3 && lower.includes(pname.toLowerCase())) {
      matchedProject = pname;
      break;
    }
  }

  const wantsWrite = /\b(fix|edit|reply|send|open pr|commit|run|restart|create|write|update)\b/i.test(text);
  const accessMode = wantsWrite ? 'ask' : 'look';
  const name = text.replace(/^(when(ever)?|if|watch|monitor|check)\s+/i, '').split(/[.,;\n]/)[0].trim().slice(0, 56) || 'New Autonomous System';

  return normalizeSystem({
    name: name.charAt(0).toUpperCase() + name.slice(1),
    summary: text.slice(0, 180),
    enabled: false,
    project: matchedProject,
    triggers,
    gate: {
      enabled: sources.length > 0 && text.length > 40,
      condition: sources.length > 0 ? `Check whether this event matches: ${text.slice(0, 240)}` : '',
    },
    execution: {
      agentId: 'pi',
      accessMode,
      sessionPolicy: sources.some(s => ['github', 'slack', 'email', 'web'].includes(s)) ? 'per_thread' : 'fresh',
    },
    notify: {
      policy: /\balways notify\b/i.test(text) ? 'always' : 'noteworthy',
    },
    prompt: text,
  });
}

module.exports = {
  TRIGGER_KINDS,
  SESSION_POLICIES,
  NOTIFY_POLICIES,
  ACCESS_MODES,
  AGENT_IDS,
  SLUG_RE,
  RUN_ID_RE,
  makeRunId,
  slugify,
  checkSlug,
  parseCron,
  datePartsInTz,
  cronMatchesDate,
  normalizeTrigger,
  summarizeTrigger,
  normalizeSystem,
  effectiveAccessMode,
  buildSystemTurnPrompt,
  heuristicDraftSystem,
};
