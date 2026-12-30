import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import {
  ApprovalCoordinator,
  listHubReviewCards,
  MemoryApprovalDecisionsStore,
} from '../src/approval-events.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { createPlankaHook } from '../src/hooks/planka.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { OidcVerifier } from '../src/oidc.js';
import { TeamsAdminIntake } from '../src/teams-admin-intake.js';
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

async function confirmRequest(approvals, confirmations, id, decision = 'approve') {
  try {
    return await approvals.decide(ADMIN, id, decision, {});
  } catch (err) {
    if (err.status !== 403 || !err.details?.confirmationId) throw err;
    confirmations.accept({ id: err.details.confirmationId, subject: ADMIN.subject });
    return approvals.decide(ADMIN, id, decision, { confirmationId: err.details.confirmationId });
  }
}

test('approval.approved audit failure does not apply the request', async () => {
  const confirmations = new ConfirmationStore();
  const req = {
    id: 'req-audit',
    slug: 'hub',
    kind: 'image-pin',
    status: 'needs-human',
    payload: { image: 'example' },
    updatedAt: new Date().toISOString(),
  };
  const audit = {
    async append(event) {
      if (event.event === 'approval.approved') throw new Error('audit down');
      return { id: 'aud-1' };
    },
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
  await assert.rejects(
    () => confirmRequest(approvals, confirmations, 'req:req-audit'),
    (err) => err.status === 503,
  );
  assert.equal(req.status, 'needs-human');
});

test('a failed request apply does not leave a permanent approved decision', async () => {
  const confirmations = new ConfirmationStore();
  const store = new MemoryApprovalDecisionsStore();
  const req = {
    id: 'req-fail',
    slug: 'hub',
    kind: 'persona',
    status: 'needs-human',
    payload: { id: 'p1' },
    updatedAt: new Date().toISOString(),
  };
  let fail = true;
  const approvals = new ApprovalCoordinator({
    requests: {
      async get() {
        return { ...req };
      },
      async approve() {
        if (fail) throw Object.assign(new Error('persona schema'), { status: 400 });
        req.status = 'approved';
        return { ...req };
      },
    },
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    confirmations,
    store,
  });
  await assert.rejects(
    () => confirmRequest(approvals, confirmations, 'req:req-fail'),
    (err) => err.status === 400,
  );
  const failed = await store.findLatestByTarget('request', 'req-fail');
  assert.equal(failed.state, 'failed');
  fail = false;
  const retry = await confirmRequest(approvals, confirmations, 'req:req-fail');
  assert.equal(retry.ok, true);
  assert.equal(req.status, 'approved');
});

test('a card can be approved again in a later review cycle', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'support',
    summary: 'Card 9',
    now: Date.parse('2026-12-30T00:00:00.000Z'),
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    store,
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  const first = await approvals.decide(ADMIN, 'card:9', 'approve');
  assert.equal(first.ok, true);
  await store.clearPending('card', '9');
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'support',
    summary: 'Card 9 again',
    now: Date.parse('2026-12-30T01:00:00.000Z'),
  });
  const second = await approvals.decide(ADMIN, 'card:9', 'approve');
  assert.equal(second.ok, true);
});

test('re-listing a card still on review reuses the cycle and a duplicate approve is 409', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  let onReview = true;
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => (onReview ? [{ cardId: '9', name: 'Card 9' }] : []),
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  const firstList = await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal(
    firstList.approvals.some((row) => row.approvalId === 'card:9'),
    true,
  );
  const firstCycle = (await store.getPending('card', '9')).cycleKey;
  const approved = await approvals.decide(ADMIN, 'card:9', 'approve');
  assert.equal(approved.ok, true);
  const secondList = await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal(
    secondList.approvals.some((row) => row.approvalId === 'card:9'),
    false,
  );
  assert.equal((await store.getPending('card', '9')).cycleKey, firstCycle);
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
  onReview = false;
  approvals.now = () => Date.parse('2026-12-30T00:00:01.000Z');
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal(await store.getPending('card', '9'), null);
  onReview = true;
  approvals.now = () => Date.parse('2026-12-30T02:00:00.000Z');
  const thirdList = await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal(
    thirdList.approvals.some((row) => row.approvalId === 'card:9'),
    true,
  );
  assert.notEqual((await store.getPending('card', '9')).cycleKey, firstCycle);
  const again = await approvals.decide(ADMIN, 'card:9', 'approve');
  assert.equal(again.ok, true);
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 2);
});

test('an incomplete review listing does not close an open card cycle', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  let listing = { cards: [{ cardId: '9', name: 'Card 9' }], complete: true };
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => listing,
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  const cycle = (await store.getPending('card', '9')).cycleKey;
  await approvals.decide(ADMIN, 'card:9', 'approve');
  listing = { cards: [], complete: false };
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal((await store.getPending('card', '9')).cycleKey, cycle);
  listing = { cards: [{ cardId: '9', name: 'Card 9' }], complete: true };
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('a mid-loop pending write failure does not close other card cycles', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => ({
      cards: [
        { cardId: '1', name: 'Card 1' },
        { cardId: '2', name: 'Card 2' },
      ],
      complete: true,
    }),
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  await approvals.decide(ADMIN, 'card:2', 'approve');
  const cycle = (await store.getPending('card', '2')).cycleKey;
  const putPending = store.putPending.bind(store);
  let failOnce = true;
  store.putPending = async (entry) => {
    if (failOnce && String(entry.targetId) === '1') {
      failOnce = false;
      throw new Error('pending write failed');
    }
    return putPending(entry);
  };
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal((await store.getPending('card', '2')).cycleKey, cycle);
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:2', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('review listing pages past 50 cards and keeps the later card cycle', async () => {
  const cards = Array.from({ length: 51 }, (_, i) => ({ cardId: String(i + 1) }));
  const listed = await listHubReviewCards({
    async humanReview({ limit }) {
      return {
        cards: cards.slice(0, limit),
        truncated: cards.length > limit,
        errors: [],
      };
    },
  });
  assert.equal(listed.complete, true);
  assert.equal(listed.cards.length, 51);
  const partial = await listHubReviewCards({
    async humanReview() {
      return { cards: [], truncated: false, errors: [{ boardId: 'b2' }] };
    },
  });
  assert.equal(partial.complete, false);

  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => listed,
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  await approvals.listApprovals(ADMIN, { status: 'pending', limit: 200 });
  const cycle = (await store.getPending('card', '51')).cycleKey;
  await approvals.decide(ADMIN, 'card:51', 'approve');
  await approvals.listApprovals(ADMIN, { status: 'pending', limit: 200 });
  assert.equal((await store.getPending('card', '51')).cycleKey, cycle);
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:51', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('a stale listing cannot close a card cycle opened after the listing started', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  let now = Date.parse('2026-12-30T00:00:00.000Z');
  let release;
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => {
      calls += 1;
      if (calls === 1) {
        await blocked;
        return { cards: [], complete: true };
      }
      return { cards: [{ cardId: '9', name: 'Card 9' }], complete: true };
    },
    now: () => now,
  });
  const stale = approvals.listApprovals(ADMIN, { status: 'pending' });
  now = Date.parse('2026-12-30T00:01:00.000Z');
  await approvals.registerPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    summary: 'Card 9',
  });
  await approvals.decide(ADMIN, 'card:9', 'approve');
  const cycle = (await store.getPending('card', '9')).cycleKey;
  release();
  await stale;
  assert.equal((await store.getPending('card', '9'))?.cycleKey, cycle);
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('a failed card decision stays pending and is not reported as approved', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    summary: 'Card 9',
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: {
      async append(event) {
        if (event.event === 'approval.approved') throw new Error('audit down');
        return { id: 'aud-1' };
      },
    },
    store,
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 503,
  );
  const listed = await approvals.listApprovals(ADMIN, { status: 'pending' });
  assert.equal(
    listed.approvals.some((row) => row.approvalId === 'card:9' && row.status === 'pending'),
    true,
  );
  const view = await approvals.getApproval(ADMIN, 'card:9');
  assert.equal(view.status, 'pending');
});

test('the single card view follows the current review cycle', async () => {
  const store = new MemoryApprovalDecisionsStore();
  let onReview = true;
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    store,
    listReviewCards: async () => (onReview ? [{ cardId: '9', name: 'Card 9' }] : []),
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  await approvals.decide(ADMIN, 'card:9', 'approve');
  onReview = false;
  approvals.now = () => Date.parse('2026-12-30T00:00:01.000Z');
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  onReview = true;
  approvals.now = () => Date.parse('2026-12-30T02:00:00.000Z');
  await approvals.listApprovals(ADMIN, { status: 'pending' });
  const view = await approvals.getApproval(ADMIN, 'card:9');
  assert.equal(view.status, 'pending');
  assert.equal(view.decidedAt, null);
});

test('a refusal still happens when the refusal audit write fails', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    summary: 'Card 9',
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: {
      async append() {
        throw new Error('audit down');
      },
    },
    store,
    chatIdentities: {
      directory: {
        async isHubAdminSubject() {
          return { ok: false, reason: 'not_hub_admin' };
        },
      },
    },
  });
  await assert.rejects(
    () => approvals.listApprovals({ kind: 'assistant', role: 'hub-admin', binding: 'hub' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      approvals.decide(
        { kind: 'assistant', role: 'hub-admin', binding: 'hub' },
        'card:9',
        'approve',
      ),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 403 && err.details?.code === 'not_hub_admin',
  );
  assert.equal(await store.findLatestByTarget('card', '9'), null);

  const req = {
    id: 'req-hash',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { amount: 1 },
    updatedAt: new Date().toISOString(),
  };
  const requests = new ApprovalCoordinator({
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
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  await assert.rejects(
    () => requests.decide(ADMIN, 'req:req-hash', 'approve', { payloadHash: 'stale' }),
    (err) => err.status === 409,
  );
  assert.equal(req.status, 'needs-human');
});

test('legacy request approve writes approval.approved before apply and queues resume', async () => {
  const hubKey = makeKey('RS256', 'hub-legacy-approve-1');
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
    oidc,
  });
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue();
  const req = {
    id: 'req-legacy',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { monthlyUsd: 1 },
    updatedAt: new Date().toISOString(),
  };
  const order = [];
  const requests = {
    async get(id) {
      return id === req.id ? { ...req } : null;
    },
    async approve(id) {
      order.push('apply');
      req.status = 'approved';
      return { ...req, id };
    },
  };
  const approvals = new ApprovalCoordinator({
    requests,
    mentionQueue: queue,
    audit: {
      async append(event) {
        if (event.event === 'approval.approved') order.push('audit');
        return audit.append(event);
      },
    },
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const router = buildRouter({
    approvals,
    confirmations: approvals.confirmations,
    requests,
    audit,
    mentionQueue: queue,
  });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const approved = await fetch(`${base}/api/requests/${req.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${'H'.repeat(48)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ note: 'legacy approve' }),
    });
    assert.equal(approved.status, 200);
    assert.deepEqual(order, ['audit', 'apply']);
    assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
  } finally {
    server.close();
  }
});

test('legacy request approve does not apply when approval.approved cannot be written', async () => {
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
  });
  const req = {
    id: 'req-audit',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { monthlyUsd: 1 },
    updatedAt: new Date().toISOString(),
  };
  let applied = false;
  const requests = {
    async get(id) {
      return id === req.id ? { ...req } : null;
    },
    async approve() {
      applied = true;
      req.status = 'approved';
      return { ...req };
    },
  };
  const approvals = new ApprovalCoordinator({
    requests,
    mentionQueue: new MemoryMentionQueue(),
    audit: {
      async append() {
        throw new Error('audit down');
      },
    },
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const router = buildRouter({
    approvals,
    confirmations: approvals.confirmations,
    requests,
    mentionQueue: approvals.mentionQueue,
  });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const approved = await fetch(`${base}/api/requests/${req.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${'H'.repeat(48)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ note: 'legacy approve' }),
    });
    assert.equal(approved.status, 503);
    assert.equal(applied, false);
    assert.equal(req.status, 'needs-human');
  } finally {
    server.close();
  }
});

test('legacy request approve does not report success when resume is not queued', async () => {
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
  });
  const req = {
    id: 'req-resume',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { monthlyUsd: 1 },
    updatedAt: new Date().toISOString(),
  };
  const requests = {
    async get(id) {
      return id === req.id ? { ...req } : null;
    },
    async approve(id) {
      req.status = 'approved';
      return { ...req, id };
    },
  };
  const approvals = new ApprovalCoordinator({
    requests,
    mentionQueue: {
      async enqueue() {
        return { inserted: false, status: 'full' };
      },
    },
    audit: new FakeAudit(),
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const router = buildRouter({
    approvals,
    confirmations: approvals.confirmations,
    requests,
    audit: approvals.audit,
    mentionQueue: approvals.mentionQueue,
  });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const approved = await fetch(`${base}/api/requests/${req.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${'H'.repeat(48)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ note: 'legacy approve' }),
    });
    assert.equal(approved.status, 503);
  } finally {
    server.close();
  }
});

test('legacy request approve retries only the missing resume after apply', async () => {
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async () => null,
  });
  const req = {
    id: 'req-legacy-retry',
    slug: 'hub',
    kind: 'budget',
    status: 'needs-human',
    payload: { monthlyUsd: 1 },
    updatedAt: new Date().toISOString(),
  };
  let approveCalls = 0;
  let failResume = true;
  const queued = [];
  const requests = {
    async get(id) {
      return id === req.id ? { ...req } : null;
    },
    async approve(id) {
      approveCalls += 1;
      if (req.status === 'approved') {
        const err = new Error('cannot move request from approved to approved');
        err.status = 409;
        throw err;
      }
      req.status = 'approved';
      return { ...req, id };
    },
  };
  const approvals = new ApprovalCoordinator({
    requests,
    mentionQueue: {
      async enqueue(row) {
        if (failResume) return { inserted: false, status: 'full' };
        queued.push(row);
        return { inserted: true, id: row.id, postId: row.postId };
      },
    },
    audit: new FakeAudit(),
    confirmations: new ConfirmationStore(),
    store: new MemoryApprovalDecisionsStore(),
  });
  const router = buildRouter({
    approvals,
    confirmations: approvals.confirmations,
    requests,
    audit: approvals.audit,
    mentionQueue: approvals.mentionQueue,
  });
  const server = createServer(createHandler({ router, authenticator }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const approve = () =>
    fetch(`${base}/api/requests/${req.id}/approve`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${'H'.repeat(48)}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ note: 'legacy approve' }),
    });
  try {
    const first = await approve();
    assert.equal(first.status, 503);
    assert.equal(req.status, 'approved');
    assert.equal(approveCalls, 1);
    failResume = false;
    const retry = await approve();
    assert.equal(retry.status, 200);
    assert.equal(approveCalls, 1);
    assert.equal(queued.filter((row) => row.kind === 'approval.resumed').length, 1);
  } finally {
    server.close();
  }
});

test('an approved request without a resume row is not shown as resumed', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const req = {
    id: 'req-format',
    slug: 'hub',
    kind: 'support',
    status: 'approved',
    payload: { cardId: '15' },
    updatedAt: new Date().toISOString(),
  };
  await store.recordDecision({
    id: 'dec-format',
    targetKind: 'request',
    targetId: req.id,
    actionId: req.kind,
    state: 'approved',
    surface: 'pulse-assistant',
  });
  const approvals = new ApprovalCoordinator({
    requests: {
      async get(id) {
        return id === req.id ? { ...req } : null;
      },
      async list() {
        return [{ ...req }];
      },
    },
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    store,
  });
  const view = await approvals.getApproval(ADMIN, `req:${req.id}`);
  assert.equal(view.resumeStatus, 'none');
});

test('an approval does not report success when the resume row cannot be recorded', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '31',
    actionId: 'card.approve',
    summary: 'Card 31',
  });
  const updateResume = store.updateResume.bind(store);
  store.updateResume = async (id, patch) => {
    if (patch?.resumeEventId) return null;
    return updateResume(id, patch);
  };
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    store,
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:31', 'approve'),
    (err) => err.status === 503,
  );
});

test('two resume callers sharing one store write one resume row', async () => {
  const store = new MemoryApprovalDecisionsStore();
  const queue = new MemoryMentionQueue();
  const a = new ApprovalCoordinator({ mentionQueue: queue, audit: new FakeAudit(), store });
  const b = new ApprovalCoordinator({ mentionQueue: queue, audit: new FakeAudit(), store });
  const plan = {
    id: 'plan-race',
    actionId: 'cloud-power-pause',
    expiresAt: '2099-01-01T00:00:00.000Z',
  };
  await Promise.all([
    a.resumeVerifiedPlan({ plan, surface: 'teams', approverSubject: 'admin-a' }),
    b.resumeVerifiedPlan({ plan, surface: 'planka', approverSubject: 'admin-b' }),
  ]);
  assert.equal([...queue.rows.values()].filter((row) => row.kind === 'approval.resumed').length, 1);
});

test('an approval does not report success when resume delivery fails', async () => {
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '9',
    actionId: 'card.approve',
    summary: 'Card 9',
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: {
      async enqueue() {
        return { inserted: false, status: 'full' };
      },
    },
    audit: new FakeAudit(),
    store,
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:9', 'approve'),
    (err) => err.status === 503,
  );
  const latest = await store.findLatestByTarget('card', '9');
  assert.equal(latest.state, 'approved');
  assert.equal(latest.resumeEventId, null);
});

test('buildRouter accepts mentionQueue without an injected approvals coordinator', () => {
  assert.doesNotThrow(() => buildRouter({ mentionQueue: new MemoryMentionQueue() }));
});

test('a resume failure after apply retries resume without applying the request twice', async () => {
  const confirmations = new ConfirmationStore();
  const store = new MemoryApprovalDecisionsStore();
  const req = {
    id: 'req-resume',
    slug: 'hub',
    kind: 'support',
    status: 'needs-human',
    payload: { cardId: '15' },
    updatedAt: new Date().toISOString(),
  };
  let approveCalls = 0;
  let failResume = true;
  const queued = [];
  const approvals = new ApprovalCoordinator({
    requests: {
      async get() {
        return { ...req };
      },
      async approve() {
        approveCalls += 1;
        req.status = 'approved';
        return { ...req };
      },
    },
    mentionQueue: {
      async enqueue(row) {
        if (failResume) throw new Error('queue down');
        queued.push(row);
        return { inserted: true, id: row.id, postId: row.postId };
      },
    },
    audit: new FakeAudit(),
    confirmations,
    store,
  });
  await assert.rejects(
    () => confirmRequest(approvals, confirmations, 'req:req-resume'),
    (err) => err.status === 503,
  );
  assert.equal(req.status, 'approved');
  assert.equal(approveCalls, 1);
  const pendingResume = await store.findLatestByTarget('request', 'req-resume');
  assert.equal(pendingResume.state, 'approved');
  assert.equal(pendingResume.resumeEventId, null);
  failResume = false;
  const retry = await approvals.decide(ADMIN, 'req:req-resume', 'approve', {});
  assert.equal(retry.ok, true);
  assert.equal(approveCalls, 1);
  assert.equal(queued.filter((row) => row.kind === 'approval.resumed').length, 1);
});

test('a Planka plan approval does not report success when resume is not queued', async () => {
  const approvals = new ApprovalCoordinator({
    plans: {
      async handleApproval() {
        return {
          handled: true,
          ok: true,
          plan: {
            id: 'plan-1',
            actionId: 'cloud-power-pause',
            expiresAt: '2099-01-01T00:00:00.000Z',
          },
        };
      },
    },
    mentionQueue: {
      async enqueue() {
        return { inserted: false, status: 'full' };
      },
    },
    audit: new FakeAudit(),
    store: new MemoryApprovalDecisionsStore(),
    planka: {
      async call() {
        return {
          comments: [{ id: 'c-plan', userId: 'planka-admin', text: '## APPROVE PLAN 1' }],
        };
      },
    },
  });
  await assert.rejects(
    () =>
      approvals.handlePlankaComment({
        cardId: '15',
        text: '## APPROVE PLAN 1',
        messageId: 'c-plan',
      }),
    (err) => err.status === 503,
  );
});

test('a Teams plan approval does not report success when resume is not queued', async () => {
  const intake = new TeamsAdminIntake({
    enabled: true,
    appId: '22222222-3333-4444-5555-666666666666',
    tenantId: '11111111-2222-3333-4444-555555555555',
    allow: [
      {
        teamId: 'aaaa1111-bbbb-2222-cccc-333333333333',
        channelId: '19:adminchan0123456789@thread.tacv2',
      },
    ],
    verifier: {
      async verify() {
        return { serviceurl: 'https://smba.trafficmanager.net/amer/' };
      },
    },
    store: new MemoryMentionQueue(),
    chatIdentities: {
      async resolveHubAdminAuthor() {
        return { ok: true, keycloakSubject: 'admin-sub' };
      },
    },
    plans: {
      async handleApproval() {
        return {
          handled: true,
          ok: true,
          plan: { id: 'plan-teams', actionId: 'cloud-power-pause' },
        };
      },
    },
    approvals: {
      async requirePlanResume() {
        const err = new Error('approval resume was not queued');
        err.status = 503;
        throw err;
      },
    },
    audit: new FakeAudit(),
  });
  await assert.rejects(
    () =>
      intake.handleActivity({
        authorization: 'Bearer test-token',
        body: {
          type: 'message',
          id: '1733800000999',
          timestamp: '2026-12-10T18:00:00.000Z',
          serviceUrl: 'https://smba.trafficmanager.net/amer/',
          from: {
            id: '29:user-handle-1',
            aadObjectId: '77777777-8888-9999-aaaa-bbbbbbbbbbbb',
            role: 'user',
          },
          conversation: {
            id: '19:adminchan0123456789@thread.tacv2;messageid=1733800000001',
            conversationType: 'channel',
            tenantId: '11111111-2222-3333-4444-555555555555',
          },
          recipient: { id: '28:22222222-3333-4444-5555-666666666666' },
          text: '<at>Axle Admin Assistant</at> approve plan 1',
          entities: [
            {
              type: 'mention',
              mentioned: { id: '28:22222222-3333-4444-5555-666666666666' },
            },
          ],
          channelData: {
            tenant: { id: '11111111-2222-3333-4444-555555555555' },
            teamsTeamId: 'aaaa1111-bbbb-2222-cccc-333333333333',
            teamsChannelId: '19:adminchan0123456789@thread.tacv2',
          },
        },
      }),
    (err) => err.status === 503,
  );
});
