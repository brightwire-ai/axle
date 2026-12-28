// Software Factory Phase 4 (plan unit S401, SF PRD decision 35, N1/N2/N4).
// Hub-only production signal extraction, strict allowlist sanitization,
// deduplication, and audit recording. No gateway emitter (decision 35), no
// message content or secrets in stored events (N2), no new background workload
// or database table (N4), and completely inert when softwareFactory.signals is
// false (N1).

import { createHash } from 'node:crypto';
import { log } from './log.js';

export const SIGNAL_ACCEPTED_EVENT = 'sf.signal-accepted';
export const SIGNAL_DROPPED_EVENT = 'sf.signal-dropped';

export const ALLOWED_SIGNAL_KINDS = Object.freeze([
  'release-state',
  'gateway-restart',
  'rollout-snag',
]);

export const ALLOWED_SIGNAL_FIELDS = Object.freeze([
  'kind',
  'component',
  'fingerprint',
  'status',
  'count',
  'commitSha',
  'runId',
  'observedAt',
]);

export const DEFAULT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

const ALLOWED_KIND_SET = new Set(ALLOWED_SIGNAL_KINDS);
const ALLOWED_FIELD_SET = new Set(ALLOWED_SIGNAL_FIELDS);
const BAD_ARGO_HEALTH = new Set(['Degraded', 'Missing', 'Unknown', 'Suspended']);
const BAD_ARGO_SYNC = new Set(['OutOfSync', 'Unknown']);
const FAILED_OP_PHASES = new Set(['Failed', 'Error']);
const HEALTHY_TELEMETRY = new Set(['ok', 'healthy']);

const SHA_RE = /^[0-9a-f]{7,40}$/i;
const SAFE_FIELD_NAME_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const MAX_COMPONENT_LENGTH = 128;
const MAX_FINGERPRINT_LENGTH = 128;
const MAX_STATUS_LENGTH = 64;
const MAX_ID_LENGTH = 128;
const MAX_TIMESTAMP_LENGTH = 64;
const MAX_SIGNAL_BYTES = 2048;
const DEFAULT_MAX_RECENT = 1000;

const SECRET_PATTERNS = Object.freeze([
  /(?:^|[^A-Za-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])github_pat_[A-Za-z0-9_-]*/,
  /(?:^|[^A-Za-z0-9])(?:axh|axt|axr)_[A-Za-z0-9_-]{4,}/,
  /(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{3,}/,
  /\bBearer\s+/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /(?:^|[^A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/,
  /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@[^\s/]+/i,
]);

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function looksLikeSecret(str) {
  for (const re of SECRET_PATTERNS) {
    if (re.test(str)) return true;
  }
  return false;
}

function parseSafeString(value, maxLen, { forbidWhitespace = false } = {}) {
  if (typeof value !== 'string') return null;
  if (value.length > maxLen || hasControlChars(value) || looksLikeSecret(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return null;
  if (forbidWhitespace && /\s/.test(trimmed)) return null;
  return trimmed;
}

function parseCommitSha(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, value: undefined };
  const trimmed = value.trim();
  if (!SHA_RE.test(trimmed)) return { ok: false, value: undefined };
  return { ok: true, value: trimmed.toLowerCase() };
}

function parseObservedAt(value) {
  if (value === undefined || value === null || value === '') return { ok: true, value: undefined };
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms)
      ? { ok: true, value: new Date(ms).toISOString() }
      : { ok: false, value: undefined };
  }
  if (typeof value !== 'string') return { ok: false, value: undefined };
  const clean = parseSafeString(value, MAX_TIMESTAMP_LENGTH);
  if (!clean) return { ok: false, value: undefined };
  const ms = Date.parse(clean);
  if (!Number.isFinite(ms)) return { ok: false, value: undefined };
  return { ok: true, value: new Date(ms).toISOString() };
}

function sanitizeFieldName(name) {
  if (typeof name === 'string' && SAFE_FIELD_NAME_RE.test(name) && !looksLikeSecret(name)) {
    return name;
  }
  return 'unlisted';
}

function validShaOrUndefined(value) {
  const parsed = parseCommitSha(value);
  return parsed.ok ? parsed.value : undefined;
}

function validIsoOrUndefined(value) {
  const parsed = parseObservedAt(value);
  return parsed.ok ? parsed.value : undefined;
}

function safeStatusValue(value, fallback) {
  const clean = parseSafeString(value, MAX_STATUS_LENGTH);
  return clean || fallback;
}

/**
 * Deterministic 24-hex fingerprint for a signal's identity fields.
 * Excludes count, observedAt, and any unlisted fields so repeated observations
 * of the same condition fold into one counted event. Never throws.
 */
export function fingerprintSignal(signal) {
  try {
    const s = signal && typeof signal === 'object' ? signal : {};
    const parts = [
      String(s.kind ?? '').trim(),
      String(s.component ?? '').trim(),
      String(s.status ?? '').trim(),
      String(s.commitSha ?? '')
        .trim()
        .toLowerCase(),
      String(s.runId ?? '').trim(),
      String(s.detail ?? '').trim(),
    ];
    return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 24);
  } catch {
    return createHash('sha256').update('invalid').digest('hex').slice(0, 24);
  }
}

/**
 * Validate and strip a raw signal to ALLOWED_SIGNAL_FIELDS only.
 * Any unlisted keys present on `raw` (with value !== undefined) are stripped
 * and listed by safe field name in `droppedFields` — their values are never
 * retained or returned. Returns `{ ok, signal, droppedFields, reason }`.
 * Never throws.
 */
export function sanitizeSignal(raw) {
  try {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, signal: null, droppedFields: [], reason: 'invalid-signal' };
    }

    const droppedFields = [];
    for (const key of Object.keys(raw)) {
      if (!ALLOWED_FIELD_SET.has(key) && raw[key] !== undefined) {
        droppedFields.push(sanitizeFieldName(key));
      }
    }

    const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
    if (!ALLOWED_KIND_SET.has(kind)) {
      return { ok: false, signal: null, droppedFields, reason: 'invalid-kind' };
    }

    const component = parseSafeString(raw.component, MAX_COMPONENT_LENGTH);
    if (!component) {
      return { ok: false, signal: null, droppedFields, reason: 'invalid-component' };
    }

    let status = 'unknown';
    if (raw.status !== undefined && raw.status !== null && raw.status !== '') {
      const cleanStatus = parseSafeString(raw.status, MAX_STATUS_LENGTH);
      if (!cleanStatus) {
        return { ok: false, signal: null, droppedFields, reason: 'invalid-status' };
      }
      status = cleanStatus;
    }

    let count = 1;
    if (raw.count !== undefined && raw.count !== null) {
      if (typeof raw.count !== 'number' || !Number.isSafeInteger(raw.count) || raw.count < 1) {
        return { ok: false, signal: null, droppedFields, reason: 'invalid-count' };
      }
      count = raw.count;
    }

    const commitSha = parseCommitSha(raw.commitSha);
    if (!commitSha.ok) {
      return { ok: false, signal: null, droppedFields, reason: 'invalid-commit-sha' };
    }

    let runId;
    if (raw.runId !== undefined && raw.runId !== null && raw.runId !== '') {
      const cleanRunId = parseSafeString(raw.runId, MAX_ID_LENGTH, { forbidWhitespace: true });
      if (!cleanRunId) {
        return { ok: false, signal: null, droppedFields, reason: 'invalid-run-id' };
      }
      runId = cleanRunId;
    }

    const observedAt = parseObservedAt(raw.observedAt);
    if (!observedAt.ok) {
      return { ok: false, signal: null, droppedFields, reason: 'invalid-observed-at' };
    }

    let fingerprint;
    if (raw.fingerprint !== undefined && raw.fingerprint !== null && raw.fingerprint !== '') {
      const cleanFp = parseSafeString(raw.fingerprint, MAX_FINGERPRINT_LENGTH);
      if (!cleanFp) {
        return { ok: false, signal: null, droppedFields, reason: 'invalid-fingerprint' };
      }
      fingerprint = cleanFp;
    } else {
      fingerprint = fingerprintSignal({
        kind,
        component,
        status,
        commitSha: commitSha.value,
        runId,
      });
    }

    const signal = {
      kind,
      component,
      fingerprint,
      status,
      count,
      ...(commitSha.value !== undefined ? { commitSha: commitSha.value } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(observedAt.value !== undefined ? { observedAt: observedAt.value } : {}),
    };

    if (Buffer.byteLength(JSON.stringify(signal), 'utf8') > MAX_SIGNAL_BYTES) {
      return { ok: false, signal: null, droppedFields, reason: 'signal-too-large' };
    }

    return { ok: true, signal, droppedFields, reason: null };
  } catch {
    return { ok: false, signal: null, droppedFields: [], reason: 'invalid-signal' };
  }
}

function argoAnomalyStatus({ sync, health, opPhase, hasError }) {
  if (FAILED_OP_PHASES.has(opPhase) || hasError) return 'sync-failed';
  if (BAD_ARGO_HEALTH.has(health)) return String(health).toLowerCase();
  if (sync === 'OutOfSync') return 'out-of-sync';
  if (BAD_ARGO_SYNC.has(sync)) return String(sync).toLowerCase();
  return null;
}

function pushSanitized(out, candidate) {
  const res = sanitizeSignal(candidate);
  if (res.ok && res.signal) out.push(res.signal);
}

function collectReleaseStateSignals(fleetStatus, out) {
  if (!fleetStatus || typeof fleetStatus !== 'object') return;

  // Support FleetStatus.rows() tabular array shape as well as FleetStatus.status() object shape.
  if (Array.isArray(fleetStatus)) {
    for (const row of fleetStatus) {
      if (!row || typeof row !== 'object') continue;
      const component =
        row.kind === 'hub'
          ? parseSafeString(row.component, MAX_COMPONENT_LENGTH)
          : parseSafeString(row.slug ? `spoke:${row.slug}` : row.component, MAX_COMPONENT_LENGTH);
      if (!component) continue;
      const observedAt = validIsoOrUndefined(row.snapshot_at || row.telemetry_at);
      const argoStatus = argoAnomalyStatus({
        sync: row.argo_sync,
        health: row.argo_health,
        opPhase: null,
        hasError: Boolean(row.argo_error),
      });
      if (argoStatus) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status: argoStatus,
          count: 1,
          ...(observedAt ? { observedAt } : {}),
        });
      }
      if (row.probe_ok === false) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status: 'probe-unhealthy',
          count: 1,
          ...(observedAt ? { observedAt } : {}),
        });
      }
      if (row.chart_drift === true || row.pack_drift === true || row.drift === true) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status: 'drifted',
          count: 1,
          ...(observedAt ? { observedAt } : {}),
        });
      }
      if (
        typeof row.health === 'string' &&
        row.health &&
        !HEALTHY_TELEMETRY.has(row.health.toLowerCase())
      ) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status: 'unhealthy',
          count: 1,
          ...(observedAt ? { observedAt } : {}),
        });
      }
    }
    return;
  }

  const generatedAt = validIsoOrUndefined(fleetStatus.generatedAt);
  const pinsSha = validShaOrUndefined(fleetStatus.pins?.sha);

  for (const h of Array.isArray(fleetStatus.hub) ? fleetStatus.hub : []) {
    if (!h || typeof h !== 'object') continue;
    const component = parseSafeString(h.component || h.argo?.name, MAX_COMPONENT_LENGTH);
    if (!component) continue;
    const commitSha = validShaOrUndefined(h.argo?.revision) || pinsSha;
    const observedAt = validIsoOrUndefined(h.probe?.at || generatedAt);

    if (h.argo && typeof h.argo === 'object') {
      const status = argoAnomalyStatus({
        sync: h.argo.sync,
        health: h.argo.health,
        opPhase: h.argo.operation?.phase || null,
        hasError: Boolean(h.argo.error),
      });
      if (status) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status,
          count: 1,
          ...(commitSha ? { commitSha } : {}),
          ...(observedAt ? { observedAt } : {}),
        });
      }
    }

    if (h.probe && h.probe.ok === false) {
      pushSanitized(out, {
        kind: 'release-state',
        component,
        status: 'probe-unhealthy',
        count: 1,
        ...(observedAt ? { observedAt } : {}),
      });
    }
  }

  for (const t of Array.isArray(fleetStatus.tenants) ? fleetStatus.tenants : []) {
    if (!t || typeof t !== 'object') continue;
    const slug = parseSafeString(t.slug, MAX_COMPONENT_LENGTH - 6);
    if (!slug) continue;
    const component = `spoke:${slug}`;
    const appRevision = Array.isArray(t.argo?.applications)
      ? t.argo.applications.find((a) => validShaOrUndefined(a?.revision))?.revision
      : null;
    const commitSha = validShaOrUndefined(appRevision) || pinsSha;
    const observedAt = validIsoOrUndefined(t.telemetry?.reportedAt || generatedAt);

    if (t.argo && typeof t.argo === 'object') {
      const failedOp = Array.isArray(t.argo.applications)
        ? t.argo.applications.some((a) => FAILED_OP_PHASES.has(a?.operation?.phase))
        : false;
      const status = argoAnomalyStatus({
        sync: t.argo.sync,
        health: t.argo.health,
        opPhase: failedOp ? 'Failed' : null,
        hasError: Boolean(t.argo.error),
      });
      if (status) {
        pushSanitized(out, {
          kind: 'release-state',
          component,
          status,
          count: 1,
          ...(commitSha ? { commitSha } : {}),
          ...(observedAt ? { observedAt } : {}),
        });
      }
    }

    if (
      t.chart?.drift === true ||
      t.pack?.drift === true ||
      t.telemetry?.drift === true ||
      t.telemetry?.expectedDrift === true
    ) {
      pushSanitized(out, {
        kind: 'release-state',
        component,
        status: 'drifted',
        count: 1,
        ...(commitSha ? { commitSha } : {}),
        ...(observedAt ? { observedAt } : {}),
      });
    }

    if (
      typeof t.telemetry?.health === 'string' &&
      t.telemetry.health &&
      !HEALTHY_TELEMETRY.has(t.telemetry.health.toLowerCase())
    ) {
      pushSanitized(out, {
        kind: 'release-state',
        component,
        status: 'unhealthy',
        count: 1,
        ...(observedAt ? { observedAt } : {}),
      });
    }
  }
}

function collectGatewayRestartSignals(gatewayAlerts, out) {
  if (!Array.isArray(gatewayAlerts)) return;
  for (const item of gatewayAlerts) {
    if (!item || typeof item !== 'object') continue;
    if (item.event && item.event !== 'gateway.restarted') continue;
    const d = item.data && typeof item.data === 'object' ? item.data : item;
    const containerObj = d.container && typeof d.container === 'object' ? d.container : null;
    const containerName =
      parseSafeString(
        typeof d.container === 'string' ? d.container : containerObj?.name || 'gateway',
        48,
      ) || 'gateway';
    const ns = parseSafeString(d.namespace, 64);
    const slug = parseSafeString(item.slug || d.slug, 64);
    const component = ns
      ? `${ns}/${containerName}`
      : slug
        ? `${slug}/${containerName}`
        : containerName;
    const rawReason =
      (typeof d.reason === 'string' && d.reason) ||
      (typeof containerObj?.reason === 'string' && containerObj.reason) ||
      'restarted';
    const status = safeStatusValue(rawReason, 'restarted');
    const exitCode = d.exitCode ?? containerObj?.exitCode ?? null;
    const observedAt = validIsoOrUndefined(d.finishedAt || containerObj?.finishedAt || item.ts);
    const fingerprint = fingerprintSignal({
      kind: 'gateway-restart',
      component,
      status,
      detail: exitCode != null && Number.isFinite(Number(exitCode)) ? `exit:${exitCode}` : '',
    });
    pushSanitized(out, {
      kind: 'gateway-restart',
      component,
      fingerprint,
      status,
      count: 1,
      ...(observedAt ? { observedAt } : {}),
    });
  }
}

function classifySnagLine(line) {
  if (typeof line !== 'string') return 'rollout-snag';
  if (/GatewayDrainingError/.test(line)) return 'gateway-draining';
  if (/I hit a snag/.test(line)) return 'snag';
  return 'rollout-snag';
}

function collectRolloutSnagSignals(rollouts, out) {
  if (!Array.isArray(rollouts)) return;
  for (const item of rollouts) {
    if (!item || typeof item !== 'object') continue;
    if (item.event && item.event !== 'rollout.snag') continue;
    const d = item.data && typeof item.data === 'object' ? item.data : item;
    const ns = parseSafeString(d.namespace, 64);
    const slug = parseSafeString(item.slug || d.slug, 64);
    const component = ns ? `${ns}/gateway` : slug ? `${slug}/gateway` : 'gateway';
    // Never copy raw log lines into signals (N2); classify into a closed-set status.
    const status = classifySnagLine(d.line);
    const observedAt = validIsoOrUndefined(d.hitAt || d.terminatedAt || item.ts);
    const fingerprint = fingerprintSignal({
      kind: 'rollout-snag',
      component,
      status,
    });
    pushSanitized(out, {
      kind: 'rollout-snag',
      component,
      fingerprint,
      status,
      count: 1,
      ...(observedAt ? { observedAt } : {}),
    });
  }
}

/**
 * Extract content-free, allowlisted production signals from the state the hub
 * already holds: FleetStatus release state, GatewayAlerts restarts, and
 * rollouts.js snag records (SF PRD decision 35). Never throws.
 */
export function collectHubSignals({
  fleetStatus = null,
  gatewayAlerts = null,
  rollouts = null,
} = {}) {
  const signals = [];
  try {
    collectReleaseStateSignals(fleetStatus, signals);
  } catch (err) {
    log.warn('sf signal fleetStatus collect failed', { error: err?.message || 'unknown' });
  }
  try {
    collectGatewayRestartSignals(gatewayAlerts, signals);
  } catch (err) {
    log.warn('sf signal gatewayAlerts collect failed', { error: err?.message || 'unknown' });
  }
  try {
    collectRolloutSnagSignals(rollouts, signals);
  } catch (err) {
    log.warn('sf signal rollouts collect failed', { error: err?.message || 'unknown' });
  }
  return signals;
}

function dedupeKey(signal) {
  return `${signal.kind}\u0000${signal.component}\u0000${signal.fingerprint}\u0000${signal.status}`;
}

function pickLaterIso(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta)) return b;
  if (!Number.isFinite(tb)) return a;
  return tb > ta ? b : a;
}

/**
 * Deduplicating recorder for hub production signals.
 * Writes only `sf.signal-accepted` and `sf.signal-dropped` events to `audit`
 * when `softwareFactory.enabled && softwareFactory.signals` is true.
 * Completely inert (zero audit writes, zero state mutations) when flag is off.
 */
export class SfSignalsRecorder {
  constructor({
    softwareFactory = null,
    audit = null,
    hubSlug = 'hub',
    actor = 'hub',
    dedupeWindowMs = DEFAULT_DEDUPE_WINDOW_MS,
    maxRecent = DEFAULT_MAX_RECENT,
    now = Date.now,
  } = {}) {
    this.softwareFactory = softwareFactory || null;
    this.audit = audit || null;
    this.hubSlug = hubSlug || 'hub';
    this.actor = actor || 'hub';
    this.dedupeWindowMs =
      Number.isFinite(dedupeWindowMs) && dedupeWindowMs >= 0
        ? dedupeWindowMs
        : DEFAULT_DEDUPE_WINDOW_MS;
    this.maxRecent = Number.isInteger(maxRecent) && maxRecent > 0 ? maxRecent : DEFAULT_MAX_RECENT;
    this.now = typeof now === 'function' ? now : Date.now;
    this.recent = new Map();
  }

  get enabled() {
    return this.softwareFactory?.enabled === true && this.softwareFactory?.signals === true;
  }

  _pruneRecent(nowMs) {
    if (this.dedupeWindowMs <= 0) {
      this.recent.clear();
      return;
    }
    for (const [key, ts] of this.recent.entries()) {
      if (nowMs - ts >= this.dedupeWindowMs) {
        this.recent.delete(key);
      }
    }
    while (this.recent.size > this.maxRecent) {
      const oldestKey = this.recent.keys().next().value;
      if (oldestKey === undefined) break;
      this.recent.delete(oldestKey);
    }
  }

  async _appendAudit(entry) {
    if (typeof this.audit?.append !== 'function') return false;
    try {
      await this.audit.append(entry);
      return true;
    } catch (err) {
      log.warn('sf signal audit append failed', {
        event: entry.event,
        error: err?.message || 'unknown',
      });
      return false;
    }
  }

  /**
   * Sanitize, deduplicate, and record one signal or a batch of raw signals.
   * Identical signals (same kind + component + fingerprint + status) in a batch
   * fold into ONE `sf.signal-accepted` event with summed `count`.
   * Signals carrying unlisted fields have those fields dropped and counted via
   * `sf.signal-dropped`; invalid signals are dropped without acceptance.
   */
  async record(input, { slug = this.hubSlug } = {}) {
    if (!this.enabled) {
      return { accepted: 0, dropped: 0, deduplicated: 0, totalCount: 0, skipped: true };
    }

    const items = Array.isArray(input) ? input : input !== undefined ? [input] : [];
    if (!items.length) {
      return { accepted: 0, dropped: 0, deduplicated: 0, totalCount: 0, skipped: false };
    }

    const nowMs = this.now();
    this._pruneRecent(nowMs);

    const folded = new Map();
    let dropped = 0;
    let deduplicated = 0;

    for (const raw of items) {
      const res = sanitizeSignal(raw);
      if (!res.ok) {
        const ok = await this._appendAudit({
          slug,
          event: SIGNAL_DROPPED_EVENT,
          actor: this.actor,
          subject: 'sf-signal',
          data: {
            reason: res.reason || 'invalid-signal',
            ...(res.droppedFields.length
              ? {
                  droppedFields: res.droppedFields,
                  droppedFieldCount: res.droppedFields.length,
                }
              : {}),
          },
        });
        if (ok) dropped += 1;
        continue;
      }

      if (res.droppedFields.length > 0) {
        const ok = await this._appendAudit({
          slug,
          event: SIGNAL_DROPPED_EVENT,
          actor: this.actor,
          subject: `${res.signal.kind}:${res.signal.component}`,
          data: {
            reason: 'unlisted-fields',
            kind: res.signal.kind,
            component: res.signal.component,
            fingerprint: res.signal.fingerprint,
            droppedFields: res.droppedFields,
            droppedFieldCount: res.droppedFields.length,
          },
        });
        if (ok) dropped += 1;
      }

      const key = dedupeKey(res.signal);
      const existing = folded.get(key);
      if (existing) {
        existing.count += res.signal.count;
        const later = pickLaterIso(existing.observedAt, res.signal.observedAt);
        if (later) existing.observedAt = later;
        if (!existing.commitSha && res.signal.commitSha) existing.commitSha = res.signal.commitSha;
        if (!existing.runId && res.signal.runId) existing.runId = res.signal.runId;
        deduplicated += 1;
      } else {
        folded.set(key, { ...res.signal });
      }
    }

    let accepted = 0;
    let totalCount = 0;

    for (const [key, entry] of folded.entries()) {
      if (this.dedupeWindowMs > 0 && this.recent.has(key)) {
        deduplicated += 1;
        continue;
      }
      const payload = {
        kind: entry.kind,
        component: entry.component,
        fingerprint: entry.fingerprint,
        status: entry.status,
        count: entry.count,
        ...(entry.commitSha !== undefined ? { commitSha: entry.commitSha } : {}),
        ...(entry.runId !== undefined ? { runId: entry.runId } : {}),
        observedAt: entry.observedAt || new Date(nowMs).toISOString(),
      };
      const ok = await this._appendAudit({
        slug,
        event: SIGNAL_ACCEPTED_EVENT,
        actor: this.actor,
        subject: `${payload.kind}:${payload.component}`,
        data: payload,
      });
      if (ok) {
        if (this.dedupeWindowMs > 0) this.recent.set(key, nowMs);
        accepted += 1;
        totalCount += payload.count;
      }
    }

    return { accepted, dropped, deduplicated, totalCount, skipped: false };
  }

  /**
   * Ingest either a hub-state snapshot `{ fleetStatus, gatewayAlerts, rollouts }`
   * or raw signal(s). No-op when `softwareFactory.enabled && softwareFactory.signals`
   * is false.
   */
  async ingest(source, opts = {}) {
    if (!this.enabled) {
      return { accepted: 0, dropped: 0, deduplicated: 0, totalCount: 0, skipped: true };
    }
    if (
      source &&
      typeof source === 'object' &&
      !Array.isArray(source) &&
      !Object.hasOwn(source, 'kind') &&
      (Object.hasOwn(source, 'fleetStatus') ||
        Object.hasOwn(source, 'gatewayAlerts') ||
        Object.hasOwn(source, 'rollouts'))
    ) {
      const signals = collectHubSignals(source);
      return this.record(signals, opts);
    }
    return this.record(source, opts);
  }
}
