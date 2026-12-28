// OpenClaw's gateway config-guard compares the config snapshot taken before
// database-readiness with the snapshot taken after it. `snapshot.valid` is
// compared first: when an included overlay file changes in that window and the
// new bytes fail schema, the process exits 1 with "config validity changed".
// A still-valid rewrite exits 1 with "included config contents or targets
// changed". A token file outside the include roots (the MCP JWT) is not part
// of either snapshot.
//
// The boot stamp is written after the initial specialist projection, and the
// gateway waits for it. Later overlay writes (model chain, directives,
// specialist reconcile) can still land while that admission is running,
// including on a container restart where the stamp is already ready. Hold
// those writes until the gateway process is gone or its /healthz is up.
// /healthz is served only after the guard has passed.
//
// Process lookup reuses Gateway.findPid() so AXLE_GATEWAY_PROCESS_MATCH is
// honored everywhere while still excluding wrapper shells and tini.
//
// The hold is bounded by `timeoutMs` (default: 300_000 ms, matching the
// gateway container startupProbe of 5s * 60; configurable via
// AXLE_OVERLAY_ADMISSION_TIMEOUT_SECONDS). If the gateway stays alive with
// /healthz down past that deadline, the write fails closed with a typed,
// retryable OverlayAdmissionTimeoutError and leaves the included overlay file
// untouched so neither a wedged admission can pin writers forever nor a late
// write can corrupt an in-flight config-guard window.

import { log } from './log.js';

let gate = null;

/** Matches the gateway container startupProbe: periodSeconds 5 * failureThreshold 60. */
export const OVERLAY_ADMISSION_TIMEOUT_MS = 300_000;

export class OverlayAdmissionTimeoutError extends Error {
  constructor(timeoutMs, detail = {}) {
    super(`overlay write refused: gateway admission still in progress after ${timeoutMs}ms`);
    this.name = 'OverlayAdmissionTimeoutError';
    this.code = 'OVERLAY_ADMISSION_TIMEOUT';
    this.retryable = true;
    this.timeoutMs = timeoutMs;
    this.detail = detail;
  }
}

export function setOverlayAdmissionGate(fn) {
  gate = typeof fn === 'function' ? fn : null;
}

export async function awaitOverlayAdmission() {
  if (gate) await gate();
}

/**
 * Wait until an overlay write may safely modify a file OpenClaw includes.
 * `admitting` returns true while the gateway process is alive inside startup
 * and /healthz is still down. Past `timeoutMs` (strictly bounded; non-finite
 * or negative values fall back to OVERLAY_ADMISSION_TIMEOUT_MS), logs a
 * structured warning and throws OverlayAdmissionTimeoutError so the write is
 * refused and the included file stays unchanged.
 */
export async function holdOverlayWritesWhileGatewayAdmits(
  admitting,
  {
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollMs = 200,
    timeoutMs = OVERLAY_ADMISSION_TIMEOUT_MS,
    now = () => Date.now(),
    logger = log,
  } = {},
) {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : OVERLAY_ADMISSION_TIMEOUT_MS;
  const effectivePollMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 200;
  const startedAt = now();
  const deadline = startedAt + effectiveTimeoutMs;
  let announced = false;
  let polls = 0;

  while (await admitting()) {
    polls++;
    const current = now();
    if (current >= deadline) {
      const elapsedMs = Math.max(0, current - startedAt);
      logger.warn('overlay write refused: gateway admission still in progress', {
        timeoutMs: effectiveTimeoutMs,
        elapsedMs,
        polls,
      });
      throw new OverlayAdmissionTimeoutError(effectiveTimeoutMs, { elapsedMs, polls });
    }
    if (!announced) {
      announced = true;
      logger.info('overlay write held until gateway admission finishes', {
        timeoutMs: effectiveTimeoutMs,
      });
    }
    const remaining = Math.max(0, deadline - now());
    if (remaining === 0) continue;
    await sleep(Math.min(effectivePollMs, remaining));
  }
}

/**
 * Production probe: hold only while the configured gateway process (via
 * Gateway.findPid(), honoring AXLE_GATEWAY_PROCESS_MATCH) is alive and
 * /healthz is down.
 */
export function gatewayAdmissionProbe(gateway) {
  return async () => {
    const pid = await gateway.findPid();
    if (!pid) return false;
    const health = await gateway.health();
    return health?.health === 'down';
  };
}
