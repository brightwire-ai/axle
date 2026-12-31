// EM03a. Only the authenticated inbox receiver can attest an Exchange forwarder.
// Operator-owned bindings stay empty until a spoke sidecar can execute email-turn.
// EMAIL_TURN_CONSUMER=sidecar is that consumer binding. Without it this producer
// stays unregistered, so a missing sidecar cannot fill the serial lane.
import { createHash } from 'node:crypto';
import { HttpError } from './http.js';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isGuid = (value) =>
  typeof value === 'string' && GUID.test(value) && value !== '00000000-0000-0000-0000-000000000000';
const digest = (parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Empty or unset means no consumer. Only the literal sidecar opt-in enables enqueue.
export function emailTurnConsumerBound(raw) {
  if (raw == null || String(raw).trim() === '') return false;
  if (raw === 'sidecar') return true;
  throw new Error('EMAIL_TURN_CONSUMER must be empty or "sidecar"');
}

// Invalid configuration disables intake. Callers keep serving the rest of the API.
export function loadEmailTurnConfig(env = {}) {
  try {
    const bindings = emailTurnBindings(env.EMAIL_TURN_BINDINGS);
    const consumerBound = emailTurnConsumerBound(env.EMAIL_TURN_CONSUMER);
    const active = consumerBound && bindings.size > 0;
    return {
      bindings: active ? bindings : new Map(),
      consumerBound: active,
      receiverBindings: bindings.size,
      error: null,
    };
  } catch (error) {
    const message =
      error instanceof SyntaxError
        ? 'EMAIL_TURN_BINDINGS is not valid JSON'
        : error instanceof Error
          ? error.message
          : 'invalid email-turn configuration';
    return { bindings: new Map(), consumerBound: false, receiverBindings: 0, error: message };
  }
}

export function emailTurnBindings(raw) {
  const bindings = new Map();
  if (!raw) return bindings;
  let config;
  try {
    config = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new SyntaxError('EMAIL_TURN_BINDINGS is not valid JSON');
    throw error;
  }
  if (!isObject(config)) throw new Error('EMAIL_TURN_BINDINGS must be a tenant map');
  const mailboxes = new Set();
  for (const [slug, binding] of Object.entries(config)) {
    if (
      !/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug) ||
      !isObject(binding) ||
      !isGuid(binding.mailboxId) ||
      typeof binding.client !== 'string' ||
      !binding.client.trim() ||
      typeof binding.issuer !== 'string' ||
      !binding.issuer.startsWith('https://') ||
      (binding.requireActivation !== undefined && typeof binding.requireActivation !== 'boolean')
    )
      throw new Error('invalid email-turn receiver binding');
    const mailboxId = binding.mailboxId.toLowerCase();
    if (mailboxes.has(mailboxId)) throw new Error('email-turn mailbox assigned twice');
    mailboxes.add(mailboxId);
    bindings.set(slug, {
      issuer: binding.issuer,
      client: binding.client,
      mailboxId,
      requireActivation: binding.requireActivation === true,
    });
  }
  return bindings;
}

export function registerEmailTurn(
  router,
  { bindings = new Map(), consumerBound = false, tenants, enqueue, checkActivation = null },
) {
  // No consumer binding means no directive. The spoke sidecar does not execute email-turn yet.
  if (!bindings.size || !consumerBound) return;
  router.add(
    'POST',
    '/api/tenants/:slug/email-turn',
    async ({ principal, params: { slug }, body }) => {
      const binding = bindings.get(slug);
      if (
        !binding ||
        principal.kind !== 'service-account' ||
        principal.binding !== 'hub' ||
        principal.client !== binding.client ||
        principal.issuer !== binding.issuer
      ) {
        throw new HttpError(403, 'email receiver credential required');
      }
      if (
        !isObject(body) ||
        Object.keys(body).some(
          (key) =>
            ![
              'inboundId',
              'actor',
              'mailboxId',
              'conversationId',
              'message',
              'timeoutSeconds',
            ].includes(key),
        )
      ) {
        throw new HttpError(400, 'invalid email turn');
      }
      if (!isGuid(body.mailboxId) || body.mailboxId.toLowerCase() !== binding.mailboxId) {
        throw new HttpError(403, 'mailbox does not belong to this route');
      }
      const { inboundId, actor, conversationId, message, timeoutSeconds = 120 } = body;
      if (
        typeof inboundId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,160}$/.test(inboundId) ||
        !isObject(actor) ||
        actor.kind !== 'email-forwarder' ||
        !isGuid(actor.objectId) ||
        Object.keys(actor).some((key) => !['kind', 'objectId'].includes(key)) ||
        typeof conversationId !== 'string' ||
        !conversationId.trim() ||
        Buffer.byteLength(conversationId) > 1024 ||
        typeof message !== 'string' ||
        !message.trim() ||
        Buffer.byteLength(message) > 32768 ||
        !Number.isInteger(timeoutSeconds) ||
        timeoutSeconds < 30 ||
        timeoutSeconds > 600
      ) {
        throw new HttpError(400, 'invalid inbound message identity, actor, content or timeout');
      }
      const tenant = await tenants.mustExist(slug);
      if (tenant.status === 'decommissioned') throw new HttpError(409, 'spoke is decommissioned');
      const objectId = actor.objectId.toLowerCase();
      const mailbox = binding.mailboxId;
      if (typeof checkActivation === 'function') {
        await checkActivation(slug, mailbox, binding);
      }
      // Include the actor so a new participant cannot inherit another person's stored agent context.
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const sessionKey = 'email:' + slug + ':' + digest([slug, mailbox, conversationId, objectId]);
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const directiveId = 'email-' + digest([slug, mailbox, inboundId]);
      const turn = {
        inboundId,
        actor: { kind: 'email-forwarder', objectId },
        sessionKey,
        agent: 'main',
        deliver: false,
        message,
        timeoutSeconds,
      };
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      const result = await enqueue(slug, directiveId, turn, 'service-account:' + principal.client);
      return {
        status: result.created ? 202 : 200,
        body: { id: directiveId, status: result.status },
      };
    },
  );
}

// The directives sweeper dispatches queued serial-lane rows even if this process
// exits before returning 202. Replays select the original row, including a terminal failure.
export async function enqueueEmailTurn(pool, audit, slug, id, turn, requester) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const params = JSON.stringify(turn);
    const inserted = await client.query(
      `INSERT INTO directives (id, slug, type, reason, ticket, params, requester, status, lane)
       VALUES ($1,$2,'email-turn','verified internal email','',$3::jsonb,$4,'queued','serial')
       ON CONFLICT (id) DO NOTHING RETURNING status`,
      [id, slug, params, requester],
    );
    let result;
    if (inserted.rows.length) {
      await audit.append(
        {
          slug,
          event: 'directive.created',
          actor: requester,
          subject: id,
          data: { type: 'email-turn' },
        },
        client,
      );
      result = { created: true, status: inserted.rows[0].status };
    } else {
      const existing = await client.query(
        `SELECT status FROM directives WHERE id=$1 AND slug=$2 AND type='email-turn' AND params=$3::jsonb`,
        [id, slug, params],
      );
      if (!existing.rows.length)
        throw new HttpError(409, 'inbound record conflicts with original turn');
      result = { created: false, status: existing.rows[0].status };
    }
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
