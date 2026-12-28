/**
 * MS04b spoke model sign-in actions: spoke mode only, same-origin JSON, pulse-admin for start / poll / cancel, the
 * tenant token, the three model-auth types only, Pulse picks the agent (never the browser), `actor` from the session
 * user, plain-language errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const TOKEN = 'axt_sample_token';
const ORIGIN = 'https://sample-pulse.example.test';
const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; name?: string; roles: string[] },
  calls: [] as {
    method: string;
    path: string;
    bearer: string;
    body: Record<string, unknown> | null;
  }[],
  upstream: null as unknown as (
    method: string,
    path: string,
    body: Record<string, unknown> | null,
  ) => Response,
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await (orig as () => Promise<typeof import('@/lib/control-api')>)();
  return {
    ...actual,
    controlApi: () =>
      new actual.ControlApiClient({
        baseUrl: 'http://control-api.test:8080',
        slug: 'sample',
        token: TOKEN,
        fetchImpl: (async (url: string, init?: RequestInit) => {
          const u = new URL(String(url));
          const body = init?.body ? JSON.parse(String(init.body)) : null;
          state.calls.push({
            method: init?.method ?? 'GET',
            path: u.pathname,
            bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
              /^Bearer /,
              '',
            ),
            body,
          });
          return state.upstream(init?.method ?? 'GET', u.pathname, body);
        }) as unknown as typeof fetch,
      }),
  };
});

import { POST as cancel } from '../directives/[id]/cancel/route';
import { GET as read } from '../directives/[id]/route';
import { POST as create } from '../directives/route';

const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
let report: unknown;

beforeEach(() => {
  delete process.env.PULSE_MODE;
  state.user = {
    id: 'ana',
    email: 'ana@sample.example',
    name: 'Ana Admin',
    roles: ['pulse-admin'],
  };
  state.calls = [];
  report = {
    slug: 'sample',
    reportedAt: '2026-10-08T11:55:00Z',
    stale: false,
    agents: [{ agentId: 'main', providers: [{ provider: 'openai-codex', status: 'missing' }] }],
  };
  state.upstream = (method, path, body) => {
    if (method === 'GET' && path === '/api/tenants/sample/model-auth') return j(report);
    if (method === 'POST' && path === '/api/tenants/sample/directives')
      return j(
        {
          id: ID,
          type: body?.type,
          status: 'dispatched',
          params: body?.params,
          requester: 'tenant:sample (pulse: ana@sample.example)',
        },
        201,
      );
    if (method === 'GET' && path === `/api/tenants/sample/directives/${ID}`)
      return j({
        id: ID,
        type: 'model-auth-login',
        status: 'dispatched',
        progress: {
          stage: 'device-code',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://auth.openai.com/codex/device',
          expiresAt: '2099-10-08T12:15:00Z',
        },
      });
    if (method === 'POST' && path === `/api/tenants/sample/directives/${ID}/cancel`)
      return j({
        id: ID,
        type: 'model-auth-login',
        status: 'failed',
        result: { error: 'cancelled', cancelled: true },
      });
    return j({ error: 'unknown directive' }, 404);
  };
});
afterEach(() => {
  delete process.env.PULSE_MODE;
});

const H = { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
const post = (
  body: unknown,
  headers: Record<string, string> = H,
  url = 'http://pulse:3000/api/admin/model-auth/directives',
) => new Request(url, { method: 'POST', headers, body: JSON.stringify(body) });
const idCtx = (id = ID) => ({ params: Promise.resolve({ id }) });

describe('POST /api/admin/model-auth/directives', () => {
  it('starts a sign-in for main with the tenant token, actor from the session, Pulse-built params', async () => {
    const res = await create(
      post({
        type: 'model-auth-login',
        provider: 'openai-codex',
        agentId: 'evil',
        params: { authChoice: 'openai/api-key' },
        actor: { email: 'spoof@x.example' },
      }),
    );
    expect(res.status).toBe(200);
    const view = await res.json();
    expect(view).toMatchObject({
      id: ID,
      type: 'model-auth-login',
      status: 'dispatched',
      terminal: false,
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sent = state.calls.find((c) => c.method === 'POST')!;
    expect(sent.bearer).toBe(TOKEN);
    expect(sent.path).toBe('/api/tenants/sample/directives');
    expect(sent.body).toEqual({
      type: 'model-auth-login',
      reason: 'Spoke Pulse sign-in by ana@sample.example',
      params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
      actor: { email: 'ana@sample.example', name: 'Ana Admin' },
    });
  });
  it('does not let the browser name profile ids or every agent; spoke sign-out stays the whole provider on main', async () => {
    await create(
      post({
        type: 'model-auth-logout',
        provider: 'xai',
        agentId: '*',
        profileIds: ['xai:ada@sample.example'],
      }),
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(state.calls.find((c) => c.method === 'POST')!.body!.params).toEqual({
      agentId: 'main',
      provider: 'xai',
    });
  });
  it('targets main even when the report lists one other subscription agent (shared auth store)', async () => {
    report = {
      slug: 'sample',
      reportedAt: null,
      stale: false,
      agents: [{ agentId: 'oauth-pilot', providers: [{ provider: 'xai', status: 'ok' }] }],
    };
    await create(post({ type: 'model-auth-logout', provider: 'xai' }));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(state.calls.find((c) => c.method === 'POST')!.body!.params).toEqual({
      agentId: 'main',
      provider: 'xai',
    });
  });
  it('uses main when the Control API has no status yet, and refresh sends no agent', async () => {
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    state.upstream = (method, path, body) =>
      method === 'POST'
        ? j({ id: ID, type: body?.type, status: 'queued' }, 201)
        : j({ error: 'not found' }, 404);
    await create(post({ type: 'model-auth-login', provider: 'xai' }));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(state.calls.at(-1)!.body!.params).toEqual({
      agentId: 'main',
      authChoice: 'xai/xai-oauth',
    });
    state.calls = [];
    await create(post({ type: 'model-auth-refresh', provider: 'xai' }));
    expect(state.calls).toHaveLength(1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(state.calls[0].body!.params).toEqual({});
  });
  it('sends no actor when the session user has no usable email', async () => {
    state.user = { id: 'x', roles: ['pulse-admin'] };
    await create(post({ type: 'model-auth-refresh' }));
    expect(state.calls[0].body).toEqual({
      type: 'model-auth-refresh',
      reason: 'Spoke Pulse status refresh by a Pulse admin',
      params: {},
    });
  });
  it('refuses other directive types and unknown providers before any Control API call', async () => {
    for (const body of [
      { type: 'restart' },
      { type: 'run-diagnostic' },
      { type: 'model-auth-login', provider: 'anthropic' },
      null,
    ]) {
      const res = await create(post(body));
      expect(res.status).toBe(400);
      expect((await res.json()).error).not.toMatch(/directive|gateway|sidecar/i);
    }
    expect(state.calls.filter((c) => c.method === 'POST')).toEqual([]);
  });
  it('needs a pulse-admin, same-origin JSON, and spoke mode', async () => {
    state.user = { id: 'v', email: 'v@sample.example', roles: ['pulse-viewer'] };
    expect((await create(post({ type: 'model-auth-refresh' }))).status).toBe(403);
    state.user = null;
    expect((await create(post({ type: 'model-auth-refresh' }))).status).toBe(401);
    state.user = { id: 'ana', email: 'ana@sample.example', roles: ['pulse-admin'] };
    expect(
      (await create(post({ type: 'model-auth-refresh' }, { ...H, origin: 'https://evil.example' })))
        .status,
    ).toBe(403);
    expect(
      (await create(post({ type: 'model-auth-refresh' }, { ...H, 'content-type': 'text/plain' })))
        .status,
    ).toBe(403);
    process.env.PULSE_MODE = 'hub';
    expect((await create(post({ type: 'model-auth-refresh' }))).status).toBe(404);
    expect(state.calls).toEqual([]);
  });
  it('maps a running sign-in (409) to plain words', async () => {
    state.upstream = (method) =>
      method === 'POST' ? j({ error: 'model-auth lane busy' }, 409) : j(report);
    const res = await create(post({ type: 'model-auth-login', provider: 'openai' }));
    expect(res.status).toBe(409);
    const { error } = await res.json();
    expect(error).toBe(
      'Another subscription action is already running. Wait for it to finish, then try again.',
    );
  });
});

describe('GET /api/admin/model-auth/directives/:id', () => {
  it('returns the code view to a pulse-admin; 404 for other directive types; viewers 403', async () => {
    const res = await read(
      new Request(`http://pulse:3000/api/admin/model-auth/directives/${ID}`),
      idCtx(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      userCode: 'ABCD-1234',
      verificationUrl: 'https://auth.openai.com/codex/device',
      stage: 'device-code',
    });
    state.upstream = () => j({ id: ID, type: 'restart', status: 'done' });
    expect((await read(new Request('http://pulse:3000/x'), idCtx())).status).toBe(404);
    expect((await read(new Request('http://pulse:3000/x'), idCtx('../../hub'))).status).toBe(404);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await read(new Request('http://pulse:3000/x'), idCtx())).status).toBe(403);
  });
});

describe('POST /api/admin/model-auth/directives/:id/cancel', () => {
  it('cancels with the tenant token and the actor; same gate as start', async () => {
    const url = `http://pulse:3000/api/admin/model-auth/directives/${ID}/cancel`;
    const res = await cancel(post({}, H, url), idCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ cancelled: true, terminal: true });
    expect(state.calls).toEqual([
      {
        method: 'POST',
        path: `/api/tenants/sample/directives/${ID}/cancel`,
        bearer: TOKEN,
        body: { actor: { email: 'ana@sample.example', name: 'Ana Admin' } },
      },
    ]);
    state.upstream = () => j({ error: 'directive already done' }, 409);
    const late = await cancel(post({}, H, url), idCtx());
    expect(late.status).toBe(409);
    expect((await late.json()).error).toBe('This sign-in had already finished.');
    expect(
      (await cancel(post({}, { ...H, origin: 'https://evil.example' }, url), idCtx())).status,
    ).toBe(403);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await cancel(post({}, H, url), idCtx())).status).toBe(403);
  });
});
