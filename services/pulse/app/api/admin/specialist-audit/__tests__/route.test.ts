import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  calls: [] as string[],
  status: 200,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/control-api', async (orig) => {
  const real = await orig<typeof import('@/lib/control-api')>();
  return {
    ...real,
    controlApi: () =>
      new real.ControlApiClient({
        baseUrl: 'http://control-api.test',
        slug: 'sample',
        token: 'synthetic-tenant-token',
        fetchImpl: (async (url, init) => {
          state.calls.push(String(url));
          // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
          expect((init?.headers as Record<string, string>).authorization).toBe(
            'Bearer synthetic-tenant-token',
          );
          return new Response(
            JSON.stringify(
              state.status === 200
                ? {
                    ingestConfigured: true,
                    events: [
                      {
                        id: 'event-1',
                        ts: '2026-11-03T12:00:00Z',
                        tenant: 'sample',
                        requestId: 'request-1',
                        persona: 'website',
                        specialist: 'website',
                        actor: null,
                        actorState: 'no-actor',
                        reason: 'no-actor',
                        decision: 'allow',
                        status: 200,
                        sourceReadAttempts: 1,
                        content: 'PRIVATE CONTENT',
                        arguments: { token: 'PRIVATE TOKEN' },
                        secret: 'PRIVATE SECRET',
                      },
                      { id: 'event-2', tenant: 'other', specialist: 'other-specialist' },
                    ],
                  }
                : { error: 'unavailable' },
            ),
            { status: state.status },
          );
        }) as typeof fetch,
      }),
  };
});

import { GET } from '../route';

beforeEach(() => {
  state.user = { id: 'admin', roles: ['pulse-admin'] };
  state.calls = [];
  state.status = 200;
  process.env.PULSE_MODE = 'spoke';
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});
it('uses configured tenant server credentials and strips content and other tenants', async () => {
  const res = await GET();
  expect(res.status).toBe(200);
  const text = await res.text();
  expect(JSON.parse(text).events).toHaveLength(1);
  expect(JSON.parse(text).ingestConfigured).toBe(true);
  expect(text).toContain('website');
  expect(text).not.toContain('PRIVATE');
  expect(text).not.toContain('other');
  expect(state.calls).toEqual(['http://control-api.test/api/tenants/sample/specialist-audit']);
  expect(res.headers.get('cache-control')).toBe('no-store');
});
it('denies anonymous and viewer sessions before any fetch', async () => {
  state.user = null;
  expect((await GET()).status).toBe(401);
  state.user = { id: 'viewer', roles: ['pulse-viewer'] };
  expect((await GET()).status).toBe(403);
  state.user = { id: 'operator', roles: ['pulse-admin'], operator: true };
  expect((await GET()).status).toBe(403);
  expect(state.calls).toEqual([]);
});
it('keeps the tenant panel off hub Pulse', async () => {
  process.env.PULSE_MODE = 'hub';
  expect((await GET()).status).toBe(404);
  expect(state.calls).toEqual([]);
});
it('returns an honest error when Control API refuses the fetch', async () => {
  state.status = 403;
  const res = await GET();
  expect(res.status).toBe(502);
  expect(await res.json()).toEqual({ error: 'Control API request failed' });
});
