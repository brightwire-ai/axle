/** Control API fixture responses for the hub pages (shapes from services/control-api/openapi.yaml, HP03). */

export const NOW = Date.parse('2026-10-06T12:00:00Z');

export const FLEET_STATUS = {
  generatedAt: '2026-10-06T12:00:00Z',
  pins: { sha: 'abc', chart: '0.5.0' },
  tenants: [
    {
      slug: 'tenant-a-energy',
      profile: 'standard',
      status: 'active',
      pack: { name: 'spoke', version: '0.3.1', desired: '0.3.1', pin: '0.3.2', drift: true },
      chart: { version: '0.5.0', pin: '0.5.0', drift: false },
      openclawVersion: '2026.9.1',
      sidecarVersion: '1.2.0',
      telemetry: {
        reportedAt: '2026-10-06T11:58:00Z',
        ageSeconds: 120,
        health: 'healthy',
        drift: false,
        expectedDrift: true,
        driftLayers: ['skills'],
      },
      argo: {
        count: 2,
        sync: 'OutOfSync',
        health: 'Degraded',
        error: 'hook job failed',
        applications: [],
      },
    },
  ],
  hub: [
    {
      component: 'control-api',
      argo: { name: 'axle-control-api', sync: 'Synced', health: 'Healthy' },
      probe: null,
    },
    {
      component: 'llm-proxy',
      argo: { name: 'llm-proxy', sync: 'Synced', health: 'Healthy' },
      probe: { ok: false, ready: false, version: '1.80' },
    },
  ],
  unavailable: {},
};

export const FLEET_SPEND = {
  since: '2026-10-05T12:00:00Z',
  until: '2026-10-06T12:00:00Z',
  window: '24h',
  truncated: false,
  tenants: [
    {
      slug: 'brightwire',
      spendUsd: 41.5,
      requests: 900,
      tokens: 1_000_000,
      byKey: {
        'tenant-example': { spendUsd: 40, requests: 850 },
        'tenant-example-chat': { spendUsd: 1.5, requests: 50 },
      },
      byModel: {
        'kimi-k3': { spendUsd: 30, requests: 600 },
        'claude-opus': { spendUsd: 11.5, requests: 300 },
      },
      byPersona: {
        unattributed: { spendUsd: 39, requests: 860 },
        santiago: { spendUsd: 2.5, requests: 40 },
      },
      budget: {
        monthlyUsd: 1000,
        source: 'fleet',
        alertPercent: 80,
        softAlertUsd: 800,
        softAlert: true,
        hardStop: false,
        budgetDuration: '30d',
        team: {
          teamId: 't1',
          maxBudget: 1000,
          spend: 850,
          budgetDuration: '30d',
          budgetResetAt: '2026-10-31T00:00:00Z',
        },
        keys: [],
      },
    },
    {
      slug: 'tenant-a-energy',
      spendUsd: 5,
      requests: 20,
      tokens: 1000,
      byKey: {},
      byModel: {},
      byPersona: {},
      budget: {
        monthlyUsd: 100,
        source: 'fleet',
        alertPercent: 80,
        softAlertUsd: 80,
        softAlert: true,
        hardStop: true,
        budgetDuration: '30d',
        team: {
          teamId: 't2',
          maxBudget: 100,
          spend: 101,
          budgetDuration: '30d',
          budgetResetAt: null,
        },
        keys: [],
      },
    },
  ],
  groups: [],
  unavailable: {},
};

export const LLM_KEYS = {
  generatedAt: '2026-10-06T12:00:00Z',
  count: 4,
  keys: [
    {
      alias: 'hub-agents',
      tenant: 'hub',
      teamId: null,
      maxBudget: 2000,
      spend: 120,
      budgetDuration: '30d',
      budgetResetAt: null,
      models: [],
      blocked: false,
      expires: null,
    },
    {
      alias: 'reviewer',
      tenant: 'hub',
      teamId: null,
      maxBudget: 50,
      spend: 3,
      budgetDuration: '30d',
      budgetResetAt: null,
      models: [],
      blocked: false,
      expires: null,
    },
    {
      alias: 'runner-1a2b3c4d',
      tenant: 'hub',
      teamId: null,
      maxBudget: 5,
      spend: 1.25,
      budgetDuration: null,
      budgetResetAt: null,
      models: [],
      blocked: false,
      expires: null,
    },
    {
      alias: 'runner-5e6f7a8b',
      tenant: 'hub',
      teamId: null,
      maxBudget: 5,
      spend: 0.75,
      budgetDuration: null,
      budgetResetAt: null,
      models: [],
      blocked: false,
      expires: null,
    },
    {
      alias: 'tenant-example',
      tenant: 'brightwire',
      teamId: 't1',
      maxBudget: 1000,
      spend: 850,
      budgetDuration: '30d',
      budgetResetAt: null,
      models: [],
      blocked: false,
      expires: null,
    },
  ],
};

export const FLEET_PROJECTS = {
  generatedAt: '2026-10-06T12:00:00Z',
  tenants: [
    {
      slug: 'brightwire',
      mode: 'auto',
      sweptAt: '2026-10-06T11:00:00Z',
      runnersInFlight: 1,
      boards: [
        {
          tenant: 'brightwire',
          boardId: '1874',
          boardName: 'Hub Pulse implementation',
          phase: 'P1',
          status: 'active',
          cards: 9,
          byList: { Backlog: 4, 'Human Review': 2, Done: 3 },
          waitingOnHuman: 2,
          oldestWaitingHours: 30,
          stalled: 1,
          findings: 2,
          overEstimate: true,
          overCap: false,
          estimateUsd: 100,
          capUsd: 150,
          windowSpendUsd: 120,
          runnersInFlight: 1,
        },
      ],
    },
    { slug: 'tenant-a-energy', boards: [], unavailable: 'sweep not enabled' },
  ],
  unavailable: {},
};

export const REQUESTS = [
  {
    id: 'req-new-0001',
    slug: 'brightwire',
    kind: 'budget',
    summary: 'Raise budget',
    status: 'needs-human',
    createdAt: '2026-10-06T10:00:00Z',
    payload: { monthlyUsd: 2000 },
  },
  {
    id: 'req-old-0002',
    slug: 'tenant-a-energy',
    kind: 'site-publish',
    summary: 'Publish homepage',
    status: 'needs-human',
    createdAt: '2026-10-04T12:00:00Z',
    payload: {
      sha: '0123456789abcdef',
      devUrl: 'https://dev.tenant-a-energy.example/',
      cardUrl: 'javascript:alert(1)',
    },
  },
  {
    id: 'tkt-open-0003',
    slug: 'tenant-d',
    kind: 'support',
    summary: 'SECRET TICKET BODY',
    status: 'open',
    createdAt: '2026-10-03T12:00:00Z',
    payload: { category: 'access', severity: 'warning' },
  },
  {
    id: 'tkt-done-0004',
    slug: 'brightwire',
    kind: 'support',
    summary: 'SECRET TICKET BODY',
    status: 'applied',
    createdAt: '2026-10-01T12:00:00Z',
    updatedAt: '2026-10-05T12:00:00Z',
    payload: { category: 'skill-bug', severity: 'info' },
  },
  {
    id: 'tkt-old-0005',
    slug: 'brightwire',
    kind: 'support',
    summary: 'SECRET TICKET BODY',
    status: 'rejected',
    createdAt: '2026-09-01T12:00:00Z',
    updatedAt: '2026-09-02T12:00:00Z',
    payload: { category: 'health' },
  },
];

export const REVIEWS = [
  {
    id: 'rv1',
    slug: 'hub',
    repo: 'example-org/example-repo',
    prNumber: 1,
    prUrl: 'https://github.com/example-org/example-repo/pull/1',
    routine: false,
    status: 'pending',
    createdAt: '2026-10-06T09:00:00Z',
  },
];

export const RUNNERS = [
  {
    id: 'run-running-1',
    slug: 'hub',
    repo: 'example-org/example-repo',
    status: 'running',
    createdAt: '2026-10-06T11:00:00Z',
    pr: null,
  },
  {
    id: 'run-failed-2',
    slug: 'hub',
    repo: 'your-org/fleet-repo',
    status: 'failed',
    createdAt: '2026-10-05T11:00:00Z',
    completedAt: '2026-10-05T11:30:00Z',
    pr: { url: 'https://github.com/your-org/fleet-repo/pull/9', number: 9 },
  },
  {
    id: 'run-ok-3',
    slug: 'hub',
    repo: 'example-org/example-repo',
    status: 'succeeded',
    createdAt: '2026-10-05T11:00:00Z',
  },
  {
    id: 'run-oldfail-4',
    slug: 'hub',
    repo: 'example-org/example-repo',
    status: 'failed',
    createdAt: '2026-09-01T11:00:00Z',
    completedAt: '2026-09-01T12:00:00Z',
  },
];

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** fetch stub: first matching path prefix wins; unmatched paths 404. */
export function stubFetch(routes: [string, () => Response][]) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const path = new URL(url).pathname + new URL(url).search;
    calls.push(path);
    const hit = routes.find(([p]) => path === p || path.startsWith(p));
    return hit ? hit[1]() : json({ error: 'not found' }, 404);
  }) as unknown as typeof fetch;
  return {
    fetchImpl,
    calls,
    opts: { baseUrl: 'http://control-api:8080', token: 'axh_pulse_test', fetchImpl },
  };
}

/**
 * HP19 trends: the 30 d default answer (daily aggregates, 2026-09-07..2026-10-06) and its `shape=rows`. Per day:
 * brightwire $20, tenant-a-energy $5, tenant-c $15, hub-agents $6 kimi-k3 + $4 glm-5.3, reviewer $1.
 */
export const FLEET_SPEND_30D = {
  since: '2026-09-07T00:00:00.000Z',
  until: '2026-10-06T12:00:00.000Z',
  window: '30d',
  source: 'aggregate',
  dateRange: { start: '2026-09-07', end: '2026-10-06' },
  truncated: false,
  generatedAt: '2026-10-06T12:00:00.000Z',
  tenants: [
    {
      slug: 'brightwire',
      spendUsd: 600,
      byKey: {},
      byModel: {},
      byPersona: {},
      budget: {
        monthlyUsd: 1000,
        source: 'fleet',
        alertPercent: 80,
        softAlertUsd: 800,
        softAlert: false,
        hardStop: false,
        keyCapped: [],
        budgetUnknown: null,
        team: {
          maxBudget: 1000,
          spend: 400,
          budgetDuration: '30d',
          budgetResetAt: '2026-10-31T00:00:00Z',
        },
        keys: [],
      },
    },
    {
      slug: 'tenant-a-energy',
      spendUsd: 150,
      byKey: {},
      byModel: {},
      byPersona: {},
      budget: {
        monthlyUsd: 100,
        source: 'fleet',
        alertPercent: 80,
        softAlertUsd: 80,
        softAlert: false,
        hardStop: false,
        keyCapped: [],
        budgetUnknown: null,
        team: null,
        keys: [],
      },
    },
    {
      slug: 'tenant-c',
      spendUsd: 450,
      byKey: {},
      byModel: {},
      byPersona: {},
      budget: {
        monthlyUsd: null,
        source: null,
        alertPercent: 80,
        softAlertUsd: null,
        softAlert: null,
        hardStop: false,
        keyCapped: [],
        budgetUnknown: null,
        team: { maxBudget: 50, spend: 90, budgetDuration: '30d', budgetResetAt: null },
        keys: [],
      },
    },
    { slug: 'tenant-b', spendUsd: 0, byKey: {}, byModel: {}, byPersona: {}, budget: null },
    {
      slug: 'hub',
      spendUsd: 330,
      byKey: {},
      byModel: {},
      byPersona: {},
      budget: {
        monthlyUsd: 2000,
        source: 'fleet',
        alertPercent: 80,
        softAlertUsd: 1600,
        softAlert: false,
        hardStop: false,
        keyCapped: [],
        budgetUnknown: null,
        team: { maxBudget: 2000, spend: 330, budgetDuration: '30d', budgetResetAt: null },
        keys: [
          {
            alias: 'hub-agents',
            maxBudget: 300,
            spend: 280,
            budgetDuration: '30d',
            budgetResetAt: '2026-10-20T00:00:00Z',
          },
          {
            alias: 'reviewer',
            maxBudget: 50,
            spend: 30,
            budgetDuration: '30d',
            budgetResetAt: null,
          },
        ],
      },
    },
  ],
  groups: [],
  unavailable: {},
  notes: { persona: 'LiteLLM daily aggregates carry no end_user; persona is unattributed' },
};

/** `shape=rows` for FLEET_SPEND_30D (control-api FLEET_SPEND_COLUMNS). `persona` names a persona on hub-agents kimi-k3 rows. */
export function spendRows30d(persona?: string) {
  const rows: Record<string, unknown>[] = [];
  const base = Date.parse('2026-09-07T00:00:00Z');
  const row = (
    tenant: string,
    day: string,
    key: string,
    model: string,
    usd: number,
    who = 'unattributed',
  ) => ({
    tenant,
    day,
    key_alias: key,
    model,
    persona: who,
    spend_usd: usd,
    requests: Math.round(usd * 10),
    tokens: usd * 1000,
    budget_usd: null,
    budget_duration: null,
    soft_alert_pct: null,
    hard_stop: false,
    snapshot_at: '2026-10-06T12:00:00.000Z',
  });
  for (let i = 0; i < 30; i++) {
    const day = new Date(base + i * 86_400_000).toISOString().slice(0, 10);
    rows.push(row('brightwire', day, 'tenant-example', 'claude-opus', 20));
    rows.push(row('tenant-a-energy', day, 'tenant-tenant-a-energy', 'kimi-k3', 5));
    rows.push(row('tenant-c', day, 'tenant-tenant-c', 'glm-5.3', 15));
    rows.push(row('hub', day, 'hub-agents', 'kimi-k3', 6, persona ?? 'unattributed'));
    rows.push(row('hub', day, 'hub-agents', 'glm-5.3', 4));
    rows.push(row('hub', day, 'reviewer', 'claude-opus', 1));
  }
  return rows;
}
