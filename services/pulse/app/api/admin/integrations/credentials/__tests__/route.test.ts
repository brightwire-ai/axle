import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.lead.SIGNATURE-HUMAN';
const ORIGIN = 'https://acme-pulse.example.test';
const SENTINEL = 'fixture-value-route-sentinel-58';
const cnf = (n: number) => `cnf_${n.toString(16).padStart(32, '0')}`;

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  humanToken: null as string | null,
  humanState: null as null | 'retry',
  modes: [] as string[],
}));
vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/human/token', () => ({
  humanAccessFor: async (mode: string) => {
    state.modes.push(mode);
    return {
      token: state.humanToken,
      state: state.humanToken ? 'active' : (state.humanState ?? 'reauth'),
    };
  },
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({ tenant: { publicUrl: ORIGIN, slug: 'acme' } }),
}));

import { GET, POST, PUT } from '../route';

const calls: { url: string; bearer: string; body: Record<string, unknown> }[] = [];
let echo = false;
function controlApi() {
  let n = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({
        url,
        bearer: ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
          /^Bearer /,
          '',
        ),
        body,
      });
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (path === '/api/confirmations') {
        n += 1;
        return j({
          id: cnf(n),
          expiresAt: 1_800_000_000_000,
          preview: {
            name: body.name,
            mode: 'integration',
            exists: false,
            versionCount: 0,
            effect: 'Creates it.',
          },
        });
      }
      if (/\/accept$/.test(path)) return j({ confirmed: true });
      const m = /^\/api\/secrets\/([^/]+)\/value$/.exec(path);
      if (m)
        return echo
          ? j({ error: `refused ${body.value}` }, 409)
          : j(
              {
                name: decodeURIComponent(m[1]),
                version: '3',
                createdAt: '2026-10-09T12:00:00.000Z',
              },
              201,
            );
      return j({ error: 'not found' }, 404);
    }),
  );
}

const URL_ = 'http://pulse:3000/api/admin/integrations/credentials';
const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
const req = (body: unknown, headers: Record<string, string> = HEADERS, url = URL_) =>
  new Request(url, {
    method: 'POST',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const confirmBody = {
  step: 'confirm',
  server: 'outlook',
  values: { CLIENT_SECRET: SENTINEL },
  confirmationIds: { CLIENT_SECRET: cnf(3) },
};

const logs: string[] = [];
beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  process.env.FEATURE_INTEGRATIONS = 'true';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axt_tenant_service';
  state.user = { id: 'lead', roles: ['pulse-admin', 'pulse-viewer', 'spoke-admin'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  state.modes = [];
  echo = false;
  calls.length = 0;
  logs.length = 0;
  controlApi();
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      logs.push(a.map(String).join(' '));
    });
});
afterEach(() => {
  for (const k of ['PULSE_MODE', 'FEATURE_INTEGRATIONS', 'CONTROL_API_URL', 'CONTROL_API_TOKEN'])
    delete process.env[k];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('POST /api/admin/integrations/credentials gates', () => {
  it('404s in hub mode and when the Integrations feature is off; no call', async () => {
    process.env.PULSE_MODE = 'hub';
    expect((await POST(req(confirmBody))).status).toBe(404);
    process.env.PULSE_MODE = 'spoke';
    delete process.env.FEATURE_INTEGRATIONS;
    expect((await POST(req(confirmBody))).status).toBe(404);
    expect(calls).toEqual([]);
  });

  it('GET and other methods are refused (405)', async () => {
    for (const res of [await GET(), await PUT()]) {
      expect(res.status).toBe(405);
      expect(res.headers.get('allow')).toBe('POST');
    }
  });

  it('refuses cross-site and non-JSON requests (CSRF), and any query string', async () => {
    const cases: Record<string, string>[] = [
      { 'content-type': 'application/json' },
      { origin: 'https://evil.example', 'content-type': 'application/json' },
      { origin: ORIGIN, 'content-type': 'text/plain' },
      { origin: ORIGIN, 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of cases)
      expect((await POST(req(confirmBody, headers))).status, JSON.stringify(headers)).toBe(403);
    const q = await POST(req(confirmBody, HEADERS, `${URL_}?value=${SENTINEL}`));
    expect(q.status).toBe(400);
    expect(await q.text()).not.toContain(SENTINEL);
    expect(calls).toEqual([]);
  });

  it('needs a session, the Pulse admin role and spoke-admins; viewers and operator sessions are refused', async () => {
    state.user = null;
    expect((await POST(req(confirmBody))).status).toBe(401);
    state.user = { id: 'v', roles: ['pulse-viewer', 'spoke-admin'] };
    expect((await POST(req(confirmBody))).status).toBe(403);
    state.user = { id: 'o', roles: ['pulse-admin', 'spoke-admin'], operator: true };
    expect((await POST(req(confirmBody))).status).toBe(403);
    state.user = { id: 'pa', roles: ['pulse-admin', 'pulse-viewer'] };
    const r = await POST(req(confirmBody));
    expect(r.status).toBe(403);
    expect((await r.json()).error).toContain('spoke-admins');
    expect(calls).toEqual([]);
  });

  it('no token: 401 with a sign-in path; a transient refresh failure: 503; neither calls the Control API', async () => {
    state.humanToken = null;
    const r = await POST(req(confirmBody));
    expect(r.status).toBe(401);
    expect(await r.json()).toMatchObject({
      reauth: true,
      signInPath: '/auth/signin?callbackUrl=%2Fadmin',
    });
    state.humanState = 'retry';
    expect((await POST(req(confirmBody))).status).toBe(503);
    expect(calls).toEqual([]);
    expect(state.modes.every((m) => m === 'spoke')).toBe(true);
  });

  it('refuses unknown steps, servers, malformed bodies and oversize bodies', async () => {
    expect((await POST(req({ step: 'nope', server: 'outlook' }))).status).toBe(400);
    expect((await POST(req({ step: 'preview', server: 'planka' }))).status).toBe(400);
    expect((await POST(req('{not json'))).status).toBe(400);
    expect((await POST(req({ step: 'confirm', server: 'outlook', values: 'x' }))).status).toBe(400);
    expect((await POST(req({ step: 'preview', server: 'outlook', keys: [1] }))).status).toBe(400);
    const big = await POST(req({ ...confirmBody, values: { CLIENT_SECRET: 'x'.repeat(700_000) } }));
    expect(big.status).toBe(413);
    expect(calls).toEqual([]);
  });
});

describe('POST /api/admin/integrations/credentials flow', () => {
  it("preview: one confirmation per key as the person, for this tenant's names; no value needed or echoed", async () => {
    const res = await POST(
      req({ step: 'preview', server: 'outlook', values: { CLIENT_SECRET: SENTINEL } }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SENTINEL);
    const body = JSON.parse(text);
    expect(body.items.map((i: { name: string }) => i.name)).toEqual([
      'int--outlook--acme--CLIENT_SECRET',
    ]);
    const all = await (await POST(req({ step: 'preview', server: 'outlook' }))).json();
    expect(all.items.map((i: { key: string }) => i.key)).toEqual([
      'TENANT_ID',
      'CLIENT_ID',
      'CLIENT_SECRET',
    ]);
    expect(
      calls.every((c) => c.bearer === HUMAN && !JSON.stringify(c.body).includes(SENTINEL)),
    ).toBe(true);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('confirm: writes as the person and answers names, versions and times only', async () => {
    const res = await POST(req(confirmBody));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      server: 'outlook',
      tenant: 'acme',
      results: [
        {
          key: 'CLIENT_SECRET',
          name: 'int--outlook--acme--CLIENT_SECRET',
          ok: true,
          version: '3',
          createdAt: '2026-10-09T12:00:00.000Z',
        },
      ],
      skipped: ['TENANT_ID', 'CLIENT_ID'],
    });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/api/confirmations/${cnf(3)}/accept`,
      '/api/secrets/int--outlook--acme--CLIENT_SECRET/value',
    ]);
    expect(calls[1]).toMatchObject({
      bearer: HUMAN,
      body: { value: SENTINEL, confirmationId: cnf(3) },
    });
    expect(text).not.toContain(SENTINEL);
  });

  it('mercury confirm writes only int--mercury--<slug>--MERCURY_BANK_TOKEN and scrubs the value', async () => {
    echo = true;
    const res = await POST(
      req({
        step: 'confirm',
        server: 'mercury',
        values: { MERCURY_BANK_TOKEN: SENTINEL },
        confirmationIds: { MERCURY_BANK_TOKEN: cnf(1) },
      }),
    );
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text).results).toEqual([
      {
        key: 'MERCURY_BANK_TOKEN',
        name: 'int--mercury--acme--MERCURY_BANK_TOKEN',
        ok: false,
        notice: expect.stringContaining('409'),
      },
    ]);
    expect(JSON.parse(text).skipped).toEqual(['MERCURY_API_TOKEN']);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      `/api/confirmations/${cnf(1)}/accept`,
      '/api/secrets/int--mercury--acme--MERCURY_BANK_TOKEN/value',
    ]);
    expect(text).not.toContain(SENTINEL);
    expect(logs.join('\n')).not.toContain(SENTINEL);
    expect(calls.every((c) => !c.url.includes(SENTINEL))).toBe(true);
  });

  it('sentinel: the value is never in a response, a log line or a URL, even when the Control API echoes it', async () => {
    echo = true;
    const res = await POST(req(confirmBody));
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(text).toContain('409');
    expect(text).not.toContain(SENTINEL);
    expect(calls.every((c) => !c.url.includes(SENTINEL) && !c.url.includes('?'))).toBe(true);
    expect(logs.join('\n')).not.toContain(SENTINEL);
  });
});
