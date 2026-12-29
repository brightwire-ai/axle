// Server-held dispatch grants and the readers that honor them.
//
// A grant is stored by server code before a card is dispatched. The dispatch
// path consumes it. A persona header does not mint a grant and does not authorize
// a read. Missing, expired, used, and mismatched grants fail closed.
import { randomUUID } from 'node:crypto';
import { PERSONA_RE } from './auth.js';

export const CARD_READ = 'card-read';
export const CARD_REPORT = 'card-report';
// Minted in the same tool call that dispatches the card, then consumed by that
// request. 120s covers the sidecar proxy timeout (30s), a slow database, and one
// retry of that call. It does not stay valid for a later turn.
export const DISPATCH_GRANT_TTL_SECONDS = 120;
export const DISPATCH_GRANT_TTL_MS = DISPATCH_GRANT_TTL_SECONDS * 1000;

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CARD_ID_RE = /^\d{1,32}$/;
const OPERATIONS = new Set([CARD_READ, CARD_REPORT]);

export function personaId(value) {
  const id = String(value || '')
    .trim()
    .toLowerCase();
  return PERSONA_RE.test(id) ? id : '';
}

/** Session persona from `x-axle-agent`. An empty string is not an admission. */
export function admittedAgent(header) {
  return personaId(header);
}

/**
 * `/dispatch-grants` accepts `{ cardId }` only. A persona field, or any other field, is refused.
 * (The sidecar extracts `cardId` from `{ card | cardId, submission? }` via `cardDispatchId`.)
 */
export function grantCardId(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return '';
  if (Object.keys(body).some((key) => key !== 'cardId')) return '';
  const id = typeof body.cardId === 'string' ? body.cardId.trim() : '';
  return CARD_ID_RE.test(id) ? id : '';
}

export class DispatchGrants {
  constructor({ pool, ttlMs = DISPATCH_GRANT_TTL_MS } = {}) {
    if (!pool) throw new Error('dispatch grants need a pool');
    this.pool = pool;
    this.ttlMs = ttlMs;
  }

  /** Server-side only. The persona is the one the server already verified. */
  async issue({ slug, persona, operation, cardId }) {
    const tenant = String(slug || '')
      .trim()
      .toLowerCase();
    const who = personaId(persona);
    const id = String(cardId || '');
    if (!SLUG_RE.test(tenant) || !who || !OPERATIONS.has(operation) || !CARD_ID_RE.test(id)) {
      throw new Error('dispatch grant refused');
    }
    const grantId = randomUUID();
    const ttlSeconds = Math.max(1, Math.ceil(this.ttlMs / 1000));
    await this.pool.query(
      `INSERT INTO dispatch_grants (id, slug, persona, operation, card_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + ($6 || ' seconds')::interval)`,
      [grantId, tenant, who, operation, id, String(ttlSeconds)],
    );
    return { id: grantId, slug: tenant, persona: who, operation, cardId: id };
  }

  /**
   * Consume one unused, unexpired grant for this exact tuple.
   * A mismatch does not consume a grant for a different persona, card, tenant, or operation.
   * Returns the grant, or null when it is missing, expired, used, or mismatched.
   */
  async consume({ slug, persona, operation, cardId }) {
    const tenant = String(slug || '')
      .trim()
      .toLowerCase();
    const who = personaId(persona);
    const id = String(cardId || '');
    if (!SLUG_RE.test(tenant) || !who || !OPERATIONS.has(operation) || !CARD_ID_RE.test(id)) {
      return null;
    }
    const found = await this.pool.query(
      `SELECT id FROM dispatch_grants
       WHERE slug = $1 AND persona = $2 AND operation = $3 AND card_id = $4
         AND used_at IS NULL AND expires_at > now()
       ORDER BY created_at ASC LIMIT 1`,
      [tenant, who, operation, id],
    );
    const grantId = found.rows[0]?.id;
    if (!grantId) return null;
    const updated = await this.pool.query(
      `UPDATE dispatch_grants SET used_at = now()
       WHERE id = $1 AND used_at IS NULL AND expires_at > now()
       RETURNING id, slug, persona, operation, card_id AS "cardId"`,
      [grantId],
    );
    return updated.rows[0] || null;
  }
}

/** Read one admitted card as the granted persona. Any other card, tenant, or persona is refused. */
export function scopedCardReader(client, { slug, cardId, persona }) {
  const allowed = String(cardId);
  const who = personaId(persona);
  return {
    read() {
      return this.call(slug, 'planka_get_card', { cardId: allowed }, { persona: who });
    },
    async call(callSlug, tool, args, options) {
      const asked =
        options?.persona == null
          ? who
          : String(options.persona || '')
              .trim()
              .toLowerCase();
      if (
        callSlug !== slug ||
        tool !== 'planka_get_card' ||
        String(args?.cardId) !== allowed ||
        asked !== who
      ) {
        const err = new Error('scoped reader refused');
        err.code = 'scoped-reader-refused';
        throw err;
      }
      return client.call(slug, 'planka_get_card', { cardId: allowed }, { persona: who });
    },
  };
}

/** Comment on one admitted card. Board membership changes and other cards are refused. */
export function scopedReportWriter(client, { slug, cardId }) {
  const allowed = String(cardId);
  return {
    comment(text) {
      return this.call(slug, 'planka_create_comment', { cardId: allowed, text });
    },
    async call(callSlug, tool, args) {
      if (
        callSlug !== slug ||
        tool !== 'planka_create_comment' ||
        String(args?.cardId) !== allowed
      ) {
        const err = new Error('report writer scope refused');
        err.reportScope = 'refused';
        throw err;
      }
      return client.call(slug, 'planka_create_comment', {
        cardId: allowed,
        text: args?.text,
      });
    },
  };
}

/**
 * Null when there is no stored scope (a legacy report). A string reason when the
 * stored scope does not cover this report. The caller turns every reason into one refusal.
 */
export function scopeAuthorization(stored) {
  if (!stored) return null;
  return {
    slug: stored.slug,
    cardId: stored.cardId,
    boardId: stored.boardId,
    runId: stored.runId,
    writer: stored.writer,
    revoked: stored.revoked === true,
  };
}

export function reportScopeRefusal(authorization, { slug, cardId, persona, runId }) {
  if (!authorization) return null;
  if (authorization.revoked === true) return 'revoked';
  if (authorization.slug !== slug) return 'tenant';
  if (String(authorization.cardId) !== String(cardId)) return 'card';
  if (authorization.writer !== persona) return 'writer';
  if (runId && authorization.runId && authorization.runId !== runId) return 'run';
  if (!authorization.boardId) return 'board';
  return null;
}

export class ReportScopes {
  constructor({ pool } = {}) {
    if (!pool) throw new Error('report scopes need a pool');
    this.pool = pool;
  }

  async put({ runId, slug, boardId, cardId, writer, requesterSession = null }) {
    const session =
      typeof requesterSession === 'string' && requesterSession ? requesterSession : null;
    await this.pool.query(
      `INSERT INTO runner_report_scope
         (run_id, slug, board_id, card_id, writer, revoked, requester_session)
       VALUES ($1, $2, $3, $4, $5, false, $6)`,
      [runId, slug, String(boardId), String(cardId), writer, session],
    );
  }

  async get(runId) {
    if (!runId) return null;
    const { rows } = await this.pool.query(
      `SELECT run_id AS "runId", slug, board_id AS "boardId", card_id AS "cardId", writer, revoked,
              requester_session AS "requesterSession", created_at AS "createdAt"
       FROM runner_report_scope WHERE run_id = $1`,
      [runId],
    );
    return rows[0] || null;
  }

  async revoke(runId) {
    await this.pool.query(`UPDATE runner_report_scope SET revoked = true WHERE run_id = $1`, [
      runId,
    ]);
  }
}
