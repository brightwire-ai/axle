import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
const ORIGIN = 'https://hub-pulse.example.test';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[] },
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

import { POST } from '../route';

const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];
function controlApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      calls.push({
        method: init?.method ?? 'GET',
        path: u.pathname,
        bearer,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (u.pathname === '/api/tenants/acme' && !init?.method)
        return j({ slug: 'acme', displayName: 'Acme' });
      if (u.pathname === '/api/tenants/acme/directives' && init?.method === 'POST')
        return j({ id: 'd-1', type: 'run-diagnostic', status: 'queued' }, 201);
      if (u.pathname === '/api/tenants/acme/directives/d-1')
        return j({
          id: 'd-1',
          type: 'run-diagnostic',
          status: 'done',
          result: {
            gateway: { health: 'ok' },
            layers: { hashes: { base: 'SECRET_HASH' }, expectedMismatch: [] },
            mcpJwt: { token: 'eyJLEAK' },
          },
        });
      return j({ error: 'not found' }, 404);
    }),
  );
}

const ctx = (slug = 'acme') => ({ params: Promise.resolve({ slug }) });
function req(
  body: unknown,
  headers: Record<string, string> = {
    origin: ORIGIN,
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
  },
) {
  return new Request('http://pulse:3000/api/hub/fleet/acme/diagnostic', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'casey', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  controlApi();
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('POST /api/hub/fleet/:slug/diagnostic', () => {
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await POST(req({ step: 'preview' }), ctx())).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses cross-site and non-JSON requests (CSRF) before anything else', async () => {
    for (const headers of [
      { 'content-type': 'application/json' },
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      { origin: ORIGIN, 'content-type': 'text/plain' },
      { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    ] as Record<string, string>[]) {
      expect(
        (await POST(req({ step: 'send', reason: 'x y z' }, headers), ctx())).status,
        JSON.stringify(headers),
      ).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it('admin only: no session 401, viewer 403, no Control API call', async () => {
    state.user = null;
    expect((await POST(req({ step: 'preview' }), ctx())).status).toBe(401);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await POST(req({ step: 'send', reason: 'agent silent' }), ctx())).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('rejects a bad slug or step', async () => {
    expect((await POST(req({ step: 'preview' }), ctx('../etc'))).status).toBe(404);
    expect((await POST(req({ step: 'restart' }), ctx())).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('asks an expired sign-in to sign in again, and says try again on a transient refresh failure', async () => {
    state.humanToken = null;
    const res = await POST(req({ step: 'preview' }), ctx());
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Ffleet%2Facme',
    });
    state.humanState = 'retry';
    const retry = await POST(req({ step: 'send', reason: 'agent silent' }), ctx());
    expect(retry.status).toBe(503);
    expect((await retry.json()).error).toMatch(/try again/);
    expect(calls).toEqual([]);
  });

  it('preview, send and status as the admin; only the safe summary comes back', async () => {
    const pre = await POST(req({ step: 'preview' }), ctx());
    expect(pre.status).toBe(200);
    expect(await pre.json()).toMatchObject({
      slug: 'acme',
      displayName: 'Acme',
      auditEvent: 'directive.created',
    });
    const sent = await POST(req({ step: 'send', reason: 'agent silent', ticket: 'T-9' }), ctx());
    expect(sent.status).toBe(200);
    expect(await sent.json()).toMatchObject({ id: 'd-1', status: 'queued', terminal: false });
    const st = await POST(req({ step: 'status', id: 'd-1' }), ctx());
    const body = await st.json();
    expect(body).toMatchObject({
      id: 'd-1',
      status: 'done',
      terminal: true,
      summary: { gatewayHealth: 'ok', verdict: 'healthy' },
    });
    const text = JSON.stringify(body);
    for (const leak of ['SECRET_HASH', 'eyJLEAK', 'SIGNATURE-HUMAN', 'axh_pulse_service'])
      expect(text).not.toContain(leak);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/tenants/acme',
      'POST /api/tenants/acme/directives',
      'GET /api/tenants/acme/directives/d-1',
    ]);
    expect(calls[1].body).toEqual({
      type: 'run-diagnostic',
      reason: 'agent silent',
      ticket: 'T-9',
    });
    expect(new Set(calls.map((c) => c.bearer))).toEqual(new Set([HUMAN]));
  });

  it('passes a Control API 403 through as a plain 403 with the detail', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'human principal not accepted on this route' }), {
            status: 403,
          }),
      ),
    );
    const res = await POST(req({ step: 'send', reason: 'agent silent' }), ctx());
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/^The hub refused this for your account/);
    expect(body.detail).toMatch(/human principal not accepted/);
  });
});
