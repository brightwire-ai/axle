// Pure GCP cloud-cost allocation rules: attribute unattributed shared spend
// (Cloud SQL, backup buckets, Vertex AI, Cloud Logging, legacy project, and platform overhead)
// so every dollar in `spend` lands in exactly one `allocation` row with no `unattributed` bucket.

import { UNATTRIBUTED } from './gcp-cost.js';

const HUB_DB_NAMES = new Set([
  'control_api',
  'keycloak',
  'litellm',
  'mattermost',
  'planka_hub',
  'openwebui_hub',
]);

const SYSTEM_DB_NAMES = new Set([
  'postgres',
  'template0',
  'template1',
  'mysql',
  'information_schema',
  'performance_schema',
  'sys',
]);

const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
const normSlug = (s) =>
  String(s || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, '-');

/**
 * Map a Cloud SQL database name (`<app>_<slug>`, `<slug>_rag`, or hub system DB) to its
 * owner slug, matching against the roster longest-first. Returns `null` for system DBs.
 */
export function mapDbNameToSlug(dbName, { slugs = [], hubSlug = 'hub' } = {}) {
  const raw = String(dbName || '')
    .trim()
    .toLowerCase();
  if (!raw || SYSTEM_DB_NAMES.has(raw)) return null;
  if (HUB_DB_NAMES.has(raw) || raw === hubSlug || raw.endsWith(`_${hubSlug}`)) return hubSlug;

  const sortedSlugs = [...new Set(slugs.map((s) => String(s || '').trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  );

  if (raw.endsWith('_rag')) {
    const candidate = raw.slice(0, -4);
    const matched = sortedSlugs.find((s) => normSlug(s) === normSlug(candidate));
    if (matched) return matched;
    return sortedSlugs.length === 0 && candidate ? normSlug(candidate) : null;
  }

  const idx = raw.indexOf('_');
  if (idx > 0 && idx < raw.length - 1) {
    const suffix = raw.slice(idx + 1);
    const matched = sortedSlugs.find((s) => normSlug(s) === normSlug(suffix));
    if (matched) return matched;
    return sortedSlugs.length === 0 ? normSlug(suffix) : null;
  }
  return null;
}

/**
 * Extract a tenant slug (or `hub`) from a backup bucket resource name (`axle-<id>-<slug>-backups`).
 */
export function mapBucketNameToSlug(resourceName, { slugs = [], hubSlug = 'hub' } = {}) {
  const raw = String(resourceName || '').trim();
  if (!raw) return null;
  const bucket = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  const m = /^axle-[^-]+-(.+)-backups$/i.exec(bucket);
  if (!m) return null;
  const candidate = normSlug(m[1]);
  if (candidate === normSlug(hubSlug)) return hubSlug;
  const matched = slugs.find((s) => normSlug(s) === candidate);
  if (matched) return matched;
  return slugs.length === 0 ? candidate : null;
}

/**
 * Split one Cloud SQL instance's cost across its mapped databases, weighted by `sizeBytes` when
 * every mapped database reports a positive size, otherwise split equally.
 */
export function allocateCloudSqlCost(instanceCostUsd, databases = [], opts = {}) {
  const cost = Number(instanceCostUsd) || 0;
  if (cost <= 0 || !Array.isArray(databases) || databases.length === 0) return [];

  const mapped = [];
  for (const db of databases) {
    const name = typeof db === 'string' ? db : db?.name || db?.database || '';
    const owner = mapDbNameToSlug(name, opts);
    if (!owner) continue;
    const size = Number(db?.sizeBytes ?? db?.size_bytes ?? 0);
    mapped.push({ owner, size: Number.isFinite(size) && size > 0 ? size : 0 });
  }
  if (!mapped.length) return [];

  const allHaveSizes = mapped.every((m) => m.size > 0);
  const totalWeight = allHaveSizes ? mapped.reduce((s, m) => s + m.size, 0) : mapped.length;

  const byOwner = new Map();
  for (const m of mapped) {
    const weight = allHaveSizes ? m.size : 1;
    const share = (cost * weight) / totalWeight;
    byOwner.set(m.owner, (byOwner.get(m.owner) || 0) + share);
  }
  return [...byOwner.entries()].map(([owner, cost_usd]) => ({
    owner,
    cost_usd: round(cost_usd, 6),
  }));
}

const isVertexModel = (model) => {
  const m = String(model || '').toLowerCase();
  return m.includes('vertex') || m.includes('gemini');
};

const isHubKeyAlias = (alias) => {
  const k = String(alias || '').toLowerCase();
  return k === 'reviewer' || k.startsWith('reviewer-') || k.startsWith('runner-');
};

/**
 * Extract per-owner Vertex spend shares from a `GET /api/fleet/spend` payload (`tenants[]` with
 * `byKey` and `byModel`), routing hub `reviewer` and `runner-*` keys to `hubSlug`.
 */
export function litellmVertexSpendByOwner(fleetSpendReport, { hubSlug = 'hub' } = {}) {
  const out = {};
  const add = (owner, usd) => {
    const n = Number(usd) || 0;
    if (owner && n > 0) out[owner] = round((out[owner] || 0) + n, 6);
  };
  const tenants = Array.isArray(fleetSpendReport?.tenants) ? fleetSpendReport.tenants : [];
  for (const t of tenants) {
    const slug = String(t?.slug || '').trim();
    if (!slug) continue;
    const byModel = t.byModel && typeof t.byModel === 'object' ? t.byModel : {};
    const vertexModelSum = Object.entries(byModel)
      .filter(([model]) => isVertexModel(model))
      .reduce((s, [, v]) => s + (Number(v?.spendUsd ?? v) || 0), 0);
    const modelTotal = vertexModelSum > 0 ? vertexModelSum : Number(t.spendUsd) || 0;
    if (modelTotal <= 0) continue;

    const byKey = t.byKey && typeof t.byKey === 'object' ? t.byKey : {};
    const keyEntries = Object.entries(byKey);
    const totalKeySpend = keyEntries.reduce((s, [, v]) => s + (Number(v?.spendUsd ?? v) || 0), 0);
    if (totalKeySpend > 0 && slug !== hubSlug) {
      let hubKeyShare = 0;
      for (const [alias, v] of keyEntries) {
        if (isHubKeyAlias(alias)) hubKeyShare += Number(v?.spendUsd ?? v) || 0;
      }
      const hubFraction = Math.min(1, hubKeyShare / totalKeySpend);
      add(hubSlug, modelTotal * hubFraction);
      add(slug, modelTotal * (1 - hubFraction));
    } else {
      add(slug, modelTotal);
    }
  }
  return out;
}

/** Split Vertex AI cost proportionally by each owner's LiteLLM Vertex spend share. */
export function allocateByVertexShare(vertexCostUsd, spendByOwner = {}) {
  const cost = Number(vertexCostUsd) || 0;
  if (cost <= 0 || !spendByOwner || typeof spendByOwner !== 'object') return [];
  const entries = Object.entries(spendByOwner)
    .map(([owner, v]) => [owner, Number(v) || 0])
    .filter(([owner, v]) => owner && v > 0);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (total <= 0) return [];
  return entries
    .map(([owner, v]) => ({ owner, cost_usd: round((cost * v) / total, 6) }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.owner.localeCompare(b.owner));
}

/** Split Cloud Logging cost proportionally by `byte_count` per `namespace_name`. */
export function allocateByLoggingBytes(loggingCostUsd, loggingSources = []) {
  const cost = Number(loggingCostUsd) || 0;
  if (cost <= 0 || !Array.isArray(loggingSources) || !loggingSources.length) return [];
  const byNs = new Map();
  let totalBytes = 0;
  for (const s of loggingSources) {
    const ns = String(s?.namespace || '').trim();
    const bytes = Number(s?.bytes) || 0;
    if (!ns || ns === UNATTRIBUTED || bytes <= 0) continue;
    byNs.set(ns, (byNs.get(ns) || 0) + bytes);
    totalBytes += bytes;
  }
  if (totalBytes <= 0) return [];
  return [...byNs.entries()]
    .map(([owner, bytes]) => ({ owner, cost_usd: round((cost * bytes) / totalBytes, 6) }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.owner.localeCompare(b.owner));
}

const instanceNameOf = (resourceName) => {
  const raw = String(resourceName || '').trim();
  if (!raw) return '';
  return raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
};

/**
 * Allocate every dollar in `spendRows` into `{ owner, kind, cost_usd, share_pct }` rows so
 * there is no `unattributed` bucket and the sum matches the headline total within $0.01.
 */
export function allocateCloudCost({
  spendRows = [],
  resourceRows = [],
  legacyProjectId = '',
  databasesByInstance = {},
  loggingSources = [],
  litellmSpendByOwner = {},
  slugs = [],
  hubSlug = 'hub',
} = {}) {
  const buckets = new Map();
  const add = (owner, kind, usd) => {
    const n = Number(usd) || 0;
    if (!owner || owner === UNATTRIBUTED || Math.abs(n) < 1e-9) return;
    const key = `${owner}\0${kind}`;
    const cur = buckets.get(key) || { owner, kind, cost_usd: 0 };
    cur.cost_usd += n;
    buckets.set(key, cur);
  };

  let totalUsd = 0;
  let unattributedVertexUsd = 0;
  let unattributedLoggingUsd = 0;
  let unattributedSqlUsd = 0;
  let unattributedStorageUsd = 0;

  for (const r of spendRows) {
    const cost = Number(r?.cost_usd) || 0;
    totalUsd += cost;
    const project = String(r?.project || '');
    const ns = r?.namespace && r.namespace !== UNATTRIBUTED ? String(r.namespace) : '';
    const svc = String(r?.service || '');

    if (legacyProjectId && project === legacyProjectId) {
      add(`legacy: ${legacyProjectId}`, 'overhead', cost);
    } else if (ns) {
      add(ns, 'direct', cost);
    } else if (svc === 'Vertex AI') {
      unattributedVertexUsd += cost;
    } else if (svc === 'Cloud Logging') {
      unattributedLoggingUsd += cost;
    } else if (svc === 'Cloud SQL') {
      unattributedSqlUsd += cost;
    } else if (svc === 'Cloud Storage') {
      unattributedStorageUsd += cost;
    }
  }

  // Direct resource-level attribution for Cloud SQL & Cloud Storage (capped at unattributed service spend).
  let sqlAllocated = 0;
  let storageAllocated = 0;
  for (const r of resourceRows || []) {
    const project = String(r?.project || '');
    if (legacyProjectId && project === legacyProjectId) continue;
    if (r?.namespace && r.namespace !== UNATTRIBUTED) continue;
    const cost = Number(r?.cost_usd) || 0;
    if (cost <= 0) continue;

    if (r.service === 'Cloud SQL' && sqlAllocated < unattributedSqlUsd) {
      const cap = Math.min(cost, unattributedSqlUsd - sqlAllocated);
      const instance = instanceNameOf(r.resource_name);
      const dbs = databasesByInstance[instance] || [];
      for (const part of allocateCloudSqlCost(cap, dbs, { slugs, hubSlug })) {
        add(part.owner, 'direct', part.cost_usd);
        sqlAllocated += part.cost_usd;
      }
    } else if (r.service === 'Cloud Storage' && storageAllocated < unattributedStorageUsd) {
      const cap = Math.min(cost, unattributedStorageUsd - storageAllocated);
      const slug = mapBucketNameToSlug(r.resource_name, { slugs, hubSlug });
      if (slug) {
        add(slug, 'direct', cap);
        storageAllocated += cap;
      }
    }
  }

  for (const part of allocateByVertexShare(unattributedVertexUsd, litellmSpendByOwner)) {
    add(part.owner, 'usage-share', part.cost_usd);
  }
  for (const part of allocateByLoggingBytes(unattributedLoggingUsd, loggingSources)) {
    add(part.owner, 'usage-share', part.cost_usd);
  }

  const allocatedSoFar = [...buckets.values()].reduce((s, b) => s + b.cost_usd, 0);
  const remainder = totalUsd - allocatedSoFar;
  if (Math.abs(remainder) > 0.0001) {
    add('platform overhead', 'overhead', remainder);
  }

  const absTotal = Math.abs(totalUsd);
  return [...buckets.values()]
    .map((b) => ({
      owner: b.owner,
      kind: b.kind,
      cost_usd: round(b.cost_usd, 4),
      share_pct: absTotal > 0 ? round((b.cost_usd / totalUsd) * 100, 1) : 0,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.owner.localeCompare(b.owner));
}

/**
 * Optionally spread `overhead` rows proportionally to GKE namespace cost.
 */
export function spreadOverheadAllocation(allocationRows = [], gkeSpendByNamespace = {}) {
  if (!Array.isArray(allocationRows) || !allocationRows.length) return [];
  const gkeEntries = Object.entries(gkeSpendByNamespace).filter(
    ([ns, v]) => ns && ns !== UNATTRIBUTED && Number(v) > 0,
  );
  const totalGke = gkeEntries.reduce((s, [, v]) => s + Number(v), 0);
  if (totalGke <= 0) return allocationRows;

  let overheadTotal = 0;
  const byOwner = new Map();
  for (const r of allocationRows) {
    if (r.kind === 'overhead') {
      overheadTotal += Number(r.cost_usd) || 0;
    } else {
      const cur = byOwner.get(r.owner) || { owner: r.owner, kind: r.kind, cost_usd: 0 };
      cur.cost_usd += Number(r.cost_usd) || 0;
      byOwner.set(r.owner, cur);
    }
  }

  if (overheadTotal !== 0) {
    for (const [ns, gkeCost] of gkeEntries) {
      const share = overheadTotal * (Number(gkeCost) / totalGke);
      const cur = byOwner.get(ns) || { owner: ns, kind: 'direct', cost_usd: 0 };
      cur.cost_usd += share;
      byOwner.set(ns, cur);
    }
  }

  const total = [...byOwner.values()].reduce((s, r) => s + r.cost_usd, 0);
  return [...byOwner.values()]
    .map((r) => ({
      owner: r.owner,
      kind: r.kind,
      cost_usd: round(r.cost_usd, 4),
      share_pct: total > 0 ? round((r.cost_usd / total) * 100, 1) : 0,
    }))
    .sort((a, b) => b.cost_usd - a.cost_usd || a.owner.localeCompare(b.owner));
}
