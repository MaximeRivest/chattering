'use strict';
// hosted-ai-accounts.js — Per-user isolated BYO AI subscriptions & workspace
// export for Hosted app.rockfrog.ai Mode (CHATTERING_HOSTED_APP=1, design/134).
//
// Every read, write, deletion, and native OAuth/device-code login process runs
// strictly inside DATA_DIR/hosted-users/<userId>/ using `hostedUserEnv(userId)`.
// Never touches the Hub owner's credentials or another hosted user's files,
// and never returns plaintext secrets over HTTP.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const platform = require('./platform.js');
const {
  assertValidHostedUserId,
  hostedUserPaths,
  ensureHostedUserDirs,
  hostedUserEnv,
  collectHostedWorkspaceFiles,
} = require('./hosted-user-env.js');

const API_KEY_PROVIDERS = Object.freeze(['openai', 'anthropic', 'google', 'openrouter']);
const DELETE_PROVIDERS = Object.freeze(['openai', 'codex', 'anthropic', 'claude', 'google', 'agy', 'openrouter', 'muse']);
const OAUTH_PROVIDER_MAP = Object.freeze({
  openai: 'openai',
  codex: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  agy: 'agy',
  antigravity: 'agy',
  muse: 'muse',
});

const DEFAULT_MODEL_FOR_PROVIDER = Object.freeze({
  openai: { provider: 'openai', model: 'gpt-5.4' },
  anthropic: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
  google: { provider: 'google', model: 'gemini-2.5-pro' },
  openrouter: { provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5' },
});

const CLAUDE_ACCOUNT_KEY_RE = /^(oauthAccount|userID|anonymousId|hasAvailableSubscription|subscription.*|.*[Cc]ache.*|cached.*|passes.*|overage.*|claudeCodeFirstTokenDate|s1m.*|claudeAiMcpEverConnected|groveConfig.*|primaryApiKey|customApiKeyResponses)$/;
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;
const OAUTH_MAX_MS = 15 * 60 * 1000;
const OAUTH_KEEP_DONE_MS = 10 * 60 * 1000;
const WORKER_SCRIPT = path.join(__dirname, 'ai-accounts-worker.js');

function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.length <= 8) return '••••';
  const prefix = s.slice(0, Math.min(3, s.indexOf('-') > 0 ? s.indexOf('-') + 1 : 3));
  return `${prefix}…${s.slice(-4)}`;
}

function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '').replace(/\r/g, '');
}

function extractUrlFromText(text) {
  const clean = stripAnsi(text);
  const m = /https?:\/\/[^\s"'<>)\]]+/.exec(clean);
  return m ? m[0].replace(/[.,;:]+$/, '') : null;
}

function extractDeviceCodeFromText(text) {
  const clean = stripAnsi(text);
  const explicit = /(?:enter(?:\s+the)?\s+(?:one-time\s+)?code|device\s+code|user\s+code|code)\s*[:：]?\s*([A-Z0-9]{4,5}-[A-Z0-9]{4,5})/i.exec(clean);
  if (explicit) return explicit[1].toUpperCase();
  const standalone = /\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/.exec(clean);
  if (standalone && /[A-Z]/.test(standalone[1]) && /[0-9]/.test(standalone[1])) {
    return standalone[1];
  }
  return null;
}

function decodeJwtEmail(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return claims && typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

// hub-own: reads JSON credential/status file strictly inside hub DATA_DIR/hosted-users/<userId>/
function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

// hub-own: writes 0600 JSON credential file atomically inside hub DATA_DIR/hosted-users/<userId>/
function writeJsonAtomicPrivate(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = filePath + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  platform.renameSyncRetry(tmp, filePath);
}

// hub-own: removes a credential file strictly inside hub DATA_DIR/hosted-users/<userId>/
function removeFileSafe(filePath) {
  try { fs.rmSync(filePath, { force: true }); } catch {}
}

// hub-own: checks whether a CLI executable exists on host/managed PATH for hosted OAuth flows
function findHarnessBin(name, env, extraCandidates = []) {
  if (!name) return null;
  const envKey = name === 'claude' ? 'CHATTERING_CLAUDE'
    : name === 'codex' ? 'CHATTERING_CODEX'
    : name === 'agy' ? 'CHATTERING_AGY'
    : name === 'muse' ? 'CHATTERING_MUSE'
    : null;
  if (envKey) {
    const override = (env && env[envKey]) || process.env[envKey];
    if (override && fs.existsSync(override)) return override;
  }
  const onPath = platform.findOnPath(name, env || process.env);
  if (onPath) return onPath;
  for (const cand of extraCandidates) {
    if (cand && platform.isExecutable(cand)) return cand;
  }
  return null;
}

// hub-own: wraps an interactive CLI login in `script` PTY when available on Unix
function wrapWithScriptIfAvailable(file, args, env) {
  if (process.platform === 'win32') return { file, args };
  const scriptBin = platform.findOnPath('script', env || process.env);
  if (!scriptBin) return { file, args };
  if (process.platform === 'darwin' || /bsd/i.test(process.platform)) {
    return { file: scriptBin, args: ['-q', '/dev/null', file, ...args] };
  }
  const quote = a => "'" + String(a).replace(/'/g, "'\\''") + "'";
  return { file: scriptBin, args: ['-qfec', [file, ...args].map(quote).join(' '), '/dev/null'] };
}

// hub-own: inspects a hosted user's isolated auth files inside hub DATA_DIR/hosted-users/<userId>/
function inspectUserCredentials(dataDir, userId, { env = process.env, harnessBinDir = null } = {}) {
  const p = ensureHostedUserDirs(dataDir, userId);
  const piAuth = readJsonSafe(p.piAuthPath, {}) || {};

  const hasApiKey = prov => {
    const rec = piAuth[prov];
    return !!(rec && typeof rec === 'object' && typeof rec.key === 'string' && rec.key.trim().length > 0);
  };
  const apiKeyHint = prov => (hasApiKey(prov) ? maskSecret(piAuth[prov].key) : null);
  const hasPiOAuth = prov => {
    const rec = piAuth[prov];
    return !!(rec && typeof rec === 'object' && rec.type === 'oauth' && (rec.access || rec.refresh || rec.access_token || rec.refresh_token));
  };

  // OpenAI / Codex
  const codexAuth = readJsonSafe(p.codexAuthPath, null);
  const codexSignedIn = !!(
    hasPiOAuth('openai-codex')
    || (codexAuth && typeof codexAuth === 'object' && (
      codexAuth.OPENAI_API_KEY
      || (codexAuth.tokens && (codexAuth.tokens.access_token || codexAuth.tokens.refresh_token || codexAuth.tokens.id_token))
      || codexAuth.access_token
    ))
  );
  const openaiKey = hasApiKey('openai');
  const openaiMethod = codexSignedIn && openaiKey ? 'both' : codexSignedIn ? 'oauth' : openaiKey ? 'api_key' : null;
  const openaiHint = codexSignedIn
    ? (decodeJwtEmail(codexAuth && codexAuth.tokens && codexAuth.tokens.id_token) || (openaiKey ? `ChatGPT subscription · ${apiKeyHint('openai')}` : 'ChatGPT / Codex subscription'))
    : apiKeyHint('openai');

  // Anthropic / Claude
  const claudeCreds = readJsonSafe(p.claudeCredentialsPath, null);
  const claudeState = readJsonSafe(p.claudeStatePath, null);
  const claudeSignedIn = !!(
    hasPiOAuth('anthropic')
    || hasPiOAuth('claude-code')
    || (claudeCreds && typeof claudeCreds === 'object' && (
      (claudeCreds.claudeAiOauth && (claudeCreds.claudeAiOauth.accessToken || claudeCreds.claudeAiOauth.refreshToken))
      || claudeCreds.accessToken
      || claudeCreds.access_token
    ))
    || (claudeState && typeof claudeState === 'object' && (claudeState.oauthAccount || claudeState.primaryApiKey))
  );
  const anthropicKey = hasApiKey('anthropic');
  const anthropicMethod = claudeSignedIn && anthropicKey ? 'both' : claudeSignedIn ? 'oauth' : anthropicKey ? 'api_key' : null;
  const claudeEmail = claudeState && claudeState.oauthAccount && typeof claudeState.oauthAccount.emailAddress === 'string'
    ? claudeState.oauthAccount.emailAddress
    : null;
  const anthropicHint = claudeSignedIn
    ? (claudeEmail || (anthropicKey ? `Claude subscription · ${apiKeyHint('anthropic')}` : 'Claude subscription'))
    : apiKeyHint('anthropic');

  // Antigravity (Google) + Google Gemini API key
  const agyToken = readJsonSafe(p.agyTokenPath, null);
  const agySignedIn = !!(agyToken && agyToken.token && (agyToken.token.refresh_token || agyToken.token.access_token));
  const googleKey = hasApiKey('google');
  const agyMethod = agySignedIn && googleKey ? 'both' : agySignedIn ? 'oauth' : googleKey ? 'api_key' : null;
  const agyEmail = agySignedIn ? decodeJwtEmail(agyToken.id_token) : null;
  const agyHint = agySignedIn
    ? (agyEmail || (googleKey ? `Antigravity plan · ${apiKeyHint('google')}` : 'Antigravity Google plan'))
    : apiKeyHint('google');

  // Meta Muse
  const museAuth = readJsonSafe(p.museAuthPath, null);
  const metaEntry = museAuth && museAuth.providers && museAuth.providers.meta;
  const museSignedIn = !!(metaEntry && (metaEntry.access_token || metaEntry.api_key));
  const museEmail = metaEntry && typeof metaEntry.user_email === 'string' ? metaEntry.user_email : null;
  const museHint = museSignedIn ? (museEmail || 'Meta Muse subscription') : null;

  const openrouterKey = hasApiKey('openrouter');

  const binExtras = name => [
    ...(harnessBinDir ? [path.join(harnessBinDir, name)] : []),
    '/run/current-system/sw/bin/' + name,
    '/usr/local/bin/' + name,
  ];
  const probeEnv = env || process.env;

  const providers = [
    {
      id: 'openai',
      name: 'OpenAI / Codex',
      maker: 'OpenAI',
      harness: 'codex',
      description: 'Sign in with your ChatGPT Plus / Pro subscription or paste an OpenAI API key.',
      configured: !!(codexSignedIn || openaiKey),
      method: openaiMethod,
      hint: openaiHint,
      oauthSupported: true,
      apiKeySupported: true,
      apiKeyProvider: 'openai',
      cliInstalled: !!findHarnessBin('codex', probeEnv, binExtras('codex')),
    },
    {
      id: 'anthropic',
      name: 'Anthropic / Claude',
      maker: 'Anthropic',
      harness: 'claude',
      description: 'Sign in with your Claude Pro / Max subscription or paste an Anthropic API key.',
      configured: !!(claudeSignedIn || anthropicKey),
      method: anthropicMethod,
      hint: anthropicHint,
      oauthSupported: true,
      apiKeySupported: true,
      apiKeyProvider: 'anthropic',
      cliInstalled: !!findHarnessBin('claude', probeEnv, binExtras('claude')),
    },
    {
      id: 'agy',
      name: 'Antigravity (Google)',
      maker: 'Google',
      harness: 'agy',
      description: 'Sign in with your Google Antigravity plan or paste a Google Gemini API key.',
      configured: !!(agySignedIn || googleKey),
      method: agyMethod,
      hint: agyHint,
      oauthSupported: true,
      apiKeySupported: true,
      apiKeyProvider: 'google',
      cliInstalled: !!findHarnessBin('agy', probeEnv, binExtras('agy')),
    },
    {
      id: 'muse',
      name: 'Meta Muse',
      maker: 'Meta',
      harness: 'muse',
      description: 'Sign in with your Meta Muse subscription.',
      configured: museSignedIn,
      method: museSignedIn ? 'oauth' : null,
      hint: museHint,
      oauthSupported: true,
      apiKeySupported: false,
      apiKeyProvider: null,
      cliInstalled: !!findHarnessBin('muse', probeEnv, binExtras('muse')),
    },
  ];

  const apiKeys = {
    openai: { configured: openaiKey, hint: apiKeyHint('openai') },
    anthropic: { configured: anthropicKey, hint: apiKeyHint('anthropic') },
    google: { configured: googleKey, hint: apiKeyHint('google') },
    openrouter: { configured: openrouterKey, hint: apiKeyHint('openrouter') },
  };

  return {
    hostedApp: true,
    userId: p.userId,
    workspace: p.workspace,
    ready: providers.some(x => x.configured) || openrouterKey,
    connectedCount: providers.filter(x => x.configured).length + (openrouterKey ? 1 : 0),
    providers,
    apiKeys,
  };
}

function createHostedAiAccounts({
  dataDir,
  baseEnv = process.env,
  nodePath = process.execPath,
  getHarnessBinDir = () => null,
  onUserCredsChanged = () => {},
  log = () => {},
} = {}) {
  const flows = new Map(); // flowId -> flow record strictly bound to userId

  function pruneFlows() {
    const nowMs = Date.now();
    for (const [id, f] of flows) {
      if (f.finishedAt && nowMs - f.finishedAt > OAUTH_KEEP_DONE_MS) {
        flows.delete(id);
      }
    }
  }

  function publicFlow(f) {
    if (!f) return null;
    return {
      id: f.id,
      provider: f.provider,
      status: f.status,
      url: f.url || null,
      userCode: f.userCode || null,
      instructions: f.instructions || '',
      takesCode: !!f.takesCode,
      lines: f.lines.slice(-12),
      error: f.error || null,
      startedAt: f.startedAt,
      finishedAt: f.finishedAt || null,
    };
  }

  function userEnvFor(userId) {
    return hostedUserEnv(userId, {
      dataDir,
      baseEnv,
      harnessBinDir: typeof getHarnessBinDir === 'function' ? getHarnessBinDir() : null,
    });
  }

  function getUserStatus(userId) {
    const uid = assertValidHostedUserId(userId);
    pruneFlows();
    const status = inspectUserCredentials(dataDir, uid, {
      env: baseEnv,
      harnessBinDir: typeof getHarnessBinDir === 'function' ? getHarnessBinDir() : null,
    });
    const activeOAuth = [];
    for (const f of flows.values()) {
      if (f.userId === uid && ['starting', 'awaiting_browser', 'awaiting_code'].includes(f.status)) {
        activeOAuth.push(publicFlow(f));
      }
    }
    return { ...status, activeOAuth };
  }

  function saveUserApiKey(userId, rawProvider, rawApiKey) {
    const uid = assertValidHostedUserId(userId);
    const provider = String(rawProvider || '').trim().toLowerCase();
    if (!API_KEY_PROVIDERS.includes(provider)) {
      throw Object.assign(
        new Error(`Unsupported API key provider "${provider}". Choose one of: ${API_KEY_PROVIDERS.join(', ')}.`),
        { status: 400 }
      );
    }
    const apiKey = String(rawApiKey == null ? '' : rawApiKey).trim();
    if (!apiKey || apiKey.length < 4 || apiKey.length > 4096 || /[\s\x00-\x1f\x7f]/.test(apiKey)) {
      throw Object.assign(new Error('Enter a valid API key (no spaces or line breaks).'), { status: 400 });
    }

    const p = ensureHostedUserDirs(dataDir, uid);
    const current = readJsonSafe(p.piAuthPath, {}) || {};
    const next = (current && typeof current === 'object' && !Array.isArray(current)) ? { ...current } : {};
    next[provider] = { type: 'api_key', key: apiKey };
    writeJsonAtomicPrivate(p.piAuthPath, next);

    // Give Pi a clean default model on first key save if none is chosen yet.
    const piSettings = readJsonSafe(p.piSettingsPath, {}) || {};
    if (!piSettings.defaultProvider && DEFAULT_MODEL_FOR_PROVIDER[provider]) {
      writeJsonAtomicPrivate(p.piSettingsPath, {
        ...piSettings,
        defaultProvider: DEFAULT_MODEL_FOR_PROVIDER[provider].provider,
        defaultModel: DEFAULT_MODEL_FOR_PROVIDER[provider].model,
      });
    }

    try { onUserCredsChanged(uid, { provider, action: 'api_key' }); } catch {}
    return {
      ok: true,
      provider,
      configured: true,
      hint: maskSecret(apiKey),
      status: getUserStatus(uid),
    };
  }

  function stopFlowInternal(flow, status = 'cancelled', error = null) {
    if (!flow || flow.finishedAt) return false;
    flow.status = status;
    if (error) flow.error = error;
    flow.finishedAt = Date.now();
    clearTimeout(flow.timer);
    if (flow.kind === 'pi-worker' && flow.child && flow.child.stdin && flow.child.stdin.writable) {
      try { flow.child.stdin.write(JSON.stringify({ t: 'cancel' }) + '\n'); } catch {}
    }
    if (flow.child) {
      const ch = flow.child;
      setTimeout(() => {
        try {
          if (ch.pid && process.platform !== 'win32') process.kill(-ch.pid, 'SIGTERM');
          else ch.kill('SIGTERM');
        } catch {}
      }, 150).unref?.();
      setTimeout(() => {
        try {
          if (ch.pid && process.platform !== 'win32') process.kill(-ch.pid, 'SIGKILL');
          else ch.kill('SIGKILL');
        } catch {}
      }, 2500).unref?.();
    }
    for (const w of flow.waiters.splice(0)) w();
    return true;
  }

  function cancelUserOAuth(userId, flowId) {
    const uid = assertValidHostedUserId(userId);
    const flow = flows.get(String(flowId || ''));
    if (!flow || flow.userId !== uid) {
      throw Object.assign(new Error('Sign-in session not found.'), { status: 404 });
    }
    stopFlowInternal(flow, 'cancelled', 'Sign-in cancelled.');
    return { ok: true, flow: publicFlow(flow) };
  }

  function getUserOAuthStatus(userId, flowId = '') {
    const uid = assertValidHostedUserId(userId);
    pruneFlows();
    if (flowId) {
      const flow = flows.get(String(flowId));
      if (!flow || flow.userId !== uid) {
        throw Object.assign(new Error('Sign-in session not found.'), { status: 404 });
      }
      return { flow: publicFlow(flow), status: getUserStatus(uid) };
    }
    const list = [];
    for (const f of flows.values()) {
      if (f.userId === uid) list.push(publicFlow(f));
    }
    return { flows: list, status: getUserStatus(uid) };
  }

  function submitUserOAuthCode(userId, flowId, rawCode) {
    const uid = assertValidHostedUserId(userId);
    const flow = flows.get(String(flowId || ''));
    if (!flow || flow.userId !== uid) {
      throw Object.assign(new Error('Sign-in session not found.'), { status: 404 });
    }
    if (flow.finishedAt || !flow.child) {
      throw Object.assign(new Error('That sign-in session has already ended. Start again.'), { status: 409 });
    }
    const code = String(rawCode == null ? '' : rawCode).trim();
    if (!code || code.length > 16384 || /[\x00\r\n]/.test(code)) {
      throw Object.assign(new Error('Paste the single-line code shown in your browser.'), { status: 400 });
    }

    if (flow.kind === 'pi-worker') {
      if (!flow.pendingPromptId) {
        throw Object.assign(new Error('This sign-in is not waiting for a code yet.'), { status: 409 });
      }
      const pid = flow.pendingPromptId;
      flow.pendingPromptId = null;
      flow.takesCode = false;
      flow.instructions = 'Verifying code…';
      flow.child.stdin.write(JSON.stringify({ t: 'answer', id: pid, value: code }) + '\n');
    } else {
      flow.child.stdin.write(code + '\n');
      flow.instructions = 'Verifying code…';
    }
    return { ok: true, flow: publicFlow(flow) };
  }

  // hub-own: spawns a per-user Pi OAuth worker strictly inside hostedUserEnv(userId)
  function spawnPiOAuthFlow(uid, provider, piProviderId, env, p) {
    const child = spawn(nodePath, [WORKER_SCRIPT, p.piAuthPath, p.piModelsPath, 'login', piProviderId, 'oauth'], {
      cwd: p.home,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    const flow = {
      id: 'hoauth_' + crypto.randomBytes(10).toString('hex'),
      userId: uid,
      provider,
      kind: 'pi-worker',
      child,
      status: 'starting',
      url: null,
      userCode: null,
      instructions: 'Starting subscription sign-in…',
      takesCode: false,
      pendingPromptId: null,
      lines: [],
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      waiters: [],
    };
    const wake = () => { for (const w of flow.waiters.splice(0)) w(); };

    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.t === 'event' && msg.event) {
          const ev = msg.event;
          if (ev.type === 'auth_url' && ev.url) {
            flow.url = ev.url;
            flow.instructions = ev.instructions || 'Open the link in your browser to sign in.';
            flow.status = flow.takesCode ? 'awaiting_code' : 'awaiting_browser';
            wake();
          } else if (ev.type === 'device_code') {
            flow.url = ev.verificationUri || flow.url;
            flow.userCode = ev.userCode || flow.userCode;
            flow.instructions = 'Open the link and enter the device code shown below.';
            flow.status = 'awaiting_browser';
            wake();
          } else if (ev.message) {
            flow.lines.push(String(ev.message).slice(0, 400));
            flow.lines = flow.lines.slice(-40);
          }
        } else if (msg.t === 'prompt' && msg.prompt) {
          const pr = msg.prompt;
          if (pr.type === 'select' && Array.isArray(pr.options) && pr.options.length) {
            // Remote cloud server: automatically select headless / device-code / copy-code method.
            const codeOpt = pr.options.find(o => /device|copy.?code|headless|another device|code/i.test(`${o.id} ${o.label || ''}`))
              || pr.options[pr.options.length - 1];
            try {
              child.stdin.write(JSON.stringify({ t: 'answer', id: msg.id, value: codeOpt.id }) + '\n');
            } catch {}
          } else {
            flow.pendingPromptId = msg.id;
            flow.takesCode = true;
            flow.status = 'awaiting_code';
            if (pr.message) flow.instructions = String(pr.message).slice(0, 400);
            wake();
          }
        } else if (msg.t === 'withdraw' && flow.pendingPromptId === msg.id) {
          flow.pendingPromptId = null;
          flow.takesCode = false;
        } else if (msg.t === 'result') {
          flow.status = 'done';
          flow.takesCode = false;
          flow.instructions = 'Connected!';
          flow.finishedAt = Date.now();
          clearTimeout(flow.timer);
          try { onUserCredsChanged(uid, { provider, action: 'oauth' }); } catch {}
          wake();
        } else if (msg.t === 'error') {
          if (!flow.finishedAt) {
            flow.status = 'error';
            flow.error = String(msg.message || 'Sign-in failed.');
            flow.finishedAt = Date.now();
            clearTimeout(flow.timer);
            wake();
          }
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      const clean = stripAnsi(chunk).trim();
      if (clean) {
        flow.lines.push(...clean.split('\n').map(l => l.slice(0, 400)));
        flow.lines = flow.lines.slice(-40);
      }
    });
    child.stdin.on('error', () => {});
    child.on('error', err => {
      if (!flow.finishedAt) {
        flow.status = 'error';
        flow.error = err.message || 'Could not start sign-in helper.';
        flow.finishedAt = Date.now();
        clearTimeout(flow.timer);
        wake();
      }
    });
    child.on('close', code => {
      if (!flow.finishedAt) {
        flow.status = code === 0 ? 'done' : 'error';
        if (code !== 0 && !flow.error) {
          flow.error = flow.lines.slice(-1)[0] || `Sign-in exited (code ${code}).`;
        }
        flow.finishedAt = Date.now();
        clearTimeout(flow.timer);
        if (code === 0) {
          try { onUserCredsChanged(uid, { provider, action: 'oauth' }); } catch {}
        }
        wake();
      }
    });
    flow.timer = setTimeout(() => stopFlowInternal(flow, 'error', 'Sign-in timed out after 15 minutes.'), OAUTH_MAX_MS);
    flow.timer.unref?.();
    return flow;
  }

  // hub-own: spawns a native CLI subscription login (codex/claude/agy/muse) strictly inside hostedUserEnv(userId)
  function spawnCliOAuthFlow(uid, provider, { bin, args, takesCode, useScript = false, instructions = '' }, env, p) {
    const launch = useScript ? wrapWithScriptIfAvailable(bin, args, env) : { file: bin, args };
    const child = spawn(launch.file, launch.args, {
      cwd: p.home,
      env: { ...env, BROWSER: 'true', NO_COLOR: '1', TERM: 'dumb' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    });

    const flow = {
      id: 'hoauth_' + crypto.randomBytes(10).toString('hex'),
      userId: uid,
      provider,
      kind: 'cli',
      child,
      status: 'starting',
      url: null,
      userCode: null,
      instructions: instructions || 'Starting subscription sign-in…',
      takesCode: !!takesCode,
      pendingPromptId: null,
      lines: [],
      error: null,
      startedAt: Date.now(),
      finishedAt: null,
      waiters: [],
    };
    const wake = () => { for (const w of flow.waiters.splice(0)) w(); };

    let rawAll = '';
    const ingest = chunk => {
      const clean = stripAnsi(chunk);
      rawAll = (rawAll + clean).slice(-16000);
      for (const ln of clean.split('\n')) {
        const t = ln.trim();
        if (t) flow.lines.push(t.slice(0, 400));
      }
      flow.lines = flow.lines.slice(-40);

      const url = extractUrlFromText(rawAll);
      if (url && !flow.url) {
        flow.url = url;
        flow.status = flow.takesCode ? 'awaiting_code' : 'awaiting_browser';
        wake();
      }
      const dc = extractDeviceCodeFromText(rawAll);
      if (dc && !flow.userCode) {
        flow.userCode = dc;
        if (flow.status === 'starting') flow.status = 'awaiting_browser';
        wake();
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', ingest);
    child.stderr.on('data', ingest);
    child.stdin.on('error', () => {});
    child.on('error', err => {
      if (!flow.finishedAt) {
        flow.status = 'error';
        flow.error = err.message || 'Could not launch sign-in process.';
        flow.finishedAt = Date.now();
        clearTimeout(flow.timer);
        wake();
      }
    });
    child.on('close', code => {
      if (!flow.finishedAt) {
        flow.finishedAt = Date.now();
        clearTimeout(flow.timer);
        if (code === 0) {
          flow.status = 'done';
          flow.takesCode = false;
          flow.instructions = 'Connected!';
          try { onUserCredsChanged(uid, { provider, action: 'oauth' }); } catch {}
        } else {
          flow.status = 'error';
          flow.error = flow.lines.slice(-1)[0] || `Sign-in exited (code ${code}).`;
        }
        wake();
      }
    });
    flow.timer = setTimeout(() => stopFlowInternal(flow, 'error', 'Sign-in timed out after 15 minutes.'), OAUTH_MAX_MS);
    flow.timer.unref?.();
    return flow;
  }

  async function startUserOAuth(userId, rawProvider) {
    const uid = assertValidHostedUserId(userId);
    const provider = OAUTH_PROVIDER_MAP[String(rawProvider || '').trim().toLowerCase()];
    if (!provider) {
      throw Object.assign(
        new Error('Choose a supported subscription provider: openai, anthropic, agy, or muse.'),
        { status: 400 }
      );
    }

    // Cancel any existing running flow for this user + provider.
    for (const f of flows.values()) {
      if (f.userId === uid && f.provider === provider && !f.finishedAt) {
        stopFlowInternal(f, 'cancelled', 'Replaced by a new sign-in attempt.');
      }
    }

    const p = ensureHostedUserDirs(dataDir, uid);
    const env = userEnvFor(uid);
    const hBinDir = typeof getHarnessBinDir === 'function' ? getHarnessBinDir() : null;
    const extras = name => [
      ...(hBinDir ? [path.join(hBinDir, name)] : []),
      '/run/current-system/sw/bin/' + name,
      '/usr/local/bin/' + name,
    ];

    let flow;
    if (provider === 'openai') {
      const codexBin = findHarnessBin('codex', env, extras('codex'));
      if (codexBin) {
        flow = spawnCliOAuthFlow(
          uid,
          provider,
          {
            bin: codexBin,
            args: ['login', '--device-auth'],
            takesCode: false,
            useScript: false,
            instructions: 'Open the OpenAI link in your browser and enter the device code shown below.',
          },
          env,
          p
        );
      } else {
        flow = spawnPiOAuthFlow(uid, provider, 'openai-codex', env, p);
      }
    } else if (provider === 'anthropic') {
      const claudeBin = findHarnessBin('claude', env, extras('claude'));
      if (claudeBin) {
        flow = spawnCliOAuthFlow(
          uid,
          provider,
          {
            bin: claudeBin,
            args: ['auth', 'login', '--claudeai'],
            takesCode: true,
            useScript: true,
            instructions: 'Open the Claude sign-in link in your browser, then paste the verification code below.',
          },
          env,
          p
        );
      } else {
        flow = spawnPiOAuthFlow(uid, provider, 'anthropic', env, p);
      }
    } else if (provider === 'agy') {
      const agyBin = findHarnessBin('agy', env, extras('agy'));
      if (!agyBin) {
        throw Object.assign(
          new Error('Antigravity CLI (agy) is not installed on this server yet. Paste a Google Gemini API key to connect right away.'),
          { status: 409 }
        );
      }
      flow = spawnCliOAuthFlow(
        uid,
        provider,
        {
          bin: agyBin,
          args: ['-p=Reply with exactly: signed in'],
          takesCode: true,
          useScript: true,
          instructions: 'Open the Google Antigravity sign-in link, authorize access, and paste the code below within 60 seconds.',
        },
        env,
        p
      );
    } else if (provider === 'muse') {
      const museBin = findHarnessBin('muse', env, extras('muse'));
      if (!museBin) {
        throw Object.assign(
          new Error('Meta Muse CLI (muse) is not installed on this server yet.'),
          { status: 409 }
        );
      }
      flow = spawnCliOAuthFlow(
        uid,
        provider,
        {
          bin: museBin,
          args: ['login'],
          takesCode: false,
          useScript: true,
          instructions: 'Open the Meta Muse link in your browser and approve the device code.',
        },
        env,
        p
      );
    }

    flows.set(flow.id, flow);

    // Wait briefly (up to 1.5s) so fast CLIs/workers surface the URL or device code immediately.
    await new Promise(resolve => {
      if (flow.url || flow.userCode || flow.finishedAt) return resolve();
      const timer = setTimeout(resolve, 1500);
      timer.unref?.();
      flow.waiters.push(() => { clearTimeout(timer); resolve(); });
    });

    log(`[hosted-ai] started ${provider} oauth flow ${flow.id} for ${uid}`);
    return { flow: publicFlow(flow), status: getUserStatus(uid) };
  }

  function deleteUserCredential(userId, rawProvider) {
    const uid = assertValidHostedUserId(userId);
    const provider = String(rawProvider || '').trim().toLowerCase();
    if (!DELETE_PROVIDERS.includes(provider)) {
      throw Object.assign(
        new Error(`Unknown provider "${provider}".`),
        { status: 400 }
      );
    }

    const p = ensureHostedUserDirs(dataDir, uid);
    const mapped = OAUTH_PROVIDER_MAP[provider] || provider;
    for (const f of flows.values()) {
      if (f.userId === uid && f.provider === mapped && !f.finishedAt) {
        stopFlowInternal(f, 'cancelled', 'Disconnected.');
      }
    }

    const auth = readJsonSafe(p.piAuthPath, null);
    let authModified = false;
    const dropPiKeys = keys => {
      if (!auth || typeof auth !== 'object') return;
      for (const k of keys) {
        if (Object.prototype.hasOwnProperty.call(auth, k)) {
          delete auth[k];
          authModified = true;
        }
      }
    };

    if (provider === 'openai' || provider === 'codex') {
      dropPiKeys(['openai', 'openai-codex']);
      removeFileSafe(p.codexAuthPath);
    } else if (provider === 'anthropic' || provider === 'claude') {
      dropPiKeys(['anthropic', 'claude-code']);
      removeFileSafe(p.claudeCredentialsPath);
      const claudeState = readJsonSafe(p.claudeStatePath, null);
      if (claudeState && typeof claudeState === 'object') {
        const cleaned = {};
        let stripped = false;
        for (const [k, v] of Object.entries(claudeState)) {
          if (CLAUDE_ACCOUNT_KEY_RE.test(k)) stripped = true;
          else cleaned[k] = v;
        }
        if (stripped) writeJsonAtomicPrivate(p.claudeStatePath, cleaned);
      }
    } else if (provider === 'google') {
      dropPiKeys(['google', 'google-vertex']);
    } else if (provider === 'agy') {
      removeFileSafe(p.agyTokenPath);
      dropPiKeys(['google', 'google-vertex']);
    } else if (provider === 'openrouter') {
      dropPiKeys(['openrouter']);
    } else if (provider === 'muse') {
      removeFileSafe(p.museAuthPath);
    }

    if (authModified) {
      writeJsonAtomicPrivate(p.piAuthPath, auth);
    }

    try { onUserCredsChanged(uid, { provider, action: 'delete' }); } catch {}
    return { ok: true, provider, status: getUserStatus(uid) };
  }

  function buildUserExport(userId, { user = null, conversations = [] } = {}) {
    const uid = assertValidHostedUserId(userId);
    const workspace = collectHostedWorkspaceFiles(dataDir, uid);
    const ownConvs = (Array.isArray(conversations) ? conversations : [])
      .filter(c => c && c.conversation && String(c.conversation.ownerId || '') === uid);

    return {
      format: 'chattering-hosted-export/v1',
      exportedAt: new Date().toISOString(),
      zeroLockIn: true,
      credentialsIncluded: false,
      user: {
        id: uid,
        name: (user && user.name) || 'User',
        email: (user && user.sso && user.sso.email) || null,
      },
      workspace,
      conversations: ownConvs,
      selfHostGuide: {
        summary: 'Move your Chattering workspace to your own laptop or Company Hub anytime.',
        steps: [
          'Install Chattering locally or on your company server (https://github.com/MaximeRivest/chattering).',
          'Extract the workspace files from `workspace.files` into your local project folder.',
          'Sign into your own AI subscriptions on your new machine — no API keys or OAuth tokens were placed in this export.',
        ],
      },
    };
  }

  function shutdown() {
    for (const f of flows.values()) {
      stopFlowInternal(f, 'cancelled', 'Server shutting down.');
    }
    flows.clear();
  }

  return {
    getUserStatus,
    saveUserApiKey,
    startUserOAuth,
    getUserOAuthStatus,
    submitUserOAuthCode,
    cancelUserOAuth,
    deleteUserCredential,
    buildUserExport,
    shutdown,
  };
}

module.exports = {
  API_KEY_PROVIDERS,
  DELETE_PROVIDERS,
  OAUTH_PROVIDER_MAP,
  maskSecret,
  extractUrlFromText,
  extractDeviceCodeFromText,
  inspectUserCredentials,
  createHostedAiAccounts,
};
