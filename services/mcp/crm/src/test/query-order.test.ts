/** crm_query_records orderBy: Twenty REST order_by values only (field[direction], up to three). */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import { WriteModePolicy } from '../writemode.js';

test('orderBy accepts Twenty order_by forms and refuses anything else', () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({}), undefined),
    new WriteModePolicy({}),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const shape = mcp._registeredTools['crm_query_records'].inputSchema.shape;
  for (const ok of ['updatedAt[DescNullsLast]', 'createdAt[AscNullsFirst],name[AscNullsLast]'])
    assert.ok(shape.orderBy.safeParse(ok).success, ok);
  for (const bad of [
    'updatedAt desc',
    'updatedAt[Desc]',
    'a[DescNullsLast]&limit=1000',
    'x[AscNullsLast],y[AscNullsLast],z[AscNullsLast],w[AscNullsLast]',
  ]) {
    assert.equal(shape.orderBy.safeParse(bad).success, false, bad);
  }
});
