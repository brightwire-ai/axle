/** Gateway identity: verifying mode refuses unsigned, tampered, and stale tenant headers. */

import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../server.js';
import { TenantHeader } from '../tenant-header.js';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signV1(slug: string, reqId: string, ts: number, key = privateKey): string {
  const signature = sign(null, Buffer.from(`${slug}\n${reqId}\n${ts}`, 'utf8'), key).toString(
    'base64url',
  );
  return `v1.${ts}.${signature}`;
}

test('verifying tenant header accepts a fresh v1 signature and refuses unsigned or tampered headers', () => {
  const now = 1_700_000_000_000;
  const th = new TenantHeader({ publicKeyPem, now: () => now });
  assert.equal(th.verifying, true);

  const reqId = 'req-1';
  const good = {
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': reqId,
    'x-axle-tenant-signature': signV1('alpha', reqId, now),
  };
  assert.equal(th.resolve(good), 'alpha');
  assert.equal(th.resolve({ 'x-axle-tenant': 'alpha' }), null);
  assert.equal(th.resolve({ ...good, 'x-axle-tenant': 'beta' }), null);
  assert.equal(
    th.resolve({
      ...good,
      'x-axle-tenant-signature': signV1('alpha', reqId, now - 400_000),
    }),
    null,
  );
  const forged = generateKeyPairSync('ed25519');
  assert.equal(
    th.resolve({
      ...good,
      'x-axle-tenant-signature': signV1('alpha', reqId, now, forged.privateKey),
    }),
    null,
  );
});

test('HTTP MCP refuses unsigned tenant headers when a gateway public key is configured', async () => {
  const { app } = createApp({
    AXLE_TENANT_PUBLIC_KEY: publicKeyPem,
    AWS__ALPHA__AWS_ACCESS_KEY_ID: 'key-alpha',
    AWS__ALPHA__AWS_SECRET_ACCESS_KEY: 'sec-alpha',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
  const post = (extra: Record<string, string>) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...extra,
      },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post({ 'x-axle-tenant': 'alpha' })).status, 401);

    const ts = Date.now();
    const reqId = 'req-http';
    const signed = await post({
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': reqId,
      'x-axle-tenant-signature': signV1('alpha', reqId, ts),
    });
    assert.equal(signed.status, 200);

    const tampered = await post({
      'x-axle-tenant': 'beta',
      'x-axle-request-id': reqId,
      'x-axle-tenant-signature': signV1('alpha', reqId, ts),
    });
    assert.equal(tampered.status, 401);
  } finally {
    srv.close();
  }
});
