// @vitest-environment jsdom
/**
 * HP18 view side: Run diagnostic (admin only, unhealthy Fleet rows, two steps, polling with a ~60 s cap, safe summary),
 * mobile stacked cards (CSS markers and labels), Export CSV links, the audit search form.
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_STATUS,
  NOW,
  REQUESTS,
} from '@/lib/hub/__tests__/fixtures';
import { EMPTY_AUDIT_FILTERS, type HubAdminModel } from '@/lib/hub/admin';
import { type DiagnosticStatus, diagnosticSummary } from '@/lib/hub/diagnostic';
import { POLL_SECONDS } from '@/lib/hub/diagnostic-gate';
import type { FleetStatus } from '@/lib/hub/fleet';
import type { FleetProjects } from '@/lib/hub/projects';
import { type QueueModel, ticketRows } from '@/lib/hub/queue';
import type { FleetSpend } from '@/lib/hub/spend';
import type { TodayModel } from '@/lib/hub/today';
import { HubAdminView, SERVER_FILTER_NOTE } from '../admin-view';
import { DiagnosticControl, DiagnosticResultView } from '../diagnostic-control';
import { FLEET_COLUMNS, FleetView, isUnhealthy } from '../fleet-view';
import { HubTable } from '../hub-ui';
import { ProjectsView } from '../projects-view';
import { decisionGate, QueueView, REQUEST_COLUMNS, TICKET_COLUMNS } from '../queue-view';
import { SpendView } from '../spend-view';
import { TodayView } from '../today-view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENABLED = { actions: 'enabled' as const };

describe('Fleet: Run diagnostic on unhealthy rows', () => {
  const status = {
    ...FLEET_STATUS,
    tenants: [
      ...FLEET_STATUS.tenants,
      {
        slug: 'brightwire',
        profile: 'standard',
        status: 'active',
        telemetry: { ageSeconds: 60, health: 'healthy' },
        argo: { sync: 'Synced', health: 'Healthy' },
      },
      {
        slug: 'tenant-d',
        profile: 'standard',
        status: 'active',
        telemetry: { ageSeconds: 60, health: 'down' },
        argo: { sync: 'Synced', health: 'Healthy' },
      },
    ],
  } as unknown as FleetStatus;

  it('judges a row unhealthy on telemetry or Argo', () => {
    expect(isUnhealthy({ telemetry: { health: 'healthy' }, argo: { health: 'Healthy' } })).toBe(
      false,
    );
    expect(isUnhealthy({ telemetry: { health: 'healthy' }, argo: { health: 'Degraded' } })).toBe(
      true,
    );
    expect(isUnhealthy({ telemetry: { health: 'down' } })).toBe(true);
    expect(isUnhealthy({ telemetry: null })).toBe(true);
  });

  it('admins get the action on unhealthy rows only; viewers never', () => {
    const admin = renderToStaticMarkup(
      <FleetView model={{ source: 'status', status }} diagnostic={ENABLED} />,
    );
    const row = (html: string, slug: string) =>
      html.split('<tr').find((r) => r.includes(`href="/fleet/${slug}"`)) ?? '';
    expect(row(admin, 'tenant-a-energy')).toContain('>Run diagnostic</button>');
    expect(row(admin, 'tenant-d')).toContain('>Run diagnostic</button>');
    expect(row(admin, 'brightwire')).not.toContain('Run diagnostic');
    const viewer = renderToStaticMarkup(
      <FleetView
        model={{ source: 'status', status }}
        diagnostic={{ actions: 'none', reason: 'x' }}
      />,
    );
    expect(viewer).not.toContain('Run diagnostic');
    expect(renderToStaticMarkup(<FleetView model={{ source: 'status', status }} />)).not.toContain(
      'Run diagnostic',
    );
  });

  it('an admin whose sign-in lapsed sees a disabled action and a sign-in link', () => {
    const html = renderToStaticMarkup(
      <FleetView
        model={{ source: 'status', status }}
        diagnostic={{
          actions: 'disabled',
          reason: 'Sign in again.',
          signIn: '/auth/signin?callbackUrl=%2Ffleet',
        }}
      />,
    );
    expect(html).toMatch(
      /<button type="button" disabled="" aria-describedby="diag-tenant-a-energy-row"[^>]*>Run diagnostic<\/button>/,
    );
    expect(html).toContain('href="/auth/signin?callbackUrl=%2Ffleet"');
  });
});

describe('DiagnosticResultView', () => {
  it('renders the safe summary only', () => {
    const status: DiagnosticStatus = {
      id: 'd1234567-0000',
      slug: 'acme',
      status: 'done',
      terminal: true,
      createdAt: null,
      completedAt: null,
      summary: diagnosticSummary(
        {
          gateway: { health: 'ok', ready: 200 },
          packVersion: '0.3.2',
          layers: { hashes: { base: 'SECRET_HASH' }, expectedMismatch: [] },
          surface: {
            agents: [{ id: 'main' }],
            plugins: ['policy-engine'],
            channels: [{ channel: 'msteams', connected: false }],
            cron: [],
          },
        },
        'done',
      ),
    };
    const html = renderToStaticMarkup(<DiagnosticResultView status={status} />);
    expect(html).toContain('Needs attention (done)');
    expect(html).toContain('Not connected: msteams');
    expect(html).toContain('pack 0.3.2');
    expect(html).not.toContain('SECRET_HASH');
    expect(html).toContain('logs stay in the tenant');
  });
});

describe('DiagnosticControl (client)', () => {
  let host: HTMLDivElement;
  let root: Root;
  let posts: Record<string, unknown>[];
  let answer: (body: Record<string, unknown>) => Response;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    posts = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        posts.push(body);
        return answer(body);
      }),
    );
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const button = (name: string) =>
    [...host.querySelectorAll('button')].find((b) => b.textContent === name);
  const flush = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const PREVIEW = {
    slug: 'acme',
    displayName: 'Acme',
    effect: "Asks acme's sidecar for a read-only health check.",
    auditEvent: 'directive.created',
    auditStream: 'acme',
  };

  it('previews, confirms, polls, then shows the summary', async () => {
    let reads = 0;
    answer = (b) => {
      if (b.step === 'preview') return json(PREVIEW);
      if (b.step === 'send')
        return json({
          id: 'd-1',
          slug: 'acme',
          status: 'queued',
          terminal: false,
          createdAt: null,
          completedAt: null,
          summary: null,
        });
      reads += 1;
      return reads < 2
        ? json({
            id: 'd-1',
            slug: 'acme',
            status: 'dispatched',
            terminal: false,
            createdAt: null,
            completedAt: null,
            summary: null,
          })
        : json({
            id: 'd-1',
            slug: 'acme',
            status: 'done',
            terminal: true,
            createdAt: null,
            completedAt: null,
            summary: diagnosticSummary(
              {
                gateway: { health: 'ok' },
                surface: { agents: [], plugins: [], channels: [], cron: [] },
              },
              'done',
            ),
          });
    };
    act(() => root.render(<DiagnosticControl slug="acme" gate={ENABLED} />));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    act(() => button('Run diagnostic')!.click());
    await flush();
    expect(host.textContent).toContain('Run a diagnostic on Acme (acme)?');
    expect(document.activeElement?.textContent).toBe('Run a diagnostic on Acme (acme)?');
    expect(posts).toEqual([{ step: 'preview' }]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    act(() => button('Confirm and run')!.click());
    await flush();
    expect(posts[1]).toEqual({ step: 'send', reason: 'Run from Pulse', ticket: '' });
    expect(host.textContent).toContain('Diagnostic queued. Waiting for the result');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(host.textContent).toContain('Diagnostic dispatched.');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(posts.slice(2)).toEqual([
      { step: 'status', id: 'd-1' },
      { step: 'status', id: 'd-1' },
    ]);
    expect(host.textContent).toContain('Healthy (done)');
    expect(button('Close')).toBeDefined();
  });

  it('stops polling after the cap and says so', async () => {
    answer = (b) =>
      b.step === 'preview'
        ? json(PREVIEW)
        : json({
            id: 'd-2',
            slug: 'acme',
            status: 'queued',
            terminal: false,
            createdAt: null,
            completedAt: null,
            summary: null,
          });
    act(() => root.render(<DiagnosticControl slug="acme" gate={ENABLED} />));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    act(() => button('Run diagnostic')!.click());
    await flush();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    act(() => button('Confirm and run')!.click());
    await flush();
    for (let i = 0; i < POLL_SECONDS / 5 + 2; i++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
    expect(host.textContent).toContain(`No result after ${POLL_SECONDS} seconds`);
    const statusPolls = posts.filter((p) => p.step === 'status').length;
    expect(statusPolls).toBeGreaterThanOrEqual(POLL_SECONDS / 5 - 1);
    expect(statusPolls).toBeLessThanOrEqual(POLL_SECONDS / 5 + 1);
    for (let i = 0; i < 6; i++)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
    expect(posts.filter((p) => p.step === 'status').length).toBe(statusPolls);
  });

  it('shows a refused preview as an alert with a sign-in link', async () => {
    answer = () =>
      json(
        {
          error: 'Sign in again: this runs as you, and your hub sign-in has ended.',
          reauth: true,
          signInPath: '/auth/signin?callbackUrl=%2Ffleet%2Facme',
        },
        401,
      );
    act(() => root.render(<DiagnosticControl slug="acme" gate={ENABLED} />));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    act(() => button('Run diagnostic')!.click());
    await flush();
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/Sign in again/);
    expect(alert?.querySelector('a')?.getAttribute('href')).toBe(
      '/auth/signin?callbackUrl=%2Ffleet%2Facme',
    );
  });

  it('viewers: a plain hint on the tenant page, nothing on a Fleet row', () => {
    expect(
      renderToStaticMarkup(
        <DiagnosticControl
          slug="acme"
          gate={{ actions: 'none', reason: 'Running a diagnostic is for hub admins.' }}
        />,
      ),
    ).toContain('Running a diagnostic is for hub admins.');
    expect(
      renderToStaticMarkup(
        <DiagnosticControl slug="acme" gate={{ actions: 'none', reason: 'x' }} compact />,
      ),
    ).toBe('');
  });
});

describe('mobile: stacked cards below md', () => {
  const model: QueueModel = {
    now: NOW,
    needsHuman: {
      ok: true,
      data: (REQUESTS as unknown as ControlApiRequest[]).filter((r) => r.status === 'needs-human'),
    },
    tickets: { ok: true, data: ticketRows(REQUESTS as unknown as ControlApiRequest[], NOW) },
    reviews: { ok: true, data: [] },
    runners: { ok: true, data: [] },
    breakglass: { ok: true, data: [] },
  };

  it('Waiting on me and Tickets tables stack, every cell labelled with its column', () => {
    const waiting = renderToStaticMarkup(
      <QueueView
        model={model}
        view="waiting"
        gate={decisionGate({ admin: true, humanState: 'active' })}
      />,
    );
    expect(waiting).toContain(
      'class="relative overflow-x-auto rounded-xl border border-brand-border hub-stack-wrap"',
    );
    expect(waiting).toContain('class="w-full text-left text-sm hub-stack"');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const row = waiting.split('<tr').find((r) => r.includes('data-request="req-old-0002"'))!;
    expect([...row.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(REQUEST_COLUMNS);
    // Touch-sized decision buttons that wrap on a narrow card.
    expect(row).toMatch(
      /<span class="flex flex-wrap gap-2"><button type="button" class="touch-target min-h-11 [^"]*">Approve<\/button>/,
    );
    const tickets = renderToStaticMarkup(<QueueView model={model} view="tickets" />);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const trow = tickets.split('<tr').find((r) => r.includes('tkt-open'))!;
    expect([...trow.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(TICKET_COLUMNS);
  });

  it('every hub table stacks by default, cells labelled by position (colSpan aware); stack={false} opts out', () => {
    const fleet = renderToStaticMarkup(
      <FleetView model={{ source: 'status', status: FLEET_STATUS as unknown as FleetStatus }} />,
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const row = fleet.split('<tr').find((r) => r.includes('href="/fleet/tenant-a-energy"'))!;
    expect([...row.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(FLEET_COLUMNS);
    const html = renderToStaticMarkup(
      <HubTable caption="t" columns={['A', 'B', 'C', 'D']} count={1} empty="none">
        {[
          <tr key="r">
            <th scope="row">a</th>
            <td colSpan={2}>b</td>
            <td data-label="Own">c</td>
          </tr>,
          null,
        ]}
      </HubTable>,
    );
    expect([...html.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1])).toEqual(['A', 'B', 'Own']);
    const plain = renderToStaticMarkup(
      <HubTable caption="t" columns={['A']} count={1} empty="none" stack={false}>
        <tr>
          <td>x</td>
        </tr>
      </HubTable>,
    );
    expect(plain).not.toContain('hub-stack');
    expect(plain).not.toContain('data-label');
  });

  it('the stacked-card CSS exists only below md', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const css = readFileSync(join(process.cwd(), 'app/globals.css'), 'utf8');
    const block = css.slice(css.indexOf('@media (max-width: 767.98px)'));
    expect(block).toMatch(/table\.hub-stack > tbody > tr > td,[\s\S]*display: block;/);
    expect(block).toContain('content: attr(data-label);');
  });

  it('Today is one column of cards below lg, with no tables', () => {
    const fail = { ok: false as const, notice: 'x' };
    const html = renderToStaticMarkup(
      <TodayView
        model={
          {
            now: NOW,
            waiting: { needsHuman: fail, breakglass: fail, tickets: fail },
            fleet: fail,
            spend: fail,
            projects: fail,
          } as TodayModel
        }
      />,
    );
    expect(html).toMatch(/^<div class="grid grid-cols-1 gap-4 lg:grid-cols-2">/);
    expect(html).not.toContain('<table');
  });
});

describe('Export CSV links', () => {
  it('Spend: one per table, for the window shown', () => {
    const html = renderToStaticMarkup(
      <SpendView
        model={{
          window: '7d',
          spend: { ok: true, data: FLEET_SPEND as unknown as FleetSpend },
          hubKeys: { ok: true, data: [] },
        }}
      />,
    );
    for (const t of ['tenants', 'models', 'keys', 'personas', 'users'])
      expect(html).toContain(`href="/api/hub/export/spend?window=7d&amp;table=${t}"`);
  });
  it('Projects and Tickets', () => {
    expect(
      renderToStaticMarkup(
        <ProjectsView model={{ ok: true, data: FLEET_PROJECTS as unknown as FleetProjects }} />,
      ),
    ).toContain('href="/api/hub/export/projects" download=""');
    const model = {
      now: NOW,
      needsHuman: { ok: true, data: [] },
      tickets: { ok: true, data: ticketRows([], NOW) },
      reviews: { ok: true, data: [] },
      runners: { ok: true, data: [] },
      breakglass: { ok: true, data: [] },
    } as QueueModel;
    expect(renderToStaticMarkup(<QueueView model={model} view="tickets" />)).toContain(
      'href="/api/hub/export/tickets" download=""',
    );
  });
});

describe('Admin audit search', () => {
  const model = (o: Partial<HubAdminModel>): HubAdminModel => ({
    prefix: '',
    slug: 'hub',
    hubSlug: 'hub',
    showAll: false,
    hiddenNoise: 0,
    now: 0,
    filters: EMPTY_AUDIT_FILTERS,
    readLimit: 500,
    searchFiltered: false,
    scanned: 0,
    audit: { ok: true, data: [] },
    tenants: {
      ok: true,
      data: [{ slug: 'hub' }, { slug: 'brightwire' }, { slug: 'tenant-a-energy' }],
    },
    breakglass: { ok: true, data: [] },
    releases: { ok: true, data: [] },
    adopts: { ok: true, data: [] },
    pods: [],
    argo: { ok: true, data: [] },
    ...o,
  });

  it('a GET form with the tenant selector (hub first), prefix, actor, subject and dates', () => {
    const html = renderToStaticMarkup(<HubAdminView model={model({})} serviceUrls={{}} />);
    expect(html).toContain('<form role="search" aria-label="Search audit events"');
    expect(html).toContain('action="/admin" method="get"');
    expect([...html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])).toEqual([
      '',
      'brightwire',
      'tenant-a-energy',
    ]);
    for (const name of ['prefix', 'actor', 'q', 'from', 'to'])
      expect(html).toContain(`name="${name}"`);
    expect(html).toContain('Actor contains… (use = for exact or * for prefix)');
  });

  it('says the filters run on the server, and keeps filters on the prefix chips', () => {
    const filters = { ...EMPTY_AUDIT_FILTERS, actor: 'human:casey*', tenant: 'brightwire' };
    const html = renderToStaticMarkup(
      <HubAdminView
        model={model({
          filters,
          slug: 'brightwire',
          tenantStream: true,
          searchFiltered: true,
          scanned: 0,
        })}
        serviceUrls={{}}
      />,
    );
    expect(SERVER_FILTER_NOTE).toBe('Filters run on the server, over the whole stream.');
    expect(html).toContain(SERVER_FILTER_NOTE);
    expect(html).not.toMatch(/newest 500|events read match/);
    expect(html).toContain(
      'Up to 500 matching events on the <code>brightwire</code> tenant stream, newest first.',
    );
    expect(html).toContain('No matching events.');
    expect(html).toContain('Audit stream: brightwire');
    expect(html).toContain(
      'href="/admin?tenant=brightwire&amp;prefix=token.&amp;actor=human%3Acasey*"',
    );
    expect(html).toContain('<option value="brightwire" selected="">brightwire</option>');
  });

  it('no server note without an actor, subject or date filter', () => {
    expect(renderToStaticMarkup(<HubAdminView model={model({})} serviceUrls={{}} />)).not.toContain(
      SERVER_FILTER_NOTE,
    );
  });

  it('names ignored filter values', () => {
    const html = renderToStaticMarkup(
      <HubAdminView
        model={model({ filterErrors: ['The tenant was ignored: it is not a tenant name.'] })}
        serviceUrls={{}}
      />,
    );
    expect(html).toContain('The tenant was ignored');
  });
});
