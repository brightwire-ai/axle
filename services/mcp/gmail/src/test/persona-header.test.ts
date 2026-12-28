import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { TenantHeader } from '../tenant-header.js';

test('server-side attachment reads accept signed personas and reject unsigned persona changes', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const now = Date.now();
  const resolver = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) as string,
    now: () => now,
  });
  const signature = (message: string, version: string) =>
    `${version}.${now}.${sign(null, Buffer.from(message), privateKey).toString('base64url')}`;
  const headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'sales',
    'x-axle-request-id': 'req123',
    'x-axle-tenant-signature': signature(`alpha\nsales\nreq123\n${now}`, 'v2'),
  };
  assert.equal(resolver.resolve(headers), 'alpha');
  assert.equal(resolver.resolve({ ...headers, 'x-axle-persona': 'other' }), null);
  assert.equal(resolver.resolve({ ...headers, 'x-axle-tenant': 'beta' }), null);
  assert.equal(resolver.resolve({ ...headers, 'x-axle-persona': '' }), null);
  const v1 = { ...headers, 'x-axle-tenant-signature': signature(`alpha\nreq123\n${now}`, 'v1') };
  assert.equal(resolver.resolve(v1), null);
  assert.equal(resolver.resolve({ ...v1, 'x-axle-persona': '' }), 'alpha');
});
