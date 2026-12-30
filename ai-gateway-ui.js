/* ai-gateway-ui.js — Settings → Company AI Gateway & My Tool Credentials UI (design/125).
   - Admins manage pooled company AI provider keys (write-only masked + live probe),
     billing coexistence modes, multi-dimensional budgets, live spend breakdown,
     mid-run circuit breakers, and active scoped grants.
   - Members see their personal budget standing bar and allowed company providers.
   - Every person manages ONLY their own encrypted personal tool credentials &
     git author identity. */
(function () {
  'use strict';

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtUsd(n) {
    const v = Number(n) || 0;
    return '$' + (v >= 100 ? v.toFixed(0) : v.toFixed(2));
  }

  function fmtNum(n) {
    return (Number(n) || 0).toLocaleString();
  }

  function fmtAgo(ts) {
    if (!ts) return '—';
    const d = typeof ts === 'number' ? ts : Date.parse(ts);
    if (!Number.isFinite(d)) return '—';
    const diff = Math.max(0, Math.round((Date.now() - d) / 1000));
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) return Math.round(diff / 60) + 'm ago';
    if (diff < 86400) return Math.round(diff / 3600) + 'h ago';
    return new Date(d).toISOString().slice(0, 10);
  }

  async function apiJson(url, opts = {}) {
    const r = await fetch(url, {
      ...opts,
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw Object.assign(new Error(data.error || ('HTTP ' + r.status)), { status: r.status, code: data.code });
    }
    return data;
  }

  function renderStandingBars(checks) {
    if (!checks || !checks.length) {
      return '<div class="agw-msg">No spending limits configured yet.</div>';
    }
    return `<div class="agw-list">${checks.map(c => {
      const pct = Math.min(100, Math.max(0, Number(c.pct) || 0));
      const cls = c.status === 'exceeded' ? 'exceeded' : c.status === 'warning' ? 'warn' : '';
      return `<div class="agw-bar-wrap">
        <div class="agw-bar-head">
          <span><b>${esc(c.label)}</b> · ${esc(c.window)}</span>
          <span>${fmtUsd(c.spentUsd)} / ${fmtUsd(c.limitUsd)} (${Math.round(c.pct || 0)}%)</span>
        </div>
        <div class="agw-bar-track"><div class="agw-bar-fill ${cls}" style="width:${pct}%"></div></div>
      </div>`;
    }).join('')}</div>`;
  }

  // ---- Company AI Gateway Pane --------------------------------------------

  let gwAdminData = null;
  let gwMemberData = null;
  let gwStatusMsg = '';
  let gwStatusCls = '';
  const probeState = {}; // providerId -> { busy, ok, message }

  function renderMemberGatewayView(data) {
    const bp = data.billingPolicy || {};
    const providers = data.allowedProviders || [];
    const standing = data.standing || {};
    const cb = data.circuitBreakers || {};
    return `
      <div class="agw-banner">
        <b>Billing mode:</b> <code>${esc(bp.mode || 'byo-own')}</code> (${esc(bp.source || 'company-default')}) ·
        ${bp.useCompanyPool ? 'Company-pooled gateway active for assigned providers.' : 'Using your own personal AI logins.'}
        ${bp.allowByo ? ' Personal BYO subscriptions are permitted.' : ' Company pool only (BYO disabled).'}
      </div>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Your budget standing</h3>
          <small>UTC day ${esc(data.spend?.day || '')} · month ${esc(data.spend?.month || '')}</small>
        </div>
        <div class="agw-stats">
          <div class="agw-stat">
            <span class="agw-stat-label">Today</span>
            <span class="agw-stat-val">${fmtUsd(data.spend?.dailyUsd)}</span>
          </div>
          <div class="agw-stat">
            <span class="agw-stat-label">This month</span>
            <span class="agw-stat-val">${fmtUsd(data.spend?.monthlyUsd)}</span>
          </div>
          <div class="agw-stat">
            <span class="agw-stat-label">Single-run cap</span>
            <span class="agw-stat-val">${cb.maxRunUsd != null ? fmtUsd(cb.maxRunUsd) : 'None'}</span>
            <span class="agw-stat-sub">${cb.maxRunRequests ? cb.maxRunRequests + ' calls max' : ''}</span>
          </div>
          <div class="agw-stat">
            <span class="agw-stat-label">Status</span>
            <span class="agw-stat-val">${standing.allowed !== false ? 'Active' : 'At limit'}</span>
          </div>
        </div>
        ${renderStandingBars(standing.checks || [])}
      </section>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Allowed company providers</h3>
          <small>Keys stay strictly in the Hub proxy and never enter your workspace</small>
        </div>
        ${providers.length ? `<div class="agw-list">${providers.map(p => `
          <div class="agw-row">
            <div class="agw-row-top">
              <div class="agw-row-title">
                <b>${esc(p.label)}</b>
                <code>${esc(p.id)}</code>
              </div>
              <span class="agw-pill ${p.configured ? 'ok' : 'warn'}">${p.configured ? 'Ready' : 'Key pending'}</span>
            </div>
            <div class="agw-row-meta">
              <span>Type: <code>${esc(p.type)}</code></span>
              ${p.defaultModel ? `<span>Default model: <code>${esc(p.defaultModel)}</code></span>` : ''}
            </div>
          </div>`).join('')}</div>` : '<div class="agw-msg">No company-pooled providers are assigned to you right now.</div>'}
      </section>
    `;
  }

  function renderAdminGatewayView(data) {
    const providers = data.providers || [];
    const catalog = (data.catalog && data.catalog.providerTypes) || {};
    const bp = data.billingPolicy || { defaultMode: 'byo-own', groups: {}, people: {} };
    const b = data.budgets || { company: {}, defaultPerson: {}, defaultProject: {}, people: {}, projects: {}, groups: {} };
    const cb = (data.circuitBreakers && data.circuitBreakers.config) || {};
    const cbEvents = (data.circuitBreakers && data.circuitBreakers.recentEvents) || [];
    const spend = data.spend || { totals: {}, today: {}, byPerson: [], byProject: [], byGroup: [], byProvider: [] };
    const grants = data.grants || [];

    return `
      ${gwStatusMsg ? `<div class="agw-msg ${esc(gwStatusCls)}">${esc(gwStatusMsg)}</div>` : ''}

      <div class="agw-stats">
        <div class="agw-stat">
          <span class="agw-stat-label">Spend Today</span>
          <span class="agw-stat-val">${fmtUsd(spend.today?.costUsd)}</span>
          <span class="agw-stat-sub">${fmtNum(spend.today?.requests)} calls · ${fmtNum(spend.today?.blocked)} blocked</span>
        </div>
        <div class="agw-stat">
          <span class="agw-stat-label">Spend (${esc(spend.month || 'Month')})</span>
          <span class="agw-stat-val">${fmtUsd(spend.totals?.costUsd)}</span>
          <span class="agw-stat-sub">${fmtNum(spend.totals?.totalTokens)} tokens</span>
        </div>
        <div class="agw-stat">
          <span class="agw-stat-label">Pooled Providers</span>
          <span class="agw-stat-val">${providers.filter(p => p.ready).length} / ${providers.length}</span>
          <span class="agw-stat-sub">${data.proxy?.running ? 'Proxy :' + data.proxy.port : 'Proxy starts on demand'}</span>
        </div>
        <div class="agw-stat">
          <span class="agw-stat-label">Active Grants</span>
          <span class="agw-stat-val">${grants.length}</span>
          <span class="agw-stat-sub">Short-lived cgw_ tokens</span>
        </div>
      </div>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Pooled company AI providers</h3>
          <small>Write-only AES-256-GCM vault (0600) — raw keys never enter sandboxes or HTTP responses</small>
        </div>
        ${providers.length ? `<div class="agw-list">${providers.map(p => {
          const pr = probeState[p.id];
          const sec = p.secret || {};
          return `<div class="agw-row" data-prov-id="${esc(p.id)}">
            <div class="agw-row-top">
              <div class="agw-row-title">
                <b>${esc(p.label)}</b>
                <code>${esc(p.id)}</code>
                <span class="agw-pill ${p.ready ? 'ok' : (p.enabled ? 'warn' : '')}">${p.ready ? 'Ready' : (p.enabled ? 'Key missing' : 'Disabled')}</span>
              </div>
              <div class="agw-actions">
                <button type="button" data-gw-action="test-provider" data-id="${esc(p.id)}">${pr && pr.busy ? 'Testing…' : 'Test'}</button>
                <button type="button" data-gw-action="edit-provider" data-id="${esc(p.id)}">Edit / Rotate</button>
                <button type="button" class="danger" data-gw-action="delete-provider" data-id="${esc(p.id)}">Remove</button>
              </div>
            </div>
            <div class="agw-row-meta">
              <span>Type: <code>${esc(p.type)}</code></span>
              <span>URL: <code>${esc(p.baseUrl)}</code></span>
              <span>Key: ${sec.configured ? `<code>${esc(sec.hint)}</code> (v${sec.keyVersion || 1})` : '<i>not stored</i>'}</span>
              ${p.defaultModel ? `<span>Default: <code>${esc(p.defaultModel)}</code></span>` : ''}
            </div>
            ${pr && !pr.busy ? `<div class="agw-msg ${pr.ok ? 'ok' : 'error'}">${esc(pr.message)}</div>` : ''}
          </div>`;
        }).join('')}</div>` : '<div class="agw-msg">No company AI providers configured yet. Add Anthropic, OpenAI, Gemini, OpenRouter, Bedrock, or an OpenAI-compatible endpoint below.</div>'}

        <form class="agw-grid" id="agwProviderForm">
          <div class="agw-field">
            <label for="agwProvType">Provider type</label>
            <select id="agwProvType">
              ${Object.values(catalog).map(c => `<option value="${esc(c.type)}">${esc(c.label)}</option>`).join('')}
            </select>
          </div>
          <div class="agw-field">
            <label for="agwProvId">Provider ID</label>
            <input id="agwProvId" class="mono" type="text" placeholder="anthropic" required>
          </div>
          <div class="agw-field">
            <label for="agwProvLabel">Display label</label>
            <input id="agwProvLabel" type="text" placeholder="Anthropic Company Pool">
          </div>
          <div class="agw-field">
            <label for="agwProvModel">Default model (optional)</label>
            <input id="agwProvModel" class="mono" type="text" placeholder="claude-sonnet-4-6">
          </div>
          <div class="agw-field wide">
            <label for="agwProvBaseUrl">Upstream Base URL</label>
            <input id="agwProvBaseUrl" class="mono" type="text" placeholder="https://api.anthropic.com">
          </div>
          <div class="agw-field wide">
            <label for="agwProvApiKey">Company API Key (write-only; leave empty to keep existing key when editing)</label>
            <input id="agwProvApiKey" type="password" placeholder="sk-…" autocomplete="new-password" spellcheck="false">
          </div>
          <div class="agw-field wide">
            <div class="agw-actions">
              <button type="submit" class="primary">Save provider</button>
              <button type="button" id="agwProvTestDraft">Test connection</button>
            </div>
          </div>
        </form>
      </section>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Billing mode &amp; multi-dimensional budgets</h3>
          <small>Enforced pre-turn AND mid-run across company, person, project, and team group</small>
        </div>
        <form class="agw-grid" id="agwBudgetsForm">
          <div class="agw-field">
            <label for="agwBillingMode">Default billing mode</label>
            <select id="agwBillingMode">
              <option value="byo-own"${bp.defaultMode === 'byo-own' ? ' selected' : ''}>BYO personal subscriptions (off)</option>
              <option value="hybrid"${bp.defaultMode === 'hybrid' ? ' selected' : ''}>Hybrid (company pool + personal BYO)</option>
              <option value="company-pool"${bp.defaultMode === 'company-pool' ? ' selected' : ''}>Company pool only (all 5 harnesses)</option>
            </select>
          </div>
          <div class="agw-field">
            <label for="agwCompDaily">Company daily cap (USD)</label>
            <input id="agwCompDaily" type="number" step="0.01" min="0" value="${b.company?.dailyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field">
            <label for="agwCompMonthly">Company monthly cap (USD)</label>
            <input id="agwCompMonthly" type="number" step="0.01" min="0" value="${b.company?.monthlyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field">
            <label for="agwPersonDaily">Default person daily (USD)</label>
            <input id="agwPersonDaily" type="number" step="0.01" min="0" value="${b.defaultPerson?.dailyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field">
            <label for="agwPersonMonthly">Default person monthly (USD)</label>
            <input id="agwPersonMonthly" type="number" step="0.01" min="0" value="${b.defaultPerson?.monthlyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field">
            <label for="agwProjDaily">Default project daily (USD)</label>
            <input id="agwProjDaily" type="number" step="0.01" min="0" value="${b.defaultProject?.dailyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field">
            <label for="agwProjMonthly">Default project monthly (USD)</label>
            <input id="agwProjMonthly" type="number" step="0.01" min="0" value="${b.defaultProject?.monthlyUsd ?? ''}" placeholder="unlimited">
          </div>
          <div class="agw-field wide">
            <div class="agw-actions">
              <button type="submit" class="primary">Save budgets &amp; billing policy</button>
            </div>
          </div>
        </form>
      </section>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Mid-run circuit breakers</h3>
          <small>Trips immediately with HTTP 429 and cleanly stops runaway loops mid-turn</small>
        </div>
        <form class="agw-grid" id="agwBreakersForm">
          <div class="agw-field wide">
            <label class="agw-check">
              <input id="agwCbEnabled" type="checkbox"${cb.enabled !== false ? ' checked' : ''}>
              Enable live mid-run circuit breakers &amp; runaway-loop protection
            </label>
          </div>
          <div class="agw-field">
            <label for="agwCbSoft">Soft warning (%)</label>
            <input id="agwCbSoft" type="number" min="50" max="99" value="${cb.softWarnPct ?? 80}">
          </div>
          <div class="agw-field">
            <label for="agwCbRunUsd">Max single-run USD</label>
            <input id="agwCbRunUsd" type="number" step="0.5" min="0" value="${cb.maxRunUsd ?? 15}">
          </div>
          <div class="agw-field">
            <label for="agwCbRunReqs">Max calls per run</label>
            <input id="agwCbRunReqs" type="number" min="1" value="${cb.maxRunRequests ?? 120}">
          </div>
          <div class="agw-field">
            <label for="agwCbRpm">Max calls / minute / run</label>
            <input id="agwCbRpm" type="number" min="1" value="${cb.maxRequestsPerMinute ?? 30}">
          </div>
          <div class="agw-field">
            <label for="agwCbErrs">Identical errors cutoff</label>
            <input id="agwCbErrs" type="number" min="2" value="${cb.maxIdenticalErrors ?? 5}">
          </div>
          <div class="agw-field">
            <label for="agwCbIdent">Identical requests / min</label>
            <input id="agwCbIdent" type="number" min="2" value="${cb.maxRapidIdenticalRequests ?? 8}">
          </div>
          <div class="agw-field wide">
            <div class="agw-actions">
              <button type="submit" class="primary">Save circuit breakers</button>
            </div>
          </div>
        </form>
        ${cbEvents.length ? `<div class="agw-table-wrap"><table class="agw-table">
          <thead><tr><th>When</th><th>Severity</th><th>Code</th><th>Scope</th><th>Message</th></tr></thead>
          <tbody>${cbEvents.slice(0, 12).map(ev => `<tr>
            <td>${esc(fmtAgo(ev.ts))}</td>
            <td><span class="agw-pill ${ev.severity === 'tripped' ? 'error' : 'warn'}">${esc(ev.severity)}</span></td>
            <td><code>${esc(ev.code)}</code></td>
            <td>${esc((ev.dimension || '') + (ev.scopeId ? ':' + ev.scopeId : ''))}</td>
            <td>${esc(ev.message)}</td>
          </tr>`).join('')}</tbody>
        </table></div>` : ''}
      </section>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Live spend &amp; active grants</h3>
          <small>SQLite WAL ledger · real-time attribution by person, project, group &amp; provider</small>
        </div>
        ${(spend.byPerson || []).length ? `<div class="agw-table-wrap"><table class="agw-table">
          <thead><tr><th>Person</th><th class="num">Today</th><th class="num">Month</th><th class="num">Calls</th><th class="num">Blocked</th><th class="num">Tokens</th></tr></thead>
          <tbody>${spend.byPerson.map(r => `<tr>
            <td><b>${esc(r.userName || r.userId)}</b></td>
            <td class="num">${fmtUsd(r.dailyUsd)}</td>
            <td class="num">${fmtUsd(r.monthlyUsd)}</td>
            <td class="num">${fmtNum(r.requests)}</td>
            <td class="num">${fmtNum(r.blocked)}</td>
            <td class="num">${fmtNum(r.totalTokens)}</td>
          </tr>`).join('')}</tbody>
        </table></div>` : '<div class="agw-msg">No spend recorded through the Company AI Gateway yet this month.</div>'}

        ${(spend.byProject || []).length ? `<div class="agw-table-wrap"><table class="agw-table">
          <thead><tr><th>Project</th><th class="num">Today</th><th class="num">Month</th><th class="num">Calls</th><th class="num">Tokens</th></tr></thead>
          <tbody>${spend.byProject.map(r => `<tr>
            <td><code>${esc(r.projectId)}</code></td>
            <td class="num">${fmtUsd(r.dailyUsd)}</td>
            <td class="num">${fmtUsd(r.monthlyUsd)}</td>
            <td class="num">${fmtNum(r.requests)}</td>
            <td class="num">${fmtNum(r.totalTokens)}</td>
          </tr>`).join('')}</tbody>
        </table></div>` : ''}

        ${grants.length ? `<div class="agw-table-wrap"><table class="agw-table">
          <thead><tr><th>Grant</th><th>Person</th><th>Harness</th><th>Project</th><th>Expires</th><th></th></tr></thead>
          <tbody>${grants.slice(0, 20).map(g => `<tr>
            <td><code>${esc(g.tokenPrefix)}</code></td>
            <td>${esc(g.userName || g.userId)}</td>
            <td><code>${esc(g.harness)}</code></td>
            <td>${esc(g.projectId || '—')}</td>
            <td>${esc(new Date(g.expiresAt).toISOString().slice(11, 19))}Z</td>
            <td><button type="button" class="danger" data-gw-action="revoke-grant" data-id="${esc(g.grantId)}">Revoke</button></td>
          </tr>`).join('')}</tbody>
        </table></div>` : ''}
      </section>
    `;
  }

  function renderGatewayInto(root) {
    const host = root.querySelector('#aiGatewayRoot');
    if (!host) return;
    if (gwAdminData) {
      host.innerHTML = renderAdminGatewayView(gwAdminData);
      bindGatewayAdminEvents(root);
    } else if (gwMemberData) {
      host.innerHTML = renderMemberGatewayView(gwMemberData);
    } else {
      host.innerHTML = '<div class="empty">Loading Company AI Gateway…</div>';
    }
  }

  function bindGatewayAdminEvents(root) {
    const host = root.querySelector('#aiGatewayRoot');
    if (!host || !gwAdminData) return;
    const catalog = (gwAdminData.catalog && gwAdminData.catalog.providerTypes) || {};

    const typeSel = host.querySelector('#agwProvType');
    const idInp = host.querySelector('#agwProvId');
    const labelInp = host.querySelector('#agwProvLabel');
    const urlInp = host.querySelector('#agwProvBaseUrl');
    const modelInp = host.querySelector('#agwProvModel');
    const keyInp = host.querySelector('#agwProvApiKey');

    const syncDefaultsFromType = () => {
      const meta = catalog[typeSel.value];
      if (!meta) return;
      if (!idInp.dataset.touched) idInp.value = meta.type;
      if (!labelInp.dataset.touched) labelInp.value = meta.label;
      if (!urlInp.dataset.touched) urlInp.value = meta.defaultBaseUrl || '';
      if (!modelInp.dataset.touched) modelInp.value = (meta.defaultModels && meta.defaultModels[0]) || '';
    };
    if (typeSel) {
      typeSel.onchange = syncDefaultsFromType;
      syncDefaultsFromType();
    }
    for (const inp of [idInp, labelInp, urlInp, modelInp]) {
      if (inp) inp.oninput = () => { inp.dataset.touched = '1'; };
    }

    const provForm = host.querySelector('#agwProviderForm');
    if (provForm) {
      provForm.onsubmit = async e => {
        e.preventDefault();
        try {
          const payload = {
            id: idInp.value.trim(),
            type: typeSel.value,
            label: labelInp.value.trim(),
            baseUrl: urlInp.value.trim(),
            defaultModel: modelInp.value.trim(),
            enabled: true,
            ...(keyInp.value.trim() ? { apiKey: keyInp.value.trim() } : {}),
          };
          await apiJson('/api/ai-gateway/providers', { method: 'POST', body: payload });
          gwStatusMsg = `Saved company provider "${payload.id}".`;
          gwStatusCls = 'ok';
          await reloadGatewayPane(root);
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
          renderGatewayInto(root);
        }
      };
    }

    const testDraftBtn = host.querySelector('#agwProvTestDraft');
    if (testDraftBtn) {
      testDraftBtn.onclick = async () => {
        const pid = idInp.value.trim() || typeSel.value;
        probeState[pid] = { busy: true };
        gwStatusMsg = `Testing "${pid}"…`;
        gwStatusCls = 'warn';
        renderGatewayInto(root);
        try {
          const res = await apiJson(`/api/ai-gateway/providers/${encodeURIComponent(pid)}/test`, {
            method: 'POST',
            body: {
              provider: { id: pid, type: typeSel.value, label: labelInp.value.trim() || pid, baseUrl: urlInp.value.trim() },
              ...(keyInp.value.trim() ? { apiKey: keyInp.value.trim() } : {}),
            },
          });
          probeState[pid] = { busy: false, ok: res.ok, message: res.message };
          gwStatusMsg = res.message;
          gwStatusCls = res.ok ? 'ok' : 'error';
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
        }
        renderGatewayInto(root);
      };
    }

    host.querySelectorAll('[data-gw-action="test-provider"]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        probeState[id] = { busy: true };
        renderGatewayInto(root);
        try {
          const res = await apiJson(`/api/ai-gateway/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
          probeState[id] = { busy: false, ok: res.ok, message: res.message };
        } catch (err) {
          probeState[id] = { busy: false, ok: false, message: err.message };
        }
        renderGatewayInto(root);
      };
    });

    host.querySelectorAll('[data-gw-action="edit-provider"]').forEach(btn => {
      btn.onclick = () => {
        const p = (gwAdminData.providers || []).find(x => x.id === btn.dataset.id);
        if (!p) return;
        typeSel.value = p.type;
        idInp.value = p.id; idInp.dataset.touched = '1';
        labelInp.value = p.label; labelInp.dataset.touched = '1';
        urlInp.value = p.baseUrl; urlInp.dataset.touched = '1';
        modelInp.value = p.defaultModel || ''; modelInp.dataset.touched = '1';
        keyInp.value = '';
        keyInp.focus();
      };
    });

    host.querySelectorAll('[data-gw-action="delete-provider"]').forEach(btn => {
      btn.onclick = async () => {
        const id = btn.dataset.id;
        try {
          await apiJson(`/api/ai-gateway/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
          gwStatusMsg = `Removed provider "${id}".`;
          gwStatusCls = 'ok';
          await reloadGatewayPane(root);
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
          renderGatewayInto(root);
        }
      };
    });

    host.querySelectorAll('[data-gw-action="revoke-grant"]').forEach(btn => {
      btn.onclick = async () => {
        try {
          await apiJson('/api/ai-gateway/grants/revoke', { method: 'POST', body: { grantId: btn.dataset.id } });
          gwStatusMsg = 'Revoked scoped gateway grant.';
          gwStatusCls = 'ok';
          await reloadGatewayPane(root);
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
          renderGatewayInto(root);
        }
      };
    });

    const numOrNull = el => (el && el.value.trim() !== '' ? Number(el.value) : null);

    const budgetsForm = host.querySelector('#agwBudgetsForm');
    if (budgetsForm) {
      budgetsForm.onsubmit = async e => {
        e.preventDefault();
        try {
          const curBudgets = gwAdminData.budgets || {};
          const curPolicy = gwAdminData.billingPolicy || {};
          await apiJson('/api/ai-gateway/budgets', {
            method: 'PUT',
            body: {
              billingPolicy: {
                ...curPolicy,
                defaultMode: host.querySelector('#agwBillingMode').value,
              },
              budgets: {
                ...curBudgets,
                company: {
                  dailyUsd: numOrNull(host.querySelector('#agwCompDaily')),
                  monthlyUsd: numOrNull(host.querySelector('#agwCompMonthly')),
                },
                defaultPerson: {
                  dailyUsd: numOrNull(host.querySelector('#agwPersonDaily')),
                  monthlyUsd: numOrNull(host.querySelector('#agwPersonMonthly')),
                },
                defaultProject: {
                  dailyUsd: numOrNull(host.querySelector('#agwProjDaily')),
                  monthlyUsd: numOrNull(host.querySelector('#agwProjMonthly')),
                },
              },
            },
          });
          gwStatusMsg = 'Budgets and billing policy saved.';
          gwStatusCls = 'ok';
          await reloadGatewayPane(root);
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
          renderGatewayInto(root);
        }
      };
    }

    const breakersForm = host.querySelector('#agwBreakersForm');
    if (breakersForm) {
      breakersForm.onsubmit = async e => {
        e.preventDefault();
        try {
          await apiJson('/api/ai-gateway/circuit-breakers', {
            method: 'PUT',
            body: {
              enabled: host.querySelector('#agwCbEnabled').checked,
              softWarnPct: numOrNull(host.querySelector('#agwCbSoft')) ?? 80,
              maxRunUsd: numOrNull(host.querySelector('#agwCbRunUsd')),
              maxRunRequests: numOrNull(host.querySelector('#agwCbRunReqs')),
              maxRequestsPerMinute: numOrNull(host.querySelector('#agwCbRpm')),
              maxIdenticalErrors: numOrNull(host.querySelector('#agwCbErrs')),
              maxRapidIdenticalRequests: numOrNull(host.querySelector('#agwCbIdent')),
            },
          });
          gwStatusMsg = 'Circuit breaker thresholds saved.';
          gwStatusCls = 'ok';
          await reloadGatewayPane(root);
        } catch (err) {
          gwStatusMsg = err.message;
          gwStatusCls = 'error';
          renderGatewayInto(root);
        }
      };
    }
  }

  async function reloadGatewayPane(root) {
    gwAdminData = null;
    gwMemberData = null;
    const isAdmin = typeof settingsState === 'undefined' || !settingsState || settingsState.canManageUsers !== false;
    if (!isAdmin) {
      gwMemberData = await apiJson('/api/ai-gateway/my-standing');
    } else {
      try {
        gwAdminData = await apiJson('/api/ai-gateway');
      } catch (e) {
        if (e.status === 403) {
          gwMemberData = await apiJson('/api/ai-gateway/my-standing');
        } else {
          throw e;
        }
      }
    }
    renderGatewayInto(root);
  }

  function gatewayPaneHtml() {
    return `<h2>Company AI gateway</h2>
      <p class="lead">Pooled company API keys behind short-lived scoped grants, multi-dimensional spend budgets, and live mid-run circuit breakers.</p>
      <div class="agw-wrap" id="aiGatewayRoot"><div class="empty">Loading Company AI Gateway…</div></div>`;
  }

  async function bindGatewayPane(root) {
    gwStatusMsg = '';
    if (gwAdminData || gwMemberData) renderGatewayInto(root);
    try {
      await reloadGatewayPane(root);
    } catch (e) {
      const host = root && root.isConnected ? root.querySelector('#aiGatewayRoot') : null;
      if (host && !gwAdminData && !gwMemberData) host.innerHTML = `<div class="agw-msg error">Could not load Company AI Gateway (${esc(e.message)}).</div>`;
    }
  }

  // ---- My Tool Credentials Pane -------------------------------------------

  let tcData = null;
  let tcStatusMsg = '';
  let tcStatusCls = '';

  function renderToolCredsInto(root) {
    const host = root.querySelector('#toolCredsRoot');
    if (!host) return;
    if (!tcData) {
      host.innerHTML = '<div class="empty">Loading your tool credentials…</div>';
      return;
    }
    const creds = tcData.credentials || [];
    const gitId = creds.find(c => c.kind === 'git-identity') || null;
    const tokenCreds = creds.filter(c => c.kind !== 'git-identity');
    const catalog = tcData.catalog || {};

    host.innerHTML = `
      <div class="agw-banner">
        <b>Strictly private to you.</b> ${esc(tcData.privacyNotice || '')}
      </div>
      ${tcStatusMsg ? `<div class="agw-msg ${esc(tcStatusCls)}">${esc(tcStatusMsg)}</div>` : ''}

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Git author identity</h3>
          <small>Injected as GIT_AUTHOR_* / GIT_COMMITTER_* into your isolated runs</small>
        </div>
        <form class="agw-grid" id="agwGitIdForm">
          <div class="agw-field">
            <label for="agwGitName">Git user.name</label>
            <input id="agwGitName" type="text" value="${esc(gitId?.meta?.name || '')}" placeholder="Ada Lovelace" required>
          </div>
          <div class="agw-field">
            <label for="agwGitEmail">Git user.email</label>
            <input id="agwGitEmail" type="email" value="${esc(gitId?.meta?.email || '')}" placeholder="ada@company.com" required>
          </div>
          <div class="agw-field wide">
            <div class="agw-actions">
              <button type="submit" class="primary">Save git identity</button>
              ${gitId ? '<button type="button" class="danger" id="agwGitClear">Clear</button>' : ''}
            </div>
          </div>
        </form>
      </section>

      <section class="agw-section">
        <div class="agw-sec-head">
          <h3>Your personal work tokens</h3>
          <small>Write-only masked · injected ONLY into your own isolated agent runs</small>
        </div>
        ${tokenCreds.length ? `<div class="agw-list">${tokenCreds.map(c => {
          const metaBits = Object.entries(c.meta || {}).map(([k, v]) => `${k}: ${v}`).join(' · ');
          return `<div class="agw-row">
            <div class="agw-row-top">
              <div class="agw-row-title">
                <b>${esc(c.label)}</b>
                <span class="agw-pill ok">${esc(c.kind)}</span>
                <code>${esc(c.hint || '••••')}</code>
                <small>v${c.keyVersion || 1}</small>
              </div>
              <div class="agw-actions">
                <button type="button" class="danger" data-tc-delete="${esc(c.id)}">Remove</button>
              </div>
            </div>
            <div class="agw-row-meta">
              ${metaBits ? `<span>${esc(metaBits)}</span>` : ''}
              <span>Updated ${esc(fmtAgo(c.updatedAt))}</span>
            </div>
          </div>`;
        }).join('')}</div>` : '<div class="agw-msg">No personal tool tokens stored yet.</div>'}

        <form class="agw-grid" id="agwToolCredForm">
          <div class="agw-field">
            <label for="agwTcKind">Tool kind</label>
            <select id="agwTcKind">
              ${Object.values(catalog).filter(c => c.kind !== 'git-identity').map(c => `<option value="${esc(c.kind)}">${esc(c.label)}</option>`).join('')}
            </select>
          </div>
          <div class="agw-field">
            <label for="agwTcLabel">Label</label>
            <input id="agwTcLabel" type="text" placeholder="Work GitHub PAT">
          </div>
          <div class="agw-field" id="agwTcMetaAWrap">
            <label for="agwTcMetaA" id="agwTcMetaALabel">Host (optional)</label>
            <input id="agwTcMetaA" class="mono" type="text" placeholder="github.com">
          </div>
          <div class="agw-field" id="agwTcMetaBWrap" style="display:none">
            <label for="agwTcMetaB" id="agwTcMetaBLabel">Env var</label>
            <input id="agwTcMetaB" class="mono" type="text" placeholder="MCP_BEARER_NOTION">
          </div>
          <div class="agw-field wide">
            <label for="agwTcSecret">Personal token (write-only; never shown again)</label>
            <input id="agwTcSecret" type="password" placeholder="ghp_…" autocomplete="new-password" spellcheck="false" required>
          </div>
          <div class="agw-field wide">
            <div class="agw-actions">
              <button type="submit" class="primary">Save personal credential</button>
            </div>
          </div>
        </form>
      </section>
    `;

    bindToolCredsEvents(root);
  }

  function bindToolCredsEvents(root) {
    const host = root.querySelector('#toolCredsRoot');
    if (!host) return;

    const gitForm = host.querySelector('#agwGitIdForm');
    if (gitForm) {
      gitForm.onsubmit = async e => {
        e.preventDefault();
        try {
          const data = await apiJson('/api/tool-credentials', {
            method: 'POST',
            body: {
              id: 'git-identity',
              kind: 'git-identity',
              label: 'Git Author Identity',
              meta: {
                name: host.querySelector('#agwGitName').value.trim(),
                email: host.querySelector('#agwGitEmail').value.trim(),
              },
            },
          });
          tcData.credentials = data.credentials;
          tcStatusMsg = 'Git author identity saved.';
          tcStatusCls = 'ok';
          renderToolCredsInto(root);
        } catch (err) {
          tcStatusMsg = err.message;
          tcStatusCls = 'error';
          renderToolCredsInto(root);
        }
      };
    }

    const gitClear = host.querySelector('#agwGitClear');
    if (gitClear) {
      gitClear.onclick = async () => {
        try {
          const data = await apiJson('/api/tool-credentials/git-identity', { method: 'DELETE' });
          tcData.credentials = data.credentials;
          tcStatusMsg = 'Git author identity cleared.';
          tcStatusCls = 'ok';
          renderToolCredsInto(root);
        } catch (err) {
          tcStatusMsg = err.message;
          tcStatusCls = 'error';
          renderToolCredsInto(root);
        }
      };
    }

    const kindSel = host.querySelector('#agwTcKind');
    const metaAWrap = host.querySelector('#agwTcMetaAWrap');
    const metaALabel = host.querySelector('#agwTcMetaALabel');
    const metaA = host.querySelector('#agwTcMetaA');
    const metaBWrap = host.querySelector('#agwTcMetaBWrap');
    const metaBLabel = host.querySelector('#agwTcMetaBLabel');
    const metaB = host.querySelector('#agwTcMetaB');
    const secretInp = host.querySelector('#agwTcSecret');

    const updateKindFields = () => {
      const k = kindSel.value;
      const spec = (tcData.catalog && tcData.catalog[k]) || {};
      secretInp.placeholder = spec.placeholder || 'Paste token…';
      if (k === 'github' || k === 'gitlab') {
        metaAWrap.style.display = '';
        metaALabel.textContent = 'Host (optional)';
        metaA.placeholder = k === 'github' ? 'github.com' : 'gitlab.com';
        metaBWrap.style.display = 'none';
      } else if (k === 'jira') {
        metaAWrap.style.display = '';
        metaALabel.textContent = 'Jira email';
        metaA.placeholder = 'ada@company.com';
        metaBWrap.style.display = '';
        metaBLabel.textContent = 'Jira base URL';
        metaB.placeholder = 'https://company.atlassian.net';
      } else if (k === 'mcp-bearer') {
        metaAWrap.style.display = '';
        metaALabel.textContent = 'MCP server name';
        metaA.placeholder = 'notion';
        metaBWrap.style.display = '';
        metaBLabel.textContent = 'Env var name';
        metaB.placeholder = 'MCP_BEARER_NOTION';
      } else {
        metaAWrap.style.display = 'none';
        metaBWrap.style.display = 'none';
      }
    };
    if (kindSel) {
      kindSel.onchange = updateKindFields;
      updateKindFields();
    }

    const tcForm = host.querySelector('#agwToolCredForm');
    if (tcForm) {
      tcForm.onsubmit = async e => {
        e.preventDefault();
        const k = kindSel.value;
        const meta = {};
        if (k === 'github' || k === 'gitlab') {
          if (metaA.value.trim()) meta.host = metaA.value.trim();
        } else if (k === 'jira') {
          if (metaA.value.trim()) meta.email = metaA.value.trim();
          if (metaB.value.trim()) meta.baseUrl = metaB.value.trim();
        } else if (k === 'mcp-bearer') {
          if (metaA.value.trim()) meta.serverName = metaA.value.trim();
          if (metaB.value.trim()) meta.envVar = metaB.value.trim();
        }
        try {
          const data = await apiJson('/api/tool-credentials', {
            method: 'POST',
            body: {
              kind: k,
              label: host.querySelector('#agwTcLabel').value.trim(),
              secret: secretInp.value.trim(),
              meta,
            },
          });
          tcData.credentials = data.credentials;
          tcStatusMsg = `Saved personal ${k} credential.`;
          tcStatusCls = 'ok';
          renderToolCredsInto(root);
        } catch (err) {
          tcStatusMsg = err.message;
          tcStatusCls = 'error';
          renderToolCredsInto(root);
        }
      };
    }

    host.querySelectorAll('[data-tc-delete]').forEach(btn => {
      btn.onclick = async () => {
        try {
          const data = await apiJson(`/api/tool-credentials/${encodeURIComponent(btn.dataset.tcDelete)}`, { method: 'DELETE' });
          tcData.credentials = data.credentials;
          tcStatusMsg = 'Removed personal credential.';
          tcStatusCls = 'ok';
          renderToolCredsInto(root);
        } catch (err) {
          tcStatusMsg = err.message;
          tcStatusCls = 'error';
          renderToolCredsInto(root);
        }
      };
    });
  }

  function toolCredsPaneHtml() {
    return `<h2>My tool credentials</h2>
      <p class="lead">Store your personal GitHub, GitLab, Linear, Jira, MCP tokens and git author identity so agent work carries your attribution.</p>
      <div class="agw-wrap" id="toolCredsRoot"><div class="empty">Loading your tool credentials…</div></div>`;
  }

  async function bindToolCredsPane(root) {
    tcStatusMsg = '';
    try {
      tcData = await apiJson('/api/tool-credentials');
      renderToolCredsInto(root);
    } catch (e) {
      const host = root.querySelector('#toolCredsRoot');
      if (host) host.innerHTML = `<div class="agw-msg error">Could not load your tool credentials (${esc(e.message)}).</div>`;
    }
  }

  window.AiGatewayUI = {
    gatewayPaneHtml,
    bindGatewayPane,
    toolCredsPaneHtml,
    bindToolCredsPane,
  };
})();
