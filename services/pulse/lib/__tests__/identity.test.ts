import { describe, expect, it } from 'vitest';
import {
  AZURE_SCOPES,
  cloudProvider,
  EXPIRY_MARGIN_MS,
  Identity,
  identityFromEnv,
} from '../identity';

function fakeEndpoints() {
  const calls: { url: string; method: string; body: string | null }[] = [];
  let n = 0;
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? String(init.body) : null });
    const u = new URL(url);
    if (u.hostname === '169.254.169.254' || u.hostname === '127.0.0.1') {
      if ((init?.headers as Record<string, string> | undefined)?.['Metadata-Flavor'] !== 'Google')
        return new Response('{}', { status: 403 });
      return Response.json({ access_token: `gcp-${++n}`, expires_in: 3599 });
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
    return new Response('{}', { status: 404 });
  };
  return { fetchImpl, calls };
}

describe('identity provider', () => {
  it('names the provider from AXLE_CLOUD_PROVIDER, gcp by default', () => {
    expect(cloudProvider({})).toBe('gcp');
    expect(cloudProvider({ AXLE_CLOUD_PROVIDER: 'azure' })).toBe('azure');
    expect(() => cloudProvider({ AXLE_CLOUD_PROVIDER: 'aws' })).toThrow(/unknown provider/);
  });

  it('gcp: metadata token cached for every scope, refreshed inside the margin, endpoint override honoured', async () => {
    const fake = fakeEndpoints();
    let t = 0;
    const id = identityFromEnv({}, { fetch: fake.fetchImpl, nowMs: () => t });
    expect(id.describe()).toEqual({ provider: 'gcp', mode: 'metadata' });
    expect(await id.token('objects')).toBe('gcp-1');
    expect(await id.token('secrets')).toBe('gcp-1');
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].url).toBe(
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
    );
    t = 3599 * 1000 - EXPIRY_MARGIN_MS + 1;
    expect(await id.token()).toBe('gcp-2');
    const over = identityFromEnv(
      { GCE_METADATA_TOKEN_URL: 'http://127.0.0.1:1/token' },
      { fetch: fake.fetchImpl },
    );
    expect(await over.token()).toBe('gcp-3');
    expect(fake.calls.at(-1)?.url).toBe('http://127.0.0.1:1/token');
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
      fetch: fake.fetchImpl,
      readFile: async (p) => {
        reads++;
        expect(p).toBe(env.AZURE_FEDERATED_TOKEN_FILE);
        return 'projected-jwt\n';
      },
    });
    expect(id.describe()).toEqual({
      provider: 'azure',
      clientId: 'client-1',
      tenantId: 'tenant-1',
    });
    expect(await id.token('objects')).toBe(`az-1-${AZURE_SCOPES.objects}`);
    expect(await id.token('objects')).toBe(`az-1-${AZURE_SCOPES.objects}`);
    expect(await id.token('graph')).toBe(`az-2-${AZURE_SCOPES.graph}`);
    expect(await id.token('https://custom.example/.default')).toBe(
      'az-3-https://custom.example/.default',
    );
    expect(reads).toBe(3);
    const form = new URLSearchParams(fake.calls[0].body ?? '');
    expect(fake.calls[0].url).toBe('https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('client_assertion_type')).toBe(
      'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    );
    expect(form.get('client_id')).toBe('client-1');
    expect(fake.calls.every((c) => !c.url.includes('169.254.169.254'))).toBe(true);
    await Promise.all([id.token('secrets'), id.token('secrets')]);
    expect(
      fake.calls.filter((c) => c.body?.includes(encodeURIComponent(AZURE_SCOPES.secrets))),
    ).toHaveLength(1);
    id.invalidate('objects');
    expect(await id.token('objects')).toBe(`az-5-${AZURE_SCOPES.objects}`);
  });

  it('azure: errors name the stage and never carry the assertion or the response body; settings checked up front', async () => {
    const fake = fakeEndpoints();
    const bad = new Identity({
      provider: 'azure',
      azure: { tenantId: 'other', clientId: 'c', federatedTokenFile: '/f' },
      fetch: fake.fetchImpl,
      readFile: async () => 'projected-jwt',
    });
    await expect(bad.token('objects')).rejects.toThrow(/^entra token: 401$/);
    const empty = new Identity({
      provider: 'azure',
      azure: { tenantId: 'tenant-1', clientId: 'c', federatedTokenFile: '/f' },
      fetch: fake.fetchImpl,
      readFile: async () => '',
    });
    await expect(empty.token('objects')).rejects.toThrow(/federated token file is empty/);
    expect(() => identityFromEnv({ AXLE_CLOUD_PROVIDER: 'azure', AZURE_TENANT_ID: 't' })).toThrow(
      /azure\.clientId is required/,
    );
    expect(() => new Identity({ provider: 'aws' })).toThrow(/unknown provider/);
  });
});
