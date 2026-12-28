// Governed self-service scheduled automations for hub and spoke personas (#2404).
//
// Policy-controlled, fail-closed route implementation for hub-agent and spoke personas to
// list, create, inspect, pause, resume, update, and remove their own scheduled jobs within
// tenant scope:
//   - Default-off (`AUTOMATIONS_SELF_SERVICE_ENABLED=false`). No job or access change occurs
//     until explicitly enabled by deployment policy.
//   - Strict tenant scoping: spoke tokens are bound to `principal.slug`; hub-agent tokens are
//     bound to the hub tenant (`principal.slug || hubSlug`). Cross-tenant calls fail closed (403).
//   - Strict ownership: `ownerPersona` is derived exclusively from the verified principal
//     (never from request bodies). Second personas in the same tenant are refused (`not_owner`).
//   - Gate preservation: reuses declaration-time cron validation (`cleanCrons` rules) and enforces
//     spending/budget caps, send/delete approval gates (approver + cap + unexpired ISO-8601
//     expiresAt, refusing self-approval), destructive-action policy gates, and minimum intervals.
//   - Duplicate scheduling protection: rejects duplicate names, duplicate normalized
//     (schedule, tz, message) fingerprints, and duplicate idempotency keys with 409.
//   - Non-mutating previews (`dryRun: true` / `preview: true` / `?preview=true`): evaluates
//     validation, policy gates, spending caps, and duplicate detection with zero DB writes.
//   - Audit attribution: every mutation and denial appends a structured record with verified
//     actor, persona, tenant, action, job id, and outcome.

import { createHash, randomUUID } from 'node:crypto';
import { actorOf, PERSONA_RE } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';
import { CRON_SIDE_EFFECT_CLASSES, cleanCrons, DEFAULT_SPEND_CAP_USD } from './specialists.js';

export const AUTOMATION_STATUSES = Object.freeze(['active', 'paused', 'removed']);
export const AUTOMATION_DEFAULTS = Object.freeze({
  maxJobsPerPersona: 5,
  maxJobsPerTenant: 25,
  maxEstimatedMonthlyUsd: DEFAULT_SPEND_CAP_USD,
  minIntervalSeconds: 300,
});

export const DENIAL_REASONS = Object.freeze({
  AUTOMATIONS_DISABLED: 'automations_disabled',
  TENANT_NOT_ENABLED: 'tenant_not_enabled',
  CROSS_TENANT_DENIED: 'cross_tenant_denied',
  PRINCIPAL_NOT_PERMITTED: 'principal_not_permitted',
  PERSONA_IDENTITY_REQUIRED: 'persona_identity_required',
  NOT_OWNER: 'not_owner',
  OWNER_OVERRIDE_DENIED: 'owner_override_denied',
  READ_ONLY_PRINCIPAL: 'read_only_principal',
  ADMIN_OVERRIDE_REASON_REQUIRED: 'admin_override_reason_required',
  APPROVAL_REQUIRED: 'approval_required',
  SELF_APPROVAL_DENIED: 'self_approval_denied',
  APPROVAL_EXPIRED: 'approval_expired',
  DESTRUCTIVE_ACTION_GATE: 'destructive_action_gate',
  SPEND_GATE_EXCEEDED: 'spend_gate_exceeded',
  SCHEDULE_INTERVAL_TOO_FREQUENT: 'schedule_interval_too_frequent',
  PERSONA_JOB_LIMIT_REACHED: 'persona_job_limit_reached',
  TENANT_JOB_LIMIT_REACHED: 'tenant_job_limit_reached',
  DUPLICATE_SCHEDULE: 'duplicate_schedule',
});

const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const TOOL_NAME_RE = /^[a-zA-Z0-9._:/-]{1,128}$/;
const APPROVER_IDENTITY_RE = /^[A-Za-z0-9._:@+-]{1,128}$/;
const AGENT_APPROVER_PREFIX_RE =
  /^(hub-agent|tenant|runner|assistant|service-account|module|mcp-github|observer):/i;
const SEND_WORD_RE = /(?:^|[^a-z])send(?:[^a-z]|$)/;
const DELETE_WORD_RE = /(?:^|[^a-z])delete(?:[^a-z]|$)/;
const EVERY_RE = /^([1-9][0-9]*)(m|h|d)$/;
const DESCRIPTION_MAX = 240;
const TOOLS_MAX = 25;
const SIDE_EFFECT_RANK = Object.freeze({
  read: 0,
  internal_write: 1,
  send: 2,
  delete: 3,
});

function splitCamelToSpaces(s) {
  return String(s || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
}

/**
 * Mirror governed-gateway's send/delete tool classification (guards.ts) so declared tools
 * cannot downgrade a scheduled automation below `send` or `delete`.
 */
export function classifyToolSideEffect(toolName) {
  const normalized = splitCamelToSpaces(toolName);
  if (DELETE_WORD_RE.test(normalized)) return 'delete';
  if (SEND_WORD_RE.test(normalized)) return 'send';
  return null;
}

/** Canonical normalized schedule + timezone + task fingerprint for duplicate detection. */
export function scheduleFingerprint({ cron, every, tz = 'UTC', message }) {
  const canonicalSchedule = cron
    ? `cron:${String(cron).trim().replace(/\s+/g, ' ')}`
    : `every:${String(every).trim().toLowerCase()}`;
  const canonicalTz = String(tz || 'UTC').trim();
  const canonicalMessage = String(message || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
  return createHash('sha256')
    .update(JSON.stringify([canonicalSchedule, canonicalTz, canonicalMessage]))
    .digest('hex');
}

function expandCronField(field, min, max) {
  const values = new Set();
  for (const part of String(field).split(',')) {
    if (!part) return null;
    const [rangePart, stepPart, extra] = part.split('/');
    if (extra !== undefined) return null;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^[1-9][0-9]*$/.test(stepPart)) return null;
      step = Number.parseInt(stepPart, 10);
    }
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) return null;
      start = Number.parseInt(bounds[0], 10);
      end = Number.parseInt(bounds[1], 10);
      if (start < min || end > max || start > end) return null;
    } else if (/^\d+$/.test(rangePart)) {
      start = Number.parseInt(rangePart, 10);
      if (start < min || start > max) return null;
      end = stepPart !== undefined ? max : start;
    } else {
      return null;
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values.size ? [...values].sort((a, b) => a - b) : null;
}

function minCyclicGap(sortedValues, period) {
  if (!sortedValues || sortedValues.length === 0) return null;
  if (sortedValues.length === 1) return period;
  let best = period;
  for (let i = 1; i < sortedValues.length; i += 1) {
    best = Math.min(best, sortedValues[i] - sortedValues[i - 1]);
  }
  const wrap = period - sortedValues[sortedValues.length - 1] + sortedValues[0];
  return Math.min(best, wrap);
}

/**
 * Estimate minimum interval in seconds between consecutive runs of a cron or every schedule.
 * Returns null if the cron field bounds are out of range.
 */
export function estimateMinIntervalSeconds({ cron, every }) {
  if (every) {
    const m = EVERY_RE.exec(String(every).trim());
    if (!m) return null;
    const count = Number.parseInt(m[1], 10);
    const unitSeconds = m[2] === 'm' ? 60 : m[2] === 'h' ? 3600 : 86400;
    return count * unitSeconds;
  }
  const fields = String(cron || '')
    .trim()
    .split(/\s+/);
  if (fields.length !== 5) return null;
  const minutes = expandCronField(fields[0], 0, 59);
  const hours = expandCronField(fields[1], 0, 23);
  const dom = expandCronField(fields[2], 1, 31);
  const month = expandCronField(fields[3], 1, 12);
  const dow = expandCronField(fields[4], 0, 7);
  if (!minutes || !hours || !dom || !month || !dow) return null;

  if (minutes.length > 1) {
    return minCyclicGap(minutes, 60) * 60;
  }
  if (hours.length > 1) {
    return minCyclicGap(hours, 24) * 3600;
  }
  if (hours.length === 1) {
    return 86400;
  }
  return 3600;
}

function parseJsonField(val, fallback) {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== 'string') return val;
  try {
    return JSON.parse(val);
  } catch {
    return fallback;
  }
}

function normalizeRow(row) {
  if (!row) return null;
  const scheduleKind = String(row.schedule_kind ?? row.scheduleKind);
  const cron = row.cron_expr ?? row.cron ?? null;
  const every = row.every_expr ?? row.every ?? null;
  const approver = row.approver ?? null;
  const capRaw = row.action_cap ?? row.cap;
  const cap = capRaw === undefined || capRaw === null ? null : Number(capRaw);
  const expiresRaw = row.expires_at ?? row.expiresAt;
  const expiresAt = expiresRaw ? new Date(expiresRaw).toISOString() : null;
  const pausedRaw = row.paused_at ?? row.pausedAt;
  const removedRaw = row.removed_at ?? row.removedAt;
  return {
    id: String(row.id),
    slug: String(row.slug),
    ownerKind: String(row.owner_kind ?? row.ownerKind),
    ownerPersona: String(row.owner_persona ?? row.ownerPersona),
    ownerActor: String(row.owner_actor ?? row.ownerActor),
    name: String(row.name),
    status: String(row.status),
    scheduleKind,
    ...(cron ? { cron: String(cron) } : {}),
    ...(every ? { every: String(every) } : {}),
    tz: String(row.tz || 'UTC'),
    message: String(row.message),
    timeoutSeconds: Number(row.timeout_seconds ?? row.timeoutSeconds ?? 300),
    sideEffectClass: String(row.side_effect_class ?? row.sideEffectClass ?? 'read'),
    ...(approver ? { approver: String(approver) } : {}),
    ...(cap !== null ? { cap } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    estimatedMonthlyUsd: Number(row.estimated_monthly_usd ?? row.estimatedMonthlyUsd ?? 0),
    scheduleFingerprint: String(row.schedule_fingerprint ?? row.scheduleFingerprint),
    ...(row.idempotency_key || row.idempotencyKey
      ? { idempotencyKey: String(row.idempotency_key ?? row.idempotencyKey) }
      : {}),
    description: String(row.description ?? ''),
    createdBy: String(row.created_by ?? row.createdBy ?? ''),
    updatedBy: String(row.updated_by ?? row.updatedBy ?? ''),
    createdAt: new Date(row.created_at ?? row.createdAt).toISOString(),
    updatedAt: new Date(row.updated_at ?? row.updatedAt).toISOString(),
    pausedAt: pausedRaw ? new Date(pausedRaw).toISOString() : null,
    removedAt: removedRaw ? new Date(removedRaw).toISOString() : null,
    removedBy: row.removed_by ?? row.removedBy ?? null,
  };
}

export class MemoryAutomationStore {
  constructor() {
    this.rows = new Map();
  }

  async list({ slug, ownerPersona = null, includeRemoved = false }) {
    const out = [];
    for (const row of this.rows.values()) {
      if (row.slug !== slug) continue;
      if (ownerPersona && row.ownerPersona !== ownerPersona) continue;
      if (!includeRemoved && row.status === 'removed') continue;
      out.push({ ...row });
    }
    return out.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  async get(slug, id) {
    const row = this.rows.get(id);
    if (!row || row.slug !== slug) return null;
    return { ...row };
  }

  async usageSummary(slug, ownerPersona, { excludeId = null } = {}) {
    let personaCount = 0;
    let tenantCount = 0;
    let personaActiveUsd = 0;
    let tenantActiveUsd = 0;
    for (const row of this.rows.values()) {
      if (row.slug !== slug || row.status === 'removed') continue;
      if (excludeId && row.id === excludeId) continue;
      tenantCount += 1;
      if (row.status === 'active') tenantActiveUsd += Number(row.estimatedMonthlyUsd || 0);
      if (row.ownerPersona === ownerPersona) {
        personaCount += 1;
        if (row.status === 'active') personaActiveUsd += Number(row.estimatedMonthlyUsd || 0);
      }
    }
    return {
      personaCount,
      tenantCount,
      personaActiveUsd: Math.round(personaActiveUsd * 100) / 100,
      tenantActiveUsd: Math.round(tenantActiveUsd * 100) / 100,
    };
  }

  async findDuplicate({
    slug,
    ownerPersona,
    name,
    scheduleFingerprint: fp,
    idempotencyKey = '',
    excludeId = null,
  }) {
    for (const row of this.rows.values()) {
      if (row.slug !== slug || row.ownerPersona !== ownerPersona) continue;
      if (row.status === 'removed') continue;
      if (excludeId && row.id === excludeId) continue;
      if (idempotencyKey && row.idempotencyKey === idempotencyKey) {
        return { duplicateKind: 'idempotency_key', existingJobId: row.id };
      }
      if (name && row.name === name) {
        return { duplicateKind: 'name', existingJobId: row.id };
      }
      if (fp && row.scheduleFingerprint === fp) {
        return { duplicateKind: 'schedule_fingerprint', existingJobId: row.id };
      }
    }
    return null;
  }

  async insert(record) {
    const dup = await this.findDuplicate({
      slug: record.slug,
      ownerPersona: record.ownerPersona,
      name: record.name,
      scheduleFingerprint: record.scheduleFingerprint,
      idempotencyKey: record.idempotencyKey || '',
    });
    if (dup) {
      const err = new Error('duplicate automation');
      err.code = '23505';
      err.duplicate = dup;
      throw err;
    }
    this.rows.set(record.id, { ...record });
    return { ...record };
  }

  async update(record) {
    const dup = await this.findDuplicate({
      slug: record.slug,
      ownerPersona: record.ownerPersona,
      name: record.name,
      scheduleFingerprint: record.scheduleFingerprint,
      idempotencyKey: record.idempotencyKey || '',
      excludeId: record.id,
    });
    if (dup) {
      const err = new Error('duplicate automation');
      err.code = '23505';
      err.duplicate = dup;
      throw err;
    }
    this.rows.set(record.id, { ...record });
    return { ...record };
  }
}

export class PgAutomationStore {
  constructor(pool) {
    this.pool = pool;
  }

  async list({ slug, ownerPersona = null, includeRemoved = false }) {
    const args = [slug];
    let where = 'slug = $1';
    if (ownerPersona) {
      args.push(ownerPersona);
      where += ` AND owner_persona = $${args.length}`;
    }
    if (!includeRemoved) {
      where += ` AND status <> 'removed'`;
    }
    const { rows } = await this.pool.query(
      `SELECT id, slug, owner_kind, owner_persona, owner_actor, name, status, schedule_kind,
              cron_expr, every_expr, tz, message, timeout_seconds, side_effect_class,
              approver, action_cap, expires_at, estimated_monthly_usd, schedule_fingerprint,
              idempotency_key, description, created_by, updated_by, created_at, updated_at,
              paused_at, removed_at, removed_by
         FROM persona_automations
        WHERE ${where}
        ORDER BY created_at DESC, id DESC`,
      args,
    );
    return rows.map(normalizeRow);
  }

  async get(slug, id) {
    const { rows } = await this.pool.query(
      `SELECT id, slug, owner_kind, owner_persona, owner_actor, name, status, schedule_kind,
              cron_expr, every_expr, tz, message, timeout_seconds, side_effect_class,
              approver, action_cap, expires_at, estimated_monthly_usd, schedule_fingerprint,
              idempotency_key, description, created_by, updated_by, created_at, updated_at,
              paused_at, removed_at, removed_by
         FROM persona_automations
        WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    return rows[0] ? normalizeRow(rows[0]) : null;
  }

  async usageSummary(slug, ownerPersona, { excludeId = null } = {}) {
    const args = [slug, ownerPersona];
    let extra = '';
    if (excludeId) {
      args.push(excludeId);
      extra = ` AND id <> $3`;
    }
    const { rows } = await this.pool.query(
      `SELECT
         count(*)::int AS tenant_count,
         count(*) FILTER (WHERE owner_persona = $2)::int AS persona_count,
         coalesce(sum(estimated_monthly_usd) FILTER (WHERE status = 'active'), 0)::double precision AS tenant_active_usd,
         coalesce(sum(estimated_monthly_usd) FILTER (WHERE status = 'active' AND owner_persona = $2), 0)::double precision AS persona_active_usd
       FROM persona_automations
       WHERE slug = $1 AND status IN ('active', 'paused')${extra}`,
      args,
    );
    const r = rows[0] || {};
    return {
      personaCount: Number(r.persona_count || 0),
      tenantCount: Number(r.tenant_count || 0),
      personaActiveUsd: Math.round(Number(r.persona_active_usd || 0) * 100) / 100,
      tenantActiveUsd: Math.round(Number(r.tenant_active_usd || 0) * 100) / 100,
    };
  }

  async findDuplicate({
    slug,
    ownerPersona,
    name,
    scheduleFingerprint: fp,
    idempotencyKey = '',
    excludeId = null,
  }) {
    const args = [slug, ownerPersona, name || '', fp || '', idempotencyKey || ''];
    let extra = '';
    if (excludeId) {
      args.push(excludeId);
      extra = ` AND id <> $6`;
    }
    const { rows } = await this.pool.query(
      `SELECT id, name, schedule_fingerprint, idempotency_key
         FROM persona_automations
        WHERE slug = $1
          AND owner_persona = $2
          AND status IN ('active', 'paused')${extra}
          AND (
            ($5 <> '' AND idempotency_key = $5)
            OR name = $3
            OR schedule_fingerprint = $4
          )
        LIMIT 1`,
      args,
    );
    const hit = rows[0];
    if (!hit) return null;
    if (idempotencyKey && hit.idempotency_key === idempotencyKey) {
      return { duplicateKind: 'idempotency_key', existingJobId: hit.id };
    }
    if (hit.name === name) {
      return { duplicateKind: 'name', existingJobId: hit.id };
    }
    return { duplicateKind: 'schedule_fingerprint', existingJobId: hit.id };
  }

  async insert(record) {
    const { rows } = await this.pool.query(
      `INSERT INTO persona_automations (
         id, slug, owner_kind, owner_persona, owner_actor, name, status, schedule_kind,
         cron_expr, every_expr, tz, message, timeout_seconds, side_effect_class,
         approver, action_cap, expires_at, estimated_monthly_usd, schedule_fingerprint,
         idempotency_key, description, created_by, updated_by, created_at, updated_at,
         paused_at, removed_at, removed_by
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,
         $9,$10,$11,$12,$13,$14,
         $15,$16,$17,$18,$19,
         $20,$21,$22,$23,$24,$25,
         $26,$27,$28
       )
       RETURNING *`,
      [
        record.id,
        record.slug,
        record.ownerKind,
        record.ownerPersona,
        record.ownerActor,
        record.name,
        record.status,
        record.scheduleKind,
        record.cron || null,
        record.every || null,
        record.tz,
        record.message,
        record.timeoutSeconds,
        record.sideEffectClass,
        record.approver || null,
        record.cap ?? null,
        record.expiresAt ? new Date(record.expiresAt) : null,
        record.estimatedMonthlyUsd,
        record.scheduleFingerprint,
        record.idempotencyKey || '',
        record.description || '',
        record.createdBy,
        record.updatedBy,
        new Date(record.createdAt),
        new Date(record.updatedAt),
        record.pausedAt ? new Date(record.pausedAt) : null,
        record.removedAt ? new Date(record.removedAt) : null,
        record.removedBy || null,
      ],
    );
    return normalizeRow(rows[0]);
  }

  async update(record) {
    const { rows } = await this.pool.query(
      `UPDATE persona_automations
          SET name = $3,
              status = $4,
              schedule_kind = $5,
              cron_expr = $6,
              every_expr = $7,
              tz = $8,
              message = $9,
              timeout_seconds = $10,
              side_effect_class = $11,
              approver = $12,
              action_cap = $13,
              expires_at = $14,
              estimated_monthly_usd = $15,
              schedule_fingerprint = $16,
              idempotency_key = $17,
              description = $18,
              updated_by = $19,
              updated_at = $20,
              paused_at = $21,
              removed_at = $22,
              removed_by = $23
        WHERE slug = $1 AND id = $2
        RETURNING *`,
      [
        record.slug,
        record.id,
        record.name,
        record.status,
        record.scheduleKind,
        record.cron || null,
        record.every || null,
        record.tz,
        record.message,
        record.timeoutSeconds,
        record.sideEffectClass,
        record.approver || null,
        record.cap ?? null,
        record.expiresAt ? new Date(record.expiresAt) : null,
        record.estimatedMonthlyUsd,
        record.scheduleFingerprint,
        record.idempotencyKey || '',
        record.description || '',
        record.updatedBy,
        new Date(record.updatedAt),
        record.pausedAt ? new Date(record.pausedAt) : null,
        record.removedAt ? new Date(record.removedAt) : null,
        record.removedBy || null,
      ],
    );
    return rows[0] ? normalizeRow(rows[0]) : null;
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isTruthyFlag(v) {
  return v === true || v === 'true' || v === '1';
}

function hasControlChars(s) {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0 && code <= 8) ||
      code === 11 ||
      code === 12 ||
      (code >= 14 && code <= 31) ||
      code === 127
    ) {
      return true;
    }
  }
  return false;
}

function cleanDescription(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, 'description must be a string');
  const trimmed = raw.trim();
  if (hasControlChars(trimmed)) {
    throw new HttpError(400, 'description contains control characters');
  }
  if (trimmed.length > DESCRIPTION_MAX) {
    throw new HttpError(400, `description exceeds ${DESCRIPTION_MAX} characters`);
  }
  return trimmed;
}

function cleanIdempotencyKey(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new HttpError(400, 'idempotencyKey must be a string');
  const trimmed = raw.trim();
  if (!IDEMPOTENCY_KEY_RE.test(trimmed)) {
    throw new HttpError(400, 'idempotencyKey must be 1-128 characters matching [A-Za-z0-9._:-]');
  }
  return trimmed;
}

function cleanEstimatedMonthlyUsd(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1_000_000) {
    throw new HttpError(400, 'estimatedMonthlyUsd must be a non-negative number');
  }
  return Math.round(raw * 100) / 100;
}

function cleanTools(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > TOOLS_MAX) {
    throw new HttpError(400, `tools must be an array of at most ${TOOLS_MAX} tool names`);
  }
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !TOOL_NAME_RE.test(item.trim())) {
      throw new HttpError(400, 'each tool name must be a valid identifier');
    }
    const clean = item.trim();
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

function isSelfOrAgentApprover(approver, { ownerPersona, actor, slug }) {
  const norm = String(approver || '')
    .trim()
    .toLowerCase();
  if (!norm) return false;
  if (AGENT_APPROVER_PREFIX_RE.test(norm)) return true;
  if (ownerPersona && norm === String(ownerPersona).toLowerCase()) return true;
  if (actor && norm === String(actor).toLowerCase()) return true;
  if (slug && ownerPersona && norm === `${slug}/${ownerPersona}`.toLowerCase()) return true;
  return false;
}

function tenantBudgetInfo(tenant, configCapUsd) {
  const budgets = parseJsonField(tenant?.budgets, {}) || {};
  const disabledByBudget =
    budgets.automationsEnabled === false ||
    budgets.hardStopped === true ||
    budgets.exhausted === true ||
    (typeof budgets.monthlyUsd === 'number' && budgets.monthlyUsd <= 0) ||
    (typeof budgets.automationsMonthlyUsd === 'number' && budgets.automationsMonthlyUsd <= 0);
  const candidates = [];
  if (typeof configCapUsd === 'number' && Number.isFinite(configCapUsd) && configCapUsd >= 0) {
    candidates.push(configCapUsd);
  }
  if (
    typeof budgets.automationsMonthlyUsd === 'number' &&
    Number.isFinite(budgets.automationsMonthlyUsd) &&
    budgets.automationsMonthlyUsd > 0
  ) {
    candidates.push(budgets.automationsMonthlyUsd);
  }
  if (
    typeof budgets.monthlyUsd === 'number' &&
    Number.isFinite(budgets.monthlyUsd) &&
    budgets.monthlyUsd > 0
  ) {
    candidates.push(budgets.monthlyUsd);
  }
  const effectivePersonaCapUsd = candidates.length ? Math.min(...candidates) : configCapUsd;
  const tenantCapCandidates = [];
  if (
    typeof budgets.automationsMonthlyUsd === 'number' &&
    Number.isFinite(budgets.automationsMonthlyUsd) &&
    budgets.automationsMonthlyUsd > 0
  ) {
    tenantCapCandidates.push(budgets.automationsMonthlyUsd);
  }
  if (
    typeof budgets.monthlyUsd === 'number' &&
    Number.isFinite(budgets.monthlyUsd) &&
    budgets.monthlyUsd > 0
  ) {
    tenantCapCandidates.push(budgets.monthlyUsd);
  }
  const effectiveTenantCapUsd = tenantCapCandidates.length
    ? Math.min(...tenantCapCandidates)
    : null;
  return {
    disabledByBudget,
    effectivePersonaCapUsd,
    effectiveTenantCapUsd,
  };
}

export class Automations {
  constructor({
    pool = null,
    store = null,
    tenants,
    audit,
    config = {},
    hubSlug = 'hub',
    now = () => Date.now(),
  }) {
    this.store = store || (pool ? new PgAutomationStore(pool) : new MemoryAutomationStore());
    this.tenants = tenants;
    this.audit = audit;
    this.hubSlug = hubSlug || 'hub';
    this.now = now;
    this.config = {
      enabled: config.enabled === true,
      allowedTenants: Array.isArray(config.allowedTenants)
        ? [
            ...new Set(
              config.allowedTenants.map((s) => String(s).trim().toLowerCase()).filter(Boolean),
            ),
          ]
        : [],
      maxJobsPerPersona:
        Number.isInteger(config.maxJobsPerPersona) && config.maxJobsPerPersona >= 1
          ? config.maxJobsPerPersona
          : AUTOMATION_DEFAULTS.maxJobsPerPersona,
      maxJobsPerTenant:
        Number.isInteger(config.maxJobsPerTenant) && config.maxJobsPerTenant >= 1
          ? config.maxJobsPerTenant
          : AUTOMATION_DEFAULTS.maxJobsPerTenant,
      allowExternalSend: config.allowExternalSend === true,
      allowDestructive: config.allowDestructive === true,
      maxEstimatedMonthlyUsd:
        typeof config.maxEstimatedMonthlyUsd === 'number' &&
        Number.isFinite(config.maxEstimatedMonthlyUsd) &&
        config.maxEstimatedMonthlyUsd >= 0
          ? config.maxEstimatedMonthlyUsd
          : AUTOMATION_DEFAULTS.maxEstimatedMonthlyUsd,
      minIntervalSeconds:
        Number.isInteger(config.minIntervalSeconds) && config.minIntervalSeconds >= 60
          ? config.minIntervalSeconds
          : AUTOMATION_DEFAULTS.minIntervalSeconds,
    };
  }

  get enabled() {
    return this.config.enabled;
  }

  async #auditEvent({ slug, event, principal, subject = '', data = {} }) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug,
      event,
      actor: actorOf(principal),
      subject: String(subject || ''),
      data,
    });
  }

  #policyState(slug) {
    if (!this.config.enabled) {
      return {
        enabled: false,
        denialReason: DENIAL_REASONS.AUTOMATIONS_DISABLED,
        message:
          'governed self-service automations are disabled by policy (AUTOMATIONS_SELF_SERVICE_ENABLED=false)',
      };
    }
    if (this.config.allowedTenants.length > 0 && !this.config.allowedTenants.includes(slug)) {
      return {
        enabled: false,
        denialReason: DENIAL_REASONS.TENANT_NOT_ENABLED,
        message: `governed self-service automations are not enabled for tenant ${slug}`,
      };
    }
    return { enabled: true, denialReason: null, message: null };
  }

  async #resolveCaller(principal, slug, { action, body = {}, query = null, auditDenial = true }) {
    if (!SLUG_RE.test(slug || '')) {
      throw new HttpError(400, 'invalid slug');
    }
    const actor = actorOf(principal);
    const deny = async (status, denialReason, message, extra = {}) => {
      if (auditDenial) {
        const auditSlug =
          principal?.kind === 'tenant' && SLUG_RE.test(principal.slug || '')
            ? principal.slug
            : principal?.kind === 'hub-agent'
              ? principal.slug || this.hubSlug
              : slug;
        await this.#auditEvent({
          slug: auditSlug,
          event: 'automation.denied',
          principal,
          subject: extra.jobId || slug,
          data: {
            action,
            outcome: 'denied',
            denialReason,
            tenantSlug: slug,
            actorSlug: principal?.slug || null,
            principalKind: principal?.kind || 'unknown',
            persona: principal?.persona || null,
            ...extra,
          },
        });
      }
      throw new HttpError(status, message, { denialReason, ...extra });
    };

    if (!principal || typeof principal !== 'object') {
      await deny(403, DENIAL_REASONS.PRINCIPAL_NOT_PERMITTED, 'principal is not permitted');
    }

    const isMutation = ['create', 'update', 'pause', 'resume', 'remove'].includes(action);

    if (principal.kind === 'tenant') {
      if (principal.slug !== slug) {
        await deny(
          403,
          DENIAL_REASONS.CROSS_TENANT_DENIED,
          `spoke principal for tenant ${principal.slug} cannot access automations in tenant ${slug}`,
        );
      }
      if (!principal.persona || !PERSONA_RE.test(principal.persona)) {
        await deny(
          403,
          DENIAL_REASONS.PERSONA_IDENTITY_REQUIRED,
          'verified persona identity is required for scoped automation management',
        );
      }
      if (body && body.adminOverride === true) {
        await deny(
          403,
          DENIAL_REASONS.OWNER_OVERRIDE_DENIED,
          'persona principals cannot use adminOverride',
        );
      }
      for (const field of ['owner', 'ownerPersona', 'persona']) {
        if (body && body[field] !== undefined && body[field] !== null && body[field] !== '') {
          const claimed = String(body[field]).trim().toLowerCase();
          if (claimed !== principal.persona) {
            await deny(
              403,
              DENIAL_REASONS.OWNER_OVERRIDE_DENIED,
              `cannot specify ${field}=${claimed}; automation owner is bound to verified persona ${principal.persona}`,
              { claimedOwner: claimed, verifiedPersona: principal.persona },
            );
          }
        }
      }
      const queryOwner = query?.get?.('ownerPersona');
      if (queryOwner && queryOwner.trim().toLowerCase() !== principal.persona) {
        await deny(
          403,
          DENIAL_REASONS.NOT_OWNER,
          `persona ${principal.persona} cannot query automations owned by ${queryOwner.trim().toLowerCase()}`,
        );
      }
      return {
        mode: 'persona',
        ownerKind: 'tenant',
        ownerPersona: principal.persona,
        actor,
        canMutate: true,
        isAdmin: false,
      };
    }

    if (principal.kind === 'hub-agent') {
      const boundSlug = principal.slug || this.hubSlug;
      if (slug !== boundSlug) {
        await deny(
          403,
          DENIAL_REASONS.CROSS_TENANT_DENIED,
          `hub persona ${principal.persona || 'unknown'} is scoped to tenant ${boundSlug} and cannot access tenant ${slug}`,
        );
      }
      if (!principal.persona || !PERSONA_RE.test(principal.persona)) {
        await deny(
          403,
          DENIAL_REASONS.PERSONA_IDENTITY_REQUIRED,
          'verified hub persona identity is required for scoped automation management',
        );
      }
      if (body && body.adminOverride === true) {
        await deny(
          403,
          DENIAL_REASONS.OWNER_OVERRIDE_DENIED,
          'persona principals cannot use adminOverride',
        );
      }
      for (const field of ['owner', 'ownerPersona', 'persona']) {
        if (body && body[field] !== undefined && body[field] !== null && body[field] !== '') {
          const claimed = String(body[field]).trim().toLowerCase();
          if (claimed !== principal.persona) {
            await deny(
              403,
              DENIAL_REASONS.OWNER_OVERRIDE_DENIED,
              `cannot specify ${field}=${claimed}; automation owner is bound to verified persona ${principal.persona}`,
              { claimedOwner: claimed, verifiedPersona: principal.persona },
            );
          }
        }
      }
      const queryOwner = query?.get?.('ownerPersona');
      if (queryOwner && queryOwner.trim().toLowerCase() !== principal.persona) {
        await deny(
          403,
          DENIAL_REASONS.NOT_OWNER,
          `persona ${principal.persona} cannot query automations owned by ${queryOwner.trim().toLowerCase()}`,
        );
      }
      return {
        mode: 'persona',
        ownerKind: 'hub-agent',
        ownerPersona: principal.persona,
        actor,
        canMutate: true,
        isAdmin: false,
      };
    }

    if (principal.kind === 'human') {
      const isHubAdmin = principal.role === 'hub-admin' && principal.binding === 'hub';
      const isOwnSpokeAdmin =
        principal.role === 'spoke-admin' && principal.binding === `tenant:${slug}`;
      if (!isHubAdmin && !isOwnSpokeAdmin) {
        const isCrossTenantHuman =
          typeof principal.binding === 'string' &&
          principal.binding.startsWith('tenant:') &&
          principal.binding !== `tenant:${slug}`;
        await deny(
          403,
          isCrossTenantHuman
            ? DENIAL_REASONS.CROSS_TENANT_DENIED
            : DENIAL_REASONS.PRINCIPAL_NOT_PERMITTED,
          isCrossTenantHuman
            ? 'operator token is not bound to this tenant'
            : 'human principal is not permitted on this automation route',
        );
      }
      if (isMutation) {
        await deny(
          403,
          DENIAL_REASONS.READ_ONLY_PRINCIPAL,
          'human principals have read-only inspection access on persona automation routes',
        );
      }
      return {
        mode: 'admin-readonly',
        ownerKind: null,
        ownerPersona: null,
        actor,
        canMutate: false,
        isAdmin: true,
      };
    }

    if (principal.kind === 'hub') {
      return {
        mode: 'hub-admin',
        ownerKind: 'hub',
        ownerPersona: null,
        actor,
        canMutate: false,
        isAdmin: true,
      };
    }

    await deny(
      403,
      DENIAL_REASONS.PRINCIPAL_NOT_PERMITTED,
      `principal kind ${principal.kind} is not permitted on scoped automation routes`,
    );
  }

  async #buildCapabilities(slug, tenant, caller) {
    const policy = this.#policyState(slug);
    const budget = tenantBudgetInfo(tenant, this.config.maxEstimatedMonthlyUsd);
    const usage = await this.store.usageSummary(slug, caller.ownerPersona || '');
    const isPersona = caller.mode === 'persona';
    const canOperate = policy.enabled && isPersona;
    const canInspect = policy.enabled && (isPersona || caller.isAdmin);
    const denialReasons = [];
    if (!policy.enabled && policy.denialReason) denialReasons.push(policy.denialReason);
    if (policy.enabled && !isPersona) denialReasons.push(DENIAL_REASONS.READ_ONLY_PRINCIPAL);
    if (policy.enabled && budget.disabledByBudget) {
      denialReasons.push(DENIAL_REASONS.SPEND_GATE_EXCEEDED);
    }

    return {
      slug,
      enabled: policy.enabled,
      allowed: canInspect && (isPersona ? !budget.disabledByBudget : true),
      denialReason: denialReasons[0] || null,
      denialReasons,
      scope: caller.mode === 'persona' ? 'persona-self' : caller.mode,
      ownerPersona: caller.ownerPersona,
      actor: caller.actor,
      capabilities: {
        list: canInspect,
        inspect: canInspect,
        create: canOperate && !budget.disabledByBudget,
        update: canOperate && !budget.disabledByBudget,
        pause: canOperate || (policy.enabled && caller.mode === 'hub-admin'),
        resume: canOperate && !budget.disabledByBudget,
        remove: canOperate || (policy.enabled && caller.mode === 'hub-admin'),
        preview: policy.enabled && isPersona,
      },
      gates: {
        allowedSideEffectClasses: CRON_SIDE_EFFECT_CLASSES.filter((cls) => {
          if (cls === 'send') return this.config.allowExternalSend;
          if (cls === 'delete') return this.config.allowDestructive;
          return true;
        }),
        externalSendEnabled: this.config.allowExternalSend,
        destructiveEnabled: this.config.allowDestructive,
        approvalRequiredFor: ['send', 'delete'],
        selfApprovalAllowed: false,
        spendGateEnabled: true,
        budgetExhausted: budget.disabledByBudget,
      },
      limits: {
        maxJobsPerPersona: this.config.maxJobsPerPersona,
        maxJobsPerTenant: this.config.maxJobsPerTenant,
        minIntervalSeconds: this.config.minIntervalSeconds,
        maxEstimatedMonthlyUsd: budget.effectivePersonaCapUsd,
        tenantMonthlyBudgetUsd: budget.effectiveTenantCapUsd,
      },
      usage: {
        personaJobCount: usage.personaCount,
        tenantJobCount: usage.tenantCount,
        personaActiveMonthlyUsd: usage.personaActiveUsd,
        tenantActiveMonthlyUsd: usage.tenantActiveUsd,
      },
    };
  }

  #normalizeSpec(raw, ownerPersona, { existing = null } = {}) {
    if (!isPlainObject(raw)) {
      throw new HttpError(400, 'automation payload must be a JSON object');
    }
    const name = raw.name !== undefined ? raw.name : existing?.name;
    const message = raw.message !== undefined ? raw.message : existing?.message;
    const tz = raw.tz !== undefined ? raw.tz : existing?.tz || 'UTC';
    const timeoutSeconds =
      raw.timeoutSeconds !== undefined ? raw.timeoutSeconds : (existing?.timeoutSeconds ?? 300);
    const hasNewCron = raw.cron !== undefined && raw.cron !== null && raw.cron !== '';
    const hasNewEvery = raw.every !== undefined && raw.every !== null && raw.every !== '';
    if (hasNewCron && hasNewEvery) {
      throw new HttpError(400, 'each automation sets cron or every, not both');
    }
    let cron;
    let every;
    if (hasNewCron) {
      cron = raw.cron;
    } else if (hasNewEvery) {
      every = raw.every;
    } else if (existing) {
      if (existing.cron) cron = existing.cron;
      else every = existing.every;
    }

    const rawSideEffect =
      raw.sideEffectClass !== undefined
        ? raw.sideEffectClass
        : (existing?.sideEffectClass ?? 'read');
    if (typeof rawSideEffect !== 'string' || !CRON_SIDE_EFFECT_CLASSES.includes(rawSideEffect)) {
      throw new HttpError(
        400,
        `sideEffectClass must be one of ${CRON_SIDE_EFFECT_CLASSES.join(', ')}`,
      );
    }

    const tools = raw.tools !== undefined ? cleanTools(raw.tools) : [];
    let effectiveSideEffectClass = rawSideEffect;
    let inferredFromTool = null;
    for (const tool of tools) {
      const inferred = classifyToolSideEffect(tool);
      if (inferred === 'delete') {
        if (effectiveSideEffectClass !== 'delete') inferredFromTool = tool;
        effectiveSideEffectClass = 'delete';
      } else if (inferred === 'send' && effectiveSideEffectClass !== 'delete') {
        if (effectiveSideEffectClass !== 'send') inferredFromTool = tool;
        effectiveSideEffectClass = 'send';
      }
    }

    // Monotonic floor on PATCH: never allow lowering sideEffectClass below existing.sideEffectClass
    // (read < internal_write < send < delete), preventing approval/destructive gate bypasses.
    let downgradedFrom = null;
    const requestedSideEffectClass = effectiveSideEffectClass;
    if (
      existing &&
      SIDE_EFFECT_RANK[effectiveSideEffectClass] < SIDE_EFFECT_RANK[existing.sideEffectClass]
    ) {
      downgradedFrom = existing.sideEffectClass;
      effectiveSideEffectClass = existing.sideEffectClass;
    }

    // Determine whether a PATCH widens an existing send/delete job (message, schedule, risk class,
    // cap, or expiry extension). Widening NEVER inherits existing.approver/cap/expiresAt.
    const rawApproverProvided =
      raw.approver !== undefined && raw.approver !== null && raw.approver !== '';
    const rawCapProvided = raw.cap !== undefined && raw.cap !== null;
    const rawExpiresProvided =
      raw.expiresAt !== undefined && raw.expiresAt !== null && raw.expiresAt !== '';
    const widenedFields = [];
    if (
      existing &&
      (effectiveSideEffectClass === 'send' || effectiveSideEffectClass === 'delete')
    ) {
      const nextMessage = typeof message === 'string' ? message.trim() : message;
      if (raw.message !== undefined && nextMessage !== existing.message) {
        widenedFields.push('message');
      }
      const nextCron = cron !== undefined ? String(cron).trim() : null;
      const nextEvery = every !== undefined ? String(every).trim() : null;
      const nextTz = typeof tz === 'string' ? tz.trim() : tz;
      if (
        (hasNewCron && nextCron !== (existing.cron || null)) ||
        (hasNewEvery && nextEvery !== (existing.every || null)) ||
        (raw.tz !== undefined && nextTz !== existing.tz)
      ) {
        widenedFields.push('schedule');
      }
      if (SIDE_EFFECT_RANK[effectiveSideEffectClass] > SIDE_EFFECT_RANK[existing.sideEffectClass]) {
        widenedFields.push('sideEffectClass');
      }
      if (
        rawCapProvided &&
        typeof raw.cap === 'number' &&
        (existing.cap === undefined || existing.cap === null || raw.cap > existing.cap)
      ) {
        widenedFields.push('cap');
      }
      if (
        rawExpiresProvided &&
        typeof raw.expiresAt === 'string' &&
        (!existing.expiresAt || Date.parse(raw.expiresAt.trim()) > Date.parse(existing.expiresAt))
      ) {
        widenedFields.push('expiresAt');
      }
    }
    const requiresFreshApproval = widenedFields.length > 0;

    const approver = requiresFreshApproval
      ? rawApproverProvided
        ? raw.approver
        : null
      : raw.approver !== undefined
        ? raw.approver === null || raw.approver === ''
          ? null
          : raw.approver
        : (existing?.approver ?? null);
    const cap = requiresFreshApproval
      ? rawCapProvided
        ? raw.cap
        : null
      : raw.cap !== undefined
        ? raw.cap === null
          ? null
          : raw.cap
        : (existing?.cap ?? null);
    const expiresAt = requiresFreshApproval
      ? rawExpiresProvided
        ? raw.expiresAt
        : null
      : raw.expiresAt !== undefined
        ? raw.expiresAt === null || raw.expiresAt === ''
          ? null
          : raw.expiresAt
        : (existing?.expiresAt ?? null);

    // Run declaration-time cron syntax & bounds validation via cleanCrons on the non-approval fields first,
    // so approval/destructive policy denials return crisp 403 gate reasons rather than generic 400s.
    const [cleanedBase] = cleanCrons(
      [
        {
          name,
          message,
          ...(cron !== undefined ? { cron } : { every }),
          tz,
          timeoutSeconds,
          sideEffectClass: 'read',
          ...(approver !== null ? { approver } : {}),
          ...(cap !== null ? { cap } : {}),
          ...(expiresAt !== null ? { expiresAt } : {}),
        },
      ],
      ownerPersona,
    );

    const intervalSeconds = estimateMinIntervalSeconds({
      cron: cleanedBase.cron,
      every: cleanedBase.every,
    });
    if (intervalSeconds === null) {
      throw new HttpError(400, 'cron expression contains out-of-range fields');
    }

    const estimatedMonthlyUsd =
      raw.estimatedMonthlyUsd !== undefined
        ? cleanEstimatedMonthlyUsd(raw.estimatedMonthlyUsd)
        : (existing?.estimatedMonthlyUsd ?? 0);
    const description =
      raw.description !== undefined
        ? cleanDescription(raw.description)
        : (existing?.description ?? '');
    const idempotencyKey =
      raw.idempotencyKey !== undefined
        ? cleanIdempotencyKey(raw.idempotencyKey)
        : (existing?.idempotencyKey ?? '');

    let status = existing?.status || 'active';
    if (raw.status !== undefined) {
      if (raw.status !== 'active' && raw.status !== 'paused') {
        throw new HttpError(400, 'status must be active or paused');
      }
      status = raw.status;
    }

    const fp = scheduleFingerprint({
      cron: cleanedBase.cron,
      every: cleanedBase.every,
      tz: cleanedBase.tz,
      message: cleanedBase.message,
    });

    return {
      name: cleanedBase.name,
      scheduleKind: cleanedBase.cron ? 'cron' : 'every',
      cron: cleanedBase.cron || null,
      every: cleanedBase.every || null,
      tz: cleanedBase.tz,
      message: cleanedBase.message,
      timeoutSeconds: cleanedBase.timeoutSeconds,
      sideEffectClass: effectiveSideEffectClass,
      declaredSideEffectClass: rawSideEffect,
      requestedSideEffectClass,
      downgradedFrom,
      requiresFreshApproval,
      widenedFields,
      inferredFromTool,
      approver: cleanedBase.approver || null,
      cap: cleanedBase.cap ?? null,
      expiresAt: cleanedBase.expiresAt || null,
      estimatedMonthlyUsd,
      description,
      idempotencyKey,
      status,
      intervalSeconds,
      scheduleFingerprint: fp,
    };
  }

  async #evaluateGates({ slug, tenant, caller, spec, excludeId = null, isCreate = false }) {
    const nowMs = this.now();
    const denialReasons = [];
    const messages = [];

    // 1. Schedule interval floor gate
    const intervalAllowed = spec.intervalSeconds >= this.config.minIntervalSeconds;
    if (!intervalAllowed) {
      denialReasons.push(DENIAL_REASONS.SCHEDULE_INTERVAL_TOO_FREQUENT);
      messages.push(
        `schedule interval (${spec.intervalSeconds}s) is below minimum policy floor (${this.config.minIntervalSeconds}s)`,
      );
    }

    // 2. Destructive action & external send approval gates (PRD F10 / automation-send-approver-gate.md)
    const approvalGate = {
      required: spec.sideEffectClass === 'send' || spec.sideEffectClass === 'delete',
      allowed: true,
      denialReason: null,
      sideEffectClass: spec.sideEffectClass,
      ...(spec.inferredFromTool ? { inferredFromTool: spec.inferredFromTool } : {}),
      ...(spec.requiresFreshApproval
        ? { reapprovalRequired: true, widenedFields: spec.widenedFields }
        : {}),
    };
    const destructiveGate = {
      triggered: spec.sideEffectClass === 'delete',
      allowed: true,
      denialReason: null,
    };

    if (spec.downgradedFrom) {
      const reason =
        spec.downgradedFrom === 'delete'
          ? DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE
          : DENIAL_REASONS.APPROVAL_REQUIRED;
      if (reason === DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE) {
        destructiveGate.allowed = false;
        destructiveGate.denialReason = reason;
      } else {
        approvalGate.allowed = false;
        approvalGate.denialReason = reason;
      }
      denialReasons.push(reason);
      messages.push(
        `cannot downgrade sideEffectClass from ${spec.downgradedFrom} to ${spec.requestedSideEffectClass}`,
      );
    }

    if (
      spec.sideEffectClass === 'delete' &&
      !this.config.allowDestructive &&
      destructiveGate.allowed
    ) {
      destructiveGate.allowed = false;
      destructiveGate.denialReason = DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE;
      denialReasons.push(DENIAL_REASONS.DESTRUCTIVE_ACTION_GATE);
      messages.push(
        'destructive scheduled automations (sideEffectClass=delete) are blocked by policy',
      );
    }

    if (spec.sideEffectClass === 'send' && !this.config.allowExternalSend && approvalGate.allowed) {
      approvalGate.allowed = false;
      approvalGate.denialReason = DENIAL_REASONS.APPROVAL_REQUIRED;
      denialReasons.push(DENIAL_REASONS.APPROVAL_REQUIRED);
      messages.push(
        'external send scheduled automations (sideEffectClass=send) require deployment policy opt-in and tenant approval',
      );
    }

    if (approvalGate.required && destructiveGate.allowed && approvalGate.allowed) {
      const missing = [];
      if (!spec.approver) missing.push('approver');
      if (spec.cap === null || spec.cap === undefined) missing.push('cap');
      if (!spec.expiresAt) missing.push('expiresAt');
      if (missing.length > 0) {
        approvalGate.allowed = false;
        approvalGate.denialReason = DENIAL_REASONS.APPROVAL_REQUIRED;
        approvalGate.missingFields = missing;
        denialReasons.push(DENIAL_REASONS.APPROVAL_REQUIRED);
        messages.push(
          spec.requiresFreshApproval
            ? `updating ${spec.widenedFields.join(', ')} on sideEffectClass=${spec.sideEffectClass} requires fresh tenant approval fields: ${missing.join(', ')}`
            : `sideEffectClass=${spec.sideEffectClass} requires tenant approval fields: ${missing.join(', ')}`,
        );
      } else if (
        isSelfOrAgentApprover(spec.approver, {
          ownerPersona: caller.ownerPersona,
          actor: caller.actor,
          slug,
        })
      ) {
        approvalGate.allowed = false;
        approvalGate.denialReason = DENIAL_REASONS.SELF_APPROVAL_DENIED;
        denialReasons.push(DENIAL_REASONS.SELF_APPROVAL_DENIED);
        messages.push(
          `approver ${spec.approver} cannot self-approve or approve as an agent identity`,
        );
      } else if (!APPROVER_IDENTITY_RE.test(spec.approver)) {
        throw new HttpError(
          400,
          'approver must match ^[A-Za-z0-9._:@+-]{1,128}$ (tenant approver identity)',
        );
      } else {
        // Also run cleanCrons with the full sideEffectClass to guarantee exact parity with specialists.js.
        cleanCrons(
          [
            {
              name: spec.name,
              message: spec.message,
              ...(spec.cron ? { cron: spec.cron } : { every: spec.every }),
              tz: spec.tz,
              timeoutSeconds: spec.timeoutSeconds,
              sideEffectClass: spec.sideEffectClass,
              approver: spec.approver,
              cap: spec.cap,
              expiresAt: spec.expiresAt,
            },
          ],
          caller.ownerPersona,
        );
        const expiresMs = Date.parse(spec.expiresAt);
        if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
          approvalGate.allowed = false;
          approvalGate.denialReason = DENIAL_REASONS.APPROVAL_EXPIRED;
          denialReasons.push(DENIAL_REASONS.APPROVAL_EXPIRED);
          messages.push(`approval expiresAt (${spec.expiresAt}) is in the past`);
        }
      }
    }

    // 3. Spending / budget gates
    const usage = await this.store.usageSummary(slug, caller.ownerPersona, { excludeId });
    const budget = tenantBudgetInfo(tenant, this.config.maxEstimatedMonthlyUsd);
    const activeDeltaUsd = spec.status === 'active' ? spec.estimatedMonthlyUsd : 0;
    const projectedPersonaUsd = Math.round((usage.personaActiveUsd + activeDeltaUsd) * 100) / 100;
    const projectedTenantUsd = Math.round((usage.tenantActiveUsd + activeDeltaUsd) * 100) / 100;
    let spendAllowed = true;
    if (budget.disabledByBudget) {
      spendAllowed = false;
      denialReasons.push(DENIAL_REASONS.SPEND_GATE_EXCEEDED);
      messages.push('tenant budget is exhausted or automations spend is hard-stopped');
    } else if (projectedPersonaUsd > budget.effectivePersonaCapUsd) {
      spendAllowed = false;
      denialReasons.push(DENIAL_REASONS.SPEND_GATE_EXCEEDED);
      messages.push(
        `projected persona monthly automation spend ($${projectedPersonaUsd}) exceeds cap ($${budget.effectivePersonaCapUsd})`,
      );
    } else if (
      budget.effectiveTenantCapUsd !== null &&
      projectedTenantUsd > budget.effectiveTenantCapUsd
    ) {
      spendAllowed = false;
      denialReasons.push(DENIAL_REASONS.SPEND_GATE_EXCEEDED);
      messages.push(
        `projected tenant monthly automation spend ($${projectedTenantUsd}) exceeds tenant budget ($${budget.effectiveTenantCapUsd})`,
      );
    }
    const spendGate = {
      allowed: spendAllowed,
      denialReason: spendAllowed ? null : DENIAL_REASONS.SPEND_GATE_EXCEEDED,
      capUsd: budget.effectivePersonaCapUsd,
      tenantCapUsd: budget.effectiveTenantCapUsd,
      currentPersonaUsd: usage.personaActiveUsd,
      requestedUsd: activeDeltaUsd,
      projectedPersonaUsd,
      projectedTenantUsd,
    };

    // 4. Persona & tenant job count quotas (on create)
    const quotaGate = {
      allowed: true,
      denialReason: null,
      personaCount: usage.personaCount,
      maxJobsPerPersona: this.config.maxJobsPerPersona,
      tenantCount: usage.tenantCount,
      maxJobsPerTenant: this.config.maxJobsPerTenant,
    };
    if (isCreate) {
      if (usage.personaCount >= this.config.maxJobsPerPersona) {
        quotaGate.allowed = false;
        quotaGate.denialReason = DENIAL_REASONS.PERSONA_JOB_LIMIT_REACHED;
        denialReasons.push(DENIAL_REASONS.PERSONA_JOB_LIMIT_REACHED);
        messages.push(
          `persona ${caller.ownerPersona} has reached the limit of ${this.config.maxJobsPerPersona} scheduled jobs`,
        );
      } else if (usage.tenantCount >= this.config.maxJobsPerTenant) {
        quotaGate.allowed = false;
        quotaGate.denialReason = DENIAL_REASONS.TENANT_JOB_LIMIT_REACHED;
        denialReasons.push(DENIAL_REASONS.TENANT_JOB_LIMIT_REACHED);
        messages.push(
          `tenant ${slug} has reached the limit of ${this.config.maxJobsPerTenant} scheduled jobs`,
        );
      }
    }

    // 5. Duplicate scheduling detection
    const dup = await this.store.findDuplicate({
      slug,
      ownerPersona: caller.ownerPersona,
      name: spec.name,
      scheduleFingerprint: spec.scheduleFingerprint,
      idempotencyKey: spec.idempotencyKey,
      excludeId,
    });
    const duplicateCheck = dup
      ? {
          duplicate: true,
          duplicateKind: dup.duplicateKind,
          existingJobId: dup.existingJobId,
          denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
        }
      : {
          duplicate: false,
          duplicateKind: null,
          existingJobId: null,
          denialReason: null,
        };
    if (dup) {
      denialReasons.push(DENIAL_REASONS.DUPLICATE_SCHEDULE);
      messages.push(
        `duplicate scheduled automation (${dup.duplicateKind}) matches existing job ${dup.existingJobId}`,
      );
    }

    return {
      allowed: denialReasons.length === 0,
      denialReason: denialReasons[0] || null,
      denialReasons,
      message: messages[0] || null,
      gates: {
        interval: {
          allowed: intervalAllowed,
          intervalSeconds: spec.intervalSeconds,
          minIntervalSeconds: this.config.minIntervalSeconds,
          denialReason: intervalAllowed ? null : DENIAL_REASONS.SCHEDULE_INTERVAL_TOO_FREQUENT,
        },
        destructive: destructiveGate,
        approval: approvalGate,
        spend: spendGate,
        quota: quotaGate,
      },
      duplicateCheck,
    };
  }

  async #checkPolicyForAction(
    slug,
    tenant,
    caller,
    principal,
    action,
    { preview = false, jobId } = {},
  ) {
    const policy = this.#policyState(slug);
    if (policy.enabled) return null;
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);
    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action,
          allowed: false,
          denialReason: policy.denialReason,
          denialReasons: [policy.denialReason],
          gates: capabilities.gates,
          duplicateCheck: null,
          normalizedJob: null,
          capabilities,
        },
      };
    }
    await this.#auditEvent({
      slug,
      event: 'automation.denied',
      principal,
      subject: jobId || slug,
      data: {
        action,
        outcome: 'denied',
        denialReason: policy.denialReason,
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ...(jobId ? { jobId } : {}),
      },
    });
    throw new HttpError(403, policy.message, {
      denialReason: policy.denialReason,
      capabilities,
    });
  }

  async #loadOwnedJob(
    slug,
    jobId,
    caller,
    principal,
    action,
    { allowAdminOverride = false, body = {} } = {},
  ) {
    const job = await this.store.get(slug, jobId);
    if (!job || job.status === 'removed') {
      throw new HttpError(404, `automation job ${jobId} not found`, {
        denialReason: 'job_not_found',
      });
    }
    if (caller.mode === 'persona') {
      if (job.ownerPersona !== caller.ownerPersona) {
        await this.#auditEvent({
          slug,
          event: 'automation.denied',
          principal,
          subject: job.id,
          data: {
            action,
            outcome: 'denied',
            denialReason: DENIAL_REASONS.NOT_OWNER,
            tenantSlug: slug,
            actorSlug: principal?.slug || null,
            principalKind: principal?.kind || 'unknown',
            persona: caller.ownerPersona,
            ownerPersona: job.ownerPersona,
            jobId: job.id,
            jobName: job.name,
          },
        });
        throw new HttpError(403, `automation job ${jobId} is owned by another persona`, {
          denialReason: DENIAL_REASONS.NOT_OWNER,
        });
      }
      return { job, adminOverride: false, overrideReason: '' };
    }

    if (caller.mode === 'hub-admin' && allowAdminOverride) {
      if (body?.adminOverride !== true) {
        await this.#auditEvent({
          slug,
          event: 'automation.denied',
          principal,
          subject: job.id,
          data: {
            action,
            outcome: 'denied',
            denialReason: DENIAL_REASONS.NOT_OWNER,
            tenantSlug: slug,
            principalKind: principal?.kind || 'unknown',
            ownerPersona: job.ownerPersona,
            jobId: job.id,
            jobName: job.name,
          },
        });
        throw new HttpError(
          403,
          'hub admin mutation on a persona job requires explicit adminOverride: true and a reason',
          { denialReason: DENIAL_REASONS.NOT_OWNER },
        );
      }
      const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
      if (!reason || reason.length > 300) {
        await this.#auditEvent({
          slug,
          event: 'automation.denied',
          principal,
          subject: job.id,
          data: {
            action,
            outcome: 'denied',
            denialReason: DENIAL_REASONS.ADMIN_OVERRIDE_REASON_REQUIRED,
            tenantSlug: slug,
            principalKind: principal?.kind || 'unknown',
            ownerPersona: job.ownerPersona,
            jobId: job.id,
            jobName: job.name,
          },
        });
        throw new HttpError(400, 'adminOverride requires a non-empty reason (1-300 characters)', {
          denialReason: DENIAL_REASONS.ADMIN_OVERRIDE_REASON_REQUIRED,
        });
      }
      return { job, adminOverride: true, overrideReason: reason };
    }

    if (caller.isAdmin && action === 'inspect') {
      return { job, adminOverride: false, overrideReason: '' };
    }

    await this.#auditEvent({
      slug,
      event: 'automation.denied',
      principal,
      subject: job.id,
      data: {
        action,
        outcome: 'denied',
        denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
        tenantSlug: slug,
        principalKind: principal?.kind || 'unknown',
        ownerPersona: job.ownerPersona,
        jobId: job.id,
      },
    });
    throw new HttpError(403, 'principal is not permitted to mutate this automation job', {
      denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
    });
  }

  /** GET /api/tenants/:slug/automations/capabilities — always returns effective capabilities and denial reasons. */
  async capabilities(slug, principal, query = null) {
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'capabilities',
      query,
    });
    const tenant = await this.tenants.mustExist(slug);
    return this.#buildCapabilities(slug, tenant, caller);
  }

  /** GET /api/tenants/:slug/automations */
  async list(slug, principal, query = null) {
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'list',
      query,
    });
    const tenant = await this.tenants.mustExist(slug);
    await this.#checkPolicyForAction(slug, tenant, caller, principal, 'list');
    const includeRemoved = isTruthyFlag(query?.get?.('includeRemoved'));
    const filterOwner =
      caller.mode === 'persona'
        ? caller.ownerPersona
        : query?.get?.('ownerPersona')?.trim()?.toLowerCase() || null;
    if (filterOwner && !PERSONA_RE.test(filterOwner)) {
      throw new HttpError(400, 'invalid ownerPersona filter');
    }
    const jobs = await this.store.list({
      slug,
      ownerPersona: filterOwner,
      includeRemoved,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);
    return {
      slug,
      ownerPersona: filterOwner,
      scope: capabilities.scope,
      count: jobs.length,
      jobs,
      capabilities,
    };
  }

  /** GET /api/tenants/:slug/automations/:jobId */
  async get(slug, jobId, principal) {
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'inspect',
    });
    const tenant = await this.tenants.mustExist(slug);
    await this.#checkPolicyForAction(slug, tenant, caller, principal, 'inspect', { jobId });
    const { job } = await this.#loadOwnedJob(slug, jobId, caller, principal, 'inspect');
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);
    return { job, capabilities };
  }

  /** POST /api/tenants/:slug/automations */
  async create(slug, body, principal, query = null) {
    const preview =
      isTruthyFlag(body?.dryRun) ||
      isTruthyFlag(body?.preview) ||
      isTruthyFlag(query?.get?.('dryRun')) ||
      isTruthyFlag(query?.get?.('preview'));
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'create',
      body,
      query,
    });
    if (!caller.canMutate) {
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: slug,
        data: {
          action: 'create',
          outcome: 'denied',
          denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
          tenantSlug: slug,
          principalKind: principal?.kind || 'unknown',
        },
      });
      throw new HttpError(403, 'principal cannot create persona-owned automations', {
        denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
      });
    }
    const tenant = await this.tenants.mustExist(slug);
    const disabledPreview = await this.#checkPolicyForAction(
      slug,
      tenant,
      caller,
      principal,
      'create',
      {
        preview,
      },
    );
    if (disabledPreview) return disabledPreview;

    const spec = this.#normalizeSpec(body, caller.ownerPersona);
    const evaluation = await this.#evaluateGates({
      slug,
      tenant,
      caller,
      spec,
      isCreate: true,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);

    const previewJob = {
      slug,
      ownerKind: caller.ownerKind,
      ownerPersona: caller.ownerPersona,
      ownerActor: caller.actor,
      name: spec.name,
      status: spec.status,
      scheduleKind: spec.scheduleKind,
      ...(spec.cron ? { cron: spec.cron } : { every: spec.every }),
      tz: spec.tz,
      message: spec.message,
      timeoutSeconds: spec.timeoutSeconds,
      sideEffectClass: spec.sideEffectClass,
      ...(spec.approver ? { approver: spec.approver } : {}),
      ...(spec.cap !== null ? { cap: spec.cap } : {}),
      ...(spec.expiresAt ? { expiresAt: spec.expiresAt } : {}),
      estimatedMonthlyUsd: spec.estimatedMonthlyUsd,
      scheduleFingerprint: spec.scheduleFingerprint,
      ...(spec.idempotencyKey ? { idempotencyKey: spec.idempotencyKey } : {}),
      description: spec.description,
    };

    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action: 'create',
          allowed: evaluation.allowed,
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          gates: evaluation.gates,
          duplicateCheck: evaluation.duplicateCheck,
          normalizedJob: previewJob,
          capabilities,
        },
      };
    }

    if (!evaluation.allowed) {
      const status = evaluation.denialReason === DENIAL_REASONS.DUPLICATE_SCHEDULE ? 409 : 403;
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: spec.name,
        data: {
          action: 'create',
          outcome: 'denied',
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          tenantSlug: slug,
          actorSlug: principal?.slug || null,
          principalKind: principal?.kind || 'unknown',
          persona: caller.ownerPersona,
          ownerPersona: caller.ownerPersona,
          jobName: spec.name,
          sideEffectClass: spec.sideEffectClass,
          estimatedMonthlyUsd: spec.estimatedMonthlyUsd,
          existingJobId: evaluation.duplicateCheck.existingJobId,
        },
      });
      throw new HttpError(status, evaluation.message || 'automation creation denied by policy', {
        denialReason: evaluation.denialReason,
        denialReasons: evaluation.denialReasons,
        gates: evaluation.gates,
        duplicateCheck: evaluation.duplicateCheck,
        ...(evaluation.duplicateCheck.existingJobId
          ? { existingJobId: evaluation.duplicateCheck.existingJobId }
          : {}),
        capabilities,
      });
    }

    const nowIso = new Date(this.now()).toISOString();
    const record = {
      id: `auto_${randomUUID()}`,
      ...previewJob,
      createdBy: caller.actor,
      updatedBy: caller.actor,
      createdAt: nowIso,
      updatedAt: nowIso,
      pausedAt: spec.status === 'paused' ? nowIso : null,
      removedAt: null,
      removedBy: null,
    };

    let created;
    try {
      created = await this.store.insert(record);
    } catch (err) {
      if (err?.code === '23505') {
        const dup =
          err.duplicate ||
          (await this.store.findDuplicate({
            slug,
            ownerPersona: caller.ownerPersona,
            name: spec.name,
            scheduleFingerprint: spec.scheduleFingerprint,
            idempotencyKey: spec.idempotencyKey,
          }));
        await this.#auditEvent({
          slug,
          event: 'automation.denied',
          principal,
          subject: spec.name,
          data: {
            action: 'create',
            outcome: 'denied',
            denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
            tenantSlug: slug,
            persona: caller.ownerPersona,
            ownerPersona: caller.ownerPersona,
            jobName: spec.name,
            existingJobId: dup?.existingJobId || null,
          },
        });
        throw new HttpError(409, 'duplicate scheduled automation', {
          denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
          ...(dup?.existingJobId ? { existingJobId: dup.existingJobId } : {}),
          duplicateCheck: {
            duplicate: true,
            duplicateKind: dup?.duplicateKind || 'unique_conflict',
            existingJobId: dup?.existingJobId || null,
            denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
          },
        });
      }
      throw err;
    }

    await this.#auditEvent({
      slug,
      event: 'automation.created',
      principal,
      subject: created.id,
      data: {
        action: 'create',
        outcome: 'allowed',
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ownerPersona: created.ownerPersona,
        jobId: created.id,
        jobName: created.name,
        status: created.status,
        scheduleKind: created.scheduleKind,
        sideEffectClass: created.sideEffectClass,
        approver: created.approver || null,
        cap: created.cap ?? null,
        expiresAt: created.expiresAt || null,
        estimatedMonthlyUsd: created.estimatedMonthlyUsd,
        scheduleFingerprint: created.scheduleFingerprint,
      },
    });
    const updatedCaps = await this.#buildCapabilities(slug, tenant, caller);
    return { status: 201, body: { job: created, capabilities: updatedCaps } };
  }

  /** PATCH /api/tenants/:slug/automations/:jobId */
  async update(slug, jobId, body, principal, query = null) {
    const preview =
      isTruthyFlag(body?.dryRun) ||
      isTruthyFlag(body?.preview) ||
      isTruthyFlag(query?.get?.('dryRun')) ||
      isTruthyFlag(query?.get?.('preview'));
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'update',
      body,
      query,
    });
    if (!caller.canMutate) {
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: jobId,
        data: {
          action: 'update',
          outcome: 'denied',
          denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
          tenantSlug: slug,
          principalKind: principal?.kind || 'unknown',
          jobId,
        },
      });
      throw new HttpError(403, 'principal is not permitted to update persona automations', {
        denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
      });
    }
    const tenant = await this.tenants.mustExist(slug);
    const disabledPreview = await this.#checkPolicyForAction(
      slug,
      tenant,
      caller,
      principal,
      'update',
      {
        preview,
        jobId,
      },
    );
    if (disabledPreview) return disabledPreview;
    const { job: existing } = await this.#loadOwnedJob(slug, jobId, caller, principal, 'update');

    const spec = this.#normalizeSpec(body, caller.ownerPersona, { existing });
    const evaluation = await this.#evaluateGates({
      slug,
      tenant,
      caller,
      spec,
      excludeId: existing.id,
      isCreate: false,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);

    const nowIso = new Date(this.now()).toISOString();
    const nextRecord = {
      ...existing,
      name: spec.name,
      status: spec.status,
      scheduleKind: spec.scheduleKind,
      cron: spec.cron || undefined,
      every: spec.every || undefined,
      tz: spec.tz,
      message: spec.message,
      timeoutSeconds: spec.timeoutSeconds,
      sideEffectClass: spec.sideEffectClass,
      approver: spec.approver || undefined,
      cap: spec.cap ?? undefined,
      expiresAt: spec.expiresAt || undefined,
      estimatedMonthlyUsd: spec.estimatedMonthlyUsd,
      scheduleFingerprint: spec.scheduleFingerprint,
      idempotencyKey: spec.idempotencyKey || undefined,
      description: spec.description,
      updatedBy: caller.actor,
      updatedAt: nowIso,
      pausedAt: spec.status === 'paused' ? existing.pausedAt || nowIso : null,
    };
    if (!spec.cron) delete nextRecord.cron;
    if (!spec.every) delete nextRecord.every;
    if (!spec.approver) delete nextRecord.approver;
    if (spec.cap === null) delete nextRecord.cap;
    if (!spec.expiresAt) delete nextRecord.expiresAt;
    if (!spec.idempotencyKey) delete nextRecord.idempotencyKey;

    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action: 'update',
          allowed: evaluation.allowed,
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          gates: evaluation.gates,
          duplicateCheck: evaluation.duplicateCheck,
          previousJob: existing,
          normalizedJob: nextRecord,
          capabilities,
        },
      };
    }

    if (!evaluation.allowed) {
      const status = evaluation.denialReason === DENIAL_REASONS.DUPLICATE_SCHEDULE ? 409 : 403;
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: existing.id,
        data: {
          action: 'update',
          outcome: 'denied',
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          tenantSlug: slug,
          actorSlug: principal?.slug || null,
          principalKind: principal?.kind || 'unknown',
          persona: caller.ownerPersona,
          ownerPersona: existing.ownerPersona,
          jobId: existing.id,
          jobName: spec.name,
          sideEffectClass: spec.sideEffectClass,
          existingJobId: evaluation.duplicateCheck.existingJobId,
        },
      });
      throw new HttpError(status, evaluation.message || 'automation update denied by policy', {
        denialReason: evaluation.denialReason,
        denialReasons: evaluation.denialReasons,
        gates: evaluation.gates,
        duplicateCheck: evaluation.duplicateCheck,
        ...(evaluation.duplicateCheck.existingJobId
          ? { existingJobId: evaluation.duplicateCheck.existingJobId }
          : {}),
        capabilities,
      });
    }

    let updated;
    try {
      updated = await this.store.update(nextRecord);
    } catch (err) {
      if (err?.code === '23505') {
        await this.#auditEvent({
          slug,
          event: 'automation.denied',
          principal,
          subject: existing.id,
          data: {
            action: 'update',
            outcome: 'denied',
            denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
            tenantSlug: slug,
            persona: caller.ownerPersona,
            ownerPersona: existing.ownerPersona,
            jobId: existing.id,
            jobName: spec.name,
          },
        });
        throw new HttpError(409, 'duplicate scheduled automation', {
          denialReason: DENIAL_REASONS.DUPLICATE_SCHEDULE,
        });
      }
      throw err;
    }

    await this.#auditEvent({
      slug,
      event: 'automation.updated',
      principal,
      subject: updated.id,
      data: {
        action: 'update',
        outcome: 'allowed',
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ownerPersona: updated.ownerPersona,
        jobId: updated.id,
        jobName: updated.name,
        status: updated.status,
        sideEffectClass: updated.sideEffectClass,
        approver: updated.approver || null,
        cap: updated.cap ?? null,
        expiresAt: updated.expiresAt || null,
        estimatedMonthlyUsd: updated.estimatedMonthlyUsd,
        scheduleFingerprint: updated.scheduleFingerprint,
      },
    });
    const updatedCaps = await this.#buildCapabilities(slug, tenant, caller);
    return { status: 200, body: { job: updated, capabilities: updatedCaps } };
  }

  /** POST /api/tenants/:slug/automations/:jobId/pause */
  async pause(slug, jobId, body, principal, query = null) {
    const preview =
      isTruthyFlag(body?.dryRun) ||
      isTruthyFlag(body?.preview) ||
      isTruthyFlag(query?.get?.('dryRun')) ||
      isTruthyFlag(query?.get?.('preview'));
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'pause',
      body,
      query,
    });
    const tenant = await this.tenants.mustExist(slug);
    const disabledPreview = await this.#checkPolicyForAction(
      slug,
      tenant,
      caller,
      principal,
      'pause',
      {
        preview,
        jobId,
      },
    );
    if (disabledPreview) return disabledPreview;
    const {
      job: existing,
      adminOverride,
      overrideReason,
    } = await this.#loadOwnedJob(slug, jobId, caller, principal, 'pause', {
      allowAdminOverride: true,
      body,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);

    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action: 'pause',
          allowed: true,
          denialReason: null,
          denialReasons: [],
          alreadyPaused: existing.status === 'paused',
          job: existing,
          capabilities,
        },
      };
    }

    const nowIso = new Date(this.now()).toISOString();
    const updated = await this.store.update({
      ...existing,
      status: 'paused',
      pausedAt: existing.pausedAt || nowIso,
      updatedBy: caller.actor,
      updatedAt: nowIso,
    });

    await this.#auditEvent({
      slug,
      event: 'automation.paused',
      principal,
      subject: updated.id,
      data: {
        action: 'pause',
        outcome: 'allowed',
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ownerPersona: updated.ownerPersona,
        jobId: updated.id,
        jobName: updated.name,
        adminOverride,
        ...(overrideReason ? { reason: overrideReason } : {}),
      },
    });
    const updatedCaps = await this.#buildCapabilities(slug, tenant, caller);
    return { status: 200, body: { job: updated, capabilities: updatedCaps } };
  }

  /** POST /api/tenants/:slug/automations/:jobId/resume */
  async resume(slug, jobId, body, principal, query = null) {
    const preview =
      isTruthyFlag(body?.dryRun) ||
      isTruthyFlag(body?.preview) ||
      isTruthyFlag(query?.get?.('dryRun')) ||
      isTruthyFlag(query?.get?.('preview'));
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'resume',
      body,
      query,
    });
    if (!caller.canMutate) {
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: jobId,
        data: {
          action: 'resume',
          outcome: 'denied',
          denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
          tenantSlug: slug,
          principalKind: principal?.kind || 'unknown',
          jobId,
        },
      });
      throw new HttpError(403, 'principal is not permitted to resume persona automations', {
        denialReason: DENIAL_REASONS.READ_ONLY_PRINCIPAL,
      });
    }
    const tenant = await this.tenants.mustExist(slug);
    const disabledPreview = await this.#checkPolicyForAction(
      slug,
      tenant,
      caller,
      principal,
      'resume',
      {
        preview,
        jobId,
      },
    );
    if (disabledPreview) return disabledPreview;
    const { job: existing } = await this.#loadOwnedJob(slug, jobId, caller, principal, 'resume');

    const spec = this.#normalizeSpec({ status: 'active' }, caller.ownerPersona, { existing });
    const evaluation = await this.#evaluateGates({
      slug,
      tenant,
      caller,
      spec,
      excludeId: existing.id,
      isCreate: false,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);

    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action: 'resume',
          allowed: evaluation.allowed,
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          gates: evaluation.gates,
          job: existing,
          capabilities,
        },
      };
    }

    if (!evaluation.allowed) {
      await this.#auditEvent({
        slug,
        event: 'automation.denied',
        principal,
        subject: existing.id,
        data: {
          action: 'resume',
          outcome: 'denied',
          denialReason: evaluation.denialReason,
          denialReasons: evaluation.denialReasons,
          tenantSlug: slug,
          actorSlug: principal?.slug || null,
          principalKind: principal?.kind || 'unknown',
          persona: caller.ownerPersona,
          ownerPersona: existing.ownerPersona,
          jobId: existing.id,
          jobName: existing.name,
        },
      });
      throw new HttpError(403, evaluation.message || 'automation resume denied by policy', {
        denialReason: evaluation.denialReason,
        denialReasons: evaluation.denialReasons,
        gates: evaluation.gates,
        capabilities,
      });
    }

    const nowIso = new Date(this.now()).toISOString();
    const updated = await this.store.update({
      ...existing,
      status: 'active',
      pausedAt: null,
      updatedBy: caller.actor,
      updatedAt: nowIso,
    });

    await this.#auditEvent({
      slug,
      event: 'automation.resumed',
      principal,
      subject: updated.id,
      data: {
        action: 'resume',
        outcome: 'allowed',
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ownerPersona: updated.ownerPersona,
        jobId: updated.id,
        jobName: updated.name,
      },
    });
    const updatedCaps = await this.#buildCapabilities(slug, tenant, caller);
    return { status: 200, body: { job: updated, capabilities: updatedCaps } };
  }

  /** DELETE /api/tenants/:slug/automations/:jobId */
  async remove(slug, jobId, body, principal, query = null) {
    const preview =
      isTruthyFlag(body?.dryRun) ||
      isTruthyFlag(body?.preview) ||
      isTruthyFlag(query?.get?.('dryRun')) ||
      isTruthyFlag(query?.get?.('preview'));
    const effectiveBody = {
      ...(body || {}),
      ...(isTruthyFlag(query?.get?.('adminOverride')) ? { adminOverride: true } : {}),
      ...(query?.get?.('reason') ? { reason: query.get('reason') } : {}),
    };
    const caller = await this.#resolveCaller(principal, slug, {
      action: 'remove',
      body: effectiveBody,
      query,
    });
    const tenant = await this.tenants.mustExist(slug);
    const disabledPreview = await this.#checkPolicyForAction(
      slug,
      tenant,
      caller,
      principal,
      'remove',
      {
        preview,
        jobId,
      },
    );
    if (disabledPreview) return disabledPreview;
    const {
      job: existing,
      adminOverride,
      overrideReason,
    } = await this.#loadOwnedJob(slug, jobId, caller, principal, 'remove', {
      allowAdminOverride: true,
      body: effectiveBody,
    });
    const capabilities = await this.#buildCapabilities(slug, tenant, caller);

    if (preview) {
      return {
        status: 200,
        body: {
          preview: true,
          mutated: false,
          action: 'remove',
          allowed: true,
          denialReason: null,
          denialReasons: [],
          job: existing,
          capabilities,
        },
      };
    }

    const nowIso = new Date(this.now()).toISOString();
    const removed = await this.store.update({
      ...existing,
      status: 'removed',
      removedAt: nowIso,
      removedBy: caller.actor,
      updatedBy: caller.actor,
      updatedAt: nowIso,
    });

    await this.#auditEvent({
      slug,
      event: 'automation.removed',
      principal,
      subject: removed.id,
      data: {
        action: 'remove',
        outcome: 'allowed',
        tenantSlug: slug,
        actorSlug: principal?.slug || null,
        principalKind: principal?.kind || 'unknown',
        persona: caller.ownerPersona,
        ownerPersona: removed.ownerPersona,
        jobId: removed.id,
        jobName: removed.name,
        sideEffectClass: removed.sideEffectClass,
        adminOverride,
        ...(overrideReason ? { reason: overrideReason } : {}),
      },
    });
    const updatedCaps = await this.#buildCapabilities(slug, tenant, caller);
    return {
      status: 200,
      body: { removed: true, jobId: removed.id, job: removed, capabilities: updatedCaps },
    };
  }
}
