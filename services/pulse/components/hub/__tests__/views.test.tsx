import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ControlApiRequest } from '@/lib/control-api-types';
import {
  FLEET_PROJECTS,
  FLEET_SPEND,
  FLEET_STATUS,
  LLM_KEYS,
  NOW,
  REQUESTS,
  REVIEWS,
  RUNNERS,
} from '@/lib/hub/__tests__/fixtures';
import type { FleetStatus } from '@/lib/hub/fleet';
import type { FleetProjects } from '@/lib/hub/projects';
import { type QueueModel, ticketRows } from '@/lib/hub/queue';
import { type FleetSpend, hubKeyRows, type SpendModel } from '@/lib/hub/spend';
import type { ModelAuthTenant } from '@/lib/model-auth';
import { FLEET_COLUMNS, FleetView, HUB_COLUMNS } from '../fleet-view';
import { BOARD_LINKS_NOT_SET, PROJECT_COLUMNS, ProjectsView } from '../projects-view';
import {
  BREAKGLASS_COLUMNS,
  decisionGate,
  QUEUE_SIGN_IN,
  QueueView,
  REAUTH_DECISION_HINT,
  REQUEST_COLUMNS,
  REVIEW_COLUMNS,
  RUNNER_COLUMNS,
  TICKET_COLUMNS,
  VIEWER_DECISION_HINT,
} from '../queue-view';
import {
  BUDGET_COLUMNS,
  HUB_KEY_COLUMNS,
  KEY_COLUMNS,
  MODEL_COLUMNS,
  PERSONA_COLUMNS,
  SpendView,
} from '../spend-view';

const SCOPE_NOTICE = 'Not available: the Pulse token lacks `fleet:read`.';
const denied = { ok: false as const, status: 403, notice: SCOPE_NOTICE };

/** Column headers of the table whose caption is `caption`. */
function columnsOf(html: string, caption: string): string[] {
  const table = html
    .split('<table')
    .find((t) => t.includes(`<caption`) && t.includes(`>${caption}</caption>`));
  if (!table) throw new Error(`no table captioned ${caption}`);
  const head = table.slice(table.indexOf('<thead'), table.indexOf('</thead>'));
  return [...head.matchAll(/<th scope="col"[^>]*>([^<]*)<\/th>/g)].map((m) => m[1]);
}

describe('Fleet view', () => {
  const html = renderToStaticMarkup(
    <FleetView model={{ source: 'status', status: FLEET_STATUS as FleetStatus }} />,
  );
  it('shows the hub components strip above the tenant table with every column', () => {
    expect(columnsOf(html, 'Hub components')).toEqual(HUB_COLUMNS);
    expect(columnsOf(html, 'Tenants')).toEqual(FLEET_COLUMNS);
    expect(html.indexOf('Hub components')).toBeLessThan(html.indexOf('>Tenants<'));
  });
  it('states pins, drift, Argo and probe as text', () => {
    expect(html).toContain('0.3.1 <span class="text-brand-ink-soft">/ pin 0.3.2</span>');
    expect(html).toContain('Differs from pin');
    expect(html).toContain('Detected (skills)');
    expect(html).toContain('OutOfSync');
    expect(html).toContain('hook job failed');
    expect(html).toContain('Failing');
    expect(html).toContain('2 min');
    expect(html).toMatch(
      /<th scope="row"[^>]*><a [^>]*href="\/fleet\/tenant-a-energy"[^>]*>tenant-a-energy<\/a>/,
    );
  });
  it('falls back to the basic table with the scope notice', () => {
    const basic = renderToStaticMarkup(
      <FleetView
        model={{
          source: 'basic',
          notice: SCOPE_NOTICE,
          rows: [
            {
              slug: 'canary',
              name: 'Canary',
              profile: 'standard',
              packVersion: '0.2',
              health: 'ok',
              drift: false,
              reportedAt: null,
            },
          ],
        }}
      />,
    );
    expect(basic).toContain('`fleet:read`');
    expect(columnsOf(basic, 'Tenants (basic view)')).toEqual([
      'Tenant',
      'Profile',
      'Pack',
      'Health',
      'Drift',
      'Last report',
    ]);
  });
});

describe('Spend view', () => {
  const model = {
    window: '7d' as const,
    spend: { ok: true as const, data: FLEET_SPEND as unknown as FleetSpend },
    hubKeys: { ok: true as const, data: hubKeyRows(LLM_KEYS.keys) },
  };
  const html = renderToStaticMarkup(<SpendView model={model} />);
  const series = {
    ok: true as const,
    data: [
      {
        tenant: 'brightwire',
        day: '2026-10-05',
        keyAlias: 'tenant-example',
        model: 'kimi-k3',
        persona: 'unattributed',
        spendUsd: 20,
        requests: 4,
      },
      {
        tenant: 'brightwire',
        day: '2026-10-06',
        keyAlias: 'tenant-example',
        model: 'kimi-k3',
        persona: 'unattributed',
        spendUsd: 21.5,
        requests: 5,
      },
      {
        tenant: 'hub',
        day: '2026-10-05',
        keyAlias: 'hub-agents',
        model: 'default',
        persona: 'carlos',
        spendUsd: 12,
        requests: 2,
      },
      {
        tenant: 'hub',
        day: '2026-10-06',
        keyAlias: 'hub-agents',
        model: 'grok-4.5',
        persona: 'carlos',
        spendUsd: 4,
        requests: 1,
      },
    ],
  };
  const rich = {
    ...model,
    spend: {
      ok: true as const,
      data: {
        ...FLEET_SPEND,
        since: '2026-10-05T00:00:00.000Z',
        until: '2026-10-06T12:00:00.000Z',
        tenants: [
          ...FLEET_SPEND.tenants,
          {
            slug: 'hub',
            spendUsd: 16,
            requests: 3,
            byKey: { 'hub-agents': { spendUsd: 16, requests: 3 } },
            byModel: {},
            byPersona: {},
            budget: {
              monthlyUsd: 3000,
              alertPercent: 80,
              team: {
                maxBudget: 3000,
                spend: 200,
                budgetDuration: '30d',
                budgetResetAt: '2026-11-01T00:00:00.000Z',
              },
              keys: [],
            },
          },
        ],
        groups: [
          {
            tenant: 'hub',
            keyAlias: 'hub-agents',
            model: 'default',
            persona: 'carlos',
            spendUsd: 12,
            requests: 2,
          },
          {
            tenant: 'hub',
            keyAlias: 'hub-agents',
            model: 'grok-4.5',
            persona: 'carlos',
            spendUsd: 4,
            requests: 1,
          },
        ],
      },
    },
    hubKeys: {
      ok: true as const,
      data: hubKeyRows([
        { ...LLM_KEYS.keys[0], maxBudget: 3000, spend: 180, budgetDuration: '30d' },
        ...LLM_KEYS.keys.slice(1),
      ]),
    },
    series,
  };
  /** Model sign-ins for the subscription waterfall: Brightwire's SuperGrok in billing cooldown, the hub on ChatGPT. */
  const MODEL_AUTH: Record<string, ModelAuthTenant> = {
    brightwire: {
      slug: 'brightwire',
      reportedAt: '2026-10-06T12:00:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'xai',
              status: 'ok',
              health: { cooldownUntil: Date.now() + 3_600_000, disabledReason: 'billing' },
              usage: {
                plan: 'SuperGrok',
                windows: [
                  { label: '5h', usedPercent: 96, resetAt: Date.parse('2026-10-06T17:00:00Z') },
                ],
              },
            },
          ],
        },
      ],
    },
    hub: {
      slug: 'hub',
      reportedAt: '2026-10-06T12:00:00Z',
      stale: false,
      agents: [
        {
          agentId: 'main',
          providers: [
            {
              provider: 'openai',
              status: 'ok',
              usage: {
                plan: 'plus',
                windows: [
                  { label: 'Week', usedPercent: 12, resetAt: Date.parse('2026-10-12T00:00:00Z') },
                ],
              },
            },
          ],
        },
      ],
    },
  };
  it('has every table and column', () => {
    expect(columnsOf(html, 'Spend vs budget (7d window)')).toEqual(BUDGET_COLUMNS);
    expect(columnsOf(html, 'Spend by model')).toEqual(MODEL_COLUMNS);
    expect(columnsOf(html, 'Spend by key')).toEqual(KEY_COLUMNS);
    expect(columnsOf(html, 'Spend by persona')).toEqual(PERSONA_COLUMNS);
    expect(columnsOf(html, 'Hub keys')).toEqual(HUB_KEY_COLUMNS);
  });
  it('shows the attribution caveat and unattributed rows explicitly', () => {
    expect(html).toContain('Attribution caveat');
    expect(html).toContain('<code>agent:unknown</code>');
    expect(html).toContain('unattributed (no agent tag, including end_user agent:unknown)');
  });
  it('shows soft-alert and hard-stop markers and the LiteLLM team cap in text', () => {
    expect(html).toContain('Soft alert reached');
    expect(html).toContain('Hard stop: the team is over its cap, LiteLLM refuses its calls');
    expect(html).toContain('$800.00 (80%)');
    expect(html).toContain('$850.00 of $1000.00 (85%)');
    expect(html).toContain('runner-* (per-run keys)');
    expect(html).toContain('aria-current="page"');
  });
  it('draws the fleet and hub cost sections from the day series without dropping the tables', () => {
    const charts = renderToStaticMarkup(
      <SpendView model={rich as SpendModel} modelAuth={MODEL_AUTH} />,
    );
    expect(charts).toContain('Fleet costs');
    expect(charts).toContain('Hub costs');
    expect(charts).toContain('Fleet spend per day');
    expect(charts).toContain('hub-agents spend per day');
    expect(charts).toContain('Default fallback share');
    expect(charts).toContain('Burn rate and projected cap date');
    expect(charts).toContain('$180.00 of $3000.00');
    expect(charts).toContain('own 30d cap');
    expect(charts).not.toContain('sk-');
    expect(columnsOf(charts, 'Spend vs budget (7d window)')).toEqual(BUDGET_COLUMNS);
    expect(columnsOf(charts, 'Hub keys')).toEqual(HUB_KEY_COLUMNS);
  });
  it('labels the dollars as the LiteLLM key and shows the subscription waterfall beside them', () => {
    const charts = renderToStaticMarkup(
      <SpendView model={rich as SpendModel} modelAuth={MODEL_AUTH} />,
    );
    expect(charts).toContain('Every dollar on this page is the LiteLLM key');
    expect(charts).toContain('xAI subscription first, then the OpenAI subscription');
    expect(charts).toContain('Tool loops, subagents, compaction, and embeddings stay on the proxy');
    expect(charts).toContain('Subscriptions · percent of quota, not dollars');
    expect(charts).toContain('Subscription waterfall (chat chain)');
    expect(charts).toContain('SuperGrok');
    expect(charts).toContain('cooldown');
    expect(charts).toContain('5h 96% used');
    expect(charts).toContain('ChatGPT (OpenAI)');
    expect(charts).toContain('next hop in the chat chain');
    expect(charts).not.toContain('the proxy serves');
  });
  it('renders the scope notice per section on 403', () => {
    const denied403 = renderToStaticMarkup(
      <SpendView model={{ window: '24h', spend: denied, hubKeys: denied }} />,
    );
    expect(denied403).toContain(SCOPE_NOTICE);
    expect(denied403).toContain('Attribution caveat');
    expect(denied403).not.toContain('<table');
  });
});

describe('Queue view', () => {
  const needs = (REQUESTS as ControlApiRequest[])
    .filter((r) => r.status === 'needs-human')
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    .sort((a, b) => Date.parse(a.createdAt!) - Date.parse(b.createdAt!));
  const model: QueueModel = {
    now: NOW,
    needsHuman: { ok: true, data: needs },
    tickets: { ok: true, data: ticketRows(REQUESTS as ControlApiRequest[], NOW) },
    reviews: { ok: true, data: REVIEWS },
    runners: { ok: true, data: RUNNERS.slice(0, 2) },
    breakglass: {
      ok: true,
      data: [
        {
          id: 'g1',
          slug: 'brightwire',
          status: 'active',
          requester: 'casey@example.test',
          ticket: 'INC-1',
          grantedAt: '2026-10-06T11:00:00Z',
          expiresAt: '2026-10-06T11:15:00Z',
        },
      ],
    },
  };
  it('waiting view: every table, oldest Needs Admin (wire needs-human) first, safe links, disabled decision', () => {
    const html = renderToStaticMarkup(<QueueView model={model} view="waiting" />);
    expect(columnsOf(html, 'Requests in Needs Admin, oldest first')).toEqual(REQUEST_COLUMNS);
    expect(columnsOf(html, 'Open reviews')).toEqual(REVIEW_COLUMNS);
    expect(columnsOf(html, 'Runners in flight, and failed in the last 7 days')).toEqual(
      RUNNER_COLUMNS,
    );
    expect(columnsOf(html, 'Open break-glass windows')).toEqual(BREAKGLASS_COLUMNS);
    expect(html.indexOf('req-old-')).toBeLessThan(html.indexOf('req-new-'));
    expect(html).toContain('sha <code>01234567</code>');
    expect(html).toContain('href="https://dev.tenant-a-energy.example/"');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('disabled');
    expect(html).toContain(VIEWER_DECISION_HINT);
    expect(html).toContain('2 d');
  });
  it('decision buttons: disabled for a viewer, sign-in link for an expired admin, live for an admin', () => {
    const rowOf = (html: string, id: string) =>
      html.slice(
        html.indexOf(`data-request="${id}"`),
        html.indexOf('</tr>', html.indexOf(`data-request="${id}"`)),
      );
    const viewer = renderToStaticMarkup(
      <QueueView
        model={model}
        view="waiting"
        gate={decisionGate({ admin: false, humanState: 'none' })}
      />,
    );
    const vRow = rowOf(viewer, 'req-old-0002');
    expect(vRow.match(/<button[^>]*\sdisabled=""/g)).toHaveLength(2);
    expect(vRow).toContain(VIEWER_DECISION_HINT);
    expect(vRow).not.toContain('Sign in again');
    for (const state of ['reauth', 'none'] as const) {
      const expired = rowOf(
        renderToStaticMarkup(
          <QueueView
            model={model}
            view="waiting"
            gate={decisionGate({ admin: true, humanState: state })}
          />,
        ),
        'req-old-0002',
      );
      expect(expired.match(/<button[^>]*\sdisabled=""/g)).toHaveLength(2);
      expect(expired).toContain(REAUTH_DECISION_HINT);
      expect(expired).toContain(`href="${QUEUE_SIGN_IN.replace(/&/g, '&amp;')}"`);
    }
    const admin = rowOf(
      renderToStaticMarkup(
        <QueueView
          model={model}
          view="waiting"
          gate={decisionGate({ admin: true, humanState: 'active' })}
        />,
      ),
      'req-old-0002',
    );
    expect(admin).toContain('>Approve</button>');
    expect(admin).toContain('>Reject</button>');
    expect(admin).not.toMatch(/<button[^>]*\sdisabled=""/);
    expect(decisionGate({ admin: true, humanState: 'active' })).toEqual({ enabled: true });
  });
  it('tickets view: metrics strip and metadata only; Support link shown for hub admins only', () => {
    const html = renderToStaticMarkup(<QueueView model={model} view="tickets" />);
    expect(columnsOf(html, 'Support tickets (spoke to hub), oldest first')).toEqual(TICKET_COLUMNS);
    for (const label of ['Open', 'Oldest open', 'Opened in 7 d', 'Closed in 7 d'])
      expect(html).toContain(`>${label}<`);
    expect(html).toContain('>access<');
    expect(html).not.toContain('SECRET TICKET BODY');
    expect(html).not.toContain('Open full Support page');

    const adminTickets = renderToStaticMarkup(
      <QueueView
        model={model}
        view="tickets"
        gate={decisionGate({ admin: true, humanState: 'active' })}
        hubAdmin
      />,
    );
    expect(adminTickets).toContain('href="/support"');
    expect(adminTickets).toContain('Open full Support page');
    const withNeedsAdmin = renderToStaticMarkup(
      <QueueView
        model={{
          ...model,
          tickets: {
            ok: true,
            data: ticketRows(
              [
                ...(REQUESTS as ControlApiRequest[]),
                {
                  id: 'tkt-nh-9999',
                  slug: 'tenant-d',
                  kind: 'support',
                  status: 'needs-human',
                  summary: 'SECRET TICKET BODY',
                  payload: { category: 'access', severity: 'high' },
                  createdAt: '2026-10-05T12:00:00Z',
                },
              ],
              NOW,
            ),
          },
        }}
        view="tickets"
      />,
    );
    expect(withNeedsAdmin).toContain('>Needs Admin<');
    expect(withNeedsAdmin).not.toContain('>needs-human<');
    expect(withNeedsAdmin).not.toContain('SECRET TICKET BODY');
  });
  it('renders scope notices instead of tables when refused', () => {
    const html = renderToStaticMarkup(
      <QueueView
        view="waiting"
        model={{
          now: NOW,
          needsHuman: denied,
          tickets: denied,
          reviews: denied,
          runners: denied,
          breakglass: denied,
        }}
      />,
    );
    // The plain notice once per section; the scope name only in the title attribute and the details (HP18).
    expect(
      html.match(/Not available yet: Pulse needs access to fleet data \(ask the hub admin\)\./g),
    ).toHaveLength(4);
    expect(html.match(/<details/g)).toHaveLength(4);
    expect(html).not.toContain('<table');
  });
});

describe('Projects view', () => {
  it('has every column, flags in text, partial tenants named, no card titles', () => {
    const html = renderToStaticMarkup(
      <ProjectsView model={{ ok: true, data: FLEET_PROJECTS as FleetProjects }} />,
    );
    expect(columnsOf(html, 'Projects by tenant and board')).toEqual(PROJECT_COLUMNS);
    expect(html).toContain('Human Review: 2');
    expect(html).toContain('1 stalled');
    expect(html).toContain('Over ($120.00 of $100.00)');
    expect(html).toContain('30 h');
    expect(html).toContain('tenant-a-energy: sweep not enabled');
  });
  it('links each board name to the tenant boards when the boards template is set', () => {
    const html = renderToStaticMarkup(
      <ProjectsView
        model={{ ok: true, data: FLEET_PROJECTS as FleetProjects }}
        tenantLinks={{ boards: 'https://{slug}-boards.axle.example' }}
      />,
    );
    expect(html).toMatch(
      /href="https:\/\/brightwire-boards\.axle\.example\/boards\/1874"[^>]*>Hub Pulse implementation<\/a>/,
    );
    expect(html).not.toContain(BOARD_LINKS_NOT_SET);
  });
  it('keeps board names as text and says why without a boards template', () => {
    const html = renderToStaticMarkup(
      <ProjectsView
        model={{ ok: true, data: FLEET_PROJECTS as FleetProjects }}
        tenantLinks={{ pulse: 'https://{slug}-pulse.axle.example' }}
      />,
    );
    expect(html).not.toContain('/boards/1874');
    expect(html).toContain(BOARD_LINKS_NOT_SET);
  });
  it('renders the scope notice on 403', () => {
    expect(renderToStaticMarkup(<ProjectsView model={denied} />)).toContain('lacks `fleet:read`');
  });
});
