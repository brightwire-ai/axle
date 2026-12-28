import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adminVaultName,
  keyVaultSecretName,
  logicalNameFrom,
  parseLogicalName,
  platformVaultName,
  slugHash,
  tenantVaultName,
  vaultNameFor,
} from '../src/cloud/names.js';

test('logical names parse into families', () => {
  assert.deepEqual(parseLogicalName('tenant--acme-law--TENANT_MSTEAMS_APP_ID'), {
    family: 'tenant',
    slug: 'acme-law',
    key: 'TENANT_MSTEAMS_APP_ID',
  });
  assert.deepEqual(parseLogicalName('int--sharepoint--acme-law--CLIENT_SECRET'), {
    family: 'int',
    server: 'sharepoint',
    slug: 'acme-law',
    key: 'CLIENT_SECRET',
  });
  assert.deepEqual(parseLogicalName('platform--llm-proxy--MASTER_KEY'), {
    family: 'platform',
    group: 'llm-proxy',
    key: 'MASTER_KEY',
  });
  assert.deepEqual(parseLogicalName('admin--GITHUB_APP_PRIVATE_KEY'), {
    family: 'admin',
    key: 'GITHUB_APP_PRIVATE_KEY',
  });
  assert.equal(parseLogicalName('tenant--Acme--KEY'), null);
  assert.equal(parseLogicalName('tenant--acme--lower_key'), null);
  assert.equal(parseLogicalName(''), null);
});

test('key vault names drop the slug and write keys with dashes, both ways', () => {
  const cases = [
    ['tenant--acme-law--TENANT_MSTEAMS_APP_ID', 'tenant--TENANT-MSTEAMS-APP-ID', 'acme-law'],
    ['tenant--acme-law--LLM_PROXY_KEY', 'tenant--LLM-PROXY-KEY', 'acme-law'],
    ['int--ms-teams--acme-law--BOT_SECRET_2', 'int--ms-teams--BOT-SECRET-2', 'acme-law'],
    [
      'platform--governed-gateway--TENANT_TOKENS',
      'platform--governed-gateway--TENANT-TOKENS',
      null,
    ],
    [
      'platform--hub-agents--CONTROL_API_TOKEN_MAIN',
      'platform--hub-agents--CONTROL-API-TOKEN-MAIN',
      null,
    ],
    ['int--planka--hub--API_KEY', 'int--planka--hub--API-KEY', null],
  ];
  for (const [logical, kv, slug] of cases) {
    assert.equal(keyVaultSecretName(logical), kv);
    assert.match(kv, /^[0-9a-zA-Z-]{1,127}$/);
    assert.equal(logicalNameFrom(kv, slug), logical);
  }
});

test('reverse mapping refuses names outside the scheme or in the wrong vault', () => {
  assert.equal(
    logicalNameFrom('tenant--LLM-PROXY-KEY', null),
    null,
    'tenant name in the platform vault',
  );
  assert.equal(
    logicalNameFrom('platform--x--KEY', 'acme'),
    null,
    'platform name in a tenant vault',
  );
  assert.equal(logicalNameFrom('handmade-secret', 'acme'), null);
  assert.equal(logicalNameFrom('tenant--lowercase-key', 'acme'), null);
});

test('vault names follow the Terraform scheme and stay inside 24 characters', () => {
  assert.equal(platformVaultName('ax1'), 'kv-ax1-platform');
  assert.equal(adminVaultName('ax1'), 'kv-ax1-admin');
  assert.equal(slugHash('tenant-d').length, 8);
  const t = tenantVaultName('abcdef', 'a-thirty-two-character-tenant-sl');
  assert.ok(t.length <= 24, t);
  assert.equal(vaultNameFor('tenant--acme--KEY', 'ax1'), tenantVaultName('ax1', 'acme'));
  assert.equal(vaultNameFor('int--crm--acme--KEY', 'ax1'), tenantVaultName('ax1', 'acme'));
  assert.equal(
    vaultNameFor('int--planka--hub--API_KEY', 'ax1'),
    'kv-ax1-platform',
    'hub credentials live in the platform vault',
  );
  assert.equal(
    vaultNameFor('int--planka--ops--API_KEY', 'ax1', { hubSlug: 'ops' }),
    'kv-ax1-platform',
  );
  assert.equal(
    logicalNameFrom('int--planka--acme--API-KEY', null),
    null,
    "a tenant credential in the platform vault is not the hub's",
  );
  assert.equal(vaultNameFor('platform--hub--KEY', 'ax1'), 'kv-ax1-platform');
  assert.throws(() => vaultNameFor('admin--KEY', 'ax1'), /break-glass/);
  assert.throws(() => vaultNameFor('nonsense', 'ax1'), /logical/);
  assert.throws(() => platformVaultName('Bad!'), /prefix/);
  assert.throws(() => tenantVaultName('ax1', 'Bad Slug'), /slug/);
});
