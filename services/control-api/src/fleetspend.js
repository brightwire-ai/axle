// Fleet spend read model for the hub Pulse Spend page (docs/plan/hub-pulse-plan.md section 3 page 2, 4.5
// `fleet-spend`, card HP03). Spend comes from LiteLLM's daily aggregates (spendaggregate.js,
// `/user/daily/activity` with the admin key): exact per UTC day x key alias x model, ~100 ms, no row cap. Only
// when that read fails (or LITELLM_ADMIN_KEY is unset) does it fall back to one pass over the spend logs of the
// window (SpendClient.windowRollup, the same fetch and cache as GET /api/tenants/:slug/spend). The rollup is
// already grouped; this module does not materialise a row per request. A spend client that only implements
// rowsFor (tests) is still grouped here.
// `source` says which one answered ("aggregate" | "spend-logs"); a failed aggregate read is named under
// `unavailable.aggregate`.
// Windows on the aggregate are whole UTC dates: 24h = today and yesterday (2 dates; a day cannot be clipped to an
// hour, so 24h covers between 24 and 48 hours), 7d = 7 dates, 30d = 30 dates, each ending today. `since` is then
// midnight UTC of the first date and `dateRange` names the dates. On spend logs the window stays the exact hours.
// Persona on the aggregate: key x model groups stay `unattributed` (the user daily rollup has no end_user).
// byPersona, byJob and byUser are overlaid from `GET /tag/daily/activity` (request tags `agent:`, `job:`,
// `human:` joined to the key alias). Spend with no `agent:` tag is the unattributed remainder of the tenant
// total. When the tag read is empty or fails, byPersona stays the tenant total under `unattributed` and
// `notes.persona` still says the aggregate has no end_user (`unavailable.tags` names a failed tag read).
// `since=48h` skips the aggregate and walks spend logs so byPersona follows agent:<seat> (including main),
// byJob follows job:<key>, and byUser follows human tags and historical mm:/kc:/msteams: end users.
// `seats` and `jobs` on that answer are gateway keys only: `hub-agents` and exact `tenant-<slug>`
// (not chat, runner, or reviewer).
// tools/hub-seat-spend.mjs prints one row per tenant and seat.
// Budget of each tenant:
//   monthlyUsd / alertPercent  fleet `budgets` from BudgetReconciler.desired() (the reconcile policy): the team's
//                              `budgetUsd`, which a warn-only spoke (`budgets.hardStop: false`) also has where
//                              its enforced `maxBudget` is null; else the tenants registry `budgets.monthlyUsd`
//                              where it is known. softAlertUsd is the policy's own `softBudget` where it has one.
//   team                       the LiteLLM team of the spoke (or the hub) via BudgetReconciler.teamInfo
//   keys                       the tenant's virtual keys from LlmProxy.listKeyRows: alias, max_budget,
//                              budget_duration, spend, budget_reset_at (never a token)
// Tenant attribution (tenantOfKeyAlias, the L1 rule): a `tenant-<slug>[-suffix]` key alias wins (the key is minted
// by the hub, so a spoke cannot move its spend to another tenant by setting `user` or tags); on spend logs a
// non-tenant alias then tries spend.js's match (`tenant:` tag, key metadata, end user), longest slug first; other
// aliased spend (hub-agents, reviewer, runner keys and tenant keys of slugs no longer in the registry) is the
// hub's; spend with no alias and no tenant is `unattributed`.
// The whole answer is cached 60 s per window. With neither LITELLM_ADMIN_KEY nor LITELLM_SPEND_KEY the route is
// 503; a missing budget source is named under `unavailable` and the spend still answers. When a tenant's LiteLLM
// team cannot be read (the budget policy is unavailable, or teamInfo failed: `unavailable.team[slug]`), its budget
// says so (`budgetUnknown`, the reason) and softAlert / hardStop are null, never a guessed "within budget". Team
// reads run in parallel, FAN_OUT at a time. `hardStop` is the team over its cap (LiteLLM refuses every call of the
// tenant); `keyCapped` lists the tenant's keys at or over their own cap (only those keys are refused).

import { FAN_OUT, mapLimit, pickColumns, reasonOf, TtlCache } from './fleetread.js';
import { HttpError } from './http.js';
import {
  classifyAlias,
  HUB_TEAM_ID,
  keyMaxBudget,
  keySoftBudget,
  spokeTeamId,
} from './llmbudget.js';
import {
  classifySpendTag,
  humanOfRow,
  jobOfRow,
  keyAliasOfRow,
  personaOfRow,
  rowMatchesTenant,
} from './spend.js';
import { utcDate } from './spendaggregate.js';

export const SPEND_WINDOWS = Object.freeze({ '24h': 1, '48h': 2, '7d': 7, '30d': 30 });
/** UTC dates per window on the daily aggregate (24h = today and yesterday: a day cannot be clipped to an hour). */
export const WINDOW_DATES = Object.freeze({ '24h': 2, '7d': 7, '30d': 30 });
/** Windows that walk spend logs even when the daily aggregate is healthy. 48h is the hub seat readout. */
export const LOG_ONLY_WINDOWS = new Set(['48h']);
/** LiteLLM key alias of the hub gateway. Spoke gateways are exact `tenant-<slug>`. */
export const HUB_AGENTS_KEY = 'hub-agents';
export const UNATTRIBUTED = 'unattributed';

/** `fleet-spend` dataset columns (shape=rows): one row per tenant x UTC day x key alias x model x persona. */
export const FLEET_SPEND_COLUMNS = Object.freeze([
  'tenant',
  'day',
  'key_alias',
  'model',
  'persona',
  'spend_usd',
  'requests',
  'tokens',
  'budget_usd',
  'budget_duration',
  'soft_alert_pct',
  'hard_stop',
  'snapshot_at',
]);

const round = (n) => Math.round(n * 1_000_000) / 1_000_000;
const num = (v) =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const DAY = 86_400_000;

/** `since` query: 24h (default), 48h (spend-log seat readout), 7d or 30d. */
export function parseFleetSince(query) {
  const v = typeof query?.get === 'function' ? query.get('since') : query?.since;
  if (v === undefined || v === null || v === '') return '24h';
  if (!Object.hasOwn(SPEND_WINDOWS, v))
    throw new HttpError(400, 'since must be 24h, 48h, 7d or 30d');
  return v;
}

/**
 * Tenant of a key alias (L1): `tenant-<slug>[-suffix]` -> the longest matching registry slug (the hub when the slug
 * left the registry); any other alias (hub-agents, runner-*, reviewer) -> the hub; no alias -> unattributed.
 */
export function tenantOfKeyAlias(alias, slugsLongestFirst, hubSlug) {
  if (!alias) return UNATTRIBUTED;
  if (alias.startsWith('tenant-'))
    return (
      slugsLongestFirst.find((s) => alias === `tenant-${s}` || alias.startsWith(`tenant-${s}-`)) ||
      hubSlug
    );
  return hubSlug;
}

/** Tenant of a spend row: the longest matching registry slug, else the hub for an aliased key, else unattributed. */
export function tenantOfRow(row, slugsLongestFirst, hubSlug) {
  const alias = keyAliasOfRow(row);
  // The key decides. Tags and `user` are caller-set and never move a tenant key's spend elsewhere.
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (alias && alias.startsWith('tenant-'))
    return tenantOfKeyAlias(alias, slugsLongestFirst, hubSlug);
  const hit = slugsLongestFirst.find((s) => rowMatchesTenant(row, s));
  if (hit) return hit;
  return tenantOfKeyAlias(alias, slugsLongestFirst, hubSlug);
}

/** UTC date range of a window on the daily aggregate: { start, end } (YYYY-MM-DD, inclusive), ending today. */
export function windowDates(since, nowMs) {
  const n = WINDOW_DATES[since];
  if (!n) throw new HttpError(400, 'since must be 24h, 7d or 30d');
  return { start: utcDate(nowMs - (n - 1) * DAY), end: utcDate(nowMs) };
}

/** Group daily-aggregate rows ({day, keyAlias, model, spendUsd, requests, tokens, promptTokens?, completionTokens?}) like groupSpend; persona unattributed. */
export function groupAggregate(rows, { slugs, hubSlug }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const groups = new Map();
  for (const r of rows) {
    const g = {
      tenant: tenantOfKeyAlias(r.keyAlias, ordered, hubSlug),
      day: r.day,
      keyAlias: r.keyAlias || UNATTRIBUTED,
      model: r.model || UNATTRIBUTED,
      persona: UNATTRIBUTED,
    };
    const key = [g.tenant, g.day, g.keyAlias, g.model, g.persona].join('|');
    const b = groups.get(key) || { ...g, spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += r.spendUsd;
    b.requests += r.requests;
    b.tokens += r.tokens;
    if (r.promptTokens != null || r.completionTokens != null) {
      b.promptTokens = (b.promptTokens || 0) + (r.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (r.completionTokens || 0);
    }
    if (r.failedRequests != null || r.successfulRequests != null) {
      b.failedRequests = (b.failedRequests || 0) + (r.failedRequests || 0);
      b.successfulRequests = (b.successfulRequests || 0) + (r.successfulRequests || 0);
    }
    groups.set(key, b);
  }
  return [...groups.values()].map((b) => finishAttempt({ ...b, spendUsd: round(b.spendUsd) }));
}

/**
 * Fleet groups from a SpendClient rollup. Cells are already summed; nothing here rebuilds a row per
 * request. `other` is the rollup's overflow bucket and is kept as a persona, model, job or alias.
 */
export function groupsFromRollup(cells, { slugs, hubSlug }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const groups = new Map();
  const jobGroups = new Map();
  const userGroups = new Map();
  for (const c of cells || []) {
    const tenant = tenantOfRow(cellAsRow(c), ordered, hubSlug);
    const keyAlias = c.alias || UNATTRIBUTED;
    const model = c.model || UNATTRIBUTED;
    const persona = c.persona || UNATTRIBUTED;
    const gk = [tenant, c.day, keyAlias, model, persona].join('|');
    const g = groups.get(gk) || {
      tenant,
      day: c.day,
      keyAlias,
      model,
      persona,
      spendUsd: 0,
      requests: 0,
      tokens: 0,
    };
    g.spendUsd += c.spend;
    g.requests += c.requests;
    g.tokens += c.total;
    if (c.prompt != null || c.completion != null) {
      g.promptTokens = (g.promptTokens || 0) + (c.prompt || 0);
      g.completionTokens = (g.completionTokens || 0) + (c.completion || 0);
    }
    groups.set(gk, g);
    if (c.job) {
      const jk = [tenant, keyAlias, c.job, persona, model].join('|');
      const j = jobGroups.get(jk) || {
        tenant,
        keyAlias,
        job: c.job,
        persona,
        model,
        spendUsd: 0,
        requests: 0,
        tokens: 0,
      };
      j.spendUsd += c.spend;
      j.requests += c.requests;
      j.tokens += c.total;
      if (c.prompt != null || c.completion != null) {
        j.promptTokens = (j.promptTokens || 0) + (c.prompt || 0);
        j.completionTokens = (j.completionTokens || 0) + (c.completion || 0);
      }
      jobGroups.set(jk, j);
    }
    if (c.human) {
      const uk = [tenant, keyAlias, c.human].join('|');
      const u = userGroups.get(uk) || {
        tenant,
        keyAlias,
        human: c.human,
        spendUsd: 0,
        requests: 0,
        tokens: 0,
      };
      u.spendUsd += c.spend;
      u.requests += c.requests;
      u.tokens += c.total;
      if (c.prompt != null || c.completion != null) {
        u.promptTokens = (u.promptTokens || 0) + (c.prompt || 0);
        u.completionTokens = (u.completionTokens || 0) + (c.completion || 0);
      }
      userGroups.set(uk, u);
    }
  }
  return {
    groups: [...groups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) })),
    jobGroups: [...jobGroups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) })),
    userGroups: [...userGroups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) })),
  };
}

/** The tenant-match fields of a rollup cell, in the shape tenantOfRow already reads. */
function cellAsRow(c) {
  const metadata = {};
  if (c.alias) metadata.user_api_key_alias = c.alias;
  if (c.keyTenant) metadata.user_api_key_metadata = { tenant: c.keyTenant };
  return {
    tags: c.tenantTags || [],
    user: c.slugUser || '',
    endUser: c.slugEndUser || '',
    metadata,
  };
}

/** Group rows over the window: key `tenant|day|alias|model|persona` -> {spendUsd, requests, tokens}. */
export function groupSpend(rows, { slugs, hubSlug, sinceMs, untilMs }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const groups = new Map();
  for (const r of rows) {
    if (r.startMs !== null && (r.startMs < sinceMs || r.startMs > untilMs)) continue;
    const g = {
      tenant: tenantOfRow(r, ordered, hubSlug),
      day: new Date(r.startMs ?? untilMs).toISOString().slice(0, 10),
      keyAlias: keyAliasOfRow(r) || UNATTRIBUTED,
      model: r.model || UNATTRIBUTED,
      persona: personaOfRow(r) || UNATTRIBUTED,
    };
    const key = [g.tenant, g.day, g.keyAlias, g.model, g.persona].join('|');
    const b = groups.get(key) || { ...g, spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += r.spend;
    b.requests += 1;
    b.tokens += r.totalTokens;
    if (r.promptTokens || r.completionTokens) {
      b.promptTokens = (b.promptTokens || 0) + (r.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (r.completionTokens || 0);
    }
    groups.set(key, b);
  }
  return [...groups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) }));
}

/**
 * Job groups over the same window as groupSpend: tenant x key x job x persona x model.
 * Rows with no `job:` tag are skipped. A job is not a persona.
 */
export function groupJobs(rows, { slugs, hubSlug, sinceMs, untilMs }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const groups = new Map();
  for (const r of rows) {
    if (r.startMs !== null && (r.startMs < sinceMs || r.startMs > untilMs)) continue;
    const job = jobOfRow(r);
    if (!job) continue;
    const g = {
      tenant: tenantOfRow(r, ordered, hubSlug),
      keyAlias: keyAliasOfRow(r) || UNATTRIBUTED,
      job,
      persona: personaOfRow(r) || UNATTRIBUTED,
      model: r.model || UNATTRIBUTED,
    };
    const key = [g.tenant, g.keyAlias, g.job, g.persona, g.model].join('|');
    const b = groups.get(key) || { ...g, spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += r.spend;
    b.requests += 1;
    b.tokens += r.totalTokens;
    if (r.promptTokens || r.completionTokens) {
      b.promptTokens = (b.promptTokens || 0) + (r.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (r.completionTokens || 0);
    }
    groups.set(key, b);
  }
  return [...groups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) }));
}

/**
 * Human groups over the same window as groupSpend. A human is not a persona.
 * `human:<id>` tags and historical `mm:` / `kc:` / `msteams:` end users both land here.
 */
export function groupUsers(rows, { slugs, hubSlug, sinceMs, untilMs }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const groups = new Map();
  for (const r of rows) {
    if (r.startMs !== null && (r.startMs < sinceMs || r.startMs > untilMs)) continue;
    const human = humanOfRow(r);
    if (!human) continue;
    const g = {
      tenant: tenantOfRow(r, ordered, hubSlug),
      keyAlias: keyAliasOfRow(r) || UNATTRIBUTED,
      human,
    };
    const key = [g.tenant, g.keyAlias, g.human].join('|');
    const b = groups.get(key) || { ...g, spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += r.spend;
    b.requests += 1;
    b.tokens += r.totalTokens;
    if (r.promptTokens || r.completionTokens) {
      b.promptTokens = (b.promptTokens || 0) + (r.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (r.completionTokens || 0);
    }
    groups.set(key, b);
  }
  return [...groups.values()].map((b) => ({ ...b, spendUsd: round(b.spendUsd) }));
}

/**
 * Tenant of a gateway key, or null. The hub gateway is `hub-agents`. A spoke gateway is exactly
 * `tenant-<slug>` for a registry slug (longest slug, so `tenant-acme-labs` is acme-labs).
 * Suffixes such as `tenant-<slug>-chat` are not the gateway and stay out of the seat table.
 */
export function gatewayTenantOfAlias(alias, slugs, hubSlug) {
  if (alias === HUB_AGENTS_KEY) return hubSlug;
  if (typeof alias !== 'string' || !alias.startsWith('tenant-')) return null;
  const rest = alias.slice('tenant-'.length);
  return [...slugs].sort((a, b) => b.length - a.length).find((s) => rest === s) || null;
}

/**
 * One row per gateway tenant and seat: spend, requests, tokens, and the same split by model.
 * Chat keys, runner keys, and the reviewer key stay out.
 */
export function gatewaySeatTable(groups, { slugs, hubSlug }) {
  const seats = new Map();
  for (const g of groups) {
    const tenant = gatewayTenantOfAlias(g.keyAlias, slugs, hubSlug);
    if (!tenant) continue;
    const persona = g.persona || UNATTRIBUTED;
    const key = `${tenant}|${persona}`;
    const seat = seats.get(key) || {
      tenant,
      persona,
      spendUsd: 0,
      requests: 0,
      tokens: 0,
      models: new Map(),
    };
    seat.spendUsd += g.spendUsd;
    seat.requests += g.requests;
    seat.tokens += g.tokens;
    const model = g.model || UNATTRIBUTED;
    const m = seat.models.get(model) || { model, spendUsd: 0, requests: 0, tokens: 0 };
    m.spendUsd += g.spendUsd;
    m.requests += g.requests;
    m.tokens += g.tokens;
    seat.models.set(model, m);
    seats.set(key, seat);
  }
  return [...seats.values()]
    .map((s) => ({
      tenant: s.tenant,
      persona: s.persona,
      spendUsd: round(s.spendUsd),
      requests: s.requests,
      tokens: s.tokens,
      models: [...s.models.values()]
        .map((m) => ({ ...m, spendUsd: round(m.spendUsd) }))
        .sort((a, b) => b.spendUsd - a.spendUsd || a.model.localeCompare(b.model)),
    }))
    .sort(
      (a, b) =>
        a.tenant.localeCompare(b.tenant) ||
        b.spendUsd - a.spendUsd ||
        a.persona.localeCompare(b.persona),
    );
}

/** One row per gateway tenant, job, and seat. */
export function gatewayJobTable(jobGroups, { slugs, hubSlug }) {
  const jobs = new Map();
  for (const g of jobGroups) {
    const tenant = gatewayTenantOfAlias(g.keyAlias, slugs, hubSlug);
    if (!tenant) continue;
    const key = `${tenant}|${g.job}|${g.persona}`;
    const b = jobs.get(key) || {
      tenant,
      job: g.job,
      persona: g.persona,
      spendUsd: 0,
      requests: 0,
      tokens: 0,
    };
    b.spendUsd += g.spendUsd;
    b.requests += g.requests;
    b.tokens += g.tokens;
    jobs.set(key, b);
  }
  return [...jobs.values()]
    .map((b) => ({ ...b, spendUsd: round(b.spendUsd) }))
    .sort(
      (a, b) =>
        a.tenant.localeCompare(b.tenant) ||
        b.spendUsd - a.spendUsd ||
        a.job.localeCompare(b.job) ||
        a.persona.localeCompare(b.persona),
    );
}

/** Day-level groups folded over the window (tenant x key x model x persona), highest spend first. */
export function windowGroups(groups) {
  const m = new Map();
  for (const g of groups) {
    const key = [g.tenant, g.keyAlias, g.model, g.persona].join('|');
    const b = m.get(key) || {
      tenant: g.tenant,
      keyAlias: g.keyAlias,
      model: g.model,
      persona: g.persona,
      spendUsd: 0,
      requests: 0,
      tokens: 0,
    };
    b.spendUsd = round(b.spendUsd + g.spendUsd);
    b.requests += g.requests;
    b.tokens += g.tokens;
    if (g.promptTokens != null || g.completionTokens != null) {
      b.promptTokens = (b.promptTokens || 0) + (g.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (g.completionTokens || 0);
    }
    if (g.failedRequests != null || g.successfulRequests != null) {
      b.failedRequests = (b.failedRequests || 0) + (g.failedRequests || 0);
      b.successfulRequests = (b.successfulRequests || 0) + (g.successfulRequests || 0);
    }
    m.set(key, b);
  }
  return [...m.values()].map((b) => finishAttempt(b)).sort((a, b) => b.spendUsd - a.spendUsd);
}

/** Keep failedRequests only on a failed attempt that spent nothing and moved no tokens. */
function finishAttempt(b) {
  const failedOnly =
    (b.failedRequests || 0) > 0 &&
    !(b.successfulRequests > 0) &&
    (b.tokens || 0) === 0 &&
    (b.spendUsd || 0) <= 1e-9;
  if (!failedOnly) {
    delete b.failedRequests;
    delete b.successfulRequests;
  } else {
    b.successfulRequests = 0;
  }
  return b;
}

function addTo(bucket, key, g) {
  // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
  const b = (bucket[key] ||= { spendUsd: 0, requests: 0, tokens: 0 });
  b.spendUsd = round(b.spendUsd + g.spendUsd);
  b.requests += g.requests;
  b.tokens += g.tokens || 0;
  if (g.promptTokens != null || g.completionTokens != null) {
    b.promptTokens = (b.promptTokens || 0) + (g.promptTokens || 0);
    b.completionTokens = (b.completionTokens || 0) + (g.completionTokens || 0);
  }
}

/** Per-tenant totals and breakdowns from the day-level groups. */
export function tenantTotals(groups) {
  const out = new Map();
  for (const g of groups) {
    const t = out.get(g.tenant) || {
      slug: g.tenant,
      spendUsd: 0,
      requests: 0,
      tokens: 0,
      byKey: {},
      byModel: {},
      byPersona: {},
      byJob: {},
      byUser: {},
    };
    t.spendUsd = round(t.spendUsd + g.spendUsd);
    t.requests += g.requests;
    t.tokens += g.tokens;
    if (g.promptTokens != null || g.completionTokens != null) {
      t.promptTokens = (t.promptTokens || 0) + (g.promptTokens || 0);
      t.completionTokens = (t.completionTokens || 0) + (g.completionTokens || 0);
    }
    addTo(t.byKey, g.keyAlias, g);
    addTo(t.byModel, g.model, g);
    addTo(t.byPersona, g.persona, g);
    out.set(g.tenant, t);
  }
  return out;
}

/** Key budget fields, never the token. */
function keyBudget(row) {
  return {
    alias: row.key_alias,
    maxBudget: keyMaxBudget(row),
    softBudget: keySoftBudget(row),
    budgetDuration:
      typeof row.budget_duration === 'string' && row.budget_duration ? row.budget_duration : null,
    spend: num(row.spend),
    budgetResetAt: row.budget_reset_at ? String(row.budget_reset_at) : null,
  };
}

const EMPTY_TENANT = () => ({
  spendUsd: 0,
  requests: 0,
  tokens: 0,
  byKey: {},
  byModel: {},
  byPersona: {},
  byJob: {},
  byUser: {},
});

function publishTagBucket(map) {
  const out = {};
  for (const [id, b] of map || [])
    out[id] = {
      spendUsd: round(b.spendUsd),
      requests: b.requests,
      tokens: b.tokens || 0,
      ...(b.promptTokens != null || b.completionTokens != null
        ? { promptTokens: b.promptTokens || 0, completionTokens: b.completionTokens || 0 }
        : {}),
    };
  return out;
}

/**
 * Overlay byPersona / byJob / byUser from tag-daily rows onto tenant totals. Key and model totals
 * are left alone. A request is counted once per tag, so byJob can overlap byPersona; the unattributed
 * persona remainder is the tenant total minus `agent:` seats, clamped at 0. Returns `{ applied: false }`
 * when no seat, job, or human tag was present (the caller keeps the aggregate note).
 * `tier:` tags (opt-in `max` calls) land in byTier, set only on a tenant that has one; there is no
 * remainder because untagged spend is the seat's own chain.
 */
export function overlayAttribution(totals, entries, { slugs, hubSlug }) {
  const ordered = [...slugs].sort((a, b) => b.length - a.length);
  const personas = new Map();
  const jobs = new Map();
  const users = new Map();
  const tiers = new Map();
  const add = (map, tenant, id, e) => {
    const bucket = map.get(tenant) || new Map();
    const b = bucket.get(id) || { spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += e.spendUsd;
    b.requests += e.requests;
    b.tokens += e.tokens || 0;
    if (e.promptTokens != null || e.completionTokens != null) {
      b.promptTokens = (b.promptTokens || 0) + (e.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (e.completionTokens || 0);
    }
    bucket.set(id, b);
    map.set(tenant, bucket);
  };
  let agents = 0;
  let jobN = 0;
  let humanN = 0;
  for (const e of entries || []) {
    const cls = classifySpendTag(e.tag);
    if (!cls) continue;
    const tenant = tenantOfKeyAlias(e.keyAlias || '', ordered, hubSlug);
    if (cls.kind === 'agent') {
      agents += 1;
      add(personas, tenant, cls.id, e);
    } else if (cls.kind === 'job') {
      jobN += 1;
      add(jobs, tenant, cls.id, e);
    } else if (cls.kind === 'human') {
      humanN += 1;
      add(users, tenant, cls.id, e);
    } else if (cls.kind === 'tier') add(tiers, tenant, cls.id, e);
  }
  for (const t of totals.values()) {
    if (tiers.has(t.slug)) t.byTier = publishTagBucket(tiers.get(t.slug));
  }
  if (!agents && !jobN && !humanN) return { applied: false, agents, jobs: jobN, humans: humanN };
  for (const t of totals.values()) {
    if (agents) {
      const seats = publishTagBucket(personas.get(t.slug));
      let spend = 0;
      let requests = 0;
      let tokens = 0;
      for (const b of Object.values(seats)) {
        spend += b.spendUsd;
        requests += b.requests;
        tokens += b.tokens || 0;
      }
      const restSpend = round(t.spendUsd - spend);
      const restReq = t.requests - requests;
      const restTokens = Math.max(0, (t.tokens || 0) - tokens);
      if (restSpend > 1e-9 || restReq > 0)
        seats[UNATTRIBUTED] = {
          spendUsd: Math.max(0, restSpend),
          requests: Math.max(0, restReq),
          tokens: restTokens,
        };
      t.byPersona = seats;
    }
    if (jobN) t.byJob = publishTagBucket(jobs.get(t.slug));
    if (humanN) t.byUser = publishTagBucket(users.get(t.slug));
  }
  return { applied: true, agents, jobs: jobN, humans: humanN };
}

export class FleetSpend {
  /** config: { hubSlug, cacheSeconds, excludeAliases } */
  /** aggregate: SpendAggregate (LiteLLM daily activity, the primary source); spend: SpendClient (the fallback). */
  constructor({
    spend = null,
    aggregate = null,
    tenants,
    llmproxy = null,
    llmbudget = null,
    config = {},
    now = Date.now,
  }) {
    this.spend = spend;
    this.aggregate = aggregate;
    this.tenants = tenants;
    this.llmproxy = llmproxy;
    this.llmbudget = llmbudget;
    this.now = now;
    this.cfg = {
      hubSlug: config.hubSlug || 'hub',
      excludeAliases: config.excludeAliases || ['reviewer'],
    };
    this.cache = new TtlCache({ seconds: config.cacheSeconds ?? 60, now });
  }

  get enabled() {
    return Boolean(this.aggregate?.enabled || this.spend?.enabled);
  }

  /** Drop cached window snapshots so a subsequent read observes fresh budget changes immediately. */
  invalidateCache() {
    if (this.cache?.entries && typeof this.cache.entries.clear === 'function') {
      this.cache.entries.clear();
    } else if (this.cache && typeof this.cache.clear === 'function') {
      this.cache.clear();
    }
  }

  /** Fleet budgets policy: { bySlug: {slug: {monthlyUsd, alertPercent, softBudget, hardStop, onExhaustion, principals}}, spokeSlugs } or { error }. */
  async policy() {
    if (!this.llmbudget?.enabled)
      return { error: 'budget policy not configured (LITELLM_ADMIN_KEY, GitHub App, FLEET_REPO)' };
    try {
      const want = await this.llmbudget.desired();
      // `budgetUsd` is the monthly budget whether or not it is enforced; `maxBudget` is the enforced cap and is
      // null on a warn-only spoke (`budgets.hardStop: false`), which would otherwise read as "no budget".
      return {
        value: {
          bySlug: Object.fromEntries(
            want.teams.map((t) => [
              t.slug,
              {
                monthlyUsd: num(t.budgetUsd) ?? num(t.maxBudget),
                alertPercent: t.alertPercent,
                softBudget: num(t.softBudget),
                teamId: t.teamId,
                hardStop: t.hardStop !== false,
                onExhaustion: t.onExhaustion || (t.hardStop === false ? 'warn-only' : 'block'),
                principals: t.principals || {
                  agentDefaultUsd: t.agentDefaultUsd ?? null,
                  agents: t.agents || {},
                  perCronDailyUsd: t.perCronDailyUsd ?? null,
                  jobs: t.jobs || {},
                  humanDefaultUsd: t.humanDefaultUsd ?? null,
                  humans: t.humans || {},
                },
              },
            ]),
          ),
          spokeSlugs: want.spokeSlugs,
        },
      };
    } catch (err) {
      return { error: reasonOf(err, 'fleet budgets unreadable') };
    }
  }

  /** Virtual keys grouped by tenant: { bySlug: {slug: [keyBudget]} } or { error }. */
  async keys(spokeSlugs) {
    if (!this.llmproxy?.enabled)
      return { error: 'llm-proxy management not configured (LITELLM_ADMIN_KEY)' };
    try {
      const bySlug = {};
      for (const row of await this.llmproxy.listKeyRows()) {
        if (typeof row.key_alias !== 'string' || !row.key_alias) continue;
        const cls = classifyAlias(row.key_alias, {
          spokeSlugs,
          hubShared: ['hub-agents'],
          exclude: [],
        });
        const slug = cls?.kind === 'spoke' ? cls.slug : this.cfg.hubSlug;
        // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
        (bySlug[slug] ||= []).push(keyBudget(row));
      }
      for (const list of Object.values(bySlug)) list.sort((a, b) => a.alias.localeCompare(b.alias));
      return { value: { bySlug } };
    } catch (err) {
      return { error: reasonOf(err, 'llm-proxy keys unreadable') };
    }
  }

  /** LiteLLM team of one budget team id: { value } (null when the team does not exist) or { error }. */
  async team(teamId) {
    try {
      const t = await this.llmbudget.teamInfo(teamId);
      return {
        value: t
          ? {
              teamId,
              maxBudget: num(t.max_budget),
              spend: num(t.spend),
              budgetDuration: t.budget_duration || null,
              budgetResetAt: t.budget_reset_at || null,
            }
          : null,
      };
    } catch (err) {
      return { error: reasonOf(err, 'LiteLLM team unreadable') };
    }
  }

  /**
   * { budget, teamError }. `policyError` is the reason the budget policy is missing (then no team is read).
   * budgetUnknown: why the period state cannot be known (null when it can); softAlert / hardStop are then null.
   */
  async budgetOf(t, policy, keys, policyError = null) {
    const fleet = policy?.bySlug?.[t.slug] || null;
    const registry = num(t.budgets?.monthlyUsd);
    const monthlyUsd = fleet?.monthlyUsd ?? registry;
    const alertPercent = fleet?.alertPercent ?? num(t.budgets?.softAlertPercent) ?? 80;
    const teamId =
      fleet?.teamId || (t.slug === this.cfg.hubSlug ? HUB_TEAM_ID : spokeTeamId(t.slug));
    let team = null;
    let teamError = null;
    let budgetUnknown = null;
    if (policy && this.llmbudget?.enabled) {
      const res = await this.team(teamId);
      if (res.error) {
        teamError = res.error;
        budgetUnknown = `LiteLLM team ${teamId} unreadable: ${res.error}`;
      } else team = res.value;
    } else {
      budgetUnknown = policyError || 'budget policy not configured';
    }
    // The reconciler's own soft budget where it has one (it is `alertPercent` % of the budget, enforced or
    // warn-only); else the same percentage of the monthly budget.
    const softAlertUsd =
      fleet?.softBudget ?? (monthlyUsd !== null ? round((monthlyUsd * alertPercent) / 100) : null);
    const tenantKeys = keys?.bySlug?.[t.slug] || [];
    const keyCapped = tenantKeys
      .filter((k) => k.maxBudget !== null && k.spend !== null && k.spend >= k.maxBudget)
      .map((k) => k.alias);
    const teamOver = Boolean(
      team && team.maxBudget !== null && team.spend !== null && team.spend >= team.maxBudget,
    );
    const periodSpend = team?.spend ?? null;
    const hardStopPolicy = fleet ? fleet.hardStop !== false : t.budgets?.hardStop !== false;
    const budget = {
      monthlyUsd,
      source: fleet ? 'fleet' : registry !== null ? 'registry' : null,
      alertPercent,
      softAlertUsd,
      softAlert: budgetUnknown
        ? null
        : softAlertUsd !== null && periodSpend !== null
          ? periodSpend >= softAlertUsd
          : null,
      hardStop: budgetUnknown ? null : teamOver,
      keyCapped,
      budgetUnknown,
      budgetDuration:
        team?.budgetDuration ?? tenantKeys.find((k) => k.budgetDuration)?.budgetDuration ?? null,
      team,
      keys: tenantKeys,
      policy: {
        hardStop: hardStopPolicy,
        onExhaustion: fleet?.onExhaustion ?? (hardStopPolicy ? 'block' : 'warn-only'),
        principals: fleet?.principals ?? null,
      },
    };
    return { budget, teamError };
  }

  /** { out: the default shape, days: the day-level groups behind shape=rows }, cached per window. */
  async read(since) {
    if (!this.enabled)
      throw new HttpError(503, 'fleet spend unavailable', {
        reason:
          'tenant spend is not configured (LITELLM_ADMIN_KEY for daily aggregates, LITELLM_SPEND_KEY for spend logs)',
      });
    return this.cache.get(since, () => this.build(since));
  }

  /** Fold job groups into tenant.byJob (spend + requests, same shape as byPersona). */
  applyJobs(totals, jobGroups) {
    for (const j of jobGroups) {
      const t = totals.get(j.tenant);
      if (!t) continue;
      addTo(t.byJob, j.job, j);
    }
  }

  /** Fold human groups into tenant.byUser. */
  applyUsers(totals, userGroups) {
    for (const u of userGroups) {
      const t = totals.get(u.tenant);
      if (!t) continue;
      addTo(t.byUser, u.human, u);
    }
  }

  /**
   * Spend groups of the window: the daily aggregate first, the spend logs only when it fails.
   * 48h skips the aggregate and walks spend logs so byPersona and byJob follow agent: and job: tags.
   * { groups, jobGroups, userGroups, tagEntries, truncated, source, sinceMs, dateRange, unavailable }.
   * tagEntries is an array when `/tag/daily/activity` answered (possibly empty) and null when that
   * read was not attempted or failed (`unavailable.tags`).
   */
  async spendGroups(since, untilMs, slugs) {
    const unavailable = {};
    if (!LOG_ONLY_WINDOWS.has(since) && this.aggregate?.enabled) {
      const dateRange = windowDates(since, untilMs);
      try {
        const agg = await this.aggregate.rowsFor(dateRange.start, dateRange.end);
        let tagEntries = null;
        let tagTruncated = false;
        if (typeof this.aggregate.tagsFor === 'function') {
          try {
            const tags = await this.aggregate.tagsFor(
              dateRange.start,
              dateRange.end,
              agg.aliases || {},
            );
            tagEntries = tags.entries || [];
            tagTruncated = Boolean(tags.truncated);
          } catch (err) {
            unavailable.tags = reasonOf(err, 'llm proxy tag activity unreadable');
          }
        }
        return {
          groups: groupAggregate(agg.rows, { slugs, hubSlug: this.cfg.hubSlug }),
          truncated: Boolean(agg.truncated || tagTruncated),
          source: 'aggregate',
          sinceMs: Date.parse(`${dateRange.start}T00:00:00Z`),
          dateRange,
          unavailable,
          jobGroups: [],
          userGroups: [],
          tagEntries,
          notes: { persona: 'LiteLLM daily aggregates carry no end_user; persona is unattributed' },
        };
      } catch (err) {
        unavailable.aggregate = reasonOf(err, 'llm proxy daily activity unreadable');
        if (!this.spend?.enabled)
          throw new HttpError(503, 'fleet spend unavailable', { reason: unavailable.aggregate });
      }
    }
    if (LOG_ONLY_WINDOWS.has(since) && !this.spend?.enabled) {
      throw new HttpError(503, 'fleet spend unavailable', {
        reason: '48h seat readout needs spend logs (LITELLM_SPEND_KEY)',
      });
    }
    const sinceMs = untilMs - SPEND_WINDOWS[since] * DAY;
    const opts = { slugs, hubSlug: this.cfg.hubSlug, sinceMs, untilMs };
    const notes = LOG_ONLY_WINDOWS.has(since)
      ? {
          persona:
            '48h reads spend logs so byPersona follows agent:<seat>, byJob follows job:<key>, and byUser follows human: tags or a mm:/kc:/msteams: end user. 24h, 7d and 30d overlay the same tags from LiteLLM tag daily activity.',
          seats: `seats and jobs are gateway keys only: ${HUB_AGENTS_KEY} and exact tenant-<slug> (not chat, runner, or reviewer keys)`,
        }
      : {};
    const fail = (err) => {
      const logs = reasonOf(err, 'llm proxy spend logs unreadable');
      throw new HttpError(503, 'fleet spend unavailable', {
        reason: unavailable.aggregate ? `${unavailable.aggregate}; ${logs}` : logs,
      });
    };
    // The live client folds each page into a bounded rollup. A rowsFor double (the fleet tests) still
    // groups the rows it already holds; that path is not used for the proxy walk.
    if (typeof this.spend.windowRollup === 'function') {
      let rollup;
      try {
        rollup = await this.spend.windowRollup(sinceMs, untilMs);
      } catch (err) {
        fail(err);
      }
      const projected = groupsFromRollup(rollup.cells, { slugs, hubSlug: this.cfg.hubSlug });
      return {
        groups: projected.groups,
        jobGroups: projected.jobGroups,
        userGroups: projected.userGroups,
        tagEntries: null,
        truncated: Boolean(rollup.truncated),
        source: 'spend-logs',
        sinceMs,
        dateRange: null,
        unavailable,
        notes,
      };
    }
    let spendRows;
    try {
      spendRows = await this.spend.rowsFor(sinceMs, untilMs);
    } catch (err) {
      fail(err);
    }
    return {
      groups: groupSpend(spendRows.rows, opts),
      jobGroups: groupJobs(spendRows.rows, opts),
      userGroups: groupUsers(spendRows.rows, opts),
      tagEntries: null,
      truncated: Boolean(spendRows.truncated),
      source: 'spend-logs',
      sinceMs,
      dateRange: null,
      unavailable,
      notes,
    };
  }

  async build(since) {
    const untilMs = this.now();
    const list = await this.tenants.list();
    const slugs = list.map((t) => t.slug);
    const {
      groups,
      jobGroups = [],
      userGroups = [],
      tagEntries = null,
      truncated,
      source,
      sinceMs,
      dateRange,
      unavailable,
      notes: spendNotes,
    } = await this.spendGroups(since, untilMs, slugs);
    const totals = tenantTotals(groups);
    this.applyJobs(totals, jobGroups);
    this.applyUsers(totals, userGroups);
    let notes = spendNotes;
    if (Array.isArray(tagEntries)) {
      const overlay = overlayAttribution(totals, tagEntries, { slugs, hubSlug: this.cfg.hubSlug });
      if (overlay.applied) {
        notes = {
          ...notes,
          persona:
            'byPersona, byJob and byUser come from LiteLLM tag daily activity (request tags agent:, job:, human:). Key and model totals stay on the user daily aggregate. Spend with no agent: tag is byPersona.unattributed.',
        };
      }
    }
    const policy = await this.policy();
    const keys = await this.keys(policy.value?.spokeSlugs || list.map((t) => t.slug));
    if (policy.error) unavailable.budgets = policy.error;
    if (keys.error) unavailable.keys = keys.error;
    // Budget subjects: every registry tenant, then spend outside the registry (the hub's own keys when the hub is
    // not a registry row, which gets a budget, and unattributed rows, which do not).
    const known = new Set(list.map((t) => t.slug));
    const subjects = [
      ...list.map((t) => ({ t, tot: totals.get(t.slug), budgeted: true })),
      ...[...totals]
        .filter(([slug]) => !known.has(slug))
        .map(([slug, tot]) => ({ t: { slug }, tot, budgeted: slug === this.cfg.hubSlug })),
    ];
    const budgets = await mapLimit(subjects, FAN_OUT, ({ t, budgeted }) =>
      budgeted
        ? this.budgetOf(t, policy.value || null, keys.value || null, policy.error || null)
        : null,
    );
    const teamErrors = {};
    const tenants = subjects.map(({ t, tot }, i) => {
      if (budgets[i]?.teamError) teamErrors[t.slug] = budgets[i].teamError;
      return {
        ...(tot || { slug: t.slug, ...EMPTY_TENANT() }),
        budget: budgets[i]?.budget ?? null,
      };
    });
    if (Object.keys(teamErrors).length) unavailable.team = teamErrors;
    const windowed = windowGroups(groups);
    const out = {
      since: new Date(sinceMs).toISOString(),
      until: new Date(untilMs).toISOString(),
      window: since,
      generatedAt: new Date(untilMs).toISOString(),
      source,
      dateRange,
      truncated,
      tenants,
      groups: windowed,
      unavailable,
      // Expected gaps that are not outages (Pulse shows `unavailable` as a warning).
      notes,
    };
    if (source === 'spend-logs' && LOG_ONLY_WINDOWS.has(since)) {
      out.seats = gatewaySeatTable(windowed, { slugs, hubSlug: this.cfg.hubSlug });
      out.jobs = gatewayJobTable(jobGroups, { slugs, hubSlug: this.cfg.hubSlug });
    }
    return { out, days: groups };
  }

  /** shape=rows: the `fleet-spend` dataset, budget columns repeated per row of the tenant. */
  rows({ out, days }) {
    const budgets = new Map(out.tenants.map((t) => [t.slug, t.budget]));
    return days
      .slice()
      .sort(
        (a, b) =>
          a.tenant.localeCompare(b.tenant) || a.day.localeCompare(b.day) || b.spendUsd - a.spendUsd,
      )
      .map((g) => {
        const b = budgets.get(g.tenant) || null;
        return pickColumns(
          {
            tenant: g.tenant,
            day: g.day,
            key_alias: g.keyAlias,
            model: g.model,
            persona: g.persona,
            spend_usd: g.spendUsd,
            requests: g.requests,
            tokens: g.tokens,
            budget_usd: b?.monthlyUsd ?? null,
            budget_duration: b?.budgetDuration ?? null,
            soft_alert_pct: b?.alertPercent ?? null,
            hard_stop: b ? b.hardStop : null,
            snapshot_at: out.generatedAt,
          },
          FLEET_SPEND_COLUMNS,
        );
      });
  }
}
