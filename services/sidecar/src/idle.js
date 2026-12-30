// Read-only idle view (gateway rollout queue GR11).
//
// The directive and the loopback GET /idle-status return the same payload.
// Neither signals the gateway. `idle` is the same three counters waitForIdle
// uses (live session controllers, running tasks, queued tasks). A down gateway
// is idle: there is no turn to protect. An RPC failure while the process is up
// is fail-closed (idle false, source health-only).
//
// lastActivityAt prefers the newest usable sessions.list updatedAt. No live
// tenant-a-energy sessions.list payload was available while this was written
// (2026-11-30), so the contract keeps both paths: timestamps when the gateway
// sends them, otherwise a 30s sampler that remembers the last non-idle time.
// nextCronAt prefers the gateway's nextRunAtMs. A job with only an expression
// is scanned in that job's timezone, not UTC.

import { parseCron } from './cron.js';
import { createDrainDiagnosticDeduper } from './drain-tasks.js';
import { sessionHasLiveRun } from './gateway.js';
import { log } from './log.js';

const idleViewDedupers = new WeakMap();

function deduperForGateway(gateway) {
  if (!gateway || (typeof gateway !== 'object' && typeof gateway !== 'function')) {
    return createDrainDiagnosticDeduper();
  }
  let deduper = idleViewDedupers.get(gateway);
  if (!deduper) {
    deduper = createDrainDiagnosticDeduper();
    idleViewDedupers.set(gateway, deduper);
  }
  return deduper;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const SCAN_MINUTES = 8 * 24 * 60;

export function isLoopback(addr) {
  if (!addr || typeof addr !== 'string') return false;
  const host = addr.startsWith('::ffff:') ? addr.slice('::ffff:'.length) : addr;
  return host === '::1' || host.startsWith('127.');
}

/** Epoch ms, or null. Second-resolution numbers (under 1e12) are scaled up. */
export function usableUpdatedAt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0)
    return value < 1e12 ? value * 1000 : value;
  if (typeof value === 'string' && value.trim()) {
    const n = Date.parse(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

export function zonedParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  });
  const bag = {};
  for (const p of fmt.formatToParts(date)) bag[p.type] = p.value;
  let hour = Number(bag.hour);
  if (hour === 24) hour = 0;
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour,
    minute: Number(bag.minute),
    dow: WEEKDAYS[bag.weekday],
  };
}

function zoneOk(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** First matching minute at or after `now`, as epoch ms, or null. */
export function nextCronMs(expr, timeZone, now) {
  const parsed = parseCron(expr);
  const tz = zoneOk(timeZone) ? timeZone : 'UTC';
  const start = Math.floor(now.getTime() / 60000) * 60000;
  for (let i = 0; i < SCAN_MINUTES; i++) {
    const t = start + i * 60000;
    if (t + 60000 <= now.getTime()) continue;
    const p = zonedParts(new Date(t), tz);
    const dow = p.dow;
    if (
      parsed.minute.has(p.minute) &&
      parsed.hour.has(p.hour) &&
      parsed.dom.has(p.day) &&
      parsed.month.has(p.month) &&
      (parsed.dow.has(dow) || (dow === 0 && parsed.dow.has(7)))
    )
      return t;
  }
  return null;
}

function jobInstant(job, now) {
  const ms = job?.state?.nextRunAtMs ?? job?.nextRunAtMs;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= now.getTime() - 1000) return ms;
  const schedule = job?.schedule && typeof job.schedule === 'object' ? job.schedule : {};
  if (schedule.kind === 'at' && schedule.at) {
    const t = Date.parse(schedule.at);
    if (Number.isFinite(t) && t >= now.getTime() - 1000) return t;
  }
  if (schedule.kind === 'every' && Number.isFinite(schedule.everyMs) && schedule.everyMs > 0) {
    const last = Number(job?.state?.lastRunAtMs);
    const base = Number.isFinite(last) ? last : now.getTime();
    const next = base + schedule.everyMs;
    if (next >= now.getTime() - 1000) return next;
  }
  const expr =
    typeof schedule.expr === 'string'
      ? schedule.expr
      : typeof schedule.cron === 'string'
        ? schedule.cron
        : null;
  if (!expr) return null;
  const tz = schedule.tz || schedule.timezone || job?.tz || 'UTC';
  try {
    return nextCronMs(expr, tz, now);
  } catch {
    return null;
  }
}

/** ISO time of the earliest enabled job, or null. */
export function earliestNextCron(jobs, now = new Date()) {
  const list = Array.isArray(jobs) ? jobs : [];
  let best = null;
  for (const job of list) {
    if (!job || job.enabled === false) continue;
    const at = jobInstant(job, now instanceof Date ? now : new Date(now));
    if (at == null) continue;
    if (best == null || at < best) best = at;
  }
  return best == null ? null : new Date(best).toISOString();
}

/**
 * Remembers the last non-idle observation. The timer is what advances the
 * sample between reads; observe() is the same write the timer uses.
 */
export class ActivitySampler {
  constructor({ intervalMs = 30_000, now = Date.now } = {}) {
    this.intervalMs = intervalMs;
    this.now = now;
    this.lastNonIdleAt = null;
    this.timer = null;
  }

  observe(idle, at = this.now()) {
    if (idle === false) this.lastNonIdleAt = at;
  }

  /** `read` resolves to the idle boolean. Failures leave the last sample. */
  start(read) {
    const tick = () => {
      Promise.resolve()
        .then(() => read())
        .then((idle) => {
          if (typeof idle === 'boolean') this.observe(idle);
        })
        .catch(() => {});
    };
    this.timer = setInterval(tick, this.intervalMs);
    this.timer.unref?.();
    tick();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

function counters(sessions, tasks) {
  const activeRuns = sessions.filter(sessionHasLiveRun).length;
  const runningTasks = Number(tasks?.running || 0) || 0;
  const queuedTasks = Number(tasks?.queued || 0) || 0;
  const drainCount =
    typeof tasks?.drainCount === 'number' ? tasks.drainCount : runningTasks + queuedTasks;
  const staleTasks = Number(tasks?.staleTasks || 0) || 0;
  const staleTaskIds = Array.isArray(tasks?.staleTaskIds) ? tasks.staleTaskIds : [];
  const staleOnly = Boolean(tasks?.staleOnly);
  const diagnostic = tasks?.diagnostic || null;
  const unclassifiedDiagnostic = tasks?.unclassifiedDiagnostic || null;
  return {
    activeRuns,
    runningTasks,
    queuedTasks,
    drainCount,
    staleTasks,
    staleTaskIds,
    staleOnly,
    diagnostic,
    unclassifiedDiagnostic,
    idle: activeRuns === 0 && drainCount === 0,
  };
}

/**
 * One idle view. `sampler` is updated when the session list has no usable
 * timestamp. Pass null from the sampler's own tick so it does not recurse.
 */
export async function readIdleView({
  gateway,
  sampler = null,
  now = Date.now,
  logger = log,
  emitDiagnostic = true,
  diagnosticDeduper = null,
} = {}) {
  const at = now();
  const health = await gateway.health();
  if (health.health === 'down') {
    return {
      idle: true,
      activeRuns: 0,
      runningTasks: 0,
      queuedTasks: 0,
      drainCount: 0,
      staleTasks: 0,
      lastActivityAt: null,
      nextCronAt: null,
      source: 'health',
      health: 'down',
    };
  }
  if (!gateway.rpc?.enabled || typeof gateway.rpc.idleSnapshot !== 'function') {
    return {
      idle: false,
      activeRuns: null,
      runningTasks: null,
      queuedTasks: null,
      drainCount: null,
      staleTasks: null,
      lastActivityAt: null,
      nextCronAt: null,
      source: 'health-only',
      health: health.health,
      rpcError: 'gateway rpc disabled',
    };
  }
  try {
    const snap = await gateway.rpc.idleSnapshot();
    const sessions = Array.isArray(snap?.sessions) ? snap.sessions : [];
    const counts = counters(sessions, snap?.tasks);
    if (emitDiagnostic) {
      const deduper = diagnosticDeduper || deduperForGateway(gateway);
      deduper.emit(
        {
          diagnostic: counts.diagnostic,
          unclassifiedDiagnostic: counts.unclassifiedDiagnostic,
          drainCount: counts.drainCount,
          staleOnly: counts.staleOnly,
        },
        { logger, context: 'idle-status' },
      );
    }
    const stamps = sessions.map((s) => usableUpdatedAt(s?.updatedAt)).filter((n) => n != null);
    let lastActivityAt = null;
    let source = 'sessions.list';
    if (stamps.length) {
      lastActivityAt = new Date(Math.max(...stamps)).toISOString();
    } else {
      source = 'sample';
      if (sampler) sampler.observe(counts.idle, at);
      lastActivityAt =
        sampler?.lastNonIdleAt != null ? new Date(sampler.lastNonIdleAt).toISOString() : null;
    }
    return {
      idle: counts.idle,
      activeRuns: counts.activeRuns,
      runningTasks: counts.runningTasks,
      queuedTasks: counts.queuedTasks,
      drainCount: counts.drainCount,
      staleTasks: counts.staleTasks,
      ...(counts.diagnostic
        ? { staleTaskIds: counts.staleTaskIds, drainDiagnostic: counts.diagnostic }
        : {}),
      ...(counts.unclassifiedDiagnostic
        ? { unclassifiedDiagnostic: counts.unclassifiedDiagnostic }
        : {}),
      lastActivityAt,
      nextCronAt: earliestNextCron(snap?.crons, new Date(at)),
      source,
      health: health.health,
    };
  } catch (err) {
    return {
      idle: false,
      activeRuns: null,
      runningTasks: null,
      queuedTasks: null,
      drainCount: null,
      staleTasks: null,
      lastActivityAt: null,
      nextCronAt: null,
      source: 'health-only',
      health: health.health,
      rpcError: String(err?.message || err).slice(0, 200),
    };
  }
}

/** Loopback GET only. Same body as the idle-status directive. */
export async function idleStatusResponse({
  remoteAddress,
  method = 'GET',
  gateway,
  sampler,
  now,
  logger = log,
  emitDiagnostic = true,
  diagnosticDeduper = null,
} = {}) {
  if (method !== 'GET') return { status: 405, body: { error: 'method not allowed' } };
  if (!isLoopback(remoteAddress)) return { status: 403, body: { error: 'loopback only' } };
  return {
    status: 200,
    body: await readIdleView({ gateway, sampler, now, logger, emitDiagnostic, diagnosticDeduper }),
  };
}

/**
 * Create the probe callback for ActivitySampler. Shares the same deduplicated
 * stale/unclassified diagnostic emitter as waitForIdle and readIdleView.
 */
export function createIdleSamplerProbe({
  gateway,
  logger = log,
  now = Date.now,
  diagnosticDeduper = createDrainDiagnosticDeduper(),
} = {}) {
  return async () => {
    const view = await readIdleView({ gateway, sampler: null, now, emitDiagnostic: false });
    diagnosticDeduper.emit(
      {
        diagnostic: view.drainDiagnostic,
        unclassifiedDiagnostic: view.unclassifiedDiagnostic,
        drainCount: view.drainCount,
        staleOnly: Boolean(view.staleTasks > 0 && view.drainCount === 0),
      },
      { logger, context: 'idle-sampler' },
    );
    return view.idle;
  };
}
