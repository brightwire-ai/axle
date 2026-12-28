import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex, TenantAuthenticator } from '../auth.js';

const TOKEN_A = 'EXAMPLE-token-alpha-0123456789';
const TOKEN_B = 'EXAMPLE-token-beta-0123456789';

test('bearer token resolves to exactly one tenant via its sha256', () => {
  const a = new TenantAuthenticator({
    alpha: { sha256: sha256Hex(TOKEN_A) },
    beta: { sha256: [sha256Hex(TOKEN_B)] },
  });
  assert.equal(a.resolve(`Bearer ${TOKEN_A}`), 'alpha');
  assert.equal(a.resolve(`bearer ${TOKEN_B}`), 'beta');
  assert.equal(a.tenantCount, 2);
});

test('missing, malformed, short, or unknown tokens resolve to null', () => {
  const a = new TenantAuthenticator({ alpha: { sha256: sha256Hex(TOKEN_A) } });
  assert.equal(a.resolve(undefined), null);
  assert.equal(a.resolve(''), null);
  assert.equal(a.resolve('Basic abc'), null);
  assert.equal(a.resolve('Bearer short'), null);
  assert.equal(a.resolve('Bearer tok-unknown-0123456789'), null);
});

test('tokens document with bad slugs or non-hex hashes is ignored, never crashes', () => {
  const a = new TenantAuthenticator({
    'Bad Slug': { sha256: sha256Hex(TOKEN_A) },
    ok: { sha256: 'nothex' },
  } as never);
  assert.equal(a.tenantCount, 0);
  assert.equal(a.resolve(`Bearer ${TOKEN_A}`), null);
});
