import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearTokenCache, getAppToken, listSites } from '../graph.js';
import { EnvCredSource, type TenantCreds, TenantResolver } from '../tenants.js';

const gsa = 'sp-docs-example@axle-project.iam.gserviceaccount.com';
const creds: TenantCreds = {
  slug: 'alpha',
  tenantId: 'tenant',
  clientId: 'client',
  clientSecret: '',
  federatedGsaEmail: gsa,
  siteAllowlist: [],
};

test('keyless configuration requires exactly one credential, validates identity and observes rotation', () => {
  const env = {
    MSFT__ALPHA__TENANT_ID: 'tenant',
    MSFT__ALPHA__CLIENT_ID: 'client',
    MSFT__ALPHA__FEDERATED_GSA_EMAIL: gsa,
    MSFT__ALPHA__CLIENT_SECRET: '',
    MSFT__ALPHA__SITE_ALLOWLIST: 'example.sharepoint.com:/sites/Approved',
  };
  const resolver = new TenantResolver(new EnvCredSource(env));
  assert.equal(resolver.credsFor('alpha').federatedGsaEmail, gsa);
  env.MSFT__ALPHA__CLIENT_SECRET = 'legacy';
  assert.throws(() => resolver.credsFor('alpha'), /exactly one/);
  env.MSFT__ALPHA__CLIENT_SECRET = '';
  env.MSFT__ALPHA__FEDERATED_GSA_EMAIL = 'https://attacker.invalid';
  assert.throws(() => resolver.credsFor('alpha'), /Invalid/);
  env.MSFT__ALPHA__FEDERATED_GSA_EMAIL = '';
  assert.throws(() => resolver.credsFor('alpha'), /not configured/);
});

test('federation uses fixed endpoints and audience, never sends a client secret; cache isolates tenants and rotations', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  clearTokenCache();
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    const headers = new Headers(init?.headers);
    if (String(url).startsWith('http://metadata.google.internal/')) {
      assert.equal(headers.get('Metadata-Flavor'), 'Google');
      return Response.json({ access_token: 'google-access' });
    }
    if (String(url).startsWith('https://iamcredentials.googleapis.com/')) {
      assert.equal(headers.get('Authorization'), 'Bearer google-access');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        audience: 'api://AzureADTokenExchange',
        includeEmail: true,
      });
      return Response.json({ token: 'google-assertion' });
    }
    assert.equal(String(url), 'https://login.microsoftonline.com/tenant/oauth2/v2.0/token');
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get('client_assertion'), 'google-assertion');
    assert.equal(
      form.get('client_assertion_type'),
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    assert.equal(form.has('client_secret'), false);
    return Response.json({ access_token: 'entra-access', expires_in: 3600 });
  };
  try {
    assert.equal(await getAppToken(creds), 'entra-access');
    await getAppToken(creds);
    assert.equal(calls, 3);
    await getAppToken({ ...creds, slug: 'beta' });
    await getAppToken({
      ...creds,
      federatedGsaEmail: 'sp-docs-rotated@axle-project.iam.gserviceaccount.com',
    });
    assert.equal(calls, 9);
  } finally {
    globalThis.fetch = original;
    clearTokenCache();
  }
});

test('each failed auth stage stops the exchange without exposing response bodies or falling back', async () => {
  const original = globalThis.fetch;
  try {
    for (const failAt of [1, 2, 3]) {
      clearTokenCache();
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return calls === failAt
          ? new Response('sensitive-provider-echo', { status: 403 })
          : Response.json(calls === 1 ? { access_token: 'google-access' } : { token: 'assertion' });
      };
      await assert.rejects(
        getAppToken(creds),
        (e: Error) => /HTTP 403/.test(e.message) && !/sensitive-provider-echo/.test(e.message),
      );
      assert.equal(calls, failAt);
    }
  } finally {
    globalThis.fetch = original;
    clearTokenCache();
  }
});

test('rotating a legacy secret cannot reuse its previous access token', async () => {
  const original = globalThis.fetch;
  let calls = 0;
  clearTokenCache();
  globalThis.fetch = async () => {
    calls++;
    return Response.json({ access_token: `token-${calls}`, expires_in: 3600 });
  };
  try {
    const legacy = { ...creds, federatedGsaEmail: undefined, clientSecret: 'old' };
    assert.equal(await getAppToken(legacy), 'token-1');
    assert.equal(await getAppToken({ ...legacy, clientSecret: 'new' }), 'token-2');
  } finally {
    globalThis.fetch = original;
    clearTokenCache();
  }
});

test('malformed identity responses cannot leak assertions through JSON parser errors', async () => {
  const original = globalThis.fetch;
  try {
    for (const failAt of [1, 2, 3]) {
      clearTokenCache();
      let calls = 0;
      globalThis.fetch = async () => {
        calls++;
        return calls === failAt
          ? new Response('sensitive-assertion-not-json')
          : Response.json(calls === 1 ? { access_token: 'access' } : { token: 'assertion' });
      };
      await assert.rejects(
        getAppToken(creds),
        (e: Error) => /malformed/.test(e.message) && !/sensitive-assertion/.test(e.message),
      );
      assert.equal(calls, failAt);
    }
  } finally {
    globalThis.fetch = original;
    clearTokenCache();
  }
});

test('selected-site discovery resolves only enrolled roots, filters search and propagates native denial', async () => {
  const original = globalThis.fetch;
  const paths: string[] = [];
  let denied = false;
  clearTokenCache();
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith('http://metadata.google.internal/'))
      return Response.json({ access_token: 'access' });
    if (u.startsWith('https://iamcredentials.googleapis.com/'))
      return Response.json({ token: 'assertion' });
    if (u.startsWith('https://login.microsoftonline.com/'))
      return Response.json({ access_token: 'entra', expires_in: 3600 });
    paths.push(u);
    assert.ok(!u.includes('?search='));
    if (denied) return new Response('denied', { status: 403 });
    const name = u.endsWith('/Engineering') ? 'Engineering' : 'Sales';
    return Response.json({
      id: name,
      name,
      webUrl: `https://example.sharepoint.com/sites/${name}`,
    });
  };
  try {
    const selected = {
      ...creds,
      siteAllowlist: [
        'example.sharepoint.com:/sites/Engineering',
        'example.sharepoint.com:/sites/Sales',
      ],
    };
    assert.equal((await listSites(selected)).items.length, 2);
    assert.deepEqual(
      (await listSites(selected, 'engineer')).items.map((s) => s.name),
      ['Engineering'],
    );
    assert.equal(paths.length, 4);
    denied = true;
    await assert.rejects(listSites(selected), /403/);
    await assert.rejects(listSites(creds), /explicit site roots/);
  } finally {
    globalThis.fetch = original;
    clearTokenCache();
  }
});

test('on Azure Workload Identity the projected token is the assertion: no metadata server, no iamcredentials', async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { googleAssertion, workloadIdentityAssertion } = await import('../federation.js');
  const dir = await mkdtemp(join(tmpdir(), 'wi-'));
  const file = join(dir, 'azure-identity-token');
  await writeFile(file, 'projected.jwt.token\n');
  const original = globalThis.fetch;
  const saved = process.env.AZURE_FEDERATED_TOKEN_FILE;
  const urls: string[] = [];
  clearTokenCache();
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    assert.equal(String(url), 'https://login.microsoftonline.com/tenant/oauth2/v2.0/token');
    const form = new URLSearchParams(String(init?.body));
    assert.equal(form.get('client_assertion'), 'projected.jwt.token');
    assert.equal(
      form.get('client_assertion_type'),
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    return Response.json({ access_token: 'entra-access', expires_in: 3600 });
  };
  try {
    assert.equal(await workloadIdentityAssertion({}), null);
    assert.equal(
      await workloadIdentityAssertion({ AZURE_FEDERATED_TOKEN_FILE: file }),
      'projected.jwt.token',
    );
    await assert.rejects(
      workloadIdentityAssertion({ AZURE_FEDERATED_TOKEN_FILE: join(dir, 'missing') }),
      /unreadable/,
    );
    assert.equal(
      await googleAssertion(gsa, { AZURE_FEDERATED_TOKEN_FILE: file }),
      'projected.jwt.token',
    );
    process.env.AZURE_FEDERATED_TOKEN_FILE = file;
    assert.equal(await getAppToken(creds), 'entra-access');
    assert.deepEqual(urls, ['https://login.microsoftonline.com/tenant/oauth2/v2.0/token']);
  } finally {
    globalThis.fetch = original;
    if (saved === undefined) delete process.env.AZURE_FEDERATED_TOKEN_FILE;
    else process.env.AZURE_FEDERATED_TOKEN_FILE = saved;
    clearTokenCache();
  }
});
