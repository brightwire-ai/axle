// Shared AX6 contract for Hub Admin Assistant plans, kit-authz.v1 canonical
// authorization envelopes, protected-set path matching, and plan MCP tools
// (docs/prd/hub-admin-assistant-kit-prd.md sections 7.1-7.5, 7.7, 9.7, 9.8).
// Pure Node stdlib so both control-api and mcp-axle import it without extra dependencies.

import { createHash } from 'node:crypto';
import { matchesAny } from './globs.js';

export const ENVELOPE_SCHEMA = 'kit-authz.v1';
export const DEFAULT_PLAN_ENVELOPE_AUDIENCE = 'axle-plan-envelopes';
export const DEFAULT_SECURITY_FLOOR_VERSION = 'v1';
export const DEFAULT_PLAN_TTL_SECONDS = 24 * 3600;
export const MAX_PLAN_TTL_SECONDS = 72 * 3600;
export const DEFAULT_ROLLOUT_COOLDOWN_SECONDS = 30 * 60;

export const PLAN_STATES = Object.freeze([
  'publishing',
  'open',
  'approved',
  'running',
  'done',
  'failed',
  'unknown',
  'closed',
  'expired',
]);

export const TERMINAL_PLAN_STATES = Object.freeze(['done', 'failed', 'closed', 'expired']);

/**
 * Security floor minimum protected set (PRD hub-admin-assistant-kit 9.7, A11).
 * Cannot be removed by an overlay and is checked against the full current-head diff,
 * including renames on both their old (`previous_filename`) and new (`filename`) paths.
 */
export const ASSISTANT_PROTECTED_PATHS = Object.freeze([
  'policies/**',
  'kit/**',
  'schemas/**',
  'docs/skills/**',
  'docs/routines/**',
  'tools/axle-assistant/**',
  'services/mcp-axle/**',
  'services/control-api/src/auth*',
  'services/control-api/src/oidc*',
  'services/control-api/src/scopes*',
  'services/control-api/src/allowed-tools*',
  'services/control-api/src/repomerge*',
  'services/control-api/src/repos*',
  'services/control-api/src/hub-admin-policy*',
  'services/control-api/src/mention-*',
  'services/control-api/src/plans*',
  'services/control-api/src/audit*',
  'charts/**',
  'fleet-template/**',
  'ci/**',
  '.github/**',
  'hub/**',
  'bootstrap/**',
  'versions.yaml',
  'roster.yaml',
]);

/** Normalize a repository-relative path before matching against the protected set. */
export function normalizeRepoPath(p) {
  return String(p || '')
    .trim()
    .replace(/^\/+/, '')
    .replace(/\\/g, '/');
}

/** True when a single path falls inside the minimum security-floor protected set. */
export function matchesProtectedPath(filePath, extraPatterns = []) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) return false;
  if (matchesAny(norm, ASSISTANT_PROTECTED_PATHS)) return true;
  const extras = Array.isArray(extraPatterns) ? extraPatterns.filter(Boolean) : [];
  return extras.length > 0 && matchesAny(norm, extras);
}

/**
 * Inspect a pull request file list (strings or GitHub file objects with `filename` /
 * `previous_filename` / `previousFilename`) and return all paths hitting the protected set.
 * Checks BOTH old and new paths on renames (PRD 9.7, A11).
 */
export function findProtectedPaths(files, extraPatterns = []) {
  const hits = new Set();
  for (const entry of Array.isArray(files) ? files : []) {
    const candidates =
      typeof entry === 'string'
        ? [entry]
        : [entry?.filename, entry?.path, entry?.previous_filename, entry?.previousFilename];
    for (const c of candidates) {
      const norm = normalizeRepoPath(c);
      if (norm && matchesProtectedPath(norm, extraPatterns)) hits.add(norm);
    }
  }
  return [...hits].sort();
}

/**
 * RFC 8785 (JCS) canonical JSON serialization for deterministic envelope hashing.
 * Object keys are sorted lexicographically by UTF-16 code units; undefined properties are omitted.
 */
export function canonicalJson(value) {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('canonicalJson: non-finite numbers are not valid JSON');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (t === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  }
  if (t === 'object') {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    const parts = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
    return `{${parts.join(',')}}`;
  }
  throw new Error(`canonicalJson: unsupported type ${t}`);
}

/** Compute `sha256:<hex>` of the RFC 8785 canonical JSON of `envelope`. */
export function hashEnvelope(envelope) {
  const canonical = canonicalJson(envelope);
  const hex = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `sha256:${hex}`;
}

/** Verify that `envelope` re-canonicalizes to `expectedHash`. */
export function verifyEnvelopeHash(envelope, expectedHash) {
  if (!envelope || typeof envelope !== 'object' || typeof expectedHash !== 'string') return false;
  try {
    return hashEnvelope(envelope) === expectedHash;
  } catch {
    return false;
  }
}

const K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]+\.ya?ml$/;
const REF_NAME_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const RELEASE_VERSION_RE = /^[vV]?\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;
const MUTABLE_REFS = new Set(['main', 'master', 'latest', 'head', 'dev', 'edge', 'nightly']);

/** True when `version` is a mutable branch/tag alias (PRD 9.9, A14). */
export function isMutableReleaseRef(version) {
  const s = String(version || '')
    .trim()
    .toLowerCase();
  if (!s) return true;
  if (MUTABLE_REFS.has(s) || s.startsWith('refs/')) return true;
  return !RELEASE_VERSION_RE.test(s);
}

/**
 * Simple semver/dev-timestamp comparison (`-1` if a < b, `0` if equal, `1` if a > b).
 * Returns null if either version is not parseable.
 */
export function compareReleaseVersions(a, b) {
  const parse = (raw) => {
    const m = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(raw || '').trim());
    if (!m) return null;
    return {
      major: Number(m[1]),
      minor: Number(m[2]),
      patch: Number(m[3]),
      pre: m[4] || '',
    };
  };
  const va = parse(a);
  const vb = parse(b);
  if (!va || !vb) return null;
  for (const k of ['major', 'minor', 'patch']) {
    if (va[k] !== vb[k]) return va[k] < vb[k] ? -1 : 1;
  }
  if (va.pre === vb.pre) return 0;
  if (!va.pre) return 1;
  if (!vb.pre) return -1;
  return va.pre < vb.pre ? -1 : 1;
}

/**
 * Vetted v1 server-side and workflow kit actions (PRD hub-admin-assistant-kit 7.1, 7.8, 9.9).
 * Protected effects (IAM, firewall, deletes, restores, Terraform, site publish,
 * request decisions, breakglass) are NEVER server or workflow executors.
 */
export const KIT_ACTIONS = Object.freeze({
  'aks-rollout-restart': Object.freeze({
    schema: 'kit-action.v1',
    id: 'aks-rollout-restart',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:aks-rollout-restart@1',
    risk: 'medium',
    idempotency: 'key',
    protected_effect: false,
    effect:
      "Patches the Deployment's pod template with a restart timestamp; Kubernetes replaces every Pod.",
    rollback:
      'None restores the old Pods. If the new Pods fail, `kubectl rollout undo` is a separate plan.',
    params: Object.freeze({
      namespace: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
      deployment: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
    }),
    requiredParams: Object.freeze(['namespace', 'deployment']),
  }),
  'gke-rollout-restart': Object.freeze({
    schema: 'kit-action.v1',
    id: 'gke-rollout-restart',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:gke-rollout-restart@1',
    risk: 'medium',
    idempotency: 'key',
    protected_effect: false,
    effect:
      "Patches the Deployment's pod template with a restart timestamp; Kubernetes replaces every Pod.",
    rollback:
      'None restores the old Pods. If the new Pods fail, `kubectl rollout undo` is a separate plan.',
    params: Object.freeze({
      namespace: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
      deployment: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
    }),
    requiredParams: Object.freeze(['namespace', 'deployment']),
  }),
  'argocd-hard-refresh': Object.freeze({
    schema: 'kit-action.v1',
    id: 'argocd-hard-refresh',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:argocd-hard-refresh@1',
    risk: 'low',
    idempotency: 'natural',
    protected_effect: false,
    effect: 'Sets argocd.argoproj.io/refresh=hard on the named Argo CD Application.',
    rollback: 'None required; refresh only re-reads desired and live state.',
    params: Object.freeze({
      app: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
    }),
    requiredParams: Object.freeze(['app']),
  }),
  'force-sync': Object.freeze({
    schema: 'kit-action.v1',
    id: 'force-sync',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:force-sync@1',
    risk: 'low',
    idempotency: 'natural',
    protected_effect: false,
    effect: 'Triggers a hard refresh and sync operation on the named Argo CD Application.',
    rollback: 'Revert the fleet commit and re-sync the Argo CD Application.',
    params: Object.freeze({
      app: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
    }),
    requiredParams: Object.freeze(['app']),
  }),
  'argocd-sync': Object.freeze({
    schema: 'kit-action.v1',
    id: 'argocd-sync',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:argocd-sync@1',
    risk: 'medium',
    idempotency: 'key',
    protected_effect: false,
    effect: 'Starts a sync operation on the named Argo CD Application.',
    rollback: 'Revert the fleet commit and re-sync the Argo CD Application.',
    params: Object.freeze({
      app: Object.freeze({ type: 'string', pattern: K8S_NAME_RE }),
      prune: Object.freeze({ type: 'boolean', optional: true }),
    }),
    requiredParams: Object.freeze(['app']),
  }),
  'merge-pr': Object.freeze({
    schema: 'kit-action.v1',
    id: 'merge-pr',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:merge-pr@1',
    risk: 'medium',
    idempotency: 'natural',
    protected_effect: false,
    effect: 'Merges the named pull request strictly at the approved head commit SHA.',
    rollback: 'Open a revert pull request against the base branch.',
    params: Object.freeze({
      repo: Object.freeze({ type: 'string', pattern: REPO_NAME_RE }),
      number: Object.freeze({ type: 'integer', min: 1, max: 1_000_000 }),
      sha: Object.freeze({ type: 'string', pattern: SHA_RE }),
    }),
    requiredParams: Object.freeze(['repo', 'number', 'sha']),
  }),
  'fleet-adopt-release': Object.freeze({
    schema: 'kit-action.v1',
    id: 'fleet-adopt-release',
    version: '1.0.0',
    executor: 'workflow',
    opVersion: 'workflow:fleet-adopt-release@1',
    risk: 'medium',
    idempotency: 'key',
    protected_effect: false,
    effect:
      'Dispatches the allowlisted fleet adopt-release workflow for an immutable signed release digest and opens a draft pins PR.',
    rollback: 'Close the draft pins PR, or revert the adopted pins PR on the fleet repository.',
    params: Object.freeze({
      repo: Object.freeze({ type: 'string', pattern: REPO_NAME_RE }),
      workflow: Object.freeze({ type: 'string', pattern: WORKFLOW_FILE_RE }),
      ref: Object.freeze({ type: 'string', pattern: REF_NAME_RE }),
      version: Object.freeze({ type: 'string', pattern: RELEASE_VERSION_RE }),
      digest: Object.freeze({ type: 'string', pattern: DIGEST_RE }),
      downgrade: Object.freeze({ type: 'boolean', optional: true }),
    }),
    requiredParams: Object.freeze(['repo', 'workflow', 'ref', 'version', 'digest']),
  }),
  'cloud-power-pause': Object.freeze({
    schema: 'kit-action.v1',
    id: 'cloud-power-pause',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:cloud-power-pause@1',
    risk: 'high',
    idempotency: 'key',
    protected_effect: false,
    effect:
      'Stops the installation cluster and then its databases through the out-of-cluster power runner.',
    rollback:
      'A separate cloud-power-resume plan starts the databases and then the cluster. The runner schedule may resume first.',
    params: Object.freeze({}),
    requiredParams: Object.freeze([]),
  }),
  'cloud-power-resume': Object.freeze({
    schema: 'kit-action.v1',
    id: 'cloud-power-resume',
    version: '1.0.0',
    executor: 'server',
    opVersion: 'server:cloud-power-resume@1',
    risk: 'high',
    idempotency: 'key',
    protected_effect: false,
    effect:
      'Starts the installation databases and then its cluster through the out-of-cluster power runner.',
    rollback: 'A separate cloud-power-pause plan stops the cluster and then the databases.',
    params: Object.freeze({}),
    requiredParams: Object.freeze([]),
  }),
});

/** Restricted action class: cloud power is never auto_run. A human hub admin approves it. */
export const CLOUD_POWER_ACTIONS = Object.freeze(['cloud-power-pause', 'cloud-power-resume']);

export const CLOUD_POWER_RESUME_ROUTES = Object.freeze(['schedule', 'operator']);

/** Target/resource/installation keys refused on cloud power requests (runner target set is fixed). */
export const CLOUD_POWER_FORBIDDEN_TARGET_KEYS = Object.freeze([
  'resourceId',
  'resource_id',
  'installationId',
  'installation_id',
  'target',
  'targets',
  'subscriptionId',
  'subscription_id',
  'resourceGroup',
  'resource_group',
  'projectId',
  'project_id',
  'cluster',
  'clusterId',
  'cluster_id',
  'database',
  'databaseId',
  'database_id',
  'slug',
  'tenant',
  'tenantId',
  'tenant_id',
  'hub',
]);

export const CLOUD_POWER_REQUEST_TOOL_NAME = 'cloud_power_request';

export function neverAutoRun(actionId) {
  return CLOUD_POWER_ACTIONS.includes(actionId);
}

/** Validate `params` strictly against an action definition (closed object, exact types/patterns). */
export function validateActionParams(actionDef, params) {
  if (!actionDef || typeof actionDef !== 'object') return 'unknown action';
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    return 'params must be an object';
  }
  const spec = actionDef.params || {};
  const required = actionDef.requiredParams || [];
  for (const key of required) {
    if (!(key in params) || params[key] === undefined || params[key] === null) {
      return `params.${key} is required`;
    }
  }
  for (const [key, val] of Object.entries(params)) {
    if (!Object.hasOwn(spec, key)) return `params.${key} is not allowed`;
    const rule = spec[key];
    if (val === undefined && rule.optional) continue;
    if (rule.type === 'string') {
      if (typeof val !== 'string' || !val) return `params.${key} must be a non-empty string`;
      if (rule.pattern && !rule.pattern.test(val)) return `params.${key} format is invalid`;
      if (rule.enum && !rule.enum.includes(val)) {
        return `params.${key} must be one of ${rule.enum.join(', ')}`;
      }
    } else if (rule.type === 'integer') {
      if (!Number.isInteger(val)) return `params.${key} must be an integer`;
      if (rule.min !== undefined && val < rule.min) return `params.${key} must be >= ${rule.min}`;
      if (rule.max !== undefined && val > rule.max) return `params.${key} must be <= ${rule.max}`;
    } else if (rule.type === 'boolean') {
      if (typeof val !== 'boolean') return `params.${key} must be a boolean`;
    }
  }
  return '';
}

/** Deterministic digest of an action definition (used in kit-authz.v1 `action.digest`). */
export function actionDefinitionDigest(actionDef) {
  const stable = {
    schema: actionDef.schema || 'kit-action.v1',
    id: actionDef.id,
    version: actionDef.version,
    executor: actionDef.executor,
    risk: actionDef.risk,
    idempotency: actionDef.idempotency,
    protected_effect: Boolean(actionDef.protected_effect),
    requiredParams: [...(actionDef.requiredParams || [])],
  };
  return hashEnvelope(stable);
}

/**
 * Build a canonical `kit-authz.v1` authorization envelope (PRD 7.2) and return
 * `{ envelope, planHash }`.
 */
export function buildAuthorizationEnvelope({
  issuer = 'axle-control-api',
  hub,
  audience,
  action,
  params,
  targets,
  preconditions,
  display,
  policy,
  plan,
  requester,
}) {
  const envelope = {
    schema: ENVELOPE_SCHEMA,
    issuer,
    hub,
    audience,
    action: {
      id: action.id,
      version: action.version,
      digest: action.digest || actionDefinitionDigest(action),
      implementationDigest: action.implementationDigest || action.opVersion || '',
    },
    params: { ...params },
    targets: { ...targets },
    preconditions: { ...(preconditions || {}) },
    display: {
      why: String(display?.why || ''),
      effect: String(display?.effect || ''),
      rollback: String(display?.rollback || ''),
    },
    policy: {
      resolvedSha: String(policy?.resolvedSha || ''),
      securityFloorVersion: String(policy?.securityFloorVersion || DEFAULT_SECURITY_FLOOR_VERSION),
    },
    plan: {
      id: String(plan.id),
      threadRef: plan.threadRef || null,
      cardId: plan.cardId || null,
      n: plan.n,
      expiresAt: String(plan.expiresAt),
    },
    requester: {
      principal: String(requester.principal),
      rowId: requester.rowId || null,
    },
  };
  return { envelope, planHash: hashEnvelope(envelope) };
}

/**
 * Parse chat plan commands (PRD 7.3):
 *   - `approve [plan <n>]`
 *   - `reject [plan <n>]`
 *   - `change [plan <n>] <text>`
 * Optional leading `@mention` handle(s). Returns `{ verb, n, text }` or null.
 */
export function parsePlanCommand(rawText) {
  if (typeof rawText !== 'string') return null;
  let s = rawText.trim();
  while (/^@[A-Za-z0-9._-]+(?:\s+|$)/.test(s)) {
    s = s.replace(/^@[A-Za-z0-9._-]+/, '').trim();
  }
  const mApprove = /^approve(?:\s+plan\s+(\d+))?[.!]?$/i.exec(s);
  if (mApprove) {
    return { verb: 'approve', n: mApprove[1] ? Number.parseInt(mApprove[1], 10) : null, text: '' };
  }
  const mReject = /^reject(?:\s+plan\s+(\d+))?[.!]?$/i.exec(s);
  if (mReject) {
    return { verb: 'reject', n: mReject[1] ? Number.parseInt(mReject[1], 10) : null, text: '' };
  }
  const mChange = /^change(?:\s+plan\s+(\d+))?\s+(.+)$/is.exec(s);
  if (mChange) {
    return {
      verb: 'change',
      n: mChange[1] ? Number.parseInt(mChange[1], 10) : null,
      text: mChange[2].trim().slice(0, 1000),
    };
  }
  return null;
}

/**
 * Parse Planka card approval/rejection heading (PRD 9.8):
 *   - `## APPROVE PLAN <n>`
 *   - `## REJECT PLAN <n>`
 * Must appear as the first non-empty line. Returns `{ verb, n }` or null.
 */
export function parseCardPlanCommand(rawText) {
  if (typeof rawText !== 'string') return null;
  const firstLine =
    rawText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || '';
  const m = /^##\s+(APPROVE|REJECT)\s+PLAN\s+(\d+)\s*$/i.exec(firstLine);
  if (!m) return null;
  return { verb: m[1].toLowerCase(), n: Number.parseInt(m[2], 10) };
}

/** Render the server-posted chat message for Plan N (PRD 7.5, 9.8). */
export function formatPlanPost({ id, n, actionId, planHash, display, params, expiresAt }) {
  return [
    `**Plan ${n}** — \`${actionId}\``,
    `- Why: ${display.why}`,
    `- Effect: ${display.effect}`,
    `- Params: \`${canonicalJson(params)}\``,
    `- Rollback: ${display.rollback}`,
    `- Expires: ${expiresAt}`,
    `- Plan ID: \`${id}\` (\`${planHash.slice(0, 19)}\`)`,
    `Reply \`approve plan ${n}\` to execute, \`reject plan ${n}\` to cancel, or \`change plan ${n} <note>\`.`,
  ].join('\n');
}

/** Render the server-posted Planka card comment for Plan N (PRD 9.8). */
export function formatPlanCardComment({ id, n, actionId, planHash, display, params, expiresAt }) {
  return [
    `## PLAN ${n}`,
    `action: ${actionId}`,
    `plan_id: ${id}`,
    `plan_hash: ${planHash}`,
    `params: ${canonicalJson(params)}`,
    `why: ${display.why}`,
    `effect: ${display.effect}`,
    `rollback: ${display.rollback}`,
    `expires_at: ${expiresAt}`,
    `To approve from this card, an enrolled hub-admin posts \`## APPROVE PLAN ${n}\`.`,
  ].join('\n');
}

/** MCP tool definitions for `plan_record`, `plan_list`, `plan_close` (PRD 9.8). */
export const PLAN_TOOLS = Object.freeze([
  Object.freeze({
    name: 'plan_record',
    tier: 'write',
    scope: 'plans:write',
    description:
      'Record a typed Hub Admin Assistant plan (kit-authz.v1 envelope), verify policy and preconditions, post Plan N in the thread or card, and wait for enrolled hub-admin approval.',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['actionId', 'params', 'why'],
      properties: {
        actionId: { type: 'string', minLength: 1, maxLength: 80 },
        params: { type: 'object' },
        why: { type: 'string', minLength: 1, maxLength: 1000 },
        threadRef: { type: 'string', maxLength: 200 },
        cardId: { type: 'string', maxLength: 128 },
      },
    }),
  }),
  Object.freeze({
    name: 'plan_list',
    tier: 'read',
    scope: 'plans:read',
    description:
      'List recorded Hub Admin Assistant plans with their state, planHash, authorizer, and result.',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: {
        threadRef: { type: 'string', maxLength: 200 },
        cardId: { type: 'string', maxLength: 128 },
        state: { type: 'string', enum: [...PLAN_STATES] },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
    }),
  }),
  Object.freeze({
    name: 'plan_close',
    tier: 'write',
    scope: 'plans:write',
    description:
      'Close an open plan (assistant may close only its own open plans; a human hub-admin may also close approved or unknown plans).',
    inputSchema: Object.freeze({
      type: 'object',
      additionalProperties: false,
      required: ['planId'],
      properties: {
        planId: { type: 'string', minLength: 1, maxLength: 128 },
        reason: { type: 'string', maxLength: 500 },
        resolution: { type: 'string', enum: ['closed', 'done', 'failed'] },
      },
    }),
  }),
]);

export function planTool(name) {
  return PLAN_TOOLS.find((t) => t.name === name) || null;
}

/**
 * MCP tool definition for `cloud_power_request` (cloud power unit 5, #2242).
 * Records a `cloud-power-pause` or `cloud-power-resume` plan for this installation
 * and returns the preview. Never approves, takes no resource id, and is available
 * to hub-admin sessions, restricted assistants (`assistant:cloud-power-request`),
 * and hub-bound hub-agent personas (owner decision D2).
 */
export const CLOUD_POWER_REQUEST_TOOL = Object.freeze({
  name: CLOUD_POWER_REQUEST_TOOL_NAME,
  tier: 'write',
  scope: 'assistant:cloud-power-request',
  description:
    'Record a cloud-power-pause or cloud-power-resume plan for this installation and return its preview. Never approves (a human hub admin approves the plan hash). Takes no resource id or foreign target.',
  inputSchema: Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['operation', 'reason'],
    properties: {
      operation: {
        type: 'string',
        enum: ['pause', 'resume'],
        description: 'Power operation to request for this installation.',
      },
      reason: {
        type: 'string',
        minLength: 1,
        maxLength: 1000,
        description: 'Why this installation should be paused or resumed.',
      },
      resumeRoute: {
        type: 'string',
        enum: [...CLOUD_POWER_RESUME_ROUTES],
        description:
          'Optional expected resume route (schedule or operator). Must match the installed runner schedule when provided; the runner remains authoritative.',
      },
      threadRef: {
        type: 'string',
        maxLength: 200,
        description: 'Thread reference where Plan N is posted for human hub-admin approval.',
      },
      cardId: {
        type: 'string',
        maxLength: 128,
        description: 'Planka card id where Plan N is posted for human hub-admin approval.',
      },
    },
  }),
});
