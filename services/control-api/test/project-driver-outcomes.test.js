import assert from 'node:assert/strict';
import { test } from 'node:test';
import { driverOutcome } from '../src/project-driver-outcomes.js';

const now = () => Date.parse('2026-11-20T03:00:00Z');
function fixture(kind, extra = {}) {
  return {
    row: {
      next_action: 'Inspect the active job result and its checks.',
      evidence: { kind, id: 'e1' },
    },
    card: {
      id: 'c1',
      name: 'Ordinary card',
      createdAt: '2026-11-19T00:00:00Z',
      _board: { id: 'b1', name: 'Hub' },
    },
    cards: [],
    gateway: async () => ({ comments: [] }),
    pool: null,
    slug: 'hub',
    trusted: new Set(['casey']),
    now,
    decider: 'casey',
    excludedScopeTerms: ['EC', 'Tenant D'],
    ...extra,
  };
}
test('future triage promises and stale updatedAt cannot satisfy liveness', async () => {
  const input = fixture('recent_card');
  input.card.updatedAt = new Date(now()).toISOString();
  assert.equal(await driverOutcome(input), 'card-is-not-new');
  input.row.evidence = null;
  assert.equal(await driverOutcome(input), 'outcome-evidence-missing');
});
test('substantive trusted fresh card comment qualifies, bookkeeping/stale/foreign do not', async () => {
  const input = fixture('progress');
  const comment = {
    id: 'e1',
    by: 'casey',
    createdAt: '2026-11-20T02:45:00Z',
    text: '## REPORT\nDispatched card-bound runner 123 with the approved scope.',
  };
  input.gateway = async () => ({ comments: [comment] });
  assert.equal(await driverOutcome(input), null);
  for (const change of [
    { text: '## SWEEP DRIVER\nMain triages next pass.' },
    {
      text: '## SWEEP DRIVER\n## REPORT\nMain will triage this bookkeeping entry on the next pass.',
    },
    { createdAt: '2026-11-20T02:29:59Z' },
    { by: 'stranger' },
    { createdAt: '2026-11-20T03:01:00Z' },
  ]) {
    input.gateway = async () => ({ comments: [{ ...comment, ...change }] });
    assert.ok(await driverOutcome(input));
  }
});
test('question must point to an actual specific Casey ask, not a generic hold', async () => {
  const input = fixture('question');
  const c = {
    id: 'e1',
    by: 'casey',
    createdAt: '2026-11-01T00:00:00Z',
    text: '## SWEEP DRIVER\n## QUESTION\nCasey: which GitHub App id is approved for Tenant A? Saved origin thread abc.',
  };
  input.gateway = async () => ({ comments: [c] });
  assert.equal(await driverOutcome(input), null);
  for (const text of [
    '## SWEEP DRIVER\nAsk Casey next pass?',
    '## QUESTION\nNeeds Casey',
    '## QUESTION\nWhich id?',
  ]) {
    input.gateway = async () => ({ comments: [{ ...c, text }] });
    assert.equal(await driverOutcome(input), 'specific-decider-question-missing');
  }
});
test('active runner must be live and bound to this card; source failure fails closed', async () => {
  const input = fixture('runner');
  let seen;
  input.pool = {
    query: async (sql, params) => {
      seen = { sql, params };
      return { rows: [{ id: 'e1' }] };
    },
  };
  assert.equal(await driverOutcome(input), null);
  assert.deepEqual(seen.params, ['e1', 'c1', 'hub']);
  assert.match(seen.sql, /card_id = \$2/);
  assert.match(seen.sql, /timeout_seconds/);
  assert.match(seen.sql, /queued.*running/);
  input.pool.query = async () => ({ rows: [] });
  assert.equal(await driverOutcome(input), 'runner-not-live-for-this-card');
  input.pool.query = async () => {
    throw new Error('db');
  };
  assert.equal(await driverOutcome(input), 'active-runner-source-unavailable');
});
test('only actual excluded scope can use external hold; EPIC needs an open child', async () => {
  const input = fixture('external_hold');
  assert.equal(await driverOutcome(input), 'external-hold-not-excluded-scope');
  input.card.name = 'EC-CUTOVER: external owner';
  assert.equal(await driverOutcome(input), null);
  input.row.evidence.kind = 'tracker';
  input.card.name = 'EPIC: work';
  input.card.state = { card: 'EPIC' };
  assert.equal(await driverOutcome(input), 'tracker-has-no-open-children');
  input.cards = [
    { id: 'child', state: { parent: 'EPIC' }, list: 'In Progress', _board: { id: 'b1' } },
  ];
  assert.equal(await driverOutcome(input), null);
  input.cards[0].list = 'Done';
  assert.equal(await driverOutcome(input), 'tracker-has-no-open-children');
});
test('driver core merge intent is rejected even with otherwise valid evidence', async () => {
  const input = fixture('recent_card');
  input.card.createdAt = '2026-11-20T02:59:00Z';
  input.row.next_action = 'driver merges green class a/b/core PRs each pass';
  assert.equal(await driverOutcome(input), 'core-merge-intent-forbidden');
  input.row.next_action = 'driver merges green class a/b PRs each pass';
  assert.equal(await driverOutcome(input), null);
});
test('evidence read errors and missing comments fail closed', async () => {
  const input = fixture('progress');
  input.gateway = async () => {
    throw new Error('unavailable');
  };
  assert.equal(await driverOutcome(input), 'card-evidence-unavailable');
  input.gateway = async () => ({ comments: [] });
  assert.equal(await driverOutcome(input), 'outcome-comment-unverified');
});

test('seat directive proof requires a live card-bound run-subagent, not an uncorrelated run-turn', async () => {
  const input = fixture('directive');
  let sql;
  input.pool = {
    query: async (q, args) => {
      sql = q;
      assert.deepEqual(args, ['e1', 'c1', 'hub']);
      return { rows: [{ id: 'e1' }] };
    },
  };
  assert.equal(await driverOutcome(input), null);
  assert.match(sql, /type = 'run-subagent'/);
  assert.match(sql, /params->>'cardId' = \$2/);
  assert.match(sql, /timeoutSeconds/);
  input.pool.query = async () => ({ rows: [] });
  assert.equal(await driverOutcome(input), 'directive-not-live-for-this-card');
});

test('excluded-scope terms are literal policy input; no built-in customer exceptions', async () => {
  const input = fixture('external_hold');
  input.card.name = 'EC-CUTOVER';
  input.excludedScopeTerms = [];
  assert.equal(await driverOutcome(input), 'external-hold-not-excluded-scope');
  input.excludedScopeTerms = ['.*'];
  assert.equal(await driverOutcome(input), 'external-hold-not-excluded-scope');
  input.excludedScopeTerms = ['EC'];
  assert.equal(await driverOutcome(input), null);
});

test('controller intent requires an actual trusted comment and verified delivery', async () => {
  const input = fixture('question_intent');
  const comment = { id: 'e1', by: 'casey', text: 'explicit controller intent' };
  input.gateway = async () => ({ comments: [comment] });
  assert.equal(await driverOutcome(input), 'controller-question-delivery-unavailable');
  input.run = { postId: 'routine:current' };
  let status = 'question_delivery_pending';
  input.questions = {
    evidence: async (args) => {
      assert.equal(args.comment, comment);
      assert.equal(args.run, input.run);
      return status;
    },
  };
  assert.equal(await driverOutcome(input), 'question_delivery_pending');
  status = 'question_delivery_uncertain';
  assert.equal(await driverOutcome(input), status);
  status = null;
  assert.equal(await driverOutcome(input), null);
  comment.by = 'stranger';
  assert.equal(await driverOutcome(input), 'outcome-comment-unverified');
});
