// Hub runners on the Axle MCP edge (docs/runbooks/axle-mcp-hub-runners.md).
// A hub admin briefs a coding runner that opens a draft PR with review on.
// pullRequest false is forwarded and the Control API applies the same preview
// check as a tenant runner brief (site-preview/<slug> on that content repo).
// The only import is the Planka contract (node:crypto), so mcp-axle can copy this
// file into its image.
//
// This is not runners:create / runners:read on the generic operator routes
// (operator-mcp-decisions-prd N3 keeps those forbidden). It is one hub-pinned
// route, POST /api/hub/runners, behind its own flags, and the repository
// policy must name principal `human` (fail closed otherwise).

import { HUB_PLANKA_CLIENTS } from './hub-planka-contract.js';

export const HUB_RUNNERS_POLICY_VERSION = '2026-10-07';

/** Same accepted OIDC clients as hub Planka. Token exchange remints azp as mcp-axle. */
export const HUB_RUNNERS_CLIENTS = HUB_PLANKA_CLIENTS;

// Mirrors runners.js (RUNNER_STATES, TASK_OPS, MAX_OPS, MAX_BODY). Kept here so
// this file needs no Control API module.
export const HUB_RUNNER_STATES = Object.freeze([
  'queued',
  'running',
  'succeeded',
  'failed',
  'timed-out',
  'cancelled',
]);
export const HUB_RUNNER_OPS = Object.freeze(['append-line', 'write', 'replace', 'fetch']);
export const HUB_RUNNERS_MAX_OPS = 20;
export const HUB_RUNNERS_MAX_LIST = 50;

const str = (maxLength, required = false, extra = {}) => ({
  type: 'string',
  maxLength,
  required,
  ...extra,
});

const CARD_URL = '^https://[a-z0-9][a-z0-9.-]{0,120}(:[0-9]{2,5})?/cards/[0-9]{1,32}$';

export const HUB_RUNNERS_TOOLS = Object.freeze([
  {
    name: 'runners_create',
    tier: 'write',
    description:
      "Dispatch a coding runner from a Planka card. The card holds BRIEF, SCOPE, VERIFY and BUDGET. The Control API builds the run from the card. A BRIEF longer than 7500 UTF-8 bytes is refused and is not cut. A dispatch with no card is refused and no card is created. By default the runner opens a draft PR with review on and never merges; the repository must have a RUNNER_REPO_POLICIES entry that names principal human, and the card text must cite a source (owner/repo#N, ADR-00N, docs/status/<note>.md or owner/repo:path/file). SCOPE may name branch (a ref in that repo) or pr (a number, owner/repo#N, or a github.com pull URL) to check out that existing head and push it with a normal push. The head must not be the default branch, a protected branch, a tag, or site-preview/<slug>. A fork head is refused. No force-push. When pr is set, that pull request is updated and no second pull request is opened. Absent both, the run still opens a draft on card/<id>-<slug>. pullRequest false, with branch exactly site-preview/<slug>, pushes that tenant's content repository and does not open a pull request. The Control API applies the same check as POST /api/tenants/:slug/runners. main, tags, and every other branch are refused for that preview push.",
    args: {
      card: str(300, true, {
        pattern: CARD_URL,
        description:
          'https://<boards host>/cards/<id>. The brief, scope, verify steps and budget live on this card.',
      }),
      pullRequest: {
        type: 'boolean',
        description:
          "false pushes site-preview/<slug> on that tenant's content repository and does not open a pull request. Omit or true to open a draft pull request. The Control API refuses main, tags, and any other branch.",
      },
      branch: str(100, false, {
        pattern: '^[A-Za-z0-9._/-]{1,100}$',
        description:
          'Required when pullRequest is false. Must be exactly site-preview/<slug>. Not accepted otherwise.',
      }),
      submission: {
        type: 'object',
        description:
          'Optional prior-submission reconciliation state for retries: { acknowledged, runnerId?, transport?, dispatchId? }. Unacknowledged/lost submissions hold until reconciled.',
        properties: {
          acknowledged: { type: 'boolean', required: true },
          runnerId: str(128, false),
          transport: str(64, false),
          dispatchId: str(128, false),
        },
      },
    },
  },
  {
    name: 'runners_get',
    tier: 'read',
    description:
      'One runner that a hub admin created on this edge: status, PR, error. No logs and no credentials.',
    args: {
      id: str(36, true, {
        pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
      }),
    },
  },
  {
    name: 'runners_list',
    tier: 'read',
    description: 'Recent runners that hub admins created on this edge, newest first.',
    args: {
      limit: { type: 'integer', minimum: 1, maximum: HUB_RUNNERS_MAX_LIST },
      status: str(20, false, { enum: HUB_RUNNER_STATES }),
    },
  },
]);

const BY_NAME = new Map(HUB_RUNNERS_TOOLS.map((tool) => [tool.name, tool]));

export function hubRunnersTool(name) {
  return BY_NAME.get(name) || null;
}

export function hubRunnersEdgeFlags(env = process.env) {
  return {
    enabled: env.MCP_AXLE_RUNNERS_ENABLED === 'true',
    allowWrites: env.MCP_AXLE_RUNNERS_ALLOW_WRITES === 'true',
  };
}

export function hubRunnersAdvertised(tool, flags) {
  if (!flags.enabled) return false;
  if (tool.tier === 'write') return flags.allowWrites === true;
  return true;
}

function jsonType(spec) {
  const out = {};
  if (spec.type === 'integer' || spec.type === 'number') {
    out.type = spec.type;
    if (spec.minimum != null) out.minimum = spec.minimum;
    if (spec.maximum != null) out.maximum = spec.maximum;
  } else if (spec.type === 'boolean') {
    out.type = 'boolean';
  } else if (spec.type === 'array') {
    out.type = 'array';
    out.items = jsonType(spec.items);
    if (spec.maxItems) out.maxItems = spec.maxItems;
  } else if (spec.type === 'object') {
    out.type = 'object';
    out.properties = {};
    const required = [];
    for (const [key, child] of Object.entries(spec.properties || {})) {
      out.properties[key] = jsonType(child);
      if (child.required) required.push(key);
    }
    if (required.length) out.required = required;
    out.additionalProperties = false;
  } else {
    out.type = 'string';
    if (spec.enum) out.enum = spec.enum;
    if (spec.maxLength) out.maxLength = spec.maxLength;
    if (spec.pattern) out.pattern = spec.pattern;
  }
  if (spec.description) out.description = spec.description;
  return out;
}

export function hubRunnersInputSchema(tool) {
  return jsonType({ type: 'object', properties: tool.args });
}

export function hubRunnersCatalog(env = process.env) {
  const flags = hubRunnersEdgeFlags(env);
  return HUB_RUNNERS_TOOLS.filter((tool) => hubRunnersAdvertised(tool, flags)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: hubRunnersInputSchema(tool),
  }));
}

export function hubRunnersCapability(env = process.env) {
  const flags = hubRunnersEdgeFlags(env);
  return {
    policyVersion: HUB_RUNNERS_POLICY_VERSION,
    enabled: flags.enabled,
    allowWrites: flags.allowWrites,
    tenant: 'hub',
    principals: 'human hub-admin, binding hub',
    policy:
      'RUNNER_REPO_POLICIES must name principal human for the repo; otherwise refused (fail closed)',
    output:
      "draft pull request with review on, unless pullRequest is false on site-preview/<slug> for that tenant's content repository; never merges",
    tools: HUB_RUNNERS_TOOLS.map((tool) => ({
      name: tool.name,
      tier: tool.tier,
      advertised: hubRunnersAdvertised(tool, flags),
    })),
  };
}

function fail(message) {
  const err = new Error(message);
  err.code = 'invalid_params';
  throw err;
}

function checkValue(key, spec, value) {
  if (spec.type === 'string') {
    if (typeof value !== 'string') fail(`${key} must be a string`);
    if (spec.maxLength && value.length > spec.maxLength) fail(`${key} is too long`);
    if (spec.pattern && !new RegExp(spec.pattern).test(value)) fail(`${key} has an invalid format`);
    if (spec.enum && !spec.enum.includes(value))
      fail(`${key} must be one of ${spec.enum.join(', ')}`);
    return;
  }
  if (spec.type === 'boolean') {
    if (typeof value !== 'boolean') fail(`${key} must be a boolean`);
    return;
  }
  if (spec.type === 'number' || spec.type === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${key} must be a number`);
    if (spec.type === 'integer' && !Number.isInteger(value)) fail(`${key} must be an integer`);
    if (spec.minimum != null && value < spec.minimum) fail(`${key} is below ${spec.minimum}`);
    if (spec.maximum != null && value > spec.maximum) fail(`${key} is above ${spec.maximum}`);
    return;
  }
  if (spec.type === 'array') {
    if (!Array.isArray(value)) fail(`${key} must be an array`);
    if (spec.maxItems && value.length > spec.maxItems) fail(`${key} has too many items`);
    // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
    value.forEach((item, i) => checkValue(`${key}[${i}]`, spec.items, item));
    return;
  }
  if (spec.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      fail(`${key} must be an object`);
    for (const child of Object.keys(value)) {
      if (!Object.hasOwn(spec.properties || {}, child)) fail(`${key}.${child} is not accepted`);
    }
    for (const [child, childSpec] of Object.entries(spec.properties || {})) {
      if (Object.hasOwn(value, child) && value[child] !== undefined) {
        if (
          value[child] === null &&
          key === 'arguments.submission' &&
          (child === 'runnerId' || child === 'dispatchId')
        ) {
          continue;
        }
        checkValue(`${key}.${child}`, childSpec, value[child]);
      } else if (childSpec.required) fail(`${key}.${child} is required`);
    }
  }
}

/**
 * Validate a tools/call argument object. Returns a copy of the accepted fields.
 * Shape only: the Control API applies the runner limits and the repo policy.
 */
export function assertRunnersArguments(name, args) {
  const tool = hubRunnersTool(name);
  if (!tool) fail(`unknown runners tool ${name}`);
  if (args == null) args = {};
  if (typeof args !== 'object' || Array.isArray(args)) fail('arguments must be an object');
  checkValue('arguments', { type: 'object', properties: tool.args }, args);
  if (name === 'runners_create') {
    const card = typeof args.card === 'string' ? args.card.trim() : '';
    if (!new RegExp(CARD_URL).test(card)) fail('dispatch requires a card');
    // Shape only. The Control API applies assertDirectPreviewBrief; this edge does not
    // keep a second list of branches or repositories.
    if (args.pullRequest === false) {
      if (typeof args.branch !== 'string' || !args.branch)
        fail('branch is required when pullRequest is false');
    } else if (Object.hasOwn(args, 'branch')) {
      fail('branch is not accepted');
    }
  }
  const copy = {};
  for (const key of Object.keys(tool.args))
    if (Object.hasOwn(args, key) && args[key] !== undefined) copy[key] = args[key];
  return copy;
}
