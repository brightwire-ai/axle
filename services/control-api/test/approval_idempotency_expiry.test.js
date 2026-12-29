import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalCoordinator, MemoryApprovalDecisionsStore } from '../src/approval-events.js';
import { ConfirmationStore, requestPayloadHash } from '../src/confirmations.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';
import { Requests, validateRequestInput } from '../src/requests.js';

function makeFakePool() {
  const tables = { requests: [], request_comments: [] };
  return {
    tables,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('INSERT INTO requests')) {
        const now = new Date().toISOString();
        const row = {
          id: params[0],
          slug: params[1],
          kind: params[2],
          summary: params[3],
          payload: typeof params[4] === 'string' ? JSON.parse(params[4]) : params[4],
          status: 'open',
          requester: params[5],
          decided_by: null,
          decision_note: '',
          approval: null,
          application: null,
          created_at: now,
          updated_at: now,
          applied_at: null,
          close_reason: null,
          tracking_ref: null,
        };
        tables.requests.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (s.includes('FROM requests WHERE id = $1')) {
        const r = tables.requests.find((x) => x.id === params[0]);
        if (!r) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: r.id,
              slug: r.slug,
              kind: r.kind,
              summary: r.summary,
              payload: r.payload,
              status: r.status,
              requester: r.requester,
              decidedBy: r.decided_by,
              decisionNote: r.decision_note,
              approval: r.approval,
              application: r.application,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
              appliedAt: r.applied_at,
              closeReason: r.close_reason,
              trackingRef: r.tracking_ref,
            },
          ],
          rowCount: 1,
        };
      }
      if (
        s.startsWith('SELECT id, request_id') ||
        s.includes('FROM request_comments WHERE request_id = $1')
      ) {
        const rows = tables.request_comments
          .filter((c) => c.request_id === params[0])
          .map((c) => ({
            id: c.id,
            requestId: c.request_id,
            author: c.author,
            body: c.body,
            createdAt: c.created_at,
          }));
        return { rows, rowCount: rows.length };
      }
      if (s.startsWith('UPDATE requests SET status = $2')) {
        const r = tables.requests.find((x) => x.id === params[0]);
        if (!r) return { rows: [], rowCount: 0 };
        r.status = params[1];
        if (params[2] !== null) r.decided_by = params[2];
        r.decision_note = params[3];
        if (params[4] !== null) r.approval = JSON.parse(params[4]);
        if (params[5] !== null) r.application = JSON.parse(params[5]);
        r.updated_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      if (s.startsWith('UPDATE requests SET approval = $2, application = $3')) {
        const r = tables.requests.find((x) => x.id === params[0]);
        if (!r) return { rows: [], rowCount: 0 };
        r.approval = JSON.parse(params[1]);
        r.application = JSON.parse(params[2]);
        r.updated_at = new Date().toISOString();
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

function makePolicy(ttlSeconds = 60) {
  return {
    valid: true,
    resolvedSha: 'sha256:policy-idem-exp',
    policy: {
      security_floor_version: 'v1',
      plans: { ttl_seconds: ttlSeconds },
      actions: {
        allow: ['aks-rollout-restart', 'cloud-power-pause'],
        auto_run: [],
        targets: {
          'aks-rollout-restart': {
            namespaces: ['tenant-alpha'],
            deployments: ['gateway'],
          },
        },
      },
    },
  };
}

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  subject: 'sub-admin-1',
  client: 'hub-pulse',
  scopes: ['requests:approve', 'requests:read'],
};

function assertUnifiedAuditShape(event) {
  const d = event.data;
  assert.ok(d && typeof d === 'object', `${event.event} must have data`);
  for (const key of [
    'decisionId',
    'riskTier',
    'surface',
    'timestamp',
    'approver',
    'scope',
    'outcome',
    'reason',
  ]) {
    assert.ok(Object.hasOwn(d, key), `${event.event} data missing ${key}`);
  }
  assert.ok(Object.hasOwn(d, 'idempotencyKey'), `${event.event} data missing idempotencyKey`);
  assert.ok(d.approver && typeof d.approver === 'object');
  assert.ok(d.scope && typeof d.scope === 'object');
}

test('idempotency: parallel double-click approve on plan yields 1 success (200) and 1 refusal (409) + approval.duplicate_refused audit', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const audits = [];
  const audit = {
    async append(e) {
      const r = { id: `a-${audits.length + 1}`, ...e };
      audits.push(r);
      return r;
    },
  };
  const store = new MemoryPlansStore();
  const mentionQueue = new MemoryMentionQueue();
  let patches = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-1' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patches += 1;
      return { ok: true };
    },
  };
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => makePolicy(600),
    audit,
    mentionQueue,
    now: () => nowMs,
  });
  const coord = new ApprovalCoordinator({
    plans,
    audit,
    mentionQueue,
    store: new MemoryApprovalDecisionsStore(),
    now: () => nowMs,
  });

  const plan = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Double-click test',
    threadRef: 'pulse:t1',
  });

  const [r1, r2] = await Promise.allSettled([
    coord.decide(HUB_ADMIN, `plan:${plan.id}`, 'approve', {
      surface: 'pulse-support',
      payloadHash: plan.planHash,
      idempotencyKey: 'click-1',
    }),
    coord.decide(HUB_ADMIN, `plan:${plan.id}`, 'approve', {
      surface: 'pulse-support',
      payloadHash: plan.planHash,
      idempotencyKey: 'click-2',
    }),
  ]);
  const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
  const rejected = [r1, r2].filter((r) => r.status === 'rejected');
  assert.equal(fulfilled.length, 1, 'exactly one parallel approve must succeed');
  assert.equal(rejected.length, 1, 'the second parallel approve must fail');
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(rejected[0].reason.details?.code, 'duplicate_approval');

  const dupAudit = audits.find((e) => e.event === 'approval.duplicate_refused');
  assert.ok(dupAudit, 'duplicate approve must emit approval.duplicate_refused');
  assertUnifiedAuditShape(dupAudit);

  const approvedAudit = audits.find((e) => e.event === 'approval.approved');
  assert.ok(approvedAudit);
  assertUnifiedAuditShape(approvedAudit);

  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(patches, 1, 'external action must execute at most once');
});

test('idempotency: reused idempotencyKey and duplicate request approve return 409 + approval.duplicate_refused audit', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const audits = [];
  const audit = {
    async append(e) {
      const r = { id: `a-${audits.length + 1}`, ...e };
      audits.push(r);
      return r;
    },
  };
  const pool = makeFakePool();
  const mentionQueue = new MemoryMentionQueue();
  const requests = new Requests({ pool, audit, mentionQueue, now: () => nowMs });
  const coord = new ApprovalCoordinator({
    requests,
    audit,
    mentionQueue,
    store: new MemoryApprovalDecisionsStore(),
    now: () => nowMs,
  });

  const req1 = await requests.create(
    'alpha',
    validateRequestInput({ kind: 'support', summary: 'First routine ticket', payload: {} }),
    { kind: 'tenant', slug: 'alpha' },
  );
  const req2 = await requests.create(
    'alpha',
    validateRequestInput({ kind: 'support', summary: 'Second routine ticket', payload: {} }),
    { kind: 'tenant', slug: 'alpha' },
  );

  // First approve succeeds
  const ok = await coord.decide(HUB_ADMIN, `req:${req1.id}`, 'approve', {
    surface: 'pulse-support',
    payloadHash: requestPayloadHash(req1),
    idempotencyKey: 'shared-idem-key',
  });
  assert.equal(ok.ok, true);

  // Reusing same idempotencyKey on a second ticket -> 409 duplicate_approval + audit
  await assert.rejects(
    coord.decide(HUB_ADMIN, `req:${req2.id}`, 'approve', {
      surface: 'pulse-support',
      payloadHash: requestPayloadHash(req2),
      idempotencyKey: 'shared-idem-key',
    }),
    (err) => err.status === 409 && err.details?.code === 'duplicate_approval',
  );

  // Direct duplicate requests.approve on already-approved req1 -> 409 + approval.duplicate_refused audit
  await assert.rejects(
    requests.approve(req1.id, HUB_ADMIN, { note: 'second attempt', surface: 'pulse-support' }),
    (err) => err.status === 409 && err.details?.code === 'duplicate_approval',
  );

  const dupAudits = audits.filter((e) => e.event === 'approval.duplicate_refused');
  assert.ok(dupAudits.length >= 2);
  for (const ev of dupAudits) assertUnifiedAuditShape(ev);
});

test('expiry: expired plan approval (410), expired confirmation (410), and post-expiry resume refusal all emit durable audits with zero side effects', async () => {
  let nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const audits = [];
  const audit = {
    async append(e) {
      const r = { id: `a-${audits.length + 1}`, ...e };
      audits.push(r);
      return r;
    },
  };
  const store = new MemoryPlansStore();
  const confirmations = new ConfirmationStore({ now: () => nowMs, ttlMs: 30_000 });
  let patches = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-exp' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patches += 1;
      return { ok: true };
    },
  };
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => makePolicy(60),
    confirmations,
    audit,
    now: () => nowMs,
  });

  // 1. Expired plan approval -> 410 approval_expired + approval.expired_refused audit
  const pExpired = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Will expire before approval',
    threadRef: 'pulse:exp-1',
  });
  nowMs += 120_000; // past 60s TTL
  await assert.rejects(
    plans.approveByHumanSession(HUB_ADMIN, {
      planId: pExpired.id,
      planHash: pExpired.planHash,
      surface: 'pulse-chat',
      idempotencyKey: 'exp-1',
    }),
    (err) => err.status === 410 && err.details?.code === 'approval_expired',
  );
  const expAudit = audits.find(
    (e) => e.event === 'approval.expired_refused' && e.subject === pExpired.id,
  );
  assert.ok(expAudit, 'expired approval must emit approval.expired_refused');
  assertUnifiedAuditShape(expAudit);
  assert.equal((await store.getPlan(pExpired.id)).state, 'expired');

  // 2. Expired confirmation -> 410 approval_expired + approval.expired_refused audit
  const pConfirm = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Confirmation expires before approve',
    threadRef: 'pulse:exp-2',
  });
  const cnf = confirmations.create({
    subject: HUB_ADMIN.subject,
    action: 'plan.approve',
    payloadHash: pConfirm.planHash,
    resource: `plan:${pConfirm.id}`,
  });
  confirmations.accept({ id: cnf.id, subject: HUB_ADMIN.subject });
  nowMs += 40_000; // past 30s confirmation TTL, still within 60s plan TTL
  await assert.rejects(
    plans.approveByHumanSession(HUB_ADMIN, {
      planId: pConfirm.id,
      planHash: pConfirm.planHash,
      surface: 'pulse-chat',
      idempotencyKey: 'exp-cnf-1',
      confirmationId: cnf.id,
    }),
    (err) => err.status === 410 && err.details?.code === 'approval_expired',
  );
  assert.ok(
    audits.some(
      (e) => e.event === 'approval.expired_refused' && e.data?.reason === 'confirmation_expired',
    ),
  );

  // 3. Post-expiry resume refusal: plan approved before TTL, then clock advances past expiresAt before executePlan runs
  const pStaleResume = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Stale resume after expiry',
    threadRef: 'pulse:exp-3',
  });
  await store.approvePlan({
    planId: pStaleResume.id,
    approvalMessageRef: 'pulse-chat:stale-1',
    approverSubject: HUB_ADMIN.subject,
    authorizer: `human:${HUB_ADMIN.email}`,
    outboxEvents: [{ kind: 'execute', payload: { planId: pStaleResume.id } }],
    now: nowMs,
  });
  nowMs += 120_000; // advance past plan expiresAt BEFORE executePlan runs
  const execRes = await plans.executePlan(pStaleResume.id);
  assert.equal(execRes.ok, false);
  assert.equal(execRes.reason, 'approval_expired');
  assert.equal(patches, 0, 'expired plan resume must execute zero side effects');
  const resumeExpiredAudit = audits.find(
    (e) => e.event === 'approval.resume_refused_expired' && e.subject === pStaleResume.id,
  );
  assert.ok(
    resumeExpiredAudit,
    'stale post-expiry resume must emit approval.resume_refused_expired',
  );
  assertUnifiedAuditShape(resumeExpiredAudit);
});
