// Sidecar telemetry payload builder and startup-aware telemetry loop (brightwire-ai/axle#2583).
//
// Because the sidecar is a native initContainer that starts before the gateway container finishes
// booting, its first telemetry tick often observes health="down" and observedOpenclawVersion="unknown".
// TelemetryLoop posts that initial state immediately (clearing any previous pod's stale Hub view),
// then polls on a short bounded startup cadence until health="ok" and observedOpenclawVersion is
// resolved, posting immediately on transition instead of waiting a full 300s hash interval.

import { UNKNOWN_OPENCLAW_VERSION } from './openclaw-version.js';

export function buildTelemetryBody({
  cfg,
  health,
  runtime,
  drift,
  hashes,
  files,
  baselineMismatch,
  expectedMismatch,
  state,
  backup,
  mcpJwt,
  directives,
  modelAuthLane,
  modelAuthReporter,
  documents = null,
  specialistTemplates = undefined,
  gatewayImage = undefined,
}) {
  const observed = runtime?.observedVersion || UNKNOWN_OPENCLAW_VERSION;
  const chart = runtime?.chartVersion ?? (cfg.chartOpenclawVersion || cfg.openclawVersion || '');
  const source = runtime?.source || 'unknown';
  const body = {
    health: health.health,
    drift,
    hashes,
    packVersion: cfg.packVersion,
    // Backward-compatible primary field now carries the observed runtime version (or "unknown"),
    // never silently substituting the chart declaration.
    openclawVersion: observed,
    observedOpenclawVersion: observed,
    chartOpenclawVersion: chart || '',
    openclawVersionSource: source,
    ...(runtime ? { openclawRuntime: runtime } : {}),
    gatewayImage: gatewayImage ?? {
      configuredRef: cfg.gatewayImageRef || null,
      specDigest: null,
      runtimeDigest: null,
      matches: null,
    },
    layers: { files, baselineMismatch, expectedMismatch },
    paused: state.paused,
    restart: state.lastRestart,
    backup: backup ? { enabled: backup.enabled, ...backup.status } : { enabled: false },
    mcpJwt: mcpJwt ? mcpJwt.status : { enabled: false },
    directives: {
      current: directives.current,
      lastPollOk: directives.lastPollOk,
      lastPollError: directives.lastPollError,
    },
    modelAuth: modelAuthLane
      ? {
          current: modelAuthLane.current,
          lastPollOk: modelAuthLane.lastPollOk,
          lastPollError: modelAuthLane.lastPollError,
          status: modelAuthReporter.last,
          statusError: modelAuthReporter.lastError,
        }
      : { enabled: false },
    pod: cfg.pod?.name || '',
    profile: cfg.profile || '',
  };
  if (documents) body.documents = documents;
  if (specialistTemplates !== undefined) body.specialistTemplates = specialistTemplates;
  return body;
}

function startupSignature(body) {
  return JSON.stringify([
    body?.health ?? null,
    body?.observedOpenclawVersion ?? null,
    body?.chartOpenclawVersion ?? null,
    body?.openclawVersionSource ?? null,
  ]);
}

function isSettled(body) {
  return (
    body?.health === 'ok' &&
    typeof body?.observedOpenclawVersion === 'string' &&
    body.observedOpenclawVersion.length > 0 &&
    body.observedOpenclawVersion !== UNKNOWN_OPENCLAW_VERSION
  );
}

export class TelemetryLoop {
  constructor({
    collect,
    post,
    intervalMs = 300_000,
    startupPollMs = 5_000,
    startupWindowMs = 300_000,
    onError = () => {},
    now = Date.now,
  }) {
    this.collect = collect;
    this.post = post;
    this.intervalMs = Math.max(1000, intervalMs);
    this.startupPollMs = Math.max(5, startupPollMs);
    this.startupWindowMs = Math.max(this.startupPollMs, startupWindowMs);
    this.onError = onError;
    this.now = now;
    this.stopped = false;
    this.steadyTimer = null;
    this.startupTimer = null;
    this.lastPostedSig = null;
    this.settledPosted = false;
    this.startedAt = null;
    this.inFlight = false;
  }

  async runOnce({ onlyOnChange = false } = {}) {
    if (this.inFlight) return null;
    this.inFlight = true;
    try {
      const body = await this.collect();
      const sig = startupSignature(body);
      if (!onlyOnChange || sig !== this.lastPostedSig) {
        const res = await this.post(body);
        if (res === false) {
          return null;
        }
        this.lastPostedSig = sig;
        if (isSettled(body)) {
          this.settledPosted = true;
        }
      }
      return body;
    } catch (err) {
      this.onError(err);
      return null;
    } finally {
      this.inFlight = false;
    }
  }

  scheduleStartupCheck() {
    if (this.stopped) return;
    if (this.settledPosted) return;
    if (this.now() - this.startedAt >= this.startupWindowMs) return;
    this.startupTimer = setTimeout(async () => {
      this.startupTimer = null;
      if (this.stopped) return;
      await this.runOnce({ onlyOnChange: true });
      this.scheduleStartupCheck();
    }, this.startupPollMs);
    this.startupTimer.unref?.();
  }

  async start() {
    this.stopped = false;
    this.settledPosted = false;
    this.lastPostedSig = null;
    this.startedAt = this.now();
    const first = await this.runOnce({ onlyOnChange: false });
    if (this.stopped) return first;
    this.scheduleStartupCheck();
    this.steadyTimer = setInterval(() => {
      this.runOnce({ onlyOnChange: false }).catch(() => {});
    }, this.intervalMs);
    this.steadyTimer.unref?.();
    return first;
  }

  stop() {
    this.stopped = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.steadyTimer) {
      clearInterval(this.steadyTimer);
      this.steadyTimer = null;
    }
  }
}
