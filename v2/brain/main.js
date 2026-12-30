'use strict';
// Chattering v2 Process Entrypoint.
//
// Starts:
//   1. Master Notebook SQLite DB (~/.local/share/chattering-v2/notebook.db)
//   2. Crash recovery for any runs interrupted by a prior restart
//   3. Isolated per-person Hands worker process
//   4. AgentCoordinator + HTTP/WebSocket server
//   5. Background read-only scan of existing v1 conversations (non-blocking)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { MasterNotebook } = require('./notebook.js');
const { HandsClient } = require('./hands-client.js');
const { AgentCoordinator } = require('./coordinator.js');
const { createV2Server } = require('./server.js');
const { scanExternalSessions } = require('./importer.js');

function parseArgs(argv) {
  const opts = {
    port: Number(process.env.CHATTERING_V2_PORT || process.env.PORT || 7550),
    host: process.env.CHATTERING_V2_HOST || '127.0.0.1',
    dataDir: process.env.CHATTERING_V2_DATA_DIR || path.join(os.homedir(), '.local', 'share', 'chattering-v2'),
    skipImportScan: process.env.CHATTERING_V2_NO_SCAN === '1',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (a === '--host' && argv[i + 1]) opts.host = argv[++i];
    else if (a === '--lan') opts.host = '0.0.0.0';
    else if (a === '--data-dir' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a === '--no-scan') opts.skipImportScan = true;
  }
  return opts;
}

function loadOrCreateToken(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tokFile = path.join(dataDir, 'auth-token');
  try {
    const existing = fs.readFileSync(tokFile, 'utf8').trim();
    if (existing.length >= 24) return existing;
  } catch {}
  const fresh = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokFile, fresh + '\n', { mode: 0o600 });
  return fresh;
}

async function startApp(options = {}) {
  const opts = { ...parseArgs(process.argv.slice(2)), ...options };
  fs.mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });

  const dbPath = path.join(opts.dataDir, 'notebook.db');
  const token = opts.authToken || loadOrCreateToken(opts.dataDir);
  const notebook = new MasterNotebook(dbPath);
  notebook.recoverInterruptedRuns();

  const hands = new HandsClient({ env: { ...process.env, CHATTERING_V2_DATA_DIR: opts.dataDir } });
  await hands.start();

  const coordinator = new AgentCoordinator({ notebook, hands });
  const app = createV2Server({
    notebook,
    hands,
    coordinator,
    authToken: token,
    requireTokenOnLocalhost: !!opts.requireTokenOnLocalhost,
  });

  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(opts.port, opts.host, () => resolve());
  });

  const addr = app.server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  coordinator.setServerEndpoint({ port: actualPort, token });

  // Kick off background discovery and read-only v1 history scan without delaying boot.
  coordinator.discover().catch(() => {});
  if (!opts.skipImportScan) {
    scanExternalSessions(notebook, process.env).catch(() => {});
  }

  return {
    port: actualPort,
    host: opts.host,
    token,
    notebook,
    hands,
    coordinator,
    app,
    async stop() {
      await app.close();
      try { notebook.persistLiveNodes(); } catch {}
      hands.close();
      notebook.close();
    },
  };
}

if (require.main === module) {
  startApp().then(instance => {
    const localUrl = `http://127.0.0.1:${instance.port}`;
    console.log(`\nChattering v2 is running!`);
    console.log(`  Local:  ${localUrl}`);
    if (instance.host === '0.0.0.0') {
      const nets = os.networkInterfaces();
      for (const list of Object.values(nets)) {
        for (const n of list || []) {
          if (n.family === 'IPv4' && !n.internal) {
            console.log(`  Remote: http://${n.address}:${instance.port}/?token=${instance.token}`);
          }
        }
      }
    }
    console.log('');

    const shutdown = () => {
      instance.stop().finally(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }).catch(err => {
    console.error('Failed to start Chattering v2:', err.message);
    process.exit(1);
  });
}

module.exports = { startApp };
