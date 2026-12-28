// Pod identity embedded in build.js (plan unit A2): metadata server on gcp, Entra client credentials on azure.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Identity, identityFromEnv, AZURE_SCOPES } = require('../build.js');

function fakeEndpoints() {
  const calls = [];
  const json = (status, body) => ({ ok: status < 300, status, json: async () => body });
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      body: init.body ? String(init.body) : null,
    });
    if (u.hostname === '169.254.169.254' || u.hostname === '127.0.0.1')
      return json(200, { access_token: `gcp-${++n}`, expires_in: 3599 });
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

test('gcp (default): GCS_ACCESS_TOKEN short-circuits; GCE_METADATA_TOKEN_URL overrides; one cached token for every scope', async () => {
  const fake = fakeEndpoints();
  assert.strictEqual(
    await identityFromEnv({ GCS_ACCESS_TOKEN: 'static' }, { fetchImpl: fake.fetchImpl }).token(
      'objects',
    ),
    'static',
  );
  const id = identityFromEnv(
    { GCE_METADATA_TOKEN_URL: 'http://127.0.0.1:1/token' },
    { fetchImpl: fake.fetchImpl },
  );
  assert.deepStrictEqual(id.describe(), { provider: 'gcp', mode: 'metadata' });
  assert.strictEqual(await id.token('objects'), 'gcp-1');
  assert.strictEqual(await id.token('secrets'), 'gcp-1');
  assert.strictEqual(fake.calls.length, 1);
  assert.strictEqual(fake.calls[0].url, 'http://127.0.0.1:1/token');
  assert.strictEqual(await identityFromEnv({}, { fetchImpl: fake.fetchImpl }).token(), 'gcp-2');
  assert.strictEqual(
    fake.calls[1].url,
    'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
  );
});

test('azure: client_credentials with the projected assertion, one cached token per scope, no metadata server, no secret in errors', async () => {
  const fake = fakeEndpoints();
  const env = {
    AXLE_CLOUD_PROVIDER: 'azure',
    AZURE_TENANT_ID: 'tenant-1',
    AZURE_CLIENT_ID: 'client-1',
    AZURE_FEDERATED_TOKEN_FILE: '/f',
    GCS_ACCESS_TOKEN: 'ignored',
  };
  const id = identityFromEnv(env, {
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt\n',
  });
  assert.strictEqual(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.strictEqual(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.strictEqual(await id.token('graph'), `az-2-${AZURE_SCOPES.graph}`);
  const form = new URLSearchParams(fake.calls[0].body);
  assert.strictEqual(
    fake.calls[0].url,
    'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token',
  );
  assert.strictEqual(form.get('grant_type'), 'client_credentials');
  assert.strictEqual(
    form.get('client_assertion_type'),
    'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  );
  assert.ok(fake.calls.every((c) => !c.url.includes('169.254.169.254')));
  await assert.rejects(
    identityFromEnv(
      { ...env, AZURE_TENANT_ID: 'other' },
      { fetchImpl: fake.fetchImpl, readFileImpl: async () => 'projected-jwt' },
    ).token(),
    (e) => e.message === 'entra token -> HTTP 401',
  );
  assert.throws(
    () => new Identity({ provider: 'azure', azure: { tenantId: 't' } }),
    /azure\.clientId is required/,
  );
  assert.throws(() => identityFromEnv({ AXLE_CLOUD_PROVIDER: 'aws' }), /unknown provider/);
});
