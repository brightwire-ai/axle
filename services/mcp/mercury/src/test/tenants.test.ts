import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';
import {
  credSourceFromEnv,
  DirCredSource,
  EnvCredSource,
  NotConfiguredError,
  TenantResolver,
} from '../tenants.js';

test('credentials come from the resolved slug only; unconfigured tenants fail closed naming the secret', () => {
  const r = new TenantResolver(
    new EnvCredSource({
      MERCURY__ALPHA__MERCURY_BANK_TOKEN: 'key-alpha',
      MERCURY__BETA__MERCURY_API_TOKEN: ' key-beta\n',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(r.credsFor('alpha').token, 'key-alpha');
  assert.equal(r.credsFor('beta').token, 'key-beta');
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--mercury--gamma--MERCURY_BANK_TOKEN/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (no restart for new tenants)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mercury-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    assert.equal(r.hasCreds('alpha'), false);
    writeFileSync(join(dir, 'alpha__MERCURY_BANK_TOKEN'), 'key-alpha\n');
    assert.equal(r.credsFor('alpha').token, 'key-alpha');
    writeFileSync(join(dir, 'beta__MERCURY_API_TOKEN'), 'key-beta');
    assert.equal(r.credsFor('beta').token, 'key-beta', 'MERCURY_API_TOKEN alias');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'MERCURY_BANK_TOKEN'), null);
    assert.equal(d.get('alpha', '../alpha__MERCURY_BANK_TOKEN'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'MERCURY_BANK_TOKEN'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), 'canary');
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});
