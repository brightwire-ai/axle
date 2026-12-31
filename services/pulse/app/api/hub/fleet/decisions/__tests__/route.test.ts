import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const ORIGIN = 'https://hub-pulse.example.test';
const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const HASH = 'a'.repeat(64);

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
  humanToken: null as string | null,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'reauth',
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { GET, POST } from '../route';

describe('hub fleet decisions route', () => {
  beforeEach(() => {
    process.env.PULSE_MODE = 'hub';
    process.env.CONTROL_API_URL = 'https://control.example.test';
    process.env.CONTROL_API_TOKEN = 'a'.repeat(24);
    state.user = { id: 'u1', roles: ['pulse-admin'] };
    state.humanToken = HUMAN;
  });
  afterEach(() => {
    delete process.env.FEATURE_SPOKE_LIFECYCLE_DECISIONS;
    vi.unstubAllGlobals();
  });

  it('returns 404 when the feature flag is off', async () => {
    const res = await GET();
    expect(res.status).toBe(404);
  });

  it('lists decisions as the signed-in hub admin when the flag is on', async () => {
    process.env.FEATURE_SPOKE_LIFECYCLE_DECISIONS = 'true';
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ decisions: [], retired: [] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ decisions: [], retired: [] });
  });

  it('posts an approval without calling execute', async () => {
    process.env.FEATURE_SPOKE_LIFECYCLE_DECISIONS = 'true';
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        calls.push(new URL(url).pathname);
        return new Response(JSON.stringify({ id: ID, status: 'approved' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    const res = await POST(
      new Request('https://hub-pulse.example.test/api/hub/fleet/decisions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({
          id: ID,
          decision: 'approve',
          planHash: HASH,
          reason: '',
          idempotencyKey: `${ID}:approve:${HASH}`,
        }),
      }),
    );
    expect(res.status).toBe(200);
    expect(calls).toEqual([`/api/hub/spoke-lifecycle/decisions/${ID}/decide`]);
  });
});
