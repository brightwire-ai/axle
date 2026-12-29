import type { PodStatus } from '@/components/status-badge';

/**
 * Pure, client-safe types, validators, and G3-safe normalizers for unified verified approvals
 * (#95 Support one-click approval & #70 HAA in-chat verified approval).
 *
 * Imports zero server-only or token modules so `'use client'` components can safely import
 * helpers without violating `lib/hub/__tests__/token-boundary.test.ts`.
 */

export const APPROVAL_RISK_TIERS = ['low', 'medium', 'high', 'human-only'] as const;
export type ApprovalRiskTier = (typeof APPROVAL_RISK_TIERS)[number];

export const APPROVAL_SURFACES = ['pulse-support', 'pulse-assistant', 'pulse-chat'] as const;
export type ApprovalSurface = (typeof APPROVAL_SURFACES)[number];

export const APPROVAL_DECISION_ACTIONS = ['approve', 'reject'] as const;
export type ApprovalDecisionAction = (typeof APPROVAL_DECISION_ACTIONS)[number];

export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Composite IDs (`plan:<id>`, `req:<id>`, `apr_<id>`, or UUID/slug). Rejects slashes, `..`, whitespace. */
export const APPROVAL_ID_RE = /^(?:(?:plan|req|apr):)?[A-Za-z0-9._-]{1,120}$/;

/** SHA-256 hex or prefixed hash digest bound to the exact payload the approver inspected. */
export const PAYLOAD_HASH_RE = /^[A-Za-z0-9_.:-]{8,128}$/;

/** Control API ConfirmationStore one-use confirmation id (`cnf_<32 hex>`). */
export const APPROVAL_CONFIRMATION_ID_RE = /^cnf_[0-9a-f]{32}$/;

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip control characters from remote strings
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/g;

export function isValidApprovalId(id: unknown): id is string {
  return (
    typeof id === 'string' && APPROVAL_ID_RE.test(id) && !id.includes('..') && !id.startsWith('.')
  );
}

export function isValidPayloadHash(hash: unknown): hash is string {
  return typeof hash === 'string' && PAYLOAD_HASH_RE.test(hash);
}

export function isValidApprovalSurface(surface: unknown): surface is ApprovalSurface {
  return typeof surface === 'string' && (APPROVAL_SURFACES as readonly string[]).includes(surface);
}

export interface ApprovalScope {
  tenant: string | null;
  resource: string | null;
  target: string | null;
}

export interface PendingApprovalItem {
  approvalId: string;
  targetKind: string | null;
  targetId: string | null;
  requestId: string | null;
  planId: string | null;
  turnId: string | null;
  cardId: string | null;
  action: string;
  riskTier: ApprovalRiskTier;
  tierCode: string | null;
  requiresConfirmationStep: boolean;
  scope: ApprovalScope;
  /** Strictly G3-safe structured action description (never raw customer body or chat text). */
  summary: string;
  payloadHash: string;
  expiresAt: string | null;
  surfaceOrigin: string | null;
  status: ApprovalStatus;
}

export interface ApprovalDetail extends PendingApprovalItem {
  effect: string | null;
  rollback: string | null;
  auditId: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  surface: string | null;
  resumeStatus: string | null;
}

export interface ApprovalResumeInfo {
  triggered: boolean;
  target: string | null;
  eventId: string | null;
}

export interface ApprovalPreviewData {
  approvalId: string;
  action: ApprovalDecisionAction;
  actionName: string;
  riskTier: ApprovalRiskTier;
  tierCode: string | null;
  scope: ApprovalScope;
  summary: string;
  effect: string | null;
  rollback: string | null;
  payloadHash: string;
  confirmationId: string;
  /** Epoch ms after which the confirmation expires. */
  expiresAt: number;
}

export interface ApprovalDecisionOutcome {
  ok: true;
  approvalId: string;
  decisionId: string | null;
  status: 'approved' | 'rejected';
  decidedBy: string | null;
  decidedAt: string | null;
  surface: ApprovalSurface;
  action: string;
  riskTier: ApprovalRiskTier;
  tierCode: string | null;
  auditId: string | null;
  resume: ApprovalResumeInfo;
}

function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = v.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

function cleanIso(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed && Number.isFinite(Date.parse(trimmed)) ? trimmed : null;
}

/**
 * Fail-closed risk tier normalizer.
 * Unknown, missing, or malformed risk tiers ALWAYS default to `'human-only'`.
 */
export function normalizeRiskTier(raw: unknown): ApprovalRiskTier {
  if (typeof raw !== 'string') return 'human-only';
  const v = raw.trim().toLowerCase();
  if (v === 'low' || v === 't0' || v === 't1') return 'low';
  if (v === 'medium' || v === 't2') return 'medium';
  if (v === 'high' || v === 't3_verified') return 'high';
  if (v === 'human-only' || v === 'human_only' || v === 't3_attended') return 'human-only';
  return 'human-only';
}

/**
 * Fail-closed two-step confirmation requirement check.
 * High-risk, human-only, or explicitly flagged approvals ALWAYS require a one-use ConfirmationStore step.
 */
export function requiresTwoStepConfirmation(
  riskTier: ApprovalRiskTier,
  explicitFlag?: boolean | null,
): boolean {
  if (explicitFlag === true) return true;
  return riskTier === 'high' || riskTier === 'human-only';
}

export function normalizeApprovalStatus(
  raw: unknown,
  fallback: ApprovalStatus = 'pending',
): ApprovalStatus {
  if (typeof raw !== 'string') return fallback;
  const v = raw.trim().toLowerCase();
  if (v === 'pending' || v === 'approved' || v === 'rejected' || v === 'expired') return v;
  return fallback;
}

function normalizeScope(raw: unknown): ApprovalScope {
  if (typeof raw === 'string') {
    const target = cleanText(raw, 140);
    return { tenant: null, resource: null, target };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { tenant: null, resource: null, target: null };
  }
  const obj = raw as Record<string, unknown>;
  return {
    tenant: cleanText(obj.tenant ?? obj.slug, 64),
    resource: cleanText(obj.resource, 140),
    target: cleanText(obj.target, 140),
  };
}

/** Strict allowlist normalizer for a pending approval item (drops raw bodies/prompts/tokens). */
export function normalizePendingApproval(raw: unknown): PendingApprovalItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const approvalId = cleanText(obj.approvalId ?? obj.id, 120);
  if (!approvalId || !isValidApprovalId(approvalId)) return null;
  const action = cleanText(obj.action, 120);
  if (!action) return null;
  const payloadHash = cleanText(obj.payloadHash, 128);
  if (!payloadHash || !isValidPayloadHash(payloadHash)) return null;

  const riskTier = normalizeRiskTier(obj.riskTier ?? obj.tierCode);
  const explicitConfirm =
    typeof obj.requiresConfirmationStep === 'boolean' ? obj.requiresConfirmationStep : undefined;
  const requiresConfirmation = requiresTwoStepConfirmation(riskTier, explicitConfirm);

  return {
    approvalId,
    targetKind: cleanText(obj.targetKind, 40),
    targetId: cleanText(obj.targetId, 120),
    requestId: cleanText(obj.requestId, 120),
    planId: cleanText(obj.planId, 120),
    turnId: cleanText(obj.turnId, 120),
    cardId: cleanText(obj.cardId, 120),
    action,
    riskTier,
    tierCode: cleanText(obj.tierCode, 32),
    requiresConfirmationStep: requiresConfirmation,
    scope: normalizeScope(obj.scope),
    summary: cleanText(obj.summary, 240) ?? action,
    payloadHash,
    expiresAt: cleanIso(obj.expiresAt),
    surfaceOrigin: cleanText(obj.surfaceOrigin, 40),
    status: normalizeApprovalStatus(obj.status, 'pending'),
  };
}

/** Strict allowlist normalizer for full approval detail (`GET /api/hub/approvals/:id`). */
export function normalizeApprovalDetail(raw: unknown): ApprovalDetail | null {
  const base = normalizePendingApproval(raw);
  if (!base) return null;
  const obj = raw as Record<string, unknown>;
  return {
    ...base,
    effect: cleanText(obj.effect, 300),
    rollback: cleanText(obj.rollback, 300),
    auditId: cleanText(obj.auditId, 120),
    decidedBy: cleanText(obj.decidedBy, 160),
    decidedAt: cleanIso(obj.decidedAt),
    surface: cleanText(obj.surface, 40),
    resumeStatus: cleanText(obj.resumeStatus, 80),
  };
}

export function normalizeApprovalOutcome(
  raw: unknown,
  fallbackSurface: ApprovalSurface,
): ApprovalDecisionOutcome | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const approvalId = cleanText(obj.approvalId ?? obj.id, 120);
  if (!approvalId || !isValidApprovalId(approvalId)) return null;
  const statusRaw = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  if (statusRaw !== 'approved' && statusRaw !== 'rejected') return null;

  const resumeRaw =
    obj.resume && typeof obj.resume === 'object' && !Array.isArray(obj.resume)
      ? (obj.resume as Record<string, unknown>)
      : null;

  const surface = isValidApprovalSurface(obj.surface) ? obj.surface : fallbackSurface;

  return {
    ok: true,
    approvalId,
    decisionId: cleanText(obj.decisionId, 120),
    status: statusRaw,
    decidedBy: cleanText(obj.decidedBy, 160),
    decidedAt: cleanIso(obj.decidedAt),
    surface,
    action: cleanText(obj.action, 120) ?? statusRaw,
    riskTier: normalizeRiskTier(obj.riskTier ?? obj.tierCode),
    tierCode: cleanText(obj.tierCode, 32),
    auditId: cleanText(obj.auditId, 120),
    resume: {
      triggered: Boolean(resumeRaw?.triggered),
      target: cleanText(resumeRaw?.target, 64),
      eventId: cleanText(resumeRaw?.eventId, 120),
    },
  };
}

export function riskTierLabel(tier: ApprovalRiskTier): string {
  switch (tier) {
    case 'low':
      return 'Low risk';
    case 'medium':
      return 'Medium risk';
    case 'high':
      return 'High risk';
    case 'human-only':
      return 'Human-only';
  }
}

export function riskTierTone(tier: ApprovalRiskTier): PodStatus {
  switch (tier) {
    case 'low':
      return 'healthy';
    case 'medium':
      return 'degraded';
    case 'high':
    case 'human-only':
      return 'down';
  }
}

export function isApprovalExpired(expiresAt: string | null | undefined, now = Date.now()): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  return Number.isFinite(ts) && ts <= now;
}

export function formatExpiryCountdown(
  expiresAt: string | null | undefined,
  now = Date.now(),
): { label: string; expired: boolean } {
  if (!expiresAt) return { label: 'No expiry', expired: false };
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return { label: 'Unknown expiry', expired: false };
  const deltaMs = ts - now;
  if (deltaMs <= 0) return { label: 'Expired', expired: true };
  const totalSec = Math.ceil(deltaMs / 1000);
  if (totalSec < 60) return { label: `${totalSec}s left`, expired: false };
  const mins = Math.floor(totalSec / 60);
  if (mins < 60) return { label: `${mins}m left`, expired: false };
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return {
    label: remMins > 0 ? `${hrs}h ${remMins}m left` : `${hrs}h left`,
    expired: false,
  };
}
