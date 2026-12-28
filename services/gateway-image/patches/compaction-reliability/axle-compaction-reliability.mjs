/**
 * Session compaction that finishes before a channel turn is blocked.
 *
 * OpenClaw's preflight uses the declared context window and, when
 * agents.defaults.compaction.model is set, one model and maxAttempts=1.
 * A litellm/Auto window of 500k lets a gpt-5.6-sol turn (budget 252k)
 * grow past the real limit, then kimi-k3 times out and the user is told
 * to run /compact or /new.
 *
 * This module is pure. The gateway patch supplies transcript reads,
 * compaction calls, and session writes.
 */

export const PROACTIVE_SHARE = 0.65;
export const AUTO_TURN_BUDGET = 252_000;
// OpenAI subscription turns reject around this prompt size. Card sessions on
// xAI or OpenAI schedule compaction once history reaches 65% of it, whatever
// larger window the catalog declares. The turn still starts under that cap.
export const SUBSCRIPTION_PROMPT_CAP = 252_000;
export const KEEP_RECENT_USER_TURNS = 3;
export const SUMMARY_CHAR_CAP = 4_000;
export const EXCERPT_CHARS = 240;

const DEFAULT_CHAIN = Object.freeze([
  'litellm/gemini-2.5-flash',
  'litellm/gemini-2.5-pro',
  'openai/gpt-5.6-sol',
  'litellm/default',
]);

const SUBSCRIPTION_PROVIDERS = new Set(['xai', 'openai', 'openai-codex']);
const CARD_GUARD_OFF = new Set(['0', 'false', 'off', 'no']);

const AUTO_BUDGET_KEYS = new Set([
  'auto',
  'litellm/auto',
  'auto-economy',
  'litellm/auto-economy',
  'auto-performance',
  'litellm/auto-performance',
]);

const pendingBackground = new Map();
const inflightBackground = new Map();

function finiteInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.floor(n) : void 0;
}

function clampShare(value, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0 || n >= 1) return fallback;
  return n;
}

export function proactiveShare(env = process.env) {
  return clampShare(env?.AXLE_COMPACTION_PROACTIVE_SHARE, PROACTIVE_SHARE);
}

function modelKey(provider, model) {
  const p = String(provider ?? '')
    .trim()
    .toLowerCase();
  const m = String(model ?? '')
    .trim()
    .toLowerCase();
  if (m.includes('/')) return m;
  return p && m ? `${p}/${m}` : m || p;
}

/**
 * Effective turn budget. Auto's catalog window is not the budget the
 * routed model can spend. A larger declared window is clamped to the
 * known budget; a smaller declaration is kept.
 */
export function effectiveTurnBudget(params) {
  const declared = finiteInt(params?.declaredTokens);
  const key = modelKey(params?.provider, params?.model);
  const bare = String(params?.model ?? '')
    .trim()
    .toLowerCase();
  const known = AUTO_BUDGET_KEYS.has(key) || AUTO_BUDGET_KEYS.has(bare) ? AUTO_TURN_BUDGET : void 0;
  if (known && declared && declared > known) return known;
  if (known && !declared) return known;
  if (declared && declared > 0) return declared;
  return known ?? 0;
}

/** Card sessions are `agent:<persona>:card:<cardId>`. Conversation and channel keys are not. */
export function isCardSession(sessionKey) {
  return typeof sessionKey === 'string' && sessionKey.includes(':card:');
}

export function isSubscriptionModel(provider, model) {
  const key = modelKey(provider, model);
  const name = key.includes('/')
    ? key.slice(0, key.indexOf('/'))
    : String(provider ?? '')
        .trim()
        .toLowerCase();
  return SUBSCRIPTION_PROVIDERS.has(name);
}

/**
 * Card-session subscription guard. Unset is on. 0, false, off, or no disables it
 * without another image build (AXLE_CARD_SUBSCRIPTION_GUARD on the gateway).
 */
export function cardSubscriptionGuardEnabled(env = process.env) {
  const raw = String(env?.AXLE_CARD_SUBSCRIPTION_GUARD ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !CARD_GUARD_OFF.has(raw);
}

function cardSubscriptionApplies(params, env = process.env) {
  if (!cardSubscriptionGuardEnabled(env)) return false;
  if (!isCardSession(params?.sessionKey)) return false;
  return isSubscriptionModel(params?.provider, params?.model);
}

/**
 * Lower the preflight line for a card session that is about to call xAI or OpenAI.
 * A 2M catalog window must not wait until 470k tokens against a 252k allowance.
 * Other sessions keep `base`.
 */
export function cardSubscriptionThreshold(base, params, env = process.env) {
  if (!cardSubscriptionApplies(params, env)) return base;
  const capLine = Math.floor(SUBSCRIPTION_PROMPT_CAP * proactiveShare(env));
  const upstream = Math.max(0, finiteInt(base) ?? 0);
  if (upstream <= 0) return capLine;
  return Math.min(upstream, capLine);
}

/** Tokens at which compaction should already have run (about 65% of the budget). */
export function proactiveThreshold(upstream, contextWindow, env = process.env) {
  const window = Math.max(0, finiteInt(contextWindow) ?? 0);
  const share = proactiveShare(env);
  const early = window > 0 ? Math.floor(window * share) : 0;
  const base = Math.max(0, finiteInt(upstream) ?? 0);
  if (early <= 0) return base;
  if (base <= 0) return early;
  return Math.min(base, early);
}

/**
 * @returns {"defer" | "join" | "block"}
 * defer: compact after this turn. The turn starts now.
 * join: history is already over the hard budget and a background compact is writing.
 * block: history is over the hard budget; shrink it before the model call.
 * A card session on xAI or OpenAI still lowers its preflight line to 65% of the
 * 252k cap (cardSubscriptionThreshold), but that band defers. Blocking there
 * ran synchronous compaction inside the 300s run-turn and the planning-seat
 * turn was aborted before any model call. litellm/default never entered that
 * path, so the coding seat kept running. At or over the cap the prompt would
 * be rejected, so the turn still waits.
 */
export function compactionTiming(params, env = process.env) {
  const tokens = Math.max(0, finiteInt(params?.tokens) ?? 0);
  let budget = Math.max(0, finiteInt(params?.budget) ?? 0);
  const guard = cardSubscriptionApplies(params, env);
  if (guard)
    budget = budget > 0 ? Math.min(budget, SUBSCRIPTION_PROMPT_CAP) : SUBSCRIPTION_PROMPT_CAP;
  const known = tokens > 0 && budget > 0;
  const overBudget = known && tokens >= budget;
  const unknownBytePressure = params?.byteTrigger === true && !known;
  if (params?.inFlight && (overBudget || unknownBytePressure)) return 'join';
  if (overBudget || unknownBytePressure) return 'block';
  return 'defer';
}

export function backgroundInFlight(sessionKey) {
  return inflightBackground.has(sessionKey);
}

export function noteBackgroundCompaction(sessionKey, run) {
  if (!sessionKey || typeof run !== 'function') return false;
  if (inflightBackground.has(sessionKey)) return false;
  pendingBackground.set(sessionKey, run);
  return true;
}

export function awaitBackgroundCompaction(sessionKey) {
  return inflightBackground.get(sessionKey) ?? Promise.resolve();
}

export function kickBackgroundCompaction(sessionKey) {
  const run = pendingBackground.get(sessionKey);
  if (!run || inflightBackground.has(sessionKey)) return false;
  pendingBackground.delete(sessionKey);
  const job = Promise.resolve()
    .then(run)
    .catch((err) => {
      logCompaction({
        event: 'axle_compaction_background_failed',
        sessionKey,
        reason: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      if (inflightBackground.get(sessionKey) === job) inflightBackground.delete(sessionKey);
    });
  inflightBackground.set(sessionKey, job);
  return true;
}

/** Test hook. Production gateways do not call this. */
export function resetBackgroundCompactionForTest() {
  pendingBackground.clear();
  inflightBackground.clear();
}

export function logCompaction(fields) {
  const payload = {
    component: 'axle_compaction',
    ...fields,
  };
  console.warn(JSON.stringify(payload));
  return payload;
}

export function preflightFailureAction(reason) {
  const text = String(reason ?? '');
  if (/session changed before/i.test(text)) return 'throw';
  if (/\baborted\b/i.test(text)) return 'throw';
  return 'proceed';
}

/** The channel reply must not tell the poster to run /compact or /new. */
export function userFacingCompactionReply(_message) {
  return null;
}

/**
 * Callers of compactEmbeddedAgentSessionDirect read ok/compacted on the
 * return value. The chain also returns { result, attempts }; both shapes
 * count as recovered when a hop, a chunk, or the emergency truncate landed.
 */
export function overflowRecoverySucceeded(result) {
  const outcome =
    result && result.ok === void 0 && result.result && typeof result.result === 'object'
      ? result.result
      : result;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!outcome || outcome.ok !== true) return false;
  if (outcome.compacted) return true;
  const reason = String(outcome.reason ?? '').toLowerCase();
  return (
    reason.includes('nothing to compact') ||
    reason.includes('no real conversation') ||
    reason.includes('below threshold') ||
    reason.includes('already compacted') ||
    reason.includes('already_compacted')
  );
}

function splitModelRef(ref) {
  const text = String(ref ?? '').trim();
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) return;
  return {
    ref: text,
    provider: text.slice(0, slash).trim(),
    model: text.slice(slash + 1).trim(),
  };
}

function pushModel(out, seen, ref) {
  const parsed = splitModelRef(ref);
  if (!parsed) return;
  const key = parsed.ref.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.push(parsed);
}

export function resolveCompactionModels(params, env = process.env) {
  const out = [];
  const seen = new Set();
  pushModel(out, seen, params?.configModel);
  const fromEnv = String(env?.AXLE_COMPACTION_MODELS ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const defaults = fromEnv.length > 0 ? fromEnv : DEFAULT_CHAIN;
  for (const ref of defaults) pushModel(out, seen, ref);
  const fallbacks = Array.isArray(params?.fallbacks) ? params.fallbacks : [];
  for (const ref of fallbacks) pushModel(out, seen, ref);
  return out;
}

function messageContentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return '';
      if (typeof block.text === 'string') return block.text;
      if (typeof block.thinking === 'string') return block.thinking;
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

export function entryPlainText(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.type === 'compaction' && typeof entry.summary === 'string') return entry.summary;
  if (entry.type === 'branch_summary' && typeof entry.summary === 'string') return entry.summary;
  const message = entry.message;
  if (!message || typeof message !== 'object') return '';
  return messageContentText(message.content);
}

function isPinnedEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.summary)
    return true;
  const message = entry.message;
  if (!message || typeof message !== 'object') return false;
  if (message.role === 'custom') return true;
  if (message.pinned === true) return true;
  return false;
}

function excerpt(text) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= EXCERPT_CHARS) return flat;
  return `${flat.slice(0, EXCERPT_CHARS - 1)}…`;
}

export function estimateEntryTokens(entries) {
  let chars = 0;
  for (const entry of entries) chars += entryPlainText(entry).length;
  return Math.ceil(chars / 4);
}

function userTurnStarts(entries) {
  const starts = [];
  for (let index = 0; index < entries.length; index++) {
    if (
      entries[index]?.message?.role === 'user' &&
      typeof entries[index].id === 'string' &&
      entries[index].id
    ) {
      starts.push(index);
    }
  }
  return starts;
}

/**
 * Drop the oldest user turns, keeping the recent tail and copying pinned
 * instructions plus short excerpts into the compaction summary.
 * dropFraction 1 keeps only `keepUserTurns`. A smaller fraction is one chunk.
 */
export function planOldestChunk(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const keepUserTurns = Math.max(1, finiteInt(options.keepUserTurns) ?? KEEP_RECENT_USER_TURNS);
  const dropFraction = options.dropFraction === void 0 ? 0.4 : Number(options.dropFraction);
  const starts = userTurnStarts(list);
  if (starts.length <= keepUserTurns) return;
  const droppable = starts.length - keepUserTurns;
  const fraction = Number.isFinite(dropFraction) ? Math.min(1, Math.max(0, dropFraction)) : 0.4;
  const dropCount = Math.max(1, Math.ceil(droppable * (fraction === 0 ? 1 : fraction)));
  const cutAt = starts[Math.min(dropCount, droppable)];
  const firstKept = list[cutAt];
  if (!firstKept?.id) return;
  const dropped = list.slice(0, cutAt);
  const kept = list.slice(cutAt);
  const pinned = [];
  const turns = [];
  for (const entry of dropped) {
    const text = excerpt(entryPlainText(entry));
    if (!text) continue;
    if (isPinnedEntry(entry)) pinned.push(text);
    else if (entry?.message?.role === 'user' || entry?.message?.role === 'assistant') {
      turns.push(`${entry.message.role}: ${text}`);
    }
  }
  const lines = [
    '[axle compaction] Older turns were summarized locally so this session could continue. Pinned instructions and recent turns are kept.',
  ];
  if (pinned.length) {
    lines.push('', 'Pinned instructions:', ...pinned.map((text) => `- ${text}`));
  }
  if (turns.length) {
    lines.push('', 'Oldest turns:', ...turns.slice(0, 12).map((text) => `- ${text}`));
  }
  let summary = lines.join('\n');
  if (summary.length > SUMMARY_CHAR_CAP) summary = `${summary.slice(0, SUMMARY_CHAR_CAP - 1)}…`;
  return {
    summary,
    firstKeptEntryId: firstKept.id,
    tokensBefore: estimateEntryTokens(list),
    droppedEntries: dropped.length,
    keptEntries: kept.length,
    droppedUserTurns: Math.min(dropCount, droppable),
    details: {
      axle: fraction >= 1 ? 'emergency_truncate' : 'chunk',
      droppedEntries: dropped.length,
      keptEntries: kept.length,
    },
  };
}

function isBenign(result) {
  if (!result?.ok || result.compacted) return false;
  const reason = String(result.reason ?? '').toLowerCase();
  return (
    reason.includes('nothing to compact') ||
    reason.includes('no real conversation') ||
    reason.includes('below threshold') ||
    reason.includes('already compacted') ||
    reason.includes('already_compacted')
  );
}

function isTimeoutReason(reason) {
  const text = String(reason ?? '').toLowerCase();
  return text.includes('timed out') || text.includes('timeout');
}

function shouldShrink(reason) {
  const text = String(reason ?? '').toLowerCase();
  if (isTimeoutReason(text)) return true;
  if (text.includes('still exceeds')) return true;
  if (
    text.includes('context') &&
    (text.includes('length') || text.includes('too large') || text.includes('token'))
  )
    return true;
  return false;
}

/**
 * One attempt per model. Timeout and context overflow drop the oldest chunk
 * before the next provider. If every model fails, keep the newest turn and
 * a local summary so the user turn can proceed.
 */
export async function runCompactionChain(options) {
  const models = resolveCompactionModels(options);
  const attempts = [];
  const maxAttempts = Math.max(1, models.length);
  let lastReason = 'compaction_failed';
  const load = () => {
    try {
      const entries = options.loadEntries?.();
      return Array.isArray(entries) ? entries : [];
    } catch (err) {
      logCompaction({
        event: 'axle_compaction_branch_read_failed',
        reason: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  };
  const shrink = async (fraction, keepUserTurns) => {
    const plan = planOldestChunk(load(), { dropFraction: fraction, keepUserTurns });
    if (!plan) return false;
    try {
      await options.applyPlan?.(plan);
      logCompaction({
        event: fraction >= 1 ? 'axle_compaction_emergency_truncate' : 'axle_compaction_chunk',
        droppedEntries: plan.droppedEntries,
        keptEntries: plan.keptEntries,
        droppedUserTurns: plan.droppedUserTurns,
        firstKeptEntryId: plan.firstKeptEntryId,
        tokensBefore: plan.tokensBefore,
      });
      return true;
    } catch (err) {
      logCompaction({
        event: 'axle_compaction_chunk_failed',
        reason: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };
  for (let index = 0; index < models.length; index++) {
    if (options.signal?.aborted) {
      const abortError =
        options.signal.reason instanceof Error ? options.signal.reason : new Error('aborted');
      throw abortError;
    }
    const model = models[index];
    let result;
    try {
      result = await options.compactOnce?.(model, { attempt: index + 1, maxAttempts });
    } catch (err) {
      if (options.signal?.aborted) throw err;
      result = {
        ok: false,
        compacted: false,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    lastReason = result?.reason || lastReason;
    attempts.push({
      model: model.ref,
      attempt: index + 1,
      maxAttempts,
      ok: Boolean(result?.ok),
      compacted: Boolean(result?.compacted),
      reason: lastReason,
    });
    if (result?.ok && (result.compacted || isBenign(result))) return { result, attempts };
    logCompaction({
      event: 'axle_compaction_hop',
      model: model.ref,
      attempt: index + 1,
      maxAttempts,
      reason: lastReason,
    });
    if (shouldShrink(lastReason))
      await shrink(0.4, options.keepUserTurns ?? KEEP_RECENT_USER_TURNS);
  }
  const truncated = await shrink(1, 1);
  if (truncated) {
    return {
      result: { ok: true, compacted: true, reason: 'axle_emergency_truncate' },
      attempts,
    };
  }
  logCompaction({
    event: 'axle_compaction_unrecovered',
    reason: lastReason,
    attempts: attempts.length,
  });
  return {
    result: { ok: false, compacted: false, reason: lastReason },
    attempts,
  };
}
