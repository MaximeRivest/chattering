# 130 · Rockfrog Stateless One-Click OAuth Broker (`auth.rockfrog.ai`)

**Status:** Implemented (Rockfrog Cloud B)
**Builds on:** [design/126](126-team-signals-and-connectors.md) (Official Company Connectors, Two-Lane Team Signals & AES-256-GCM Connector Vault), [design/124](124-team-deploy-and-lifecycle.md) (Audit Trail), [design/85](85-anywhere.md) (Zero-Storage Relay Deployment).

---

## 1. Problem & Strategic Goal

Under `design/126`, connecting a self-hosted Chattering Hub to company Slack, GitHub, Google Workspace, and Microsoft 365 requires an administrator to register up to four separate developer applications, configure OAuth redirect URIs, approve scopes, and manually run an OAuth consent dance to mint long-lived Google/Microsoft Refresh Tokens. For a 10-person startup adopting Chattering, that setup friction delays real team value by an hour or more.

At the same time, Chattering is **local-first and owner-controlled**: Rockfrog must never operate a central token database or hold customer OAuth credentials at rest. Strict SOC 2 teams (such as Bigspin) must also remain able to bring their own OAuth applications with zero third-party involvement.

**Rockfrog Cloud B** solves both with a **strictly stateless, zero-storage OAuth broker** (`auth.rockfrog.ai`, implemented in `anywhere/oauth-broker.js`) paired with Hub-side end-to-end encryption:

1. **One-click onboarding:** Admins click **"Connect with Rockfrog (1-click)"** for Slack, GitHub, Google Workspace, or Microsoft 365 inside `#systems → Team · Shared → Company Connectors`.
2. **Zero storage on Rockfrog:** `anywhere/oauth-broker.js` imports only `node:http`, `node:https`, and `node:crypto` — no `fs`, no database, no cache files, no token logs. OAuth tokens are encrypted directly to the requesting Hub's ephemeral X25519 public key before leaving the broker and returned strictly in a URL `#envelope=` fragment.
3. **Full Bring-Your-Own-App coexistence:** Directly below the one-click panel sits a collapsible **"Or bring your own OAuth app / tokens (for strict compliance)"** section that preserves the full manual OAuth/Service-Account/PAT configuration path (as well as Linear and Jira). Self-hosters can also deploy their own private copy of `anywhere/oauth-broker.js` and point `CHATTERING_OAUTH_BROKER_URL` at it.

---

## 2. End-to-End Architecture & Zero-Storage Handoff Flow

```
Admin Browser                  Self-Hosted Chattering Hub            auth.rockfrog.ai (Stateless)           Upstream OAuth Provider
─────────────                  ──────────────────────────            ────────────────────────────           ───────────────────────
1. Click "Connect Slack"
   ── POST /api/team/connectors/oauth/start ──►
                               Generate ephemeral X25519 (sk_H, pk_H)
                               + 24B CSPRNG nonce (in memory, 10m TTL,
                               bound to actor.id + provider + returnTo)
   ◄── { authorizeUrl, stateId } ──

2. Open authorizeUrl (popup/tab)
   ─────────────────────── GET /start/<provider>?return_to=...&hub_pub=pk_H&nonce=N ──────────────────────►
                                                                     Validate return_to, pk_H, nonce.
                                                                     Wrap {v,provider,return_to,hub_pub,
                                                                     nonce,iat,exp,jti[,pkce]} in
                                                                     HMAC-SHA256 signed state (10m TTL).
   ◄─────────────────────── 302 Location: https://<provider>/oauth/authorize?... ─────────────────────────

3. Admin approves least-privilege scopes on Slack / GitHub / Google / Microsoft ────────────────────────────────────────────────►
   ◄───────────────────────────────────────── 302 Location: https://auth.rockfrog.ai/callback/<provider>?code=C&state=S ────────

4. Browser delivers code + state to broker
   ──────────────────────────────── GET /callback/<provider>?code=C&state=S ──────────────────────────────►
                                                                     Verify HMAC state + TTL + provider.
                                                                     POST token exchange with client_secret
                                                                     (+ unwrapped PKCE code_verifier) ──────────────────────────►
                                                                     ◄─────────────────────────── { access_token, refresh_token }
                                                                     Generate ephemeral X25519 (sk_B, pk_B).
                                                                     ECDH(sk_B, pk_H) → HKDF-SHA256 → AES-256-GCM
                                                                     AAD = "<provider>|<nonce>|<return_to>".
                                                                     Zero secret Buffers; store NOTHING.
   ◄─────────────────────── 302 Location: <return_to>#envelope=<base64url> ───────────────────────────────
   (Fragment `#envelope=` is NEVER sent on the HTTP GET request → invisible to Hub proxies & access logs!)

5. GET /api/team/connectors/oauth/callback (strict CSP page, owner-only)
   ◄── HTML callback bridge ──
   Scrub `#envelope=` from URL via history.replaceState().
   ── POST /api/team/connectors/oauth/complete { envelope } (same-origin + Origin header) ──►
                               Verify owner RBAC + Origin CSRF + actor.id + single-use nonce (replay → 409).
                               Decrypt envelope with sk_H + expected AAD.
                               Immediately delete sk_H; mark nonce consumed.
                               Persist tokens into Hub AES-256-GCM vault (0600) + record scrubbed audit event.
   ◄── { ok: true, connector (masked) } ──
```

### Stateless Token Refresh (`POST /refresh/<provider>`)

Google Workspace and Microsoft 365 access tokens expire after ~1 hour. Because Rockfrog's OAuth `client_secret` never leaves `auth.rockfrog.ai`, confidential-client token refreshes cannot be signed directly by the Hub. To keep 1-click Google Workspace and Microsoft 365 connectors working permanently without storing anything on Rockfrog:

1. When `company-connectors.js` sees an expired `accessTokenExpiresAt` on a broker-connected Google Workspace or Microsoft 365 connector, the Hub generates a fresh ephemeral X25519 keypair + `nonce` and calls `POST <oauthBrokerUrl>/refresh/<provider>` with `{ refresh_token, hub_pub, nonce }`.
2. The broker exchanges `grant_type=refresh_token` with Google/Microsoft using its env-configured `client_id` + `client_secret`, encrypts the fresh `{ accessToken, refreshToken?, expiresIn }` to `hub_pub` with `AAD = "refresh|<provider>|<nonce>"`, zeroes local buffers, stores nothing, and responds `{ ok: true, envelope }`.
3. The Hub decrypts the envelope and persists the refreshed access token (and any rotated refresh token) back into its AES-256-GCM vault.

---

## 3. Cryptographic Protocol Specification

All cryptographic primitives live in `anywhere/oauth-broker.js` using exclusively Node.js `node:crypto` (zero third-party libraries).

### 3.1 Ephemeral X25519 Keys
- Both Hub (`pk_H`, `sk_H`) and Broker (`pk_B`, `sk_B`) generate fresh RFC 7748 X25519 keypairs per flow via `crypto.generateKeyPairSync('x25519')`.
- Wire encoding of public keys (`hub_pub`, `epk`): raw 32-byte Curve25519 u-coordinate encoded as **base64url** without padding (43 characters), extracted from/wrapped with the fixed 12-byte RFC 8410 SPKI DER prefix `302a300506032b656e032100`.
- **Small-subgroup / zero-point rejection:** Both endpoints reject any decoded public key not equal to 32 bytes, reject the all-zero 32-byte public key, and verify in constant time that the derived 32-byte X25519 shared secret is non-zero.

### 3.2 Signed Stateless `state` Token
```
state = base64url(JSON(payload)) "." base64url(HMAC-SHA256(OAUTH_BROKER_STATE_SECRET, "rockfrog-oauth-state:v1:" + payloadB64))
```
Payload fields:
- `v`: `1`
- `provider`: `'slack' | 'github' | 'google_workspace' | 'microsoft_365'`
- `return_to`: canonical validated Hub callback URL
- `hub_pub`: base64url 32-byte Hub ephemeral X25519 public key
- `nonce`: 16–128 char base64url Hub nonce
- `scope_mode`: `'default' | 'readonly'`
- `iat`, `exp`: Unix epoch seconds (`exp = iat + 600`, strictly enforced `<= 600s` TTL)
- `jti`: 12 random bytes base64url
- `pkce` *(Google Workspace & Microsoft 365)*: AES-256-GCM encrypted PKCE `code_verifier` wrapped under HKDF-SHA256(`OAUTH_BROKER_STATE_SECRET`, info=`"rockfrog-oauth-pkce:v1"`), allowing true stateless OAuth 2.1 `S256` PKCE without server-side session storage.

Verification checks exact two-part syntax, `crypto.timingSafeEqual` on the 32-byte HMAC tag, `payload.provider === routeProvider`, `nowSec <= payload.exp`, `exp - iat <= 610`, and re-validates `return_to`, `hub_pub`, and `nonce`.

### 3.3 Encrypted Token Envelope (`X25519-HKDF-SHA256-AES256GCM`)
- `sharedSecret = X25519(sk_B, pk_H)` (32 bytes, non-zero check)
- `salt = CSPRNG(16 bytes)`
- `iv = CSPRNG(12 bytes)`
- `aad = "<provider>|<nonce>|<return_to>"` (callback) or `"refresh|<provider>|<nonce>"` (refresh)
- `info = "rockfrog-oauth-broker:v1:" || raw(pk_B) || raw(pk_H) || utf8(aad)` (contributory key binding per NIST SP 800-56C / HPKE)
- `aesKey = HKDF-SHA256(ikm=sharedSecret, salt=salt, info=info, len=32)`
- `(ct, tag) = AES-256-GCM-Encrypt(key=aesKey, iv=iv, aad=utf8(aad), plaintext=JSON(tokens))`

Serialized envelope (base64url-encoded UTF-8 JSON placed in `#envelope=`):
```json
{
  "v": 1,
  "alg": "X25519-HKDF-SHA256-AES256GCM",
  "provider": "google_workspace",
  "nonce": "...",
  "epk": "<base64url 32B broker ephemeral public key>",
  "salt": "<base64url 16B HKDF salt>",
  "iv": "<base64url 12B GCM nonce>",
  "tag": "<base64url 16B GCM auth tag>",
  "ct": "<base64url ciphertext>"
}
```

### 3.4 Memory Hygiene & Honest Trade-offs
- Every `Buffer` holding `sharedSecret`, `aesKey`, serialized token JSON, or raw upstream HTTP response bytes is explicitly zeroed via `.fill(0)` in `finally` blocks.
- **Explicit Node.js/V8 trade-off:** JavaScript strings (such as parsed JSON token fields and the `Location` header string) are immutable on the V8 heap until garbage collection and cannot be deterministically scrubbed in userland JS. Zeroing buffers minimizes sensitive lifetimes within Node's runtime model, paired with `ProtectSystem=strict`, zero logging, and ephemeral short-lived memory usage.

---

## 4. Provider Scope Matrix (Least-Privilege by Construction)

| Provider | Env Vars (Broker Only) | OAuth Scopes | Privacy / Lifecycle Guarantees |
| --- | --- | --- | --- |
| `slack` | `ROCKFROG_SLACK_CLIENT_ID`, `ROCKFROG_SLACK_CLIENT_SECRET` | `channels:read,channels:history,groups:read,groups:history,chat:write` | Bot scopes ONLY; explicitly **NO `im:read`, `im:history`, `mpim:read`, `mpim:history`, or user scopes**. Personal DMs can never be read. |
| `github` | `ROCKFROG_GITHUB_CLIENT_ID`, `ROCKFROG_GITHUB_CLIENT_SECRET` | `repo,read:org` (or optional `scope_mode=readonly`: `public_repo,read:org`) | Org/repo issues, PRs, comments, reviews & CI failures. |
| `google_workspace` | `ROCKFROG_GOOGLE_CLIENT_ID`, `ROCKFROG_GOOGLE_CLIENT_SECRET` | `gmail.readonly calendar.readonly drive.readonly` | Strictly **read-only**; passes `access_type=offline&prompt=consent` + PKCE `S256` to mint and return a **Refresh Token** every time. |
| `microsoft_365` | `ROCKFROG_M365_CLIENT_ID`, `ROCKFROG_M365_CLIENT_SECRET` (+ optional `ROCKFROG_M365_TENANT`) | `offline_access Mail.Read Calendars.Read Files.Read.All` | Strictly **read-only**; passes `prompt=consent` + PKCE `S256` to mint and return a **Refresh Token**. |

---

## 5. Threat Model & Mitigations

| Threat | Attack Vector | Mitigation |
| --- | --- | --- |
| **CSRF / Login-Connect Injection** | Attacker tricks an admin into completing an OAuth flow with attacker-chosen workspace tokens. | Hub binds `nonce` + ephemeral `sk_H` to `actor.id`, `provider`, and `returnTo` (10-min TTL). `POST /complete` enforces strict same-origin `Origin` CSRF check, `Sec-Fetch-Site` checks, `actor.id` equality, and GCM AAD verification. |
| **Open Redirect via `return_to`** | Attacker abuses `auth.rockfrog.ai/start/<p>?return_to=https://evil.com/phish` or `javascript:...` to redirect victims. | Broker strictly requires `https://` (or `http://127.0.0.1` / `http://localhost` for dev), forbids credentials, query strings, fragments, backslashes, `..`, encoded slashes, and cloud metadata hosts, and requires the canonical path to end strictly in `/api/team/connectors/oauth/callback`. Optional `OAUTH_BROKER_ALLOWED_RETURN_HOSTS` restricts hostnames further for private enterprise brokers. On upstream errors, `state` is verified BEFORE any redirect. |
| **State Tampering / Mix-Up / Expiry** | Attacker modifies `return_to`, `hub_pub`, `provider`, or `exp` inside `state`, or replays a stale `state`. | Timing-safe HMAC-SHA256 verification with `OAUTH_BROKER_STATE_SECRET`, `state.provider === routeProvider`, and strict 10-minute `exp`/`iat` bounds. |
| **Authorization Code Interception** | Attacker intercepts `code` in transit or browser redirect. | Token exchange requires Rockfrog's confidential `client_secret` (never exposed to browsers or Hubs) plus stateless PKCE `S256` for Google Workspace and Microsoft 365. |
| **Ciphertext Tampering / Key Substitution** | Attacker alters `ct`, `tag`, `iv`, `epk`, or encrypts under a different `hub_pub`. | AES-256-GCM authentication tag + contributory HKDF binding + AAD (`provider|nonce|return_to`) reject any modification with `400`. Repeated decryption failures burn the pending nonce. |
| **Envelope / Nonce Replay** | Attacker replays a captured `#envelope=` against `/complete`. | Pending `sk_H` is deleted immediately upon completion and `nonce` is recorded in `oauthConsumedNonces`, rejecting any replay with **`409 Conflict`**. |
| **Token Leakage in Proxy / Access Logs** | Reverse proxy or browser history logs OAuth tokens in URLs or bodies. | Encrypted envelope travels strictly in URL `#fragment` (never sent to HTTP servers/proxies), callback page immediately scrubs fragment via `history.replaceState`, Caddy sets `log { output discard }`, all responses set `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, and Hub audit events pass tokens in `extraSecrets` for deep scrubbing. |
| **Privilege Escalation (RBAC)** | Member or guest attempts to list broker providers, start OAuth, or write connectors. | All 4 `/api/team/connectors/oauth/*` routes are classified `'owner'` in `policy.js` AND enforce `isOwnerTier(identity)` defense-in-depth in `team-signals-routes.js` (`403 Forbidden`). |
| **Real-Time Broker Compromise (Residual Risk)** | An attacker who achieves live code execution on `auth.rockfrog.ai` could read tokens passing transiently through memory during active exchanges. | Minimized via `DynamicUser=yes`, `ProtectSystem=strict`, zero storage, zero logging, minimal dependencies, and open-source code. Teams with zero-trust or strict SOC 2 boundaries that forbid any third-party transit should either **self-host their own broker** (`CHATTERING_OAUTH_BROKER_URL`) or use **"Bring your own OAuth app / tokens"** directly on their Hub. |

---

## 6. Hub API Reference

All endpoints are **owner/admin-only** (`policy.js`: `'owner'`):

- `GET /api/team/connectors/oauth/providers` — Probes configured `CHATTERING_OAUTH_BROKER_URL` (default `https://auth.rockfrog.ai`) `/healthz` and returns provider availability & scope metadata.
- `POST /api/team/connectors/oauth/start` — Validates CSRF `Origin`, generates ephemeral X25519 keypair + 10-min single-use `nonce` bound to `actor.id`, returns `{ ok, provider, stateId, nonce, authorizeUrl, returnTo, expiresAt }`.
- `GET /api/team/connectors/oauth/callback` — Owner-only strict-CSP HTML page (allowing top-level `Sec-Fetch-Mode: navigate` redirects from the broker) that reads `#envelope=`, clears the URL fragment, and POSTs `{ envelope }` same-origin to `/complete`.
- `POST /api/team/connectors/oauth/complete` — Validates CSRF `Origin`, owner RBAC, `actor.id`, and single-use `nonce` (`409` on replay), decrypts the X25519/AES-256-GCM envelope, saves credentials into `DATA_DIR/team-signals/connector-secrets.enc.json` (mode `0600`), records scrubbed audit event `team_connector.oauth_connected`, broadcasts `team-signals` update, and returns only masked connector metadata.

---

## 7. Production Deployment (`auth.rockfrog.ai`)

### 7.1 Register Official OAuth Apps
Configure each developer console with the exact broker callback URL:
- **Slack:** `https://auth.rockfrog.ai/callback/slack` (Bot Token Scopes: `channels:read`, `channels:history`, `groups:read`, `groups:history`, `chat:write`; enable public distribution)
- **GitHub:** `https://auth.rockfrog.ai/callback/github`
- **Google Cloud Console:** `https://auth.rockfrog.ai/callback/google_workspace` (OAuth 2.0 Web Application client; Gmail, Calendar, Drive read-only scopes)
- **Microsoft Entra ID:** `https://auth.rockfrog.ai/callback/microsoft_365` (Multi-tenant Web platform redirect URI; delegated Graph permissions `offline_access`, `Mail.Read`, `Calendars.Read`, `Files.Read.All`)

### 7.2 Provision Secrets & Install Service
```bash
# 1. Create root-only 0600 environment file
sudo install -m 0600 -o root -g root /dev/null /etc/rockfrog-oauth-broker.env
sudo tee /etc/rockfrog-oauth-broker.env >/dev/null <<EOF
OAUTH_BROKER_STATE_SECRET=$(openssl rand -base64 32)
ROCKFROG_SLACK_CLIENT_ID=...
ROCKFROG_SLACK_CLIENT_SECRET=...
ROCKFROG_GITHUB_CLIENT_ID=...
ROCKFROG_GITHUB_CLIENT_SECRET=...
ROCKFROG_GOOGLE_CLIENT_ID=...
ROCKFROG_GOOGLE_CLIENT_SECRET=...
ROCKFROG_M365_CLIENT_ID=...
ROCKFROG_M365_CLIENT_SECRET=...
EOF

# 2. Install systemd unit & Caddy config
sudo install -m 0644 anywhere/deploy/oauth-broker.service /etc/systemd/system/rockfrog-oauth-broker.service
sudo install -m 0644 anywhere/deploy/Caddyfile.oauth-broker /etc/caddy/conf.d/oauth-broker.caddy
sudo systemctl daemon-reload
sudo systemctl enable --now rockfrog-oauth-broker
sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl restart caddy

# 3. Verify zero-secret health endpoint
curl -fsS https://auth.rockfrog.ai/healthz
# => {"ok":true,"stateless":true,"storage":"none","providers":{"slack":true,"github":true,"google_workspace":true,"microsoft_365":true}}
```

### 7.3 Pointing a Hub at a Self-Hosted Broker
Set `CHATTERING_OAUTH_BROKER_URL=https://auth.internal.example.com` in the Hub's environment (default is `https://auth.rockfrog.ai`).
