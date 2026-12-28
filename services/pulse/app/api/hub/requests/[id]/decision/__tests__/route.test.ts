import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
const ORIGIN = 'https://hub-pulse.example.test';
const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const CNF = `cnf_${'b'.repeat(32)}`;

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
      if (u.pathname === `/api/requests/${ID}`)
        return j({
          id: ID,
          slug: 'example',
          kind: 'budget',
          summary: 'Raise budget',
          status: 'needs-human',
        });
      if (u.pathname === '/api/confirmations')
        return j({ id: CNF, expiresAt: 1_800_000_000_000, confirmationUrl: `/confirm?id=${CNF}` });
      if (u.pathname === `/api/confirmations/${CNF}/accept`) return j({ id: CNF, confirmed: true });
      if (u.pathname === `/api/requests/${ID}/approve`)
        return j({
          id: ID,
          slug: 'example',
          kind: 'budget',
          status: 'approved',
          decidedBy: 'human:casey@example.test via pulse',
        });
      if (u.pathname === '/api/tenants/example/audit')
        return j([
          {
            id: 'aud-1',
            event: 'request.approved',
            subject: ID,
            actor: 'human:casey@example.test via pulse',
            ts: '2026-10-07T12:00:00Z',
          },
        ]);
      return j({ error: 'not found' }, 404);
    }),
  );
}

const ctx = { params: Promise.resolve({ id: ID }) };
function req(
  body: unknown,
  headers: Record<string, string> = {
    origin: ORIGIN,
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
  },
) {
  return new Request(`http://pulse:3000/api/hub/requests/${ID}/decision`, {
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
  calls.length = 0;
  controlApi();
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('POST /api/hub/requests/:id/decision', () => {
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await POST(req({ step: 'preview', action: 'approve' }), ctx)).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses cross-site and non-JSON requests (CSRF) before anything else', async () => {
    const cases: Record<string, string>[] = [
      { 'content-type': 'application/json' },
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
      { origin: ORIGIN, 'content-type': 'text/plain' },
      { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of cases) {
      const res = await POST(req({ step: 'preview', action: 'approve' }, headers), ctx);
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it('admin only: no session 401, viewer 403, no Control API call', async () => {
    state.user = null;
    expect((await POST(req({ step: 'preview', action: 'approve' }), ctx)).status).toBe(401);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const res = await POST(req({ step: 'preview', action: 'approve' }), ctx);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Forbidden: pulse-admin role required' });
    expect(calls).toEqual([]);
  });

  it('asks an admin with an expired sign-in to sign in again (fail closed)', async () => {
    state.humanToken = null;
    const res = await POST(req({ step: 'preview', action: 'approve' }), ctx);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fqueue',
    });
    expect(calls).toEqual([]);
  });

  it('a transient sign-in refresh failure says try again (503), not sign in again, and calls nothing', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    const res = await POST(req({ step: 'preview', action: 'approve' }), ctx);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toMatch(/try again/i);
    expect(body.reauth).toBeUndefined();
    expect(calls).toEqual([]);
    state.humanState = null;
  });

  it('previews then confirms as the admin; responses carry no token', async () => {
    const pre = await POST(req({ step: 'preview', action: 'approve' }), ctx);
    expect(pre.status).toBe(200);
    const preview = await pre.json();
    expect(preview).toMatchObject({
      requestId: ID,
      confirmationId: CNF,
      auditEvent: 'request.approved',
      auditStream: 'example',
    });
    const done = await POST(
      req({ step: 'confirm', action: 'approve', confirmationId: CNF, note: 'ok' }),
      ctx,
    );
    expect(done.status).toBe(200);
    const outcome = await done.json();
    expect(outcome).toMatchObject({
      status: 'approved',
      auditId: 'aud-1',
      decidedBy: 'human:casey@example.test via pulse',
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /api/requests/${ID}`,
      'POST /api/confirmations',
      `POST /api/confirmations/${CNF}/accept`,
      `POST /api/requests/${ID}/approve`,
      'GET /api/tenants/example/audit',
    ]);
    expect(new Set(calls.map((c) => c.bearer))).toEqual(new Set([HUMAN]));
    for (const body of [JSON.stringify(preview), JSON.stringify(outcome)]) {
      expect(body).not.toContain('SIGNATURE-HUMAN');
      expect(body).not.toContain('axh_pulse_service');
    }
  });

  it('rejects an unknown action or step', async () => {
    expect((await POST(req({ step: 'preview', action: 'needs-human' }), ctx)).status).toBe(400);
    expect((await POST(req({ step: 'apply', action: 'approve' }), ctx)).status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('passes a Control API 403 through as a 403 with its notice', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'human principal is in no hub-admin group' }), {
            status: 403,
          }),
      ),
    );
    const res = await POST(req({ step: 'preview', action: 'approve' }), ctx);
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/hub-admins/);
  });
});
