'use strict';
// compute-graph/cas.js — Canonical content-addressed identity & caching for
// Chattering Compute Graph.
//
// Follows FunctAI's identity hierarchy (`interface ⊂ version ⊂ setup`,
// orthogonal to `placement`) and single-flight claim semantics, plus Semantic
// Early Cutoff on normalized outputs so unchanged upstream interfaces skip
// downstream rebuilds at $0 token cost.
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const crypto = require('node:crypto');

const DEFAULT_VOLATILE_KEYS = Object.freeze([
  'ts',
  'timestamp',
  'startedAt',
  'finishedAt',
  'durationMs',
  'wallMs',
  'runId',
  'callId',
  'nodeRunId',
  'seq',
]);

/**
 * Canonical JSON serialization (sorted object keys, ECMAScript numbers).
 * Matches FunctAI's `canonical` rule so identical logical values always yield
 * byte-identical digests.
 */
function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map(v => (v === undefined ? 'null' : canonicalJson(v))).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256(text) {
  return 'sha256:' + crypto.createHash('sha256').update(String(text)).digest('hex');
}

function digestValue(value) {
  return sha256(canonicalJson(value));
}

/**
 * Strip volatile runtime fields (timestamps, durations, run IDs) before
 * computing a semantic output digest for early cutoff.
 */
function stripVolatile(value, volatileSet) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(v => stripVolatile(v, volatileSet));
  const out = {};
  for (const k of Object.keys(value).sort()) {
    if (volatileSet.has(k) || value[k] === undefined) continue;
    out[k] = stripVolatile(value[k], volatileSet);
  }
  return out;
}

// ---- Identity Hierarchy: interface ⊂ version ⊂ setup -------------------------

function interfaceDigest(node) {
  return digestValue({
    v: 1,
    kind: node.kind || 'agent',
    role: node.role || 'custom',
    needs: [...(node.needs || [])].sort(),
    inputSchema: node.inputSchema || null,
    outputSchema: node.outputSchema || null,
  });
}

function versionDigest(node) {
  return digestValue({
    v: 1,
    interface: interfaceDigest(node),
    promptTemplate: node.promptTemplate || node.prompt || '',
    command: node.command || '',
    program: node.program || '',
    writeAllowlist: [...(node.writeAllowlist || [])].sort(),
    requiredTools: [...(node.requiredTools || [])].sort(),
    codeHash: node.codeHash || null,
  });
}

function setupDigest(node, seat = null) {
  const s = seat || {};
  return digestValue({
    v: 1,
    version: versionDigest(node),
    executor: s.executor || node.kind || 'agent',
    harness: s.harness || null,
    account: s.account || null,
    model: s.model || null,
    effort: s.effort || null,
    accessMode: s.accessMode || node.accessMode || null,
    sandboxReach: s.sandboxReach || null,
    toolSchemaDigest: s.toolSchemaDigest || null,
  });
}

/**
 * Exact CAS lookup key for a single node materialization.
 * `inputDigests` MUST map each upstream dependency id to its *normalized*
 * `outputDigest` so Semantic Early Cutoff kicks in automatically whenever an
 * upstream node re-runs and produces an equivalent output.
 */
function actionDigest({ setupDigest: setup, inputDigests = {}, repoTreeSha = null, envDigest = null }) {
  return digestValue({
    v: 1,
    setup,
    inputs: inputDigests,
    repoTreeSha: repoTreeSha || null,
    envDigest: envDigest || null,
  });
}

function outputDigest(output, { volatileKeys = DEFAULT_VOLATILE_KEYS, normalize = null } = {}) {
  const base = typeof normalize === 'function' ? normalize(output) : output;
  const vSet = volatileKeys instanceof Set ? volatileKeys : new Set(volatileKeys || []);
  return digestValue(stripVolatile(base, vSet));
}

// ---- Pure In-Memory CAS Store with Single-Flight Lease Claims ----------------

function createMemoryCas({ leaseTtlMs = 120000, now = () => Date.now() } = {}) {
  const entries = new Map(); // actionDigest -> { actionDigest, outputDigest, blobDigest, value, meta, storedAt }
  const blobs = new Map();   // blobDigest -> serialized string
  const claims = new Map();  // actionDigest -> { holder, expiresAt }
  const stats = { hits: 0, misses: 0, puts: 0, earlyCutoffs: 0 };

  function putBlob(value) {
    const raw = typeof value === 'string' ? value : canonicalJson(value);
    const digest = sha256(raw);
    if (!blobs.has(digest)) blobs.set(digest, raw);
    return { digest, bytes: Buffer.byteLength(raw, 'utf8') };
  }

  function getBlob(digest) {
    return blobs.has(digest) ? blobs.get(digest) : null;
  }

  function getAction(key) {
    const hit = entries.get(key) || null;
    if (hit) stats.hits++;
    else stats.misses++;
    return hit;
  }

  function peekAction(key) {
    return entries.get(key) || null;
  }

  function putAction(key, { output, outputDigest: explicitOutDigest = null, meta = null, normalize = null } = {}) {
    const outDig = explicitOutDigest || outputDigest(output, { normalize });
    const blob = putBlob(output);
    const prev = entries.get(key);
    if (prev && prev.outputDigest === outDig) stats.earlyCutoffs++;
    const rec = {
      actionDigest: key,
      outputDigest: outDig,
      blobDigest: blob.digest,
      bytes: blob.bytes,
      value: output,
      meta: meta ? { ...meta } : null,
      storedAt: now(),
    };
    entries.set(key, rec);
    claims.delete(key);
    stats.puts++;
    return rec;
  }

  function claim(key, holder) {
    const t = now();
    const existing = claims.get(key);
    if (existing && existing.expiresAt > t && existing.holder !== holder) {
      return { acquired: false, holder: existing.holder, expiresAt: existing.expiresAt };
    }
    const expiresAt = t + leaseTtlMs;
    claims.set(key, { holder, expiresAt });
    return { acquired: true, holder, expiresAt };
  }

  function release(key, holder) {
    const existing = claims.get(key);
    if (existing && existing.holder === holder) {
      claims.delete(key);
      return true;
    }
    return false;
  }

  function exportSnapshot() {
    return {
      entries: [...entries.entries()],
      blobs: [...blobs.entries()],
      stats: { ...stats },
    };
  }

  function loadSnapshot(snap) {
    entries.clear();
    blobs.clear();
    claims.clear();
    if (snap && Array.isArray(snap.blobs)) {
      for (const [k, v] of snap.blobs) blobs.set(k, v);
    }
    if (snap && Array.isArray(snap.entries)) {
      for (const [k, v] of snap.entries) entries.set(k, v);
    }
    if (snap && snap.stats) Object.assign(stats, snap.stats);
  }

  return {
    putBlob,
    getBlob,
    getAction,
    peekAction,
    putAction,
    claim,
    release,
    stats: () => ({ ...stats, size: entries.size, blobs: blobs.size }),
    exportSnapshot,
    loadSnapshot,
  };
}

module.exports = {
  DEFAULT_VOLATILE_KEYS,
  canonicalJson,
  sha256,
  digestValue,
  stripVolatile,
  interfaceDigest,
  versionDigest,
  setupDigest,
  actionDigest,
  outputDigest,
  createMemoryCas,
};
