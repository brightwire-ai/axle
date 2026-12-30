// Verified Hub Admin Assistant approval decisions, audit, and auto-resume (#70).
//
// Coordinates human hub-admin approvals across plans (`plan:<id>`), requests
// (`req:<id>`), and gated card steps (`card:<id>`):
// - Single-winner idempotency (409) and post-expiry refusal (410), both audited
// - Unified audit with approver, surface, scope, and tier
// - One textless `approval.resumed` work row per verified approval
// - Resume for card and ticket approvals even when plans are disabled

import { createHash, randomUUID } from 'node:crypto';
import { assertApproverAllowed, classifyActionTier } from './approval-tiers.js';
import { actorOf } from './auth.js';
import { requestPayloadHash } from './confirmations.js';
import { HttpError } from './http.js';
import { log } from './log.js';

export const APPROVAL_SURFACES = Object.freeze([
  'pulse-support',
  'pulse-assistant',
  'planka',
  'mattermost',
  'teams',
]);

export const HTTP_APPROVAL_SURFACES = Object.freeze(['pulse-support', 'pulse-assistant']);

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

export function parseCompositeApprovalId(rawId) {
  const s = String(rawId || '').trim();
  const idx = s.indexOf(':');
  if (idx <= 0 || idx === s.length - 1) {
    throw new HttpError(400, 'approval id must have prefix plan:<id>, req:<id>, or card:<id>');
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
  if (prefix === 'card') return { targetKind: 'card', targetId, approvalId: `card:${targetId}` };
  throw new HttpError(400, 'approval id must have prefix plan:<id>, req:<id>, or card:<id>');
}

export function formatCompositeApprovalId(targetKind, targetId) {
  if (targetKind === 'plan') return `plan:${targetId}`;
  if (targetKind === 'card') return `card:${targetId}`;
  return `req:${targetId}`;
}

export function buildApprovalAuditData({
  decisionId = null,
  idempotencyKey = null,
  riskTier = 'T3_VERIFIED',
  surface = 'pulse-assistant',
  timestamp = null,
  approver = null,
  scope = null,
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
    surface: String(surface || 'pulse-assistant'),
    timestamp: isoOf(timestamp) || new Date().toISOString(),
    approver: {
      kind: appObj.kind || 'none',
      subject: appObj.subject ?? null,
      email: appObj.email ?? null,
      client: appObj.client ?? null,
      mfaVerified: appObj.mfaVerified === true ? true : appObj.mfaVerified === false ? false : null,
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
      cardId: scopeObj.cardId ? String(scopeObj.cardId) : undefined,
      repo: scopeObj.repo ? String(scopeObj.repo) : undefined,
      paths: Array.isArray(scopeObj.paths) ? scopeObj.paths.map(String) : undefined,
    },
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
      mfaVerified:
        principal.mfa === true || principal.mfaVerified === true
          ? true
          : principal.mfa === false || principal.mfaVerified === false
            ? false
            : null,
      authTime: isoOf(principal.authTime || principal.auth_time) || null,
    };
  }
  return {
    kind: String(principal.kind || 'none'),
    subject: principal.subject || principal.jti || principal.clientId || null,
    email: principal.email || null,
    client: principal.clientId || principal.authorizedParty || principal.kind || null,
    mfaVerified: false,
    authTime: null,
  };
}

function mapDecisionRow(entry, nowIso) {
  return {
    id: entry.id || randomUUID(),
    targetKind: entry.targetKind,
    targetId: String(entry.targetId),
    actionId: String(entry.actionId || ''),
    tierCode: String(entry.tierCode || 'T3_VERIFIED'),
    riskTier: String(entry.riskTier || 'human-only'),
    payloadHash: String(entry.payloadHash || ''),
    state: String(entry.state || 'approved'),
    surface: String(entry.surface || 'pulse-assistant'),
    approverSubject: entry.approverSubject || null,
    approverEmail: entry.approverEmail || null,
    approverClient: entry.approverClient || null,
    mfaVerified: entry.mfaVerified === true ? true : entry.mfaVerified === false ? false : null,
    idempotencyKey: entry.idempotencyKey ? String(entry.idempotencyKey) : null,
    note: String(entry.note || ''),
    auditId: entry.auditId || null,
    resumeEventId: entry.resumeEventId || null,
    expiresAt: isoOf(entry.expiresAt),
    decidedAt: isoOf(entry.decidedAt) || nowIso,
    resumedAt: isoOf(entry.resumedAt),
    createdAt: nowIso,
    updatedAt: nowIso,
    cardId: entry.cardId || null,
    threadRef: entry.threadRef || null,
    summary: entry.summary || '',
    slug: entry.slug || 'hub',
    cycleKey: String(entry.cycleKey || ''),
  };
}

export class MemoryApprovalDecisionsStore {
  constructor() {
    this.rows = new Map();
    this.byIdempotencyKey = new Map();
    this.pending = new Map();
    this.decidedTargets = new Set();
  }

  pendingKey(targetKind, targetId) {
    return `${targetKind}:${targetId}`;
  }

  async putPending(entry) {
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    const existing = this.pending.get(this.pendingKey(entry.targetKind, entry.targetId));
    const row = {
      targetKind: entry.targetKind,
      targetId: String(entry.targetId),
      actionId: String(entry.actionId || ''),
      payloadHash: String(entry.payloadHash || ''),
      expiresAt: isoOf(entry.expiresAt),
      cardId: entry.cardId || (entry.targetKind === 'card' ? String(entry.targetId) : null),
      threadRef: entry.threadRef || null,
      summary: String(entry.summary || ''),
      slug: String(entry.slug || 'hub'),
      createdAt: existing?.createdAt || nowIso,
      cycleKey: existing?.cycleKey || String(entry.cycleKey || existing?.createdAt || nowIso),
      seenAt: nowIso,
    };
    this.pending.set(this.pendingKey(row.targetKind, row.targetId), row);
    return { ...row };
  }

  async getPending(targetKind, targetId) {
    const row = this.pending.get(this.pendingKey(targetKind, targetId));
    return row ? { ...row } : null;
  }

  async listPending({ limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    return [...this.pending.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, cap)
      .map((r) => ({ ...r }));
  }

  async clearPending(targetKind, targetId) {
    this.pending.delete(this.pendingKey(targetKind, targetId));
  }

  async clearPendingIfOlder(targetKind, targetId, before) {
    const key = this.pendingKey(targetKind, targetId);
    const row = this.pending.get(key);
    if (!row) return false;
    if (!(String(row.seenAt || row.createdAt || '') < String(before || ''))) return false;
    this.pending.delete(key);
    return true;
  }

  async recordDecision(entry) {
    const key = entry.idempotencyKey ? String(entry.idempotencyKey) : null;
    const decided = entry.state === 'approved' || entry.state === 'rejected';
    const tkey = `${entry.targetKind}:${entry.targetId}:${entry.cycleKey || ''}`;
    if (decided && this.decidedTargets.has(tkey)) {
      const latest = await this.findLatestByTarget(entry.targetKind, entry.targetId);
      return { ok: false, reason: 'already_decided', existing: latest };
    }
    if (decided) this.decidedTargets.add(tkey);
    if (key && this.byIdempotencyKey.has(key)) {
      if (decided) this.decidedTargets.delete(tkey);
      const existing = this.rows.get(this.byIdempotencyKey.get(key));
      return {
        ok: false,
        reason: 'duplicate_idempotency_key',
        existing: existing ? { ...existing } : null,
      };
    }
    const latest = await this.findLatestByTarget(entry.targetKind, entry.targetId);
    if (
      latest &&
      (latest.state === 'approved' || latest.state === 'rejected') &&
      (entry.targetKind !== 'card' ||
        String(latest.cycleKey || '') === String(entry.cycleKey || ''))
    ) {
      return { ok: false, reason: 'already_decided', existing: latest };
    }
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    const row = mapDecisionRow(entry, nowIso);
    this.rows.set(row.id, row);
    if (key) this.byIdempotencyKey.set(key, row.id);
    return { ok: true, decision: { ...row } };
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
    if (state === 'failed') {
      this.decidedTargets.delete(`${row.targetKind}:${row.targetId}:${row.cycleKey || ''}`);
      if (row.idempotencyKey) this.byIdempotencyKey.delete(row.idempotencyKey);
      row.idempotencyKey = null;
    }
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
    mfaVerified: r.mfa_verified === true ? true : r.mfa_verified === false ? false : null,
    idempotencyKey: r.idempotency_key || null,
    note: String(r.note || ''),
    auditId: r.audit_id || null,
    resumeEventId: r.resume_event_id || null,
    expiresAt: isoOf(r.expires_at),
    decidedAt: isoOf(r.decided_at),
    resumedAt: isoOf(r.resumed_at),
    createdAt: isoOf(r.created_at),
    updatedAt: isoOf(r.updated_at),
    cardId: r.card_id || null,
    threadRef: r.thread_ref || null,
    summary: String(r.summary || ''),
    slug: String(r.slug || 'hub'),
    cycleKey: String(r.cycle_key || ''),
  };
}

export class PgApprovalDecisionsStore {
  constructor(pool) {
    this.pool = pool;
  }

  async putPending(entry) {
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    const { rows } = await this.pool.query(
      `INSERT INTO approval_pending (
         target_kind, target_id, action_id, payload_hash, expires_at, card_id, thread_ref, summary, slug, cycle_key, seen_at, created_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (target_kind, target_id) DO UPDATE SET
         action_id = EXCLUDED.action_id,
         payload_hash = EXCLUDED.payload_hash,
         expires_at = EXCLUDED.expires_at,
         card_id = EXCLUDED.card_id,
         thread_ref = EXCLUDED.thread_ref,
         summary = EXCLUDED.summary,
         slug = EXCLUDED.slug,
         seen_at = EXCLUDED.seen_at
       RETURNING *`,
      [
        entry.targetKind,
        String(entry.targetId),
        String(entry.actionId || ''),
        String(entry.payloadHash || ''),
        isoOf(entry.expiresAt),
        entry.cardId || (entry.targetKind === 'card' ? String(entry.targetId) : null),
        entry.threadRef || null,
        String(entry.summary || ''),
        String(entry.slug || 'hub'),
        String(entry.cycleKey || nowIso),
        nowIso,
        nowIso,
      ],
    );
    return mapPgPending(rows[0]);
  }

  async getPending(targetKind, targetId) {
    const { rows } = await this.pool.query(
      'SELECT * FROM approval_pending WHERE target_kind = $1 AND target_id = $2',
      [targetKind, String(targetId)],
    );
    return mapPgPending(rows[0]);
  }

  async listPending({ limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const { rows } = await this.pool.query(
      'SELECT * FROM approval_pending ORDER BY created_at DESC LIMIT $1',
      [cap],
    );
    return rows.map(mapPgPending);
  }

  async clearPending(targetKind, targetId) {
    await this.pool.query(
      'DELETE FROM approval_pending WHERE target_kind = $1 AND target_id = $2',
      [targetKind, String(targetId)],
    );
  }

  async clearPendingIfOlder(targetKind, targetId, before) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM approval_pending
        WHERE target_kind = $1 AND target_id = $2 AND seen_at < $3`,
      [targetKind, String(targetId), isoOf(before) || before],
    );
    return rowCount > 0;
  }

  async recordDecision(entry) {
    const id = entry.id || randomUUID();
    const key = entry.idempotencyKey ? String(entry.idempotencyKey) : null;
    const nowIso = isoOf(entry.now) || new Date().toISOString();
    const decided = entry.state === 'approved' || entry.state === 'rejected';
    if (decided) {
      const latest = await this.findLatestByTarget(entry.targetKind, entry.targetId);
      if (
        latest &&
        (latest.state === 'approved' || latest.state === 'rejected') &&
        (entry.targetKind !== 'card' ||
          String(latest.cycleKey || '') === String(entry.cycleKey || ''))
      ) {
        return { ok: false, reason: 'already_decided', existing: latest };
      }
    }
    try {
      const { rows } = await this.pool.query(
        `INSERT INTO approval_decisions (
           id, target_kind, target_id, action_id, tier_code, risk_tier, payload_hash,
           state, surface, approver_subject, approver_email, approver_client, mfa_verified,
           idempotency_key, note, audit_id, resume_event_id, expires_at, decided_at, resumed_at,
           card_id, thread_ref, summary, slug, cycle_key, created_at, updated_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,
           $8,$9,$10,$11,$12,$13,
           $14,$15,$16,$17,$18,$19,$20,
           $21,$22,$23,$24,$25,$26,$26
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
          String(entry.surface || 'pulse-assistant'),
          entry.approverSubject || null,
          entry.approverEmail || null,
          entry.approverClient || null,
          entry.mfaVerified === true ? true : entry.mfaVerified === false ? false : null,
          key,
          String(entry.note || ''),
          entry.auditId || null,
          entry.resumeEventId || null,
          isoOf(entry.expiresAt),
          isoOf(entry.decidedAt) || nowIso,
          isoOf(entry.resumedAt),
          entry.cardId || null,
          entry.threadRef || null,
          String(entry.summary || ''),
          String(entry.slug || 'hub'),
          String(entry.cycleKey || ''),
          nowIso,
        ],
      );
      return { ok: true, decision: mapPgDecisionRow(rows[0]) };
    } catch (err) {
      if (err?.code === '23505') {
        const existing =
          (await this.findLatestByTarget(entry.targetKind, entry.targetId)) ||
          (key ? await this.findByIdempotencyKey(key) : null);
        return { ok: false, reason: 'already_decided', existing };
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
              idempotency_key = CASE WHEN $4 = 'failed' THEN NULL ELSE idempotency_key END,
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

function mapPgPending(r) {
  if (!r) return null;
  return {
    targetKind: String(r.target_kind),
    targetId: String(r.target_id),
    actionId: String(r.action_id || ''),
    payloadHash: String(r.payload_hash || ''),
    expiresAt: isoOf(r.expires_at),
    cardId: r.card_id || null,
    threadRef: r.thread_ref || null,
    summary: String(r.summary || ''),
    slug: String(r.slug || 'hub'),
    cycleKey: String(r.cycle_key || ''),
    seenAt: isoOf(r.seen_at),
    createdAt: isoOf(r.created_at),
  };
}

export async function listHubReviewCards(hubPlanka, { pageSize = 50, maxCards = 2000 } = {}) {
  if (typeof hubPlanka?.humanReview !== 'function') return { cards: [], complete: false };
  let limit = pageSize;
  let listed = null;
  while (limit <= maxCards) {
    listed = await hubPlanka.humanReview({ limit });
    const errors = Array.isArray(listed?.errors) ? listed.errors : [];
    const cards = Array.isArray(listed?.cards) ? listed.cards : [];
    if (errors.length) return { cards, complete: false };
    if (listed?.truncated !== true) return { cards, complete: true };
    limit += pageSize;
  }
  return {
    cards: Array.isArray(listed?.cards) ? listed.cards : [],
    complete: false,
  };
}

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
    surface = 'pulse-assistant',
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
      surface: String(surface || 'pulse-assistant'),
      outcome: outcome === 'rejected' ? 'rejected' : 'approved',
      approverSubjectHash: approverSubjectHashOf(approverSubject),
      approvedAt: ts,
    },
    createdAt: ts,
  };
  const res = await enqueueFn(row);
  const triggered = Boolean(res?.inserted || res?.id || res?.postId);
  return {
    triggered,
    eventId: triggered ? res?.id || id : null,
    postId: triggered ? res?.postId || postId : null,
    inserted: res?.inserted !== false,
  };
}

function mapPlanStatus(state) {
  if (state === 'open' || state === 'publishing') return 'pending';
  if (state === 'approved' || state === 'running' || state === 'done') return 'approved';
  if (state === 'expired') return 'expired';
  if (state === 'closed' || state === 'failed' || state === 'unknown') return 'rejected';
  return 'pending';
}

function mapRequestStatus(status) {
  if (status === 'open' || status === 'needs-human') return 'pending';
  if (status === 'approved' || status === 'applied') return 'approved';
  if (status === 'rejected' || status === 'cancelled' || status === 'closed') return 'rejected';
  return 'pending';
}

const CARD_APPROVE_RE = /^##\s+APPROVE(?:\s+CARD)?(?:\s+(\S+))?\s*$/im;
const CARD_REJECT_RE = /^##\s+REJECT(?:\s+CARD)?(?:\s+(\S+))?\s*$/im;

export function parseCardDecisionCommand(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const approve = CARD_APPROVE_RE.exec(raw);
  if (approve) return { verb: 'approve', cardId: approve[1] || null };
  const reject = CARD_REJECT_RE.exec(raw);
  if (reject) return { verb: 'reject', cardId: reject[1] || null };
  return null;
}

export class ApprovalCoordinator {
  constructor({
    plans = null,
    requests = null,
    mentionQueue = null,
    audit = null,
    confirmations = null,
    chatIdentities = null,
    assistantAccounts = [],
    store = null,
    hubSlug = 'hub',
    wakeOutbox = null,
    listReviewCards = null,
    planka = null,
    now = Date.now,
  } = {}) {
    this.plans = plans;
    this.requests = requests;
    this.mentionQueue = mentionQueue;
    this.audit = audit;
    this.confirmations = confirmations;
    this.chatIdentities = chatIdentities;
    this.assistantAccounts = Array.isArray(assistantAccounts) ? assistantAccounts : [];
    this.store = store || new MemoryApprovalDecisionsStore();
    this.hubSlug = String(hubSlug || 'hub');
    this.wakeOutbox = wakeOutbox;
    this.listReviewCards = listReviewCards;
    this.planka = planka;
    this.now = now;
    this._inFlightTargets = new Set();
  }

  async registerPending(entry) {
    return this.store.putPending({
      ...entry,
      now: this.now(),
    });
  }

  async _auditEvent(event, actor, subject, data, slug = this.hubSlug, { required = false } = {}) {
    if (!this.audit?.append) {
      if (required) throw new HttpError(503, 'approval audit is not configured');
      return null;
    }
    try {
      const rec = await this.audit.append({
        slug: slug || this.hubSlug,
        event,
        actor: String(actor || 'control-api'),
        subject: String(subject || ''),
        data,
      });
      const id = rec?.id || rec?.auditId || null;
      if (required && !id) throw new HttpError(503, 'approval audit write failed');
      return id;
    } catch (err) {
      if (err instanceof HttpError) throw err;
      log.warn('approval audit append failed', { event, subject, error: err.message });
      if (required) throw new HttpError(503, 'approval audit write failed');
      return null;
    }
  }

  async _auditRefusal(event, actor, subject, data, slug = this.hubSlug) {
    try {
      await this._auditEvent(event, actor, subject, data, slug, { required: true });
    } catch (err) {
      // A failed refusal audit must not turn the refusal into an approval.
      log.warn('approval refusal audit failed', { event, subject, error: err.message });
    }
  }

  _deriveSurface(explicit) {
    const surface = String(explicit || 'pulse-assistant')
      .trim()
      .toLowerCase();
    if (!APPROVAL_SURFACES.includes(surface) && !HTTP_APPROVAL_SURFACES.includes(surface)) {
      return 'pulse-assistant';
    }
    return surface;
  }

  async _requireConfirmation({
    principal,
    confirmationId,
    action,
    payloadHash,
    resource,
    approvalId,
    surface,
    cls,
    scope,
    slug,
  }) {
    if (!this.confirmations?.create || !this.confirmations?.consume) {
      throw new HttpError(503, 'confirmation store is not configured');
    }
    if (!confirmationId) {
      const created = this.confirmations.create({
        subject: principal.subject,
        action,
        payloadHash,
        resource,
      });
      await this._auditEvent(
        'approval.denied',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: 'confirmation_required',
        }),
        slug,
        { required: true },
      );
      throw new HttpError(403, 'confirmation required', {
        confirmationId: created.id,
        confirmationUrl: created.confirmationUrl,
        code: 'confirmation_required',
      });
    }
    try {
      this.confirmations.consume({
        id: confirmationId,
        subject: principal.subject,
        action,
        payloadHash,
        resource,
      });
    } catch (err) {
      const expired = /expired/i.test(String(err?.message || ''));
      await this._auditEvent(
        expired ? 'approval.expired_refused' : 'approval.denied',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: expired ? 'confirmation_expired' : 'confirmation_invalid',
        }),
        slug,
        { required: true },
      );
      if (expired) {
        throw new HttpError(410, 'approval confirmation expired', { code: 'approval_expired' });
      }
      throw new HttpError(err.status || 403, err.message);
    }
  }

  _assertHumanHubAdmin(principal, surface = 'pulse-assistant', tier = 'T2') {
    return assertApproverAllowed({
      tier,
      principal,
      assistantAccounts: this.assistantAccounts,
      surface,
    });
  }

  _expired(expiresAt) {
    if (!expiresAt) return false;
    const ms = Date.parse(String(expiresAt));
    return Number.isFinite(ms) && ms <= this.now();
  }

  async _wake() {
    if (typeof this.wakeOutbox === 'function') {
      try {
        await this.wakeOutbox();
      } catch (err) {
        log.warn('approval outbox wake failed', { error: err.message });
      }
      return;
    }
    if (typeof this.plans?.drainOutbox === 'function') {
      setImmediate(() => {
        this.plans.drainOutbox().catch((err) => {
          log.warn('approval plan outbox drain failed', { error: err.message });
        });
      });
    }
    if (typeof this.mentionQueue?.sweepPending === 'function') {
      setImmediate(() => {
        this.mentionQueue.sweepPending().catch((err) => {
          log.warn('approval mention sweep failed', { error: err.message });
        });
      });
    }
  }

  _formatPlan(plan, decision = null) {
    const cls = classifyActionTier({ actionId: plan.actionId });
    const status = mapPlanStatus(plan.state);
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
      scope: {
        tenant: plan.hub || this.hubSlug,
        resource: `plan:${plan.id}`,
        target: plan.actionId,
      },
      summary: String(plan.envelope?.display?.why || `Plan ${plan.n}: ${plan.actionId}`).slice(
        0,
        240,
      ),
      status,
      expiresAt: isoOf(plan.expiresAt),
      payloadHash: plan.planHash,
      auditId: decision?.auditId || null,
      decidedBy: plan.authorizer || decision?.approverEmail || null,
      decidedAt: decision?.decidedAt || (status !== 'pending' ? isoOf(plan.updatedAt) : null),
      surface: decision?.surface || null,
      resumeStatus: decision?.resumeEventId ? 'triggered' : 'none',
    };
  }

  _formatRequest(req, decision = null) {
    const cls = classifyActionTier({ kind: req.kind, request: req });
    const payloadHash = requestPayloadHash(req);
    const status = mapRequestStatus(req.status);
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
      requiresConfirmationStep: true,
      scope: {
        tenant: req.slug,
        resource: `request:${req.id}`,
        target: `${req.slug}:${req.kind}`,
      },
      summary: `${req.kind} request for ${req.slug} (${req.id})`,
      status,
      expiresAt: decision?.expiresAt || null,
      payloadHash,
      auditId: decision?.auditId || null,
      decidedBy: req.decidedBy || decision?.approverEmail || null,
      decidedAt: decision?.decidedAt || (status !== 'pending' ? isoOf(req.updatedAt) : null),
      surface: decision?.surface || null,
      resumeStatus: decision?.resumeEventId ? 'triggered' : 'none',
    };
  }

  _activeCardDecision(pending, decision) {
    if (!decision) return null;
    if (decision.state !== 'approved' && decision.state !== 'rejected') return null;
    const cycle = pending?.cycleKey || pending?.createdAt || '';
    if (String(decision.cycleKey || '') !== String(cycle)) return null;
    return decision;
  }

  _formatCard(pending, decision = null) {
    const cls = classifyActionTier({ actionId: pending.actionId || '' });
    const status =
      decision?.state === 'rejected'
        ? 'rejected'
        : decision?.state === 'approved'
          ? 'approved'
          : 'pending';
    return {
      approvalId: formatCompositeApprovalId('card', pending.targetId),
      targetKind: 'card',
      targetId: pending.targetId,
      requestId: null,
      planId: null,
      cardId: pending.cardId || pending.targetId,
      slug: pending.slug || this.hubSlug,
      action: pending.actionId,
      riskTier: cls.riskTier,
      tierCode: cls.tier,
      requiresConfirmationStep: cls.requiresConfirmationStep,
      scope: {
        tenant: pending.slug || this.hubSlug,
        resource: `card:${pending.targetId}`,
        target: pending.actionId,
      },
      summary: pending.summary || `Card ${pending.targetId}`,
      status,
      expiresAt: pending.expiresAt || decision?.expiresAt || null,
      payloadHash: pending.payloadHash || '',
      auditId: decision?.auditId || null,
      decidedBy: decision?.approverEmail || null,
      decidedAt: decision?.decidedAt || null,
      surface: decision?.surface || null,
      resumeStatus: decision?.resumeEventId ? 'triggered' : 'none',
    };
  }

  async listApprovals(principal, { status = 'pending', limit = 50 } = {}) {
    const auth = this._assertHumanHubAdmin(principal, 'pulse-assistant', 'T1');
    if (!auth.ok) {
      await this._auditRefusal(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        'approvals:list',
        buildApprovalAuditData({
          riskTier: 'T1',
          surface: 'pulse-assistant',
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: {
            deploymentId: this.hubSlug,
            slug: this.hubSlug,
            targetKind: 'request',
            targetId: '*',
            actionId: 'approvals:list',
          },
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
      const planState = filter === 'pending' ? 'open' : '';
      const planRows = await this.plans.store.listPlans({ state: planState, limit: cap });
      for (const p of planRows) {
        const decision = await this.store.findLatestByTarget('plan', p.id);
        const formatted = this._formatPlan(p, decision);
        if (filter === 'all' || formatted.status === filter) out.push(formatted);
      }
    }
    if (this.requests?.list) {
      const reqStatus = filter === 'pending' ? ['open', 'needs-human'] : undefined;
      const reqRows = await this.requests.list({ status: reqStatus, limit: cap, comments: false });
      for (const r of reqRows) {
        const decision = await this.store.findLatestByTarget('request', r.id);
        const formatted = this._formatRequest(r, decision);
        if (filter === 'all' || formatted.status === filter) out.push(formatted);
      }
    }
    const listStartedAt = new Date(this.now()).toISOString();
    let listingComplete = false;
    const reviewIds = new Set();
    if (typeof this.listReviewCards === 'function') {
      try {
        const listed = await this.listReviewCards();
        const cards = Array.isArray(listed)
          ? listed
          : Array.isArray(listed?.cards)
            ? listed.cards
            : [];
        const complete = Array.isArray(listed) ? true : listed?.complete === true;
        for (const card of cards) {
          const cardId = String(card?.cardId || card?.id || '').trim();
          if (!cardId) continue;
          reviewIds.add(cardId);
          const enteredAt = card.listChangedAt || card.enteredReviewAt || '';
          await this.registerPending({
            targetKind: 'card',
            targetId: cardId,
            actionId: String(card.actionId || 'card.approve'),
            summary: String(card.summary || card.name || `Card ${cardId}`).slice(0, 240),
            cardId,
            slug: this.hubSlug,
            cycleKey: enteredAt ? String(enteredAt) : '',
          });
        }
        listingComplete = complete;
      } catch (err) {
        log.warn('approval review-card registration failed', { error: err.message });
      }
    }
    if (typeof this.store.listPending === 'function') {
      const pendingCards = await this.store.listPending({ limit: 200 });
      for (const pending of pendingCards) {
        if (pending.targetKind !== 'card') continue;
        if (listingComplete && !reviewIds.has(pending.targetId)) {
          if (typeof this.store.clearPendingIfOlder === 'function') {
            await this.store.clearPendingIfOlder('card', pending.targetId, listStartedAt);
          }
          const still = await this.store.getPending('card', pending.targetId);
          if (!still) continue;
        }
        const decision = this._activeCardDecision(
          pending,
          await this.store.findLatestByTarget('card', pending.targetId),
        );
        const formatted = this._formatCard(pending, decision);
        if (filter === 'all' || formatted.status === filter) out.push(formatted);
      }
    }
    return { approvals: out.slice(0, cap) };
  }

  async getApproval(principal, rawId) {
    const auth = this._assertHumanHubAdmin(principal, 'pulse-assistant', 'T1');
    if (!auth.ok) {
      await this._auditEvent(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        String(rawId || 'approvals:get'),
        buildApprovalAuditData({
          riskTier: 'T1',
          surface: 'pulse-assistant',
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope: {
            deploymentId: this.hubSlug,
            slug: this.hubSlug,
            targetKind: 'request',
            targetId: String(rawId || ''),
            actionId: 'approvals:get',
          },
          outcome: 'refused',
          reason: auth.code,
        }),
        this.hubSlug,
        { required: true },
      );
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }
    const { targetKind, targetId } = parseCompositeApprovalId(rawId);
    const decision = await this.store.findLatestByTarget(targetKind, targetId);
    if (targetKind === 'plan') {
      if (!this.plans?.store?.getPlan)
        throw new HttpError(503, 'assistant plans are not configured');
      const plan = await this.plans.store.getPlan(targetId);
      if (!plan) throw new HttpError(404, 'approval target plan not found');
      return this._formatPlan(plan, decision);
    }
    if (targetKind === 'card') {
      const pending = await this.store.getPending('card', targetId);
      if (!pending && !decision) throw new HttpError(404, 'approval target card not found');
      const view = pending || {
        targetId,
        actionId: decision?.actionId || '',
        payloadHash: decision?.payloadHash || '',
        cycleKey: decision?.cycleKey || '',
        createdAt: decision?.createdAt || '',
      };
      return this._formatCard(view, this._activeCardDecision(view, decision));
    }
    if (!this.requests?.get) throw new HttpError(503, 'requests service is not configured');
    const req = await this.requests.get(targetId);
    if (!req) throw new HttpError(404, 'approval target request not found');
    return this._formatRequest(req, decision);
  }

  async decide(principal, rawId, decision, body = {}, { surface: explicitSurface = '' } = {}) {
    if (decision !== 'approve' && decision !== 'reject') {
      throw new HttpError(400, 'decision must be approve or reject');
    }
    if (body && (typeof body !== 'object' || Array.isArray(body))) {
      throw new HttpError(400, 'request body must be a JSON object');
    }
    const b = body || {};
    // Surface is derived from the code path. Client body.surface is ignored.
    const surface = this._deriveSurface(explicitSurface || 'pulse-assistant');

    const { targetKind, targetId, approvalId } = parseCompositeApprovalId(rawId);
    let idempotencyKey =
      typeof b.idempotencyKey === 'string' && b.idempotencyKey.trim()
        ? `${surface}:${b.idempotencyKey.trim().slice(0, 120)}`
        : `${surface}:${approvalId}:${decision}`;
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 500) : '';
    const payloadHash = typeof b.payloadHash === 'string' ? b.payloadHash.trim() : '';
    const confirmationId = typeof b.confirmationId === 'string' ? b.confirmationId.trim() : '';

    const previewAuth = this._assertHumanHubAdmin(principal, surface, 'T2');
    if (!previewAuth.ok) {
      await this._auditRefusal(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        approvalId,
        buildApprovalAuditData({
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
            resource: approvalId,
          },
          outcome: 'refused',
          reason: previewAuth.code,
        }),
      );
      throw new HttpError(previewAuth.status, previewAuth.reason, { code: previewAuth.code });
    }

    const loaded = await this._loadTarget(targetKind, targetId);
    if (!(typeof b.idempotencyKey === 'string' && b.idempotencyKey.trim())) {
      idempotencyKey = `${surface}:${approvalId}:${decision}:${loaded.cycleKey || ''}`;
    }
    const cls = classifyActionTier({
      actionId: loaded.actionId,
      kind: loaded.actionId,
      request: loaded.request || null,
    });
    const auth = this._assertHumanHubAdmin(principal, surface, cls.tier);
    const decisionId = randomUUID();
    const scope = {
      deploymentId: this.hubSlug,
      slug: loaded.slug,
      targetKind,
      targetId,
      actionId: loaded.actionId,
      payloadHash: loaded.payloadHash,
      resource: approvalId,
      cardId: loaded.cardId,
    };

    if (!auth.ok) {
      await this._auditRefusal(
        'approval.denied',
        principal ? actorOf(principal) : 'anonymous',
        approvalId,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: auth.code,
        }),
        loaded.slug,
      );
      throw new HttpError(auth.status, auth.reason, { code: auth.code });
    }

    if (this.chatIdentities?.directory?.isHubAdminSubject && principal.subject) {
      const live = await this.chatIdentities.directory.isHubAdminSubject(principal.subject);
      if (!live?.ok) {
        await this._auditRefusal(
          'approval.denied',
          actorOf(principal),
          approvalId,
          buildApprovalAuditData({
            decisionId,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope,
            outcome: 'refused',
            reason: live?.reason || 'not_hub_admin',
          }),
          loaded.slug,
        );
        throw new HttpError(403, 'live hub-admin directory check refused approval', {
          code: 'not_hub_admin',
        });
      }
    }

    if (this._expired(loaded.expiresAt)) {
      await this._auditEvent(
        'approval.expired_refused',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          decisionId,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: 'approval_expired',
        }),
        loaded.slug,
        { required: true },
      );
      throw new HttpError(410, 'approval expired', { code: 'approval_expired' });
    }

    const existing = await this.store.findLatestByTarget(targetKind, targetId);
    const sameCycle =
      targetKind !== 'card' || String(existing?.cycleKey || '') === String(loaded.cycleKey || '');
    const resumeRetry =
      decision === 'approve' &&
      existing?.state === 'approved' &&
      !existing.resumeEventId &&
      sameCycle;
    if (
      existing &&
      (existing.state === 'approved' || existing.state === 'rejected') &&
      sameCycle &&
      !resumeRetry
    ) {
      await this._auditEvent(
        'approval.duplicate_refused',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          decisionId,
          idempotencyKey,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: 'already_decided',
        }),
        loaded.slug,
        { required: true },
      );
      throw new HttpError(409, 'approval already decided', {
        code: 'duplicate_approval',
        currentState: existing.state,
      });
    }

    if (!resumeRetry && payloadHash && loaded.payloadHash && payloadHash !== loaded.payloadHash) {
      await this._auditRefusal(
        'approval.denied',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          decisionId,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: 'payload_hash_mismatch',
        }),
        loaded.slug,
      );
      throw new HttpError(409, 'payloadHash does not match current revision', {
        code: 'payload_hash_mismatch',
      });
    }

    if (!resumeRetry && targetKind === 'request') {
      await this._requireConfirmation({
        principal,
        confirmationId,
        action: decision === 'approve' ? 'request.approve' : 'request.reject',
        payloadHash: loaded.payloadHash,
        resource: loaded.resource,
        approvalId,
        surface,
        cls,
        scope,
        slug: loaded.slug,
      });
    } else if (!resumeRetry && cls.requiresConfirmationStep && decision === 'approve') {
      await this._requireConfirmation({
        principal,
        confirmationId,
        action: targetKind === 'plan' ? 'plan.approve' : 'card.approve',
        payloadHash: loaded.payloadHash,
        resource: loaded.resource,
        approvalId,
        surface,
        cls,
        scope,
        slug: loaded.slug,
      });
    }

    const lockKey = `${targetKind}:${targetId}`;
    if (this._inFlightTargets.has(lockKey)) {
      await this._auditEvent(
        'approval.duplicate_refused',
        actorOf(principal),
        approvalId,
        buildApprovalAuditData({
          decisionId,
          riskTier: cls.tier,
          surface,
          timestamp: this.now(),
          approver: approverFromPrincipal(principal),
          scope,
          outcome: 'refused',
          reason: 'in_flight',
        }),
        loaded.slug,
        { required: true },
      );
      throw new HttpError(409, 'approval already decided', { code: 'duplicate_approval' });
    }
    this._inFlightTargets.add(lockKey);
    try {
      if (resumeRetry) {
        if (this._expired(loaded.expiresAt) || this._expired(existing.expiresAt)) {
          throw new HttpError(410, 'approval expired', { code: 'approval_expired' });
        }
        const resume = await this._queueResume({
          decisionId: existing.id,
          targetKind,
          targetId,
          loaded,
          cls,
          surface,
          approverSubject: auth.subject,
        });
        if (targetKind !== 'card' && typeof this.store.clearPending === 'function') {
          await this.store.clearPending(targetKind, targetId);
        }
        return {
          ok: true,
          approvalId,
          decisionId: existing.id,
          status: 'approved',
          decidedBy: auth.actor,
          decidedAt: existing.decidedAt || new Date(this.now()).toISOString(),
          surface,
          action: loaded.actionId,
          riskTier: cls.riskTier,
          tierCode: cls.tier,
          auditId: existing.auditId || null,
          resume: {
            triggered: Boolean(resume.triggered),
            eventId: resume.eventId || null,
          },
        };
      }
      if (this._expired(loaded.expiresAt)) {
        await this._auditEvent(
          'approval.expired_refused',
          actorOf(principal),
          approvalId,
          buildApprovalAuditData({
            decisionId,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope,
            outcome: 'refused',
            reason: 'expired_before_resume',
          }),
          loaded.slug,
          { required: true },
        );
        throw new HttpError(410, 'approval expired', { code: 'approval_expired' });
      }

      const recorded = await this.store.recordDecision({
        id: decisionId,
        targetKind,
        targetId,
        actionId: loaded.actionId,
        tierCode: cls.tier,
        riskTier: cls.riskTier,
        payloadHash: loaded.payloadHash,
        state: decision === 'approve' ? 'approved' : 'rejected',
        surface,
        approverSubject: auth.subject,
        approverEmail: auth.email,
        approverClient: auth.client,
        mfaVerified: auth.mfaVerified,
        idempotencyKey,
        note,
        expiresAt: loaded.expiresAt,
        decidedAt: new Date(this.now()).toISOString(),
        cardId: loaded.cardId,
        threadRef: loaded.threadRef,
        summary: loaded.summary,
        slug: loaded.slug,
        cycleKey: loaded.cycleKey || '',
        now: this.now(),
      });
      if (!recorded.ok) {
        await this._auditEvent(
          'approval.duplicate_refused',
          actorOf(principal),
          approvalId,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope,
            outcome: 'refused',
            reason: recorded.reason,
          }),
          loaded.slug,
          { required: true },
        );
        throw new HttpError(409, 'approval already decided', { code: 'duplicate_approval' });
      }

      let auditId = null;
      try {
        auditId = await this._auditEvent(
          decision === 'approve' ? 'approval.approved' : 'approval.rejected',
          actorOf(principal),
          approvalId,
          buildApprovalAuditData({
            decisionId,
            idempotencyKey,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope,
            outcome: decision === 'approve' ? 'approved' : 'rejected',
          }),
          loaded.slug,
          { required: true },
        );
      } catch (err) {
        if (typeof this.store.updateResume === 'function') {
          await this.store.updateResume(decisionId, { state: 'failed', now: this.now() });
        }
        throw err;
      }
      if (auditId) await this.store.updateResume(decisionId, { auditId, now: this.now() });

      try {
        if (targetKind === 'plan' && this.plans) {
          if (decision === 'approve' && typeof this.plans.approveByHumanSession === 'function') {
            await this.plans.approveByHumanSession(principal, {
              planId: targetId,
              planHash: payloadHash || loaded.payloadHash,
              surface,
              idempotencyKey,
              note,
              confirmationId,
            });
          } else if (
            decision === 'reject' &&
            typeof this.plans.rejectByHumanSession === 'function'
          ) {
            await this.plans.rejectByHumanSession(principal, {
              planId: targetId,
              planHash: payloadHash || loaded.payloadHash,
              surface,
              note,
            });
          } else if (decision === 'approve' && typeof this.plans.handleApproval === 'function') {
            throw new HttpError(503, 'plan human-session approval is not configured');
          }
        }
        if (targetKind === 'request' && this.requests) {
          if (decision === 'approve') {
            await this.requests.approve(targetId, principal, {
              note,
              payloadHash: payloadHash || loaded.payloadHash,
              surface,
              channel: surface === 'pulse-assistant' ? 'pulse' : surface,
            });
          } else if (typeof this.requests.reject === 'function') {
            await this.requests.reject(targetId, principal, { note });
          }
        }
      } catch (err) {
        if (typeof this.store.updateResume === 'function') {
          await this.store.updateResume(decisionId, { state: 'failed', now: this.now() });
        }
        await this._auditEvent(
          err?.status === 409 ? 'approval.duplicate_refused' : 'approval.denied',
          actorOf(principal),
          approvalId,
          buildApprovalAuditData({
            decisionId,
            riskTier: cls.tier,
            surface,
            timestamp: this.now(),
            approver: approverFromPrincipal(principal),
            scope,
            outcome: 'refused',
            reason: err?.status === 409 ? 'already_decided' : 'side_effect_failed',
          }),
          loaded.slug,
          { required: true },
        );
        throw err;
      }

      let resume = { triggered: false, eventId: null };
      if (decision === 'approve') {
        resume = await this._queueResume({
          decisionId,
          targetKind,
          targetId,
          loaded,
          cls,
          surface,
          approverSubject: auth.subject,
        });
      }

      // Cards stay registered for the open review cycle so a later listing
      // cannot mint a new cycle while the card is still on the review list.
      if (targetKind !== 'card' && typeof this.store.clearPending === 'function') {
        await this.store.clearPending(targetKind, targetId);
      }

      return {
        ok: true,
        approvalId,
        decisionId,
        status: decision === 'approve' ? 'approved' : 'rejected',
        decidedBy: auth.actor,
        decidedAt: new Date(this.now()).toISOString(),
        surface,
        action: loaded.actionId,
        riskTier: cls.riskTier,
        tierCode: cls.tier,
        auditId,
        resume: {
          triggered: Boolean(resume.triggered),
          eventId: resume.eventId || null,
        },
      };
    } finally {
      this._inFlightTargets.delete(lockKey);
    }
  }

  async _loadTarget(targetKind, targetId) {
    if (targetKind === 'plan') {
      if (!this.plans?.store?.getPlan) {
        const pending = await this.store.getPending('plan', targetId);
        if (!pending) throw new HttpError(503, 'assistant plans are not configured');
        return {
          actionId: pending.actionId,
          payloadHash: pending.payloadHash,
          expiresAt: pending.expiresAt,
          slug: pending.slug,
          cardId: pending.cardId,
          threadRef: pending.threadRef,
          summary: pending.summary,
          resource: `plan:${targetId}`,
          cycleKey: '',
        };
      }
      const plan = await this.plans.store.getPlan(targetId);
      if (!plan) throw new HttpError(404, 'plan not found');
      return {
        actionId: plan.actionId,
        payloadHash: plan.planHash,
        expiresAt: plan.expiresAt,
        slug: plan.hub || this.hubSlug,
        cardId: plan.cardId || null,
        threadRef: plan.threadRef || null,
        summary: plan.envelope?.display?.why || '',
        resource: `plan:${plan.id}`,
        cycleKey: '',
        plan,
      };
    }
    if (targetKind === 'card') {
      const pending = await this.store.getPending('card', targetId);
      if (!pending) throw new HttpError(404, 'card approval not found');
      return {
        actionId: pending.actionId,
        payloadHash: pending.payloadHash,
        expiresAt: pending.expiresAt,
        slug: pending.slug,
        cardId: pending.cardId || targetId,
        threadRef: pending.threadRef,
        summary: pending.summary,
        resource: `card:${targetId}`,
        cycleKey: pending.cycleKey || pending.createdAt || pending.payloadHash || '',
      };
    }
    if (!this.requests?.get) throw new HttpError(503, 'requests service is not configured');
    const req = await this.requests.get(targetId);
    if (!req) throw new HttpError(404, 'unknown request');
    return {
      actionId: req.kind,
      payloadHash: requestPayloadHash(req),
      expiresAt: req.expiresAt || null,
      slug: req.slug,
      cardId: req.payload?.cardId || req.payload?.card || null,
      threadRef: null,
      summary: `${req.kind} request`,
      resource: `request:${req.id}`,
      cycleKey: '',
      request: req,
    };
  }

  async _readPlankaComment({ cardId, messageId }) {
    const client = this.planka;
    const call =
      typeof client?.call === 'function'
        ? (tool, args) => client.call(this.hubSlug, tool, args)
        : typeof client?.gateway === 'function'
          ? (tool, args) => client.gateway(tool, args)
          : null;
    if (!call) return { ok: false, reason: 'planka_unconfigured' };
    if (!messageId) return { ok: false, reason: 'comment_unverified' };
    const doc = await call('planka_list_comments', { cardId, limit: 50 });
    const comments = Array.isArray(doc?.comments)
      ? doc.comments
      : Array.isArray(doc?.items)
        ? doc.items
        : [];
    const hit = comments.find((row) => String(row?.id || '') === String(messageId));
    if (!hit) return { ok: false, reason: 'comment_not_found' };
    const userId = String(hit.userId || hit.user?.id || '').trim();
    if (!userId) return { ok: false, reason: 'comment_author_missing' };
    return { ok: true, userId, text: String(hit.text || hit.content || '') };
  }

  async _plankaAdminPrincipal(providerUserId, tenantId = '') {
    if (!this.chatIdentities?.resolveHubAdminAuthor) {
      return { ok: false, reason: 'identity_directory_unconfigured' };
    }
    const authz = await this.chatIdentities.resolveHubAdminAuthor({
      provider: 'planka',
      providerUserId,
      tenantId,
    });
    if (!authz?.ok) return { ok: false, reason: authz?.reason || 'not_hub_admin' };
    let email = '';
    if (this.chatIdentities.directory?.isHubAdminSubject && authz.keycloakSubject) {
      const live = await this.chatIdentities.directory.isHubAdminSubject(authz.keycloakSubject);
      if (!live?.ok) return { ok: false, reason: live?.reason || 'not_hub_admin' };
      email = String(live.user?.email || '')
        .trim()
        .toLowerCase();
    }
    if (!email) return { ok: false, reason: 'missing_verified_email' };
    return {
      ok: true,
      principal: {
        kind: 'human',
        role: 'hub-admin',
        binding: 'hub',
        email,
        subject: authz.keycloakSubject,
        mfaVerified: null,
      },
    };
  }

  async handlePlankaComment({ cardId, text, messageId, tenantId = '' } = {}) {
    const planHint = typeof text === 'string' && /##\s+APPROVE PLAN/i.test(text);
    const cardHint = parseCardDecisionCommand(text);
    if (!planHint && !cardHint) return { handled: false, reason: 'not_an_approval_command' };
    const verified = await this._readPlankaComment({ cardId, messageId });
    if (!verified.ok) {
      await this._auditEvent(
        'approval.denied',
        'planka:unverified',
        `card:${cardId}`,
        buildApprovalAuditData({
          surface: 'planka',
          timestamp: this.now(),
          scope: { targetKind: 'card', targetId: cardId, actionId: 'card.approve' },
          outcome: 'refused',
          reason: verified.reason,
        }),
        this.hubSlug,
        { required: true },
      );
      return { handled: true, ok: false, reason: verified.reason };
    }
    const commentText = verified.text || text;
    const authorProviderUserId = verified.userId;
    const planCmd = typeof commentText === 'string' && /##\s+APPROVE PLAN/i.test(commentText);
    if (planCmd && this.plans?.handleApproval) {
      const approval = await this.plans.handleApproval({
        provider: 'planka',
        messageId: messageId || `planka:${cardId}`,
        cardId,
        authorProviderUserId,
        tenantId,
        text: commentText,
        postedAt: new Date(this.now()).toISOString(),
      });
      if (approval?.handled) {
        const plan = approval.plan;
        const retryApproved =
          approval.ok !== true &&
          String(approval.reason || '') === 'invalid_state:approved' &&
          plan?.id;
        if (approval.ok || retryApproved) {
          await this.requirePlanResume(plan, {
            surface: 'planka',
            cardId,
            approverSubject: authorProviderUserId,
          });
          return { ...approval, ok: true, plan };
        }
        return approval;
      }
    }
    const cardCmd = parseCardDecisionCommand(commentText);
    if (!cardCmd) return { handled: false, reason: 'not_an_approval_command' };
    if (cardCmd.cardId && String(cardCmd.cardId) !== String(cardId)) {
      await this._auditEvent(
        'approval.denied',
        `planka:${authorProviderUserId}`,
        `card:${cardId}`,
        buildApprovalAuditData({
          surface: 'planka',
          timestamp: this.now(),
          scope: { targetKind: 'card', targetId: cardId, actionId: 'card.approve' },
          outcome: 'refused',
          reason: 'card_id_mismatch',
        }),
        this.hubSlug,
        { required: true },
      );
      return { handled: true, ok: false, reason: 'card_id_mismatch' };
    }
    const authz = await this._plankaAdminPrincipal(authorProviderUserId, tenantId);
    if (!authz?.ok) {
      await this._auditEvent(
        'approval.denied',
        `planka:${authorProviderUserId || 'unknown'}`,
        `card:${cardId}`,
        buildApprovalAuditData({
          surface: 'planka',
          timestamp: this.now(),
          scope: { targetKind: 'card', targetId: cardId, actionId: 'card.approve' },
          outcome: 'refused',
          reason: authz?.reason || 'not_hub_admin',
        }),
        this.hubSlug,
        { required: true },
      );
      return { handled: true, ok: false, reason: authz?.reason || 'not_hub_admin' };
    }
    const pending = await this.store.getPending('card', cardId);
    if (!pending) {
      await this.registerPending({
        targetKind: 'card',
        targetId: cardId,
        actionId: 'card.approve',
        summary: `Card ${cardId}`,
        cardId,
        slug: this.hubSlug,
      });
    }
    try {
      const result = await this.decide(
        authz.principal,
        `card:${cardId}`,
        cardCmd.verb,
        { idempotencyKey: messageId || `${cardId}:${cardCmd.verb}` },
        { surface: 'planka' },
      );
      return { handled: true, ok: true, ...result };
    } catch (err) {
      return { handled: true, ok: false, reason: err.message, status: err.status };
    }
  }

  async _queueResume({ decisionId, targetKind, targetId, loaded, cls, surface, approverSubject }) {
    let resume;
    try {
      resume = await enqueueApprovalResumed(this.mentionQueue, {
        decisionId,
        targetKind,
        targetId,
        planId: targetKind === 'plan' ? targetId : null,
        requestId: targetKind === 'request' ? targetId : null,
        cardId: loaded.cardId || (targetKind === 'card' ? targetId : null),
        threadRef: loaded.threadRef,
        actionId: loaded.actionId,
        tierCode: cls.tier,
        surface,
        outcome: 'approved',
        approverSubject,
        approvedAt: new Date(this.now()).toISOString(),
        now: this.now,
      });
    } catch {
      throw new HttpError(503, 'approval resume was not queued');
    }
    if (!resume.triggered || !resume.eventId) {
      throw new HttpError(503, 'approval resume was not queued');
    }
    const saved = await this.store.updateResume(decisionId, {
      resumeEventId: resume.eventId,
      resumedAt: new Date(this.now()).toISOString(),
      now: this.now(),
    });
    if (!saved?.resumeEventId) {
      throw new HttpError(503, 'approval resume was not recorded');
    }
    await this._wake();
    return resume;
  }

  async _resumeExisting({
    targetKind,
    targetId,
    actionId,
    surface,
    cardId,
    expiresAt,
    approverSubject,
  }) {
    if (!targetId) return { triggered: false };
    if (this._expired(expiresAt)) {
      await this._auditEvent(
        'approval.resume_refused_expired',
        'control-api',
        formatCompositeApprovalId(targetKind, targetId),
        buildApprovalAuditData({
          surface,
          timestamp: this.now(),
          scope: { targetKind, targetId, actionId },
          outcome: 'refused',
          reason: 'expired_before_resume',
        }),
      );
      return { triggered: false, reason: 'expired' };
    }
    let existing = await this.store.findLatestByTarget(targetKind, targetId);
    if (existing?.resumeEventId) return { triggered: false, reason: 'already_resumed' };
    const decisionId = existing?.id || randomUUID();
    if (!existing) {
      const recorded = await this.store.recordDecision({
        id: decisionId,
        targetKind,
        targetId,
        actionId: actionId || targetKind,
        tierCode: classifyActionTier({ actionId: actionId || targetKind }).tier,
        riskTier: classifyActionTier({ actionId: actionId || targetKind }).riskTier,
        payloadHash: '',
        state: 'approved',
        surface: this._deriveSurface(surface),
        approverSubject: approverSubject || null,
        approverEmail: null,
        mfaVerified: null,
        idempotencyKey: `${surface}:${targetKind}:${targetId}:approve`,
        cardId,
        slug: this.hubSlug,
        decidedAt: new Date(this.now()).toISOString(),
        now: this.now(),
      });
      if (!recorded.ok) {
        const latest =
          recorded.existing || (await this.store.findLatestByTarget(targetKind, targetId));
        if (latest?.resumeEventId) return { triggered: false, reason: 'already_resumed' };
        if (latest?.id) existing = latest;
      }
    }
    const resume = await enqueueApprovalResumed(this.mentionQueue, {
      decisionId: existing?.id || decisionId,
      targetKind,
      targetId,
      planId: targetKind === 'plan' ? targetId : null,
      requestId: targetKind === 'request' ? targetId : null,
      cardId,
      actionId,
      surface: this._deriveSurface(surface),
      approverSubject,
      now: this.now,
    });
    const savedId = existing?.id || decisionId;
    if (resume.eventId && typeof this.store.updateResume === 'function') {
      const saved = await this.store.updateResume(savedId, {
        resumeEventId: resume.eventId,
        resumedAt: new Date(this.now()).toISOString(),
        now: this.now(),
      });
      if (!saved?.resumeEventId) return { triggered: false, eventId: null };
    }
    await this._wake();
    return resume;
  }

  async resumeVerifiedPlan({ plan, surface, approverSubject = '', cardId = null } = {}) {
    if (!plan?.id) return { triggered: false };
    return this._resumeExisting({
      targetKind: 'plan',
      targetId: plan.id,
      actionId: plan.actionId,
      surface,
      cardId: cardId || plan.cardId || null,
      expiresAt: plan.expiresAt,
      approverSubject,
    });
  }

  async requirePlanResume(plan, opts = {}) {
    const resume = await this.resumeVerifiedPlan({ plan, ...opts });
    if (resume?.reason === 'already_resumed') return resume;
    if (resume?.reason === 'expired') throw new HttpError(410, 'approval expired');
    if (!resume?.triggered || !resume?.eventId) {
      throw new HttpError(503, 'approval resume was not queued');
    }
    return resume;
  }

  async resumeApprovedRequest(request, { surface = 'pulse-assistant', principal = null } = {}) {
    if (!request?.id) return { triggered: false };
    return this._resumeExisting({
      targetKind: 'request',
      targetId: request.id,
      actionId: request.kind,
      surface,
      cardId: request.payload?.cardId || null,
      expiresAt: request.expiresAt || null,
      approverSubject: principal?.subject || principal?.email || '',
    });
  }

  /** Write the required approval.approved record before a legacy request apply. */
  async auditLegacyRequestApproval(request, principal, { surface = 'pulse-assistant' } = {}) {
    if (!request?.id) throw new HttpError(404, 'unknown request');
    const cls = classifyActionTier({ actionId: request.kind || 'request-approve' });
    await this._auditEvent(
      'approval.approved',
      actorOf(principal),
      formatCompositeApprovalId('request', request.id),
      buildApprovalAuditData({
        riskTier: cls.tier,
        surface: this._deriveSurface(surface),
        timestamp: this.now(),
        approver: approverFromPrincipal(principal),
        scope: {
          targetKind: 'request',
          targetId: request.id,
          actionId: request.kind || 'request-approve',
        },
        outcome: 'approved',
      }),
      request.slug || this.hubSlug,
      { required: true },
    );
  }

  /** Queue approval.resumed and refuse success when the row is not durable. */
  async requireResumeApprovedRequest(request, opts = {}) {
    const resume = await this.resumeApprovedRequest(request, opts);
    if (resume?.reason === 'already_resumed') return resume;
    if (resume?.reason === 'expired') throw new HttpError(410, 'approval expired');
    if (!resume?.triggered || !resume?.eventId) {
      throw new HttpError(503, 'approval resume was not queued');
    }
    return resume;
  }
}
