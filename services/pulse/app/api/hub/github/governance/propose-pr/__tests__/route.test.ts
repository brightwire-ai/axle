import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pulseMode: vi.fn(() => 'hub'),
  requireRole: vi.fn(async () => ({ user: { email: 'owner@example.test', roles: ['admin'] } })),
  getHumanAccess: vi.fn(async () => ({ token: 'human-jwt', state: 'active' })),
  proposeGithubGovernancePr: vi.fn(async () => ({
    ok: true as const,
    data: {
      pr: {
        number: 88,
        url: 'https://github.com/example-org/example-platform/pull/88',
        branch: 'policy/github-governance-20261218',
        draft: true,
        reused: false,
      },
      before: {
        tiers: { green: 'auto_when_green', yellow: 'maintainer_four_locks', red: 'owner_only' },
        lanes: {
          maintenanceSpoke: 'delegated',
          hubAdminBot: 'disabled',
          codingAgents: 'draft_only',
        },
        mergePacingMinutes: 6,
      },
      pending: {
        tiers: { green: 'owner_only', yellow: 'owner_only', red: 'owner_only' },
        lanes: {
          maintenanceSpoke: 'triage_only',
          hubAdminBot: 'disabled',
          codingAgents: 'draft_only',
        },
        mergePacingMinutes: 10,
      },
    },
  })),
  getConfig: vi.fn(() => ({ tenant: { publicUrl: 'https://pulse.example.test' } })),
}));

vi.mock('@/lib/modules', () => ({ pulseMode: mocks.pulseMode }));
vi.mock('@/app/api/admin/_guard', () => ({ requireRole: mocks.requireRole }));
vi.mock('@/lib/hub/human-token', () => ({ getHumanAccess: mocks.getHumanAccess }));
vi.mock('@/lib/hub/github-governance', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/github-governance')>();
  return { ...actual, proposeGithubGovernancePr: mocks.proposeGithubGovernancePr };
});
vi.mock('@/lib/config', () => ({ getConfig: mocks.getConfig }));

import { POST } from '../route';

function makeReq(body: unknown) {
  return new Request('https://pulse.example.test/api/hub/github/governance/propose-pr', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://pulse.example.test',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/hub/github/governance/propose-pr (#2325)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pulseMode.mockReturnValue('hub');
    mocks.getHumanAccess.mockResolvedValue({ token: 'human-jwt', state: 'active' });
  });

  it('opens a draft policy PR for valid owner proposals and refuses buildout/red/codingAgents loosening (403)', async () => {
    const okRes = await POST(makeReq({ preset: 'strict', mergePacingMinutes: 10 }));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({ pr: { number: 88, draft: true } });

    const buildoutRes = await POST(makeReq({ preset: 'buildout' }));
    expect(buildoutRes.status).toBe(403);

    const redRes = await POST(makeReq({ tiers: { green: 'owner_only', red: 'auto_when_green' } }));
    expect(redRes.status).toBe(403);

    const codingRes = await POST(makeReq({ lanes: { codingAgents: 'auto_merge' } }));
    expect(codingRes.status).toBe(403);

    expect(mocks.proposeGithubGovernancePr).toHaveBeenCalledTimes(1);
  });

  it('returns 404 on spokes and refuses unauthenticated/non-admin callers', async () => {
    mocks.pulseMode.mockReturnValue('spoke');
    expect((await POST(makeReq({ preset: 'strict' }))).status).toBe(404);

    mocks.pulseMode.mockReturnValue('hub');
    mocks.requireRole.mockResolvedValueOnce({
      response: new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }),
    } as never);
    expect((await POST(makeReq({ preset: 'strict' }))).status).toBe(403);
  });
});
