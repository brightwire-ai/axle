import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const kioskMock = vi.hoisted(() => ({ readKioskFile: vi.fn() }));
vi.mock('@/lib/kiosk', async (orig) => {
  const actual = await orig<typeof import('@/lib/kiosk')>();
  return { ...actual, readKioskFile: kioskMock.readKioskFile };
});

const resolveMock = vi.hoisted(() => ({
  getDatasetManifest: vi.fn(),
  getDatasetSource: vi.fn(),
}));
vi.mock('@/lib/datasets/resolve', () => resolveMock);

const duckMock = vi.hoisted(() => ({ runStructuredQuery: vi.fn() }));
vi.mock('@/lib/datasets/duck', async (orig) => {
  const actual = await orig<typeof import('@/lib/datasets/duck')>();
  return { ...actual, runStructuredQuery: duckMock.runStructuredQuery };
});

const flag = vi.hoisted(() => ({ dashboards: { current: true } }));
vi.mock('@/lib/modules', async (orig) => {
  const actual = await orig<typeof import('@/lib/modules')>();
  return { ...actual, isDashboardsEnabled: () => flag.dashboards.current };
});

import { handleKioskBridgePost, serveKioskHostPage } from '../kiosk-standalone';
import { resetRateLimitForTests } from '../public-rate-limit';

const QUERY = { select: [{ col: 'as_of' }], limit: 1 };

function post(body: unknown) {
  return new NextRequest('http://pulse.test/kiosk-api/exhibit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const PUBLIC_MANIFEST = {
  schema: 'pulse.dataset.v1',
  name: 'energy-snapshot',
  title: 'Energy snapshot',
  format: 'json',
  latestVersion: 'v1',
  columns: [{ name: 'as_of', type: 'timestamp' }],
  publicSafe: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitForTests();
  flag.dashboards.current = true;
});

describe('serveKioskHostPage', () => {
  it('serves the host page for an existing bundle', async () => {
    kioskMock.readKioskFile.mockResolvedValue({
      body: Buffer.from('<html></html>'),
      contentType: 'text/html; charset=utf-8',
      sha: 'abc1234',
    });
    const res = await serveKioskHostPage('exhibit');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).not.toContain('sandbox');
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-src 'self'");
    const html = await res.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).toContain('src="index.html"');
    expect(html).toContain('pulse-kiosk-init');
    expect(html).toContain('pulse-kiosk-batch-request');
    expect(html).toContain('api/batch');
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    const scriptBody = scriptMatch?.[1] ?? '';
    const expectedSha = createHash('sha256').update(scriptBody).digest('base64');
    expect(csp).toContain(`'sha256-${expectedSha}'`);
  });

  it('404s when the bundle does not exist', async () => {
    kioskMock.readKioskFile.mockResolvedValue(null);
    const res = await serveKioskHostPage('exhibit');
    expect(res.status).toBe(404);
  });

  it('404s on an invalid bundle id', async () => {
    const res = await serveKioskHostPage('Bad_Id');
    expect(res.status).toBe(404);
    expect(kioskMock.readKioskFile).not.toHaveBeenCalled();
  });

  it('404s when dashboards are off', async () => {
    flag.dashboards.current = false;
    const res = await serveKioskHostPage('exhibit');
    expect(res.status).toBe(404);
    expect(kioskMock.readKioskFile).not.toHaveBeenCalled();
  });
});

describe('handleKioskBridgePost', () => {
  it('answers a batch against a publicSafe dataset', async () => {
    resolveMock.getDatasetManifest.mockResolvedValue(PUBLIC_MANIFEST);
    resolveMock.getDatasetSource.mockResolvedValue({
      sourceUrl: 'gs://datasets-bucket/datasets/energy-snapshot/v1.json',
      accessToken: 'token',
    });
    duckMock.runStructuredQuery.mockResolvedValue([{ as_of: '2026-01-01T00:00:00Z' }]);
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results['energy-snapshot'].rows).toHaveLength(1);
    expect(duckMock.runStructuredQuery).toHaveBeenCalledOnce();
  });

  it('403s on a dataset whose manifest is not publicSafe', async () => {
    resolveMock.getDatasetManifest.mockResolvedValue({
      ...PUBLIC_MANIFEST,
      publicSafe: false,
    });
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(403);
    expect(duckMock.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('403s on a restricted-audience dataset even if publicSafe is true (defense in depth)', async () => {
    resolveMock.getDatasetManifest.mockResolvedValue({
      ...PUBLIC_MANIFEST,
      publicSafe: true,
      audience: { scope: 'groups', groups: ['managers'] },
    });
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(403);
    expect(duckMock.runStructuredQuery).not.toHaveBeenCalled();
  });

  it('404s on an unknown dataset', async () => {
    resolveMock.getDatasetManifest.mockResolvedValue(null);
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(404);
  });

  it('400s on a malformed query', async () => {
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: {} }] }),
      'exhibit',
    );
    expect(res.status).toBe(400);
  });

  it('400s over the batch cap', async () => {
    const queries = Array.from({ length: 9 }, () => ({
      dataset: 'energy-snapshot',
      query: QUERY,
    }));
    const res = await handleKioskBridgePost(post({ queries }), 'exhibit');
    expect(res.status).toBe(400);
  });

  it('404s when dashboards are off', async () => {
    flag.dashboards.current = false;
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(404);
    expect(resolveMock.getDatasetManifest).not.toHaveBeenCalled();
  });

  it('logs a failing batch safely: tag + names + error class, never the message', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    resolveMock.getDatasetManifest.mockResolvedValue(PUBLIC_MANIFEST);
    resolveMock.getDatasetSource.mockResolvedValue({
      sourceUrl: 'gs://datasets-bucket/datasets/energy-snapshot/v1.json',
      accessToken: 'token',
    });
    duckMock.runStructuredQuery.mockRejectedValue(
      new Error('secret gs://internal-bucket/private-object.parquet token=abc123'),
    );
    const res = await handleKioskBridgePost(
      post({ queries: [{ dataset: 'energy-snapshot', query: QUERY }] }),
      'exhibit',
    );
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: 'Query failed' });
    const line = spy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(line).toContain('kiosk-bridge batch failed');
    expect(line).toContain('bundle=exhibit');
    expect(line).toContain('datasets=energy-snapshot');
    expect(line).toContain('errorName=Error');
    expect(line).not.toContain('internal-bucket');
    expect(line).not.toContain('token=abc123');
    spy.mockRestore();
  });

  it('413s when the bridge body exceeds the cap', async () => {
    const req = new NextRequest('http://pulse.test/kiosk-api/exhibit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"queries":[{"dataset":"energy-snapshot","query":{"select":[{"col":"as_of"}]}}],"pad":"${'x'.repeat(140_000)}"}`,
    });
    const res = await handleKioskBridgePost(req, 'exhibit');
    expect(res.status).toBe(413);
    expect(duckMock.runStructuredQuery).not.toHaveBeenCalled();
  });
});
