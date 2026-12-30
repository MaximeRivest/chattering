/* ai-services-ui.js — Settings → AI Services panel (design/123).
   Lets admins switch each auxiliary service (STT, Diarization, TTS, Semantic
   Search) cleanly between Off, Cloud APIs (zero GPU), and Self-Hosted GPU,
   manage masked API keys, and run live connectivity/latency probes. */
(function () {
  'use strict';

  const KINDS = [
    { id: 'stt', title: 'Speech-to-Text', subtitle: 'Dictation, voice commands, and meeting transcripts' },
    { id: 'diarization', title: 'Speaker Diarization', subtitle: 'Who spoke when in meetings + cross-meeting voice prints' },
    { id: 'tts', title: 'Text-to-Speech (Read Aloud)', subtitle: 'Spoken replies and completion announcements' },
    { id: 'semantic', title: 'Semantic Search', subtitle: 'Meaning-based search layered over local FTS5' },
  ];

  const MODE_LABELS = {
    off: 'Off',
    cloud: 'Cloud API',
    gpu: 'Self-Hosted GPU',
  };

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let state = null;
  const drafts = {}; // kind -> { provider, url, baseUrl, model, voice, language, dimensions, apiKey, clearApiKey }
  const probes = {}; // kind -> { busy, ok, status, latencyMs, message }

  function providersForMode(kind, mode) {
    const list = (state && state.catalog && state.catalog[kind]) || [];
    return list.filter(p => p.mode === mode);
  }

  function providerMeta(kind, providerId) {
    const list = (state && state.catalog && state.catalog[kind]) || [];
    return list.find(p => p.id === providerId) || list[0] || { id: 'none', mode: 'off', label: 'Off', description: '', fields: [] };
  }

  function initDraft(kind) {
    const entry = state && state.services && state.services[kind];
    const cfg = (entry && entry.config) || {};
    const res = (entry && entry.resolved) || {};
    const effectiveProvider = res.provider || 'none';
    drafts[kind] = {
      provider: effectiveProvider,
      url: cfg.url || (res.mode === 'gpu' ? (res.url || '') : ''),
      baseUrl: cfg.baseUrl || (res.mode === 'cloud' ? (res.baseUrl || '') : ''),
      model: cfg.model || '',
      voice: cfg.voice || (res.voice || ''),
      language: cfg.language || '',
      dimensions: cfg.dimensions || 0,
      apiKey: '',
      clearApiKey: false,
    };
  }

  function statusInfo(kind) {
    const probe = probes[kind];
    if (probe && probe.busy) return { cls: 'warn', text: 'Testing…' };
    if (probe && probe.status) {
      const label = probe.status === 'ok'
        ? `OK${probe.latencyMs ? ' · ' + probe.latencyMs + ' ms' : ''}`
        : probe.status === 'off' ? 'Off'
        : probe.status === 'warn' ? 'Needs setup' : 'Error';
      return { cls: probe.status === 'off' ? '' : probe.status, text: label };
    }
    const res = state && state.services && state.services[kind] && state.services[kind].resolved;
    if (!res || res.provider === 'none') return { cls: '', text: 'Off' };
    if (res.configured) return { cls: 'ok', text: `${res.mode === 'gpu' ? 'GPU' : 'Cloud'} · Ready` };
    return { cls: 'warn', text: 'Needs setup' };
  }

  function renderFields(kind, draft, meta, resolved, canEdit) {
    const fields = meta.fields || [];
    if (!fields.length) return '';
    const dis = canEdit ? '' : ' disabled';
    const parts = [];

    if (fields.includes('url')) {
      const fromEnv = resolved && resolved.urlSource === 'environment';
      const placeholder = kind === 'stt' ? 'http://gpu-box:8078'
        : kind === 'diarization' ? 'http://gpu-box:8079'
        : kind === 'tts' ? 'http://gpu-box:8880' : 'http://gpu-box:8090';
      parts.push(`<div class="ais-field wide">
        <label for="ais_${kind}_url">Server URL</label>
        <input id="ais_${kind}_url" class="mono" data-kind="${kind}" data-field="url" type="text" value="${escHtml(draft.url)}" placeholder="${placeholder}" spellcheck="false" autocomplete="off"${fromEnv || !canEdit ? ' disabled' : ''}>
        ${fromEnv ? '<small>Pinned by service environment variable.</small>' : '<small>Full http:// or https:// address of your self-hosted GPU service.</small>'}
      </div>`);
    }

    if (fields.includes('baseUrl')) {
      const placeholder = kind === 'stt' ? 'https://api.groq.com/openai/v1'
        : kind === 'tts' ? 'http://gpu-box:8880/v1' : 'https://api.voyageai.com/v1';
      parts.push(`<div class="ais-field wide">
        <label for="ais_${kind}_baseUrl">Endpoint Base URL</label>
        <input id="ais_${kind}_baseUrl" class="mono" data-kind="${kind}" data-field="baseUrl" type="text" value="${escHtml(draft.baseUrl)}" placeholder="${placeholder}" spellcheck="false" autocomplete="off"${dis}>
        <small>OpenAI-compatible base URL (typically ending in <code>/v1</code>).</small>
      </div>`);
    }

    if (fields.includes('apiKey') && canEdit) {
      const mask = (resolved && resolved.apiKeyMask) || { configured: false, hint: '' };
      const src = (resolved && resolved.apiKeySource) || 'none';
      const envName = (resolved && resolved.apiKeyEnvName) || meta.envKey || '';
      const storedMask = state && state.secrets && state.secrets[kind];
      const hasStored = !!(storedMask && storedMask.configured && !draft.clearApiKey);
      let keyNote = 'No API key set.';
      if (draft.clearApiKey) keyNote = 'Stored key will be removed on Save.';
      else if (src === 'store' && mask.configured) keyNote = `Encrypted hub key saved (<code>${escHtml(mask.hint)}</code>).`;
      else if (src === 'env' && mask.configured) keyNote = `Using environment <code>${escHtml(envName)}</code> (<code>${escHtml(mask.hint)}</code>).`;
      else if (envName) keyNote = `No key saved. Enter one below or set <code>${escHtml(envName)}</code>.`;

      parts.push(`<div class="ais-field wide">
        <label for="ais_${kind}_apiKey">API Key</label>
        <div class="ais-key-row">
          <input id="ais_${kind}_apiKey" data-kind="${kind}" data-field="apiKey" type="password" value="${escHtml(draft.apiKey)}" placeholder="${mask.configured && !draft.clearApiKey ? 'Enter new key to replace…' : 'Paste API key…'}" autocomplete="new-password" spellcheck="false">
          ${hasStored ? `<button type="button" data-action="clear-key" data-kind="${kind}">Clear key</button>` : ''}
        </div>
        <small class="ais-key-status">${keyNote}</small>
      </div>`);
    }

    if (fields.includes('model')) {
      parts.push(`<div class="ais-field">
        <label for="ais_${kind}_model">Model</label>
        <input id="ais_${kind}_model" class="mono" data-kind="${kind}" data-field="model" type="text" value="${escHtml(draft.model)}" placeholder="${escHtml(meta.defaultModel || 'default')}" spellcheck="false" autocomplete="off"${dis}>
      </div>`);
    }

    if (fields.includes('voice')) {
      parts.push(`<div class="ais-field">
        <label for="ais_${kind}_voice">Voice</label>
        <input id="ais_${kind}_voice" class="mono" data-kind="${kind}" data-field="voice" type="text" value="${escHtml(draft.voice)}" placeholder="${escHtml(meta.defaultVoice || 'default')}" spellcheck="false" autocomplete="off"${dis}>
      </div>`);
    }

    if (fields.includes('language')) {
      parts.push(`<div class="ais-field">
        <label for="ais_${kind}_language">Language hint (optional)</label>
        <input id="ais_${kind}_language" data-kind="${kind}" data-field="language" type="text" value="${escHtml(draft.language)}" placeholder="auto (e.g. en, fr)" spellcheck="false" autocomplete="off"${dis}>
      </div>`);
    }

    if (fields.includes('dimensions')) {
      parts.push(`<div class="ais-field">
        <label for="ais_${kind}_dimensions">Dimensions (optional)</label>
        <input id="ais_${kind}_dimensions" data-kind="${kind}" data-field="dimensions" type="number" min="0" max="4096" value="${draft.dimensions ? Number(draft.dimensions) : ''}" placeholder="model default (e.g. 512 or 1536)"${dis}>
      </div>`);
    }

    return `<div class="ais-fields">${parts.join('')}</div>`;
  }

  function renderCard(kInfo) {
    const kind = kInfo.id;
    const draft = drafts[kind];
    const resolved = state && state.services && state.services[kind] && state.services[kind].resolved;
    const canEdit = !!(state && state.canEdit);
    const meta = providerMeta(kind, draft.provider);
    const activeMode = meta.mode || 'off';
    const modeProviders = providersForMode(kind, activeMode);
    const st = statusInfo(kind);
    const probe = probes[kind];

    const modesHtml = ['off', 'cloud', 'gpu'].map(m => {
      const list = providersForMode(kind, m);
      if (!list.length) return '';
      const label = (kind === 'diarization' && m === 'cloud') ? 'Provider-Native' : MODE_LABELS[m];
      return `<button type="button" class="ais-mode-btn${activeMode === m ? ' on' : ''}" data-action="mode" data-kind="${kind}" data-mode="${m}"${canEdit ? '' : ' disabled'}>${escHtml(label)}</button>`;
    }).join('');

    const providerSelectHtml = modeProviders.length > 1
      ? `<div class="ais-field">
          <label for="ais_${kind}_provider">Provider</label>
          <select id="ais_${kind}_provider" data-kind="${kind}" data-field="provider"${canEdit ? '' : ' disabled'}>
            ${modeProviders.map(p => `<option value="${escHtml(p.id)}"${p.id === draft.provider ? ' selected' : ''}>${escHtml(p.label)}</option>`).join('')}
          </select>
        </div>`
      : '';

    let extraMeta = '';
    if (kind === 'semantic' && resolved && resolved.provider !== 'none') {
      const sync = state.semanticSync;
      const vs = state.vectorStats;
      const bits = [];
      if (sync) bits.push(`indexed ${sync.synced}/${sync.total} sources`);
      if (vs) bits.push(`${vs.units} local SQLite vectors${vs.dim ? ' (' + vs.dim + ' dims)' : ''}`);
      if (state.semanticNs) bits.push(`namespace “${state.semanticNs}”`);
      if (bits.length) extraMeta = `<div class="ais-meta-bar">${escHtml(bits.join(' · '))}</div>`;
    }

    const probeText = probe
      ? (probe.busy ? 'Checking connectivity…' : probe.message)
      : (resolved && !resolved.configured && resolved.provider !== 'none' ? resolved.reason : '');
    const probeCls = probe ? (probe.busy ? 'warn' : (probe.status === 'off' ? '' : probe.status)) : (resolved && !resolved.configured && resolved.provider !== 'none' ? 'warn' : '');

    return `<section class="ais-card" data-service-card="${kind}">
      <div class="ais-card-head">
        <div class="ais-card-title">
          <h3>${escHtml(kInfo.title)}</h3>
          <small>${escHtml(kInfo.subtitle)}</small>
        </div>
        <span class="ais-pill ${escHtml(st.cls)}">${escHtml(st.text)}</span>
      </div>
      <div class="ais-modes" role="tablist" aria-label="${escHtml(kInfo.title)} mode">${modesHtml}</div>
      <p class="ais-desc">${escHtml(meta.description || '')}</p>
      ${providerSelectHtml}
      ${renderFields(kind, draft, meta, resolved, canEdit)}
      ${extraMeta}
      ${canEdit ? `<div class="ais-actions">
        <button type="button" class="primary" data-action="save" data-kind="${kind}">Save</button>
        <button type="button" data-action="test" data-kind="${kind}">Test</button>
        <span class="ais-probe ${escHtml(probeCls)}">${escHtml(probeText)}</span>
      </div>` : (probeText ? `<div class="ais-probe ${escHtml(probeCls)}">${escHtml(probeText)}</div>` : '')}
    </section>`;
  }

  function renderInto(root) {
    const host = root.querySelector('#aiServicesRoot');
    if (!host) return;
    if (!state) {
      host.innerHTML = '<div class="empty">Loading AI services…</div>';
      return;
    }
    host.innerHTML = `
      <p class="ais-intro">Run Chattering on <b>Day 1 with zero GPUs</b> using standard cloud APIs (OpenAI, Deepgram, ElevenLabs, or any OpenAI-compatible server), plug in your own <b>Self-Hosted GPU stack on Day 30</b> (<code>deploy/gpu-services/</code>), or turn individual services off cleanly. API keys are encrypted at rest (<code>0600</code>) and never sent back to browsers.</p>
      <div class="ais-cards">${KINDS.map(renderCard).join('')}</div>
    `;
    bindEvents(root);
  }

  async function saveKind(root, kind) {
    const d = drafts[kind];
    const payload = {
      kind,
      config: {
        provider: d.provider,
        url: d.url,
        baseUrl: d.baseUrl,
        model: d.model,
        voice: d.voice,
        language: d.language,
        dimensions: Number(d.dimensions) || 0,
      },
      ...(d.apiKey ? { apiKey: d.apiKey } : {}),
      ...(d.clearApiKey ? { clearApiKey: true } : {}),
    };
    const r = await fetch('/api/ai-services', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await r.json();
    if (!r.ok) {
      probes[kind] = { ok: false, status: 'error', message: data.error || 'Save failed' };
      renderInto(root);
      return;
    }
    state = data;
    initDraft(kind);
    probes[kind] = { ok: true, status: data.services[kind].resolved.provider === 'none' ? 'off' : 'ok', message: 'Saved.' };
    if (typeof window.toast === 'function') window.toast('AI service saved');
    if (typeof window.loadSettings === 'function') {
      try { await window.loadSettings(); } catch {}
    }
    renderInto(root);
  }

  async function testKind(root, kind) {
    const d = drafts[kind];
    probes[kind] = { busy: true, message: 'Testing…' };
    renderInto(root);
    try {
      const r = await fetch('/api/ai-services/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind,
          config: {
            provider: d.provider,
            url: d.url,
            baseUrl: d.baseUrl,
            model: d.model,
            voice: d.voice,
            language: d.language,
            dimensions: Number(d.dimensions) || 0,
          },
          ...(d.apiKey ? { apiKey: d.apiKey } : {}),
          ...(d.clearApiKey ? { clearApiKey: true } : {}),
        }),
      });
      const res = await r.json();
      if (!r.ok) {
        probes[kind] = { ok: false, status: 'error', message: res.error || ('HTTP ' + r.status) };
      } else {
        probes[kind] = res;
      }
    } catch (e) {
      probes[kind] = { ok: false, status: 'error', message: e.message || 'Probe failed' };
    }
    renderInto(root);
  }

  function bindEvents(root) {
    const host = root.querySelector('#aiServicesRoot');
    if (!host) return;

    host.querySelectorAll('[data-action="mode"]').forEach(btn => {
      btn.onclick = () => {
        const kind = btn.dataset.kind;
        const mode = btn.dataset.mode;
        const list = providersForMode(kind, mode);
        if (!list.length) return;
        const curMeta = providerMeta(kind, drafts[kind].provider);
        if (curMeta.mode !== mode) {
          drafts[kind].provider = list[0].id;
          delete probes[kind];
          renderInto(root);
        }
      };
    });

    host.querySelectorAll('[data-field]').forEach(el => {
      const handler = () => {
        const kind = el.dataset.kind;
        const field = el.dataset.field;
        if (!drafts[kind]) return;
        drafts[kind][field] = el.value;
        if (field === 'apiKey' && el.value.trim()) drafts[kind].clearApiKey = false;
        if (field === 'provider') {
          delete probes[kind];
          renderInto(root);
        }
      };
      el.oninput = handler;
      el.onchange = handler;
    });

    host.querySelectorAll('[data-action="clear-key"]').forEach(btn => {
      btn.onclick = () => {
        const kind = btn.dataset.kind;
        drafts[kind].apiKey = '';
        drafts[kind].clearApiKey = true;
        renderInto(root);
      };
    });

    host.querySelectorAll('[data-action="save"]').forEach(btn => {
      btn.onclick = () => { saveKind(root, btn.dataset.kind); };
    });

    host.querySelectorAll('[data-action="test"]').forEach(btn => {
      btn.onclick = () => { testKind(root, btn.dataset.kind); };
    });
  }

  function paneHtml() {
    return `<h2>AI services</h2>
      <p class="lead">Speech-to-text, speaker diarization, read-aloud, and semantic search — cloud APIs or self-hosted GPUs.</p>
      <div class="ais-wrap" id="aiServicesRoot"><div class="empty">Loading AI services…</div></div>`;
  }

  async function bindPane(root) {
    if (state) renderInto(root);
    try {
      const r = await fetch('/api/ai-services');
      if (!r.ok) throw new Error('HTTP ' + r.status);
      state = await r.json();
      for (const k of KINDS) initDraft(k.id);
      if (root && root.isConnected) renderInto(root);
    } catch (e) {
      const host = root && root.isConnected ? root.querySelector('#aiServicesRoot') : null;
      if (host && !state) host.innerHTML = `<div class="ais-probe error">Could not load AI services (${escHtml(e.message)}).</div>`;
    }
  }

  window.AiServicesUI = { paneHtml, bindPane };
})();
