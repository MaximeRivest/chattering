'use strict';
// account-host.js — runs AS a person's account (design/105) and does the
// file work this server needs done for them: writing a fork into their
// conversation folder, and the files Chattering shows and saves for them.
// The server asks over the IPC channel; every operation runs with the
// account's own rights, so Linux answers whether they may, as it would for
// any program they run. Nothing here decides who may do what.
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

const MAX_READ = 16 * 1024 * 1024;

function typeOf(st) { return st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other'; }
function statView(st) {
  return { type: typeOf(st), size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, mode: st.mode, uid: st.uid, gid: st.gid, ino: st.ino, dev: st.dev };
}
const abs = p => {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw Object.assign(new Error('an absolute path is needed'), { code: 'EINVAL' });
  return path.resolve(p);
};

const OPS = {
  async stat(p) { return statView(await fsp.stat(abs(p))); },
  async lstat(p) { return statView(await fsp.lstat(abs(p))); },
  async realpath(p) { return fsp.realpath(abs(p)); },
  async access(p, mode = fs.constants.R_OK) { await fsp.access(abs(p), mode); return true; },
  async readdir(p) {
    const entries = await fsp.readdir(abs(p), { withFileTypes: true });
    return entries.map(e => ({ name: e.name, type: e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other' }));
  },
  // A slice of a file: bytes (a Buffer) or text. Never more than MAX_READ.
  // `noFollow: true` opens with O_NOFOLLOW so a symlink cannot redirect a read.
  async read(p, { start = 0, length = MAX_READ, encoding = null, noFollow = false } = {}) {
    const flags = fs.constants.O_RDONLY | (noFollow && fs.constants.O_NOFOLLOW ? fs.constants.O_NOFOLLOW : 0);
    const fh = await fsp.open(abs(p), flags);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
      const want = Math.max(0, Math.min(length, MAX_READ, st.size - start));
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) { const { bytesRead } = await fh.read(buf, got, want - got, start + got); if (!bytesRead) break; got += bytesRead; }
      const out = buf.subarray(0, got);
      return { data: encoding ? out.toString(encoding) : out, size: st.size, mtimeMs: st.mtimeMs };
    } finally { await fh.close(); }
  },
  // Whole-file write, atomic unless `exclusive` (create only, never replace).
  // `noFollow: true` refuses if the target path is a symlink (confused-deputy guard).
  // When overwriting a file owned by another account in a POSIX-ACL shared folder,
  // preserves the directory's inherited default ACL mask rather than clobbering it
  // with `chmod(tmp, st.mode)` (design/105 § "Shared folders can drift").
  async write(p, data, { exclusive = false, mkdirs = false, mode, noFollow = false } = {}) {
    const file = abs(p);
    if (mkdirs) await fsp.mkdir(path.dirname(file), { recursive: true });
    let existing = null;
    try { existing = await fsp.lstat(file); } catch {}
    if (noFollow && existing && existing.isSymbolicLink()) {
      throw Object.assign(new Error('refusing to write through a symbolic link'), { code: 'ELOOP' });
    }
    const body = typeof data === 'string' ? data : Buffer.from(data);
    if (exclusive) { await fsp.writeFile(file, body, { flag: 'wx', ...(mode ? { mode } : {}) }); return true; }
    const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.chattering-' + process.pid + '-' + crypto.randomBytes(8).toString('hex'));
    await fsp.writeFile(tmp, body, { flag: 'wx', ...(mode ? { mode } : {}) });
    try {
      if (!mode && existing && !existing.isSymbolicLink()) {
        if (existing.uid === process.getuid()) {
          // Own file: preserve exact mode (e.g. 0600 private files, 0755 scripts).
          try { await fsp.chmod(tmp, existing.mode & 0o7777); } catch {}
        } else if ((existing.mode & 0o111) !== 0) {
          // Shared file owned by another account: keep the inherited ACL mask
          // (do not narrow group/mask bits), only preserve execute bits if set.
          try {
            const tmpSt = await fsp.stat(tmp);
            await fsp.chmod(tmp, (tmpSt.mode & 0o7777) | (existing.mode & 0o111));
          } catch {}
        }
      }
      if (noFollow) {
        let now = null;
        try { now = await fsp.lstat(file); } catch {}
        if (now && now.isSymbolicLink()) throw Object.assign(new Error('refusing to write through a symbolic link'), { code: 'ELOOP' });
      }
      await fsp.rename(tmp, file);
    } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
    return true;
  },
  async append(p, data) { await fsp.appendFile(abs(p), typeof data === 'string' ? data : Buffer.from(data)); return true; },
  async mkdir(p, { recursive = false } = {}) { await fsp.mkdir(abs(p), { recursive }); return true; },
  async rename(a, b) { await fsp.rename(abs(a), abs(b)); return true; },
  async rm(p, { recursive = false } = {}) { await fsp.rm(abs(p), { recursive, force: false }); return true; },
  async whoami() { return { uid: process.getuid(), gid: process.getgid(), home: process.env.HOME, pid: process.pid }; },
  // Their saved file history (the store their own agents write, in their
  // home): what Chattering shows of it, read as them. declareArtifact is the
  // one write, into that same store of theirs (the artifact tool).
  async checkpoint(method, ...args) {
    if (!CHECKPOINT_METHODS.has(method)) throw Object.assign(new Error('not a file history question: ' + method), { code: 'ENOSYS' });
    checkpointStore ||= new (require('./checkpoint-store.js').CheckpointStore)();
    return checkpointStore[method](...args);
  },
};
// Their change reviews (design/108): kept beside their saved file history
// (the same database, in their home), built and read as them.
OPS.reviews = async (method, ...args) => {
  const { ChangeReviews, REMOTE_METHODS } = require('./change-reviews.js');
  if (!REMOTE_METHODS.includes(method)) throw Object.assign(new Error('not a review operation: ' + method), { code: 'ENOSYS' });
  checkpointStore ||= new (require('./checkpoint-store.js').CheckpointStore)();
  changeReviews ||= new ChangeReviews(checkpointStore, { baseURL: process.env.CHATTERING_PORT ? 'http://127.0.0.1:' + process.env.CHATTERING_PORT : '' });
  return changeReviews[method](...args);
};
let changeReviews = null;
// What a conversation of theirs made (made.js, design/82): computed here, as
// them, from their saved file history and their disk. The server gives
// what only it knows: the conversation's agents and each one's steps.
const madeFamilies = new Map(), madeInputs = new Map();
let madeServer = { loaded: [], appRoot: null, boot: null };
OPS.made = async (key, given) => {
  await OPS.reviews('scopes', '/'); // opens their store
  madeFamilies.set(key, given.family);
  for (const [k, input] of Object.entries(given.inputs || {})) madeInputs.set(k, input);
  madeServer = { loaded: given.loaded || [], appRoot: given.appRoot || null, boot: given.boot || null };
  made ||= require('./made.js').createMade({
    service: () => changeReviews, family: async k => madeFamilies.get(k), input: async agent => madeInputs.get(agent.key) || null,
    loaded: () => new Map(madeServer.loaded), get appRoot() { return madeServer.appRoot; }, get boot() { return madeServer.boot; },
    delegationRoot: path.join(require('./platform.js').appDirs().data, 'delegations'),
  });
  try { return await made.summary(key); }
  finally { madeFamilies.delete(key); for (const a of given.family.agents || []) madeInputs.delete(a.key); }
};
let made = null;
// Every named operation (person-ops.js): the same code the hub runs for
// its own account, run here as them.
OPS.op = (name, ...args) => require('./person-ops.js').call(name, ...args);

// ---- host-pushed project file watching (design/106, design/120) ----
// Project folders in a person's home cannot be watched by an unprivileged hub.
// Watching runs here as the folder's owner (respecting .gitignore via their
// own git check-ignore, never following symlinks) and pushes debounced
// `{ type: 'watch-change', root, rel }` events back over IPC.
const WATCH_SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', '__pycache__', '.cache', '.next', '.nuxt', '.turbo', '.gradle', '.idea', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'coverage', '.tox', '.svelte-kit', 'out', 'bower_components']);
const WATCH_DIR_CAP = 2500;
const projectWatchers = new Map(); // root -> { close, count, truncated, pending }

function startProjectWatch(root) {
  const base = abs(root);
  if (projectWatchers.has(base)) return { ok: true, root: base, count: projectWatchers.get(base).count() };
  if (!fs.existsSync(base)) throw Object.assign(new Error('folder not found: ' + base), { code: 'ENOENT' });
  const watchIgnore = require('./watch-ignore.js');
  const ignored = watchIgnore.createIgnoreOracle(base);
  const watchers = new Map();
  const pending = new Map();
  let truncated = false, closed = false;
  const remove = dir => {
    for (const [d, w] of watchers) if (d === dir || d.startsWith(dir + path.sep)) { try { w.close(); } catch {} watchers.delete(d); }
  };
  const emitRel = rel => {
    if (!rel || closed || rel.split('/').some(part => WATCH_SKIP_DIRS.has(part))) return;
    if (watchIgnore.isIgnoreRulesPath(rel)) ignored.rulesChanged();
    clearTimeout(pending.get(rel));
    pending.set(rel, setTimeout(() => {
      pending.delete(rel);
      if (closed) return;
      ignored.isIgnored(rel).then(skip => {
        if (!skip && !closed && process.connected) {
          try { process.send({ type: 'watch-change', root: base, rel }); } catch {}
        }
      }).catch(() => {});
    }, 180));
  };
  const add = dir => {
    if (closed || watchers.has(dir)) return;
    if (watchers.size >= WATCH_DIR_CAP) { truncated = true; return; }
    let w;
    try {
      w = fs.watch(dir, (event, name) => {
        if (!name) return;
        const full = path.join(dir, name);
        if (WATCH_SKIP_DIRS.has(name)) return;
        emitRel(path.relative(base, full).replace(/\\/g, '/'));
        if (event !== 'rename') return;
        fs.lstat(full, (err, st) => {
          if (err) { if (watchers.has(full)) remove(full); return; }
          if (st.isDirectory()) consider(full);
        });
      });
    } catch { return; }
    w.on('error', () => remove(dir));
    watchers.set(dir, w);
    fs.readdir(dir, { withFileTypes: true }, (err, entries) => {
      if (err || closed) return;
      if (dir !== base && entries.some(e => e.name === '.git')) { remove(dir); return; }
      for (const e of entries) if (e.isDirectory() && !WATCH_SKIP_DIRS.has(e.name)) consider(path.join(dir, e.name));
    });
  };
  const consider = dir => {
    ignored.isIgnored(path.relative(base, dir).replace(/\\/g, '/') + '/').then(skip => { if (!skip && !closed) add(dir); }).catch(() => {});
  };
  add(base);
  const handle = {
    close: () => {
      closed = true;
      for (const t of pending.values()) clearTimeout(t);
      pending.clear();
      remove(base);
      ignored.close();
    },
    count: () => watchers.size,
    truncated: () => truncated,
  };
  projectWatchers.set(base, handle);
  return { ok: true, root: base, count: handle.count() };
}
function stopAllWatches() {
  for (const h of projectWatchers.values()) { try { h.close(); } catch {} }
  projectWatchers.clear();
}
OPS['watch.start'] = async root => startProjectWatch(root);
OPS['watch.stop'] = async root => {
  if (!root) { stopAllWatches(); return true; }
  const base = abs(root);
  const h = projectWatchers.get(base);
  if (h) { h.close(); projectWatchers.delete(base); }
  return true;
};
OPS['watch.status'] = async () => ({
  roots: [...projectWatchers.keys()],
  watchedDirs: [...projectWatchers.values()].reduce((n, h) => n + h.count(), 0),
});

const CHECKPOINT_METHODS = new Set(['boundariesByCalls', 'boundariesBetween', 'snapshot', 'snapshotHeads', 'blob', 'diffTrees', 'targets', 'targetVersion', 'declareArtifact']);
let checkpointStore = null;

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'shutdown') { stopAllWatches(); process.disconnect(); return; }
  const { id, op, args } = msg;
  const fn = Object.prototype.hasOwnProperty.call(OPS, op) ? OPS[op] : null;
  try {
    if (!fn) throw Object.assign(new Error('unknown operation ' + op), { code: 'ENOSYS' });
    process.send({ id, ok: true, result: await fn(...(Array.isArray(args) ? args : [])) });
  } catch (e) {
    process.send({ id, ok: false, error: { message: String(e && e.message || e), code: e && e.code || null } });
  }
});
// The server went away: so does this.
process.on('disconnect', () => { stopAllWatches(); process.exit(0); });
process.send({ type: 'ready', pid: process.pid, uid: process.getuid() });
