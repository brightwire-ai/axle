import { describe, expect, it } from 'vitest';
import { hasTenantIdentity, identityMode } from '@/lib/objects';

describe('tenant identity gate', () => {
  it('is off without an explicit credential source', () => {
    expect(hasTenantIdentity({})).toBe(false);
    expect(identityMode({})).toBe('none');
    expect(hasTenantIdentity({ GOOGLE_APPLICATION_CREDENTIALS: '  ' })).toBe(false);
    expect(
      hasTenantIdentity({ PULSE_IDENTITY_MODE: 'none', GOOGLE_APPLICATION_CREDENTIALS: '/x' }),
    ).toBe(false);
  });
  it("follows the chart's explicit mode", () => {
    expect(identityMode({ PULSE_IDENTITY_MODE: 'metadata' })).toBe('metadata');
    expect(identityMode({ PULSE_IDENTITY_MODE: 'credential-file' })).toBe('credential-file');
    expect(identityMode({ PULSE_IDENTITY_MODE: 'bogus' })).toBe('none');
    expect(hasTenantIdentity({ PULSE_IDENTITY_MODE: 'metadata' })).toBe(true);
  });
  it('infers the mode from the credential configuration or the dev override', () => {
    expect(
      identityMode({
        GOOGLE_APPLICATION_CREDENTIALS: '/var/run/secrets/axle/gcp/credential-configuration.json',
      }),
    ).toBe('credential-file');
    expect(identityMode({ PULSE_ALLOW_ADC: 'true' })).toBe('adc');
  });
});

describe('access token on azure', () => {
  it("comes from the identity provider's objects scope, not the Storage SDK", async () => {
    const saved = { ...process.env };
    const originalFetch = globalThis.fetch;
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'wi-'));
    const file = join(dir, 'azure-identity-token');
    await writeFile(file, 'projected-jwt\n');
    const urls: string[] = [];
    try {
      process.env.AXLE_CLOUD_PROVIDER = 'azure';
      process.env.AZURE_TENANT_ID = 'tenant-1';
      process.env.AZURE_CLIENT_ID = 'client-1';
      process.env.AZURE_FEDERATED_TOKEN_FILE = file;
      delete process.env.PULSE_IDENTITY_MODE;
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        urls.push(String(url));
        const form = new URLSearchParams(String(init?.body));
        expect(form.get('client_assertion')).toBe('projected-jwt');
        return Response.json({ access_token: 'az-objects', expires_in: 3599 });
      }) as typeof fetch;
      const { getAccessToken } = await import('../objects');
      expect(await getAccessToken()).toBe('az-objects');
      expect(urls).toEqual(['https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token']);
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
