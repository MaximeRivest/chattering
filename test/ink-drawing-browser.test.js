'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { viewerBrowser } = require('./helpers/viewer-browser');
const F = require('../ink-format');

// The clients go through the actual tool transports, not through test-only
// routes. The note belongs to the test installation, not the running hub.
test(
  'Pi and MCP can share a draft; canvas and page controls compare, stop, keep and undo it',
  { timeout: 60000 },
  async (t) => {
    const b = await viewerBrowser(t),
      env = {
        CHATTERING_PORT: new URL(b.base).port,
        CHATTERING_TOKEN: b.token,
        CHATTERING_CONV_ID: 'ink-test',
        CHATTERING_ACCESS_MODE: 'full',
      };
    const original = { ...process.env };
    Object.assign(process.env, env);
    t.after(() => {
      for (const k of Object.keys(env))
        if (original[k] === undefined) delete process.env[k];
        else process.env[k] = original[k];
    });
    const { loadExtensions } =
      await import('../runtime/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js');
    const pi = await loadExtensions([path.resolve('extensions/ink.ts')], b.work);
    assert.deepEqual(pi.errors, []);
    const tools = pi.extensions[0].tools;
    const proc = spawn(process.execPath, [path.resolve('harness/terminal/chattering-mcp.js')], {
      cwd: b.work,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    t.after(() => proc.kill());
    const stream = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
    let seq = 0;
    async function rpc(method, params) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) + '\n');
      const msg = JSON.parse((await stream.next()).value);
      assert.equal(msg.id, seq);
      assert.ok(!msg.error, JSON.stringify(msg.error));
      return msg.result;
    }
    const names = (await rpc('tools/list', {})).tools.map((t) => t.name);
    for (const k of ['ink_view', 'ink_select', 'ink_draw', 'ink_preview', 'ink_apply'])
      assert.ok(names.includes(k) && tools.has(k));
    for (const layout of ['canvas', 'pages']) {
      const file = await b.evaluate(`InkNotes.create('',{layout:'${layout}'})`);
      await b.until('InkNotes.current?.live?.ready', 'joined ink room');
      const disk = () => F.parse(fs.readFileSync(file, 'utf8')).pages[0].strokes;
      const mcp = (name, args) => rpc('tools/call', { name, arguments: { path: file, ...args } });
      const run = (name, args) =>
        tools.get(name).definition.execute('id', { path: file, ...args }, undefined, undefined, { cwd: b.work });
      const input = { path: file, shapes: [{ d: 'M30 80Q70 10 110 80' }] };
      const partial = JSON.stringify(input).slice(0, -2);
      for (const handler of pi.extensions[0].handlers.get('message_update')) {
        await handler(
          {
            assistantMessageEvent: {
              type: 'toolcall_delta',
              delta: partial,
              contentIndex: 0,
              partial: { content: [{ name: 'ink_draw', id: 'id' }] },
            },
          },
          { cwd: b.work }
        );
      }
      await b.until(
        `InkNotes.current.proposal?.transient && document.querySelector('[data-drawing="apply"]').disabled`,
        'first shape while Pi is still composing'
      );
      assert.equal(disk().length, 0);
      const start = await run('ink_draw', input);
      assert.equal(start.content[1]?.mimeType, 'image/png', start.content[0].text);
      await b.until(
        `!InkNotes.current.proposal?.transient && document.querySelectorAll('.ink-drawing-preview [data-preview-mark]').length===1 && document.querySelector('.ink-drawing-preview path')!==null`,
        'first shape'
      );
      const append = await mcp('ink_draw', {
        draft: start.details.draft,
        shapes: [{ circle: [70, 70, 14] }],
        quick: true,
      });
      const { draft } = JSON.parse(append.content[0].text);
      await b.until(`document.querySelectorAll('.ink-drawing-preview [data-preview-mark]').length===2`, 'second shape');
      assert.equal(disk().length, 0);
      const click = (action) => b.evaluate(`document.querySelector('[data-drawing="${action}"]').click()`);
      await click('compare');
      assert.equal(await b.evaluate(`!!document.querySelector('.ink-drawing-preview')`), false);
      await click('compare');
      await click('cancel');
      await b.until('!InkNotes.current.proposal', 'stopped');
      assert.ok((await mcp('ink_apply', { draft })).isError);
      assert.equal(disk().length, 0);
      await run('ink_draw', { shapes: [{ circle: [100, 100, 25] }], quick: true });
      await b.until('!!InkNotes.current.proposal', 'draft available');
      await click('apply');
      await b.until('InkNotes.current.note.pages[0].strokes.length===1 && !!InkNotes.current.drawingUndo', 'saved');
      assert.equal(disk().length, 1);
      const view = await mcp('ink_view', {});
      assert.equal(view.content[1].type, 'image');
      const selection = JSON.parse(view.content[0].text).groups[0].selection;
      const update = await run('ink_draw', { shapes: [{ rect: [30, 30, 20, 10] }], selection, quick: true });
      await b.until('InkNotes.current.proposalHidden?.strokes.size===1', 'preview masks the old line');
      await run('ink_apply', { draft: update.details.draft });
      await b.until(
        `InkNotes.current.note.pages[0].strokes[0].pts[0]===30 && !$('inkUndoDrawing').hidden`,
        'replacement arrived'
      );
      await b.evaluate(`$('inkUndoDrawing').click()`);
      await b.until('InkNotes.current.note.pages[0].strokes[0].pts[0]===75', 'original restored');
      assert.equal(disk()[0].pts[0], 75);
    }
    assert.deepEqual(b.exceptions, []);
  }
);
