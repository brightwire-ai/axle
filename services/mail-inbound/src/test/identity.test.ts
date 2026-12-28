/** Identity provider: metadata server on gcp, Entra client credentials on azure; the attachment store uses it. */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AttachmentStore } from '../attachments.js';
import { AZURE_SCOPES, EXPIRY_MARGIN_MS, Identity, identityFromEnv } from '../identity.js';

function fakeEndpoints() {
  const calls: { url: string; method: string; body: string | null }[] = [];
  let n = 0;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : null });
    const u = new URL(url);
    if (u.hostname === 'metadata.example.test' || u.hostname === '169.254.169.254') {
      return Response.json({ access_token: `gcp-${++n}`, expires_in: 3600 });
    }
    if (u.hostname === 'login.microsoftonline.com') {
      const form = new URLSearchParams(String(init?.body));
      if (
        u.pathname !== '/tenant-1/oauth2/v2.0/token' ||
        form.get('client_assertion') !== 'projected-jwt'
      )
        return new Response('sensitive-echo', { status: 401 });
      return Response.json({ access_token: `az-${++n}-${form.get('scope')}`, expires_in: 3599 });
    }
    if (url.startsWith('https://storage.googleapis.com/upload/storage/v1/b/'))
      return new Response('{}', { status: 200 });
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('unexpected url ' + url);
  };
  return { fetchImpl, calls };
}

describe('identity provider', () => {
  it('gcp: the configured metadata endpoint, one token cached for every scope, refreshed inside the margin', async () => {
    const fake = fakeEndpoints();
    let t = 0;
    const id = identityFromEnv(
      {},
      { metadataUrl: 'http://metadata.example.test/token', fetch: fake.fetchImpl, nowMs: () => t },
    );
    assert.deepEqual(id.describe(), { provider: 'gcp', mode: 'metadata' });
    assert.equal(await id.token('objects'), 'gcp-1');
    assert.equal(await id.token('secrets'), 'gcp-1');
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.url, 'http://metadata.example.test/token');
    t = 3600 * 1000 - EXPIRY_MARGIN_MS + 1;
    assert.equal(await id.token(), 'gcp-2');
    assert.equal(new Identity({ fetch: fake.fetchImpl }).provider, 'gcp');
  });
  it('azure: client_credentials with the projected assertion, one cached token per scope, never the metadata server', async () => {
    const fake = fakeEndpoints();
    const env = {
      AXLE_CLOUD_PROVIDER: 'azure',
      AZURE_TENANT_ID: 'tenant-1',
      AZURE_CLIENT_ID: 'client-1',
      AZURE_FEDERATED_TOKEN_FILE: '/var/run/secrets/azure/tokens/azure-identity-token',
    };
    let reads = 0;
    const id = identityFromEnv(env, {
      metadataUrl: 'http://metadata.example.test/token',
      fetch: fake.fetchImpl,
      readFile: async (p) => {
        reads++;
        assert.equal(p, env.AZURE_FEDERATED_TOKEN_FILE);
        return 'projected-jwt\n';
      },
    });
    assert.deepEqual(id.describe(), {
      provider: 'azure',
      clientId: 'client-1',
      tenantId: 'tenant-1',
    });
    assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
    assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
    assert.equal(await id.token('graph'), `az-2-${AZURE_SCOPES.graph}`);
    assert.equal(
      await id.token('https://custom.example/.default'),
      'az-3-https://custom.example/.default',
    );
    assert.equal(reads, 3);
    const form = new URLSearchParams(fake.calls[0]?.body ?? '');
    assert.equal(
      fake.calls[0]?.url,
      'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token',
    );
    assert.equal(form.get('grant_type'), 'client_credentials');
    assert.equal(
      form.get('client_assertion_type'),
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    assert.equal(form.get('client_id'), 'client-1');
    assert.ok(fake.calls.every((c) => !c.url.includes('metadata')));
    const bad = identityFromEnv(
      { ...env, AZURE_TENANT_ID: 'other' },
      { fetch: fake.fetchImpl, readFile: async () => 'projected-jwt' },
    );
    await assert.rejects(bad.token('objects'), (e: Error) => e.message === 'entra token 401');
    assert.throws(
      () => identityFromEnv({ AXLE_CLOUD_PROVIDER: 'azure', AZURE_TENANT_ID: 't' }),
      /azure\.clientId is required/,
    );
    assert.throws(() => new Identity({ provider: 'aws' }), /unknown provider/);
  });
  it('the attachment store uploads with an Entra token on azure', async () => {
    const fake = fakeEndpoints();
    const env = {
      AXLE_CLOUD_PROVIDER: 'azure',
      AZURE_TENANT_ID: 'tenant-1',
      AZURE_CLIENT_ID: 'client-1',
      AZURE_FEDERATED_TOKEN_FILE: '/f',
    };
    const identity = identityFromEnv(env, {
      fetch: fake.fetchImpl,
      readFile: async () => 'projected-jwt',
    });
    const store = new AttachmentStore({
      bucketTemplate: 'example-{slug}-docs',
      prefix: 'inbound-mail/',
      maxBytes: 1024,
      metadataUrl: 'http://metadata.example.test/token',
      fetch: fake.fetchImpl,
      nowMs: () => 0,
      identity,
    });
    const out = await store.process('alpha', 'abc', [
      { filename: 'a.pdf', contentType: 'application/pdf', buffer: Buffer.from('x') },
    ]);
    assert.equal(out.length, 1);
    assert.ok(out[0]?.uri?.startsWith('gs://example-alpha-docs/'), JSON.stringify(out));
    assert.equal(fake.calls.filter((c) => c.url.includes('login.microsoftonline.com')).length, 1);
    assert.equal(fake.calls.filter((c) => c.url.includes('metadata')).length, 0);
  });
});
