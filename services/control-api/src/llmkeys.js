// LiteLLM virtual keys as the hub Pulse Spend and LiteLLM pages read them (docs/plan/hub-pulse-plan.md
// section 3 pages 2 and 6, card HP03): the same rows as GET /api/llm-proxy/keys (LlmProxy.listKeyRows,
// one /key/list walk with the admin key), shaped to the budget fields: alias, max_budget, spend,
// budget_duration, budget_reset_at, models, plus the tenant the alias belongs to. Each key is built field by
// field from LLM_KEY_FIELDS, so `token`, `key`, `key_name` and metadata never leave, and the answer goes
// through LlmProxy.redactOut as a second guard.

import { pickColumns } from './fleetread.js';
import { HttpError } from './http.js';
import { classifyAlias } from './llmbudget.js';

export const LLM_KEY_FIELDS = Object.freeze([
  'alias',
  'tenant',
  'teamId',
  'maxBudget',
  'spend',
  'budgetDuration',
  'budgetResetAt',
  'models',
  'blocked',
  'expires',
]);
export const LLM_KEY_COLUMNS = Object.freeze([
  'alias',
  'tenant',
  'team_id',
  'max_budget',
  'spend',
  'budget_duration',
  'budget_reset_at',
  'models',
  'blocked',
  'expires',
  'snapshot_at',
]);

const num = (v) =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const iso = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** One /key/list row -> the public key fields. */
export function keyOf(row, { spokeSlugs = [], hubSlug = 'hub' } = {}) {
  const alias = typeof row.key_alias === 'string' && row.key_alias ? row.key_alias : null;
  const cls = alias
    ? classifyAlias(alias, { spokeSlugs, hubShared: ['hub-agents'], exclude: [] })
    : null;
  const out = {
    alias,
    tenant: cls?.kind === 'spoke' ? cls.slug : alias ? hubSlug : null,
    teamId: typeof row.team_id === 'string' && row.team_id ? row.team_id : null,
    maxBudget: num(row.max_budget),
    spend: num(row.spend),
    budgetDuration:
      typeof row.budget_duration === 'string' && row.budget_duration ? row.budget_duration : null,
    budgetResetAt: iso(row.budget_reset_at),
    models: Array.isArray(row.models) ? row.models.filter((m) => typeof m === 'string') : [],
    blocked: row.blocked === true,
    expires: iso(row.expires),
  };
  return Object.fromEntries(LLM_KEY_FIELDS.map((k) => [k, out[k]]));
}

export class LlmKeys {
  /** config: { hubSlug } */
  constructor({ llmproxy, tenants, config = {}, now = Date.now }) {
    this.llmproxy = llmproxy;
    this.tenants = tenants;
    this.now = now;
    this.cfg = { hubSlug: config.hubSlug || 'hub' };
  }

  get enabled() {
    return Boolean(this.llmproxy?.enabled);
  }

  /** { generatedAt, count, keys } sorted by alias (alias-less last). */
  async read() {
    if (!this.enabled)
      throw new HttpError(503, 'llm keys unavailable', {
        reason: 'llm-proxy management not configured (LITELLM_ADMIN_KEY)',
      });
    let rows;
    try {
      rows = await this.llmproxy.listKeyRows();
    } catch (err) {
      throw new HttpError(503, 'llm keys unavailable', {
        reason: err instanceof HttpError ? err.message : 'llm-proxy unavailable',
      });
    }
    const spokeSlugs = (await this.tenants.list())
      .map((t) => t.slug)
      .filter((s) => s !== this.cfg.hubSlug);
    const keys = rows
      .map((r) => keyOf(r, { spokeSlugs, hubSlug: this.cfg.hubSlug }))
      .sort(
        (a, b) =>
          (a.alias === null) - (b.alias === null) || String(a.alias).localeCompare(String(b.alias)),
      );
    return this.llmproxy.redactOut(
      { generatedAt: new Date(this.now()).toISOString(), count: keys.length, keys },
      'llm keys',
    );
  }

  /** shape=rows: one row per key; models joined with commas. */
  rows(out) {
    return out.keys.map((k) =>
      pickColumns(
        {
          alias: k.alias,
          tenant: k.tenant,
          team_id: k.teamId,
          max_budget: k.maxBudget,
          spend: k.spend,
          budget_duration: k.budgetDuration,
          budget_reset_at: k.budgetResetAt,
          models: k.models.join(','),
          blocked: k.blocked,
          expires: k.expires,
          snapshot_at: out.generatedAt,
        },
        LLM_KEY_COLUMNS,
      ),
    );
  }
}
