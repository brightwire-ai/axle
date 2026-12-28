import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callTool, RUNNERS_REFUSALS_TOOL, toolCatalog } from '../src/edge.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  scopes: ['fleet:read', 'releases:read'],
};

const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  scopes: ['assistant:policy-read', 'releases:read'],
};

const POLLER_ASSISTANT = {
  kind: 'assistant',
  tier: 'poller',
  role: 'hub-admin-assistant',
  binding: 'hub',
  scopes: ['mentions:wait'],
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:example',
  scopes: ['tenants:read'],
};

const OBSERVER = {
  kind: 'observer',
  binding: 'hub',
  scopes: ['releases:read', 'tenants:read'],
};

test('runners_refusals is advertised to hub-admin and restricted assistant sessions only', () => {
  const hubTools = toolCatalog({}, HUB_ADMIN).map((t) => t.name);
  assert.ok(hubTools.includes(RUNNERS_REFUSALS_TOOL));

  const assistantTools = toolCatalog({}, RESTRICTED_ASSISTANT).map((t) => t.name);
  assert.ok(assistantTools.includes(RUNNERS_REFUSALS_TOOL));

  const pollerTools = toolCatalog({}, POLLER_ASSISTANT).map((t) => t.name);
  assert.ok(!pollerTools.includes(RUNNERS_REFUSALS_TOOL));

  const spokeTools = toolCatalog({}, SPOKE_ADMIN).map((t) => t.name);
  assert.ok(!spokeTools.includes(RUNNERS_REFUSALS_TOOL));

  const observerTools = toolCatalog({}, OBSERVER).map((t) => t.name);
  assert.ok(!observerTools.includes(RUNNERS_REFUSALS_TOOL));
});

test('runners_refusals forwards optional missingCapability and since filters to GET /api/runners/refusals', async () => {
  const seen = [];
  const deps = {
    env: {},
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            totalRefusals: 5,
            tenantCount: 2,
            acceptedBuildsCount: 20,
            anyThresholdMet: true,
            appsModuleThresholdMet: true,
            byCapability: [
              { missingCapability: 'stored-input', totalCount: 5, thresholdMet: true },
            ],
          }),
      };
    },
  };

  const out = await callTool(
    RUNNERS_REFUSALS_TOOL,
    { missingCapability: 'stored-input', since: '2026-12-01T00:00:00Z' },
    { principal: RESTRICTED_ASSISTANT, controlToken: 'tok-assistant' },
    deps,
  );
  assert.equal(out.totalRefusals, 5);
  assert.equal(out.appsModuleThresholdMet, true);
  assert.equal(seen.length, 1);
  assert.equal(
    seen[0].url,
    'http://control.internal/api/runners/refusals?missingCapability=stored-input&since=2026-12-01T00%3A00%3A00Z',
  );
  assert.equal(seen[0].auth, 'Bearer tok-assistant');

  // Empty args work cleanly with no query string.
  await callTool(
    RUNNERS_REFUSALS_TOOL,
    {},
    { principal: HUB_ADMIN, controlToken: 'tok-admin' },
    deps,
  );
  assert.equal(seen[1].url, 'http://control.internal/api/runners/refusals');

  // Unexpected arguments fail closed as invalid_params.
  await assert.rejects(
    callTool(
      RUNNERS_REFUSALS_TOOL,
      { bogus: true },
      { principal: HUB_ADMIN, controlToken: 'tok-admin' },
      deps,
    ),
    (e) => e.code === 'invalid_params' && /unexpected argument/.test(e.message),
  );

  // Spoke admin and poller assistant are refused locally.
  await assert.rejects(
    callTool(
      RUNNERS_REFUSALS_TOOL,
      {},
      { principal: SPOKE_ADMIN, controlToken: 'tok-spoke' },
      deps,
    ),
    /hub-admin/,
  );
  await assert.rejects(
    callTool(
      RUNNERS_REFUSALS_TOOL,
      {},
      { principal: POLLER_ASSISTANT, controlToken: 'tok-poller' },
      deps,
    ),
    /assistant principal cannot call runners_refusals/,
  );
});
