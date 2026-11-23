'use strict';
// Workspace files, project discovery, project memory loader, @-search, and git
// status — runs inside the person's Hands worker so OS permissions govern access.

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const { execFile } = require('node:child_process');
const { homeDir } = require('./sandbox.js');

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

// Discover projects under ~/Projects plus any memory folders under ~/notes/chattering/projects.
async function listProjects(env = process.env) {
  const root = projectsRoot(env);
  const byPath = new Map();
  try {
    const entries = await fsp.readdir(root, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(root, e.name);
      let mtimeMs = 0;
      try { mtimeMs = (await fsp.stat(full)).mtimeMs; } catch {}
      const isGit = fs.existsSync(path.join(full, '.git'));
      byPath.set(full, {
        id: e.name,
        name: e.name,
        path: full,
        isGit,
        hasMemory: false,
        mtimeMs,
      });
    }
  } catch {}

  // Match existing Chattering project memory directories (~notes/chattering/projects/<slug>-<hash>).
  const memRoot = path.join(notesDir(env), 'projects');
  try {
    const dirs = await fsp.readdir(memRoot, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const slug = d.name.replace(/-[0-9a-f]{6,12}$/i, '');
      for (const proj of byPath.values()) {
        if (proj.name.toLowerCase() === slug.toLowerCase()) {
          proj.hasMemory = true;
          proj.memoryDir = path.join(memRoot, d.name);
        }
      }
    }
  } catch {}

  return [...byPath.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
}

// Load project memory for ANY folder — works identically for EVERY AI agent!
// Combines ~/notes/chattering/projects/<slug>-*/{overview,intent,environment,status}.md
// and local AGENTS.md / CLAUDE.md when present.
async function loadProjectMemory(cwd, env = process.env, { skipHubNotes = false } = {}) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  const name = path.basename(cwd);
  const sections = [];
  const sources = [];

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
              sections.push(`## ${fname.replace(/\.md$/, '')}\n${txt}`);
              sources.push(fp);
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
        sections.push(`## ${fname}\n${txt.slice(0, 8000)}`);
        sources.push(fp);
      }
    } catch {}
  }

  if (!sections.length) {
    // Fallback: README.md snippet so every project still has useful quick context
    const readme = path.join(cwd, 'README.md');
    try {
      const txt = (await fsp.readFile(readme, 'utf8')).trim();
      if (txt) {
        sections.push(`## README.md\n${txt.slice(0, 6000)}`);
        sources.push(readme);
      }
    } catch {}
  }

  if (!sections.length) return null;
  const fullText = sections.join('\n\n').slice(0, 24000);
  return {
    id: `mem_${name}`,
    kind: 'project-memory',
    label: `Project Memory · ${name}`,
    projectName: name,
    sources,
    charCount: fullText.length,
    text: fullText,
  };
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
  loadProjectMemory,
  listDirectory,
  searchFiles,
  readWorkspaceFile,
  writeWorkspaceFile,
  gitDiff,
};
