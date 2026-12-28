import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AssistantScheduler } from '../src/assistant-scheduler.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { ProjectDriverCoverage } from '../src/project-driver-coverage.js';
import { DEFAULT_WAKE_CAP, ProjectDriverSlots, zonedDayStart } from '../src/project-driver-slot.js';
import { FakeAudit } from './fakes.js';

const NOW = Date.parse('2026-11-20T18:00:00Z');
const RULE = {
  name: 'hub-admin-assistant',
  mention: '@hub-admin-assistant',
  responders: ['claude-code'],
};
const principal = {
  kind: 'hub-agent',
  role: 'reviewer',
  persona: 'hub-admin-assistant',
  scopes: [],
};

function card(id, extra = {}) {
  return {
    id,
    list: 'In Progress',
    name: `Card ${id}`,
    createdAt: '2026-11-20T12:00:00Z',
    updatedAt: '2026-11-20T17:00:00Z',
    lastComment: { id: `c${id}`, shape: 'REPORT', at: '2026-11-20T17:50:00Z' },
    ...extra,
  };
}

function world(options = {}) {
  const clock = { t: NOW };
  const audit = new FakeAudit();
  const state = {
    cards: [
      card('1', { lastComment: { id: 'c1', shape: 'REPORT', at: '2026-11-20T17:50:00Z' } }),
      card('2', { lastComment: { id: 'c2', shape: 'REPORT', at: '2026-11-20T17:59:00Z' } }),
      {
        id: '3',
        list: 'Done',
        name: 'Finished',
        createdAt: '2026-11-20T12:00:00Z',
        updatedAt: '2026-11-20T17:00:00Z',
        lastComment: null,
      },
    ],
    pulls: [],
    questions: [],
    fail: false,
    summaryCalls: 0,
  };
  const planka = {
    boards: new Map([
      ['b', { id: 'b', name: 'Hub' }],
      ['old', { id: 'old', name: '[ARCHIVED 2026-11-19] Old' }],
    ]),
    indexedAt: 0,
    projectsDoc: null,
    ensureIndex: async () => {
      if (state.fail) throw new Error('network');
      planka.indexedAt = clock.t;
      planka.projectsDoc = { items: [{ id: 'p' }], included: { boards: [{ id: 'b' }] } };
      return planka.projectsDoc;
    },
    gateway: async (name, args) => {
      if (state.fail) throw new Error('network');
      if (name === 'planka_board_summary') {
        state.summaryCalls += 1;
        assert.equal(args.boardId, 'b');
        return {
          cards: state.cards.map((row) => ({
            ...row,
            ...(row.lastComment ? { lastComment: { ...row.lastComment } } : {}),
          })),
        };
      }
      throw new Error(name);
    },
  };
  const github = {
    listPullRequests: async () => state.pulls,
    commitChecks: async (_repo, sha) => state.checks?.[sha] || { pending: 0, failed: 0, total: 1 },
  };
  const questions = { list: async () => state.questions };
  const coverage = new ProjectDriverCoverage({
    planka,
    audit,
    now: () => clock.t,
    inventoryRetryMs: 0,
    policy: {
      load: async () => ({
        policy: {
          handles: { hub_admin: 'casey' },
          routines: { overrides: { 'project-driver': {} } },
        },
      }),
    },
    ...options.coverage,
  });
  const queue = new MemoryMentionQueue({ now: () => clock.t });
  const slots = new ProjectDriverSlots({
    coverage,
    questions: { store: questions },
    github,
    repos: ['brightwire-ai/axle'],
    queue,
    audit,
    now: () => clock.t,
  });
  const scheduler = new AssistantScheduler({
    queue,
    audit,
    config: { enabled: true, mode: 'live' },
    now: () => clock.t,
  });
  scheduler.driverSlots = slots;
  const routine = { name: 'project-driver', version: '1.5.0' };
  const policy = options.policy || {
    routines: { overrides: { 'project-driver': { schedule: '*/15 * * * *' } } },
  };
  const fire = (slot) =>
    scheduler.fire(routine, slot, {
      schedule: '*/15 * * * *',
      timezone: 'America/Chicago',
      caps: null,
      rule: RULE,
      policy,
    });
  return { clock, audit, state, planka, queue, slots, fire, coverage };
}

function wakes(audit) {
  return audit.events.filter((event) => event.event === 'routine.scheduled');
}

test('an unchanged board is handled on the server and does not wake the assistant', async () => {
  const { audit, state, queue, slots, fire } = world();
  const first = await fire('2026-11-20T18:00:00.000Z');
  assert.equal(first.inserted, true);
  assert.deepEqual((await queue.get(first.postId)).caps.changedCardIds, ['1', '2']);
  assert.equal(state.summaryCalls, 1);
  queue.rows.get(first.postId).status = 'handled';
  await slots.accept();
  const before = state.summaryCalls;
  const second = await fire('2026-11-20T18:00:30.000Z');
  assert.equal(second.skipped, 'skipped_unchanged');
  assert.equal(second.inserted, false);
  const row = await queue.get(second.postId);
  assert.equal(row.status, 'handled');
  assert.equal(row.ackKind, 'skipped_unchanged');
  assert.equal(
    (await queue.listForSweep()).some((item) => item.postId === second.postId),
    false,
  );
  const skipped = audit.events.filter((event) => event.event === 'skipped_unchanged');
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].data.fromCache, true);
  assert.equal(skipped[0].data.cards, 2);
  assert.equal(state.summaryCalls, before, 'a fresh inventory cache is the fingerprint');
  assert.equal(wakes(audit).length, 1);
  const restarted = new ProjectDriverSlots({
    coverage: slots.coverage,
    questions: slots.questions,
    github: slots.github,
    repos: slots.repos,
    queue,
    audit,
    now: slots.now,
  });
  assert.equal(
    (
      await restarted.decide({
        timezone: 'America/Chicago',
        policy: { routines: { overrides: { 'project-driver': {} } } },
      })
    ).action,
    'skip',
  );
});

test('a changed card, a new pull head, or a question wakes only that card', async () => {
  const { clock, state, queue, slots, fire } = world();
  const first = await fire('2026-11-20T18:00:00.000Z');
  queue.rows.get(first.postId).status = 'handled';
  await slots.accept();
  clock.t += 61_000;
  state.cards[0] = {
    ...state.cards[0],
    updatedAt: '2026-11-20T18:01:00Z',
    lastComment: { id: 'c1b', shape: 'REPORT', at: '2026-11-20T18:01:00Z' },
  };
  state.cards = state.cards.map((row) => ({ ...row }));
  const comment = await fire('2026-11-20T18:15:00.000Z');
  assert.equal(comment.inserted, true);
  assert.deepEqual((await queue.get(comment.postId)).caps.changedCardIds, ['1']);
  queue.rows.get(comment.postId).status = 'handled';
  await slots.accept();
  state.pulls = [
    { number: 9, draft: false, headSha: 'a'.repeat(40), body: 'https://planka.example/cards/2' },
  ];
  const pull = await fire('2026-11-20T18:30:00.000Z');
  assert.deepEqual((await queue.get(pull.postId)).caps.changedCardIds, ['2']);
  queue.rows.get(pull.postId).status = 'handled';
  await slots.accept();
  state.checks = { ['b'.repeat(40)]: { pending: 0, failed: 1, total: 2 } };
  state.pulls = [
    { number: 9, draft: false, headSha: 'b'.repeat(40), body: 'https://planka.example/cards/2' },
  ];
  const red = await fire('2026-11-20T18:45:00.000Z');
  assert.deepEqual((await queue.get(red.postId)).caps.changedCardIds, ['2']);
  queue.rows.get(red.postId).status = 'handled';
  await slots.accept();
  state.questions = [
    { card_id: '1', question_key: 'which-repo', status: 'delivered', comment_id: 'q1' },
  ];
  const asked = await fire('2026-11-20T19:00:00.000Z');
  assert.deepEqual((await queue.get(asked.postId)).caps.changedCardIds, ['1']);
});

test('a card that newly crosses 30 minutes wakes once, then stays quiet', async () => {
  const { clock, queue, slots, fire } = world();
  const first = await fire('2026-11-20T18:00:00.000Z');
  queue.rows.get(first.postId).status = 'handled';
  await slots.accept();
  clock.t += 25 * 60_000;
  const stale = await fire('2026-11-20T18:25:00.000Z');
  assert.equal(stale.inserted, true);
  assert.deepEqual((await queue.get(stale.postId)).caps.changedCardIds, ['1']);
  queue.rows.get(stale.postId).status = 'handled';
  await slots.accept();
  const quiet = await fire('2026-11-20T18:40:00.000Z');
  assert.equal(quiet.skipped, 'skipped_unchanged');
});

test('an open question holds a card that would otherwise go stale', async () => {
  const { clock, state, queue, slots, fire } = world();
  state.cards = [
    card('1', {
      createdAt: '2026-11-20T12:00:00Z',
      lastComment: { id: 'c1', shape: 'SWEEP', at: '2026-11-20T12:05:00Z' },
    }),
  ];
  state.questions = [
    { card_id: '1', question_key: 'which-repo', status: 'delivered', comment_id: 'q1' },
  ];
  const first = await fire('2026-11-20T18:00:00.000Z');
  queue.rows.get(first.postId).status = 'handled';
  await slots.accept();
  clock.t += 45 * 60_000;
  const held = await fire('2026-11-20T18:45:00.000Z');
  assert.equal(held.skipped, 'skipped_unchanged');
});

test('the daily cap stops scheduled wakes and does not stop event wakes', async () => {
  const policy = { routines: { overrides: { 'project-driver': { assistant_wakes_per_day: 2 } } } };
  const { audit, queue, slots, fire } = world({ policy });
  for (let i = 0; i < 2; i++) {
    await queue.enqueue({
      id: `w${i}`,
      postId: `routine:wake${i}`,
      rule: RULE.name,
      mention: RULE.mention,
      rootId: `routine:wake${i}`,
      channelId: '',
      userId: 'assistant-scheduler',
      userName: 'assistant-scheduler',
      text: '',
      kind: 'routine',
      routine: 'project-driver',
      runId: `run-${i}`,
      slot: new Date(NOW - i * 60_000).toISOString(),
      mode: 'responders',
    });
    const row = queue.rows.get(`routine:wake${i}`);
    row.status = 'handled';
    row.ackKind = 'handled';
  }
  await queue.recordServerHandled({
    id: 'skip',
    postId: 'routine:old-skip',
    rule: RULE.name,
    mention: '',
    rootId: 'routine:old-skip',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    kind: 'routine',
    routine: 'project-driver',
    runId: 'skip',
    slot: new Date(NOW).toISOString(),
    ackKind: 'skipped_unchanged',
    mode: 'responders',
  });
  const capped = await fire('2026-11-20T18:15:00.000Z');
  assert.equal(capped.skipped, 'skipped_cap');
  assert.equal((await queue.get(capped.postId)).ackKind, 'skipped_cap');
  assert.equal(audit.events.filter((event) => event.event === 'skipped_cap').length, 1);
  assert.equal(audit.events.at(-1).data.cap, 2);
  assert.equal(audit.events.at(-1).data.wakes, 2);
  const event = await queue.enqueueEvent({
    id: 'e1',
    postId: 'event:stall',
    rule: 'PROJECT_DRIVER',
    mention: '',
    rootId: 'root',
    channelId: '',
    userId: 'sweep',
    userName: 'sweep',
    text: '',
    kind: 'event',
    caps: { cardId: '1', event: 'card.stall' },
  });
  assert.equal(event.inserted, true);
  assert.equal(
    await queue.countRoutineWakes(
      'project-driver',
      new Date(zonedDayStart(NOW, 'America/Chicago')).toISOString(),
      '2026-11-21T06:00:00.000Z',
    ),
    2,
  );
  const again = await slots.decide({ timezone: 'America/Chicago', policy });
  assert.equal(again.reason, 'skipped_cap');
  assert.equal(DEFAULT_WAKE_CAP, 12);
});

test('an unreadable inventory is not recorded as unchanged and does not wake', async () => {
  const { audit, state, queue, fire } = world();
  state.fail = true;
  const missed = await fire('2026-11-20T18:00:00.000Z');
  assert.equal(missed, null);
  assert.equal(queue.rows.size, 0);
  assert.equal(
    audit.events.some((event) => event.event === 'driver.slot.inventory_unavailable'),
    true,
  );
  assert.equal(
    audit.events.some((event) => event.event === 'skipped_unchanged'),
    false,
  );
  assert.equal(wakes(audit).length, 0);
});

test('a slot that does wake still requires coverage before handled', async () => {
  const { queue, coverage, audit } = world();
  const api = new MentionQueueApi({
    store: queue,
    audit,
    driverCoverage: coverage,
    config: { enabled: true, queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS }, rules: [] },
  });
  await queue.enqueue({
    id: 'q1',
    postId: 'routine:wake',
    rule: RULE.name,
    mention: RULE.mention,
    rootId: 'routine:wake',
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    kind: 'routine',
    routine: 'project-driver',
    runId: 'run-1',
    slot: '2026-11-20T18:00:00.000Z',
    mode: 'responders',
  });
  await assert.rejects(
    api.ack(principal, { postId: 'routine:wake', action: 'handled' }),
    (err) => err.status === 409 && err.details.code === 'driver_coverage_incomplete',
  );
  assert.equal((await queue.get('routine:wake')).status, 'pending');
  coverage.summaryCache.clear();
  coverage.planka.indexedAt = 0;
  const previous = coverage.planka.gateway;
  coverage.planka.gateway = async () => {
    throw new Error('network');
  };
  coverage.planka.ensureIndex = async () => {
    throw new Error('network');
  };
  await assert.rejects(
    api.ack(principal, { postId: 'routine:wake', action: 'handled' }),
    (err) => err.status === 503 && err.details.code === 'driver_inventory_unavailable',
  );
  assert.equal((await queue.get('routine:wake')).status, 'pending');
  coverage.planka.gateway = previous;
});

test('handled driver work accepts the fingerprint; other rows do not', async () => {
  const { queue, audit } = world();
  let accepted = 0;
  const api = new MentionQueueApi({
    store: queue,
    audit,
    driverCoverage: { verify: async () => ({}) },
    driverQuestions: null,
    driverSlots: {
      accept: async () => {
        accepted += 1;
      },
    },
    config: { enabled: true, queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS }, rules: [] },
  });
  const row = (extra) => ({
    id: extra.postId,
    postId: extra.postId,
    rule: RULE.name,
    mention: '',
    rootId: extra.postId,
    channelId: '',
    userId: 'assistant-scheduler',
    userName: 'assistant-scheduler',
    text: '',
    mode: 'responders',
    ...extra,
  });
  await queue.enqueue(
    row({
      postId: 'routine:driver',
      kind: 'routine',
      routine: 'project-driver',
      runId: 'r',
      slot: '2026-11-20T18:00:00.000Z',
    }),
  );
  await api.ack(principal, {
    postId: 'routine:driver',
    action: 'ack',
    responder: 'hub-admin-assistant',
  });
  await api.ack(principal, {
    postId: 'routine:driver',
    action: 'handled',
    responder: 'hub-admin-assistant',
  });
  await queue.enqueueEvent(
    row({
      postId: 'event:green',
      kind: 'event',
      caps: { cardId: '1', event: 'pr.green', eventIds: ['event:green'] },
    }),
  );
  await api.ack(principal, {
    postId: 'event:green',
    action: 'ack',
    responder: 'hub-admin-assistant',
  });
  await api.ack(principal, {
    postId: 'event:green',
    action: 'handled',
    responder: 'hub-admin-assistant',
  });
  await queue.enqueue(
    row({
      postId: 'routine:cleanup',
      kind: 'routine',
      routine: 'pr-cleanup',
      runId: 'c',
      slot: '2026-11-20T18:00:00.000Z',
    }),
  );
  await api.ack(principal, { postId: 'routine:cleanup', action: 'handled' });
  assert.equal(accepted, 2);
});

test('Chicago midnight bounds the wake cap day', () => {
  assert.equal(
    new Date(zonedDayStart(NOW, 'America/Chicago')).toISOString(),
    '2026-11-20T06:00:00.000Z',
  );
  assert.equal(
    new Date(zonedDayStart(Date.parse('2026-11-20T05:59:00Z'), 'America/Chicago')).toISOString(),
    '2026-11-19T06:00:00.000Z',
  );
});
