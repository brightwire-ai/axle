import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
const ORIGIN = 'https://hub-pulse.example.test';
const CNF = `cnf_${'b'.repeat(32)}`;
const NAME = 'tenant--acme--WEBHOOK_TOKEN';
const VALUE = 'fixture-value-route-17';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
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

import { GET, POST } from '../route';

const calls: { method: string; url: string; bearer: string; body: unknown }[] = [];
let echoError = false;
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
        url,
        bearer,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (u.pathname === '/api/confirmations')
        return j({
          id: CNF,
          expiresAt: 1_800_000_000_000,
          preview: {
            name: NAME,
            family: 'tenant',
            server: null,
            tenant: 'acme',
            mode: 'placeholder',
            exists: true,
            versionCount: 0,
            effect: 'Adds a new version to the placeholder.',
            auditEvent: 'secret.value.set',
            auditStream: 'acme',
          },
        });
      if (u.pathname === `/api/confirmations/${CNF}/accept`) return j({ id: CNF, confirmed: true });
      if (u.pathname === `/api/secrets/${NAME}/value`)
        return echoError
          ? j({ error: `bad ${VALUE}` }, 409)
          : j({ name: NAME, version: '1', createdAt: '2026-10-09T12:00:00.000Z' }, 201);
      return j({ error: 'not found' }, 404);
    }),
  );
}

const URL_ = 'http://pulse:3000/api/hub/secrets/value';
const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
function req(body: unknown, headers: Record<string, string> = HEADERS, url = URL_) {
  return new Request(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
const confirmBody = { step: 'confirm', name: NAME, confirmationId: CNF, value: VALUE };

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'casey', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  echoError = false;
  calls.length = 0;
  controlApi();
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('POST /api/hub/secrets/value', () => {
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await POST(req({ step: 'preview', name: NAME }))).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('GET is refused (405) and never reaches the Control API', async () => {
    const res = await GET();
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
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
      expect((await POST(req(confirmBody, headers))).status, JSON.stringify(headers)).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  it('refuses any query string, so a value can never ride in the URL', async () => {
    for (const url of [`${URL_}?value=${VALUE}`, `${URL_}?name=${NAME}`, `${URL_}?x`]) {
      const res = await POST(req({ step: 'preview', name: NAME }, HEADERS, url));
      expect(res.status, url).toBe(400);
      expect(await res.text()).not.toContain(VALUE);
    }
    expect(calls).toEqual([]);
  });

  it('admin only: no session 401, viewer 403, read-only operator session 403', async () => {
    state.user = null;
    expect((await POST(req(confirmBody))).status).toBe(401);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await POST(req(confirmBody))).status).toBe(403);
    state.user = { id: 'op', roles: ['pulse-admin'], operator: true };
    expect((await POST(req(confirmBody))).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('preview: the confirmation and what happens, as the admin', async () => {
    const res = await POST(req({ step: 'preview', name: NAME }));
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = await res.json();
    expect(body).toMatchObject({
      name: NAME,
      mode: 'placeholder',
      confirmationId: CNF,
      auditEvent: 'secret.value.set',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      bearer: HUMAN,
      body: { action: 'secret.value.set', name: NAME },
    });
  });

  it('confirm: version and time only; the value goes once to the Control API body and is never answered', async () => {
    const res = await POST(req({ ...confirmBody, note: 'first fill' }));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      name: NAME,
      version: '1',
      createdAt: '2026-10-09T12:00:00.000Z',
    });
    expect(text).not.toContain(VALUE);
    const withValue = calls.filter((c) => JSON.stringify(c.body).includes(VALUE));
    expect(withValue.map((c) => new URL(c.url).pathname)).toEqual([`/api/secrets/${NAME}/value`]);
    expect(calls.every((c) => !c.url.includes(VALUE))).toBe(true);
    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
  });

  it('errors never carry the value', async () => {
    echoError = true;
    const res = await POST(req(confirmBody));
    expect(res.status).toBe(409);
    expect(await res.text()).not.toContain(VALUE);
    const broken = await POST(req(`{"step":"confirm","value":"${VALUE}"`));
    expect(broken.status).toBe(400);
    expect(await broken.text()).not.toContain(VALUE);
    const big = await POST(req({ ...confirmBody, value: `${VALUE}${'x'.repeat(16 * 1024)}` }));
    expect(big.status).toBe(413);
    expect(await big.text()).not.toContain(VALUE);
  });

  it("needs the admin's own sign-in: no token -> 401 with the sign-in path, a Keycloak blip -> 503; no service token is used", async () => {
    state.humanToken = null;
    const res = await POST(req(confirmBody));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fadmin%2Fsecrets',
    });
    state.humanState = 'retry';
    expect((await POST(req(confirmBody))).status).toBe(503);
    expect(calls).toEqual([]);
  });

  it('unknown steps and bad names are refused', async () => {
    expect((await POST(req({ step: 'write', name: NAME, value: VALUE }))).status).toBe(400);
    expect((await POST(req({ step: 'preview', name: 'admin--OPENAI_API_KEY' }))).status).toBe(400);
    expect((await POST(req('[]'))).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
