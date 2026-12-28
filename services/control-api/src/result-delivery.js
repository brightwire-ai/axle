// ADR-019: one opt-in RESULT turn per card-dispatched run.
//
// Off unless RESULT_DELIVERY is the string "true" (chart controlApi.resultDelivery).
// The control API writes result.delivery-issued before it issues the directive.
// The sidecar writes result.delivered before the chat post, or result.delivery-refused
// when the gateway session is gone. A run with no recorded session, a run past the
// 24-hour window, and a run whose post was already made are refused here, with the
// audit row naming the run, the card, and the reason. A session that already has a
// turn in flight is deferred and retried inside the window.

export const RESULT_RULE = 'RESULT';
export const RESULT_ISSUED = 'result.delivery-issued';
export const RESULT_DELIVERED = 'result.delivered';
export const RESULT_REFUSED = 'result.delivery-refused';
export const RESULT_WINDOW_MS = 24 * 60 * 60 * 1000;

export const REFUSAL_NO_SESSION = 'no-session';
export const REFUSAL_SESSION_GONE = 'session-gone';
export const REFUSAL_WINDOW = 'window';
export const REFUSAL_ALREADY_MADE = 'already-made';

const SESSION_KEY_RE = /^agent:([a-z0-9][a-z0-9-]{0,40})(?::[A-Za-z0-9._@+-]{1,120}){1,8}$/;
const MAX_SESSION_KEY = 200;

/** True only for an explicit opt-in. Missing, empty, and any other value stay off. */
export function resultDeliveryEnabled(env = process.env) {
  const raw = env && typeof env === 'object' ? env.RESULT_DELIVERY : env;
  return (
    String(raw ?? '')
      .trim()
      .toLowerCase() === 'true'
  );
}

/**
 * A requester session key in the granted persona's namespace, or ''.
 * Anything else is not a session this path may post into.
 */
export function requesterSessionKey(raw, persona) {
  if (typeof raw !== 'string') return '';
  const key = raw.trim();
  const who = String(persona || '')
    .trim()
    .toLowerCase();
  if (!who || key.length > MAX_SESSION_KEY) return '';
  const match = SESSION_KEY_RE.exec(key);
  if (!match || match[1] !== who) return '';
  return key;
}

/**
 * Session key carried on the plugin turn binding, or ''.
 * The binding is `v1;...;session=agent:<persona>:...`. A binding with no
 * session field, or a session for another persona, stores nothing.
 */
export function requesterSessionFromTurn(header, persona) {
  if (typeof header !== 'string' || header.length > 600 || !header.startsWith('v1;')) return '';
  const match = /(?:^|;)session=([^;]*)/.exec(header);
  if (!match) return '';
  return requesterSessionKey(match[1], persona);
}

/** True when `now` is at most `windowMs` after dispatch. A missing time is closed. */
export function withinResultWindow(dispatchedAt, now, windowMs = RESULT_WINDOW_MS) {
  const at =
    dispatchedAt instanceof Date ? dispatchedAt.getTime() : Date.parse(String(dispatchedAt ?? ''));
  if (!Number.isFinite(at) || !Number.isFinite(now)) return false;
  return now - at >= 0 && now - at <= windowMs;
}

export class ResultDeliveries {
  constructor({ pool } = {}) {
    if (!pool) throw new Error('result deliveries need a pool');
    this.pool = pool;
  }

  async get(runId) {
    if (!runId) return null;
    const { rows } = await this.pool.query(
      `SELECT run_id AS "runId", slug, card_id AS "cardId",
              requester_session AS "requesterSession", status, reason,
              dispatched_at AS "dispatchedAt", state, reply
       FROM result_deliveries WHERE run_id = $1`,
      [String(runId)],
    );
    return rows[0] || null;
  }

  async listDeferred() {
    const { rows } = await this.pool.query(
      `SELECT run_id AS "runId", slug, card_id AS "cardId",
              requester_session AS "requesterSession", status, reason,
              dispatched_at AS "dispatchedAt", state, reply
       FROM result_deliveries WHERE status = 'deferred'`,
    );
    return rows;
  }

  async save(row) {
    const id = String(row.runId || '');
    if (!id) return null;
    const { rows } = await this.pool.query(
      `INSERT INTO result_deliveries
         (run_id, slug, card_id, requester_session, status, reason, dispatched_at, state, reply, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
       ON CONFLICT (run_id) DO UPDATE SET
         status = EXCLUDED.status,
         reason = EXCLUDED.reason,
         requester_session = CASE
           WHEN EXCLUDED.requester_session <> '' THEN EXCLUDED.requester_session
           ELSE result_deliveries.requester_session END,
         dispatched_at = COALESCE(result_deliveries.dispatched_at, EXCLUDED.dispatched_at),
         state = CASE WHEN EXCLUDED.state <> '' THEN EXCLUDED.state ELSE result_deliveries.state END,
         reply = CASE WHEN EXCLUDED.reply <> '' THEN EXCLUDED.reply ELSE result_deliveries.reply END,
         updated_at = now()
       RETURNING run_id AS "runId", status, reason`,
      [
        id,
        String(row.slug || ''),
        String(row.cardId || ''),
        String(row.requesterSession || ''),
        String(row.status || ''),
        String(row.reason || ''),
        row.dispatchedAt ? new Date(row.dispatchedAt) : null,
        String(row.state || ''),
        String(row.reply || '').slice(0, 1500),
      ],
    );
    return rows[0] || null;
  }
}

function refusalRecord({ slug, runId, cardId, requesterSession, reason }) {
  return {
    slug,
    event: RESULT_REFUSED,
    actor: 'control-api',
    subject: runId,
    data: {
      runId,
      cardId,
      requesterSession: requesterSession || null,
      reason,
    },
  };
}

/**
 * Issue at most one RESULT directive for a card-dispatched run.
 * A refusal audit is written when nothing is posted for no-session, window,
 * or already-made. `result.delivery-issued` is written before `post`.
 * `inFlight` defers without a refusal and without a post.
 */
export async function deliverResultTurn({ enabled, run, audit, post, ledger, now = Date.now() }) {
  if (enabled !== true) return { posted: false, reason: 'disabled' };
  const runId = typeof run?.id === 'string' ? run.id.trim() : '';
  const cardId = run?.cardId == null ? '' : String(run.cardId).trim();
  const slug = typeof run?.slug === 'string' ? run.slug : '';
  const session = requesterSessionKey(run?.requesterSession, run?.agent);
  if (typeof ledger?.get !== 'function' || typeof ledger?.save !== 'function') {
    throw new Error('result delivery needs a ledger');
  }
  if (typeof audit?.append !== 'function') throw new Error('result delivery needs an audit');

  const refuse = async (reason, requesterSession = session) => {
    await audit.append(refusalRecord({ slug, runId, cardId, requesterSession, reason }));
    if (runId) {
      await ledger.save({
        runId,
        slug,
        cardId,
        requesterSession: requesterSession || '',
        status: 'refused',
        reason,
        dispatchedAt: run?.dispatchedAt || null,
        state: typeof run?.state === 'string' ? run.state : '',
        reply: typeof run?.reply === 'string' ? run.reply : '',
      });
    }
    return { posted: false, refused: true, reason };
  };

  if (!runId || !cardId || !session) return refuse(REFUSAL_NO_SESSION, session);

  const prior = await ledger.get(runId);
  if (prior?.status === 'delivered') return refuse(REFUSAL_ALREADY_MADE);
  if (prior?.status === 'refused') {
    return { posted: false, refused: true, reason: prior.reason || REFUSAL_ALREADY_MADE };
  }
  if (prior?.status === 'issued') return { posted: false, reason: 'issued' };

  const dispatchedAt = run?.dispatchedAt ?? prior?.dispatchedAt;
  if (!withinResultWindow(dispatchedAt, now)) return refuse(REFUSAL_WINDOW);

  const stored = {
    runId,
    slug,
    cardId,
    requesterSession: session,
    dispatchedAt,
    state: typeof run?.state === 'string' ? run.state : prior?.state || '',
    reply: typeof run?.reply === 'string' ? run.reply : prior?.reply || '',
  };
  if (run?.inFlight === true) {
    await ledger.save({ ...stored, status: 'deferred', reason: 'in-flight' });
    return { posted: false, deferred: true, reason: 'in-flight' };
  }

  await ledger.save({ ...stored, status: 'issued', reason: '' });
  await audit.append({
    slug,
    event: RESULT_ISSUED,
    actor: 'control-api',
    subject: runId,
    data: { runId, cardId, requesterSession: session },
  });
  if (typeof post !== 'function') throw new Error('result delivery needs a post');
  await post({
    rule: RESULT_RULE,
    runId,
    slug,
    cardId,
    agent: session.split(':')[1],
    sessionKey: session,
    state: stored.state,
    reply: stored.reply,
  });
  return { posted: true, issued: true, sessionKey: session };
}
