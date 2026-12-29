// AX6 Hub Admin Assistant plans, kit-authz.v1 authorization envelopes,
// transactional outbox, approval verification, and server-side executors
// (docs/prd/hub-admin-assistant-kit-prd.md sections 7.1-7.5, 7.7, 9.7-9.9, A4-A7, A11, A12).

import { randomUUID } from 'node:crypto';
import {
  buildApprovalAuditData,
  enqueueApprovalResumed,
  HTTP_APPROVAL_SURFACES,
} from './approval-events.js';
import { assertApproverAllowed, classifyActionTier } from './approval-tiers.js';
import { isRestrictedAssistantPrincipal } from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { createCloudPowerExecutors } from './cloud/power-runner.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import {
  buildAuthorizationEnvelope,
  CLOUD_POWER_FORBIDDEN_TARGET_KEYS,
  CLOUD_POWER_RESUME_ROUTES,
  compareReleaseVersions,
  DEFAULT_PLAN_TTL_SECONDS,
  DEFAULT_ROLLOUT_COOLDOWN_SECONDS,
  DEFAULT_SECURITY_FLOOR_VERSION,
  DIGEST_RE,
  findProtectedPaths,
  formatPlanCardComment,
  formatPlanPost,
  hashEnvelope,
  isAutoRunDisallowed,
  isMutableReleaseRef,
  KIT_ACTIONS,
  MAX_PLAN_TTL_SECONDS,
  neverAutoRun,
  parseCardPlanCommand,
  parsePlanCommand,
  validateActionParams,
  verifyEnvelopeHash,
} from './plans-contract.js';

/**
 * Thrown by a server or workflow executor when the external side effect may have
 * occurred and the terminal result was lost (e.g., transport timeout after send).
 * Causes the plan to move to `unknown` (never automatically retried; reconciled instead).
 */
export class AmbiguousExecutionError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'AmbiguousExecutionError';
    this.detail = detail;
  }
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function parseMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const n = Date.parse(String(v || ''));
  return Number.isFinite(n) ? n : Number.NaN;
}

function clone(obj) {
  return obj == null ? obj : JSON.parse(JSON.stringify(obj));
}

function defaultPolicyShape(raw) {
  if (!raw || typeof raw !== 'object') {
    return { valid: false, error: 'operator policy is missing or invalid' };
  }
  if (
    raw.valid === false ||
    raw.stale === true ||
    (Array.isArray(raw.errors) && raw.errors.length > 0)
  ) {
    return {
      valid: false,
      error:
        raw.error ||
        (raw.stale === true
          ? 'operator policy is stale and grants nothing'
          : `operator policy invalid: ${(raw.errors || []).join('; ')}`),
    };
  }
  const policy =
    raw.resolved && typeof raw.resolved === 'object'
      ? raw.resolved
      : raw.policy && typeof raw.policy === 'object'
        ? raw.policy
        : raw;
  const resolvedSha = String(raw.resolvedSha || raw.sha || policy.resolvedSha || '').trim();
  if (!resolvedSha) {
    return { valid: false, error: 'operator policy resolvedSha is missing' };
  }
  const securityFloorVersion = String(
    raw.securityFloorVersion || policy.securityFloorVersion || DEFAULT_SECURITY_FLOOR_VERSION,
  );
  const actions = policy.actions && typeof policy.actions === 'object' ? policy.actions : {};
  const plansCfg = policy.plans && typeof policy.plans === 'object' ? policy.plans : {};
  const releaseCfg = policy.release && typeof policy.release === 'object' ? policy.release : {};
  const rawTtl = Number(plansCfg.ttlSeconds ?? plansCfg.ttl_seconds ?? DEFAULT_PLAN_TTL_SECONDS);
  const ttlSeconds = Number.isFinite(rawTtl)
    ? Math.max(60, Math.min(MAX_PLAN_TTL_SECONDS, Math.floor(rawTtl)))
    : DEFAULT_PLAN_TTL_SECONDS;
  const rawCooldown = Number(
    actions.cooldownSeconds ?? actions.cooldown_seconds ?? DEFAULT_ROLLOUT_COOLDOWN_SECONDS,
  );
  const cooldownSeconds = Number.isFinite(rawCooldown) && rawCooldown >= 0 ? rawCooldown : 1800;
  const extraProtectedPaths = Array.isArray(policy.assistant_merge?.protected_paths)
    ? policy.assistant_merge.protected_paths
    : Array.isArray(policy.protected_paths)
      ? policy.protected_paths
      : [];

  return {
    valid: true,
    resolvedSha,
    securityFloorVersion,
    ttlSeconds,
    cooldownSeconds,
    allowedActions: Array.isArray(actions.allow) ? actions.allow : [],
    autoRun: Array.isArray(actions.auto_run) ? actions.auto_run : [],
    targets: actions.targets && typeof actions.targets === 'object' ? actions.targets : {},
    extraProtectedPaths,
    release: {
      signer: typeof releaseCfg.signer === 'string' ? releaseCfg.signer.trim() : '',
      issuer: typeof releaseCfg.issuer === 'string' ? releaseCfg.issuer.trim() : '',
    },
    assistantMerge:
      policy.assistant_merge && typeof policy.assistant_merge === 'object'
        ? policy.assistant_merge
        : { class_a: 'never', class_b: 'never', core: 'never' },
  };
}

/**
 * Build the complete AX8 audit record payload (PRD 9.12):
 * always carries requester, approver, authorizer, executor, outcome, policySha, kitVersion,
 * tier, planId, and planHash so no privileged transition or denial omits provenance.
 */
function buildPlanAuditData(
  plan,
  {
    outcome,
    requester = null,
    approver = undefined,
    authorizer = undefined,
    executor = null,
    tier = null,
    kitVersion = '1.0.0',
    extra = {},
  } = {},
) {
  const env = plan?.envelope || {};
  return {
    planId: plan?.id || null,
    planHash: plan?.planHash || null,
    n: plan?.n ?? null,
    actionId: plan?.actionId || env?.action?.id || null,
    requester: requester ?? env?.requester?.principal ?? plan?.requester ?? '',
    approver: approver !== undefined ? approver : (plan?.approverSubject ?? null),
    authorizer: authorizer !== undefined ? authorizer : (plan?.authorizer ?? null),
    executor: executor ?? env?.audience ?? (plan?.actionId ? `server:${plan.actionId}` : ''),
    outcome: String(outcome || 'unknown'),
    policySha: env?.policy?.resolvedSha || '',
    kitVersion: String(kitVersion || '1.0.0'),
    tier: tier ?? env?.requester?.tier ?? 'unknown',
    ...extra,
  };
}

/**
 * Optional write-only independent audit sink (AX8, PRD 9.12).
 * Posts immutable audit JSON records to a separately controlled endpoint (customer log workspace
 * or independent audit collector) with optional bearer token. Throws on non-2xx or timeout so
 * the outbox retries and surfaces backlog.
 */
export function createIndependentAuditSink({
  url,
  token = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 10_000,
} = {}) {
  const endpoint = String(url || '').trim();
  if (!endpoint) return null;
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new Error(`independent audit sink URL must be http(s): ${endpoint}`);
  }
  const bearer = String(token || '').trim();
  return {
    url: endpoint,
    async write(record) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const headers = { 'content-type': 'application/json' };
        if (bearer) headers.authorization = `Bearer ${bearer}`;
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify(record),
          signal: controller.signal,
        });
        if (!res?.ok) {
          const text = typeof res?.text === 'function' ? await res.text() : '';
          throw new Error(
            `independent audit sink returned HTTP ${res?.status || 'error'}${text ? `: ${text.slice(0, 200)}` : ''}`,
          );
        }
        return { ok: true, status: res.status };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Render AX8 outbox audit backlog stats in Prometheus text exposition format. */
export function formatAuditBacklogPrometheus(stats = {}) {
  const pending = Number(stats.pending) || 0;
  const oldest = Number(stats.oldestPendingAgeSeconds) || 0;
  const exported = Number(stats.exported) || 0;
  const maxAttempts = Number(stats.maxAttempts) || 0;
  return [
    '# HELP axle_assistant_audit_outbox_pending Pending assistant plan audit_export outbox rows.',
    '# TYPE axle_assistant_audit_outbox_pending gauge',
    `axle_assistant_audit_outbox_pending ${pending}`,
    '# HELP axle_assistant_audit_outbox_oldest_age_seconds Age in seconds of the oldest pending audit_export outbox row.',
    '# TYPE axle_assistant_audit_outbox_oldest_age_seconds gauge',
    `axle_assistant_audit_outbox_oldest_age_seconds ${oldest}`,
    '# HELP axle_assistant_audit_outbox_exported_total Completed assistant plan audit_export outbox rows.',
    '# TYPE axle_assistant_audit_outbox_exported_total counter',
    `axle_assistant_audit_outbox_exported_total ${exported}`,
    '# HELP axle_assistant_audit_outbox_max_attempts Highest retry attempt count among pending audit_export outbox rows.',
    '# TYPE axle_assistant_audit_outbox_max_attempts gauge',
    `axle_assistant_audit_outbox_max_attempts ${maxAttempts}`,
    '',
  ].join('\n');
}

/**
 * In-memory atomic store for `assistant_plans` and `assistant_outbox` (unit tests & fixtures).
 * Mirrors every uniqueness, CAS, fencing-token, and transactional outbox invariant of PgPlansStore.
 */
export class MemoryPlansStore {
  constructor() {
    this.plans = new Map();
    this.outbox = new Map();
    this.approvalRefs = new Set();
    this.executionKeys = new Set();
    this.failNextWrite = null;
  }

  _checkFault(op) {
    if (typeof this.failNextWrite === 'function') {
      const err = this.failNextWrite(op);
      if (err) throw err;
    } else if (this.failNextWrite) {
      const err = this.failNextWrite;
      this.failNextWrite = null;
      throw err instanceof Error ? err : new Error(String(err));
    }
  }

  async nextNumber({ threadRef, cardId }) {
    let max = 0;
    for (const p of this.plans.values()) {
      const sameThread = threadRef && p.threadRef === threadRef;
      const sameCard = !threadRef && cardId && p.cardId === cardId;
      if ((sameThread || sameCard) && p.n > max) max = p.n;
    }
    return max + 1;
  }

  async createPlan(row) {
    this._checkFault('createPlan');
    if (this.plans.has(row.id)) throw new Error(`duplicate plan id ${row.id}`);
    const stored = clone(row);
    this.plans.set(stored.id, stored);
    return clone(stored);
  }

  async markPublished(planId, { postRef, publishedAt, now }) {
    this._checkFault('markPublished');
    const row = this.plans.get(planId);
    if (row?.state !== 'publishing') return null;
    row.state = 'open';
    row.postRef = postRef || null;
    row.publishedAt = publishedAt;
    row.updatedAt = iso(now);
    return clone(row);
  }

  async approvePlan({
    planId,
    approvalMessageRef = null,
    approverSubject = null,
    authorizer,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    this._checkFault('approvePlan');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'open') return { ok: false, reason: `invalid_state:${row.state}` };
    if (approvalMessageRef && this.approvalRefs.has(approvalMessageRef)) {
      return { ok: false, reason: 'approval_message_reused' };
    }
    const prev = clone(row);
    const addedOutboxIds = [];
    try {
      row.state = 'approved';
      row.approvalMessageRef = approvalMessageRef;
      row.approverSubject = approverSubject;
      row.authorizer = authorizer;
      row.updatedAt = iso(now);
      if (approvalMessageRef) this.approvalRefs.add(approvalMessageRef);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        this.outbox.set(oid, {
          id: oid,
          planId: row.id,
          kind: ev.kind,
          payload: clone(ev.payload || {}),
          state: 'pending',
          leaseToken: null,
          leaseExpiresAt: null,
          attempts: 0,
          lastError: null,
          createdAt: iso(now),
          updatedAt: iso(now),
        });
        addedOutboxIds.push(oid);
      }
      if (typeof beforeCommit === 'function') await beforeCommit(clone(row));
      return { ok: true, plan: clone(row), outboxIds: addedOutboxIds };
    } catch (err) {
      // Atomic rollback on fault (PRD A12).
      this.plans.set(planId, prev);
      if (approvalMessageRef) this.approvalRefs.delete(approvalMessageRef);
      for (const oid of addedOutboxIds) this.outbox.delete(oid);
      throw err;
    }
  }

  async closePlan({
    planId,
    allowedStates = ['open'],
    targetState = 'closed',
    reason = '',
    actor = '',
    outboxEvents = [],
    now,
  }) {
    this._checkFault('closePlan');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (!allowedStates.includes(row.state)) {
      return { ok: false, reason: `invalid_state:${row.state}` };
    }
    row.state = targetState;
    row.result = { ...(row.result || {}), closedBy: actor, reason };
    row.updatedAt = iso(now);
    for (const ev of outboxEvents) {
      const oid = ev.id || randomUUID();
      this.outbox.set(oid, {
        id: oid,
        planId: row.id,
        kind: ev.kind,
        payload: clone(ev.payload || {}),
        state: 'pending',
        leaseToken: null,
        leaseExpiresAt: null,
        attempts: 0,
        lastError: null,
        createdAt: iso(now),
        updatedAt: iso(now),
      });
    }
    return { ok: true, plan: clone(row) };
  }

  async acquireExecutionLease({
    planId,
    leaseToken,
    leaseTtlMs = 120_000,
    executionKey,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    this._checkFault('acquireExecutionLease');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'approved') return { ok: false, reason: `invalid_state:${row.state}` };
    if (row.executionKey && row.executionKey !== executionKey) {
      return { ok: false, reason: 'execution_key_conflict' };
    }
    if (!row.executionKey && this.executionKeys.has(executionKey)) {
      return { ok: false, reason: 'execution_key_reused' };
    }
    const prev = clone(row);
    const hadKey = Boolean(row.executionKey);
    const addedOutboxIds = [];
    try {
      row.state = 'running';
      row.leaseToken = leaseToken;
      row.leaseExpiresAt = iso(now + leaseTtlMs);
      row.executionKey = row.executionKey || executionKey;
      this.executionKeys.add(row.executionKey);
      row.updatedAt = iso(now);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        this.outbox.set(oid, {
          id: oid,
          planId: row.id,
          kind: ev.kind,
          payload: clone(ev.payload || {}),
          state: 'pending',
          leaseToken: null,
          leaseExpiresAt: null,
          attempts: 0,
          lastError: null,
          createdAt: iso(now),
          updatedAt: iso(now),
        });
        addedOutboxIds.push(oid);
      }
      if (typeof beforeCommit === 'function') await beforeCommit(clone(row));
      return { ok: true, plan: clone(row), outboxIds: addedOutboxIds };
    } catch (err) {
      this.plans.set(planId, prev);
      if (!hadKey) this.executionKeys.delete(executionKey);
      for (const oid of addedOutboxIds) this.outbox.delete(oid);
      throw err;
    }
  }

  async completeExecution({
    planId,
    leaseToken,
    targetState,
    result,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    this._checkFault('completeExecution');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'running') return { ok: false, reason: `invalid_state:${row.state}` };
    if (row.leaseToken !== leaseToken) return { ok: false, reason: 'lease_fenced' };
    if (row.leaseExpiresAt && parseMs(row.leaseExpiresAt) < now) {
      return { ok: false, reason: 'lease_expired' };
    }
    const prev = clone(row);
    const addedOutboxIds = [];
    try {
      row.state = targetState;
      row.result = clone(result || {});
      row.updatedAt = iso(now);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        this.outbox.set(oid, {
          id: oid,
          planId: row.id,
          kind: ev.kind,
          payload: clone(ev.payload || {}),
          state: 'pending',
          leaseToken: null,
          leaseExpiresAt: null,
          attempts: 0,
          lastError: null,
          createdAt: iso(now),
          updatedAt: iso(now),
        });
        addedOutboxIds.push(oid);
      }
      if (typeof beforeCommit === 'function') await beforeCommit(clone(row));
      return { ok: true, plan: clone(row), outboxIds: addedOutboxIds };
    } catch (err) {
      this.plans.set(planId, prev);
      for (const oid of addedOutboxIds) this.outbox.delete(oid);
      throw err;
    }
  }

  async reconcileUnknown({ planId, targetState, result, actor, outboxEvents = [], now }) {
    this._checkFault('reconcileUnknown');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'unknown') return { ok: false, reason: `invalid_state:${row.state}` };
    row.state = targetState;
    row.result = { ...(row.result || {}), ...(result || {}), reconciledBy: actor };
    row.updatedAt = iso(now);
    for (const ev of outboxEvents) {
      const oid = ev.id || randomUUID();
      this.outbox.set(oid, {
        id: oid,
        planId: row.id,
        kind: ev.kind,
        payload: clone(ev.payload || {}),
        state: 'pending',
        leaseToken: null,
        leaseExpiresAt: null,
        attempts: 0,
        lastError: null,
        createdAt: iso(now),
        updatedAt: iso(now),
      });
    }
    return { ok: true, plan: clone(row) };
  }

  async getPlan(planId) {
    const row = this.plans.get(planId);
    return row ? clone(row) : null;
  }

  async listPlans({ threadRef = '', cardId = '', state = '', limit = 50 } = {}) {
    let items = [...this.plans.values()];
    if (threadRef) items = items.filter((p) => p.threadRef === threadRef);
    if (cardId) items = items.filter((p) => p.cardId === cardId);
    if (state) items = items.filter((p) => p.state === state);
    items.sort((a, b) => parseMs(b.createdAt) - parseMs(a.createdAt));
    return items.slice(0, Math.min(100, Math.max(1, limit))).map(clone);
  }

  async powerRunSeen(runName) {
    if (this.powerRuns?.has(runName)) return true;
    for (const item of this.outbox.values()) {
      if (
        item.kind === 'audit' &&
        item.payload?.event === 'cloud-power.observed' &&
        item.payload?.subject === runName
      ) {
        return true;
      }
    }
    return false;
  }

  async notePowerRun(runName) {
    if (!this.powerRuns) this.powerRuns = new Set();
    this.powerRuns.add(runName);
  }

  async findOpenByScope({ threadRef = '', cardId = '' }) {
    return [...this.plans.values()]
      .filter((p) => {
        if (p.state !== 'open') return false;
        if (threadRef && p.threadRef === threadRef) return true;
        if (!threadRef && cardId && p.cardId === cardId) return true;
        return false;
      })
      .sort((a, b) => a.n - b.n)
      .map(clone);
  }

  async findByScopeAndNumber({ threadRef = '', cardId = '', n }) {
    const found = [...this.plans.values()].find((p) => {
      if (p.n !== n) return false;
      if (threadRef && p.threadRef === threadRef) return true;
      if (cardId && p.cardId === cardId) return true;
      return false;
    });
    return found ? clone(found) : null;
  }

  async listPendingOutbox(kind = '', limit = 50) {
    let items = [...this.outbox.values()].filter((o) => o.state === 'pending');
    if (kind) items = items.filter((o) => o.kind === kind);
    items.sort((a, b) => parseMs(a.createdAt) - parseMs(b.createdAt));
    return items.slice(0, limit).map(clone);
  }

  async markOutboxDone(id, now) {
    const o = this.outbox.get(id);
    if (!o) return false;
    o.state = 'done';
    o.updatedAt = iso(now);
    return true;
  }

  async enqueueOutbox({ id = null, planId, kind, payload = {}, now }) {
    this._checkFault('enqueueOutbox');
    const oid = id || randomUUID();
    const row = {
      id: oid,
      planId,
      kind,
      payload: clone(payload || {}),
      state: 'pending',
      leaseToken: null,
      leaseExpiresAt: null,
      attempts: 0,
      lastError: null,
      createdAt: iso(now),
      updatedAt: iso(now),
    };
    this.outbox.set(oid, row);
    return clone(row);
  }

  async recordOutboxAttempt(id, { error = '', payload = null, now }) {
    const o = this.outbox.get(id);
    if (!o) return false;
    o.attempts = (o.attempts || 0) + 1;
    o.lastError = String(error || '').slice(0, 1000);
    if (payload && typeof payload === 'object') o.payload = clone(payload);
    o.updatedAt = iso(now);
    return true;
  }

  async getAuditOutboxStats(now = Date.now()) {
    const items = [...this.outbox.values()].filter((o) => o.kind === 'audit');
    const pendingItems = items.filter((o) => o.state === 'pending');
    const exported = items.filter((o) => o.state === 'done').length;
    let oldestPendingAgeSeconds = 0;
    let maxAttempts = 0;
    for (const o of pendingItems) {
      const age = Math.max(0, Math.floor((now - parseMs(o.createdAt)) / 1000));
      if (age > oldestPendingAgeSeconds) oldestPendingAgeSeconds = age;
      if ((o.attempts || 0) > maxAttempts) maxAttempts = o.attempts || 0;
    }
    return {
      pending: pendingItems.length,
      exported,
      oldestPendingAgeSeconds,
      maxAttempts,
    };
  }

  async consumeWorkflowEnvelope({ planId, runId, now }) {
    this._checkFault('consumeWorkflowEnvelope');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'running' && row.state !== 'unknown') {
      return { ok: false, reason: `invalid_state:${row.state}` };
    }
    if (row.consumedRunId && row.consumedRunId !== runId) {
      return { ok: false, reason: 'envelope_already_consumed' };
    }
    row.consumedRunId = runId;
    row.updatedAt = iso(now);
    return { ok: true, plan: clone(row) };
  }

  async recordWorkflowResult({
    planId,
    runId,
    targetState,
    result,
    actor,
    outboxEvents = [],
    now,
  }) {
    this._checkFault('recordWorkflowResult');
    const row = this.plans.get(planId);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.state !== 'running' && row.state !== 'unknown') {
      return { ok: false, reason: `invalid_state:${row.state}` };
    }
    if (!row.consumedRunId || row.consumedRunId !== runId) {
      return { ok: false, reason: 'run_mismatch' };
    }
    row.state = targetState;
    row.result = { ...(row.result || {}), ...(result || {}), reportedBy: actor };
    row.updatedAt = iso(now);
    for (const ev of outboxEvents) {
      const oid = ev.id || randomUUID();
      this.outbox.set(oid, {
        id: oid,
        planId: row.id,
        kind: ev.kind,
        payload: clone(ev.payload || {}),
        state: 'pending',
        leaseToken: null,
        leaseExpiresAt: null,
        attempts: 0,
        lastError: null,
        createdAt: iso(now),
        updatedAt: iso(now),
      });
    }
    return { ok: true, plan: clone(row) };
  }
}

function mapPgPlanRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    hub: r.hub,
    threadRef: r.thread_ref || null,
    cardId: r.card_id || null,
    n: r.n,
    actionId: r.action_id,
    envelope: r.envelope,
    planHash: r.plan_hash,
    state: r.state,
    postRef: r.post_ref || null,
    publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
    approvalMessageRef: r.approval_message_ref || null,
    approverSubject: r.approver_subject || null,
    authorizer: r.authorizer || null,
    requester: r.requester,
    rowId: r.row_id || null,
    leaseToken: r.lease_token || null,
    leaseExpiresAt: r.lease_expires_at ? new Date(r.lease_expires_at).toISOString() : null,
    executionKey: r.execution_key || null,
    consumedRunId: r.consumed_run_id || null,
    result: r.result || null,
    expiresAt: new Date(r.expires_at).toISOString(),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/**
 * PostgreSQL-backed transactional store for `assistant_plans` and `assistant_outbox` (PRD 9.8, 9.12).
 */
export class PgPlansStore {
  constructor(pool) {
    this.pool = pool;
  }

  async _withTx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async nextNumber({ threadRef, cardId }) {
    if (threadRef) {
      const { rows } = await this.pool.query(
        'SELECT COALESCE(MAX(n), 0) AS max_n FROM assistant_plans WHERE thread_ref = $1',
        [threadRef],
      );
      return Number(rows[0]?.max_n || 0) + 1;
    }
    if (cardId) {
      const { rows } = await this.pool.query(
        'SELECT COALESCE(MAX(n), 0) AS max_n FROM assistant_plans WHERE card_id = $1',
        [cardId],
      );
      return Number(rows[0]?.max_n || 0) + 1;
    }
    return 1;
  }

  async createPlan(row) {
    const { rows } = await this.pool.query(
      `INSERT INTO assistant_plans
         (id, hub, thread_ref, card_id, n, action_id, envelope, plan_hash, state,
          post_ref, published_at, requester, row_id, expires_at, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        row.id,
        row.hub,
        row.threadRef || null,
        row.cardId || null,
        row.n,
        row.actionId,
        JSON.stringify(row.envelope),
        row.planHash,
        row.state,
        row.postRef || null,
        row.publishedAt || null,
        row.requester,
        row.rowId || null,
        row.expiresAt,
        row.createdAt,
        row.updatedAt,
      ],
    );
    return mapPgPlanRow(rows[0]);
  }

  async markPublished(planId, { postRef, publishedAt, now }) {
    const { rows } = await this.pool.query(
      `UPDATE assistant_plans
          SET state = 'open', post_ref = $2, published_at = $3, updated_at = $4
        WHERE id = $1 AND state = 'publishing'
       RETURNING *`,
      [planId, postRef || null, publishedAt, iso(now)],
    );
    return mapPgPlanRow(rows[0]);
  }

  async approvePlan({
    planId,
    approvalMessageRef = null,
    approverSubject = null,
    authorizer,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    return this._withTx(async (client) => {
      try {
        const { rows } = await client.query(
          `UPDATE assistant_plans
              SET state = 'approved',
                  approval_message_ref = $2,
                  approver_subject = $3,
                  authorizer = $4,
                  updated_at = $5
            WHERE id = $1 AND state = 'open'
           RETURNING *`,
          [planId, approvalMessageRef, approverSubject, authorizer, iso(now)],
        );
        if (!rows.length) {
          const cur = await client.query('SELECT state FROM assistant_plans WHERE id = $1', [
            planId,
          ]);
          return {
            ok: false,
            reason: cur.rows.length ? `invalid_state:${cur.rows[0].state}` : 'not_found',
          };
        }
        const plan = mapPgPlanRow(rows[0]);
        const outboxIds = [];
        for (const ev of outboxEvents) {
          const oid = ev.id || randomUUID();
          await client.query(
            `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
            [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
          );
          outboxIds.push(oid);
        }
        if (typeof beforeCommit === 'function') await beforeCommit(plan);
        return { ok: true, plan, outboxIds };
      } catch (err) {
        if (err?.code === '23505') {
          return { ok: false, reason: 'approval_message_reused' };
        }
        throw err;
      }
    });
  }

  async closePlan({
    planId,
    allowedStates = ['open'],
    targetState = 'closed',
    reason = '',
    actor = '',
    outboxEvents = [],
    now,
  }) {
    return this._withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE assistant_plans
            SET state = $2,
                result = COALESCE(result, '{}'::jsonb) || $3::jsonb,
                updated_at = $4
          WHERE id = $1 AND state = ANY($5::text[])
         RETURNING *`,
        [planId, targetState, JSON.stringify({ closedBy: actor, reason }), iso(now), allowedStates],
      );
      if (!rows.length) {
        const cur = await client.query('SELECT state FROM assistant_plans WHERE id = $1', [planId]);
        return {
          ok: false,
          reason: cur.rows.length ? `invalid_state:${cur.rows[0].state}` : 'not_found',
        };
      }
      const plan = mapPgPlanRow(rows[0]);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        await client.query(
          `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
          [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
        );
      }
      return { ok: true, plan };
    });
  }

  async acquireExecutionLease({
    planId,
    leaseToken,
    leaseTtlMs = 120_000,
    executionKey,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    try {
      return await this._withTx(async (client) => {
        const { rows } = await client.query(
          `UPDATE assistant_plans
              SET state = 'running',
                  lease_token = $2,
                  lease_expires_at = $3,
                  execution_key = COALESCE(execution_key, $4),
                  updated_at = $5
            WHERE id = $1 AND state = 'approved'
           RETURNING *`,
          [planId, leaseToken, iso(now + leaseTtlMs), executionKey, iso(now)],
        );
        if (!rows.length) {
          const cur = await client.query('SELECT state FROM assistant_plans WHERE id = $1', [
            planId,
          ]);
          return {
            ok: false,
            reason: cur.rows.length ? `invalid_state:${cur.rows[0].state}` : 'not_found',
          };
        }
        const plan = mapPgPlanRow(rows[0]);
        const outboxIds = [];
        for (const ev of outboxEvents) {
          const oid = ev.id || randomUUID();
          await client.query(
            `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
             VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
            [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
          );
          outboxIds.push(oid);
        }
        if (typeof beforeCommit === 'function') await beforeCommit(plan);
        return { ok: true, plan, outboxIds };
      });
    } catch (err) {
      if (err?.code === '23505') return { ok: false, reason: 'execution_key_reused' };
      throw err;
    }
  }

  async completeExecution({
    planId,
    leaseToken,
    targetState,
    result,
    outboxEvents = [],
    beforeCommit = null,
    now,
  }) {
    return this._withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE assistant_plans
            SET state = $3,
                result = $4::jsonb,
                updated_at = $5
          WHERE id = $1 AND state = 'running' AND lease_token = $2
            AND (lease_expires_at IS NULL OR lease_expires_at >= $5::timestamptz)
         RETURNING *`,
        [planId, leaseToken, targetState, JSON.stringify(result || {}), iso(now)],
      );
      if (!rows.length) return { ok: false, reason: 'lease_fenced' };
      const plan = mapPgPlanRow(rows[0]);
      const outboxIds = [];
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        await client.query(
          `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
          [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
        );
        outboxIds.push(oid);
      }
      if (typeof beforeCommit === 'function') await beforeCommit(plan);
      return { ok: true, plan, outboxIds };
    });
  }

  async reconcileUnknown({ planId, targetState, result, actor, outboxEvents = [], now }) {
    return this._withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE assistant_plans
            SET state = $2,
                result = COALESCE(result, '{}'::jsonb) || $3::jsonb,
                updated_at = $4
          WHERE id = $1 AND state = 'unknown'
         RETURNING *`,
        [planId, targetState, JSON.stringify({ ...(result || {}), reconciledBy: actor }), iso(now)],
      );
      if (!rows.length) return { ok: false, reason: 'invalid_state' };
      const plan = mapPgPlanRow(rows[0]);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        await client.query(
          `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
          [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
        );
      }
      return { ok: true, plan };
    });
  }

  async consumeWorkflowEnvelope({ planId, runId, now }) {
    return this._withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE assistant_plans
            SET consumed_run_id = $2,
                updated_at = $3
          WHERE id = $1
            AND state IN ('running', 'unknown')
            AND (consumed_run_id IS NULL OR consumed_run_id = $2)
         RETURNING *`,
        [planId, runId, iso(now)],
      );
      if (!rows.length) {
        const cur = await client.query(
          'SELECT state, consumed_run_id FROM assistant_plans WHERE id = $1',
          [planId],
        );
        if (!cur.rows.length) return { ok: false, reason: 'not_found' };
        if (cur.rows[0].consumed_run_id && cur.rows[0].consumed_run_id !== runId) {
          return { ok: false, reason: 'envelope_already_consumed' };
        }
        return { ok: false, reason: `invalid_state:${cur.rows[0].state}` };
      }
      return { ok: true, plan: mapPgPlanRow(rows[0]) };
    });
  }

  async recordWorkflowResult({
    planId,
    runId,
    targetState,
    result,
    actor,
    outboxEvents = [],
    now,
  }) {
    return this._withTx(async (client) => {
      const { rows } = await client.query(
        `UPDATE assistant_plans
            SET state = $3,
                result = COALESCE(result, '{}'::jsonb) || $4::jsonb,
                updated_at = $5
          WHERE id = $1
            AND state IN ('running', 'unknown')
            AND consumed_run_id = $2
         RETURNING *`,
        [
          planId,
          runId,
          targetState,
          JSON.stringify({ ...(result || {}), reportedBy: actor }),
          iso(now),
        ],
      );
      if (!rows.length) {
        const cur = await client.query(
          'SELECT state, consumed_run_id FROM assistant_plans WHERE id = $1',
          [planId],
        );
        if (!cur.rows.length) return { ok: false, reason: 'not_found' };
        if (cur.rows[0].consumed_run_id !== runId) return { ok: false, reason: 'run_mismatch' };
        return { ok: false, reason: `invalid_state:${cur.rows[0].state}` };
      }
      const plan = mapPgPlanRow(rows[0]);
      for (const ev of outboxEvents) {
        const oid = ev.id || randomUUID();
        await client.query(
          `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
           VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)`,
          [oid, plan.id, ev.kind, JSON.stringify(ev.payload || {}), iso(now)],
        );
      }
      return { ok: true, plan };
    });
  }

  async getPlan(planId) {
    const { rows } = await this.pool.query('SELECT * FROM assistant_plans WHERE id = $1', [planId]);
    return mapPgPlanRow(rows[0]);
  }

  async listPlans({ threadRef = '', cardId = '', state = '', limit = 50 } = {}) {
    const conds = [];
    const args = [];
    if (threadRef) {
      args.push(threadRef);
      conds.push(`thread_ref = $${args.length}`);
    }
    if (cardId) {
      args.push(cardId);
      conds.push(`card_id = $${args.length}`);
    }
    if (state) {
      args.push(state);
      conds.push(`state = $${args.length}`);
    }
    args.push(Math.min(100, Math.max(1, limit)));
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const { rows } = await this.pool.query(
      `SELECT * FROM assistant_plans ${where} ORDER BY created_at DESC LIMIT $${args.length}`,
      args,
    );
    return rows.map(mapPgPlanRow);
  }

  async powerRunSeen(runName) {
    const audit = await this.pool.query(
      `SELECT 1 FROM audit_events WHERE event = 'cloud-power.observed' AND subject = $1 LIMIT 1`,
      [runName],
    );
    if (audit.rowCount) return true;
    const box = await this.pool.query(
      `SELECT 1 FROM assistant_outbox
        WHERE kind = 'audit'
          AND payload->>'event' = 'cloud-power.observed'
          AND payload->>'subject' = $1
        LIMIT 1`,
      [runName],
    );
    return box.rowCount > 0;
  }

  async notePowerRun() {}

  async findOpenByScope({ threadRef = '', cardId = '' }) {
    if (threadRef) {
      const { rows } = await this.pool.query(
        `SELECT * FROM assistant_plans WHERE thread_ref = $1 AND state = 'open' ORDER BY n ASC`,
        [threadRef],
      );
      return rows.map(mapPgPlanRow);
    }
    if (cardId) {
      const { rows } = await this.pool.query(
        `SELECT * FROM assistant_plans WHERE card_id = $1 AND state = 'open' ORDER BY n ASC`,
        [cardId],
      );
      return rows.map(mapPgPlanRow);
    }
    return [];
  }

  async findByScopeAndNumber({ threadRef = '', cardId = '', n }) {
    if (threadRef) {
      const { rows } = await this.pool.query(
        'SELECT * FROM assistant_plans WHERE thread_ref = $1 AND n = $2 LIMIT 1',
        [threadRef, n],
      );
      return mapPgPlanRow(rows[0]);
    }
    if (cardId) {
      const { rows } = await this.pool.query(
        'SELECT * FROM assistant_plans WHERE card_id = $1 AND n = $2 LIMIT 1',
        [cardId, n],
      );
      return mapPgPlanRow(rows[0]);
    }
    return null;
  }

  async listPendingOutbox(kind = '', limit = 50) {
    const args = [];
    let sql = `SELECT * FROM assistant_outbox WHERE state = 'pending'`;
    if (kind) {
      args.push(kind);
      sql += ` AND kind = $${args.length}`;
    }
    args.push(limit);
    sql += ` ORDER BY created_at ASC LIMIT $${args.length}`;
    const { rows } = await this.pool.query(sql, args);
    return rows.map((r) => ({
      id: r.id,
      planId: r.plan_id,
      kind: r.kind,
      payload: r.payload,
      state: r.state,
      attempts: r.attempts,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  async markOutboxDone(id, now) {
    const res = await this.pool.query(
      `UPDATE assistant_outbox SET state = 'done', updated_at = $2 WHERE id = $1`,
      [id, iso(now)],
    );
    return res.rowCount > 0;
  }

  async enqueueOutbox({ id = null, planId, kind, payload = {}, now }) {
    const oid = id || randomUUID();
    const { rows } = await this.pool.query(
      `INSERT INTO assistant_outbox (id, plan_id, kind, payload, state, created_at, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, 'pending', $5, $5)
       RETURNING *`,
      [oid, planId, kind, JSON.stringify(payload || {}), iso(now)],
    );
    const r = rows[0];
    return {
      id: r.id,
      planId: r.plan_id,
      kind: r.kind,
      payload: r.payload,
      state: r.state,
      attempts: r.attempts,
      createdAt: new Date(r.created_at).toISOString(),
    };
  }

  async recordOutboxAttempt(id, { error = '', payload = null, now }) {
    const res = await this.pool.query(
      `UPDATE assistant_outbox
          SET attempts = attempts + 1,
              last_error = $2,
              payload = COALESCE($3::jsonb, payload),
              updated_at = $4
        WHERE id = $1`,
      [id, String(error || '').slice(0, 1000), payload ? JSON.stringify(payload) : null, iso(now)],
    );
    return res.rowCount > 0;
  }

  async getAuditOutboxStats(now = Date.now()) {
    const { rows } = await this.pool.query(
      `SELECT
          COUNT(*) FILTER (WHERE state = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE state = 'done')::int AS exported,
          COALESCE(MAX(attempts) FILTER (WHERE state = 'pending'), 0)::int AS max_attempts,
          MIN(created_at) FILTER (WHERE state = 'pending') AS oldest_pending_at
         FROM assistant_outbox
        WHERE kind = 'audit'`,
    );
    const r = rows[0] || {};
    const oldestMs = r.oldest_pending_at ? Date.parse(r.oldest_pending_at) : Number.NaN;
    const oldestPendingAgeSeconds = Number.isFinite(oldestMs)
      ? Math.max(0, Math.floor((now - oldestMs) / 1000))
      : 0;
    return {
      pending: Number(r.pending) || 0,
      exported: Number(r.exported) || 0,
      oldestPendingAgeSeconds,
      maxAttempts: Number(r.max_attempts) || 0,
    };
  }
}

function checkRolloutTargetPolicy(actionId, params, policy) {
  const cfg = policy.targets?.[actionId] || {};
  const namespaces = Array.isArray(cfg.namespaces) ? cfg.namespaces : [];
  if (!namespaces.length || !namespaces.includes(params.namespace)) {
    throw new HttpError(
      403,
      `namespace ${params.namespace} is not in policy.actions.targets.${actionId}.namespaces`,
    );
  }
  const exclude = Array.isArray(cfg.exclude) ? cfg.exclude : [];
  if (
    exclude.includes(params.deployment) ||
    exclude.includes(`${params.namespace}/${params.deployment}`)
  ) {
    throw new HttpError(
      403,
      `deployment ${params.namespace}/${params.deployment} is excluded by policy`,
    );
  }
}

function checkArgoTargetPolicy(actionId, params, policy) {
  const cfg = policy.targets?.[actionId] || {};
  const apps = Array.isArray(cfg.apps) ? cfg.apps : [];
  if (!apps.length || (!apps.includes(params.app) && !apps.includes('*'))) {
    throw new HttpError(403, `app ${params.app} is not in policy.actions.targets.${actionId}.apps`);
  }
  const exclude = Array.isArray(cfg.exclude) ? cfg.exclude : [];
  if (exclude.includes(params.app)) {
    throw new HttpError(403, `app ${params.app} is excluded by policy`);
  }
}

function checkMergePolicy(mergeClass, policy) {
  const m = policy.assistantMerge || {};
  const key =
    mergeClass === 'a' || mergeClass === 'green'
      ? 'class_a'
      : mergeClass === 'b'
        ? 'class_b'
        : 'core';
  const mode = String(m[key] || 'never').toLowerCase();
  if (mode === 'never' || (mode !== 'plan' && mode !== 'allow')) {
    return { ok: false, reason: `assistant_merge.${key} is ${mode}` };
  }
  return { ok: true, mode };
}

/**
 * Built-in server-side executors for AX6 (PRD 7.1, 7.4, 9.7, 9.9):
 * - `aks-rollout-restart`, `gke-rollout-restart`
 * - ST-D9 wrappers: `argocd-hard-refresh`, `force-sync`, `argocd-sync`
 * - `merge-pr` at head SHA (enforcing security-floor protected paths + renames)
 */
export function createServerExecutors({
  kube = null,
  github = null,
  releases = null,
  classifyMergeClass = null,
  argocdNamespace = 'argocd',
  now = Date.now,
  power = null,
} = {}) {
  const makeRolloutExecutor = (actionId) => ({
    async resolveTarget(params, policy) {
      checkRolloutTargetPolicy(actionId, params, policy);
      if (!kube?.getDeployment) throw new HttpError(503, 'kubernetes client is not configured');
      const dep = await kube.getDeployment(params.namespace, params.deployment);
      if (!dep?.metadata?.uid) {
        throw new HttpError(404, `deployment ${params.namespace}/${params.deployment} not found`);
      }
      const available = Number(dep.status?.availableReplicas ?? 0);
      if (available < 1) {
        throw new HttpError(
          409,
          `precondition failed: availableReplicas is ${available} (requires >= 1)`,
        );
      }
      const lastRestarted =
        dep.spec?.template?.metadata?.annotations?.['kubectl.kubernetes.io/restartedAt'] || null;
      if (lastRestarted && policy.cooldownSeconds > 0) {
        const lastMs = parseMs(lastRestarted);
        if (Number.isFinite(lastMs) && now() - lastMs < policy.cooldownSeconds * 1000) {
          throw new HttpError(
            409,
            `precondition failed: rollout cooldown active (${policy.cooldownSeconds}s)`,
          );
        }
      }
      return {
        targets: {
          namespace: params.namespace,
          deployment: params.deployment,
          deploymentUid: dep.metadata.uid,
        },
        preconditions: {
          availableReplicas: available,
          lastRestartedAt: lastRestarted,
        },
      };
    },
    async execute(envelope, policy, executionKey) {
      const { namespace, deployment } = envelope.params;
      checkRolloutTargetPolicy(actionId, envelope.params, policy);
      if (!kube?.getDeployment || !kube?.patchDeploymentRestart) {
        return { outcome: 'failed', reason: 'kubernetes_unconfigured' };
      }
      const dep = await kube.getDeployment(namespace, deployment);
      if (!dep?.metadata?.uid || dep.metadata.uid !== envelope.targets.deploymentUid) {
        return {
          outcome: 'failed',
          reason: 'stale_target',
          detail: 'deployment UID changed since plan approval',
        };
      }
      const available = Number(dep.status?.availableReplicas ?? 0);
      if (available < 1) {
        return {
          outcome: 'failed',
          reason: 'precondition_failed',
          detail: `availableReplicas=${available}`,
        };
      }
      const restartedAt = iso(now());
      await kube.patchDeploymentRestart(namespace, deployment, restartedAt);
      return {
        outcome: 'done',
        detail: {
          namespace,
          deployment,
          deploymentUid: dep.metadata.uid,
          restartedAt,
          executionKey,
        },
      };
    },
    async reconcile(envelope) {
      if (!kube?.getDeployment) return { settled: false };
      const { namespace, deployment } = envelope.params;
      const dep = await kube.getDeployment(namespace, deployment);
      const restartedAt =
        dep?.spec?.template?.metadata?.annotations?.['kubectl.kubernetes.io/restartedAt'] || null;
      if (
        restartedAt &&
        restartedAt !== envelope.preconditions?.lastRestartedAt &&
        dep?.metadata?.uid === envelope.targets?.deploymentUid
      ) {
        return { settled: true, targetState: 'done', detail: { restartedAt } };
      }
      return { settled: false };
    },
  });

  const makeArgoExecutor = (actionId, mode) => ({
    async resolveTarget(params, policy) {
      checkArgoTargetPolicy(actionId, params, policy);
      if (!kube?.getArgoApplication) {
        throw new HttpError(503, 'kubernetes Argo CD client is not configured');
      }
      const app = await kube.getArgoApplication(argocdNamespace, params.app);
      if (!app?.metadata?.uid) {
        throw new HttpError(404, `Argo CD Application ${params.app} not found`);
      }
      return {
        targets: {
          argocdNamespace,
          app: params.app,
          appUid: app.metadata.uid,
        },
        preconditions: {
          syncStatus: app.status?.sync?.status || 'Unknown',
          healthStatus: app.status?.health?.status || 'Unknown',
        },
      };
    },
    async execute(envelope, policy, executionKey) {
      const { app, prune } = envelope.params;
      checkArgoTargetPolicy(actionId, envelope.params, policy);
      if (!kube?.getArgoApplication)
        return { outcome: 'failed', reason: 'kubernetes_unconfigured' };
      const live = await kube.getArgoApplication(argocdNamespace, app);
      if (!live?.metadata?.uid || live.metadata.uid !== envelope.targets.appUid) {
        return {
          outcome: 'failed',
          reason: 'stale_target',
          detail: 'Argo Application UID changed',
        };
      }
      if (mode === 'refresh') {
        await kube.patchArgoApplicationRefresh(argocdNamespace, app);
      } else {
        await kube.patchArgoApplicationSync(argocdNamespace, app, {
          prune: Boolean(prune),
          refresh: mode === 'force-sync',
        });
      }
      return { outcome: 'done', detail: { app, mode, executionKey } };
    },
    async reconcile(envelope) {
      if (!kube?.getArgoApplication) return { settled: false };
      const live = await kube.getArgoApplication(argocdNamespace, envelope.params.app);
      const phase = live?.status?.operationState?.phase || '';
      if (phase === 'Succeeded') return { settled: true, targetState: 'done', detail: { phase } };
      if (phase === 'Failed' || phase === 'Error') {
        return { settled: true, targetState: 'failed', detail: { phase } };
      }
      return { settled: false };
    },
  });

  const mergePrExecutor = {
    async resolveTarget(params, policy) {
      const cfg = policy.targets?.['merge-pr'] || {};
      const reposAllowed = Array.isArray(cfg.repos) ? cfg.repos : [];
      if (
        !reposAllowed.length ||
        (!reposAllowed.includes(params.repo) && !reposAllowed.includes('*'))
      ) {
        throw new HttpError(
          403,
          `repo ${params.repo} is not in policy.actions.targets.merge-pr.repos`,
        );
      }
      if (!github?.pullRequest || !github?.pullRequestFiles) {
        throw new HttpError(503, 'github client is not configured');
      }
      const pr = await github.pullRequest(params.repo, params.number);
      if (pr?.state !== 'open' || pr.merged) {
        throw new HttpError(409, `pull request ${params.repo}#${params.number} is not open`);
      }
      if (pr.draft) {
        throw new HttpError(409, `pull request ${params.repo}#${params.number} is a draft`);
      }
      if (pr.headSha !== params.sha) {
        throw new HttpError(
          409,
          `head SHA mismatch: pull request is at ${pr.headSha}, requested ${params.sha}`,
        );
      }
      const files = await github.pullRequestFiles(params.repo, params.number);
      const protectedHits = findProtectedPaths(files, policy.extraProtectedPaths);
      if (protectedHits.length > 0) {
        throw new HttpError(
          403,
          `merge-pr refused: touches protected set (${protectedHits.slice(0, 5).join(', ')})`,
        );
      }
      const mergeClass =
        typeof classifyMergeClass === 'function'
          ? await classifyMergeClass(params.repo, files)
          : 'b';
      const mergeCheck = checkMergePolicy(mergeClass, policy);
      if (!mergeCheck.ok) {
        throw new HttpError(403, `merge-pr refused: ${mergeCheck.reason}`);
      }
      return {
        targets: {
          repo: params.repo,
          number: params.number,
          headSha: pr.headSha,
          mergeClass,
        },
        preconditions: {
          draft: false,
          protectedHits: [],
          fileCount: Array.isArray(files) ? files.length : 0,
        },
      };
    },
    async execute(envelope, policy, executionKey) {
      const { repo, number } = envelope.params;
      if (!github?.pullRequest || !github?.pullRequestFiles || !github?.mergePullRequest) {
        return { outcome: 'failed', reason: 'github_unconfigured' };
      }
      const pr = await github.pullRequest(repo, number);
      if (pr?.state !== 'open' || pr.merged) {
        return { outcome: 'failed', reason: 'pr_not_open' };
      }
      if (pr.headSha !== envelope.targets.headSha) {
        return {
          outcome: 'failed',
          reason: 'stale_target',
          detail: `head moved from ${envelope.targets.headSha} to ${pr.headSha}`,
        };
      }
      const files = await github.pullRequestFiles(repo, number);
      const protectedHits = findProtectedPaths(files, policy.extraProtectedPaths);
      if (protectedHits.length > 0) {
        return {
          outcome: 'failed',
          reason: 'protected_path',
          detail: `touches protected set: ${protectedHits.slice(0, 5).join(', ')}`,
        };
      }
      const mergeClass =
        typeof classifyMergeClass === 'function' ? await classifyMergeClass(repo, files) : 'b';
      const mergeCheck = checkMergePolicy(mergeClass, policy);
      if (!mergeCheck.ok) {
        return { outcome: 'failed', reason: 'policy_refused', detail: mergeCheck.reason };
      }
      const merged = await github.mergePullRequest(repo, number, {
        sha: envelope.targets.headSha,
        method: 'squash',
      });
      return {
        outcome: 'done',
        detail: {
          repo,
          number,
          headSha: envelope.targets.headSha,
          mergeCommitSha: merged?.sha || null,
          executionKey,
        },
      };
    },
    async reconcile(envelope) {
      if (!github?.pullRequest) return { settled: false };
      const pr = await github.pullRequest(envelope.params.repo, envelope.params.number);
      if (pr?.merged) {
        return {
          settled: true,
          targetState: 'done',
          detail: { mergeCommitSha: pr.mergeCommitSha || null },
        };
      }
      if (pr && pr.state !== 'open') {
        return { settled: true, targetState: 'failed', detail: { state: pr.state } };
      }
      return { settled: false };
    },
  };

  // AX9 (PRD 9.9, A14): fleet-adopt-release workflow executor.
  // Dispatches ONLY the policy-allowlisted fleet adopt-release workflow at its pinned ref,
  // refusing mutable aliases, wrong signer/issuer, unapproved downgrades, and duplicate execution keys.
  const dispatchedKeys = new Set();
  const checkAdoptPolicy = (params, policy) => {
    const cfg = policy.targets?.['fleet-adopt-release'] || {};
    const reposAllowed = Array.isArray(cfg.repos) ? cfg.repos : [];
    if (!reposAllowed.length || !reposAllowed.includes(params.repo)) {
      throw new HttpError(
        403,
        `repo ${params.repo} is not in policy.actions.targets.fleet-adopt-release.repos`,
      );
    }
    const allowedWorkflow = String(cfg.workflow || 'adopt-release.yml').trim();
    if (params.workflow !== allowedWorkflow) {
      throw new HttpError(
        403,
        `workflow ${params.workflow} is not allowed (only ${allowedWorkflow} is permitted)`,
      );
    }
    const allowedRef = String(cfg.ref || 'main').trim();
    if (params.ref !== allowedRef) {
      throw new HttpError(
        403,
        `ref ${params.ref} is not allowed (only ${allowedRef} is permitted)`,
      );
    }
    if (isMutableReleaseRef(params.version)) {
      throw new HttpError(
        400,
        `mutable release alias ${JSON.stringify(params.version)} is refused; pass a concrete release version`,
      );
    }
    if (!DIGEST_RE.test(String(params.digest || ''))) {
      throw new HttpError(400, 'immutable sha256:<64-hex> release digest is required');
    }
    return cfg;
  };

  const fleetAdoptReleaseExecutor = {
    async resolveTarget(params, policy) {
      const cfg = checkAdoptPolicy(params, policy);
      let signerVerified = false;
      let releaseSigner = '';
      let releaseIssuer = '';
      let catalogStatus = 'unimported-verify-in-workflow';
      const expectedSigner = String(policy.release?.signer || cfg.signer || '').trim();
      const expectedIssuer = String(policy.release?.issuer || cfg.issuer || '').trim();
      const requireCatalogSigner = Boolean(
        (expectedSigner || expectedIssuer) &&
          cfg.allowUnimported !== true &&
          policy.release?.allowUnimported !== true,
      );
      const hasManifestLookup = typeof releases?.getManifestByVersion === 'function';
      const hasLegacyLookup = typeof releases?.get === 'function';
      if (hasManifestLookup || hasLegacyLookup) {
        const rel = hasManifestLookup
          ? await releases.getManifestByVersion(params.version)
          : await releases.get(params.version);
        if (!rel) {
          if (requireCatalogSigner) {
            throw new HttpError(404, `release ${params.version} not found in hub release catalog`);
          }
          catalogStatus = 'unimported-verify-in-workflow';
        } else {
          catalogStatus = 'recorded';
          const catalogDigest = String(rel.digest || rel.manifestDigest || '').trim();
          if (catalogDigest && catalogDigest.toLowerCase() !== params.digest.toLowerCase()) {
            throw new HttpError(
              409,
              `release digest mismatch: catalog has ${catalogDigest}, requested ${params.digest}`,
            );
          }
          releaseSigner = String(rel.signer || rel.provenance?.signer || '').trim();
          releaseIssuer = String(rel.issuer || rel.provenance?.issuer || '').trim();
          if (expectedSigner && releaseSigner !== expectedSigner) {
            throw new HttpError(
              403,
              `release signature signer mismatch: expected ${expectedSigner}, got ${releaseSigner || 'none'}`,
            );
          }
          if (expectedIssuer && releaseIssuer !== expectedIssuer) {
            throw new HttpError(
              403,
              `release signature issuer mismatch: expected ${expectedIssuer}, got ${releaseIssuer || 'none'}`,
            );
          }
          signerVerified = Boolean(!expectedSigner || releaseSigner === expectedSigner);
        }
      } else if (expectedSigner) {
        throw new HttpError(503, 'release catalog is required to verify policy.release.signer');
      }

      const currentVersion = String(cfg.currentVersion || '').trim();
      if (currentVersion) {
        const cmp = compareReleaseVersions(params.version, currentVersion);
        if (cmp !== null && cmp < 0 && params.downgrade !== true) {
          throw new HttpError(
            409,
            `downgrade from ${currentVersion} to ${params.version} refused unless downgrade: true`,
          );
        }
      }

      return {
        targets: {
          repo: params.repo,
          workflow: params.workflow,
          ref: params.ref,
          version: params.version,
          digest: params.digest.toLowerCase(),
          downgrade: params.downgrade === true,
        },
        preconditions: {
          catalogStatus,
          signerVerified,
          signer: releaseSigner || null,
          issuer: releaseIssuer || null,
          currentVersion: currentVersion || null,
        },
      };
    },
    async execute(envelope, policy, executionKey) {
      if (dispatchedKeys.has(executionKey)) {
        return {
          outcome: 'failed',
          reason: 'duplicate_dispatch',
          detail: `execution key ${executionKey} was already dispatched`,
        };
      }
      if (!github?.dispatchWorkflow) {
        return { outcome: 'failed', reason: 'github_unconfigured' };
      }
      checkAdoptPolicy(envelope.params, policy);
      const { repo, workflow, ref, version, digest, downgrade } = envelope.targets;
      const dispatchedAtMs = now();
      const dispatchedAt = iso(dispatchedAtMs);
      dispatchedKeys.add(executionKey);
      const dispatched = await github.dispatchWorkflow(repo, workflow, ref, {
        envelope_id: envelope.plan.id,
        envelope_hash: hashEnvelope(envelope),
        version,
        digest,
        downgrade: downgrade ? 'true' : 'false',
        execution_key: executionKey,
      });

      let runId = dispatched?.runId != null ? String(dispatched.runId) : null;
      let runUrl = dispatched?.url || null;
      if (!runId && typeof github.listWorkflowRuns === 'function') {
        try {
          const runs = await github.listWorkflowRuns(repo, workflow, { branch: ref, perPage: 10 });
          const match = (runs || []).find((r) => {
            if (r.event && r.event !== 'workflow_dispatch') return false;
            const created = parseMs(r.createdAt);
            return Number.isFinite(created) && created >= dispatchedAtMs - 5000;
          });
          if (match?.id != null) {
            runId = String(match.id);
            runUrl = match.url || runUrl;
          }
        } catch {
          // correlation can finish later via OIDC envelope fetch or reconcile()
        }
      }

      // Workflow completes asynchronously; mark `unknown` (dispatched) so it is NEVER
      // re-dispatched automatically, and settles via OIDC callback or reconcile().
      return {
        outcome: 'unknown',
        reason: 'workflow_dispatched',
        detail: {
          repo,
          workflow,
          ref,
          version,
          digest,
          runId,
          url: runUrl,
          executionKey,
          dispatchedAt,
        },
      };
    },
    async reconcile(envelope, plan) {
      const { repo, workflow, ref } = envelope.targets || envelope.params || {};
      const runId = plan?.consumedRunId || plan?.result?.detail?.runId || null;
      let run = null;
      if (runId && typeof github?.getWorkflowRun === 'function') {
        run = await github.getWorkflowRun(repo, runId);
      } else if (typeof github?.listWorkflowRuns === 'function') {
        const dispatchedMs = parseMs(plan?.result?.detail?.dispatchedAt || plan?.updatedAt);
        const runs = await github.listWorkflowRuns(repo, workflow, { branch: ref, perPage: 10 });
        run =
          (runs || []).find((r) => {
            if (runId && String(r.id) === String(runId)) return true;
            if (r.event && r.event !== 'workflow_dispatch') return false;
            const created = parseMs(r.createdAt);
            return (
              Number.isFinite(created) &&
              (!Number.isFinite(dispatchedMs) || created >= dispatchedMs - 5000)
            );
          }) || null;
      }
      if (run?.status !== 'completed') return { settled: false };
      return {
        settled: true,
        targetState: run.conclusion === 'success' ? 'done' : 'failed',
        detail: {
          runId: run.id != null ? String(run.id) : runId,
          conclusion: run.conclusion || null,
          url: run.url || null,
        },
      };
    },
  };

  return {
    'aks-rollout-restart': makeRolloutExecutor('aks-rollout-restart'),
    'gke-rollout-restart': makeRolloutExecutor('gke-rollout-restart'),
    'argocd-hard-refresh': makeArgoExecutor('argocd-hard-refresh', 'refresh'),
    'force-sync': makeArgoExecutor('force-sync', 'force-sync'),
    'argocd-sync': makeArgoExecutor('argocd-sync', 'sync'),
    'merge-pr': mergePrExecutor,
    'fleet-adopt-release': fleetAdoptReleaseExecutor,
    ...createCloudPowerExecutors(power, { AmbiguousExecutionError }),
  };
}

/**
 * Core AX6 service coordinating plan recording, approval verification, transactional
 * outbox transitions, fenced execution, and `unknown` reconciliation.
 */
export class PlansService {
  constructor({
    store,
    actions = KIT_ACTIONS,
    executors = {},
    resolvePolicy,
    chatIdentities = null,
    assistantSessions = null,
    confirmations = null,
    assistantAccounts = [],
    autoDrain = false,
    audit = null,
    independentAuditSink = null,
    power = null,
    mentionQueue = null,
    postPlan = null,
    postPlanCard = null,
    postReply = null,
    fetchPlanPost = null,
    expectedBotAuthorId = '',
    hub = 'hub',
    kitVersion = '1.0.0',
    now = Date.now,
    leaseTtlMs = 120_000,
  }) {
    this.store = store;
    this.actions = actions;
    this.executors = executors;
    this.resolvePolicy = resolvePolicy;
    this.chatIdentities = chatIdentities;
    this.assistantSessions = assistantSessions;
    this.confirmations = confirmations;
    this.assistantAccounts = Array.isArray(assistantAccounts) ? assistantAccounts : [];
    this.autoDrain = Boolean(autoDrain);
    this.audit = audit;
    this.power = power;
    this.independentAuditSink = independentAuditSink;
    this.mentionQueue = mentionQueue;
    this.postPlan = postPlan;
    this.postPlanCard = postPlanCard;
    this.postReply = postReply;
    this.fetchPlanPost = fetchPlanPost;
    this.expectedBotAuthorId = expectedBotAuthorId;
    this.hub = hub;
    this.kitVersion = kitVersion;
    this.now = now;
    this.leaseTtlMs = leaseTtlMs;
  }

  _assertPlanCaller(principal, write = false) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (principal.kind === 'hub') return;
    if (principal.kind === 'human') {
      if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
      throw new HttpError(403, 'plans require a hub-admin session');
    }
    if (isRestrictedAssistantPrincipal(principal)) {
      const needed = write ? 'assistant:plans-write' : 'assistant:plans-read';
      if (!Array.isArray(principal.scopes) || !principal.scopes.includes(needed)) {
        throw new HttpError(403, `missing required scope ${needed}`);
      }
      return;
    }
    throw new HttpError(403, 'caller is not permitted to access assistant plans');
  }

  _assertRecordCaller(principal) {
    if (!principal) throw new HttpError(401, 'authentication required');
    if (principal.kind === 'hub') return;
    if (principal.kind === 'human') {
      if (principal.role === 'hub-admin' && principal.binding === 'hub') return;
      throw new HttpError(403, 'plans require a hub-admin session');
    }
    if (isRestrictedAssistantPrincipal(principal)) {
      const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
      if (
        !scopes.includes('assistant:plans-write') &&
        !scopes.includes('assistant:cloud-power-request')
      ) {
        throw new HttpError(403, 'missing required scope assistant:plans-write');
      }
      return;
    }
    if (principal.kind === 'hub-agent') {
      if ((principal.binding && principal.binding !== 'hub') || principal.slug) {
        throw new HttpError(403, 'hub-agent must be bound to hub');
      }
      return;
    }
    throw new HttpError(403, 'caller is not permitted to access assistant plans');
  }

  _assertRecordAction(principal, actionId) {
    if (principal.kind === 'hub-agent' && !neverAutoRun(actionId)) {
      throw new HttpError(
        403,
        'hub-agent may record only cloud-power-pause and cloud-power-resume plans',
      );
    }
    if (isRestrictedAssistantPrincipal(principal)) {
      const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
      if (
        !scopes.includes('assistant:plans-write') &&
        !(neverAutoRun(actionId) && scopes.includes('assistant:cloud-power-request'))
      ) {
        throw new HttpError(403, 'missing required scope assistant:plans-write');
      }
    }
  }

  async _loadValidPolicy() {
    if (typeof this.resolvePolicy !== 'function') {
      throw new HttpError(503, 'operator policy resolver is not configured');
    }
    let raw;
    try {
      raw = await this.resolvePolicy();
    } catch (err) {
      throw new HttpError(503, `operator policy unavailable: ${err.message || err}`);
    }
    const parsed = defaultPolicyShape(raw);
    if (!parsed.valid) {
      throw new HttpError(403, parsed.error || 'operator policy is invalid');
    }
    return parsed;
  }

  _makeAuditOutboxEvent({ event, actor, subject, data }) {
    return {
      kind: 'audit',
      payload: {
        slug: this.hub,
        ts: iso(this.now()),
        event,
        actor,
        subject,
        data,
        exportedPrimary: false,
        exportedSink: false,
      },
    };
  }

  async _durableAudit(event) {
    // When AuditStream supports outbox export (AX8), object-store export runs from
    // `assistant_outbox` (`drainAuditOutbox`) so storage outages never drop events or write null URIs.
    if (!this.audit?.append || typeof this.audit.exportRecord === 'function') return;
    await this.audit.append({ slug: this.hub, ...event });
  }

  /**
   * `plan_record` / `POST /api/hub/plans` (PRD 7.2, 7.7, 9.8, A4, A7).
   */
  async record(principal, body) {
    this._assertRecordCaller(principal);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new HttpError(400, 'request body must be an object');
    }
    const actionId = String(body.actionId || '').trim();
    if (!actionId) throw new HttpError(400, 'actionId is required');
    this._assertRecordAction(principal, actionId);
    const why = String(body.why || '').trim();
    if (!why || why.length > 1000) throw new HttpError(400, 'why is required (max 1000 chars)');

    const actionDef = this.actions?.[actionId];
    if (!actionDef) throw new HttpError(400, `unknown action ${actionId}`);
    if (actionDef.protected_effect === true || actionDef.executor === 'attended') {
      throw new HttpError(
        403,
        `action ${actionId} is a protected or attended effect and cannot be planned for in-hub execution; run axle-kit run --attended ${actionId} from the operator terminal`,
      );
    }
    let requestedResumeRoute = '';
    if (neverAutoRun(actionId)) {
      for (const key of CLOUD_POWER_FORBIDDEN_TARGET_KEYS) {
        if (Object.hasOwn(body, key) && body[key] !== undefined) {
          throw new HttpError(400, `${key} is not allowed for cloud power plans`);
        }
      }
      if (body.resumeRoute !== undefined) {
        if (
          typeof body.resumeRoute !== 'string' ||
          !CLOUD_POWER_RESUME_ROUTES.includes(body.resumeRoute)
        ) {
          throw new HttpError(
            400,
            `resumeRoute must be one of ${CLOUD_POWER_RESUME_ROUTES.join(', ')}`,
          );
        }
        requestedResumeRoute = body.resumeRoute;
      }
    }
    const paramErr = validateActionParams(actionDef, body.params);
    if (paramErr) throw new HttpError(400, paramErr);

    const policy = await this._loadValidPolicy();
    if (!policy.allowedActions.includes(actionId)) {
      throw new HttpError(403, `action ${actionId} is not allowed by resolved operator policy`);
    }

    let threadRef = typeof body.threadRef === 'string' ? body.threadRef.trim() : '';
    let cardId = typeof body.cardId === 'string' ? body.cardId.trim() : '';

    // PRD 6.2 & 9.8: restricted assistant is strictly bound to its row's thread or card.
    if (isRestrictedAssistantPrincipal(principal)) {
      const boundThread = principal.session?.threadId || '';
      const boundCard = principal.session?.cardId || '';
      if (
        threadRef &&
        boundThread &&
        threadRef !== boundThread &&
        !threadRef.endsWith(`:${boundThread}`)
      ) {
        throw new HttpError(403, 'restricted assistant may record plans only in its bound thread');
      }
      if (cardId && boundCard && cardId !== boundCard) {
        throw new HttpError(403, 'restricted assistant may record plans only on its bound card');
      }
      if (!threadRef && boundThread) threadRef = boundThread;
      if (!cardId && boundCard) cardId = boundCard;
      if (this.assistantSessions?.consumeWrite && principal.jti) {
        await this.assistantSessions.consumeWrite(principal, 'plan_record');
      }
    }
    if (!threadRef && !cardId) {
      throw new HttpError(400, 'threadRef or cardId is required');
    }

    const executor = this.executors?.[actionId];
    if (!executor?.resolveTarget) {
      throw new HttpError(503, `executor for ${actionId} is not configured`);
    }
    const resolved = await executor.resolveTarget(body.params, policy);
    if (requestedResumeRoute) {
      const actualRoute = resolved?.targets?.covered?.resumeRoute?.kind || '';
      if (actualRoute && requestedResumeRoute !== actualRoute) {
        throw new HttpError(
          409,
          `requested resumeRoute (${requestedResumeRoute}) does not match installed runner route (${actualRoute})`,
        );
      }
    }

    const planId = randomUUID();
    const n = await this.store.nextNumber({ threadRef, cardId });
    const nowMs = this.now();
    const expiresAt = iso(nowMs + policy.ttlSeconds * 1000);
    const display = {
      why,
      effect: [actionDef.effect, resolved.displayEffect].filter(Boolean).join(' '),
      rollback: actionDef.rollback || '',
    };
    const requesterTier = principal.tier || principal.kind || 'unknown';
    const { envelope, planHash } = buildAuthorizationEnvelope({
      hub: this.hub,
      audience: `${actionDef.executor}:${actionId}`,
      action: actionDef,
      params: body.params,
      targets: resolved.targets,
      preconditions: resolved.preconditions,
      display,
      policy: {
        resolvedSha: policy.resolvedSha,
        securityFloorVersion: policy.securityFloorVersion,
      },
      plan: { id: planId, threadRef: threadRef || null, cardId: cardId || null, n, expiresAt },
      requester: {
        principal: actorOf(principal),
        rowId: principal.session?.rowId || null,
        tier: requesterTier,
      },
    });

    const created = await this.store.createPlan({
      id: planId,
      hub: this.hub,
      threadRef: threadRef || null,
      cardId: cardId || null,
      n,
      actionId,
      envelope,
      planHash,
      state: 'publishing',
      postRef: null,
      publishedAt: null,
      approvalMessageRef: null,
      approverSubject: null,
      authorizer: null,
      requester: actorOf(principal),
      rowId: principal.session?.rowId || null,
      leaseToken: null,
      leaseExpiresAt: null,
      executionKey: null,
      result: null,
      expiresAt,
      createdAt: iso(nowMs),
      updatedAt: iso(nowMs),
    });

    // Publish Plan N server-side (PRD 7.5, 9.8).
    let postRef = null;
    const publishedAt = iso(this.now());
    if (threadRef && typeof this.postPlan === 'function') {
      const text = formatPlanPost({
        id: created.id,
        n: created.n,
        actionId,
        planHash,
        display,
        params: body.params,
        expiresAt,
      });
      const sent = await this.postPlan({ threadRef, plan: created, text });
      postRef = sent?.postRef || sent?.id || null;
    }
    if (cardId && typeof this.postPlanCard === 'function') {
      const text = formatPlanCardComment({
        id: created.id,
        n: created.n,
        actionId,
        planHash,
        display,
        params: body.params,
        expiresAt,
      });
      const sent = await this.postPlanCard({ cardId, plan: created, text });
      if (!postRef) postRef = sent?.postRef || sent?.id || null;
    }

    let plan = await this.store.markPublished(created.id, {
      postRef,
      publishedAt,
      now: this.now(),
    });
    const recordedData = buildPlanAuditData(plan, {
      outcome: 'open',
      tier: requesterTier,
      kitVersion: this.kitVersion,
      extra: {
        threadRef: plan.threadRef,
        cardId: plan.cardId,
        ...(neverAutoRun(actionId)
          ? { targetSet: plan.envelope?.targets?.covered?.pauseSet || [] }
          : {}),
      },
    });
    if (this.store.enqueueOutbox) {
      await this.store.enqueueOutbox({
        planId: plan.id,
        ...this._makeAuditOutboxEvent({
          event: 'plan.recorded',
          actor: actorOf(principal),
          subject: plan.id,
          data: recordedData,
        }),
        now: this.now(),
      });
    }
    await this._durableAudit({
      event: 'plan.recorded',
      actor: actorOf(principal),
      subject: plan.id,
      data: recordedData,
    });

    // PRD 7.7 & A7: policy-backed auto-run (strictly T0/T1 low risk, natural idempotency, not protected).
    const eligibleAutoRun =
      policy.autoRun.includes(actionId) &&
      !isAutoRunDisallowed(actionId) &&
      actionDef.risk === 'low' &&
      actionDef.idempotency === 'natural' &&
      actionDef.protected_effect !== true;
    if (eligibleAutoRun) {
      const authorizer = `policy:${policy.resolvedSha}#actions.auto_run`;
      const autoAuditData = buildPlanAuditData(plan, {
        outcome: 'approved',
        approver: null,
        authorizer,
        tier: requesterTier,
        kitVersion: this.kitVersion,
        extra: { approverSubject: null, autoRun: true },
      });
      const approved = await this.store.approvePlan({
        planId: plan.id,
        approvalMessageRef: null,
        approverSubject: null,
        authorizer,
        outboxEvents: [
          { kind: 'execute', payload: { planId: plan.id, actionId } },
          this._makeAuditOutboxEvent({
            event: 'plan.approved',
            actor: authorizer,
            subject: plan.id,
            data: autoAuditData,
          }),
        ],
        beforeCommit: async () => {
          await this._durableAudit({
            event: 'plan.approved',
            actor: authorizer,
            subject: plan.id,
            data: autoAuditData,
          });
        },
        now: this.now(),
      });
      if (approved.ok) plan = approved.plan;
    }

    return plan;
  }

  /** `plan_list` / `GET /api/hub/plans` */
  async list(principal, query = {}) {
    this._assertPlanCaller(principal, false);
    const limit = query.limit ? Number.parseInt(String(query.limit), 10) : 50;
    const plans = await this.store.listPlans({
      threadRef: query.threadRef || '',
      cardId: query.cardId || '',
      state: query.state || '',
      limit: Number.isFinite(limit) ? limit : 50,
    });
    return { plans };
  }

  /** `GET /api/hub/plans/:id` */
  async get(principal, planId) {
    this._assertPlanCaller(principal, false);
    const plan = await this.store.getPlan(planId);
    if (!plan) throw new HttpError(404, 'plan not found');
    return { plan };
  }

  /** `plan_close` / `POST /api/hub/plans/:id/close` (PRD 9.8). */
  async close(principal, { planId, reason = '', resolution = 'closed' }) {
    this._assertPlanCaller(principal, true);
    const plan = await this.store.getPlan(planId);
    if (!plan) throw new HttpError(404, 'plan not found');
    const actor = actorOf(principal);

    if (isRestrictedAssistantPrincipal(principal)) {
      if (plan.requester !== actor) {
        throw new HttpError(403, 'assistant may close only its own plans');
      }
      if (plan.state !== 'open') {
        throw new HttpError(409, `assistant may close only open plans (state is ${plan.state})`);
      }
      if (resolution !== 'closed') {
        throw new HttpError(
          403,
          'assistant may only close open plans, not reconcile unknown plans',
        );
      }
      if (this.assistantSessions?.consumeWrite && principal.jti) {
        await this.assistantSessions.consumeWrite(principal, 'plan_close');
      }
      const closeData = buildPlanAuditData(plan, {
        outcome: 'closed',
        kitVersion: this.kitVersion,
        extra: { reason, state: 'closed' },
      });
      const res = await this.store.closePlan({
        planId,
        allowedStates: ['open'],
        targetState: 'closed',
        reason,
        actor,
        outboxEvents: [
          this._makeAuditOutboxEvent({
            event: 'plan.closed',
            actor,
            subject: planId,
            data: closeData,
          }),
        ],
        now: this.now(),
      });
      if (!res.ok) throw new HttpError(409, `plan could not be closed (${res.reason})`);
      await this._durableAudit({
        event: 'plan.closed',
        actor,
        subject: planId,
        data: closeData,
      });
      return { plan: res.plan };
    }

    // Human hub-admin or hub token may close open/approved or resolve unknown plans.
    if (plan.state === 'unknown') {
      const targetState = resolution === 'done' || resolution === 'failed' ? resolution : 'closed';
      const recData = buildPlanAuditData(plan, {
        outcome: targetState,
        kitVersion: this.kitVersion,
        extra: { targetState, reason, manual: true },
      });
      const res = await this.store.reconcileUnknown({
        planId,
        targetState,
        result: { reason },
        actor,
        outboxEvents: [
          this._makeAuditOutboxEvent({
            event: 'plan.reconciled',
            actor,
            subject: planId,
            data: recData,
          }),
        ],
        now: this.now(),
      });
      if (!res.ok) throw new HttpError(409, `unknown plan could not be closed (${res.reason})`);
      await this._durableAudit({
        event: 'plan.reconciled',
        actor,
        subject: planId,
        data: recData,
      });
      return { plan: res.plan };
    }
    const closeData = buildPlanAuditData(plan, {
      outcome: 'closed',
      kitVersion: this.kitVersion,
      extra: { reason, state: 'closed' },
    });
    const res = await this.store.closePlan({
      planId,
      allowedStates: ['open', 'approved'],
      targetState: 'closed',
      reason,
      actor,
      outboxEvents: [
        this._makeAuditOutboxEvent({
          event: 'plan.closed',
          actor,
          subject: planId,
          data: closeData,
        }),
      ],
      now: this.now(),
    });
    if (!res.ok) throw new HttpError(409, `plan could not be closed (${res.reason})`);
    await this._durableAudit({
      event: 'plan.closed',
      actor,
      subject: planId,
      data: closeData,
    });
    return { plan: res.plan };
  }

  /**
   * Intake approval / reject / change handler (PRD 7.3, 9.8, A5, A6, A12).
   * Supports both chat mentions (`approve [plan N]`, `reject [plan N]`, `change [plan N] <text>`)
   * and Planka card comments (`## APPROVE PLAN N`, `## REJECT PLAN N`).
   */
  async handleApproval({
    provider = 'mattermost',
    messageId,
    threadRef = '',
    cardId = '',
    authorProviderUserId,
    tenantId = '',
    text,
    postedAt,
  }) {
    const cmd = provider === 'planka' ? parseCardPlanCommand(text) : parsePlanCommand(text);
    if (!cmd) return { handled: false, reason: 'not_a_plan_command' };

    let resolvedPlan = null;
    const bestEffortTargetPlan = async () => {
      if (resolvedPlan) return resolvedPlan;
      try {
        if (cmd.n != null) {
          return await this.store.findByScopeAndNumber({ threadRef, cardId, n: cmd.n });
        }
        const openPlans = await this.store.findOpenByScope({ threadRef, cardId });
        return openPlans.length === 1 ? openPlans[0] : null;
      } catch {
        return null;
      }
    };

    const refuse = async (reason, detail = '') => {
      const target = await bestEffortTargetPlan();
      const actor = `${provider}:${authorProviderUserId || 'unknown'}`;
      const deniedData = buildPlanAuditData(target, {
        outcome: 'denied',
        approver: null,
        authorizer: null,
        kitVersion: this.kitVersion,
        extra: { verb: cmd.verb, n: cmd.n ?? target?.n ?? null, reason, detail, provider },
      });
      if (target?.id && this.store.enqueueOutbox) {
        try {
          await this.store.enqueueOutbox({
            planId: target.id,
            ...this._makeAuditOutboxEvent({
              event: 'plan.denied',
              actor,
              subject: target.id,
              data: deniedData,
            }),
            now: this.now(),
          });
        } catch (err) {
          log.warn('plan denial audit outbox enqueue failed', {
            planId: target.id,
            error: err.message,
          });
        }
      } else if (typeof this.audit?.exportRecord === 'function') {
        try {
          await this.audit.exportRecord(
            {
              slug: this.hub,
              ts: iso(this.now()),
              event: 'plan.denied',
              actor,
              subject: messageId || threadRef || cardId || 'plan',
              data: deniedData,
            },
            { requireObject: false },
          );
        } catch (err) {
          log.warn('plan denial audit export failed', { error: err.message });
        }
      }
      await this._durableAudit({
        event: 'plan.denied',
        actor,
        subject: target?.id || messageId || threadRef || cardId || 'plan',
        data: deniedData,
      });
      if (typeof this.postReply === 'function' && (threadRef || cardId)) {
        await this.postReply({
          threadRef,
          cardId,
          text: `Plan ${cmd.verb} refused (${reason})${detail ? `: ${detail}` : ''}.`,
        });
      }
      return { handled: true, ok: false, reason, detail };
    };

    // 1. Live, uncached Keycloak hub-admins verification (PRD 7.3, 9.4, A5).
    if (!this.chatIdentities) return refuse('identity_directory_unconfigured');
    const authz = await this.chatIdentities.resolveHubAdminAuthor({
      provider,
      providerUserId: authorProviderUserId,
      tenantId,
    });
    if (!authz?.ok || !authz.keycloakSubject) {
      return refuse(authz?.reason || 'not_hub_admin');
    }
    const approverSubject = authz.keycloakSubject;
    const approvalMessageRef = `${provider}:${messageId}`;

    // 2. Locate exact target plan (A5: no number with >1 open plan -> refused).
    let plan = null;
    if (cmd.n != null) {
      plan = await this.store.findByScopeAndNumber({ threadRef, cardId, n: cmd.n });
      if (!plan) return refuse('plan_not_found', `Plan ${cmd.n} does not exist in this scope`);
    } else {
      const openPlans = await this.store.findOpenByScope({ threadRef, cardId });
      if (openPlans.length === 0) return refuse('no_open_plan');
      if (openPlans.length > 1) {
        return refuse(
          'ambiguous_plan',
          `${openPlans.length} plans are open; specify approve plan <n>`,
        );
      }
      plan = openPlans[0];
    }
    resolvedPlan = plan;

    // Reject & Change paths (PRD 7.5: reject works on open or approved before lease).
    if (cmd.verb === 'reject' || cmd.verb === 'change') {
      const allowed = cmd.verb === 'reject' ? ['open', 'approved'] : ['open'];
      const eventName = cmd.verb === 'change' ? 'plan.changed' : 'plan.rejected';
      const rejectData = buildPlanAuditData(plan, {
        outcome: cmd.verb === 'change' ? 'changed' : 'rejected',
        approver: approverSubject,
        authorizer: `human:${approverSubject}`,
        kitVersion: this.kitVersion,
        extra: { approvalMessageRef },
      });
      const closed = await this.store.closePlan({
        planId: plan.id,
        allowedStates: allowed,
        targetState: 'closed',
        reason: cmd.verb === 'change' ? `change requested: ${cmd.text}` : 'rejected by hub-admin',
        actor: `human:${approverSubject}`,
        outboxEvents: [
          this._makeAuditOutboxEvent({
            event: eventName,
            actor: `human:${approverSubject}`,
            subject: plan.id,
            data: rejectData,
          }),
        ],
        now: this.now(),
      });
      if (!closed.ok) return refuse(closed.reason);
      await this._durableAudit({
        event: eventName,
        actor: `human:${approverSubject}`,
        subject: plan.id,
        data: rejectData,
      });
      return { handled: true, ok: true, verb: cmd.verb, plan: closed.plan };
    }

    // --- Approval checks (all must hold before single transactional transition) ---
    if (plan.state !== 'open') {
      const cls = classifyActionTier({ actionId: plan.actionId });
      await this._durableAudit({
        event: 'approval.duplicate_refused',
        actor: `human:${approverSubject}`,
        subject: plan.id,
        data: buildApprovalAuditData({
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: provider,
          timestamp: this.now(),
          approver: { kind: 'human', subject: approverSubject, mfaVerified: true },
          scope: {
            deploymentId: this.hub,
            slug: this.hub,
            targetKind: 'plan',
            targetId: plan.id,
            actionId: plan.actionId,
            payloadHash: plan.planHash,
            resource: `plan:${plan.id}`,
          },
          policySha: plan.envelope?.policy?.resolvedSha || '',
          outcome: 'refused',
          reason: `invalid_state:${plan.state}`,
        }),
      });
      return refuse(`invalid_state:${plan.state}`);
    }

    // 3. Ordering: approval must NOT predate publication (A5).
    const postedMs = parseMs(postedAt ?? this.now());
    const pubMs = parseMs(plan.publishedAt);
    if (!Number.isFinite(postedMs) || !Number.isFinite(pubMs) || postedMs < pubMs) {
      return refuse('predates_publication', 'approval message predates plan publication');
    }

    // 4. Freshness / TTL (A5).
    const nowMs = this.now();
    if (parseMs(plan.expiresAt) <= nowMs) {
      const cls = classifyActionTier({ actionId: plan.actionId });
      const expiredData = buildApprovalAuditData({
        idempotencyKey: approvalMessageRef,
        riskTier: cls.tier,
        surface: provider,
        timestamp: nowMs,
        approver: { kind: 'human', subject: approverSubject, mfaVerified: true },
        scope: {
          deploymentId: this.hub,
          slug: this.hub,
          targetKind: 'plan',
          targetId: plan.id,
          actionId: plan.actionId,
          payloadHash: plan.planHash,
          resource: `plan:${plan.id}`,
        },
        policySha: plan.envelope?.policy?.resolvedSha || '',
        outcome: 'refused',
        reason: 'approval_expired',
      });
      await this.store.closePlan({
        planId: plan.id,
        allowedStates: ['open'],
        targetState: 'expired',
        reason: 'expired before approval',
        actor: 'control-api',
        outboxEvents: [
          this._makeAuditOutboxEvent({
            event: 'approval.expired_refused',
            actor: `human:${approverSubject}`,
            subject: plan.id,
            data: expiredData,
          }),
        ],
        now: nowMs,
      });
      await this._durableAudit({
        event: 'approval.expired_refused',
        actor: `human:${approverSubject}`,
        subject: plan.id,
        data: expiredData,
      });
      return refuse('plan_expired');
    }

    // 5. Plan publication untouched (deleted, content-edited, wrong bot author; reactions ignored — PRD 7.3 R19, A5).
    if (typeof this.fetchPlanPost === 'function' && plan.postRef) {
      const postMeta = await this.fetchPlanPost({
        provider,
        postRef: plan.postRef,
        plan,
      });
      if (!postMeta || postMeta.deleted) {
        return refuse('plan_post_deleted', 'plan publication was deleted');
      }
      if (postMeta.edited) {
        return refuse('plan_post_edited', 'plan publication was content-edited');
      }
      if (this.expectedBotAuthorId && postMeta.authorId !== this.expectedBotAuthorId) {
        return refuse('plan_post_wrong_author', 'plan post author does not match expected bot');
      }
    }

    // 6. Envelope hash integrity (PRD 7.3).
    if (!verifyEnvelopeHash(plan.envelope, plan.planHash)) {
      return refuse('hash_mismatch', 'stored envelope does not re-canonicalize to planHash');
    }

    // 7. Action & risk check (refuse protected_effect or attended).
    const actionDef = this.actions?.[plan.actionId];
    if (!actionDef || actionDef.protected_effect === true || actionDef.executor === 'attended') {
      return refuse(
        'protected_or_attended',
        `run axle-kit run --attended ${plan.id} from the operator terminal`,
      );
    }

    // 8. Re-check current resolved policy & security floor version (PRD 7.3).
    let policy;
    try {
      policy = await this._loadValidPolicy();
    } catch (err) {
      return refuse('policy_invalid', err.message);
    }
    if (!policy.allowedActions.includes(plan.actionId)) {
      return refuse('policy_disallowed_action');
    }
    if (policy.securityFloorVersion !== plan.envelope?.policy?.securityFloorVersion) {
      return refuse('security_floor_changed');
    }

    // 9. Single atomic transaction: open -> approved + UNIQUE(approval_message_ref) + execute & audit outbox (A6, A12).
    const authorizer = `human:${approverSubject}`;
    const approvedData = buildPlanAuditData(plan, {
      outcome: 'approved',
      approver: approverSubject,
      authorizer,
      kitVersion: this.kitVersion,
      extra: { approvalMessageRef, approverSubject },
    });
    let approved;
    try {
      approved = await this.store.approvePlan({
        planId: plan.id,
        approvalMessageRef,
        approverSubject,
        authorizer,
        outboxEvents: [
          { kind: 'execute', payload: { planId: plan.id, actionId: plan.actionId } },
          this._makeAuditOutboxEvent({
            event: 'plan.approved',
            actor: authorizer,
            subject: plan.id,
            data: approvedData,
          }),
        ],
        beforeCommit: async () => {
          await this._durableAudit({
            event: 'plan.approved',
            actor: authorizer,
            subject: plan.id,
            data: approvedData,
          });
        },
        now: nowMs,
      });
    } catch (err) {
      log.warn('plan approval transaction failed (fail-closed)', {
        planId: plan.id,
        error: err.message,
      });
      return { handled: true, ok: false, reason: 'persistence_failed', detail: err.message };
    }
    if (!approved.ok) {
      const cls = classifyActionTier({ actionId: plan.actionId });
      await this._durableAudit({
        event: 'approval.duplicate_refused',
        actor: `human:${approverSubject}`,
        subject: plan.id,
        data: buildApprovalAuditData({
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: provider,
          timestamp: nowMs,
          approver: { kind: 'human', subject: approverSubject, mfaVerified: true },
          scope: {
            deploymentId: this.hub,
            slug: this.hub,
            targetKind: 'plan',
            targetId: plan.id,
            actionId: plan.actionId,
            payloadHash: plan.planHash,
            resource: `plan:${plan.id}`,
          },
          policySha: plan.envelope?.policy?.resolvedSha || '',
          outcome: 'refused',
          reason: approved.reason,
        }),
      });
      return refuse(approved.reason);
    }
    if (this.autoDrain) {
      setImmediate(() => {
        this.drainOutbox().catch((err) => {
          log.warn('immediate plan outbox drain failed', { planId: plan.id, error: err.message });
        });
      });
    }
    return { handled: true, ok: true, verb: 'approve', plan: approved.plan };
  }

  /**
   * Verified human hub-admin OIDC session approval (`POST /api/hub/plans/:id/approve` and
   * `POST /api/hub/approvals/plan:<id>/approve`, #70).
   */
  async approveByHumanSession(
    principal,
    {
      planId,
      planHash = '',
      surface = 'pulse-chat',
      idempotencyKey = '',
      note = '',
      confirmationId = '',
    } = {},
  ) {
    const cleanSurface = String(surface || 'pulse-chat')
      .trim()
      .toLowerCase();
    if (!HTTP_APPROVAL_SURFACES.includes(cleanSurface)) {
      throw new HttpError(400, `surface must be one of ${HTTP_APPROVAL_SURFACES.join(', ')}`);
    }
    const cleanIdempotency = String(idempotencyKey || '')
      .trim()
      .slice(0, 120);
    const approvalMessageRef = cleanIdempotency
      ? `${cleanSurface}:${cleanIdempotency}`
      : `${cleanSurface}:session:${randomUUID()}`;
    const decisionId = randomUUID();
    const nowMs = this.now();

    const plan = await this.store.getPlan(planId);
    const cls = plan ? classifyActionTier({ actionId: plan.actionId }) : classifyActionTier({});
    const approverMeta =
      principal?.kind === 'human'
        ? {
            kind: 'human',
            subject: principal.subject || principal.email || null,
            email: principal.email ? String(principal.email).toLowerCase() : null,
            client: principal.authorizedParty || principal.client || null,
            mfaVerified: principal.mfa !== false && principal.mfaVerified !== false,
            authTime: principal.authTime || principal.auth_time || null,
          }
        : {
            kind: 'none',
            subject: principal?.subject || principal?.jti || principal?.clientId || null,
            email: principal?.email || null,
            client: principal?.clientId || principal?.kind || null,
            mfaVerified: false,
            authTime: null,
          };
    const scopeMeta = {
      deploymentId: this.hub,
      slug: this.hub,
      targetKind: 'plan',
      targetId: String(planId || ''),
      actionId: plan?.actionId || '',
      payloadHash: plan?.planHash || String(planHash || ''),
      resource: `plan:${String(planId || '')}`,
    };

    const auditDenied = async (reason) => {
      await this._durableAudit({
        event: 'approval.denied',
        actor: principal ? actorOf(principal) : 'anonymous',
        subject: String(planId || 'plan'),
        data: buildApprovalAuditData({
          decisionId,
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: cleanSurface,
          timestamp: nowMs,
          approver: approverMeta,
          scope: scopeMeta,
          policySha: plan?.envelope?.policy?.resolvedSha || '',
          outcome: 'refused',
          reason,
        }),
      });
    };

    // 1. Verify human hub-admin OIDC session & tier eligibility
    const auth = assertApproverAllowed({
      tier: cls.tier,
      principal,
      assistantAccounts: this.assistantAccounts,
      surface: cleanSurface,
    });
    if (!auth.ok) {
      await auditDenied(auth.code);
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    if (!plan) throw new HttpError(404, 'plan not found');

    // 2. Live Keycloak hub-admins verification when directory is configured
    if (this.chatIdentities?.directory?.isHubAdminSubject && principal.subject) {
      const live = await this.chatIdentities.directory.isHubAdminSubject(principal.subject);
      if (!live?.ok) {
        await auditDenied(live?.reason || 'not_hub_admin');
        throw new HttpError(403, 'live hub-admin directory check refused approval', {
          code: 'not_hub_admin',
        });
      }
    }

    // 3. Exact planHash + RFC 8785 integrity verification
    if (
      !planHash ||
      planHash !== plan.planHash ||
      !verifyEnvelopeHash(plan.envelope, plan.planHash)
    ) {
      await auditDenied('payload_hash_mismatch');
      throw new HttpError(409, 'planHash mismatch or envelope integrity check failed', {
        code: 'payload_hash_mismatch',
      });
    }

    // 4. Refuse protected/attended actions
    const actionDef = this.actions?.[plan.actionId];
    if (
      !actionDef ||
      actionDef.protected_effect === true ||
      actionDef.executor === 'attended' ||
      cls.attendedOnly
    ) {
      await auditDenied('attended_only');
      throw new HttpError(
        403,
        `action ${plan.actionId} requires an attended operator terminal (axle-kit run --attended ${plan.id})`,
        { code: 'attended_only' },
      );
    }

    // 5. Expiry check (before idempotency/state transition -> 410 approval_expired + durable audit)
    if (plan.state === 'expired' || parseMs(plan.expiresAt) <= nowMs) {
      const expiredData = buildApprovalAuditData({
        decisionId,
        idempotencyKey: approvalMessageRef,
        riskTier: cls.tier,
        surface: cleanSurface,
        timestamp: nowMs,
        approver: approverMeta,
        scope: scopeMeta,
        policySha: plan.envelope?.policy?.resolvedSha || '',
        outcome: 'refused',
        reason: 'approval_expired',
      });
      if (plan.state === 'open') {
        await this.store.closePlan({
          planId: plan.id,
          allowedStates: ['open'],
          targetState: 'expired',
          reason: 'expired before approval',
          actor: 'control-api',
          outboxEvents: [
            this._makeAuditOutboxEvent({
              event: 'approval.expired_refused',
              actor: auth.actor,
              subject: plan.id,
              data: expiredData,
            }),
          ],
          now: nowMs,
        });
      }
      await this._durableAudit({
        event: 'approval.expired_refused',
        actor: auth.actor,
        subject: plan.id,
        data: expiredData,
      });
      throw new HttpError(410, 'plan approval window has expired', {
        code: 'approval_expired',
        expiredAt: plan.expiresAt,
      });
    }

    // 6. Duplicate / already-decided refusal + durable audit
    if (plan.state !== 'open') {
      const code =
        plan.state === 'approved' || plan.state === 'running' || plan.state === 'done'
          ? 'duplicate_approval'
          : 'already_decided';
      const dupData = buildApprovalAuditData({
        decisionId,
        idempotencyKey: approvalMessageRef,
        riskTier: cls.tier,
        surface: cleanSurface,
        timestamp: nowMs,
        approver: approverMeta,
        scope: scopeMeta,
        policySha: plan.envelope?.policy?.resolvedSha || '',
        outcome: 'refused',
        reason: `invalid_state:${plan.state}`,
      });
      await this._durableAudit({
        event: 'approval.duplicate_refused',
        actor: auth.actor,
        subject: plan.id,
        data: dupData,
      });
      throw new HttpError(409, `plan is already ${plan.state}`, {
        code,
        currentState: plan.state,
      });
    }

    // 7. Confirmation requirement for T3_VERIFIED (or whenever confirmationId is supplied)
    if (this.confirmations && (cls.requiresConfirmationStep || confirmationId)) {
      if (!confirmationId) {
        const created = this.confirmations.create({
          subject: principal.subject,
          action: 'plan.approve',
          payloadHash: plan.planHash,
          resource: `plan:${plan.id}`,
        });
        await auditDenied('confirmation_required');
        throw new HttpError(403, 'fresh confirmation is required for T3_VERIFIED plan approval', {
          code: 'confirmation_required',
          confirmationId: created.id,
          confirmationUrl: created.confirmationUrl,
        });
      }
      try {
        this.confirmations.consume({
          id: confirmationId,
          subject: principal.subject,
          action: 'plan.approve',
          payloadHash: plan.planHash,
          resource: `plan:${plan.id}`,
        });
      } catch (err) {
        const isExpired = /expired/i.test(String(err?.message || ''));
        if (isExpired) {
          await this._durableAudit({
            event: 'approval.expired_refused',
            actor: auth.actor,
            subject: plan.id,
            data: buildApprovalAuditData({
              decisionId,
              idempotencyKey: approvalMessageRef,
              riskTier: cls.tier,
              surface: cleanSurface,
              timestamp: nowMs,
              approver: approverMeta,
              scope: scopeMeta,
              policySha: plan.envelope?.policy?.resolvedSha || '',
              outcome: 'refused',
              reason: 'confirmation_expired',
            }),
          });
          throw new HttpError(410, 'approval confirmation expired', { code: 'approval_expired' });
        }
        await auditDenied('confirmation_invalid');
        throw new HttpError(err.status || 403, err.message, { code: 'confirmation_invalid' });
      }
    }

    // 8. Re-check current resolved policy & security floor version
    let policy;
    try {
      policy = await this._loadValidPolicy();
    } catch (err) {
      await auditDenied('policy_invalid');
      throw new HttpError(403, `policy invalid: ${err.message}`, { code: 'policy_invalid' });
    }
    if (!policy.allowedActions.includes(plan.actionId)) {
      await auditDenied('policy_disallowed_action');
      throw new HttpError(403, `action ${plan.actionId} is disallowed by current policy`, {
        code: 'policy_disallowed_action',
      });
    }
    if (policy.securityFloorVersion !== plan.envelope?.policy?.securityFloorVersion) {
      await auditDenied('security_floor_changed');
      throw new HttpError(409, 'security floor version changed since plan was recorded', {
        code: 'security_floor_changed',
      });
    }

    // 9. Single atomic CAS transaction: open -> approved + UNIQUE(approval_message_ref)
    const authorizer = auth.actor;
    const decidedAt = iso(nowMs);
    const unifiedAuditData = buildApprovalAuditData({
      decisionId,
      idempotencyKey: approvalMessageRef,
      riskTier: cls.tier,
      surface: cleanSurface,
      timestamp: decidedAt,
      approver: approverMeta,
      scope: scopeMeta,
      policySha: policy.resolvedSha,
      outcome: 'approved',
      reason: 'verified_human_session',
      extra: {
        planId: plan.id,
        planHash: plan.planHash,
        n: plan.n,
        actionId: plan.actionId,
        note: String(note || '').slice(0, 500),
      },
    });
    const approvedData = buildPlanAuditData(plan, {
      outcome: 'approved',
      approver: auth.subject,
      authorizer,
      kitVersion: this.kitVersion,
      extra: {
        approvalMessageRef,
        approverSubject: auth.subject,
        surface: cleanSurface,
        riskTier: cls.tier,
        decisionId,
      },
    });

    const approved = await this.store.approvePlan({
      planId: plan.id,
      approvalMessageRef,
      approverSubject: auth.subject,
      authorizer,
      outboxEvents: [
        { kind: 'execute', payload: { planId: plan.id, actionId: plan.actionId, decisionId } },
        this._makeAuditOutboxEvent({
          event: 'plan.approved',
          actor: authorizer,
          subject: plan.id,
          data: approvedData,
        }),
        this._makeAuditOutboxEvent({
          event: 'approval.approved',
          actor: authorizer,
          subject: plan.id,
          data: unifiedAuditData,
        }),
        {
          kind: 'approval_resumed',
          payload: {
            decisionId,
            planId: plan.id,
            actionId: plan.actionId,
            riskTier: cls.tier,
            surface: cleanSurface,
          },
        },
      ],
      beforeCommit: async () => {
        await this._durableAudit({
          event: 'plan.approved',
          actor: authorizer,
          subject: plan.id,
          data: approvedData,
        });
        await this._durableAudit({
          event: 'approval.approved',
          actor: authorizer,
          subject: plan.id,
          data: unifiedAuditData,
        });
      },
      now: nowMs,
    });

    if (!approved.ok) {
      const dupData = buildApprovalAuditData({
        decisionId,
        idempotencyKey: approvalMessageRef,
        riskTier: cls.tier,
        surface: cleanSurface,
        timestamp: nowMs,
        approver: approverMeta,
        scope: scopeMeta,
        policySha: policy.resolvedSha,
        outcome: 'refused',
        reason: approved.reason,
      });
      await this._durableAudit({
        event: 'approval.duplicate_refused',
        actor: authorizer,
        subject: plan.id,
        data: dupData,
      });
      throw new HttpError(409, `duplicate or conflicting approval (${approved.reason})`, {
        code: 'duplicate_approval',
        reason: approved.reason,
      });
    }

    // 10. Enqueue immediate approval.resumed work row and schedule immediate outbox execution
    const resumed = await enqueueApprovalResumed(this.mentionQueue, {
      decisionId,
      targetKind: 'plan',
      targetId: plan.id,
      planId: plan.id,
      cardId: plan.cardId,
      threadRef: plan.threadRef,
      actionId: plan.actionId,
      tierCode: cls.tier,
      surface: cleanSurface,
      outcome: 'approved',
      approverSubject: auth.subject,
      approvedAt: decidedAt,
      now: this.now,
    });
    if (resumed.triggered) {
      await this._durableAudit({
        event: 'approval.resumed',
        actor: 'control-api',
        subject: plan.id,
        data: buildApprovalAuditData({
          decisionId,
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: cleanSurface,
          timestamp: decidedAt,
          approver: approverMeta,
          scope: scopeMeta,
          policySha: policy.resolvedSha,
          outcome: 'resumed',
          reason: 'auto_resume_enqueued',
          extra: { resumeEventId: resumed.eventId },
        }),
      });
    }

    setImmediate(() => {
      this.drainOutbox().catch((err) => {
        log.warn('immediate plan outbox drain failed', { planId: plan.id, error: err.message });
      });
    });

    return {
      ok: true,
      decisionId,
      plan: approved.plan,
      decidedBy: authorizer,
      decidedAt,
      surface: cleanSurface,
      riskTier: cls.riskTier,
      tierCode: cls.tier,
      resumeEventId: resumed.eventId || null,
      drainScheduled: true,
    };
  }

  /**
   * Verified human hub-admin OIDC session rejection (`POST /api/hub/plans/:id/reject` and
   * `POST /api/hub/approvals/plan:<id>/reject`, #70).
   */
  async rejectByHumanSession(
    principal,
    { planId, planHash = '', surface = 'pulse-chat', idempotencyKey = '', note = '' } = {},
  ) {
    const cleanSurface = String(surface || 'pulse-chat')
      .trim()
      .toLowerCase();
    if (!HTTP_APPROVAL_SURFACES.includes(cleanSurface)) {
      throw new HttpError(400, `surface must be one of ${HTTP_APPROVAL_SURFACES.join(', ')}`);
    }
    const cleanIdempotency = String(idempotencyKey || '')
      .trim()
      .slice(0, 120);
    const approvalMessageRef = cleanIdempotency
      ? `${cleanSurface}:${cleanIdempotency}`
      : `${cleanSurface}:reject:${randomUUID()}`;
    const decisionId = randomUUID();
    const nowMs = this.now();

    const plan = await this.store.getPlan(planId);
    const cls = plan ? classifyActionTier({ actionId: plan.actionId }) : classifyActionTier({});
    const auth = assertApproverAllowed({
      tier: cls.tier === 'T3_ATTENDED' ? 'T3_VERIFIED' : cls.tier,
      principal,
      assistantAccounts: this.assistantAccounts,
      surface: cleanSurface,
    });
    if (!auth.ok) {
      await this._durableAudit({
        event: 'approval.denied',
        actor: principal ? actorOf(principal) : 'anonymous',
        subject: String(planId || 'plan'),
        data: buildApprovalAuditData({
          decisionId,
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: cleanSurface,
          timestamp: nowMs,
          approver: { kind: 'none' },
          scope: {
            deploymentId: this.hub,
            slug: this.hub,
            targetKind: 'plan',
            targetId: String(planId || ''),
            actionId: plan?.actionId || '',
            payloadHash: String(planHash || ''),
            resource: `plan:${String(planId || '')}`,
          },
          outcome: 'refused',
          reason: auth.code,
        }),
      });
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    if (!plan) throw new HttpError(404, 'plan not found');
    if (planHash && planHash !== plan.planHash) {
      throw new HttpError(409, 'planHash does not match current plan', {
        code: 'payload_hash_mismatch',
      });
    }
    if (plan.state !== 'open' && plan.state !== 'approved') {
      await this._durableAudit({
        event: 'approval.duplicate_refused',
        actor: auth.actor,
        subject: plan.id,
        data: buildApprovalAuditData({
          decisionId,
          idempotencyKey: approvalMessageRef,
          riskTier: cls.tier,
          surface: cleanSurface,
          timestamp: nowMs,
          approver: {
            kind: 'human',
            subject: auth.subject,
            email: auth.email,
            client: auth.client,
            mfaVerified: auth.mfaVerified,
          },
          scope: {
            deploymentId: this.hub,
            slug: this.hub,
            targetKind: 'plan',
            targetId: plan.id,
            actionId: plan.actionId,
            payloadHash: plan.planHash,
            resource: `plan:${plan.id}`,
          },
          outcome: 'refused',
          reason: `already_${plan.state}`,
        }),
      });
      throw new HttpError(409, `plan cannot be rejected in state ${plan.state}`, {
        code: 'already_decided',
        currentState: plan.state,
      });
    }
    const decidedAt = iso(nowMs);
    const rejectAuditData = buildApprovalAuditData({
      decisionId,
      idempotencyKey: approvalMessageRef,
      riskTier: cls.tier,
      surface: cleanSurface,
      timestamp: decidedAt,
      approver: {
        kind: 'human',
        subject: auth.subject,
        email: auth.email,
        client: auth.client,
        mfaVerified: auth.mfaVerified,
      },
      scope: {
        deploymentId: this.hub,
        slug: this.hub,
        targetKind: 'plan',
        targetId: plan.id,
        actionId: plan.actionId,
        payloadHash: plan.planHash,
        resource: `plan:${plan.id}`,
      },
      policySha: plan.envelope?.policy?.resolvedSha || '',
      outcome: 'rejected',
      reason: 'verified_human_rejection',
    });
    const closed = await this.store.closePlan({
      planId: plan.id,
      allowedStates: ['open', 'approved'],
      targetState: 'closed',
      reason: note || 'rejected by hub-admin',
      actor: auth.actor,
      outboxEvents: [
        this._makeAuditOutboxEvent({
          event: 'approval.rejected',
          actor: auth.actor,
          subject: plan.id,
          data: rejectAuditData,
        }),
      ],
      now: nowMs,
    });
    if (!closed.ok) {
      throw new HttpError(409, `plan could not be rejected (${closed.reason})`, {
        code: 'already_decided',
      });
    }
    await this._durableAudit({
      event: 'approval.rejected',
      actor: auth.actor,
      subject: plan.id,
      data: rejectAuditData,
    });
    return {
      ok: true,
      decisionId,
      plan: closed.plan,
      decidedBy: auth.actor,
      decidedAt,
      surface: cleanSurface,
      riskTier: cls.riskTier,
      tierCode: cls.tier,
    };
  }

  /**
   * Outbox executor step (PRD 7.4, 7.5, A6, A11, A12):
   * - Acquires fenced lease (`approved -> running`, stable `executionKey`) atomically with `plan.running` audit outbox row.
   * - Re-verifies envelope hash, policy, and live target binding.
   * - Runs server executor, moves to `done`, `failed`, or `unknown` (on AmbiguousExecutionError) atomically with audit outbox row.
   * - Posts result summary and enqueues `plan.finished` work row.
   */
  async executePlan(planId) {
    const existing = await this.store.getPlan(planId);
    if (!existing) return { ok: false, reason: 'not_found' };
    const nowMs = this.now();
    // Re-check expiry before execution/resume so stale resumes never execute (#70).
    if (
      existing.state === 'expired' ||
      (existing.state === 'approved' && existing.expiresAt && parseMs(existing.expiresAt) <= nowMs)
    ) {
      const cls = classifyActionTier({ actionId: existing.actionId });
      if (existing.state === 'approved') {
        await this.store.closePlan({
          planId: existing.id,
          allowedStates: ['approved'],
          targetState: 'expired',
          reason: 'expired before execution resume',
          actor: 'control-api',
          now: nowMs,
        });
      }
      await this._durableAudit({
        event: 'approval.resume_refused_expired',
        actor: 'control-api',
        subject: existing.id,
        data: buildApprovalAuditData({
          idempotencyKey: existing.approvalMessageRef || null,
          riskTier: cls.tier,
          surface: existing.approvalMessageRef
            ? String(existing.approvalMessageRef).split(':')[0]
            : 'pulse-support',
          timestamp: nowMs,
          approver: {
            kind: existing.approverSubject ? 'human' : 'none',
            subject: existing.approverSubject || null,
          },
          scope: {
            deploymentId: this.hub,
            slug: this.hub,
            targetKind: 'plan',
            targetId: existing.id,
            actionId: existing.actionId,
            payloadHash: existing.planHash,
            resource: `plan:${existing.id}`,
          },
          policySha: existing.envelope?.policy?.resolvedSha || '',
          outcome: 'refused',
          reason: 'approval_expired',
        }),
      });
      return { ok: false, reason: 'approval_expired' };
    }
    if (existing.state !== 'approved')
      return { ok: false, reason: `invalid_state:${existing.state}` };

    const leaseToken = randomUUID();
    const executionKey = `exec:${planId}:1`;
    const runningData = buildPlanAuditData(existing, {
      outcome: 'running',
      kitVersion: this.kitVersion,
      extra: { executionKey },
    });
    const leased = await this.store.acquireExecutionLease({
      planId,
      leaseToken,
      leaseTtlMs: this.leaseTtlMs,
      executionKey,
      outboxEvents: [
        this._makeAuditOutboxEvent({
          event: 'plan.running',
          actor: existing.authorizer || 'control-api',
          subject: existing.id,
          data: runningData,
        }),
      ],
      beforeCommit: async () => {
        await this._durableAudit({
          event: 'plan.running',
          actor: existing.authorizer || 'control-api',
          subject: existing.id,
          data: runningData,
        });
      },
      now: this.now(),
    });
    if (!leased.ok) return { ok: false, reason: leased.reason };

    const plan = leased.plan;
    let targetState = 'failed';
    let result = {};

    try {
      if (!verifyEnvelopeHash(plan.envelope, plan.planHash)) {
        targetState = 'failed';
        result = { reason: 'hash_mismatch' };
      } else {
        const policy = await this._loadValidPolicy();
        const actionDef = this.actions?.[plan.actionId];
        if (
          !actionDef ||
          actionDef.protected_effect === true ||
          (actionDef.executor !== 'server' && actionDef.executor !== 'workflow') ||
          !policy.allowedActions.includes(plan.actionId) ||
          policy.securityFloorVersion !== plan.envelope?.policy?.securityFloorVersion
        ) {
          targetState = 'failed';
          result = { reason: 'policy_refused' };
        } else {
          const executor = this.executors?.[plan.actionId];
          if (!executor?.execute) {
            targetState = 'failed';
            result = { reason: 'executor_unconfigured' };
          } else {
            const execOut = await executor.execute(plan.envelope, policy, plan.executionKey);
            targetState =
              execOut?.outcome === 'done'
                ? 'done'
                : execOut?.outcome === 'unknown'
                  ? 'unknown'
                  : 'failed';
            result = execOut?.detail
              ? { reason: execOut.reason || targetState, detail: execOut.detail }
              : { reason: execOut?.reason || targetState };
          }
        }
      }
    } catch (err) {
      if (err instanceof AmbiguousExecutionError) {
        // PRD 7.4, 7.5, A12: lost/ambiguous result -> `unknown`, NEVER retried automatically.
        targetState = 'unknown';
        result = { reason: 'ambiguous_result', message: err.message, detail: err.detail || {} };
      } else {
        targetState = 'failed';
        result = { reason: 'execution_error', message: String(err.message || err).slice(0, 500) };
      }
    }

    const doneData = buildPlanAuditData(plan, {
      outcome: targetState,
      kitVersion: this.kitVersion,
      extra: { executionKey: plan.executionKey, result },
    });
    const completed = await this.store.completeExecution({
      planId: plan.id,
      leaseToken,
      targetState,
      result,
      outboxEvents: [
        { kind: 'plan_finished', payload: { planId: plan.id, state: targetState } },
        this._makeAuditOutboxEvent({
          event: `plan.${targetState}`,
          actor: plan.authorizer || 'control-api',
          subject: plan.id,
          data: doneData,
        }),
      ],
      beforeCommit: async () => {
        await this._durableAudit({
          event: `plan.${targetState}`,
          actor: plan.authorizer || 'control-api',
          subject: plan.id,
          data: doneData,
        });
      },
      now: this.now(),
    });
    if (!completed.ok) return { ok: false, reason: completed.reason };

    if (typeof this.postReply === 'function' && (plan.threadRef || plan.cardId)) {
      await this.postReply({
        threadRef: plan.threadRef,
        cardId: plan.cardId,
        text: `Plan ${plan.n} (\`${plan.actionId}\`) finished: **${targetState}**${result.reason ? ` (${result.reason})` : ''}.`,
      });
    }
    if (this.mentionQueue?.enqueueEvent) {
      const actionDef = this.actions?.[plan.actionId];
      const executor = actionDef?.executor === 'workflow' ? 'workflow' : 'server';
      const dispatchRunId =
        result?.detail?.runId != null && String(result.detail.runId).trim()
          ? String(result.detail.runId).trim()
          : null;
      const targets = plan.envelope?.targets || {};
      await this.mentionQueue.enqueueEvent({
        id: randomUUID(),
        postId: `plan-finished:${plan.id}:${targetState}`,
        rule: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        rootId: plan.threadRef || plan.cardId || plan.id,
        channelId: 'control-api',
        channelName: 'plans',
        userId: 'control-api',
        userName: 'plans',
        kind: 'plan.finished',
        runId: dispatchRunId,
        text: '',
        caps: {
          source: 'plan',
          executor,
          planId: plan.id,
          n: plan.n,
          actionId: plan.actionId,
          state: targetState,
          reason: typeof result?.reason === 'string' ? result.reason : targetState,
          runId: dispatchRunId,
          cardId: plan.cardId,
          threadRef: plan.threadRef,
          ...(executor === 'workflow' && typeof targets.repo === 'string'
            ? { repo: targets.repo }
            : {}),
          ...(executor === 'workflow' && typeof targets.workflow === 'string'
            ? { workflow: targets.workflow }
            : {}),
        },
        createdAt: iso(this.now()),
      });
    }

    return { ok: true, plan: completed.plan };
  }

  /**
   * Verify GitHub Actions OIDC claims against a workflow plan's exact target repo,
   * workflow file, and ref (AX9, PRD 9.9). Throws HttpError 403 on any mismatch.
   */
  _assertWorkflowOidcClaims(plan, claims) {
    const targets = plan?.envelope?.targets || {};
    const repo = String(targets.repo || '').trim();
    const workflow = String(targets.workflow || '').trim();
    const ref = String(targets.ref || '').trim();
    if (!repo || !workflow || !ref) {
      throw new HttpError(409, 'plan is not a workflow plan');
    }
    const runId = String(claims?.run_id ?? '').trim();
    if (!/^\d+$/.test(runId)) {
      throw new HttpError(403, 'workflow token missing numeric run_id');
    }
    if (String(claims?.repository || '').trim() !== repo) {
      throw new HttpError(403, 'workflow token repository does not match envelope target');
    }
    const jwr = String(claims?.job_workflow_ref || '').trim();
    const expectedRefs = new Set([
      `${repo}/.github/workflows/${workflow}@refs/heads/${ref}`,
      `${repo}/.github/workflows/${workflow}@${ref}`,
    ]);
    if (!expectedRefs.has(jwr)) {
      throw new HttpError(403, 'workflow token job_workflow_ref does not match envelope target');
    }
    return { runId, repo, workflow, ref };
  }

  /**
   * AX9 envelope fetch & atomic consumption endpoint for GitHub Actions workflows
   * (`POST /api/hub/plans/:id/envelope`, PRD 9.9, A14):
   * Verifies OIDC claims + envelope hash, consumes the envelope strictly once for `claims.run_id`,
   * and refuses if another run already consumed it or the plan is terminal.
   */
  async fetchWorkflowEnvelope({ planId, envelopeHash, claims }) {
    const plan = await this.store.getPlan(planId);
    if (!plan) throw new HttpError(404, 'plan not found');
    const actionDef = this.actions?.[plan.actionId];
    if (actionDef?.executor !== 'workflow') {
      throw new HttpError(409, 'plan does not use a workflow executor');
    }
    const { runId } = this._assertWorkflowOidcClaims(plan, claims);
    if (!envelopeHash || envelopeHash !== plan.planHash) {
      throw new HttpError(403, 'envelopeHash mismatch');
    }
    if (!verifyEnvelopeHash(plan.envelope, plan.planHash)) {
      throw new HttpError(409, 'stored envelope hash integrity failure');
    }
    const consumed = await this.store.consumeWorkflowEnvelope({
      planId: plan.id,
      runId,
      now: this.now(),
    });
    if (!consumed.ok) {
      const status = consumed.reason === 'not_found' ? 404 : 409;
      throw new HttpError(status, `envelope consumption refused (${consumed.reason})`);
    }
    const actor = `github-workflow:${claims.repository}#${runId}`;
    const consumedData = buildPlanAuditData(consumed.plan, {
      outcome: 'running',
      kitVersion: this.kitVersion,
      extra: { executionKey: plan.executionKey, runId },
    });
    if (this.store.enqueueOutbox) {
      await this.store.enqueueOutbox({
        planId: plan.id,
        ...this._makeAuditOutboxEvent({
          event: 'plan.envelope_consumed',
          actor,
          subject: plan.id,
          data: consumedData,
        }),
        now: this.now(),
      });
    }
    await this._durableAudit({
      event: 'plan.envelope_consumed',
      actor,
      subject: plan.id,
      data: consumedData,
    });
    return {
      planId: consumed.plan.id,
      planHash: consumed.plan.planHash,
      executionKey: consumed.plan.executionKey,
      consumedRunId: consumed.plan.consumedRunId,
      envelope: consumed.plan.envelope,
    };
  }

  /**
   * AX9 terminal result callback from the workflow (`POST /api/hub/plans/:id/workflow-result`, PRD 9.9):
   * Must be authenticated by the exact same GitHub Actions run (`claims.run_id === consumedRunId`).
   */
  async reportWorkflowResult({ planId, claims, body }) {
    const plan = await this.store.getPlan(planId);
    if (!plan) throw new HttpError(404, 'plan not found');
    const { runId } = this._assertWorkflowOidcClaims(plan, claims);
    const b = body && typeof body === 'object' ? body : {};
    const outcome = b.outcome === 'done' ? 'done' : b.outcome === 'failed' ? 'failed' : '';
    if (!outcome) throw new HttpError(400, 'outcome must be done or failed');
    const actor = `github-workflow:${claims.repository}#${runId}`;
    const resultDetail = {
      runId,
      prUrl: typeof b.prUrl === 'string' ? b.prUrl.slice(0, 500) : null,
      prNumber: Number.isInteger(b.prNumber) ? b.prNumber : null,
      draft: b.draft === true,
      firewallClosed: b.firewallClosed === undefined ? null : Boolean(b.firewallClosed),
      message: typeof b.message === 'string' ? b.message.slice(0, 500) : '',
    };
    const wfAuditData = buildPlanAuditData(plan, {
      outcome,
      kitVersion: this.kitVersion,
      extra: { runId, detail: resultDetail },
    });
    const res = await this.store.recordWorkflowResult({
      planId: plan.id,
      runId,
      targetState: outcome,
      result: {
        reason: outcome === 'done' ? 'workflow_succeeded' : 'workflow_failed',
        detail: resultDetail,
      },
      actor,
      outboxEvents: [
        { kind: 'plan_finished', payload: { planId: plan.id, state: outcome } },
        this._makeAuditOutboxEvent({
          event: 'plan.workflow_completed',
          actor,
          subject: plan.id,
          data: wfAuditData,
        }),
      ],
      now: this.now(),
    });
    if (!res.ok) {
      throw new HttpError(409, `workflow result refused (${res.reason})`);
    }
    await this._durableAudit({
      event: 'plan.workflow_completed',
      actor,
      subject: plan.id,
      data: wfAuditData,
    });
    if (typeof this.postReply === 'function' && (plan.threadRef || plan.cardId)) {
      await this.postReply({
        threadRef: plan.threadRef,
        cardId: plan.cardId,
        text: `Plan ${plan.n} (\`${plan.actionId}\`) workflow run ${runId} finished: **${outcome}**${resultDetail.prUrl ? ` (${resultDetail.prUrl})` : ''}.`,
      });
    }
    if (this.mentionQueue?.enqueueEvent) {
      const targets = plan.envelope?.targets || {};
      await this.mentionQueue.enqueueEvent({
        id: randomUUID(),
        postId: `plan-finished:${plan.id}:${outcome}`,
        rule: 'hub-admin-assistant',
        mention: 'hub-admin-assistant',
        rootId: plan.threadRef || plan.cardId || plan.id,
        channelId: 'control-api',
        channelName: 'plans',
        userId: 'control-api',
        userName: 'plans',
        kind: 'plan.finished',
        runId,
        text: '',
        caps: {
          source: 'workflow',
          executor: 'workflow',
          planId: plan.id,
          n: plan.n,
          actionId: plan.actionId,
          state: outcome,
          reason: outcome === 'done' ? 'workflow_succeeded' : 'workflow_failed',
          runId,
          cardId: plan.cardId,
          threadRef: plan.threadRef,
          ...(typeof targets.repo === 'string' ? { repo: targets.repo } : {}),
          ...(typeof targets.workflow === 'string' ? { workflow: targets.workflow } : {}),
          ...(resultDetail.prNumber != null ? { prNumber: resultDetail.prNumber } : {}),
          draft: resultDetail.draft,
          ...(resultDetail.firewallClosed !== null
            ? { firewallClosed: resultDetail.firewallClosed }
            : {}),
        },
        createdAt: iso(this.now()),
      });
    }
    return { plan: res.plan };
  }

  /**
   * Reconciler for `unknown` plans (PRD 7.4, 7.5, A12): inspects target state without
   * ever re-executing the action, moving `unknown -> done | failed` once settled.
   */
  async reconcileUnknown(planId) {
    const plan = await this.store.getPlan(planId);
    if (plan?.state !== 'unknown') return { ok: false, reason: 'not_unknown' };
    const executor = this.executors?.[plan.actionId];
    if (!executor?.reconcile) return { ok: false, reason: 'no_reconciler' };
    const check = await executor.reconcile(plan.envelope, plan);
    if (!check?.settled) return { ok: false, reason: 'still_unknown' };
    const targetState = check.targetState === 'done' ? 'done' : 'failed';
    const recData = buildPlanAuditData(plan, {
      outcome: targetState,
      kitVersion: this.kitVersion,
      extra: { detail: check.detail || {} },
    });
    const res = await this.store.reconcileUnknown({
      planId: plan.id,
      targetState,
      result: { reconciled: true, detail: check.detail || {} },
      actor: 'control-api:reconciler',
      outboxEvents: [
        this._makeAuditOutboxEvent({
          event: 'plan.reconciled',
          actor: 'control-api:reconciler',
          subject: plan.id,
          data: recData,
        }),
      ],
      now: this.now(),
    });
    if (res.ok) {
      await this._durableAudit({
        event: 'plan.reconciled',
        actor: 'control-api:reconciler',
        subject: plan.id,
        data: recData,
      });
    }
    return res;
  }

  /**
   * AX8 durable audit outbox drain (PRD 9.12, A12):
   * Exports pending `kind='audit'` outbox rows to the immutable object-store AuditStream
   * (`requireObject: true`) and optional write-only independent audit sink.
   * Partial failures update payload flags (`exportedPrimary`, `exportedSink`) and keep the row
   * pending so retries never duplicate primary object-store writes and backlog remains visible.
   */
  async drainAuditOutbox(limit = 50) {
    const pending = await this.store.listPendingOutbox('audit', limit);
    let exported = 0;
    let failed = 0;
    const errors = [];
    for (const item of pending) {
      const payload = item.payload && typeof item.payload === 'object' ? { ...item.payload } : {};
      const record = {
        id: item.id,
        slug: payload.slug || this.hub,
        ts: payload.ts || item.createdAt,
        event: payload.event || 'plan.unknown',
        actor: payload.actor || 'control-api',
        subject: payload.subject || item.planId,
        data: payload.data && typeof payload.data === 'object' ? payload.data : {},
      };
      try {
        if (!payload.exportedPrimary) {
          if (typeof this.audit?.exportRecord === 'function') {
            await this.audit.exportRecord(record, { requireObject: true });
          } else if (typeof this.audit?.append === 'function') {
            // Legacy/in-memory audit fake already received inline event in _durableAudit.
          }
          payload.exportedPrimary = true;
        }
        if (this.independentAuditSink && !payload.exportedSink) {
          await this.independentAuditSink.write(record);
          payload.exportedSink = true;
        }
        await this.store.markOutboxDone(item.id, this.now());
        exported += 1;
      } catch (err) {
        failed += 1;
        const msg = err?.message || String(err);
        errors.push({ outboxId: item.id, planId: item.planId, error: msg });
        if (this.store.recordOutboxAttempt) {
          await this.store.recordOutboxAttempt(item.id, {
            error: msg,
            payload,
            now: this.now(),
          });
        }
      }
    }
    return { exported, failed, pending: pending.length - exported, errors };
  }

  /**
   * AX8 audit backlog telemetry (`GET /api/hub/plans/audit-backlog`, PRD 9.12, A12).
   */
  async auditOutboxStats(principal = null) {
    if (principal) this._assertPlanCaller(principal, false);
    const stats = this.store.getAuditOutboxStats
      ? await this.store.getAuditOutboxStats(this.now())
      : { pending: 0, exported: 0, oldestPendingAgeSeconds: 0, maxAttempts: 0 };
    return {
      ...stats,
      independentSinkConfigured: Boolean(this.independentAuditSink),
      checkedAt: iso(this.now()),
    };
  }

  /**
   * On process start: close unknown cloud-power plans from the runner's result records,
   * and record any resume this process did not start (a schedule or an operator).
   */
  async reconcileInstalledPower() {
    if (!this.power) return { reconciled: 0, observed: 0 };
    const unknown = await this.store.listPlans({ state: 'unknown', limit: 100 });
    let reconciled = 0;
    for (const plan of unknown) {
      if (!neverAutoRun(plan.actionId)) continue;
      const res = await this.reconcileUnknown(plan.id);
      if (res?.ok) reconciled += 1;
    }
    const observed = await this._observeForeignResumes();
    return { reconciled, observed };
  }

  async _observeForeignResumes() {
    if (typeof this.power?.listResumeRecords !== 'function') return 0;
    let records = [];
    try {
      records = await this.power.listResumeRecords();
    } catch {
      return 0;
    }
    const plans = await this.store.listPlans({ limit: 100 });
    let observed = 0;
    for (const item of records) {
      const record = item?.record;
      if (!record || !item.name) continue;
      const startedByUs = plans.some(
        (plan) =>
          plan.actionId === 'cloud-power-resume' &&
          (plan.planHash === record.planHash || plan.result?.detail?.runName === item.name),
      );
      if (startedByUs) continue;
      if (
        typeof this.store.powerRunSeen === 'function' &&
        (await this.store.powerRunSeen(item.name))
      ) {
        continue;
      }
      const schedule =
        record.planId === 'schedule' || String(item.clientTrackingId || '').startsWith('schedule-');
      const endedEarly =
        schedule &&
        plans.some((plan) => {
          if (plan.actionId !== 'cloud-power-pause') return false;
          const route = plan.envelope?.targets?.covered?.resumeRoute;
          if (route?.kind !== 'schedule' || !route.wakeAt) return false;
          const wake = Date.parse(route.wakeAt);
          const started = Date.parse(item.startTime);
          const created = Date.parse(plan.createdAt);
          if (!Number.isFinite(wake) || !Number.isFinite(started) || !Number.isFinite(created)) {
            return false;
          }
          return (
            started >= created && started >= wake - 5 * 60_000 && started <= wake + 6 * 60 * 60_000
          );
        });
      const actor = schedule ? 'runner:schedule' : 'runner';
      const data = {
        requester: actor,
        approver: null,
        authorizer: null,
        operation: 'resume',
        planId: record.planId,
        planHash: record.planHash,
        source: schedule ? 'schedule' : 'runner',
        endedEarly,
        targetSet: record.members,
        providerOperations: record.members,
        verifiedResult: {
          outcome: record.outcome,
          runName: item.name,
          planId: record.planId,
          planHash: record.planHash,
        },
      };
      if (typeof this.audit?.append !== 'function') continue;
      await this.audit.append({
        slug: this.hub,
        ts: iso(this.now()),
        event: 'cloud-power.observed',
        actor,
        subject: item.name,
        data,
      });
      if (typeof this.store.notePowerRun === 'function') await this.store.notePowerRun(item.name);
      observed += 1;
    }
    return observed;
  }

  /** Process pending `execute` outbox entries (single tick). */
  async drainOutbox(limit = 20) {
    const pending = await this.store.listPendingOutbox('execute', limit);
    const results = [];
    for (const item of pending) {
      const r = await this.executePlan(item.planId);
      if (
        r.ok ||
        r.reason === 'approval_expired' ||
        String(r.reason || '').startsWith('invalid_state:')
      ) {
        await this.store.markOutboxDone(item.id, this.now());
      }
      results.push({ outboxId: item.id, planId: item.planId, ...r });
    }
    return results;
  }
}
