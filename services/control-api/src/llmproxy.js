// LiteLLM (llm-proxy) management for hub personas (docs/plan/llm-proxy-management-plan.md; PRD 12.1
// policies). Until now the fleet's `policies/model-allowlist.yaml` reached the LiteLLM virtual keys
// through tools/llm-proxy-sync-keys.sh, run by a human with the master key; hub agents have no shell
// (PRD 9.2, ADR-006 (3)), so adding a model stalled on a person. The Control API already reaches
// llm-proxy in-cluster with an admin key (runnerllm.js) and reads fleet policy files from `main`
// through the GitHub App (requests.loadDelegation), so it becomes the owner of allowlist
// reconciliation and gives personas typed read / diagnose / probe routes:
//
//   allowlist()  the fleet tier as the source of truth (cached, validated model names)
//   health()     readiness / liveliness only (never /health: it probes every provider and costs money)
//   models()     the proxy's catalog, stripped to name/provider/costs/limits, secret keys never copied
//   keys()       virtual keys by alias with allowlist drift; the token / key_name fields never leave
//   reconcile()  PUT the allowlist on every managed key that drifted; dry-run first; never blanks
//   poll()       the auto loop behind LLM_PROXY_SYNC_MODE=auto (replaces the shell script)
//   probe()      one 1-token chat completion through the proxy, rate-limited per actor
//   preflight()  catalog alias and fallback-chain check; plans, charges slots, then probes
//
// Managed keys are the aliases matching LLM_PROXY_MANAGED_ALIASES (`tenant-*`, `hub-agents`) minus
// LLM_PROXY_EXCLUDE_ALIASES (`reviewer`, which keeps its own model alias map); exclusion wins even
// over `*`. The key token is used in-process for /key/update and is never logged, audited or returned.

import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import {
  judgePreflight,
  PREFLIGHT_DEFAULTS,
  parseCatalogChains,
  planPreflight,
  runPreflight,
} from './llmproxy-preflight.js';
import { log } from './log.js';
import { getPath, parseYaml } from './miniyaml.js';
import { redactSecrets } from './redact.js';

/** LiteLLM model_name shape: the fleet allowlist and probe input are validated against it. */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;
/** Key alias shape accepted from a caller (`aliases` filter on reconcile). */
export const ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
export const SYNC_MODES = Object.freeze(['off', 'manual', 'auto']);

const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const TIMEOUT_MS = 20_000;
const PROBE_TIMEOUT_MS = 30_000;
const PROBE_MAX_TOKENS = 32;
/** litellm_params keys that are never copied (belt and braces: only `model` is read at all). */
export const SECRET_PARAM_RE = /key|secret|token|password|credential|auth/i;

// A provider HTTP 412, or a suspended-account / billing answer, is an account
// problem, not a schema rejection. The proxy hook and gateway formatter use
// the same sentence and never copy the raw provider body (which can name an
// account id).
const ACCOUNT_TEXT_RE =
  /\baccount\b[^.\n]{0,80}\bsuspended\b|\bsuspended\b[^.\n]{0,80}\baccount\b|(?:monthly\s+)?spend(?:ing)?\s+limit|\bunpaid invoice\b|\bfailure to pay\b|\bpayment required\b|\binsufficient (?:credits|funds|balance)\b/i;
const HTTP_412_RE =
  /(?:^|\bhttp\s*)412\b|\b(?:error|status|code|http)\W{0,12}412\b|["'](?:status|code)["']\s*:\s*["']?412\b/i;
// Match `openai-compatible` before `openai` so `-` never falsely yields `openai`.
const PROVIDER_RE =
  /\b(openai-compatible|fireworks_ai|fireworks|vertex_ai|vertex|anthropic|openai|gemini|xai|azure_ai|azure|groq|together|deepseek|bedrock|cohere|mistral|openrouter|perplexity|google)\b/gi;
const SKIP_PROVIDERS = new Set(['litellm', 'openai-compatible', 'unknown']);

/** Short provider id from the first candidate that names one. Never raw text. */
export function providerAccountName(...candidates) {
  for (const raw of candidates) {
    for (const match of String(raw || '').matchAll(PROVIDER_RE)) {
      let token = match[1].toLowerCase();
      if (SKIP_PROVIDERS.has(token)) continue;
      token = token.replace(/_ai$/, '');
      if (token === 'google') token = 'gemini';
      if (!SKIP_PROVIDERS.has(token)) return token;
    }
  }
  return '';
}

/**
 * Account-problem sentence for a stubbed or live provider error, or null when
 * the body is not a 412 and not a suspended-account / billing answer.
 * `body.model` (the upstream that failed) wins over the requested alias.
 */
export function providerAccountMessage({ status, body, model } = {}) {
  const err = body && typeof body === 'object' ? body.error : null;
  const rawMessage = err && typeof err === 'object' ? err.message : err;
  const text =
    typeof rawMessage === 'string'
      ? rawMessage
      : rawMessage == null
        ? ''
        : JSON.stringify(rawMessage);
  const code = err && typeof err === 'object' ? err.code : null;
  const http412 = status === 412 || code === 412 || code === '412' || HTTP_412_RE.test(text);
  if (!http412 && !ACCOUNT_TEXT_RE.test(text)) return null;
  const upstream =
    body && typeof body === 'object' && typeof body.model === 'string' ? body.model : '';
  const name = providerAccountName(upstream, text, model);
  return name
    ? `The ${name} provider account is suspended or over its limit.`
    : 'The provider account is suspended or over its limit.';
}

/** Probe request tags. A hub-agent persona is the seat; everyone else is the control-api service seat. */
export function probeAttribution(principal, job = 'probe') {
  let seat = 'control-api';
  if (principal?.kind === 'hub-agent' && typeof principal.persona === 'string') {
    const id = principal.persona.trim().toLowerCase().replace(/_/g, '-');
    if (/^[a-z][a-z0-9-]{0,40}$/.test(id) && id !== 'unknown') seat = id;
  }
  const kind = job === 'preflight' ? 'preflight' : 'probe';
  const tags = [`agent:${seat}`, `job:${kind}`, `control-api:${kind}`];
  if (principal?.kind === 'human') {
    const sub = typeof principal.subject === 'string' ? principal.subject.trim() : '';
    const email = typeof principal.email === 'string' ? principal.email.trim() : '';
    if (/^[A-Za-z0-9-]{8,80}$/.test(sub)) tags.push(`human:kc:${sub}`);
    else if (email.includes('@') && !/\s/.test(email) && email.length <= 180)
      tags.push(`human:email:${email}`);
  }
  return { seat, tags };
}

/** Alias glob -> RegExp; only `*` is a wildcard (matches any run of characters, including none). */
export function aliasGlobToRegExp(glob) {
  const re = String(glob)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${re}$`);
}

/** True when `alias` matches a managed glob and no exclude glob (exclude wins). */
export function aliasIsManaged(alias, managed, exclude) {
  if (typeof alias !== 'string' || !alias) return false;
  if ((exclude || []).some((g) => aliasGlobToRegExp(g).test(alias))) return false;
  return (managed || []).some((g) => aliasGlobToRegExp(g).test(alias));
}

/** Set difference helpers over model lists. */
function diffModels(want, have) {
  const w = new Set(want);
  const h = new Set(have);
  return { missing: want.filter((m) => !h.has(m)), extra: have.filter((m) => !w.has(m)) };
}

function finiteOrNull(v) {
  const n = Number(v);
  return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n;
}

function isoOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : String(v);
}

export class LlmProxy {
  constructor({
    github = null,
    audit = null,
    config = {},
    fetchImpl = fetch,
    now = Date.now,
  } = {}) {
    this.github = github;
    this.audit = audit;
    this.fetch = fetchImpl;
    this.now = now;
    const c = config || {};
    this.cfg = {
      url: String(c.url || '').replace(/\/+$/, ''),
      adminKey: c.adminKey || '',
      fleet: {
        repo: c.fleet?.repo || '',
        base: c.fleet?.base || 'main',
        allowlistPath: c.fleet?.allowlistPath || c.allowlistPath || 'policies/model-allowlist.yaml',
        catalogPath: c.fleet?.catalogPath || c.catalogPath || 'llm/models.yaml',
      },
      tier: c.tier || 'default',
      managedAliases: Array.isArray(c.managedAliases)
        ? c.managedAliases
        : ['tenant-*', 'hub-agents'],
      excludeAliases: Array.isArray(c.excludeAliases) ? c.excludeAliases : ['reviewer'],
      syncMode: SYNC_MODES.includes(c.syncMode) ? c.syncMode : 'manual',
      syncSeconds: Math.max(60, Number(c.syncSeconds) || 300),
      probePerHour: Math.max(1, Number(c.probePerHour) || 30),
      cacheSeconds: Math.max(0, Number(c.cacheSeconds ?? 60) || 0),
      hubSlug: c.hubSlug || 'hub',
    };
    this.allowlistCache = null;
    this.catalogCache = null;
    this.reconciling = false;
    this.lastReconcile = null;
    this.probeWindow = new Map(); // actor -> [ms timestamps within the last hour]
  }

  /** The routes exist only with a proxy URL and the admin key (LITELLM_ADMIN_KEY). */
  get enabled() {
    return Boolean(this.cfg.url && this.cfg.adminKey);
  }

  /** The auto loop needs the routes, `auto` mode and a readable fleet repository for the allowlist. */
  get autoSync() {
    return (
      this.enabled &&
      this.cfg.syncMode === 'auto' &&
      Boolean(this.github) &&
      Boolean(this.cfg.fleet.repo)
    );
  }

  /** True when `alias` is one the reconciler may rewrite. */
  managedAlias(alias) {
    return aliasIsManaged(alias, this.cfg.managedAliases, this.cfg.excludeAliases);
  }

  // ---- LiteLLM transport --------------------------------------------------------------------

  /**
   * One call to the proxy. Upstream failures become 502 `llm-proxy unavailable` with the upstream
   * status in `details` and never the body (the body of an admin route can echo key material).
   */
  async request(method, path, { body, auth = true, timeoutMs = TIMEOUT_MS, raw = false } = {}) {
    const headers = { accept: 'application/json' };
    if (auth) headers.authorization = `Bearer ${this.cfg.adminKey}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res;
    try {
      res = await this.fetch(`${this.cfg.url}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const reason =
        err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : 'unreachable';
      log.warn('llm-proxy call failed', {
        method,
        path: path.split('?')[0],
        reason,
        error: err?.message,
      });
      throw new HttpError(502, 'llm-proxy unavailable', {
        upstream: { path: path.split('?')[0], status: null, reason },
      });
    }
    if (raw) return res;
    if (!res.ok)
      throw new HttpError(502, 'llm-proxy unavailable', {
        upstream: { path: path.split('?')[0], status: res.status },
      });
    try {
      return await res.json();
    } catch {
      throw new HttpError(502, 'llm-proxy unavailable', {
        upstream: { path: path.split('?')[0], status: res.status, reason: 'invalid json' },
      });
    }
  }

  // ---- allowlist ----------------------------------------------------------------------------

  /**
   * The fleet allowlist tier from `main` (60 s cache, like requests.loadDelegation). 503 when the
   * GitHub App, the fleet repo or the file is missing (the reconciler must not guess); 500 when the
   * file has no such tier. Names outside MODEL_RE are dropped with a warning, never posted to a key.
   */
  async allowlist() {
    const now = this.now();
    if (this.allowlistCache && this.allowlistCache.exp > now)
      return { ...this.allowlistCache.value, models: [...this.allowlistCache.value.models] };
    const { repo, base, allowlistPath } = this.cfg.fleet;
    if (!this.github || !repo)
      throw new HttpError(503, 'model allowlist unavailable', {
        reason: 'GitHub App or FLEET_REPO not configured',
      });
    let file;
    try {
      file = await this.github.getFile(repo, allowlistPath, base);
    } catch (err) {
      log.warn('model allowlist read failed', { repo, path: allowlistPath, error: err.message });
      throw new HttpError(503, 'model allowlist unavailable', {
        reason: 'fleet repository read failed',
      });
    }
    if (!file)
      throw new HttpError(503, 'model allowlist unavailable', {
        reason: `${allowlistPath} missing on ${repo}@${base}`,
      });
    let doc;
    try {
      doc = parseYaml(file.text);
    } catch (err) {
      throw new HttpError(500, 'model allowlist unreadable', { reason: err.message });
    }
    const list = getPath(doc, `models.${this.cfg.tier}`);
    if (!Array.isArray(list))
      throw new HttpError(500, `model allowlist has no tier ${this.cfg.tier}`);
    const models = [];
    for (const entry of list) {
      if (typeof entry === 'string' && MODEL_RE.test(entry)) {
        if (!models.includes(entry)) models.push(entry);
      } else {
        log.warn('model allowlist entry dropped', {
          tier: this.cfg.tier,
          entry: String(entry).slice(0, 80),
        });
      }
    }
    const value = {
      tier: this.cfg.tier,
      models,
      path: allowlistPath,
      sha: file.sha,
      fetchedAt: new Date(now).toISOString(),
    };
    this.allowlistCache = { value, exp: now + this.cfg.cacheSeconds * 1000 };
    return { ...value, models: [...models] };
  }

  // ---- health -------------------------------------------------------------------------------

  /**
   * Readiness (DB, version) and liveliness. Never `/health`: that endpoint sends a request to every
   * provider and costs money. Neither needs auth; a 401 is retried with the admin key. An unreachable
   * proxy is reported (ready/live false), not thrown: the answer is the diagnosis.
   */
  async health() {
    const one = async (path) => {
      let res;
      try {
        res = await this.request('GET', path, { auth: false, raw: true });
        if (res.status === 401) res = await this.request('GET', path, { auth: true, raw: true });
      } catch {
        return { ok: false, httpStatus: null, body: null };
      }
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return {
        ok: res.ok,
        httpStatus: res.status,
        body: body && typeof body === 'object' ? body : null,
      };
    };
    const [readiness, liveliness] = await Promise.all([
      one('/health/readiness'),
      one('/health/liveliness'),
    ]);
    const rb = readiness.body || {};
    return {
      ready: readiness.ok,
      live: liveliness.ok,
      readiness: {
        httpStatus: readiness.httpStatus,
        status: typeof rb.status === 'string' ? rb.status : null,
        db: typeof rb.db === 'string' ? rb.db : null,
        litellmVersion: typeof rb.litellm_version === 'string' ? rb.litellm_version : null,
      },
      liveliness: { httpStatus: liveliness.httpStatus },
      url: this.cfg.url,
      at: new Date(this.now()).toISOString(),
    };
  }

  // ---- catalog ------------------------------------------------------------------------------

  /**
   * `/model/info` stripped to what a persona needs: alias, provider, upstream model, costs, limits,
   * tenant visibility and whether the alias is in the allowlist tier. Only `litellm_params.model` is
   * read (api_key, api_base credentials and friends never are); the final JSON is run through
   * redactSecrets as well, so a provider name that happens to look like a key still cannot leak.
   */
  async models() {
    const json = await this.request('GET', '/model/info');
    const rows = Array.isArray(json?.data) ? json.data : [];
    let allow = null;
    let allowlistError = null;
    try {
      allow = await this.allowlist();
    } catch (err) {
      allowlistError = err instanceof HttpError ? err.message : 'model allowlist unavailable';
    }
    const allowed = allow ? new Set(allow.models) : null;
    const models = rows
      .filter((r) => r && typeof r === 'object' && typeof r.model_name === 'string')
      .map((r) => {
        const params =
          r.litellm_params && typeof r.litellm_params === 'object' ? r.litellm_params : {};
        const info = r.model_info && typeof r.model_info === 'object' ? r.model_info : {};
        const upstream = typeof params.model === 'string' ? params.model : null;
        const slash = upstream ? upstream.indexOf('/') : -1;
        const provider =
          slash > 0
            ? upstream.slice(0, slash)
            : typeof info.litellm_provider === 'string' && info.litellm_provider
              ? info.litellm_provider
              : 'unknown';
        const inCost = finiteOrNull(info.input_cost_per_token);
        const outCost = finiteOrNull(info.output_cost_per_token);
        const maxIn = finiteOrNull(info.max_input_tokens);
        const maxOut = finiteOrNull(info.max_output_tokens);
        return {
          name: r.model_name,
          provider,
          upstream,
          inAllowlist: allowed ? allowed.has(r.model_name) : null,
          costs:
            inCost === null && outCost === null
              ? null
              : { inputPerToken: inCost, outputPerToken: outCost },
          limits:
            maxIn === null && maxOut === null
              ? null
              : { maxInputTokens: maxIn, maxOutputTokens: maxOut },
          tenantVisible: typeof info.tenant_visible === 'boolean' ? info.tenant_visible : null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const out = {
      count: models.length,
      allowlistTier: allow ? allow.tier : null,
      ...(allowlistError ? { allowlistError } : {}),
      models,
    };
    return this.redactOut(out, 'models');
  }

  /** Redact secret shapes in an outgoing document (belt and braces; the mapping above already strips). */
  redactOut(out, what) {
    const r = redactSecrets(JSON.stringify(out));
    if (r.total > 0)
      log.warn('llm-proxy response carried secret-shaped text; redacted', {
        what,
        redactions: r.redactions,
      });
    return JSON.parse(r.text);
  }

  // ---- keys ---------------------------------------------------------------------------------

  /** Every virtual key row as LiteLLM returns it (in-process only: rows carry the token hash). */
  async listKeyRows() {
    const rows = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const json = await this.request(
        'GET',
        `/key/list?return_full_object=true&size=${PAGE_SIZE}&page=${page}`,
      );
      const keys = Array.isArray(json?.keys)
        ? json.keys.filter((k) => k && typeof k === 'object')
        : [];
      rows.push(...keys);
      const totalPages = Number(json?.total_pages);
      if (keys.length < PAGE_SIZE || (Number.isFinite(totalPages) && page >= totalPages)) break;
    }
    return rows;
  }

  /** Public projection of one key row: never `token`, `key`, `key_name` or anything derived from them. */
  projectKey(row, allowModels) {
    const alias = typeof row.key_alias === 'string' && row.key_alias ? row.key_alias : null;
    const models = Array.isArray(row.models) ? row.models.filter((m) => typeof m === 'string') : [];
    const managed = this.managedAlias(alias);
    const drift = managed && allowModels ? diffModels(allowModels, models) : null;
    return {
      alias,
      managed,
      models,
      modelCount: models.length,
      maxBudget: finiteOrNull(row.max_budget),
      spend: finiteOrNull(row.spend),
      budgetResetAt: isoOrNull(row.budget_reset_at),
      expires: isoOrNull(row.expires),
      blocked: row.blocked === true,
      teamId: typeof row.team_id === 'string' && row.team_id ? row.team_id : null,
      createdAt: isoOrNull(row.created_at),
      drift: managed
        ? drift
          ? {
              missing: drift.missing,
              extra: drift.extra,
              inSync: drift.missing.length === 0 && drift.extra.length === 0,
            }
          : null
        : null,
    };
  }

  /**
   * Virtual keys by alias with their allowlist drift. Keys without an alias are listed (alias null,
   * unmanaged). When the allowlist cannot be read the keys still list, with drift null.
   */
  async keys() {
    const rows = await this.listKeyRows();
    let allow = null;
    let allowlistError = null;
    try {
      allow = await this.allowlist();
    } catch (err) {
      allowlistError = err instanceof HttpError ? err.message : 'model allowlist unavailable';
    }
    // Sorted by alias; alias-less keys (nothing to manage) last.
    const keys = rows
      .map((r) => this.projectKey(r, allow ? allow.models : null))
      .sort(
        (a, b) =>
          (a.alias === null) - (b.alias === null) ||
          (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0),
      );
    const out = {
      count: keys.length,
      allowlist: allow
        ? { tier: allow.tier, count: allow.models.length, sha: allow.sha }
        : { tier: this.cfg.tier, count: null, sha: null, error: allowlistError },
      managedAliases: this.cfg.managedAliases,
      excludeAliases: this.cfg.excludeAliases,
      keys,
    };
    return this.redactOut(out, 'keys');
  }

  // ---- reconcile ----------------------------------------------------------------------------

  /**
   * Put the allowlist tier on every managed key that drifted (missing or extra models). Refuses an
   * empty allowlist (409: a parse slip must never blank the fleet's keys), refuses to overlap itself
   * (409), never touches unmanaged or excluded aliases, and only ever sends `{key, models}` to
   * /key/update: budgets, expiry and metadata stay as they are. The key token is used here and nowhere
   * else. Audits `llmproxy.key.updated` per changed key and one `llmproxy.reconciled` summary (the
   * automatic path summarises only when something changed, so the audit stream is not one row per poll).
   */
  async reconcile({ dryRun = false, aliases = null, auto = false } = {}, principal = null) {
    if (this.reconciling) throw new HttpError(409, 'reconcile in progress');
    this.reconciling = true;
    try {
      const allow = await this.allowlist();
      if (allow.models.length < 1)
        throw new HttpError(409, 'allowlist is empty; refusing to blank keys', {
          tier: allow.tier,
          sha: allow.sha,
        });
      const filter = Array.isArray(aliases) && aliases.length ? new Set(aliases) : null;
      const rows = await this.listKeyRows();
      const actor = principal ? actorOf(principal) : 'control-api';
      const result = {
        dryRun: Boolean(dryRun),
        tier: allow.tier,
        allowlistCount: allow.models.length,
        sha: allow.sha,
        checked: 0,
        changed: 0,
        failed: 0,
        keys: [],
        at: new Date(this.now()).toISOString(),
      };
      for (const row of rows) {
        const alias = typeof row.key_alias === 'string' ? row.key_alias : '';
        if (!this.managedAlias(alias)) continue;
        if (filter && !filter.has(alias)) continue;
        result.checked += 1;
        const have = Array.isArray(row.models)
          ? row.models.filter((m) => typeof m === 'string')
          : [];
        const { missing, extra } = diffModels(allow.models, have);
        const entry = { alias, changed: false, added: missing, removed: extra };
        if (missing.length || extra.length) {
          if (dryRun) {
            entry.changed = true;
            result.changed += 1;
          } else if (typeof row.token !== 'string' || !row.token) {
            entry.error = 'key row has no token reference';
            result.failed += 1;
          } else {
            try {
              // `key` is LiteLLM's hashed token as /key/list returns it; it stays in this call.
              await this.request('POST', '/key/update', {
                body: { key: row.token, models: allow.models },
              });
              entry.changed = true;
              result.changed += 1;
              if (this.audit)
                await this.audit.append({
                  slug: this.cfg.hubSlug,
                  event: 'llmproxy.key.updated',
                  actor,
                  subject: alias,
                  data: { alias, added: missing, removed: extra, tier: allow.tier, sha: allow.sha },
                });
            } catch (err) {
              entry.error = err instanceof HttpError ? err.message : 'update failed';
              result.failed += 1;
              log.warn('llm-proxy key update failed', {
                alias,
                error: err.message,
                status: err.status,
              });
            }
          }
        }
        result.keys.push(entry);
      }
      result.keys.sort((a, b) => a.alias.localeCompare(b.alias));
      if (!dryRun && result.failed === 0)
        this.lastReconcile = { sha: allow.sha, at: result.at, changed: result.changed };
      const changedAliases = result.keys.filter((k) => k.changed).map((k) => k.alias);
      if (this.audit && (!auto || result.changed > 0 || result.failed > 0)) {
        await this.audit.append({
          slug: this.cfg.hubSlug,
          event: 'llmproxy.reconciled',
          actor,
          subject: allow.tier,
          data: {
            dryRun: result.dryRun,
            auto: Boolean(auto),
            checked: result.checked,
            changed: result.changed,
            failed: result.failed,
            tier: allow.tier,
            sha: allow.sha,
            aliases: changedAliases,
          },
        });
      }
      return result;
    } finally {
      this.reconciling = false;
    }
  }

  /**
   * The auto loop tick (LLM_PROXY_SYNC_MODE=auto). Every tick does the full compare (a handful of
   * keys) so hand-edited keys drift back to the allowlist; failures are logged, never thrown.
   */
  async poll() {
    if (!this.autoSync) return null;
    try {
      const out = await this.reconcile({ dryRun: false, auto: true }, null);
      if (out.changed > 0 || out.failed > 0)
        log.info('llm-proxy allowlist synced', {
          tier: out.tier,
          sha: out.sha,
          checked: out.checked,
          changed: out.changed,
          failed: out.failed,
        });
      return out;
    } catch (err) {
      log.warn('llm-proxy allowlist sync failed', { error: err.message, status: err.status });
      return null;
    }
  }

  // ---- probe --------------------------------------------------------------------------------

  /** Sliding one-hour window per actor; throws 429 past LLM_PROXY_PROBE_PER_HOUR. */
  takeProbeSlot(actor) {
    this.takeProbeSlots(actor, 1);
  }

  /**
   * Charge `n` probe slots up front. All-or-nothing: a 429 records nothing, so a refused
   * preflight cannot leak a partial charge into the actor's hour window.
   */
  takeProbeSlots(actor, n) {
    const count = Number(n);
    const now = this.now();
    const recent = (this.probeWindow.get(actor) || []).filter((t) => t > now - 3600_000);
    if (!Number.isInteger(count) || count < 0 || recent.length + count > this.cfg.probePerHour)
      throw new HttpError(
        429,
        `probe rate limit reached (${this.cfg.probePerHour} per hour per actor)`,
        {
          retryAfterSeconds: recent.length ? Math.ceil((recent[0] + 3600_000 - now) / 1000) : 3600,
        },
      );
    for (let i = 0; i < count; i++) recent.push(now);
    this.probeWindow.set(actor, recent);
    if (this.probeWindow.size > 500)
      for (const [k, v] of this.probeWindow)
        if (!v.some((t) => t > now - 3600_000)) this.probeWindow.delete(k);
  }

  /**
   * One tiny chat completion through the proxy with the admin key. Tags are `agent:<persona|control-api>`,
   * `job:probe`, and `control-api:probe`. A human principal also gets `human:kc:<sub>` (or email).
   * A model must be a catalog alias or an allowlist entry (400 otherwise). The
   * upstream verdict is the answer (ok false with the status and a redacted, capped message), not a 502.
   */
  async probe({ model, maxTokens = 1 } = {}, principal = null) {
    if (typeof model !== 'string' || !MODEL_RE.test(model))
      throw new HttpError(400, 'model is required (LiteLLM model alias)');
    const tokens = Number(maxTokens ?? 1);
    if (!Number.isInteger(tokens) || tokens < 1 || tokens > PROBE_MAX_TOKENS)
      throw new HttpError(400, `maxTokens must be an integer 1..${PROBE_MAX_TOKENS}`);
    const actor = principal ? actorOf(principal) : 'control-api';
    this.takeProbeSlot(actor);
    const known = new Set();
    const catalog = await this.models();
    for (const m of catalog.models) known.add(m.name);
    try {
      for (const m of (await this.allowlist()).models) known.add(m);
    } catch {
      // the catalog alone decides when the allowlist is unreadable
    }
    if (!known.has(model))
      throw new HttpError(
        400,
        `unknown model ${model} (not in the proxy catalog or the allowlist)`,
      );
    const out = await this.completeProbe(model, principal, { job: 'probe', maxTokens: tokens });
    if (this.audit)
      await this.audit.append({
        slug: this.cfg.hubSlug,
        event: 'llmproxy.probe',
        actor,
        subject: model,
        data: { model, ok: out.ok, status: out.status, latencyMs: out.latencyMs },
      });
    return this.redactOut(out, 'probe');
  }

  /**
   * Completion half of probe(): no slot, no membership check, no audit. Preflight
   * calls this with job `preflight` and a hard-coded one-token budget.
   */
  async completeProbe(model, principal, { job = 'probe', maxTokens = 1 } = {}) {
    const started = this.now();
    const preflight = job === 'preflight';
    try {
      const attribution = probeAttribution(principal, job);
      const payload = {
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: maxTokens,
        user: `agent:${attribution.seat}`,
        metadata: { tags: attribution.tags },
        litellm_metadata: { tags: attribution.tags, end_user: `agent:${attribution.seat}` },
      };
      // Preflight must observe the named alias itself. Fallbacks and retries would
      // hide a broken primary and multiply the documented one-completion bound.
      if (preflight) {
        payload.disable_fallbacks = true;
        payload.num_retries = 0;
      }
      const res = await this.request('POST', '/chat/completions', {
        body: payload,
        timeoutMs: PROBE_TIMEOUT_MS,
        raw: true,
      });
      const latencyMs = Math.max(0, this.now() - started);
      let body = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      if (res.ok) {
        if (preflight && servedByFallback(res))
          return {
            ok: false,
            status: res.status,
            latencyMs,
            model,
            id: typeof body?.id === 'string' ? body.id : null,
            usage: null,
            error: 'llm-proxy served a fallback',
          };
        const usage = body?.usage && typeof body.usage === 'object' ? body.usage : null;
        return {
          ok: true,
          status: res.status,
          latencyMs,
          model,
          id: typeof body?.id === 'string' ? body.id : null,
          usage: usage
            ? {
                promptTokens: finiteOrNull(usage.prompt_tokens),
                completionTokens: finiteOrNull(usage.completion_tokens),
                totalTokens: finiteOrNull(usage.total_tokens),
              }
            : null,
          error: null,
        };
      }
      return {
        ok: false,
        status: res.status,
        latencyMs,
        model,
        id: null,
        usage: null,
        error: providerAccountMessage({ status: res.status, body, model }) ?? this.safeError(body),
      };
    } catch (err) {
      const latencyMs = Math.max(0, this.now() - started);
      const reason =
        err instanceof HttpError && err.details?.upstream?.reason
          ? err.details.upstream.reason
          : 'unreachable';
      return {
        ok: false,
        status: null,
        latencyMs,
        model,
        id: null,
        usage: null,
        error: `llm-proxy ${reason}`,
      };
    }
  }

  /** Fleet catalog file for preflight. Cached like the allowlist; 503 when the source is missing. */
  async readCatalogFile() {
    const now = this.now();
    if (this.catalogCache && this.catalogCache.exp > now) return { ...this.catalogCache.value };
    const { repo, base, catalogPath } = this.cfg.fleet;
    if (!this.github || !repo)
      throw new HttpError(503, 'model catalog unavailable', {
        reason: 'GitHub App or FLEET_REPO not configured',
      });
    let file;
    try {
      file = await this.github.getFile(repo, catalogPath, base);
    } catch (err) {
      log.warn('model catalog read failed', { repo, path: catalogPath, error: err.message });
      throw new HttpError(503, 'model catalog unavailable', {
        reason: 'fleet repository read failed',
      });
    }
    if (!file)
      throw new HttpError(503, 'model catalog unavailable', {
        reason: `${catalogPath} missing on ${repo}@${base}`,
      });
    const value = { text: file.text, sha: file.sha, path: catalogPath, ref: base };
    this.catalogCache = { value, exp: now + this.cfg.cacheSeconds * 1000 };
    return { ...value };
  }

  async auditPreflight(actor, catalogPath, data) {
    if (!this.audit) return;
    await this.audit.append({
      slug: this.cfg.hubSlug,
      event: 'llmproxy.preflight',
      actor,
      subject: catalogPath,
      data,
    });
  }

  /**
   * Verify catalog aliases and fallback rungs. Input is validated before any I/O.
   * A refused plan, a dry run, or a 429 charges no slots and sends no completion.
   */
  async preflight(
    {
      aliases = null,
      maxProbes = PREFLIGHT_DEFAULTS.maxProbes,
      dryRun = false,
      concurrency = 2,
    } = {},
    principal = null,
  ) {
    if (!Number.isInteger(maxProbes) || maxProbes < 1 || maxProbes > PREFLIGHT_DEFAULTS.maxProbes)
      throw new HttpError(400, `maxProbes must be an integer 1..${PREFLIGHT_DEFAULTS.maxProbes}`);
    if (aliases !== null) {
      if (
        !Array.isArray(aliases) ||
        aliases.length > 50 ||
        !aliases.every((name) => typeof name === 'string' && MODEL_RE.test(name))
      )
        throw new HttpError(400, 'aliases must be an array of at most 50 model names');
    }
    if (typeof dryRun !== 'boolean') throw new HttpError(400, 'dryRun must be a boolean');

    const actor = principal ? actorOf(principal) : 'control-api';
    const catalogPath = this.cfg.fleet.catalogPath;
    const aliasCount = Array.isArray(aliases) ? aliases.length : 0;
    let file;
    try {
      file = await this.readCatalogFile();
    } catch (err) {
      await this.auditPreflight(actor, catalogPath, {
        catalogSha: null,
        dryRun,
        aliases: aliasCount,
        planned: 0,
        reason: 'catalog-unavailable',
        adoptable: false,
        summary: { pass: 0, degraded: 0, fail: 0, unknown: 0 },
      });
      throw err;
    }

    const parsed = parseCatalogChains(file.text);
    let live;
    try {
      live = await this.models();
    } catch (err) {
      await this.auditPreflight(actor, catalogPath, {
        catalogSha: file.sha,
        dryRun,
        aliases: aliasCount,
        planned: 0,
        reason: 'live-catalog-unavailable',
        adoptable: false,
        summary: { pass: 0, degraded: 0, fail: 0, unknown: 0 },
      });
      throw err;
    }
    const liveCatalog = live.models.map((m) => m.name);
    const plan = planPreflight({ ...parsed, aliases, liveCatalog, maxProbes });
    const planned = plan.ok
      ? plan.probes.length
      : Number.isInteger(plan.planned)
        ? plan.planned
        : 0;
    let results = new Map();
    if (plan.ok && !dryRun) {
      try {
        this.takeProbeSlots(actor, plan.probes.length);
      } catch (err) {
        const refused = judgePreflight({ plan, results, maxProbes });
        await this.auditPreflight(actor, catalogPath, {
          catalogSha: file.sha,
          dryRun,
          aliases: aliasCount || refused.aliases.length,
          planned,
          reason: 'probe-rate-limit',
          adoptable: false,
          summary: refused.summary,
        });
        throw err;
      }
      results = await runPreflight({
        plan,
        probeOne: (model) =>
          this.completeProbe(model, principal, { job: 'preflight', maxTokens: 1 }),
        concurrency,
        maxProbes,
      });
    }
    const judged = judgePreflight({ plan, results, maxProbes });
    const out = {
      ...judged,
      catalog: { path: file.path, ref: file.ref, sha: file.sha },
      dryRun,
      planned,
    };
    if (parsed.errors.length) out.errors = [...parsed.errors];
    const data = {
      catalogSha: file.sha,
      dryRun,
      aliases: aliasCount || out.aliases.length,
      planned,
      adoptable: out.adoptable,
      summary: out.summary,
    };
    if (out.reason) data.reason = out.reason;
    await this.auditPreflight(actor, catalogPath, data);
    return this.redactOut(out, 'preflight');
  }

  /** Upstream error text for a probe answer: redacted, the admin key blanked whatever its shape, 300 chars. */
  safeError(body) {
    let msg =
      body?.error?.message ?? body?.error ?? body?.message ?? body?.detail ?? 'upstream error';
    if (typeof msg !== 'string') msg = JSON.stringify(msg);
    if (this.cfg.adminKey) msg = msg.split(this.cfg.adminKey).join('[redacted]');
    return redactSecrets(msg).text.slice(0, 300);
  }
}

/** Header value from a fetch Response or a plain header map. */
function headerValue(res, name) {
  const headers = res?.headers;
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  if (typeof headers === 'object') {
    const target = String(name).toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) return String(v || '');
    }
  }
  return '';
}

/**
 * True when the proxy answered from a fallback rung. The hook sets `x-axle-failover: true`;
 * LiteLLM may also emit `x-litellm-attempted-fallbacks`.
 */
function servedByFallback(res) {
  const failover = headerValue(res, 'x-axle-failover').trim().toLowerCase();
  if (failover === 'true' || failover === '1') return true;
  const attempted = headerValue(res, 'x-litellm-attempted-fallbacks').trim();
  return attempted !== '' && attempted !== '0' && attempted !== '[]';
}
