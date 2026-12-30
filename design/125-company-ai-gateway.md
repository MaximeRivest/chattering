# 125 · Company AI Gateway, Live Spend Governance & Per-Person Tool Credentials Vault

**Status:** Implemented (Wave 2 · Mission 3). Household/personal mode and `keyproxy.js` remain 100% unchanged by default (`billingPolicy.defaultMode = 'byo-own'`).

**Builds on:** [design/72](72-team.md) (team sign-in, walls, pre-turn budgets), [design/105](105-own-accounts.md) (per-person OS accounts), [design/106](106-actors-and-the-unprivileged-hub.md) (actors & disk ratchet), [design/120](120-unprivileged-hub-cutover.md) (unprivileged Hub), [design/121](121-cloud-project-environments.md) (cloud project environments & AES-256-GCM vault pattern), [design/122](122-remote-hands-bridge.md) (remote hands), [design/123](123-pluggable-ai-services.md) (pluggable auxiliary AI services).

---

## 1. The Problem & Architectural Goals

When a startup adopts Chattering for a team:
1. **Pooled company API keys must never leak into developer sandboxes, containers, env dumps, logs, or transcripts.** Teams want to pool company Anthropic, OpenAI, Gemini/Vertex, OpenRouter, AWS Bedrock-compatible, or internal LiteLLM/vLLM/Azure keys while still letting teammates optionally use their own BYO personal subscriptions where policy allows.
2. **Pre-turn budgets alone cannot stop a runaway agent.** As noted in [design/72](72-team.md), checking spend only when a turn starts allows a single long tool-calling loop to blow past a daily/monthly budget or burn tens of dollars repeating an identical failing prompt.
3. **Commits, PRs, and tool calls need real human attribution without sharing credentials.** Inside isolated cloud workspaces or OS accounts, each person needs their own personal GitHub/GitLab/Linear/Jira/MCP tokens and git `user.name`/`user.email` — with an ironclad guarantee that **no one else (not even a Hub administrator)** can view or extract another person's personal tokens.

---

## 2. Architecture & Trust Boundaries

95% of Mission 3 lives in dedicated, cleanly separated modules that preserve `disk-ratchet` cleanliness with zero baseline growth:

```
Browser (ai-gateway-ui.js / ai-gateway.css)
   │  HTTPS /api/ai-gateway/*           (policy.js: owner)
   │  HTTPS /api/ai-gateway/my-standing (policy.js: member · ACCOUNT_ROUTES: index)
   │  HTTPS /api/tool-credentials/*     (policy.js: member · ACCOUNT_ROUTES: index · caller-only)
   ▼
Hub Control Plane
   ├── ai-gateway.js          Pure core (0 fs / 0 child_process):
   │                          provider catalog (8 types), billing modes,
   │                          5-harness & Mission-7 config builders, pricing table,
   │                          SSE/JSON usage parsers, budget & runaway evaluators,
   │                          tool credential schemas & forbidden-env guards
   ├── ai-gateway-vault.js    Hub-owned 0600 AES-256-GCM vault (DATA_DIR/ai-gateway/):
   │                          vault.key (or CHATTERING_AI_GATEWAY_KEY),
   │                          providers.enc.json (AAD: company:<providerId>),
   │                          tool-creds.enc.json (AAD: person:<userId>:<kind>:<credId>)
   ├── ai-gateway-proxy.js    Zero-dep HTTP/HTTPS + WebSocket reverse proxy:
   │                          short-lived cgw_... grants (SHA-256 + timingSafeEqual),
   │                          zero-buffering SSE passthrough + passive usage tap,
   │                          hub-owned SQLite WAL ledger (DATA_DIR/ai-gateway/spend.db),
   │                          pre-flight + post-response budget & runaway circuit breakers
   └── ai-gateway-routes.js   Modular RBAC HTTP routes + optional recordAuditEvent hook
                                    │
   ┌────────────────────────────────┴──────────────────────────────────┐
   │ Loopback HTTP/WS (127.0.0.1:<ephemeral>)                          │
   │ Only cgw_<288-bit> placeholder crosses into agent env             │
   ▼                                                                   ▼
Isolated Agent / Cloud Workspace (5 Harnesses)           Mission 7 Auxiliary AI Services
(Pi · Claude Code · Codex · Antigravity · Muse)          (STT · TTS · Embeddings via /p/<id>/v1)
   + Scoped personal tool env (GH_TOKEN, GIT_AUTHOR_*)
     decrypted strictly for run owner's userId
```

---

## 3. Scoped Short-Lived `cgw_...` Grant Lifecycle

1. **Issuance:** Before an eligible v2 run starts (`prepareRunEnv` in `server.js` -> `v2/brain/coordinator.js`), the Hub resolves the user's effective billing policy (`resolveEffectiveBillingPolicy`), ensures the loopback gateway proxy is listening, and mints a short-lived scoped grant:
   - Token format: `cgw_<48-char base64url>` (288 bits of CSPRNG entropy).
   - Bound metadata: `{ grantId, userId, userName, account, projectId, groups, runId, harness, allowedProviders, maxRunUsd, maxRunRequests, expiresAt }`.
   - Storage: held strictly in Hub proxy memory indexed by `SHA-256(token)` and checked with `crypto.timingSafeEqual`. Raw tokens are **never** written to SQLite, settings, disk, audit logs, or HTTP responses (admin listings expose only `tokenPrefix`, e.g., `cgw_Ab12Cd…`).
2. **Inbound Auth & Header Swapping:**
   - Inbound requests on `/p/<providerId>/...`, `/<providerId>/...`, or drop-in `/v1/...` (default OpenAI/Anthropic routing) extract `cgw_...` from `Authorization: Bearer`, `x-api-key`, `x-goog-api-key`, `api-key`, or `?key=`.
   - Raw and percent-decoded request paths are validated **before** WHATWG URL normalization to block `..`, `%2e%2e`, protocol-relative `//host`, and absolute-URI proxy smuggling.
   - All inbound auth headers and any header/query parameter containing `cgw_` are stripped completely. The real company API key is decrypted from `ai-gateway-vault.js` **strictly in memory** and injected in the provider's native format (`x-api-key`, `Authorization: Bearer`, `x-goog-api-key`, or custom header such as Azure `api-key`).
3. **Zero-Buffering Streaming & Passive Usage Tap:**
   - Upstream HTTP status and headers flush immediately (`res.flushHeaders()`), and every chunk is written downstream immediately with backpressure control (`pause`/`drain`).
   - A lightweight side-channel (`createResponseUsageTap`) passively parses SSE events (`message_start` + `message_delta` for Anthropic, `usage` / `response.completed` for OpenAI, `usageMetadata` for Gemini, with transparent `zlib` gunzip/inflate/brotli decompression when compressed) and JSON responses without buffering SSE streams or binary TTS audio.
4. **WebSocket Passthrough (Codex):**
   - `server.on('upgrade')` applies the exact same grant auth, provider allowlist, and pre-flight budget/circuit-breaker checks before swapping `cgw_...` -> real key in memory and splicing sockets bidirectionally.
   - Active client and upstream sockets are indexed by `grantId` and `runId`.
5. **Release, Instant Revocation & Offboarding:**
   - When a v2 run settles, `releaseRunEnv` revokes its scoped grant immediately.
   - Admins can revoke any grant, run, or user via `POST /api/ai-gateway/grants/revoke`.
   - Disabling/offboarding a user (`stopGuestProcesses` in `server.js`) calls `proxy.revokeGrantsForUser(userId)` — immediately invalidating all `cgw_...` tokens AND destroying any open WebSocket tunnels.

---

## 4. Coexistence Modes & 5-Harness Wiring Matrix

### Billing Modes (`billingPolicy`)
Resolved with deterministic precedence: **per-person override > matching team group rules > company default** (`byo-own` on fresh/household installs so existing personal setups have zero behavioral drift):
- **`byo-own`**: Person uses their own local harness logins untouched (`routed: false`, empty env).
- **`hybrid`**: Company-pooled gateway is injected for admin-allowed providers (`allowedProviders`) while personal BYO logins remain permitted for other harnesses/providers.
- **`company-pool`**: Company-pooled gateway only; personal BYO overrides are suppressed where supported (e.g., clearing `CLAUDE_CODE_OAUTH_TOKEN` for Claude Code).

### 5-Harness Injection Matrix (`buildHarnessGatewayConfig`)

| Harness | Environment / Config Injected | Placeholder | Real Key in Sandbox? | Notes |
|---|---|---|---|---|
| **Claude Code (`claude`)** | `ANTHROPIC_BASE_URL=<gw>/p/<anthropicId>`, `ANTHROPIC_API_KEY=<cgw>` (+ `CLAUDE_CODE_OAUTH_TOKEN=""` in `company-pool`) | `cgw_...` | **Never** | Strips `/v1` suffix because Claude Code appends `/v1/messages`; preserves `anthropic-version`/`anthropic-beta`. |
| **Codex (`codex`)** | `OPENAI_BASE_URL=<gw>/p/<openaiId>/v1`, `OPENAI_API_KEY=<cgw>`, `CODEX_API_KEY=<cgw>`, advisory `configArgs` (`-c model_provider=openai`, `-c openai_base_url=...`) | `cgw_...` | **Never** | Supports both HTTP Responses API and WebSocket upgrade passthrough with instant teardown on revoke/trip. |
| **Pi (`pi`)** | Provider env vars (`ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*`, `OPENROUTER_*`) + `piModelsOverlay` & `piAuthOverlay` for all allowed providers (including custom `openai-compatible` / Bedrock / Vertex) | `cgw_...` | **Never** | Coexists seamlessly with existing household `keyproxy.js` (used for guests/household shared OAuth). |
| **Antigravity (`agy`)** | `GOOGLE_GEMINI_BASE_URL=<gw>/p/<geminiId>`, `GEMINI_API_KEY=<cgw>` (+ `GOOGLE_VERTEX_BASE_URL` for Vertex; optional Anthropic/OpenAI env vars) | `cgw_...` | **Never** | Native Google OAuth IDE login remains usable in `hybrid` mode; API-key Gemini/Vertex traffic routes via gateway. |
| **Muse (`muse`)** | `OPENAI_BASE_URL=<gw>/p/<openaiId>/v1`, `OPENAI_API_KEY=<cgw>`, `ANTHROPIC_BASE_URL=<gw>/p/<anthropicId>`, `ANTHROPIC_API_KEY=<cgw>` | `cgw_...` | **Never** | Supports OpenAI-compatible and Anthropic-compatible company endpoints. |
| **Mission 7 AI Services** | `buildAiServicesGatewayConfig()` -> `{ provider: 'openai-compatible', configured: true, baseUrl: '<gw>/p/<openaiId>/v1', apiKey: '<cgw>' }` | `cgw_...` | **Never** | Drop-in `baseUrl` for STT (`/v1/audio/transcriptions`), TTS (`/v1/audio/speech`), and Embeddings (`/v1/embeddings`). |

---

## 5. Multi-Dimensional Spend Ledger & Live Mid-Run Circuit Breakers

### Real-Time SQLite WAL Ledger (`DATA_DIR/ai-gateway/spend.db`)
- Every completed and blocked (`429`) gateway call is written synchronously into `spend_events` + `spend_group_links` (indexed by UTC `day`, UTC `month`, `user_id`, `project_id`, `group_id`, `run_id`).
- Supports built-in reference pricing across Anthropic, OpenAI, Google Gemini, OpenRouter, and audio/embedding endpoints, plus admin-overridable per-model rates (`pricingOverrides`).

### Four Budget Dimensions × Two Windows + Active-Run Guardrails
Evaluated **fail-closed BEFORE every upstream request** AND **proactively AFTER every response**:
1. **Company total** (`dailyUsd`, `monthlyUsd`)
2. **Per-person** (`people[userId]` -> `defaultPerson` -> legacy `settings.budgets` fallback)
3. **Per-project** (`projects[projectId]` -> `defaultProject`)
4. **Per-team group** (`groups[groupId]` for every group the caller belongs to)
5. **Active-run caps** (`maxRunUsd`, `maxRunRequests`, `maxRunTokens`)
6. **Runaway-loop detectors** (`maxRequestsPerMinute`, `maxIdenticalErrors` within `errorWindowSec`, `maxRapidIdenticalRequests` via SHA-256 request body fingerprinting within `rapidRequestWindowSec`)

### Enforcement Behavior
- **Soft Warning (`>= softWarnPct`, default 80%):** Emits a deduplicated live SSE `ai-gateway-alert` (`severity: 'warning'`) to the affected person and Hub admins, and logs to `circuit_breaker_events`.
- **Hard Cutoff (`>= 100%` or runaway loop):**
  - Gateway **refuses to forward** to upstream and immediately responds **HTTP `429`** (`BUDGET_EXCEEDED` or `RUNAWAY_LOOP_TRIPPED`) in dual OpenAI/Anthropic-compatible error JSON format.
  - Invokes `onRunTrip` -> `v2BridgeInstance.abortRunById(runId, { reason, message })` so the active agent turn terminates cleanly with a clear human-readable explanation in the conversation timeline.
  - **Fail-closed guarantee:** If budget evaluation throws (e.g., storage error), the proxy returns `503 BUDGET_CHECK_FAILED` rather than forwarding unbilled traffic.

---

## 6. Encrypted Vault & Per-Person Tool Credentials Privacy Guarantee

### Encryption at Rest (`ai-gateway-vault.js`)
- Hub-owned `0700` directory `DATA_DIR/ai-gateway/` containing `0600` files:
  - `vault.key` (32-byte random hex key, or injected via `CHATTERING_AI_GATEWAY_KEY` for KMS / systemd `LoadCredential=`)
  - `providers.enc.json` (company pooled AI keys)
  - `tool-creds.enc.json` (per-person work tool tokens & git identities)
- Every entry uses **AES-256-GCM** with a fresh random **96-bit IV** and strict **AAD binding**:
  - Company provider: `chattering-ai-gateway:v1:company:<providerId>`
  - Personal tool credential: `chattering-ai-gateway:v1:person:<userId>:<toolKind>:<credId>`
- Transplanting ciphertext across providers, across users, or across credential slots fails GCM tag verification unconditionally.
- Supports both **per-credential secret rotation** (bumps `keyVersion` with fresh IV) and **online master key rotation** (`rotateMasterKey()`).

### Strictly Private Per-Person Tool Credentials
Supported kinds: `github` (`GH_TOKEN`/`GITHUB_TOKEN`), `gitlab` (`GITLAB_TOKEN`/`GL_TOKEN`), `linear` (`LINEAR_API_KEY`), `jira` (`JIRA_API_TOKEN`/`JIRA_EMAIL`/`JIRA_BASE_URL`), `mcp-bearer` (validated custom env var blocking all `FORBIDDEN_TOOL_ENV_KEYS`), and `git-identity` (`GIT_AUTHOR_NAME/EMAIL`, `GIT_COMMITTER_NAME/EMAIL`).

**Privacy Guarantees:**
1. **Write-only HTTP API:** Plaintext tokens NEVER leave the vault in any HTTP response (only `{ id, kind, label, configured, hint: '...abcd', keyVersion, meta, updatedAt }`).
2. **Caller-bound isolation (even against Hub admins!):** `/api/tool-credentials` binds unconditionally to `identity.user.id`. Passing `?userId=<other>` or `body.userId` (even by an owner/admin) returns **HTTP `403 PERSONAL_CREDENTIALS_PRIVATE`**. No admin-read endpoint for another person's tool credentials exists.
3. **Scoped run injection:** `resolveToolEnvForRun(runOwnerUserId)` is an internal Hub-only function called solely when launching a run *as `runOwnerUserId`*, injecting that person's own tokens into their own isolated environment.

---

## 7. RBAC, Audit Hook & Mission 2/6/8 Interoperability

- **Policy (`policy.js`):**
  - `GET /api/ai-gateway/my-standing`: `member` (`ACCOUNT_ROUTES: 'index'`)
  - `/api/ai-gateway`, `/api/ai-gateway/*`: `owner`
  - `/api/tool-credentials`, `/api/tool-credentials/*`: `member` (`ACCOUNT_ROUTES: 'index'`)
  - Guests/walled external collaborators are denied all gateway and tool-credential endpoints (`403`).
- **Audit Log Hook (for Mission 2):** `createAiGatewayRoutes` and `createAiGatewayProxy` accept `recordAuditEvent(ev)` (and `server.js` exposes `setAiGatewayAuditHook`), emitting structured metadata-only events (zero plaintext secrets!) for every provider key write/rotation/delete, budget/policy update, circuit-breaker trip, grant revocation, and tool credential lifecycle event.

---

## 8. Explicit Trade-Offs & Wave 3 (Mission 8) Notes

| Topic | Trade-Off Taken | Rationale & Wave 3 Path |
|---|---|---|
| **Loopback-only proxy & Remote Hands (`design/122`)** | The gateway listens on `127.0.0.1:<port>` on the Hub, so local and Mission 4 `project-env` runs route through it directly, while `remote-node` runs skip injecting an unreachable loopback URL and never receive raw upstream keys. | Exposing the gateway directly on a public port without TLS/mTLS would widen attack surface. Wave 3 can tunnel `cgw_...` traffic over the Hub's authenticated HTTPS origin or Remote Hands WSS mux for remote GPU/laptop nodes. |
| **Root-of-trust for Hub master key** | Although **no HTTP API or admin UI** can read another person's plaintext tool credentials, a host root/service-user compromise with access to both `vault.key` and `tool-creds.enc.json` can decrypt on-disk files (same trust boundary as any server-side vault). | Operators in high-security startups should supply `CHATTERING_AI_GATEWAY_KEY` via systemd `LoadCredential=` or external KMS (AWS KMS / HashiCorp Vault) and run in unprivileged-hub mode (`design/120`). Wave 3 can add hardware/KMS envelope encryption per user. |
| **Estimated USD vs. Provider Invoice** | Real-time spend uses provider-reported token counts × built-in/admin-overridden price tables (with conservative byte fallbacks for endpoints that omit usage). | Provider invoices include discounts, committed-use tiers, and delayed billing adjustments. Real-time token accounting is an accurate governance brake, not GAAP accounting; admins can tune `pricingOverrides` to match negotiated enterprise rates. |
| **In-flight call completion at 100% boundary** | A single already-forwarded HTTP request finishes streaming before its final token count is known, so cumulative spend can exceed a cap by at most the cost of that one in-flight call; every subsequent request is rejected immediately with `429` AND `onRunTrip` aborts the run. | Hard mid-stream truncation after partial output still bills the provider and corrupts tool JSON. Bounding `maxRunUsd` and `softWarnPct` keeps single-call overshoot minimal. |
| **Antigravity & Codex subscription OAuth** | Native Google Antigravity OAuth (`~/.gemini/antigravity-cli`) and ChatGPT Codex subscription OAuth use vendor-managed endpoints rather than raw API keys. | `hybrid` mode cleanly coexists with personal/enterprise OAuth subscriptions while routing pooled API-key providers (Anthropic, OpenAI, Gemini/Vertex, OpenRouter, Bedrock, LiteLLM/vLLM) through the gateway; household `keyproxy.js` remains intact for shared OAuth plans. |
| **OpenAI Chat streaming without `include_usage`** | If an OpenAI-compatible client streams `/chat/completions` without `stream_options.include_usage: true`, the proxy avoids mutating arbitrary third-party request JSON (which some servers reject) and falls back to response-byte token estimation only when zero tokens are reported. | Preserves strict upstream wire compatibility across LiteLLM, vLLM, Azure, and custom OpenAI-compatible servers. |
