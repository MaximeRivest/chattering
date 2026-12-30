'use strict';
// Adapter Registry — discovers all 5 Translator Plugs in parallel without
// triggering logins, installers, or paid inference probes.

const pi = require('./pi.js');
const agy = require('./agy.js');
const claude = require('./claude.js');
const codex = require('./codex.js');
const muse = require('./muse.js');
const { managedHarnessBinDirs, withManagedHarnessPath } = require('../sandbox.js');

const ADAPTERS = new Map([
  ['agy', agy],
  ['claude', claude],
  ['codex', codex],
  ['pi', pi],
  ['muse', muse],
]);

function getAdapter(agentId) {
  return ADAPTERS.get(String(agentId || '')) || null;
}

async function discoverAll({ cwd = null, env = process.env, refresh = false } = {}) {
  const effectiveEnv = withManagedHarnessPath(env);
  const list = [...ADAPTERS.values()];
  const settled = await Promise.allSettled(
    list.map(adapter => adapter.discover({ cwd, env: effectiveEnv, refresh }))
  );
  const connections = [];
  for (let i = 0; i < settled.length; i++) {
    const r = settled[i];
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      connections.push(...r.value);
    } else if (r.status === 'rejected') {
      connections.push({
        id: list[i].id,
        connectionId: list[i].id,
        agentId: list[i].id,
        account: 'default',
        name: list[i].id,
        accountLabel: list[i].id,
        available: false,
        unavailableReason: r.reason ? r.reason.message : 'Discovery failed',
        models: [],
        capabilities: {},
      });
    }
  }
  return connections;
}

module.exports = {
  ADAPTERS,
  getAdapter,
  discoverAll,
  managedHarnessBinDirs,
  withManagedHarnessPath,
};
