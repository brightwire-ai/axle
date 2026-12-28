/**
 * Hub Admin read model (plan section 3 page 12, read-only first cut): which Control API routes it reads, as whom,
 * how each section degrades, and that audit `data` blobs never pass through.
 */
import { describe, expect, it } from 'vitest';
import { auditRows, auditSummary, loadHubAdmin, parseAuditPrefix } from '../admin';
import { matchHubRoute, principalFor } from '../control-api';
import {
  ADMIN_AUDIT,
  ADMIN_RELEASES,
  ADMIN_TENANTS,
  ARGO_APPS,
  BREAKGLASS_BW,
  HUB_PODS,
  PIN_REQUESTS,
  PLATFORM_PODS,
  SECRET_MARKERS,
} from './admin-fixtures';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';
const SERVICE = 'axh_pulse_service';

type Route = [string, () => Response];

function stub(routes: Route[]) {
  const calls: { path: string; bearer: string }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? '';
    calls.push({ path, bearer: auth.replace(/^Bearer /, '') });
    const hit = routes.find(([p]) => path === p || path.startsWith(p));
    return hit ? hit[1]() : json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const HAPPY: Route[] = [
  ['/api/tenants/hub/audit', () => json(ADMIN_AUDIT)],
  ['/api/tenants/example/breakglass', () => json(BREAKGLASS_BW)],
  ['/api/tenants/hub/breakglass', () => json([])],
  ['/api/tenants', () => json(ADMIN_TENANTS)],
  ['/api/releases', () => json(ADMIN_RELEASES)],
  ['/api/requests?kind=pack-pin', () => json(PIN_REQUESTS.filter((r) => r.kind === 'pack-pin'))],
  ['/api/requests?kind=image-pin', () => json(PIN_REQUESTS.filter((r) => r.kind === 'image-pin'))],
  ['/api/diagnostics/namespaces/hub/pods', () => json(HUB_PODS)],
  ['/api/diagnostics/namespaces/platform/pods', () => json(PLATFORM_PODS)],
  ['/api/diagnostics/argocd/applications', () => json(ARGO_APPS)],
];

const opts = (fetchImpl: typeof fetch, humanToken: string | null = HUMAN) => ({
  baseUrl: 'http://control-api:8080',
  token: SERVICE,
  humanToken,
  fetchImpl,
});

describe('hub Admin routes', () => {
  it('every read is a human-preferred HUB_ROUTES entry, read as the signed-in admin', async () => {
    const { calls, fetchImpl } = stub(HAPPY);
    await loadHubAdmin('', opts(fetchImpl));
    const paths = calls.map((c) => c.path.split('?')[0]);
    expect(new Set(paths)).toEqual(
      new Set([
        '/api/tenants/hub/audit',
        '/api/tenants',
        '/api/releases',
        '/api/requests',
        '/api/diagnostics/argocd/applications',
        '/api/diagnostics/namespaces/hub/pods',
        '/api/diagnostics/namespaces/platform/pods',
        '/api/tenants/example/breakglass',
        '/api/tenants/hub/breakglass',
      ]),
    );
    for (const c of calls) {
      const route = matchHubRoute('GET', c.path);
      expect(route?.auth, c.path).toBe('human-preferred');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      expect(principalFor(route!, true)).toBe('human');
      expect(c.bearer, c.path).toBe(HUMAN);
    }
    // Default view: a larger read, machine events hidden client-side (review defect 5).
    expect(calls.find((c) => c.path.startsWith('/api/tenants/hub/audit'))?.path).toBe(
      '/api/tenants/hub/audit?limit=500',
    );
  });

  it('routes the new admin reads as human-preferred with the hub-admin scopes', () => {
    expect(matchHubRoute('GET', '/api/releases?limit=50')).toMatchObject({
      auth: 'human-preferred',
      scope: 'releases:read',
    });
    expect(matchHubRoute('GET', '/api/diagnostics/namespaces/hub/pods')).toMatchObject({
      auth: 'human-preferred',
      scope: 'diagnostics:read',
    });
    expect(matchHubRoute('GET', '/api/diagnostics/argocd/applications')).toMatchObject({
      auth: 'human-preferred',
      scope: 'diagnostics:read',
    });
    // Logs, events and Argo refresh stay out of Pulse.
    expect(matchHubRoute('GET', '/api/diagnostics/namespaces/hub/pods/x/logs')).toBeNull();
    expect(matchHubRoute('GET', '/api/diagnostics/namespaces/hub/events')).toBeNull();
    expect(matchHubRoute('POST', '/api/diagnostics/argocd/applications/x/refresh')).toBeNull();
    expect(matchHubRoute('POST', '/api/tenants/hub/breakglass/abc/revoke')).toBeNull();
    expect(matchHubRoute('GET', '/api/tokens')).toBeNull();
  });
});

describe('loadHubAdmin', () => {
  it('builds every section from the Control API answers', async () => {
    const { fetchImpl } = stub(HAPPY);
    const m = await loadHubAdmin('', opts(fetchImpl));
    expect(m.audit.ok && m.audit.data.map((e) => e.event)).toEqual([
      'token.minted',
      'request.approved',
      'breakglass.granted',
      'fleet.directive',
    ]);
    expect(m.tenants.ok && m.tenants.data.map((t) => t.slug)).toEqual(['example', 'hub']);
    expect(m.breakglass.ok && m.breakglass.data.map((g) => g.id)).toEqual(['bg-1']);
    expect(m.releases.ok && m.releases.data.map((r) => r.name)).toEqual(['spoke', 'pulse-spoke']);
    expect(
      m.adopts.ok && m.adopts.data.map((a) => [a.kind, a.release, a.target, a.status]),
    ).toEqual([
      ['image-pin', 'pulse-spoke', 'hub', 'applied'],
      ['pack-pin', 'spoke 0.3.2', 'canary', 'approved'],
    ]);
    expect(m.pods.map((p) => [p.namespace, p.result.ok && p.result.data.length])).toEqual([
      ['hub', 2],
      ['platform', 1],
    ]);
    expect(m.argo.ok && m.argo.data.map((a) => a.name)).toEqual(['axle-hub', 'hub-agents']);
  });

  it('filters the audit stream by event prefix on the newest events', async () => {
    const { fetchImpl } = stub(HAPPY);
    const m = await loadHubAdmin('request.', opts(fetchImpl));
    expect(m.audit.ok && m.audit.data.map((e) => e.event)).toEqual(['request.approved']);
  });

  it('degrades each section on its own: 401, 403, 503, malformed', async () => {
    const { fetchImpl } = stub([
      [
        '/api/tenants/hub/audit',
        () => json({ error: 'human principal is in no hub-admin group' }, 403),
      ],
      ['/api/tenants', () => json({ error: 'audience not accepted' }, 401)],
      ['/api/releases', () => json({ error: 'release catalog is not configured' }, 503)],
      ['/api/requests', () => json({ error: 'scope requests:read required' }, 403)],
      [
        '/api/diagnostics/namespaces/hub/pods',
        () => json({ error: 'diagnostics are not configured' }, 503),
      ],
      ['/api/diagnostics/namespaces/platform/pods', () => json({ nope: true })],
      ['/api/diagnostics/argocd/applications', () => json({ error: 'argo unreadable' }, 503)],
    ]);
    const m = await loadHubAdmin('', opts(fetchImpl));
    expect(m.audit).toMatchObject({ ok: false, status: 403 });
    expect(!m.audit.ok && m.audit.notice).toMatch(/hub-admins/);
    expect(m.tenants).toMatchObject({ ok: false, status: 401 });
    expect(!m.tenants.ok && m.tenants.notice).toMatch(/sign-in was not accepted/);
    expect(m.breakglass).toMatchObject({ ok: false, status: 401 });
    expect(!m.breakglass.ok && m.breakglass.notice).toMatch(/without the tenant list/);
    expect(m.releases).toMatchObject({ ok: false, status: 503 });
    expect(!m.releases.ok && m.releases.notice).toMatch(/release catalog is not configured/);
    expect(m.adopts).toMatchObject({ ok: false, status: 403 });
    expect(m.pods[0].result).toMatchObject({ ok: false, status: 503 });
    expect(m.pods[1].result).toMatchObject({ ok: false, status: 502 });
    expect(m.argo).toMatchObject({ ok: false, status: 503 });
  });

  it('names the scope when the service token (no human sign-in) is refused', async () => {
    const { calls, fetchImpl } = stub([
      ['/api/releases', () => json({ error: 'scope releases:read required' }, 403)],
    ]);
    const m = await loadHubAdmin('', opts(fetchImpl, null));
    expect(!m.releases.ok && m.releases.notice).toBe(
      'Not available: the Pulse token lacks `releases:read`.',
    );
    expect(new Set(calls.map((c) => c.bearer))).toEqual(new Set([SERVICE]));
  });
});

describe('audit summary (no data blob leakage)', () => {
  it('keeps only allowlisted scalar keys, truncated, secret-shaped values redacted', () => {
    expect(
      auditSummary({
        ticket: 'T-1',
        reason: 'free text',
        note: 'x',
        token: 'axh_secret',
        status: 'approved',
        payload: { a: 1 },
      }),
    ).toBe('ticket=T-1, status=approved');
    expect(auditSummary({ ticket: 'axh_abcdef0123' })).toBe('ticket=[redacted]');
    expect(auditSummary({ name: 'eyJhbGciOi.payload.sig' })).toBe('name=[redacted]');
    expect(auditSummary({ target: 'x'.repeat(100) })).toMatch(/^target=x{59}…$/);
    expect(auditSummary({ kind: { nested: 'no' }, version: ['0.1'] })).toBe('');
    expect(auditSummary(null)).toBe('');
    expect(auditSummary('a string blob')).toBe('');
  });

  it('rows never carry the data object', () => {
    const rows = auditRows(ADMIN_AUDIT, '');
    const text = JSON.stringify(rows);
    for (const marker of SECRET_MARKERS) expect(text).not.toContain(marker);
    for (const r of rows)
      expect(Object.keys(r).sort()).toEqual(['actor', 'event', 'id', 'subject', 'summary', 'ts']);
  });

  it('parses the prefix filter strictly', () => {
    expect(parseAuditPrefix('token.')).toBe('token.');
    expect(parseAuditPrefix(['Request.', 'x'])).toBe('request.');
    // The Control API rule: lower-case dotted, ending in a dot; no `_` (LIKE wildcard). A bare word gets its dot.
    expect(parseAuditPrefix('diagnostics.argocd')).toBe('diagnostics.argocd.');
    for (const bad of [
      '',
      '%',
      'token.%',
      '../x',
      '<script>',
      'a b',
      'diagnostics.argocd_refresh',
      undefined,
      null,
    ])
      expect(parseAuditPrefix(bad)).toBe('');
  });
});
