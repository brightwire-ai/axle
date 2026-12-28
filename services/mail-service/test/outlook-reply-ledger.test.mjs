import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { postgresReplyLedger, stuckOutlookSends } from '../src/outlook-reply-ledger.mjs';

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(
    await readFile(new URL('../migrations/001-outlook-reply.sql', import.meta.url), 'utf8'),
  );
  const conn = {
    query: async (sql, params) => {
      const r = await db.query(sql, params);
      return { rows: r.rows, rowCount: r.affectedRows };
    },
    release() {},
  };
  const pool = { ...conn, connect: async () => conn };
  const ledger = postgresReplyLedger(pool);
  return { db, ledger, pool };
}
const row = {
  tenant: 'test',
  mailboxId: 'mailbox-id',
  inboundId: 'inbound-1',
  conversationId: 'thread-1',
};

test('database persists claims, fences expired workers, retains pending sends and enforces conversation cap', async (t) => {
  const { db, ledger } = await fixture(t);
  const first = await ledger.claim(row, 1);
  assert.equal(first.status, 'claimed');
  assert.equal((await ledger.claim(row, 1)).status, 'in-progress');
  const second = { ...row, inboundId: 'inbound-2' };
  assert.equal((await ledger.claim(second, 1)).status, 'conversation-muted');
  await db.exec("UPDATE outlook_reply_claim SET acquired_at = now() - interval '46 minutes'");
  const next = await ledger.claim(row, 1);
  assert.notEqual(next.owner, first.owner);
  assert.equal(await ledger.arm(row, first.owner, 'obsolete-draft'), false);
  assert.equal(await ledger.arm(row, next.owner, 'immutable-draft'), true);
  await ledger.release(row, next.owner);
  assert.equal((await ledger.claim(row, 1)).status, 'pending-reconciliation');
  await db.exec("UPDATE outlook_reply_claim SET acquired_at = now() - interval '2 days'");
  assert.equal((await ledger.claim(row, 1)).status, 'pending-reconciliation');
  await assert.rejects(ledger.accept(row, first.owner));
  await ledger.accept(row, next.owner);
  assert.equal((await ledger.claim(row, 1)).status, 'already-accepted');
  assert.equal((await ledger.claim(second, 1)).status, 'claimed');
});
test('a definite send failure can drop its claim, and an old sending claim is reported in place', async (t) => {
  const { db, ledger, pool } = await fixture(t);
  const claim = await ledger.claim(row, 1);
  assert.equal(await ledger.arm(row, claim.owner, 'draft-1'), true);
  assert.equal(await ledger.abort(row, claim.owner, 'other-draft'), false);
  assert.equal((await ledger.claim(row, 1)).status, 'pending-reconciliation');
  assert.equal(await ledger.abort(row, claim.owner, 'draft-1'), true);
  const again = await ledger.claim(row, 1);
  assert.equal(again.status, 'claimed');
  assert.equal(await ledger.arm(row, again.owner, 'draft-2'), true);
  assert.deepEqual(await stuckOutlookSends(pool, 45), []);
  await db.exec("UPDATE outlook_reply_claim SET acquired_at = now() - interval '46 minutes'");
  const stuck = await stuckOutlookSends(pool, 45);
  assert.equal(stuck.length, 1);
  assert.equal(stuck[0].tenant, row.tenant);
  assert.equal(stuck[0].inboundId, row.inboundId);
  assert.equal((await ledger.claim(row, 1)).status, 'pending-reconciliation');
});
test('same IDs in different tenants or mailboxes have independent claims', async (t) => {
  const { ledger } = await fixture(t);
  for (const r of [row, { ...row, tenant: 'another' }, { ...row, mailboxId: 'another' }]) {
    assert.equal((await ledger.claim(r, 1)).status, 'claimed');
  }
  await assert.rejects(
    ledger.claim({ ...row, conversationId: 'different-thread' }, 1),
    /conversation mismatch/,
  );
});

test('receiver, reviewer and governed ports preserve admission, actor, review and duplicate boundaries', async (t) => {
  const { postgresOutlookRecords } = await import('../src/outlook-inbound-store.mjs');
  const { db } = await fixture(t);
  await db.exec(
    await readFile(new URL('../migrations/002-outlook-inbound.sql', import.meta.url), 'utf8'),
  );
  const conn = { query: (sql, params) => db.query(sql, params), release() {} };
  const audits = [];
  const { receiver, reviewer, governed } = postgresOutlookRecords(
    { ...conn, connect: async () => conn },
    { audit: (entry) => audits.push(entry) },
  );
  const binding = {
    slug: 'test',
    tenantId: 'directory',
    mailboxId: 'mailbox-id',
    maxSenderPerHour: 1,
  };
  const inbound = {
    ...row,
    inboundId: '0'.repeat(64),
    messageId: 'graph-id',
    tenantId: 'directory',
    actor: 'member',
    from: 'member@example.org',
    to: ['agent@example.org'],
    cc: [],
    message: 'A request',
    review: { decision: 'approved', digest: 'untrusted' },
  };
  const first = await receiver.accept(binding, inbound);
  assert.equal(first.review, undefined);
  assert.deepEqual(await receiver.accept(binding, inbound), first);
  assert.equal((await governed.readInbound('test', 'mailbox-id', inbound.inboundId)).review, null);
  assert.equal(await governed.readInbound('other', 'mailbox-id', inbound.inboundId), null);
  await assert.rejects(
    receiver.accept(binding, { ...inbound, inboundId: '1'.repeat(64), messageId: 'second' }),
    /rate limit/,
  );
  await assert.rejects(
    receiver.read({ ...binding, tenantId: 'other' }, inbound.inboundId),
    /binding changed/,
  );
  const context = {
    channel: 'email',
    persona: 'reviewer',
    tenant: 'test',
    actor: 'member',
    inboundId: inbound.inboundId,
    conversationId: inbound.conversationId,
  };
  const replyBinding = {
    ...binding,
    tenant: 'test',
    enabled: true,
    mailbox: 'agent@example.org',
    domains: ['example.org'],
    maxRecipients: 25,
  };
  await assert.rejects(
    reviewer.approve({ ...context, persona: 'main' }, replyBinding, inbound.inboundId, 'Done'),
    /reviewer/,
  );
  await assert.rejects(
    reviewer.approve({ ...context, actor: 'another' }, replyBinding, inbound.inboundId, 'Done'),
    /mismatch/,
  );
  await reviewer.approve(context, replyBinding, inbound.inboundId, 'Done');
  const reviewed = await governed.readInbound('test', 'mailbox-id', inbound.inboundId);
  assert.equal(reviewed.review.decision, 'approved');
  assert.equal(reviewed.review.reviewer, 'reviewer');
  assert.equal(reviewed.review.actor, context.actor);
  assert.match(reviewed.review.at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(reviewed.review.digest.length, 64);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'outlook.inbound.review.approved');
  assert.equal(audits[0].actor, context.actor);
  assert.equal(audits[0].priorDigest, null);
  assert.equal(Object.hasOwn(audits[0], 'message'), false);
  await reviewer.approve(context, replyBinding, inbound.inboundId, 'Done, with an edit');
  const edited = await governed.readInbound('test', 'mailbox-id', inbound.inboundId);
  assert.equal(edited.review.editedFrom.digest, reviewed.review.digest);
  assert.equal(edited.review.editedFrom.actor, context.actor);
  assert.equal(audits[1].event, 'outlook.inbound.review.edited');
  assert.equal(audits[1].priorDigest, reviewed.review.digest);
  assert.equal((await receiver.read(binding, inbound.inboundId)).review, undefined);
});
