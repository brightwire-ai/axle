import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.admin.SIGNATURE-HUMAN';
const ORIGIN = 'https://hub-pulse.example.test';
const CNF = `cnf_${'a'.repeat(32)}`;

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
let tier: 'production' | 'testbed' = 'production';

function mockControlApi() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const bearer = ((init?.headers as Record<string, string>)?.authorization ?? '').replace(
        /^Bearer /,
        '',
      );
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method: init?.method ?? 'GET', url, bearer, body });
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (u.pathname === '/api/hub/releases/auto-update' && (init?.method ?? 'GET') === 'GET') {
        return j({
          mode: 'off',
          autoMerge: false,
          deploymentTier: tier,
          allowedModes: tier === 'testbed' ? ['off', 'tagged', 'main'] : ['off', 'tagged'],
          configured: false,
          updatedBy: '',
          updatedAt: null,
          lastCheckedAt: null,
          lastCheckOutcome: '',
          lastAdoptedVersion: null,
          lastAdoptedAt: null,
          lastAdoptRunUrl: null,
          lastAdoptPrNumber: null,
          lastAdoptPrUrl: null,
          lastError: '',
        });
      }
      if (u.pathname === '/api/confirmations') {
        if (body?.mode === 'main' && tier !== 'testbed') {
          return j({ error: 'mode "main" is restricted to testbed hubs' }, 403);
        }
        return j({
          id: CNF,
          expiresAt: 1_900_000_000_000,
          preview: {
            mode: body?.mode,
            autoMerge: body?.autoMerge === true,
            previousMode: 'off',
            previousAutoMerge: false,
            deploymentTier: tier,
            effect: 'Updates automatic release adoption policy.',
            auditEvent: 'release.auto-update.updated',
          },
        });
      }
      if (u.pathname === `/api/confirmations/${CNF}/accept`) {
        return j({ id: CNF, confirmed: true });
      }
      if (u.pathname === '/api/hub/releases/auto-update' && init?.method === 'POST') {
        return j({
          mode: body?.mode,
          autoMerge: body?.autoMerge === true,
          deploymentTier: tier,
          allowedModes: tier === 'testbed' ? ['off', 'tagged', 'main'] : ['off', 'tagged'],
          configured: true,
          updatedBy: 'human:admin@example.test via pulse',
          updatedAt: '2026-12-18T12:00:00Z',
          lastCheckedAt: null,
          lastCheckOutcome: '',
          lastAdoptedVersion: null,
          lastAdoptedAt: null,
          lastAdoptRunUrl: null,
          lastAdoptPrNumber: null,
          lastAdoptPrUrl: null,
          lastError: '',
        });
      }
      return j({ error: 'not found' }, 404);
    }),
  );
}

const URL_ = 'http://pulse:3000/api/hub/releases/auto-update';
const HEADERS = {
  origin: ORIGIN,
  'content-type': 'application/json',
  'sec-fetch-site': 'same-origin',
};
function postReq(body: unknown, headers: Record<string, string> = HEADERS) {
  return new Request(URL_, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  process.env.PULSE_MODE = 'hub';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'axh_pulse_service';
  state.user = { id: 'admin', roles: ['pulse-admin', 'pulse-viewer'] };
  state.humanToken = HUMAN;
  state.humanState = null;
  tier = 'production';
  calls.length = 0;
  mockControlApi();
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
});

describe('/api/hub/releases/auto-update BFF route', () => {
  it('returns 404 on spokes and fails closed on unauthenticated, non-admin, CSRF, and missing human token', async () => {
    process.env.PULSE_MODE = 'spoke';
    expect((await GET()).status).toBe(404);
    expect((await POST(postReq({ step: 'preview', mode: 'tagged' }))).status).toBe(404);

    process.env.PULSE_MODE = 'hub';
    state.user = null;
    expect((await GET()).status).toBe(401);
    expect((await POST(postReq({ step: 'preview', mode: 'tagged' }))).status).toBe(401);

    state.user = { id: 'viewer', roles: ['pulse-viewer'] };
    expect((await GET()).status).toBe(403);
    expect((await POST(postReq({ step: 'preview', mode: 'tagged' }))).status).toBe(403);

    state.user = { id: 'admin', roles: ['pulse-admin'] };
    const badOrigin = await POST(
      postReq(
        { step: 'preview', mode: 'tagged' },
        { origin: 'https://evil.example.test', 'content-type': 'application/json' },
      ),
    );
    expect(badOrigin.status).toBe(403);

    state.humanToken = null;
    const noHumanGet = await GET();
    expect(noHumanGet.status).toBe(401);
    const noHumanPost = await POST(postReq({ step: 'preview', mode: 'tagged' }));
    expect(noHumanPost.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it('reads current setting and runs preview -> confirm using the human token only (never service token)', async () => {
    const readRes = await GET();
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toMatchObject({ mode: 'off', autoMerge: false });

    const prevRes = await POST(postReq({ step: 'preview', mode: 'tagged', autoMerge: true }));
    expect(prevRes.status).toBe(200);
    const prevBody = await prevRes.json();
    expect(prevBody.confirmationId).toBe(CNF);
    expect(prevBody.mode).toBe('tagged');
    expect(prevBody.autoMerge).toBe(true);

    const cnfRes = await POST(
      postReq({
        step: 'confirm',
        confirmationId: CNF,
        mode: 'tagged',
        autoMerge: true,
      }),
    );
    expect(cnfRes.status).toBe(200);
    const cnfBody = await cnfRes.json();
    expect(cnfBody.mode).toBe('tagged');
    expect(cnfBody.autoMerge).toBe(true);

    expect(calls.every((c) => c.bearer === HUMAN)).toBe(true);
    expect(JSON.stringify(cnfBody)).not.toContain(HUMAN);
  });

  it('propagates 403 when production hub refuses main channel and rejects invalid combos before calling Control API', async () => {
    const badCombo = await POST(postReq({ step: 'preview', mode: 'off', autoMerge: true }));
    expect(badCombo.status).toBe(400);
    expect(calls).toEqual([]);

    const prodMain = await POST(postReq({ step: 'preview', mode: 'main', autoMerge: false }));
    expect(prodMain.status).toBe(403);
  });
});
