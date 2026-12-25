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

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'target', 'dist', 'build', '.next',
  '.cache', '__pycache__', '.mypy_cache', '.pytest_cache', '.direnv', 'result',
]);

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

  async function walk(dir, depth) {
    if (depth > 3 || byPath.size >= 160) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const isDirectChild = depth === 1;
      const isGit = fs.existsSync(path.join(full, '.git'));
      const hasMarker = isGit || isDirectChild || PROJECT_MARKERS.some(m => fs.existsSync(path.join(full, m)));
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
      // Recurse into non-git umbrella folders (or depth 1-2 folders) so sub-projects are discoverable too.
      if (depth < 3 && !isGit) {
        await walk(full, depth + 1);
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

// Load project memory for ANY folder — works identically for EVERY AI agent!
// Combines ~/notes/chattering/projects/<slug>-*/{overview,intent,environment,status}.md
// and local AGENTS.md / CLAUDE.md when present, with section- and tier-aware
// budgeting (never slicing mid-word or letting Intent evidence starve status/env).
async function loadProjectMemory(cwd, env = process.env, {
  skipHubNotes = false,
  budgetChars = DEFAULT_MEMORY_BUDGET_CHARS,
  raw = false,
} = {}) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const name = path.basename(cwd);
  const hubDocs = [];
  const localRules = [];
  let readme = null;

  // 1. Chattering notes project memory (skipped when the hub already loaded shared NOTES_DIR memory)
  if (!skipHubNotes) {
    const memRoot = path.join(notesDir(env), 'projects');
    try {
      const dirs = await fsp.readdir(memRoot, { withFileTypes: true });
      const match = dirs.find(d => d.isDirectory() && d.name.replace(/-[0-9a-f]{6,12}$/i, '').toLowerCase() === name.toLowerCase());
      if (match) {
        const mdir = path.join(memRoot, match.name);
        for (const fname of ['overview.md', 'intent.md', 'environment.md', 'status.md']) {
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

  // 2. Local project instructions (AGENTS.md / CLAUDE.md)
  for (const fname of ['AGENTS.md', 'CLAUDE.md']) {
    const fp = path.join(cwd, fname);
    try {
      const txt = (await fsp.readFile(fp, 'utf8')).trim();
      if (txt) {
        localRules.push({ name: fname, text: txt, path: fp });
      }
    } catch {}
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
  });
}

function confinePath(cwd, relPath) {
  if (!cwd || !path.isAbsolute(cwd)) throw Object.assign(new Error('Invalid workspace folder.'), { status: 400 });
  const rootReal = fs.realpathSync(cwd);
  const joined = path.resolve(rootReal, String(relPath || ''));
  if (joined !== rootReal && !joined.startsWith(rootReal + path.sep)) {
    throw Object.assign(new Error('Path is outside the workspace folder.'), { status: 403 });
  }
  return { rootReal, target: joined };
}

async function listDirectory(cwd, relPath = '') {
  const { rootReal, target } = confinePath(cwd, relPath);
  const entries = await fsp.readdir(target, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const abs = path.join(target, e.name);
    const rel = path.relative(rootReal, abs);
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
  return out;
}

async function searchFiles(cwd, query = '', { limit = 40 } = {}) {
  const rootReal = fs.realpathSync(cwd);
  const q = String(query || '').trim().toLowerCase();
  const results = [];
  const stack = [''];
  let visited = 0;

  while (stack.length && results.length < limit && visited < 4000) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootReal, relDir) : rootReal;
    let entries;
    try { entries = await fsp.readdir(absDir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      visited++;
      if (SKIP_DIRS.has(e.name)) continue;
      if (e.name.startsWith('.') && e.name !== '.env.example' && !q.startsWith('.')) continue;
      const rel = relDir ? path.join(relDir, e.name) : e.name;
      if (e.isDirectory()) {
        stack.push(rel);
      } else if (e.isFile()) {
        if (!q || rel.toLowerCase().includes(q)) {
          results.push({ path: rel, name: e.name });
          if (results.length >= limit) break;
        }
      }
    }
  }
  if (q) {
    results.sort((a, b) => {
      const aBase = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bBase = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return aBase - bBase || a.path.length - b.path.length;
    });
  }
  return results;
}

async function readWorkspaceFile(cwd, relPath, { startLine = null, endLine = null } = {}) {
  const { target } = confinePath(cwd, relPath);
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
  if (startLine != null) {
    const s = Math.max(1, Number(startLine) || 1);
    const e = Math.min(lines.length, Math.max(s, Number(endLine) || s));
    return {
      path: relPath,
      content: lines.slice(s - 1, e).join('\n'),
      fullLineCount: lines.length,
      startLine: s,
      endLine: e,
      mtimeMs: st.mtimeMs,
    };
  }
  return {
    path: relPath,
    content,
    fullLineCount: lines.length,
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

async function writeWorkspaceFile(cwd, relPath, content) {
  const { target } = confinePath(cwd, relPath);
  const tmp = `${target}.chattering-v2-${process.pid}-${Date.now()}.tmp`;
  await fsp.writeFile(tmp, String(content == null ? '' : content), 'utf8');
  await fsp.rename(tmp, target);
  const st = await fsp.stat(target);
  return { ok: true, path: relPath, mtimeMs: st.mtimeMs, size: st.size };
}

function gitDiff(cwd) {
  return new Promise(resolve => {
    execFile('git', ['status', '--short', '--branch'], { cwd, timeout: 5000, maxBuffer: 2 * 1024 * 1024 }, (err, statusOut) => {
      if (err) return resolve({ isGit: false, branch: '', files: [], diff: '' });
      const lines = String(statusOut || '').split('\n').filter(Boolean);
      const branch = lines[0] && lines[0].startsWith('## ') ? lines[0].slice(3) : '';
      const files = lines.slice(1).map(l => ({ status: l.slice(0, 2).trim(), path: l.slice(3).trim() }));
      execFile('git', ['diff', '--no-color'], { cwd, timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (dErr, diffOut) => {
        resolve({
          isGit: true,
          branch,
          files,
          diff: dErr ? '' : String(diffOut || '').slice(0, 120000),
        });
      });
    });
  });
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
  readWorkspaceFile,
  writeWorkspaceFile,
  gitDiff,
};
