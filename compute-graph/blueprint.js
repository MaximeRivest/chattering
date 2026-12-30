'use strict';
// compute-graph/blueprint.js — Adaptive Lean Compute Graph Blueprints.
//
// Maps `compute-graph/README.md`'s 7 disciplines onto 3–4 sharp, high-context
// LLM moments braced by 0-token mechanical nodes (ground-truth harvest, static
// preflight, isolated git worktree merge, real command verification) and a
// strictly tool-less FunctAI delivery brief (`cg_present`).
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const {
  IR_VERSION,
  VISION_PROPOSAL_SCHEMA,
  VISION_PLAN_SCHEMA,
  validateSchema,
} = require('./schema.js');
const {
  VERIFICATION_REPORT_SCHEMA,
  TASK_RESULT_SCHEMA,
  DELIVERY_BRIEF_SCHEMA,
} = require('./artifacts.js');
const {
  effectiveAgentProvides,
  recommendFrontierSeats,
  inferModelFamily,
} = require('./router.js');

const SIZING_PROFILES = Object.freeze({
  light: Object.freeze({
    id: 'light',
    maxTasks: 6,
    maxRepairRounds: 1,
    enableSimplify: false,
    simplifyMinFiles: Infinity,
    simplifyMinDiffLines: Infinity,
    enableIndependentAudit: false,
    enableMultiModelVision: false,
    defaultWebSearch: 'off',
    defaultBudgetUsd: 15,
    proposeEstCostUsd: 0.12,
    planEstCostUsd: 0.15,
    taskEstCostUsd: 0.25,
    repairEstCostUsd: 0.20,
    simplifyEstCostUsd: 0.15,
    auditEstCostUsd: 0.15,
    presentEstCostUsd: 0.03,
  }),
  standard: Object.freeze({
    id: 'standard',
    maxTasks: 16,
    maxRepairRounds: 2,
    enableSimplify: true,
    simplifyMinFiles: 2,
    simplifyMinDiffLines: 120,
    enableIndependentAudit: false,
    enableMultiModelVision: false,
    defaultWebSearch: 'if_warranted',
    defaultBudgetUsd: 50,
    proposeEstCostUsd: 0.18,
    planEstCostUsd: 0.30,
    taskEstCostUsd: 0.40,
    repairEstCostUsd: 0.30,
    simplifyEstCostUsd: 0.25,
    auditEstCostUsd: 0.25,
    presentEstCostUsd: 0.04,
  }),
  deep: Object.freeze({
    id: 'deep',
    maxTasks: 32,
    maxRepairRounds: 2,
    enableSimplify: true,
    simplifyMinFiles: 1,
    simplifyMinDiffLines: 40,
    enableIndependentAudit: true,
    enableMultiModelVision: true,
    defaultWebSearch: 'if_available',
    defaultBudgetUsd: 100,
    proposeEstCostUsd: 0.25,
    planEstCostUsd: 0.50,
    taskEstCostUsd: 0.60,
    repairEstCostUsd: 0.40,
    simplifyEstCostUsd: 0.35,
    auditEstCostUsd: 0.35,
    presentEstCostUsd: 0.05,
  }),
});

const RESERVED_NODE_IDS = new Set([
  'harvest',
  'vision_plan',
  'merge',
  'simplify',
  'audit',
  'present',
]);

const SHELL_BUILTINS = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until',
  'case', 'esac', 'cd', 'pwd', 'echo', 'printf', 'test', '[', '[[', 'true', 'false',
  'export', 'unset', 'set', 'local', 'readonly', 'shift', 'exit', 'return', 'break',
  'continue', 'eval', 'exec', 'source', '.', 'command', 'builtin', 'type', 'time',
  'env', 'nohup', 'nice', 'timeout', 'xargs', 'sh', 'bash',
]);

// Known host CLIs that `cgHarvestGroundTruth` probes on PATH.
// Checking only known probed binaries avoids false negatives for repo-local or
// uncommon OS coreutils (like `grep`, `awk`, `sed`, `diff`, `wc`, `head`, `tail`).
const PROBED_HOST_TOOLS = new Set([
  'node', 'npm', 'npx', 'git', 'rg', 'bwrap', 'python3', 'pytest', 'uv',
  'cargo', 'rustc', 'go', 'tsc', 'lean', 'lake', 'quint', 'make', 'nix',
  'gh', 'docker', 'sqlite3',
]);

function isReservedNodeId(id) {
  const s = String(id || '').trim();
  if (!s) return true;
  if (RESERVED_NODE_IDS.has(s)) return true;
  if (/^(verify|repair|propose)_[a-zA-Z0-9_-]+$/.test(s)) return true;
  return false;
}

/**
 * Heuristic detector for whether a goal genuinely benefits from live frontier /
 * external web search (latest libraries, APIs, specs, prior art, benchmarks).
 */
function promptWarrantsWebSearch(goal = '') {
  const text = String(goal || '');
  if (!text.trim()) return false;
  return /\b(latest|frontier|state[- ]of[- ]the[- ]art|sota|best[- ]practice|prior[- ]art|masterpiece|benchmark|library|framework|protocol|spec|rfc|oauth|api\s+v?\d|sdk|cve|security\s+advisory|research|paper|compare\s+tools|ecosystem|modern\s+approach|web\s+search|look\s+up)\b/i.test(text)
    || /https?:\/\//i.test(text);
}

function normalizeDescriptorList(descriptors) {
  if (Array.isArray(descriptors)) return descriptors.filter(Boolean);
  if (descriptors && typeof descriptors === 'object') {
    return Object.entries(descriptors).map(([id, d]) => ({ id, ...(d || {}) }));
  }
  return [];
}

/**
 * Determine whether any ready configured harness actually provides live
 * `web_search` in the requested access mode (honest degradation for Pi-only
 * or offline setups).
 */
function hasWebSearchSeat(descriptors = [], accessMode = 'look') {
  for (const desc of normalizeDescriptorList(descriptors)) {
    const harness = desc.id;
    if (!harness || harness === 'mechanical' || harness === 'tool_less') continue;
    if (desc.available === false || desc.installed === false) continue;
    if (desc.auth && desc.auth.ready === false) continue;
    const liveAccess = desc.capabilities && desc.capabilities[accessMode];
    if (liveAccess && liveAccess.state !== 'supported') continue;
    const caps = effectiveAgentProvides(harness, desc, accessMode);
    if (caps.has('web_search')) return true;
  }
  return false;
}

function makePinSeat({ harness = null, account = null, model = null } = {}) {
  const pin = {};
  if (harness) pin.harness = harness;
  if (account) pin.account = account;
  if (model) pin.model = model;
  return Object.keys(pin).length ? pin : null;
}

/**
 * Choose adaptive graph sizing (`light`, `standard`, `deep`) so focused modules
 * take a tight 3-moment path while complex systems unlock full parallelism,
 * simplification, and independent verification.
 */
function inferGraphSizing(goal = '', options = {}) {
  const explicit = String(options.sizing || '').trim().toLowerCase();
  if (explicit && SIZING_PROFILES[explicit]) {
    return { sizing: explicit, reason: `Explicitly requested "${explicit}" sizing.` };
  }

  const text = String(goal || '').trim();
  const deepCue = /\b(architecture|architect|system|platform|engine|compiler|protocol|distributed|multi[- ](?:account|agent|tenant|repo)|rewrite|migration|end[- ]to[- ]end|full[- ]stack|production[- ]grade|formal\s+verif|security\s+audit|orchestrat)\b/i.test(text);
  const lightCue = /\b(single\s+file|small\s+(?:module|helper|util|script|function)|one\s+(?:function|helper|file)|focused\s+(?:module|fix|script)|utility\s+function|tiny|minimal\s+module)\b/i.test(text);

  if (lightCue && !deepCue && text.length < 450) {
    return { sizing: 'light', reason: 'Focused single-module/helper scope detected; using tight 3-moment light path.' };
  }
  if (deepCue || text.length >= 900) {
    return { sizing: 'deep', reason: 'High-scope or architectural build detected; enabling full deep blueprint.' };
  }
  return { sizing: 'standard', reason: 'Standard multi-file feature/module build.' };
}

/**
 * Resolve whether the Vision & Plan node should require `web_search`.
 * - Explicit `webSearch: true` ALWAYS requires `web_search` (loud preflight
 *   refusal if no harness provides it — never silently pretends to search).
 * - Explicit `webSearch: false` or `offline: true` disables `web_search`.
 * - Automatic policy enables `web_search` ONLY when warranted AND a ready
 *   harness actually supports it (honest offline/Pi-only degradation).
 */
function resolveWebSearchPolicy({ goal, sizing, descriptors, options = {} }) {
  if (options.offline === true || options.webSearch === false) {
    return { enabled: false, reason: 'Disabled by run options (offline / webSearch=false).' };
  }
  if (options.webSearch === true) {
    return { enabled: true, reason: 'Explicitly requested by user (webSearch=true).' };
  }

  const profile = SIZING_PROFILES[sizing] || SIZING_PROFILES.standard;
  const available = hasWebSearchSeat(descriptors, 'look');

  if (profile.defaultWebSearch === 'off') {
    return { enabled: false, reason: 'Light sizing keeps planning purely local unless webSearch=true.' };
  }
  if (profile.defaultWebSearch === 'if_available') {
    if (available) {
      return { enabled: true, reason: 'Deep sizing with web-search-capable harness available.' };
    }
    return { enabled: false, reason: 'Deep sizing degraded honestly to local-only planning (no ready web_search harness).' };
  }
  // 'if_warranted'
  const warranted = promptWarrantsWebSearch(goal);
  if (!warranted) {
    return { enabled: false, reason: 'Local codebase task does not warrant live web search.' };
  }
  if (available) {
    return { enabled: true, reason: 'Goal benefits from frontier/external grounding and a web_search harness is ready.' };
  }
  return { enabled: false, reason: 'Goal could use web search, but no ready web_search harness is available; degrading honestly to local ground truth.' };
}

/**
 * Extract probed host binary names referenced at command positions in a shell
 * check string (e.g. `NODE_ENV=test node --test foo.js && pytest -q` -> ['node', 'pytest']).
 * Ignores shell builtins, variable assignments, and explicit path executables (`./foo.sh`).
 */
function extractCommandRequiredTools(command = '') {
  const src = String(command || '').trim();
  if (!src) return [];

  // Split on top-level command separators while respecting simple quotes
  const segments = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\' && quote === '"' && i + 1 < src.length) {
        cur += src[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      segments.push(cur);
      cur = '';
      continue;
    }
    if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
      segments.push(cur);
      cur = '';
      i++;
      continue;
    }
    if (ch === '|') {
      segments.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur);

  const tools = new Set();
  for (const seg of segments) {
    const tokens = seg.trim().replace(/^[(!\s]+/, '').split(/\s+/).filter(Boolean);
    let idx = 0;
    // Skip leading env assignments (`FOO=1 BAR=2`) and wrappers (`env`, `timeout 30`, `time`, `!`)
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx++; continue; }
      if (tok === '!' || tok === 'time' || tok === 'nohup' || tok === 'command') { idx++; continue; }
      if (tok === 'env') {
        idx++;
        while (idx < tokens.length && (tokens[idx].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))) {
          if (tokens[idx] === '-u' && idx + 1 < tokens.length) idx += 2;
          else idx++;
        }
        continue;
      }
      if (tok === 'timeout') {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx++;
        if (idx < tokens.length) idx++; // duration arg
        continue;
      }
      break;
    }
    const bin = tokens[idx];
    if (!bin) continue;
    const clean = bin.replace(/^['"]|['"]$/g, '');
    if (!clean || clean.includes('/') || clean.startsWith('$') || SHELL_BUILTINS.has(clean)) continue;
    if (PROBED_HOST_TOOLS.has(clean)) tools.add(clean);
  }
  return [...tools].sort();
}

// ---- Crisp, Discipline-Grounded Role Prompts ---------------------------------

function buildVisionProposalPrompt({ goal, seatLabel, webSearchEnabled }) {
  const lines = [
    `You are an independent Vision & Architecture proposer (${seatLabel || 'frontier model'}) in a parallel multi-model Compute Graph Stage 2.`,
    'Other frontier models are independently proposing competing architectures in parallel — you do NOT see theirs, and they do NOT see yours. Do NOT edit repository files or write implementation code.',
    '',
    '### Your Job (High-Signal, First Principles)',
    '1. **Core Bet:** Distill the single sharpest, highest-leverage architectural intuition that makes this artifact truly remarkable rather than a mediocre default.',
    '2. **Architecture & Primitives:** Identify the load-bearing abstractions, data structures, API ergonomics, and boundaries.',
    webSearchEnabled
      ? '3. **Steal Like an Artist:** You have live web search in this read-only session. Surface the strongest concrete prior art, modern tools, or masterpieces to emulate (or avoid).'
      : '3. **Steal Like an Artist:** Surface the strongest concrete prior art, libraries, or design patterns to emulate (grounded in the verified installed tools and repo manifests above).',
    '4. **Sharpest Risks & Verification:** Name the hardest failure modes and exact Default-FAIL checks/benchmarks that prove the artifact actually works.',
    '5. **Optional Split:** If there is a clean parallel decomposition, sketch the disjoint modules.',
    '',
    '### Required Output',
    'Keep it concise, concrete, and opinionated — no filler. Submit by calling `cg_submit_artifact` with `name: "vision_proposal"` matching `VISION_PROPOSAL_SCHEMA`.',
  ];
  if (goal && String(goal).trim()) {
    lines.push('', `Goal reference: ${String(goal).trim().slice(0, 600)}`);
  }
  return lines.join('\n');
}

function buildVisionPlanPrompt({ goal, sizing, webSearchEnabled, maxTasks, synthesisSeats = [] }) {
  const isSynthesis = Array.isArray(synthesisSeats) && synthesisSeats.length >= 2;
  const lines = [
    isSynthesis
      ? 'You are the Vision & Architecture Synthesizer for a Chattering Compute Graph build.'
      : 'You are the Vision & Architecture Planner for a Chattering Compute Graph build.',
    'Do NOT edit repository files. Your job is to achieve complete clarity before any code is written.',
    '',
  ];
  if (isSynthesis) {
    lines.push(
      '### Multi-Model Cross-Pollination Synthesis (Choose, Do NOT Average)',
      `Independent architectural proposals from ${synthesisSeats.length} frontier models (${synthesisSeats.map(s => s.label).join(', ')}) are attached in \`Upstream Node Artifacts\` above.`,
      '- **Steal the strongest concrete ideas** (API ergonomics, core primitives, prior art, edge-case invariants, and verification checks) from whichever proposal got each part sharpest.',
      '- **NEVER average conflicting architectures into a bloated committee compromise.** Commit cleanly to ONE unified, minimal, coherent design.',
      '- In `assumptions_and_tradeoffs`, explicitly attribute which key ideas you adopted from which model and which competing bets you deliberately rejected (and why).',
      ''
    );
  }
  lines.push(
    '### Disciplines to Apply',
    '1. **Understand the True Goal:** Look past surface wording using the project memory and repository map to identify the ultimate, highest-value outcome.',
    webSearchEnabled
      ? '2. **Frontier Grounding:** You have live web search in this read-only session. Use it selectively ONLY where up-to-date library/API/prior-art facts actually change the design; ground local decisions in the verified installed tools and repo manifests above.'
      : '2. **Ground-Truth Discipline:** Rely strictly on the verified repository files, manifests, and installed host tools listed in Shared Ground Truth (do NOT assume uninstalled tools or packages exist).',
    '3. **First Principles:** Reject bloated boilerplate. Find the cleanest, strongest architecture and explain the single core bet plainly.',
    '4. **Default-FAIL Executable Checks:** Define concrete shell commands in `checks[]` that FAIL today and PASS only when the real artifact works. Every command MUST use only tools actually present in `Installed host tools` or repo-local scripts.',
    `5. **Safe Parallel Task Graph (1–${maxTasks} tasks, sizing="${sizing}"):**`,
    '   - Split work into focused tasks with explicit `writeAllowlist` repo-relative paths.',
    '   - Concurrent tasks (tasks without a `deps` ordering between them) MUST have strictly disjoint `writeAllowlist` paths.',
    '   - Keep shared hotspot files (e.g. `package.json`, `server.js`, `policy.js`, root index files) in ONE sequential integration task that depends on the parallel module tasks.',
    '   - Give every task a crisp, self-contained `prompt` specifying exact signatures, invariants, and edge cases so the worker can one-shot it without wandering.',
    '',
    '### Required Output',
    'Submit your completed plan by calling `cg_submit_artifact` with `name: "vision_plan"` and a payload matching `VISION_PLAN_SCHEMA` (`core_bet`, `load_bearing`, `non_goals`, `assumptions_and_tradeoffs`, `checks`, `tasks`).',
    'Do not finish without submitting a valid `vision_plan` artifact.'
  );
  if (goal && String(goal).trim()) {
    lines.push('', `Goal reference: ${String(goal).trim().slice(0, 600)}`);
  }
  return lines.join('\n');
}

function buildImplementTaskPrompt(task, visionPlan) {
  const lines = [
    `Execute task "${task.title}" (\`${task.id}\`) as a focused, high-precision implementation pass.`,
    '',
    '### Execution Rules',
    '- Rely on the compiled Shared Ground Truth and Target Files above; do not waste turns re-exploring unrelated parts of the repository.',
    '- Stay strictly within your declared `writeAllowlist` (enforced mechanically at snapshot — out-of-bounds edits fail the step).',
    '- Write clean, minimal, idiomatic code matching existing project conventions; preserve unrelated comments and behavior.',
    '- Run fast targeted local verification (syntax checks / unit tests for your scope) before submitting.',
    '- Call `cg_submit_artifact` with `name: "task_result"` (`summary`, `files_changed`, `checks_run`, optional `notes`) when finished.',
  ];
  if (task.prompt && String(task.prompt).trim()) {
    lines.push('', '### Task Specification', String(task.prompt).trim());
  }
  if (visionPlan && Array.isArray(visionPlan.non_goals) && visionPlan.non_goals.length) {
    lines.push('', '### Explicit Non-Goals (Do Not Build)', ...visionPlan.non_goals.map(ng => `- ${ng}`));
  }
  return lines.join('\n');
}

function buildRepairPrompt({ verifyReport, round, maxRepairRounds, visionPlan }) {
  const failing = (verifyReport && Array.isArray(verifyReport.checks) ? verifyReport.checks : [])
    .filter(c => !c.passed);
  const lines = [
    `Targeted Repair Pass (round ${round} of ${maxRepairRounds}).`,
    'One or more real mechanical verification checks FAILED. Fix the root cause cleanly without weakening, skipping, or deleting failing assertions.',
    '',
    '### Failing Checks (Raw Observed Evidence)',
  ];
  for (const c of failing) {
    lines.push(
      `#### Check \`${c.id}\` (exitCode=${c.exitCode ?? '?'}, timedOut=${Boolean(c.timedOut)})`,
      `Command: \`${c.command || ''}\``,
      '```',
      String(c.stderrTail || c.combinedOutput || c.evidence || '(no output captured)').slice(-6000),
      '```',
      ''
    );
  }
  if (visionPlan && visionPlan.core_bet) {
    lines.push('### Pinned Core Bet (Preserve)', visionPlan.core_bet, '');
  }
  lines.push(
    'Re-run the failing check command(s) locally to confirm exit code 0, then call `cg_submit_artifact` with `name: "task_result"`.'
  );
  return lines.join('\n');
}

function buildSimplifyPrompt({ visionPlan, diffStats = null }) {
  const lines = [
    'Focused Simplification & Polish Pass.',
    'All mechanical checks currently PASS. Your goal is to strip accidental complexity, dead code, duplication, and noisy abstractions while keeping behavior and contracts 100% intact.',
    '',
    '### Rules',
    '- Simplification must NEVER hide flaws, weaken tests, delete edge-case handling, or drop required comments/docstrings.',
    '- Keep changes tight and surgical; if the implementation is already clean and minimal, make zero unnecessary churn.',
    '- All mechanical checks will re-run automatically after this pass.',
    '- Submit `cg_submit_artifact` with `name: "task_result"`.',
  ];
  if (diffStats && Array.isArray(diffStats.files) && diffStats.files.length) {
    lines.push('', '### Files Changed So Far', ...diffStats.files.slice(0, 40).map(f => `- \`${f}\``));
  }
  if (visionPlan && visionPlan.core_bet) {
    lines.push('', '### Pinned Core Bet', visionPlan.core_bet);
  }
  return lines.join('\n');
}

function buildIndependentAuditPrompt({ visionPlan, verifyReport }) {
  const lines = [
    'Fresh-Context Read-Only Independent Audit (Default-FAIL).',
    'You have NOT seen the builder\'s conversation transcript. Judge strictly from the pinned contract, actual git diff, and observed verification outputs.',
    '',
    '### Audit Focus',
    '- Did the implementation satisfy `core_bet` and every `load_bearing` requirement without violating `non_goals`?',
    '- Are there subtle concurrency, security, permission, error-handling, or boundary defects that the automated checks missed?',
    '- Report ONLY concrete, file-backed findings. Do not nitpick style or invent speculative problems.',
    '',
    'Submit `cg_submit_artifact` with `name: "verification_report"` (`passed`, `summary`, `checks`, `defects`).',
  ];
  if (visionPlan && Array.isArray(visionPlan.load_bearing)) {
    lines.push('', '### Load-Bearing Requirements', ...visionPlan.load_bearing.map((x, i) => `${i + 1}. ${x}`));
  }
  if (verifyReport && verifyReport.summary) {
    lines.push('', '### Mechanical Verification Summary', verifyReport.summary);
  }
  return lines.join('\n');
}

function selectVisionProposalSeats({ descriptors = [], roster = [], planLimits = {}, maxProposers = 4 } = {}) {
  const descList = normalizeDescriptorList(descriptors);
  if (!descList.length) return [];

  const findDesc = (harness, account = 'default') => descList.find(
    d => (d.id || d.agentId) === harness && (d.account || 'default') === account && d.available !== false
  );
  const supportsLook = desc => {
    const live = desc && desc.capabilities && desc.capabilities.look;
    return !live || live.state === 'supported';
  };
  const supportsWebSearch = desc => effectiveAgentProvides(desc.id || desc.agentId, desc, 'look').has('web_search');

  const picked = [];
  const seen = new Set();

  // 1. Honor explicit user roster when 2+ models were explicitly selected
  if (Array.isArray(roster) && roster.length >= 2) {
    for (const r of roster) {
      if (!r || typeof r !== 'object') continue;
      const harness = String(r.harness || r.agentId || '').trim();
      const account = String(r.account || r.accountId || 'default').trim() || 'default';
      if (!harness) continue;
      const desc = findDesc(harness, account);
      if (!desc || !supportsLook(desc)) continue;
      const model = String(r.model || r.modelId || desc.defaultModelId || '').trim();
      if (!model) continue;
      const key = `${harness}:${account}:${model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const shortModel = model.includes('/') ? model.split('/').pop() : model;
      picked.push({
        harness,
        account,
        model,
        effort: r.effort || null,
        family: inferModelFamily(harness, model),
        hasWebSearch: supportsWebSearch(desc),
        label: `${desc.accountLabel || harness} · ${shortModel}`,
      });
      if (picked.length >= maxProposers) break;
    }
    if (picked.length >= 2) return picked;
  }

  // 2. Otherwise use the single-source-of-truth Frontier Router recommendations
  const rec = recommendFrontierSeats({ descriptors: descList, planLimits });
  for (const s of (rec.recommended || [])) {
    const desc = findDesc(s.agentId, s.accountId);
    if (!desc || !supportsLook(desc)) continue;
    const key = `${s.agentId}:${s.accountId}:${s.bestModelId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push({
      harness: s.agentId,
      account: s.accountId,
      model: s.bestModelId,
      effort: null,
      family: s.family,
      hasWebSearch: supportsWebSearch(desc),
      label: `${s.accountLabel} · ${s.bestModelLabel}`,
    });
    if (picked.length >= maxProposers) break;
  }
  return picked.length >= 2 ? picked : [];
}

// ---- 1. Initial Starter Blueprint --------------------------------------------

function createInitialBuildGraph({
  goal,
  cwd = '',
  sizing = 'auto',
  descriptors = {},
  options = {},
} = {}) {
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) {
    throw Object.assign(new Error('Compute Graph requires a non-empty goal.'), { code: 'EMPTY_GOAL', status: 400 });
  }

  const sizingDecision = inferGraphSizing(cleanGoal, { ...options, sizing: sizing === 'auto' ? options.sizing : sizing });
  const profile = SIZING_PROFILES[sizingDecision.sizing];
  const webSearch = resolveWebSearchPolicy({
    goal: cleanGoal,
    sizing: profile.id,
    descriptors,
    options,
  });

  const planNeeds = ['repo_read', 'records_read'];
  if (webSearch.enabled) planNeeds.push('web_search');

  const budgetMaxUsd = Number.isFinite(Number(options.maxBudgetUsd))
    ? Math.max(0, Number(options.maxBudgetUsd))
    : profile.defaultBudgetUsd;

  // Multi-model Vision Cross-Pollination: opt-in or automatic in `deep` mode
  // whenever 2+ distinct frontier seats exist; degrades cleanly to 1 planner otherwise.
  const wantMultiVision = options.multiModelVision === true
    ? true
    : (options.multiModelVision === false ? false : Boolean(profile.enableMultiModelVision));
  const proposalSeats = wantMultiVision
    ? selectVisionProposalSeats({
        descriptors,
        roster: options.roster,
        planLimits: options.planLimits,
      })
    : [];
  const multiModelVisionActive = proposalSeats.length >= 2;

  const nodes = [
    {
      id: 'harvest',
      title: 'Harvest Ground Truth',
      kind: 'mechanical',
      role: 'harvest',
      op: 'cgHarvestGroundTruth',
      deps: [],
      needs: ['repo_read', 'records_read'],
      accessMode: 'look',
      useWorktree: false,
      noCache: Boolean(options.freshHarvest),
      estimatedCostUsd: 0,
      maxRetries: 0,
      meta: { cwd },
    },
  ];
  const edges = [];
  const proposeIds = [];

  if (multiModelVisionActive) {
    const usedIds = new Set();
    for (let i = 0; i < proposalSeats.length; i++) {
      const ps = proposalSeats[i];
      const baseSlug = `${ps.harness}${ps.account !== 'default' ? `_${ps.account}` : ''}`.replace(/[^a-zA-Z0-9_-]/g, '_');
      let pid = `propose_${baseSlug}`;
      if (usedIds.has(pid)) pid = `${pid}_${i + 1}`;
      usedIds.add(pid);
      proposeIds.push(pid);

      const pNeeds = ['repo_read', 'records_read'];
      if (webSearch.enabled && ps.hasWebSearch) pNeeds.push('web_search');

      nodes.push({
        id: pid,
        title: `Propose · ${ps.label}`,
        kind: 'agent',
        role: 'propose',
        deps: ['harvest'],
        needs: pNeeds,
        accessMode: 'look',
        autoApproveReadTools: true,
        allowFileSpill: true,
        useWorktree: false,
        optional: true,
        outputArtifactName: 'vision_proposal',
        outputSchema: VISION_PROPOSAL_SCHEMA,
        prompt: buildVisionProposalPrompt({
          goal: cleanGoal,
          seatLabel: ps.label,
          webSearchEnabled: webSearch.enabled && ps.hasWebSearch,
        }),
        estimatedCostUsd: profile.proposeEstCostUsd,
        maxRetries: 1,
        pinSeat: {
          harness: ps.harness,
          account: ps.account,
          model: ps.model,
          ...(ps.effort ? { effort: ps.effort } : {}),
        },
        meta: {
          proposerLabel: ps.label,
          proposerHarness: ps.harness,
          proposerModel: ps.model,
          proposerFamily: ps.family,
        },
      });
      edges.push({ from: 'harvest', to: pid });
      edges.push({ from: pid, to: 'vision_plan' });
    }
  }

  edges.push({ from: 'harvest', to: 'vision_plan' });

  nodes.push({
    id: 'vision_plan',
    title: multiModelVisionActive ? 'Synthesize Vision & Execution Plan' : 'Vision & Execution Plan',
    kind: 'agent',
    role: 'plan',
    deps: ['harvest', ...proposeIds],
    ...(multiModelVisionActive ? { quorumDeps: { ids: proposeIds, min: 1 } } : {}),
    needs: planNeeds,
    accessMode: 'look',
    autoApproveReadTools: true,
    allowFileSpill: true,
    useWorktree: false,
    isGate: true,
    outputArtifactName: 'vision_plan',
    outputSchema: VISION_PLAN_SCHEMA,
    prompt: buildVisionPlanPrompt({
      goal: cleanGoal,
      sizing: profile.id,
      webSearchEnabled: webSearch.enabled,
      maxTasks: profile.maxTasks,
      synthesisSeats: multiModelVisionActive ? proposalSeats : [],
    }),
    estimatedCostUsd: profile.planEstCostUsd,
    maxRetries: 1,
    ...(makePinSeat({ harness: options.planHarness, account: options.planAccountId, model: options.planModel })
      ? { pinSeat: makePinSeat({ harness: options.planHarness, account: options.planAccountId, model: options.planModel }) }
      : {}),
    meta: {
      sizing: profile.id,
      webSearchEnabled: webSearch.enabled,
      multiModelVision: multiModelVisionActive,
      ...(multiModelVisionActive ? { proposalNodeIds: proposeIds } : {}),
    },
  });

  return {
    irVersion: IR_VERSION,
    blueprint: 'artifact_build',
    goal: cleanGoal,
    cwd,
    sizing: profile.id,
    sizingReason: sizingDecision.reason,
    profile,
    webSearch,
    multiModelVision: {
      requested: options.multiModelVision ?? 'auto',
      active: multiModelVisionActive,
      proposers: proposalSeats.map(s => ({ harness: s.harness, account: s.account, model: s.model, label: s.label })),
    },
    budget: { maxUsd: budgetMaxUsd },
    nodes,
    edges,
  };
}

// ---- 2. Monadic Expansion: Vision Plan → Parallel Worktree DAG ---------------

function visionPlanToSubgraphPatch(visionPlan, {
  planNodeId = 'vision_plan',
  harvest = null,
  sizing = 'standard',
  options = {},
} = {}) {
  const valid = validateSchema(VISION_PLAN_SCHEMA, visionPlan, '$');
  if (!valid.ok) {
    return {
      ok: false,
      code: 'VISION_PLAN_INVALID',
      message: `Vision plan failed schema validation: ${valid.errors[0].message}`,
      errors: valid.errors,
    };
  }

  const profile = SIZING_PROFILES[sizing] || SIZING_PROFILES.standard;
  const tasks = visionPlan.tasks || [];
  if (tasks.length > profile.maxTasks) {
    return {
      ok: false,
      code: 'TOO_MANY_TASKS',
      message: `Vision plan proposed ${tasks.length} tasks, exceeding "${profile.id}" sizing cap of ${profile.maxTasks}.`,
      errors: [{ path: '$.tasks', code: 'TOO_MANY_TASKS', message: `Too many tasks (${tasks.length} > ${profile.maxTasks}).` }],
    };
  }

  const isGit = harvest ? Boolean(harvest.isGit && harvest.headCommit) : true;
  const taskIdSet = new Set();
  for (const t of tasks) {
    const id = String(t.id || '').trim();
    if (isReservedNodeId(id)) {
      return {
        ok: false,
        code: 'RESERVED_TASK_ID',
        message: `Task id "${id}" collides with a reserved orchestrator node id.`,
        errors: [{ path: '$.tasks', code: 'RESERVED_TASK_ID', message: `Reserved task id "${id}".` }],
      };
    }
    if (taskIdSet.has(id)) {
      return {
        ok: false,
        code: 'DUPLICATE_TASK_ID',
        message: `Duplicate task id "${id}" in vision plan.`,
        errors: [{ path: '$.tasks', code: 'DUPLICATE_TASK_ID', message: `Duplicate task id "${id}".` }],
      };
    }
    taskIdSet.add(id);
  }

  const patchNodes = [];
  const writerIds = [];
  const allTaskIds = [];
  let prevNonGitWriterId = null;

  for (const rawTask of tasks) {
    const id = String(rawTask.id).trim();
    allTaskIds.push(id);
    const kind = rawTask.kind || 'agent';
    const role = rawTask.role || 'implement';
    const writeAllowlist = Array.isArray(rawTask.writeAllowlist) ? [...rawTask.writeAllowlist] : [];
    const baseNeeds = Array.isArray(rawTask.needs) ? [...rawTask.needs] : [];
    const isWriter = writeAllowlist.length > 0 || baseNeeds.includes('repo_write') || role === 'implement';

    const needsSet = new Set(baseNeeds);
    if (kind === 'agent') {
      needsSet.add('repo_read');
      if (isWriter) {
        needsSet.add('repo_write');
        needsSet.add('shell_exec');
      }
    }

    const rawDeps = Array.isArray(rawTask.deps)
      ? rawTask.deps.map(d => String(d || '').trim()).filter(Boolean)
      : [];
    const deps = rawDeps.length ? [...new Set(rawDeps)] : [planNodeId];

    // Honest non-git safety: serialize writer tasks when worktree isolation is unavailable
    if (isWriter && !isGit && prevNonGitWriterId && !deps.includes(prevNonGitWriterId)) {
      deps.push(prevNonGitWriterId);
    }

    const useWorktree = kind === 'agent' && isWriter && isGit;
    if (isWriter) {
      writerIds.push(id);
      if (!isGit) prevNonGitWriterId = id;
    }

    const estCost = Number.isFinite(Number(rawTask.estimatedCostUsd))
      ? Math.max(0, Number(rawTask.estimatedCostUsd))
      : (kind === 'mechanical' ? 0 : kind === 'tool_less' ? profile.presentEstCostUsd : profile.taskEstCostUsd);

    patchNodes.push({
      id,
      title: String(rawTask.title || id).trim(),
      kind,
      role,
      deps,
      needs: [...needsSet],
      writeAllowlist,
      requiredTools: Array.isArray(rawTask.requiredTools) ? [...rawTask.requiredTools] : [],
      accessMode: isWriter ? 'full' : 'look',
      autoApproveReadTools: !isWriter,
      allowFileSpill: true,
      useWorktree,
      outputArtifactName: kind === 'agent' ? 'task_result' : null,
      outputSchema: kind === 'agent' && isWriter ? TASK_RESULT_SCHEMA : null,
      prompt: kind === 'agent' ? buildImplementTaskPrompt(rawTask, visionPlan) : (rawTask.prompt || ''),
      estimatedCostUsd: estCost,
      maxRetries: 1,
      ...(isWriter && makePinSeat({ harness: options.implementHarness, account: options.implementAccountId, model: options.implementModel })
        ? { pinSeat: makePinSeat({ harness: options.implementHarness, account: options.implementAccountId, model: options.implementModel }) }
        : {}),
      meta: {
        fromPlan: true,
        isWriter,
      },
    });
  }

  // Find leaf task IDs (tasks with no other task depending on them)
  const dependedOn = new Set();
  for (const n of patchNodes) {
    for (const d of n.deps) {
      if (taskIdSet.has(d)) dependedOn.add(d);
    }
  }
  const leafTaskIds = allTaskIds.filter(id => !dependedOn.has(id));

  // Deterministic git merge node when git isolation is active and ≥1 writer ran
  const hasMerge = isGit && writerIds.length > 0;
  if (hasMerge) {
    patchNodes.push({
      id: 'merge',
      title: 'Merge Isolated Branches',
      kind: 'mechanical',
      role: 'merge',
      op: 'cgWorktreeMerge',
      deps: [...new Set([...writerIds, ...leafTaskIds])],
      needs: ['repo_read', 'repo_write'],
      accessMode: 'full',
      useWorktree: false,
      estimatedCostUsd: 0,
      maxRetries: 0,
      meta: {
        writerIds,
      },
    });
  }

  // Extract probed host binaries required by checks[] so Static Preflight
  // rejects hallucinated check tools (e.g. `pytest` on a Node-only host) at 0 tokens!
  const checkTools = new Set();
  for (const ch of visionPlan.checks || []) {
    for (const tool of extractCommandRequiredTools(ch.command)) {
      checkTools.add(tool);
    }
  }

  const verifyDeps = hasMerge ? ['merge'] : (leafTaskIds.length ? leafTaskIds : [planNodeId]);
  patchNodes.push({
    id: 'verify_1',
    title: 'Run Mechanical Verification',
    kind: 'mechanical',
    role: 'verify',
    op: 'cgRunVerifier',
    deps: verifyDeps,
    needs: ['repo_read', 'shell_exec'],
    requiredTools: [...checkTools].sort(),
    accessMode: 'full',
    useWorktree: false,
    estimatedCostUsd: 0,
    maxRetries: 0,
    meta: {
      stage: 'pre_simplify',
      round: 1,
      maxRepairRounds: profile.maxRepairRounds,
      checks: visionPlan.checks,
      writerIds,
    },
  });

  return {
    ok: true,
    subgraphPatch: {
      nodes: patchNodes,
      edges: [],
    },
    summary: {
      taskCount: allTaskIds.length,
      writerCount: writerIds.length,
      hasMerge,
      checkCount: (visionPlan.checks || []).length,
      requiredCheckTools: [...checkTools].sort(),
    },
  };
}

// ---- 3. Monadic Post-Verification Transition (Repair / Simplify / Audit / Present)

function shouldRunSimplify(diffStats, profile) {
  if (!profile || !profile.enableSimplify) return false;
  if (!diffStats || typeof diffStats !== 'object') return true;
  const filesChanged = Number(diffStats.filesChanged ?? (Array.isArray(diffStats.files) ? diffStats.files.length : 0));
  const linesChanged = Number(diffStats.linesChanged ?? ((Number(diffStats.insertions) || 0) + (Number(diffStats.deletions) || 0)));
  if (filesChanged === 0 && linesChanged === 0) return false;
  return filesChanged >= profile.simplifyMinFiles || linesChanged >= profile.simplifyMinDiffLines;
}

function buildPresentNode({ deps, profile, options = {} }) {
  return {
    id: 'present',
    title: 'Compose Delivery Brief',
    kind: 'tool_less',
    role: 'present',
    programName: 'cg_present',
    deps,
    needs: [],
    accessMode: 'look',
    useWorktree: false,
    outputSchema: DELIVERY_BRIEF_SCHEMA,
    estimatedCostUsd: profile.presentEstCostUsd,
    maxRetries: 1,
    ...(makePinSeat({ harness: options.presentHarness, account: options.presentAccountId, model: options.presentModel })
      ? { pinSeat: makePinSeat({ harness: options.presentHarness, account: options.presentAccountId, model: options.presentModel }) }
      : {}),
    meta: {
      programName: 'cg_present',
    },
  };
}

/**
 * Given the factual result of a mechanical `verify_*` node, decide the next
 * monadic subgraph expansion deterministically (zero LLM coordinator overhead):
 *   - FAIL & rounds left -> `repair_N` (exact stderr) -> `verify_(N+1)`
 *   - FAIL & rounds exhausted -> loud Default-FAIL refusal
 *   - PASS & pre_simplify & simplify warranted -> `simplify` -> `verify_post_simplify`
 *   - PASS & deep independent audit enabled -> 1 fresh-context cross-family `audit` -> `present`
 *   - PASS -> strictly tool-less FunctAI `present` (`cg_present`)
 */
function verifyResultToSubgraphPatch(verifyReport, {
  verifyNodeId = 'verify_1',
  visionPlan,
  harvest = null,
  sizing = 'standard',
  round = 1,
  stage = 'pre_simplify',
  diffStats = null,
  builderNodeIds = [],
  options = {},
} = {}) {
  const profile = SIZING_PROFILES[sizing] || SIZING_PROFILES.standard;
  const maxRepairRounds = Number.isInteger(options.maxRepairRounds) && options.maxRepairRounds >= 0
    ? options.maxRepairRounds
    : profile.maxRepairRounds;
  const isGit = harvest ? Boolean(harvest.isGit && harvest.headCommit) : true;
  const checks = (visionPlan && Array.isArray(visionPlan.checks)) ? visionPlan.checks : [];

  const checkTools = new Set();
  for (const ch of checks) {
    for (const tool of extractCommandRequiredTools(ch.command)) checkTools.add(tool);
  }

  if (!verifyReport || !verifyReport.passed) {
    if (round > maxRepairRounds) {
      const failedIds = ((verifyReport && verifyReport.checks) || [])
        .filter(c => !c.passed)
        .map(c => c.id)
        .join(', ');
      return {
        ok: false,
        action: 'fail',
        code: 'VERIFICATION_FAILED',
        message: `Mechanical verification failed after ${maxRepairRounds} repair round(s). Failing check(s): ${failedIds || 'unknown'}.`,
      };
    }

    const suffix = stage === 'post_simplify' ? `post_simplify_${round}` : String(round);
    const repairId = `repair_${suffix}`;
    const nextVerifyId = `verify_${stage === 'post_simplify' ? `post_simplify_${round + 1}` : String(round + 1)}`;

    return {
      ok: true,
      action: 'repair',
      subgraphPatch: {
        nodes: [
          {
            id: repairId,
            title: `Targeted Repair #${round}`,
            kind: 'agent',
            role: 'implement',
            deps: [verifyNodeId],
            needs: ['repo_read', 'repo_write', 'shell_exec'],
            writeAllowlist: ['**'],
            accessMode: 'full',
            allowFileSpill: true,
            useWorktree: isGit,
            outputArtifactName: 'task_result',
            outputSchema: TASK_RESULT_SCHEMA,
            prompt: buildRepairPrompt({ verifyReport, round, maxRepairRounds, visionPlan }),
            estimatedCostUsd: profile.repairEstCostUsd,
            maxRetries: 1,
            ...(makePinSeat({ harness: options.implementHarness, account: options.implementAccountId, model: options.implementModel })
              ? { pinSeat: makePinSeat({ harness: options.implementHarness, account: options.implementAccountId, model: options.implementModel }) }
              : {}),
            meta: { stage, repairRound: round, branchesFromMerge: true },
          },
          {
            id: nextVerifyId,
            title: `Re-Verify After Repair #${round}`,
            kind: 'mechanical',
            role: 'verify',
            op: 'cgRunVerifier',
            deps: [repairId],
            needs: ['repo_read', 'shell_exec'],
            requiredTools: [...checkTools].sort(),
            accessMode: 'full',
            useWorktree: false,
            estimatedCostUsd: 0,
            maxRetries: 0,
            meta: {
              stage,
              round: round + 1,
              maxRepairRounds,
              checks,
              writerIds: [...builderNodeIds, repairId],
            },
          },
        ],
        edges: [],
      },
    };
  }

  // Verification PASSED! Decide whether to run optional Simplify pass.
  if (stage === 'pre_simplify' && !options.skipSimplify && shouldRunSimplify(diffStats, profile)) {
    return {
      ok: true,
      action: 'simplify',
      subgraphPatch: {
        nodes: [
          {
            id: 'simplify',
            title: 'Simplify & Polish',
            kind: 'agent',
            role: 'simplify',
            deps: [verifyNodeId],
            needs: ['repo_read', 'repo_write', 'shell_exec'],
            writeAllowlist: ['**'],
            accessMode: 'full',
            allowFileSpill: true,
            useWorktree: isGit,
            outputArtifactName: 'task_result',
            outputSchema: TASK_RESULT_SCHEMA,
            prompt: buildSimplifyPrompt({ visionPlan, diffStats }),
            estimatedCostUsd: profile.simplifyEstCostUsd,
            maxRetries: 1,
            ...(makePinSeat({ harness: options.simplifyHarness, account: options.simplifyAccountId, model: options.simplifyModel })
              ? { pinSeat: makePinSeat({ harness: options.simplifyHarness, account: options.simplifyAccountId, model: options.simplifyModel }) }
              : {}),
            meta: { stage: 'post_simplify', branchesFromMerge: true },
          },
          {
            id: 'verify_post_simplify_1',
            title: 'Re-Verify After Simplification',
            kind: 'mechanical',
            role: 'verify',
            op: 'cgRunVerifier',
            deps: ['simplify'],
            needs: ['repo_read', 'shell_exec'],
            requiredTools: [...checkTools].sort(),
            accessMode: 'full',
            useWorktree: false,
            estimatedCostUsd: 0,
            maxRetries: 0,
            meta: {
              stage: 'post_simplify',
              round: 1,
              maxRepairRounds: Math.min(1, maxRepairRounds),
              checks,
              writerIds: [...builderNodeIds, 'simplify'],
            },
          },
        ],
        edges: [],
      },
    };
  }

  // Optional single fresh-context cross-family read-only Audit (deep mode only)
  if (profile.enableIndependentAudit && !options.skipAudit && stage !== 'post_audit') {
    const auditNode = {
      id: 'audit',
      title: 'Fresh-Context Independent Audit',
      kind: 'agent',
      role: 'audit',
      deps: [verifyNodeId],
      needs: ['repo_read'],
      accessMode: 'look',
      autoApproveReadTools: true,
      allowFileSpill: true,
      useWorktree: false,
      differentFamilyFrom: [...new Set(builderNodeIds)],
      allowFamilyFallback: true,
      outputArtifactName: 'verification_report',
      outputSchema: VERIFICATION_REPORT_SCHEMA,
      prompt: buildIndependentAuditPrompt({ visionPlan, verifyReport }),
      estimatedCostUsd: profile.auditEstCostUsd,
      maxRetries: 1,
      meta: { freshContext: true, stage: 'post_audit' },
    };
    const presentNode = buildPresentNode({
      deps: ['audit'],
      profile,
      options,
    });
    return {
      ok: true,
      action: 'audit_then_present',
      subgraphPatch: {
        nodes: [auditNode, presentNode],
        edges: [],
      },
    };
  }

  // Final Delivery Brief (strictly tool-less FunctAI `cg_present`)
  return {
    ok: true,
    action: 'present',
    subgraphPatch: {
      nodes: [buildPresentNode({ deps: [verifyNodeId], profile, options })],
      edges: [],
    },
  };
}

// ---- 4. Factual Input Packager for Tool-Less `cg_present` --------------------

function formatDeliveryBriefInputs({
  goal = '',
  visionPlan = null,
  mergeResult = null,
  taskResults = {},
  verifyReport = null,
  auditReport = null,
  runStats = {},
} = {}) {
  const visionLines = [];
  if (visionPlan) {
    visionLines.push(`Core bet: ${visionPlan.core_bet || ''}`);
    if (Array.isArray(visionPlan.load_bearing) && visionPlan.load_bearing.length) {
      visionLines.push('Load-bearing elements:');
      for (const item of visionPlan.load_bearing) visionLines.push(`- ${item}`);
    }
    if (Array.isArray(visionPlan.non_goals) && visionPlan.non_goals.length) {
      visionLines.push('Non-goals:');
      for (const item of visionPlan.non_goals) visionLines.push(`- ${item}`);
    }
    if (Array.isArray(visionPlan.assumptions_and_tradeoffs) && visionPlan.assumptions_and_tradeoffs.length) {
      visionLines.push('Planned trade-offs:');
      for (const item of visionPlan.assumptions_and_tradeoffs) visionLines.push(`- ${item}`);
    }
  }

  const changeLines = [];
  if (mergeResult && mergeResult.diffStat) {
    changeLines.push('Git diff stat:\n' + String(mergeResult.diffStat).trim());
  }
  if (mergeResult && Array.isArray(mergeResult.changedFiles) && mergeResult.changedFiles.length) {
    changeLines.push('Changed files: ' + mergeResult.changedFiles.join(', '));
  }
  for (const [id, res] of Object.entries(taskResults || {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!res) continue;
    const summary = typeof res === 'string' ? res : (res.summary || '');
    if (summary) changeLines.push(`- Task ${id}: ${summary}`);
  }

  const verifyLines = [];
  if (verifyReport && Array.isArray(verifyReport.checks)) {
    for (const c of verifyReport.checks) {
      verifyLines.push(`- [${c.passed ? 'PASS' : 'FAIL'}] ${c.id}: \`${c.command || ''}\` (exit=${c.exitCode ?? (c.passed ? 0 : 1)}, ${c.durationMs ?? 0}ms)`);
    }
  }
  if (auditReport && typeof auditReport === 'object') {
    verifyLines.push(`- [AUDIT ${auditReport.passed ? 'PASS' : 'FAIL'}] ${auditReport.summary || ''}`);
    for (const d of (auditReport.defects || [])) {
      verifyLines.push(`  - (${d.severity}) ${d.file ? d.file + ': ' : ''}${d.description}`);
    }
  }

  const statLines = [];
  if (runStats.sizing) statLines.push(`Sizing: ${runStats.sizing}`);
  if (Number.isFinite(Number(runStats.durationMs))) statLines.push(`Elapsed: ${(Number(runStats.durationMs) / 1000).toFixed(1)}s`);
  if (Number.isFinite(Number(runStats.spentUsd))) statLines.push(`Spent: $${Number(runStats.spentUsd).toFixed(4)}`);
  if (Array.isArray(runStats.seatsUsed) && runStats.seatsUsed.length) {
    statLines.push(`Seats used: ${runStats.seatsUsed.join(', ')}`);
  }
  if (Number.isFinite(Number(runStats.repairRounds))) statLines.push(`Repair rounds: ${runStats.repairRounds}`);
  if (runStats.simplified != null) statLines.push(`Simplified: ${runStats.simplified ? 'yes' : 'no'}`);

  return {
    goal: String(goal || ''),
    vision_summary: visionLines.join('\n') || '(none)',
    changes: changeLines.join('\n') || '(no file changes recorded)',
    verification_results: verifyLines.join('\n') || '(no verification checks recorded)',
    run_stats: statLines.join(' | ') || '(not recorded)',
  };
}

module.exports = {
  SIZING_PROFILES,
  RESERVED_NODE_IDS,
  PROBED_HOST_TOOLS,
  isReservedNodeId,
  promptWarrantsWebSearch,
  hasWebSearchSeat,
  inferGraphSizing,
  resolveWebSearchPolicy,
  extractCommandRequiredTools,
  selectVisionProposalSeats,
  buildVisionProposalPrompt,
  buildVisionPlanPrompt,
  buildImplementTaskPrompt,
  buildRepairPrompt,
  buildSimplifyPrompt,
  buildIndependentAuditPrompt,
  createInitialBuildGraph,
  visionPlanToSubgraphPatch,
  shouldRunSimplify,
  verifyResultToSubgraphPatch,
  formatDeliveryBriefInputs,
};
