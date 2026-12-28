import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { RenderAuth } from '../../render/src/auth.js';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { TenantJwtSigner } from '../src/jwt.js';
import { redact } from '../src/log.js';
import { RenderService } from '../src/renderservice.js';
import { Tokens } from '../src/tokens.js';
import { FakeAudit } from './fakes.js';

test('module credential: GSM-only provisioning, own HTML, isolation, immediate revocation, content-free audit', async () => {
  const rows = new Map();
  let delivered;
  const audit = new FakeAudit();
  const pool = {
    query: async (sql, a) => {
      if (sql.startsWith('INSERT')) {
        rows.set(a[2], { id: a[0], slug: a[1], kind: 'module', scopes: JSON.parse(a[5]) });
        return { rows: [] };
      }
      if (sql.startsWith('SELECT')) return { rows: rows.has(a[0]) ? [rows.get(a[0])] : [] };
      if (sql.includes('SET revoked_at')) {
        for (const [h, r] of rows) if (r.slug === a[0] && r.id === a[1]) rows.delete(h);
        return { rowCount: 1 };
      }
      return { rows: [] };
    },
  };
  const tokens = new Tokens({
    pool,
    audit,
    gcp: {
      secretExists: async () => true,
      addSecretVersion: async (name, value) => {
        delivered = value;
        assert.equal(name, 'tenant--acme--RENDER_MODULE_TOKEN');
        return '1';
      },
    },
  });
  for (const p of [
    { kind: 'tenant' },
    { kind: 'hub-agent', scopes: ['tokens:mint'] },
    { kind: 'module' },
  ])
    await assert.rejects(tokens.mintModule('acme', {}, p), (e) => e.status === 403);
  await assert.rejects(
    tokens.mintModule('acme', { return: true }, { kind: 'hub' }),
    (e) => e.status === 400,
  );
  const minted = await tokens.mintModule('acme', {}, { kind: 'hub' });
  assert.equal('token' in minted, false);
  assert.ok(rows.has(sha256Hex(delivered)));
  assert.equal(redact(delivered), '[REDACTED]');
  const authenticator = createAuthenticator({
    hubToken: 'hub-test',
    lookupTenantToken: (h) => tokens.lookup(h),
  });
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = new TenantJwtSigner({
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  const calls = [];
  const renders = new RenderService({
    url: 'http://render',
    signer,
    audit,
    fetch: async (_url, init) => {
      const id = new RenderAuth({ keys: [signer.publicKeyPem] }).verify(
        init.headers.authorization.slice(7),
      );
      assert.equal(id.slug, 'acme');
      assert.equal(id.caller, 'module');
      const payload = JSON.parse(
        Buffer.from(init.headers.authorization.split('.')[1], 'base64url'),
      );
      assert.ok(payload.exp - payload.iat <= 300);
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ artifact: { base64: 'cGRm' } }));
    },
  });
  const tenants = { mustExist: async () => ({ slug: 'acme' }) };
  const server = createServer(
    createHandler({ authenticator, router: buildRouter({ renders, tenants, tokens, audit }) }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const req = (path, method = 'POST', body = {}) =>
    fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${delivered}`, 'content-type': 'application/json' },
      ...(['POST', 'PUT'].includes(method) ? { body: JSON.stringify(body) } : {}),
    });
  try {
    assert.equal(
      (await req('/api/tenants/acme/render/html', 'POST', { html: '<p>private</p>' })).status,
      200,
    );
    for (const path of [
      '/api/tenants/globex/render/html',
      '/api/tenants/acme/render/diagram',
      '/api/tenants/acme/tokens',
      '/api/tenants/acme/module-render-tokens',
      '/api/tokens',
    ])
      assert.equal((await req(path)).status, 403, path);
    assert.equal((await req('/api/scopes', 'GET')).status, 403);
    assert.equal(
      (await req('/api/tenants/acme/render/html', 'POST', { tenant: 'globex' })).status,
      400,
    );
    assert.equal(calls.length, 1);
    const ev = audit.events.find((e) => e.event === 'render.performed');
    assert.equal(ev.data.caller, 'module');
    assert.match(ev.actor, /^module:acme:/);
    assert.ok(!JSON.stringify(audit.events).includes(delivered));
    assert.ok(!JSON.stringify(audit.events).includes('private'));
    await tokens.revoke('acme', minted.id, { kind: 'hub' });
    assert.equal((await req('/api/tenants/acme/render/html')).status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});
