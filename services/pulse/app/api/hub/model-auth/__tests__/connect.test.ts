/**
 * the Connect preflight read and the scoped egress change on hub Pulse. Hub mode only, pulse-admin
 * only, the admin's own token only, CSRF on the write, and the family checked before any Control API call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.admin.SIGNATURE-HUMAN';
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

import { GET as connect } from '../[slug]/connect/route';
import { POST as egress } from '../[slug]/egress/route';

const calls: { method: string; path: string; bearer: string; body: unknown }[] = [];
let upstream: (method: string, path: string) => Response;
const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const PREFLIGHT = {
  slug: 'spoke-alpha',
  family: 'openai',
  target: 'spoke',
  supported: true,
  connection: 'not-connected',
  agentId: 'main',
  reportedAt: '2026-12-10T12:00:00Z',
  stale: false,
  egress: {
    state: 'blocked',
    required: ['auth.openai.com', 'chatgpt.com'],
    live: {
      checkedAt: '2026-12-10T12:00:00Z',
      hosts: [
        { host: 'auth.openai.com', ok: false, reason: 'denied' },
        { host: 'chatgpt.com', ok: false, reason: 'denied' },
      ],
    },
    refused: ['auth.openai.com', 'chatgpt.com'],
    failing: [],
    fleet: {
      path: 'spokes/spoke-alpha/egress-allowlist.yaml',
      missing: ['.openai.com', '.chatgpt.com'],
      exists: true,
    },
    changeAvailable: true,
  },
  seats: {
    source: 'reported',
    inherits: ['main'],
    separate: [
      { agentId: 'engineering', policy: 'coding', note: 'coding seat', model: 'litellm/coding' },
    ],
  },
  management: 'spoke',
  ready: false,
};

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = { id: 'admin', email: 'admin@example.com', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  upstream = () => j({ error: 'not found' }, 404);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      const method = init?.method ?? 'GET';
      calls.push({
        method,
        path: u.pathname + u.search,
        bearer,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return upstream(method, u.pathname);
    }),
  );
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

const ctx = (slug = 'spoke-alpha') => ({ params: Promise.resolve({ slug }) });
const get = (family = 'openai') =>
  new Request(`http://pulse:3000/api/hub/model-auth/spoke-alpha/connect?family=${family}`);
const H = { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
const post = (body: unknown, headers: Record<string, string> = H) =>
  new Request('http://pulse:3000/api/hub/model-auth/spoke-alpha/egress', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

describe('GET /api/hub/model-auth/:slug/connect', () => {
  it('404s on a spoke Pulse and refuses a viewer, with no Control API call', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await connect(get(), ctx())).status).toBe(404);
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await connect(get(), ctx())).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('reads the preflight with the admin token and returns only the narrowed view', async () => {
    upstream = (method, path) =>
      method === 'GET' && path === '/api/tenants/spoke-alpha/model-auth/connect'
        ? j(PREFLIGHT)
        : j({ error: 'not found' }, 404);
    const res = await connect(get(), ctx());
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      {
        method: 'GET',
        path: '/api/tenants/spoke-alpha/model-auth/connect?family=openai',
        bearer: HUMAN,
        body: null,
      },
    ]);
    const body = await res.json();
    expect(body).toMatchObject({
      slug: 'spoke-alpha',
      family: 'openai',
      supported: true,
      agentId: 'main',
      ready: false,
      egress: {
        state: 'blocked',
        refused: ['auth.openai.com', 'chatgpt.com'],
        fleetPath: 'spokes/spoke-alpha/egress-allowlist.yaml',
        fleetMissing: ['.openai.com', '.chatgpt.com'],
        changeAvailable: true,
      },
      seats: { inherits: ['main'], separate: [{ agentId: 'engineering', policy: 'coding' }] },
    });
    expect(JSON.stringify(body)).not.toContain(HUMAN);
  });

  it('refuses an unknown family, the assistant target and a missing hub sign-in before any call', async () => {
    expect((await connect(get('anthropic'), ctx())).status).toBe(404);
    expect((await connect(get(), ctx('hub-assistant'))).status).toBe(404);
    expect((await connect(get(), ctx('Bad Slug'))).status).toBe(404);
    state.humanToken = null;
    const res = await connect(get(), ctx());
    expect(res.status).toBe(401);
    expect((await res.json()).reauth).toBe(true);
    state.humanState = 'retry';
    expect((await connect(get(), ctx())).status).toBe(503);
    expect(calls).toEqual([]);
  });
});

describe('POST /api/hub/model-auth/:slug/egress', () => {
  it('refuses cross-site requests, viewers and a bad family with no Control API call', async () => {
    expect(
      (await egress(post({ family: 'openai' }, { ...H, origin: 'https://evil.example' }), ctx()))
        .status,
    ).toBe(403);
    expect((await egress(post({ family: 'anthropic' }), ctx())).status).toBe(404);
    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await egress(post({ family: 'openai' }), ctx())).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('sends only the family as the admin: 200 when merged, 202 while checks are pending', async () => {
    let merged = true;
    upstream = (method, path) =>
      method === 'POST' && path === '/api/tenants/spoke-alpha/model-auth/egress'
        ? j(
            {
              slug: 'spoke-alpha',
              family: 'openai',
              path: 'spokes/spoke-alpha/egress-allowlist.yaml',
              added: ['.openai.com', '.chatgpt.com'],
              pr: { number: 41, url: 'https://github.com/example/fleet/pull/41', branch: 'b' },
              merged,
              ...(merged ? { mergeSha: 'abc' } : { reason: 'checks are pending' }),
            },
            merged ? 200 : 202,
          )
        : j({ error: 'not found' }, 404);
    const ok = await egress(post({ family: 'openai', path: 'spokes/other/values.yaml' }), ctx());
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      merged: true,
      reason: null,
      path: 'spokes/spoke-alpha/egress-allowlist.yaml',
      added: ['.openai.com', '.chatgpt.com'],
      pr: { number: 41, url: 'https://github.com/example/fleet/pull/41' },
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/tenants/spoke-alpha/model-auth/egress',
        bearer: HUMAN,
        body: { family: 'openai' },
      },
    ]);
    merged = false;
    const pending = await egress(post({ family: 'openai' }), ctx());
    expect(pending.status).toBe(202);
    expect(await pending.json()).toMatchObject({ merged: false, reason: 'checks are pending' });
  });

  it('explains an already-listed allowlist and an unconfigured fleet, and never falls back to the service token', async () => {
    upstream = () =>
      j(
        {
          error:
            'spokes/spoke-alpha/egress-allowlist.yaml already lists the openai subscription hosts',
        },
        409,
      );
    const listed = await egress(post({ family: 'openai' }), ctx());
    expect(listed.status).toBe(409);
    expect((await listed.json()).error).toMatch(/has not reached the spoke yet/);
    upstream = () => j({ error: 'fleet pull requests are not configured' }, 503);
    const off = await egress(post({ family: 'openai' }), ctx());
    expect(off.status).toBe(409);
    expect((await off.json()).error).toMatch(/not configured/);
    calls.length = 0;
    state.humanToken = null;
    expect((await egress(post({ family: 'openai' }), ctx())).status).toBe(401);
    expect(calls).toEqual([]);
  });
});
