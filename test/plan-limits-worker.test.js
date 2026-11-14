'use strict';
// design/109: whose plan a sign-in draws on is learned from that very login.
// A sign-in later reused with another account (Pi's anthropic login signed
// in again as the work account) must not keep the account remembered for
// the old login, or the work account's numbers are filed under the
// personal plan and its replies counted against the wrong one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReader, loginTag } = require('../plan-limits-worker.js');
const { createPlanLimits } = require('../plan-limits-service.js');
const { openStore } = require('../plan-limits-store.js');
const R = require('../plan-limits-read.js');

const fx = name => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'plan-limits', name), 'utf8'));
const TEAM_PROFILE = fx('anthropic-profile-team.json');
const MAX_PROFILE = { account: { uuid: 'acc-personal' }, organization: { uuid: 'org-personal', organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' } };
const TEAM = R.claudePoolKey({ accountUuid: TEAM_PROFILE.account.uuid, organizationUuid: TEAM_PROFILE.organization.uuid });
const MAX = R.claudePoolKey({ accountUuid: 'acc-personal', organizationUuid: 'org-personal' });

// Anthropic as seen by the reader: each token belongs to one account.
function anthropic(owners) {
  const asked = [];
  const fetchImpl = async (url, opts) => {
    const token = String(opts.headers.Authorization).replace(/^Bearer /, '');
    const u = new URL(url);
    asked.push(u.pathname + ' ' + token);
    const body = u.pathname === '/api/oauth/profile' ? owners[token]
      : u.pathname === '/api/oauth/usage' ? fx(owners[token] === TEAM_PROFILE ? 'anthropic-usage-team.json' : 'anthropic-usage-max.json')
      : null;
    return body ? new Response(JSON.stringify(body), { status: 200 }) : new Response('{}', { status: 404 });
  };
  return { fetchImpl, asked, profiles: () => asked.filter(a => a.startsWith('/api/oauth/profile')).length };
}
// Pi with one anthropic sign-in whose token the test sets.
function pi(tokenRef) {
  return async () => ({ ModelRuntime: { create: async () => ({
    getProviders: () => [{ id: 'anthropic' }],
    hasConfiguredAuth: id => id === 'anthropic',
    isUsingOAuth: () => true,
    getAuth: async () => ({ auth: { apiKey: tokenRef.token } }),
  }) } });
}
function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-worker-'));
  fs.mkdirSync(path.join(h, '.pi', 'agent'), { recursive: true });
  fs.writeFileSync(path.join(h, '.pi', 'agent', 'auth.json'), '{}');
  return h;
}

test('Pi\u2019s anthropic login signed in again as another account: the remembered account is asked again, not believed', async t => {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const tok = { token: 'tok-personal' };
  const a = anthropic({ 'tok-personal': MAX_PROFILE, 'tok-work': TEAM_PROFILE });
  const reader = () => createReader({ home: h, fetchImpl: a.fetchImpl, loadPi: pi(tok), claudeAccountsDir: path.join(h, 'none') });

  // First read: asked once, the personal plan, remembered with its login.
  let r = (await reader().read({ want: ['pi:anthropic'] })).results[0];
  assert.equal(r.ok, true);
  assert.equal(r.identity.poolKey, MAX);
  assert.equal(r.identity.tag, loginTag('tok-personal'));
  assert.equal(a.profiles(), 1);
  const known = { 'pi:anthropic': r.identity };

  // The same login again: no question, the remembered account.
  r = (await reader().read({ want: ['pi:anthropic'], known })).results[0];
  assert.equal(r.identity.poolKey, MAX);
  assert.equal(a.profiles(), 1);

  // Pi signed in again, as the work account: the old account is not believed.
  tok.token = 'tok-work';
  r = (await reader().read({ want: ['pi:anthropic'], known })).results[0];
  assert.equal(r.identity.poolKey, TEAM, 'the work login\u2019s numbers belong to the work plan');
  assert.equal(r.reading.pool.key, TEAM);
  assert.equal(a.profiles(), 2);
  // A route remembered before fingerprints existed is asked again once too.
  r = (await reader().read({ want: ['pi:anthropic'], known: { 'pi:anthropic': { poolKey: MAX, planLabel: 'Claude Max 20×' } } })).results[0];
  assert.equal(r.identity.poolKey, TEAM);
  // The fingerprint never carries the token.
  assert.ok(!JSON.stringify(r).includes('tok-work'));
});

test('a Claude Code folder with no account saved beside its login: a new login is asked, not taken for the old one', async t => {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const dir = path.join(h, '.claude-accounts', 'work');
  fs.mkdirSync(dir, { recursive: true });
  const login = token => fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, expiresAt: Date.now() + 3600e3 } }));
  login('tok-personal');
  const a = anthropic({ 'tok-personal': MAX_PROFILE, 'tok-work': TEAM_PROFILE });
  const reader = () => createReader({ home: h, fetchImpl: a.fetchImpl, loadPi: async () => { throw new Error('no pi'); }, claudeAccountsDir: path.join(h, '.claude-accounts') });

  let r = (await reader().read({ want: ['claude:work'] })).results[0];
  assert.equal(r.identity.poolKey, MAX);
  const known = { 'claude:work': r.identity };
  r = (await reader().read({ want: ['claude:work'], known })).results[0];
  assert.equal(a.profiles(), 1, 'the same login is not asked twice');

  login('tok-work');
  r = (await reader().read({ want: ['claude:work'], known })).results[0];
  assert.equal(r.identity.poolKey, TEAM);
  assert.equal(a.profiles(), 2);
});

test('the service hands each remembered account back with its login, and the store keeps it across restarts', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'plan-limits.sqlite');
  const seen = [];
  const readAs = async (account, req) => {
    seen.push(req.known);
    return { found: [{ id: 'pi:anthropic', kind: 'pi', provider: 'anthropic', reader: true }],
      results: [{ id: 'pi:anthropic', ok: true, identity: { poolKey: TEAM, planLabel: 'Claude Team 5×', tag: 'abc123' } }] };
  };
  // A file from before fingerprints (no tag column), with a route and a reading.
  const { DatabaseSync } = require('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec(`PRAGMA user_version=1;
    CREATE TABLE readings (pool TEXT NOT NULL, win TEXT NOT NULL, at INTEGER NOT NULL, used REAL, resets_at INTEGER, limited INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL, PRIMARY KEY (pool, win, at));
    CREATE TABLE routes (account TEXT NOT NULL, cred TEXT NOT NULL, pool TEXT, plan TEXT, plan_label TEXT, seen_at INTEGER NOT NULL, PRIMARY KEY (account, cred));
    INSERT INTO routes VALUES ('', 'pi:anthropic', '${MAX}', 'max-20x', 'Claude Max 20×', 1);
    INSERT INTO readings VALUES ('${MAX}', 'week', 1, 5, NULL, 0, 'read');`);
  old.close();
  let store = openStore(file);
  assert.equal(store.history(MAX, 0, 10).length, 1, 'the history is kept');
  const svc = createPlanLimits({ store, readAs });
  await svc.readAccount('', { maxAgeMs: 0 });
  assert.deepEqual(seen[0]['pi:anthropic'], { poolKey: MAX, plan: 'max-20x', planLabel: 'Claude Max 20×', tag: null }, 'an old route has no login: the reader asks again');
  store.close();
  // After a restart the route comes back with the login it was learned from.
  store = openStore(file);
  await createPlanLimits({ store, readAs }).readAccount('', { maxAgeMs: 0 });
  assert.deepEqual(seen[1]['pi:anthropic'], { poolKey: TEAM, plan: null, planLabel: 'Claude Team 5×', tag: 'abc123' });
  assert.equal(store.history(MAX, 0, 10).length, 1);
  store.close();
});
