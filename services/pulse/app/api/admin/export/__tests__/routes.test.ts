/**
 * Issue #2299 Phase 1 repro tests: spoke Admin CSV export routes (/api/admin/export/audit and /api/admin/export/requests).
 */

import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  user: null as null | { id: string; roles: string[]; operator?: boolean },
  audit: [] as unknown,
  requests: [] as unknown,
  failStatus: null as number | null,
}));

vi.mock('@/lib/auth', () => ({ auth: async () => (state.user ? { user: state.user } : null) }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    mode: 'spoke',
    tenant: { slug: 'acme', displayName: 'Acme Corp', profile: 'standard' },
    controlApi: { url: 'http://control-api:8080', tokenPresent: true },
  }),
}));

import { GET as exportAudit } from '../audit/route';
import { GET as exportRequests } from '../requests/route';

const reads: string[] = [];

beforeEach(() => {
  process.env.PULSE_MODE = 'spoke';
  process.env.PULSE_TENANT_SLUG = 'acme';
  process.env.CONTROL_API_URL = 'http://control-api:8080';
  process.env.CONTROL_API_TOKEN = 'a'.repeat(24);
  state.user = { id: 'admin-1', roles: ['pulse-admin'] };
  state.failStatus = null;
  state.audit = [
    {
      id: 'evt-1',
      at: '2026-10-08T12:00:00Z',
      event: 'request.created',
      actor: '=malicious@example.test',
      subject: 'req-1, "quoted"',
      data: { hidden: 'SECRET_AUDIT_DATA' },
    },
  ];
  state.requests = [
    {
      id: 'req-1',
      slug: 'acme',
      kind: 'support',
      summary: '+SUM(A1:A2), need help',
      status: 'open',
      createdAt: '2026-10-08T11:30:00Z',
      payload: { hidden: 'SECRET_REQUEST_PAYLOAD' },
    },
  ];
  reads.length = 0;

  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const u = new URL(url);
      reads.push(u.pathname + u.search);
      const j = (b: unknown, status = 200) =>
        new Response(JSON.stringify(b), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (state.failStatus) return j({ error: 'upstream error' }, state.failStatus);
      if (u.pathname === '/api/tenants/acme/audit') return j(state.audit);
      if (u.pathname === '/api/tenants/acme/requests') return j(state.requests);
      return j({ error: 'not found' }, 404);
    }),
  );
});

afterEach(() => {
  delete process.env.PULSE_MODE;
  delete process.env.PULSE_TENANT_SLUG;
  delete process.env.CONTROL_API_URL;
  delete process.env.CONTROL_API_TOKEN;
  vi.unstubAllGlobals();
});

describe('spoke Admin CSV export routes (#2299)', () => {
  it('returns 404 on hub mode for both audit and requests export', async () => {
    process.env.PULSE_MODE = 'hub';
    expect((await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'))).status).toBe(
      404,
    );
    expect((await exportRequests()).status).toBe(404);
    expect(reads).toEqual([]);
  });

  it('enforces auth: audit requires pulse-admin (refuses viewers & operators); requests allows viewer', async () => {
    state.user = null;
    expect((await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'))).status).toBe(
      401,
    );
    expect((await exportRequests()).status).toBe(401);

    state.user = { id: 'viewer-1', roles: ['pulse-viewer'] };
    expect((await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'))).status).toBe(
      403,
    );
    expect((await exportRequests()).status).toBe(200);

    state.user = { id: 'op-1', roles: ['pulse-admin'], operator: true };
    expect((await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'))).status).toBe(
      403,
    );

    state.user = { id: 'none', roles: [] };
    expect((await exportRequests()).status).toBe(403);
  });

  it('downloads Audit as RFC 4180 CSV with formula-injection neutralization and no raw data', async () => {
    const res = await exportAudit(new NextRequest('http://pulse/api/admin/export/audit?limit=100'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="audit-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const text = await res.text();
    expect(text).not.toContain('SECRET_AUDIT_DATA');
    expect(text).toBe(
      `time,event,actor,subject\r\n2026-10-08T12:00:00Z,request.created,'=malicious@example.test,"req-1, ""quoted"""\r\n`,
    );
    expect(reads).toEqual(['/api/tenants/acme/audit?limit=100']);
  });

  it('downloads Requests as RFC 4180 CSV with formula-injection neutralization and no payload', async () => {
    const res = await exportRequests();
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(
      /^attachment; filename="requests-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');

    const text = await res.text();
    expect(text).not.toContain('SECRET_REQUEST_PAYLOAD');
    expect(text).toBe(
      `id,kind,summary,status,created_at\r\nreq-1,support,"'+SUM(A1:A2), need help",open,2026-10-08T11:30:00Z\r\n`,
    );
    expect(reads).toEqual(['/api/tenants/acme/requests']);
  });

  it('returns JSON error with no-store instead of CSV when Control API fails', async () => {
    state.failStatus = 502;
    const auditRes = await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'));
    expect(auditRes.status).toBe(502);
    expect(auditRes.headers.get('content-type')).toContain('application/json');
    expect(auditRes.headers.get('cache-control')).toBe('no-store');

    const reqRes = await exportRequests();
    expect(reqRes.status).toBe(502);
    expect(reqRes.headers.get('content-type')).toContain('application/json');
    expect(reqRes.headers.get('cache-control')).toBe('no-store');
  });

  it('fails closed with 502 JSON and no-store when Control API returns a 200 non-array payload', async () => {
    for (const badBody of [null, { unexpected: true }, 'not-an-array']) {
      state.audit = badBody;
      state.requests = badBody;

      const auditRes = await exportAudit(new NextRequest('http://pulse/api/admin/export/audit'));
      expect(auditRes.status).toBe(502);
      expect(auditRes.headers.get('content-type')).toContain('application/json');
      expect(auditRes.headers.get('cache-control')).toBe('no-store');

      const reqRes = await exportRequests();
      expect(reqRes.status).toBe(502);
      expect(reqRes.headers.get('content-type')).toContain('application/json');
      expect(reqRes.headers.get('cache-control')).toBe('no-store');
    }
  });
});
