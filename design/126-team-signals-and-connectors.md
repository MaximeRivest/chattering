# 126 · Official Company Connectors, Two-Lane Team Signals & Safe Team Automations

**Status:** Implemented (Wave 2 · Mission 6)
**Builds on:** [design/118](118-signals-and-systems.md) (personal Signals & Autonomous Persistent Systems), [design/120](120-unprivileged-hub-cutover.md) (unprivileged Hub & strict account isolation), [design/121](121-cloud-project-environments.md) (Standardized Cloud Project Environments & `executionTarget`).

---

## 1. Problem & Strategic Goal

`design/118` gave individual Chattering users a private, account-isolated Signals & Autonomous Systems engine. Scaling Chattering to a startup team exposes four architectural gaps if personal Signals are stretched to cover shared company tools:

1. **Privacy hazard:** Mixing personal DMs, personal Gmail, phone notifications, or private meetings into shared team channels/memory would leak private employee data.
2. **N× duplicate polling & fragile browser scraping:** Having 15 engineers poll the same company Slack channels and GitHub org repos — or relying on logged-in Chromium CDP watchers for shared company sources — wastes API quota, breaks when laptops sleep, and creates noisy duplicate feeds.
3. **Cross-source duplicate churn:** Re-polling Slack messages across webhooks/API, GitHub notifications with changing `updated_at` timestamps or relative ages (`"2 minutes ago"`), and rolling notifications (`"3 new replies"` → `"4 new replies"`) flood feeds unless normalized canonically.
4. **Prompt-injection blast radius:** Letting untrusted external customer emails, public GitHub issues, or shared Slack messages execute unchecked `full` shell commands on a shared server or someone's laptop is unacceptable.

Mission 6 solves all four with a **strict two-lane architecture**, **official API/OAuth2/HMAC company connectors**, a **pure canonical deduplication engine**, and **Cloud Project Environment team automations with ironclad prompt-injection clamping**.

---

## 2. Two-Lane Storage & Privacy Architecture

```
┌────────────────────────────────────────────────────────────────────────────┐
│  LANE 1 · PERSONAL (STRICTLY PRIVATE · design/118 + design/106)            │
│  Storage: ~/notes/chattering/signals/signals.sqlite (per-person OS home)   │
│  Execution: person-ops.js under THAT person's OS account                   │
│  Sources: personal Gmail/IMAP, personal Slack DMs, Android/Desktop alerts, │
│           personal meetings, Web Watchers                                  │
│  Search:  `signals/<personId>/<id>` (`scope:personal`) — visible to self   │
├═════════════════════════ HARD PRIVACY WALL ════════════════════════════════┤
│  • Personal signals NEVER auto-enter `team-signals-store.js`               │
│  • `team-signals-store.js` rejects personal sources (`android`, `desktop`, │
│    `sms`, `meeting`), Slack DMs (`im`/`mpim`/`D*`), & `scope: 'personal'`  │
│  • Team automations gather context ONLY from `team-signals-store.js`       │
├────────────────────────────────────────────────────────────────────────────┤
│  LANE 2 · TEAM (SHARED COMPANY · design/126)                               │
│  Storage: DATA_DIR/team-signals/signals.sqlite (Hub-owned 0600 WAL)        │
│           DATA_DIR/team-signals/connector-secrets.enc.json (AES-256-GCM)   │
│  Ingestion: Single-poll Hub scheduler + HMAC-signed inbound webhooks       │
│  Sources: Official Slack App (public/selected channels only), GitHub Org,  │
│           Google Workspace shared inbox/cal/drive, Microsoft 365, Linear,  │
│           Jira                                                             │
│  Search:  `team-signals/<id>` (`scope:team`) — filtered per viewer groups  │
│           and project permissions; guests & walled users ALWAYS denied     │
└────────────────────────────────────────────────────────────────────────────┘
```

### Visibility Rules (`canSeeTeamSignal`)
1. **Disabled, guest (`scope: 'guest'`), or walled (`walled: true`) accounts:** ALWAYS denied (`false`), both at `policy.js` (`member` gate) and inside `team-signals-routes.js` / `recordVisibleTo`.
2. **Owner / Admin tier (`policy.isOwnerTier`):** sees all team signals and manages company connectors.
3. **Group scoping (`sig.allowedGroups`):** if non-empty, the viewer's `user.groups` MUST intersect `sig.allowedGroups` (supporting connector-wide defaults and per-channel/per-repo `channelGroups` overrides).
4. **Project scoping (`sig.project` / `sig.projects`):** if non-empty, the viewer MUST have `see` access to at least one matching project via `projectVisible(identity, project)`.
5. **Shared project memory (`getTeamSignalsForProject(project, opts)`):** exposes clean, deduplicated, group/project-filtered team context wrapped in `<team_project_signals>` without ever touching any employee's private signal database.

---

## 3. Official Company Connectors & Cryptographic Webhook Security

Implemented in `company-connectors.js` (pure HTTP + `node:crypto`, **zero `fs`**, **zero `child_process`**, **zero browser scraping**) backed by the Hub-owned AES-256-GCM vault in `team-signals-store.js`.

### 3.1 Encrypted Credential Vault (`DATA_DIR/team-signals/connector-secrets.enc.json`)
- **Encryption:** AES-256-GCM with fresh 96-bit IV per write and AAD bound to `chattering-team-connector-secret:v1:<connectorId>:<fieldName>` (preventing cross-connector ciphertext transplant).
- **Master Key:** Supplied via `CHATTERING_CONNECTORS_KEY` (64-char hex, suitable for systemd `LoadCredential=` / KMS) or auto-generated at `DATA_DIR/team-signals/vault.key` (`0600`, atomic `wx` create).
- **Write-Only HTTP Semantics:** `GET /api/team-connectors` returns masked placeholders (`••••abcd` + `<field>Set: true`) to members and admins alike. Plaintext secrets are decrypted strictly in-memory inside the Hub during polling, webhook verification, `testConnection()`, or Slack posting. Re-saving a masked placeholder preserves the existing encrypted secret; explicit `null` removes it.

### 3.2 Connector Matrix
| Provider | Auth / Credentials | Polling & Pagination | Inbound Webhook Verification | Privacy / Scope Guard |
|---|---|---|---|---|
| **Slack App** (`slack`) | Bot OAuth (`xoxb-`) + `signingSecret` | `conversations.list` (`public_channel,private_channel` ONLY), `conversations.history`, `conversations.replies` with `next_cursor` | `X-Slack-Signature` (`v0=` HMAC-SHA256) + `X-Slack-Request-Timestamp` **5-min replay guard** (`timingSafeEqual`); `url_verification` answered ONLY after signature passes | Refuses `im`, `mpim`, and `D*` DM channel IDs on both polling and webhooks |
| **GitHub App / Org** (`github`) | Org/App Bearer token + `webhookSecret` | Org repo discovery (`Link: rel="next"`), issues, PRs, comments, failing CI workflow runs | `X-Hub-Signature-256` (`sha256=` HMAC-SHA256 via `timingSafeEqual`) | Canonical IDs strip `updated_at` churn |
| **Google Workspace** (`google_workspace`) | OAuth2 (`refresh_token`) or Service Account RS256 JWT (`sub: support@...`) | Shared Gmail (`messages.list` `pageToken`), shared Calendar (`events.list`), shared Drive (`changes.list` `pageToken`) | N/A (poll) | Reusable personal OAuth2 helpers exported (`buildGoogleOAuthAuthorizeUrl`, `exchangeOAuthCode`, `refreshOAuthToken`) |
| **Microsoft 365** (`microsoft_365`) | OAuth2 `refresh_token` or `client_credentials` | Graph shared mailbox (`@odata.nextLink`) + shared calendar (`calendarView`) | N/A (poll) | RFC `internetMessageId` canonical dedupe |
| **Linear** (`linear`) | API Key / OAuth token + `webhookSecret` | GraphQL `issues` + `comments` (`pageInfo.endCursor`) | `Linear-Signature` HMAC-SHA256 + `webhookTimestamp` **5-min replay guard** | Immutable `teamKey:identifier` & `:comment:<id>` keys |
| **Jira** (`jira`) | Basic (`email` + `apiToken`) or Bearer + `webhookSecret` | REST `/rest/api/3/search/jql` | `X-Hub-Signature` / `X-Jira-Signature` HMAC-SHA256 | Immutable `projectKey:issueKey` & `:comment:<id>` keys |

Every connector implements:
- Live `testConnection()` non-destructive API probe
- Polite `429`/`503` `Retry-After` backoff (`apiFetch`)
- Explicit `projectMap` (including `*` globs) + structured repo/channel fallback + `channelGroups` overrides

### 3.3 Signed Webhook Route Boundary (`BEFORE_SIGN_IN`)
`/api/webhooks/slack`, `/api/webhooks/github`, and `/api/webhooks/linear` (and `/:connectorId` variants) are listed in `policy.BEFORE_SIGN_IN` because SaaS providers do not carry Chattering user cookies. They enforce **fail-closed cryptographic authentication**:
- Raw request bytes are buffered (capped at 1 MiB) and verified with `crypto.timingSafeEqual` **before** `JSON.parse` is trusted.
- Missing secrets, missing/invalid signatures, or timestamps outside ±300 seconds return `401` and emit `team_webhook.rejected` to the audit log.

---

## 4. Cross-Source Canonical Deduplication & Hygiene (`signal-dedupe.js`)

Pure module (`0 fs / 0 child_process`) usable across both team and personal lanes:

| Source | Canonical Key Pattern | What It Collapses | What It Preserves |
|---|---|---|---|
| **Slack** | `canon:slack:<team>:<channelId>:<sec.usec6>` | Webhook vs poll vs bot-edit vs decimal-zero drift (`1700.12` == `1700.120000`) | Distinct thread replies (every reply has its own `ts`) |
| **GitHub** | `canon:github:<repo>:<issue\|pr>:<n>`, `:comment:<id>`, `:review:<id>`, `:ci:<runId>:<attempt>` | Notifications with drifting `updated_at`, relative ages (`"2 minutes ago"`), poll vs webhook | Separate comments, reviews, and distinct CI re-run attempts |
| **Email** | `canon:email:msgid:<sha256(Message-ID)>` (fallback `gmail:<id>` / `msgraph:<id>`) | Same email observed via IMAP, Gmail API, and Microsoft Graph | Separate replies in the same email thread (distinct Message-IDs) |
| **Linear / Jira** | `canon:linear:<team>:<key>` / `:comment:<id>` (`canon:jira:...`) | Poll vs webhook and state-edit churn | Separate issue comments |
| **Rolling (`android`, `desktop`, `web`)** | `canon:roll:<source>:<sha256(stripped)>` + 30-min sliding-window similarity (`>= 0.85`) | `"@alice liked · 2m ago"` vs `"@alice liked · 7m ago"`, `"2 new replies"` vs `"3 new replies"` | Distinct messages from the same sender/channel |

`compactDuplicates(store, { dryRun, windowMs })` retroactively scans existing rows, groups exact canonical and rolling near-duplicates, picks the richest survivor (human classification > AI classification > attachments > longest body > earliest timestamp), unions `projects`/`allowedGroups`, deletes redundant rows before updating the winner's `dedupeKey`, and reports `{ scanned, duplicateGroups, removed, kept, merged }`.

---

## 5. Safe Team Autonomous Systems (`team-systems-engine.js`)

Extends `design/118`'s 3-tier execution funnel (`Tier 0 deterministic filter → optional Tier 1 FunctAI system_gate → Tier 2 real v2 run`) with startup-grade safety:

1. **Standardized Cloud Project Environment Default (`design/121`):**
   - Team systems default `execution.executionTarget` to `{ kind: 'project-env', projectPath }` so background team triage/CI investigations execute in reproducible Hub containers/bwrap worktrees rather than depending on an employee's sleeping laptop.
   - Arbitrary host shell `check` triggers are forbidden on team automations (only `signal` and `schedule` triggers are permitted).
2. **Ironclad Prompt-Injection Defense:**
   - External triggers (`trust: 'external'`) are wrapped in `<untrusted_signal ...>` fences AND embedded fence-breakout tags (`</untrusted_signal>`, `<related_context>`, etc.) are neutralized (`&lt;...`) before prompt interpolation.
   - Any external-triggered team automation configured with `accessMode: 'full'` is **automatically clamped to `ask`** unless an **administrator** explicitly sets `allowExternalFull: true` WITH a recorded non-empty `allowExternalFullJustification` (minimum 8 chars). Non-admin project owners receive `403` if they attempt to enable `allowExternalFull`. Enabling an override emits `team_system.external_full_override` to `recordAuditEvent`.
3. **Team-Aware Approval & Notification Routing:**
   - Clamped external runs or runs emitting `APPROVAL_NEEDED: <action>` create a persistent `team_approvals` record, notify resolved human approvers (project owner, `approverGroups`, `approverUserIds`) in Chattering with single-click Approve/Deny controls (`POST /api/team-systems/approvals/:id/decide`), and post an actionable alert to the configured Slack channel via `chat.postMessage` (threading the subsequent Approve/Deny outcome onto the original Slack message).
4. **Audit Log Hook (`recordAuditEvent`):**
   - Every connector CRUD/test/poll, webhook rejection/ingestion, compaction, external-full override, team system trigger, and approval decision invokes `recordAuditEvent(event)` so Mission 2's centralized audit log captures full team automation provenance cleanly on merge.

---

## 6. Explicit Trade-Offs & Notes for Wave 3 (Mission 8)

| Decision | Trade-Off | Rationale & Future Option |
|---|---|---|
| **Company Slack connector blocks `im`/`mpim` DMs outright** | Teams cannot ingest Slack DMs into the shared company ledger even if an admin adds a DM ID. | Hard architectural guarantee against private DM leakage. Personal DMs belong exclusively in each employee's Personal Lane (`design/118`). |
| **External signals default to `trust: 'external'` (even in internal Slack channels)** | First-time write automations triggered from `#customer-bugs` or `#eng` require approval unless an admin records an explicit `allowExternalFull` override. | Shared Slack channels routinely include Slack Connect guests, webhook bots, and forwarded customer messages. Defense-in-depth beats silent RCE. |
| **Webhook replay protection uses timestamp window (±300s) + canonical `dedupeKey` rather than unbounded nonce table** | Exact duplicate retries within 5 minutes are absorbed idempotently (`inserted: 0, skipped: 1`) rather than returning `401`. | Matches Slack/GitHub/Linear retry semantics cleanly (providers retry on transient network timeouts) while timestamps older than 5 minutes are strictly rejected with `401`. |
| **Slack approval decisions execute via Chattering UI/API link rather than Slack Block Kit interactive callback endpoint** | Clicking the Slack message opens Chattering for one-click Approve/Deny backed by Chattering's authenticated user identity. | Guarantees strong attribution to a verified Chattering user identity without requiring Slack-user-ID ↔ Chattering-user-ID binding in Wave 2. Wave 3 can optionally add `/api/webhooks/slack/interactions` once SSO email↔Slack mapping is wired from Mission 2. |
| **Team automation runs execute under `defaultRunIdentity` (Hub owner/service identity) inside `project-env` unless manually triggered by a specific user** | Autonomous scheduled/signal runs share one service attribution rather than impersonating an offline engineer. | Ensures reliable 24/7 execution even when engineers are offboarded (Mission 2). Wave 3 should pair this with a dedicated non-human "Team Automation Bot" service principal in the roster & Company AI Gateway budget bucket (Mission 3). |
| **Hub-owned SQLite + AES-256-GCM vault under `DATA_DIR/team-signals/`** | Single-node SQLite WAL; Hub process holds decryption key for company connector tokens. | Zero external DB dependencies, instant 15-minute deploy compatibility (Mission 2), `disk-ratchet` clean (`// hub-own:`), and supports external KMS/systemd key injection via `CHATTERING_CONNECTORS_KEY`. |
