// v2/ui/remote-nodes-ui.js — Settings → Compute Nodes (design/122).
// Pair GPU/build servers (team scope, admin only) or your own laptop bridge
// (personal scope, exclusively yours — never visible to Hub admins or teammates).
// Also handles `#remote-node-pair=CODE` deep links from `chattering node pair`.
(function () {
  'use strict';

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function ago(iso) {
    if (!iso) return 'never';
    const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (sec < 60) return 'just now';
    if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
    if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
    return `${Math.round(sec / 86400)} d ago`;
  }

  function fmtBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '';
    const gb = n / (1024 * 1024 * 1024);
    if (gb >= 10) return `${Math.round(gb)} GB`;
    return `${gb.toFixed(1)} GB`;
  }

  function fmtHardware(hw) {
    if (!hw || typeof hw !== 'object') return 'Hardware telemetry pending';
    const parts = [];
    if (hw.platform || hw.arch) parts.push(`${hw.platform || ''}${hw.arch ? '/' + hw.arch : ''}`);
    if (hw.cpus) parts.push(`${hw.cpus} CPU`);
    if (hw.memoryBytes) parts.push(`${fmtBytes(hw.memoryBytes)} RAM`);
    if (Array.isArray(hw.gpus) && hw.gpus.length) {
      const gpuText = hw.gpus.map(g => `${g.name}${g.vramMB ? ` (${Math.round(g.vramMB / 1024)} GB)` : ''}`).join(', ');
      parts.push(gpuText);
    }
    return parts.join(' · ') || 'Connected node';
  }

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: body != null ? { 'Content-Type': 'application/json' } : {},
      body: body != null ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { status: res.status, code: data.code });
    return data;
  }

  let state = { nodes: [], canEnrollTeam: false, groups: [] };
  let pairCode = '';
  let pairInfo = null;
  let pairError = '';
  let message = '';
  let editingNodeId = null;
  let rootEl = null;

  function statusBadgeHtml(node) {
    if (node.status === 'online') {
      const rtt = Number.isFinite(node.rttMs) ? ` · ${node.rttMs} ms` : '';
      return `<span class="rn-badge rn-online" title="Connected outbound over WebSocket">● Online${esc(rtt)}</span>`;
    }
    if (node.status === 'paused') {
      const why = node.agentPaused && node.hubPaused
        ? 'Paused locally & on Hub'
        : node.agentPaused
          ? 'Paused locally on device'
          : 'Paused on Hub';
      return `<span class="rn-badge rn-paused" title="${esc(why)}">❚❚ Paused</span>`;
    }
    return `<span class="rn-badge rn-offline" title="Last seen ${esc(ago(node.lastSeenAt))}">○ Offline</span>`;
  }

  function scopeBadgeHtml(node) {
    if (node.scope === 'personal') {
      return '<span class="rn-pill rn-scope-personal" title="Only you can inspect or run work on this device — not even Hub admins">Personal · Only you</span>';
    }
    const audience = node.allowEveryone
      ? 'Everyone on team'
      : (Array.isArray(node.groups) && node.groups.length ? `Groups: ${node.groups.join(', ')}` : 'Admins only');
    return `<span class="rn-pill rn-scope-team" title="${esc(audience)}">Team · ${esc(audience)}</span>`;
  }

  function renderNodeCard(node) {
    const harnesses = Array.isArray(node.harnesses) && node.harnesses.length
      ? node.harnesses.filter(h => h.available).map(h => h.agentId).join(', ') || 'none detected'
      : 'not reported yet';
    const tagsHtml = Array.isArray(node.tags) && node.tags.length
      ? `<div class="rn-tags">${node.tags.map(t => `<span class="rn-tag">${esc(t)}</span>`).join('')}</div>`
      : '';
    const laptopGuardHtml = node.mode === 'laptop'
      ? `<div class="rn-guard">
          <span><b>Client-enforced cap:</b> <code>${esc(node.maxAccessMeta || 'ask')}</code></span>
          <span><b>Allowed folders:</b> ${node.allowedDirsMeta && node.allowedDirsMeta.length ? node.allowedDirsMeta.map(d => `<code>${esc(d)}</code>`).join(', ') : '<em>none (fail-closed)</em>'}</span>
        </div>`
      : '';

    const isEditing = editingNodeId === node.id;
    const editFormHtml = isEditing && node.canManage ? `
      <div class="rn-edit-form" data-rn-edit-form="${esc(node.id)}">
        <label>Name <input type="text" data-rn-field="name" value="${esc(node.name)}" /></label>
        <label>Tags <input type="text" data-rn-field="tags" value="${esc((node.tags || []).join(', '))}" placeholder="gpu, nvidia-3090, docker" /></label>
        ${node.scope === 'team' ? `
          <label class="rn-check-row"><input type="checkbox" data-rn-field="allowEveryone"${node.allowEveryone ? ' checked' : ''} /> Allow everyone on team (non-guests)</label>
          <label>Allowed groups <input type="text" data-rn-field="groups" value="${esc((node.groups || []).join(', '))}" placeholder="ml-eng, infra" /></label>
        ` : ''}
        <div class="rn-actions">
          <button type="button" class="primary" data-rn-save="${esc(node.id)}">Save</button>
          <button type="button" class="ghost" data-rn-cancel-edit>Cancel</button>
        </div>
      </div>` : '';

    const actionsHtml = node.canManage ? `
      <div class="rn-actions">
        <button type="button" class="ghost" data-rn-toggle-pause="${esc(node.id)}" data-paused="${node.hubPaused ? '1' : '0'}">${node.hubPaused ? 'Resume' : 'Pause'}</button>
        <button type="button" class="ghost" data-rn-edit="${esc(node.id)}">Edit</button>
        <button type="button" class="ghost rn-danger" data-rn-revoke="${esc(node.id)}">Revoke</button>
      </div>` : '';

    return `<article class="rn-card" data-rn-id="${esc(node.id)}">
      <div class="rn-card-top">
        <div class="rn-card-title">
          <strong>${esc(node.name)}</strong>
          <span class="rn-mode">${esc(node.mode === 'laptop' ? 'Laptop bridge' : 'Compute server')}</span>
          ${statusBadgeHtml(node)}
          ${scopeBadgeHtml(node)}
        </div>
        ${actionsHtml}
      </div>
      <div class="rn-meta">${esc(fmtHardware(node.hardware))}</div>
      <div class="rn-submeta">
        <span>Harnesses: ${esc(harnesses)}</span>
        <span>·</span>
        <span>ID: <code>${esc(node.id)}</code></span>
        <span>·</span>
        <span>Last seen: ${esc(node.online ? 'now' : ago(node.lastSeenAt))}</span>
        ${node.activeRunsCount ? `<span>· <b>${node.activeRunsCount} running</b></span>` : ''}
      </div>
      ${tagsHtml}
      ${laptopGuardHtml}
      ${editFormHtml}
    </article>`;
  }

  function renderApproveBox() {
    if (!pairInfo) return '';
    const defaultScope = pairInfo.requestedScope === 'team' && pairInfo.canApproveTeam ? 'team' : 'personal';
    const dirsText = pairInfo.allowedDirsMeta && pairInfo.allowedDirsMeta.length
      ? pairInfo.allowedDirsMeta.map(d => `<code>${esc(d)}</code>`).join(', ')
      : '<em>none configured (fail-closed)</em>';
    return `<div class="rn-approve-box">
      <div class="rn-approve-head">
        <strong>Approve pairing code <code>${esc(pairInfo.code)}</code></strong>
        <span class="rn-mode">${esc(pairInfo.mode === 'laptop' ? 'Laptop companion' : 'Compute server')}</span>
      </div>
      <div class="rn-meta">${esc(fmtHardware(pairInfo.hardware))}</div>
      ${pairInfo.mode === 'laptop' ? `<div class="rn-guard"><span><b>Client cap:</b> <code>${esc(pairInfo.maxAccessMeta || 'ask')}</code></span><span><b>Allowed folders:</b> ${dirsText}</span></div>` : ''}
      <div class="rn-approve-fields">
        <label>Node name <input type="text" id="rnApproveName" value="${esc(pairInfo.name || '')}" /></label>
        <label>Ownership scope
          <select id="rnApproveScope">
            <option value="personal"${defaultScope === 'personal' ? ' selected' : ''}>Personal — exclusively yours (invisible to admins &amp; teammates)</option>
            ${pairInfo.canApproveTeam ? `<option value="team"${defaultScope === 'team' ? ' selected' : ''}>Team — shared compute node (admin-managed)</option>` : ''}
          </select>
        </label>
        <div id="rnTeamOptions"${defaultScope === 'team' ? '' : ' hidden'}>
          <label class="rn-check-row"><input type="checkbox" id="rnApproveEveryone" checked /> Allow everyone on team (non-guests)</label>
          <label>Or restrict to groups (comma-separated) <input type="text" id="rnApproveGroups" placeholder="ml-eng, research" /></label>
        </div>
        <label>Tags <input type="text" id="rnApproveTags" value="${esc((pairInfo.tags || []).join(', '))}" placeholder="gpu, nvidia-3090, docker" /></label>
      </div>
      <div class="rn-actions">
        <button type="button" class="primary" id="rnApproveConfirm">Approve &amp; Enroll</button>
        <button type="button" class="ghost rn-danger" id="rnApproveDeny">Deny</button>
      </div>
    </div>`;
  }

  function settingsHtml() {
    const hubOrigin = typeof location !== 'undefined' ? location.origin : 'https://chattering.rockfrog.ai';
    const personal = (state.nodes || []).filter(n => n.scope === 'personal');
    const team = (state.nodes || []).filter(n => n.scope === 'team');
    const downloadBase = (typeof settingsState !== 'undefined' && settingsState && settingsState.companionDownloadBase)
      || 'https://github.com/MaximeRivest/chattering/releases/download/companion-latest';
    const serverCliHtml = `<div class="rn-cli-grid">
      <div class="rn-cli-card">
        <div class="rn-cli-title">Shared GPU / build server (CLI)</div>
        <code>chattering node pair ${esc(hubOrigin)} --mode server</code>
      </div>
      <div class="rn-cli-card">
        <div class="rn-cli-title">Personal laptop bridge (CLI)</div>
        <code>chattering node pair ${esc(hubOrigin)} --mode laptop --allow-dir ~/Projects --max-access ask</code>
      </div>
    </div>`;

    const companionDownloadHtml = (typeof window !== 'undefined' && window.CompanionDownloadUI && typeof window.CompanionDownloadUI.renderDownloadHtml === 'function')
      ? window.CompanionDownloadUI.renderDownloadHtml({
          hubUrl: hubOrigin,
          downloadBase,
          btnClass: 'rn-dl-btn',
          primaryBtnClass: 'rn-dl-btn primary',
          secondaryBtnClass: 'rn-dl-btn',
          smBtnClass: 'rn-dl-btn sm',
          detailsClass: 'rn-cli-details',
          codeBoxClass: 'rn-code-copy-box',
          summaryLabel: 'For developers: run via CLI & GPU servers',
          extraCliHtml: serverCliHtml,
        })
      : `<div class="cdl-wrap" data-companion-download-ui="1">
          <div class="cdl-actions">
            <a class="rn-dl-btn primary" data-companion-download="primary" href="${esc(downloadBase)}/Chattering-Companion-mac-arm64.dmg" target="_blank" rel="noopener noreferrer">Download Chattering Companion for Mac</a>
            <a class="rn-dl-btn" data-companion-open-link="1" href="${esc('chattering-companion://connect?hub=' + encodeURIComponent(hubOrigin))}">Already installed? Open Companion</a>
          </div>
          <div class="cdl-others">
            <span class="cdl-others-label">Other platforms:</span>
            <a class="cdl-os-link" data-companion-download="macX64" href="${esc(downloadBase)}/Chattering-Companion-mac-x64.dmg" target="_blank" rel="noopener noreferrer">Mac (Intel)</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="winX64" href="${esc(downloadBase)}/Chattering-Companion-win-x64.exe" target="_blank" rel="noopener noreferrer">Windows</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="linuxX64" href="${esc(downloadBase)}/Chattering-Companion-linux-x64.tar.gz" target="_blank" rel="noopener noreferrer">Linux</a>
            <span class="cdl-sep" aria-hidden="true">·</span>
            <a class="cdl-os-link" data-companion-download="linuxArm64" href="${esc(downloadBase)}/Chattering-Companion-linux-arm64.tar.gz" target="_blank" rel="noopener noreferrer">Linux (ARM64)</a>
          </div>
          <details class="rn-cli-details" data-companion-cli-details="1">
            <summary>For developers: run via CLI &amp; GPU servers</summary>
            <div class="cdl-cli-body">
              <div class="rn-code-copy-box">
                <code>chattering companion --hub ${esc(hubOrigin)}</code>
                <button type="button" class="rn-dl-btn sm" data-companion-copy="${esc('chattering companion --hub ' + hubOrigin)}">Copy</button>
              </div>
              ${serverCliHtml}
            </div>
          </details>
        </div>`;

    return `<div class="rn-pane">
      <h2>compute nodes</h2>
      <p class="lead">Connect your own laptop or remote GPU servers to Chattering over an authenticated outbound WebSocket — <b>zero SSH, zero open inbound ports</b>. Personal laptop bridges are strictly private to you; not even Hub admins can inspect or run on them.</p>

      ${message ? `<div class="rn-notice">${esc(message)}</div>` : ''}

      <div class="set-group rn-pair-section">
        <h3>connect your laptop with Chattering Companion</h3>
        <p class="hint">Download and double-click the Chattering Companion app — it opens a calm local setup screen pre-filled with this Hub and gives you an 8-character pairing code to approve below.</p>
        ${companionDownloadHtml}
        <div class="rn-code-row">
          <input type="text" id="rnCodeInput" value="${esc(pairCode)}" placeholder="XXXX-XXXX" autocomplete="off" spellcheck="false" />
          <button type="button" class="primary" id="rnCodeLookup">Inspect code</button>
        </div>
        ${pairError ? `<div class="rn-error">${esc(pairError)}</div>` : ''}
        ${renderApproveBox()}
      </div>

      <div class="set-group">
        <h3>your personal laptop bridges (${personal.length})</h3>
        ${personal.length
          ? `<div class="rn-list">${personal.map(renderNodeCard).join('')}</div>`
          : '<p class="hint">No personal laptop paired yet. Pair your laptop to run opt-in local checks on explicitly allowlisted folders.</p>'}
      </div>

      <div class="set-group">
        <h3>team compute &amp; GPU nodes (${team.length})</h3>
        ${team.length
          ? `<div class="rn-list">${team.map(renderNodeCard).join('')}</div>`
          : `<p class="hint">${state.canEnrollTeam ? 'No shared team compute nodes enrolled yet.' : 'No shared team compute nodes are currently assigned to your groups.'}</p>`}
      </div>
    </div>`;
  }

  async function refresh() {
    try {
      state = await api('GET', '/api/v2/remote-nodes');
    } catch (err) {
      message = err.message || 'Could not load compute nodes.';
    }
    if (pairCode && !pairInfo) {
      await lookupCode(pairCode, { silent: true });
    }
    paint();
  }

  async function lookupCode(raw, { silent = false } = {}) {
    pairCode = String(raw || '').trim().toUpperCase();
    pairError = '';
    pairInfo = null;
    if (!pairCode) { paint(); return; }
    try {
      const res = await api('GET', '/api/v2/remote-nodes/pair-code?code=' + encodeURIComponent(pairCode));
      pairInfo = res.pending || null;
    } catch (err) {
      if (!silent) pairError = err.message || 'Code not found or expired.';
    }
    paint();
  }

  function paint() {
    if (!rootEl) return;
    const host = rootEl.querySelector('.rn-pane');
    if (!host) return;
    const wrapper = host.parentElement;
    if (!wrapper) return;
    const next = document.createElement('div');
    next.innerHTML = settingsHtml();
    wrapper.replaceChild(next.firstElementChild, host);
    bindEvents();
  }

  function bindEvents() {
    if (!rootEl) return;
    const pane = rootEl.querySelector('.rn-pane');
    if (!pane) return;

    const codeInput = pane.querySelector('#rnCodeInput');
    const lookupBtn = pane.querySelector('#rnCodeLookup');
    if (lookupBtn && codeInput) {
      lookupBtn.onclick = () => lookupCode(codeInput.value);
      codeInput.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); lookupCode(codeInput.value); } };
    }

    pane.querySelectorAll('[data-companion-copy]').forEach(btn => {
      btn.onclick = () => {
        const val = btn.dataset.companionCopy || '';
        if (navigator.clipboard && navigator.clipboard.writeText && val) {
          navigator.clipboard.writeText(val).then(() => {
            const orig = btn.textContent;
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = orig; }, 1400);
          }).catch(() => {});
        }
      };
    });

    const scopeSel = pane.querySelector('#rnApproveScope');
    const teamOpts = pane.querySelector('#rnTeamOptions');
    if (scopeSel && teamOpts) {
      scopeSel.onchange = () => { teamOpts.hidden = scopeSel.value !== 'team'; };
    }

    const approveBtn = pane.querySelector('#rnApproveConfirm');
    if (approveBtn && pairInfo) {
      approveBtn.onclick = async () => {
        const nameVal = (pane.querySelector('#rnApproveName')?.value || '').trim();
        const scopeVal = pane.querySelector('#rnApproveScope')?.value || 'personal';
        const everyoneVal = Boolean(pane.querySelector('#rnApproveEveryone')?.checked);
        const groupsRaw = (pane.querySelector('#rnApproveGroups')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
        const tagsRaw = (pane.querySelector('#rnApproveTags')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
        try {
          const res = await api('POST', '/api/v2/remote-nodes/pair/approve', {
            code: pairInfo.code,
            name: nameVal || undefined,
            scope: scopeVal,
            allowEveryone: scopeVal === 'team' ? (groupsRaw.length ? false : everyoneVal) : false,
            groups: scopeVal === 'team' ? groupsRaw : [],
            tags: tagsRaw,
          });
          message = `Enrolled "${(res.node && res.node.name) || pairInfo.name}". Run \`chattering node run\` on that machine to connect.`;
          pairCode = '';
          pairInfo = null;
          pairError = '';
          await refresh();
        } catch (err) {
          pairError = err.message || 'Could not approve pairing code.';
          paint();
        }
      };
    }

    const denyBtn = pane.querySelector('#rnApproveDeny');
    if (denyBtn && pairInfo) {
      denyBtn.onclick = async () => {
        try {
          await api('POST', '/api/v2/remote-nodes/pair/approve', { code: pairInfo.code, deny: true });
          message = `Denied pairing code ${pairInfo.code}.`;
          pairCode = '';
          pairInfo = null;
          pairError = '';
          paint();
        } catch (err) {
          pairError = err.message || 'Could not deny pairing code.';
          paint();
        }
      };
    }

    pane.querySelectorAll('[data-rn-toggle-pause]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.rnTogglePause;
        const currentlyPaused = btn.dataset.paused === '1';
        try {
          await api('POST', `/api/v2/remote-nodes/${encodeURIComponent(id)}/pause`, { paused: !currentlyPaused });
          message = !currentlyPaused ? 'Node paused (new runs rejected while staying paired).' : 'Node resumed.';
          await refresh();
        } catch (err) {
          message = err.message || 'Could not update pause state.';
          paint();
        }
      };
    });

    pane.querySelectorAll('[data-rn-edit]').forEach(btn => {
      btn.onclick = () => {
        const id = btn.dataset.rnEdit;
        editingNodeId = editingNodeId === id ? null : id;
        paint();
      };
    });

    pane.querySelectorAll('[data-rn-cancel-edit]').forEach(btn => {
      btn.onclick = () => { editingNodeId = null; paint(); };
    });

    pane.querySelectorAll('[data-rn-save]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.rnSave;
        const form = pane.querySelector(`[data-rn-edit-form="${CSS.escape(id)}"]`);
        if (!form) return;
        const nameVal = (form.querySelector('[data-rn-field="name"]')?.value || '').trim();
        const tagsVal = (form.querySelector('[data-rn-field="tags"]')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
        const patch = { name: nameVal, tags: tagsVal };
        const groupsEl = form.querySelector('[data-rn-field="groups"]');
        const evEl = form.querySelector('[data-rn-field="allowEveryone"]');
        if (groupsEl) patch.groups = groupsEl.value.split(',').map(s => s.trim()).filter(Boolean);
        if (evEl) patch.allowEveryone = Boolean(evEl.checked);
        try {
          await api('PATCH', `/api/v2/remote-nodes/${encodeURIComponent(id)}`, patch);
          editingNodeId = null;
          message = 'Node settings saved.';
          await refresh();
        } catch (err) {
          message = err.message || 'Could not save node.';
          paint();
        }
      };
    });

    pane.querySelectorAll('[data-rn-revoke]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.rnRevoke;
        const node = (state.nodes || []).find(n => n.id === id);
        const label = node ? node.name : id;
        if (typeof confirm === 'function' && !confirm(`Revoke "${label}"? This immediately closes its live connection and invalidates its token.`)) {
          return;
        }
        try {
          await api('DELETE', `/api/v2/remote-nodes/${encodeURIComponent(id)}`);
          message = `Revoked "${label}".`;
          await refresh();
        } catch (err) {
          message = err.message || 'Could not revoke node.';
          paint();
        }
      };
    });
  }

  function bindSettings(root) {
    rootEl = root;
    bindEvents();
    refresh();
  }

  function pendingCode(code) {
    pairCode = String(code || '').trim().toUpperCase();
    pairInfo = null;
    pairError = '';
  }

  function onServerEvent() {
    if (rootEl && rootEl.isConnected && rootEl.querySelector('.rn-pane')) {
      refresh();
    }
    try {
      window.dispatchEvent(new CustomEvent('chattering:remote-nodes-changed'));
    } catch {}
  }

  window.RemoteNodesUI = {
    settingsHtml,
    bindSettings,
    pendingCode,
    refresh,
    onServerEvent,
  };
})();
