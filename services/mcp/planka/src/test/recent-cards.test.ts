/**
 * planka_board_summary withComments reads comments for the most recently updated cards (F30).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recentCards } from '../summary.js';

test('recentCards: newest updatedAt first, capped, missing dates last in original order', () => {
  const cards = [
    { id: 'a', updatedAt: '2026-12-01T00:00:00.000Z' },
    { id: 'b', updatedAt: null },
    { id: 'c', updatedAt: '2026-12-03T18:22:28.788Z' },
    { id: 'd', updatedAt: 'not a date' },
    { id: 'e', updatedAt: '2026-12-02T00:00:00.000Z' },
  ];
  assert.deepEqual(
    recentCards(cards, 10).map((c) => c.id),
    ['c', 'e', 'a', 'b', 'd'],
  );
  assert.deepEqual(
    recentCards(cards, 2).map((c) => c.id),
    ['c', 'e'],
  );
  assert.deepEqual(recentCards(cards, 0), []);
  assert.equal(cards[0]?.id, 'a', 'input order is not changed');
});

test('recentCards: a card past the first 60 in list order is still read when it changed last', () => {
  const cards = Array.from({ length: 126 }, (_, i) => ({
    id: `k${i}`,
    updatedAt: new Date(Date.UTC(2026, 10, 1) + i * 1000).toISOString(),
  }));
  const last = cards[125];
  const early = cards[3];
  assert.ok(last && early);
  last.updatedAt = '2026-12-03T18:22:28.788Z';
  early.updatedAt = '2020-01-01T00:00:00.000Z';
  const picked = recentCards(cards, 60).map((c) => c.id);
  assert.equal(picked.length, 60);
  assert.equal(picked[0], 'k125');
  assert.ok(!picked.includes('k3'));
});
