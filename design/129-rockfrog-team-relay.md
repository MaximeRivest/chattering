# 129 · Rockfrog Team Relay (`*.rockfrog.team`): Zero-DNS Team Tunnel & Reverse Relay

**Status:** Implemented.
**Builds on:** [design/85](85-anywhere.md) (Chattering Anywhere relay), [design/92](92-public-links.md) (public addresses), [design/106](106-actors-and-the-unprivileged-hub.md) (Unprivileged Hub & disk-ratchet), [design/124](124-team-deploy-and-lifecycle.md) (Team Setup Wizard, SSO & Audit Trail).

---

## 1. Problem & Goal

A startup team self-hosting Chattering on an office Mac Mini, a bare-metal Linux workstation, or a private VPC VM often hits a frustrating Day-1 wall before anyone can sign in: buying/delegating a domain, editing DNS records, configuring port forwarding or a corporate firewall exception, and wiring TLS certificates.

**Rockfrog Team Relay (`*.rockfrog.team`)** eliminates that friction in seconds:

1. **Zero DNS, zero open inbound ports:** The self-hosted Chattering Hub opens a single outbound TLS WebSocket (`wss://relay.rockfrog.team/_team/tunnel`) to the relay. Even behind NAT, residential routers, or locked-down office firewalls, `https://<slug>.rockfrog.team` works immediately.
2. **Full Hub parity over one multiplexed tunnel:** Streams standard HTTP GET/POST, **unbuffered Server-Sent Events (`/api/events`)**, and full-duplex **WebSockets (`/api/v2/ws`, `/api/collab/*`, `/api/ink/live`, `/api/live-terminal/ws`)** with backpressure and heartbeat recovery.
3. **Zero team data storage, zero request-body logging:** The relay stores **no** conversations, files, user rosters, cookies, or request/response bodies. The only durable file is `slugs.json` (`0600`), mapping a claimed slug to the **SHA-256 hash** of its 256-bit tunnel token.
4. **Instant self-hosting portability:** Both the relay (`anywhere/team-relay.js`) and the Hub client (`anywhere/team-tunnel.js`) have **zero external npm dependencies** (Node.js built-ins only). Any team can run `node anywhere/team-relay.js` behind their own Caddy + wildcard domain, enter their custom `Relay URL` in **Settings → team**, or drop the relay completely whenever they switch to a direct custom domain.

---

## 2. System Architecture & Wire Protocol

```text
  Browser / Mobile / OIDC IdP
        │  HTTPS / WSS (wildcard TLS cert for *.rockfrog.team)
        ▼
  Caddy v2 (ubuntu@encrypted-link-relay, flush_interval -1, zero access logs)
        │  HTTP/1.1 + WebSocket Upgrade on 127.0.0.1:8792
        ▼
  anywhere/team-relay.js (DynamicUser, IPAddressDeny=any, localhost-only)
        │  Single outbound WSS tunnel per team (GET /_team/tunnel)
        │  Auth: Authorization: Bearer rft_... + X-Team-Slug: <slug>
        │  5-byte binary framing + round-robin StreamMux + CREDIT backpressure
        ▲  (initiated outbound by the Hub)
        │
  anywhere/team-tunnel.js (inside self-hosted Chattering Team Hub)
        │  Loopback-only HTTP/1.1 + RFC 6455 WS to 127.0.0.1:<hubPort>
        │  Preserves Host: <slug>.rockfrog.team, Origin, Cookie, X-Forwarded-*
        ▼
  Chattering Hub (server.js)
```

### Components

| Module | Role | Dependencies |
|---|---|---|
| `anywhere/team-wire.js` | Shared 5-byte binary framing (`FT`), round-robin `StreamMux`, header sanitization, slug validator, constant-time hash helpers, and zero-dep RFC 6455 `WsClientConn` | Node built-ins (`http`, `https`, `crypto`, `events`) |
| `anywhere/team-relay.js` | Standalone relay server: slug registration (`POST/DELETE /_team/register`), tunnel upgrade (`GET /_team/tunnel`), aggregate health (`GET /_team/healthz`), and `<slug>.<baseDomain>` ingress | Node built-ins + `wsserver.js` + `team-wire.js` |
| `anywhere/team-tunnel.js` | Hub-side outbound client: atomic `0600` credential store (`DATA_DIR/team-relay.json`, marked `// hub-own:`), exponential backoff + jitter reconnect, local HTTP/SSE/WS forwarding | Node built-ins + `team-wire.js` |
| `team-admin-routes.js` & `policy.js` | Owner-only `/api/team/relay`, `/api/team/relay/claim`, `/api/team/relay/disconnect` routes with scrubbed audit events (`team_relay.*`) | Existing hub infrastructure |
| `team-setup-ui.js` & `team-setup.css` | **Zero-DNS Team Address (`*.rockfrog.team`)** card in Settings → team (Light, Dark, Binary E-Ink) | Browser DOM + existing design tokens |

### Multiplexed Binary Framing (`anywhere/team-wire.js`)

Every tunnel message travels inside a binary WebSocket frame with a 5-byte header:

```text
Byte 0       : frame type (FT, 1..15)
Bytes 1..4   : streamId (uint32 big-endian; stream 0 = control plane)
Bytes 5..N   : payload (JSON metadata or raw chunk bytes up to 64 KiB)
```

- **HTTP / SSE streams:** `REQ (1)` → `REQ_BODY (2)`* → `REQ_END (3)` from relay to Hub; `RES (4)` → `RES_BODY (5)`* → `RES_END (6)` from Hub to relay; `ABORT (7)` either direction.
  - **Unbuffered SSE guarantee:** `team-tunnel.js` forwards `RES` and every `RES_BODY` chunk immediately without gzip re-buffering; `team-relay.js` calls `res.flushHeaders()` on `RES` and writes every chunk directly; Caddy sets `flush_interval -1`.
  - **Clean client disconnect:** `team-relay.js` monitors `res.on('close')` with `!res.writableEnded` (never `req.on('close')`, which fires prematurely on `GET` in modern Node) and sends `ABORT` immediately so closed SSE tabs release Hub resources right away.
- **WebSocket streams:** `WS_OPEN (8)` → Hub dials local `ws://127.0.0.1:<port><path>` first and answers either `WS_OPENED (9)` (with negotiated `Sec-WebSocket-Protocol`) or `WS_REJECT (10)` (with exact HTTP `401`/`403`/`404` status). Only after `WS_OPENED` does `team-relay.js` emit `101 Switching Protocols` to the visitor, then relays `WS_TEXT (11)`, `WS_BINARY (12)`, and `WS_CLOSE (13)`.
- **Flow control & fairness:**
  - `StreamMux` gives Stream 0 (`CTRL`) and `CREDIT (14)` frames strict priority so heartbeats and window updates never starve behind a bulk file download, while active data streams interleave round-robin in `64 KiB` frames.
  - Per-stream `1 MiB` credit window (`CREDIT` issued every `128 KiB` drained to the downstream socket) + `1 MiB` WebSocket high-water mark propagate TCP backpressure end to end.
- **Heartbeat & clean reconnect replacement:**
  - Both RFC 6455 Ping/Pong and Stream 0 `CTRL { t: 'ping' | 'pong' }` run every 25s (idle cutoff 90s), detecting silently dropped NAT bindings even across intermediaries that swallow control frames.
  - On reconnect with a valid token, `team-relay.js` atomically swaps the new `TunnelSession` into the `tunnels` map *before* sending `CTRL { t: 'replaced' }` and closing the old connection, preventing any race window where the old close handler removes the new session.
  - On Hub shutdown (`SIGTERM`/`SIGINT`), `team-tunnel.js` sends `CTRL { t: 'drain' }`, closes cleanly (`1001`), and preserves `enabled: true` on disk so the Hub automatically reconnects on restart.

---

## 3. Threat Model & Security Controls

| Threat | Attack Vector | Mitigation |
|---|---|---|
| **Slug squatting & homograph abuse** | Automated bulk registration, grabbing `www`/`auth`/`admin`/`api`, or Punycode spoofing (`xn--...`) | Strict `^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$` validation; `xn--` prefix rejected; comprehensive `RESERVED_SLUGS` set (`www`, `api`, `auth`, `admin`, `status`, `mail`, `relay`, `docs`, `get`, `services`, plus DNS/RFC-2142/Chattering names); per-IP sliding-window registration rate limiter (`429` + `Retry-After`); global `maxSlugs` quota; optional `TEAM_RELAY_INVITE_CODE` gate verified via `crypto.timingSafeEqual`. |
| **Credential theft & offline cracking** | Compromised relay disk / backup read of `slugs.json`, or timing oracle on auth | 256-bit CSPRNG `rft_...` token (high entropy; immune to brute-force); relay stores **only** `sha256(token)` in atomic `0600` `slugs.json`; constant-time `crypto.timingSafeEqual` verification executes even for non-existent slugs; per-IP auth failure rate limiter; Hub stores `team-relay.json` at `0600` and never returns plaintext tokens on `GET /api/team/relay`; `audit-log.js` automatically scrubs `\brft_[A-Za-z0-9_-]{12,}\b`. |
| **Replay & credential leakage over cleartext** | Sniffing `rft_...` over HTTP or injecting rogue relay URLs | `normalizeRelayUrl()` enforces `https://` (`wss://`) for all non-loopback relays and rejects embedded URL credentials (`user:pass@host`). |
| **SSRF & Host/Header injection** | Crafting `Host`, `X-Forwarded-For`, `Tailscale-User-Login`, or `http://internal/...` paths to reach internal hosts or impersonate the local Hub console | Hub tunnel **only** dials `localTarget()` (`127.0.0.1:<hubPort>`) and rejects any path not starting with single `/` or containing CR/LF/NUL. Relay strips all RFC 9110 hop-by-hop headers (including dynamic `Connection` tokens) plus untrusted `X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `Tailscale-*`, and `X-Chattering-*`, then stamps authoritative `Host: <slug>.<baseDomain>`, `X-Forwarded-Host`, `X-Forwarded-Proto: https`, and `X-Forwarded-For`. Non-empty `X-Forwarded-For` guarantees `server.js` `isLocalRequest()` is always `false` (`door === 'public'`). Hub `allowedHostOptions()` dynamically accepts `<slug>.<baseDomain>`. |
| **Control-plane confusion** | Visiting `https://acme.rockfrog.team/_team/register` or `/_team/healthz` | `classifyHost()` routes all valid tenant subdomains (`<slug>.<baseDomain>`) exclusively to the team's Hub — tenant subdomains can never invoke relay control routes (`/_team/*`). |
| **Cross-Site WebSocket Hijacking (CSWSH)** | Malicious web page opening `wss://acme.rockfrog.team/api/v2/ws` with victim's cookies | Relay forwards visitor `Host`, `Origin`, `Cookie`, and `Sec-Fetch-Site` faithfully to the Hub and defers `101 Switching Protocols` until the Hub approves. Chattering's existing `upgradeRequestInner` rejects `Sec-Fetch-Site: cross-site`/`same-site` and any `Origin` host mismatch with `403 Forbidden`, which the relay propagates verbatim via `WS_REJECT`. |
| **DoS / Slowloris / Memory exhaustion** | Trickling HTTP headers, opening thousands of streams, or stalling downloads to OOM relay/Hub | `server.headersTimeout = 15s` (Slowloris defense) while `requestTimeout = 0` preserves legitimate SSE; `requestHeaderTimeoutMs = 30s` and `wsOpenTimeoutMs = 15s` abort unresponsive requests; `maxConcurrentStreams = 256` per tunnel; `1 MiB` per-stream `CREDIT` window and `1 MiB` socket high-water cap bound RAM; `maxRegisterBodyBytes = 4 KiB`; `maxWsPayload = 16 MiB`; hardened systemd unit (`MemoryMax=512M`, `TasksMax=128`, `IPAddressDeny=any`, `IPAddressAllow=localhost`). |
| **Tenant privilege escalation on Hub** | Non-owner team member claiming, redirecting, or disconnecting the team's relay | All `/api/team/*` routes are `owner`-only in `policy.js` (`ROUTES` + `ACCOUNT_ROUTES: 'index'`) AND double-checked with `canManageUsers(identity)` in `team-admin-routes.js`. Members receive `403`. Every claim/disconnect/release writes a scrubbed `team_relay.*` audit log entry. |

### Explicit Trust Boundary & Trade-Off

Unlike `anywhere/relay.js` (WebRTC DTLS end-to-end encryption between a paired phone and computer) or `anywhere/site.js` (SNI-routed TLS passthrough where the Hub holds the certificate), **`*.rockfrog.team` terminates TLS at Caddy on the relay server** so that any team Hub gets an instant wildcard HTTPS address without solving ACME challenges, publishing per-hub certificates to CT logs, or running HAProxy SNI passthrough for WebSockets/OIDC.

Because TLS terminates at the relay's Caddy proxy, the relay operator is in the plaintext HTTP path in memory while requests transit. We make this trade-off explicit and minimize it three ways:
1. **Zero-log, zero-storage runtime:** Volatile in-memory journald, no Caddy `log` directive, zero request/response logging in `team-relay.js`, loopback-only systemd firewall (`IPAddressDeny=any`, `IPAddressAllow=localhost`), and small auditable zero-dep source.
2. **No lock-in / 1-minute self-hosting:** Teams with strict compliance requirements can run `node anywhere/team-relay.js` on their own €5 VPS under their own wildcard domain and enter that `Relay URL` in **Settings → team**, or configure a direct reverse proxy + custom domain (`CHATTERING_PUBLIC_URL`) and click **Release** at any time.

---

## 4. Privacy Guarantees

- **Zero team data persisted:** The relay never writes conversations, user identities, cookies, OAuth tokens, files, or request payloads to disk or logs.
- **Minimal registry state:** `TEAM_RELAY_STATE_DIR/slugs.json` (`0600`) contains strictly `{ "v": 1, "slugs": { "<slug>": { "tokenHash": "<sha256-hex>", "createdAt": "<iso>" } } }`.
- **Aggregate-only health check:** `GET /_team/healthz` returns strictly `{"ok":true,"activeTunnels":N}` — never enumerates slugs, IPs, connection times, or traffic counters per tenant.
- **No enumeration via offline pages:** Any valid non-reserved `<slug>.<baseDomain>` without an active tunnel receives a uniform friendly `503 Service Unavailable` offline response (`Retry-After: 5`), without revealing whether an offline slug is registered or unclaimed.

---

## 5. Hub Integration

### Endpoints (`policy.js`: `/api/team/*` = `owner`, `ACCOUNT_ROUTES` = `'index'`)

- `GET /api/team/relay` — Returns live tunnel status (`state`, `configured`, `enabled`, `slug`, `baseDomain`, `publicUrl`, `relayUrl`, `defaultRelayUrl`, masked `tokenHint`, `claimedAt`, `connectedAt`, `activeStreams`, `reconnectAttempts`, `lastError`). Plaintext `rft_...` token is **never** returned.
- `POST /api/team/relay/claim` — Accepts `{ slug, relayUrl?, inviteCode? }` (or `{ reconnect: true }` to resume a paused claim). Registers on the relay, saves `DATA_DIR/team-relay.json` (`0600`), opens the tunnel immediately, updates `allowedHostOptions()` (and acts as fallback for `effectivePublicUrl()` when no custom `publicUrl` is set), and records a scrubbed `team_relay.claimed` (or `team_relay.connected`) audit event.
- `POST /api/team/relay/disconnect` — Accepts `{ release?: boolean, force?: boolean }`. With `release: false` (default), pauses the tunnel while retaining the claimed slug and records `team_relay.disconnected`. With `release: true`, calls `DELETE /_team/register` on the relay, removes `DATA_DIR/team-relay.json`, and records `team_relay.released`.

### UI (`Settings → team`, `team-setup-ui.js` & `team-setup.css`)

The **Zero-DNS Team Address (`*.rockfrog.team`)** card displays:
- Live status pill (`Connected`, `Connecting…`, `Reconnecting…`, or `Disconnected`).
- Unclaimed state: single-step `<slug>.rockfrog.team` input, optional collapsible self-hosted `Relay URL` & `Invite code`, and **Claim & Connect** button.
- Claimed state: clickable `https://<slug>.rockfrog.team` link with **Copy** button, relay & masked credential metadata, **Disconnect** / **Reconnect**, and two-step confirmed **Release**.
- Full Light, Dark, and Binary E-Ink contrast support using Chattering design tokens.

---

## 6. Production Deployment Guide (`ubuntu@encrypted-link-relay`)

`ubuntu@encrypted-link-relay` already runs `anywhere/relay.js` (`:8790`), `anywhere/site.js` (`:8791`), HAProxy (`:443`), and Caddy (`:8443` behind HAProxy, importing `/etc/caddy/conf.d/*.caddy`). Because HAProxy only diverts `*.rockfrog.site` to `site.js` and sends all other TLS SNIs to Caddy, **`*.rockfrog.team` coexists cleanly with zero HAProxy changes**.

### Step 1: Cloudflare DNS & Scoped API Token

1. In Cloudflare DNS for `rockfrog.team`, create **DNS-only (gray cloud)** records pointing to `encrypted-link-relay`'s public IPv4 and IPv6 addresses:
   - `A` / `AAAA` for `rockfrog.team`
   - `A` / `AAAA` for `*.rockfrog.team`
2. Create a scoped Cloudflare API token with **Zone → DNS → Edit** restricted solely to the `rockfrog.team` zone.

### Step 2: Enable Cloudflare DNS-01 in Caddy

```sh
ssh ubuntu@encrypted-link-relay
sudo caddy add-package github.com/caddy-dns/cloudflare

# Store the Cloudflare DNS token securely (0600, readable by systemd/Caddy only)
sudo install -d -m 0750 -o root -g caddy /etc/caddy
sudo bash -c 'umask 077; printf "CLOUDFLARE_API_TOKEN=%s\n" "<TOKEN>" > /etc/caddy/cloudflare.env'
sudo chown root:caddy /etc/caddy/cloudflare.env
sudo chmod 0640 /etc/caddy/cloudflare.env

# Wire the env file into caddy.service via a systemd drop-in
sudo tee /etc/systemd/system/caddy.service.d/20-cloudflare-dns.conf >/dev/null <<'EOF'
[Service]
EnvironmentFile=/etc/caddy/cloudflare.env
EOF
```

### Step 3: Deploy Relay Code & Enable `chattering-team-relay.service`

1. Push the commit containing `anywhere/team-relay.js` and `anywhere/team-wire.js`, then run `anywhere/deploy/deploy-relay.sh` (which ships `anywhere/` and `wsserver.js` atomically to `/opt/chattering-anywhere/current`).
2. Install the systemd unit and Caddy snippet:

```sh
ssh ubuntu@encrypted-link-relay 'sudo bash -se' <<'EOF'
set -euo pipefail
install -m 0644 /opt/chattering-anywhere/current/anywhere/deploy/team-relay.service \
  /etc/systemd/system/chattering-team-relay.service
install -m 0644 /opt/chattering-anywhere/current/anywhere/deploy/Caddyfile.team-relay \
  /etc/caddy/conf.d/team-relay.caddy

# Optional: set an invite code while onboarding early pilot teams
# printf "TEAM_RELAY_INVITE_CODE=...\n" | install -m 0600 /dev/stdin /etc/chattering-team-relay.env

caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl daemon-reload
systemctl enable --now chattering-team-relay
systemctl restart caddy
EOF
```

### Step 4: Verify Live Deployment

```sh
# Local aggregate health check (on encrypted-link-relay)
curl -fsS http://127.0.0.1:8792/_team/healthz
# -> {"ok":true,"activeTunnels":0}

# Public TLS + wildcard cert verification (from any client)
curl -fsS https://relay.rockfrog.team/_team/healthz
# -> {"ok":true,"activeTunnels":0}

# Verify offline subdomain returns friendly 503 (never 502 or 404 cert error)
curl -i https://smoke-offline.rockfrog.team/
# -> HTTP/2 503 ... Team Hub Offline
```

### Self-Hosting Your Own Team Relay

Any company can host an isolated team relay on a minimal Linux VM:

```sh
TEAM_RELAY_BASE_DOMAIN=ai.yourcompany.com \
TEAM_RELAY_STATE_DIR=/var/lib/chattering-team-relay \
TEAM_RELAY_INVITE_CODE="$(openssl rand -hex 16)" \
TRUST_PROXY=1 PORT=8792 HOST=127.0.0.1 \
  node anywhere/team-relay.js
```

Point `*.ai.yourcompany.com` at Caddy with `Caddyfile.team-relay` (substituting your domain), then enter `https://relay.ai.yourcompany.com` under **Settings → team → Zero-DNS Team Address → Self-hosted relay URL**.
