import { type HubClientOptions, type HubResult, hubClient } from './control-api';

export const SPEND_WINDOWS = ['24h', '7d', '30d'] as const;
export type SpendWindow = (typeof SPEND_WINDOWS)[number];

export function parseSpendWindow(raw: string | string[] | null | undefined): SpendWindow {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return (SPEND_WINDOWS as readonly string[]).includes(v ?? '') ? (v as SpendWindow) : '24h';
}

export interface SpendBucket {
  spendUsd: number;
  requests?: number;
  tokens?: number;
  promptTokens?: number;
  completionTokens?: number;
}

export interface BudgetPrincipalPolicy {
  agentDefaultUsd?: number | null;
  agents?: Record<string, number>;
  perCronDailyUsd?: number | null;
  jobs?: Record<string, number>;
  humanDefaultUsd?: number | null;
  humans?: Record<string, number>;
}

export interface BudgetKey {
  alias: string;
  maxBudget?: number | null;
  spend?: number | null;
  budgetDuration?: string | null;
  budgetResetAt?: string | null;
}

/** `GET /api/fleet/spend` (control-api openapi FleetSpend). */
export interface FleetSpend {
  since?: string;
  until?: string;
  window?: SpendWindow;
  /** `aggregate` (LiteLLM daily aggregates, exact) or `spend-logs` (the fallback walk, capped). */
  source?: 'aggregate' | 'spend-logs';
  /** UTC dates of an aggregate read, inclusive; null on spend logs. */
  dateRange?: { start: string; end: string } | null;
  truncated?: boolean;
  tenants: {
    slug: string;
    spendUsd: number;
    requests?: number;
    tokens?: number;
    promptTokens?: number;
    completionTokens?: number;
    byKey?: Record<string, SpendBucket>;
    byModel?: Record<string, SpendBucket>;
    byPersona?: Record<string, SpendBucket>;
    byJob?: Record<string, SpendBucket>;
    /** Human id after the `human:` tag (`kc:`, `mm:`, `msteams:`, `email:`). */
    byUser?: Record<string, SpendBucket>;
    budget?: {
      monthlyUsd?: number | null;
      source?: string | null;
      alertPercent?: number;
      softAlertUsd?: number | null;
      softAlert?: boolean | null;
      /** The LiteLLM team is over its cap; null when unknown (budgetUnknown). */
      hardStop?: boolean | null;
      /** Aliases of the tenant's keys at or over their own cap (only those keys are refused). */
      keyCapped?: string[];
      /** Why the period state cannot be known (budget policy missing, LiteLLM team unreadable); null when it can. */
      budgetUnknown?: string | null;
      budgetDuration?: string | null;
      team?: {
        maxBudget?: number | null;
        spend?: number | null;
        budgetDuration?: string | null;
        budgetResetAt?: string | null;
      } | null;
      keys?: BudgetKey[];
      policy?: {
        hardStop?: boolean;
        onExhaustion?: 'block' | 'warn-only' | 'throttle' | string;
        principals?: BudgetPrincipalPolicy | null;
      } | null;
    } | null;
  }[];
  /** Tenant x key alias x model x persona over the window. Absent on older answers; never a key value. */
  groups?: {
    tenant: string;
    keyAlias: string;
    model: string;
    persona: string;
    spendUsd: number;
    requests?: number;
    tokens?: number;
    promptTokens?: number;
    completionTokens?: number;
  }[];
  /** Per-source reasons; `team` is per tenant ({slug: reason}) for LiteLLM team reads that failed. */
  unavailable?: Record<string, string | Record<string, string>>;
}

/** One model row from `GET /api/llm-proxy/models` (catalog stripped of credentials). */
export interface LlmCatalogModel {
  name: string;
  provider: string;
  upstream: string | null;
  inAllowlist: boolean | null;
  costs: { inputPerToken: number | null; outputPerToken: number | null } | null;
  limits: { maxInputTokens: number | null; maxOutputTokens: number | null } | null;
  tenantVisible: boolean | null;
}

export interface LlmCatalog {
  count: number;
  allowlistTier: string | null;
  models: LlmCatalogModel[];
}

/** One line for the "Partly available" notice; per-tenant maps are spelled out tenant by tenant. */
export function unavailableText(unavailable: FleetSpend['unavailable']): string {
  return Object.entries(unavailable ?? {})
    .flatMap(([k, v]) =>
      typeof v === 'string'
        ? [`${k}: ${v}`]
        : v && typeof v === 'object'
          ? Object.entries(v).map(([slug, why]) => `${k} ${slug}: ${String(why)}`)
          : [],
    )
    .join('; ');
}

/** `GET /api/llm/keys` (openapi LlmKey); never a key value. */
export interface LlmKeys {
  keys: {
    alias: string | null;
    tenant: string | null;
    maxBudget: number | null;
    spend: number | null;
    budgetDuration: string | null;
    budgetResetAt: string | null;
    blocked?: boolean;
  }[];
}

export interface HubKeyRow {
  alias: string;
  count: number;
  maxBudget: number | null;
  spend: number | null;
  budgetDuration: string | null;
  budgetResetAt: string | null;
  blocked: boolean;
}

/** One `fleet-spend` dataset row (`GET /api/fleet/spend?shape=rows`). Never a key value. */
export interface FleetSpendDay {
  tenant: string;
  day: string;
  keyAlias: string;
  model: string;
  persona: string;
  spendUsd: number;
  requests: number;
  tokens?: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Parse `shape=rows`. Null when the body is not that array (the default object shape included). */
export function parseSpendDays(data: unknown): FleetSpendDay[] | null {
  if (!Array.isArray(data)) return null;
  const out: FleetSpendDay[] = [];
  for (const row of data) {
    if (!row || typeof row !== 'object') return null;
    const r = row as Record<string, unknown>;
    const spend = typeof r.spend_usd === 'number' ? r.spend_usd : Number(r.spend_usd);
    const requests = typeof r.requests === 'number' ? r.requests : Number(r.requests);
    const tokens = typeof r.tokens === 'number' ? r.tokens : Number(r.tokens);
    if (
      typeof r.tenant !== 'string' ||
      typeof r.day !== 'string' ||
      !DAY_RE.test(r.day) ||
      !Number.isFinite(spend)
    )
      return null;
    out.push({
      tenant: r.tenant,
      day: r.day,
      keyAlias: typeof r.key_alias === 'string' && r.key_alias ? r.key_alias : 'unattributed',
      model: typeof r.model === 'string' && r.model ? r.model : 'unattributed',
      persona: typeof r.persona === 'string' && r.persona ? r.persona : 'unattributed',
      spendUsd: spend,
      requests: Number.isFinite(requests) ? requests : 0,
      tokens: Number.isFinite(tokens) && tokens >= 0 ? tokens : 0,
    });
  }
  return out;
}

export interface SpendModel {
  window: SpendWindow;
  spend: HubResult<FleetSpend>;
  hubKeys: HubResult<HubKeyRow[]>;
  /**
   * Day-level rows for the charts. Absent unless the caller asked: Today refreshes every 120 s and must not
   * take a second copy of the spend read (the walk is the heavy one; the day shape is a cache hit after it).
   */
  series?: HubResult<FleetSpendDay[]>;
}

/**
 * Hub keys: every alias that is not `tenant-<slug>[-suffix]`; per-run `runner-*` keys fold into one row
 * (plan section 3 page 2: "runner per-run keys aggregated").
 */
export function hubKeyRows(keys: LlmKeys['keys']): HubKeyRow[] {
  const rows: HubKeyRow[] = [];
  let runners: HubKeyRow | null = null;
  for (const k of keys) {
    const alias = k.alias ?? '(no alias)';
    if (alias.startsWith('tenant-')) continue;
    if (alias.startsWith('runner-')) {
      runners ??= {
        alias: 'runner-* (per-run keys)',
        count: 0,
        maxBudget: null,
        spend: 0,
        budgetDuration: null,
        budgetResetAt: null,
        blocked: false,
      };
      runners.count += 1;
      runners.spend = (runners.spend ?? 0) + (k.spend ?? 0);
      continue;
    }
    rows.push({
      alias,
      count: 1,
      maxBudget: k.maxBudget,
      spend: k.spend,
      budgetDuration: k.budgetDuration,
      budgetResetAt: k.budgetResetAt,
      blocked: Boolean(k.blocked),
    });
  }
  return runners ? [...rows, runners] : rows;
}

export interface LoadSpendOptions {
  /**
   * Also read `shape=rows` (tenant x UTC day x key x model x persona) for the trend, burn rate and hub
   * fallback share. Off by default so Today does not duplicate the spend read.
   */
  series?: boolean;
}

/** Spend page model: fleet spend for the window (`fleet:read` or `cost:read`) and hub keys (`fleet:read` or `llmproxy:read`). */
export async function loadSpend(
  window: SpendWindow,
  opts: HubClientOptions = {},
  load: LoadSpendOptions = {},
): Promise<SpendModel> {
  // Fleet spend reads LiteLLM daily aggregates (~100 ms), but its spend-log fallback takes ~25 s, past the 10 s default.
  const client = hubClient({ ...opts, timeoutMs: opts.timeoutMs ?? 45_000 });
  const keysP = client.read<LlmKeys>('/api/llm/keys', { scope: 'fleet:read' });
  const spendRaw = await client.read<FleetSpend>(`/api/fleet/spend?since=${window}`, {
    scope: 'fleet:read',
  });
  const spend =
    spendRaw.ok && !Array.isArray(spendRaw.data.tenants)
      ? {
          ok: false as const,
          status: 502,
          notice: 'Not available: the spend answer was malformed.',
        }
      : spendRaw;
  // After the summary, so the Control API's 60 s window cache serves the day shape instead of a second walk.
  const series = load.series ? await readSpendSeries(client, window, spend) : undefined;
  const keys = await keysP;
  return {
    window,
    spend,
    hubKeys: keys.ok
      ? { ok: true, data: hubKeyRows(Array.isArray(keys.data.keys) ? keys.data.keys : []) }
      : keys,
    series,
  };
}

async function readSpendSeries(
  client: ReturnType<typeof hubClient>,
  window: SpendWindow,
  spend: HubResult<FleetSpend>,
): Promise<HubResult<FleetSpendDay[]>> {
  if (!spend.ok) return spend;
  const rows = await client.read<unknown>(`/api/fleet/spend?since=${window}&shape=rows`, {
    scope: 'fleet:read',
  });
  if (!rows.ok) return rows;
  const days = parseSpendDays(rows.data);
  return days
    ? { ok: true, data: days }
    : { ok: false, status: 502, notice: 'Not available: the daily spend series was malformed.' };
}

export type SpendState =
  | 'hard-stop'
  | 'unknown'
  | 'key-capped'
  | 'soft-alert'
  | 'within'
  | 'no-budget';

/** Words for a budget state. The badge color only repeats this text. */
export const STATE_LABEL = {
  'hard-stop': 'Hard stop: the team is over its cap, LiteLLM refuses its calls',
  unknown: 'Unknown',
  'key-capped': "Key capped: LiteLLM refuses that key's calls",
  'soft-alert': 'Soft alert reached',
  within: 'Within budget',
  'no-budget': 'No budget set',
} as const;

/**
 * Budget state from the Control API flags (team spend over the period), never recomputed from window spend.
 * `unknown` when the Control API could not read the budget (budgetUnknown): a failed read is never "within".
 * `hard-stop` is the team over its cap; `key-capped` only some of the tenant's keys.
 */
export function spendState(budget: FleetSpend['tenants'][number]['budget']): SpendState {
  if (!budget) return 'no-budget';
  if (budget.hardStop) return 'hard-stop';
  if (budget.budgetUnknown) return 'unknown';
  const capped = (budget.keyCapped?.length ?? 0) > 0;
  if (budget.monthlyUsd == null && budget.team?.maxBudget == null)
    return capped ? 'key-capped' : 'no-budget';
  if (budget.softAlert) return 'soft-alert';
  if (capped) return 'key-capped';
  return 'within';
}

/** Optional LiteLLM model catalog (`GET /api/llm-proxy/models`) for provider attribution & unit pricing. */
export async function loadLlmCatalog(opts: HubClientOptions = {}): Promise<HubResult<LlmCatalog>> {
  const client = hubClient(opts);
  const res = await client.read<LlmCatalog>('/api/llm-proxy/models', { scope: 'llmproxy:read' });
  if (!res.ok) return res;
  const models = Array.isArray(res.data?.models) ? res.data.models : [];
  return {
    ok: true,
    data: {
      count: typeof res.data?.count === 'number' ? res.data.count : models.length,
      allowlistTier: typeof res.data?.allowlistTier === 'string' ? res.data.allowlistTier : null,
      models,
    },
  };
}
