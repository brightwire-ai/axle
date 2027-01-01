import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kioskMock = vi.hoisted(() => ({ readKioskFile: vi.fn() }));
vi.mock('@/lib/kiosk', async (orig) => {
  const actual = await orig<typeof import('@/lib/kiosk')>();
  return { ...actual, readKioskFile: kioskMock.readKioskFile };
});

const flag = vi.hoisted(() => ({ dashboards: { current: true } }));
vi.mock('@/lib/modules', async (orig) => {
  const actual = await orig<typeof import('@/lib/modules')>();
  return { ...actual, isDashboardsEnabled: () => flag.dashboards.current };
});

import { GET } from '../route';

const BUNDLE_CSP = "sandbox allow-scripts; connect-src 'self'";

function req() {
  return new NextRequest('http://pulse.test/kiosk/demo/index.html');
}

function ctx(path: string[]) {
  return { params: Promise.resolve({ path }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  flag.dashboards.current = true;
});

describe('GET /kiosk/[...path]', () => {
  it('serves index.html with a sandbox CSP and keeps the existing headers', async () => {
    kioskMock.readKioskFile.mockResolvedValue({
      body: Buffer.from('<html></html>'),
      contentType: 'text/html; charset=utf-8',
      sha: 'abc1234',
    });
    const res = await GET(req(), ctx(['demo', 'index.html']));
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy');
    expect(csp).toBe(BUNDLE_CSP);
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain('allow-same-origin');
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  });

  it('serves logo.svg with the same sandbox CSP', async () => {
    kioskMock.readKioskFile.mockResolvedValue({
      body: Buffer.from('<svg></svg>'),
      contentType: 'image/svg+xml',
      sha: 'abc1234',
    });
    const res = await GET(req(), ctx(['demo', 'logo.svg']));
    expect(res.status).toBe(200);
    const csp = res.headers.get('content-security-policy');
    expect(csp).toBe(BUNDLE_CSP);
    expect(csp).toContain('sandbox allow-scripts');
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain('allow-same-origin');
    expect(res.headers.get('content-type')).toBe('image/svg+xml');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('cross-origin-resource-policy')).toBe('cross-origin');
  });

  it('404s when the file is missing', async () => {
    kioskMock.readKioskFile.mockResolvedValue(null);
    const res = await GET(req(), ctx(['demo', 'index.html']));
    expect(res.status).toBe(404);
  });

  it('returns a fixed 502 message and logs the read failure', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    kioskMock.readKioskFile.mockRejectedValue(
      new Error('bucket gs://internal-bucket/kiosk/demo failed'),
    );
    const res = await GET(req(), ctx(['demo', 'index.html']));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: 'kiosk read failed' });
    const logged = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(logged).toContain('kiosk read failed');
    expect(logged).toContain('internal-bucket');
    spy.mockRestore();
  });
});
