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
      FIREFLIES__ALPHA__FIREFLIES_API_KEY: 'key-alpha',
      FIREFLIES__BETA__FIREFLIES_API_KEY: ' key-beta\n',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
  assert.equal(r.credsFor('beta').apiKey, 'key-beta');
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--fireflies--gamma--FIREFLIES_API_KEY/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (no restart for new tenants)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fireflies-creds-'));
  try {
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    assert.equal(r.hasCreds('alpha'), false);
    writeFileSync(join(dir, 'alpha__FIREFLIES_API_KEY'), 'key-alpha\n');
    assert.equal(r.credsFor('alpha').apiKey, 'key-alpha');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'FIREFLIES_API_KEY'), null);
    assert.equal(d.get('alpha', '../alpha__FIREFLIES_API_KEY'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'FIREFLIES_API_KEY'), null);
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
