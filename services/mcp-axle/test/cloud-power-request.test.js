// MCP edge tests for cloud_power_request: advertisement, D2 hub-agent access,
// explicit assistant scope gating, spoke/foreign-target refusal, and forwarding.

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ASSISTANT_POLLER_SCOPES,
  ASSISTANT_RESTRICTED_SCOPES,
  scopesForRole,
} from '../../control-api/src/scopes.js';
import { allowedToolNames, callTool, toolCatalog } from '../src/edge.js';

const ON_ENV = { MCP_AXLE_PLANS_ENABLED: 'true' };

function hubAdmin() {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'kc-admin-1',
    email: 'admin@example.test',
    scopes: ['fleet:read', 'mentions:read', 'mentions:ack'],
  };
}

function restrictedAssistant(scopes = [...ASSISTANT_RESTRICTED_SCOPES]) {
  return {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    scopes,
  };
}

function pollerAssistant() {
  return {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    scopes: [...ASSISTANT_POLLER_SCOPES],
  };
}

function hubAgent(overrides = {}) {
  return {
    kind: 'hub-agent',
    persona: 'ops-reliability',
    role: 'reliability',
    binding: 'hub',
    scopes: scopesForRole('reliability'),
    ...overrides,
  };
}

function spokeAgent() {
  return {
    kind: 'tenant',
    role: 'spoke-admin',
    binding: 'tenant:acme',
    slug: 'acme',
    subject: 'spoke-1',
    scopes: [],
  };
}

function neverFetchDeps(env = ON_ENV) {
  return {
    controlApiBase: 'https://control.example.test',
    env,
    fetchImpl: async () => {
      throw new Error('must not call Control API');
    },
  };
}

test('cloud_power_request is withheld by default and advertised only to hub-admin, restricted assistant, and hub-bound hub-agent', () => {
  assert.equal(
    toolCatalog({}, hubAdmin()).some((t) => t.name === 'cloud_power_request'),
    false,
  );
  assert.equal(
    toolCatalog({}, hubAgent()).some((t) => t.name === 'cloud_power_request'),
    false,
  );
  assert.equal(
    toolCatalog({}, restrictedAssistant()).some((t) => t.name === 'cloud_power_request'),
    false,
  );

  for (const principal of [
    hubAdmin(),
    restrictedAssistant(),
    restrictedAssistant(['assistant:cloud-power-request']),
    hubAgent(),
  ]) {
    const names = toolCatalog(ON_ENV, principal).map((t) => t.name);
    assert.ok(names.includes('cloud_power_request'), `${principal.kind} catalog`);
    assert.ok(allowedToolNames(ON_ENV, principal).includes('cloud_power_request'));
  }

  // hub-agent still does NOT receive plan_record, plan_list, or plan_close.
  const agentTools = allowedToolNames(ON_ENV, hubAgent());
  assert.equal(agentTools.includes('plan_record'), false);
  assert.equal(agentTools.includes('plan_list'), false);
  assert.equal(agentTools.includes('plan_close'), false);

  // Refused principals.
  const denied = [
    pollerAssistant(),
    restrictedAssistant(['assistant:plans-write']),
    hubAgent({ binding: 'tenant:acme' }),
    hubAgent({ slug: 'acme' }),
    spokeAgent(),
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    { kind: 'human', role: 'hub-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    { kind: 'observer', role: 'hub-observer', binding: 'hub', scopes: ['fleet:read'] },
    { kind: 'partner-telemetry', binding: 'hub', scopes: ['telemetry:read'] },
    { kind: 'service-account', binding: 'hub', scopes: [] },
    { kind: 'coding-agent', binding: 'hub' },
    { kind: 'auditor', binding: 'hub' },
  ];
  for (const principal of denied) {
    assert.equal(
      toolCatalog(ON_ENV, principal).some((t) => t.name === 'cloud_power_request'),
      false,
      `catalog must hide cloud_power_request from ${principal.kind}/${principal.role || ''}/${principal.binding || ''}`,
    );
    assert.equal(
      allowedToolNames(ON_ENV, principal).includes('cloud_power_request'),
      false,
      `allowedToolNames must hide cloud_power_request from ${principal.kind}/${principal.role || ''}/${principal.binding || ''}`,
    );
  }
});

test('cloud_power_request forwards pause and resume plans to POST /api/hub/plans without resource ids', async () => {
  const seen = [];
  const planBody = {
    plan: {
      id: 'p-1',
      n: 1,
      actionId: 'cloud-power-pause',
      state: 'open',
      planHash: 'sha256:abc',
      envelope: { targets: { covered: { resumeRoute: { kind: 'schedule' } } } },
    },
  };
  const deps = {
    controlApiBase: 'https://control.example.test',
    env: ON_ENV,
    fetchImpl: async (url, init = {}) => {
      seen.push({
        url: String(url),
        method: init.method,
        headers: init.headers,
        body: JSON.parse(init.body),
      });
      return { ok: true, status: 201, text: async () => JSON.stringify(planBody) };
    },
  };

  const agentOut = await callTool(
    'cloud_power_request',
    {
      operation: 'pause',
      reason: 'weekend pause',
      resumeRoute: 'schedule',
      threadRef: 'mattermost:root-1',
    },
    { principal: hubAgent(), controlToken: 'agent-token' },
    deps,
  );
  assert.deepEqual(agentOut, planBody);

  await callTool(
    'cloud_power_request',
    { operation: 'resume', reason: 'morning start', cardId: 'card-1' },
    {
      principal: restrictedAssistant(['assistant:cloud-power-request']),
      controlToken: 'assistant-token',
    },
    deps,
  );

  assert.equal(seen.length, 2);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, 'https://control.example.test/api/hub/plans');
  assert.equal(seen[0].headers.authorization, 'Bearer agent-token');
  assert.deepEqual(seen[0].body, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'weekend pause',
    resumeRoute: 'schedule',
    threadRef: 'mattermost:root-1',
  });
  assert.equal(seen[1].method, 'POST');
  assert.equal(seen[1].url, 'https://control.example.test/api/hub/plans');
  assert.equal(seen[1].headers.authorization, 'Bearer assistant-token');
  assert.deepEqual(seen[1].body, {
    actionId: 'cloud-power-resume',
    params: {},
    why: 'morning start',
    cardId: 'card-1',
  });
});

test('cloud_power_request rejects foreign target keys, bad params, and unauthorized callers before calling Control API', async () => {
  const deps = neverFetchDeps();
  const auth = { principal: hubAgent(), controlToken: 'agent-token' };

  // Foreign targets and disallowed control fields.
  for (const [key, value] of [
    ['resourceId', '/subscriptions/0/resourceGroups/rg/providers/x/y/z'],
    ['resource_id', '/subscriptions/0/resourceGroups/rg/providers/x/y/z'],
    ['installationId', 'other-install'],
    ['installation_id', 'other-install'],
    ['target', 'other-install'],
    ['targets', {}],
    ['subscriptionId', '00000000-0000-0000-0000-000000000001'],
    ['resourceGroup', 'rg-other'],
    ['projectId', 'other-project'],
    ['clusterId', 'cluster-1'],
    ['databaseId', 'db-1'],
    ['slug', 'acme'],
    ['tenant', 'acme'],
    ['tenantId', 'acme'],
    ['hub', 'other-hub'],
    ['actionId', 'aks-rollout-restart'],
    ['params', {}],
    ['approve', true],
    ['autoRun', true],
    ['unknownKey', 'x'],
  ]) {
    await assert.rejects(
      () =>
        callTool(
          'cloud_power_request',
          { operation: 'pause', reason: 'test', [key]: value },
          auth,
          deps,
        ),
      (err) => err.code === 'invalid_params',
      `must reject ${key}`,
    );
  }

  // Bad operation, reason, and resumeRoute.
  for (const bad of [
    { operation: 'delete', reason: 'no' },
    { operation: 'stop', reason: 'no' },
    { reason: 'missing op' },
    { operation: 'pause', reason: '' },
    { operation: 'pause', reason: '   ' },
    { operation: 'pause', reason: 'a'.repeat(1001) },
    { operation: 'pause', reason: 'ok', resumeRoute: 'never' },
  ]) {
    await assert.rejects(
      () => callTool('cloud_power_request', bad, auth, deps),
      (err) => err.code === 'invalid_params',
    );
  }

  // Flag off refuses even hub-admin.
  await assert.rejects(
    () =>
      callTool(
        'cloud_power_request',
        { operation: 'pause', reason: 'ok' },
        { principal: hubAdmin(), controlToken: 'tok' },
        neverFetchDeps({}),
      ),
    (err) => err.code === 'forbidden',
  );

  // Unauthorized principals refused before fetch.
  for (const principal of [
    spokeAgent(),
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    { kind: 'human', role: 'hub-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    hubAgent({ binding: 'tenant:acme' }),
    hubAgent({ slug: 'acme' }),
    pollerAssistant(),
    restrictedAssistant(['assistant:plans-write']),
    { kind: 'observer', role: 'hub-observer', binding: 'hub', scopes: ['fleet:read'] },
    { kind: 'service-account', binding: 'hub', scopes: [] },
  ]) {
    await assert.rejects(
      () =>
        callTool(
          'cloud_power_request',
          { operation: 'pause', reason: 'ok' },
          { principal, controlToken: 'tok' },
          deps,
        ),
      (err) => err.code === 'forbidden',
      `expected forbidden for ${principal.kind}/${principal.role || ''}`,
    );
  }

  // hub-agent still refused on plan_record directly.
  await assert.rejects(
    () =>
      callTool('plan_record', { actionId: 'cloud-power-pause', params: {}, why: 'no' }, auth, deps),
    (err) => err.code === 'forbidden',
  );
});
