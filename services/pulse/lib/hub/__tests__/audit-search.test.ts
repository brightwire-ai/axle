/**
 * HP18 audit search on Admin: validated GET params, all sent to the Control API as query params (server-side
 * filters), and the same filters applied again by Pulse as the fallback for an older Control API that ignores them.
 */
import { describe, expect, it } from 'vitest';
import {
  AUDIT_FILTER_READ_LIMIT,
  type AuditEvent,
  type AuditFilters,
  auditHref,
  auditPath,
  EMPTY_AUDIT_FILTERS,
  filterAudit,
  loadHubAdmin,
  parseAuditFilters,
} from '../admin';
import { matchHubRoute } from '../control-api';
import { ADMIN_AUDIT, ADMIN_TENANTS, SECRET_MARKERS } from './admin-fixtures';
import { json } from './fixtures';

const HUMAN = 'eyJhbGciOiJSUzI1NiJ9.human-admin.sig';

function stub(routes: [string, () => Response][]) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const u = new URL(url);
    const path = u.pathname + u.search;
    calls.push(path);
    const hit = routes.find(([p]) => path === p || path.startsWith(p));
    return hit ? hit[1]() : json([], 200);
  }) as unknown as typeof fetch;
  return {
    calls,
    opts: { baseUrl: 'http://control-api:8080', token: 'axh_pulse', humanToken: HUMAN, fetchImpl },
  };
}

describe('parseAuditFilters', () => {
  it('accepts the documented params and the older ?event=', () => {
    expect(
      parseAuditFilters({
        prefix: 'Request',
        actor: ' casey ',
        q: 'req-1',
        from: '2026-10-01',
        to: '2026-10-06',
        tenant: 'Brightwire',
      }),
    ).toEqual({
      filters: {
        prefix: 'request.',
        actor: 'casey',
        q: 'req-1',
        from: '2026-10-01',
        to: '2026-10-06',
        tenant: 'brightwire',
      },
      errors: [],
    });
    expect(parseAuditFilters({ event: 'token.' }).filters.prefix).toBe('token.');
    expect(parseAuditFilters({ prefix: ['fleet.', 'token.'] }).filters.prefix).toBe('fleet.');
    expect(parseAuditFilters({})).toEqual({ filters: EMPTY_AUDIT_FILTERS, errors: [] });
  });

  it('drops and names every invalid value', () => {
    const { filters, errors } = parseAuditFilters({
      prefix: 'to_ken%',
      actor: 'a\u0000b',
      q: 'x'.repeat(121),
      from: '2026-02-30',
      to: 'tomorrow',
      tenant: '../hub',
    });
    expect(filters).toEqual(EMPTY_AUDIT_FILTERS);
    expect(errors).toHaveLength(6);
    expect(parseAuditFilters({ from: '2026-10-08', to: '2026-10-01' })).toMatchObject({
      filters: { from: '2026-10-08', to: '' },
      errors: [expect.stringMatching(/before/)],
    });
  });

  it("holds the Control API's rules so a filter never turns the read into a 400", () => {
    for (const actor of ['hub%', 'hub**', '*', '=', '=*', '=hub*', "o'brien", 'x'.repeat(121)]) {
      expect(parseAuditFilters({ actor })).toMatchObject({
        filters: { actor: '' },
        errors: [expect.stringMatching(/actor/)],
      });
    }
    for (const actor of [
      'casey',
      '=hub',
      'llm-proxy',
      'hub-agent:mateo-reliability',
      'human:casey@brightwire.ai via pulse',
      'human:casey@brightwire.ai*',
    ]) {
      expect(parseAuditFilters({ actor })).toEqual({
        filters: { ...EMPTY_AUDIT_FILTERS, actor },
        errors: [],
      });
    }
    expect(parseAuditFilters({ q: 'x'.repeat(80) }).errors).toEqual([]);
    expect(parseAuditFilters({ q: 'x'.repeat(81) })).toMatchObject({
      filters: { q: '' },
      errors: [expect.stringMatching(/80 characters/)],
    });
    expect(parseAuditFilters({ q: '100% a_b' }).filters.q).toBe('100% a_b');
    expect(parseAuditFilters({ from: '2025-10-08', to: '2026-10-08' })).toMatchObject({
      filters: { from: '2025-10-08', to: '2026-10-08' },
      errors: [],
    });
    expect(parseAuditFilters({ from: '2025-10-08', to: '2026-10-09' })).toMatchObject({
      filters: { to: '' },
      errors: [expect.stringMatching(/366 days/)],
    });
  });
});

describe('filterAudit', () => {
  const events = ADMIN_AUDIT as AuditEvent[];
  const ids = (f: Partial<typeof EMPTY_AUDIT_FILTERS>) =>
    filterAudit(events, { ...EMPTY_AUDIT_FILTERS, ...f })
      .map((e) => e.id)
      .sort();
  it('actor as the Control API: contains (case-insensitive), =exact, prefix* (case-sensitive)', () => {
    expect(ids({ actor: 'CASEY' })).toEqual(['a2', 'a3']);
    expect(ids({ actor: 'via pulse' })).toEqual(['a3']);
    expect(ids({ actor: 'hub' })).toEqual(['a1', 'a4']);
    expect(ids({ actor: '=human:casey@brightwire.ai' })).toEqual(['a2']);
    expect(ids({ actor: '=HUB' })).toEqual([]);
    expect(ids({ actor: 'human:casey@brightwire.ai*' })).toEqual(['a2', 'a3']);
    expect(ids({ actor: 'casey*' })).toEqual([]);
    expect(ids({ actor: 'Human:*' })).toEqual([]);
    expect(ids({ q: 'TOK' })).toEqual(['a4']);
    expect(ids({ actor: 'hub', q: 'bright' })).toEqual(['a1']);
  });
  it('is idempotent, so running it over an already filtered answer changes nothing', () => {
    const f: AuditFilters = {
      ...EMPTY_AUDIT_FILTERS,
      actor: 'human:*',
      q: '-1',
      from: '2026-10-06',
      to: '2026-10-06',
    };
    const once = filterAudit(events, f);
    expect(once.map((e) => e.id).sort()).toEqual(['a2', 'a3']);
    expect(filterAudit(once, f)).toEqual(once);
  });
  it('dates are inclusive whole UTC days; an event without a time never matches a date filter', () => {
    expect(ids({ from: '2026-10-06', to: '2026-10-06' })).toEqual(['a1', 'a2', 'a3', 'a4']);
    expect(ids({ to: '2026-10-05' })).toEqual([]);
    expect(ids({ from: '2026-10-07' })).toEqual([]);
    expect(
      filterAudit([{ id: 'x', event: 'a.b' }], { ...EMPTY_AUDIT_FILTERS, from: '2026-01-01' }),
    ).toEqual([]);
  });
});

describe('auditPath', () => {
  const f = (o: Partial<AuditFilters>): AuditFilters => ({ ...EMPTY_AUDIT_FILTERS, ...o });
  it('sends every set filter as a query param, dates as inclusive whole UTC days', () => {
    expect(auditPath('hub', EMPTY_AUDIT_FILTERS, 500)).toBe('/api/tenants/hub/audit?limit=500');
    expect(auditPath('hub', f({ prefix: 'token.' }), 200)).toBe(
      '/api/tenants/hub/audit?prefix=token.&limit=200',
    );
    expect(
      auditPath(
        'example',
        f({
          prefix: 'request.',
          actor: 'human:casey@brightwire.ai via pulse',
          q: '100% a_b&c',
          from: '2026-10-01',
          to: '2026-10-06',
          tenant: 'brightwire',
        }),
        500,
      ),
    ).toBe(
      '/api/tenants/example/audit?prefix=request.&actor=human%3Acasey%40brightwire.ai+via+pulse&q=100%25+a_b%26c&from=2026-10-01T00%3A00%3A00.000Z&to=2026-10-06T23%3A59%3A59.999Z&limit=500',
    );
    const back = new URL(
      `http://x${auditPath('hub', f({ actor: 'hub-agent:*', q: 'a+b', to: '2026-10-06' }), 10)}`,
    ).searchParams;
    expect(Object.fromEntries(back)).toEqual({
      actor: 'hub-agent:*',
      q: 'a+b',
      to: '2026-10-06T23:59:59.999Z',
      limit: '10',
    });
  });
});

describe('loadHubAdmin with filters', () => {
  it('prefix only: the Control API filters, no search note', async () => {
    const { calls, opts } = stub([
      ['/api/tenants/hub/audit', () => json(ADMIN_AUDIT)],
      ['/api/tenants', () => json(ADMIN_TENANTS)],
    ]);
    const m = await loadHubAdmin({ prefix: 'token.' }, opts);
    expect(calls).toContain('/api/tenants/hub/audit?prefix=token.&limit=200');
    expect(m.searchFiltered).toBe(false);
  });

  it('actor, subject or dates go to the Control API as query params', async () => {
    const { calls, opts } = stub([
      ['/api/tenants/hub/audit', () => json([ADMIN_AUDIT[0]])],
      ['/api/tenants', () => json(ADMIN_TENANTS)],
    ]);
    const m = await loadHubAdmin(
      {
        prefix: 'request.',
        actor: 'human:casey@brightwire.ai*',
        from: '2026-10-06',
        to: '2026-10-06',
      },
      opts,
    );
    expect(calls).toContain(
      `/api/tenants/hub/audit?prefix=request.&actor=human%3Acasey%40brightwire.ai*&from=2026-10-06T00%3A00%3A00.000Z&to=2026-10-06T23%3A59%3A59.999Z&limit=${AUDIT_FILTER_READ_LIMIT}`,
    );
    expect(m).toMatchObject({
      searchFiltered: true,
      readLimit: 500,
      scanned: 1,
      tenantStream: false,
      slug: 'hub',
    });
    expect(m.audit.ok && m.audit.data.map((r) => r.id)).toEqual(['a3']);
    for (const marker of SECRET_MARKERS) expect(JSON.stringify(m.audit)).not.toContain(marker);
  });

  it('an older Control API that ignores the params: Pulse still filters the answer, through the safe summary', async () => {
    const { calls, opts } = stub([
      ['/api/tenants/hub/audit', () => json(ADMIN_AUDIT)],
      ['/api/tenants', () => json(ADMIN_TENANTS)],
    ]);
    const m = await loadHubAdmin({ prefix: 'request.', actor: 'human:casey*' }, opts);
    expect(calls).toContain(
      `/api/tenants/hub/audit?prefix=request.&actor=human%3Acasey*&limit=${AUDIT_FILTER_READ_LIMIT}`,
    );
    expect(m).toMatchObject({ searchFiltered: true, scanned: 4 });
    expect(m.audit.ok && m.audit.data.map((r) => r.id)).toEqual(['a3']);
    for (const marker of SECRET_MARKERS) expect(JSON.stringify(m.audit)).not.toContain(marker);
    const m2 = await loadHubAdmin({ q: 'bg-' }, opts);
    expect(calls).toContain(`/api/tenants/hub/audit?q=bg-&limit=${AUDIT_FILTER_READ_LIMIT}`);
    expect(m2.audit.ok && m2.audit.data.map((r) => r.id)).toEqual(['a2']);
  });

  it("tenant: reads that tenant's stream (a routed, human-preferred read)", async () => {
    const { calls, opts } = stub([
      [
        '/api/tenants/example/audit',
        () =>
          json([
            {
              id: 't1',
              ts: '2026-10-06T10:00:00Z',
              event: 'spend.read',
              actor: 'hub',
              subject: 'x',
            },
            {
              id: 't2',
              ts: '2026-10-06T11:00:00Z',
              event: 'request.created',
              actor: 'tenant:brightwire',
              subject: 'r',
            },
          ]),
      ],
      ['/api/tenants', () => json(ADMIN_TENANTS)],
    ]);
    const m = await loadHubAdmin({ tenant: 'example' }, opts);
    expect(calls).toContain('/api/tenants/example/audit?limit=500');
    expect(matchHubRoute('GET', '/api/tenants/example/audit?limit=500')?.auth).toBe(
      'human-preferred',
    );
    expect(m).toMatchObject({
      slug: 'example',
      tenantStream: true,
      hubSlug: 'hub',
      hiddenNoise: 1,
    });
    expect(m.audit.ok && m.audit.data.map((r) => r.id)).toEqual(['t2']);
    const hub = await loadHubAdmin({ tenant: 'hub' }, opts);
    expect(hub.tenantStream).toBe(false);
  });

  it("tenant stream: the same server filters on that tenant's read; machine events still hidden", async () => {
    const rows = [
      {
        id: 't1',
        ts: '2026-10-06T10:00:00Z',
        event: 'spend.read',
        actor: 'tenant:brightwire',
        subject: 'x',
      },
      {
        id: 't2',
        ts: '2026-10-06T11:00:00Z',
        event: 'request.created',
        actor: 'tenant:brightwire',
        subject: 'r',
        data: { status: 'open', reason: 'PRIVATE REASON TEXT' },
      },
      {
        id: 't3',
        ts: '2026-10-06T12:00:00Z',
        event: 'request.created',
        actor: 'hub',
        subject: 'r',
      },
    ];
    const { calls, opts } = stub([
      ['/api/tenants/example/audit', () => json(rows)],
      ['/api/tenants', () => json(ADMIN_TENANTS)],
    ]);
    const m = await loadHubAdmin({ tenant: 'example', actor: 'tenant:*', q: 'R' }, opts);
    expect(calls).toContain('/api/tenants/example/audit?actor=tenant%3A*&q=R&limit=500');
    expect(
      matchHubRoute('GET', '/api/tenants/example/audit?actor=tenant%3A*&q=R&limit=500')?.auth,
    ).toBe('human-preferred');
    expect(m).toMatchObject({
      slug: 'example',
      tenantStream: true,
      searchFiltered: true,
      hiddenNoise: 1,
    });
    expect(m.audit.ok && m.audit.data).toEqual([
      {
        id: 't2',
        ts: '2026-10-06T11:00:00Z',
        event: 'request.created',
        actor: 'tenant:brightwire',
        subject: 'r',
        summary: 'status=open',
      },
    ]);
  });
});

describe('auditHref', () => {
  it('keeps the set filters in a stable order', () => {
    expect(auditHref(EMPTY_AUDIT_FILTERS)).toBe('/admin');
    expect(
      auditHref(
        { ...EMPTY_AUDIT_FILTERS, tenant: 'bw', prefix: 'token.', from: '2026-10-01' },
        { all: true },
      ),
    ).toBe('/admin?tenant=bw&prefix=token.&from=2026-10-01&all=1');
    expect(auditHref({ ...EMPTY_AUDIT_FILTERS, actor: 'a&b=c' })).toBe('/admin?actor=a%26b%3Dc');
  });
});
