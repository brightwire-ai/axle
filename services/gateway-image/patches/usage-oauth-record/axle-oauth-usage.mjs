/**
 * Per-turn OAuth usage for the Pulse model-usage page.
 *
 * Counts and quota percents only. This module never reads or writes access tokens,
 * refresh tokens, account ids, or Authorization headers, and it does not log.
 *
 * Quota shapes that are actually returned (see docs/design/subscription-model-usage.md):
 *   ChatGPT/Codex  GET https://chatgpt.com/backend-api/wham/usage
 *                  and response headers x-codex-primary-* / x-codex-secondary-*
 *   xAI SuperGrok  no subscription percent in the OAuth response headers.
 *                  The usage-exhausted body can include tokens (actual/limit): N/M.
 */

const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MAX_AGENTS = 32;
const MAX_WINDOWS = 8;
const MAX_INT = Number.MAX_SAFE_INTEGER;

export const QUOTA_WARN_PERCENT = 80;

function finite(value) {
  const n =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number(value)
        : NaN;
  return Number.isFinite(n) ? n : null;
}

function count(value) {
  const n = finite(value);
  if (n === null || n < 0) return null;
  return Math.min(MAX_INT, Math.floor(n));
}

function add(a, b) {
  return Math.min(MAX_INT, (a || 0) + (b || 0));
}

export function agentIdOf(value) {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return AGENT_ID_RE.test(id) ? id : null;
}

/** OpenAI chat `prompt_tokens` / Codex `input_tokens` / OpenClaw `{input, output}`. Null when the body has no counts. */
export function tokenCounts(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const prompt = count(
    usage.prompt_tokens ?? usage.promptTokens ?? usage.input_tokens ?? usage.input,
  );
  const completion = count(
    usage.completion_tokens ?? usage.completionTokens ?? usage.output_tokens ?? usage.output,
  );
  if (prompt === null && completion === null) return null;
  const p = prompt ?? 0;
  const c = completion ?? 0;
  const total = count(usage.total_tokens ?? usage.totalTokens ?? usage.total);
  return { prompt: p, completion: c, total: total ?? Math.min(MAX_INT, p + c) };
}

/** A turn the success path can store. Null when the response carried no token counts. */
export function axleOauthTurn(agentId, usage) {
  const counts = tokenCounts(usage);
  if (!counts) return null;
  return { agentId: agentIdOf(agentId) ?? 'unattributed', ...counts };
}

function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want && v != null && v !== '') return String(v);
  }
  return null;
}

function windowFrom(label, usedPercent, resetAtSeconds, windowMinutes) {
  const pct = finite(usedPercent);
  if (pct === null) return null;
  const win = {
    label: String(label || 'window').slice(0, 24),
    usedPercent: Math.min(100, Math.max(0, pct)),
  };
  const resetSec = finite(resetAtSeconds);
  if (resetSec !== null && resetSec > 0) win.resetAt = Math.round(resetSec * 1000);
  const minutes = finite(windowMinutes);
  if (minutes !== null && minutes > 0) win.windowMinutes = Math.round(minutes);
  return win;
}

/**
 * Codex response headers. openai/codex `parse_rate_limit_for_limit` (codex-api rate_limits.rs):
 * x-codex-primary-used-percent, x-codex-primary-window-minutes, x-codex-primary-reset-at (unix seconds),
 * and the secondary trio. Credits headers are not a subscription percent and are ignored.
 */
export function quotaFromCodexHeaders(headers) {
  const windows = [];
  for (const [kind, label] of [
    ['primary', 'primary'],
    ['secondary', 'secondary'],
  ]) {
    const win = windowFrom(
      label,
      headerGet(headers, `x-codex-${kind}-used-percent`),
      headerGet(headers, `x-codex-${kind}-reset-at`),
      headerGet(headers, `x-codex-${kind}-window-minutes`),
    );
    if (win) windows.push(win);
  }
  return windows.length ? { windows } : null;
}

function whamWindow(raw, labelFallback) {
  if (!raw || typeof raw !== 'object') return null;
  const seconds = finite(raw.limit_window_seconds);
  const hours = seconds !== null ? Math.max(1, Math.round(seconds / 3600)) : null;
  const label =
    hours === null ? labelFallback : hours >= 168 ? 'Week' : hours >= 24 ? 'Day' : `${hours}h`;
  return windowFrom(label, raw.used_percent, raw.reset_at, hours === null ? null : hours * 60);
}

/**
 * ChatGPT backend-api wham/usage, the body OpenClaw 2026.9.5 fetchCodexUsage and the
 * usage-*.mjs WHAM probe both parse: rate_limit.primary_window / secondary_window
 * with used_percent and reset_at (unix seconds). limit_window_seconds and plan_type
 * are on the Codex snapshot fetch; the probe schema omits them and that is fine.
 */
export function quotaFromWhamUsage(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const rate = body.rate_limit;
  if (!rate || typeof rate !== 'object') return null;
  const windows = [
    whamWindow(rate.primary_window, 'primary'),
    whamWindow(rate.secondary_window, 'secondary'),
  ].filter(Boolean);
  if (!windows.length) return null;
  const quota = { windows };
  if (typeof body.plan_type === 'string' && body.plan_type.trim())
    quota.plan = body.plan_type.trim().slice(0, 80);
  return quota;
}

const XAI_FRACTION = /tokens\s*\(actual\/limit\)\s*:\s*(\d+)\s*\/\s*(\d+)/i;
const XAI_WINDOW = /rolling\s+(\d+)\s*-?\s*hour/i;
const XAI_EXHAUSTED =
  /usage balance exhausted|included free usage|used all (?:the )?included|upgrade to a grok subscription/i;

/**
 * xAI's API rate-limit headers (x-ratelimit-*) are requests-per-second and tokens-per-minute
 * for API keys, not the SuperGrok weekly percent. They are not read here.
 * The subscription body observed on the hub (2026-10-03) includes tokens (actual/limit): N/M.
 * Without that fraction the percent stays unknown; a 402 alone is not stored as 100%.
 */
export function quotaFromXaiText(text) {
  if (typeof text !== 'string' || !text) return null;
  const frac = XAI_FRACTION.exec(text);
  if (frac) {
    const used = Number(frac[1]);
    const limit = Number(frac[2]);
    if (limit > 0) {
      const hours = XAI_WINDOW.exec(text);
      const label = hours ? `${hours[1]}h` : 'window';
      const win = windowFrom(
        label,
        (used / limit) * 100,
        null,
        hours ? Number(hours[1]) * 60 : null,
      );
      return win ? { windows: [win], exhausted: used >= limit } : null;
    }
  }
  if (XAI_EXHAUSTED.test(text)) return { exhausted: true, windows: [] };
  return null;
}

function family(provider) {
  const p = String(provider || '').toLowerCase();
  if (p === 'openai' || p.startsWith('openai-') || p.startsWith('openai/')) return 'openai';
  if (p === 'xai' || p.startsWith('xai-') || p.startsWith('xai/')) return 'xai';
  return null;
}

const noted = new Map();

/** Remember a quota observation for this process. The auth-status read merges it; nothing is logged. */
export function noteQuotaText(provider, text) {
  if (family(provider) !== 'xai') return false;
  const quota = quotaFromXaiText(text);
  if (!quota) return false;
  noted.set('xai', mergeQuota(noted.get('xai'), quota));
  return true;
}

export function peekQuota(provider) {
  const key = family(provider);
  return key ? (noted.get(key) ?? null) : null;
}

export function resetNotedQuota() {
  noted.clear();
}

function emptyAxle() {
  return { tokensByAgent: {}, fallbacks: 0, quota: null };
}

function cloneAxle(axle) {
  const base = axle && typeof axle === 'object' ? axle : {};
  const tokensByAgent = {};
  if (base.tokensByAgent && typeof base.tokensByAgent === 'object') {
    for (const [id, row] of Object.entries(base.tokensByAgent)) {
      if (!agentIdOf(id) || !row || typeof row !== 'object') continue;
      tokensByAgent[id] = {
        prompt: count(row.prompt) ?? 0,
        completion: count(row.completion) ?? 0,
        total: count(row.total) ?? 0,
      };
    }
  }
  return {
    tokensByAgent,
    fallbacks: count(base.fallbacks) ?? 0,
    quota:
      base.quota && typeof base.quota === 'object'
        ? {
            ...base.quota,
            windows: Array.isArray(base.quota.windows)
              ? base.quota.windows.map((w) => ({ ...w }))
              : [],
          }
        : null,
  };
}

function mergeWindows(current, incoming) {
  const byLabel = new Map();
  for (const w of [...(current || []), ...(incoming || [])]) {
    if (!w || typeof w !== 'object' || finite(w.usedPercent) === null) continue;
    const label = String(w.label || 'window').slice(0, 24);
    const prev = byLabel.get(label);
    if (!prev || w.usedPercent >= prev.usedPercent) byLabel.set(label, { ...prev, ...w, label });
  }
  return [...byLabel.values()].slice(0, MAX_WINDOWS);
}

export function mergeQuota(current, incoming) {
  if (!incoming) return current ?? null;
  const windows = mergeWindows(current?.windows, incoming.windows);
  const plan =
    typeof incoming.plan === 'string' && incoming.plan.trim()
      ? incoming.plan.trim().slice(0, 80)
      : current?.plan;
  const exhausted = incoming.exhausted === true || current?.exhausted === true;
  if (!windows.length && !plan && !exhausted) return current ?? null;
  const out = {};
  if (plan) out.plan = plan;
  if (windows.length) out.windows = windows;
  if (exhausted) out.exhausted = true;
  return out;
}

export function applyTurn(axle, turn) {
  const next = cloneAxle(axle);
  if (turn && agentIdOf(turn.agentId)) {
    const ids = Object.keys(next.tokensByAgent);
    if (ids.length < MAX_AGENTS || next.tokensByAgent[turn.agentId]) {
      const row = next.tokensByAgent[turn.agentId] ?? { prompt: 0, completion: 0, total: 0 };
      row.prompt = add(row.prompt, count(turn.prompt) ?? 0);
      row.completion = add(row.completion, count(turn.completion) ?? 0);
      row.total = add(row.total, count(turn.total) ?? 0);
      next.tokensByAgent[turn.agentId] = row;
    }
  }
  if (turn?.quota) next.quota = mergeQuota(next.quota, turn.quota);
  return next;
}

export function applyFallback(axle, extra) {
  const next = cloneAxle(axle);
  next.fallbacks = add(next.fallbacks, 1);
  if (extra?.quota) next.quota = mergeQuota(next.quota, extra.quota);
  return next;
}

function publicWindows(windows) {
  return (windows || [])
    .slice(0, MAX_WINDOWS)
    .map((w) => {
      const out = {
        label: String(w.label || 'window').slice(0, 24),
        usedPercent: Math.min(100, Math.max(0, finite(w.usedPercent) ?? 0)),
      };
      const reset = count(w.resetAt);
      if (reset) out.resetAt = reset;
      const minutes = count(w.windowMinutes);
      if (minutes) out.windowMinutes = minutes;
      return out;
    })
    .filter((w) => finite(w.usedPercent) !== null);
}

/** Safe fields for models.authStatus. No credential, email, or header value. */
export function projectUsage(stats) {
  const axle = stats && typeof stats === 'object' ? stats.axle : null;
  if (!axle || typeof axle !== 'object') return null;
  const tokensByAgent = Object.entries(cloneAxle(axle).tokensByAgent)
    .slice(0, MAX_AGENTS)
    .map(([agentId, row]) => ({
      agentId,
      prompt: row.prompt,
      completion: row.completion,
      total: row.total,
    }));
  const quota = axle.quota && typeof axle.quota === 'object' ? axle.quota : null;
  const windows = publicWindows(quota?.windows);
  const plan =
    typeof quota?.plan === 'string' && quota.plan.trim() ? quota.plan.trim().slice(0, 80) : null;
  const fallbacks = count(axle.fallbacks) ?? 0;
  if (
    !tokensByAgent.length &&
    !windows.length &&
    !plan &&
    fallbacks === 0 &&
    quota?.exhausted !== true
  )
    return null;
  const out = { fallbacks };
  if (plan) out.plan = plan;
  if (windows.length) out.windows = windows;
  if (quota?.exhausted === true) out.exhausted = true;
  if (tokensByAgent.length) out.tokensByAgent = tokensByAgent;
  return out;
}

/** Profile field for models.authStatus: `{ usageRecord }` or `{}`. */
export function axleProjectProfile(stats, provider) {
  const recorded = projectUsage(stats);
  const notedQuota = peekQuota(provider);
  const usageRecord = recorded ? { ...recorded } : {};
  if (notedQuota) {
    const merged = mergeQuota(
      usageRecord.windows ? { windows: usageRecord.windows, plan: usageRecord.plan } : null,
      notedQuota,
    );
    if (merged?.windows) usageRecord.windows = publicWindows(merged.windows);
    if (merged?.plan && !usageRecord.plan) usageRecord.plan = merged.plan;
    if (merged?.exhausted) usageRecord.exhausted = true;
  }
  if (
    !usageRecord.windows?.length &&
    !usageRecord.tokensByAgent &&
    !usageRecord.plan &&
    !usageRecord.fallbacks &&
    !usageRecord.exhausted
  )
    return {};
  if (usageRecord.fallbacks === undefined) usageRecord.fallbacks = 0;
  return { usageRecord };
}

export { emptyAxle };
