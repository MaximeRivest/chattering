'use strict';
// record-projects.js — which projects a record in the notes tree belongs to,
// and who may read it.
//
// The notes tree holds three kinds of record, each made from conversations:
//   projects/<slug>/…        a project's memory (and its areas')
//   epics/<id>.md            an epic: a story across chosen conversations
//   epics/<id>-mem/…         that epic's own memory documents
//   <date>-<slug>.md         a conversation's distilled note
// A record's project is never stored with it. It follows from the
// conversations it was made from, asked now: a conversation moved to
// another project, a fold, an epic given more conversations all change it,
// and a stored copy would have to be told about each (the search index
// once kept a project per passage and gave notes and epics none, so
// "this project" hid every one of them).
//
// What is stored is only what never changes: the conversation a note was
// distilled from, read from the note's own header (`- **Session:** <key>`,
// and `- **Directory:**` for when that conversation is gone).
//
// Who may read a record: what it was made from decides. Someone who sees
// all reads all; otherwise a project's memory needs the project, a note
// its conversation, an epic every one of its conversations. A record whose
// sources are not all known here (a deleted conversation, a hand-written
// note) is for those who see all: a summary can say what its sources say.

const path = require('path');

const HEADER_LINES = 40;

// rel: a path relative to the notes tree, '/' or the platform's separator.
const partsOf = rel => String(rel || '').split(/[\\/]+/).filter(Boolean);

// The conversation and folder a distilled note names in its header.
function noteHeader(text) {
  const head = String(text || '').split('\n', HEADER_LINES);
  let session = null, dir = null;
  for (const line of head) {
    const s = line.match(/^-\s+\*\*Session(?: id)?(?: \(Chattering\))?:\*\*\s+`?([^`\s]+)`?/);
    if (s && !session) session = s[1];
    const d = line.match(/^-\s+\*\*Directory:\*\*\s+`([^`]+)`/);
    if (d && !dir && d[1] !== '?') dir = d[1];
  }
  return session || dir ? { session, dir } : null;
}

// deps (all read at call time, so they are always current):
//   index()                 the conversations: { [key]: entry }
//   epics()                 the epics: { [id]: { sessionIds } }
//   projectOf(key)          a conversation's project now
//   projectOfDir(dir)       the project a folder belongs to (or null)
//   projectOfMemorySlug(s)  the project whose memory folder is projects/<s>
//   memorySlugOf(project)   that folder's name
//   sep                     the separator stored paths use (path.sep)
function createRecordProjects(deps) {
  const sep = deps.sep || path.sep;
  const notes = new Map(); // rel → { session, dir }: learned from headers

  function learn(rel, text) {
    const p = partsOf(rel);
    if (p.length !== 1 || !p[0].endsWith('.md')) return;
    const h = noteHeader(text);
    if (h) notes.set(rel, h); else notes.delete(rel);
  }
  function forget(rel) { notes.delete(rel); }

  // The conversations an epic was made from, with how many each project has.
  function epicSources(id) {
    const epic = (deps.epics() || {})[id];
    if (!epic) return null;
    const index = deps.index() || {};
    const all = Array.isArray(epic.sessionIds) ? epic.sessionIds : [];
    return { all, live: all.filter(k => index[k]) };
  }
  // Most conversations first: the epic's main project leads.
  function projectsOfKeys(keys) {
    const count = new Map();
    for (const k of keys) {
      const p = deps.projectOf(k);
      if (p) count.set(p, (count.get(p) || 0) + 1);
    }
    return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([p]) => p);
  }

  // What one record is: { kind: 'memory'|'epic'|'note'|'other', projects,
  //   sources: conversation keys it was made from (null: unknown),
  //   complete: every source is known here, epicId? }
  function of(rel) {
    const p = partsOf(rel);
    if (p[0] === 'projects' && p.length >= 3) {
      const project = deps.projectOfMemorySlug(p[1]);
      return { kind: 'memory', projects: project ? [project] : [], sources: null, complete: !!project };
    }
    if (p[0] === 'epics' && p.length >= 2) {
      const epicId = p.length === 2 ? p[1].replace(/\.md$/, '') : p[1].replace(/-mem$/, '');
      const src = epicSources(epicId);
      if (!src) return { kind: 'epic', epicId, projects: [], sources: null, complete: false };
      return { kind: 'epic', epicId, projects: projectsOfKeys(src.live), sources: src.live,
        complete: src.live.length > 0 && src.live.length === src.all.length };
    }
    if (p.length === 1 && p[0].endsWith('.md')) {
      const h = notes.get(rel);
      if (!h) return { kind: 'note', projects: [], sources: null, complete: false };
      const index = deps.index() || {};
      if (h.session && index[h.session]) {
        const project = deps.projectOf(h.session);
        return { kind: 'note', projects: project ? [project] : [], sources: [h.session], complete: true };
      }
      // Its conversation is gone: the folder it ran in still names a project.
      const project = h.dir ? deps.projectOfDir(h.dir) : null;
      return { kind: 'note', projects: project ? [project] : [], sources: null, complete: false };
    }
    return { kind: 'other', projects: [], sources: null, complete: false };
  }

  // The records of one project, as the search index can match them:
  // folders whose every document is the project's, and single files.
  function docsOf(project) {
    const out = { prefixes: [], files: [] };
    if (!project) return out;
    out.prefixes.push(['projects', deps.memorySlugOf(project)].join(sep) + sep);
    const index = deps.index() || {};
    for (const [id, epic] of Object.entries(deps.epics() || {})) {
      const keys = (epic && Array.isArray(epic.sessionIds) ? epic.sessionIds : []).filter(k => index[k]);
      if (!keys.some(k => deps.projectOf(k) === project)) continue;
      out.files.push(['epics', id + '.md'].join(sep));
      out.prefixes.push(['epics', id + '-mem'].join(sep) + sep);
    }
    for (const rel of notes.keys()) if (of(rel).projects.includes(project)) out.files.push(rel);
    return out;
  }

  // Whether a person may read a record. who: { seesAll, keyVisible(key),
  // projectVisible(name) }.
  function visible(rel, who) {
    if (who.seesAll) return true;
    const r = of(rel);
    if (r.kind === 'memory') return r.complete && r.projects.every(p => who.projectVisible(p));
    if (r.kind === 'epic' || r.kind === 'note') return r.complete && r.sources.every(k => who.keyVisible(k));
    return false;
  }

  // A search group of a record, told its projects; `prefer` (the project
  // being searched or boosted) is named first when the record is in it.
  function place(group, prefer) {
    if (!group || group.key || !group.file) return group;
    const projects = of(group.file).projects;
    group.projects = projects;
    group.project = prefer && projects.includes(prefer) ? prefer : (projects[0] || null);
    return group;
  }

  return { learn, forget, of, docsOf, visible, place, learned: () => notes.size };
}

module.exports = { createRecordProjects, noteHeader, partsOf };
