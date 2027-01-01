import assert from 'node:assert/strict';
import test from 'node:test';
import { searchShapesSchema } from '../server.js';

test('drawio search schema fills defaults and reports invalid optional limits', () => {
  assert.deepEqual(searchShapesSchema.parse({}), { query: '', limit: 8 });
  assert.deepEqual(searchShapesSchema.parse({ query: 'database' }), {
    query: 'database',
    limit: 8,
  });
  const bad = searchShapesSchema.safeParse({ limit: 0 });
  assert.equal(bad.success, false);
  assert.ok(bad.error.issues.length > 0);
  assert.equal(typeof bad.error.issues[0]?.message, 'string');
});
