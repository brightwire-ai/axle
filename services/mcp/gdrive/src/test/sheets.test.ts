/** Pure Sheets helpers (GW06): A1 validation and area, value blocks, sheet-name quoting. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertValues, parseA1, quoteSheet } from '../sheets.js';

test('parseA1 accepts cells, blocks, open ranges and tab names, and computes the area of closed blocks', () => {
  assert.deepEqual(parseA1('Sheet1!A1:C10'), { range: 'Sheet1!A1:C10', area: 30 });
  assert.deepEqual(parseA1('A1'), { range: 'A1', area: 1 });
  assert.deepEqual(parseA1('B2:A1'), { range: 'B2:A1', area: 4 }, 'corners in either order');
  assert.deepEqual(parseA1("'Q3 plan'!B:B"), { range: "'Q3 plan'!B:B", area: null });
  assert.deepEqual(parseA1("'It''s'!A1:AA2"), { range: "'It''s'!A1:AA2", area: 54 });
  assert.deepEqual(parseA1('Plan!1:5'), { range: 'Plan!1:5', area: null });
  assert.deepEqual(parseA1('Budget'), { range: 'Budget', area: null });
});

test('parseA1 refuses anything that is not A1', () => {
  for (const bad of [
    '',
    'Plan!',
    'Plan!A1:',
    'A1/../x',
    'Plan!A0',
    'Plan!ABCD1',
    'x?y=1',
    'Plan!A1:B2:C3',
    'a'.repeat(201),
  ]) {
    assert.throws(() => parseA1(bad), /range/, JSON.stringify(bad).slice(0, 40));
  }
});

test('assertValues: rows of scalars within the cap', () => {
  assert.deepEqual(assertValues([['a', 1, true, null]], 10), [['a', 1, true, null]]);
  assert.throws(() => assertValues([], 10), /non-empty/);
  assert.throws(() => assertValues(['a'], 10), /array of cells/);
  assert.throws(() => assertValues([[1, 2], [3]], 2), /GDRIVE_MAX_CELLS/);
  assert.throws(() => assertValues([[Number.NaN]], 10), /finite/);
  assert.throws(() => assertValues([[{}]], 10), /string, number, boolean or null/);
});

test('quoteSheet quotes names with spaces or quotes', () => {
  assert.equal(quoteSheet('Plan'), 'Plan');
  assert.equal(quoteSheet('Q3 plan'), "'Q3 plan'");
  assert.equal(quoteSheet("It's"), "'It''s'");
});
