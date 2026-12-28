// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Identity, identityFromEnv, AZURE_SCOPES, EXPIRY_MARGIN_MS } = require('../src/identity');
const { accessToken } = require('../src/gcs');

function fakeEndpoints() {
  const calls = [];
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      headers: init.headers || {},
      body: init.body ? String(init.body) : null,
    });
    if (u.hostname === '169.254.169.254' || u.hostname === '127.0.0.1') {
      if (init.headers?.['Metadata-Flavor'] !== 'Google') return json(403, {});
      return json(200, { access_token: `gcp-${++n}`, expires_in: 3599 });
    }
    if (u.hostname === 'login.microsoftonline.com') {
      const form = new URLSearchParams(String(init.body));
      if (
        u.pathname !== '/tenant-1/oauth2/v2.0/token' ||
        form.get('client_assertion') !== 'projected-jwt'
      )
        return json(401, {});
      return json(200, { access_token: `az-${++n}-${form.get('scope')}`, expires_in: 3599 });
    }
    return json(404, {});
  };
  return { fetchImpl, calls };
}

test('gcp: metadata token cached for every scope, refreshed inside the margin; GCS_ACCESS_TOKEN short-circuits', async () => {
  const fake = fakeEndpoints();
  let t = 0;
  const id = new Identity({ provider: 'gcp', fetchImpl: fake.fetchImpl, now: () => t });
  assert.equal(await id.token('objects'), 'gcp-1');
  assert.equal(await id.token('secrets'), 'gcp-1');
  assert.equal(fake.calls.length, 1);
  t = 3599 * 1000 - EXPIRY_MARGIN_MS + 1;
  assert.equal(await id.token(), 'gcp-2');
  const env = { GCS_ACCESS_TOKEN: 'static-tok' };
  assert.equal(await accessToken({ env, fetchImpl: fake.fetchImpl }), 'static-tok');
  assert.equal(
    await accessToken({
      env: { GCE_METADATA_TOKEN_URL: 'http://127.0.0.1:1/token' },
      fetchImpl: fake.fetchImpl,
    }),
    'gcp-3',
  );
  assert.equal(fake.calls.at(-1).url, 'http://127.0.0.1:1/token');
});

test('azure: client_credentials with the projected assertion, one cached token per scope; errors carry no secret', async () => {
  const fake = fakeEndpoints();
  const env = {
    AXLE_CLOUD_PROVIDER: 'azure',
    AZURE_TENANT_ID: 'tenant-1',
    AZURE_CLIENT_ID: 'client-1',
    AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/azure/tokens/azure-identity-token',
    GCS_ACCESS_TOKEN: 'ignored-on-azure',
  };
  const id = identityFromEnv(env, {
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt\n',
  });
  assert.deepEqual(id.describe(), {
    provider: 'azure',
    clientId: 'client-1',
    tenantId: 'tenant-1',
  });
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.equal(await id.token('graph'), `az-2-${AZURE_SCOPES.graph}`);
  const form = new URLSearchParams(fake.calls[0].body);
  assert.equal(fake.calls[0].url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(
    form.get('client_assertion_type'),
    'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  );
  assert.ok(fake.calls.every((c) => !c.url.includes('169.254.169.254')));
  const bad = identityFromEnv(
    { ...env, AZURE_TENANT_ID: 'other' },
    { fetchImpl: fake.fetchImpl, readFileImpl: async () => 'projected-jwt' },
  );
  await assert.rejects(bad.token('objects'), (e) => e.message === 'entra token -> HTTP 401');
  assert.throws(
    () => identityFromEnv({ AXLE_CLOUD_PROVIDER: 'azure', AZURE_TENANT_ID: 't' }),
    /azure\.clientId is required/,
  );
  assert.throws(() => identityFromEnv({ AXLE_CLOUD_PROVIDER: 'aws' }), /unknown provider/);
});
