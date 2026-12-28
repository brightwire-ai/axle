// Lane D5 (plan unit L012): a RUNNER_TENANT_REPOS entry with readyWhenGreen names a repository whose green
// routine drafts the review sweep marks ready (reviews.js sweepTenantReady; server.js passes the set).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTenantPolicies, tenantReadyRepos } from '../src/runners.js';

test('readyWhenGreen: true is kept, false is dropped, anything else is refused', () => {
  const policies = parseTenantPolicies({
    acme: [
      { repo: 'acme/acme-content', paths: ['wiki/**'], readyWhenGreen: true },
      { repo: 'acme/acme-site', paths: ['content/**'], readyWhenGreen: false },
    ],
    other: 'other/other-content',
  });
  assert.equal(policies.acme[0].readyWhenGreen, true);
  assert.equal('readyWhenGreen' in policies.acme[1], false);
  assert.deepEqual([...tenantReadyRepos(policies)], ['acme acme/acme-content']);
  assert.deepEqual([...tenantReadyRepos(parseTenantPolicies(''))], []);
  assert.throws(
    () => parseTenantPolicies({ acme: [{ repo: 'acme/acme-content', readyWhenGreen: 'yes' }] }),
    /readyWhenGreen must be true or false/,
  );
});
