import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  admissionSnapshot,
  capForAgent,
  createAdmissionState,
  expireWaits,
  normalizeSessionConcurrency,
  releaseTicket,
  requestAdmission,
} from '../src/session-admission-queue.js';

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

const config = (raw) => deepFreeze(normalizeSessionConcurrency(raw));

// Apply requests in order and return the final state plus each outcome.
function admitAll(state, cfg, requests) {
  const outcomes = [];
  for (const request of requests) {
    const result = requestAdmission(state, cfg, request);
    state = deepFreeze(result.state);
    outcomes.push(result);
  }
  return { state, outcomes };
}

const req = (ticketId, agentId, nowMs = 0, extra = {}) => ({ ticketId, agentId, nowMs, ...extra });

test('missing config normalizes to unlimited', () => {
  for (const raw of [undefined, null, {}]) {
    assert.deepEqual(normalizeSessionConcurrency(raw), { default: 0, overrides: {}, invalid: [] });
  }
  assert.equal(capForAgent(normalizeSessionConcurrency(undefined), 'main'), 0);
});

test('valid default and overrides are kept', () => {
  assert.deepEqual(normalizeSessionConcurrency({ default: 1, overrides: { main: 2 } }), {
    default: 1,
    overrides: { main: 2 },
    invalid: [],
  });
});

test('malformed values become unlimited and are recorded as invalid', () => {
  for (const bad of [-1, 1.5, '2', null, Number.NaN]) {
    assert.deepEqual(normalizeSessionConcurrency({ default: bad }), {
      default: 0,
      overrides: {},
      invalid: ['default'],
    });
  }
  const out = normalizeSessionConcurrency({
    default: 3,
    overrides: { main: -1, reviewer: 1.5, coder: '2', steward: null, ok: 4 },
  });
  assert.equal(out.default, 3);
  assert.deepEqual(out.overrides, { main: 0, reviewer: 0, coder: 0, steward: 0, ok: 4 });
  assert.deepEqual(out.invalid, [
    'overrides.main',
    'overrides.reviewer',
    'overrides.coder',
    'overrides.steward',
  ]);
  // A malformed override is unlimited; it does not fall back to the default cap.
  assert.equal(capForAgent(out, 'main'), 0);
});

test('bad override keys are dropped and recorded', () => {
  const out = normalizeSessionConcurrency({
    default: 1,
    overrides: {
      Main: 2,
      '9lives': 2,
      'has space': 2,
      '': 2,
      [`a${'b'.repeat(64)}`]: 2,
      good: 3,
    },
  });
  assert.equal(out.default, 1);
  assert.deepEqual(out.overrides, { good: 3 });
  assert.equal(out.invalid.length, 5);
  assert.ok(out.invalid.includes('overrides.Main'));
  // Invalid override keys are dropped, so capForAgent falls back to default
  // rather than treating them as 0/unlimited or applying the dropped value.
  for (const badKey of ['Main', '9lives', 'has space', `a${'b'.repeat(64)}`]) {
    assert.equal(capForAgent(out, badKey), 1, badKey);
  }
  assert.equal(capForAgent(out, 'good'), 3);
});

test('non-object config and overrides are recorded as invalid', () => {
  assert.deepEqual(normalizeSessionConcurrency('2').invalid, ['config']);
  assert.deepEqual(normalizeSessionConcurrency([1]).invalid, ['config']);
  assert.deepEqual(normalizeSessionConcurrency({ default: 1, overrides: [1] }), {
    default: 1,
    overrides: {},
    invalid: ['overrides'],
  });
});

test('per-agent override beats the default and other agents use the default', () => {
  const cfg = config({ default: 1, overrides: { main: 3, reviewer: 0 } });
  assert.equal(capForAgent(cfg, 'main'), 3);
  assert.equal(capForAgent(cfg, 'reviewer'), 0);
  assert.equal(capForAgent(cfg, 'coder'), 1);
  // Inherited object properties are not overrides.
  assert.equal(capForAgent(cfg, 'constructor'), 1);

  const requests = ['a', 'b', 'c', 'd'].flatMap((n) => [
    req(`m-${n}`, 'main'),
    req(`c-${n}`, 'coder'),
  ]);
  const { state } = admitAll(createAdmissionState(), cfg, requests);
  assert.deepEqual(admissionSnapshot(state).perAgent, {
    main: { active: 3, queued: 1 },
    coder: { active: 1, queued: 3 },
  });
});

test('with every cap 0, all requests are admitted and nothing queues', () => {
  const cfg = config(undefined);
  const requests = [];
  for (let i = 0; i < 20; i += 1)
    requests.push(req(`t-${i}`, ['main', 'reviewer', 'coder'][i % 3], i));
  const { state, outcomes } = admitAll(createAdmissionState(), cfg, requests);
  assert.ok(
    outcomes.every((o) => o.outcome === 'admitted' && o.position === null && o.reason === null),
  );
  const snap = admissionSnapshot(state);
  assert.equal(snap.activeTotal, 20);
  assert.equal(snap.queuedTotal, 0);
  assert.equal(snap.peaks.queuedTotal, 0);
});

test('cap 1 queues later tickets; completed and error releases promote in order', () => {
  const cfg = config({ default: 0, overrides: { main: 1 } });
  let { state, outcomes } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main'),
    req('b', 'main', 1),
    req('c', 'main', 2),
  ]);
  assert.deepEqual(
    outcomes.map((o) => [o.outcome, o.position]),
    [
      ['admitted', null],
      ['queued', 1],
      ['queued', 2],
    ],
  );

  let out = releaseTicket(state, cfg, {
    ticketId: 'a',
    agentId: 'main',
    cause: 'completed',
    nowMs: 3,
  });
  assert.deepEqual([out.released, out.promoted, out.expired], [true, ['b'], []]);
  assert.deepEqual(out.state.agents.main.active, ['b']);
  state = deepFreeze(out.state);

  out = releaseTicket(state, cfg, { ticketId: 'b', agentId: 'main', cause: 'error', nowMs: 4 });
  assert.deepEqual([out.released, out.promoted], [true, ['c']]);
  assert.deepEqual(out.state.agents.main, { active: ['c'], queue: [] });
});

test('an agent at its cap never delays another agent', () => {
  const cfg = config({ default: 0, overrides: { main: 1, reviewer: 1 } });
  const { state, outcomes } = admitAll(createAdmissionState(), cfg, [
    req('m1', 'main'),
    req('m2', 'main'),
    req('r1', 'reviewer'),
    req('r2', 'reviewer'),
    req('x1', 'coder'),
  ]);
  assert.deepEqual(
    outcomes.map((o) => o.outcome),
    ['admitted', 'queued', 'admitted', 'queued', 'admitted'],
  );
  // Releasing a reviewer slot promotes only reviewer work.
  const out = releaseTicket(state, cfg, {
    ticketId: 'r1',
    agentId: 'reviewer',
    cause: 'completed',
    nowMs: 1,
  });
  assert.deepEqual(out.promoted, ['r2']);
  assert.deepEqual(out.state.agents.main, state.agents.main);
});

test('queued tickets promote in arrival order and a new arrival does not jump ahead', () => {
  const cfg = config({ default: 2 });
  let { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0),
    req('b', 'main', 1),
    req('c', 'main', 2),
    req('d', 'main', 3),
    req('e', 'main', 4),
  ]);
  const order = [];
  for (const [ticketId, nowMs] of [
    ['a', 5],
    ['b', 6],
    ['c', 7],
  ]) {
    const out = releaseTicket(state, cfg, { ticketId, agentId: 'main', cause: 'completed', nowMs });
    order.push(...out.promoted);
    state = deepFreeze(out.state);
  }
  assert.deepEqual(order, ['c', 'd', 'e']);

  // With a free slot but a non-empty queue, the waiting ticket takes the slot
  // first and the arrival goes behind it.
  const stale = deepFreeze({
    agents: {
      main: { active: ['x'], queue: [{ ticketId: 'y', enqueuedAtMs: 0, maxWaitMs: 1000 }] },
    },
    peaks: { activeTotal: 1, queuedTotal: 1, perAgent: { main: { active: 1, queued: 1 } } },
  });
  const out = requestAdmission(stale, cfg, req('z', 'main', 1));
  assert.deepEqual([out.outcome, out.position], ['queued', 1]);
  assert.deepEqual(out.state.agents.main.active, ['x', 'y']);
  const roomy = requestAdmission(stale, config({ default: 3 }), req('z', 'main', 1));
  assert.equal(roomy.outcome, 'admitted');
  assert.deepEqual(roomy.state.agents.main.active, ['x', 'y', 'z']);
  const tight = requestAdmission(stale, config({ default: 1 }), req('z', 'main', 1));
  assert.deepEqual([tight.outcome, tight.position], ['queued', 2]);
});

test('expireWaits removes tickets at or past their own maxWaitMs', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0),
    req('b', 'main', 0, { maxWaitMs: 1000 }),
    req('c', 'main', 0, { maxWaitMs: 5000 }),
    req('d', 'main', 500),
  ]);
  assert.deepEqual(expireWaits(state, cfg, 999).expired, []);

  const edge = expireWaits(state, cfg, 1000);
  assert.deepEqual(edge.expired, [{ ticketId: 'b', agentId: 'main' }]);
  assert.deepEqual(
    edge.state.agents.main.queue.map((t) => t.ticketId),
    ['c', 'd'],
  );
  // The active ticket never expires, and the default wait is 60000 ms.
  const late = expireWaits(state, cfg, 60_499);
  assert.deepEqual(
    late.expired.map((t) => t.ticketId),
    ['b', 'c'],
  );
  const all = expireWaits(state, cfg, 60_500);
  assert.deepEqual(all.state.agents.main, { active: ['a'], queue: [] });
  assert.deepEqual(expireWaits(state, cfg, Number.NaN).expired, []);
});

test('the next request and the next release also expire overdue waits', () => {
  const cfg = config({ default: 1, overrides: { reviewer: 1 } });
  const { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0),
    req('b', 'main', 0, { maxWaitMs: 1000 }),
    req('r1', 'reviewer', 0),
    req('r2', 'reviewer', 0, { maxWaitMs: 1000 }),
  ]);
  // A request for one agent expires overdue waits of every agent.
  const next = requestAdmission(state, cfg, req('c', 'main', 1000));
  assert.deepEqual([next.outcome, next.position], ['queued', 1]);
  assert.deepEqual(next.state.agents.reviewer, { active: ['r1'], queue: [] });

  // An expired ticket is not promoted by the release that discovers it.
  const out = releaseTicket(state, cfg, {
    ticketId: 'a',
    agentId: 'main',
    cause: 'completed',
    nowMs: 1000,
  });
  assert.deepEqual([out.released, out.promoted, out.expired], [true, [], ['b', 'r2']]);
  assert.equal(out.state.agents.main, undefined);
});

test('cancelling a queued ticket does not promote past the cap', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main'),
    req('b', 'main'),
    req('c', 'main'),
  ]);
  const out = releaseTicket(state, cfg, {
    ticketId: 'b',
    agentId: 'main',
    cause: 'cancelled',
    nowMs: 1,
  });
  assert.deepEqual([out.released, out.promoted], [true, []]);
  assert.deepEqual(out.state.agents.main.active, ['a']);
  assert.deepEqual(
    out.state.agents.main.queue.map((t) => t.ticketId),
    ['c'],
  );
});

test('cancelling an active ticket frees its slot', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [req('a', 'main'), req('b', 'main')]);
  const out = releaseTicket(state, cfg, {
    ticketId: 'a',
    agentId: 'main',
    cause: 'cancelled',
    nowMs: 1,
  });
  assert.deepEqual([out.released, out.promoted], [true, ['b']]);
  const again = requestAdmission(out.state, cfg, req('c', 'main', 2));
  assert.equal(again.outcome, 'queued');
});

test('an unknown cause, a wrong agent id or a missing time never leaks a slot', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [req('a', 'main'), req('b', 'main')]);
  for (const release of [
    { ticketId: 'a', agentId: 'main', cause: 'exploded', nowMs: 1 },
    { ticketId: 'a', agentId: 'reviewer', cause: 'completed', nowMs: 1 },
    { ticketId: 'a' },
  ]) {
    const out = releaseTicket(state, cfg, release);
    assert.deepEqual([out.released, out.promoted], [true, ['b']]);
    assert.deepEqual(out.state.agents.main, { active: ['b'], queue: [] });
  }
});

test('double release and release of an unknown ticket leave the state unchanged', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [req('a', 'main'), req('b', 'main')]);
  const first = releaseTicket(state, cfg, {
    ticketId: 'a',
    agentId: 'main',
    cause: 'completed',
    nowMs: 1,
  });
  const second = releaseTicket(first.state, cfg, {
    ticketId: 'a',
    agentId: 'main',
    cause: 'completed',
    nowMs: 2,
  });
  assert.deepEqual([second.released, second.promoted, second.expired], [false, [], []]);
  assert.equal(second.state, first.state);

  for (const release of [
    { ticketId: 'nope', agentId: 'main', cause: 'error', nowMs: 99_999 },
    {},
    undefined,
  ]) {
    const out = releaseTicket(state, cfg, release);
    assert.equal(out.released, false);
    assert.equal(out.state, state);
  }
});

test('a duplicate ticket id is reported and leaves the state unchanged', () => {
  const cfg = config({ default: 1 });
  const { state } = admitAll(createAdmissionState(), cfg, [req('a', 'main'), req('b', 'main')]);
  for (const request of [
    req('a', 'main', 5),
    req('b', 'main', 5),
    req('a', 'reviewer', 5),
    req('b', 'reviewer', 99_999),
  ]) {
    const out = requestAdmission(state, cfg, request);
    assert.deepEqual([out.outcome, out.position], ['duplicate', null]);
    assert.equal(out.state, state);
  }
});

test('a full queue rejects with queue-full', () => {
  const cfg = config({ default: 1 });
  const bound = { maxQueuePerAgent: 2 };
  const { state, outcomes } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0, bound),
    req('b', 'main', 0, bound),
    req('c', 'main', 0, bound),
    req('d', 'main', 0, bound),
  ]);
  assert.deepEqual(
    outcomes.map((o) => [o.outcome, o.reason]),
    [
      ['admitted', null],
      ['queued', null],
      ['queued', null],
      ['rejected', 'queue-full'],
    ],
  );
  assert.equal(findAnywhere(state, 'd'), false);
  // A full queue for one agent does not reject another agent.
  assert.equal(requestAdmission(state, cfg, req('r', 'reviewer', 0, bound)).outcome, 'admitted');
  // A zero-length queue rejects instead of waiting; an admission still passes.
  const none = { maxQueuePerAgent: 0 };
  const zero = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0, none),
    req('b', 'main', 0, none),
  ]);
  assert.deepEqual(
    zero.outcomes.map((o) => o.outcome),
    ['admitted', 'rejected'],
  );
});

function findAnywhere(state, ticketId) {
  return Object.values(state.agents).some(
    (entry) => entry.active.includes(ticketId) || entry.queue.some((t) => t.ticketId === ticketId),
  );
}

test('malformed requests are rejected without changing the state', () => {
  const state = deepFreeze(createAdmissionState());
  const cases = [
    [{ agentId: 'main', nowMs: 0 }, 'invalid-ticket-id'],
    [{ ticketId: '', agentId: 'main', nowMs: 0 }, 'invalid-ticket-id'],
    [{ ticketId: 7, agentId: 'main', nowMs: 0 }, 'invalid-ticket-id'],
    [{ ticketId: 'a', nowMs: 0 }, 'invalid-agent-id'],
    [{ ticketId: 'a', agentId: '', nowMs: 0 }, 'invalid-agent-id'],
    [{ ticketId: 'a', agentId: 'main' }, 'invalid-now'],
    [{ ticketId: 'a', agentId: 'main', nowMs: Number.NaN }, 'invalid-now'],
    [{ ticketId: 'a', agentId: 'main', nowMs: Infinity }, 'invalid-now'],
    [req('a', 'main', 0, { maxWaitMs: 0 }), 'invalid-max-wait'],
    [req('a', 'main', 0, { maxWaitMs: -5 }), 'invalid-max-wait'],
    [req('a', 'main', 0, { maxWaitMs: Number.NaN }), 'invalid-max-wait'],
    [req('a', 'main', 0, { maxWaitMs: '1000' }), 'invalid-max-wait'],
    [req('a', 'main', 0, { maxQueuePerAgent: -1 }), 'invalid-max-queue'],
    [req('a', 'main', 0, { maxQueuePerAgent: 1.5 }), 'invalid-max-queue'],
    [undefined, 'invalid-ticket-id'],
  ];
  for (const cfg of [config(undefined), config({ default: 1 })]) {
    for (const [request, reason] of cases) {
      const out = requestAdmission(state, cfg, request);
      assert.deepEqual([out.outcome, out.position, out.reason], ['rejected', null, reason]);
      assert.equal(out.state, state);
    }
  }
});

test('burst for one capped agent never exceeds its cap while other agents progress', () => {
  const cfg = config({ default: 0, overrides: { main: 2, reviewer: 1 } });
  let state = deepFreeze(createAdmissionState());
  const admitted = new Set();
  const expired = new Set();
  const others = [];
  const step = (result) => {
    state = deepFreeze(result.state);
    const snap = admissionSnapshot(state);
    assert.ok((snap.perAgent.main?.active ?? 0) <= 2);
    assert.ok((snap.perAgent.reviewer?.active ?? 0) <= 1);
    return result;
  };

  for (let i = 0; i < 15; i += 1) {
    const out = step(requestAdmission(state, cfg, req(`m-${i}`, 'main', i, { maxWaitMs: 60 })));
    assert.equal(out.outcome, i < 2 ? 'admitted' : 'queued');
    if (out.outcome === 'admitted') admitted.add(`m-${i}`);
    if (i % 3 === 0) {
      // The unlimited agent is admitted at once in the middle of the burst.
      others.push(step(requestAdmission(state, cfg, req(`c-${i}`, 'coder', i))).outcome);
      const r = step(requestAdmission(state, cfg, req(`r-${i}`, 'reviewer', i)));
      assert.equal(r.outcome, i === 0 ? 'admitted' : 'queued');
    }
  }
  assert.deepEqual(others, Array(5).fill('admitted'));
  assert.equal(admissionSnapshot(state).perAgent.main.queued, 13);

  // The reviewer drains on its own schedule while main is still saturated.
  const r = step(
    releaseTicket(state, cfg, {
      ticketId: 'r-0',
      agentId: 'reviewer',
      cause: 'completed',
      nowMs: 15,
    }),
  );
  assert.deepEqual(r.promoted, ['r-3']);

  const causes = ['completed', 'error', 'cancelled'];
  let nowMs = 20;
  for (let round = 0; state.agents.main; round += 1) {
    assert.ok(round < 40, 'burst must drain');
    const out = step(
      releaseTicket(state, cfg, {
        ticketId: state.agents.main.active[0],
        agentId: 'main',
        cause: causes[round % 3],
        nowMs,
      }),
    );
    assert.equal(out.released, true);
    for (const id of out.promoted) admitted.add(id);
    for (const id of out.expired) if (id.startsWith('m-')) expired.add(id);
    nowMs += 10;
  }

  const all = Array.from({ length: 15 }, (_, i) => `m-${i}`);
  assert.deepEqual([...admitted, ...expired].sort(), [...all].sort());
  assert.ok(admitted.size > 2 && expired.size > 0);
  // Promotion followed arrival order among the tickets that did not expire.
  const order = [...admitted].map((id) => Number(id.slice(2)));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );

  const { peaks } = admissionSnapshot(state);
  assert.deepEqual(peaks.perAgent.main, { active: 2, queued: 13 });
  assert.equal(peaks.perAgent.reviewer.active, 1);
  assert.deepEqual(peaks.perAgent.coder, { active: 5, queued: 0 });
});

test('an unlimited agent tracks active counts and peaks', () => {
  const cfg = config({ default: 0 });
  let { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main'),
    req('b', 'main'),
    req('c', 'main'),
  ]);
  assert.deepEqual(admissionSnapshot(state), {
    activeTotal: 3,
    queuedTotal: 0,
    perAgent: { main: { active: 3, queued: 0 } },
    peaks: { activeTotal: 3, queuedTotal: 0, perAgent: { main: { active: 3, queued: 0 } } },
  });
  for (const ticketId of ['a', 'b', 'c']) {
    state = deepFreeze(
      releaseTicket(state, cfg, { ticketId, agentId: 'main', cause: 'completed', nowMs: 1 }).state,
    );
  }
  const after = admissionSnapshot(state);
  assert.deepEqual([after.activeTotal, after.perAgent], [0, {}]);
  assert.deepEqual(after.peaks, {
    activeTotal: 3,
    queuedTotal: 0,
    perAgent: { main: { active: 3, queued: 0 } },
  });
  // The snapshot does not alias the state.
  after.peaks.perAgent.main.active = 99;
  assert.equal(state.peaks.perAgent.main.active, 3);
});

test('raising a cap to unlimited drains the queue on the next transition', () => {
  const { state } = admitAll(createAdmissionState(), config({ default: 1 }), [
    req('a', 'main'),
    req('b', 'main'),
    req('c', 'main'),
  ]);
  const out = expireWaits(state, config({ default: 0 }), 1);
  assert.deepEqual(out.state.agents.main, { active: ['a', 'b', 'c'], queue: [] });
});

test('inputs are not mutated and the same inputs give the same outputs', () => {
  const cfg = config({ default: 1, overrides: { reviewer: 2 } });
  const { state } = admitAll(createAdmissionState(), cfg, [
    req('a', 'main', 0),
    req('b', 'main', 0, { maxWaitMs: 10 }),
    req('r', 'reviewer', 0),
  ]);
  const before = structuredClone(state);
  const request = deepFreeze(req('c', 'main', 5));
  const release = deepFreeze({ ticketId: 'a', agentId: 'main', cause: 'completed', nowMs: 20 });

  // Frozen inputs would throw on any write in strict mode.
  assert.deepEqual(requestAdmission(state, cfg, request), requestAdmission(state, cfg, request));
  assert.deepEqual(releaseTicket(state, cfg, release), releaseTicket(state, cfg, release));
  assert.deepEqual(expireWaits(state, cfg, 20), expireWaits(state, cfg, 20));
  assert.deepEqual(admissionSnapshot(state), admissionSnapshot(state));
  assert.deepEqual(state, before);

  const raw = deepFreeze({ default: 1, overrides: { main: -1 } });
  assert.deepEqual(normalizeSessionConcurrency(raw), normalizeSessionConcurrency(raw));
  // The state is plain data and survives a JSON round trip.
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
});

const HOSTILE_KEYS = ['__proto__', 'constructor', 'prototype', 'toString'];

// An object with one own enumerable property, including for '__proto__'.
const own = (key, value) => ({ [key]: value });

test('prototype-named agent ids are ordinary agents', () => {
  const cfg = config({ default: 1 });
  for (const name of HOSTILE_KEYS) {
    assert.equal(capForAgent(cfg, name), 1);
    let { state, outcomes } = admitAll(createAdmissionState(), cfg, [
      req('t1', name, 0),
      req('t2', name, 0, { maxWaitMs: 1000 }),
      req('t3', name, 0, { maxWaitMs: 5000 }),
      req('t1', name, 1),
      req('t2', name, 1),
    ]);
    assert.deepEqual(
      outcomes.map((o) => [o.outcome, o.position]),
      [
        ['admitted', null],
        ['queued', 1],
        ['queued', 2],
        ['duplicate', null],
        ['duplicate', null],
      ],
      name,
    );
    assert.deepEqual(Object.keys(state.agents), [name]);
    assert.equal(Object.getPrototypeOf(state.agents), Object.prototype);
    assert.deepEqual(state.agents[name].active, ['t1']);

    const snap = admissionSnapshot(state);
    assert.deepEqual(snap, {
      activeTotal: 1,
      queuedTotal: 2,
      perAgent: own(name, { active: 1, queued: 2 }),
      peaks: { activeTotal: 1, queuedTotal: 2, perAgent: own(name, { active: 1, queued: 2 }) },
    });
    assert.ok(Object.hasOwn(snap.perAgent, name) && Object.hasOwn(snap.peaks.perAgent, name));

    // The state survives a JSON round trip and the copy behaves the same.
    const copy = deepFreeze(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(copy, state);
    assert.ok(Object.hasOwn(copy.agents, name) && Object.hasOwn(copy.peaks.perAgent, name));
    assert.deepEqual(admissionSnapshot(copy), snap);
    assert.equal(requestAdmission(copy, cfg, req('t1', name, 2)).outcome, 'duplicate');
    assert.deepEqual(
      releaseTicket(copy, cfg, { ticketId: 't1', nowMs: 2 }),
      releaseTicket(state, cfg, { ticketId: 't1', nowMs: 2 }),
    );

    const waited = expireWaits(state, cfg, 1000);
    assert.deepEqual(waited.expired, [{ ticketId: 't2', agentId: name }]);
    assert.deepEqual(
      waited.state.agents[name].queue.map((t) => t.ticketId),
      ['t3'],
    );

    let out = releaseTicket(state, cfg, { ticketId: 't1', agentId: name, nowMs: 2 });
    assert.deepEqual([out.released, out.promoted, out.expired], [true, ['t2'], []]);
    assert.deepEqual(out.state.agents[name].active, ['t2']);
    state = deepFreeze(out.state);
    // The freed slot went to t2, so the cap still holds for a new arrival.
    assert.equal(requestAdmission(state, cfg, req('t4', name, 3)).outcome, 'queued');

    for (const ticketId of ['t2', 't3']) {
      out = releaseTicket(state, cfg, { ticketId, agentId: name, nowMs: 4 });
      assert.equal(out.released, true);
      state = deepFreeze(out.state);
    }
    assert.deepEqual(Object.keys(state.agents), []);
    assert.equal(releaseTicket(state, cfg, { ticketId: 't1', nowMs: 5 }).released, false);
    const after = admissionSnapshot(state);
    assert.deepEqual([after.activeTotal, after.queuedTotal, after.perAgent], [0, 0, {}]);
    assert.deepEqual(after.peaks.perAgent, own(name, { active: 1, queued: 2 }));
  }
});

test('prototype-named agents stay isolated from each other and from overrides', () => {
  const cfg = config({ default: 1, overrides: { constructor: 2 } });
  assert.equal(capForAgent(cfg, 'constructor'), 2);
  assert.equal(capForAgent(cfg, '__proto__'), 1);
  const requests = HOSTILE_KEYS.flatMap((name) =>
    ['a', 'b', 'c'].map((n) => req(`${name}-${n}`, name)),
  );
  const { state } = admitAll(createAdmissionState(), cfg, requests);
  const perAgent = {};
  for (const name of HOSTILE_KEYS) {
    const active = name === 'constructor' ? 2 : 1;
    Object.defineProperty(perAgent, name, {
      value: { active, queued: 3 - active },
      enumerable: true,
    });
  }
  assert.deepEqual(Object.keys(perAgent).sort(), [...HOSTILE_KEYS].sort());
  assert.deepEqual(admissionSnapshot(state).perAgent, perAgent);
  assert.deepEqual(admissionSnapshot(state).peaks.perAgent, perAgent);
});

test('a deserialized state with an own __proto__ agent key is kept', () => {
  const cfg = config({ default: 1 });
  const state = deepFreeze(
    JSON.parse(
      '{"agents":{"__proto__":{"active":["x"],"queue":[]}},' +
        '"peaks":{"activeTotal":1,"queuedTotal":0,"perAgent":{"__proto__":{"active":1,"queued":0}}}}',
    ),
  );
  assert.deepEqual(admissionSnapshot(state).perAgent, own('__proto__', { active: 1, queued: 0 }));
  assert.equal(requestAdmission(state, cfg, req('x', 'main', 1)).outcome, 'duplicate');
  const next = requestAdmission(state, cfg, req('y', '__proto__', 1));
  assert.deepEqual([next.outcome, next.position], ['queued', 1]);
  assert.deepEqual(
    admissionSnapshot(next.state).peaks.perAgent,
    own('__proto__', { active: 1, queued: 1 }),
  );
  const out = releaseTicket(next.state, cfg, { ticketId: 'x', nowMs: 2 });
  assert.deepEqual([out.released, out.promoted], [true, ['y']]);
  assert.deepEqual(expireWaits(state, cfg, 5).state, state);
});

test('prototype-named ticket ids are ordinary tickets', () => {
  const cfg = config({ default: 1 });
  const [first, second, third, fourth] = HOSTILE_KEYS;
  let { state, outcomes } = admitAll(createAdmissionState(), cfg, [
    req(first, 'main', 0),
    req(second, 'main', 0, { maxWaitMs: 1000 }),
    req(third, 'main', 0),
    req(fourth, 'reviewer', 0),
    ...HOSTILE_KEYS.map((ticketId) => req(ticketId, 'coder', 1)),
  ]);
  assert.deepEqual(
    outcomes.map((o) => o.outcome),
    ['admitted', 'queued', 'queued', 'admitted', ...HOSTILE_KEYS.map(() => 'duplicate')],
  );
  assert.deepEqual(admissionSnapshot(state).perAgent, {
    main: { active: 1, queued: 2 },
    reviewer: { active: 1, queued: 0 },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(expireWaits(state, cfg, 1000).expired, [{ ticketId: second, agentId: 'main' }]);

  let out = releaseTicket(state, cfg, { ticketId: first, nowMs: 1 });
  assert.deepEqual([out.released, out.promoted], [true, [second]]);
  state = deepFreeze(out.state);
  assert.equal(releaseTicket(state, cfg, { ticketId: first, nowMs: 2 }).released, false);
  out = releaseTicket(state, cfg, { ticketId: third, cause: 'cancelled', nowMs: 2 });
  assert.deepEqual([out.released, out.promoted], [true, []]);
  assert.deepEqual(out.state.agents.main, { active: [second], queue: [] });
});

test('a __proto__ override key is rejected and prototype-named keys are own properties', () => {
  const out = normalizeSessionConcurrency(JSON.parse('{"overrides":{"__proto__":1}}'));
  assert.deepEqual(out, { default: 0, overrides: {}, invalid: ['overrides.__proto__'] });
  assert.deepEqual(Object.keys(out.overrides), []);
  assert.equal(Object.getPrototypeOf(out.overrides), Object.prototype);
  assert.equal(capForAgent(out, '__proto__'), 0);

  const named = normalizeSessionConcurrency(
    JSON.parse('{"default":1,"overrides":{"constructor":2,"prototype":3,"__proto__":4}}'),
  );
  assert.deepEqual(named.overrides, { constructor: 2, prototype: 3 });
  assert.deepEqual(named.invalid, ['overrides.__proto__']);
  assert.deepEqual(
    ['constructor', 'prototype', '__proto__', 'toString'].map((id) => capForAgent(named, id)),
    [2, 3, 1, 1],
  );
  // A config whose own top-level key is __proto__ does not supply a cap.
  const top = normalizeSessionConcurrency(JSON.parse('{"__proto__":{"default":5}}'));
  assert.deepEqual(top, { default: 0, overrides: {}, invalid: [] });
});

test('a release never promotes another agent, even after that agent gains room', () => {
  const tight = config({ default: 0, overrides: { main: 1, reviewer: 1 } });
  const { state } = admitAll(createAdmissionState(), tight, [
    req('r1', 'reviewer'),
    req('r2', 'reviewer'),
    req('r3', 'reviewer'),
    req('m1', 'main'),
    req('m2', 'main'),
  ]);
  const roomy = config({ default: 0, overrides: { main: 1, reviewer: 2 } });

  let out = releaseTicket(state, roomy, { ticketId: 'm1', agentId: 'main', nowMs: 1 });
  assert.deepEqual([out.released, out.promoted], [true, ['m2']]);
  assert.deepEqual(out.state.agents.reviewer, state.agents.reviewer);

  // Cancelling a queued main ticket, and a release with unlimited reviewer.
  out = releaseTicket(state, roomy, { ticketId: 'm2', cause: 'cancelled', nowMs: 1 });
  assert.deepEqual(out.promoted, []);
  assert.deepEqual(out.state.agents.reviewer, state.agents.reviewer);
  const open = config({ default: 0, overrides: { main: 1 } });
  out = releaseTicket(state, open, { ticketId: 'm1', nowMs: 1 });
  assert.deepEqual(out.promoted, ['m2']);
  assert.deepEqual(out.state.agents.reviewer, state.agents.reviewer);

  // The release still expires another agent's overdue wait without promoting.
  out = releaseTicket(state, roomy, { ticketId: 'm1', nowMs: 60_000 });
  assert.deepEqual([out.promoted, out.expired], [[], ['r2', 'r3', 'm2']]);
  assert.deepEqual(out.state.agents, { reviewer: { active: ['r1'], queue: [] } });

  // The reviewer's own release, or expireWaits, uses the new room.
  out = releaseTicket(state, roomy, { ticketId: 'r1', agentId: 'reviewer', nowMs: 1 });
  assert.deepEqual(out.promoted, ['r2', 'r3']);
  assert.deepEqual(out.state.agents.main, state.agents.main);
  assert.deepEqual(expireWaits(state, roomy, 1).state.agents.reviewer, {
    active: ['r1', 'r2'],
    queue: [{ ticketId: 'r3', enqueuedAtMs: 0, maxWaitMs: 60_000 }],
  });
});

test('non-plain object instances are not accepted as config or overrides', () => {
  class Caps {
    default = 1;
  }
  const instances = [new Date(0), new Map([['default', 1]]), new Set([1]), /x/, new Caps()];
  for (const instance of instances) {
    assert.deepEqual(normalizeSessionConcurrency(instance), {
      default: 0,
      overrides: {},
      invalid: ['config'],
    });
    assert.deepEqual(normalizeSessionConcurrency({ default: 2, overrides: instance }), {
      default: 2,
      overrides: {},
      invalid: ['overrides'],
    });
    // capForAgent ignores a non-plain overrides value and uses the default.
    assert.equal(capForAgent({ default: 2, overrides: instance }, 'main'), 2);
  }
  const bare = Object.assign(Object.create(null), { default: 1 });
  bare.overrides = Object.assign(Object.create(null), { main: 2 });
  assert.deepEqual(normalizeSessionConcurrency(bare), {
    default: 1,
    overrides: { main: 2 },
    invalid: [],
  });
});

function withObjectPrototype(props, fn) {
  const saved = new Map();
  for (const key of Object.keys(props)) {
    saved.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value: props[key],
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }
  try {
    return fn();
  } finally {
    for (const [key, desc] of saved) {
      if (desc === undefined) Reflect.deleteProperty(Object.prototype, key);
      else Object.defineProperty(Object.prototype, key, desc);
    }
  }
}

test('inherited Object.prototype properties never invent caps or overrides', () => {
  const keys = ['default', 'overrides', 'main', 'maxWaitMs', 'maxQueuePerAgent'];
  withObjectPrototype(
    { default: 1, overrides: { main: 1 }, main: 1, maxWaitMs: 1, maxQueuePerAgent: 0 },
    () => {
      const empty = normalizeSessionConcurrency({});
      assert.deepEqual(empty, { default: 0, overrides: {}, invalid: [] });
      assert.equal(capForAgent(empty, 'main'), 0);
      assert.equal(capForAgent({}, 'main'), 0);
      assert.equal(capForAgent({ overrides: {} }, 'main'), 0);
      assert.equal(capForAgent({ default: 2 }, 'main'), 2);
      assert.equal(capForAgent(new Date(0), 'main'), 0);

      for (const cfg of [{}, empty]) {
        const { outcomes } = admitAll(createAdmissionState(), cfg, [
          req('p1', 'main', 0),
          req('p2', 'main', 1),
          req('p3', 'coder', 2),
        ]);
        assert.deepEqual(
          outcomes.map((o) => o.outcome),
          ['admitted', 'admitted', 'admitted'],
        );
      }

      const capped = { default: 1 };
      const { state, outcomes } = admitAll(createAdmissionState(), capped, [
        req('q1', 'main', 0),
        req('q2', 'main', 0),
      ]);
      assert.deepEqual(
        outcomes.map((o) => o.outcome),
        ['admitted', 'queued'],
      );
      assert.deepEqual(expireWaits(state, capped, 10).expired, []);
    },
  );
  withObjectPrototype({ default: -1, overrides: 'bad' }, () => {
    assert.deepEqual(normalizeSessionConcurrency({}), { default: 0, overrides: {}, invalid: [] });
  });
  for (const key of keys) {
    assert.equal(Object.hasOwn(Object.prototype, key), false, key);
  }
});

test('requestAdmission reports expired and promoted tickets and never promotes other agents', () => {
  const cfg1 = config({ default: 1 });
  const cfg2 = config({ default: 2 });
  const { state } = admitAll(createAdmissionState(), cfg1, [
    req('a1', 'a', 0),
    req('a2', 'a', 0, { maxWaitMs: 10 }),
  ]);

  // Silent expiry repro: an unrelated request expires overdue waits of another
  // agent and reports them.
  const expiredOut = requestAdmission(state, cfg1, req('b1', 'b', 100));
  assert.equal(expiredOut.outcome, 'admitted');
  assert.deepEqual(expiredOut.promoted, []);
  assert.deepEqual(expiredOut.expired, ['a2']);
  assert.deepEqual(expiredOut.state.agents.a, { active: ['a1'], queue: [] });

  // No cross-agent promotion repro: raising the cap does not let an unrelated
  // agent's request promote agent a's queued ticket.
  const isolatedOut = requestAdmission(state, cfg2, req('b1', 'b', 1));
  assert.equal(isolatedOut.outcome, 'admitted');
  assert.deepEqual(isolatedOut.promoted, []);
  assert.deepEqual(isolatedOut.expired, []);
  assert.deepEqual(isolatedOut.state.agents.a, state.agents.a);

  // Same-agent promotion is reported on queued, admitted, and queue-full paths.
  const queuedOut = requestAdmission(state, cfg2, req('a3', 'a', 1));
  assert.deepEqual([queuedOut.outcome, queuedOut.position], ['queued', 1]);
  assert.deepEqual(queuedOut.promoted, ['a2']);
  assert.deepEqual(queuedOut.expired, []);
  assert.deepEqual(queuedOut.state.agents.a.active, ['a1', 'a2']);

  const admittedOut = requestAdmission(state, config({ default: 3 }), req('a3', 'a', 1));
  assert.equal(admittedOut.outcome, 'admitted');
  assert.deepEqual(admittedOut.promoted, ['a2']);
  assert.deepEqual(admittedOut.expired, []);
  assert.deepEqual(admittedOut.state.agents.a.active, ['a1', 'a2', 'a3']);

  const { state: bothState } = admitAll(createAdmissionState(), cfg1, [
    req('a1', 'a', 0),
    req('a2', 'a', 0, { maxWaitMs: 100 }),
    req('b1', 'b', 0),
    req('b2', 'b', 0, { maxWaitMs: 10 }),
  ]);
  const fullOut = requestAdmission(bothState, cfg2, req('a3', 'a', 10, { maxQueuePerAgent: 0 }));
  assert.deepEqual([fullOut.outcome, fullOut.reason], ['rejected', 'queue-full']);
  assert.deepEqual(fullOut.promoted, ['a2']);
  assert.deepEqual(fullOut.expired, ['b2']);
  assert.deepEqual(fullOut.state.agents.a, { active: ['a1', 'a2'], queue: [] });
  assert.deepEqual(fullOut.state.agents.b, { active: ['b1'], queue: [] });

  // Invalid request and duplicate ticket report empty promoted and expired lists.
  const invalidOut = requestAdmission(state, cfg1, { ticketId: '', agentId: 'a', nowMs: 1 });
  assert.deepEqual([invalidOut.outcome, invalidOut.reason], ['rejected', 'invalid-ticket-id']);
  assert.deepEqual(invalidOut.promoted, []);
  assert.deepEqual(invalidOut.expired, []);

  const dupOut = requestAdmission(state, cfg1, req('a1', 'a', 1));
  assert.deepEqual([dupOut.outcome, dupOut.reason], ['duplicate', 'duplicate-ticket']);
  assert.deepEqual(dupOut.promoted, []);
  assert.deepEqual(dupOut.expired, []);
});

test('expireWaits reports promoted tickets alongside expired ones', () => {
  const cfg1 = config({ default: 1 });
  const cfg2 = config({ default: 2 });
  const { state } = admitAll(createAdmissionState(), cfg1, [req('a1', 'a', 0), req('a2', 'a', 0)]);

  // Silent promotion repro: raising the cap promotes a2 and reports it.
  const promotedOnly = expireWaits(state, cfg2, 1);
  assert.deepEqual(promotedOnly.expired, []);
  assert.deepEqual(promotedOnly.promoted, [{ ticketId: 'a2', agentId: 'a' }]);
  assert.deepEqual(promotedOnly.state.agents.a, { active: ['a1', 'a2'], queue: [] });

  // Simultaneous multi-agent expiry and promotion.
  const { state: multiState } = admitAll(createAdmissionState(), cfg1, [
    req('m1', 'main', 0),
    req('m2', 'main', 0, { maxWaitMs: 100 }),
    req('r1', 'reviewer', 0),
    req('r2', 'reviewer', 0, { maxWaitMs: 10 }),
    req('r3', 'reviewer', 0, { maxWaitMs: 100 }),
  ]);
  const multiOut = expireWaits(multiState, cfg2, 10);
  assert.deepEqual(multiOut.expired, [{ ticketId: 'r2', agentId: 'reviewer' }]);
  assert.deepEqual(multiOut.promoted, [
    { ticketId: 'm2', agentId: 'main' },
    { ticketId: 'r3', agentId: 'reviewer' },
  ]);

  // Drain to unlimited reports every promoted ticket.
  const { state: drainState } = admitAll(createAdmissionState(), cfg1, [
    req('a1', 'main', 0),
    req('a2', 'main', 0),
    req('a3', 'main', 0),
  ]);
  const drainOut = expireWaits(drainState, config({ default: 0 }), 1);
  assert.deepEqual(drainOut.expired, []);
  assert.deepEqual(drainOut.promoted, [
    { ticketId: 'a2', agentId: 'main' },
    { ticketId: 'a3', agentId: 'main' },
  ]);

  // Non-finite nowMs after a cap raise still reports promotion.
  const nanOut = expireWaits(state, cfg2, Number.NaN);
  assert.deepEqual(nanOut.expired, []);
  assert.deepEqual(nanOut.promoted, [{ ticketId: 'a2', agentId: 'a' }]);

  // Prototype-named agent id reports promotion cleanly.
  const { state: protoState } = admitAll(createAdmissionState(), cfg1, [
    req('t1', '__proto__', 0),
    req('t2', '__proto__', 0),
  ]);
  const protoOut = expireWaits(protoState, cfg2, 1);
  assert.deepEqual(protoOut.expired, []);
  assert.deepEqual(protoOut.promoted, [{ ticketId: 't2', agentId: '__proto__' }]);
});
