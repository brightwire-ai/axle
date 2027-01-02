// Per-agent session admission queue model.
//
// The spoke chart carries gateway.agents.sessionConcurrency, with a default and
// per-agent overrides where 0 means unlimited. This pure state machine models
// the enforced semantics: a cap per agent, isolation between agents, FIFO
// queueing with a bounded wait and a bounded queue length, and idempotent
// release on completion, error or cancellation.
//
// The sidecar imports this module for config normalization and diagnostics.
// The gateway image patch (services/gateway-image/patches/agent-session-concurrency/)
// runs the identical pure state machine for runtime admission enforcement.
//
// The model is pure. State is a plain serializable object, every function
// returns a new state and leaves its inputs untouched, and time is always
// passed in as `nowMs`. There are no timers and no I/O.

const AGENT_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;

export const DEFAULT_MAX_WAIT_MS = 60_000;
export const DEFAULT_MAX_QUEUE_PER_AGENT = 100;

const isCap = (value) => Number.isInteger(value) && value >= 0;
const isId = (value) => typeof value === 'string' && value.length > 0;
// Only an object literal, a JSON-parsed object or a null-prototype object
// counts. A Date, Map, Set, RegExp or class instance does not.
const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
const ownProp = (obj, key) =>
  obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined;

// Agent ids and override keys are used as object keys. Plain assignment of the
// key '__proto__' runs the Object.prototype setter and stores nothing, so every
// such write defines an own property instead. The objects keep Object.prototype
// and stay plain data. Reads go through Object.keys or Object.hasOwn.
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return obj;
}

/**
 * Normalize the chart-shaped `{ default, overrides }` value. Only own
 * properties on `raw` and `raw.overrides` are read; inherited properties are
 * ignored. A malformed `default` stays 0 (unlimited) and is listed in
 * `invalid`. A malformed cap value on a valid override key is dropped from
 * `overrides` and listed in `invalid`, so `capForAgent` falls back to
 * `default`. An invalid override key (not matching `AGENT_KEY_RE`) is
 * dropped from `overrides` and listed in `invalid`, so `capForAgent` falls back
 * to `default`. A cap is never invented.
 */
export function normalizeSessionConcurrency(raw) {
  const out = { default: 0, overrides: {}, invalid: [] };
  if (raw === undefined || raw === null) return out;
  if (!isPlainObject(raw)) {
    out.invalid.push('config');
    return out;
  }
  const rawDefault = ownProp(raw, 'default');
  if (rawDefault !== undefined) {
    if (isCap(rawDefault)) out.default = rawDefault;
    else out.invalid.push('default');
  }
  const rawOverrides = ownProp(raw, 'overrides');
  if (rawOverrides !== undefined) {
    if (!isPlainObject(rawOverrides)) {
      out.invalid.push('overrides');
    } else {
      for (const key of Object.keys(rawOverrides)) {
        if (!AGENT_KEY_RE.test(key)) {
          out.invalid.push(`overrides.${key}`);
          continue;
        }
        const value = rawOverrides[key];
        if (isCap(value)) {
          setOwn(out.overrides, key, value);
        } else {
          out.invalid.push(`overrides.${key}`);
        }
      }
    }
  }
  return out;
}

/**
 * Cap for one agent: its override when present, else the default. Only own
 * properties on a plain `config` and its plain `overrides` are read; inherited
 * properties are ignored. 0 is unlimited.
 */
export function capForAgent(config, agentId) {
  if (!isPlainObject(config)) return 0;
  const overrides = ownProp(config, 'overrides');
  if (isPlainObject(overrides) && isId(agentId) && Object.hasOwn(overrides, agentId)) {
    return isCap(overrides[agentId]) ? overrides[agentId] : 0;
  }
  const fallback = ownProp(config, 'default');
  return isCap(fallback) ? fallback : 0;
}

export function createAdmissionState() {
  return { agents: {}, peaks: { activeTotal: 0, queuedTotal: 0, perAgent: {} } };
}

function agentEntries(state) {
  const agents = ownProp(state, 'agents');
  if (!isPlainObject(agents)) return [];
  return Object.keys(agents).map((agentId) => [agentId, agents[agentId]]);
}

function counts(agents) {
  let activeTotal = 0;
  let queuedTotal = 0;
  const perAgent = {};
  for (const agentId of Object.keys(agents)) {
    const active = agents[agentId].active.length;
    const queued = agents[agentId].queue.length;
    setOwn(perAgent, agentId, { active, queued });
    activeTotal += active;
    queuedTotal += queued;
  }
  return { activeTotal, queuedTotal, perAgent };
}

// Build the next state from a working copy of the agent map: drop agents with
// no work left and raise the peak counters to the current counts.
function finish(prev, agents) {
  const kept = {};
  for (const agentId of Object.keys(agents)) {
    const entry = agents[agentId];
    if (entry.active.length > 0 || entry.queue.length > 0) setOwn(kept, agentId, entry);
  }
  const now = counts(kept);
  const prevPeaks = ownProp(prev, 'peaks');
  const prevPerAgent = ownProp(prevPeaks, 'perAgent');
  const prevActiveTotal = ownProp(prevPeaks, 'activeTotal') ?? 0;
  const prevQueuedTotal = ownProp(prevPeaks, 'queuedTotal') ?? 0;
  const perAgent = {};
  if (isPlainObject(prevPerAgent)) {
    for (const agentId of Object.keys(prevPerAgent)) {
      setOwn(perAgent, agentId, { ...prevPerAgent[agentId] });
    }
  }
  for (const agentId of Object.keys(now.perAgent)) {
    const before = Object.hasOwn(perAgent, agentId) ? perAgent[agentId] : { active: 0, queued: 0 };
    setOwn(perAgent, agentId, {
      active: Math.max(before.active, now.perAgent[agentId].active),
      queued: Math.max(before.queued, now.perAgent[agentId].queued),
    });
  }
  return {
    agents: kept,
    peaks: {
      activeTotal: Math.max(prevActiveTotal, now.activeTotal),
      queuedTotal: Math.max(prevQueuedTotal, now.queuedTotal),
      perAgent,
    },
  };
}

function copyAgents(state) {
  const agents = {};
  for (const [agentId, entry] of agentEntries(state)) {
    setOwn(agents, agentId, {
      active: [...entry.active],
      queue: entry.queue.map((ticket) => ({ ...ticket })),
    });
  }
  return agents;
}

// Expire overdue queued tickets of every agent, then promote within an agent in
// FIFO order while that agent has room. With `promoteOnly` set, only that
// agent's queue is promoted; otherwise every agent's queue is. Works on a
// private copy of the agent map.
function settle(agents, config, nowMs, promoteOnly) {
  const expired = [];
  const promoted = [];
  for (const agentId of Object.keys(agents)) {
    const entry = agents[agentId];
    if (Number.isFinite(nowMs)) {
      entry.queue = entry.queue.filter((ticket) => {
        if (nowMs - ticket.enqueuedAtMs < ticket.maxWaitMs) return true;
        expired.push({ ticketId: ticket.ticketId, agentId });
        return false;
      });
    }
    if (promoteOnly !== undefined && agentId !== promoteOnly) continue;
    const cap = capForAgent(config, agentId);
    while (entry.queue.length > 0 && (cap === 0 || entry.active.length < cap)) {
      const next = entry.queue.shift();
      entry.active.push(next.ticketId);
      promoted.push({ ticketId: next.ticketId, agentId });
    }
  }
  return { expired, promoted };
}

function findTicket(state, ticketId) {
  for (const [agentId, entry] of agentEntries(state)) {
    if (entry.active.includes(ticketId)) return { agentId, where: 'active' };
    if (entry.queue.some((ticket) => ticket.ticketId === ticketId)) {
      return { agentId, where: 'queue' };
    }
  }
  return null;
}

/**
 * Ask for a slot. Returns `{ state, outcome, position, reason, promoted, expired }`,
 * where `outcome` is 'admitted', 'queued', 'rejected' or 'duplicate',
 * `position` is the 1-based queue position when queued else null, and `reason`
 * is set for 'rejected' and 'duplicate' else null. `promoted` (`string[]`)
 * lists tickets promoted within `agentId` and `expired` (`string[]`) lists
 * tickets expired across all agents.
 *
 * A malformed request (bad ids, `nowMs`, `maxWaitMs` or `maxQueuePerAgent`)
 * is rejected before any state change, whether or not it would have queued.
 * Like `releaseTicket`, a valid non-duplicate request expires overdue waits of
 * every agent and promotes only within `agentId` (never another agent's queue).
 * Only the requesting agent's cap and queue decide the outcome.
 */
export function requestAdmission(state, config, request) {
  const ticketId = ownProp(request, 'ticketId');
  const agentId = ownProp(request, 'agentId');
  const nowMs = ownProp(request, 'nowMs');
  const maxWaitMs = ownProp(request, 'maxWaitMs');
  const maxQueuePerAgent = ownProp(request, 'maxQueuePerAgent');
  const reject = (reason, next = state, promoted = [], expired = []) => ({
    state: next,
    outcome: 'rejected',
    position: null,
    reason,
    promoted,
    expired,
  });
  if (!isId(ticketId)) return reject('invalid-ticket-id');
  if (!isId(agentId)) return reject('invalid-agent-id');
  if (!Number.isFinite(nowMs)) return reject('invalid-now');
  const waitMs = maxWaitMs === undefined ? DEFAULT_MAX_WAIT_MS : maxWaitMs;
  if (!Number.isFinite(waitMs) || waitMs <= 0) return reject('invalid-max-wait');
  const queueLimit =
    maxQueuePerAgent === undefined ? DEFAULT_MAX_QUEUE_PER_AGENT : maxQueuePerAgent;
  if (!isCap(queueLimit)) return reject('invalid-max-queue');

  if (findTicket(state, ticketId)) {
    return {
      state,
      outcome: 'duplicate',
      position: null,
      reason: 'duplicate-ticket',
      promoted: [],
      expired: [],
    };
  }

  const agents = copyAgents(state);
  const settled = settle(agents, config, nowMs, agentId);
  const promoted = settled.promoted.map((ticket) => ticket.ticketId);
  const expired = settled.expired.map((ticket) => ticket.ticketId);
  if (!Object.hasOwn(agents, agentId)) setOwn(agents, agentId, { active: [], queue: [] });
  const entry = agents[agentId];
  const cap = capForAgent(config, agentId);

  if (cap === 0 || (entry.active.length < cap && entry.queue.length === 0)) {
    entry.active.push(ticketId);
    return {
      state: finish(state, agents),
      outcome: 'admitted',
      position: null,
      reason: null,
      promoted,
      expired,
    };
  }
  if (entry.queue.length < queueLimit) {
    entry.queue.push({ ticketId, enqueuedAtMs: nowMs, maxWaitMs: waitMs });
    return {
      state: finish(state, agents),
      outcome: 'queued',
      position: entry.queue.length,
      reason: null,
      promoted,
      expired,
    };
  }
  return reject('queue-full', finish(state, agents), promoted, expired);
}

/**
 * Release a ticket, active or queued, then expire overdue waits of every agent
 * and promote within the agent that owned the ticket. A release never promotes
 * another agent's queue.
 * The ticket is found by `ticketId` alone, so a wrong or missing `agentId`,
 * `cause` or `nowMs` never leaks a slot; an unknown cause counts as 'error'.
 * An unknown ticket returns `released: false` with the state unchanged, which
 * makes a double release harmless.
 */
export function releaseTicket(state, config, release) {
  const ticketId = ownProp(release, 'ticketId');
  const nowMs = ownProp(release, 'nowMs');
  const found = isId(ticketId) ? findTicket(state, ticketId) : null;
  if (!found) return { state, released: false, promoted: [], expired: [] };

  const agents = copyAgents(state);
  const entry = agents[found.agentId];
  if (found.where === 'active') {
    entry.active = entry.active.filter((id) => id !== ticketId);
  } else {
    entry.queue = entry.queue.filter((ticket) => ticket.ticketId !== ticketId);
  }
  const { expired, promoted } = settle(agents, config, nowMs, found.agentId);
  return {
    state: finish(state, agents),
    released: true,
    promoted: promoted.map((ticket) => ticket.ticketId),
    expired: expired.map((ticket) => ticket.ticketId),
  };
}

/**
 * Remove queued tickets whose wait reached their own `maxWaitMs` (the boundary
 * counts as expired), then promote per agent. Returns
 * `{ state, expired, promoted }` with `{ ticketId, agentId }[]` entries for
 * both `expired` and `promoted`. Active tickets never expire. A non-finite
 * `nowMs` expires nothing.
 */
export function expireWaits(state, config, nowMs) {
  const agents = copyAgents(state);
  const { expired, promoted } = settle(agents, config, nowMs);
  return { state: finish(state, agents), expired, promoted };
}

export function admissionSnapshot(state) {
  const agents = {};
  for (const [agentId, entry] of agentEntries(state)) setOwn(agents, agentId, entry);
  const peaks = ownProp(state, 'peaks') ?? createAdmissionState().peaks;
  return { ...counts(agents), peaks: structuredClone(peaks) };
}

/** Emergency env kill-switch: disables enforcement even if config sets caps. */
export function isSessionConcurrencyDisabled(env = process.env) {
  const raw = env?.AXLE_SESSION_CONCURRENCY_DISABLED;
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/**
 * Resolve effective per-agent session concurrency settings from OpenClaw config.
 * Supports integer shorthand and object `{ default, overrides, maxWaitMs, maxQueuePerAgent }`
 * under `agents.defaults.sessionConcurrency`, plus per-agent fallback under
 * `agents.entries.<id>.sessionConcurrency`. Explicit base overrides win over entries.
 * Invalid values are listed in `invalid` and are not applied: a bad default stays
 * unlimited, a bad override or entry cap is dropped so `capForAgent` falls back,
 * and a bad `maxWaitMs` or `maxQueuePerAgent` keeps the built-in default.
 */
export function resolveSessionConcurrencyFromConfig(cfg, env = process.env) {
  if (isSessionConcurrencyDisabled(env)) {
    return {
      default: 0,
      overrides: {},
      maxWaitMs: DEFAULT_MAX_WAIT_MS,
      maxQueuePerAgent: DEFAULT_MAX_QUEUE_PER_AGENT,
      invalid: [],
      disabled: true,
    };
  }

  const defaults = ownProp(ownProp(cfg, 'agents'), 'defaults');
  const rawDefault = ownProp(defaults, 'sessionConcurrency');
  let normalized = { default: 0, overrides: {}, invalid: [] };
  let maxWaitMs = DEFAULT_MAX_WAIT_MS;
  let maxQueuePerAgent = DEFAULT_MAX_QUEUE_PER_AGENT;

  if (typeof rawDefault === 'number' && Number.isInteger(rawDefault) && rawDefault >= 0) {
    normalized.default = rawDefault;
  } else if (rawDefault !== undefined && rawDefault !== null) {
    normalized = normalizeSessionConcurrency(rawDefault);
    if (isPlainObject(rawDefault)) {
      const rawWait = ownProp(rawDefault, 'maxWaitMs');
      if (rawWait !== undefined) {
        if (typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait > 0) {
          maxWaitMs = Math.floor(rawWait);
        } else {
          normalized.invalid.push('maxWaitMs');
        }
      }
      const rawQueue = ownProp(rawDefault, 'maxQueuePerAgent');
      if (rawQueue !== undefined) {
        if (Number.isInteger(rawQueue) && rawQueue >= 0) {
          maxQueuePerAgent = rawQueue;
        } else {
          normalized.invalid.push('maxQueuePerAgent');
        }
      }
    }
  }

  const entries = ownProp(ownProp(cfg, 'agents'), 'entries');
  if (isPlainObject(entries)) {
    for (const rawId of Object.keys(entries)) {
      if (Object.hasOwn(normalized.overrides, rawId)) continue;
      const entryCap = ownProp(entries[rawId], 'sessionConcurrency');
      if (entryCap === undefined) continue;
      if (!AGENT_KEY_RE.test(rawId)) {
        normalized.invalid.push(`entries.${rawId}.sessionConcurrency`);
        continue;
      }
      if (Number.isInteger(entryCap) && entryCap >= 0) {
        setOwn(normalized.overrides, rawId, entryCap);
      } else {
        normalized.invalid.push(`entries.${rawId}.sessionConcurrency`);
      }
    }
  }

  return {
    default: normalized.default,
    overrides: normalized.overrides,
    maxWaitMs,
    maxQueuePerAgent,
    invalid: normalized.invalid,
    disabled: false,
  };
}
