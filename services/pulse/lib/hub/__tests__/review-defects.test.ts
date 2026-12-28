/**
 * Hub Pulse code review defects (2026-10-07): honest budget state, Fleet fallback on timeouts, Queue truncation,
 * bounded break-glass fan-out, server-side audit prefix with machine noise hidden by default, the hub gate on the
 * spoke /api/admin/* routes, and the decision audit-id match on the actor.
 */
import { describe, expect, it } from 'vitest';
import { isGatedPath } from '@/lib/modules';
import {
  AUDIT_NOISE_READ_LIMIT,
  AUDIT_READ_LIMIT,
  auditRows,
  hubSlug,
  isAuditNoise,
  loadHubAdmin,
  parseAuditPrefix,
} from '../admin';
import { mapLimit } from '../concurrency';
import { confirmDecision } from '../decision';
import { loadFleet } from '../fleet';
import { loadQueue, NEEDS_HUMAN_LIMIT, RUNNER_LIMIT } from '../queue';
import { type FleetSpend, spendState, unavailableText } from '../spend';
import { json, stubFetch } from './fixtures';

type Budget = FleetSpend['tenants'][number]['budget'];

describe('spend state (defect 1, L2)', () => {
  const base = { monthlyUsd: 100, alertPercent: 80, softAlertUsd: 80, keys: [] };
  it('is unknown, never within budget, when the budget read failed', () => {
    const b: Budget = {
      ...base,
      softAlert: null,
      hardStop: null,
      budgetUnknown: 'LiteLLM team axle-tenant-acme unreadable: llm-proxy unavailable',
      team: null,
    };
    expect(spendState(b)).toBe('unknown');
  });
  it('separates a capped key from a team hard stop', () => {
    expect(
      spendState({
        ...base,
        softAlert: false,
        hardStop: false,
        keyCapped: ['tenant-acme-chat'],
        budgetUnknown: null,
        team: { maxBudget: 100, spend: 10 },
      }),
    ).toBe('key-capped');
    expect(
      spendState({
        ...base,
        softAlert: true,
        hardStop: true,
        keyCapped: ['tenant-acme-chat'],
        budgetUnknown: null,
        team: { maxBudget: 100, spend: 120 },
      }),
    ).toBe('hard-stop');
    expect(
      spendState({
        ...base,
        softAlert: false,
        hardStop: false,
        keyCapped: [],
        budgetUnknown: null,
        team: { maxBudget: 100, spend: 10 },
      }),
    ).toBe('within');
  });
  it('formats per-tenant unavailable reasons (unavailable.team is {slug: reason})', () => {
    expect(
      unavailableText({
        budgets: 'policy unreadable',
        team: { acme: 'socket hang up', beta: '502' },
      }),
    ).toBe('budgets: policy unreadable; team acme: socket hang up; team beta: 502');
  });
});

describe('fleet fallback (defect 2)', () => {
  it('falls back to the basic view when /api/fleet/status times out or fails at the network level', async () => {
    const tenants = () => json([{ slug: 'canary', displayName: 'Canary', profile: 'standard' }]);
    const telemetry = () =>
      json({ latest: { health: 'ok', drift: false, reportedAt: '2026-10-06T11:00:00Z' } });
    const base = stubFetch([]);
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/api/fleet/status')
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      if (path === '/api/tenants/canary/telemetry') return telemetry();
      if (path === '/api/tenants') return tenants();
      return base.fetchImpl(url, init);
    }) as unknown as typeof fetch;
    const model = await loadFleet({ ...base.opts, fetchImpl });
    expect(model).toMatchObject({
      source: 'basic',
      notice: expect.stringMatching(/did not answer/),
      rows: [{ slug: 'canary', health: 'ok' }],
    });
  });
});

describe('queue truncation (defect 3)', () => {
  const nh = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `req-${i}`,
      slug: 'acme',
      kind: 'pack-pin',
      status: 'needs-human',
      summary: '',
      createdAt: new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString(),
    }));
  it('asks for 500 needs-human requests and 500 runners, and flags a full page as truncated', async () => {
    expect(NEEDS_HUMAN_LIMIT).toBe(500);
    expect(RUNNER_LIMIT).toBe(500);
    const { opts, calls } = stubFetch([
      ['/api/requests?status=needs-human', () => json(nh(NEEDS_HUMAN_LIMIT))],
      ['/api/requests', () => json([])],
      ['/api/reviews', () => json([])],
      ['/api/runners', () => json([])],
      ['/api/tenants', () => json([])],
    ]);
    const q = await loadQueue(opts);
    expect(calls).toContain(`/api/requests?status=needs-human&limit=${NEEDS_HUMAN_LIMIT}`);
    expect(calls).toContain(`/api/runners?limit=${RUNNER_LIMIT}`);
    expect(q.needsHuman.ok && q.needsHuman.data).toHaveLength(NEEDS_HUMAN_LIMIT);
    expect(q.truncated).toEqual({ needsHuman: true, runners: false });
  });
  it('is not truncated below the limit', async () => {
    const { opts } = stubFetch([
      ['/api/requests?status=needs-human', () => json(nh(3))],
      ['/api/requests', () => json([])],
      ['/api/runners', () => json([])],
      ['/api/reviews', () => json([])],
      ['/api/tenants', () => json([])],
    ]);
    expect((await loadQueue(opts)).truncated).toEqual({ needsHuman: false, runners: false });
  });
  it('fans out break-glass reads at most 8 at a time (L4)', async () => {
    const slugs = Array.from({ length: 30 }, (_, i) => ({
      slug: `tenant-${String(i).padStart(2, '0')}`,
    }));
    let inFlight = 0;
    let peak = 0;
    const fetchImpl = (async (url: string) => {
      const path = new URL(url).pathname;
      if (path === '/api/tenants') return json(slugs);
      if (path.endsWith('/breakglass')) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 2));
        inFlight -= 1;
        return json([]);
      }
      return json([]);
    }) as unknown as typeof fetch;
    const q = await loadQueue({
      baseUrl: 'http://control-api:8080',
      token: 'axh_pulse_test',
      fetchImpl,
    });
    expect(q.breakglass.ok).toBe(true);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(8);
  });
});

describe('mapLimit', () => {
  it('keeps input order and bounds concurrency', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, n));
      inFlight -= 1;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(peak).toBe(2);
    expect(await mapLimit([], 8, async () => 1)).toEqual([]);
  });
});

describe('admin audit (defect 5, L8)', () => {
  const events = [
    {
      id: '1',
      ts: '2026-10-06T12:00:00Z',
      event: 'budget.spend',
      actor: 'llm-proxy',
      subject: 'tenant-acme',
    },
    {
      id: '2',
      ts: '2026-10-06T11:59:00Z',
      event: 'fleet.read',
      actor: 'human:casey@example.test via pulse',
      subject: 'fleet/status',
    },
    {
      id: '3',
      ts: '2026-10-06T11:58:00Z',
      event: 'spend.read',
      actor: 'hub',
      subject: 'fleet/spend',
    },
    { id: '4', ts: '2026-10-06T11:57:00Z', event: 'llm.read', actor: 'hub', subject: 'llm/keys' },
    { id: '5', ts: '2026-10-06T11:00:00Z', event: 'token.minted', actor: 'hub', subject: 'tok' },
    { id: '6', ts: '2026-10-06T10:00:00Z', event: 'budget.spend', actor: 'hub', subject: 'manual' },
  ];
  const stub = () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      calls.push(u.pathname + u.search);
      if (u.pathname.endsWith('/audit')) {
        const prefix = u.searchParams.get('prefix');
        return json(prefix ? events.filter((e) => e.event.startsWith(prefix)) : events);
      }
      return json([]);
    }) as unknown as typeof fetch;
    return {
      calls,
      opts: {
        baseUrl: 'http://control-api:8080',
        token: 'axh_pulse',
        humanToken: 'eyJh.human.sig',
        fetchImpl,
      },
    };
  };

  it('asks the Control API for the prefix instead of filtering 200 rows locally', async () => {
    const { calls, opts } = stub();
    const m = await loadHubAdmin('token.', opts);
    expect(calls).toContain(`/api/tenants/hub/audit?prefix=token.&limit=${AUDIT_READ_LIMIT}`);
    expect(m.audit.ok && m.audit.data.map((e) => e.id)).toEqual(['5']);
  });

  it('hides machine reads and llm-proxy spend ticks by default, after a larger read; Show all keeps them', async () => {
    const { calls, opts } = stub();
    const m = await loadHubAdmin('', opts);
    expect(calls).toContain(`/api/tenants/hub/audit?limit=${AUDIT_NOISE_READ_LIMIT}`);
    expect(m.audit.ok && m.audit.data.map((e) => e.id)).toEqual(['5', '6']);
    expect(m.hiddenNoise).toBe(4);
    expect(m.showAll).toBe(false);
    const all = await loadHubAdmin('', { ...opts }, { showAll: true });
    expect(all.audit.ok && all.audit.data.map((e) => e.id)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(all.hiddenNoise).toBe(0);
  });

  it('an explicit prefix is never noise-filtered (asking for fleet. shows fleet.read)', async () => {
    const { opts } = stub();
    const m = await loadHubAdmin('fleet.', opts);
    expect(m.audit.ok && m.audit.data.map((e) => e.id)).toEqual(['2']);
  });

  it('noise is exactly llm-proxy budget.spend and the fleet read events', () => {
    expect(events.map((e) => isAuditNoise(e))).toEqual([true, true, true, true, false, false]);
    expect(auditRows(events, 'token.').map((r) => r.id)).toEqual(['5']);
  });

  it("prefixes are lower-case dotted and end in a dot (the Control API's rule)", () => {
    expect(parseAuditPrefix('token')).toBe('token.');
    expect(parseAuditPrefix('Request.')).toBe('request.');
    expect(parseAuditPrefix('request.site.')).toBe('request.site.');
    for (const bad of [
      '',
      '%',
      'token.%',
      'to_ken.',
      '../x',
      'a b',
      `${'a'.repeat(40)}.`,
      undefined,
      null,
    ])
      expect(parseAuditPrefix(bad)).toBe('');
  });

  it('reads the hub slug from PULSE_TENANT_SLUG in hub mode, else `hub`', () => {
    expect(hubSlug({ PULSE_MODE: 'hub', PULSE_TENANT_SLUG: 'axle-hub' })).toBe('axle-hub');
    expect(hubSlug({ PULSE_MODE: 'hub' })).toBe('hub');
    expect(hubSlug({ PULSE_MODE: 'spoke', PULSE_TENANT_SLUG: 'acme' })).toBe('hub');
    expect(hubSlug({ PULSE_MODE: 'hub', PULSE_TENANT_SLUG: '../x' })).toBe('hub');
  });
});

describe('hub gate on the spoke admin routes (defect 6)', () => {
  const SPOKE_ADMIN = [
    '/api/admin/requests',
    '/api/admin/audit',
    '/api/admin/tenant',
    '/api/admin/documents',
    '/api/admin/actions/restart',
    '/api/admin/integrations/teams/package',
  ];
  it('404s every /api/admin/* route in hub mode (the hub Admin page reads the Control API on the server)', () => {
    for (const p of SPOKE_ADMIN)
      expect(isGatedPath(p, { PULSE_MODE: 'hub', FEATURE_INTEGRATIONS: 'true' }), p).toBe(true);
    expect(isGatedPath('/api/admin', { PULSE_MODE: 'hub' })).toBe(true);
    expect(isGatedPath('/admin', { PULSE_MODE: 'hub' })).toBe(false);
    expect(isGatedPath('/api/hub/queue', { PULSE_MODE: 'hub' })).toBe(false);
    expect(isGatedPath('/api/administrator', { PULSE_MODE: 'hub' })).toBe(false);
  });
  it('leaves spokes unchanged', () => {
    for (const env of [{ PULSE_MODE: 'spoke' }, {}]) {
      for (const p of SPOKE_ADMIN.filter((x) => !x.includes('integrations')))
        expect(isGatedPath(p, env), p).toBe(false);
      expect(isGatedPath('/api/admin/integrations/teams/package', env)).toBe(true);
      expect(
        isGatedPath('/api/admin/integrations/teams/package', {
          ...env,
          FEATURE_INTEGRATIONS: 'true',
        }),
      ).toBe(false);
    }
  });
});

describe('decision audit id (L3)', () => {
  it('matches the audit event by subject, event and the deciding actor (`human:<email> via pulse`)', async () => {
    const actor = 'human:casey@example.test via pulse';
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      if (u.pathname === '/api/confirmations/cnf_00000000000000000000000000000001/accept')
        return json({ ok: true });
      if (u.pathname === '/api/requests/req-1/approve')
        return json({
          id: 'req-1',
          slug: 'acme',
          kind: 'pack-pin',
          status: 'approved',
          decidedBy: actor,
        });
      if (u.pathname === '/api/tenants/acme/audit') {
        return json([
          // Newer, same subject and event, but another actor (e.g. a hub-agent re-approval): not this decision.
          {
            id: 'aud-other',
            ts: '2026-10-07T12:00:05Z',
            event: 'request.approved',
            subject: 'req-1',
            actor: 'hub-agent:diego',
          },
          {
            id: 'aud-mine',
            ts: '2026-10-07T12:00:00Z',
            event: 'request.approved',
            subject: 'req-1',
            actor,
          },
        ]);
      }
      return json({ error: 'not found' }, 404);
    }) as unknown as typeof fetch;
    const out = await confirmDecision(
      { humanToken: 'eyJh.human.sig', baseUrl: 'http://control-api:8080', fetchImpl },
      'req-1',
      'approve',
      'cnf_00000000000000000000000000000001',
    );
    expect(out).toMatchObject({ ok: true, data: { auditId: 'aud-mine' } });
  });
});
