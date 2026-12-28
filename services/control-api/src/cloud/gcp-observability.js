// Cloud cost review unit CC4 (docs/plan/cloud-cost-review-plan.md 5 CC4, docs/prd/
// cloud-cost-review-prd.md F1, F2, 6.1 `databases` and `logging`, 6.2 Cloud SQL / Logging sources, 6.3
// Databases and Logs, N1, N2): the managed-databases and logging sections of `cloud-cost-report.v1`.
// Four sources, all reads on the same Workload Identity token as the billing adapter (ctx.adapter.authed;
// cloudsql.viewer, logging.viewer, monitoring.viewer per PRD Q5 — no new grant is made here):
//
//   sql        the SQL Admin instance list (tiers, availability, disk size) plus 30-day Monitoring
//              timeSeries on cloudsql.googleapis.com/database/{cpu/utilization, memory/total_usage,
//              disk/bytes_used, network/connections}, a p95 across the daily p95-aligned points, against
//              the tier ladder: candidate tier is the smallest tier whose memory carries p95 plus 25
//              percent headroom (PRD 6.3 Databases). An availability change stays high risk in the
//              finding text and is never applied here — the lever names it, the constraint spells out the
//              failure mode and offers the committed-use discount as the no-risk alternative.
//   logging    the Monitoring logging.googleapis.com/byte_count series over 7 days grouped by log,
//              namespace, container and severity (ALIGN_SUM over the window), plus sinks, buckets,
//              exclusions and retention from the Logging read API: exclusion candidates per PRD 6.3 Logs
//              (over 2 GiB per 7 days below WARNING, control-plane components, DEBUG severity) and
//              `flow_log_sampling` — the Logging read API exposes no sampling field, so the section
//              reports the unsampled default 1.0 whenever a vpc_flows stream is present and null when the
//              hub writes no flow logs; that is the number PRD 6.3 flags above 0.1.
//
// Money columns: per-instance SQL spend and the logging service line are two more fixed, parameterized
// SELECTs through the billing adapter's `jobs.query` (resource-level rows for SQL, day rows for logging),
// the CC3 precedent of a unit-local statement. Without export refs the sections still answer with null
// money columns, the CC2 pattern.
//
// Collector wiring: the two collectors and the `database` / `logging` row kinds (plan 4.8) register
// through CC1's points (registerGcpCostCollector, registerCloudCostRowKind) at import time, the CC2
// pattern; importing this module is what wires it into the report. No CC1, CC2 or CC3 file is edited.
// Every source degrades independently into `unavailable.sql` / `unavailable.logging` with a reason, never
// a crash (PRD F1, F4). Read-only by construction: GETs on the read APIs and POST `jobs.query` with fixed
// SELECTs, nothing else (PRD F2, N1; the negative test in test/cloud-cost-observability.test.js pins it).
// Identifiers and numbers only in every section (PRD N2).

import { registerCloudCostRowKind } from '../cloudcost.js';
import { pickColumns } from '../fleetread.js';
import { HttpError } from '../http.js';
import { bqRows, registerGcpCostCollector } from './gcp-cost.js';

const DAY = 86_400_000;
const TABLE_REF_RE = /^[A-Za-z0-9_.-]{3,200}$/;
const DML_RE = /\b(INSERT|UPDATE|DELETE|MERGE|CREATE|DROP|TRUNCATE|ALTER|GRANT|REVOKE)\b/i;

const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
const round2 = (n) => round(n, 2);
const toGib = (bytes) => bytes / 2 ** 30;

/** SQL Admin (read) instance list endpoint (PRD 6.2: tiers and availability from the SQL Admin API). */
export function sqlInstancesEndpoint(project) {
  return `https://sqladmin.googleapis.com/sql/v1beta4/projects/${encodeURIComponent(project)}/instances`;
}

/** Monitoring v3 timeSeries list endpoint (read): the Cloud SQL metrics and the logging byte counts. */
export function monitoringTimeSeriesEndpoint(project) {
  return `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(project)}/timeSeries`;
}

/** Sinks, exclusions and bucket views (with retention) from the Logging read API (PRD 6.2). */
export function loggingSinksEndpoint(project) {
  return `https://logging.googleapis.com/v2/projects/${encodeURIComponent(project)}/sinks`;
}
export function loggingExclusionsEndpoint(project) {
  return `https://logging.googleapis.com/v2/projects/${encodeURIComponent(project)}/exclusions`;
}
export function loggingBucketsEndpoint(project) {
  return `https://logging.googleapis.com/v2/projects/${encodeURIComponent(project)}/locations/global/buckets`;
}

/**
 * One read-only Monitoring timeSeries GET: a fixed metric-type filter over the window, one alignment
 * (the SQL metrics take the daily p95 aligner over 30 days, byte_count the window SUM over 7 days).
 */
export function monitoringTimeSeriesUrl(
  project,
  { metricType, sinceMs, untilMs, alignmentPeriod, aligner },
) {
  const type = String(metricType || '');
  if (!type || /["\\]/.test(type)) throw new Error('a monitoring metric type is required');
  const q = new URLSearchParams({
    filter: `metric.type = "${type}"`,
    'interval.startTime': new Date(sinceMs).toISOString(),
    'interval.endTime': new Date(untilMs).toISOString(),
    'aggregation.alignmentPeriod': String(alignmentPeriod),
    'aggregation.perSeriesAligner': String(aligner),
  });
  return `${monitoringTimeSeriesEndpoint(project)}?${q}`;
}

// ---------------------------------------------------------------------------
// The SQL sources: instance list and 30-day metrics

/** The billing-export service descriptions the spend SELECTs filter on (settings, never literals). */
export const DEFAULT_SQL_SERVICE = 'Cloud SQL';
export const DEFAULT_LOGGING_SERVICE = 'Cloud Logging';

/** The four Cloud SQL metrics of PRD 6.2: CPU and connections as counts / ratios, memory and disk in bytes. */
export const SQL_METRIC_TYPES = Object.freeze({
  cpu: 'cloudsql.googleapis.com/database/cpu/utilization',
  mem: 'cloudsql.googleapis.com/database/memory/total_usage',
  disk: 'cloudsql.googleapis.com/database/disk/bytes_used',
  conn: 'cloudsql.googleapis.com/database/network/connections',
});
export const LOG_BYTE_COUNT_METRIC = 'logging.googleapis.com/byte_count';

/** `databaseVersion` -> the engine word (`POSTGRES_15` -> `postgres`, `SQLSERVER_2017_STANDARD` -> `sqlserver`). */
export function engineOf(version) {
  const m = /^([A-Za-z]+)/.exec(String(version || ''));
  return m ? m[1].toLowerCase() : '';
}

/** A SQL Admin instances list -> [{ instance, engine, tier, availability, disk_gb }]; unreadable rows skip. */
export function sqlAdminInstances(body) {
  const items = Array.isArray(body?.items) ? body.items : [];
  const out = [];
  for (const it of items) {
    const instance = String(it?.name || '');
    if (!instance) continue;
    out.push({
      instance,
      engine: engineOf(it?.databaseVersion),
      tier: String(it?.settings?.tier || ''),
      availability: String(it?.settings?.availabilityType || 'ZONAL'),
      disk_gb: Number(it?.settings?.dataDiskSizeGb) > 0 ? Number(it.settings.dataDiskSizeGb) : null,
    });
  }
  return out;
}

/** One Monitoring typed value (doubleValue / int64-as-string) -> a finite number, else null. */
function pointValue(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const raw =
    v.doubleValue ?? v.floatValue ?? (v.int64Value !== undefined ? v.int64Value : v.int32Value);
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * A Monitoring timeSeries response -> [{ instance, values }], one entry per instance (database_id label)
 * with every point's value, series merged. Pure; the p95 is taken at assembly.
 */
export function sqlMetricSeries(body) {
  const out = [];
  for (const s of Array.isArray(body?.timeSeries) ? body.timeSeries : []) {
    const labels = s?.metric?.labels || {};
    const instance = String(labels.database_id || labels.instance_id || '');
    if (!instance) continue;
    const values = (Array.isArray(s?.points) ? s.points : [])
      .map((p) => pointValue(p?.value))
      .filter((v) => v !== null);
    if (!values.length) continue;
    const hit = out.find((r) => r.instance === instance);
    if (hit) hit.values.push(...values);
    else out.push({ instance, values: [...values] });
  }
  return out;
}

/** Nearest-rank p95 of a list of numbers (the method's percentile; a 30-point window gives the 29th). */
export function p95Of(values) {
  const v = (Array.isArray(values) ? values : [])
    .map(Number)
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.max(0, Math.ceil(0.95 * v.length) - 1)];
}

/** A billing-export resource id -> the Cloud SQL instance name (`//cloudsql.googleapis.com/.../instances/hub-primary` -> `hub-primary`). */
export function instanceOfResourceId(resourceId) {
  const seg =
    String(resourceId || '')
      .split(/[:/]/)
      .filter(Boolean)
      .pop() || '';
  return seg;
}

// ---------------------------------------------------------------------------
// The tier ladder and the candidate rule (PRD 6.3 Databases)

/**
 * The Cloud SQL tier ladder, ascending by memory (a setting, `sqlTiers`, can override it): the two
 * shared-core tiers below the db-custom ones, so a small instance can step down to a shared-core
 * candidate. Memory in GiB: db-custom-N-M carries M MiB.
 */
export const SQL_TIERS = Object.freeze([
  Object.freeze({ id: 'db-f1-micro', memory_gib: 0.6, vcpu: 0.2, shared_core: true }),
  Object.freeze({ id: 'db-g1-small', memory_gib: 1.7, vcpu: 0.6, shared_core: true }),
  Object.freeze({ id: 'db-custom-1-3840', memory_gib: 3.75, vcpu: 1, shared_core: false }),
  Object.freeze({ id: 'db-custom-2-8192', memory_gib: 8, vcpu: 2, shared_core: false }),
  Object.freeze({ id: 'db-custom-4-16384', memory_gib: 16, vcpu: 4, shared_core: false }),
  Object.freeze({ id: 'db-custom-8-32768', memory_gib: 32, vcpu: 8, shared_core: false }),
]);

/** The memory headroom the candidate tier must carry beyond p95 (PRD 6.3: 25 percent). */
export const SQL_HEADROOM_PCT = 25;

/** The memory a candidate tier must carry: p95 x (1 + headroom). */
export function needGibOf(memP95Gib, headroomPct = SQL_HEADROOM_PCT) {
  if (typeof memP95Gib !== 'number' || !Number.isFinite(memP95Gib)) return null;
  return round(memP95Gib * (1 + headroomPct / 100), 4);
}

/**
 * The candidate tier (PRD 6.3 Databases): the smallest tier on the ladder whose memory carries p95 plus
 * the headroom. `tiers` may be unsorted; returns the tier object or null when no tier carries it.
 */
export function candidateTier(tiers, memP95Gib, headroomPct = SQL_HEADROOM_PCT) {
  const need = needGibOf(memP95Gib, headroomPct);
  if (need === null) return null;
  const ladder = (Array.isArray(tiers) ? tiers : [])
    .filter(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        t.id &&
        Number.isFinite(Number(t.memory_gib)) &&
        Number(t.memory_gib) > 0,
    )
    .map((t) => ({ ...t, memory_gib: Number(t.memory_gib) }))
    .sort((a, b) => a.memory_gib - b.memory_gib);
  return ladder.find((t) => t.memory_gib >= need) || null;
}

/**
 * The lever, candidate tier and constraint of one instance (PRD 6.3: an availability change is always
 * high risk with the failure mode spelled out and is NOT applied; a committed-use discount is the
 * no-risk alternative). Pure — the pinned rule the rows carry.
 */
function sqlLever({ tier, availability, memP95Gib, memPct, cpuP95, cand, ladder, headroomPct }) {
  if (memP95Gib === null) {
    return {
      candidate_tier: null,
      lever: null,
      constraint: 'no memory metric over the window, so no candidate tier is proposed',
    };
  }
  const need = needGibOf(memP95Gib, headroomPct);
  const smaller = [...ladder].reverse().find((t) => t.memory_gib < need) || null;
  const cpuPct =
    typeof cpuP95 === 'number' && Number.isFinite(cpuP95) ? round(cpuP95 * 100, 1) : null;
  const ofTier = tier ? `the ${tier.memory_gib} GiB tier` : 'a tier not in the ladder';
  if (cand && tier && cand.id === tier.id) {
    if (availability === 'REGIONAL') {
      return {
        candidate_tier: cand.id,
        lever: 'availability REGIONAL',
        constraint: `memory p95 ${memPct} percent of ${ofTier}: p95 plus ${headroomPct} percent headroom needs ${need} GiB${smaller ? `, so the smaller ${smaller.id} (${smaller.memory_gib} GiB) is ruled out` : ''}; a REGIONAL to ZONAL availability change is high risk (a zone loss takes the instance down while it fails over) and is not applied, a 1-year committed-use discount is the no-risk alternative`,
      };
    }
    return {
      candidate_tier: cand.id,
      lever: 'committed-use discount',
      constraint: `memory p95 ${memPct} percent of ${ofTier}: the tier already carries p95 plus ${headroomPct} percent headroom (needs ${need} GiB), so no tier change; a committed-use discount is the no-risk alternative`,
    };
  }
  if (cand) {
    if (tier && cand.memory_gib > tier.memory_gib) {
      return {
        candidate_tier: cand.id,
        lever: `tier ${cand.id}`,
        constraint: `memory p95 ${memPct ?? 'unknown'} percent of ${ofTier}: p95 plus ${headroomPct} percent headroom needs ${need} GiB and the current tier does not carry it, the candidate ${cand.id} (${cand.memory_gib} GiB) does; plan the upsize in a maintenance window`,
      };
    }
    return {
      candidate_tier: cand.id,
      lever: `tier ${cand.id}${cand.shared_core ? ' (shared core)' : ''}`,
      constraint: `cpu p95 ${cpuPct ?? 'unknown'} percent and memory p95 ${memPct ?? 'unknown'} percent of ${ofTier}: p95 plus ${headroomPct} percent headroom needs ${need} GiB and the ${cand.shared_core ? 'shared-core ' : ''}${cand.id} (${cand.memory_gib} GiB) carries it${cand.shared_core ? '; shared-core capacity is capped, so migrate in a maintenance window' : ''}`,
    };
  }
  return {
    candidate_tier: null,
    lever: 'larger tier',
    constraint: `p95 plus ${headroomPct} percent headroom needs ${need} GiB and no tier in the ladder carries it, so a larger tier is the lever to review`,
  };
}

const metricOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * The `databases` rows (PRD 6.1): one per instance, the four p95s against the instance tier (memory and
 * disk as percent of tier / disk size), the candidate tier, lever and constraint per PRD 6.3, and the
 * 30-day spend when the billing export answered (null money otherwise). Ranked by spend, worst first.
 */
export function assembleDatabases(
  instances,
  metrics,
  { spend = null, tiers = SQL_TIERS, headroomPct = SQL_HEADROOM_PCT } = {},
) {
  const ladder = (Array.isArray(tiers) ? tiers : [])
    .filter(
      (t) =>
        t &&
        typeof t.id === 'string' &&
        t.id &&
        Number.isFinite(Number(t.memory_gib)) &&
        Number(t.memory_gib) > 0,
    )
    .map((t) => ({ ...t, memory_gib: Number(t.memory_gib) }))
    .sort((a, b) => a.memory_gib - b.memory_gib);
  const rows = [];
  for (const i of Array.isArray(instances) ? instances : []) {
    const instance = String(i?.instance || '');
    if (!instance) continue;
    const cpuP95 = metricOrNull(metrics?.cpu?.[instance]);
    const memP95Bytes = metricOrNull(metrics?.mem?.[instance]);
    const diskP95Bytes = metricOrNull(metrics?.disk?.[instance]);
    const connP95 = metricOrNull(metrics?.conn?.[instance]);
    const memP95Gib = memP95Bytes === null ? null : round(toGib(memP95Bytes), 4);
    const diskP95Gib = diskP95Bytes === null ? null : round(toGib(diskP95Bytes), 4);
    const tier = ladder.find((t) => t.id === i.tier) || null;
    const memPct = tier && memP95Gib !== null ? round2((memP95Gib / tier.memory_gib) * 100) : null;
    const diskPct =
      Number(i.disk_gb) > 0 && diskP95Gib !== null
        ? round2((diskP95Gib / Number(i.disk_gb)) * 100)
        : null;
    rows.push({
      instance,
      engine: String(i.engine || ''),
      tier: String(i.tier || ''),
      availability: String(i.availability || 'ZONAL'),
      cpu_p95: cpuP95 === null ? null : round(cpuP95, 4),
      mem_p95_pct: memPct,
      disk_used_pct: diskPct,
      conn_p95: connP95 === null ? null : round2(connP95),
      spend_30d_usd: spend ? (spend[instance] ?? null) : null,
      ...sqlLever({
        tier,
        availability: String(i.availability || 'ZONAL'),
        memP95Gib,
        memPct,
        cpuP95,
        cand: candidateTier(ladder, memP95Gib, headroomPct),
        ladder,
        headroomPct,
      }),
    });
  }
  return rows.sort(
    (a, b) =>
      (b.spend_30d_usd ?? -1) - (a.spend_30d_usd ?? -1) || a.instance.localeCompare(b.instance),
  );
}

// ---------------------------------------------------------------------------
// The logging sources: byte_count, sinks, exclusions, retention, the exclusion rule

/** Severity order of the exclusion rule (PRD 6.3 Logs: `below WARNING`, DEBUG its own candidate class). */
export const SEVERITY_RANK = Object.freeze({
  DEFAULT: 0,
  DEBUG: 1,
  INFO: 2,
  NOTICE: 3,
  WARNING: 4,
  ERROR: 5,
  CRITICAL: 6,
  ALERT: 7,
  EMERGENCY: 8,
});

export function severityRank(severity) {
  const k = String(severity || 'DEFAULT').toUpperCase();
  return Object.hasOwn(SEVERITY_RANK, k) ? SEVERITY_RANK[k] : SEVERITY_RANK.DEFAULT;
}

const CONTROL_PLANE_COMPONENTS = Object.freeze([
  'kubelet',
  'container-runtime',
  'kube-apiserver',
  'kube-controller-manager',
  'kube-scheduler',
  'kube-proxy',
]);

/** True for a control-plane source (PRD 6.3 Logs): a kube-system namespace or a control-plane component. */
export function isControlPlaneSource(source) {
  const s = source || {};
  if (/kube-system/.test(String(s.namespace || ''))) return true;
  const c = String(s.container || '').toLowerCase();
  const log = String(s.log || '').toLowerCase();
  return CONTROL_PLANE_COMPONENTS.includes(c) || CONTROL_PLANE_COMPONENTS.includes(log);
}

/** Exclusion threshold: a source over this many GiB per 7 days, below WARNING, is a candidate (PRD 6.3). */
export const LOG_EXCLUSION_THRESHOLD_GIB = 2;

/**
 * One logging source -> its exclusion candidate flag (PRD 6.3 Logs): DEBUG severity always, control-plane
 * components always, and any source over the threshold GiB per 7 days below WARNING. Pure.
 */
export function candidateExclusionOf(source, { thresholdGib = LOG_EXCLUSION_THRESHOLD_GIB } = {}) {
  const s = source || {};
  if (severityRank(s.severity) === SEVERITY_RANK.DEBUG) return true;
  if (isControlPlaneSource(s)) return true;
  const gib = Number.isFinite(Number(s.gib_7d)) ? Number(s.gib_7d) : toGib(Number(s.bytes) || 0);
  return gib > thresholdGib && severityRank(s.severity) < SEVERITY_RANK.WARNING;
}

/**
 * The flow-log sampling rate the section reports: the Logging read API and the byte_count metric carry no
 * sampling field, so an unsampled stream (every record counted, the default) reads as 1.0 whenever a
 * vpc_flows source is present, and null when the hub writes no flow logs — the number PRD 6.3 flags above
 * 0.1 (the CC5 finding); 0.1 is the candidate.
 */
export const FLOW_LOG_DEFAULT_SAMPLING = 1;

export function flowLogSamplingOf(sources) {
  return (Array.isArray(sources) ? sources : []).some((s) =>
    /vpc_flows/i.test(String(s?.log || '')),
  )
    ? FLOW_LOG_DEFAULT_SAMPLING
    : null;
}

/** A byte_count response -> one row per log x namespace x container x severity, bytes summed over the window. */
export function logBytesBySource(body) {
  const byKey = new Map();
  for (const s of Array.isArray(body?.timeSeries) ? body.timeSeries : []) {
    const labels = s?.metric?.labels || {};
    const bytes = (Array.isArray(s?.points) ? s.points : []).reduce(
      (acc, p) => acc + (pointValue(p?.value) || 0),
      0,
    );
    const row = {
      log: String(labels.log || ''),
      namespace: String(labels.namespace || ''),
      container: String(labels.container || ''),
      severity: String(labels.severity || 'DEFAULT'),
      bytes,
    };
    const key = [row.log, row.namespace, row.container, row.severity].join('\u0001');
    const hit = byKey.get(key);
    if (hit) hit.bytes += bytes;
    else byKey.set(key, row);
  }
  return [...byKey.values()];
}

/** Logging read API list answers, reduced: sinks and exclusions keep name / destination / filter. */
export function loggingSinks(body) {
  return (Array.isArray(body?.sinks) ? body.sinks : [])
    .filter((s) => s && typeof s.name === 'string' && s.name)
    .map((s) => ({
      name: String(s.name),
      destination: String(s.destination || ''),
      filter: String(s.filter || ''),
    }));
}
export function loggingExclusions(body) {
  return (Array.isArray(body?.exclusions) ? body.exclusions : [])
    .filter((e) => e && typeof e.name === 'string' && e.name)
    .map((e) => ({ name: String(e.name), filter: String(e.filter || '') }));
}
export function loggingBuckets(body) {
  return (Array.isArray(body?.buckets) ? body.buckets : [])
    .filter((b) => b && typeof b.name === 'string' && b.name)
    .map((b) => ({
      name: String(b.name),
      retentionDays: Number.isFinite(Number(b.retentionDays)) ? Number(b.retentionDays) : null,
    }));
}

/** The retention that governs the hub's own logs: the `_Default` bucket's days, null when it is not listed. */
export function defaultRetentionDays(buckets) {
  const d = (Array.isArray(buckets) ? buckets : []).find((b) => b?.name === '_Default');
  return d ? d.retentionDays : null;
}

/**
 * The `logging` section (PRD 6.1): `by_source` ranked by GiB with the candidate flag per source, the
 * stored estimate (the 7-day rate over the retention window, capped at 30 days), the service-line spend,
 * retention, the existing exclusions and the sinks as read, and `flow_log_sampling`. Pure.
 */
export function assembleLogging(
  sources,
  {
    spend_30d_usd = null,
    sinks = [],
    exclusions = [],
    retentionDays = null,
    thresholdGib = LOG_EXCLUSION_THRESHOLD_GIB,
  } = {},
) {
  const by_source = (Array.isArray(sources) ? sources : [])
    .map((s) => {
      const gib = round2(toGib(Number(s?.bytes) || 0));
      return {
        log: String(s?.log || ''),
        namespace: String(s?.namespace || ''),
        container: String(s?.container || ''),
        severity: String(s?.severity || 'DEFAULT'),
        gib_7d: gib,
        candidate_exclusion: candidateExclusionOf(s, { thresholdGib }),
      };
    })
    .sort(
      (a, b) =>
        b.gib_7d - a.gib_7d ||
        a.log.localeCompare(b.log) ||
        a.namespace.localeCompare(b.namespace) ||
        a.container.localeCompare(b.container) ||
        a.severity.localeCompare(b.severity),
    );
  const gib7 = round2(by_source.reduce((s, r) => s + r.gib_7d, 0));
  const days = Math.min(retentionDays ?? 30, 30);
  return {
    stored_30d_gib: round2((gib7 / 7) * days),
    spend_30d_usd: spend_30d_usd === null ? null : round2(spend_30d_usd),
    retention_days: retentionDays,
    exclusions,
    sinks,
    by_source,
    flow_log_sampling: flowLogSamplingOf(sources),
  };
}

// ---------------------------------------------------------------------------
// The spend SELECTs (the CC3 precedent: a unit-local statement through the billing adapter's jobs.query)

const tableRefOf = (ref) => {
  const r = String(ref || '');
  if (!TABLE_REF_RE.test(r) || r.includes('`'))
    throw new Error(`billing export table ref is not a plain dataset.table name: ${r}`);
  return r;
};

/**
 * The fixed per-instance SQL spend SELECT (PRD 6.2, resource-level rows): day x resource x cost over the
 * window for one service, parameterized. A plain SELECT over a validated table ref — the only statement
 * this module can build for BigQuery beside the logging one, so no DML is possible.
 */
export function gcpSqlSpendSql(tableRef) {
  return `-- axle-cloud-cost: sql-by-instance
SELECT
  DATE(usage_start_time) AS day,
  resource.id AS resource_id,
  SUM(cost) + COALESCE(SUM((SELECT SUM(c.amount) FROM UNNEST(credits) AS c)), 0) AS cost_usd
FROM \`${tableRefOf(tableRef)}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
  AND service.description = @sql_service
GROUP BY day, resource_id
ORDER BY day ASC`;
}

/** The fixed logging service-line SELECT: day x cost over the window, one service, parameterized. */
export function gcpLoggingSpendSql(tableRef) {
  return `-- axle-cloud-cost: logging-spend
SELECT
  DATE(usage_start_time) AS day,
  SUM(cost) + COALESCE(SUM((SELECT SUM(c.amount) FROM UNNEST(credits) AS c)), 0) AS cost_usd
FROM \`${tableRefOf(tableRef)}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
  AND service.description = @logging_service
GROUP BY day
ORDER BY day ASC`;
}

/** True when a statement this module can build is a plain read-only SELECT (the negative test's guard). */
export function isReadOnlyObservabilitySql(sql) {
  const body = String(sql || '')
    .replace(/^--[^\n]*\n/, '')
    .trim();
  return /^SELECT\b/i.test(body) && !DML_RE.test(body);
}

const scalarParam = (name, type, value) => ({
  name,
  parameterType: { type },
  parameterValue: { value: String(value) },
});

const exportRefs = (settings) =>
  Array.isArray(settings?.exportTableRefs) ? settings.exportTableRefs.filter(Boolean) : [];

/** The per-instance SQL spend map (instance -> 30-day USD), or null when the export is not configured. */
async function sqlSpendFor(ctx, settings) {
  const refs = exportRefs(settings);
  if (!refs.length || !ctx.adapter?.project) return null;
  const params = [
    scalarParam('since', 'TIMESTAMP', new Date(ctx.sinceMs).toISOString()),
    scalarParam('until', 'TIMESTAMP', new Date(ctx.untilMs).toISOString()),
    scalarParam('sql_service', 'STRING', settings.sqlService || DEFAULT_SQL_SERVICE),
  ];
  const out = {};
  for (const ref of refs) {
    for (const r of bqRows(await ctx.adapter.query(gcpSqlSpendSql(ref), params))) {
      const instance = instanceOfResourceId(r.resource_id);
      if (!instance) continue;
      out[instance] = round2((out[instance] || 0) + (Number(r.cost_usd) || 0));
    }
  }
  return out;
}

/** The 30-day logging service-line spend, or null when the export is not configured. */
async function loggingSpendFor(ctx, settings) {
  const refs = exportRefs(settings);
  if (!refs.length || !ctx.adapter?.project) return null;
  const params = [
    scalarParam('since', 'TIMESTAMP', new Date(ctx.sinceMs).toISOString()),
    scalarParam('until', 'TIMESTAMP', new Date(ctx.untilMs).toISOString()),
    scalarParam('logging_service', 'STRING', settings.loggingService || DEFAULT_LOGGING_SERVICE),
  ];
  let total = 0;
  for (const ref of refs) {
    for (const r of bqRows(await ctx.adapter.query(gcpLoggingSpendSql(ref), params)))
      total += Number(r.cost_usd) || 0;
  }
  return round2(total);
}

// ---------------------------------------------------------------------------
// Row kinds (plan 4.8) and collectors (registerGcpCostCollector, the CC1 registration points)

/** `database` row kind columns (plan 4.8) beyond row_kind / provider / snapshot_at. */
export const DATABASE_COLUMNS = Object.freeze([
  'instance',
  'engine',
  'tier',
  'availability',
  'cpu_p95',
  'mem_p95_pct',
  'disk_used_pct',
  'conn_p95',
  'spend_30d_usd',
  'candidate_tier',
  'lever',
]);
/** `logging` row kind columns (plan 4.8): the by-source grain. */
export const LOGGING_SOURCE_COLUMNS = Object.freeze([
  'log',
  'namespace',
  'container',
  'severity',
  'gib_7d',
  'candidate_exclusion',
]);

let rowKindsRegistered = false;
function registerObservabilityRowKinds() {
  if (rowKindsRegistered) return;
  registerCloudCostRowKind({
    kind: 'database',
    columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...DATABASE_COLUMNS]),
    rows: (report) =>
      (report.databases || []).map((r) =>
        pickColumns(
          {
            row_kind: 'database',
            provider: report.provider,
            snapshot_at: report.source.generated_at,
            instance: r.instance,
            engine: r.engine,
            tier: r.tier,
            availability: r.availability,
            cpu_p95: r.cpu_p95,
            mem_p95_pct: r.mem_p95_pct,
            disk_used_pct: r.disk_used_pct,
            conn_p95: r.conn_p95,
            spend_30d_usd: r.spend_30d_usd,
            candidate_tier: r.candidate_tier,
            lever: r.lever,
          },
          ['row_kind', 'provider', 'snapshot_at', ...DATABASE_COLUMNS],
        ),
      ),
  });
  registerCloudCostRowKind({
    kind: 'logging',
    columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...LOGGING_SOURCE_COLUMNS]),
    rows: (report) =>
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      ((report.logging && report.logging.by_source) || []).map((r) =>
        pickColumns(
          {
            row_kind: 'logging',
            provider: report.provider,
            snapshot_at: report.source.generated_at,
            log: r.log,
            namespace: r.namespace,
            container: r.container,
            severity: r.severity,
            gib_7d: r.gib_7d,
            candidate_exclusion: r.candidate_exclusion === true,
          },
          ['row_kind', 'provider', 'snapshot_at', ...LOGGING_SOURCE_COLUMNS],
        ),
      ),
  });
  rowKindsRegistered = true;
}

registerObservabilityRowKinds();

registerGcpCostCollector({
  key: 'sql',
  async run(ctx) {
    const settings = ctx.settings || {};
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!ctx.adapter || !ctx.adapter.project) {
      return {
        unavailable:
          'Cloud SQL tiers and 30-day metrics are not configured (GCP_PROJECT: the SQL Admin instance list and the Monitoring timeSeries reads need a project)',
      };
    }
    const project = ctx.adapter.project;
    let instances;
    try {
      const res = await ctx.adapter.authed(sqlInstancesEndpoint(project), {
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`sqladmin instances -> ${res.status}`);
      instances = sqlAdminInstances(await res.json());
    } catch (err) {
      throw new HttpError(502, 'sql instances unreadable', { reason: String(err?.message || err) });
    }
    const metrics = {};
    try {
      const read = async (name) => {
        const res = await ctx.adapter.authed(
          monitoringTimeSeriesUrl(project, {
            metricType: SQL_METRIC_TYPES[name],
            sinceMs: ctx.sinceMs,
            untilMs: ctx.untilMs,
            alignmentPeriod: '86400s',
            aligner: 'ALIGN_PERCENTILE_95',
          }),
          { headers: { accept: 'application/json' } },
        );
        if (!res.ok) throw new Error(`monitoring timeSeries ${name} -> ${res.status}`);
        const out = {};
        for (const s of sqlMetricSeries(await res.json())) out[s.instance] = p95Of(s.values);
        return out;
      };
      const [cpu, mem, disk, conn] = await Promise.all(['cpu', 'mem', 'disk', 'conn'].map(read));
      Object.assign(metrics, { cpu, mem, disk, conn });
    } catch (err) {
      throw new HttpError(502, 'sql metrics unreadable', { reason: String(err?.message || err) });
    }
    // The billing read rides the same source as the billing collector: its failure is that collector's
    // reason; here it leaves the money column null, the CC2 pattern.
    const spend = await sqlSpendFor(ctx, settings).catch(() => null);
    return {
      databases: assembleDatabases(instances, metrics, {
        spend,
        tiers:
          Array.isArray(settings.sqlTiers) && settings.sqlTiers.length
            ? settings.sqlTiers
            : SQL_TIERS,
        headroomPct:
          Number(settings.sqlHeadroomPct) > 0 ? Number(settings.sqlHeadroomPct) : SQL_HEADROOM_PCT,
      }),
    };
  },
});

registerGcpCostCollector({
  key: 'logging',
  async run(ctx) {
    const settings = ctx.settings || {};
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!ctx.adapter || !ctx.adapter.project) {
      return {
        unavailable:
          'logging bytes, sinks and exclusions are not configured (GCP_PROJECT: the Monitoring byte_count and the Logging read API need a project)',
      };
    }
    const project = ctx.adapter.project;
    let sources;
    try {
      const res = await ctx.adapter.authed(
        monitoringTimeSeriesUrl(project, {
          metricType: LOG_BYTE_COUNT_METRIC,
          sinceMs: ctx.untilMs - 7 * DAY,
          untilMs: ctx.untilMs,
          alignmentPeriod: '604800s',
          aligner: 'ALIGN_SUM',
        }),
        { headers: { accept: 'application/json' } },
      );
      if (!res.ok) throw new Error(`monitoring timeSeries bytes -> ${res.status}`);
      sources = logBytesBySource(await res.json());
    } catch (err) {
      throw new HttpError(502, 'logging bytes unreadable', { reason: String(err?.message || err) });
    }
    let sinks;
    let exclusions;
    let retentionDays;
    try {
      const read = async (url) => {
        const res = await ctx.adapter.authed(url, { headers: { accept: 'application/json' } });
        if (!res.ok) throw new Error(`${url} -> ${res.status}`);
        return res.json();
      };
      sinks = loggingSinks(await read(loggingSinksEndpoint(project)));
      exclusions = loggingExclusions(await read(loggingExclusionsEndpoint(project)));
      retentionDays = defaultRetentionDays(
        loggingBuckets(await read(loggingBucketsEndpoint(project))),
      );
    } catch (err) {
      throw new HttpError(502, 'logging sinks and exclusions unreadable', {
        reason: String(err?.message || err),
      });
    }
    const spend = await loggingSpendFor(ctx, settings).catch(() => null);
    return {
      logging: assembleLogging(sources, { spend_30d_usd: spend, sinks, exclusions, retentionDays }),
    };
  },
});
