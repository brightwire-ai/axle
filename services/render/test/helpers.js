import { generateKeyPairSync, sign } from 'node:crypto';

export const keys = generateKeyPairSync('ed25519');
export const otherKeys = generateKeyPairSync('ed25519');

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A render JWT as the Control API mints it; claims override the defaults. */
export function renderToken(
  claims = {},
  { privateKey = keys.privateKey, header = { alg: 'EdDSA', typ: 'JWT' }, now = Date.now() } = {},
) {
  const t = Math.floor(now / 1000);
  const slug = claims.slug ?? 'acme';
  const head = b64(header);
  const body = b64({
    iss: 'axle-control-api',
    aud: 'axle-render',
    sub: `tenant:${slug}`,
    slug,
    caller: 'agent',
    actor: 'hub-agent:elena',
    iat: t,
    nbf: t - 30,
    exp: t + 300,
    jti: 'jti-1',
    ...claims,
  });
  return `${head}.${body}.${sign(null, Buffer.from(`${head}.${body}`), privateKey).toString('base64url')}`;
}
