// LiteLLM daily spend aggregates for the hub fleet spend read model (fleetspend.js). Walking `/spend/logs/ui`
// for a fleet window hit the 5,000-row cap every day (~4,200 requests a day, measured 2026-10-08) and took
// 22-27 s; LiteLLM's own per-day rollup answers the same question exactly in ~100 ms:
//
//   GET /user/daily/activity?start_date=YYYY-MM-DD&end_date=YYYY-MM-DD&page=N   (admin key)
//   { results: [ { date, metrics, breakdown: { api_keys: {<hash>: {metrics, metadata: {key_alias, ...}}},
//                                              models: {<model>: {metrics, api_key_breakdown: {<hash>: {metrics}}}} } } ],
//     metadata: { total_spend, page, total_pages, has_more } }
//
// Each day becomes rows `{day, keyAlias, model, spendUsd, requests, tokens}`: models[*].api_key_breakdown joined to
// api_keys[*].metadata.key_alias. Spend a key has that no model breakdown covers (a model without
// api_key_breakdown, or an older proxy) is the key's remainder under model `(all)`; spend the day has that no key
// covers is a `(all)` row with no alias. So the rows always add up to the day total. Days are UTC dates.
//
// Pages are walked up to maxPages (then `truncated`); the whole walk has one deadline (timeoutMs). Results are
// cached per (start, end) for cacheSeconds and concurrent identical reads share one walk. The admin key
// (LITELLM_ADMIN_KEY, the same config as llmproxy.js / llmbudget.js) never appears in a result, a log line or
// an error.

import { HttpError } from './http.js';
import { redactSecrets } from './redact.js';

export const AGGREGATE_DEFAULTS = Object.freeze({
  path: '/user/daily/activity',
  maxPages: 20,
  cacheSeconds: 60,
  timeoutMs: 20_000,
});

/** Model name of the rows whose spend no per-model breakdown covers. */
export const ALL_MODELS = '(all)';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EPS = 1e-9;
const round = (n) => Math.round(n * 1_000_000) / 1_000_000;
const num = (v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});

/** LiteLLM metrics -> { spendUsd, requests, tokens, promptTokens?, completionTokens? }. requests: api_requests, else successful + failed.
 * When the source names successful_requests or failed_requests, those counts are kept so a later
 * reader can tell a failed zero-cost attempt from a successful call. */
export function metricsOf(m) {
  const x = obj(m);
  const hasSplit = x.successful_requests !== undefined || x.failed_requests !== undefined;
  const successfulRequests = hasSplit ? num(x.successful_requests) : null;
  const failedRequests = hasSplit ? num(x.failed_requests) : null;
  const requests =
    x.api_requests !== undefined
      ? num(x.api_requests)
      : num(successfulRequests) + num(failedRequests);
  const hasTokenSplit = x.prompt_tokens !== undefined || x.completion_tokens !== undefined;
  const promptTokens = hasTokenSplit ? num(x.prompt_tokens) : null;
  const completionTokens = hasTokenSplit ? num(x.completion_tokens) : null;
  const tokens =
    x.total_tokens !== undefined
      ? num(x.total_tokens)
      : num(x.prompt_tokens) + num(x.completion_tokens);
  const out = { spendUsd: num(x.spend), requests, tokens };
  if (hasTokenSplit) {
    out.promptTokens = promptTokens;
    out.completionTokens = completionTokens;
  }
  if (hasSplit) {
    out.successfulRequests = successfulRequests;
    out.failedRequests = failedRequests;
  }
  return out;
}

/** A failed attempt with no successful call, no tokens and no spend. Anything else is not marked. */
export function failedAttemptMark(row) {
  if (!row || row.failedRequests == null) return null;
  if ((row.failedRequests || 0) <= 0 || (row.successfulRequests || 0) > 0) return null;
  if ((row.tokens || 0) !== 0 || (row.spendUsd || 0) > EPS) return null;
  return { failedRequests: row.failedRequests, successfulRequests: 0 };
}

/** One `/user/daily/activity` result (a UTC day) -> normalised rows that add up to the day's total. */
export function rowsOfDay(result) {
  const r = obj(result);
  const day = typeof r.date === 'string' ? r.date.slice(0, 10) : '';
  if (!DATE_RE.test(day)) return [];
  const breakdown = obj(r.breakdown);
  const apiKeys = obj(breakdown.api_keys);
  const models = obj(breakdown.models);
  const aliasOf = (hash) => {
    const a = obj(obj(apiKeys[hash]).metadata).key_alias;
    return typeof a === 'string' ? a.trim() : '';
  };
  const out = new Map();
  const add = (keyAlias, model, m) => {
    const k = `${keyAlias}\u0000${model}`;
    const b = out.get(k) || { day, keyAlias, model, spendUsd: 0, requests: 0, tokens: 0 };
    b.spendUsd += m.spendUsd;
    b.requests += m.requests;
    b.tokens += m.tokens;
    if (m.promptTokens != null || m.completionTokens != null) {
      b.promptTokens = (b.promptTokens || 0) + (m.promptTokens || 0);
      b.completionTokens = (b.completionTokens || 0) + (m.completionTokens || 0);
    }
    if (m.failedRequests != null || m.successfulRequests != null) {
      b.failedRequests = (b.failedRequests || 0) + (m.failedRequests || 0);
      b.successfulRequests = (b.successfulRequests || 0) + (m.successfulRequests || 0);
    }
    out.set(k, b);
  };
  // Per key, what the model breakdowns already attributed (to compute the `(all)` remainder).
  const covered = new Map();
  const cover = (hash, m) => {
    const c = covered.get(hash) || {
      spendUsd: 0,
      requests: 0,
      tokens: 0,
      promptTokens: 0,
      completionTokens: 0,
    };
    c.spendUsd += m.spendUsd;
    c.requests += m.requests;
    c.tokens += m.tokens;
    c.promptTokens += m.promptTokens || 0;
    c.completionTokens += m.completionTokens || 0;
    covered.set(hash, c);
  };
  for (const [model, entry] of Object.entries(models)) {
    const perKey = obj(obj(entry).api_key_breakdown);
    for (const [hash, kEntry] of Object.entries(perKey)) {
      const m = metricsOf(obj(kEntry).metrics);
      add(aliasOf(hash), model, m);
      cover(hash, m);
    }
  }
  const total = { spendUsd: 0, requests: 0, tokens: 0, promptTokens: 0, completionTokens: 0 };
  for (const b of out.values()) {
    total.spendUsd += b.spendUsd;
    total.requests += b.requests;
    total.tokens += b.tokens;
    total.promptTokens += b.promptTokens || 0;
    total.completionTokens += b.completionTokens || 0;
  }
  const remainder = (whole, part) => ({
    spendUsd: whole.spendUsd - part.spendUsd,
    requests: Math.max(0, whole.requests - part.requests),
    tokens: Math.max(0, whole.tokens - part.tokens),
    ...(whole.promptTokens != null || whole.completionTokens != null
      ? {
          promptTokens: Math.max(0, (whole.promptTokens || 0) - (part.promptTokens || 0)),
          completionTokens: Math.max(
            0,
            (whole.completionTokens || 0) - (part.completionTokens || 0),
          ),
        }
      : {}),
  });
  const hasRest = (m) => m.spendUsd > EPS || m.requests > 0;
  for (const [hash, kEntry] of Object.entries(apiKeys)) {
    const rest = remainder(
      metricsOf(obj(kEntry).metrics),
      covered.get(hash) || {
        spendUsd: 0,
        requests: 0,
        tokens: 0,
        promptTokens: 0,
        completionTokens: 0,
      },
    );
    if (!hasRest(rest)) continue;
    add(aliasOf(hash), ALL_MODELS, rest);
    total.spendUsd += rest.spendUsd;
    total.requests += rest.requests;
    total.tokens += rest.tokens;
    total.promptTokens += rest.promptTokens || 0;
    total.completionTokens += rest.completionTokens || 0;
  }
  const dayRest = remainder(metricsOf(r.metrics), total);
  if (hasRest(dayRest)) add('', ALL_MODELS, dayRest);
  return [...out.values()].map((b) => {
    const row = { ...b, spendUsd: round(b.spendUsd) };
    const mark = failedAttemptMark(row);
    delete row.failedRequests;
    delete row.successfulRequests;
    return mark ? { ...row, ...mark } : row;
  });
}

/** hash -> key alias from one `/user/daily/activity` day, for tag rows whose breakdown omits metadata. */
export function keyAliasesOfDay(result) {
  const apiKeys = obj(obj(obj(result).breakdown).api_keys);
  const out = [];
  for (const [hash, entry] of Object.entries(apiKeys)) {
    const alias = obj(obj(entry).metadata).key_alias;
    if (typeof alias === 'string' && alias.trim()) out.push([hash, alias.trim()]);
  }
  return out;
}

/**
 * One `/tag/daily/activity` day -> `{ day, tag, keyAlias, spendUsd, requests, tokens }`.
 * `breakdown.entities[<tag>].api_key_breakdown` is the tag x key split. Alias comes from that
 * entry's metadata, else `aliasByHash` (the user-activity walk). A tag with no key split is
 * kept with an empty alias so it cannot be assigned to the wrong tenant.
 */
export function tagEntriesOfDay(result, aliasByHash = {}) {
  const r = obj(result);
  const day = typeof r.date === 'string' ? r.date.slice(0, 10) : '';
  if (!DATE_RE.test(day)) return [];
  const entities = obj(obj(r.breakdown).entities);
  const out = [];
  for (const [tag, entry] of Object.entries(entities)) {
    if (typeof tag !== 'string' || !tag.trim()) continue;
    const perKey = obj(obj(entry).api_key_breakdown);
    const keys = Object.entries(perKey);
    if (!keys.length) {
      const m = metricsOf(obj(entry).metrics);
      if (m.spendUsd > EPS || m.requests > 0)
        out.push({ day, tag: tag.trim(), keyAlias: '', ...m });
      continue;
    }
    for (const [hash, kEntry] of keys) {
      const metaAlias = obj(obj(kEntry).metadata).key_alias;
      const keyAlias =
        typeof metaAlias === 'string' && metaAlias.trim()
          ? metaAlias.trim()
          : aliasByHash[hash] || '';
      const m = metricsOf(obj(kEntry).metrics);
      if (m.spendUsd > EPS || m.requests > 0)
        out.push({
          day,
          tag: tag.trim(),
          keyAlias,
          spendUsd: m.spendUsd,
          requests: m.requests,
          tokens: m.tokens,
          ...(m.promptTokens != null || m.completionTokens != null
            ? {
                promptTokens: m.promptTokens || 0,
                completionTokens: m.completionTokens || 0,
              }
            : {}),
        });
    }
  }
  return out;
}

/** YYYY-MM-DD of a UTC instant. */
export const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);

export class SpendAggregate {
  /** { url, key, fetch, now, path, maxPages, cacheSeconds, timeoutMs } — url / key: config.llmProxy (LITELLM_ADMIN_KEY). */
  constructor({ url, key, fetch: fetchImpl = globalThis.fetch, now = Date.now, ...opts } = {}) {
    this.url = String(url || '').replace(/\/$/, '');
    this.key = key || '';
    this.fetch = fetchImpl;
    this.now = now;
    this.cfg = {
      ...AGGREGATE_DEFAULTS,
      ...Object.fromEntries(
        Object.entries(opts).filter(([, v]) => v !== undefined && v !== null && v !== ''),
      ),
    };
    this.cfg.maxPages = Math.max(Number(this.cfg.maxPages) || AGGREGATE_DEFAULTS.maxPages, 1);
    this.cache = new Map();
    this.inflight = new Map();
    this.stats = { fetches: 0, pages: 0, cacheHits: 0, errors: 0 };
  }

  get enabled() {
    return Boolean(this.url && this.key);
  }

  /** Public description (never the key). */
  describe() {
    return {
      enabled: this.enabled,
      url: this.url || null,
      path: this.cfg.path,
      maxPages: this.cfg.maxPages,
      cacheSeconds: this.cfg.cacheSeconds,
    };
  }

  /** Caller-safe text: the key blanked whatever its shape, secret-shaped text redacted, capped. */
  safe(text) {
    let s = String(text ?? '');
    if (this.key) s = s.split(this.key).join('[redacted]');
    return redactSecrets(s).text.slice(0, 200);
  }

  async fetchPage(
    start,
    end,
    page,
    signal,
    { path = this.cfg.path, pageSize = null, label = 'daily activity' } = {},
  ) {
    const q = new URLSearchParams({ start_date: start, end_date: end, page: String(page) });
    if (pageSize) q.set('page_size', String(pageSize));
    let res;
    try {
      res = await this.fetch(`${this.url}${path}?${q}`, {
        method: 'GET',
        headers: { authorization: `Bearer ${this.key}`, accept: 'application/json' },
        signal,
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      throw new HttpError(
        502,
        timedOut
          ? `llm proxy ${label} timed out after ${this.cfg.timeoutMs} ms`
          : `llm proxy unreachable: ${this.safe(err?.message || err)}`,
      );
    }
    if (!res.ok) throw new HttpError(502, `llm proxy answered ${res.status} on ${label}`);
    let body;
    try {
      body = JSON.parse(await res.text());
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError')
        throw new HttpError(502, `llm proxy ${label} timed out after ${this.cfg.timeoutMs} ms`);
      throw new HttpError(502, `llm proxy answered non-JSON on ${label}`);
    }
    if (!body || typeof body !== 'object' || !Array.isArray(body.results))
      throw new HttpError(502, `llm proxy ${label} answer has no results`);
    const meta = obj(body.metadata);
    const totalPages = Number(meta.total_pages) || page;
    const hasMore = meta.has_more === true || (meta.has_more === undefined && page < totalPages);
    return {
      results: body.results,
      hasMore,
      totalSpend: meta.total_spend === undefined ? null : num(meta.total_spend),
    };
  }

  /**
   * Rows of the UTC dates [start, end] (inclusive): { rows, truncated, pages, totalSpendUsd }. Cached per
   * (start, end) for cacheSeconds; concurrent reads of the same range share one walk.
   */
  async rowsFor(start, end) {
    if (!this.enabled)
      throw new HttpError(503, 'llm proxy daily activity is not configured (LITELLM_ADMIN_KEY)');
    if (!DATE_RE.test(String(start)) || !DATE_RE.test(String(end)) || start > end)
      throw new HttpError(400, 'start/end must be YYYY-MM-DD, start <= end');
    const cacheKey = `${start}:${end}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      this.stats.cacheHits++;
      return hit.value;
    }
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;
    const run = this.walk(start, end, cacheKey);
    this.inflight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  async walk(start, end, cacheKey) {
    const signal = AbortSignal.timeout(this.cfg.timeoutMs);
    const rows = [];
    const aliases = {};
    let truncated = false;
    let pages = 0;
    let totalSpendUsd = null;
    try {
      for (let page = 1; ; page++) {
        if (page > this.cfg.maxPages) {
          truncated = true;
          break;
        }
        const { results, hasMore, totalSpend } = await this.fetchPage(start, end, page, signal);
        pages++;
        if (page === 1) totalSpendUsd = totalSpend;
        for (const r of results) {
          rows.push(...rowsOfDay(r));
          for (const [hash, alias] of keyAliasesOfDay(r)) if (!aliases[hash]) aliases[hash] = alias;
        }
        if (!hasMore || results.length === 0) break;
      }
    } catch (err) {
      this.stats.errors++;
      throw err;
    }
    this.stats.fetches++;
    this.stats.pages += pages;
    const value = { rows, truncated, pages, totalSpendUsd, aliases };
    if (this.cfg.cacheSeconds > 0) {
      this.cache.set(cacheKey, { value, expiresAt: this.now() + this.cfg.cacheSeconds * 1000 });
      if (this.cache.size > 32)
        for (const [k, v] of this.cache) if (v.expiresAt <= this.now()) this.cache.delete(k);
    }
    return value;
  }

  /**
   * Tag x key rows of `/tag/daily/activity` for [start, end]. Same cache and page cap as rowsFor,
   * separate cache key. `aliasByHash` fills aliases the tag breakdown did not carry. A failure here
   * is the caller's to catch: fleet spend keeps key and model totals either way.
   */
  async tagsFor(start, end, aliasByHash = {}) {
    if (!this.enabled)
      throw new HttpError(503, 'llm proxy tag activity is not configured (LITELLM_ADMIN_KEY)');
    if (!DATE_RE.test(String(start)) || !DATE_RE.test(String(end)) || start > end)
      throw new HttpError(400, 'start/end must be YYYY-MM-DD, start <= end');
    const cacheKey = `tags:${start}:${end}`;
    const hit = this.cache.get(cacheKey);
    if (hit && hit.expiresAt > this.now()) {
      this.stats.cacheHits++;
      return hit.value;
    }
    const pending = this.inflight.get(cacheKey);
    if (pending) return pending;
    const run = this.walkTags(start, end, cacheKey, aliasByHash);
    this.inflight.set(cacheKey, run);
    try {
      return await run;
    } finally {
      this.inflight.delete(cacheKey);
    }
  }

  async walkTags(start, end, cacheKey, aliasByHash) {
    const signal = AbortSignal.timeout(this.cfg.timeoutMs);
    const entries = [];
    let truncated = false;
    let pages = 0;
    try {
      for (let page = 1; ; page++) {
        if (page > this.cfg.maxPages) {
          truncated = true;
          break;
        }
        const { results, hasMore } = await this.fetchPage(start, end, page, signal, {
          path: '/tag/daily/activity',
          pageSize: 50,
          label: 'tag activity',
        });
        pages++;
        for (const r of results) entries.push(...tagEntriesOfDay(r, aliasByHash));
        if (!hasMore || results.length === 0) break;
      }
    } catch (err) {
      this.stats.errors++;
      throw err;
    }
    this.stats.fetches++;
    this.stats.pages += pages;
    const value = { entries, truncated, pages };
    if (this.cfg.cacheSeconds > 0) {
      this.cache.set(cacheKey, { value, expiresAt: this.now() + this.cfg.cacheSeconds * 1000 });
      if (this.cache.size > 32)
        for (const [k, v] of this.cache) if (v.expiresAt <= this.now()) this.cache.delete(k);
    }
    return value;
  }
}
