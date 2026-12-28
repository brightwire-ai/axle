// AX6 MCP edge tests: plan_record, plan_list, plan_close advertisement and forwarding.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ASSISTANT_RESTRICTED_SCOPES } from '../../control-api/src/scopes.js';
import { callTool, toolCatalog } from '../src/edge.js';

function hubAdminPrincipal() {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'kc-admin-1',
    email: 'admin@example.test',
    scopes: ['fleet:read', 'mentions:read', 'mentions:ack'],
  };
}

function restrictedAssistantPrincipal() {
  return {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    scopes: [...ASSISTANT_RESTRICTED_SCOPES],
  };
}

function pollerAssistantPrincipal() {
  return {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    scopes: ['mentions:read', 'mentions:ack', 'assistant:policy-read'],
  };
}

test('AX6 plan tools are withheld by default and advertised to hub-admin and restricted assistant when MCP_AXLE_PLANS_ENABLED=true', () => {
  const offTools = toolCatalog({}, hubAdminPrincipal()).map((t) => t.name);
  assert.equal(offTools.includes('plan_record'), false);
  assert.equal(offTools.includes('plan_list'), false);
  assert.equal(offTools.includes('plan_close'), false);

  const onEnv = { MCP_AXLE_PLANS_ENABLED: 'true' };
  const adminTools = toolCatalog(onEnv, hubAdminPrincipal()).map((t) => t.name);
  assert.ok(adminTools.includes('plan_record'));
  assert.ok(adminTools.includes('plan_list'));
  assert.ok(adminTools.includes('plan_close'));

  const restrictedTools = toolCatalog(onEnv, restrictedAssistantPrincipal()).map((t) => t.name);
  assert.ok(restrictedTools.includes('plan_record'));
  assert.ok(restrictedTools.includes('plan_list'));
  assert.ok(restrictedTools.includes('plan_close'));

  // Poller tier does NOT have assistant:plans-read / write -> withheld!
  const pollerTools = toolCatalog(onEnv, pollerAssistantPrincipal()).map((t) => t.name);
  assert.equal(pollerTools.includes('plan_record'), false);
  assert.equal(pollerTools.includes('plan_list'), false);
  assert.equal(pollerTools.includes('plan_close'), false);
});

test('AX6 plan_record, plan_list, and plan_close forward to Control API /api/hub/plans', async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method || 'GET', body: init.body || null });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true, plan: { id: 'p-1', state: 'open' }, plans: [] }),
    };
  };
  const deps = {
    controlApiBase: 'https://control.example.test',
    env: { MCP_AXLE_PLANS_ENABLED: 'true' },
    fetchImpl,
  };
  const auth = { principal: restrictedAssistantPrincipal(), controlToken: 'test-token' };

  await callTool(
    'plan_record',
    {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-alpha', deployment: 'gateway' },
      why: 'restart stuck pod',
    },
    auth,
    deps,
  );
  await callTool('plan_list', { state: 'open', limit: 10 }, auth, deps);
  await callTool('plan_close', { planId: 'p-1', reason: 'superseded' }, auth, deps);

  assert.equal(seen.length, 3);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, 'https://control.example.test/api/hub/plans');
  assert.equal(seen[1].method, 'GET');
  assert.equal(seen[1].url, 'https://control.example.test/api/hub/plans?state=open&limit=10');
  assert.equal(seen[2].method, 'POST');
  assert.equal(seen[2].url, 'https://control.example.test/api/hub/plans/p-1/close');
});
