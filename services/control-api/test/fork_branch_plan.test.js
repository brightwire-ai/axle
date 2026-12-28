// Fork branch planner: a fix fork never lands on a branch bound to another card.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forkCardBranch, planForkBranch } from '../src/fork-branch-plan.js';
import { cardBranch } from '../src/runners.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

function plan(overrides) {
  return planForkBranch(
    deepFreeze({
      cardId: '15',
      title: 'Fix login',
      parentCardId: null,
      forkReason: null,
      requestedBranch: null,
      requestedPr: null,
      prHeadBranch: null,
      bindings: [],
      priorBranchForCard: null,
      ...overrides,
    }),
  );
}

function assertOutcome(actual, expected) {
  assert.deepEqual(
    {
      decision: actual.decision,
      branch: actual.branch,
      omitRequestedBranch: actual.omitRequestedBranch,
      conflictCardId: actual.conflictCardId,
    },
    expected,
  );
  assert.equal(typeof actual.reason, 'string');
  assert.ok(actual.reason.length > 0);
}

const PARENT_BINDING = { branch: 'card/15-fix-login', cardId: '15' };
const FORK = { cardId: '15.1', parentCardId: '15', forkReason: 'fix' };

test('fork requesting the branch its parent binds gets its own branch', () => {
  const out = plan({
    ...FORK,
    requestedBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assertOutcome(out, {
    decision: 'own-branch',
    branch: 'card/15.1-fix-login',
    omitRequestedBranch: true,
    conflictCardId: '15',
  });
  assert.equal(out.branch, forkCardBranch('15.1', 'Fix login'));
});

test('fork with no requested branch uses its own card branch', () => {
  const out = plan({ ...FORK, bindings: [PARENT_BINDING] });
  assert.equal(out.decision, 'own-branch');
  assert.equal(out.branch, 'card/15.1-fix-login');
  assert.equal(out.omitRequestedBranch, false);
  assert.equal(out.conflictCardId, null);
});

test('fork with an unbound requested branch keeps it', () => {
  const out = plan({ ...FORK, requestedBranch: 'feature/login', bindings: [PARENT_BINDING] });
  assert.equal(out.decision, 'explicit-branch');
  assert.equal(out.branch, 'feature/login');
  assert.equal(out.omitRequestedBranch, false);
  assert.equal(out.conflictCardId, null);
});

test('fork requesting a branch bound to itself keeps it', () => {
  const out = plan({
    ...FORK,
    requestedBranch: 'card/15.1-fix-login',
    bindings: [PARENT_BINDING, { branch: 'card/15.1-fix-login', cardId: '15.1' }],
  });
  assert.equal(out.decision, 'explicit-branch');
  assert.equal(out.branch, 'card/15.1-fix-login');
});

test('fork re-dispatched after its own run reuses its prior branch', () => {
  const bindings = [PARENT_BINDING, { branch: 'card/15.1-first-title', cardId: '15.1' }];
  const dropped = plan({
    ...FORK,
    requestedBranch: 'card/15-fix-login',
    priorBranchForCard: 'card/15.1-first-title',
    bindings,
  });
  assert.equal(dropped.decision, 'own-branch');
  assert.equal(dropped.branch, 'card/15.1-first-title');
  assert.equal(dropped.omitRequestedBranch, true);
  assert.equal(dropped.conflictCardId, '15');

  const plain = plan({ ...FORK, priorBranchForCard: 'card/15.1-first-title', bindings });
  assert.equal(plain.decision, 'own-branch');
  assert.equal(plain.branch, 'card/15.1-first-title');
  assert.equal(plain.omitRequestedBranch, false);
});

test('fork with a pull request whose head is bound to the parent gets its own branch', () => {
  const out = plan({
    ...FORK,
    requestedPr: '42',
    prHeadBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assert.equal(out.decision, 'own-branch');
  assert.equal(out.branch, 'card/15.1-fix-login');
  assert.equal(out.omitRequestedBranch, true);
  assert.equal(out.conflictCardId, '15');
});

test('fork whose own branch is bound to another card is refused', () => {
  const taken = plan({
    ...FORK,
    requestedBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING, { branch: 'card/15.1-fix-login', cardId: '7' }],
  });
  assertOutcome(taken, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '7',
  });

  const prior = plan({
    ...FORK,
    priorBranchForCard: 'shared/work',
    bindings: [{ branch: 'shared/work', cardId: '7' }],
  });
  assert.equal(prior.decision, 'refuse');
  assert.equal(prior.branch, null);
  assert.equal(prior.omitRequestedBranch, false);
  assert.equal(prior.conflictCardId, '7');
});

test('a card that names itself as parent is not a fork', () => {
  const out = plan({
    parentCardId: '15',
    forkReason: 'fix',
    requestedBranch: 'card/9-other',
    bindings: [{ branch: 'card/9-other', cardId: '9' }],
  });
  assert.equal(out.decision, 'refuse');
  assert.equal(out.conflictCardId, '9');
});

test('same card re-dispatch reuses its prior branch', () => {
  const out = plan({ priorBranchForCard: 'card/15-fix-login', bindings: [PARENT_BINDING] });
  assertOutcome(out, {
    decision: 'reuse-same-card',
    branch: 'card/15-fix-login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });
});

test('first dispatch of a card uses its own card branch', () => {
  const out = plan({});
  assert.equal(out.decision, 'own-branch');
  assert.equal(out.branch, 'card/15-fix-login');
  assert.equal(out.omitRequestedBranch, false);
});

test('non-fork with an unbound requested branch keeps it', () => {
  const out = plan({ requestedBranch: 'feature/login' });
  assert.equal(out.decision, 'explicit-branch');
  assert.equal(out.branch, 'feature/login');

  const viaPr = plan({ requestedPr: '42', prHeadBranch: 'feature/login' });
  assert.equal(viaPr.decision, 'explicit-branch');
  assert.equal(viaPr.branch, 'feature/login');

  const both = plan({
    requestedBranch: 'feature/login',
    requestedPr: '42',
    prHeadBranch: 'feature/login',
  });
  assert.equal(both.decision, 'explicit-branch');
  assert.equal(both.branch, 'feature/login');
});

test('non-fork requesting a branch bound to another card is refused', () => {
  const out = plan({
    cardId: '16',
    title: 'Other work',
    requestedBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assertOutcome(out, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '15',
  });
});

test('non-fork requesting a pull request whose head is bound to another card is refused', () => {
  const out = plan({
    cardId: '16',
    requestedPr: '42',
    prHeadBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assert.equal(out.decision, 'refuse');
  assert.equal(out.branch, null);
  assert.equal(out.conflictCardId, '15');
});

test('non-fix forks do not drop a bound requested branch or pull request', () => {
  for (const forkReason of [
    null,
    undefined,
    '',
    '   ',
    'kickback',
    'residual',
    'FIX',
    'other',
    123,
  ]) {
    const byBranch = plan({
      cardId: '15.1',
      parentCardId: '15',
      forkReason,
      requestedBranch: 'card/15-fix-login',
      bindings: [PARENT_BINDING],
    });
    assertOutcome(byBranch, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: '15',
    });

    const byPr = plan({
      cardId: '15.1',
      parentCardId: '15',
      forkReason,
      requestedPr: '42',
      prHeadBranch: 'card/15-fix-login',
      bindings: [PARENT_BINDING],
    });
    assertOutcome(byPr, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: '15',
    });
  }

  const residualReuse = plan({
    cardId: '15.1',
    parentCardId: '15',
    forkReason: 'residual',
    priorBranchForCard: 'card/15.1-fix-login',
  });
  assert.equal(residualReuse.decision, 'reuse-same-card');
  assert.equal(residualReuse.branch, 'card/15.1-fix-login');
  assert.equal(residualReuse.omitRequestedBranch, false);

  const residualOwn = plan({
    cardId: '15.1',
    parentCardId: '15',
    forkReason: 'residual',
  });
  assertOutcome(residualOwn, {
    decision: 'own-branch',
    branch: 'card/15.1-fix-login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });
});

test('forkReason fix without a parent card id is not a fix fork', () => {
  for (const parentCardId of [null, undefined, '', '   ']) {
    const out = plan({
      cardId: '15.1',
      parentCardId,
      forkReason: 'fix',
      requestedBranch: 'card/15-fix-login',
      bindings: [PARENT_BINDING],
    });
    assertOutcome(out, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: '15',
    });
  }
});

test('a pull request with an unknown head is refused, fork or not', () => {
  for (const extra of [{}, FORK, { requestedBranch: 'feature/login' }, { prHeadBranch: '  ' }]) {
    const out = plan({ requestedPr: '42', ...extra });
    assertOutcome(out, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: null,
    });
    assert.doesNotMatch(out.reason, /42/);
  }

  for (const requestedPr of [42, 'https://example.com/org/repo/pull/98765']) {
    const out = plan({ requestedPr });
    assertOutcome(out, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: null,
    });
    assert.doesNotMatch(out.reason, /42|98765|example\.com/);
  }
});

test('a requested branch and a different pull request head are never guessed between', () => {
  const ambiguous = plan({
    requestedBranch: 'feature/a',
    requestedPr: '42',
    prHeadBranch: 'feature/b',
  });
  assert.equal(ambiguous.decision, 'refuse');
  assert.equal(ambiguous.branch, null);
  assert.equal(ambiguous.conflictCardId, null);

  const forkAmbiguous = plan({
    ...FORK,
    requestedBranch: 'feature/a',
    requestedPr: '42',
    prHeadBranch: 'feature/b',
  });
  assert.equal(forkAmbiguous.decision, 'refuse');

  const bound = { requestedBranch: 'feature/a', requestedPr: '42', prHeadBranch: 'card/9-x' };
  const bindings = [{ branch: 'card/9-x', cardId: '9' }];
  const nonFork = plan({ ...bound, bindings });
  assert.equal(nonFork.decision, 'refuse');
  assert.equal(nonFork.conflictCardId, '9');

  // Fail closed on the binding: the fork lands on its own branch, and omitRequestedBranch tells the
  // caller to drop both the requested branch and the requested pull request, so nothing is guessed.
  const fork = plan({ ...FORK, ...bound, bindings });
  assert.equal(fork.decision, 'own-branch');
  assert.equal(fork.branch, 'card/15.1-fix-login');
  assert.equal(fork.omitRequestedBranch, true);
  assert.equal(fork.conflictCardId, '9');
});

test('own branch bound to another card is refused', () => {
  const fresh = plan({ bindings: [{ branch: 'card/15-fix-login', cardId: '99' }] });
  assertOutcome(fresh, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '99',
  });

  const prior = plan({
    priorBranchForCard: 'shared/work',
    bindings: [
      { branch: 'shared/work', cardId: '15' },
      { branch: 'shared/work', cardId: '99' },
    ],
  });
  assert.equal(prior.decision, 'refuse');
  assert.equal(prior.branch, null);
  assert.equal(prior.conflictCardId, '99');
});

test('missing card id is refused', () => {
  for (const cardId of [undefined, null, '', '   ']) {
    const out = plan({ cardId, requestedBranch: 'feature/login' });
    assertOutcome(out, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: null,
    });
  }
  assert.equal(planForkBranch(undefined).decision, 'refuse');
  assert.equal(planForkBranch(null).decision, 'refuse');
});

test('bindings without a card id do not bind a branch to another card', () => {
  const bindings = [
    { branch: 'feature/login', cardId: null },
    { branch: 'card/15-fix-login', cardId: null },
  ];
  const explicit = plan({ requestedBranch: 'feature/login', bindings });
  assert.equal(explicit.decision, 'explicit-branch');
  assert.equal(explicit.branch, 'feature/login');

  const own = plan({ bindings });
  assert.equal(own.decision, 'own-branch');
  assert.equal(own.branch, 'card/15-fix-login');
});

test('optional fields and bindings may be absent', () => {
  assertOutcome(planForkBranch({ cardId: '15' }), {
    decision: 'own-branch',
    branch: 'card/15-work',
    omitRequestedBranch: false,
    conflictCardId: null,
  });
  const out = planForkBranch({
    cardId: '15',
    title: 'Fix login',
    bindings: [null, 'card/15-fix-login', {}],
  });
  assert.equal(out.branch, 'card/15-fix-login');
});

test('surrounding whitespace on a requested branch does not bypass a binding', () => {
  const padded = ' card/15-fix-login ';
  const fork = plan({ ...FORK, requestedBranch: padded, bindings: [PARENT_BINDING] });
  assertOutcome(fork, {
    decision: 'own-branch',
    branch: 'card/15.1-fix-login',
    omitRequestedBranch: true,
    conflictCardId: '15',
  });

  const nonFork = plan({ cardId: '16', requestedBranch: padded, bindings: [PARENT_BINDING] });
  assertOutcome(nonFork, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '15',
  });

  const viaPr = plan({
    cardId: '16',
    requestedPr: ' 42 ',
    prHeadBranch: '\tcard/15-fix-login\n',
    bindings: [PARENT_BINDING],
  });
  assert.equal(viaPr.decision, 'refuse');
  assert.equal(viaPr.conflictCardId, '15');

  const unbound = plan({ requestedBranch: '  feature/login  ' });
  assertOutcome(unbound, {
    decision: 'explicit-branch',
    branch: 'feature/login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });
});

test('surrounding whitespace on a binding does not hide it', () => {
  const bindings = [{ branch: ' card/15-fix-login\n', cardId: ' 15 ' }];
  const fork = plan({ ...FORK, requestedBranch: 'card/15-fix-login', bindings });
  assert.equal(fork.decision, 'own-branch');
  assert.equal(fork.branch, 'card/15.1-fix-login');
  assert.equal(fork.omitRequestedBranch, true);
  assert.equal(fork.conflictCardId, '15');

  const nonFork = plan({ cardId: '16', requestedBranch: 'card/15-fix-login', bindings });
  assert.equal(nonFork.decision, 'refuse');
  assert.equal(nonFork.conflictCardId, '15');

  // The padded binding card id is this card, so the branch is its own.
  const same = plan({ requestedBranch: 'card/15-fix-login', bindings });
  assert.equal(same.decision, 'explicit-branch');
  assert.equal(same.branch, 'card/15-fix-login');
});

test('surrounding whitespace on card ids is ignored', () => {
  // A padded card id that equals its parent is the same card, not a fork of itself.
  const self = plan({
    cardId: ' 15 ',
    parentCardId: '15',
    forkReason: 'fix',
    priorBranchForCard: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assertOutcome(self, {
    decision: 'reuse-same-card',
    branch: 'card/15-fix-login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });

  const paddedParent = plan({
    parentCardId: ' 15\t',
    forkReason: 'fix',
    requestedBranch: 'card/9-other',
    bindings: [{ branch: 'card/9-other', cardId: '9' }],
  });
  assertOutcome(paddedParent, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '9',
  });

  const paddedParentOwn = plan({
    parentCardId: ' 15\t',
    forkReason: 'fix',
    bindings: [PARENT_BINDING],
  });
  assertOutcome(paddedParentOwn, {
    decision: 'own-branch',
    branch: 'card/15-fix-login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });

  const fresh = plan({ cardId: ' 15 ' });
  assert.equal(fresh.branch, 'card/15-fix-login');

  const fork = plan({
    cardId: ' 15.1 ',
    parentCardId: ' 15 ',
    forkReason: ' fix ',
    requestedBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assert.equal(fork.decision, 'own-branch');
  assert.equal(fork.branch, 'card/15.1-fix-login');
  assert.equal(fork.omitRequestedBranch, true);
  assert.equal(fork.conflictCardId, '15');
});

test('surrounding whitespace does not turn equal branches into a mismatch', () => {
  const out = plan({ requestedBranch: 'feature/a ', requestedPr: '42', prHeadBranch: 'feature/a' });
  assert.equal(out.decision, 'explicit-branch');
  assert.equal(out.branch, 'feature/a');

  const head = plan({
    requestedBranch: 'feature/a',
    requestedPr: '42',
    prHeadBranch: ' feature/a',
  });
  assert.equal(head.decision, 'explicit-branch');
  assert.equal(head.branch, 'feature/a');
});

test('surrounding whitespace on the prior branch is ignored', () => {
  const reuse = plan({ priorBranchForCard: ' card/15-first-title ' });
  assert.equal(reuse.decision, 'reuse-same-card');
  assert.equal(reuse.branch, 'card/15-first-title');

  const taken = plan({
    priorBranchForCard: ' shared/work ',
    bindings: [{ branch: 'shared/work', cardId: '99' }],
  });
  assertOutcome(taken, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '99',
  });

  const blank = plan({ priorBranchForCard: '   ' });
  assert.equal(blank.decision, 'own-branch');
  assert.equal(blank.branch, 'card/15-fix-login');
});

test('numeric card ids are accepted and compared as text', () => {
  const own = plan({ cardId: 15 });
  assertOutcome(own, {
    decision: 'own-branch',
    branch: 'card/15-fix-login',
    omitRequestedBranch: false,
    conflictCardId: null,
  });

  // A numeric binding card id that equals this card does not conflict.
  const same = plan({
    requestedBranch: 'card/15-fix-login',
    bindings: [{ branch: 'card/15-fix-login', cardId: 15 }],
  });
  assert.equal(same.decision, 'explicit-branch');

  const other = plan({
    cardId: 16,
    requestedBranch: 'card/15-fix-login',
    bindings: [{ branch: 'card/15-fix-login', cardId: 15 }],
  });
  assert.equal(other.decision, 'refuse');
  assert.equal(other.conflictCardId, '15');

  const fork = plan({
    cardId: 16,
    parentCardId: 15,
    forkReason: 'fix',
    requestedBranch: 'card/15-fix-login',
    bindings: [{ branch: 'card/15-fix-login', cardId: 15 }],
  });
  assert.equal(fork.decision, 'own-branch');
  assert.equal(fork.branch, 'card/16-fix-login');
  assert.equal(fork.conflictCardId, '15');
});

test('non-finite numbers are not card ids', () => {
  for (const cardId of [NaN, Infinity, -Infinity]) {
    const out = plan({ cardId });
    assertOutcome(out, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: null,
    });

    // A binding with a non-finite card id binds nothing, like a null card id.
    const bound = plan({
      requestedBranch: 'feature/login',
      bindings: [{ branch: 'feature/login', cardId }],
    });
    assert.equal(bound.decision, 'explicit-branch');
    assert.equal(bound.branch, 'feature/login');

    // A non-finite parent id is no parent.
    const parent = plan({
      parentCardId: cardId,
      forkReason: 'fix',
      requestedBranch: 'card/9-other',
      bindings: [{ branch: 'card/9-other', cardId: '9' }],
    });
    assertOutcome(parent, {
      decision: 'refuse',
      branch: null,
      omitRequestedBranch: false,
      conflictCardId: '9',
    });
  }
});

test('a binding whose branch is not a string matches nothing', () => {
  const out = plan({
    cardId: '16',
    requestedBranch: '15',
    bindings: [
      { branch: 15, cardId: '9' },
      { branch: ['15'], cardId: '9' },
      { branch: null, cardId: '9' },
      { cardId: '9' },
    ],
  });
  assert.equal(out.decision, 'explicit-branch');
  assert.equal(out.branch, '15');
});

test('non-string branch fields are ignored while numeric pull request ids are accepted', () => {
  const nonStringBranch = plan({
    requestedBranch: 15,
    prHeadBranch: ['feature/a'],
    priorBranchForCard: 99,
  });
  assert.equal(nonStringBranch.decision, 'own-branch');
  assert.equal(nonStringBranch.branch, 'card/15-fix-login');

  const nonStringHead = plan({ requestedPr: '42', prHeadBranch: 15 });
  assertOutcome(nonStringHead, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: null,
  });

  const numericPrUnknown = plan({ requestedPr: 42 });
  assertOutcome(numericPrUnknown, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: null,
  });
  assert.doesNotMatch(numericPrUnknown.reason, /42/);

  const numericPrKnown = plan({ requestedPr: 42, prHeadBranch: 'feature/login' });
  assert.equal(numericPrKnown.decision, 'explicit-branch');
  assert.equal(numericPrKnown.branch, 'feature/login');

  for (const requestedPr of [NaN, Infinity, -Infinity]) {
    const out = plan({ requestedPr });
    assert.equal(out.decision, 'own-branch');
    assert.equal(out.branch, 'card/15-fix-login');
  }
});

test('a head branch without a pull request is still checked against bindings', () => {
  const nonFork = plan({
    cardId: '16',
    prHeadBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  assertOutcome(nonFork, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '15',
  });

  const fork = plan({ ...FORK, prHeadBranch: 'card/15-fix-login', bindings: [PARENT_BINDING] });
  assert.equal(fork.decision, 'own-branch');
  assert.equal(fork.branch, 'card/15.1-fix-login');
  assert.equal(fork.omitRequestedBranch, true);
  assert.equal(fork.conflictCardId, '15');

  const unbound = plan({ prHeadBranch: 'feature/login' });
  assert.equal(unbound.decision, 'explicit-branch');
  assert.equal(unbound.branch, 'feature/login');

  const agree = plan({ requestedBranch: 'feature/login', prHeadBranch: 'feature/login' });
  assert.equal(agree.decision, 'explicit-branch');
  assert.equal(agree.branch, 'feature/login');

  const mismatch = plan({ requestedBranch: 'feature/a', prHeadBranch: 'feature/b' });
  assert.equal(mismatch.decision, 'refuse');
  assert.equal(mismatch.branch, null);
  assert.equal(mismatch.conflictCardId, null);

  // A blank head without a pull request is nothing requested.
  const blank = plan({ prHeadBranch: '  ' });
  assert.equal(blank.decision, 'own-branch');
  assert.equal(blank.branch, 'card/15-fix-login');
});

test('reasons carry card ids and branch names, never the title or pull request id', () => {
  const title = 'Secret Customer Rollout';
  const requestedPr = '98765';
  const own = plan({ title });
  const forkOwn = plan({ ...FORK, title });
  const forkFallback = plan({
    cardId: '88',
    parentCardId: '77',
    forkReason: 'fix',
    title,
    requestedBranch: 'feature/parent-work',
    bindings: [{ branch: 'feature/parent-work', cardId: '77' }],
  });
  const ownBranchBound = plan({
    title,
    bindings: [{ branch: forkCardBranch('15', title), cardId: '99' }],
  });
  const forkOwnBranchBound = plan({
    ...FORK,
    title,
    requestedPr,
    prHeadBranch: 'feature/parent-work',
    bindings: [
      { branch: 'feature/parent-work', cardId: '15' },
      { branch: forkCardBranch('15.1', title), cardId: '99' },
    ],
  });
  const unknownPr = plan({ title, requestedPr });
  const conflictRefusal = plan({
    cardId: '16',
    title,
    requestedPr,
    prHeadBranch: 'feature/shared-work',
    bindings: [{ branch: 'feature/shared-work', cardId: '77' }],
  });
  const forkPrFallback = plan({
    ...FORK,
    title,
    requestedPr,
    prHeadBranch: 'card/15-fix-login',
    bindings: [PARENT_BINDING],
  });
  const explicit = plan({ title, requestedPr, prHeadBranch: 'feature/login' });
  const mismatch = plan({
    title,
    requestedBranch: 'feature/a',
    requestedPr,
    prHeadBranch: 'feature/b',
  });
  const reuse = plan({
    title,
    priorBranchForCard: 'feature/existing',
    bindings: [{ branch: 'feature/existing', cardId: '15' }],
  });
  const missingCard = plan({ cardId: null, title });

  for (const out of [
    own,
    forkOwn,
    forkFallback,
    ownBranchBound,
    forkOwnBranchBound,
    unknownPr,
    conflictRefusal,
    forkPrFallback,
    explicit,
    mismatch,
    reuse,
    missingCard,
  ]) {
    assert.equal(typeof out.reason, 'string');
    assert.ok(out.reason.length > 0);
    assert.doesNotMatch(out.reason, /Secret Customer Rollout/);
    assert.doesNotMatch(out.reason, /98765/);
  }

  assertOutcome(conflictRefusal, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '77',
  });
  assert.match(conflictRefusal.reason, /feature\/shared-work/);
  assert.match(conflictRefusal.reason, /\b77\b/);
  assertOutcome(ownBranchBound, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '99',
  });
  assert.match(ownBranchBound.reason, /card\/15-secret-customer-rollout/);
  assert.match(ownBranchBound.reason, /\b99\b/);
  assertOutcome(forkOwnBranchBound, {
    decision: 'refuse',
    branch: null,
    omitRequestedBranch: false,
    conflictCardId: '99',
  });
  assert.match(forkOwnBranchBound.reason, /card\/15\.1-secret-customer-rollout/);
  assert.match(forkOwnBranchBound.reason, /\b99\b/);
  assertOutcome(forkFallback, {
    decision: 'own-branch',
    branch: 'card/88-secret-customer-rollout',
    omitRequestedBranch: true,
    conflictCardId: '77',
  });
  assert.match(forkFallback.reason, /feature\/parent-work/);
  assert.match(forkFallback.reason, /\b77\b/);
  assert.match(forkFallback.reason, /\b88\b/);
  assert.match(forkFallback.reason, /card\/88-secret-customer-rollout/);
  assertOutcome(reuse, {
    decision: 'reuse-same-card',
    branch: 'feature/existing',
    omitRequestedBranch: false,
    conflictCardId: null,
  });
  assert.match(reuse.reason, /\b15\b/);
  assert.match(reuse.reason, /feature\/existing/);
  assert.match(mismatch.reason, /feature\/a/);
  assert.match(mismatch.reason, /feature\/b/);
});

test('the planner never returns a branch bound to a different card', () => {
  const bindings = [
    PARENT_BINDING,
    { branch: 'feature/a', cardId: '9' },
    { branch: 'card/15.1-fix-login', cardId: '15.1' },
    { branch: 'free', cardId: null },
  ];
  const branches = [null, 'card/15-fix-login', 'feature/a', 'card/15.1-fix-login', 'free', 'new'];
  for (const cardId of ['15', '15.1', '16']) {
    for (const parentCardId of [null, '15']) {
      for (const forkReason of [null, 'fix', 'kickback', 'residual']) {
        for (const requestedBranch of branches) {
          for (const prHeadBranch of branches) {
            for (const priorBranchForCard of branches) {
              const out = plan({
                cardId,
                parentCardId,
                forkReason,
                requestedBranch,
                requestedPr: prHeadBranch ? '42' : null,
                prHeadBranch,
                priorBranchForCard,
                bindings,
              });
              if (out.decision === 'refuse') {
                assert.equal(out.branch, null);
                assert.equal(out.omitRequestedBranch, false);
                continue;
              }
              assert.equal(typeof out.branch, 'string');
              const other = bindings.find(
                (b) => b.branch === out.branch && b.cardId !== null && b.cardId !== cardId,
              );
              assert.equal(other, undefined, `${cardId} landed on ${out.branch}`);
            }
          }
        }
      }
    }
  }
});

test('the planner is idempotent and does not mutate its input', () => {
  const input = {
    ...FORK,
    title: 'Fix login',
    requestedBranch: 'card/15-fix-login',
    requestedPr: null,
    prHeadBranch: null,
    bindings: [{ branch: 'zeta', cardId: '3' }, PARENT_BINDING, { branch: 'alpha', cardId: null }],
    priorBranchForCard: null,
  };
  const before = structuredClone(input);
  const first = planForkBranch(deepFreeze(input));
  const second = planForkBranch(input);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.deepEqual(input, before);
});

test('forkCardBranch follows the card branch slug rule', () => {
  assert.equal(forkCardBranch('15', 'Fix login'), 'card/15-fix-login');
  assert.equal(
    forkCardBranch('15.1', '  Fix: the LOGIN (again)!  '),
    'card/15.1-fix-the-login-again',
  );
  assert.equal(forkCardBranch('15', ''), 'card/15-work');
  assert.equal(forkCardBranch('15', null), 'card/15-work');
  assert.equal(forkCardBranch('15', '!!!'), 'card/15-work');
  assert.equal(forkCardBranch(15, 'Fix login'), 'card/15-fix-login');
  // 48-character cut, then trailing dashes dropped.
  assert.equal(forkCardBranch('15', 'a'.repeat(60)), `card/15-${'a'.repeat(48)}`);
  assert.equal(forkCardBranch('15', `${'a'.repeat(47)} bcd`), `card/15-${'a'.repeat(47)}`);
  // Card id cut to 32 characters.
  assert.equal(forkCardBranch('c'.repeat(40), 'Fix login'), `card/${'c'.repeat(32)}-fix-login`);
});

test('forkCardBranch matches cardBranch in runners.js', () => {
  const ids = ['15', '15.1', 'c'.repeat(40), 15];
  const titles = [
    'Fix login',
    '',
    null,
    undefined,
    '!!!',
    '  Fix: the LOGIN (again)!  ',
    'a'.repeat(60),
    `${'a'.repeat(47)} bcd`,
    'Ünïcode títle',
  ];
  for (const id of ids) {
    for (const title of titles) {
      assert.equal(forkCardBranch(id, title), cardBranch(id, title));
    }
  }
});
