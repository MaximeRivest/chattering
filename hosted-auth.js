'use strict';
// hosted-auth.js — Public self-signup for Hosted app.rockfrog.ai Mode
// (CHATTERING_HOSTED_APP=1, design/134):
//   - Google OAuth2 / OIDC (`https://accounts.google.com`, `openid email profile`, PKCE S256)
//   - GitHub OAuth2 (`https://github.com/login/oauth/authorize`, `/login/oauth/access_token`,
//     `GET /user`, `GET /user/emails` primary verified email, CSRF state, PKCE S256)
//   - Automatic provisioning of strictly isolated `member` users (NEVER `owner`/`admin`)
//   - Optional soft-launch waitlist / invite-only gate
//   - Clean, accessible Rockfrog sign-in page supporting Light, Dark, and Binary E-Ink
//
// Pure of the filesystem (zero fs/child_process — 100% disk-ratchet clean).

const crypto = require('node:crypto');
const { createOidc, assertSafeOidcUrl } = require('./oidc.js');

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const DEFAULT_GOOGLE_ISSUER = 'https://accounts.google.com';
const DEFAULT_GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const DEFAULT_GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_ISSUER = 'https://github.com';

const b64url = buf => Buffer.from(buf).toString('base64url');
const escapeHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

function parseAllowedEmails(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,;]+/);
  const out = [];
  for (const item of items) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean) continue;
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function emailMatchesAllowlist(email, allowedList) {
  const e = String(email || '').trim().toLowerCase();
  if (!e || !e.includes('@')) return false;
  const domain = e.split('@').pop();
  for (const rule of allowedList || []) {
    const r = String(rule || '').trim().toLowerCase();
    if (!r) continue;
    if (r.startsWith('*@')) {
      if (domain === r.slice(2)) return true;
    } else if (r.startsWith('@')) {
      if (domain === r.slice(1)) return true;
    } else if (e === r) {
      return true;
    }
  }
  return false;
}

function hostedAppConfig(env = process.env, settings = null) {
  const e = env || {};
  const enabledByEnv = e.CHATTERING_HOSTED_APP === '1' || e.CHATTERING_HOSTED_APP === 'true';
  const enabled = enabledByEnv || !!(settings && settings.hostedApp === true);

  const googleClientId = String(e.CHATTERING_GOOGLE_CLIENT_ID || '').trim();
  const googleClientSecret = String(e.CHATTERING_GOOGLE_CLIENT_SECRET || '').trim();
  const googleIssuer = String(e.CHATTERING_GOOGLE_ISSUER || DEFAULT_GOOGLE_ISSUER).trim().replace(/\/+$/, '');

  const githubClientId = String(e.CHATTERING_GITHUB_CLIENT_ID || '').trim();
  const githubClientSecret = String(e.CHATTERING_GITHUB_CLIENT_SECRET || '').trim();
  const githubAuthorizeUrl = String(e.CHATTERING_GITHUB_AUTHORIZE_URL || DEFAULT_GITHUB_AUTHORIZE_URL).trim();
  const githubTokenUrl = String(e.CHATTERING_GITHUB_TOKEN_URL || DEFAULT_GITHUB_TOKEN_URL).trim();
  const githubApiBase = String(e.CHATTERING_GITHUB_API_BASE || DEFAULT_GITHUB_API_BASE).trim().replace(/\/+$/, '');

  const inviteOnly = e.CHATTERING_HOSTED_INVITE_ONLY === '1' || e.CHATTERING_HOSTED_INVITE_ONLY === 'true';
  const allowedEmails = parseAllowedEmails(e.CHATTERING_HOSTED_ALLOWED_EMAILS || '');
  const rawHours = Number(e.CHATTERING_HOSTED_SESSION_HOURS);
  const sessionHours = Number.isFinite(rawHours) && rawHours >= 1 && rawHours <= 24 * 30
    ? Math.round(rawHours)
    : 24 * 7;

  return {
    enabled,
    enabledByEnv,
    google: {
      configured: !!(googleClientId && googleClientSecret),
      clientId: googleClientId,
      clientSecret: googleClientSecret,
      issuer: googleIssuer,
    },
    github: {
      configured: !!(githubClientId && githubClientSecret),
      clientId: githubClientId,
      clientSecret: githubClientSecret,
      authorizeUrl: githubAuthorizeUrl,
      tokenUrl: githubTokenUrl,
      apiBase: githubApiBase,
    },
    inviteOnly,
    allowedEmails,
    sessionHours,
  };
}

function safeNext(nextPath) {
  return typeof nextPath === 'string' && /^\/(?!\/)[^\\]*$/.test(nextPath) ? nextPath : '/';
}

function pickGithubPrimaryVerifiedEmail(emails) {
  if (!Array.isArray(emails)) return null;
  const valid = emails.filter(e => e && typeof e.email === 'string' && e.email.includes('@'));
  const primaryVerified = valid.find(e => e.primary === true && e.verified === true);
  if (primaryVerified) return primaryVerified.email.trim().toLowerCase();
  const anyVerified = valid.find(e => e.verified === true && !/users\.noreply\.github\.com$/i.test(e.email));
  if (anyVerified) return anyVerified.email.trim().toLowerCase();
  const noreplyVerified = valid.find(e => e.verified === true);
  return noreplyVerified ? noreplyVerified.email.trim().toLowerCase() : null;
}

function createHostedAuth({ oidc = null, fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const googleOidc = oidc || createOidc({ fetchImpl, now });
  const githubPending = new Map(); // state -> { verifier, redirectUri, next, at }

  async function fetchJsonStrict(url, init, label = 'OAuth endpoint') {
    assertSafeOidcUrl(url, label);
    const res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    if (res && (res.type === 'opaqueredirect' || (Number(res.status) >= 300 && Number(res.status) < 400))) {
      throw new Error(`${label} answered redirect ${res.status || 302}; redirects are refused`);
    }
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    if (!res.ok) {
      const detail = body && (body.error_description || body.error || body.message);
      throw new Error(`${label} answered ${res.status}${detail ? ': ' + detail : ''}`);
    }
    if (!body || typeof body !== 'object') {
      throw new Error(`${label} did not return JSON`);
    }
    return body;
  }

  async function startGoogle(cfg, { redirectUri, next = '/' } = {}) {
    if (!cfg || !cfg.google || !cfg.google.configured) {
      throw Object.assign(new Error('Google sign-in is not configured on this server.'), { status: 404 });
    }
    return googleOidc.start(
      {
        issuer: cfg.google.issuer,
        clientId: cfg.google.clientId,
        clientSecret: cfg.google.clientSecret,
      },
      { redirectUri, next: safeNext(next) }
    );
  }

  async function finishGoogle(cfg, query = {}) {
    if (!cfg || !cfg.google || !cfg.google.configured) {
      throw Object.assign(new Error('Google sign-in is not configured on this server.'), { status: 404 });
    }
    const { claims, next } = await googleOidc.finish(
      {
        issuer: cfg.google.issuer,
        clientId: cfg.google.clientId,
        clientSecret: cfg.google.clientSecret,
      },
      query
    );
    const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
    const verified = claims.email_verified === true || claims.email_verified === 'true';
    if (!email || !verified) {
      throw Object.assign(new Error('Google did not provide a verified email address for this account.'), { status: 403 });
    }
    const name = String(
      claims.name
      || [claims.given_name, claims.family_name].filter(Boolean).join(' ')
      || email.split('@')[0]
      || 'User'
    ).trim().slice(0, 60);

    return {
      provider: 'google',
      iss: cfg.google.issuer,
      sub: String(claims.sub),
      email,
      emailVerified: true,
      name,
      next: safeNext(next),
    };
  }

  function startGithub(cfg, { redirectUri, next = '/' } = {}) {
    if (!cfg || !cfg.github || !cfg.github.configured) {
      throw Object.assign(new Error('GitHub sign-in is not configured on this server.'), { status: 404 });
    }
    assertSafeOidcUrl(cfg.github.authorizeUrl, 'GitHub authorize URL');
    const state = b64url(crypto.randomBytes(24));
    const verifier = b64url(crypto.randomBytes(48));
    const nowMs = now();
    for (const [k, v] of githubPending) {
      if (nowMs - v.at > STATE_TTL_MS) githubPending.delete(k);
    }
    if (githubPending.size >= MAX_PENDING_STATES) {
      githubPending.delete(githubPending.keys().next().value);
    }
    githubPending.set(state, { verifier, redirectUri, next: safeNext(next), at: nowMs });

    const u = new URL(cfg.github.authorizeUrl);
    u.searchParams.set('client_id', cfg.github.clientId);
    u.searchParams.set('redirect_uri', redirectUri);
    u.searchParams.set('scope', 'read:user user:email');
    u.searchParams.set('state', state);
    u.searchParams.set('code_challenge', b64url(crypto.createHash('sha256').update(verifier).digest()));
    u.searchParams.set('code_challenge_method', 'S256');
    return { url: u.href, state };
  }

  async function finishGithub(cfg, query = {}) {
    if (!cfg || !cfg.github || !cfg.github.configured) {
      throw Object.assign(new Error('GitHub sign-in is not configured on this server.'), { status: 404 });
    }
    if (query.error) {
      throw new Error('GitHub refused sign-in: ' + query.error + (query.error_description ? ' — ' + query.error_description : ''));
    }
    const stateKey = String(query.state || '');
    const saved = githubPending.get(stateKey);
    if (!saved) {
      throw new Error('This sign-in has expired or was already used; please try again.');
    }
    githubPending.delete(stateKey);
    if (now() - saved.at > STATE_TTL_MS) {
      throw new Error('This sign-in has expired; please try again.');
    }
    const code = String(query.code || '').trim();
    if (!code) {
      throw new Error('GitHub did not send an authorization code.');
    }

    const form = new URLSearchParams({
      client_id: cfg.github.clientId,
      client_secret: cfg.github.clientSecret,
      code,
      redirect_uri: saved.redirectUri,
      code_verifier: saved.verifier,
    });
    const tokens = await fetchJsonStrict(
      cfg.github.tokenUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'User-Agent': 'Chattering-Hosted-App',
        },
        body: form.toString(),
      },
      'GitHub token endpoint'
    );
    if (tokens.error) {
      throw new Error('GitHub token exchange failed: ' + tokens.error + (tokens.error_description ? ' — ' + tokens.error_description : ''));
    }
    const accessToken = typeof tokens.access_token === 'string' ? tokens.access_token.trim() : '';
    if (!accessToken) {
      throw new Error('GitHub did not return an access token.');
    }

    const apiHeaders = {
      Authorization: 'Bearer ' + accessToken,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Chattering-Hosted-App',
    };
    const [profile, emails] = await Promise.all([
      fetchJsonStrict(cfg.github.apiBase + '/user', { method: 'GET', headers: apiHeaders }, 'GitHub user profile'),
      fetchJsonStrict(cfg.github.apiBase + '/user/emails', { method: 'GET', headers: apiHeaders }, 'GitHub user emails'),
    ]);

    if (profile.id == null || String(profile.id).trim() === '') {
      throw new Error('GitHub did not return a user identifier.');
    }
    const email = pickGithubPrimaryVerifiedEmail(emails);
    if (!email) {
      throw Object.assign(new Error('Your GitHub account needs a verified email address to sign up.'), { status: 403 });
    }
    const name = String(profile.name || profile.login || email.split('@')[0] || 'User').trim().slice(0, 60);

    return {
      provider: 'github',
      iss: GITHUB_ISSUER,
      sub: String(profile.id),
      email,
      emailVerified: true,
      name,
      login: typeof profile.login === 'string' ? profile.login : '',
      next: saved.next,
    };
  }

  return {
    startGoogle,
    finishGoogle,
    startGithub,
    finishGithub,
    _googleOidc: googleOidc,
    _githubPending: githubPending,
  };
}

// Provisions or signs in a hosted user from a verified Google or GitHub claim.
// HARD INVARIANT: Self-signup ALWAYS creates `role: 'member'`, `scope: 'household'`
// and NEVER escalates anyone to `owner` or `admin`.
function admitHostedUser({
  roster,
  claim,
  config,
  usersLib,
  ensureWorkspace = null,
  now = () => Date.now(),
} = {}) {
  if (!claim || !claim.iss || !claim.sub) {
    throw Object.assign(new Error('Invalid sign-in claim.'), { status: 400 });
  }
  const email = String(claim.email || '').trim().toLowerCase();
  if (!email || claim.emailVerified !== true) {
    throw Object.assign(new Error('A verified email address is required to sign in.'), { status: 403 });
  }

  const nowIso = new Date(now()).toISOString();
  let user = usersLib.findUserBySso(roster, claim.iss, claim.sub);
  let created = false;

  if (!user) {
    const allowed = Array.isArray(config && config.allowedEmails) ? config.allowedEmails : [];
    const inviteOnly = Boolean(config && config.inviteOnly);
    if (allowed.length > 0 && !emailMatchesAllowlist(email, allowed)) {
      throw Object.assign(
        new Error('Early access is currently limited to invited email addresses. Join the waitlist at rockfrog.ai.'),
        { status: 403, code: 'HOSTED_WAITLIST' }
      );
    }
    if (inviteOnly && allowed.length === 0) {
      throw Object.assign(
        new Error('New signups are currently invite-only. Ask for an invite or join the waitlist at rockfrog.ai.'),
        { status: 403, code: 'HOSTED_INVITE_ONLY' }
      );
    }

    user = usersLib.addUser(roster, {
      name: claim.name || email.split('@')[0] || 'User',
      role: 'member',
      scope: 'household',
    });
    // Defense-in-depth: guarantee member role and household scope even if helper defaults ever change.
    user.role = 'member';
    user.scope = 'household';
    user.sso = {
      iss: claim.iss,
      sub: claim.sub,
      email,
      lastSignInAt: nowIso,
      provisioningStatus: 'hosted-workspace',
    };
    created = true;
  } else {
    if (user.disabled) {
      throw Object.assign(new Error(`${user.name} is disabled on this server.`), { status: 403 });
    }
    if (!user.sso) user.sso = { iss: claim.iss, sub: claim.sub };
    user.sso.email = email;
    user.sso.lastSignInAt = nowIso;
    user.sso.provisioningStatus = 'hosted-workspace';
  }

  const workspace = typeof ensureWorkspace === 'function' ? ensureWorkspace(user.id) : null;
  const sessionHours = (config && config.sessionHours) || 24 * 7;
  const { secret, credential } = usersLib.issueCredential(roster, user.id, {
    kind: 'session',
    label: `${claim.provider || 'hosted'} sign-in`,
    ttlMs: sessionHours * 3600 * 1000,
  });

  return { user, secret, credential, created, workspace };
}

const GOOGLE_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M21.805 10.023H12v3.955h5.617c-.242 1.27-.972 2.346-2.067 3.068v2.548h3.344c1.957-1.802 3.086-4.455 3.086-7.605 0-.657-.06-1.314-.175-1.966z"/><path fill="currentColor" d="M12 22c2.79 0 5.13-.925 6.84-2.506l-3.344-2.548c-.926.621-2.11.988-3.496.988-2.69 0-4.966-1.816-5.781-4.258H2.764v2.63C4.464 19.685 7.958 22 12 22z"/><path fill="currentColor" d="M6.219 13.676A6.01 6.01 0 0 1 5.906 12c0-.582.109-1.147.313-1.676V7.694H2.764A9.996 9.996 0 0 0 2 12c0 1.613.386 3.139 1.064 4.482l3.155-2.806z"/><path fill="currentColor" d="M12 6.066c1.517 0 2.88.522 3.951 1.546l2.964-2.964C17.124 2.977 14.784 2 12 2 7.958 2 4.464 4.315 2.764 7.694l3.455 2.63C7.034 7.882 9.31 6.066 12 6.066z"/></svg>';

const GITHUB_ICON_SVG = '<svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"/></svg>';

function renderHostedLoginPage({
  error = '',
  config = {},
  next = '',
  link = '',
  faviconLink = '',
  ssoConfigured = false,
  ssoName = '',
} = {}) {
  const linkId = /^[A-Za-z0-9_-]{1,40}$/.test(String(link || '')) ? String(link) : '';
  const nextPath = next ? safeNext(next) : '';
  const buildAuthHref = basePath => {
    const dest = linkId
      ? '/?link=' + encodeURIComponent(linkId) + (nextPath && nextPath !== '/' ? '&next=' + encodeURIComponent(nextPath) : '')
      : nextPath;
    return dest && dest !== '/' ? `${basePath}?next=${encodeURIComponent(dest)}` : basePath;
  };
  const googleOn = !!(config && config.google && config.google.configured);
  const githubOn = !!(config && config.github && config.github.configured);
  const anyOAuth = googleOn || githubOn;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in — Chattering by Rockfrog</title>
${faviconLink}
<script>
(function(){try{var t=localStorage.getItem('chattering.theme');if(t){document.documentElement.dataset.theme=t;if(t==='eink')document.documentElement.dataset.themeMode='binary';}}catch(e){}})();
</script>
<style>
:root {
  --bg: #f3f5f1;
  --surface: #fbfcfa;
  --surface-2: #eceee9;
  --border: #dce2db;
  --border-strong: #b7beb6;
  --text: #101412;
  --text-dim: #4f5751;
  --accent: #377a4c;
  --accent-strong: #2f6c42;
  --accent-ink: #ffffff;
  --danger: #a4443a;
  --danger-bg: #fdf1ef;
  --r: 10px;
  --shadow: 0 1px 2px rgba(16,20,18,0.04), 0 12px 32px rgba(16,20,18,0.07);
  --font: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
  --mono: "IBM Plex Mono", ui-monospace, "SF Mono", Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]):not([data-theme="rockfrog-light"]):not([data-theme="eink"]) {
    --bg: #101412;
    --surface: #1a1f1b;
    --surface-2: #232824;
    --border: #3d453f;
    --border-strong: #677069;
    --text: #e1e6e1;
    --text-dim: #b6bfb8;
    --accent: #7dd492;
    --accent-strong: #377a4c;
    --accent-ink: #ffffff;
    --danger: #f9b2a7;
    --danger-bg: #2a1816;
    --shadow: 0 1px 2px rgba(0,0,0,0.3), 0 12px 32px rgba(0,0,0,0.38);
  }
}
:root[data-theme="dark"], :root[data-theme="rockfrog-dark"] {
  --bg: #101412;
  --surface: #1a1f1b;
  --surface-2: #232824;
  --border: #3d453f;
  --border-strong: #677069;
  --text: #e1e6e1;
  --text-dim: #b6bfb8;
  --accent: #7dd492;
  --accent-strong: #377a4c;
  --accent-ink: #ffffff;
  --danger: #f9b2a7;
  --danger-bg: #2a1816;
  --shadow: 0 1px 2px rgba(0,0,0,0.3), 0 12px 32px rgba(0,0,0,0.38);
}
:root[data-theme="eink"], :root[data-theme-mode="binary"] {
  --bg: #ffffff;
  --surface: #ffffff;
  --surface-2: #ffffff;
  --border: #000000;
  --border-strong: #000000;
  --text: #000000;
  --text-dim: #000000;
  --accent: #000000;
  --accent-strong: #000000;
  --accent-ink: #ffffff;
  --danger: #000000;
  --danger-bg: #ffffff;
  --r: 0px;
  --shadow: none;
}
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  min-height: 100%;
  background: var(--bg);
  color: var(--text);
  font: 15px/1.5 var(--font);
  -webkit-font-smoothing: antialiased;
}
body {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 16px;
}
.landing-grid {
  width: min(860px, 100%);
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 20px;
  align-items: stretch;
}
@media (max-width: 720px) {
  .landing-grid { grid-template-columns: 1fr; width: min(440px, 100%); }
}
main, .download-card {
  width: 100%;
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: calc(var(--r) * 1.4);
  box-shadow: var(--shadow);
  padding: 28px 26px 24px;
  display: grid;
  gap: 18px;
  align-content: start;
}
:root[data-theme="eink"] main, :root[data-theme-mode="binary"] main,
:root[data-theme="eink"] .download-card, :root[data-theme-mode="binary"] .download-card {
  border: 2px solid #000;
}
.card-kicker {
  margin: 0 0 6px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--accent);
}
.dl-title {
  margin: 0;
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.02em;
}
.dl-alt {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 14px;
  font-size: 12.5px;
  color: var(--text-dim);
}
.dl-alt a {
  color: var(--text);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.dl-alt a:hover { color: var(--accent); }
.dl-foot {
  margin: 4px 0 0;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 12.5px;
  color: var(--text-dim);
}
.dl-foot a { color: var(--text); }
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.dot {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--accent);
  flex: 0 0 auto;
}
h1 {
  margin: 0;
  font-size: 21px;
  line-height: 1.2;
  letter-spacing: -0.015em;
}
h1 small {
  font-weight: 500;
  font-size: 13px;
  color: var(--text-dim);
  margin-left: 4px;
}
.lead {
  margin: 0;
  font-size: 14px;
  color: var(--text-dim);
}
.err {
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--danger);
  border-radius: var(--r);
  background: var(--danger-bg);
  color: var(--danger);
  font-size: 13.5px;
  font-weight: 600;
}
.auth-stack {
  display: grid;
  gap: 10px;
}
.oauth-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding: 10px 16px;
  border-radius: var(--r);
  border: 1.5px solid var(--border-strong);
  background: var(--bg);
  color: var(--text);
  font: 600 14.5px/1.2 var(--font);
  text-decoration: none;
  cursor: pointer;
}
.oauth-btn:hover {
  border-color: var(--accent);
  background: var(--surface-2);
}
.oauth-btn.primary {
  background: var(--accent-strong);
  border-color: var(--accent-strong);
  color: var(--accent-ink);
}
.oauth-btn.primary:hover {
  filter: brightness(1.06);
  background: var(--accent-strong);
}
:root[data-theme="eink"] .oauth-btn, :root[data-theme-mode="binary"] .oauth-btn {
  border: 2px solid #000;
}
.notice {
  margin: 0;
  padding: 10px 12px;
  border: 1px dashed var(--border-strong);
  border-radius: var(--r);
  font-size: 13px;
  color: var(--text-dim);
}
.pillars {
  margin: 0;
  padding: 12px 0 0;
  border-top: 1px solid var(--border);
  list-style: none;
  display: grid;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-dim);
}
.pillars li::before {
  content: "✓ ";
  color: var(--accent);
  font-weight: 700;
}
details.token-box {
  border-top: 1px solid var(--border);
  padding-top: 12px;
  font-size: 13px;
  color: var(--text-dim);
}
details.token-box summary {
  cursor: pointer;
  user-select: none;
}
details.token-box form {
  margin-top: 10px;
  display: grid;
  gap: 8px;
}
label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-dim);
}
input {
  width: 100%;
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--border-strong);
  border-radius: calc(var(--r) * 0.7);
  background: var(--bg);
  color: var(--text);
  font: 13.5px/1.3 var(--mono);
}
button[type="submit"] {
  min-height: 38px;
  padding: 8px 14px;
  border: 1px solid var(--border-strong);
  border-radius: calc(var(--r) * 0.7);
  background: var(--surface-2);
  color: var(--text);
  font: 600 13.5px/1.2 var(--font);
  cursor: pointer;
}
button[type="submit"]:hover {
  border-color: var(--accent);
}
</style>
</head>
<body>
<div class="landing-grid">
<main data-hosted-login="1">
  <div>
    <p class="card-kicker">Chat online</p>
    <div class="brand">
      <span class="dot" aria-hidden="true"></span>
      <h1>Chattering <small>by Rockfrog</small></h1>
    </div>
    <p class="lead">Your private AI workspace on the web and phone. Connect your own OpenAI, Claude, Antigravity, or Meta Muse subscription in one click.</p>
  </div>
  ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ''}
  <div class="auth-stack">
    ${googleOn ? `<a class="oauth-btn primary" data-hosted-auth="google" href="${escapeHtml(buildAuthHref('/auth/google'))}">${GOOGLE_ICON_SVG}<span>Continue with Google</span></a>` : ''}
    ${githubOn ? `<a class="oauth-btn${googleOn ? '' : ' primary'}" data-hosted-auth="github" href="${escapeHtml(buildAuthHref('/auth/github'))}">${GITHUB_ICON_SVG}<span>Continue with GitHub</span></a>` : ''}
    ${ssoConfigured ? `<a class="oauth-btn" data-hosted-auth="sso" href="${escapeHtml(buildAuthHref('/auth/sso'))}">Sign in with ${escapeHtml(ssoName || 'Company SSO')}</a>` : ''}
    ${!anyOAuth ? `<p class="notice">Sign-in providers are not configured yet. Set <code>CHATTERING_GOOGLE_CLIENT_ID</code>/<code>SECRET</code> or <code>CHATTERING_GITHUB_CLIENT_ID</code>/<code>SECRET</code> to enable one-click signup.</p>` : ''}
  </div>
  <ul class="pillars">
    <li>Strictly isolated personal workspace and credential vault</li>
    <li>Bring your own OpenAI / Codex, Claude, Antigravity &amp; Meta Muse plans</li>
    <li>Connect your phone or laptop anytime — export with zero lock-in</li>
  </ul>
  <details class="token-box">
    <summary>Sign in with an access or invite token</summary>
    <form method="post" action="/login">
      ${linkId ? `<input type="hidden" name="link" value="${escapeHtml(linkId)}">` : ''}
      ${nextPath && nextPath !== '/' ? `<input type="hidden" name="next" value="${escapeHtml(nextPath)}">` : ''}
      <label for="token">Access token</label>
      <input id="token" name="token" type="password" autocomplete="off" placeholder="Paste invite or install token">
      <button type="submit">Open Chattering</button>
    </form>
  </details>
</main>
<aside class="download-card" aria-label="Download Chattering">
  <div>
    <p class="card-kicker">Download now</p>
    <h2 class="dl-title">Run on your own computer</h2>
    <p class="lead">Double-click to install Chattering Companion on your laptop or desktop. Run parallel coding agents on your own files and CPU for free, and steer them from your phone.</p>
  </div>
  <div class="auth-stack">
    <a class="oauth-btn primary" id="dlPrimary" href="https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-mac-arm64.dmg">Download for Mac (Apple Silicon)</a>
    <a class="oauth-btn" href="https://github.com/MaximeRivest/chattering/releases/download/android/Chattering-android.apk">Download for Android (.apk)</a>
  </div>
  <div class="dl-alt">
    <span>All platforms:</span>
    <a href="https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-mac-arm64.dmg">Mac (Apple Silicon)</a>
    <a href="https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-mac-x64.dmg">Mac (Intel)</a>
    <a href="https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-win-x64.exe">Windows</a>
    <a href="https://github.com/MaximeRivest/chattering/releases/download/companion-latest/Chattering-Companion-linux-x64.tar.gz">Linux</a>
  </div>
  <ul class="pillars">
    <li>No terminal or Node.js setup required</li>
    <li>Encrypted outbound link — works behind any Wi-Fi or firewall</li>
    <li>iPhone works right in Safari (Add to Home Screen)</li>
  </ul>
  <p class="dl-foot">Setting up for a startup or team? <a href="https://github.com/MaximeRivest/chattering/blob/master/docs/self-hosting-for-teams.md" target="_blank" rel="noopener">Read the Self-Hosting Guide</a>.</p>
</aside>
</div>
<script>
(() => {
  const ua = navigator.userAgent || '';
  const el = document.getElementById('dlPrimary');
  if (!el) return;
  const base = 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest/';
  if (/Windows/i.test(ua)) {
    el.href = base + 'Chattering-Companion-win-x64.exe';
    el.textContent = 'Download for Windows (.exe)';
  } else if (/Linux/i.test(ua) && !/Android/i.test(ua)) {
    el.href = base + (/aarch64|arm64/i.test(ua) ? 'Chattering-Companion-linux-arm64.tar.gz' : 'Chattering-Companion-linux-x64.tar.gz');
    el.textContent = 'Download for Linux (.tar.gz)';
  }
})();
</script>
</body>
</html>`;
}

module.exports = {
  DEFAULT_GOOGLE_ISSUER,
  DEFAULT_GITHUB_AUTHORIZE_URL,
  DEFAULT_GITHUB_TOKEN_URL,
  DEFAULT_GITHUB_API_BASE,
  GITHUB_ISSUER,
  parseAllowedEmails,
  emailMatchesAllowlist,
  hostedAppConfig,
  pickGithubPrimaryVerifiedEmail,
  createHostedAuth,
  admitHostedUser,
  renderHostedLoginPage,
};
