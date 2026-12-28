// Allowlisted fleet GitHub Actions workflow dispatch and run-status tools on the Axle MCP edge.
// Off by default (MCP_AXLE_WORKFLOWS_ENABLED must be true and REPOS_WORKFLOW_ALLOWLIST on the
// Control API must list the exact repo + workflow pair). Zero Control API runtime imports so
// services/mcp-axle can copy this file directly into its image.
//
// Only hub-realm hub-admin sessions bound to hub (including the dedicated assistant account)
// are offered these tools. Hub agents, spoke admins, spoke users, and tenants are refused.
// The Control API pins the ref and fixedInputs per allowlist entry so callers cannot dispatch
// arbitrary branches or override server-enforced flags (such as verify_only: "true").

export const HUB_WORKFLOWS_POLICY_VERSION = '2026-12-09';

export const WORKFLOW_FILE_RE = /^[A-Za-z0-9._-]{1,120}\.ya?ml$/;
export const WORKFLOW_INPUT_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
export const WORKFLOW_INPUT_VAL_RE = /^[A-Za-z0-9_.,:/@ -]{0,200}$/;
export const HUB_WORKFLOWS_MAX_RUNS = 20;

const OWNER_RE = /^[A-Za-z0-9_.-]{1,39}$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,100}$/;

/**
 * Parse REPOS_WORKFLOW_ALLOWLIST entries into normalized objects:
 * [{ repo: 'owner/name', workflow: 'install.yml', ref: 'main', fixedInputs: {...}, allowedInputs: [...] }].
 * Fails closed on any malformed entry, invalid key/value, overlap between fixedInputs and allowedInputs,
 * or duplicate (repo, workflow) pair.
 */
export function parseWorkflowAllowlist(entries, org = '') {
  if (entries == null) return [];
  if (!Array.isArray(entries)) {
    throw new Error('REPOS_WORKFLOW_ALLOWLIST must be an array');
  }
  const seen = new Set();
  const out = [];
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('REPOS_WORKFLOW_ALLOWLIST entries must be objects');
    }
    const rawRepo = typeof item.repo === 'string' ? item.repo.trim() : '';
    const slash = rawRepo.indexOf('/');
    const owner = slash >= 0 ? rawRepo.slice(0, slash) : String(org || '').trim();
    const name = slash >= 0 ? rawRepo.slice(slash + 1) : rawRepo;
    if (!owner || !OWNER_RE.test(owner) || !REPO_NAME_RE.test(name) || name.includes('*')) {
      throw new Error(
        `REPOS_WORKFLOW_ALLOWLIST: bad repo ${rawRepo || '<empty>'} (needs REPOS_ORG or owner/name)`,
      );
    }
    const repo = `${owner}/${name}`;
    const workflow = typeof item.workflow === 'string' ? item.workflow.trim() : '';
    if (!WORKFLOW_FILE_RE.test(workflow)) {
      throw new Error(`REPOS_WORKFLOW_ALLOWLIST: bad workflow ${workflow || '<empty>'}`);
    }
    const ref = item.ref == null || item.ref === '' ? 'main' : String(item.ref).trim();
    if (
      !REF_RE.test(ref) ||
      ref.includes('..') ||
      ref.startsWith('/') ||
      ref.endsWith('/') ||
      ref.includes('//')
    ) {
      throw new Error(`REPOS_WORKFLOW_ALLOWLIST: bad ref ${ref}`);
    }
    const fixedInputs = {};
    if (item.fixedInputs != null) {
      if (typeof item.fixedInputs !== 'object' || Array.isArray(item.fixedInputs)) {
        throw new Error(
          `REPOS_WORKFLOW_ALLOWLIST: fixedInputs for ${repo}:${workflow} must be an object`,
        );
      }
      const pairs = Object.entries(item.fixedInputs);
      if (pairs.length > 20) {
        throw new Error(
          `REPOS_WORKFLOW_ALLOWLIST: fixedInputs for ${repo}:${workflow} exceeds 20 keys`,
        );
      }
      for (const [k, v] of pairs) {
        if (!WORKFLOW_INPUT_KEY_RE.test(k)) {
          throw new Error(`REPOS_WORKFLOW_ALLOWLIST: invalid fixedInputs key ${k}`);
        }
        if (typeof v !== 'string' || !WORKFLOW_INPUT_VAL_RE.test(v)) {
          throw new Error(`REPOS_WORKFLOW_ALLOWLIST: invalid fixedInputs value for ${k}`);
        }
        fixedInputs[k] = v;
      }
    }
    const allowedInputs = [];
    if (item.allowedInputs != null) {
      if (!Array.isArray(item.allowedInputs) || item.allowedInputs.length > 20) {
        throw new Error(
          `REPOS_WORKFLOW_ALLOWLIST: allowedInputs for ${repo}:${workflow} must be an array of at most 20 keys`,
        );
      }
      for (const rawKey of item.allowedInputs) {
        if (typeof rawKey !== 'string' || !WORKFLOW_INPUT_KEY_RE.test(rawKey)) {
          throw new Error(`REPOS_WORKFLOW_ALLOWLIST: invalid allowedInputs key ${String(rawKey)}`);
        }
        if (Object.hasOwn(fixedInputs, rawKey)) {
          throw new Error(
            `REPOS_WORKFLOW_ALLOWLIST: input ${rawKey} on ${repo}:${workflow} cannot appear in both fixedInputs and allowedInputs`,
          );
        }
        if (!allowedInputs.includes(rawKey)) allowedInputs.push(rawKey);
      }
    }
    const dedupeKey = `${repo.toLowerCase()}:${workflow.toLowerCase()}`;
    if (seen.has(dedupeKey)) {
      throw new Error(`REPOS_WORKFLOW_ALLOWLIST: duplicate entry ${repo}:${workflow}`);
    }
    seen.add(dedupeKey);
    out.push({
      repo,
      workflow,
      ref,
      fixedInputs: Object.freeze(fixedInputs),
      allowedInputs: Object.freeze(allowedInputs),
    });
  }
  return out;
}

export const HUB_WORKFLOWS_TOOLS = Object.freeze([
  {
    name: 'repos_workflow_dispatch',
    tier: 'write',
    description:
      'Dispatch an allowlisted GitHub Actions workflow in a fleet repository (REPOS_WORKFLOW_ALLOWLIST). The target ref (default main) and any server-pinned fixedInputs (such as verify_only: "true") are enforced by the Control API and cannot be overridden. Caller-supplied inputs must be listed in that workflow entry\'s allowedInputs. Hub-admin session bound to hub only. Never grants raw cloud, cluster, or GitHub CLI credentials.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: {
          type: 'string',
          description: 'Bare repository name in REPOS_ORG (must be in REPOS_ALLOWLIST)',
        },
        workflow: {
          type: 'string',
          description: 'Allowlisted workflow file name (e.g. install.yml)',
        },
        inputs: {
          type: 'object',
          description: 'Optional flat map of caller-allowed workflow_dispatch input strings',
          additionalProperties: { type: 'string' },
        },
      },
      required: ['repo', 'workflow'],
      additionalProperties: false,
    },
  },
  {
    name: 'repos_workflow_runs',
    tier: 'read',
    description:
      'List recent GitHub Actions runs for an allowlisted workflow (REPOS_WORKFLOW_ALLOWLIST) on its configured ref. Returns status, conclusion, headSha, timestamps, and run URL — no logs and no secrets. Hub-admin session bound to hub only.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: {
          type: 'string',
          description: 'Bare repository name in REPOS_ORG (must be in REPOS_ALLOWLIST)',
        },
        workflow: {
          type: 'string',
          description: 'Allowlisted workflow file name (e.g. install.yml)',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: HUB_WORKFLOWS_MAX_RUNS,
          description: 'Maximum number of runs to return (1..20, default 5)',
        },
      },
      required: ['repo', 'workflow'],
      additionalProperties: false,
    },
  },
]);

const BY_NAME = new Map(HUB_WORKFLOWS_TOOLS.map((item) => [item.name, item]));

export function hubWorkflowsTool(name) {
  return BY_NAME.get(name) || null;
}

export function hubWorkflowsEdgeFlags(env = process.env) {
  return {
    enabled: env.MCP_AXLE_WORKFLOWS_ENABLED === 'true',
  };
}

/**
 * Hub-realm hub-admin sessions bound to hub, OR testbed observer tokens explicitly holding
 * `repos:workflow-dispatch` when HUB_DEPLOYMENT_TIER=testbed and MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH=true.
 * Hub agents and spokes are refused.
 */
export function hubWorkflowsMayCall(principal, env = process.env) {
  if (!principal || typeof principal !== 'object') return false;
  if (principal.kind === 'hub-agent' || principal.kind === 'tenant' || principal.kind === 'runner')
    return false;
  if (principal.kind === 'observer') {
    if (principal.binding !== 'hub') return false;
    if (
      env?.HUB_DEPLOYMENT_TIER !== 'testbed' ||
      env?.MCP_AXLE_OBSERVER_WORKFLOW_DISPATCH !== 'true'
    ) {
      return false;
    }
    return Array.isArray(principal.scopes) && principal.scopes.includes('repos:workflow-dispatch');
  }
  if (principal.role !== 'hub-admin') return false;
  if (principal.binding && principal.binding !== 'hub') return false;
  return true;
}

export function hubWorkflowsCatalog(env = process.env, principal = null) {
  const flags = hubWorkflowsEdgeFlags(env);
  if (!flags.enabled || !hubWorkflowsMayCall(principal, env)) return [];
  return HUB_WORKFLOWS_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
}

export function hubWorkflowsCapability(env = process.env, principal = null) {
  const flags = hubWorkflowsEdgeFlags(env);
  const allowed = hubWorkflowsMayCall(principal, env);
  return {
    policyVersion: HUB_WORKFLOWS_POLICY_VERSION,
    enabled: flags.enabled,
    tools: HUB_WORKFLOWS_TOOLS.map((tool) => ({
      name: tool.name,
      tier: tool.tier,
      advertised: flags.enabled && allowed,
    })),
  };
}

export function assertWorkflowsArguments(name, args) {
  const item = hubWorkflowsTool(name);
  if (!item) {
    const err = new Error(`unknown hub workflow tool ${name}`);
    err.code = 'invalid_params';
    throw err;
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    const err = new Error('arguments must be an object');
    err.code = 'invalid_params';
    throw err;
  }
  const allowed = new Set(Object.keys(item.inputSchema.properties));
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      const err = new Error(`unexpected argument ${key}`);
      err.code = 'invalid_params';
      throw err;
    }
  }
  const repo = typeof args.repo === 'string' ? args.repo.trim() : '';
  if (!repo || repo.includes('/')) {
    const err = new Error('repo must be a bare repository name without a slash');
    err.code = 'invalid_params';
    throw err;
  }
  const workflow = typeof args.workflow === 'string' ? args.workflow.trim() : '';
  if (!WORKFLOW_FILE_RE.test(workflow)) {
    const err = new Error('workflow must be a workflow file name (e.g. install.yml)');
    err.code = 'invalid_params';
    throw err;
  }
  if (name === 'repos_workflow_runs') {
    if (args.limit !== undefined) {
      if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > HUB_WORKFLOWS_MAX_RUNS) {
        const err = new Error(`limit must be an integer between 1 and ${HUB_WORKFLOWS_MAX_RUNS}`);
        err.code = 'invalid_params';
        throw err;
      }
    }
    return { repo, workflow, ...(args.limit !== undefined ? { limit: args.limit } : {}) };
  }
  let inputs;
  if (args.inputs !== undefined) {
    if (!args.inputs || typeof args.inputs !== 'object' || Array.isArray(args.inputs)) {
      const err = new Error('inputs must be a flat object of strings');
      err.code = 'invalid_params';
      throw err;
    }
    const entries = Object.entries(args.inputs);
    if (entries.length > 20) {
      const err = new Error('inputs may contain at most 20 keys');
      err.code = 'invalid_params';
      throw err;
    }
    inputs = {};
    for (const [k, v] of entries) {
      if (!WORKFLOW_INPUT_KEY_RE.test(k)) {
        const err = new Error(`invalid workflow input key ${k}`);
        err.code = 'invalid_params';
        throw err;
      }
      if (typeof v !== 'string' || !WORKFLOW_INPUT_VAL_RE.test(v)) {
        const err = new Error(`invalid workflow input value for ${k}`);
        err.code = 'invalid_params';
        throw err;
      }
      inputs[k] = v;
    }
  }
  return { repo, workflow, ...(inputs !== undefined ? { inputs } : {}) };
}
