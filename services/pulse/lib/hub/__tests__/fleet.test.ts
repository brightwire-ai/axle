import { describe, expect, it, vi } from 'vitest';
import { getHubFleet } from '../fleet';

describe('hub fleet Control API read model', () => {
  it('joins registered tenants with their latest telemetry using only the service token', async () => {
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      expect(init.headers).toMatchObject({ authorization: 'Bearer hub-read-token' });
      if (url.endsWith('/api/tenants'))
        return new Response(
          JSON.stringify([
            { slug: 'canary', displayName: 'Canary', profile: 'standard', packVersion: '0.1' },
            { slug: 'brightwire', displayName: 'Brightwire', profile: 'regulated' },
          ]),
          { status: 200 },
        );
      if (url.includes('/canary/telemetry'))
        return new Response(
          JSON.stringify({
            latest: {
              health: 'ok',
              drift: false,
              reportedAt: '2026-10-01T00:00:00Z',
              packVersion: '0.2',
            },
          }),
          { status: 200 },
        );
      return new Response('unavailable', { status: 503 });
    }) as unknown as typeof fetch;
    const rows = await getHubFleet({
      baseUrl: 'http://control-api:8080',
      token: 'hub-read-token',
      fetchImpl,
    });
    expect(rows).toEqual([
      {
        slug: 'canary',
        name: 'Canary',
        profile: 'standard',
        packVersion: '0.2',
        health: 'ok',
        drift: false,
        reportedAt: '2026-10-01T00:00:00Z',
      },
      {
        slug: 'brightwire',
        name: 'Brightwire',
        profile: 'regulated',
        packVersion: '—',
        health: 'unknown',
        drift: null,
        reportedAt: null,
        telemetryError: 'Telemetry unavailable',
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('fails closed without a token or when the tenant list is malformed', async () => {
    await expect(getHubFleet({ baseUrl: 'http://control-api', token: '' })).rejects.toThrow(
      /not configured/,
    );
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify([{ slug: '../../secrets' }]), { status: 200 }),
    ) as unknown as typeof fetch;
    await expect(
      getHubFleet({ baseUrl: 'http://control-api', token: 'token', fetchImpl }),
    ).rejects.toThrow(/invalid tenant slug/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
