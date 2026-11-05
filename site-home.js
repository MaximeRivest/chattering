'use strict';
/* This computer's public address (design/92): https://<name>.<domain>, for
   shared links that open from anywhere. The home's end of anywhere/site.js.

   - One WebSocket to the relay (/site), proved with this computer's key
     (the same as the phone link's), claims the name.
   - The certificate for <name>.<domain> comes from Let's Encrypt (acme.js);
     its key is made here and never leaves. Renewed 30 days before it ends.
   - A visitor's connection arrives as a tunnel (one WebSocket per visitor
     connection) carrying their TLS bytes; TLS ends here, in this process,
     and the requests go to the handler given (the shared-links gate only:
     nothing else of Chattering answers on this address).
   - Once a day, the public certificate logs are read for this name: a
     certificate this computer did not ask for is reported, so the relay's
     operator could not get one silently.

   - Its keys can be replaced (replaceKeys) when one may have been seen:
     new certificates first, then the old ones revoked and the old account
     closed.

   File (0600): <dataDir>/site.json — the name, the ACME account key, each
   address's certificate and its key, the serials of certificates asked for
   here, and (until they are revoked) the keys being retired. */
const fs = require('fs');
const path = require('path');
const tls = require('tls');
const http = require('http');
const crypto = require('crypto');
const { Duplex } = require('stream');
const acmeLib = require('./acme.js');
const P = require('./anywhere/protocol.js');

const CONTEXT = 'chattering-site-relay/1\n';
const RENEW_MS = 30 * 24 * 3600e3;
const MAX_TUNNELS = 256;
const HIGH = 1024 * 1024, LOW = 256 * 1024;

// A WebSocket (the platform's) as a byte stream, with backpressure on send.
function wsDuplex(ws) {
  let waiter = null;
  const d = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      if (ws.readyState !== 1) return cb(new Error('tunnel closed'));
      // TLS hands over what it encrypted in one piece (a whole response);
      // the relay takes messages of 1 MB at most.
      for (let i = 0; i < chunk.length; i += 64 * 1024) ws.send(chunk.subarray(i, i + 64 * 1024));
      if (ws.bufferedAmount < HIGH) return cb();
      waiter = setInterval(() => {
        if (ws.readyState !== 1) { clearInterval(waiter); waiter = null; cb(new Error('tunnel closed')); }
        else if (ws.bufferedAmount < LOW) { clearInterval(waiter); waiter = null; cb(); }
      }, 15);
    },
    final(cb) { try { ws.close(); } catch {} cb(); },
    destroy(err, cb) { if (waiter) clearInterval(waiter); try { ws.close(); } catch {} cb(err); },
  });
  ws.binaryType = 'arraybuffer';
  ws.onmessage = e => { if (typeof e.data !== 'string') d.push(Buffer.from(e.data)); };
  ws.onclose = () => { d.push(null); setTimeout(() => d.destroy(), 0); };
  ws.onerror = () => {};
  return d;
}

function createSiteHome(opts) {
  const {
    dataDir,
    relayUrl,                       // () => https://relay…
    wanted = () => false,           // () => the owner turned it on
    desiredName = () => '',         // () => the name they chose
    homeKey,                        // async () => { homeId, spki, sign(bytes) }
    subHosts = () => [],            // () => ['game', …]: publications and running apps, each at <label>.<name>.<domain>
    handler,                        // (req, res) for visitors
    longRequest = () => false,      // (req) => true: may take longer than requestMs to arrive (a running app's upload)
    requestMs = 60000,              // a request has this long to arrive whole (headers and body)
    upgrade = (req, socket) => socket.destroy(),
    acmeDirectory = acmeLib.LETS_ENCRYPT,
    acmeCa,                         // tests: the test authority's TLS root
    ctCheck = true,
    WebSocketImpl = globalThis.WebSocket,
    fetchImpl = globalThis.fetch,
    onChange = () => {},
    log = () => {},
    heartbeatMs = 30000,
  } = opts;
  const file = path.join(dataDir, 'site.json');
  let state = load();
  let ws = null, phase = 'off', error = '', domain = '', invited = null, retry = 0, retryTimer = null, beat = null, lastHeard = 0;
  let certifying = null, secureContext = null, ctWarning = state.ctWarning || null, homeId = null;
  // Every address this computer answers: its own, and one per publication,
  // each with its own certificate (state.certs), chosen per visitor by the
  // name their TLS hello asks for.
  if (state.cert && !state.certs) { state.certs = { [state.cert.host]: state.cert }; delete state.cert; }
  state.certs = state.certs || {};
  state.certErrors = state.certErrors || {};
  const contexts = new Map();
  const RETRY_FAILED_MS = 3600e3;
  const tunnels = new Set();
  // A request has requestMs to arrive whole, as Node's requestTimeout gives,
  // except a running app's (longRequest): a large upload on a slow line may
  // take longer, and is watched for silence instead (app-proxy.js). Headers
  // always have headersTimeout. Answers are never timed: a stream may stay
  // open as long as the visitor and the app keep it.
  const server = http.createServer((req, res) => {
    if (!req.complete && !longRequest(req)) {
      const t = setTimeout(() => { if (!req.complete) { try { req.socket.destroy(); } catch {} } }, requestMs);
      if (t.unref) t.unref();
      res.once('close', () => clearTimeout(t));
    }
    handler(req, res);
  });
  server.on('upgrade', upgrade);
  server.on('clientError', (e, socket) => { try { socket.destroy(); } catch {} });
  server.headersTimeout = 20000; server.requestTimeout = 0; server.keepAliveTimeout = 30000;

  function load() {
    try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); return s && typeof s === 'object' ? s : {}; } catch { return {}; }
  }
  function save() {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
  const set = (p, why = '') => { if (phase !== p || error !== why) { phase = p; error = why; try { onChange(); } catch {} } };
  const host = () => state.name && domain ? state.name + '.' + domain : '';
  const certFor = h => (h && state.certs[h] && state.certs[h].host === h ? state.certs[h] : null);
  const subHost = label => label + '.' + host();
  function loadContext() {
    contexts.clear();
    for (const [h, c] of Object.entries(state.certs)) { try { contexts.set(h, tls.createSecureContext({ key: c.key, cert: c.cert })); } catch {} }
    secureContext = contexts.get(host()) || null;
  }
  // The addresses it should have certificates for now.
  const wantedHosts = () => (host() ? [host(), ...[...new Set(subHosts())].map(subHost)] : []);

  /* ---- the relay ---- */
  function sync() {
    if (wanted() && desiredName()) { if (!ws && !retryTimer) connect(); else if (ws && phase !== 'connecting' && state.name !== desiredName()) claim(); }
    else disconnect();
  }
  function disconnect() {
    clearTimeout(retryTimer); retryTimer = null;
    clearInterval(beat); beat = null;
    if (ws) { const w = ws; ws = null; try { w.close(); } catch {} }
    for (const t of tunnels) { try { t.destroy(); } catch {} }
    set('off');
  }
  const send = m => { try { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); } catch {} };
  async function connect() {
    let k;
    try { k = await homeKey(); } catch (e) { return failed('this computer has no key yet: ' + e.message); }
    homeId = k.homeId;
    if (ws || !wanted()) return;
    const url = String(relayUrl()).replace(/\/+$/, '').replace(/^http/, 'ws') + '/site';
    set('connecting');
    let sock;
    try { sock = new WebSocketImpl(url); } catch (e) { return failed(e.message); }
    ws = sock;
    lastHeard = Date.now();
    clearInterval(beat);
    beat = setInterval(() => {
      if (ws !== sock) return;
      if (Date.now() - lastHeard > heartbeatMs * 2.5) { ws = null; try { sock.close(); } catch {} return failed('the relay stopped answering'); }
      send({ t: 'ping' });
    }, heartbeatMs);
    if (beat.unref) beat.unref();
    sock.onopen = () => send({ t: 'home', id: k.homeId, key: P.b64u(k.spki) });
    sock.onerror = () => {};
    sock.onclose = () => { if (ws !== sock) return; ws = null; failed(phase === 'ready' ? 'the relay closed the connection' : error || 'could not reach the relay'); };
    sock.onmessage = async ev => {
      if (ws !== sock) return;
      lastHeard = Date.now();
      let m; try { m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (m.t === 'pong') return;
      if (m.t === 'challenge') return send({ t: 'proof', sig: P.b64u(await k.sign(P.toBytes(CONTEXT + m.nonce))) });
      if (m.t === 'welcome') {
        retry = 0; domain = String(m.domain || ''); invited = !!m.invited;
        if (m.name && m.name === desiredName()) { state.name = m.name; save(); return ready(); }
        return claim();
      }
      if (m.t === 'claimed') { state.name = m.name; save(); return ready(); }
      if (m.t === 'refused') return set('refused', String(m.message || 'the relay refused the name'));
      if (m.t === 'open') return openTunnel(String(m.cid || ''), String(m.ip || ''));
    };
  }
  function claim() { set('claiming'); send({ t: 'claim', name: desiredName() }); }
  function failed(why) {
    clearInterval(beat); beat = null;
    set('error', why);
    if (!wanted()) return disconnect();
    const delay = Math.min(60000, 1000 * 2 ** Math.min(retry++, 6)) * (0.7 + Math.random() * 0.6);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { retryTimer = null; if (wanted()) connect(); }, delay);
    if (retryTimer.unref) retryTimer.unref();
  }

  /* ---- the certificate ---- */
  async function ready() {
    loadContext();
    const c = certFor(host());
    if (c && c.notAfter - Date.now() > RENEW_MS) set('ready');
    else if (c) set('ready'); // still valid: serve with it while a new one comes
    await renew();
  }

  // All certificate work runs one job at a time (Let's Encrypt is asked one
  // order at a time). renew() asks for a pass over every address; asked
  // while a pass runs, another pass follows, so an address added meanwhile
  // (a new publication) is never missed. replaceKeys() queues the same way.
  //
  // `certifying` is set before any of the work can finish: the clean-up is
  // chained with .finally, which always runs later, never inside this call.
  // (It used to be cleared in a `finally` inside the async function itself,
  // which runs at once when there is nothing to do, before the assignment
  // took place; the flag then stayed set and every later pass was skipped:
  // publications never got a certificate and nothing was renewed.)
  let passWanted = false;
  const replaceWaiters = [];
  function renew() { passWanted = true; return kick(); }
  function kick() {
    if (certifying) return certifying;
    const run = (async () => {
      while (passWanted || replaceWaiters.length) {
        if (replaceWaiters.length) {
          const waiting = replaceWaiters.splice(0);
          try { const out = await replacePass(); for (const w of waiting) w.resolve(out); }
          catch (e) { for (const w of waiting) w.reject(e); }
          continue;
        }
        passWanted = false;
        await renewPass();
      }
    })();
    certifying = run
      .catch(e => log('[site] certificates: ' + ((e && e.message) || e)))
      .finally(() => {
        certifying = null;
        try { onChange(); } catch {}
        // Asked for again between the last pass and here.
        if (passWanted || replaceWaiters.length) return kick();
      });
    return certifying;
  }

  // One pass: every address that needs a certificate gets one (the
  // computer's own first, then each publication's; an address that failed
  // is tried again after an hour, never in a loop), addresses no longer
  // published lose theirs, and retired keys are finished off.
  async function renewPass() {
    for (;;) {
      if (!ws || phase === 'off' || phase === 'refused' || !host()) return;
      const due = wantedHosts().find(h => {
        const c = certFor(h), err = state.certErrors[h];
        if (err && Date.now() - err.at < RETRY_FAILED_MS && !(c && c.notAfter < Date.now() + RENEW_MS / 3)) return false;
        return !c || c.notAfter - Date.now() < RENEW_MS;
      });
      if (!due) break;
      await certify(due);
    }
    // Addresses no longer published lose their certificate (and stop renewing).
    const keep = new Set(wantedHosts());
    let dropped = false;
    for (const h of Object.keys(state.certs)) if (h.endsWith('.' + host()) && !keep.has(h)) { delete state.certs[h]; delete state.certErrors[h]; dropped = true; }
    if (dropped) { save(); loadContext(); }
    await retirePass();
  }

  const clientFor = accountKey => acmeLib.createClient({ directory: acmeDirectory, accountKey, ca: acmeCa, log });
  // A certificate for one address, under the given account; stored nowhere.
  async function issue(h, accountKey) {
    const got = await clientFor(accountKey).certify([h], { publish: async (token, keyAuth) => { send({ t: 'acme', token, keyAuth }); await new Promise(r => setTimeout(r, 300)); } });
    const serial = new crypto.X509Certificate(got.cert).serialNumber;
    return { host: h, key: got.key, cert: got.cert, notAfter: got.notAfter, notBefore: got.notBefore, serial };
  }
  // Every serial asked for here, so the certificate logs can tell ours from
  // someone else's.
  function remember(serial) {
    state.serials = [...new Set([...(state.serials || []), serial])].slice(-200);
    state.issuedSince = state.issuedSince || Date.now();
  }
  async function certify(h) {
    const main = h === host();
    if (main && !certFor(h)) set('certifying');
    try {
      if (!state.accountKey) { state.accountKey = acmeLib.newAccountKey(); save(); }
      const got = await issue(h, state.accountKey);
      state.certs[h] = got;
      delete state.certErrors[h];
      remember(got.serial);
      save();
      loadContext();
      if (main && ws) set('ready');
    } catch (e) {
      log('[site] certificate for ' + h + ': ' + e.message);
      state.certErrors[h] = { at: Date.now(), message: String(e.message || e).slice(0, 300) };
      save();
      if (main && !certFor(h)) set('error', 'Could not get a certificate for ' + h + ': ' + e.message);
    }
  }

  /* ---- replacing the keys ---- */
  // When a key may have been seen (copied, printed, leaked): a new ACME
  // account, a new certificate with a new key for every address, and only
  // then the swap, so visitors are never without a valid certificate. If
  // any address fails, nothing changes. Then the old certificates are
  // revoked ("key compromise", signed with their own keys) and the old
  // account is closed; until both are done they wait in state.retired and
  // are tried again on every pass, then forgotten (their keys with them).
  function replaceKeys() { return new Promise((resolve, reject) => { replaceWaiters.push({ resolve, reject }); kick(); }); }
  async function replacePass() {
    if (!ws || phase !== 'ready' || !host()) throw new Error('The public address is not connected; its keys can be replaced once it is.');
    const accountKey = acmeLib.newAccountKey();
    const fresh = {};
    try {
      for (const h of wantedHosts()) fresh[h] = await issue(h, accountKey);
    } catch (e) {
      // The new account holds nothing we keep: closed, best effort.
      clientFor(accountKey).deactivate().catch(() => {});
      throw new Error('Could not get new certificates, so nothing was changed: ' + e.message);
    }
    const old = { at: Date.now(), accountKey: state.accountKey || null,
      certs: Object.values(state.certs).map(c => ({ host: c.host, cert: c.cert, key: c.key, serial: c.serial, notAfter: c.notAfter })) };
    state.retired = [...(state.retired || []), old];
    state.accountKey = accountKey;
    state.certs = fresh;
    state.certErrors = {};
    for (const c of Object.values(fresh)) remember(c.serial);
    save();
    loadContext();
    log('[site] keys replaced: a new account and ' + Object.keys(fresh).length + ' new certificate(s) (' + Object.keys(fresh).join(', ') + ')');
    await retirePass();
    return { hosts: Object.keys(fresh), retiring: (state.retired || []).length };
  }
  async function retirePass() {
    const list = state.retired || [];
    if (!list.length) return;
    for (const r of list) {
      for (const c of r.certs) {
        if (c.revoked) continue;
        if (c.notAfter && c.notAfter < Date.now()) { c.revoked = 'expired'; continue; }
        try {
          // Signed with the certificate's own key: no account needed, and
          // the way "key compromise" is accepted.
          const out = await clientFor(r.accountKey || acmeLib.newAccountKey()).revoke(c.cert, { certKey: c.key, reason: acmeLib.REVOKE.keyCompromise });
          c.revoked = out.already ? 'already' : 'revoked';
          if (out.already) log('[site] certificate ' + c.serial + ' was already revoked');
        } catch (e) { r.error = 'revoking ' + c.serial + ': ' + e.message; log('[site] ' + r.error); }
      }
      if (!r.accountKey) r.closed = true;
      else if (!r.closed && r.certs.every(c => c.revoked)) {
        try { await clientFor(r.accountKey).deactivate(); r.closed = true; }
        catch (e) { r.error = 'closing the old account: ' + e.message; log('[site] ' + r.error); }
      }
    }
    // Done: forgotten, old keys included.
    state.retired = list.filter(r => !(r.closed && r.certs.every(c => c.revoked)));
    if (!state.retired.length) delete state.retired;
    save();
  }
  // Publications changed: get the new addresses' certificates, drop the old.
  function hostsChanged() { if (phase === 'ready' || phase === 'certifying') renew(); }
  const renewTimer = setInterval(() => { if (phase === 'ready') renew(); }, 12 * 3600e3);
  renewTimer.unref();

  // Certificate Transparency: every certificate for the name, from crt.sh;
  // one issued since we started that we did not ask for is reported.
  async function checkCt() {
    const h = host();
    if (!ctCheck || !h || phase !== 'ready' || !fetchImpl) return;
    try {
      // The computer's own name, and every name under it (its publications).
      const rows = [];
      for (const q of [h, '%.' + h]) {
        const r = await fetchImpl('https://crt.sh/?q=' + encodeURIComponent(q) + '&output=json&exclude=expired', { signal: AbortSignal.timeout(30000) });
        if (!r.ok) return;
        rows.push(...await r.json());
      }
      const ours = new Set((state.serials || []).map(s => s.toLowerCase().replace(/^0+/, '')));
      const since = state.issuedSince || Date.now();
      const strange = rows.filter(x => Date.parse(x.not_before + 'Z') >= since - 3600e3 && !ours.has(String(x.serial_number || '').toLowerCase().replace(/^0+/, '')));
      const next = strange.length ? { at: Date.now(), count: strange.length, issuer: strange[0].issuer_name, notBefore: strange[0].not_before, id: strange[0].id } : null;
      if (JSON.stringify(next) !== JSON.stringify(ctWarning)) { ctWarning = next; state.ctWarning = next; save(); try { onChange(); } catch {} }
    } catch {}
  }
  const ctTimer = setInterval(checkCt, 24 * 3600e3);
  ctTimer.unref();
  setTimeout(checkCt, 5 * 60e3).unref();

  /* ---- a visitor ---- */
  function openTunnel(cid, ip) {
    if (!/^[A-Za-z0-9_-]{24}$/.test(cid) || !secureContext || tunnels.size >= MAX_TUNNELS) return;
    const url = String(relayUrl()).replace(/\/+$/, '').replace(/^http/, 'ws') + '/site/tunnel?cid=' + cid;
    let sock;
    try { sock = new WebSocketImpl(url); } catch { return; }
    const duplex = wsDuplex(sock);
    tunnels.add(duplex);
    duplex.on('close', () => tunnels.delete(duplex));
    duplex.on('error', () => {});
    sock.onopen = () => {
      const t = new tls.TLSSocket(duplex, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'],
        // Only a name this computer holds a certificate for. Any other name
        // (a publication whose certificate is still on its way) gets no
        // certificate rather than the wrong one: a browser then says it
        // cannot connect, not that someone may be posing as the site.
        SNICallback: (name, cb) => { const c = contexts.get(String(name).toLowerCase()); cb(c ? null : new Error('no certificate for ' + name), c || undefined); } });
      t.visitorIp = ip.slice(0, 64);
      t.on('error', () => { try { duplex.destroy(); } catch {} });
      t.on('close', () => { try { duplex.destroy(); } catch {} });
      server.emit('connection', t);
    };
  }

  function status() {
    const c = certFor(host());
    return { phase, error, name: state.name || '', wantedName: desiredName(), domain, url: host() && phase === 'ready' && c ? 'https://' + host() : '',
      invited, homeId, certificate: c ? { notAfter: c.notAfter, notBefore: c.notBefore } : null, visitors: tunnels.size, ctWarning, retiring: (state.retired || []).length,
      hosts: Object.fromEntries(wantedHosts().filter(x => x !== host()).map(x => [x, certFor(x) ? { ready: true, notAfter: certFor(x).notAfter } : { ready: false, error: state.certErrors[x] ? state.certErrors[x].message : null }])) };
  }
  function stop() { clearInterval(renewTimer); clearInterval(ctTimer); disconnect(); }
  loadContext();
  // The address of a publication, when its certificate is here.
  function hostUrl(label) { const h = host() && subHost(label); return h && phase === 'ready' && certFor(h) ? 'https://' + h : ''; }
  return { sync, status, stop, renew, replaceKeys, checkCt, hostsChanged, hostUrl, _server: server };
}

module.exports = { createSiteHome, wsDuplex };
