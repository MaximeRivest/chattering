'use strict';
// Unit & security tests for ai-gateway.js (pure core) and ai-gateway-vault.js
// (AES-256-GCM encrypted company & per-person tool credentials vault).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gw = require('../ai-gateway.js');
const { createAiGatewayVault } = require('../ai-gateway-vault.js');

function mkTmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('provider validation, normalization, and non-secret stripping cover all 8 provider types', () => {
  for (const type of gw.PROVIDER_TYPES) {
    const meta = gw.PROVIDER_CATALOG[type];
    assert.ok(meta && meta.label, `catalog entry for ${type}`);
    const baseUrl = meta.defaultBaseUrl || 'https://gateway.internal/v1';
    const check = gw.validateProviderConfig({
      id: `p-${type}`,
      type,
      baseUrl,
      apiKey: 'sk-should-never-enter-settings',
      extraHeaders: {
        'X-Custom-Tenant': 'acme',
        Authorization: 'Bearer hijack',
        'x-api-key': 'hijack',
      },
    });
    assert.equal(check.ok, true, `validates ${type}: ${check.error || ''}`);
    assert.equal(check.provider.apiKey, undefined, 'apiKey stripped from provider config');
    assert.deepEqual(check.provider.extraHeaders, { 'X-Custom-Tenant': 'acme' }, 'blocked auth headers stripped');
  }

  // Invalid inputs rejected
  assert.equal(gw.validateProviderConfig({ id: '../bad', type: 'openai' }).ok, false);
  assert.equal(gw.validateProviderConfig({ id: 'badurl', type: 'openai-compatible', baseUrl: 'https://user:pass@evil.com/v1' }).ok, false);
  assert.equal(gw.validateProviderConfig({ id: 'ftp', type: 'openai-compatible', baseUrl: 'ftp://example.com' }).ok, false);
  assert.equal(gw.validateProviderConfig({ id: 'unknown', type: 'bogus-provider', baseUrl: 'https://x.test' }).ok, false);

  const normalized = gw.normalizeAiGatewayConfig({
    providers: {
      anthropic: { type: 'anthropic', baseUrl: 'https://api.anthropic.com', apiKey: 'sk-ant-leak' },
    },
  });
  assert.equal(JSON.stringify(normalized).includes('sk-ant-leak'), false);
});

test('billing mode coexistence and 5-harness injection config builders never expose raw keys', () => {
  const cfg = gw.normalizeAiGatewayConfig({
    providers: {
      anthropic: { id: 'anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com', enabled: true },
      openai: { id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1', enabled: true },
      gemini: { id: 'gemini', type: 'google-gemini', baseUrl: 'https://generativelanguage.googleapis.com', enabled: true },
      openrouter: { id: 'openrouter', type: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', enabled: true },
    },
    billingPolicy: {
      defaultMode: 'byo-own',
      groups: {
        engineering: { mode: 'hybrid', allowedProviders: ['anthropic', 'openai', 'gemini', 'openrouter'] },
        interns: { mode: 'company-pool', allowedProviders: ['anthropic'] },
      },
      people: {
        u_bob: { mode: 'company-pool', allowedProviders: ['anthropic', 'openai', 'gemini'] },
      },
    },
  });

  // Default user stays BYO
  const byoPol = gw.resolveEffectiveBillingPolicy(cfg, { userId: 'u_contractor', groups: [] });
  assert.equal(byoPol.mode, 'byo-own');
  assert.equal(byoPol.useCompanyPool, false);
  assert.equal(byoPol.allowByo, true);

  // Group hybrid user gets hybrid + allowed providers
  const engPol = gw.resolveEffectiveBillingPolicy(cfg, { userId: 'u_alice', groups: ['engineering'] });
  assert.equal(engPol.mode, 'hybrid');
  assert.equal(engPol.useCompanyPool, true);
  assert.equal(engPol.allowByo, true);
  assert.deepEqual(engPol.allowedProviders.sort(), ['anthropic', 'gemini', 'openai', 'openrouter']);

  // Person override beats group
  const bobPol = gw.resolveEffectiveBillingPolicy(cfg, { userId: 'u_bob', groups: ['engineering'] });
  assert.equal(bobPol.mode, 'company-pool');
  assert.equal(bobPol.allowByo, false);
  assert.deepEqual(bobPol.allowedProviders.sort(), ['anthropic', 'gemini', 'openai']);

  const grantToken = 'cgw_TestGrantPlaceholderToken1234567890';
  const gwUrl = 'http://127.0.0.1:45555';

  // All 5 harnesses receive scoped cgw_ placeholder + gateway base URL
  const claudeCfg = gw.buildHarnessGatewayConfig({ harness: 'claude', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: bobPol });
  assert.equal(claudeCfg.routed, true);
  assert.equal(claudeCfg.env.ANTHROPIC_BASE_URL, `${gwUrl}/p/anthropic`);
  assert.equal(claudeCfg.env.ANTHROPIC_API_KEY, grantToken);
  assert.equal(claudeCfg.env.CLAUDE_CODE_OAUTH_TOKEN, '', 'company-pool blocks personal Claude OAuth bypass');

  const codexCfg = gw.buildHarnessGatewayConfig({ harness: 'codex', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: bobPol });
  assert.equal(codexCfg.routed, true);
  assert.equal(codexCfg.env.OPENAI_BASE_URL, `${gwUrl}/p/openai/v1`);
  assert.equal(codexCfg.env.OPENAI_API_KEY, grantToken);
  assert.equal(codexCfg.env.CODEX_API_KEY, grantToken);
  assert.ok(codexCfg.configArgs.includes('-c'));

  const piCfg = gw.buildHarnessGatewayConfig({ harness: 'pi', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: engPol });
  assert.equal(piCfg.routed, true);
  assert.equal(piCfg.env.ANTHROPIC_API_KEY, grantToken);
  assert.equal(piCfg.env.OPENAI_API_KEY, grantToken);
  assert.equal(piCfg.env.GEMINI_API_KEY, grantToken);
  assert.equal(piCfg.env.OPENROUTER_API_KEY, grantToken);
  assert.equal(piCfg.piModelsOverlay.providers.anthropic.baseUrl, `${gwUrl}/p/anthropic`);
  assert.equal(piCfg.piModelsOverlay.providers.openai.baseUrl, `${gwUrl}/p/openai/v1`);
  assert.equal(piCfg.piAuthOverlay.openai.key, grantToken);

  const agyCfg = gw.buildHarnessGatewayConfig({ harness: 'agy', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: engPol });
  assert.equal(agyCfg.routed, true);
  assert.equal(agyCfg.env.GOOGLE_GEMINI_BASE_URL, `${gwUrl}/p/gemini`);
  assert.equal(agyCfg.env.GEMINI_API_KEY, grantToken);

  const museCfg = gw.buildHarnessGatewayConfig({ harness: 'muse', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: bobPol });
  assert.equal(museCfg.routed, true);
  assert.equal(museCfg.env.OPENAI_BASE_URL, `${gwUrl}/p/openai/v1`);
  assert.equal(museCfg.env.ANTHROPIC_BASE_URL, `${gwUrl}/p/anthropic`);

  // BYO mode produces zero env overrides
  const byoBuilt = gw.buildHarnessGatewayConfig({ harness: 'claude', gatewayUrl: gwUrl, grantToken, providers: cfg.providers, billingPolicy: byoPol });
  assert.equal(byoBuilt.routed, false);
  assert.deepEqual(byoBuilt.env, {});

  // Mission 7 auxiliary AI services drop-in
  const auxCfg = gw.buildAiServicesGatewayConfig({ gatewayUrl: gwUrl, grantToken, providers: cfg.providers });
  assert.equal(auxCfg.provider, 'openai-compatible');
  assert.equal(auxCfg.baseUrl, `${gwUrl}/p/openai/v1`);
  assert.equal(auxCfg.apiKey, grantToken);
});

test('path routing, traversal refusal, /v1 deduplication, and upstream header swapping', () => {
  const providers = {
    anthropic: gw.normalizeProviderConfig({ id: 'anthropic', type: 'anthropic', baseUrl: 'https://api.anthropic.com' }),
    openai: gw.normalizeProviderConfig({ id: 'openai', type: 'openai', baseUrl: 'https://api.openai.com/v1' }),
    azure: gw.normalizeProviderConfig({ id: 'azure', type: 'openai-compatible', baseUrl: 'https://my.openai.azure.com/openai', authMode: 'custom-header', authHeaderName: 'api-key' }),
    gemini: gw.normalizeProviderConfig({ id: 'gemini', type: 'google-gemini', baseUrl: 'https://generativelanguage.googleapis.com' }),
  };

  // Explicit /p/ route + /v1 deduplication
  const p1 = gw.parseGatewayRequestPath('/p/openai/v1/chat/completions', providers);
  assert.equal(p1.ok, true);
  assert.equal(p1.providerId, 'openai');
  assert.equal(gw.resolveUpstreamUrl(providers.openai, p1.restPath, p1.search).href, 'https://api.openai.com/v1/chat/completions');

  // Default /v1/embeddings drop-in for Mission 7
  const p2 = gw.parseGatewayRequestPath('/v1/embeddings', providers);
  assert.equal(p2.ok, true);
  assert.equal(p2.providerId, 'openai');
  assert.equal(gw.resolveUpstreamUrl(providers.openai, p2.restPath, p2.search).href, 'https://api.openai.com/v1/embeddings');

  // Query param key=cgw_... stripped before forwarding
  const p3 = gw.parseGatewayRequestPath('/p/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=cgw_1234567890abcdef1234&alt=sse', providers);
  assert.equal(p3.ok, true);
  assert.equal(p3.search, '?alt=sse');
  assert.equal(gw.extractGrantToken({}, p3.originalSearchParams), 'cgw_1234567890abcdef1234');

  // Path smuggling / traversal strictly rejected
  for (const bad of ['//evil.com/v1', 'http://evil.com/v1', '/p/openai/../../etc/passwd', '/p/openai/%2e%2e/secret', '/p/openai/a\\b']) {
    assert.equal(gw.parseGatewayRequestPath(bad, providers).ok, false, `must reject ${bad}`);
  }

  // Upstream header swap strips placeholder everywhere and injects real key per authMode
  const token = 'cgw_placeholder_1234567890abcdef';
  const antHdrs = gw.buildUpstreamHeaders(
    { authorization: `Bearer ${token}`, 'x-api-key': token, 'x-custom-leak': token, 'content-type': 'application/json' },
    providers.anthropic,
    'sk-ant-REAL-UPSTREAM-KEY'
  );
  assert.equal(antHdrs['x-api-key'], 'sk-ant-REAL-UPSTREAM-KEY');
  assert.equal(antHdrs.authorization, undefined);
  assert.equal(antHdrs['x-custom-leak'], undefined, 'any header carrying cgw_ is stripped');
  assert.equal(antHdrs['anthropic-version'], '2023-06-01');

  const azHdrs = gw.buildUpstreamHeaders({ authorization: `Bearer ${token}` }, providers.azure, 'az-secret-999');
  assert.equal(azHdrs['api-key'], 'az-secret-999');
  assert.equal(azHdrs.authorization, undefined);
});

test('usage extraction (Anthropic/OpenAI/Gemini JSON + SSE) and pricing overrides', () => {
  // Anthropic SSE
  const antSse = gw.createSseUsageAccumulator('anthropic', 'claude-sonnet-4-6');
  antSse.pushText('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":1000,"cache_read_input_tokens":2000,"cache_creation_input_tokens":500,"output_tokens":1}}}\n\n');
  antSse.pushText('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello"}}\n\n');
  antSse.pushText('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":400}}\n\n');
  const antUsage = antSse.finish();
  assert.equal(antUsage.inputTokens, 1000);
  assert.equal(antUsage.cacheReadTokens, 2000);
  assert.equal(antUsage.cacheWriteTokens, 500);
  assert.equal(antUsage.outputTokens, 400);
  assert.equal(antUsage.totalTokens, 3900);

  // OpenAI Responses SSE
  const oaiSse = gw.createSseUsageAccumulator('openai', 'gpt-5.4');
  oaiSse.pushText('data: {"type":"response.completed","response":{"model":"gpt-5.4","usage":{"input_tokens":1200,"input_tokens_details":{"cached_tokens":200},"output_tokens":300,"output_tokens_details":{"reasoning_tokens":100}}}}\n\n');
  const oaiUsage = oaiSse.finish();
  assert.equal(oaiUsage.inputTokens, 1000);
  assert.equal(oaiUsage.cacheReadTokens, 200);
  assert.equal(oaiUsage.outputTokens, 300);
  assert.equal(oaiUsage.reasoningTokens, 100);

  // Gemini JSON
  const gemUsage = gw.extractUsageFromJson('google-gemini', {
    modelVersion: 'gemini-2.5-pro',
    usageMetadata: { promptTokenCount: 500, cachedContentTokenCount: 100, candidatesTokenCount: 250, thoughtsTokenCount: 50 },
  });
  assert.equal(gemUsage.inputTokens, 400);
  assert.equal(gemUsage.cacheReadTokens, 100);
  assert.equal(gemUsage.outputTokens, 250);
  assert.equal(gemUsage.reasoningTokens, 50);

  // Pricing override beats builtin
  const baseCost = gw.estimateRequestCost({
    providerType: 'anthropic',
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  });
  assert.equal(baseCost.totalUsd, 3);
  const overrideCost = gw.estimateRequestCost({
    providerType: 'anthropic',
    model: 'claude-sonnet-4-6',
    usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    pricingOverrides: { 'claude-sonnet-4-6': { input: 10, output: 20, cacheRead: 1, cacheWrite: 1 } },
  });
  assert.equal(overrideCost.totalUsd, 10);
  assert.equal(overrideCost.priceSource, 'override');
});

test('multi-dimensional budget evaluator and runaway-loop circuit breakers', () => {
  const cfg = gw.normalizeAiGatewayConfig({
    budgets: {
      company: { dailyUsd: 100, monthlyUsd: 1000 },
      defaultPerson: { dailyUsd: 10, monthlyUsd: 100 },
      projects: { 'core-api': { dailyUsd: 20, monthlyUsd: 200 } },
      groups: { ml: { dailyUsd: 50, monthlyUsd: 400 } },
    },
    circuitBreakers: {
      enabled: true,
      softWarnPct: 80,
      maxRunUsd: 5,
      maxRunRequests: 20,
      maxRequestsPerMinute: 4,
      maxIdenticalErrors: 3,
      maxRapidIdenticalRequests: 3,
    },
  });

  // 85% triggers soft warning but still allowed
  const warnRes = gw.evaluateBudgetStanding({
    config: cfg,
    spend: {
      company: { dailyUsd: 20, monthlyUsd: 100 },
      person: { dailyUsd: 8.5, monthlyUsd: 20 },
      project: { dailyUsd: 5, monthlyUsd: 50 },
      groups: { ml: { dailyUsd: 10, monthlyUsd: 80 } },
    },
    runState: { runId: 'r1', costUsd: 1, requests: 2, totalTokens: 5000 },
    context: { userId: 'u_alice', userName: 'Alice', projectId: 'core-api', groups: ['ml'] },
  });
  assert.equal(warnRes.allowed, true);
  assert.equal(warnRes.softWarnings.length, 1);
  assert.equal(warnRes.softWarnings[0].dimension, 'person');
  assert.equal(warnRes.softWarnings[0].window, 'daily');

  // Exceeding group daily budget blocks request
  const hardRes = gw.evaluateBudgetStanding({
    config: cfg,
    spend: {
      company: { dailyUsd: 55, monthlyUsd: 100 },
      person: { dailyUsd: 2, monthlyUsd: 20 },
      project: { dailyUsd: 2, monthlyUsd: 20 },
      groups: { ml: { dailyUsd: 50.01, monthlyUsd: 80 } },
    },
    context: { userId: 'u_alice', projectId: 'core-api', groups: ['ml'] },
  });
  assert.equal(hardRes.allowed, false);
  assert.equal(hardRes.hardViolations[0].dimension, 'group');
  assert.equal(hardRes.hardViolations[0].scopeId, 'ml');

  // Runaway loop: rapid identical requests
  const now = Date.now();
  const loopIdent = gw.evaluateRunawayLoop({
    breakers: cfg.circuitBreakers,
    runState: {
      requestTimestamps: [now - 2000, now - 1000],
      recentErrors: [],
      recentFingerprints: [{ ts: now - 2000, fp: 'abc' }, { ts: now - 1000, fp: 'abc' }],
    },
    requestFingerprint: 'abc',
    now,
  });
  assert.equal(loopIdent.tripped, true);
  assert.equal(loopIdent.code, 'RUNAWAY_LOOP_TRIPPED');
  assert.equal(loopIdent.reason, 'identical_requests');

  // Runaway loop: identical errors
  const loopErr = gw.evaluateRunawayLoop({
    breakers: cfg.circuitBreakers,
    runState: {
      requestTimestamps: [now - 1000],
      recentErrors: [
        { ts: now - 5000, status: 500, sig: '500:overloaded' },
        { ts: now - 3000, status: 500, sig: '500:overloaded' },
        { ts: now - 1000, status: 500, sig: '500:overloaded' },
      ],
      recentFingerprints: [],
    },
    requestFingerprint: 'new-fp',
    now,
  });
  assert.equal(loopErr.tripped, true);
  assert.equal(loopErr.reason, 'identical_errors');
});

test('AES-256-GCM vault: 0600 files, write-only masking, rotation, AAD tamper rejection, and per-person tool isolation', () => {
  const dir = mkTmp('chattering-gw-vault-');
  try {
    const vault = createAiGatewayVault({ dataDir: dir });
    const companySecret = 'sk-ant-api03-SUPERSECRET-9988';
    const meta1 = vault.setProviderSecret('anthropic', companySecret, { label: 'Anthropic Pool', updatedBy: 'u_owner' });
    assert.equal(meta1.configured, true);
    assert.equal(meta1.hint, '...9988');
    assert.equal(meta1.keyVersion, 1);
    assert.equal(JSON.stringify(meta1).includes(companySecret), false);

    // Raw encrypted store on disk must NEVER contain plaintext secret
    const rawProv = fs.readFileSync(vault.providersFile, 'utf8');
    assert.equal(rawProv.includes(companySecret), false);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(vault.keyFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(vault.providersFile).mode & 0o777, 0o600);
    }

    // Internal resolution returns exact secret
    assert.equal(vault.resolveProviderSecret('anthropic'), companySecret);

    // Key rotation bumps keyVersion with fresh IV
    const ivBefore = JSON.parse(rawProv).providers.anthropic.iv;
    const rotatedSecret = 'sk-ant-api03-ROTATED-7766';
    const meta2 = vault.setProviderSecret('anthropic', rotatedSecret, { updatedBy: 'u_owner' });
    assert.equal(meta2.keyVersion, 2);
    assert.equal(meta2.hint, '...7766');
    const ivAfter = JSON.parse(fs.readFileSync(vault.providersFile, 'utf8')).providers.anthropic.iv;
    assert.notEqual(ivBefore, ivAfter);
    assert.equal(vault.resolveProviderSecret('anthropic'), rotatedSecret);

    // Per-person tool credentials strictly isolated per user
    const alicePat = 'ghp_AlicePrivateGitHubToken1111';
    const bobPat = 'ghp_BobPrivateGitHubToken2222';
    const aliceCred = vault.setToolCredential('u_alice', { kind: 'github', label: 'Alice GH', secret: alicePat, meta: { host: 'github.com' } });
    vault.setToolCredential('u_alice', { kind: 'git-identity', meta: { name: 'Alice Dev', email: 'alice@startup.dev' } });
    const bobCred = vault.setToolCredential('u_bob', { kind: 'github', label: 'Bob GH', secret: bobPat });
    vault.setToolCredential('u_bob', { kind: 'mcp-bearer', label: 'Notion', secret: 'ntn_bob_secret_4444', meta: { serverName: 'notion', envVar: 'MCP_BEARER_NOTION' } });

    // Listing is masked & user-isolated
    const aliceList = vault.listToolCredentials('u_alice');
    assert.equal(aliceList.length, 2);
    assert.equal(JSON.stringify(aliceList).includes(alicePat), false);
    assert.equal(JSON.stringify(aliceList).includes(bobPat), false);
    assert.equal(JSON.stringify(aliceList).includes('Bob GH'), false);

    // Runtime env resolution strictly scoped to run owner
    const aliceEnv = vault.resolveToolEnvForRun('u_alice');
    assert.equal(aliceEnv.GH_TOKEN, alicePat);
    assert.equal(aliceEnv.GITHUB_TOKEN, alicePat);
    assert.equal(aliceEnv.GIT_AUTHOR_NAME, 'Alice Dev');
    assert.equal(aliceEnv.GIT_AUTHOR_EMAIL, 'alice@startup.dev');
    assert.equal(aliceEnv.MCP_BEARER_NOTION, undefined);

    const bobEnv = vault.resolveToolEnvForRun('u_bob');
    assert.equal(bobEnv.GH_TOKEN, bobPat);
    assert.equal(bobEnv.MCP_BEARER_NOTION, 'ntn_bob_secret_4444');
    assert.equal(bobEnv.GIT_AUTHOR_NAME, undefined);

    // Forbidden env var override rejected
    assert.throws(
      () => vault.setToolCredential('u_bob', { kind: 'mcp-bearer', secret: 'bad', meta: { envVar: 'LD_PRELOAD' } }),
      /reserved/i
    );
    assert.throws(
      () => vault.setToolCredential('u_bob', { kind: 'mcp-bearer', secret: 'bad', meta: { envVar: 'ANTHROPIC_API_KEY' } }),
      /reserved/i
    );

    // Master key rotation re-encrypts everything seamlessly
    const rotRes = vault.rotateMasterKey();
    assert.equal(rotRes.ok, true);
    assert.equal(rotRes.masterKeyVersion, 2);
    assert.equal(vault.resolveProviderSecret('anthropic'), rotatedSecret);
    assert.equal(vault.resolveToolEnvForRun('u_alice').GH_TOKEN, alicePat);
    assert.equal(vault.resolveToolEnvForRun('u_bob').GH_TOKEN, bobPat);

    // AAD TAMPER TEST 1: Transplant company provider ciphertext to another provider ID
    const pJson = JSON.parse(fs.readFileSync(vault.providersFile, 'utf8'));
    pJson.providers.openai = { ...pJson.providers.anthropic };
    fs.writeFileSync(vault.providersFile, JSON.stringify(pJson, null, 2));
    assert.throws(() => vault.resolveProviderSecret('openai'), /Unsupported state|unable to authenticate/i);

    // AAD TAMPER TEST 2: Transplant Alice's GitHub PAT ciphertext into Bob's vault slot
    const tJson = JSON.parse(fs.readFileSync(vault.toolCredsFile, 'utf8'));
    tJson.people.u_bob[aliceCred.id] = { ...tJson.people.u_alice[aliceCred.id] };
    fs.writeFileSync(vault.toolCredsFile, JSON.stringify(tJson, null, 2));
    assert.throws(() => vault.resolveToolEnvForRun('u_bob'), /Unsupported state|unable to authenticate/i);

    // Restore Bob's clean slot & verify secret redaction helper
    delete tJson.people.u_bob[aliceCred.id];
    fs.writeFileSync(vault.toolCredsFile, JSON.stringify(tJson, null, 2));
    assert.equal(vault.resolveToolEnvForRun('u_bob').GH_TOKEN, bobPat);
    assert.ok(bobCred.id);

    const redacted = gw.redactGatewaySecrets('leaked cgw_abcdefghijklmnop1234 and sk-ant-secret1234567890 and ghp_ABCDEF1234567890');
    assert.equal(redacted.includes('cgw_abcdefghijklmnop1234'), false);
    assert.equal(redacted.includes('sk-ant-secret1234567890'), false);
    assert.equal(redacted.includes('ghp_ABCDEF1234567890'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
