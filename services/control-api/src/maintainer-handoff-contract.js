// Shared MCP tool catalog for opt-in cross-hub observer async handoffs (#2263).
// Pure data so both control-api and mcp-axle stay in lockstep.

export const OBSERVER_HANDOFF_TOOLS = Object.freeze([
  {
    name: 'maintainer_handoff_create',
    scope: 'observer:handoff',
    audience: 'observer',
    method: 'POST',
    path: '/api/maintainer-handoffs',
    description:
      'Submit a typed, redacted async handoff packet (verify_build, diagnostic_question, or fleet_action_proposal) to this hub. Requires an observer token with observer:handoff.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'summary'],
      properties: {
        kind: {
          type: 'string',
          enum: ['verify_build', 'diagnostic_question', 'fleet_action_proposal'],
        },
        summary: { type: 'string', minLength: 1, maxLength: 2000 },
        upstreamRef: { type: 'string', maxLength: 240 },
        buildRef: { type: 'string', maxLength: 120 },
        checks: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 200 } },
        idempotencyKey: { type: 'string', maxLength: 120 },
      },
    },
  },
  {
    name: 'maintainer_handoff_list',
    scope: 'observer:handoff',
    audience: 'both',
    method: 'GET',
    path: '/api/maintainer-handoffs',
    description:
      'List async maintainer handoffs. Observer tokens see only their own handoffs; hub admins and HAA responders see all handoffs on this hub.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'replied', 'needs_human', 'declined', 'closed'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'maintainer_handoff_get',
    scope: 'observer:handoff',
    audience: 'both',
    method: 'GET',
    path: '/api/maintainer-handoffs/:id',
    description:
      'Fetch one async maintainer handoff by id (returned with untrusted: true and publicSafe: false framing). Observer tokens can read only their own handoffs.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 8, maxLength: 64 },
      },
    },
  },
  {
    name: 'maintainer_handoff_followup',
    scope: 'observer:handoff',
    audience: 'observer',
    method: 'POST',
    path: '/api/maintainer-handoffs/:id/followup',
    description:
      'Send one bounded follow-up clarification on an open handoff up to maxExchanges (default 2).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'summary'],
      properties: {
        id: { type: 'string', minLength: 8, maxLength: 64 },
        summary: { type: 'string', minLength: 1, maxLength: 2000 },
        checks: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 200 } },
        idempotencyKey: { type: 'string', maxLength: 120 },
      },
    },
  },
  {
    name: 'maintainer_handoff_reply',
    scope: 'mentions:ack',
    audience: 'responder',
    method: 'POST',
    path: '/api/maintainer-handoffs/:id/reply',
    description:
      'Post a redacted structured reply to a maintainer handoff (Hub Admin Assistant or human hub-admin only; never callable by observer tokens).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'status', 'result', 'summary'],
      properties: {
        id: { type: 'string', minLength: 8, maxLength: 64 },
        status: { type: 'string', enum: ['replied', 'needs_human', 'declined'] },
        result: { type: 'string', enum: ['pass', 'fail', 'blocked', 'info'] },
        summary: { type: 'string', minLength: 1, maxLength: 2000 },
        artifacts: {
          type: 'array',
          maxItems: 10,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'url'],
            properties: {
              kind: { type: 'string', enum: ['pr', 'card', 'issue'] },
              url: { type: 'string', maxLength: 500 },
            },
          },
        },
      },
    },
  },
]);

export const MAINTAINER_HANDOFF_TOOL_NAMES = Object.freeze(
  new Set(OBSERVER_HANDOFF_TOOLS.map((t) => t.name)),
);

export const MAINTAINER_HANDOFF_OBSERVER_TOOL_NAMES = Object.freeze(
  new Set(
    OBSERVER_HANDOFF_TOOLS.filter((t) => t.audience === 'observer' || t.audience === 'both').map(
      (t) => t.name,
    ),
  ),
);

export const MAINTAINER_HANDOFF_RESPONDER_TOOL_NAMES = Object.freeze(
  new Set(
    OBSERVER_HANDOFF_TOOLS.filter((t) => t.audience === 'responder' || t.audience === 'both').map(
      (t) => t.name,
    ),
  ),
);
