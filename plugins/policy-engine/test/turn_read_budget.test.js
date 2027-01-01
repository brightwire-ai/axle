'use strict';
/**
 * Per-turn read budget ledger tests.
 * Run: node --test test/turn_read_budget.test.js
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { createTurnReadBudget } = require(path.join(__dirname, '..', 'dist', 'turn-read-budget.js'));

const NO_ACTIONS = { handoff: false, message: false, write: false };

function ledgerWith(maxReads, maxDiscovery) {
  return createTurnReadBudget({ limitsByRole: { researcher: { maxReads, maxDiscovery } } });
}

function read(turnId, extra) {
  return { turnId, role: 'researcher', kind: 'remote_read', ...extra };
}

function discover(turnId, extra) {
  return { turnId, role: 'researcher', kind: 'discovery', ...extra };
}

function assertDenied(decision, reason) {
  assert.equal(decision.allow, false);
  assert.equal(decision.verdict, 'DENY');
  assert.equal(decision.reason, reason);
  assert.equal(decision.hold, true);
  assert.equal(decision.partialCoverage, true);
  assert.deepEqual(decision.actions, NO_ACTIONS);
}

function assertAllowed(decision) {
  assert.equal(decision.allow, true);
  assert.equal(decision.verdict, 'ALLOW');
  assert.equal(decision.hold, false);
  assert.equal(decision.partialCoverage, false);
  assert.deepEqual(decision.actions, NO_ACTIONS);
}

describe('turn read budget: within budget', () => {
  it('allows and counts a short pass', () => {
    const ledger = ledgerWith(5, 2);
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: 'd1' })));
    assertAllowed(ledger.admit(read('turn-1', { pageKey: 'p1' })));
    const last = ledger.admit(read('turn-1', { pageKey: 'p2' }));
    assertAllowed(last);
    assert.equal(last.reason, 'allowed');
    assert.deepEqual(last.counts, {
      remoteReads: 2,
      discovery: 1,
      nestedReads: 0,
      invocations: 0,
      refused: 0,
    });
    assert.deepEqual(last.limits, { maxReads: 5, maxDiscovery: 2 });
    assert.deepEqual(ledger.snapshot('turn-1'), {
      counts: { remoteReads: 2, discovery: 1, nestedReads: 0, invocations: 0, refused: 0 },
      limits: { maxReads: 5, maxDiscovery: 2 },
    });
  });

  it('allows local calls without consuming anything', () => {
    const ledger = ledgerWith(1, 1);
    for (let i = 0; i < 5; i++) {
      const r = ledger.admit({ turnId: 'turn-1', role: 'researcher', kind: 'local' });
      assertAllowed(r);
      assert.equal(r.reason, 'local');
    }
    assert.deepEqual(ledger.snapshot('turn-1').counts, {
      remoteReads: 0,
      discovery: 0,
      nestedReads: 0,
      invocations: 0,
      refused: 0,
    });
    assertAllowed(ledger.admit(read('turn-1')));
  });

  it('still allows local calls on a held turn', () => {
    const ledger = ledgerWith(0, 0);
    assertDenied(ledger.admit(read('turn-1')), 'read_budget_exhausted');
    assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'researcher', kind: 'local' }));
    assert.equal(ledger.snapshot('turn-1').counts.refused, 1);
  });
});

describe('turn read budget: shared counter', () => {
  it('shares one counter across nested reads and a second invocation', () => {
    const ledger = ledgerWith(4, 1);
    assertAllowed(ledger.admit(read('turn-1', { invocationId: 'inv-1' })));
    assertAllowed(ledger.admit(read('turn-1', { invocationId: 'inv-1', nested: true })));
    assertAllowed(ledger.admit(read('turn-1', { invocationId: 'inv-2', nested: true })));
    const fourth = ledger.admit(read('turn-1', { invocationId: 'inv-2' }));
    assertAllowed(fourth);
    assert.deepEqual(fourth.counts, {
      remoteReads: 4,
      discovery: 0,
      nestedReads: 2,
      invocations: 2,
      refused: 0,
    });

    const refused = ledger.admit(read('turn-1', { invocationId: 'inv-3', nested: true }));
    assertDenied(refused, 'read_budget_exhausted');
    assert.deepEqual(refused.counts, {
      remoteReads: 4,
      discovery: 0,
      nestedReads: 2,
      invocations: 2,
      refused: 1,
    });
  });

  it('allows exactly one of several interleaved admits at the last slot', async () => {
    const ledger = ledgerWith(3, 0);
    assertAllowed(ledger.admit(read('turn-1')));
    assertAllowed(ledger.admit(read('turn-1')));

    const callers = Array.from({ length: 8 }, async (_, i) => {
      await null;
      return ledger.admit(read('turn-1', { nested: i % 2 === 0, invocationId: `inv-${i}` }));
    });
    const decisions = await Promise.all(callers);

    assert.equal(decisions.filter((d) => d.allow).length, 1);
    assert.equal(decisions.filter((d) => d.reason === 'read_budget_exhausted').length, 1);
    assert.equal(decisions.filter((d) => d.reason === 'turn_on_hold').length, 6);
    const counts = ledger.snapshot('turn-1').counts;
    assert.equal(counts.remoteReads, 3);
    assert.equal(counts.refused, 7);
  });

  it('counts a failed request and counts its retry again', () => {
    const ledger = ledgerWith(2, 0);
    // The first request is admitted and then fails in transit. The ledger is not told.
    assertAllowed(ledger.admit(read('turn-1')));
    const retry = ledger.admit(read('turn-1'));
    assertAllowed(retry);
    assert.equal(retry.counts.remoteReads, 2);
    assertDenied(ledger.admit(read('turn-1')), 'read_budget_exhausted');
  });

  it('keeps counters when the role changes and applies the current role limit', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: {
        wide: { maxReads: 5, maxDiscovery: 5 },
        narrow: { maxReads: 2, maxDiscovery: 5 },
      },
    });
    for (let i = 0; i < 3; i++) {
      assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'wide', kind: 'remote_read' }));
    }
    const narrow = ledger.admit({ turnId: 'turn-1', role: 'narrow', kind: 'remote_read' });
    assertDenied(narrow, 'read_budget_exhausted');
    assert.equal(narrow.counts.remoteReads, 3);
    assert.deepEqual(narrow.limits, { maxReads: 2, maxDiscovery: 5 });
  });

  it('does not reset counters for a wider role on the same turn', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: {
        wide: { maxReads: 3, maxDiscovery: 0 },
        narrow: { maxReads: 2, maxDiscovery: 0 },
      },
    });
    assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'narrow', kind: 'remote_read' }));
    assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'narrow', kind: 'remote_read' }));
    const third = ledger.admit({ turnId: 'turn-1', role: 'wide', kind: 'remote_read' });
    assertAllowed(third);
    assert.equal(third.counts.remoteReads, 3);
    assertDenied(
      ledger.admit({ turnId: 'turn-1', role: 'wide', kind: 'remote_read' }),
      'read_budget_exhausted',
    );
  });
});

describe('turn read budget: refusals', () => {
  it('refuses a repeated pageKey without consuming budget', () => {
    const ledger = ledgerWith(5, 0);
    assertAllowed(ledger.admit(read('turn-1', { pageKey: 'list:cursor-a' })));
    const repeated = ledger.admit(read('turn-1', { pageKey: 'list:cursor-a' }));
    assertDenied(repeated, 'repeated_page');
    assert.equal(repeated.counts.remoteReads, 1);
    assert.equal(repeated.counts.refused, 1);
    assertDenied(ledger.admit(read('turn-1', { pageKey: 'list:cursor-b' })), 'turn_on_hold');
  });

  it('refuses a repeated discoveryKey and holds the turn', () => {
    const ledger = ledgerWith(5, 5);
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: 'search:a' })));
    const repeated = ledger.admit(discover('turn-1', { discoveryKey: 'search:a' }));
    assertDenied(repeated, 'repeated_discovery');
    assert.equal(repeated.counts.discovery, 1);
    assertDenied(ledger.admit(discover('turn-1', { discoveryKey: 'search:b' })), 'turn_on_hold');
    assertDenied(ledger.admit(read('turn-1')), 'turn_on_hold');
  });

  it('refuses discovery past its budget and holds later calls', () => {
    const ledger = ledgerWith(5, 2);
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: 'a' })));
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: 'b' })));
    const exhausted = ledger.admit(discover('turn-1', { discoveryKey: 'c' }));
    assertDenied(exhausted, 'discovery_budget_exhausted');
    assert.equal(exhausted.counts.discovery, 2);
    // Reads still had budget, but the turn is on hold.
    assertDenied(ledger.admit(read('turn-1', { pageKey: 'p1' })), 'turn_on_hold');
    assert.deepEqual(ledger.snapshot('turn-1').counts, {
      remoteReads: 0,
      discovery: 2,
      nestedReads: 0,
      invocations: 0,
      refused: 2,
    });
  });

  it('reports a hold and partial coverage on exhaustion, with no actions', () => {
    const ledger = ledgerWith(1, 0);
    assertAllowed(ledger.admit(read('turn-1')));
    const refused = ledger.admit(read('turn-1'));
    assert.deepEqual(refused, {
      allow: false,
      verdict: 'DENY',
      reason: 'read_budget_exhausted',
      hold: true,
      partialCoverage: true,
      counts: { remoteReads: 1, discovery: 0, nestedReads: 0, invocations: 0, refused: 1 },
      limits: { maxReads: 1, maxDiscovery: 0 },
      actions: { handoff: false, message: false, write: false },
    });
  });

  it('clears the hold on endTurn and leaves other turns alone', () => {
    const ledger = ledgerWith(1, 0);
    assertAllowed(ledger.admit(read('turn-1', { pageKey: 'p1' })));
    assertDenied(ledger.admit(read('turn-1')), 'read_budget_exhausted');
    assertDenied(ledger.admit(read('turn-1')), 'turn_on_hold');

    // A different turn is independent, before and after the first turn ends.
    assertAllowed(ledger.admit(read('turn-2', { pageKey: 'p1' })));
    assert.equal(ledger.snapshot('turn-2').counts.remoteReads, 1);

    ledger.endTurn('turn-1');
    assert.deepEqual(ledger.snapshot('turn-1'), {
      counts: { remoteReads: 0, discovery: 0, nestedReads: 0, invocations: 0, refused: 0 },
      limits: null,
    });
    assertAllowed(ledger.admit(read('turn-1', { pageKey: 'p1' })));
    assert.equal(ledger.snapshot('turn-2').counts.remoteReads, 1);
    assertDenied(ledger.admit(read('turn-2')), 'read_budget_exhausted');
  });
});

describe('turn read budget: invalid input fails closed', () => {
  it('denies a non-object request', () => {
    const ledger = ledgerWith(5, 5);
    for (const bad of [undefined, null, 'remote_read', 7, [], true]) {
      const r = ledger.admit(bad);
      assertDenied(r, 'invalid_request');
      assert.equal(r.limits, null);
    }
  });

  it('denies a missing or empty turnId, a missing or empty role, and an unknown kind', () => {
    const ledger = ledgerWith(5, 5);
    const bad = [
      { role: 'researcher', kind: 'remote_read' },
      { turnId: '', role: 'researcher', kind: 'remote_read' },
      { turnId: 42, role: 'researcher', kind: 'remote_read' },
      { turnId: 'turn-1', kind: 'remote_read' },
      { turnId: 'turn-1', role: '', kind: 'remote_read' },
      { turnId: 'turn-1', role: 'researcher' },
      { turnId: 'turn-1', role: 'researcher', kind: 'remote_write' },
      { turnId: 'turn-1', role: 'researcher', kind: 'remote_read', pageKey: { cursor: 1 } },
      { turnId: 'turn-1', role: 'researcher', kind: 'discovery', discoveryKey: 9 },
    ];
    for (const request of bad) {
      assertDenied(ledger.admit(request), 'invalid_request');
    }
    // A malformed request neither consumes budget nor holds the turn.
    assert.equal(ledger.snapshot('turn-1').counts.remoteReads, 0);
    assertAllowed(ledger.admit(read('turn-1')));
  });

  it('denies a role with no limits when there is no default', () => {
    const ledger = ledgerWith(5, 5);
    const r = ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'remote_read' });
    assertDenied(r, 'invalid_limits');
    assert.equal(r.limits, null);
    for (const empty of [undefined, {}, { limitsByRole: null }]) {
      assertDenied(createTurnReadBudget(empty).admit(read('turn-1')), 'invalid_limits');
    }
  });

  it('does not resolve a role through the object prototype', () => {
    const ledger = ledgerWith(5, 5);
    for (const role of ['constructor', 'toString', '__proto__']) {
      assertDenied(ledger.admit({ turnId: 'turn-1', role, kind: 'remote_read' }), 'invalid_limits');
    }
  });

  it('uses defaultLimits for a role with no entry', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: { researcher: { maxReads: 5, maxDiscovery: 5 } },
      defaultLimits: { maxReads: 1, maxDiscovery: 0 },
    });
    const first = ledger.admit({ turnId: 'turn-1', role: 'other', kind: 'remote_read' });
    assertAllowed(first);
    assert.deepEqual(first.limits, { maxReads: 1, maxDiscovery: 0 });
    assertDenied(
      ledger.admit({ turnId: 'turn-1', role: 'other', kind: 'remote_read' }),
      'read_budget_exhausted',
    );
  });

  it('denies invalid limit values and does not fall back to the default', () => {
    const invalid = [
      { maxReads: -1, maxDiscovery: 1 },
      { maxReads: 1.5, maxDiscovery: 1 },
      { maxReads: Number.POSITIVE_INFINITY, maxDiscovery: 1 },
      { maxReads: Number.NaN, maxDiscovery: 1 },
      { maxReads: '3', maxDiscovery: 1 },
      { maxReads: 3 },
      { maxDiscovery: 3 },
      { maxReads: 3, maxDiscovery: null },
      null,
      7,
    ];
    for (const limits of invalid) {
      const ledger = createTurnReadBudget({
        limitsByRole: { researcher: limits },
        defaultLimits: { maxReads: 9, maxDiscovery: 9 },
      });
      const r = ledger.admit(read('turn-1'));
      assertDenied(r, 'invalid_limits');
      assert.equal(r.limits, null);

      const viaDefault = createTurnReadBudget({ limitsByRole: {}, defaultLimits: limits });
      assertDenied(viaDefault.admit(read('turn-1')), 'invalid_limits');
    }
  });

  it('denies a local call for a role with no limits and creates no turn state', () => {
    const ledger = ledgerWith(5, 5);
    const r = ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'local' });
    assertDenied(r, 'invalid_limits');
    assert.equal(r.limits, null);
    assert.deepEqual(r.counts, {
      remoteReads: 0,
      discovery: 0,
      nestedReads: 0,
      invocations: 0,
      refused: 0,
    });
    // The turn is not tracked and is not on hold.
    assert.equal(ledger.snapshot('turn-1').counts.refused, 0);
    assertAllowed(ledger.admit(read('turn-1')));

    // On a turn the ledger already tracks, the refusal is counted and does not hold.
    assertDenied(
      ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'local' }),
      'invalid_limits',
    );
    assert.equal(ledger.snapshot('turn-1').counts.refused, 1);
    assertAllowed(ledger.admit(read('turn-1')));

    for (const empty of [undefined, {}, { limitsByRole: null }]) {
      assertDenied(
        createTurnReadBudget(empty).admit({ turnId: 'turn-1', role: 'researcher', kind: 'local' }),
        'invalid_limits',
      );
    }
  });

  it('denies a local call for a role with invalid limits', () => {
    for (const limits of [{ maxReads: -1, maxDiscovery: 1 }, { maxReads: 3 }, null, 7]) {
      const ledger = createTurnReadBudget({
        limitsByRole: { researcher: limits },
        defaultLimits: { maxReads: 9, maxDiscovery: 9 },
      });
      const r = ledger.admit({ turnId: 'turn-1', role: 'researcher', kind: 'local' });
      assertDenied(r, 'invalid_limits');
      assert.equal(r.limits, null);
      // A role with valid limits is still served on the same turn.
      assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'other', kind: 'local' }));
    }
  });

  it('keeps the limits last applied when a held turn is refused under another role', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: {
        narrow: { maxReads: 1, maxDiscovery: 0 },
        wide: { maxReads: 9, maxDiscovery: 9 },
      },
    });
    assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'narrow', kind: 'remote_read' }));
    assertDenied(
      ledger.admit({ turnId: 'turn-1', role: 'narrow', kind: 'remote_read' }),
      'read_budget_exhausted',
    );
    const held = ledger.admit({ turnId: 'turn-1', role: 'wide', kind: 'remote_read' });
    assertDenied(held, 'turn_on_hold');
    // The decision reports the limits of the role on the request.
    assert.deepEqual(held.limits, { maxReads: 9, maxDiscovery: 9 });
    assert.deepEqual(ledger.snapshot('turn-1').limits, { maxReads: 1, maxDiscovery: 0 });
  });

  it('rejects an array as limitsByRole or as a limits object', () => {
    const entry = { maxReads: 5, maxDiscovery: 5 };
    const noDefault = createTurnReadBudget({ limitsByRole: [entry] });
    for (const kind of ['remote_read', 'local']) {
      assertDenied(noDefault.admit({ turnId: 'turn-1', role: '0', kind }), 'invalid_limits');
    }

    // An array limitsByRole registers no role, so the valid default applies.
    const withDefault = createTurnReadBudget({
      limitsByRole: [entry],
      defaultLimits: { maxReads: 1, maxDiscovery: 0 },
    });
    const viaDefault = withDefault.admit({ turnId: 'turn-1', role: '0', kind: 'remote_read' });
    assertAllowed(viaDefault);
    assert.deepEqual(viaDefault.limits, { maxReads: 1, maxDiscovery: 0 });

    const arrayLimits = Object.assign([], entry);
    assertDenied(
      createTurnReadBudget({ limitsByRole: { researcher: arrayLimits } }).admit(read('turn-1')),
      'invalid_limits',
    );
    assertDenied(
      createTurnReadBudget({ defaultLimits: arrayLimits }).admit(read('turn-1')),
      'invalid_limits',
    );
  });

  it('denies a whitespace-only turnId or role', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: {
        researcher: { maxReads: 5, maxDiscovery: 5 },
        ' ': { maxReads: 5, maxDiscovery: 5 },
      },
      defaultLimits: { maxReads: 5, maxDiscovery: 5 },
    });
    for (const blank of [' ', '   ', '\t', '\n', ' \t\r\n ']) {
      for (const kind of ['remote_read', 'discovery', 'local']) {
        assertDenied(ledger.admit({ turnId: blank, role: 'researcher', kind }), 'invalid_request');
        assertDenied(ledger.admit({ turnId: 'turn-1', role: blank, kind }), 'invalid_request');
      }
      assert.equal(ledger.snapshot(blank).limits, null);
    }
    assert.equal(ledger.snapshot('turn-1').counts.refused, 0);
    assertAllowed(ledger.admit(read('turn-1')));
  });

  it('denies empty or whitespace-only pageKey and discoveryKey', () => {
    const ledger = ledgerWith(5, 5);
    for (const blank of ['', ' ', '   ', '\t\n']) {
      for (const kind of ['remote_read', 'discovery', 'local']) {
        const byPage = ledger.admit({
          turnId: 'turn-1',
          role: 'researcher',
          kind,
          pageKey: blank,
        });
        assertDenied(byPage, 'invalid_request');
        assert.equal(byPage.limits, null);

        const byDiscovery = ledger.admit({
          turnId: 'turn-1',
          role: 'researcher',
          kind,
          discoveryKey: blank,
        });
        assertDenied(byDiscovery, 'invalid_request');
        assert.equal(byDiscovery.limits, null);
      }
    }
    assert.deepEqual(ledger.snapshot('turn-1').counts, {
      remoteReads: 0,
      discovery: 0,
      nestedReads: 0,
      invocations: 0,
      refused: 0,
    });
    assertAllowed(ledger.admit(read('turn-1', { pageKey: 'p1' })));
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: 'd1' })));

    assertDenied(ledger.admit(read('turn-1', { pageKey: '' })), 'invalid_request');
    assertDenied(ledger.admit(discover('turn-1', { discoveryKey: '  ' })), 'invalid_request');
    assert.deepEqual(ledger.snapshot('turn-1').counts, {
      remoteReads: 1,
      discovery: 1,
      nestedReads: 0,
      invocations: 0,
      refused: 2,
    });

    assertAllowed(ledger.admit(read('turn-1', { pageKey: null })));
    assertAllowed(ledger.admit(discover('turn-1', { discoveryKey: null })));
  });

  it('enforces invalid_request, local, then turn_on_hold before limits on a held turn', () => {
    const ledger = createTurnReadBudget({
      limitsByRole: {
        researcher: { maxReads: 1, maxDiscovery: 0 },
        broken: { maxReads: -1, maxDiscovery: 0 },
      },
    });
    assertAllowed(ledger.admit(read('turn-1')));
    assertDenied(ledger.admit(read('turn-1')), 'read_budget_exhausted');

    const unknownRead = ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'remote_read' });
    assertDenied(unknownRead, 'turn_on_hold');
    assert.equal(unknownRead.limits, null);
    assert.equal(unknownRead.counts.refused, 2);

    const unknownDisc = ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'discovery' });
    assertDenied(unknownDisc, 'turn_on_hold');
    assert.equal(unknownDisc.limits, null);
    assert.equal(unknownDisc.counts.refused, 3);

    const brokenRead = ledger.admit({ turnId: 'turn-1', role: 'broken', kind: 'remote_read' });
    assertDenied(brokenRead, 'turn_on_hold');
    assert.equal(brokenRead.limits, null);
    assert.equal(brokenRead.counts.refused, 4);

    assert.deepEqual(ledger.snapshot('turn-1').limits, { maxReads: 1, maxDiscovery: 0 });
    assert.equal(ledger.snapshot('turn-1').counts.remoteReads, 1);
    assert.equal(ledger.snapshot('turn-1').counts.discovery, 0);

    const unknownLocal = ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'local' });
    assertDenied(unknownLocal, 'invalid_limits');
    assert.equal(unknownLocal.limits, null);
    assert.equal(unknownLocal.counts.refused, 5);

    const badShape = ledger.admit(read('turn-1', { pageKey: '' }));
    assertDenied(badShape, 'invalid_request');
    assert.equal(badShape.limits, null);
    assert.equal(badShape.counts.refused, 6);

    const badDiscoveryKey = ledger.admit(discover('turn-1', { discoveryKey: '  ' }));
    assertDenied(badDiscoveryKey, 'invalid_request');
    assert.equal(badDiscoveryKey.limits, null);
    assert.equal(badDiscoveryKey.counts.refused, 7);

    const unknownKind = ledger.admit({
      turnId: 'turn-1',
      role: 'researcher',
      kind: 'remote_write',
    });
    assertDenied(unknownKind, 'invalid_request');
    assert.equal(unknownKind.limits, null);
    assert.equal(unknownKind.counts.refused, 8);

    const blankRole = ledger.admit({ turnId: 'turn-1', role: ' ', kind: 'remote_read' });
    assertDenied(blankRole, 'invalid_request');
    assert.equal(blankRole.limits, null);
    assert.equal(blankRole.counts.refused, 9);

    assert.deepEqual(ledger.snapshot('turn-1').limits, { maxReads: 1, maxDiscovery: 0 });
    assert.equal(ledger.snapshot('turn-1').counts.refused, 9);

    assertAllowed(ledger.admit({ turnId: 'turn-1', role: 'researcher', kind: 'local' }));
  });

  it('does not hold the turn on invalid_limits', () => {
    const ledger = ledgerWith(1, 0);
    assertDenied(
      ledger.admit({ turnId: 'turn-1', role: 'unknown', kind: 'remote_read' }),
      'invalid_limits',
    );
    assertAllowed(ledger.admit(read('turn-1')));
    assert.equal(ledger.snapshot('turn-1').counts.refused, 1);
  });
});

describe('turn read budget: purity', () => {
  it('never stores a payload field', () => {
    const ledger = ledgerWith(2, 2);
    const secret = 'payload-text-that-must-not-be-kept';
    const request = {
      ...read('turn-1', { pageKey: 'p1', invocationId: 'inv-1', nested: true }),
      payload: secret,
      arguments: { query: secret },
      result: [secret],
    };
    const allowed = ledger.admit(request);
    assertAllowed(allowed);
    ledger.admit({ ...discover('turn-1', { discoveryKey: 'd1' }), payload: secret });
    const denied = ledger.admit({ ...request, pageKey: 'p1' });
    assertDenied(denied, 'repeated_page');

    const snap = ledger.snapshot('turn-1');
    assert.deepEqual(Object.keys(snap).sort(), ['counts', 'limits']);
    assert.equal(JSON.stringify(snap).includes(secret), false);
    assert.equal(JSON.stringify([allowed, denied]).includes(secret), false);
  });

  it('does not mutate its inputs', () => {
    const config = Object.freeze({
      limitsByRole: Object.freeze({
        researcher: Object.freeze({ maxReads: 1, maxDiscovery: 1 }),
      }),
      defaultLimits: Object.freeze({ maxReads: 0, maxDiscovery: 0 }),
    });
    const before = JSON.stringify(config);
    const ledger = createTurnReadBudget(config);

    const requests = [
      read('turn-1', { pageKey: 'p1', nested: true, invocationId: 'inv-1' }),
      read('turn-1', { pageKey: 'p1' }),
      discover('turn-1', { discoveryKey: 'd1' }),
      { turnId: 'turn-1', role: 'researcher', kind: 'local' },
      { turnId: 'turn-1', kind: 'remote_read' },
    ];
    for (const request of requests) {
      const copy = JSON.stringify(request);
      ledger.admit(Object.freeze(request));
      assert.equal(JSON.stringify(request), copy);
    }
    assert.equal(JSON.stringify(config), before);
  });

  it('copies limits, so later edits to the config or a decision change nothing', () => {
    const config = { limitsByRole: { researcher: { maxReads: 1, maxDiscovery: 0 } } };
    const ledger = createTurnReadBudget(config);
    config.limitsByRole.researcher.maxReads = 100;

    const first = ledger.admit(read('turn-1'));
    assertAllowed(first);
    first.limits.maxReads = 100;
    first.counts.remoteReads = 0;
    first.actions.write = true;

    const second = ledger.admit(read('turn-1'));
    assertDenied(second, 'read_budget_exhausted');
    assert.deepEqual(second.limits, { maxReads: 1, maxDiscovery: 0 });
    assert.equal(ledger.snapshot('turn-1').counts.remoteReads, 1);
  });

  it('returns zero counts and null limits for an unknown turn', () => {
    const ledger = ledgerWith(1, 1);
    assert.deepEqual(ledger.snapshot('never-seen'), {
      counts: { remoteReads: 0, discovery: 0, nestedReads: 0, invocations: 0, refused: 0 },
      limits: null,
    });
    ledger.endTurn('never-seen');
  });
});

describe('turn read budget: releaseRepeatKey', () => {
  it('releases pageKey and discoveryKey without refunding slots or clearing holds', () => {
    const ledger = ledgerWith(2, 2);

    assertAllowed(ledger.admit(read('turn-rel', { pageKey: 'p1' })));
    ledger.releaseRepeatKey('turn-rel', { pageKey: 'p1' });
    // Retry is charged as slot 2 rather than refused as repeated_page.
    const retryRead = ledger.admit(read('turn-rel', { pageKey: 'p1' }));
    assertAllowed(retryRead);
    assert.equal(retryRead.counts.remoteReads, 2);

    assertAllowed(ledger.admit(discover('turn-rel', { discoveryKey: 'd1' })));
    ledger.releaseRepeatKey('turn-rel', { discoveryKey: 'd1' });
    const retryDisc = ledger.admit(discover('turn-rel', { discoveryKey: 'd1' }));
    assertAllowed(retryDisc);
    assert.equal(retryDisc.counts.discovery, 2);

    // Exhaustion still holds the turn, and releaseRepeatKey does not clear the hold.
    assertDenied(ledger.admit(read('turn-rel', { pageKey: 'p2' })), 'read_budget_exhausted');
    ledger.releaseRepeatKey('turn-rel', { pageKey: 'p1', discoveryKey: 'd1' });
    assertDenied(ledger.admit(read('turn-rel', { pageKey: 'p1' })), 'turn_on_hold');
    assert.equal(ledger.snapshot('turn-rel').counts.remoteReads, 2);
    assert.equal(ledger.snapshot('turn-rel').counts.discovery, 2);

    // Unknown turn or invalid input is a safe no-op.
    ledger.releaseRepeatKey('missing-turn', { pageKey: 'p1' });
    ledger.releaseRepeatKey('', { pageKey: 'p1' });
    ledger.releaseRepeatKey('turn-rel', null);
    ledger.releaseRepeatKey('turn-rel', []);
  });
});
