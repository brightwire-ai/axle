import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BOARDS_LINK_SKIPPED,
  PULSE_LINK_SKIPPED,
  TD_ARGO_COLUMNS,
  TD_AUDIT_COLUMNS,
  TD_BOARD_COLUMNS,
  TD_EVENT_COLUMNS,
  TD_POD_COLUMNS,
  TD_REQUEST_COLUMNS,
  TenantDetailView,
  THREADS_LINK_SKIPPED,
} from '@/components/hub/tenant-detail-view';
import { argoAppHref, loadTenantDetail, type TenantDetailModel } from '../tenant-detail';
import { json, NOW, stubFetch } from './fixtures';
import { NEVER_RENDERED, STATUS_WITH_BW, TENANT_ROUTES } from './tenant-fixtures';

const ARGO = 'https://argocd.axle.example';

/** Explicit 404s for tenant sub-routes, ahead of the `/api/tenants/example` prefix in stubFetch. */
const missing = (...subs: string[]): [string, () => Response][] =>
  subs.map((s) => [`/api/tenants/example/${s}`, () => json({ error: 'not found' }, 404)]);

async function load(routes: [string, () => Response][], extra: Record<string, unknown> = {}) {
  const { opts, calls } = stubFetch(routes);
  const res = await loadTenantDetail('example', { ...opts, now: NOW, ...extra });
  return { res, calls };
}

async function model(routes = TENANT_ROUTES()): Promise<TenantDetailModel> {
  const { res } = await load(routes);
  if (!res.found) throw new Error('not found');
  return res.model;
}

function columnsOf(html: string, caption: string): string[] {
  const table = html.split('<table').find((t) => t.includes(`>${caption}</caption>`));
  if (!table) throw new Error(`no table captioned ${caption}`);
  const head = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  return [...head.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
}

describe('loadTenantDetail', () => {
  it('reads only routed paths for the one tenant', async () => {
    const { calls } = await load(TENANT_ROUTES());
    expect(calls.sort()).toEqual([
      '/api/fleet/projects',
      '/api/fleet/spend?since=7d',
      '/api/fleet/status',
      '/api/tenants/example',
      '/api/tenants/example/audit?limit=50',
      '/api/tenants/example/events?limit=200',
      '/api/tenants/example/pods',
      '/api/tenants/example/requests?limit=50',
    ]);
  });

  it('builds every section', async () => {
    const m = await model();
    expect(m.header.ok && m.header.data).toMatchObject({
      slug: 'example',
      displayName: 'Brightwire',
      profile: 'standard',
      status: 'active',
      pack: { name: 'spoke', version: '0.3.1', pin: '0.3.2', drift: true },
      chart: { version: '0.5.0', pin: '0.5.0', drift: false },
      telemetry: { ageHours: 3, health: 'healthy', drift: true, driftLayers: ['skills', 'config'] },
      partial: null,
      partialDetail: null,
    });
    expect(m.argo.ok && m.argo.data.map((a) => a.name)).toEqual([
      'spoke-example',
      'spoke-example-site',
    ]);
    expect(
      m.requests.ok &&
        m.requests.data.map((r) => [r.id, r.summary, r.queue, r.links.map((l) => l.label)]),
    ).toEqual([
      ['req-bw-needs-1', 'Publish pricing page', true, ['Dev build', 'PR #4']],
      ['tkt-bw-open-2', null, false, []],
      ['req-bw-done-3', 'Raise budget', false, []],
    ]);
    expect(m.audit.ok && m.audit.data.map((e) => [e.event, e.summary])).toEqual([
      ['token.minted', 'persona=santiago'],
      ['request.approved', 'status=approved'],
    ]);
    expect(m.spend).toMatchObject({ ok: true, data: { windowSpendUsd: 41.5, requests: 900 } });
    expect(m.projects.ok && m.projects.data?.boards).toHaveLength(1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    expect(m.projects.ok && Object.keys(m.projects.data!.boards[0])).not.toContain('boardName');
    expect(m.pods.ok && m.pods.data.map((p) => p.name)).toEqual(['gateway-0', 'pulse-abc']);
    expect(m.events.ok && m.events.data.map((e) => e.reason)).toEqual([
      'FailedScheduling',
      'BackOff',
    ]);
  });

  it('is not found when the registry says 404 and the fleet status does not list the tenant', async () => {
    const { res } = await load([
      ['/api/tenants/example', () => json({ error: 'unknown tenant' }, 404)],
      ['/api/fleet/status', () => json({ tenants: [], hub: [] })],
    ]);
    expect(res).toEqual({ found: false });
  });

  it('refuses a bad slug without any read', async () => {
    const { opts, calls } = stubFetch(TENANT_ROUTES());
    for (const slug of ['Brightwire', '../hub', 'a', 'x'.repeat(40), 'bw/../hub', '-bad', 'bad-']) {
      expect(await loadTenantDetail(slug, opts)).toEqual({ found: false });
    }
    expect(calls).toEqual([]);
  });

  it('degrades each section on its own', async () => {
    const m = await model([
      [
        '/api/tenants/example/telemetry',
        () =>
          json({
            latest: { health: 'degraded', drift: false, reportedAt: '2026-10-06T11:00:00Z' },
          }),
      ],
      ...missing('requests', 'audit', 'pods', 'events'),
      ['/api/tenants/example', () => json({ slug: 'example', displayName: 'Brightwire' })],
      ['/api/fleet/status', () => json({ error: 'scope' }, 403)],
      ['/api/fleet/spend', () => json({ error: 'LiteLLM down' }, 503)],
      ['/api/fleet/projects', () => json({ error: 'scope' }, 403)],
      // requests, audit, pods, events: unmatched -> 404
    ]);
    expect(m.header.ok && m.header.data.telemetry).toMatchObject({
      health: 'degraded',
      ageHours: 1,
    });
    expect(m.header.ok && m.header.data.partial).toMatch(
      /Pins, chart and Argo: Not available yet: Pulse needs access to fleet data \(ask the hub admin\)\./,
    );
    expect(m.header.ok && m.header.data.partialDetail).toMatch(
      /Pins, chart and Argo: Not available: the Pulse token lacks `fleet:read`/,
    );
    expect(m.argo).toMatchObject({ ok: false, status: 403 });
    for (const s of [m.requests, m.audit, m.pods, m.events])
      expect(s).toMatchObject({ ok: false, status: 404 });
    expect(m.spend).toMatchObject({ ok: false, status: 503 });
    expect(m.projects).toMatchObject({ ok: false, status: 403 });
  });

  it('reads as the hub admin on human routes, with the service token only for telemetry', async () => {
    const seen: Record<string, string> = {};
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      // biome-ignore lint/correctness/noUnsafeOptionalChaining: optional chain is existing behavior
      seen[u.pathname] = ((init?.headers as Record<string, string>).authorization ?? '').replace(
        'Bearer ',
        '',
      );
      if (u.pathname === '/api/fleet/status') return json({ error: 'x' }, 503);
      return json({});
    }) as unknown as typeof fetch;
    await loadTenantDetail('example', {
      baseUrl: 'http://c',
      token: 'axh_service',
      humanToken: 'eyJ.human',
      fetchImpl,
    });
    expect(seen).toEqual({
      '/api/tenants/example': 'eyJ.human',
      '/api/fleet/status': 'eyJ.human',
      '/api/tenants/example/requests': 'eyJ.human',
      '/api/tenants/example/audit': 'eyJ.human',
      '/api/fleet/spend': 'eyJ.human',
      '/api/fleet/projects': 'eyJ.human',
      '/api/tenants/example/pods': 'eyJ.human',
      '/api/tenants/example/events': 'eyJ.human',
      '/api/tenants/example/telemetry': 'axh_service',
    });
  });
});

describe('argoAppHref', () => {
  it('builds https links to the argocd-namespace application only', () => {
    expect(argoAppHref(ARGO, 'spoke-example')).toBe(
      'https://argocd.axle.example/applications/argocd/spoke-example',
    );
    expect(argoAppHref(`${ARGO}/`, 'spoke-example')).toBe(
      'https://argocd.axle.example/applications/argocd/spoke-example',
    );
    expect(argoAppHref('http://argocd.local', 'spoke-example')).toBeNull();
    expect(argoAppHref(null, 'spoke-example')).toBeNull();
    expect(argoAppHref(ARGO, '../settings')).toBeNull();
    expect(argoAppHref(ARGO, 'Bad Name')).toBeNull();
  });
});

describe('TenantDetailView', async () => {
  const html = renderToStaticMarkup(<TenantDetailView model={await model()} argoBase={ARGO} />);

  it('renders every section with its columns', () => {
    expect(columnsOf(html, 'Argo CD applications for this tenant')).toEqual(TD_ARGO_COLUMNS);
    expect(columnsOf(html, 'Recent requests, newest first')).toEqual(TD_REQUEST_COLUMNS);
    expect(columnsOf(html, 'Tenant audit events, newest first')).toEqual(TD_AUDIT_COLUMNS);
    expect(columnsOf(html, 'Boards (counts only)')).toEqual(TD_BOARD_COLUMNS);
    expect(columnsOf(html, 'Pods in the tenant namespace')).toEqual(TD_POD_COLUMNS);
    expect(columnsOf(html, 'Latest warning events')).toEqual(TD_EVENT_COLUMNS);
    for (const s of [
      'Tenant',
      'Argo CD applications',
      'Requests',
      'Budget and spend',
      'Projects',
      'Workloads',
      'Audit',
      'Links',
    ])
      expect(html).toContain(`aria-label="${s}"`);
  });

  it('shows the header facts as text', () => {
    expect(html).toContain('0.3.1 <span class="text-brand-ink-soft">/ pin 0.3.2</span>');
    expect(html).toContain('Differs from pin');
    expect(html).toContain('3 h');
    expect(html).toContain('Detected (skills, config)');
  });

  it('links the Argo app, the dev build, the PR and the Queue; never an unsafe href', () => {
    expect(html).toContain('href="https://argocd.axle.example/applications/argocd/spoke-example"');
    expect(html).toContain('href="https://dev.brightwire.example/"');
    expect(html).toContain('href="https://github.com/example-org/example-repo/pull/4"');
    expect(html).toMatch(/href="\/queue"/);
    expect(html).toContain('sync hook failed');
    expect(html).toContain('0123456789ab');
  });

  it('shows spend, budget state, workloads and warnings', () => {
    expect(html).toContain('$41.50 (900 requests)');
    expect(html).toContain('Soft alert');
    expect(html).toContain('$850.00 of $1000.00');
    expect(html).toContain('gateway-0');
    expect(html).toContain('Back-off restarting failed container');
    expect(html).not.toContain('pulled image');
  });

  it('says why the tenant Pulse, boards and threads links are skipped when no template is set', () => {
    expect(html).toContain(PULSE_LINK_SKIPPED);
    expect(html).toContain(BOARDS_LINK_SKIPPED);
    expect(html).toContain(THREADS_LINK_SKIPPED);
    expect(html).not.toContain('/boards/1874');
    expect(html).not.toContain('Open tenant Pulse');
  });

  it('links the tenant Pulse, boards, threads and each board when the templates are set', async () => {
    const links = {
      pulse: 'https://{slug}-pulse.axle.example',
      boards: 'https://{slug}-boards.axle.example',
      threads: 'https://{slug}-threads.axle.example',
    };
    const linked = renderToStaticMarkup(
      <TenantDetailView model={await model()} argoBase={ARGO} tenantLinks={links} />,
    );
    expect(linked).toMatch(
      /href="https:\/\/example-pulse\.axle\.example"[^>]*>Open tenant Pulse<\/a>/,
    );
    expect(linked).toMatch(/href="https:\/\/example-boards\.axle\.example"[^>]*>Boards<\/a>/);
    expect(linked).toMatch(/href="https:\/\/example-threads\.axle\.example"[^>]*>Threads<\/a>/);
    expect(linked).toContain('href="https://example-boards.axle.example/boards/1874"');
    for (const s of [
      PULSE_LINK_SKIPPED,
      BOARDS_LINK_SKIPPED,
      THREADS_LINK_SKIPPED,
      ...NEVER_RENDERED,
    ])
      expect(linked).not.toContain(s);
  });

  it('links only the configured ones and never an unsafe template', async () => {
    const partial = renderToStaticMarkup(
      <TenantDetailView
        model={await model()}
        argoBase={ARGO}
        tenantLinks={{
          pulse: 'https://{slug}-pulse.axle.example',
          threads: 'http://{slug}-threads.axle.example',
        }}
      />,
    );
    expect(partial).toContain('>Open tenant Pulse</a>');
    expect(partial).toContain(BOARDS_LINK_SKIPPED);
    expect(partial).toContain(THREADS_LINK_SKIPPED);
    expect(partial).not.toContain('http://brightwire-threads');
    expect(partial).not.toContain('/boards/1874');
  });

  it('renders no audit data blob, ticket body or card title', () => {
    for (const s of NEVER_RENDERED) expect(html).not.toContain(s);
    expect(html).not.toContain('payload');
    expect(html).not.toContain('"data"');
  });

  it('skips Argo links without an https Argo URL', async () => {
    const plain = renderToStaticMarkup(<TenantDetailView model={await model()} argoBase={null} />);
    expect(plain).not.toContain('/applications/argocd/');
    expect(plain).toContain(
      'title="serviceUrls.argo">Argo CD links are not set up yet (ask the hub admin).',
    );
  });

  it('renders each degraded section as a notice and keeps the rest', async () => {
    const m = await model([
      ['/api/tenants/example/requests', () => json({ error: 'x' }, 403)],
      ['/api/tenants/example/audit', () => json({ error: 'x' }, 403)],
      ...missing('pods', 'events'),
      ['/api/tenants/example', () => json({ slug: 'example' })],
      ['/api/fleet/status', () => json(STATUS_WITH_BW)],
    ]);
    const out = renderToStaticMarkup(<TenantDetailView model={m} argoBase={ARGO} />);
    expect(out).toContain(
      'Requests: Not available yet: Pulse needs access to requests (ask the hub admin).',
    );
    expect(out).toContain(
      'Audit: Not available yet: Pulse needs access to audit records (ask the hub admin).',
    );
    expect(out).toContain('Pods: Not available yet: the hub does not offer this.');
    // The scope names stay in the details for the hub admin.
    expect(out).toContain('title="Not available: the Pulse token lacks `requests:read`."');
    expect(out).toContain('Events: Not available');
    expect(out).toContain('Spend: Not available');
    expect(out).toContain('Projects: Not available');
    expect(out).toContain('Argo CD applications for this tenant');
  });

  it('says when the tenant has no spend row or is not swept', async () => {
    const m = await model([
      ['/api/fleet/status', () => json(STATUS_WITH_BW)],
      ['/api/fleet/spend', () => json({ tenants: [] })],
      ['/api/fleet/projects', () => json({ tenants: [] })],
      ['/api/tenants/example/requests', () => json([])],
      ['/api/tenants/example/events', () => json({ events: [] })],
      ['/api/tenants/example/pods', () => json({ pods: [] })],
      ...missing('audit'),
      ['/api/tenants/example', () => json({ slug: 'example' })],
    ]);
    const out = renderToStaticMarkup(<TenantDetailView model={m} argoBase={ARGO} />);
    expect(out).toContain('No spend recorded for this tenant in the last 7 days.');
    expect(out).toContain('This tenant is not in the projects sweep.');
    expect(out).toContain('No requests from this tenant.');
    expect(out).toContain('No warning events.');
    expect(out).toContain('No pods.');
  });
});
