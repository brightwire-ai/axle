// Runner heartbeat timer (SF Phase 6, unit S603, decision 44).
// While a run is alive, POSTs { heartbeat: true } to /api/runners/:id/progress on a fixed
// interval so Control API can stamp last_heartbeat_at and reclaim dead leases in minutes.

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
const HEARTBEAT_HTTP_TIMEOUT_MS = 30_000;

/**
 * Parse RUNNER_HEARTBEAT_INTERVAL_MS from env.
 * A positive integer configures the interval in ms; 0 disables heartbeat; anything else falls
 * back to DEFAULT_HEARTBEAT_INTERVAL_MS.
 */
export function heartbeatIntervalMs(env = process.env) {
  const raw = env?.RUNNER_HEARTBEAT_INTERVAL_MS;
  if (raw == null) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  const trimmed = String(raw).trim();
  if (trimmed === '' || !/^\d+$/.test(trimmed)) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) return DEFAULT_HEARTBEAT_INTERVAL_MS;
  return n;
}

/**
 * POST { heartbeat: true } to `${base}/api/runners/${encodeURIComponent(id)}/progress`
 * using the same URL and bearer-auth conventions as postProgress in runner.mjs.
 */
export async function postHeartbeat(c, fetchFn = fetch) {
  const base = String(c?.controlApiUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('controlApiUrl is required for heartbeat');
  const id = String(c?.id || c?.jobId || '');
  if (!id) throw new Error('runner id is required for heartbeat');
  const bearer = c?.bootstrapToken ?? c?.bearer ?? c?.token ?? process.env.RUNNER_BOOTSTRAP_TOKEN;
  const timeoutMs =
    Number.isFinite(c?.timeoutMs) && c.timeoutMs > 0 ? c.timeoutMs : HEARTBEAT_HTTP_TIMEOUT_MS;
  const url = `${base}/api/runners/${encodeURIComponent(id)}/progress`;

  const res = await fetchFn(url, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'axle-runner',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ heartbeat: true }),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });

  if (typeof res?.text === 'function') {
    try {
      await res.text();
    } catch {
      /* ignore response body drain errors */
    }
  } else if (typeof res?.body?.cancel === 'function') {
    try {
      await res.body.cancel();
    } catch {
      /* ignore response body cancel errors */
    }
  }

  if (!res?.ok) {
    throw new Error(`heartbeat post rejected: HTTP ${res?.status ?? 'unknown'}`);
  }
  return { ok: true, status: res.status };
}

/**
 * Start a fixed-interval heartbeat timer.
 * - Calls `postFn({ heartbeat: true })` every `intervalMs` (default 60s).
 * - Passing `intervalMs: 0` disables scheduling and returns a no-op `{ stop }`.
 * - Skips overlapping ticks if a previous `postFn` promise is still in flight.
 * - Swallows transient errors and forwards them to `onError` so the runner never crashes.
 * - Unrefs real Node timers and returns an idempotent `{ stop }`.
 */
export function startHeartbeat({
  postFn,
  intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  onError = null,
} = {}) {
  if (intervalMs === 0) {
    return { stop() {} };
  }
  if (typeof postFn !== 'function') {
    throw new TypeError('startHeartbeat requires a postFn function');
  }
  const effectiveIntervalMs =
    typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0
      ? intervalMs
      : DEFAULT_HEARTBEAT_INTERVAL_MS;

  let stopped = false;
  let inFlight = false;

  function reportError(err) {
    if (typeof onError !== 'function') return;
    try {
      onError(err);
    } catch {
      /* error reporter failures must never crash the heartbeat timer */
    }
  }

  function tick() {
    if (stopped || inFlight) return;
    inFlight = true;
    let result;
    try {
      result = postFn({ heartbeat: true });
    } catch (err) {
      inFlight = false;
      reportError(err);
      return;
    }
    if (result != null && typeof result.then === 'function') {
      Promise.resolve(result).then(
        () => {
          inFlight = false;
        },
        (err) => {
          inFlight = false;
          reportError(err);
        },
      );
    } else {
      inFlight = false;
    }
  }

  const timer = setIntervalFn(tick, effectiveIntervalMs);
  timer?.unref?.();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearIntervalFn(timer);
    },
  };
}
