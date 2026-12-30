'use strict';
// Unit tests for semantic-embeddings.js local SQLite dense vector index
// (design/123): cosine similarity ranking, FTS5 hybrid candidate re-ranking,
// namespace isolation, incremental prefix removal, model-change wipe, and disk
// persistence.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createVectorStore } = require('../semantic-embeddings.js');

test('semantic-embeddings: cosine search, hybrid lexical boost, namespace isolation, prefix delete & persistence', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-vecs-'));
  const dbPath = path.join(tmp, 'semantic-vectors.db');
  try {
    const store = createVectorStore({ dbPath });
    assert.ok(store, 'node:sqlite vector store created');

    assert.equal(store.ensureModelKey('openai-embeddings|v1|text-embedding-3-small|0', 'team'), false);

    // Upsert units into 'team' namespace and another namespace 'private'
    const inserted = store.upsertUnits('team', [
      { id: 'conv:c1|m0', meta: { kind: 'message', key: 'c1', title: 'GPU planning', snip: 'RTX 4090 cluster' } },
      { id: 'conv:c2|m0', meta: { kind: 'message', key: 'c2', title: 'Payroll & taxes', snip: 'Q4 payroll run' } },
      { id: 'md:notes/audio.md|s0', meta: { kind: 'note', file: 'notes/audio.md', title: 'PipeWire audio', snip: 'Dual-track meeting audio' } },
    ], [
      [1.0, 0.0, 0.0, 0.0],
      [0.0, 1.0, 0.0, 0.0],
      [0.8, 0.6, 0.0, 0.0],
    ]);
    assert.equal(inserted, 3);

    store.upsertUnits('other-ns', [
      { id: 'conv:secret|m0', meta: { kind: 'message', key: 'secret', title: 'Isolated' } },
    ], [
      [1.0, 0.0, 0.0, 0.0],
    ]);

    // Pure dense cosine search in 'team' does not leak 'other-ns'
    const q = [0.95, 0.31, 0.0, 0.0];
    const res1 = store.search('team', q, { limit: 10 });
    assert.equal(res1.hits.length, 3);
    assert.equal(res1.hits.some(h => h.id === 'conv:secret|m0'), false, 'namespace isolation enforced');
    // c1 is [1,0,0,0] -> cos 0.95; audio.md is [0.8,0.6,0,0] -> cos 0.946; c2 is [0,1,0,0] -> cos 0.31
    assert.equal(res1.hits[0].id, 'conv:c1|m0');
    assert.equal(res1.hits[1].id, 'md:notes/audio.md|s0');

    // Hybrid FTS5 candidate re-ranking boost lifts the exact lexical match cleanly
    const boosts = new Map([['f:notes/audio.md', 1.0]]);
    const resHybrid = store.search('team', q, { limit: 10, lexicalBoosts: boosts, candidateWeight: 0.15 });
    assert.equal(resHybrid.hits[0].id, 'md:notes/audio.md|s0');

    // Prefix removal deletes one source cleanly
    const removed = store.removeByPrefix('team', 'conv:c1|');
    assert.equal(removed, 1);
    const resAfterDel = store.search('team', [1, 0, 0, 0], { limit: 10 });
    assert.equal(resAfterDel.hits.some(h => h.id === 'conv:c1|m0'), false);

    // Stats & persistence across reopen
    const st = store.stats('team');
    assert.equal(st.units, 2);
    assert.equal(st.dim, 4);
    store.close();

    const reopened = createVectorStore({ dbPath });
    const resReloaded = reopened.search('team', [0.0, 1.0, 0.0, 0.0], { limit: 5 });
    assert.equal(resReloaded.hits[0].id, 'conv:c2|m0');

    // Switching embedding model clears incompatible vectors automatically
    const wiped = reopened.ensureModelKey('openai-embeddings|v1|text-embedding-3-large|1024', 'team');
    assert.equal(wiped, true);
    assert.equal(reopened.stats('team').units, 0);
    assert.equal(reopened.stats('other-ns').units, 1, 'other namespace unaffected when ns scoped');
    reopened.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
