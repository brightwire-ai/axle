/** Zod 4 requires z.record(key, value); create/update payloads are string-keyed field maps. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import { WriteModePolicy } from '../writemode.js';

test('crm_create_record and crm_update_record accept a string-keyed field map', () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({}), undefined),
    new WriteModePolicy({}),
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  for (const name of ['crm_create_record', 'crm_update_record'] as const) {
    const data = mcp._registeredTools[name].inputSchema.shape.data;
    assert.equal(
      data.safeParse({ name: 'Ada', amountMicros: 1, active: true }).success,
      true,
      name,
    );
    assert.equal(data.safeParse(['not', 'a', 'map']).success, false, name);
    assert.equal(data.safeParse('name=Ada').success, false, name);
  }
});
