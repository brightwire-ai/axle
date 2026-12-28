/** Zero-network unit tests for per-tenant customer-owned GitHub credential loading (tenants.ts). */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  CREDENTIAL_KEYS,
  credSourceFromEnv,
  DirCredSource,
  EnvCredSource,
  slugEnvKey,
  TenantCredsResolver,
} from '../tenants.js';

const { privateKey: TEST_RSA_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const { privateKey: TEST_ED25519_PEM } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const TEST_PAT = 'ghp_testTokenValue1234567890abcdef';

test('CREDENTIAL_KEYS matches the 6 customer-org manifest keys and slugEnvKey is 1-to-1', () => {
  assert.deepEqual(
    [...CREDENTIAL_KEYS],
    ['GITHUB_TOKEN', 'APP_ID', 'INSTALLATION_ID', 'PRIVATE_KEY', 'ORGS', 'REPOS'],
  );
  assert.equal(slugEnvKey('a-b'), 'A_B');
  assert.equal(slugEnvKey('a--b'), 'A__B');
  assert.notEqual(slugEnvKey('a-b'), slugEnvKey('a--b'));
});

test('EnvCredSource: absent tenant -> none, valid PAT & App modes, normalization, and cross-tenant isolation', () => {
  const env: NodeJS.ProcessEnv = {
    GITHUB__ALPHA__GITHUB_TOKEN: `  ${TEST_PAT}  `,
    GITHUB__ALPHA__ORGS: 'Customer-Org, customer-org, Second-Org',
    GITHUB__ALPHA__REPOS: 'Other-Org/App-One, other-org/app-one',
    GITHUB__BETA_TEAM__APP_ID: '12345',
    GITHUB__BETA_TEAM__INSTALLATION_ID: '67890',
    GITHUB__BETA_TEAM__PRIVATE_KEY: TEST_RSA_PEM,
    GITHUB__BETA_TEAM__REPOS: 'Beta-Org/Service',
  };
  const resolver = new TenantCredsResolver(credSourceFromEnv(env));

  // Unconfigured tenant -> none (Control API only)
  const gamma = resolver.resolve('gamma');
  assert.equal(gamma.state, 'none');

  // PAT mode for alpha
  const alpha = resolver.resolve('alpha');
  assert.equal(alpha.state, 'configured');
  assert.deepEqual(alpha.creds.auth, { mode: 'pat', token: TEST_PAT });
  assert.deepEqual(alpha.creds.orgs, ['customer-org', 'second-org']);
  assert.deepEqual(alpha.creds.repos, ['other-org/app-one']);
  assert.equal(alpha.creds.slug, 'alpha');

  // App mode for beta-team (hyphenated slug -> BETA_TEAM)
  const beta = resolver.resolve('beta-team');
  assert.equal(beta.state, 'configured');
  assert.equal(beta.creds.auth.mode, 'app');
  if (beta.creds.auth.mode === 'app') {
    assert.equal(beta.creds.auth.appId, '12345');
    assert.equal(beta.creds.auth.installationId, '67890');
    assert.equal(beta.creds.auth.privateKeyPem, TEST_RSA_PEM.trim());
  }
  assert.deepEqual(beta.creds.orgs, [] as string[]);
  assert.deepEqual(beta.creds.repos, ['beta-org/service']);

  // Cross-tenant isolation: alpha never receives beta-team scope or creds
  assert.ok(!alpha.creds.repos.includes('beta-org/service'));
  assert.ok(!beta.creds.orgs.includes('customer-org'));
});

test('fail-closed on auth ambiguity, partial App creds, bad key types, and missing/malformed scope', () => {
  // PAT + App ambiguity
  const both = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__GITHUB_TOKEN: TEST_PAT,
      GITHUB__ALPHA__APP_ID: '100',
      GITHUB__ALPHA__INSTALLATION_ID: '200',
      GITHUB__ALPHA__PRIVATE_KEY: TEST_RSA_PEM,
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(both.state, 'invalid');
  assert.match(both.error, /ambiguous/i);

  // Partial App creds (missing PRIVATE_KEY)
  const partial = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__APP_ID: '100',
      GITHUB__ALPHA__INSTALLATION_ID: '200',
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(partial.state, 'invalid');
  assert.match(partial.error, /PRIVATE_KEY/);

  // Non-positive APP_ID
  const badAppId = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__APP_ID: '0',
      GITHUB__ALPHA__INSTALLATION_ID: '200',
      GITHUB__ALPHA__PRIVATE_KEY: TEST_RSA_PEM,
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(badAppId.state, 'invalid');
  assert.match(badAppId.error, /APP_ID/);

  // Invalid PEM (never leaks raw key material)
  const badPem = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__APP_ID: '100',
      GITHUB__ALPHA__INSTALLATION_ID: '200',
      GITHUB__ALPHA__PRIVATE_KEY: 'not-a-valid-pem-secret-material-987654321',
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(badPem.state, 'invalid');
  assert.match(badPem.error, /PRIVATE_KEY/);
  assert.ok(!badPem.error.includes('987654321'));

  // Non-RSA private key (Ed25519 rejected; GitHub App JWT requires RS256)
  const edKey = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__APP_ID: '100',
      GITHUB__ALPHA__INSTALLATION_ID: '200',
      GITHUB__ALPHA__PRIVATE_KEY: TEST_ED25519_PEM,
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(edKey.state, 'invalid');
  assert.match(edKey.error, /RSA/);

  // Auth without ORGS or REPOS
  const noScope = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__GITHUB_TOKEN: TEST_PAT,
    }),
  ).resolve('alpha');
  assert.equal(noScope.state, 'invalid');
  assert.match(noScope.error, /ORGS.*REPOS/i);

  // Scope without auth
  const noAuth = new TenantCredsResolver(
    new EnvCredSource({
      GITHUB__ALPHA__ORGS: 'customer-org',
    }),
  ).resolve('alpha');
  assert.equal(noAuth.state, 'invalid');
  assert.match(noAuth.error, /without authentication/i);

  // Wildcard and traversal in REPOS
  for (const badRepo of [
    'customer-org/*',
    '../escape',
    'org/..',
    'org/.',
    'no-slash',
    'org/a,,org/b',
  ]) {
    const res = new TenantCredsResolver(
      new EnvCredSource({
        GITHUB__ALPHA__GITHUB_TOKEN: TEST_PAT,
        GITHUB__ALPHA__REPOS: badRepo,
      }),
    ).resolve('alpha');
    assert.equal(res.state, 'invalid', `expected invalid for REPOS=${badRepo}`);
  }

  // Malformed ORGS
  for (const badOrg of ['customer/*', 'org/repo', '-leading', 'trailing-', 'org..name', ',']) {
    const res = new TenantCredsResolver(
      new EnvCredSource({
        GITHUB__ALPHA__GITHUB_TOKEN: TEST_PAT,
        GITHUB__ALPHA__ORGS: badOrg,
      }),
    ).resolve('alpha');
    assert.equal(res.state, 'invalid', `expected invalid for ORGS=${badOrg}`);
  }

  // Invalid tenant slug
  const badSlug = new TenantCredsResolver(new EnvCredSource({})).resolve('../etc');
  assert.equal(badSlug.state, 'invalid');
});

test('DirCredSource: request-time hot reload and fail-closed on non-ENOENT read error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-github-tenants-'));
  try {
    const resolver = new TenantCredsResolver(new DirCredSource(dir));

    // Initially empty -> state: none
    assert.equal(resolver.resolve('alpha').state, 'none');

    // Secret files land after startup -> immediately picked up without restart
    writeFileSync(join(dir, 'alpha__GITHUB_TOKEN'), `${TEST_PAT}\n`, 'utf8');
    writeFileSync(join(dir, 'alpha__ORGS'), 'customer-org\n', 'utf8');

    const loaded = resolver.resolve('alpha');
    assert.equal(loaded.state, 'configured');
    assert.deepEqual(loaded.creds.orgs, ['customer-org']);
    assert.equal(resolver.resolve('beta').state, 'none');

    // Rotate to App mode at request time
    unlinkSync(join(dir, 'alpha__GITHUB_TOKEN'));
    writeFileSync(join(dir, 'alpha__APP_ID'), '42', 'utf8');
    writeFileSync(join(dir, 'alpha__INSTALLATION_ID'), '99', 'utf8');
    writeFileSync(join(dir, 'alpha__PRIVATE_KEY'), TEST_RSA_PEM, 'utf8');
    const rotated = resolver.resolve('alpha');
    assert.equal(rotated.state, 'configured');
    assert.equal(rotated.creds.auth.mode, 'app');

    // Non-ENOENT read error (EISDIR on alpha__REPOS) must fail closed, never treat as unset!
    mkdirSync(join(dir, 'alpha__REPOS'));
    const unreadable = resolver.resolve('alpha');
    assert.equal(unreadable.state, 'invalid');
    assert.match(unreadable.error, /EISDIR|failing closed/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
