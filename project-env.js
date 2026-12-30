'use strict';
// Standardized Cloud Project Environments — pure spec discovery, normalization,
// strict security validation, deterministic fingerprinting, and runtime CLI
// command builders (design/121).
//
// Zero `fs` and zero `child_process` imports (100% pure & disk-ratchet clean).

const crypto = require('node:crypto');
const path = require('node:path');
const { EXECUTION_TARGET_KINDS, normalizeExecutionTarget } = require('./v2/protocol/schema.js');

const RECIPE_CANDIDATES = Object.freeze([
  '.chattering/env.json',
  '.devcontainer/devcontainer.json',
  '.devcontainer.json',
  'Dockerfile',
  'flake.nix',
]);

const LOCKFILE_CANDIDATES = Object.freeze([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'flake.lock',
  'Cargo.lock',
  'go.sum',
  'uv.lock',
  'poetry.lock',
  'requirements.txt',
  'Gemfile.lock',
]);

const DRIVERS = Object.freeze(['auto', 'docker', 'podman', 'worktree-bwrap', 'mock']);
const NETWORK_MODES = Object.freeze(['bridge', 'none', 'host']);

const WORKSPACE_STATES = Object.freeze([
  'creating',
  'ready',
  'running',
  'sleeping',
  'waking',
  'stopped',
  'destroyed',
  'error',
]);

const DEFAULT_RESOURCES = Object.freeze({
  cpuCores: 2,
  memoryMb: 4096,
  diskGb: 20,
  pidsLimit: 512,
});

const RESOURCE_BOUNDS = Object.freeze({
  cpuCores: { min: 0.25, max: 64 },
  memoryMb: { min: 128, max: 262144 },
  diskGb: { min: 1, max: 1000 },
  pidsLimit: { min: 16, max: 32768 },
  idleTimeoutMinutes: { min: 1, max: 1440 },
});

const DEFAULT_IDLE_TIMEOUT_MINUTES = 30;
const DEFAULT_WORKSPACE_FOLDER = '/workspace';

const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const CACHE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const IMAGE_REF_RE = /^[a-z0-9][a-z0-9._/@:+-]{0,255}$/i;
const CAP_NAME_RE = /^[A-Z][A-Z0-9_]{1,40}$/;

// Environment variable names that could hijack process loading, shell startup,
// or Chattering hub control-plane credentials if overridden by a recipe or vault.
const FORBIDDEN_ENV_KEYS = new Set([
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
  '__proto__',
  'constructor',
  'prototype',
]);

// Sensitive system paths that must never be targeted by cache mounts or bind mounts.
const FORBIDDEN_MOUNT_TARGETS = [
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/lib64',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/sys',
  '/usr',
  '/var/run',
  '/var/lib/docker',
  '/var/lib/containers',
];

// High-confidence inline secret patterns that must never be committed in git recipes.
const INLINE_SECRET_VALUE_PATTERNS = [
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:[^@\s/]{6,}@/i,
];

const SECRET_LIKE_ENV_KEY_RE = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET|WEBHOOK_SECRET|DATABASE_URL|DSN)(?:$|_)/i;

function isProjectEnvTarget(target) {
  return Boolean(target && typeof target === 'object' && target.kind === 'project-env');
}

function isRemoteNodeTarget(target) {
  return Boolean(target && typeof target === 'object' && target.kind === 'remote-node');
}

function isLocalTarget(target) {
  return !target || (typeof target === 'object' && (target.kind === 'local' || !target.kind));
}

// Strip // comments, /* */ block comments, and trailing commas from JSONC
// while preserving string literals byte-for-byte.
function stripJsonc(input) {
  const s = String(input == null ? '' : input);
  let out = '';
  let i = 0;
  let inString = false;
  let escaped = false;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i++;
      i = Math.min(s.length, i + 2);
      continue;
    }
    out += ch;
    i++;
  }

  // Remove trailing commas before `}` or `]` outside strings.
  let cleaned = '';
  inString = false;
  escaped = false;
  for (let j = 0; j < out.length; j++) {
    const ch = out[j];
    if (inString) {
      cleaned += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let k = j + 1;
      while (k < out.length && /\s/.test(out[k])) k++;
      if (out[k] === '}' || out[k] === ']') continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseJsonc(text) {
  const cleaned = stripJsonc(text).trim();
  if (!cleaned) return {};
  return JSON.parse(cleaned);
}

// Normalize a repo-relative POSIX path, returning null if it escapes the repo
// or contains NUL bytes / backslashes / absolute paths.
function normalizeRepoRelativePath(raw, { baseDir = '', allowDot = false } = {}) {
  if (raw == null || raw === '') return allowDot ? '.' : null;
  const s = String(raw).trim();
  if (!s || s.includes('\0') || s.includes('\\')) return null;
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return null;
  const joined = baseDir ? path.posix.join(baseDir, s) : s;
  const norm = path.posix.normalize(joined);
  if (norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  if (norm === '.' && !allowDot) return null;
  return norm;
}

function normalizeContainerAbsPath(raw) {
  const s = String(raw || '').trim();
  if (!s || !s.startsWith('/') || s.includes('\0') || s.includes('\\')) return null;
  const parts = s.split('/');
  if (parts.some(seg => seg === '..')) return null;
  const norm = path.posix.normalize(s);
  if (!norm.startsWith('/')) return null;
  return norm;
}

function isForbiddenMountTarget(absPath) {
  const norm = normalizeContainerAbsPath(absPath);
  if (!norm) return true;
  if (norm === '/') return true;
  for (const bad of FORBIDDEN_MOUNT_TARGETS) {
    if (bad === '/') continue;
    if (norm === bad || norm.startsWith(bad + '/')) return true;
  }
  return false;
}

function validateSecretName(name) {
  const s = String(name || '').trim();
  if (!SECRET_NAME_RE.test(s)) {
    return { ok: false, error: `Secret name "${s}" must match /^[A-Z_][A-Z0-9_]{0,63}$/.` };
  }
  if (FORBIDDEN_ENV_KEYS.has(s)) {
    return { ok: false, error: `Secret name "${s}" is reserved and cannot be overridden.` };
  }
  return { ok: true, name: s };
}

function maskSecretValue(value) {
  const s = String(value == null ? '' : value);
  if (!s) return '••••••••';
  if (s.length < 12) return '••••••••';
  return '••••••••' + s.slice(-4);
}

function redactSecrets(text, secretValues = []) {
  let out = String(text == null ? '' : text);
  if (!out || !Array.isArray(secretValues) || !secretValues.length) return out;
  const uniq = [...new Set(secretValues.map(v => String(v || '')).filter(v => v.length >= 4))]
    .sort((a, b) => b.length - a.length);
  for (const secret of uniq) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function formatEnvFile(envMap = {}) {
  const lines = [];
  const entries = Object.entries(envMap && typeof envMap === 'object' ? envMap : {})
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [key, rawVal] of entries) {
    if (!ENV_KEY_RE.test(key) || FORBIDDEN_ENV_KEYS.has(key)) continue;
    const val = String(rawVal == null ? '' : rawVal);
    if (val.includes('\0') || val.includes('\n') || val.includes('\r')) {
      throw Object.assign(
        new Error(`Environment variable "${key}" contains disallowed control characters (newline or NUL).`),
        { status: 400, code: 'INVALID_ENV_VALUE' }
      );
    }
    lines.push(`${key}=${val}`);
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function normalizeSetupCommands(raw) {
  if (raw == null) return [];
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? [trimmed] : [];
  }
  if (Array.isArray(raw)) {
    const cmds = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) cmds.push(item.trim());
    }
    return cmds;
  }
  if (typeof raw === 'object') {
    // Devcontainer object form: { "install": "npm ci", "build": ["npm", "run", "build"] }
    const cmds = [];
    for (const key of Object.keys(raw).sort()) {
      const v = raw[key];
      if (typeof v === 'string' && v.trim()) cmds.push(v.trim());
      else if (Array.isArray(v) && v.length) {
        cmds.push(v.map(a => shellQuoteArg(String(a))).join(' '));
      }
    }
    return cmds;
  }
  return [];
}

function shellQuoteArg(s) {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(s)) return s;
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function looksLikeInlineSecret(key, value) {
  const val = String(value == null ? '' : value).trim();
  if (!val) return false;
  // Allow template placeholders like ${localEnv:FOO} or ${SECRET_NAME}
  if (/^\$\{[^}]+\}$/.test(val)) return false;
  for (const re of INLINE_SECRET_VALUE_PATTERNS) {
    if (re.test(val)) return true;
  }
  if (SECRET_LIKE_ENV_KEY_RE.test(String(key || '')) && val.length >= 16 && !/^(example|changeme|placeholder|dummy|localhost|127\.0\.0\.1|postgres:\/\/localhost)/i.test(val)) {
    return true;
  }
  return false;
}

// Inspect devcontainer `mounts` strings/objects and reject host bind escapes.
function inspectRawMounts(rawMounts, errors) {
  if (!Array.isArray(rawMounts)) return;
  for (const m of rawMounts) {
    const s = typeof m === 'string' ? m : JSON.stringify(m || '');
    if (!s.trim()) continue;
    if (/docker\.sock|podman\.sock|containerd\.sock/i.test(s)) {
      errors.push(`Unsafe mount rejected: container socket exposure is forbidden ("${s.slice(0, 120)}").`);
      continue;
    }
    if (/\.\.(?:\/|$|\\)/.test(s)) {
      errors.push(`Unsafe mount rejected: path traversal ("..") is forbidden ("${s.slice(0, 120)}").`);
      continue;
    }
    if (/type\s*=\s*bind/i.test(s) || /(?:^|[,:])\s*(?:source|src)\s*=\s*\//i.test(s) || /^\/[^:]+:/.test(s)) {
      errors.push(`Unsafe host bind mount rejected ("${s.slice(0, 120)}"). Use scoped named cacheMounts instead.`);
      continue;
    }
    errors.push(`Unsupported raw mount rejected ("${s.slice(0, 120)}"). Declare scoped cacheMounts in .chattering/env.json.`);
  }
}

// Inspect devcontainer `runArgs` for unsafe flags, volume escapes, or privilege escalation.
function inspectRunArgs(rawArgs, errors, privilegeReasons) {
  if (!Array.isArray(rawArgs)) return;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = String(rawArgs[i] || '').trim();
    if (!arg) continue;
    if (/[\0\r\n]/.test(arg)) {
      errors.push('Unsafe runArg rejected: control characters are forbidden.');
      continue;
    }
    const next = i + 1 < rawArgs.length ? String(rawArgs[i + 1] || '').trim() : '';
    const low = arg.toLowerCase();

    if (low === '--privileged' || low.startsWith('--privileged=')) {
      if (low !== '--privileged=false') privilegeReasons.push('privileged');
      continue;
    }
    if (low === '--net=host' || low === '--network=host' || ((low === '--net' || low === '--network') && next.toLowerCase() === 'host')) {
      privilegeReasons.push('network:host');
      if (low === '--net' || low === '--network') i++;
      continue;
    }
    if (low === '--cap-add' || low.startsWith('--cap-add=')) {
      const cap = String(low.includes('=') ? arg.slice(arg.indexOf('=') + 1) : next).trim().toUpperCase();
      if (!CAP_NAME_RE.test(cap)) {
        errors.push(`Invalid --cap-add value "${cap}".`);
      } else {
        privilegeReasons.push(`cap:${cap}`);
      }
      if (low === '--cap-add') i++;
      continue;
    }
    if (low === '-v' || low === '--volume' || low.startsWith('--volume=') || low.startsWith('-v=') || low === '--mount' || low.startsWith('--mount=')) {
      errors.push(`Unsafe runArg rejected: host volume/mount flag "${arg}" is forbidden.`);
      if (low === '-v' || low === '--volume' || low === '--mount') i++;
      continue;
    }
    if (low === '--pid' || low.startsWith('--pid=') || low === '--ipc' || low.startsWith('--ipc=')
      || low === '--uts' || low.startsWith('--uts=') || low === '--userns' || low.startsWith('--userns=')
      || low === '--cgroupns' || low.startsWith('--cgroupns=')) {
      errors.push(`Unsafe runArg rejected: host namespace flag "${arg}" is forbidden.`);
      if (!low.includes('=')) i++;
      continue;
    }
    if (low === '--device' || low.startsWith('--device=')) {
      errors.push(`Unsafe runArg rejected: direct host device passthrough "${arg}" is forbidden.`);
      if (low === '--device') i++;
      continue;
    }
    if (low === '--security-opt' || low.startsWith('--security-opt=')
      || low.includes('seccomp=') || low.includes('apparmor=') || low.includes('label=') || low.includes('no-new-privileges')) {
      errors.push(`Unsafe runArg rejected: overriding kernel security profiles ("${arg}") is forbidden.`);
      if (low === '--security-opt') i++;
      continue;
    }
    if (low === '-e' || low === '--env' || low.startsWith('--env=') || low.startsWith('-e=') || low === '--env-file' || low.startsWith('--env-file=')) {
      errors.push(`Unsafe runArg rejected: raw container env/env-file flag "${arg}" is forbidden. Declare env/requiredSecrets in .chattering/env.json.`);
      if (low === '-e' || low === '--env' || low === '--env-file') i++;
      continue;
    }
    if (low === '-u' || low === '--user' || low.startsWith('--user=') || low.startsWith('-u=')) {
      const u = String(low.includes('=') ? arg.slice(arg.indexOf('=') + 1) : next).trim().toLowerCase();
      const parts = u.split(':');
      const isRootPart = p => p === 'root' || /^[+]?0+$/.test(p);
      if (parts.some(isRootPart)) {
        privilegeReasons.push('user:root');
      }
      if (low === '-u' || low === '--user') i++;
      continue;
    }
    // Reject any unrecognized runArg that could bypass isolation
    errors.push(`Unsupported container runArg rejected: "${arg}". Declare supported fields in .chattering/env.json.`);
  }
}

function normalizeForwardedPorts(rawPorts, errors) {
  if (rawPorts == null) return [];
  if (!Array.isArray(rawPorts)) {
    errors.push('forwardedPorts must be an array.');
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of rawPorts) {
    let portNum = null;
    let label = '';
    let protocol = 'http';
    if (typeof item === 'number' || typeof item === 'string') {
      const s = String(item).trim();
      if (/^\d+$/.test(s)) portNum = Number(s);
    } else if (item && typeof item === 'object') {
      if (item.port != null && Number.isInteger(Number(item.port))) portNum = Number(item.port);
      if (typeof item.label === 'string') label = item.label.trim().slice(0, 64);
      if (typeof item.protocol === 'string' && ['http', 'https', 'tcp'].includes(item.protocol.toLowerCase())) {
        protocol = item.protocol.toLowerCase();
      }
    }
    if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
      errors.push(`Invalid forwarded port "${JSON.stringify(item)}": must be an integer between 1024 and 65535.`);
      continue;
    }
    if (seen.has(portNum)) continue;
    seen.add(portNum);
    out.push({ port: portNum, ...(label ? { label } : {}), protocol });
  }
  return out.sort((a, b) => a.port - b.port);
}

function normalizeResources(raw, errors) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = { ...DEFAULT_RESOURCES };

  const checkNum = (key, fieldName, { isInt = true } = {}) => {
    if (src[key] === undefined || src[key] === null || src[key] === '') return;
    const n = Number(src[key]);
    const b = RESOURCE_BOUNDS[key];
    if (!Number.isFinite(n) || (isInt && !Number.isInteger(n)) || n < b.min || n > b.max) {
      errors.push(`Invalid resources.${fieldName} (${src[key]}): must be between ${b.min} and ${b.max}.`);
      return;
    }
    out[key] = isInt ? Math.round(n) : Math.round(n * 100) / 100;
  };

  checkNum('cpuCores', 'cpuCores', { isInt: false });
  checkNum('memoryMb', 'memoryMb', { isInt: true });
  checkNum('diskGb', 'diskGb', { isInt: true });
  checkNum('pidsLimit', 'pidsLimit', { isInt: true });
  return out;
}

function normalizeCacheMounts(raw, errors) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    errors.push('cacheMounts must be an array.');
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') {
      errors.push('Each cacheMount entry must be an object with { name, target }.');
      continue;
    }
    if ('source' in item || 'hostPath' in item || 'host' in item) {
      errors.push('Unsafe cacheMount rejected: host paths cannot be specified in repository recipes.');
      continue;
    }
    const name = String(item.name || '').trim().toLowerCase();
    if (!CACHE_NAME_RE.test(name)) {
      errors.push(`Invalid cacheMount name "${name}": use lowercase letters, digits, dashes, or underscores.`);
      continue;
    }
    const target = normalizeContainerAbsPath(item.target);
    if (!target || isForbiddenMountTarget(target)) {
      errors.push(`Unsafe cacheMount target "${item.target}": must be a safe non-system absolute container path.`);
      continue;
    }
    const readOnly = item.readOnly === true;
    const key = `${name}:${target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, target, readOnly });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.target.localeCompare(b.target));
}

function normalizeEnvMap(raw, errors, warnings) {
  const out = {};
  if (raw == null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('env must be a key-value object.');
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!ENV_KEY_RE.test(key)) {
      errors.push(`Invalid env var name "${key}".`);
      continue;
    }
    if (FORBIDDEN_ENV_KEYS.has(key)) {
      errors.push(`Env var "${key}" is reserved and cannot be overridden by project recipes.`);
      continue;
    }
    const val = String(v == null ? '' : v);
    if (val.includes('\0') || val.includes('\n') || val.includes('\r')) {
      errors.push(`Env var "${key}" contains disallowed control characters.`);
      continue;
    }
    if (looksLikeInlineSecret(key, val)) {
      errors.push(`Inline secret value detected for env "${key}" in git-tracked recipe. Remove the value and list "${key}" in requiredSecrets instead.`);
      continue;
    }
    out[key] = val;
  }
  return out;
}

function normalizeRequiredSecrets(raw, errors) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    errors.push('requiredSecrets must be an array of secret environment variable names (never values).');
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      errors.push('Each entry in requiredSecrets must be a string name (never an object or value).');
      continue;
    }
    const check = validateSecretName(item);
    if (!check.ok) {
      errors.push(check.error);
      continue;
    }
    if (!seen.has(check.name)) {
      seen.add(check.name);
      out.push(check.name);
    }
  }
  return out.sort();
}

function parseChatteringEnvJson(raw, errors, warnings, privilegeReasons) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('.chattering/env.json must contain a JSON object.');
    return null;
  }

  // Strictly forbid committing secret values in .chattering/env.json
  if (raw.secretValues !== undefined || raw.secret_values !== undefined) {
    errors.push('Secret values must NEVER be stored in .chattering/env.json. Use requiredSecrets (names only) and configure values in the Project Dev Secrets Vault.');
  }
  if (raw.secrets !== undefined) {
    if (Array.isArray(raw.secrets)) {
      // Allow array of names as alias for requiredSecrets only if every entry is a valid secret NAME
      if (!raw.secrets.every(x => typeof x === 'string' && SECRET_NAME_RE.test(x.trim()))) {
        errors.push('secrets in .chattering/env.json may only list secret names (or use requiredSecrets); never store secret values in git.');
      }
    } else {
      errors.push('Secret key/value maps must NEVER be stored in .chattering/env.json. Use requiredSecrets (array of names) and set values in the Project Dev Secrets Vault.');
    }
  }

  if (raw.mounts !== undefined) inspectRawMounts(raw.mounts, errors);
  if (raw.volumes !== undefined) inspectRawMounts(raw.volumes, errors);
  if (raw.runArgs !== undefined) inspectRunArgs(raw.runArgs, errors, privilegeReasons);
  if (raw.securityOpt !== undefined || raw.security_opt !== undefined) {
    errors.push('Unsafe recipe option rejected: overriding container securityOpt is forbidden.');
  }
  if (raw.devices !== undefined) {
    errors.push('Unsafe recipe option rejected: direct host device passthrough is forbidden.');
  }
  for (const nsKey of ['pidMode', 'ipcMode', 'utsMode', 'usernsMode', 'cgroupnsMode']) {
    if (raw[nsKey] !== undefined) {
      errors.push(`Unsafe recipe option rejected: "${nsKey}" host namespace override is forbidden.`);
    }
  }

  const driverRaw = String(raw.driver || 'auto').trim().toLowerCase();
  const driver = DRIVERS.includes(driverRaw) ? driverRaw : (errors.push(`Invalid driver "${driverRaw}".`), 'auto');

  let image = null;
  if (raw.image != null && String(raw.image).trim() !== '') {
    const img = String(raw.image).trim();
    if (!IMAGE_REF_RE.test(img) || img.startsWith('-')) {
      errors.push(`Invalid container image reference "${img}".`);
    } else {
      image = img;
    }
  }

  let dockerfile = null;
  let buildContext = '.';
  if (raw.dockerfile != null && String(raw.dockerfile).trim() !== '') {
    const df = normalizeRepoRelativePath(raw.dockerfile);
    if (!df) errors.push(`Invalid dockerfile path "${raw.dockerfile}": must be a relative path inside the repository.`);
    else dockerfile = df;
  }
  if (raw.buildContext != null && String(raw.buildContext).trim() !== '') {
    const ctx = normalizeRepoRelativePath(raw.buildContext, { allowDot: true });
    if (!ctx) errors.push(`Invalid buildContext "${raw.buildContext}": must stay inside the repository.`);
    else buildContext = ctx;
  }

  const buildArgs = {};
  if (raw.buildArgs != null) {
    if (typeof raw.buildArgs !== 'object' || Array.isArray(raw.buildArgs)) {
      errors.push('buildArgs must be an object.');
    } else {
      for (const [k, v] of Object.entries(raw.buildArgs)) {
        if (!ENV_KEY_RE.test(k)) {
          errors.push(`Invalid buildArg name "${k}".`);
          continue;
        }
        const val = String(v == null ? '' : v);
        if (looksLikeInlineSecret(k, val)) {
          errors.push(`Inline secret detected in buildArgs.${k}: secrets must NEVER be baked into image layers.`);
          continue;
        }
        buildArgs[k] = val;
      }
    }
  }

  let nix = null;
  if (raw.nix === true) {
    nix = { flake: 'flake.nix', shell: null, attr: null };
  } else if (raw.nix && typeof raw.nix === 'object') {
    const flake = raw.nix.flake ? normalizeRepoRelativePath(raw.nix.flake) : null;
    const shell = raw.nix.shell ? normalizeRepoRelativePath(raw.nix.shell) : null;
    if (raw.nix.flake && !flake) errors.push(`Invalid nix.flake path "${raw.nix.flake}".`);
    if (raw.nix.shell && !shell) errors.push(`Invalid nix.shell path "${raw.nix.shell}".`);
    const attr = raw.nix.attr ? String(raw.nix.attr).trim() : null;
    if (attr && !/^[A-Za-z0-9._-]{1,80}$/.test(attr)) errors.push(`Invalid nix.attr "${attr}".`);
    nix = { flake: flake || (shell ? null : 'flake.nix'), shell, attr };
  }

  const workspaceFolderRaw = raw.workspaceFolder != null ? String(raw.workspaceFolder).trim() : DEFAULT_WORKSPACE_FOLDER;
  const workspaceFolder = normalizeContainerAbsPath(workspaceFolderRaw);
  if (!workspaceFolder || isForbiddenMountTarget(workspaceFolder)) {
    errors.push(`Invalid workspaceFolder "${workspaceFolderRaw}".`);
  }

  const setupCommands = normalizeSetupCommands(raw.setupCommands !== undefined ? raw.setupCommands : raw.postCreateCommand);
  const env = normalizeEnvMap(raw.env, errors, warnings);
  const reqSecretsRaw = raw.requiredSecrets !== undefined ? raw.requiredSecrets : (Array.isArray(raw.secrets) ? raw.secrets : []);
  const requiredSecrets = normalizeRequiredSecrets(reqSecretsRaw, errors);
  const forwardedPorts = normalizeForwardedPorts(raw.forwardedPorts !== undefined ? raw.forwardedPorts : raw.forwardPorts, errors);
  const resources = normalizeResources(raw.resources, errors);
  const cacheMounts = normalizeCacheMounts(raw.cacheMounts, errors);

  let idleTimeoutMinutes = DEFAULT_IDLE_TIMEOUT_MINUTES;
  if (raw.idleTimeoutMinutes !== undefined && raw.idleTimeoutMinutes !== null && raw.idleTimeoutMinutes !== '') {
    const n = Number(raw.idleTimeoutMinutes);
    if (!Number.isInteger(n) || n < RESOURCE_BOUNDS.idleTimeoutMinutes.min || n > RESOURCE_BOUNDS.idleTimeoutMinutes.max) {
      errors.push(`Invalid idleTimeoutMinutes (${raw.idleTimeoutMinutes}): must be an integer between ${RESOURCE_BOUNDS.idleTimeoutMinutes.min} and ${RESOURCE_BOUNDS.idleTimeoutMinutes.max}.`);
    } else {
      idleTimeoutMinutes = n;
    }
  }

  const networkMode = String(raw.networkMode || 'bridge').trim().toLowerCase();
  if (!NETWORK_MODES.includes(networkMode)) {
    errors.push(`Invalid networkMode "${networkMode}": must be bridge, none, or host.`);
  } else if (networkMode === 'host') {
    privilegeReasons.push('network:host');
  }

  const privileged = raw.privileged === true;
  if (privileged) privilegeReasons.push('privileged');

  const capabilities = [];
  if (raw.capabilities != null) {
    if (!Array.isArray(raw.capabilities)) {
      errors.push('capabilities must be an array of Linux capability names.');
    } else {
      for (const c of raw.capabilities) {
        const cap = String(c || '').trim().toUpperCase();
        if (!CAP_NAME_RE.test(cap)) errors.push(`Invalid Linux capability "${c}".`);
        else {
          capabilities.push(cap);
          privilegeReasons.push(`cap:${cap}`);
        }
      }
    }
  }

  const kind = dockerfile ? 'dockerfile' : image ? 'image' : nix ? 'nix' : 'worktree';

  return {
    schemaVersion: 1,
    name: String(raw.name || '').trim().slice(0, 80),
    source: '.chattering/env.json',
    kind,
    driver,
    image,
    dockerfile,
    buildContext,
    buildArgs,
    nix,
    workspaceFolder: workspaceFolder || DEFAULT_WORKSPACE_FOLDER,
    setupCommands,
    env,
    requiredSecrets,
    forwardedPorts,
    resources,
    idleTimeoutMinutes,
    cacheMounts,
    networkMode: NETWORK_MODES.includes(networkMode) ? networkMode : 'bridge',
    privileged,
    capabilities: [...new Set(capabilities)].sort(),
  };
}

function parseDevcontainerJson(raw, sourcePath, errors, warnings, privilegeReasons) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`${sourcePath} must contain a JSON object.`);
    return null;
  }

  const baseDir = path.posix.dirname(sourcePath);
  const relBase = baseDir === '.' ? '' : baseDir;

  if (raw.mounts !== undefined) inspectRawMounts(raw.mounts, errors);
  if (raw.runArgs !== undefined) inspectRunArgs(raw.runArgs, errors, privilegeReasons);
  if (raw.privileged === true) privilegeReasons.push('privileged');
  if (Array.isArray(raw.capAdd) && raw.capAdd.length) {
    for (const c of raw.capAdd) {
      const cap = String(c || '').trim().toUpperCase();
      if (!CAP_NAME_RE.test(cap)) errors.push(`Invalid capAdd entry "${c}".`);
      else privilegeReasons.push(`cap:${cap}`);
    }
  }
  if (Array.isArray(raw.securityOpt)) {
    for (const opt of raw.securityOpt) {
      const s = String(opt || '').trim();
      if (!s) continue;
      if (/unconfined|disable|no-new-privileges\s*[:=]\s*false|seccomp\s*[:=]|apparmor\s*[:=]/i.test(s)) {
        errors.push(`Unsafe devcontainer securityOpt rejected: "${opt}".`);
      }
    }
  }
  if (raw.devices !== undefined) {
    errors.push('Unsafe devcontainer option rejected: direct host device passthrough is forbidden.');
  }
  for (const nsKey of ['pidMode', 'ipcMode', 'utsMode', 'usernsMode', 'cgroupnsMode']) {
    if (raw[nsKey] !== undefined) {
      errors.push(`Unsafe devcontainer option rejected: "${nsKey}" is forbidden.`);
    }
  }

  let image = null;
  if (raw.image != null && String(raw.image).trim() !== '') {
    const img = String(raw.image).trim();
    if (!IMAGE_REF_RE.test(img) || img.startsWith('-')) {
      errors.push(`Invalid devcontainer image "${img}".`);
    } else {
      image = img;
    }
  }

  let dockerfile = null;
  let buildContext = '.';
  const buildArgs = {};
  const buildObj = raw.build && typeof raw.build === 'object' ? raw.build : null;
  const rawDf = (buildObj && buildObj.dockerfile) || raw.dockerFile || raw.dockerfile || null;
  const rawCtx = (buildObj && buildObj.context) || raw.context || null;

  if (rawDf != null && String(rawDf).trim() !== '') {
    const df = normalizeRepoRelativePath(rawDf, { baseDir: relBase });
    if (!df) errors.push(`Invalid devcontainer dockerfile path "${rawDf}": escapes repository root.`);
    else dockerfile = df;
  }
  if (rawCtx != null && String(rawCtx).trim() !== '') {
    const ctx = normalizeRepoRelativePath(rawCtx, { baseDir: relBase, allowDot: true });
    if (!ctx) errors.push(`Invalid devcontainer build.context "${rawCtx}": escapes repository root.`);
    else buildContext = ctx;
  } else if (dockerfile) {
    buildContext = relBase || '.';
  }
  if (buildObj && buildObj.args && typeof buildObj.args === 'object') {
    for (const [k, v] of Object.entries(buildObj.args)) {
      if (!ENV_KEY_RE.test(k) || FORBIDDEN_ENV_KEYS.has(k)) {
        errors.push(`Invalid build.args name "${k}".`);
        continue;
      }
      const val = String(v == null ? '' : v);
      if (/[\0\r\n]/.test(val)) {
        errors.push(`Invalid build.args.${k}: control characters are forbidden.`);
        continue;
      }
      if (looksLikeInlineSecret(k, val)) {
        errors.push(`Inline secret detected in devcontainer build.args.${k}.`);
        continue;
      }
      buildArgs[k] = val;
    }
  }

  const workspaceFolderRaw = raw.workspaceFolder != null ? String(raw.workspaceFolder).trim() : DEFAULT_WORKSPACE_FOLDER;
  const workspaceFolder = normalizeContainerAbsPath(workspaceFolderRaw);
  if (!workspaceFolder || isForbiddenMountTarget(workspaceFolder)) {
    errors.push(`Invalid workspaceFolder "${workspaceFolderRaw}".`);
  }

  const mergedEnvRaw = {
    ...(raw.containerEnv && typeof raw.containerEnv === 'object' ? raw.containerEnv : {}),
    ...(raw.remoteEnv && typeof raw.remoteEnv === 'object' ? raw.remoteEnv : {}),
  };
  const env = normalizeEnvMap(mergedEnvRaw, errors, warnings);
  const setupCommands = normalizeSetupCommands(raw.postCreateCommand);
  const forwardedPorts = normalizeForwardedPorts(raw.forwardPorts, errors);

  if (raw.features && typeof raw.features === 'object' && Object.keys(raw.features).length > 0) {
    warnings.push('Devcontainer features are recorded for fingerprinting; bake needed tools into image or Dockerfile for air-gapped reproducibility.');
  }

  const kind = dockerfile ? 'dockerfile' : image ? 'image' : 'worktree';

  return {
    schemaVersion: 1,
    name: String(raw.name || '').trim().slice(0, 80),
    source: sourcePath,
    kind,
    driver: 'auto',
    image,
    dockerfile,
    buildContext,
    buildArgs,
    nix: null,
    workspaceFolder: workspaceFolder || DEFAULT_WORKSPACE_FOLDER,
    setupCommands,
    env,
    requiredSecrets: [],
    forwardedPorts,
    resources: { ...DEFAULT_RESOURCES },
    idleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
    cacheMounts: [],
    networkMode: privilegeReasons.includes('network:host') ? 'host' : 'bridge',
    privileged: privilegeReasons.includes('privileged'),
    capabilities: privilegeReasons.filter(r => r.startsWith('cap:')).map(r => r.slice(4)).sort(),
  };
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function safeSlug(raw, fallback = 'project') {
  return String(raw || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || fallback;
}

function computeEnvFingerprint({ projectId = '', spec, recipeFiles = {}, lockfiles = {} }) {
  const hashOf = text => crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

  const recipeHashes = {};
  for (const k of Object.keys(recipeFiles || {}).sort()) {
    if (recipeFiles[k] != null) recipeHashes[k] = hashOf(recipeFiles[k]);
  }
  const lockHashes = {};
  const lockfilesIncluded = [];
  for (const k of Object.keys(lockfiles || {}).sort()) {
    if (lockfiles[k] != null) {
      lockHashes[k] = hashOf(lockfiles[k]);
      lockfilesIncluded.push(k);
    }
  }

  // Build-affecting subset (excludes runtime-only metadata like display name / idleTimeout)
  const buildSpec = spec ? {
    kind: spec.kind,
    image: spec.image,
    dockerfile: spec.dockerfile,
    buildContext: spec.buildContext,
    buildArgs: spec.buildArgs,
    nix: spec.nix,
    workspaceFolder: spec.workspaceFolder,
    setupCommands: spec.setupCommands,
    env: spec.env,
    cacheMounts: spec.cacheMounts,
    networkMode: spec.networkMode,
    privileged: spec.privileged,
    capabilities: spec.capabilities,
  } : null;

  const buildFingerprint = crypto.createHash('sha256')
    .update(canonicalJson({ buildSpec, recipeHashes, lockHashes }))
    .digest('hex');

  const fingerprint = crypto.createHash('sha256')
    .update(canonicalJson({ spec, recipeHashes, lockHashes }))
    .digest('hex');

  const shortHash = buildFingerprint.slice(0, 12);
  const slug = safeSlug(projectId || (spec && spec.name) || 'project');
  const imageTag = `chattering-env-${slug}:${shortHash}`;
  const envId = `env_${slug}_${shortHash}`;

  return {
    fingerprint,
    buildFingerprint,
    shortHash,
    imageTag,
    envId,
    lockfilesIncluded,
  };
}

// Pure discovery & validation from an in-memory map of discovered project files.
// `filesMap`: { [repoRelativePath]: string }
function discoverProjectEnvFromFiles(filesMap = {}, {
  projectId = '',
  projectPath = '',
  adminApprovedPrivileges = false,
  approvedFlags = [],
} = {}) {
  const files = filesMap && typeof filesMap === 'object' ? filesMap : {};
  const errors = [];
  const warnings = [];
  const privilegeReasons = [];

  const presentRecipes = RECIPE_CANDIDATES.filter(f => typeof files[f] === 'string');
  let spec = null;
  let source = 'default';

  if (typeof files['.chattering/env.json'] === 'string') {
    source = '.chattering/env.json';
    try {
      const parsed = parseJsonc(files[source]);
      spec = parseChatteringEnvJson(parsed, errors, warnings, privilegeReasons);
    } catch (err) {
      errors.push(`Failed to parse .chattering/env.json: ${err.message}`);
    }
  } else if (typeof files['.devcontainer/devcontainer.json'] === 'string') {
    source = '.devcontainer/devcontainer.json';
    try {
      const parsed = parseJsonc(files[source]);
      spec = parseDevcontainerJson(parsed, source, errors, warnings, privilegeReasons);
    } catch (err) {
      errors.push(`Failed to parse .devcontainer/devcontainer.json: ${err.message}`);
    }
  } else if (typeof files['.devcontainer.json'] === 'string') {
    source = '.devcontainer.json';
    try {
      const parsed = parseJsonc(files[source]);
      spec = parseDevcontainerJson(parsed, source, errors, warnings, privilegeReasons);
    } catch (err) {
      errors.push(`Failed to parse .devcontainer.json: ${err.message}`);
    }
  } else if (typeof files['Dockerfile'] === 'string') {
    source = 'Dockerfile';
    spec = {
      schemaVersion: 1,
      name: projectId || (projectPath ? path.basename(projectPath) : ''),
      source: 'Dockerfile',
      kind: 'dockerfile',
      driver: 'auto',
      image: null,
      dockerfile: 'Dockerfile',
      buildContext: '.',
      buildArgs: {},
      nix: null,
      workspaceFolder: DEFAULT_WORKSPACE_FOLDER,
      setupCommands: [],
      env: {},
      requiredSecrets: [],
      forwardedPorts: [],
      resources: { ...DEFAULT_RESOURCES },
      idleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
      cacheMounts: [],
      networkMode: 'bridge',
      privileged: false,
      capabilities: [],
    };
  } else if (typeof files['flake.nix'] === 'string') {
    source = 'flake.nix';
    spec = {
      schemaVersion: 1,
      name: projectId || (projectPath ? path.basename(projectPath) : ''),
      source: 'flake.nix',
      kind: 'nix',
      driver: 'worktree-bwrap',
      image: null,
      dockerfile: null,
      buildContext: '.',
      buildArgs: {},
      nix: { flake: 'flake.nix', shell: null, attr: null },
      workspaceFolder: DEFAULT_WORKSPACE_FOLDER,
      setupCommands: [],
      env: {},
      requiredSecrets: [],
      forwardedPorts: [],
      resources: { ...DEFAULT_RESOURCES },
      idleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
      cacheMounts: [],
      networkMode: 'bridge',
      privileged: false,
      capabilities: [],
    };
  } else {
    source = 'default';
    spec = {
      schemaVersion: 1,
      name: projectId || (projectPath ? path.basename(projectPath) : ''),
      source: 'default',
      kind: 'worktree',
      driver: 'worktree-bwrap',
      image: null,
      dockerfile: null,
      buildContext: '.',
      buildArgs: {},
      nix: null,
      workspaceFolder: DEFAULT_WORKSPACE_FOLDER,
      setupCommands: [],
      env: {},
      requiredSecrets: [],
      forwardedPorts: [],
      resources: { ...DEFAULT_RESOURCES },
      idleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
      cacheMounts: [],
      networkMode: 'bridge',
      privileged: false,
      capabilities: [],
    };
  }

  // Gather recipe & lockfile contents for deterministic fingerprinting
  const recipeFiles = {};
  if (source !== 'default' && typeof files[source] === 'string') recipeFiles[source] = files[source];
  if (spec && spec.dockerfile && typeof files[spec.dockerfile] === 'string') {
    recipeFiles[spec.dockerfile] = files[spec.dockerfile];
  }
  if (spec && spec.nix && spec.nix.flake && typeof files[spec.nix.flake] === 'string') {
    recipeFiles[spec.nix.flake] = files[spec.nix.flake];
  }
  if (spec && spec.nix && spec.nix.shell && typeof files[spec.nix.shell] === 'string') {
    recipeFiles[spec.nix.shell] = files[spec.nix.shell];
  }

  const lockfiles = {};
  for (const lf of LOCKFILE_CANDIDATES) {
    if (typeof files[lf] === 'string') lockfiles[lf] = files[lf];
  }

  const fp = computeEnvFingerprint({ projectId, spec, recipeFiles, lockfiles });

  // Evaluate privileged flags against admin approval
  const uniquePrivileges = [...new Set(privilegeReasons)].sort();
  const approvedSet = new Set(Array.isArray(approvedFlags) ? approvedFlags : []);
  const unapprovedPrivileges = uniquePrivileges.filter(flag => !(adminApprovedPrivileges || approvedSet.has(flag)));
  if (unapprovedPrivileges.length) {
    errors.push(
      `Privileged environment option(s) require explicit administrator approval for fingerprint ${fp.shortHash}: ${unapprovedPrivileges.join(', ')}.`
    );
  }

  // Cross-check dockerfile existence if files map was scanned from disk and dockerfile wasn't found
  if (spec && spec.dockerfile && !(spec.dockerfile in files) && presentRecipes.length > 0 && source !== 'Dockerfile') {
    warnings.push(`Referenced Dockerfile "${spec.dockerfile}" was not found during initial recipe scan.`);
  }

  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    source,
    detectedRecipes: presentRecipes,
    spec,
    ...fp,
    errors,
    warnings,
    privilegeRequest: uniquePrivileges.length
      ? {
          required: uniquePrivileges,
          unapproved: unapprovedPrivileges,
          approved: unapprovedPrivileges.length === 0,
          fingerprint: fp.fingerprint,
        }
      : null,
  };
}

// ---- Pure Runtime Command Builders (Docker / Podman / Bubblewrap) ----

function buildContainerBuildArgs({ binary = 'docker', spec, repoRoot, imageTag }) {
  if (!spec || !spec.dockerfile) {
    throw Object.assign(new Error('Container build requires a Dockerfile in the environment spec.'), { status: 400 });
  }
  const dfAbs = path.resolve(repoRoot, spec.dockerfile);
  const ctxAbs = path.resolve(repoRoot, spec.buildContext || '.');
  const args = ['build', '-t', imageTag, '-f', dfAbs];
  // NEVER pass runtime secrets into image build args; only non-secret buildArgs from validated spec.
  for (const [k, v] of Object.entries(spec.buildArgs || {}).sort(([a], [b]) => a.localeCompare(b))) {
    args.push('--build-arg', `${k}=${v}`);
  }
  args.push(
    '--label', 'chattering.managed=true',
    '--label', `chattering.image=${imageTag}`,
    ctxAbs
  );
  return { file: binary, args };
}

function buildContainerCreateArgs({
  binary = 'docker',
  spec,
  containerName,
  imageTag,
  worktreePath,
  cacheRoot = null,
  envFilePath = null,
  uid = 1000,
  gid = 1000,
  labels = {},
  portMappings = [],
  approvedPrivileges = [],
}) {
  if (!containerName || !imageTag || !worktreePath) {
    throw Object.assign(new Error('containerName, imageTag, and worktreePath are required.'), { status: 400 });
  }
  const approvedSet = new Set(Array.isArray(approvedPrivileges) ? approvedPrivileges : []);
  const res = (spec && spec.resources) || DEFAULT_RESOURCES;
  const workspaceFolder = (spec && spec.workspaceFolder) || DEFAULT_WORKSPACE_FOLDER;

  const args = ['run', '-d', '--init', '--name', containerName];

  // Labels for lifecycle ownership & orphan crash sweep
  const allLabels = {
    'chattering.managed': 'true',
    ...labels,
  };
  for (const [k, v] of Object.entries(allLabels).sort(([a], [b]) => a.localeCompare(b))) {
    if (v != null && String(v) !== '') args.push('--label', `${k}=${v}`);
  }

  // Hardened security defaults
  if (spec && spec.privileged && approvedSet.has('privileged')) {
    args.push('--privileged');
  } else {
    args.push('--cap-drop=ALL', '--security-opt=no-new-privileges:true');
    for (const cap of (spec && spec.capabilities) || []) {
      if (approvedSet.has(`cap:${cap}`)) args.push(`--cap-add=${cap}`);
    }
  }

  // Resource limits (CPU, RAM, PIDs)
  args.push(
    `--cpus=${res.cpuCores || DEFAULT_RESOURCES.cpuCores}`,
    `--memory=${res.memoryMb || DEFAULT_RESOURCES.memoryMb}m`,
    `--pids-limit=${res.pidsLimit || DEFAULT_RESOURCES.pidsLimit}`
  );

  // Non-root user mapping
  if (Number.isInteger(uid) && Number.isInteger(gid) && uid > 0) {
    args.push('--user', `${uid}:${gid}`);
    if (path.basename(String(binary)).startsWith('podman')) {
      args.push('--userns=keep-id');
    }
  }

  // Network mode (host requires explicit approval)
  const netMode = (spec && spec.networkMode) || 'bridge';
  if (netMode === 'host' && !approvedSet.has('network:host')) {
    throw Object.assign(new Error('Host networking requires explicit admin approval.'), { status: 403 });
  }
  args.push('--network', netMode);

  // Scoped workspace bind mount (reject commas/control chars that could inject docker --mount sub-options)
  if (/[\0\r\n,]/.test(String(worktreePath)) || /[\0\r\n,]/.test(String(workspaceFolder))) {
    throw Object.assign(new Error('Mount paths must not contain commas or control characters.'), { status: 400 });
  }
  args.push('--workdir', workspaceFolder);
  args.push('--mount', `type=bind,src=${worktreePath},dst=${workspaceFolder}`);

  // Scoped named dependency cache mounts (never arbitrary host paths)
  if (cacheRoot && spec && Array.isArray(spec.cacheMounts)) {
    for (const cm of spec.cacheMounts) {
      if (!cm || !CACHE_NAME_RE.test(cm.name) || isForbiddenMountTarget(cm.target)) continue;
      const src = path.join(cacheRoot, cm.name);
      const ro = cm.readOnly ? ',readonly' : '';
      args.push('--mount', `type=bind,src=${src},dst=${cm.target}${ro}`);
    }
  }

  // Loopback-only forwarded ports
  for (const pm of portMappings || []) {
    if (!pm || !Number.isInteger(pm.hostPort) || !Number.isInteger(pm.containerPort)) continue;
    args.push('-p', `127.0.0.1:${pm.hostPort}:${pm.containerPort}`);
  }

  // Secrets & env injected via 0600 temp env-file (NEVER on argv or in image layers)
  if (envFilePath) {
    args.push('--env-file', envFilePath);
  }

  args.push(imageTag, 'sleep', 'infinity');
  return { file: binary, args };
}

function buildContainerExecArgs({
  binary = 'docker',
  containerName,
  workdir = DEFAULT_WORKSPACE_FOLDER,
  command = [],
  envFilePath = null,
}) {
  const args = ['exec'];
  if (workdir) args.push('-w', workdir);
  if (envFilePath) args.push('--env-file', envFilePath);
  args.push(containerName);
  if (typeof command === 'string') {
    args.push('/bin/sh', '-lc', command);
  } else if (Array.isArray(command) && command.length) {
    args.push(...command.map(String));
  } else {
    args.push('/bin/sh', '-c', 'true');
  }
  return { file: binary, args };
}

function buildBwrapExecArgs({
  bwrapBin = 'bwrap',
  worktreePath,
  cacheDir = null,
  tmpDir = null,
  command = [],
  readOnly = false,
  extraWritable = [],
  extraReadable = [],
}) {
  if (!worktreePath) {
    throw Object.assign(new Error('worktreePath is required for bwrap execution.'), { status: 400 });
  }
  const args = [
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--unshare-pid',
    '--die-with-parent',
    '--new-session',
  ];

  // Keep `/tmp` isolated per sandbox invocation. When `worktreePath` itself
  // lives under `/tmp` (e.g. test runs), use `--tmpfs /tmp` so bind-mounting
  // `worktreePath` underneath `/tmp` never creates stub directories in `tmpDir`.
  if (tmpDir && !String(worktreePath).startsWith('/tmp/')) {
    args.push('--bind', tmpDir, '/tmp');
  }
  if (cacheDir) {
    args.push('--bind', cacheDir, cacheDir);
  }
  for (const p of extraReadable || []) {
    if (p) args.push('--ro-bind', p, p);
  }
  args.push(readOnly ? '--ro-bind' : '--bind', worktreePath, worktreePath);
  if (!readOnly) {
    for (const p of extraWritable || []) {
      if (p) args.push('--bind', p, p);
    }
  }
  args.push('--unsetenv', 'DBUS_SESSION_BUS_ADDRESS');
  args.push('--chdir', worktreePath);
  args.push('--');
  if (typeof command === 'string') {
    args.push('/bin/sh', '-c', command);
  } else if (Array.isArray(command) && command.length) {
    args.push(...command.map(String));
  } else {
    args.push('true');
  }
  return { file: bwrapBin, args };
}

module.exports = {
  RECIPE_CANDIDATES,
  LOCKFILE_CANDIDATES,
  DRIVERS,
  NETWORK_MODES,
  WORKSPACE_STATES,
  DEFAULT_RESOURCES,
  RESOURCE_BOUNDS,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
  DEFAULT_WORKSPACE_FOLDER,
  FORBIDDEN_ENV_KEYS,
  EXECUTION_TARGET_KINDS,
  normalizeExecutionTarget,
  isProjectEnvTarget,
  isRemoteNodeTarget,
  isLocalTarget,
  stripJsonc,
  parseJsonc,
  normalizeRepoRelativePath,
  normalizeContainerAbsPath,
  validateSecretName,
  maskSecretValue,
  redactSecrets,
  formatEnvFile,
  canonicalJson,
  safeSlug,
  computeEnvFingerprint,
  discoverProjectEnvFromFiles,
  buildContainerBuildArgs,
  buildContainerCreateArgs,
  buildContainerExecArgs,
  buildBwrapExecArgs,
};
