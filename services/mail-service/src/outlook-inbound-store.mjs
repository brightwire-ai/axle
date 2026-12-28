import { reviewDigest } from './outlook-reply.mjs';

const filter = 'tenant = $1 AND mailbox_id = $2 AND inbound_id = $3';

function positiveCap(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid intake rate limit');
  return value;
}

function receiverEnvelope(binding, row) {
  if (
    row.tenant !== binding.slug ||
    row.tenantId !== binding.tenantId ||
    row.mailboxId !== binding.mailboxId ||
    !/^[a-f0-9]{64}$/.test(row.inboundId) ||
    typeof row.actor !== 'string' ||
    !row.actor ||
    typeof row.messageId !== 'string' ||
    !row.messageId ||
    typeof row.conversationId !== 'string' ||
    !row.conversationId ||
    typeof row.from !== 'string' ||
    !Array.isArray(row.to) ||
    !Array.isArray(row.cc) ||
    typeof row.message !== 'string' ||
    Buffer.byteLength(row.message) > 32768
  )
    throw Object.assign(new Error('Invalid verified inbound envelope'), {
      code: 'AXLE_INBOUND_INVALID',
    });
  const fields = [
    'tenant',
    'tenantId',
    'mailboxId',
    'inboundId',
    'conversationId',
    'messageId',
    'actor',
    'from',
    'to',
    'cc',
    'message',
  ];
  return Object.fromEntries(fields.map((k) => [k, row[k]]));
}

// Pass each port only to its authenticated service route. Never accept context,
// envelope or review decisions from model tool arguments. SQL parameters bind
// reads/writes to the server-selected spoke and mailbox.
export function postgresOutlookRecords(pool, { audit } = {}) {
  async function load(tenant, mailboxId, id) {
    // biome-ignore-start lint/style/useTemplate: concatenation keeps the existing conversion order
    return (
      await pool.query('SELECT envelope,review FROM outlook_inbound WHERE ' + filter, [
        tenant,
        mailboxId,
        id,
      ])
    ).rows[0];
    // biome-ignore-end lint/style/useTemplate: concatenation keeps the existing conversion order
  }
  return {
    receiver: {
      async read(binding, id) {
        const stored = await load(binding.slug, binding.mailboxId, id);
        if (!stored) return null;
        if (stored.envelope.tenantId !== binding.tenantId)
          throw new Error('Directory binding changed');
        return stored.envelope;
      },
      async accept(binding, row) {
        const envelope = receiverEnvelope(binding, row);
        const conn = await pool.connect();
        try {
          await conn.query('BEGIN');
          await conn.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 1))', [binding.slug]);
          const key = [binding.slug, binding.mailboxId, row.inboundId];
          const existing =
            // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
            (await conn.query('SELECT envelope FROM outlook_inbound WHERE ' + filter, key)).rows[0];
          if (existing) {
            if (
              existing.envelope.messageId !== row.messageId ||
              existing.envelope.tenantId !== binding.tenantId
            ) {
              throw Object.assign(new Error('Immutable inbound identity mismatch'), {
                code: 'AXLE_INBOUND_CONFLICT',
              });
            }
            await conn.query('COMMIT');
            return existing.envelope;
          }
          const counts = (
            await conn.query(
              `SELECT count(*)::int AS spoke, count(*) FILTER (WHERE actor = $2)::int AS sender
             FROM outlook_inbound WHERE tenant = $1 AND received_at >= now() - interval '1 hour'`,
              [binding.slug, row.actor],
            )
          ).rows[0];
          if (
            counts.spoke >= positiveCap(binding.maxTenantPerHour ?? 200) ||
            counts.sender >= positiveCap(binding.maxSenderPerHour ?? 20)
          )
            throw Object.assign(new Error('Inbound rate limit exceeded'), {
              code: 'AXLE_INBOUND_LIMIT',
            });
          await conn.query(
            `INSERT INTO outlook_inbound (tenant,mailbox_id,inbound_id,directory_id,provider_id,actor,envelope)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [...key, binding.tenantId, row.messageId, row.actor, JSON.stringify(envelope)],
          );
          await conn.query('COMMIT');
          return envelope;
        } catch (error) {
          await conn.query('ROLLBACK');
          throw error;
        } finally {
          conn.release();
        }
      },
    },
    reviewer: {
      // Call only following a successful authenticated review disposition.
      async approve(context, binding, id, text) {
        if (
          context?.channel !== 'email' ||
          context.persona !== 'reviewer' ||
          !context.actor ||
          context.tenant !== binding.tenant ||
          context.inboundId !== id ||
          !binding.enabled
        ) {
          throw new Error('Verified reviewer email turn required');
        }
        const stored = await load(binding.tenant, binding.mailboxId, id);
        if (
          !stored ||
          stored.envelope.actor !== context.actor ||
          stored.envelope.tenantId !== binding.tenantId ||
          stored.envelope.conversationId !== context.conversationId
        )
          throw new Error('Review turn mismatch');
        const prior = stored.review && typeof stored.review === 'object' ? stored.review : null;
        const at = new Date().toISOString();
        const digest = reviewDigest(stored.envelope, binding, text);
        const review = {
          decision: 'approved',
          reviewer: context.persona,
          actor: context.actor,
          at,
          digest,
        };
        if (prior?.digest && prior.digest !== digest) {
          review.editedFrom = {
            digest: prior.digest,
            reviewer: prior.reviewer,
            actor: prior.actor,
            at: prior.at,
          };
        }
        // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
        await pool.query('UPDATE outlook_inbound SET review = $4 WHERE ' + filter, [
          binding.tenant,
          binding.mailboxId,
          id,
          JSON.stringify(review),
        ]);
        if (audit)
          await audit({
            event: review.editedFrom
              ? 'outlook.inbound.review.edited'
              : 'outlook.inbound.review.approved',
            tenant: binding.tenant,
            mailboxId: binding.mailboxId,
            inboundId: id,
            reviewer: context.persona,
            actor: context.actor,
            at,
            digest,
            priorDigest: review.editedFrom?.digest ?? null,
          });
      },
    },
    governed: {
      async readInbound(tenant, mailboxId, id) {
        const stored = await load(tenant, mailboxId, id);
        return stored ? { ...stored.envelope, review: stored.review } : null;
      },
    },
  };
}
