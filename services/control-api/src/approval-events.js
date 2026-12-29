// Unified Approval Decision, Audit, Auto-Resume, and Support Overview Coordinator (#70, #95).
//
// Coordinates verified human hub-admin approvals across both `assistant_plans` (`plan:<id>`)
// and `requests` (`req:<id>`) with:
// - Single canonical blast-radius tiering via `./approval-tiers.js`
// - Durable Postgres / in-memory idempotency ledger (`approval_decisions`)
// - Unified audit trail schema (`approval.requested|approved|rejected|duplicate_refused|expired_refused|resume_refused_expired|denied|resumed|executed`)
// - Cross-surface event-driven auto-resume (`kind: 'approval.resumed'` textless work row)
// - G3-safe Hub Support Overview KPI + ticket queue aggregator (zero raw customer text)

import { createHash, randomUUID } from 'node:crypto';
import { assertApproverAllowed, classifyActionTier } from './approval-tiers.js';
import { actorOf } from './auth.js';
import { requestPayloadHash } from './confirmations.js';
import { HttpError } from './http.js';
import { log } from './log.js';
import { classifySupportGap } from './support-gap.js';

export const APPROVAL_SURFACES = Object.freeze([
  'pulse-support',
  'pulse-assistant',
  'pulse-chat',
  'planka',
  'mattermost',
  'teams',
  'mcp',
  'policy-auto',
]);

export const HTTP_APPROVAL_SURFACES = Object.freeze([
  'pulse-support',
  'pulse-assistant',
  'pulse-chat',
  'mcp',
]);

function isoOf(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

export function approverSubjectHashOf(subject) {
  const raw = String(subject || '').trim();
  if (!raw) return null;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Parse composite approval id: `plan:<id>` or `req:<id>`.
 * Throws 400 on malformed id.
 */
export function parseCompositeApprovalId(rawId) {
  const s = String(rawId || '').trim();
  const idx = s.indexOf(':');
  if (idx <= 0 || idx === s.length - 1) {
    throw new HttpError(400, 'approval id must have prefix plan:<id> or req:<id>');
  }
  const prefix = s.slice(0, idx);
  const targetId = s.slice(idx + 1).trim();
  if (!targetId || targetId.length > 128) {
    throw new HttpError(400, 'invalid approval target id');
  }
  if (prefix === 'plan') return { targetKind: 'plan', targetId, approvalId: `plan:${targetId}` };
  if (prefix === 'req' || prefix === 'request') {
    return { targetKind: 'request', targetId, approvalId: `req:${targetId}` };
  }
  throw new HttpError(400, 'approval id must have prefix plan:<id> or req:<id>');
}

export function formatCompositeApprovalId(targetKind, targetId) {
  return targetKind === 'plan' ? `plan:${targetId}` : `req:${targetId}`;
}

/**
 * Build the unified approval audit `data` payload consistent across all surfaces (#70 section 5).
 * Never includes secrets, bearer tokens, or raw customer free text.
 */
export function buildApprovalAuditData({
  decisionId = null,
  idempotencyKey = null,
  riskTier = 'T3_VERIFIED',
  surface = 'pulse-support',
  timestamp = null,
  approver = null,
  scope = null,
  policySha = '',
  autoMode = false,
  outcome = 'unknown',
  reason = '',
  extra = {},
} = {}) {
  const appObj = approver && typeof approver === 'object' ? approver : {};
  const scopeObj = scope && typeof scope === 'object' ? scope : {};
  return {
    decisionId: decisionId ? String(decisionId) : randomUUID(),
    idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
    riskTier: String(riskTier || 'T3_VERIFIED'),
    surface: String(surface || 'pulse-support'),
    timestamp: isoOf(timestamp) || new Date().toISOString(),
    approver: {
      kind: appObj.kind || 'none',
      subject: appObj.subject ?? null,
      email: appObj.email ?? null,
      client: appObj.client ?? null,
      mfaVerified: Boolean(appObj.mfaVerified),
      authTime: isoOf(appObj.authTime) || null,
    },
    scope: {
      deploymentId: String(scopeObj.deploymentId || 'hub'),
      slug: String(scopeObj.slug || scopeObj.deploymentId || 'hub'),
      targetKind: String(scopeObj.targetKind || 'request'),
      targetId: String(scopeObj.targetId || ''),
      actionId: String(scopeObj.actionId || ''),
      payloadHash: String(scopeObj.payloadHash || ''),
      resource: String(scopeObj.resource || ''),
    },
    policySha: String(policySha || ''),
    autoMode: Boolean(autoMode),
    outcome: String(outcome || 'unknown'),
    reason: String(reason || ''),
    ...extra,
  };
}

function approverFromPrincipal(principal) {
  if (!principal || typeof principal !== 'object') {
    return {
      kind: 'none',
      subject: null,
      email: null,
      client: null,
      mfaVerified: false,
      authTime: null,
    };
  }
  if (principal.kind === 'human') {
    return {
      kind: 'human',
      subject: principal.subject || principal.email || null,
      email: principal.email ? String(principal.email).toLowerCase() : null,
      client: principal.authorizedParty || principal.client || null,
      mfaVerified: principal.mfa !== false && principal.mfaVerified !== false,
      authTime: isoOf(principal.authTime || principal.auth_time) || null,
    };
  }
  return {
    kind: 'none',
    subject: principal.subject || principal.jti || principal.clientId || null,
    email: principal.email || null,
    client: principal.clientId || principal.authorizedParty || principal.kind || null,
    mfaVerified: false,
    authTime: null,
  };
}

/** In-memory durable-interface store for `approval_decisions` (tests and local fixtures). */
export class MemoryApprovalDecisionsStore {
  constructor() {
    this.rows = new Map(); // id -> row
    this.byIdempotencyKey = new Map(); // idempotencyKey -> id
  }

  async recordDecision(entry) {
    const key = entry.idempotencyKey ? String(entry.idempotencyKey) : null;
    if (key && this.byIdempotencyKey.has(key)) {
      const existing = this.rows.get(this.byIdempotencyKey.get(key));
      return {
        ok: false,
        reason: 'duplicate_idempotency_key',
        existing: existing ? { ...existing } : null,
      };
    }
    const id = entry.id || randomUUID();
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    const row = {
      id,
      targetKind: entry.targetKind,
      targetId: String(entry.targetId),
      actionId: String(entry.actionId || ''),
      tierCode: String(entry.tierCode || 'T3_VERIFIED'),
      riskTier: String(entry.riskTier || 'human-only'),
      payloadHash: String(entry.payloadHash || ''),
      state: String(entry.state || 'approved'),
      surface: String(entry.surface || 'pulse-support'),
      approverSubject: entry.approverSubject || null,
      approverEmail: entry.approverEmail || null,
      approverClient: entry.approverClient || null,
      mfaVerified: Boolean(entry.mfaVerified),
      idempotencyKey: key,
      note: String(entry.note || ''),
      auditId: entry.auditId || null,
      resumeEventId: entry.resumeEventId || null,
      expiresAt: isoOf(entry.expiresAt),
      decidedAt: isoOf(entry.decidedAt) || nowIso,
      resumedAt: isoOf(entry.resumedAt),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.rows.set(id, row);
    if (key) this.byIdempotencyKey.set(key, id);
    return { ok: true, decision: { ...row } };
  }

  async claimIdempotencyKey(key, metadata = {}) {
    if (!key) return { ok: true };
    if (this.byIdempotencyKey.has(key)) {
      const existing = this.rows.get(this.byIdempotencyKey.get(key));
      return {
        ok: false,
        reason: 'duplicate_idempotency_key',
        existing: existing ? { ...existing } : null,
      };
    }
    const res = await this.recordDecision({ ...metadata, idempotencyKey: key });
    return res;
  }

  async findByIdempotencyKey(key) {
    if (!key) return null;
    const id = this.byIdempotencyKey.get(String(key));
    const row = id ? this.rows.get(id) : null;
    return row ? { ...row } : null;
  }

  async findLatestByTarget(targetKind, targetId) {
    let latest = null;
    for (const row of this.rows.values()) {
      if (row.targetKind === targetKind && row.targetId === String(targetId)) {
        if (!latest || String(row.createdAt) >= String(latest.createdAt)) latest = row;
      }
    }
    return latest ? { ...latest } : null;
  }

  async updateResume(
    id,
    { resumeEventId = null, auditId = null, state = null, resumedAt = null, now = Date.now() },
  ) {
    const row = this.rows.get(id);
    if (!row) return null;
    if (resumeEventId !== null) row.resumeEventId = resumeEventId;
    if (auditId !== null) row.auditId = auditId;
    if (state !== null) row.state = state;
    if (resumedAt !== null) row.resumedAt = isoOf(resumedAt);
    row.updatedAt = isoOf(now) || new Date().toISOString();
    return { ...row };
  }

  async list({ targetKind = '', state = '', limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    return [...this.rows.values()]
      .filter((r) => (!targetKind || r.targetKind === targetKind) && (!state || r.state === state))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, cap)
      .map((r) => ({ ...r }));
  }
}

function mapPgDecisionRow(r) {
  if (!r) return null;
  return {
    id: String(r.id),
    targetKind: String(r.target_kind),
    targetId: String(r.target_id),
    actionId: String(r.action_id || ''),
    tierCode: String(r.tier_code),
    riskTier: String(r.risk_tier),
    payloadHash: String(r.payload_hash || ''),
    state: String(r.state),
    surface: String(r.surface),
    approverSubject: r.approver_subject || null,
    approverEmail: r.approver_email || null,
    approverClient: r.approver_client || null,
    mfaVerified: Boolean(r.mfa_verified),
    idempotencyKey: r.idempotency_key || null,
    note: String(r.note || ''),
    auditId: r.audit_id || null,
    resumeEventId: r.resume_event_id || null,
    expiresAt: isoOf(r.expires_at),
    decidedAt: isoOf(r.decided_at),
    resumedAt: isoOf(r.resumed_at),
    createdAt: isoOf(r.created_at),
    updatedAt: isoOf(r.updated_at),
  };
}

/** Postgres-backed `approval_decisions` store. */
export class PgApprovalDecisionsStore {
  constructor(pool) {
    this.pool = pool;
  }

  async recordDecision(entry) {
    const id = entry.id || randomUUID();
    const key = entry.idempotencyKey ? String(entry.idempotencyKey) : null;
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO approval_decisions (
           id, target_kind, target_id, action_id, tier_code, risk_tier, payload_hash,
           state, surface, approver_subject, approver_email, approver_client, mfa_verified,
           idempotency_key, note, audit_id, resume_event_id, expires_at, decided_at, resumed_at,
           created_at, updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7,
           $8, $9, $10, $11, $12, $13,
           $14, $15, $16, $17, $18, $19, $20,
           $21, $21
         ) RETURNING *`,
        [
          id,
          entry.targetKind,
          String(entry.targetId),
          String(entry.actionId || ''),
          String(entry.tierCode || 'T3_VERIFIED'),
          String(entry.riskTier || 'human-only'),
          String(entry.payloadHash || ''),
          String(entry.state || 'approved'),
          String(entry.surface || 'pulse-support'),
          entry.approverSubject || null,
          entry.approverEmail || null,
          entry.approverClient || null,
          Boolean(entry.mfaVerified),
          key,
          String(entry.note || ''),
          entry.auditId || null,
          entry.resumeEventId || null,
          isoOf(entry.expiresAt),
          isoOf(entry.decidedAt) || nowIso,
          isoOf(entry.resumedAt),
          nowIso,
        ],
      );
      return { ok: true, decision: mapPgDecisionRow(rows[0]) };
    } catch (err) {
      if (err?.code === '23505') {
        const existing = key ? await this.findByIdempotencyKey(key) : null;
        return { ok: false, reason: 'duplicate_idempotency_key', existing };
      }
      throw err;
    }
  }

  async findByIdempotencyKey(key) {
    if (!key) return null;
    const { rows } = await this.pool.query(
      'SELECT * FROM approval_decisions WHERE idempotency_key = $1',
      [String(key)],
    );
    return mapPgDecisionRow(rows[0]);
  }

  async findLatestByTarget(targetKind, targetId) {
    const { rows } = await this.pool.query(
      `SELECT * FROM approval_decisions
        WHERE target_kind = $1 AND target_id = $2
        ORDER BY created_at DESC LIMIT 1`,
      [targetKind, String(targetId)],
    );
    return mapPgDecisionRow(rows[0]);
  }

  async updateResume(
    id,
    { resumeEventId = null, auditId = null, state = null, resumedAt = null, now = Date.now() },
  ) {
    const { rows } = await this.pool.query(
      `UPDATE approval_decisions
          SET resume_event_id = COALESCE($2, resume_event_id),
              audit_id = COALESCE($3, audit_id),
              state = COALESCE($4, state),
              resumed_at = COALESCE($5, resumed_at),
              updated_at = $6
        WHERE id = $1
       RETURNING *`,
      [id, resumeEventId, auditId, state, isoOf(resumedAt), isoOf(now) || new Date().toISOString()],
    );
    return mapPgDecisionRow(rows[0]);
  }

  async list({ targetKind = '', state = '', limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const where = [];
    const args = [];
    if (targetKind) {
      args.push(targetKind);
      where.push(`target_kind = $${args.length}`);
    }
    if (state) {
      args.push(state);
      where.push(`state = $${args.length}`);
    }
    args.push(cap);
    const { rows } = await this.pool.query(
      `SELECT * FROM approval_decisions ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC LIMIT $${args.length}`,
      args,
    );
    return rows.map(mapPgDecisionRow);
  }
}

function summarizePlanScope(plan) {
  const targets = plan?.envelope?.targets || {};
  let target = String(plan?.hub || 'hub');
  if (targets.namespace && targets.deployment) {
    target = `${targets.namespace}/${targets.deployment}`;
  } else if (targets.app) {
    target = String(targets.app);
  } else if (targets.repo && targets.number) {
    target = `${targets.repo}#${targets.number}`;
  } else if (targets.repo) {
    target = String(targets.repo);
  }
  return {
    tenant: plan?.hub ? String(plan.hub) : 'hub',
    resource: `plan:${plan?.id || ''}`,
    target,
  };
}

function mapPlanStatusToApprovalStatus(state) {
  if (state === 'open' || state === 'publishing') return 'pending';
  if (state === 'approved' || state === 'running' || state === 'done') return 'approved';
  if (state === 'expired') return 'expired';
  if (state === 'closed' || state === 'failed' || state === 'unknown') return 'rejected';
  return 'pending';
}

function mapRequestStatusToApprovalStatus(status) {
  if (status === 'open' || status === 'needs-human') return 'pending';
  if (status === 'approved' || status === 'applied') return 'approved';
  if (status === 'rejected' || status === 'cancelled' || status === 'closed') return 'rejected';
  return 'pending';
}

/**
 * Enqueue a textless `kind: 'approval.resumed'` work row on `mention_queue` with
 * DB-level UNIQUE deduplication via `post_id = approval-resume:<decisionId>`.
 */
export async function enqueueApprovalResumed(
  mentionQueue,
  {
    decisionId,
    targetKind,
    targetId,
    planId = null,
    requestId = null,
    cardId = null,
    threadRef = null,
    actionId = '',
    tierCode = 'T2',
    surface = 'pulse-support',
    outcome = 'approved',
    approverSubject = '',
    approvedAt = null,
    now = Date.now,
  },
) {
  if (!mentionQueue) return { triggered: false, eventId: null };
  const enqueueFn =
    typeof mentionQueue.enqueueEvent === 'function'
      ? (row) => mentionQueue.enqueueEvent(row)
      : typeof mentionQueue.enqueue === 'function'
        ? (row) => mentionQueue.enqueue(row)
        : null;
  if (!enqueueFn) return { triggered: false, eventId: null };

  const id = randomUUID();
  const postId = `approval-resume:${String(decisionId || id).slice(0, 80)}`;
  const ts = isoOf(approvedAt) || new Date(now()).toISOString();
  const capsRiskTier =
    tierCode === 'T1' || tierCode === 'T2' || tierCode === 'T3_VERIFIED' ? tierCode : 'T3_VERIFIED';

  const row = {
    id,
    postId,
    rule: 'hub-admin-assistant',
    mention: 'hub-admin-assistant',
    rootId: threadRef || cardId || requestId || planId || targetId || id,
    channelId: 'control-api',
    channelName: 'approvals',
    userId: 'control-api',
    userName: 'approvals',
    kind: 'approval.resumed',
    text: '',
    textTruncated: false,
    ...(requestId ? { requestId } : {}),
    caps: {
      source: 'approval',
      decisionId: String(decisionId || id),
      targetKind,
      targetId: String(targetId),
      planId: planId ? String(planId) : null,
      requestId: requestId ? String(requestId) : null,
      cardId: cardId ? String(cardId) : null,
      threadRef: threadRef ? String(threadRef) : null,
      actionId: String(actionId || targetKind),
      riskTier: capsRiskTier,
      surface: String(surface || 'pulse-support'),
      outcome: outcome === 'rejected' ? 'rejected' : 'approved',
      approverSubjectHash: approverSubjectHashOf(approverSubject),
      approvedAt: ts,
    },
    createdAt: ts,
  };
  const res = await enqueueFn(row);
  return {
    triggered: Boolean(res?.inserted || res?.id || res?.postId),
    eventId: res?.id || id,
    postId: res?.postId || postId,
  };
}

/**
 * Unified Approval Coordinator serving:
 * - GET /api/hub/approvals
 * - GET /api/hub/approvals/:id
 * - POST /api/hub/approvals/:id/approve
 * - POST /api/hub/approvals/:id/reject
 * - GET /api/hub/support/overview
 */
export class ApprovalCoordinator {
  constructor({
    plans = null,
    requests = null,
    mentionQueue = null,
    audit = null,
    confirmations = null,
    assistantSettings = null,
    chatIdentities = null,
    assistantAccounts = [],
    store = null,
    hubSlug = 'hub',
    platformRepo = '',
    now = Date.now,
  } = {}) {
    this.plans = plans;
    this.requests = requests;
    this.mentionQueue = mentionQueue;
    this.audit = audit;
    this.confirmations = confirmations;
    this.assistantSettings = assistantSettings;
    this.chatIdentities = chatIdentities;
    this.assistantAccounts = Array.isArray(assistantAccounts) ? assistantAccounts : [];
    this.store = store || new MemoryApprovalDecisionsStore();
    this.hubSlug = String(hubSlug || 'hub');
    this.platformRepo = String(platformRepo || '');
    this.now = now;
    this._inFlightTargets = new Set();
  }

  async _autoModeEnabled() {
    if (!this.assistantSettings?.isNeedsAdminAutoEnabled) return false;
    try {
      return await this.assistantSettings.isNeedsAdminAutoEnabled(this.hubSlug);
    } catch {
      return false;
    }
  }

  async _auditEvent(event, actor, subject, data, slug = this.hubSlug) {
    if (!this.audit?.append) return null;
    try {
      const rec = await this.audit.append({
        slug: slug || this.hubSlug,
        event,
        actor: String(actor || 'control-api'),
        subject: String(subject || ''),
        data,
      });
      return rec?.id || null;
    } catch (err) {
      log.warn('approval audit append failed', { event, subject, error: err.message });
      return null;
    }
  }

  _assertHumanHubAdmin(principal, surface = 'pulse-support', tier = 'T2') {
    return assertApproverAllowed({
      tier,
      principal,
      assistantAccounts: this.assistantAccounts,
      surface,
    });
  }

  _formatPlanApproval(plan, decision = null) {
    const cls = classifyActionTier({ actionId: plan.actionId });
    const status = mapPlanStatusToApprovalStatus(plan.state);
    const resumeStatus =
      plan.state === 'done'
        ? 'done'
        : plan.state === 'failed'
          ? 'failed'
          : plan.state === 'running'
            ? 'running'
            : plan.state === 'approved'
              ? 'triggered'
              : decision?.resumeEventId
                ? 'triggered'
                : 'none';
    return {
      approvalId: formatCompositeApprovalId('plan', plan.id),
      targetKind: 'plan',
      targetId: plan.id,
      requestId: null,
      planId: plan.id,
      cardId: plan.cardId || null,
      slug: plan.hub || this.hubSlug,
      action: plan.actionId,
      riskTier: cls.riskTier,
      tierCode: cls.tier,
      requiresConfirmationStep: cls.requiresConfirmationStep,
      scope: summarizePlanScope(plan),
      summary: String(plan.envelope?.display?.why || `Plan ${plan.n}: ${plan.actionId}`).slice(
        0,
        240,
      ),
      effect: String(plan.envelope?.display?.effect || ''),
      rollback: String(plan.envelope?.display?.rollback || ''),
      status,
      expiresAt: isoOf(plan.expiresAt),
      payloadHash: plan.planHash,
      auditId: decision?.auditId || null,
      decidedBy: plan.authorizer || decision?.approverEmail || null,
      decidedAt: decision?.decidedAt || (status !== 'pending' ? isoOf(plan.updatedAt) : null),
      surface:
        decision?.surface ||
        (plan.approvalMessageRef ? String(plan.approvalMessageRef).split(':')[0] : null),
      surfaceOrigin: plan.cardId ? 'planka' : plan.threadRef ? 'pulse-chat' : 'pulse-support',
      resumeStatus,
    };
  }

  _formatRequestApproval(req, decision = null) {
    const gap = classifySupportGap(req);
    const cls = classifyActionTier({
      kind: req.kind,
      request: req,
      gap,
    });
    const payloadHash = requestPayloadHash(req);
    const status = mapRequestStatusToApprovalStatus(req.status);
    // G3-safe summary: strictly structured descriptor (kind + slug + id), NEVER raw customer summary/body.
    const safeSummary = `${req.kind} request for ${req.slug} (${req.id})`;
    const resumeStatus =
      req.status === 'applied'
        ? 'done'
        : decision?.resumeEventId || req.approval?.resumeEventId
          ? 'triggered'
          : req.status === 'approved'
            ? 'triggered'
            : 'none';
    return {
      approvalId: formatCompositeApprovalId('request', req.id),
      targetKind: 'request',
      targetId: req.id,
      requestId: req.id,
      planId: null,
      cardId: req.payload?.cardId || req.payload?.card || null,
      slug: req.slug,
      action: req.kind,
      riskTier: cls.riskTier,
      tierCode: cls.tier,
      requiresConfirmationStep: cls.requiresConfirmationStep,
      scope: {
        tenant: req.slug,
        resource: `request:${req.id}`,
        target: `${req.slug}:${req.kind}`,
      },
      summary: safeSummary,
      effect:
        req.kind === 'support'
          ? 'Records verified human approval and auto-resumes Hub support triage and Planka mirror sync.'
          : `Approves and applies ${req.kind} request for ${req.slug}.`,
      rollback:
        req.kind === 'support'
          ? 'Revert any follow-up action or close the ticket with a reason.'
          : 'Revert the resulting fleet PR or configuration directive.',
      status,
      expiresAt: decision?.expiresAt || null,
      payloadHash,
      auditId: decision?.auditId || null,
      decidedBy: req.decidedBy || decision?.approverEmail || null,
      decidedAt:
        decision?.decidedAt ||
        isoOf(req.approval?.at) ||
        (status !== 'pending' ? isoOf(req.updatedAt) : null),
      surface: decision?.surface || req.approval?.surface || req.approval?.channel || null,
      surfaceOrigin: 'pulse-support',
      resumeStatus,
    };
  }

  /** Build pendingApproval descriptor for a support overview ticket row (or null if not pending). */
  pendingApprovalForRequest(req) {
    if (!req || (req.status !== 'open' && req.status !== 'needs-human')) return null;
    const item = this._formatRequestApproval(req);
    return {
      approvalId: item.approvalId,
      targetKind: item.targetKind,
      targetId: item.targetId,
      action: item.action,
      riskTier: item.riskTier,
      tierCode: item.tierCode,
      requiresConfirmationStep: item.requiresConfirmationStep,
      scope: item.scope,
      summary: item.summary,
      payloadHash: item.payloadHash,
      expiresAt: item.expiresAt,
      surfaceOrigin: item.surfaceOrigin,
    };
  }

  async listApprovals(principal, { status = 'pending', limit = 50 } = {}) {
    const auth = this._assertHumanHubAdmin(principal, 'pulse-support', 'T1');
    if (!auth.ok) {
      await this._auditEvent(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        'approvals:list',
        buildApprovalAuditData({
          riskTier: 'T1',
          surface: 'pulse-support',
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: {
            deploymentId: this.hubSlug,
            slug: this.hubSlug,
            targetKind: 'request',
            targetId: '*',
            actionId: 'approvals:list',
          },
          autoMode: await this._autoModeEnabled(),
          outcome: 'refused',
          reason: auth.code,
        }),
      );
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const filter = String(status || 'pending')
      .trim()
      .toLowerCase();
    const out = [];

    if (this.plans?.store?.listPlans) {
      const planState = filter === 'pending' ? 'open' : filter === 'all' ? '' : '';
      const planRows = await this.plans.store.listPlans({ state: planState, limit: cap });
      for (const p of planRows) {
        const decision = await this.store.findLatestByTarget('plan', p.id);
        const formatted = this._formatPlanApproval(p, decision);
        if (filter === 'all' || formatted.status === filter) out.push(formatted);
      }
    }
    if (this.requests?.list) {
      const reqStatus = filter === 'pending' ? ['open', 'needs-human'] : undefined;
      const reqRows = await this.requests.list({ status: reqStatus, limit: cap, comments: false });
      for (const r of reqRows) {
        const decision = await this.store.findLatestByTarget('request', r.id);
        const formatted = this._formatRequestApproval(r, decision);
        if (filter === 'all' || formatted.status === filter) out.push(formatted);
      }
    }

    return { approvals: out.slice(0, cap) };
  }

  async getApproval(principal, rawId) {
    const auth = this._assertHumanHubAdmin(principal, 'pulse-support', 'T1');
    if (!auth.ok) {
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    const { targetKind, targetId } = parseCompositeApprovalId(rawId);
    const decision = await this.store.findLatestByTarget(targetKind, targetId);
    if (targetKind === 'plan') {
      if (!this.plans?.store?.getPlan)
        throw new HttpError(503, 'assistant plans are not configured');
      const plan = await this.plans.store.getPlan(targetId);
      if (!plan) throw new HttpError(404, 'approval target plan not found');
      return this._formatPlanApproval(plan, decision);
    }
    if (!this.requests?.get) throw new HttpError(503, 'requests service is not configured');
    const req = await this.requests.get(targetId);
    if (!req) throw new HttpError(404, 'approval target request not found');
    return this._formatRequestApproval(req, decision);
  }

  async decide(principal, rawId, decision, body = {}) {
    if (decision !== 'approve' && decision !== 'reject') {
      throw new HttpError(400, 'decision must be approve or reject');
    }
    if (body && (typeof body !== 'object' || Array.isArray(body))) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const b = body || {};
    const surface =
      b.surface !== undefined && b.surface !== null && String(b.surface).trim() !== ''
        ? String(b.surface).trim().toLowerCase()
        : 'pulse-support';
    if (!HTTP_APPROVAL_SURFACES.includes(surface)) {
      throw new HttpError(400, `surface must be one of ${HTTP_APPROVAL_SURFACES.join(', ')}`);
    }

    const { targetKind, targetId, approvalId } = parseCompositeApprovalId(rawId);
    const idempotencyKey =
      typeof b.idempotencyKey === 'string' && b.idempotencyKey.trim()
        ? `${surface}:${b.idempotencyKey.trim().slice(0, 120)}`
        : null;
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
    const payloadHash = typeof b.payloadHash === 'string' ? b.payloadHash.trim() : '';
    const confirmationId = typeof b.confirmationId === 'string' ? b.confirmationId.trim() : '';

    // Pre-check caller authority before any mutation (fail-closed + audited).
    const baseAuth = this._assertHumanHubAdmin(principal, surface, 'T2');
    if (!baseAuth.ok) {
      await this._auditEvent(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        approvalId,
        buildApprovalAuditData({
          idempotencyKey,
          riskTier: 'T3_VERIFIED',
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: {
            deploymentId: this.hubSlug,
            slug: this.hubSlug,
            targetKind,
            targetId,
            actionId: decision,
            payloadHash,
            resource: approvalId,
          },
          autoMode: await this._autoModeEnabled(),
          outcome: 'refused',
          reason: baseAuth.code,
        }),
      );
      throw new HttpError(baseAuth.status, baseAuth.reason, { code: baseAuth.code });
    }

    // Route `plan:<id>` directly to PlansService human-session handlers
    if (targetKind === 'plan') {
      if (!this.plans) throw new HttpError(503, 'assistant plans are not configured');
      if (decision === 'approve') {
        const res = await this.plans.approveByHumanSession(principal, {
          planId: targetId,
          planHash: payloadHash,
          surface,
          idempotencyKey: b.idempotencyKey || '',
          note,
          confirmationId,
        });
        await this.store.recordDecision({
          id: res.decisionId,
          targetKind: 'plan',
          targetId,
          actionId: res.plan.actionId,
          tierCode: res.tierCode,
          riskTier: res.riskTier,
          payloadHash: res.plan.planHash,
          state: 'approved',
          surface,
          approverSubject: baseAuth.subject,
          approverEmail: baseAuth.email,
          approverClient: baseAuth.client,
          mfaVerified: baseAuth.mfaVerified,
          idempotencyKey,
          note,
          auditId: res.auditId || null,
          resumeEventId: res.resumeEventId || null,
          expiresAt: res.plan.expiresAt,
          decidedAt: res.decidedAt,
          now: this.now(),
        });
        return {
          ok: true,
          approvalId,
          decisionId: res.decisionId,
          status: 'approved',
          decidedBy: res.decidedBy,
          decidedAt: res.decidedAt,
          surface,
          action: res.plan.actionId,
          riskTier: res.riskTier,
          tierCode: res.tierCode,
          auditId: res.auditId || null,
          resume: {
            triggered: Boolean(res.resumeEventId || res.drainScheduled),
            target: 'plan-executor',
            eventId: res.resumeEventId || null,
          },
        };
      }
      const res = await this.plans.rejectByHumanSession(principal, {
        planId: targetId,
        planHash: payloadHash,
        surface,
        idempotencyKey: b.idempotencyKey || '',
        note,
      });
      await this.store.recordDecision({
        id: res.decisionId,
        targetKind: 'plan',
        targetId,
        actionId: res.plan.actionId,
        tierCode: res.tierCode,
        riskTier: res.riskTier,
        payloadHash: res.plan.planHash,
        state: 'rejected',
        surface,
        approverSubject: baseAuth.subject,
        approverEmail: baseAuth.email,
        approverClient: baseAuth.client,
        mfaVerified: baseAuth.mfaVerified,
        idempotencyKey,
        note,
        auditId: res.auditId || null,
        expiresAt: res.plan.expiresAt,
        decidedAt: res.decidedAt,
        now: this.now(),
      });
      return {
        ok: true,
        approvalId,
        decisionId: res.decisionId,
        status: 'rejected',
        decidedBy: res.decidedBy,
        decidedAt: res.decidedAt,
        surface,
        action: res.plan.actionId,
        riskTier: res.riskTier,
        tierCode: res.tierCode,
        auditId: res.auditId || null,
        resume: { triggered: false, target: null, eventId: null },
      };
    }

    // Request target (`req:<id>`)
    if (!this.requests) throw new HttpError(503, 'requests service is not configured');
    const req = await this.requests.get(targetId);
    if (!req) throw new HttpError(404, 'unknown request');

    const gap = classifySupportGap(req);
    const cls = classifyActionTier({ kind: req.kind, request: req, gap });
    const tierAuth = this._assertHumanHubAdmin(principal, surface, cls.tier);
    const decisionId = randomUUID();
    const expectedHash = requestPayloadHash(req);
    const autoMode = await this._autoModeEnabled();
    const baseScope = {
      deploymentId: this.hubSlug,
      slug: req.slug,
      targetKind: 'request',
      targetId: req.id,
      actionId: req.kind,
      payloadHash: expectedHash,
      resource: `request:${req.id}`,
    };

    if (!tierAuth.ok) {
      await this._auditEvent(
        'approval.denied',
        actorOf(principal),
        req.id,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: baseScope,
          autoMode,
          outcome: 'refused',
          reason: tierAuth.code,
        }),
        req.slug,
      );
      throw new HttpError(tierAuth.status, tierAuth.reason, { code: tierAuth.code });
    }

    // Live Keycloak hub-admin check when directory is configured
    if (this.chatIdentities?.directory?.isHubAdminSubject && principal.subject) {
      const live = await this.chatIdentities.directory.isHubAdminSubject(principal.subject);
      if (!live?.ok) {
        await this._auditEvent(
          'approval.denied',
          actorOf(principal),
          req.id,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope: baseScope,
            autoMode,
            outcome: 'refused',
            reason: live?.reason || 'not_hub_admin',
          }),
          req.slug,
        );
        throw new HttpError(403, 'live hub-admin directory check refused approval', {
          code: 'not_hub_admin',
        });
      }
    }

    // Payload hash pinning (when provided or always required on approve)
    if (!payloadHash || payloadHash !== expectedHash) {
      await this._auditEvent(
        'approval.denied',
        actorOf(principal),
        req.id,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: baseScope,
          autoMode,
          outcome: 'refused',
          reason: 'payload_hash_mismatch',
        }),
        req.slug,
      );
      throw new HttpError(409, 'payloadHash does not match current request revision', {
        code: 'payload_hash_mismatch',
      });
    }

    // Check idempotency key reuse before state change
    if (idempotencyKey) {
      const existingByKey = await this.store.findByIdempotencyKey(idempotencyKey);
      if (existingByKey) {
        await this._auditEvent(
          'approval.duplicate_refused',
          actorOf(principal),
          req.id,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope: baseScope,
            autoMode,
            outcome: 'refused',
            reason: 'duplicate_idempotency_key',
          }),
          req.slug,
        );
        throw new HttpError(409, 'idempotencyKey has already been used', {
          code: 'duplicate_approval',
          currentState: req.status,
        });
      }
    }

    // Concurrency guard for parallel double-clicks on same request
    const lockKey = `request:${req.id}`;
    if (this._inFlightTargets.has(lockKey)) {
      await this._auditEvent(
        'approval.duplicate_refused',
        actorOf(principal),
        req.id,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: baseScope,
          autoMode,
          outcome: 'refused',
          reason: 'concurrent_duplicate_approval',
        }),
        req.slug,
      );
      throw new HttpError(409, 'request approval is already in progress', {
        code: 'duplicate_approval',
        currentState: req.status,
      });
    }

    // Already-decided / duplicate check
    if (req.status !== 'open' && req.status !== 'needs-human') {
      const code =
        req.status === 'approved' || req.status === 'applied'
          ? 'duplicate_approval'
          : 'already_decided';
      await this._auditEvent(
        'approval.duplicate_refused',
        actorOf(principal),
        req.id,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: baseScope,
          autoMode,
          outcome: 'refused',
          reason: `already_${req.status}`,
        }),
        req.slug,
      );
      throw new HttpError(409, `cannot ${decision} request in status ${req.status}`, {
        code,
        currentState: req.status,
      });
    }

    // Confirmation check for T3_VERIFIED approvals (rejects stay 1-click unless confirmationId is explicitly supplied)
    if (
      this.confirmations &&
      ((decision === 'approve' && cls.requiresConfirmationStep) || confirmationId)
    ) {
      if (!confirmationId) {
        const created = this.confirmations.create({
          subject: principal.subject,
          action: decision === 'approve' ? 'request.approve' : 'request.reject',
          payloadHash: expectedHash,
          resource: `request:${req.id}`,
        });
        await this._auditEvent(
          'approval.denied',
          actorOf(principal),
          req.id,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope: baseScope,
            autoMode,
            outcome: 'refused',
            reason: 'confirmation_required',
          }),
          req.slug,
        );
        throw new HttpError(403, 'fresh confirmation is required for high-risk approval', {
          code: 'confirmation_required',
          confirmationId: created.id,
          confirmationUrl: created.confirmationUrl,
        });
      }
      try {
        this.confirmations.consume({
          id: confirmationId,
          subject: principal.subject,
          action: decision === 'approve' ? 'request.approve' : 'request.reject',
          payloadHash: expectedHash,
          resource: `request:${req.id}`,
        });
      } catch (err) {
        const isExpired = /expired/i.test(String(err?.message || ''));
        await this._auditEvent(
          isExpired ? 'approval.expired_refused' : 'approval.denied',
          actorOf(principal),
          req.id,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope: baseScope,
            autoMode,
            outcome: 'refused',
            reason: isExpired ? 'confirmation_expired' : 'confirmation_invalid',
          }),
          req.slug,
        );
        if (isExpired) {
          throw new HttpError(410, 'approval confirmation expired', {
            code: 'approval_expired',
          });
        }
        throw new HttpError(err.status || 403, err.message, { code: 'confirmation_invalid' });
      }
    }

    this._inFlightTargets.add(lockKey);
    try {
      // Reserve idempotencyKey atomically before mutating request
      const recorded = await this.store.recordDecision({
        id: decisionId,
        targetKind: 'request',
        targetId: req.id,
        actionId: req.kind,
        tierCode: cls.tier,
        riskTier: cls.riskTier,
        payloadHash: expectedHash,
        state: decision === 'approve' ? 'approved' : 'rejected',
        surface,
        approverSubject: tierAuth.subject,
        approverEmail: tierAuth.email,
        approverClient: tierAuth.client,
        mfaVerified: tierAuth.mfaVerified,
        idempotencyKey,
        note,
        decidedAt: this.now(),
        now: this.now(),
      });
      if (!recorded.ok) {
        await this._auditEvent(
          'approval.duplicate_refused',
          actorOf(principal),
          req.id,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope: baseScope,
            autoMode,
            outcome: 'refused',
            reason: 'duplicate_idempotency_key',
          }),
          req.slug,
        );
        throw new HttpError(409, 'duplicate approval refused', {
          code: 'duplicate_approval',
          currentState: req.status,
        });
      }

      const decidedAt = new Date(this.now()).toISOString();
      let updated;
      if (decision === 'approve') {
        updated = await this.requests.approve(req.id, principal, {
          note,
          surface,
          idempotencyKey: b.idempotencyKey || decisionId,
          decisionId,
          riskTier: cls.tier,
          payloadHash: expectedHash,
          updatedAt: req.updatedAt,
          verifiedApproval: true,
        });
      } else {
        updated = await this.requests.reject(req.id, principal, {
          note,
          surface,
          idempotencyKey: b.idempotencyKey || decisionId,
          decisionId,
          payloadHash: expectedHash,
          updatedAt: req.updatedAt,
        });
      }

      const auditId = await this._auditEvent(
        decision === 'approve' ? 'approval.approved' : 'approval.rejected',
        actorOf(principal),
        req.id,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: decidedAt,
          approver: approverFromPrincipal(principal),
          scope: baseScope,
          autoMode,
          outcome: decision === 'approve' ? 'approved' : 'rejected',
          reason: decision === 'approve' ? 'verified_human_approval' : 'verified_human_rejection',
        }),
        req.slug,
      );

      let resume = { triggered: false, target: null, eventId: null };
      if (decision === 'approve') {
        const existingEventId = updated?.approval?.resumeEventId || null;
        if (existingEventId) {
          resume = { triggered: true, target: 'mention-queue', eventId: existingEventId };
        } else {
          const enq = await enqueueApprovalResumed(this.mentionQueue, {
            decisionId,
            targetKind: 'request',
            targetId: req.id,
            requestId: req.id,
            cardId: req.payload?.cardId || req.payload?.card || null,
            actionId: req.kind,
            tierCode: cls.tier,
            surface,
            outcome: 'approved',
            approverSubject: tierAuth.subject,
            approvedAt: decidedAt,
            now: this.now,
          });
          resume = {
            triggered: enq.triggered,
            target: enq.triggered ? 'mention-queue' : null,
            eventId: enq.eventId,
          };
          if (enq.triggered) {
            await this._auditEvent(
              'approval.resumed',
              'control-api',
              req.id,
              buildApprovalAuditData({
                decisionId,
                idempotencyKey,
                riskTier: cls.tier,
                surface,
                timestamp: decidedAt,
                approver: approverFromPrincipal(principal),
                scope: baseScope,
                autoMode,
                outcome: 'resumed',
                reason: 'auto_resume_enqueued',
                extra: { resumeEventId: enq.eventId },
              }),
              req.slug,
            );
          }
        }
      }

      await this.store.updateResume(decisionId, {
        resumeEventId: resume.eventId,
        auditId,
        resumedAt: resume.triggered ? decidedAt : null,
        now: this.now(),
      });

      return {
        ok: true,
        approvalId,
        decisionId,
        status: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: updated?.decidedBy || actorOf(principal),
        decidedAt,
        surface,
        action: req.kind,
        riskTier: cls.riskTier,
        tierCode: cls.tier,
        auditId,
        resume,
      };
    } finally {
      this._inFlightTargets.delete(lockKey);
    }
  }

  /** Authorized GET /api/hub/support/overview?limit=500 handler. */
  async supportOverview(principal, { limit = 500 } = {}) {
    const auth = this._assertHumanHubAdmin(principal, 'pulse-support', 'T1');
    if (!auth.ok) {
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    if (!this.requests?.supportOverview) {
      throw new HttpError(503, 'support overview is not configured');
    }
    return this.requests.supportOverview({
      limit,
      platformRepo: this.platformRepo,
      pendingApprovalFor: (req) => this.pendingApprovalForRequest(req),
    });
  }
}
