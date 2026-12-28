/**
 * MS03 hub model-auth route handlers: hub only, CSRF, pulse-admin for writes and the progress read, the admin's own
 * token only, the three model-auth directive types only (anything else 400 before a Control API call), email for
 * admins only on the fleet read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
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
  hubCaller: async () => {
    const admin = Boolean(state.user?.roles.includes('pulse-admin'));
    return {
      viewer: true,
      admin,
      humanState: admin && state.humanToken ? 'active' : 'none',
      humanToken: admin ? state.humanToken : null,
    };
  },
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ tenant: { publicUrl: ORIGIN } }) }));

import { POST as cancel } from '../[slug]/directives/[id]/cancel/route';
import { POST as submitCode } from '../[slug]/directives/[id]/code/route';
import { GET as read } from '../[slug]/directives/[id]/route';
import { POST as create } from '../[slug]/directives/route';
import { PUT as saveSlugFailover } from '../[slug]/failover/route';
import { PUT as saveFailover } from '../hub-assistant/failover/route';
import { GET as fleet } from '../route';

const ID = '6f1c2a7e-0d0a-4b1e-9c55-0c8f2b9e1a01';
const calls: {
  method: string;
  path: string;
  bearer: string;
  body: Record<string, unknown> | null;
}[] = [];
let upstream: (method: string, path: string, body: Record<string, unknown> | null) => Response;
const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

const FLEET = {
  tenants: [
    {
      slug: 'brightwire',
      reportedAt: '2026-10-08T11:55:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            { provider: 'openai-codex', status: 'ok', accountEmail: 'ops@brightwire.example' },
          ],
        },
      ],
    },
  ],
};

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = SERVICE;
  state.user = {
    id: 'casey',
    email: 'casey@brightwire.example',
    roles: ['pulse-admin', 'pulse-viewer'],
  };
  state.humanToken = HUMAN;
  state.humanState = null;
  calls.length = 0;
  upstream = (method, path, body) => {
    if (method === 'POST' && path === '/api/tenants/example/directives')
      return j({ id: ID, type: body?.type, status: 'queued', params: body?.params }, 201);
    if (method === 'GET' && path === `/api/tenants/example/directives/${ID}`)
      return j({
        id: ID,
        type: 'model-auth-login',
        status: 'dispatched',
        progress: {
          stage: 'device-code',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://auth.openai.com/codex/device',
          expiresAt: '2026-10-08T12:15:00Z',
        },
      });
    if (method === 'POST' && path === `/api/tenants/example/directives/${ID}/cancel`)
      return j({
        id: ID,
        type: 'model-auth-login',
        status: 'failed',
        result: { error: 'cancelled', cancelled: true },
      });
    if (path === '/api/fleet/model-auth') return j(FLEET);
    return j({ error: 'not found' }, 404);
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init?.method ?? 'GET', path: u.pathname, bearer, body });
      return upstream(init?.method ?? 'GET', u.pathname, body);
    }),
  );
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

const H = { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
const post = (body: unknown, headers: Record<string, string> = H) =>
  new Request('http://pulse:3000/api/hub/model-auth/example/directives', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
const slugCtx = (slug = 'example') => ({ params: Promise.resolve({ slug }) });
const idCtx = (id = ID, slug = 'example') => ({ params: Promise.resolve({ slug, id }) });

describe('POST /api/hub/model-auth/:slug/directives', () => {
  it('404s on a spoke', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx())).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('refuses cross-site and non-JSON requests', async () => {
    for (const headers of [
      { ...H, origin: 'https://evil.example' },
      { ...H, 'sec-fetch-site': 'cross-site' },
      { ...H, 'content-type': 'text/plain' },
      { 'content-type': 'application/json' },
    ]) {
      expect((await create(post({ type: 'model-auth-refresh' }, headers), slugCtx())).status).toBe(
        403,
      );
    }
    expect(calls).toEqual([]);
  });

  it('needs the pulse-admin role (viewers 403, signed out 401)', async () => {
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx())).status).toBe(403);
    state.user = null;
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx())).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('rejects every directive type except the three model-auth types, before calling the Control API', async () => {
    for (const type of [
      'restart',
      'reload-config',
      'run-diagnostic',
      'pause',
      'resume',
      'rotate-tokens',
      'apply-overlay-patch',
      'run-turn',
      'archive-personas',
      'model-auth-other',
    ]) {
      const res = await create(post({ type, agentId: 'main', provider: 'openai' }), slugCtx());
      expect(res.status, type).toBe(400);
    }
    expect(
      (
        await create(
          post({ type: 'model-auth-login', agentId: 'main', provider: 'anthropic' }),
          slugCtx(),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await create(
          post({ type: 'model-auth-login', agentId: '../x', provider: 'openai' }),
          slugCtx(),
        )
      ).status,
    ).toBe(400);
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx('Bad_Slug'))).status).toBe(
      404,
    );
    expect(calls).toEqual([]);
  });

  it('forwards a profile-specific sign-out and refuses a profile id for another provider before calling', async () => {
    const res = await create(
      post({
        type: 'model-auth-logout',
        agentId: '*',
        provider: 'openai',
        profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
      }),
      slugCtx(),
    );
    expect(res.status).toBe(200);
    expect(calls.at(-1)?.body).toMatchObject({
      type: 'model-auth-logout',
      params: {
        agentId: '*',
        provider: 'openai',
        profileIds: ['openai:casey@brightwire.example', 'openai-codex:admin@brightwire.example'],
      },
    });
    calls.length = 0;
    expect(
      (
        await create(
          post({
            type: 'model-auth-logout',
            agentId: 'main',
            provider: 'openai',
            profileIds: ['xai:casey@brightwire.example'],
          }),
          slugCtx(),
        )
      ).status,
    ).toBe(400);
    expect(calls).toEqual([]);
  });

  it('starts a sign-in as the admin with Pulse-built params and the reason naming the admin', async () => {
    const res = await create(
      post({
        type: 'model-auth-login',
        agentId: 'main',
        provider: 'openai-codex',
        params: { authChoice: 'evil' },
        reason: 'ignored',
      }),
      slugCtx(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: ID,
      type: 'model-auth-login',
      status: 'queued',
      terminal: false,
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/tenants/example/directives',
        bearer: HUMAN,
        body: {
          type: 'model-auth-login',
          reason: 'Pulse sign-in by casey@brightwire.example',
          params: { agentId: 'main', authChoice: 'openai/openai-device-code' },
        },
      },
    ]);
  });

  it('never falls back to the service token: no human token is 401 with a sign-in link, a failed refresh is 503', async () => {
    state.humanToken = null;
    const res = await create(post({ type: 'model-auth-refresh' }), slugCtx());
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fmodels',
    });
    state.humanState = 'retry';
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx())).status).toBe(503);
    expect(calls).toEqual([]);
  });

  it('keeps 403 and 409 from the Control API as clear notices', async () => {
    upstream = () => j({ error: 'a model-auth directive is already in flight' }, 409);
    let res = await create(post({ type: 'model-auth-refresh' }), slugCtx());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/already running for this tenant/);
    upstream = () => j({ error: 'human principal not accepted on this route' }, 403);
    res = await create(post({ type: 'model-auth-refresh' }), slugCtx());
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/refused this for your account.*hub-admins/);
    upstream = () => j({ error: 'boom' }, 500);
    expect((await create(post({ type: 'model-auth-refresh' }), slugCtx())).status).toBe(502);
  });
});

describe('GET /api/hub/model-auth/:slug/directives/:id (progress)', () => {
  it("returns the device code to the admin, read with the admin's token", async () => {
    const res = await read(new Request('http://pulse/x'), idCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      stage: 'device-code',
      userCode: 'ABCD-1234',
      verificationUrl: 'https://auth.openai.com/codex/device',
    });
    expect(calls.map((c) => c.bearer)).toEqual([HUMAN]);
  });
  it('is admin only and human only', async () => {
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await read(new Request('http://pulse/x'), idCtx())).status).toBe(403);
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = null;
    expect((await read(new Request('http://pulse/x'), idCtx())).status).toBe(401);
    expect(calls).toEqual([]);
  });
  it('404s a directive of any other type, and a bad id before calling', async () => {
    upstream = () => j({ id: ID, type: 'run-diagnostic', status: 'done', result: { secret: 'x' } });
    const res = await read(new Request('http://pulse/x'), idCtx());
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain('secret');
    calls.length = 0;
    expect((await read(new Request('http://pulse/x'), idCtx('../../tokens'))).status).toBe(404);
    expect(calls).toEqual([]);
  });
});

describe('POST /api/hub/model-auth/:slug/directives/:id/cancel', () => {
  it('cancels as the admin; CSRF and role checked first', async () => {
    const req = (headers = H) =>
      new Request(`http://pulse:3000/api/hub/model-auth/example/directives/${ID}/cancel`, {
        method: 'POST',
        headers,
        body: '{}',
      });
    expect((await cancel(req({ ...H, origin: 'https://evil.example' }), idCtx())).status).toBe(403);
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await cancel(req(), idCtx())).status).toBe(403);
    expect(calls).toEqual([]);
    state.user = { id: 'c', roles: ['pulse-admin'] };
    const res = await cancel(req(), idCtx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'failed', message: 'Cancelled.' });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: `/api/tenants/example/directives/${ID}/cancel`,
        bearer: HUMAN,
        body: {},
      },
    ]);
  });
});

describe('GET /api/hub/model-auth (fleet)', () => {
  it('reads as the hub admin (account email included); viewers get the hub-admins-only notice without a call', async () => {
    const admin = await (await fleet()).json();
    expect(admin.rows.data[0]).toMatchObject({
      slug: 'brightwire',
      accountEmail: 'ops@brightwire.example',
    });
    expect(calls.map((c) => c.bearer)).toEqual([HUMAN]);
    calls.length = 0;
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    const res = await fleet();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows).toEqual({
      ok: false,
      status: 403,
      notice: 'Model sign-ins are visible to hub admins only.',
    });
    expect(JSON.stringify(body)).not.toContain('ops@brightwire.example');
    expect(calls).toEqual([]);
    // Never the service token, even for an admin whose hub sign-in lapsed.
    state.user = { id: 'c', roles: ['pulse-admin'] };
    state.humanToken = null;
    expect((await (await fleet()).json()).rows.status).toBe(403);
    expect(calls).toEqual([]);
  });
  it('shows a Control API 403 as the hub-admins-only notice', async () => {
    upstream = () => j({ error: 'hub-admin role required' }, 403);
    const body = await (await fleet()).json();
    expect(body.rows.notice).toMatch(/^Model sign-ins are visible to hub admins only\./);
  });
  it('404s on a spoke and needs a viewer', async () => {
    state.user = { id: 'u', roles: [] };
    expect((await fleet()).status).toBe(403);
    process.env.PULSE_MODE = 'spoke';
    expect((await fleet()).status).toBe(404);
  });
  it('degrades to a notice when the Control API has no model-auth route yet', async () => {
    upstream = () => j({ error: 'not found' }, 404);
    const body = await (await fleet()).json();
    expect(body.rows).toMatchObject({ ok: false, status: 404 });
    expect(body.rows.notice).toMatch(/No model sign-in status/);
  });
});

describe('hub-assistant directives (cursor, claude, codex, clear-cooldown)', () => {
  it('dispatches cursor browser-link, claude code-paste, codex device-code, and clear-cooldown directives', async () => {
    upstream = (method, path, body) => {
      if (method === 'POST' && path === '/api/tenants/hub-assistant/directives')
        return j({ id: ID, type: body?.type, status: 'queued', params: body?.params }, 201);
      return j({ error: 'not found' }, 404);
    };

    const cursorRes = await create(
      post({ type: 'model-auth-login', agentId: 'main', provider: 'cursor' }),
      slugCtx('hub-assistant'),
    );
    expect(cursorRes.status).toBe(200);
    expect(calls.at(-1)?.body).toMatchObject({
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'cursor/cursor-browser-link' },
    });

    const claudeRes = await create(
      post({ type: 'model-auth-login', agentId: 'main', provider: 'claude' }),
      slugCtx('hub-assistant'),
    );
    expect(claudeRes.status).toBe(200);
    expect(calls.at(-1)?.body).toMatchObject({
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'claude/claude-code-oauth' },
    });

    const antigravityRes = await create(
      post({ type: 'model-auth-login', agentId: 'main', provider: 'antigravity' }),
      slugCtx('hub-assistant'),
    );
    expect(antigravityRes.status).toBe(200);
    expect(calls.at(-1)?.body).toMatchObject({
      type: 'model-auth-login',
      params: { agentId: 'main', authChoice: 'antigravity/antigravity-oauth' },
    });

    const clearRes = await create(
      post({ type: 'model-auth-clear-cooldown', agentId: 'main', profileId: 'cursor:default' }),
      slugCtx('hub-assistant'),
    );
    expect(clearRes.status).toBe(200);
    expect(calls.at(-1)?.body).toMatchObject({
      type: 'model-auth-clear-cooldown',
      params: { agentId: 'main', profileId: 'cursor:default' },
    });
  });
});

describe('POST /api/hub/model-auth/:slug/directives/:id/code (Claude Code one-time code)', () => {
  const codeReq = (body: unknown, headers: Record<string, string> = H) =>
    new Request(`http://pulse:3000/api/hub/model-auth/hub-assistant/directives/${ID}/code`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });

  it('404s on a spoke, enforces CSRF and pulse-admin role, and validates slug and code before calling Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect(
      (await submitCode(codeReq({ code: 'ONE-TIME-CODE-1234' }), idCtx(ID, 'hub-assistant')))
        .status,
    ).toBe(404);
    process.env.PULSE_MODE = 'hub';

    for (const headers of [
      { ...H, origin: 'https://evil.example' },
      { ...H, 'sec-fetch-site': 'cross-site' },
      { ...H, 'content-type': 'text/plain' },
      { 'content-type': 'application/json' },
    ]) {
      expect(
        (
          await submitCode(
            codeReq({ code: 'ONE-TIME-CODE-1234' }, headers),
            idCtx(ID, 'hub-assistant'),
          )
        ).status,
      ).toBe(403);
    }

    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(
      (await submitCode(codeReq({ code: 'ONE-TIME-CODE-1234' }), idCtx(ID, 'hub-assistant')))
        .status,
    ).toBe(403);
    state.user = null;
    expect(
      (await submitCode(codeReq({ code: 'ONE-TIME-CODE-1234' }), idCtx(ID, 'hub-assistant')))
        .status,
    ).toBe(401);
    state.user = {
      id: 'casey',
      email: 'casey@brightwire.example',
      roles: ['pulse-admin', 'pulse-viewer'],
    };

    // Non-hub-assistant slug is refused with 400.
    expect(
      (await submitCode(codeReq({ code: 'ONE-TIME-CODE-1234' }), idCtx(ID, 'brightwire'))).status,
    ).toBe(400);
    // Short / whitespace / missing code is refused with 400.
    for (const bad of [{}, { code: 'abc' }, { code: 'has space' }, { code: 42 }]) {
      expect((await submitCode(codeReq(bad), idCtx(ID, 'hub-assistant'))).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('forwards the one-time code with the admin human token and never echoes the code in the response', async () => {
    const secretCode = 'SECRET-ONE-TIME-CLAUDE-CODE-9999';
    upstream = (method, path) => {
      if (method === 'POST' && path === `/api/tenants/hub-assistant/directives/${ID}/code`)
        return j({ accepted: true });
      return j({ error: 'not found' }, 404);
    };
    const res = await submitCode(
      codeReq({ code: `  ${secretCode}  ` }),
      idCtx(ID, 'hub-assistant'),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toEqual({ accepted: true });
    expect(JSON.stringify(json)).not.toContain(secretCode);
    expect(calls).toEqual([
      {
        method: 'POST',
        path: `/api/tenants/hub-assistant/directives/${ID}/code`,
        bearer: HUMAN,
        body: { code: secretCode },
      },
    ]);

    // Never falls back to service token.
    calls.length = 0;
    state.humanToken = null;
    expect(
      (await submitCode(codeReq({ code: secretCode }), idCtx(ID, 'hub-assistant'))).status,
    ).toBe(401);
    state.humanState = 'retry';
    expect(
      (await submitCode(codeReq({ code: secretCode }), idCtx(ID, 'hub-assistant'))).status,
    ).toBe(503);
    expect(calls).toEqual([]);
  });
});

describe('PUT /api/hub/model-auth/hub-assistant/failover', () => {
  const putReq = (body: unknown, headers: Record<string, string> = H) =>
    new Request('http://pulse:3000/api/hub/model-auth/hub-assistant/failover', {
      method: 'PUT',
      headers,
      body: JSON.stringify(body),
    });

  it('404s on a spoke, enforces CSRF and pulse-admin role, and validates failoverOrder before calling Control API', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect(
      (await saveFailover(putReq({ failoverOrder: ['claude', 'cursor', 'codex'] }))).status,
    ).toBe(404);
    process.env.PULSE_MODE = 'hub';

    for (const headers of [
      { ...H, origin: 'https://evil.example' },
      { ...H, 'sec-fetch-site': 'cross-site' },
      { ...H, 'content-type': 'text/plain' },
      { 'content-type': 'application/json' },
    ]) {
      expect(
        (await saveFailover(putReq({ failoverOrder: ['claude', 'cursor', 'codex'] }, headers)))
          .status,
      ).toBe(403);
    }

    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(
      (await saveFailover(putReq({ failoverOrder: ['claude', 'cursor', 'codex'] }))).status,
    ).toBe(403);
    state.user = null;
    expect(
      (await saveFailover(putReq({ failoverOrder: ['claude', 'cursor', 'codex'] }))).status,
    ).toBe(401);
    state.user = {
      id: 'casey',
      email: 'casey@brightwire.example',
      roles: ['pulse-admin', 'pulse-viewer'],
    };

    for (const bad of [[], ['cursor', 'cursor'], ['xai'], ['openai'], 'claude']) {
      expect((await saveFailover(putReq({ failoverOrder: bad }))).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  it('persists failoverOrder via PUT /api/tenants/hub-assistant/model-auth/failover with the admin human token', async () => {
    upstream = (method, path, body) => {
      if (method === 'PUT' && path === '/api/tenants/hub-assistant/model-auth/failover')
        return j({
          slug: 'hub-assistant',
          failoverOrder: body?.failoverOrder,
          defaultModels: { claude: 'claude-opus-4-5' },
        });
      return j({ error: 'not found' }, 404);
    };

    const res = await saveFailover(putReq({ failoverOrder: ['claude', 'codex', 'cursor'] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slug: 'hub-assistant',
      failoverOrder: ['claude', 'codex', 'cursor'],
      defaultModels: { claude: 'claude-opus-4-5' },
    });
    expect(calls).toEqual([
      {
        method: 'PUT',
        path: '/api/tenants/hub-assistant/model-auth/failover',
        bearer: HUMAN,
        body: { failoverOrder: ['claude', 'codex', 'cursor'] },
      },
    ]);

    calls.length = 0;
    state.humanToken = null;
    expect(
      (await saveFailover(putReq({ failoverOrder: ['claude', 'codex', 'cursor'] }))).status,
    ).toBe(401);
    state.humanState = 'retry';
    expect(
      (await saveFailover(putReq({ failoverOrder: ['claude', 'codex', 'cursor'] }))).status,
    ).toBe(503);
    expect(calls).toEqual([]);
  });

  it('PUT /api/hub/model-auth/[slug]/failover saves gateway failover order for hub and spokes with human token only', async () => {
    const putSlug = (slug: string, body: unknown, headers: Record<string, string> = H) =>
      new Request(`https://hub.example/api/hub/model-auth/${slug}/failover`, {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });

    // Rejects invalid gateway provider ids before calling Control API.
    expect(
      (
        await saveSlugFailover(
          putSlug('hub', { failoverOrder: ['cursor', 'claude'] }),
          slugCtx('hub'),
        )
      ).status,
    ).toBe(400);
    expect(calls).toEqual([]);

    upstream = (method, path, body) => {
      if (method === 'PUT' && path === '/api/tenants/hub/model-auth/failover') {
        return j({ slug: 'hub', failoverOrder: body?.failoverOrder, refreshed: true });
      }
      return j({ error: 'not found' }, 404);
    };

    const res = await saveSlugFailover(
      putSlug('hub', { failoverOrder: ['openai', 'xai'] }),
      slugCtx('hub'),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      slug: 'hub',
      failoverOrder: ['openai', 'xai'],
      refreshed: true,
    });
    expect(calls).toEqual([
      {
        method: 'PUT',
        path: '/api/tenants/hub/model-auth/failover',
        bearer: HUMAN,
        body: { failoverOrder: ['openai', 'xai'] },
      },
    ]);
  });
});
