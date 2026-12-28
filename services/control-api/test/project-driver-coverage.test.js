import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { DEFAULT_MENTION_QUEUE_CALLERS } from '../src/mention-router.js';
import { COVERAGE_SCHEMA, ProjectDriverCoverage } from '../src/project-driver-coverage.js';
import { FakeAudit } from './fakes.js';

const run = {
  kind: 'routine',
  routine: 'project-driver',
  runId: 'run-1',
  slot: '2026-11-20T02:00:00.000Z',
  postId: 'routine:test',
};
const row = (id) => ({
  card_id: id,
  owner: 'main',
  next_action: 'Inspect approved scope and dispatch the existing owning seat.',
  evidence: { kind: 'recent_card' },
});
function fixture(options = {}) {
  const audit = new FakeAudit();
  const f = {
    cards: [
      { id: '1', list: 'In Progress', createdAt: '2026-11-20T02:00:00Z' },
      { id: '2', name: 'EC-CUTOVER', list: 'In Progress', createdAt: '2026-11-20T02:00:00Z' },
      { id: '9', name: 'Project sweep', list: 'Backlog' },
    ],
    comments: [],
    complete: true,
    fail: false,
    transientSummaryFailures: 0,
    partialSummaries: 0,
  };
  f.comment = (rows, overrides = {}, author = 'casey') => ({
    id: String(f.comments.length + 1),
    by: author,
    createdAt: '2026-11-20T02:01:00Z',
    text:
      '## SWEEP DRIVER\n```json\n' +
      JSON.stringify({
        schema: COVERAGE_SCHEMA,
        run_id: run.runId,
        slot: run.slot,
        rows,
        ...overrides,
      }) +
      '\n```',
  });
  const planka = {
    boards: new Map([
      ['b', { id: 'b', name: 'Hub' }],
      ['old', { id: 'old', name: '[ARCHIVED 2026-11-19] Old' }],
    ]),
    ensureIndex: async () => ({ items: [], included: { boards: [] } }),
    gateway: async (name, args) => {
      if (f.fail) throw new Error('network');
      if (name === 'planka_board_summary') {
        if (f.transientSummaryFailures > 0) {
          f.transientSummaryFailures -= 1;
          throw new Error('upstream timeout');
        }
        if (f.partialSummaries > 0) {
          f.partialSummaries -= 1;
          return { cards: null };
        }
        assert.equal(args.boardId, 'b');
        return { cards: f.cards };
      }
      if (name === 'planka_get_card')
        return { item: { description: 'Standing card for the hub project sweep' } };
      if (name === 'planka_list_comments') {
        assert.equal(args.all, true);
        assert.equal(args.limit, 200);
        return { comments: f.comments, complete: f.complete };
      }
      throw new Error(name);
    },
  };
  return {
    f,
    audit,
    planka,
    guard: new ProjectDriverCoverage({
      planka,
      audit,
      now: () => Date.parse('2026-11-20T02:02:00Z'),
      inventoryRetryMs: 0,
      policy: {
        load: async () => ({
          policy: {
            handles: { hub_admin: 'casey' },
            routines: { overrides: { 'project-driver': { excluded_scope_terms: ['EC'] } } },
          },
        }),
      },
      ...options,
    }),
  };
}
test('partial coverage fails with exact missing ids; no verified audit', async () => {
  const { f, guard, audit } = fixture();
  f.comments.push(f.comment([row('1')]));
  await assert.rejects(
    guard.verify(run),
    (e) => e.status === 409 && e.details.missing.join() === '2' && e.details.covered === 1,
  );
  assert.equal(audit.events.length, 0);
});
test('shards cover all current cards, including explicit external holds and extra moved-Done rows', async () => {
  const { f, guard, audit } = fixture();
  f.comments.push(
    f.comment([row('1')]),
    f.comment([
      {
        ...row('2'),
        owner: 'external EC owner',
        evidence: { kind: 'external_hold' },
        next_action: 'Remain with external EC VM owner; driver performs no EC operations.',
      },
      row('done'),
    ]),
  );
  assert.equal((await guard.verify(run)).covered, 2);
  assert.equal(audit.events[0].event, 'driver.coverage.verified');
});
test('missing owner, short action, stale run, wrong actor, malformed JSON cannot satisfy coverage', async () => {
  for (const change of [
    (r) => ({ ...r, owner: 'no STATE owner' }),
    (r) => ({ ...r, next_action: 'carried' }),
    (r) => ({ ...r, owner: null }),
  ]) {
    const { f, guard } = fixture();
    f.comments.push(f.comment([change(row('1')), row('2')]));
    await assert.rejects(guard.verify(run), (e) => e.details.invalid.join() === '1');
  }
  for (const c of [{ run_id: 'old' }, { slot: 'old' }, { schema: 'wrong' }]) {
    const { f, guard } = fixture();
    f.comments.push(f.comment([row('1'), row('2')], c));
    await assert.rejects(guard.verify(run));
  }
  const { f, guard } = fixture();
  f.comments.push(f.comment([row('1'), row('2')], {}, 'stranger'), {
    text: '## SWEEP DRIVER\n```json\ninvalid\n```',
    by: 'casey',
    createdAt: '2026-11-20T02:01:00Z',
  });
  await assert.rejects(guard.verify(run));
});
test('new In Progress cards require another row; latest invalid correction wins', async () => {
  const { f, guard } = fixture();
  f.comments.push(f.comment([row('1'), row('2')]));
  await guard.verify(run);
  f.cards.push({ id: '3', list: 'In Progress' });
  await assert.rejects(guard.verify(run), (e) => e.details.missing.join() === '3');
  f.comments.push({
    ...f.comment([row('3'), { ...row('1'), owner: '' }]),
    createdAt: '2026-11-20T02:02:00Z',
  });
  await assert.rejects(guard.verify(run), (e) => e.details.invalid.join() === '1');
});
test('source failure fails closed; bounded newest history must contain every current row', async () => {
  const { f, guard } = fixture();
  f.comments.push(f.comment([row('1'), row('2')]));
  f.fail = true;
  await assert.rejects(
    guard.verify(run),
    (e) =>
      e.status === 503 &&
      e.details.code === 'driver_inventory_unavailable' &&
      !/coverage incomplete/.test(e.message),
  );
  f.fail = false;
  f.complete = false;
  assert.equal((await guard.verify(run)).covered, 2);
  f.comments = [f.comment([row('1')])];
  await assert.rejects(
    guard.verify(run),
    (e) =>
      e.status === 409 &&
      e.details.code === 'driver_coverage_incomplete' &&
      e.details.missing.join() === '2',
  );
});
test('handled is blocked before mutation and succeeds only after coverage; other routines unaffected', async () => {
  const { f, guard, audit } = fixture();
  const store = new MemoryMentionQueue();
  const principal = {
    kind: 'hub-agent',
    role: 'reviewer',
    persona: 'hub-admin-assistant',
    scopes: [],
  };
  const api = new MentionQueueApi({
    store,
    audit,
    driverCoverage: guard,
    config: { enabled: true, queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS }, rules: [] },
  });
  await store.enqueue({ ...run, id: 'q1', rule: 'hub-admin-assistant', mode: 'responders' });
  await api.ack(principal, { postId: run.postId, action: 'ack', responder: 'hub-admin-assistant' });
  await assert.rejects(
    api.ack(principal, { postId: run.postId, action: 'handled', responder: 'hub-admin-assistant' }),
    (e) => e.status === 409,
  );
  assert.equal((await store.get(run.postId)).status, 'acked');
  f.comments.push(f.comment([{ ...row('1'), evidence: undefined }, row('2')]));
  await assert.rejects(
    api.ack(principal, { postId: run.postId, action: 'handled', responder: 'hub-admin-assistant' }),
    (e) => e.details.unresolved[0].reason === 'outcome-evidence-missing',
  );
  assert.equal((await store.get(run.postId)).status, 'acked');
  f.comments.push(f.comment([row('1'), row('2')]));
  assert.equal(
    (
      await api.ack(principal, {
        postId: run.postId,
        action: 'handled',
        responder: 'hub-admin-assistant',
      })
    ).status,
    'handled',
  );
  await store.enqueue({
    ...run,
    id: 'q2',
    postId: 'routine:other',
    routine: 'pr-cleanup',
    rule: 'hub-admin-assistant',
  });
  assert.equal(
    (await api.ack(principal, { postId: 'routine:other', action: 'handled' })).status,
    'handled',
  );
});
test('valid coverage is accepted when the inventory read is slow or transiently failing; a real gap is still rejected', async () => {
  const transient = fixture();
  transient.f.comments.push(transient.f.comment([row('1'), row('2')]));
  transient.f.transientSummaryFailures = 1;
  transient.f.partialSummaries = 1;
  assert.equal((await transient.guard.verify(run)).covered, 2);
  transient.f.comments = [transient.f.comment([row('1')])];
  await assert.rejects(
    transient.guard.verify(run),
    (e) =>
      e.status === 409 &&
      e.details.code === 'driver_coverage_incomplete' &&
      e.details.missing.join() === '2' &&
      /coverage incomplete/.test(e.message),
  );

  const slow = fixture({ inventoryBudgetMs: 40, inventoryAttempts: 1 });
  slow.f.comments.push(slow.f.comment([row('1'), row('2')]));
  assert.equal((await slow.guard.verify(run)).covered, 2);
  const previous = slow.planka.gateway;
  let hung = 0;
  slow.planka.gateway = async (name, args) => {
    if (name === 'planka_board_summary') {
      hung += 1;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return previous(name, args);
  };
  const started = Date.now();
  assert.equal((await slow.guard.verify(run)).covered, 2);
  assert.ok(Date.now() - started < 500, 'a cached inventory must not wait out a hung reread');
  assert.equal(hung, 1);

  const shared = fixture({ inventoryBudgetMs: 40, inventoryAttempts: 1 });
  shared.f.comments.push(shared.f.comment([row('1'), row('2')]));
  const sharedCards = shared.f.cards.map((card) => ({ ...card }));
  shared.planka.boardSummaries = new Map([
    ['b', { at: Date.parse('2026-11-20T02:02:00Z'), summary: { cards: sharedCards } }],
  ]);
  const sharedPrevious = shared.planka.gateway;
  shared.planka.gateway = async (name, args) => {
    if (name === 'planka_board_summary') throw new Error('upstream timeout');
    return sharedPrevious(name, args);
  };
  assert.equal((await shared.guard.verify(run)).covered, 2);
  shared.guard.summaryCache.clear();
  shared.planka.boardSummaries = new Map([
    ['b', { at: Date.parse('2026-11-20T01:00:00Z'), summary: { cards: sharedCards } }],
  ]);
  await assert.rejects(
    shared.guard.verify(run),
    (e) =>
      e.status === 503 &&
      e.details.code === 'driver_inventory_unavailable' &&
      e.details.boardIds.join() === 'b' &&
      !/coverage incomplete/.test(e.message),
  );

  const staleExtra = fixture({ inventoryAttempts: 1 });
  staleExtra.f.comments.push(staleExtra.f.comment([row('1')]));
  const staleCards = staleExtra.f.cards.map((card) => ({ ...card }));
  staleExtra.planka.boardSummaries = new Map([
    ['b', { at: Date.parse('2026-11-20T02:02:00Z'), summary: { cards: staleCards } }],
  ]);
  const stalePrevious = staleExtra.planka.gateway;
  staleExtra.planka.gateway = async (name, args) => {
    if (name === 'planka_board_summary') throw new Error('upstream timeout');
    return stalePrevious(name, args);
  };
  await assert.rejects(
    staleExtra.guard.verify(run),
    (e) =>
      e.status === 503 &&
      e.details.code === 'driver_inventory_unavailable' &&
      !e.details.missing &&
      e.details.unconfirmed.join() === '2',
  );
});
test('a proven gap is rejected even when another board read does not finish', async () => {
  const { f, guard, planka } = fixture({ inventoryBudgetMs: 40, inventoryAttempts: 1 });
  planka.boards.set('c', { id: 'c', name: 'Other' });
  f.comments.push(f.comment([row('1')]));
  const previous = planka.gateway;
  planka.gateway = async (name, args) => {
    if (name === 'planka_board_summary' && args.boardId === 'c')
      await new Promise((resolve) => setTimeout(resolve, 250));
    if (name === 'planka_board_summary') return { cards: f.cards };
    return previous(name, args);
  };
  await assert.rejects(
    guard.verify(run),
    (e) => e.status === 409 && e.details.missing.join() === '2',
  );
  f.comments.push(f.comment([row('2')]));
  await assert.rejects(
    guard.verify(run),
    (e) =>
      e.status === 503 &&
      e.details.code === 'driver_inventory_unavailable' &&
      e.details.boardIds.join() === 'c' &&
      !e.details.missing,
  );
});
test('a failed project index uses the last good board list and does not reject cached coverage', async () => {
  const { f, guard, planka } = fixture({ inventoryBudgetMs: 40, inventoryAttempts: 1 });
  f.comments.push(f.comment([row('1'), row('2')]));
  planka.indexedAt = Date.parse('2026-11-20T02:02:00Z');
  planka.projectsDoc = { items: [{ id: 'p' }], included: { boards: [{ id: 'b' }] } };
  planka.boardSummaries = new Map([['b', { at: planka.indexedAt, summary: { cards: f.cards } }]]);
  planka.ensureIndex = () =>
    new Promise((resolve) =>
      setTimeout(() => resolve({ items: [], included: { boards: [] } }), 250),
    );
  assert.equal((await guard.verify(run)).covered, 2);
  planka.indexedAt = Date.parse('2026-11-20T01:00:00Z');
  await assert.rejects(
    guard.verify(run),
    (e) =>
      e.status === 503 &&
      e.details.code === 'driver_inventory_unavailable' &&
      e.details.phase === 'index',
  );
});
test('handled stays unconsumed when the inventory read fails and succeeds once a retry can read coverage', async () => {
  const { f, guard, audit } = fixture();
  const store = new MemoryMentionQueue();
  const principal = {
    kind: 'hub-agent',
    role: 'reviewer',
    persona: 'hub-admin-assistant',
    scopes: [],
  };
  const api = new MentionQueueApi({
    store,
    audit,
    driverCoverage: guard,
    config: { enabled: true, queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS }, rules: [] },
  });
  await store.enqueue({ ...run, id: 'q-read', rule: 'hub-admin-assistant', mode: 'responders' });
  await api.ack(principal, { postId: run.postId, action: 'ack', responder: 'hub-admin-assistant' });
  f.comments.push(f.comment([row('1'), row('2')]));
  f.fail = true;
  await assert.rejects(
    api.ack(principal, { postId: run.postId, action: 'handled', responder: 'hub-admin-assistant' }),
    (e) => e.status === 503 && e.details.code === 'driver_inventory_unavailable',
  );
  assert.equal((await store.get(run.postId)).status, 'acked');
  f.fail = false;
  f.transientSummaryFailures = 1;
  assert.equal(
    (
      await api.ack(principal, {
        postId: run.postId,
        action: 'handled',
        responder: 'hub-admin-assistant',
      })
    ).status,
    'handled',
  );
});
test('focused claimed work cannot complete before controller delivery', async () => {
  const { audit } = fixture();
  const store = new MemoryMentionQueue();
  let pending = true;
  const principal = {
    kind: 'hub-agent',
    role: 'reviewer',
    persona: 'hub-admin-assistant',
    scopes: [],
  };
  const api = new MentionQueueApi({
    store,
    audit,
    driverQuestions: {
      verifyWork: async () => {
        if (pending) {
          const e = new Error('pending');
          e.status = 409;
          throw e;
        }
      },
    },
    config: { enabled: true, queue: { callers: DEFAULT_MENTION_QUEUE_CALLERS }, rules: [] },
  });
  await store.enqueue({
    ...run,
    id: 'q-event',
    postId: 'event:focus',
    kind: 'event',
    caps: { event: 'card.stall', cardId: '1' },
    rule: 'hub-admin-assistant',
    mode: 'responders',
  });
  await api.ack(principal, {
    postId: 'event:focus',
    action: 'ack',
    responder: 'hub-admin-assistant',
  });
  await assert.rejects(
    api.ack(principal, {
      postId: 'event:focus',
      action: 'handled',
      responder: 'hub-admin-assistant',
    }),
    (e) => e.status === 409,
  );
  assert.equal((await store.get('event:focus')).status, 'acked');
  pending = false;
  assert.equal(
    (
      await api.ack(principal, {
        postId: 'event:focus',
        action: 'handled',
        responder: 'hub-admin-assistant',
      })
    ).status,
    'handled',
  );
});
