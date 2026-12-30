// Runtime enforcement controller for per-agent session concurrency.
//
// Wraps the pure state machine in ./axle-session-admission-queue.mjs with
// async wait promises, bounded wait timers, AbortSignal cancellation,
// idempotent release on completion/error/cancellation/timeout, dynamic
// reconfiguration draining, same-session/active-memory re-entrancy protection,
// and peak active/queued/memory tracking.
//
// Installed into OpenClaw dist/ alongside axle-session-admission-queue.mjs.

import { AsyncLocalStorage } from 'node:async_hooks';
import {
  admissionSnapshot,
  capForAgent,
  createAdmissionState,
  DEFAULT_MAX_QUEUE_PER_AGENT,
  DEFAULT_MAX_WAIT_MS,
  expireWaits,
  normalizeSessionConcurrency,
  releaseTicket,
  requestAdmission,
} from './axle-session-admission-queue.mjs';

const AGENT_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const GLOBAL_CONTROLLER_KEY = Symbol.for('axle.agentSessionAdmissionController');

const isPlainObject = (value) => {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const ownProp = (obj, key) =>
  obj !== null && typeof obj === 'object' && Object.hasOwn(obj, key) ? obj[key] : undefined;

function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return obj;
}

function createAbortError(reason) {
  if (reason instanceof Error) return reason;
  const err = new Error('Operation aborted', reason === undefined ? undefined : { cause: reason });
  err.name = 'AbortError';
  return err;
}

function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function normalizeAgentId(raw) {
  if (typeof raw !== 'string') return 'main';
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : 'main';
}

function configKey(cfg) {
  const overrideKeys = Object.keys(cfg.overrides).sort();
  const overridesPart = overrideKeys.map((k) => `${k}=${cfg.overrides[k]}`).join(',');
  return `${cfg.disabled ? 1 : 0}|${cfg.default}|${cfg.maxWaitMs}|${cfg.maxQueuePerAgent}|${overridesPart}`;
}

export class AgentSessionAdmissionError extends Error {
  constructor(message, { code, reason, agentId, waitMs, queueLimit, position } = {}) {
    super(message);
    this.name = 'AgentSessionAdmissionError';
    this.code = code || 'AGENT_SESSION_ADMISSION_REJECTED';
    this.reason = reason || 'rejected';
    this.agentId = agentId ?? null;
    this.waitMs = waitMs ?? null;
    this.queueLimit = queueLimit ?? null;
    this.position = position ?? null;
  }
}

function makeRejectionError(reason, agentId, { maxWaitMs, maxQueuePerAgent, position } = {}) {
  if (reason === 'wait-timeout') {
    return new AgentSessionAdmissionError(
      `Session admission timed out after ${maxWaitMs}ms waiting for agent "${agentId}" capacity`,
      { code: 'AGENT_SESSION_ADMISSION_TIMEOUT', reason, agentId, waitMs: maxWaitMs },
    );
  }
  if (reason === 'queue-full') {
    return new AgentSessionAdmissionError(
      `Session admission queue full (limit ${maxQueuePerAgent}) for agent "${agentId}"`,
      {
        code: 'AGENT_SESSION_ADMISSION_QUEUE_FULL',
        reason,
        agentId,
        queueLimit: maxQueuePerAgent,
        position: position ?? null,
      },
    );
  }
  return new AgentSessionAdmissionError(
    `Session admission rejected (${reason}) for agent "${agentId}"`,
    { code: 'AGENT_SESSION_ADMISSION_REJECTED', reason, agentId },
  );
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
        setOwn(normalized.overrides, rawId, 0);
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

function logMessage(logger, level, message) {
  if (!logger) return;
  try {
    if (typeof logger[level] === 'function') {
      logger[level](message);
    } else if (level === 'warn' && typeof logger.info === 'function') {
      logger.info(message);
    }
  } catch {
    // Logging must never break admission or release.
  }
}

function ticketIdList(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => (typeof item === 'string' ? item : item?.ticketId)).filter(Boolean);
}

function matchesReentrantScope(held, agentId, sessionKey, runId) {
  if (!held || held.agentId !== agentId) return false;
  if (sessionKey && held.sessionKey) {
    if (sessionKey === held.sessionKey) return true;
    if (sessionKey.startsWith(`${held.sessionKey}:active-memory:`)) return true;
  }
  if (runId && held.runId && runId === held.runId) return true;
  return false;
}

export class AgentSessionAdmissionController {
  constructor({
    now = () => Date.now(),
    setTimer = (fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle?.unref?.();
      return handle;
    },
    clearTimer = (handle) => clearTimeout(handle),
    memoryUsage = () => process.memoryUsage(),
    log = null,
  } = {}) {
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.memoryUsage = memoryUsage;
    this.defaultLog = log;
    this.state = createAdmissionState();
    this.waiters = new Map();
    this.lastConfig = {
      default: 0,
      overrides: {},
      maxWaitMs: DEFAULT_MAX_WAIT_MS,
      maxQueuePerAgent: DEFAULT_MAX_QUEUE_PER_AGENT,
      invalid: [],
      disabled: false,
    };
    this.lastConfigKey = configKey(this.lastConfig);
    this.ticketSeq = 0;
    this.peakRssBytes = 0;
    this.peakHeapUsedBytes = 0;
    this.activeScope = new AsyncLocalStorage();
  }

  #sampleMemory() {
    if (typeof this.memoryUsage !== 'function') return;
    try {
      const usage = this.memoryUsage();
      if (Number.isFinite(usage?.rss) && usage.rss > this.peakRssBytes) {
        this.peakRssBytes = usage.rss;
      }
      if (Number.isFinite(usage?.heapUsed) && usage.heapUsed > this.peakHeapUsedBytes) {
        this.peakHeapUsedBytes = usage.heapUsed;
      }
    } catch {
      // Ignore memory sampling errors.
    }
  }

  #cleanupWaiter(waiter) {
    if (waiter.timer !== undefined) {
      this.clearTimer(waiter.timer);
      waiter.timer = undefined;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.onAbort = undefined;
    }
  }

  #settleExpiredAndPromoted(expiredItems, promotedItems, logger) {
    for (const ticketId of ticketIdList(expiredItems)) {
      const waiter = this.waiters.get(ticketId);
      if (!waiter || waiter.settled) continue;
      this.waiters.delete(ticketId);
      waiter.settled = true;
      this.#cleanupWaiter(waiter);
      logMessage(
        logger,
        'warn',
        `agent-session-concurrency: timeout agent=${waiter.agentId} maxWaitMs=${waiter.maxWaitMs}`,
      );
      waiter.reject(
        makeRejectionError('wait-timeout', waiter.agentId, { maxWaitMs: waiter.maxWaitMs }),
      );
    }

    for (const ticketId of ticketIdList(promotedItems)) {
      const waiter = this.waiters.get(ticketId);
      if (!waiter || waiter.settled) continue;
      this.waiters.delete(ticketId);
      waiter.settled = true;
      this.#cleanupWaiter(waiter);
      if (waiter.signal?.aborted) {
        const abortErr = createAbortError(waiter.signal.reason);
        this.#release(ticketId, 'cancel', logger);
        waiter.reject(abortErr);
      } else {
        waiter.resolve();
      }
    }
  }

  #applyConfig(effectiveConfig, logger) {
    const nextKey = configKey(effectiveConfig);
    const changed = nextKey !== this.lastConfigKey;
    this.lastConfig = effectiveConfig;
    this.lastConfigKey = nextKey;
    if (changed && this.waiters.size > 0) {
      const settled = expireWaits(this.state, this.lastConfig, this.now());
      this.state = settled.state;
      this.#sampleMemory();
      this.#settleExpiredAndPromoted(settled.expired, settled.promoted, logger);
    }
  }

  #expireAndSettle(logger) {
    const settled = expireWaits(this.state, this.lastConfig, this.now());
    this.state = settled.state;
    this.#sampleMemory();
    this.#settleExpiredAndPromoted(settled.expired, settled.promoted, logger);
  }

  #release(ticketId, cause, logger) {
    const released = releaseTicket(this.state, this.lastConfig, {
      ticketId,
      cause,
      nowMs: this.now(),
    });
    this.state = released.state;
    this.#sampleMemory();
    this.#settleExpiredAndPromoted(released.expired, released.promoted, logger);
    return released.released;
  }

  snapshot() {
    return {
      ...admissionSnapshot(this.state),
      peakRssBytes: this.peakRssBytes,
      peakHeapUsedBytes: this.peakHeapUsedBytes,
    };
  }

  reconfigure(rawConfig, env = process.env, logger = this.defaultLog) {
    const effective = resolveSessionConcurrencyFromConfig(rawConfig, env);
    this.#applyConfig(effective, logger);
    return effective;
  }

  async run(options, task) {
    const {
      config,
      agentId: rawAgentId,
      sessionKey,
      sessionId,
      runId,
      signal,
      onQueued,
      log,
      env = process.env,
    } = options ?? {};
    const logger = log ?? this.defaultLog;

    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const effectiveConfig = resolveSessionConcurrencyFromConfig(config, env);
    this.#applyConfig(effectiveConfig, logger);

    const agentId = normalizeAgentId(rawAgentId);
    const cap = capForAgent(effectiveConfig, agentId);
    if (cap === 0) {
      this.#sampleMemory();
      return await task();
    }

    const held = this.activeScope.getStore();
    if (matchesReentrantScope(held, agentId, sessionKey, runId)) {
      return await task();
    }

    const ticketId = `${runId || sessionId || 'turn'}:${++this.ticketSeq}`;
    const nowMs = this.now();
    const res = requestAdmission(this.state, effectiveConfig, {
      ticketId,
      agentId,
      nowMs,
      maxWaitMs: effectiveConfig.maxWaitMs,
      maxQueuePerAgent: effectiveConfig.maxQueuePerAgent,
    });
    this.state = res.state;
    this.#sampleMemory();
    this.#settleExpiredAndPromoted(res.expired, res.promoted, logger);

    if (res.outcome === 'rejected') {
      logMessage(
        logger,
        'warn',
        `agent-session-concurrency: rejected agent=${agentId} reason=${res.reason} maxQueue=${effectiveConfig.maxQueuePerAgent}`,
      );
      throw makeRejectionError(res.reason, agentId, {
        maxWaitMs: effectiveConfig.maxWaitMs,
        maxQueuePerAgent: effectiveConfig.maxQueuePerAgent,
        position: res.position,
      });
    }

    if (res.outcome === 'queued') {
      logMessage(
        logger,
        'info',
        `agent-session-concurrency: queued agent=${agentId} position=${res.position} maxWaitMs=${effectiveConfig.maxWaitMs}`,
      );
      if (typeof onQueued === 'function') {
        try {
          onQueued({
            agentId,
            position: res.position,
            maxWaitMs: effectiveConfig.maxWaitMs,
          });
        } catch {
          // Callback errors must never leak a queued slot.
        }
      }

      await new Promise((resolve, reject) => {
        const waiter = {
          agentId,
          maxWaitMs: effectiveConfig.maxWaitMs,
          signal,
          timer: undefined,
          onAbort: undefined,
          resolve,
          reject,
          settled: false,
        };
        this.waiters.set(ticketId, waiter);

        if (signal) {
          const onAbort = () => {
            if (waiter.settled) return;
            this.waiters.delete(ticketId);
            waiter.settled = true;
            this.#cleanupWaiter(waiter);
            this.#release(ticketId, 'cancel', logger);
            waiter.reject(createAbortError(signal.reason));
          };
          waiter.onAbort = onAbort;
          signal.addEventListener('abort', onAbort, { once: true });
          if (signal.aborted) {
            onAbort();
            return;
          }
        }

        waiter.timer = this.setTimer(() => {
          if (waiter.settled) return;
          this.#expireAndSettle(logger);
          if (!waiter.settled) {
            // Clock skew fallback: ensure waiter never hangs past its own timer.
            this.waiters.delete(ticketId);
            waiter.settled = true;
            this.#cleanupWaiter(waiter);
            this.#release(ticketId, 'timeout', logger);
            waiter.reject(
              makeRejectionError('wait-timeout', agentId, { maxWaitMs: effectiveConfig.maxWaitMs }),
            );
          }
        }, effectiveConfig.maxWaitMs);
      });
    }

    let cause = 'complete';
    const nextHeld = {
      agentId,
      sessionKey: sessionKey ?? null,
      runId: runId ?? null,
      ticketId,
    };
    try {
      return await this.activeScope.run(nextHeld, () => task());
    } catch (error) {
      cause = isAbortError(error, signal) ? 'cancel' : 'error';
      throw error;
    } finally {
      this.#release(ticketId, cause, logger);
    }
  }
}

export function getGlobalAgentSessionAdmissionController() {
  if (!globalThis[GLOBAL_CONTROLLER_KEY]) {
    globalThis[GLOBAL_CONTROLLER_KEY] = new AgentSessionAdmissionController();
  }
  return globalThis[GLOBAL_CONTROLLER_KEY];
}

export function resetGlobalAgentSessionAdmissionController() {
  delete globalThis[GLOBAL_CONTROLLER_KEY];
}

export async function withAgentSessionAdmission(options, task) {
  return await getGlobalAgentSessionAdmissionController().run(options, task);
}
