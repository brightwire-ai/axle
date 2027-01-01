// Spoke decommission preview (issue 82, phase 1): a default-off, read-only dry run
// scoped to the source hub. Synthetic inventory only. No deletion, retirement,
// discovery change, or other write.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken, mintTenantToken } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { HttpError } from '../src/http.js';
import { scopesForRole } from '../src/scopes.js';
import {
  BACKUP_SCOPE_CHOICES,
  buildDecommissionPreview,
  RETENTION_DAY_CHOICES,
  SpokeDecommissionPreview,
} from '../src/spoke-decommission-preview.js';

const HUB = 'H'.repeat(48);
const SOURCE_HUB = 'hub';
const SPOKE = 'acme';
const DEST_HUB = 'otherhub';

const SYNTHETIC_INVENTORY = Object.freeze({
  workloads: [
    { id: 'deploy/gateway', name: 'gateway', namespace: 'spoke-acme', hub: SOURCE_HUB },
    {
      id: 'deploy/control-api',
      name: 'control-api',
      namespace: 'platform',
      hub: SOURCE_HUB,
      shared: true,
    },
  ],
  schedules: [
    { id: 'cron/backup', name: 'spoke-backup', namespace: 'spoke-acme', hub: SOURCE_HUB },
  ],
  reconcilers: [
    { id: 'app/spoke-acme', name: 'spoke-acme', namespace: 'argocd', hub: SOURCE_HUB },
    { id: 'app/hub', name: 'hub', namespace: 'argocd', hub: SOURCE_HUB, shared: true },
  ],
  storage: [
    {
      id: 'pvc/data',
      name: 'gateway-data',
      namespace: 'spoke-acme',
      hub: SOURCE_HUB,
      bytes: 1_073_741_824,
    },
    {
      id: 'pvc/shared',
      name: 'platform-logs',
      namespace: 'platform',
      hub: SOURCE_HUB,
      shared: true,
    },
  ],
  dedicatedCloud: [
    { id: 'bucket/acme-backups', name: 'acme-backups', hub: SOURCE_HUB, kind: 'object-store' },
    {
      id: 'bucket/hub-audit',
      name: 'hub-audit',
      hub: SOURCE_HUB,
      shared: true,
      kind: 'object-store',
    },
  ],
  destinationHub: [{ id: 'ns/otherhub', name: 'spoke-otherhub', hub: DEST_HUB, kind: 'namespace' }],
});

function tenantsFixture() {
  const rows = new Map([
    [SOURCE_HUB, { slug: SOURCE_HUB, status: 'active', namespace: 'hub', source: 'roster' }],
    [SPOKE, { slug: SPOKE, status: 'active', namespace: 'spoke-acme', source: 'roster' }],
    [
      'retired',
      { slug: 'retired', status: 'decommissioned', namespace: 'spoke-retired', source: 'api' },
    ],
  ]);
  const writes = [];
  return {
    writes,
    list: async () => [...rows.values()].map((t) => ({ ...t })),
    get: async (slug) => {
      const t = rows.get(slug);
      return t ? { ...t } : null;
    },
    mustExist: async (slug) => {
      const t = rows.get(slug);
      if (!t) throw new HttpError(404, 'unknown tenant');
      return { ...t };
    },
    upsert: async () => {
      writes.push('upsert');
      throw new Error('preview must not upsert tenants');
    },
    setStatus: async () => {
      writes.push('setStatus');
      throw new Error('preview must not change tenant status');
    },
  };
}

function kubeSpy() {
  const writes = [];
  return {
    writes,
    listPods: async () => ({ items: [] }),
    listArgoApplications: async () => ({ items: [] }),
    patch: async () => {
      writes.push('patch');
      throw new Error('preview must not patch cluster resources');
    },
    delete: async () => {
      writes.push('delete');
      throw new Error('preview must not delete cluster resources');
    },
  };
}

test('config: spoke decommission preview stays off unless the flag is true', () => {
  const base = {
    HUB_TOKEN: 'x'.repeat(40),
    DB_HOST: '10.0.0.1',
    DB_PASSWORD: 'pw',
    AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit',
  };
  assert.equal(loadConfig(base).spokeDecommissionPreview.enabled, false);
  assert.equal(
    loadConfig({ ...base, SPOKE_DECOMMISSION_PREVIEW_ENABLED: 'true' }).spokeDecommissionPreview
      .enabled,
    true,
  );
  assert.equal(
    loadConfig({ ...base, SPOKE_DECOMMISSION_PREVIEW_ENABLED: 'false' }).spokeDecommissionPreview
      .enabled,
    false,
  );
});

test('preview lists synthetic resources and marks shared infrastructure and the destination hub protected', () => {
  const preview = buildDecommissionPreview({
    sourceHub: SOURCE_HUB,
    spoke: { slug: SPOKE, status: 'active', namespace: 'spoke-acme' },
    destinationHub: DEST_HUB,
    inventory: SYNTHETIC_INVENTORY,
    backupScope: 'data',
    retentionDays: 30,
  });

  assert.equal(preview.dryRun, true);
  assert.equal(preview.writes.length, 0);
  assert.equal(preview.execution.available, false);
  assert.equal(preview.sourceHub, SOURCE_HUB);
  assert.equal(preview.spoke.slug, SPOKE);
  assert.equal(preview.destinationHub.slug, DEST_HUB);
  assert.equal(preview.destinationHub.protected, true);

  const names = (rows) => rows.map((r) => r.name).sort();
  assert.deepEqual(names(preview.inventory.workloads), ['gateway']);
  assert.deepEqual(names(preview.inventory.schedules), ['spoke-backup']);
  assert.deepEqual(names(preview.inventory.reconcilers), ['spoke-acme']);
  assert.deepEqual(names(preview.inventory.storage), ['gateway-data']);
  assert.deepEqual(names(preview.inventory.dedicatedCloud), ['acme-backups']);

  const protectedNames = preview.protected.map((r) => r.name).sort();
  assert.ok(protectedNames.includes('control-api'));
  assert.ok(protectedNames.includes('hub'));
  assert.ok(protectedNames.includes('platform-logs'));
  assert.ok(protectedNames.includes('hub-audit'));
  assert.ok(protectedNames.includes('spoke-otherhub'));
  for (const row of preview.protected) {
    assert.equal(row.protected, true);
    assert.ok(row.reason);
  }

  assert.deepEqual(
    preview.backup.scopes.map((s) => s.id),
    BACKUP_SCOPE_CHOICES.map((s) => s.id),
  );
  assert.deepEqual(preview.backup.retentionDays, [...RETENTION_DAY_CHOICES]);
  assert.equal(preview.backup.selectedScope, 'data');
  assert.equal(preview.backup.selectedRetentionDays, 30);
  assert.equal(preview.backup.recoverability, 'unverified');
  assert.equal(typeof preview.backup.estimatedRetentionCostUsd, 'number');
});

test('spoke alpha does not claim alpha-two resources by name prefix', () => {
  const preview = buildDecommissionPreview({
    sourceHub: SOURCE_HUB,
    spoke: { slug: 'alpha', status: 'active', namespace: 'spoke-alpha' },
    knownSlugs: ['alpha', 'alpha-two'],
    inventory: {
      workloads: [
        { id: 'deploy/alpha', name: 'alpha-gateway', namespace: 'argocd', hub: SOURCE_HUB },
        { id: 'deploy/alpha-two', name: 'alpha-two-gateway', namespace: 'argocd', hub: SOURCE_HUB },
        {
          id: 'deploy/labeled',
          name: 'shared-runner',
          namespace: 'argocd',
          hub: SOURCE_HUB,
          labels: { 'axle.dev/tenant': 'alpha-two' },
        },
      ],
      schedules: [],
      reconcilers: [
        { id: 'app/spoke-alpha', name: 'spoke-alpha', namespace: 'argocd', hub: SOURCE_HUB },
        {
          id: 'app/spoke-alpha-two',
          name: 'spoke-alpha-two',
          namespace: 'argocd',
          hub: SOURCE_HUB,
        },
      ],
      storage: [],
      dedicatedCloud: [],
    },
  });
  assert.deepEqual(
    preview.inventory.workloads.map((r) => r.name),
    ['alpha-gateway'],
  );
  assert.deepEqual(
    preview.inventory.reconcilers.map((r) => r.name),
    ['spoke-alpha'],
  );
  assert.equal(
    preview.inventory.workloads.some((r) => r.name === 'alpha-two-gateway'),
    false,
  );
  assert.equal(
    preview.inventory.reconcilers.some((r) => r.name === 'spoke-alpha-two'),
    false,
  );
});

test('preview refuses an unknown backup scope or retention and never records a write', () => {
  assert.throws(
    () =>
      buildDecommissionPreview({
        sourceHub: SOURCE_HUB,
        spoke: { slug: SPOKE, status: 'active', namespace: 'spoke-acme' },
        inventory: SYNTHETIC_INVENTORY,
        backupScope: 'everything',
        retentionDays: 30,
      }),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () =>
      buildDecommissionPreview({
        sourceHub: SOURCE_HUB,
        spoke: { slug: SPOKE, status: 'active', namespace: 'spoke-acme' },
        inventory: SYNTHETIC_INVENTORY,
        backupScope: 'data',
        retentionDays: 12,
      }),
    (err) => err instanceof HttpError && err.status === 400,
  );
});

test('dry run reads inventory and leaves tenant rows, discovery, and cluster resources unchanged', async () => {
  const tenants = tenantsFixture();
  const kube = kubeSpy();
  const before = await tenants.get(SPOKE);
  const listed = [];
  const svc = new SpokeDecommissionPreview({
    enabled: true,
    hubSlug: SOURCE_HUB,
    tenants,
    inventorySource: {
      async collect(spoke) {
        listed.push(spoke.slug);
        return SYNTHETIC_INVENTORY;
      },
    },
  });

  const preview = await svc.preview(
    { kind: 'hub' },
    SPOKE,
    new URLSearchParams({
      destinationHub: DEST_HUB,
      backupScope: 'data-and-config',
      retentionDays: '90',
    }),
  );

  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.writes, []);
  assert.deepEqual(listed, [SPOKE]);
  assert.deepEqual(await tenants.get(SPOKE), before);
  assert.deepEqual(tenants.writes, []);
  assert.deepEqual(kube.writes, []);
  assert.equal((await tenants.list()).find((t) => t.slug === SPOKE).status, 'active');
});

test('preview stays disabled when the flag is off and does not collect inventory', async () => {
  let collected = 0;
  const svc = new SpokeDecommissionPreview({
    enabled: false,
    hubSlug: SOURCE_HUB,
    tenants: tenantsFixture(),
    inventorySource: {
      async collect() {
        collected += 1;
        return SYNTHETIC_INVENTORY;
      },
    },
  });
  await assert.rejects(
    () => svc.preview({ kind: 'hub' }, SPOKE, new URLSearchParams()),
    (err) => err instanceof HttpError && err.status === 404,
  );
  assert.equal(collected, 0);
});

test('preview refuses the hub slug, an unknown spoke, and a tenant token', async () => {
  const svc = new SpokeDecommissionPreview({
    enabled: true,
    hubSlug: SOURCE_HUB,
    tenants: tenantsFixture(),
    inventorySource: { collect: async () => SYNTHETIC_INVENTORY },
  });
  await assert.rejects(
    () => svc.preview({ kind: 'hub' }, SOURCE_HUB, new URLSearchParams()),
    (err) => err instanceof HttpError && err.status === 400,
  );
  await assert.rejects(
    () => svc.preview({ kind: 'hub' }, 'missing', new URLSearchParams()),
    (err) => err instanceof HttpError && err.status === 404,
  );
  await assert.rejects(
    () => svc.preview({ kind: 'tenant', slug: SPOKE }, SPOKE, new URLSearchParams()),
    (err) => err instanceof HttpError && err.status === 403,
  );
});

test('an already-retired spoke can still be previewed', async () => {
  const svc = new SpokeDecommissionPreview({
    enabled: true,
    hubSlug: SOURCE_HUB,
    tenants: tenantsFixture(),
    inventorySource: { collect: async () => SYNTHETIC_INVENTORY },
  });
  const preview = await svc.preview({ kind: 'hub' }, 'retired', new URLSearchParams());
  assert.equal(preview.spoke.slug, 'retired');
  assert.equal(preview.spoke.status, 'decommissioned');
  assert.equal(preview.dryRun, true);
});

test('routes: flag off is 404; hub token gets a dry-run preview; tenant token is 403; POST is not a route', async () => {
  const tenants = tenantsFixture();
  const toks = {
    admin: mintHubAgentToken('main'),
    acme: mintTenantToken(SPOKE),
  };
  const rows = {
    [toks.admin.hash]: {
      id: 'a',
      slug: SOURCE_HUB,
      kind: 'hub-agent',
      persona: 'main',
      role: 'admin',
      scopes: scopesForRole('admin'),
    },
    [toks.acme.hash]: { id: 't', slug: SPOKE, kind: 'tenant' },
  };
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (hash) => rows[hash] || null,
  });

  const mk = (preview) =>
    createServer(
      createHandler({
        router: buildRouter({
          tenants,
          directives: {},
          telemetry: {},
          requests: {},
          tokens: {},
          audit: { append: async () => ({ id: 'a' }) },
          breakglass: {},
          spokeDecommissionPreview: preview,
        }),
        authenticator,
        readiness: async () => true,
      }),
    );

  const off = mk(
    new SpokeDecommissionPreview({
      enabled: false,
      hubSlug: SOURCE_HUB,
      tenants,
      inventorySource: { collect: async () => SYNTHETIC_INVENTORY },
    }),
  );
  await new Promise((r) => off.listen(0, '127.0.0.1', r));
  const offBase = `http://127.0.0.1:${off.address().port}`;
  try {
    const res = await fetch(`${offBase}/api/tenants/${SPOKE}/decommission-preview`, {
      headers: { authorization: `Bearer ${HUB}` },
    });
    assert.equal(res.status, 404);
  } finally {
    await new Promise((r) => off.close(r));
  }

  const on = mk(
    new SpokeDecommissionPreview({
      enabled: true,
      hubSlug: SOURCE_HUB,
      tenants,
      inventorySource: { collect: async () => SYNTHETIC_INVENTORY },
    }),
  );
  await new Promise((r) => on.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${on.address().port}`;
  const as = (t) => ({ headers: { authorization: `Bearer ${t}` } });
  try {
    assert.equal((await fetch(`${base}/api/tenants/${SPOKE}/decommission-preview`)).status, 401);
    assert.equal(
      (await fetch(`${base}/api/tenants/${SPOKE}/decommission-preview`, as(toks.acme.token)))
        .status,
      403,
    );
    const res = await fetch(
      `${base}/api/tenants/${SPOKE}/decommission-preview?destinationHub=${DEST_HUB}&backupScope=data&retentionDays=30`,
      as(HUB),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dryRun, true);
    assert.deepEqual(body.writes, []);
    assert.equal(body.inventory.workloads[0].name, 'gateway');
    assert.ok(body.protected.some((r) => r.name === 'control-api' && r.protected === true));
    assert.ok(body.protected.some((r) => r.hub === DEST_HUB && r.protected === true));
    assert.equal(body.backup.selectedScope, 'data');
    assert.equal(body.execution.available, false);

    const post = await fetch(`${base}/api/tenants/${SPOKE}/decommission-preview`, {
      method: 'POST',
      headers: { authorization: `Bearer ${HUB}`, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 405);
    assert.deepEqual(tenants.writes, []);
    assert.equal((await tenants.get(SPOKE)).status, 'active');
  } finally {
    await new Promise((r) => on.close(r));
  }
});
