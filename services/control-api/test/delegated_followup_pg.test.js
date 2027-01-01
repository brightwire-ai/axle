// PgDelegatedFollowupStore against schema.sql via PGlite.
// Covers link upsert/lookup, inbox isolation, delivery, acknowledgment, and cascade.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PgDelegatedFollowupStore } from '../src/delegated-followup.js';

const HUB_A = 'hub-a';
const HUB_B = 'hub-b';
const SUB_A = 'sub-owner-a';
const SUB_B = 'sub-owner-b';
const EMAIL_A = 'owner-a@example.test';
const EMAIL_B = 'owner-b@example.test';
const REPO = 'example-org/example-repo';
const DOOR = 'openwebui';
const DOOR_B = 'other-door';

let db;
let pool;
let store;

function linkInput(overrides = {}) {
  return {
    hubSlug: HUB_A,
    door: DOOR,
    conversationId: 'conv-a',
    turnId: 'turn-a',
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    principalActor: 'human:owner-a',
    cardId: 'card-a',
    runnerId: '',
    repo: '',
    prNumber: null,
    prUrl: '',
    ownerAgent: '',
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
    cardId: link.cardId,
    runnerId: link.runnerId,
    repo: link.repo,
    prNumber: link.prNumber,
    summary: 'Delegated work succeeded.',
    deliveryMode: 'inbox',
    deliveryState: 'inbox',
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

test('constructor rejects a missing pool', () => {
  assert.throws(() => new PgDelegatedFollowupStore(), /needs a pool/);
});

test('upsert matches later writes by card, runner, or repository and pull request', async () => {
  const byCard = await store.upsertLink(linkInput({ cardId: 'card-match' }));
  const cardAgain = await store.upsertLink(
    linkInput({ cardId: 'card-match', turnId: 'turn-card-2', runnerId: 'runner-from-card' }),
  );
  assert.equal(cardAgain.id, byCard.id);
  assert.equal(cardAgain.runnerId, 'runner-from-card');

  const byRunner = await store.upsertLink(
    linkInput({ cardId: '', runnerId: 'runner-match', conversationId: 'conv-runner' }),
  );
  const runnerAgain = await store.upsertLink(
    linkInput({
      cardId: 'card-from-runner',
      runnerId: 'runner-match',
      conversationId: 'conv-runner',
    }),
  );
  assert.equal(runnerAgain.id, byRunner.id);
  assert.equal(runnerAgain.cardId, 'card-from-runner');

  const byPr = await store.upsertLink(
    linkInput({
      cardId: '',
      conversationId: 'conv-pr',
      repo: 'Example-Org/Example-Repo',
      prNumber: 17,
      prUrl: 'https://github.com/Example-Org/Example-Repo/pull/17',
    }),
  );
  const prAgain = await store.upsertLink(
    linkInput({
      cardId: 'card-from-pr',
      conversationId: 'conv-pr',
      repo: 'example-org/example-repo',
      prNumber: 17,
    }),
  );
  assert.equal(prAgain.id, byPr.id);
  assert.equal(prAgain.cardId, 'card-from-pr');

  const unrelated = await store.upsertLink(
    linkInput({
      cardId: '',
      runnerId: '',
      repo: '',
      prNumber: null,
      conversationId: 'conv-empty',
    }),
  );
  assert.notEqual(unrelated.id, byCard.id);
  assert.notEqual(unrelated.id, byRunner.id);
  assert.notEqual(unrelated.id, byPr.id);
  const emptyAgain = await store.upsertLink(
    linkInput({
      cardId: '',
      runnerId: '',
      repo: '',
      prNumber: null,
      conversationId: 'conv-empty',
    }),
  );
  assert.notEqual(emptyAgain.id, unrelated.id);
});

test('upsert creates a separate link when hub, subject, email, or conversation differs', async () => {
  const original = await store.upsertLink(linkInput({ cardId: 'card-scope' }));
  const otherHub = await store.upsertLink(linkInput({ cardId: 'card-scope', hubSlug: HUB_B }));
  const otherSub = await store.upsertLink(
    linkInput({ cardId: 'card-scope', principalSubject: SUB_B }),
  );
  const otherEmail = await store.upsertLink(
    linkInput({ cardId: 'card-scope', principalEmail: EMAIL_B }),
  );
  const otherConv = await store.upsertLink(
    linkInput({ cardId: 'card-scope', conversationId: 'conv-other' }),
  );
  const ids = new Set([original.id, otherHub.id, otherSub.id, otherEmail.id, otherConv.id]);
  assert.equal(ids.size, 5);

  const sameEmail = await store.upsertLink(
    linkInput({ cardId: 'card-scope', principalEmail: '  Owner-A@Example.TEST  ' }),
  );
  assert.equal(sameEmail.id, original.id);
  assert.equal(sameEmail.principalEmail, EMAIL_A);
});

test('repeat upsert keeps the link id and preserves empty fields while replacing supplied ones', async () => {
  const created = await store.upsertLink(
    linkInput({
      cardId: 'card-keep',
      runnerId: 'runner-keep',
      repo: REPO,
      prNumber: 9,
      prUrl: `https://github.com/${REPO}/pull/9`,
      ownerAgent: 'agent-a',
      door: DOOR,
      turnId: 'turn-keep',
    }),
  );
  const updated = await store.upsertLink(
    linkInput({
      cardId: 'card-keep',
      runnerId: '',
      repo: '',
      prNumber: null,
      prUrl: '',
      ownerAgent: '',
      door: '',
      turnId: '',
    }),
  );
  assert.equal(updated.id, created.id);
  assert.equal(updated.runnerId, 'runner-keep');
  assert.equal(updated.repo, REPO);
  assert.equal(updated.prNumber, 9);
  assert.equal(updated.prUrl, `https://github.com/${REPO}/pull/9`);
  assert.equal(updated.ownerAgent, 'agent-a');
  assert.equal(updated.door, DOOR);
  assert.equal(updated.turnId, 'turn-keep');

  const replaced = await store.upsertLink(
    linkInput({
      cardId: 'card-keep',
      runnerId: 'runner-new',
      repo: REPO,
      prNumber: 11,
      prUrl: `https://github.com/${REPO}/pull/11`,
      ownerAgent: 'agent-b',
      door: DOOR_B,
      turnId: 'turn-new',
    }),
  );
  assert.equal(replaced.id, created.id);
  assert.equal(replaced.runnerId, 'runner-new');
  assert.equal(replaced.prNumber, 11);
  assert.equal(replaced.ownerAgent, 'agent-b');
  assert.equal(replaced.door, DOOR_B);
  assert.equal(replaced.turnId, 'turn-new');

  const closed = await store.updateLink(created.id, { state: 'closed' });
  assert.equal(closed.id, created.id);
  assert.equal(closed.state, 'closed');
  assert.equal(closed.runnerId, 'runner-new');
  assert.equal(closed.repo, REPO);
  assert.equal(closed.prNumber, 11);
  assert.equal(closed.cardId, 'card-keep');
  assert.equal(closed.principalEmail, EMAIL_A);
});

test('lookups filter by hub and identifier and return empty or null when missing', async () => {
  const hubA = await store.upsertLink(
    linkInput({ cardId: 'card-find', runnerId: 'runner-find', repo: REPO, prNumber: 21 }),
  );
  await store.upsertLink(
    linkInput({
      hubSlug: HUB_B,
      cardId: 'card-find',
      runnerId: 'runner-find',
      repo: REPO,
      prNumber: 21,
      conversationId: 'conv-b',
    }),
  );

  const cards = await store.findLinksByCard(HUB_A, 'card-find');
  assert.deepEqual(
    cards.map((row) => row.id),
    [hubA.id],
  );
  assert.deepEqual(await store.findLinksByCard(HUB_A, ''), []);
  assert.deepEqual(await store.findLinksByCard(HUB_A, 'missing-card'), []);

  const runners = await store.findLinksByRunner(HUB_A, 'runner-find');
  assert.deepEqual(
    runners.map((row) => row.id),
    [hubA.id],
  );
  assert.deepEqual(await store.findLinksByRunner(HUB_A, ''), []);

  const prs = await store.findLinksByPr('EXAMPLE-ORG/EXAMPLE-REPO', 21);
  assert.equal(prs.length, 2);
  assert.deepEqual(await store.findLinksByPr(REPO, 0), []);
  assert.deepEqual(await store.findLinksByPr(REPO, -3), []);
  assert.deepEqual(await store.findLinksByPr(REPO, 1.5), []);
  assert.deepEqual(await store.findLinksByPr('', 21), []);

  assert.equal((await store.getLinkById(hubA.id)).id, hubA.id);
  assert.equal(await store.getLinkById('missing-link'), null);
  assert.equal(await store.getFollowupById('missing-event'), null);
  assert.equal(await store.updateLink('missing-link', { state: 'closed' }), null);
});

test('listActiveLinksWithPr excludes closed links and links without a pull request', async () => {
  const never = await store.upsertLink(
    linkInput({ cardId: 'card-never', repo: REPO, prNumber: 31, conversationId: 'conv-never' }),
  );
  const older = await store.upsertLink(
    linkInput({ cardId: 'card-older', repo: REPO, prNumber: 32, conversationId: 'conv-older' }),
  );
  const newer = await store.upsertLink(
    linkInput({ cardId: 'card-newer', repo: REPO, prNumber: 33, conversationId: 'conv-newer' }),
  );
  await store.upsertLink(linkInput({ cardId: 'card-nopr', conversationId: 'conv-nopr' }));
  const closed = await store.upsertLink(
    linkInput({ cardId: 'card-closed', repo: REPO, prNumber: 34, conversationId: 'conv-closed' }),
  );
  await store.updateLink(closed.id, { state: 'closed' });
  await store.upsertLink(
    linkInput({
      hubSlug: HUB_B,
      cardId: 'card-other-hub',
      repo: REPO,
      prNumber: 35,
      conversationId: 'conv-other-hub',
    }),
  );
  await store.updateLink(older.id, { lastReconciledAt: '2026-01-01T00:00:00.000Z' });
  await store.updateLink(newer.id, { lastReconciledAt: '2026-06-01T00:00:00.000Z' });

  const listed = await store.listActiveLinksWithPr({ hubSlug: HUB_A });
  assert.deepEqual(
    listed.map((row) => row.id),
    [never.id, older.id, newer.id],
  );

  const limited = await store.listActiveLinksWithPr({ hubSlug: HUB_A, limit: 2 });
  assert.deepEqual(
    limited.map((row) => row.id),
    [never.id, older.id],
  );

  for (let i = 0; i < 201; i++) {
    await store.upsertLink(
      linkInput({
        cardId: `card-cap-${i}`,
        repo: REPO,
        prNumber: 1000 + i,
        conversationId: `conv-cap-${i}`,
      }),
    );
  }
  const capped = await store.listActiveLinksWithPr({ limit: 1000 });
  assert.equal(capped.length, 200);
});

test('recordFollowupEvent deduplicates a transition on one link and rejects invalid writes', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-event' }));
  const first = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-dup' }));
  assert.equal(first.inserted, true);
  const second = await store.recordFollowupEvent(
    eventInput(link, { transitionKey: 'k-dup', summary: 'Changed summary must not replace.' }),
  );
  assert.equal(second.inserted, false);
  assert.equal(second.event.id, first.event.id);
  assert.equal(second.event.summary, first.event.summary);
  assert.equal(second.event.createdAt, first.event.createdAt);

  const other = await store.upsertLink(
    linkInput({ cardId: 'card-event-2', conversationId: 'conv-event-2' }),
  );
  const separate = await store.recordFollowupEvent(eventInput(other, { transitionKey: 'k-dup' }));
  assert.equal(separate.inserted, true);
  assert.notEqual(separate.event.id, first.event.id);

  await assert.rejects(
    () => store.recordFollowupEvent(eventInput(link, { transitionKind: 'not-a-kind' })),
    /transition_kind|check/i,
  );
  await assert.rejects(
    () =>
      store.recordFollowupEvent(
        eventInput(link, { linkId: 'missing-parent', transitionKey: 'k-missing' }),
      ),
    /foreign key|violat/i,
  );
});

test('listInbox and collectInbox return only events for the exact hub, subject, and email', async () => {
  const linkA = await store.upsertLink(linkInput({ cardId: 'card-inbox-a' }));
  const linkDoor = await store.upsertLink(
    linkInput({ cardId: 'card-inbox-door', door: DOOR_B, conversationId: 'conv-door' }),
  );
  const linkConv = await store.upsertLink(
    linkInput({ cardId: 'card-inbox-conv', conversationId: 'conv-other' }),
  );
  const linkB = await store.upsertLink(
    linkInput({
      cardId: 'card-inbox-b',
      principalSubject: SUB_B,
      principalEmail: EMAIL_B,
      conversationId: 'conv-b',
    }),
  );
  const linkHub = await store.upsertLink(
    linkInput({ hubSlug: HUB_B, cardId: 'card-inbox-hub', conversationId: 'conv-hub' }),
  );

  const evA = await store.recordFollowupEvent(eventInput(linkA, { transitionKey: 'k-a' }));
  await store.recordFollowupEvent(eventInput(linkDoor, { transitionKey: 'k-door' }));
  await store.recordFollowupEvent(eventInput(linkConv, { transitionKey: 'k-conv' }));
  await store.recordFollowupEvent(eventInput(linkB, { transitionKey: 'k-b' }));
  await store.recordFollowupEvent(eventInput(linkHub, { transitionKey: 'k-hub' }));

  const listed = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: '  Owner-A@Example.TEST ',
  });
  assert.deepEqual(listed.map((row) => row.transitionKey).sort(), ['k-a', 'k-conv', 'k-door']);

  const byDoor = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    door: DOOR,
  });
  assert.deepEqual(byDoor.map((row) => row.transitionKey).sort(), ['k-a', 'k-conv']);

  const byConv = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    conversationId: 'conv-a',
  });
  assert.deepEqual(
    byConv.map((row) => row.id),
    [evA.event.id],
  );

  const collected = await store.collectInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    door: DOOR,
    conversationId: 'conv-a',
  });
  assert.deepEqual(
    collected.map((row) => row.id),
    [evA.event.id],
  );
  const remainingB = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_B,
    principalEmail: EMAIL_B,
  });
  assert.equal(remainingB.length, 1);
});

test('collectInbox returns oldest events first without repeating them across batches', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-batch' }));
  const other = await store.upsertLink(
    linkInput({
      cardId: 'card-batch-other',
      principalSubject: SUB_B,
      principalEmail: EMAIL_B,
      conversationId: 'conv-b',
    }),
  );
  const first = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-1' }));
  const second = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-2' }));
  const third = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-3' }));
  const otherEv = await store.recordFollowupEvent(eventInput(other, { transitionKey: 'k-other' }));
  await setEventCreatedAt(first.event.id, '2026-01-01T00:00:00.000Z');
  await setEventCreatedAt(second.event.id, '2026-01-02T00:00:00.000Z');
  await setEventCreatedAt(third.event.id, '2026-01-03T00:00:00.000Z');

  const batch1 = await store.collectInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    limit: 2,
  });
  assert.deepEqual(
    batch1.map((row) => row.id),
    [first.event.id, second.event.id],
  );
  const batch2 = await store.collectInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    limit: 2,
  });
  assert.deepEqual(
    batch2.map((row) => row.id),
    [third.event.id],
  );
  const batch3 = await store.collectInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    limit: 2,
  });
  assert.deepEqual(batch3, []);

  const hidden = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
  });
  assert.deepEqual(hidden, []);
  const shown = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
    includeCollected: true,
  });
  assert.deepEqual(
    shown.map((row) => row.id),
    [first.event.id, second.event.id, third.event.id],
  );

  const otherInbox = await store.listInbox({
    hubSlug: HUB_A,
    principalSubject: SUB_B,
    principalEmail: EMAIL_B,
  });
  assert.deepEqual(
    otherInbox.map((row) => row.id),
    [otherEv.event.id],
  );
});

test('ackFollowup refuses missing or foreign events and preserves the first acknowledgment time', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-ack' }));
  const recorded = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-ack' }));
  const id = recorded.event.id;

  assert.deepEqual(
    await store.ackFollowup('missing-event', {
      hubSlug: HUB_A,
      principalSubject: SUB_A,
      principalEmail: EMAIL_A,
    }),
    { ok: false, reason: 'missing' },
  );

  for (const scope of [
    { hubSlug: HUB_B, principalSubject: SUB_A, principalEmail: EMAIL_A },
    { hubSlug: HUB_A, principalSubject: SUB_B, principalEmail: EMAIL_A },
    { hubSlug: HUB_A, principalSubject: SUB_A, principalEmail: EMAIL_B },
  ]) {
    const refused = await store.ackFollowup(id, scope);
    assert.deepEqual(refused, { ok: false, reason: 'forbidden' });
    const unchanged = await store.getFollowupById(id);
    assert.equal(unchanged.deliveryState, 'inbox');
    assert.equal(unchanged.ackedAt, null);
  }

  const acked = await store.ackFollowup(id, {
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: ' Owner-A@Example.TEST ',
  });
  assert.equal(acked.ok, true);
  assert.equal(acked.event.deliveryState, 'acked');
  assert.ok(acked.event.ackedAt);
  const firstAckedAt = acked.event.ackedAt;

  const again = await store.ackFollowup(id, {
    hubSlug: HUB_A,
    principalSubject: SUB_A,
    principalEmail: EMAIL_A,
  });
  assert.equal(again.ok, true);
  assert.equal(again.event.ackedAt, firstAckedAt);
});

test('markFollowupDelivered stores an explicit time and null', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-deliver' }));
  const explicit = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-ex' }));
  const cleared = await store.recordFollowupEvent(eventInput(link, { transitionKey: 'k-null' }));

  const withExplicit = await store.markFollowupDelivered(explicit.event.id, {
    deliveryMode: 'push',
    deliveryState: 'pushed',
    deliveredAt: '2026-06-01T15:00:00.000Z',
  });
  assert.equal(withExplicit.deliveryMode, 'push');
  assert.equal(withExplicit.deliveryState, 'pushed');
  assert.equal(withExplicit.deliveredAt, '2026-06-01T15:00:00.000Z');

  const withNull = await store.markFollowupDelivered(cleared.event.id, {
    deliveryMode: 'inbox',
    deliveryState: 'inbox',
    deliveredAt: null,
  });
  assert.equal(withNull.deliveredAt, null);
  assert.equal(
    await store.markFollowupDelivered('missing-event', {
      deliveryMode: 'inbox',
      deliveryState: 'inbox',
      deliveredAt: null,
    }),
    null,
  );
});

test('deleting a link cascades to its follow-up events', async () => {
  const link = await store.upsertLink(linkInput({ cardId: 'card-cascade' }));
  const recorded = await store.recordFollowupEvent(
    eventInput(link, { transitionKey: 'k-cascade' }),
  );
  await db.query('DELETE FROM delegated_work_links WHERE id = $1', [link.id]);
  assert.equal(await store.getLinkById(link.id), null);
  assert.equal(await store.getFollowupById(recorded.event.id), null);
});

test('a rejected database query propagates instead of returning an empty success', async () => {
  const failing = new PgDelegatedFollowupStore({
    query: async () => {
      throw new Error('delegated store query failed');
    },
  });
  await assert.rejects(() => failing.getLinkById('any-id'), /delegated store query failed/);
  await assert.rejects(
    () => failing.findLinksByCard(HUB_A, 'card-a'),
    /delegated store query failed/,
  );
  await assert.rejects(
    () =>
      failing.listInbox({
        hubSlug: HUB_A,
        principalSubject: SUB_A,
        principalEmail: EMAIL_A,
      }),
    /delegated store query failed/,
  );
});
