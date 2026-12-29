// Dispatch reconciliation helpers that bridge the pure classifyDispatchOutcome classifier
// (src/dispatch-outcome.js) with the Control API's authoritative runners and runner_recovery
// ledger. Every query uses simple single-table SQL compatible with both Postgres and MemPool.

import {
  ACTIVE_STATES,
  classifyDispatchOutcome,
  normalizeRunnerStatus,
} from './dispatch-outcome.js';
import { HttpError } from './http.js';

const SUBMISSION_KEYS = new Set(['acknowledged', 'runnerId', 'transport', 'dispatchId']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate and normalize an optional `submission` reconciliation object.
 * Allowed keys: `acknowledged` (boolean, required), `runnerId` (string | null),
 * `transport` (string), `dispatchId` (string | null).
 */
export function parseDispatchSubmission(raw) {
  if (!isPlainObject(raw)) {
    throw new HttpError(400, 'submission must be an object');
  }
  for (const key of Object.keys(raw)) {
    if (!SUBMISSION_KEYS.has(key)) {
      throw new HttpError(400, `submission.${key} is not accepted`);
    }
  }
  if (typeof raw.acknowledged !== 'boolean') {
    throw new HttpError(400, 'submission.acknowledged must be a boolean');
  }
  let runnerId = null;
  if (raw.runnerId !== undefined && raw.runnerId !== null) {
    if (typeof raw.runnerId !== 'string' || raw.runnerId.length > 128) {
      throw new HttpError(400, 'submission.runnerId must be a string (<= 128 chars) or null');
    }
    const trimmed = raw.runnerId.trim();
    runnerId = trimmed ? trimmed : null;
  }
  let transport = 'unknown';
  if (raw.transport !== undefined && raw.transport !== null) {
    if (typeof raw.transport !== 'string' || raw.transport.length > 64) {
      throw new HttpError(400, 'submission.transport must be a string (<= 64 chars)');
    }
    const trimmed = raw.transport.trim();
    transport = trimmed || 'unknown';
  }
  let dispatchId = null;
  if (raw.dispatchId !== undefined && raw.dispatchId !== null) {
    if (typeof raw.dispatchId !== 'string' || raw.dispatchId.length > 128) {
      throw new HttpError(400, 'submission.dispatchId must be a string (<= 128 chars) or null');
    }
    const trimmed = raw.dispatchId.trim();
    dispatchId = trimmed ? trimmed : null;
  }
  return {
    acknowledged: raw.acknowledged,
    runnerId,
    transport,
    ...(dispatchId ? { dispatchId } : {}),
  };
}

/**
 * Derive a submission reconciliation object from a Sweep `previous` record.
 * If `previous.submission` is present, it is validated directly.
 */
export function submissionFromPrevious(previous) {
  if (!isPlainObject(previous)) return null;
  if (previous.submission != null) {
    return parseDispatchSubmission(previous.submission);
  }
  const rawId = typeof previous.id === 'string' ? previous.id.trim() : '';
  const acknowledged = previous.acknowledged === false ? false : Boolean(rawId);
  const transport =
    typeof previous.transport === 'string' && previous.transport.trim()
      ? previous.transport.trim().slice(0, 64)
      : 'recovery';
  return {
    acknowledged,
    runnerId: rawId || null,
    transport,
  };
}

/**
 * Extract optional `X-Axle-Dispatch-*` reconciliation headers from an HTTP request.
 * Returns null when none of the headers are present.
 */
export function submissionFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const read = (name) => {
    const val = headers[name];
    if (typeof val !== 'string') return '';
    return val.trim();
  };
  const ackRaw = read('x-axle-dispatch-acknowledged');
  const runnerIdRaw = read('x-axle-dispatch-runner-id');
  const transportRaw = read('x-axle-dispatch-transport');
  const dispatchIdRaw = read('x-axle-dispatch-id');
  if (!ackRaw && !runnerIdRaw && !transportRaw && !dispatchIdRaw) return null;

  let acknowledged = false;
  if (ackRaw) {
    const lower = ackRaw.toLowerCase();
    if (lower === 'true') acknowledged = true;
    else if (lower === 'false') acknowledged = false;
    else {
      throw new HttpError(400, 'x-axle-dispatch-acknowledged must be "true" or "false"');
    }
  }
  return parseDispatchSubmission({
    acknowledged,
    runnerId: runnerIdRaw || null,
    transport: transportRaw || 'unknown',
    ...(dispatchIdRaw ? { dispatchId: dispatchIdRaw } : {}),
  });
}

/**
 * Merge submission metadata from body and headers, refusing conflicting identity fields.
 */
export function mergeSubmissions(bodySub, headerSub) {
  if (!bodySub && !headerSub) return null;
  if (bodySub && !headerSub) return bodySub;
  if (!bodySub && headerSub) return headerSub;
  if (bodySub.acknowledged !== headerSub.acknowledged || bodySub.runnerId !== headerSub.runnerId) {
    throw new HttpError(400, 'conflicting submission metadata in body and headers');
  }
  return {
    acknowledged: bodySub.acknowledged,
    runnerId: bodySub.runnerId,
    transport: bodySub.transport !== 'unknown' ? bodySub.transport : headerSub.transport,
    ...(bodySub.dispatchId || headerSub.dispatchId
      ? { dispatchId: bodySub.dispatchId || headerSub.dispatchId }
      : {}),
  };
}

function normalizeLedgerRow(row) {
  if (!isPlainObject(row)) return row;
  return {
    ...row,
    cardId: row.cardId === undefined || row.cardId === null ? row.cardId : String(row.cardId),
  };
}

/**
 * Read the authoritative runner inventory for `(slug, cardId)`.
 * When `runnerId` is supplied, also looks up that runner globally so cross-card or
 * cross-slug mismatches are surfaced to `classifyDispatchOutcome`.
 */
export async function readAuthoritativeCardInventory(
  pool,
  { slug, cardId, runnerId = null, extraRows = null, inventoryReader = null },
) {
  if (typeof inventoryReader === 'function') {
    try {
      const res = await inventoryReader({ slug, cardId, runnerId });
      const base = Array.isArray(res?.inventory) ? res.inventory.map(normalizeLedgerRow) : null;
      const inventory =
        base && Array.isArray(extraRows) && extraRows.length > 0 ? [...base, ...extraRows] : base;
      return {
        inventory,
        inventoryComplete: Boolean(res?.inventoryComplete) && Array.isArray(inventory),
      };
    } catch {
      return { inventory: null, inventoryComplete: false };
    }
  }
  if (!pool || typeof pool.query !== 'function') {
    return { inventory: null, inventoryComplete: false };
  }
  try {
    const cardRes = await pool.query(
      `SELECT id, slug, card_id AS "cardId", branch, status, card_hash AS "cardHash",
              dispatch_generation AS "dispatchGeneration", created_at AS "createdAt"
       FROM runners
       WHERE slug = $1 AND card_id = $2
       ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
      [String(slug || ''), String(cardId || '')],
    );
    const rows = Array.isArray(cardRes?.rows) ? cardRes.rows.map(normalizeLedgerRow) : [];
    const seenIds = new Set(rows.map((r) => r?.id).filter(Boolean));
    if (typeof runnerId === 'string' && runnerId.trim()) {
      const ackRes = await pool.query(
        `SELECT id, slug, card_id AS "cardId", branch, status, card_hash AS "cardHash",
                dispatch_generation AS "dispatchGeneration", created_at AS "createdAt"
         FROM runners
         WHERE id = $1`,
        [runnerId.trim()],
      );
      for (const raw of ackRes?.rows || []) {
        const normalized = normalizeLedgerRow(raw);
        if (seenIds.has(normalized?.id) && normalized?.slug === slug) continue;
        if (normalized?.slug && normalized.slug !== slug) {
          rows.push({
            ...normalized,
            cardId: `${normalized.slug}:${normalized.cardId || 'unknown'}`,
          });
        } else {
          rows.push(normalized);
        }
      }
    }
    const inventory =
      Array.isArray(extraRows) && extraRows.length > 0 ? [...rows, ...extraRows] : rows;
    return { inventory, inventoryComplete: true };
  } catch {
    return { inventory: null, inventoryComplete: false };
  }
}

/**
 * Read the authoritative retry count for `(slug, cardId, cardHash)`.
 * Returns null on query errors or malformed counts so `classifyDispatchOutcome` fails closed.
 */
export async function readAuthoritativeRecoveryAttempts(pool, { slug, cardId, cardHash = null }) {
  if (!pool || typeof pool.query !== 'function') return null;
  try {
    if (cardHash) {
      const { rows } = await pool.query(
        `SELECT attempts, handed_off AS "handedOff"
         FROM runner_recovery
         WHERE slug = $1 AND card_id = $2 AND card_hash = $3`,
        [String(slug || ''), String(cardId || ''), String(cardHash)],
      );
      const row = rows?.[0];
      if (!row) return 0;
      if (row.handedOff === true || row.handed_off === true) {
        const n = Number(row.attempts);
        return Number.isInteger(n) && n >= 1 ? n : 1;
      }
      const n = Number(row.attempts);
      return Number.isInteger(n) && n >= 0 ? n : null;
    }
    const { rows } = await pool.query(
      `SELECT attempts, handed_off AS "handedOff"
       FROM runner_recovery
       WHERE slug = $1 AND card_id = $2`,
      [String(slug || ''), String(cardId || '')],
    );
    if (!rows?.length) return 0;
    let maxAttempts = 0;
    for (const row of rows) {
      if (row.handedOff === true || row.handed_off === true) return 1;
      const n = Number(row.attempts);
      if (!Number.isInteger(n) || n < 0) return null;
      if (n > maxAttempts) maxAttempts = n;
    }
    return maxAttempts;
  } catch {
    return null;
  }
}

/**
 * Construct a 409 HOLD error carrying the full `classifyDispatchOutcome` decision and
 * explicit `unknown` markers when attempt count or retry budget has not been verified.
 */
export function buildDispatchHoldError(decision, { cardId = null, extraDetails = null } = {}) {
  const attemptsStatus = decision?.attempts === null ? 'unknown' : decision.attempts;
  const retriesLeftStatus = decision?.retriesLeft === null ? 'unknown' : decision.retriesLeft;
  const message =
    `dispatch held for card ${cardId || 'unknown'} ` +
    `(${decision.action}: ${decision.reason}; outcome=${decision.outcome}; ` +
    `runner=${decision.runnerId || 'none'}; attempts=${attemptsStatus}; retriesLeft=${retriesLeftStatus})`;
  return new HttpError(409, message, {
    code: 'dispatch_outcome_hold',
    hold: true,
    action: decision.action,
    outcome: decision.outcome,
    reason: decision.reason,
    runnerId: decision.runnerId,
    attempts: decision.attempts,
    retriesLeft: decision.retriesLeft,
    attemptsStatus,
    retriesLeftStatus,
    classification: decision,
    ...(extraDetails || {}),
  });
}

/**
 * Authoritative dispatch gate invoked inside `admitExecution` (serialized per card).
 * - When `submission` is present (explicit retry / lost-submission reconciliation):
 *   requires `classifyDispatchOutcome` to return `retry-once`, otherwise throws 409 HOLD.
 * - When `submission` is absent (normal dispatch):
 *   allows legitimate first-time and next-generation dispatches after terminal states,
 *   adopts identical active runs on the same branch, and holds/refuses conflicting active
 *   runs (including cross-branch duplicates) or unreadable inventories.
 */
export async function evaluateCardDispatchGate(
  pool,
  {
    slug,
    cardId,
    branch,
    cardHash = null,
    submission = null,
    ownershipOk = true,
    policyOk = true,
    recoveryAttempts = undefined,
    inventoryReader = null,
    extraRows = null,
  },
) {
  const cid = cardId == null ? null : String(cardId);
  const { inventory, inventoryComplete } = await readAuthoritativeCardInventory(pool, {
    slug,
    cardId: cid,
    runnerId: submission?.runnerId || null,
    extraRows,
    inventoryReader,
  });

  if (submission != null) {
    const effRecovery =
      recoveryAttempts !== undefined
        ? recoveryAttempts
        : await readAuthoritativeRecoveryAttempts(pool, { slug, cardId: cid, cardHash });
    const decision = classifyDispatchOutcome({
      cardId: cid,
      submission,
      inventory,
      inventoryComplete,
      recoveryAttempts: effRecovery,
      ownershipOk: ownershipOk === true,
      policyOk: policyOk === true,
    });
    if (decision.action === 'retry-once') {
      return { proceed: true, isRetry: true, decision };
    }
    throw buildDispatchHoldError(decision, { cardId: cid });
  }

  // Normal dispatch path (no explicit retry/submission object).
  const probeSub = { acknowledged: false, runnerId: null, transport: 'dispatch' };
  if (!inventoryComplete) {
    const decision = classifyDispatchOutcome({
      cardId: cid,
      submission: probeSub,
      inventory,
      inventoryComplete: false,
      recoveryAttempts: null,
      ownershipOk: ownershipOk === true,
      policyOk: policyOk === true,
    });
    throw buildDispatchHoldError(decision, { cardId: cid });
  }

  const cardRows = inventory.filter((r) => isPlainObject(r) && r.cardId === cid);
  if (cardRows.length === 0) {
    return { proceed: true, isRetry: false, decision: null };
  }

  const hasUnrecognized = cardRows.some((r) => {
    const status = normalizeRunnerStatus(r.status);
    return (
      !ACTIVE_STATES.includes(status) &&
      !['succeeded', 'failed', 'timed-out', 'cancelled', 'needs-input'].includes(status)
    );
  });
  if (hasUnrecognized) {
    const decision = classifyDispatchOutcome({
      cardId: cid,
      submission: probeSub,
      inventory,
      inventoryComplete: true,
      recoveryAttempts: null,
      ownershipOk: ownershipOk === true,
      policyOk: policyOk === true,
    });
    throw buildDispatchHoldError(decision, { cardId: cid });
  }

  // Scope the active-lease check to the target branch so explicit `resume: false` fresh-branch
  // dispatches keep working on the normal path while retries/reconciliation always inspect all
  // branches for the card.
  const branchRows = cardRows.filter((r) => r.branch === branch);
  const hasActiveOnBranch = branchRows.some((r) =>
    ACTIVE_STATES.includes(normalizeRunnerStatus(r.status)),
  );
  if (!hasActiveOnBranch) {
    return { proceed: true, isRetry: false, decision: null };
  }

  const decision = classifyDispatchOutcome({
    cardId: cid,
    submission: probeSub,
    inventory: branchRows,
    inventoryComplete: true,
    recoveryAttempts: null,
    ownershipOk: ownershipOk === true,
    policyOk: policyOk === true,
  });

  if (decision.action === 'adopt') {
    const active = branchRows.find((r) => r.id === decision.runnerId);
    if (active) {
      const sameHash = (active.cardHash ?? '') === (cardHash ?? '');
      if (sameHash) {
        return { proceed: false, adoptRunnerId: active.id, decision };
      }
      throw new HttpError(
        409,
        `card ${cid} generation ${Number(active.dispatchGeneration) || 1} is already running on branch ${branch} from a different brief; ` +
          'an unchanged re-dispatch returns that runner — edit the card and transition the generation (cancel or redirect) to dispatch the changed one',
        {
          hold: true,
          classification: decision,
          attempts: decision.attempts,
          retriesLeft: decision.retriesLeft,
          attemptsStatus: decision.attempts === null ? 'unknown' : decision.attempts,
          retriesLeftStatus: decision.retriesLeft === null ? 'unknown' : decision.retriesLeft,
        },
      );
    }
  }

  throw buildDispatchHoldError(decision, { cardId: cid });
}
