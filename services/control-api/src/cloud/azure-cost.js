// Read-only Azure cloud cost adapter (docs/prd/cloud-cost-review-prd.md F1, F3, 6.4; docs/plan/
// cloud-cost-review-plan.md 4.4, CC11): SDK-free REST over Entra Workload Identity (cloud/identity.js,
// scope `management` = https://management.azure.com/.default), calling only the Azure Cost Management
// Query API (`POST <scope>/providers/Microsoft.CostManagement/query?api-version=<pinned>`).
//
// Read-only by construction (PRD F3, N1): the adapter validates the subscription or resource-group
// scope against a strict ARM pattern, allows only `POST` to `/providers/Microsoft.CostManagement/query`
// with `type: 'ActualCost'` and `timeframe: 'Custom'`, bounds pagination (`MAX_PAGES`), and exposes
// no mutating method. Absent settings or failed Azure reads degrade into `unavailable.billingExport`
// with a safe reason string, never a crash and never leaking tokens or payloads.
//
// Azure Cost Management limits each query to at most 2 `dataset.grouping` entries. This collector
// runs three small read-only queries and combines them without double-counting:
//   1. `dayTotals`: Daily cost by `ServiceName` across the prior + current windows (summary totals,
//      7d/30d deltas, `data_complete_through`, and `other_lines`).
//   2. `spendBySku`: Daily cost by `ServiceName` + `MeterSubCategory` across the window.
//   3. `spendByOwner`: Daily cost by `ServiceName` + tenant tag (default `TagKey: axle-tenant`, or
//      `Dimension: ResourceGroupName` when configured).
// Each `(day, service, sku_group)` amount is allocated across that `(day, service)`'s owner shares so
// summing `spend` by day, by service, by SKU group, or by namespace always equals the exact billed
// total.

import { HttpError } from '../http.js';
import { Identity } from './identity.js';

export const UNATTRIBUTED = 'unattributed';
export const AZURE_COST_API_VERSION = '2023-11-01';
export const DEFAULT_MANAGEMENT_HOST = 'https://management.azure.com';
export const DEFAULT_AZURE_TENANT_TAG = 'axle-tenant';
export const DEFAULT_AZURE_PLANE_TAG = 'axle-plane';
export const DEFAULT_AZURE_OTHER_SERVICES = Object.freeze([
  'Key Vault',
  'Azure Monitor',
  'Log Analytics',
  'Container Registry',
  'Azure Database for PostgreSQL',
]);

const MAX_PAGES = 20;
const DAY = 86_400_000;
const SCOPE_RE = /^\/subscriptions\/[A-Za-z0-9-]{8,64}(\/resourceGroups\/[A-Za-z0-9._()-]{1,90})?$/;
const API_VERSION_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}(-preview)?$/;
const QUERY_PATH_SUFFIX = '/providers/Microsoft.CostManagement/query';

const round = (n, p = 6) => Math.round(Number(n) * 10 ** p) / 10 ** p;
const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const trendPct = (spend, prev) => (prev > 0 ? round(((spend - prev) / prev) * 100, 2) : null);

/** Normalize Azure Cost Management `UsageDate` (`20261002` integer/string or ISO timestamp) to `YYYY-MM-DD`. */
export function normalizeAzureDay(raw) {
  if (raw === null || raw === undefined) return '';
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return '';
}

/** Validate and normalize an Azure subscription or resource-group ARM scope. */
export function normalizeAzureCostScope(scope, subscriptionId = '') {
  const raw = String(scope || '').trim();
  const candidate = raw
    ? raw.startsWith('/')
      ? raw
      : `/subscriptions/${raw}`
    : subscriptionId
      ? `/subscriptions/${String(subscriptionId).trim()}`
      : '';
  if (!candidate) return '';
  if (!SCOPE_RE.test(candidate)) {
    throw new Error(
      `azure cost scope must be /subscriptions/<id>[/resourceGroups/<rg>]: ${candidate}`,
    );
  }
  return candidate;
}

/**
 * Build one fixed, read-only Azure Cost Management `ActualCost` query body.
 * Never allows more than 2 grouping entries (Azure API hard limit).
 */
export function azureCostQueryBody({ from, to, grouping = [], granularity = 'Daily' }) {
  if (!Array.isArray(grouping) || grouping.length > 2) {
    throw new Error('azure cost query supports at most 2 grouping dimensions');
  }
  return {
    type: 'ActualCost',
    timeframe: 'Custom',
    timePeriod: {
      from: new Date(from).toISOString(),
      to: new Date(to).toISOString(),
    },
    dataset: {
      granularity,
      aggregation: {
        totalCost: {
          name: 'PreTaxCost',
          function: 'Sum',
        },
      },
      grouping: grouping.map((g) => ({ type: g.type, name: g.name })),
    },
  };
}

/**
 * Reduce one Azure Cost Management Query response (`properties.columns` + `properties.rows`)
 * into plain row objects keyed by column name, plus `nextLink` if paginated.
 */
export function parseAzureCostResponse(body) {
  const props = body?.properties || {};
  const cols = Array.isArray(props.columns) ? props.columns : [];
  const rawRows = Array.isArray(props.rows) ? props.rows : [];
  const rows = rawRows.map((arr) => {
    const out = {};
    if (!Array.isArray(arr)) return out;
    cols.forEach((col, i) => {
      const name = col?.name || `c${i}`;
      const val = arr[i];
      if (col?.type === 'Number' && val !== null && val !== undefined && val !== '') {
        out[name] = Number(val);
      } else {
        out[name] = val === undefined ? null : val;
      }
    });
    return out;
  });
  const nextLink = typeof props.nextLink === 'string' && props.nextLink ? props.nextLink : null;
  return { rows, nextLink };
}

function costOfRow(row) {
  for (const key of ['PreTaxCost', 'CostUSD', 'Cost', 'totalCost']) {
    if (key in row && row[key] !== null && row[key] !== undefined && row[key] !== '') {
      const n = Number(row[key]);
      if (Number.isFinite(n)) return n;
    }
  }
  return 0;
}

function ownerOfRow(row, ownerColName) {
  const candidates = [ownerColName, 'TagValue', 'ResourceGroupName', 'ResourceGroup'];
  for (const key of candidates) {
    if (!key) continue;
    const raw = row[key];
    if (typeof raw === 'string' && raw.trim()) {
      const s = raw.trim();
      // Azure sometimes returns "tagKey:tagValue" or just "tagValue" for TagKey groupings.
      const idx = s.indexOf(':');
      if (idx > 0 && s.slice(0, idx) === ownerColName) {
        const tail = s.slice(idx + 1).trim();
        return tail || UNATTRIBUTED;
      }
      return s;
    }
  }
  return UNATTRIBUTED;
}

export class AzureCostAdapter {
  constructor({
    scope = '',
    subscriptionId = '',
    apiVersion = AZURE_COST_API_VERSION,
    managementHost = DEFAULT_MANAGEMENT_HOST,
    identity = null,
    tokenSource = null,
    fetchImpl = fetch,
    tenantId = '',
    clientId = '',
    federatedTokenFile = '',
    authorityHost = 'https://login.microsoftonline.com',
  } = {}) {
    this.scope = normalizeAzureCostScope(scope, subscriptionId);
    const ver = String(apiVersion || AZURE_COST_API_VERSION).trim();
    if (!API_VERSION_RE.test(ver)) {
      throw new Error(`azure cost apiVersion is invalid: ${ver}`);
    }
    this.apiVersion = ver;
    this.managementHost = String(managementHost || DEFAULT_MANAGEMENT_HOST).replace(/\/+$/, '');
    this.fetch = fetchImpl;
    this.identity =
      identity ||
      (tokenSource || !tenantId || !clientId || !federatedTokenFile
        ? null
        : new Identity({
            provider: 'azure',
            azure: { tenantId, clientId, federatedTokenFile, authorityHost },
            fetchImpl,
          }));
    this.tokenSource =
      tokenSource || (this.identity ? () => this.identity.token('management') : null);
  }

  queryUrl() {
    if (!this.scope) throw new Error('azure cost scope is not configured');
    return `${this.managementHost}${this.scope}${QUERY_PATH_SUFFIX}?api-version=${encodeURIComponent(this.apiVersion)}`;
  }

  async authed(url, init = {}) {
    if (!this.tokenSource) {
      throw new Error('azure cost identity is not configured');
    }
    const token = await this.tokenSource();
    const headers = { ...(init.headers || {}), authorization: `Bearer ${token}` };
    return this.fetch(url, { ...init, headers });
  }

  /**
   * Read-only Cost Management query with bounded pagination.
   * Only allows POST to `<managementHost><scope>/providers/Microsoft.CostManagement/query`.
   */
  async query(body) {
    if (body?.type !== 'ActualCost' || body.timeframe !== 'Custom') {
      throw new Error('azure cost query only permits ActualCost Custom reads');
    }
    const baseUrl = this.queryUrl();
    const expectedPrefix = `${this.managementHost}${this.scope}${QUERY_PATH_SUFFIX}`;
    const allRows = [];
    let url = baseUrl;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      if (!url.startsWith(expectedPrefix)) {
        throw new Error('azure cost nextLink left the Cost Management query endpoint');
      }
      const res = await this.authed(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        throw new Error(`azure cost query -> ${res.status}`);
      }
      const parsed = parseAzureCostResponse(await res.json());
      allRows.push(...parsed.rows);
      if (!parsed.nextLink) break;
      url = parsed.nextLink;
    }
    return allRows;
  }
}

const AZURE_OTHER_LINE_NOTES = {
  'Key Vault': 'platform and tenant secret vaults',
  'Azure Monitor': 'metrics, alerts and container insights',
  'Log Analytics': 'workspace log ingestion and retention',
  'Container Registry': 'image storage and replication',
  'Azure Database for PostgreSQL': 'managed PostgreSQL flexible servers',
};

/**
 * Combine daily `(service, sku_group)` rows with daily `(service, namespace)` owner shares
 * so all four dimensions stay consistent with zero double-counting.
 */
export function combineAzureSpendRows(skuRows, ownerRows, ownerColName) {
  // Build owner shares per (day, service).
  const ownerByDaySvc = new Map();
  for (const r of ownerRows) {
    const day = normalizeAzureDay(r.UsageDate);
    if (!day) continue;
    const service = String(r.ServiceName || '').trim() || 'Other';
    const ns = ownerOfRow(r, ownerColName);
    const cost = costOfRow(r);
    const key = `${day}|${service}`;
    const map = ownerByDaySvc.get(key) || new Map();
    map.set(ns, (map.get(ns) || 0) + cost);
    ownerByDaySvc.set(key, map);
  }

  const byKey = new Map();
  const add = (day, service, skuGroup, namespace, cost) => {
    const k = [day, service, skuGroup, namespace].join('|');
    const b = byKey.get(k) || {
      day,
      service,
      sku_group: skuGroup,
      namespace,
      cost_usd: 0,
    };
    b.cost_usd += cost;
    byKey.set(k, b);
  };

  for (const r of skuRows) {
    const day = normalizeAzureDay(r.UsageDate);
    if (!day) continue;
    const service = String(r.ServiceName || '').trim() || 'Other';
    const skuGroup = String(r.MeterSubCategory || r.Meter || 'Standard').trim() || 'Standard';
    const cost = costOfRow(r);
    const owners = ownerByDaySvc.get(`${day}|${service}`);
    if (!owners || owners.size === 0) {
      add(day, service, skuGroup, UNATTRIBUTED, cost);
      continue;
    }
    let ownerSum = 0;
    for (const v of owners.values()) ownerSum += v;
    if (!(ownerSum > 0)) {
      add(day, service, skuGroup, UNATTRIBUTED, cost);
      continue;
    }
    for (const [ns, nsCost] of owners.entries()) {
      const share = nsCost / ownerSum;
      add(day, service, skuGroup, ns, cost * share);
    }
  }

  return [...byKey.values()]
    .map((b) => ({ ...b, cost_usd: round(b.cost_usd) }))
    .filter((b) => b.cost_usd >= 0)
    .sort(
      (a, b) =>
        a.day.localeCompare(b.day) || b.cost_usd - a.cost_usd || a.service.localeCompare(b.service),
    );
}

function azureOtherLinesSection(
  dayServiceRows,
  { sinceDay, prevSinceDay, untilDay, otherServices },
) {
  const wanted = new Set(otherServices);
  const byService = new Map();
  for (const r of dayServiceRows) {
    const day = normalizeAzureDay(r.UsageDate);
    const service = String(r.ServiceName || '').trim();
    if (!day || !service || !wanted.has(service)) continue;
    const cost = costOfRow(r);
    const b = byService.get(service) || { service, spend_30d_usd: 0, prev_30d_usd: 0 };
    if (day >= sinceDay && day < untilDay) b.spend_30d_usd += cost;
    else if (day >= prevSinceDay && day < sinceDay) b.prev_30d_usd += cost;
    byService.set(service, b);
  }
  return [...byService.values()]
    .sort((a, b) => b.spend_30d_usd + b.prev_30d_usd - (a.spend_30d_usd + a.prev_30d_usd))
    .map((b) => ({
      service: b.service,
      spend_30d_usd: round(b.spend_30d_usd),
      prev_30d_usd: round(b.prev_30d_usd),
      trend_pct: trendPct(b.spend_30d_usd, b.prev_30d_usd),
      note: AZURE_OTHER_LINE_NOTES[b.service] || 'Azure Cost Management service line',
    }));
}

function azureSummarySection(dayServiceRows, { sinceMs, untilMs, prevSinceMs, prevUntilMs }) {
  const byDay = new Map();
  for (const r of dayServiceRows) {
    const day = normalizeAzureDay(r.UsageDate);
    if (!day) continue;
    byDay.set(day, (byDay.get(day) || 0) + costOfRow(r));
  }
  const sumBetween = (fromDay, toDay) => {
    let s = 0;
    for (const [day, cost] of byDay) if (day >= fromDay && day < toDay) s += cost;
    return round(s);
  };
  const sinceDay = utcDate(sinceMs);
  const prevSinceDay = utcDate(prevSinceMs);
  const prevUntilDay = utcDate(prevUntilMs ?? sinceMs);
  const untilDay = utcDate(untilMs);
  const d30 = utcDate(untilMs - 30 * DAY);
  const d60 = utcDate(untilMs - 60 * DAY);
  const d7 = utcDate(untilMs - 7 * DAY);
  const d14 = utcDate(untilMs - 14 * DAY);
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
  // Month-to-date projection for the current UTC calendar month.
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

/** Collectors for Azure cloud cost reports. */
export const AZURE_COST_COLLECTORS = [];
export function registerAzureCostCollector(collector) {
  if (
    !collector ||
    typeof collector.key !== 'string' ||
    !collector.key ||
    typeof collector.run !== 'function'
  ) {
    throw new Error('an azure cloud cost collector needs a key and a run() function');
  }
  if (AZURE_COST_COLLECTORS.some((c) => c.key === collector.key)) {
    throw new Error(`duplicate azure cloud cost collector ${collector.key}`);
  }
  AZURE_COST_COLLECTORS.push(collector);
  return collector;
}

registerAzureCostCollector({
  key: 'billingExport',
  async run(ctx) {
    const adapter = ctx.azureAdapter;
    const settings = ctx.settings?.azure || {};
    if (!adapter?.scope) {
      return {
        unavailable:
          'Azure cost is not configured (provider=azure requires AZURE_SUBSCRIPTION_ID or AZURE_COST_SCOPE; Cost Management Reader role is required on that scope)',
      };
    }
    if (!adapter.tokenSource) {
      return {
        unavailable:
          'Azure cost identity is not configured (provider=azure requires Azure Workload Identity: AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_FEDERATED_TOKEN_FILE)',
      };
    }
    const otherServices =
      Array.isArray(settings.otherLinesServices) && settings.otherLinesServices.length
        ? settings.otherLinesServices
        : [...DEFAULT_AZURE_OTHER_SERVICES];
    const tenantTag = settings.tenantTag || DEFAULT_AZURE_TENANT_TAG;
    const useResourceGroup = tenantTag === 'ResourceGroupName';
    const ownerGrouping = useResourceGroup
      ? { type: 'Dimension', name: 'ResourceGroupName' }
      : { type: 'TagKey', name: tenantTag };

    // Always look back at least 60 days for summary 30d/prev30d and trailing spike baselines.
    const historySinceMs = Math.min(ctx.prevSinceMs, ctx.untilMs - 60 * DAY);
    const runQuery = async (body) => {
      try {
        return await adapter.query(body);
      } catch (err) {
        throw new HttpError(502, 'azure cost management unreadable', {
          reason: String(err?.message || err),
        });
      }
    };

    const [dayServiceRows, skuRows, ownerRows] = await Promise.all([
      runQuery(
        azureCostQueryBody({
          from: historySinceMs,
          to: ctx.untilMs,
          granularity: 'Daily',
          grouping: [{ type: 'Dimension', name: 'ServiceName' }],
        }),
      ),
      runQuery(
        azureCostQueryBody({
          from: ctx.sinceMs,
          to: ctx.untilMs,
          granularity: 'Daily',
          grouping: [
            { type: 'Dimension', name: 'ServiceName' },
            { type: 'Dimension', name: 'MeterSubCategory' },
          ],
        }),
      ),
      runQuery(
        azureCostQueryBody({
          from: ctx.sinceMs,
          to: ctx.untilMs,
          granularity: 'Daily',
          grouping: [{ type: 'Dimension', name: 'ServiceName' }, ownerGrouping],
        }),
      ),
    ]);

    const spend = combineAzureSpendRows(skuRows, ownerRows, tenantTag);
    const summary = azureSummarySection(dayServiceRows, ctx);
    const other_lines = azureOtherLinesSection(dayServiceRows, {
      sinceDay: utcDate(ctx.sinceMs),
      prevSinceDay: utcDate(ctx.prevSinceMs),
      untilDay: utcDate(ctx.untilMs),
      otherServices,
    });
    const unit_prices = {
      cpu_vcpu_month_usd: null,
      mem_gib_month_usd: null,
      basis: 'list',
      window: ctx.since || '30d',
    };
    const not_verified = [];
    if (spend.length > 0 && spend.every((r) => r.namespace === UNATTRIBUTED)) {
      not_verified.push({
        what: 'namespace attribution',
        reason: useResourceGroup
          ? 'no ResourceGroupName values returned by Azure Cost Management'
          : `no Azure resources carried the ${tenantTag} tag in this window; rows are reported as unattributed`,
      });
    }
    return {
      spend,
      unit_prices,
      other_lines,
      summary,
      not_verified,
      dayTotalsByDay: dayServiceRows.reduce((acc, r) => {
        const day = normalizeAzureDay(r.UsageDate);
        if (day) acc[day] = round((acc[day] || 0) + costOfRow(r));
        return acc;
      }, {}),
    };
  },
});
