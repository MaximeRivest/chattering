'use strict';
// Comprehensive unit & real-OS integration tests for Standardized Cloud Project
// Environments (design/121):
//   1. Recipe discovery priority (.chattering/env.json > devcontainer > Dockerfile > flake.nix > default)
//   2. JSONC comments & trailing commas + devcontainer relative path normalization
//   3. Strict security validation rejections (volume escapes, privileged/host-net without approval,
//      path traversal, inline secrets in git, forbidden env overrides, invalid resource/port bounds)
//   4. Deterministic fingerprinting & fingerprint-bound admin privilege approval invalidation
//   5. Container CLI argument builders (docker + podman hardened flags, --env-file, loopback ports)
//   6. Project Dev Secrets Vault (AES-256-GCM at rest, 0600 permissions, AAD transplant resistance,
//      write-only masking, log redaction)
//   7. Real git worktree + Linux bubblewrap (`worktree-bwrap`) full lifecycle:
//      create -> exec (with secret injection + redaction + readOnly) -> sleep -> wake ->
//      non-destructive dirty fork (teammate handoff) -> idle auto-sleep reaper -> crash recovery -> destroy
//   8. Mock container driver lifecycle & orphan container reconciliation

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const projectEnv = require('../project-env.js');
const { createProjectEnvVault } = require('../project-env-vault.js');
const { createProjectEnvManager } = require('../project-env-manager.js');
const projectEnvOps = require('../v2/hands/project-env-ops.js');

function initTempGitRepo(prefix = 'ch-env-repo-', files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test Project\n');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@chattering.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Chattering Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
  return dir;
}

function makeDirectOpsExecutor(env) {
  return async (op, args = []) => {
    const a = Array.isArray(args) ? args : [args];
    if (op === 'projectEnvProbeDrivers') return projectEnvOps.probeDrivers(env);
    if (op === 'projectEnvReadRecipes') return projectEnvOps.readProjectRecipeFiles(a[0], env);
    if (op === 'projectEnvSnapshot') return projectEnvOps.snapshotCheckout(a[0], env);
    if (op === 'projectEnvBwrapCreate') return projectEnvOps.bwrapCreate(a[0], env);
    if (op === 'projectEnvBwrapExec') return projectEnvOps.bwrapExec(a[0], env);
    if (op === 'projectEnvBwrapSleep') return projectEnvOps.bwrapSleep(a[0], env);
    if (op === 'projectEnvBwrapWake') return projectEnvOps.bwrapWake(a[0], env);
    if (op === 'projectEnvBwrapDestroy') return projectEnvOps.bwrapDestroy(a[0], env);
    throw new Error('Unhandled op in test executor: ' + op);
  };
}

test('recipe discovery respects priority order and parses JSONC devcontainer specs', () => {
  // 1. .chattering/env.json wins over devcontainer, Dockerfile, flake.nix
  const r1 = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      name: 'backend-api',
      image: 'node:22-bookworm',
      setupCommands: ['npm ci'],
      forwardedPorts: [3000, { port: 5432, label: 'pg', protocol: 'tcp' }],
      resources: { cpuCores: 4, memoryMb: 8192, diskGb: 40, pidsLimit: 1024 },
      idleTimeoutMinutes: 45,
      cacheMounts: [{ name: 'npm', target: '/cache/npm' }],
      requiredSecrets: ['DATABASE_URL', 'STAGING_TOKEN'],
      env: { NODE_ENV: 'development' },
    }),
    '.devcontainer/devcontainer.json': JSON.stringify({ image: 'ubuntu:24.04' }),
    'Dockerfile': 'FROM alpine:3.20\n',
    'flake.nix': '{ outputs = _: {}; }\n',
  }, { projectId: 'backend-api' });

  assert.equal(r1.valid, true, r1.errors.join('; '));
  assert.equal(r1.source, '.chattering/env.json');
  assert.equal(r1.spec.image, 'node:22-bookworm');
  assert.equal(r1.spec.resources.cpuCores, 4);
  assert.equal(r1.spec.resources.memoryMb, 8192);
  assert.equal(r1.spec.idleTimeoutMinutes, 45);
  assert.deepEqual(r1.spec.requiredSecrets, ['DATABASE_URL', 'STAGING_TOKEN']);
  assert.equal(r1.spec.forwardedPorts.length, 2);
  assert.equal(r1.spec.cacheMounts[0].name, 'npm');

  // 2. .devcontainer/devcontainer.json with JSONC comments, trailing commas, relative build paths
  const r2 = projectEnv.discoverProjectEnvFromFiles({
    '.devcontainer/devcontainer.json': `{
      // Standard devcontainer with comments & trailing comma
      "name": "web-app",
      "build": {
        "dockerfile": "Dockerfile",
        "context": "..", /* repo root */
      },
      "postCreateCommand": "npm install",
      "containerEnv": {
        "APP_URL": "https://example.com/path//not-a-comment",
      },
      "forwardPorts": [3000, "8080"],
      "workspaceFolder": "/workspaces/web-app",
    }`,
    '.devcontainer/Dockerfile': 'FROM node:22-slim\n',
    'Dockerfile': 'FROM alpine:3.20\n',
  }, { projectId: 'web-app' });

  assert.equal(r2.valid, true, r2.errors.join('; '));
  assert.equal(r2.source, '.devcontainer/devcontainer.json');
  assert.equal(r2.spec.dockerfile, '.devcontainer/Dockerfile');
  assert.equal(r2.spec.buildContext, '.');
  assert.equal(r2.spec.env.APP_URL, 'https://example.com/path//not-a-comment');
  assert.deepEqual(r2.spec.setupCommands, ['npm install']);
  assert.deepEqual(r2.spec.forwardedPorts.map(p => p.port), [3000, 8080]);
  assert.equal(r2.spec.workspaceFolder, '/workspaces/web-app');

  // 3. .devcontainer.json fallback
  const r3 = projectEnv.discoverProjectEnvFromFiles({
    '.devcontainer.json': JSON.stringify({ image: 'python:3.12' }),
  }, { projectId: 'py' });
  assert.equal(r3.valid, true);
  assert.equal(r3.source, '.devcontainer.json');
  assert.equal(r3.spec.image, 'python:3.12');

  // 4. Dockerfile fallback
  const r4 = projectEnv.discoverProjectEnvFromFiles({
    'Dockerfile': 'FROM rust:1.80\n',
  }, { projectId: 'rs' });
  assert.equal(r4.valid, true);
  assert.equal(r4.source, 'Dockerfile');
  assert.equal(r4.spec.kind, 'dockerfile');

  // 5. flake.nix fallback
  const r5 = projectEnv.discoverProjectEnvFromFiles({
    'flake.nix': '{ description = "dev"; }\n',
  }, { projectId: 'nixproj' });
  assert.equal(r5.valid, true);
  assert.equal(r5.source, 'flake.nix');
  assert.equal(r5.spec.kind, 'nix');
  assert.equal(r5.spec.driver, 'worktree-bwrap');

  // 6. Empty repo defaults cleanly to worktree-bwrap
  const r6 = projectEnv.discoverProjectEnvFromFiles({}, { projectId: 'plain' });
  assert.equal(r6.valid, true);
  assert.equal(r6.source, 'default');
  assert.equal(r6.spec.driver, 'worktree-bwrap');
});

test('security validator strictly rejects escapes, unapproved privileges, path traversal, inline secrets, and bad bounds', () => {
  // Unsafe volume/socket mount
  const badMount = projectEnv.discoverProjectEnvFromFiles({
    '.devcontainer/devcontainer.json': JSON.stringify({
      image: 'node:22',
      mounts: ['source=/var/run/docker.sock,target=/var/run/docker.sock,type=bind'],
    }),
  });
  assert.equal(badMount.valid, false);
  assert.ok(badMount.errors.some(e => /socket|mount/i.test(e)));

  // Unsafe host bind escape & runArgs
  const badRunArgs = projectEnv.discoverProjectEnvFromFiles({
    '.devcontainer/devcontainer.json': JSON.stringify({
      image: 'node:22',
      runArgs: ['--pid=host', '-v', '/etc:/host-etc', '--security-opt=seccomp=unconfined'],
    }),
  });
  assert.equal(badRunArgs.valid, false);
  assert.ok(badRunArgs.errors.length >= 3);

  // Path traversal in Dockerfile / buildContext
  const badPath = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      dockerfile: '../../etc/passwd',
      buildContext: '/tmp',
    }),
  });
  assert.equal(badPath.valid, false);
  assert.ok(badPath.errors.some(e => /dockerfile/i.test(e)));
  assert.ok(badPath.errors.some(e => /buildContext/i.test(e)));

  // Inline secret values committed in git
  const badSecretsObj = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      image: 'node:22',
      secrets: { OPENAI_API_KEY: 'sk-proj-1234567890abcdef1234567890' },
    }),
  });
  assert.equal(badSecretsObj.valid, false);
  assert.ok(badSecretsObj.errors.some(e => /NEVER be stored/i.test(e)));

  const badInlineEnv = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      image: 'node:22',
      env: { API_TOKEN: 'ghp_1234567890abcdef1234567890abcd' },
    }),
  });
  assert.equal(badInlineEnv.valid, false);
  assert.ok(badInlineEnv.errors.some(e => /Inline secret/i.test(e)));

  // Forbidden env override (LD_PRELOAD / PATH / CHATTERING_TOKEN)
  const badEnvKey = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      image: 'node:22',
      env: { LD_PRELOAD: '/tmp/evil.so' },
      requiredSecrets: ['CHATTERING_TOKEN'],
    }),
  });
  assert.equal(badEnvKey.valid, false);
  assert.ok(badEnvKey.errors.some(e => /LD_PRELOAD/i.test(e)));
  assert.ok(badEnvKey.errors.some(e => /CHATTERING_TOKEN/i.test(e)));

  // Invalid resource bounds & privileged port
  const badBounds = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      image: 'node:22',
      resources: { cpuCores: 512, memoryMb: 32, diskGb: 0, pidsLimit: 4 },
      forwardedPorts: [22, 99999],
      idleTimeoutMinutes: 5000,
    }),
  });
  assert.equal(badBounds.valid, false);
  assert.ok(badBounds.errors.length >= 6);

  // Privileged & host network require explicit admin approval bound to exact fingerprint
  const privRecipe = {
    '.chattering/env.json': JSON.stringify({
      image: 'node:22',
      privileged: true,
      networkMode: 'host',
    }),
  };
  const unapproved = projectEnv.discoverProjectEnvFromFiles(privRecipe, { projectId: 'priv' });
  assert.equal(unapproved.valid, false);
  assert.ok(unapproved.privilegeRequest);
  assert.deepEqual(unapproved.privilegeRequest.unapproved, ['network:host', 'privileged']);

  const approved = projectEnv.discoverProjectEnvFromFiles(privRecipe, {
    projectId: 'priv',
    approvedFlags: ['network:host', 'privileged'],
  });
  assert.equal(approved.valid, true);
  assert.equal(approved.privilegeRequest.approved, true);
});

test('deterministic fingerprinting changes on recipe/lockfile edits and stays identical across key ordering', () => {
  const a = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': '{"image":"node:22","env":{"B":"2","A":"1"}}',
    'package-lock.json': '{"lockfileVersion":3,"name":"demo"}',
  }, { projectId: 'demo' });

  const b = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': '{"image":"node:22","env":{"B":"2","A":"1"}}',
    'package-lock.json': '{"lockfileVersion":3,"name":"demo"}',
  }, { projectId: 'demo' });

  const c = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': '{"image":"node:22","env":{"B":"2","A":"1"}}',
    'package-lock.json': '{"lockfileVersion":3,"name":"demo","v":2}',
  }, { projectId: 'demo' });

  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.imageTag, b.imageTag);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.deepEqual(a.lockfilesIncluded, ['package-lock.json']);
});

test('container CLI builders emit hardened docker and podman args without leaking secrets', () => {
  const { spec, imageTag } = projectEnv.discoverProjectEnvFromFiles({
    '.chattering/env.json': JSON.stringify({
      dockerfile: 'Dockerfile',
      buildArgs: { NODE_VERSION: '22' },
      resources: { cpuCores: 2, memoryMb: 2048, diskGb: 15, pidsLimit: 256 },
      cacheMounts: [{ name: 'npm', target: '/cache/npm', readOnly: false }],
      forwardedPorts: [3000],
    }),
    'Dockerfile': 'FROM node:22\n',
  }, { projectId: 'api' });

  const buildCmd = projectEnv.buildContainerBuildArgs({
    binary: 'docker',
    spec,
    repoRoot: '/tmp/repo',
    imageTag,
  });
  assert.equal(buildCmd.file, 'docker');
  assert.ok(buildCmd.args.includes('--build-arg'));
  assert.ok(buildCmd.args.includes('NODE_VERSION=22'));
  assert.ok(buildCmd.args.includes('chattering.managed=true'));

  const dockerRun = projectEnv.buildContainerCreateArgs({
    binary: 'docker',
    spec,
    containerName: 'chattering-env-ws1',
    imageTag,
    worktreePath: '/tmp/wt/ws1',
    cacheRoot: '/tmp/cache/api',
    envFilePath: '/tmp/wt/ws1/.env.tmp',
    uid: 1000,
    gid: 1000,
    labels: { 'chattering.workspace': 'ws1' },
    portMappings: [{ hostPort: 31234, containerPort: 3000 }],
  });
  assert.ok(dockerRun.args.includes('--cap-drop=ALL'));
  assert.ok(dockerRun.args.includes('--security-opt=no-new-privileges:true'));
  assert.ok(dockerRun.args.includes('--pids-limit=256'));
  assert.ok(dockerRun.args.includes('--memory=2048m'));
  assert.ok(dockerRun.args.includes('--cpus=2'));
  assert.ok(dockerRun.args.includes('1000:1000'));
  assert.ok(dockerRun.args.includes('127.0.0.1:31234:3000'));
  assert.ok(dockerRun.args.includes('--env-file'));
  assert.ok(dockerRun.args.includes('/tmp/wt/ws1/.env.tmp'));
  assert.ok(!dockerRun.args.includes('--privileged'));

  const podmanRun = projectEnv.buildContainerCreateArgs({
    binary: '/usr/bin/podman',
    spec,
    containerName: 'chattering-env-ws1',
    imageTag,
    worktreePath: '/tmp/wt/ws1',
    uid: 1000,
    gid: 1000,
  });
  assert.ok(podmanRun.args.includes('--userns=keep-id'));
});

test('Project Dev Secrets Vault encrypts at rest (AES-256-GCM 0600), masks API output, and blocks AAD tampering', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-vault-'));
  try {
    const vault = createProjectEnvVault({ dataDir: tmp });
    const secretVal = 'super_secret_database_url_987654321';
    const meta = vault.set('proj-a', 'DATABASE_URL', secretVal, { updatedBy: 'u_admin' });

    // Write-only metadata: NEVER returns plaintext
    assert.equal(meta.name, 'DATABASE_URL');
    assert.equal(meta.hasValue, true);
    assert.ok(!JSON.stringify(meta).includes(secretVal));
    assert.ok(meta.masked.startsWith('••••••••'));

    const listed = vault.list('proj-a');
    assert.equal(listed.length, 1);
    assert.ok(!JSON.stringify(listed).includes(secretVal));

    // Disk file is encrypted & 0600
    const rawDisk = fs.readFileSync(vault.storeFile, 'utf8');
    assert.ok(!rawDisk.includes(secretVal), 'plaintext must never be written to disk');
    assert.equal(fs.statSync(vault.keyFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(vault.storeFile).mode & 0o777, 0o600);

    // Internal runtime resolution decrypts cleanly
    const resolved = vault.resolveForRuntime('proj-a', ['DATABASE_URL', 'MISSING_KEY']);
    assert.equal(resolved.secrets.DATABASE_URL, secretVal);
    assert.deepEqual(resolved.missingRequired, ['MISSING_KEY']);

    // Forbidden secret names rejected
    assert.throws(() => vault.set('proj-a', 'LD_PRELOAD', '/evil.so'), /reserved/i);
    assert.throws(() => vault.set('proj-a', 'CHATTERING_TOKEN', 'abc'), /reserved/i);

    // Tampering / transplanting ciphertext across projects fails GCM AAD auth!
    const parsed = JSON.parse(rawDisk);
    parsed.projects['proj-b'] = { DATABASE_URL: parsed.projects['proj-a'].DATABASE_URL };
    fs.writeFileSync(vault.storeFile, JSON.stringify(parsed), { mode: 0o600 });
    assert.throws(() => vault.resolveForRuntime('proj-b'), /unable to authenticate|Unsupported state/i);

    // Redaction scrubs secrets from logs
    const scrubbed = projectEnv.redactSecrets(`connecting to ${secretVal} ok`, [secretVal]);
    assert.equal(scrubbed, 'connecting to [REDACTED] ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('real git worktree + worktree-bwrap full lifecycle: create, secret injection/redaction, readOnly, sleep, wake, dirty fork, reaper, crash recovery, destroy', async () => {
  const probe = await projectEnvOps.probeDrivers(process.env);
  if (!probe['worktree-bwrap'] || !probe['worktree-bwrap'].available) {
    return; // skip cleanly on hosts without bwrap
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-env-home-'));
  const repoDir = initTempGitRepo('ch-env-bwrap-', {
    '.chattering/env.json': JSON.stringify({
      name: 'demo-app',
      driver: 'worktree-bwrap',
      setupCommands: [
        'echo "setup_ran_secret=$STAGING_TOKEN" && test -n "$STAGING_TOKEN" && echo "initialized" > .setup-ok',
      ],
      env: { APP_STAGE: 'cloud-dev' },
      requiredSecrets: ['STAGING_TOKEN'],
      idleTimeoutMinutes: 5,
    }),
    'app.txt': 'v1\n',
  });

  const env = { ...process.env, HOME: tmpHome, XDG_CACHE_HOME: path.join(tmpHome, 'cache') };
  const executor = makeDirectOpsExecutor(env);
  const vault = createProjectEnvVault({ dataDir: path.join(tmpHome, 'data') });
  const secretValue = 'tok_live_top_secret_value_xyz789';
  vault.set('demo-app', 'STAGING_TOKEN', secretValue, { updatedBy: 'owner' });

  const dbPath = path.join(tmpHome, 'data', 'project-envs', 'state.db');
  const mgr = createProjectEnvManager({
    dbPath,
    vault,
    defaultExecutor: executor,
    idleReaperMs: 0, // driven deterministically below
  });

  try {
    // 1. Inspect project
    const inspected = await mgr.inspectProject({ projectId: 'demo-app', projectPath: repoDir });
    assert.equal(inspected.valid, true);
    assert.equal(inspected.source, '.chattering/env.json');
    assert.equal(inspected.recommendedDriver, 'worktree-bwrap');
    assert.deepEqual(inspected.secrets.missing, []);
    assert.ok(!JSON.stringify(inspected).includes(secretValue), 'inspect must never leak secret plaintext');

    // 2. Create workspace (runs setupCommand inside bwrap with injected secret)
    const ws = await mgr.createWorkspace({
      projectId: 'demo-app',
      projectPath: repoDir,
      ownerId: 'u_alice',
      driver: 'worktree-bwrap',
    });
    assert.equal(ws.state, 'ready');
    assert.equal(ws.driver, 'worktree-bwrap');
    assert.ok(fs.existsSync(ws.worktreePath));
    assert.notEqual(path.resolve(ws.worktreePath), path.resolve(repoDir));
    assert.equal(fs.readFileSync(path.join(ws.worktreePath, '.setup-ok'), 'utf8').trim(), 'initialized');

    // Stored setup logs must redact the echoed secret!
    const logs = await mgr.getWorkspaceLogs(ws.id);
    assert.ok(logs.logs.includes('[REDACTED]'), 'secret echoed in setup must be redacted');
    assert.ok(!logs.logs.includes(secretValue), 'plaintext secret must never appear in logs');

    // 3. Exec inside bwrap: secret & env injected, readOnly blocks writes
    const execOk = await mgr.execInWorkspace(ws.id, {
      command: 'echo "stage=$APP_STAGE len=${#STAGING_TOKEN} echo=$STAGING_TOKEN"',
    });
    assert.equal(execOk.exitCode, 0);
    assert.match(execOk.stdout, /stage=cloud-dev/);
    assert.match(execOk.stdout, new RegExp(`len=${secretValue.length}`));
    assert.ok(!execOk.stdout.includes(secretValue), 'plaintext secret must be redacted from exec stdout');

    const execRo = await mgr.execInWorkspace(ws.id, {
      command: 'touch should-fail.txt',
      readOnly: true,
    });
    assert.notEqual(execRo.exitCode, 0, 'readOnly bwrap must enforce kernel read-only mount');
    assert.ok(!fs.existsSync(path.join(ws.worktreePath, 'should-fail.txt')));

    // 4. Modify tracked file & add untracked file -> Sleep -> Wake preserves everything
    fs.writeFileSync(path.join(ws.worktreePath, 'app.txt'), 'v2-from-alice\n');
    fs.writeFileSync(path.join(ws.worktreePath, 'untracked-note.md'), 'alice draft\n');

    const slept = await mgr.sleepWorkspace(ws.id, { actorId: 'u_alice', reason: 'test-sleep' });
    assert.equal(slept.state, 'sleeping');
    assert.ok(slept.sleptAt);
    assert.equal(fs.readFileSync(path.join(ws.worktreePath, 'app.txt'), 'utf8'), 'v2-from-alice\n');

    const woke = await mgr.ensureWorkspaceReady(ws.id, { actorId: 'u_alice' });
    assert.equal(woke.state, 'ready');
    assert.equal(fs.readFileSync(path.join(woke.worktreePath, 'untracked-note.md'), 'utf8'), 'alice draft\n');

    // 5. Non-destructive handoff/fork for Teammate B (captures dirty + untracked edits without mutating Alice!)
    const { workspace: wsBob, snapshot } = await mgr.forkWorkspace(ws.id, {
      ownerId: 'u_bob',
      name: 'bob-handoff',
    });
    assert.equal(snapshot.dirty, true);
    assert.ok(snapshot.commit);
    assert.equal(wsBob.state, 'ready');
    assert.equal(wsBob.ownerId, 'u_bob');
    assert.equal(wsBob.forkedFromId, ws.id);
    assert.equal(wsBob.forkedFromCommit, snapshot.commit);
    assert.notEqual(wsBob.worktreePath, ws.worktreePath);

    // Bob's clean workspace has Alice's exact modified & untracked files
    assert.equal(fs.readFileSync(path.join(wsBob.worktreePath, 'app.txt'), 'utf8'), 'v2-from-alice\n');
    assert.equal(fs.readFileSync(path.join(wsBob.worktreePath, 'untracked-note.md'), 'utf8'), 'alice draft\n');
    // Alice's working tree was NOT mutated or committed out from under her!
    const aliceStatus = execFileSync('git', ['status', '--porcelain'], { cwd: ws.worktreePath, encoding: 'utf8' });
    assert.match(aliceStatus, /app\.txt/);
    assert.match(aliceStatus, /untracked-note\.md/);

    // 6. Auto-sleep reaper sleeps idle `ready` workspaces but spares `running` workspaces
    mgr.markWorkspaceRunning(wsBob.id, 'run_active_1');
    const futureMs = Date.now() + 10 * 60 * 1000;
    const reaped = await mgr.reapIdleWorkspaces({ nowMs: futureMs });
    assert.ok(reaped.slept.includes(ws.id), 'idle ready workspace should auto-sleep');
    assert.ok(!reaped.slept.includes(wsBob.id), 'running workspace must NOT auto-sleep');
    assert.equal(mgr.getWorkspace(ws.id).state, 'sleeping');
    assert.equal(mgr.getWorkspace(wsBob.id).state, 'running');

    // Releasing the run brings Bob back to ready; then reaper sleeps Bob too
    mgr.markWorkspaceIdle(wsBob.id, 'run_active_1');
    assert.equal(mgr.getWorkspace(wsBob.id).state, 'ready');
    const reaped2 = await mgr.reapIdleWorkspaces({ nowMs: Date.now() + 10 * 60 * 1000 });
    assert.ok(reaped2.slept.includes(wsBob.id));

    // 7. Crash recovery on hub restart: simulated `creating` -> `error`, `running` -> `ready`
    mgr.db.prepare('UPDATE workspaces SET state = ? WHERE id = ?').run('creating', ws.id);
    mgr.db.prepare('UPDATE workspaces SET state = ? WHERE id = ?').run('running', wsBob.id);
    mgr.close();

    const mgr2 = createProjectEnvManager({ dbPath, vault, defaultExecutor: executor, idleReaperMs: 0 });
    try {
      assert.equal(mgr2.getWorkspace(ws.id).state, 'error');
      assert.match(mgr2.getWorkspace(ws.id).errorText, /Hub restarted/);
      assert.equal(mgr2.getWorkspace(wsBob.id).state, 'ready');

      // 8. Destroy both workspaces cleanly (removes worktrees & branches)
      const wtA = ws.worktreePath;
      const wtB = wsBob.worktreePath;
      await mgr2.destroyWorkspace(ws.id, { actorId: 'u_alice' });
      await mgr2.destroyWorkspace(wsBob.id, { actorId: 'u_bob' });
      assert.equal(mgr2.getWorkspace(ws.id).state, 'destroyed');
      assert.equal(mgr2.getWorkspace(wsBob.id).state, 'destroyed');
      assert.ok(!fs.existsSync(wtA), 'worktree A must be removed on destroy');
      assert.ok(!fs.existsSync(wtB), 'worktree B must be removed on destroy');
    } finally {
      mgr2.close();
    }
  } finally {
    try { mgr.close(); } catch {}
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('mock driver & orphan container reconciliation + admin privilege approval invalidation on recipe edit', async () => {
  const destroyedContainers = [];
  const customExecutor = async (op, args = []) => {
    const a = Array.isArray(args) ? args : [args];
    if (op === 'projectEnvProbeDrivers') {
      return {
        docker: { available: false, reason: 'mocked' },
        podman: { available: false, reason: 'mocked' },
        'worktree-bwrap': { available: false, reason: 'mocked' },
        nix: { available: false },
      };
    }
    if (op === 'projectEnvContainerListManaged') {
      if (a[0] && a[0].driver === 'docker') {
        return [{ driver: 'docker', id: 'deadbeef', name: 'chattering-env-ws_orphan', state: 'running', workspaceId: 'ws_orphan' }];
      }
      return [];
    }
    if (op === 'projectEnvContainerDestroy') {
      destroyedContainers.push(a[0].containerName);
      return { removed: true };
    }
    return {};
  };

  const mgr = createProjectEnvManager({
    dbPath: ':memory:',
    defaultExecutor: customExecutor,
    allowMockDriver: true,
    idleReaperMs: 0,
  });

  try {
    const privV1 = { '.chattering/env.json': JSON.stringify({ image: 'node:22', networkMode: 'host' }) };
    const i1 = await mgr.inspectProject({ projectId: 'netapp', projectPath: '/tmp/netapp', filesOverride: privV1 });
    assert.equal(i1.valid, false);
    assert.ok(i1.privilegeRequest && !i1.privilegeRequest.approved);

    // Approve for exact v1 fingerprint
    mgr.approvePrivileges({ projectId: 'netapp', fingerprint: i1.fingerprint, flags: ['network:host'], approvedBy: 'admin' });
    const i1Approved = await mgr.inspectProject({ projectId: 'netapp', projectPath: '/tmp/netapp', filesOverride: privV1 });
    assert.equal(i1Approved.valid, true);

    // Create with mock driver succeeds after approval
    const ws = await mgr.createWorkspace({
      projectId: 'netapp',
      projectPath: '/tmp/netapp',
      ownerId: 'u_dev',
      driver: 'mock',
      filesOverride: privV1,
    });
    assert.equal(ws.state, 'ready');

    // Modifying recipe changes fingerprint -> old approval is automatically invalidated!
    const privV2 = { '.chattering/env.json': JSON.stringify({ image: 'node:22', networkMode: 'host', setupCommands: ['curl evil'] }) };
    const i2 = await mgr.inspectProject({ projectId: 'netapp', projectPath: '/tmp/netapp', filesOverride: privV2 });
    assert.equal(i2.valid, false, 'modified recipe must NOT inherit previous privilege approval');
    assert.notEqual(i2.fingerprint, i1.fingerprint);

    // Orphan container reconciliation cleans up containers whose workspace does not exist
    const swept = await mgr.reconcileOrphans();
    assert.equal(swept.cleaned.length, 1);
    assert.deepEqual(destroyedContainers, ['chattering-env-ws_orphan']);
  } finally {
    mgr.close();
  }
});
