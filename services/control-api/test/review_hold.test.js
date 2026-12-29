import assert from 'node:assert/strict';
import { test } from 'node:test';

import { reviewDisposition, reviewTarget, workingListFor } from '../src/review-hold.js';

test('reviewDisposition and reviewTarget recognize canonical and legacy review statuses', () => {
  for (const status of [
    'admin-review',
    'needs-admin',
    'Needs Admin',
    'Needs Human',
    'needs-human',
    'human-review',
    'human',
  ]) {
    const card = { state: { status, owner_type: 'persona' }, labels: [] };
    assert.equal(reviewDisposition(card), 'human', `status ${status} holds on review list`);
    assert.equal(
      reviewTarget(card),
      'admin',
      `status ${status} without human-only gate targets admin`,
    );
  }
});

test('reviewDisposition and reviewTarget recognize canonical needs-admin and legacy needs-human labels', () => {
  for (const label of ['needs-admin', 'Needs Admin', 'needs-human', 'Needs Human']) {
    const card = { state: { status: 'in-progress', owner_type: 'persona' }, labels: [label] };
    assert.equal(reviewDisposition(card), 'human', `label ${label} holds on review list`);
    assert.equal(reviewTarget(card), 'admin', `label ${label} targets admin`);
  }
});

test('explicit human-only gates stay human-targeted and fail closed even without STATE', () => {
  const ownerHuman = { state: { status: 'admin-review', owner_type: 'human' }, labels: [] };
  assert.equal(reviewDisposition(ownerHuman), 'human');
  assert.equal(reviewTarget(ownerHuman), 'human');

  for (const label of ['human-only', 'protected', 'core-approval', 'hard-limit', 'site-publish']) {
    const withState = {
      state: { status: 'admin-review', owner_type: 'persona' },
      labels: ['needs-admin', label],
    };
    assert.equal(reviewDisposition(withState), 'human', `${label} holds`);
    assert.equal(reviewTarget(withState), 'human', `${label} stays human-only`);

    const withoutState = { state: null, labels: [label] };
    assert.equal(reviewDisposition(withoutState), 'human', `${label} fails closed without STATE`);
    assert.equal(reviewTarget(withoutState), 'human', `${label} targets human without STATE`);
  }
});

test('agent-owned or STATE-less cards without explicit gates return to their working list', () => {
  assert.equal(reviewDisposition({ state: null, labels: [] }), 'return');
  assert.equal(reviewTarget({ state: null, labels: [] }), 'return');
  assert.equal(reviewDisposition({ state: {}, labels: ['needs-admin'] }), 'return');
  assert.equal(
    reviewDisposition({ state: { status: 'qa', owner_type: 'persona' }, labels: [] }),
    'return',
  );
  assert.equal(workingListFor({ state: null }), 'Backlog');
  assert.equal(workingListFor({ state: { status: 'qa' } }), 'QA');
  assert.equal(workingListFor({ state: { status: 'in-progress' } }), 'In Progress');
  assert.equal(workingListFor({ state: { status: 'ready' } }), 'Ready');
  assert.equal(workingListFor({ state: { status: 'question' } }), 'Question');
});
