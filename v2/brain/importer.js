'use strict';
// Read-only importer for standalone Chattering v2.
// Delegates scanning and parsing to `v2/hands/external-sessions.js` (so the
// exact same incremental + branch-preserving logic runs in standalone v2 AND
// inside each person's OS account Hands worker when embedded in v1).

const { scanExternalFiles, parseExternalSessionFile } = require('../hands/external-sessions.js');

async function scanExternalSessions(notebook, env = process.env, { perAgentLimit = 500, ownerId = '' } = {}) {
  const knownMap = notebook.getImportedKnownMap({ ownerId: ownerId || null });
  const res = await scanExternalFiles(env, { perAgentLimit, knownMap });
  if (res.entries.length) {
    notebook.upsertImportedIndex(res.entries, { ownerId });
  }
  return { scanned: res.scanned, changed: res.changed, unchanged: res.unchanged };
}

async function importExternalConversation(notebook, sourceKey, { ownerId = '', ownerAccount = '' } = {}) {
  const already = notebook.getConversationBySourceKey(sourceKey);
  if (already) return already;
  const entry = notebook.getImportedEntry(sourceKey);
  if (!entry) throw Object.assign(new Error('Imported conversation not found in index.'), { status: 404 });
  const parsed = await parseExternalSessionFile(entry.harness, entry.sourcePath, { mtimeMs: entry.mtimeMs });
  return notebook.importParsedConversation(entry, parsed, { ownerId, ownerAccount });
}

module.exports = {
  scanExternalSessions,
  importExternalConversation,
};
