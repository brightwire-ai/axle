import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decideDefaultModelSaveResponse,
  SAVE_RESPONSE_BUDGET_MS,
} from '../src/default-model-save-response.js';

const REVIEW = 'axle/independent-review';
const PR = Object.freeze({
  number: 1,
  url: 'https://example.invalid/pull/1',
  branch: 'model-auth/example/family-model-save',
  reused: false,
});

function ok(name) {
  return { name, state: 'success' };
}

function input(overrides = {}) {
  return {
    landed: null,
    checks: {
      failed: 0,
      pending: 0,
      total: 2,
      required: ['ci/test', REVIEW],
      outcomes: [ok('ci/test'), ok(REVIEW)],
    },
    pr: { ...PR },
    currentModel: 'model-a',
    requestedModel: 'model-b',
    elapsedMs: 100,
    ...overrides,
  };
}

function decide(overrides) {
  return decideDefaultModelSaveResponse(input(overrides));
}

test('budget is 15 seconds', () => {
  assert.equal(SAVE_RESPONSE_BUDGET_MS, 15000);
});

test('merged answers 200 and is the only applied state', () => {
  const out = decide({ landed: { merged: true } });
  assert.deepEqual(out, {
    httpStatus: 200,
    state: 'merged',
    applied: true,
    waitInRequest: false,
    continueOutsideRequest: false,
    outstanding: [],
    pr: { ...PR },
    currentModel: 'model-a',
    requestedModel: 'model-b',
    reason: null,
  });
});

test('merged wins over unreadable checks', () => {
  const out = decide({ landed: { merged: true }, checks: null });
  assert.equal(out.httpStatus, 200);
  assert.equal(out.state, 'merged');
});

test('a truthy merged that is not true is not applied', () => {
  for (const merged of ['true', 1, {}, []]) {
    const out = decide({ landed: { merged } });
    assert.equal(out.httpStatus, 202);
    assert.equal(out.applied, false);
    assert.equal(out.state, 'not-merged');
  }
});

test('independent review pending for longer than five minutes answers 202 pending-review', () => {
  const out = decide({
    landed: { merged: false, reason: 'checks are still pending on the head commit' },
    checks: {
      failed: 0,
      pending: 1,
      total: 2,
      required: ['ci/test', REVIEW],
      outcomes: [ok('ci/test'), { name: REVIEW, state: 'pending' }],
    },
    elapsedMs: 6 * 60 * 1000,
  });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.state, 'pending-review');
  assert.equal(out.applied, false);
  assert.equal(out.waitInRequest, false);
  assert.equal(out.continueOutsideRequest, true);
  assert.deepEqual(out.outstanding, [REVIEW]);
  assert.equal(out.currentModel, 'model-a');
  assert.equal(out.reason, 'checks are still pending on the head commit');
});

test('independent review context not yet reported answers pending-review', () => {
  const out = decide({
    checks: {
      failed: 0,
      pending: 0,
      total: 1,
      required: ['ci/test', REVIEW],
      outcomes: [ok('ci/test')],
    },
  });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.state, 'pending-review');
  assert.equal(out.applied, false);
  assert.equal(out.continueOutsideRequest, true);
  assert.deepEqual(out.outstanding, [REVIEW]);
});

test('pending-review lists the review context first, then other open required contexts', () => {
  const out = decide({
    checks: {
      pending: 1,
      total: 1,
      required: ['ci/test', 'ci/lint', REVIEW],
      outcomes: [{ name: 'ci/test', state: 'pending' }],
    },
  });
  assert.equal(out.state, 'pending-review');
  assert.deepEqual(out.outstanding, [REVIEW, 'ci/test', 'ci/lint']);
});

test('the review context is matched by exact name only', () => {
  const out = decide({
    checks: {
      pending: 1,
      total: 2,
      required: ['ci/test', `${REVIEW}-extra`],
      outcomes: [ok('ci/test'), { name: `${REVIEW}-extra`, state: 'pending' }],
    },
  });
  assert.equal(out.state, 'pending-checks');
});

test('a review context that is not required does not make pending-review', () => {
  const out = decide({
    checks: { pending: 1, total: 1, required: [], outcomes: [{ name: REVIEW, state: 'pending' }] },
  });
  assert.equal(out.state, 'pending-checks');
  assert.deepEqual(out.outstanding, [REVIEW]);
});

test('other checks pending answers pending-checks', () => {
  const out = decide({
    checks: {
      failed: 0,
      pending: 2,
      total: 4,
      required: ['ci/test', REVIEW],
      outcomes: [
        { name: 'ci/test', state: 'pending' },
        ok(REVIEW),
        { name: 'ci/extra', state: 'pending' },
        { name: 'ci/extra', state: 'pending' },
      ],
    },
  });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.state, 'pending-checks');
  assert.equal(out.applied, false);
  assert.equal(out.waitInRequest, true);
  assert.equal(out.continueOutsideRequest, true);
  assert.deepEqual(out.outstanding, ['ci/test', 'ci/extra']);
});

test('a pending count without outcomes answers pending-checks', () => {
  const out = decide({ checks: { failed: 0, pending: 1, total: 1 } });
  assert.equal(out.state, 'pending-checks');
  assert.deepEqual(out.outstanding, []);
});

test('a required context pending with a zero pending count is still pending-checks', () => {
  const out = decide({
    checks: {
      pending: 0,
      total: 2,
      required: ['ci/test'],
      outcomes: [{ name: 'ci/test', state: 'pending' }, ok('ci/extra')],
    },
  });
  assert.equal(out.state, 'pending-checks');
  assert.deepEqual(out.outstanding, ['ci/test']);
});

test('no checks reported yet answers checks-not-started', () => {
  for (const checks of [
    { failed: 0, pending: 0, total: 0, required: [], outcomes: [] },
    { failed: 0, pending: 0, total: 0 },
    {},
  ]) {
    const out = decide({ checks });
    assert.equal(out.httpStatus, 202);
    assert.equal(out.state, 'checks-not-started');
    assert.equal(out.applied, false);
    assert.equal(out.waitInRequest, true);
    assert.equal(out.continueOutsideRequest, true);
    assert.deepEqual(out.outstanding, []);
  }
});

test('a required context that has not reported answers checks-not-started', () => {
  const out = decide({
    checks: { total: 1, required: ['ci/test', 'ci/lint'], outcomes: [ok('ci/test')] },
  });
  assert.equal(out.state, 'checks-not-started');
  assert.deepEqual(out.outstanding, ['ci/lint']);
});

test('failed check answers failed-checks and stops processing', () => {
  const byCount = decide({ checks: { failed: 1, pending: 1, total: 2 } });
  assert.equal(byCount.httpStatus, 202);
  assert.equal(byCount.state, 'failed-checks');
  assert.equal(byCount.applied, false);
  assert.equal(byCount.waitInRequest, false);
  assert.equal(byCount.continueOutsideRequest, false);

  const byOutcome = decide({
    checks: {
      failed: 0,
      pending: 1,
      total: 2,
      required: ['ci/test', REVIEW],
      outcomes: [
        { name: 'ci/test', state: 'failure' },
        { name: REVIEW, state: 'pending' },
      ],
    },
  });
  assert.equal(byOutcome.state, 'failed-checks');
  assert.equal(byOutcome.continueOutsideRequest, false);
  assert.deepEqual(byOutcome.outstanding, ['ci/test']);
});

test('a failed independent review answers failed-checks, not pending-review', () => {
  const out = decide({
    checks: {
      total: 2,
      required: ['ci/test', REVIEW],
      outcomes: [ok('ci/test'), { name: REVIEW, state: 'failure' }],
    },
  });
  assert.equal(out.state, 'failed-checks');
  assert.deepEqual(out.outstanding, [REVIEW]);
});

test('checks unavailable or null answers checks-unavailable and is never applied', () => {
  for (const checks of [null, undefined, { unavailable: true }, { unavailable: true, total: 2 }]) {
    const out = decide({ checks });
    assert.equal(out.httpStatus, 202);
    assert.equal(out.state, 'checks-unavailable');
    assert.equal(out.applied, false);
    assert.equal(out.waitInRequest, false);
    assert.equal(out.continueOutsideRequest, true);
    assert.equal(out.currentModel, 'model-a');
  }
});

test('malformed checks are never treated as green', () => {
  const green = input().checks;
  const malformed = [
    'green',
    7,
    true,
    [],
    [green],
    { ...green, unavailable: 'no' },
    { ...green, failed: -1 },
    { ...green, failed: Number.NaN },
    { ...green, failed: '0' },
    { ...green, pending: Number.POSITIVE_INFINITY },
    { ...green, pending: null },
    { ...green, total: -2 },
    { ...green, total: '2' },
    { ...green, required: 'ci/test' },
    { ...green, required: null },
    { ...green, required: ['ci/test', 3] },
    { ...green, required: [''] },
    { ...green, outcomes: 'success' },
    { ...green, outcomes: null },
    { ...green, outcomes: [null] },
    { ...green, outcomes: ['ci/test'] },
    { ...green, outcomes: [{ state: 'success' }] },
    { ...green, outcomes: [{ name: '', state: 'success' }] },
    { ...green, outcomes: [{ name: 'ci/test' }] },
    { ...green, outcomes: [{ name: 'ci/test', state: true }] },
  ];
  for (const checks of malformed) {
    const out = decide({ checks });
    assert.equal(out.httpStatus, 202, JSON.stringify(checks));
    assert.equal(out.state, 'checks-unavailable', JSON.stringify(checks));
    assert.equal(out.applied, false);
    assert.equal(out.continueOutsideRequest, true);
  }
});

test('a required context in an unknown state is not green', () => {
  for (const state of ['skipped', 'neutral', 'bogus', 'SUCCESS', '']) {
    const out = decide({
      checks: { total: 1, required: ['ci/test'], outcomes: [{ name: 'ci/test', state }] },
    });
    assert.equal(out.httpStatus, 202);
    assert.equal(out.state, 'checks-unavailable', state);
    assert.equal(out.applied, false);
    assert.deepEqual(out.outstanding, ['ci/test']);
  }
});

const FAILING = [
  'failure',
  'error',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
];

function assertNotGreen(out, label) {
  assert.equal(out.httpStatus, 202, label);
  assert.equal(out.applied, false, label);
  assert.notEqual(out.state, 'not-merged', label);
  assert.notEqual(out.state, 'merged', label);
}

test('every failing state fails a required context and is listed in outstanding', () => {
  for (const state of FAILING) {
    const out = decide({
      checks: { failed: 1, total: 1, required: [REVIEW], outcomes: [{ name: REVIEW, state }] },
    });
    assert.equal(out.state, 'failed-checks', state);
    assert.equal(out.continueOutsideRequest, false);
    assert.deepEqual(out.outstanding, [REVIEW], state);
  }
});

test('a failing outcome with omitted counts answers failed-checks', () => {
  for (const state of FAILING) {
    const out = decide({ checks: { outcomes: [{ name: 'ci/test', state }] } });
    assert.equal(out.state, 'failed-checks', state);
    assert.equal(out.waitInRequest, false);
    assert.equal(out.continueOutsideRequest, false);
    assert.deepEqual(out.outstanding, ['ci/test']);
  }
});

test('a pending outcome with omitted counts answers pending-checks', () => {
  const out = decide({ checks: { outcomes: [{ name: 'ci/test', state: 'pending' }] } });
  assert.equal(out.state, 'pending-checks');
  assert.equal(out.waitInRequest, true);
  assert.equal(out.continueOutsideRequest, true);
  assert.deepEqual(out.outstanding, ['ci/test']);
});

test('an unknown outcome state with omitted counts answers checks-unavailable', () => {
  for (const state of ['bogus', '', 'SUCCESS', 'skipped', 'neutral']) {
    const out = decide({ checks: { outcomes: [{ name: 'ci/test', state }] } });
    assert.equal(out.state, 'checks-unavailable', state);
    assert.equal(out.waitInRequest, false);
    assert.equal(out.continueOutsideRequest, true);
    assert.deepEqual(out.outstanding, ['ci/test']);
  }
});

test('zero counts do not hide a non-required outcome that is not green', () => {
  const withLint = (state) =>
    decide({
      checks: {
        failed: 0,
        pending: 0,
        total: 2,
        required: ['ci/test'],
        outcomes: [ok('ci/test'), { name: 'ci/lint', state }],
      },
    });
  for (const state of FAILING) {
    const out = withLint(state);
    assert.equal(out.state, 'failed-checks', state);
    assert.deepEqual(out.outstanding, ['ci/lint']);
  }
  const pending = withLint('pending');
  assert.equal(pending.state, 'pending-checks');
  assert.equal(pending.continueOutsideRequest, true);
  assert.deepEqual(pending.outstanding, ['ci/lint']);
  for (const state of ['bogus', '', 'Success']) {
    const out = withLint(state);
    assert.equal(out.state, 'checks-unavailable', state);
    assert.equal(out.continueOutsideRequest, true);
    assert.deepEqual(out.outstanding, ['ci/lint']);
  }
});

test('with nothing required, only success is green', () => {
  const only = (state) =>
    decide({
      checks: {
        failed: 0,
        pending: 0,
        total: 2,
        required: [],
        outcomes: [ok('ci/test'), { name: 'ci/lint', state }],
      },
    });
  assert.equal(only('success').state, 'not-merged');
  assert.equal(only('failure').state, 'failed-checks');
  assert.equal(only('timed_out').state, 'failed-checks');
  assert.equal(only('pending').state, 'pending-checks');
  for (const state of ['skipped', 'neutral', 'bogus', '']) {
    const out = only(state);
    assert.equal(out.state, 'checks-unavailable', state);
    assert.deepEqual(out.outstanding, ['ci/lint']);
  }
});

test('skipped or neutral is tolerated only on a context outside a non-empty required list', () => {
  for (const state of ['skipped', 'neutral']) {
    const notRequired = decide({
      checks: {
        total: 3,
        required: ['ci/test', REVIEW],
        outcomes: [ok('ci/test'), ok(REVIEW), { name: 'ci/optional', state }],
      },
    });
    assert.equal(notRequired.state, 'not-merged', state);
    assert.equal(notRequired.applied, false);

    // A second report under a required name is held to the required rule.
    const sameName = decide({
      checks: {
        total: 3,
        required: ['ci/test', REVIEW],
        outcomes: [ok('ci/test'), ok(REVIEW), { name: 'ci/test', state }],
      },
    });
    assert.equal(sameName.state, 'checks-unavailable', state);
    assert.deepEqual(sameName.outstanding, ['ci/test']);
  }
});

test('an unknown state on another required context does not mask a pending or missing review', () => {
  for (const state of ['skipped', 'neutral', 'bogus']) {
    const pending = decide({
      checks: {
        pending: 1,
        total: 2,
        required: ['ci/test', REVIEW],
        outcomes: [
          { name: 'ci/test', state },
          { name: REVIEW, state: 'pending' },
        ],
      },
    });
    assert.equal(pending.state, 'pending-review', state);
    assert.equal(pending.continueOutsideRequest, true);
    assert.deepEqual(pending.outstanding, [REVIEW]);

    const missing = decide({
      checks: { total: 1, required: ['ci/test', REVIEW], outcomes: [{ name: 'ci/test', state }] },
    });
    assert.equal(missing.state, 'pending-review', state);
    assert.deepEqual(missing.outstanding, [REVIEW]);

    // Once the review is green, the unknown state still fails closed.
    const concluded = decide({
      checks: {
        total: 2,
        required: ['ci/test', REVIEW],
        outcomes: [{ name: 'ci/test', state }, ok(REVIEW)],
      },
    });
    assert.equal(concluded.state, 'checks-unavailable', state);
    assert.deepEqual(concluded.outstanding, ['ci/test']);
  }
});

test('a failure still wins over a pending review', () => {
  const out = decide({
    checks: {
      failed: 0,
      pending: 1,
      total: 2,
      required: [REVIEW],
      outcomes: [
        { name: REVIEW, state: 'pending' },
        { name: 'ci/lint', state: 'timed_out' },
      ],
    },
  });
  assert.equal(out.state, 'failed-checks');
  assert.deepEqual(out.outstanding, ['ci/lint']);
});

test('an independent review in an unknown state is never green', () => {
  for (const state of ['skipped', 'neutral', 'bogus', '']) {
    const out = decide({
      checks: {
        total: 2,
        required: ['ci/test', REVIEW],
        outcomes: [ok('ci/test'), { name: REVIEW, state }],
      },
    });
    assert.equal(out.state, 'checks-unavailable', state);
    assert.equal(out.continueOutsideRequest, true);
    assert.deepEqual(out.outstanding, [REVIEW]);
  }
});

test('fractional counts are unreadable', () => {
  const green = input().checks;
  for (const checks of [
    { total: 0.5 },
    { ...green, total: 2.5 },
    { ...green, failed: 0.5 },
    { ...green, pending: 0.1 },
    { failed: 0, pending: 0, total: 1.5 },
  ]) {
    const out = decide({ checks });
    assert.equal(out.state, 'checks-unavailable', JSON.stringify(checks));
    assert.equal(out.applied, false);
    assert.equal(out.continueOutsideRequest, true);
  }
});

test('counts that contradict each other or the outcomes are unreadable', () => {
  const green = input().checks;
  for (const checks of [
    { failed: 0, pending: 0, total: 2, outcomes: [] },
    { ...green, total: 1 },
    { ...green, total: 3 },
    { ...green, total: 0 },
    { failed: 2, pending: 1, total: 2 },
    { failed: 0, pending: 3, total: 2 },
    { ...green, failed: 2, pending: 1 },
    { failed: 2, outcomes: [ok('ci/test')] },
    { pending: 1, outcomes: [] },
  ]) {
    const out = decide({ checks });
    assert.equal(out.state, 'checks-unavailable', JSON.stringify(checks));
    assert.equal(out.applied, false);
    assert.equal(out.waitInRequest, false);
    assert.equal(out.continueOutsideRequest, true);
  }
  // A count with nothing to compare against stays readable.
  assert.equal(decide({ checks: { failed: 1 } }).state, 'failed-checks');
  assert.equal(decide({ checks: { pending: 1 } }).state, 'pending-checks');
});

test('a count that disagrees with green outcomes is never green', () => {
  const green = input().checks;
  assert.equal(decide({ checks: { ...green, failed: 1 } }).state, 'failed-checks');
  assert.equal(decide({ checks: { ...green, pending: 1 } }).state, 'pending-checks');
});

test('only a plain object is read as checks, landed, pr or input', () => {
  class Checks {
    constructor() {
      Object.assign(this, input().checks);
    }
  }
  for (const checks of [new Date(), new Map(), new Set(), /green/, new Checks()]) {
    const out = decide({ checks });
    assert.equal(out.state, 'checks-unavailable', String(checks));
    assert.equal(out.applied, false);
  }
  const bare = Object.assign(Object.create(null), input().checks);
  assert.equal(decide({ checks: bare }).state, 'not-merged');
  assertNotGreen(
    decide({ checks: { ...input().checks, outcomes: [new Map(), new Map()] } }),
    'map outcome',
  );

  const merged = new Map([['merged', true]]);
  merged.merged = true;
  const out = decide({ landed: merged, pr: Object.assign(new Date(), PR) });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.applied, false);
  assert.equal(out.state, 'not-merged');
  assert.deepEqual(out.pr, { number: null, url: null, branch: null, reused: false });
  assert.equal(decideDefaultModelSaveResponse(new Map()).state, 'checks-unavailable');
});

test('pr.number is echoed only when it is a positive integer', () => {
  for (const number of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', null]) {
    assert.equal(decide({ pr: { ...PR, number } }).pr.number, null, String(number));
  }
  assert.equal(decide({ pr: { ...PR, number: 42 } }).pr.number, 42);
});

test('input that throws while it is read is answered as checks-unavailable', () => {
  const throwing = {
    get checks() {
      throw new Error('unreadable');
    },
  };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  for (const bad of [throwing, revoked.proxy, input({ checks: revoked.proxy })]) {
    const out = decideDefaultModelSaveResponse(bad);
    assert.equal(out.httpStatus, 202);
    assert.equal(out.state, 'checks-unavailable');
    assert.equal(out.applied, false);
    assert.equal(out.continueOutsideRequest, true);
  }
});

test('no partial, contradictory or unknown observation is answered as green', () => {
  const names = ['ci/test', 'ci/lint', REVIEW];
  const notGreen = [...FAILING, 'pending', 'bogus', ''];
  for (const required of [undefined, [], ['ci/test'], [REVIEW], names]) {
    for (const bad of names) {
      for (const state of notGreen) {
        for (const counts of [{}, { failed: 0, pending: 0 }, { failed: 0, pending: 0, total: 3 }]) {
          const checks = {
            ...counts,
            ...(required ? { required } : {}),
            outcomes: names.map((name) => (name === bad ? { name, state } : ok(name))),
          };
          assertNotGreen(decide({ checks }), JSON.stringify(checks));
        }
      }
    }
  }
});

test('a required context reported twice is green only when every report is success', () => {
  const out = decide({
    checks: {
      total: 2,
      required: ['ci/test'],
      outcomes: [ok('ci/test'), { name: 'ci/test', state: 'pending' }],
    },
  });
  assert.equal(out.state, 'pending-checks');
});

test('queued, not merged, answers 202 queued', () => {
  const out = decide({
    landed: { merged: false, queued: true, reason: 'added to the merge queue' },
  });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.state, 'queued');
  assert.equal(out.applied, false);
  assert.equal(out.waitInRequest, false);
  assert.equal(out.continueOutsideRequest, false);
  assert.equal(out.reason, 'added to the merge queue');
});

test('green checks but not merged keeps the refusal reason', () => {
  const out = decide({
    landed: { merged: false, reason: 'merge refused: the head is behind base' },
  });
  assert.equal(out.httpStatus, 202);
  assert.equal(out.state, 'not-merged');
  assert.equal(out.applied, false);
  assert.equal(out.waitInRequest, false);
  assert.equal(out.continueOutsideRequest, false);
  assert.equal(out.reason, 'merge refused: the head is behind base');
});

test('green checks with no merge result answers not-merged with a null reason', () => {
  for (const landed of [null, undefined, 'merged', true, [{ merged: true }], { reason: 5 }]) {
    const out = decide({ landed });
    assert.equal(out.httpStatus, 202);
    assert.equal(out.state, 'not-merged');
    assert.equal(out.applied, false);
    assert.equal(out.reason, null);
  }
});

test('a repeated Save that reused the pull request returns the same number', () => {
  const first = decide({});
  const again = decide({ pr: { ...PR, reused: true } });
  assert.equal(first.pr.reused, false);
  assert.equal(again.pr.reused, true);
  assert.equal(again.pr.number, first.pr.number);
  assert.deepEqual(again.pr, { ...PR, reused: true });
  assert.deepEqual(Object.keys(again.pr), ['number', 'url', 'branch', 'reused']);
});

test('currentModel and requestedModel are echoed and never swapped', () => {
  const states = [
    { landed: { merged: true } },
    { landed: { queued: true } },
    { checks: null },
    { checks: { failed: 1 } },
    { checks: { pending: 1, total: 1 } },
    { checks: {} },
    {},
  ];
  for (const overrides of states) {
    const out = decide(overrides);
    assert.equal(out.currentModel, 'model-a');
    assert.equal(out.requestedModel, 'model-b');
  }
  assert.equal(decide({ currentModel: null }).currentModel, null);
});

test('waitInRequest is true only inside the budget for checks that have not concluded', () => {
  const pending = { pending: 1, total: 1 };
  assert.equal(decide({ checks: pending, elapsedMs: 0 }).waitInRequest, true);
  assert.equal(
    decide({ checks: pending, elapsedMs: SAVE_RESPONSE_BUDGET_MS - 1 }).waitInRequest,
    true,
  );
  for (const elapsedMs of [
    SAVE_RESPONSE_BUDGET_MS,
    SAVE_RESPONSE_BUDGET_MS + 1,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    '100',
    null,
    undefined,
  ]) {
    const out = decide({ checks: pending, elapsedMs });
    assert.equal(out.waitInRequest, false, String(elapsedMs));
    assert.equal(out.state, 'pending-checks');
    assert.equal(out.continueOutsideRequest, true);
  }
  for (const overrides of [
    { landed: { merged: true } },
    { landed: { queued: true } },
    { checks: null },
    { checks: { failed: 1 } },
    {},
  ]) {
    assert.equal(decide({ ...overrides, elapsedMs: 0 }).waitInRequest, false);
  }
});

test('malformed input does not throw and is never applied', () => {
  for (const bad of [undefined, null, 'save', 42, true, [], [input()], () => {}]) {
    const out = decideDefaultModelSaveResponse(bad);
    assert.deepEqual(out, {
      httpStatus: 202,
      state: 'checks-unavailable',
      applied: false,
      waitInRequest: false,
      continueOutsideRequest: true,
      outstanding: [],
      pr: { number: null, url: null, branch: null, reused: false },
      currentModel: null,
      requestedModel: null,
      reason: null,
    });
  }
  const out = decide({
    pr: { number: '1', url: 5, branch: {}, reused: 'yes' },
    currentModel: 3,
    requestedModel: undefined,
  });
  assert.deepEqual(out.pr, { number: null, url: null, branch: null, reused: false });
  assert.equal(out.currentModel, null);
  assert.equal(out.requestedModel, null);
});

const STATES = new Set([
  'merged',
  'queued',
  'pending-review',
  'pending-checks',
  'checks-not-started',
  'failed-checks',
  'checks-unavailable',
  'not-merged',
]);

function matrix() {
  const landeds = [
    null,
    { merged: true },
    { merged: false },
    { merged: false, queued: true },
    { merged: false, reason: 'merge refused' },
    { merged: 'true' },
  ];
  const checksList = [
    null,
    { unavailable: true },
    {},
    { failed: 1, total: 1 },
    { pending: 1, total: 1 },
    { total: 0, required: [REVIEW], outcomes: [] },
    { total: 1, required: [REVIEW], outcomes: [{ name: REVIEW, state: 'pending' }] },
    { total: 1, required: [REVIEW], outcomes: [{ name: REVIEW, state: 'failure' }] },
    { total: 1, required: [REVIEW], outcomes: [{ name: REVIEW, state: 'skipped' }] },
    { total: 1, required: [REVIEW], outcomes: [ok(REVIEW)] },
    { total: Number.NaN },
    'green',
  ];
  const cases = [];
  for (const landed of landeds) {
    for (const checks of checksList) {
      for (const elapsedMs of [0, 400000, Number.NaN]) {
        cases.push(input({ landed, checks, elapsedMs }));
      }
    }
  }
  return cases;
}

test('httpStatus is 200 or 202, and applied only when merged is true', () => {
  for (const one of matrix()) {
    const out = decideDefaultModelSaveResponse(one);
    const merged = one.landed?.merged === true;
    assert.ok(out.httpStatus === 200 || out.httpStatus === 202);
    assert.ok(STATES.has(out.state), out.state);
    assert.equal(out.httpStatus === 200, merged);
    assert.equal(out.applied, merged);
    assert.equal(out.state === 'merged', merged);
    assert.equal(out.currentModel, 'model-a');
    assert.equal(out.pr.number, 1);
    assert.ok(Array.isArray(out.outstanding));
    assert.ok(out.reason === null || typeof out.reason === 'string');
    if (out.waitInRequest) assert.equal(out.continueOutsideRequest, true);
  }
});

test('calling twice gives the same result and inputs are not mutated', () => {
  for (const one of matrix()) {
    const before = structuredClone(one);
    const first = decideDefaultModelSaveResponse(one);
    const second = decideDefaultModelSaveResponse(one);
    assert.deepEqual(second, first);
    assert.deepEqual(one, before);
  }
});

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

test('frozen input is accepted and the result shares no object with it', () => {
  const frozen = deepFreeze(
    input({
      checks: {
        pending: 1,
        total: 1,
        required: ['ci/test', REVIEW],
        outcomes: [{ name: 'ci/test', state: 'pending' }],
      },
    }),
  );
  const out = decideDefaultModelSaveResponse(frozen);
  assert.equal(out.state, 'pending-review');
  assert.notEqual(out.pr, frozen.pr);
  assert.notEqual(out.outstanding, frozen.checks.required);
  out.pr.number = 99;
  out.outstanding.push('ci/other');
  assert.equal(frozen.pr.number, 1);
  assert.deepEqual(frozen.checks.required, ['ci/test', REVIEW]);
  assert.deepEqual(decideDefaultModelSaveResponse(frozen).outstanding, [REVIEW, 'ci/test']);
});

test('a count-only observation with an unobserved failed or pending count is never green', () => {
  for (const checks of [
    { total: 2 },
    { total: 2, failed: 0 },
    { total: 2, pending: 0 },
    { total: 2, required: [] },
    { total: 2, failed: 0, required: [] },
    { total: 2, pending: 0, required: [] },
    { total: 2, unavailable: false },
    { total: 1 },
    { total: Number.MAX_SAFE_INTEGER },
  ]) {
    const out = decide({ checks, landed: { merged: false, reason: 'not mergeable' } });
    const label = JSON.stringify(checks);
    assert.equal(out.httpStatus, 202, label);
    assert.equal(out.state, 'checks-unavailable', label);
    assert.equal(out.applied, false, label);
    assert.equal(out.waitInRequest, false, label);
    assert.equal(out.continueOutsideRequest, true, label);
    assert.deepEqual(out.outstanding, [], label);
    assert.equal(out.reason, 'not mergeable', label);
  }
});

test('observations that were readable before the partial-count guard keep their answer', () => {
  const state = (checks) => decide({ checks }).state;
  assert.equal(state({ failed: 1 }), 'failed-checks');
  assert.equal(state({ failed: 1, total: 2 }), 'failed-checks');
  assert.equal(state({ pending: 1 }), 'pending-checks');
  assert.equal(state({ pending: 1, total: 2 }), 'pending-checks');
  assert.equal(state({ total: 0 }), 'checks-not-started');
  assert.equal(state({}), 'checks-not-started');
  assert.equal(state({ failed: 0, pending: 0 }), 'checks-not-started');
  // A partial count-only observation with a required context still waits for it.
  assert.equal(state({ total: 2, required: ['ci/test'] }), 'checks-not-started');
  assert.equal(state({ total: 2, required: [REVIEW] }), 'pending-review');

  // Complete aggregates without outcomes say that nothing failed or is pending.
  const complete = decide({ checks: { failed: 0, pending: 0, total: 2 } });
  assert.equal(complete.state, 'not-merged');
  assert.equal(complete.continueOutsideRequest, false);
  assert.equal(state({ failed: 0, pending: 0, total: 2, required: [] }), 'not-merged');

  // Outcomes are the observation; counts may be omitted beside them.
  const outcomes = [ok('ci/test'), ok(REVIEW)];
  for (const checks of [
    { outcomes },
    { outcomes, total: 2 },
    { outcomes, failed: 0 },
    { outcomes, pending: 0 },
    { outcomes, required: ['ci/test', REVIEW] },
    { outcomes, total: 2, required: ['ci/test', REVIEW] },
  ]) {
    const out = decide({ checks });
    assert.equal(out.state, 'not-merged', JSON.stringify(checks));
    assert.equal(out.continueOutsideRequest, false);
  }
});

test('a required context reported both pending and in an unknown state is pending first', () => {
  for (const state of ['skipped', 'neutral', 'bogus', '']) {
    const label = JSON.stringify(state);
    // The review itself: pending wins over the unknown report, so rule 5 applies.
    for (const reports of [
      [
        { name: REVIEW, state },
        { name: REVIEW, state: 'pending' },
      ],
      [
        { name: REVIEW, state: 'pending' },
        { name: REVIEW, state },
      ],
    ]) {
      const review = decide({
        checks: { required: ['ci/test', REVIEW], outcomes: [ok('ci/test'), ...reports] },
      });
      assert.equal(review.state, 'pending-review', label);
      assert.equal(review.waitInRequest, true, label);
      assert.equal(review.continueOutsideRequest, true, label);
      assert.deepEqual(review.outstanding, [REVIEW], label);
    }

    // Another required context in the mixed state while the review is pending.
    const both = decide({
      checks: {
        required: ['ci/test', REVIEW],
        outcomes: [
          { name: 'ci/test', state },
          { name: 'ci/test', state: 'pending' },
          { name: REVIEW, state: 'pending' },
        ],
      },
    });
    assert.equal(both.state, 'pending-review', label);
    assert.deepEqual(both.outstanding, [REVIEW, 'ci/test'], label);

    // Without the review in play the mixed context is pending-checks.
    const other = decide({
      checks: {
        required: ['ci/test'],
        outcomes: [
          { name: 'ci/test', state },
          { name: 'ci/test', state: 'pending' },
        ],
      },
    });
    assert.equal(other.state, 'pending-checks', label);
    assert.deepEqual(other.outstanding, ['ci/test'], label);

    // A failure still wins over both.
    const failed = decide({
      checks: {
        required: [REVIEW],
        outcomes: [
          { name: REVIEW, state },
          { name: REVIEW, state: 'pending' },
          { name: REVIEW, state: 'failure' },
        ],
      },
    });
    assert.equal(failed.state, 'failed-checks', label);
    assert.deepEqual(failed.outstanding, [REVIEW], label);

    // Once the pending report is gone, the unknown report fails closed.
    const concluded = decide({
      checks: { required: [REVIEW], outcomes: [{ name: REVIEW, state }, ok(REVIEW)] },
    });
    assert.equal(concluded.state, 'checks-unavailable', label);
    assert.deepEqual(concluded.outstanding, [REVIEW], label);
  }
});

test('a sparse required or outcomes list is unreadable', () => {
  const green = input().checks;
  // Holes are made by assignment; an array literal with a hole fails the lint.
  const leadingHole = new Array(2);
  leadingHole[1] = 'ci/test';
  const middleHole = ['ci/test'];
  middleHole[2] = REVIEW;
  const trailingHole = ['ci/test'];
  trailingHole.length = 2;
  for (const required of [leadingHole, middleHole, trailingHole, new Array(1), new Array(3)]) {
    const out = decide({ checks: { ...green, required } });
    assert.equal(out.state, 'checks-unavailable');
    assert.equal(out.applied, false);
    assert.equal(out.continueOutsideRequest, true);
    assert.deepEqual(out.outstanding, []);
  }
  const outcomes = [ok('ci/test'), ok(REVIEW)];
  outcomes.length = 3;
  for (const checks of [
    { ...green, outcomes, total: 3 },
    { outcomes },
    { outcomes: new Array(2) },
  ]) {
    assert.equal(decide({ checks }).state, 'checks-unavailable');
  }
});

test('counts and pr.number beyond the safe integer range are unreadable', () => {
  const green = input().checks;
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  for (const checks of [
    { ...green, failed: unsafe },
    { ...green, pending: unsafe },
    { failed: 0, pending: 0, total: unsafe },
    { failed: unsafe },
    { pending: 1e300 },
    { total: 1e21 },
  ]) {
    const out = decide({ checks });
    assert.equal(out.state, 'checks-unavailable', JSON.stringify(checks));
    assert.equal(out.continueOutsideRequest, true);
  }
  assert.equal(decide({ pr: { ...PR, number: unsafe } }).pr.number, null);
  assert.equal(decide({ pr: { ...PR, number: 1e21 } }).pr.number, null);
  assert.equal(
    decide({ pr: { ...PR, number: Number.MAX_SAFE_INTEGER } }).pr.number,
    Number.MAX_SAFE_INTEGER,
  );
});

test('count-only observations are green only when failed, pending and total are all given', () => {
  for (const total of [undefined, 0, 1, 2]) {
    for (const failed of [undefined, 0, 1]) {
      for (const pending of [undefined, 0, 1]) {
        for (const required of [undefined, [], ['ci/test'], [REVIEW]]) {
          const checks = {};
          if (total !== undefined) checks.total = total;
          if (failed !== undefined) checks.failed = failed;
          if (pending !== undefined) checks.pending = pending;
          if (required !== undefined) checks.required = required;
          const out = decide({ checks });
          const label = JSON.stringify(checks);
          const complete = total > 0 && failed === 0 && pending === 0 && !required?.length;
          if (complete) {
            assert.equal(out.state, 'not-merged', label);
          } else {
            assertNotGreen(out, label);
          }
        }
      }
    }
  }
});
