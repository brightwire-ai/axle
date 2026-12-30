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

function parseAgentsBlock(lines) {
  if (!lines.length) return null;
  let minIndent = Infinity;
  for (const line of lines) {
    if (!line.trim()) continue;
    const indent = line.match(/^ */)[0].length;
    if (indent < minIndent) minIndent = indent;
  }
  if (!Number.isFinite(minIndent)) return null;
  const dedented = lines.map((line) => (line.trim() ? line.slice(minIndent) : '')).join('\n');
  try {
    const parsed = parseYaml(dedented);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const roster = rosterFromRegistration({ agents: parsed });
    return roster.length > 0 ? roster : null;
  } catch {
    /* ignore malformed agents blocks so this and all other tenants still load */
    return null;
  }
}

function assignRosterField(current, key, rawVal) {
  if (key === 'personas') {
    const val = rawVal.trim();
    if (!val) {
      current.personas = [];
      return 'personas';
    }
    if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      current.personas = inner ? normalizePersonaList(inner.split(',')) : [];
      return null;
    }
    current.personas = normalizePersonaList(val.replace(/^["']|["']$/g, '').split(','));
    return null;
  }
  if (key === 'agents') {
    const val = rawVal.trim();
    if (!val) return 'agents';
    const roster = parseAgentsBlock([val]);
    if (roster) current.agents = roster;
    return null;
  }
  if (!rawVal.trim()) {
    // Track any other block-list or nested key so indented items/keys do not clobber `current`.
    return key;
  }
  const clean = rawVal.replace(/^["']|["']$/g, '');
  if (key === 'pulseUrl') {
    current.pulseUrl = sanitizePulseUrl(clean);
    return null;
  }
  if (key === 'pulseEnabled') {
    const lower = clean.trim().toLowerCase();
    current.pulseEnabled = lower === 'true' ? true : lower === 'false' ? false : null;
    return null;
  }
  current[key] = clean;
  return null;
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

/**
 * Parse the minimal roster document. Accepts either
 *   tenants: [{slug, profile, displayName, namespace?, personas?, agents?, pack: {name, version}}]
 * or a flat list of slugs under `order:` (fleet roster.yaml shape).
 * Preserves the line-based parser so malformed YAML in one entry (or non-strict scalars)
 * never drops unrelated tenants; only nested `agents:` sub-blocks are parsed with `yaml`.
 */
export function parseRoster(text) {
  const tenants = new Map();
  let section = null;
  let current = null;
  let tenantIndent = null;
  let listField = null;
  let nestedIndent = null;
  let agentLines = [];

  const flushAgents = () => {
    if (current && agentLines.length > 0) {
      const roster = parseAgentsBlock(agentLines);
      if (roster) current.agents = roster;
    }
    agentLines = [];
  };

  for (const raw of String(text || '').split(/\r?\n/)) {
    if (listField === 'agents' && current && nestedIndent !== null) {
      if (!raw.trim()) continue;
      const rawIndent = raw.match(/^ */)[0].length;
      const trimmed = raw.trimStart();
      if (trimmed.startsWith('#')) {
        if (rawIndent > nestedIndent) continue;
      } else {
        const sameIndentSeq =
          rawIndent === nestedIndent &&
          trimmed.startsWith('- ') &&
          tenantIndent !== null &&
          nestedIndent > tenantIndent;
        if (rawIndent > nestedIndent || sameIndentSeq) {
          agentLines.push(raw);
          continue;
        }
      }
      flushAgents();
      listField = null;
      nestedIndent = null;
    }

    const line = raw.replace(/#.*$/, '').trimEnd();
    if (!line.trim()) continue;
    const top = /^(\w+):\s*(.*)$/.exec(line);
    if (top && !line.startsWith(' ') && !line.startsWith('-')) {
      flushAgents();
      section = top[1];
      current = null;
      tenantIndent = null;
      listField = null;
      nestedIndent = null;
      continue;
    }
    const item = /^(\s*)-\s*(.*)$/.exec(line);
    if (item) {
      const indent = item[1].length;
      const rest = item[2].trim();
      if (section === 'order' && /^[a-z0-9-]+$/.test(rest)) {
        flushAgents();
        if (!tenants.has(rest)) tenants.set(rest, { slug: rest });
        current = null;
        tenantIndent = null;
        listField = null;
        nestedIndent = null;
      } else if (
        section === 'tenants' &&
        current &&
        tenantIndent !== null &&
        indent > tenantIndent
      ) {
        if (listField === 'personas') {
          const cleaned = normalizePersonaList([rest]);
          for (const p of cleaned) {
            if (!current.personas.includes(p)) current.personas.push(p);
          }
        }
        // Any other nested block list item under a tenant entry is ignored without starting a new tenant.
      } else if (section === 'tenants') {
        flushAgents();
        current = {};
        tenantIndent = indent;
        listField = null;
        nestedIndent = null;
        const kv = /^(\w+):\s*(.*)$/.exec(rest);
        if (kv) {
          listField = assignRosterField(current, kv[1], kv[2]);
          if (listField) {
            const dashIdx = line.indexOf('-');
            nestedIndent = line.indexOf(kv[1], dashIdx + 1);
          }
        }
        if (current.slug) tenants.set(current.slug, current);
      }
      continue;
    }
    const kv = /^(\s+)(\w+):\s*(.*)$/.exec(line);
    if (kv && current) {
      const keyIndent = kv[1].length;
      if (listField && nestedIndent !== null && keyIndent > nestedIndent) {
        // Ignore nested map keys inside an unparsed block field so they cannot clobber tenant fields.
        continue;
      }
      listField = assignRosterField(current, kv[2], kv[3]);
      nestedIndent = listField ? keyIndent : null;
      if (current.slug) tenants.set(current.slug, current);
    }
  }
  flushAgents();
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
  }

  #recordRosterPersonas(parsed) {
    if (!parsed.length) return;
    const next = new Map();
    for (const t of parsed) {
      next.set(t.slug, Array.isArray(t.personas) ? [...t.personas] : []);
    }
    this._rosterPersonas = next;
  }

  /** Fleet pack personas seeded from roster.yaml for this slug (reloaded when roster.yaml mtime/ino/size changes). */
  personasFor(slug) {
    if (this.rosterPath) {
      try {
        const stamp = rosterStatStamp(statSync(this.rosterPath));
        if (stamp !== this._rosterStamp) {
          const parsed = parseRoster(readFileSync(this.rosterPath, 'utf8'));
          if (parsed.length) {
            this.#recordRosterPersonas(parsed);
            this._rosterStamp = stamp;
          }
        }
      } catch {
        /* keep last-known roster personas on transient mount swap errors */
      }
    }
    return [...(this._rosterPersonas.get(slug) || [])];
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
      this.#recordRosterPersonas(parsed);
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
