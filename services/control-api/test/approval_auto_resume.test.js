import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalCoordinator, MemoryApprovalDecisionsStore } from '../src/approval-events.js';
import { AssistantSessions } from '../src/assistant-sessions.js';
import { AssistantSettings, MemoryAssistantSettingsStore } from '../src/assistant-settings.js';
import { requestPayloadHash } from '../src/confirmations.js';
import { FastPath } from '../src/fastpath.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { createMentionHook } from '../src/mention-router.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';
import { Requests, validateRequestInput } from '../src/requests.js';

function makeFakeRequestsPool() {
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
      if (s.includes('FROM request_comments WHERE request_id = $1')) {
        return { rows: [], rowCount: 0 };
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

function makePolicy() {
  return {
    valid: true,
    resolvedSha: 'sha256:policy-auto-resume',
    policy: {
      security_floor_version: 'v1',
      plans: { ttl_seconds: 3600 },
      actions: {
        allow: ['aks-rollout-restart'],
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

test('auto-resume (Pulse Support): approving kind=support records verified approval, enqueues textless approval.resumed, schedules Planka mirror sync, and admits mintSession even when Auto Mode is OFF', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const audits = [];
  const audit = {
    async append(e) {
      const r = { id: `a-${audits.length + 1}`, ...e };
      audits.push(r);
      return r;
    },
  };
  const pool = makeFakeRequestsPool();
  const mentionQueue = new MemoryMentionQueue();
  const settings = new AssistantSettings({
    store: new MemoryAssistantSettingsStore(),
    audit,
    deploymentId: 'hub',
  });
  // Verify Auto Mode is OFF by default
  assert.equal(await settings.isNeedsAdminAutoEnabled('hub'), false);

  const requests = new Requests({
    pool,
    audit,
    mentionQueue,
    assistantSettings: settings,
    now: () => nowMs,
  });
  let mirrorSynced = 0;
  requests.onMirrorSync = async () => {
    mirrorSynced += 1;
  };

  const coord = new ApprovalCoordinator({
    requests,
    mentionQueue,
    audit,
    assistantSettings: settings,
    store: new MemoryApprovalDecisionsStore(),
    now: () => nowMs,
  });

  const ticket = await requests.create(
    'alpha',
    validateRequestInput({
      kind: 'support',
      summary: 'CONFIDENTIAL customer prompt text that must never leak into approval.resumed',
      payload: { cardId: 'card-77' },
    }),
    { kind: 'tenant', slug: 'alpha' },
  );

  // 1-click approve from Pulse Support
  const decision = await coord.decide(HUB_ADMIN, `req:${ticket.id}`, 'approve', {
    surface: 'pulse-support',
    payloadHash: requestPayloadHash(ticket),
    idempotencyKey: 'support-click-1',
    note: 'Go ahead with routine restart',
  });
  assert.equal(decision.ok, true);
  assert.equal(decision.status, 'approved');
  assert.equal(decision.resume.triggered, true);
  assert.ok(decision.resume.eventId);

  const updated = await requests.get(ticket.id);
  assert.equal(updated.status, 'approved');
  assert.equal(updated.approval.surface, 'pulse-support');
  assert.equal(updated.application.mode, 'support-approval-resume');

  // Planka mirror sync scheduled via setImmediate
  await new Promise((r) => setImmediate(r));
  assert.equal(mirrorSynced, 1, 'Planka mirror sync must fire on support approval');

  // Mention queue has textless `approval.resumed` work row with ZERO raw customer text or note
  const rows = [...mentionQueue.rows.values()];
  assert.equal(rows.length, 1);
  const resumeRow = rows[0];
  assert.equal(resumeRow.kind, 'approval.resumed');
  assert.equal(resumeRow.text, '');
  assert.equal(resumeRow.caps.source, 'approval');
  assert.equal(resumeRow.caps.targetKind, 'request');
  assert.equal(resumeRow.caps.requestId, ticket.id);
  assert.equal(resumeRow.caps.cardId, 'card-77');
  assert.equal(resumeRow.caps.surface, 'pulse-support');
  assert.equal(resumeRow.caps.outcome, 'approved');
  assert.ok(!JSON.stringify(resumeRow).includes('CONFIDENTIAL'));

  // mintSession admits `approval.resumed` EVEN WHEN Auto Mode is OFF, while holding unapproved needsAdminAuto rows!
  const sessions = new AssistantSessions({
    signer: {
      mintAssistantRow: () => ({
        token: 'jwt.token',
        jti: 'jti-auto-1',
        expiresAt: new Date(nowMs + 60_000).toISOString(),
      }),
      publicJwk: () => ({}),
    },
    audit,
  });
  const api = new MentionQueueApi({
    store: mentionQueue,
    audit,
    assistantSettings: settings,
    assistantSessions: sessions,
    now: () => nowMs,
    config: {
      enabled: true,
      assistantQueueEnabled: true,
      queue: {
        callers: [
          {
            kind: 'assistant',
            clientId: 'haa-poller',
            responder: 'haa',
            scopes: ['mentions:read', 'mentions:ack'],
          },
        ],
      },
      rules: [{ name: 'hub-admin-assistant', mention: 'hub-admin-assistant' }],
    },
  });
  const poller = {
    kind: 'assistant',
    tier: 'poller',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'haa-poller',
    clientId: 'haa-poller',
    scopes: ['mentions:read', 'mentions:ack'],
  };

  await api.call(poller, {
    name: 'mention_queue_ack',
    arguments: { id: resumeRow.id, action: 'ack', responder: 'haa' },
  });
  const minted = await api.mintSession(poller, resumeRow.id, { responder: 'haa' });
  assert.ok(minted.token, 'mintSession must admit verified approval.resumed when Auto Mode is OFF');

  // Meanwhile, an unapproved needsAdminAuto row MUST STILL be held (409 needs_admin_auto_off)
  const heldRow = await mentionQueue.enqueue({
    id: 'auto-row-1',
    postId: 'req-dec:unapproved:1',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: 'req-dec:unapproved:1',
    channelId: 'control-api',
    channelName: 'requests',
    userId: 'control-api',
    userName: 'control-api',
    text: 'Decision needed',
    kind: 'mention',
    caps: { needsAdminAuto: true, deploymentId: 'hub' },
    createdAt: new Date(nowMs).toISOString(),
  });
  assert.equal(heldRow.inserted, true);
  await assert.rejects(
    api.mintSession(poller, 'auto-row-1', { responder: 'haa' }),
    (err) => err.status === 409 && err.details?.code === 'needs_admin_auto_off',
  );
});

test('auto-resume (Planka): ## APPROVE PLAN N from enrolled Planka hub-admin executes immediately; spoofed user is refused', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const store = new MemoryPlansStore();
  let patches = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-planka' },
      status: { availableReplicas: 1 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patches += 1;
      return { ok: true };
    },
  };
  const chatIdentities = {
    async resolveHubAdminAuthor({ provider, providerUserId }) {
      if (provider === 'planka' && providerUserId === 'planka-admin-42') {
        return { ok: true, keycloakSubject: 'kc-admin-42' };
      }
      return { ok: false, reason: 'not_enrolled' };
    },
  };
  const mentionQueue = new MemoryMentionQueue();
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => makePolicy(),
    chatIdentities,
    mentionQueue,
    autoDrain: true,
    audit: { async append() {} },
    now: () => nowMs,
  });

  const plan = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Planka approval test',
    cardId: 'card-p1',
  });

  // Wire FastPath with fake Planka gateway + cursor table
  const cursors = new Map([
    [
      'card-p1',
      {
        cardId: 'card-p1',
        lastSeenAt: new Date(nowMs - 5000).toISOString(),
        lastCommentId: 'c-old',
        lastWakeAt: null,
      },
    ],
  ]);
  const fakePool = {
    async query(sql) {
      if (sql.includes('SELECT card_id')) return { rows: [...cursors.values()] };
      return { rows: [] };
    },
  };
  let cardComments = [
    {
      id: 'c-spoof',
      by: 'impostor',
      userId: 'planka-random-99',
      text: `## APPROVE PLAN ${plan.n}`,
      createdAt: new Date(nowMs + 1000).toISOString(),
    },
  ];
  const fakeClient = {
    async call(_slug, tool) {
      if (tool === 'planka_list_projects') {
        return {
          items: [{ id: 'proj-1', name: 'Hub' }],
          included: { boards: [{ id: 'board-1', projectId: 'proj-1', name: 'Hub Ops' }] },
        };
      }
      if (tool === 'planka_board_summary') {
        return {
          board: { id: 'board-1', name: 'Hub Ops' },
          epic: { id: 'epic-1', state: { status: 'active' } },
          lists: [{ id: 'l1', name: 'Admin Review' }],
          cards: [
            {
              id: 'card-p1',
              name: 'Card P1',
              list: 'Admin Review',
              listId: 'l1',
              lastComment: { at: new Date(nowMs + 1000).toISOString() },
              state: { owner_type: 'assistant' },
            },
          ],
        };
      }
      if (tool === 'planka_list_comments') {
        return { comments: cardComments };
      }
      return {};
    },
  };

  const fastpath = new FastPath({
    pool: fakePool,
    audit: { async append() {} },
    client: fakeClient,
    plans,
    now: () => nowMs + 2000,
    config: {
      mode: 'act',
      hubSlug: 'hub',
      tenants: { hub: { enabled: true } },
    },
  });

  // 1. Spoofed / unenrolled user comment -> plan stays open, zero patches!
  await fastpath.poke('hub', { cardId: 'card-p1', trigger: 'hook:commentCreate' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await store.getPlan(plan.id)).state, 'open');
  assert.equal(patches, 0);

  // 2. Enrolled Planka hub-admin posts `## APPROVE PLAN 1` -> approved & executed immediately!
  cardComments = [
    {
      id: 'c-real-admin',
      by: 'admin',
      userId: 'planka-admin-42',
      text: `## APPROVE PLAN ${plan.n}`,
      createdAt: new Date(nowMs + 3000).toISOString(),
    },
  ];
  await fastpath.poke('hub', { cardId: 'card-p1', trigger: 'hook:commentCreate' });
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await store.getPlan(plan.id)).state, 'done');
  assert.equal(patches, 1);
  assert.ok(
    [...mentionQueue.rows.values()].some(
      (r) => r.kind === 'plan.finished' && r.caps.planId === plan.id,
    ),
  );
});

test('auto-resume (Mattermost): enrolled hub-admin approve command on requireHubAdmin rule executes immediately via PlansService', async () => {
  const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const store = new MemoryPlansStore();
  let patches = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-mm' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patches += 1;
      return { ok: true };
    },
  };
  const chatIdentities = {
    async resolveHubAdminAuthor({ provider, providerUserId }) {
      if (provider === 'mattermost' && providerUserId === 'cccccccccccccccccccccccccc') {
        return { ok: true, keycloakSubject: 'kc-admin-1' };
      }
      return { ok: false, reason: 'not_hub_admin' };
    },
  };
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => makePolicy(),
    chatIdentities,
    autoDrain: true,
    audit: { async append() {} },
    now: () => nowMs,
  });

  const plan = await plans.record(HUB_ADMIN, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Mattermost approval test',
    threadRef: 'mattermost:dddddddddddddddddddddddddd',
  });

  const mentionQueue = new MemoryMentionQueue();
  const hook = createMentionHook({
    config: {
      enabled: true,
      tokens: ['test-mm-secret-token-1234'],
      replayWindowSeconds: 600,
      ignoreUsernames: [],
      perAuthorPerMinute: 20,
      perChannelPerMinute: 50,
      rules: [
        {
          name: 'hub-admin-assistant',
          mention: 'hub-admin-assistant',
          requireHubAdmin: true,
          payload: 'ids',
          route: 'queue',
        },
      ],
    },
    audit: {
      async append() {
        return { id: 'aud-mm-1' };
      },
    },
    queue: mentionQueue,
    chatIdentities,
    plans,
    now: () => nowMs + 2000,
  });

  const res = await hook({
    body: {
      token: 'test-mm-secret-token-1234',
      post_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaa',
      root_id: 'dddddddddddddddddddddddddd',
      channel_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbb',
      channel_name: 'hub-ops',
      user_id: 'cccccccccccccccccccccccccc',
      user_name: 'admin',
      text: `@hub-admin-assistant approve plan ${plan.n}`,
      timestamp: nowMs + 2000,
    },
  });
  assert.equal(res.status, 202);
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await store.getPlan(plan.id)).state, 'done');
  assert.equal(patches, 1, 'Mattermost verified approval must execute plan immediately');
  assert.equal(
    mentionQueue.rows.size,
    0,
    'approval command must not duplicate as an ordinary mention row',
  );
});
