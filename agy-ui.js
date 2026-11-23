/* Antigravity (`agy`) in Chattering's native compose box: model family picker,
   reasoning effort picker (Shift+Tab cycles low / medium / high / xhigh),
   execution mode / access picker (full, accept-edits, plan, look), live 5h &
   weekly quota readout from Antigravity itself (/api/agy/menus), and 1-click
   handoff to/from Antigravity's own interactive terminal program. */
'use strict';
(function () {
  const menuCache = new Map(); // key or 'cwd:' + folder → { at, promise }

  function menusFor(scope) {
    const hit = menuCache.get(scope);
    if (hit && Date.now() - hit.at < 30000) return hit.promise;
    const url = scope.startsWith('cwd:')
      ? '/api/agy/menus?cwd=' + encodeURIComponent(scope.slice(4))
      : '/api/agy/menus?id=' + encodeURIComponent(scope);
    const promise = fetch(url).then(r => r.json()).then(out => {
      if (out.error) throw new Error(out.error);
      return out;
    });
    promise.catch(() => menuCache.delete(scope));
    menuCache.set(scope, { at: Date.now(), promise });
    return promise;
  }

  const isAgy = () => !!(current && String(current.source || '').split('@')[0] === 'agy');
  const isDraft = () => !!(current && current.draft);
  const scopeOf = () => isDraft() ? 'cwd:' + ((draftState && draftState.d.folder) || '') : current.key;

  const unlisted = id => ({
    id,
    displayName: id,
    description: 'this conversation’s model; Antigravity no longer lists it',
    efforts: [],
    unlisted: true,
  });

  function findFamily(models, rawId) {
    if (!rawId) return null;
    const clean = String(rawId).trim();
    let hit = models.find(m => m.id === clean);
    if (hit) return { model: hit, effort: null };
    for (const m of models) {
      const v = (m.efforts || []).find(e => e.modelId === clean);
      if (v) return { model: m, effort: v.effort };
    }
    return null;
  }

  function choices(menus) {
    const d = isDraft() && draftState ? draftState.d : null;
    const picked = (current.selectedModels || []).find(m => m.provider === 'agy');
    const prefs = (!d && current.agyPrefs) || {};
    const models = (menus && menus.models) || [];
    const ownId = (picked && picked.modelId) || prefs.model || null;

    const found = findFamily(models, ownId);
    let model = found ? found.model : null;
    if (!model && ownId) model = unlisted(ownId);
    model = model || models.find(m => m.isDefault) || models[0] || null;

    const effort = (d ? d.thinking : prefs.effort)
      || (found && found.effort)
      || thinkLevels.get(activeRel)
      || (model && model.defaultEffort)
      || null;
    const access = (d ? d.access : prefs.access) || 'full';
    return { model, effort, access };
  }

  function popup(anchor, rows, { title, onPick }) {
    if (window.CodexUI && CodexUI.popup) return CodexUI.popup(anchor, rows, { title, onPick });
    document.querySelectorAll('.mpick').forEach(el => el.remove());
    const pop = document.createElement('div');
    pop.className = 'mpick codex-pick';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', title);
    pop.innerHTML = `<div class="mp-list">${rows.map((r, i) => `<button type="button" role="menuitemradio" aria-checked="${!!r.on}" class="mp-row${r.on ? ' on' : ''}" data-i="${i}"><span class="mp-check">${r.on ? '✓' : ''}</span><b>${esc(r.label)}</b><span>${esc(r.description || '')}</span></button>`).join('')}</div><div class="mp-foot"><span class="hint">${esc(title)}</span></div>`;
    document.body.appendChild(pop);
    const rect = anchor.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(rect.left, innerWidth - pop.offsetWidth - 8)) + 'px';
    pop.style.top = Math.max(8, Math.min(rect.top - pop.offsetHeight - 8, innerHeight - pop.offsetHeight - 8)) + 'px';
    const close = () => { pop.remove(); document.removeEventListener('click', outside, true); document.removeEventListener('keydown', keys, true); anchor.focus(); };
    const outside = e => { if (!pop.contains(e.target) && e.target !== anchor) close(); };
    const keys = e => {
      const buttons = [...pop.querySelectorAll('.mp-row')];
      const at = buttons.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); buttons[(at + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus(); }
    };
    setTimeout(() => document.addEventListener('click', outside, true));
    document.addEventListener('keydown', keys, true);
    pop.querySelectorAll('.mp-row').forEach(b => b.onclick = () => { close(); onPick(rows[Number(b.dataset.i)]); });
    (pop.querySelector('.mp-row.on') || pop.querySelector('.mp-row'))?.focus();
  }

  function redrawStrip() {
    const host = $('modelStrip');
    if (host) renderModelStrip(host);
  }

  let usageLine = '';
  function paintLimits(menus) {
    const next = (menus && menus.usage && menus.usage.text) || 'on your Antigravity plan';
    if (next === usageLine) return;
    usageLine = next;
    if (typeof refreshCtxMeter === 'function' && current && !current.draft) refreshCtxMeter(current);
  }
  const usageText = () => usageLine || 'on your Antigravity plan';

  function paintAccess(access, menus) {
    const btn = $('agyAccess');
    if (!btn) return;
    const row = ((menus && menus.access) || []).find(a => a.id === access);
    btn.hidden = false;
    btn.textContent = access === 'full' ? 'full access'
      : access === 'accept-edits' ? 'accept edits'
      : access === 'plan' ? 'plan mode'
      : 'look only';
    btn.title = 'Antigravity mode: ' + (row ? row.label : access) + '. Click to change.';
    btn.onclick = e => pickAccess(e.currentTarget);
  }

  async function renderModelStrip(host) {
    const run = $('agentRun');
    if (run && !run.disabled) {
      run.textContent = 'send';
      run.title = 'Send to Antigravity (ctrl+enter). Streams live with Antigravity’s own tools, skills, hooks and your Google plan.';
    }
    host.innerHTML = '<button type="button" id="modelPick" class="model-pick" title="Antigravity model">◇ <span class="mname">…</span> ▾</button>';
    const key = activeRel;
    let menus;
    try { menus = await menusFor(scopeOf()); }
    catch (e) {
      if (activeRel !== key) return;
      host.innerHTML = `<span class="codex-missing" title="${esc(e.message)}">Antigravity unavailable</span>`;
      if (run) { run.disabled = true; run.title = e.message; }
      return;
    }
    if (activeRel !== key || !host.isConnected) return;
    const c = choices(menus);
    host.innerHTML = `<button type="button" id="modelPick" class="model-pick" title="${esc('Runs in Antigravity, with its skills, subagents, hooks and your plan. Model: ' + (c.model ? c.model.displayName + (c.model.description ? ' — ' + c.model.description : '') : 'Antigravity default') + '\nClick to change (alt+m).')}">◇ <span class="mname"><span class="mharness">Antigravity · </span>${esc(c.model ? c.model.displayName : 'default')}</span> ▾</button>`;
    $('modelPick').onclick = e => pickModel(e.currentTarget);
    paintAccess(c.access, menus);
    paintLimits(menus);
    if (c.effort && !thinkLevels.get(key)) {
      thinkLevels.set(key, c.effort);
      paintThinkBtn();
    }
  }

  async function savePrefs(patch) {
    const key = activeRel;
    const out = await postJsonMethod('/api/agy/prefs', 'PUT', { id: key, ...patch });
    if (out.error) { errToast(out.error); return false; }
    if (current && current.key === key) current.agyPrefs = out.prefs;
    return true;
  }

  async function pickModel(anchor) {
    const key = activeRel;
    const menus = await menusFor(scopeOf()).catch(e => { errToast(e.message); return null; });
    if (!menus || activeRel !== key) return;
    const c = choices(menus);
    popup(anchor, menus.models.map(m => ({
      value: m.id,
      label: m.displayName,
      description: m.description,
      on: c.model && c.model.id === m.id,
    })), {
      title: 'Antigravity model family for the next message. Pick reasoning depth beside it (Shift+Tab).',
      onPick: async row => {
        const list = [{ provider: 'agy', modelId: row.value }];
        if (isDraft()) draftSetModels(list);
        else if (await savePrefs({ model: row.value })) current.selectedModels = list;
        const m = menus.models.find(x => x.id === row.value);
        const lvl = thinkLevels.get(key);
        if (m && m.efforts && m.efforts.length && lvl && !m.efforts.some(e => e.effort === lvl)) {
          thinkLevels.set(key, m.defaultEffort);
          if (isDraft()) { draftState.d.thinking = m.defaultEffort; saveDraft(draftState.d); }
          else await savePrefs({ effort: m.defaultEffort });
          toast('reasoning: ' + m.defaultEffort + ' (' + m.displayName + ' has no “' + lvl + '”)');
        }
        redrawStrip();
        paintThinkBtn();
      },
    });
  }

  async function effortsNow() {
    const menus = await menusFor(scopeOf());
    const c = choices(menus);
    return { levels: (c.model && c.model.efforts) || [], current: thinkLevels.get(activeRel) || c.effort, model: c.model };
  }

  async function setEffort(level) {
    const key = activeRel;
    if (isDraft()) { draftState.d.thinking = level; saveDraft(draftState.d); }
    else if (!await savePrefs({ effort: level })) return;
    thinkLevels.set(key, level);
    if (activeRel === key) paintThinkBtn();
  }

  async function pickEffort(anchor) {
    const { levels, current: lvl, model } = await effortsNow().catch(e => { errToast(e.message); return {}; });
    if (!levels || !levels.length) return toast('No distinct reasoning levels listed for ' + (model ? model.displayName : 'this model') + '.');
    popup(anchor, levels.map(e => ({ value: e.effort, label: e.effort, description: e.description, on: e.effort === lvl })), {
      title: 'How hard ' + (model ? model.displayName : 'Antigravity') + ' thinks on the next message. Shift+Tab cycles.',
      onPick: row => setEffort(row.value),
    });
  }

  async function cycleEffort() {
    const { levels, current: lvl } = await effortsNow().catch(() => ({}));
    if (!levels || !levels.length) return;
    const i = levels.findIndex(e => e.effort === lvl);
    const next = levels[(i + 1) % levels.length].effort;
    await setEffort(next);
    toast('reasoning: ' + next);
  }

  async function pickAccess(anchor) {
    const menus = await menusFor(scopeOf()).catch(e => { errToast(e.message); return null; });
    if (!menus) return;
    const c = choices(menus);
    popup(anchor, (menus.access || []).map(a => ({
      value: a.id,
      label: a.label,
      on: a.id === c.access,
      description: a.id === 'plan' ? 'researches and writes a plan in brain/<id>/ before editing'
        : a.id === 'look' ? 'read-only bubblewrap wall'
        : a.id === 'accept-edits' ? 'auto-allows workspace edits; commands follow your rules'
        : 'auto-approves tools without stopping',
    })), {
      title: 'How Antigravity runs tools in this conversation.',
      onPick: async row => {
        if (isDraft()) { draftState.d.access = row.value; saveDraft(draftState.d); }
        else if (!await savePrefs({ access: row.value })) return;
        paintAccess(row.value, menus);
      },
    });
  }

  async function openInAgy() {
    const key = activeRel;
    const out = await postJson('/api/agy/open-terminal', { id: key });
    if (out.error) return errToast(out.error);
    toast('opened in an Antigravity terminal');
  }

  window.AgyUI = {
    isAgy,
    menusFor,
    popup,
    unlisted,
    usageText,
    renderModelStrip,
    pickModel,
    pickEffort,
    cycleEffort,
    setEffort,
    pickAccess,
    openInAgy,
    forget: () => menuCache.clear(),
  };
})();
