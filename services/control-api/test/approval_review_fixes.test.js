import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { ApprovalCoordinator, MemoryApprovalDecisionsStore } from '../src/approval-events.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { createPlankaHook } from '../src/hooks/planka.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { OidcVerifier } from '../src/oidc.js';
import { FakeAudit } from './fakes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.com',
  subject: 'admin-sub',
  mfa: true,
};

test('HTTP decide ignores a client-supplied surface and records unknown MFA as null', async () => {
  const audit = new FakeAudit();
  const confirmations = new ConfirmationStore();
  const req = {
    id: 'req-s',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { monthlyUsd: 1 },
    updatedAt: new Date().toISOString(),
  };
  const approvals = new ApprovalCoordinator({
    requests: {
      async get() {
        return { ...req };
      },
      async approve() {
        req.status = 'approved';
        return { ...req };
      },
    },
    mentionQueue: new MemoryMentionQueue(),
    audit,
    confirmations,
    store: new MemoryApprovalDecisionsStore(),
  });
  const principal = { ...ADMIN, mfa: undefined };
  await assert.rejects(
    () => approvals.decide(principal, 'req:req-s', 'approve', { surface: 'teams' }),
    (err) => err.status === 403 && Boolean(err.details?.confirmationId),
  );
  const pending = [...confirmations.rows.values()][0];
  confirmations.accept({ id: pending.id, subject: principal.subject });
  const decided = await approvals.decide(principal, 'req:req-s', 'approve', {
    surface: 'teams',
    confirmationId: pending.id,
  });
  assert.equal(decided.surface, 'pulse-assistant');
  const approved = audit.events.find((e) => e.event === 'approval.approved');
  assert.equal(approved.data.surface, 'pulse-assistant');
  assert.equal(approved.data.approver.mfaVerified, null);
});

test('audit sink failure fails the decision closed', async () => {
  const confirmations = new ConfirmationStore();
  const req = {
    id: 'req-a',
    slug: 'hub',
    kind: 'support',
    status: 'needs-human',
    payload: {},
    updatedAt: new Date().toISOString(),
  };
  const approvals = new ApprovalCoordinator({
    requests: {
      async get() {
        return { ...req };
      },
      async approve() {
        throw new Error('should not approve');
      },
    },
    mentionQueue: new MemoryMentionQueue(),
    audit: {
      async append() {
        throw new Error('audit down');
      },
    },
    confirmations,
    store: new MemoryApprovalDecisionsStore(),
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'req:req-a', 'approve', {}),
    (err) => err.status === 503,
  );
  assert.equal(req.status, 'needs-human');
});

test('two coordinators sharing one store write one resume row', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'support',
    summary: 'Card 9',
  });
  const queue = new MemoryMentionQueue();
  const a = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
  });
  const b = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
  });
  const results = await Promise.allSettled([
    a.decide(ADMIN, 'card:9', 'approve'),
    b.decide(ADMIN, 'card:9', 'approve', {}, { surface: 'planka' }),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const refused = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].reason.status, 409);
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('Planka card approval re-reads the comment author and uses the directory email', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const audit = new FakeAudit();
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit,
    store,
    planka: {
      async call(_slug, tool, args) {
        assert.equal(tool, 'planka_list_comments');
        assert.equal(args.cardId, '15');
        return { comments: [{ id: 'c1', userId: 'planka-admin', text: '## APPROVE' }] };
      },
    },
    chatIdentities: {
      async resolveHubAdminAuthor() {
        return { ok: true, keycloakSubject: 'admin-sub' };
      },
      directory: {
        async isHubAdminSubject() {
          return { ok: true, user: { email: 'admin@example.com' } };
        },
      },
    },
  });
  const result = await approvals.handlePlankaComment({
    cardId: '15',
    text: '## APPROVE',
    messageId: 'c1',
  });
  assert.equal(result.ok, true);
  const approved = audit.events.find((e) => e.event === 'approval.approved');
  assert.equal(approved.data.approver.email, 'admin@example.com');
  assert.equal(approved.data.approver.mfaVerified, null);
  assert.equal(approved.data.surface, 'planka');
});

test('Planka hook routes approvals only for the hub slug', async () => {
  const seen = [];
  const hook = createPlankaHook({
    secrets: {
      configured: true,
      for(slug) {
        return slug === 'hub' || slug === 'spoke' ? '0123456789abcdef' : null;
      },
    },
    audit: new FakeAudit(),
    tenants: {
      async get() {
        return { slug: 'x' };
      },
    },
    approvals: {
      async handlePlankaComment(input) {
        seen.push(input);
        return { handled: true, ok: true };
      },
    },
    hubSlug: 'hub',
    planka: {
      async call() {
        return { comments: [] };
      },
    },
  });
  const body = {
    event: 'commentCreate',
    data: { item: { id: 'c1', cardId: '15', text: '## APPROVE', userId: 'spoof' } },
    user: { id: 'spoof' },
  };
  await hook({
    params: { slug: 'spoke' },
    body,
    query: new URLSearchParams(),
    headers: { authorization: 'Bearer 0123456789abcdef' },
  });
  assert.equal(seen.length, 0);
  await hook({
    params: { slug: 'hub' },
    body,
    query: new URLSearchParams(),
    headers: { authorization: 'Bearer 0123456789abcdef' },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].messageId, 'c1');
  assert.equal(seen[0].authorProviderUserId, undefined);
});

test('Teams plan approval enqueues one resume row', async () => {
  const queue = new MemoryMentionQueue();
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const first = await approvals.resumeVerifiedPlan({
    plan: { id: 'plan-1', actionId: 'cloud-power-pause', expiresAt: '2099-01-01T00:00:00.000Z' },
    surface: 'teams',
    approverSubject: 'teams-admin',
  });
  assert.equal(first.triggered, true);
  const second = await approvals.resumeVerifiedPlan({
    plan: { id: 'plan-1', actionId: 'cloud-power-pause' },
    surface: 'teams',
    approverSubject: 'teams-admin',
  });
  assert.equal(second.reason, 'already_resumed');
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('approval routes refuse hub tokens, hub-agents, and assistants', async () => {
  const hubKey = makeKey('RS256', 'hub-approval-1');
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const agent = mintHubAgentToken('support');
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) =>
      hash === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'support',
            persona: 'support',
            scopes: ['requests:read'],
          }
        : null,
    oidc,
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const router = buildRouter({ approvals, confirmations: approvals.confirmations });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const human = mint(hubKey, claims({ email: 'admin@example.test' }));
  try {
    for (const token of ['H'.repeat(48), agent.token]) {
      for (const [method, path] of [
        ['GET', '/api/hub/approvals'],
        ['GET', '/api/hub/approvals/card:1'],
        ['POST', '/api/hub/approvals/card:1/approve'],
        ['POST', '/api/hub/approvals/card:1/reject'],
      ]) {
        const res = await fetch(`${base}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: method === 'POST' ? '{}' : undefined,
        });
        assert.equal(res.status, 403, `${method} ${path} ${token.slice(0, 4)}`);
      }
    }
    const listed = await fetch(`${base}/api/hub/approvals`, {
      headers: { authorization: `Bearer ${human}` },
    });
    assert.equal(listed.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
