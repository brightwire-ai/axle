import { randomUUID } from 'node:crypto';

function key(row) {
  return [row.tenant, row.mailboxId, row.inboundId];
}
const filter = 'tenant = $1 AND mailbox_id = $2 AND inbound_id = $3';

// Expects a node-postgres Pool. All emitters of a conversation share the
// transaction lock. Ownership checks fence stale workers from submitting mail.
export function postgresReplyLedger(pool) {
  return {
    async claim(row, maxDailyReplies = 10) {
      if (!Number.isSafeInteger(maxDailyReplies) || maxDailyReplies < 1)
        throw new Error('Invalid daily cap');
      const conn = await pool.connect();
      try {
        await conn.query('BEGIN');
        await conn.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          JSON.stringify([row.tenant, row.mailboxId, row.conversationId]),
        ]);
        const params = key(row);
        const existing = (
          await conn.query(
            "SELECT *, acquired_at < now() - interval '45 minutes' AS stale FROM outlook_reply_claim WHERE " +
              filter +
              ' FOR UPDATE',
            params,
          )
        ).rows[0];
        let status, owner;
        if (existing && existing.conversation_id !== row.conversationId)
          throw new Error('Stored conversation mismatch');
        if (existing?.phase === 'sending') status = 'pending-reconciliation';
        else if (existing?.phase === 'accepted') status = 'already-accepted';
        else if (existing && !existing.stale) status = 'in-progress';
        else {
          const count = (
            await conn.query(
              `SELECT count(*)::integer AS n FROM outlook_reply_claim
             WHERE tenant = $1 AND mailbox_id = $2 AND inbound_id <> $3 AND conversation_id = $4
             AND acquired_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
              [...params, row.conversationId],
            )
          ).rows[0].n;
          if (count >= maxDailyReplies) status = 'conversation-muted';
          else {
            owner = randomUUID();
            if (existing) {
              await conn.query(
                // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
                'UPDATE outlook_reply_claim SET owner = $4, acquired_at = now() WHERE ' + filter,
                [...params, owner],
              );
            } else {
              await conn.query(
                `INSERT INTO outlook_reply_claim (tenant, mailbox_id, inbound_id, conversation_id, owner, phase)
                 VALUES ($1, $2, $3, $4, $5, 'preparing')`,
                [...params, row.conversationId, owner],
              );
            }
            status = 'claimed';
          }
        }
        await conn.query('COMMIT');
        return { status, owner };
      } catch (error) {
        await conn.query('ROLLBACK');
        throw error;
      } finally {
        conn.release();
      }
    },
    async release(row, owner) {
      await pool.query(
        'DELETE FROM outlook_reply_claim WHERE ' +
          filter +
          " AND owner = $4 AND phase = 'preparing'",
        [...key(row), owner],
      );
    },
    async arm(row, owner, id) {
      const r = await pool.query(
        "UPDATE outlook_reply_claim SET phase = 'sending', draft_id = $5 WHERE " +
          filter +
          " AND owner = $4 AND phase = 'preparing'",
        [...key(row), owner, id],
      );
      return r.rowCount === 1;
    },
    async pending(row) {
      return (
        await pool.query(
          // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
          'SELECT draft_id FROM outlook_reply_claim WHERE ' + filter + " AND phase = 'sending'",
          key(row),
        )
      ).rows[0]?.draft_id;
    },
    async confirm(row, draftId) {
      const r = await pool.query(
        "UPDATE outlook_reply_claim SET phase = 'accepted' WHERE " +
          filter +
          " AND phase = 'sending' AND draft_id = $4",
        [...key(row), draftId],
      );
      return r.rowCount === 1;
    },
    async accept(row, owner) {
      const r = await pool.query(
        "UPDATE outlook_reply_claim SET phase = 'accepted' WHERE " +
          filter +
          " AND owner = $4 AND phase = 'sending'",
        [...key(row), owner],
      );
      if (r.rowCount !== 1) throw new Error('Could not record Exchange acceptance');
    },
    // Drop a sending claim only after Graph has rejected the send and the draft is gone.
    async abort(row, owner, draftId) {
      const r = await pool.query(
        'DELETE FROM outlook_reply_claim WHERE ' +
          filter +
          " AND owner = $4 AND phase = 'sending' AND draft_id = $5",
        [...key(row), owner, draftId],
      );
      return r.rowCount === 1;
    },
  };
}

// Rows left in sending still require Sent Items proof. This only reports them.
export async function stuckOutlookSends(pool, olderThanMinutes = 45) {
  if (!Number.isSafeInteger(olderThanMinutes) || olderThanMinutes < 1 || olderThanMinutes > 10080) {
    throw new Error('Invalid stuck-send window');
  }
  const result = await pool.query(
    `SELECT tenant, inbound_id, acquired_at FROM outlook_reply_claim
     WHERE phase = 'sending' AND acquired_at < now() - make_interval(mins => $1::int)`,
    [olderThanMinutes],
  );
  return result.rows.map((row) => ({
    tenant: row.tenant,
    inboundId: row.inboundId ?? row.inbound_id,
    acquiredAt: row.acquiredAt ?? row.acquired_at,
  }));
}
