// Dispatch reconciliation helpers that bridge the pure classifyDispatchOutcome classifier
// (src/dispatch-outcome.js) with the Control API's authoritative runners, directives, and
// runner_recovery ledgers. Every query uses simple single-table SQL compatible with both
// Postgres and MemPool.

import {
  ACTIVE_STATES,
  classifyDispatchOutcome,
  normalizeRunnerStatus,
} from './dispatch-outcome.js';
import { HttpError } from './http.js';
import { cardStateObject } from './model-tiers.js';

const SUBMISSION_KEYS = new Set(['acknowledged', 'runnerId', 'transport', 'dispatchId']);
const KNOWN_STATES = new Set([
  ...ACTIVE_STATES,
  'succeeded',
  'failed',
  'timed-out',
  'cancelled',
  'needs-input',
]);
const DISPATCH_TOKEN_RE = /^\S{1,128}$/;
const DISPATCH_TRANSPORT_RE = /^[A-Za-z0-9._:-]{1,64}$/;
export const SUBAGENT_INVENTORY_LIMIT = 201;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sameBrief(a, b) {
  return (a == null ? '' : String(a)) === (b == null ? '' : String(b));
}

function briefHash(value) {
  if (value == null) return null;
  const text = String(value);
  return text === '' ? null : text;
}

// Two missing hashes are not evidence of the same brief. Active-row adoption still
// uses sameBrief so a hash-less re-dispatch of a running card returns that runner.
function sameKnownBrief(a, b) {
  const left = briefHash(a);
  const right = briefHash(b);
  return left != null && right != null && left === right;
}

function rowCreatedMs(row) {
  const raw = row?.createdAt ?? row?.created_at ?? null;
  const ms = raw == null ? NaN : Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function rowGeneration(row) {
  const gen = Number(row?.dispatchGeneration ?? row?.dispatch_generation);
  return Number.isFinite(gen) ? gen : 0;
}

/** Newest matched row: higher generation, then later created_at, then id. */
function latestRelevantRun(rows) {
  let latest = null;
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    if (!latest) {
      latest = row;
      continue;
    }
    const genDelta = rowGeneration(row) - rowGeneration(latest);
    if (genDelta > 0) {
      latest = row;
      continue;
    }
    if (genDelta < 0) continue;
    const timeDelta = rowCreatedMs(row) - rowCreatedMs(latest);
    if (timeDelta > 0) {
      latest = row;
      continue;
    }
    if (timeDelta < 0) continue;
    if (String(row.id || '') > String(latest.id || '')) latest = row;
  }
  return latest;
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
  const dispatchId =
    typeof previous.dispatchId === 'string' && previous.dispatchId.trim()
      ? previous.dispatchId.trim().slice(0, 128)
      : null;
  return {
    acknowledged,
    runnerId: rawId || null,
    transport,
    ...(dispatchId ? { dispatchId } : {}),
  };
}

/**
 * Validate and return an optional `x-axle-dispatch-id` correlation header.
 * Returns null when absent; throws 400 when present and malformed.
 */
export function dispatchIdFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const raw = headers['x-axle-dispatch-id'];
  if (raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(
      400,
      'x-axle-dispatch-id must be a non-empty token (<= 128 chars, no whitespace)',
    );
  }
  const trimmed = raw.trim();
  if (!DISPATCH_TOKEN_RE.test(trimmed)) {
    throw new HttpError(
      400,
      'x-axle-dispatch-id must be a non-empty token (<= 128 chars, no whitespace)',
    );
  }
  return trimmed;
}

/**
 * Extract optional `X-Axle-Dispatch-*` reconciliation headers from an HTTP request.
 * Returns null when none of the reconciliation headers are present.
 * A lone `x-axle-dispatch-id` is validated as a correlation id and returns null rather than
 * silently becoming `acknowledged: false`.
 */
export function submissionFromHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const hasAck = headers['x-axle-dispatch-acknowledged'] !== undefined;
  const hasRunnerId = headers['x-axle-dispatch-runner-id'] !== undefined;
  const hasTransport = headers['x-axle-dispatch-transport'] !== undefined;
  const hasDispatchId = headers['x-axle-dispatch-id'] !== undefined;

  if (!hasAck && !hasRunnerId && !hasTransport && !hasDispatchId) return null;

  const dispatchId = hasDispatchId ? dispatchIdFromHeaders(headers) : null;
  if (!hasAck && !hasRunnerId && !hasTransport) return null;

  if (!hasAck || typeof headers['x-axle-dispatch-acknowledged'] !== 'string') {
    throw new HttpError(
      400,
      'x-axle-dispatch-acknowledged must be "true" or "false" when reconciliation headers are set',
    );
  }
  const ackLower = headers['x-axle-dispatch-acknowledged'].trim().toLowerCase();
  let acknowledged;
  if (ackLower === 'true') acknowledged = true;
  else if (ackLower === 'false') acknowledged = false;
  else {
    throw new HttpError(
      400,
      'x-axle-dispatch-acknowledged must be "true" or "false" when reconciliation headers are set',
    );
  }

  let runnerId = null;
  if (hasRunnerId) {
    if (typeof headers['x-axle-dispatch-runner-id'] !== 'string') {
      throw new HttpError(
        400,
        'x-axle-dispatch-runner-id must be a non-empty token (<= 128 chars, no whitespace)',
      );
    }
    const trimmed = headers['x-axle-dispatch-runner-id'].trim();
    if (!DISPATCH_TOKEN_RE.test(trimmed)) {
      throw new HttpError(
        400,
        'x-axle-dispatch-runner-id must be a non-empty token (<= 128 chars, no whitespace)',
      );
    }
    runnerId = trimmed;
  }

  let transport = 'unknown';
  if (hasTransport) {
    if (typeof headers['x-axle-dispatch-transport'] !== 'string') {
      throw new HttpError(400, 'x-axle-dispatch-transport must match ^[A-Za-z0-9._:-]{1,64}$');
    }
    const trimmed = headers['x-axle-dispatch-transport'].trim();
    if (!DISPATCH_TRANSPORT_RE.test(trimmed)) {
      throw new HttpError(400, 'x-axle-dispatch-transport must match ^[A-Za-z0-9._:-]{1,64}$');
    }
    transport = trimmed;
  }

  return parseDispatchSubmission({
    acknowledged,
    runnerId,
    transport,
    ...(dispatchId ? { dispatchId } : {}),
  });
}

/**
 * Merge submission metadata from body and headers, refusing conflicting identity fields.
 */
export function mergeSubmissions(bodySub, headerSub) {
  if (!bodySub && !headerSub) return null;
  if (bodySub && !headerSub) return bodySub;
  if (!bodySub && headerSub) return headerSub;
  if (
    bodySub.acknowledged !== headerSub.acknowledged ||
    bodySub.runnerId !== headerSub.runnerId ||
    (bodySub.dispatchId && headerSub.dispatchId && bodySub.dispatchId !== headerSub.dispatchId)
  ) {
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
  const rawCardId = row.cardId !== undefined ? row.cardId : row.card_id;
  const rawRootCardId = row.rootCardId !== undefined ? row.rootCardId : row.root_card_id;
  const rawDispatchId = row.dispatchId !== undefined ? row.dispatchId : row.dispatch_id;
  const rawCardHash = row.cardHash !== undefined ? row.cardHash : row.card_hash;
  return {
    ...row,
    cardId: rawCardId === undefined || rawCardId === null ? rawCardId : String(rawCardId),
    rootCardId:
      rawRootCardId === undefined || rawRootCardId === null ? null : String(rawRootCardId),
    dispatchId:
      rawDispatchId === undefined || rawDispatchId === null ? null : String(rawDispatchId),
    cardHash: rawCardHash === undefined || rawCardHash === null ? null : String(rawCardHash),
  };
}

function mapDirectiveStatus(directiveStatus, result) {
  const status = String(directiveStatus || '')
    .trim()
    .toLowerCase();
  if (status === 'queued') return 'queued';
  if (status === 'dispatched' || status === 'running') return 'running';
  if (status === 'done') {
    const resStatus = normalizeRunnerStatus(result?.status);
    if (resStatus === 'failed') return 'failed';
    if (resStatus === 'timed-out') return 'timed-out';
    if (resStatus === 'cancelled') return 'cancelled';
    return 'succeeded';
  }
  if (status === 'failed') return 'failed';
  if (status === 'timed-out' || status === 'timed_out') return 'timed-out';
  if (status === 'rejected' || status === 'cancelled') return 'cancelled';
  // Unknown directive statuses are classified as failed so a card is not held
  // forever on an unrecognized value. Open unknown rows still occupy the
  // directives_active_subagent_card_idx slot until they become terminal.
  return 'failed';
}

function parseParamsJson(raw) {
  if (isPlainObject(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return isPlainObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function extractCardsFromBoardDoc(doc) {
  if (Array.isArray(doc?.cards)) return doc.cards;
  if (Array.isArray(doc?.items)) return doc.items;
  if (Array.isArray(doc?.included?.cards)) return doc.included.cards;
  return [];
}

/**
 * Resolve the authoritative parent card id for a `fork_reason: fix` card server-side.
 * Throws 409 HOLD when the parent cannot be resolved or conflicts across hints.
 */
export async function resolveForkParentCardId(
  pool,
  {
    slug,
    cardId,
    repo = null,
    forkRetry,
    cardsClient = null,
    boardId = null,
    cardAccessPersona = null,
  },
) {
  if (!forkRetry?.isForkFix) return null;
  const selfId = String(cardId || '');
  const explicitParentId =
    typeof forkRetry.parentCardId === 'string' && forkRetry.parentCardId.trim()
      ? forkRetry.parentCardId.trim()
      : null;

  let resolvedId = explicitParentId;
  let parentCardHash = null;

  const holdFork = (reason) =>
    buildDispatchHoldError(
      {
        outcome: 'unknown',
        action: 'hold',
        runnerId: null,
        attempts: null,
        retriesLeft: null,
        reason,
      },
      { cardId: selfId },
    );

  // 1. Check branch binding in runners ledger (also detects conflicts with explicit parentCardId).
  if (forkRetry.branch && pool && typeof pool.query === 'function') {
    const branchArgs = repo
      ? [String(slug || ''), String(repo), forkRetry.branch]
      : [String(slug || ''), forkRetry.branch];
    const branchSql = repo
      ? `SELECT id, card_id AS "cardId", root_card_id AS "rootCardId", card_hash AS "cardHash"
         FROM runners
         WHERE slug = $1 AND repo = $2 AND branch = $3 AND card_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 10`
      : `SELECT id, card_id AS "cardId", root_card_id AS "rootCardId", card_hash AS "cardHash"
         FROM runners
         WHERE slug = $1 AND branch = $2 AND card_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 10`;
    const { rows } = await pool.query(branchSql, branchArgs);
    const hit = (rows || []).find((r) => r?.cardId || r?.rootCardId);
    if (hit) {
      const fromBranch = String(hit.rootCardId || hit.cardId);
      if (resolvedId && resolvedId !== fromBranch) {
        throw holdFork('fork-parent-conflict');
      }
      resolvedId = fromBranch;
      if (hit.cardHash) parentCardHash = String(hit.cardHash);
    }
  }

  // 2. Check parentRunId in runners ledger.
  if (forkRetry.parentRunId && pool && typeof pool.query === 'function') {
    const { rows } = await pool.query(
      `SELECT id, card_id AS "cardId", root_card_id AS "rootCardId", card_hash AS "cardHash"
       FROM runners
       WHERE slug = $1 AND id = $2
       LIMIT 1`,
      [String(slug || ''), forkRetry.parentRunId],
    );
    const hit = rows?.[0];
    if (hit && (hit.rootCardId || hit.cardId)) {
      const fromRun = String(hit.rootCardId || hit.cardId);
      if (resolvedId && resolvedId !== fromRun) {
        throw holdFork('fork-parent-conflict');
      }
      resolvedId = fromRun;
      if (!parentCardHash && hit.cardHash) parentCardHash = String(hit.cardHash);
    }
  }

  // 3. Check short parentCardCode (e.g. C01) via runners ticket, then board summary/list.
  if (!resolvedId && forkRetry.parentCardCode) {
    const code = String(forkRetry.parentCardCode).trim();
    if (pool && typeof pool.query === 'function') {
      const { rows } = await pool.query(
        `SELECT id, card_id AS "cardId", root_card_id AS "rootCardId", ticket, card_hash AS "cardHash"
         FROM runners
         WHERE slug = $1 AND card_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 200`,
        [String(slug || '')],
      );
      const hit = (rows || []).find((r) => {
        const t = String(r?.ticket || '').trim();
        return t === code || t.endsWith(`/${code}`) || t.endsWith(`#${code}`);
      });
      if (hit && (hit.rootCardId || hit.cardId)) {
        resolvedId = String(hit.rootCardId || hit.cardId);
        if (!parentCardHash && hit.cardHash) parentCardHash = String(hit.cardHash);
      }
    }
    if (!resolvedId && cardsClient && typeof cardsClient.call === 'function' && boardId) {
      const callOpts = cardAccessPersona ? { persona: cardAccessPersona } : undefined;
      let boardCards = [];
      try {
        const summary = await cardsClient.call(
          slug,
          'planka_board_summary',
          { boardId: String(boardId) },
          callOpts,
        );
        boardCards = extractCardsFromBoardDoc(summary);
      } catch {
        try {
          const list = await cardsClient.call(
            slug,
            'planka_list_cards',
            { boardId: String(boardId) },
            callOpts,
          );
          boardCards = extractCardsFromBoardDoc(list);
        } catch {
          boardCards = [];
        }
      }
      const match = boardCards.find((c) => {
        const stateCode =
          typeof c?.state?.card === 'string'
            ? c.state.card.trim()
            : typeof cardStateObject(c?.description)?.card === 'string'
              ? cardStateObject(c.description).card.trim()
              : '';
        return stateCode === code;
      });
      if (match?.id != null && String(match.id).trim()) {
        resolvedId = String(match.id).trim();
      }
    }
  }

  if (!resolvedId || resolvedId === selfId) {
    throw holdFork('fork-parent-unresolved');
  }

  // Look up parent's latest cardHash if not yet found.
  if (!parentCardHash && pool && typeof pool.query === 'function') {
    const { rows } = await pool.query(
      `SELECT card_hash AS "cardHash"
       FROM runners
       WHERE slug = $1 AND card_id = $2
       ORDER BY dispatch_generation DESC, created_at DESC, id ASC
       LIMIT 1`,
      [String(slug || ''), resolvedId],
    );
    if (rows?.[0]?.cardHash) parentCardHash = String(rows[0].cardHash);
  }

  return { parentCardId: resolvedId, parentCardHash };
}

/**
 * Read the authoritative runner inventory for `(slug, cardId)` including `root_card_id`
 * lineage rows and optional `runnerId` / `dispatchId` global lookups so cross-card or
 * cross-slug mismatches are surfaced to `classifyDispatchOutcome`.
 */
export async function readAuthoritativeCardInventory(
  pool,
  {
    slug,
    cardId,
    reconcileCardId = null,
    runnerId = null,
    dispatchId = null,
    inventoryReader = null,
  },
) {
  const effectiveCardId = reconcileCardId ? String(reconcileCardId) : String(cardId || '');
  if (typeof inventoryReader === 'function') {
    try {
      const res = await inventoryReader({
        slug,
        cardId: String(cardId || ''),
        reconcileCardId: effectiveCardId,
        runnerId,
        dispatchId,
      });
      const inventory = Array.isArray(res?.inventory)
        ? res.inventory.map(normalizeLedgerRow)
        : null;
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
    const slugStr = String(slug || '');
    const rawCardStr = String(cardId || '');
    const rows = [];
    const seen = new Set();
    const pushRow = (raw, { crossSlugKey = false } = {}) => {
      const normalized = normalizeLedgerRow(raw);
      if (!isPlainObject(normalized)) {
        rows.push(normalized);
        return;
      }
      const isCrossSlug = Boolean(normalized.slug && normalized.slug !== slugStr);
      const key = `${normalized.id || ''}\u0000${isCrossSlug ? normalized.slug : slugStr}`;
      if (normalized.id && seen.has(key)) return;
      if (normalized.id) seen.add(key);
      if (crossSlugKey && isCrossSlug) {
        rows.push({
          ...normalized,
          cardId: `${normalized.slug}:${normalized.cardId || 'unknown'}`,
        });
      } else {
        rows.push(normalized);
      }
    };

    const selectCols = `id, slug, card_id AS "cardId", root_card_id AS "rootCardId", dispatch_id AS "dispatchId",
              branch, status, card_hash AS "cardHash",
              dispatch_generation AS "dispatchGeneration", created_at AS "createdAt"`;

    const cardRes = await pool.query(
      `SELECT ${selectCols}
       FROM runners
       WHERE slug = $1 AND card_id = $2
       ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
      [slugStr, rawCardStr],
    );
    for (const raw of cardRes?.rows || []) pushRow(raw);

    if (effectiveCardId && effectiveCardId !== rawCardStr) {
      const parentRes = await pool.query(
        `SELECT ${selectCols}
         FROM runners
         WHERE slug = $1 AND card_id = $2
         ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
        [slugStr, effectiveCardId],
      );
      for (const raw of parentRes?.rows || []) pushRow(raw);
    }

    if (effectiveCardId) {
      const rootRes = await pool.query(
        `SELECT ${selectCols}
         FROM runners
         WHERE slug = $1 AND root_card_id = $2
         ORDER BY dispatch_generation DESC, created_at DESC, id ASC`,
        [slugStr, effectiveCardId],
      );
      for (const raw of rootRes?.rows || []) pushRow(raw);
    }

    if (typeof dispatchId === 'string' && dispatchId.trim()) {
      const dispRes = await pool.query(
        `SELECT ${selectCols}
         FROM runners
         WHERE dispatch_id = $1`,
        [dispatchId.trim()],
      );
      for (const raw of dispRes?.rows || []) pushRow(raw, { crossSlugKey: true });
    }

    if (typeof runnerId === 'string' && runnerId.trim()) {
      const ackRes = await pool.query(
        `SELECT ${selectCols}
         FROM runners
         WHERE id = $1`,
        [runnerId.trim()],
      );
      for (const raw of ackRes?.rows || []) pushRow(raw, { crossSlugKey: true });
    }

    return { inventory: rows, inventoryComplete: true };
  } catch {
    return { inventory: null, inventoryComplete: false };
  }
}

/**
 * Read the authoritative `run-subagent` directive inventory for `(slug, cardId)`.
 * Matches `runnerId` against the directive id, `params.runId`, or `subagent:<runId>`.
 */
export async function readAuthoritativeSubagentInventory(
  directives,
  pool,
  {
    slug,
    cardId,
    reconcileCardId = null,
    runnerId = null,
    dispatchId = null,
    inventoryReader = null,
  },
) {
  const effectiveCardId = reconcileCardId ? String(reconcileCardId) : String(cardId || '');
  if (typeof inventoryReader === 'function') {
    try {
      const res = await inventoryReader({
        slug,
        cardId: String(cardId || ''),
        reconcileCardId: effectiveCardId,
        runnerId,
        dispatchId,
        kind: 'subagent',
      });
      const inventory = Array.isArray(res?.inventory)
        ? res.inventory.map(normalizeLedgerRow)
        : null;
      return {
        inventory,
        inventoryComplete: Boolean(res?.inventoryComplete) && Array.isArray(inventory),
      };
    } catch {
      return { inventory: null, inventoryComplete: false };
    }
  }
  const slugStr = String(slug || '');
  const rawCardStr = String(cardId || '');
  const targetRunnerId = typeof runnerId === 'string' && runnerId.trim() ? runnerId.trim() : null;
  const targetDispatchId =
    typeof dispatchId === 'string' && dispatchId.trim() ? dispatchId.trim() : null;

  let rawRows = null;
  try {
    if (directives && typeof directives.listSubagents === 'function') {
      rawRows = await directives.listSubagents({
        slug: slugStr,
        runnerId: targetRunnerId,
        cardId: rawCardStr,
        rootCardId: effectiveCardId,
        limit: SUBAGENT_INVENTORY_LIMIT,
      });
    } else if (directives?.pool && typeof directives.pool.query === 'function') {
      const res = await directives.pool.query(
        `SELECT id, slug, params, requester, status, result FROM directives WHERE slug = $1 AND type = 'run-subagent' AND (params->>'cardId' = $2 OR params->>'rootCardId' = $2 OR params->>'cardId' = $3 OR params->>'rootCardId' = $3) ORDER BY created_at DESC LIMIT $4`,
        [slugStr, rawCardStr, effectiveCardId, SUBAGENT_INVENTORY_LIMIT],
      );
      rawRows = Array.isArray(res?.rows) ? [...res.rows] : [];
      if (targetRunnerId) {
        const byId = await directives.pool.query(
          `SELECT id, slug, params, requester, status, result FROM directives WHERE id = $1 AND type = 'run-subagent'`,
          [targetRunnerId],
        );
        for (const r of byId?.rows || []) rawRows.push(r);
      }
    } else if (Array.isArray(directives?.created)) {
      rawRows = directives.created.filter(
        (d) =>
          d &&
          d.type === 'run-subagent' &&
          (d.slug === slugStr ||
            (targetRunnerId &&
              (d.id === targetRunnerId ||
                d.params?.runId === targetRunnerId ||
                `subagent:${d.params?.runId}` === targetRunnerId))),
      );
    } else if (pool && typeof pool.query === 'function') {
      const res = await pool.query(
        `SELECT id, slug, params, requester, status, result FROM directives WHERE slug = $1 AND type = 'run-subagent' AND (params->>'cardId' = $2 OR params->>'rootCardId' = $2 OR params->>'cardId' = $3 OR params->>'rootCardId' = $3) ORDER BY created_at DESC LIMIT $4`,
        [slugStr, rawCardStr, effectiveCardId, SUBAGENT_INVENTORY_LIMIT],
      );
      rawRows = Array.isArray(res?.rows) ? res.rows : [];
    } else {
      return { inventory: null, inventoryComplete: false };
    }
  } catch {
    return { inventory: null, inventoryComplete: false };
  }

  if (!Array.isArray(rawRows)) {
    return { inventory: null, inventoryComplete: false };
  }
  if (rawRows.length >= SUBAGENT_INVENTORY_LIMIT) {
    return { inventory: null, inventoryComplete: false };
  }

  const seen = new Set();
  const inventory = [];
  for (const row of rawRows) {
    if (!isPlainObject(row)) {
      inventory.push(row);
      continue;
    }
    const params = parseParamsJson(row.params);
    const resultObj = parseParamsJson(row.result);
    const rowSlug = row.slug ? String(row.slug) : slugStr;
    const rowCardId =
      params.cardId !== undefined && params.cardId !== null ? String(params.cardId) : '';
    const rowRootCardId =
      params.rootCardId !== undefined && params.rootCardId !== null
        ? String(params.rootCardId)
        : rowCardId || null;
    const rowDispatchId =
      params.dispatchId !== undefined && params.dispatchId !== null
        ? String(params.dispatchId)
        : null;
    const runId =
      typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : '';
    const directiveId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : '';

    const matchesRunnerId = Boolean(
      targetRunnerId &&
        (directiveId === targetRunnerId ||
          (runId && runId === targetRunnerId) ||
          (runId && `subagent:${runId}` === targetRunnerId)),
    );
    const matchesDispatchId = Boolean(targetDispatchId && rowDispatchId === targetDispatchId);
    const isLineage =
      rowSlug === slugStr &&
      (rowCardId === rawCardStr ||
        (effectiveCardId && rowCardId === effectiveCardId) ||
        (effectiveCardId && rowRootCardId === effectiveCardId));

    if (!isLineage && !matchesRunnerId && !matchesDispatchId) continue;

    const dedupeKey = `${directiveId || runId}\u0000${rowSlug}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const isCrossSlug = rowSlug !== slugStr;
    const status = mapDirectiveStatus(row.status, resultObj);
    const displayId = matchesRunnerId ? targetRunnerId : runId ? `subagent:${runId}` : directiveId;

    inventory.push({
      id: displayId,
      directiveId: directiveId || null,
      runId: runId || null,
      slug: rowSlug,
      cardId: isCrossSlug ? `${rowSlug}:${rowCardId || 'unknown'}` : rowCardId || null,
      originalCardId: rowCardId || null,
      rootCardId: rowRootCardId,
      dispatchId: rowDispatchId,
      cardHash:
        typeof params.cardHash === 'string' && params.cardHash.trim()
          ? params.cardHash.trim()
          : null,
      status,
      branch: null,
    });
  }

  return { inventory, inventoryComplete: true };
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

function attachOwnershipClassification(err, classifierInput) {
  if (!(err instanceof HttpError)) return;
  const decision = classifyDispatchOutcome({ ...classifierInput, ownershipOk: false });
  err.details = {
    ...(err.details || {}),
    classification: decision,
    attempts: decision.attempts,
    retriesLeft: decision.retriesLeft,
    attemptsStatus: decision.attempts === null ? 'unknown' : decision.attempts,
    retriesLeftStatus: decision.retriesLeft === null ? 'unknown' : decision.retriesLeft,
  };
}

/**
 * Shared dispatch gate evaluator over an authoritative inventory (coding runners or subagent directives).
 */
async function evaluateInventoryGate(
  pool,
  {
    slug,
    rawCardId,
    effectiveCardId,
    branch = null,
    checkBranch = true,
    cardHash = null,
    submission = null,
    dispatchId = null,
    isForkFix = false,
    parentCardHash = null,
    inventory,
    inventoryComplete,
    policyOk = true,
  },
) {
  const effectiveSub =
    submission ??
    (isForkFix ? { acknowledged: false, runnerId: null, transport: 'fork-dispatch' } : null);
  const correlationDispatchId = dispatchId || effectiveSub?.dispatchId || null;
  const slugStr = String(slug || '');

  // Preserve originalCardId for fork-row counting while normalizing lineage rows to effectiveCardId.
  const normalizedInventory = Array.isArray(inventory)
    ? inventory.map((row) => {
        if (!isPlainObject(row)) return row;
        const origCardId = row.originalCardId !== undefined ? row.originalCardId : row.cardId;
        const isLineage =
          (!row.slug || row.slug === slugStr) &&
          (row.cardId === rawCardId ||
            row.cardId === effectiveCardId ||
            (effectiveCardId && row.rootCardId === effectiveCardId));
        return isLineage
          ? { ...row, originalCardId: origCardId, cardId: effectiveCardId }
          : { ...row, originalCardId: origCardId };
      })
    : inventory;

  // Check dispatchId correlation conflicts before deciding admission.
  if (correlationDispatchId && Array.isArray(normalizedInventory)) {
    const matchedByDispatch = normalizedInventory.filter(
      (r) => isPlainObject(r) && r.dispatchId === correlationDispatchId,
    );
    const outsideLineage = matchedByDispatch.some((r) => r.cardId !== effectiveCardId);
    if (outsideLineage) {
      throw buildDispatchHoldError(
        {
          outcome: 'unknown',
          action: 'hold',
          runnerId: matchedByDispatch[0]?.id || null,
          attempts: null,
          retriesLeft: null,
          reason: 'runner-card-mismatch',
        },
        { cardId: rawCardId },
      );
    }
    if (effectiveSub?.acknowledged === true && effectiveSub?.runnerId && effectiveSub?.dispatchId) {
      const ackRows = normalizedInventory.filter(
        (r) => isPlainObject(r) && r.id === effectiveSub.runnerId,
      );
      if (
        ackRows.some(
          (r) =>
            typeof r.dispatchId === 'string' &&
            r.dispatchId.trim() &&
            r.dispatchId !== effectiveSub.dispatchId,
        )
      ) {
        throw buildDispatchHoldError(
          {
            outcome: 'unknown',
            action: 'hold',
            runnerId: effectiveSub.runnerId,
            attempts: null,
            retriesLeft: null,
            reason: 'dispatch-id-mismatch',
          },
          { cardId: rawCardId },
        );
      }
    }
  }

  // Explicit retry / reconciliation / fork-retry path.
  if (effectiveSub != null) {
    const recoveryHash = isForkFix ? null : cardHash;
    const dbRecovery = await readAuthoritativeRecoveryAttempts(pool, {
      slug,
      cardId: effectiveCardId,
      cardHash: recoveryHash,
    });
    let effRecovery = dbRecovery;
    if (dbRecovery !== null && Array.isArray(normalizedInventory)) {
      const lineageRows = normalizedInventory.filter(
        (r) => isPlainObject(r) && r.cardId === effectiveCardId,
      );
      if (isForkFix) {
        const forkIds = new Set(
          lineageRows
            .filter((r) => r.originalCardId && r.originalCardId !== effectiveCardId && r.id)
            .map((r) => r.id),
        );
        effRecovery = Math.max(dbRecovery, forkIds.size);
      } else if (cardHash != null) {
        const sameHashIds = new Set(
          lineageRows.filter((r) => r.id && sameBrief(r.cardHash, cardHash)).map((r) => r.id),
        );
        effRecovery = Math.max(dbRecovery, Math.max(0, sameHashIds.size - 1));
      }
    }

    const classifierInput = {
      cardId: effectiveCardId,
      submission: effectiveSub,
      inventory: normalizedInventory,
      inventoryComplete,
      recoveryAttempts: effRecovery,
      ownershipOk: true,
      policyOk: policyOk === true,
    };
    const decision = classifyDispatchOutcome(classifierInput);
    if (decision.action === 'retry-once') {
      return {
        proceed: true,
        isRetry: true,
        decision,
        recoveryCardId: effectiveCardId,
        recoveryCardHash: isForkFix ? parentCardHash || 'fork' : cardHash,
        onOwnershipError: (err) => attachOwnershipClassification(err, classifierInput),
      };
    }
    throw buildDispatchHoldError(decision, { cardId: rawCardId });
  }

  // Metadata-omitted normal dispatch path (still gated by classifyDispatchOutcome).
  const probeSub = {
    acknowledged: false,
    runnerId: null,
    transport: 'dispatch',
    ...(correlationDispatchId ? { dispatchId: correlationDispatchId } : {}),
  };

  if (!inventoryComplete) {
    const decision = classifyDispatchOutcome({
      cardId: effectiveCardId,
      submission: probeSub,
      inventory: normalizedInventory,
      inventoryComplete: false,
      recoveryAttempts: null,
      ownershipOk: true,
      policyOk: policyOk === true,
    });
    throw buildDispatchHoldError(decision, { cardId: rawCardId });
  }

  const lineageRows = Array.isArray(normalizedInventory)
    ? normalizedInventory.filter((r) => isPlainObject(r) && r.cardId === effectiveCardId)
    : [];
  if (lineageRows.length === 0) {
    return {
      proceed: true,
      isRetry: false,
      decision: null,
      onOwnershipError: (err) =>
        attachOwnershipClassification(err, {
          cardId: effectiveCardId,
          submission: probeSub,
          inventory: normalizedInventory,
          inventoryComplete: true,
          recoveryAttempts: null,
          policyOk: policyOk === true,
        }),
    };
  }

  // Any unrecognized status on the card holds.
  const hasUnrecognized = lineageRows.some(
    (r) => !KNOWN_STATES.has(normalizeRunnerStatus(r.status)),
  );
  if (hasUnrecognized) {
    const decision = classifyDispatchOutcome({
      cardId: effectiveCardId,
      submission: probeSub,
      inventory: normalizedInventory,
      inventoryComplete: true,
      recoveryAttempts: null,
      ownershipOk: true,
      policyOk: policyOk === true,
    });
    throw buildDispatchHoldError(decision, { cardId: rawCardId });
  }

  // Card-level active check across ALL branches.
  const activeRows = lineageRows.filter((r) =>
    ACTIVE_STATES.includes(normalizeRunnerStatus(r.status)),
  );
  if (activeRows.length === 1) {
    const active = activeRows[0];
    const decision = classifyDispatchOutcome({
      cardId: effectiveCardId,
      submission: probeSub,
      inventory: [active],
      inventoryComplete: true,
      recoveryAttempts: null,
      ownershipOk: true,
      policyOk: policyOk === true,
    });
    const sameTargetBranch = !checkBranch || active.branch === branch;
    if (decision.action === 'adopt' && sameTargetBranch) {
      if (sameBrief(active.cardHash, cardHash)) {
        return { proceed: false, adoptRunnerId: active.id, adoptRecord: active, decision };
      }
      throw new HttpError(
        409,
        `card ${rawCardId} generation ${Number(active.dispatchGeneration) || 1} is already running on branch ${branch} from a different brief; ` +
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
    throw buildDispatchHoldError(decision, { cardId: rawCardId });
  }
  if (activeRows.length > 1) {
    const decision = classifyDispatchOutcome({
      cardId: effectiveCardId,
      submission: probeSub,
      inventory: activeRows,
      inventoryComplete: true,
      recoveryAttempts: null,
      ownershipOk: true,
      policyOk: policyOk === true,
    });
    throw buildDispatchHoldError(decision, { cardId: rawCardId });
  }

  // No active rows on the card: match prior rows by a known cardHash or dispatchId.
  // A missing hash is not treated as the same brief. When the caller omitted the
  // hash, prior lineage rows stay in scope so a failed or timed-out run cannot be
  // skipped by dropping cardHash.
  const hashKnown = briefHash(cardHash) != null;
  const matchedPrior = lineageRows.filter((r) => {
    if (correlationDispatchId && r.dispatchId === correlationDispatchId) return true;
    if (!hashKnown) return true;
    return sameKnownBrief(r.cardHash, cardHash);
  });
  const newGeneration = () => ({
    proceed: true,
    isRetry: false,
    decision: null,
    onOwnershipError: (err) =>
      attachOwnershipClassification(err, {
        cardId: effectiveCardId,
        submission: probeSub,
        inventory: normalizedInventory,
        inventoryComplete: true,
        recoveryAttempts: null,
        policyOk: policyOk === true,
      }),
  });
  if (matchedPrior.length === 0) {
    // Changed brief after terminal run(s): new generation. runner_recovery is keyed
    // by card hash, so an edited card opens a new budget. That exception is the
    // existing "edit the card before dispatching again" contract; lineage attempts
    // from the previous hash are not counted against the new brief.
    return newGeneration();
  }

  // Metadata-omitted holds follow the latest relevant run. A later succeeded,
  // cancelled, or needs-input row releases an earlier failed or timed-out row so
  // an unchanged re-dispatch can start the next generation. Lost-response holds
  // still apply when submission metadata is present, including late success
  // after a client timeout.
  const latest = latestRelevantRun(matchedPrior);
  const latestStatus = latest ? normalizeRunnerStatus(latest.status) : null;
  if (latestStatus !== 'failed' && latestStatus !== 'timed-out') {
    return newGeneration();
  }

  const decision = classifyDispatchOutcome({
    cardId: effectiveCardId,
    submission: probeSub,
    inventory: [latest],
    inventoryComplete: true,
    recoveryAttempts: null,
    ownershipOk: true,
    policyOk: policyOk === true,
  });
  throw buildDispatchHoldError(decision, { cardId: rawCardId });
}

/**
 * Authoritative dispatch gate for coding runners invoked inside `admitExecution` (serialized per card).
 */
export async function evaluateCardDispatchGate(
  pool,
  {
    slug,
    cardId,
    reconcileCardId = null,
    branch,
    cardHash = null,
    submission = null,
    dispatchId = null,
    isForkFix = false,
    parentCardHash = null,
    policyOk = true,
    inventoryReader = null,
  },
) {
  const rawCardId = cardId == null ? null : String(cardId);
  const effectiveCardId = reconcileCardId ? String(reconcileCardId) : rawCardId;
  const correlationDispatchId = dispatchId || submission?.dispatchId || null;
  const { inventory, inventoryComplete } = await readAuthoritativeCardInventory(pool, {
    slug,
    cardId: rawCardId,
    reconcileCardId: effectiveCardId,
    runnerId: submission?.runnerId || null,
    dispatchId: correlationDispatchId,
    inventoryReader,
  });
  return evaluateInventoryGate(pool, {
    slug,
    rawCardId,
    effectiveCardId,
    branch,
    checkBranch: true,
    cardHash,
    submission,
    dispatchId: correlationDispatchId,
    isForkFix,
    parentCardHash,
    inventory,
    inventoryComplete,
    policyOk,
  });
}

/**
 * Authoritative dispatch gate for gateway `run-subagent` directives.
 */
export async function evaluateSubagentDispatchGate(
  directives,
  pool,
  {
    slug,
    cardId,
    reconcileCardId = null,
    cardHash = null,
    submission = null,
    dispatchId = null,
    isForkFix = false,
    parentCardHash = null,
    policyOk = true,
    inventoryReader = null,
  },
) {
  const rawCardId = cardId == null ? null : String(cardId);
  const effectiveCardId = reconcileCardId ? String(reconcileCardId) : rawCardId;
  const correlationDispatchId = dispatchId || submission?.dispatchId || null;
  const { inventory, inventoryComplete } = await readAuthoritativeSubagentInventory(
    directives,
    pool,
    {
      slug,
      cardId: rawCardId,
      reconcileCardId: effectiveCardId,
      runnerId: submission?.runnerId || null,
      dispatchId: correlationDispatchId,
      inventoryReader,
    },
  );
  return evaluateInventoryGate(pool, {
    slug,
    rawCardId,
    effectiveCardId,
    branch: null,
    checkBranch: false,
    cardHash,
    submission,
    dispatchId: correlationDispatchId,
    isForkFix,
    parentCardHash,
    inventory,
    inventoryComplete,
    policyOk,
  });
}
