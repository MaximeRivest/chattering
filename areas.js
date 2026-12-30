'use strict';
// areas.js — declared inner scopes of a project.
//
// An area is the inverse of a fold. A fold merges many directories into one
// project name; an area splits one project into declared inner places. The
// default rule never changes: a subfolder belongs to its parent project.
// Areas are opt-in exceptions the user declares, one JSON registry under the
// notes tree (user data, survives cache wipes).
//
// Everything here is pure and synchronous. Matching is rel-path based, so it
// is naturally fold-aware: a worktree's cwd yields the same rel path as the
// main checkout, and the registry keys on the canonical project name.

const foldsLib = require('./projectfolds.js');

// Clean a user-typed relative path. Rejects escapes and absolute paths by
// returning '' (the caller treats '' as invalid).
function normalizeAreaRel(rel) {
  const parts = String(rel || '').replace(/\\/g, '/').split('/')
    .map(s => s.trim()).filter(Boolean);
  if (!parts.length) return '';
  for (const p of parts) {
    if (p === '.' || p === '..') return '';
    if (!/^[A-Za-z0-9][A-Za-z0-9._ -]{0,80}$/.test(p)) return '';
  }
  return parts.join('/');
}

// The project root a cwd sits under: the path up to and including the
// FIRST /Projects/<name> segment (case-insensitive, the same rule as
// rawProjectOf). Outside ~/Projects the cwd names itself, so the cwd IS the
// root and no rel path exists.
function projectRootOfCwd(cwd) {
  if (foldsLib.isLooseCwd(cwd)) return null;
  const c = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const m = c.match(/^(.*?\/Projects\/[^/]+)(?:\/|$)/i);
  return m ? m[1] : c;
}

// The path of a cwd relative to its project root ('' at the root itself).
function relOfCwd(cwd) {
  const root = projectRootOfCwd(cwd);
  if (!root) return '';
  const c = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return c.length > root.length ? c.slice(root.length + 1) : '';
}

// The deepest declared area that contains this rel path, or null.
// Membership is inclusive: rel 'a/b/c' belongs to a declared area 'a/b'.
function deepestAreaOf(rel, declaredRels) {
  const r = String(rel || '');
  let best = null;
  for (const a of declaredRels || []) {
    if (r !== a && !r.startsWith(a + '/')) continue;
    if (!best || a.length > best.length) best = a;
  }
  return best;
}

// Does this cwd's rel path fall inside the area (inclusive)?
function relInArea(rel, areaRel) {
  return rel === areaRel || String(rel || '').startsWith(areaRel + '/');
}

// All normalized path prefixes owned by an area (its primary rel plus any
// extra `paths` declared for split/multi-folder monorepo features).
function areaPathsOf(rel, rec = null) {
  const out = [];
  const add = raw => {
    const n = normalizeAreaRel(raw);
    if (n && !out.includes(n)) out.push(n);
  };
  add(rel);
  if (rec && Array.isArray(rec.paths)) {
    for (const p of rec.paths) add(p);
  }
  return out;
}

// Does a project-relative path match any of the area's path prefixes?
function relMatchesArea(rel, areaRel, rec = null) {
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!r) return false;
  for (const prefix of areaPathsOf(areaRel, rec)) {
    if (relInArea(r, prefix)) return true;
  }
  return false;
}

// Deepest matching declared area across single-path and multi-path areas.
// `declared` is { [areaRel]: { paths?, title?, ... } } or string[].
function deepestAreaForRel(rel, declared) {
  const r = String(rel || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!r) return null;
  if (Array.isArray(declared)) return deepestAreaOf(r, declared);
  let bestArea = null;
  let bestLen = -1;
  for (const [areaRel, rec] of Object.entries(declared || {})) {
    for (const prefix of areaPathsOf(areaRel, rec)) {
      if (!relInArea(r, prefix)) continue;
      if (prefix.length > bestLen) {
        bestLen = prefix.length;
        bestArea = areaRel;
      }
    }
  }
  return bestArea;
}

function cleanAbs(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

// Map any physical path (in the main project folder OR in a linked git
// worktree mounted elsewhere, e.g. /mnt/fast/bigspin/quiver-design/quiver/a.ts)
// to a canonical project-relative path (e.g. "bigspin-app/quiver/a.ts").
function normalizePathInProject(absPath, { projectRoot = null, repoMounts = [] } = {}) {
  const c = cleanAbs(absPath);
  if (!c) return '';
  if (Array.isArray(repoMounts) && repoMounts.length) {
    // Check deepest matching mount root first.
    let bestMount = null;
    for (const m of repoMounts) {
      if (!m || !m.root) continue;
      const mr = cleanAbs(m.root);
      if (!mr) continue;
      if (c === mr || c.startsWith(mr + '/')) {
        if (!bestMount || mr.length > bestMount.mr.length) {
          bestMount = { mr, mountRel: normalizeAreaRel(m.mountRel || '') };
        }
      }
    }
    if (bestMount) {
      const tail = c.length > bestMount.mr.length ? c.slice(bestMount.mr.length + 1) : '';
      if (bestMount.mountRel && tail) return bestMount.mountRel + '/' + tail;
      return bestMount.mountRel || tail;
    }
  }
  if (projectRoot) {
    const pr = cleanAbs(projectRoot);
    if (pr && c === pr) return '';
    if (pr && c.startsWith(pr + '/')) return c.slice(pr.length + 1);
  }
  return relOfCwd(c);
}

// Determine which declared areas a conversation belongs to, combining:
//   1. Explicit focusArea on the conversation (always primary),
//   2. Worktree-normalized cwd inside an area's paths,
//   3. Touched file paths (from files.db / search.db, normalized across worktrees),
//   4. Explicit sessionIds / linked epicIds overrides on the area record,
//   5. Explicit excludeSessionIds on the area record.
function classifyConversationAreas({
  key = '',
  cwd = '',
  touchedPaths = [],
  explicitArea = null,
  declared = {},
  projectRoot = null,
  repoMounts = [],
  sessionEpicIds = null,
  minTouchedHits = 2,
  minTouchedShare = 0.25,
} = {}) {
  const entries = Object.entries(declared || {});
  if (!entries.length) return { areas: [], primary: null, reasons: {} };

  const excluded = new Set();
  const memberSet = new Set();
  const reasons = {};
  const epicSet = sessionEpicIds instanceof Set ? sessionEpicIds : new Set(Array.isArray(sessionEpicIds) ? sessionEpicIds : []);

  for (const [areaRel, rec] of entries) {
    const r = rec || {};
    if (key && Array.isArray(r.excludeSessionIds) && r.excludeSessionIds.includes(key)) {
      excluded.add(areaRel);
      continue;
    }
    if (key && Array.isArray(r.sessionIds) && r.sessionIds.includes(key)) {
      memberSet.add(areaRel);
      reasons[areaRel] = 'pinned';
    }
    if (epicSet.size && Array.isArray(r.epicIds) && r.epicIds.some(eid => epicSet.has(eid))) {
      memberSet.add(areaRel);
      if (!reasons[areaRel]) reasons[areaRel] = 'epic';
    }
  }

  let focusMatch = null;
  if (explicitArea && Object.prototype.hasOwnProperty.call(declared, explicitArea) && !excluded.has(explicitArea)) {
    focusMatch = explicitArea;
    memberSet.add(explicitArea);
    reasons[explicitArea] = 'focus';
  }

  let cwdMatch = null;
  if (cwd) {
    const normCwd = normalizePathInProject(cwd, { projectRoot, repoMounts });
    if (normCwd) {
      // Match all areas containing normCwd, and track deepest as cwdMatch.
      const hit = deepestAreaForRel(normCwd, declared);
      if (hit && !excluded.has(hit)) {
        cwdMatch = hit;
        memberSet.add(hit);
        if (!reasons[hit]) reasons[hit] = 'cwd';
      }
      for (const [areaRel, rec] of entries) {
        if (excluded.has(areaRel)) continue;
        if (relMatchesArea(normCwd, areaRel, rec)) {
          memberSet.add(areaRel);
          if (!reasons[areaRel]) reasons[areaRel] = 'cwd';
        }
      }
    }
  }

  // Count distinct normalized touched files per area.
  const hitCounts = new Map();
  let totalNormFiles = 0;
  if (Array.isArray(touchedPaths) && touchedPaths.length) {
    const uniqueNorm = new Set();
    for (const p of touchedPaths) {
      const norm = normalizePathInProject(p, { projectRoot, repoMounts });
      if (norm) uniqueNorm.add(norm);
    }
    totalNormFiles = uniqueNorm.size;
    for (const norm of uniqueNorm) {
      for (const [areaRel, rec] of entries) {
        if (excluded.has(areaRel)) continue;
        if (relMatchesArea(norm, areaRel, rec)) {
          hitCounts.set(areaRel, (hitCounts.get(areaRel) || 0) + 1);
        }
      }
    }
    for (const [areaRel, count] of hitCounts) {
      const share = totalNormFiles > 0 ? count / totalNormFiles : 0;
      if (count >= minTouchedHits || (count >= 1 && share >= minTouchedShare)) {
        memberSet.add(areaRel);
        if (!reasons[areaRel]) reasons[areaRel] = 'files';
      }
    }
  }

  let primary = focusMatch || cwdMatch || null;
  if (!primary && hitCounts.size) {
    let bestArea = null;
    let bestCount = 0;
    for (const [areaRel, count] of hitCounts) {
      if (!memberSet.has(areaRel)) continue;
      if (count > bestCount || (count === bestCount && bestArea && areaRel.length > bestArea.length)) {
        bestCount = count;
        bestArea = areaRel;
      }
    }
    primary = bestArea;
  }
  if (!primary && memberSet.size) {
    primary = [...memberSet][0];
  }

  const areas = [...memberSet].sort((a, b) => {
    if (a === primary) return -1;
    if (b === primary) return 1;
    return (hitCounts.get(b) || 0) - (hitCounts.get(a) || 0) || a.localeCompare(b);
  });
  return { areas, primary, reasons };
}

const DEFAULT_AREA_SUGGEST_DENY = new Set([
  'src', 'lib', 'app', 'public', 'static', 'assets', 'migrations', 'scripts',
  'test', 'tests', '__tests__', 'tmp', 'temp', 'logs', 'log', 'node_modules',
  'dist', 'build', 'coverage', 'patches', 'vendor', 'storybook', 'supabase',
  'eslint-rules', 'artifacts',
]);

// Suggest opt-in monorepo areas from polyglot package manifests + conversation
// edit clusters. Pure function; precision over recall.
function suggestAreas({
  packages = [],       // [{ rel, markers: string[], git?: boolean }]
  touchedByRel = null, // Map<rel, Set<convKey> | number>
  declared = {},
  dismissed = [],
  denylist = DEFAULT_AREA_SUGGEST_DENY,
} = {}) {
  const declaredRels = Object.keys(declared || {});
  const dismissedSet = new Set(Array.isArray(dismissed) ? dismissed : []);
  const candidates = new Map(); // rel -> { rel, markers, git, conversations, reasons }

  const isDenied = rel => {
    const clean = normalizeAreaRel(rel);
    if (!clean) return true;
    const parts = clean.split('/');
    const leaf = parts[parts.length - 1].toLowerCase();
    if (denylist.has(leaf)) return true;
    if (leaf.includes('automated-do-not-edit') || leaf.startsWith('.')) return true;
    if (declaredRels.includes(clean)) return true;
    if (dismissedSet.has(clean)) return true;
    // Skip if already covered by an existing area's extra paths.
    for (const [aRel, rec] of Object.entries(declared || {})) {
      if (areaPathsOf(aRel, rec).includes(clean)) return true;
    }
    return false;
  };

  for (const pkg of Array.isArray(packages) ? packages : []) {
    const rel = normalizeAreaRel(pkg && pkg.rel);
    if (!rel || isDenied(rel)) continue;
    const markers = Array.isArray(pkg.markers) ? pkg.markers : [];
    const reasons = [];
    if (pkg.git) reasons.push('git repo');
    if (markers.length) reasons.push(markers.slice(0, 3).join(', '));
    candidates.set(rel, {
      rel,
      git: !!pkg.git,
      markers,
      conversations: 0,
      reasons,
    });
  }

  if (touchedByRel) {
    const iter = touchedByRel instanceof Map ? touchedByRel.entries() : Object.entries(touchedByRel);
    for (const [rawRel, val] of iter) {
      const rel = normalizeAreaRel(rawRel);
      if (!rel || isDenied(rel)) continue;
      const count = val instanceof Set ? val.size : Number(val) || 0;
      if (count < 2 && !candidates.has(rel)) continue;
      const prev = candidates.get(rel) || { rel, git: false, markers: [], conversations: 0, reasons: [] };
      prev.conversations = Math.max(prev.conversations, count);
      if (count >= 2 && !prev.reasons.some(r => r.includes('conversation'))) {
        prev.reasons.push(`${count} conversations`);
      }
      candidates.set(rel, prev);
    }
  }

  return [...candidates.values()]
    .filter(c => c.conversations >= 2 || c.git || c.markers.length > 0)
    .sort((a, b) =>
      (b.conversations - a.conversations)
      || (Number(b.git) - Number(a.git))
      || (b.markers.length - a.markers.length)
      || a.rel.localeCompare(b.rel)
    )
    .slice(0, 24);
}

// Filesystem-safe slug for the area memory directory.
function areaSlug(rel) {
  return String(rel || 'area').toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 60) || 'area';
}

// Candidate-folder rows for the area picker. Pure join of three inputs:
//   found:    Map rel -> { exists, git }   (the on-disk walk)
//   own:      Map rel -> { n, lastMs }     (conversations by the folder they ran in)
//   declared: { rel: { title? } }          (the registry)
// Folders that only conversations or declarations know about are added,
// with their ancestors, so the tree stays connected. Counts are inclusive
// (a folder counts the conversations of its descendants), because that is
// what joins the area when it is declared.
function folderRows({ found, own, declared, exists = () => false }) {
  const rows = new Map(found);
  const declaredRels = Object.keys(declared || {});
  for (const rel of [...own.keys(), ...declaredRels]) {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const r = parts.slice(0, i).join('/');
      if (!rows.has(r)) rows.set(r, { exists: !!exists(r), git: false });
    }
  }
  const out = [];
  for (const [rel, info] of rows) {
    let n = 0, lastMs = 0;
    for (const [r, rec] of own) {
      if (!relInArea(r, rel)) continue;
      n += rec.n; lastMs = Math.max(lastMs, rec.lastMs || 0);
    }
    const here = own.get(rel);
    out.push({
      rel, depth: rel.split('/').length, exists: !!info.exists, git: !!info.git,
      conversations: n, own: here ? here.n : 0, lastTs: lastMs ? new Date(lastMs).toISOString() : null,
      declared: rel in (declared || {}), title: (declared && declared[rel] && declared[rel].title) || null,
      inside: deepestAreaOf(rel, declaredRels.filter(a => a !== rel)),
    });
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

module.exports = {
  normalizeAreaRel,
  projectRootOfCwd,
  relOfCwd,
  deepestAreaOf,
  relInArea,
  areaPathsOf,
  relMatchesArea,
  deepestAreaForRel,
  normalizePathInProject,
  classifyConversationAreas,
  suggestAreas,
  areaSlug,
  folderRows,
};
