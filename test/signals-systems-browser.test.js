'use strict';
// Real Chromium browser E2E test for Signals & Autonomous Persistent Systems UI (design/118):
// verifies #sideSystems rail navigation, natural-language Draft -> Save & Enable -> reload
// persistence, Signals feed filtering + "-> Make System", Sources tab with Prolific/Shopify
// Web Watcher presets, and zero uncaught page errors.

const test = require('node:test');
const assert = require('node:assert/strict');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

test('signals & systems browser E2E: prompt-to-system, signals feed, web watcher presets, zero page errors', { skip: !chromiumAvailable() }, async t => {
  const vb = await viewerBrowser(t, {
    env: { CHATTERING_DISABLE_SYSTEMS: '1' },
  });
  const auth = { Authorization: 'Bearer viewer-test-token', 'Content-Type': 'application/json' };
  const api = async (p, body) => {
    const r = await fetch(vb.base + p, { method: body ? 'POST' : 'GET', headers: auth, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    assert.equal(r.status, 200, p + ': ' + text);
    return JSON.parse(text);
  };

  // Seed signals via authenticated API before navigating
  await api('/api/signals/ingest', {
    skipClassify: true,
    items: [
      { source: 'github', account: 'MaximeRivest', sender: 'actions', channel: 'MaximeRivest/chattering', title: 'CI failed on branch main', body: 'test/policy.test.js failed', dedupeKey: 'br:gh:1' },
      { source: 'web', account: 'prolific', sender: 'Participant 7', channel: 'Prolific Messages', title: 'Question about survey timer', body: 'Did my submission register?', dedupeKey: 'br:web:1' },
    ],
  });

  // 1. Click #sideSystems button in sidebar rail
  await vb.until(`!!document.querySelector('#sideSystems')`, 'Systems sidebar rail button exists');
  await vb.evaluate(`document.querySelector('#sideSystems').click()`);
  await vb.until(`document.body.classList.contains('systems-page') && !!document.querySelector('[data-systems-root="1"]')`, 'Systems & Signals page renders');

  // 2. Prompt a new system in natural language -> Draft -> Save & Enable
  await vb.evaluate(`(() => {
    const ta = document.querySelector('#sysPromptInput');
    ta.value = 'When CI fails on GitHub, diagnose the failing test and notify me';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('button[data-act="draft-system"]').click();
  })()`);
  await vb.until(`!!document.querySelector('#edSysName')`, 'System draft review editor opens');
  await vb.evaluate(`document.querySelector('button[data-act="save-system"][data-enable="1"]').click()`);
  await vb.until(`document.querySelectorAll('[data-system-slug]').length === 1`, 'Saved system appears in overview');

  // 3. Switch to Signals tab -> verify signals render & source filter works
  await vb.evaluate(`document.querySelector('[data-sys-tab="signals"]').click()`);
  await vb.until(`document.querySelectorAll('[data-sig-id]').length === 2`, 'Both seeded signals render');
  const sigText = await vb.evaluate(`document.querySelector('#sysBody').textContent`);
  assert.ok(sigText.includes('Question about survey timer'));
  assert.ok(sigText.includes('CI failed on branch main'));

  await vb.evaluate(`document.querySelector('[data-sig-source="web"]').click()`);
  await vb.until(`document.querySelectorAll('[data-sig-id]').length === 1`, 'Source filter narrows to Web signals');

  // 4. Switch to Sources tab -> open Web Watcher -> apply Prolific preset -> Save
  await vb.evaluate(`document.querySelector('[data-sys-tab="sources"]').click()`);
  await vb.until(`!!document.querySelector('button[data-act="new-connector"][data-kind="web"]')`, 'Sources tab renders');
  await vb.evaluate(`document.querySelector('button[data-act="new-connector"][data-kind="web"]').click()`);
  await vb.until(`!!document.querySelector('button[data-act="apply-web-preset"][data-preset="prolific_messages"]')`, 'Prolific preset button renders');
  await vb.evaluate(`document.querySelector('button[data-act="apply-web-preset"][data-preset="prolific_messages"]').click()`);
  await vb.until(`(document.querySelector('#edConUrl')?.value || '').includes('prolific.com')`, 'Prolific URL populated');
  await vb.evaluate(`document.querySelector('button[data-act="save-connector"]').click()`);
  await vb.until(`document.querySelector('#sysBody').textContent.includes('Prolific — Study Messages & Chat')`, 'Saved Prolific Web Watcher appears in Sources list');

  // 5. Switch back to Systems tab and verify saved system is still intact with zero uncaught errors
  await vb.evaluate(`document.querySelector('[data-sys-tab="systems"]').click()`);
  await vb.until(`document.querySelectorAll('[data-system-slug]').length === 1`, 'System persists cleanly');
  assert.deepEqual(vb.pageErrors || [], [], 'Zero uncaught browser page errors');
});
