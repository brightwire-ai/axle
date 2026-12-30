import assert from 'node:assert/strict';
import { test } from 'node:test';
import { input } from '../generate.js';

test('image input keeps defaults, optional fields, strict keys, and error issues', () => {
  assert.deepEqual(input.parse({ prompt: 'a still' }), { prompt: 'a still', format: 'png' });
  assert.equal(input.parse({ prompt: 'a still', format: 'jpeg', aspect: '1:1' }).aspect, '1:1');
  const extra = input.safeParse({ prompt: 'a still', style: 'photo' });
  assert.equal(extra.success, false);
  assert.ok(extra.error.issues.length > 0);
  assert.equal(typeof extra.error.issues[0]?.message, 'string');
  assert.equal(input.safeParse({ prompt: '' }).success, false);
});
