import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../http.js';
import { claimWindowMs, MentionQueue } from '../mention-queue.js';
import { configuredAdapters, registerTurnContext } from './adapters.js';
import { availability } from './availability.js';
import { buildEnvelope, humanActor, sanitizeSessionNotices } from './envelope.js';
import { DEFAULT_TURN_LIMITS, TurnLimits } from './limits.js';
import { buildAssistantStatus } from './status.js';

export { buildEnvelope };

const hash = (value) => createHash('sha256').update(value).digest('hex');
const shared = new WeakMap();
const DOOR_RE = /^[a-z][a-z0-9-]{0,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function iso(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function envelopeConversationId(raw) {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed?.conversationId === 'string' ? parsed.conversationId : null;
    } catch {
      return null;
    }
  }
  return typeof raw.conversationId === 'string' ? raw.conversationId : null;
}

// The same transaction encloses the existing enqueue, quota, and handle hash.
export class TurnStore {
  constructor({ queue, pool = queue.pool }) {
    this.queue = queue;
    this.pool = pool;
    if (!shared.has(queue))
      shared.set(queue, { tail: Promise.resolve(), daily: new Map(), limits: new TurnLimits() });
    this.shared = shared.get(queue);
  }

  async transaction(fn, onCommit = () => {}) {
    const previous = this.shared.tail;
    let release;
    this.shared.tail = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    let client;
    const snapshot = !this.pool ? structuredClone(this.queue.rows) : null;
    const daily = !this.pool ? new Map(this.shared.daily) : null;
    try {
      if (!this.pool) {
        const result = await fn(this);
        onCommit(result);
        return result;
      }
      client = await this.pool.connect();
      await client.query('BEGIN');
      // All create instances agree on one lock, including retries by different users.
      await client.query('SELECT pg_advisory_xact_lock(72411902)');
      const tx = new TurnStore({
        queue: new MentionQueue({
          pool: client,
          maxPending: this.queue.maxPending,
          retentionHours: this.queue.retentionHours,
        }),
        pool: client,
      });
      const result = await fn(tx);
      await client.query('COMMIT');
      onCommit(result);
      return result;
    } catch (err) {
      if (client) await client.query('ROLLBACK');
      else if (snapshot) {
        this.queue.rows = snapshot;
        this.shared.daily = daily;
      }
      throw err;
    } finally {
      client?.release();
      release();
    }
  }

  async find(postId) {
    if (!this.pool) return this.queue.rows.get(postId) || null;
    const result = await this.pool.query(
      `SELECT id, post_id AS "postId", user_id AS "userId", user_name AS "userName",
              status, responder, turn_handle_hash AS "handleHash"
         FROM mention_queue WHERE kind = 'turn' AND post_id = $1`,
      [postId],
    );
    return result.rows[0] || null;
  }

  async byId(id) {
    if (!this.pool)
      return (
        [...this.queue.rows.values()].find((row) => row.kind === 'turn' && row.id === id) || null
      );
    const result = await this.pool.query(
      `SELECT id, status, responder, turn_handle_hash AS "handleHash",
              door, reply_body AS "replyBody", reply_state AS "replyState",
              closed_reason AS "closedReason", caps
         FROM mention_queue WHERE kind = 'turn' AND id = $1`,
      [id],
    );
    return result.rows[0] || null;
  }

  async collectReply(id, handleHash) {
    if (!this.pool) {
      const row = [...this.queue.rows.values()].find((r) => r.kind === 'turn' && r.id === id);
      if (!row || row.handleHash !== handleHash) return null;
      if (row.replyState !== 'stored' || row.replyBody == null) return null;
      const replyBody = row.replyBody;
      const sessionNotices = sanitizeSessionNotices(row.caps?.sessionNotices);
      row.replyBody = null;
      row.replyState = 'collected';
      row.handleHash = null;
      if (row.caps && typeof row.caps === 'object') {
        const {
          progress: _dropped,
          progressSeq: _ps,
          lastProgressAt: _lpa,
          progressUpdates: _pu,
          turnSession: _ts,
          sessionNotices: _sn,
          ...rest
        } = row.caps;
        row.caps = Object.keys(rest).length ? rest : null;
      }
      return {
        id: row.id,
        status: row.status,
        responder: row.responder || null,
        door: row.door || null,
        closedReason: row.closedReason || null,
        replyBody,
        ...(sessionNotices.length ? { sessionNotices } : {}),
      };
    }
    const result = await this.pool.query(
      `WITH target AS (
         SELECT id, reply_body, caps
           FROM mention_queue
          WHERE kind = 'turn'
            AND id = $1
            AND turn_handle_hash = $2
            AND reply_state = 'stored'
            AND reply_body IS NOT NULL
          FOR UPDATE
       ), updated AS (
         UPDATE mention_queue m
            SET reply_body = NULL,
                reply_state = 'collected',
                turn_handle_hash = NULL,
                caps = CASE WHEN m.caps IS NULL THEN NULL ELSE NULLIF(m.caps - 'progress' - 'progressSeq' - 'lastProgressAt' - 'progressUpdates' - 'turnSession' - 'sessionNotices', '{}'::jsonb) END
           FROM target
          WHERE m.id = target.id
         RETURNING m.id, m.status, m.responder, m.door, m.closed_reason AS "closedReason"
       )
       SELECT u.id, u.status, u.responder, u.door, u."closedReason", t.reply_body AS "replyBody", t.caps
         FROM updated u
         JOIN target t ON u.id = t.id`,
      [id, handleHash],
    );
    const collected = result.rows[0] || null;
    if (!collected) return null;
    const sessionNotices = sanitizeSessionNotices(collected.caps?.sessionNotices);
    const { caps: _droppedCaps, ...clean } = collected;
    return {
      ...clean,
      ...(sessionNotices.length ? { sessionNotices } : {}),
    };
  }

  async collectUndelivered({ door, userId, userName, excludePostId }) {
    if (!this.pool) {
      const email = String(userName || '').toLowerCase();
      const matched = [...this.queue.rows.values()]
        .filter(
          (row) =>
            row.kind === 'turn' &&
            row.door === door &&
            row.userId === userId &&
            String(row.userName || '').toLowerCase() === email &&
            row.replyState === 'stored' &&
            row.replyBody != null &&
            row.postId !== excludePostId,
        )
        .sort(
          (a, b) =>
            String(a.createdAt || a.receivedAt || '').localeCompare(
              String(b.createdAt || b.receivedAt || ''),
            ) || String(a.id || '').localeCompare(String(b.id || '')),
        );
      return matched.map((row) => {
        const reply = row.replyBody;
        row.replyBody = null;
        row.replyState = 'undelivered';
        row.handleHash = null;
        return {
          turnId: row.id,
          conversationId: envelopeConversationId(row.envelope),
          askedAt: iso(row.createdAt || row.receivedAt),
          responder: row.responder || null,
          reply,
          ...(row.closedReason ? { closedReason: row.closedReason } : {}),
        };
      });
    }
    const result = await this.pool.query(
      `WITH target AS (
         SELECT id, reply_body, envelope, created_at, received_at, responder, closed_reason
           FROM mention_queue
          WHERE kind = 'turn'
            AND door = $1
            AND user_id = $2
            AND lower(user_name) = lower($3)
            AND reply_state = 'stored'
            AND reply_body IS NOT NULL
            AND post_id <> $4
          ORDER BY COALESCE(created_at, received_at) ASC, id ASC
          FOR UPDATE
       ), updated AS (
         UPDATE mention_queue m
            SET reply_body = NULL,
                reply_state = 'undelivered',
                turn_handle_hash = NULL
           FROM target
          WHERE m.id = target.id
         RETURNING m.id
       )
       SELECT t.id, t.reply_body AS "replyBody", t.envelope,
              t.created_at AS "createdAt", t.received_at AS "receivedAt",
              t.responder, t.closed_reason AS "closedReason"
         FROM target t
         JOIN updated u ON u.id = t.id
        ORDER BY COALESCE(t.created_at, t.received_at) ASC, t.id ASC`,
      [door, userId, userName, excludePostId],
    );
    return result.rows.map((row) => ({
      turnId: row.id,
      conversationId: envelopeConversationId(row.envelope),
      askedAt: iso(row.createdAt || row.receivedAt),
      responder: row.responder || null,
      reply: row.replyBody,
      ...(row.closedReason ? { closedReason: row.closedReason } : {}),
    }));
  }

  async setHandle(postId, handleHash) {
    if (!this.pool) this.queue.rows.get(postId).handleHash = handleHash;
    else
      await this.pool.query('UPDATE mention_queue SET turn_handle_hash = $2 WHERE post_id = $1', [
        postId,
        handleHash,
      ]);
  }

  async dailyCount(key, day) {
    if (!this.pool) return this.shared.daily.get(`${day}:${key}`) || 0;
    const result = await this.pool.query(
      'SELECT count FROM assistant_rate WHERE scope = $1 AND key = $2 AND window_start = $3',
      ['turns.daily', key, `${day}T00:00:00.000Z`],
    );
    return Number(result.rows[0]?.count || 0);
  }

  async incrementDaily(key, day) {
    if (!this.pool) this.shared.daily.set(`${day}:${key}`, (await this.dailyCount(key, day)) + 1);
    else
      await this.pool.query(
        `INSERT INTO assistant_rate (scope, key, window_start, count) VALUES ($1, $2, $3, 1)
       ON CONFLICT (scope, key, window_start) DO UPDATE SET count = assistant_rate.count + 1`,
        ['turns.daily', key, `${day}T00:00:00.000Z`],
      );
  }

  async healthMap() {
    return this.queue.healthMap();
  }

  async openClaims(now, timeout) {
    const rows = this.pool
      ? (
          await this.pool.query(
            `SELECT responder, status, acked_at AS "ackedAt", waking_until AS "wakingUntil", caps
             FROM mention_queue WHERE status IN ('waking', 'acked')`,
          )
        ).rows
      : [...this.queue.rows.values()];
    return rows.filter((row) => {
      if (!['waking', 'acked'].includes(row.status)) return false;
      const reservedUntil = Date.parse(row.wakingUntil || '');
      if (row.status === 'waking' && reservedUntil > now) return true;
      const ackedAt = Date.parse(row.ackedAt || '');
      return Number.isFinite(ackedAt) && now - ackedAt < claimWindowMs(row, timeout * 1000);
    });
  }

  /** Recent turns and any currently claimed queue rows, metadata only (no prompt text or reply bodies). */
  async recentTurns(limit = 25) {
    const cap = Math.min(Math.max(1, Number(limit) || 25), 100);
    if (!this.pool) {
      return [...this.queue.rows.values()]
        .filter((row) => row.kind === 'turn' || row.status === 'waking' || row.status === 'acked')
        .sort(
          (a, b) =>
            String(b.createdAt || b.receivedAt || '').localeCompare(
              String(a.createdAt || a.receivedAt || ''),
            ) || String(b.id || '').localeCompare(String(a.id || '')),
        )
        .slice(0, cap);
    }
    const result = await this.pool.query(
      `SELECT id, post_id AS "postId", kind, door, rule, status, responder,
              created_at AS "createdAt", received_at AS "receivedAt",
              acked_at AS "ackedAt", waking_until AS "wakingUntil",
              reply_state AS "replyState", closed_reason AS "closedReason",
              claimed_ever AS "claimedEver", attempt_count AS "attemptCount",
              last_claim_owner AS "lastClaimOwner", last_claimed_at AS "lastClaimedAt",
              last_failure_reason AS "lastFailureReason",
              last_failure_category AS "lastFailureCategory",
              caps->>'progress' AS progress
         FROM mention_queue
        WHERE kind = 'turn' OR status IN ('waking', 'acked')
        ORDER BY COALESCE(created_at, received_at) DESC, id DESC
        LIMIT $1`,
      [cap],
    );
    return result.rows;
  }
}

export class AssistantTurns {
  constructor({
    config,
    store,
    adapters = configuredAdapters(config),
    audit,
    hubSlug = 'hub',
    modelAuth = null,
    delegatedFollowup = null,
    now = Date.now,
  }) {
    this.config = config;
    this.store = store;
    this.adapters = adapters;
    this.audit = audit;
    this.hubSlug = hubSlug;
    this.modelAuth = modelAuth;
    this.delegatedFollowup = delegatedFollowup;
    this.now = now;
    registerTurnContext(store?.queue, { config, adapters });
  }

  get enabled() {
    return this.config?.enabled === true;
  }

  resolveDoor(name) {
    if (typeof name !== 'string' || !DOOR_RE.test(name) || !this.config.enabled) return null;
    return this.config.rules.find((rule) => rule.door === name) || null;
  }

  door(name) {
    const rule = this.resolveDoor(name);
    if (!rule) throw new HttpError(404, 'not found');
    return rule;
  }

  async refused(principal, door, reason) {
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event: 'assistant.turn.refused',
        actor: principal?.kind === 'human' ? humanActor(principal) : 'unknown',
        data: {
          ...(typeof door === 'string' && DOOR_RE.test(door) ? { door } : {}),
          reason,
        },
      });
    } catch {
      // An audit outage must preserve the original refusal.
    }
  }

  async create(principal, body, doorName) {
    try {
      return await this.createTurn(principal, body, doorName);
    } catch (err) {
      const reason =
        err.status === 404 ? 'disabled' : err.status === 403 ? 'auth' : err.details?.reason;
      if (
        principal?.kind === 'human' &&
        ['auth', 'rate', 'daily_cap', 'offline', 'disabled'].includes(reason)
      )
        await this.refused(principal, doorName, reason);
      throw err;
    }
  }

  async createTurn(principal, body, doorName) {
    const rule = this.door(doorName);
    if (
      !rule.clientId ||
      !rule.audience ||
      principal?.kind !== 'human' ||
      principal.binding !== 'hub' ||
      principal.role !== 'hub-admin' ||
      principal.authorizedParty !== rule.clientId ||
      !principal.audiences?.includes(rule.audience)
    )
      throw new HttpError(403, 'assistant turn identity refused');
    if (
      this.config.assistantAccounts.some(
        (account) => account.toLowerCase() === humanActor(principal),
      )
    )
      throw new HttpError(403, 'assistant account cannot start a turn');
    const now = this.now();
    const limits = { ...DEFAULT_TURN_LIMITS, ...this.config.limits };
    const envelope = buildEnvelope(
      body,
      principal,
      rule,
      this.adapters.get(rule.door),
      now,
      limits,
    );
    const key = humanActor(principal);
    const day = new Date(now).toISOString().slice(0, 10);
    const out = await this.store.transaction(
      async (store) => {
        const existing = await store.find(envelope.postId);
        if (existing) {
          if (
            existing.userId !== principal.subject ||
            existing.userName.toLowerCase() !== principal.email.toLowerCase()
          )
            throw new HttpError(403, 'assistant turn belongs to another person');
          return {
            turnId: existing.id,
            state: existing.status === 'pending' ? 'queued' : existing.status,
          };
        }
        this.store.shared.limits.check(key, limits.turnsPerMinute, now);
        if ((await store.dailyCount(key, day)) >= limits.turnsPerDay)
          throw new HttpError(429, 'assistant turn limit reached', { reason: 'daily_cap' });
        const state = await availability(store, rule, now, this.config.queue.claimTimeoutSeconds);
        if (state === 'offline')
          throw new HttpError(503, 'The assistant is offline.', { reason: 'offline' });
        const handle = randomBytes(32).toString('base64url');
        const result = await store.queue.enqueue({
          id: envelope.turnId,
          postId: envelope.postId,
          kind: 'turn',
          door: rule.door,
          rule: rule.name,
          mention: rule.mention,
          rootId: hash(envelope.conversationId),
          channelId: rule.door,
          userId: principal.subject,
          userName: principal.email,
          text: '',
          envelope,
          ...(envelope.sessionContext ? { caps: { turnSession: envelope.sessionContext } } : {}),
          createdAt: envelope.createdAt,
          mode: rule.responders?.length ? 'responders' : 'fanout',
        });
        if (!result.inserted)
          throw new HttpError(503, 'assistant queue is full', { reason: 'full' });
        await store.setHandle(envelope.postId, hash(handle));
        await store.incrementDaily(key, day);
        const undelivered = await store.collectUndelivered({
          door: rule.door,
          userId: principal.subject,
          userName: principal.email,
          excludePostId: envelope.postId,
        });
        const followups = this.delegatedFollowup
          ? await this.delegatedFollowup.collectInboxForTurn({
              door: rule.door,
              principal,
            })
          : [];
        await this.audit.append({
          slug: this.hubSlug,
          event: 'assistant.turn.received',
          actor: key,
          subject: envelope.turnId,
          data: {
            door: rule.door,
            textBytes: Buffer.byteLength(envelope.text, 'utf8'),
            attachments: 0,
            ...(envelope.textTruncated ? { textTruncated: true } : {}),
            ...(envelope.conversationTruncated ? { conversationTruncated: true } : {}),
            ...(followups.length ? { followupsCollected: followups.length } : {}),
          },
        });
        return {
          turnId: result.id,
          state: state === 'busy' ? 'busy' : 'queued',
          handle,
          undelivered,
          ...(followups.length ? { followups } : {}),
          ...(envelope.textTruncated || envelope.conversationTruncated
            ? {
                truncation: {
                  textTruncated: Boolean(envelope.textTruncated),
                  conversationTruncated: Boolean(envelope.conversationTruncated),
                  droppedMessages: envelope.conversationDroppedMessages || 0,
                  clippedHistoryMessages: envelope.conversationClippedMessages || 0,
                },
              }
            : {}),
          limits: {
            maxQueueSeconds: limits.maxQueueSeconds,
            maxTurnSeconds: limits.maxTurnSeconds,
          },
        };
      },
      (result) => {
        if (result.handle) this.store.shared.limits.record(key, now);
      },
    );
    return out;
  }

  async read(id, handle) {
    if (!this.config.enabled || typeof id !== 'string' || !UUID_RE.test(id))
      throw new HttpError(404, 'not found');
    if (typeof handle !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(handle))
      throw new HttpError(403, 'assistant turn handle refused');
    const row = await this.store.byId(id);
    const expected = /^[0-9a-f]{64}$/.test(row?.handleHash || '') ? row.handleHash : '0'.repeat(64);
    const presentedHash = hash(handle);
    if (
      !timingSafeEqual(Buffer.from(presentedHash, 'hex'), Buffer.from(expected, 'hex')) ||
      !row?.handleHash
    )
      throw new HttpError(403, 'assistant turn handle refused');
    if (row.status === 'handled' && row.replyState === 'stored' && row.replyBody != null) {
      const collected = await this.store.collectReply(id, presentedHash);
      if (!collected) throw new HttpError(403, 'assistant turn handle refused');
      try {
        await this.audit?.append({
          slug: this.hubSlug,
          event: 'assistant.turn.collected',
          actor: 'door',
          subject: collected.id,
          data: {
            turnId: collected.id,
            door: collected.door || null,
            delivery: 'collected',
          },
        });
      } catch {
        // Collection already succeeded; an audit blip must not hide the reply.
      }
      return {
        turnId: collected.id,
        state: collected.status,
        responder: collected.responder || null,
        reply: collected.replyBody,
        ...(collected.closedReason ? { closedReason: collected.closedReason } : {}),
        ...(collected.sessionNotices?.length ? { sessionNotices: collected.sessionNotices } : {}),
      };
    }
    const progress =
      typeof row.caps?.progress === 'string' && row.caps.progress ? row.caps.progress : null;
    const progressSeq =
      Number.isInteger(row.caps?.progressSeq) && row.caps.progressSeq > 0
        ? row.caps.progressSeq
        : null;
    const rawUpdates = Array.isArray(row.caps?.progressUpdates) ? row.caps.progressUpdates : [];
    const progressUpdates = rawUpdates
      .filter(
        (item) =>
          item &&
          typeof item === 'object' &&
          Number.isInteger(item.seq) &&
          item.seq > 0 &&
          typeof item.text === 'string' &&
          item.text,
      )
      .map((item) => ({
        seq: item.seq,
        text: item.text,
        ...(typeof item.at === 'string' && item.at ? { at: item.at } : {}),
      }));
    const sessionNotices = sanitizeSessionNotices(row.caps?.sessionNotices);
    return {
      turnId: row.id,
      state: row.status,
      responder: row.responder || null,
      reply: null,
      ...(progress ? { progress } : {}),
      ...(progressSeq != null ? { progressSeq } : {}),
      ...(progressUpdates.length ? { progressUpdates } : {}),
      ...(sessionNotices.length ? { sessionNotices } : {}),
    };
  }

  /** Read-only summary of responders, availability, and recent turn statuses for Hub Pulse. Hub admin only. */
  async status(principal, opts = {}) {
    const allowed =
      principal?.kind === 'hub' ||
      (principal?.kind === 'human' &&
        principal.role === 'hub-admin' &&
        principal.binding === 'hub');
    if (!allowed) throw new HttpError(403, 'assistant status is hub-admin only');
    const now = this.now();
    const timeout = this.config?.queue?.claimTimeoutSeconds || 600;
    const [health, openClaims, recentTurns, prefs] = await Promise.all([
      this.store.healthMap(),
      this.store.openClaims(now, timeout),
      this.store.recentTurns(opts.limit),
      this.modelAuth ? this.modelAuth.getAssistantConfig() : Promise.resolve(null),
    ]);
    const summary = buildAssistantStatus({
      config: this.config,
      health,
      openClaims,
      recentTurns,
      now,
    });
    if (prefs) {
      summary.failoverOrder = prefs.failoverOrder;
      summary.defaultModels = prefs.defaultModels;
    }
    return summary;
  }
}
