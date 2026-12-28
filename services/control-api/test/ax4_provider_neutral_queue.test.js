// AX4 Provider-neutral work queue tests (PRD hub-admin-assistant-kit 9.3):
// - assistantQueue.enabled independent of mentionRouter.enabled.
// - Provider-qualified ids on rows: provider, tenantId, teamId, channelId,
//   conversationId, messageId, replyToId.
// - Card origin `thread:<provider>:<qualified root>` with backwards-compatible old-form read.
// - Wait, heartbeat, reservation, claim renewal, release, admin release/reassign,
//   routine rows, and event rows work on both Mattermost and Teams.
// - Legacy Mattermost rows remain recoverable after migration.
// - Mattermost-specific tools keep 409 unsupported_on_hub on Teams.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cardEventRow,
  cardOrigin,
  formatCardOrigin,
  providerDedupeKey,
} from '../src/card-events.js';
import {
  MemoryMentionQueue,
  MentionQueue,
  MentionQueueApi,
  mattermostReactionPostId,
} from '../src/mention-queue.js';
import { threadOriginFromCard, threadRootFromCard } from '../src/thread-loop.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'kc-admin-1',
  email: 'admin@example.test',
  scopes: ['mentions:read', 'mentions:ack'],
};

const POLLER_PRINCIPAL = {
  kind: 'assistant',
  tier: 'poller',
  binding: 'hub',
  subject: 'assistant-poller:teams-poller',
  client: 'axle-admin-example',
  scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
};

function makeConfig({ assistantQueueEnabled = true } = {}) {
  return {
    enabled: true,
    assistantQueueEnabled,
    rules: [
      {
        name: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        responders: [
          { name: 'claude-poller', priority: 1, route: { type: 'queue' }, afterSeconds: 0 },
          { name: 'backup-poller', priority: 2, route: { type: 'queue' }, afterSeconds: 60 },
        ],
      },
    ],
    queue: {
      maxPending: 500,
      retentionHours: 168,
      maxWaitSeconds: 0,
      claimTimeoutSeconds: 600,
      callers: [
        { kind: 'human', role: 'hub-admin', scopes: ['mentions:read', 'mentions:ack'] },
        {
          kind: 'assistant',
          clientId: 'axle-admin-example',
          scopes: ['mentions:read', 'mentions:ack', 'mentions:wait'],
        },
      ],
    },
  };
}

test('AX4: cardOrigin reads both thread:<provider>:<qualified root> and legacy thread:<root>', () => {
  // New Teams qualified origin (with @thread.tacv2;messageid=...)
  const teamsOrigin = cardOrigin({
    state: { origin: 'thread:teams:19:abc123def456@thread.tacv2;messageid=1733800000000' },
  });
  assert.deepEqual(teamsOrigin, {
    provider: 'teams',
    rootId: '19:abc123def456@thread.tacv2;messageid=1733800000000',
  });

  // New Mattermost qualified origin
  const mmOrigin = cardOrigin({
    state: { origin: 'thread:mattermost:mmroot12345' },
  });
  assert.deepEqual(mmOrigin, {
    provider: 'mattermost',
    rootId: 'mmroot12345',
  });

  // Legacy Mattermost origin (pre-AX4) still parses cleanly (preserves { rootId } contract)
  const legacyOrigin = cardOrigin({
    state: { origin: 'thread:mmroot12345' },
  });
  assert.deepEqual(legacyOrigin, {
    rootId: 'mmroot12345',
  });

  // formatCardOrigin emits thread:<provider>:<root>
  assert.equal(
    formatCardOrigin('19:abc123@thread.tacv2;messageid=1', 'teams'),
    'thread:teams:19:abc123@thread.tacv2;messageid=1',
  );
  assert.equal(formatCardOrigin('mmroot12345', 'mattermost'), 'thread:mattermost:mmroot12345');

  // threadRootFromCard and threadOriginFromCard handle both formats (STATE & Description)
  const cardTeamsDesc = {
    description: 'Origin: thread:teams:19:chan01@thread.tacv2;messageid=999\nWork item',
  };
  assert.equal(threadRootFromCard(cardTeamsDesc), '19:chan01@thread.tacv2;messageid=999');
  assert.deepEqual(threadOriginFromCard(cardTeamsDesc), {
    provider: 'teams',
    rootId: '19:chan01@thread.tacv2;messageid=999',
  });

  // providerDedupeKey keeps Mattermost postId bare and namespaces Teams keys deterministically
  assert.equal(
    providerDedupeKey({ provider: 'mattermost', messageId: 'mm000000000000000000000001' }),
    'mm000000000000000000000001',
  );
  const k1 = providerDedupeKey({
    provider: 'teams',
    tenantId: 'tid-1',
    conversationId: '19:chan@thread.tacv2',
    messageId: '1733800000000',
  });
  const k2 = providerDedupeKey({
    provider: 'teams',
    tenantId: 'tid-2',
    conversationId: '19:chan@thread.tacv2',
    messageId: '1733800000000',
  });
  assert.match(k1, /^teams:[a-f0-9]{24}$/);
  assert.notEqual(k1, k2, 'different tenants must produce distinct dedupe keys');

  // cardEventRow propagates Teams provider from origin
  const ev = cardEventRow({
    card: {
      id: '1900000000000000001',
      state: { owner_type: 'assistant', origin: 'thread:teams:19:abc@thread.tacv2;messageid=42' },
    },
    boardId: 'b1',
    commentId: 'c1',
    event: 'card.report',
    rule: 'hub-admin-assistant',
  });
  assert.equal(ev.provider, 'teams');
  assert.equal(ev.rootId, '19:abc@thread.tacv2;messageid=42');
});

test('AX4: Teams hub with assistantQueue.enabled supports wait, heartbeat, ack, renew, release, admin, routine & event rows while Mattermost tools keep 409', async () => {
  let nowMs = 1_700_000_000_000;
  const store = new MemoryMentionQueue({ now: () => nowMs });
  const audits = [];
  const audit = { append: async (e) => audits.push(e) };

  // When assistantQueueEnabled is false on a Teams hub, queue calls return 409 unsupported_on_hub.
  const disabledSvc = new MentionQueueApi({
    store,
    config: makeConfig({ assistantQueueEnabled: false }),
    audit,
    hubChatProvider: 'teams',
    now: () => nowMs,
  });
  await assert.rejects(
    () => disabledSvc.list(HUB_ADMIN, {}),
    (err) => err.status === 409 && err.details?.code === 'unsupported_on_hub',
  );

  // When assistantQueueEnabled is true on a Teams hub, full provider-neutral lifecycle works!
  const svc = new MentionQueueApi({
    store,
    config: makeConfig({ assistantQueueEnabled: true }),
    audit,
    hubChatProvider: 'teams',
    now: () => nowMs,
  });

  // 1. Heartbeat works on Teams
  const hb = await svc.heartbeat(POLLER_PRINCIPAL, { responder: 'claude-poller', status: 'up' });
  assert.equal(hb.status, 'up');

  // 2. Enqueue a Teams mention with full provider-qualified IDs
  const postId = providerDedupeKey({
    provider: 'teams',
    tenantId: '11111111-2222-3333-4444-555555555555',
    teamId: 'team-admin-1',
    channelId: '19:adminchan@thread.tacv2',
    conversationId: '19:adminchan@thread.tacv2;messageid=1733800000100',
    messageId: '1733800000100',
  });
  const enq = await store.enqueue({
    id: 'row-teams-1',
    postId,
    provider: 'teams',
    tenantId: '11111111-2222-3333-4444-555555555555',
    teamId: 'team-admin-1',
    channelId: '19:adminchan@thread.tacv2',
    channelName: 'Hub Admin',
    conversationId: '19:adminchan@thread.tacv2;messageid=1733800000100',
    messageId: '1733800000100',
    replyToId: '1733800000001',
    rootId: '19:adminchan@thread.tacv2;messageid=1733800000001',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    userId: 'oid-admin-1',
    userName: 'admin',
    text: '',
    mode: 'responders',
    kind: 'mention',
    createdAt: new Date(nowMs).toISOString(),
  });
  assert.equal(enq.inserted, true);

  // Mattermost eyes reaction MUST NOT trigger for Teams rows
  assert.equal(mattermostReactionPostId(await store.get(postId)), '');

  // 3. List exposes provider-qualified IDs
  const listed = await svc.list(HUB_ADMIN, {});
  assert.equal(listed.mentions.length, 1);
  assert.equal(listed.mentions[0].provider, 'teams');
  assert.equal(listed.mentions[0].tenantId, '11111111-2222-3333-4444-555555555555');
  assert.equal(listed.mentions[0].teamId, 'team-admin-1');
  assert.equal(
    listed.mentions[0].conversationId,
    '19:adminchan@thread.tacv2;messageid=1733800000100',
  );
  assert.equal(listed.mentions[0].messageId, '1733800000100');
  assert.equal(listed.mentions[0].replyToId, '1733800000001');

  // 4. Wait reserves the Teams row and includes provider-qualified IDs
  const waited = await svc.wait(
    POLLER_PRINCIPAL,
    new URLSearchParams({ responder: 'claude-poller', timeout: '0' }),
  );
  assert.equal(waited.mentions.length, 1);
  assert.equal(waited.mentions[0].provider, 'teams');
  assert.equal(waited.mentions[0].tenantId, '11111111-2222-3333-4444-555555555555');
  assert.equal(
    waited.mentions[0].conversationId,
    '19:adminchan@thread.tacv2;messageid=1733800000100',
  );
  assert.equal(waited.mentions[0].messageId, '1733800000100');
  assert.equal(waited.mentions[0].replyToId, '1733800000001');

  // 5. Ack + Renew work on Teams
  const acked = await svc.ack(POLLER_PRINCIPAL, {
    postId,
    action: 'ack',
    responder: 'claude-poller',
  });
  assert.equal(acked.status, 'acked');

  nowMs += 60_000;
  const renewed = await svc.ack(POLLER_PRINCIPAL, {
    postId,
    action: 'renew',
    responder: 'claude-poller',
  });
  assert.equal(renewed.action, 'renew');

  // 5b. Poller release works on Teams and returns row to pending for next responder
  const pollerRel = await svc.release(POLLER_PRINCIPAL, { postId, responder: 'claude-poller' });
  assert.equal(pollerRel.released, true);
  assert.equal((await store.get(postId)).status, 'pending');

  // 6. Admin release & reassign work on Teams
  const reassigned = await svc.admin(HUB_ADMIN, {
    postId,
    action: 'reassign',
    responder: 'backup-poller',
  });
  assert.equal(reassigned.responder, 'backup-poller');
  const released = await svc.admin(HUB_ADMIN, { postId, action: 'release' });
  assert.equal(released.status, 'pending');

  // 7. Mattermost-specific mention reply still returns 409 unsupported_on_hub on Teams!
  const mmRowId = 'mm000000000000000000000099';
  await store.enqueue({
    id: 'row-mm-legacy',
    postId: mmRowId,
    provider: 'mattermost',
    rootId: mmRowId,
    channelId: 'chan-mm-1',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    userId: 'u1',
    userName: 'admin',
    text: 'hello',
    mode: 'fanout',
    kind: 'mention',
    createdAt: new Date(nowMs).toISOString(),
  });
  await svc.ack(HUB_ADMIN, { postId: mmRowId, action: 'ack', responder: 'claude-poller' });
  await assert.rejects(
    () =>
      svc.replyTurn(HUB_ADMIN, {
        postId: mmRowId,
        responder: 'claude-poller',
        text: 'Attempting MM reply on Teams hub',
      }),
    (err) => err.status === 409 && err.details?.code === 'unsupported_on_hub',
  );

  // 8. Routine and event rows work on Teams
  const routineEnq = await store.enqueue({
    id: 'row-routine-1',
    postId: 'routine:release-watch:2026-12-10T18:00:00Z',
    provider: 'teams',
    rootId: 'routine:release-watch:2026-12-10T18:00:00Z',
    channelId: 'control-api',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    userId: 'control-api',
    userName: 'scheduler',
    text: '',
    mode: 'responders',
    kind: 'routine',
    routine: 'release-watch',
    slot: new Date(nowMs).toISOString(),
    createdAt: new Date(nowMs).toISOString(),
  });
  assert.equal(routineEnq.inserted, true);

  const evRow = cardEventRow({
    card: {
      id: '1900000000000000099',
      state: {
        owner_type: 'assistant',
        origin: 'thread:teams:19:adminchan@thread.tacv2;messageid=1',
      },
    },
    boardId: 'b1',
    commentId: 'c1',
    event: 'card.report',
    rule: 'hub-admin-assistant',
    now: nowMs,
  });
  const evEnq = await store.enqueueEvent(evRow);
  assert.equal(evEnq.inserted, true);
  assert.equal((await store.get(evRow.postId)).provider, 'teams');
});

test('AX4: legacy pre-migration Mattermost rows default to provider=mattermost and remain recoverable', async () => {
  const nowMs = 1_700_000_000_000;
  const store = new MemoryMentionQueue({ now: () => nowMs });
  // Simulate a legacy row stored before AX4 (no provider/tenantId/conversationId/messageId/replyToId)
  const legacyPostId = 'abcdef1234567890abcdef1234';
  store.rows.set(legacyPostId, {
    id: 'legacy-row-1',
    postId: legacyPostId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: legacyPostId,
    channelId: 'chan-1',
    channelName: 'hub-ops',
    teamId: 'team-1',
    userId: 'u-1',
    userName: 'admin',
    text: 'legacy mention',
    textTruncated: false,
    createdAt: new Date(nowMs).toISOString(),
    receivedAt: new Date(nowMs).toISOString(),
    rootResolved: true,
    status: 'pending',
    webhookState: 'none',
    ackedAt: null,
    ackedBy: null,
    ackKind: null,
    mode: 'fanout',
    responder: null,
    attempts: {},
    wakingUntil: null,
    replyPostId: null,
    escalatedTo: null,
    kind: 'mention',
    routine: null,
    runId: null,
    slot: null,
    caps: null,
  });

  const svc = new MentionQueueApi({
    store,
    config: makeConfig({ assistantQueueEnabled: true }),
    audit: { append: async () => {} },
    hubChatProvider: 'mattermost',
    now: () => nowMs,
  });

  const listed = await svc.list(HUB_ADMIN, {});
  assert.equal(listed.mentions.length, 1);
  assert.equal(listed.mentions[0].provider, 'mattermost');
  assert.equal(listed.mentions[0].messageId, legacyPostId);

  const acked = await svc.ack(HUB_ADMIN, { postId: legacyPostId, action: 'ack' });
  assert.equal(acked.status, 'acked');
  const handled = await svc.ack(HUB_ADMIN, { postId: legacyPostId, action: 'handled' });
  assert.equal(handled.status, 'handled');
});

test('AX4: Postgres MentionQueue binds provider-qualified columns in INSERT and SELECT', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/SELECT count\(\*\)/i.test(sql)) return { rows: [{ n: 0 }] };
      if (/INSERT INTO mention_queue/i.test(sql)) return { rows: [{ id: 'pg-row-1' }] };
      return { rows: [] };
    },
  };
  const pg = new MentionQueue({ pool: fakePool });
  const res = await pg.enqueue({
    id: 'pg-row-1',
    postId: 'teams:0123456789abcdef01234567',
    provider: 'teams',
    tenantId: 'tenant-guid-1',
    teamId: 'team-guid-1',
    channelId: '19:chan@thread.tacv2',
    channelName: 'Hub Admin',
    conversationId: '19:chan@thread.tacv2;messageid=1',
    messageId: '1733800000100',
    replyToId: '1733800000001',
    rootId: '19:chan@thread.tacv2;messageid=1',
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    userId: 'oid-1',
    userName: 'admin',
    text: '',
    kind: 'mention',
  });
  assert.equal(res.inserted, true);
  const insert = queries.find((q) => /INSERT INTO mention_queue/i.test(q.sql));
  assert.ok(insert, 'expected INSERT INTO mention_queue');
  assert.match(insert.sql, /\bprovider\b/);
  assert.match(insert.sql, /\btenant_id\b/);
  assert.match(insert.sql, /\bconversation_id\b/);
  assert.match(insert.sql, /\bmessage_id\b/);
  assert.match(insert.sql, /\breply_to_id\b/);
  assert.ok(insert.params.includes('teams'));
  assert.ok(insert.params.includes('tenant-guid-1'));
  assert.ok(insert.params.includes('19:chan@thread.tacv2;messageid=1'));
  assert.ok(insert.params.includes('1733800000100'));
  assert.ok(insert.params.includes('1733800000001'));
});
