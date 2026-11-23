'use strict';
// The compose box of an Antigravity conversation: the same contract as
// pi-composer.js and codex-composer.js (`commands`, `complete`, `apply`,
// `cancel`), offering Chattering's HTML controls (`model`, `thinking`,
// `compact`, `settings`, `tree`), Antigravity's discovered workspace/global
// skills (`/scholars-search`, `/workshop`, `/antigravity-guide`, …), and `@`
// workspace file search.

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { commands: hostCommands } = require('./compose-commands');
const { editorState } = require('./pi-composer');

const AGY_HTML_COMMANDS = new Set(['model', 'thinking', 'settings', 'tree']);
const AGY_NATIVE_SLASH = [
  { name: 'plan', description: 'Switch to Plan mode or draft an implementation plan before editing' },
  { name: 'goal', description: 'Run thoroughly until the goal is completely achieved and verified' },
  { name: 'grill-me', description: 'Interactive design interview to align on decisions before coding' },
  { name: 'boost', description: 'Deep multi-perspective analysis, planning, and rigorous verification' },
  { name: 'learn', description: 'Capture a reusable workflow or lesson as a persistent customization' },
];
const MAX_ITEMS = 30;

function createAgyComposer({ fileSearch, menus, models, skills, now = Date.now, timeoutMs = 5000 }) {
  const snapshots = new Map();
  const readMenus = menus || (async (cwd, principal) => ({
    models: models ? await models(cwd, principal) : [],
    skills: skills ? await skills(cwd, principal) : [],
  }));

  async function commandList(cwd, principal) {
    const builtins = hostCommands.filter(c => AGY_HTML_COMMANDS.has(c.name)).map(c => ({
      name: c.name,
      description: c.name === 'thinking' ? 'Choose how hard Antigravity thinks (Shift+Tab cycles)' : c.description,
      source: 'builtin',
      argumentHint: c.argumentHint,
    }));
    const native = AGY_NATIVE_SLASH.map(c => ({ name: c.name, description: c.description, source: 'agy' }));
    let skillItems = [];
    try {
      const m = await Promise.race([readMenus(cwd, principal), new Promise(r => setTimeout(() => r(null), timeoutMs))]);
      skillItems = ((m && m.skills) || []).map(s => ({
        name: s.name,
        description: s.description || 'Antigravity skill',
        source: s.builtin ? 'agy-skill' : 'skill',
      }));
    } catch {}
    const seen = new Set();
    const out = [];
    for (const item of [...builtins, ...native, ...skillItems]) {
      if (!item.name || seen.has(item.name)) continue;
      seen.add(item.name);
      out.push(item);
    }
    return out;
  }

  async function complete(input, { cwd = null, principal = null } = {}) {
    const state = editorState(input);
    const key = String(input.clientId || '');
    if (!key) throw new Error('Composer client id is required');
    snapshots.delete(key);
    const lineStart = state.text.lastIndexOf('\n', state.cursor - 1) + 1;
    const before = state.text.slice(lineStart, state.cursor);
    let items = [], start = state.cursor;

    const at = /(?:^|\s)@("?[^\s"]*)$/.exec(before);
    if (at && fileSearch) {
      const query = at[1].replace(/^"/, '');
      start = state.cursor - at[1].length - 1;
      const found = await Promise.race([fileSearch(query, cwd, principal), new Promise(r => setTimeout(() => r([]), timeoutMs))]);
      items = (Array.isArray(found) ? found : []).slice(0, MAX_ITEMS).map(f => {
        const rel = String(f.path || f);
        const dir = !!f.directory || rel.endsWith('/');
        const shown = rel + (dir && !rel.endsWith('/') ? '/' : '');
        return {
          value: '@' + (/[\s"]/.test(shown) ? JSON.stringify(shown) : shown),
          label: path.basename(rel.replace(/\/+$/, '')) + (dir ? '/' : ''),
          description: shown,
          directory: dir,
        };
      });
    } else if (lineStart === 0 && /^\/[^\s]*$/.test(before)) {
      const q = before.slice(1).toLowerCase();
      start = 0;
      const cmds = await commandList(cwd, principal);
      items = cmds.filter(c => c.name.toLowerCase().includes(q)).slice(0, MAX_ITEMS).map(c => ({
        value: '/' + c.name,
        label: c.name,
        description: c.description,
      }));
    } else if (lineStart === 0) {
      const m = /^\/(model|thinking)\s+(\S*)$/.exec(before);
      if (m) {
        start = state.cursor - m[2].length;
        const menuData = await readMenus(cwd, principal).catch(() => null);
        const list = (menuData && menuData.models) || [];
        if (m[1] === 'model') {
          items = list.map(x => ({ value: x.id, label: x.displayName || x.id, description: x.description || '' }));
        } else {
          const current = list.find(x => x.id === input.model) || list.find(x => x.isDefault) || list[0];
          items = ((current && current.efforts) || []).map(e => ({ value: e.effort, label: e.effort, description: e.description || '' }));
        }
        items = items.filter(i => i.value.toLowerCase().includes(m[2].toLowerCase()));
      }
    }

    if (!items.length) return { items: [], snapshot: null };
    const snapshot = randomUUID();
    snapshots.set(key, { snapshot, at: now(), text: state.text, cursor: state.cursor, start, items });
    if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value);
    return {
      snapshot,
      prefix: state.text.slice(start, state.cursor),
      items: items.map(({ value, label, description }) => ({ value, label, description })),
    };
  }

  function apply(input) {
    const state = editorState(input);
    const key = String(input.clientId || '');
    const saved = snapshots.get(key);
    if (!saved || saved.snapshot !== input.snapshot || saved.text !== state.text || saved.cursor !== state.cursor || now() - saved.at > 60000
      || !Number.isInteger(input.itemIndex) || !saved.items[input.itemIndex]) {
      throw new Error('Completion expired; ask for suggestions again');
    }
    snapshots.delete(key);
    const item = saved.items[input.itemIndex];
    const insert = item.value + (item.directory ? '' : ' ');
    const text = state.text.slice(0, saved.start) + insert + state.text.slice(state.cursor).replace(/^ /, '');
    return { text, cursor: saved.start + insert.length };
  }

  function cancel(input) {
    snapshots.delete(String(input.clientId || ''));
    return { cancelled: true };
  }

  return { commands: commandList, complete, apply, cancel };
}

module.exports = { createAgyComposer, AGY_NATIVE_SLASH };
