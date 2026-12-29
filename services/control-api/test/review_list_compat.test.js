import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  collectReviewCards,
  HUMAN_ONLY_GATE_LABELS,
  isHumanOnlyGate,
  isNeedsAdminLabel,
  isReviewStateStatus,
  NEEDS_ADMIN_LABEL,
  NEEDS_ADMIN_LABELS,
  NEEDS_HUMAN_LABEL,
  normalizeListName,
  REVIEW_LIST_CANONICAL,
  REVIEW_LIST_LEGACY,
  REVIEW_LIST_NAMES,
  resolveReviewLists,
  reviewListKind,
  reviewListMigrationPlan,
} from '../src/review-list-compat.js';

const BACKLOG = { id: 'l-backlog', name: 'Backlog' };
const HUMAN = { id: 'l-human', name: 'Human Review' };
const ADMIN = { id: 'l-admin', name: 'Admin Review' };
const DONE = { id: 'l-done', name: 'Done' };

test('constants name the canonical and legacy review lists only', () => {
  assert.equal(REVIEW_LIST_CANONICAL, 'Admin Review');
  assert.equal(REVIEW_LIST_LEGACY, 'Human Review');
  assert.deepEqual([...REVIEW_LIST_NAMES], ['Admin Review', 'Human Review']);
  assert.ok(Object.isFrozen(REVIEW_LIST_NAMES));
});

test('normalizeListName trims, collapses whitespace, and lowercases', () => {
  assert.equal(normalizeListName('  Admin \t  Review '), 'admin review');
  assert.equal(normalizeListName('HUMAN REVIEW'), 'human review');
});

test('normalizeListName returns an empty string for non-strings', () => {
  for (const value of [null, undefined, 0, 42, true, {}, [], ['Admin Review'], Symbol('x')]) {
    assert.equal(normalizeListName(value), '');
  }
});

test('reviewListKind matches case and whitespace variants', () => {
  assert.equal(reviewListKind('Admin Review'), 'admin');
  assert.equal(reviewListKind('  admin   review '), 'admin');
  assert.equal(reviewListKind('Human Review'), 'legacy');
  assert.equal(reviewListKind('HUMAN\treview'), 'legacy');
});

test('reviewListKind does not match the decision list names or other names', () => {
  for (const name of ['Needs Admin', 'Needs Human', 'Review', 'Admin Reviews', '', null, 7]) {
    assert.equal(reviewListKind(name), null);
  }
  const resolution = resolveReviewLists([
    { id: 'a', name: 'Needs Admin' },
    { id: 'b', name: 'Needs Human' },
  ]);
  assert.deepEqual(resolution, { state: 'none', lists: [], canonicalId: null });
});

test('legacy board resolves to legacy and plans a rename in place', () => {
  const lists = [BACKLOG, HUMAN, DONE];
  assert.deepEqual(resolveReviewLists(lists), {
    state: 'legacy',
    lists: [{ id: 'l-human', name: 'Human Review', kind: 'legacy' }],
    canonicalId: null,
  });
  assert.deepEqual(reviewListMigrationPlan(lists), {
    state: 'legacy',
    action: 'rename-in-place',
    keepIds: ['l-human'],
  });
});

test('new board resolves to admin and plans no action', () => {
  const lists = [BACKLOG, ADMIN, DONE];
  assert.deepEqual(resolveReviewLists(lists), {
    state: 'admin',
    lists: [{ id: 'l-admin', name: 'Admin Review', kind: 'admin' }],
    canonicalId: 'l-admin',
  });
  assert.deepEqual(reviewListMigrationPlan(lists), {
    state: 'admin',
    action: 'none',
    keepIds: ['l-admin'],
  });
});

test('mixed board reports both lists and holds', () => {
  const lists = [BACKLOG, HUMAN, ADMIN, DONE];
  assert.deepEqual(resolveReviewLists(lists), {
    state: 'mixed',
    lists: [
      { id: 'l-human', name: 'Human Review', kind: 'legacy' },
      { id: 'l-admin', name: 'Admin Review', kind: 'admin' },
    ],
    canonicalId: 'l-admin',
  });
  assert.deepEqual(reviewListMigrationPlan(lists), {
    state: 'mixed',
    action: 'hold-mixed',
    keepIds: ['l-human', 'l-admin'],
  });
});

test('board without a review list resolves to none and plans missing', () => {
  const lists = [BACKLOG, DONE];
  assert.deepEqual(resolveReviewLists(lists), { state: 'none', lists: [], canonicalId: null });
  assert.deepEqual(reviewListMigrationPlan(lists), {
    state: 'none',
    action: 'missing',
    keepIds: [],
  });
});

test('non-array lists are treated as empty', () => {
  for (const lists of [null, undefined, 'Admin Review', { id: 1, name: 'Admin Review' }, 5]) {
    assert.deepEqual(resolveReviewLists(lists), { state: 'none', lists: [], canonicalId: null });
    assert.deepEqual(reviewListMigrationPlan(lists), {
      state: 'none',
      action: 'missing',
      keepIds: [],
    });
  }
  assert.deepEqual(resolveReviewLists([ADMIN], { knownIds: null }).state, 'admin');
});

test('duplicate review list names resolve to mixed', () => {
  const twoAdmin = resolveReviewLists([ADMIN, { id: 'l-admin-2', name: 'admin review' }]);
  assert.equal(twoAdmin.state, 'mixed');
  assert.equal(twoAdmin.canonicalId, null);
  assert.deepEqual(
    twoAdmin.lists.map((l) => l.id),
    ['l-admin', 'l-admin-2'],
  );

  const twoLegacy = resolveReviewLists([HUMAN, { id: 'l-human-2', name: 'Human Review' }]);
  assert.equal(twoLegacy.state, 'mixed');
  assert.equal(twoLegacy.canonicalId, null);
  assert.equal(
    reviewListMigrationPlan([HUMAN, { id: 'l-human-2', name: 'Human Review' }]).action,
    'hold-mixed',
  );

  const twoLegacyOneAdmin = resolveReviewLists([
    HUMAN,
    { id: 'l-human-2', name: 'Human Review' },
    ADMIN,
  ]);
  assert.equal(twoLegacyOneAdmin.state, 'mixed');
  assert.equal(twoLegacyOneAdmin.canonicalId, 'l-admin');
});

test('case and whitespace variants resolve; names are returned as given', () => {
  const resolution = resolveReviewLists([{ id: 1, name: '  admin   review ' }]);
  assert.deepEqual(resolution, {
    state: 'admin',
    lists: [{ id: 1, name: '  admin   review ', kind: 'admin' }],
    canonicalId: 1,
  });
});

test('knownIds keeps a review list renamed to an unrelated name', () => {
  const lists = [BACKLOG, { id: 'l-human', name: 'Triage' }, ADMIN];
  const resolution = resolveReviewLists(lists, { knownIds: ['l-human'] });
  assert.deepEqual(resolution, {
    state: 'mixed',
    lists: [
      { id: 'l-human', name: 'Triage', kind: 'renamed' },
      { id: 'l-admin', name: 'Admin Review', kind: 'admin' },
    ],
    canonicalId: 'l-admin',
  });
});

test('knownIds matches across numeric and string ids', () => {
  const a = resolveReviewLists([{ id: 42, name: 'Triage' }], { knownIds: ['42'] });
  assert.deepEqual(a.lists, [{ id: 42, name: 'Triage', kind: 'renamed' }]);
  const b = resolveReviewLists([{ id: '42', name: 'Triage' }], { knownIds: [42] });
  assert.deepEqual(b.lists, [{ id: '42', name: 'Triage', kind: 'renamed' }]);
});

test('knownIds does not hide a list that matches by name', () => {
  const resolution = resolveReviewLists([BACKLOG, ADMIN], { knownIds: ['l-gone'] });
  assert.equal(resolution.state, 'admin');
  assert.equal(resolution.canonicalId, 'l-admin');

  const both = resolveReviewLists([BACKLOG, ADMIN], { knownIds: ['l-backlog'] });
  assert.equal(both.state, 'mixed');
  assert.deepEqual(
    both.lists.map((l) => [l.id, l.kind]),
    [
      ['l-backlog', 'renamed'],
      ['l-admin', 'admin'],
    ],
  );
});

test('a known id whose list still has a review name keeps the name kind', () => {
  const resolution = resolveReviewLists([HUMAN], { knownIds: ['l-human'] });
  assert.deepEqual(resolution.lists, [{ id: 'l-human', name: 'Human Review', kind: 'legacy' }]);
});

test('a single renamed known-id list reports legacy and plans a rename in place', () => {
  const lists = [BACKLOG, { id: 'l-human', name: 'Triage' }];
  const resolution = resolveReviewLists(lists, { knownIds: ['l-human'] });
  assert.deepEqual(resolution, {
    state: 'legacy',
    lists: [{ id: 'l-human', name: 'Triage', kind: 'renamed' }],
    canonicalId: null,
  });
  assert.deepEqual(reviewListMigrationPlan(lists, { knownIds: ['l-human'] }), {
    state: 'legacy',
    action: 'rename-in-place',
    keepIds: ['l-human'],
  });
});

test('entries without an id and non-object entries are ignored; order is preserved', () => {
  const lists = [
    { name: 'Admin Review' },
    { id: null, name: 'Admin Review' },
    { id: '', name: 'Human Review' },
    null,
    'Admin Review',
    7,
    ADMIN,
    BACKLOG,
    { id: 0, name: 'Human Review' },
  ];
  const resolution = resolveReviewLists(lists, { knownIds: [null, undefined, ''] });
  assert.deepEqual(resolution, {
    state: 'mixed',
    lists: [
      { id: 'l-admin', name: 'Admin Review', kind: 'admin' },
      { id: 0, name: 'Human Review', kind: 'legacy' },
    ],
    canonicalId: 'l-admin',
  });
});

test('cards across both lists are de-duplicated by card id', () => {
  const resolution = resolveReviewLists([HUMAN, ADMIN]);
  const first = { id: 7, listId: 'l-human', title: 'first' };
  const cards = [
    first,
    { id: 'c-2', listId: 'l-admin' },
    { id: '7', listId: 'l-admin', title: 'later copy' },
    { id: 7, listId: 'l-human', title: 'third copy' },
    { id: 'c-3', listId: 'l-backlog' },
  ];
  const out = collectReviewCards(cards, resolution);
  assert.equal(out.cards.length, 2);
  assert.equal(out.cards[0], first);
  assert.equal(out.cards[1], cards[1]);
  assert.equal(out.duplicates, 2);
  assert.deepEqual(out.byList, { 'l-human': 1, 'l-admin': 1 });
});

test('cards match by listId even when the list name differs', () => {
  const resolution = resolveReviewLists([HUMAN]);
  const cards = [{ id: 1, listId: 'l-human', list: 'Backlog' }];
  assert.deepEqual(collectReviewCards(cards, resolution).cards, cards);
});

test('cards match numeric and string list ids', () => {
  const resolution = resolveReviewLists([{ id: 12, name: 'Admin Review' }]);
  const out = collectReviewCards(
    [
      { id: 'a', listId: '12' },
      { id: 'b', listId: 12 },
    ],
    resolution,
  );
  assert.equal(out.cards.length, 2);
  assert.deepEqual(out.byList, { 12: 2 });
});

test('a present non-review listId excludes the card even if the name matches', () => {
  const resolution = resolveReviewLists([HUMAN, ADMIN]);
  const cards = [
    { id: 1, listId: 'l-backlog', list: 'Admin Review' },
    { id: 2, listId: '', list: 'Human Review' },
    { id: 3, listId: 0, list: 'Human Review' },
  ];
  assert.deepEqual(collectReviewCards(cards, resolution), { cards: [], duplicates: 0, byList: {} });
});

test('name fallback applies only when listId is absent', () => {
  const resolution = resolveReviewLists([HUMAN, ADMIN]);
  const cards = [
    { id: 1, list: ' human  REVIEW ' },
    { id: 2, listId: null, list: 'Admin Review' },
    { id: 3, listId: undefined, list: 'Admin Review' },
    { id: 4, list: 'Backlog' },
    { id: 5 },
    { id: 6, list: { name: 'Admin Review' } },
  ];
  const out = collectReviewCards(cards, resolution);
  assert.deepEqual(
    out.cards.map((c) => c.id),
    [1, 2, 3],
  );
  assert.deepEqual(out.byList, { 'l-human': 1, 'l-admin': 2 });
});

test('name fallback matches the current name of a known-id renamed list', () => {
  const resolution = resolveReviewLists([{ id: 'l-human', name: 'Triage' }, BACKLOG], {
    knownIds: ['l-human'],
  });
  const out = collectReviewCards(
    [
      { id: 1, list: 'triage' },
      { id: 2, list: 'Human Review' },
      { id: 3, list: 'Backlog' },
    ],
    resolution,
  );
  assert.deepEqual(
    out.cards.map((c) => c.id),
    [1],
  );
  assert.deepEqual(out.byList, { 'l-human': 1 });
});

test('a renamed list with a blank name never matches cards by name', () => {
  const resolution = resolveReviewLists([{ id: 'l-x', name: '  ' }], { knownIds: ['l-x'] });
  const out = collectReviewCards(
    [{ id: 1 }, { id: 2, list: '' }, { id: 3, listId: 'l-x' }],
    resolution,
  );
  assert.deepEqual(
    out.cards.map((c) => c.id),
    [3],
  );
});

test('returned cards are the same object references', () => {
  const resolution = resolveReviewLists([ADMIN]);
  const cards = [
    { id: 1, listId: 'l-admin', nested: { a: 1 } },
    { id: 2, list: 'Admin Review' },
  ];
  const out = collectReviewCards(cards, resolution);
  assert.equal(out.cards.length, 2);
  assert.equal(out.cards[0], cards[0]);
  assert.equal(out.cards[1], cards[1]);
  assert.notEqual(out.cards, cards);
});

test('byList counts de-duplicated cards per resolved list id', () => {
  const resolution = resolveReviewLists([HUMAN, ADMIN]);
  const cards = [
    { id: 1, listId: 'l-human' },
    { id: 2, listId: 'l-human' },
    { id: 3, listId: 'l-admin' },
    { id: 4, list: 'Admin Review' },
    { id: 1, listId: 'l-admin' },
    { id: 5, listId: 'l-admin' },
    { id: 9, listId: 'l-done' },
  ];
  const out = collectReviewCards(cards, resolution);
  assert.deepEqual(out.byList, { 'l-human': 2, 'l-admin': 3 });
  assert.equal(out.duplicates, 1);
  assert.equal(out.cards.length, 5);
  assert.equal(
    Object.values(out.byList).reduce((a, b) => a + b, 0),
    out.cards.length,
  );
});

test('cards without an id are kept and never merged; non-object cards are ignored', () => {
  const resolution = resolveReviewLists([ADMIN]);
  const cards = [{ listId: 'l-admin' }, { id: null, listId: 'l-admin' }, null, 'card', 3];
  const out = collectReviewCards(cards, resolution);
  assert.equal(out.cards.length, 2);
  assert.equal(out.duplicates, 0);
  assert.deepEqual(out.byList, { 'l-admin': 2 });
});

test('non-array cards and missing resolutions yield an empty result', () => {
  const resolution = resolveReviewLists([ADMIN]);
  for (const cards of [null, undefined, 'x', { id: 1, listId: 'l-admin' }, 3]) {
    assert.deepEqual(collectReviewCards(cards, resolution), {
      cards: [],
      duplicates: 0,
      byList: {},
    });
  }
  for (const bad of [null, undefined, {}, { lists: 'x' }, 'x']) {
    assert.deepEqual(
      collectReviewCards([{ id: 1, listId: 'l-admin', list: 'Admin Review' }], bad),
      {
        cards: [],
        duplicates: 0,
        byList: {},
      },
    );
  }
});

test('reviewListMigrationPlan is deterministic across calls', () => {
  const fixtures = [
    [[BACKLOG, HUMAN], {}],
    [[ADMIN], {}],
    [[HUMAN, ADMIN, DONE], {}],
    [[BACKLOG], {}],
    [[{ id: 5, name: 'Triage' }, ADMIN], { knownIds: ['5'] }],
  ];
  for (const [lists, opts] of fixtures) {
    const first = reviewListMigrationPlan(lists, opts);
    const second = reviewListMigrationPlan(lists, opts);
    assert.deepEqual(second, first);
    assert.notEqual(second, first);
    assert.notEqual(second.keepIds, first.keepIds);
  }
});

test('inputs are not mutated by any function', () => {
  const lists = [BACKLOG, HUMAN, { id: 9, name: 'Triage' }, ADMIN, { name: 'Admin Review' }, null];
  const opts = { knownIds: ['9', 12] };
  const cards = [
    { id: 1, listId: 'l-human', labels: ['a'] },
    { id: '1', listId: 'l-admin' },
    { id: 2, list: 'Admin Review' },
    { id: 3, listId: 'l-backlog', list: 'Human Review' },
    null,
  ];
  const listsBefore = structuredClone(lists);
  const optsBefore = structuredClone(opts);
  const cardsBefore = structuredClone(cards);

  normalizeListName(lists[1].name);
  reviewListKind(lists[1].name);
  const resolution = resolveReviewLists(lists, opts);
  reviewListMigrationPlan(lists, opts);
  assert.deepEqual(lists, listsBefore);
  assert.deepEqual(opts, optsBefore);

  const resolutionBefore = structuredClone(resolution);
  collectReviewCards(cards, resolution);
  assert.deepEqual(cards, cardsBefore);
  assert.deepEqual(resolution, resolutionBefore);
  assert.deepEqual(lists, listsBefore);
});

test('label and review-state helpers recognize canonical and legacy values', () => {
  assert.equal(NEEDS_ADMIN_LABEL, 'needs-admin');
  assert.equal(NEEDS_HUMAN_LABEL, 'needs-human');
  assert.deepEqual([...NEEDS_ADMIN_LABELS], ['needs-admin', 'needs-human']);
  assert.ok(HUMAN_ONLY_GATE_LABELS.includes('human-only'));
  assert.ok(HUMAN_ONLY_GATE_LABELS.includes('site-publish'));

  for (const label of [
    'needs-admin',
    'needs-human',
    'Needs Admin',
    '  NEEDS   HUMAN ',
    { name: 'needs-admin' },
  ]) {
    assert.equal(isNeedsAdminLabel(label), true);
  }
  for (const label of ['admin-review', 'human-only', 'blocked', '', null, 42]) {
    assert.equal(isNeedsAdminLabel(label), false);
  }

  for (const status of [
    'admin-review',
    'human-review',
    'needs-admin',
    'needs-human',
    'human',
    'Needs Admin',
    'Needs Human',
  ]) {
    assert.equal(isReviewStateStatus(status), true);
  }
  for (const status of ['in-progress', 'qa', 'done', 'blocked', '', null]) {
    assert.equal(isReviewStateStatus(status), false);
  }
});

test('isHumanOnlyGate detects explicit human-only markers and excludes routine admin review', () => {
  assert.equal(isHumanOnlyGate({ state: { owner_type: 'human' } }), true);
  assert.equal(isHumanOnlyGate({ state: { approval: 'human-only' } }), true);
  assert.equal(isHumanOnlyGate({ labels: ['human-only'] }), true);
  assert.equal(isHumanOnlyGate({ labels: ['protected'] }), true);
  assert.equal(isHumanOnlyGate({ labels: ['core-approval'] }), true);
  assert.equal(isHumanOnlyGate({ labels: ['hard-limit'] }), true);
  assert.equal(isHumanOnlyGate({ labels: ['site-publish'] }), true);
  assert.equal(
    isHumanOnlyGate(
      { labels: ['needs-admin'] },
      { status: 'admin-review', owner_type: 'persona' },
    ),
    false,
  );
  assert.equal(
    isHumanOnlyGate(
      { labels: ['needs-human'] },
      { status: 'human-review', owner_type: 'assistant' },
    ),
    false,
  );
});
