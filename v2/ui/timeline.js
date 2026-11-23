// ONE Single Timeline Renderer for Chattering v2 — with true in-place DOM
// reconciliation so streaming updates NEVER wipe earlier messages, never break
// text selection, never re-render untouched Mermaid diagrams, and preserve
// user-toggled <details> sections!
//
// Features:
//   - User turns + context chips + Edit & branch / Branch here / sibling switcher
//   - Single assistant replies, side-by-side multi-model columns, merge cards, compact checkpoints
//   - Honest handoff receipt banners
//   - Collapsible thinking & expandable tool cards with inline diffs
//   - Clickable Approval & Question cards right inside the active reply
//   - Regenerate answer + "Waiting for first word… · Ask again" stuck-model recovery
//   - Multi-model actions (Continue from here / Include all / Merge answers)
//   - Queued follow-ups strictly BELOW the active run

import { api } from './state.js';
import { esc, renderMarkdown, renderDiffHtml } from './markdown.js';

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;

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

function askAgainThresholdMs() {
  return typeof window !== 'undefined' && Number(window.__chatteringV2AskAgainMs) > 0
    ? Number(window.__chatteringV2AskAgainMs)
    : DEFAULT_ASK_AGAIN_MS;
}

function waitingFirstWordInfo(node) {
  if (!node || node.status !== 'running') return null;
  const hasBlocks = Array.isArray(node.blocks) && node.blocks.some(b =>
    b && ((b.kind === 'text' && b.text) || (b.kind === 'thinking' && b.text) || b.kind === 'tool')
  );
  if (hasBlocks || (node.text && node.text.trim())) return null;
  const startedMs = node.createdAt ? Date.parse(node.createdAt) : NaN;
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
  return {
    elapsedSec: Math.floor(elapsedMs / 1000),
    stuck: elapsedMs >= askAgainThresholdMs(),
  };
}

function renderBlocksHtml(node, openDetailsSet) {
  const blocks = Array.isArray(node.blocks) && node.blocks.length
    ? node.blocks
    : (node.text ? [{ kind: 'text', text: node.text }] : []);

  const waitInfo = waitingFirstWordInfo(node);
  if (!blocks.length && node.status === 'running') {
    const secLabel = waitInfo && waitInfo.elapsedSec >= 3 ? ` (${waitInfo.elapsedSec}s)` : '';
    return `
      <div class="md-body waiting-first-word">
        <span style="color:var(--text-faint)">Waiting for first word…${secLabel}</span>
        ${waitInfo && waitInfo.stuck ? `
          <button type="button" class="turn-action-btn ask-again-btn" data-ask-again="${esc(node.id)}">Ask again</button>
        ` : ''}
      </div>
    `;
  }

  const out = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!b) continue;
    const blockKey = `${node.id}:${b.kind}:${b.callId || idx}`;
    const hasPref = openDetailsSet && openDetailsSet.has(blockKey);
    if (b.kind === 'thinking' && (b.text || '').trim()) {
      const isOpen = hasPref ? openDetailsSet.get(blockKey) : (node.status === 'running');
      out.push(`
        <details class="thinking-box" data-block-key="${esc(blockKey)}" ${isOpen ? 'open' : ''}>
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
      const isOpen = hasPref ? openDetailsSet.get(blockKey) : (!b.done || !!b.isError);
      out.push(`
        <details class="tool-card" data-block-key="${esc(blockKey)}" ${isOpen ? 'open' : ''}>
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

function nodeSignature(node, aprs, extra = '') {
  const blocks = Array.isArray(node.blocks) ? node.blocks : [];
  let bSig = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    bSig += `${b.kind}:${(b.text || '').length}:${(b.output || '').length}:${b.done ? 1 : 0}:${b.isError ? 1 : 0};`;
  }
  const aSig = (aprs || []).map(a => `${a.id}:${a.state}:${a.resolvedAt || ''}`).join(',');
  const wait = waitingFirstWordInfo(node);
  const wSig = wait ? `w:${wait.elapsedSec}:${wait.stuck ? 1 : 0}` : '';
  return `${node.id}|${node.status}|${node.updatedAt || ''}|${(node.text || '').length}|${node.errorText || ''}|${bSig}|${aSig}|${wSig}|${extra}`;
}

function buildRowDescriptors(store, approvalsByNode, openDetailsSet) {
  const path = store.getActivePath();
  const rows = [];

  for (let i = 0; i < path.length; i++) {
    const node = path[i];

    if (node.kind === 'user') {
      const siblings = store.getChildren(node.parentId).filter(n => n.kind === 'user');
      const sibIdx = siblings.findIndex(s => s.id === node.id);
      const sig = nodeSignature(node, null, `sib:${sibIdx}/${siblings.length}`);
      rows.push({
        key: `user:${node.id}`,
        sig,
        nodeId: node.id,
        render: () => {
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

          return `
            <article class="turn-user" data-node-id="${esc(node.id)}" data-node-kind="user">
              ${partsHtml ? `<div class="turn-user-parts">${partsHtml}</div>` : ''}
              <div class="turn-user-text">${esc(node.text)}</div>
              <div class="turn-actions">
                ${switcherHtml}
                <button type="button" class="turn-action-btn" data-edit-node="${esc(node.id)}">Edit &amp; branch</button>
                <button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}">Branch here</button>
              </div>
            </article>
          `;
        },
      });

      const nextOnPath = path[i + 1];
      if (nextOnPath && (nextOnPath.kind === 'assistant' || nextOnPath.kind === 'merge')) {
        const answers = store.getChildren(node.id).filter(n => n.kind === 'assistant' || n.kind === 'merge');
        const isMulti = answers.length > 1;
        const completedAssistants = answers.filter(a => a.kind === 'assistant' && a.text && a.text.trim());
        const groupSig = `${isMulti ? 'M' : 'S'}|sel:${nextOnPath.id}|` + answers.map(a =>
          nodeSignature(a, approvalsByNode.get(a.id) || [], a.id === nextOnPath.id ? 'sel' : '')
        ).join('||');

        rows.push({
          key: `answers:${node.id}`,
          sig: groupSig,
          isAssistantGroup: true,
          render: () => {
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
                  ${renderBlocksHtml(ans, openDetailsSet)}
                  ${aprs.map(renderApprovalHtml).join('')}
                  ${ans.errorText ? `<div class="error-banner">${esc(ans.errorText)}</div>` : ''}
                  <div class="turn-actions">
                    ${isMulti ? `
                      <button type="button" class="turn-action-btn" data-select-head="${esc(ans.id)}">
                        ${isSelected ? '✓ Continuing from here' : 'Continue from here'}
                      </button>
                    ` : `
                      <button type="button" class="turn-action-btn" data-branch-node="${esc(ans.id)}">Branch from here</button>
                    `}
                    ${ans.kind === 'assistant' && ans.status !== 'running' ? `
                      <button type="button" class="turn-action-btn" data-regen-user="${esc(node.id)}" title="Ask again for another reply side by side">Regenerate</button>
                    ` : ''}
                  </div>
                </article>
              `;
            }).join('');

            const multiBar = isMulti && completedAssistants.length >= 2 ? `
              <div class="multi-bar">
                <button type="button" class="ghost-btn" data-include-all="${esc(node.id)}">Include all ${completedAssistants.length} answers in next message</button>
                <button type="button" class="ghost-btn" data-merge-user="${esc(node.id)}">Merge answers into one</button>
              </div>
            ` : '';

            return `
              <div class="turn-answers-wrap">
                <div class="turn-answers-grid ${isMulti ? '' : 'single'}">${cardsHtml}</div>
                ${multiBar}
              </div>
            `;
          },
        });
        i++; // consumed nextOnPath
      }
    } else if (node.kind === 'compact') {
      const sig = nodeSignature(node, null, 'compact');
      rows.push({
        key: `compact:${node.id}`,
        sig,
        isAssistantGroup: true,
        render: () => {
          const stText = statusLabel(node.status);
          return `
            <article class="answer-card compact-card" data-node-id="${esc(node.id)}" data-node-kind="compact" data-status="${esc(node.status)}">
              <div class="answer-hdr">
                <div class="answer-who">
                  <span>◈ Compacted summary</span>
                  ${node.modelLabel ? `<span class="agent-pill">${esc(node.modelLabel)}</span>` : ''}
                </div>
                ${stText ? `<span class="status-pill ${esc(node.status)}">${esc(stText)}</span>` : ''}
              </div>
              ${renderBlocksHtml(node, openDetailsSet)}
              ${node.errorText ? `<div class="error-banner">${esc(node.errorText)}</div>` : ''}
            </article>
          `;
        },
      });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const aprs = approvalsByNode.get(node.id) || [];
      const sig = nodeSignature(node, aprs, 'solo');
      rows.push({
        key: `solo:${node.id}`,
        sig,
        isAssistantGroup: true,
        render: () => `
          <article class="answer-card" data-node-id="${esc(node.id)}" data-node-kind="${esc(node.kind)}">
            <div class="answer-hdr">
              <div class="answer-who"><span>${esc(node.modelLabel || node.agentId || 'AI')}</span></div>
            </div>
            ${renderBlocksHtml(node, openDetailsSet)}
            ${aprs.map(renderApprovalHtml).join('')}
          </article>
        `,
      });
    }
  }
  return rows;
}

export function renderTimeline({
  store,
  listEl,
  queueEl,
  welcomeEl,
  onEditTurn,
  onBranchFrom,
  onIncludeAll,
  onNodeRendered = null,
  onToast,
}) {
  const path = store.getActivePath();
  welcomeEl.hidden = path.length > 0 || store.queue.length > 0;

  if (!listEl._openDetails) listEl._openDetails = new Map();
  const openDetailsSet = listEl._openDetails;

  // Reset detail preferences when switching to a different conversation.
  if (listEl._convId !== store.activeConvId) {
    listEl._convId = store.activeConvId;
    openDetailsSet.clear();
  }

  const approvalsByNode = new Map();
  for (const a of store.approvals.values()) {
    const arr = approvalsByNode.get(a.nodeId) || [];
    arr.push(a);
    approvalsByNode.set(a.nodeId, arr);
  }

  const rows = buildRowDescriptors(store, approvalsByNode, openDetailsSet);
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';

  // Map existing row containers by stable data-row-key for zero-wipe reconciliation!
  const existingByKey = new Map();
  for (const child of Array.from(listEl.children)) {
    const k = child.dataset && child.dataset.rowKey;
    if (k) existingByKey.set(k, child);
  }

  const wantedKeys = new Set(rows.map(r => r.key));
  for (const [k, el] of existingByKey) {
    if (!wantedKeys.has(k)) {
      el.remove();
      existingByKey.delete(k);
    }
  }

  let cursor = listEl.firstElementChild;
  for (const row of rows) {
    let wrap = existingByKey.get(row.key);
    let mutated = false;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'timeline-row';
      wrap.dataset.rowKey = row.key;
      wrap.dataset.rowSig = row.sig;
      wrap.innerHTML = row.render();
      listEl.insertBefore(wrap, cursor);
      mutated = true;
    } else {
      if (wrap !== cursor) {
        listEl.insertBefore(wrap, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
      if (wrap.dataset.rowSig !== row.sig) {
        // Capture any open/closed <details> states inside this row before patching.
        for (const det of wrap.querySelectorAll('details[data-block-key]')) {
          openDetailsSet.set(det.dataset.blockKey, det.open);
        }
        wrap.dataset.rowSig = row.sig;
        wrap.innerHTML = row.render();
        mutated = true;
      }
    }
    if (mutated && row.isAssistantGroup && typeof onNodeRendered === 'function') {
      try { onNodeRendered(wrap, cwd); } catch {}
    }
  }

  // Render queued messages strictly BELOW the timeline!
  const queueSig = JSON.stringify((store.queue || []).map(q => [q.id, q.state, q.envelope && q.envelope.text]));
  if (store.queue && store.queue.length) {
    queueEl.hidden = false;
    if (queueEl.dataset.queueSig !== queueSig) {
      queueEl.dataset.queueSig = queueSig;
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
    }
  } else {
    queueEl.hidden = true;
    if (queueEl.dataset.queueSig) {
      queueEl.dataset.queueSig = '';
      queueEl.innerHTML = '';
    }
  }

  listEl._handlers = { onEditTurn, onBranchFrom, onIncludeAll, onToast, store };
  queueEl._handlers = { onToast, store };
}

export function bindTimelineEvents(listEl, queueEl) {
  // Remember user-toggled <details> open/closed state across streaming chunks.
  listEl.addEventListener('toggle', e => {
    const det = e.target;
    if (det && det.tagName === 'DETAILS' && det.dataset && det.dataset.blockKey) {
      if (!listEl._openDetails) listEl._openDetails = new Map();
      listEl._openDetails.set(det.dataset.blockKey, det.open);
    }
  }, true);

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

    const askAgainBtn = e.target.closest('[data-ask-again]');
    if (askAgainBtn && store.activeConvId) {
      askAgainBtn.disabled = true;
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/ask-again`, {
          method: 'POST',
          body: { nodeId: askAgainBtn.dataset.askAgain },
        });
        onToast('Asked again on a fresh attempt.');
      } catch (err) {
        onToast(err.message);
        askAgainBtn.disabled = false;
      }
      return;
    }

    const regenBtn = e.target.closest('[data-regen-user]');
    if (regenBtn && store.activeConvId) {
      regenBtn.disabled = true;
      try {
        const target = (store.selectedTargets && store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/regenerate`, {
          method: 'POST',
          body: {
            userNodeId: regenBtn.dataset.regenUser,
            target: target ? { ...target, effort: store.selectedEffort } : null,
            accessMode: store.selectedAccess,
          },
        });
      } catch (err) {
        onToast(err.message);
      } finally {
        regenBtn.disabled = false;
      }
      return;
    }

    const selHead = e.target.closest('[data-select-head], [data-jump-node]');
    if (selHead && store.activeConvId) {
      const targetId = selHead.dataset.selectHead || selHead.dataset.jumpNode;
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
