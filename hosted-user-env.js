'use strict';
// hosted-user-env.js — Per-user isolated workspace & credential home for
// Hosted app.rockfrog.ai Mode (CHATTERING_HOSTED_APP=1, design/134).
//
// Maps every hosted userId to strictly isolated hub-owned 0700 directories
// under DATA_DIR/hosted-users/<userId>/ and builds a scrubbed environment so
// all five agent harnesses (pi, claude, codex, agy, muse) and their OAuth
// login flows operate strictly inside that user's own home and workspace,
// never inheriting the Hub operator's keys or touching another user's files.

const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform.js');

const USER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

// Hub operator credentials, AI keys, and control-plane secrets that MUST NEVER
// leak into a hosted user's agent worker or OAuth login child process.
const SCRUBBED_HUB_ENV_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'OPENROUTER_API_KEY',
  'META_API_KEY',
  'DEEPGRAM_API_KEY',
  'ELEVENLABS_API_KEY',
  'TYPESAFE_API_KEY',
  'XAI_API_KEY',
  'GROQ_API_KEY',
  'MISTRAL_API_KEY',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AZURE_OPENAI_API_KEY',
  'CHATTERING_TOKEN',
  'CHATTERING_TOKEN_FILE',
  'CHATTERING_GOOGLE_CLIENT_SECRET',
  'CHATTERING_GITHUB_CLIENT_SECRET',
  'CHATTERING_ENV_VAULT_KEY',
  'CHATTERING_SECRETS_KEY',
  'CHATTERING_AI_GATEWAY_KEY',
  'CHATTERING_CONNECTORS_KEY',
  'CHATTERING_HUB_DIR',
  'CHATTERING_CONFIG_DIR',
  'CHATTERING_CACHE_DIR',
  'CHATTERING_NOTES_DIR',
  'CHATTERING_CHECKPOINT_DIR',
  'CHATTERING_DELEGATION_ROOT',
  'PI_CODING_AGENT_DIR',
  'PI_AGENT_DIR',
  'CLAUDE_CONFIG_DIR',
  'CHATTERING_CLAUDE_ACCOUNTS_DIR',
  'CODEX_HOME',
  'CHATTERING_V2_DATA_DIR',
  'CHATTERING_DATA_DIR',
]);

function assertValidHostedUserId(userId) {
  const id = String(userId == null ? '' : userId).trim();
  if (!USER_ID_RE.test(id)) {
    throw Object.assign(new Error('Invalid hosted user identifier.'), { status: 400 });
  }
  return id;
}

function hostedUsersBaseDir(dataDir) {
  const base = String(dataDir || '').trim();
  if (!base || !path.isAbsolute(base)) {
    throw Object.assign(new Error('Hosted user storage requires an absolute dataDir.'), { status: 500 });
  }
  return path.resolve(base, 'hosted-users');
}

function hostedUserPaths(dataDir, userId) {
  const id = assertValidHostedUserId(userId);
  const usersRoot = hostedUsersBaseDir(dataDir);
  const root = path.resolve(usersRoot, id);
  if (root !== path.join(usersRoot, id) || !root.startsWith(usersRoot + path.sep)) {
    throw Object.assign(new Error('Hosted user path escaped storage root.'), { status: 400 });
  }
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const xdgConfig = path.join(home, '.config');
  const xdgData = path.join(home, '.local', 'share');
  const xdgState = path.join(home, '.local', 'state');
  const xdgCache = path.join(home, '.cache');
  const piAgentDir = path.join(home, '.pi', 'agent');
  const claudeConfigDir = path.join(home, '.claude');
  const claudeAccountsDir = path.join(home, '.claude-accounts');
  const codexHome = path.join(home, '.codex');
  const agyHome = path.join(home, '.gemini', 'antigravity-cli');
  const museConfigDir = path.join(xdgConfig, 'muse');
  const museDataDir = path.join(xdgData, 'muse');
  const v2DataDir = path.join(xdgData, 'chattering-v2');
  const userDataDir = path.join(xdgData, 'chattering');

  return {
    userId: id,
    usersRoot,
    root,
    workspace,
    home,
    xdgConfig,
    xdgData,
    xdgState,
    xdgCache,
    piAgentDir,
    piAuthPath: path.join(piAgentDir, 'auth.json'),
    piModelsPath: path.join(piAgentDir, 'models.json'),
    piSettingsPath: path.join(piAgentDir, 'settings.json'),
    claudeConfigDir,
    claudeAccountsDir,
    claudeCredentialsPath: path.join(claudeConfigDir, '.credentials.json'),
    claudeStatePath: path.join(home, '.claude.json'),
    codexHome,
    codexAuthPath: path.join(codexHome, 'auth.json'),
    agyHome,
    agyTokenPath: path.join(agyHome, 'antigravity-oauth-token'),
    museConfigDir,
    museDataDir,
    museAuthPath: path.join(museConfigDir, 'auth.json'),
    v2DataDir,
    userDataDir,
  };
}

// hub-own: creates 0700 isolated per-user home & workspace dirs inside hub DATA_DIR/hosted-users
function ensureHostedUserDirs(dataDir, userId) {
  const p = hostedUserPaths(dataDir, userId);
  const dirs = [
    p.usersRoot,
    p.root,
    p.workspace,
    p.home,
    p.xdgConfig,
    p.xdgData,
    p.xdgState,
    p.xdgCache,
    p.piAgentDir,
    path.join(p.piAgentDir, 'sessions'),
    p.claudeConfigDir,
    p.claudeAccountsDir,
    p.codexHome,
    p.agyHome,
    p.museConfigDir,
    p.museDataDir,
    p.v2DataDir,
    p.userDataDir,
  ];
  for (const d of dirs) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  if (!platform.IS_WIN) {
    for (const d of [p.usersRoot, p.root, p.workspace, p.home, p.piAgentDir, p.claudeConfigDir, p.codexHome, p.agyHome, p.museConfigDir]) {
      try {
        if ((fs.statSync(d).mode & 0o077) !== 0) fs.chmodSync(d, 0o700);
      } catch {}
    }
  }
  const readmePath = path.join(p.workspace, 'README.md');
  try {
    const entries = fs.readdirSync(p.workspace);
    if (entries.length === 0 && !fs.existsSync(readmePath)) {
      fs.writeFileSync(
        readmePath,
        [
          '# Your Chattering Workspace',
          '',
          'This is your private cloud workspace on Chattering.',
          '',
          '- Connect your own OpenAI / Codex, Anthropic / Claude, Antigravity (Google), or Meta Muse subscription in **Settings → AI accounts**.',
          '- Pair your phone via QR code, connect your laptop via **Settings → compute nodes**, or export everything anytime with zero lock-in.',
          '',
        ].join('\n'),
        { mode: 0o600 }
      );
    }
  } catch {}
  return p;
}

// Build strictly isolated environment variables for a hosted user's agent runs
// and native OAuth subscription sign-in flows across all 5 harnesses
// (pi, claude, codex, agy, muse).
function hostedUserEnv(userId, { dataDir, baseEnv = process.env, harnessBinDir = null, extraEnv = null } = {}) {
  const p = ensureHostedUserDirs(dataDir, userId);
  const env = { ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : {}) };
  for (const k of SCRUBBED_HUB_ENV_KEYS) {
    delete env[k];
  }

  Object.assign(env, {
    HOME: p.home,
    XDG_CONFIG_HOME: p.xdgConfig,
    XDG_DATA_HOME: p.xdgData,
    XDG_STATE_HOME: p.xdgState,
    XDG_CACHE_HOME: p.xdgCache,
    PI_CODING_AGENT_DIR: p.piAgentDir,
    PI_AGENT_DIR: p.piAgentDir,
    CLAUDE_CONFIG_DIR: p.claudeConfigDir,
    CHATTERING_CLAUDE_ACCOUNTS_DIR: p.claudeAccountsDir,
    CODEX_HOME: p.codexHome,
    CHATTERING_V2_DATA_DIR: p.v2DataDir,
    CHATTERING_DATA_DIR: p.userDataDir,
    CHATTERING_HOSTED_USER_ID: p.userId,
    CHATTERING_HOSTED_WORKSPACE: p.workspace,
  });

  if (harnessBinDir && typeof harnessBinDir === 'string' && path.isAbsolute(harnessBinDir)) {
    env.CHATTERING_HARNESS_BIN_DIR = harnessBinDir;
    const existingEntries = platform.pathEntries(env).filter(e => e !== harnessBinDir);
    const updated = platform.withPath(env, [harnessBinDir, ...existingEntries]);
    Object.assign(env, updated);
  }

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return env;
}

// hub-own: checks canonical path containment inside hub DATA_DIR/hosted-users/<userId>/workspace
function isInsideHostedWorkspace(dataDir, userId, targetPath) {
  if (!targetPath || typeof targetPath !== 'string' || !path.isAbsolute(targetPath)) return false;
  let p;
  try { p = hostedUserPaths(dataDir, userId); } catch { return false; }

  let wsReal = path.resolve(p.workspace);
  try { wsReal = fs.realpathSync(p.workspace); } catch {}

  const resolvedTarget = path.resolve(targetPath);
  // First verify lexical containment before touching disk.
  const lexBase = path.resolve(p.workspace);
  if (resolvedTarget !== lexBase && !resolvedTarget.startsWith(lexBase + path.sep)) {
    return false;
  }

  // Walk up to the nearest existing ancestor to reject symlink escapes.
  let probe = resolvedTarget;
  const tail = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  let realAnchor;
  try { realAnchor = fs.realpathSync(probe); } catch { return false; }
  const finalReal = tail.length ? path.join(realAnchor, ...tail) : realAnchor;
  return finalReal === wsReal || finalReal.startsWith(wsReal + path.sep);
}

// hub-own: enumerates user's own cloud workspace files under hub DATA_DIR/hosted-users/<userId>/workspace for export
function collectHostedWorkspaceFiles(dataDir, userId, {
  maxFiles = 500,
  maxFileBytes = 512 * 1024,
  maxTotalBytes = 10 * 1024 * 1024,
} = {}) {
  const p = ensureHostedUserDirs(dataDir, userId);
  const files = [];
  let totalBytes = 0;
  let truncated = false;
  const skipDirs = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache']);

  // hub-own: walks hub-owned DATA_DIR/hosted-users/<userId>/workspace without following symlinks
  function walk(dir, relPrefix) {
    if (truncated) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (truncated) return;
      // Never follow symlinks when exporting workspace contents.
      if (e.isSymbolicLink()) continue;
      const abs = path.join(dir, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (skipDirs.has(e.name)) continue;
        walk(abs, rel);
      } else if (e.isFile()) {
        if (files.length >= maxFiles) { truncated = true; return; }
        let st;
        try { st = fs.statSync(abs); } catch { continue; }
        if (st.size > maxFileBytes) {
          files.push({
            path: rel,
            size: st.size,
            mtime: new Date(st.mtimeMs).toISOString(),
            omitted: true,
            reason: `exceeds per-file export limit (${maxFileBytes} bytes)`,
          });
          continue;
        }
        if (totalBytes + st.size > maxTotalBytes) {
          truncated = true;
          return;
        }
        let buf;
        try { buf = fs.readFileSync(abs); } catch { continue; }
        totalBytes += buf.length;
        const isBinary = buf.includes(0);
        files.push({
          path: rel,
          size: buf.length,
          mtime: new Date(st.mtimeMs).toISOString(),
          encoding: isBinary ? 'base64' : 'utf8',
          content: isBinary ? buf.toString('base64') : buf.toString('utf8'),
        });
      }
    }
  }

  walk(p.workspace, '');
  return {
    workspacePath: p.workspace,
    fileCount: files.length,
    totalBytes,
    truncated,
    files,
  };
}

module.exports = {
  USER_ID_RE,
  SCRUBBED_HUB_ENV_KEYS,
  assertValidHostedUserId,
  hostedUsersBaseDir,
  hostedUserPaths,
  ensureHostedUserDirs,
  hostedUserEnv,
  isInsideHostedWorkspace,
  collectHostedWorkspaceFiles,
};
