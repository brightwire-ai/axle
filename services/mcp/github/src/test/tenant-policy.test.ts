/** Zero-network unit tests for per-tenant policy loading and narrowing semantics (tenant-policy.ts). */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DirTenantPolicySource,
  isCustomerPullMergeAllowed,
  isEffectiveDestructiveEnabled,
  isEffectiveWritesEnabled,
  NoTenantPolicySource,
  narrowScope,
  parseTenantPolicy,
  tenantPolicySourceFromEnv,
} from '../tenant-policy.js';

test('parseTenantPolicy accepts valid documents and fails closed on unknown keys or bad values', () => {
  const full = parseTenantPolicy({
    customerOrgEnabled: true,
    writesEnabled: false,
    destructiveEnabled: false,
    allowPullMerge: true,
    orgs: ['Customer-Org', 'customer-org'],
    repos: ['Customer-Org/App', 'customer-org/app'],
  });
  assert.deepEqual(full, {
    customerOrgEnabled: true,
    writesEnabled: false,
    destructiveEnabled: false,
    allowPullMerge: true,
    orgs: ['customer-org'],
    repos: ['customer-org/app'],
  });

  // Unknown key fails closed
  assert.throws(() => parseTenantPolicy({ allowMerge: true }), /unknown key/i);

  // Non-object / array / null
  assert.throws(() => parseTenantPolicy(null), /JSON object/);
  assert.throws(() => parseTenantPolicy([]), /JSON object/);
  assert.throws(() => parseTenantPolicy('yes'), /JSON object/);

  // Wrong types
  assert.throws(
    () => parseTenantPolicy({ writesEnabled: 'true' }),
    /writesEnabled must be a boolean/,
  );
  assert.throws(() => parseTenantPolicy({ allowPullMerge: 1 }), /allowPullMerge must be a boolean/);
  assert.throws(() => parseTenantPolicy({ orgs: [] }), /non-empty array/);
  assert.throws(() => parseTenantPolicy({ repos: [] }), /non-empty array/);

  // Malformed org / repo entries
  assert.throws(() => parseTenantPolicy({ orgs: ['bad/org'] }), /not a valid GitHub org/);
  assert.throws(() => parseTenantPolicy({ orgs: ['bad-'] }), /not a valid GitHub org/);
  assert.throws(() => parseTenantPolicy({ repos: ['customer-org/*'] }), /not a valid owner\/name/);
  assert.throws(() => parseTenantPolicy({ repos: ['../escape'] }), /not a valid owner\/name/);
});

test('DirTenantPolicySource: missing, valid, hot reload, malformed JSON, unknown key, oversized, non-ENOENT', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-github-policy-'));
  try {
    const src = tenantPolicySourceFromEnv({ MCP_TENANT_POLICY_DIR: dir });
    assert.ok(src instanceof DirTenantPolicySource);

    // Absent file -> missing
    assert.equal(src.load('alpha').state, 'missing');

    // Valid file
    writeFileSync(
      join(dir, 'alpha.json'),
      JSON.stringify({ writesEnabled: false, repos: ['customer-org/app'] }),
      'utf8',
    );
    const loaded = src.load('alpha');
    assert.equal(loaded.state, 'loaded');
    assert.equal(loaded.policy.writesEnabled, false);
    assert.deepEqual(loaded.policy.repos, ['customer-org/app']);

    // Hot reload with unknown key -> invalid
    writeFileSync(join(dir, 'alpha.json'), JSON.stringify({ typoKey: true }), 'utf8');
    const unknownKey = src.load('alpha');
    assert.equal(unknownKey.state, 'invalid');
    assert.match(unknownKey.error ?? '', /unknown key/i);

    // Malformed JSON -> invalid
    writeFileSync(join(dir, 'alpha.json'), '{not-json', 'utf8');
    assert.equal(src.load('alpha').state, 'invalid');

    // Oversized file (> 64 KiB) -> invalid
    writeFileSync(join(dir, 'alpha.json'), `{"orgs":["${'a'.repeat(70_000)}"]}`, 'utf8');
    const tooBig = src.load('alpha');
    assert.equal(tooBig.state, 'invalid');
    assert.match(tooBig.error ?? '', /too large/i);

    // Non-ENOENT (directory instead of file) -> invalid
    mkdirSync(join(dir, 'beta.json'));
    assert.equal(src.load('beta').state, 'invalid');

    // Invalid slug -> invalid
    assert.equal(src.load('../alpha').state, 'invalid');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const none = tenantPolicySourceFromEnv({});
  assert.ok(none instanceof NoTenantPolicySource);
  assert.equal(none.load('alpha').state, 'none');
});

test('narrowing invariants: policy narrows writes, destructive, allowPullMerge, orgs/repos, and NEVER widens', () => {
  const loadedTrue = {
    state: 'loaded' as const,
    source: 'test',
    policy: { writesEnabled: true, destructiveEnabled: true, allowPullMerge: true },
  };
  const loadedFalse = {
    state: 'loaded' as const,
    source: 'test',
    policy: { writesEnabled: false, destructiveEnabled: false, allowPullMerge: false },
  };
  const loadedEmpty = { state: 'loaded' as const, source: 'test', policy: {} };
  const missing = { state: 'missing' as const, source: 'test', policy: {} };
  const invalid = { state: 'invalid' as const, source: 'test', policy: {}, error: 'bad' };

  // Global false can NEVER be widened by tenantPolicy=true
  assert.equal(
    isEffectiveWritesEnabled({ writesEnabled: false, destructiveEnabled: false }, loadedTrue),
    false,
  );
  assert.equal(
    isEffectiveDestructiveEnabled({ writesEnabled: true, destructiveEnabled: false }, loadedTrue),
    false,
  );
  assert.equal(
    isCustomerPullMergeAllowed({ writesEnabled: true, destructiveEnabled: false }, loadedTrue),
    false,
  );
  assert.equal(
    isCustomerPullMergeAllowed({ writesEnabled: false, destructiveEnabled: true }, loadedTrue),
    false,
  );

  // Global true CAN be narrowed by tenantPolicy=false or invalid policy
  assert.equal(
    isEffectiveWritesEnabled({ writesEnabled: true, destructiveEnabled: true }, loadedFalse),
    false,
  );
  assert.equal(
    isEffectiveDestructiveEnabled({ writesEnabled: true, destructiveEnabled: true }, loadedFalse),
    false,
  );
  assert.equal(
    isEffectiveWritesEnabled({ writesEnabled: true, destructiveEnabled: true }, invalid),
    false,
  );

  // allowPullMerge defaults false unless explicitly true in a loaded policy
  assert.equal(
    isCustomerPullMergeAllowed({ writesEnabled: true, destructiveEnabled: true }, missing),
    false,
  );
  assert.equal(
    isCustomerPullMergeAllowed({ writesEnabled: true, destructiveEnabled: true }, loadedEmpty),
    false,
  );
  assert.equal(
    isCustomerPullMergeAllowed({ writesEnabled: true, destructiveEnabled: true }, loadedTrue),
    true,
  );

  // Scope narrowing (never widens credential ORGS/REPOS)
  const credScope = { orgs: ['org-a', 'org-b'], repos: ['org-c/repo1'] };

  // Unscoped policy keeps full credential scope
  assert.deepEqual(narrowScope(credScope, {}), credScope);

  // Policy repos narrows ORGS down to exact repos only
  assert.deepEqual(narrowScope(credScope, { repos: ['org-a/app', 'unlisted-org/evil'] }), {
    orgs: [],
    repos: ['org-a/app'],
  });

  // Policy orgs intersects with cred orgs and filters cred repos
  assert.deepEqual(narrowScope(credScope, { orgs: ['org-a', 'org-c', 'unlisted-org'] }), {
    orgs: ['org-a'],
    repos: ['org-c/repo1'],
  });

  // Disjoint policy leaves empty scope (fail closed, never widens)
  assert.deepEqual(narrowScope(credScope, { orgs: ['other-org'] }), {
    orgs: [],
    repos: [],
  });
});
