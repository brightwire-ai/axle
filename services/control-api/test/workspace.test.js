import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { buildRouter } from '../src/app.js';
import { TenantJwtSigner } from '../src/jwt.js';

const context = {
  version: 1,
  actor: 'enrollment',
  kind: 'workload',
  connection: 'google',
  purpose: 'diagnostics',
  revision: 'r1',
};
const { privateKey } = generateKeyPairSync('ed25519');
const signer = new TenantJwtSigner({
  privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  now: () => 1700000000000,
});
const decode = (v) => JSON.parse(Buffer.from(v.token.split('.')[1], 'base64url'));

test('Workspace tokens bind context and cap lifetime, legacy mint remains tenant only', () => {
  const p = decode(signer.mintWorkspace('canary', context));
  assert.deepEqual(p.workspace, context);
  assert.equal(p.exp - p.iat, 300);
  assert.equal(p.slug, 'canary');
  assert.equal(p.aud, 'axle-workspace-gateway');
  assert.equal(decode(signer.mint('canary')).workspace, undefined);
  assert.equal(decode(signer.mint('canary', 99999, context)).exp - p.iat, 300);
  for (const bad of [
    null,
    {},
    { ...context, purpose: 'ingestion' },
    { ...context, extra: true },
    { ...context, version: 2 },
  ]) {
    assert.throws(() => signer.mintWorkspace('canary', bad), /invalid Workspace/);
  }
});

test('only the hub can mint diagnostic tokens; issued tokens never appear in audit', async () => {
  const records = [];
  const router = buildRouter({
    tenants: { mustExist: async () => ({}) },
    tenantJwt: signer,
    audit: { append: async (v) => records.push(v) },
  });
  const route = router.match('POST', '/api/tenants/canary/workspace-token');
  const call = (principal, body = context) =>
    route.route.handlers[0]({ principal, params: route.params, body });
  for (const principal of [
    { kind: 'tenant', slug: 'canary' },
    { kind: 'hub-agent', scopes: ['secrets:provision'] },
    { kind: 'human', binding: 'hub' },
    { kind: 'runner' },
  ]) {
    await assert.rejects(call(principal), (e) => e.status === 403);
  }
  assert.equal(records.length, 0);
  await assert.rejects(
    call({ kind: 'hub' }, { ...context, arbitrary: 'secret' }),
    (e) => e.status === 400,
  );
  const out = await call({ kind: 'hub' });
  assert.equal(out.status, 201);
  assert.deepEqual(decode(out.body).workspace, context);
  assert.equal(records.length, 1);
  assert.equal(JSON.stringify(records).includes(out.body.token), false);
});
