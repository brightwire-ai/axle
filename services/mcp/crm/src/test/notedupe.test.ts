/** Per-thread note dedupe (support 09180b97). Run: npm run build && npm test */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEDUPE_WINDOW_MS,
  findRecentDuplicate,
  noteKeyFilter,
  threadKeyFromTitle,
} from '../notedupe.js';

test('thread key is read only from a trailing bracket with safe characters', () => {
  assert.equal(
    threadKeyFromTitle('2026-10-20 Correspondence with Acme [AAMkAGI2Tg]'),
    'AAMkAGI2Tg',
  );
  assert.equal(threadKeyFromTitle('2026-10-20 Topic [abc_12-XY]  '), 'abc_12-XY');
  assert.equal(threadKeyFromTitle('2026-10-20 Topic [abc] trailing words'), null, 'not at the end');
  assert.equal(threadKeyFromTitle('2026-10-20 Topic [ab]'), null, 'too short');
  assert.equal(threadKeyFromTitle('2026-10-20 Topic [abc"def]'), null, 'quote refused');
  assert.equal(threadKeyFromTitle('no key here'), null);
  assert.equal(threadKeyFromTitle(undefined), null);
});

test('filter names the bracketed key', () => {
  assert.equal(noteKeyFilter('AAMkAGI2Tg'), 'title[like]:"%[AAMkAGI2Tg]%"');
});

test('a same-key note from the last 24 h is a duplicate; older or other keys are not', () => {
  const now = Date.parse('2026-10-20T08:00:00Z');
  const notes = [
    { id: 'old', title: '2026-10-18 Topic [KEY123]', createdAt: '2026-10-18T07:40:00Z' },
    { id: 'other', title: '2026-10-20 Topic [OTHER9]', createdAt: '2026-10-20T07:41:00Z' },
    { id: 'today', title: '2026-10-20 Topic [KEY123]', createdAt: '2026-10-20T07:40:00Z' },
    {
      id: 'earlier-today',
      title: '2026-10-20 Topic again [KEY123]',
      createdAt: '2026-10-20T01:00:00Z',
    },
  ];
  assert.equal(findRecentDuplicate(notes, 'KEY123', now)?.id, 'today');
  assert.equal(findRecentDuplicate(notes, 'NOPE00', now), null);
  assert.equal(
    findRecentDuplicate(
      [{ id: 'old', title: '2026-10-18 Topic [KEY123]', createdAt: '2026-10-18T07:40:00Z' }],
      'KEY123',
      now,
    ),
    null,
    'older than the window',
  );
  assert.equal(
    findRecentDuplicate([{ id: 'x', title: 'T [KEY123]', createdAt: 'garbage' }], 'KEY123', now),
    null,
  );
  assert.equal(findRecentDuplicate([], 'KEY123', now, DEDUPE_WINDOW_MS), null);
});
