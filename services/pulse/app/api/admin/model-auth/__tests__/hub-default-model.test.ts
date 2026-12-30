/**
 * The hub subscription default-model Save route (Casey 2026-11-19): hub only (a spoke 404s it), CSRF and the
 * pulse-admin role for the write, the signed-in hub admin's own token only (no service-token fallback), the C90.1
 * refusals as plain language, and the picker read for the selector's options.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.casey.SIGNATURE-HUMAN';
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
vi.mock('@/lib/modules', () => ({ pulseMode: () => process.env.PULSE_MODE || 'hub' }));

import { GET, POST } from '../hub-default-model/route';

const SAVE = '/api/tenants/example/model-auth/default-model/save';
const STATUS = '/api/tenants/example/model-auth';
const NOW = Date.parse('2026-11-19T12:00:00Z');
const REPORT = {
  slug: 'example',
  reportedAt: '2026-11-19T11:55:00Z',
  stale: false,
  agents: [
    {
      agentId: 'main',
      providers: [
        {
          provider: 'openai-codex',
          status: 'ok',
          accountEmail: 'ops@brightwire.example',
          models: { ids: ['openai/gpt-5.6-sol', 'openai/gpt-5.5'], readAt: NOW },
          gatewayModels: { ids: ['openai/gpt-5.5'] },
          defaultModel: 'openai/gpt-5.6-sol',
        },
      ],
    },
  ],
};
const MERGED = {
  slug: 'example',
  family: 'openai',
  model: 'openai/gpt-5.5',
  from: 'openai/gpt-5.6-sol',
  path: 'spokes/example/values.yaml',
  key: 'sidecar.modelAuthChain.openaiModel',
  pr: {
    number: 41,
    url: 'https://github.example/org/fleet/pull/41',
    branch: 'model-auth/brightwire/openai-model-save',
    sha: 'sha-1',
    reused: false,
    draft: false,
  },
  merged: true,
  mergeSha: 'merge-41',
};

const calls: {
  method: string;
  path: string;
  bearer: string;
  body: Record<string, unknown> | null;
}[] = [];
let upstream: (method: string, path: string, body: Record<string, unknown> | null) => Response;
const j = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  state.user = {
    id: 'casey',
    email: 'casey@brightwire.example',
    roles: ['pulse-admin', 'pulse-viewer'],
  };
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
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init?.method ?? 'GET', path: u.pathname, bearer, body });
      return upstream(init?.method ?? 'GET', u.pathname, body);
    }),
  );
});
afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  vi.unstubAllGlobals();
});

const H = { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' };
const get = (slug = 'example', family = 'openai') =>
  new Request(
    `http://pulse:3000/api/admin/model-auth/hub-default-model?slug=${slug}&family=${family}`,
  );
const post = (body: unknown, headers: Record<string, string> = H) =>
  new Request('http://pulse:3000/api/admin/model-auth/hub-default-model', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

describe("GET /api/admin/model-auth/hub-default-model (the selector's options)", () => {
  it('404s on a spoke and needs the pulse-admin role; never the service token', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await GET(get())).status).toBe(404);
    process.env.PULSE_MODE = 'hub';
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect((await GET(get())).status).toBe(403);
    state.user = {
      id: 'casey',
      email: 'casey@brightwire.example',
      roles: ['pulse-admin', 'pulse-viewer'],
    };
    expect((await GET(get('Bad_Slug'))).status).toBe(404);
    expect((await GET(get('example', 'anthropic'))).status).toBe(404);
    state.user = null;
    expect((await GET(get())).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("reads the spoke's status as the admin and returns the picker from its subscription list (no email)", async () => {
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    upstream = (method, path) => (path === STATUS ? j(REPORT) : j({ error: 'not found' }, 404));
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      slug: 'example',
      family: 'openai',
      picker: {
        enabled: true,
        current: 'openai/gpt-5.6-sol',
        options: [
          { id: 'openai/gpt-5.6-sol', current: true, submittable: false },
          { id: 'openai/gpt-5.5', current: false, submittable: true },
        ],
      },
    });
    expect(JSON.stringify(await (await GET(get())).json())).not.toContain('ops@brightwire.example');
    expect(calls.at(-1)).toEqual({ method: 'GET', path: STATUS, bearer: HUMAN, body: null });
  });

  it('answers picker null when the spoke has no report yet; 503 on a failed refresh, 401 with a sign-in link without a token', async () => {
    upstream = () => j({ error: 'not found' }, 404);
    const res = await GET(get());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: 'example', family: 'openai', picker: null });
    state.humanToken = null;
    state.humanState = 'retry';
    expect((await GET(get())).status).toBe(503);
    state.humanState = null;
    const out = await GET(get());
    expect(out.status).toBe(401);
    expect(await out.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fmodels',
    });
  });
});

describe('POST /api/admin/model-auth/hub-default-model (the Save)', () => {
  it('404s on a spoke, refuses cross-site, needs the pulse-admin role, and validates the body before any Control API call', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect(
      (await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }))).status,
    ).toBe(404);
    process.env.PULSE_MODE = 'hub';
    for (const headers of [
      { ...H, origin: 'https://evil.example' },
      { ...H, 'sec-fetch-site': 'cross-site' },
      { 'content-type': 'application/json' },
    ]) {
      expect(
        (await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }, headers)))
          .status,
      ).toBe(403);
    }
    state.user = { id: 'v', roles: ['pulse-viewer'] };
    expect(
      (await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }))).status,
    ).toBe(403);
    state.user = null;
    expect(
      (await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }))).status,
    ).toBe(401);
    state.user = {
      id: 'casey',
      email: 'casey@brightwire.example',
      roles: ['pulse-admin', 'pulse-viewer'],
    };
    for (const [body, want] of [
      [{ slug: 'Bad_Slug', family: 'openai', model: 'openai/gpt-5.5' }, 404],
      [{ slug: 'example', family: 'anthropic', model: 'anthropic/x' }, 404],
      [{ family: 'openai', model: 'openai/gpt-5.5' }, 404],
      [{}, 404],
      [{ slug: 'example', family: 'openai', model: 'gpt-5.5' }, 400],
      [{ slug: 'example', family: 'openai', model: 'xai/grok-4.8' }, 400],
    ] as [Record<string, unknown>, number][]) {
      expect((await POST(post(body))).status, JSON.stringify(body)).toBe(want);
    }
    expect(calls).toEqual([]);
  });

  it('saves as the admin with {family, model} on the save route (never the spoke propose route) and reports the merge', async () => {
    upstream = (method, path) =>
      method === 'POST' && path === SAVE ? j(MERGED, 200) : j({ error: 'not found' }, 404);
    const res = await POST(
      post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5', extra: 1 }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      model: 'openai/gpt-5.5',
      from: 'openai/gpt-5.6-sol',
      merged: true,
      mergeSha: 'merge-41',
      reason: null,
      path: 'spokes/example/values.yaml',
      target: null,
      seats: [],
      unchanged: [],
      pr: { number: 41, url: MERGED.pr.url },
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: SAVE,
        bearer: HUMAN,
        body: { family: 'openai', model: 'openai/gpt-5.5' },
      },
    ]);
  });

  it('forwards an explicit hub or spoke target and drops any other target', async () => {
    upstream = (method, path) =>
      method === 'POST' && path === SAVE ? j(MERGED, 200) : j({ error: 'not found' }, 404);
    await POST(post({ slug: 'acme', family: 'openai', model: 'openai/gpt-5.5', target: 'spoke' }));
    await POST(post({ slug: 'hub', family: 'openai', model: 'openai/gpt-5.5', target: 'hub' }));
    await POST(post({ slug: 'acme', family: 'openai', model: 'openai/gpt-5.5', target: 'other' }));
    expect(calls.map((c) => c.body)).toEqual([
      { family: 'openai', model: 'openai/gpt-5.5', target: 'spoke' },
      { family: 'openai', model: 'openai/gpt-5.5', target: 'hub' },
      { family: 'openai', model: 'openai/gpt-5.5' },
    ]);
  });

  it('passes the hub fleet file and the named seats through to the page', async () => {
    upstream = () =>
      j({
        ...MERGED,
        path: 'hub/agents-values.yaml',
        target: 'hub',
        seats: ['main', 'sonya-support'],
        unchanged: ['engineering (coding seat; stays on the coding alias)'],
      });
    const res = await POST(post({ slug: 'hub', family: 'openai', model: 'openai/gpt-5.5' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      path: 'hub/agents-values.yaml',
      target: 'hub',
      seats: ['main', 'sonya-support'],
      unchanged: ['engineering (coding seat; stays on the coding alias)'],
    });
  });

  it('202 with the reason when the checks are still pending; the pull request is never a draft', async () => {
    upstream = () =>
      j(
        {
          ...MERGED,
          merged: false,
          mergeSha: null,
          reason: 'checks are still pending on the head commit (fleet-ci)',
        },
        202,
      );
    const res = await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }));
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      merged: false,
      reason: 'checks are still pending on the head commit (fleet-ci)',
      pr: { number: 41 },
    });
  });

  it('forwards pending-review state, outstanding checks, current/requested model, and applied=false on POST 202 and GET refresh', async () => {
    upstream = (method, path) => {
      if (method === 'POST' && path === SAVE) {
        return j(
          {
            ...MERGED,
            merged: false,
            mergeSha: null,
            state: 'pending-review',
            applied: false,
            reconciled: false,
            outstanding: ['axle/independent-review'],
            currentModel: 'openai/gpt-5.6-sol',
            requestedModel: 'openai/gpt-5.5',
            continueOutsideRequest: true,
            reason: 'checks are still pending on the head commit (axle/independent-review)',
          },
          202,
        );
      }
      if (method === 'GET' && path === STATUS) {
        return j({
          ...REPORT,
          pendingSaves: {
            openai: {
              family: 'openai',
              state: 'pending-review',
              applied: false,
              reconciled: false,
              merged: false,
              currentModel: 'openai/gpt-5.6-sol',
              requestedModel: 'openai/gpt-5.5',
              outstanding: ['axle/independent-review'],
              reason: 'checks are still pending on the head commit (axle/independent-review)',
              pr: { number: 41, url: MERGED.pr.url },
            },
          },
        });
      }
      return j({ error: 'not found' }, 404);
    };

    const postRes = await POST(
      post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }),
    );
    expect(postRes.status).toBe(202);
    expect(await postRes.json()).toMatchObject({
      merged: false,
      state: 'pending-review',
      applied: false,
      reconciled: false,
      outstanding: ['axle/independent-review'],
      currentModel: 'openai/gpt-5.6-sol',
      requestedModel: 'openai/gpt-5.5',
      continueOutsideRequest: true,
      pr: { number: 41, url: MERGED.pr.url },
    });

    const getRes = await GET(get());
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      slug: 'example',
      family: 'openai',
      picker: {
        current: 'openai/gpt-5.6-sol',
        pendingSave: {
          state: 'pending-review',
          applied: false,
          reconciled: false,
          currentModel: 'openai/gpt-5.6-sol',
          requestedModel: 'openai/gpt-5.5',
          outstanding: ['axle/independent-review'],
          pr: { number: 41, url: MERGED.pr.url },
        },
      },
    });
  });

  it('never falls back to the service token; a failed refresh is 503', async () => {
    state.humanToken = null;
    state.humanState = 'retry';
    expect(
      (await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }))).status,
    ).toBe(503);
    state.humanState = null;
    const res = await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fmodels',
    });
    expect(calls).toEqual([]);
  });

  it('keeps the C90.1 refusals as plain-language notices with their status', async () => {
    const refusals: Array<[number, string, string]> = [
      [
        409,
        'openai/gpt-5.6-sol is already the openai default',
        'That model is already the default.',
      ],
      [
        409,
        'cannot change the openai default: the subscription model list could not be read (not-readable)',
        'The subscription model list could not be read (not-readable), so this default cannot be changed. Refresh the status and try again.',
      ],
      [
        422,
        "openai/gpt-6.1-sol cannot be submitted: not available on this workspace's gateway version yet",
        'That model is not available on this gateway yet.',
      ],
      [
        422,
        "openai/gpt-4.1 is not in the signed-in openai subscription's model list",
        "That model is not in this subscription's list. Refresh the status and try again.",
      ],
      [
        503,
        'fleet pull requests are not configured',
        'Changing the default model is not available for this fleet yet.',
      ],
    ];
    for (const [status, error, want] of refusals) {
      upstream = () => j({ error }, status);
      const res = await POST(post({ slug: 'example', family: 'openai', model: 'openai/gpt-5.5' }));
      expect(res.status, error).toBe(status);
      expect(await res.json(), error).toMatchObject({ error: want });
    }
  });

  it('reads hub-assistant picker for cursor/claude/codex and persists default-model saves with no fleet PR', async () => {
    const assistantReport = {
      slug: 'hub-assistant',
      reportedAt: '2026-12-08T15:00:00Z',
      stale: false,
      failoverOrder: ['claude', 'cursor', 'codex'],
      defaultModels: { claude: 'claude-sonnet-4-5' },
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'claude',
              status: 'ok',
              models: { ids: ['claude-sonnet-4-5', 'claude-opus-4-5'] },
              defaultModel: 'claude-sonnet-4-5',
            },
            {
              provider: 'cursor',
              status: 'cooldown',
              models: { ids: ['composer-2', 'gpt-5.4'] },
              defaultModel: 'composer-2',
            },
          ],
        },
      ],
    };
    upstream = (method, path, body) => {
      if (method === 'GET' && path === '/api/tenants/hub-assistant/model-auth')
        return j(assistantReport);
      if (method === 'POST' && path === '/api/tenants/hub-assistant/model-auth/default-model/save')
        return j({
          slug: 'hub-assistant',
          target: 'hub-assistant',
          family: body?.family ?? 'claude',
          provider: body?.family ?? 'claude',
          model: body?.model,
          modelId: body?.model,
          from: 'claude-sonnet-4-5',
          merged: true,
          persisted: true,
          failoverOrder: ['claude', 'cursor', 'codex'],
          defaultModels: { claude: body?.model },
        });
      return j({ error: 'not found' }, 404);
    };

    const getRes = await GET(get('hub-assistant', 'claude'));
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({
      slug: 'hub-assistant',
      family: 'claude',
      picker: {
        kind: 'claude',
        enabled: true,
        current: 'claude-sonnet-4-5',
        options: [
          { id: 'claude-sonnet-4-5', current: true, submittable: true },
          { id: 'claude-opus-4-5', current: false, submittable: true },
        ],
      },
    });

    // Rejects invalid model id on hub-assistant before calling Control API.
    calls.length = 0;
    const badRes = await POST(
      post({ slug: 'hub-assistant', family: 'claude', model: 'bad; rm -rf /' }),
    );
    expect(badRes.status).toBe(400);
    expect(calls).toEqual([]);

    // Persists valid hub-assistant default model with no PR required.
    const saveRes = await POST(
      post({ slug: 'hub-assistant', family: 'claude', model: 'claude-opus-4-5' }),
    );
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toMatchObject({
      model: 'claude-opus-4-5',
      merged: true,
      persisted: true,
      target: 'hub-assistant',
      pr: null,
      defaultModels: { claude: 'claude-opus-4-5' },
    });
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '/api/tenants/hub-assistant/model-auth/default-model/save',
        bearer: HUMAN,
        body: { family: 'claude', model: 'claude-opus-4-5' },
      },
    ]);

    // Normalizes openai -> codex when saving for hub-assistant.
    calls.length = 0;
    const codexRes = await POST(
      post({ slug: 'hub-assistant', family: 'openai', model: 'gpt-5.4' }),
    );
    expect(codexRes.status).toBe(200);
    expect(calls[0]?.body).toEqual({ family: 'codex', model: 'gpt-5.4' });
  });
});
