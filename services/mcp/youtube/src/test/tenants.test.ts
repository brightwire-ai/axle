/** Gateway tenant header: the slug comes from X-Axle-Tenant, and a mounted key verifies the signature. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const header = new TenantHeader();
  assert.equal(header.resolve({ 'x-axle-tenant': 'canary' }), 'canary');
  assert.equal(header.resolve({}), null);
  assert.equal(header.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(header.resolve({ 'x-axle-tenant': ['a', 'b'] }), null);
  assert.equal(header.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'canary' }), null);
});

test('tenant header with a gateway public key refuses unsigned, forged, stale, or mismatched signatures', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const header = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const mk = (tenant: string, rid: string, ts: number, key = privateKey) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), key).toString('base64url')}`;
  assert.equal(header.verifying, true);
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    'canary',
  );
  assert.equal(header.resolve({ 'x-axle-tenant': 'canary' }), null, 'unsigned');
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'other',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now),
    }),
    null,
    'tenant swapped',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now, other),
    }),
    null,
    'wrong key',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('canary', 'r1', now - 600_000),
    }),
    null,
    'stale',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'canary',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': 'v1.garbage',
    }),
    null,
    'malformed',
  );
});
