'use strict';
// The pictures an Antigravity step looked at (design/115). Antigravity
// keeps them as files beside its database:
//   <agy folder>/brain/<conversation id>/.system_generated/logs/media/
//     step_<step index>_media_<n>.<png|jpg|gif|webp>
// (seen 2026-11-20, agy 1.3.4). Read-only, and only as the account that
// keeps the conversation: reached through person-ops.js ('agent.transcript',
// 'agent.image'), never loaded by the hub itself.
const fs = require('node:fs');
const path = require('node:path');

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', weba: 'audio/webm',
};
const MAX_BYTES = 48 * 1024 * 1024;

function mediaDir(dbPath) {
  const id = path.basename(dbPath).replace(/\.db$/i, '');
  return path.join(path.dirname(path.dirname(dbPath)), 'brain', id, '.system_generated', 'logs', 'media');
}
// Map(step index → [{ n, mime, file }]), each list in order.
function mediaOf(dbPath) {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(mediaDir(dbPath)); } catch { return out; }
  for (const name of names) {
    const m = /^step_(\d+)_media_(\d+)\.([a-z0-9]+)$/i.exec(name);
    const mime = m && MIME[m[3].toLowerCase()];
    if (!mime) continue;
    const idx = Number(m[1]);
    if (!out.has(idx)) out.set(idx, []);
    out.get(idx).push({ n: Number(m[2]), mime, file: name });
  }
  for (const list of out.values()) list.sort((a, b) => a.n - b.n);
  return out;
}
// Picture `n` of step "s<idx>": { body, mime }, or null.
function mediaAt(dbPath, entry, n) {
  const m = /^s(\d+)$/.exec(String(entry || ''));
  if (!m) return null;
  const hit = (mediaOf(dbPath).get(Number(m[1])) || []).find(x => x.n === Number(n));
  if (!hit) return null;
  try {
    const file = path.join(mediaDir(dbPath), hit.file);
    if (fs.statSync(file).size > MAX_BYTES) return null;
    return { body: fs.readFileSync(file), mime: hit.mime };
  } catch { return null; }
}

module.exports = { mediaOf, mediaAt, mediaDir };
