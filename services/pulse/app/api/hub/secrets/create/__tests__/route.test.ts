import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  pulseMode: vi.fn(() => 'hub'),
  requireRole: vi.fn(async () => ({ user: { email: 'admin@example.test', roles: ['admin'] } })),
  getHumanAccess: vi.fn(async () => ({ token: 'human-jwt', state: 'active' })),
  createHubSecret: vi.fn(async () => ({
    ok: true as const,
    data: {
      name: 'tenant--acme--NEW_KEY',
      family: 'tenant' as const,
      kind: 'human' as const,
      version: '1',
      createdAt: '2026-12-15T12:00:00.000Z',
    },
  })),
  getConfig: vi.fn(() => ({ tenant: { publicUrl: 'https://pulse.example.test' } })),
}));

vi.mock('@/lib/modules', () => ({ pulseMode: mocks.pulseMode }));
vi.mock('@/app/api/admin/_guard', () => ({ requireRole: mocks.requireRole }));
vi.mock('@/lib/hub/human-token', () => ({ getHumanAccess: mocks.getHumanAccess }));
vi.mock('@/lib/hub/secret-entry', async (orig) => {
  const actual = await orig<typeof import('@/lib/hub/secret-entry')>();
  return { ...actual, createHubSecret: mocks.createHubSecret };
});
vi.mock('@/lib/config', () => ({ getConfig: mocks.getConfig }));

import { GET, POST } from '../route';

function makeReq(body: unknown, url = 'https://pulse.example.test/api/hub/secrets/create') {
  return new Request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://pulse.example.test',
      'sec-fetch-site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

describe('POST /api/hub/secrets/create', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pulseMode.mockReturnValue('hub');
    mocks.getHumanAccess.mockResolvedValue({ token: 'human-jwt', state: 'active' });
  });

  it('creates a secret with Cache-Control: no-store and refuses GET and query params', async () => {
    const res = await POST(makeReq({ name: 'tenant--acme--NEW_KEY', value: 'fixture-val' }));
    expect(res.status).toBe(201);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({ name: 'tenant--acme--NEW_KEY', version: '1' });

    const withQuery = await POST(
      makeReq(
        { name: 'tenant--acme--NEW_KEY', value: 'x' },
        'https://pulse.example.test/api/hub/secrets/create?a=1',
      ),
    );
    expect(withQuery.status).toBe(400);

    const getRes = await GET();
    expect(getRes.status).toBe(405);
  });

  it('returns 404 outside hub mode', async () => {
    mocks.pulseMode.mockReturnValue('spoke');
    const res = await POST(makeReq({ name: 'tenant--acme--NEW_KEY', value: 'x' }));
    expect(res.status).toBe(404);
  });
});
