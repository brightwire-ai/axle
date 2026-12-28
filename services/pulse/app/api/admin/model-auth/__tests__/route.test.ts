/**
 * MS04/MS04b: spoke Admin -> Status tile route. Tenant token. Viewers: never an email or agent id in the answer.
 * Pulse admins: the tenant's own account email, not-connected providers and canManage (spoke mode only).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

let sessionUser: { id: string; email?: string; roles: string[] } | null = null;
vi.mock('@/lib/auth', () => ({ auth: async () => (sessionUser ? { user: sessionUser } : null) }));
const { fetchMock } = vi.hoisted(() => ({
  fetchMock: {
    fn: null as unknown as (url: string, init?: RequestInit) => Promise<Response>,
    calls: [] as { url: string; bearer: string }[],
  },
}));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await (orig as () => Promise<typeof import('@/lib/control-api')>)();
  return {
    ...actual,
    controlApi: () =>
      new actual.ControlApiClient({
        baseUrl: 'http://control-api.test:8080',
        slug: 'sample',
        token: 'axt_sample_token',
        fetchImpl: ((url: string, init?: RequestInit) => {
          fetchMock.calls.push({
            url: String(url),
            bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
              /^Bearer /,
              '',
            ),
          });
          return fetchMock.fn(String(url), init);
        }) as unknown as typeof fetch,
      }),
  };
});

import { GET } from '../route';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const REPORT = {
  slug: 'sample',
  reportedAt: '2026-10-08T11:55:00Z',
  stale: false,
  agents: [
    {
      agentId: 'main',
      providers: [
        { provider: 'openai-codex', status: 'expired', accountEmail: 'leak@sample.example' },
      ],
    },
    {
      agentId: 'secret-persona',
      providers: [
        {
          provider: 'xai',
          status: 'ok',
          health: { cooldownUntil: Date.parse('2099-01-01T10:00:00Z'), disabledReason: 'billing' },
        },
      ],
    },
  ],
};

beforeEach(() => {
  sessionUser = { id: 'v', roles: ['pulse-viewer'] };
  fetchMock.calls = [];
  fetchMock.fn = async () => json(200, REPORT);
});

describe('GET /api/admin/model-auth', () => {
  it('maps the report to plain lines with the tenant token; no email, no agent ids', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text).tile.lines.map((l: { message: string }) => l.message)).toEqual([
      'Sign-in needed. Ask your Pulse admin to sign in again.',
      "Subscription limit reached until 2099-01-01 10:00 UTC. Your assistant uses Brightwire's pay-as-you-go models until then.",
    ]);
    expect(JSON.parse(text).tile.canManage).toBe(false);
    expect(text).not.toContain('leak@sample.example');
    expect(text).not.toContain('@');
    expect(text).not.toContain('secret-persona');
    expect(fetchMock.calls).toEqual([
      {
        url: 'http://control-api.test:8080/api/tenants/sample/model-auth',
        bearer: 'axt_sample_token',
      },
    ]);
  });
  it('hides the tile when nothing is reported or the route is missing', async () => {
    fetchMock.fn = async () =>
      json(200, { slug: 'sample', reportedAt: null, stale: false, agents: [] });
    expect(await (await GET()).json()).toEqual({ tile: null });
    fetchMock.fn = async () => json(404, { error: 'not found' });
    expect(await (await GET()).json()).toEqual({ tile: null });
  });
  it("gives a pulse-admin the tenant's own account email and canManage, on a spoke only (MS04b)", async () => {
    sessionUser = { id: 'a', email: 'admin@sample.example', roles: ['pulse-admin'] };
    let tile = (await (await GET()).json()).tile;
    expect(tile.canManage).toBe(true);
    expect(
      tile.lines.map((l: { provider: string; accountEmail: string | null }) => [
        l.provider,
        l.accountEmail,
      ]),
    ).toEqual([
      ['openai-codex', 'leak@sample.example'],
      ['xai', null],
    ]);
    expect(JSON.stringify(tile)).not.toContain('secret-persona');
    process.env.PULSE_MODE = 'hub';
    try {
      tile = (await (await GET()).json()).tile;
      expect(tile.canManage).toBe(false);
      expect(JSON.stringify(tile)).not.toContain('@');
    } finally {
      delete process.env.PULSE_MODE;
    }
  });
  it('needs a viewer session', async () => {
    sessionUser = null;
    expect((await GET()).status).toBe(401);
    sessionUser = { id: 'x', roles: [] };
    expect((await GET()).status).toBe(403);
    expect(fetchMock.calls).toEqual([]);
  });
});
