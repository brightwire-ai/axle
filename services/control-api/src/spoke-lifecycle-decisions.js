// Spoke commissioning and decommissioning decision records.
// Approval is bound to a plan hash and never executes the lifecycle change.
// Off unless SPOKE_LIFECYCLE_DECISIONS_ENABLED=true.

import { createHash, randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { SLUG_RE } from './config.js';
import { HttpError } from './http.js';

export const LIFECYCLE_DIRECTIONS = Object.freeze(['commission', 'decommission']);
export const LIFECYCLE_SOURCES = Object.freeze(['fleet', 'api']);
export const LIFECYCLE_STATUSES = Object.freeze([
  'pending',
  'approved',
  'declined',
  'changes-requested',
  'executing',
  'blocked',
  'verified',
]);
export const LIFECYCLE_DECISIONS = Object.freeze(['approve', 'decline', 'request-changes']);

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const TEXT_MAX = 2000;

function requireEnabled(enabled) {
  if (!enabled) throw new HttpError(404, 'not found');
}

function isHubAdminHuman(principal) {
  return (
    principal?.kind === 'human' && principal.role === 'hub-admin' && principal.binding === 'hub'
  );
}

function canFile(principal) {
  return principal?.kind === 'hub' || isHubAdminHuman(principal);
}

function canRead(principal) {
  return principal?.kind === 'hub' || isHubAdminHuman(principal);
}

function textField(value, name, { required = false, max = TEXT_MAX } = {}) {
  if (value == null || value === '') {
    if (required) throw new HttpError(400, `${name} is required`);
    return '';
  }
  if (typeof value !== 'string') throw new HttpError(400, `${name} must be a string`);
  const trimmed = value.trim();
  if (required && !trimmed) throw new HttpError(400, `${name} is required`);
  if (trimmed.length > max) throw new HttpError(400, `${name} is too long`);
  return trimmed;
}

function objectField(value, name) {
  if (value == null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${name} must be an object`);
  }
  return value;
}

function listField(value, name) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new HttpError(400, `${name} must be an array`);
  return value;
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function planHash(plan) {
  return createHash('sha256').update(stableStringify(plan)).digest('hex');
}

function commissionChecks(raw) {
  const checks = objectField(raw, 'checks');
  return {
    access: textField(checks.access, 'checks.access', { required: true }),
    readiness: textField(checks.readiness, 'checks.readiness', { required: true }),
  };
}

function decommissionChecks(raw) {
  const checks = objectField(raw, 'checks');
  return {
    backupVerification: textField(checks.backupVerification, 'checks.backupVerification', {
      required: true,
    }),
    retention: textField(checks.retention, 'checks.retention', { required: true }),
    dependencies: textField(checks.dependencies, 'checks.dependencies', { required: true }),
    irreversibleSteps: textField(checks.irreversibleSteps, 'checks.irreversibleSteps', {
      required: true,
    }),
  };
}

export function normalizePlan(body) {
  const direction = textField(body.direction, 'direction', { required: true });
  if (!LIFECYCLE_DIRECTIONS.includes(direction)) {
    throw new HttpError(400, 'direction must be commission or decommission');
  }
  const source = textField(body.source, 'source', { required: true });
  if (!LIFECYCLE_SOURCES.includes(source)) {
    throw new HttpError(400, 'source must be fleet or api');
  }
  const spokeSlug = textField(body.spokeSlug, 'spokeSlug', { required: true, max: 32 });
  if (!SLUG_RE.test(spokeSlug)) throw new HttpError(400, 'invalid spokeSlug');
  const spokeId = textField(body.spokeId, 'spokeId', { required: true, max: 128 });
  if (!ID_RE.test(spokeId)) throw new HttpError(400, 'invalid spokeId');
  const plan = {
    direction,
    source,
    spokeSlug,
    spokeId,
    reason: textField(body.reason, 'reason', { required: true }),
    expectedCosts: objectField(body.expectedCosts, 'expectedCosts'),
    affectedResources: listField(body.affectedResources, 'affectedResources'),
    checks:
      direction === 'commission' ? commissionChecks(body.checks) : decommissionChecks(body.checks),
    evidence: {
      review: textField(body.evidence?.review, 'evidence.review', { max: 500 }),
      pullRequest: textField(body.evidence?.pullRequest, 'evidence.pullRequest', { max: 500 }),
      execution: textField(body.evidence?.execution, 'evidence.execution', { max: 500 }),
    },
  };
  return plan;
}

function requesterOf(principal) {
  if (principal?.kind === 'human') {
    return textField(principal.email || principal.subject, 'requester', {
      required: true,
      max: 200,
    });
  }
  return actorOf(principal);
}

function recordedDecision(row) {
  if (row.status === 'declined') return 'decline';
  if (row.status === 'changes-requested') return 'request-changes';
  if (['approved', 'executing', 'blocked', 'verified'].includes(row.status)) return 'approve';
  return '';
}

function publicRetired(tenant, decisions) {
  return {
    slug: tenant.slug,
    status: tenant.status,
    updatedAt: tenant.updatedAt ?? null,
    decisionIds: decisions.filter((row) => row.spokeSlug === tenant.slug).map((row) => row.id),
  };
}

function publicRow(row) {
  return {
    id: row.id,
    hubSlug: row.hubSlug,
    spokeSlug: row.spokeSlug,
    spokeId: row.spokeId,
    direction: row.direction,
    source: row.source,
    requester: row.requester,
    reason: row.reason,
    planRevision: row.planRevision,
    planHash: row.planHash,
    expectedCosts: row.expectedCosts,
    affectedResources: row.affectedResources,
    checks: row.checks,
    evidence: row.evidence,
    status: row.status,
    decisionActor: row.decisionActor,
    decisionAt: row.decisionAt,
    decisionReason: row.decisionReason,
    decisionPlanHash: row.decisionPlanHash,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class MemorySpokeLifecycleStore {
  constructor() {
    this.rows = new Map();
    this.byKey = new Map();
  }

  async insert(row) {
    if (this.byKey.has(row.idempotencyKey)) {
      const existing = this.rows.get(this.byKey.get(row.idempotencyKey));
      return { row: existing, inserted: false };
    }
    this.rows.set(row.id, { ...row });
    this.byKey.set(row.idempotencyKey, row.id);
    return { row: this.rows.get(row.id), inserted: true };
  }

  async get(id) {
    const row = this.rows.get(id);
    return row ? { ...row } : null;
  }

  async list() {
    return [...this.rows.values()]
      .map((row) => ({ ...row }))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }

  async update(id, patch, expected = {}) {
    const row = this.rows.get(id);
    if (!row) return null;
    if (expected.status && row.status !== expected.status) return null;
    if (expected.planHash && row.planHash !== expected.planHash) return null;
    Object.assign(row, patch, { updatedAt: patch.updatedAt || new Date().toISOString() });
    return { ...row };
  }
}

function mapPg(row) {
  if (!row) return null;
  return {
    id: row.id,
    hubSlug: row.hub_slug,
    spokeSlug: row.spoke_slug,
    spokeId: row.spoke_id,
    direction: row.direction,
    source: row.source,
    requester: row.requester,
    reason: row.reason,
    planRevision: row.plan_revision,
    planHash: row.plan_hash,
    plan: row.plan,
    expectedCosts: row.expected_costs,
    affectedResources: row.affected_resources,
    checks: row.checks,
    evidence: row.evidence,
    status: row.status,
    decisionActor: row.decision_actor,
    decisionAt: row.decision_at,
    decisionReason: row.decision_reason,
    decisionPlanHash: row.decision_plan_hash,
    idempotencyKey: row.idempotency_key,
    decisionIdempotencyKey: row.decision_idempotency_key,
    executionKey: row.execution_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PgSpokeLifecycleStore {
  constructor(pool) {
    this.pool = pool;
  }

  async insert(row) {
    const existing = await this.pool.query(
      'SELECT * FROM spoke_lifecycle_decisions WHERE idempotency_key = $1',
      [row.idempotencyKey],
    );
    if (existing.rows[0]) return { row: mapPg(existing.rows[0]), inserted: false };
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO spoke_lifecycle_decisions (
           id, hub_slug, spoke_slug, spoke_id, direction, source, requester, reason,
           plan_revision, plan_hash, plan, expected_costs, affected_resources, checks, evidence,
           status, idempotency_key
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
         RETURNING *`,
        [
          row.id,
          row.hubSlug,
          row.spokeSlug,
          row.spokeId,
          row.direction,
          row.source,
          row.requester,
          row.reason,
          row.planRevision,
          row.planHash,
          JSON.stringify(row.plan),
          JSON.stringify(row.expectedCosts),
          JSON.stringify(row.affectedResources),
          JSON.stringify(row.checks),
          JSON.stringify(row.evidence),
          row.status,
          row.idempotencyKey,
        ],
      );
      return { row: mapPg(rows[0]), inserted: true };
    } catch (err) {
      if (err?.code === '23505') {
        const again = await this.pool.query(
          'SELECT * FROM spoke_lifecycle_decisions WHERE idempotency_key = $1',
          [row.idempotencyKey],
        );
        if (again.rows[0]) return { row: mapPg(again.rows[0]), inserted: false };
      }
      throw err;
    }
  }

  async get(id) {
    const { rows } = await this.pool.query(
      'SELECT * FROM spoke_lifecycle_decisions WHERE id = $1',
      [id],
    );
    return mapPg(rows[0]);
  }

  async list() {
    const { rows } = await this.pool.query(
      'SELECT * FROM spoke_lifecycle_decisions ORDER BY created_at ASC, id ASC',
    );
    return rows.map(mapPg);
  }

  async update(id, patch, expected = {}) {
    const current = await this.get(id);
    if (!current) return null;
    const next = { ...current, ...patch };
    const { rows } = await this.pool.query(
      `UPDATE spoke_lifecycle_decisions SET
         reason = $2, plan_revision = $3, plan_hash = $4, plan = $5, expected_costs = $6,
         affected_resources = $7, checks = $8, evidence = $9, status = $10,
         decision_actor = $11, decision_at = $12, decision_reason = $13, decision_plan_hash = $14,
         decision_idempotency_key = $15, execution_key = $16, updated_at = now()
       WHERE id = $1 AND status = $17 AND plan_hash = $18
       RETURNING *`,
      [
        id,
        next.reason,
        next.planRevision,
        next.planHash,
        JSON.stringify(next.plan),
        JSON.stringify(next.expectedCosts),
        JSON.stringify(next.affectedResources),
        JSON.stringify(next.checks),
        JSON.stringify(next.evidence),
        next.status,
        next.decisionActor || '',
        next.decisionAt,
        next.decisionReason || '',
        next.decisionPlanHash || '',
        next.decisionIdempotencyKey || '',
        next.executionKey || '',
        expected.status || current.status,
        expected.planHash || current.planHash,
      ],
    );
    return mapPg(rows[0]);
  }
}

async function defaultExecutor() {
  return { ok: false, reason: 'execution is a separate operator action' };
}

export class SpokeLifecycleDecisions {
  constructor({
    store,
    audit,
    tenants = null,
    enabled = false,
    hubSlug = 'hub',
    executor = defaultExecutor,
    now = () => new Date(),
  }) {
    this.store = store;
    this.audit = audit;
    this.tenants = tenants;
    this.enabled = enabled === true;
    this.hubSlug = hubSlug;
    this.executor = executor;
    this.now = now;
  }

  #requireRead(principal) {
    requireEnabled(this.enabled);
    if (!canRead(principal)) throw new HttpError(403, 'hub admin required');
  }

  async #audit(event, principal, row, data = {}) {
    if (!this.audit?.append) return;
    await this.audit.append({
      slug: this.hubSlug,
      event,
      actor: actorOf(principal),
      subject: row.id,
      data: { spokeSlug: row.spokeSlug, direction: row.direction, planHash: row.planHash, ...data },
    });
  }

  async create(principal, body = {}) {
    requireEnabled(this.enabled);
    if (!canFile(principal)) throw new HttpError(403, 'hub admin required');
    const idempotencyKey = textField(body.idempotencyKey, 'idempotencyKey', { required: true });
    if (!KEY_RE.test(idempotencyKey)) throw new HttpError(400, 'invalid idempotencyKey');
    const plan = normalizePlan(body);
    const hash = planHash(plan);
    const now = this.now().toISOString();
    const row = {
      id: randomUUID(),
      hubSlug: this.hubSlug,
      spokeSlug: plan.spokeSlug,
      spokeId: plan.spokeId,
      direction: plan.direction,
      source: plan.source,
      requester: requesterOf(principal),
      reason: plan.reason,
      planRevision: 1,
      planHash: hash,
      plan,
      expectedCosts: plan.expectedCosts,
      affectedResources: plan.affectedResources,
      checks: plan.checks,
      evidence: plan.evidence,
      status: 'pending',
      decisionActor: '',
      decisionAt: null,
      decisionReason: '',
      decisionPlanHash: '',
      idempotencyKey,
      decisionIdempotencyKey: '',
      executionKey: '',
      createdAt: now,
      updatedAt: now,
    };
    const saved = await this.store.insert(row);
    if (saved.inserted) await this.#audit('spoke.lifecycle.requested', principal, saved.row);
    return publicRow(saved.row);
  }

  async list(principal, { history = false } = {}) {
    this.#requireRead(principal);
    const rows = await this.store.list();
    const allDecisions = rows.map(publicRow);
    const decisions = allDecisions.filter(
      (row) => history || row.status === 'pending' || row.status === 'changes-requested',
    );
    const retired = this.tenants
      ? (await this.tenants.list({ includeRetired: true }))
          .filter((tenant) => tenant.status === 'decommissioned')
          .map((tenant) => publicRetired(tenant, allDecisions))
      : [];
    return { decisions, retired };
  }

  async get(principal, id) {
    this.#requireRead(principal);
    const row = await this.store.get(id);
    if (!row) throw new HttpError(404, 'unknown decision');
    return publicRow(row);
  }

  async revisePlan(principal, id, body = {}) {
    requireEnabled(this.enabled);
    if (!canFile(principal)) throw new HttpError(403, 'hub admin required');
    const row = await this.store.get(id);
    if (!row) throw new HttpError(404, 'unknown decision');
    if (['executing', 'verified', 'declined'].includes(row.status)) {
      throw new HttpError(409, 'decision cannot be revised');
    }
    const plan = normalizePlan({
      ...row.plan,
      ...body,
      direction: row.direction,
      spokeSlug: row.spokeSlug,
      spokeId: row.spokeId,
      source: body.source || row.source,
    });
    const hash = planHash(plan);
    const invalidated = row.status === 'approved' || row.status === 'blocked';
    const next = await this.store.update(
      id,
      {
        reason: plan.reason,
        planRevision: row.planRevision + 1,
        planHash: hash,
        plan,
        expectedCosts: plan.expectedCosts,
        affectedResources: plan.affectedResources,
        checks: plan.checks,
        evidence: plan.evidence,
        status: 'pending',
        decisionActor: invalidated ? '' : row.decisionActor,
        decisionAt: invalidated ? null : row.decisionAt,
        decisionReason: invalidated ? '' : row.decisionReason,
        decisionPlanHash: invalidated ? '' : row.decisionPlanHash,
        executionKey: '',
      },
      { status: row.status, planHash: row.planHash },
    );
    if (!next) throw new HttpError(409, 'decision changed');
    await this.#audit('spoke.lifecycle.plan_changed', principal, next, {
      previousPlanHash: row.planHash,
    });
    return publicRow(next);
  }

  async decide(principal, id, body = {}) {
    requireEnabled(this.enabled);
    if (!isHubAdminHuman(principal)) throw new HttpError(403, 'verified hub admin required');
    const decision = textField(body.decision, 'decision', { required: true });
    if (!LIFECYCLE_DECISIONS.includes(decision)) {
      throw new HttpError(400, 'decision must be approve, decline, or request-changes');
    }
    const reviewedHash = textField(body.planHash, 'planHash', { required: true });
    if (!HASH_RE.test(reviewedHash)) throw new HttpError(400, 'invalid planHash');
    const idempotencyKey = textField(body.idempotencyKey, 'idempotencyKey', { required: true });
    if (!KEY_RE.test(idempotencyKey)) throw new HttpError(400, 'invalid idempotencyKey');
    const reason = textField(body.reason, 'reason', {
      required: decision !== 'approve',
    });
    const row = await this.store.get(id);
    if (!row) throw new HttpError(404, 'unknown decision');
    if (row.decisionIdempotencyKey === idempotencyKey) {
      if (recordedDecision(row) !== decision || row.decisionPlanHash !== reviewedHash) {
        throw new HttpError(409, 'idempotency key reused with a different decision');
      }
      return publicRow(row);
    }
    if (row.status !== 'pending' && row.status !== 'changes-requested') {
      throw new HttpError(409, 'decision already recorded');
    }
    if (reviewedHash !== row.planHash) throw new HttpError(409, 'plan hash does not match');
    const actor = actorOf(principal);
    if (decision === 'approve' && row.requester === (principal.email || principal.subject)) {
      throw new HttpError(403, 'requester cannot approve their own decision');
    }
    const status =
      decision === 'approve'
        ? 'approved'
        : decision === 'decline'
          ? 'declined'
          : 'changes-requested';
    const next = await this.store.update(
      id,
      {
        status,
        decisionActor: actor,
        decisionAt: this.now().toISOString(),
        decisionReason: reason,
        decisionPlanHash: reviewedHash,
        decisionIdempotencyKey: idempotencyKey,
      },
      { status: row.status, planHash: row.planHash },
    );
    if (!next) throw new HttpError(409, 'decision changed');
    const event =
      decision === 'approve'
        ? 'spoke.lifecycle.approved'
        : decision === 'decline'
          ? 'spoke.lifecycle.declined'
          : 'spoke.lifecycle.changes_requested';
    await this.#audit(event, principal, next, { reason });
    return publicRow(next);
  }

  async execute(principal, id, body = {}) {
    requireEnabled(this.enabled);
    if (!isHubAdminHuman(principal)) throw new HttpError(403, 'verified hub admin required');
    const idempotencyKey = textField(body.idempotencyKey, 'idempotencyKey', { required: true });
    if (!KEY_RE.test(idempotencyKey)) throw new HttpError(400, 'invalid idempotencyKey');
    const row = await this.store.get(id);
    if (!row) throw new HttpError(404, 'unknown decision');
    if (row.status === 'verified' && row.executionKey === idempotencyKey) return publicRow(row);
    if (row.status === 'verified') throw new HttpError(409, 'execution already verified');
    if (row.status !== 'approved' && row.status !== 'blocked') {
      throw new HttpError(409, 'execution requires an approved decision');
    }
    if (row.decisionPlanHash !== row.planHash) {
      throw new HttpError(409, 'approval is stale');
    }
    const started = await this.store.update(
      id,
      {
        status: 'executing',
        executionKey: idempotencyKey,
      },
      { status: row.status, planHash: row.planHash },
    );
    if (!started) throw new HttpError(409, 'decision changed');
    await this.#audit('spoke.lifecycle.execution_started', principal, started);
    let result;
    try {
      result = await this.executor(started);
    } catch (err) {
      result = { ok: false, reason: err?.message || 'execution failed' };
    }
    if (!result?.ok) {
      const blocked = await this.store.update(
        id,
        {
          status: 'blocked',
          decisionReason: textField(result?.reason || 'execution failed', 'reason'),
        },
        { status: 'executing', planHash: started.planHash },
      );
      if (!blocked) throw new HttpError(409, 'decision changed');
      await this.#audit('spoke.lifecycle.execution_blocked', principal, blocked, {
        reason: blocked.decisionReason,
      });
      return publicRow(blocked);
    }
    const verified = await this.store.update(
      id,
      { status: 'verified' },
      { status: 'executing', planHash: started.planHash },
    );
    if (!verified) throw new HttpError(409, 'decision changed');
    await this.#audit('spoke.lifecycle.execution_verified', principal, verified);
    return publicRow(verified);
  }
}
