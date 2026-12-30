(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StreamingTool = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  // Read JSON strings without guessing unfinished escape sequences. Quoted
  // content is consumed as one token, never searched for apparent field names.
  function stringAt(s, start) {
    let text = '', i = start + 1;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === '"') return { text, end: i + 1, complete: true };
      if (c !== '\\') { text += c; continue; }
      if (++i >= s.length) break;
      const esc = s[i];
      if (esc === 'u') {
        const hex = s.slice(i + 1, i + 5);
        if (!/^[0-9a-f]{4}$/i.test(hex)) break;
        text += String.fromCharCode(parseInt(hex, 16)); i += 4;
      } else {
        const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '"': '"', '\\': '\\', '/': '/' };
        if (!(esc in escapes)) break;
        text += escapes[esc];
      }
    }
    // Do not briefly paint half of a surrogate pair.
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
    return { text, end: s.length, complete: false };
  }
  const SHELL_NAMES = new Set(['bash', 'run_command', 'shell', 'exec_command', 'shell_command', 'local_shell']);
  const EDIT_NAMES = new Set(['edit', 'edit_file', 'replace', 'replace_file_content', 'multi_replace_file_content', 'multiedit', 'multi_edit', 'notebookedit', 'notebook_edit', 'str_replace_editor']);
  const WRITE_NAMES = new Set(['write', 'write_file', 'write_to_file', 'create_file']);
  const PATCH_NAMES = new Set(['apply_patch', 'filechange', 'file_change']);
  const PATH_KEYS = new Set(['path', 'file_path', 'notebook_path', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'SearchPath']);
  const OLD_KEYS = new Set(['oldText', 'old_string', 'Target', 'TargetContent']);
  const NEW_KEYS = new Set(['newText', 'new_string', 'Replacement', 'ReplacementContent']);
  const CONTENT_KEYS = new Set(['content', 'Content', 'CodeContent']);
  const CMD_KEYS = new Set(['command', 'CommandLine', 'cmd']);
  const QUERY_KEYS = new Set(['pattern', 'Pattern', 'query', 'Query', 'url', 'Url']);

  function preview(raw, name, block) {
    const src = String(raw || '');
    const fields = [];
    for (let i = 0; i < src.length;) {
      if (src[i] !== '"') { i++; continue; }
      const key = stringAt(src, i); i = key.end;
      if (!key.complete) break;
      while (/\s/.test(src[i] || '') && i < src.length) i++;
      if (src[i] !== ':') continue;
      i++; while (/\s/.test(src[i] || '') && i < src.length) i++;
      if (src[i] !== '"') continue;
      const value = stringAt(src, i); i = value.end;
      fields.push([key.text, value.text]);
    }
    const lower = String(name || '').replace(/^mcp__chattering__/, '').toLowerCase();
    const path = fields.find(([k]) => PATH_KEYS.has(k))?.[1] || '';
    const edits = [];
    for (const [key, value] of fields) {
      if (OLD_KEYS.has(key)) edits.push({ old: value });
      if (NEW_KEYS.has(key)) {
        if (!edits.length || edits[edits.length - 1].new !== undefined) edits.push({});
        edits[edits.length - 1].new = value;
      }
    }
    const content = fields.find(([k]) => CONTENT_KEYS.has(k))?.[1];
    const command = fields.find(([k]) => CMD_KEYS.has(k))?.[1];
    const query = fields.find(([k]) => QUERY_KEYS.has(k))?.[1] || '';
    const isShellName = SHELL_NAMES.has(lower);
    const isEditName = EDIT_NAMES.has(lower);
    const isWriteName = WRITE_NAMES.has(lower);
    const isPatchName = PATCH_NAMES.has(lower);
    const preDiff = block && typeof block.diff === 'string' && block.diff ? block.diff : '';
    const changes = block && block.argsObj && Array.isArray(block.argsObj.changes) ? block.argsObj.changes : null;
    const kind = isShellName || ((!lower || lower === '?') && command !== undefined) ? 'bash'
      : isPatchName || (changes && changes.length) ? 'patch'
      : edits.length ? 'edit'
      : content !== undefined ? 'write'
      : isEditName ? 'edit'
      : isWriteName ? 'write'
      : preDiff ? 'patch'
      : null;
    return { path, edits, content, command, query, diff: preDiff, changes, kind };
  }

  function setTitleWithPath(titleEl, prefix, filePath, suffix, setText) {
    const cleanPath = String(filePath || '').trim();
    if (!cleanPath || typeof document === 'undefined' || typeof document.createElement !== 'function') {
      titleEl._pathSig = '';
      setText(titleEl, prefix + (cleanPath || '') + suffix);
      return;
    }
    const sig = prefix + '\0' + cleanPath + '\0' + suffix;
    if (titleEl._pathSig === sig) return;
    titleEl._pathSig = sig;
    titleEl._streamText = undefined;
    titleEl.textContent = '';
    if (prefix) titleEl.appendChild(document.createTextNode(prefix));
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'st-path-btn';
    btn.dataset.transcriptPath = cleanPath;
    btn.title = 'Open ' + cleanPath;
    btn.textContent = cleanPath.replace(/^\/home\/[^/]+/, '~');
    titleEl.appendChild(btn);
    if (suffix) titleEl.appendChild(document.createTextNode(suffix));
  }

  function render(host, block, _setText, diff) {
    const setText = (node, text) => {
      if (node._streamText === text) return;
      const previous = node._streamText || '';
      if (node.firstChild?.nodeType === 3 && text.startsWith(previous)) node.firstChild.appendData(text.slice(previous.length));
      else node.textContent = text;
      node._streamText = text;
    };
    const raw = block.rawArgs ?? block.args ?? '';
    const p = preview(raw, block.name, block);
    if (!host.firstChild) {
      // Raw arguments start folded everywhere, the bottom monitor included,
      // and only the reader opens or closes each one: nothing below writes
      // `open` again, so a redraw never changes that choice.
      host.innerHTML = '<div class="st-title"></div><div class="st-parts"></div><div class="st-limit"></div><details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args"></pre></details>';
    }
    setText(host.querySelector('.ls-args'), raw);
    host.classList.toggle('st-shell', p.kind === 'bash');
    const titleEl = host.querySelector('.st-title');
    const status = block.phase === 'done' ? block.error ? 'Failed' : p.kind === 'bash' ? 'Finished' : 'Applied'
      : block.phase === 'background' ? 'Running in background…'
      : block.phase === 'running' ? p.kind === 'bash' ? 'Running…' : 'Applying…'
      : block.phase === 'ready' ? 'Ready to run' : 'Being written…';
    if (p.kind === 'bash') {
      titleEl._pathSig = '';
      setText(titleEl, `Shell command · ${status}`);
    } else if (p.kind === 'edit' || p.kind === 'write') {
      const verb = p.kind === 'edit' ? 'Editing ' : 'Writing ';
      if (p.path) setTitleWithPath(titleEl, verb, p.path, ` · ${status}`, setText);
      else { titleEl._pathSig = ''; setText(titleEl, `${verb}… · ${status}`); }
    } else if (p.kind === 'patch') {
      const patchFiles = p.changes && p.changes.length ? p.changes.map(c => c && c.path).filter(Boolean) : [];
      if (patchFiles.length === 1) setTitleWithPath(titleEl, 'Patching ', patchFiles[0], ` · ${status}`, setText);
      else if (p.path) setTitleWithPath(titleEl, 'Patching ', p.path, ` · ${status}`, setText);
      else {
        titleEl._pathSig = '';
        const count = patchFiles.length ? ` (${patchFiles.length} files)` : '';
        setText(titleEl, `Patching files${count} · ${status}`);
      }
    } else if (p.path) {
      const detail = p.query ? ` · ${p.query.slice(0, 60)}` : '';
      setTitleWithPath(titleEl, '', p.path, detail, setText);
    } else if (p.query || block.summary) {
      titleEl._pathSig = '';
      setText(titleEl, String(p.query || block.summary || '').slice(0, 140));
    } else {
      titleEl._pathSig = '';
      setText(titleEl, '');
    }
    setText(host.querySelector('.st-limit'), block.argsTruncated ? 'Preview limit reached (262,144 characters). The actual tool call is not truncated.' : '');
    const parts = host.querySelector('.st-parts');
    let chunks;
    if (p.kind === 'bash') {
      chunks = [{ mode: 'bash', content: p.command ?? (block.rawArgs === undefined && !raw.trimStart().startsWith('{') ? raw : '') }];
    } else if (p.kind === 'patch' && p.changes && p.changes.length) {
      chunks = p.changes.map(ch => ({ mode: 'preDiff', label: ch.path || 'File change', diff: ch.diff || '' }));
    } else if ((p.kind === 'edit' || p.kind === 'write' || p.kind === 'patch') && p.diff && !p.edits.length && p.content === undefined) {
      chunks = [{ mode: 'preDiff', label: p.path || 'Diff', diff: p.diff }];
    } else if (p.kind === 'write') {
      chunks = [{ mode: 'write', content: p.content || '' }];
    } else if (p.kind === 'edit') {
      chunks = p.edits.map(e => ({ mode: 'edit', old: e.old, new: e.new }));
    } else {
      chunks = [];
    }
    while (parts.children.length > chunks.length) parts.lastElementChild.remove();
    chunks.forEach((chunk, i) => {
      let section = parts.children[i];
      if (!section) {
        section = document.createElement('section');
        section.innerHTML = '<div class="st-label"></div><pre class="st-old"></pre><div class="st-new-label"></div><pre class="st-new"></pre><pre class="st-diff" hidden></pre>';
        parts.appendChild(section);
      }
      const renderKey = JSON.stringify([chunk, block.phase, !!block.argsTruncated]);
      if (section._renderKey === renderKey) return;
      section._renderKey = renderKey;
      const old = section.querySelector('.st-old'), next = section.querySelector('.st-new'), diffEl = section.querySelector('.st-diff');
      if (chunk.mode === 'preDiff') {
        setText(section.querySelector('.st-label'), chunk.label || 'Diff');
        setText(section.querySelector('.st-new-label'), '');
        old.hidden = next.hidden = true;
        diffEl.hidden = false;
        setText(diffEl, chunk.diff || '');
        return;
      }
      if (diffEl.hidden === false) return;
      setText(section.querySelector('.st-label'), chunk.mode === 'edit' ? `Replacement ${i + 1} · − Before` : chunk.mode === 'bash' ? '$ Command' : 'File contents');
      setText(old, chunk.old ?? chunk.content ?? '');
      old.hidden = false;
      setText(section.querySelector('.st-new-label'), chunk.mode === 'edit' ? '+ After' : '');
      setText(next, chunk.new ?? '');
      next.hidden = chunk.mode !== 'edit';
      const signature = JSON.stringify([chunk.old, chunk.new]);
      if (chunk.mode === 'edit' && block.phase !== 'args' && !block.argsTruncated && chunk.old !== undefined && chunk.new !== undefined && section._signature !== signature) {
        section._signature = signature;
        diff(chunk.old, chunk.new).then(script => {
          if (section._signature !== signature) return;
          const a = chunk.old.split('\n'), b = chunk.new.split('\n'); let x = 0, y = 0;
          const lines = Array.from(script, op => op === 0 ? (y++, '  ' + a[x++]) : op === 1 ? '− ' + a[x++] : '+ ' + b[y++]);
          setText(diffEl, lines.join('\n'));
          diffEl.hidden = false;
          old.hidden = next.hidden = true;
          setText(section.querySelector('.st-label'), `Replacement ${i + 1}`);
          setText(section.querySelector('.st-new-label'), '');
        }).catch(() => {}); // Stable before/after remains usable if diffing fails.
      }
    });
  }
  // Strip terminal controls, including unfinished sequences at a live boundary.
  // Keep ordinary newlines/tabs; treat carriage-return progress as a rewritten line.
  function cleanOutput(text) {
    return String(text)
      .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '')
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)/g, '')
      .replace(/\x1b(?:[ -/]*[@-Z\\-_]|$)/g, '')
      .replace(/\r\n/g, '\n')
      .split('\n').map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
  }
  return { preview, render, cleanOutput };
});
