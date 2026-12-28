import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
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
      CLOUDFLARE__ALPHA__CLOUDFLARE_API_TOKEN: 'key-alpha',
      CLOUDFLARE__BETA__CLOUDFLARE_API_TOKEN: ' key-beta\n',
    } as NodeJS.ProcessEnv),
  );
  assert.equal(r.credsFor('alpha').apiToken, 'key-alpha');
  assert.equal(r.credsFor('beta').apiToken, 'key-beta');
  assert.notEqual(r.credsFor('alpha').apiToken, r.credsFor('beta').apiToken);
  for (const s of ['alpha', 'beta']) assert.equal(r.credsFor(s).slug, s);
  assert.equal(r.hasCreds('gamma'), false);
  assert.throws(
    () => r.credsFor('gamma'),
    (e: unknown) =>
      e instanceof NotConfiguredError &&
      /int--cloudflare--gamma--CLOUDFLARE_API_TOKEN/.test((e as Error).message),
  );
  assert.throws(() => r.credsFor('../etc'), NotConfiguredError);
});

test('credentials are read from the mounted directory at request time (a tenant added after start needs no restart)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cloudflare-creds-'));
  try {
    writeFileSync(join(dir, 'alpha__CLOUDFLARE_API_TOKEN'), 'key-alpha\n');
    const r = new TenantResolver(
      credSourceFromEnv({ MCP_TENANT_CREDS_DIR: dir } as NodeJS.ProcessEnv),
    );
    assert.equal(r.credsFor('alpha').apiToken, 'key-alpha');
    assert.equal(r.hasCreds('beta'), false);
    writeFileSync(join(dir, 'beta__CLOUDFLARE_API_TOKEN'), 'key-beta');
    assert.equal(r.credsFor('beta').apiToken, 'key-beta');
    assert.equal(r.credsFor('beta').zoneId, undefined, 'optional keys may be absent');
    writeFileSync(join(dir, 'beta__CLOUDFLARE_ZONE_ID'), 'zone-beta\n');
    assert.equal(r.credsFor('beta').zoneId, 'zone-beta');
    writeFileSync(join(dir, 'gamma__CLOUDFLARE_API_TOKEN'), '   ');
    assert.equal(r.hasCreds('gamma'), false, 'blank file is unconfigured');
    const d = new DirCredSource(dir);
    assert.equal(d.get('Bad Slug', 'CLOUDFLARE_API_TOKEN'), null);
    assert.equal(d.get('alpha', '../alpha__CLOUDFLARE_API_TOKEN'), null);
    assert.equal(new DirCredSource('/nonexistent/dir').get('alpha', 'CLOUDFLARE_API_TOKEN'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const th = new TenantHeader();
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), 'canary');
  assert.equal(th.resolve({}), null);
  assert.equal(th.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(th.resolve({ 'x-axle-tenant': ['a', 'b'] }), null);
  assert.equal(th.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});

test('tenant header with a gateway public key refuses unsigned, forged, stale, or mismatched signatures', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const mk = (tenant: string, rid: string, ts: number, key = privateKey) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), key).toString('base64url')}`;
  assert.equal(th.verifying, true);
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    'canary',
  );
  assert.equal(th.resolve({ 'x-axle-tenant': 'canary' }), null, 'unsigned');
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'other',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    null,
    'tenant swapped',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now, other),
    }),
    null,
    'wrong key',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now - 600_000),
    }),
    null,
    'stale',
  );
  assert.equal(
    th.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': 'v1.garbage',
    }),
    null,
    'malformed',
  );
});
