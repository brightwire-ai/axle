import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildMcpServer, createApp, TOOL_NAMES } from '../server.js';
import { TenantHeader } from '../tenant-header.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

test('manifest and SDK expose only the three read tools', () => {
  const manifest = readFileSync(new URL('../../tools.yaml', import.meta.url), 'utf8');
  const entries = [...manifest.matchAll(/- name: (\S+)\n\s+tier: (\S+)/g)];
  assert.deepEqual(entries.map((x) => x[1]).sort(), [...TOOL_NAMES].sort());
  assert.ok(entries.every((x) => x[2] === 'read'));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const server = buildMcpServer('alpha', new TenantResolver(new EnvCredSource({}))) as any;
  assert.deepEqual(Object.keys(server._registeredTools).sort(), [...TOOL_NAMES].sort());
});
test('signature is mandatory and tenant, request id and time are authenticated', () => {
  assert.throws(() => createApp({}), /signing public key/);
  const pair = generateKeyPairSync('ed25519'),
    now = Date.now(),
    request = 'test-request';
  const header = new TenantHeader({
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    now: () => now,
  });
  const signature = sign(null, Buffer.from(`alpha\n${request}\n${now}`), pair.privateKey).toString(
    'base64url',
  );
  const h = {
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': request,
    'x-axle-tenant-signature': `v1.${now}.${signature}`,
  };
  assert.equal(header.resolve(h), 'alpha');
  assert.equal(header.resolve({ ...h, 'x-axle-tenant': 'other' }), null);
  assert.equal(header.resolve({ ...h, 'x-axle-request-id': 'forged' }), null);
  assert.equal(header.resolve({ 'x-axle-tenant': 'alpha' }), null);
});

test('HTTP transport rejects unsigned calls and exposes the same tools to a signed tenant', async () => {
  const pair = generateKeyPairSync('ed25519');
  const { app } = createApp({
    AXLE_TENANT_PUBLIC_KEY: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'alpha',
  };
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
    params: {},
  });
  try {
    const unsigned = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers,
      body,
    });
    assert.equal(unsigned.status, 401);
    await unsigned.text();
    const now = Date.now(),
      request = 'transport-check';
    const sig = sign(null, Buffer.from(`alpha\n${request}\n${now}`), pair.privateKey).toString(
      'base64url',
    );
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      body,
      headers: {
        ...headers,
        'x-axle-request-id': request,
        'x-axle-tenant-signature': `v1.${now}.${sig}`,
      },
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    for (const name of TOOL_NAMES) assert.ok(text.includes(name));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
