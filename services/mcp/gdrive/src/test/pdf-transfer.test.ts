import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { createApp } from '../server.js';
import { FakeGoogle } from './fake-google.js';

test('binary PDF endpoint requires a signed tenant and enforces the existing Drive allowlist', async () => {
  const fake = new FakeGoogle();
  await fake.start();
  const sa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const gateway = generateKeyPairSync('ed25519');
  const email = 'alpha-docs@example-project.iam.gserviceaccount.com';
  fake.registerKey(email, sa.publicKey.export({ type: 'spki', format: 'pem' }) as string);
  const { app } = createApp({
    ...fake.env(),
    GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: JSON.stringify({
      type: 'service_account',
      private_key_id: 'k1',
      private_key: sa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      client_email: email,
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
    AXLE_TENANT_PUBLIC_KEY: gateway.publicKey.export({ type: 'spki', format: 'pem' }) as string,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    (server.address() as any).port
  }/internal/pdf/`;
  const ts = String(Date.now()),
    reqId = 'binary-test';
  const signature = sign(
    null,
    Buffer.from(`alpha\nmain\n${reqId}\n${ts}`),
    gateway.privateKey,
  ).toString('base64url');
  const headers = {
    'x-axle-tenant': 'alpha',
    'x-axle-persona': 'main',
    'x-axle-request-id': reqId,
    'x-axle-tenant-signature': `v2.${ts}.${signature}`,
  };
  try {
    assert.equal(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      (await fetch(base + 'file-alpha-deck', { headers: { 'x-axle-tenant': 'alpha' } })).status,
      401,
    );
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    const r = await fetch(base + 'file-alpha-deck', { headers });
    assert.equal(r.status, 200);
    const bytes = Buffer.from(await r.arrayBuffer());
    assert.deepEqual(bytes, Buffer.from(fake.fixture.media['file-alpha-deck']));
    assert.equal(
      r.headers.get('x-source-sha256'),
      createHash('sha256').update(bytes).digest('hex'),
    );
    fake.seen.length = 0;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    assert.equal((await fetch(base + 'doc-outside', { headers })).status, 400);
    assert.ok(!fake.seen.some((x) => x.path.includes('alt=media')));
    assert.equal(
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      (await fetch(base + 'file-alpha-deck', { headers: { ...headers, 'x-axle-tenant': 'beta' } }))
        .status,
      401,
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await fake.stop();
  }
});
