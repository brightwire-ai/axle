// AX2 row-scoped restricted assistant sessions (PRD hub-admin-assistant-kit sections 6.2 and 9.6).
//
// Only the poller holding the active claim on a mention_queue row (authenticated as kind `assistant`,
// tier `poller`) may mint a row-scoped Ed25519 JWT via POST /api/hub/work/:rowId/session.
// Each minted `jti` is stored in Postgres `assistant_row_sessions` (or in memory for unit tests),
// verified on every request, revoked immediately when the row becomes `handled`/released/reassigned,
// and metered against the per-run write cap (default 10).

import {
  assistantSessionAudience,
  DEFAULT_ASSISTANT_WRITE_CAP,
  isPollerAssistantPrincipal,
  isRestrictedAssistantPrincipal,
  looksLikeAssistantSessionJwt,
  verifyAssistantRowJwt,
} from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import { log } from './log.js';

const CARD_URL_RE = /\/cards\/(\d{1,32})\b/;

/** Extract the bound Planka card id for a queue row (explicit event cardId, or first card URL in text). */
export function boundCardIdForRow(row) {
  if (!row) return null;
  if (row.caps?.cardId != null && String(row.caps.cardId).trim()) {
    return String(row.caps.cardId).trim();
  }
  const text =
    typeof row.text === 'string' ? row.text : typeof row.body === 'string' ? row.body : '';
  const match = CARD_URL_RE.exec(text);
  return match ? match[1] : null;
}

/** Extract the bound initiating thread id for a queue row. */
export function boundThreadIdForRow(row) {
  if (!row) return null;
  const root = String(row.rootId || row.root_id || '').trim();
  if (root) return root;
  const post = String(row.postId || row.post_id || '').trim();
  return post || null;
}

export class AssistantSessions {
  constructor({
    signer = null,
    pool = null,
    hubId = 'hub',
    writeCap = DEFAULT_ASSISTANT_WRITE_CAP,
    audit = null,
    slug = 'hub',
    now = Date.now,
    lookupRow = null,
  } = {}) {
    this.signer = signer;
    this.pool = pool;
    this.hubId =
      String(hubId || 'hub')
        .trim()
        .toLowerCase() || 'hub';
    this.audience = assistantSessionAudience(this.hubId);
    const cap = Number(writeCap);
    this.writeCap = Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_ASSISTANT_WRITE_CAP;
    this.audit = audit;
    this.slug = slug || 'hub';
    this.now = now;
    this.lookupRow = typeof lookupRow === 'function' ? lookupRow : null;
    // In-memory store when pool is not passed (unit tests).
    this.records = new Map();
  }

  /** Public Ed25519 JWKS for mcp-axle offline verification. */
  jwks() {
    return { keys: this.signer ? [this.signer.publicJwk()] : [] };
  }

  async recordAudit(principal, event, subject, data = {}) {
    if (!this.audit) return;
    try {
      await this.audit.append({
        slug: this.slug,
        event,
        actor: actorOf(principal),
        subject: String(subject || ''),
        data,
      });
    } catch (err) {
      log.warn('assistant session audit failed', { event, error: err.message });
    }
  }

  /**
   * Mint a row-scoped restricted session JWT for an active claimed row.
   * Caller must already have been verified as holding the active claim on `row`.
   */
  async mintForClaim(
    principal,
    { row, responder = null, claimExpiresAtMs = null, ttlSeconds = 900 } = {},
  ) {
    if (!isPollerAssistantPrincipal(principal)) {
      throw new HttpError(403, 'assistant poller principal required');
    }
    if (!this.signer) {
      throw new HttpError(503, 'assistant session signer is not configured');
    }
    if (!row?.id) {
      throw new HttpError(404, 'work row not found');
    }
    const threadId = boundThreadIdForRow(row);
    const cardId = boundCardIdForRow(row);
    const activeResponder = responder || row.responder || null;
    let minted;
    try {
      minted = this.signer.mintAssistantRow({
        client: principal.client,
        hubId: this.hubId,
        rowId: row.id,
        threadId,
        cardId,
        responder: activeResponder,
        ttlSeconds,
        maxExpiresAtMs: claimExpiresAtMs,
      });
    } catch (err) {
      throw new HttpError(409, err.message);
    }

    const record = {
      jti: minted.jti,
      rowId: row.id,
      clientId: principal.client,
      tier: 'restricted',
      threadId,
      cardId,
      responder: activeResponder,
      writesUsed: 0,
      writeCap: this.writeCap,
      expiresAt: minted.expiresAt,
      revokedAt: null,
      revokeReason: null,
    };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO assistant_row_sessions
           (jti, row_id, client_id, tier, thread_id, card_id, responder, writes_used, write_cap, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9)`,
        [
          record.jti,
          record.rowId,
          record.clientId,
          record.tier,
          record.threadId,
          record.cardId,
          record.responder,
          record.writeCap,
          record.expiresAt,
        ],
      );
    } else {
      this.records.set(record.jti, record);
    }

    await this.recordAudit(principal, 'assistant.session.minted', row.id, {
      jti: record.jti,
      rowId: record.rowId,
      threadId: record.threadId,
      cardId: record.cardId,
      responder: record.responder,
      expiresAt: record.expiresAt,
      writeCap: record.writeCap,
    });

    return {
      token: minted.token,
      jti: minted.jti,
      audience: minted.audience,
      tier: 'restricted',
      row: row.id,
      thread: threadId,
      card: cardId,
      responder: activeResponder,
      expiresAt: minted.expiresAt,
      issuedAt: minted.issuedAt,
      writeCap: record.writeCap,
    };
  }

  async #getRecord(jti) {
    if (this.pool) {
      const res = await this.pool.query(
        `SELECT jti, row_id, client_id, tier, thread_id, card_id, responder,
                writes_used, write_cap, expires_at, revoked_at, revoke_reason
           FROM assistant_row_sessions
          WHERE jti = $1`,
        [jti],
      );
      const r = res.rows[0];
      if (!r) return null;
      return {
        jti: r.jti,
        rowId: r.row_id,
        clientId: r.client_id,
        tier: r.tier,
        threadId: r.thread_id || null,
        cardId: r.card_id || null,
        responder: r.responder || null,
        writesUsed: Number(r.writes_used) || 0,
        writeCap: Number(r.write_cap) || this.writeCap,
        expiresAt: r.expires_at instanceof Date ? r.expires_at.toISOString() : String(r.expires_at),
        revokedAt: r.revoked_at
          ? r.revoked_at instanceof Date
            ? r.revoked_at.toISOString()
            : String(r.revoked_at)
          : null,
        revokeReason: r.revoke_reason || null,
      };
    }
    return this.records.get(jti) || null;
  }

  /**
   * Verify a bearer token if it carries the assistant row-session issuer/audience.
   * Returns `null` for non-assistant JWTs so OIDC verification runs normally.
   * Throws HttpError(401) for any invalid, expired, unknown, or revoked row token.
   */
  async verify(token) {
    if (!looksLikeAssistantSessionJwt(token)) return null;
    if (!this.signer) {
      throw new HttpError(401, 'invalid token: assistant session signer unavailable');
    }
    let verified;
    try {
      verified = await verifyAssistantRowJwt(token, {
        getKey: (kid) => (!kid || kid === this.signer.kid ? this.signer.publicKey : null),
        expectedAudience: this.audience,
        now: this.now,
      });
    } catch (err) {
      throw new HttpError(401, err.message);
    }

    const { claims, principal } = verified;
    const record = await this.#getRecord(claims.jti);
    if (!record) {
      throw new HttpError(401, 'invalid token: unknown assistant session');
    }
    if (record.revokedAt) {
      throw new HttpError(401, 'invalid token: assistant session revoked');
    }
    if (record.rowId !== claims.row || record.clientId !== principal.client) {
      throw new HttpError(401, 'invalid token: assistant session mismatch');
    }
    if (Date.parse(record.expiresAt) <= this.now()) {
      throw new HttpError(401, 'invalid token: assistant session expired');
    }
    // Defense in depth: if the backing row is no longer actively claimed (or an un-acked wake expired), auto-revoke.
    if (this.lookupRow) {
      const row = await this.lookupRow(record.rowId);
      const wakeExpired =
        row?.status === 'waking' &&
        row.wakingUntil &&
        Number.isFinite(Date.parse(row.wakingUntil)) &&
        Date.parse(row.wakingUntil) <= this.now();
      if (!row || (row.status !== 'acked' && row.status !== 'waking') || wakeExpired) {
        const reason = !row ? 'row_missing' : wakeExpired ? 'wake_expired' : `row_${row.status}`;
        await this.revokeForRow(record.rowId, reason);
        throw new HttpError(401, 'invalid token: assistant session revoked');
      }
    }
    return principal;
  }

  /** Revoke all active row-scoped session tokens for `rowId`. */
  async revokeForRow(rowId, reason = 'row_closed') {
    if (!rowId) return 0;
    const nowIso = new Date(this.now()).toISOString();
    if (this.pool) {
      const res = await this.pool.query(
        `UPDATE assistant_row_sessions
            SET revoked_at = $2, revoke_reason = $3
          WHERE row_id = $1 AND revoked_at IS NULL`,
        [String(rowId), nowIso, String(reason).slice(0, 120)],
      );
      return res.rowCount || 0;
    }
    let count = 0;
    for (const rec of this.records.values()) {
      if (rec.rowId === String(rowId) && !rec.revokedAt) {
        rec.revokedAt = nowIso;
        rec.revokeReason = String(reason).slice(0, 120);
        count += 1;
      }
    }
    return count;
  }

  /**
   * Atomically consume one write from the restricted session's per-run cap (PRD section 6.2).
   * No-op for non-restricted principals. Throws 429 when over cap, 401 if revoked.
   */
  async consumeWrite(principal, tool = '') {
    if (!isRestrictedAssistantPrincipal(principal)) return;
    const jti = principal.jti;
    if (!jti) throw new HttpError(401, 'invalid token: assistant session jti missing');
    if (this.pool) {
      const res = await this.pool.query(
        `UPDATE assistant_row_sessions
            SET writes_used = writes_used + 1
          WHERE jti = $1 AND revoked_at IS NULL AND writes_used < write_cap
      RETURNING writes_used, write_cap`,
        [jti],
      );
      if (res.rowCount > 0) return;
      const cur = await this.#getRecord(jti);
      if (!cur || cur.revokedAt)
        throw new HttpError(401, 'invalid token: assistant session revoked');
      await this.recordAudit(
        principal,
        'assistant.session.rate_limited',
        principal.session?.rowId,
        {
          jti,
          tool,
          writesUsed: cur.writesUsed,
          writeCap: cur.writeCap,
        },
      );
      throw new HttpError(
        429,
        `assistant session write cap reached (${cur.writeCap} writes per run)`,
      );
    }
    const rec = this.records.get(jti);
    if (!rec || rec.revokedAt) throw new HttpError(401, 'invalid token: assistant session revoked');
    if (rec.writesUsed >= rec.writeCap) {
      await this.recordAudit(
        principal,
        'assistant.session.rate_limited',
        principal.session?.rowId,
        {
          jti,
          tool,
          writesUsed: rec.writesUsed,
          writeCap: rec.writeCap,
        },
      );
      throw new HttpError(
        429,
        `assistant session write cap reached (${rec.writeCap} writes per run)`,
      );
    }
    rec.writesUsed += 1;
  }
}
