// Read-only spoke decommission preview (issue 82, phase 1). Builds a dry-run
// inventory scoped to the source hub. Shared infrastructure and any destination
// hub stay protected. This module never deletes, retires, or otherwise writes
// live resources. Execution stays unavailable.

import { hasScope } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';

export const BACKUP_SCOPE_CHOICES = Object.freeze([
  Object.freeze({ id: 'none', label: 'No backup' }),
  Object.freeze({ id: 'data', label: 'Spoke data' }),
  Object.freeze({ id: 'data-and-config', label: 'Spoke data and configuration' }),
]);

export const RETENTION_DAY_CHOICES = Object.freeze([7, 30, 90, 365]);

const BACKUP_SCOPE_IDS = new Set(BACKUP_SCOPE_CHOICES.map((s) => s.id));
const RETENTION_DAYS = new Set(RETENTION_DAY_CHOICES);
const INVENTORY_KEYS = Object.freeze([
  'workloads',
  'schedules',
  'reconcilers',
  'storage',
  'dedicatedCloud',
]);
const SHARED_NAMESPACES = new Set(['platform', 'argocd', 'runners', 'kube-system']);
const STORAGE_USD_PER_GB_MONTH = 0.02;

function queryValue(query, key) {
  if (!query) return undefined;
  if (typeof query.get === 'function') {
    const v = query.get(key);
    return v === null ? undefined : v;
  }
  return query[key];
}

function asItems(value) {
  return Array.isArray(value) ? value.filter((row) => row && typeof row === 'object') : [];
}

function itemName(row) {
  return String(row.name || row.id || '').trim();
}

function labelSlug(row) {
  const labels = row.labels && typeof row.labels === 'object' ? row.labels : {};
  const raw = labels['axle.dev/tenant'] || labels['axle.dev/slug'] || row.tenant || '';
  return String(raw || '')
    .trim()
    .toLowerCase();
}

function slugList(knownSlugs) {
  return (Array.isArray(knownSlugs) ? knownSlugs : [])
    .map((s) =>
      String(s || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

function nameMatchesSlug(name, slug) {
  return (
    name === slug ||
    name === `spoke-${slug}` ||
    name.startsWith(`${slug}-`) ||
    name.startsWith(`spoke-${slug}-`)
  );
}

function namesSpoke(row, spoke, knownSlugs = []) {
  const slug = String(spoke.slug || '')
    .trim()
    .toLowerCase();
  if (!slug) return false;
  const labeled = labelSlug(row);
  if (labeled) return labeled === slug;
  if (row.slug) return String(row.slug).trim().toLowerCase() === slug;
  const name = itemName(row).toLowerCase();
  if (!nameMatchesSlug(name, slug)) return false;
  for (const other of slugList(knownSlugs)) {
    if (other === slug) continue;
    if (other.length > slug.length && nameMatchesSlug(name, other)) return false;
  }
  return true;
}

function isShared(row, { sourceHub, spoke, knownSlugs }) {
  if (row.shared === true) return true;
  const ns = typeof row.namespace === 'string' ? row.namespace : '';
  if (
    ns &&
    SHARED_NAMESPACES.has(ns) &&
    !namesSpoke(row, spoke, knownSlugs) &&
    ns !== spoke.namespace
  )
    return true;
  if (ns && (ns === sourceHub || ns === 'hub') && ns !== spoke.namespace) return true;
  return false;
}

function belongsToDestination(row, destinationHub) {
  if (!destinationHub) return false;
  if (row.hub === destinationHub) return true;
  const name = itemName(row).toLowerCase();
  return name === destinationHub || name.includes(destinationHub);
}

function belongsToSpoke(row, { sourceHub, spoke, knownSlugs }) {
  if (row.hub && row.hub !== sourceHub) return false;
  if (row.slug && row.slug === spoke.slug) return true;
  if (labelSlug(row) && labelSlug(row) === String(spoke.slug || '').toLowerCase()) return true;
  if (row.namespace && spoke.namespace && row.namespace === spoke.namespace) return true;
  return namesSpoke(row, spoke, knownSlugs);
}

function shapeItem(row, extra = {}) {
  const out = {
    id: String(row.id || itemName(row)),
    name: itemName(row),
    kind: row.kind || extra.kind || null,
    namespace: row.namespace || null,
    hub: row.hub || null,
    ...extra,
  };
  if (typeof row.bytes === 'number' && Number.isFinite(row.bytes) && row.bytes >= 0)
    out.bytes = row.bytes;
  return out;
}

function parseBackupScope(raw) {
  if (raw === undefined || raw === null || raw === '') return 'data';
  const value = String(raw).trim();
  if (!BACKUP_SCOPE_IDS.has(value))
    throw new HttpError(400, `backupScope must be one of ${[...BACKUP_SCOPE_IDS].join(', ')}`);
  return value;
}

function parseRetentionDays(raw) {
  if (raw === undefined || raw === null || raw === '') return 30;
  const n = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10);
  if (!Number.isInteger(n) || String(raw).trim() !== String(n) || !RETENTION_DAYS.has(n))
    throw new HttpError(400, `retentionDays must be one of ${RETENTION_DAY_CHOICES.join(', ')}`);
  return n;
}

function parseDestinationHub(raw, sourceHub) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = String(raw).trim();
  if (!SLUG_RE.test(value)) throw new HttpError(400, 'destinationHub must be a slug');
  if (value === sourceHub)
    throw new HttpError(400, 'destinationHub must differ from the source hub');
  return value;
}

function estimateRetentionCostUsd(storageRows, backupScope, retentionDays) {
  if (backupScope === 'none') return 0;
  const bytes = storageRows.reduce(
    (sum, row) => sum + (typeof row.bytes === 'number' ? row.bytes : 0),
    0,
  );
  const gb = bytes / 1_000_000_000;
  return Math.round(gb * STORAGE_USD_PER_GB_MONTH * (retentionDays / 30) * 100) / 100;
}

function authorizePreview(principal) {
  if (!principal || typeof principal !== 'object') throw new HttpError(403, 'hub preview required');
  if (principal.kind === 'hub') return;
  if (principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub')
    return;
  if (principal.kind === 'hub-agent' && hasScope(principal, 'tenants:read')) return;
  throw new HttpError(403, 'hub preview required');
}

/**
 * Classify a synthetic or live inventory into spoke-dedicated rows and protected
 * shared / destination-hub rows. Pure: no I/O.
 */
export function buildDecommissionPreview({
  sourceHub,
  spoke,
  destinationHub = null,
  inventory = {},
  backupScope,
  retentionDays,
  unobserved = [],
  knownSlugs = [],
} = {}) {
  if (!sourceHub || !SLUG_RE.test(sourceHub)) throw new HttpError(400, 'sourceHub must be a slug');
  if (!spoke || !SLUG_RE.test(spoke.slug)) throw new HttpError(400, 'spoke slug required');
  if (spoke.slug === sourceHub)
    throw new HttpError(400, 'the hub is not a spoke decommission target');
  const dest = destinationHub ? parseDestinationHub(destinationHub, sourceHub) : null;
  const scope = parseBackupScope(backupScope);
  const days = parseRetentionDays(retentionDays);

  const classified = {
    workloads: [],
    schedules: [],
    reconcilers: [],
    storage: [],
    dedicatedCloud: [],
  };
  const protectedRows = [];
  const ctx = { sourceHub, spoke, knownSlugs };

  const consider = (bucket, row, kind) => {
    if (belongsToDestination(row, dest)) {
      protectedRows.push(
        shapeItem(row, { kind, protected: true, reason: 'destination-hub', hub: dest }),
      );
      return;
    }
    if (isShared(row, ctx)) {
      protectedRows.push(
        shapeItem(row, { kind, protected: true, reason: 'shared-infrastructure' }),
      );
      return;
    }
    if (belongsToSpoke(row, ctx))
      classified[bucket].push(shapeItem(row, { kind, dedicated: true }));
  };

  for (const key of INVENTORY_KEYS) {
    for (const row of asItems(inventory[key])) consider(key, row, row.kind || key);
  }
  for (const row of asItems(inventory.destinationHub)) {
    protectedRows.push(
      shapeItem(row, {
        kind: row.kind || 'destination-hub',
        protected: true,
        reason: 'destination-hub',
        hub: dest || row.hub || null,
      }),
    );
  }
  if (dest && !protectedRows.some((r) => r.reason === 'destination-hub' && r.hub === dest)) {
    protectedRows.push({
      id: `hub/${dest}`,
      name: dest,
      kind: 'hub',
      namespace: null,
      hub: dest,
      protected: true,
      reason: 'destination-hub',
    });
  }

  return {
    dryRun: true,
    writes: [],
    sourceHub,
    spoke: {
      slug: spoke.slug,
      status: spoke.status || null,
      namespace: spoke.namespace || null,
    },
    destinationHub: dest ? { slug: dest, protected: true } : null,
    inventory: classified,
    protected: protectedRows,
    unobserved: Array.isArray(unobserved) ? [...unobserved] : [],
    backup: {
      scopes: BACKUP_SCOPE_CHOICES.map((s) => ({ ...s })),
      retentionDays: [...RETENTION_DAY_CHOICES],
      selectedScope: scope,
      selectedRetentionDays: days,
      estimatedRetentionCostUsd: estimateRetentionCostUsd(classified.storage, scope, days),
      recoverability: 'unverified',
    },
    execution: {
      available: false,
      reason: 'preview only; cleanup is not enabled',
    },
  };
}

/** Collect a live inventory from existing read-only tenant and diagnostics views. */
export function liveInventorySource({ tenants, diagnostics, hubSlug, namespacePrefix = 'spoke-' }) {
  return {
    async collect(spoke) {
      const unobserved = [];
      const inventory = {
        workloads: [],
        schedules: [],
        reconcilers: [],
        storage: [],
        dedicatedCloud: [],
        destinationHub: [],
      };
      const ns =
        spoke.namespace || (spoke.slug === hubSlug ? hubSlug : `${namespacePrefix}${spoke.slug}`);

      if (diagnostics && typeof diagnostics.pods === 'function') {
        try {
          const pods = await diagnostics.pods(ns);
          for (const pod of pods.pods || []) {
            inventory.workloads.push({
              id: `pod/${pod.name}`,
              name: pod.name,
              namespace: ns,
              hub: hubSlug,
              kind: 'workload',
              labels: pod.labels || {},
            });
          }
        } catch {
          unobserved.push('workloads');
        }
      } else {
        unobserved.push('workloads');
      }

      if (diagnostics && typeof diagnostics.tenantApplications === 'function') {
        try {
          const apps = await diagnostics.tenantApplications(spoke.slug);
          for (const app of apps.applications || []) {
            inventory.reconcilers.push({
              id: `app/${app.name}`,
              name: app.name,
              namespace: app.namespace || 'argocd',
              hub: hubSlug,
              kind: 'reconciler',
            });
          }
        } catch {
          unobserved.push('reconcilers');
        }
      } else {
        unobserved.push('reconcilers');
      }

      // Existing diagnostics reads do not list CronJobs, volume claims, or cloud
      // objects. Leave those categories unobserved rather than widening access.
      unobserved.push('schedules', 'storage', 'dedicatedCloud');

      if (tenants && typeof tenants.list === 'function') {
        try {
          for (const t of await tenants.list()) {
            if (!t?.slug || t.slug === spoke.slug) continue;
            if (t.slug === hubSlug) {
              inventory.workloads.push({
                id: `tenant/${t.slug}`,
                name: t.slug,
                namespace: t.namespace || hubSlug,
                hub: hubSlug,
                shared: true,
                kind: 'hub',
              });
            }
          }
        } catch {
          // Tenant list is advisory for shared-hub marking; ignore read failure.
        }
      }

      return { inventory, unobserved: [...new Set(unobserved)] };
    },
  };
}

export class SpokeDecommissionPreview {
  constructor({
    enabled = false,
    hubSlug = 'hub',
    tenants,
    inventorySource = null,
    diagnostics = null,
    namespacePrefix = 'spoke-',
  } = {}) {
    this.enabled = enabled === true;
    this.hubSlug = hubSlug;
    this.tenants = tenants;
    this.inventorySource =
      inventorySource || liveInventorySource({ tenants, diagnostics, hubSlug, namespacePrefix });
  }

  async preview(principal, slug, query) {
    if (!this.enabled) throw new HttpError(404, 'spoke decommission preview is disabled');
    authorizePreview(principal);
    if (!SLUG_RE.test(String(slug || ''))) throw new HttpError(400, 'invalid tenant slug');
    if (slug === this.hubSlug)
      throw new HttpError(400, 'the hub is not a spoke decommission target');
    const spoke = await this.tenants.mustExist(slug);
    const collected = await this.inventorySource.collect(spoke);
    const inventory = collected?.inventory || collected || {};
    const unobserved = collected?.unobserved || [];
    let knownSlugs = [];
    if (this.tenants && typeof this.tenants.list === 'function') {
      try {
        knownSlugs = (await this.tenants.list()).map((t) => t?.slug).filter(Boolean);
      } catch {
        knownSlugs = [];
      }
    }
    return buildDecommissionPreview({
      sourceHub: this.hubSlug,
      spoke,
      destinationHub: parseDestinationHub(queryValue(query, 'destinationHub'), this.hubSlug),
      inventory,
      backupScope: queryValue(query, 'backupScope'),
      retentionDays: queryValue(query, 'retentionDays'),
      unobserved,
      knownSlugs,
    });
  }
}
