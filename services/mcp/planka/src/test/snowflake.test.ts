import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quoteSnowflakeIds } from '../planka.js';

test('snowflake ids stay strings and short integers stay numbers', () => {
  const id = '9000000000000001070';
  const parsed = JSON.parse(
    quoteSnowflakeIds(`{"item":{"id":${id},"boardId":${id},"position":65536}}`),
  );
  assert.equal(parsed.item.id, id);
  assert.equal(parsed.item.boardId, id);
  assert.equal(parsed.item.position, 65536);
  assert.notEqual(JSON.parse(`{"id":${id}}`).id, id);
  const prose = JSON.parse(quoteSnowflakeIds(`{"item":{"description":"Card: ${id}"}}`));
  assert.equal(prose.item.description, `Card: ${id}`);
});
