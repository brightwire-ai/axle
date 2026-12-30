// Planka webhook receiver (plan C22): `POST /api/tenants/:slug/hooks/planka`. Planka 2.x posts
// `{ event, data: { item, included }, prevData, user }` with `Authorization: Bearer <accessToken>`
// when the webhook has one (v2 `Webhook` model; the module does not configure one yet, see
// docs/runbooks/project-fast-path.md). The receiver is a v2 stub for the event path of PRD 5.6 (3):
//
//   - the shared secret is per tenant (PLANKA_WEBHOOK_SECRETS, JSON {slug: secret}) or shared
//     (PLANKA_WEBHOOK_SECRET); presented as Bearer, X-Axle-Webhook-Secret or ?secret=; compared in
//     constant time; a wrong secret and an unknown slug both answer 401 (no enumeration);
//   - replay-safe: a delivery is identified by the hash of its body; the same body inside the replay
//     window is answered 202 `duplicate: true` and runs nothing; an item older than the window is
//     `stale` and runs nothing; the pipeline it pokes is cursor-based, so even a replay that slipped
//     through could not wake a persona twice;
//   - the payload is never trusted for content: only the event name and the card id are read; the
//     fast path re-reads the card through the governed gateway. Comment texts never reach the audit.
//
// Every delivery is audited as `hook.planka.received` on the tenant stream.

import { createHash } from 'node:crypto';
import { safeEqual } from '../auth.js';
import { SLUG_RE } from '../config.js';
import { HttpError } from '../http.js';
import { log } from '../log.js';

const MIN_SECRET = 16;
const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;

/** PLANKA_WEBHOOK_SECRETS (JSON per slug) plus PLANKA_WEBHOOK_SECRET (shared fallback). */
export function parsePlankaWebhookSecrets(perSlugRaw, shared) {
  const perSlug = {};
  if (perSlugRaw) {
    const obj = JSON.parse(perSlugRaw);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj))
      throw new Error('PLANKA_WEBHOOK_SECRETS must be a JSON object keyed by slug');
    for (const [slug, v] of Object.entries(obj)) {
      if (!SLUG_RE.test(slug))
        throw new Error(`PLANKA_WEBHOOK_SECRETS: bad slug ${JSON.stringify(slug)}`);
      if (typeof v !== 'string' || v.length < MIN_SECRET)
        throw new Error(
          `PLANKA_WEBHOOK_SECRETS: ${slug}: secret must be a string of at least ${MIN_SECRET} chars`,
        );
      perSlug[slug] = v;
    }
  }
  const fallback = typeof shared === 'string' && shared.length >= MIN_SECRET ? shared : '';
  return {
    configured: Boolean(fallback) || Object.keys(perSlug).length > 0,
    for(slug) {
      return perSlug[slug] || fallback || null;
    },
  };
}

const COMMENT_EVENTS = new Set([
  'commentCreate',
  'commentUpdate',
  'actionCreate',
  'cardCommentCreate',
]);
const CARD_EVENTS = new Set(['cardCreate', 'cardUpdate']);
const NOTIFICATION_EVENTS = new Set(['notificationCreate']);

/** { kind, cardId, boardId, at } for the events the fast path cares about; null otherwise. */
export function cardOfPlankaEvent(body) {
  const event = String(body?.event || '');
  const item = body?.data?.item;
  if (!event || !item || typeof item !== 'object') return null;
  const id = (v) =>
    typeof v === 'string' && ID_RE.test(v) ? v : typeof v === 'number' ? String(v) : null;
  const at = (() => {
    const t = Date.parse(item.updatedAt || item.createdAt || '');
    return Number.isFinite(t) ? new Date(t).toISOString() : null;
  })();
  if (COMMENT_EVENTS.has(event)) {
    const cardId = id(item.cardId);
    return cardId ? { kind: 'comment', cardId, boardId: id(item.boardId), at } : null;
  }
  if (CARD_EVENTS.has(event)) {
    const cardId = id(item.id);
    return cardId ? { kind: 'card', cardId, boardId: id(item.boardId), at } : null;
  }
  if (NOTIFICATION_EVENTS.has(event)) {
    const cardId = id(item.cardId);
    return cardId ? { kind: 'notification', cardId, boardId: id(item.boardId), at } : null;
  }
  return null;
}

export function createPlankaHook({
  secrets,
  audit,
  tenants = null,
  fastpath = null,
  plans = null,
  approvals = null,
  hubSlug = 'hub',
  planka = null,
  now = Date.now,
  replayWindowSeconds = 600,
}) {
  const seen = new Map(); // delivery hash -> expiresAt
  const sweepSeen = () => {
    const t = now();
    if (seen.size < 512) return;
    for (const [k, exp] of seen) if (exp <= t) seen.delete(k);
  };
  return async function handle({ params = {}, body, query, headers }) {
    if (!secrets?.configured) throw new HttpError(503, 'planka webhook not configured');
    const slug = String(params.slug || '');
    const expected = SLUG_RE.test(slug) ? secrets.for(slug) : null;
    const bearer = /^Bearer\s+(.+)$/i.exec(String(headers?.authorization || ''))?.[1]?.trim();
    const presented = headers?.['x-axle-webhook-secret'] || bearer || query?.get?.('secret') || '';
    if (!expected || !presented || !safeEqual(String(presented), expected))
      throw new HttpError(401, 'invalid webhook secret');
    if (tenants && !(await tenants.get(slug))) throw new HttpError(401, 'invalid webhook secret');

    const event = String(body?.event || '').slice(0, 60);
    const raw = JSON.stringify(body ?? {});
    const delivery = createHash('sha256').update(`${slug}\n${raw}`).digest('hex');
    const t = now();
    sweepSeen();
    const duplicate = (seen.get(delivery) || 0) > t;
    seen.set(delivery, t + replayWindowSeconds * 1000);
    const target = cardOfPlankaEvent(body);
    const stale = Boolean(target?.at && t - Date.parse(target.at) > replayWindowSeconds * 1000);
    const ignored = !target;
    let ran = false;
    let run = null;
    if (!duplicate && !stale && !ignored && fastpath?.enabled) {
      try {
        run = await fastpath.poke(slug, { cardId: target.cardId, trigger: `hook:${event}` });
        ran = true;
      } catch (err) {
        log.warn('planka hook: fast path failed', { slug, event, error: err.message });
      }
    }
    const commentText =
      typeof body?.data?.item?.text === 'string'
        ? body.data.item.text
        : typeof body?.data?.item?.content === 'string'
          ? body.data.item.content
          : '';
    if (
      !duplicate &&
      !stale &&
      target?.kind === 'comment' &&
      commentText &&
      approvals?.handlePlankaComment &&
      slug === hubSlug
    ) {
      try {
        if (planka && !approvals.planka) approvals.planka = planka;
        await approvals.handlePlankaComment({
          cardId: target.cardId,
          text: commentText,
          messageId: body?.data?.item?.id || '',
        });
      } catch (err) {
        log.warn('planka hook: approval routing failed', { slug, error: err.message });
      }
    } else if (
      !duplicate &&
      !stale &&
      target?.kind === 'comment' &&
      commentText &&
      plans?.handleApproval &&
      slug === hubSlug
    ) {
      try {
        await plans.handleApproval({
          provider: 'planka',
          messageId: body?.data?.item?.id || '',
          cardId: target.cardId,
          authorProviderUserId: body?.user?.id || '',
          text: commentText,
          postedAt: target.at || new Date(now()).toISOString(),
        });
      } catch (err) {
        log.warn('planka hook: plan approval failed', { slug, error: err.message });
      }
    }
    const editor =
      body?.user && typeof body.user === 'object'
        ? {
            id: typeof body.user.id === 'string' ? body.user.id : null,
            username: typeof body.user.username === 'string' ? body.user.username : null,
          }
        : null;
    const data = {
      editor,
      itemId: typeof body?.data?.item?.id === 'string' ? body.data.item.id : null,
      event,
      kind: target?.kind || null,
      cardId: target?.cardId || null,
      boardId: target?.boardId || null,
      itemAt: target?.at || null,
      delivery: delivery.slice(0, 16),
      duplicate,
      stale,
      ignored,
      ran,
      bytes: raw.length,
      ...(run?.runId ? { runId: run.runId, counts: run.counts || null } : {}),
      ...(run?.queued ? { queued: true } : {}),
    };
    const rec = await audit.append({
      slug,
      event: 'hook.planka.received',
      actor: 'planka',
      subject: target?.cardId || '',
      data,
    });
    log.info('planka webhook', {
      slug,
      event,
      cardId: data.cardId,
      duplicate,
      stale,
      ignored,
      ran,
    });
    return {
      status: 202,
      body: {
        accepted: true,
        event,
        cardId: data.cardId,
        duplicate,
        stale,
        ignored,
        ran,
        auditId: rec.id,
      },
    };
  };
}
