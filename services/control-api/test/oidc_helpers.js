// Test-only identity provider: local signing keys, a JWKS served through a fake fetch, and token minting with
// Keycloak-shaped access-token claims. Used by oidc.test.js and human_principal.test.js (plan OP03 (1)).
import { constants, generateKeyPairSync, sign } from 'node:crypto';

export const HUB_ISSUER = 'https://auth.example.test/realms/hub';
export const ACME_ISSUER = 'https://auth.example.test/realms/client-acme';
export const AUDIENCE = 'mcp-axle';

const GEN = {
  RS256: () => generateKeyPairSync('rsa', { modulusLength: 2048 }),
  PS256: () => generateKeyPairSync('rsa', { modulusLength: 2048 }),
  ES256: () => generateKeyPairSync('ec', { namedCurve: 'P-256' }),
  EdDSA: () => generateKeyPairSync('ed25519'),
};

/** A signing key with its public JWK (kid, alg, use: sig). */
export function makeKey(
  alg = 'RS256',
  kid = `${alg.toLowerCase()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  const { privateKey, publicKey } = GEN[alg]();
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg, use: 'sig' };
  return { alg, kid, privateKey, jwk };
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** Sign `claims` with `key`; `header` overrides (alg, kid, typ) let a test forge a bad header. */
export function mint(key, claims, header = {}) {
  const h = { alg: key.alg, typ: 'JWT', kid: key.kid, ...header };
  const input = `${b64(h)}.${b64(claims)}`;
  const data = Buffer.from(input);
  let sig;
  if (key.alg === 'EdDSA') sig = sign(null, data, key.privateKey);
  else if (key.alg === 'ES256')
    sig = sign('sha256', data, { key: key.privateKey, dsaEncoding: 'ieee-p1363' });
  else if (key.alg === 'PS256')
    sig = sign('sha256', data, {
      key: key.privateKey,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    });
  else sig = sign('sha256', data, key.privateKey);
  return `${input}.${sig.toString('base64url')}`;
}

/** Keycloak-shaped access-token claims for a hub operator with OTP; `over` replaces or (with undefined) removes claims. */
export function claims(over = {}, now = Date.now()) {
  const t = Math.floor(now / 1000);
  const base = {
    iss: HUB_ISSUER,
    aud: [AUDIENCE, 'account'],
    sub: '5b0c0b7e-0000-4000-8000-000000000001',
    typ: 'Bearer',
    azp: 'claude-code',
    exp: t + 300,
    iat: t - 5,
    email: 'casey@example.test',
    email_verified: true,
    groups: ['/hub-admins'],
    amr: ['pwd', 'otp'],
    acr: '1',
  };
  const out = { ...base, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
}

/** Fake fetch serving one JWKS per URL; `sets[url]` may be changed between calls (rotation); counts calls. */
export function jwksFetch(sets) {
  const f = async (url) => {
    f.calls.push(url);
    if (f.fail) throw new Error('connection refused');
    const keys = sets[url];
    if (!keys) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ keys: keys.map((k) => k.jwk || k) }) };
  };
  f.calls = [];
  f.fail = false;
  return f;
}

export const HUB_JWKS = `${HUB_ISSUER}/protocol/openid-connect/certs`;
export const ACME_JWKS = `${ACME_ISSUER}/protocol/openid-connect/certs`;

/** The parsed OIDC configuration for the hub realm and one tenant realm (config.js parseOidcConfig shape). */
export function oidcConfig(over = {}) {
  return {
    enabled: true,
    issuers: [
      { binding: 'hub', issuer: HUB_ISSUER, jwksUrl: HUB_JWKS },
      { binding: 'tenant:acme', issuer: ACME_ISSUER, jwksUrl: ACME_JWKS },
    ],
    audience: AUDIENCE,
    audiences: [AUDIENCE],
    groupRoles: { 'hub-admins': 'hub-admin' },
    mfaRequired: true,
    mfaAmr: ['mfa', 'otp', 'hwk', 'swk'],
    mfaAcr: [],
    ...over,
  };
}
