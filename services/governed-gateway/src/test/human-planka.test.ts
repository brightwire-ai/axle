/**
 * A human-audience tenant JWT is forwarded as signed X-Axle-Human-* headers.
 * A caller-supplied human header on a hashed tenant token is dropped.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { sha256Hex } from '../auth.js';
import {
  HUMAN_PLANKA_JWT_AUDIENCE,
  TENANT_JWT_AUDIENCE,
  TENANT_JWT_ISSUER,
  TenantJwtVerifier,
} from '../jwt.js';
import { createGateway } from '../server.js';
import { TenantSigner } from '../signing.js';

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = 1_800_000_000_000;

function mint(priv: import('node:crypto').KeyObject, claims: Record<string, unknown>) {
  const h = b64({ alg: 'EdDSA', typ: 'JWT' });
  const p = b64(claims);
  const s = sign(null, Buffer.from(`${h}.${p}`), priv).toString('base64url');
  return `${h}.${p}.${s}`;
}

test('human JWT is signed upstream; a caller human header on a hashed token is not', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  let headers: http.IncomingHttpHeaders = {};
  const upstream = http.createServer((req, res) => {
    headers = req.headers;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: '{}' }] },
      }),
    );
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  const port = (upstream.address() as { port: number }).port;
  const verifier = new TenantJwtVerifier([
    publicKey.export({ type: 'spki', format: 'pem' }) as string,
  ]);
  const handle = createGateway({
    policy: () => ({
      servers: {
        planka: { upstream: `http://127.0.0.1:${port}`, tools: { planka_create_comment: 'write' } },
      },
      policySets: { default: { defaultDecision: 'deny', tiers: { write: { decision: 'allow' } } } },
      tenants: { hub: { policySet: 'default', servers: ['planka'], rateLimitPerMinute: 1000 } },
    }),
    tokens: () => ({ hub: { sha256: sha256Hex('EXAMPLE-hub-token-0123456789abcdef') } }),
    audit: { write: () => undefined },
    signer: new TenantSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
    jwt: () => verifier,
    now: () => now,
  });
  const gateway = http.createServer((req, res) => void handle(req, res));
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', () => r()));
  const gport = (gateway.address() as { port: number }).port;
  const token = mint(privateKey, {
    iss: TENANT_JWT_ISSUER,
    aud: HUMAN_PLANKA_JWT_AUDIENCE,
    sub: 'tenant:hub',
    slug: 'hub',
    iat: now / 1000,
    nbf: now / 1000 - 30,
    exp: now / 1000 + 900,
    jti: 'j-human',
    human: { sub: 'sub-casey', email: 'casey@example.test' },
  });
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'planka_create_comment', arguments: { cardId: '1', text: 'x' } },
  });
  const sent = await fetch(`http://127.0.0.1:${gport}/mcp/planka`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'x-axle-human-subject': 'forged',
      'x-axle-human-email': 'forged@example.test',
    },
    body,
  });
  assert.equal(sent.status, 200);
  assert.equal(headers['x-axle-human-subject'], 'sub-casey');
  assert.equal(headers['x-axle-human-email'], 'casey@example.test');
  const sig = String(headers['x-axle-human-signature']);
  const [ver, ts, raw] = sig.split('.');
  assert.equal(ver, 'h1');
  const msg = Buffer.from(
    `hub\nsub-casey\ncasey@example.test\n${headers['x-axle-request-id']}\n${ts}`,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(verify(null, msg, publicKey, Buffer.from(raw!, 'base64url')), true);
  assert.equal(String(headers['x-axle-tenant-signature']).startsWith('v1.'), true);

  const hashed = await fetch(`http://127.0.0.1:${gport}/mcp/planka`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer EXAMPLE-hub-token-0123456789abcdef',
      'content-type': 'application/json',
      'x-axle-human-subject': 'sub-casey',
      'x-axle-human-email': 'casey@example.test',
    },
    body,
  });
  assert.equal(hashed.status, 200);
  assert.equal(headers['x-axle-human-subject'], undefined);
  assert.equal(headers['x-axle-human-email'], undefined);
  const plain = mint(privateKey, {
    iss: TENANT_JWT_ISSUER,
    aud: TENANT_JWT_AUDIENCE,
    sub: 'tenant:hub',
    slug: 'hub',
    iat: now / 1000 - 10,
    nbf: now / 1000 - 30,
    exp: now / 1000 + 900,
    jti: 'j-plain',
  });
  const plainRes = await fetch(`http://127.0.0.1:${gport}/mcp/planka`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${plain}`,
      'content-type': 'application/json',
      'x-axle-human-email': 'casey@example.test',
    },
    body,
  });
  assert.equal(plainRes.status, 200);
  assert.equal(headers['x-axle-human-email'], undefined);
  upstream.close();
  gateway.close();
});
