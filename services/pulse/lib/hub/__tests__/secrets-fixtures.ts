/**
 * GET /api/secrets?view=metadata answer (services/control-api/openapi.yaml SecretInventory). The extra fields
 * (`value`, `payload`, `annotations`, an unknown label) stand for anything a broken or newer Control API might add:
 * Pulse must drop them. The strings are plain words so they never look like real key material.
 */
export const LEAK_MARKERS = [
  'fixture-leak-value',
  'fixture-leak-payload',
  'fixture-leak-annotation',
  'fixture-leak-label',
  'fixture-leak-ref',
] as const;

export const SECRETS_ANSWER = {
  view: 'metadata',
  filter: { prefix: null, tenant: null, q: null, migration: null },
  count: 3,
  truncated: false,
  items: [
    {
      name: 'platform--hub-agents--CONTROL_API_TOKEN_X',
      scope: 'platform',
      family: 'platform',
      tenant: null,
      group: 'hub-agents',
      integration: null,
      labels: {
        'axle-managed-by': 'control-api',
        'axle-kind': 'generate',
        'owner-note': 'fixture-leak-label',
      },
      createdAt: '2026-09-01T00:00:00.000Z',
      versionCount: 2,
      enabledVersionCount: 1,
      latestVersion: { id: '2', state: 'ENABLED', createdAt: '2026-10-01T00:00:00.000Z' },
      lastRotatedAt: '2026-10-01T00:00:00.000Z',
      rotation: { nextRotationTime: '2026-12-01T00:00:00.000Z', rotationPeriod: '7776000s' },
      replication: { mode: 'automatic', locations: [] },
      protected: false,
      noEnabledVersion: false,
      referenceCount: 1,
      referencedBy: [
        {
          kind: 'ExternalSecret',
          namespace: 'hub',
          name: 'pulse-secrets',
          data: 'fixture-leak-ref',
        },
      ],
      value: 'fixture-leak-value',
      payload: { data: 'fixture-leak-payload' },
      annotations: { note: 'fixture-leak-annotation' },
    },
    {
      name: 'tenant--acme--API_KEY',
      scope: 'tenant',
      family: 'tenant',
      tenant: 'acme',
      group: null,
      integration: null,
      labels: { 'axle-tenant': 'acme', migration: 'legacy-mig', 'migrated-from': 'legacy-project' },
      createdAt: '2026-09-05T00:00:00.000Z',
      versionCount: 1,
      enabledVersionCount: 1,
      latestVersion: { id: '1', state: 'ENABLED', createdAt: '2026-09-05T00:00:00.000Z' },
      lastRotatedAt: null,
      rotation: null,
      replication: { mode: 'user-managed', locations: ['us-central1'] },
      protected: false,
      noEnabledVersion: false,
      referenceCount: 23,
      referencedBy: Array.from({ length: 20 }, (_, i) => ({
        kind: 'ExternalSecret',
        namespace: 'spoke-acme',
        name: `consumer-${String(i).padStart(2, '0')}`,
      })),
    },
    {
      name: 'int--serpapi--acme--SERPAPI_API_KEY',
      scope: 'tenant',
      family: 'int',
      tenant: 'acme',
      group: null,
      integration: 'serpapi',
      labels: {},
      createdAt: '2026-09-06T00:00:00.000Z',
      versionCount: 0,
      enabledVersionCount: 0,
      latestVersion: null,
      lastRotatedAt: null,
      rotation: null,
      replication: null,
      protected: false,
      noEnabledVersion: true,
      referenceCount: 0,
      referencedBy: [],
    },
  ],
  missing: [
    {
      name: 'tenant--acme--NEVER_MADE',
      source: 'externalsecret',
      ref: 'spoke-acme/gateway-secrets',
      reason: 'absent',
    },
    {
      name: 'int--serpapi--acme--SERPAPI_API_KEY',
      source: 'externalsecret',
      ref: 'spoke-acme/serpapi',
      reason: 'no-enabled-version',
    },
    {
      name: 'tenant--acme--ROTATE_GONE',
      source: 'request',
      ref: 'req-1',
      reason: 'absent',
      value: 'fixture-leak-value',
    },
    { name: 'admin--PROVIDER_KEY', source: 'request', ref: 'req-2', reason: 'absent' },
    { name: 'tenant--acme--BAD_REF', source: 'externalsecret', ref: 'not a ref', reason: 'absent' },
  ],
  missingTruncated: false,
  unavailable: {},
};

/** The same answer when the Control API's cluster role cannot list ExternalSecrets (today's chart). */
export const SECRETS_ANSWER_NO_CLUSTER = {
  ...SECRETS_ANSWER,
  items: SECRETS_ANSWER.items.map((i) => ({ ...i, referencedBy: null, referenceCount: null })),
  missing: [
    { name: 'tenant--acme--ROTATE_GONE', source: 'request', ref: 'req-1', reason: 'absent' },
  ],
  unavailable: {
    externalSecrets:
      "ExternalSecrets are not read: the Control API's cluster role does not allow listing ExternalSecrets (externalsecrets.external-secrets.io)",
  },
};
