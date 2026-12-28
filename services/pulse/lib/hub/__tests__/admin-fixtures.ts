/** Control API fixture answers for the hub Admin page (shapes from control-api audit.js, tenants.js, breakglass.js, releases.js, diagnostics.js). */

/** Strings planted in audit `data`; none may reach a row or the rendered page. */
export const SECRET_MARKERS = [
  'axh_LEAKED_TOKEN_VALUE',
  'PRIVATE REASON TEXT',
  'nested-secret-value',
  'NOTE BODY',
];

export const ADMIN_AUDIT = [
  {
    id: 'a3',
    ts: '2026-10-06T11:00:00.000Z',
    slug: 'hub',
    event: 'request.approved',
    actor: 'human:casey@brightwire.ai via pulse',
    subject: 'req-1',
    data: {
      status: 'approved',
      reason: 'PRIVATE REASON TEXT',
      payload: { secret: 'nested-secret-value' },
    },
  },
  {
    id: 'a1',
    ts: '2026-10-06T09:00:00.000Z',
    slug: 'hub',
    event: 'fleet.directive',
    actor: 'hub',
    subject: 'brightwire',
    data: { kind: 'restart', note: 'NOTE BODY' },
  },
  {
    id: 'a4',
    ts: '2026-10-06T11:30:00.000Z',
    slug: 'hub',
    event: 'token.minted',
    actor: 'hub',
    subject: 'tok-1',
    data: { persona: 'diego', token: 'axh_LEAKED_TOKEN_VALUE', scopes: ['fleet:read'] },
  },
  {
    id: 'a2',
    ts: '2026-10-06T10:00:00.000Z',
    slug: 'hub',
    event: 'breakglass.granted',
    actor: 'human:casey@brightwire.ai',
    subject: 'bg-1',
    data: { identity: 'casey@brightwire.ai', ticket: 'T-42', durationSeconds: 3600 },
  },
];

export const ADMIN_TENANTS = [
  {
    slug: 'example',
    displayName: 'Brightwire',
    profile: 'standard',
    status: 'active',
    packName: 'spoke',
    packVersion: '0.3.1',
    namespace: 'spoke-example',
    updatedAt: '2026-10-05T08:00:00.000Z',
  },
  {
    slug: 'hub',
    displayName: 'Hub',
    profile: 'hub',
    status: 'active',
    packName: 'hub',
    packVersion: '0.3.0',
    namespace: 'hub',
    updatedAt: '2026-10-01T08:00:00.000Z',
  },
];

export const BREAKGLASS_BW = [
  {
    id: 'bg-1',
    slug: 'brightwire',
    identity: 'casey@brightwire.ai',
    ticket: 'T-42',
    reason: 'PRIVATE REASON TEXT',
    scope: 'namespace',
    status: 'active',
    requester: 'casey@brightwire.ai',
    durationSeconds: 3600,
    grantedAt: '2026-10-06T10:00:00.000Z',
    expiresAt: '2026-10-06T13:00:00.000Z',
  },
  {
    id: 'bg-0',
    slug: 'brightwire',
    identity: 'x@brightwire.ai',
    ticket: 'T-1',
    scope: 'namespace',
    status: 'expired',
    requester: 'x@brightwire.ai',
    grantedAt: '2026-10-01T10:00:00.000Z',
    expiresAt: '2026-10-01T11:00:00.000Z',
  },
];

export const ADMIN_RELEASES = [
  {
    id: 'rel-pack-1',
    kind: 'pack',
    name: 'spoke',
    pack: 'spoke',
    version: '0.3.2',
    provenance: 'trigger-main',
    onMain: true,
    channel: 'candidate',
    createdAt: '2026-10-06T08:00:00.000Z',
  },
  {
    id: 'rel-img-1',
    kind: 'image',
    name: 'pulse-spoke',
    version: null,
    gitSha: '0390412abcdef0123',
    image: 'pulse-spoke@sha256:abc',
    provenance: 'manual-hub',
    onMain: null,
    channel: null,
    createdAt: '2026-10-05T08:00:00.000Z',
  },
];

export const PIN_REQUESTS = [
  {
    id: 'req-pin-0001',
    slug: 'canary',
    kind: 'pack-pin',
    summary: 'SECRET SUMMARY',
    status: 'approved',
    createdAt: '2026-10-06T09:00:00.000Z',
    payload: { releaseId: 'rel-pack-1', target: 'canary' },
  },
  {
    id: 'req-img-0002',
    slug: 'hub',
    kind: 'image-pin',
    summary: 'SECRET SUMMARY',
    status: 'applied',
    createdAt: '2026-10-06T10:00:00.000Z',
    payload: { releaseId: 'rel-unknown', releaseName: 'pulse-spoke', target: 'hub' },
  },
];

export const HUB_PODS = {
  namespace: 'hub',
  count: 2,
  pods: [
    {
      name: 'gateway-0',
      phase: 'Running',
      ready: '3/3',
      restarts: 1,
      startedAt: '2026-10-06T06:00:00.000Z',
      node: 'n1',
      containers: [{ name: 'gateway', image: 'x' }],
    },
    { name: 'pulse-abc', phase: 'Pending', ready: '0/1', restarts: 0, startedAt: null },
  ],
};
export const PLATFORM_PODS = {
  namespace: 'platform',
  count: 1,
  pods: [
    {
      name: 'control-api-xyz',
      phase: 'Running',
      ready: '1/1',
      restarts: 0,
      startedAt: '2026-10-05T12:00:00.000Z',
    },
  ],
};

export const ARGO_APPS = {
  namespace: 'argocd',
  count: 2,
  applications: [
    {
      name: 'axle-hub',
      project: 'default',
      destination: { namespace: 'platform', name: '' },
      sync: { status: 'Synced', revision: 'abc1234' },
      health: { status: 'Healthy', message: '' },
      operation: { phase: 'Succeeded' },
    },
    {
      name: 'hub-agents',
      project: 'default',
      destination: { namespace: 'hub', name: '' },
      sync: { status: 'OutOfSync', revision: 'def5678' },
      health: { status: 'Degraded', message: 'x' },
      operation: null,
    },
  ],
};
