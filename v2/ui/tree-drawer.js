// Visual Conversation Tree & Branch Switcher for Chattering v2.

import { api } from './state.js';
import { esc } from './markdown.js';

export function renderTreePanel(hostEl, store, { onToast }) {
  if (!store.conversation || !store.nodes.size) {
    hostEl.innerHTML = `<p style="color:var(--text-muted);font-size:13px">No messages in this conversation yet.</p>`;
    return;
  }

  const activeIds = new Set(store.getActivePath().map(n => n.id));
  const headId = store.conversation.headNodeId;
  const roots = store.getChildren(null);

  const lines = [];
  function walk(node, depth) {
    const cls = [
      'tree-node',
      activeIds.has(node.id) ? 'active-path' : '',
      node.id === headId ? 'head' : '',
    ].filter(Boolean).join(' ');
    const who = node.kind === 'user' ? 'You' : (node.modelLabel || node.agentId || 'AI');
    const preview = String(node.text || '').replace(/\s+/g, ' ').trim().slice(0, 90) || `(${node.status})`;
    lines.push(`
      <div class="${cls}" style="margin-left:${Math.min(depth * 16, 80)}px" data-tree-node="${esc(node.id)}">
        <div style="display:flex;justify-content:space-between;gap:6px;font-weight:600">
          <span>${node.kind === 'merge' ? '⊕ ' : node.kind === 'user' ? '▸ ' : '◆ '}${esc(who)}</span>
          ${node.id === headId ? '<span class="agent-pill">Active</span>' : ''}
        </div>
        <div style="color:var(--text-muted);margin-top:2px">${esc(preview)}</div>
      </div>
    `);
    for (const child of store.getChildren(node.id)) walk(child, depth + 1);
  }

  for (const r of roots) walk(r, 0);
  hostEl.innerHTML = `
    <div style="font-size:12.5px;color:var(--text-muted)">Click any turn to switch the active branch.</div>
    <div>${lines.join('')}</div>
  `;

  hostEl.onclick = async e => {
    const el = e.target.closest('[data-tree-node]');
    if (!el || !store.activeConvId) return;
    try {
      await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/head`, {
        method: 'POST',
        body: { nodeId: el.dataset.treeNode },
      });
    } catch (err) {
      onToast(err.message);
    }
  };
}
