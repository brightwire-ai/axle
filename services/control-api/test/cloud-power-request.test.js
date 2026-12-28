// Cloud power request authorization: hub admin assistant and hub-agent (D2) can record
// cloud-power-pause and cloud-power-resume plans only; neither can approve; spoke tokens
// and foreign targets are refused.

import assert from 'node:assert/strict';
import test from 'node:test';

import { buildRouter, requireAssistantRoute, requireHumanRoute } from '../src/app.js';
import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { CloudPowerRunner } from '../src/cloud/power-runner.js';
import { HubAdminDirectory } from '../src/hub-admins.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';
import {
  ASSISTANT_POLLER_SCOPES,
  ASSISTANT_RESTRICTED_SCOPES,
  scopesForRole,
} from '../src/scopes.js';

const WORKFLOW =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Logic/workflows/logic-example-hibernation';
const CLUSTER =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.ContainerService/managedClusters/example';
const DATABASE =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.DBforPostgreSQL/flexibleServers/example';
const SUNDAY = Date.parse('2026-12-13T18:00:00.000Z');

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function makePowerRunner({ withSchedule = true } = {}) {
  const fetchImpl = async (url) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('-resume')) {
      if (!withSchedule) return jsonResponse(404, {});
      return jsonResponse(200, {
        properties: {
          definition: {
            triggers: {
              recurrence: {
                type: 'Recurrence',
                recurrence: {
                  frequency: 'Week',
                  timeZone: 'UTC',
                  schedule: {
                    hours: [8],
                    minutes: [0],
                    weekDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
                  },
                },
              },
            },
          },
        },
      });
    }
    if (path.endsWith('/logic-example-hibernation')) {
      return jsonResponse(200, {
        properties: {
          definition: {
            parameters: {
              pauseTargets: {
                defaultValue: [
                  { id: CLUSTER, boundary: 'aks' },
                  { id: DATABASE, boundary: 'db' },
                ],
              },
              resumeTargets: {
                defaultValue: [
                  { id: DATABASE, boundary: 'db' },
                  { id: CLUSTER, boundary: 'aks' },
                ],
              },
            },
          },
        },
      });
    }
    return jsonResponse(404, {});
  };
  return new CloudPowerRunner({
    workflowId: WORKFLOW,
    tokenSource: async () => 'token',
    fetchImpl,
    now: () => SUNDAY,
  });
}

function makePolicy(actions = {}) {
  return {
    valid: true,
    resolvedSha: 'cccc1111dddd2222eeee3333ffff4444aaaa5555',
    securityFloorVersion: 'v1',
    policy: {
      plans: { ttlSeconds: 3600 },
      actions: {
        allow: ['cloud-power-pause', 'cloud-power-resume', 'aks-rollout-restart'],
        auto_run: [],
        cooldownSeconds: 1800,
        targets: {
          'aks-rollout-restart': { namespaces: ['tenant-acme'], exclude: [] },
        },
        ...actions,
      },
      assistant_merge: { class_a: 'never', class_b: 'never', core: 'never' },
    },
  };
}

async function makeChatIdentities() {
  const directory = new HubAdminDirectory({
    baseUrl: 'https://kc.example.test',
    realm: 'hub',
    clientId: 'control-api-directory',
    clientSecret: 'kc-dir-val',
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/protocol/openid-connect/token')) {
        return jsonResponse(200, { access_token: 'kc-dir-val', expires_in: 300 });
      }
      if (u.includes('/users/kc-admin-1/groups')) {
        return jsonResponse(200, [{ id: 'g1', name: 'hub-admins', path: '/hub-admins' }]);
      }
      if (u.endsWith('/users/kc-admin-1')) {
        return jsonResponse(200, { id: 'kc-admin-1', username: 'admin', enabled: true });
      }
      if (u.includes('/users/kc-agent-1/groups')) {
        return jsonResponse(200, []);
      }
      if (u.endsWith('/users/kc-agent-1')) {
        return jsonResponse(200, { id: 'kc-agent-1', username: 'hub-agent', enabled: true });
      }
      return jsonResponse(404, {});
    },
  });
  const chatIdentities = new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory,
    realm: 'hub',
    mattermostUser: async (id) => {
      if (id === 'mmadmin1111') {
        return {
          id,
          auth_service: 'openid',
          auth_data: 'kc-admin-1',
          delete_at: 0,
          is_bot: false,
        };
      }
      return {
        id,
        auth_service: 'openid',
        auth_data: 'kc-agent-1',
        delete_at: 0,
        is_bot: true,
      };
    },
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });
  return chatIdentities;
}

function makeService({ actions = {}, withSchedule = true, chatIdentities = null } = {}) {
  const power = makePowerRunner({ withSchedule });
  const kube = {
    getDeployment: async (ns, name) => ({
      metadata: { uid: `uid-${ns}-${name}` },
      status: { availableReplicas: 1 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
  };
  const auditEvents = [];
  const svc = new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({ kube, power }),
    resolvePolicy: async () => makePolicy(actions),
    chatIdentities,
    power,
    audit: { append: async (event) => auditEvents.push(event) },
    now: () => SUNDAY,
    hub: 'hub',
  });
  return { svc, auditEvents };
}

function restrictedAssistant(scopes = [...ASSISTANT_RESTRICTED_SCOPES]) {
  return {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    jti: 'jti-1',
    scopes,
    session: {
      rowId: 'row-1',
      threadId: 'mattermost:root-1',
      cardId: '',
      responder: 'claude-code',
    },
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

test('assistant:cloud-power-request is explicit on restricted assistant and absent from poller and hub-agent roles', () => {
  assert.ok(ASSISTANT_RESTRICTED_SCOPES.includes('assistant:cloud-power-request'));
  assert.ok(!ASSISTANT_POLLER_SCOPES.includes('assistant:cloud-power-request'));
  assert.ok(!scopesForRole('admin').includes('assistant:cloud-power-request'));
  assert.ok(!scopesForRole('reliability').includes('assistant:cloud-power-request'));
});

test('restricted assistant with explicit assistant:cloud-power-request can record cloud power plans only and cannot approve', async () => {
  const chatIdentities = await makeChatIdentities();
  const { svc } = makeService({ chatIdentities });
  const assistant = restrictedAssistant(['assistant:cloud-power-request']);

  const pausePlan = await svc.record(assistant, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'weekend pause',
  });
  assert.equal(pausePlan.state, 'open');
  assert.equal(pausePlan.actionId, 'cloud-power-pause');
  assert.equal(pausePlan.authorizer, null);

  const resumePlan = await svc.record(assistant, {
    actionId: 'cloud-power-resume',
    params: {},
    why: 'morning resume',
  });
  assert.equal(resumePlan.state, 'open');
  assert.equal(resumePlan.actionId, 'cloud-power-resume');
  assert.equal(resumePlan.authorizer, null);

  // Explicit cloud-power-request scope does NOT unlock non-cloud-power actions or list/get/close.
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-acme', deployment: 'gateway' },
      why: 'must be refused',
    }),
    (err) => err.status === 403,
  );
  await assert.rejects(svc.list(assistant, {}), (err) => err.status === 403);
  await assert.rejects(svc.get(assistant, pausePlan.id), (err) => err.status === 403);
  await assert.rejects(
    svc.close(assistant, { planId: pausePlan.id, reason: 'no' }),
    (err) => err.status === 403,
  );

  // Assistant cannot approve via chat approval path.
  const denied = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-assistant-approve',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'assistant-bot',
    text: `approve plan ${pausePlan.n}`,
    postedAt: SUNDAY + 1000,
  });
  assert.equal(denied.ok, false);
  assert.equal((await svc.store.getPlan(pausePlan.id)).state, 'open');

  // Legacy assistant:plans-write continues to work for cloud power plans.
  const plansWriteOnly = restrictedAssistant(['assistant:plans-write', 'assistant:plans-read']);
  const legacy = await svc.record(plansWriteOnly, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'legacy scope',
  });
  assert.equal(legacy.state, 'open');
});

test('hub-agent can record cloud-power-pause and cloud-power-resume only, cannot approve, and is refused for every other actionId (D2)', async () => {
  const chatIdentities = await makeChatIdentities();
  const { svc } = makeService({ chatIdentities });
  const agent = hubAgent();

  const pausePlan = await svc.record(agent, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'idle overnight',
    threadRef: 'mattermost:root-1',
  });
  assert.equal(pausePlan.state, 'open');
  assert.equal(pausePlan.actionId, 'cloud-power-pause');
  assert.equal(pausePlan.requester, 'hub-agent:ops-reliability');
  assert.equal(pausePlan.authorizer, null);

  const resumePlan = await svc.record(agent, {
    actionId: 'cloud-power-resume',
    params: {},
    why: 'business hours',
    threadRef: 'mattermost:root-1',
  });
  assert.equal(resumePlan.state, 'open');
  assert.equal(resumePlan.actionId, 'cloud-power-resume');
  assert.equal(resumePlan.authorizer, null);

  // Refused (403) for every other actionId, including unknown ids.
  for (const actionId of [
    'aks-rollout-restart',
    'gke-rollout-restart',
    'argocd-hard-refresh',
    'force-sync',
    'argocd-sync',
    'merge-pr',
    'fleet-adopt-release',
    'nonexistent-action',
  ]) {
    await assert.rejects(
      svc.record(agent, {
        actionId,
        params: {},
        why: 'must be refused',
        threadRef: 'mattermost:root-1',
      }),
      (err) => err.status === 403,
      `hub-agent must be refused for ${actionId}`,
    );
  }

  // Refused (403) for list, get, close, and audit backlog.
  await assert.rejects(svc.list(agent, {}), (err) => err.status === 403);
  await assert.rejects(svc.get(agent, pausePlan.id), (err) => err.status === 403);
  await assert.rejects(
    svc.close(agent, { planId: pausePlan.id, reason: 'no' }),
    (err) => err.status === 403,
  );
  await assert.rejects(svc.auditOutboxStats(agent), (err) => err.status === 403);

  // Hub agent cannot approve.
  const denied = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-agent-approve',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mm-hub-agent',
    text: `approve plan ${pausePlan.n}`,
    postedAt: SUNDAY + 1000,
  });
  assert.equal(denied.ok, false);
  assert.equal((await svc.store.getPlan(pausePlan.id)).state, 'open');

  // Policy default-off still refuses hub-agent.
  const { svc: offSvc } = makeService({ actions: { allow: [] } });
  await assert.rejects(
    offSvc.record(agent, {
      actionId: 'cloud-power-pause',
      params: {},
      why: 'policy off',
      threadRef: 'mattermost:root-1',
    }),
    (err) => err.status === 403 && /not allowed by resolved operator policy/.test(err.message),
  );
});

test('spoke tokens, spoke admins, tenant-bound principals, poller, observer, and service accounts are refused (403)', async () => {
  const { svc } = makeService();
  const body = {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'must be refused',
    threadRef: 'mattermost:root-1',
  };
  const refusedPrincipals = [
    { kind: 'tenant', slug: 'acme', scopes: [] },
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    { kind: 'human', role: 'spoke-user', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    { kind: 'human', role: 'hub-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
    hubAgent({ binding: 'tenant:acme' }),
    hubAgent({ slug: 'acme' }),
    {
      kind: 'assistant',
      tier: 'poller',
      role: 'hub-admin-assistant',
      binding: 'hub',
      scopes: [...ASSISTANT_POLLER_SCOPES],
    },
    { kind: 'observer', role: 'hub-observer', binding: 'hub', scopes: ['fleet:read'] },
    { kind: 'partner-telemetry', binding: 'hub', scopes: ['telemetry:read'] },
    { kind: 'service-account', binding: 'hub', scopes: [] },
  ];
  for (const principal of refusedPrincipals) {
    await assert.rejects(
      svc.record(principal, body),
      (err) => err.status === 403,
      `expected 403 for ${principal.kind}/${principal.role || ''}/${principal.binding || ''}/${principal.slug || ''}`,
    );
  }
});

test('foreign targets and invalid or mismatched resumeRoute are refused', async () => {
  const { svc } = makeService({ withSchedule: true });
  const agent = hubAgent();
  const forbiddenKeys = [
    ['resourceId', CLUSTER],
    ['resource_id', CLUSTER],
    ['installationId', 'other-install'],
    ['installation_id', 'other-install'],
    ['target', 'other-install'],
    ['targets', { resourceId: CLUSTER }],
    ['subscriptionId', '00000000-0000-0000-0000-000000000001'],
    ['resourceGroup', 'rg-other'],
    ['projectId', 'other-project'],
    ['clusterId', CLUSTER],
    ['databaseId', DATABASE],
    ['slug', 'acme'],
    ['tenant', 'acme'],
    ['tenantId', 'acme'],
    ['hub', 'other-hub'],
  ];
  for (const [key, value] of forbiddenKeys) {
    await assert.rejects(
      svc.record(agent, {
        actionId: 'cloud-power-pause',
        params: {},
        why: 'no foreign target',
        threadRef: 'mattermost:root-1',
        [key]: value,
      }),
      (err) => err.status === 400 && /not allowed/.test(err.message),
      `top-level ${key} must be refused 400`,
    );
    await assert.rejects(
      svc.record(agent, {
        actionId: 'cloud-power-pause',
        params: { [key]: value },
        why: 'no foreign param',
        threadRef: 'mattermost:root-1',
      }),
      (err) => err.status === 400 && /not allowed/.test(err.message),
      `params.${key} must be refused 400`,
    );
  }

  await assert.rejects(
    svc.record(agent, {
      actionId: 'cloud-power-pause',
      params: {},
      why: 'bad route',
      threadRef: 'mattermost:root-1',
      resumeRoute: 'never',
    }),
    (err) => err.status === 400 && /resumeRoute/.test(err.message),
  );

  // Runner has a weekday schedule -> claiming 'operator' is refused (409).
  await assert.rejects(
    svc.record(agent, {
      actionId: 'cloud-power-pause',
      params: {},
      why: 'wrong route',
      threadRef: 'mattermost:root-1',
      resumeRoute: 'operator',
    }),
    (err) => err.status === 409 && /resumeRoute/.test(err.message),
  );

  // Matching route succeeds and preserves the runner's authoritative resumeRoute.
  const ok = await svc.record(agent, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'right route',
    threadRef: 'mattermost:root-1',
    resumeRoute: 'schedule',
  });
  assert.equal(ok.state, 'open');
  assert.equal(ok.envelope.targets.covered.resumeRoute.kind, 'schedule');
});

test('POST /api/hub/plans enforces D2 and spoke refusal through buildRouter', async () => {
  const { svc } = makeService();
  const router = buildRouter({ plans: svc });
  const dispatch = async (principal, body) => {
    const match = router.match('POST', '/api/hub/plans');
    assert.ok(match?.route, 'POST /api/hub/plans route must exist');
    requireHumanRoute(principal, 'POST', match.route.pattern);
    requireAssistantRoute(principal, 'POST', match.route.pattern);
    return match.route.handlers[0]({
      principal,
      body,
      params: match.params,
      query: new URLSearchParams(),
      req: { headers: {} },
    });
  };

  const assistantOk = await dispatch(restrictedAssistant(['assistant:cloud-power-request']), {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'pause via route as assistant',
  });
  assert.equal(assistantOk.status, 201);
  assert.equal(assistantOk.body.plan.state, 'open');

  await assert.rejects(
    dispatch(
      {
        kind: 'assistant',
        tier: 'poller',
        role: 'hub-admin-assistant',
        binding: 'hub',
        scopes: [...ASSISTANT_POLLER_SCOPES],
      },
      { actionId: 'cloud-power-pause', params: {}, why: 'poller blocked' },
    ),
    (err) => err.status === 403,
  );

  const ok = await dispatch(hubAgent(), {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'pause via route',
    threadRef: 'mattermost:root-1',
  });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.plan.state, 'open');

  await assert.rejects(
    dispatch(hubAgent(), {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-acme', deployment: 'gateway' },
      why: 'blocked',
      threadRef: 'mattermost:root-1',
    }),
    (err) => err.status === 403,
  );

  await assert.rejects(
    dispatch(
      { kind: 'tenant', slug: 'acme', scopes: [] },
      { actionId: 'cloud-power-pause', params: {}, why: 'no', threadRef: 'mattermost:root-1' },
    ),
    (err) => err.status === 403,
  );

  await assert.rejects(
    dispatch(
      { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme', slug: 'acme', scopes: [] },
      { actionId: 'cloud-power-pause', params: {}, why: 'no', threadRef: 'mattermost:root-1' },
    ),
    (err) => err.status === 403,
  );

  await assert.rejects(
    dispatch(hubAgent(), {
      actionId: 'cloud-power-pause',
      params: {},
      why: 'foreign',
      threadRef: 'mattermost:root-1',
      resourceId: CLUSTER,
    }),
    (err) => err.status === 400,
  );
});
