import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AssistantSessions } from '../src/assistant-sessions.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';

function makePolicy() {
  return {
    valid: true,
    resolvedSha: 'sha256:policy-verified-chat',
    policy: {
      security_floor_version: 'v1',
      plans: { ttl_seconds: 3600 },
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

function makeFixture() {
  let nowMs = Date.parse('2026-12-29T12:00:00.000Z');
  const audits = [];
  const audit = {
    async append(ev) {
      const rec = { id: `aud-${audits.length + 1}`, ...ev };
      audits.push(rec);
      return rec;
    },
  };
  const store = new MemoryPlansStore();
  const mentionQueue = new MemoryMentionQueue();
  const confirmations = new ConfirmationStore({ now: () => nowMs });
  let patchCount = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-uid-1' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patchCount += 1;
      return { ok: true };
    },
  };
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => makePolicy(),
    confirmations,
    assistantAccounts: ['human:assistant-bot@example.test'],
    audit,
    mentionQueue,
    now: () => nowMs,
  });

  const principals = {
    'tok-hub-admin': {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'admin@example.test',
      subject: 'sub-admin-1',
      client: 'hub-pulse',
      scopes: ['requests:approve', 'requests:read'],
    },
    'tok-assistant-acct': {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'assistant-bot@example.test',
      subject: 'sub-asst-email',
      client: 'hub-pulse',
      scopes: ['requests:approve'],
    },
    'tok-poller': {
      kind: 'assistant',
      tier: 'poller',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'haa-poller',
      clientId: 'haa-poller',
      scopes: ['mentions:read', 'mentions:ack'],
    },
    'tok-restricted': {
      kind: 'assistant',
      tier: 'restricted',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'haa-restricted',
      clientId: 'haa-restricted',
      jti: 'jti-res-1',
      session: { rowId: 'row-1', threadId: 'pulse:conv-1' },
      scopes: ['assistant:plans-read', 'assistant:plans-write'],
    },
    'tok-svc': {
      kind: 'service-account',
      clientId: 'svc-automation',
      scopes: ['mentions:read'],
    },
    'tok-hub-agent': {
      kind: 'hub-agent',
      persona: 'sonya-support',
      binding: 'hub',
      scopes: ['requests:approve'],
    },
    'tok-tenant': {
      kind: 'tenant',
      slug: 'alpha',
      scopes: ['requests:create'],
    },
    'tok-spoke-admin': {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant',
      slug: 'alpha',
      email: 'spoke@example.test',
      subject: 'sub-spoke',
      scopes: [],
    },
    'tok-observer': {
      kind: 'observer',
      tokenId: 'obs-1',
      scopes: ['observer:read'],
    },
  };

  const router = buildRouter({
    plans,
    confirmations,
    audit,
    mentionQueue,
    hubSlug: 'hub',
  });
  const handler = createHandler({
    router,
    authenticator: {
      async authenticate(req) {
        const auth = String(req.headers.authorization || '');
        const token = auth.replace(/^Bearer\s+/i, '').trim();
        return principals[token] || null;
      },
    },
  });

  const call = (token, method, path, body = null) =>
    new Promise((resolve, reject) => {
      const srv = http.createServer(handler);
      srv.listen(0, '127.0.0.1', async () => {
        try {
          const { port } = srv.address();
          const res = await fetch(`http://127.0.0.1:${port}${path}`, {
            method,
            headers: {
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              ...(body ? { 'content-type': 'application/json' } : {}),
            },
            body: body ? JSON.stringify(body) : undefined,
          });
          const text = await res.text();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.status, body: json ?? text });
        } catch (err) {
          reject(err);
        } finally {
          srv.close();
        }
      });
    });

  return {
    plans,
    store,
    audits,
    mentionQueue,
    principals,
    call,
    getPatchCount: () => patchCount,
    advanceMs: (ms) => {
      nowMs += ms;
    },
  };
}

test('verified chat approval: human hub-admin approves via POST /api/hub/plans/:id/approve (pulse-chat), non-admins & hash mismatch refused + audited', async () => {
  const f = makeFixture();
  const plan = await f.plans.record(f.principals['tok-restricted'], {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Restart unhealthy pods',
    threadRef: 'pulse:conv-1',
  });

  // Every non-human, non-admin, spoke, observer, service-account, assistant, and assistantAccounts email gets 403
  const deniedTokens = [
    'tok-poller',
    'tok-restricted',
    'tok-svc',
    'tok-hub-agent',
    'tok-tenant',
    'tok-spoke-admin',
    'tok-observer',
    'tok-assistant-acct',
  ];
  for (const tok of deniedTokens) {
    const res = await f.call(tok, 'POST', `/api/hub/plans/${plan.id}/approve`, {
      planHash: plan.planHash,
      surface: 'pulse-chat',
      idempotencyKey: `try-${tok}`,
    });
    assert.equal(res.status, 403, `token ${tok} must get 403 on plan approve`);
  }
  // assistantAccounts email reaches handler and writes approval.denied audit
  assert.ok(
    f.audits.some(
      (e) => e.event === 'approval.denied' && e.data?.reason === 'assistant_account_refused',
    ),
    'assistant account refusal must emit approval.denied audit',
  );

  // Hash mismatch -> 409 payload_hash_mismatch + approval.denied audit
  const badHash = await f.call('tok-hub-admin', 'POST', `/api/hub/plans/${plan.id}/approve`, {
    planHash: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    surface: 'pulse-chat',
    idempotencyKey: 'bad-hash-1',
  });
  assert.equal(badHash.status, 409);
  assert.equal(badHash.body.code, 'payload_hash_mismatch');
  assert.ok(
    f.audits.some(
      (e) => e.event === 'approval.denied' && e.data?.reason === 'payload_hash_mismatch',
    ),
  );

  // Verified human hub-admin with exact planHash -> 200 approved
  const ok = await f.call('tok-hub-admin', 'POST', `/api/hub/plans/${plan.id}/approve`, {
    planHash: plan.planHash,
    surface: 'pulse-chat',
    idempotencyKey: 'click-ok-1',
    note: 'Approved from Pulse chat card',
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.surface, 'pulse-chat');
  assert.equal(ok.body.tierCode, 'T2');
  assert.equal(ok.body.riskTier, 'medium');
  assert.ok(ok.body.decisionId);
  assert.ok(ok.body.resumeEventId);

  // Allow setImmediate outbox drain to run
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.getPatchCount(), 1, 'plan executed immediately via setImmediate outbox wake');
});

test('free chat text "approve" in a Pulse turn NEVER grants approval authority (mention_verify returns approve: null)', async () => {
  const queue = new MemoryMentionQueue();
  const row = await queue.enqueue({
    id: 'turn-row-1',
    postId: 'turn:000000000000000000000001',
    rule: 'assistant-door',
    mention: 'assistant:pulse',
    rootId: 'conv-1',
    channelId: 'door:pulse',
    channelName: 'pulse',
    userId: 'sub-admin-1',
    userName: 'admin@example.test',
    text: '',
    kind: 'turn',
    door: 'pulse',
    envelope: {
      schema: 'axle.assistant.turn.v1',
      text: 'approve plan 1',
      actor: { principal: 'human:admin@example.test', hubAdmin: true },
    },
    createdAt: '2026-12-29T12:00:00.000Z',
  });
  assert.equal(row.inserted, true);

  const api = new MentionQueueApi({
    store: queue,
    audit: { async append() {} },
    config: {
      enabled: true,
      assistantQueueEnabled: true,
      queue: {
        callers: [
          {
            kind: 'service-account',
            clientId: 'poller',
            responder: 'poller',
            scopes: ['mentions:read', 'mentions:ack'],
          },
        ],
      },
      rules: [{ name: 'assistant-door', mention: 'assistant:pulse', approveGrammar: true }],
    },
  });
  const caller = {
    kind: 'service-account',
    client: 'poller',
    clientId: 'poller',
    scopes: ['mentions:read', 'mentions:ack'],
  };
  await api.call(caller, {
    name: 'mention_queue_ack',
    arguments: { id: 'turn-row-1', action: 'ack', responder: 'poller' },
  });
  const verified = await api.call(caller, {
    name: 'mention_verify',
    arguments: { id: 'turn-row-1', responder: 'poller' },
  });
  assert.equal(verified.authorIsHubAdmin, true);
  assert.equal(
    verified.approve,
    null,
    'free chat text in a turn must NEVER return an approve command',
  );
});

test('#53 fix: plan_record and plan_close decrement restricted assistant writes_used via consumeWrite(principal, tool)', async () => {
  const store = new MemoryPlansStore();
  const sessions = new AssistantSessions({
    signer: {
      mintAssistantRow: () => ({
        token: 'fake.jwt.token',
        jti: 'jti-53',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      publicJwk: () => ({}),
    },
    writeCap: 2,
    audit: { async append() {} },
  });
  const minted = await sessions.mintForClaim(
    {
      kind: 'assistant',
      tier: 'poller',
      role: 'hub-admin-assistant',
      binding: 'hub',
      client: 'poller',
      clientId: 'poller',
    },
    {
      row: { id: 'row-53', rootId: 'thread-53', caps: {} },
      responder: 'poller',
      claimExpiresAtMs: Date.now() + 60_000,
    },
  );
  const restricted = {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'poller',
    clientId: 'poller',
    jti: minted.jti,
    session: { rowId: 'row-53', threadId: 'thread-53', cardId: null },
    scopes: ['assistant:plans-read', 'assistant:plans-write'],
  };
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'dep-53' },
      status: { availableReplicas: 1 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
  };
  const plans = new PlansService({
    store,
    executors: createServerExecutors({ kube }),
    resolvePolicy: async () => makePolicy(),
    assistantSessions: sessions,
    audit: { async append() {} },
  });

  // 1st write: plan_record -> writesUsed becomes 1
  const p1 = await plans.record(restricted, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'Test write metering #53',
  });
  assert.equal(sessions.records.get(minted.jti).writesUsed, 1);

  // 2nd write: plan_close -> writesUsed becomes 2 (reaches writeCap = 2)
  await plans.close(restricted, { planId: p1.id, reason: 'closing test' });
  assert.equal(sessions.records.get(minted.jti).writesUsed, 2);

  // 3rd write: plan_record -> must fail with 429 write cap reached!
  await assert.rejects(
    plans.record(restricted, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-alpha', deployment: 'gateway' },
      why: 'Exceeding write cap',
    }),
    (err) => err.status === 429,
  );
});
