// `tenants` read model (PRD 12.1): the fleet repo is the source of truth; this
// table is seeded from the roster mounted by the chart (roster.yaml rendered
// from hub values) and may be upserted by the hub (POST /api/tenants) when a
// fleet snapshot is pushed at bootstrap.

import { readFileSync, statSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { PERSONA_RE } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { rosterFromRegistration } from './hub-registration.js';

function normalizePersonaList(items) {
  const seen = new Set();
  const out = [];
  for (const raw of items) {
    const p = String(raw || '')
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim()
      .toLowerCase();
    if (p && PERSONA_RE.test(p) && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

/**
 * Validate and normalize a spoke Pulse origin URL (`https://host[:port]`, no credentials/query/fragment).
 * Fails closed to `''` unless `throwOnInvalid` is true.
 */
export function sanitizePulseUrl(raw, { throwOnInvalid = false } = {}) {
  if (raw == null || raw === '') return '';
  const trimmed = String(raw).trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || !u.hostname) {
      if (throwOnInvalid) throw new HttpError(400, 'pulseUrl must be an https origin');
      return '';
    }
    return u.origin;
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (throwOnInvalid) throw new HttpError(400, 'pulseUrl must be an https origin');
    return '';
  }
}

/** True when `principal` is authorized to read spoke Pulse URLs (hub-admins, hub token, or hub agents). */
export function canReadPulseUrl(principal) {
  if (!principal) return false;
  if (principal.kind === 'hub' || principal.kind === 'hub-agent') return true;
  if (principal.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub') {
    return true;
  }
  if (
    principal.kind === 'assistant' &&
    principal.tier === 'restricted' &&
    principal.binding === 'hub'
  ) {
    return true;
  }
  return false;
}

/** Shape one tenant row's pulseUrl/pulseEnabled for the caller principal. */
export function shapeTenantPulseFields(tenant, principal, hubSlug = 'hub') {
  if (!tenant || typeof tenant !== 'object') return tenant;
  const out = { ...tenant };
  if (!canReadPulseUrl(principal)) {
    delete out.pulseUrl;
    delete out.pulseEnabled;
    return out;
  }
  const pulseEnabled = typeof tenant.pulseEnabled === 'boolean' ? tenant.pulseEnabled : null;
  const disabled = tenant.slug === hubSlug || tenant.profile === 'hub' || pulseEnabled === false;
  out.pulseEnabled = pulseEnabled;
  out.pulseUrl = disabled ? null : sanitizePulseUrl(tenant.pulseUrl) || null;
  return out;
}

const ROSTER_SCALAR_KEYS = Object.freeze([
  'slug',
  'profile',
  'displayName',
  'packName',
  'packVersion',
  'namespace',
  'status',
  'policySet',
]);

function normalizeRosterEntry(item) {
  const current = {};
  for (const key of ROSTER_SCALAR_KEYS) {
    if (!Object.hasOwn(item, key)) continue;
    const val = item[key];
    if (val == null || typeof val === 'object') continue;
    current[key] = String(val);
  }
  if (Object.hasOwn(item, 'personas')) {
    const val = item.personas;
    if (Array.isArray(val)) {
      current.personas = normalizePersonaList(val);
    } else if (typeof val === 'string') {
      current.personas = val.trim() ? normalizePersonaList(val.split(',')) : [];
    } else {
      current.personas = [];
    }
  }
  if (Object.hasOwn(item, 'pulseUrl')) {
    const val = item.pulseUrl;
    current.pulseUrl = val == null ? '' : sanitizePulseUrl(String(val));
  }
  if (Object.hasOwn(item, 'pulseEnabled')) {
    const val = item.pulseEnabled;
    if (typeof val === 'boolean') {
      current.pulseEnabled = val;
    } else if (val != null) {
      const lower = String(val).trim().toLowerCase();
      current.pulseEnabled = lower === 'true' ? true : lower === 'false' ? false : null;
    }
  }
  if (Array.isArray(item.agents) && item.agents.length > 0) {
    try {
      const roster = rosterFromRegistration({ agents: item.agents });
      if (roster.length > 0) current.agents = roster;
    } catch {
      /* ignore malformed agents blocks so unrelated roster entries still load */
    }
  }
  return current;
}

/**
 * Parse the minimal roster document. Accepts either
 *   tenants: [{slug, profile, displayName, namespace?, personas?, agents?, pack: {name, version}}]
 * or a flat list of slugs under `order:` (fleet roster.yaml shape).
 */
export function parseRoster(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  let doc;
  try {
    doc = parseYaml(text);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return [];
  const tenants = new Map();
  if (Array.isArray(doc.order)) {
    for (const raw of doc.order) {
      const slug = typeof raw === 'string' ? raw.trim() : '';
      if (/^[a-z0-9-]+$/.test(slug) && !tenants.has(slug)) {
        tenants.set(slug, { slug });
      }
    }
  }
  if (Array.isArray(doc.tenants)) {
    for (const item of doc.tenants) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const current = normalizeRosterEntry(item);
      if (current.slug) tenants.set(current.slug, current);
    }
  }
  return [...tenants.values()].filter((t) => SLUG_RE.test(t.slug || ''));
}

// Kubernetes namespace name (DNS label): the optional per-tenant override.
export const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

export const TELEMETRY_OPT_IN_LEVELS = Object.freeze(['off', 'config', 'logs', 'handoff']);
const TELEMETRY_RANK = Object.freeze({ off: 0, config: 1, logs: 2, handoff: 3 });

/** Validate and normalize a spoke telemetry opt-in level (`off` | `config` | `logs` | `handoff`). */
export function validateTelemetryOptIn(raw) {
  const level = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!TELEMETRY_OPT_IN_LEVELS.includes(level)) {
    throw new HttpError(400, `telemetryOptIn must be one of ${TELEMETRY_OPT_IN_LEVELS.join(', ')}`);
  }
  return level;
}

/** True when a spoke's opt-in level satisfies the required observer access level. */
export function telemetryOptInAllows(level, required = 'config') {
  const cur = TELEMETRY_RANK[String(level || 'off').toLowerCase()] ?? 0;
  const req = TELEMETRY_RANK[String(required || 'config').toLowerCase()] ?? 1;
  return cur >= req;
}

export function validateTenantInput(body) {
  if (!SLUG_RE.test(body.slug || '')) throw new HttpError(400, 'invalid slug');
  const profile = body.profile || 'standard';
  if (!['lite', 'standard', 'regulated'].includes(profile))
    throw new HttpError(400, 'invalid profile');
  const namespace = body.namespace == null ? '' : String(body.namespace).trim();
  if (namespace && (namespace.length > 63 || !NAMESPACE_RE.test(namespace)))
    throw new HttpError(400, 'invalid namespace (DNS label, <= 63 chars)');
  const pulseEnabled = typeof body.pulseEnabled === 'boolean' ? body.pulseEnabled : null;
  const hasPulseUrl = Object.hasOwn(body, 'pulseUrl') && body.pulseUrl !== undefined;
  const pulseUrl =
    pulseEnabled === false
      ? ''
      : hasPulseUrl
        ? sanitizePulseUrl(body.pulseUrl, { throwOnInvalid: true })
        : null;
  return {
    slug: body.slug,
    // Empty = <TENANT_NAMESPACE_PREFIX><slug>; the hub tenant sets `hub`.
    namespace,
    profile,
    displayName: String(body.displayName || ''),
    packName: String(body.packName || body.pack?.name || ''),
    packVersion: String(body.packVersion || body.pack?.version || ''),
    status: String(body.status || 'active'),
    policySet: String(body.policySet || 'default'),
    budgets: typeof body.budgets === 'object' && body.budgets ? body.budgets : {},
    pulseUrl,
    pulseEnabled,
  };
}

function rosterStatStamp(st) {
  return `${st.mtimeMs}:${st.ino}:${st.size}`;
}

export class Tenants {
  constructor(pool) {
    this.pool = pool;
    this.rosterPath = '';
    this._rosterStamp = '';
    this._rosterPersonas = new Map();
    this._rosterAgents = new Map();
  }

  #recordRoster(parsed) {
    if (!parsed.length) return;
    const nextPersonas = new Map();
    const nextAgents = new Map();
    for (const t of parsed) {
      nextPersonas.set(t.slug, Array.isArray(t.personas) ? [...t.personas] : []);
      nextAgents.set(t.slug, Array.isArray(t.agents) ? structuredClone(t.agents) : []);
    }
    this._rosterPersonas = nextPersonas;
    this._rosterAgents = nextAgents;
  }

  #reloadRosterIfChanged() {
    if (!this.rosterPath) return;
    try {
      const stamp = rosterStatStamp(statSync(this.rosterPath));
      if (stamp !== this._rosterStamp) {
        const parsed = parseRoster(readFileSync(this.rosterPath, 'utf8'));
        if (parsed.length) {
          this.#recordRoster(parsed);
          this._rosterStamp = stamp;
        }
      }
    } catch {
      /* keep last-known roster entries on transient mount swap errors */
    }
  }

  /** Fleet pack personas seeded from roster.yaml for this slug (reloaded when roster.yaml mtime/ino/size changes). */
  personasFor(slug) {
    this.#reloadRosterIfChanged();
    return [...(this._rosterPersonas.get(slug) || [])];
  }

  /** Core agent roster entries seeded from roster.yaml for this slug (reloaded when roster.yaml changes). */
  rosterFor(slug) {
    this.#reloadRosterIfChanged();
    return structuredClone(this._rosterAgents.get(slug) || []);
  }

  async upsert(t, source = 'api') {
    const pulseEnabled = typeof t.pulseEnabled === 'boolean' ? t.pulseEnabled : null;
    const pulseUrlParam =
      pulseEnabled === false ? '' : typeof t.pulseUrl === 'string' ? t.pulseUrl : null;
    await this.pool.query(
      `INSERT INTO tenants (slug, profile, display_name, pack_name, pack_version, status, policy_set, budgets, source, namespace, pulse_url, pulse_enabled, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11, ''),$12, now())
       ON CONFLICT (slug) DO UPDATE SET profile = EXCLUDED.profile, display_name = EXCLUDED.display_name,
         pack_name = EXCLUDED.pack_name, pack_version = EXCLUDED.pack_version, status = EXCLUDED.status,
         policy_set = EXCLUDED.policy_set, budgets = EXCLUDED.budgets, source = EXCLUDED.source,
         namespace = EXCLUDED.namespace,
         pulse_url = CASE
           WHEN $12 IS FALSE THEN ''
           WHEN $11 IS NULL THEN tenants.pulse_url
           ELSE $11
         END,
         pulse_enabled = COALESCE(EXCLUDED.pulse_enabled, tenants.pulse_enabled),
         updated_at = now()`,
      [
        t.slug,
        t.profile,
        t.displayName,
        t.packName,
        t.packVersion,
        t.status,
        t.policySet,
        JSON.stringify(t.budgets),
        source,
        t.namespace || '',
        pulseUrlParam,
        pulseEnabled,
      ],
    );
  }

  async seedFromRoster(path) {
    if (!path) return 0;
    let text;
    let stamp = '';
    try {
      stamp = rosterStatStamp(statSync(path));
      text = readFileSync(path, 'utf8');
    } catch {
      return 0;
    }
    const parsed = parseRoster(text);
    this.rosterPath = path;
    if (parsed.length) {
      this.#recordRoster(parsed);
      this._rosterStamp = stamp;
    }
    for (const t of parsed) await this.upsert(validateTenantInput(t), 'roster');
    // A tenant removed from the roster (decommissioned in the fleet) is retired, not deleted: its audit, request
    // and spend history stay readable by slug, but list() stops returning it. Only roster-sourced rows, and never
    // on an empty parse (an unreadable roster must not retire the fleet). Re-adding the slug reactivates it.
    if (parsed.length) {
      await this.pool.query(
        `UPDATE tenants SET status = 'decommissioned', updated_at = now()
          WHERE source = 'roster' AND status <> 'decommissioned' AND NOT (slug = ANY($1::text[]))`,
        [parsed.map((t) => t.slug)],
      );
    }
    return parsed.length;
  }

  /** Live tenants; decommissioned ones only with includeRetired (get() still finds them by slug). */
  async list({ includeRetired = false } = {}) {
    const { rows } = await this.pool.query(
      `SELECT slug, profile, display_name AS "displayName", pack_name AS "packName", pack_version AS "packVersion",
              status, policy_set AS "policySet", budgets, source, namespace,
              pulse_url AS "pulseUrl", pulse_enabled AS "pulseEnabled",
              telemetry_opt_in AS "telemetryOptIn",
              telemetry_opt_in_updated_at AS "telemetryOptInUpdatedAt",
              telemetry_opt_in_updated_by AS "telemetryOptInUpdatedBy",
              updated_at AS "updatedAt" FROM tenants
        ${includeRetired ? '' : "WHERE status <> 'decommissioned'"} ORDER BY slug`,
    );
    return rows;
  }

  async get(slug) {
    const { rows } = await this.pool.query(
      `SELECT slug, profile, display_name AS "displayName", pack_name AS "packName", pack_version AS "packVersion",
              status, policy_set AS "policySet", budgets, source, namespace,
              pulse_url AS "pulseUrl", pulse_enabled AS "pulseEnabled",
              telemetry_opt_in AS "telemetryOptIn",
              telemetry_opt_in_updated_at AS "telemetryOptInUpdatedAt",
              telemetry_opt_in_updated_by AS "telemetryOptInUpdatedBy",
              updated_at AS "updatedAt" FROM tenants WHERE slug = $1`,
      [slug],
    );
    return rows[0] || null;
  }

  async setTelemetryOptIn(slug, level, actor = '') {
    const clean = validateTelemetryOptIn(level);
    const { rows } = await this.pool.query(
      `UPDATE tenants
          SET telemetry_opt_in = $2,
              telemetry_opt_in_updated_at = now(),
              telemetry_opt_in_updated_by = $3,
              updated_at = now()
        WHERE slug = $1
        RETURNING slug,
                  telemetry_opt_in AS "telemetryOptIn",
                  telemetry_opt_in_updated_at AS "telemetryOptInUpdatedAt",
                  telemetry_opt_in_updated_by AS "telemetryOptInUpdatedBy"`,
      [slug, clean, String(actor || '').slice(0, 160)],
    );
    if (!rows[0]) throw new HttpError(404, 'unknown tenant');
    return rows[0];
  }

  async mustExist(slug) {
    if (!SLUG_RE.test(slug)) throw new HttpError(400, 'invalid slug');
    const t = await this.get(slug);
    if (!t) throw new HttpError(404, 'unknown tenant');
    return t;
  }
}
