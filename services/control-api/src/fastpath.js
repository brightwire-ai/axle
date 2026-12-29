// Fast path (plan C22, PRD 5.6 (3)): the event side of project supervision. Every five minutes,
// per tenant with a sweep entry, the Control API reads the active project boards through the
// governed gateway (the same self-minted tenant JWT and tools as the hourly sweep, C20), compares
// each card's last comment with a per-card cursor, fetches the comments of the cards that changed
// and classifies the new ones from data alone:
//
//   MENTION        a comment names a persona of the board (`@sophia_marketing`)   -> that persona
//   REPORT         a `## REPORT` / `## REVIEW` by someone else                    -> the card owner
//   HUMAN_COMMENT  a comment by someone who is not a persona of the board        -> the card owner
//
// On the hub tenant, a card whose STATE `owner_type` is `assistant` does not take that persona
// `run-turn` for a report or a stall. Those enqueue a mention-queue `kind: event` row for
// `hub-admin-assistant`. The mention router POSTs `axle.work.v1` with the card id and the origin
// thread read only from STATE origin. A human author's `## REPORT` is still a report
// (it is not folded into `HUMAN_COMMENT`). A `## SWEEP` whose kind is a stall rule is the stale
// flag. Other `## SWEEP` comments stay quiet.
//
// Events are coalesced per card (the strongest rule wins, MENTION > HUMAN_COMMENT > REPORT > STALE)
// and, in `act` mode, become one bounded `run-turn` directive each (the C21 issuance: timeout, tool
// allowlist, budget lane, `bw_correlation_id`), never while a turn for the card is in flight, never
// inside the per-card cooldown, at most `turn.maxPerRun` per run. An assistant wake counts against
// that cap and is not a `run-turn`. `comment` mode writes the `## SWEEP <rule>` comment
// (timestamped) without a turn; `report` mode only detects, persists and audits. No model is ever
// called: a quiet board costs nothing. The Planka webhook receiver (hooks/planka.js) pokes the same
// `runTenant` so the poll can be turned off later.
//
// The owner's own comments and a persona mentioning a human (the mail hand-off, C14) never wake
// anyone. A `## REPORT coding-agent` whose state is queued or running is progress, not a finished
// report, and does not wake the owner. The first sighting of a card only sets its cursor: a fresh
// deployment wakes nobody for history.

import { assistantOwned, cardEventRow, cardOrigin } from './card-events.js';

export { assistantOwned } from './card-events.js';

import { randomUUID } from 'node:crypto';
import { extractPrRefFromCard, resolveFreshPrEvidence } from './delegated-followup.js';
import { HUB_SEAT_FALLBACK } from './hub-seats.js';
import { log } from './log.js';
import { AGENT_ID_RE, mentionRefs, resolvePersona } from './persona-alias.js';
import { parseCardPlanCommand } from './plans-contract.js';
import { learnedLines } from './report-contract.js';
import {
  agentFor,
  GatewayToolClient,
  HUB_ADMIN_ASSISTANT,
  headShaOf,
  knownAgentsOf,
  personaId,
  projectBoards,
  reportRunnerId,
  reportStateOf,
  TURN_DEFAULTS,
} from './sweep.js';

export const FASTPATH_RULES = Object.freeze(['MENTION', 'REPORT', 'HUMAN_COMMENT']);
export const FASTPATH_DEFAULTS = Object.freeze({
  intervalSeconds: 300,
  cooldownSeconds: 900,
  commentsPerCard: 10,
  assistantRoute: 'off',
});
const PRIORITY = { MENTION: 3, HUMAN_COMMENT: 2, REPORT: 1, STALE: 0 };
const REPORT_SHAPES = new Set(['REPORT', 'REVIEW']);
// Sweep rules whose finding flag is `stall` (action `turn` in sweep.js; REVIEW_WAIT is action
// `event` on an assistant-owned card, HK-D14, fired as card.review-wait). A new ## SWEEP of one
// of these on an assistant-owned card is the stale wake. Other SWEEP comments are not events.
export const STALL_SWEEP_KINDS = Object.freeze([
  'NO_REPORT',
  'STOPPED_NO_REPORT',
  'OVERDUE',
  'CODER_FAILED',
  'QUESTION_WAIT',
  'QA_WAIT',
  'REVIEW_WAIT',
  'NEAR_DONE',
]);
// biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
const STALL_KIND = new Set(STALL_SWEEP_KINDS);
const BOT_AGENTS = ['coding-agent'];
const PROGRESS_STATE_RE = /^state:\s*\*\*(queued|running)\*\*/im;
const MAX_AUDIT_SUPPRESSIONS = 20;
// Wake-loop reasons stay ahead of mention/owner drops when the audit row is capped.
const SUPPRESSION_RANK = {
  'in-flight': 0,
  cooldown: 0,
  'invalid-agent': 0,
  'unknown-agent': 0,
  cap: 0,
  'turn-error': 0,
  'assistant-enqueue': 0,
  'assistant-unconfigured': 0,
  'unmapped-owner': 1,
  'unmapped-persona': 2,
};
const auditSuppressions = (rows) =>
  [...rows]
    .sort((a, b) => (SUPPRESSION_RANK[a.reason] ?? 9) - (SUPPRESSION_RANK[b.reason] ?? 9))
    .slice(0, MAX_AUDIT_SUPPRESSIONS);

const ms = (v) => {
  if (v instanceof Date) return v.getTime();
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : NaN;
};
const isoOf = (v) => {
  const t = ms(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/**
 * A coding-agent progress comment. The heading is `## REPORT coding-agent` and the body
 * says `state: **queued**` or `state: **running**`. That is not a finished report.
 * A terminal state (succeeded, failed, timed-out, cancelled) still is.
 */
export function codingAgentProgress(comment) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!comment || comment.shape !== 'REPORT') return false;
  const text = String(comment.text || '');
  const coding = comment.kind === 'coding-agent' || /^##\s+REPORT\s+coding-agent\b/m.test(text);
  if (!coding) return false;
  return PROGRESS_STATE_RE.test(text);
}

/** Persona ids mentioned in a text (normalised; trailing punctuation stripped). */
export function mentionsIn(text, aliases = {}) {
  return mentionRefs(text, aliases)
    .map((m) => m.id)
    .filter(Boolean);
}

function suppression(reason, fields) {
  return {
    reason,
    cardId: fields.cardId || null,
    rule: fields.rule || null,
    target: fields.target || null,
    detail: String(fields.detail || '').slice(0, 200),
  };
}

// A `## REPORT coding-agent` on this card (the shape or the heading; the kind may live in either).
function isCodingAgentReportComment(c) {
  if (!c) return false;
  const text = String(c.text || '');
  if (c.shape === 'REPORT')
    return c.kind === 'coding-agent' || /^##[ \t]+REPORT[ \t]+coding-agent\b/m.test(text);
  return /^##[ \t]+REPORT[ \t]+coding-agent\b/m.test(text);
}

/**
 * A duplicate terminal coding-agent report (2026-11-09): this card already holds a succeeded
 * coding-agent report with a pull-request SHA from a different runner, so a later timed-out or
 * failed report by another runner did not move the pull-request head and wakes nobody. A
 * timeout or failure with no prior success still wakes, as before.
 */
function duplicateTerminalCodingReport(comment, comments) {
  if (!isCodingAgentReportComment(comment)) return false;
  const state = reportStateOf(comment.text);
  if (state !== 'timed-out' && state !== 'failed') return false;
  const runner = reportRunnerId(comment.text);
  if (!runner) return false;
  const list = comments || [];
  const at = list.indexOf(comment);
  return list.some((x, i) => {
    if (i >= at || !isCodingAgentReportComment(x)) return false;
    if (reportStateOf(x.text) !== 'succeeded') return false;
    if (!headShaOf(x.text)) return false;
    return reportRunnerId(x.text) !== runner;
  });
}

/**
 * Classify the comments of one card that are newer than the cursor.
 * ctx: { cursorAt, cursorId, owner, agents, aliases, dropped }
 * `dropped` collects mentions and owners that did not become a wake, each with a reason.
 * An assistant-owned card's report or stall is `via: 'mention'` for hub-admin-assistant.
 * -> [{ rule, cardId, target, by, at, commentId, detail, via, reason }]
 */
export function classifyComments(
  card,
  comments,
  {
    cursorAt = null,
    cursorId = null,
    owner = null,
    agents = [],
    aliases = {},
    dropped = null,
    assistantRouting = true,
  } = {},
) {
  const aliasIds = Object.values(aliases).filter(
    (id) => typeof id === 'string' && AGENT_ID_RE.test(id),
  );
  const known = new Set([
    ...agents
      .map((a) => resolvePersona(a, aliases) || personaId(a))
      .filter((id) => AGENT_ID_RE.test(id)),
    ...aliasIds,
    ...BOT_AGENTS,
  ]);
  const cursorMs = cursorAt ? ms(cursorAt) : NaN;
  const assistant = assistantOwned(card);
  if (String(card?.state?.owner_type || '').toLowerCase() === 'human') return [];
  const events = [];
  const note = (row) => {
    if (dropped) dropped.push(suppression(row.reason, row));
  };
  for (const c of comments || []) {
    const at = c.at ?? c.createdAt ?? null;
    const atMs = ms(at);
    if (cursorId && c.id === cursorId) continue;
    if (Number.isFinite(cursorMs) && (!Number.isFinite(atMs) || atMs <= cursorMs)) continue;
    // Progress is not a finished report and not a human comment, whoever Planka attributes it to.
    if (codingAgentProgress(c)) continue;
    const by = resolvePersona(c.by, aliases) || personaId(c.by) || String(c.by || '');
    const heading = /^##[ \t]+([^\n]+)/m.exec(c.text || '');
    const shape = c.shape || heading?.[1]?.trim().split(/\s+/)[0] || null;
    if (!assistant && assistantRouting && /@hub-admin-assistant\b/i.test(c.text || '')) {
      events.push({
        rule: 'MENTION',
        cardId: card.id,
        target: HUB_ADMIN_ASSISTANT,
        by,
        at: isoOf(at),
        commentId: c.id,
        detail: 'assistant mentioned',
        via: 'mention',
        event: 'card.mention',
      });
      continue;
    }
    if (assistant) {
      // Bookkeeping with any heading is quiet, including SWEEP. Sweep enqueues stalls directly.
      const duplicate = duplicateTerminalCodingReport(c, comments);
      const report = REPORT_SHAPES.has(shape) && !duplicate;
      const mention = !shape && /@hub-admin-assistant\b/i.test(c.text || '');
      if (duplicate)
        note({
          reason: 'duplicate-terminal-report',
          cardId: card.id,
          rule: 'REPORT',
          target: HUB_ADMIN_ASSISTANT,
          detail: `a timed-out or failed coding-agent report after another runner's succeeded pull request`,
        });
      if (report || !shape)
        events.push({
          rule: report ? 'REPORT' : mention ? 'MENTION' : 'HUMAN_COMMENT',
          cardId: card.id,
          target: HUB_ADMIN_ASSISTANT,
          by,
          at: isoOf(at),
          commentId: c.id,
          detail: report ? `## ${shape}` : 'card comment',
          via: 'mention',
          reason: report ? 'REPORT' : null,
          event: report ? 'card.report' : mention ? 'card.mention' : 'card.comment',
        });
      continue;
    }
    // Initial keyed proposals wake the persona once. Lifecycle copies and clearances
    // are bookkeeping across later passes, even when they quote persona mentions.
    if (
      shape === 'SWEEP' ||
      shape === 'UNBLOCKED' ||
      (shape === 'PROPOSAL' && /^DECIDED:[ \t]*(approved|rejected)\b/m.test(c.text || ''))
    )
      continue;
    // Monday main can be a known persona: a new keyed proposal still wakes its
    // owner. Producers persist the key/comment id and never repost the initial comment.
    if (
      shape === 'PROPOSAL' &&
      /^##[ \t]+PROPOSAL[ \t]+[^\s|]+\|[^\s|]+\|\S+/m.test(c.text || '')
    ) {
      if (owner && by !== owner)
        events.push({
          rule: 'HUMAN_COMMENT',
          cardId: card.id,
          target: owner,
          by,
          at: isoOf(at),
          commentId: c.id,
          detail: 'new proposal',
          via: null,
          reason: null,
        });
      continue;
    }
    const author = known.has(by) ? by : null; // null: a human (or an account the board does not know)
    let fired = false;
    for (const ref of mentionRefs(c.text, aliases)) {
      if (ref.id && known.has(ref.id) && ref.id !== author) {
        events.push({
          rule: 'MENTION',
          cardId: card.id,
          target: ref.id,
          by,
          at: isoOf(at),
          commentId: c.id,
          detail: `${ref.id} mentioned`,
          via: null,
          reason: null,
        });
        fired = true;
      } else if (!ref.id || !known.has(ref.id)) {
        note({
          reason: 'unmapped-persona',
          cardId: card.id,
          rule: 'MENTION',
          target: ref.raw || ref.id || '',
          detail: `@${ref.raw || ref.id} is not a board persona`,
        });
      }
    }
    if (!owner) {
      if (!author && !fired)
        note({
          reason: 'unmapped-owner',
          cardId: card.id,
          rule: 'HUMAN_COMMENT',
          target: '',
          detail: `human comment by ${by || 'unknown'} has no persona owner`,
        });
      continue;
    }
    if (!author) {
      if (!fired)
        events.push({
          rule: 'HUMAN_COMMENT',
          cardId: card.id,
          target: owner,
          by,
          at: isoOf(at),
          commentId: c.id,
          detail: 'human comment',
          via: null,
          reason: null,
        });
      continue;
    }
    if (
      REPORT_SHAPES.has(c.shape) &&
      author !== owner &&
      !codingAgentProgress(c) &&
      !duplicateTerminalCodingReport(c, comments)
    ) {
      const learned = (c.learned || []).map((l) => ({ ...l, cardId: card.id, commentId: c.id }));
      events.push({
        rule: 'REPORT',
        cardId: card.id,
        target: owner,
        by,
        at: isoOf(at),
        commentId: c.id,
        detail: `## ${c.shape}${c.kind ? ` ${c.kind}` : ''}`,
        via: null,
        reason: null,
        ...(learned.length ? { learned } : {}),
      });
    } else if (
      REPORT_SHAPES.has(c.shape) &&
      author !== owner &&
      duplicateTerminalCodingReport(c, comments)
    ) {
      note({
        reason: 'duplicate-terminal-report',
        cardId: card.id,
        rule: 'REPORT',
        target: owner,
        detail: `a timed-out or failed coding-agent report after another runner's succeeded pull request`,
      });
    }
  }
  return events;
}

/**
 * A `planka_list_comments` item as the fast path reads it. A `## REPORT` also carries its `### Learned` lines
 * (hub-card-report.v1, PRD hub-admin-kit 6.11.1) as `learned: [{ text, kind: fact|rule|decision }]`, so the
 * memory sources route (10b) and the digest read them without parsing the text again.
 */
export function commentRecord(x) {
  const rec = {
    id: x?.id ?? null,
    by: x?.by ?? null,
    text: x?.text ?? '',
    at: x?.createdAt ?? x?.at ?? null,
    shape: x?.shape ?? null,
    kind: x?.kind ?? null,
  };
  const authorUserId = x?.userId ?? x?.authorId ?? x?.byId ?? x?.user?.id ?? null;
  if (authorUserId) rec.authorUserId = authorUserId;
  if (rec.shape === 'REPORT') rec.learned = learnedLines(rec.text);
  return rec;
}

/** One wake per card: strongest rule, latest time, merged count; sorted by card id. */
export function coalesceEvents(events) {
  const byCard = new Map();
  for (const e of events) {
    const cur = byCard.get(e.cardId);
    if (!cur) {
      byCard.set(e.cardId, { ...e, merged: 1, lastAt: e.at });
      continue;
    }
    cur.merged++;
    if (ms(e.at) > ms(cur.lastAt)) cur.lastAt = e.at;
    if (
      PRIORITY[e.rule] > PRIORITY[cur.rule] ||
      (PRIORITY[e.rule] === PRIORITY[cur.rule] && ms(e.at) >= ms(cur.at))
    ) {
      Object.assign(cur, {
        rule: e.rule,
        target: e.target,
        by: e.by,
        at: e.at,
        commentId: e.commentId,
        detail: e.detail,
        via: e.via || null,
        reason: e.reason || null,
        event: e.event || null,
        personaOwner: e.personaOwner ?? cur.personaOwner ?? null,
      });
      if (Array.isArray(e.learned) && e.learned.length) cur.learned = e.learned;
      else delete cur.learned;
    }
  }
  return [...byCard.values()]
    .map((w) => ({ ...w, at: w.lastAt }))
    .sort((a, b) => String(a.cardId).localeCompare(String(b.cardId)));
}

export function renderTurnMessage(
  w,
  summary,
  { correlationId, tools = [], model = '', timeoutSeconds = 0 } = {},
) {
  const what =
    {
      MENTION: 'you were mentioned',
      REPORT: 'a report or review landed',
      HUMAN_COMMENT: 'a human commented',
    }[w.rule] || w.rule;
  const lines = [
    `## SWEEP ${w.rule} — fast path: ${what} on card ${w.cardNo || w.cardId} (${w.card || w.cardId}) in ${w.list || '?'} on board ${summary.board?.name || summary.board?.id || ''}`,
    `${w.detail} by ${w.by} at ${w.at}${w.merged > 1 ? `; ${w.merged} events since your last look, coalesced` : ''}.`,
    '',
  ];
  const ev = w.prEvidence && typeof w.prEvidence === 'object' ? w.prEvidence : null;
  if (ev) {
    const prRef = ev.repo && ev.prNumber ? `${ev.repo}#${ev.prNumber}` : 'linked PR';
    const shortSha = ev.headSha ? ev.headSha.slice(0, 7) : 'unknown';
    lines.push(
      `Fresh PR evidence: ${prRef} | state: ${ev.prState || 'unknown'} | headSha: ${shortSha} | disposition: ${ev.disposition || 'unknown'}`,
    );
    if (ev.blocker) lines.push(`Blocker: ${ev.blocker}`);
    if (ev.nextAction) lines.push(`Next action: ${ev.nextAction}`);
    if (ev.allowWaitingOnReviewer === false) {
      lines.push(
        'Do NOT record `## SWEEP intentionally-idle waiting on reviewer`: fresh PR evidence prohibits idling on reviewer. Act on the blocker or escalate explicitly without granting write permissions or auto-spending.',
      );
    } else {
      lines.push(
        'Read the card and its comments, then finish in ONE durable action on the board (board-conventions): answer, act on the report or review, move the card, or comment `## SWEEP intentionally-idle <reason>`. Status-only output is a defect.',
      );
    }
  } else {
    lines.push(
      'Read the card, its comments, and fresh PR state/head SHA/latest applicable reviews before any idle disposition. Do NOT record `## SWEEP intentionally-idle waiting on reviewer` if PR/review access is missing, the PR is closed/merged, or a CHANGES_REQUESTED review already exists on the current head SHA (route to the accountable owner or escalate explicitly instead). Finish in ONE durable action on the board (board-conventions). Status-only output is a defect.',
    );
  }
  lines.push(
    `Tools you may use: ${tools.join(', ')}. Do not call anything else. Model lane: ${model}. Deadline: ${timeoutSeconds}s.`,
    `bw_correlation_id: ${correlationId}`,
  );
  return lines.join('\n');
}

export function renderFastPathComment(
  w,
  { wokeAt = null, directiveId = null, mentionId = null, mode = 'report', runId = '' } = {},
) {
  const lines = [
    `## SWEEP ${w.rule}`,
    `fast path: ${w.detail} by ${w.by} at ${w.at}${w.merged > 1 ? ` (${w.merged} events coalesced)` : ''}`,
  ];
  if (mentionId) lines.push(`woke ${w.target} at ${wokeAt} (mention ${mentionId})`);
  else if (directiveId) lines.push(`woke ${w.target} at ${wokeAt} (directive ${directiveId})`);
  else lines.push(`owner ${w.target} would be woken (mode ${mode})`);
  lines.push(`sweep: fast path ${mode}; run ${runId}; no model was called`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------

export class FastPath {
  /**
   * config: { intervalSeconds, cooldownSeconds, commentsPerCard, mode, tenants: parseSweepTenants(...), turn, hubSlug }
   * The sweep's GatewayToolClient may be shared (`client`); otherwise one is built from tenantJwt + gatewayUrl.
   * `mentionQueue` is set by server.js after the queue exists. Assistant-owned reports enqueue there.
   */
  constructor({
    pool,
    audit,
    tenantJwt = null,
    gatewayUrl = '',
    fetch: fetchImpl,
    client = null,
    config = {},
    directives = null,
    github = null,
    delegatedFollowup = null,
    needsAdmin = null,
    plans = null,
    now = Date.now,
  }) {
    this.pool = pool;
    this.audit = audit;
    this.directives = directives;
    this.github = github;
    this.delegatedFollowup = delegatedFollowup;
    this.mentionQueue = null;
    this.needsAdmin = needsAdmin;
    this.plans = plans;
    this.now = now;
    this.cfg = { ...FASTPATH_DEFAULTS, mode: 'report', tenants: {}, hubSlug: 'hub', ...config };
    this.cfg.turn = { ...TURN_DEFAULTS, ...(config.turn || {}) };
    this.client =
      client ||
      (tenantJwt
        ? new GatewayToolClient({ url: gatewayUrl, tenantJwt, fetch: fetchImpl, now })
        : null);
    this.running = new Set();
    this.pending = new Map();
    this.last = {};
  }

  get tenantSlugs() {
    return Object.entries(this.cfg.tenants)
      .filter(([, t]) => t.enabled)
      .map(([slug]) => slug);
  }

  get enabled() {
    return Boolean(this.client) && this.tenantSlugs.length > 0 && this.cfg.enabled !== false;
  }

  aliasesFor(slug) {
    const map = this.cfg.personaAliases;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    return (map && map[slug]) || {};
  }

  async run() {
    const out = {};
    for (const slug of this.tenantSlugs) {
      try {
        out[slug] = await this.runTenant(slug);
      } catch (err) {
        out[slug] = { error: err.message };
        log.warn('fast path tenant failed', { slug, error: err.message });
      }
    }
    this.last = out;
    return out;
  }

  /** Webhook entry: run the tenant now (or once the current run ends); the pipeline is the same. */
  async poke(slug, { cardId = null, trigger = 'hook' } = {}) {
    if (this.running.has(slug)) {
      this.pending.set(slug, { cardId, trigger });
      return { queued: true };
    }
    return this.runTenant(slug, { trigger, focus: cardId });
  }

  async runTenant(slug, { mode: modeOverride, trigger = 'schedule', focus = null } = {}) {
    const t = this.cfg.tenants[slug];
    if (!this.client)
      throw Object.assign(new Error('fast path disabled: no tenant JWT signing key'), {
        status: 503,
      });
    if (!t)
      throw Object.assign(new Error(`tenant ${slug} has no sweep entry (SWEEP_TENANTS)`), {
        status: 404,
      });
    const mode = modeOverride || t.mode || this.cfg.mode;
    if (this.running.has(slug)) return { skipped: 'running' };
    this.running.add(slug);
    const runId = randomUUID();
    const counts = {
      projects: 0,
      boardsSeen: 0,
      boards: 0,
      cards: 0,
      changed: 0,
      events: 0,
      wakes: 0,
      suppressed: 0,
      writes: 0,
      errors: 0,
      modelCalls: 0,
      rules: {},
    };
    const budget = { wakesLeft: this.cfg.turn.maxPerRun };
    const boards = [];
    const boardErrors = [];
    const suppressions = [];
    const skipped = [];
    let error = null;
    const started = this.now();
    try {
      const seen = await projectBoards(this.client, slug);
      counts.projects = seen.projects;
      counts.boardsSeen = seen.boards.length;
      for (const b of seen.boards) {
        try {
          const r = await this.checkBoard(slug, {
            boardId: b.boardId,
            mode,
            runId,
            counts,
            budget,
            focus,
            suppressions,
            skipped,
          });
          if (r) boards.push(r);
        } catch (err) {
          counts.errors++;
          boardErrors.push({ boardId: b.boardId, error: err.message.slice(0, 300) });
          log.warn('fast path board failed', {
            slug,
            runId,
            boardId: b.boardId,
            error: err.message,
          });
        }
      }
    } catch (err) {
      counts.errors++;
      error = err.message;
      log.warn('fast path failed', { slug, runId, error: err.message });
    } finally {
      this.running.delete(slug);
    }
    // A schedule tick that only skipped boards stays quiet. A comment hook or a focused
    // run records data.skipped even when that is the only thing found.
    const auditSkips =
      skipped.length > 0 && (String(trigger).startsWith('hook:') || Boolean(focus));
    const skippedAudit = auditSkips ? skipped.slice(0, 20) : null;
    const result = {
      runId,
      mode,
      trigger,
      counts,
      boards,
      ...(error ? { error } : {}),
      ...(boardErrors.length ? { boardErrors } : {}),
      ...(skippedAudit ? { skipped: skippedAudit } : {}),
    };
    if (counts.events || counts.errors || suppressions.length || auditSkips) {
      await this.audit.append({
        slug,
        event: 'fastpath.run',
        actor: 'control-api',
        subject: runId,
        data: {
          runId,
          mode,
          trigger,
          focus,
          counts,
          durationMs: this.now() - started,
          ...(suppressions.length ? { suppressions: auditSuppressions(suppressions) } : {}),
          ...(skippedAudit ? { skipped: skippedAudit } : {}),
          ...(error ? { error } : {}),
          ...(boardErrors.length ? { boardErrors: boardErrors.slice(0, 20) } : {}),
        },
      });
    }
    const again = this.pending.get(slug);
    if (again) {
      this.pending.delete(slug);
      setTimeout(
        () =>
          this.runTenant(slug, { trigger: again.trigger, focus: again.cardId }).catch((err) =>
            log.warn('fast path re-run failed', { slug, error: err.message }),
          ),
        0,
      ).unref?.();
    }
    return result;
  }

  async checkBoard(
    slug,
    { boardId, mode, runId, counts, budget, focus, suppressions = [], skipped = [] },
  ) {
    const summary = await this.client.call(slug, 'planka_board_summary', {
      boardId,
      withComments: true,
    });
    const skip = (reason) => {
      const cardId = focus && (summary.cards || []).some((c) => c && c.id === focus) ? focus : null;
      skipped.push({
        boardId,
        boardName: String(summary?.board?.name || ''),
        reason,
        ...(cardId ? { cardId } : {}),
      });
      return null;
    };
    if (slug === this.cfg.hubSlug && mode === 'act' && this.needsAdmin?.handleBoardCards) {
      try {
        await this.needsAdmin.handleBoardCards({
          slug,
          boardId,
          summary,
          focus: focus || '',
          trigger: 'event',
          loadComments: async (card) => {
            const doc = await this.client.call(slug, 'planka_list_comments', {
              cardId: card.id,
              limit: this.cfg.commentsPerCard,
            });
            return (doc?.comments || []).map(commentRecord);
          },
        });
      } catch (err) {
        log.warn('fast path needs-admin card check failed', { slug, boardId, error: err.message });
      }
    }
    // No epic card, or the epic is done. state.parent === "EPIC" is not this check.
    // A human comment here is not woken; hook and focus runs audit the reason.
    if (!summary.epic && !(slug === this.cfg.hubSlug && (summary.cards || []).some(assistantOwned)))
      return skip('noEpic');
    if (summary.epic?.state?.status === 'done') return skip('done');
    counts.boards++;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const cards = (summary.cards || []).filter((c) => c && c.id);
    counts.cards += cards.length;
    const aliases = this.aliasesFor(slug);
    const agents = knownAgentsOf(summary, aliases);
    const cursors = await this.cursors(slug, boardId);
    const now = this.now();
    const events = [];
    const touched = new Map(); // cardId -> { lastSeenAt, lastCommentId }
    const commentsByCard = new Map(); // cardId -> commentRecord[]
    for (const c of cards) {
      const cur = cursors.get(c.id);
      const lastAt = c.lastComment?.at || null;
      if (!cur) {
        // First sighting: baseline, never wake for history.
        touched.set(c.id, {
          lastSeenAt: lastAt || new Date(now).toISOString(),
          lastCommentId: null,
          lastWakeAt: null,
          insert: true,
        });
        continue;
      }
      const changed = lastAt && Number.isFinite(ms(lastAt)) && ms(lastAt) > ms(cur.lastSeenAt || 0);
      if (!changed && focus !== c.id) continue;
      counts.changed++;
      const doc = await this.client.call(slug, 'planka_list_comments', {
        cardId: c.id,
        limit: this.cfg.commentsPerCard,
      });
      const comments = (doc?.comments || []).map(commentRecord);
      commentsByCard.set(c.id, comments);
      // #70: Route verified Planka card approval comments (`## APPROVE PLAN N` / `## REJECT PLAN N`)
      // through PlansService.handleApproval (live Keycloak hub-admin verification via chatIdentities).
      if (slug === this.cfg.hubSlug && this.plans?.handleApproval) {
        for (const cm of comments) {
          if (!parseCardPlanCommand(cm.text)) continue;
          const isNew =
            !cur.lastSeenAt ||
            (Number.isFinite(ms(cm.at)) && ms(cm.at) > ms(cur.lastSeenAt)) ||
            (focus === c.id && cm.id && cm.id !== cur.lastCommentId);
          if (!isNew) continue;
          try {
            const approval = await this.plans.handleApproval({
              provider: 'planka',
              messageId: String(cm.id || `${c.id}:${cm.at || now}`),
              cardId: String(c.id),
              authorProviderUserId: String(cm.authorUserId || cm.by || ''),
              text: cm.text,
              postedAt: cm.at || new Date(now).toISOString(),
            });
            if (approval?.handled && approval.ok && typeof this.plans.drainOutbox === 'function') {
              setImmediate(() => {
                this.plans.drainOutbox().catch((err) => {
                  log.warn('planka card approval outbox drain failed', {
                    cardId: c.id,
                    error: err.message,
                  });
                });
              });
            }
          } catch (err) {
            log.warn('planka card plan approval check failed', {
              cardId: c.id,
              error: err.message,
            });
          }
        }
      }
      const owner = agentFor({ cardId: c.id }, summary, aliases);
      const dropped = [];
      const routingCard =
        slug === this.cfg.hubSlug && this.cfg.assistantRoute !== 'off'
          ? c
          : {
              ...c,
              state: {
                ...c.state,
                owner_type: c.state?.owner_type === 'assistant' ? null : c.state?.owner_type,
              },
            };
      if (slug === this.cfg.hubSlug && this.cfg.assistantRoute === 'shadow') {
        for (const e of classifyComments(c, comments, {
          cursorAt: cur.lastSeenAt,
          cursorId: cur.lastCommentId,
          owner,
          agents,
          aliases,
        })) {
          await this.audit.append({
            slug,
            event: 'event.shadow',
            actor: 'control-api',
            subject: c.id,
            data: {
              cardId: c.id,
              boardId,
              commentId: e.commentId,
              event: e.event,
              origin: cardOrigin(c),
            },
          });
        }
      }
      const fresh = classifyComments(
        this.cfg.assistantRoute === 'shadow'
          ? {
              ...routingCard,
              state: {
                ...routingCard.state,
                owner_type: c.state?.owner_type === 'assistant' ? null : c.state?.owner_type,
              },
            }
          : routingCard,
        comments,
        {
          cursorAt: cur.lastSeenAt,
          cursorId: cur.lastCommentId,
          owner,
          agents,
          aliases,
          dropped,
          assistantRouting: slug === this.cfg.hubSlug && this.cfg.assistantRoute === 'live',
        },
      );
      for (const row of dropped) {
        counts.suppressed++;
        suppressions.push(row);
      }
      for (const e of fresh)
        events.push({
          ...e,
          card: c.name || c.id,
          cardNo: c.state?.card || null,
          list: c.list,
          personaOwner: owner,
        });
      const newest = comments.reduce((m, x) => (!m || ms(x.at) > ms(m.at) ? x : m), null);
      const seenAt =
        newest && Number.isFinite(ms(newest.at)) ? isoOf(newest.at) : lastAt || cur.lastSeenAt;
      touched.set(c.id, {
        lastSeenAt: seenAt,
        lastCommentId: newest?.id || cur.lastCommentId || null,
        lastWakeAt: cur.lastWakeAt || null,
        insert: false,
      });
    }
    counts.events += events.length;
    for (const e of events) counts.rules[e.rule] = (counts.rules[e.rule] || 0) + 1;
    const wakes = coalesceEvents(events);

    // In-flight turns (queued or dispatched run-turn for the card) suppress a second wake.
    let inflight = new Set();
    if (wakes.length && this.directives?.list) {
      try {
        const rows = [
          ...(await this.directives.list(slug, { status: 'queued', limit: 200 })),
          ...(await this.directives.list(slug, { status: 'dispatched', limit: 200 })),
        ];
        inflight = new Set(
          rows
            .filter((d) => d.type === 'run-turn')
            .map((d) => d.params?.cardId || d.ticket)
            .filter(Boolean),
        );
      } catch (err) {
        log.warn('fast path in-flight lookup failed', { slug, error: err.message });
      }
    }
    const hubSlug = this.cfg.hubSlug || 'hub';
    const mentionReady =
      slug === hubSlug && this.mentionQueue && typeof this.mentionQueue.enqueue === 'function';
    // Fail-closed wake targets (accepted on #1378): on the hub, a run-turn may address only
    // `main` (the gateway persona behind the hub tenant API key) or a persona with an unrevoked
    // hub-agent token — the tokens-table source `Conversations.knownHubPersonas()` reads, plus
    // that one fallback. Board names never widen it, so `operator-seat` (ADR-006: attended
    // tooling, not a persona) stays suppressed. A roster read that throws fails this board
    // before cursors advance, so the wake retries next tick. Spokes keep the board check above.
    const hubRoster =
      slug === hubSlug && wakes.some((w) => w.via !== 'mention')
        ? await this.hubAgentRoster()
        : null;
    let writes = 0;
    for (const w of wakes) {
      const cardObj = cards.find((c) => c.id === w.cardId) || null;
      const prRef = extractPrRefFromCard(cardObj, commentsByCard.get(w.cardId) || []);
      if (prRef && (this.delegatedFollowup || this.github)) {
        try {
          w.prEvidence = this.delegatedFollowup
            ? await this.delegatedFollowup.evaluatePrEvidence(prRef)
            : await resolveFreshPrEvidence({
                github: this.github,
                repo: prRef.repo,
                prNumber: prRef.prNumber,
              });
        } catch (err) {
          w.prEvidence = await resolveFreshPrEvidence({
            github: null,
            repo: prRef.repo,
            prNumber: prRef.prNumber,
          });
          log.warn('fast path fresh PR evidence check failed', {
            slug,
            cardId: w.cardId,
            repo: prRef.repo,
            prNumber: prRef.prNumber,
            error: err?.message || 'unknown',
          });
        }
        if (this.delegatedFollowup && w.prEvidence) {
          await this.delegatedFollowup
            .handleCardPrEvidence({
              slug,
              cardId: w.cardId,
              prEvidence: w.prEvidence,
              ownerAgent: w.personaOwner || w.target || '',
            })
            .catch((err) =>
              log.warn('fast path delegated followup notify failed', {
                slug,
                cardId: w.cardId,
                error: err?.message || 'unknown',
              }),
            );
        }
      }
      const cur = cursors.get(w.cardId);
      const st = touched.get(w.cardId);
      const mentionWake = w.via === 'mention' && mentionReady;
      let unroutable = false;
      if (w.via === 'mention' && !mentionReady) {
        w.suppressed = 'assistant-unconfigured';
      }
      if (!w.suppressed && !mentionWake && inflight.has(w.cardId)) w.suppressed = 'in-flight';
      else if (
        !w.suppressed &&
        !mentionWake &&
        cur?.lastWakeAt &&
        now - ms(cur.lastWakeAt) < this.cfg.cooldownSeconds * 1000
      )
        w.suppressed = 'cooldown';
      else if (!w.suppressed && !mentionWake && !AGENT_ID_RE.test(w.target || ''))
        w.suppressed = 'invalid-agent';
      else if (!w.suppressed && !mentionWake && !agents.includes(w.target))
        w.suppressed = 'unknown-agent';
      else if (!w.suppressed && !mentionWake && hubRoster && !hubRoster.has(w.target || '')) {
        w.suppressed = 'unknown-agent';
        unroutable = true;
      } else if (!w.suppressed && mode === 'act' && budget.wakesLeft <= 0) w.suppressed = 'cap';
      if (w.suppressed) {
        if (w.via === 'mention') touched.delete(w.cardId); // retry on the next tick; the queue dedupes replays
        counts.suppressed++;
        suppressions.push(
          suppression(w.suppressed, {
            cardId: w.cardId,
            rule: w.rule,
            target: w.target,
            detail: unroutable
              ? `${w.target} is not a routable hub agent (main or a persona with an unrevoked hub-agent token)`
              : w.detail,
          }),
        );
        continue;
      }
      if (mentionWake && mode === 'act') {
        budget.wakesLeft--;
        try {
          const row = cardEventRow({
            card: cards.find((c) => c.id === w.cardId),
            boardId,
            commentId: w.commentId,
            event: w.event,
            rule: w.rule,
            at: w.at,
          });
          row.caps.merged = w.merged;
          if (w.prEvidence) {
            row.caps.prEvidence = {
              repo: w.prEvidence.repo,
              prNumber: w.prEvidence.prNumber,
              prState: w.prEvidence.prState,
              headSha: w.prEvidence.headSha,
              disposition: w.prEvidence.disposition,
              allowWaitingOnReviewer: w.prEvidence.allowWaitingOnReviewer,
              ...(w.prEvidence.blocker ? { blocker: w.prEvidence.blocker } : {}),
              ...(w.prEvidence.nextAction ? { nextAction: w.prEvidence.nextAction } : {}),
            };
          }
          const queued = await this.mentionQueue.enqueueEvent(row);
          await this.audit.append({
            slug,
            event: 'event.queued',
            actor: 'control-api',
            subject: queued.postId || row.postId,
            data: { cardId: w.cardId, event: w.event, merged: queued.merged || 1 },
          });
          if (!queued?.postId || (!queued.inserted && queued.status === 'full')) {
            touched.delete(w.cardId);
            w.suppressed = 'assistant-enqueue';
            counts.suppressed++;
            suppressions.push(
              suppression('assistant-enqueue', {
                cardId: w.cardId,
                rule: w.rule,
                target: HUB_ADMIN_ASSISTANT,
                detail: queued?.status || 'enqueue failed',
              }),
            );
            continue;
          }
          w.mentionId = queued.postId;
          w.target = HUB_ADMIN_ASSISTANT;
          w.wokeAt = new Date(now).toISOString();
          counts.wakes++;
          if (st) st.lastWakeAt = w.wokeAt;
        } catch (err) {
          w.turnError = err.message;
          touched.delete(w.cardId);
          w.suppressed = 'assistant-enqueue';
          counts.errors++;
          counts.suppressed++;
          suppressions.push(
            suppression('assistant-enqueue', {
              cardId: w.cardId,
              rule: w.rule,
              target: HUB_ADMIN_ASSISTANT,
              detail: err.message,
            }),
          );
          log.warn('fast path assistant wake failed', {
            slug,
            boardId,
            cardId: w.cardId,
            rule: w.rule,
            error: err.message,
          });
          continue;
        }
      } else if (!mentionWake && mode === 'act' && this.directives) {
        budget.wakesLeft--;
        const turn = this.cfg.turn;
        const tools = [...new Set(turn.tools)].sort();
        const correlationId = `sweep:${slug}:${w.cardId}:${now}`;
        const params = {
          agent: w.target,
          cardId: w.cardId,
          boardId,
          rule: w.rule,
          timeoutSeconds: turn.timeoutSeconds,
          tools,
          model: turn.model,
          correlationId,
          message: renderTurnMessage(w, summary, {
            correlationId,
            tools,
            model: turn.model,
            timeoutSeconds: turn.timeoutSeconds,
          }),
        };
        try {
          const d = await this.directives.create(
            slug,
            {
              type: 'run-turn',
              reason: `fast path ${w.rule} on ${w.cardNo || w.cardId}`,
              ticket: w.cardNo || w.cardId,
              params,
            },
            { requester: 'control-api' },
          );
          w.directiveId = d?.id || null;
          w.correlationId = correlationId;
          w.wokeAt = new Date(now).toISOString();
          counts.wakes++;
          if (st) st.lastWakeAt = w.wokeAt;
        } catch (err) {
          w.turnError = err.message;
          w.suppressed = 'turn-error';
          counts.errors++;
          counts.suppressed++;
          suppressions.push(
            suppression('turn-error', {
              cardId: w.cardId,
              rule: w.rule,
              target: w.target,
              detail: err.message,
            }),
          );
          log.warn('fast path run-turn failed', {
            slug,
            boardId,
            cardId: w.cardId,
            rule: w.rule,
            error: err.message,
          });
          continue;
        }
      }
      if (mode !== 'report') {
        try {
          await this.client.call(slug, 'planka_create_comment', {
            cardId: w.cardId,
            text: renderFastPathComment(w, {
              wokeAt: w.wokeAt || null,
              directiveId: w.directiveId || null,
              mentionId: w.mentionId || null,
              mode,
              runId,
            }),
          });
          writes++;
        } catch (err) {
          counts.errors++;
          log.warn('fast path comment failed', { slug, cardId: w.cardId, error: err.message });
        }
      }
    }
    counts.writes += writes;
    for (const [cardId, st] of touched) await this.saveCursor(slug, boardId, cardId, st);
    return {
      id: boardId,
      name: summary.board?.name || '',
      events: events.length,
      wakes: wakes.map((w) => ({
        rule: w.rule,
        cardId: w.cardId,
        card: w.cardNo || w.card,
        target: w.target,
        by: w.by,
        at: w.at,
        merged: w.merged,
        directiveId: w.directiveId || null,
        mentionId: w.mentionId || null,
        correlationId: w.correlationId || null,
        wokeAt: w.wokeAt || null,
        suppressed: w.suppressed || null,
        turnError: w.turnError || null,
        ...(w.prEvidence
          ? {
              prEvidence: {
                repo: w.prEvidence.repo,
                prNumber: w.prEvidence.prNumber,
                prState: w.prEvidence.prState,
                headSha: w.prEvidence.headSha,
                disposition: w.prEvidence.disposition,
                allowWaitingOnReviewer: w.prEvidence.allowWaitingOnReviewer,
              },
            }
          : {}),
      })),
    };
  }

  /**
   * Hub routable agents: `main` plus every persona with an unrevoked hub-agent token.
   * Same tokens-table read as conversations.knownHubPersonas. Board assignees never widen it.
   */
  async hubAgentRoster() {
    const { rows } = await this.pool.query(
      `SELECT persona FROM tokens WHERE kind = $1 AND slug = $2 AND revoked_at IS NULL`,
      ['hub-agent', this.cfg.hubSlug || 'hub'],
    );
    return new Set([
      HUB_SEAT_FALLBACK,
      ...rows.map((r) => r.persona).filter((p) => typeof p === 'string' && AGENT_ID_RE.test(p)),
    ]);
  }

  async cursors(slug, boardId) {
    const { rows } = await this.pool.query(
      `SELECT card_id AS "cardId", last_seen_at AS "lastSeenAt", last_comment_id AS "lastCommentId", last_wake_at AS "lastWakeAt" FROM project_fastpath WHERE slug = $1 AND board_id = $2`,
      [slug, boardId],
    );
    return new Map(
      rows.map((r) => [
        r.cardId,
        {
          lastSeenAt: isoOf(r.lastSeenAt),
          lastCommentId: r.lastCommentId || null,
          lastWakeAt: isoOf(r.lastWakeAt),
        },
      ]),
    );
  }

  async saveCursor(slug, boardId, cardId, st) {
    if (st.insert) {
      await this.pool.query(
        `INSERT INTO project_fastpath (slug, board_id, card_id, last_seen_at, last_comment_id, last_wake_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, now())`,
        [slug, boardId, cardId, st.lastSeenAt, st.lastCommentId, st.lastWakeAt],
      );
    } else {
      await this.pool.query(
        `UPDATE project_fastpath SET last_seen_at = $4, last_comment_id = $5, last_wake_at = $6, updated_at = now() WHERE slug = $1 AND board_id = $2 AND card_id = $3`,
        [slug, boardId, cardId, st.lastSeenAt, st.lastCommentId, st.lastWakeAt],
      );
    }
  }
}
