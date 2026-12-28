import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  mode: 'hub' as 'hub' | 'spoke',
  roleOk: true,
  token: 'human-token' as string | null,
  tokenState: 'active' as 'active' | 'retry' | 'none',
  fetchCalls: [] as { url: string; method: string; body: unknown }[],
  upstreamStatus: 200,
  upstreamBody: {} as Record<string, unknown>,
}));

vi.mock('@/lib/modules', () => ({ pulseMode: () => state.mode }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ tenant: { publicUrl: 'https://pulse.example.test' } }),
}));
vi.mock('@/app/api/admin/_guard', () => ({
  requireRole: async () =>
    state.roleOk
      ? { user: { email: 'admin@example.test', role: 'admin' } }
      : { response: new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 }) },
}));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({ token: state.token, state: state.tokenState }),
}));

import { POST } from '../[slug]/plugin/route';

beforeEach(() => {
  state.mode = 'hub';
  state.roleOk = true;
  state.token = 'human-token';
  state.tokenState = 'active';
  state.fetchCalls = [];
  state.upstreamStatus = 200;
  state.upstreamBody = {
    merged: true,
    path: 'spokes/spoke-a/values.yaml',
    added: ['xai'],
    pr: { number: 77, url: 'https://github.com/org/fleet/pull/77' },
  };
  process.env.CONTROL_API_URL = 'http://control-api.test:8080';
  process.env.CONTROL_API_TOKEN = 'axh_test_service';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      state.fetchCalls.push({
        url: String(url),
        method: init?.method ?? 'GET',
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(JSON.stringify(state.upstreamBody), {
        status: state.upstreamStatus,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
});

const post = (body: unknown, origin = 'https://pulse.example.test') =>
  new Request('https://pulse.example.test/api/hub/model-auth/spoke-a/plugin', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify(body),
  });

describe('POST /api/hub/model-auth/[slug]/plugin', () => {
  it('forwards valid gateway family (xai/openai) to Control API and returns 200 when merged or 202 while pending', async () => {
    const res = await POST(post({ family: 'xai' }), {
      params: Promise.resolve({ slug: 'spoke-a' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      merged: true,
      path: 'spokes/spoke-a/values.yaml',
      added: ['xai'],
      pr: { number: 77, url: 'https://github.com/org/fleet/pull/77' },
    });
    expect(state.fetchCalls[0]).toEqual({
      url: 'http://control-api.test:8080/api/tenants/spoke-a/model-auth/plugin',
      method: 'POST',
      body: { family: 'xai' },
    });

    state.upstreamStatus = 202;
    state.upstreamBody = {
      merged: false,
      reason: 'waiting for required checks on the head commit (axle/independent-review)',
      path: 'spokes/spoke-a/values.yaml',
      added: ['xai'],
      pr: { number: 77, url: 'https://github.com/org/fleet/pull/77' },
    };
    const pending = await POST(post({ family: 'xai' }), {
      params: Promise.resolve({ slug: 'spoke-a' }),
    });
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({
      merged: false,
      reason: 'waiting for required checks on the head commit (axle/independent-review)',
    });
  });

  it('rejects non-gateway harnesses (anthropic, claude, antigravity) and hub-assistant without calling Control API', async () => {
    for (const family of ['anthropic', 'claude', 'google', 'antigravity', 'codex']) {
      const res = await POST(post({ family }), { params: Promise.resolve({ slug: 'spoke-a' }) });
      expect(res.status).toBe(404);
    }
    const haa = await POST(post({ family: 'xai' }), {
      params: Promise.resolve({ slug: 'hub-assistant' }),
    });
    expect(haa.status).toBe(404);
    expect(state.fetchCalls).toHaveLength(0);
  });

  it('enforces hub mode, same-origin CSRF, and admin role', async () => {
    const badOrigin = await POST(post({ family: 'xai' }, 'https://evil.example.test'), {
      params: Promise.resolve({ slug: 'spoke-a' }),
    });
    expect(badOrigin.status).toBe(403);

    state.roleOk = false;
    const nonAdmin = await POST(post({ family: 'xai' }), {
      params: Promise.resolve({ slug: 'spoke-a' }),
    });
    expect(nonAdmin.status).toBe(403);

    state.roleOk = true;
    state.mode = 'spoke';
    const spokeMode = await POST(post({ family: 'xai' }), {
      params: Promise.resolve({ slug: 'spoke-a' }),
    });
    expect(spokeMode.status).toBe(404);
  });
});
