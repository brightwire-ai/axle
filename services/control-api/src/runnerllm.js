// Per-run LiteLLM virtual keys for `llm` runner tasks (spoke project workflow, plan C62; PRD C2, 16).
//
// At claim the Control API mints one key per run through the LiteLLM admin API (LITELLM_ADMIN_KEY):
// `soft_budget` = the brief's budget_usd when it has one (an estimate: LiteLLM alerts when the key's
// spend crosses it and keeps serving — Casey 2026-10-06, brightwire-ai/axle#716). F4, when
// RUNNER_SPEND_CEILING is on, also sets `max_budget` to min(2 x budget_usd, RUNNER_MAX_BUDGET_USD)
// (Casey, 2026-12-01). Off, the body has no max_budget. `duration` = the run's timeout plus a grace,
// `key_alias` = runner-<id8>, and metadata tags runner/tenant/card/project so spend is attributable
// (PRD 16, plan O1). The key is returned once in the claim response and never stored or audited; the
// alias is, so the key can be revoked on result or timeout and its spend read back.
//
// TODO(C23): spend read-back by tag belongs to src/spend.js (card C23, built concurrently); until it
// lands `spend()` reads the key's own `spend` field through GET /key/list?key_alias=.
import { HttpError } from './http.js';
import { log } from './log.js';

/**
 * Hard ceiling for one run key. Null when the flag is off or the budget is not positive.
 * min(2 x budget_usd, cap). The warning stays at budget_usd.
 */
export function runnerCeilingUsd(budgetUsd, capUsd, { enabled = false } = {}) {
  if (enabled !== true) return null;
  const budget = Number(budgetUsd);
  const cap = Number(capUsd);
  if (!(budget > 0) || !(cap > 0)) return null;
  const twice = Math.round(budget * 200) / 100;
  const capRounded = Math.round(cap * 100) / 100;
  return Math.min(twice, capRounded);
}

export const keyAlias = (runnerId) => `runner-${String(runnerId).slice(0, 8)}`;

/** Seat stamped on the run key: the requesting persona, else the runner service seat. */
export function seatFromRequester(requester) {
  const s = String(requester || '');
  const hub = /^hub-agent:([a-z0-9-]+)$/.exec(s);
  if (hub && hub[1] !== 'unknown') return hub[1];
  const tenant = /^tenant:[a-z0-9-]+\/([a-z0-9-]+)$/.exec(s);
  if (tenant) return tenant[1];
  return 'runner';
}

/** Email from `human:<email> via <client>` when the requester has no Keycloak sub. */
export function emailFromRequester(requester) {
  const m = /^human:(\S+)/.exec(String(requester || ''));
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!m || !m[1].includes('@') || m[1].length > 180) return '';
  return m[1];
}

export class LitellmKeys {
  constructor({
    url = 'http://llm-proxy.platform.svc.cluster.local:4000',
    adminKey = '',
    fetchImpl = fetch,
    timeoutMs = 20_000,
    now = Date.now,
  } = {}) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.adminKey = adminKey;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.url && this.adminKey);
  }

  async request(method, path, body) {
    const res = await this.fetch(`${this.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.adminKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`litellm ${path} -> ${res.status}`);
    return res.json();
  }

  /** Mint the run's key. Returns { key, alias, expiresAt, budgetUsd }; the caller hands `key` out once. */
  async mint({
    runnerId,
    slug,
    cardId = null,
    budgetUsd,
    durationSeconds,
    model = '',
    models,
    extraTags = [],
    requester = '',
    maxBudgetUsd = null,
  }) {
    if (!this.enabled)
      throw new HttpError(503, 'llm runner tasks need the LiteLLM admin key (LITELLM_ADMIN_KEY)');
    const alias = keyAlias(runnerId);
    const seat = seatFromRequester(requester);
    const email = emailFromRequester(requester);
    // agent:/job:/human: are request tags the proxy hook copies onto Claude Code calls. The runner: tag stays for key lookup.
    const tags = [
      `agent:${seat}`,
      `job:${alias}`,
      `runner:${runnerId}`,
      `tenant:${slug}`,
      ...(email ? [`human:email:${email}`] : []),
      ...(cardId ? [`card:${cardId}`, `project:${cardId}`] : []),
    ];
    for (const tag of extraTags) {
      if (typeof tag === 'string' && tag && !tags.includes(tag)) tags.push(tag);
    }
    const allow = Array.isArray(models) && models.length ? models : model ? [model] : null;
    const soft = Number(budgetUsd) > 0 ? Number(budgetUsd) : null;
    const hard = Number(maxBudgetUsd) > 0 ? Number(maxBudgetUsd) : null;
    const body = {
      key_alias: alias,
      ...(soft != null ? { soft_budget: soft } : {}),
      ...(hard != null ? { max_budget: hard } : {}),
      duration: `${Math.max(60, Math.floor(Number(durationSeconds) || 60))}s`,
      ...(allow ? { models: allow } : {}),
      metadata: {
        runner: runnerId,
        tenant: slug,
        card: cardId,
        tags,
        minted_by: 'control-api',
        purpose: 'llm runner task (plan C62)',
      },
    };
    const json = await this.request('POST', '/key/generate', body);
    if (typeof json?.key !== 'string' || !json.key)
      throw new Error('litellm /key/generate answered without a key');
    return {
      key: json.key,
      alias,
      expiresAt:
        json.expires || new Date(this.now() + body.duration.slice(0, -1) * 1000).toISOString(),
      budgetUsd: soft,
      ...(hard != null ? { maxBudgetUsd: hard } : {}),
    };
  }

  /** The key's recorded spend in USD, or null when unknown. Never throws. */
  async spend(alias) {
    try {
      const json = await this.request(
        'GET',
        `/key/list?key_alias=${encodeURIComponent(alias)}&return_full_object=true`,
      );
      const row = Array.isArray(json?.keys)
        ? json.keys.find((k) => k?.key_alias === alias) || json.keys[0]
        : null;
      const spend = row && typeof row === 'object' ? Number(row.spend) : NaN;
      return Number.isFinite(spend) ? spend : null;
    } catch (err) {
      log.warn('litellm key spend lookup failed', { alias, error: err.message });
      return null;
    }
  }

  /** Revoke by alias. Never throws: { revoked, alias, error? }. */
  async revoke(alias) {
    try {
      await this.request('POST', '/key/delete', { key_aliases: [alias] });
      return { revoked: true, alias };
    } catch (err) {
      log.warn('litellm key revoke failed', { alias, error: err.message });
      return { revoked: false, alias, error: err.message };
    }
  }
}
