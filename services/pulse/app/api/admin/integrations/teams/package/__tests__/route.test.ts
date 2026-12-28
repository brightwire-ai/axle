import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- mocks ---
let sessionUser: { id: string; email?: string; roles: string[] } | null = null;
vi.mock('@/lib/auth', () => ({ auth: async () => (sessionUser ? { user: sessionUser } : null) }));

const { fetchMock, clientRef } = vi.hoisted(() => ({
  fetchMock: { fn: null as unknown as (url: string, init?: RequestInit) => Promise<Response> },
  clientRef: { token: 'axt_sample_token' },
}));
vi.mock('@/lib/control-api', async (orig) => {
  const actual = await (orig as () => Promise<typeof import('@/lib/control-api')>)();
  return {
    ...actual,
    controlApi: () =>
      new actual.ControlApiClient({
        baseUrl: 'http://control-api.test:8080',
        slug: 'sample',
        token: clientRef.token,
        fetchImpl: ((url: string, init?: RequestInit) =>
          fetchMock.fn(String(url), init)) as unknown as typeof fetch,
      }),
  };
});

import { GET } from '@/app/api/admin/integrations/teams/package/route';

const SHA = '0123456789abcdef0123456789abcdef01234567';
const SHA256 = 'a'.repeat(64);
let ZIP: Buffer;

function meta(extra: Record<string, unknown> = {}) {
  return {
    configured: true,
    version: '2.0.0',
    filename: 'sample-teams-2.0.0.zip',
    sourceSha: SHA,
    sha256: SHA256,
    size: 17169,
    appName: 'Sample Agent',
    appId: '11111111-2222-3333-4444-555555555555',
    ...extra,
  };
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const req = (qs = '') =>
  Object.assign(new Request(`http://t/api/admin/integrations/teams/package${qs}`), {
    nextUrl: new URL(`http://t/api/admin/integrations/teams/package${qs}`),
  }) as unknown as import('next/server').NextRequest;

const admin = { id: 'a1', email: 'boss@sample.test', roles: ['pulse-admin'] };
const viewer = { id: 'v1', email: 'viewer@sample.test', roles: ['pulse-viewer'] };

beforeEach(async () => {
  process.env.FEATURE_INTEGRATIONS = 'true';
  clientRef.token = 'axt_sample_token';
  sessionUser = admin;
  if (!ZIP) {
    const z = new JSZip();
    z.file('manifest.json', JSON.stringify({ version: '2.0.0' }));
    z.file('color.png', 'c');
    z.file('outline.png', 'o');
    ZIP = await z.generateAsync({ type: 'nodebuffer' });
  }
  fetchMock.fn = vi.fn(async (url: string) =>
    url.endsWith('meta=1')
      ? json(200, meta())
      : json(200, { ...meta(), zipBase64: ZIP.toString('base64') }),
  );
});

describe('GET /api/admin/integrations/teams/package', () => {
  it('404 when the integrations flag is off, before auth or any upstream call', async () => {
    process.env.FEATURE_INTEGRATIONS = 'false';
    sessionUser = null;
    expect((await GET(req('?meta=1'))).status).toBe(404);
    expect((await GET(req())).status).toBe(404);
    delete process.env.FEATURE_INTEGRATIONS;
    expect((await GET(req('?meta=1'))).status).toBe(404);
    expect(fetchMock.fn).not.toHaveBeenCalled();
  });

  it('401 without a session', async () => {
    sessionUser = null;
    expect((await GET(req('?meta=1'))).status).toBe(401);
    expect((await GET(req())).status).toBe(401);
  });

  it('meta: a viewer can read the status', async () => {
    sessionUser = viewer;
    const res = await GET(req('?meta=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.package).toMatchObject({
      configured: true,
      version: '2.0.0',
      sourceSha: SHA,
      appName: 'Sample Agent',
    });
    expect(body.package.zipBase64).toBeUndefined();
    const [url, init] = (fetchMock.fn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://control-api.test:8080/api/tenants/sample/teams/package?meta=1');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer axt_sample_token');
  });

  it('meta: passes through not configured with its reason', async () => {
    fetchMock.fn = vi.fn(async () => json(200, { configured: false, reason: 'no_app_id' }));
    const body = await (await GET(req('?meta=1'))).json();
    expect(body.package).toEqual({ configured: false, reason: 'no_app_id' });
  });

  it('meta: a user with no Pulse role is refused', async () => {
    sessionUser = { id: 'x', email: 'x@sample.test', roles: [] };
    expect((await GET(req('?meta=1'))).status).toBe(403);
  });

  it('download: a viewer is refused and the Control API is not called', async () => {
    sessionUser = viewer;
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(fetchMock.fn).not.toHaveBeenCalled();
  });

  it('download: an admin gets the zip bytes with attachment headers and the on-behalf-of email', async () => {
    const res = await GET(req());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="sample-teams-2.0.0.zip"',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    const bytes = Buffer.from(await res.arrayBuffer());
    expect(bytes.equals(ZIP)).toBe(true);
    const z = await JSZip.loadAsync(bytes);
    expect(Object.keys(z.files).sort()).toEqual(['color.png', 'manifest.json', 'outline.png']);
    const [url, init] = (fetchMock.fn as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://control-api.test:8080/api/tenants/sample/teams/package');
    expect((init.headers as Record<string, string>)['x-axle-on-behalf-of']).toBe(
      'boss@sample.test',
    );
  });

  it('download: an unsafe filename from upstream is replaced', async () => {
    fetchMock.fn = vi.fn(async () =>
      json(200, {
        ...meta({ filename: 'x".zip\r\nSet-Cookie: a=b' }),
        zipBase64: ZIP.toString('base64'),
      }),
    );
    const res = await GET(req());
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="teams-app-2.0.0.zip"',
    );
  });

  it('download: not configured is a 404 with the reason', async () => {
    fetchMock.fn = vi.fn(async () => json(200, { configured: false, reason: 'teams_disabled' }));
    const res = await GET(req());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: 'not_configured', reason: 'teams_disabled' });
  });

  it('download: bytes that are not a zip are refused', async () => {
    fetchMock.fn = vi.fn(async () =>
      json(200, { ...meta(), zipBase64: Buffer.from('hello').toString('base64') }),
    );
    expect((await GET(req())).status).toBe(502);
  });

  it('maps 409 version_bump_required', async () => {
    fetchMock.fn = vi.fn(async () =>
      json(409, { error: 'version_bump_required', current: '2.0.0' }),
    );
    const res = await GET(req());
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBe('version_bump_required');
    expect(body.message).toMatch(/version number did not/);
  });

  it('maps 422 invalid_manifest with the errors', async () => {
    fetchMock.fn = vi.fn(async () =>
      json(422, {
        error: 'invalid_manifest',
        errors: ['/name/short must be <= 30 chars', { path: '/id' }],
      }),
    );
    const res = await GET(req('?meta=1'));
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error).toBe('invalid_manifest');
    expect(body.errors).toEqual(['/name/short must be <= 30 chars', '{"path":"/id"}']);
  });

  it('maps 503 from the hub', async () => {
    fetchMock.fn = vi.fn(async () => json(503, { error: 'teams_package_unavailable' }));
    const res = await GET(req());
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('hub_not_configured');
  });

  it('treats a legacy 404 teams_not_configured as not configured', async () => {
    fetchMock.fn = vi.fn(async () => json(404, { error: 'teams_not_configured' }));
    const body = await (await GET(req('?meta=1'))).json();
    expect(body.package).toEqual({ configured: false, reason: null });
  });

  it('503 when this Pulse has no Control API token', async () => {
    clientRef.token = '';
    const res = await GET(req('?meta=1'));
    expect(res.status).toBe(503);
    expect(fetchMock.fn).not.toHaveBeenCalled();
  });

  it('upstream auth failures become 502 without leaking the token', async () => {
    fetchMock.fn = vi.fn(async () => json(403, { error: 'forbidden' }));
    const res = await GET(req());
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain('axt_sample_token');
  });
});
