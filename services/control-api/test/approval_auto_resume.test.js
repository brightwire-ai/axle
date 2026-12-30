import assert from 'node:assert/strict';
import test from 'node:test';
import { ApprovalCoordinator, MemoryApprovalDecisionsStore } from '../src/approval-events.js';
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

test('verified request approval queues exactly one approval.resumed row when plans are disabled', async () => {
  const queue = new MemoryMentionQueue();
  const audit = new FakeAudit();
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
    store: new MemoryApprovalDecisionsStore(),
  });
  const first = await approvals.decide(ADMIN, 'req:req-1', 'approve', {
    surface: 'pulse-assistant',
    payloadHash: '',
  });
  assert.equal(first.ok, true);
  assert.equal(first.resume.triggered, true);
  const rows = [...queue.rows.values()].filter((r) => r.kind === 'approval.resumed');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, '');
  await assert.rejects(
    () => approvals.decide(ADMIN, 'req:req-1', 'approve', { surface: 'pulse-assistant' }),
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
    () => approvals.decide(ADMIN, 'card:15', 'approve', { surface: 'planka' }),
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
  const result = await approvals.decide(ADMIN, 'card:22', 'approve', {
    surface: 'pulse-assistant',
  });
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
        { surface: 'pulse-assistant' },
      ),
    (err) => err.status === 403,
  );
});
