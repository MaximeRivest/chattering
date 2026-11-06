'use strict';
// A running app shared by link (design/92, "Running apps"): a web server on
// this computer, opened to one person through a link, at an address of its
// own: <slug>.<name>.rockfrog.site, and <slug>.pub.localhost:<preview port>
// for its owner here.
//
// The gate is a link-access publication's (publication-gate.js,
// createLinkGate): without a session, a browser's page gets the page that
// proves the link and everything else 401; nothing reaches the app before
// the secret is proved. With one, checked again on every request (the share
// active, not expired, the session of its current link), the request passes
// through to the app's port, streamed both ways and never held whole:
// uploads, videos and their ranges, server-sent events, WebSockets.
//
// What reaches the app: the request as the visitor sent it, under its public
// name (Host is kept: a link the app signs for that name stays valid), with
// X-Forwarded-For/-Proto/-Host/-Port set here, and the name the owner gave
// the link in the header the owner chose. Never: Chattering's cookies, any
// X-Forwarded-*/Forwarded/X-Real-IP, Tailscale-* or X-Chattering-* header
// the visitor sent, nor their own copy of the identity header.
// What reaches the visitor: the app's answer as it is (its own security
// policy included), except cookies set for a whole domain (Domain= is
// removed: an app cannot set cookies for its sister addresses), cookies
// named like Chattering's, and the app's internal address in a redirect.
//
// /_chattering/… is the gate's own; every other path is the app's.
//
// A program may use the link instead of a browser: the secret (the part
// after #k=) in an X-Chattering-Link header on every request. It is let
// through like a visitor with a session (the same pinned name, the same
// end when turned off or replaced, the same record of opens and limit on
// wrong secrets), never shown the open page, and the header never reaches
// the app (X-Chattering-* is removed, as above). When it is there, it alone
// decides: a cookie beside it is not looked at.
// Callers that may send only common header names (claude.ai's approved
// list) put the same secret where an API key goes: Authorization (Bearer),
// X-API-Key or X-Project-Key. Those may be the app's own, so they count
// only on a request without a session cookie, and are removed on the way
// to the app only when they hold the link's secret.
const http = require('node:http');
const fs = require('node:fs');
const { pipeline } = require('node:stream');
const { KEY_HEADERS, keyOf } = require('./publication-gate.js');

const LIMITS = {
  uploadMb: 25,                // per request, unless the owner sets another
  uploadMbMax: 4096,
  bodyIdleMs: 60e3,            // an upload that sends nothing for this long is dropped
  openPerShare: 256,           // requests and sockets open at once, per share
  openTotal: 1024,
  peopleMs: 2 * 60e3,          // "on it now": seen within this long
  ownerCacheMs: 3000,
  openLog: 100,                // opens remembered per share
  probeMs: 5000,
};
// Chattering's own ports, as installed by default: never an app's, even when
// this one runs on others (another Chattering may use them).
const CHATTERING_DEFAULT_PORTS = [7433, 7435, 7443, 7445];
const TRACE_MAX = 40;

const httpError = (status, message) => Object.assign(new Error(message), { status });

// ---- what a share names --------------------------------------------------------
// Its app: a port on this computer's loopback. No host names, no other
// machines: a link opens one app of the person who shared it, nothing more.
function parseTarget(raw) {
  let host = '127.0.0.1', port = NaN;
  if (raw && typeof raw === 'object') { host = String(raw.host || '127.0.0.1').trim().toLowerCase(); port = Number(raw.port); }
  else {
    const s = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '');
    const m = /^(?:(.+):)?(\d{1,5})$/.exec(s);
    if (!m) throw httpError(400, 'An app here is a port on this computer, like 3080 or 127.0.0.1:3080.');
    if (m[1]) host = m[1];
    port = Number(m[2]);
  }
  if (host === 'localhost') host = '127.0.0.1';
  if (host === '[::1]') host = '::1';
  if (host !== '127.0.0.1' && host !== '::1') throw httpError(400, 'Only an app on this computer can be shared: 127.0.0.1 or ::1, and a port.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw httpError(400, 'A port is a whole number from 1 to 65535.');
  return { host, port };
}
// The person a link is for. It travels to the app in a header, so plain
// characters only; and only the owner sets it: a visitor never types a name
// that is passed on (anyone with the link could type the owner's).
const FOR_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._@ -]{0,38}[A-Za-z0-9])?$/;
function cleanForName(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (!FOR_NAME_RE.test(s)) throw httpError(400, 'The name of the person is 1 to 40 letters (a to z), digits, spaces or . _ @ - : it travels to the app in a header.');
  return s;
}
// The header that carries that name to the app: one of the app's own.
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const HEADER_REFUSED = /^(host|cookie|set-cookie|content-.*|transfer-encoding|connection|upgrade|te|trailer|keep-alive|expect|authorization|proxy-.*|forwarded|x-forwarded-.*|x-real-ip|origin|referer|range|if-.*|accept.*|user-agent|sec-.*|tailscale-.*|x-chattering-.*)$/i;
function cleanIdentityHeader(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (!HEADER_RE.test(s) || HEADER_REFUSED.test(s)) throw httpError(400, 'The header that names the visitor is one of your app\u2019s own, like X-Quiver-User (not a standard one).');
  return s;
}
// Where the link lands: a path of the app.
function cleanStartPath(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '/';
  if (!/^\/(?!\/)[^\s#\\]{0,199}$/.test(s) || /[\u0000-\u001f\u007f]/.test(s) || s.startsWith('/_chattering/')) throw httpError(400, 'The page the link opens is a path of the app, like /poser.');
  return s;
}
function cleanUploadMb(raw) {
  if (raw == null || raw === '') return LIMITS.uploadMb;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > LIMITS.uploadMbMax) throw httpError(400, `The upload limit is a whole number of megabytes, 1 to ${LIMITS.uploadMbMax}.`);
  return n;
}

// ---- who listens on a port (Linux) -------------------------------------------
// The kernel's tables of listening sockets: the account behind each, and the
// socket's number. The addresses a connection to `host` can reach: the host
// itself, and the "any" address of its family (and, for 127.0.0.1, the IPv6
// "any" and the IPv4-mapped address). null where there is no table to read.
const V4_REACH = { '127.0.0.1': new Set(['0100007F', '00000000']), '::1': new Set() };
const V6_REACH = {
  '127.0.0.1': new Set(['00000000000000000000000000000000', '0000000000000000FFFF00000100007F']),
  '::1': new Set(['00000000000000000000000000000000', '00000000000000000000000001000000']),
};
// hub-own: the kernel's table of listening sockets (no one's files)
function listenersOn(port, host, readFile = f => fs.readFileSync(f, 'utf8')) {
  const out = [];
  let read = false;
  for (const [file, reach] of [['/proc/net/tcp', V4_REACH], ['/proc/net/tcp6', V6_REACH]]) {
    let text;
    try { text = readFile(file); read = true; } catch { continue; }
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== '0A') continue;
      const [addr, portHex] = f[1].split(':');
      if (parseInt(portHex, 16) !== port || !reach[host].has(addr.toUpperCase())) continue;
      out.push({ uid: Number(f[7]), inode: f[9] });
    }
  }
  return read ? out : null;
}
// The sockets this process holds: a port Chattering listens on is never an app.
function ownSocketInodes() {
  const set = new Set();
  let names = [];
  // hub-own: this process's own open sockets
  try { names = fs.readdirSync('/proc/self/fd'); } catch { return set; }
  for (const n of names) {
    // hub-own: this process's own open sockets
    try { const m = /^socket:\[(\d+)\]$/.exec(fs.readlinkSync('/proc/self/fd/' + n)); if (m) set.add(m[1]); } catch {}
  }
  return set;
}
// The system's accounts, by number and by name.
function accounts() {
  const byUid = new Map(), byName = new Map();
  try {
    // hub-own: the system's list of accounts (names and numbers only)
    for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const f = l.split(':');
      if (f.length > 3 && /^\d+$/.test(f[2])) { byUid.set(Number(f[2]), f[0]); byName.set(f[0], Number(f[2])); }
    }
  } catch {}
  return { byUid, byName };
}
const accountName = uid => accounts().byUid.get(uid) || 'uid ' + uid;
const accountUid = name => accounts().byName.get(String(name)) ?? null;

// Before a share is made (or pointed elsewhere): something answers there, it
// speaks HTTP, it runs as the account sharing it, and it is not Chattering.
// target: { host, port } (host may switch to ::1 when only that answers).
// opts: { uid, refusedPorts:Set, listeners, ownInodes } (tests replace the last two)
async function checkTarget(target, opts = {}) {
  const t = { ...target };
  if ((opts.refusedPorts || new Set()).has(t.port) || CHATTERING_DEFAULT_PORTS.includes(t.port))
    throw httpError(400, `Port ${t.port} is Chattering's own. Choose the port your app runs on.`);
  let answer = await probe(t);
  if (answer.kind === 'refused' && t.host === '127.0.0.1') { const v6 = await probe({ ...t, host: '::1' }); if (v6.kind !== 'refused') { t.host = '::1'; answer = v6; } }
  if (answer.kind === 'refused') throw httpError(409, `Nothing answers on port ${t.port} of this computer. Start the app first, then share it.`);
  if (answer.kind === 'not-http') throw httpError(409, `Something listens on port ${t.port}, but it does not answer like a web server. Only web apps can be shared this way.`);
  const listeners = (opts.listeners || listenersOn)(t.port, t.host);
  if (listeners && listeners.length) {
    const own = (opts.ownInodes || ownSocketInodes)();
    if (listeners.some(l => own.has(l.inode))) throw httpError(400, `Port ${t.port} is Chattering's own. Choose the port your app runs on.`);
    const other = opts.uid != null ? listeners.find(l => l.uid !== opts.uid) : null;
    if (other) throw httpError(403, `The program on port ${t.port} runs as another account (${accountName(other.uid)}). Only your own apps can be shared from here.`);
  }
  return { target: t, slow: answer.kind === 'slow', ownerKnown: !!listeners };
}
// One small request: OPTIONS * (a server answers it without building a page).
// refused: nothing listens; not-http: it answered, but not in HTTP; http: a
// web server; slow: it took the connection and has not answered yet (a dev
// server compiling, or one that drops odd requests): accepted.
function probe(target, ms = LIMITS.probeMs) {
  return new Promise(resolve => {
    let done = false, connected = false;
    const q = http.request({ host: target.host, port: target.port, method: 'OPTIONS', path: '*', agent: false, headers: { host: 'localhost:' + target.port, 'user-agent': 'chattering-app-check' } });
    const finish = kind => { if (!done) { done = true; try { q.destroy(); } catch {} resolve({ kind }); } };
    q.on('socket', s => s.once('connect', () => { connected = true; }));
    q.on('response', r => { r.resume(); finish('http'); });
    q.on('error', e => finish(!connected ? 'refused' : /^HPE_/.test(String(e.code || '')) ? 'not-http' : 'slow'));
    setTimeout(() => finish(connected ? 'slow' : 'refused'), ms).unref();
    q.end();
  });
}

// ---- headers -----------------------------------------------------------------
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'http2-settings']);
// What a visitor may not say to the app: who they are (as seen by a proxy),
// and Chattering's or Tailscale's own words.
const NOT_FROM_VISITOR = new Set(['host', 'expect', 'forwarded', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip', 'x-original-forwarded-for', 'x-forwarded']);
const NOT_FROM_VISITOR_PREFIX = /^(x-forwarded-|tailscale-|x-chattering-)/;
const OUR_COOKIE = /^(?:__host-|__secure-)?chattering[_-]|^aiconvo$/i;
const connectionTokens = h => new Set(String(h || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
function withoutOurCookies(header) {
  return header.split(';').map(s => s.trim()).filter(p => p && !OUR_COOKIE.test(p.split('=')[0].trim())).join('; ');
}
// The request as the app receives it. ctx: { ip, secure, host }
// The link's secret, wherever a caller put it (Authorization, X-API-Key,
// X-Project-Key), stays here; the app's own keys there pass.
function toApp(req, share, ctx) {
  const named = connectionTokens(req.headers.connection);
  const idh = share.identityHeader ? share.identityHeader.toLowerCase() : null;
  const out = {};
  for (const [k, vs] of Object.entries(req.headersDistinct)) {
    if (HOP.has(k) || named.has(k) || NOT_FROM_VISITOR.has(k) || NOT_FROM_VISITOR_PREFIX.test(k) || k === idh) continue;
    if (ctx.linkSecret && KEY_HEADERS.includes(k) && vs.some(v => keyOf(k, v) === ctx.linkSecret)) continue;
    if (k === 'cookie') { const c = withoutOurCookies(vs.join('; ')); if (c) out.cookie = c; continue; }
    out[k] = vs.length === 1 ? vs[0] : vs;
  }
  out.host = ctx.host;
  out['x-forwarded-for'] = ctx.ip;
  out['x-forwarded-proto'] = ctx.secure ? 'https' : 'http';
  out['x-forwarded-host'] = ctx.host;
  out['x-forwarded-port'] = String(/:(\d+)$/.exec(ctx.host)?.[1] || (ctx.secure ? 443 : 80));
  if (idh && share.forName) out[idh] = share.forName;
  return out;
}
// A cookie the app sets: for its own address only.
function cleanSetCookie(v) {
  const parts = String(v).split(';');
  const name = parts[0].split('=')[0].trim();
  if (!name || OUR_COOKIE.test(name)) return null;
  return [parts[0], ...parts.slice(1).filter(a => !/^\s*domain\s*=/i.test(a))].join(';');
}
// A redirect to the app's internal address goes to its public one instead.
function outward(location, share, ctx) {
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)(?=[/?#]|$)/i.exec(location);
  return m && Number(m[1]) === share.target.port ? (ctx.secure ? 'https://' : 'http://') + ctx.host + location.slice(m[0].length) : location;
}
function toVisitor(upRes, share, ctx, { keepUpgrade = false } = {}) {
  const named = connectionTokens(upRes.headers.connection);
  const out = {};
  for (const [k, vs] of Object.entries(upRes.headersDistinct)) {
    if (keepUpgrade && (k === 'connection' || k === 'upgrade')) { out[k] = vs[0]; continue; }
    if (HOP.has(k) || named.has(k) || k === 'strict-transport-security' || k === 'x-robots-tag') continue;
    if (k === 'set-cookie') { const kept = vs.map(cleanSetCookie).filter(Boolean); if (kept.length) out[k] = kept; continue; }
    if (k === 'location') { out[k] = outward(vs[0], share, ctx); continue; }
    out[k] = vs.length === 1 ? vs[0] : vs;
  }
  out['x-robots-tag'] = 'noindex, nofollow';
  if (ctx.secure) out['strict-transport-security'] = 'max-age=31536000';
  return out;
}

// ---- the gate ------------------------------------------------------------------
// deps: {
//   store (shares.js ShareStore), link (publication-gate.js createLinkGate),
//   isSecure(req), resolve(share) (throws { status } when
//   it may no longer be shared), uid(share) → the account its app must run as
//   (null: not checked), refuseUpgrade(socket, status, text), log(msg)
// }
function createAppGate(deps) {
  const now = deps.now || Date.now;
  const open = new Map();   // share id → Set(close function)
  const seen = new Map();   // share id → Map(visitor id → last seen)
  let openTotal = 0;
  function track(id, close) {
    const set = open.get(id) || new Set();
    set.add(close); open.set(id, set); openTotal++;
    let done = false;
    return () => { if (done) return; done = true; if (set.delete(close)) openTotal--; if (!set.size) open.delete(id); };
  }
  const full = id => openTotal >= LIMITS.openTotal || (open.get(id) || new Set()).size >= LIMITS.openPerShare;
  function saw(id, visitor) {
    const m = seen.get(id) || new Map();
    m.set(visitor || 'anon', now()); seen.set(id, m);
  }
  // Is the program on the share's port still the sharer's? Checked on every
  // request (cached a moment): a port freed and taken by another account's
  // program is not reached through an old link.
  const owners = new Map();
  function ownerOk(share) {
    const uid = deps.uid ? deps.uid(share) : null;
    if (uid == null) return true;
    const key = share.target.host + ':' + share.target.port + ':' + uid;
    const hit = owners.get(key);
    if (hit && now() - hit.at < LIMITS.ownerCacheMs) return hit.ok;
    const ls = (deps.listeners || listenersOn)(share.target.port, share.target.host);
    const ok = !ls || ls.every(l => l.uid === uid);
    owners.set(key, { at: now(), ok });
    if (owners.size > 256) owners.delete(owners.keys().next().value);
    return ok;
  }

  // Pages of the gate's own: calm, and nothing of Chattering's insides.
  function calm(req, res, status, title, text, extra = {}) {
    const html = /text\/html/.test(String(req.headers.accept || ''));
    const body = html
      ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${status === 502 && req.method === 'GET' ? '<meta http-equiv="refresh" content="15">' : ''}<title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#111412;color:#dce3dd}main{max-width:420px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{color:#98a29a;margin:0}</style>
</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`
      : JSON.stringify({ error: title + '. ' + text });
    const buf = Buffer.from(body);
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    res.writeHead(status, { 'Content-Type': html ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", ...extra });
    res.end(req.method === 'HEAD' ? undefined : buf);
  }
  // A program's wrong or limited link: said in JSON, never the open page,
  // and without WWW-Authenticate (a client would take it for a sign-in to start).
  function machineRefusal(res, status, error, extra = {}) {
    const buf = Buffer.from(JSON.stringify({ error }));
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', ...extra });
    res.end(res.req && res.req.method === 'HEAD' ? undefined : buf);
  }
  const notRunning = (req, res) => calm(req, res, 502, 'This app is not running right now', 'Try again in a moment.', { 'Retry-After': '5' });
  // Who is asking, as the app is told: the relay's word for a visitor from
  // the internet, else the connection's own address. Never a header the
  // visitor sent (on this computer, X-Forwarded-For is anyone's to write).
  const visitorIp = req => String(req.socket.visitorIp || req.socket.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64);
  const context = (req, share) => ({ ip: visitorIp(req), secure: !!deps.isSecure(req), host: String(req.headers.host || '').toLowerCase(), linkSecret: share ? deps.store.secretOf(share) : null });

  async function handle(req, res, share) {
    // What the owner may see of requests that were not a browser's with its
    // session: why each was turned away, or that a program came in.
    let why = 'no link: no session cookie and no key header';
    const t0 = now();
    const record = () => { if (why) trace(share.id, req, res.statusCode, why, now() - t0); };
    res.once('finish', record); res.once('close', () => { if (!res.writableFinished) { why = why && why + ' (cut off)'; record(); why = null; } });
    try { await deps.resolve(share); }
    catch (e) { why = 'the link has ended'; return calm(req, res, e.status || 410, 'This link has ended', 'Ask the person who sent it for a new one.'); }
    let viaHeader = await deps.link.byHeader(req, share);
    if (!viaHeader && await deps.link.open(req, res, share)) { why = null; return; }
    let sess = viaHeader ? viaHeader.sess : deps.link.session(req, share);
    if (!sess && !viaHeader) { viaHeader = await deps.link.byKey(req, share); if (viaHeader) sess = viaHeader.sess; }
    if (viaHeader && viaHeader.refusal) {
      const f = viaHeader.refusal;
      why = f.status === 429 ? 'too many wrong secrets from this address' : 'a key header with the wrong secret';
      return machineRefusal(res, f.status, f.error, f.headers);
    }
    if (!sess) return deps.link.refuse(req, res, 'This app');
    why = viaHeader ? 'a program, with the link in a header' : null;
    if (!/^\//.test(req.url)) return calm(req, res, 400, 'Bad address', 'This address is not one of this app\u2019s.');
    if (req.url.startsWith('/_chattering/')) return calm(req, res, 404, 'Not found', 'Nothing is here.');
    saw(share.id, sess.visitorId);
    if (!ownerOk(share)) return notRunning(req, res);
    if (full(share.id)) return calm(req, res, 503, 'Too busy', 'Too many connections to this app at once. Try again in a moment.', { 'Retry-After': '5' });
    const ctx = context(req, share);
    const cap = (share.maxUploadMb || LIMITS.uploadMb) * 1048576;
    const declared = req.headers['content-length'] !== undefined ? Number(req.headers['content-length']) : 0;
    if (declared > cap) return calm(req, res, 413, 'Too large to send', `This link takes up to ${share.maxUploadMb || LIMITS.uploadMb} MB at a time.`, { Connection: 'close' });

    const up = http.request({ host: share.target.host, port: share.target.port, method: req.method, path: req.url, headers: toApp(req, share, ctx), agent: false });
    let answered = false; // the gate answered itself (too large): the app's side just ends
    const close = () => { try { up.destroy(); } catch {} try { res.destroy(); } catch {} };
    const untrack = track(share.id, close);
    res.on('close', () => { untrack(); saw(share.id, sess.visitorId); if (!res.writableFinished) try { up.destroy(); } catch {} });

    // The visitor's body, as it comes: counted against the cap, never held.
    let sent = 0, idle = null;
    const armIdle = () => { clearTimeout(idle); if (!req.complete) idle = setTimeout(close, LIMITS.bodyIdleMs); };
    req.on('data', chunk => {
      if (answered) return;
      sent += chunk.length;
      if (sent > cap) {
        answered = true; clearTimeout(idle); req.pause();
        try { up.destroy(); } catch {}
        if (!res.headersSent) calm(req, res, 413, 'Too large to send', `This link takes up to ${share.maxUploadMb || LIMITS.uploadMb} MB at a time.`, { Connection: 'close' });
        else try { res.destroy(); } catch {}
        return;
      }
      armIdle();
      if (!up.write(chunk)) req.pause();
    });
    up.on('drain', () => { if (!answered) req.resume(); });
    req.on('end', () => { clearTimeout(idle); if (!answered) up.end(); });
    req.on('close', () => clearTimeout(idle));
    armIdle();

    up.on('response', upRes => {
      if (answered || res.destroyed) { upRes.destroy(); return; }
      try { res.writeHead(upRes.statusCode, upRes.statusMessage, toVisitor(upRes, share, ctx)); }
      catch { upRes.destroy(); return calm(req, res, 502, 'This app gave an answer that cannot be passed on', 'Try again in a moment.'); }
      // Headers now, even before a body: a stream that waits says so at once.
      res.flushHeaders();
      pipeline(upRes, res, e => { if (e) try { res.destroy(); } catch {} });
    });
    up.on('error', () => {
      clearTimeout(idle);
      if (answered) return;
      if (!res.headersSent) notRunning(req, res); else try { res.destroy(); } catch {}
    });
  }

  async function upgrade(req, socket, head, share) {
    socket.on('error', () => {});
    const refuse = (status, text) => deps.refuseUpgrade(socket, status, String(text || 'Refused').replace(/[^\x20-\x7e]/g, '').slice(0, 60) || 'Refused');
    try { await deps.resolve(share); } catch { return refuse(410, 'Gone'); }
    const ctx = context(req, share);
    // A program's socket, with the link in its header: a browser's page
    // cannot add that header to a socket, so it carries no cookie risk.
    let viaHeader = await deps.link.byHeader(req, share);
    let sess = viaHeader ? viaHeader.sess : deps.link.session(req, share);
    if (!sess && !viaHeader) { viaHeader = await deps.link.byKey(req, share); if (viaHeader) sess = viaHeader.sess; }
    if (viaHeader && viaHeader.refusal) { trace(share.id, req, viaHeader.refusal.status, 'socket: a key header with the wrong secret', 0); return refuse(viaHeader.refusal.status, viaHeader.refusal.status === 429 ? 'Too Many Requests' : 'Forbidden'); }
    // A page of another site cannot open the app's sockets with the visitor's cookie.
    if (!viaHeader && String(req.headers.origin || '') !== (ctx.secure ? 'https://' : 'http://') + ctx.host) { trace(share.id, req, 403, 'socket: not from this address\u2019s own page', 0); return refuse(403, 'Forbidden'); }
    if (!sess) { trace(share.id, req, 401, 'socket: no link', 0); return refuse(401, 'Unauthorized'); }
    if (viaHeader) trace(share.id, req, 101, 'socket: a program, with the link in a header', 0);
    if (String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !/^\//.test(req.url) || req.url.startsWith('/_chattering/')) return refuse(400, 'Bad Request');
    if (!ownerOk(share)) return refuse(502, 'Bad Gateway');
    if (full(share.id)) return refuse(503, 'Service Unavailable');
    saw(share.id, sess.visitorId);
    const headers = toApp(req, share, ctx);
    headers.connection = 'Upgrade'; headers.upgrade = req.headers.upgrade;
    const up = http.request({ host: share.target.host, port: share.target.port, method: 'GET', path: req.url, headers, agent: false });
    let settled = false, upSock = null;
    const close = () => { try { up.destroy(); } catch {} try { upSock && upSock.destroy(); } catch {} try { socket.destroy(); } catch {} };
    const untrack = track(share.id, close);
    socket.on('close', () => { untrack(); saw(share.id, sess.visitorId); if (!settled) try { up.destroy(); } catch {} });
    up.on('upgrade', (upRes, s, upHead) => {
      settled = true; upSock = s;
      if (socket.destroyed) return s.destroy();
      const h = toVisitor(upRes, share, ctx, { keepUpgrade: true });
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [k, v] of Object.entries(h)) for (const one of [].concat(v)) lines.push(k + ': ' + one);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) s.write(head);
      try { s.setNoDelay(true); } catch {}
      s.on('error', () => {});
      s.pipe(socket); socket.pipe(s);
      s.on('close', close); socket.on('close', close);
    });
    up.on('response', upRes => { settled = true; upRes.resume(); refuse(upRes.statusCode, upRes.statusMessage); });
    up.on('error', () => { if (!settled) { settled = true; refuse(502, 'Bad Gateway'); } });
    up.end();
  }

  // Requests the owner may look at (memory only, the last TRACE_MAX per
  // share): when, from where, what (method and path, never the query or a
  // body), the names of the credential headers it carried (never their
  // values), its program's name (User-Agent), the answer and why.
  const traces = new Map();
  function trace(id, req, status, why, ms) {
    const list = traces.get(id) || [];
    const u = String(req.url || '').split('?')[0].slice(0, 120);
    const creds = ['x-chattering-link', ...KEY_HEADERS, 'cookie'].filter(h => req.headers[h] !== undefined);
    list.push({ at: now(), ip: visitorIp(req), method: req.method, path: u, status, why, ms, headers: creds, agent: String(req.headers['user-agent'] || '').slice(0, 80) });
    if (list.length > TRACE_MAX) list.splice(0, list.length - TRACE_MAX);
    traces.set(id, list);
  }
  const recent = id => (traces.get(id) || []).slice().reverse();
  // Turned off, expired, or its link replaced: what is open now closes.
  function close(id) {
    let n = 0;
    for (const c of [...(open.get(id) || [])]) { try { c(); n++; } catch {} }
    open.delete(id);
    return n;
  }
  function liveCount(id) { return (open.get(id) || new Set()).size; }
  // People on it now: seen in the last two minutes, or with something open.
  function people(id) {
    const m = seen.get(id);
    if (!m) return 0;
    const cut = now() - LIMITS.peopleMs;
    for (const [v, at] of m) if (at < cut) m.delete(v);
    if (!m.size) seen.delete(id);
    return m.size;
  }
  async function sweep() {
    for (const id of [...open.keys()]) {
      const s = deps.store.active(id);
      if (!s) { close(id); continue; }
      try { await deps.resolve(s); } catch { close(id); }
    }
  }
  return { handle, upgrade, close, liveCount, people, sweep, ownerOk, recent };
}

module.exports = {
  createAppGate, parseTarget, cleanForName, cleanIdentityHeader, cleanStartPath, cleanUploadMb, checkTarget, probe,
  listenersOn, ownSocketInodes, accountUid, accountName, toApp, toVisitor, cleanSetCookie, withoutOurCookies, LIMITS, CHATTERING_DEFAULT_PORTS,
};
