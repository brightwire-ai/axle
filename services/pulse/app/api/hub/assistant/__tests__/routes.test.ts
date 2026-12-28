/**
 * Hub Admin Assistant API routes (/api/hub/assistant/status and /api/hub/assistant/turns/[id]/release):
 * hub mode only (404 on spokes), pulse-admin only, CSRF origin check on POST, human token only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin.SIGNATURE';
const SERVICE = 'axh_pulse_service';
const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[] },
  humanToken: null as string | null,
  humanState: null as null | 'retry',
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : (state.humanState ?? 'reauth'),
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { GET as getStatus } from '../status/route';
import { POST as releaseTurn } from '../turns/[id]/release/route';

const calls: {
  method: string;
  path: string;
  bearer: string;
  body: Record<string, unknown> | null;
}[] = [];

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'admin', email: 'admin@example.test', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const authHeader = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({
        method: init?.method ?? 'GET',
        path: u.pathname,
        bearer: authHeader.replace(/^Bearer /, ''),
        body,
      });
      if (u.pathname === '/api/hub/assistant/status') {
        return jsonRes({
          enabled: true,
          availability: 'online',
          responders: [{ name: 'hub-vm', status: 'online', activeClaims: 0 }],
          turns: [],
          failoverOrder: ['cursor', 'claude', 'codex'],
          defaultModels: { cursor: 'composer-2' },
          reportedAt: '2026-12-08T15:00:00.000Z',
        });
      }
      if (u.pathname === '/api/tenants/hub-assistant/model-auth') {
        return jsonRes({
          slug: 'hub-assistant',
          reportedAt: '2026-12-08T15:00:00.000Z',
          stale: false,
          failoverOrder: ['cursor', 'claude', 'codex'],
          defaultModels: { cursor: 'composer-2' },
          agents: [
            {
              agentId: 'main',
              providers: [{ provider: 'cursor', status: 'ok', defaultModel: 'composer-2' }],
            },
          ],
        });
      }
      if (u.pathname === '/api/hub/mentions') {
        return jsonRes({
          id: body?.arguments?.id ?? 't1',
          postId: 'turn:abc',
          status: 'pending',
          action: 'release',
          released: true,
        });
      }
      return jsonRes({ error: 'not found' }, 404);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
});

function postReq(origin = ORIGIN) {
  return new Request(`${ORIGIN}/api/hub/assistant/turns/turn-1/release`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: '{}',
  });
}

describe('Hub Admin Assistant API routes', () => {
  it('returns 404 in spoke mode for both status and release', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await getStatus()).status).toBe(404);
    expect(
      (await releaseTurn(postReq(), { params: Promise.resolve({ id: 'turn-1' }) })).status,
    ).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses non-admin viewers with 403 without calling Control API', async () => {
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await getStatus()).status).toBe(403);
    expect(
      (await releaseTurn(postReq(), { params: Promise.resolve({ id: 'turn-1' }) })).status,
    ).toBe(403);
    expect(calls).toEqual([]);
  });

  it('reads assistant status and hub-assistant model-auth with the human token only and returns sanitized model', async () => {
    const res = await getStatus();
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.status.ok).toBe(true);
    expect(data.status.data.availability).toBe('online');
    expect(data.subscriptions.map((s: { id: string }) => s.id)).toEqual([
      'cursor',
      'claude',
      'codex',
      'antigravity',
    ]);
    expect(data.subscriptions[0]).toMatchObject({
      id: 'cursor',
      status: 'connected',
      defaultModel: 'composer-2',
    });
    expect(calls.map((c) => c.path)).toContain('/api/tenants/hub-assistant/model-auth');
    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
    expect(JSON.stringify(data)).not.toContain(HUMAN);
    expect(JSON.stringify(data)).not.toContain(SERVICE);
  });

  it('rejects cross-origin release POSTs and invalid turn ids', async () => {
    const crossOrigin = await releaseTurn(postReq('https://evil.example.test'), {
      params: Promise.resolve({ id: 'turn-1' }),
    });
    expect(crossOrigin.status).toBe(403);

    const badId = await releaseTurn(postReq(), {
      params: Promise.resolve({ id: '../bad id' }),
    });
    expect(badId.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('releases a stuck turn via POST /api/hub/mentions mention_queue_admin using the human token', async () => {
    const res = await releaseTurn(postReq(), {
      params: Promise.resolve({ id: '11111111-2222-3333-4444-555555555555' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      id: '11111111-2222-3333-4444-555555555555',
      action: 'release',
      released: true,
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/hub/mentions',
        bearer: HUMAN,
        body: {
          name: 'mention_queue_admin',
          arguments: { action: 'release', id: '11111111-2222-3333-4444-555555555555' },
        },
      },
    ]);
  });

  it('returns 401 with reauth: true and signInPath when the admin human token is missing', async () => {
    state.humanToken = null;
    const res = await releaseTurn(postReq(), {
      params: Promise.resolve({ id: '11111111-2222-3333-4444-555555555555' }),
    });
    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fassistant',
    });
    expect(calls).toEqual([]);
  });
});
