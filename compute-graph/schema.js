'use strict';
// compute-graph/schema.js — Pure DAG IR, zero-dep JSON Schema validator,
// concurrent disjoint write-ownership analyzer, and 0-token Static Preflight.
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const IR_VERSION = 1;

const NODE_KINDS = Object.freeze(['mechanical', 'tool_less', 'agent']);
const NODE_KIND_SET = new Set(NODE_KINDS);

const NODE_ROLES = Object.freeze([
  'harvest',
  'propose',
  'plan',
  'research',
  'implement',
  'merge',
  'verify',
  'audit',
  'simplify',
  'present',
  'classify',
  'custom',
]);
const NODE_ROLE_SET = new Set(NODE_ROLES);

const CAPABILITY_IDS = Object.freeze([
  'web_search',
  'repo_read',
  'repo_write',
  'shell_exec',
  'records_read',
  'native_fork',
  'steer',
  'images',
]);
const CAPABILITY_SET = new Set(CAPABILITY_IDS);

const ACCESS_MODES = Object.freeze(['look', 'ask', 'full']);
const ACCESS_MODE_SET = new Set(ACCESS_MODES);

const NODE_STATUSES = Object.freeze([
  'pending',
  'ready',
  'running',
  'completed',
  'cached',
  'failed',
  'interrupted',
  'cancelled',
  'skipped',
  'paused_gate',
]);
const SUCCESS_NODE_STATUSES = new Set(['completed', 'cached']);
const TERMINAL_NODE_STATUSES = new Set(['completed', 'cached', 'failed', 'cancelled', 'skipped']);

const RUN_STATUSES = Object.freeze([
  'pending',
  'running',
  'paused_gate',
  'interrupted',
  'completed',
  'failed',
  'cancelled',
]);
const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

// ---- Zero-dependency JSON Schema validator -----------------------------------
// Used both for static preflight validation and in-turn `cg_submit_artifact`.

function typeMatches(expected, value) {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (expected === 'string') return typeof value === 'string';
  if (expected === 'boolean') return typeof value === 'boolean';
  return true;
}

function validateSchema(schema, value, at = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return { ok: true, errors };

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowed.some(t => typeMatches(t, value))) {
      errors.push({
        path: at,
        code: 'SCHEMA_TYPE',
        message: `Expected ${allowed.join('|')} at ${at}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}.`,
      });
      return { ok: false, errors };
    }
  }

  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push({ path: at, code: 'SCHEMA_CONST', message: `Expected constant ${JSON.stringify(schema.const)} at ${at}.` });
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(e => JSON.stringify(e) === JSON.stringify(value))) {
    errors.push({ path: at, code: 'SCHEMA_ENUM', message: `Value at ${at} must be one of: ${schema.enum.map(v => JSON.stringify(v)).join(', ')}.` });
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.trim().length < schema.minLength) {
      errors.push({ path: at, code: 'SCHEMA_MIN_LENGTH', message: `String at ${at} must have at least ${schema.minLength} non-whitespace chars.` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push({ path: at, code: 'SCHEMA_MAX_LENGTH', message: `String at ${at} exceeds maxLength ${schema.maxLength}.` });
    }
    if (typeof schema.pattern === 'string') {
      const re = new RegExp(schema.pattern);
      if (!re.test(value)) {
        errors.push({ path: at, code: 'SCHEMA_PATTERN', message: `String at ${at} does not match pattern ${schema.pattern}.` });
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({ path: at, code: 'SCHEMA_MINIMUM', message: `Number at ${at} must be >= ${schema.minimum}.` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({ path: at, code: 'SCHEMA_MAXIMUM', message: `Number at ${at} must be <= ${schema.maximum}.` });
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push({ path: at, code: 'SCHEMA_MIN_ITEMS', message: `Array at ${at} must have at least ${schema.minItems} item(s).` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push({ path: at, code: 'SCHEMA_MAX_ITEMS', message: `Array at ${at} must have at most ${schema.maxItems} item(s).` });
    }
    if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < value.length; i++) {
        const sub = validateSchema(schema.items, value[i], `${at}[${i}]`);
        if (!sub.ok) errors.push(...sub.errors);
      }
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(reqKey in value) || value[reqKey] === undefined) {
          errors.push({ path: `${at}.${reqKey}`, code: 'SCHEMA_REQUIRED', message: `Missing required property "${reqKey}" at ${at}.` });
        }
      }
    }
    const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
    if (props) {
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in value && value[k] !== undefined) {
          const sub = validateSchema(propSchema, value[k], `${at}.${k}`);
          if (!sub.ok) errors.push(...sub.errors);
        }
      }
    }
    if (schema.additionalProperties === false && props) {
      for (const k of Object.keys(value)) {
        if (!(k in props)) {
          errors.push({ path: `${at}.${k}`, code: 'SCHEMA_ADDITIONAL_PROP', message: `Unexpected property "${k}" at ${at}.` });
        }
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    const passed = schema.anyOf.some(branch => validateSchema(branch, value, at).ok);
    if (!passed) {
      errors.push({ path: at, code: 'SCHEMA_ANY_OF', message: `Value at ${at} did not satisfy any allowed schema branch.` });
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    const matches = schema.oneOf.filter(branch => validateSchema(branch, value, at).ok).length;
    if (matches !== 1) {
      errors.push({ path: at, code: 'SCHEMA_ONE_OF', message: `Value at ${at} must satisfy exactly one schema branch (matched ${matches}).` });
    }
  }

  return { ok: errors.length === 0, errors };
}

// ---- Core Domain Schemas -----------------------------------------------------

const VISION_PROPOSAL_SCHEMA = Object.freeze({
  type: 'object',
  required: [
    'core_bet',
    'architecture_and_primitives',
    'prior_art_to_steal',
    'sharpest_risks',
    'verification_strategy',
  ],
  properties: {
    core_bet: { type: 'string', minLength: 10, maxLength: 1500 },
    architecture_and_primitives: {
      type: 'array',
      minItems: 1,
      maxItems: 12,
      items: { type: 'string', minLength: 3, maxLength: 600 },
    },
    prior_art_to_steal: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', minLength: 3, maxLength: 600 },
    },
    sharpest_risks: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: { type: 'string', minLength: 3, maxLength: 600 },
    },
    verification_strategy: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: { type: 'string', minLength: 3, maxLength: 600 },
    },
    non_goals: {
      type: 'array',
      maxItems: 10,
      items: { type: 'string', minLength: 3, maxLength: 400 },
    },
    recommended_split: {
      type: 'array',
      maxItems: 16,
      items: { type: 'string', minLength: 3, maxLength: 500 },
    },
  },
});

const VISION_PLAN_SCHEMA = Object.freeze({
  type: 'object',
  required: ['core_bet', 'load_bearing', 'non_goals', 'checks', 'tasks'],
  properties: {
    core_bet: { type: 'string', minLength: 15, maxLength: 1200 },
    load_bearing: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: { type: 'string', minLength: 8, maxLength: 500 },
    },
    non_goals: {
      type: 'array',
      minItems: 1,
      maxItems: 10,
      items: { type: 'string', minLength: 5, maxLength: 400 },
    },
    assumptions_and_tradeoffs: {
      type: 'array',
      maxItems: 12,
      items: { type: 'string', minLength: 5, maxLength: 500 },
    },
    checks: {
      type: 'array',
      minItems: 1,
      maxItems: 32,
      items: {
        type: 'object',
        required: ['id', 'description', 'command'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-zA-Z0-9._-]+$' },
          description: { type: 'string', minLength: 5, maxLength: 400 },
          command: { type: 'string', minLength: 2, maxLength: 1000 },
          timeoutSec: { type: 'integer', minimum: 1, maximum: 3600 },
        },
      },
    },
    tasks: {
      type: 'array',
      minItems: 1,
      maxItems: 48,
      items: {
        type: 'object',
        required: ['id', 'title', 'kind', 'role'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[a-zA-Z0-9._-]+$' },
          title: { type: 'string', minLength: 2, maxLength: 200 },
          kind: { type: 'string', enum: NODE_KINDS },
          role: { type: 'string', enum: NODE_ROLES },
          deps: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 80 } },
          needs: { type: 'array', items: { type: 'string', enum: CAPABILITY_IDS } },
          writeAllowlist: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 400 } },
          requiredTools: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 80 } },
          prompt: { type: 'string', maxLength: 200000 },
          estimatedCostUsd: { type: 'number', minimum: 0 },
        },
      },
    },
  },
});

// ---- Repository Path Normalization & Disjoint Ownership ---------------------

function normalizeRepoPath(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Path must be a string.' };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: 'Path cannot be empty.' };
  if (trimmed.includes('\0')) return { ok: false, error: 'Path contains null byte.' };
  const posix = trimmed.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[a-zA-Z]:\//.test(posix)) {
    return { ok: false, error: `Write allowlist path must be repo-relative, got "${raw}".` };
  }
  const isWildcardAll = posix === '*' || posix === '**' || posix === '.' || posix === './';
  if (isWildcardAll) return { ok: true, normalized: '**', isDir: true };

  const hadTrailingSlash = posix.endsWith('/');
  const stripped = posix.replace(/^(?:\.\/)+/, '').replace(/\/+/g, '/');
  const parts = stripped.replace(/\/$/, '').split('/');
  if (!parts.length || parts.some(p => p === '' || p === '.' || p === '..')) {
    return { ok: false, error: `Invalid or escaping repo path "${raw}".` };
  }
  // Support trailing glob like `src/**` or `src/*` as a directory scope
  const last = parts[parts.length - 1];
  const isGlobDir = last === '**' || last === '*';
  const cleanParts = isGlobDir ? parts.slice(0, -1) : parts;
  if (!cleanParts.length) return { ok: true, normalized: '**', isDir: true };
  const isDir = hadTrailingSlash || isGlobDir;
  const joined = cleanParts.join('/');
  return { ok: true, normalized: isDir ? joined + '/' : joined, isDir };
}

function pathsOverlap(rawA, rawB) {
  const a = typeof rawA === 'string' ? normalizeRepoPath(rawA) : rawA;
  const b = typeof rawB === 'string' ? normalizeRepoPath(rawB) : rawB;
  if (!a || !a.ok || !b || !b.ok) return true; // Fail closed on unparseable paths
  if (a.normalized === '**' || b.normalized === '**') return true;
  if (a.normalized === b.normalized) return true;
  const aBase = a.isDir ? a.normalized : a.normalized + '/';
  const bBase = b.isDir ? b.normalized : b.normalized + '/';
  if (a.isDir && b.normalized.startsWith(aBase)) return true;
  if (b.isDir && a.normalized.startsWith(bBase)) return true;
  // File `foo` vs directory `foo/` (cannot coexist cleanly in git)
  if (!a.isDir && b.isDir && a.normalized + '/' === b.normalized) return true;
  if (a.isDir && !b.isDir && b.normalized + '/' === a.normalized) return true;
  return false;
}

// ---- Graph Normalization, Cycle Detection & Reachability ---------------------

function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  const kind = NODE_KIND_SET.has(raw.kind) ? raw.kind : (raw.kind ? String(raw.kind) : 'agent');
  const role = NODE_ROLE_SET.has(raw.role) ? raw.role : (raw.role ? String(raw.role) : 'custom');
  const deps = Array.isArray(raw.deps)
    ? [...new Set(raw.deps.map(d => String(d || '').trim()).filter(Boolean))]
    : [];
  const needs = Array.isArray(raw.needs)
    ? [...new Set(raw.needs.map(n => String(n || '').trim()).filter(Boolean))]
    : [];
  const writeAllowlist = Array.isArray(raw.writeAllowlist)
    ? [...new Set(raw.writeAllowlist.map(p => String(p || '').trim()).filter(Boolean))]
    : [];
  const requiredTools = Array.isArray(raw.requiredTools)
    ? [...new Set(raw.requiredTools.map(t => String(t || '').trim()).filter(Boolean))]
    : [];
  const accessMode = raw.accessMode != null
    ? String(raw.accessMode)
    : (needs.includes('repo_write') || needs.includes('shell_exec') || writeAllowlist.length > 0 ? 'full' : 'look');

  return {
    ...raw,
    id,
    title: String(raw.title || id).trim(),
    kind,
    role,
    deps,
    needs,
    writeAllowlist,
    requiredTools,
    accessMode,
    allowFileSpill: Boolean(raw.allowFileSpill),
    isGate: Boolean(raw.isGate),
    useWorktree: raw.useWorktree !== undefined
      ? Boolean(raw.useWorktree)
      : (kind === 'agent' && (needs.includes('repo_write') || writeAllowlist.length > 0)),
    estimatedCostUsd: Number.isFinite(Number(raw.estimatedCostUsd)) ? Math.max(0, Number(raw.estimatedCostUsd)) : 0,
    maxRetries: Number.isInteger(raw.maxRetries) && raw.maxRetries >= 0 ? raw.maxRetries : 1,
    promptBytes: Number.isFinite(Number(raw.promptBytes)) ? Math.max(0, Math.floor(Number(raw.promptBytes))) : null,
  };
}

function analyzeGraph(rawNodes = [], rawEdges = []) {
  const errors = [];
  const nodeMap = new Map();
  const nodes = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const n = normalizeNode(rawNodes[i]);
    if (!n || !n.id) {
      errors.push({ code: 'INVALID_NODE_ID', message: `Node at index ${i} is missing a non-empty id.` });
      continue;
    }
    if (!/^[a-zA-Z0-9._:-]{1,96}$/.test(n.id)) {
      errors.push({ code: 'INVALID_NODE_ID', nodeId: n.id, message: `Node id "${n.id}" has invalid characters.` });
      continue;
    }
    if (nodeMap.has(n.id)) {
      errors.push({ code: 'DUPLICATE_NODE_ID', nodeId: n.id, message: `Duplicate node id "${n.id}".` });
      continue;
    }
    if (!NODE_KIND_SET.has(n.kind)) {
      errors.push({ code: 'INVALID_NODE_KIND', nodeId: n.id, message: `Node "${n.id}" has unknown kind "${n.kind}".` });
    }
    if (!NODE_ROLE_SET.has(n.role)) {
      errors.push({ code: 'INVALID_NODE_ROLE', nodeId: n.id, message: `Node "${n.id}" has unknown role "${n.role}".` });
    }
    if (!ACCESS_MODE_SET.has(n.accessMode)) {
      errors.push({ code: 'INVALID_ACCESS_MODE', nodeId: n.id, message: `Node "${n.id}" has invalid accessMode "${n.accessMode}".` });
    }
    for (const cap of n.needs) {
      if (!CAPABILITY_SET.has(cap)) {
        errors.push({ code: 'UNKNOWN_CAPABILITY', nodeId: n.id, message: `Node "${n.id}" declares unknown capability "${cap}".` });
      }
    }
    if (n.needs.includes('repo_write') && n.accessMode === 'look') {
      errors.push({
        code: 'ACCESS_CAPABILITY_CONFLICT',
        nodeId: n.id,
        message: `Node "${n.id}" needs "repo_write" but is restricted to read-only accessMode "look".`,
      });
    }
    nodeMap.set(n.id, n);
    nodes.push(n);
  }

  // Merge edges from explicit rawEdges + per-node deps
  const edgeKeys = new Set();
  const edges = [];
  const addEdge = (from, to, meta = {}) => {
    const f = String(from || '').trim();
    const t = String(to || '').trim();
    if (!f || !t) {
      errors.push({ code: 'INVALID_EDGE', message: `Edge missing from/to (${JSON.stringify({ from, to })}).` });
      return;
    }
    if (!nodeMap.has(f)) {
      errors.push({ code: 'DANGLING_EDGE', nodeId: t, message: `Edge references unknown upstream node "${f}" -> "${t}".` });
      return;
    }
    if (!nodeMap.has(t)) {
      errors.push({ code: 'DANGLING_EDGE', nodeId: f, message: `Edge references unknown downstream node "${f}" -> "${t}".` });
      return;
    }
    if (f === t) {
      errors.push({ code: 'SELF_LOOP', nodeId: f, message: `Node "${f}" cannot depend on itself.` });
      return;
    }
    const key = `${f}\0${t}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ from: f, to: t, ...meta });
  };

  for (const n of nodes) {
    for (const dep of n.deps) addEdge(dep, n.id);
  }
  for (const e of Array.isArray(rawEdges) ? rawEdges : []) {
    if (e && typeof e === 'object') addEdge(e.from, e.to, { port: e.port || undefined });
  }

  // Re-sync each node's canonical deps list from the merged edges
  const incoming = new Map(nodes.map(n => [n.id, []]));
  const outgoing = new Map(nodes.map(n => [n.id, []]));
  for (const e of edges) {
    incoming.get(e.to).push(e.from);
    outgoing.get(e.from).push(e.to);
  }
  for (const n of nodes) {
    n.deps = [...incoming.get(n.id)].sort();
  }

  // Kahn's topological sort with deterministic lexicographical tie-breaking
  const inDegree = new Map(nodes.map(n => [n.id, incoming.get(n.id).length]));
  const ready = nodes.filter(n => inDegree.get(n.id) === 0).map(n => n.id).sort();
  const order = [];

  while (ready.length) {
    const id = ready.shift();
    order.push(id);
    const nexts = outgoing.get(id) || [];
    for (const nxt of nexts) {
      const deg = inDegree.get(nxt) - 1;
      inDegree.set(nxt, deg);
      if (deg === 0) {
        // Insert sorted to keep deterministic topological order
        let idx = ready.findIndex(x => x > nxt);
        if (idx < 0) ready.push(nxt);
        else ready.splice(idx, 0, nxt);
      }
    }
  }

  const cycleNodes = nodes.filter(n => !order.includes(n.id)).map(n => n.id).sort();
  if (cycleNodes.length) {
    errors.push({
      code: 'GRAPH_CYCLE',
      message: `Compute graph contains a cycle involving node(s): ${cycleNodes.join(', ')}.`,
      detail: { cycleNodes },
    });
  }

  // Exact transitive ancestors for O(1) concurrency detection
  const ancestors = new Map();
  for (const id of order) {
    const anc = new Set();
    for (const p of incoming.get(id)) {
      anc.add(p);
      const pAnc = ancestors.get(p);
      if (pAnc) for (const a of pAnc) anc.add(a);
    }
    ancestors.set(id, anc);
  }

  return { nodes, nodeMap, edges, incoming, outgoing, order, cycleNodes, ancestors, errors };
}

function areNodesConcurrent(idA, idB, ancestors) {
  if (idA === idB) return false;
  const ancA = ancestors.get(idA);
  const ancB = ancestors.get(idB);
  if (ancA && ancA.has(idB)) return false; // B happens before A
  if (ancB && ancB.has(idA)) return false; // A happens before B
  return true;
}

// ---- Disjoint File Ownership Validation --------------------------------------

function validateDisjointOwnership(nodes, ancestors) {
  const errors = [];
  const parsedByNode = new Map();

  for (const n of nodes) {
    const parsed = [];
    for (const raw of n.writeAllowlist || []) {
      const res = normalizeRepoPath(raw);
      if (!res.ok) {
        errors.push({ code: 'INVALID_WRITE_PATH', nodeId: n.id, message: `Node "${n.id}": ${res.error}` });
      } else {
        parsed.push({ raw, ...res });
      }
    }
    parsedByNode.set(n.id, parsed);
  }

  const writers = nodes.filter(n =>
    n.kind !== 'mechanical'
      ? (n.needs.includes('repo_write') || (n.writeAllowlist && n.writeAllowlist.length > 0))
      : (n.writeAllowlist && n.writeAllowlist.length > 0)
  );

  for (let i = 0; i < writers.length; i++) {
    for (let j = i + 1; j < writers.length; j++) {
      const a = writers[i];
      const b = writers[j];
      if (!areNodesConcurrent(a.id, b.id, ancestors)) continue;

      const listA = parsedByNode.get(a.id) || [];
      const listB = parsedByNode.get(b.id) || [];
      if (!listA.length) {
        errors.push({
          code: 'MISSING_WRITE_ALLOWLIST',
          nodeId: a.id,
          message: `Concurrent writer node "${a.id}" (parallel with "${b.id}") must declare an explicit writeAllowlist.`,
        });
        continue;
      }
      if (!listB.length) {
        errors.push({
          code: 'MISSING_WRITE_ALLOWLIST',
          nodeId: b.id,
          message: `Concurrent writer node "${b.id}" (parallel with "${a.id}") must declare an explicit writeAllowlist.`,
        });
        continue;
      }
      for (const pa of listA) {
        for (const pb of listB) {
          if (pathsOverlap(pa, pb)) {
            errors.push({
              code: 'OVERLAPPING_WRITE_ALLOWLIST',
              nodeId: a.id,
              message: `Concurrent writer nodes "${a.id}" ("${pa.raw}") and "${b.id}" ("${pb.raw}") have overlapping write allowlists. Serialize them or split ownership.`,
              detail: { nodeA: a.id, pathA: pa.raw, nodeB: b.id, pathB: pb.raw },
            });
          }
        }
      }
    }
  }

  return errors;
}

// ---- 0-Token Static Preflight Gate -------------------------------------------

function validateGraphPreflight(graph, opts = {}) {
  const errors = [];
  const warnings = [];
  if (!graph || typeof graph !== 'object') {
    return { ok: false, errors: [{ code: 'INVALID_GRAPH', message: 'Graph definition must be an object.' }], warnings };
  }

  const rawNodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const rawEdges = Array.isArray(graph.edges) ? graph.edges : [];
  if (!rawNodes.length) {
    return { ok: false, errors: [{ code: 'EMPTY_GRAPH', message: 'Graph must contain at least one node.' }], warnings };
  }

  const analysis = analyzeGraph(rawNodes, rawEdges);
  errors.push(...analysis.errors);

  if (!analysis.cycleNodes.length) {
    errors.push(...validateDisjointOwnership(analysis.nodes, analysis.ancestors));
  }

  // Optional Vision Plan contract validation
  if (graph.visionPlan !== undefined && graph.visionPlan !== null) {
    const vp = validateSchema(VISION_PLAN_SCHEMA, graph.visionPlan, '$.visionPlan');
    if (!vp.ok) {
      for (const e of vp.errors) {
        errors.push({ code: 'VISION_PLAN_INVALID', message: e.message, detail: e });
      }
    }
  }

  // Verify declared requiredTools exist in the real host/project environment
  const installedSet = opts.installedTools instanceof Set
    ? opts.installedTools
    : Array.isArray(opts.installedTools)
      ? new Set(opts.installedTools)
      : null;

  if (installedSet) {
    for (const n of analysis.nodes) {
      for (const tool of n.requiredTools) {
        if (!installedSet.has(tool)) {
          errors.push({
            code: 'MISSING_REQUIRED_TOOL',
            nodeId: n.id,
            message: `Node "${n.id}" requires tool "${tool}", which is not installed in the target environment.`,
            detail: { tool },
          });
        }
      }
    }
  }

  // Verify differentFamilyFrom references valid nodes
  for (const n of analysis.nodes) {
    if (n.differentFamilyFrom) {
      const refs = Array.isArray(n.differentFamilyFrom) ? n.differentFamilyFrom : [n.differentFamilyFrom];
      for (const r of refs) {
        if (!analysis.nodeMap.has(r)) {
          errors.push({
            code: 'INVALID_FAMILY_REF',
            nodeId: n.id,
            message: `Node "${n.id}" declares differentFamilyFrom "${r}", which does not exist in the graph.`,
          });
        }
      }
    }
  }

  // Static capability & seat feasibility check (if router callback provided)
  const resolvedSeats = new Map();
  if (typeof opts.resolveSeat === 'function' && !analysis.cycleNodes.length) {
    const familyByNode = new Map();
    for (const id of analysis.order) {
      const n = analysis.nodeMap.get(id);
      const excludeFamilies = [];
      const excludeFamilyCounts = {};
      let lastExcludedFamily = null;
      if (n.differentFamilyFrom) {
        const refs = Array.isArray(n.differentFamilyFrom) ? n.differentFamilyFrom : [n.differentFamilyFrom];
        for (const r of refs) {
          const fam = familyByNode.get(r);
          if (fam) {
            excludeFamilies.push(fam);
            excludeFamilyCounts[fam] = (excludeFamilyCounts[fam] || 0) + 1;
            lastExcludedFamily = fam;
          }
        }
      }
      const res = opts.resolveSeat(n, {
        excludeFamilies,
        excludeFamilyCounts,
        lastExcludedFamily,
        allowFamilyFallback: Boolean(n.allowFamilyFallback),
      });
      if (!res || !res.ok) {
        errors.push({
          code: (res && res.code) || 'CAPABILITY_PREFLIGHT_FAILED',
          nodeId: n.id,
          message: (res && res.message) || `No eligible executor/seat for node "${n.id}".`,
          detail: res && res.rejections ? { rejections: res.rejections } : undefined,
        });
      } else {
        resolvedSeats.set(n.id, res);
        if (res.seat && res.seat.family) familyByNode.set(n.id, res.seat.family);
        if (res.requiresFileSpill) {
          warnings.push({
            code: 'FILE_SPILL_REQUIRED',
            nodeId: n.id,
            message: `Node "${n.id}" promptBytes (${n.promptBytes}) exceeds ${res.seat.harness} inline cap; context pack will spill to workspace file.`,
          });
        }
      }
    }
  }

  // Budget preflight (loud refusal before spending money)
  const budget = graph.budget || opts.budget || null;
  const budgetMax = (budget && budget.maxUsd != null && budget.maxUsd !== '') ? Number(budget.maxUsd) : NaN;
  if (Number.isFinite(budgetMax)) {
    const estTotal = analysis.nodes.reduce((sum, n) => sum + (n.estimatedCostUsd || 0), 0);
    if (estTotal > budgetMax) {
      errors.push({
        code: 'BUDGET_PREFLIGHT_EXCEEDED',
        message: `Estimated graph cost ($${estTotal.toFixed(2)}) exceeds hard budget maxUsd ($${budgetMax.toFixed(2)}).`,
        detail: { estimatedUsd: estTotal, maxUsd: budgetMax },
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    nodes: analysis.nodes,
    nodeMap: analysis.nodeMap,
    edges: analysis.edges,
    order: analysis.order,
    ancestors: analysis.ancestors,
    resolvedSeats,
  };
}

module.exports = {
  IR_VERSION,
  NODE_KINDS,
  NODE_ROLES,
  CAPABILITY_IDS,
  ACCESS_MODES,
  NODE_STATUSES,
  SUCCESS_NODE_STATUSES,
  TERMINAL_NODE_STATUSES,
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  VISION_PROPOSAL_SCHEMA,
  VISION_PLAN_SCHEMA,
  validateSchema,
  normalizeRepoPath,
  pathsOverlap,
  normalizeNode,
  analyzeGraph,
  areNodesConcurrent,
  validateDisjointOwnership,
  validateGraphPreflight,
};
