'use strict';
// compute-graph/compiler.js — Pure Top-Down Context Pack Compiler.
//
// Builds byte-canonical shared prefixes (zero timestamps / run UUIDs so
// parallel siblings maximize automatic provider KV-cache prefix hits) paired
// with precision node slices and mechanical enforcement of per-harness byte
// ceilings (e.g. Antigravity's 186 KB UTF-8 USER_INPUT cap).
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const { clipCleanMarkdown, utf8ByteLength } = require('../v2/protocol/project-memory.js');
const { canonicalJson, sha256 } = require('./cas.js');

const DEFAULT_PREFIX_BUDGET_BYTES = 110_000;
const DEFAULT_SLICE_BUDGET_BYTES = 180_000;

// Antigravity scans USER_INPUT for leading `/command` lines unless neutralized.
function neutralizeLeadingSlashCommands(text) {
  return String(text || '').replace(/(^|\n)(\/[a-zA-Z0-9_-]+)/g, '$1\u200B$2');
}

function formatManifestSummary(manifests = {}) {
  const lines = [];
  if (manifests.packageJson) {
    const p = manifests.packageJson;
    lines.push(`- package.json: name=${p.name || '?'} version=${p.version || '?'} engines.node=${(p.engines && p.engines.node) || '?'}`);
    const deps = Object.keys(p.dependencies || {}).sort();
    const devDeps = Object.keys(p.devDependencies || {}).sort();
    lines.push(`  - dependencies (${deps.length}): ${deps.length ? deps.join(', ') : '(none — zero-dep)'}`);
    if (devDeps.length) lines.push(`  - devDependencies (${devDeps.length}): ${devDeps.join(', ')}`);
    const scripts = Object.entries(p.scripts || {}).sort(([a], [b]) => a.localeCompare(b));
    if (scripts.length) {
      lines.push('  - scripts: ' + scripts.map(([k, v]) => `${k}=\`${v}\``).join(' | '));
    }
  }
  if (manifests.runtimePackageJson) {
    const r = manifests.runtimePackageJson;
    const deps = Object.keys(r.dependencies || {}).sort();
    lines.push(`- runtime/package.json dependencies (${deps.length}): ${deps.join(', ') || '(none)'}`);
  }
  if (Array.isArray(manifests.vendored) && manifests.vendored.length) {
    lines.push(`- vendor/: ${[...manifests.vendored].sort().join(', ')}`);
  }
  for (const [k, info] of Object.entries(manifests).sort(([a], [b]) => a.localeCompare(b))) {
    if (k === 'packageJson' || k === 'runtimePackageJson' || k === 'vendored' || !info) continue;
    lines.push(`- ${k}: ${typeof info === 'string' ? info : canonicalJson(info)}`);
  }
  return lines.join('\n');
}

function formatRepoMapSection(files = [], budgetBytes = 32_000) {
  if (!Array.isArray(files) || !files.length || budgetBytes <= 0) {
    return { text: '', includedFiles: [], omittedCount: 0 };
  }
  // Sort deterministically: highest rank first, then POSIX path ascending
  const ordered = [...files].sort((a, b) => {
    const dr = (Number(b.rank) || 0) - (Number(a.rank) || 0);
    if (dr !== 0) return dr;
    return String(a.path || '').localeCompare(String(b.path || ''));
  });

  const lines = ['## Repository Map & Symbol Outlines'];
  let used = utf8ByteLength(lines[0] + '\n');
  const includedFiles = [];
  let omittedCount = 0;

  for (const f of ordered) {
    const syms = Array.isArray(f.symbols) && f.symbols.length
      ? ' :: ' + f.symbols.slice(0, 12).join(', ')
      : '';
    const exps = Array.isArray(f.exports) && f.exports.length
      ? ` [exports: ${f.exports.slice(0, 10).join(', ')}]`
      : '';
    const line = `- \`${f.path}\` (${f.bytes || 0}B)${exps}${syms}`;
    const lineBytes = utf8ByteLength(line + '\n');
    if (used + lineBytes > budgetBytes) {
      omittedCount++;
      continue;
    }
    lines.push(line);
    used += lineBytes;
    includedFiles.push(f.path);
  }

  if (omittedCount > 0) {
    lines.push(`_(${omittedCount} lower-rank files omitted from outline to stay within budget)_`);
  }
  return { text: lines.join('\n'), includedFiles, omittedCount };
}

/**
 * Build a byte-canonical shared prefix identical across all parallel sibling
 * nodes of the same run/stage. Contains ZERO volatile values (no timestamps,
 * no run UUIDs) so automatic provider prefix caching stays hot across fan-out.
 */
function buildSharedPrefix({
  goal = '',
  projectMemory = '',
  harvest = null,
  visionPlan = null,
  maxPrefixBytes = DEFAULT_PREFIX_BUDGET_BYTES,
} = {}) {
  const sections = [];
  const budget = Math.max(8000, Math.floor(Number(maxPrefixBytes) || DEFAULT_PREFIX_BUDGET_BYTES));

  sections.push('# Compute Graph Shared Ground Truth');
  if (goal && String(goal).trim()) {
    sections.push('## Objective\n' + String(goal).trim());
  }

  // Verified host/project ground truth (eliminates hallucinated tools/deps)
  if (harvest && typeof harvest === 'object') {
    const envLines = ['## Verified Repository & Environment Ground Truth'];
    if (harvest.isGit) {
      envLines.push(`- Git: branch=\`${harvest.branch || '?'}\` head=\`${(harvest.headCommit || '').slice(0, 12)}\` dirty=${Boolean(harvest.dirty)}`);
    } else {
      envLines.push('- Git: not a git repository');
    }
    if (Array.isArray(harvest.installedTools)) {
      envLines.push(`- Installed host tools: ${[...harvest.installedTools].sort().join(', ') || '(none detected)'}`);
    }
    if (harvest.manifests) {
      const mText = formatManifestSummary(harvest.manifests);
      if (mText) envLines.push(mText);
    }
    sections.push(envLines.join('\n'));
  }

  // Pinned Vision & Default-FAIL Contract JSON (when already established)
  if (visionPlan && typeof visionPlan === 'object') {
    sections.push('## Pinned Vision & Acceptance Contract (JSON)\n```json\n' + canonicalJson(visionPlan) + '\n```');
  }

  const fixedBytes = utf8ByteLength(sections.join('\n\n') + '\n\n');
  const remaining = Math.max(0, budget - fixedBytes);

  // Split remaining prefix budget cleanly between Project Memory (~55%) and Repo Map (~45%)
  let repoMapMeta = { includedFiles: [], omittedCount: 0 };
  if (projectMemory && String(projectMemory).trim() && remaining > 2000) {
    const memBudget = Math.floor(remaining * (harvest && harvest.files && harvest.files.length ? 0.55 : 0.95));
    const clipped = clipCleanMarkdown(
      String(projectMemory).trim(),
      memBudget,
      '\n_[Project memory trimmed to fit shared prefix budget]_'
    );
    if (clipped) sections.push('## Project Memory\n' + clipped);
  }

  const usedSoFar = utf8ByteLength(sections.join('\n\n') + '\n\n');
  const mapBudget = Math.max(0, budget - usedSoFar);
  if (harvest && Array.isArray(harvest.files) && harvest.files.length && mapBudget > 1000) {
    const map = formatRepoMapSection(harvest.files, mapBudget);
    if (map.text) sections.push(map.text);
    repoMapMeta = { includedFiles: map.includedFiles, omittedCount: map.omittedCount };
  }

  const text = sections.join('\n\n');
  const bytes = utf8ByteLength(text);
  return {
    text,
    bytes,
    digest: sha256(text),
    repoMapFiles: repoMapMeta.includedFiles,
    repoMapOmitted: repoMapMeta.omittedCount,
  };
}

/**
 * Compile one node's complete, self-contained top-down context pack:
 *   [1] Byte-canonical Shared Prefix (frozen across siblings)
 *   [2] Precision Node Slice (exact target files + canonical upstream artifacts)
 *   [3] Volatile Suffix (node prompt, disjoint write allowlist, output contract)
 *
 * Enforces `seat.maxPromptBytes` mechanically (e.g., Antigravity 186 KB):
 * spills cleanly to `spillFilePath` when `node.allowFileSpill` is true, or
 * throws `PROMPT_BYTES_EXCEEDED` loudly before spending a token.
 */
function compileNodeContextPack({
  node,
  seat = null,
  sharedPrefix = null,
  targetFiles = [],
  upstreamArtifacts = {},
  outputArtifactName = null,
  outputSchema = null,
  spillFilePath = null,
  maxSliceBytes = DEFAULT_SLICE_BUDGET_BYTES,
} = {}) {
  if (!node || !node.id) throw new Error('compileNodeContextPack requires a node with id.');

  const prefixText = sharedPrefix && typeof sharedPrefix === 'object'
    ? String(sharedPrefix.text || '')
    : String(sharedPrefix || '');

  // [2] Precision Node Slice
  const sliceSections = [];
  const includedTargetFiles = [];
  const omittedTargetFiles = [];
  let sliceUsed = 0;
  const sliceCap = Math.max(4000, Math.floor(Number(maxSliceBytes) || DEFAULT_SLICE_BUDGET_BYTES));

  const upstreamKeys = Object.keys(upstreamArtifacts || {}).sort();
  if (upstreamKeys.length) {
    const upLines = ['## Upstream Node Artifacts'];
    for (const k of upstreamKeys) {
      const val = upstreamArtifacts[k];
      const body = typeof val === 'string' ? val : canonicalJson(val);
      const block = `### From \`${k}\`\n\`\`\`json\n${body}\n\`\`\``;
      const b = utf8ByteLength(block + '\n');
      if (sliceUsed + b <= sliceCap) {
        upLines.push(block);
        sliceUsed += b;
      } else {
        upLines.push(`### From \`${k}\`\n_(omitted: ${b} bytes exceeded slice budget)_`);
      }
    }
    sliceSections.push(upLines.join('\n\n'));
  }

  const orderedFiles = [...(Array.isArray(targetFiles) ? targetFiles : [])].sort((a, b) =>
    String(a.path || '').localeCompare(String(b.path || ''))
  );
  if (orderedFiles.length) {
    const fLines = ['## Target Files (Exact Ground Truth)'];
    for (const f of orderedFiles) {
      if (!f || !f.path) continue;
      const content = String(f.content || '');
      const block = `### \`${f.path}\`\n\`\`\`\n${content}\n\`\`\``;
      const b = utf8ByteLength(block + '\n');
      if (sliceUsed + b <= sliceCap) {
        fLines.push(block);
        sliceUsed += b;
        includedTargetFiles.push(f.path);
      } else {
        omittedTargetFiles.push(f.path);
      }
    }
    if (omittedTargetFiles.length) {
      fLines.push(`_(Omitted ${omittedTargetFiles.length} file(s) due to budget: ${omittedTargetFiles.join(', ')})_`);
    }
    sliceSections.push(fLines.join('\n\n'));
  }

  // [3] Volatile Suffix (Task Specification + Write Allowlist + Output Contract)
  const suffixLines = [`## Task: ${node.title || node.id} (\`${node.id}\`)`];
  if (node.prompt) suffixLines.push(String(node.prompt).trim());

  if (Array.isArray(node.writeAllowlist) && node.writeAllowlist.length) {
    suffixLines.push(
      '### Write Allowlist (Mechanically Enforced)\n'
      + 'You may ONLY create, modify, or delete paths within:\n'
      + node.writeAllowlist.map(p => `- \`${p}\``).join('\n')
      + '\nTouching any path outside this allowlist will fail verification automatically.'
    );
  } else if (node.accessMode === 'look') {
    suffixLines.push('### Access Boundary\nRead-only (`look`) mode: do not modify repository files.');
  }

  const artName = outputArtifactName || node.outputArtifactName || null;
  const effSchema = outputSchema || node.outputSchema || null;
  if (artName || effSchema) {
    const lines = ['### Required Structured Output'];
    lines.push(
      `Submit your final structured result by calling \`cg_submit_artifact\` with \`name: "${artName || node.id}"\` and a JSON \`payload\` matching the schema below. Validation runs inside the tool call so any error can be corrected immediately.`
    );
    if (effSchema) {
      lines.push('```json\n' + canonicalJson(effSchema) + '\n```');
    }
    suffixLines.push(lines.join('\n'));
  }

  const sliceText = sliceSections.join('\n\n');
  const suffixText = suffixLines.join('\n\n');
  const fullParts = [prefixText, sliceText, suffixText].filter(Boolean);
  let promptText = fullParts.join('\n\n---\n\n');

  const isAgy = seat && seat.harness === 'agy';
  if (isAgy) promptText = neutralizeLeadingSlashCommands(promptText);

  const prefixBytes = utf8ByteLength(prefixText);
  const sliceBytes = utf8ByteLength(sliceText);
  const suffixBytes = utf8ByteLength(suffixText);
  const fullBytes = utf8ByteLength(promptText);
  const maxPromptBytes = seat && Number.isFinite(Number(seat.maxPromptBytes)) ? Number(seat.maxPromptBytes) : null;

  const baseManifest = {
    nodeId: node.id,
    prefixDigest: sharedPrefix && sharedPrefix.digest ? sharedPrefix.digest : sha256(prefixText),
    prefixBytes,
    sliceBytes,
    suffixBytes,
    fullBytes,
    estimatedTokens: Math.ceil(fullBytes / 4),
    includedTargetFiles,
    omittedTargetFiles,
    upstreamKeys,
    maxPromptBytes,
  };

  if (maxPromptBytes && fullBytes > maxPromptBytes) {
    if (!node.allowFileSpill) {
      const err = new Error(
        `Compiled context pack for node "${node.id}" is ${fullBytes} UTF-8 bytes, exceeding ${seat.harness} inline cap (${maxPromptBytes} bytes), and allowFileSpill is false.`
      );
      err.code = 'PROMPT_BYTES_EXCEEDED';
      err.fullBytes = fullBytes;
      err.maxPromptBytes = maxPromptBytes;
      throw err;
    }

    const spillPath = spillFilePath || `.chattering-cg/${node.id}-context.md`;
    const spillContent = [prefixText, sliceText].filter(Boolean).join('\n\n---\n\n');
    let pointerPrompt = [
      '# Compute Graph Context (Spilled to File)',
      `The full compiled ground-truth context pack (${fullBytes} bytes) exceeds ${seat.harness}'s single-message byte cap (${maxPromptBytes} bytes) and has been written verbatim to:`,
      `\`${spillPath}\``,
      'Read that file first before acting.',
      '---',
      suffixText,
    ].join('\n\n');

    if (isAgy) pointerPrompt = neutralizeLeadingSlashCommands(pointerPrompt);
    const pointerBytes = utf8ByteLength(pointerPrompt);
    if (pointerBytes > maxPromptBytes) {
      const err = new Error(`Even the file-spill pointer prompt (${pointerBytes}B) exceeds ${seat.harness} cap (${maxPromptBytes}B).`);
      err.code = 'PROMPT_BYTES_EXCEEDED';
      throw err;
    }

    return {
      mode: 'file_spill',
      spilled: true,
      promptText: pointerPrompt,
      promptBytes: pointerBytes,
      spillFilePath: spillPath,
      spillContent,
      spillBytes: utf8ByteLength(spillContent),
      manifest: { ...baseManifest, spilled: true, spillFilePath: spillPath, promptBytes: pointerBytes },
    };
  }

  return {
    mode: 'inline',
    spilled: false,
    promptText,
    promptBytes: fullBytes,
    spillFilePath: null,
    spillContent: null,
    spillBytes: 0,
    manifest: { ...baseManifest, spilled: false, promptBytes: fullBytes },
  };
}

module.exports = {
  DEFAULT_PREFIX_BUDGET_BYTES,
  DEFAULT_SLICE_BUDGET_BYTES,
  neutralizeLeadingSlashCommands,
  buildSharedPrefix,
  compileNodeContextPack,
};
