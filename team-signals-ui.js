/* team-signals-ui.js — Two-Lane Team Signals, Official Company Connectors & Safe Team Automations UI (design/126).
 *
 * Mounts cleanly inside `#systems` when the user switches to the "Team · Shared" lane,
 * keeping personal private signals strictly separate from shared company signals.
 */
(function () {
  'use strict';

  const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const call = (name, ...args) => (typeof window[name] === 'function' ? window[name](...args) : undefined);
  const toast = m => call('toast', m);
  const errToast = m => (typeof window.errToast === 'function' ? window.errToast(m) : console.error(m));

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || 'Request failed'), { status: r.status });
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  function ago(ts) {
    if (!ts) return '';
    const d = Date.parse(ts);
    if (!Number.isFinite(d)) return '';
    const mins = Math.round((Date.now() - d) / 60000);
    if (mins < 1) return 'now';
    if (mins < 60) return mins + 'm';
    const hrs = Math.round(mins / 60);
    if (hrs < 24) return hrs + 'h';
    const days = Math.round(hrs / 24);
    return days < 14 ? days + 'd' : new Date(d).toLocaleDateString();
  }

  const CONNECTOR_CATALOG = [
    { kind: 'slack', label: 'Slack App', auth: 'Bot OAuth (xoxb-) + Events API HMAC', webhook: 'slack' },
    { kind: 'github', label: 'GitHub App / Org', auth: 'Org Token + X-Hub-Signature-256', webhook: 'github' },
    { kind: 'google_workspace', label: 'Google Workspace', auth: 'OAuth2 / Service Account (Gmail, Calendar, Drive)', webhook: null },
    { kind: 'microsoft_365', label: 'Microsoft 365', auth: 'Microsoft Graph OAuth2 (Mailbox, Calendar)', webhook: null },
    { kind: 'linear', label: 'Linear', auth: 'GraphQL API + Linear-Signature HMAC', webhook: 'linear' },
    { kind: 'jira', label: 'Jira', auth: 'REST API + HMAC Webhook', webhook: null },
  ];

  const OAUTH_CATALOG = [
    { kind: 'slack', label: 'Slack', note: 'Public & invited private channels only — never personal DMs' },
    { kind: 'github', label: 'GitHub', note: 'Organizations, repositories, issues, PRs & CI runs' },
    { kind: 'google_workspace', label: 'Google Workspace', note: 'Read-only Gmail, Calendar & Drive · auto Refresh Token' },
    { kind: 'microsoft_365', label: 'Microsoft 365', note: 'Read-only Mail, Calendar & Files · auto Refresh Token' },
  ];

  const SOURCE_LABELS = {
    slack: 'Slack', github: 'GitHub', email: 'Email', calendar: 'Calendar',
    drive: 'Drive', linear: 'Linear', jira: 'Jira', webhook: 'Webhook', system: 'System',
  };

  const state = {
    host: null,
    subtab: 'team-signals', // 'team-signals' | 'team-connectors' | 'team-systems'
    projectFilter: '',
    signalsData: null,
    connectorsData: null,
    oauthProvidersData: null,
    oauthBusyKind: null,
    githubReadonlyScope: false,
    systemsData: null,
    filterSource: '',
    filterQuery: '',
    expandedSigId: null,
    expandedSysSlug: null,
    editingConnector: null,
    editingSystem: null,
    probeResult: null,
    loading: false,
  };

  let oauthMsgListenerBound = false;
  function ensureOAuthMessageListener() {
    if (oauthMsgListenerBound) return;
    oauthMsgListenerBound = true;
    window.addEventListener('message', async ev => {
      if (ev.origin !== window.location.origin) return;
      const msg = ev.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'chattering-oauth-result') return;
      state.oauthBusyKind = null;
      if (msg.ok) {
        const label = (msg.connector && msg.connector.name) || 'Company connector';
        toast(`Connected ${label} via Rockfrog OAuth`);
        try {
          await loadAll({ silent: true });
        } catch {}
        render();
      } else {
        errToast(msg.error || 'OAuth authorization did not complete.');
        render();
      }
    });
  }

  function renderLaneSwitcherHtml(activeLane) {
    const isTeam = activeLane === 'team';
    return `<div class="ts-lane-bar" data-ts-lane-bar="1">
      <div class="ts-lane-pills" role="tablist" aria-label="Signal lane">
        <button type="button" class="ts-lane-btn${!isTeam ? ' active' : ''}" data-ts-lane="personal">Personal · Private</button>
        <button type="button" class="ts-lane-btn${isTeam ? ' active' : ''}" data-ts-lane="team">Team · Shared</button>
      </div>
      <span class="ts-privacy-badge ${isTeam ? 'team' : 'personal'}">${
        isTeam
          ? 'Shared company lane · Group & project filtered · Personal DMs & emails never enter'
          : 'Strictly private to you · Never enters team memory'
      }</span>
    </div>`;
  }

  async function loadAll({ silent = false } = {}) {
    if (!silent) state.loading = true;
    try {
      const qs = new URLSearchParams({ compact: '1', limit: '80' });
      if (state.projectFilter) qs.set('project', state.projectFilter);
      const [sig, con, sys] = await Promise.all([
        api('/api/team-signals?' + qs.toString()),
        api('/api/team-connectors'),
        api('/api/team-systems'),
      ]);
      state.signalsData = sig;
      state.connectorsData = con;
      state.systemsData = sys;
      if (con && con.canAdmin) {
        state.oauthProvidersData = await api('/api/team/connectors/oauth/providers').catch(() => null);
      } else {
        state.oauthProvidersData = null;
      }
    } finally {
      state.loading = false;
    }
  }

  function webhookFullUrl(kind, connectorId) {
    const base = window.location.origin || '';
    if (!['slack', 'github', 'linear'].includes(kind)) return '';
    return `${base}/api/webhooks/${kind}${connectorId ? '/' + encodeURIComponent(connectorId) : ''}`;
  }

  function renderFeedSubtab() {
    const data = state.signalsData || { items: [], stats: {}, canAdmin: false };
    const all = Array.isArray(data.items) ? data.items : [];
    const q = state.filterQuery.trim().toLowerCase();
    const filtered = all.filter(s => {
      if (state.filterSource && s.source !== state.filterSource) return false;
      if (state.projectFilter && s.project !== state.projectFilter && !(s.projects || []).includes(state.projectFilter)) return false;
      if (q) {
        const hay = `${s.title || ''} ${s.body || ''} ${s.sender || ''} ${s.channelOrRepo || ''} ${s.project || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const presentSources = ['', ...new Set(all.map(s => s.source).filter(Boolean))];
    const bar = `<div class="sys-feed-bar">
      ${presentSources.map(src => `<button type="button" class="sys-pill${state.filterSource === src ? ' active' : ''}" data-ts-src="${h(src)}">${h(src ? (SOURCE_LABELS[src] || src) : 'All')}</button>`).join('')}
      ${data.canAdmin ? `<button type="button" class="sys-btn ghost sm" data-ts-act="compact-team-signals" title="Merge canonical and rolling duplicates">Deduplicate</button>` : ''}
      <input id="tsFilterSearch" class="sys-search" value="${h(state.filterQuery)}" placeholder="Search team signals…">
    </div>`;

    if (!filtered.length) {
      return bar + `<div class="sys-empty">No shared company signals yet${state.projectFilter ? ` for #${h(state.projectFilter)}` : ''}. Connect Slack, GitHub, Google Workspace, Microsoft 365, or Linear under <strong>Company Connectors</strong>.</div>`;
    }

    const rows = filtered.map(sig => {
      const open = state.expandedSigId === sig.id;
      const groups = Array.isArray(sig.allowedGroups) ? sig.allowedGroups : [];
      const preview = String(sig.body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      return `<div class="sys-row" data-ts-sig-id="${h(sig.id)}">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <span class="sys-dot ok"></span>
            <div class="sys-row-text" data-ts-act="toggle-sig" data-id="${h(sig.id)}">
              <div class="sys-row-title">
                <span>${h(sig.title)}</span>
                <span class="sys-tag">${h(SOURCE_LABELS[sig.source] || sig.source)} · ${h(sig.channelOrRepo || sig.account)}</span>
                ${sig.project ? `<span class="ts-badge">#${h(sig.project)}</span>` : ''}
                ${groups.length ? `<span class="ts-badge group">groups: ${h(groups.join(', '))}</span>` : ''}
                <span class="ts-badge${sig.trust === 'external' ? ' clamp' : ''}">${h(sig.trust || 'external')}</span>
              </div>
              ${!open && preview ? `<div class="sys-row-sub">${h(preview)}</div>` : ''}
            </div>
          </div>
          <div class="sys-row-right">
            <span class="sys-tag">${h(ago(sig.ts))}</span>
            ${sig.url ? `<a href="${h(sig.url)}" target="_blank" rel="noopener" class="sys-btn ghost sm">Open ↗</a>` : ''}
          </div>
        </div>
        ${open ? `<div class="sys-drawer">
          <div class="sys-sub">From ${h(sig.sender || 'unknown')} · Channel/Repo: ${h(sig.channelOrRepo || sig.channel || '')}</div>
          ${sig.body ? `<div class="sys-sig-body">${h(String(sig.body).slice(0, 6000))}</div>` : ''}
          <div class="sys-actions">
            <button type="button" class="sys-btn sm" data-ts-act="sig-to-system" data-id="${h(sig.id)}">Automate in Cloud Env →</button>
          </div>
        </div>` : ''}
      </div>`;
    }).join('');

    return bar + `<div class="sys-list">${rows}</div>`;
  }

  function renderConnectorEditor(draft) {
    const cfg = draft.config || {};
    const kind = draft.kind || 'slack';
    const projects = (state.signalsData && state.signalsData.projects) || [];
    const projMapStr = cfg.projectMap && typeof cfg.projectMap === 'object'
      ? Object.entries(cfg.projectMap).map(([k, v]) => `${k}=${v}`).join('\n')
      : '';

    let fields = '';
    if (kind === 'slack') {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>Bot OAuth Token (xoxb-…)</label><input id="tsConBotToken" type="password" value="${h(cfg.botToken || '')}" placeholder="xoxb-…"></div>
        <div class="sys-field"><label>Signing Secret (Events API HMAC)</label><input id="tsConSigningSecret" type="password" value="${h(cfg.signingSecret || '')}" placeholder="Required for signed webhooks"></div>
      </div>
      <div class="sys-field"><label>Channel IDs (optional comma-separated; public/private channels only — DMs are always blocked)</label><input id="tsConChannels" value="${h((cfg.channelIds || []).join(', '))}" placeholder="C01234567, C07654321"></div>`;
    } else if (kind === 'github') {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>GitHub App / Org Token</label><input id="tsConToken" type="password" value="${h(cfg.token || '')}" placeholder="ghp_… or installation token"></div>
        <div class="sys-field"><label>Webhook Secret (X-Hub-Signature-256)</label><input id="tsConWebhookSecret" type="password" value="${h(cfg.webhookSecret || '')}"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>Organization</label><input id="tsConOrg" value="${h(cfg.org || '')}" placeholder="acme-inc"></div>
        <div class="sys-field"><label>Repositories (comma-separated owner/repo)</label><input id="tsConRepos" value="${h((cfg.repos || []).join(', '))}" placeholder="acme/web, acme/api"></div>
      </div>`;
    } else if (kind === 'google_workspace') {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>Shared Mailbox Email</label><input id="tsConSharedEmail" value="${h(cfg.sharedEmail || '')}" placeholder="support@company.com"></div>
        <div class="sys-field"><label>OAuth Client ID</label><input id="tsConClientId" value="${h(cfg.clientId || '')}"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>OAuth Client Secret</label><input id="tsConClientSecret" type="password" value="${h(cfg.clientSecret || '')}"></div>
        <div class="sys-field"><label>OAuth Refresh Token</label><input id="tsConRefreshToken" type="password" value="${h(cfg.refreshToken || '')}"></div>
      </div>
      <div class="sys-field"><label>Shared Calendar IDs (comma-separated)</label><input id="tsConCalIds" value="${h((cfg.calendarIds || []).join(', '))}" placeholder="primary"></div>`;
    } else if (kind === 'microsoft_365') {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>Tenant ID</label><input id="tsConTenantId" value="${h(cfg.tenantId || '')}" placeholder="common or tenant UUID"></div>
        <div class="sys-field"><label>Shared Mailbox</label><input id="tsConMailbox" value="${h(cfg.mailbox || '')}" placeholder="support@company.com"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>App Client ID</label><input id="tsConClientId" value="${h(cfg.clientId || '')}"></div>
        <div class="sys-field"><label>App Client Secret</label><input id="tsConClientSecret" type="password" value="${h(cfg.clientSecret || '')}"></div>
      </div>`;
    } else if (kind === 'linear') {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>Linear API Key</label><input id="tsConApiKey" type="password" value="${h(cfg.apiKey || '')}" placeholder="lin_api_…"></div>
        <div class="sys-field"><label>Webhook Secret (Linear-Signature)</label><input id="tsConWebhookSecret" type="password" value="${h(cfg.webhookSecret || '')}"></div>
      </div>
      <div class="sys-field"><label>Team Keys (comma-separated)</label><input id="tsConTeamKeys" value="${h((cfg.teamKeys || []).join(', '))}" placeholder="ENG, SUP"></div>`;
    } else {
      fields = `<div class="sys-grid">
        <div class="sys-field"><label>Jira Base URL</label><input id="tsConApiBase" value="${h(cfg.apiBase || '')}" placeholder="https://company.atlassian.net"></div>
        <div class="sys-field"><label>Jira Account Email</label><input id="tsConEmail" value="${h(cfg.email || '')}"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>Jira API Token</label><input id="tsConApiToken" type="password" value="${h(cfg.apiToken || '')}"></div>
        <div class="sys-field"><label>Sync Mode</label><div class="ts-hint" style="padding-top:6px">Polls Jira REST API automatically (no inbound webhook needed).</div></div>
      </div>`;
    }

    return `<div class="sys-sheet" data-ts-con-editor="1">
      <div class="sys-sheet-head">
        <span class="sys-sheet-title">${draft.id ? 'Edit' : 'Add'} Official Company Connector (${h(kind)})</span>
        <button type="button" class="sys-btn ghost sm" data-ts-act="cancel-connector">Close</button>
      </div>
      ${state.probeResult ? `<div class="ts-probe-result">${h(state.probeResult)}</div>` : ''}
      <div class="sys-grid">
        <div class="sys-field"><label>Display Name</label><input id="tsConName" value="${h(draft.name || '')}"></div>
        <div class="sys-field"><label>Workspace / Account Label</label><input id="tsConAccount" value="${h(draft.account || '')}"></div>
      </div>
      ${fields}
      <div class="sys-grid">
        <div class="sys-field"><label>Default Project</label><select id="tsConProject">
          <option value="">Auto-map</option>
          ${projects.map(p => `<option value="${h(p.name || p)}"${draft.defaultProject === (p.name || p) ? ' selected' : ''}>${h(p.title || p.name || p)}</option>`).join('')}
        </select></div>
        <div class="sys-field"><label>Allowed Groups (blank = all company members)</label><input id="tsConGroups" value="${h((draft.allowedGroups || []).join(', '))}" placeholder="engineering, support"></div>
      </div>
      <div class="sys-field"><label>Channel / Repo → Project Map (one per line: key=project)</label><textarea id="tsConProjectMap" class="mono" placeholder="#customer-bugs=web-app&#10;acme/api=backend">${h(projMapStr)}</textarea></div>
      <div class="sys-actions">
        <button type="button" class="sys-btn primary" data-ts-act="save-connector">Save (AES-256-GCM Vault)</button>
        <button type="button" class="sys-btn" data-ts-act="test-connector-draft">Test Connection</button>
        ${draft.id ? `<button type="button" class="sys-btn ghost danger" data-ts-act="delete-connector" data-id="${h(draft.id)}">Delete</button>` : ''}
      </div>
    </div>`;
  }

  function renderConnectorsSubtab() {
    const data = state.connectorsData || { connectors: [], canAdmin: false };
    const list = Array.isArray(data.connectors) ? data.connectors : [];
    const admin = Boolean(data.canAdmin);

    const banner = `<div class="ts-banner">
      <span>Official API / OAuth2 connectors polled once by the Hub into the shared team ledger. All tokens are encrypted at rest (AES-256-GCM, 0600) and masked in every API response.</span>
      ${!admin ? `<span class="ts-badge">Read-only · Admins configure company connectors</span>` : ''}
    </div>`;

    const editorHtml = (admin && state.editingConnector) ? renderConnectorEditor(state.editingConnector) : '';

    const cards = list.map(c => {
      const cur = c.cursor || {};
      const cfg = c.config || {};
      const whUrl = webhookFullUrl(c.kind, c.id);
      const st = cur.lastError ? 'err' : (cur.lastPolledAt ? 'ok' : 'idle');
      const statusStr = cur.lastError ? `Error: ${cur.lastError.slice(0, 70)}` : (cur.lastPolledAt ? `Synced ${ago(cur.lastPolledAt)}` : 'Ready');
      const isRockfrogOAuth = cfg.oauthVia === 'rockfrog_broker';
      return `<div class="ts-card" data-ts-con-id="${h(c.id)}">
        <div class="ts-card-head">
          <span class="ts-card-title"><span class="sys-dot ${h(st)}" style="display:inline-block;margin-right:6px;"></span>${h(c.name)}</span>
          <span style="display:inline-flex;gap:4px;flex-wrap:wrap;align-items:center;">
            ${isRockfrogOAuth ? `<span class="ts-badge env">Rockfrog OAuth</span>` : ''}
            ${cfg.refreshTokenSet ? `<span class="ts-badge">Refresh Token</span>` : ''}
            <span class="ts-badge">${h(c.kind)}</span>
          </span>
        </div>
        <div class="ts-card-meta">
          ${h(statusStr)}${c.defaultProject ? ` · #${h(c.defaultProject)}` : ''}${(c.allowedGroups || []).length ? ` · groups: ${h(c.allowedGroups.join(', '))}` : ''}
        </div>
        ${whUrl ? `<div class="ts-webhook-box" title="Signed inbound webhook URL">
          <span class="ts-webhook-url">${h(whUrl)}</span>
          <button type="button" class="sys-btn ghost sm" data-ts-act="copy-webhook" data-url="${h(whUrl)}">Copy</button>
        </div>` : ''}
        ${admin ? `<div class="sys-actions">
          <button type="button" class="sys-btn sm" data-ts-act="test-connector" data-id="${h(c.id)}">Test</button>
          <button type="button" class="sys-btn sm" data-ts-act="poll-connector" data-id="${h(c.id)}">Sync Now</button>
          ${isRockfrogOAuth ? `<button type="button" class="sys-btn ghost sm" data-ts-act="oauth-connect" data-kind="${h(c.kind)}" data-connector-id="${h(c.id)}">Reconnect</button>` : ''}
          <button type="button" class="sys-btn ghost sm" data-ts-act="edit-connector" data-id="${h(c.id)}">Edit</button>
        </div>` : ''}
      </div>`;
    }).join('');

    let connectSection = '';
    if (admin) {
      const oauthInfo = state.oauthProvidersData;
      const byKind = new Map(((oauthInfo && oauthInfo.providers) || []).map(p => [p.kind, p]));
      const brokerReachable = !oauthInfo || oauthInfo.brokerReachable !== false;
      const brokerStatusText = oauthInfo
        ? (oauthInfo.brokerReachable
            ? `Stateless zero-storage broker (${oauthInfo.brokerUrl}) · tokens encrypted E2E to your Hub`
            : `OAuth broker unreachable (${oauthInfo.brokerUrl}) — use your own OAuth app / tokens below`)
        : 'Stateless zero-storage OAuth · tokens encrypted E2E to your Hub vault';

      const oauthCards = OAUTH_CATALOG.map(spec => {
        const live = byKind.get(spec.kind);
        const available = live ? Boolean(live.available) : true;
        const busy = state.oauthBusyKind === spec.kind;
        const disabled = busy || (oauthInfo && !available);
        const ghToggle = spec.kind === 'github'
          ? `<label class="ts-oauth-opt"><input type="checkbox" data-ts-act="toggle-gh-readonly" ${state.githubReadonlyScope ? 'checked' : ''}> Public repos only (<code>public_repo,read:org</code>)</label>`
          : '';
        return `<div class="ts-oauth-item" data-ts-oauth-kind="${h(spec.kind)}">
          <div class="ts-oauth-item-head">
            <span class="ts-card-title">${h(spec.label)}</span>
            ${oauthInfo && !available ? `<span class="ts-badge">Unavailable</span>` : `<span class="ts-badge env">1-click</span>`}
          </div>
          <div class="ts-oauth-desc">${h((live && live.note) || spec.note)}</div>
          ${ghToggle}
          <div class="sys-actions" style="margin-top:auto;">
            <button type="button" class="sys-btn primary sm" data-ts-act="oauth-connect" data-kind="${h(spec.kind)}"${disabled ? ' disabled' : ''}>
              ${busy ? 'Opening OAuth…' : `Connect with Rockfrog (1-click)`}
            </button>
          </div>
        </div>`;
      }).join('');

      const byoOpen = oauthInfo && !brokerReachable ? ' open' : '';
      connectSection = `<div class="ts-oauth-panel" data-ts-oauth-panel="1">
        <div class="ts-oauth-head">
          <div>
            <div class="ts-oauth-title">Connect with Rockfrog (1-click)</div>
            <div class="ts-oauth-sub">${h(brokerStatusText)}</div>
          </div>
          <span class="ts-badge">Zero-storage · X25519 E2E</span>
        </div>
        <div class="ts-oauth-grid">${oauthCards}</div>
      </div>
      <details class="ts-byo-details" data-ts-byo-details="1"${byoOpen}>
        <summary class="ts-byo-summary">Or bring your own OAuth app / tokens (for strict compliance)</summary>
        <div class="ts-byo-body">
          <div class="ts-oauth-sub" style="margin-bottom:8px;">For strict SOC 2 / enterprise policies where OAuth client credentials stay exclusively on your Hub, or to add Linear &amp; Jira API connectors.</div>
          <div class="sys-add-bar">${CONNECTOR_CATALOG.map(c =>
            `<button type="button" class="sys-btn sm" data-ts-act="new-connector" data-kind="${h(c.kind)}">+ ${h(c.label)}</button>`
          ).join('')}</div>
        </div>
      </details>`;
    }

    return banner + editorHtml
      + (list.length ? `<div class="ts-connector-grid">${cards}</div>` : `<div class="sys-empty">No official company connectors configured yet.</div>`)
      + connectSection;
  }

  function renderSystemEditor(draft) {
    const projects = (state.signalsData && state.signalsData.projects) || [];
    const slackConnectors = ((state.connectorsData && state.connectorsData.connectors) || []).filter(c => c.kind === 'slack');
    const admin = Boolean(state.systemsData && state.systemsData.canAdmin);
    const t0 = (draft.triggers && draft.triggers[0]) || { kind: 'signal', filter: {} };
    const f = t0.filter || {};
    const exec = draft.execution || {};
    const target = exec.executionTarget || { kind: 'project-env' };
    const appr = draft.approvalRouting || {};

    return `<div class="sys-sheet" data-ts-sys-editor="1">
      <div class="sys-sheet-head">
        <span class="sys-sheet-title">${draft.id ? 'Edit Team Automation' : 'New Team Automation'}</span>
        <button type="button" class="sys-btn ghost sm" data-ts-act="cancel-system">Close</button>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>Name</label><input id="tsSysName" value="${h(draft.name || '')}" placeholder="e.g. Triage #customer-bugs"></div>
        <div class="sys-field"><label>Project</label><select id="tsSysProject">
          <option value="">All matching projects</option>
          ${projects.map(p => `<option value="${h(p.name || p)}"${draft.project === (p.name || p) ? ' selected' : ''}>${h(p.title || p.name || p)}</option>`).join('')}
        </select></div>
      </div>
      <div class="sys-field"><label>Instructions (runs in Cloud Project Environment on shared team context)</label><textarea id="tsSysPrompt">${h(draft.prompt || '')}</textarea></div>
      <div class="sys-grid">
        <div class="sys-field"><label>Trigger Sources (comma-separated)</label><input id="tsSysSources" value="${h((f.sources || []).join(', '))}" placeholder="slack, github, linear, email"></div>
        <div class="sys-field"><label>Channels / Repos Filter</label><input id="tsSysChannels" value="${h((f.channels || []).join(', '))}" placeholder="#customer-bugs, acme/api"></div>
        <div class="sys-field"><label>Contains Keywords</label><input id="tsSysContains" value="${h((f.contains || []).join(', '))}" placeholder="CI failed, crash"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>Execution Environment</label><select id="tsSysTargetKind">
          <option value="project-env"${target.kind !== 'local' ? ' selected' : ''}>Standardized Cloud Project Env (Recommended)</option>
          <option value="local"${target.kind === 'local' ? ' selected' : ''}>Hub Local Workspace</option>
        </select></div>
        <div class="sys-field"><label>Access Mode</label><select id="tsSysAccess">
          <option value="look"${exec.accessMode === 'look' ? ' selected' : ''}>Read-only (look)</option>
          <option value="ask"${!exec.accessMode || exec.accessMode === 'ask' ? ' selected' : ''}>Human Approval (ask)</option>
          <option value="full"${exec.accessMode === 'full' ? ' selected' : ''}>Full (clamped to ask on external signals)</option>
        </select></div>
        <div class="sys-field"><label>Slack Approval / Digest Channel</label><input id="tsSysSlackChan" value="${h(appr.slackChannel || '')}" placeholder="#eng-alerts or C012345"></div>
      </div>
      <div class="sys-grid">
        <div class="sys-field"><label>Slack Connector</label><select id="tsSysSlackCon">
          <option value="">Default Slack App</option>
          ${slackConnectors.map(c => `<option value="${h(c.id)}"${appr.slackConnectorId === c.id ? ' selected' : ''}>${h(c.name)}</option>`).join('')}
        </select></div>
        <div class="sys-field"><label>Approver Groups (comma-separated)</label><input id="tsSysApprGroups" value="${h((appr.approverGroups || []).join(', '))}" placeholder="oncall, engineering"></div>
      </div>
      ${admin ? `<details class="sys-more">
        <summary>Admin Override (External Full Access)</summary>
        <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;margin-bottom:8px;">
          <input type="checkbox" id="tsSysAllowExtFull" ${exec.allowExternalFull ? 'checked' : ''}>
          Allow unchecked full access on external signals (audited)
        </label>
        <div class="sys-field"><label>Recorded Admin Justification (required if enabled)</label><input id="tsSysJustification" value="${h(exec.allowExternalFullJustification || '')}" placeholder="Why external triggers may execute full commands in cloud sandbox"></div>
      </details>` : ''}
      <div class="sys-actions">
        <button type="button" class="sys-btn primary" data-ts-act="save-system" data-enable="1">Save &amp; Enable</button>
        <button type="button" class="sys-btn" data-ts-act="save-system" data-enable="0">Save Paused</button>
      </div>
    </div>`;
  }

  function renderSystemsSubtab() {
    const data = state.systemsData || { systems: [], approvals: [], canAdmin: false };
    const systems = Array.isArray(data.systems) ? data.systems : [];
    const pendingApprovals = (Array.isArray(data.approvals) ? data.approvals : []).filter(a => a.status === 'pending');

    const approvalsHtml = pendingApprovals.length ? `<div class="ts-approvals" data-ts-approvals="1">
      <div class="ts-approvals-title">
        <span>Pending Team Approvals (${pendingApprovals.length})</span>
        <span class="ts-badge clamp">Prompt-Injection Guard Active</span>
      </div>
      ${pendingApprovals.map(a => `<div class="ts-approval-item" data-ts-appr-id="${h(a.id)}">
        <div>
          <div style="font-weight:600;font-size:13px;">${h(a.title)}</div>
          <div class="sys-sub">${h(a.actionDescription || a.summary)}${a.project ? ` · #${h(a.project)}` : ''}</div>
        </div>
        ${a.canDecide ? `<div class="sys-actions">
          <button type="button" class="sys-btn primary sm" data-ts-act="decide-approval" data-id="${h(a.id)}" data-decision="approved">Approve</button>
          <button type="button" class="sys-btn ghost danger sm" data-ts-act="decide-approval" data-id="${h(a.id)}" data-decision="denied">Deny</button>
        </div>` : `<span class="ts-badge">Awaiting approver</span>`}
      </div>`).join('')}
    </div>` : '';

    const headBar = `<div class="sys-actions" style="justify-content:space-between;margin-bottom:12px;">
      <span class="sys-sub">Shared automations run inside Standardized Cloud Project Environments with mandatory external-trigger approval clamping.</span>
      <button type="button" class="sys-btn primary sm" data-ts-act="new-system">+ New Team Automation</button>
    </div>`;

    const editorHtml = state.editingSystem ? renderSystemEditor(state.editingSystem) : '';

    if (!systems.length && !editorHtml) {
      return approvalsHtml + headBar + `<div class="sys-empty">No team automations yet. Create one to auto-triage Slack bugs, investigate failing CI, or summarize incidents in a Cloud Project Environment.</div>`;
    }

    const rows = systems.map(sys => {
      const exec = sys.execution || {};
      const targetKind = (exec.executionTarget && exec.executionTarget.kind) || 'project-env';
      const appr = sys.approvalRouting || {};
      const last = sys.lastRun;
      const routeLabel = [appr.slackChannel, (appr.approverGroups || []).join(',')].filter(Boolean).join(' · ') || 'project owner';
      return `<div class="sys-row" data-ts-sys-slug="${h(sys.slug)}">
        <div class="sys-row-main">
          <div class="sys-row-left">
            ${sys.canManage ? `<label class="sys-switch"><input type="checkbox" data-ts-act="toggle-system" data-slug="${h(sys.slug)}" ${sys.enabled ? 'checked' : ''}></label>` : `<span class="sys-dot ${sys.enabled ? 'ok' : ''}"></span>`}
            <div class="sys-row-text">
              <div class="sys-row-title">
                <span>${h(sys.name)}</span>
                ${sys.project ? `<span class="ts-badge">#${h(sys.project)}</span>` : ''}
                <span class="ts-badge env">Cloud Env: ${h(targetKind)}</span>
                ${exec.allowExternalFull
                  ? `<span class="ts-badge override" title="${h(exec.allowExternalFullJustification || '')}">Admin Override: Full</span>`
                  : `<span class="ts-badge clamp">External → Ask</span>`}
              </div>
              <div class="sys-row-sub">${h(sys.summary || '')} · Approvals → ${h(routeLabel)}</div>
            </div>
          </div>
          <div class="sys-row-right">
            ${last ? `<span class="sys-tag">${h(last.status)} · ${h(ago(last.startedAt))}</span>` : '<span class="sys-tag">ready</span>'}
            ${last && last.conversationId ? `<a href="#v2=${encodeURIComponent(last.conversationId)}" class="sys-btn ghost sm">Open Run →</a>` : ''}
            ${sys.canManage ? `<button type="button" class="sys-btn ghost sm" data-ts-act="run-system" data-slug="${h(sys.slug)}">Run</button>
              <button type="button" class="sys-btn ghost sm" data-ts-act="edit-system" data-slug="${h(sys.slug)}">Edit</button>` : ''}
          </div>
        </div>
      </div>`;
    }).join('');

    return approvalsHtml + headBar + editorHtml + `<div class="sys-list">${rows}</div>`;
  }

  function render() {
    if (!state.host) return;
    const sigCount = ((state.signalsData && state.signalsData.items) || []).length;
    const conCount = ((state.connectorsData && state.connectorsData.connectors) || []).length;
    const sysCount = ((state.systemsData && state.systemsData.systems) || []).length;

    state.host.innerHTML = `<div data-team-signals-root="1">
      <div class="ts-subtabs" role="tablist">
        <button type="button" class="ts-subtab${state.subtab === 'team-signals' ? ' active' : ''}" data-ts-tab="team-signals">Team Feed${sigCount ? ` (${sigCount})` : ''}</button>
        <button type="button" class="ts-subtab${state.subtab === 'team-connectors' ? ' active' : ''}" data-ts-tab="team-connectors">Company Connectors${conCount ? ` (${conCount})` : ''}</button>
        <button type="button" class="ts-subtab${state.subtab === 'team-systems' ? ' active' : ''}" data-ts-tab="team-systems">Team Automations${sysCount ? ` (${sysCount})` : ''}</button>
      </div>
      <div>${
        state.loading && !state.signalsData
          ? '<div class="sys-sub">Loading shared company signals…</div>'
          : state.subtab === 'team-connectors' ? renderConnectorsSubtab()
          : state.subtab === 'team-systems' ? renderSystemsSubtab()
          : renderFeedSubtab()
      }</div>
    </div>`;
    bindHostEvents();
  }

  function collectConnectorDraft() {
    const base = state.editingConnector || { kind: 'slack', config: {} };
    const kind = base.kind || 'slack';
    const val = id => (document.getElementById(id) ? document.getElementById(id).value : '');
    const splitCsv = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
    const projectMap = {};
    for (const line of val('tsConProjectMap').split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx > 0) {
        const k = line.slice(0, idx).trim();
        const v = line.slice(idx + 1).trim();
        if (k && v) projectMap[k] = v;
      }
    }
    const config = { ...(base.config || {}), projectMap };
    if (kind === 'slack') {
      config.botToken = val('tsConBotToken');
      config.signingSecret = val('tsConSigningSecret');
      config.channelIds = splitCsv(val('tsConChannels'));
    } else if (kind === 'github') {
      config.token = val('tsConToken');
      config.webhookSecret = val('tsConWebhookSecret');
      config.org = val('tsConOrg').trim();
      config.repos = splitCsv(val('tsConRepos'));
    } else if (kind === 'google_workspace') {
      config.sharedEmail = val('tsConSharedEmail').trim();
      config.clientId = val('tsConClientId').trim();
      config.clientSecret = val('tsConClientSecret');
      config.refreshToken = val('tsConRefreshToken');
      config.calendarIds = splitCsv(val('tsConCalIds'));
    } else if (kind === 'microsoft_365') {
      config.tenantId = val('tsConTenantId').trim();
      config.mailbox = val('tsConMailbox').trim();
      config.clientId = val('tsConClientId').trim();
      config.clientSecret = val('tsConClientSecret');
    } else if (kind === 'linear') {
      config.apiKey = val('tsConApiKey');
      config.webhookSecret = val('tsConWebhookSecret');
      config.teamKeys = splitCsv(val('tsConTeamKeys'));
    } else {
      config.apiBase = val('tsConApiBase').trim();
      config.email = val('tsConEmail').trim();
      config.apiToken = val('tsConApiToken');
      config.webhookSecret = val('tsConWebhookSecret');
    }
    return {
      ...(base.id ? { id: base.id } : {}),
      kind,
      name: val('tsConName').trim() || `${kind} connector`,
      account: val('tsConAccount').trim(),
      defaultProject: val('tsConProject').trim() || null,
      allowedGroups: splitCsv(val('tsConGroups')),
      config,
    };
  }

  function collectSystemDraft(enabled) {
    const base = state.editingSystem || {};
    const val = id => (document.getElementById(id) ? document.getElementById(id).value : '');
    const splitCsv = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);
    const allowExt = Boolean(document.getElementById('tsSysAllowExtFull')?.checked);
    return {
      ...(base.slug ? { slug: base.slug } : {}),
      name: val('tsSysName').trim() || 'Team Automation',
      enabled: Boolean(enabled),
      project: val('tsSysProject').trim() || null,
      prompt: val('tsSysPrompt').trim(),
      triggers: [{
        kind: 'signal',
        filter: {
          sources: splitCsv(val('tsSysSources')),
          channels: splitCsv(val('tsSysChannels')),
          contains: splitCsv(val('tsSysContains')),
        },
      }],
      execution: {
        ...(base.execution || {}),
        accessMode: val('tsSysAccess') || 'ask',
        executionTarget: { kind: val('tsSysTargetKind') || 'project-env' },
        allowExternalFull: allowExt,
        allowExternalFullJustification: allowExt ? val('tsSysJustification').trim() : '',
      },
      approvalRouting: {
        slackConnectorId: val('tsSysSlackCon') || null,
        slackChannel: val('tsSysSlackChan').trim(),
        approverGroups: splitCsv(val('tsSysApprGroups')),
        notifyProjectOwner: true,
      },
      notify: {
        policy: 'noteworthy',
        slackConnectorId: val('tsSysSlackCon') || null,
        slackChannel: val('tsSysSlackChan').trim(),
        notifyProjectOwner: true,
      },
    };
  }

  function bindHostEvents() {
    if (!state.host || state.host.dataset.tsBound === '1') return;
    state.host.dataset.tsBound = '1';

    state.host.addEventListener('input', ev => {
      if (ev.target && ev.target.id === 'tsFilterSearch') {
        state.filterQuery = ev.target.value;
        render();
        const el = document.getElementById('tsFilterSearch');
        if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); }
      }
    });

    state.host.addEventListener('change', async ev => {
      const ghScopeToggle = ev.target.closest('input[data-ts-act="toggle-gh-readonly"]');
      if (ghScopeToggle) {
        state.githubReadonlyScope = Boolean(ghScopeToggle.checked);
        return;
      }
      const toggle = ev.target.closest('input[data-ts-act="toggle-system"]');
      if (toggle) {
        try {
          await post('/api/team-systems/toggle', { slug: toggle.dataset.slug, enabled: toggle.checked });
          await loadAll({ silent: true });
          render();
        } catch (e) { errToast(e.message); toggle.checked = !toggle.checked; }
      }
    });

    state.host.addEventListener('click', async ev => {
      const tabBtn = ev.target.closest('[data-ts-tab]');
      if (tabBtn) {
        state.subtab = tabBtn.dataset.tsTab;
        state.probeResult = null;
        render();
        return;
      }
      const srcBtn = ev.target.closest('[data-ts-src]');
      if (srcBtn) {
        state.filterSource = srcBtn.dataset.tsSrc || '';
        render();
        return;
      }
      const actEl = ev.target.closest('[data-ts-act]');
      if (!actEl) return;
      const act = actEl.dataset.tsAct;
      try {
        if (act === 'toggle-sig') {
          state.expandedSigId = state.expandedSigId === actEl.dataset.id ? null : actEl.dataset.id;
          render();
        } else if (act === 'compact-team-signals') {
          const out = await post('/api/team-signals/compact', {});
          toast(`Compacted ${out.removed || 0} duplicate team signal(s).`);
          await loadAll({ silent: true });
          render();
        } else if (act === 'sig-to-system') {
          const sig = ((state.signalsData && state.signalsData.items) || []).find(x => x.id === actEl.dataset.id);
          state.subtab = 'team-systems';
          state.editingSystem = {
            name: sig ? `Handle ${sig.source} in ${sig.channelOrRepo || sig.account}` : 'New Team Automation',
            project: sig && sig.project ? sig.project : null,
            triggers: [{ kind: 'signal', filter: { sources: sig ? [sig.source] : [], channels: sig && sig.channelOrRepo ? [sig.channelOrRepo] : [] } }],
            execution: { accessMode: 'ask', executionTarget: { kind: 'project-env' } },
            prompt: sig ? `Triage new ${sig.source} events from ${sig.channelOrRepo || sig.account} and summarize findings or propose a fix.` : '',
          };
          render();
        } else if (act === 'oauth-connect') {
          const kind = actEl.dataset.kind || '';
          const connectorId = actEl.dataset.connectorId || '';
          if (!kind) return;
          ensureOAuthMessageListener();
          state.oauthBusyKind = kind;
          render();
          try {
            const res = await post('/api/team/connectors/oauth/start', {
              kind,
              ...(connectorId ? { connectorId } : {}),
              ...(kind === 'github' && state.githubReadonlyScope ? { scopeMode: 'readonly' } : {}),
            });
            const popup = window.open(
              res.authorizeUrl,
              'chattering_rockfrog_oauth',
              'width=620,height=740,menubar=no,toolbar=no,status=no'
            );
            if (!popup) {
              // Popup blocked: seamlessly fall back to full-window redirect.
              window.location.assign(res.authorizeUrl);
            } else {
              // Clear busy state if user closes popup manually without finishing.
              const pollClosed = setInterval(() => {
                if (popup.closed) {
                  clearInterval(pollClosed);
                  if (state.oauthBusyKind === kind) {
                    state.oauthBusyKind = null;
                    render();
                  }
                }
              }, 700);
            }
          } catch (e) {
            state.oauthBusyKind = null;
            render();
            throw e;
          }
        } else if (act === 'new-connector') {
          state.probeResult = null;
          state.editingConnector = { kind: actEl.dataset.kind || 'slack', name: '', account: '', config: {} };
          render();
        } else if (act === 'edit-connector') {
          const c = ((state.connectorsData && state.connectorsData.connectors) || []).find(x => x.id === actEl.dataset.id);
          state.probeResult = null;
          state.editingConnector = c ? JSON.parse(JSON.stringify(c)) : null;
          render();
        } else if (act === 'cancel-connector') {
          state.editingConnector = null;
          state.probeResult = null;
          render();
        } else if (act === 'save-connector') {
          await post('/api/team-connectors', collectConnectorDraft());
          state.editingConnector = null;
          state.probeResult = null;
          toast('Saved company connector');
          await loadAll({ silent: true });
          render();
        } else if (act === 'test-connector-draft') {
          const res = await post('/api/team-connectors/test', collectConnectorDraft());
          state.probeResult = `Connected (${res.result.provider} · ${res.result.account || 'ok'} · ${res.result.ms || 0}ms)`;
          render();
        } else if (act === 'test-connector') {
          const res = await post(`/api/team-connectors/${encodeURIComponent(actEl.dataset.id)}/test`, {});
          toast(`Connected: ${res.result.account || res.result.provider} (${res.result.ms || 0}ms)`);
        } else if (act === 'poll-connector') {
          const res = await post(`/api/team-connectors/${encodeURIComponent(actEl.dataset.id)}/poll`, {});
          toast(`Synced ${res.inserted || 0} new (${res.skipped || 0} deduplicated)`);
          await loadAll({ silent: true });
          render();
        } else if (act === 'delete-connector') {
          await post('/api/team-connectors/delete', { id: actEl.dataset.id });
          state.editingConnector = null;
          toast('Deleted company connector');
          await loadAll({ silent: true });
          render();
        } else if (act === 'copy-webhook') {
          if (navigator.clipboard && actEl.dataset.url) {
            await navigator.clipboard.writeText(actEl.dataset.url);
            toast('Webhook URL copied');
          }
        } else if (act === 'new-system') {
          state.editingSystem = { name: '', triggers: [{ kind: 'signal', filter: {} }], execution: { accessMode: 'ask', executionTarget: { kind: 'project-env' } }, prompt: '' };
          render();
        } else if (act === 'edit-system') {
          const s = ((state.systemsData && state.systemsData.systems) || []).find(x => x.slug === actEl.dataset.slug);
          state.editingSystem = s ? JSON.parse(JSON.stringify(s)) : null;
          render();
        } else if (act === 'cancel-system') {
          state.editingSystem = null;
          render();
        } else if (act === 'save-system') {
          await post('/api/team-systems', collectSystemDraft(actEl.dataset.enable === '1'));
          state.editingSystem = null;
          toast('Saved team automation');
          await loadAll({ silent: true });
          render();
        } else if (act === 'run-system') {
          await post('/api/team-systems/run', { slug: actEl.dataset.slug });
          toast('Team automation triggered in Cloud Project Environment');
          await loadAll({ silent: true });
          render();
        } else if (act === 'decide-approval') {
          await post(`/api/team-systems/approvals/${encodeURIComponent(actEl.dataset.id)}/decide`, {
            decision: actEl.dataset.decision,
          });
          toast(`Approval ${actEl.dataset.decision}`);
          await loadAll({ silent: true });
          render();
        }
      } catch (e) {
        errToast(e.message || String(e));
      }
    });
  }

  async function mount(hostEl, { subtab = 'team-signals', projectFilter = '' } = {}) {
    ensureOAuthMessageListener();
    state.host = hostEl;
    state.subtab = ['team-signals', 'team-connectors', 'team-systems'].includes(subtab) ? subtab : 'team-signals';
    state.projectFilter = projectFilter || '';
    render();
    try {
      await loadAll({ silent: Boolean(state.signalsData) });
      if (state.host === hostEl) render();
    } catch (e) {
      if (state.host === hostEl) {
        hostEl.innerHTML = `<div class="sys-empty">${h(e.message || 'Unable to load team signals')}</div>`;
      }
    }
  }

  let sseTimer = null;
  function changed() {
    if (!state.host || !document.body.contains(state.host) || state.editingConnector || state.editingSystem) return;
    clearTimeout(sseTimer);
    sseTimer = setTimeout(async () => {
      if (!state.host || !document.body.contains(state.host) || state.editingConnector || state.editingSystem) return;
      try {
        await loadAll({ silent: true });
        render();
      } catch {}
    }, 1200);
  }

  window.TeamSignalsUI = {
    renderLaneSwitcherHtml,
    mount,
    changed,
  };
})();
