// AX8 Audit durability tests (PRD hub-admin-assistant-kit 9.12, A12):
// - Fail-closed DB transitions on `approved` and `running` (DB down -> rollback, zero execution).
// - Outbox audit export with visible backlog metric (`GET /api/hub/plans/audit-backlog` + stats).
// - Required fields on every record: requester, approver, authorizer, executor, outcome (incl.
//   denied & unknown), policySha, kitVersion, tier, planId, planHash.
// - Object store outage holds `audit_export` rows pending with visible backlog, then reconciles
//   cleanly once object store recovers.
// - Optional independent write-only audit sink with partial-failure tracking (primary not duplicated).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter, requireAssistantRoute, requireHumanRoute } from '../src/app.js';
import { AuditStream } from '../src/audit.js';
import { loadConfig } from '../src/config.js';
import {
  AmbiguousExecutionError,
  createIndependentAuditSink,
  formatAuditBacklogPrometheus,
  MemoryPlansStore,
  PlansService,
} from '../src/plans.js';

const ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'kc-admin-1',
  email: 'admin@example.test',
};

const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  role: 'hub-admin-assistant',
  binding: 'hub',
  client: 'axle-admin-example',
  subject: 'assistant:axle-admin-example',
  scopes: ['assistant:plans-read', 'assistant:plans-write'],
  jti: 'jti-ax8-1',
  session: { rowId: 'row-ax8', threadId: 'thread:mattermost:root-ax8', cardId: 'card-ax8' },
};

function makePolicy() {
  return {
    valid: true,
    resolvedSha: 'sha256:ax8policy0000000000000000000000000000000000000000000000000000001',
    securityFloorVersion: 'v1',
    policy: {
      plans: { ttlSeconds: 86400 },
      actions: {
        allow: ['aks-rollout-restart', 'argocd-hard-refresh'],
        auto_run: [],
        cooldownSeconds: 1800,
        targets: {
          'aks-rollout-restart': { namespaces: ['axle-hub'], exclude: ['kube-system'] },
          'argocd-hard-refresh': { apps: ['hub'] },
        },
      },
    },
  };
}

function makeFakeObjectStore() {
  const objects = new Map();
  let down = false;
  return {
    objects,
    setDown(v) {
      down = v;
    },
    async put(url, body, opts = {}) {
      if (down) {
        const err = new Error('object store unreachable');
        err.status = 503;
        throw err;
      }
      if (opts.ifNoneMatch && objects.has(url)) {
        const err = new Error('Precondition Failed');
        err.status = 412;
        throw err;
      }
      objects.set(url, String(body));
      return { url };
    },
  };
}

function makeFakeAuditPool() {
  const rows = new Map();
  return {
    rows,
    async query(sql, params) {
      if (/INSERT INTO audit_events/i.test(sql)) {
        const id = params[0];
        if (!rows.has(id)) {
          rows.set(id, {
            id,
            slug: params[1],
            ts: params[2],
            event: params[3],
            actor: params[4],
            subject: params[5],
            data: JSON.parse(params[6]),
            objectUri: params[7],
          });
        }
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}

test('AX8 A12: DB failure on approved or running transition rolls back atomically and prevents execution', async () => {
  let nowMs = 1_700_000_000_000;
  const store = new MemoryPlansStore();
  let execCount = 0;
  const svc = new PlansService({
    store,
    executors: {
      'argocd-hard-refresh': {
        resolveTarget: async (params) => ({ targets: { app: params.app }, preconditions: {} }),
        execute: async () => {
          execCount += 1;
          return { outcome: 'done', reason: 'refreshed' };
        },
      },
    },
    resolvePolicy: async () => makePolicy(),
    chatIdentities: {
      resolveHubAdminAuthor: async () => ({ ok: true, keycloakSubject: 'kc-admin-1' }),
    },
    postPlan: async () => ({ postRef: 'mm:post-1', publishedAt: new Date(nowMs).toISOString() }),
    fetchPlanPost: async () => ({
      exists: true,
      edited: false,
      deleted: false,
      authorId: 'bot-1',
    }),
    expectedBotAuthorId: 'bot-1',
    hub: 'example-hub',
    kitVersion: '0.9.0-test',
    now: () => nowMs,
  });

  const plan = await svc.record(RESTRICTED_ASSISTANT, {
    actionId: 'argocd-hard-refresh',
    params: { app: 'hub' },
    why: 'Refresh Argo app',
    threadRef: 'thread:mattermost:root-ax8',
  });
  nowMs += 5000;

  // 1. DB down on approve -> plan stays open, zero outbox entries created.
  store.failNextWrite = new Error('postgres connection refused');
  const failedApprove = await svc.handleApproval({
    provider: 'mattermost',
    authorProviderUserId: 'mm-user-1',
    threadRef: 'thread:mattermost:root-ax8',
    messageId: 'mm:approve-fail-1',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(failedApprove.ok, false);
  assert.equal(failedApprove.reason, 'persistence_failed');
  assert.equal((await store.getPlan(plan.id)).state, 'open');
  assert.equal((await store.listPendingOutbox('execute')).length, 0);
  assert.equal(
    (await store.listPendingOutbox('audit')).filter((o) => o.payload?.event === 'plan.approved')
      .length,
    0,
  );

  // 2. DB recovers -> approve succeeds atomically with execute + audit outbox rows.
  nowMs += 1000;
  const okApprove = await svc.handleApproval({
    provider: 'mattermost',
    authorProviderUserId: 'mm-user-1',
    threadRef: 'thread:mattermost:root-ax8',
    messageId: 'mm:approve-ok-1',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(okApprove.ok, true);
  assert.equal((await store.getPlan(plan.id)).state, 'approved');

  // 3. DB down during acquireExecutionLease (`approved -> running`) -> rolls back, zero execution!
  store.failNextWrite = (op) =>
    op === 'acquireExecutionLease' ? new Error('postgres write timeout on running') : null;
  await assert.rejects(() => svc.executePlan(plan.id), /postgres write timeout on running/);
  assert.equal(execCount, 0, 'executor must NOT run when approved->running DB write fails');
  assert.equal((await store.getPlan(plan.id)).state, 'approved');

  // Clear fault -> execution runs and writes running + done audit outbox rows.
  store.failNextWrite = null;
  const execRes = await svc.executePlan(plan.id);
  assert.equal(execRes.ok, true);
  assert.equal(execCount, 1);
  assert.equal(execRes.plan.state, 'done');
});

test('AX8 A12: object store outage builds visible backlog, preserves required audit fields, and reconciles on recovery', async () => {
  let nowMs = 1_700_000_000_000;
  const store = new MemoryPlansStore();
  const objStore = makeFakeObjectStore();
  const auditPool = makeFakeAuditPool();
  const audit = new AuditStream({
    pool: auditPool,
    objects: objStore,
    bucketTemplate: 'gs://example-{slug}-audit',
  });

  // Object store is DOWN from the start.
  objStore.setDown(true);

  const svc = new PlansService({
    store,
    executors: {
      'argocd-hard-refresh': {
        resolveTarget: async (params) => ({ targets: { app: params.app }, preconditions: {} }),
        execute: async () => {
          throw new AmbiguousExecutionError('transport timeout after send');
        },
      },
    },
    resolvePolicy: async () => makePolicy(),
    chatIdentities: {
      resolveHubAdminAuthor: async ({ providerUserId }) =>
        providerUserId === 'mm-admin'
          ? { ok: true, keycloakSubject: 'kc-admin-1' }
          : { ok: false, reason: 'not_hub_admin' },
    },
    audit,
    postPlan: async () => ({ postRef: 'mm:post-2', publishedAt: new Date(nowMs).toISOString() }),
    fetchPlanPost: async () => ({
      exists: true,
      edited: false,
      deleted: false,
      authorId: 'bot-1',
    }),
    expectedBotAuthorId: 'bot-1',
    hub: 'example-hub',
    kitVersion: '1.2.3-kit',
    now: () => nowMs,
  });

  const plan = await svc.record(RESTRICTED_ASSISTANT, {
    actionId: 'argocd-hard-refresh',
    params: { app: 'hub' },
    why: 'Refresh Argo app',
    threadRef: 'thread:mattermost:root-ax8',
  });
  nowMs += 5000;

  // Denied approval records a durable `plan.denied` outbox row with outcome='denied'.
  const denied = await svc.handleApproval({
    provider: 'mattermost',
    authorProviderUserId: 'mm-intruder',
    threadRef: 'thread:mattermost:root-ax8',
    messageId: 'mm:deny-1',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(denied.ok, false);

  // Legitimate approval + execution (lands in `unknown` on AmbiguousExecutionError).
  nowMs += 5000;
  const approved = await svc.handleApproval({
    provider: 'mattermost',
    authorProviderUserId: 'mm-admin',
    threadRef: 'thread:mattermost:root-ax8',
    messageId: 'mm:approve-2',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: new Date(nowMs).toISOString(),
  });
  assert.equal(approved.ok, true);

  nowMs += 10_000;
  const execRes = await svc.executePlan(plan.id);
  assert.equal(execRes.ok, true);
  assert.equal(execRes.plan.state, 'unknown');

  // Attempt drain while object store is down: rows stay pending, attempts increment, backlog visible!
  nowMs += 30_000;
  const drainDown = await svc.drainAuditOutbox();
  assert.ok(
    drainDown.failed >= 4,
    `expected >= 4 failed exports while object store down, got ${JSON.stringify(drainDown)}`,
  );
  const statsDown = await svc.auditOutboxStats();
  assert.ok(statsDown.pending >= 4);
  assert.equal(statsDown.exported, 0);
  assert.ok(statsDown.oldestPendingAgeSeconds >= 30);
  assert.equal(statsDown.maxAttempts, 1);

  const prom = formatAuditBacklogPrometheus(statsDown);
  assert.match(prom, /axle_assistant_audit_outbox_pending \d+/);
  assert.match(prom, /axle_assistant_audit_outbox_oldest_age_seconds \d+/);

  // Verify GET /api/hub/plans/audit-backlog route matches the static path (not :id) and serves stats.
  const router = buildRouter({ plans: svc, audit });
  const backlogRoute = router.match('GET', '/api/hub/plans/audit-backlog');
  assert.ok(backlogRoute?.route, 'GET /api/hub/plans/audit-backlog route must exist');
  assert.equal(backlogRoute.route.pattern, '/api/hub/plans/audit-backlog');
  const backlogRes = await backlogRoute.route.handlers[0]({
    principal: ADMIN,
    params: backlogRoute.params,
    query: new URLSearchParams(),
  });
  assert.equal(backlogRes.pending, statsDown.pending);
  assert.equal(backlogRes.exported, 0);

  // Object store recovers -> drainAuditOutbox exports every pending record cleanly and idempotently!
  objStore.setDown(false);
  nowMs += 5000;
  const drainUp = await svc.drainAuditOutbox();
  assert.equal(drainUp.failed, 0);
  assert.equal(drainUp.exported, statsDown.pending);
  assert.equal((await svc.auditOutboxStats()).pending, 0);
  assert.equal((await svc.auditOutboxStats()).exported, statsDown.pending);

  // Inspect exported immutable object-store records: every PRD 9.12 field must be present!
  const exportedRecords = [...objStore.objects.values()].map((line) => JSON.parse(line.trim()));
  const events = new Set(exportedRecords.map((r) => r.event));
  assert.ok(events.has('plan.denied'), 'plan.denied must be exported');
  assert.ok(events.has('plan.approved'), 'plan.approved must be exported');
  assert.ok(events.has('plan.running'), 'plan.running must be exported');
  assert.ok(events.has('plan.unknown'), 'plan.unknown must be exported');

  for (const r of exportedRecords) {
    assert.ok(r.data.planId === plan.id, `${r.event} missing planId`);
    assert.ok(r.data.planHash === plan.planHash, `${r.event} missing planHash`);
    assert.equal(r.data.policySha, makePolicy().resolvedSha, `${r.event} missing policySha`);
    assert.equal(r.data.kitVersion, '1.2.3-kit', `${r.event} missing kitVersion`);
    assert.ok(
      typeof r.data.requester === 'string' && r.data.requester.length > 0,
      `${r.event} missing requester`,
    );
    assert.ok('approver' in r.data, `${r.event} missing approver`);
    assert.ok('authorizer' in r.data, `${r.event} missing authorizer`);
    assert.ok(
      typeof r.data.executor === 'string' && r.data.executor.includes('argocd-hard-refresh'),
      `${r.event} missing executor`,
    );
    assert.ok(
      typeof r.data.outcome === 'string' && r.data.outcome.length > 0,
      `${r.event} missing outcome`,
    );
    assert.ok(typeof r.data.tier === 'string' && r.data.tier.length > 0, `${r.event} missing tier`);
  }
  const deniedRec = exportedRecords.find((r) => r.event === 'plan.denied');
  assert.equal(deniedRec.data.outcome, 'denied');
  const unknownRec = exportedRecords.find((r) => r.event === 'plan.unknown');
  assert.equal(unknownRec.data.outcome, 'unknown');
  assert.equal(unknownRec.data.authorizer, 'human:kc-admin-1');
  assert.equal(unknownRec.data.approver, 'kc-admin-1');
});

test('AX8: optional independent audit sink receives exported records and retries independently without duplicating primary object store writes', async () => {
  const nowMs = 1_700_000_000_000;
  const store = new MemoryPlansStore();
  const objStore = makeFakeObjectStore();
  const auditPool = makeFakeAuditPool();
  const audit = new AuditStream({
    pool: auditPool,
    objects: objStore,
    bucketTemplate: 'gs://example-{slug}-audit',
  });

  let sinkDown = true;
  const sinkCalls = [];
  const independentSink = createIndependentAuditSink({
    url: 'https://audit-sink.example.test/ingest',
    token: 'sink-auth-value',
    fetchImpl: async (url, init) => {
      sinkCalls.push({ url, auth: init.headers.authorization, body: JSON.parse(init.body) });
      if (sinkDown) return { ok: false, status: 503, text: async () => 'unavailable' };
      return { ok: true, status: 202, text: async () => '' };
    },
  });

  const svc = new PlansService({
    store,
    executors: {
      'argocd-hard-refresh': {
        resolveTarget: async (params) => ({ targets: { app: params.app }, preconditions: {} }),
        execute: async () => ({ outcome: 'done', reason: 'ok' }),
      },
    },
    resolvePolicy: async () => makePolicy(),
    audit,
    independentAuditSink: independentSink,
    postPlan: async () => ({ postRef: 'mm:post-3', publishedAt: new Date(nowMs).toISOString() }),
    hub: 'example-hub',
    kitVersion: '1.2.3-kit',
    now: () => nowMs,
  });

  await svc.record(RESTRICTED_ASSISTANT, {
    actionId: 'argocd-hard-refresh',
    params: { app: 'hub' },
    why: 'Refresh Argo app',
    threadRef: 'thread:mattermost:root-ax8',
  });

  // First drain: primary object store succeeds, independent sink fails (503) -> stays pending!
  const first = await svc.drainAuditOutbox();
  assert.equal(first.failed, 1);
  assert.equal(objStore.objects.size, 1);
  assert.equal(sinkCalls.length, 1);
  assert.equal(sinkCalls[0].auth, 'Bearer sink-auth-value');
  assert.equal((await svc.auditOutboxStats()).pending, 1);

  // Independent sink recovers -> second drain succeeds WITHOUT rewriting primary object store!
  sinkDown = false;
  const second = await svc.drainAuditOutbox();
  assert.equal(second.failed, 0);
  assert.equal(second.exported, 1);
  assert.equal(objStore.objects.size, 1);
  assert.equal(sinkCalls.length, 2);
  assert.equal((await svc.auditOutboxStats()).pending, 0);
  assert.equal((await svc.auditOutboxStats()).independentSinkConfigured, true);
});

test('AX8: route guards, independent sink default-off config, and AuditStream.exportRecord 412 idempotency', async () => {
  // Route guards: hub-admin and restricted assistant admitted; spoke-admin and poller refused.
  assert.doesNotThrow(() => requireHumanRoute(ADMIN, 'GET', '/api/hub/plans/audit-backlog'));
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:example' },
        'GET',
        '/api/hub/plans/audit-backlog',
      ),
    /human principal not accepted/,
  );
  assert.doesNotThrow(() =>
    requireAssistantRoute(RESTRICTED_ASSISTANT, 'GET', '/api/hub/plans/audit-backlog'),
  );
  assert.throws(
    () =>
      requireAssistantRoute(
        { kind: 'assistant', tier: 'poller', binding: 'hub' },
        'GET',
        '/api/hub/plans/audit-backlog',
      ),
    /assistant poller principal not accepted/,
  );

  // Config defaults independentAuditSinkUrl to empty (off).
  const baseEnv = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  const defaultCfg = loadConfig(baseEnv);
  assert.equal(defaultCfg.assistantKit.independentAuditSinkUrl, '');
  assert.equal(defaultCfg.assistantKit.independentAuditSinkToken, '');
  const optInCfg = loadConfig({
    ...baseEnv,
    PLANS_INDEPENDENT_AUDIT_SINK_URL: 'https://audit.example.test/ingest',
  });
  assert.equal(optInCfg.assistantKit.independentAuditSinkUrl, 'https://audit.example.test/ingest');

  // AuditStream.exportRecord treats HTTP 412 Precondition Failed as idempotent success.
  const objStore = makeFakeObjectStore();
  const auditPool = makeFakeAuditPool();
  const audit = new AuditStream({
    pool: auditPool,
    objects: objStore,
    bucketTemplate: 'gs://example-{slug}-audit',
  });
  const rec = {
    id: 'outbox-fixed-id-1',
    slug: 'example-hub',
    ts: '2026-12-10T18:00:00.000Z',
    event: 'plan.approved',
    actor: 'human:kc-admin-1',
    subject: 'plan-1',
    data: { outcome: 'approved' },
  };
  const first = await audit.exportRecord(rec, { requireObject: true });
  const retry = await audit.exportRecord(rec, { requireObject: true });
  assert.equal(first.objectUri, retry.objectUri);
  assert.equal(objStore.objects.size, 1);
  assert.equal(auditPool.rows.size, 1);
});
