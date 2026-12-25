// Two-state Bottom Live Strip & Glass Wall for Chattering v2 — bringing Classic
// Chattering's calm, zero-jump live monitor (`#liveStrip` + `#lsFull` + `StreamingTool`)
// to ALL 5 harnesses (Pi, Antigravity, Claude Code, Codex, Muse).
//
//   Folded: one quiet pulsing line above the composer:
//     - Active run: `3 steps · ⚙ bash · 6s — <last 70 chars>` + `abort`
//     - Waiting for first word: `◌ waiting for the model · 2m05s · no word yet` + `ask again` + `abort`
//     - Waiting on delegated workers: `↳ 2 delegated running · 1 done — waiting for their results`
//   Open: click the line to grow the append-only Glass Wall (`max-height: 65vh`)
//     above the composer, showing full live thinking, StreamingTool live diffs
//     and `$ Command` / `Output` cards, and a `⤓ live` jump chip if scrolled up.

import { api } from './state.js';
import { esc, renderMarkdown, renderDiffHtml } from './markdown.js';

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;

function askAgainThresholdMs() {
  return typeof window !== 'undefined' && Number(window.__chatteringV2AskAgainMs) > 0
    ? Number(window.__chatteringV2AskAgainMs)
    : DEFAULT_ASK_AGAIN_MS;
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's';
}

function setLiveText(el, str) {
  if (!el) return;
  if (el._t === str) return;
  el._t = str;
  el.textContent = str;
}

function isEinkMode() {
  if (typeof document === 'undefined') return false;
  const r = document.documentElement;
  return r.dataset.theme === 'eink' || r.dataset.themeMode === 'binary';
}

function extractRawArgs(b) {
  if (typeof b.rawArgs === 'string') return b.rawArgs;
  if (b.args && typeof b.args === 'object') {
    try { return JSON.stringify(b.args, null, 2); } catch {}
  }
  return typeof b.args === 'string' ? b.args : '';
}

function toolStartMs(b, fallbackMs, toolStartMap) {
  const key = b.callId || b.name || '';
  if (b.startedAt) {
    const parsed = typeof b.startedAt === 'number' ? b.startedAt : Date.parse(b.startedAt);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (!toolStartMap.has(key)) toolStartMap.set(key, fallbackMs || Date.now());
  return toolStartMap.get(key);
}

function formatLiveSnippet(raw, isMarkdown = false, maxLen = 72) {
  let s = String(raw || '');
  if (typeof window !== 'undefined' && window.StreamingTool && typeof window.StreamingTool.cleanOutput === 'function') {
    s = window.StreamingTool.cleanOutput(s);
  }
  if (isMarkdown) {
    // Work on a bounded tail so long streaming answers stay O(1).
    if (s.length > 400) s = s.slice(-400);
    s = s
      .replace(/^[ \t]*(?:`{3,}|~{3,})\S*[ \t]*$/gm, ' ')
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
      .replace(/^[ \t]*#{1,6}\s+/gm, '')
      .replace(/^[ \t]*>\s?/gm, '')
      .replace(/\*\*|__|~~/g, '')
      .replace(/`+/g, '');
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.length - maxLen;
  let tail = s.slice(cut);
  // Avoid starting the tail slice mid-word.
  if (cut > 0 && !/\s/.test(s[cut - 1])) {
    const sp = tail.indexOf(' ');
    if (sp > 0 && sp < 24) tail = tail.slice(sp + 1);
  }
  return tail.trim();
}

function summarizeRunningNode(node, now, toolStartMap) {
  const blocks = Array.isArray(node.blocks) ? node.blocks : [];
  const startedMs = node.createdAt ? Date.parse(node.createdAt) : now;
  const waitMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0;

  let doneSteps = 0;
  let activeTool = null;
  let activeSubagent = null;
  let lastThink = null;
  let lastText = null;
  for (const b of blocks) {
    if (!b) continue;
    if (b.kind === 'tool') {
      if (b.done) doneSteps++;
      else activeTool = b;
      if (Array.isArray(b.subagents)) {
        for (const s of b.subagents) {
          if (s && s.status === 'running') activeSubagent = s;
        }
      }
    } else if (b.kind === 'thinking' && b.text) {
      lastThink = b;
    } else if (b.kind === 'text' && b.text) {
      lastText = b;
    }
  }
  // Completed thinking before any tool/text counts as a finished step.
  if (lastThink && (activeTool || doneSteps > 0 || (lastText && lastText.text))) {
    doneSteps++;
  }

  let nowStr = '';
  let water = '';
  let waterIsMarkdown = false;
  let waitingFirstWord = false;
  let askAgainDue = false;

  const latest = blocks[blocks.length - 1];
  if (latest?.kind === 'retry') {
    nowStr = latest.text;
  } else if (activeTool) {
    const t0 = toolStartMs(activeTool, now, toolStartMap);
    const elap = fmtElapsed(Math.max(0, now - t0));
    const nm = String(activeTool.name || 'tool').replace(/^mcp__chattering__/, '');
    nowStr = `⚙ ${nm} · ${elap}`;
    water = activeTool.output || activeTool.summary || extractRawArgs(activeTool);
  } else if (activeSubagent) {
    const sc = Number(activeSubagent.stepCount || (Array.isArray(activeSubagent.steps) ? activeSubagent.steps.length : 0));
    const stepPart = sc > 0 ? ` · ${sc} ${sc === 1 ? 'step' : 'steps'}` : '';
    const modelPart = activeSubagent.model ? ` (${activeSubagent.model})` : '';
    nowStr = `⇄ ${activeSubagent.title || activeSubagent.role || 'Subagent'}${modelPart}${stepPart}`;
    const latestStep = Array.isArray(activeSubagent.steps) && activeSubagent.steps.length
      ? activeSubagent.steps[activeSubagent.steps.length - 1]
      : '';
    water = String(activeSubagent.summary || activeSubagent.text || latestStep || 'running in background…');
    waterIsMarkdown = true;
  } else if (lastText && lastText.text && lastText.text.trim()) {
    nowStr = `█ writing · ${lastText.text.length} chars`;
    water = lastText.text;
    waterIsMarkdown = true;
  } else if (lastThink && lastThink.text && lastThink.text.trim()) {
    nowStr = `◌ thinking · ${lastThink.text.length} chars`;
    water = lastThink.text;
    waterIsMarkdown = true;
  } else if (doneSteps > 0) {
    nowStr = '◌ thinking…';
  } else {
    waitingFirstWord = true;
    askAgainDue = waitMs >= askAgainThresholdMs();
    nowStr = `◌ waiting for the model · ${fmtElapsed(waitMs)}${askAgainDue ? ' · no word yet' : ''}`;
  }

  if (water) {
    water = formatLiveSnippet(water, waterIsMarkdown, 72);
  }

  const prefix = doneSteps > 0 ? `${doneSteps} ${doneSteps === 1 ? 'step' : 'steps'} · ` : '';
  const summaryText = prefix + nowStr + (water ? ` — ${water}` : '');

  return { summaryText, waitingFirstWord, askAgainDue, stepCount: blocks.length };
}

function renderFallbackToolPreview(previewEl, b) {
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const nm = String(b.name || '').toLowerCase();
  const raw = extractRawArgs(b);
  const status = b.done ? (b.isError ? 'Failed' : nm === 'bash' || nm === 'run_command' ? 'Finished' : 'Applied') : (nm === 'bash' || nm === 'run_command' ? 'Running…' : 'Applying…');
  if (nm === 'bash' || nm === 'run_command' || args.command || args.CommandLine) {
    const cmd = args.command || args.CommandLine || b.summary || '';
    previewEl.className = 'st-preview st-shell';
    const sig = `bash:${status}:${cmd}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      previewEl.innerHTML = `
        <div class="st-title">Shell command · ${esc(status)}</div>
        <div class="st-parts"><section><div class="st-label">$ Command</div><pre class="st-old">${esc(cmd)}</pre></section></div>
        ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
      `;
    }
    return true;
  }
  const filePath = args.path || args.file_path || args.Path || args.TargetFile || args.AbsolutePath || '';
  const oldStr = args.oldText ?? args.old_string ?? args.Target ?? args.TargetContent ?? null;
  const newStr = args.newText ?? args.new_string ?? args.Replacement ?? args.ReplacementContent ?? null;
  let diffText = typeof b.diff === 'string' && b.diff ? b.diff : '';
  if (!diffText && typeof oldStr === 'string' && typeof newStr === 'string') {
    diffText = [
      ...oldStr.split('\n').slice(0, 60).map(l => '-' + l),
      ...newStr.split('\n').slice(0, 60).map(l => '+' + l),
    ].join('\n');
  } else if (!diffText && Array.isArray(args.edits) && args.edits.length) {
    diffText = args.edits.map(e => [
      ...String((e && e.oldText) || '').split('\n').slice(0, 30).map(l => '-' + l),
      ...String((e && e.newText) || '').split('\n').slice(0, 30).map(l => '+' + l),
    ].join('\n')).join('\n');
  }
  if (diffText) {
    previewEl.className = 'st-preview';
    const sig = `edit:${status}:${filePath}:${diffText.length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      const verb = nm.includes('write') || nm === 'create_file' ? 'Writing' : 'Editing';
      previewEl.innerHTML = `
        <div class="st-title">${verb} ${esc(filePath || 'file')} · ${esc(status)}</div>
        <div class="st-parts"><section><div class="st-label">Diff</div><div class="st-diff-wrap">${renderDiffHtml(diffText)}</div></section></div>
        ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
      `;
    }
    return false;
  }
  previewEl.className = 'st-preview';
  const sig = `other:${status}:${filePath || b.summary || ''}:${raw.length}`;
  if (previewEl._sig !== sig) {
    previewEl._sig = sig;
    previewEl.innerHTML = `
      ${filePath || b.summary ? `<div class="st-title">${esc(filePath || b.summary)} · ${esc(status)}</div>` : ''}
      ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
    `;
  }
  return false;
}

export class LiveStripController {
  constructor(hostEl, store, {
    getDelegations = null,
    onJumpToDelegation = null,
    onToast = null,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.getDelegations = getDelegations;
    this.onJumpToDelegation = onJumpToDelegation;
    this.onToast = onToast || (() => {});

    this.open = false;
    this.convId = null;
    this.frozenNodeId = null;
    this.lastRunNodeId = null;
    this.toolStarts = new Map();
    this._lastPaintAt = 0;

    this._renderShell();
    this._bindEvents();
  }

  _renderShell() {
    this.hostEl.innerHTML = `
      <div class="live-strip v2-live-strip" data-v2-live-strip hidden>
        <div class="ls-full v2-ls-full" data-v2-ls-full hidden>
          <div class="ls-blocks ls-flow v2-ls-blocks" data-v2-ls-blocks>
            <button type="button" class="v2-ls-wall-hdr" data-v2-ls-wall-hdr hidden title="Close the live stream">
              <span class="tg-count" data-v2-ls-wall-count></span>
              <span class="tg-detail" data-v2-ls-wall-detail></span>
            </button>
          </div>
          <button type="button" class="ls-livechip v2-ls-livechip" data-v2-ls-chip hidden>⤓ live</button>
        </div>
        <div class="ls-row v2-ls-row">
          <button type="button" class="ls-line v2-ls-line" data-v2-ls-line aria-expanded="false" title="Open the full live stream of this run">
            <span data-v2-ls-sum></span>
          </button>
          <button type="button" class="ls-abort ls-again v2-ls-again" data-v2-ls-again hidden title="No word from the model yet. Ask the same question again on a fresh attempt.">ask again</button>
          <button type="button" class="ls-abort v2-ls-abort" data-v2-ls-abort hidden title="Stop this run. What already landed stays saved.">abort</button>
        </div>
      </div>
    `;
    this.el = {
      root: this.hostEl.querySelector('[data-v2-live-strip]'),
      full: this.hostEl.querySelector('[data-v2-ls-full]'),
      blocks: this.hostEl.querySelector('[data-v2-ls-blocks]'),
      wallHdr: this.hostEl.querySelector('[data-v2-ls-wall-hdr]'),
      wallCount: this.hostEl.querySelector('[data-v2-ls-wall-count]'),
      wallDetail: this.hostEl.querySelector('[data-v2-ls-wall-detail]'),
      chip: this.hostEl.querySelector('[data-v2-ls-chip]'),
      line: this.hostEl.querySelector('[data-v2-ls-line]'),
      sum: this.hostEl.querySelector('[data-v2-ls-sum]'),
      again: this.hostEl.querySelector('[data-v2-ls-again]'),
      abort: this.hostEl.querySelector('[data-v2-ls-abort]'),
    };
  }

  _bindEvents() {
    this.el.blocks.addEventListener('scroll', () => {
      const h = this.el.blocks;
      this.el.chip.hidden = h.scrollHeight - h.scrollTop - h.clientHeight < 40;
    });
    this.el.chip.addEventListener('click', () => {
      this.el.blocks.scrollTop = this.el.blocks.scrollHeight;
      this.el.chip.hidden = true;
    });
    if (this.el.wallHdr) {
      this.el.wallHdr.addEventListener('click', () => {
        this.open = false;
        this.frozenNodeId = null;
        this.sync({ force: true });
      });
    }
    this.el.line.addEventListener('click', () => {
      if (this._mode === 'delegated') {
        if (typeof this.onJumpToDelegation === 'function') this.onJumpToDelegation();
        return;
      }
      if (this._mode === 'frozen') {
        this.open = false;
        this.frozenNodeId = null;
        this.sync({ force: true });
        return;
      }
      this.open = !this.open;
      this.sync({ force: true });
      if (this.open) {
        this.el.blocks.scrollTop = this.el.blocks.scrollHeight;
      }
    });
    this.el.again.addEventListener('click', async () => {
      const convId = this.store.activeConvId;
      const nodeId = this.el.again.dataset.nodeId;
      if (!convId || !nodeId) return;
      this.el.again.disabled = true;
      this.el.again.textContent = 'asking again…';
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(convId)}/ask-again`, {
          method: 'POST',
          body: { nodeId },
        });
        this.onToast('Asked again on a fresh attempt.');
      } catch (err) {
        this.onToast(err && err.message ? err.message : 'Could not ask again.');
        this.el.again.disabled = false;
        this.el.again.textContent = 'ask again';
      }
    });
    this.el.abort.addEventListener('click', async () => {
      const convId = this.store.activeConvId;
      if (!convId) return;
      this.el.abort.disabled = true;
      this.el.abort.textContent = 'aborting…';
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(convId)}/stop`, { method: 'POST', body: {} });
      } catch (err) {
        this.onToast(err && err.message ? err.message : 'Could not stop run.');
      } finally {
        this.el.abort.disabled = false;
        this.el.abort.textContent = 'abort';
      }
    });
  }

  close() {
    this.open = false;
    this.frozenNodeId = null;
    this.lastRunNodeId = null;
    this.toolStarts.clear();
    if (this.el && this.el.root) this.el.root.hidden = true;
  }

  _findRunningNode() {
    const path = this.store.getActivePath();
    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n && n.kind === 'assistant' && n.status === 'running') return n;
    }
    for (const n of this.store.nodes.values()) {
      if (n && n.kind === 'assistant' && n.status === 'running') return n;
    }
    return null;
  }

  _renderGlassWall(node, now) {
    const host = this.el.blocks;
    if (host._nodeId !== node.id) {
      for (const child of Array.from(host.children)) {
        if (child !== this.el.wallHdr) child.remove();
      }
      host._nodeId = node.id;
      host.scrollTop = 0;
      this.el.chip.hidden = true;
    }
    const blocks = Array.isArray(node.blocks) && node.blocks.length
      ? node.blocks
      : (node.text ? [{ kind: 'text', text: node.text }] : []);

    // Sticky Classic step-group header at the top of the Glass Wall (`⌄ ◌ 4 steps · thinking · read · edit · bash`)
    const workBlocks = blocks.filter(b => b && (b.kind === 'tool' || (b.kind === 'thinking' && b.text)));
    if (this.el.wallHdr) {
      if (workBlocks.length) {
        const names = [...new Set(workBlocks.map(b => b.kind === 'tool' ? String(b.name || 'tool').replace(/^mcp__chattering__/, '') : 'thinking'))];
        const working = node.status === 'running' && workBlocks.some(b => b.kind === 'tool' ? !b.done : true);
        this.el.wallHdr.hidden = false;
        setLiveText(this.el.wallCount, `${working ? '◌ ' : ''}${workBlocks.length} ${workBlocks.length === 1 ? 'step' : 'steps'}`);
        setLiveText(this.el.wallDetail, names.join(' · '));
      } else {
        this.el.wallHdr.hidden = true;
      }
    }

    const pin = host.scrollHeight - host.scrollTop - host.clientHeight < 44;

    const wantedIds = new Set();
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (!b) continue;
      if (b.kind === 'thinking' && !b.text) continue;
      if (b.kind === 'text' && !String(b.text || '').trim()) continue;
      const bid = `${b.kind}:${b.callId || i}`;
      wantedIds.add(bid);

      let row = host.querySelector(`[data-blk="${CSS.escape(bid)}"]`);
      if (!row) {
        row = document.createElement('div');
        row.className = 'ls-b';
        row.dataset.blk = bid;
        if (b.kind === 'tool') {
          row.innerHTML = '<div class="ls-b-head"></div><div class="st-preview"></div><div class="st-output-label" hidden>Output</div><pre class="ls-out"></pre>';
        } else if (b.kind === 'thinking') {
          row.innerHTML = '<div class="ls-b-head"></div><pre class="ls-think"></pre>';
        } else {
          row.innerHTML = '<div class="ls-text md md-body"></div>';
        }
        host.appendChild(row);
      }

      if (b.kind === 'tool') {
        const head = row.querySelector('.ls-b-head');
        const t0 = toolStartMs(b, now, this.toolStarts);
        const phase = b.done
          ? (b.isError ? '✗ failed' : '✓ done')
          : `● running · ${fmtElapsed(Math.max(0, now - t0))}`;
        const nm = String(b.name || 'tool').replace(/^mcp__chattering__/, '');
        setLiveText(head, `⚙ ${nm} · ${phase}`);

        const previewEl = row.querySelector('.st-preview');
        const rawArgs = extractRawArgs(b);
        let isShell = false;
        if (typeof window !== 'undefined' && window.StreamingTool && typeof window.StreamingTool.render === 'function') {
          const stBlock = {
            kind: 'tool',
            name: nm === 'run_command' ? 'bash' : (nm === 'edit_file' ? 'edit' : (nm === 'write_file' ? 'write' : nm)),
            rawArgs,
            args: rawArgs,
            phase: b.done ? 'done' : 'running',
            error: !!b.isError,
            out: b.output || '',
          };
          const diffFn = typeof window.diffLinesAsync === 'function' ? window.diffLinesAsync : (() => Promise.reject(new Error('no diff')));
          window.StreamingTool.render(previewEl, stBlock, setLiveText, diffFn);
          isShell = previewEl.classList.contains('st-shell');
        } else {
          isShell = renderFallbackToolPreview(previewEl, b);
        }
        row.classList.toggle('ls-shell', isShell);
        const outLabel = row.querySelector('.st-output-label');
        if (outLabel) outLabel.hidden = !isShell || !b.output;
        const outEl = row.querySelector('.ls-out');
        const cleanOut = isShell && typeof window !== 'undefined' && window.StreamingTool && typeof window.StreamingTool.cleanOutput === 'function'
          ? window.StreamingTool.cleanOutput(b.output || '')
          : (b.output || '');
        setLiveText(outEl, cleanOut);
      } else if (b.kind === 'thinking') {
        const isStillThinking = node.status === 'running' && i === blocks.length - 1;
        setLiveText(row.querySelector('.ls-b-head'), isStillThinking ? '◌ thinking…' : 'Thinking');
        setLiveText(row.querySelector('.ls-think'), b.text || '');
      } else {
        const textEl = row.querySelector('.ls-text');
        const txt = b.text || '';
        if (textEl && textEl._mdText !== txt) {
          textEl._mdText = txt;
          textEl.innerHTML = renderMarkdown(txt);
        }
      }
    }

    for (const child of Array.from(host.children)) {
      if (child === this.el.wallHdr) continue;
      if (!wantedIds.has(child.dataset.blk)) child.remove();
    }
    if (pin) host.scrollTop = host.scrollHeight;
    this.el.chip.hidden = pin || host.scrollHeight <= host.clientHeight + 20;
  }

  sync({ force = false } = {}) {
    const now = Date.now();
    if (!force && isEinkMode() && now - this._lastPaintAt < 1200) return;
    this._lastPaintAt = now;

    if (this.convId !== this.store.activeConvId) {
      this.convId = this.store.activeConvId;
      this.open = false;
      this.frozenNodeId = null;
      this.lastRunNodeId = null;
      this.toolStarts.clear();
    }

    const running = this._findRunningNode();
    if (running) {
      this.lastRunNodeId = running.id;
      this.frozenNodeId = null;
    } else if (this.open && this.lastRunNodeId) {
      this.frozenNodeId = this.lastRunNodeId;
      this.lastRunNodeId = null;
    } else if (!this.open) {
      this.frozenNodeId = null;
      this.lastRunNodeId = null;
    }

    const frozenNode = !running && this.open && this.frozenNodeId
      ? this.store.nodes.get(this.frozenNodeId)
      : null;

    const dgInfo = (!running && !frozenNode && typeof this.getDelegations === 'function')
      ? this.getDelegations()
      : null;
    const liveDelegated = dgInfo && Number(dgInfo.live || 0) > 0 ? dgInfo : null;

    if (!running && !frozenNode && !liveDelegated) {
      this._mode = 'idle';
      this.el.root.hidden = true;
      this.el.full.hidden = true;
      return;
    }

    this.el.root.hidden = false;
    this.el.root.classList.toggle('work', Boolean(running || liveDelegated));

    if (liveDelegated) {
      this._mode = 'delegated';
      const donePart = liveDelegated.done ? ` · ${liveDelegated.done} done` : '';
      const aprPart = liveDelegated.waitingApproval ? ` · ⚠ ${liveDelegated.waitingApproval} waiting OK` : '';
      setLiveText(this.el.sum, `↳ ${liveDelegated.live} delegated running${aprPart}${donePart} — click to inspect graph`);
      this.el.abort.hidden = true;
      this.el.again.hidden = true;
      this.el.full.hidden = true;
      this.el.line.setAttribute('aria-expanded', 'false');
      this.el.line.title = 'Open the delegation graph or jump to running delegated work';
      return;
    }

    if (frozenNode) {
      this._mode = 'frozen';
      const nBlocks = Array.isArray(frozenNode.blocks) ? frozenNode.blocks.length : 0;
      setLiveText(this.el.sum, `✓ run finished · ${nBlocks} ${nBlocks === 1 ? 'unit' : 'units'} — click to close`);
      this.el.abort.hidden = true;
      this.el.again.hidden = true;
      this.el.full.hidden = false;
      this.el.line.setAttribute('aria-expanded', 'true');
      this.el.line.title = 'Close the finished live stream';
      this._renderGlassWall(frozenNode, now);
      return;
    }

    this._mode = 'running';
    const info = summarizeRunningNode(running, now, this.toolStarts);
    setLiveText(this.el.sum, info.summaryText);
    this.el.abort.hidden = false;
    if (this.el.abort.dataset.nodeId !== running.id) {
      this.el.abort.dataset.nodeId = running.id;
      this.el.abort.disabled = false;
      this.el.abort.textContent = 'abort';
    }
    this.el.again.hidden = !info.askAgainDue;
    if (info.askAgainDue && this.el.again.dataset.nodeId !== running.id) {
      this.el.again.dataset.nodeId = running.id;
      this.el.again.disabled = false;
      this.el.again.textContent = 'ask again';
    }
    this.el.full.hidden = !this.open;
    this.el.line.setAttribute('aria-expanded', String(this.open));
    this.el.line.title = this.open ? 'Close the full live stream' : 'Open the full live stream of this run';
    if (this.open) {
      this._renderGlassWall(running, now);
    }
  }
}
