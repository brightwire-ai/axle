/** D4.3: Teams accepts the hubAgent policy key and refuses every hub-agent tool call. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseActorAcl } from '../actor-acl.js';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer, TOOL_NAMES } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

test('hubAgent is a known policy key and does not fail the file', () => {
  const policy = parseActorAcl({ actorAcl: true, hubAgent: true, adminObjectIds: [] });
  assert.equal(policy.enabled, true);
  assert.doesNotThrow(() => parseActorAcl({ hubAgent: 'yes' }));
});

test('every Teams tool refuses the hub agent', async () => {
  const mcp = buildMcpServer(
    'alpha',
    new TenantResolver(new EnvCredSource({})),
    loadTeamsPolicy({}),
    new DailyQuotaTracker(),
    { actor: 'hub-agent', acl: parseActorAcl({ hubAgent: true }) },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  assert.ok(TOOL_NAMES.length > 5);
  for (const name of TOOL_NAMES) {
    const res = await mcp._registeredTools[name].handler({}, {});
    const text = JSON.stringify(res);
    assert.equal(res.isError, true, name);
    assert.match(text, /cannot use Teams tools/, name);
    assert.doesNotMatch(text, /CLIENT_SECRET|Bearer/i, name);
  }
});
