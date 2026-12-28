import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_FIXTURE } from '@/lib/__tests__/fixtures/site-review';
import { normalizeSiteReviewStatus } from '@/lib/control-api-types';

const api = vi.hoisted(() => ({
  getSiteReviewStatus: vi.fn(),
  preparePublisherCancelConfirmation: vi.fn(),
  publisherCancel: vi.fn(),
  preparePublisherConfirmation: vi.fn(),
  publisherReject: vi.fn(),
}));

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
  access: { token: null as string | null, state: 'none' as 'none' | 'active' },
}));

vi.mock('@/lib/control-api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/control-api')>('@/lib/control-api');
  return { ...actual, controlApi: () => api };
});
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/human/token', () => ({ humanAccessFor: async () => state.access }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    tenant: { publicUrl: 'https://pulse.example.test', slug: 'sample', displayName: 'Sample' },
  }),
}));

const TOKEN = 'session-access-token';

function post(body: unknown, headers: Record<string, string> = {}) {
  return new NextRequest('https://pulse.example.test/api/website/publish/inline', {
    method: 'POST',
    headers: {
      origin: 'https://pulse.example.test',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.stubEnv('FEATURE_WEBSITE_REVIEW', 'true');
  vi.stubEnv('PULSE_MODULES', 'site');
  state.user = { id: 'u1', email: 'admin@example.test', roles: ['spoke-admin'] };
  state.access = { token: TOKEN, state: 'active' };
  api.getSiteReviewStatus.mockReset().mockResolvedValue(normalizeSiteReviewStatus(STATUS_FIXTURE));
  api.preparePublisherCancelConfirmation.mockReset().mockResolvedValue({
    confirmationId: 'cnf-cancel-1',
    nonce: 'nonce-cancel-1',
  });
  api.publisherCancel.mockReset().mockResolvedValue({ id: 'req-1', status: 'cancelled' });
  api.preparePublisherConfirmation.mockReset().mockResolvedValue({
    confirmationId: 'cnf-rej-1',
    nonce: 'nonce-rej-1',
  });
  api.publisherReject.mockReset().mockResolvedValue({ id: 'req-1', status: 'rejected' });
});

describe('POST /api/website/publish/inline', () => {
  it('answers 403 for a foreign Origin', async () => {
    const { POST } = await import('../route');
    const res = await POST(
      post(
        { requestId: 'req-1', action: 'cancel', note: 'stale' },
        { origin: 'https://evil.example.test' },
      ),
    );
    expect(res.status).toBe(403);
    expect(api.getSiteReviewStatus).not.toHaveBeenCalled();
  });

  it('answers 400 for missing or too-short note', async () => {
    const { POST } = await import('../route');
    expect((await POST(post({ requestId: 'req-1', action: 'cancel', note: '   ' }))).status).toBe(
      400,
    );
    expect((await POST(post({ requestId: 'req-1', action: 'reject', note: 'no' }))).status).toBe(
      400,
    );
    expect((await POST(post({ requestId: 'bad id!', action: 'cancel', note: 'x' }))).status).toBe(
      400,
    );
    expect(api.preparePublisherCancelConfirmation).not.toHaveBeenCalled();
    expect(api.preparePublisherConfirmation).not.toHaveBeenCalled();
  });

  it('answers 403 for viewer or non-approver', async () => {
    state.user = { id: 'u2', email: 'viewer@example.test', roles: ['pulse-viewer'] };
    const { POST } = await import('../route');
    expect((await POST(post({ requestId: 'req-1', action: 'cancel', note: 'stale' }))).status).toBe(
      403,
    );
    expect(
      (await POST(post({ requestId: 'req-1', action: 'reject', note: 'fix typo' }))).status,
    ).toBe(403);
    expect(api.publisherCancel).not.toHaveBeenCalled();
    expect(api.publisherReject).not.toHaveBeenCalled();
  });

  it('answers 409 with needSignIn and signInUrl when access token is missing', async () => {
    state.access = { token: null, state: 'none' };
    const { POST } = await import('../route');
    const res = await POST(post({ requestId: 'req-1', action: 'cancel', note: 'stale' }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      needSignIn: true,
      signInUrl: '/auth/signin?callbackUrl=%2Fwebsite',
    });
    expect(api.preparePublisherCancelConfirmation).not.toHaveBeenCalled();
  });

  it('cancels a pending request and handles alreadyCancelled short-circuit', async () => {
    const { POST } = await import('../route');
    const res = await POST(post({ requestId: 'req-1', action: 'cancel', note: 'superseded' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ request: { id: 'req-1', status: 'cancelled' } });
    expect(api.publisherCancel).toHaveBeenCalledWith('req-1', {
      confirmationId: 'cnf-cancel-1',
      nonce: 'nonce-cancel-1',
      accessToken: TOKEN,
      reason: 'superseded',
    });

    api.publisherCancel.mockClear();
    api.preparePublisherCancelConfirmation.mockResolvedValueOnce({ alreadyCancelled: true });
    const shortRes = await POST(post({ requestId: 'req-1', action: 'cancel', note: 'superseded' }));
    expect(shortRes.status).toBe(200);
    expect(await shortRes.json()).toEqual({ request: { id: 'req-1', status: 'cancelled' } });
    expect(api.publisherCancel).not.toHaveBeenCalled();
  });

  it('rejects a pending request with the publisher access token and note', async () => {
    const { POST } = await import('../route');
    const res = await POST(
      post({ requestId: 'req-1', action: 'reject', note: 'Fix header alignment' }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ request: { id: 'req-1', status: 'rejected' } });
    expect(api.publisherReject).toHaveBeenCalledWith('req-1', {
      confirmationId: 'cnf-rej-1',
      nonce: 'nonce-rej-1',
      accessToken: TOKEN,
      note: 'Fix header alignment',
    });
  });
});
