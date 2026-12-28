/** Control API answers for the tenant detail page (shapes from control-api tenants.js, fleetstatus.js, diagnostics.js, audit.js). */
import { FLEET_PROJECTS, FLEET_SPEND, FLEET_STATUS, json } from './fixtures';

/** Planted strings that must never reach the rendered page. */
export const NEVER_RENDERED = [
  'SECRET TICKET BODY',
  'PRIVATE REASON TEXT',
  'axh_LEAKED_TOKEN_VALUE',
  'nested-secret-value',
  'Hub Pulse implementation',
  'javascript:alert',
];

export const TENANT_RECORD = {
  slug: 'example',
  displayName: 'Brightwire',
  profile: 'standard',
  status: 'active',
  packName: 'spoke',
  packVersion: '0.3.1',
  namespace: 'spoke-example',
  updatedAt: '2026-10-05T08:00:00.000Z',
};

export const STATUS_WITH_BW = {
  ...FLEET_STATUS,
  tenants: [
    ...FLEET_STATUS.tenants,
    {
      slug: 'example',
      profile: 'standard',
      status: 'active',
      pack: { name: 'spoke', version: '0.3.1', desired: '0.3.1', pin: '0.3.2', drift: true },
      chart: { version: '0.5.0', pin: '0.5.0', drift: false },
      telemetry: {
        reportedAt: '2026-10-06T09:00:00Z',
        ageSeconds: 3 * 3600,
        health: 'healthy',
        drift: true,
        expectedDrift: false,
        driftLayers: ['skills', 'config'],
      },
      argo: {
        count: 2,
        sync: 'OutOfSync',
        health: 'Healthy',
        error: 'sync hook failed',
        applications: [
          {
            name: 'spoke-example',
            project: 'spokes',
            namespace: 'spoke-example',
            sync: 'OutOfSync',
            health: 'Healthy',
            revision: '0123456789abcdef0123',
            operation: { phase: 'Failed' },
            error: 'sync hook failed',
          },
          {
            name: 'spoke-example-site',
            project: 'spokes',
            namespace: 'spoke-example',
            sync: 'Synced',
            health: 'Healthy',
            revision: null,
            operation: null,
            error: null,
          },
        ],
      },
    },
  ],
};

export const TENANT_REQUESTS = [
  {
    id: 'req-bw-needs-1',
    slug: 'example',
    kind: 'site-publish',
    summary: 'Publish pricing page',
    status: 'needs-human',
    createdAt: '2026-10-06T10:00:00Z',
    payload: { devUrl: 'https://dev.brightwire.example/', cardUrl: 'javascript:alert(1)' },
    application: { pr: { url: 'https://github.com/example-org/example-repo/pull/4', number: 4 } },
  },
  {
    id: 'tkt-bw-open-2',
    slug: 'example',
    kind: 'support',
    summary: 'SECRET TICKET BODY',
    status: 'open',
    createdAt: '2026-10-05T12:00:00Z',
    payload: { category: 'access' },
  },
  {
    id: 'req-bw-done-3',
    slug: 'example',
    kind: 'budget',
    summary: 'Raise budget',
    status: 'applied',
    createdAt: '2026-10-01T12:00:00Z',
  },
];

export const TENANT_AUDIT = [
  {
    id: 'e1',
    ts: '2026-10-06T11:00:00.000Z',
    slug: 'example',
    event: 'request.approved',
    actor: 'human:casey@brightwire.ai via pulse',
    subject: 'req-bw-needs-1',
    data: {
      status: 'approved',
      reason: 'PRIVATE REASON TEXT',
      payload: { secret: 'nested-secret-value' },
    },
  },
  {
    id: 'e2',
    ts: '2026-10-06T12:00:00.000Z',
    slug: 'example',
    event: 'token.minted',
    actor: 'hub',
    subject: 'tok-1',
    data: { persona: 'santiago', token: 'axh_LEAKED_TOKEN_VALUE' },
  },
];

export const TENANT_PODS = {
  namespace: 'spoke-example',
  count: 2,
  pods: [
    {
      name: 'gateway-0',
      phase: 'Running',
      ready: '3/3',
      restarts: 4,
      startedAt: '2026-10-06T06:00:00.000Z',
      containers: [{ name: 'gateway', image: 'x' }],
    },
    { name: 'pulse-abc', phase: 'Pending', ready: '0/1', restarts: 0, startedAt: null },
  ],
};

export const TENANT_EVENTS = {
  namespace: 'spoke-example',
  count: 3,
  events: [
    {
      type: 'Normal',
      reason: 'Pulled',
      message: 'pulled image',
      object: { kind: 'Pod', name: 'gateway-0' },
      count: 1,
      lastAt: '2026-10-06T11:59:00Z',
    },
    {
      type: 'Warning',
      reason: 'BackOff',
      message: 'Back-off restarting failed container',
      object: { kind: 'Pod', name: 'gateway-0' },
      count: 7,
      lastAt: '2026-10-06T11:50:00Z',
    },
    {
      type: 'Warning',
      reason: 'FailedScheduling',
      message: '0/3 nodes are available',
      object: { kind: 'Pod', name: 'pulse-abc' },
      count: 2,
      lastAt: '2026-10-06T11:55:00Z',
    },
  ],
};

/** Fleet answers joined on the example slug. Shared fixtures keep their own slug. */
function joinedOnExample<T extends { tenants: { slug: string; boards?: { tenant?: string }[] }[] }>(
  value: T,
): T {
  const copy = structuredClone(value);
  const row = copy.tenants[0];
  if (row) {
    row.slug = 'example';
    for (const board of row.boards ?? []) board.tenant = 'example';
  }
  return copy;
}

/** Every tenant-detail read answered. */
export const TENANT_ROUTES = (): [string, () => Response][] => [
  ['/api/tenants/example/requests', () => json(TENANT_REQUESTS)],
  ['/api/tenants/example/audit', () => json(TENANT_AUDIT)],
  ['/api/tenants/example/pods', () => json(TENANT_PODS)],
  ['/api/tenants/example/events', () => json(TENANT_EVENTS)],
  [
    '/api/tenants/example/telemetry',
    () =>
      json({ latest: { health: 'degraded', drift: false, reportedAt: '2026-10-06T11:00:00Z' } }),
  ],
  ['/api/tenants/example', () => json(TENANT_RECORD)],
  ['/api/fleet/status', () => json(STATUS_WITH_BW)],
  ['/api/fleet/spend', () => json(joinedOnExample(FLEET_SPEND))],
  ['/api/fleet/projects', () => json(joinedOnExample(FLEET_PROJECTS))],
];
