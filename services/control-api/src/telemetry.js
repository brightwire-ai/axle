// `telemetry` (PRD 12.1, 18): health, drift, pack version, backup freshness
// per tenant, posted by the sidecar. `expected_hashes` is the hub-set
// operator-layer hash the sidecar compares against; drift is reported by the
// sidecar and re-evaluated here so a stale sidecar cannot hide a mismatch.

import { HttpError } from './http.js';
import { sanitizeTemplateCatalog } from './specialist-templates.js';

const HEALTH = new Set(['ok', 'degraded', 'down', 'unknown']);

export function validateTelemetryInput(body, principal = null) {
  const health = body.health ?? 'unknown';
  if (!HEALTH.has(health)) throw new HttpError(400, 'health must be ok, degraded, down or unknown');
  const hashes =
    body.hashes && typeof body.hashes === 'object' && !Array.isArray(body.hashes)
      ? body.hashes
      : {};
  for (const [k, v] of Object.entries(hashes)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(k) || !/^[0-9a-f]{64}$/.test(String(v))) {
      throw new HttpError(400, `hashes.${k} must be a sha256 hex digest`);
    }
  }
  if (JSON.stringify(body).length > 64 * 1024) throw new HttpError(400, 'telemetry too large');
  // Runtime specialist template catalog (specialist-templates.js). Sanitised, never rejected: a
  // bad catalog is stored as invalid (or untrusted from a persona session) so health still lands
  // and nothing from it can vouch for a binding.
  if (body.specialistTemplates !== undefined) {
    body = {
      ...body,
      specialistTemplates: sanitizeTemplateCatalog(body.specialistTemplates, principal),
    };
  }
  const hasSeparatedVersions =
    Object.hasOwn(body, 'observedOpenclawVersion') ||
    Object.hasOwn(body, 'chartOpenclawVersion') ||
    Object.hasOwn(body, 'openclawVersionSource');
  const cleanStr = (v) => {
    if (typeof v !== 'string') return '';
    const trimmed = v.trim();
    if (!trimmed || trimmed.length > 128 || /[\0\r\n]/.test(trimmed)) return '';
    return trimmed;
  };
  let openclawVersion;
  if (hasSeparatedVersions) {
    // Separate observed runtime vs chart declaration (#2583): never substitute chartOpenclawVersion
    // when observedOpenclawVersion is missing or empty.
    const observedOpenclawVersion = cleanStr(body.observedOpenclawVersion) || 'unknown';
    const chartOpenclawVersion = cleanStr(body.chartOpenclawVersion);
    const openclawVersionSource =
      cleanStr(body.openclawVersionSource) ||
      (observedOpenclawVersion === 'unknown' ? 'unknown' : 'observed');
    openclawVersion = observedOpenclawVersion;
    body = {
      ...body,
      openclawVersion,
      observedOpenclawVersion,
      chartOpenclawVersion,
      openclawVersionSource,
    };
  } else {
    // Legacy sidecar payload (pre-#2583): preserve openclawVersion as-is for backward compatibility.
    openclawVersion = String(body.openclawVersion || '');
  }
  return {
    health,
    drift: typeof body.drift === 'boolean' ? body.drift : null,
    hashes,
    packVersion: String(body.packVersion || ''),
    openclawVersion,
    body,
  };
}

export function validateExpectedInput(body) {
  const hashes = body.hashes;
  if (
    !hashes ||
    typeof hashes !== 'object' ||
    Array.isArray(hashes) ||
    !Object.keys(hashes).length
  ) {
    throw new HttpError(400, 'hashes object required');
  }
  for (const [k, v] of Object.entries(hashes)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(k) || !/^[0-9a-f]{64}$/.test(String(v))) {
      throw new HttpError(400, `hashes.${k} must be a sha256 hex digest`);
    }
  }
  return { hashes };
}

/** Server-side drift: any expected layer whose reported hash differs or is missing. */
export function evaluateDrift(expected, reported) {
  if (!expected) return { drift: null, mismatched: [] };
  const mismatched = Object.entries(expected)
    .filter(([layer, hash]) => reported[layer] !== hash)
    .map(([layer]) => layer);
  return { drift: mismatched.length > 0, mismatched };
}

export class Telemetry {
  constructor({ pool, audit }) {
    this.pool = pool;
    this.audit = audit;
  }

  async getExpected(slug) {
    const { rows } = await this.pool.query(
      `SELECT hashes, set_by AS "setBy", updated_at AS "updatedAt" FROM expected_hashes WHERE slug = $1`,
      [slug],
    );
    return rows[0] || null;
  }

  async setExpected(slug, input, principal) {
    await this.pool.query(
      `INSERT INTO expected_hashes (slug, hashes, set_by, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (slug) DO UPDATE SET hashes = EXCLUDED.hashes, set_by = EXCLUDED.set_by, updated_at = now()`,
      [slug, JSON.stringify(input.hashes), principal.kind],
    );
    await this.audit.append({
      slug,
      event: 'telemetry.expected-hashes.set',
      actor: principal.kind,
      data: { layers: Object.keys(input.hashes) },
    });
    return this.getExpected(slug);
  }

  async report(slug, input, principal) {
    const expected = await this.getExpected(slug);
    const evaluated = evaluateDrift(expected?.hashes, input.hashes);
    const drift = input.drift === true || evaluated.drift === true;
    const { rows: prev } = await this.pool.query(
      `SELECT drift FROM telemetry WHERE slug = $1 ORDER BY reported_at DESC LIMIT 1`,
      [slug],
    );
    await this.pool.query(
      `INSERT INTO telemetry (slug, health, drift, hashes, pack_version, openclaw_version, body)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        slug,
        input.health,
        drift,
        JSON.stringify(input.hashes),
        input.packVersion,
        input.openclawVersion,
        JSON.stringify(input.body),
      ],
    );
    // Drift transitions are audit events (PRD 18: "drift report ... every policy event").
    const was = prev[0]?.drift ?? null;
    if (drift && was !== true) {
      await this.audit.append({
        slug,
        event: 'telemetry.drift.detected',
        actor: principal.kind === 'hub' ? 'hub' : `sidecar:${slug}`,
        data: {
          mismatched: evaluated.mismatched,
          sidecarReported: input.drift === true,
          hashes: input.hashes,
        },
      });
    } else if (!drift && was === true) {
      await this.audit.append({
        slug,
        event: 'telemetry.drift.cleared',
        actor: `sidecar:${slug}`,
        data: {},
      });
    }
    return { drift, mismatched: evaluated.mismatched, expectedSet: Boolean(expected) };
  }

  /**
   * Template catalog from the newest telemetry row of this spoke, re-validated on read.
   * `unreported` when no row carries one (an older sidecar or a pack without templates key).
   */
  async templateCatalog(slug) {
    const { rows } = await this.pool.query(
      `SELECT reported_at AS "reportedAt", body->'specialistTemplates' AS catalog
       FROM telemetry WHERE slug = $1 ORDER BY reported_at DESC LIMIT 1`,
      [slug],
    );
    const row = rows[0];
    const catalog = sanitizeTemplateCatalog(row?.catalog ?? null);
    const at =
      row?.reportedAt instanceof Date ? row.reportedAt.toISOString() : row?.reportedAt || null;
    return { ...catalog, reportedAt: at };
  }

  async latest(slug, { history = 20 } = {}) {
    const { rows } = await this.pool.query(
      `SELECT id, reported_at AS "reportedAt", health, drift, hashes, pack_version AS "packVersion",
              openclaw_version AS "openclawVersion", body
       FROM telemetry WHERE slug = $1 ORDER BY reported_at DESC LIMIT $2`,
      [slug, Math.min(Math.max(history, 1), 500)],
    );
    const decorated = rows.map(decorateTelemetryRow);
    return {
      latest: decorated[0] || null,
      history: decorated,
      expected: await this.getExpected(slug),
    };
  }
}

function decorateTelemetryRow(row) {
  if (!row || typeof row !== 'object') return row;
  const body = row.body && typeof row.body === 'object' ? row.body : {};
  const observedRaw =
    typeof body.observedOpenclawVersion === 'string' ? body.observedOpenclawVersion.trim() : '';
  const chartRaw =
    typeof body.chartOpenclawVersion === 'string' ? body.chartOpenclawVersion.trim() : '';
  const sourceRaw =
    typeof body.openclawVersionSource === 'string' ? body.openclawVersionSource.trim() : '';
  const hasSeparated =
    Object.hasOwn(body, 'observedOpenclawVersion') ||
    Object.hasOwn(body, 'chartOpenclawVersion') ||
    Object.hasOwn(body, 'openclawVersionSource');
  if (!hasSeparated) return row;
  const observedOpenclawVersion = observedRaw || 'unknown';
  const openclawVersionSource =
    sourceRaw || (observedOpenclawVersion === 'unknown' ? 'unknown' : 'observed');
  return {
    ...row,
    openclawVersion: observedOpenclawVersion,
    observedOpenclawVersion,
    chartOpenclawVersion: chartRaw || null,
    openclawVersionSource,
  };
}
