// Hub ticket follow-up (docs/plan/hub-ticket-loop-plan.md). A deterministic timer, no model.
//
// The ticket wake (ticket-wake.js) fires on create and on a comment. Nothing fired again when a
// ticket went quiet: a runner the triage seat queued could finish or die, a "Next: ... by 09:45"
// line could pass, and the row stayed open for weeks. This sweeper closes that gap:
//
//   - open, idle for idleHours: one follow-up wake for the triage seat (event "followup", key fu<n>),
//     at most maxFollowups per ticket;
//   - open, still idle after the last follow-up: one control-api comment and one
//     hub-admin-assistant mention (the assistant decides routine items or files the platform issue;
//     gated/protected items stay pending for the human admin);
//   - needs-human (Needs Admin), idle for needsHumanIdleHours: a reminder comment and one assistant
//     mention for routine items only, at most maxReminders per ticket, each with a durable per-reminder
//     deduplication key. Gated/protected/excluded requests stay pending for the human admin.
//
// Ticket text is data. The sweeper reads ids, status, kind, slug, and timestamps only.
// Off unless TICKET_FOLLOWUP_ENABLED=true. Bounded per run (maxPerRun) so turning it on does not
// burst the backlog onto the hub gateway at once.

import { log } from './log.js';
import {
  classifyDecisionRouting,
  decisionDedupeKey,
  parseDecisionPacket,
} from './ticket-routing.js';
import { directiveParams, isTicketWake, ticketWakeCorrelation } from './ticket-wake.js';

const HOUR = 3_600_000;
export const FOLLOWUP_ESCALATED_PREFIX = 'Follow-up escalation:';
export const FOLLOWUP_REMINDER_PREFIX = 'Follow-up reminder:';

export const TICKET_FOLLOWUP_DEFAULTS = Object.freeze({
  enabled: false,
  intervalSeconds: 900,
  startupDelayMs: 5_000,
  idleHours: 4,
  maxFollowups: 3,
  needsHumanIdleHours: 2,
  maxReminders: 2,
  maxPerRun: 5,
  lookbackDays: 30,
  excludeIds: [],
  excludeSlugs: [],
});

export function followupKey(n) {
  return `fu${String(n)}`;
}

/** Follow-up wakes already created for this request, counted from the directive correlation ids. */
export function followupCount(requestId, prior, max = 9) {
  const ids = new Set();
  for (let n = 1; n <= max; n += 1) ids.add(ticketWakeCorrelation(requestId, followupKey(n)));
  return (Array.isArray(prior) ? prior : []).filter(
    (row) => isTicketWake(row) && ids.has(directiveParams(row).correlationId),
  ).length;
}

/** Latest activity on the row: an update or a comment. */
export function lastActivity(request) {
  const times = [request?.updatedAt, request?.lastCommentAt, request?.createdAt]
    .map((t) => Date.parse(t || ''))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : 0;
}

function excluded(request, cfg) {
  const id = String(request?.id || '');
  if ((cfg.excludeIds || []).some((p) => p && id.startsWith(p))) return true;
  return (cfg.excludeSlugs || []).includes(String(request?.slug || ''));
}

/** Collect trusted hub-agent `Decision needed:` packet bodies (and needs-human decisionNote) for fail-closed gating. */
export function decisionContextText(request, comments = []) {
  const parts = (Array.isArray(comments) ? comments : [])
    .filter((c) => String(c?.author || '').startsWith('hub-agent:') && parseDecisionPacket(c?.body))
    .map((c) => String(c.body || '').trim())
    .filter(Boolean);
  if (request?.status === 'needs-human' && request?.decisionNote) {
    const note = String(request.decisionNote).trim();
    if (note) parts.push(note);
  }
  return parts.join('\n\n');
}

/**
 * Pure planner: what one pass would do for one row, given its prior wakes and its comments.
 * Returns { action: 'wake' | 'escalate' | 'remind' | 'none', ... }.
 */
export function planFollowup(
  request,
  { prior = [], comments = [], cfg, now, needsAdminAutoMode = null },
) {
  if (!request || request.kind === 'site-publish' || excluded(request, cfg))
    return { action: 'none' };
  const created = Date.parse(request.createdAt || '');
  if (Number.isFinite(created) && now - created > cfg.lookbackDays * 24 * HOUR) {
    return { action: 'none', reason: 'lookback' };
  }
  const idleMs = now - lastActivity(request);
  const mine = (prefix) =>
    comments.filter((c) => c.author === 'control-api' && String(c.body || '').startsWith(prefix))
      .length;
  if (request.status === 'open') {
    if (idleMs < cfg.idleHours * HOUR) return { action: 'none', reason: 'active' };
    const n = followupCount(request.id, prior);
    if (n < cfg.maxFollowups) return { action: 'wake', eventKey: followupKey(n + 1), n: n + 1 };
    if (mine(FOLLOWUP_ESCALATED_PREFIX) > 0) return { action: 'none', reason: 'escalated' };
    return { action: 'escalate', idleHours: Math.floor(idleMs / HOUR), followups: n };
  }
  if (request.status === 'needs-human') {
    const decisionText = decisionContextText(request, comments);
    const routing = classifyDecisionRouting(request, {
      excludeIds: cfg.excludeIds,
      excludeSlugs: cfg.excludeSlugs,
      decisionText,
    });
    if (routing.gated) {
      return { action: 'none', reason: 'gated_human_only', routingReason: routing.reason };
    }
    if (needsAdminAutoMode === false) {
      return { action: 'none', reason: 'auto_mode_off' };
    }
    if (idleMs < cfg.needsHumanIdleHours * HOUR) return { action: 'none', reason: 'active' };
    const reminders = mine(FOLLOWUP_REMINDER_PREFIX);
    if (reminders >= cfg.maxReminders) return { action: 'none', reason: 'reminded' };
    return { action: 'remind', idleHours: Math.floor(idleMs / HOUR), reminderIndex: reminders + 1 };
  }
  return { action: 'none' };
}

export class TicketFollowup {
  constructor({
    requests,
    audit = null,
    boardReconciler = null,
    assistantSettings = null,
    deploymentId = '',
    config = {},
    now = () => Date.now(),
  }) {
    this.requests = requests;
    this.audit = audit;
    this.boardReconciler = boardReconciler;
    this.assistantSettings = assistantSettings || requests?.assistantSettings || null;
    this.deploymentId = String(
      deploymentId ||
        assistantSettings?.deploymentId ||
        requests?.deploymentId ||
        requests?.hubSlug ||
        'hub',
    );
    this.cfg = { ...TICKET_FOLLOWUP_DEFAULTS, ...config };
    this.now = now;
    this.running = false;
    this._startupTimer = null;
    this._intervalTimer = null;
    this._stopped = false;
  }

  get enabled() {
    return this.cfg.enabled === true && Boolean(this.requests);
  }

  /**
   * Schedule a prompt startup pass plus the recurring interval sweep.
   * Both timers are unref'd so they never hold the process open, and `this.running`
   * guarantees the startup pass and interval ticks never overlap.
   */
  start({ onError } = {}) {
    if (!this.enabled || this._startupTimer || this._intervalTimer) return false;
    this._stopped = false;
    const intervalMs = Math.max(1, Number(this.cfg.intervalSeconds || 900) * 1000);
    const rawDelay = Number(this.cfg.startupDelayMs);
    const startupDelayMs = Number.isFinite(rawDelay)
      ? Math.min(intervalMs, Math.max(0, rawDelay))
      : Math.min(intervalMs, TICKET_FOLLOWUP_DEFAULTS.startupDelayMs);
    const tick = () => {
      if (this._stopped) return;
      this.run().catch((err) => {
        if (typeof onError === 'function') onError(err);
        else log.warn('ticket follow-up failed', { error: err.message });
      });
    };
    this._startupTimer = setTimeout(() => {
      this._startupTimer = null;
      tick();
    }, startupDelayMs);
    this._startupTimer.unref?.();
    this._intervalTimer = setInterval(tick, intervalMs);
    this._intervalTimer.unref?.();
    return true;
  }

  stop() {
    this._stopped = true;
    if (this._startupTimer) {
      clearTimeout(this._startupTimer);
      this._startupTimer = null;
    }
    if (this._intervalTimer) {
      clearInterval(this._intervalTimer);
      this._intervalTimer = null;
    }
  }

  async run() {
    if (!this.enabled || this.running) return { skipped: true };
    this.running = true;
    const out = { woke: 0, escalated: 0, reminded: 0, scanned: 0 };
    try {
      const rows = await this.requests.list({
        status: ['open', 'needs-human'],
        limit: 500,
        order: 'oldest',
        comments: true,
      });
      const now = this.now();
      const needsAdminAutoMode = this.assistantSettings
        ? await this.assistantSettings.isNeedsAdminAutoEnabled(this.deploymentId)
        : null;
      let acted = 0;
      for (const request of rows) {
        if (acted >= this.cfg.maxPerRun) break;
        out.scanned += 1;
        const quick = planFollowup(request, {
          prior: [],
          comments: [],
          cfg: this.cfg,
          now,
          needsAdminAutoMode,
        });
        if (quick.action === 'none') continue;
        const prior =
          (await this.requests.directives?.listByTicket?.(this.requests.hubSlug, request.id)) || [];
        const comments = await this.requests.commentsFor(request.id);
        const plan = planFollowup(request, {
          prior,
          comments,
          cfg: this.cfg,
          now,
          needsAdminAutoMode,
        });
        if (plan.action === 'none') continue;
        acted += 1;
        if (plan.action === 'wake') {
          const res = await this.requests.safeWakeTicket(request, { eventKey: plan.eventKey });
          if (res?.woke) out.woke += 1;
        } else if (plan.action === 'escalate') {
          const reason =
            'open ' +
            plan.idleHours +
            'h with no resolution after ' +
            plan.followups +
            ' hub-agent follow-ups; decide, unblock, or file the platform issue';
          const dedupeKey = decisionDedupeKey(request.id, { kind: 'escalation' });
          const decisionText = decisionContextText(request, comments);
          const routing = classifyDecisionRouting(request, {
            excludeIds: this.cfg.excludeIds,
            excludeSlugs: this.cfg.excludeSlugs,
            decisionText,
          });
          const pendingForAdmin = routing.gated || needsAdminAutoMode === false;
          await this.requests.writeRequestComment(
            request,
            'control-api',
            `${FOLLOWUP_ESCALATED_PREFIX} ${reason}. ${pendingForAdmin ? 'Kept pending in Needs Admin for the human hub admin.' : 'Routed to the hub admin assistant.'}`,
          );
          await this.requests.enqueueHubAdminMention(request, 'control-api', reason, {
            route: 'assistant',
            dedupeKey,
            decisionKind: 'escalation',
            decisionText,
          });
          out.escalated += 1;
        } else if (plan.action === 'remind') {
          const reason =
            'Needs Admin (needs-human) ' +
            plan.idleHours +
            'h with no decision; decide routine work from evidence or name the hard limit that needs the human admin';
          const reminderIndex = plan.reminderIndex || 1;
          const dedupeKey = decisionDedupeKey(request.id, { kind: 'reminder', reminderIndex });
          const decisionText = decisionContextText(request, comments);
          await this.requests.writeRequestComment(
            request,
            'control-api',
            `${FOLLOWUP_REMINDER_PREFIX} ${reason}. Routed to the hub admin assistant.`,
          );
          await this.requests.enqueueHubAdminMention(request, 'control-api', reason, {
            route: 'assistant',
            dedupeKey,
            decisionKind: 'reminder',
            reminderIndex,
            decisionText,
          });
          out.reminded += 1;
        }
        await this.audit?.append?.({
          slug: request.slug,
          event: 'request.followup',
          actor: 'control-api',
          subject: request.id,
          data: { action: plan.action, eventKey: plan.eventKey || null, status: request.status },
        });
      }
      if (this.boardReconciler?.enabled) {
        try {
          out.mirrors = await this.boardReconciler.reconcile({ requests: rows });
        } catch (err) {
          log.warn('hub tickets board reconcile failed', { error: err.message });
          out.mirrors = { error: err.message };
        }
      }
      if (out.woke || out.escalated || out.reminded) log.info('ticket follow-up', out);
      return out;
    } finally {
      this.running = false;
    }
  }
}
