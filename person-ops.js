'use strict';
// person-ops.js — the operations Chattering performs on someone's files and
// programs (design/106). One table, one code path for everyone: the hub runs
// it in its own process for its own account, and each person's host
// (account-host.js) runs the very same functions as them, so Linux decides
// what the operation may touch. Whole operations cross the boundary (run
// git, list a folder, save a note), never single system calls: a remote
// call is not a local one (it can be slow or fail half-way), and an
// operation is something one can name, audit and test.
//
// Every operation takes plain data and returns plain data (structured
// clone: Buffers, Maps and Dates survive). Paths must be absolute.
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');

const abs = p => {
  if (typeof p !== 'string' || !path.isAbsolute(p) || p.includes('\0')) throw Object.assign(new Error('an absolute path is needed'), { code: 'EINVAL' });
  return path.resolve(p);
};

// A program's output. Never a shell: file and arguments as given.
function run(file, args, { cwd, input = null, timeout = 30000, maxBuffer = 32 * 1024 * 1024, encoding = 'utf8', env = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args.map(String), { cwd: cwd ? abs(cwd) : undefined, timeout, maxBuffer, encoding: encoding === 'buffer' ? 'buffer' : 'utf8', windowsHide: true, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (error, stdout, stderr) => {
        if (error) return reject(Object.assign(new Error(String(stderr || error.message).trim() || error.message), { code: error.code, exitCode: typeof error.code === 'number' ? error.code : null }));
        resolve(stdout);
      });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

// rat's plot folder for this account (rat writes plots and displays there).
const ratPlotDir = () => path.join(process.env.XDG_CACHE_HOME || path.join(require('os').homedir(), '.cache'), 'rat', 'plots');
async function ratOutput(p, ext) {
  const file = await fsp.realpath(abs(p)).catch(() => null);
  const dir = await fsp.realpath(ratPlotDir()).catch(() => null);
  if (!file || !dir || !file.startsWith(dir + path.sep) || path.extname(file).toLowerCase() !== ext) throw Object.assign(new Error('not a plot made by a rat kernel on this machine'), { status: 404 });
  return file;
}

let folderIndex = null;
// The agents whose conversations are read in their own formats (design/108).
const AGENT_READERS = {
  codex: () => { const t = require('./harness/codex-transcript.js'); return { parse: t.parseCodexRollout, image: t.codexImageAt }; },
  // Antigravity: its database, and the pictures its steps looked at (files
  // beside it, design/115; "media:<n>" names one of those).
  agy: () => {
    const t = require('./harness/agy-transcript.js'), media = require('./harness/agy-media.js'), live = require('./harness/agy-live.js');
    return {
      parse: (file, opts = {}) => {
        const parsed = t.parseAgyConversation(file, { ...opts, media: media.mediaOf(file) });
        const sid = parsed && parsed.meta && parsed.meta.sessionId;
        if (sid && /^[0-9a-f-]{36}$/i.test(sid)) {
          let hook = null;
          const stateRoot = process.env.XDG_STATE_HOME && path.isAbsolute(process.env.XDG_STATE_HOME)
            ? process.env.XDG_STATE_HOME
            : path.join(require('os').homedir(), '.local', 'state');
          try { hook = JSON.parse(fs.readFileSync(path.join(stateRoot, 'chattering', 'agy-live', sid + '.json'), 'utf8')); } catch {}
          if (hook) {
            for (const m of parsed.messages || []) {
              if (m.role !== 'assistant' || m.model) continue;
              const idx = /^s(\d+)$/.exec(String(m.eid || ''));
              const model = idx ? live.modelOfStep(hook, Number(idx[1])) : null;
              if (model) m.model = model;
            }
            if (parsed.meta.ctx && !parsed.meta.ctx.model && hook.model) parsed.meta.ctx.model = hook.model;
            if (hook.phase === 'idle' && hook.stop) {
              parsed.meta.agy = { ...(parsed.meta.agy || {}), hookStop: hook.stop };
            }
          }
        }
        return parsed;
      },
      image: (file, entry, at) => { const m = /^media:(\d+)$/.exec(String(at)); return m ? media.mediaAt(file, entry, m[1]) : t.agyImageAt(file, entry, at); },
    };
  },
  muse: () => { const t = require('./harness/muse-transcript.js'); return { parse: t.parseMuseSession, image: null }; },
};
const agentReader = harness => {
  const make = Object.prototype.hasOwnProperty.call(AGENT_READERS, harness) ? AGENT_READERS[harness] : null;
  if (!make) throw Object.assign(new Error('no reader for ' + harness), { code: 'EINVAL' });
  return make();
};
// This account's Claude subscriptions (its own home's folders).
const claudeAccounts = () => require('./claude-accounts.js').createClaudeAccounts();
const guestHost = () => require('./harness/guest-host.js');
const agyHost = () => require('./harness/agy-host.js');
const singleTurn = () => require('./harness/single-turn.js');
const googleCloud = () => require('./google-cloud-host.js');
const OPS = {
  // ---- agents' own conversation files (design/108) ----
  // Codex, Antigravity and Muse Code conversations, read in their own
  // formats as the account that keeps them: an Antigravity database is
  // readable only by its owner once its program has closed it, and a reader
  // that follows a reference of the file (a Codex fork's parent) must reach
  // only what this account may.
  // A picture for an agent's own program to paste (design/115,
  // harness/terminal/clipboard/clip.sh): its bytes in `file`, its type in
  // `file`.type, readable by this account only. data null: taken away.
  // 'agent.paste.waiting': still there (the program has not asked for it).
  'agent.paste': async (file, data, mime) => {
    const f = abs(file);
    if (!/\.paste$/.test(f)) throw Object.assign(new Error('not a paste file'), { code: 'EINVAL' });
    if (data == null) { await fsp.rm(f, { force: true }); await fsp.rm(f + '.type', { force: true }); return false; }
    if (!/^image\/(png|jpeg|gif|webp)$/.test(String(mime))) throw Object.assign(new Error('not a picture this program takes'), { code: 'EINVAL' });
    await fsp.mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
    await fsp.writeFile(f + '.type', String(mime) + '\n', { mode: 0o600 });
    const tmp = f + '.' + process.pid + '.tmp';
    await fsp.writeFile(tmp, Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'base64'), { mode: 0o600 });
    await fsp.rename(tmp, f);
    return true;
  },
  'agent.paste.waiting': async file => { try { await fsp.access(abs(file)); return true; } catch { return false; } },
  // What the program is doing now: its newest step, still being written
  // (design/115). Antigravity only; cheap whatever the conversation's length.
  'agent.live': (harness, file, liveDir = null, pid = null) => {
    if (harness !== 'agy') throw Object.assign(new Error('no live reader for ' + harness), { code: 'EINVAL' });
    if (liveDir || pid) return agyHost().liveWithHook(abs(file), liveDir ? abs(liveDir) : null, pid || null);
    return require('./harness/agy-transcript.js').liveStep(abs(file));
  },
  'agent.diffs': (harness, file, opts = {}) => {
    if (harness !== 'agy') throw Object.assign(new Error('no diff reader for ' + harness), { code: 'EINVAL' });
    return require('./harness/agy-diffs.js').agyEditOps(abs(file), { cwd: opts && typeof opts.cwd === 'string' ? opts.cwd : null });
  },
  'agent.tools': (harness, file) => {
    if (harness !== 'agy') throw Object.assign(new Error('no tool-list reader for ' + harness), { code: 'EINVAL' });
    return require('./harness/agy-diffs.js').agyToolList(abs(file)).tools;
  },
  'agent.transcript': async (harness, file, opts = {}) => agentReader(harness).parse(abs(file), { mtimeMs: opts && Number.isFinite(opts.mtimeMs) ? opts.mtimeMs : null }),
  // The arguments of one tool call, whole: a widget's page (design/87).
  'agent.toolArgs': (harness, file, entry, callId) => {
    if (harness !== 'agy') throw Object.assign(new Error('no tool reader for ' + harness), { code: 'EINVAL' });
    return require('./harness/agy-transcript.js').agyToolArgs(abs(file), entry, callId);
  },
  // Hosted Antigravity menus and turns, run as this account (harness/agy-host.js).
  'agy.menus': spec => agyHost().menus(spec || {}),
  'agy.run.start': spec => agyHost().start(spec || {}),
  'agy.run.read': (id, from) => agyHost().read(id, from),
  'agy.run.stop': id => agyHost().stop(id),
  // Single-turn, tool-less, ephemeral model calls through native agent
  // harnesses (agy, claude, codex), run as this account (harness/single-turn.js).
  'model.turn.start': spec => singleTurn().start(spec || {}),
  'model.turn.read': (id, from) => singleTurn().read(id, from),
  'model.turn.stop': id => singleTurn().stop(id),
  // What Chattering keeps in this account's Antigravity settings (design/87,
  // harness/agy-instructions.js): named hook groups in hooks.json, named MCP
  // servers in mcp_config.json; everything else there stays as it is. A
  // file that is not readable JSON is left alone, and said.
  // spec: { hooks: { name: group }, mcp: { name: server } }.
  'agy.settings': async (spec = {}) => {
    const dir = path.join(require('os').homedir(), '.gemini', 'config');
    const problems = [];
    const merge = async (name, put) => {
      const file = path.join(dir, name);
      let data = {};
      try { const text = await fsp.readFile(file, 'utf8'); data = text.trim() ? JSON.parse(text) : {}; }
      catch (e) { if (e.code !== 'ENOENT') { problems.push('~/.gemini/config/' + name + ' is not readable JSON (' + e.message + '): Chattering\u2019s entries were not added.'); return; } }
      if (!data || typeof data !== 'object' || Array.isArray(data)) { problems.push('~/.gemini/config/' + name + ' is not a JSON object: Chattering\u2019s entries were not added.'); return; }
      const next = put(data);
      if (JSON.stringify(next) === JSON.stringify(data)) return;
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = file + '.' + process.pid + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      await fsp.rename(tmp, file);
    };
    if (spec.hooks && typeof spec.hooks === 'object') await merge('hooks.json', data => ({ ...data, ...spec.hooks }));
    if (spec.mcp && typeof spec.mcp === 'object') await merge('mcp_config.json', data => ({ ...data, mcpServers: { ...(data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {}), ...spec.mcp } }));
    return { ok: !problems.length, problems };
  },
  // ---- their people folder, readable here as declared (design/108) ----
  // The people folder grants the server read (an ACL, design/105), but a
  // program that creates its files 0600 and folders 0700 (Claude Code,
  // Codex) leaves the ACL's mask empty, and the grant does nothing. The
  // declared grant is put back, as them, on paths inside their own people
  // folder only; never a symlink (setfacl -P), never anything else.
  'people.keepReadable': async (root, paths, service, { recursive = false } = {}) => {
    const me = require('os').userInfo().username;
    const top = abs(root);
    if (path.basename(top) !== me || !/^[a-z_][a-z0-9_-]{0,31}$/.test(String(service || ''))) throw Object.assign(new Error('not this account\u2019s people folder'), { code: 'EPERM' });
    const inside = p => p === top || p.startsWith(top + path.sep);
    const targets = new Set();
    for (const raw of (paths || []).slice(0, 200)) {
      const p = abs(raw);
      if (!inside(p)) continue;
      // The folders between the root and the path (a program made them 0700).
      for (let d = p; inside(d); d = path.dirname(d)) { targets.add(d); if (d === top) break; }
    }
    const list = [...targets].filter(p => { try { return !fs.lstatSync(p).isSymbolicLink(); } catch { return false; } });
    if (!list.length) return 0;
    const dirs = list.filter(p => { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } });
    await run('setfacl', [...(recursive ? ['-R', '-P'] : []), '-m', `u:${service}:rX`, '--', ...list]);
    if (dirs.length) await run('setfacl', [...(recursive ? ['-R', '-P'] : []), '-d', '-m', `u:${service}:rX,u:${me}:rwX`, '--', ...dirs]);
    return list.length;
  },
  // ---- their delegated work (design/108) ----
  // Their agents' delegated workers are recorded in their own folder (their
  // Pi's default: the app data folder of their home), and run as them. Read,
  // controlled and continued here, as them; reads stay inside that folder.
  'delegation.list': (opts = {}) => require('./delegation.js').listDelegations({ ...opts, root: undefined }),
  'delegation.get': id => require('./delegation.js').getDelegation(String(id)),
  'delegation.control': (id, action) => require('./delegation.js').controlDelegation(String(id), String(action)),
  'delegation.takeover': (id, details) => require('./delegation.js').markDelegationTakeover(String(id), details || {}),
  'delegation.resume': (id, spec) => require('./delegation.js').resumeDelegation(String(id), spec || {}, { env: { ...process.env } }),
  'delegation.root': () => require('./delegation-store.js').rootPath({}),
  'delegation.readPart': async (file, limit, tail = false) => {
    const root = await fsp.realpath(require('./delegation-store.js').rootPath({}));
    const resolved = await fsp.realpath(abs(file));
    const rel = path.relative(root, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Delegation detail is outside its record directory.');
    const handle = await fsp.open(resolved, 'r');
    try {
      const size = (await handle.stat()).size, length = Math.min(size, Math.max(0, Number(limit) || 0)), buf = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buf, 0, length, tail ? Math.max(0, size - length) : 0);
      return { text: buf.subarray(0, bytesRead).toString('utf8'), truncated: size > length };
    } finally { await handle.close(); }
  },
  'delegation.lastActivity': async files => {
    let last = 0;
    for (const f of (files || []).slice(0, 4)) { try { last = Math.max(last, (await fsp.stat(abs(f))).mtimeMs); } catch {} }
    return last;
  },
  'delegation.logTail': file => require('./activity-watch.js').readTail(abs(file)),
  // ---- their Pi's project trust (design/108) ----
  // Whether this account's Pi loads a folder's own settings and plug-ins
  // (.pi/): the decision Pi's /trust saves, in their Pi folder's trust file.
  // decision: true, false, or undefined to only ask.
  'pi.trust': async (cwd, decision) => {
    const { SDK } = await require('./pisdk-runtime.js').loadSdk();
    const agentDir = require('./runtime.js').piAgentDir();
    const store = new SDK.ProjectTrustStore(agentDir);
    if (decision === true || decision === false) store.set(abs(cwd), decision);
    return { needed: SDK.hasTrustRequiringProjectResources(abs(cwd)), trusted: store.get(abs(cwd)) };
  },
  // What their subscriptions still allow (design/109): their sign-ins, read
  // by a process of their own (plan-limits-worker.js), which answers with
  // pool keys, plans and numbers, never a token. A process apiece: Pi's code
  // loads there, not into this long-lived one.
  'plan.read': async (req = {}) => {
    const r = req && typeof req === 'object' ? req : {};
    const body = JSON.stringify({ agentDir: typeof r.agentDir === 'string' && path.isAbsolute(r.agentDir) ? r.agentDir : undefined,
      want: Array.isArray(r.want) ? r.want.map(String).slice(0, 50) : null, known: r.known && typeof r.known === 'object' ? r.known : {},
      renew: Array.isArray(r.renew) ? r.renew.map(String).slice(0, 20) : [] });
    const out = await run(process.execPath, [path.join(__dirname, 'plan-limits-worker.js')], { input: body, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    const line = String(out).trim().split('\n').pop();
    const answer = JSON.parse(line || '{}');
    if (answer.error) throw new Error(answer.error);
    return answer;
  },
  // ---- their Claude subscriptions (claude-accounts.js) ----
  // A person's own Claude accounts: folders in their own home
  // (~/.claude-accounts/NAME), made, kept current and read as them. Their
  // logins never leave their home: the list says whether one is there, and
  // Claude Code itself says whose it is.
  'claude.accounts.list': () => claudeAccounts().list().map(a => ({ id: a.id, name: a.name, main: a.main, signedIn: !!a.signedIn, dir: a.dir })),
  'claude.accounts.add': name => { const a = claudeAccounts().add(String(name || '').trim().toLowerCase()); return { id: a.id, name: a.name, main: false, signedIn: !!a.signedIn, dir: a.dir }; },
  // Current links and settings before Claude Code starts as the account.
  'claude.accounts.prepare': id => {
    const A = claudeAccounts();
    if (!A.has(String(id))) throw Object.assign(new Error('no Claude account \u201c' + id + '\u201d here'), { status: 404 });
    return A.prepare(String(id));
  },
  'claude.accounts.remove': id => { claudeAccounts().remove(String(id)); return true; },
  // Who is signed in, from Claude Code (their own program, on their PATH).
  'claude.accounts.status': async (id, bin = 'claude') => {
    const A = claudeAccounts();
    if (!A.has(String(id))) throw Object.assign(new Error('no such account'), { status: 404 });
    if (typeof bin !== 'string' || !bin || bin.includes('\0')) throw new Error('bad program');
    try {
      const st = JSON.parse(await run(bin, ['auth', 'status', '--json'], { timeout: 15000, env: A.envFor(String(id)) }));
      return { email: st.email || null, plan: st.subscriptionType || null, ok: !!st.loggedIn };
    } catch { return { email: null, plan: null, ok: false }; }
  },
  // ---- other agents as answerers (design/114) ----
  // Antigravity and Muse Code answering one question without their screen,
  // on this account's own sign-in with them (harness/guest-host.js): who is
  // signed in and which models, one run (start, read its lines, stop), its
  // own record of the run read with the agent's reader, signing in.
  'guest.status': spec => guestHost().status(spec || {}),
  'guest.start': spec => guestHost().start(spec),
  'guest.read': (id, from) => guestHost().read(id, from),
  'guest.stop': id => guestHost().stop(id),
  'guest.write': (id, text) => guestHost().write(id, text),
  'guest.login': spec => guestHost().loginStart(spec || {}),
  'guest.logout': spec => guestHost().logout(spec || {}),
  'guest.accounts': () => guestHost().listAccounts(),
  'guest.account.add': name => guestHost().addAccount(String(name || '').trim().toLowerCase()),
  'guest.account.remove': name => guestHost().removeAccount(String(name || '')),
  'guest.record': async (spec = {}) => {
    const found = guestHost().recordFile(spec);
    if (!found) return null;
    const parsed = await agentReader(String(spec.harness)).parse(found.file, {});
    const ctx = parsed && parsed.meta && parsed.meta.ctx;
    return { file: found.file, messages: (parsed && parsed.messages) || [], used: ctx && Number(ctx.used) || null };
  },
  // ---- Google Cloud without a key (design/114, google-cloud-host.js) ----
  // Their own Google sign-in for Gemini on Vertex AI: who is signed in,
  // Google's own sign-in program (read and answered like guest.login), the
  // file Pi reads.
  'google.status': spec => googleCloud().status(spec || {}),
  'google.login': spec => googleCloud().loginStart(spec || {}),
  'google.connect': spec => googleCloud().connect(spec || {}),
  'google.lane': spec => googleCloud().setLane(spec || {}),
  'google.disconnect': spec => googleCloud().disconnect(spec || {}),
  // ---- their processes ----
  // A signal to one of their processes: Linux allows only their own.
  'process.signal': (pid, signal = 'SIGTERM') => {
    if (!Number.isInteger(pid) || pid <= 1) throw new Error('bad pid');
    if (!['SIGTERM', 'SIGKILL', 'SIGINT'].includes(signal)) throw new Error('bad signal');
    process.kill(pid, signal);
    return true;
  },
  // A new conversation file (a fork, a conversation moving to another
  // agent): complete before it appears, never replacing one.
  'conversation.create': async (file, text) => {
    const f = abs(file);
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await require('./session-snapshot.js').publishSession(f, String(text));
    return true;
  },
  'agent.image': async (harness, file, entry, at) => {
    const reader = agentReader(harness);
    return reader.image ? reader.image(abs(file), entry, at) : null;
  },
  // ---- files ----
  // Many paths at once (a listing of hundreds of documents is one call).
  'fs.statMany': async paths => Object.fromEntries(await Promise.all((paths || []).slice(0, 5000).map(async p => {
    try { const st = await fsp.stat(abs(p)); return [p, { type: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other', size: st.size, mtimeMs: st.mtimeMs }]; }
    catch { return [p, null]; }
  }))),
  // Which of these paths this account may read (a listing filtered to what they reach).
  'fs.readableMany': async paths => (await Promise.all((paths || []).slice(0, 5000).map(async p => {
    try { await fsp.access(abs(p), fs.constants.R_OK); return p; } catch { return null; }
  }))).filter(Boolean),
  // ---- folders (the pickers) ----
  // Every folder under this account's home, walked here and kept a while.
  'folders.items': () => {
    const lib = require('./folder-index.js'), home = require('os').homedir();
    folderIndex ||= lib.createFolderIndex({ home, exclude: [path.join(home, '.local', 'share', 'chattering'), path.join(home, '.cache')] });
    folderIndex.ensure();
    return { home, ready: !!folderIndex.ready, partial: !!folderIndex.partial, items: folderIndex.items().map(i => ({ abs: i.abs, depth: i.depth, git: !!i.git, mtimeMs: i.mtimeMs || 0 })) };
  },
  // The folders inside one folder (a typed path), with which hold a repository.
  'folders.children': async dir => {
    const ents = await fsp.readdir(abs(dir), { withFileTypes: true });
    const out = [];
    for (const e of ents) {
      let isDir = e.isDirectory();
      if (!isDir && e.isSymbolicLink()) { try { isDir = (await fsp.stat(path.join(abs(dir), e.name))).isDirectory(); } catch {} }
      if (!isDir) continue;
      let git = false; try { await fsp.stat(path.join(abs(dir), e.name, '.git')); git = true; } catch {}
      out.push({ name: e.name, git });
    }
    let selfGit = false; try { await fsp.stat(path.join(abs(dir), '.git')); selfGit = true; } catch {}
    return { children: out, selfGit };
  },
  // ---- projects ----
  // The folders inside a project, to a depth (areas): rel → { git }.
  'project.folders': async (root, { depth = 3, limit = 400, skip = [] } = {}) => {
    const found = {}, skipping = new Set(skip);
    let n = 0;
    const walk = async (dir, rel, d) => {
      if (d > depth || n >= limit) return;
      let ents = [];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (n >= limit) return;
        if (!ent.isDirectory() || ent.name.startsWith('.') || skipping.has(ent.name)) continue;
        const childRel = rel ? rel + '/' + ent.name : ent.name, full = path.join(dir, ent.name);
        let git = false; try { await fsp.stat(path.join(full, '.git')); git = true; } catch {}
        found[childRel] = { git }; n++;
        await walk(full, childRel, d + 1);
      }
    };
    await walk(abs(root), '', 1);
    return found;
  },
  // Undo a project's setup: the folder goes only while it is still as setup
  // left it (empty, or an empty repository). Answers what happened.
  'project.undoSetup': async cwd => {
    const dir = abs(cwd);
    try {
      const names = await fsp.readdir(dir);
      const git = path.join(dir, '.git');
      let gitIsSetups = false;
      if (names.length === 1 && names[0] === '.git' && (await fsp.lstat(git)).isDirectory()) {
        let packed = true; try { await fsp.stat(path.join(git, 'packed-refs')); } catch { packed = false; }
        gitIsSetups = !packed && (await fsp.readdir(path.join(git, 'refs', 'heads'))).length === 0;
      }
      if (!names.length || gitIsSetups) { await fsp.rm(dir, { recursive: true }); return { removed: true }; }
      return { removed: false, kept: 'it has files in it now' };
    } catch (e) { return e.code === 'ENOENT' ? { removed: false } : { removed: false, kept: 'it could not be checked (' + e.message + ')' }; }
  },
  // ---- notebooks (rat) ----
  // A plot or display a kernel of theirs made: only from their rat's plot
  // folder (the kernel writes there; a path elsewhere is refused).
  'rat.plot': async p => fsp.readFile(await ratOutput(p, '.png')),
  'rat.display': async p => JSON.parse(await fsp.readFile(await ratOutput(p, '.json'), 'utf8')),
  // Keep bytes with a notebook's project: <dir>/<name>, written once (same
  // content, same name). Answers the path relative to the notebook.
  'notebook.keep': async (dir, name, bytes, docDir) => {
    if (!/^[0-9a-f]{12}\.[a-z]{2,5}$/.test(name)) throw new Error('bad asset name');
    await fsp.mkdir(abs(dir), { recursive: true });
    const dest = path.join(abs(dir), name);
    try { await fsp.writeFile(dest, Buffer.from(bytes), { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return path.relative(abs(docDir), dest).split(path.sep).join('/');
  },
  'notebook.list': (root, opts) => require('./notebook-derive.js').listNotebooks(abs(root), opts),
  // ---- git: always as the repository's owner (design/106) ----
  'git.run': (root, args, opts = {}) => run('git', ['-C', abs(root), ...args], opts),
  // Who last changed one line of a file being edited (the text as typed).
  'git.blameLine': (file, text, line) => require('./live-file-services.js').blameLine(abs(file), String(text), Number(line)),
  // A picture beside a document, for the editor's rendered view.
  'files.readAsset': async (file, max) => {
    const st = await fsp.stat(abs(file));
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > max) throw new Error('asset too large');
    return fsp.readFile(abs(file));
  },
  'git.findRoot': dir => require('./gitmeta.js').findGitRoot(abs(dir)),
  'git.gitDir': root => require('./gitmeta.js').gitDirOf(abs(root)),
  'git.commonDirOf': gitDir => require('./gitmeta.js').commonDirOf(abs(gitDir)),
  'git.readHead': root => require('./gitmeta.js').readHead(abs(root)),
  'git.readRemoteUrl': (root, remote) => require('./gitmeta.js').readRemoteUrl(abs(root), remote),
  'git.listWorktrees': root => require('./gitmeta.js').listWorktrees(abs(root)),
  'git.worktreesStamp': root => require('./gitmeta.js').worktreesStamp(abs(root)),
  'git.commonDir': async root => {
    const gm = require('./gitmeta.js');
    const gitDir = await gm.gitDirOf(abs(root));
    return gm.commonDirOf(gitDir);
  },
  // Fast .gitignore-aware file enumeration for a git repo (including direct
  // depth-1 nested git repos in an umbrella workspace like ~/Projects/bigspin).
  'git.listFiles': async (root, subDir = '') => {
    const base = abs(root);
    const gm = require('./gitmeta.js');
    const gitRoot = await gm.findGitRoot(base);
    if (!gitRoot) return null;
    const target = subDir ? path.resolve(base, String(subDir)) : base;
    if (target !== base && !target.startsWith(base + path.sep)) return null;
    const args = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
    const relSub = path.relative(gitRoot, target);
    if (relSub && !relSub.startsWith('..')) args.push('--', relSub);
    const out = await run('git', ['-C', gitRoot, ...args], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
    const files = [];
    for (const f of String(out || '').split('\0')) {
      if (!f) continue;
      const full = path.join(gitRoot, f);
      if (full !== base && !full.startsWith(base + path.sep)) continue;
      files.push(path.relative(base, full).split(path.sep).join('/'));
    }
    // Also include direct nested git repos under `target` (often .gitignored by an umbrella repo).
    if (!subDir) {
      const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', '.next', '.cache', '__pycache__', '.direnv']);
      let ents = [];
      try { ents = await fsp.readdir(base, { withFileTypes: true }); } catch {}
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP.has(e.name)) continue;
        const sub = path.join(base, e.name);
        try { await fsp.stat(path.join(sub, '.git')); } catch { continue; }
        try {
          const subOut = await run('git', ['-C', sub, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 });
          const pref = e.name + '/';
          for (const f of String(subOut || '').split('\0')) {
            if (f) files.push(pref + f);
          }
        } catch {}
      }
    }
    return [...new Set(files)];
  },
  // Detailed worktree inventory for a git repository (branch, head, dirty, prunable).
  'git.worktreeStatus': async root => {
    const dir = abs(root);
    const raw = await run('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { timeout: 10000 });
    const blocks = String(raw || '').split(/\n\n+/).filter(Boolean);
    const out = [];
    for (const block of blocks) {
      const rec = { path: '', head: '', branch: null, bare: false, detached: false, prunable: false, locked: false, dirty: 0, lastTs: null };
      for (const line of block.split('\n')) {
        if (line.startsWith('worktree ')) rec.path = line.slice(9).trim();
        else if (line.startsWith('HEAD ')) rec.head = line.slice(5).trim();
        else if (line.startsWith('branch ')) rec.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
        else if (line === 'bare') rec.bare = true;
        else if (line === 'detached') rec.detached = true;
        else if (line.startsWith('prunable')) rec.prunable = true;
        else if (line.startsWith('locked')) rec.locked = true;
      }
      if (!rec.path) continue;
      rec.isMain = out.length === 0;
      if (!rec.bare && !rec.prunable) {
        try {
          const st = await run('git', ['-C', rec.path, 'status', '--porcelain=v1'], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 });
          rec.dirty = String(st || '').split('\n').filter(Boolean).length;
        } catch {}
        try {
          const ts = await run('git', ['-C', rec.path, 'log', '-1', '--format=%cI'], { timeout: 4000 });
          rec.lastTs = String(ts || '').trim() || null;
        } catch {}
      }
      out.push(rec);
    }
    return out;
  },
  // Create a new linked worktree on a new (or existing) branch.
  'git.worktreeCreate': async (first, second) => {
    const opts = typeof first === 'string' ? { repoRoot: first, ...(second || {}) } : (first || {});
    const { repoRoot, destPath, branch, baseRef = 'HEAD' } = opts;
    const root = abs(repoRoot);
    const dest = abs(destPath);
    const b = String(branch || '').trim();
    if (!b || !/^[A-Za-z0-9._/-]{1,120}$/.test(b) || b.includes('..') || b.startsWith('-')) {
      throw Object.assign(new Error('Invalid branch name.'), { status: 400 });
    }
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    // Check if branch already exists; if so check it out, else create -b from baseRef.
    let exists = false;
    try { await run('git', ['-C', root, 'show-ref', '--verify', '--quiet', 'refs/heads/' + b], { timeout: 4000 }); exists = true; } catch {}
    const args = exists
      ? ['worktree', 'add', dest, b]
      : ['worktree', 'add', '-b', b, dest, String(baseRef || 'HEAD')];
    await run('git', ['-C', root, ...args], { timeout: 30000 });
    return { ok: true, path: dest, branch: b, createdBranch: !exists };
  },
  // Safely remove a linked worktree (refuses dirty worktrees unless force=true).
  'git.worktreeRemove': async (first, second, third) => {
    const opts = typeof first === 'string'
      ? { repoRoot: first, worktreePath: second, ...(third || {}) }
      : (first || {});
    const { repoRoot, worktreePath, force = false } = opts;
    const root = abs(repoRoot);
    const wt = abs(worktreePath);
    if (path.resolve(root) === path.resolve(wt)) {
      throw Object.assign(new Error('Cannot remove the main worktree.'), { status: 400 });
    }
    const args = force ? ['worktree', 'remove', '--force', wt] : ['worktree', 'remove', wt];
    await run('git', ['-C', root, ...args], { timeout: 30000 });
    return { ok: true, removed: wt };
  },
  'git.worktreePrune': async repoRoot => {
    const root = abs(repoRoot);
    const out = await run('git', ['-C', root, 'worktree', 'prune', '-v'], { timeout: 15000 });
    return { ok: true, output: String(out || '').trim() };
  },
  // Discover polyglot sub-packages & nested git repos under a project root (for area suggestions).
  'project.packages': async (root, { depth = 3, limit = 300, skip = [] } = {}) => {
    const base = abs(root);
    const MARKERS = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'AGENTS.md', 'CLAUDE.md', 'Makefile'];
    const skipping = new Set([
      '.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target',
      '.next', '.cache', 'coverage', '.turbo', '.tox', '.mypy_cache', '.pytest_cache',
      'site-packages', '.gradle', '.idea', '.vscode', '.direnv', ...skip,
    ]);
    const found = [];
    let visited = 0;
    const walk = async (dir, rel, d) => {
      if (d > depth || visited >= limit) return;
      let ents = [];
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (visited >= limit) return;
        if (!ent.isDirectory() || ent.name.startsWith('.') || skipping.has(ent.name)) continue;
        if (ent.name.includes('automated-do-not-edit')) continue;
        visited++;
        const childRel = rel ? rel + '/' + ent.name : ent.name;
        const full = path.join(dir, ent.name);
        let childNames;
        try { childNames = new Set(await fsp.readdir(full)); } catch { continue; }
        const git = childNames.has('.git');
        const markers = MARKERS.filter(m => childNames.has(m));
        if (git || markers.length) {
          found.push({ rel: childRel, git, markers });
        }
        await walk(full, childRel, d + 1);
      }
    };
    await walk(base, '', 1);
    return found;
  },
};

// The composer's @ completion: the files of a folder of theirs, listed as them.
OPS['files.complete'] = async ({ piDir, root, cwd, query }) => {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 5000);
  try { return await require('./file-completion.js').completeFiles({ piDir: abs(piDir), root: abs(root), cwd: abs(cwd), query: String(query || ''), signal: ctl.signal }); }
  finally { clearTimeout(timer); }
};
// Their snippets and prompt templates (Pi's prompt folders: theirs, and the
// project's), listed and saved as them.
OPS['snippets.list'] = async ({ cwd = null, uses = {} } = {}) => require('./snippets.js').listSnippets({ cwd: cwd ? abs(cwd) : null, uses });
OPS['snippets.create'] = async ({ scope, cwd, ...fields }) => {
  const lib = require('./snippets.js');
  const dir = scope === 'project' ? lib.projectDirFor(abs(cwd)) : lib.GLOBAL_DIR;
  if (!dir) throw new Error('this conversation has no project folder — save it as a global snippet');
  try { return await lib.createSnippet({ dir, ...fields }); }
  catch (e) { e.code = e.code || null; if (e.code === 'EXISTS') e.message = e.message + '\u0000' + (e.path || ''); throw e; }
};
// A new note, or an empty note changing kind (ink-notes.js), made as them.
OPS['notes.create'] = async opts => require('./ink-notes.js').create({ ...opts, folder: abs(opts.folder) });
OPS['notes.convert'] = async opts => require('./ink-notes.js').convert({ ...opts, path: abs(opts.path) });
// Check and replace on the writer's account. Check the file again *after*
// writing the temporary copy: no resurrecting a note that moved or changed.
OPS['notes.save'] = async (file, text, baseSha) => {
  file = abs(file);
  const crypto = require('crypto');
  const changed = () => new Error('the note changed on disk');
  const before = await fsp.lstat(file);
  if (!before.isFile() || await fsp.realpath(file) !== file || before.size > require('./ink-notes.js').INK_EDIT_MAX) throw changed();
  await fsp.access(file, fs.constants.W_OK);
  const oldText = await fsp.readFile(file, 'utf8');
  if (crypto.createHash('sha256').update(oldText).digest('hex') !== baseSha) throw changed();
  if (oldText === text) return oldText;
  const tmp = path.join(path.dirname(file), '.ink-' + crypto.randomUUID() + '.tmp');
  const handle = await fsp.open(tmp, 'wx', 0o600);
  try {
    try { await handle.writeFile(text); await handle.chmod(before.mode & 0o777); await handle.sync(); }
    finally { await handle.close(); }
    const now = await fsp.lstat(file);
    if (now.ino !== before.ino || now.ctimeMs !== before.ctimeMs || now.size !== before.size || await fsp.realpath(file) !== file) throw changed();
    await require('./platform.js').renameRetry(tmp, file);
  } finally { await fsp.unlink(tmp).catch(() => {}); }
  return oldText;
};
// Their reading list (reading.js, design/111): the library is in their home,
// kept as them. method: one of the store's (list, get, create, put, update,
// mark, remove, restore, notesFolder); root: their library's folder.
OPS['reading'] = async (method, root, ...args) => {
  const lib = require('./reading-store.js');
  if (!lib.STORE_METHODS.includes(method)) throw Object.assign(new Error('unknown reading operation ' + method), { code: 'ENOSYS' });
  return lib.store[method](abs(root), ...args);
};
// Their meetings & voice clusters (meetings.js, design/117): kept in their own
// home folder, read and written strictly as them.
OPS['meetings'] = async (method, root, ...args) => {
  const lib = require('./meetings-store.js');
  if (!lib.STORE_METHODS.includes(method)) throw Object.assign(new Error('unknown meetings operation ' + method), { code: 'ENOSYS' });
  return lib.store[method](abs(root), ...args);
};
// Their Signals & Context ledger (signals.js, design/118): kept in their own
// home folder, read and written strictly as them.
OPS['signals'] = async (method, root, ...args) => {
  const lib = require('./signals-store.js');
  return lib.dispatch(method, abs(root), ...args);
};
// Their Autonomous Persistent Systems (systems.js, design/118): editable folders
// + runs.sqlite kept in their own home, read and written strictly as them.
OPS['systems'] = async (method, root, ...args) => {
  const lib = require('./systems-store.js');
  return lib.dispatch(method, abs(root), ...args);
};
// Their connector polls & local check probes (signal-connectors.js, design/118):
// gh CLI, IMAP, Slack, agent-browser Unix sockets, and local checks run as them.
OPS['connector'] = async (method, ...args) => {
  const lib = require('./signal-connectors.js');
  return lib.dispatch(method, ...args);
};
// The Files browser's operations in a folder of theirs, as them; what they
// delete waits in their own "recently deleted" (in their home), never in
// anyone else's. `roots`: the project's folders a restore may go back into.
let trash = null;
OPS['files.op'] = async ({ op, root, rel, to, id, project, user, roots = [] }) => {
  const ops = require('./file-ops.js');
  trash ||= ops.createTrash(path.join(require('./platform.js').appDirs().data, 'deleted-files'));
  const portable = p => p.split(path.sep).join('/');
  if (op === 'deleted') return (await trash.list(r => r.project === project)).map(r => ({ id: r.id, name: r.name, rel: r.rel || r.name, root: r.root || '', at: r.at, directory: !!r.directory, until: r.at + ops.RETAIN_MS, from: r.from }));
  if (op === 'restore') {
    const allowed = roots.map(abs);
    const out = await trash.restore(String(id || ''), async r => {
      if (r.project !== project) throw Object.assign(new Error('This deleted item is no longer kept.'), { status: 404 });
      const base = allowed.includes(r.root) ? r.root : allowed[0];
      const relTo = path.relative(base, r.from);
      if (!base || !relTo || relTo.startsWith('..') || path.isAbsolute(relTo)) throw new Error('Its folder is no longer part of this project.');
      const parent = path.resolve(base, path.dirname(relTo));
      await fsp.mkdir(parent, { recursive: true });
      const real = await fsp.realpath(parent);
      if (real !== base && !real.startsWith(base + path.sep)) throw new Error('Its folder now leads outside this project.');
      return path.join(real, r.name);
    });
    return { from: out.from, to: out.to, renamed: out.renamed, directory: out.directory, root: out.root };
  }
  const entry = await ops.entryAt(abs(root), rel);
  if (op === 'entry') return { abs: entry.abs, name: entry.name, parent: entry.parent, directory: entry.directory };
  if (op === 'rename') return ops.renameEntry(entry.root, rel, ops.checkName(to));
  if (op === 'duplicate') return ops.duplicateEntry(entry.root, rel);
  if (op === 'delete') {
    const record = await trash.put(entry.abs, { project: String(project || ''), root: entry.root, rel: portable(path.relative(entry.root, entry.abs)), user: user || null });
    return { id: record.id, from: entry.abs, directory: record.directory };
  }
  throw new Error('unknown file operation');
};

// ---- Artifact gallery inspection & thumbnailing (design/67, design/106) -----
// All reads and local media tools run as the file's owner/requester so Linux
// enforces permissions per account and the hub never touches user files directly.
const ART_EXT_KIND = {
  '.html': 'web', '.htm': 'web',
  '.svg': 'svg',
  '.pdf': 'pdf',
  '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown', '.qmd': 'markdown', '.rmd': 'markdown',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.avif': 'image', '.bmp': 'image', '.ico': 'image',
  '.mp4': 'video', '.m4v': 'video', '.webm': 'video', '.ogv': 'video', '.mov': 'video',
  '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.oga': 'audio', '.opus': 'audio', '.m4a': 'audio', '.aac': 'audio', '.flac': 'audio', '.weba': 'audio',
};

function artStripEntities(s) {
  return String(s || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { const c = Number(n); return c >= 32 && c < 0x10ffff ? String.fromCodePoint(c) : ' '; })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const c = parseInt(h, 16); return c >= 32 && c < 0x10ffff ? String.fromCodePoint(c) : ' '; });
}

function artExtractHtml(raw) {
  const src = String(raw || '').slice(0, 260000);
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const title = titleM ? artStripEntities(titleM[1]).replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  const descM = /<meta\s+[^>]*name\s*=\s*["']description["'][^>]*content\s*=\s*["']([^"']+)["']/i.exec(src)
    || /<meta\s+[^>]*content\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']description["']/i.exec(src);
  const description = descM ? artStripEntities(descM[1]).replace(/\s+/g, ' ').trim().slice(0, 260) : '';
  const headings = [];
  for (const m of src.matchAll(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const t = artStripEntities(m[2].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (t && !headings.includes(t)) { headings.push(t.slice(0, 120)); if (headings.length >= 8) break; }
  }
  const stripped = src
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  const text = artStripEntities(stripped).replace(/\s+/g, ' ').trim().slice(0, 10000);
  return { title, description, headings, text };
}

function artExtractMarkdown(raw, docAbs) {
  const src = String(raw || '').slice(0, 200000);
  const lines = src.split('\n');
  let i = 0, fmTitle = '';
  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let k = 1; k < Math.min(lines.length, 40); k++) {
      const t = lines[k].trim();
      if (t === '---' || t === '...') { i = k + 1; break; }
      const tm = /^title\s*:\s*(.+)$/i.exec(t);
      if (tm) fmTitle = tm[1].trim().replace(/^["']|["']$/g, '').slice(0, 160);
    }
  }
  let h1 = '', excerpt = '';
  const headings = [];
  let inFence = false, para = [];
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(`{3,}|~{3,})/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const hm = /^(#{1,3})\s+(.+)$/.exec(line.trim());
    if (hm) {
      const clean = hm[2].replace(/\s*#+\s*$/, '').replace(/[*_`~]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim();
      if (hm[1].length === 1 && !h1) h1 = clean.slice(0, 160);
      else if (clean && headings.length < 6) headings.push(clean.slice(0, 100));
      if (para.length && !excerpt) excerpt = para.join(' ').trim();
      para = [];
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (para.length && !excerpt) excerpt = para.join(' ').trim();
      para = [];
      continue;
    }
    if (!excerpt && !/^[|>\-+=*_#!]/.test(trimmed) && !/^<iframe/i.test(trimmed)) {
      const cleanLine = trimmed.replace(/!\[[^\]]*\]\([^)]+\)/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[*_`~]/g, '').trim();
      if (cleanLine) para.push(cleanLine);
    }
  }
  if (!excerpt && para.length) excerpt = para.join(' ').trim();
  const words = src.replace(/```[\s\S]*?```/g, ' ').split(/\s+/).filter(Boolean).length;
  // Find first local image referenced in Markdown so the doc card can display a hero preview if present.
  let heroImage = '';
  const imgM = /!\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/.exec(src) || /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/i.exec(src);
  if (imgM && imgM[1] && !/^(?:https?:|data:|blob:)/i.test(imgM[1])) {
    const relImg = imgM[1].split(/[?#]/)[0];
    if (relImg && !relImg.includes('\0') && /\.(png|jpe?g|webp|gif|svg|avif)$/i.test(relImg)) {
      const cand = path.resolve(path.dirname(docAbs), decodeURIComponent(relImg));
      if (cand.startsWith(path.dirname(docAbs) + path.sep)) {
        try { const st = fs.statSync(cand); if (st.isFile() && st.size < 25 * 1024 * 1024) heroImage = cand; } catch {}
      }
    }
  }
  const plainText = src.replace(/```[\s\S]*?```/g, ' ').replace(/[#*_`>|[\]()]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 10000);
  return {
    title: h1 || fmTitle || '',
    headings,
    excerpt: excerpt.slice(0, 260),
    words,
    readMin: Math.max(1, Math.round(words / 220)),
    heroImage: heroImage || undefined,
    text: plainText,
  };
}

function artExtractSvg(raw) {
  const src = String(raw || '').slice(0, 200000);
  const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  const title = titleM ? artStripEntities(titleM[1]).replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  const texts = [];
  for (const m of src.matchAll(/<text\b[^>]*>([\s\S]*?)<\/text>/gi)) {
    const t = artStripEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (t) texts.push(t);
    if (texts.length >= 80) break;
  }
  let width = 0, height = 0;
  const vb = /\bviewBox\s*=\s*["']\s*[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)\s*["']/i.exec(src);
  if (vb) { width = Math.round(Number(vb[1]) || 0); height = Math.round(Number(vb[2]) || 0); }
  else {
    const wm = /\bwidth\s*=\s*["']([\d.]+)/i.exec(src);
    const hm = /\bheight\s*=\s*["']([\d.]+)/i.exec(src);
    if (wm) width = Math.round(Number(wm[1]) || 0);
    if (hm) height = Math.round(Number(hm[1]) || 0);
  }
  return { title, width, height, text: texts.join(' ').slice(0, 6000) };
}

function artParseImageDimensions(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  // PNG
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && buf.length >= 30) {
      return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    }
    if (chunk === 'VP8 ' && buf.length >= 30) {
      return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    if (chunk === 'VP8L' && buf.length >= 25) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buf.length) {
      if (buf[off] !== 0xff) { off++; continue; }
      const marker = buf[off + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
      const len = buf.readUInt16BE(off + 2);
      if (len < 2) break;
      if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
        return { height: buf.readUInt16BE(off + 5), width: buf.readUInt16BE(off + 7) };
      }
      off += 2 + len;
    }
  }
  return null;
}

function artParseWavHeader(buf, fileSize = 0) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12, channels = 0, sampleRate = 0, byteRate = 0, bitsPerSample = 0, dataBytes = 0;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    const next = off + 8 + sz + (sz & 1);
    if (id === 'fmt ' && off + 24 <= buf.length && sz >= 16) {
      channels = buf.readUInt16LE(off + 10);
      sampleRate = buf.readUInt32LE(off + 12);
      byteRate = buf.readUInt32LE(off + 16);
      bitsPerSample = buf.readUInt16LE(off + 22);
    } else if (id === 'data') {
      dataBytes = sz > 0 ? sz : (fileSize > off + 8 ? fileSize - (off + 8) : 0);
      break;
    }
    if (next <= off) break;
    off = next;
  }
  if (!sampleRate || !channels) return null;
  const durationSec = byteRate > 0 && dataBytes > 0 ? Math.round(dataBytes / byteRate) : 0;
  return { sampleRate, channels, bitsPerSample, durationSec };
}

async function artReadHead(file, maxBytes = 65536) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead);
  } finally { await fh.close(); }
}

OPS['artifact.statBatch'] = async paths => {
  const list = Array.isArray(paths) ? paths.slice(0, 600) : [];
  const out = {};
  await Promise.all(list.map(async raw => {
    let p;
    try { p = abs(raw); } catch { return; }
    try {
      const st = await fsp.stat(p);
      const isDir = st.isDirectory();
      let dirKind = null, entryMtime = st.mtimeMs, entrySize = st.size;
      if (isDir) {
        const idx = await fsp.stat(path.join(p, 'index.html')).catch(() => null);
        if (idx && idx.isFile()) { dirKind = 'web'; entryMtime = Math.max(entryMtime, idx.mtimeMs); entrySize = idx.size; }
        else {
          const deck = await fsp.stat(path.join(p, 'deck.json')).catch(() => null);
          if (deck && deck.isFile()) { dirKind = 'slides'; entryMtime = Math.max(entryMtime, deck.mtimeMs); entrySize = deck.size; }
          else dirKind = 'folder';
        }
      }
      out[raw] = { exists: true, isDir, size: entrySize, mtimeMs: entryMtime, ino: st.ino, dirKind };
    } catch {
      out[raw] = { exists: false };
    }
  }));
  return out;
};

OPS['artifact.inspect'] = async (rawPath, opts = {}) => {
  const p = abs(rawPath);
  let st;
  try { st = await fsp.stat(p); } catch { return { exists: false }; }
  const isDir = st.isDirectory();
  let entryFile = p;
  let kind = null;
  if (isDir) {
    const idx = await fsp.stat(path.join(p, 'index.html')).catch(() => null);
    const deck = !idx ? await fsp.stat(path.join(p, 'deck.json')).catch(() => null) : null;
    if (idx && idx.isFile()) { kind = 'web'; entryFile = path.join(p, 'index.html'); st = idx; }
    else if (deck && deck.isFile()) { kind = 'slides'; entryFile = path.join(p, 'deck.json'); st = deck; }
    else kind = 'folder';
  } else {
    const ext = path.extname(p).toLowerCase();
    kind = ART_EXT_KIND[ext] || 'text';
  }
  const declaredType = opts && typeof opts.declaredType === 'string' && opts.declaredType !== 'auto' ? opts.declaredType : '';
  if (declaredType && ['web', 'slides', 'pdf', 'markdown', 'image', 'svg', 'video', 'audio', 'text', 'folder'].includes(declaredType)) {
    kind = declaredType;
  }
  const contentSig = `${st.size}:${Math.round(st.mtimeMs)}:${st.ino}`;
  const meta = { size: st.size, mtimeMs: st.mtimeMs };
  let text = '';

  try {
    if (kind === 'web' && !isDir || (isDir && entryFile.endsWith('index.html'))) {
      const raw = (await artReadHead(entryFile, 260000)).toString('utf8');
      const h = artExtractHtml(raw);
      if (h.title) meta.extractedTitle = h.title;
      if (h.description) meta.excerpt = h.description;
      if (h.headings.length) meta.headings = h.headings;
      text = [h.title, h.description, ...h.headings, h.text].filter(Boolean).join('\n').slice(0, 10000);
    } else if (kind === 'slides' && entryFile.endsWith('deck.json')) {
      const raw = (await artReadHead(entryFile, 200000)).toString('utf8');
      const deck = JSON.parse(raw);
      const slides = Array.isArray(deck.slides) ? deck.slides : [];
      meta.slideCount = slides.length;
      if (deck.title) meta.extractedTitle = String(deck.title).slice(0, 160);
      const titles = slides.map(s => (typeof s === 'string' ? s : s && (s.title || s.name || s.file)) || '').filter(Boolean);
      if (titles.length) meta.headings = titles.slice(0, 8);
      text = [deck.title || '', ...titles].filter(Boolean).join('\n').slice(0, 8000);
    } else if (kind === 'markdown') {
      const raw = (await artReadHead(entryFile, 200000)).toString('utf8');
      const md = artExtractMarkdown(raw, entryFile);
      if (md.title) meta.extractedTitle = md.title;
      if (md.headings.length) meta.headings = md.headings;
      if (md.excerpt) meta.excerpt = md.excerpt;
      meta.words = md.words;
      meta.readMin = md.readMin;
      if (md.heroImage) meta.heroImage = md.heroImage;
      text = [md.title, ...md.headings, md.text].filter(Boolean).join('\n').slice(0, 10000);
    } else if (kind === 'svg') {
      const raw = (await artReadHead(entryFile, 200000)).toString('utf8');
      const s = artExtractSvg(raw);
      if (s.title) meta.extractedTitle = s.title;
      if (s.width && s.height) { meta.width = s.width; meta.height = s.height; }
      text = [s.title, s.text].filter(Boolean).join('\n').slice(0, 6000);
    } else if (kind === 'image') {
      const head = await artReadHead(entryFile, 65536);
      const dims = artParseImageDimensions(head);
      if (dims && dims.width > 0 && dims.height > 0) { meta.width = dims.width; meta.height = dims.height; }
    } else if (kind === 'pdf') {
      const info = await run('pdfinfo', [entryFile], { timeout: 3000 }).catch(() => '');
      const pm = /^Pages:\s*(\d+)/mi.exec(info);
      if (pm) meta.pageCount = Number(pm[1]);
      const tm = /^Title:\s*(.+)$/mi.exec(info);
      if (tm && tm[1].trim() && tm[1].trim().toLowerCase() !== 'untitled') meta.extractedTitle = tm[1].trim().slice(0, 160);
      const txt = await run('pdftotext', ['-f', '1', '-l', '3', '-nopgbrk', entryFile, '-'], { timeout: 3500, maxBuffer: 2 * 1024 * 1024 }).catch(() => '');
      if (txt) {
        const clean = txt.replace(/\s+/g, ' ').trim();
        meta.excerpt = clean.slice(0, 240);
        text = clean.slice(0, 10000);
      }
    } else if (kind === 'video' || kind === 'audio') {
      const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,sample_rate,channels,codec_name', '-of', 'json', entryFile], { timeout: 3500 }).catch(() => '');
      if (out) {
        try {
          const parsed = JSON.parse(out);
          const dur = Number(parsed.format && parsed.format.duration);
          if (Number.isFinite(dur) && dur > 0) meta.durationSec = Math.round(dur);
          const vs = (parsed.streams || []).find(s => s && s.width && s.height);
          if (vs) { meta.width = Number(vs.width); meta.height = Number(vs.height); }
          const as = (parsed.streams || []).find(s => s && (s.sample_rate || s.channels));
          if (as) {
            const sr = Number(as.sample_rate);
            const ch = Number(as.channels);
            if (Number.isFinite(sr) && sr > 0) meta.sampleRate = sr;
            if (Number.isFinite(ch) && ch > 0) meta.channels = ch;
            if (as.codec_name) meta.codec = String(as.codec_name);
          }
        } catch {}
      }
      if (kind === 'audio' && path.extname(entryFile).toLowerCase() === '.wav' && (!meta.sampleRate || !meta.durationSec)) {
        const wav = artParseWavHeader(await artReadHead(entryFile, 4096), st.size);
        if (wav) {
          if (!meta.sampleRate && wav.sampleRate) meta.sampleRate = wav.sampleRate;
          if (!meta.channels && wav.channels) meta.channels = wav.channels;
          if (!meta.durationSec && wav.durationSec) meta.durationSec = wav.durationSec;
        }
      }
    } else if (kind === 'text' && !isDir && st.size <= 512 * 1024) {
      const raw = (await artReadHead(entryFile, 32768)).toString('utf8');
      const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
      meta.excerpt = lines.slice(0, 4).join(' ').slice(0, 240);
      text = raw.slice(0, 8000);
    } else if (kind === 'folder') {
      const names = (await fsp.readdir(p).catch(() => [])).filter(n => !n.startsWith('.')).slice(0, 40);
      meta.fileCount = names.length;
      meta.excerpt = names.slice(0, 8).join(', ');
      text = names.join(' ');
    }
  } catch {}

  return { exists: true, isDir, entryFile, kind, size: st.size, mtimeMs: st.mtimeMs, contentSig, meta, text };
};

OPS['artifact.thumb'] = async (rawPath, opts = {}) => {
  const p = abs(rawPath);
  const st = await fsp.stat(p);
  if (!st.isFile()) throw Object.assign(new Error('not a file'), { status: 400 });
  const ext = path.extname(p).toLowerCase();
  const kind = (opts && opts.kind) || ART_EXT_KIND[ext] || 'text';
  const maxW = Math.max(160, Math.min(960, Number(opts && opts.width) || 640));
  const maxH = Math.max(100, Math.min(600, Number(opts && opts.height) || 400));

  if (kind === 'image') {
    try {
      const bytes = await run('magick', [`${p}[0]`, '-auto-orient', '-thumbnail', `${maxW}x${maxH}>`, '-strip', '-quality', '82', 'webp:-'], { timeout: 10000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
      if (Buffer.isBuffer(bytes) && bytes.length > 32) return { bytes, mime: 'image/webp' };
    } catch {}
    if (st.size <= 2 * 1024 * 1024) {
      const bytes = await fsp.readFile(p);
      const mime = ext === '.png' ? 'image/png' : (ext === '.jpg' || ext === '.jpeg') ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'application/octet-stream';
      return { bytes, mime };
    }
    throw new Error('Could not build image thumbnail');
  }

  if (kind === 'svg') {
    try {
      const bytes = await run('magick', ['-background', 'none', '-density', '144', p, '-thumbnail', `${maxW}x${maxH}>`, '-quality', '84', 'webp:-'], { timeout: 10000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
      if (Buffer.isBuffer(bytes) && bytes.length > 32) return { bytes, mime: 'image/webp' };
    } catch {}
    if (st.size <= 512 * 1024) {
      return { bytes: await fsp.readFile(p), mime: 'image/svg+xml' };
    }
    throw new Error('Could not build SVG thumbnail');
  }

  if (kind === 'pdf') {
    const png = await run('pdftoppm', ['-png', '-f', '1', '-l', '1', '-singlefile', '-scale-to', String(maxW), p], { timeout: 12000, encoding: 'buffer', maxBuffer: 12 * 1024 * 1024 });
    if (!Buffer.isBuffer(png) || png.length < 32) throw new Error('pdftoppm produced no output');
    try {
      const webp = await run('magick', ['png:-', '-thumbnail', `${maxW}x${maxH}>`, '-strip', '-quality', '84', 'webp:-'], { input: png, timeout: 8000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
      if (Buffer.isBuffer(webp) && webp.length > 32) return { bytes: webp, mime: 'image/webp' };
    } catch {}
    return { bytes: png, mime: 'image/png' };
  }

  if (kind === 'video') {
    let dur = Number(opts && opts.durationSec) || 0;
    if (!dur) {
      const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', p], { timeout: 4000 }).catch(() => '');
      dur = Number(String(out || '').trim()) || 0;
    }
    const seek = dur > 2 ? Math.min(10, Math.max(0.5, dur * 0.12)).toFixed(2) : '0';
    const bytes = await run('ffmpeg', ['-v', 'error', '-ss', seek, '-i', p, '-frames:v', '1', '-vf', `scale='min(${maxW},iw)':-2`, '-f', 'image2pipe', '-vcodec', 'libwebp', '-quality', '80', '-'], { timeout: 15000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
    let spriteBytes = null;
    if (opts && opts.sprite && dur >= 3) {
      try {
        const fps = Math.max(0.05, 4 / dur).toFixed(4);
        const sb = await run('ffmpeg', ['-v', 'error', '-i', p, '-vf', `fps=${fps},scale=320:200:force_original_aspect_ratio=decrease,pad=320:200:(ow-iw)/2:(oh-ih)/2,tile=4x1`, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'libwebp', '-quality', '72', '-'], { timeout: 18000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
        if (Buffer.isBuffer(sb) && sb.length > 64) spriteBytes = sb;
      } catch {}
    }
    if (!Buffer.isBuffer(bytes) || bytes.length < 32) throw new Error('ffmpeg produced no frame');
    return { bytes, mime: 'image/webp', durationSec: dur ? Math.round(dur) : 0, ...(spriteBytes ? { spriteBytes } : {}) };
  }

  if (kind === 'audio') {
    let dur = Number(opts && opts.durationSec) || 0;
    if (!dur) {
      const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', p], { timeout: 4000 }).catch(() => '');
      dur = Number(String(out || '').trim()) || 0;
    }
    const w = Math.max(320, Math.min(640, maxW)), h = Math.max(160, Math.min(360, Math.round(w * 0.56)));
    const bytes = await run('ffmpeg', [
      '-v', 'error', '-i', p,
      '-filter_complex', `aformat=channel_layouts=mono,showwavespic=s=${w}x${h}:colors=#3d9a58:scale=sqrt`,
      '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'libwebp', '-quality', '82', '-',
    ], { timeout: 15000, encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 });
    if (!Buffer.isBuffer(bytes) || bytes.length < 32) throw new Error('ffmpeg produced no waveform');
    return { bytes, mime: 'image/webp', durationSec: dur ? Math.round(dur) : 0 };
  }

  throw Object.assign(new Error('unsupported thumbnail kind: ' + kind), { status: 400 });
};

// ---- project file watching, workspace walking & sharing (design/106, design/120) ----
const WATCH_SNAP_MAX = 2 * 1024 * 1024;
OPS['watch.snapshot'] = async rawPath => {
  const file = abs(rawPath);
  try {
    const stat = await fsp.lstat(file);
    if (stat.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!stat.isFile() || stat.size > WATCH_SNAP_MAX) {
      return { ok: false, unavailable: 'Not a text file within the 2 MiB capture limit' };
    }
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fh = await fsp.open(file, flags);
    let text;
    try { text = await fh.readFile({ encoding: 'utf8' }); }
    finally { await fh.close(); }
    const after = await fsp.lstat(file);
    if (stat.mtimeMs !== after.mtimeMs || stat.size !== after.size || stat.ino !== after.ino) {
      return { ok: false, reason: 'changing' };
    }
    if (text.includes('\0')) return { ok: false, reason: 'binary', text: null };
    return { ok: true, text, mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino };
  } catch (e) {
    return { ok: false, code: e && e.code || null, reason: e && e.message || 'error' };
  }
};

const WORKSPACE_WALK_SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', '__pycache__', '.cache',
  '.next', '.nuxt', '.turbo', '.gradle', '.idea', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'coverage', '.tox', '.svelte-kit', 'out', 'bower_components']);
OPS['project.walkFiles'] = async (rawRoot, { limit = 12000 } = {}) => {
  const root = abs(rawRoot);
  const max = Math.max(1, Math.min(25000, Number(limit) || 12000));
  const out = [];
  const walk = async dir => {
    if (out.length >= max) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    if (dir !== root && entries.some(e => e.name === '.git')) return;
    for (const e of entries) {
      if (out.length >= max) return;
      if (WORKSPACE_WALK_SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  };
  await walk(root);
  return out;
};

// Inspect POSIX ACLs of folders owned by this account (design/105, design/120).
// Under an unprivileged hub, only the folder's owner can traverse their home to
// run `getfacl` on their project folders.
OPS['shares.inspect'] = async folders => {
  const list = Array.isArray(folders) ? folders.filter(p => typeof p === 'string' && path.isAbsolute(p)).slice(0, 500) : [];
  if (!list.length) return {};
  const folderShares = require('./folder-shares.js');
  const out = {};
  for (let i = 0; i < list.length; i += 200) {
    const chunk = list.slice(i, i + 200).map(abs);
    let stdout = '';
    try { stdout = await run('getfacl', ['-p', '--', ...chunk], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 }); }
    catch (e) { stdout = ''; }
    for (const [p, acl] of folderShares.parseGetfacl(stdout)) {
      const sh = folderShares.sharingOf(acl);
      if (sh) out[p] = sh;
    }
  }
  return out;
};

// Describe a candidate start folder (stat, parentExists, CLAUDE.md/AGENTS.md)
// as the requester (design/106).
OPS['folder.describe'] = async rawPath => {
  const home = require('os').homedir();
  const s = String(rawPath || '').trim();
  const expanded = !s || s === '~' ? home : s.startsWith('~/') ? path.join(home, s.slice(2)) : s;
  const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(home, expanded);
  let exists = false, isDir = false, parentExists = false;
  try { const st = await fsp.stat(resolved); exists = true; isDir = st.isDirectory(); } catch {}
  const contextFiles = [];
  if (exists && isDir) {
    let dir = resolved;
    for (;;) {
      for (const name of ['AGENTS.md', 'CLAUDE.md']) {
        const f = path.join(dir, name);
        try { const st = await fsp.stat(f); if (st.isFile()) contextFiles.push(f); } catch {}
      }
      const parent = path.dirname(dir);
      if (parent === dir || dir === home) break;
      dir = parent;
    }
    const piDir = require('./runtime.js').piAgentDir();
    const globalAgents = path.join(piDir, 'AGENTS.md');
    try {
      if ((await fsp.stat(globalAgents)).isFile() && !contextFiles.includes(globalAgents)) contextFiles.push(globalAgents);
    } catch {}
  } else {
    try { parentExists = (await fsp.stat(path.dirname(resolved))).isDirectory(); } catch {}
  }
  return { path: resolved, home, exists, isDir, parentExists, contextFiles };
};

OPS['fs.mkdir'] = async (dir, { recursive = true } = {}) => {
  await fsp.mkdir(abs(dir), { recursive });
  return true;
};

OPS['fs.writeNew'] = async (file, data, { mkdirs = true, exclusive = true, mode } = {}) => {
  const f = abs(file);
  if (mkdirs) await fsp.mkdir(path.dirname(f), { recursive: true });
  const body = typeof data === 'string' ? data : Buffer.from(data);
  if (exclusive) {
    await fsp.writeFile(f, body, { flag: 'wx', ...(mode ? { mode } : {}) });
    return true;
  }
  const tmp = path.join(path.dirname(f), '.' + path.basename(f) + '.chattering-' + process.pid + '-' + Date.now());
  await fsp.writeFile(tmp, body, mode ? { mode } : {});
  try { await fsp.rename(tmp, f); } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  return true;
};

// Discover a newly created live-terminal session file for this account
// (design/108, design/120): runs as the person so no hub-level fs.readFileSync
// or symlink following occurs in a person's agent session folder.
OPS['agent.findNew'] = async ({ harness, root, cwd, sessionId, startedAt = 0, held = [], pids = [] } = {}) => {
  const base = abs(root);
  const heldSet = new Set(Array.isArray(held) ? held : []);
  const pidSet = new Set((Array.isArray(pids) ? pids : []).map(Number).filter(n => Number.isInteger(n) && n > 0));
  const claudeDirName = p => '-' + path.resolve(String(p || '')).replace(/^[/\\]/, '').replace(/[^a-zA-Z0-9-]/g, '-');
  const readHeadSafe = async (f, maxBytes = 65536) => {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fh = await fsp.open(f, flags);
    try {
      const st = await fh.stat();
      if (!st.isFile()) return null;
      const len = Math.min(maxBytes, st.size);
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, 0);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally { await fh.close(); }
  };

  if (harness === 'claude') {
    const f = path.join(base, claudeDirName(cwd), String(sessionId || '') + '.jsonl');
    try { const st = await fsp.lstat(f); return st.isFile() ? { candidates: [f] } : { candidates: [] }; } catch { return { candidates: [] }; }
  }
  if (harness === 'pi') {
    const dir = path.join(base, require('./runtime.js').piSessionDirName(cwd));
    let names = [];
    try { names = await fsp.readdir(dir); } catch { return { candidates: [] }; }
    const name = names.find(n => n.endsWith('_' + String(sessionId || '') + '.jsonl'));
    return { candidates: name ? [path.join(dir, name)] : [] };
  }
  if (harness === 'codex') {
    const days = new Set();
    for (const t of [startedAt, Date.now()]) {
      const d = new Date(t);
      days.add(path.join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')));
    }
    const candidates = [];
    for (const day of days) {
      let names = [];
      try { names = await fsp.readdir(path.join(base, day)); } catch { continue; }
      for (const n of names) {
        if (!/^rollout-.*\.jsonl$/.test(n)) continue;
        const f = path.join(base, day, n);
        if (heldSet.has(f)) continue;
        let st; try { st = await fsp.lstat(f); if (!st.isFile()) continue; } catch { continue; }
        if ((st.birthtimeMs || st.mtimeMs) < startedAt - 5000) continue;
        try {
          const headText = await readHeadSafe(f, 32768);
          if (!headText) continue;
          const head = JSON.parse(headText.split('\n', 1)[0]);
          if ((head.payload || head).cwd !== cwd) continue;
        } catch { continue; }
        candidates.push(f);
      }
    }
    return { candidates };
  }
  if (harness === 'agy') {
    const agyT = require('./harness/agy-transcript.js');
    let names = [];
    try { names = await fsp.readdir(base); } catch { return { candidates: [] }; }
    const candidates = [];
    for (const n of names) {
      if (!agyT.isAgyConversation(n)) continue;
      const f = path.join(base, n);
      if (heldSet.has(f)) continue;
      let st; try { st = await fsp.lstat(f); if (!st.isFile()) continue; } catch { continue; }
      if ((st.birthtimeMs || st.mtimeMs) < startedAt - 5000) continue;
      try {
        const parsed = agyT.parseAgyConversation(f);
        if (parsed && parsed.meta && parsed.meta.cwd && path.resolve(parsed.meta.cwd) === path.resolve(cwd)) candidates.push(f);
      } catch {}
    }
    return { candidates };
  }
  if (harness === 'muse') {
    const days = new Set();
    for (const t of [startedAt, Date.now()]) {
      const d = new Date(t);
      days.add(path.join(String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')));
    }
    for (const day of days) {
      let ids = [];
      try { ids = await fsp.readdir(path.join(base, day)); } catch { continue; }
      for (const id of ids) {
        const f = path.join(base, day, id, 'session.jsonl');
        if (heldSet.has(f)) continue;
        let head = '';
        try { head = (await readHeadSafe(f, 65536)) || ''; } catch { continue; }
        const facts = /"payload_type":\s*"runtime\.session\.route_facts"[^\n]*"pid":\s*(\d+)/.exec(head);
        if (facts && pidSet.has(Number(facts[1]))) return { candidates: [f] };
      }
    }
    return { candidates: [] };
  }
  return { candidates: [] };
};

// ---- host-backed OAuth credential resolution for key proxy (design/106 #5) ----
// Runs strictly as the single account that owns the rotating refresh tokens
// (~/.pi/agent/auth.json), returning ONLY provider metadata or a short-lived
// access token — never refresh tokens and never writing secrets to hub disk.
const PROXY_HEADER_SWAP_OK = new Set(['anthropic-messages', 'openai-completions', 'openai-responses', 'google-generative-ai', 'pi-messages']);
const PROXY_CODEX_API = 'openai-codex-responses';
const PROXY_JWT_CLAIM = 'https://api.openai.com/auth';
function proxyJwtPayload(token) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  try { return JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { return null; }
}
async function loadPersonModelRegistry() {
  const { SDK } = await require('./pisdk-runtime.js').loadSdk();
  const agentDir = require('./runtime.js').piAgentDir();
  const runtime = await SDK.ModelRuntime.create({
    authPath: path.join(agentDir, 'auth.json'),
    modelsPath: path.join(agentDir, 'models.json'),
    allowModelNetwork: false,
  });
  const registry = new SDK.ModelRegistry(runtime);
  const byProvider = new Map();
  for (const m of registry.getAll ? registry.getAll() : registry.getAvailable()) {
    if (!m || !m.provider || !m.baseUrl) continue;
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, { baseUrl: String(m.baseUrl).replace(/\/+$/, ''), api: m.api || null, models: [] });
    byProvider.get(m.provider).models.push({ id: m.id, name: m.name || m.id, api: m.api || undefined, reasoning: !!m.reasoning, contextWindow: m.contextWindow, maxTokens: m.maxTokens, input: m.input, cost: m.cost });
  }
  for (const info of byProvider.values()) {
    const count = new Map();
    for (const x of info.models) if (x.api) count.set(x.api, (count.get(x.api) || 0) + 1);
    if (count.size) info.api = [...count].sort((a, b) => b[1] - a[1])[0][0];
  }
  return { registry, byProvider };
}
OPS['auth.proxyProviders'] = async () => {
  const { registry, byProvider } = await loadPersonModelRegistry();
  const out = [];
  for (const [id, info] of byProvider) {
    if (!PROXY_HEADER_SWAP_OK.has(info.api) && info.api !== PROXY_CODEX_API) continue;
    let key = null;
    try { key = await registry.getApiKeyForProvider(id); } catch { key = null; }
    if (!key) continue;
    if (info.api === PROXY_CODEX_API) {
      const claims = proxyJwtPayload(key);
      const accountId = claims && claims[PROXY_JWT_CLAIM] && typeof claims[PROXY_JWT_CLAIM].chatgpt_account_id === 'string' ? claims[PROXY_JWT_CLAIM].chatgpt_account_id : null;
      if (accountId) out.push({ id, api: info.api, baseUrl: info.baseUrl, models: info.models, codexAccountId: accountId });
      continue;
    }
    const isOAuth = typeof key === 'string' && key.includes('sk-ant-oat');
    if (isOAuth && id !== 'anthropic') continue;
    out.push({ id, api: info.api, baseUrl: info.baseUrl, models: info.models });
  }
  return out;
};
OPS['auth.proxyToken'] = async provider => {
  const p = String(provider || '').trim();
  if (!p) return null;
  const { registry, byProvider } = await loadPersonModelRegistry();
  const info = byProvider.get(p);
  if (!info) return null;
  const key = await registry.getApiKeyForProvider(p).catch(() => null);
  if (!key) return null;
  return { key, baseUrl: info.baseUrl, api: info.api };
};

function has(name) { return Object.prototype.hasOwnProperty.call(OPS, name); }
async function call(name, ...args) {
  if (!has(name)) throw Object.assign(new Error('unknown operation ' + name), { code: 'ENOSYS' });
  return OPS[name](...args);
}

function localDiskIo() {
  return {
    stat: p => fsp.stat(abs(p)),
    lstat: p => fsp.lstat(abs(p)),
    realpath: p => fsp.realpath(abs(p)),
    readFile: p => fsp.readFile(abs(p)),
    readFileNoFollow: async p => {
      const fh = await fsp.open(abs(p), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      try {
        const st = await fh.stat();
        if (!st.isFile()) throw Object.assign(new Error('not a regular file'), { code: 'EISDIR' });
        return await fh.readFile();
      } finally { await fh.close(); }
    },
    readdir: p => fsp.readdir(abs(p), { withFileTypes: true }),
  };
}

module.exports = { call, has, names: () => Object.keys(OPS), run, localDiskIo };
