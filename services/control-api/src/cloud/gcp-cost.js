// Read-only GCP cloud cost adapter (docs/prd/cloud-cost-review-prd.md F2 and 6.2, docs/plan/
// cloud-cost-review-plan.md 4.3, unit CC1): SDK-free REST in the gcp.js style, BigQuery `jobs.query`
// over the billing export with fixed parameterized SELECTs only, so no DML is possible (PRD N1:
// read-only by construction; the negative test in test/cloud_cost.test.js pins it). The adapter holds
// no cloud credential of its own: it rides the same Workload Identity metadata token as GcpClient.
//
// Collector registry (plan CC1's registration point): the billing export collector below is the only
// one CC1 registers. Later units (CC2 compute, CC3 models, CC4 databases and logging) add their own
// files and `registerGcpCostCollector` from there; this billing module is not rewritten for them.
// Settings (env, never literals; PRD 6.2): export table refs (one or more, `GCP_BILLING_EXPORT_TABLE_REFS`),
// the legacy project id (`GCP_BILLING_LEGACY_PROJECT`), the `other_lines` service set
// (`GCP_COST_OTHER_SERVICES`), the namespace label key (`GCP_BILLING_NAMESPACE_LABEL`). Absent settings
// mean the collector answers `unavailable.billingExport` with a reason, never a request, never a crash.

import { HttpError } from '../http.js';

export const UNATTRIBUTED = 'unattributed';
/** Hours basis of the derived per-month unit prices: `usage.pricing_unit` vCPU-hour / gib-hour x 730. */
export const HOURS_PER_MONTH = 730;
/** Default `other_lines` service set when GCP_COST_OTHER_SERVICES is unset (PRD 6.2 query 4). */
export const DEFAULT_OTHER_LINES_SERVICES = Object.freeze([
  'Secret Manager',
  'Compute Engine',
  'Monitoring',
]);

const BIGQUERY_HOST = 'https://bigquery.googleapis.com';
const TABLE_REF_RE = /^[A-Za-z0-9_.-]{3,200}$/;

const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * The five fixed, parameterized SELECTs of the billing collector (PRD 6.2 queries 1-5; the Vertex tier
 * and SQL / logging detail SELECTs join with CC3 / CC4 through the registry). The `-- axle-cloud-cost:`
 * label names each statement; the table ref is the only inlined setting (BigQuery cannot parameterize
 * table names) and is validated by TABLE_REF_RE. Every statement is a plain SELECT: the module has no
 * other request shape, so it cannot mutate anything.
 */
const SQLS = {
  spendByDay: (t) => `-- axle-cloud-cost: spend-by-day
SELECT
  DATE(usage_start_time) AS day,
  project.id AS project,
  service.description AS service,
  sku.description AS sku_group,
  (SELECT l.value FROM UNNEST(labels) AS l WHERE l.key = @namespace_label) AS namespace,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_usd
FROM \`${t}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
GROUP BY day, project, service, sku_group, namespace
ORDER BY day ASC, cost_usd DESC`,

  dayTotals: (t) => `-- axle-cloud-cost: day-totals
SELECT
  DATE(usage_start_time) AS day,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_usd
FROM \`${t}\`
WHERE usage_start_time >= @prev_since AND usage_start_time < @until
GROUP BY day
ORDER BY day ASC`,

  gkeByNamespace: (t) => `-- axle-cloud-cost: gke-by-namespace
SELECT
  (SELECT l.value FROM UNNEST(labels) AS l WHERE l.key = @namespace_label) AS namespace,
  sku.description AS sku_group,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_usd,
  SUM(usage.amount_in_pricing_units) AS usage_units,
  ANY_VALUE(usage.pricing_unit) AS pricing_unit
FROM \`${t}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
  AND service.description = 'Kubernetes Engine'
GROUP BY namespace, sku_group
ORDER BY cost_usd DESC`,

  otherLines: (t) => `-- axle-cloud-cost: other-lines
SELECT
  service.description AS service,
  sku.description AS sku_group,
  SUM(IF(usage_start_time >= @since, cost, 0)) + SUM(IF(usage_start_time >= @since, IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0), 0)) AS cost_30d,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_60d
FROM \`${t}\`
WHERE usage_start_time >= @prev_since AND usage_start_time < @until
  AND service.description IN UNNEST(@other_services)
GROUP BY service, sku_group
ORDER BY cost_60d DESC`,

  legacyProject: (t) => `-- axle-cloud-cost: legacy-project
SELECT
  project.id AS project,
  service.description AS service,
  SUM(IF(usage_start_time >= @since, cost, 0)) + SUM(IF(usage_start_time >= @since, IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0), 0)) AS cost_30d,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_60d
FROM \`${t}\`
WHERE usage_start_time >= @prev_since AND usage_start_time < @until
  AND project.id = @legacy_project
GROUP BY project, service
ORDER BY cost_60d DESC`,

  resourceSpend: (t) => `-- axle-cloud-cost: resource-spend
SELECT
  project.id AS project,
  service.description AS service,
  resource.name AS resource_name,
  (SELECT l.value FROM UNNEST(labels) AS l WHERE l.key = @namespace_label) AS namespace,
  SUM(cost) + SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) AS c), 0)) AS cost_usd
FROM \`${t}\`
WHERE usage_start_time >= @since AND usage_start_time < @until
  AND service.description IN ('Cloud SQL', 'Cloud Storage')
GROUP BY project, service, resource_name, namespace
ORDER BY cost_usd DESC`,
};

/** One assembled statement by name, for the read-only negative test and the fixture dispatch. */
export function gcpCostSql(name, tableRef) {
  const build = SQLS[name];
  const ref = String(tableRef || '');
  if (typeof build !== 'function') throw new Error(`unknown cloud cost query ${name}`);
  if (!TABLE_REF_RE.test(ref) || ref.includes('`'))
    throw new Error(`billing export table ref is not a plain dataset.table name: ${ref}`);
  return build(ref);
}

const scalarParam = (name, type, value) => ({
  name,
  parameterType: { type },
  parameterValue: { value: String(value) },
});
const arrayParam = (name, itemType, values) => ({
  name,
  parameterType: { type: 'ARRAY', arrayType: { type: itemType } },
  parameterValue: { arrayValues: values.map((v) => ({ value: String(v) })) },
});

/**
 * A BigQuery `jobs.query` response reduced to plain objects: schema field name -> typed cell
 * (numbers for numeric types, strings for the rest, null for null). `jobComplete: false` (a query
 * still running) reads as no rows yet.
 */
export function bqRows(body) {
  const fields = Array.isArray(body?.schema?.fields) ? body.schema.fields : [];
  if (body?.jobComplete === false) return [];
  const cells = (r) => (Array.isArray(r?.f) ? r.f : Array.isArray(r) ? r : []);
  const value = (f, v) => {
    if (v === null || v === undefined) return null;
    const t = String(f?.type || '').toUpperCase();
    if (['INT64', 'INTEGER', 'FLOAT', 'FLOAT64', 'NUMERIC', 'BIGNUMERIC', 'DOUBLE'].includes(t))
      return Number(v);
    return String(v);
  };
  return (Array.isArray(body?.rows) ? body.rows : []).map((r) => {
    const out = {};
    cells(r).forEach((c, i) => {
      const raw = c && typeof c === 'object' && 'v' in c ? c.v : c;
      out[fields[i]?.name || `f${i}`] = value(fields[i], raw);
    });
    return out;
  });
}

export class GcpCostAdapter {
  /** project: the project `jobs.query` runs in (`bigquery.jobUser`, PRD decision 2). */
  constructor({ project, fetchImpl = fetch, tokenSource } = {}) {
    this.project = project || '';
    this.fetch = fetchImpl;
    this.tokenSource = tokenSource || (() => this.metadataToken());
    this.cached = null;
  }

  async metadataToken() {
    if (this.cached && this.cached.exp - 60_000 > Date.now()) return this.cached.token;
    const res = await this.fetch(
      'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'metadata-flavor': 'Google' } },
    );
    if (!res.ok) throw new Error(`metadata token: ${res.status}`);
    const body = await res.json();
    this.cached = { token: body.access_token, exp: Date.now() + body.expires_in * 1000 };
    return this.cached.token;
  }

  async authed(url, init = {}) {
    const token = await this.tokenSource();
    const headers = { ...(init.headers || {}), authorization: `Bearer ${token}` };
    return this.fetch(url, { ...init, headers });
  }

  /** One read-only `jobs.query` call: fixed SELECT + named parameters, no destination, no DDL. */
  async query(sql, queryParameters = []) {
    const res = await this.authed(
      `${BIGQUERY_HOST}/bigquery/v2/projects/${encodeURIComponent(this.project)}/queries`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: sql, useLegacySql: false, queryParameters }),
      },
    );
    if (!res.ok) throw new Error(`bigquery jobs.query -> ${res.status}`);
    return res.json();
  }
}

/** Section builders of the billing collector: schema `cloud-cost-report.v1` fields (PRD 6.1). */

function spendSection(rows) {
  const byKey = new Map();
  for (const r of rows) {
    const day = String(r.day || '');
    if (!day) continue;
    const namespace = r.namespace ? String(r.namespace) : UNATTRIBUTED;
    const key = [day, r.service, r.sku_group, namespace].join('|');
    const b = byKey.get(key) || {
      day,
      service: String(r.service || ''),
      sku_group: String(r.sku_group || ''),
      namespace,
      cost_usd: 0,
    };
    b.cost_usd += num(r.cost_usd) || 0;
    byKey.set(key, b);
  }
  return [...byKey.values()]
    .map((b) => ({ ...b, cost_usd: round(b.cost_usd) }))
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) || b.cost_usd - a.cost_usd || a.service.localeCompare(b.service),
    );
}

/** Derived unit prices: SUM(cost) / SUM(usage) per pricing unit x HOURS_PER_MONTH (PRD 6.2 query 2). */
function unitPricesSection(rows) {
  const price = (unit) => {
    const rs = rows.filter((r) => String(r.pricing_unit || '').toLowerCase() === unit);
    const cost = rs.reduce((s, r) => s + (num(r.cost_usd) || 0), 0);
    const usage = rs.reduce((s, r) => s + (num(r.usage_units) || 0), 0);
    return usage > 0 ? round((cost / usage) * HOURS_PER_MONTH, 4) : null;
  };
  return {
    cpu_vcpu_month_usd: price('vcpu-hour'),
    mem_gib_month_usd: price('gib-hour'),
    basis: 'derived',
    window: 'trailing-30d',
  };
}

const OTHER_LINE_NOTES = {
  'Secret Manager': 'minted token and provisioned secret versions',
  'Compute Engine': 'workstation VM',
  Monitoring: 'Prometheus samples',
};
const trendPct = (spend, prev) => (prev > 0 ? round(((spend - prev) / prev) * 100, 2) : null);

function otherLinesSection(rows) {
  const byService = new Map();
  for (const r of rows) {
    const b = byService.get(r.service) || {
      service: String(r.service || ''),
      spend_30d_usd: 0,
      prev_30d_usd: 0,
    };
    const w = num(r.cost_30d) || 0;
    b.spend_30d_usd += w;
    b.prev_30d_usd += (num(r.cost_60d) || 0) - w;
    byService.set(r.service, b);
  }
  return [...byService.values()].map((b) => ({
    service: b.service,
    spend_30d_usd: round(b.spend_30d_usd),
    prev_30d_usd: round(b.prev_30d_usd),
    trend_pct: trendPct(b.spend_30d_usd, b.prev_30d_usd),
    note: OTHER_LINE_NOTES[b.service] || 'billing export service line',
  }));
}

/** The legacy project line (PRD 6.2 query 5): its own row in other_lines while it still bills. */
function legacyLineSection(rows) {
  if (!rows.length) return null;
  const spend = rows.reduce((s, r) => s + (num(r.cost_30d) || 0), 0);
  const prev = rows.reduce((s, r) => s + (num(r.cost_60d) || 0) - (num(r.cost_30d) || 0), 0);
  return {
    service: 'legacy project',
    spend_30d_usd: round(spend),
    prev_30d_usd: round(prev),
    trend_pct: trendPct(spend, prev),
    note: 'the legacy project still bills; the free-tier credit is split across two clusters until its shutdown completes',
  };
}

function summarySection(dayRows, { sinceMs, untilMs, prevSinceMs, prevUntilMs }) {
  const byDay = new Map();
  for (const r of dayRows) {
    const day = String(r.day || '');
    if (!day) continue;
    byDay.set(day, (byDay.get(day) || 0) + (num(r.cost_usd) || 0));
  }
  const sumBetween = (fromDay, toDay) => {
    let s = 0;
    for (const [day, cost] of byDay) if (day >= fromDay && day < toDay) s += cost;
    return round(s);
  };
  const DAY = 86_400_000;
  const sinceDay = utcDate(sinceMs);
  const prevSinceDay = utcDate(prevSinceMs);
  const prevUntilDay = utcDate(prevUntilMs ?? sinceMs);
  const untilDay = utcDate(untilMs);
  const d30 = utcDate(untilMs - 30 * DAY);
  const d60 = utcDate(untilMs - 60 * DAY);
  const d7 = utcDate(untilMs - 7 * DAY);
  const d14 = utcDate(untilMs - 14 * DAY);
  // The last day of the window is still filling in (export detail lags up to a day): a complete day
  // is any day strictly before the window end, and data_complete_through names the latest of them.
  const completeDays = [...byDay.keys()].filter((d) => d < untilDay).sort();
  const total30 = sumBetween(d30, untilDay);
  const prev30 = sumBetween(d60, d30);
  const total7 = sumBetween(d7, untilDay);
  const prev7 = sumBetween(d14, d7);
  const windowTotal = sumBetween(sinceDay, untilDay);
  const prevWindow = sumBetween(prevSinceDay, prevUntilDay);
  const completeInWindow = [...byDay.entries()].filter(([d]) => d >= sinceDay && d < untilDay);
  const completeWindowTotal = completeInWindow.reduce((s, [, c]) => s + c, 0);
  const dailyBurn =
    completeInWindow.length > 0 ? round(completeWindowTotal / completeInWindow.length, 4) : null;
  const u = new Date(untilMs);
  const monthStartDay = utcDate(Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), 1));
  const daysInMonth = new Date(Date.UTC(u.getUTCFullYear(), u.getUTCMonth() + 1, 0)).getUTCDate();
  const completeMonthDays = [...byDay.entries()].filter(
    ([d]) => d >= monthStartDay && d < untilDay,
  );
  const mtdCompleteTotal = completeMonthDays.reduce((s, [, c]) => s + c, 0);
  const mtdRemainingDays = Math.max(0, daysInMonth - completeMonthDays.length);
  const projectedMonthEnd =
    dailyBurn !== null ? round(mtdCompleteTotal + dailyBurn * mtdRemainingDays, 2) : null;
  return {
    total_30d_usd: total30,
    prev_30d_usd: prev30,
    delta_30d_pct: trendPct(total30, prev30),
    total_7d_usd: total7,
    prev_7d_usd: prev7,
    delta_7d_pct: trendPct(total7, prev7),
    window_total_usd: windowTotal,
    prev_window_usd: prevWindow,
    delta_window_pct: trendPct(windowTotal, prevWindow),
    daily_burn_usd: dailyBurn,
    projected_30d_usd: dailyBurn !== null ? round(dailyBurn * 30, 2) : null,
    projected_month_end_usd: projectedMonthEnd,
    data_complete_through: completeDays.length ? completeDays[completeDays.length - 1] : null,
  };
}

/** Collectors: one cloud source behind the report. `run(ctx)` -> `{ ...sections }` or `{ unavailable: reason }`. */
export const GCP_COST_COLLECTORS = [];
export function registerGcpCostCollector(collector) {
  if (
    !collector ||
    typeof collector.key !== 'string' ||
    !collector.key ||
    typeof collector.run !== 'function'
  ) {
    throw new Error('a cloud cost collector needs a key and a run() function');
  }
  if (GCP_COST_COLLECTORS.some((c) => c.key === collector.key))
    throw new Error(`duplicate cloud cost collector ${collector.key}`);
  GCP_COST_COLLECTORS.push(collector);
  return collector;
}

registerGcpCostCollector({
  key: 'billingExport',
  async run(ctx) {
    const settings = ctx.settings || {};
    const refs = Array.isArray(settings.exportTableRefs)
      ? settings.exportTableRefs.filter(Boolean)
      : [];
    if (!refs.length)
      return {
        unavailable:
          'billing export is not configured (GCP_BILLING_EXPORT_TABLE_REFS: one or more BigQuery billing export table refs)',
      };
    if (!ctx.adapter?.project)
      return { unavailable: 'BigQuery jobs.query needs a project (GCP_PROJECT)' };
    const namespaceLabel = settings.namespaceLabel || 'k8s-namespace';
    const otherServices =
      Array.isArray(settings.otherLinesServices) && settings.otherLinesServices.length
        ? settings.otherLinesServices
        : [...DEFAULT_OTHER_LINES_SERVICES];
    const DAY = 86_400_000;
    const since = new Date(ctx.sinceMs).toISOString();
    const until = new Date(ctx.untilMs).toISOString();
    const prevSince = new Date(ctx.prevSinceMs).toISOString();
    const historySince = new Date(Math.min(ctx.prevSinceMs, ctx.untilMs - 60 * DAY)).toISOString();
    const spendParams = [
      scalarParam('namespace_label', 'STRING', namespaceLabel),
      scalarParam('since', 'TIMESTAMP', since),
      scalarParam('until', 'TIMESTAMP', until),
    ];
    const dayParams = [
      scalarParam('prev_since', 'TIMESTAMP', historySince),
      scalarParam('until', 'TIMESTAMP', until),
    ];
    const otherParams = [
      scalarParam('prev_since', 'TIMESTAMP', prevSince),
      scalarParam('since', 'TIMESTAMP', since),
      scalarParam('until', 'TIMESTAMP', until),
      arrayParam('other_services', 'STRING', otherServices),
    ];
    const legacyParams = settings.legacyProjectId
      ? [scalarParam('legacy_project', 'STRING', settings.legacyProjectId), ...otherParams]
      : null;

    const spendRaw = [];
    const dayRaw = [];
    const gkeRaw = [];
    const otherRaw = [];
    const legacyRaw = [];
    // A failed read is one `unavailable.billingExport` reason for the whole source (the
    // `fleet/spend` pattern): the reason carries the endpoint and status, never a payload.
    const q = async (name, ref, params) => {
      try {
        return bqRows(await ctx.adapter.query(gcpCostSql(name, ref), params));
      } catch (err) {
        throw new HttpError(502, 'billing export unreadable', {
          reason: String(err?.message || err),
        });
      }
    };
    for (const ref of refs) {
      spendRaw.push(...(await q('spendByDay', ref, spendParams)));
      dayRaw.push(...(await q('dayTotals', ref, dayParams)));
      gkeRaw.push(...(await q('gkeByNamespace', ref, spendParams)));
      otherRaw.push(...(await q('otherLines', ref, otherParams)));
      if (legacyParams) legacyRaw.push(...(await q('legacyProject', ref, legacyParams)));
    }
    const resourceRefs = Array.isArray(settings.resourceExportTableRefs)
      ? settings.resourceExportTableRefs.filter(Boolean)
      : [];
    const resourceRaw = [];
    const notVerified = [];
    for (const ref of resourceRefs) {
      try {
        resourceRaw.push(
          ...bqRows(await ctx.adapter.query(gcpCostSql('resourceSpend', ref), spendParams)),
        );
      } catch (err) {
        notVerified.push({
          what: 'resource-level billing export',
          reason: String(err?.message || err),
        });
      }
    }
    const otherLines = otherLinesSection(otherRaw);
    const legacyLine = legacyLineSection(legacyRaw);
    if (legacyLine) otherLines.push(legacyLine);
    const dayTotalsByDay = {};
    for (const r of dayRaw) {
      const day = String(r.day || '');
      if (!day) continue;
      dayTotalsByDay[day] = round((dayTotalsByDay[day] || 0) + (num(r.cost_usd) || 0));
    }
    return {
      spend: spendSection(spendRaw),
      unit_prices: unitPricesSection(gkeRaw),
      other_lines: otherLines,
      summary: summarySection(dayRaw, ctx),
      dayTotalsByDay,
      ...(notVerified.length ? { not_verified: notVerified } : {}),
      allocationInput: {
        spendRaw,
        resourceRaw,
        legacyProjectId: settings.legacyProjectId || '',
      },
    };
  },
});
