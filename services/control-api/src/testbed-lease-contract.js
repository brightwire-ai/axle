// Shared MCP tool catalog and bounds for testbed verification leases (#2529).
// Pure data so both control-api and mcp-axle stay in lockstep.

export const TESTBED_LEASE_MODES = Object.freeze(['shared', 'exclusive']);
export const TESTBED_LEASE_MIN_TTL_MINUTES = 1;
export const TESTBED_LEASE_MAX_TTL_MINUTES = 60;
export const TESTBED_LEASE_DEFAULT_SHARED_TTL_MINUTES = 15;
export const TESTBED_LEASE_DEFAULT_EXCLUSIVE_TTL_MINUTES = 30;
export const TESTBED_LEASE_ID_RE = /^[0-9a-f-]{8,64}$/i;

export const TESTBED_LEASE_TOOLS = Object.freeze([
  {
    name: 'testbed_lease_status',
    scope: 'testbed:verify',
    method: 'GET',
    path: '/api/testbed/leases',
    description:
      'Read active testbed verification leases on this testbed hub (mode, holder, reason, expiry, remaining seconds). Requires hub.deploymentTier=testbed and observerTokens.testbedLeaseEnabled=true.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'testbed_lease_acquire',
    scope: 'testbed:verify',
    method: 'POST',
    path: '/api/testbed/leases',
    description:
      'Acquire or renew a bounded testbed verification lease (`shared` for read-only verification; `exclusive` for release adoption, fleet PR merges, or stateful end-to-end checks). Fails closed with lease_held (409) when an incompatible lease is active. It never queues: on lease_held do not sleep or poll inside the turn; end the turn BLOCKED with a checkpoint (completed steps, remaining steps, lease holder and expiry).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['mode', 'reason'],
      properties: {
        mode: { type: 'string', enum: ['shared', 'exclusive'] },
        reason: { type: 'string', minLength: 3, maxLength: 500 },
        ttlMinutes: {
          type: 'integer',
          minimum: TESTBED_LEASE_MIN_TTL_MINUTES,
          maximum: TESTBED_LEASE_MAX_TTL_MINUTES,
        },
        holderLabel: { type: 'string', maxLength: 120 },
      },
    },
  },
  {
    name: 'testbed_lease_release',
    scope: 'testbed:verify',
    method: 'DELETE',
    path: '/api/testbed/leases',
    description:
      'Release your active testbed verification lease (or, as a hub-realm hub-admin, force-release any active lease by id with force=true).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', minLength: 8, maxLength: 64 },
        force: { type: 'boolean' },
        reason: { type: 'string', maxLength: 500 },
      },
    },
  },
]);

export const TESTBED_LEASE_TOOL_NAMES = Object.freeze(
  new Set(TESTBED_LEASE_TOOLS.map((t) => t.name)),
);
