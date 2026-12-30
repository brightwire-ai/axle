import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalCoordinator, MemoryApprovalDecisionsStore } from '../src/approval-events.js';
import { ConfirmationStore, requestPayloadHash } from '../src/confirmations.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { FakeAudit } from './fakes.js';

const ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.com',
  subject: 'admin-sub',
  mfa: true,
};

function requestStore(row) {
  return {
    async get(id) {
      return id === row.id ? { ...row } : null;
    },
    async list() {
      return [{ ...row }];
    },
    async approve(id) {
      row.status = 'approved';
      return { ...row, id };
    },
    async reject(id) {
      row.status = 'rejected';
      return { ...row, id };
    },
  };
}

async function decideConfirmed(approvals, confirmations, principal, id, decision, body = {}) {
  try {
    return await approvals.decide(principal, id, decision, body);
  } catch (err) {
    if (err.status !== 403 || !err.details?.confirmationId) throw err;
    confirmations.accept({ id: err.details.confirmationId, subject: principal.subject });
    return approvals.decide(principal, id, decision, {
      ...body,
      confirmationId: err.details.confirmationId,
    });
  }
}

test('verified request approval queues exactly one approval.resumed row when plans are disabled', async () => {
  const queue = new MemoryMentionQueue();
  const audit = new FakeAudit();
  const confirmations = new ConfirmationStore();
  const req = {
    id: 'req-1',
    slug: 'hub',
    kind: 'support',
    status: 'needs-human',
    payload: { cardId: '15' },
    updatedAt: new Date().toISOString(),
  };
  const approvals = new ApprovalCoordinator({
    plans: null,
    requests: requestStore(req),
    mentionQueue: queue,
    audit,
    confirmations,
    store: new MemoryApprovalDecisionsStore(),
  });
  const first = await decideConfirmed(approvals, confirmations, ADMIN, 'req:req-1', 'approve', {
    payloadHash: '',
  });
  assert.equal(first.ok, true);
  assert.equal(first.resume.triggered, true);
  const rows = [...queue.rows.values()].filter((r) => r.kind === 'approval.resumed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, '');
  await assert.rejects(
    () => decideConfirmed(approvals, confirmations, ADMIN, 'req:req-1', 'approve'),
    (err) => err.status === 409,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
  assert.ok(audit.events.some((e) => e.event === 'approval.duplicate_refused'));
});

test('expired approval returns 410, is audited, and does not resume', async () => {
  const queue = new MemoryMentionQueue();
  const audit = new FakeAudit();
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '15',
    actionId: 'support',
    expiresAt: '2020-01-01T00:00:00.000Z',
    summary: 'Card 15',
  });
  const approvals = new ApprovalCoordinator({
    mentionQueue: queue,
    audit,
    store,
    now: () => Date.parse('2026-12-30T00:00:00.000Z'),
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'card:15', 'approve', {}, { surface: 'planka' }),
    (err) => err.status === 410,
  );
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 0);
  assert.ok(audit.events.some((e) => e.event === 'approval.expired_refused'));
});

test('card approval resumes when plans are disabled', async () => {
  const queue = new MemoryMentionQueue();
  const store = new MemoryApprovalDecisionsStore();
  await store.putPending({
    targetKind: 'card',
    targetId: '22',
    actionId: 'support',
    summary: 'Card 22',
  });
  const approvals = new ApprovalCoordinator({
    plans: null,
    mentionQueue: queue,
    audit: new FakeAudit(),
    store,
  });
  const result = await approvals.decide(ADMIN, 'card:22', 'approve');
  assert.equal(result.resume.triggered, true);
  assert.equal([...queue.rows.values()].filter((r) => r.kind === 'approval.resumed').length, 1);
});

test('chat-unverified assistant principal cannot approve', async () => {
  const approvals = new ApprovalCoordinator({
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    store: new MemoryApprovalDecisionsStore(),
  });
  await assert.rejects(
    () =>
      approvals.decide(
        { kind: 'assistant', role: 'hub-admin', binding: 'hub', email: 'bot@example.com' },
        'card:1',
        'approve',
      ),
    (err) => err.status === 403,
  );
});

test('request confirmation is bound to the payload hash and an unknown id is refused', async () => {
  const confirmations = new ConfirmationStore();
  const req = {
    id: 'req-t3',
    slug: 'hub',
    kind: 'image-pin',
    status: 'needs-human',
    payload: { image: 'example' },
    updatedAt: new Date().toISOString(),
  };
  const approvals = new ApprovalCoordinator({
    requests: requestStore(req),
    mentionQueue: new MemoryMentionQueue(),
    audit: new FakeAudit(),
    confirmations,
    store: new MemoryApprovalDecisionsStore(),
  });
  await assert.rejects(
    () => approvals.decide(ADMIN, 'req:req-t3', 'approve', { confirmationId: 'anything' }),
    (err) => err.status === 403,
  );
  const first = await approvals.decide(ADMIN, 'req:req-t3', 'approve', {}).catch((err) => err);
  assert.equal(first.status, 403);
  assert.ok(first.details?.confirmationId);
  confirmations.accept({ id: first.details.confirmationId, subject: ADMIN.subject });
  const ok = await approvals.decide(ADMIN, 'req:req-t3', 'approve', {
    confirmationId: first.details.confirmationId,
  });
  assert.equal(ok.ok, true);
  assert.equal(requestPayloadHash(req).length, 64);
});
