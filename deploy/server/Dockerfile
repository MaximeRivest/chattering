# Chattering Team Hub — Production Container Image (design/120, design/124)
#
# Build from repository root:
#   docker build -f deploy/server/Dockerfile -t chattering/hub:latest .
#
# Runs strictly as dedicated non-root system user `chattering` (UID/GID 990)
# with all persistent state decoupled from $HOME under /var/lib/chattering.

# ---- Stage 1: Install locked runtime dependencies ----
FROM node:24-bookworm-slim AS runtime-builder

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      python3 \
      make \
      g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY runtime/package.json runtime/package-lock.json ./runtime/
RUN npm ci --prefix runtime --omit=dev --no-audit --no-fund

# ---- Stage 2: Minimal hardened production runtime ----
FROM node:24-bookworm-slim AS production

RUN apt-get update && apt-get install -y --no-install-recommends \
      tini \
      git \
      bubblewrap \
      ca-certificates \
      curl \
      sqlite3 \
      openssh-client \
      ripgrep \
      acl \
    && rm -rf /var/lib/apt/lists/*

# Dedicated non-root system account (UID < 1000, non-login shell)
RUN groupadd --system --gid 990 chattering \
    && useradd --system --uid 990 --gid 990 \
       --home-dir /var/lib/chattering \
       --shell /usr/sbin/nologin \
       --comment "Chattering Hub Service" \
       chattering

# Pre-create hub state layout per design/120
RUN install -d -o chattering -g chattering -m 0755 /var/lib/chattering \
    && install -d -o chattering -g chattering -m 0700 \
         /var/lib/chattering/config \
         /var/lib/chattering/config/pi-agent \
         /var/lib/chattering/data \
         /var/lib/chattering/cache \
         /var/lib/chattering/notes \
    && install -d -o chattering -g chattering -m 0755 /var/lib/chattering/runtime \
    && install -d -o root -g root -m 0755 /var/lib/chattering/people

WORKDIR /opt/chattering

# Copy application code read-only (owned by root, readable/executable by chattering)
COPY --chown=root:root . /opt/chattering
COPY --from=runtime-builder --chown=root:root /build/runtime/node_modules /opt/chattering/runtime/node_modules

# Remove non-runtime repository clutter inside image to minimize attack surface
RUN rm -rf /opt/chattering/.git /opt/chattering/android /opt/chattering/test /opt/chattering/v2/test \
    && chmod -R a+rX /opt/chattering

ENV NODE_ENV=production \
    HOME=/var/lib/chattering \
    PORT=7433 \
    CHATTERING_HOST=0.0.0.0 \
    CHATTERING_HUB_DIR=/var/lib/chattering \
    CHATTERING_TLS_PORT=0 \
    CHATTERING_PREVIEW_PORT=7435 \
    CHATTERING_PREVIEW_TLS_PORT=0 \
    CHATTERING_NO_SYNC=0

EXPOSE 7433 7435
VOLUME ["/var/lib/chattering"]

USER chattering:chattering

HEALTHCHECK --interval=20s --timeout=5s --start-period=25s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 7433) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server.js"]
