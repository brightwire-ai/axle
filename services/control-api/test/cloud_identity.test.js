import assert from 'node:assert/strict';
import test from 'node:test';
import { AZURE_SCOPES, createIdentity, EXPIRY_MARGIN_MS, Identity } from '../src/cloud/identity.js';

/** Fake metadata server + Entra authority behind a fetch() double. */
function fakeEndpoints() {
  const calls = [];
  const json = (status, body) => ({
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? String(init.body) : null,
    });
    if (u.hostname === '169.254.169.254') {
      if (init.headers?.['metadata-flavor'] !== 'Google') return json(403, {});
      return json(200, { access_token: `gcp-${++n}`, expires_in: 3599, token_type: 'Bearer' });
    }
    if (u.hostname === 'login.microsoftonline.com') {
      const form = new URLSearchParams(String(init.body));
      if (
        u.pathname !== '/tenant-1/oauth2/v2.0/token' ||
        form.get('client_assertion') !== 'projected-jwt'
      )
        return json(401, { error: 'invalid_client' });
      return json(200, {
        access_token: `az-${++n}-${form.get('scope')}`,
        expires_in: 3599,
        token_type: 'Bearer',
      });
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test('gcp provider: metadata token cached for every scope, refreshed inside the expiry margin', async () => {
  const fake = fakeEndpoints();
  let t = 0;
  const id = new Identity({ provider: 'gcp', fetchImpl: fake.fetchImpl, now: () => t });
  assert.deepEqual(id.describe(), { provider: 'gcp', mode: 'metadata' });
  assert.equal(await id.token('objects'), 'gcp-1');
  assert.equal(await id.token('secrets'), 'gcp-1', 'scope is ignored on gcp');
  assert.equal(await id.token(), 'gcp-1');
  assert.equal(fake.calls.length, 1);
  t = 3599 * 1000 - EXPIRY_MARGIN_MS + 1;
  assert.equal(await id.token('objects'), 'gcp-2', 'refreshed five minutes before expiry');
  assert.equal(fake.calls.length, 2);
});

test('azure provider: client_credentials with the projected assertion, one cached token per scope', async () => {
  const fake = fakeEndpoints();
  let reads = 0;
  const id = new Identity({
    provider: 'azure',
    azure: {
      tenantId: 'tenant-1',
      clientId: 'client-1',
      federatedTokenFile: '/var/run/secrets/azure/tokens/azure-identity-token',
      authorityHost: 'https://login.microsoftonline.com/',
    },
    fetchImpl: fake.fetchImpl,
    readFileImpl: async (p) => {
      reads++;
      assert.equal(p, '/var/run/secrets/azure/tokens/azure-identity-token');
      return 'projected-jwt\n';
    },
  });
  assert.deepEqual(id.describe(), {
    provider: 'azure',
    clientId: 'client-1',
    tenantId: 'tenant-1',
  });
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`, 'cached');
  assert.equal(await id.token('secrets'), `az-2-${AZURE_SCOPES.secrets}`);
  assert.equal(
    await id.token('https://custom.example/.default'),
    'az-3-https://custom.example/.default',
    'full scope strings pass through',
  );
  const [first] = fake.calls;
  assert.equal(first.method, 'POST');
  assert.equal(first.url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  const form = new URLSearchParams(first.body);
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(form.get('client_id'), 'client-1');
  assert.equal(
    form.get('client_assertion_type'),
    'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  );
  assert.equal(form.get('scope'), AZURE_SCOPES.objects);
  assert.equal(reads, 3, 'the assertion is re-read for every exchange, never cached');
  assert.ok(
    fake.calls.every((c) => !c.url.includes('169.254.169.254')),
    'the metadata server is never called on azure',
  );
  // concurrent callers share one exchange
  const id2 = new Identity({
    provider: 'azure',
    azure: { tenantId: 'tenant-1', clientId: 'client-1', federatedTokenFile: '/f' },
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt',
  });
  const before = fake.calls.length;
  await Promise.all([id2.token('graph'), id2.token('graph'), id2.token('graph')]);
  assert.equal(fake.calls.length - before, 1);
});

test('azure provider: errors name the stage and never leak the assertion; required settings are checked up front', async () => {
  const fake = fakeEndpoints();
  const id = new Identity({
    provider: 'azure',
    azure: { tenantId: 'other', clientId: 'c', federatedTokenFile: '/f' },
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt',
  });
  await assert.rejects(
    id.token('objects'),
    (err) => err.message === 'entra token: 401' && !err.message.includes('projected-jwt'),
  );
  const empty = new Identity({
    provider: 'azure',
    azure: { tenantId: 'tenant-1', clientId: 'c', federatedTokenFile: '/f' },
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => '  ',
  });
  await assert.rejects(empty.token('objects'), /federated token file is empty/);
  assert.throws(
    () => new Identity({ provider: 'azure', azure: { tenantId: 't' } }),
    /azure\.clientId is required/,
  );
  assert.throws(() => new Identity({ provider: 'aws' }), /unknown provider/);
  const gcpDown = new Identity({
    provider: 'gcp',
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  await assert.rejects(gcpDown.token(), /metadata token: 500/);
});

test('createIdentity reads config.cloud', async () => {
  const fake = fakeEndpoints();
  const gcp = createIdentity({ cloud: { provider: 'gcp', azure: {} }, fetchImpl: fake.fetchImpl });
  assert.equal(gcp.provider, 'gcp');
  const az = createIdentity({
    cloud: {
      provider: 'azure',
      azure: {
        tenantId: 'tenant-1',
        clientId: 'c',
        federatedTokenFile: '/f',
        authorityHost: 'https://login.microsoftonline.com',
      },
    },
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt',
  });
  assert.equal(az.provider, 'azure');
  assert.match(await az.token('secrets'), /^az-1-/);
});
