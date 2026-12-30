'use strict';
// v2/hands/compute-graph-ops.js — Per-account OS-level operations for
// Chattering Compute Graph.
//
// Loaded ONLY by `v2/hands/worker.js` (NEVER `require()`d by `server.js` or
// `compute-graph/`), so OS account permissions govern every workspace read,
// git worktree, merge, and verifier command (design/106, disk-ratchet clean).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');

const { findBin, homeDir, cleanChildEnv } = require('./sandbox.js');
const { USE_PROCESS_GROUP, signalProcessTree } = require('./adapters/base.js');
const { normalizeRepoPath, pathsOverlap } = require('../../compute-graph/schema.js');

let acorn = null;
try {
  acorn = require('../../vendor/acorn/8.19.0/acorn.js');
} catch {}

const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.cache', '.venv', 'venv', 'target',
  '__pycache__', '.next', '.nuxt', '.gradle', '.kotlin', 'vendor', 'coverage',
  '.chattering-cg',
]);

const PROBE_TOOLS = Object.freeze([
  'node', 'npm', 'npx', 'git', 'rg', 'bwrap', 'python3', 'pytest', 'uv',
  'cargo', 'rustc', 'go', 'tsc', 'lean', 'lake', 'quint', 'make', 'nix',
  'gh', 'docker', 'sqlite3', 'sh', 'bash',
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.rs', '.go',
  '.c', '.h', '.cpp', '.hpp', '.java', '.kt', '.rb', '.sh', '.lean', '.md', '.sql', '.json',
]);

function safeStem(raw, fallback = 'id') {
  return String(raw || fallback).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || fallback;
}

function sha256Text(text) {
  return 'sha256:' + crypto.createHash('sha256').update(String(text)).digest('hex');
}

function execGit(args, cwd, { env = process.env, timeoutMs = 30000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, env, timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function cgWorktreesRoot(env = process.env) {
  const cacheBase = env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME)
    ? env.XDG_CACHE_HOME
    : path.join(homeDir(env), '.cache');
  return path.join(cacheBase, 'chattering', 'cg-worktrees');
}

function resolveInsideRoot(rootDir, relPath) {
  const norm = normalizeRepoPath(relPath);
  if (!norm.ok) throw Object.assign(new Error(norm.error), { status: 400, code: 'INVALID_PATH' });
  const realRoot = fs.realpathSync(rootDir);
  const abs = path.resolve(realRoot, norm.normalized);
  if (abs !== realRoot && !abs.startsWith(realRoot + path.sep)) {
    throw Object.assign(new Error(`Path escapes workspace root: "${relPath}"`), { status: 403, code: 'PATH_ESCAPE' });
  }
  if (fs.existsSync(abs)) {
    const realTarget = fs.realpathSync(abs);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw Object.assign(new Error(`Symlink escapes workspace root: "${relPath}"`), { status: 403, code: 'PATH_ESCAPE' });
    }
  }
  return { abs, rel: norm.normalized };
}

// ---- Zero-Dep AST & Structural Outline Extraction ---------------------------

function extractJsOutline(source) {
  const imports = [];
  const exportsList = [];
  const symbols = [];
  if (!acorn) return { imports, exports: exportsList, symbols };

  let ast = null;
  for (const sourceType of ['script', 'module']) {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true, allowReturnOutsideFunction: true });
      break;
    } catch {}
  }
  if (!ast || !Array.isArray(ast.body)) return { imports, exports: exportsList, symbols };

  const addUnique = (arr, val) => { if (val && !arr.includes(val)) arr.push(val); };

  for (const stmt of ast.body) {
    if (!stmt) continue;
    if (stmt.type === 'FunctionDeclaration' && stmt.id && stmt.id.name) {
      addUnique(symbols, `fn ${stmt.id.name}:${stmt.loc.start.line}`);
    } else if (stmt.type === 'ClassDeclaration' && stmt.id && stmt.id.name) {
      addUnique(symbols, `class ${stmt.id.name}:${stmt.loc.start.line}`);
    } else if (stmt.type === 'ImportDeclaration' && stmt.source && typeof stmt.source.value === 'string') {
      addUnique(imports, stmt.source.value);
    } else if (stmt.type === 'ExportNamedDeclaration') {
      if (stmt.declaration) {
        if (stmt.declaration.id && stmt.declaration.id.name) {
          addUnique(exportsList, stmt.declaration.id.name);
          addUnique(symbols, `export ${stmt.declaration.id.name}:${stmt.loc.start.line}`);
        } else if (Array.isArray(stmt.declaration.declarations)) {
          for (const d of stmt.declaration.declarations) {
            if (d.id && d.id.name) addUnique(exportsList, d.id.name);
          }
        }
      }
      for (const spec of stmt.specifiers || []) {
        if (spec.exported && spec.exported.name) addUnique(exportsList, spec.exported.name);
      }
    } else if (stmt.type === 'VariableDeclaration') {
      for (const d of stmt.declarations || []) {
        if (d.init && d.init.type === 'CallExpression' && d.init.callee && d.init.callee.name === 'require') {
          const arg0 = d.init.arguments && d.init.arguments[0];
          if (arg0 && arg0.type === 'Literal' && typeof arg0.value === 'string') addUnique(imports, arg0.value);
        } else if (d.init && (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression') && d.id && d.id.name) {
          addUnique(symbols, `fn ${d.id.name}:${stmt.loc.start.line}`);
        }
      }
    } else if (stmt.type === 'ExpressionStatement' && stmt.expression && stmt.expression.type === 'AssignmentExpression') {
      const { left, right } = stmt.expression;
      const isModExports = left && left.type === 'MemberExpression'
        && left.object && left.object.name === 'module'
        && left.property && left.property.name === 'exports';
      if (isModExports && right) {
        if (right.type === 'ObjectExpression') {
          for (const prop of right.properties || []) {
            const k = prop.key && (prop.key.name || prop.key.value);
            if (k) addUnique(exportsList, String(k));
          }
        } else if (right.type === 'Identifier') {
          addUnique(exportsList, right.name);
        }
      }
    }
  }
  return { imports, exports: exportsList, symbols };
}

function extractGenericOutline(source, ext) {
  const imports = [];
  const exportsList = [];
  const symbols = [];
  const lines = source.split('\n');
  const maxLines = Math.min(lines.length, 600);

  for (let i = 0; i < maxLines; i++) {
    const line = lines[i];
    const ln = i + 1;
    if (ext === '.ts' || ext === '.tsx' || ext === '.jsx') {
      const imp = /^\s*import\s+.*?from\s+['"]([^'"]+)['"]/.exec(line);
      if (imp) imports.push(imp[1]);
      const exp = /^\s*export\s+(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z0-9_$]+)/.exec(line);
      if (exp) { exportsList.push(exp[1]); symbols.push(`${exp[1]}:${ln}`); }
    } else if (ext === '.py') {
      const imp = /^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/.exec(line);
      if (imp) imports.push(imp[1] || imp[2]);
      const def = /^(?:async\s+)?(?:def|class)\s+([A-Za-z0-9_]+)/.exec(line);
      if (def) symbols.push(`${def[1]}:${ln}`);
    } else if (ext === '.rs') {
      const sym = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z0-9_]+)/.exec(line);
      if (sym) {
        symbols.push(`${sym[1]}:${ln}`);
        if (/^\s*pub\b/.test(line)) exportsList.push(sym[1]);
      }
    } else if (ext === '.go') {
      const sym = /^func\s+(?:\([^)]+\)\s*)?([A-Za-z0-9_]+)|^type\s+([A-Za-z0-9_]+)\s+/.exec(line);
      if (sym) symbols.push(`${sym[1] || sym[2]}:${ln}`);
    } else if (ext === '.lean') {
      const sym = /^(?:def|theorem|lemma|structure|inductive|class)\s+([A-Za-z0-9_.]+)/.exec(line);
      if (sym) symbols.push(`${sym[1]}:${ln}`);
    } else if (ext === '.md') {
      const h = /^#{1,2}\s+(.+)$/.exec(line);
      if (h) symbols.push(h[1].trim().slice(0, 50));
    }
    if (symbols.length >= 20) break;
  }
  return {
    imports: [...new Set(imports)],
    exports: [...new Set(exportsList)],
    symbols: [...new Set(symbols)],
  };
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

// ---- 1. Ground-Truth Harvester (0 LLM tokens) --------------------------------

async function cgHarvestGroundTruth({ cwd, maxFiles = 300, maxOutlineFiles = 120 } = {}, env = process.env) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw Object.assign(new Error('Workspace directory does not exist.'), { status: 400 });
  }
  const realCwd = fs.realpathSync(cwd);

  // Git probe + workspace hash
  let isGit = false;
  let repoRoot = realCwd;
  let headCommit = null;
  let branch = null;
  let dirty = false;
  let dirtyFiles = [];

  const top = await execGit(['rev-parse', '--show-toplevel'], realCwd, { env });
  if (top.ok && top.stdout.trim()) {
    isGit = true;
    repoRoot = top.stdout.trim();
    const head = await execGit(['rev-parse', 'HEAD'], repoRoot, { env });
    if (head.ok && head.stdout.trim()) headCommit = head.stdout.trim();
    const br = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { env });
    if (br.ok) branch = br.stdout.trim();
    const st = await execGit(['status', '--porcelain'], repoRoot, { env });
    if (st.ok && st.stdout.trim()) {
      dirty = true;
      dirtyFiles = st.stdout.trim().split('\n').map(l => l.slice(3).trim()).filter(Boolean).sort();
    }
  }

  // Probe real host binaries on PATH
  const installedTools = [];
  for (const t of PROBE_TOOLS) {
    if (findBin(t, env)) installedTools.push(t);
  }

  // Read actual project manifests (no hallucinated deps)
  const manifests = {};
  const pkg = readJsonSafe(path.join(repoRoot, 'package.json'));
  if (pkg) {
    manifests.packageJson = {
      name: pkg.name || null,
      version: pkg.version || null,
      engines: pkg.engines || null,
      scripts: pkg.scripts || {},
      dependencies: pkg.dependencies || {},
      devDependencies: pkg.devDependencies || {},
    };
  }
  const rtPkg = readJsonSafe(path.join(repoRoot, 'runtime', 'package.json'));
  if (rtPkg) {
    manifests.runtimePackageJson = { dependencies: rtPkg.dependencies || {} };
  }
  const vendorDir = path.join(repoRoot, 'vendor');
  if (fs.existsSync(vendorDir)) {
    try {
      manifests.vendored = fs.readdirSync(vendorDir).sort();
    } catch {}
  }
  for (const mName of ['pyproject.toml', 'Cargo.toml', 'go.mod', 'lakefile.lean', 'lakefile.toml', 'Makefile']) {
    if (fs.existsSync(path.join(repoRoot, mName))) {
      manifests[mName] = 'present';
    }
  }

  // Collect repo files (prefer `git ls-files`, fallback to clean walk)
  let relFiles = [];
  if (isGit) {
    const ls = await execGit(['ls-files', '--cached', '--others', '--exclude-standard'], repoRoot, { env, maxBuffer: 16 * 1024 * 1024 });
    if (ls.ok) {
      relFiles = ls.stdout.split('\n').map(s => s.trim()).filter(Boolean);
    }
  }
  if (!relFiles.length) {
    const walk = (dir, relBase) => {
      if (relFiles.length >= maxFiles * 3) return;
      let ents;
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (SKIP_DIRS.has(e.name)) continue;
        const full = path.join(dir, e.name);
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        if (e.isDirectory()) walk(full, rel);
        else if (e.isFile()) relFiles.push(rel);
      }
    };
    walk(repoRoot, '');
  }

  // Filter out skipped dirs & binary-looking artifacts, sort deterministically
  const filtered = relFiles
    .filter(rel => {
      const parts = rel.split('/');
      if (parts.some(p => SKIP_DIRS.has(p))) return false;
      const ext = path.extname(rel).toLowerCase();
      return CODE_EXTS.has(ext) || !ext;
    })
    .sort()
    .slice(0, maxFiles);

  const fileEntries = [];
  let outlined = 0;
  for (const rel of filtered) {
    const abs = path.join(repoRoot, rel);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    const ext = path.extname(rel).toLowerCase();
    let outline = { imports: [], exports: [], symbols: [] };
    if (outlined < maxOutlineFiles && st.size <= 256 * 1024) {
      try {
        const src = fs.readFileSync(abs, 'utf8');
        if (!src.includes('\0')) {
          outline = (ext === '.js' || ext === '.mjs' || ext === '.cjs')
            ? extractJsOutline(src)
            : extractGenericOutline(src, ext);
          outlined++;
        }
      } catch {}
    }
    fileEntries.push({
      path: rel,
      bytes: st.size,
      ext,
      imports: outline.imports,
      exports: outline.exports,
      symbols: outline.symbols,
      rank: 0,
    });
  }

  // Reference-based importance ranking (files imported by more peers rank higher)
  const byPath = new Map(fileEntries.map(f => [f.path, f]));
  for (const f of fileEntries) {
    const dir = path.posix.dirname(f.path);
    for (const imp of f.imports) {
      if (!imp.startsWith('.')) continue;
      const resolved = path.posix.normalize(dir === '.' ? imp : `${dir}/${imp}`);
      const cands = [resolved, `${resolved}.js`, `${resolved}.ts`, `${resolved}.mjs`, `${resolved}/index.js`, `${resolved}/index.ts`];
      for (const c of cands) {
        const target = byPath.get(c);
        if (target) {
          target.rank += 1;
          break;
        }
      }
    }
  }

  // Compute deterministic workspaceHash (HEAD + dirty file contents)
  const dirtyDigests = [];
  for (const df of dirtyFiles.slice(0, 200)) {
    const abs = path.join(repoRoot, df);
    try {
      const buf = fs.readFileSync(abs);
      dirtyDigests.push(`${df}:${crypto.createHash('sha256').update(buf).digest('hex')}`);
    } catch {
      dirtyDigests.push(`${df}:deleted`);
    }
  }
  const workspaceHash = sha256Text(JSON.stringify({
    headCommit: headCommit || 'no-git',
    dirtyDigests,
    fileCount: fileEntries.length,
  }));

  return {
    isGit,
    repoRoot,
    headCommit,
    branch,
    dirty,
    dirtyFiles,
    workspaceHash,
    installedTools: installedTools.sort(),
    manifests,
    fileCount: fileEntries.length,
    files: fileEntries,
  };
}

// ---- 2. Safe Targeted File Slice Reader --------------------------------------

async function cgReadFileSlice({ cwd, files = [], maxBytesPerFile = 48 * 1024, maxTotalBytes = 160 * 1024 } = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw Object.assign(new Error('Workspace directory does not exist.'), { status: 400 });
  }
  const out = [];
  let totalBytes = 0;

  for (const spec of Array.isArray(files) ? files : []) {
    const relPath = typeof spec === 'string' ? spec : (spec && spec.path);
    if (!relPath) continue;
    const { abs, rel } = resolveInsideRoot(cwd, relPath);
    if (!fs.existsSync(abs)) {
      out.push({ path: rel, missing: true, content: '', bytes: 0, truncated: false, sha256: null });
      continue;
    }
    const raw = fs.readFileSync(abs, 'utf8');
    let text = raw;
    if (typeof spec === 'object' && (Number.isInteger(spec.startLine) || Number.isInteger(spec.endLine))) {
      const lines = raw.split('\n');
      const s = Math.max(1, Number(spec.startLine) || 1);
      const e = Math.min(lines.length, Number(spec.endLine) || lines.length);
      text = lines.slice(s - 1, e).join('\n');
    }
    const remaining = Math.max(0, maxTotalBytes - totalBytes);
    const cap = Math.min(maxBytesPerFile, remaining);
    let truncated = false;
    if (Buffer.byteLength(text, 'utf8') > cap) {
      text = Buffer.from(text, 'utf8').subarray(0, cap).toString('utf8');
      truncated = true;
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    totalBytes += bytes;
    out.push({
      path: rel,
      missing: false,
      content: text,
      bytes,
      truncated,
      sha256: sha256Text(text),
    });
  }

  return { files: out, totalBytes };
}

// ---- 3. Isolated Git Worktree Pool, Allowlist Audit, Real Merge & Prune ------

async function cgWorktreeCreate({ repoRoot, runId, nodeId, baseCommit, includeDirty = false } = {}, env = process.env) {
  if (!repoRoot || !baseCommit) {
    throw Object.assign(new Error('repoRoot and baseCommit are required to create a worktree.'), { status: 400 });
  }
  const safeRun = safeStem(runId, 'run');
  const safeNode = safeStem(nodeId, 'node');
  const wtRoot = path.join(cgWorktreesRoot(env), safeRun);
  fs.mkdirSync(wtRoot, { recursive: true, mode: 0o700 });
  const wtPath = path.join(wtRoot, safeNode);

  if (fs.existsSync(wtPath)) {
    await execGit(['worktree', 'remove', '--force', wtPath], repoRoot, { env });
    try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch {}
  }

  const add = await execGit(['worktree', 'add', '--detach', wtPath, baseCommit], repoRoot, { env, timeoutMs: 60000 });
  if (!add.ok) {
    throw Object.assign(new Error(`Could not create worktree: ${(add.stderr || add.stdout).trim()}`), { status: 500 });
  }

  let effectiveBase = baseCommit;
  if (includeDirty) {
    const diffRes = await execGit(['diff', '--binary', 'HEAD'], repoRoot, { env, maxBuffer: 64 * 1024 * 1024 });
    if (diffRes.ok && diffRes.stdout) {
      const applied = await new Promise(resolve => {
        const p = spawn('git', ['apply', '--3way', '-'], { cwd: wtPath, env, stdio: ['pipe', 'pipe', 'pipe'] });
        let stderr = '';
        p.stderr.on('data', d => { stderr += d.toString('utf8'); });
        p.on('close', code => resolve({ ok: code === 0, stderr: stderr.trim() }));
        p.on('error', e => resolve({ ok: false, stderr: e.message }));
        p.stdin.end(diffRes.stdout);
      });
      if (applied.ok) {
        await execGit(['add', '-A'], wtPath, { env });
        await execGit([
          '-c', 'user.name=Chattering Compute Graph',
          '-c', 'user.email=cg@chattering.local',
          'commit', '--no-verify', '-m', 'cg: dirty workspace baseline',
        ], wtPath, { env });
        const h = await execGit(['rev-parse', 'HEAD'], wtPath, { env });
        if (h.ok && h.stdout.trim()) effectiveBase = h.stdout.trim();
      }
    }
  }

  const tmpDir = path.join(wtPath, '.cg-tmp');
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  return {
    worktreePath: wtPath,
    tmpDir,
    baseCommit: effectiveBase,
    refName: `refs/chattering-cg/${safeRun}/${safeNode}`,
  };
}

async function cgWorktreeSnapshot({ repoRoot, worktreePath, baseCommit, runId, nodeId, writeAllowlist = [], label = '' } = {}, env = process.env) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return {
      headCommit: baseCommit || null,
      refName: null,
      hasChanges: false,
      changedFiles: [],
      diffStat: '',
      allowlistViolation: false,
      unauthorizedFiles: [],
    };
  }

  // Never commit ephemeral .cg-tmp or .chattering-cg context spill files
  const tmpDir = path.join(worktreePath, '.cg-tmp');
  const spillDir = path.join(worktreePath, '.chattering-cg');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  try { fs.rmSync(spillDir, { recursive: true, force: true }); } catch {}

  const st = await execGit(['status', '--porcelain'], worktreePath, { env });
  if (st.ok && st.stdout.trim()) {
    await execGit(['add', '-A'], worktreePath, { env });
    const msg = `chattering-cg(${safeStem(nodeId, 'node')}): ${String(label || 'task output').replace(/[\r\n]+/g, ' ').slice(0, 120)}`;
    await execGit([
      '-c', 'user.name=Chattering Compute Graph',
      '-c', 'user.email=cg@chattering.local',
      'commit', '--no-verify', '-m', msg,
    ], worktreePath, { env, timeoutMs: 30000 });
  }

  const head = await execGit(['rev-parse', 'HEAD'], worktreePath, { env });
  const headCommit = head.ok ? head.stdout.trim() : (baseCommit || null);

  let refName = null;
  if (repoRoot && headCommit && runId && nodeId) {
    refName = `refs/chattering-cg/${safeStem(runId, 'run')}/${safeStem(nodeId, 'node')}`;
    await execGit(['update-ref', refName, headCommit], repoRoot, { env });
  }

  const hasChanges = Boolean(baseCommit && headCommit && headCommit !== baseCommit);
  let changedFiles = [];
  let diffStat = '';
  if (hasChanges) {
    const names = await execGit(['diff', '--name-only', `${baseCommit}..${headCommit}`], worktreePath, { env });
    if (names.ok) changedFiles = names.stdout.split('\n').map(s => s.trim()).filter(Boolean).sort();
    const ds = await execGit(['diff', '--stat', `${baseCommit}..${headCommit}`], worktreePath, { env });
    if (ds.ok) diffStat = ds.stdout.trim().slice(0, 8000);
  }

  // Mechanical write-allowlist enforcement (0 LLM tokens!)
  const unauthorizedFiles = [];
  if (Array.isArray(writeAllowlist) && writeAllowlist.length > 0 && changedFiles.length > 0) {
    for (const cf of changedFiles) {
      const allowed = writeAllowlist.some(rule => pathsOverlap(rule, cf));
      if (!allowed) unauthorizedFiles.push(cf);
    }
  }

  return {
    headCommit,
    refName,
    hasChanges,
    changedFiles,
    diffStat,
    allowlistViolation: unauthorizedFiles.length > 0,
    unauthorizedFiles,
  };
}

/**
 * Deterministic multi-parent git merge in a fresh integration worktree.
 * Uses real `git merge` (zero 25 MB `git diff` buffer ceiling!).
 */
async function cgWorktreeMerge({ repoRoot, runId, baseCommit, commits = [], targetId = 'integrated' } = {}, env = process.env) {
  if (!repoRoot || !baseCommit) {
    throw Object.assign(new Error('repoRoot and baseCommit are required for cgWorktreeMerge.'), { status: 400 });
  }
  const wt = await cgWorktreeCreate({ repoRoot, runId, nodeId: targetId, baseCommit }, env);
  const validCommits = (Array.isArray(commits) ? commits : [])
    .filter(c => c && c.commit && c.commit !== baseCommit);

  for (const item of validCommits) {
    const res = await execGit([
      '-c', 'user.name=Chattering Compute Graph',
      '-c', 'user.email=cg@chattering.local',
      'merge', '--no-edit', item.commit,
    ], wt.worktreePath, { env, timeoutMs: 60000 });

    if (!res.ok) {
      const conf = await execGit(['diff', '--name-only', '--diff-filter=U'], wt.worktreePath, { env });
      const conflictFiles = conf.ok ? conf.stdout.split('\n').map(s => s.trim()).filter(Boolean).sort() : [];
      await execGit(['merge', '--abort'], wt.worktreePath, { env });
      return {
        ok: false,
        code: 'MERGE_CONFLICT',
        conflictingNodeId: item.nodeId || null,
        conflictingCommit: item.commit,
        conflictFiles,
        worktreePath: wt.worktreePath,
        stderr: (res.stderr || res.stdout).trim().slice(0, 4000),
      };
    }
  }

  const head = await execGit(['rev-parse', 'HEAD'], wt.worktreePath, { env });
  const headCommit = head.ok ? head.stdout.trim() : baseCommit;
  await execGit(['update-ref', wt.refName, headCommit], repoRoot, { env });

  const names = await execGit(['diff', '--name-only', `${baseCommit}..${headCommit}`], wt.worktreePath, { env });
  const changedFiles = names.ok ? names.stdout.split('\n').map(s => s.trim()).filter(Boolean).sort() : [];
  const ds = await execGit(['diff', '--stat', `${baseCommit}..${headCommit}`], wt.worktreePath, { env });

  return {
    ok: true,
    worktreePath: wt.worktreePath,
    headCommit,
    refName: wt.refName,
    changedFiles,
    diffStat: ds.ok ? ds.stdout.trim().slice(0, 8000) : '',
  };
}

async function cgWorktreePrune({ repoRoot, runId, worktreePaths = [], refNames = [], removeAllForRun = false } = {}, env = process.env) {
  const safeRun = safeStem(runId, 'run');
  const removedPaths = [];
  const removedRefs = [];

  if (repoRoot && fs.existsSync(repoRoot)) {
    const pathsToDrop = new Set(Array.isArray(worktreePaths) ? worktreePaths.filter(Boolean) : []);
    if (removeAllForRun) {
      const runDir = path.join(cgWorktreesRoot(env), safeRun);
      try {
        for (const e of fs.readdirSync(runDir, { withFileTypes: true })) {
          if (e.isDirectory()) pathsToDrop.add(path.join(runDir, e.name));
        }
      } catch {}
    }

    for (const wtPath of pathsToDrop) {
      await execGit(['worktree', 'remove', '--force', wtPath], repoRoot, { env }).catch(() => {});
      try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch {}
      removedPaths.push(wtPath);
    }
    await execGit(['worktree', 'prune'], repoRoot, { env }).catch(() => {});

    const refsToDrop = new Set(Array.isArray(refNames) ? refNames.filter(Boolean) : []);
    if (removeAllForRun) {
      const refs = await execGit(['for-each-ref', '--format=%(refname)', `refs/chattering-cg/${safeRun}`], repoRoot, { env });
      if (refs.ok && refs.stdout.trim()) {
        for (const r of refs.stdout.trim().split('\n').filter(Boolean)) refsToDrop.add(r);
      }
    }
    for (const r of refsToDrop) {
      await execGit(['update-ref', '-d', r], repoRoot, { env }).catch(() => {});
      removedRefs.push(r);
    }
  }

  if (removeAllForRun) {
    try { fs.rmSync(path.join(cgWorktreesRoot(env), safeRun), { recursive: true, force: true }); } catch {}
  }

  return { ok: true, removedPaths, removedRefs };
}

// ---- 4. Isolated Deterministic Verifier Runner -------------------------------

async function cgRunVerifier({ cwd, command, timeoutSec = 180, envOverrides = {}, maxOutputBytes = 64 * 1024 } = {}, env = process.env) {
  const cmd = String(command || '').trim();
  if (!cmd) {
    return { ok: true, passed: true, exitCode: 0, timedOut: false, durationMs: 0, stdoutTail: '', stderrTail: '', combinedOutput: '' };
  }
  if (!cwd || !fs.existsSync(cwd)) {
    throw Object.assign(new Error('Verifier working directory does not exist.'), { status: 400 });
  }

  const timeoutMs = Math.max(1000, Math.min(3600 * 1000, (Number(timeoutSec) || 180) * 1000));
  const isoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-verify-'));
  const childEnv = {
    ...cleanChildEnv(env),
    TMPDIR: isoTmp,
    CHATTERING_CG_ISOLATED: '1',
    ...(envOverrides && typeof envOverrides === 'object' ? envOverrides : {}),
  };

  const startedAt = Date.now();
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let combined = '';
    let timedOut = false;
    let settled = false;

    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: USE_PROCESS_GROUP,
    });

    const keepTail = (cur, chunk) => {
      const next = cur + chunk.toString('utf8');
      return next.length > maxOutputBytes * 2 ? next.slice(-maxOutputBytes * 2) : next;
    };
    child.stdout.on('data', d => { stdout = keepTail(stdout, d); combined = keepTail(combined, d); });
    child.stderr.on('data', d => { stderr = keepTail(stderr, d); combined = keepTail(combined, d); });

    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessTree(child, 'SIGTERM');
      setTimeout(() => signalProcessTree(child, 'SIGKILL'), 1500).unref?.();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const finish = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { fs.rmSync(isoTmp, { recursive: true, force: true }); } catch {}
      const trim = s => (s.length > maxOutputBytes ? '…' + s.slice(-maxOutputBytes) : s);
      const code = timedOut ? 124 : (exitCode == null ? 1 : exitCode);
      resolve({
        ok: !timedOut && code === 0,
        passed: !timedOut && code === 0,
        exitCode: code,
        timedOut,
        durationMs: Math.max(0, Date.now() - startedAt),
        stdoutTail: trim(stdout),
        stderrTail: trim(stderr),
        combinedOutput: trim(combined),
      });
    };

    child.on('error', err => {
      stderr = keepTail(stderr, `\n[spawn error] ${err && err.message ? err.message : err}`);
      combined = keepTail(combined, `\n[spawn error] ${err && err.message ? err.message : err}`);
      finish(1);
    });
    child.on('close', code => finish(code));
  });
}

// ---- 4b. Safe Streaming/Squash Worktree Apply (Zero 25MB Buffer Cap) ---------

async function cgWorktreeApply({ repoRoot, baseCommit, targetCommit, allowDirty = false } = {}, env = process.env) {
  if (!repoRoot || !targetCommit) {
    throw Object.assign(new Error('repoRoot and targetCommit are required to apply changes.'), { status: 400 });
  }
  const st = await execGit(['status', '--porcelain'], repoRoot, { env });
  if (!st.ok) {
    throw Object.assign(new Error('Could not inspect target git repository status.'), { status: 500 });
  }
  if (!allowDirty && st.stdout.trim()) {
    throw Object.assign(
      new Error(`Target repository has uncommitted changes. Commit or stash them first (verified commit is preserved at ${String(targetCommit).slice(0, 12)}).`),
      { status: 409, code: 'DIRTY_WORKTREE' }
    );
  }

  // Check if targetCommit has any diff against baseCommit (or HEAD)
  const diffBase = baseCommit || 'HEAD';
  const names = await execGit(['diff', '--name-only', `${diffBase}..${targetCommit}`], repoRoot, { env });
  const changedFiles = names.ok ? names.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
  if (names.ok && !changedFiles.length) {
    return { applied: true, empty: true, stat: '', changedFiles: [], targetCommit };
  }

  // Prefer native `git merge --squash` when baseCommit is an ancestor of HEAD (zero buffer cap)
  const isAnc = baseCommit
    ? await execGit(['merge-base', '--is-ancestor', baseCommit, 'HEAD'], repoRoot, { env })
    : { ok: true };

  if (isAnc.ok && !allowDirty) {
    const sq = await execGit(['merge', '--squash', '--no-commit', targetCommit], repoRoot, { env, timeoutMs: 120000 });
    if (!sq.ok) {
      const conf = await execGit(['diff', '--name-only', '--diff-filter=U'], repoRoot, { env });
      const conflicts = conf.ok ? conf.stdout.split('\n').map(s => s.trim()).filter(Boolean) : [];
      await execGit(['reset', '--merge'], repoRoot, { env }).catch(() => {});
      throw Object.assign(
        new Error(`Could not merge verified commit cleanly: ${(sq.stderr || sq.stdout || 'merge conflict').trim()} (preserved at ${String(targetCommit).slice(0, 12)}).`),
        { status: 409, code: 'APPLY_CONFLICT', conflicts }
      );
    }
    const statRes = await execGit(['diff', '--cached', '--stat'], repoRoot, { env });
    return {
      applied: true,
      empty: false,
      method: 'merge_squash',
      stat: statRes.ok ? statRes.stdout.trim() : '',
      changedFiles,
      targetCommit,
    };
  }

  // Fallback for synthetic base commits (e.g. includeDirty): direct pipe with zero Node buffering
  const piped = await new Promise(resolve => {
    const diffProc = spawn('git', ['diff', '--binary', `${diffBase}..${targetCommit}`], {
      cwd: repoRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const applyProc = spawn('git', ['apply', '--3way', '-'], {
      cwd: repoRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let diffErr = '';
    let applyErr = '';
    diffProc.stderr.on('data', d => { diffErr += d.toString('utf8').slice(-4000); });
    applyProc.stderr.on('data', d => { applyErr += d.toString('utf8').slice(-4000); });
    diffProc.stdout.pipe(applyProc.stdin);
    let diffCode = null;
    let applyCode = null;
    const maybeDone = () => {
      if (diffCode === null || applyCode === null) return;
      resolve({ ok: diffCode === 0 && applyCode === 0, stderr: (applyErr || diffErr).trim() });
    };
    diffProc.on('close', c => { diffCode = c == null ? 1 : c; maybeDone(); });
    applyProc.on('close', c => { applyCode = c == null ? 1 : c; maybeDone(); });
    diffProc.on('error', e => { diffErr += e.message; diffCode = 1; try { applyProc.stdin.end(); } catch {} maybeDone(); });
    applyProc.on('error', e => { applyErr += e.message; applyCode = 1; maybeDone(); });
  });

  if (!piped.ok) {
    throw Object.assign(
      new Error(`Could not apply verified changes cleanly: ${piped.stderr || 'patch conflict'} (preserved at ${String(targetCommit).slice(0, 12)}).`),
      { status: 409, code: 'APPLY_CONFLICT' }
    );
  }
  const statRes = await execGit(['diff', '--stat'], repoRoot, { env });
  return {
    applied: true,
    empty: false,
    method: 'stream_apply',
    stat: statRes.ok ? statRes.stdout.trim() : '',
    changedFiles,
    targetCommit,
  };
}

// ---- 5. Context File Spill Writer (for harnesses with inline byte caps) ------

async function cgSpillContextFile({ cwd, nodeId, filename = null, content = '' } = {}) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw Object.assign(new Error('Workspace directory does not exist.'), { status: 400 });
  }
  const relDir = '.chattering-cg';
  const name = safeStem(filename || `${nodeId || 'node'}-context`, 'context') + '.md';
  const relPath = `${relDir}/${name}`;
  const { abs } = resolveInsideRoot(cwd, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true, mode: 0o700 });
  fs.writeFileSync(abs, String(content || ''), { mode: 0o600 });
  return {
    relPath,
    absPath: abs,
    bytes: Buffer.byteLength(String(content || ''), 'utf8'),
    sha256: sha256Text(String(content || '')),
  };
}

module.exports = {
  cgHarvestGroundTruth,
  cgReadFileSlice,
  cgWorktreeCreate,
  cgWorktreeSnapshot,
  cgWorktreeMerge,
  cgWorktreePrune,
  cgWorktreeApply,
  cgRunVerifier,
  cgSpillContextFile,
};
