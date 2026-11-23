'use strict';
// Canonical Chattering v2 domain types, capability contracts, effort mapping,
// and display-event definitions. Zero I/O, zero vendor imports.

const ACCESS_MODES = Object.freeze([
  { id: 'look', label: 'Just look', short: 'Look', description: 'Read-only sandbox: the AI can inspect files and run read-only checks, never change files.' },
  { id: 'ask', label: 'Ask me first', short: 'Ask', description: 'The AI pauses and shows a clickable Allow/Deny card right in chat before editing or running commands.' },
  { id: 'full', label: 'Full access', short: 'Full', description: 'The AI can edit files and run commands directly in the workspace without stopping to ask.' },
]);

const EFFORT_LEVELS = Object.freeze([
  { id: 'quick', label: 'Quick', native: ['low', 'minimal', 'off'] },
  { id: 'normal', label: 'Normal', native: ['medium', 'normal'] },
  { id: 'deep', label: 'Deep', native: ['high'] },
  { id: 'max', label: 'Max', native: ['xhigh', 'max', 'ultra'] },
]);

const ACCESS_IDS = new Set(ACCESS_MODES.map(m => m.id));
const EFFORT_IDS = new Set(EFFORT_LEVELS.map(e => e.id));

const NODE_KINDS = new Set(['user', 'assistant', 'merge', 'system']);
const NODE_STATUSES = new Set([
  'queued', 'running', 'waiting_approval', 'completed', 'incomplete', 'cancelled', 'failed',
]);

// Map a unified effort id ('quick'|'normal'|'deep'|'max') to the closest
// native effort supported by a model/agent, or null if unsupported.
function mapEffortToNative(unifiedEffort, supportedNative) {
  if (!Array.isArray(supportedNative) || !supportedNative.length) return null;
  const normalized = supportedNative.map(s => String(s).toLowerCase());
  const raw = String(unifiedEffort || '').toLowerCase();
  if (normalized.includes(raw)) return supportedNative[normalized.indexOf(raw)];
  const entry = EFFORT_LEVELS.find(e => e.id === raw);
  if (entry) {
    for (const candidate of entry.native) {
      const idx = normalized.indexOf(candidate);
      if (idx >= 0) return supportedNative[idx];
    }
  }
  // Nearest sensible fallback within supportedNative (ordered low -> max)
  if (raw === 'max') return supportedNative[supportedNative.length - 1];
  if (raw === 'quick') return supportedNative[0];
  if (raw === 'deep') return supportedNative[Math.min(supportedNative.length - 1, Math.max(0, supportedNative.length - 2))];
  return supportedNative[Math.floor(supportedNative.length / 2)];
}

// Map a native effort string back to a unified effort id.
function mapNativeToUnifiedEffort(nativeEffort) {
  const n = String(nativeEffort || '').toLowerCase();
  for (const e of EFFORT_LEVELS) {
    if (e.id === n || e.native.includes(n)) return e.id;
  }
  return 'normal';
}

function capabilitySupported(evidence = 'v2') {
  return { state: 'supported', evidence };
}

function capabilityUnsupported(reason, evidence = 'v2') {
  return { state: 'unsupported', reason: String(reason || 'Not supported by this agent.'), evidence };
}

function capabilityBlocked(reason, evidence = 'v2') {
  return { state: 'blocked', reason: String(reason || 'Blocked by policy or environment.'), evidence };
}

function normalizeTextForDisplay(text) {
  return String(text == null ? '' : text).replace(/\r\n/g, '\n');
}

// Build a clean default capability descriptor for an adapter.
function makeAdapterDescriptor({
  id,
  name,
  maker,
  account = 'default',
  accountLabel = null,
  available = false,
  unavailableReason = null,
  version = null,
  models = [],
  defaultModelId = null,
  capabilities = {},
  quota = null,
  observedAt = new Date().toISOString(),
}) {
  return {
    id,
    connectionId: account && account !== 'default' ? `${id}:${account}` : id,
    agentId: id,
    account,
    name,
    maker: maker || '',
    accountLabel: accountLabel || (account && account !== 'default' ? `${name} (${account})` : name),
    available: !!available,
    unavailableReason: available ? null : (unavailableReason || 'Not available'),
    version: version || null,
    models: Array.isArray(models) ? models : [],
    defaultModelId: defaultModelId || (models[0] ? models[0].id : null),
    capabilities: {
      streaming: capabilitySupported(),
      images: capabilityUnsupported('Image attachments are not supported by this agent.'),
      thinking: capabilityUnsupported('Reasoning stream not exposed.'),
      look: capabilitySupported(),
      ask: capabilityUnsupported('Interactive approval cards are not supported in headless mode by this agent.'),
      full: capabilitySupported(),
      nativeContinue: capabilitySupported(),
      nativeFork: capabilityUnsupported('Branching uses Chattering Master Notebook catch-up.'),
      ...capabilities,
    },
    quota: quota || null,
    observedAt,
  };
}

module.exports = {
  ACCESS_MODES,
  EFFORT_LEVELS,
  ACCESS_IDS,
  EFFORT_IDS,
  NODE_KINDS,
  NODE_STATUSES,
  mapEffortToNative,
  mapNativeToUnifiedEffort,
  capabilitySupported,
  capabilityUnsupported,
  capabilityBlocked,
  normalizeTextForDisplay,
  makeAdapterDescriptor,
};
