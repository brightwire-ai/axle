import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import {
  MemorySpokeLifecycleStore,
  SpokeLifecycleDecisions,
} from '../src/spoke-lifecycle-decisions.js';
import { validateTenantInput } from '../src/tenants.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  subject: 'admin-1',
  client: 'pulse',
};
const OTHER_ADMIN = { ...HUB_ADMIN, email: 'reviewer@example.test', subject: 'admin-2' };
const HUB = { kind: 'hub' };
const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  email: 'spoke@example.test',
};

function commissionBody(overrides = {}) {
  return {
    direction: 'commission',
    source: 'api',
    spokeSlug: 'acme',
    spokeId: 'spoke-acme-1',
    reason: 'new spoke for example workload',
    expectedCosts: { monthlyUsd: 12 },
    affectedResources: ['namespace/spoke-acme'],
    checks: { access: 'hub admin group present', readiness: 'chart pins verified' },
    evidence: { review: 'review-1', pullRequest: 'pr-1' },
    idempotencyKey: 'create-acme-01',
    ...overrides,
  };
}

function decommissionBody(overrides = {}) {
  return {
    direction: 'decommission',
    source: 'fleet',
    spokeSlug: 'acme',
    spokeId: 'spoke-acme-1',
    reason: 'spoke retired after migration',
    expectedCosts: { retentionUsd: 3 },
    affectedResources: ['namespace/spoke-acme'],
    checks: {
      backupVerification: 'backup restore checked',
      retention: '30 days',
      dependencies: 'none remaining',
      irreversibleSteps: 'namespace removal stays a separate operator step',
    },
    idempotencyKey: 'retire-acme-01',
    ...overrides,
  };
}

function setup({ enabled = true, executor } = {}) {
  const events = [];
  const tenants = {
    rows: [
      { slug: 'acme', status: 'active', source: 'api' },
      {
        slug: 'retired',
        status: 'decommissioned',
        source: 'fleet',
        updatedAt: '2026-12-31T00:00:00.000Z',
        budgets: { monthlyUsd: 9 },
        telemetryOptInUpdatedBy: 'human:ops@example.test',
      },
    ],
    async list({ includeRetired = false } = {}) {
      return this.rows.filter((row) => includeRetired || row.status !== 'decommissioned');
    },
  };
  const svc = new SpokeLifecycleDecisions({
    store: new MemorySpokeLifecycleStore(),
    audit: {
      append: async (event) => {
        events.push(event);
      },
    },
    tenants,
    enabled,
    hubSlug: 'hub',
    executor,
  });
  return { svc, events, tenants };
}

test('feature off hides lifecycle routes', async () => {
  const { svc } = setup({ enabled: false });
  await assert.rejects(
    () => svc.list(HUB_ADMIN),
    (err) => err.status === 404,
  );
  await assert.rejects(
    () => svc.create(HUB, commissionBody()),
    (err) => err.status === 404,
  );
});

test('validateTenantInput keeps an unknown status when the lifecycle flag is off', () => {
  assert.equal(validateTenantInput({ slug: 'acme' }).status, 'active');
  assert.equal(validateTenantInput({ slug: 'acme', status: 'retired' }).status, 'retired');
});

test('validateTenantInput refuses an unknown status when the lifecycle flag is on', () => {
  assert.equal(
    validateTenantInput(
      { slug: 'acme', status: 'decommissioned' },
      { enforceStatusAllowlist: true },
    ).status,
    'decommissioned',
  );
  assert.throws(
    () =>
      validateTenantInput({ slug: 'acme', status: 'retired' }, { enforceStatusAllowlist: true }),
    /invalid status/,
  );
});

test('hub-admin role routes admit lifecycle paths and refuse other humans', () => {
  assert.doesNotThrow(() =>
    requireHumanRoute(HUB_ADMIN, 'POST', '/api/hub/spoke-lifecycle/decisions/:id/decide'),
  );
  assert.throws(
    () => requireHumanRoute(SPOKE_ADMIN, 'GET', '/api/hub/spoke-lifecycle/decisions'),
    /human principal not accepted/,
  );
});

test('commission and decommission decisions record plan hash, checks, and audit', async () => {
  const { svc, events } = setup();
  const commission = await svc.create(HUB, commissionBody());
  const decommission = await svc.create(HUB, decommissionBody());
  assert.equal(commission.status, 'pending');
  assert.equal(commission.direction, 'commission');
  assert.equal(commission.checks.access, 'hub admin group present');
  assert.equal(decommission.checks.backupVerification, 'backup restore checked');
  assert.equal(decommission.source, 'fleet');
  assert.match(commission.planHash, /^[a-f0-9]{64}$/);
  assert.equal(events.filter((e) => e.event === 'spoke.lifecycle.requested').length, 2);
});

test('API-only spokes can be filed and retired spokes stay in history', async () => {
  const { svc } = setup();
  await svc.create(HUB, commissionBody({ source: 'api', idempotencyKey: 'create-api-01' }));
  const listed = await svc.list(HUB_ADMIN, { history: true });
  assert.equal(listed.decisions[0].source, 'api');
  assert.deepEqual(
    listed.retired.map((row) => row.slug),
    ['retired'],
  );
  assert.deepEqual(Object.keys(listed.retired[0]).sort(), [
    'decisionIds',
    'slug',
    'status',
    'updatedAt',
  ]);
  assert.equal(listed.retired[0].updatedAt, '2026-12-31T00:00:00.000Z');
  assert.equal('budgets' in listed.retired[0], false);
  assert.equal('telemetryOptInUpdatedBy' in listed.retired[0], false);
  const active = await svc.tenants.list();
  assert.equal(
    active.some((row) => row.slug === 'retired'),
    false,
  );
});

test('unauthorized, self, stale, and duplicate decisions are refused', async () => {
  const { svc } = setup();
  const row = await svc.create(OTHER_ADMIN, commissionBody({ idempotencyKey: 'create-self-01' }));
  await assert.rejects(
    () => svc.decide(HUB, row.id, {}),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => svc.decide(SPOKE_ADMIN, row.id, {}),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      svc.decide(OTHER_ADMIN, row.id, {
        decision: 'approve',
        planHash: row.planHash,
        idempotencyKey: 'decide-self-01',
      }),
    /requester cannot approve/,
  );
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'approve',
        planHash: 'a'.repeat(64),
        idempotencyKey: 'decide-stale-01',
      }),
    /plan hash does not match/,
  );
  const approved = await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-ok-01',
  });
  assert.equal(approved.status, 'approved');
  const replay = await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-ok-01',
  });
  assert.equal(replay.status, 'approved');
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'approve',
        planHash: row.planHash,
        idempotencyKey: 'decide-dup-02',
      }),
    /already recorded/,
  );
});

test('approval does not change tenant status; a plan change invalidates it', async () => {
  const { svc, tenants } = setup();
  const row = await svc.create(HUB, decommissionBody());
  await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-dec-01',
  });
  assert.equal(tenants.rows.find((t) => t.slug === 'acme').status, 'active');
  const revised = await svc.revisePlan(HUB, row.id, {
    reason: 'scope changed after review',
    checks: {
      backupVerification: 'backup restore checked',
      retention: '90 days',
      dependencies: 'none remaining',
      irreversibleSteps: 'namespace removal stays a separate operator step',
    },
  });
  assert.equal(revised.status, 'pending');
  assert.notEqual(revised.planHash, row.planHash);
  await assert.rejects(
    () =>
      svc.execute(HUB_ADMIN, row.id, {
        idempotencyKey: 'exec-stale-01',
      }),
    /requires an approved decision/,
  );
});

test('failed execution after approval can retry without duplicating verified work', async () => {
  let calls = 0;
  const { svc, events } = setup({
    executor: async () => {
      calls += 1;
      if (calls === 1) return { ok: false, reason: 'backup check failed' };
      return { ok: true };
    },
  });
  const row = await svc.create(HUB, commissionBody({ idempotencyKey: 'create-exec-01' }));
  await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-exec-01',
  });
  const blocked = await svc.execute(HUB_ADMIN, row.id, { idempotencyKey: 'exec-01-aaaa' });
  assert.equal(blocked.status, 'blocked');
  const verified = await svc.execute(HUB_ADMIN, row.id, { idempotencyKey: 'exec-01-aaaa' });
  assert.equal(verified.status, 'verified');
  const again = await svc.execute(HUB_ADMIN, row.id, { idempotencyKey: 'exec-01-aaaa' });
  assert.equal(again.status, 'verified');
  assert.equal(calls, 2);
  assert.equal(events.filter((e) => e.event === 'spoke.lifecycle.execution_verified').length, 1);
});

test('duplicate create with the same idempotency key writes one request', async () => {
  const { svc, events } = setup();
  const first = await svc.create(HUB, commissionBody());
  const second = await svc.create(HUB, commissionBody());
  assert.equal(first.id, second.id);
  assert.equal(events.filter((e) => e.event === 'spoke.lifecycle.requested').length, 1);
});

test('a plan revision between read and write returns 409', async () => {
  const store = new MemorySpokeLifecycleStore();
  const originalUpdate = store.update.bind(store);
  store.update = async (id, patch, expected) => {
    const row = store.rows.get(id);
    if (row) {
      row.planHash = 'b'.repeat(64);
      row.planRevision += 1;
      row.status = 'pending';
    }
    return originalUpdate(id, patch, expected);
  };
  const svc = new SpokeLifecycleDecisions({
    store,
    audit: { append: async () => {} },
    enabled: true,
    hubSlug: 'hub',
  });
  const row = await svc.create(HUB, commissionBody({ idempotencyKey: 'create-race-01' }));
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'approve',
        planHash: row.planHash,
        idempotencyKey: 'decide-race-01',
      }),
    (err) => err.status === 409,
  );
});

test('replaying a decide call succeeds only for an identical decision and plan hash', async () => {
  const { svc } = setup();
  const row = await svc.create(HUB, commissionBody({ idempotencyKey: 'create-replay-01' }));
  const approved = await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-replay-01',
  });
  assert.equal(approved.status, 'approved');
  const replay = await svc.decide(HUB_ADMIN, row.id, {
    decision: 'approve',
    planHash: row.planHash,
    idempotencyKey: 'decide-replay-01',
  });
  assert.equal(replay.status, 'approved');
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'decline',
        planHash: row.planHash,
        reason: 'changed mind',
        idempotencyKey: 'decide-replay-01',
      }),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'approve',
        planHash: 'c'.repeat(64),
        idempotencyKey: 'decide-replay-01',
      }),
    (err) => err.status === 409,
  );
});

test('decline and request-changes require a reason and stay separate from execution', async () => {
  const { svc } = setup();
  const row = await svc.create(HUB, commissionBody({ idempotencyKey: 'create-dec-02' }));
  await assert.rejects(
    () =>
      svc.decide(HUB_ADMIN, row.id, {
        decision: 'decline',
        planHash: row.planHash,
        idempotencyKey: 'decline-01aa',
      }),
    /reason is required/,
  );
  const declined = await svc.decide(HUB_ADMIN, row.id, {
    decision: 'decline',
    planHash: row.planHash,
    reason: 'readiness checks incomplete',
    idempotencyKey: 'decline-01aa',
  });
  assert.equal(declined.status, 'declined');
  await assert.rejects(
    () => svc.execute(HUB_ADMIN, row.id, { idempotencyKey: 'exec-declined' }),
    /requires an approved decision/,
  );
});
