import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter, HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import { buildAssistantStatus } from '../src/assistant/status.js';
import { AssistantTurns, TurnStore } from '../src/assistant/turns.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';

const NOW = Date.parse('2026-12-08T15:00:00.000Z');

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'u-admin',
  email: 'admin@brightwire.example',
  authorizedParty: 'hub-chat',
  audiences: ['control-api'],
};

function makeAssistant(now = NOW) {
  const queue = new MemoryMentionQueue({ now: () => now });
  const store = new TurnStore({ queue });
  const config = {
    enabled: true,
    assistantAccounts: [],
    queue: { claimTimeoutSeconds: 600 },
    rules: [
      {
        name: 'haa-open-webui',
        door: 'open-webui',
        mention: '@hub-assistant',
        clientId: 'hub-chat',
        audience: 'control-api',
        responders: [
          { name: 'tenant-a-vm', route: { type: 'queue' }, kinds: ['turn'], afterSeconds: 0 },
          { name: 'backup-vm', route: { type: 'queue' }, kinds: ['turn'], afterSeconds: 60 },
        ],
      },
    ],
  };
  const turns = new AssistantTurns({
    config,
    store,
    audit: { append: async () => {} },
    now: () => now,
  });
  return { queue, store, turns };
}

test('GET /api/hub/assistant/status is hub-admin role-gated and not on HUMAN_ROUTES', () => {
  assert.equal(HUMAN_ROUTES['GET /api/hub/assistant/status'], undefined);
  assert.doesNotThrow(() => requireHumanRoute(HUB_ADMIN, 'GET', '/api/hub/assistant/status'));
  assert.throws(
    () => requireHumanRoute({ ...HUB_ADMIN, role: 'operator' }, 'GET', '/api/hub/assistant/status'),
    /human principal not accepted/,
  );
  assert.throws(
    () =>
      requireHumanRoute(
        { ...HUB_ADMIN, binding: 'tenant:acme' },
        'GET',
        '/api/hub/assistant/status',
      ),
    /human principal not accepted/,
  );
});

test('assistant status computes online, working, quota-cooldown, offline and omits sensitive fields', async () => {
  const { queue, turns } = makeAssistant(NOW);

  // Offline with no heartbeats
  let summary = await turns.status(HUB_ADMIN);
  assert.equal(summary.enabled, true);
  assert.equal(summary.availability, 'offline');
  assert.deepEqual(
    summary.responders.map((r) => [r.name, r.status]),
    [
      ['tenant-a-vm', 'offline'],
      ['backup-vm', 'offline'],
    ],
  );

  // Quota cooldown on primary, offline on secondary -> overall quota-cooldown
  await queue.setHealth(
    'tenant-a-vm',
    'quota',
    new Date(NOW - 5_000).toISOString(),
    new Date(NOW + 180_000).toISOString(),
  );
  summary = await turns.status(HUB_ADMIN);
  assert.equal(summary.availability, 'quota-cooldown');
  assert.equal(summary.responders[0].status, 'quota-cooldown');
  assert.equal(summary.responders[0].cooldownUntil, new Date(NOW + 180_000).toISOString());

  // Online responder -> overall online
  await queue.setHealth('tenant-a-vm', 'up', new Date(NOW - 5_000).toISOString(), null);
  summary = await turns.status(HUB_ADMIN);
  assert.equal(summary.availability, 'online');

  // Enqueue a turn with secret-looking content and claim it -> working, and no text/reply/handle leaked
  const created = await turns.create(
    HUB_ADMIN,
    {
      conversationId: 'conv-1',
      messageId: 'msg-1',
      replyId: 'rep-1',
      text: 'TOP_SECRET_PROMPT_TEXT_DO_NOT_LEAK',
    },
    'open-webui',
  );
  const row = [...queue.rows.values()][0];
  row.status = 'acked';
  row.responder = 'tenant-a-vm';
  row.ackedAt = new Date(NOW - 400_000).toISOString();
  row.replyBody = 'TOP_SECRET_REPLY_BODY_DO_NOT_LEAK';
  row.caps = { progress: 'Reading pod status' };

  summary = await turns.status(HUB_ADMIN);
  assert.equal(summary.availability, 'working');
  assert.equal(summary.responders[0].status, 'working');
  assert.equal(summary.responders[0].activeClaims, 1);
  assert.equal(summary.turns.length, 1);
  assert.equal(summary.turns[0].id, created.turnId);
  assert.equal(summary.turns[0].status, 'acked');
  assert.equal(summary.turns[0].stuck, true);
  assert.equal(summary.turns[0].progress, 'Reading pod status');

  const serialized = JSON.stringify(summary);
  assert.ok(!serialized.includes('TOP_SECRET_PROMPT_TEXT_DO_NOT_LEAK'));
  assert.ok(!serialized.includes('TOP_SECRET_REPLY_BODY_DO_NOT_LEAK'));
  assert.ok(!serialized.includes(created.handle));
  assert.equal('text' in summary.turns[0], false);
  assert.equal('replyBody' in summary.turns[0], false);
  assert.equal('handleHash' in summary.turns[0], false);
});

test('assistant status refuses non-hub-admin callers via router', async () => {
  const { turns } = makeAssistant(NOW);
  const router = buildRouter({ assistantTurns: turns });
  const match = router.match('GET', '/api/hub/assistant/status');
  assert.ok(match.route);
  const handler = match.route.handlers[0];
  await assert.rejects(
    () =>
      handler({
        principal: { kind: 'hub-agent', persona: 'support' },
        query: new URLSearchParams(),
        params: {},
      }),
    /hub-admin only/,
  );
  const ok = await handler({
    principal: HUB_ADMIN,
    query: new URLSearchParams(),
    params: {},
  });
  assert.equal(ok.availability, 'offline');
});

test('buildAssistantStatus preserves default failover order', () => {
  const out = buildAssistantStatus({ config: { enabled: false }, now: NOW });
  assert.deepEqual(out.failoverOrder, ['cursor-agent', 'codex', 'claude', 'xai']);
});
