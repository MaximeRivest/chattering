/* Standardized Cloud Project Environments UI (design/121).
   Renders the project-level Environment card inside `#pProjectEnv`:
     - Detected recipe (.chattering/env.json / devcontainer.json / flake.nix / Dockerfile)
     - Available runtime driver status (docker / podman / worktree-bwrap)
     - Active & sleeping workspaces with CPU/RAM/idle status + Wake/Sleep/Fork/Logs/Destroy
     - Write-only Project Dev Secrets editor for project owners & admins */
(function () {
  'use strict';

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function relAge(iso) {
    if (!iso) return '—';
    const ms = Date.now() - Date.parse(iso);
    if (!Number.isFinite(ms) || ms < 0) return 'just now';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s ago`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    return `${Math.floor(hr / 24)}d ago`;
  }

  function fmtResources(r) {
    if (!r || typeof r !== 'object') return '2 vCPU · 4 GB RAM';
    const cpu = r.cpuCores || 2;
    const ramGb = r.memoryMb >= 1024
      ? (Math.round((r.memoryMb / 1024) * 10) / 10) + ' GB'
      : (r.memoryMb || 4096) + ' MB';
    const disk = r.diskGb ? ` · ${r.diskGb} GB disk` : '';
    return `${cpu} vCPU · ${ramGb} RAM${disk}`;
  }

  function notify(msg, isError) {
    if (isError && typeof window.errToast === 'function') {
      window.errToast(msg);
    } else if (!isError && typeof window.toast === 'function') {
      window.toast(msg);
    }
  }

  async function apiJson(url, opts) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', ...(opts && opts.headers ? opts.headers : {}) },
      ...(opts || {}),
    });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text || res.statusText }; }
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function driverSummaryText(drivers, recommended) {
    if (!drivers || typeof drivers !== 'object') return 'runtime: unknown';
    const active = recommended && drivers[recommended] && drivers[recommended].available
      ? recommended
      : ['docker', 'podman', 'worktree-bwrap'].find(k => drivers[k] && drivers[k].available) || null;
    if (!active) return 'no runtime available';
    const v = drivers[active] && drivers[active].version ? ` (${drivers[active].version.split('\n')[0].slice(0, 24)})` : '';
    return `${active}${v}`;
  }

  function recipeLabel(data) {
    if (!data) return 'default';
    if (data.source && data.source !== 'default') return data.source;
    return 'default worktree-bwrap';
  }

  function mountProjectPanel(container, projectInfo) {
    if (!container || !projectInfo || !projectInfo.project) return;
    const project = String(projectInfo.project);
    const projectPath = String(projectInfo.cwd || '');

    let state = {
      loading: true,
      busy: false,
      error: null,
      data: null,
      expandedLogs: {}, // wsId -> { open, loading, text, events }
      secretsOpen: false,
    };

    container.hidden = false;
    container.dataset.projectEnv = project;

    async function refresh() {
      state.loading = true;
      state.error = null;
      render();
      try {
        const q = new URLSearchParams({ project });
        if (projectPath) q.set('path', projectPath);
        state.data = await apiJson('/api/project-envs/inspect?' + q.toString(), { method: 'GET' });
      } catch (err) {
        if (err && (err.status === 403 || err.status === 404)) {
          // Guests or projects without a local folder: hide quietly.
          if (err.status === 403) {
            container.hidden = true;
            return;
          }
        }
        state.error = (err && err.message) || 'Could not inspect project environment.';
      } finally {
        state.loading = false;
        render();
      }
    }

    async function launchWorkspace() {
      if (state.busy) return;
      state.busy = true;
      render();
      try {
        const res = await apiJson('/api/project-envs/workspaces', {
          method: 'POST',
          body: JSON.stringify({ project, projectPath }),
        });
        notify(`Environment workspace ${res.workspace.name} is ready.`);
        await refresh();
      } catch (err) {
        notify((err && err.message) || 'Failed to launch workspace.', true);
      } finally {
        state.busy = false;
        render();
      }
    }

    async function openWorkspaceChat(ws) {
      if (!ws) return;
      const executionTarget = {
        kind: 'project-env',
        envId: ws.envId,
        workspaceId: ws.id,
        projectPath: ws.projectPath || projectPath,
      };
      try {
        const created = await apiJson('/api/v2/conversations', {
          method: 'POST',
          body: JSON.stringify({
            title: `${project} · ${ws.name || ws.id}`,
            projectId: project,
            cwd: ws.worktreePath || projectPath,
            executionTarget,
          }),
        });
        const conv = created && created.conversation;
        if (conv && typeof window.showV2Chat === 'function') {
          window.showV2Chat({ conversationId: conv.id, project, selectScope: true });
        } else if (conv) {
          notify(`Created conversation ${conv.id} in ${ws.name}.`);
        }
      } catch (err) {
        notify((err && err.message) || 'Could not open environment chat.', true);
      }
    }

    async function wsAction(wsId, action) {
      if (state.busy) return;
      if (action === 'destroy' && !window.confirm('Destroy this cloud workspace and remove its isolated worktree?')) {
        return;
      }
      state.busy = true;
      render();
      try {
        const res = await apiJson(`/api/project-envs/workspaces/${encodeURIComponent(wsId)}/${action}`, {
          method: 'POST',
          body: JSON.stringify({}),
        });
        if (action === 'fork' && res && res.workspace) {
          notify(`Forked into clean workspace ${res.workspace.name}.`);
        } else {
          notify(`Workspace ${action} complete.`);
        }
        await refresh();
      } catch (err) {
        notify((err && err.message) || `Workspace ${action} failed.`, true);
      } finally {
        state.busy = false;
        render();
      }
    }

    async function toggleLogs(wsId) {
      const cur = state.expandedLogs[wsId];
      if (cur && cur.open) {
        state.expandedLogs[wsId] = { ...cur, open: false };
        render();
        return;
      }
      state.expandedLogs[wsId] = { open: true, loading: true, text: '', events: [] };
      render();
      try {
        const data = await apiJson(`/api/project-envs/workspaces/${encodeURIComponent(wsId)}/logs`, { method: 'GET' });
        state.expandedLogs[wsId] = {
          open: true,
          loading: false,
          text: data.logs || '(no logs yet)',
          events: Array.isArray(data.events) ? data.events : [],
        };
      } catch (err) {
        state.expandedLogs[wsId] = {
          open: true,
          loading: false,
          text: `Failed to load logs: ${(err && err.message) || err}`,
          events: [],
        };
      }
      render();
    }

    async function approvePrivileges() {
      const req = state.data && state.data.privilegeRequest;
      if (!req || state.busy) return;
      state.busy = true;
      render();
      try {
        await apiJson('/api/project-envs/approve-privileges', {
          method: 'POST',
          body: JSON.stringify({
            project,
            fingerprint: req.fingerprint,
            flags: req.required,
          }),
        });
        notify('Approved privileged environment options for this recipe fingerprint.');
        await refresh();
      } catch (err) {
        notify((err && err.message) || 'Approval failed.', true);
      } finally {
        state.busy = false;
        render();
      }
    }

    async function saveSecret(nameInput, valueInput) {
      const name = String(nameInput.value || '').trim().toUpperCase();
      const value = String(valueInput.value || '');
      if (!name || !value) {
        notify('Provide both a secret name (e.g. DATABASE_URL) and value.', true);
        return;
      }
      state.busy = true;
      render();
      try {
        await apiJson('/api/project-envs/secrets', {
          method: 'POST',
          body: JSON.stringify({ project, projectPath, name, value }),
        });
        nameInput.value = '';
        valueInput.value = '';
        notify(`Saved secret ${name} (write-only).`);
        state.secretsOpen = true;
        await refresh();
      } catch (err) {
        notify((err && err.message) || 'Could not save secret.', true);
      } finally {
        state.busy = false;
        render();
      }
    }

    async function deleteSecret(name) {
      if (state.busy) return;
      if (!window.confirm(`Remove project secret "${name}"?`)) return;
      state.busy = true;
      render();
      try {
        await apiJson('/api/project-envs/secrets/delete', {
          method: 'POST',
          body: JSON.stringify({ project, projectPath, name }),
        });
        notify(`Removed secret ${name}.`);
        state.secretsOpen = true;
        await refresh();
      } catch (err) {
        notify((err && err.message) || 'Could not remove secret.', true);
      } finally {
        state.busy = false;
        render();
      }
    }

    function render() {
      if (state.loading && !state.data) {
        container.innerHTML = `<div class="pe-head"><div class="pe-title-row"><h3 class="pe-title">environment</h3><span class="pe-status-msg">inspecting recipe &amp; runtimes…</span></div></div>`;
        return;
      }
      if (state.error && !state.data) {
        container.innerHTML = `<div class="pe-head"><div class="pe-title-row"><h3 class="pe-title">environment</h3></div><button type="button" class="pe-btn" data-pe-refresh>Retry</button></div><div class="pe-banner pe-banner-err">${escHtml(state.error)}</div>`;
        const r = container.querySelector('[data-pe-refresh]');
        if (r) r.onclick = () => refresh();
        return;
      }

      const d = state.data || {};
      const spec = d.spec || {};
      const drivers = d.drivers || {};
      const workspaces = Array.isArray(d.workspaces) ? d.workspaces : [];
      const secretsInfo = d.secrets || { configured: [], required: [], missing: [] };
      const driverAvail = Boolean(d.recommendedDriver && drivers[d.recommendedDriver] && drivers[d.recommendedDriver].available);
      const ports = Array.isArray(spec.forwardedPorts) ? spec.forwardedPorts : [];

      const wsHtml = workspaces.length
        ? workspaces.map(ws => {
            const logState = state.expandedLogs[ws.id];
            const isSleeping = ws.state === 'sleeping' || ws.state === 'stopped' || ws.state === 'error';
            const canSleep = ws.state === 'ready';
            const shortCommit = ws.headCommit ? ws.headCommit.slice(0, 8) : '—';
            const portsStr = Array.isArray(ws.forwardedPorts) && ws.forwardedPorts.length
              ? ` · ports: ${ws.forwardedPorts.map(p => `${p.containerPort}→127.0.0.1:${p.hostPort}`).join(', ')}`
              : '';
            return `<div class="pe-ws-card" data-pe-ws="${escHtml(ws.id)}">
              <div class="pe-ws-top">
                <div class="pe-ws-id">
                  <span class="pe-ws-name">${escHtml(ws.name || ws.id)}</span>
                  <span class="pe-ws-state"><span class="pe-dot pe-dot-${escHtml(ws.state)}"></span>${escHtml(ws.state)}</span>
                  <span class="pe-pill">${escHtml(ws.driver)}</span>
                </div>
                <div class="pe-actions">
                  ${ws.state !== 'destroyed' ? `<button type="button" class="pe-btn pe-btn-primary" data-pe-chat="${escHtml(ws.id)}" ${state.busy ? 'disabled' : ''}>Open chat</button>` : ''}
                  ${ws.canControl && isSleeping ? `<button type="button" class="pe-btn" data-pe-act="wake" data-pe-id="${escHtml(ws.id)}" ${state.busy ? 'disabled' : ''}>Wake</button>` : ''}
                  ${ws.canControl && canSleep ? `<button type="button" class="pe-btn" data-pe-act="sleep" data-pe-id="${escHtml(ws.id)}" ${state.busy ? 'disabled' : ''}>Sleep</button>` : ''}
                  <button type="button" class="pe-btn" data-pe-act="fork" data-pe-id="${escHtml(ws.id)}" ${state.busy ? 'disabled' : ''} title="Fork into an identical clean workspace from this exact commit snapshot">Fork</button>
                  ${ws.canControl ? `<button type="button" class="pe-btn" data-pe-logs="${escHtml(ws.id)}">Logs</button>` : ''}
                  ${ws.canControl ? `<button type="button" class="pe-btn pe-btn-danger" data-pe-act="destroy" data-pe-id="${escHtml(ws.id)}" ${state.busy ? 'disabled' : ''}>Destroy</button>` : ''}
                </div>
              </div>
              <div class="pe-ws-meta">
                <span>${escHtml(ws.branch || 'detached')} @ ${escHtml(shortCommit)}</span>
                <span>${escHtml(fmtResources(ws.resources))}</span>
                <span>idle ${escHtml(ws.idleTimeoutMinutes || 30)}m · active ${escHtml(relAge(ws.lastActiveAt))}</span>
                ${ws.forkedFromId ? `<span>forked from ${escHtml(ws.forkedFromId)}</span>` : ''}
                ${portsStr ? `<span>${escHtml(portsStr)}</span>` : ''}
              </div>
              ${ws.errorText ? `<div class="pe-ws-err">${escHtml(ws.errorText)}</div>` : ''}
              ${logState && logState.open ? `<pre class="pe-ws-logs">${escHtml(logState.loading ? 'loading logs…' : logState.text)}</pre>` : ''}
            </div>`;
          }).join('')
        : `<div class="pe-empty">No cloud workspaces running for this project yet. Launch one for an isolated, reproducible agent environment.</div>`;

      const secretRowsHtml = (secretsInfo.configured || []).length
        ? (secretsInfo.configured || []).map(s => `
            <div class="pe-secret-row" data-pe-secret="${escHtml(s.name)}">
              <div>
                <span class="pe-secret-name">${escHtml(s.name)}</span>
                <span class="pe-secret-mask"> · ${escHtml(s.masked || '••••••••')}</span>
                ${s.updatedAt ? `<span class="pe-status-msg"> · updated ${escHtml(relAge(s.updatedAt))}</span>` : ''}
              </div>
              ${d.canManageSecrets ? `<button type="button" class="pe-btn pe-btn-danger" data-pe-del-secret="${escHtml(s.name)}" ${state.busy ? 'disabled' : ''}>Remove</button>` : ''}
            </div>
          `).join('')
        : `<div class="pe-empty">No project dev secrets configured yet.</div>`;

      const missingSecretsHtml = (secretsInfo.missing || []).length
        ? `<div class="pe-banner pe-banner-warn">Missing required secrets from recipe: <code>${escHtml(secretsInfo.missing.join(', '))}</code></div>`
        : '';

      const errorsHtml = Array.isArray(d.errors) && d.errors.length
        ? `<div class="pe-banner pe-banner-err">
            <span>${escHtml(d.errors.join(' '))}</span>
            ${d.canApprovePrivileges && d.privilegeRequest && !d.privilegeRequest.approved
              ? `<button type="button" class="pe-btn" data-pe-approve ${state.busy ? 'disabled' : ''}>Approve for #${escHtml(d.shortHash || '')}</button>`
              : ''}
          </div>`
        : '';

      const warningsHtml = Array.isArray(d.warnings) && d.warnings.length
        ? `<div class="pe-banner pe-banner-warn">${escHtml(d.warnings.join(' · '))}</div>`
        : '';

      const specTarget = spec.image
        ? `image <code>${escHtml(spec.image)}</code>`
        : spec.dockerfile
          ? `dockerfile <code>${escHtml(spec.dockerfile)}</code>`
          : spec.nix && spec.nix.flake
            ? `nix <code>${escHtml(spec.nix.flake)}</code>`
            : `isolated git worktree`;

      container.innerHTML = `
        <div class="pe-head">
          <div class="pe-title-row">
            <h3 class="pe-title">environment</h3>
            <span class="pe-pill ${d.valid ? 'pe-pill-ok' : 'pe-pill-err'}" data-pe-recipe>${escHtml(recipeLabel(d))}</span>
            ${d.shortHash ? `<span class="pe-pill" title="Deterministic environment fingerprint">#${escHtml(d.shortHash)}</span>` : ''}
            <span class="pe-pill ${driverAvail ? 'pe-pill-ok' : 'pe-pill-warn'}" data-pe-driver>
              <span class="pe-dot ${driverAvail ? 'pe-dot-ready' : 'pe-dot-sleeping'}"></span>
              ${escHtml(driverSummaryText(drivers, d.recommendedDriver))}
            </span>
          </div>
          <div class="pe-actions">
            <button type="button" class="pe-btn pe-btn-primary" data-pe-launch ${state.busy || !d.valid || !driverAvail ? 'disabled' : ''}>+ Launch workspace</button>
            <button type="button" class="pe-btn" data-pe-refresh ${state.loading || state.busy ? 'disabled' : ''}>Refresh</button>
          </div>
        </div>
        <div class="pe-summary">
          <span>runtime: ${specTarget}</span>
          <span>${escHtml(fmtResources(spec.resources))}</span>
          <span>auto-sleep: ${escHtml(spec.idleTimeoutMinutes || 30)}m</span>
          ${ports.length ? `<span>ports: <code>${escHtml(ports.map(p => p.port).join(', '))}</code></span>` : ''}
        </div>
        ${errorsHtml}
        ${warningsHtml}
        <div class="pe-ws-list">${wsHtml}</div>
        <details class="pe-secrets" ${state.secretsOpen ? 'open' : ''}>
          <summary>
            <span>Project dev secrets</span>
            <span class="pe-pill">${escHtml((secretsInfo.configured || []).length)} configured</span>
            ${(secretsInfo.missing || []).length ? `<span class="pe-pill pe-pill-warn">${escHtml(secretsInfo.missing.length)} missing</span>` : ''}
          </summary>
          <div class="pe-secrets-body">
            ${missingSecretsHtml}
            <div class="pe-secret-list">${secretRowsHtml}</div>
            ${d.canManageSecrets
              ? `<form class="pe-secret-form" data-pe-secret-form autocomplete="off">
                  <input type="text" class="pe-input" name="name" placeholder="SECRET_NAME" pattern="[A-Za-z_][A-Za-z0-9_]*" aria-label="Secret name" required>
                  <input type="password" class="pe-input" name="value" placeholder="Secret value (write-only)" aria-label="Secret value" autocomplete="new-password" required>
                  <button type="submit" class="pe-btn pe-btn-primary" ${state.busy ? 'disabled' : ''}>Save secret</button>
                </form>`
              : `<div class="pe-status-msg">Project dev secrets are write-only and managed by project owners or administrators.</div>`}
          </div>
        </details>
      `;

      const launchBtn = container.querySelector('[data-pe-launch]');
      if (launchBtn) launchBtn.onclick = () => launchWorkspace();
      const refreshBtn = container.querySelector('[data-pe-refresh]');
      if (refreshBtn) refreshBtn.onclick = () => refresh();
      const approveBtn = container.querySelector('[data-pe-approve]');
      if (approveBtn) approveBtn.onclick = () => approvePrivileges();

      const details = container.querySelector('.pe-secrets');
      if (details) details.addEventListener('toggle', () => { state.secretsOpen = details.open; });

      container.querySelectorAll('[data-pe-chat]').forEach(btn => {
        const ws = workspaces.find(w => w.id === btn.dataset.peChat);
        btn.onclick = () => openWorkspaceChat(ws);
      });
      container.querySelectorAll('[data-pe-act]').forEach(btn => {
        btn.onclick = () => wsAction(btn.dataset.peId, btn.dataset.peAct);
      });
      container.querySelectorAll('[data-pe-logs]').forEach(btn => {
        btn.onclick = () => toggleLogs(btn.dataset.peLogs);
      });
      container.querySelectorAll('[data-pe-del-secret]').forEach(btn => {
        btn.onclick = () => deleteSecret(btn.dataset.peDelSecret);
      });
      const form = container.querySelector('[data-pe-secret-form]');
      if (form) {
        form.onsubmit = e => {
          e.preventDefault();
          saveSecret(form.elements.name, form.elements.value);
        };
      }
    }

    refresh();
    return { refresh };
  }

  window.ProjectEnvUI = {
    mountProjectPanel,
  };
})();
