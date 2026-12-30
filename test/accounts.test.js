'use strict';
// People's own computer accounts (design/105): the pure parts. What crosses
// into a person's process, how it is started, what the server reads from
// their folder, and which routes answer them. The real thing, through sudo,
// is test/accounts-e2e.test.js.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const accounts = require('../accounts.js');
const users = require('../users.js');
const policy = require('../policy.js');

const lilly = { name: 'lilly', uid: 1001, gid: 1001, home: '/home/lilly', shell: '/bin/bash', groups: ['lilly', 'chattering-people'] };

test('account names: what useradd accepts, nothing else', () => {
  assert.equal(accounts.cleanAccountName('lilly'), 'lilly');
  assert.equal(accounts.cleanAccountName(' jacob '), 'jacob');
  for (const bad of ['', 'Lilly', '../root', 'a b', '-x', 'x;rm', null, undefined, 'a'.repeat(40)]) assert.equal(accounts.cleanAccountName(bad), null, String(bad));
});

test('linking: never root, a system account, the service account, or an account outside the group', () => {
  assert.deepEqual(accounts.linkProblems(lilly, { serviceUser: 'maxime' }), []);
  assert.match(accounts.linkProblems(null)[0], /no such account/);
  assert.match(accounts.linkProblems({ ...lilly, name: 'root', uid: 0 }).join(' '), /root/);
  assert.match(accounts.linkProblems({ ...lilly, uid: 999 }).join(' '), /system account/);
  assert.match(accounts.linkProblems({ ...lilly, name: 'maxime', uid: 1000 }, { serviceUser: 'maxime' }).join(' '), /this server runs as/);
  assert.match(accounts.linkProblems({ ...lilly, groups: ['lilly'] }).join(' '), /not in the group chattering-people/);
});

test('the environment of a person\u2019s process: deny by default, never the server\u2019s secrets', () => {
  const host = { PATH: '/home/maxime/.local/bin:/usr/bin', HOME: '/home/maxime', USER: 'maxime', LANG: 'en_CA.UTF-8', TERM: 'xterm',
    CHATTERING_TOKEN: 'install-token', PI_CODING_AGENT_DIR: '/home/maxime/.pi/agent', ANTHROPIC_API_KEY: 'sk-ant-secret', SSH_AUTH_SOCK: '/run/user/1000/ssh',
    DISPLAY: ':0', XDG_RUNTIME_DIR: '/run/user/1000', NODE_EXTRA_CA_CERTS: '/etc/ssl/x.pem', TYPESAFE_API_KEY: 'k' };
  const env = accounts.accountEnv({ hostEnv: host, account: lilly, nodePath: '/nix/store/abc-node/bin/node', principalEnv: { CHATTERING_TOKEN: 'person-token', CHATTERING_USER: 'u_l' } });
  assert.equal(env.CHATTERING_TOKEN, 'person-token', 'the person\u2019s own credential, not the install token');
  for (const k of ['HOME', 'USER', 'PI_CODING_AGENT_DIR', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'DISPLAY', 'XDG_RUNTIME_DIR', 'TYPESAFE_API_KEY']) assert.equal(env[k], undefined, k);
  assert.equal(env.LANG, 'en_CA.UTF-8');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/etc/ssl/x.pem');
  assert.equal(env.CHATTERING_ACCOUNT, 'lilly');
  assert.equal(env.PATH.split(':')[0], '/nix/store/abc-node/bin', 'the worker starts with the server\u2019s node');
  assert.ok(env.PATH.includes('/etc/profiles/per-user/lilly/bin') && env.PATH.includes('/home/lilly/.local/bin'));
  assert.ok(!env.PATH.includes('/home/maxime'), 'nothing of the service account\u2019s home');
  assert.equal(env.CHATTERING_AS_PATH, env.PATH);
});

test('launch: sudo, only the mediator, as the account, descriptors 0-3 kept, optionally in the person\u2019s slice', () => {
  const argv = accounts.runAsArgv({ sudo: '/run/wrappers/bin/sudo', mediator: '/nix/store/m/bin/chattering-as', account: lilly, cwd: '/home/lilly/p', file: '/nix/store/n/bin/node', args: ['w.js'] });
  assert.deepEqual(argv, ['/run/wrappers/bin/sudo', '-n', '-E', '-C', '4', '-u', 'lilly', '--', '/nix/store/m/bin/chattering-as', '/home/lilly/p', '--', '/nix/store/n/bin/node', 'w.js']);
  const home = accounts.runAsArgv({ sudo: 's', mediator: 'm', account: lilly, file: 'bash' });
  assert.equal(home[home.indexOf('m') + 1], '/home/lilly', 'no folder: their home');
  const scoped = accounts.runAsArgv({ sudo: 's', mediator: 'm', account: lilly, file: 'true', scope: { systemdRun: '/bin/systemd-run', slice: 'chattering-person-lilly.slice' } });
  assert.equal(scoped[0], '/bin/systemd-run');
  assert.ok(scoped.includes('--slice=chattering-person-lilly.slice'));
  assert.deepEqual(scoped.slice(scoped.indexOf('/usr/bin/env'), scoped.indexOf('/usr/bin/env') + 5), ['/usr/bin/env', '-u', 'DBUS_SESSION_BUS_ADDRESS', '-u', 'XDG_RUNTIME_DIR'], 'the user bus is for systemd-run only');
  assert.throws(() => accounts.runAsArgv({ sudo: null, mediator: 'm', account: lilly, file: 'x' }), /sudo is not installed/);
  assert.throws(() => accounts.runAsArgv({ sudo: 's', mediator: null, account: lilly, file: 'x' }), /chattering-as is not installed/);
  assert.throws(() => accounts.runAsArgv({ sudo: 's', mediator: 'm', account: { name: '../root', home: '/' }, file: 'x' }), /not an account name/);
  assert.throws(() => accounts.runAsArgv({ sudo: 's', mediator: 'm', account: lilly, cwd: 'relative', file: 'x' }), /absolute/);
});

test('paths of this program become the published copy; others stay as they are', () => {
  const map = accounts.pathMapper([{ from: '/home/maxime/Projects/chattering', to: '/var/lib/chattering/runtime/app-1' }, { from: '/home/maxime/.pi/agent/extensions/cc', to: '/var/lib/chattering/runtime/app-1/owner-extensions/cc' }]);
  assert.equal(map('/home/maxime/Projects/chattering/extensions/records.ts'), '/var/lib/chattering/runtime/app-1/extensions/records.ts');
  assert.equal(map('/home/maxime/.pi/agent/extensions/cc/index.ts'), '/var/lib/chattering/runtime/app-1/owner-extensions/cc/index.ts');
  assert.equal(map('/home/maxime/Projects/chattering-other/x.js'), '/home/maxime/Projects/chattering-other/x.js', 'a sibling folder is not this program');
  assert.equal(map('--provider'), '--provider');
  assert.equal(map('relative/x'), 'relative/x');
});

test('walls: launches go through sudo; the session folder follows the working folder', () => {
  const walls = accounts.createAccountWalls({ person: { id: 'u' }, account: lilly, sudo: '/s', mediator: '/m', env: { A: '1' }, sessionsRoot: '/var/lib/chattering/people/lilly/sessions',
    maps: [{ from: path.join(__dirname, '..'), to: '/pub/app-1' }] });
  assert.equal(walls.kind, 'account');
  assert.equal(walls.id, 'account:lilly');
  const l = walls.launch('/nonexistent-node', [path.join(__dirname, '..', 'pisdk-worker.js')], { cwd: '/home/lilly/p' });
  assert.equal(l.file, '/s');
  assert.equal(l.args[l.args.length - 1], '/pub/app-1/pisdk-worker.js');
  assert.deepEqual(l.env, { A: '1' });
  assert.equal(walls.sessionDirFor('/home/lilly/Projects/recorn'), '/var/lib/chattering/people/lilly/sessions/--home-lilly-Projects-recorn--');
});

test('reading a person\u2019s conversation file: never through a final symlink, only files their account owns', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-'));
  const mine = path.join(dir, 'a.jsonl');
  fs.writeFileSync(mine, '{"type":"session"}\n');
  const secret = path.join(dir, 'secret.txt');
  fs.writeFileSync(secret, 'the owner\u2019s key');
  fs.symlinkSync(secret, path.join(dir, 'b.jsonl'));
  const me = { name: 'me', uid: process.getuid() };
  assert.equal(await accounts.readOwned(mine, me), '{"type":"session"}\n');
  await assert.rejects(accounts.readOwned(path.join(dir, 'b.jsonl'), me), e => e.code === 'ELOOP', 'a symlink is not followed');
  await assert.rejects(accounts.readOwned(mine, { name: 'other', uid: process.getuid() + 1 }), e => e.code === 'ENOTOWNED', 'a file of another account is refused');
  await assert.rejects(accounts.readOwned(dir, me), e => e.code === 'ENOTOWNED' || e.code === 'EISDIR');
  const names = (await accounts.listPlain(dir)).map(e => e.name).sort();
  assert.deepEqual(names, ['a.jsonl', 'secret.txt'], 'listing skips symlinks');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the roster keeps a link, one account per person, and only clean names', () => {
  const r = users.normalizeRoster({ users: [{ id: 'u_o', name: 'O', role: 'owner' }, { id: 'u_l', name: 'Lilly', account: 'lilly', models: 'shared' }, { id: 'u_j', name: 'Jacob', account: 'Not OK' }] });
  assert.equal(users.findUser(r, 'u_l').account, 'lilly');
  assert.equal(users.findUser(r, 'u_l').models, 'shared');
  assert.equal(users.findUser(r, 'u_j').account, undefined);
  assert.throws(() => users.setAccount(r, 'u_j', { account: 'lilly' }), /already Lilly/);
  assert.throws(() => users.setAccount(r, 'u_j', { account: 'x y' }), /not an account name/);
  users.setAccount(r, 'u_j', { account: 'jacob' });
  assert.equal(users.publicUser(users.findUser(r, 'u_j')).account, 'jacob');
  assert.equal(users.publicUser(users.findUser(r, 'u_j')).models, 'own');
  users.setAccount(r, 'u_j', { account: null });
  assert.equal(users.findUser(r, 'u_j').account, undefined);
  // updateUser (a person editing their profile) cannot link an account.
  users.updateUser(r, 'u_j', { name: 'Jacob', account: 'jacob' });
  assert.equal(users.findUser(r, 'u_j').account, undefined);
});

test('routes for a person on their own account: only what acts for them as them', () => {
  const member = { tier: 'member', user: { id: 'u_l', scope: 'household', role: 'member' } };
  const own = { tier: 'member', user: { id: 'u_l', scope: 'household', role: 'member', ownAccount: 'lilly' } };
  const admin = { tier: 'admin', user: { id: 'u_a', scope: 'household', role: 'admin', ownAccount: 'ann' } };
  const yes = (id, m, p) => policy.checkRoute(id, m, p, new URLSearchParams(), () => true).ok;
  for (const [m, p] of [['GET', '/api/sessions'], ['POST', '/api/node/send'], ['POST', '/api/exec'], ['POST', '/api/fork'], ['GET', '/api/events'], ['POST', '/api/live-terminal/start'],
    ['GET', '/api/file/read'], ['POST', '/api/file/save'], ['GET', '/api/files/browse'], ['GET', '/api/fs/dirs'], ['GET', '/api/path/read'], ['GET', '/api/file/media'],
    ['GET', '/api/transcript/raw'], ['POST', '/api/transcript/edit'], ['POST', '/api/branch'], ['POST', '/api/node/both'],
    // Made theirs on 2026-10-26: artifacts and previews, a conversation's
    // pictures and changes, the composer's @ files and snippets, documents,
    // notes and the Files browser's operations.
    ['GET', '/api/artifacts/resolve'], ['POST', '/api/artifacts/declare'], ['GET', '/api/conversation/media'], ['POST', '/api/conversation/changes'],
    ['GET', '/api/files/complete'], ['GET', '/api/snippets'], ['POST', '/api/doc/save'], ['POST', '/api/notes/new'], ['POST', '/api/files/op'], ['POST', '/api/file/preview'],
    // design/106: git as the repository's owner, notebooks, projects.
    ['GET', '/api/git/repos'], ['POST', '/api/doc/run-cell'], ['POST', '/api/project/create'], ['GET', '/api/fs/folders'],
    // design/108: every agent's own program, and moving to another agent.
    ['POST', '/api/conversation/handoff'], ['GET', '/api/codex/menus'], ['POST', '/api/codex/release'],
    // design/108, the rest: reviews, the editor's AI, shares and shared
    // editing, delegated work, vouching, file feedback, AI programs.
    ['GET', '/api/reviews'], ['POST', '/api/reviews/comment'], ['POST', '/api/doc/ai'], ['POST', '/api/doc/notebook-from-answer'],
    ['POST', '/api/shares'], ['GET', '/api/collab/file:/x'], ['GET', '/api/delegations/detail'], ['POST', '/api/agents/kill'],
    ['POST', '/api/vouch'], ['POST', '/api/file-feedback'], ['GET', '/api/programs'], ['POST', '/api/programs/try']]) {
    assert.ok(yes(own, m, p), m + ' ' + p);
  }
  // What acts on the screen of the computer this server runs on stays
  // refused, and says so.
  for (const [m, p] of [['POST', '/api/conversation/send'], ['POST', '/api/conversation/act'], ['POST', '/api/path/action']]) {
    assert.ok(yes(member, m, p), 'a household member still may: ' + p);
    const gate = policy.checkRoute(own, m, p, new URLSearchParams(), () => true);
    assert.equal(gate.ok, false, 'refused on their own account: ' + p);
    assert.match(gate.error, /screen of the computer Chattering runs on/);
  }
  assert.ok(yes(admin, 'GET', '/api/file/read'), 'the owner tier keeps this server\u2019s rights');
  for (const k of Object.keys(policy.ACCOUNT_ROUTES)) assert.ok(policy.ROUTES[k], 'ACCOUNT_ROUTES names a real route: ' + k);
});

test('chattering-as: protocol, refusals, and the environment it gives', { skip: process.platform === 'win32' }, () => {
  const as = path.join(__dirname, '..', 'install', 'chattering-as');
  assert.equal(spawnSync('sh', ['-n', as]).status, 0, 'valid sh');
  assert.equal(spawnSync(as, ['--version'], { encoding: 'utf8' }).stdout.trim(), 'chattering-as 1');
  // Run as this test's account, which is not in the people group: refused.
  const r = spawnSync(as, ['/', '--', 'true'], { encoding: 'utf8' });
  const inGroup = spawnSync('id', ['-Gn'], { encoding: 'utf8' }).stdout.split(/\s+/).includes('chattering-people');
  if (!inGroup) { assert.equal(r.status, 125); assert.match(r.stderr, /not in the group chattering-people/); }
  const text = fs.readFileSync(as, 'utf8');
  assert.match(text, /refusing to run anything as root/);
  assert.match(text, /unset SUDO_USER/);
});

test('runtime-publish appFilter includes every module required by account helpers and v2 hands', () => {
  const { appFilter } = require('../runtime-publish.js');
  const root = path.join(__dirname, '..');
  const seeds = ['account-host.js', 'person-ops.js', 'account-setup.js'];
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'test' && e.name !== 'node_modules') walk(p); }
      else if (/\.(?:js|cjs|mjs)$/.test(e.name)) seeds.push(path.relative(root, p));
    }
  };
  walk(path.join(root, 'v2', 'hands'));
  walk(path.join(root, 'v2', 'protocol'));
  const seen = new Set();
  const missing = [];
  const scan = rel => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const full = path.join(root, rel);
    if (!fs.existsSync(full)) return;
    const src = fs.readFileSync(full, 'utf8');
    const re = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let m;
    while ((m = re.exec(src))) {
      let target = path.normalize(path.join(path.dirname(rel), m[1]));
      if (!fs.existsSync(path.join(root, target)) && fs.existsSync(path.join(root, target + '.js'))) target += '.js';
      else if (fs.existsSync(path.join(root, target)) && fs.statSync(path.join(root, target)).isDirectory() && fs.existsSync(path.join(root, target, 'index.js'))) target = path.join(target, 'index.js');
      const norm = target.split(path.sep).join('/');
      if (!norm.startsWith('runtime/') && !appFilter(norm)) missing.push({ from: rel, target: norm });
      if (fs.existsSync(path.join(root, norm)) && !norm.startsWith('runtime/') && !norm.includes('node_modules')) scan(norm);
    }
  };
  for (const s of [...new Set(seeds)]) scan(s);
  assert.deepEqual(missing, [], 'every relative require from account helpers / v2 hands must pass runtime-publish appFilter');
});

test('account-manager lastStderrReason skips trailing Node.js version line and surfaces real error', () => {
  const { lastStderrReason } = require('../account-manager.js');
  const sample = [
    'node:internal/modules/cjs/loader:1433',
    '  throw err;',
    '  ^',
    '',
    "Error: Cannot find module '../../compute-graph/schema.js'",
    'Require stack:',
    '- /var/lib/chattering/runtime/app-abc/v2/hands/compute-graph-ops.js',
    '    at Module._compile (node:internal/modules/cjs/loader:1781:14) {',
    "  code: 'MODULE_NOT_FOUND'",
    '}',
    '',
    'Node.js v22.23.4',
  ].join('\n');
  assert.equal(lastStderrReason(sample), "Error: Cannot find module '../../compute-graph/schema.js'");
  assert.equal(lastStderrReason('plain error line\nNode.js v22.23.4\n'), 'plain error line');
  assert.equal(lastStderrReason(''), '');
});
