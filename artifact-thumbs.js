'use strict';
// artifact-thumbs.js — Content-addressed, multi-engine visual thumbnail pipeline
// for the Artifact Gallery (design/67, design/106).
//
// Each artifact kind uses the fastest appropriate renderer:
//   - image / svg / pdf / video  → actor.op('artifact.thumb', ...) (runs as the owner/requester)
//   - markdown (with heroImage)  → actor.op('artifact.thumb', heroImage)
//   - web / slides / widget      → single warm pooled headless Chromium worker over
//                                  Node 22 built-in WebSocket CDP, loading ONLY the
//                                  sandboxed preview-origin capability URL (which
//                                  re-checks auth and reads files via viewerIo).
//
// All generated thumbnails live under ~/.cache/chattering/artifact-thumbs/<account>/
// (hub-own derived cache), keyed by content hash so unchanged artifacts are never
// re-rendered and browsers cache them immutably.

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { spawn } = require('node:child_process');

const IDLE_SHUTDOWN_MS = 60_000;
const PAGE_LOAD_MAX_MS = 3_200;
const SETTLE_MS = 350;
const BLANK_RETRY_MS = 1_200;
const BLANK_WEBP_THRESHOLD = 2_200;
const HARD_JOB_TIMEOUT_MS = 9_000;
const MAX_CUSTOM_BYTES = 4 * 1024 * 1024;

// Default Chattering widget design-kit variables (dark-neutral & light-clean)
// so inline `show` widgets using MCP Apps CSS tokens render cleanly in thumbnails.
const WIDGET_THEME_CSS = `<style data-chattering-thumb-theme>:root{` +
  `--color-background-primary:#171c19;--color-background-secondary:#1f2521;--color-background-tertiary:#272e2a;` +
  `--color-text-primary:#dce3dd;--color-text-secondary:#98a29a;--color-text-tertiary:#5f6a61;` +
  `--color-text-info:#7dd492;--color-text-danger:#f79d94;--color-text-success:#7dd492;--color-text-warning:#d3ba54;` +
  `--color-border-primary:#343c36;--color-border-secondary:#4d564f;--color-ring-primary:#7dd492;` +
  `--font-sans:system-ui,-apple-system,"Segoe UI",sans-serif;--font-mono:ui-monospace,"SF Mono",Menlo,monospace;` +
  `--border-radius-sm:4px;--border-radius-md:6px;--border-radius-lg:10px;--border-radius-full:999px;` +
  `color-scheme:dark;}html,body{margin:0;padding:12px;background:var(--color-background-primary);color:var(--color-text-primary);font-family:var(--font-sans);box-sizing:border-box;overflow:hidden;}</style>`;

const safeAccount = a => String(a || 'owner').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'owner';
const sha16 = s => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 24);

// hub-own: unwrap Nix's shared agent-browser launcher script to the real Chromium binary
function unwrapAgentBrowserChromium(candidate) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile() || st.size > 4096) return candidate;
    const head = fs.readFileSync(candidate, 'utf8');
    if (!head.startsWith('#!')) return candidate;
    const direct = /AGENT_BROWSER_CHROMIUM=([^\s"']+)/.exec(head);
    if (direct && fs.existsSync(direct[1])) return direct[1];
    const execM = /exec\s+["']?([^\s"']*agent-browser[^\s"']*)["']?/.exec(head);
    if (execM && fs.existsSync(execM[1])) {
      const inner = fs.readFileSync(execM[1], 'utf8');
      const m2 = /AGENT_BROWSER_CHROMIUM=([^\s"']+)/.exec(inner);
      if (m2 && fs.existsSync(m2[1])) return m2[1];
    }
  } catch {}
  return candidate;
}

// hub-own: discover locally installed Chromium binary for preview-origin screenshots
function findChromiumBinary() {
  const candidates = [
    process.env.CHATTERING_CHROMIUM,
    process.env.CHROME_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    process.env.AGENT_BROWSER_CHROMIUM,
    process.env.CHATTERING_TEST_CHROMIUM,
    '/run/current-system/sw/bin/chromium',
    '/run/current-system/sw/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return unwrapAgentBrowserChromium(c); } catch {}
  }
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of ['chromium', 'chromium-browser', 'google-chrome']) {
    for (const dir of pathDirs) {
      const full = path.join(dir, name);
      try { if (fs.existsSync(full)) return unwrapAgentBrowserChromium(full); } catch {}
    }
  }
  return null;
}

// Minimal raw-CDP client over Node 22 built-in WebSocket (zero dependencies).
class CdpBrowser {
  constructor(profileDir) {
    this.profileDir = profileDir;
    this.proc = null;
    this.ws = null;
    this.seq = 0;
    this.pending = new Map();
    this.listeners = new Map();
    this.starting = null;
    this.idleTimer = null;
    this.busyCount = 0;
    this.binary = undefined;
  }

  available() {
    if (this.binary === undefined) this.binary = findChromiumBinary();
    return !!this.binary;
  }

  _bumpIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.busyCount <= 0 && this.proc) {
      this.idleTimer = setTimeout(() => { this.close().catch(() => {}); }, IDLE_SHUTDOWN_MS);
      if (this.idleTimer.unref) this.idleTimer.unref();
    }
  }

  // hub-own: launch isolated headless Chromium worker to render sandboxed preview-origin URLs
  async ensureConnected() {
    if (this.ws && this.ws.readyState === 1 && this.proc && !this.proc.killed) return;
    if (this.starting) return this.starting;
    this.starting = this._start().finally(() => { this.starting = null; });
    return this.starting;
  }

  // hub-own: headless browser process lifecycle and ephemeral temp profile under cacheDir
  async _start() {
    if (!this.available()) throw new Error('Chromium is not available on this host');
    await this.close();
    await fsp.mkdir(this.profileDir, { recursive: true, mode: 0o700 });
    const args = [
      '--headless=new',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--mute-audio',
      '--hide-scrollbars',
      '--remote-debugging-port=0',
      '--window-size=1280,800',
      `--user-data-dir=${this.profileDir}`,
      'about:blank',
    ];
    const proc = spawn(this.binary, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    this.proc = proc;

    const wsUrl = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Chromium startup timed out')), 12000);
      const onData = chunk => {
        buf += chunk.toString('utf8');
        const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          proc.stderr.off('data', onData);
          resolve(m[1]);
        }
      };
      proc.stderr.on('data', onData);
      proc.once('error', err => { clearTimeout(timer); reject(err); });
      proc.once('exit', code => { clearTimeout(timer); reject(new Error(`Chromium exited (${code})`)); });
    });

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timed out')), 6000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', err => { clearTimeout(timer); reject(err); }, { once: true });
    });

    this.ws = ws;
    ws.addEventListener('message', ev => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8')); } catch { return; }
      if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result || {});
        return;
      }
      if (msg.method) {
        const key = (msg.sessionId || '') + ':' + msg.method;
        const set = this.listeners.get(key);
        if (set) for (const fn of [...set]) { try { fn(msg.params || {}); } catch {} }
      }
    });
    ws.addEventListener('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('CDP socket closed'));
      this.pending.clear();
      this.listeners.clear();
      if (this.ws === ws) this.ws = null;
    });
    proc.once('exit', () => {
      if (this.proc === proc) this.proc = null;
      if (this.ws === ws) { try { ws.close(); } catch {} this.ws = null; }
    });
    this._bumpIdle();
  }

  send(method, params = {}, sessionId = undefined, timeoutMs = 6000) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.reject(new Error('CDP not connected'));
    const id = ++this.seq;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: v => { clearTimeout(timer); resolve(v); },
        reject: e => { clearTimeout(timer); reject(e); },
      });
      try { this.ws.send(JSON.stringify(payload)); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  on(sessionId, method, fn) {
    const key = (sessionId || '') + ':' + method;
    let set = this.listeners.get(key);
    if (!set) { set = new Set(); this.listeners.set(key, set); }
    set.add(fn);
    return () => { set.delete(fn); if (!set.size) this.listeners.delete(key); };
  }

  async capture({ url = null, html = null, width = 1280, height = 800, scale = 0.5 } = {}) {
    this.busyCount++;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    let contextId = null, targetId = null, sessionId = null;
    const unsubs = [];
    try {
      await this.ensureConnected();
      const ctx = await this.send('Target.createBrowserContext', { disposeOnDetach: true });
      contextId = ctx.browserContextId;
      const created = await this.send('Target.createTarget', { url: 'about:blank', browserContextId: contextId, width, height });
      targetId = created.targetId;
      const attached = await this.send('Target.attachToTarget', { targetId, flatten: true });
      sessionId = attached.sessionId;

      await this.send('Page.enable', {}, sessionId);
      await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, sessionId);
      unsubs.push(this.on(sessionId, 'Page.javascriptDialogOpening', () => {
        this.send('Page.handleJavaScriptDialog', { accept: false }, sessionId).catch(() => {});
      }));

      let loadResolve;
      const loadDone = new Promise(r => { loadResolve = r; });
      unsubs.push(this.on(sessionId, 'Page.loadEventFired', () => loadResolve('load')));

      if (url) {
        await this.send('Page.navigate', { url }, sessionId, PAGE_LOAD_MAX_MS + 1000);
      } else if (html != null) {
        const frameTree = await this.send('Page.getFrameTree', {}, sessionId);
        const frameId = frameTree && frameTree.frameTree && frameTree.frameTree.frame && frameTree.frameTree.frame.id;
        let doc = String(html);
        if (/<head[^>]*>/i.test(doc)) doc = doc.replace(/<head[^>]*>/i, m => m + WIDGET_THEME_CSS);
        else if (/<html[^>]*>/i.test(doc)) doc = doc.replace(/<html[^>]*>/i, m => m + '<head>' + WIDGET_THEME_CSS + '</head>');
        else doc = `<!doctype html><html><head><meta charset="utf-8">${WIDGET_THEME_CSS}</head><body>${doc}</body></html>`;
        await this.send('Page.setDocumentContent', { frameId, html: doc }, sessionId);
      } else {
        throw new Error('Nothing to capture');
      }

      await Promise.race([
        loadDone,
        new Promise(r => setTimeout(() => r('timeout'), PAGE_LOAD_MAX_MS)),
      ]);
      await new Promise(r => setTimeout(r, SETTLE_MS));

      const take = async () => {
        const shot = await this.send('Page.captureScreenshot', {
          format: 'webp',
          quality: 82,
          clip: { x: 0, y: 0, width, height, scale },
        }, sessionId, 5000);
        return Buffer.from(shot.data || '', 'base64');
      };

      let bytes = await take();
      // Blank-frame guard: if async charts/Canvas haven't painted yet, wait briefly and retry once.
      if (bytes.length < BLANK_WEBP_THRESHOLD) {
        await new Promise(r => setTimeout(r, BLANK_RETRY_MS));
        const retry = await take();
        if (retry.length > bytes.length) bytes = retry;
      }
      return { bytes, mime: 'image/webp' };
    } finally {
      for (const u of unsubs) { try { u(); } catch {} }
      if (targetId) await this.send('Target.closeTarget', { targetId }).catch(() => {});
      if (contextId) await this.send('Target.disposeBrowserContext', { browserContextId: contextId }).catch(() => {});
      this.busyCount = Math.max(0, this.busyCount - 1);
      this._bumpIdle();
    }
  }

  async close() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    const ws = this.ws; this.ws = null;
    if (ws) { try { ws.close(); } catch {} }
    const proc = this.proc; this.proc = null;
    if (proc && !proc.killed) {
      try { proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { if (!proc.killed) proc.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    }
  }
}

class ArtifactThumbs {
  // deps: { cacheDir, previewUrlFor(job), widgetHtmlFor(job), actorThumb(job), onReady(info) }
  constructor(deps) {
    this.cacheDir = deps.cacheDir;
    this.previewUrlFor = deps.previewUrlFor;
    this.widgetHtmlFor = deps.widgetHtmlFor;
    this.actorThumb = deps.actorThumb;
    this.onReady = deps.onReady || (() => {});
    this.browser = new CdpBrowser(path.join(this.cacheDir, '_chromium'));
    this.queue = [];           // [{ priority, key, job, resolves, rejects }]
    this.inFlight = new Map(); // cacheKey -> Promise
    this.failedAt = new Map(); // cacheKey -> ts (brief backoff so broken pages don't thrash)
    this.runningHtml = 0;
    this.runningMedia = 0;
    this.closed = false;
  }

  _extOf(mime) {
    if (mime === 'image/png') return '.png';
    if (mime === 'image/jpeg') return '.jpg';
    if (mime === 'image/svg+xml') return '.svg';
    return '.webp';
  }

  _filePath(account, hash, mime = 'image/webp', sprite = false) {
    const dir = path.join(this.cacheDir, safeAccount(account));
    const ext = sprite ? '.sprite.webp' : this._extOf(mime);
    return path.join(dir, `${hash}${ext}`);
  }

  // hub-own: read cached derived thumbnail from hub's artifact-thumbs cache
  async readCached(account, hash, { sprite = false } = {}) {
    if (!hash || !/^[a-z0-9_-]{8,64}$/i.test(hash)) return null;
    const dir = path.join(this.cacheDir, safeAccount(account));
    if (sprite) {
      const f = path.join(dir, `${hash}.sprite.webp`);
      try {
        const bytes = await fsp.readFile(f);
        return { bytes, mime: 'image/webp', file: f };
      } catch { return null; }
    }
    for (const [ext, mime] of [['.webp', 'image/webp'], ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.svg', 'image/svg+xml']]) {
      const f = path.join(dir, `${hash}${ext}`);
      try {
        const bytes = await fsp.readFile(f);
        return { bytes, mime, file: f };
      } catch {}
    }
    return null;
  }

  // hub-own: check whether a video hover sprite is cached
  hasSprite(account, hash) {
    if (!hash || !/^[a-z0-9_-]{8,64}$/i.test(hash)) return false;
    try { return fs.existsSync(path.join(this.cacheDir, safeAccount(account), `${hash}.sprite.webp`)); }
    catch { return false; }
  }

  // hub-own: atomically write derived thumbnail bytes to hub cache
  async _writeCache(account, hash, bytes, mime = 'image/webp', sprite = false) {
    const file = this._filePath(account, hash, mime, sprite);
    await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fsp.writeFile(tmp, bytes, { mode: 0o600 });
    await fsp.rename(tmp, file);
    return file;
  }

  // Save a user-captured custom cover image ("Retake cover from current view").
  async saveCustom(account, id, dataUrlOrBuf) {
    let bytes, mime = 'image/webp';
    if (Buffer.isBuffer(dataUrlOrBuf)) {
      bytes = dataUrlOrBuf;
    } else {
      const m = /^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrlOrBuf || ''));
      if (!m) throw Object.assign(new Error('Invalid cover image format'), { status: 400 });
      mime = m[1];
      bytes = Buffer.from(m[2], 'base64');
    }
    if (!bytes.length || bytes.length > MAX_CUSTOM_BYTES) {
      throw Object.assign(new Error('Cover image is empty or too large'), { status: 400 });
    }
    const hash = 'c_' + sha16(id + '|' + crypto.createHash('sha256').update(bytes).digest('hex'));
    await this._writeCache(account, hash, bytes, mime, false);
    return { thumbHash: hash, thumbMime: mime };
  }

  thumbHashFor(item) {
    const sig = item.contentSig || item.updatedAt || item.ts || '';
    const extra = item.heroImage ? ('|hero:' + item.heroImage) : '';
    return sha16(`${item.id}|${item.kind}|${sig}${extra}`);
  }

  canRender(item) {
    if (!item) return false;
    if (item.kind === 'image' || item.kind === 'svg' || item.kind === 'pdf' || item.kind === 'video' || item.kind === 'audio') return item.liveness === 'live';
    if (item.kind === 'markdown') return !!(item.heroImage && item.liveness === 'live');
    if (item.kind === 'web' || item.kind === 'slides') return item.liveness !== 'missing' && this.browser.available();
    if (item.kind === 'widget') return this.browser.available();
    return false;
  }

  isHtmlKind(kind) {
    return kind === 'web' || kind === 'slides' || kind === 'widget';
  }

  // Queue or join thumbnail generation for an artifact.
  // Returns a promise resolving to { thumbHash, thumbMime, hasSprite } or null if skipped.
  enqueue(job, { priority = 1, force = false } = {}) {
    if (this.closed || !job || !job.id) return Promise.resolve(null);
    const account = safeAccount(job.account);
    const hash = job.thumbHash || this.thumbHashFor(job);
    const key = `${account}|${hash}`;
    if (!force) {
      const lastFail = this.failedAt.get(key);
      if (lastFail && Date.now() - lastFail < 5 * 60_000) return Promise.resolve(null);
    } else {
      this.failedAt.delete(key);
    }

    if (this.inFlight.has(key)) return this.inFlight.get(key);

    const existing = this.queue.find(q => q.key === key);
    if (existing) {
      if (priority < existing.priority) {
        existing.priority = priority;
        this.queue.sort((a, b) => a.priority - b.priority);
      }
      return existing.promise;
    }

    let resolveFn, rejectFn;
    const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
    const entry = { priority, key, account, hash, job: { ...job, account, thumbHash: hash, force }, resolve: resolveFn, reject: rejectFn, promise };
    this.queue.push(entry);
    this.queue.sort((a, b) => a.priority - b.priority);
    // Keep queue bounded so massive backfills never grow unbounded.
    if (this.queue.length > 240) {
      const dropped = this.queue.pop();
      if (dropped) dropped.resolve(null);
    }
    this._pump();
    return promise;
  }

  _pump() {
    if (this.closed) return;
    for (let i = 0; i < this.queue.length; i++) {
      const item = this.queue[i];
      const html = this.isHtmlKind(item.job.kind);
      if (html && this.runningHtml >= 1) continue;
      if (!html && this.runningMedia >= 2) continue;
      this.queue.splice(i, 1);
      i--;
      if (html) this.runningHtml++; else this.runningMedia++;
      const p = this._runOne(item).finally(() => {
        this.inFlight.delete(item.key);
        if (html) this.runningHtml--; else this.runningMedia--;
        setImmediate(() => this._pump());
      });
      this.inFlight.set(item.key, p);
    }
  }

  async _runOne(entry) {
    const { account, hash, job } = entry;
    try {
      if (!job.force) {
        const cached = await this.readCached(account, hash);
        if (cached) {
          const out = { id: job.id, thumbHash: hash, thumbMime: cached.mime, hasSprite: this.hasSprite(account, hash), project: job.project || '' };
          entry.resolve(out);
          return out;
        }
      }

      const work = (async () => {
        if (job.kind === 'web' || job.kind === 'slides') {
          const url = await this.previewUrlFor(job);
          if (!url) throw new Error('No preview URL available');
          return this.browser.capture({ url });
        }
        if (job.kind === 'widget') {
          const html = await this.widgetHtmlFor(job);
          if (!html) throw new Error('No widget HTML available');
          return this.browser.capture({ html, width: 640, height: 400, scale: 1 });
        }
        return this.actorThumb(job);
      })();

      const result = await Promise.race([
        work,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Thumbnail generation timed out')), HARD_JOB_TIMEOUT_MS)),
      ]);

      if (!result || !Buffer.isBuffer(result.bytes) || result.bytes.length < 16) {
        throw new Error('Empty thumbnail output');
      }
      const mime = result.mime || 'image/webp';
      await this._writeCache(account, hash, result.bytes, mime, false);
      let hasSprite = false;
      if (Buffer.isBuffer(result.spriteBytes) && result.spriteBytes.length > 32) {
        await this._writeCache(account, hash, result.spriteBytes, 'image/webp', true);
        hasSprite = true;
      }
      const out = {
        id: job.id,
        thumbHash: hash,
        thumbMime: mime,
        hasSprite,
        durationSec: result.durationSec || 0,
        project: job.project || '',
        key: job.convKey || '',
        path: job.path || '',
      };
      this.failedAt.delete(entry.key);
      try { this.onReady(out); } catch {}
      entry.resolve(out);
      return out;
    } catch {
      this.failedAt.set(entry.key, Date.now());
      entry.resolve(null);
      return null;
    }
  }

  async close() {
    this.closed = true;
    while (this.queue.length) {
      const q = this.queue.pop();
      q.resolve(null);
    }
    await this.browser.close();
  }
}

module.exports = { ArtifactThumbs, CdpBrowser, findChromiumBinary, sha16 };
