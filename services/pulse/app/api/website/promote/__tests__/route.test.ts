import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';

const api = vi.hoisted(() => ({
  getSiteReviewStatus: vi.fn(),
  promoteSite: vi.fn(),
}));

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
}));

vi.mock('@/lib/control-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/control-api')>('@/lib/control-api');
  return { ...actual, controlApi: () => api };
});
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: 'https://pulse.example.test', slug: 'sample', displayName: 'Sample' },
  }),
}));

const SHA = 'abc1234def5678abc1234def5678abc1234def56';

function post(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://pulse.example.test/api/website/promote', {
    method: 'POST',
    headers: {
      origin: 'https://pulse.example.test',
      'content-type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
  vi.stubEnv('PULSE_MODULES', 'site');
  state.user = { id: 'u1', email: 'editor@example.test', roles: ['spoke-user'] };
  api.getSiteReviewStatus.mockReset().mockResolvedValue(normalizeSiteReviewStatus(STATUS_FIXTURE));
  api.promoteSite.mockReset().mockResolvedValue({
    action: 'pr',
    merged: false,
    sha: SHA,
    pr: { number: 42, url: 'https://github.com/org/repo/pull/42' },
    reason: 'Waiting for checks.',
  });
});

describe('POST /api/website/promote', () => {
  it('answers 401 when signed out', async () => {
    state.user = null;
    const { POST } = await import('../route');
    const res = await POST(post({ action: 'start', sha: SHA }));
    expect(res.status).toBe(401);
    expect(api.promoteSite).not.toHaveBeenCalled();
  });

  it('answers 403 for a foreign Origin', async () => {
    const { POST } = await import('../route');
    const res = await POST(
      post({ action: 'start', sha: SHA }, { origin: 'https://evil.example.test' }),
    );
    expect(res.status).toBe(403);
    expect(api.getSiteReviewStatus).not.toHaveBeenCalled();
    expect(api.promoteSite).not.toHaveBeenCalled();
  });

  it('answers 400 for invalid JSON, action, sha, or pr', async () => {
    const { POST } = await import('../route');
    expect((await POST(post('{bad json'))).status).toBe(400);
    expect((await POST(post({ action: 'merge' }))).status).toBe(400);
    expect((await POST(post({ action: 'start', sha: 'not-a-sha' }))).status).toBe(400);
    expect((await POST(post({ action: 'continue', pr: 0 }))).status).toBe(400);
    expect((await POST(post({ action: 'continue', pr: -3 }))).status).toBe(400);
    expect((await POST(post({ action: 'continue', pr: 'abc' }))).status).toBe(400);
    expect(api.promoteSite).not.toHaveBeenCalled();
  });

  it('answers 403 when viewer has siteReleaseDecision === none', async () => {
    state.user = { id: 'u2', email: 'viewer@example.test', roles: ['pulse-viewer'] };
    const { POST } = await import('../route');
    const res = await POST(post({ action: 'start', sha: SHA }));
    expect(res.status).toBe(403);
    expect(api.promoteSite).not.toHaveBeenCalled();
  });

  it('forwards start and continue actions to api.promoteSite', async () => {
    const { POST } = await import('../route');
    const startRes = await POST(post({ action: 'start', sha: SHA }));
    expect(startRes.status).toBe(200);
    expect(await startRes.json()).toMatchObject({ promote: { action: 'pr', sha: SHA } });
    expect(api.promoteSite).toHaveBeenCalledWith({
      action: 'start',
      sha: SHA,
      pr: undefined,
    });

    const contRes = await POST(post({ action: 'continue', sha: SHA, pr: 42 }));
    expect(contRes.status).toBe(200);
    expect(api.promoteSite).toHaveBeenCalledWith({
      action: 'continue',
      sha: SHA,
      pr: 42,
    });
  });
});
