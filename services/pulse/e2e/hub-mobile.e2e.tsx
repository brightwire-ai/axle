/**
 * Hub mobile layout check (HP18 follow-up): renders the hub views from the unit-test fixtures to static HTML with the
 * compiled app/globals.css, opens them in a real Chromium at 375x812 and 768x1024, asserts the layout and saves
 * screenshots. Nothing here ships: no route, no dependency; playwright-core is resolved from outside the package.
 *
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core [HUB_MOBILE_OUT=/tmp/hub-mobile] \
 *     npm run test:mobile
 *
 * playwright-core must match an installed Chromium (`~/Library/Caches/ms-playwright`); 1.58.x uses chromium-1208.
 * Without PLAYWRIGHT_CORE the suite is skipped.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tailwind from '@tailwindcss/postcss';
import postcss from 'postcss';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: () => {} }),
  usePathname: () => '/',
}));

import { HubAdminView } from '@/components/hub/admin-view';
import { DiagnosticControl } from '@/components/hub/diagnostic-control';
import { FleetView } from '@/components/hub/fleet-view';
import { HubHeader } from '@/components/hub/hub-ui';
import { ModelAuthView, modelAuthGate } from '@/components/hub/model-auth-view';
import { ProjectsView } from '@/components/hub/projects-view';
import { QueueView } from '@/components/hub/queue-view';
import { SpendSectionTabs, SpendTrendsView } from '@/components/hub/spend-trends-view';
import { SpendView } from '@/components/hub/spend-view';
import { TenantDetailView } from '@/components/hub/tenant-detail-view';
import { TodayView } from '@/components/hub/today-view';
import { BrandStyle } from '@/lib/brand';
import { DEFAULT_BRAND } from '@/lib/brand/types';
import {
  ADMIN_AUDIT,
  ADMIN_RELEASES,
  ADMIN_TENANTS,
  ARGO_APPS,
  BREAKGLASS_BW,
  HUB_PODS,
  PIN_REQUESTS,
  PLATFORM_PODS,
} from '@/lib/hub/__tests__/admin-fixtures';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_SPEND_30D,
  FLEET_STATUS,
  json,
  LLM_KEYS,
  NOW,
  REQUESTS,
  REVIEWS,
  RUNNERS,
  spendRows30d,
  stubFetch,
} from '@/lib/hub/__tests__/fixtures';
import { STATUS_WITH_BW, TENANT_ROUTES } from '@/lib/hub/__tests__/tenant-fixtures';
import { loadHubAdmin } from '@/lib/hub/admin';
import { diagnosticGate } from '@/lib/hub/diagnostic-gate';
import { loadFleet } from '@/lib/hub/fleet';
import { loadProjects } from '@/lib/hub/projects';
import { loadQueue } from '@/lib/hub/queue';
import { loadSpend } from '@/lib/hub/spend';
import { loadSpendTrends, SPEND_ROWS_PATH } from '@/lib/hub/spend-trends';
import { loadTenantDetail } from '@/lib/hub/tenant-detail';
import { loadToday } from '@/lib/hub/today';
import { modelAuthRows } from '@/lib/model-auth';

type Route = [string, () => Response][];

/** Worst-case strings on top of the fixtures: a long slug, an unbroken token and a long URL. */
const LONG_SLUG = 'tenant-d-litigation-support';
// A long unbroken run of letters (not key-shaped, so secret scanners stay quiet) to force the wrap path.
const LONG_TOKEN = 'commerciallitigationcampaign'.repeat(2);
const LONG_REQUEST = {
  id: 'req-long-0009',
  slug: LONG_SLUG,
  kind: 'site-publish',
  status: 'needs-human',
  createdAt: '2026-10-05T12:00:00Z',
  summary: `Publish https://dev.${LONG_SLUG}.example/services/commercial-litigation/very-long-page-name?ref=${LONG_TOKEN}`,
  payload: {
    sha: '0123456789abcdef0123456789abcdef01234567',
    devUrl: `https://dev.${LONG_SLUG}.example/`,
    cardUrl: 'https://planka.example/cards/9000000000000001039',
  },
  application: { pr: { url: 'https://github.com/your-org/fleet-repo/pull/1234', number: 1234 } },
};
const REQUESTS_PLUS = [...REQUESTS, LONG_REQUEST];
const BREAKGLASS_LONG = [
  {
    id: 'bg-9',
    slug: LONG_SLUG,
    status: 'active',
    requester: 'operator.with.a.long.name@tenant-d.example',
    ticket: 'T-9000000000000001039',
    grantedAt: '2026-10-06T10:00:00.000Z',
    expiresAt: '2026-10-06T13:00:00.000Z',
  },
];

const QUEUE_ROUTES = (): Route => [
  [
    '/api/requests?status=needs-human',
    () => json(REQUESTS_PLUS.filter((r) => r.status === 'needs-human')),
  ],
  ['/api/requests?kind=support', () => json(REQUESTS.filter((r) => r.kind === 'support'))],
  ['/api/reviews', () => json(REVIEWS)],
  ['/api/runners', () => json(RUNNERS)],
  [`/api/tenants/${LONG_SLUG}/breakglass`, () => json(BREAKGLASS_LONG)],
  [
    '/api/tenants/example/breakglass',
    () =>
      json([
        {
          id: 'bg1',
          slug: 'brightwire',
          status: 'active',
          requester: 'casey@brightwire.ai',
          ticket: 'T-42',
          grantedAt: '2026-10-06T10:00:00Z',
          expiresAt: '2026-10-06T13:00:00Z',
        },
      ]),
  ],
  ['/api/tenants', () => json([{ slug: 'brightwire' }, { slug: LONG_SLUG }])],
];
const TODAY_ROUTES = (): Route => [
  ['/api/fleet/status', () => json(FLEET_STATUS)],
  [SPEND_ROWS_PATH, () => json(spendRows30d())],
  ['/api/fleet/spend', () => json({ ...FLEET_SPEND, source: 'aggregate' })],
  ['/api/llm/keys', () => json(LLM_KEYS)],
  ['/api/fleet/projects', () => json(FLEET_PROJECTS)],
  ...QUEUE_ROUTES(),
];
const ADMIN_ROUTES = (): Route => [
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

const opts = (routes: Route) => ({ ...stubFetch(routes).opts, now: NOW });
const admin = { admin: true, humanState: 'active' as const };

const page = (title: string, subtitle: string, body: ReactElement) => (
  <div className="space-y-6 py-6">
    <HubHeader title={title} subtitle={subtitle} />
    {body}
  </div>
);

async function views(): Promise<Record<string, ReactElement>> {
  const queue = await loadQueue(opts(QUEUE_ROUTES()));
  const gate = { enabled: true };
  const fleetStatus = {
    ...STATUS_WITH_BW,
    tenants: [...STATUS_WITH_BW.tenants, { ...STATUS_WITH_BW.tenants[0], slug: LONG_SLUG }],
  };
  const tenant = await loadTenantDetail('brightwire', opts(TENANT_ROUTES()));
  if (!tenant.found) throw new Error('tenant fixture not found');
  return {
    today: page(
      'Today',
      'What needs you across the hub.',
      <TodayView model={await loadToday({ ...opts(TODAY_ROUTES()), admin: true })} />,
    ),
    'queue-waiting': page(
      'Queue',
      'What is waiting on a human, oldest first.',
      <QueueView model={queue} view="waiting" gate={gate} />,
    ),
    'queue-tickets': page(
      'Queue',
      'Support tickets.',
      <QueueView model={queue} view="tickets" gate={gate} />,
    ),
    spend: page(
      'Spend',
      'Fleet LLM spend against budgets.',
      <SpendView
        model={
          await loadSpend(
            '24h',
            opts([
              ['/api/fleet/spend', () => json(FLEET_SPEND)],
              ['/api/llm/keys', () => json(LLM_KEYS)],
            ]),
          )
        }
      />,
    ),
    'spend-trends': page(
      'Spend trends',
      'Daily fleet spend, burn rate and projected month end.',
      <>
        <SpendSectionTabs current="trends" />
        <SpendTrendsView
          model={
            await loadSpendTrends(
              opts([
                [SPEND_ROWS_PATH, () => json(spendRows30d())],
                ['/api/fleet/spend', () => json(FLEET_SPEND_30D)],
              ]),
            )
          }
        />
      </>,
    ),
    fleet: page(
      'Fleet',
      'Tenant and hub health.',
      <FleetView
        model={await loadFleet(opts([['/api/fleet/status', () => json(fleetStatus)]]))}
        diagnostic={diagnosticGate(admin)}
      />,
    ),
    projects: page(
      'Projects',
      'Project and process health across the fleet.',
      <ProjectsView
        model={await loadProjects(opts([['/api/fleet/projects', () => json(FLEET_PROJECTS)]]))}
      />,
    ),
    admin: page(
      'Admin',
      'Read-only hub administration.',
      <HubAdminView
        model={await loadHubAdmin('', opts(ADMIN_ROUTES()))}
        serviceUrls={{ argo: 'https://argocd.axle.example' }}
      />,
    ),
    tenant: (
      <div className="space-y-8 py-6">
        <HubHeader title="Brightwire (brightwire)" subtitle="Tenant detail from the Control API." />
        <DiagnosticControl slug="brightwire" gate={diagnosticGate(admin)} />
        <TenantDetailView model={tenant.model} argoBase="https://argocd.axle.example" />
        <ModelAuthView
          rows={{
            ok: true,
            data: modelAuthRows(
              [
                {
                  slug: 'brightwire',
                  reportedAt: '2026-10-06T11:00:00Z',
                  stale: false,
                  agents: [
                    {
                      agentId: 'main',
                      providers: [
                        {
                          provider: 'openai-codex',
                          status: 'ok',
                          expiresAt: NOW + 86_400_000,
                          accountEmail: 'operations.mailbox@brightwire.example',
                        },
                        { provider: 'anthropic', status: 'static' },
                      ],
                    },
                  ],
                },
              ],
              { includeEmail: true, now: NOW },
            ),
          }}
          gate={modelAuthGate(admin)}
          showTenant={false}
          showEmail
        />
      </div>
    ),
  };
}

const OUT = process.env.HUB_MOBILE_OUT || join(tmpdir(), 'hub-mobile');
const PW = process.env.PLAYWRIGHT_CORE;
const SIZES = [
  { w: 375, h: 812 },
  { w: 768, h: 1024 },
];

/** The page shell from app/layout.tsx (sidebar left out: it needs a session). */
function documentHtml(css: string, body: string) {
  return `<!doctype html><html lang="en" class="h-full antialiased"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Material+Symbols+Outlined:opsz,wght,FILL,GRAD@20..48,300..700,0..1,-50..200">
${renderToStaticMarkup(<BrandStyle brand={DEFAULT_BRAND} />)}<style>${css}</style><style>:root { --font-manrope: "Manrope"; }</style></head>
<body class="h-full bg-brand-surface text-brand-ink"><div class="flex h-full min-h-0 flex-col overflow-x-hidden">
<main class="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-8 pb-0 lg:px-8">${body}</main></div></body></html>`;
}

interface Report {
  overflow: number;
  clipped: string[];
  stacked: boolean | null;
  unlabeled: string[];
  buttons: { text: string; h: number; left: number; right: number }[];
  /** Every button, link and disclosure in the hub view smaller than 44x44 px (hit area = border box). */
  small: string[];
  /** Status badges that wrapped past one line and still have a pill shape. */
  pills: string[];
  badges: number;
  tileClip: string[];
}

/** Runs in the page. */
function inspect(): Report {
  const vw = window.innerWidth;
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const scrollParent = (el: Element) => {
    for (let p = el.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if ((o === 'auto' || o === 'scroll') && p.tagName !== 'MAIN') return p;
    }
    return null;
  };
  const desc = (el: Element) =>
    `${el.tagName.toLowerCase()}${el.getAttribute('data-label') ? `[${el.getAttribute('data-label')}]` : ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
  const clipped: string[] = [];
  for (const el of Array.from(document.querySelectorAll('main *'))) {
    if (!visible(el) || scrollParent(el) || el.closest('thead')) continue;
    const r = el.getBoundingClientRect();
    if (r.right > vw + 0.5 || r.left < -0.5)
      clipped.push(`${desc(el)} ${Math.round(r.left)}..${Math.round(r.right)}`);
  }
  const rows = Array.from(document.querySelectorAll('table.hub-stack > tbody > tr'));
  const stacked = rows.length ? rows.every((tr) => getComputedStyle(tr).display === 'block') : null;
  const unlabeled = Array.from(
    document.querySelectorAll('table.hub-stack > tbody > tr > :is(td, th)'),
  )
    .filter((c) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (getComputedStyle(c.closest('tr')!).display !== 'block' || c.hasAttribute('colspan'))
        return false;
      if (!c.hasAttribute('data-label')) return true;
      const before = getComputedStyle(c, '::before');
      return (
        before.display === 'none' ||
        before.content !== `"${c.getAttribute('data-label')}"` ||
        !visible(c)
      );
    })
    .map(desc);
  const buttons = Array.from(document.querySelectorAll('button'))
    .filter((b) => /^(Approve|Reject)$/.test(b.textContent?.trim() ?? ''))
    .map((b) => {
      const r = b.getBoundingClientRect();
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      return { text: b.textContent!.trim(), h: r.height, left: r.left, right: r.right };
    });
  const small = Array.from(document.querySelectorAll('main :is(a[href], button, summary)'))
    .filter(visible)
    .map((el) => {
      const r = el.getBoundingClientRect();
      return r.height < 44 || r.width < 44
        ? `${desc(el)} ${Math.round(r.width)}x${Math.round(r.height)}`
        : null;
    })
    .filter((x): x is string => x !== null);
  const badgeEls = Array.from(document.querySelectorAll('main [data-status-badge]')).filter(
    visible,
  );
  const pills = badgeEls
    .filter((b) => {
      const cs = getComputedStyle(b);
      const lines =
        (b.getBoundingClientRect().height -
          parseFloat(cs.paddingTop) -
          parseFloat(cs.paddingBottom)) /
        parseFloat(cs.lineHeight);
      return lines > 1.5 && parseFloat(cs.borderTopLeftRadius) > 8;
    })
    .map((b) => `${desc(b)} ${Math.round(b.getBoundingClientRect().height)}px tall`);
  const tileClip = Array.from(document.querySelectorAll('[data-tile] *'))
    .filter((el) => {
      const h = el as HTMLElement;
      return (
        visible(h) &&
        ((h.scrollWidth > h.clientWidth + 1 && getComputedStyle(h).overflowX !== 'visible') ||
          h.getBoundingClientRect().right >
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            h.closest('[data-tile]')!.getBoundingClientRect().right + 0.5)
      );
    })
    .map(desc);
  return {
    overflow: document.documentElement.scrollWidth - vw,
    clipped,
    stacked,
    unlabeled,
    buttons,
    small,
    pills,
    badges: badgeEls.length,
    tileClip,
  };
}

type Browser = {
  newContext(o: object): Promise<{
    newPage(): Promise<{
      goto(u: string, o?: object): Promise<unknown>;
      evaluate<T>(f: () => T): Promise<T>;
      screenshot(o: object): Promise<unknown>;
    }>;
    close(): Promise<void>;
  }>;
  close(): Promise<void>;
};

describe.skipIf(!PW)('hub mobile layout', () => {
  let browser: Browser;
  const files: Record<string, string> = {};

  beforeAll(async () => {
    mkdirSync(OUT, { recursive: true });
    const from = join(process.cwd(), 'app/globals.css');
    const css = (
      await postcss([tailwind({ base: process.cwd() })]).process(readFileSync(from, 'utf8'), {
        from,
      })
    ).css;
    for (const [name, el] of Object.entries(await views())) {
      files[name] = join(OUT, `${name}.html`);
      writeFileSync(files[name], documentHtml(css, renderToStaticMarkup(el)));
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const { chromium } = createRequire(import.meta.url)(PW!) as {
      chromium: { launch(o?: object): Promise<Browser> };
    };
    browser = await chromium.launch();
  }, 120_000);
  afterAll(async () => {
    await browser?.close();
  });

  const cases = [
    'today',
    'queue-waiting',
    'queue-tickets',
    'spend',
    'spend-trends',
    'fleet',
    'projects',
    'admin',
    'tenant',
  ].flatMap((v) => SIZES.map((s) => [v, s] as const));
  it.each(cases)(
    '%s at %o',
    async (view, { w, h }) => {
      const ctx = await browser.newContext({
        viewport: { width: w, height: h },
        colorScheme: 'light',
      });
      const p = await ctx.newPage();
      await p.goto(`file://${files[view]}`, { waitUntil: 'networkidle' });
      // Icons are ligatures: wait for the icon font itself, or the icon names render as wide text.
      await p.evaluate(() =>
        Promise.all([
          document.fonts.load('24px "Material Symbols Outlined"', 'info'),
          document.fonts.ready,
        ]).then(() => true),
      );
      const r = await p.evaluate(inspect);
      // Screenshot only: let the page grow instead of scrolling inside <main>, so fullPage captures everything.
      await p.evaluate(() => {
        const s = document.createElement('style');
        s.textContent =
          'html, body, body > div { height: auto !important; } main { overflow-y: visible !important; }';
        document.head.append(s);
      });
      await p.screenshot({ path: join(OUT, `${view}-${w}.png`), fullPage: true });
      await ctx.close();
      expect.soft(r.overflow, 'horizontal page overflow').toBeLessThanOrEqual(0);
      expect.soft(r.clipped, 'content past the viewport edge').toEqual([]);
      if (r.stacked !== null)
        expect.soft(r.stacked, 'stacked cards below md, table at md+').toBe(w < 768);
      expect.soft(r.unlabeled, 'stacked cells without a visible label').toEqual([]);
      for (const b of r.buttons) {
        expect.soft(b.h, `${b.text} height`).toBeGreaterThanOrEqual(44);
        expect.soft(b.left >= 0 && b.right <= w, `${b.text} inside the viewport`).toBe(true);
      }
      if (view === 'queue-waiting') expect.soft(r.buttons.length).toBeGreaterThan(0);
      // Below md every button, link and disclosure is a 44x44 px touch target; md and up keep the desktop density.
      if (w < 768) expect.soft(r.small, 'touch targets under 44x44 px').toEqual([]);
      // A long status badge that wraps must not stay a pill (or must shorten instead of wrapping).
      expect.soft(r.pills, 'wrapped status badges with a pill shape').toEqual([]);
      if (view === 'spend')
        expect.soft(r.badges, 'status badges found on Spend').toBeGreaterThan(0);
      expect.soft(r.tileClip, 'clipped text in Today tiles').toEqual([]);
    },
    60_000,
  );
});
