// Cloud power plans: preview, human approval, runner start, and reconciliation.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { CloudPowerRunner, nextWakeAt } from '../src/cloud/power-runner.js';
import { loadKitAssets } from '../src/hub-admin-policy.js';
import { HubAdminDirectory } from '../src/hub-admins.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';
import { CLOUD_POWER_ACTIONS } from '../src/plans-contract.js';

const WORKFLOW =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.Logic/workflows/logic-example-hibernation';
const CLUSTER =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.ContainerService/managedClusters/example';
const DATABASE =
  '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.DBforPostgreSQL/flexibleServers/example';
const SECRET = 'super-secret-callback';
const SUNDAY = Date.parse('2026-12-13T18:00:00.000Z');
const MONDAY_WAKE = '2026-12-14T08:00:00.000Z';

function jsonResponse(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => headers[String(name || '').toLowerCase()] || null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function armRun(run) {
  return {
    name: run.name,
    properties: {
      status: run.status,
      startTime: run.startTime,
      clientTrackingId: run.clientTrackingId,
      ...(run.errorCode ? { error: { code: run.errorCode } } : {}),
    },
  };
}

function member(resourceId, outcome, operation) {
  return {
    resourceId,
    operation,
    state: outcome === 'failed' ? 'Ready' : 'Stopped',
    verified: outcome !== 'failed',
    outcome,
    detail: outcome === 'failed' ? 'did not reach Stopped in 20 minutes' : '',
  };
}

function install({ schedule = 'workflow' } = {}) {
  const runs = new Map();
  const posts = [];
  const state = {
    pauseIds: [CLUSTER, DATABASE],
    resumeIds: [DATABASE, CLUSTER],
  };
  let seq = 0;

  const workflowBody = () => ({
    properties: {
      definition: {
        parameters: {
          pauseTargets: {
            defaultValue: state.pauseIds.map((id) => ({
              id,
              boundary: id.includes('managedClusters') ? 'aks' : 'db',
            })),
          },
          resumeTargets: {
            defaultValue: state.resumeIds.map((id) => ({
              id,
              boundary: id.includes('managedClusters') ? 'aks' : 'db',
            })),
          },
        },
      },
    },
  });

  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('listCallbackUrl')) {
      return jsonResponse(200, {
        value: `https://example.logic.azure.com/workflows/x/triggers/request/paths/invoke?sig=${SECRET}`,
      });
    }
    if (u.includes('logic.azure.com')) {
      const body = JSON.parse(opts.body);
      posts.push(body);
      seq += 1;
      const runName = `run-${seq}`;
      const tracking = `${body.planHash}-${body.operation}`;
      const prior = [...runs.values()].find(
        (run) => run.clientTrackingId === tracking && run.status !== 'Cancelled',
      );
      runs.set(runName, {
        name: runName,
        status: prior ? 'Cancelled' : 'Running',
        startTime: new Date(SUNDAY).toISOString(),
        clientTrackingId: tracking,
        errorCode: '',
        record: null,
      });
      return jsonResponse(202, {}, { 'x-ms-workflow-run-id': runName });
    }
    if (u.includes('blob.core.windows.net')) {
      const name = /results\/([^?]+)/.exec(u)?.[1];
      return jsonResponse(200, runs.get(name)?.record || {});
    }
    const path = new URL(u).pathname;
    if (path.includes('/actions/result')) {
      const name = decodeURIComponent(/\/runs\/([^/]+)\/actions\/result$/.exec(path)[1]);
      const run = runs.get(name);
      if (!run?.record) return jsonResponse(404, {});
      return jsonResponse(200, {
        properties: {
          outputsLink: {
            uri: `https://example.blob.core.windows.net/results/${name}?sig=${SECRET}`,
          },
        },
      });
    }
    if (/\/runs\/[^/]+$/.test(path)) {
      const name = decodeURIComponent(path.split('/').pop());
      const run = runs.get(name);
      if (!run) return jsonResponse(404, {});
      return jsonResponse(200, armRun(run));
    }
    if (path.endsWith('/runs')) {
      const filter = new URL(u).searchParams.get('$filter') || '';
      let list = [...runs.values()];
      const eq = /ClientTrackingId eq '([^']*)'/.exec(filter);
      if (eq) list = list.filter((run) => run.clientTrackingId === eq[1]);
      return jsonResponse(200, { value: list.map(armRun) });
    }
    if (path.endsWith('-resume')) {
      if (schedule === 'absent') return jsonResponse(404, {});
      if (schedule === 'forbidden') return jsonResponse(403, {});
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
    if (path.endsWith('/logic-example-hibernation')) return jsonResponse(200, workflowBody());
    return jsonResponse(404, {});
  };

  return { fetchImpl, posts, runs, state };
}

function runner(fake, nowMs) {
  return new CloudPowerRunner({
    workflowId: WORKFLOW,
    tokenSource: async () => 'token',
    fetchImpl: fake.fetchImpl,
    now: () => nowMs,
  });
}

function containsSecret(value) {
  return JSON.stringify(value, (_key, item) =>
    typeof item === 'function' ? undefined : item,
  ).includes(SECRET);
}

function policy(actions = {}) {
  return {
    valid: true,
    resolvedSha: 'cccc1111dddd2222eeee3333ffff4444aaaa5555',
    securityFloorVersion: 'v1',
    policy: {
      plans: { ttlSeconds: 3600 },
      actions: {
        allow: ['cloud-power-pause', 'cloud-power-resume'],
        auto_run: [],
        cooldownSeconds: 1800,
        targets: {},
        ...actions,
      },
      assistant_merge: { class_a: 'never', class_b: 'never', core: 'never' },
    },
  };
}

function assistant() {
  return {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    jti: 'jti-1',
    scopes: ['assistant:plans-write', 'assistant:plans-read'],
    session: {
      rowId: 'row-1',
      threadId: 'mattermost:root-1',
      cardId: '',
      responder: 'claude-code',
    },
  };
}

async function identities() {
  const directory = new HubAdminDirectory({
    baseUrl: 'https://kc.example.test',
    realm: 'hub',
    clientId: 'control-api-directory',
    clientSecret: 'kc-dir-val',
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/protocol/openid-connect/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'kc-dir-val', expires_in: 300 }),
        };
      }
      if (u.includes('/users/kc-admin-1/groups')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'g1', name: 'hub-admins', path: '/hub-admins' }],
        };
      }
      if (u.endsWith('/users/kc-admin-1')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: 'kc-admin-1', username: 'admin', enabled: true }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  const chatIdentities = new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });
  return chatIdentities;
}

function service({ power, nowRef, actions, auditEvents }) {
  return new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({ power }),
    resolvePolicy: async () => policy(actions),
    power,
    audit: {
      append: async (event) => {
        auditEvents.push(event);
      },
    },
    now: () => nowRef.value,
    hub: 'hub',
  });
}

test('weekday schedule names the next wake and does not promise an open-ended pause', () => {
  const wake = nextWakeAt(
    {
      timeZone: 'UTC',
      time: '08:00',
      weekDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    },
    SUNDAY,
  );
  assert.equal(wake, MONDAY_WAKE);
  assert.equal(
    nextWakeAt({ timeZone: 'Eastern Standard Time', time: '08:00', weekDays: ['Monday'] }, SUNDAY),
    null,
  );
});

test('preview covers the pause set, order, impact, charges, and resume route', async () => {
  const fake = install();
  const power = runner(fake, SUNDAY);
  const preview = await power.preview('pause');
  assert.equal(preview.installed, true);
  assert.deepEqual(
    preview.covered.pauseSet.map((item) => item.role),
    ['cluster', 'database'],
  );
  assert.equal(preview.covered.order, 'stop the cluster, then the databases');
  assert.ok(preview.covered.impact.length > 0);
  assert.ok(preview.covered.continuingCharges.length > 0);
  assert.equal(preview.covered.resumeRoute.kind, 'schedule');
  assert.equal(preview.covered.resumeRoute.wakeAt, MONDAY_WAKE);
  assert.doesNotMatch(preview.summary, /until an operator resumes/);
  assert.match(preview.summary, /2026-12-14T08:00:00.000Z/);
  const resume = await power.preview('resume');
  assert.equal(resume.covered.order, 'start the databases, then the cluster');
  assert.equal(containsSecret(preview), false);
  assert.equal(containsSecret(power), false);
});

test('a schedule inferred from runs also ends the pause at the next wake', async () => {
  const fake = install({ schedule: 'forbidden' });
  for (const day of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
    fake.runs.set(`sched-${day}`, {
      name: `sched-${day}`,
      status: 'Succeeded',
      startTime: `${day}T08:00:00.000Z`,
      clientTrackingId: `schedule-${day}-resume`,
      errorCode: '',
      record: null,
    });
  }
  const preview = await runner(fake, SUNDAY).preview('pause');
  assert.equal(preview.covered.resumeRoute.wakeAt, MONDAY_WAKE);
  assert.doesNotMatch(preview.summary, /until an operator resumes/);
});

test('no schedule says the pause lasts until an operator resumes', async () => {
  const fake = install({ schedule: 'absent' });
  const preview = await runner(fake, SUNDAY).preview('pause');
  assert.equal(preview.covered.resumeRoute.kind, 'operator');
  assert.match(preview.summary, /until an operator resumes/);
});

test('acceptance: approval, auto_run, stale hash, repeat, partial, unknown, policy, and no runner', async () => {
  const kit = loadKitAssets();
  const restricted = (kit.securityFloor.restricted_action_classes || [])
    .filter((entry) => entry.auto_run === 'never')
    .flatMap((entry) => entry.actions || []);
  assert.deepEqual(restricted, [...CLOUD_POWER_ACTIONS]);

  const fake = install();
  const nowRef = { value: SUNDAY };
  const auditEvents = [];
  const chatIdentities = await identities();
  const power = runner(fake, SUNDAY);
  const svc = new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({ power }),
    resolvePolicy: async () => policy(),
    chatIdentities,
    power,
    audit: { append: async (event) => auditEvents.push(event) },
    now: () => nowRef.value,
    hub: 'hub',
  });
  const who = assistant();

  await assert.rejects(
    svc.record(who, { actionId: 'cloud-power-pause', params: { resourceId: CLUSTER }, why: 'no' }),
    /not allowed/,
  );

  const refused = service({
    power,
    nowRef,
    actions: { allow: [] },
    auditEvents,
  });
  await assert.rejects(
    refused.record(who, { actionId: 'cloud-power-pause', params: {}, why: 'pause' }),
    /not allowed by resolved operator policy/,
  );

  const missing = service({ power: null, nowRef, auditEvents });
  await assert.rejects(
    missing.record(who, { actionId: 'cloud-power-pause', params: {}, why: 'pause' }),
    /no power runner is installed/,
  );

  const auto = service({
    power,
    nowRef,
    actions: { auto_run: ['cloud-power-pause'] },
    auditEvents,
  });
  const autoPlan = await auto.record(who, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'do not auto run',
  });
  assert.equal(autoPlan.state, 'open');
  assert.equal(autoPlan.authorizer, null);
  assert.equal((await auto.executePlan(autoPlan.id)).reason, 'invalid_state:open');

  const plan = await svc.record(who, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'pause for the night',
  });
  assert.equal(plan.state, 'open');
  assert.equal(plan.authorizer, null);
  assert.match(plan.envelope.display.effect, /2026-12-14T08:00:00.000Z/);
  assert.doesNotMatch(plan.envelope.display.effect, /until an operator resumes/);
  assert.equal(plan.envelope.targets.covered.resumeRoute.wakeAt, MONDAY_WAKE);
  assert.equal((await svc.executePlan(plan.id)).reason, 'invalid_state:open');
  assert.ok(auditEvents.some((event) => event.event === 'plan.recorded' && event.data.targetSet));

  const stored = svc.store.plans.get(plan.id);
  stored.envelope = { ...stored.envelope, display: { ...stored.envelope.display, why: 'changed' } };
  const stale = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-stale',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: 'approve plan 1',
    postedAt: nowRef.value + 1000,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'hash_mismatch');
  stored.envelope = plan.envelope;

  const approved = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-ok',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: 'approve plan 1',
    postedAt: nowRef.value + 1000,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.plan.authorizer, 'human:kc-admin-1');

  fake.state.pauseIds = [CLUSTER];
  const changed = await svc.executePlan(plan.id);
  assert.equal(changed.ok, true);
  assert.equal(changed.plan.state, 'failed');
  assert.equal(changed.plan.result.reason, 'stale_plan');
  assert.equal(fake.posts.length, 0);
  fake.state.pauseIds = [CLUSTER, DATABASE];

  const again = await svc.record(who, {
    actionId: 'cloud-power-pause',
    params: {},
    why: 'pause for the night',
  });
  assert.notEqual(again.planHash, plan.planHash);
  const ok = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-ok-2',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${again.n}`,
    postedAt: nowRef.value + 2000,
  });
  assert.equal(ok.ok, true);
  const started = await svc.executePlan(again.id);
  assert.equal(started.plan.state, 'unknown');
  assert.equal(started.plan.result.reason, 'runner_started');
  assert.equal(fake.posts.length, 1);
  assert.deepEqual(Object.keys(fake.posts[0]).sort(), ['operation', 'planHash', 'planId']);
  assert.equal(fake.posts[0].operation, 'pause');
  assert.equal(fake.posts[0].planId, again.id);
  assert.equal(JSON.stringify(fake.posts[0]).includes(CLUSTER), false);
  assert.equal(containsSecret(started.plan), false);
  assert.equal(containsSecret(auditEvents), false);

  const run = fake.runs.get('run-1');
  run.status = 'Succeeded';
  run.record = {
    planId: again.id,
    planHash: again.planHash,
    operation: 'pause',
    outcome: 'partial',
    members: [
      member(CLUSTER, 'succeeded', 'Microsoft.ContainerService/managedClusters/stop/action'),
      member(DATABASE, 'failed', 'Microsoft.DBforPostgreSQL/flexibleServers/stop/action'),
    ],
  };
  const partial = await svc.reconcileInstalledPower();
  assert.equal(partial.reconciled, 1);
  const closed = await svc.store.getPlan(again.id);
  assert.equal(closed.state, 'failed');
  assert.equal(closed.result.detail.outcome, 'partial');
  assert.equal(closed.result.detail.members.length, 2);
  assert.equal(closed.result.detail.providerOperations.length, 2);
  assert.ok(closed.result.detail.targetSet.length > 0);
  const reconciled = auditEvents.find((event) => event.event === 'plan.reconciled');
  assert.equal(reconciled.data.approver, 'kc-admin-1');
  assert.equal(reconciled.data.requester.includes('assistant'), true);

  const repeatEnvelope = again.envelope;
  const first = fake.runs.get('run-1');
  first.record.outcome = 'succeeded';
  first.record.members = [
    member(CLUSTER, 'succeeded', 'Microsoft.ContainerService/managedClusters/stop/action'),
    member(DATABASE, 'already-stopped', 'none'),
  ];
  const executor = createServerExecutors({ power })['cloud-power-pause'];
  const repeated = await executor.execute(repeatEnvelope);
  assert.equal(repeated.outcome, 'done');
  assert.equal(repeated.detail.repeat, true);
  assert.equal(repeated.reason, 'verified');
  assert.notEqual(repeated.reason, 'Cancelled');
  assert.equal(fake.runs.get('run-2').status, 'Cancelled');
  assert.equal(containsSecret(repeated), false);

  const unknownPlan = await svc.record(who, {
    actionId: 'cloud-power-resume',
    params: {},
    why: 'bring it back',
  });
  await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-resume',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${unknownPlan.n}`,
    postedAt: nowRef.value + 3000,
  });
  const resumeStarted = await svc.executePlan(unknownPlan.id);
  assert.equal(resumeStarted.plan.state, 'unknown');
  const resumeRun = [...fake.runs.values()].find(
    (item) => item.clientTrackingId === `${unknownPlan.planHash}-resume`,
  );
  resumeRun.status = 'Succeeded';
  resumeRun.record = {
    planId: unknownPlan.id,
    planHash: unknownPlan.planHash,
    operation: 'resume',
    outcome: 'succeeded',
    members: [
      member(DATABASE, 'succeeded', 'Microsoft.DBforPostgreSQL/flexibleServers/start/action'),
    ],
  };
  fake.runs.set('sched-monday', {
    name: 'sched-monday',
    status: 'Succeeded',
    startTime: MONDAY_WAKE,
    clientTrackingId: 'schedule-2026-12-14-resume',
    errorCode: '',
    record: {
      planId: 'schedule',
      planHash: 'schedule-2026-12-14',
      operation: 'resume',
      outcome: 'succeeded',
      runName: 'sched-monday',
      members: [
        member(CLUSTER, 'succeeded', 'Microsoft.ContainerService/managedClusters/start/action'),
      ],
    },
  });
  const observed = await svc.reconcileInstalledPower();
  assert.equal(observed.reconciled, 1);
  assert.equal(observed.observed, 1);
  assert.equal((await svc.store.getPlan(unknownPlan.id)).state, 'done');
  const scheduleEvent = auditEvents.find((event) => event.event === 'cloud-power.observed');
  assert.equal(scheduleEvent.actor, 'runner:schedule');
  assert.equal(scheduleEvent.data.approver, null);
  assert.equal(scheduleEvent.data.endedEarly, true);
  assert.equal(scheduleEvent.data.verifiedResult.outcome, 'succeeded');
  assert.equal(scheduleEvent.data.source, 'schedule');
  const plans = await svc.store.listPlans({ limit: 100 });
  assert.equal(
    plans.some((item) => item.planHash === 'schedule-2026-12-14'),
    false,
  );
  const second = await svc.reconcileInstalledPower();
  assert.equal(second.observed, 0);
  assert.equal(containsSecret(auditEvents), false);
  assert.equal(containsSecret(power), false);
});

test('a schedule resume with no plan is recorded and is not a failure', async () => {
  const fake = install({ schedule: 'absent' });
  fake.runs.set('sched-only', {
    name: 'sched-only',
    status: 'Succeeded',
    startTime: MONDAY_WAKE,
    clientTrackingId: 'schedule-2026-12-14-resume',
    errorCode: '',
    record: {
      planId: 'schedule',
      planHash: 'schedule-2026-12-14',
      operation: 'resume',
      outcome: 'succeeded',
      members: [
        member(CLUSTER, 'succeeded', 'Microsoft.ContainerService/managedClusters/start/action'),
      ],
    },
  });
  const auditEvents = [];
  const nowRef = { value: Date.parse(MONDAY_WAKE) + 60_000 };
  const svc = service({
    power: runner(fake, nowRef.value),
    nowRef,
    auditEvents,
  });
  const out = await svc.reconcileInstalledPower();
  assert.equal(out.observed, 1);
  assert.equal(out.reconciled, 0);
  assert.equal(auditEvents[0].event, 'cloud-power.observed');
  assert.equal(auditEvents[0].data.endedEarly, false);
  assert.notEqual(auditEvents[0].data.verifiedResult.outcome, 'failed');
  assert.equal((await svc.store.listPlans({ limit: 100 })).length, 0);
});
