// Focused input-validation coverage for mcp-axle tool handlers.
// These cases refuse locally and never call the Control API.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ASSISTANT_RESTRICTED_SCOPES } from '../../control-api/src/scopes.js';
import { callTool, docsReadArgs, fillPattern } from '../src/edge.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin',
  email: 'admin@example.test',
};
const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  subject: 'assistant:axle-admin-test',
  scopes: [...ASSISTANT_RESTRICTED_SCOPES],
};
const SPOKE = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-1',
};
const PARTNER = {
  kind: 'partner-telemetry',
  role: 'partner-telemetry',
  binding: 'hub',
  subject: 'partner-telemetry:pt-1',
  scopes: ['telemetry:read'],
};
const OBSERVER = {
  kind: 'observer',
  role: 'hub-observer',
  binding: 'hub',
  subject: 'observer:obs-1',
  scopes: ['fleet:read', 'observer:handoff'],
};

function neverFetch() {
  return {
    controlApiBase: 'http://control.internal',
    env: {},
    fetchImpl: async () => {
      throw new Error('must not be called');
    },
  };
}

function auth(principal, token = 'control-token') {
  return { principal, controlToken: token };
}

async function rejectsInvalid(name, args, principal, deps, pattern) {
  await assert.rejects(
    () => callTool(name, args, auth(principal), deps),
    (err) => err.code === 'invalid_params' && (!pattern || pattern.test(err.message)),
  );
}

test('fillPattern and docsReadArgs refuse bad path params and map prefix to path', () => {
  assert.equal(
    fillPattern('/api/repos/:repo', { repo: 'example-repo' }),
    '/api/repos/example-repo',
  );
  assert.throws(
    () => fillPattern('/api/repos/:repo', { repo: 'org/example-repo' }),
    (err) => err.code === 'invalid_params' && /repo/.test(err.message),
  );
  assert.throws(
    () => fillPattern('/api/repos/:repo', {}),
    (err) => err.code === 'invalid_params',
  );
  assert.deepEqual(docsReadArgs({ params: { prefix: 'docs/skills' } }), { path: 'docs/skills' });
  assert.deepEqual(docsReadArgs({ query: { repo: 'example-repo' }, params: { repo: 'other' } }), {
    repo: 'example-repo',
  });
});

test('cloud cost, power inventory, and runners refusals reject malformed arguments', async () => {
  const deps = neverFetch();
  await rejectsInvalid('cloud_cost_report', null, HUB_ADMIN, deps, /since is required/);
  await rejectsInvalid('cloud_cost_report', ['since'], HUB_ADMIN, deps, /since is required/);
  await rejectsInvalid('cloud_cost_report', { since: '   ' }, HUB_ADMIN, deps, /since is required/);
  await rejectsInvalid(
    'cloud_power_inventory',
    ['azure'],
    HUB_ADMIN,
    deps,
    /arguments must be an object/,
  );
  await rejectsInvalid(
    'cloud_power_inventory',
    { provider: 'aws' },
    HUB_ADMIN,
    deps,
    /provider must be one of/,
  );
  await rejectsInvalid('runners_refusals', 'nope', HUB_ADMIN, deps, /arguments must be an object/);
  await rejectsInvalid(
    'runners_refusals',
    { missingCapability: '   ' },
    HUB_ADMIN,
    deps,
    /missingCapability/,
  );
  await rejectsInvalid('runners_refusals', { since: '' }, HUB_ADMIN, deps, /since must be/);
});

test('plan and cloud power request tools reject missing required fields', async () => {
  const deps = { ...neverFetch(), env: { MCP_AXLE_PLANS_ENABLED: 'true' } };
  await assert.rejects(
    () =>
      callTool('plan_record', { actionId: 'x', params: {}, why: 'y' }, auth(HUB_ADMIN), {
        ...neverFetch(),
        env: {},
      }),
    (err) => err.code === 'forbidden' && /not enabled/.test(err.message),
  );
  await rejectsInvalid('plan_record', { params: {}, why: 'restart' }, HUB_ADMIN, deps, /actionId/);
  await rejectsInvalid(
    'plan_record',
    { actionId: 'restart', why: 'restart' },
    HUB_ADMIN,
    deps,
    /params object/,
  );
  await rejectsInvalid(
    'plan_record',
    { actionId: 'restart', params: {}, why: '  ' },
    HUB_ADMIN,
    deps,
    /why is required/,
  );
  await rejectsInvalid('plan_close', {}, HUB_ADMIN, deps, /planId is required/);
  await rejectsInvalid('cloud_power_request', null, HUB_ADMIN, deps, /arguments must be an object/);
  await rejectsInvalid(
    'cloud_power_request',
    { operation: 'pause', reason: 'ok', threadRef: 't'.repeat(201) },
    HUB_ADMIN,
    deps,
    /threadRef/,
  );
  await rejectsInvalid(
    'cloud_power_request',
    { operation: 'pause', reason: 'ok', cardId: 'c'.repeat(129) },
    HUB_ADMIN,
    deps,
    /cardId/,
  );
});

test('hub memory note, kit, conversation, and cancel reject incomplete arguments', async () => {
  const deps = neverFetch();
  await rejectsInvalid('hub_memory_note', null, HUB_ADMIN, deps, /kind, text and source/);
  await rejectsInvalid(
    'hub_memory_note',
    { kind: 'memo', text: 'note', source: 'https://example.test/card/1' },
    HUB_ADMIN,
    deps,
    /kind must be one of/,
  );
  await rejectsInvalid(
    'hub_memory_note',
    { kind: 'fact', text: '', source: 'https://example.test/card/1' },
    HUB_ADMIN,
    deps,
    /text must be/,
  );
  await rejectsInvalid(
    'hub_memory_note',
    { kind: 'fact', text: 'note', source: 'https://example.test/card/1', date: 20261231 },
    HUB_ADMIN,
    deps,
    /date must be/,
  );
  await rejectsInvalid(
    'hub_conversation',
    { persona: 'main' },
    HUB_ADMIN,
    deps,
    /message is required/,
  );
  await rejectsInvalid(
    'hub_conversation',
    { persona: 'main', message: 'hello', extra: true },
    HUB_ADMIN,
    deps,
    /unexpected argument extra/,
  );
  await rejectsInvalid(
    'requests_cancel',
    { requestId: 'req/1', reason: 'stop' },
    HUB_ADMIN,
    deps,
    /requestId is required/,
  );
  await rejectsInvalid(
    'skill_get',
    { name: '' },
    HUB_ADMIN,
    { ...deps, env: { MCP_AXLE_KIT_ENABLED: 'true' } },
    /name is required/,
  );
  await rejectsInvalid(
    'action_get',
    { id: 'Not Valid' },
    RESTRICTED_ASSISTANT,
    { ...deps, env: { MCP_AXLE_KIT_ENABLED: 'true' } },
    /invalid action id/,
  );
});

test('handoff, lease, telemetry, and spoke list tools reject invalid identifiers', async () => {
  const handoffDeps = {
    ...neverFetch(),
    env: { MCP_AXLE_OBSERVER_HANDOFF_ENABLED: 'true' },
  };
  await assert.rejects(
    () => callTool('maintainer_handoff_list', {}, auth(OBSERVER), neverFetch()),
    (err) => err.code === 'forbidden',
  );
  await assert.rejects(
    () => callTool('maintainer_handoff_list', {}, auth(HUB_ADMIN), neverFetch()),
    (err) => err.code === 'forbidden' && /not enabled/.test(err.message),
  );
  await rejectsInvalid(
    'maintainer_handoff_get',
    { id: 'no' },
    HUB_ADMIN,
    handoffDeps,
    /valid handoff id/,
  );
  const leaseDeps = {
    ...neverFetch(),
    env: { HUB_DEPLOYMENT_TIER: 'testbed', MCP_AXLE_OBSERVER_TESTBED_LEASE: 'true' },
  };
  await rejectsInvalid(
    'testbed_lease_status',
    { extra: true },
    HUB_ADMIN,
    leaseDeps,
    /unexpected argument extra/,
  );
  await rejectsInvalid(
    'testbed_lease_acquire',
    { mode: 'solo', reason: 'verify hub' },
    HUB_ADMIN,
    leaseDeps,
    /mode must be one of/,
  );
  await rejectsInvalid(
    'testbed_lease_acquire',
    { mode: 'shared', reason: 'no' },
    HUB_ADMIN,
    leaseDeps,
    /reason must be 3\.\.500/,
  );
  await rejectsInvalid(
    'testbed_lease_acquire',
    { mode: 'shared', reason: 'verify hub', ttlMinutes: 0 },
    HUB_ADMIN,
    leaseDeps,
    /ttlMinutes/,
  );
  await rejectsInvalid(
    'testbed_lease_release',
    { id: 'bad id' },
    HUB_ADMIN,
    leaseDeps,
    /invalid lease id/,
  );
  await rejectsInvalid(
    'testbed_lease_release',
    { force: 'yes' },
    HUB_ADMIN,
    leaseDeps,
    /force must be a boolean/,
  );
  await rejectsInvalid(
    'tenants_telemetry',
    { slug: 'NOT A SLUG' },
    PARTNER,
    neverFetch(),
    /valid tenant slug/,
  );
  await rejectsInvalid(
    'tenants_telemetry',
    { slug: 'example', history: 0 },
    PARTNER,
    neverFetch(),
    /history must be an integer/,
  );
  await rejectsInvalid('hub_issues', { page: 'x' }, SPOKE, neverFetch(), /page must be an integer/);
  await rejectsInvalid(
    'hub_repo_comments',
    { number: 1, perPage: 1.5 },
    SPOKE,
    neverFetch(),
    /perPage must be an integer/,
  );
});
