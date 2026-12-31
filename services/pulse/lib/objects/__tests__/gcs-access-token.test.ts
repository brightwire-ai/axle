import { beforeEach, describe, expect, it, vi } from 'vitest';

const tokens = vi.hoisted(() => ({
  value: 'gcs-adc' as string | null | undefined,
  calls: 0,
}));

vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getClient() {
      return {
        getAccessToken: async () => {
          tokens.calls += 1;
          return { token: tokens.value };
        },
      };
    }
  },
}));

vi.mock('@google-cloud/storage', () => ({
  Storage: class {
    bucket() {
      return {};
    }
  },
}));

describe('gcsAccessToken', () => {
  beforeEach(() => {
    tokens.value = 'gcs-adc';
    tokens.calls = 0;
    vi.resetModules();
  });

  it('mints the ADC token without reading Storage.authClient', async () => {
    const { gcsAccessToken } = await import('../gcs');
    await expect(gcsAccessToken()).resolves.toBe('gcs-adc');
    expect(tokens.calls).toBe(1);
  });

  it('fails closed when ADC returns no token', async () => {
    tokens.value = '';
    const { gcsAccessToken } = await import('../gcs');
    await expect(gcsAccessToken()).rejects.toThrow('failed to obtain a tenant access token');
  });
});
