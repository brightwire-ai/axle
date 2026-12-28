// Dispatch outcome classification (src/dispatch-outcome.js): a lost submission response is never
// treated as a terminal failure, and `retry-once` is returned only for a confirmed terminal failure
// with a known unused recovery and passing ownership and policy checks. All rows are synthetic.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RUNNER_ACTIVE_STATES, RUNNER_TERMINAL_STATES } from '../src/admission.js';
import {
  ACTIVE_STATES,
  classifyDispatchOutcome,
  countDistinctAttempts,
  normalizeRunnerStatus,
  TERMINAL_STATES,
} from '../src/dispatch-outcome.js';

const CARD = 'card-1';
const row = (id, status, cardId = CARD) => ({ id, cardId, status });
const lost = { acknowledged: false, runnerId: null, transport: 'timeout' };
const acked = (runnerId) => ({ acknowledged: true, runnerId, transport: 'response' });

function input(overrides = {}) {
  return {
    cardId: CARD,
    submission: lost,
    inventory: [],
    inventoryComplete: true,
    recoveryAttempts: 0,
    ownershipOk: true,
    policyOk: true,
    ...overrides,
  };
}

const classify = (overrides) => classifyDispatchOutcome(input(overrides));

test('state lists match the admission lists and are frozen', () => {
  assert.deepEqual([...ACTIVE_STATES], [...RUNNER_ACTIVE_STATES]);
  assert.deepEqual([...TERMINAL_STATES], [...RUNNER_TERMINAL_STATES]);
  assert.ok(Object.isFrozen(ACTIVE_STATES));
  assert.ok(Object.isFrozen(TERMINAL_STATES));
});

test('normalizeRunnerStatus lowercases, trims and maps timed_out', () => {
  assert.equal(normalizeRunnerStatus('timed_out'), 'timed-out');
  assert.equal(normalizeRunnerStatus('  Timed_Out '), 'timed-out');
  assert.equal(normalizeRunnerStatus('timed-out'), 'timed-out');
  assert.equal(normalizeRunnerStatus(' RUNNING '), 'running');
  for (const value of [null, undefined, 7, {}, ['running']]) {
    assert.equal(normalizeRunnerStatus(value), '');
  }
});

test('countDistinctAttempts counts one runner id once and returns null for a non-array', () => {
  const rows = [
    row('runner-a', 'running'),
    row('runner-a', 'running'),
    row('runner-a', 'failed'),
    row('runner-z', 'running', 'card-2'),
  ];
  assert.equal(countDistinctAttempts(rows, CARD), 1);
  assert.equal(countDistinctAttempts([...rows, row('runner-b', 'queued')], CARD), 2);
  assert.equal(countDistinctAttempts([], CARD), 0);
  // A malformed row means the rows were not read reliably: no count, rather than a silent skip.
  for (const malformed of [
    null,
    'x',
    { cardId: CARD },
    { id: 'runner-b' },
    { id: 'runner-b', card_id: CARD },
    { id: 'runner-b', cardId: '  ' },
    { id: 'runner-b', cardId: 7 },
    { id: 'runner-b', cardId: CARD },
    { id: 'runner-b', cardId: CARD, status: null },
    { id: 'runner-b', cardId: CARD, status: '' },
  ]) {
    assert.equal(countDistinctAttempts([...rows, malformed], CARD), null);
  }
  for (const value of [null, undefined, 'rows', { length: 1 }]) {
    assert.equal(countDistinctAttempts(value, CARD), null);
  }
});

test('client timeout with a complete empty inventory is unacknowledged and holds', () => {
  assert.deepEqual(classify(), {
    outcome: 'unacknowledged',
    action: 'hold',
    runnerId: null,
    attempts: 0,
    retriesLeft: null,
    reason: 'no-runner-for-card',
  });
  // Rows for another card are not evidence about this one.
  const other = classify({ inventory: [row('runner-z', 'failed', 'card-2')] });
  assert.equal(other.outcome, 'unacknowledged');
  assert.equal(other.action, 'hold');
  // An acknowledgement without a runner id is still unacknowledged.
  const noId = classify({ submission: { acknowledged: true, runnerId: null, transport: 'error' } });
  assert.equal(noId.outcome, 'unacknowledged');
  assert.equal(noId.action, 'hold');
});

test('client timeout with an unreadable or partial inventory is unknown and holds', () => {
  const cases = [
    { inventory: null },
    { inventory: undefined },
    { inventory: 'rows' },
    { inventory: [], inventoryComplete: false },
    { inventory: [], inventoryComplete: undefined },
    { inventory: [], inventoryComplete: 'true' },
    // A partial read that happens to show a failed runner grants nothing.
    { inventory: [row('runner-a', 'failed')], inventoryComplete: false },
    // A malformed row makes the read unreliable.
    { inventory: [row('runner-a', 'failed'), null] },
    { inventory: [{ cardId: CARD, status: 'failed' }] },
  ];
  for (const overrides of cases) {
    assert.deepEqual(
      classify(overrides),
      {
        outcome: 'unknown',
        action: 'hold',
        runnerId: null,
        attempts: null,
        retriesLeft: null,
        reason: 'inventory-unavailable',
      },
      JSON.stringify(overrides),
    );
  }
});

test('late acceptance after a client timeout adopts the running runner', () => {
  for (const status of ['queued', 'running', 'partial']) {
    assert.deepEqual(classify({ inventory: [row('runner-a', status)] }), {
      outcome: 'active',
      action: 'adopt',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'late-acceptance',
    });
  }
});

test('an acknowledged active runner waits, and partial counts as active', () => {
  for (const status of ['queued', 'running', 'partial']) {
    assert.deepEqual(
      classify({ submission: acked('runner-a'), inventory: [row('runner-a', status)] }),
      {
        outcome: 'active',
        action: 'wait',
        runnerId: 'runner-a',
        attempts: 1,
        retriesLeft: null,
        reason: 'runner-active',
      },
    );
  }
});

test('an acknowledged runner found in a partial inventory is classified without a count', () => {
  const out = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'running')],
    inventoryComplete: false,
  });
  assert.deepEqual(out, {
    outcome: 'active',
    action: 'wait',
    runnerId: 'runner-a',
    attempts: null,
    retriesLeft: null,
    reason: 'runner-active',
  });
  const odd = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'exploded')],
    inventoryComplete: false,
  });
  assert.equal(odd.outcome, 'unknown');
  assert.equal(odd.action, 'hold');
});

test('a partial inventory never grants a retry, even for the acknowledged runner', () => {
  const out = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'timed-out')],
    inventoryComplete: false,
  });
  assert.equal(out.outcome, 'terminal-failed');
  assert.equal(out.action, 'hold');
  assert.equal(out.attempts, null);
  assert.equal(out.retriesLeft, null);
  assert.equal(out.reason, 'inventory-incomplete');
});

test('an acknowledged runner missing from the inventory holds instead of using another row', () => {
  const complete = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-b', 'failed')],
  });
  assert.deepEqual(complete, {
    outcome: 'unknown',
    action: 'hold',
    runnerId: 'runner-a',
    attempts: 1,
    retriesLeft: null,
    reason: 'acknowledged-runner-missing',
  });
  for (const overrides of [{ inventory: null }, { inventory: [], inventoryComplete: false }]) {
    const out = classify({ submission: acked('runner-a'), ...overrides });
    assert.equal(out.outcome, 'unknown');
    assert.equal(out.action, 'hold');
    assert.equal(out.attempts, null);
    assert.equal(out.retriesLeft, null);
  }
  const wrongCard = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'failed', 'card-2')],
  });
  assert.equal(wrongCard.outcome, 'unknown');
  assert.equal(wrongCard.action, 'hold');
  assert.equal(wrongCard.reason, 'acknowledged-runner-card-mismatch');
});

test('confirmed timed-out with an unused recovery and passing checks is the only retry', () => {
  assert.deepEqual(
    classify({ submission: acked('runner-a'), inventory: [row('runner-a', 'timed-out')] }),
    {
      outcome: 'terminal-failed',
      action: 'retry-once',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: 1,
      reason: 'confirmed-terminal-failure',
    },
  );
  // The timed_out spelling and duplicate notices for one runner id classify the same way.
  const dup = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'timed_out'), row('runner-a', 'timed-out')],
  });
  assert.equal(dup.action, 'retry-once');
  assert.equal(dup.attempts, 1);
});

test('unacknowledged submission with a failed or timed-out row holds without retrying or blocking', () => {
  const unackedSubmissions = [
    lost,
    { acknowledged: true, runnerId: null, transport: 'error' },
    { acknowledged: false, runnerId: 'runner-a', transport: 'timeout' },
  ];
  for (const status of ['failed', 'timed-out', 'timed_out']) {
    for (const recoveryAttempts of [0, 1, 2, null]) {
      for (const submission of unackedSubmissions) {
        for (const inventory of [
          [row('runner-a', status)],
          [row('runner-a', status), row('runner-a', status)],
          [{ ...row('runner-a', status), createdAt: T2, dispatchGeneration: 2 }],
        ]) {
          assert.deepEqual(
            classify({ submission, inventory, recoveryAttempts }),
            {
              outcome: 'unknown',
              action: 'hold',
              runnerId: 'runner-a',
              attempts: 1,
              retriesLeft: null,
              reason: 'unacknowledged-terminal-failure',
            },
            JSON.stringify({ status, recoveryAttempts, submission, inventory }),
          );
        }
      }
    }
  }
});

test('retry-once and blocked are returned for no other combination of status and guards', () => {
  const statuses = [
    'queued',
    'running',
    'partial',
    'needs-input',
    'succeeded',
    'cancelled',
    'failed',
    'timed-out',
    'timed_out',
    'exploded',
    '',
    null,
  ];
  const failed = ['failed', 'timed-out', 'timed_out'];
  for (const status of statuses) {
    for (const submission of [lost, acked('runner-a')]) {
      for (const inventoryComplete of [true, false]) {
        for (const recoveryAttempts of [null, undefined, 0, 1, 2, -1, 0.5, '0', Number.NaN]) {
          for (const ownershipOk of [true, false, undefined, 'yes']) {
            for (const policyOk of [true, false, undefined, 1]) {
              const out = classify({
                submission,
                inventory: [row('runner-a', status)],
                inventoryComplete,
                recoveryAttempts,
                ownershipOk,
                policyOk,
              });
              const expected =
                submission.acknowledged === true &&
                failed.includes(status) &&
                inventoryComplete === true &&
                recoveryAttempts === 0 &&
                ownershipOk === true &&
                policyOk === true;
              const expectedBlocked =
                submission.acknowledged === true &&
                failed.includes(status) &&
                inventoryComplete === true &&
                Number.isInteger(recoveryAttempts) &&
                recoveryAttempts >= 1 &&
                ownershipOk === true &&
                policyOk === true;
              assert.equal(out.action === 'retry-once', expected);
              assert.equal(out.retriesLeft === 1, expected);
              assert.equal(out.action === 'blocked', expectedBlocked);
              assert.equal(out.retriesLeft === 0, expectedBlocked);
            }
          }
        }
      }
    }
  }
});

test('confirmed failed with a used recovery is blocked', () => {
  for (const recoveryAttempts of [1, 3]) {
    assert.deepEqual(
      classify({
        submission: acked('runner-a'),
        inventory: [row('runner-a', 'failed')],
        recoveryAttempts,
      }),
      {
        outcome: 'terminal-failed',
        action: 'blocked',
        runnerId: 'runner-a',
        attempts: 1,
        retriesLeft: 0,
        reason: 'recovery-used',
      },
    );
  }
});

test('confirmed timed-out with an unknown recovery count holds', () => {
  for (const recoveryAttempts of [null, undefined, '0', -1, 0.5, Number.NaN]) {
    const out = classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'timed-out')],
      recoveryAttempts,
    });
    assert.equal(out.outcome, 'terminal-failed');
    assert.equal(out.action, 'hold');
    assert.equal(out.retriesLeft, null);
    assert.equal(out.reason, 'recovery-unknown');
  }
});

test('confirmed failed without ownership or policy holds with the reason', () => {
  const base = { submission: acked('runner-a'), inventory: [row('runner-a', 'failed')] };
  for (const [overrides, reason] of [
    [{ ownershipOk: false }, 'ownership'],
    [{ ownershipOk: undefined }, 'ownership'],
    [{ policyOk: false }, 'policy'],
    [{ policyOk: 'true' }, 'policy'],
    [{ ownershipOk: false, policyOk: false }, 'ownership'],
  ]) {
    const out = classify({ ...base, ...overrides });
    assert.equal(out.outcome, 'terminal-failed');
    assert.equal(out.action, 'hold');
    assert.equal(out.retriesLeft, null);
    assert.equal(out.reason, reason);
  }
});

test('a failed runner does not retry while another runner for the card is active', () => {
  const out = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'failed'), row('runner-b', 'running')],
  });
  assert.equal(out.outcome, 'terminal-failed');
  assert.equal(out.action, 'hold');
  assert.equal(out.attempts, 2);
  assert.equal(out.retriesLeft, null);
  assert.equal(out.reason, 'other-runner-active');
});

test('needs-input, cancelled and succeeded map to hold, hold and done', () => {
  for (const [status, outcome, action] of [
    ['needs-input', 'needs-input', 'hold'],
    ['cancelled', 'cancelled', 'hold'],
    ['succeeded', 'succeeded', 'done'],
    [' Succeeded ', 'succeeded', 'done'],
  ]) {
    for (const submission of [lost, acked('runner-a')]) {
      const out = classify({ submission, inventory: [row('runner-a', status)] });
      assert.equal(out.outcome, outcome);
      assert.equal(out.action, action);
      assert.equal(out.runnerId, 'runner-a');
      assert.equal(out.retriesLeft, null);
    }
  }
});

test('rows that disagree without an acknowledged runner id hold', () => {
  const inventory = [row('runner-a', 'failed'), row('runner-b', 'running')];
  assert.deepEqual(classify({ inventory }), {
    outcome: 'unknown',
    action: 'hold',
    runnerId: null,
    attempts: 2,
    retriesLeft: null,
    reason: 'ambiguous-rows',
  });
  // The acknowledged id disambiguates the same rows.
  const out = classify({ submission: acked('runner-b'), inventory });
  assert.equal(out.outcome, 'active');
  assert.equal(out.action, 'wait');
  // One runner id reported in two states is ambiguous too.
  const twoStates = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'running'), row('runner-a', 'failed')],
  });
  assert.equal(twoStates.outcome, 'unknown');
  assert.equal(twoStates.action, 'hold');
});

test('several runners in one agreed state classify without naming a runner', () => {
  const out = classify({ inventory: [row('runner-a', 'succeeded'), row('runner-b', 'succeeded')] });
  assert.equal(out.outcome, 'succeeded');
  assert.equal(out.action, 'done');
  assert.equal(out.runnerId, null);
  assert.equal(out.attempts, 2);
});

test('an unknown status string and a missing cardId are unknown and hold', () => {
  for (const status of ['exploded', 'starting']) {
    for (const submission of [lost, acked('runner-a')]) {
      const out = classify({ submission, inventory: [row('runner-a', status)] });
      assert.equal(out.outcome, 'unknown');
      assert.equal(out.action, 'hold');
      assert.equal(out.attempts, 1);
      assert.equal(out.retriesLeft, null);
      assert.equal(out.reason, 'unrecognized-status');
    }
  }
  for (const status of ['', '   ', null, undefined, 7]) {
    assert.deepEqual(classify({ submission: lost, inventory: [row('runner-a', status)] }), {
      outcome: 'unknown',
      action: 'hold',
      runnerId: null,
      attempts: null,
      retriesLeft: null,
      reason: 'inventory-unavailable',
    });
    assert.deepEqual(
      classify({ submission: acked('runner-a'), inventory: [row('runner-a', status)] }),
      {
        outcome: 'unknown',
        action: 'hold',
        runnerId: 'runner-a',
        attempts: null,
        retriesLeft: null,
        reason: 'acknowledged-runner-malformed-row',
      },
    );
  }
  for (const cardId of [undefined, null, '', 7]) {
    assert.deepEqual(classify({ cardId, inventory: [row('runner-a', 'failed')] }), {
      outcome: 'unknown',
      action: 'hold',
      runnerId: null,
      attempts: null,
      retriesLeft: null,
      reason: 'missing-card-id',
    });
  }
});

test('malformed input holds and never throws', () => {
  for (const value of [undefined, null, 'input', 7, [], {}]) {
    const out = classifyDispatchOutcome(value);
    assert.equal(out.outcome, 'unknown');
    assert.equal(out.action, 'hold');
    assert.equal(out.attempts, null);
    assert.equal(out.retriesLeft, null);
  }
  for (const submission of [undefined, null, 'lost', 7]) {
    const out = classify({ submission, inventory: [row('runner-a', 'failed')] });
    assert.equal(out.outcome, 'unknown');
    assert.equal(out.action, 'hold');
    assert.equal(out.reason, 'invalid-submission');
  }
  const throwing = {
    get cardId() {
      throw new Error('unreadable');
    },
  };
  assert.equal(classifyDispatchOutcome(throwing).action, 'hold');
});

test('inputs are not mutated', () => {
  const cases = [
    input(),
    input({ inventory: null }),
    input({ inventory: [row('runner-a', 'running')] }),
    input({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'timed_out'), row('runner-a', 'timed_out')],
    }),
    input({ inventory: [row('runner-a', 'failed'), row('runner-b', ' Running ')] }),
  ];
  for (const value of cases) {
    const before = structuredClone(value);
    classifyDispatchOutcome(value);
    countDistinctAttempts(value.inventory, value.cardId);
    assert.deepEqual(value, before);
  }
  // A deeply frozen input classifies the same way: nothing is written to it.
  const frozen = input({
    submission: Object.freeze(acked('runner-a')),
    inventory: Object.freeze([Object.freeze(row('runner-a', 'failed'))]),
  });
  assert.equal(classifyDispatchOutcome(Object.freeze(frozen)).action, 'retry-once');
});

// Rows with ordering metadata: a creation time, or a dispatch generation.
const rowAt = (id, status, createdAt) => ({ ...row(id, status), createdAt });
const rowGen = (id, status, dispatchGeneration) => ({ ...row(id, status), dispatchGeneration });
const T1 = '2026-01-01T00:00:00Z';
const T2 = '2026-01-01T00:05:00Z';
const ambiguous = (attempts) => ({
  outcome: 'unknown',
  action: 'hold',
  runnerId: null,
  attempts,
  retriesLeft: null,
  reason: 'ambiguous-rows',
});

test('several distinct failed runners without ordering hold instead of retrying', () => {
  for (const [first, second] of [
    ['failed', 'failed'],
    ['timed-out', 'timed-out'],
    ['timed_out', 'timed-out'],
  ]) {
    const out = classify({ inventory: [row('runner-a', first), row('runner-b', second)] });
    assert.deepEqual(out, ambiguous(2), `${first}/${second}`);
  }
  // A used recovery does not turn the unnamed runners into a blocked terminal failure either.
  const used = classify({
    inventory: [row('runner-a', 'failed'), row('runner-b', 'failed')],
    recoveryAttempts: 1,
  });
  assert.deepEqual(used, ambiguous(2));
  // Duplicate rows of one id still hold when unacknowledged, and retry only when acknowledged.
  const unackedDup = classify({
    inventory: [row('runner-a', 'failed'), row('runner-a', 'failed')],
  });
  assert.deepEqual(unackedDup, {
    outcome: 'unknown',
    action: 'hold',
    runnerId: 'runner-a',
    attempts: 1,
    retriesLeft: null,
    reason: 'unacknowledged-terminal-failure',
  });
  const dup = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'failed'), row('runner-a', 'failed')],
  });
  assert.equal(dup.action, 'retry-once');
  assert.equal(dup.runnerId, 'runner-a');
  assert.equal(dup.attempts, 1);
});

test('several distinct active runners without ordering hold instead of adopting', () => {
  for (const status of ['queued', 'running', 'partial']) {
    const out = classify({ inventory: [row('runner-a', status), row('runner-b', status)] });
    assert.deepEqual(out, ambiguous(2), status);
  }
});

test('an array is neither a submission nor an input', () => {
  const inventory = [row('runner-a', 'failed')];
  const submission = classify({ submission: [], inventory });
  assert.equal(submission.outcome, 'unknown');
  assert.equal(submission.action, 'hold');
  assert.equal(submission.reason, 'invalid-submission');
  for (const value of [[], [input({ inventory })]]) {
    const out = classifyDispatchOutcome(value);
    assert.equal(out.outcome, 'unknown');
    assert.equal(out.action, 'hold');
    assert.equal(out.reason, 'invalid-input');
  }
});

test('whitespace-only ids are not ids', () => {
  const blankCard = classify({ cardId: '  ', inventory: [row('runner-a', 'failed', '  ')] });
  assert.equal(blankCard.action, 'hold');
  assert.equal(blankCard.reason, 'missing-card-id');
  // A whitespace-only acknowledged runner id is no acknowledgement.
  const blankAck = classify({ submission: acked(' \t') });
  assert.equal(blankAck.outcome, 'unacknowledged');
  assert.equal(blankAck.action, 'hold');
  // A row with a whitespace-only id is malformed, so the read is not reliable.
  const blankRow = classify({ inventory: [row(' ', 'failed')] });
  assert.equal(blankRow.action, 'hold');
  assert.equal(blankRow.reason, 'inventory-unavailable');
  // The same row gives no count: a malformed row is never skipped silently.
  assert.equal(countDistinctAttempts([row(' ', 'failed')], CARD), null);
});

test('countDistinctAttempts returns 0 for an unusable cardId and null for unreadable rows', () => {
  const rows = [row('runner-a', 'failed'), { id: 'runner-b', status: 'failed' }];
  for (const cardId of [undefined, null, '', '   ', 7, {}]) {
    assert.equal(countDistinctAttempts(rows, cardId), 0);
  }
  const throwing = {
    get id() {
      throw new Error('unreadable');
    },
  };
  assert.equal(countDistinctAttempts([throwing], CARD), null);
});

test('disagreeing rows without an acknowledged runner id hold even with ordering metadata', () => {
  const cases = [
    // Older failed + newer running (ISO string, snake_case, Date, generation).
    [rowAt('runner-a', 'failed', T1), rowAt('runner-b', 'running', T2)],
    [rowAt('runner-b', 'running', T2), rowAt('runner-a', 'failed', T1)],
    [
      { ...row('runner-a', 'failed'), created_at: T1 },
      { ...row('runner-b', 'running'), created_at: T2, createdAt: T2 },
    ],
    [rowAt('runner-a', 'failed', new Date(T1)), rowAt('runner-b', 'running', new Date(T2))],
    [rowGen('runner-a', 'failed', 1), rowGen('runner-b', 'running', 2)],
    [
      { ...row('runner-a', 'failed'), dispatch_generation: 1 },
      { ...row('runner-b', 'running'), dispatch_generation: 2 },
    ],
    [
      { ...rowGen('runner-a', 'failed', 1), createdAt: T2 },
      { ...rowGen('runner-b', 'running', 2), createdAt: T1 },
    ],
    // Older succeeded + newer failed (must not retry against a prior row).
    [rowAt('runner-a', 'succeeded', T1), rowAt('runner-b', 'failed', T2)],
    [rowAt('runner-a', 'succeeded', new Date(T1)), rowAt('runner-b', 'failed', new Date(T2))],
    [rowGen('runner-a', 'succeeded', 1), rowGen('runner-b', 'failed', 2)],
    // Older running + newer failed.
    [rowAt('runner-a', 'running', T1), rowAt('runner-b', 'failed', T2)],
    // Older failed + newer succeeded.
    [rowAt('runner-a', 'failed', T1), rowAt('runner-b', 'succeeded', T2)],
    [rowAt('runner-a', 'failed', new Date(T1)), rowAt('runner-b', 'succeeded', new Date(T2))],
    // Distinct failed or active runners even with distinct timestamps or generations.
    [rowAt('runner-a', 'failed', T2), rowAt('runner-b', 'timed-out', T1)],
    [rowGen('runner-a', 'failed', 2), rowGen('runner-b', 'failed', 1)],
    [rowAt('runner-a', 'running', T1), rowAt('runner-b', 'running', T2)],
    [rowGen('runner-a', 'queued', 1), rowGen('runner-b', 'queued', 2)],
    // Generation tie with createdAt.
    [
      { ...rowGen('runner-a', 'failed', 2), createdAt: T1 },
      { ...rowGen('runner-b', 'running', 2), createdAt: T2 },
    ],
    [
      { ...rowGen('runner-a', 'failed', 2), createdAt: new Date(T1) },
      { ...rowGen('runner-b', 'running', 2), createdAt: new Date(T2) },
    ],
  ];
  for (const inventory of cases) {
    assert.deepEqual(classify({ inventory }), ambiguous(2), JSON.stringify(inventory));
  }

  // One runner id reported in two states holds even when timestamps or generations differ.
  for (const inventory of [
    [rowAt('runner-a', 'running', T1), rowAt('runner-a', 'succeeded', T2)],
    [rowGen('runner-a', 'running', 1), rowGen('runner-a', 'failed', 2)],
  ]) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'unknown',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'ambiguous-rows',
    });
  }
});

test('single-runner duplicate notices with ordering metadata still classify as one runner', () => {
  const dups = (status) => [
    [
      { ...rowAt('runner-a', status, T1), dispatchGeneration: 1 },
      { ...rowAt('runner-a', status, T2), dispatchGeneration: 2 },
    ],
    [rowAt('runner-a', status, new Date(T1)), rowAt('runner-a', status, new Date(T2))],
  ];
  for (const inventory of dups('running')) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'active',
      action: 'adopt',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'late-acceptance',
    });
  }
  for (const inventory of dups('succeeded')) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'succeeded',
      action: 'done',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'runner-succeeded',
    });
  }
  for (const inventory of dups('needs-input')) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'needs-input',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'awaiting-input',
    });
  }
  for (const inventory of dups('cancelled')) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'cancelled',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'runner-cancelled',
    });
  }
  for (const inventory of dups('failed')) {
    assert.deepEqual(classify({ inventory }), {
      outcome: 'unknown',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'unacknowledged-terminal-failure',
    });
  }
});

test('ordering never overrides an acknowledged runner id', () => {
  const inventory = [rowGen('runner-a', 'failed', 1), rowGen('runner-b', 'running', 2)];
  const out = classify({ submission: acked('runner-a'), inventory });
  assert.equal(out.outcome, 'terminal-failed');
  assert.equal(out.runnerId, 'runner-a');
  assert.equal(out.action, 'hold');
  assert.equal(out.reason, 'other-runner-active');
  const older = classify({
    submission: acked('runner-a'),
    inventory: [rowAt('runner-a', 'running', T1), rowAt('runner-b', 'succeeded', T2)],
  });
  assert.equal(older.action, 'wait');
  assert.equal(older.runnerId, 'runner-a');
});

test('retry-once, adopt and wait always name one runner', () => {
  const statuses = ['queued', 'running', 'succeeded', 'needs-input', 'failed', 'timed-out'];
  const orderings = [
    () => ({}),
    (index) => ({ createdAt: index === 0 ? T1 : T2 }),
    (index) => ({ createdAt: T1, dispatch_generation: index }),
    () => ({ createdAt: T1 }),
  ];
  let retries = 0;
  for (const first of statuses) {
    for (const second of statuses) {
      for (const secondId of ['runner-a', 'runner-b']) {
        for (const ordering of orderings) {
          for (const submission of [lost, acked('runner-a'), acked('runner-b'), []]) {
            const out = classify({
              submission,
              inventory: [
                { ...row('runner-a', first), ...ordering(0) },
                { ...row(secondId, second), ...ordering(1) },
              ],
            });
            if (['retry-once', 'adopt', 'wait', 'blocked'].includes(out.action)) {
              assert.ok(typeof out.runnerId === 'string' && out.runnerId !== '', out.action);
            }
            if (out.action === 'retry-once') retries += 1;
          }
        }
      }
    }
  }
  assert.ok(retries > 0);
});

test('ordering fields on frozen rows are ignored without mutating input', () => {
  const inventory = Object.freeze([
    Object.freeze({ ...rowGen('runner-a', 'failed', 1), created_at: T1 }),
    Object.freeze({ ...rowGen('runner-b', 'running', 2), createdAt: T2 }),
  ]);
  const value = input({ inventory });
  const before = structuredClone(value);
  assert.deepEqual(classifyDispatchOutcome(value), ambiguous(2));
  assert.deepEqual(value, before);
});

test('a row without a valid cardId makes the inventory incomplete and holds', () => {
  const unavailable = {
    outcome: 'unknown',
    action: 'hold',
    runnerId: null,
    attempts: null,
    retriesLeft: null,
    reason: 'inventory-unavailable',
  };
  const malformed = [
    { id: 'runner-b', status: 'running' },
    { id: 'runner-b', status: 'running', card_id: CARD },
    { id: 'runner-b', status: 'running', cardId: '' },
    { id: 'runner-b', status: 'running', cardId: '   ' },
    { id: 'runner-b', status: 'running', cardId: null },
    { id: 'runner-b', status: 'running', cardId: 7 },
  ];
  for (const bad of malformed) {
    // Alone the failed runner would retry; a row that names no card could be a newer runner.
    assert.deepEqual(
      classify({ inventory: [row('runner-a', 'failed'), bad] }),
      unavailable,
      JSON.stringify(bad),
    );
    assert.deepEqual(classify({ inventory: [bad] }), unavailable, JSON.stringify(bad));
    // The acknowledged runner is still classified, without a count and without a retry.
    const out = classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), bad],
    });
    assert.equal(out.action, 'hold', JSON.stringify(bad));
    assert.equal(out.reason, 'inventory-incomplete');
    assert.equal(out.attempts, null);
  }
});

test('a malformed row that names the acknowledged runner holds', () => {
  const held = {
    outcome: 'unknown',
    action: 'hold',
    runnerId: 'runner-a',
    attempts: null,
    retriesLeft: null,
    reason: 'acknowledged-runner-malformed-row',
  };
  const duplicates = [
    // A duplicate notice that spells the card `card_id`, in a conflicting state.
    { id: 'runner-a', card_id: CARD, status: 'running' },
    { id: 'runner-a', cardId: null, status: 'running' },
    { id: 'runner-a', cardId: null, status: 'failed' },
    { id: 'runner-a', status: 'succeeded' },
    { id: 'runner-a', cardId: '   ', status: 'running' },
    { id: 'runner-a', cardId: 7, status: 'running' },
  ];
  for (const bad of duplicates) {
    for (const status of ['succeeded', 'running', 'timed-out']) {
      for (const inventory of [
        [row('runner-a', status), bad],
        [bad, row('runner-a', status)],
        [bad],
      ]) {
        const frozen = Object.freeze(inventory.map((entry) => Object.freeze({ ...entry })));
        const label = JSON.stringify(inventory);
        assert.deepEqual(
          classify({ submission: acked('runner-a'), inventory: frozen }),
          held,
          label,
        );
        assert.deepEqual(
          classify({ submission: acked('runner-a'), inventory: frozen, inventoryComplete: false }),
          held,
          label,
        );
      }
    }
  }
  // A well-formed row for another card keeps its own reason.
  const wrongCard = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'succeeded'), row('runner-a', 'running', 'card-2')],
  });
  assert.equal(wrongCard.action, 'hold');
  assert.equal(wrongCard.reason, 'acknowledged-runner-card-mismatch');
  // A row whose fields cannot be read holds and never throws.
  const throwing = {
    id: 'runner-a',
    get cardId() {
      throw new Error('unreadable');
    },
  };
  const unreadable = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'succeeded'), throwing],
  });
  assert.equal(unreadable.outcome, 'unknown');
  assert.equal(unreadable.action, 'hold');
});

test('a malformed row for another runner leaves the acknowledged runner classified, never retried', () => {
  const others = [
    { id: 'runner-b', card_id: CARD, status: 'running' },
    { id: 'runner-b', cardId: null, status: 'failed' },
    { cardId: CARD, status: 'running' },
    null,
    ['runner-a'],
    'runner-a',
  ];
  for (const bad of others) {
    const label = JSON.stringify(bad);
    const done = classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'succeeded'), bad],
    });
    assert.deepEqual(
      done,
      {
        outcome: 'succeeded',
        action: 'done',
        runnerId: 'runner-a',
        attempts: null,
        retriesLeft: null,
        reason: 'runner-succeeded',
      },
      label,
    );
    const failed = classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'timed-out'), bad],
    });
    assert.equal(failed.outcome, 'terminal-failed', label);
    assert.equal(failed.action, 'hold', label);
    assert.equal(failed.reason, 'inventory-incomplete', label);
    assert.equal(failed.retriesLeft, null, label);
    // Unacknowledged: the malformed row already makes the read incomplete, which holds.
    const unacked = classify({ inventory: [row('runner-a', 'timed-out'), bad] });
    assert.equal(unacked.outcome, 'unknown', label);
    assert.equal(unacked.action, 'hold', label);
    assert.equal(unacked.reason, 'inventory-unavailable', label);
  }
});

test('fail-closed guards hold ahead of recovery-used when recoveryAttempts >= 1', () => {
  // Incomplete inventory holds instead of marking a failed/timed-out runner blocked.
  for (const status of ['failed', 'timed-out']) {
    for (const recoveryAttempts of [1, 2]) {
      assert.deepEqual(
        classify({
          submission: acked('runner-a'),
          inventory: [row('runner-a', status)],
          inventoryComplete: false,
          recoveryAttempts,
        }),
        {
          outcome: 'terminal-failed',
          action: 'hold',
          runnerId: 'runner-a',
          attempts: null,
          retriesLeft: null,
          reason: 'inventory-incomplete',
        },
        `${status}/${recoveryAttempts}`,
      );
    }
  }

  // Malformed row for another runner makes the inventory incomplete even with recovery used.
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), { id: 'runner-b', cardId: null, status: 'running' }],
      recoveryAttempts: 1,
    }),
    {
      outcome: 'terminal-failed',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: null,
      retriesLeft: null,
      reason: 'inventory-incomplete',
    },
  );

  // Another active runner for the card holds ahead of recovery-used when acknowledged;
  // disagreeing rows without acknowledgement hold as ambiguous-rows.
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), row('runner-b', 'running')],
      recoveryAttempts: 1,
    }),
    {
      outcome: 'terminal-failed',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 2,
      retriesLeft: null,
      reason: 'other-runner-active',
    },
  );
  assert.deepEqual(
    classify({
      inventory: [rowAt('runner-a', 'running', T1), rowAt('runner-b', 'failed', T2)],
      recoveryAttempts: 1,
    }),
    ambiguous(2),
  );

  // Failed ownership and policy hold ahead of recovery-used on the acknowledged path.
  for (const [overrides, reason] of [
    [{ ownershipOk: false }, 'ownership'],
    [{ ownershipOk: undefined }, 'ownership'],
    [{ policyOk: false }, 'policy'],
    [{ policyOk: 'true' }, 'policy'],
  ]) {
    const out = classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed')],
      recoveryAttempts: 1,
      ...overrides,
    });
    assert.deepEqual(out, {
      outcome: 'terminal-failed',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason,
    });
    const unacked = classify({
      submission: lost,
      inventory: [row('runner-a', 'failed')],
      recoveryAttempts: 1,
      ...overrides,
    });
    assert.deepEqual(unacked, {
      outcome: 'unknown',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'unacknowledged-terminal-failure',
    });
  }

  // Precedence when multiple guards fail together:
  // !complete > otherRunnerActive > ownership > policy > recovery-unknown.
  for (const recoveryAttempts of [1, null]) {
    const active = [row('runner-a', 'failed'), row('runner-b', 'running')];
    assert.equal(
      classify({
        submission: acked('runner-a'),
        inventory: active,
        inventoryComplete: false,
        ownershipOk: false,
        policyOk: false,
        recoveryAttempts,
      }).reason,
      'inventory-incomplete',
    );
    assert.equal(
      classify({
        submission: acked('runner-a'),
        inventory: active,
        ownershipOk: false,
        policyOk: false,
        recoveryAttempts,
      }).reason,
      'other-runner-active',
    );
    assert.equal(
      classify({
        submission: acked('runner-a'),
        inventory: [row('runner-a', 'failed')],
        ownershipOk: false,
        policyOk: false,
        recoveryAttempts,
      }).reason,
      'ownership',
    );
    assert.equal(
      classify({
        submission: acked('runner-a'),
        inventory: [row('runner-a', 'failed')],
        ownershipOk: true,
        policyOk: false,
        recoveryAttempts,
      }).reason,
      'policy',
    );
  }
});

test('unacknowledged path holds when a matched runner id also appears under another card', () => {
  for (const status of [
    'succeeded',
    'running',
    'failed',
    'timed-out',
    'needs-input',
    'cancelled',
  ]) {
    assert.deepEqual(
      classify({
        inventory: [row('runner-a', status), row('runner-a', 'running', 'card-2')],
        recoveryAttempts: 1,
      }),
      {
        outcome: 'unknown',
        action: 'hold',
        runnerId: 'runner-a',
        attempts: 1,
        retriesLeft: null,
        reason: 'runner-card-mismatch',
      },
      status,
    );
  }

  // Multiple rows on the card in an agreed state, one runner id also under another card.
  assert.deepEqual(
    classify({
      inventory: [
        row('runner-a', 'succeeded'),
        row('runner-b', 'succeeded'),
        row('runner-b', 'failed', 'card-2'),
      ],
    }),
    {
      outcome: 'unknown',
      action: 'hold',
      runnerId: null,
      attempts: 2,
      retriesLeft: null,
      reason: 'runner-card-mismatch',
    },
  );

  // Multiple rows with ordering metadata where one runner id also appears under card-2.
  for (const inventory of [
    [
      rowAt('runner-a', 'failed', T1),
      rowAt('runner-b', 'succeeded', T2),
      rowAt('runner-b', 'running', T2),
    ],
    [
      rowGen('runner-a', 'failed', 1),
      rowGen('runner-b', 'succeeded', 2),
      rowGen('runner-b', 'running', 2),
    ],
  ]) {
    inventory[2].cardId = 'card-2';
    assert.deepEqual(classify({ inventory }), {
      outcome: 'unknown',
      action: 'hold',
      runnerId: null,
      attempts: 2,
      retriesLeft: null,
      reason: 'runner-card-mismatch',
    });
  }

  // Matched runner in conflicting states on card-1 that also appears under card-2.
  assert.deepEqual(
    classify({
      inventory: [
        row('runner-a', 'running'),
        row('runner-a', 'failed'),
        row('runner-a', 'succeeded', 'card-2'),
      ],
    }),
    {
      outcome: 'unknown',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'runner-card-mismatch',
    },
  );

  // Unrelated cross-card collision does not affect card-1.
  assert.deepEqual(
    classify({
      inventory: [
        row('runner-a', 'succeeded'),
        row('runner-z', 'running', 'card-2'),
        row('runner-z', 'failed', 'card-3'),
      ],
    }),
    {
      outcome: 'succeeded',
      action: 'done',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'runner-succeeded',
    },
  );
});

const RETRY = {
  outcome: 'terminal-failed',
  action: 'retry-once',
  runnerId: 'runner-a',
  attempts: 2,
  retriesLeft: 1,
  reason: 'confirmed-terminal-failure',
};

test('cross-scope rows on different branches or slugs hold as ambiguous-rows', () => {
  // Exact cross-branch repro: rows on different branches always hold as ambiguous-rows.
  const first = {
    ...rowGen('runner-a', 'failed', 3),
    branch: 'agent/x/one',
    createdAt: '2026-01-01T00:00:00Z',
  };
  const second = {
    ...rowGen('runner-b', 'succeeded', 1),
    branch: 'agent/x/two',
    createdAt: '2026-01-02T00:00:00Z',
  };
  for (const status of ['succeeded', 'cancelled', 'needs-input', 'running', 'failed']) {
    const other = { ...second, status };
    for (const inventory of [
      [first, other],
      [other, first],
      [
        { ...first, createdAt: new Date('2026-01-01T00:00:00Z') },
        { ...other, createdAt: new Date('2026-01-02T00:00:00Z') },
      ],
    ]) {
      assert.deepEqual(
        classify({ inventory }),
        ambiguous(2),
        `${status}/${JSON.stringify(inventory)}`,
      );
    }
  }
  // Control: duplicate notices of one active runner in the same scope adopt cleanly;
  // disagreeing rows in the same scope still hold when unacknowledged, and classify the
  // acknowledged runner when acknowledged.
  assert.deepEqual(
    classify({
      inventory: [
        { ...row('runner-a', 'running'), slug: 'example-team', branch: 'agent/x/one' },
        { ...row('runner-a', 'running'), slug: 'example-team', branch: 'agent/x/one' },
      ],
    }),
    {
      outcome: 'active',
      action: 'adopt',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'late-acceptance',
    },
  );
  assert.deepEqual(
    classify({
      inventory: [
        { ...first, slug: 'example-team' },
        { ...second, slug: 'example-team', branch: 'agent/x/one' },
      ],
    }),
    ambiguous(2),
  );
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [
        { ...first, slug: 'example-team' },
        { ...second, slug: 'example-team', branch: 'agent/x/one' },
      ],
    }),
    RETRY,
  );

  // Cross-slug with same or omitted branch across dispatchGeneration and createdAt.
  for (const branchFields of [{}, { branch: 'agent/x/one' }]) {
    const slugA = {
      ...rowGen('runner-a', 'failed', 3),
      slug: 'team-a',
      createdAt: T1,
      ...branchFields,
    };
    const slugB = {
      ...rowGen('runner-b', 'succeeded', 1),
      slug: 'team-b',
      createdAt: T2,
      ...branchFields,
    };
    assert.deepEqual(classify({ inventory: [slugA, slugB] }), ambiguous(2));
    assert.deepEqual(classify({ inventory: [slugB, slugA] }), ambiguous(2));
  }

  // Cross-scope with createdAt-only ordering (no dispatchGeneration).
  for (const [scopeA, scopeB] of [
    [{ branch: 'agent/x/one' }, { branch: 'agent/x/two' }],
    [{ slug: 'team-a' }, { slug: 'team-b' }],
  ]) {
    assert.deepEqual(
      classify({
        inventory: [
          { ...rowAt('runner-a', 'failed', T2), ...scopeA },
          { ...rowAt('runner-b', 'succeeded', T1), ...scopeB },
        ],
      }),
      ambiguous(2),
    );
  }

  // Cross-scope with agreed status still holds instead of concluding done/hold/awaiting-input.
  for (const status of ['succeeded', 'cancelled', 'needs-input']) {
    for (const [scopeA, scopeB] of [
      [{ branch: 'agent/x/one' }, { branch: 'agent/x/two' }],
      [{ slug: 'team-a' }, { slug: 'team-b' }],
    ]) {
      assert.deepEqual(
        classify({
          inventory: [
            { ...row('runner-a', status), ...scopeA },
            { ...row('runner-b', status), ...scopeB },
          ],
        }),
        ambiguous(2),
        `${status}/${JSON.stringify(scopeA)}`,
      );
    }
  }

  // Partial or invalid scope fields fail closed.
  for (const field of ['branch', 'slug']) {
    const valid = field === 'branch' ? 'agent/x/one' : 'team-a';
    for (const bad of [undefined, null, '', '   ', 7]) {
      const otherRow =
        bad === undefined
          ? rowGen('runner-b', 'succeeded', 1)
          : { ...rowGen('runner-b', 'succeeded', 1), [field]: bad };
      assert.deepEqual(
        classify({
          inventory: [{ ...rowGen('runner-a', 'failed', 3), [field]: valid }, otherRow],
        }),
        ambiguous(2),
        `${field}/${String(bad)}`,
      );
    }
  }

  // Duplicate rows of one runner id with conflicting branch or slug hold.
  for (const [scopeA, scopeB] of [
    [{ branch: 'agent/x/one' }, { branch: 'agent/x/two' }],
    [{ slug: 'team-a' }, { slug: 'team-b' }],
  ]) {
    assert.deepEqual(
      classify({
        inventory: [
          { ...row('runner-a', 'failed'), ...scopeA },
          { ...row('runner-a', 'failed'), ...scopeB },
        ],
      }),
      {
        outcome: 'unknown',
        action: 'hold',
        runnerId: 'runner-a',
        attempts: 1,
        retriesLeft: null,
        reason: 'ambiguous-rows',
      },
    );
  }

  // Non-interference: an unrelated card in another scope does not affect card-1.
  assert.deepEqual(
    classify({
      inventory: [
        { ...row('runner-a', 'running'), slug: 'team-a', branch: 'agent/x/one' },
        {
          ...row('runner-z', 'running', 'card-2'),
          dispatchGeneration: 9,
          slug: 'team-b',
          branch: 'agent/x/other',
          createdAt: T2,
        },
      ],
    }),
    {
      outcome: 'active',
      action: 'adopt',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: null,
      reason: 'late-acceptance',
    },
  );

  // Precedence: runner-card-mismatch still beats cross-scope ambiguous-rows, and because rows were
  // not ordered across scopes, no single runner is named.
  assert.deepEqual(
    classify({
      inventory: [first, second, row('runner-a', 'running', 'card-2')],
    }),
    {
      outcome: 'unknown',
      action: 'hold',
      runnerId: null,
      attempts: 2,
      retriesLeft: null,
      reason: 'runner-card-mismatch',
    },
  );

  // Acknowledged submission still classifies runner-a normally when runner-b is on another branch.
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [first, second],
    }),
    RETRY,
  );

  // Frozen cross-scope rows are not mutated.
  const frozenCross = Object.freeze([Object.freeze({ ...first }), Object.freeze({ ...second })]);
  const frozenInput = input({ inventory: frozenCross });
  const before = structuredClone(frozenInput);
  assert.deepEqual(classifyDispatchOutcome(frozenInput), ambiguous(2));
  assert.deepEqual(frozenInput, before);
});

test('a row with a missing, non-string, or blank status makes the inventory incomplete and holds', () => {
  const unavailable = {
    outcome: 'unknown',
    action: 'hold',
    runnerId: null,
    attempts: null,
    retriesLeft: null,
    reason: 'inventory-unavailable',
  };
  const malformedAck = {
    outcome: 'unknown',
    action: 'hold',
    runnerId: 'runner-a',
    attempts: null,
    retriesLeft: null,
    reason: 'acknowledged-runner-malformed-row',
  };

  // Exact repro: acknowledged failed runner plus sibling row omitting status must hold, not retry.
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), { id: 'runner-b', cardId: CARD }],
    }),
    {
      outcome: 'terminal-failed',
      action: 'hold',
      runnerId: 'runner-a',
      attempts: null,
      retriesLeft: null,
      reason: 'inventory-incomplete',
    },
  );

  const badStatuses = [undefined, null, 7, {}, ['running'], '', '   '];
  const badRows = (id) => [
    { id, cardId: CARD },
    ...badStatuses.map((status) => ({ id, cardId: CARD, status })),
  ];

  for (const bad of badRows('runner-b')) {
    const label = JSON.stringify(bad);
    // Sibling row with missing/non-string/blank status makes inventory incomplete on both paths.
    for (const status of ['failed', 'timed-out']) {
      for (const recoveryAttempts of [0, 1]) {
        assert.deepEqual(
          classify({
            submission: acked('runner-a'),
            inventory: [row('runner-a', status), bad],
            recoveryAttempts,
          }),
          {
            outcome: 'terminal-failed',
            action: 'hold',
            runnerId: 'runner-a',
            attempts: null,
            retriesLeft: null,
            reason: 'inventory-incomplete',
          },
          `${label}/${status}/${recoveryAttempts}`,
        );
      }
    }
    assert.deepEqual(classify({ inventory: [row('runner-a', 'failed'), bad] }), unavailable, label);
    assert.deepEqual(classify({ inventory: [bad] }), unavailable, label);
    assert.equal(countDistinctAttempts([row('runner-a', 'running'), bad], CARD), null, label);
  }

  for (const badAck of badRows('runner-a')) {
    const label = JSON.stringify(badAck);
    assert.deepEqual(
      classify({ submission: acked('runner-a'), inventory: [badAck] }),
      malformedAck,
      label,
    );
    assert.deepEqual(
      classify({
        submission: acked('runner-a'),
        inventory: [row('runner-a', 'succeeded'), badAck],
      }),
      malformedAck,
      label,
    );
  }

  // A row whose status getter throws gives no count and holds without throwing.
  const throwingStatus = {
    id: 'runner-b',
    cardId: CARD,
    get status() {
      throw new Error('unreadable');
    },
  };
  assert.equal(countDistinctAttempts([throwingStatus], CARD), null);
  const unreadable = classify({
    submission: acked('runner-a'),
    inventory: [row('runner-a', 'failed'), throwingStatus],
  });
  assert.equal(unreadable.outcome, 'unknown');
  assert.equal(unreadable.action, 'hold');

  // Frozen malformed rows are not mutated.
  const frozenRows = Object.freeze([
    Object.freeze(row('runner-a', 'failed')),
    Object.freeze({ id: 'runner-b', cardId: CARD }),
  ]);
  const frozenInput = input({ submission: acked('runner-a'), inventory: frozenRows });
  const before = structuredClone(frozenInput);
  assert.equal(classifyDispatchOutcome(frozenInput).reason, 'inventory-incomplete');
  assert.deepEqual(frozenInput, before);
});

test('a failed runner holds when another runner on the card has an unrecognized status', () => {
  // Acknowledged failed runner with a sibling in an unrecognized status holds for recovery 0 and 1.
  for (const recoveryAttempts of [0, 1]) {
    assert.deepEqual(
      classify({
        submission: acked('runner-a'),
        inventory: [row('runner-a', 'failed'), row('runner-b', 'exploded')],
        recoveryAttempts,
      }),
      {
        outcome: 'terminal-failed',
        action: 'hold',
        runnerId: 'runner-a',
        attempts: 2,
        retriesLeft: null,
        reason: 'other-runner-status-unknown',
      },
      `acked/${recoveryAttempts}`,
    );
  }

  // Unacknowledged disagreeing rows hold as ambiguous-rows even when ordered by timestamp.
  assert.deepEqual(
    classify({
      inventory: [rowAt('runner-a', 'failed', T2), rowAt('runner-b', 'exploded', T1)],
    }),
    ambiguous(2),
  );

  // Precedence: !complete > other-runner-active > other-runner-status-unknown > ownership > policy > recovery-unknown > recovery-used.
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [
        row('runner-a', 'failed'),
        row('runner-b', 'exploded'),
        row('runner-c', 'running'),
      ],
      inventoryComplete: false,
      ownershipOk: false,
      policyOk: false,
      recoveryAttempts: 1,
    }).reason,
    'inventory-incomplete',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [
        row('runner-a', 'failed'),
        row('runner-b', 'exploded'),
        row('runner-c', 'running'),
      ],
      ownershipOk: false,
      policyOk: false,
      recoveryAttempts: 1,
    }).reason,
    'other-runner-active',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), row('runner-b', 'exploded')],
      ownershipOk: false,
      policyOk: false,
      recoveryAttempts: 1,
    }).reason,
    'other-runner-status-unknown',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed')],
      ownershipOk: false,
      policyOk: false,
      recoveryAttempts: 1,
    }).reason,
    'ownership',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed')],
      ownershipOk: true,
      policyOk: false,
      recoveryAttempts: 1,
    }).reason,
    'policy',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed')],
      ownershipOk: true,
      policyOk: true,
      recoveryAttempts: null,
    }).reason,
    'recovery-unknown',
  );
  assert.equal(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed')],
      ownershipOk: true,
      policyOk: true,
      recoveryAttempts: 1,
    }).reason,
    'recovery-used',
  );

  // Non-interference: an unrecognized status on another card does not block retry-once on card-1.
  assert.deepEqual(
    classify({
      submission: acked('runner-a'),
      inventory: [row('runner-a', 'failed'), row('runner-z', 'exploded', 'card-2')],
    }),
    {
      outcome: 'terminal-failed',
      action: 'retry-once',
      runnerId: 'runner-a',
      attempts: 1,
      retriesLeft: 1,
      reason: 'confirmed-terminal-failure',
    },
  );
});
