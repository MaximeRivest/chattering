#!/usr/bin/env node
'use strict';
// chattering-node.js — Standalone CLI for Chattering's Networked Remote Hands Bridge (design/122).
//
// Works on BOTH headless GPU/build servers AND employee laptops with ZERO SSH
// and ZERO open inbound ports (connects outbound over WebSocket to the Team Hub):
//
//   chattering node pair <hub-url> [--mode server|laptop] [--name NAME]
//       [--allow-dir DIR]... [--max-access look|ask|full] [--tags a,b] [--no-browser]
//   chattering node run [--config FILE] [--mode server|laptop] [--allow-dir DIR]...
//       [--max-access look|ask|full] [--paused]
//   chattering node status [--config FILE]
//   chattering node pause
//   chattering node resume
//   chattering node forget [--config FILE]

try { require('./win-hide.js'); } catch {}
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const {
  RemoteHandsAgent,
  pairWithHub,
  readNodeConfig,
  writeNodeConfig,
  defaultConfigPath,
  defaultControlSocketPath,
  sendControlCommand,
} = require('./v2/hands/remote-agent.js');

function printHelp() {
  console.log(`chattering node — Networked Remote Hands Bridge (zero SSH, outbound WebSocket)

Commands:
  pair <hub-url>   Pair this machine with a Chattering Team Hub (shows an 8-char code)
  run              Connect outbound to the Hub and run the local Hands worker
  status           Show pairing config and live status of a running node agent
  pause            Instantly pause local execution while staying paired
  resume           Resume local execution after a local pause
  forget           Remove saved local node credentials

Options:
  --mode server|laptop          Server (GPU/build box) or Laptop (strict folder allowlist)
  --name <name>                 Display name for this node (defaults to hostname)
  --scope personal|team         Requested scope during pairing (laptop→personal, server→team)
  --allow-dir <path>            Allowed directory (repeatable; REQUIRED for laptop mode!)
  --max-access look|ask|full    Client-side maximum access cap (laptop default: ask)
  --tags <t1,t2,...>            Additional capability tags (e.g. gpu,nvidia-3090,docker)
  --config <path>               Path to remote-node.json config file
  --socket <path>               Path to local control Unix socket / named pipe
  --paused                      Start the agent paused locally
  --insecure-ws                 Explicitly allow plaintext http:// / ws:// to a non-loopback Hub
  --no-browser                  Do not auto-open the approval URL during pair

Examples:
  # Headless GPU / build server:
  chattering node pair https://hub.example.com --mode server --name gpu-01 --tags gpu,cuda
  chattering node run

  # Employee laptop companion (strict client-side folder allowlist & approval cap):
  chattering node pair https://hub.example.com --mode laptop --allow-dir ~/Projects/app --max-access ask
  chattering node run
  chattering node pause
`);
}

function parseArgs(argv) {
  const positional = [];
  const opts = { allowDir: [], tags: [] };
  const valued = new Set(['mode', 'name', 'scope', 'allow-dir', 'max-access', 'tags', 'config', 'socket', 'hub']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-')) { positional.push(a); continue; }
    if (a === '-h' || a === '--help') { opts.help = true; continue; }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    let val = eq > 0 ? a.slice(eq + 1) : undefined;
    if (valued.has(key)) {
      if (val === undefined) {
        if (i + 1 >= argv.length) throw new Error(`Option --${key} requires a value.`);
        val = argv[++i];
      }
      if (key === 'allow-dir') opts.allowDir.push(val);
      else if (key === 'tags') opts.tags.push(...val.split(',').map(s => s.trim()).filter(Boolean));
      else opts[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val;
    } else {
      opts[key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = val === undefined ? true : val;
    }
  }
  return { positional, opts };
}

function openInBrowser(url) {
  try {
    const cmd = require('./platform.js').openCommand(url);
    if (!cmd) return false;
    spawn(cmd.file, cmd.args, { stdio: 'ignore', detached: true }).unref();
    return true;
  } catch {
    return false;
  }
}

async function runCli(argv = process.argv.slice(2)) {
  const { positional, opts } = parseArgs(argv);
  const cmd = positional[0] || 'help';
  if (opts.help || cmd === 'help') {
    printHelp();
    return 0;
  }

  const configPath = opts.config || defaultConfigPath();
  const socketPath = opts.socket || defaultControlSocketPath();

  if (cmd === 'pair') {
    const hubUrl = positional[1] || opts.hub;
    if (!hubUrl) throw new Error('Usage: chattering node pair <hub-url> [--mode server|laptop] [--allow-dir DIR]');
    const mode = opts.mode || 'server';
    if (mode === 'laptop' && opts.allowDir.length === 0) {
      console.error('Warning: --mode laptop without --allow-dir starts fail-closed (no directories accessible). Pass --allow-dir ~/Projects/foo to grant access.');
    }
    const saved = await pairWithHub({
      hubUrl,
      name: opts.name || os.hostname(),
      mode,
      scope: opts.scope || '',
      tags: opts.tags,
      allowedDirs: opts.allowDir,
      maxAccess: opts.maxAccess || null,
      insecureWs: Boolean(opts.insecureWs),
      configPath,
      onCode: ({ code, approveUrl, expiresIn }) => {
        console.log(`\nPair this ${mode === 'laptop' ? 'laptop' : 'compute node'} with Chattering.\n`);
        console.log(`  Code:   ${code}`);
        console.log(`  Open:   ${approveUrl}`);
        console.log(`\nSign in to Chattering and approve this code in Settings → Compute Nodes (expires in ${Math.round(expiresIn / 60)} min).`);
        if (!opts.noBrowser && openInBrowser(approveUrl)) {
          console.log('(Opening approval page in your browser…)');
        }
      },
    });
    console.log(`\nPaired successfully!`);
    console.log(`  Node:   ${saved.name} (${saved.nodeId})`);
    console.log(`  Scope:  ${saved.scope} · mode: ${saved.mode}`);
    console.log(`  Config: ${configPath} (0600)`);
    if (saved.mode === 'laptop') {
      console.log(`  Max access: ${saved.maxAccess}`);
      console.log(`  Allowed dirs: ${saved.allowedDirs.length ? saved.allowedDirs.join(', ') : '(none — fail-closed)'}`);
    }
    console.log(`\nStart the agent with:\n  chattering node run`);
    return 0;
  }

  if (cmd === 'run') {
    const cfg = readNodeConfig(configPath);
    if (!cfg || !cfg.hubUrl || !cfg.token) {
      throw new Error(`No paired node config found at ${configPath}. Run: chattering node pair <hub-url>`);
    }
    const mode = opts.mode || cfg.mode || 'server';
    const allowedDirs = opts.allowDir.length ? opts.allowDir : (Array.isArray(cfg.allowedDirs) ? cfg.allowedDirs : []);
    const maxAccess = opts.maxAccess || cfg.maxAccess || (mode === 'laptop' ? 'ask' : 'full');
    const tags = opts.tags.length ? opts.tags : (Array.isArray(cfg.tags) ? cfg.tags : []);
    const agent = new RemoteHandsAgent({
      hubUrl: cfg.hubUrl,
      token: cfg.token,
      nodeId: cfg.nodeId || '',
      name: opts.name || cfg.name || os.hostname(),
      mode,
      allowedDirs,
      maxAccess,
      tags,
      paused: Boolean(opts.paused),
      insecureWs: Boolean(opts.insecureWs || cfg.insecureWs),
      controlSocketPath: socketPath,
    });

    agent.on('connected', info => {
      console.error(`[remote-hands] connected to ${cfg.hubUrl} as "${info.name}" (${info.nodeId}, ${info.scope}/${mode}${info.paused ? ', PAUSED' : ''})`);
    });
    agent.on('disconnected', info => {
      console.error(`[remote-hands] disconnected (${info.code}${info.reason ? ': ' + info.reason : ''})${info.permanent ? '' : ' — will reconnect'}`);
    });
    agent.on('reconnecting', info => {
      console.error(`[remote-hands] reconnecting (attempt ${info.attempt}) in ${(info.delayMs / 1000).toFixed(1)}s…`);
    });
    agent.on('revoked', () => {
      console.error('[remote-hands] this node was revoked on the Hub. Stopping.');
      agent.stop().then(() => process.exit(0));
    });

    const shutdown = () => {
      agent.stop().then(() => process.exit(0));
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);

    await agent.start();
    // Stay alive until SIGINT/SIGTERM/revoked.
    await new Promise(() => {});
  }

  if (cmd === 'status') {
    const cfg = readNodeConfig(configPath);
    if (!cfg) {
      console.log(`Not paired (${configPath} not found). Run: chattering node pair <hub-url>`);
      return 0;
    }
    console.log(`Node:   ${cfg.name} (${cfg.nodeId})`);
    console.log(`Hub:    ${cfg.hubUrl}`);
    console.log(`Scope:  ${cfg.scope} · mode: ${cfg.mode}`);
    console.log(`Access: max=${cfg.maxAccess || (cfg.mode === 'laptop' ? 'ask' : 'full')}`);
    if (cfg.allowedDirs && cfg.allowedDirs.length) {
      console.log(`Dirs:   ${cfg.allowedDirs.join(', ')}`);
    }
    try {
      const live = await sendControlCommand('status', socketPath);
      console.log(`Daemon: running (${live.connected ? 'connected' : 'disconnected'}, ${live.policy && live.policy.effectivePaused ? 'PAUSED' : 'active'}, ${live.activeRuns || 0} active run(s))`);
    } catch {
      console.log('Daemon: not running');
    }
    return 0;
  }

  if (cmd === 'pause' || cmd === 'resume') {
    const res = await sendControlCommand(cmd, socketPath);
    console.log(res.paused ? 'Remote Hands node is now PAUSED locally (new runs rejected while staying paired).' : 'Remote Hands node is now RESUMED.');
    return 0;
  }

  if (cmd === 'forget') {
    try { await sendControlCommand('stop', socketPath); } catch {}
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
      console.log(`Removed local node credentials (${configPath}). Revoke it in Chattering Settings → Compute Nodes if still listed.`);
    } else {
      console.log('No local node credentials found.');
    }
    return 0;
  }

  if (cmd === 'allow-dir' && positional[1]) {
    const cfg = readNodeConfig(configPath);
    if (!cfg) throw new Error('Not paired yet. Run `chattering node pair <hub-url>` first.');
    const nextDirs = [...new Set([...(cfg.allowedDirs || []), positional[1]])];
    writeNodeConfig({ ...cfg, allowedDirs: nextDirs }, configPath);
    console.log(`Added allowed directory: ${positional[1]} (restart \`chattering node run\` to apply).`);
    return 0;
  }

  throw new Error(`Unknown command "${cmd}". Run \`chattering node help\`.`);
}

if (require.main === module) {
  runCli().then(
    code => { if (typeof code === 'number' && code !== 0) process.exit(code); },
    err => { console.error('chattering-node:', err && err.message ? err.message : err); process.exit(1); }
  );
}

module.exports = { runCli, parseArgs };
