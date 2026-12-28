// Cloud cost report read model (docs/prd/cloud-cost-review-prd.md F1, F4 and 6.1; docs/plan/
// cloud-cost-review-plan.md 4.2 and 4.5, unit CC1): one report schema, `cloud-cost-report.v1`, shared
// by every provider adapter. Built from the registered collectors (cloud/gcp-cost.js CC1; the Azure
// adapter CC11 registers the same sections); every source degrades independently into
// `unavailable.<key>` with a reason, the `fleet/spend` pattern, and absent settings still answer 200
// with the reasons. Read-only end to end: the report is built from reads only and holds identifiers
// and numbers, never tenant business content (PRD N2) or a table ref value (N4: the setting name,
// not the value, under `source.export_table_ref_setting`).
//
// Row kinds (plan 4.8, the `cloud-cost` dataset): CC1 registers `spend` and `summary`. The
// `registerCloudCostRowKind` registry is the registration point for the later units (CC2 workloads,
// CC3 models, CC4 databases and logging, CC5 findings and alerts): they add their own files and
// register there; this module and the billing adapter are not rewritten for them. A collector that
// wants to add summary columns (CC3's ledger gap, CC5's finding counts) returns them under
// `summaryPatch`, merged after every collector ran.
//
// The whole answer is cached 60 s per window (the `fleet/spend` pattern; GET /api/fleet/cloud-cost).

import {
  AZURE_COST_API_VERSION,
  AZURE_COST_COLLECTORS,
  AzureCostAdapter,
  DEFAULT_AZURE_PLANE_TAG,
  DEFAULT_AZURE_TENANT_TAG,
  normalizeAzureCostScope,
} from './cloud/azure-cost.js';
import { allocateCloudCost, litellmVertexSpendByOwner } from './cloud/gcp-allocation.js';
import { GCP_COST_COLLECTORS, GcpCostAdapter, UNATTRIBUTED } from './cloud/gcp-cost.js';
import { pickColumns, reasonOf, TtlCache } from './fleetread.js';
import { HttpError } from './http.js';

export { AZURE_COST_COLLECTORS, UNATTRIBUTED };

const DAY = 86_400_000;
const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isUsd = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0) || v === null;
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

/** Windows the route accepts: trailing 7d / 30d / 90d or calendar month-to-date (UTC). */
export const CLOUD_COST_WINDOWS = Object.freeze({
  '7d': 7,
  '30d': 30,
  '90d': 90,
  mtd: 'mtd',
});

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  dailySpikeMultiple: 2.0,
  wow7dPct: 20,
  delta30dPct: 15,
});

const RUN_RATE_BASES = Object.freeze({
  '7d': 'trailing-7d',
  '30d': 'trailing-30d',
  '90d': 'trailing-90d',
  mtd: 'month-to-date',
});

/** Resolve `[sinceMs, untilMs)` and prior equal comparison `[prevSinceMs, prevUntilMs)` in UTC. */
export function resolveCloudCostWindow(since, untilMs) {
  if (!Object.hasOwn(CLOUD_COST_WINDOWS, since)) {
    throw new HttpError(400, 'since must be 7d, 30d, 90d, or mtd');
  }
  if (since === 'mtd') {
    const u = new Date(untilMs);
    const monthStartMs = Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), 1);
    const prevMonthStartMs = Date.UTC(u.getUTCFullYear(), u.getUTCMonth() - 1, 1);
    const elapsedMs = Math.max(DAY, untilMs - monthStartMs);
    const prevMonthEndMs = Date.UTC(u.getUTCFullYear(), u.getUTCMonth(), 1);
    const prevUntilMs = Math.min(prevMonthStartMs + elapsedMs, prevMonthEndMs);
    return {
      sinceMs: monthStartMs,
      untilMs,
      prevSinceMs: prevMonthStartMs,
      prevUntilMs,
      runRateBasis: RUN_RATE_BASES.mtd,
    };
  }
  const days = CLOUD_COST_WINDOWS[since];
  const sinceMs = untilMs - days * DAY;
  return {
    sinceMs,
    untilMs,
    prevSinceMs: sinceMs - days * DAY,
    prevUntilMs: sinceMs,
    runRateBasis: RUN_RATE_BASES[since],
  };
}

/** `since` query: 30d default; accepts 7d, 30d, 90d, or mtd. */
export function parseCloudCostSince(query) {
  const v = typeof query?.get === 'function' ? query.get('since') : query?.since;
  if (v === undefined || v === null || v === '') return '30d';
  if (!Object.hasOwn(CLOUD_COST_WINDOWS, v)) {
    throw new HttpError(400, 'since must be 7d, 30d, 90d, or mtd');
  }
  return v;
}

/** `provider` query: gcp or azure. Omitted follows AXLE_CLOUD_PROVIDER, then gcp.
 * An Azure hub that passes provider=azure must not be answered from the GCP billing export. */
export function parseCloudCostProvider(query, env = process.env) {
  const v = typeof query?.get === 'function' ? query.get('provider') : query?.provider;
  if (v === undefined || v === null || v === '') {
    return String(env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase() === 'azure' ? 'azure' : 'gcp';
  }
  if (v !== 'gcp' && v !== 'azure') throw new HttpError(400, 'provider must be gcp or azure');
  return v;
}

/**
 * Compute deterministic anomaly and threshold alerts strictly over complete UTC days
 * (`day <= data_complete_through`) so an open/partial day never raises a false spike.
 */
export function computeCloudCostAlerts({
  spend,
  summary,
  dayTotalsByDay = null,
  untilMs,
  thresholds = {},
}) {
  if (!Array.isArray(spend) || !summary) return null;
  const dailySpikeX =
    Number.isFinite(Number(thresholds.dailySpikeMultiple)) &&
    Number(thresholds.dailySpikeMultiple) > 1
      ? Number(thresholds.dailySpikeMultiple)
      : DEFAULT_ALERT_THRESHOLDS.dailySpikeMultiple;
  const wow7dPct =
    Number.isFinite(Number(thresholds.wow7dPct)) && Number(thresholds.wow7dPct) > 0
      ? Number(thresholds.wow7dPct)
      : DEFAULT_ALERT_THRESHOLDS.wow7dPct;
  const delta30dPct =
    Number.isFinite(Number(thresholds.delta30dPct)) && Number(thresholds.delta30dPct) > 0
      ? Number(thresholds.delta30dPct)
      : DEFAULT_ALERT_THRESHOLDS.delta30dPct;

  const completeThrough = summary.data_complete_through || utcDate(untilMs - DAY);
  const alerts = [];

  // Daily totals for the window (complete days only) + top contributing service & namespace per day.
  const windowDays = new Map();
  const byDayService = new Map();
  const byDayNamespace = new Map();
  for (const r of spend) {
    if (!r.day || r.day > completeThrough) continue;
    const c = Number(r.cost_usd) || 0;
    windowDays.set(r.day, (windowDays.get(r.day) || 0) + c);
    const svcMap = byDayService.get(r.day) || new Map();
    svcMap.set(r.service, (svcMap.get(r.service) || 0) + c);
    byDayService.set(r.day, svcMap);
    const nsMap = byDayNamespace.get(r.day) || new Map();
    nsMap.set(r.namespace, (nsMap.get(r.namespace) || 0) + c);
    byDayNamespace.set(r.day, nsMap);
  }

  // Trailing baseline (up to 28 complete days) from dayTotalsByDay when available, else window days.
  const baselineSource =
    dayTotalsByDay && typeof dayTotalsByDay === 'object'
      ? Object.entries(dayTotalsByDay)
          .filter(([d]) => d <= completeThrough)
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-28)
          .map(([, v]) => Number(v) || 0)
      : [...windowDays.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-28)
          .map(([, v]) => v);

  const positiveBaseline = baselineSource.filter((v) => v > 0).sort((a, b) => a - b);
  if (positiveBaseline.length >= 3) {
    const mid = Math.floor(positiveBaseline.length / 2);
    const median =
      positiveBaseline.length % 2 === 1
        ? positiveBaseline[mid]
        : (positiveBaseline[mid - 1] + positiveBaseline[mid]) / 2;
    const spikeThreshold = median * dailySpikeX;
    const topKey = (m) => {
      if (!m || m.size === 0) return undefined;
      return [...m.entries()].sort((a, b) => b[1] - a[1])[0][0];
    };
    for (const [day, total] of [...windowDays.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (median > 0 && total >= spikeThreshold) {
        alerts.push({
          kind: 'daily_spike',
          day,
          value: round(total, 2),
          threshold: round(spikeThreshold, 2),
          ratio: round(total / median, 2),
          service: topKey(byDayService.get(day)),
          namespace: topKey(byDayNamespace.get(day)),
        });
      }
    }
  }

  if (typeof summary.delta_7d_pct === 'number' && summary.delta_7d_pct >= wow7dPct) {
    alerts.push({
      kind: 'wow_7d',
      value: round(summary.delta_7d_pct, 2),
      threshold: wow7dPct,
    });
  }
  if (typeof summary.delta_30d_pct === 'number' && summary.delta_30d_pct >= delta30dPct) {
    alerts.push({
      kind: 'delta_30d',
      value: round(summary.delta_30d_pct, 2),
      threshold: delta30dPct,
    });
  }
  return alerts;
}

/** `spend` row kind columns (plan 4.8) beyond row_kind / provider / snapshot_at. */
export const CLOUD_COST_SPEND_COLUMNS = Object.freeze([
  'day',
  'service',
  'sku_group',
  'namespace',
  'cost_usd',
]);
/** `summary` row kind columns: one row per provider. */
export const CLOUD_COST_SUMMARY_COLUMNS = Object.freeze([
  'total_30d_usd',
  'prev_30d_usd',
  'delta_30d_pct',
  'total_7d_usd',
  'prev_7d_usd',
  'delta_7d_pct',
  'data_complete_through',
  'llm_long_context_share_pct',
  'ledger_gap_usd',
  'ledger_gap_pct',
  'ledger_gap_cause',
  'findings_open',
  'findings_low_risk_usd',
  'not_verified_count',
]);

export const CLOUD_COST_ROW_KINDS = [];
/** Registration point for later units (plan CC2-CC5): { kind, columns, rows(report) -> [...] }. */
export function registerCloudCostRowKind(def) {
  if (
    !def ||
    typeof def.kind !== 'string' ||
    !def.kind ||
    !Array.isArray(def.columns) ||
    typeof def.rows !== 'function'
  ) {
    throw new Error('a cloud cost row kind needs a kind, columns and a rows() function');
  }
  if (CLOUD_COST_ROW_KINDS.some((k) => k.kind === def.kind))
    throw new Error(`duplicate cloud cost row kind ${def.kind}`);
  CLOUD_COST_ROW_KINDS.push(def);
  return def;
}

registerCloudCostRowKind({
  kind: 'spend',
  columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_SPEND_COLUMNS]),
  rows: (report) =>
    (report.spend || []).map((r) =>
      pickColumns(
        {
          row_kind: 'spend',
          provider: report.provider,
          snapshot_at: report.source.generated_at,
          day: r.day,
          service: r.service,
          sku_group: r.sku_group,
          namespace: r.namespace,
          cost_usd: r.cost_usd,
        },
        ['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_SPEND_COLUMNS],
      ),
    ),
});

registerCloudCostRowKind({
  kind: 'summary',
  columns: Object.freeze(['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_SUMMARY_COLUMNS]),
  rows: (report) =>
    report.summary
      ? [
          pickColumns(
            {
              row_kind: 'summary',
              provider: report.provider,
              snapshot_at: report.source.generated_at,
              ...report.summary,
              llm_long_context_share_pct: report.summary.llm_long_context_share_pct ?? null,
              ledger_gap_usd: report.summary.ledger_gap_usd ?? null,
              ledger_gap_pct: report.summary.ledger_gap_pct ?? null,
              ledger_gap_cause: report.summary.ledger_gap_cause ?? null,
              findings_open: report.summary.findings_open ?? null,
              findings_low_risk_usd: report.summary.findings_low_risk_usd ?? null,
              not_verified_count: report.not_verified?.length || 0,
            },
            ['row_kind', 'provider', 'snapshot_at', ...CLOUD_COST_SUMMARY_COLUMNS],
          ),
        ]
      : [],
});

/**
 * Structural validation of one `cloud-cost-report.v1` answer (PRD F1's "schema-valid"): every section
 * null only when its source is named under `unavailable`, every present section shaped, identifiers
 * and numbers only. Returns { valid, errors }.
 */
export function validateCloudCostReport(report) {
  const errors = [];
  const need = (cond, msg) => {
    if (!cond) errors.push(msg);
  };
  need(report && typeof report === 'object' && !Array.isArray(report), 'the report is an object');
  if (errors.length) return { valid: false, errors };
  need(report.schema === 'cloud-cost-report.v1', 'schema is cloud-cost-report.v1');
  need(report.provider === 'gcp' || report.provider === 'azure', 'provider is gcp or azure');
  need(
    report.window &&
      isDay(report.window.since?.slice(0, 10)) &&
      isDay(report.window.until?.slice(0, 10)),
    'window.since / window.until are dates',
  );
  need(
    isDay(String(report.window.data_complete_through || '').slice(0, 10)) ||
      report.window.data_complete_through === null,
    'window.data_complete_through is a date or null',
  );
  need(
    Object.values(RUN_RATE_BASES).includes(report.window.run_rate_basis),
    'window.run_rate_basis is a valid basis',
  );

  need(
    report.unavailable &&
      typeof report.unavailable === 'object' &&
      !Array.isArray(report.unavailable),
    'unavailable is an object of reasons',
  );
  if (report.unavailable)
    for (const [k, v] of Object.entries(report.unavailable))
      need(typeof v === 'string' && v.length > 0, `unavailable.${k} is a reason string`);

  // The billing sections CC1 owns: null only when a source is named under `unavailable`. The sections
  // of the later units (CC2-CC5, CC11) are null until their collector registers, by design; their own
  // degradation rules are pinned by their own units' tests.
  const billed = (key, array) => {
    if (report[key] === null || report[key] === undefined) {
      need(
        report.unavailable && Object.keys(report.unavailable).length > 0,
        `${key} is null only with an unavailable reason`,
      );
      return;
    }
    if (array) need(Array.isArray(report[key]), `${key} is an array`);
  };
  billed('spend', true);
  billed('other_lines', true);
  billed('unit_prices', false);
  billed('summary', false);
  for (const key of ['workloads', 'databases', 'findings', 'alerts', 'allocation']) {
    if (report[key] !== null && report[key] !== undefined)
      need(Array.isArray(report[key]), `${key} is an array`);
  }
  if (Array.isArray(report.allocation)) {
    for (const r of report.allocation) {
      need(
        typeof r?.owner === 'string' && r.owner.length > 0 && r.owner !== UNATTRIBUTED,
        'allocation owner is a non-empty string and never unattributed',
      );
      need(
        ['direct', 'usage-share', 'overhead'].includes(r?.kind),
        'allocation kind is direct, usage-share, or overhead',
      );
      need(
        typeof r?.cost_usd === 'number' && Number.isFinite(r.cost_usd),
        'allocation cost_usd is a number',
      );
      need(
        typeof r?.share_pct === 'number' && Number.isFinite(r.share_pct),
        'allocation share_pct is a number',
      );
    }
  }
  if (Array.isArray(report.alerts)) {
    for (const a of report.alerts) {
      need(
        typeof a?.kind === 'string' &&
          ['wow_7d', 'delta_30d', 'daily_spike', 'ledger_gap'].includes(a.kind),
        'alert.kind is valid',
      );
      need(typeof a?.value === 'number' && Number.isFinite(a.value), 'alert.value is a number');
      need(
        typeof a?.threshold === 'number' && Number.isFinite(a.threshold),
        'alert.threshold is a number',
      );
    }
  }
  if (Array.isArray(report.spend)) {
    for (const r of report.spend) {
      need(isDay(r.day), 'spend day is a date');
      need(typeof r.service === 'string' && r.service, 'spend service is a string');
      need(typeof r.sku_group === 'string' && r.sku_group, 'spend sku_group is a string');
      need(
        typeof r.namespace === 'string' && r.namespace,
        `spend namespace is a string (${UNATTRIBUTED} when the label is absent)`,
      );
      need(isUsd(r.cost_usd), 'spend cost_usd is a number >= 0 or null');
    }
  }
  if (Array.isArray(report.other_lines)) {
    for (const r of report.other_lines) {
      need(typeof r.service === 'string' && r.service, 'other_lines service is a string');
      need(
        isUsd(r.spend_30d_usd) && isUsd(r.prev_30d_usd),
        'other_lines spend / prev are numbers or null',
      );
    }
  }
  for (const key of ['models', 'ledger_gap', 'logging']) {
    need(report[key] === null || typeof report[key] === 'object', `${key} is an object or null`);
  }
  need(
    report.unit_prices === null || typeof report.unit_prices === 'object',
    'unit_prices is an object or null',
  );
  if (report.unit_prices) {
    need(
      isUsd(report.unit_prices.cpu_vcpu_month_usd) && isUsd(report.unit_prices.mem_gib_month_usd),
      'unit_prices values are numbers or null',
    );
    need(
      report.unit_prices.basis === 'derived' || report.unit_prices.basis === 'list',
      'unit_prices basis is derived or list',
    );
  }
  need(
    report.summary === null || typeof report.summary === 'object',
    'summary is an object or null',
  );
  if (report.summary) {
    for (const k of ['total_30d_usd', 'prev_30d_usd', 'total_7d_usd', 'prev_7d_usd'])
      need(
        typeof report.summary[k] === 'number' && Number.isFinite(report.summary[k]),
        `summary.${k} is a number`,
      );
    for (const k of ['delta_30d_pct', 'delta_7d_pct'])
      need(
        typeof report.summary[k] === 'number' || report.summary[k] === null,
        `summary.${k} is a number or null`,
      );
    need(
      isDay(String(report.summary.data_complete_through || '').slice(0, 10)) ||
        report.summary.data_complete_through === null,
      'summary.data_complete_through is a date or null',
    );
  }
  need(Array.isArray(report.not_verified), 'not_verified is an array');
  for (const r of report.not_verified || [])
    need(
      typeof r?.what === 'string' && typeof r?.reason === 'string',
      'not_verified rows carry what and reason',
    );
  need(
    report.source &&
      typeof report.source === 'object' &&
      typeof report.source.generated_at === 'string',
    'source.generated_at is set',
  );
  need(
    typeof report.source?.export_table_ref_setting === 'string',
    'source names the export table ref setting, never the value',
  );
  return { valid: errors.length === 0, errors };
}

/** Cloud cost settings from env (PRD 6.2 & 6.4: settings, never literals; the values are fleet values). */
export function cloudCostSettingsFromEnv(env = process.env) {
  const list = (v) =>
    String(v || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  const optNum = (v) => {
    if (v === undefined || v === null || String(v).trim() === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  return {
    exportTableRefs: list(env.GCP_BILLING_EXPORT_TABLE_REFS),
    resourceExportTableRefs: list(env.GCP_BILLING_RESOURCE_EXPORT_TABLE_REFS),
    legacyProjectId: env.GCP_BILLING_LEGACY_PROJECT || '',
    otherLinesServices: list(env.GCP_COST_OTHER_SERVICES),
    namespaceLabel: env.GCP_BILLING_NAMESPACE_LABEL || 'k8s-namespace',
    azure: {
      scope: env.AZURE_COST_SCOPE || '',
      subscriptionId: env.AZURE_SUBSCRIPTION_ID || '',
      apiVersion: env.AZURE_COST_API_VERSION || AZURE_COST_API_VERSION,
      tenantTag: env.AZURE_COST_TENANT_TAG || DEFAULT_AZURE_TENANT_TAG,
      planeTag: env.AZURE_COST_PLANE_TAG || DEFAULT_AZURE_PLANE_TAG,
      otherLinesServices: list(env.AZURE_COST_OTHER_SERVICES),
      scopeSettingName: env.AZURE_COST_SCOPE
        ? 'AZURE_COST_SCOPE'
        : env.AZURE_SUBSCRIPTION_ID
          ? 'AZURE_SUBSCRIPTION_ID'
          : 'AZURE_COST_EXPORT',
    },
    alerts: {
      dailySpikeMultiple: optNum(env.CLOUD_COST_ALERT_DAILY_SPIKE_X),
      wow7dPct: optNum(env.CLOUD_COST_ALERT_WOW_7D_PCT),
      delta30dPct: optNum(env.CLOUD_COST_ALERT_DELTA_30D_PCT),
    },
  };
}

/** The hub's report service from env: absent settings are not an error, they are `unavailable` reasons. */
export function createCloudCostFromEnv({
  env = process.env,
  now = Date.now,
  fetchImpl = fetch,
  identity = null,
  fleetSpend = null,
  hubSlug = 'hub',
  slugs = [],
} = {}) {
  const settings = cloudCostSettingsFromEnv(env);
  const provider =
    String(env.AXLE_CLOUD_PROVIDER || 'gcp').toLowerCase() === 'azure' ? 'azure' : 'gcp';
  const project = env.GCP_PROJECT || '';
  const adapter = project ? new GcpCostAdapter({ project, fetchImpl }) : null;
  let azureAdapter = null;
  try {
    const scope = normalizeAzureCostScope(settings.azure.scope, settings.azure.subscriptionId);
    if (scope) {
      azureAdapter = new AzureCostAdapter({
        scope,
        apiVersion: settings.azure.apiVersion,
        identity,
        tenantId: env.AZURE_TENANT_ID || '',
        clientId: env.AZURE_CLIENT_ID || '',
        federatedTokenFile: env.AZURE_FEDERATED_TOKEN_FILE || '',
        authorityHost: env.AZURE_AUTHORITY_HOST || 'https://login.microsoftonline.com',
        fetchImpl,
      });
    }
  } catch {
    // Invalid scope/apiVersion degrades cleanly to unavailable on Azure reads rather than crashing startup.
    azureAdapter = null;
  }
  return new CloudCostReport({
    adapter,
    azureAdapter,
    settings,
    fleetSpend,
    hubSlug,
    slugs,
    config: { cacheSeconds: 60, provider },
    now,
  });
}

export class CloudCostReport {
  /** adapter: GcpCostAdapter; azureAdapter: AzureCostAdapter; settings: cloudCostSettingsFromEnv shape. */
  constructor({
    adapter = null,
    azureAdapter = null,
    settings = {},
    collectors = GCP_COST_COLLECTORS,
    azureCollectors = AZURE_COST_COLLECTORS,
    fleetSpend = null,
    hubSlug = 'hub',
    slugs = [],
    config = {},
    now = Date.now,
  } = {}) {
    this.adapter = adapter;
    this.azureAdapter = azureAdapter;
    this.settings = settings;
    this.collectors = collectors;
    this.azureCollectors = azureCollectors;
    this.fleetSpend = fleetSpend;
    this.hubSlug = hubSlug;
    this.slugs = Array.isArray(slugs) ? slugs : [];
    this.now = now;
    this.provider = config.provider || 'gcp';
    this.cache = new TtlCache({ seconds: config.cacheSeconds ?? 60, now });
  }

  /** The report of one window, cached 60 s per provider. Absent settings still answer, with `unavailable` reasons. */
  async read(since = '30d', provider = this.provider) {
    if (!Object.hasOwn(CLOUD_COST_WINDOWS, since)) {
      throw new HttpError(400, 'since must be 7d, 30d, 90d, or mtd');
    }
    if (provider !== 'gcp' && provider !== 'azure')
      throw new HttpError(400, 'provider must be gcp or azure');
    return this.cache.get(`${provider}\n${since}`, () => this.build(since, provider));
  }

  async build(since, provider = this.provider) {
    const collectors = provider === 'azure' ? this.azureCollectors : this.collectors;
    const untilMs = this.now();
    const { sinceMs, prevSinceMs, prevUntilMs, runRateBasis } = resolveCloudCostWindow(
      since,
      untilMs,
    );
    // Sections no collector has registered yet stay null (CC2-CC5 fill them through the registries).
    const sections = {
      spend: null,
      allocation: null,
      unit_prices: null,
      workloads: null,
      models: null,
      ledger_gap: null,
      databases: null,
      logging: null,
      other_lines: null,
      findings: null,
      alerts: null,
    };
    let summary = null;
    let summaryPatch = {};
    let dayTotalsByDay = null;
    let allocationInput = null;
    const notVerified = [];
    const unavailable = {};
    for (const collector of collectors) {
      let res;
      try {
        res = await collector.run({
          adapter: this.adapter,
          azureAdapter: this.azureAdapter,
          settings: this.settings,
          since,
          sinceMs,
          untilMs,
          prevSinceMs,
          prevUntilMs,
          provider,
        });
      } catch (err) {
        unavailable[collector.key] = reasonOf(err, `cloud cost source ${collector.key} unreadable`);
        continue;
      }
      if (res && typeof res.unavailable === 'string') {
        unavailable[collector.key] = res.unavailable;
        continue;
      }
      const {
        summary: s,
        summaryPatch: p,
        dayTotalsByDay: dt,
        not_verified: nv,
        allocationInput: ai,
        ...rest
      } = res || {};
      if (s && typeof s === 'object') summary = { ...(summary || {}), ...s };
      if (p && typeof p === 'object') summaryPatch = { ...summaryPatch, ...p };
      if (dt && typeof dt === 'object') dayTotalsByDay = { ...(dayTotalsByDay || {}), ...dt };
      if (Array.isArray(nv)) notVerified.push(...nv);
      if (ai && typeof ai === 'object') allocationInput = ai;
      Object.assign(sections, rest);
    }
    if (provider === 'gcp' && Array.isArray(sections.spend)) {
      const resourceRows = allocationInput?.resourceRaw || [];
      const databasesByInstance = await this.#readSqlDatabases(resourceRows);
      const litellmSpendByOwner = await this.#readLitellmSpend(since);
      const slugs =
        this.slugs.length > 0
          ? this.slugs
          : Array.isArray(this.fleetSpend?.slugs)
            ? this.fleetSpend.slugs
            : [];
      sections.allocation = allocateCloudCost({
        spendRows: allocationInput?.spendRaw || sections.spend,
        resourceRows,
        legacyProjectId: allocationInput?.legacyProjectId || this.settings?.legacyProjectId || '',
        databasesByInstance,
        loggingSources: sections.logging?.sources || [],
        litellmSpendByOwner,
        slugs,
        hubSlug: this.hubSlug,
      });
    }
    if (summary) {
      summary = { ...summary, ...summaryPatch };
      for (const k of [
        'llm_long_context_share_pct',
        'ledger_gap_usd',
        'ledger_gap_pct',
        'ledger_gap_cause',
        'findings_open',
        'findings_low_risk_usd',
      ]) {
        summary[k] = summary[k] ?? null;
      }
      summary.total_30d_usd = round(summary.total_30d_usd);
    }
    if (sections.alerts === null && Array.isArray(sections.spend) && summary) {
      sections.alerts = computeCloudCostAlerts({
        spend: sections.spend,
        summary,
        dayTotalsByDay,
        untilMs,
        thresholds: this.settings?.alerts || {},
      });
    }
    return {
      schema: 'cloud-cost-report.v1',
      provider,
      window: {
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        window: since,
        data_complete_through: summary?.data_complete_through ?? null,
        run_rate_basis: runRateBasis,
      },
      summary,
      ...sections,
      not_verified: notVerified,
      unavailable,
      source: {
        export_table_ref_setting:
          provider === 'azure'
            ? this.settings?.azure?.scopeSettingName || 'AZURE_COST_EXPORT'
            : this.settings.exportTableRefsSettingName || 'GCP_BILLING_EXPORT_TABLE_REFS',
        generated_at: new Date(untilMs).toISOString(),
        previous_run_at: null,
      },
    };
  }

  /** shape=rows: the `cloud-cost` dataset (plan 4.8), one flat array over the registered row kinds. */
  rows(report) {
    const out = [];
    for (const kind of CLOUD_COST_ROW_KINDS) out.push(...kind.rows(report));
    return out;
  }

  async #readSqlDatabases(resourceRows) {
    const out = {};
    if (!this.adapter?.project || typeof this.adapter.authed !== 'function') return out;
    const instances = new Set();
    for (const r of resourceRows || []) {
      if (r?.service !== 'Cloud SQL' || !r?.resource_name) continue;
      const raw = String(r.resource_name);
      const name = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
      if (name) instances.add(name);
    }
    for (const instance of instances) {
      try {
        const url = `https://sqladmin.googleapis.com/sql/v1beta4/projects/${encodeURIComponent(this.adapter.project)}/instances/${encodeURIComponent(instance)}/databases`;
        const res = await this.adapter.authed(url, { headers: { accept: 'application/json' } });
        if (!res?.ok) continue;
        const body = await res.json();
        out[instance] = Array.isArray(body?.items)
          ? body.items.map((d) => ({ name: d?.name || '' })).filter((d) => d.name)
          : [];
      } catch {
        // Degrade cleanly: unmapped instances fall back to platform overhead.
      }
    }
    return out;
  }

  async #readLitellmSpend(since) {
    if (!this.fleetSpend || typeof this.fleetSpend.read !== 'function') return {};
    try {
      const fleetSince = since === '7d' || since === '30d' ? since : '30d';
      const res = await this.fleetSpend.read(fleetSince);
      return litellmVertexSpendByOwner(res?.out || res, { hubSlug: this.hubSlug });
    } catch {
      return {};
    }
  }
}
