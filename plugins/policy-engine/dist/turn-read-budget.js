"use strict";
/**
 * turn-read-budget — pure per-turn read budget ledger.
 *
 * One budget per requesting turn (turnId), shared by nested tools, retries
 * and later Code Mode invocations of that turn. A slot is consumed at
 * admission, before the remote request is sent, so a request that later
 * fails still counts and a retry counts again.
 *
 * Every refusal is reported as a hold with partial coverage; nothing is
 * truncated silently. All rules fail closed. admit evaluates checks in this
 * precedence order:
 *   1. invalid_request (always checked first, including on a held turn):
 *      non-object or array request, missing turnId or role (a string that is
 *      empty after trimming counts as missing), unknown kind, or a pageKey /
 *      discoveryKey that is present but not a non-blank string. Never creates
 *      turn state or puts a turn on hold; increments refused only on an
 *      already-tracked turn.
 *   2. local (checked after request-shape validation): requires valid limits
 *      for the role (invalid_limits if missing or invalid, without creating
 *      turn state or holding the turn); otherwise allowed with reason local
 *      and consumes nothing, including on a held turn.
 *   3. turn_on_hold (checked before limit resolution for well-formed
 *      non-local requests on a held turn): once a turn is held (after a
 *      refusal for repeated_page, repeated_discovery, read_budget_exhausted,
 *      or discovery_budget_exhausted), every later well-formed non-local
 *      request returns turn_on_hold until endTurn(turnId), even if its role
 *      has missing or invalid limits, while keeping the turn's last-applied
 *      limits unchanged.
 *   4. invalid_limits (checked on non-held turns): no valid limits for the
 *      role and no valid default. No default number is invented. Does not put
 *      the turn on hold.
 *   5. Repeat-key and budget checks: repeated_page / read_budget_exhausted
 *      for remote_read, and repeated_discovery / discovery_budget_exhausted
 *      for discovery; any refusal here puts the turn on hold.
 *
 * The ledger stores counters, admitted page / discovery keys and invocation
 * ids only. It never stores request arguments, results or payload fields,
 * performs no I/O, and triggers no handoff, message or write.
 */

const VERDICT = Object.freeze({ ALLOW: "ALLOW", DENY: "DENY" });

const KIND = Object.freeze({
  REMOTE_READ: "remote_read",
  DISCOVERY: "discovery",
  LOCAL: "local",
});

const REASON = Object.freeze({
  ALLOWED: "allowed",
  LOCAL: "local",
  INVALID_REQUEST: "invalid_request",
  INVALID_LIMITS: "invalid_limits",
  REPEATED_PAGE: "repeated_page",
  REPEATED_DISCOVERY: "repeated_discovery",
  READ_BUDGET_EXHAUSTED: "read_budget_exhausted",
  DISCOVERY_BUDGET_EXHAUSTED: "discovery_budget_exhausted",
  TURN_ON_HOLD: "turn_on_hold",
});

/**
 * @typedef {{ maxReads: number, maxDiscovery: number }} Limits
 * @typedef {{ remoteReads: number, discovery: number, nestedReads: number, invocations: number, refused: number }} Counts
 * @typedef {object} TurnState
 * @property {number} remoteReads
 * @property {number} discovery
 * @property {number} nestedReads
 * @property {number} refused
 * @property {boolean} hold
 * @property {Set<string>} pageKeys
 * @property {Set<string>} discoveryKeys
 * @property {Set<string>} invocationIds
 * @property {Limits | null} limits
 */

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isLimitValue(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Copy a limits object when both values are valid; otherwise null.
 * @param {unknown} raw
 * @returns {Limits | null}
 */
function normalizeLimits(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { maxReads, maxDiscovery } = /** @type {Record<string, unknown>} */ (raw);
  if (!isLimitValue(maxReads) || !isLimitValue(maxDiscovery)) return null;
  return { maxReads: /** @type {number} */ (maxReads), maxDiscovery: /** @type {number} */ (maxDiscovery) };
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * A turnId or role: a string that is not empty after trimming.
 * @param {unknown} value
 * @returns {value is string}
 */
function isNonBlankString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * An optional key is absent (undefined / null), or it must be a non-blank string.
 * @param {unknown} value
 * @returns {boolean}
 */
function isOptionalKey(value) {
  return value === undefined || value === null || isNonBlankString(value);
}

/**
 * @param {TurnState | undefined} state
 * @returns {Counts}
 */
function countsOf(state) {
  if (!state) {
    return { remoteReads: 0, discovery: 0, nestedReads: 0, invocations: 0, refused: 0 };
  }
  return {
    remoteReads: state.remoteReads,
    discovery: state.discovery,
    nestedReads: state.nestedReads,
    invocations: state.invocationIds.size,
    refused: state.refused,
  };
}

/**
 * @param {boolean} allowed
 * @param {string} reason
 * @param {TurnState | undefined} state
 * @param {Limits | null} limits
 */
function decision(allowed, reason, state, limits) {
  return {
    allow: allowed,
    verdict: allowed ? VERDICT.ALLOW : VERDICT.DENY,
    reason,
    hold: !allowed,
    partialCoverage: !allowed,
    counts: countsOf(state),
    limits: limits ? { maxReads: limits.maxReads, maxDiscovery: limits.maxDiscovery } : null,
    actions: { handoff: false, message: false, write: false },
  };
}

/**
 * @param {{ limitsByRole?: Record<string, Limits>, defaultLimits?: Limits }} [config]
 */
function createTurnReadBudget(config) {
  const cfg = config && typeof config === "object" ? config : {};
  // An array is not a role map: its indexes must not register as role names.
  const rawByRole =
    cfg.limitsByRole && typeof cfg.limitsByRole === "object" && !Array.isArray(cfg.limitsByRole)
      ? cfg.limitsByRole
      : {};

  // Limits are copied once, so later edits to the caller's objects cannot
  // change a budget. A role that is configured but invalid maps to null and
  // does not fall back to the default.
  /** @type {Map<string, Limits | null>} */
  const limitsByRole = new Map();
  for (const role of Object.keys(rawByRole)) {
    limitsByRole.set(role, normalizeLimits(rawByRole[role]));
  }
  const defaultLimits = normalizeLimits(cfg.defaultLimits);

  /** @type {Map<string, TurnState>} */
  const turns = new Map();

  /**
   * @param {string} role
   * @returns {Limits | null}
   */
  function limitsFor(role) {
    return limitsByRole.has(role) ? /** @type {Limits | null} */ (limitsByRole.get(role)) : defaultLimits;
  }

  /**
   * @param {string} turnId
   * @returns {TurnState}
   */
  function stateFor(turnId) {
    let state = turns.get(turnId);
    if (!state) {
      state = {
        remoteReads: 0,
        discovery: 0,
        nestedReads: 0,
        refused: 0,
        hold: false,
        pageKeys: new Set(),
        discoveryKeys: new Set(),
        invocationIds: new Set(),
        limits: null,
      };
      turns.set(turnId, state);
    }
    return state;
  }

  /**
   * Decide whether the next request of a turn may be sent. Synchronous:
   * the check and the consumption happen in one call, so concurrent nested
   * callers cannot both take the last slot.
   * Precedence: invalid_request -> local -> turn_on_hold -> invalid_limits ->
   * repeat/budget.
   *
   * @param {{ turnId?: string, role?: string, kind?: string, pageKey?: string, discoveryKey?: string, nested?: boolean, invocationId?: string }} request
   */
  function admit(request) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return decision(false, REASON.INVALID_REQUEST, undefined, null);
    }
    const { turnId, role, kind, pageKey, discoveryKey, nested, invocationId } = request;
    const validTurn = isNonBlankString(turnId);
    const validRole = isNonBlankString(role);
    const known = validTurn ? turns.get(turnId) : undefined;
    const limits = validRole ? limitsFor(role) : null;

    if (
      !validTurn ||
      !validRole ||
      (kind !== KIND.REMOTE_READ && kind !== KIND.DISCOVERY && kind !== KIND.LOCAL) ||
      !isOptionalKey(pageKey) ||
      !isOptionalKey(discoveryKey)
    ) {
      // Counted only on a turn the ledger already tracks; a malformed
      // request never creates state.
      if (known) known.refused += 1;
      return decision(false, REASON.INVALID_REQUEST, known, null);
    }

    if (kind === KIND.LOCAL) {
      // A local call never creates turn state. With invalid limits it is
      // refused like any other call, counted only on a tracked turn, and
      // does not put the turn on hold.
      if (!limits) {
        if (known) known.refused += 1;
        return decision(false, REASON.INVALID_LIMITS, known, null);
      }
      return decision(true, REASON.LOCAL, known, limits);
    }

    const state = stateFor(turnId);

    /**
     * @param {string} reason
     * @param {boolean} holds
     */
    const refuse = (reason, holds) => {
      state.refused += 1;
      if (holds) state.hold = true;
      return decision(false, reason, state, limits);
    };

    // After request-shape validation, a held turn refuses every later
    // well-formed non-local request before limit checks, keeping the
    // limits in effect when it was last evaluated.
    if (state.hold) return refuse(REASON.TURN_ON_HOLD, false);
    if (!limits) return refuse(REASON.INVALID_LIMITS, false);
    state.limits = limits;

    if (kind === KIND.REMOTE_READ) {
      if (typeof pageKey === "string" && state.pageKeys.has(pageKey)) {
        return refuse(REASON.REPEATED_PAGE, true);
      }
      if (state.remoteReads + 1 > limits.maxReads) {
        return refuse(REASON.READ_BUDGET_EXHAUSTED, true);
      }
      state.remoteReads += 1;
      if (nested === true) state.nestedReads += 1;
      if (typeof pageKey === "string") state.pageKeys.add(pageKey);
    } else {
      if (typeof discoveryKey === "string" && state.discoveryKeys.has(discoveryKey)) {
        return refuse(REASON.REPEATED_DISCOVERY, true);
      }
      if (state.discovery + 1 > limits.maxDiscovery) {
        return refuse(REASON.DISCOVERY_BUDGET_EXHAUSTED, true);
      }
      state.discovery += 1;
      if (typeof discoveryKey === "string") state.discoveryKeys.add(discoveryKey);
    }
    if (isNonEmptyString(invocationId)) state.invocationIds.add(invocationId);
    return decision(true, REASON.ALLOWED, state, limits);
  }

  /**
   * Counts and the limits last applied to the turn. Nothing else.
   * @param {string} turnId
   * @returns {{ counts: Counts, limits: Limits | null }}
   */
  function snapshot(turnId) {
    const state = typeof turnId === "string" ? turns.get(turnId) : undefined;
    const limits = state ? state.limits : null;
    return {
      counts: countsOf(state),
      limits: limits ? { maxReads: limits.maxReads, maxDiscovery: limits.maxDiscovery } : null,
    };
  }

  /**
   * Release repeat-detection keys (pageKey / discoveryKey) for a failed attempt
   * without refunding consumed budget slots or clearing a turn hold.
   * @param {string} turnId
   * @param {{ pageKey?: string, discoveryKey?: string }} keys
   * @returns {void}
   */
  function releaseRepeatKey(turnId, keys) {
    if (!isNonBlankString(turnId) || !keys || typeof keys !== "object" || Array.isArray(keys)) {
      return;
    }
    const state = turns.get(turnId);
    if (!state) return;
    if (isNonBlankString(keys.pageKey)) {
      state.pageKeys.delete(keys.pageKey);
    }
    if (isNonBlankString(keys.discoveryKey)) {
      state.discoveryKeys.delete(keys.discoveryKey);
    }
  }

  /**
   * Drop all state for the turn, including its hold.
   * @param {string} turnId
   * @returns {void}
   */
  function endTurn(turnId) {
    turns.delete(turnId);
  }

  return { admit, snapshot, releaseRepeatKey, endTurn };
}

module.exports = { createTurnReadBudget, VERDICT, KIND, REASON };
