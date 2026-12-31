/** Gateway identity: the tenant comes from a signed X-Axle-Tenant header, never from another caller field. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';

test('tenant header: slug from X-Axle-Tenant only, validated; nothing else names a tenant', () => {
  const header = new TenantHeader();
  assert.deepEqual(header.resolve({ 'x-axle-tenant': 'alpha' }), { slug: 'alpha', persona: null });
  assert.equal(header.resolve({}), null);
  assert.equal(header.resolve({ 'x-axle-tenant': 'Bad Slug' }), null);
  assert.equal(header.resolve({ 'x-axle-tenant': ['a', 'b'] }), null);
  assert.equal(header.resolve({ authorization: 'Bearer whatever', 'x-tenant': 'alpha' }), null);
  assert.equal(header.resolve({ 'x-axle-tenant': 'alpha', 'x-axle-persona': ['a', 'b'] }), null);
  assert.equal(header.resolve({ 'x-axle-tenant': 'alpha', 'x-axle-persona': 'Bad Persona' }), null);
});

test('signed identity binds the resolved tenant and refuses unsigned, forged, stale, or swapped headers', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519').privateKey;
  const now = 1_700_000_000_000;
  const header = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    now: () => now,
  });
  const mk = (tenant: string, rid: string, ts: number, key = privateKey) =>
    `v1.${ts}.${sign(null, Buffer.from(`${tenant}\n${rid}\n${ts}`), key).toString('base64url')}`;
  const mkPersona = (tenant: string, persona: string, rid: string, ts: number) =>
    `v2.${ts}.${sign(null, Buffer.from(`${tenant}\n${persona}\n${rid}\n${ts}`), privateKey).toString('base64url')}`;

  assert.equal(header.verifying, true);
  assert.deepEqual(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('alpha', 'r1', now),
    }),
    { slug: 'alpha', persona: null },
  );
  assert.deepEqual(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'writer',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mkPersona('alpha', 'writer', 'r1', now),
    }),
    { slug: 'alpha', persona: 'writer' },
  );
  assert.equal(header.resolve({ 'x-axle-tenant': 'alpha' }), null, 'unsigned');
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'beta',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('alpha', 'r1', now),
    }),
    null,
    'tenant swapped',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('alpha', 'r1', now, other),
    }),
    null,
    'wrong key',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('alpha', 'r1', now - 600_000),
    }),
    null,
    'stale',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': 'v1.garbage',
    }),
    null,
    'malformed',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-persona': 'writer',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mk('alpha', 'r1', now),
    }),
    null,
    'persona with v1 signature',
  );
  assert.equal(
    header.resolve({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': 'r1',
      'x-axle-tenant-signature': mkPersona('alpha', 'writer', 'r1', now),
    }),
    null,
    'v2 signature without persona',
  );
});
