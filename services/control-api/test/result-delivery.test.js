// ADR-019: result delivery is off unless the deployment opts in. The control API
// writes result.delivery-issued before it issues the turn. Refusals are audited
// with the run, the card, and the reason. A busy session is deferred inside the
// 24-hour window.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deliverResultTurn,
  REFUSAL_ALREADY_MADE,
  REFUSAL_NO_SESSION,
  REFUSAL_WINDOW,
  RESULT_ISSUED,
  RESULT_REFUSED,
  RESULT_RULE,
  RESULT_WINDOW_MS,
  requesterSessionFromTurn,
  requesterSessionKey,
  resultDeliveryEnabled,
  withinResultWindow,
} from '../src/result-delivery.js';

const SESSION = 'agent:main:msteams:thread-1';
const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const RUN = {
  id: 'run-1943',
  slug: 'example',
  cardId: '15',
  agent: 'main',
  requesterSession: SESSION,
  dispatchedAt: new Date(NOW - 60_000).toISOString(),
  state: 'succeeded',
  reply: 'child reply',
};

function world() {
  const rows = new Map();
  const order = [];
  return {
    order,
    rows,
    ledger: {
      async get(runId) {
        return rows.get(runId) || null;
      },
      async save(row) {
        const prev = rows.get(row.runId) || {};
        const next = { ...prev, ...row };
        rows.set(row.runId, next);
        return next;
      },
    },
    audit: {
      append: async (row) => {
        order.push({ kind: 'audit', row });
      },
    },
    post: async (turn) => {
      order.push({ kind: 'post', turn });
      const prev = rows.get(turn.runId) || {};
      rows.set(turn.runId, { ...prev, status: 'delivered' });
    },
  };
}

function refusal(gate, reason) {
  return gate.order.filter(
    (step) =>
      step.kind === 'audit' && step.row.event === RESULT_REFUSED && step.row.data.reason === reason,
  );
}

test('result delivery is off by default and posts nothing', async () => {
  assert.equal(resultDeliveryEnabled({}), false);
  assert.equal(resultDeliveryEnabled({ RESULT_DELIVERY: '' }), false);
  assert.equal(resultDeliveryEnabled({ RESULT_DELIVERY: 'false' }), false);
  assert.equal(resultDeliveryEnabled({ RESULT_DELIVERY: 'true' }), true);

  const gate = world();
  const out = await deliverResultTurn({
    enabled: resultDeliveryEnabled({}),
    now: NOW,
    run: RUN,
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(out.posted, false);
  assert.equal(out.reason, 'disabled');
  assert.deepEqual(gate.order, []);
});

test('an opted-in run issues exactly one RESULT turn after result.delivery-issued', async () => {
  const gate = world();
  const out = await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: RUN,
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(out.posted, true);
  assert.deepEqual(
    gate.order.map((step) => step.kind),
    ['audit', 'post'],
  );
  const audit = gate.order[0].row;
  assert.equal(audit.event, RESULT_ISSUED);
  assert.equal(audit.subject, RUN.id);
  assert.deepEqual(audit.data, {
    runId: RUN.id,
    cardId: RUN.cardId,
    requesterSession: SESSION,
  });
  const turn = gate.order[1].turn;
  assert.equal(turn.rule, RESULT_RULE);
  assert.equal(turn.runId, RUN.id);
  assert.equal(turn.cardId, RUN.cardId);
  assert.equal(turn.sessionKey, SESSION);
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 1);
});

test('a second result attempt is refused as already-made and does not post', async () => {
  const gate = world();
  const first = await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: RUN,
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  const second = await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: RUN,
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(first.posted, true);
  assert.equal(second.posted, false);
  assert.equal(second.refused, true);
  assert.equal(second.reason, REFUSAL_ALREADY_MADE);
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 1);
  const refused = refusal(gate, REFUSAL_ALREADY_MADE);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].row.data.runId, RUN.id);
  assert.equal(refused[0].row.data.cardId, RUN.cardId);
  assert.equal(refused[0].row.event, RESULT_REFUSED);
});

test('a run with no requester session is refused and posts nothing', async () => {
  const gate = world();
  for (const requesterSession of ['', null, undefined, 'agent:other:msteams:thread-1']) {
    const id = `run-${String(requesterSession)}`;
    const out = await deliverResultTurn({
      enabled: true,
      now: NOW,
      run: { ...RUN, id, requesterSession },
      audit: gate.audit,
      post: gate.post,
      ledger: gate.ledger,
    });
    assert.equal(out.posted, false);
    assert.equal(out.reason, REFUSAL_NO_SESSION);
  }
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 0);
  const refused = refusal(gate, REFUSAL_NO_SESSION);
  assert.equal(refused.length, 4);
  for (const step of refused) {
    assert.equal(step.row.data.cardId, RUN.cardId);
    assert.equal(step.row.data.reason, REFUSAL_NO_SESSION);
    assert.ok(step.row.data.runId);
  }
});

test('a run older than 24 hours is refused and posts nothing', async () => {
  assert.equal(withinResultWindow(new Date(NOW - RESULT_WINDOW_MS), NOW), true);
  assert.equal(withinResultWindow(new Date(NOW - RESULT_WINDOW_MS - 1), NOW), false);

  const gate = world();
  const out = await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: { ...RUN, dispatchedAt: new Date(NOW - RESULT_WINDOW_MS - 1).toISOString() },
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(out.posted, false);
  assert.equal(out.reason, REFUSAL_WINDOW);
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 0);
  const refused = refusal(gate, REFUSAL_WINDOW);
  assert.equal(refused.length, 1);
  assert.equal(refused[0].row.data.runId, RUN.id);
  assert.equal(refused[0].row.data.cardId, RUN.cardId);
  assert.equal(refused[0].row.data.requesterSession, SESSION);
});

test('a busy requester session is deferred, then issued once it is idle inside the window', async () => {
  const gate = world();
  const deferred = await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: { ...RUN, inFlight: true },
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(deferred.posted, false);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.reason, 'in-flight');
  assert.deepEqual(gate.order, []);
  assert.equal(gate.rows.get(RUN.id).status, 'deferred');

  const later = NOW + 60 * 60 * 1000;
  const issued = await deliverResultTurn({
    enabled: true,
    now: later,
    run: { ...RUN, inFlight: false },
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(issued.posted, true);
  assert.equal(gate.order[0].row.event, RESULT_ISSUED);
  assert.equal(gate.order[1].kind, 'post');
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 1);
});

test('a deferred run past the window is refused and is not issued', async () => {
  const gate = world();
  await deliverResultTurn({
    enabled: true,
    now: NOW,
    run: { ...RUN, inFlight: true },
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  const out = await deliverResultTurn({
    enabled: true,
    now: NOW + RESULT_WINDOW_MS + 1,
    run: { ...RUN, inFlight: false, dispatchedAt: new Date(NOW).toISOString() },
    audit: gate.audit,
    post: gate.post,
    ledger: gate.ledger,
  });
  assert.equal(out.posted, false);
  assert.equal(out.reason, REFUSAL_WINDOW);
  assert.equal(gate.order.filter((step) => step.kind === 'post').length, 0);
  assert.equal(refusal(gate, REFUSAL_WINDOW).length, 1);
});

test('a turn binding stores a session only for the granted persona', () => {
  const header = `v1;via=channel;persona=main;turn=t1;msg=m1;exp=1800000000000;session=${SESSION}`;
  assert.equal(requesterSessionFromTurn(header, 'main'), SESSION);
  assert.equal(requesterSessionFromTurn(header, 'engineering'), '');
  assert.equal(
    requesterSessionFromTurn('v1;via=channel;persona=main;turn=t1;msg=m1;exp=1', 'main'),
    '',
  );
  assert.equal(requesterSessionKey('agent:main:card:15', 'main'), 'agent:main:card:15');
  assert.equal(requesterSessionKey('not-a-session', 'main'), '');
});
