// Visual Conversation Tree, Branch Switcher, and Universal Cross-Harness
// Delegation Graph Explorer for Chattering v2.

import { api } from './state.js';
import { esc } from './markdown.js';

const HARNESS_LABELS = {
  agy: 'Antigravity',
  claude: 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  muse: 'Muse',
};

export function harnessShortLabel(agentId) {
  const k = String(agentId || '').toLowerCase();
  return HARNESS_LABELS[k] || agentId || 'AI';
}

export function delegationStatusMeta(status) {
  switch (String(status || '')) {
    case 'running':
      return { glyph: '●', word: 'running', tone: 'live' };
    case 'waiting_approval':
      return { glyph: '⚠', word: 'needs OK', tone: 'warn' };
    case 'completed':
      return { glyph: '✓', word: 'done', tone: 'ok' };
    case 'failed':
      return { glyph: '✗', word: 'failed', tone: 'bad' };
    case 'cancelled':
      return { glyph: '⊘', word: 'cancelled', tone: 'muted' };
    case 'incomplete':
      return { glyph: '◌', word: 'incomplete', tone: 'warn' };
    default:
      return { glyph: '·', word: String(status || 'unknown'), tone: 'muted' };
  }
}

export function formatDurationCompact(createdAt, finishedAt) {
  const start = createdAt ? Date.parse(createdAt) : 0;
  if (!Number.isFinite(start) || start <= 0) return '';
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m${String(sec % 60).padStart(2, '0')}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h${String(min % 60).padStart(2, '0')}m`;
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1000000) return (num / 1000000).toFixed(1).replace(/\.0$/, '') + 'M tok';
  if (num >= 1000) return (num / 1000).toFixed(1).replace(/\.0$/, '') + 'k tok';
  return `${num} tok`;
}

function buildGraphChildrenMap(delegations) {
  const byParentConv = new Map();
  for (const d of delegations || []) {
    const key = d.parentConversationId;
    if (!byParentConv.has(key)) byParentConv.set(key, []);
    byParentConv.get(key).push(d);
  }
  return byParentConv;
}

function renderDelegationGraphHtml(graph, activeConvId, { canAct = true, focusDelegationId = null, openPeeks = null } = {}) {
  const root = graph.rootConversation;
  const list = Array.isArray(graph.delegations) ? graph.delegations : [];
  const s = graph.summary || {};
  const byParentConv = buildGraphChildrenMap(list);

  const summaryBits = [
    `${s.total || list.length} ${(s.total || list.length) === 1 ? 'subagent' : 'subagents'}`,
    s.running ? `● ${s.running} running` : '',
    s.waitingApproval ? `⚠ ${s.waitingApproval} waiting OK` : '',
    s.completed ? `✓ ${s.completed} done` : '',
    s.failed ? `✗ ${s.failed} failed` : '',
    s.cancelled ? `⊘ ${s.cancelled} cancelled` : '',
    s.totalTools ? `${s.totalTools} tools` : '',
    formatCompactTokens(s.totalOutputTokens),
  ].filter(Boolean);

  const harnessPills = (s.harnesses || []).map(h => `<span class="dg-graph-hpill">${esc(harnessShortLabel(h))}</span>`).join('');

  const rows = [];
  if (root) {
    const isHere = root.id === activeConvId;
    const rootModel = root.modelLabel || harnessShortLabel(root.agentId);
    rows.push(`
      <div class="dg-graph-node is-root${isHere ? ' is-here' : ''}" data-graph-conv="${esc(root.id)}">
        <div class="dg-graph-node-hdr">
          <button type="button" class="dg-graph-open-main" data-graph-open-conv="${esc(root.id)}" title="Open root conversation">
            <span class="dg-graph-glyph" aria-hidden="true">${root.active ? '●' : '◆'}</span>
            <span class="dg-graph-title">${esc(root.title || 'Root conversation')}</span>
          </button>
          <span class="dg-graph-badges">
            ${rootModel ? `<span class="agent-pill">${esc(rootModel)}</span>` : ''}
            <span class="dg-graph-tag">root</span>
            ${isHere ? '<span class="dg-graph-here">here</span>' : ''}
          </span>
        </div>
      </div>
    `);
  }

  const visited = new Set();
  function walk(parentConvId, depth) {
    const kids = byParentConv.get(parentConvId) || [];
    for (let i = 0; i < kids.length; i++) {
      const d = kids[i];
      if (!d || visited.has(d.id)) continue;
      visited.add(d.id);
      const isHere = d.childConversationId === activeConvId;
      const isFocused = focusDelegationId && d.id === focusDelegationId;
      const st = delegationStatusMeta(d.status);
      const live = d.status === 'running' || d.status === 'waiting_approval';
      const stats = d.stats || {};
      const dur = formatDurationCompact(d.createdAt, d.finishedAt);
      const tok = formatCompactTokens(stats.outputTokens);
      const modelTxt = d.modelLabel && d.modelLabel !== d.agentId
        ? `${harnessShortLabel(d.agentId)} · ${d.modelLabel}`
        : harnessShortLabel(d.agentId);
      const indentPx = Math.min(depth * 14, 70);
      const metaBits = [
        d.role || '',
        d.accessMode && d.accessMode !== 'full' ? d.accessMode : '',
        dur,
        stats.toolCount ? `${stats.toolCount} ${stats.toolCount === 1 ? 'tool' : 'tools'}` : '',
        stats.filesTouchedCount ? `${stats.filesTouchedCount} ${stats.filesTouchedCount === 1 ? 'file' : 'files'}` : '',
        tok,
      ].filter(Boolean);

      const peekOpen = openPeeks && openPeeks.has(d.id);
      const stepsHtml = Array.isArray(stats.recentSteps) && stats.recentSteps.length
        ? `<div class="dg-graph-steps">${stats.recentSteps.map(step => `<div class="dg-graph-step">${step.isError ? '✗' : step.done ? '✓' : '●'} ${esc(step.name)}${step.summary ? ' · ' + esc(step.summary) : ''}</div>`).join('')}</div>`
        : '';
      const filesHtml = Array.isArray(stats.filesTouched) && stats.filesTouched.length
        ? `<div class="dg-graph-files">Files: ${stats.filesTouched.slice(0, 8).map(f => `<code>${esc(f.split('/').pop() || f)}</code>`).join(' ')}</div>`
        : '';
      const pendingHtml = stats.pendingApprovalCount
        ? `<div class="dg-graph-approval-alert">⚠ Waiting for your OK: ${esc((stats.pendingApprovals || []).map(a => a.subject).join('; '))} <button type="button" class="dg-graph-act-btn is-warn" data-graph-open-conv="${esc(d.childConversationId)}">Approve ↗</button></div>`
        : '';

      const controlsHtml = canAct ? `
        <span class="dg-graph-controls">
          ${live ? `<button type="button" class="dg-graph-act-btn is-danger" data-graph-control="cancel" data-deleg-id="${esc(d.id)}" title="Stop this subagent and its descendants">Stop</button>` : ''}
          ${!d.cancelRequested ? `<button type="button" class="dg-graph-act-btn" data-graph-control="${d.paused ? 'resume' : 'pause'}" data-deleg-id="${esc(d.id)}" title="${d.paused ? 'Allow new descendants' : 'Block new descendants'}">${d.paused ? 'Resume' : 'Pause'}</button>` : ''}
          ${!live && d.status !== 'cancelled' && d.review !== 'accepted' ? `<button type="button" class="dg-graph-act-btn" data-graph-review="accepted" data-deleg-id="${esc(d.id)}" title="Mark parent review accepted">Accept</button>` : ''}
          ${!live && d.status !== 'cancelled' && d.review !== 'rejected' ? `<button type="button" class="dg-graph-act-btn" data-graph-review="rejected" data-deleg-id="${esc(d.id)}" title="Mark parent review rejected">Reject</button>` : ''}
        </span>
      ` : '';

      rows.push(`
        <div class="dg-graph-node${isHere ? ' is-here' : ''}${isFocused ? ' is-focused' : ''}" data-tone="${esc(st.tone)}" data-deleg-id="${esc(d.id)}" style="margin-left:${indentPx}px">
          <div class="dg-graph-node-hdr">
            <button type="button" class="dg-graph-open-main" data-graph-open-conv="${esc(d.childConversationId)}" title="Open full child conversation to inspect every message, tool call, thinking block, and diff">
              <span class="dg-graph-branch-glyph" aria-hidden="true">${i === kids.length - 1 ? '└' : '├'}</span>
              <span class="dg-graph-st" data-tone="${esc(st.tone)}">${st.glyph}</span>
              <span class="dg-graph-title">${esc(d.title)}</span>
            </button>
            <span class="dg-graph-badges">
              ${isHere ? '<span class="dg-graph-here">here</span>' : '<button type="button" class="dg-graph-open-btn" data-graph-open-conv="' + esc(d.childConversationId) + '">Open ↗</button>'}
            </span>
          </div>
          <div class="dg-graph-meta-row">
            <span class="agent-pill dg-graph-harness">${esc(modelTxt)}</span>
            <span class="dg-graph-status-word" data-tone="${esc(st.tone)}">${esc(st.word)}</span>
            ${d.review && d.review !== 'unreviewed' ? `<span class="dg-graph-review" data-review="${esc(d.review)}">${esc(d.review)}</span>` : ''}
            ${d.paused ? '<span class="dg-graph-tag">paused</span>' : ''}
            ${metaBits.length ? `<span class="dg-graph-meta-bits">${esc(metaBits.join(' · '))}</span>` : ''}
          </div>
          ${pendingHtml}
          ${d.errorText ? `<div class="dg-graph-err">${esc(d.errorText)}</div>` : (stats.latestSnippet ? `<div class="dg-graph-snip">${esc(stats.latestSnippet)}</div>` : '')}
          <div class="dg-graph-foot">
            <details class="dg-graph-peek" data-peek-id="${esc(d.id)}" ${peekOpen ? 'open' : ''}>
              <summary>Inspect brief &amp; steps</summary>
              <div class="dg-graph-peek-body">
                ${d.prompt ? `<div class="dg-graph-prompt-lbl">Prompt</div><pre class="dg-graph-prompt">${esc(d.prompt.slice(0, 1200))}${d.prompt.length > 1200 ? '…' : ''}</pre>` : ''}
                ${stepsHtml}
                ${filesHtml}
                ${d.resultSummary ? `<div class="dg-graph-prompt-lbl">Result</div><pre class="dg-graph-prompt">${esc(d.resultSummary.slice(0, 1600))}${d.resultSummary.length > 1600 ? '…' : ''}</pre>` : ''}
                ${d.reviewNote ? `<div class="dg-graph-review-note">Review note: ${esc(d.reviewNote)}</div>` : ''}
              </div>
            </details>
            ${controlsHtml}
          </div>
        </div>
      `);
      walk(d.childConversationId, depth + 1);
    }
  }

  if (root) walk(root.id, 1);
  // Catch any detached entries whose parent wasn't reachable from root
  for (const d of list) {
    if (!visited.has(d.id)) {
      walk(d.parentConversationId, Math.max(1, d.depth || 1));
    }
  }

  return `
    <div class="dg-graph-summary">
      <div class="dg-graph-summary-line">${esc(summaryBits.join(' · '))}</div>
      ${harnessPills ? `<div class="dg-graph-harnesses">${harnessPills}</div>` : ''}
    </div>
    <div class="dg-graph-hint">Click any agent to open its full transcript, thinking, tool calls, diffs, and approvals while keeping this graph open beside it.</div>
    <div class="dg-graph-list">${rows.join('')}</div>
  `;
}

function renderBranchesHtml(store, { onForkNode = null } = {}) {
  if (!store.conversation || !store.nodes.size) {
    return `<p style="color:var(--text-muted);font-size:13px">No messages in this conversation yet.</p>`;
  }

  const activeIds = new Set(store.getActivePath().map(n => n.id));
  const headId = store.conversation.headNodeId;
  const roots = store.getChildren(null);

  const delegsByNode = new Map();
  const graph = store.delegationGraph;
  if (graph && Array.isArray(graph.delegations)) {
    for (const d of graph.delegations) {
      if (d.parentConversationId !== store.activeConvId) continue;
      const key = d.parentNodeId || '__unanchored__';
      if (!delegsByNode.has(key)) delegsByNode.set(key, []);
      delegsByNode.get(key).push(d);
    }
  }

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
        <div class="tree-node-hdr">
          <span>${node.kind === 'merge' ? '⊕ ' : node.kind === 'user' ? '▸ ' : '◆ '}${esc(who)}</span>
          <span class="tree-node-acts">
            ${node.id === headId ? '<span class="agent-pill">Active</span>' : ''}
            ${onForkNode ? `<button type="button" class="turn-action-btn tree-fork-btn" data-tree-fork="${esc(node.id)}" title="Duplicate conversation through this turn into a separate conversation">fork</button>` : ''}
          </span>
        </div>
        <div style="color:var(--text-muted);margin-top:2px">${esc(preview)}</div>
      </div>
    `);
    const nodeDelegs = delegsByNode.get(node.id) || [];
    for (const d of nodeDelegs) {
      const st = delegationStatusMeta(d.status);
      lines.push(`
        <button type="button" class="tree-deleg-chip" style="margin-left:${Math.min((depth + 1) * 16, 96)}px" data-graph-open-conv="${esc(d.childConversationId)}" title="Open delegated child conversation">
          <span class="dg-graph-st" data-tone="${esc(st.tone)}">${st.glyph}</span>
          <span>↳ ${esc(d.title)}</span>
          <span class="agent-pill">${esc(harnessShortLabel(d.agentId))}</span>
        </button>
      `);
    }
    for (const child of store.getChildren(node.id)) walk(child, depth + 1);
  }

  for (const r of roots) walk(r, 0);
  return `
    <div style="font-size:12.5px;color:var(--text-muted);margin-bottom:8px">Click a turn to switch branch, or <strong>fork</strong> to duplicate into a separate conversation.</div>
    <div>${lines.join('')}</div>
  `;
}

export function renderTreePanel(hostEl, store, {
  onToast,
  onForkNode = null,
  onOpenConversation = null,
  mode = null,
  focusDelegationId = null,
} = {}) {
  const graph = store.delegationGraph;
  const hasGraph = Boolean(graph && Array.isArray(graph.delegations) && graph.delegations.length > 0);

  if (!hostEl._openPeeks) hostEl._openPeeks = new Set();
  if (mode === 'graph' || mode === 'branches') {
    hostEl._treeMode = mode;
  } else if (!hostEl._treeMode || (hostEl._treeMode === 'graph' && !hasGraph)) {
    hostEl._treeMode = hasGraph ? 'graph' : 'branches';
  }
  const activeMode = hasGraph ? hostEl._treeMode : 'branches';

  const switcherHtml = hasGraph ? `
    <div class="dg-tree-subtabs" role="tablist">
      <button type="button" class="dg-subtab${activeMode === 'graph' ? ' active' : ''}" data-tree-subtab="graph" role="tab" aria-selected="${activeMode === 'graph'}">⑂ Delegation graph (${graph.delegations.length})</button>
      <button type="button" class="dg-subtab${activeMode === 'branches' ? ' active' : ''}" data-tree-subtab="branches" role="tab" aria-selected="${activeMode === 'branches'}">Branches (${store.nodes.size})</button>
    </div>
  ` : '';

  const bodyHtml = activeMode === 'graph'
    ? renderDelegationGraphHtml(graph, store.activeConvId, {
        canAct: store.canAct !== false,
        focusDelegationId,
        openPeeks: hostEl._openPeeks,
      })
    : renderBranchesHtml(store, { onForkNode });

  hostEl.innerHTML = switcherHtml + bodyHtml;

  // Track peek toggle state across live re-renders so expanding doesn't snap shut.
  hostEl.ontoggle = e => {
    const det = e.target && e.target.closest ? e.target.closest('details[data-peek-id]') : null;
    if (!det) return;
    const id = det.dataset.peekId;
    if (det.open) hostEl._openPeeks.add(id);
    else hostEl._openPeeks.delete(id);
  };

  hostEl.onclick = async e => {
    const subBtn = e.target.closest('[data-tree-subtab]');
    if (subBtn) {
      hostEl._treeMode = subBtn.dataset.treeSubtab;
      renderTreePanel(hostEl, store, { onToast, onForkNode, onOpenConversation, mode: hostEl._treeMode });
      return;
    }

    const ctrlBtn = e.target.closest('[data-graph-control]');
    if (ctrlBtn) {
      e.stopPropagation();
      const id = ctrlBtn.dataset.delegId;
      const action = ctrlBtn.dataset.graphControl;
      if (!id || !action) return;
      ctrlBtn.disabled = true;
      try {
        await api(`/api/v2/delegations/${encodeURIComponent(id)}/control`, {
          method: 'POST',
          body: { action },
        });
        await store.refreshDelegationGraph();
        onToast(action === 'cancel' ? 'Delegation subtree stopped.' : action === 'pause' ? 'New descendants paused.' : 'Descendants resumed.');
      } catch (err) {
        onToast((err && err.message) || 'Could not update delegation.');
      } finally {
        if (ctrlBtn.isConnected) ctrlBtn.disabled = false;
      }
      return;
    }

    const revBtn = e.target.closest('[data-graph-review]');
    if (revBtn) {
      e.stopPropagation();
      const id = revBtn.dataset.delegId;
      const review = revBtn.dataset.graphReview;
      if (!id || !review) return;
      revBtn.disabled = true;
      try {
        await api(`/api/v2/delegations/${encodeURIComponent(id)}/review`, {
          method: 'POST',
          body: { review },
        });
        await store.refreshDelegationGraph();
        onToast(`Marked delegation ${review}.`);
      } catch (err) {
        onToast((err && err.message) || 'Could not record review.');
      } finally {
        if (revBtn.isConnected) revBtn.disabled = false;
      }
      return;
    }

    const openConvBtn = e.target.closest('[data-graph-open-conv]');
    if (openConvBtn) {
      e.stopPropagation();
      const targetId = openConvBtn.dataset.graphOpenConv;
      if (targetId && targetId !== store.activeConvId && typeof onOpenConversation === 'function') {
        onOpenConversation(targetId);
      }
      return;
    }

    const forkBtn = e.target.closest('[data-tree-fork]');
    if (forkBtn && typeof onForkNode === 'function') {
      e.stopPropagation();
      const node = store.nodes.get(forkBtn.dataset.treeFork);
      if (node) onForkNode(node, forkBtn);
      return;
    }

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
