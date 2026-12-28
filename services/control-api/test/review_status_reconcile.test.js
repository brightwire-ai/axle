import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decideReviewStatusReconciliation } from '../src/review-status-reconcile.js';

const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);

/** The reported case: pending from a failed lookup, recovered non-runner, independent approval. */
function input(overrides = {}) {
  return {
    flagEnabled: true,
    tenantReview: false,
    recorded: { state: 'pending', sha: SHA, lookupFailedAtCreation: true },
    currentHeadSha: SHA,
    recovered: { ok: true, runnerWork: false },
    verdict: { verdict: 'approve', postedAs: 'review', sha: SHA, independent: true },
    humanHold: false,
    ...overrides,
  };
}

const approve = (overrides = {}) => ({
  verdict: 'approve',
  postedAs: 'review',
  sha: SHA,
  independent: true,
  ...overrides,
});

function decide(overrides) {
  return decideReviewStatusReconciliation(input(overrides));
}

function assertNone(result, reason) {
  assert.equal(result.action, 'none');
  assert.equal(result.state, null);
  if (reason) assert.equal(result.reason, reason);
}

function assertKeepPending(result, reason) {
  assert.equal(result.action, 'keep-pending');
  assert.equal(result.state, null);
  if (reason) assert.equal(result.reason, reason);
}

test('lookup failed at creation, recovered non-runner, independent approve on the same sha finalizes success', () => {
  assert.deepEqual(decide(), {
    action: 'finalize',
    state: 'success',
    reason: 'independent-approval',
  });
});

test('recovered runner work with an independent approve on the same sha finalizes success', () => {
  assert.deepEqual(decide({ recovered: { ok: true, runnerWork: true } }), {
    action: 'finalize',
    state: 'success',
    reason: 'independent-approval',
  });
});

test('recovered runner work with no verdict keeps pending', () => {
  assertKeepPending(
    decide({ recovered: { ok: true, runnerWork: true }, verdict: null }),
    'no-verdict',
  );
});

test('recovered non-runner with no verdict keeps pending and manufactures no approval', () => {
  assertKeepPending(decide({ verdict: null }), 'no-verdict');
  assertKeepPending(decide({ verdict: undefined }), 'no-verdict');
});

test('an approve posted as a comment keeps pending', () => {
  for (const runnerWork of [false, true]) {
    assertKeepPending(
      decide({ recovered: { ok: true, runnerWork }, verdict: approve({ postedAs: 'comment' }) }),
      'verdict-not-terminal',
    );
  }
});

test('a verdict from a non-independent reviewer keeps pending', () => {
  assertKeepPending(
    decide({ verdict: approve({ independent: false }) }),
    'verdict-not-independent',
  );
  assertKeepPending(
    decide({ verdict: approve({ verdict: 'request_changes', independent: false }) }),
    'verdict-not-independent',
  );
});

test('a truthy non-boolean never unlocks a finalization', () => {
  for (const independent of [1, 'true', 'yes', {}, [], undefined, null]) {
    assertKeepPending(decide({ verdict: approve({ independent }) }), 'verdict-not-independent');
  }
  assertNone(decide({ flagEnabled: 1 }), 'flag-disabled');
  assertNone(decide({ flagEnabled: 'true' }), 'flag-disabled');
  assertNone(
    decide({ recorded: { state: 'pending', sha: SHA, lookupFailedAtCreation: 1 } }),
    'lookup-did-not-fail',
  );
  assertKeepPending(decide({ recovered: { ok: 1, runnerWork: false } }), 'lookup-failed');
  assertKeepPending(decide({ recovered: { ok: 'true', runnerWork: false } }), 'lookup-failed');
});

test('request_changes posted as a review on the same sha finalizes failure', () => {
  for (const runnerWork of [false, true]) {
    assert.deepEqual(
      decide({
        recovered: { ok: true, runnerWork },
        verdict: approve({ verdict: 'request_changes' }),
      }),
      { action: 'finalize', state: 'failure', reason: 'independent-changes-requested' },
    );
  }
});

test('request_changes posted as a comment keeps pending', () => {
  assertKeepPending(
    decide({ verdict: approve({ verdict: 'request_changes', postedAs: 'comment' }) }),
    'verdict-not-terminal',
  );
});

test('a new head returns none and never carries a result across revisions', () => {
  assertNone(decide({ currentHeadSha: OTHER_SHA }), 'head-changed');
  // The verdict follows the new head: still nothing for the old recorded status.
  assertNone(
    decide({ currentHeadSha: OTHER_SHA, verdict: approve({ sha: OTHER_SHA }) }),
    'head-changed',
  );
});

test('a missing or empty sha counts as a changed head', () => {
  for (const missing of [null, undefined, '', 0, 42, {}]) {
    assertNone(decide({ currentHeadSha: missing }), 'head-changed');
    assertNone(
      decide({ recorded: { state: 'pending', sha: missing, lookupFailedAtCreation: true } }),
      'head-changed',
    );
  }
  assertNone(
    decide({
      currentHeadSha: '',
      recorded: { state: 'pending', sha: '', lookupFailedAtCreation: true },
      verdict: approve({ sha: '' }),
    }),
    'head-changed',
  );
});

test('a verdict for another sha keeps pending', () => {
  assertKeepPending(decide({ verdict: approve({ sha: OTHER_SHA }) }), 'verdict-sha-mismatch');
  for (const missing of [null, undefined, '']) {
    assertKeepPending(decide({ verdict: approve({ sha: missing }) }), 'verdict-sha-mismatch');
  }
});

test('a comment verdict keeps pending', () => {
  assertKeepPending(decide({ verdict: approve({ verdict: 'comment' }) }), 'verdict-not-terminal');
  assertKeepPending(
    decide({ verdict: approve({ verdict: 'comment', postedAs: 'comment' }) }),
    'verdict-not-terminal',
  );
});

test('an unknown verdict or posting kind keeps pending', () => {
  assertKeepPending(decide({ verdict: approve({ verdict: 'APPROVE' }) }), 'verdict-not-terminal');
  assertKeepPending(decide({ verdict: approve({ verdict: undefined }) }), 'verdict-not-terminal');
  assertKeepPending(decide({ verdict: approve({ postedAs: undefined }) }), 'verdict-not-terminal');
});

test('a repeated lookup failure keeps pending', () => {
  assertKeepPending(decide({ recovered: { ok: false, runnerWork: null } }), 'lookup-failed');
  // A classification beside a failed lookup is not trusted.
  assertKeepPending(decide({ recovered: { ok: false, runnerWork: false } }), 'lookup-failed');
});

test('a recovered classification that is not a boolean keeps pending', () => {
  for (const runnerWork of [null, undefined, 0, 1, 'false', 'true', {}]) {
    assertKeepPending(decide({ recovered: { ok: true, runnerWork } }), 'classification-unknown');
  }
});

test('a human hold keeps pending', () => {
  assertKeepPending(decide({ humanHold: true }), 'human-hold');
  assertKeepPending(
    decide({ humanHold: true, verdict: approve({ verdict: 'request_changes' }) }),
    'human-hold',
  );
});

test('a hold that is not an explicit false keeps pending', () => {
  for (const humanHold of [undefined, null, 1, 'false', 0]) {
    assertKeepPending(decide({ humanHold }), 'human-hold');
  }
});

test('a recorded terminal status returns none and is never overwritten', () => {
  for (const state of ['success', 'failure']) {
    assertNone(
      decide({
        recorded: { state, sha: SHA, lookupFailedAtCreation: true },
        verdict: approve({ verdict: 'request_changes' }),
      }),
      'not-pending',
    );
    assertNone(
      decide({ recorded: { state, sha: SHA, lookupFailedAtCreation: true } }),
      'not-pending',
    );
  }
  assertNone(
    decide({ recorded: { state: null, sha: SHA, lookupFailedAtCreation: true } }),
    'not-pending',
  );
});

test('flag off returns none', () => {
  assertNone(decide({ flagEnabled: false }), 'flag-disabled');
  assertNone(decide({ flagEnabled: undefined }), 'flag-disabled');
});

test('a tenant review returns none', () => {
  assertNone(decide({ tenantReview: true }), 'tenant-review');
});

test('a pending status not caused by a lookup failure returns none', () => {
  assertNone(
    decide({ recorded: { state: 'pending', sha: SHA, lookupFailedAtCreation: false } }),
    'lookup-did-not-fail',
  );
  assertNone(decide({ recorded: { state: 'pending', sha: SHA } }), 'lookup-did-not-fail');
});

test('the earlier rule wins when several apply', () => {
  assertNone(decide({ flagEnabled: false, humanHold: true }), 'flag-disabled');
  assertNone(decide({ tenantReview: true, currentHeadSha: OTHER_SHA }), 'tenant-review');
  assertNone(decide({ currentHeadSha: OTHER_SHA, humanHold: true }), 'head-changed');
  assertKeepPending(
    decide({ humanHold: true, recovered: { ok: false, runnerWork: null } }),
    'human-hold',
  );
  assertKeepPending(
    decide({ recovered: { ok: false, runnerWork: null }, verdict: null }),
    'lookup-failed',
  );
});

test('calling twice returns the same result', () => {
  const cases = [
    input(),
    input({ recovered: { ok: true, runnerWork: true } }),
    input({ verdict: approve({ verdict: 'request_changes' }) }),
    input({ verdict: null }),
    input({ currentHeadSha: OTHER_SHA }),
    input({ humanHold: true }),
    input({ flagEnabled: false }),
  ];
  for (const value of cases) {
    const first = decideReviewStatusReconciliation(value);
    const second = decideReviewStatusReconciliation(value);
    assert.deepEqual(second, first);
    assert.notEqual(second, first, 'each call returns its own object');
  }
});

test('inputs are not mutated', () => {
  const cases = [
    input(),
    input({ verdict: approve({ verdict: 'request_changes' }) }),
    input({ verdict: null }),
    input({ recovered: { ok: false, runnerWork: null } }),
    input({ currentHeadSha: OTHER_SHA }),
    input({ recorded: { state: 'success', sha: SHA, lookupFailedAtCreation: true } }),
  ];
  for (const value of cases) {
    const before = structuredClone(value);
    decideReviewStatusReconciliation(value);
    assert.deepEqual(value, before);
  }
});

test('a frozen input is accepted', () => {
  const frozen = Object.freeze({
    ...input(),
    recorded: Object.freeze({ state: 'pending', sha: SHA, lookupFailedAtCreation: true }),
    recovered: Object.freeze({ ok: true, runnerWork: false }),
    verdict: Object.freeze(approve()),
  });
  assert.equal(decideReviewStatusReconciliation(frozen).state, 'success');
});

test('malformed input does not throw and never finalizes', () => {
  const malformed = [
    undefined,
    null,
    0,
    1,
    '',
    'pending',
    true,
    [],
    [input()],
    () => {},
    {},
    { flagEnabled: true },
    { flagEnabled: true, tenantReview: false },
    input({ tenantReview: undefined }),
    input({ recorded: undefined }),
    input({ recorded: null }),
    input({ recorded: 'pending' }),
    input({ recorded: [] }),
    input({ recorded: {} }),
    input({ recovered: undefined }),
    input({ recovered: null }),
    input({ recovered: true }),
    input({ recovered: [] }),
    input({ recovered: {} }),
    input({ verdict: 'approve' }),
    input({ verdict: true }),
    input({ verdict: [] }),
    input({ verdict: {} }),
    input({ verdict: { verdict: 'approve' } }),
    input({ verdict: { verdict: 'approve', postedAs: 'review', independent: true } }),
  ];
  for (const value of malformed) {
    let result;
    assert.doesNotThrow(() => {
      result = decideReviewStatusReconciliation(value);
    });
    assert.ok(['none', 'keep-pending'].includes(result.action), JSON.stringify(value));
    assert.equal(result.state, null);
    assert.equal(typeof result.reason, 'string');
  }
  assert.doesNotThrow(() => decideReviewStatusReconciliation());
});

test('missing input or recorded returns none; missing recovered keeps pending', () => {
  assertNone(decideReviewStatusReconciliation(undefined), 'malformed-input');
  assertNone(decideReviewStatusReconciliation(null), 'malformed-input');
  assertNone(decide({ recorded: undefined }), 'malformed-input');
  assertNone(decide({ tenantReview: undefined }), 'malformed-input');
  assertKeepPending(decide({ recovered: undefined }), 'lookup-failed');
  assertKeepPending(decide({ recovered: null }), 'lookup-failed');
});

test('success is reached only by an independent approve posted as a review on the current head', () => {
  const flags = [true, false];
  const shas = [SHA, OTHER_SHA, null];
  const verdicts = [null];
  for (const verdict of ['approve', 'request_changes', 'comment']) {
    for (const postedAs of ['review', 'comment']) {
      for (const sha of shas) {
        for (const independent of flags) {
          verdicts.push({ verdict, postedAs, sha, independent });
        }
      }
    }
  }
  let successes = 0;
  for (const flagEnabled of flags) {
    for (const tenantReview of flags) {
      for (const state of ['pending', 'success', 'failure', null]) {
        for (const lookupFailedAtCreation of flags) {
          for (const recordedSha of shas) {
            for (const currentHeadSha of shas) {
              for (const ok of flags) {
                for (const runnerWork of [true, false, null]) {
                  for (const humanHold of flags) {
                    for (const verdict of verdicts) {
                      const result = decideReviewStatusReconciliation({
                        flagEnabled,
                        tenantReview,
                        recorded: { state, sha: recordedSha, lookupFailedAtCreation },
                        currentHeadSha,
                        recovered: { ok, runnerWork },
                        verdict,
                        humanHold,
                      });
                      const eligible =
                        flagEnabled &&
                        !tenantReview &&
                        state === 'pending' &&
                        lookupFailedAtCreation &&
                        currentHeadSha !== null &&
                        recordedSha === currentHeadSha &&
                        !humanHold &&
                        ok &&
                        runnerWork !== null &&
                        verdict !== null &&
                        verdict.sha === currentHeadSha &&
                        verdict.independent &&
                        verdict.postedAs === 'review';
                      const expected =
                        eligible && verdict.verdict === 'approve'
                          ? 'success'
                          : eligible && verdict.verdict === 'request_changes'
                            ? 'failure'
                            : null;
                      assert.equal(result.state, expected);
                      assert.equal(result.action === 'finalize', expected !== null);
                      if (expected === 'success') successes += 1;
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  assert.ok(successes > 0);
});
