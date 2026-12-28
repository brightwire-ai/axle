import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { sha256Hex, TenantAuthenticator } from '../auth.js';
import {
  HUMAN_PLANKA_JWT_AUDIENCE,
  looksLikeJwt,
  TENANT_JWT_AUDIENCE,
  TENANT_JWT_ISSUER,
  TenantJwtVerifier,
} from '../jwt.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function mint(priv: import('node:crypto').KeyObject, claims: Record<string, unknown>) {
  const h = b64({ alg: 'EdDSA', typ: 'JWT' });
  const p = b64(claims);
  const s = sign(null, Buffer.from(`${h}.${p}`), priv).toString('base64url');
  return `${h}.${p}.${s}`;
}
const now = 1_800_000_000_000;
const base = (slug: string, over: Record<string, unknown> = {}) => ({
  iss: TENANT_JWT_ISSUER,
  aud: TENANT_JWT_AUDIENCE,
  sub: `tenant:${slug}`,
  slug,
  iat: now / 1000 - 10,
  nbf: now / 1000 - 30,
  exp: now / 1000 + 3600,
  jti: 'j1',
  ...over,
});

test('valid tenant JWT resolves the slug; expired, wrong key, wrong audience, sub/slug mismatch are refused with reasons', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const v = new TenantJwtVerifier([publicKey.export({ type: 'spki', format: 'pem' }) as string]);
  const ok = v.verify(mint(privateKey, base('canary')), now);
  assert.deepEqual(ok, { ok: true, slug: 'canary', jti: 'j1', exp: now / 1000 + 3600 });
  assert.equal(
    (v.verify(mint(privateKey, base('canary', { exp: now / 1000 - 1 })), now) as { reason: string })
      .reason,
    'jwt-expired',
  );
  assert.equal(
    (v.verify(mint(privateKey, base('canary', { aud: 'other' })), now) as { reason: string })
      .reason,
    'jwt-audience',
  );
  assert.equal(
    (v.verify(mint(privateKey, base('canary', { sub: 'tenant:other' })), now) as { reason: string })
      .reason,
    'jwt-subject',
  );
  const other = generateKeyPairSync('ed25519').privateKey;
  assert.equal(
    (v.verify(mint(other, base('canary')), now) as { reason: string }).reason,
    'jwt-signature',
  );
  assert.equal(
    (new TenantJwtVerifier([]).verify(mint(privateKey, base('canary')), now) as { reason: string })
      .reason,
    'jwt-no-keys',
  );
});

test('a human-audience JWT carries the hub admin and a tenant-audience token cannot smuggle one', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const v = new TenantJwtVerifier([publicKey.export({ type: 'spki', format: 'pem' }) as string]);
  const human = v.verify(
    mint(
      privateKey,
      base('hub', {
        aud: HUMAN_PLANKA_JWT_AUDIENCE,
        human: { sub: 'sub-casey', email: 'casey@example.test' },
        iat: now / 1000,
        exp: now / 1000 + 900,
      }),
    ),
    now,
  );
  assert.deepEqual(human, {
    ok: true,
    slug: 'hub',
    jti: 'j1',
    exp: now / 1000 + 900,
    human: { subject: 'sub-casey', email: 'casey@example.test' },
  });
  assert.equal(
    (
      v.verify(mint(privateKey, base('hub', { aud: HUMAN_PLANKA_JWT_AUDIENCE })), now) as {
        reason: string;
      }
    ).reason,
    'jwt-human',
  );
  assert.equal(
    (
      v.verify(
        mint(privateKey, base('hub', { human: { sub: 'sub-casey', email: 'casey@example.test' } })),
        now,
      ) as { reason: string }
    ).reason,
    'jwt-human',
  );
  assert.equal(
    (
      v.verify(
        mint(
          privateKey,
          base('hub', {
            aud: HUMAN_PLANKA_JWT_AUDIENCE,
            human: { sub: 'sub-casey', email: 'casey@example.test' },
            exp: now / 1000 + 5000,
          }),
        ),
        now,
      ) as { reason: string }
    ).reason,
    'jwt-human',
  );
});

test('dual mode: hashed tokens keep working, JWTs take the JWT path, the mode is reported; a JWT for slug other never acts as canary', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const v = new TenantJwtVerifier([publicKey.export({ type: 'spki', format: 'pem' }) as string]);
  const legacy = 'EXAMPLE-legacy-token-0123456789';
  const a = new TenantAuthenticator({ canary: { sha256: sha256Hex(legacy) } });
  assert.deepEqual(a.resolveAny(`Bearer ${legacy}`, v, now), { slug: 'canary', mode: 'hash' });
  const jwtCanary = mint(privateKey, base('canary'));
  assert.ok(looksLikeJwt(jwtCanary));
  assert.deepEqual(a.resolveAny(`Bearer ${jwtCanary}`, v, now), {
    slug: 'canary',
    mode: 'jwt',
    jti: 'j1',
  });
  const jwtOther = mint(privateKey, base('other'));
  const r = a.resolveAny(`Bearer ${jwtOther}`, v, now);
  assert.equal(r.slug, 'other', 'a valid JWT identifies its own slug only');
  assert.notEqual(r.slug, 'canary');
  // A JWT is never hashed: even if someone stored its sha256 in tokens.json it would still be verified as a JWT.
  const trap = new TenantAuthenticator({ canary: { sha256: sha256Hex(jwtOther) } });
  assert.equal(trap.resolveAny(`Bearer ${jwtOther}`, v, now).slug, 'other');
  assert.deepEqual(a.resolveAny(`Bearer ${jwtCanary}`, null, now), {
    slug: null,
    mode: 'jwt',
    reason: 'jwt-disabled',
  });
  assert.deepEqual(a.resolveAny(`Bearer ${jwtCanary}`, v, now + 3601 * 1000), {
    slug: null,
    mode: 'jwt',
    reason: 'jwt-expired',
  });
  assert.deepEqual(a.resolveAny(undefined, v, now), { slug: null, mode: null, reason: 'no-token' });
});
