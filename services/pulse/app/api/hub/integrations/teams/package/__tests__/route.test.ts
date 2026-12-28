import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; email?: string; roles: string[]; operator?: boolean },
  humanToken: null as string | null,
  fetchFn: null as unknown as (url: string, init?: RequestInit) => Promise<Response>,
}));

vi.mock('@/lib/auth', () => ({
  auth: async () => (state.user ? { user: state.user } : null),
}));

vi.mock('@/lib/hub/human-token', () => ({
  getHumanAccess: async () => ({
    token: state.humanToken,
    state: state.humanToken ? 'active' : 'none',
  }),
}));

import { GET } from '@/app/api/hub/integrations/teams/package/route';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SHA256_HUB = 'a'.repeat(64);
const SHA256_OPS = 'b'.repeat(64);
const HUMAN_TOKEN = 'eyJhbGciOiJSUzI1NiJ9.hub-admin-test.sig';
const SERVICE_TOKEN = 'axh_pulse_test_service_token';

let HUB_ZIP: Buffer;
let OPS_ZIP: Buffer;

function pkgMeta(
  slug: string,
  version: string,
  appName: string,
  sha256: string,
  extra: Record<string, unknown> = {},
) {
  return {
    configured: true,
    version,
    filename: `${slug}-teams-${version}.zip`,
    sourceSha: SHA,
    sha256,
    size: 17169,
    appName,
    appId: '11111111-2222-3333-4444-555555555555',
    channelReady: true,
    ...extra,
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const req = (qs = '') =>
  Object.assign(new Request(`http://t/api/hub/integrations/teams/package${qs}`), {
    nextUrl: new URL(`http://t/api/hub/integrations/teams/package${qs}`),
  }) as unknown as import('next/server').NextRequest;

const admin = { id: 'a1', email: 'admin@example.test', roles: ['pulse-admin'] };
const viewer = { id: 'v1', email: 'viewer@example.test', roles: ['pulse-viewer'] };

const ROSTER = [
  { slug: 'hub', displayName: 'Hub', profile: 'hub', status: 'active' },
  { slug: 'operations', displayName: 'Operations', profile: 'standard', status: 'active' },
  { slug: 'finance', displayName: 'Finance', profile: 'standard', status: 'active' },
  { slug: 'retired-spoke', displayName: 'Retired', profile: 'standard', status: 'decommissioned' },
];

beforeEach(async () => {
  process.env.PULSE_MODE = 'hub';
  process.env.FEATURE_INTEGRATIONS = 'true';
  process.env.CONTROL_API_URL = 'http://control-api.test:8080';
  process.env.CONTROL_API_TOKEN = SERVICE_TOKEN;
  delete process.env.PULSE_TENANT_SLUG;
  state.user = admin;
  state.humanToken = HUMAN_TOKEN;

  if (!HUB_ZIP) {
    const z = new JSZip();
    z.file('manifest.json', JSON.stringify({ version: '1.2.0', name: { short: 'Hub Ops' } }));
    z.file('color.png', 'c');
    z.file('outline.png', 'o');
    HUB_ZIP = await z.generateAsync({ type: 'nodebuffer' });
  }
  if (!OPS_ZIP) {
    const z = new JSZip();
    z.file(
      'manifest.json',
      JSON.stringify({ version: '2.1.0', name: { short: 'Operations Bot' } }),
    );
    z.file('color.png', 'c');
    z.file('outline.png', 'o');
    OPS_ZIP = await z.generateAsync({ type: 'nodebuffer' });
  }

  state.fetchFn = vi.fn(async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/api/tenants') return json(200, ROSTER);
    if (u.pathname === '/api/tenants/hub/teams/package') {
      const m = pkgMeta('hub', '1.2.0', 'Hub Ops', SHA256_HUB);
      return u.searchParams.get('meta') === '1'
        ? json(200, m)
        : json(200, { ...m, zipBase64: HUB_ZIP.toString('base64') });
    }
    if (u.pathname === '/api/tenants/operations/teams/package') {
      const m = pkgMeta('operations', '2.1.0', 'Operations Bot', SHA256_OPS);
      return u.searchParams.get('meta') === '1'
        ? json(200, m)
        : json(200, { ...m, zipBase64: OPS_ZIP.toString('base64') });
    }
    if (u.pathname === '/api/tenants/finance/teams/package') {
      return json(200, { configured: false, reason: 'no_fleet_file' });
    }
    return json(404, { error: 'unknown tenant' });
  });

  vi.stubGlobal('fetch', ((url: string | URL | Request, init?: RequestInit) =>
    state.fetchFn(String(url), init)) as unknown as typeof fetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.PULSE_MODE;
  delete process.env.FEATURE_INTEGRATIONS;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  delete process.env.PULSE_TENANT_SLUG;
});

describe('GET /api/hub/integrations/teams/package', () => {
  it('404 outside hub mode or when integrations feature is off, before auth or upstream calls', async () => {
    state.user = null;
    process.env.PULSE_MODE = 'spoke';
    expect((await GET(req('?meta=1'))).status).toBe(404);
    expect((await GET(req('?slug=operations&meta=1'))).status).toBe(404);
    process.env.PULSE_MODE = 'hub';
    process.env.FEATURE_INTEGRATIONS = 'false';
    expect((await GET(req('?meta=1'))).status).toBe(404);
    expect(state.fetchFn).not.toHaveBeenCalled();
  });

  it('401 without a session; 403 for a user with no Pulse role', async () => {
    state.user = null;
    expect((await GET(req('?meta=1'))).status).toBe(401);
    expect((await GET(req('?slug=operations'))).status).toBe(401);
    state.user = { id: 'x', email: 'x@example.test', roles: [] };
    expect((await GET(req('?meta=1'))).status).toBe(403);
    expect(state.fetchFn).not.toHaveBeenCalled();
  });

  it('defaults to the hub package when ?slug is omitted and matches ?meta=1 on download', async () => {
    const metaRes = await GET(req('?meta=1'));
    expect(metaRes.status).toBe(200);
    const { package: metaPkg } = await metaRes.json();
    expect(metaPkg).toMatchObject({
      configured: true,
      version: '1.2.0',
      filename: 'hub-teams-1.2.0.zip',
      appName: 'Hub Ops',
    });
    expect(metaPkg.zipBase64).toBeUndefined();

    const zipRes = await GET(req());
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    expect(zipRes.headers.get('content-disposition')).toBe(
      `attachment; filename="${metaPkg.filename}"`,
    );
    expect(zipRes.headers.get('x-teams-package-version')).toBe(metaPkg.version);
    expect(zipRes.headers.get('x-teams-package-sha256')).toBe(metaPkg.sha256);
    expect(Buffer.from(await zipRes.arrayBuffer()).equals(HUB_ZIP)).toBe(true);

    const calls = (state.fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls.map((c) => c[0])).toEqual([
      'http://control-api.test:8080/api/tenants/hub/teams/package?meta=1',
      'http://control-api.test:8080/api/tenants/hub/teams/package',
    ]);
    expect((calls[1][1]?.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Bearer ${HUMAN_TOKEN}`,
    );
  });

  it('serves a rostered spoke package via ?slug=<slug> as the signed-in hub admin', async () => {
    const metaRes = await GET(req('?slug=operations&meta=1'));
    expect(metaRes.status).toBe(200);
    const { package: metaPkg } = await metaRes.json();
    expect(metaPkg).toMatchObject({
      configured: true,
      version: '2.1.0',
      filename: 'operations-teams-2.1.0.zip',
      appName: 'Operations Bot',
    });
    expect(metaPkg.zipBase64).toBeUndefined();

    const zipRes = await GET(req('?slug=operations'));
    expect(zipRes.status).toBe(200);
    expect(zipRes.headers.get('content-type')).toBe('application/zip');
    expect(zipRes.headers.get('content-disposition')).toBe(
      `attachment; filename="${metaPkg.filename}"`,
    );
    expect(zipRes.headers.get('x-teams-package-version')).toBe(metaPkg.version);
    expect(zipRes.headers.get('x-teams-package-sha256')).toBe(metaPkg.sha256);
    expect(Buffer.from(await zipRes.arrayBuffer()).equals(OPS_ZIP)).toBe(true);

    const calls = (state.fetchFn as ReturnType<typeof vi.fn>).mock.calls;
    const downloadCall = calls.find(
      (c) => c[0] === 'http://control-api.test:8080/api/tenants/operations/teams/package',
    );
    expect(downloadCall).toBeDefined();
    expect((downloadCall?.[1]?.headers as Record<string, string> | undefined)?.authorization).toBe(
      `Bearer ${HUMAN_TOKEN}`,
    );
  });

  it('viewer gets metadata for hub and rostered spoke (via service token) but gets 403 on zip download', async () => {
    state.user = viewer;
    // Even if a viewer session carried a token, hub Pulse must use the service token for viewer reads.
    state.humanToken = 'eyJhbGciOiJSUzI1NiJ9.viewer-token.sig';

    const hubMeta = await GET(req('?meta=1'));
    expect(hubMeta.status).toBe(200);
    expect((await hubMeta.json()).package).toMatchObject({ configured: true, version: '1.2.0' });

    const spokeMeta = await GET(req('?slug=operations&meta=1'));
    expect(spokeMeta.status).toBe(200);
    expect((await spokeMeta.json()).package).toMatchObject({ configured: true, version: '2.1.0' });

    for (const [, init] of (state.fetchFn as ReturnType<typeof vi.fn>).mock.calls) {
      expect((init?.headers as Record<string, string> | undefined)?.authorization).toBe(
        `Bearer ${SERVICE_TOKEN}`,
      );
    }

    (state.fetchFn as ReturnType<typeof vi.fn>).mockClear();
    expect((await GET(req())).status).toBe(403);
    expect((await GET(req('?slug=operations'))).status).toBe(403);
    expect(state.fetchFn).not.toHaveBeenCalled();
  });

  it('returns 401 when an admin has no human access token on download', async () => {
    state.humanToken = null;
    const res = await GET(req('?slug=operations'));
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'sign_in' });
    expect(state.fetchFn).not.toHaveBeenCalled();
  });

  it('returns 404 for a slug not on the hub roster or decommissioned, without calling teams/package', async () => {
    for (const qs of [
      '?slug=not-in-roster&meta=1',
      '?slug=not-in-roster',
      '?slug=retired-spoke&meta=1',
      '?slug=retired-spoke',
    ]) {
      const res = await GET(req(qs));
      expect(res.status, qs).toBe(404);
    }
    const urls = (state.fetchFn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes('/teams/package'))).toBe(false);
  });

  it('returns 404 for invalid or path-traversal slugs before calling Control API', async () => {
    for (const bad of ['../hub', 'UPPER', 'a', 'bad slug', 'operations/extra', '%20']) {
      const res = await GET(req(`?slug=${bad}&meta=1`));
      expect(res.status, bad).toBe(404);
    }
    expect(state.fetchFn).not.toHaveBeenCalled();
  });

  it('fails closed when the hub roster cannot be read', async () => {
    state.fetchFn = vi.fn(async () => json(503, { error: 'roster unavailable' }));
    const res = await GET(req('?slug=operations&meta=1'));
    expect(res.status).toBe(503);
    const urls = (state.fetchFn as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(urls).toEqual(['http://control-api.test:8080/api/tenants']);
  });

  it('passes through not_configured for a spoke without teams-app.yaml', async () => {
    const metaRes = await GET(req('?slug=finance&meta=1'));
    expect(metaRes.status).toBe(200);
    expect(await metaRes.json()).toEqual({
      package: { configured: false, reason: 'no_fleet_file' },
    });

    const dlRes = await GET(req('?slug=finance'));
    expect(dlRes.status).toBe(404);
    expect(await dlRes.json()).toMatchObject({
      error: 'not_configured',
      reason: 'no_fleet_file',
    });
  });

  it('maps 409 version_bump_required with an actionable fleet path hint for both hub and spoke', async () => {
    state.fetchFn = vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/tenants') return json(200, ROSTER);
      if (u.pathname === '/api/tenants/hub/teams/package') {
        return json(409, {
          error: 'version_bump_required',
          version: '1.2.0',
          message:
            'The package for version 1.2.0 changed since it was first built. Raise version in hub/teams-app.yaml.',
        });
      }
      if (u.pathname === '/api/tenants/operations/teams/package') {
        return json(409, {
          error: 'version_bump_required',
          version: '2.1.0',
          message:
            'The package for version 2.1.0 changed since it was first built. Raise version in spokes/operations/teams-app.yaml.',
        });
      }
      return json(404, { error: 'unknown tenant' });
    });

    const hubRes = await GET(req('?meta=1'));
    expect(hubRes.status).toBe(409);
    const hubBody = await hubRes.json();
    expect(hubBody).toMatchObject({
      error: 'version_bump_required',
      version: '1.2.0',
      fleetPath: 'hub/teams-app.yaml',
    });
    expect(hubBody.message).toMatch(/raise the version in fleet/i);
    expect(hubBody.message).toContain('hub/teams-app.yaml');

    const spokeRes = await GET(req('?slug=operations'));
    expect(spokeRes.status).toBe(409);
    const spokeBody = await spokeRes.json();
    expect(spokeBody).toMatchObject({
      error: 'version_bump_required',
      version: '2.1.0',
      fleetPath: 'spokes/operations/teams-app.yaml',
    });
    expect(spokeBody.message).toMatch(/raise the version in fleet/i);
    expect(spokeBody.message).toContain('spokes/operations/teams-app.yaml');
  });

  it('maps 422 invalid_manifest, 503 hub_not_configured, and legacy 404 teams_not_configured', async () => {
    state.fetchFn = vi.fn(async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/tenants') return json(200, ROSTER);
      return json(422, {
        error: 'invalid_manifest',
        errors: ['version must be MAJOR.MINOR.PATCH'],
      });
    });
    const r422 = await GET(req('?slug=operations&meta=1'));
    expect(r422.status).toBe(422);
    expect(await r422.json()).toMatchObject({
      error: 'invalid_manifest',
      fleetPath: 'spokes/operations/teams-app.yaml',
      errors: ['version must be MAJOR.MINOR.PATCH'],
    });

    state.fetchFn = vi.fn(async () => json(503, { error: 'Teams package is not configured' }));
    const r503 = await GET(req('?meta=1'));
    expect(r503.status).toBe(503);
    expect(await r503.json()).toMatchObject({ error: 'hub_not_configured' });

    state.fetchFn = vi.fn(async () => json(404, { error: 'teams_not_configured' }));
    const rLegacy = await GET(req('?meta=1'));
    expect(rLegacy.status).toBe(200);
    expect(await rLegacy.json()).toEqual({ package: { configured: false, reason: null } });
  });

  it('refuses non-zip bytes and never leaks bearer tokens on errors', async () => {
    state.fetchFn = vi.fn(async () =>
      json(200, {
        ...pkgMeta('hub', '1.2.0', 'Hub Ops', SHA256_HUB),
        zipBase64: Buffer.from('not-a-zip').toString('base64'),
      }),
    );
    expect((await GET(req())).status).toBe(502);

    state.fetchFn = vi.fn(async () => json(403, { error: 'forbidden' }));
    const r403 = await GET(req());
    expect(r403.status).toBe(403);
    const text = await r403.text();
    expect(text).not.toContain(HUMAN_TOKEN);
    expect(text).not.toContain(SERVICE_TOKEN);
  });
});
