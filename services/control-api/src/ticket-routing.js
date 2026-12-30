// Deterministic decision packet parsing, durable per-decision deduplication keys,
// and fail-closed server-side routing for Hub tickets (issue #2403).
//
// Invariants:
// - Wire status `needs-human` remains unchanged; display label is "Needs Admin".
// - Authority is NEVER inferred from notification text, comment text, or free-text
//   summaries. Routing is determined strictly from structured request metadata
//   (kind, slug, id, policyClassification, exclusions, and classifySupportGap).
// - Protected decisions (hard limits), human-only kinds, core-approval requests,
//   and excluded tenants/requests fail closed and stay pending for the human admin.
// - Distinct follow-up decisions on an already-parked ticket generate distinct
//   durable deduplication keys; reminders, repeated evidence, and duplicate
//   deliveries of the same decision share the same key and never duplicate writes.

import { createHash } from 'node:crypto';
import { DEFAULT_DECISION_PREFIX } from './hub-admin-policy.js';
import { HUB_TICKETS_DECISION_LIST_ALIASES } from './hub-tickets-board.js';
import { isReviewListName } from './review-list-compat.js';
import { classifySupportGap } from './support-gap.js';

export const HUB_TICKET_DISPLAY_NEEDS_ADMIN = 'Needs Admin';

const NEEDS_ADMIN_LIST_NAMES = new Set(
  HUB_TICKETS_DECISION_LIST_ALIASES.map((name) => name.trim().toLowerCase().replace(/\s+/g, ' ')),
);

const CARD_GATED_LABELS = new Set([
  'human-only',
  'protected',
  'core-approval',
  'hard-limit',
  'no-auto',
  'site-publish',
  'image-pin',
  'secret-rotate',
  'policy',
  'budget',
]);

/** True when a Planka list name is Needs Admin, a tickets alias, or a project review list (Admin Review or Human Review). */
export function isNeedsAdminListName(name) {
  const norm = String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return Boolean(norm) && (NEEDS_ADMIN_LIST_NAMES.has(norm) || isReviewListName(name));
}

/** Request kinds that always require a human approver and never route to assistant disposition. */
export const HUMAN_ONLY_REQUEST_KINDS = Object.freeze(['site-publish']);

/** Request kinds outside routine assistant disposition (protected decisions / non-delegable). */
export const PROTECTED_REQUEST_KINDS = Object.freeze([
  'image-pin',
  'secret-rotate',
  'policy',
  'budget',
]);

/** Gap classifier park reasons representing hard limits / protected decisions. */
export const HARD_LIMIT_PARK_REASONS = Object.freeze([
  'secret',
  'spend',
  'delete',
  'publish',
  'tenant-scope',
  'policy',
  'shell',
  'iam',
  'data-write',
  'paid-api',
  'unclassified',
]);

const HUMAN_ONLY_SET = new Set(HUMAN_ONLY_REQUEST_KINDS);
const PROTECTED_KIND_SET = new Set(PROTECTED_REQUEST_KINDS);
const HARD_LIMIT_SET = new Set(HARD_LIMIT_PARK_REASONS);

const EXPLICIT_DECISION_KEY_RE = /^decision[- ]key\s*:\s*([^\n\r]{1,120})/im;
const REMINDER_PREFIX_RE = /^(?:(?:follow[- ]?up\s+)?reminder)\s*[:—–-]\s*/i;
const TRAILING_REMINDER_RE = /\s*\(\s*reminder(?:\s*#?\d+)?\s*\)\s*$/i;

/**
 * Canonical fingerprint for a decision reason or explicit decision key (24 hex chars of SHA-256).
 * Strips reminder prefixes/suffixes, collapses whitespace, and lowercases so a reminder or
 * repeated delivery of the same decision hashes identically to the original decision, while
 * a genuinely distinct follow-up decision produces a distinct hash.
 */
export function decisionFingerprint(reason, { explicitKey = '' } = {}) {
  const raw = String(explicitKey || reason || '').trim();
  const canonical = raw
    .replace(REMINDER_PREFIX_RE, '')
    .replace(TRAILING_REMINDER_RE, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/g, '')
    .trim();
  return createHash('sha256')
    .update(canonical || 'default')
    .digest('hex')
    .slice(0, 24);
}

/**
 * Parse a `Decision needed:` packet from a comment body.
 * Returns null for regular comments, evidence updates, Desk notes, and Follow-up reminders.
 */
export function parseDecisionPacket(body) {
  const text = String(body || '');
  const firstLine = text.trim().split('\n', 1)[0].trim();
  if (!firstLine.startsWith(DEFAULT_DECISION_PREFIX)) return null;
  const reason = firstLine.slice(DEFAULT_DECISION_PREFIX.length).trim().slice(0, 500);
  const keyMatch = EXPLICIT_DECISION_KEY_RE.exec(text);
  const explicitKey = keyMatch ? keyMatch[1].trim().slice(0, 120) : '';
  const isReminder = REMINDER_PREFIX_RE.test(reason) || TRAILING_REMINDER_RE.test(reason);
  const fingerprint = decisionFingerprint(reason, { explicitKey });
  return {
    reason,
    explicitKey,
    isReminder,
    fingerprint,
  };
}

/**
 * Durable per-decision deduplication key used as mention_queue.post_id (UNIQUE) and audit metadata.
 * Bounded well under the 128-char post_id ceiling and safe for URLs/SQL/filters.
 */
export function decisionDedupeKey(
  requestId,
  { kind = 'decision', fingerprint = '', reason = '', explicitKey = '', reminderIndex = null } = {},
) {
  const reqId = String(requestId || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);
  if (!reqId) return null;
  if (kind === 'reminder') {
    const n = Number.isInteger(reminderIndex) && reminderIndex > 0 ? reminderIndex : 1;
    return `req-rem:${reqId}:r${n}`;
  }
  if (kind === 'escalation') {
    return `req-esc:${reqId}:followup`;
  }
  const fp =
    typeof fingerprint === 'string' && /^[a-f0-9]{12,64}$/i.test(fingerprint)
      ? fingerprint.toLowerCase().slice(0, 24)
      : decisionFingerprint(reason, { explicitKey });
  return `req-dec:${reqId}:${fp}`;
}

/**
 * Fail-closed server-side routing decision for a parked/needs-human request.
 *
 * Uses ONLY structured request metadata (id, slug, kind, payload, policyClassification,
 * server exclusions, and classifySupportGap(request)), plus an optional strictly-narrowing
 * hard-limit scan of the `Decision needed:` packet/reason text (`decisionText`).
 *
 * `decisionText` can ONLY make routing stricter (assistant -> human) when triage names a
 * hard limit discovered during investigation; it can NEVER loosen a gated request or grant
 * assistant authority from prose.
 *
 * @returns {{ target: 'assistant' | 'human', gated: boolean, reason: string, gap: { action: string, reason: string } }}
 */
export function classifyDecisionRouting(
  request,
  { excludeIds = [], excludeSlugs = [], coreApprovalRequired = false, decisionText = '' } = {},
) {
  const gap = classifySupportGap(request || {});
  if (!request || typeof request !== 'object') {
    return { target: 'human', gated: true, reason: 'invalid_request', gap };
  }
  const id = String(request.id || '');
  const slug = String(request.slug || '');
  const kind = String(request.kind || '').trim();

  if (Array.isArray(excludeIds) && excludeIds.some((prefix) => prefix && id.startsWith(prefix))) {
    return { target: 'human', gated: true, reason: 'request_excluded', gap };
  }
  if (Array.isArray(excludeSlugs) && excludeSlugs.includes(slug)) {
    return { target: 'human', gated: true, reason: 'tenant_excluded', gap };
  }
  if (HUMAN_ONLY_SET.has(kind)) {
    return { target: 'human', gated: true, reason: 'human_only_kind', gap };
  }
  if (PROTECTED_KIND_SET.has(kind)) {
    return { target: 'human', gated: true, reason: 'protected_kind', gap };
  }
  if (
    coreApprovalRequired === true ||
    request.policyClassification?.coreApprovalRequired === true ||
    request.approval?.coreApprovalRequired === true
  ) {
    return { target: 'human', gated: true, reason: 'core_approval_required', gap };
  }
  if (gap.action === 'park' && HARD_LIMIT_SET.has(gap.reason)) {
    return { target: 'human', gated: true, reason: `hard_limit:${gap.reason}`, gap };
  }
  const decisionStr = String(decisionText || '').trim();
  if (decisionStr) {
    const decisionGap = classifySupportGap({ kind, summary: decisionStr, payload: {} });
    if (decisionGap.action === 'park' && HARD_LIMIT_SET.has(decisionGap.reason)) {
      return {
        target: 'human',
        gated: true,
        reason: `hard_limit:${decisionGap.reason}`,
        gap: decisionGap,
      };
    }
  }
  return { target: 'assistant', gated: false, reason: 'routine', gap };
}

/**
 * Durable per-card+decision deduplication key for standalone Planka cards entering Needs Admin.
 * Bounded well under the 128-char mention_queue.post_id ceiling and safe for URLs/SQL/filters.
 */
export function cardDecisionDedupeKey(
  cardId,
  { fingerprint = '', reason = '', explicitKey = '' } = {},
) {
  const safeId = String(cardId || '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 64);
  if (!safeId) return null;
  const fp =
    typeof fingerprint === 'string' && /^[a-f0-9]{12,64}$/i.test(fingerprint)
      ? fingerprint.toLowerCase().slice(0, 24)
      : decisionFingerprint(reason || 'lane-entry', { explicitKey });
  return `card-dec:${safeId}:${fp}`;
}

function cardLabelNames(card) {
  const raw = Array.isArray(card?.labels) ? card.labels : [];
  return raw
    .map((label) =>
      String(typeof label === 'string' ? label : label?.name || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/**
 * Fail-closed server-side routing decision for a standalone Planka card in Needs Admin.
 *
 * Enforces the same protected actions, hard limits, human-only kinds, core-approval flags,
 * and tenant/id exclusions as Hub tickets. Toggling Auto mode NEVER widens permissions.
 */
export function classifyCardDecisionRouting(
  card,
  { excludeIds = [], excludeSlugs = [], slug = '', decisionText = '' } = {},
) {
  if (!card || typeof card !== 'object') {
    return {
      target: 'human',
      gated: true,
      reason: 'invalid_card',
      gap: { action: 'park', reason: 'unclassified' },
    };
  }
  const id = String(card.id || '');
  const state = card.state && typeof card.state === 'object' ? card.state : {};
  const cardSlug = String(state.tenant || state.slug || slug || '').trim();
  const kind = String(state.kind || 'support').trim();
  const labels = cardLabelNames(card);

  for (const label of labels) {
    if (CARD_GATED_LABELS.has(label)) {
      return {
        target: 'human',
        gated: true,
        reason: `protected_label:${label}`,
        gap: { action: 'park', reason: 'policy' },
      };
    }
  }
  if (
    state.protected === true ||
    state.coreApprovalRequired === true ||
    String(state.approval || '')
      .trim()
      .toLowerCase() === 'human-only'
  ) {
    return {
      target: 'human',
      gated: true,
      reason: 'human_only_card',
      gap: { action: 'park', reason: 'policy' },
    };
  }

  const combinedText = [card.name, card.description, decisionText]
    .map((part) => String(part || '').trim())
    .filter(Boolean)
    .join('\n');

  return classifyDecisionRouting(
    {
      id,
      slug: cardSlug,
      kind,
      summary: combinedText,
      payload: {},
      policyClassification: {
        coreApprovalRequired: Boolean(state.coreApprovalRequired),
      },
    },
    {
      excludeIds,
      excludeSlugs,
      coreApprovalRequired: Boolean(state.coreApprovalRequired),
      decisionText: combinedText,
    },
  );
}
