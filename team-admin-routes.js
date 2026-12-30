'use strict';
// team-admin-routes.js — Modular HTTP API for Team Setup Wizard, live OIDC
// discovery verification, one-click instant offboarding, team audit log
// query/export, and hub backup health (design/124).
//
// Mounted cleanly from server.js on `/api/team` and `/api/team/*`.
// Policy classification: `owner` in policy.js ROUTES, `'index'` in ACCOUNT_ROUTES.
// Every handler also enforces `canManageUsers(identity)` as defense-in-depth.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const settingsLib = require('./settings.js');
const usersLib = require('./users.js');

const MAX_BODY_BYTES = 128 * 1024;
const WAL_WARN_BYTES = 128 * 1024 * 1024; // 128 MiB WAL warning threshold
const MAX_SCAN_FILES = 4000;
const BACKUP_INFO_CACHE_MS = 60 * 1000;
const HUB_STATUS_CACHE_MS = 60 * 1000;
const DRIVERS_CACHE_MS = 60 * 1000;
const SWR_MAX_AGE_MS = 10 * 60 * 1000;

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

// hub-own: walks hub-owned state directory (config/data/notes/cache) to compute sizes and discover SQLite DBs + WAL sidecars
function scanHubDir(rootDir, { findDatabases = false } = {}) {
  const result = { path: rootDir || '', exists: false, bytes: 0, files: 0, truncated: false, databases: [] };
  if (!rootDir) return result;
  let rootStat;
  try { rootStat = fs.statSync(rootDir); } catch { return result; }
  if (!rootStat.isDirectory()) return result;
  result.exists = true;

  const stack = [rootDir];
  let visited = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (visited >= MAX_SCAN_FILES) { result.truncated = true; break; }
      visited++;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        // Avoid descending into massive raw git object stores during quick status scan
        if (ent.name === 'objects.git' || ent.name === 'node_modules') continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      result.files++;
      result.bytes += st.size;

      if (findDatabases && /\.(?:db|sqlite)$/i.test(ent.name)) {
        let walBytes = 0;
        let shmBytes = 0;
        try { walBytes = fs.statSync(full + '-wal').size; } catch {}
        try { shmBytes = fs.statSync(full + '-shm').size; } catch {}
        result.databases.push({
          relPath: path.relative(rootDir, full).split(path.sep).join('/'),
          bytes: st.size,
          walBytes,
          shmBytes,
          walActive: walBytes > 0 || shmBytes > 0,
          walHealthy: walBytes <= WAL_WARN_BYTES,
          mtime: st.mtime ? st.mtime.toISOString() : null,
        });
      }
    }
    if (result.truncated) break;
  }
  result.databases.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return result;
}

// hub-own: reads hub-owned backup metadata written by deploy/server/backup-restore.sh in DATA_DIR/last-backup.json
function readLastBackupMeta(dataDir) {
  if (!dataDir) return null;
  const metaFile = path.join(dataDir, 'last-backup.json');
  try {
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const createdMs = Date.parse(raw.createdAt || '');
    const ageHours = Number.isFinite(createdMs) ? Math.max(0, Math.round(((Date.now() - createdMs) / 3600e3) * 10) / 10) : null;
    return {
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      archivePath: typeof raw.archivePath === 'string' ? raw.archivePath : null,
      sizeBytes: Number.isFinite(Number(raw.sizeBytes)) ? Number(raw.sizeBytes) : null,
      integrity: typeof raw.integrity === 'string' ? raw.integrity : null,
      databasesCount: Number.isFinite(Number(raw.databasesCount)) ? Number(raw.databasesCount) : null,
      filesCount: Number.isFinite(Number(raw.filesCount)) ? Number(raw.filesCount) : null,
      ageHours,
    };
  } catch {
    return null;
  }
}

function inspectHubBackupInfo({ dirs = {}, hubDir = null } = {}) {
  const config = scanHubDir(dirs.config, { findDatabases: true });
  const data = scanHubDir(dirs.data, { findDatabases: true });
  const notes = scanHubDir(dirs.notes, { findDatabases: false });
  const cache = scanHubDir(dirs.cache, { findDatabases: true });

  const databases = [
    ...config.databases.map(d => ({ ...d, scope: 'config', relPath: 'config/' + d.relPath })),
    ...data.databases.map(d => ({ ...d, scope: 'data', relPath: 'data/' + d.relPath })),
  ];
  const walHealthy = databases.every(d => d.walHealthy);
  const lastBackup = readLastBackupMeta(dirs.data);
  const preciousBytes = config.bytes + data.bytes + notes.bytes;

  return {
    hubDir: hubDir || null,
    paths: {
      config: dirs.config || '',
      data: dirs.data || '',
      notes: dirs.notes || '',
      cache: dirs.cache || '',
    },
    sizes: {
      configBytes: config.bytes,
      dataBytes: data.bytes,
      notesBytes: notes.bytes,
      cacheBytes: cache.bytes,
      preciousBytes,
    },
    databases,
    walHealthy,
    lastBackup,
    backupScript: 'deploy/server/backup-restore.sh',
  };
}

// hub-own: asynchronously walks hub-owned state directory (config/data/notes/cache) without blocking the event loop
async function scanHubDirAsync(rootDir, { findDatabases = false } = {}) {
  const result = { path: rootDir || '', exists: false, bytes: 0, files: 0, truncated: false, databases: [] };
  if (!rootDir) return result;
  let rootStat;
  try { rootStat = await fsp.stat(rootDir); } catch { return result; }
  if (!rootStat.isDirectory()) return result;
  result.exists = true;

  const stack = [rootDir];
  let visited = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    const fileBatch = [];
    for (const ent of entries) {
      if (visited >= MAX_SCAN_FILES) { result.truncated = true; break; }
      visited++;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'objects.git' || ent.name === 'node_modules') continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      fileBatch.push({ full, name: ent.name });
    }
    for (let i = 0; i < fileBatch.length; i += 32) {
      const slice = fileBatch.slice(i, i + 32);
      await Promise.all(slice.map(async ({ full, name }) => {
        let st;
        try { st = await fsp.stat(full); } catch { return; }
        result.files++;
        result.bytes += st.size;
        if (findDatabases && /\.(?:db|sqlite)$/i.test(name)) {
          const [walRes, shmRes] = await Promise.all([
            fsp.stat(full + '-wal').catch(() => null),
            fsp.stat(full + '-shm').catch(() => null),
          ]);
          const walBytes = walRes ? walRes.size : 0;
          const shmBytes = shmRes ? shmRes.size : 0;
          result.databases.push({
            relPath: path.relative(rootDir, full).split(path.sep).join('/'),
            bytes: st.size,
            walBytes,
            shmBytes,
            walActive: walBytes > 0 || shmBytes > 0,
            walHealthy: walBytes <= WAL_WARN_BYTES,
            mtime: st.mtime ? st.mtime.toISOString() : null,
          });
        }
      }));
      await new Promise(r => setImmediate(r));
    }
    if (result.truncated) break;
  }
  result.databases.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return result;
}

// hub-own: asynchronously reads hub-owned backup metadata from DATA_DIR/last-backup.json
async function readLastBackupMetaAsync(dataDir) {
  if (!dataDir) return null;
  const metaFile = path.join(dataDir, 'last-backup.json');
  try {
    const raw = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const createdMs = Date.parse(raw.createdAt || '');
    const ageHours = Number.isFinite(createdMs) ? Math.max(0, Math.round(((Date.now() - createdMs) / 3600e3) * 10) / 10) : null;
    return {
      createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
      archivePath: typeof raw.archivePath === 'string' ? raw.archivePath : null,
      sizeBytes: Number.isFinite(Number(raw.sizeBytes)) ? Number(raw.sizeBytes) : null,
      integrity: typeof raw.integrity === 'string' ? raw.integrity : null,
      databasesCount: Number.isFinite(Number(raw.databasesCount)) ? Number(raw.databasesCount) : null,
      filesCount: Number.isFinite(Number(raw.filesCount)) ? Number(raw.filesCount) : null,
      ageHours,
    };
  } catch {
    return null;
  }
}

async function inspectHubBackupInfoAsync({ dirs = {}, hubDir = null } = {}) {
  const [config, data, notes, cache, lastBackup] = await Promise.all([
    scanHubDirAsync(dirs.config, { findDatabases: true }),
    scanHubDirAsync(dirs.data, { findDatabases: true }),
    scanHubDirAsync(dirs.notes, { findDatabases: false }),
    scanHubDirAsync(dirs.cache, { findDatabases: true }),
    readLastBackupMetaAsync(dirs.data),
  ]);

  const databases = [
    ...config.databases.map(d => ({ ...d, scope: 'config', relPath: 'config/' + d.relPath })),
    ...data.databases.map(d => ({ ...d, scope: 'data', relPath: 'data/' + d.relPath })),
  ];
  const walHealthy = databases.every(d => d.walHealthy);
  const preciousBytes = config.bytes + data.bytes + notes.bytes;

  return {
    hubDir: hubDir || null,
    paths: {
      config: dirs.config || '',
      data: dirs.data || '',
      notes: dirs.notes || '',
      cache: dirs.cache || '',
    },
    sizes: {
      configBytes: config.bytes,
      dataBytes: data.bytes,
      notesBytes: notes.bytes,
      cacheBytes: cache.bytes,
      preciousBytes,
    },
    databases,
    walHealthy,
    lastBackup,
    backupScript: 'deploy/server/backup-restore.sh',
  };
}

function maskSsoForWizard(sso = {}, env = process.env) {
  const envHelper = String(env.CHATTERING_OS_PROVISION_HELPER || '').trim();
  return {
    configured: Boolean(sso.issuer && sso.clientId),
    name: sso.name || '',
    issuer: sso.issuer || '',
    clientId: sso.clientId || '',
    hasClientSecret: Boolean(sso.clientSecret),
    allowedDomains: Array.isArray(sso.allowedDomains) ? [...sso.allowedDomains] : [],
    autoProvision: Boolean(sso.autoProvision),
    syncGroups: sso.syncGroups !== false,
    groupsClaim: sso.groupsClaim || 'groups',
    adminGroups: Array.isArray(sso.adminGroups) ? [...sso.adminGroups] : [],
    sessionHours: Number(sso.sessionHours) || 12,
    provisioningMode: sso.provisioningMode || 'workspace-only',
    osProvisionHelper: sso.osProvisionHelper || '',
    osProvisionHelperConfigured: Boolean(sso.osProvisionHelper || envHelper),
    backchannelLogout: Boolean(sso.backchannelLogout),
  };
}

const DEFAULT_ANDROID_APK_URL = 'https://github.com/MaximeRivest/chattering/releases/download/android/Chattering-android.apk';
const DEFAULT_COMPANION_DOWNLOAD_BASE = 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest';

function resolveCompanionDownloadBase(rawBase = '', env = process.env) {
  const candidate = String(rawBase || (env && env.CHATTERING_COMPANION_DOWNLOAD_BASE) || '').trim();
  if (!candidate) return DEFAULT_COMPANION_DOWNLOAD_BASE;
  try {
    const parsed = new URL(candidate);
    if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && !parsed.username && !parsed.password) {
      return candidate.replace(/\/+$/, '');
    }
  } catch {}
  return DEFAULT_COMPANION_DOWNLOAD_BASE;
}

function buildCompanionDownloadMeta({ hubUrl, downloadBase = '', env = process.env } = {}) {
  const base = resolveCompanionDownloadBase(downloadBase, env);
  const cleanHub = String(hubUrl || '').trim().replace(/\/+$/, '');
  return {
    downloadBase: base,
    deepLink: cleanHub ? `chattering-companion://connect?hub=${encodeURIComponent(cleanHub)}` : 'chattering-companion://connect',
    downloads: {
      macArm64: `${base}/Chattering-Companion-mac-arm64.dmg`,
      macX64: `${base}/Chattering-Companion-mac-x64.dmg`,
      winX64: `${base}/Chattering-Companion-win-x64.exe`,
      linuxX64: `${base}/Chattering-Companion-linux-x64.tar.gz`,
      linuxArm64: `${base}/Chattering-Companion-linux-arm64.tar.gz`,
    },
    command: cleanHub ? `chattering companion --hub ${cleanHub}` : 'chattering companion',
    npxCommand: cleanHub ? `npx --yes github:MaximeRivest/chattering companion --hub ${cleanHub}` : 'npx --yes github:MaximeRivest/chattering companion',
    nodeCommand: cleanHub ? `node companion/desktop-companion.js --hub ${cleanHub}` : 'node companion/desktop-companion.js',
  };
}

// hub-own: checks whether this hub installation bundles a static chattering.apk file beside server.js
function hasBundledApk() {
  try { return fs.existsSync(path.join(__dirname, 'chattering.apk')); }
  catch { return false; }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function createTeamAdminRoutes({
  lifecycle,
  auditLog,
  getSettings,
  saveSettings,
  getRoster,
  canManageUsers,
  getHubStatus = () => null,
  getDirs = () => ({}),
  getHubDir = () => null,
  getEffectivePublicUrl = () => '',
  getEnvPublicUrl = () => '',
  isUnprivilegedHub = () => false,
  unprivilegedHubEnvLocked = false,
  getAiReadiness = async () => ({ configured: false, modelProviders: [], services: {} }),
  getProjectEnvDrivers = async () => null,
  teamRelay = null,
  qrSvgFn = null,
  androidApkUrl = '',
  androidVersion = '',
  companionDownloadBase = '',
  hasLocalApk = hasBundledApk,
  env = process.env,
  onSettingsChanged = () => {},
} = {}) {
  if (!lifecycle) throw new Error('createTeamAdminRoutes requires lifecycle');
  if (!auditLog) throw new Error('createTeamAdminRoutes requires auditLog');

  const renderQrSvg = typeof qrSvgFn === 'function'
    ? qrSvgFn
    : text => require('./anywhere-home.js').qrSvg(text);
  const resolvedGithubApkUrl = String(androidApkUrl || DEFAULT_ANDROID_APK_URL).trim();
  const resolvedAndroidVersion = String(androidVersion || (() => {
    try { return require('./package.json').androidApp || ''; }
    catch { return ''; }
  })()).trim();

  let backupInfoCache = null; // { at, value }
  let backupInfoInflight = null;
  let hubStatusCache = null; // { at, value }
  let hubStatusRefreshing = false;
  let aiReadinessCache = null; // { at, value }
  let aiReadinessInflight = null;
  const driversCache = new Map(); // key -> { at, value }
  const driversInflight = new Map(); // key -> Promise

  function invalidateCaches() {
    backupInfoCache = null;
    hubStatusCache = null;
    aiReadinessCache = null;
    driversCache.clear();
  }

  function startAiReadinessRefresh(identity) {
    if (aiReadinessInflight) return aiReadinessInflight;
    const p = Promise.resolve()
      .then(() => getAiReadiness(identity))
      .then(val => {
        const normalized = val || { configured: false, modelProviders: [], services: {} };
        aiReadinessCache = { at: Date.now(), value: normalized };
        return normalized;
      })
      .catch(() => (aiReadinessCache ? aiReadinessCache.value : { configured: false, modelProviders: [], services: {} }))
      .finally(() => {
        if (aiReadinessInflight === p) aiReadinessInflight = null;
      });
    aiReadinessInflight = p;
    return p;
  }

  async function getCachedAiReadiness(identity, { refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && aiReadinessCache) {
      const age = now - aiReadinessCache.at;
      if (age < BACKUP_INFO_CACHE_MS) return aiReadinessCache.value;
      if (age < SWR_MAX_AGE_MS) {
        startAiReadinessRefresh(identity).catch(() => {});
        return aiReadinessCache.value;
      }
    }
    return startAiReadinessRefresh(identity);
  }

  function startBackupInfoRefresh() {
    if (backupInfoInflight) return backupInfoInflight;
    const p = inspectHubBackupInfoAsync({ dirs: getDirs(), hubDir: getHubDir() })
      .then(val => {
        backupInfoCache = { at: Date.now(), value: val };
        return val;
      })
      .finally(() => {
        if (backupInfoInflight === p) backupInfoInflight = null;
      });
    backupInfoInflight = p;
    return p;
  }

  async function getCachedBackupInfo({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && backupInfoCache) {
      const age = now - backupInfoCache.at;
      if (age < BACKUP_INFO_CACHE_MS) return backupInfoCache.value;
      if (age < SWR_MAX_AGE_MS) {
        startBackupInfoRefresh().catch(() => {});
        return backupInfoCache.value;
      }
    }
    return startBackupInfoRefresh();
  }

  function driversKeyFor(identity) {
    return (identity && identity.user && (identity.user.account || identity.user.id)) || 'local';
  }

  function startProjectEnvDriversRefresh(identity, key) {
    if (driversInflight.has(key)) return driversInflight.get(key);
    const p = Promise.race([
      Promise.resolve().then(() => getProjectEnvDrivers(identity)).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 4000)),
    ])
      .then(val => {
        if (val != null || !driversCache.has(key)) {
          driversCache.set(key, { at: Date.now(), value: val });
        }
        return val;
      })
      .finally(() => {
        if (driversInflight.get(key) === p) driversInflight.delete(key);
      });
    driversInflight.set(key, p);
    return p;
  }

  async function getCachedProjectEnvDrivers(identity, { refresh = false } = {}) {
    const key = driversKeyFor(identity);
    const now = Date.now();
    const hit = driversCache.get(key);
    if (!refresh && hit) {
      const age = now - hit.at;
      if (age < DRIVERS_CACHE_MS) return hit.value;
      if (age < SWR_MAX_AGE_MS) {
        startProjectEnvDriversRefresh(identity, key).catch(() => {});
        return hit.value;
      }
    }
    return startProjectEnvDriversRefresh(identity, key);
  }

  function getCachedHubStatus({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && hubStatusCache) {
      const age = now - hubStatusCache.at;
      if (age < HUB_STATUS_CACHE_MS) return hubStatusCache.value;
      if (age < SWR_MAX_AGE_MS) {
        if (!hubStatusRefreshing) {
          hubStatusRefreshing = true;
          setImmediate(() => {
            try { hubStatusCache = { at: Date.now(), value: getHubStatus() }; } catch {}
            finally { hubStatusRefreshing = false; }
          });
        }
        return hubStatusCache.value;
      }
    }
    let val = null;
    try { val = getHubStatus(); } catch {}
    hubStatusCache = { at: Date.now(), value: val };
    return val;
  }

  async function buildSetupStatus(identity, req = null, { refresh = false } = {}) {
    const settings = getSettings() || {};
    const roster = getRoster() || { users: [], groups: [] };
    const envPublicUrl = String(getEnvPublicUrl() || '').trim();
    const publicUrl = String(getEffectivePublicUrl() || '').trim();
    const isHttps = publicUrl.toLowerCase().startsWith('https://');
    let reqOrigin = '';
    if (req && req.headers && req.headers.host) {
      const proto = (req.socket && req.socket.encrypted) || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https' ? 'https' : 'http';
      reqOrigin = `${proto}://${req.headers.host}`;
    }
    const redirectBase = publicUrl || reqOrigin || 'https://your-domain.example.com';
    const ssoRedirectUri = redirectBase.replace(/\/+$/, '') + '/auth/sso/callback';
    const backchannelLogoutUri = redirectBase.replace(/\/+$/, '') + '/auth/sso/backchannel-logout';

    const hub = getCachedHubStatus({ refresh });

    const [aiRes, driversRes, backup] = await Promise.all([
      getCachedAiReadiness(identity, { refresh }),
      getCachedProjectEnvDrivers(identity, { refresh }),
      getCachedBackupInfo({ refresh }),
    ]);

    const ai = aiRes || { configured: false, modelProviders: [], services: {} };
    const drivers = driversRes || null;
    const availableDrivers = drivers
      ? Object.entries(drivers).filter(([, v]) => v && v.available).map(([k]) => k)
      : [];

    const sso = maskSsoForWizard(settings.sso || {}, env);

    const allUsers = Array.isArray(roster.users) ? roster.users : [];
    const activeUsers = allUsers.filter(u => !u.disabled);
    const disabledUsers = allUsers.filter(u => !!u.disabled);
    const admins = activeUsers.filter(u => u.role === 'owner' || u.role === 'admin');
    const unlinkedUsers = activeUsers.filter(u => u.scope !== 'guest' && !u.account);
    const pendingOsProvisioningUsers = activeUsers.filter(u => u.sso && (u.sso.provisioningStatus === 'pending-os-account' || u.sso.provisioningStatus === 'provision-failed'));

    const checklist = [
      {
        id: 'domain',
        label: 'Public domain & HTTPS',
        status: publicUrl ? (isHttps ? 'ok' : 'warn') : 'missing',
        summary: publicUrl
          ? (isHttps ? `${publicUrl} (HTTPS)` : `${publicUrl} (HTTP — use HTTPS in production)`)
          : 'Not configured (using request host)',
        detail: `OIDC callback URL: ${ssoRedirectUri}`,
      },
      {
        id: 'isolation',
        label: 'Hub & tenant isolation',
        status: hub && hub.mode === 'unprivileged'
          ? (hub.ready ? 'ok' : 'warn')
          : (settings.isolation === 'per-person' ? 'ok' : 'warn'),
        summary: hub && hub.mode === 'unprivileged'
          ? (hub.ready ? 'Unprivileged Hub active and ready' : `Unprivileged Hub active (${hub.blockers.length} blocker(s))`)
          : (settings.isolation === 'per-person' ? 'Per-person sandbox walls enabled' : 'Household mode (shared host permissions)'),
        detail: hub ? `Service user: ${hub.serviceUser || 'unknown'} · Hub dir: ${hub.hubDir || backup.paths.data}` : '',
      },
      {
        id: 'sso',
        label: 'Company SSO (OIDC)',
        status: sso.configured ? 'ok' : 'missing',
        summary: sso.configured
          ? `${sso.name || sso.issuer} · ${sso.autoProvision ? 'auto-provision on' : 'manual invite'} · ${sso.provisioningMode}`
          : 'Not configured (token/invite sign-in only)',
        detail: sso.configured
          ? `Domains: ${sso.allowedDomains.length ? sso.allowedDomains.join(', ') : 'any verified'} · Group sync: ${sso.syncGroups ? 'on' : 'off'}`
          : 'Configure Google Workspace, Okta, Entra ID, Keycloak, or Authentik below.',
      },
      {
        id: 'ai',
        label: 'AI model providers & auxiliary services',
        status: ai.configured ? 'ok' : 'missing',
        summary: ai.configured
          ? `${(ai.modelProviders || []).length} model provider(s) ready`
          : 'No shared AI model provider detected yet',
        detail: ai.servicesSummary || 'Configure keys in Settings → AI accounts & AI services.',
      },
      {
        id: 'project-envs',
        label: 'Cloud project environments',
        status: availableDrivers.length ? 'ok' : 'warn',
        summary: availableDrivers.length
          ? `Available drivers: ${availableDrivers.join(', ')}`
          : 'No container/bwrap driver detected',
        detail: 'Workspaces isolate per-person code & dependencies (design/121).',
      },
      {
        id: 'backup',
        label: 'Backups & SQLite WAL health',
        status: !backup.walHealthy ? 'warn' : (backup.lastBackup && backup.lastBackup.integrity === 'ok' ? 'ok' : 'warn'),
        summary: backup.lastBackup && backup.lastBackup.createdAt
          ? `Last backup ${backup.lastBackup.ageHours != null ? backup.lastBackup.ageHours + 'h ago' : backup.lastBackup.createdAt} (${backup.lastBackup.integrity || 'recorded'})`
          : `No backup recorded yet · ${backup.databases.length} SQLite DB(s), WAL ${backup.walHealthy ? 'healthy' : 'large'}`,
        detail: 'Run deploy/server/backup-restore.sh backup for consistent online SQLite backups.',
      },
    ];

    return {
      domain: {
        ok: Boolean(publicUrl && isHttps),
        publicUrl,
        source: envPublicUrl ? 'env' : (settings.publicUrl ? 'settings' : 'none'),
        https: isHttps,
        envLocked: Boolean(envPublicUrl),
        ssoRedirectUri,
        backchannelLogoutUri,
      },
      hub,
      isolation: {
        mode: settings.isolation || 'household',
        accountsRequired: Boolean(settings.accountsRequired),
        unprivilegedHub: Boolean(isUnprivilegedHub()),
        envLocked: Boolean(unprivilegedHubEnvLocked),
      },
      budgets: {
        monthlyPerPerson: settings.budgets ? settings.budgets.monthlyPerPerson : null,
        people: (settings.budgets && settings.budgets.people) ? settings.budgets.people : {},
      },
      sso: { ...sso, redirectUri: ssoRedirectUri, backchannelLogoutUri },
      ai,
      projectEnvs: {
        available: availableDrivers.length > 0,
        drivers: drivers || {},
        availableDrivers,
      },
      backup,
      team: {
        totalUsers: allUsers.length,
        activeUsers: activeUsers.length,
        disabledUsers: disabledUsers.length,
        admins: admins.length,
        unlinkedUsers: unlinkedUsers.length,
        pendingOsProvisioningUsers: pendingOsProvisioningUsers.map(u => ({
          id: u.id,
          name: u.name,
          status: u.sso && u.sso.provisioningStatus,
          message: u.sso && u.sso.provisioningMessage,
        })),
        groups: Array.isArray(roster.groups) ? roster.groups : [],
      },
      users: allUsers.map(usersLib.publicUser),
      relay: teamRelay ? teamRelay.status() : null,
      checklist,
    };
  }

  function parseAuditFilters(searchParams) {
    return {
      since: searchParams.get('since') || undefined,
      until: searchParams.get('until') || undefined,
      action: searchParams.get('action') || undefined,
      actionPrefix: searchParams.get('actionPrefix') || undefined,
      actorId: searchParams.get('actorId') || undefined,
      targetType: searchParams.get('targetType') || undefined,
      targetId: searchParams.get('targetId') || undefined,
      ok: searchParams.has('ok') ? searchParams.get('ok') : undefined,
      q: searchParams.get('q') || undefined,
      limit: searchParams.get('limit') || undefined,
      offset: searchParams.get('offset') || undefined,
      order: searchParams.get('order') || undefined,
    };
  }

  function buildMobileQrPayload(req = null) {
    const settings = getSettings() || {};
    const envPublicUrl = String(getEnvPublicUrl() || '').trim().replace(/\/+$/, '');
    const settingsPublicUrl = String(settings.publicUrl || '').trim().replace(/\/+$/, '');
    const relayState = teamRelay ? teamRelay.status() : null;
    const relayPublicUrl = (relayState && relayState.enabled && relayState.publicUrl)
      ? String(relayState.publicUrl).trim().replace(/\/+$/, '')
      : '';
    const effective = String(getEffectivePublicUrl() || '').trim().replace(/\/+$/, '');

    let reqOrigin = '';
    if (req && req.headers && req.headers.host) {
      const proto = (req.socket && req.socket.encrypted)
        || String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https'
        ? 'https'
        : 'http';
      reqOrigin = `${proto}://${req.headers.host}`;
    }

    let hubUrl = '';
    let hubUrlSource = 'requestOrigin';
    if (envPublicUrl) {
      hubUrl = envPublicUrl;
      hubUrlSource = 'env';
    } else if (settingsPublicUrl) {
      hubUrl = settingsPublicUrl;
      hubUrlSource = 'settings';
    } else if (relayPublicUrl) {
      hubUrl = relayPublicUrl;
      hubUrlSource = 'teamRelay';
    } else if (effective) {
      hubUrl = effective;
      hubUrlSource = 'publicUrl';
    } else {
      hubUrl = reqOrigin || 'http://127.0.0.1:7433';
      hubUrlSource = 'requestOrigin';
    }

    let isHttps = false;
    let isLoopback = false;
    try {
      const parsed = new URL(hubUrl);
      isHttps = parsed.protocol === 'https:';
      isLoopback = isLoopbackHost(parsed.hostname);
    } catch {}

    const sso = settings.sso || {};
    const oidcEnabled = Boolean(sso.issuer && sso.clientId);
    const oidcName = String(sso.name || '').trim();

    const localApkAvailable = Boolean(typeof hasLocalApk === 'function' ? hasLocalApk() : false);
    const effectiveApkUrl = localApkAvailable ? `${hubUrl}/chattering.apk` : resolvedGithubApkUrl;
    const qrSvg = String(renderQrSvg(hubUrl)).replace('aria-label="Pairing code"', 'aria-label="Chattering Hub QR code"');
    const apkQrSvg = String(renderQrSvg(resolvedGithubApkUrl)).replace('aria-label="Pairing code"', 'aria-label="Android APK download QR code"');

    return {
      ok: true,
      hubUrl,
      hubUrlSource,
      isHttps,
      isLoopback,
      qrSvg,
      androidApkUrl: effectiveApkUrl,
      androidVersion: resolvedAndroidVersion,
      android: {
        apkUrl: effectiveApkUrl,
        githubApkUrl: resolvedGithubApkUrl,
        localApkAvailable,
        localApkPath: localApkAvailable ? '/chattering.apk' : null,
        version: resolvedAndroidVersion,
        deepLink: `chattering://hub?url=${encodeURIComponent(hubUrl)}`,
        apkQrSvg,
      },
      iphonePwa: {
        url: hubUrl,
        steps: [
          'Scan the QR code with your iPhone Camera to open Chattering in Safari.',
          'Tap Share (↑) → Add to Home Screen for the full-screen Chattering app.',
        ],
      },
      oidcEnabled,
      oidcName,
      companion: buildCompanionDownloadMeta({ hubUrl, downloadBase: companionDownloadBase, env }),
    };
  }

  function handleMobileQr(req, res, u, identity) {
    if (!identity || !identity.user || identity.user.scope === 'guest') {
      return sendJson(res, 403, { error: 'Mobile QR onboarding is available to team members only.' });
    }
    try {
      return sendJson(res, 200, buildMobileQrPayload(req));
    } catch (err) {
      return sendJson(res, (err && err.status) || 500, {
        error: (err && err.message) || 'Could not generate mobile QR onboarding payload.',
      });
    }
  }

  async function handleRequest(req, res, u, identity, clientIp = '') {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;

    // Member-accessible onboarding route (design/133): allowed for every non-guest member.
    if (method === 'GET' && pathname === '/api/team/mobile-qr') {
      return handleMobileQr(req, res, u, identity);
    }

    if (!canManageUsers(identity)) {
      return sendJson(res, 403, { error: 'Only the owner or an administrator can access team administration.' });
    }

    try {
      // GET /api/team/setup-status
      if (method === 'GET' && pathname === '/api/team/setup-status') {
        const refresh = u.searchParams.get('refresh') === '1';
        const status = await buildSetupStatus(identity, req, { refresh });
        return sendJson(res, 200, status);
      }

      // POST /api/team/sso/test — live OIDC discovery + JWKS probe before saving
      if (method === 'POST' && pathname === '/api/team/sso/test') {
        const body = await readJsonBody(req, 16 * 1024);
        const curSso = (getSettings() || {}).sso || {};
        const issuer = String(body.issuer !== undefined ? body.issuer : (curSso.issuer || '')).trim();
        if (!issuer) return sendJson(res, 400, { error: 'issuer URL is required' });
        try {
          const probe = await lifecycle.probeOidcProvider(issuer);
          auditLog.record({
            action: 'team.sso_tested',
            actor: identity && identity.user,
            targetType: 'sso',
            targetId: probe.issuer,
            ip: clientIp,
            ok: true,
            detail: { keyCount: probe.keyCount, latencyMs: probe.latencyMs, algorithms: probe.supportedAlgorithms },
          });
          return sendJson(res, 200, probe);
        } catch (err) {
          const msg = (err && err.message) || String(err);
          auditLog.record({
            action: 'team.sso_tested',
            actor: identity && identity.user,
            targetType: 'sso',
            targetId: issuer,
            ip: clientIp,
            ok: false,
            detail: { error: msg },
          });
          return sendJson(res, 400, { ok: false, error: msg });
        }
      }

      // POST /api/team/setup-wizard — atomic guided save
      if (method === 'POST' && pathname === '/api/team/setup-wizard') {
        const body = await readJsonBody(req, 64 * 1024);
        const cur = getSettings() || {};
        const patch = { ...cur };
        const warnings = [];
        const changedFields = [];

        if (body.publicUrl !== undefined) {
          const rawUrl = String(body.publicUrl || '').trim();
          if (rawUrl && !settingsLib.normalizePublicUrl(rawUrl)) {
            return sendJson(res, 400, { error: 'publicUrl must be an https:// URL (or http://127.0.0.1 / http://localhost for local dev).' });
          }
          patch.publicUrl = settingsLib.normalizePublicUrl(rawUrl);
          changedFields.push('publicUrl');
          if (getEnvPublicUrl() && patch.publicUrl && patch.publicUrl !== getEnvPublicUrl()) {
            warnings.push('CHATTERING_PUBLIC_URL environment variable is set and takes precedence over settings.publicUrl.');
          }
        }

        if (body.isolation !== undefined) {
          if (body.isolation !== 'household' && body.isolation !== 'per-person') {
            return sendJson(res, 400, { error: 'isolation must be "household" or "per-person".' });
          }
          patch.isolation = body.isolation;
          changedFields.push('isolation');
        }

        if (body.accountsRequired !== undefined) {
          patch.accountsRequired = body.accountsRequired === true;
          changedFields.push('accountsRequired');
        }

        if (body.unprivilegedHub !== undefined) {
          if (unprivilegedHubEnvLocked && body.unprivilegedHub !== true) {
            return sendJson(res, 400, { error: 'unprivilegedHub is locked on by CHATTERING_UNPRIVILEGED_HUB=1.' });
          }
          patch.unprivilegedHub = body.unprivilegedHub === true;
          changedFields.push('unprivilegedHub');
        }

        if (body.budgets !== undefined) {
          const curBudgets = cur.budgets || { monthlyPerPerson: null, people: {} };
          if (typeof body.budgets === 'number' || body.budgets === null || body.budgets === '') {
            patch.budgets = { ...curBudgets, monthlyPerPerson: body.budgets === '' ? null : body.budgets };
          } else if (body.budgets && typeof body.budgets === 'object') {
            patch.budgets = {
              monthlyPerPerson: body.budgets.monthlyPerPerson !== undefined ? body.budgets.monthlyPerPerson : curBudgets.monthlyPerPerson,
              people: body.budgets.people !== undefined ? body.budgets.people : curBudgets.people,
            };
          } else {
            return sendJson(res, 400, { error: 'budgets must be an object or number.' });
          }
          changedFields.push('budgets');
        } else if (body.monthlyBudget !== undefined) {
          const curBudgets = cur.budgets || { monthlyPerPerson: null, people: {} };
          patch.budgets = { ...curBudgets, monthlyPerPerson: body.monthlyBudget === '' ? null : body.monthlyBudget };
          changedFields.push('budgets');
        }

        let ssoProbe = null;
        if (body.sso !== undefined) {
          if (!body.sso || typeof body.sso !== 'object') {
            return sendJson(res, 400, { error: 'sso must be an object.' });
          }
          const incomingSso = { ...(cur.sso || {}), ...body.sso };
          if (body.sso.clearClientSecret === true) {
            incomingSso.clientSecret = '';
          } else if (!body.sso.clientSecret && cur.sso && cur.sso.clientSecret) {
            incomingSso.clientSecret = cur.sso.clientSecret;
          }
          if (body.sso.issuer && !/^https:\/\/[^\s]+$/i.test(String(body.sso.issuer).trim()) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(String(body.sso.issuer).trim())) {
            return sendJson(res, 400, { error: 'sso.issuer must be an https:// URL.' });
          }
          if (body.sso.provisioningMode !== undefined && !settingsLib.SSO_PROVISIONING_MODES.includes(body.sso.provisioningMode)) {
            return sendJson(res, 400, { error: 'sso.provisioningMode must be one of: ' + settingsLib.SSO_PROVISIONING_MODES.join(', ') });
          }
          if (body.sso.osProvisionHelper !== undefined && String(body.sso.osProvisionHelper || '').trim() !== '') {
            if (!settingsLib.normalizeHelperPath(body.sso.osProvisionHelper)) {
              return sendJson(res, 400, { error: 'sso.osProvisionHelper must be an absolute path without shell metacharacters or .. segments.' });
            }
          }
          const normalizedSso = settingsLib.normalizeSso(incomingSso);
          // Live OIDC discovery + JWKS verification probe before saving when issuer is set (unless explicitly skipped).
          if (normalizedSso.issuer && body.verifySso !== false && body.skipSsoProbe !== true) {
            try {
              ssoProbe = await lifecycle.probeOidcProvider(normalizedSso.issuer);
            } catch (err) {
              return sendJson(res, 400, {
                error: 'OIDC discovery probe failed: ' + ((err && err.message) || String(err)),
                code: 'SSO_PROBE_FAILED',
              });
            }
          }
          patch.sso = normalizedSso;
          changedFields.push('sso');
        }

        if (unprivilegedHubEnvLocked) patch.unprivilegedHub = true;
        const normalized = settingsLib.normalizeSettings(patch);
        await Promise.resolve(saveSettings(normalized));
        invalidateCaches();
        try { onSettingsChanged(normalized); } catch {}

        auditLog.record({
          action: 'team.setup_wizard_saved',
          actor: identity && identity.user,
          targetType: 'team',
          targetId: 'setup',
          ip: clientIp,
          ok: true,
          detail: {
            changedFields,
            publicUrl: normalized.publicUrl || '',
            isolation: normalized.isolation,
            accountsRequired: normalized.accountsRequired,
            unprivilegedHub: normalized.unprivilegedHub,
            ssoConfigured: Boolean(normalized.sso && normalized.sso.issuer && normalized.sso.clientId),
            ssoIssuer: (normalized.sso && normalized.sso.issuer) || '',
            ssoAutoProvision: Boolean(normalized.sso && normalized.sso.autoProvision),
            ssoProvisioningMode: (normalized.sso && normalized.sso.provisioningMode) || 'workspace-only',
            monthlyPerPerson: normalized.budgets ? normalized.budgets.monthlyPerPerson : null,
            ssoVerified: Boolean(ssoProbe && ssoProbe.ok),
          },
        });

        const setupStatus = await buildSetupStatus(identity, req);
        return sendJson(res, 200, { ok: true, ssoProbe, warnings, setupStatus });
      }

      // POST /api/team/offboard — one-click instant offboarding
      if (method === 'POST' && pathname === '/api/team/offboard') {
        const body = await readJsonBody(req, 16 * 1024);
        const userId = String(body.userId || body.id || '').trim();
        if (!userId) return sendJson(res, 400, { error: 'userId is required.' });
        const receipt = await lifecycle.offboardUser(userId, {
          actor: identity && identity.user,
          ip: clientIp,
          reason: body.reason || '',
          destroyWorkspaces: body.destroyWorkspaces === true,
          revokeSyncPeers: body.revokeSyncPeers !== false,
          purgeToolCredentials: body.purgeToolCredentials === true,
        });
        invalidateCaches();
        return sendJson(res, 200, receipt);
      }

      // POST /api/team/sessions/revoke — manual session revocation without disabling user
      if (method === 'POST' && pathname === '/api/team/sessions/revoke') {
        const body = await readJsonBody(req, 16 * 1024);
        const userId = String(body.userId || body.id || '').trim();
        if (!userId) return sendJson(res, 400, { error: 'userId is required.' });
        const receipt = await lifecycle.revokeUserSessions(userId, {
          actor: identity && identity.user,
          ip: clientIp,
          reason: body.reason || 'Revoked by administrator',
          via: 'admin',
        });
        return sendJson(res, 200, receipt);
      }

      // GET /api/team/audit — filtered team audit trail
      if (method === 'GET' && pathname === '/api/team/audit') {
        const filters = parseAuditFilters(u.searchParams);
        const result = auditLog.query(filters);
        const st = auditLog.stats();
        return sendJson(res, 200, { ...result, file: st.file, bytes: st.bytes });
      }

      // GET /api/team/audit/export — JSON or RFC-4180 CSV download
      if (method === 'GET' && pathname === '/api/team/audit/export') {
        const format = String(u.searchParams.get('format') || 'json').trim().toLowerCase();
        if (format !== 'json' && format !== 'csv') {
          return sendJson(res, 400, { error: 'format must be "json" or "csv".' });
        }
        const filters = parseAuditFilters(u.searchParams);
        const day = new Date().toISOString().slice(0, 10);
        const payload = format === 'csv' ? auditLog.exportCsv(filters) : auditLog.exportJson(filters);
        const contentType = format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8';
        const filename = `chattering-audit-${day}.${format}`;

        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Disposition': `attachment; filename="${filename}"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(payload);

        // Record the export AFTER generating the snapshot so the export doesn't include itself.
        try {
          auditLog.record({
            action: 'audit.exported',
            actor: identity && identity.user,
            targetType: 'audit',
            targetId: format,
            ip: clientIp,
            ok: true,
            detail: { format, filters: { since: filters.since || null, until: filters.until || null, action: filters.action || null, actorId: filters.actorId || null } },
          });
        } catch {}
        return;
      }

      // GET /api/team/backup-info — hub state paths, DB sizes, WAL health, last backup metadata
      if (method === 'GET' && pathname === '/api/team/backup-info') {
        const refresh = u.searchParams.get('refresh') === '1';
        const info = await getCachedBackupInfo({ refresh });
        return sendJson(res, 200, info);
      }

      // GET /api/team/relay — Zero-DNS Rockfrog Team Relay status (never exposes plaintext token)
      if (method === 'GET' && pathname === '/api/team/relay') {
        if (!teamRelay) return sendJson(res, 503, { error: 'Team relay is not available on this server.' });
        return sendJson(res, 200, teamRelay.status());
      }

      // POST /api/team/relay/claim — claim a *.rockfrog.team slug (or reconnect an existing paused claim)
      if (method === 'POST' && pathname === '/api/team/relay/claim') {
        if (!teamRelay) return sendJson(res, 503, { error: 'Team relay is not available on this server.' });
        const body = await readJsonBody(req, 16 * 1024);
        const extraSecrets = body && body.inviteCode ? [String(body.inviteCode)] : [];
        if (body.reconnect === true && !body.slug) {
          try {
            const relay = await teamRelay.connect();
            auditLog.record({
              action: 'team_relay.connected',
              actor: identity && identity.user,
              targetType: 'team_relay',
              targetId: relay.slug || 'none',
              ip: clientIp,
              ok: true,
              detail: {
                slug: relay.slug,
                publicUrl: relay.publicUrl,
                relayUrl: relay.relayUrl,
                state: relay.state,
                tokenHint: relay.tokenHint,
              },
            });
            return sendJson(res, 200, { ok: true, relay });
          } catch (err) {
            auditLog.record({
              action: 'team_relay.connected',
              actor: identity && identity.user,
              targetType: 'team_relay',
              targetId: (teamRelay.status() || {}).slug || 'none',
              ip: clientIp,
              ok: false,
              detail: { error: (err && err.message) || String(err), code: (err && err.code) || '' },
            });
            return sendJson(res, (err && err.status) || 400, {
              error: (err && err.message) || 'Could not reconnect team relay.',
              ...(err && err.code ? { code: err.code } : {}),
            });
          }
        }
        try {
          const relay = await teamRelay.claimSlug({
            relayUrl: body.relayUrl,
            slug: body.slug,
            inviteCode: body.inviteCode,
          });
          auditLog.record({
            action: 'team_relay.claimed',
            actor: identity && identity.user,
            targetType: 'team_relay',
            targetId: relay.slug,
            ip: clientIp,
            ok: true,
            detail: {
              slug: relay.slug,
              publicUrl: relay.publicUrl,
              relayUrl: relay.relayUrl,
              state: relay.state,
              tokenHint: relay.tokenHint,
            },
            extraSecrets,
          });
          return sendJson(res, 200, { ok: true, relay });
        } catch (err) {
          auditLog.record({
            action: 'team_relay.claimed',
            actor: identity && identity.user,
            targetType: 'team_relay',
            targetId: String(body.slug || '').trim().toLowerCase() || 'unknown',
            ip: clientIp,
            ok: false,
            detail: {
              slug: String(body.slug || '').trim().toLowerCase(),
              error: (err && err.message) || String(err),
              code: (err && err.code) || '',
            },
            extraSecrets,
          });
          return sendJson(res, (err && err.status) || 400, {
            error: (err && err.message) || 'Could not claim team address.',
            ...(err && err.code ? { code: err.code } : {}),
          });
        }
      }

      // POST /api/team/relay/disconnect — pause tunnel or permanently release slug (release: true)
      if (method === 'POST' && pathname === '/api/team/relay/disconnect') {
        if (!teamRelay) return sendJson(res, 503, { error: 'Team relay is not available on this server.' });
        const body = await readJsonBody(req, 16 * 1024);
        const prev = teamRelay.status();
        if (body.release === true) {
          const out = await teamRelay.releaseSlug({ force: body.force === true });
          auditLog.record({
            action: 'team_relay.released',
            actor: identity && identity.user,
            targetType: 'team_relay',
            targetId: prev.slug || 'none',
            ip: clientIp,
            ok: true,
            detail: {
              slug: prev.slug,
              publicUrl: prev.publicUrl,
              relayUrl: prev.relayUrl,
            },
          });
          return sendJson(res, 200, { ok: true, released: true, relay: out.relay });
        }
        const relay = await teamRelay.disconnect({ persist: true });
        auditLog.record({
          action: 'team_relay.disconnected',
          actor: identity && identity.user,
          targetType: 'team_relay',
          targetId: prev.slug || 'none',
          ip: clientIp,
          ok: true,
          detail: {
            slug: prev.slug,
            publicUrl: prev.publicUrl,
            relayUrl: prev.relayUrl,
          },
        });
        return sendJson(res, 200, { ok: true, released: false, relay });
      }

      return sendJson(res, 404, { error: `Unknown team admin route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: (err && err.message) || 'Team admin request failed.',
        ...(err && err.code ? { code: err.code } : {}),
      });
    }
  }

  return {
    handleRequest,
    handleMobileQr,
    buildMobileQrPayload,
    buildSetupStatus,
    invalidateCaches,
    inspectHubBackupInfo: () => inspectHubBackupInfo({ dirs: getDirs(), hubDir: getHubDir() }),
  };
}

module.exports = {
  DEFAULT_COMPANION_DOWNLOAD_BASE,
  resolveCompanionDownloadBase,
  buildCompanionDownloadMeta,
  createTeamAdminRoutes,
  inspectHubBackupInfo,
  inspectHubBackupInfoAsync,
  scanHubDir,
  scanHubDirAsync,
  readLastBackupMeta,
  readLastBackupMetaAsync,
  maskSsoForWizard,
};
