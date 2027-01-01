// Regression coverage for PostgreSQL delegated follow-up clock conversion.
// Stale pending promotion and default delivery times must accept millisecond clocks.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PgDelegatedFollowupStore } from '../src/delegated-followup.js';

const HUB_A = 'hub-a';
const HUB_B = 'hub-b';
const SUB_A = 'sub-owner-a';
const EMAIL_A = 'owner-a@example.test';
const DOOR = 'openwebui';

let db;
let pool;
let store;

function linkInput(overrides = {}) {
  return {
    hubSlug: HUB_A,
    door: DOOR,
    conversationId: 'conv-a',
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    cardId: 'card-a',
    ...overrides,
  };
}

function eventInput(link, overrides = {}) {
  return {
    linkId: link.id,
    hubSlug: link.hubSlug,
    door: link.door,
    conversationId: link.conversationId,
    principalSubject: link.principalSubject,
    principalEmail: link.principalEmail,
    transitionKey: 'runner:card-a:succeeded',
    transitionKind: 'runner_succeeded',
    summary: 'Delegated work succeeded.',
    deliveryMode: 'push',
    deliveryState: 'pending',
    ...overrides,
  };
}

async function setEventCreatedAt(id, iso) {
  await db.query(
    'UPDATE delegated_followup_events SET created_at = $2::timestamptz WHERE id = $1',
    [id, iso],
  );
}

before(async () => {
  db = new PGlite();
  const ddl = await readFile(new URL('../src/schema.sql', import.meta.url), 'utf8');
  await db.exec(ddl);
  pool = { query: (sql, params) => db.query(sql, params) };
  store = new PgDelegatedFollowupStore(pool);
});

beforeEach(async () => {
  await db.exec('TRUNCATE delegated_followup_events, delegated_work_links CASCADE');
});

after(async () => {
  await db.close();
});

test('promoteStalePendingToInbox moves pending events at or before the cutoff', async () => {
  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  const clocked = new PgDelegatedFollowupStore(pool, { now: () => nowMs });
  const linkA = await clocked.upsertLink(linkInput({ cardId: 'card-stale-a' }));
  const linkB = await clocked.upsertLink(
    linkInput({ hubSlug: HUB_B, cardId: 'card-stale-b', conversationId: 'conv-b' }),
  );

  const stale = await clocked.recordFollowupEvent(eventInput(linkA, { transitionKey: 'k-stale' }));
  const atCutoff = await clocked.recordFollowupEvent(
    eventInput(linkA, { transitionKey: 'k-cutoff' }),
  );
  const fresh = await clocked.recordFollowupEvent(eventInput(linkA, { transitionKey: 'k-fresh' }));
  const inbox = await clocked.recordFollowupEvent(
    eventInput(linkA, {
      transitionKey: 'k-inbox',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );
  const otherHub = await clocked.recordFollowupEvent(
    eventInput(linkB, { transitionKey: 'k-hub-b' }),
  );
  await setEventCreatedAt(stale.event.id, '2026-06-01T11:58:00.000Z');
  await setEventCreatedAt(atCutoff.event.id, '2026-06-01T11:59:00.000Z');
  await setEventCreatedAt(fresh.event.id, '2026-06-01T11:59:30.000Z');
  await setEventCreatedAt(inbox.event.id, '2026-06-01T11:00:00.000Z');
  await setEventCreatedAt(otherHub.event.id, '2026-06-01T11:00:00.000Z');

  const first = await clocked.promoteStalePendingToInbox({
    hubSlug: HUB_A,
    olderThanMs: 60_000,
    limit: 1,
  });
  assert.equal(first.length, 1);
  assert.equal(first[0].id, stale.event.id);
  assert.equal(first[0].deliveryState, 'inbox');
  assert.equal(first[0].deliveryMode, 'inbox');

  const second = await clocked.promoteStalePendingToInbox({
    hubSlug: HUB_A,
    olderThanMs: 60_000,
    limit: 10,
  });
  assert.deepEqual(
    second.map((row) => row.id),
    [atCutoff.event.id],
  );
  assert.equal((await clocked.getFollowupById(fresh.event.id)).deliveryState, 'pending');
  assert.equal((await clocked.getFollowupById(inbox.event.id)).deliveryState, 'inbox');
  assert.equal((await clocked.getFollowupById(otherHub.event.id)).deliveryState, 'pending');

  const third = await clocked.promoteStalePendingToInbox({
    hubSlug: HUB_A,
    olderThanMs: 60_000,
  });
  assert.deepEqual(third, []);
});

test('promoteStalePendingToInbox uses the default clock to reach the inbox', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-default-clock' }));
  const pending = await store.recordFollowupEvent(
    eventInput(link, { transitionKey: 'k-default-clock' }),
  );
  await setEventCreatedAt(pending.event.id, new Date(Date.now() - 120_000).toISOString());

  const promoted = await store.promoteStalePendingToInbox({ olderThanMs: 60_000 });
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].id, pending.event.id);
  assert.equal(promoted[0].deliveryState, 'inbox');
  assert.equal((await store.getFollowupById(pending.event.id)).deliveryState, 'inbox');
});

test('markFollowupDelivered stores an explicit time, the default time, and null', async () => {
  const nowMs = Date.parse('2026-06-01T15:04:05.000Z');
  const clocked = new PgDelegatedFollowupStore(pool, { now: () => nowMs });
  const link = await clocked.upsertLink(linkInput({ cardId: 'card-deliver' }));
  const explicit = await clocked.recordFollowupEvent(
    eventInput(link, {
      transitionKey: 'k-ex',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );
  const fallback = await clocked.recordFollowupEvent(
    eventInput(link, {
      transitionKey: 'k-def',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );
  const numeric = await clocked.recordFollowupEvent(
    eventInput(link, {
      transitionKey: 'k-num',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );
  const cleared = await clocked.recordFollowupEvent(
    eventInput(link, {
      transitionKey: 'k-null',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );

  const withExplicit = await clocked.markFollowupDelivered(explicit.event.id, {
    deliveryMode: 'push',
    deliveryState: 'pushed',
    deliveredAt: '2026-06-01T15:00:00.000Z',
  });
  assert.equal(withExplicit.deliveredAt, '2026-06-01T15:00:00.000Z');

  const withDefault = await clocked.markFollowupDelivered(fallback.event.id, {
    deliveryMode: 'inbox',
    deliveryState: 'inbox',
  });
  assert.equal(withDefault.deliveredAt, '2026-06-01T15:04:05.000Z');

  const withNumeric = await clocked.markFollowupDelivered(numeric.event.id, {
    deliveryMode: 'push',
    deliveryState: 'pushed',
    deliveredAt: nowMs,
  });
  assert.equal(withNumeric.deliveredAt, '2026-06-01T15:04:05.000Z');

  const withNull = await clocked.markFollowupDelivered(cleared.event.id, {
    deliveryMode: 'inbox',
    deliveryState: 'inbox',
    deliveredAt: null,
  });
  assert.equal(withNull.deliveredAt, null);
});

test('markFollowupDelivered records the default clock time', async () => {
  const before = Date.now();
  const link = await store.upsertLink(linkInput({ cardId: 'card-default-deliver' }));
  const recorded = await store.recordFollowupEvent(
    eventInput(link, {
      transitionKey: 'k-default-deliver',
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
    }),
  );
  const marked = await store.markFollowupDelivered(recorded.event.id, {
    deliveryMode: 'push',
    deliveryState: 'pushed',
  });
  const after = Date.now();
  assert.ok(marked.deliveredAt);
  const deliveredMs = Date.parse(marked.deliveredAt);
  assert.ok(deliveredMs >= before - 1000);
  assert.ok(deliveredMs <= after + 1000);
});
