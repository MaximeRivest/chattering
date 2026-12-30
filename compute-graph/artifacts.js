'use strict';
// compute-graph/artifacts.js — Schema-validated structured artifact submission
// helpers shared by MCP (`chattering-mcp.js`), Pi (`extensions/v2-delegation.ts`),
// and the Compute Graph engine.
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const { VISION_PROPOSAL_SCHEMA, VISION_PLAN_SCHEMA, validateSchema } = require('./schema.js');
const { outputDigest } = require('./cas.js');

const VERIFICATION_REPORT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['passed', 'checks', 'summary'],
  properties: {
    passed: { type: 'boolean' },
    summary: { type: 'string', minLength: 5, maxLength: 2000 },
    checks: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['id', 'passed', 'evidence'],
        properties: {
          id: { type: 'string', minLength: 1, maxLength: 80 },
          passed: { type: 'boolean' },
          evidence: { type: 'string', minLength: 1, maxLength: 4000 },
        },
      },
    },
    defects: {
      type: 'array',
      items: {
        type: 'object',
        required: ['severity', 'description'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          file: { type: 'string', maxLength: 400 },
          description: { type: 'string', minLength: 3, maxLength: 1000 },
        },
      },
    },
  },
});

const TASK_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  required: ['summary', 'files_changed', 'checks_run'],
  properties: {
    summary: { type: 'string', minLength: 5, maxLength: 3000 },
    files_changed: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 400 } },
    checks_run: {
      type: 'array',
      items: {
        type: 'object',
        required: ['command', 'passed'],
        properties: {
          command: { type: 'string', minLength: 1, maxLength: 500 },
          passed: { type: 'boolean' },
          note: { type: 'string', maxLength: 1000 },
        },
      },
    },
    notes: { type: 'string', maxLength: 4000 },
  },
});

const DELIVERY_BRIEF_SCHEMA = Object.freeze({
  type: 'object',
  required: ['headline', 'what_changed', 'verification', 'tradeoffs_and_limits'],
  properties: {
    headline: { type: 'string', minLength: 5, maxLength: 240 },
    what_changed: { type: 'array', minItems: 1, items: { type: 'string', minLength: 3, maxLength: 500 } },
    verification: { type: 'array', minItems: 1, items: { type: 'string', minLength: 3, maxLength: 500 } },
    tradeoffs_and_limits: { type: 'array', items: { type: 'string', minLength: 3, maxLength: 500 } },
  },
});

const NAMED_ARTIFACT_SCHEMAS = Object.freeze({
  vision_proposal: VISION_PROPOSAL_SCHEMA,
  vision_plan: VISION_PLAN_SCHEMA,
  verification_report: VERIFICATION_REPORT_SCHEMA,
  task_result: TASK_RESULT_SCHEMA,
  delivery_brief: DELIVERY_BRIEF_SCHEMA,
});

function resolveArtifactSchema(name, explicitSchema = null) {
  if (explicitSchema && typeof explicitSchema === 'object') return explicitSchema;
  const key = String(name || '').trim();
  return NAMED_ARTIFACT_SCHEMAS[key] || null;
}

/**
 * Validate a structured artifact submission in-turn so an agent receives exact
 * JSON-path validation errors while still live and can self-correct at once.
 */
function validateArtifactSubmission({ name, payload, schema = null }) {
  const cleanName = String(name || '').trim();
  if (!cleanName || !/^[a-zA-Z0-9._-]{1,80}$/.test(cleanName)) {
    return {
      ok: false,
      code: 'INVALID_ARTIFACT_NAME',
      message: 'Artifact name must be 1–80 chars of [a-zA-Z0-9._-].',
      errors: [{ path: '$.name', code: 'INVALID_ARTIFACT_NAME', message: 'Invalid artifact name.' }],
    };
  }

  let parsed = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch (e) {
      return {
        ok: false,
        code: 'INVALID_JSON',
        message: `Artifact "${cleanName}" payload string is not valid JSON: ${e.message}`,
        errors: [{ path: '$', code: 'INVALID_JSON', message: e.message }],
      };
    }
  }

  if (parsed === undefined) {
    return {
      ok: false,
      code: 'MISSING_PAYLOAD',
      message: `Artifact "${cleanName}" payload is required.`,
      errors: [{ path: '$', code: 'MISSING_PAYLOAD', message: 'Missing payload.' }],
    };
  }

  const effectiveSchema = resolveArtifactSchema(cleanName, schema);
  if (effectiveSchema) {
    const check = validateSchema(effectiveSchema, parsed, '$');
    if (!check.ok) {
      const summary = check.errors
        .slice(0, 8)
        .map(e => `- ${e.path}: ${e.message}`)
        .join('\n');
      return {
        ok: false,
        code: 'SCHEMA_VALIDATION_FAILED',
        message: `Artifact "${cleanName}" failed schema validation (${check.errors.length} error(s)):\n${summary}\nFix these fields and call cg_submit_artifact again.`,
        errors: check.errors,
      };
    }
  }

  return {
    ok: true,
    name: cleanName,
    payload: parsed,
    digest: outputDigest(parsed),
  };
}

/**
 * Deterministic fallback extractor when a harness ends its turn without calling
 * `cg_submit_artifact`. Searches fenced JSON blocks (last-first) and validates
 * strictly against the target schema; never silently accepts malformed prose.
 */
function extractFallbackJsonArtifact(text, { name = 'artifact', schema = null } = {}) {
  const src = String(text || '').trim();
  if (!src) return { ok: false, code: 'EMPTY_OUTPUT', message: 'Assistant produced no text output.' };

  const candidates = [];
  const fenceRe = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRe.exec(src)) !== null) {
    if (m[1] && m[1].trim()) candidates.push(m[1].trim());
  }
  candidates.reverse(); // Prefer the final JSON block in the message
  candidates.push(src);

  let lastErr = null;
  for (const raw of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const check = validateArtifactSubmission({ name, payload: parsed, schema });
    if (check.ok) return check;
    lastErr = check;
  }

  return lastErr || {
    ok: false,
    code: 'NO_VALID_JSON_ARTIFACT',
    message: `No valid JSON block matching artifact "${name}" found in output.`,
  };
}

module.exports = {
  VISION_PROPOSAL_SCHEMA,
  VERIFICATION_REPORT_SCHEMA,
  TASK_RESULT_SCHEMA,
  DELIVERY_BRIEF_SCHEMA,
  NAMED_ARTIFACT_SCHEMAS,
  resolveArtifactSchema,
  validateArtifactSubmission,
  extractFallbackJsonArtifact,
};
