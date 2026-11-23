// ONE Single Timeline Renderer for Chattering v2.
//
// Renders the exact root-to-head path from MasterNotebook with:
//   - User turns + context chips + Edit & branch / Branch from here / sibling switcher
//   - Single assistant replies OR side-by-side multi-model columns
//   - Honest handoff receipt banners
//   - Collapsible thinking & expandable tool cards with inline diffs
//   - Clickable Approval & Question cards right inside the active reply
//   - Multi-model actions (Continue from here / Include all / Merge answers)
//   - Queued follow-ups strictly BELOW the active run

import { api } from './state.js';
import { esc, renderMarkdown, renderDiffHtml } from './markdown.js';

function statusLabel(status) {
  switch (status) {
    case 'running': return 'Working…';
    case 'waiting_approval': return 'Waiting for your OK';
    case 'completed': return '';
    case 'cancelled': return 'Stopped';
    case 'failed': return 'Failed';
    case 'incomplete': return 'Incomplete';
    default: return status || '';
  }
}

function renderBlocksHtml(node) {
  const blocks = Array.isArray(node.blocks) && node.blocks.length
    ? node.blocks
    : (node.text ? [{ kind: 'text', text: node.text }] : []);

  if (!blocks.length && node.status === 'running') {
    return `<div class="md-body"><p style="color:var(--text-faint)">Starting…</p></div>`;
  }

  const out = [];
  for (const b of blocks) {
    if (!b) continue;
    if (b.kind === 'thinking' && (b.text || '').trim()) {
      out.push(`
        <details class="thinking-box" ${node.status === 'running' ? 'open' : ''}>
          <summary>Thinking (${b.text.length} chars)</summary>
          <div class="thinking-body">${esc(b.text)}</div>
        </details>
      `);
    } else if (b.kind === 'tool') {
      const stateCls = b.isError ? 'tool-state err' : 'tool-state';
      const stateText = b.done ? (b.isError ? 'error' : 'done') : 'running…';
      const outHtml = b.diff
        ? `<div class="tool-output">${renderDiffHtml(b.diff)}</div>`
        : b.output
          ? `<pre class="tool-output">${esc(b.output)}</pre>`
          : '';
      out.push(`
        <details class="tool-card" ${!b.done || b.isError ? 'open' : ''}>
          <summary>
            <span class="tool-name">${esc(b.name || 'tool')}</span>
            <span class="tool-summary">${esc(b.summary || '')}</span>
            <span class="${stateCls}">${stateText}</span>
          </summary>
          ${outHtml}
        </details>
      `);
    } else if (b.kind === 'text' && (b.text || '').trim()) {
      out.push(`<div class="md-body">${renderMarkdown(b.text)}</div>`);
    }
  }
  return out.join('');
}

function renderApprovalHtml(apr) {
  const isPending = apr.state === 'pending';
  const detailText = apr.detail && (apr.detail.command || apr.detail.reason || apr.detail.message || (apr.detail.input ? JSON.stringify(apr.detail.input, null, 2) : ''));
  return `
    <div class="approval-card ${isPending ? '' : 'resolved'}" data-approval-id="${esc(apr.id)}">
      <div class="approval-title">${isPending ? '⏸ ' : '✓ '}${esc(apr.subject)}</div>
      ${detailText ? `<div class="approval-detail">${esc(String(detailText).slice(0, 1200))}</div>` : ''}
      ${isPending ? `
        <div class="approval-actions">
          ${(apr.choices || []).map(c => {
            const cls = c.effect === 'allow' ? 'approval-btn allow' : c.effect === 'deny' ? 'approval-btn deny' : 'approval-btn';
            return `<button type="button" class="${cls}" data-approve-id="${esc(apr.id)}" data-choice-id="${esc(c.id)}">${esc(c.label)}</button>`;
          }).join('')}
        </div>
      ` : `
        <div style="font-size:12.5px;color:var(--text-muted)">
          ${esc(apr.resolution && apr.resolution.label ? `Answered: ${apr.resolution.label}` : `Status: ${apr.state}`)}
        </div>
      `}
    </div>
  `;
}

export function renderTimeline({
  store,
  listEl,
  queueEl,
  welcomeEl,
  onEditTurn,
  onBranchFrom,
  onIncludeAll,
  onToast,
}) {
  const path = store.getActivePath();
  welcomeEl.hidden = path.length > 0 || store.queue.length > 0;

  // Group into visual rows: each user node followed by its assistant/merge sibling(s).
  const html = [];
  const approvalsByNode = new Map();
  for (const a of store.approvals.values()) {
    const arr = approvalsByNode.get(a.nodeId) || [];
    arr.push(a);
    approvalsByNode.set(a.nodeId, arr);
  }

  for (let i = 0; i < path.length; i++) {
    const node = path[i];

    if (node.kind === 'user') {
      const siblings = store.getChildren(node.parentId).filter(n => n.kind === 'user');
      const sibIdx = siblings.findIndex(s => s.id === node.id);
      const partsHtml = (node.parts || []).map(p => {
        if (p.kind === 'image' && p.preview) {
          return `<span class="ctx-chip"><img class="ctx-img-thumb" src="${esc(p.preview)}" alt="" /><span>${esc(p.label || 'Image')}</span></span>`;
        }
        return `<span class="ctx-chip ${p.kind === 'project-memory' ? 'memory' : ''}"><span>${esc(p.label || p.kind)}</span></span>`;
      }).join('');

      const switcherHtml = siblings.length > 1 ? `
        <span class="branch-switcher">
          <button type="button" data-jump-node="${esc(siblings[(sibIdx - 1 + siblings.length) % siblings.length].id)}" title="Previous edit">‹</button>
          <span>${sibIdx + 1} / ${siblings.length}</span>
          <button type="button" data-jump-node="${esc(siblings[(sibIdx + 1) % siblings.length].id)}" title="Next edit">›</button>
        </span>
      ` : '';

      html.push(`
        <article class="turn-user" data-node-id="${esc(node.id)}" data-node-kind="user">
          ${partsHtml ? `<div class="turn-user-parts">${partsHtml}</div>` : ''}
          <div class="turn-user-text">${esc(node.text)}</div>
          <div class="turn-actions">
            ${switcherHtml}
            <button type="button" class="turn-action-btn" data-edit-node="${esc(node.id)}">Edit &amp; branch</button>
            <button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}">Branch here</button>
          </div>
        </article>
      `);

      // Check if this user node has sibling assistant/merge answers (fan-out comparison!)
      const nextOnPath = path[i + 1];
      if (nextOnPath && (nextOnPath.kind === 'assistant' || nextOnPath.kind === 'merge')) {
        const answers = store.getChildren(node.id).filter(n => n.kind === 'assistant' || n.kind === 'merge');
        const isMulti = answers.length > 1;
        const completedAssistants = answers.filter(a => a.kind === 'assistant' && a.text && a.text.trim());

        const cardsHtml = answers.map(ans => {
          const isSelected = ans.id === nextOnPath.id;
          const cardCls = [
            'answer-card',
            isMulti && isSelected ? 'selected-col' : '',
            ans.kind === 'merge' ? 'merge-card' : '',
          ].filter(Boolean).join(' ');
          const aprs = approvalsByNode.get(ans.id) || [];
          const stText = statusLabel(ans.status);
          const receipt = ans.handoffReceipt && ans.handoffReceipt.summary
            ? `<div class="handoff-receipt">${esc(ans.handoffReceipt.summary)}</div>`
            : '';

          return `
            <article class="${cardCls}" data-node-id="${esc(ans.id)}" data-node-kind="${esc(ans.kind)}" data-status="${esc(ans.status)}">
              <div class="answer-hdr">
                <div class="answer-who">
                  <span>${esc(ans.modelLabel || ans.agentId || 'AI')}</span>
                  ${ans.agentId ? `<span class="agent-pill">${esc(ans.agentId)}</span>` : ''}
                  ${ans.effort ? `<span class="agent-pill">${esc(ans.effort)}</span>` : ''}
                </div>
                ${stText ? `<span class="status-pill ${esc(ans.status)}">${esc(stText)}</span>` : ''}
              </div>
              ${receipt}
              ${renderBlocksHtml(ans)}
              ${aprs.map(renderApprovalHtml).join('')}
              ${ans.errorText ? `<div class="error-banner">${esc(ans.errorText)}</div>` : ''}
              ${isMulti ? `
                <div class="turn-actions">
                  <button type="button" class="turn-action-btn" data-select-head="${esc(ans.id)}">
                    ${isSelected ? '✓ Continuing from here' : 'Continue from here'}
                  </button>
                </div>
              ` : `
                <div class="turn-actions">
                  <button type="button" class="turn-action-btn" data-branch-node="${esc(ans.id)}">Branch from here</button>
                </div>
              `}
            </article>
          `;
        }).join('');

        const multiBar = isMulti && completedAssistants.length >= 2 ? `
          <div class="multi-bar">
            <button type="button" class="ghost-btn" data-include-all="${esc(node.id)}">Include all ${completedAssistants.length} answers in next message</button>
            <button type="button" class="ghost-btn" data-merge-user="${esc(node.id)}">Merge answers into one</button>
          </div>
        ` : '';

        html.push(`
          <div class="turn-answers-wrap">
            <div class="turn-answers-grid ${isMulti ? '' : 'single'}">${cardsHtml}</div>
            ${multiBar}
          </div>
        `);
        i++; // consumed nextOnPath
      }
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      // Standalone assistant node (e.g., from an imported session without leading user turn)
      const aprs = approvalsByNode.get(node.id) || [];
      html.push(`
        <article class="answer-card" data-node-id="${esc(node.id)}" data-node-kind="${esc(node.kind)}">
          <div class="answer-hdr">
            <div class="answer-who"><span>${esc(node.modelLabel || node.agentId || 'AI')}</span></div>
          </div>
          ${renderBlocksHtml(node)}
          ${aprs.map(renderApprovalHtml).join('')}
        </article>
      `);
    }
  }

  listEl.innerHTML = html.join('');

  // Render queued messages strictly BELOW the timeline!
  if (store.queue && store.queue.length) {
    queueEl.hidden = false;
    const anyHeld = store.queue.some(q => q.state === 'held');
    queueEl.innerHTML = (anyHeld ? `
      <div class="composer-banner">
        <span>Queued follow-ups paused because the previous reply stopped or failed.</span>
        <button type="button" class="text-btn" data-resume-queue>Resume queue</button>
      </div>
    ` : '') + store.queue.map(q => `
      <div class="queue-card" data-queue-id="${esc(q.id)}">
        <div>
          <div class="queue-label">${q.state === 'held' ? 'Held · paused' : 'Queued · runs next'}</div>
          <div class="queue-text">${esc((q.envelope && q.envelope.text) || '')}</div>
        </div>
        <button type="button" class="ghost-btn" data-cancel-queue="${esc(q.id)}">Cancel</button>
      </div>
    `).join('');
  } else {
    queueEl.hidden = true;
    queueEl.innerHTML = '';
  }

  // Event delegation (bound once on container via helper below)
  listEl._handlers = { onEditTurn, onBranchFrom, onIncludeAll, onToast, store };
  queueEl._handlers = { onToast, store };
}

export function bindTimelineEvents(listEl, queueEl) {
  listEl.addEventListener('click', async e => {
    const h = listEl._handlers;
    if (!h) return;
    const { store, onEditTurn, onBranchFrom, onIncludeAll, onToast } = h;

    const copyBtn = e.target.closest('[data-copy-code]');
    if (copyBtn) {
      const code = copyBtn.parentElement && copyBtn.parentElement.querySelector('code');
      if (code) {
        navigator.clipboard?.writeText(code.textContent || '').catch(() => {});
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      }
      return;
    }

    const approveBtn = e.target.closest('[data-approve-id]');
    if (approveBtn) {
      approveBtn.disabled = true;
      try {
        await api(`/api/v2/approvals/${encodeURIComponent(approveBtn.dataset.approveId)}/respond`, {
          method: 'POST',
          body: { choiceId: approveBtn.dataset.choiceId },
        });
      } catch (err) {
        onToast(err.message);
        approveBtn.disabled = false;
      }
      return;
    }

    const selHead = e.target.closest('[data-select-head], [data-jump-node]');
    if (selHead && store.activeConvId) {
      const targetId = selHead.dataset.selectHead || selHead.dataset.jumpNode;
      // Walk to the deepest leaf on that branch if jumping to a user edit
      let leaf = store.nodes.get(targetId);
      if (selHead.dataset.jumpNode && leaf) {
        let kids = store.getChildren(leaf.id);
        while (kids.length) { leaf = kids[0]; kids = store.getChildren(leaf.id); }
      }
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/head`, {
          method: 'POST',
          body: { nodeId: leaf ? leaf.id : targetId },
        });
      } catch (err) {
        onToast(err.message);
      }
      return;
    }

    const editBtn = e.target.closest('[data-edit-node]');
    if (editBtn) {
      const node = store.nodes.get(editBtn.dataset.editNode);
      if (node) onEditTurn(node);
      return;
    }

    const branchBtn = e.target.closest('[data-branch-node]');
    if (branchBtn) {
      const node = store.nodes.get(branchBtn.dataset.branchNode);
      if (node) onBranchFrom(node);
      return;
    }

    const incBtn = e.target.closest('[data-include-all]');
    if (incBtn) {
      onIncludeAll(incBtn.dataset.includeAll);
      return;
    }

    const mergeBtn = e.target.closest('[data-merge-user]');
    if (mergeBtn && store.activeConvId) {
      mergeBtn.disabled = true;
      try {
        const target = (store.selectedTargets && store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/merge`, {
          method: 'POST',
          body: { userNodeId: mergeBtn.dataset.mergeUser, target, accessMode: 'look' },
        });
      } catch (err) {
        onToast(err.message);
      } finally {
        mergeBtn.disabled = false;
      }
    }
  });

  queueEl.addEventListener('click', async e => {
    const h = queueEl._handlers;
    if (!h || !h.store.activeConvId) return;
    const cancelBtn = e.target.closest('[data-cancel-queue]');
    if (cancelBtn) {
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(h.store.activeConvId)}/queue/${encodeURIComponent(cancelBtn.dataset.cancelQueue)}`, { method: 'DELETE' });
      } catch (err) {
        h.onToast(err.message);
      }
      return;
    }
    if (e.target.closest('[data-resume-queue]')) {
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(h.store.activeConvId)}/queue/resume`, { method: 'POST', body: {} });
      } catch (err) {
        h.onToast(err.message);
      }
    }
  });
}
