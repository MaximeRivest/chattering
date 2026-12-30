'use strict';
// Workspace files, project discovery, project memory loader, @-search, and git
// status — runs inside the person's Hands worker so OS permissions govern access.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { execFile } = require('node:child_process');
const { homeDir } = require('./sandbox.js');
const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  assembleProjectMemory,
} = require('../protocol/project-memory.js');
const { scoreText } = require('../../folder-index.js');

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', '.next',
  '.cache', '__pycache__', '.mypy_cache', '.pytest_cache', '.direnv', 'result',
  '.turbo', 'coverage', 'out',
]);

const PACKAGE_MARKERS = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'AGENTS.md', 'CLAUDE.md', 'Makefile',
];

const NOISY_DIFF_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|next-env\.d\.ts|tsconfig\.tsbuildinfo|.*-automated-do-not-edit(?:\/|$)|.*\.min\.(?:js|css)|.*\.map)$/i;

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.avif', '.heic', '.heif', '.tif', '.tiff',
  '.pdf', '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar',
  '.wasm', '.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm',
  '.apk', '.aab', '.jar', '.war', '.exe', '.dll', '.so', '.dylib', '.a', '.o', '.obj',
  '.pyc', '.pyo', '.class', '.beam',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.m4a', '.wav', '.ogg', '.flac', '.webm', '.mov', '.avi', '.mkv',
  '.psd', '.ai', '.sketch', '.fig', '.bin', '.dat', '.parquet', '.feather',
  '.npy', '.npz', '.pt', '.pth', '.onnx', '.safetensors', '.gguf', '.jks', '.p12', '.pfx',
]);

function isLikelyBinaryPath(rel) {
  const ext = path.extname(String(rel || '')).toLowerCase();
  return Boolean(ext && BINARY_EXTS.has(ext));
}

function isNoisyPath(rel) {
  const s = String(rel || '').replace(/\\/g, '/');
  if (NOISY_DIFF_RE.test(s)) return true;
  if (s.includes('automated-do-not-edit/')) return true;
  if (/^migrations\/meta\/.*\.json$/i.test(s) || /\/migrations\/meta\/.*\.json$/i.test(s)) return true;
  return false;
}

function findEnclosingGitRoot(dir, stopAt = null) {
  if (!dir || !path.isAbsolute(dir)) return null;
  let cur;
  try { cur = fs.realpathSync(dir); } catch { cur = path.resolve(dir); }
  const stop = stopAt ? path.resolve(stopAt) : null;
  for (let i = 0; i < 48; i++) {
    try {
      const st = fs.statSync(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) return cur;
    } catch {}
    if (stop && cur === stop) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function execGit(cwd, args, { timeout = 8000, maxBuffer = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(Object.assign(new Error(String(stderr || err.message).trim()), { code: err.code }));
      resolve(stdout);
    });
  });
}

function projectsRoot(env = process.env) {
  return env.CHATTERING_PROJECTS_DIR || path.join(homeDir(env), 'Projects');
}

function notesDir(env = process.env) {
  return env.CHATTERING_NOTES_DIR || path.join(homeDir(env), 'notes', 'chattering');
}

const PROJECT_MARKERS = [
  '.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'flake.nix',
  'go.mod', 'AGENTS.md', 'CLAUDE.md', 'README.md',
];

// Discover projects under ~/Projects (including nested sub-projects up to depth 3,
// e.g. ~/Projects/datascience/lilly-experiments/mcp-exploration) plus memory folders.
async function listProjects(env = process.env) {
  const root = projectsRoot(env);
  const byPath = new Map();

  const markerSet = new Set(PROJECT_MARKERS);

  async function walk(dir, depth) {
    if (depth > 3 || byPath.size >= 160) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (byPath.size >= 160) break;
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const isDirectChild = depth === 1;
      let childEntries = null;
      try { childEntries = await fsp.readdir(full, { withFileTypes: true }); } catch {}
      const isGit = Array.isArray(childEntries) && childEntries.some(ce => ce.name === '.git');
      const hasMarker = isGit || isDirectChild || (Array.isArray(childEntries) && childEntries.some(ce => markerSet.has(ce.name)));
      if (hasMarker) {
        let mtimeMs = 0;
        try { mtimeMs = (await fsp.stat(full)).mtimeMs; } catch {}
        const rel = path.relative(root, full);
        byPath.set(full, {
          id: e.name,
          name: depth > 1 ? rel : e.name,
          path: full,
          isGit,
          hasMemory: false,
          mtimeMs,
        });
      }
      // Recurse into umbrella folders AND into depth-1 git umbrella repos (e.g.
      // ~/Projects/bigspin containing nested repos like bigspin-app and bullseye)
      // so nested repositories are discoverable too.
      if (depth < 3 && !isGit) {
        await walk(full, depth + 1);
      } else if (depth === 1 && isGit && Array.isArray(childEntries)) {
        for (const se of childEntries) {
          if (byPath.size >= 160) break;
          if (!se.isDirectory() || se.name.startsWith('.') || SKIP_DIRS.has(se.name)) continue;
          const subFull = path.join(full, se.name);
          const hasSubGit = await fsp.access(path.join(subFull, '.git')).then(() => true, () => false);
          if (!hasSubGit) continue;
          let mtimeMs = 0;
          try { mtimeMs = (await fsp.stat(subFull)).mtimeMs; } catch {}
          const rel = path.relative(root, subFull);
          byPath.set(subFull, {
            id: e.name,
            name: rel,
            path: subFull,
            isGit: true,
            nestedRepo: true,
            parentProject: e.name,
            hasMemory: false,
            mtimeMs,
          });
        }
      }
    }
  }

  await walk(root, 1);

  // Match existing Chattering project memory directories (~notes/chattering/projects/<slug>-<hash>).
  const memRoot = path.join(notesDir(env), 'projects');
  try {
    const dirs = await fsp.readdir(memRoot, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const slug = d.name.replace(/-[0-9a-f]{6,12}$/i, '');
      for (const proj of byPath.values()) {
        if (proj.id.toLowerCase() === slug.toLowerCase()) {
          proj.hasMemory = true;
          proj.memoryDir = path.join(memRoot, d.name);
        }
      }
    }
  } catch {}

  return [...byPath.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}

async function browseFolders(targetDir, env = process.env) {
  const fallback = fs.existsSync(projectsRoot(env)) ? projectsRoot(env) : homeDir(env);
  const raw = String(targetDir || '').trim().replace(/^~(?=\/|$)/, homeDir(env));
  const resolved = raw && path.isAbsolute(raw) ? path.resolve(raw) : fallback;
  let real = resolved;
  try { real = fs.realpathSync(resolved); } catch {}
  const entries = await fsp.readdir(real, { withFileTypes: true });
  const dirs = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(real, e.name);
    dirs.push({
      name: e.name,
      path: abs,
      isGit: fs.existsSync(path.join(abs, '.git')),
    });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(real);
  return {
    current: real,
    parent: parent !== real ? parent : null,
    home: homeDir(env),
    projectsRoot: projectsRoot(env),
    dirs,
  };
}

async function ensureLooseDir(convId, env = process.env) {
  const safeId = String(convId || 'loose').replace(/[^a-zA-Z0-9_-]/g, '_');
  const dataRoot = env.XDG_DATA_HOME && path.isAbsolute(env.XDG_DATA_HOME)
    ? env.XDG_DATA_HOME
    : path.join(homeDir(env), '.local', 'share');
  const dir = path.join(dataRoot, 'chattering', 'loose', safeId);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function mainRepoNameForWorktree(gitRoot) {
  if (!gitRoot) return '';
  try {
    const dotGit = path.join(gitRoot, '.git');
    const st = fs.statSync(dotGit);
    if (!st.isFile()) return '';
    const txt = fs.readFileSync(dotGit, 'utf8');
    const m = /^gitdir:\s*(.+)$/m.exec(txt);
    if (!m) return '';
    const gitDir = path.resolve(gitRoot, m[1].trim());
    const parts = gitDir.split(path.sep);
    const wtIdx = parts.lastIndexOf('worktrees');
    if (wtIdx >= 2 && parts[wtIdx - 1] === '.git') {
      return parts[wtIdx - 2] || '';
    }
  } catch {}
  return '';
}

// Load project memory for ANY folder — works identically for EVERY AI agent!
// Combines ~/notes/chattering/projects/<slug>-*/{overview,intent,environment,status}.md
// and local AGENTS.md / CLAUDE.md when present, with section- and tier-aware
// budgeting (never slicing mid-word or letting Intent evidence starve status/env).
async function loadProjectMemory(cwd, env = process.env, {
  skipHubNotes = false,
  budgetChars = DEFAULT_MEMORY_BUDGET_CHARS,
  includeEvidence = true,
  projectName = '',
  raw = false,
} = {}) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const home = path.resolve(homeDir(env));
  const projRoot = path.resolve(projectsRoot(env));
  let cwdReal = path.resolve(cwd);
  try { cwdReal = fs.realpathSync(cwd); } catch {}
  const gitRoot = findEnclosingGitRoot(cwdReal, home);
  const worktreeRepoName = mainRepoNameForWorktree(gitRoot);
  const explicitName = String(projectName || '').trim();
  const baseName = path.basename(cwd);
  const gitBaseName = gitRoot ? path.basename(gitRoot) : '';
  const name = explicitName || worktreeRepoName || gitBaseName || baseName;
  const hubDocs = [];
  const localRules = [];
  let readme = null;

  // 1. Chattering notes project memory (skipped when the hub already loaded shared NOTES_DIR memory)
  if (!skipHubNotes) {
    const memRoot = path.join(notesDir(env), 'projects');
    const candidates = [...new Set(
      [explicitName, worktreeRepoName, gitBaseName, baseName]
        .map(s => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    )];
    try {
      const dirs = await fsp.readdir(memRoot, { withFileTypes: true });
      let match = null;
      for (const cand of candidates) {
        match = dirs.find(d => d.isDirectory() && d.name.replace(/-[0-9a-f]{6,12}$/i, '').toLowerCase() === cand) || null;
        if (match) break;
      }
      if (match) {
        const mdir = path.join(memRoot, match.name);
        for (const fname of ['overview.md', 'intent.md', 'environment.md', 'status.md', 'work.md']) {
          const fp = path.join(mdir, fname);
          try {
            const txt = (await fsp.readFile(fp, 'utf8')).trim();
            if (txt) {
              hubDocs.push({ kind: fname.replace(/\.md$/, ''), text: txt, path: fp });
            }
          } catch {}
        }
      }
    } catch {}
  }

  // 2. Local project instructions (AGENTS.md / CLAUDE.md): walk upward from cwd
  // to the enclosing git repo root (stopping before ~/Projects or $HOME), nearest
  // first, so running inside a monorepo package (e.g. bigspin-app/quiver) still
  // receives bigspin-app/AGENTS.md and bigspin-app/CLAUDE.md.
  const walkDirs = [];
  let curDir = cwdReal;
  for (let i = 0; i < 16; i++) {
    if (curDir === home || curDir === projRoot || curDir === path.dirname(curDir)) break;
    walkDirs.push(curDir);
    if (gitRoot && curDir === gitRoot) break;
    if (!gitRoot) break; // outside a git repo: keep local to cwd only
    curDir = path.dirname(curDir);
  }
  const seenRuleFiles = new Set();
  for (let di = 0; di < walkDirs.length; di++) {
    const dir = walkDirs[di];
    const relPrefix = di === 0 ? '' : path.relative(cwdReal, dir).split(path.sep).join('/') + '/';
    for (const fname of ['AGENTS.md', 'CLAUDE.md']) {
      const fp = path.join(dir, fname);
      let realFp = fp;
      try { realFp = fs.realpathSync(fp); } catch { continue; }
      if (seenRuleFiles.has(realFp)) continue;
      seenRuleFiles.add(realFp);
      try {
        const txt = (await fsp.readFile(realFp, 'utf8')).trim();
        if (txt) {
          const labelName = relPrefix ? `${fname} (${relPrefix.replace(/\/$/, '')})` : fname;
          localRules.push({ name: labelName, text: txt, path: realFp });
        }
      } catch {}
    }
  }

  // 3. Fallback: README.md snippet ONLY when neither hub docs nor local rules exist.
  // When `raw` is true (bridged mode), we still read README if no localRules exist so
  // the bridge can use it strictly as a fallback when hubDocs is also empty.
  if (!hubDocs.length && !localRules.length) {
    const readmePath = path.join(cwd, 'README.md');
    try {
      const txt = (await fsp.readFile(readmePath, 'utf8')).trim();
      if (txt) {
        readme = { name: 'README.md', text: txt, path: readmePath };
      }
    } catch {}
  }

  if (raw) {
    if (!hubDocs.length && !localRules.length && !readme) return null;
    return { projectName: name, hubDocs, localRules, readme };
  }

  return assembleProjectMemory({
    projectName: name,
    hubDocs,
    localRules,
    readme,
    budgetChars,
    includeEvidence,
  });
}

function resolveWorkspaceRoot(cwd, scope = 'cwd') {
  if (!cwd || !path.isAbsolute(cwd)) throw Object.assign(new Error('Invalid workspace folder.'), { status: 400 });
  const cwdReal = fs.realpathSync(cwd);
  if (scope === 'repo') {
    const gitRoot = findEnclosingGitRoot(cwdReal);
    if (gitRoot && (cwdReal === gitRoot || cwdReal.startsWith(gitRoot + path.sep))) {
      return { rootReal: gitRoot, cwdReal, repoRoot: gitRoot };
    }
  }
  const gitRoot = findEnclosingGitRoot(cwdReal);
  return { rootReal: cwdReal, cwdReal, repoRoot: gitRoot };
}

function confinePath(cwd, relPath, { scope = 'cwd' } = {}) {
  const { rootReal, cwdReal, repoRoot } = resolveWorkspaceRoot(cwd, scope);
  const joined = path.resolve(rootReal, String(relPath || ''));
  if (joined !== rootReal && !joined.startsWith(rootReal + path.sep)) {
    throw Object.assign(new Error('Path is outside the workspace folder.'), { status: 403 });
  }
  // Check symlink escapes when target exists on disk.
  try {
    const real = fs.realpathSync(joined);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw Object.assign(new Error('Path escapes the workspace folder.'), { status: 403 });
    }
  } catch (e) {
    if (e && e.status === 403) throw e;
  }
  return { rootReal, cwdReal, repoRoot, target: joined };
}

async function detectPackages(rootReal) {
  const pkgs = [];
  let ents;
  try { ents = await fsp.readdir(rootReal, { withFileTypes: true }); } catch { return pkgs; }
  const kindOf = (isGit, markers) => {
    if (markers.includes('package.json')) return 'node';
    if (markers.includes('pyproject.toml')) return 'python';
    if (markers.includes('Cargo.toml')) return 'rust';
    if (markers.includes('go.mod')) return 'go';
    if (isGit) return 'git';
    return 'pkg';
  };
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const full = path.join(rootReal, e.name);
    const isGit = fs.existsSync(path.join(full, '.git'));
    const markers = PACKAGE_MARKERS.filter(m => fs.existsSync(path.join(full, m)));
    if (isGit || markers.length) {
      pkgs.push({ name: e.name, rel: e.name, path: e.name, kind: kindOf(isGit, markers), markers, isGit });
    }
  }
  pkgs.sort((a, b) => a.name.localeCompare(b.name));
  return pkgs.slice(0, 24);
}

async function listDirectory(cwd, relPath = '', opts = {}) {
  const scope = opts && opts.scope === 'repo' ? 'repo' : 'cwd';
  const { rootReal, cwdReal, repoRoot, target } = confinePath(cwd, relPath, { scope });
  const entries = await fsp.readdir(target, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(target, e.name);
    const rel = path.relative(rootReal, abs).split(path.sep).join('/');
    let size = 0;
    try { if (e.isFile()) size = (await fsp.stat(abs)).size; } catch {}
    out.push({
      name: e.name,
      path: rel,
      type: e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
      size,
    });
  }
  out.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
  if (opts && opts.rich) {
    const cwdRel = rootReal !== cwdReal ? path.relative(rootReal, cwdReal).split(path.sep).join('/') : '';
    const packages = await detectPackages(rootReal);
    return { entries: out, root: rootReal, cwd: cwdReal, cwdRel, repoRoot, packages };
  }
  return out;
}

// Short-lived per-root file & directory snapshot cache so repeated @-search
// and folder navigation keystrokes on large monorepos (8k+ files) answer in <5ms.
const repoSnapshotCache = new Map(); // rootReal -> { at, isGit, files, dirs, dirSet, dirTotalFiles, dirDirectFiles, dirDirectCodeFiles, dirSubdirs }
const gitStatusCache = new Map();    // rootReal -> { at, byPath, modifiedDirs, modifiedFiles }
const GIT_FILES_TTL_MS = 15000;
const GIT_STATUS_TTL_MS = 5000;
const GIT_FILES_MAX = 120000;

function invalidateRepoCache(rootReal) {
  if (!rootReal) return;
  repoSnapshotCache.delete(rootReal);
  gitStatusCache.delete(rootReal);
}

function buildSnapshotFromFiles(files, isGit) {
  const dirSet = new Set();
  const dirTotalFiles = new Map();       // dir -> recursive file count
  const dirDirectFiles = new Map();      // dir -> immediate file paths
  const dirDirectCodeFiles = new Map();  // dir -> immediate attachable non-binary/non-noisy file paths
  const dirSubdirsSet = new Map();       // dir -> Set<immediate subdir path>

  const ensureDirLink = (parent, child) => {
    let s = dirSubdirsSet.get(parent);
    if (!s) { s = new Set(); dirSubdirsSet.set(parent, s); }
    s.add(child);
  };

  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const lastSlash = rel.lastIndexOf('/');
    const parentDir = lastSlash > 0 ? rel.slice(0, lastSlash) : '';

    let df = dirDirectFiles.get(parentDir);
    if (!df) { df = []; dirDirectFiles.set(parentDir, df); }
    df.push(rel);

    const base = lastSlash >= 0 ? rel.slice(lastSlash + 1) : rel;
    if (!isNoisyPath(rel) && !isLikelyBinaryPath(rel) && (!base.startsWith('.') || base === '.env.example')) {
      let cf = dirDirectCodeFiles.get(parentDir);
      if (!cf) { cf = []; dirDirectCodeFiles.set(parentDir, cf); }
      cf.push(rel);
    }

    dirTotalFiles.set('', (dirTotalFiles.get('') || 0) + 1);
    if (parentDir) {
      let cur = parentDir;
      while (cur) {
        dirTotalFiles.set(cur, (dirTotalFiles.get(cur) || 0) + 1);
        const already = dirSet.has(cur);
        if (!already) dirSet.add(cur);
        const idx = cur.lastIndexOf('/');
        const up = idx > 0 ? cur.slice(0, idx) : '';
        if (!already) ensureDirLink(up, cur);
        cur = up;
      }
    }
  }

  const dirSubdirs = new Map();
  for (const [k, s] of dirSubdirsSet) {
    dirSubdirs.set(k, [...s].sort((a, b) => a.localeCompare(b)));
  }
  const dirs = [...dirSet].sort((a, b) => a.localeCompare(b));
  return {
    at: Date.now(),
    isGit,
    files,
    dirs,
    dirSet,
    dirTotalFiles,
    dirDirectFiles,
    dirDirectCodeFiles,
    dirSubdirs,
  };
}

async function listGitFilesForRoot(rootReal) {
  let list = [];
  try {
    const out = await execGit(rootReal, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
      timeout: 8000,
      maxBuffer: 32 * 1024 * 1024,
    });
    list = String(out || '').split('\0').filter(Boolean);
  } catch {
    return null;
  }
  // If this git repo is an umbrella containing direct nested git repos (e.g.
  // ~/Projects/bigspin with gitignored bigspin-app/ and bullseye/), union their
  // tracked/untracked files too so @-search finds files inside nested repos!
  try {
    const ents = await fsp.readdir(rootReal, { withFileTypes: true });
    for (const e of ents) {
      if (list.length >= GIT_FILES_MAX) break;
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const sub = path.join(rootReal, e.name);
      if (!fs.existsSync(path.join(sub, '.git'))) continue;
      try {
        const subOut = await execGit(sub, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
          timeout: 8000,
          maxBuffer: 32 * 1024 * 1024,
        });
        const prefix = e.name + '/';
        for (const f of String(subOut || '').split('\0')) {
          if (!f) continue;
          list.push(prefix + f);
          if (list.length >= GIT_FILES_MAX) break;
        }
      } catch {}
    }
  } catch {}
  return [...new Set(list)].filter(p => !hasSkippedPathSegment(p)).slice(0, GIT_FILES_MAX);
}

async function walkNonGitFiles(rootReal, maxVisit = 25000) {
  const out = [];
  const stack = [''];
  let visited = 0;
  while (stack.length && visited < maxVisit) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootReal, relDir) : rootReal;
    let entries;
    try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      visited++;
      if (SKIP_DIRS.has(e.name)) continue;
      const rel = relDir ? relDir + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (e.name.startsWith('.') && e.name !== '.github') continue;
        stack.push(rel);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  }
  return out;
}

async function getRepoSnapshot(rootReal) {
  const hit = repoSnapshotCache.get(rootReal);
  if (hit && Date.now() - hit.at < GIT_FILES_TTL_MS) return hit;

  let files = null;
  let isGit = false;
  if (fs.existsSync(path.join(rootReal, '.git'))) {
    files = await listGitFilesForRoot(rootReal);
    if (files) isGit = true;
  }
  if (!files) {
    files = await walkNonGitFiles(rootReal);
  }
  const snap = buildSnapshotFromFiles(files, isGit);
  repoSnapshotCache.set(rootReal, snap);
  if (repoSnapshotCache.size > 40) repoSnapshotCache.delete(repoSnapshotCache.keys().next().value);
  return snap;
}

function hasSkippedPathSegment(rel) {
  const parts = String(rel || '').split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (SKIP_DIRS.has(seg) || seg.startsWith('node_modules.')) return true;
  }
  return false;
}

function parsePorcelainZ(stdout, prefix = '') {
  const out = [];
  const tokens = String(stdout || '').split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relRaw = entry.slice(3).replace(/\\/g, '/');
    // Renames/copies in -z emit a second NUL-terminated source path token.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i++;
    if (!relRaw || relRaw.endsWith('/')) continue;
    // Skip deleted files (cannot be read/attached) and vendored/dependency backup trees.
    if (x === 'D' || y === 'D') continue;
    const fullRel = prefix + relRaw;
    if (hasSkippedPathSegment(fullRel)) continue;
    const code = (x === '?' && y === '?') ? '?' : (x !== ' ' ? x : y);
    out.push({ path: fullRel, status: code || 'M' });
  }
  return out;
}

async function getGitStatusMap(rootReal) {
  const hit = gitStatusCache.get(rootReal);
  if (hit && Date.now() - hit.at < GIT_STATUS_TTL_MS) return hit;

  const byPath = new Map();
  const modifiedDirs = new Set();
  const modifiedFiles = [];

  if (fs.existsSync(path.join(rootReal, '.git'))) {
    const collect = entries => {
      for (const item of entries) {
        if (byPath.has(item.path)) continue;
        byPath.set(item.path, item.status);
        modifiedFiles.push(item.path);
        let cur = item.path;
        let idx = cur.lastIndexOf('/');
        while (idx > 0) {
          cur = cur.slice(0, idx);
          if (modifiedDirs.has(cur)) break;
          modifiedDirs.add(cur);
          idx = cur.lastIndexOf('/');
        }
      }
    };
    try {
      const out = await execGit(rootReal, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
        timeout: 2500,
        maxBuffer: 8 * 1024 * 1024,
      });
      collect(parsePorcelainZ(out));
    } catch {}
    // Also check direct nested git repos in umbrella repositories.
    try {
      const ents = await fsp.readdir(rootReal, { withFileTypes: true });
      for (const e of ents) {
        if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
        const sub = path.join(rootReal, e.name);
        if (!fs.existsSync(path.join(sub, '.git'))) continue;
        try {
          const subOut = await execGit(sub, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
            timeout: 2500,
            maxBuffer: 8 * 1024 * 1024,
          });
          collect(parsePorcelainZ(subOut, e.name + '/'));
        } catch {}
      }
    } catch {}
  }

  const res = { at: Date.now(), byPath, modifiedDirs, modifiedFiles };
  gitStatusCache.set(rootReal, res);
  if (gitStatusCache.size > 40) gitStatusCache.delete(gitStatusCache.keys().next().value);
  return res;
}

function normalizeRelPrefix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

function resolvePosixSegments(baseRel, relInput) {
  const parts = baseRel ? baseRel.split('/').filter(Boolean) : [];
  let escaped = false;
  for (const seg of String(relInput || '').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length) parts.pop();
      else escaped = true;
    } else {
      parts.push(seg);
    }
  }
  return { rel: parts.join('/'), escaped };
}

function normalizeMentionQuery(rawQuery, cwdRel) {
  let s = String(rawQuery || '').trim().replace(/\\/g, '/');
  if (s.startsWith('"')) s = s.slice(1);
  if (s.endsWith('"')) s = s.slice(0, -1);
  if (!s) return { clean: '', trailingSlash: false, explicitPath: false };

  if (s === '.' || s === './') {
    return { clean: cwdRel ? cwdRel + '/' : '', trailingSlash: true, explicitPath: true };
  }
  if (s === '..' || s === '../') {
    const up = resolvePosixSegments(cwdRel, '..');
    return { clean: up.rel ? up.rel + '/' : '', trailingSlash: true, explicitPath: true };
  }
  const trailingSlash = s.endsWith('/');
  if (s.startsWith('./') || s.startsWith('../')) {
    const resolved = resolvePosixSegments(cwdRel, s);
    return {
      clean: resolved.rel ? (trailingSlash ? resolved.rel + '/' : resolved.rel) : '',
      trailingSlash,
      explicitPath: true,
    };
  }
  const stripped = s.replace(/^\/+/, '');
  return { clean: stripped, trailingSlash: stripped.endsWith('/'), explicitPath: false };
}

function parentDirOf(rel) {
  const norm = normalizeRelPrefix(rel);
  if (!norm) return null;
  const idx = norm.lastIndexOf('/');
  return idx > 0 ? norm.slice(0, idx) : '';
}

function globToRegExp(pattern) {
  const s = String(pattern || '');
  let out = '^';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '*') {
      if (s[i + 1] === '*') {
        if (s[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i++;
      }
    } else if (ch === '?') {
      out += '[^/]';
      i++;
    } else if (ch === '{') {
      const close = s.indexOf('}', i + 1);
      if (close > i + 1) {
        const alts = s.slice(i + 1, close).split(',').map(a => a.replace(/[.+^$|()[\]\\]/g, '\\$&')).filter(Boolean);
        if (alts.length) {
          out += `(?:${alts.join('|')})`;
          i = close + 1;
          continue;
        }
      }
      out += '\\{';
      i++;
    } else if ('.+^$|()[]\\'.includes(ch)) {
      out += '\\' + ch;
      i++;
    } else {
      out += ch;
      i++;
    }
  }
  out += '$';
  const flags = /[A-Z]/.test(s) ? '' : 'i';
  return new RegExp(out, flags);
}

function parsePatternQuery(clean) {
  const s = String(clean || '').trim();
  if (!s) return null;
  // Regex mode: `~pattern`, `re:pattern`, `dir/~pattern`, or `dir/re:pattern`
  const rm = /^(?:(.+)\/)?(?:~|re:)(.*)$/.exec(s);
  if (rm) {
    const scopeDir = rm[1] ? normalizeRelPrefix(rm[1]) : '';
    const rawRegex = rm[2] || '';
    if (!rawRegex) return { kind: 'regex', scopeDir, re: null, invalid: false };
    try {
      const flags = /[A-Z]/.test(rawRegex) ? '' : 'i';
      return { kind: 'regex', scopeDir, re: new RegExp(rawRegex, flags), invalid: false };
    } catch {
      return { kind: 'regex', scopeDir, re: null, invalid: true };
    }
  }
  // Glob mode: contains `*`, `?`, or `{a,b}`
  if (/[*?]|\{[^}]*,[^}]*\}/.test(s)) {
    const hasSlash = s.includes('/');
    let scopeDir = '';
    if (hasSlash) {
      const segs = s.split('/');
      const literal = [];
      for (const seg of segs) {
        if (/[*?{}]/.test(seg)) break;
        if (seg) literal.push(seg);
      }
      scopeDir = literal.join('/');
    }
    return {
      kind: 'glob',
      scopeDir,
      re: globToRegExp(s),
      matchBasename: !hasSlash,
      invalid: false,
    };
  }
  return null;
}

function fileStemLower(name) {
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
}

function scoreEntry(rel, name, q, qLower, { isDir = false, inArea = false, inCwd = false, cwdRel = '', gitStatus = '', noisy = false, binary = false, nameOffset = 0, nameOnly = false } = {}) {
  const target = nameOnly ? name : rel;
  const m = scoreText(target, q);
  if (!m) return null;
  let score = m.score;
  const nameLower = name.toLowerCase();
  const relLower = rel.toLowerCase();
  const stem = isDir ? nameLower : fileStemLower(name);

  if (relLower === qLower) score += 120;
  else if (nameLower === qLower) score += 85;
  else if (!isDir && stem === qLower) score += 60;
  else if (nameLower.startsWith(qLower)) score += 38;
  else if (relLower.startsWith(qLower)) score += 24;

  // Give exact/prefix folder matches a slight lift so typing `@ui` or `@hands`
  // lets you jump straight into the folder alongside top files.
  if (isDir) {
    if (nameLower === qLower) score += 16;
    else if (nameLower.startsWith(qLower)) score += 8;
    else score -= 6;
  }

  if (inArea) score += 36;
  else if (inCwd && cwdRel) score += 22;
  if (gitStatus) score += 18;
  if (noisy) score -= 55;
  if (binary) score -= 35;

  // Prefer shallower, more concise paths on close scores.
  const depth = rel.split('/').length - 1;
  score -= Math.min(20, depth * 3);
  score -= Math.min(24, Math.floor(rel.length / 20));

  const hl = nameOffset > 0 ? m.hl.map(i => i + nameOffset) : m.hl;
  return { score, hl };
}

async function hydrateFileStats(rootReal, items) {
  await Promise.all(items.map(async item => {
    if (!item || item.type !== 'file' || typeof item.size === 'number') return;
    try {
      const st = await fsp.stat(path.join(rootReal, item.path));
      if (st.isFile()) {
        item.size = st.size;
        item.estTokens = Math.ceil(st.size / 4);
      }
    } catch {}
  }));
  return items;
}

function makeDirItem(rel, snap, gitStatusMap, { inArea = false, inCwd = false, hl = [] } = {}) {
  const norm = normalizeRelPrefix(rel);
  const idx = norm.lastIndexOf('/');
  const name = idx >= 0 ? norm.slice(idx + 1) : norm;
  const dir = idx >= 0 ? norm.slice(0, idx) : '';
  const directCode = (snap.dirDirectCodeFiles.get(norm) || []).length;
  const fileCount = snap.dirTotalFiles.get(norm) || 0;
  // Folder quick-attach uses immediate coding files if present, or small recursive folders (<=25 files).
  const attachableCount = directCode > 0 ? Math.min(directCode, 25) : (fileCount > 0 && fileCount <= 25 ? fileCount : 0);
  return {
    type: 'dir',
    path: norm,
    name,
    dir,
    fileCount,
    directCodeCount: directCode,
    attachableCount,
    hasModified: gitStatusMap.modifiedDirs.has(norm),
    inArea,
    inCwd,
    hl,
  };
}

function makeFileItem(rel, rootReal, gitStatusMap, { size = undefined, inArea = false, inCwd = false, hl = [] } = {}) {
  const idx = rel.lastIndexOf('/');
  const name = idx >= 0 ? rel.slice(idx + 1) : rel;
  const dir = idx >= 0 ? rel.slice(0, idx) : '';
  const noisy = isNoisyPath(rel);
  const binary = isLikelyBinaryPath(rel);
  const item = {
    type: 'file',
    path: rel,
    name,
    dir,
    root: rootReal,
    gitStatus: gitStatusMap.byPath.get(rel) || '',
    noisy,
    binary,
    inArea,
    inCwd,
    hl,
  };
  if (typeof size === 'number') {
    item.size = size;
    item.estTokens = Math.ceil(size / 4);
  }
  return item;
}

async function listBrowseDirEntries(rootReal, targetDir, snap, gitStatusMap, { inPrefix, areaPrefixes, cwdRel, limit = 120, includeDot = false } = {}) {
  const absDir = targetDir ? path.join(rootReal, targetDir) : rootReal;
  const dirs = [];
  const files = [];
  const seen = new Set();

  // Read live directory entries so sizes are exact and even empty/new folders appear.
  let diskEntries = [];
  try {
    diskEntries = await fsp.readdir(absDir, { withFileTypes: true });
  } catch {
    return { dirs: [], files: [], totalCount: 0, truncated: false };
  }

  for (const e of diskEntries) {
    if (SKIP_DIRS.has(e.name)) continue;
    if (e.name === '.git') continue;
    if (!includeDot && e.name.startsWith('.') && e.name !== '.env.example' && e.name !== '.github' && e.name !== '.gitignore') continue;
    const rel = targetDir ? `${targetDir}/${e.name}` : e.name;
    if (seen.has(rel)) continue;
    seen.add(rel);
    let isDir = e.isDirectory();
    let isFile = e.isFile();
    if (e.isSymbolicLink()) {
      try {
        const st = await fsp.stat(path.join(absDir, e.name));
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch { continue; }
    }
    const inCwd = !cwdRel || inPrefix(rel, cwdRel);
    const inArea = areaPrefixes.some(p => inPrefix(rel, p)) || (!!cwdRel && inCwd);
    if (isDir) {
      dirs.push(makeDirItem(rel, snap, gitStatusMap, { inArea, inCwd }));
    } else if (isFile) {
      files.push(makeFileItem(rel, rootReal, gitStatusMap, { inArea, inCwd }));
    }
  }

  // Sort predictably like a file explorer: folders first (area boosted at root),
  // then files (non-noisy/non-dot before noisy/dot), alphabetical within each group.
  const dotRank = n => (n.startsWith('.') ? 1 : 0);
  dirs.sort((a, b) =>
    (targetDir === '' ? Number(b.inArea) - Number(a.inArea) : 0)
    || dotRank(a.name) - dotRank(b.name)
    || a.name.localeCompare(b.name)
  );
  files.sort((a, b) =>
    Number(a.noisy) - Number(b.noisy)
    || dotRank(a.name) - dotRank(b.name)
    || a.name.localeCompare(b.name)
  );

  const combined = [...dirs, ...files];
  const totalCount = combined.length;
  const sliced = combined.slice(0, limit);
  await hydrateFileStats(rootReal, sliced);
  return {
    items: sliced,
    totalCount,
    truncated: totalCount > limit,
  };
}

async function searchFilesRich(cwd, query = '', { limit = 60, area = '', scope = 'repo', dir = undefined, filter = '' } = {}) {
  const { rootReal, cwdReal } = resolveWorkspaceRoot(cwd, scope);
  const cwdRel = rootReal !== cwdReal ? normalizeRelPrefix(path.relative(rootReal, cwdReal)) : '';
  const areaNorm = normalizeRelPrefix(area);
  const areaPrefixes = [];
  if (areaNorm) {
    areaPrefixes.push(areaNorm);
    const rootBase = path.basename(rootReal);
    if (areaNorm.startsWith(rootBase + '/')) areaPrefixes.push(areaNorm.slice(rootBase.length + 1));
  }
  const inPrefix = (rel, pref) => !!pref && (rel === pref || rel.startsWith(pref + '/'));

  const [snap, gitStatusMap] = await Promise.all([
    getRepoSnapshot(rootReal),
    getGitStatusMap(rootReal),
  ]);

  const parsed = normalizeMentionQuery(query, cwdRel);
  const clean = parsed.clean;
  const cleanLower = clean.toLowerCase();
  const rootName = path.basename(rootReal) || 'workspace';
  const nonNoisyModified = gitStatusMap.modifiedFiles.filter(p => !isNoisyPath(p) && !isLikelyBinaryPath(p));
  const modifiedCount = nonNoisyModified.length;

  const baseMeta = (mode, curDir) => ({
    mode,
    root: rootReal,
    rootName,
    cwdRel,
    dir: curDir,
    parentDir: parentDirOf(curDir),
    query: clean,
    filter: filter || '',
    modifiedCount,
  });

  // 1. Explicit "Modified" filter tab: git-modified / untracked files (optionally fuzzy-filtered).
  if (filter === 'modified') {
    const scored = [];
    for (const rel of gitStatusMap.modifiedFiles) {
      const idx = rel.lastIndexOf('/');
      const name = idx >= 0 ? rel.slice(idx + 1) : rel;
      const inCwd = !cwdRel || inPrefix(rel, cwdRel);
      const inArea = areaPrefixes.some(p => inPrefix(rel, p)) || (!!cwdRel && inCwd);
      const noisy = isNoisyPath(rel);
      const binary = isLikelyBinaryPath(rel);
      if (clean) {
        const sc = scoreEntry(rel, name, clean, cleanLower, {
          isDir: false, inArea, inCwd, cwdRel, gitStatus: gitStatusMap.byPath.get(rel) || 'M', noisy, binary,
        });
        if (!sc) continue;
        scored.push({ item: makeFileItem(rel, rootReal, gitStatusMap, { inArea, inCwd, hl: sc.hl }), score: sc.score });
      } else {
        let score = 100;
        if (inArea) score += 40;
        else if (inCwd && cwdRel) score += 20;
        if (noisy) score -= 60;
        if (binary) score -= 40;
        scored.push({ item: makeFileItem(rel, rootReal, gitStatusMap, { inArea, inCwd }), score });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.item.path.localeCompare(b.item.path));
    const items = scored.slice(0, limit).map(x => x.item);
    await hydrateFileStats(rootReal, items);
    return {
      ...baseMeta('modified', ''),
      items,
      subItems: [],
      totalCount: scored.length,
      truncated: scored.length > limit,
      files: items,
    };
  }

  // 2. Pure folder browse: empty query OR query ending with '/' (e.g. `@`, `@v2/`, `@v2/ui/`).
  if (!clean || parsed.trailingSlash) {
    const targetDir = clean
      ? normalizeRelPrefix(clean)
      : (dir !== undefined && dir !== null ? normalizeRelPrefix(dir) : cwdRel);
    // Guard against invalid paths escaping root.
    let validDir = targetDir;
    try {
      const conf = confinePath(cwd, validDir, { scope });
      const st = await fsp.stat(conf.target);
      if (!st.isDirectory()) validDir = '';
    } catch {
      validDir = '';
    }
    const includeDot = validDir.split('/').some(seg => seg.startsWith('.'));
    const browsed = await listBrowseDirEntries(rootReal, validDir, snap, gitStatusMap, {
      inPrefix,
      areaPrefixes,
      cwdRel,
      limit: Math.max(limit, 120),
      includeDot,
    });
    let dirTotalCodeCount = 0;
    if (validDir) {
      const pref = validDir + '/';
      for (const f of snap.files) {
        if (!f.startsWith(pref)) continue;
        const base = f.slice(f.lastIndexOf('/') + 1);
        if ((base.startsWith('.') && base !== '.env.example') || isNoisyPath(f) || isLikelyBinaryPath(f)) continue;
        dirTotalCodeCount++;
      }
    }
    return {
      ...baseMeta('browse', validDir),
      dirTotalCodeCount,
      items: browsed.items,
      subItems: [],
      totalCount: browsed.totalCount,
      truncated: browsed.truncated,
      files: browsed.items.filter(x => x.type === 'file'),
    };
  }

  // 2b. Glob / extension / regex pattern mode: e.g. `@v2/**/*.js`, `@v2/ui/*.css`, `@*.{ts,tsx}`, `@v2/~comp|app`
  const patSpec = parsePatternQuery(clean);
  if (patSpec) {
    const scopeDir = patSpec.scopeDir || '';
    const scopePrefix = scopeDir ? scopeDir + '/' : '';
    const matched = [];
    const attachablePaths = [];
    if (patSpec.re && !patSpec.invalid) {
      for (let i = 0; i < snap.files.length; i++) {
        const rel = snap.files[i];
        if (scopePrefix && !rel.startsWith(scopePrefix)) continue;
        const idx = rel.lastIndexOf('/');
        const name = idx >= 0 ? rel.slice(idx + 1) : rel;
        const target = patSpec.kind === 'glob'
          ? (patSpec.matchBasename ? name : rel)
          : (scopePrefix ? rel.slice(scopePrefix.length) : rel);
        if (!patSpec.re.test(target)) continue;
        const inCwd = !cwdRel || inPrefix(rel, cwdRel);
        const inArea = areaPrefixes.some(p => inPrefix(rel, p)) || (!!cwdRel && inCwd);
        const item = makeFileItem(rel, rootReal, gitStatusMap, { inArea, inCwd });
        matched.push(item);
        if (!item.noisy && !item.binary && (!name.startsWith('.') || name === '.env.example')) {
          attachablePaths.push(rel);
        }
      }
    }
    matched.sort((a, b) =>
      Number(a.noisy) - Number(b.noisy)
      || Number(a.binary) - Number(b.binary)
      || Number(b.inArea) - Number(a.inArea)
      || a.path.localeCompare(b.path)
    );
    const items = matched.slice(0, limit);
    await hydrateFileStats(rootReal, items);
    return {
      ...baseMeta('pattern', scopeDir),
      patternKind: patSpec.kind,
      patternInvalid: Boolean(patSpec.invalid),
      attachablePaths: attachablePaths.slice(0, 50),
      attachableCount: attachablePaths.length,
      items,
      subItems: [],
      totalCount: matched.length,
      truncated: matched.length > limit,
      files: items,
    };
  }

  // 3. Scoped folder + filter: query contains '/' and the directory prefix exists (e.g. `@v2/ui/comp`, `@v2/comp`).
  const slashIdx = clean.lastIndexOf('/');
  if (slashIdx > 0) {
    const dirPart = normalizeRelPrefix(clean.slice(0, slashIdx));
    const tail = clean.slice(slashIdx + 1);
    const tailLower = tail.toLowerCase();
    let dirExists = snap.dirSet.has(dirPart);
    if (!dirExists) {
      try {
        const conf = confinePath(cwd, dirPart, { scope });
        dirExists = (await fsp.stat(conf.target)).isDirectory();
      } catch {}
    }

    if (dirExists) {
      const includeDot = tail.startsWith('.') || dirPart.split('/').some(seg => seg.startsWith('.'));
      const direct = await listBrowseDirEntries(rootReal, dirPart, snap, gitStatusMap, {
        inPrefix,
        areaPrefixes,
        cwdRel,
        limit: 500,
        includeDot,
      });
      const prefixLen = dirPart.length + 1;
      const directScored = [];
      for (const entry of direct.items) {
        const sc = scoreEntry(entry.path, entry.name, tail, tailLower, {
          isDir: entry.type === 'dir',
          inArea: entry.inArea,
          inCwd: entry.inCwd,
          cwdRel,
          gitStatus: entry.gitStatus || '',
          noisy: !!entry.noisy,
          binary: !!entry.binary,
          nameOffset: prefixLen,
          nameOnly: true,
        });
        if (!sc) continue;
        directScored.push({ item: { ...entry, hl: sc.hl }, score: sc.score });
      }
      directScored.sort((a, b) => b.score - a.score || Number(b.item.type === 'dir') - Number(a.item.type === 'dir') || a.item.name.localeCompare(b.item.name));

      // Also search deeper descendants under dirPart/ so `@v2/comp` still finds `v2/ui/composer.js`!
      const dirPrefix = dirPart + '/';
      const subScored = [];
      for (const d of snap.dirs) {
        if (!d.startsWith(dirPrefix)) continue;
        const subRel = d.slice(dirPrefix.length);
        if (!subRel.includes('/')) continue; // direct child already scored above
        const name = subRel.slice(subRel.lastIndexOf('/') + 1);
        if (!includeDot && name.startsWith('.')) continue;
        const inCwd = !cwdRel || inPrefix(d, cwdRel);
        const inArea = areaPrefixes.some(p => inPrefix(d, p)) || (!!cwdRel && inCwd);
        const sc = scoreEntry(subRel, name, tail, tailLower, {
          isDir: true, inArea, inCwd, cwdRel, gitStatus: gitStatusMap.modifiedDirs.has(d) ? 'M' : '', nameOffset: prefixLen,
        });
        if (!sc) continue;
        subScored.push({ item: makeDirItem(d, snap, gitStatusMap, { inArea, inCwd, hl: sc.hl }), score: sc.score });
      }
      for (const f of snap.files) {
        if (!f.startsWith(dirPrefix)) continue;
        const subRel = f.slice(dirPrefix.length);
        if (!subRel.includes('/')) continue; // direct child already scored above
        const name = subRel.slice(subRel.lastIndexOf('/') + 1);
        if (!includeDot && name.startsWith('.') && name !== '.env.example') continue;
        const inCwd = !cwdRel || inPrefix(f, cwdRel);
        const inArea = areaPrefixes.some(p => inPrefix(f, p)) || (!!cwdRel && inCwd);
        const sc = scoreEntry(subRel, name, tail, tailLower, {
          isDir: false,
          inArea,
          inCwd,
          cwdRel,
          gitStatus: gitStatusMap.byPath.get(f) || '',
          noisy: isNoisyPath(f),
          binary: isLikelyBinaryPath(f),
          nameOffset: prefixLen,
        });
        if (!sc) continue;
        subScored.push({ item: makeFileItem(f, rootReal, gitStatusMap, { inArea, inCwd, hl: sc.hl }), score: sc.score });
      }
      subScored.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path));

      const primaryItems = directScored.slice(0, limit).map(x => x.item);
      const subItems = subScored.slice(0, Math.min(24, limit)).map(x => x.item);
      await hydrateFileStats(rootReal, subItems);

      return {
        ...baseMeta('scoped', dirPart),
        items: primaryItems,
        subItems,
        totalCount: directScored.length + subScored.length,
        truncated: directScored.length > limit || subScored.length > Math.min(24, limit),
        files: [...primaryItems, ...subItems].filter(x => x.type === 'file'),
      };
    }
  }

  // 4. Repo-wide fuzzy search across BOTH folders and files (e.g. `@comp`, `@hands`, `@ui/comp`).
  const includeDot = clean.startsWith('.') || clean.includes('/.');
  const scored = [];

  for (let i = 0; i < snap.dirs.length; i++) {
    const d = snap.dirs[i];
    const idx = d.lastIndexOf('/');
    const name = idx >= 0 ? d.slice(idx + 1) : d;
    if (!includeDot && name.startsWith('.')) continue;
    const inCwd = !cwdRel || inPrefix(d, cwdRel);
    const inArea = areaPrefixes.some(p => inPrefix(d, p)) || (!!cwdRel && inCwd);
    const sc = scoreEntry(d, name, clean, cleanLower, {
      isDir: true, inArea, inCwd, cwdRel, gitStatus: gitStatusMap.modifiedDirs.has(d) ? 'M' : '',
    });
    if (!sc) continue;
    scored.push({ item: makeDirItem(d, snap, gitStatusMap, { inArea, inCwd, hl: sc.hl }), score: sc.score });
  }

  for (let i = 0; i < snap.files.length; i++) {
    const rel = snap.files[i];
    const idx = rel.lastIndexOf('/');
    const name = idx >= 0 ? rel.slice(idx + 1) : rel;
    if (!includeDot && name.startsWith('.') && name !== '.env.example') continue;
    const inCwd = !cwdRel || inPrefix(rel, cwdRel);
    const inArea = areaPrefixes.some(p => inPrefix(rel, p)) || (!!cwdRel && inCwd);
    const sc = scoreEntry(rel, name, clean, cleanLower, {
      isDir: false,
      inArea,
      inCwd,
      cwdRel,
      gitStatus: gitStatusMap.byPath.get(rel) || '',
      noisy: isNoisyPath(rel),
      binary: isLikelyBinaryPath(rel),
    });
    if (!sc) continue;
    scored.push({ item: makeFileItem(rel, rootReal, gitStatusMap, { inArea, inCwd, hl: sc.hl }), score: sc.score });
  }

  scored.sort((a, b) => b.score - a.score || a.item.path.length - b.item.path.length || a.item.path.localeCompare(b.item.path));
  const items = scored.slice(0, limit).map(x => x.item);
  await hydrateFileStats(rootReal, items);

  return {
    ...baseMeta('search', ''),
    items,
    subItems: [],
    totalCount: scored.length,
    truncated: scored.length > limit,
    files: items.filter(x => x.type === 'file'),
  };
}

async function searchFiles(cwd, query = '', opts = {}) {
  if (opts && opts.rich) {
    return searchFilesRich(cwd, query, opts);
  }
  const { limit = 40, area = '', scope = 'repo' } = opts || {};
  const { rootReal, cwdReal } = resolveWorkspaceRoot(cwd, scope);
  const q = String(query || '').trim();
  const qLower = q.toLowerCase();
  const cwdRel = rootReal !== cwdReal ? normalizeRelPrefix(path.relative(rootReal, cwdReal)) : '';
  const areaNorm = normalizeRelPrefix(area);
  // If area is project-relative (e.g. "bigspin-app/quiver") while rootReal is "bigspin-app",
  // also match the repo-relative tail ("quiver").
  const areaPrefixes = [];
  if (areaNorm) {
    areaPrefixes.push(areaNorm);
    const rootBase = path.basename(rootReal);
    if (areaNorm.startsWith(rootBase + '/')) areaPrefixes.push(areaNorm.slice(rootBase.length + 1));
  }

  const snap = await getRepoSnapshot(rootReal);
  const allFiles = snap.files;

  const inPrefix = (rel, pref) => !!pref && (rel === pref || rel.startsWith(pref + '/'));
  const scored = [];
  for (let i = 0; i < allFiles.length; i++) {
    const rel = allFiles[i];
    const base = path.basename(rel);
    if (!q && base.startsWith('.') && base !== '.env.example') continue;
    const inCwd = !cwdRel || inPrefix(rel, cwdRel);
    const inArea = areaPrefixes.some(p => inPrefix(rel, p)) || (!!cwdRel && inCwd);
    let score = 0;
    if (q) {
      const m = scoreText(rel, q);
      if (!m) continue;
      score = m.score;
      const baseLower = base.toLowerCase();
      if (baseLower === qLower) score += 80;
      else if (fileStemLower(base) === qLower) score += 55;
      else if (baseLower.startsWith(qLower)) score += 35;
    } else {
      // Empty query: prefer files in active area / cwd, shallower first.
      score = 100 - rel.split('/').length * 6;
    }
    if (inArea) score += 60;
    else if (inCwd && cwdRel) score += 45;
    if (isNoisyPath(rel)) score -= 45;
    score -= Math.min(24, Math.floor(rel.length / 18));
    scored.push({
      path: rel,
      name: base,
      root: rootReal,
      inCwd,
      inArea,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map(({ path: p, name, root, inCwd, inArea }) => ({
    path: p,
    name,
    root,
    inCwd,
    inArea,
  }));
}

async function readWorkspaceFile(cwd, relPath, { startLine = null, endLine = null, scope = 'cwd' } = {}) {
  const { target, rootReal } = confinePath(cwd, relPath, { scope });
  const st = await fsp.stat(target);
  if (!st.isFile()) throw Object.assign(new Error('Not a file.'), { status: 400 });
  if (st.size > 2 * 1024 * 1024) throw Object.assign(new Error('File is larger than 2 MB.'), { status: 413 });
  const buf = await fsp.readFile(target);
  // Quick binary check
  const sample = buf.subarray(0, Math.min(buf.length, 4096));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) throw Object.assign(new Error('Binary files cannot be opened in the text viewer.'), { status: 415 });
  }
  const content = buf.toString('utf8');
  const lines = content.split('\n');
  const absPath = target;
  if (startLine != null) {
    const s = Math.max(1, Number(startLine) || 1);
    const e = Math.min(lines.length, Math.max(s, Number(endLine) || s));
    return {
      path: relPath,
      absPath,
      root: rootReal,
      content: lines.slice(s - 1, e).join('\n'),
      fullLineCount: lines.length,
      startLine: s,
      endLine: e,
      mtimeMs: st.mtimeMs,
    };
  }
  return {
    path: relPath,
    absPath,
    root: rootReal,
    content,
    fullLineCount: lines.length,
    size: st.size,
    estTokens: Math.ceil(st.size / 4),
    mtimeMs: st.mtimeMs,
  };
}

// Read multiple workspace files or a folder's coding files in one roundtrip,
// with honest safety caps and explicit reporting of any skipped files.
async function readWorkspaceBatch(cwd, spec = {}, { scope = 'repo' } = {}) {
  const { rootReal } = resolveWorkspaceRoot(cwd, scope);
  const maxFiles = Math.max(1, Math.min(50, Number(spec && spec.maxFiles) || 30));
  const maxFileBytes = Math.max(16 * 1024, Math.min(2 * 1024 * 1024, Number(spec && spec.maxFileBytes) || 512 * 1024));
  const maxTotalBytes = Math.max(64 * 1024, Math.min(4 * 1024 * 1024, Number(spec && spec.maxTotalBytes) || 1536 * 1024));

  let candidatePaths = [];
  const skipped = [];

  if (Array.isArray(spec && spec.paths) && spec.paths.length) {
    candidatePaths = [...new Set(spec.paths.map(p => String(p || '').trim()).filter(Boolean))];
  } else if (spec && spec.modified) {
    const gitStatusMap = await getGitStatusMap(rootReal);
    for (const rel of gitStatusMap.modifiedFiles) {
      if (isNoisyPath(rel)) { skipped.push({ path: rel, reason: 'generated/lockfile' }); continue; }
      if (isLikelyBinaryPath(rel)) { skipped.push({ path: rel, reason: 'binary' }); continue; }
      candidatePaths.push(rel);
    }
  } else if (spec && typeof spec.dir === 'string') {
    const normDir = normalizeRelPrefix(spec.dir);
    const conf = confinePath(cwd, normDir, { scope });
    const st = await fsp.stat(conf.target);
    if (!st.isDirectory()) throw Object.assign(new Error('Not a folder.'), { status: 400 });
    const snap = await getRepoSnapshot(rootReal);
    let direct = (snap.dirDirectFiles.get(normDir) || []).slice();
    // If snapshot didn't include files (e.g. freshly created files), fall back to disk readdir.
    if (!direct.length) {
      try {
        const ents = await fsp.readdir(conf.target, { withFileTypes: true });
        for (const e of ents) {
          if (!e.isFile() || SKIP_DIRS.has(e.name)) continue;
          direct.push(normDir ? `${normDir}/${e.name}` : e.name);
        }
      } catch {}
    }
    let pool = direct;
    // If folder has no direct files (or recursive explicitly requested) and a modest recursive file set, gather descendants.
    if ((spec.recursive || !pool.length) && normDir) {
      const pref = normDir + '/';
      pool = snap.files.filter(f => f.startsWith(pref));
    }
    pool.sort((a, b) => a.localeCompare(b));
    for (const rel of pool) {
      const base = path.basename(rel);
      if (base.startsWith('.') && base !== '.env.example') { skipped.push({ path: rel, reason: 'hidden' }); continue; }
      if (isNoisyPath(rel)) { skipped.push({ path: rel, reason: 'generated/lockfile' }); continue; }
      if (isLikelyBinaryPath(rel)) { skipped.push({ path: rel, reason: 'binary' }); continue; }
      candidatePaths.push(rel);
    }
  } else {
    throw Object.assign(new Error('Specify paths, dir, or modified.'), { status: 400 });
  }

  const files = [];
  let totalBytes = 0;
  for (const rel of candidatePaths) {
    if (files.length >= maxFiles) {
      skipped.push({ path: rel, reason: `limit (${maxFiles} files)` });
      continue;
    }
    try {
      const { target } = confinePath(cwd, rel, { scope });
      const st = await fsp.stat(target);
      if (!st.isFile()) { skipped.push({ path: rel, reason: 'not a file' }); continue; }
      if (st.size > maxFileBytes) {
        skipped.push({ path: rel, reason: `too large (${Math.ceil(st.size / 1024)} KB)` });
        continue;
      }
      if (totalBytes + st.size > maxTotalBytes && files.length > 0) {
        skipped.push({ path: rel, reason: 'batch size limit' });
        continue;
      }
      const buf = await fsp.readFile(target);
      const sample = buf.subarray(0, Math.min(buf.length, 4096));
      let isBin = false;
      for (let i = 0; i < sample.length; i++) {
        if (sample[i] === 0) { isBin = true; break; }
      }
      if (isBin) { skipped.push({ path: rel, reason: 'binary' }); continue; }
      const content = buf.toString('utf8');
      totalBytes += st.size;
      files.push({
        path: rel,
        absPath: target,
        root: rootReal,
        content,
        fullLineCount: content.split('\n').length,
        size: st.size,
        estTokens: Math.ceil(st.size / 4),
        mtimeMs: st.mtimeMs,
      });
    } catch (e) {
      skipped.push({ path: rel, reason: e.message || 'unreadable' });
    }
  }

  return {
    files,
    skipped,
    totalBytes,
    totalEstTokens: Math.ceil(totalBytes / 4),
  };
}

async function writeWorkspaceFile(cwd, relPath, content, { scope = 'cwd' } = {}) {
  const { target, rootReal } = confinePath(cwd, relPath, { scope });
  const tmp = `${target}.chattering-v2-${process.pid}-${Date.now()}.tmp`;
  await fsp.writeFile(tmp, String(content == null ? '' : content), 'utf8');
  await fsp.rename(tmp, target);
  invalidateRepoCache(rootReal);
  const st = await fsp.stat(target);
  return { ok: true, path: relPath, mtimeMs: st.mtimeMs, size: st.size };
}

function groupOfDiffPath(relPath) {
  const p = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const idx = p.indexOf('/');
  return idx > 0 ? p.slice(0, idx) : '(root)';
}

function splitDiffByFile(rawDiff) {
  const map = new Map();
  if (!rawDiff) return map;
  const chunks = String(rawDiff).split(/(?=^diff --git )/m);
  for (const ch of chunks) {
    if (!ch.trim()) continue;
    const m = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(ch);
    const key = m ? m[2] : '';
    if (key) map.set(key, (map.get(key) || '') + ch);
  }
  return map;
}

async function resolveDefaultBaseBranch(gitRoot) {
  for (const ref of ['origin/main', 'main', 'origin/master', 'master']) {
    try {
      const sha = (await execGit(gitRoot, ['rev-parse', '--verify', '--quiet', ref], { timeout: 3000 })).trim();
      if (sha) {
        const mb = (await execGit(gitRoot, ['merge-base', ref, 'HEAD'], { timeout: 4000 })).trim();
        if (mb) return { ref, base: mb };
      }
    } catch {}
  }
  return null;
}

async function gitDiff(cwd, opts = {}) {
  const mode = opts && opts.mode === 'branch' ? 'branch' : 'working';
  const fileFilter = opts && typeof opts.file === 'string' ? opts.file.trim() : '';
  const areaNorm = normalizeRelPrefix(opts && opts.area);
  const maxDiffChars = Number(opts && opts.maxDiffChars) > 0 ? Number(opts.maxDiffChars) : 240000;

  let gitRoot = '';
  try {
    gitRoot = (await execGit(cwd, ['rev-parse', '--show-toplevel'], { timeout: 4000 })).trim();
  } catch {
    return { isGit: false, mode, branch: '', repoRoot: '', files: [], groups: [], diff: '' };
  }

  let branch = '';
  let files = [];
  let stagedDiff = '';
  let unstagedDiff = '';
  let baseRef = '';
  let baseCommit = '';

  try {
    const statusOut = await execGit(gitRoot, ['status', '--porcelain=v1', '--branch'], { timeout: 6000, maxBuffer: 4 * 1024 * 1024 });
    const lines = String(statusOut || '').split('\n').filter(Boolean);
    branch = lines[0] && lines[0].startsWith('## ') ? lines[0].slice(3) : '';

    if (mode === 'working') {
      for (const l of lines.slice(1)) {
        const x = l[0] || ' ';
        const y = l[1] || ' ';
        const rawPath = l.slice(3).trim();
        const filePath = rawPath.includes(' -> ') ? rawPath.split(' -> ').pop().trim() : rawPath;
        const staged = x !== ' ' && x !== '?';
        const unstaged = y !== ' ';
        const untracked = x === '?' && y === '?';
        const grp = groupOfDiffPath(filePath);
        files.push({
          status: (x + y).trim() || 'M',
          staged,
          unstaged,
          untracked,
          path: filePath,
          group: grp,
          pkg: grp,
          noisy: isNoisyPath(filePath),
        });
      }
      const pathArgs = fileFilter ? ['--', fileFilter] : [];
      const [sDiff, uDiff] = await Promise.all([
        execGit(gitRoot, ['diff', '--no-color', '--cached', ...pathArgs], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }).catch(() => ''),
        execGit(gitRoot, ['diff', '--no-color', ...pathArgs], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 }).catch(() => ''),
      ]);
      stagedDiff = String(sDiff || '');
      unstagedDiff = String(uDiff || '');
    } else {
      const baseInfo = await resolveDefaultBaseBranch(gitRoot);
      if (baseInfo) {
        baseRef = baseInfo.ref;
        baseCommit = baseInfo.base;
        const nameOut = await execGit(gitRoot, ['diff', '--name-status', `${baseCommit}...HEAD`], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }).catch(() => '');
        for (const l of String(nameOut || '').split('\n').filter(Boolean)) {
          const parts = l.split('\t');
          const st = parts[0] || 'M';
          const filePath = parts[parts.length - 1] || '';
          if (!filePath) continue;
          const grp = groupOfDiffPath(filePath);
          files.push({
            status: st,
            staged: false,
            unstaged: false,
            untracked: false,
            path: filePath,
            group: grp,
            pkg: grp,
            noisy: isNoisyPath(filePath),
          });
        }
        const pathArgs = fileFilter ? ['--', fileFilter] : [];
        unstagedDiff = String(await execGit(gitRoot, ['diff', '--no-color', `${baseCommit}...HEAD`, ...pathArgs], {
          timeout: 10000,
          maxBuffer: 8 * 1024 * 1024,
        }).catch(() => ''));
      }
    }
  } catch {
    return { isGit: false, mode, branch: '', repoRoot: gitRoot, files: [], groups: [], diff: '' };
  }

  // Filter out noisy diffs from the default combined diff blob (they stay inspectable on click via fileFilter).
  const rawCombined = mode === 'working'
    ? [stagedDiff && `# Staged changes\n${stagedDiff}`, unstagedDiff].filter(Boolean).join('\n')
    : unstagedDiff;
  let finalDiff = rawCombined;
  if (!fileFilter && files.some(f => f.noisy)) {
    const byFile = splitDiffByFile(stagedDiff + '\n' + unstagedDiff);
    const kept = [];
    for (const [k, chunk] of byFile) {
      if (!isNoisyPath(k)) kept.push(chunk);
    }
    if (kept.length) finalDiff = kept.join('');
  }
  const truncated = finalDiff.length > maxDiffChars;
  finalDiff = finalDiff.slice(0, maxDiffChars);

  // Build package/area groups, sorting active area first and noisy files last within groups.
  const groupMap = new Map();
  for (const f of files) {
    if (!groupMap.has(f.group)) groupMap.set(f.group, []);
    groupMap.get(f.group).push(f);
  }
  const groups = [...groupMap.entries()].map(([name, items]) => ({
    name,
    count: items.length,
    noisyCount: items.filter(x => x.noisy).length,
    inArea: !!areaNorm && (name === areaNorm || areaNorm.endsWith('/' + name) || name.startsWith(areaNorm + '/')),
    files: items.sort((a, b) => Number(a.noisy) - Number(b.noisy) || a.path.localeCompare(b.path)),
  })).sort((a, b) => Number(b.inArea) - Number(a.inArea) || b.count - a.count || a.name.localeCompare(b.name));

  return {
    isGit: true,
    mode,
    branch,
    baseRef,
    baseCommit,
    repoRoot: gitRoot,
    files,
    groups,
    diff: finalDiff,
    truncated,
  };
}

module.exports = {
  projectsRoot,
  notesDir,
  listProjects,
  browseFolders,
  ensureLooseDir,
  loadProjectMemory,
  listDirectory,
  searchFiles,
  searchFilesRich,
  readWorkspaceFile,
  readWorkspaceBatch,
  writeWorkspaceFile,
  gitDiff,
  findEnclosingGitRoot,
  isNoisyPath,
  isLikelyBinaryPath,
  invalidateRepoCache,
  detectPackages,
};
