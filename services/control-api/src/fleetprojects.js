// Fleet projects read model for the hub Pulse Projects page (docs/plan/hub-pulse-plan.md section 3 page 4,
// 4.5 `fleet-projects`, card HP03): the sweep's read model (Sweep.projects, the code behind
// GET /api/tenants/:slug/projects) for every swept tenant, reduced to counts per tenant x board: cards by
// list, waiting on a human (count and oldest age), stalled, over estimate / over cap, runners in flight.
// Metrics only. A board row is built field by field from FLEET_PROJECT_FIELDS, so a card title, a
// description, a comment text or a finding's detail cannot reach the answer whatever the snapshot holds
// (the board name and its STATE numbers are not card text and stay). A tenant whose read fails is listed
// with its reason; without SWEEP_TENANTS and the tenant JWT key the route is 503.

import { pickColumns, reasonOf } from './fleetread.js';
import { HttpError } from './http.js';
import { reviewListKind } from './review-list-compat.js';
import { boardProfile, isHumanGate, LISTS } from './sweep.js';

/** The only fields a board row may carry (the schema-level allowlist; tests assert nothing else appears). */
export const FLEET_PROJECT_FIELDS = Object.freeze([
  'tenant',
  'boardId',
  'boardName',
  'projectId',
  'profile',
  'phase',
  'status',
  'mode',
  'sweptAt',
  'cards',
  'byList',
  'waitingOnHuman',
  'oldestWaitingHours',
  'stalled',
  'findings',
  'rules',
  'overEstimate',
  'overCap',
  'estimateUsd',
  'capUsd',
  'windowSpendUsd',
  'runnersInFlight',
]);

/** Field names that would carry card text; never in FLEET_PROJECT_FIELDS (asserted by the tests). */
export const FORBIDDEN_PROJECT_FIELDS = Object.freeze([
  'name',
  'title',
  'card',
  'cardName',
  'description',
  'text',
  'comment',
  'comments',
  'lastComment',
  'detail',
  'body',
]);

/** `fleet-projects` dataset columns (shape=rows): standard lists by role, the rest as one JSON column. */
export const FLEET_PROJECT_COLUMNS = Object.freeze([
  'tenant',
  'board_id',
  'board_name',
  'project_id',
  'profile',
  'phase',
  'status',
  'mode',
  'swept_at',
  'cards',
  'cards_backlog',
  'cards_in_progress',
  'cards_qa',
  'cards_question',
  'cards_blockers',
  'cards_human_review',
  'cards_done',
  'cards_other',
  'list_counts',
  'waiting_on_human',
  'oldest_waiting_hours',
  'stalled',
  'findings',
  'over_estimate',
  'over_cap',
  'estimate_usd',
  'cap_usd',
  'window_spend_usd',
  'runners_in_flight',
  'snapshot_at',
]);

// Rules that mean "this card stopped moving" (escalated findings count too).
const STALL_RULES = new Set([
  'NO_REPORT',
  'STOPPED_NO_REPORT',
  'HUMAN_NO_MENTION',
  'HUMAN_WAIT',
  'QUESTION_WAIT',
  'QA_WAIT',
  'CODER_FAILED',
  'OVERDUE',
]);
const IN_FLIGHT = ['queued', 'running'];
const ROLE_COLUMNS = Object.freeze({
  [LISTS.backlog]: 'cards_backlog',
  [LISTS.inProgress]: 'cards_in_progress',
  [LISTS.qa]: 'cards_qa',
  [LISTS.question]: 'cards_question',
  [LISTS.blockers]: 'cards_blockers',
  [LISTS.humanReview]: 'cards_human_review',
  [LISTS.done]: 'cards_done',
});
const HOUR = 3_600_000;

const num = (v) =>
  v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
const text = (v) => (typeof v === 'string' && v ? v : null);
const ms = (v) => (v ? new Date(v).getTime() : NaN);

/** Hours a waiting card has waited: its last non-sweep comment, else its last update, else creation. */
function waitedHours(card, nowMs) {
  const ref =
    (card.lastComment && card.lastComment.shape !== 'SWEEP' ? card.lastComment.at : null) ||
    card.updatedAt ||
    card.createdAt;
  const t = ms(ref);
  return Number.isFinite(t) ? Math.max(0, (nowMs - t) / HOUR) : null;
}

/** Runners (queued / running) linked to a card of the board by card id or STATE card number. */
function runnersOnBoard(cards, runners) {
  const ids = new Set(cards.map((c) => c.id));
  const nos = new Set(
    cards.map((c) => (typeof c.state?.card === 'string' ? c.state.card : null)).filter(Boolean),
  );
  return runners.filter((r) => {
    if (r.cardId && ids.has(String(r.cardId))) return true;
    const t = String(r.ticket || '');
    return (
      ids.has(t) || nos.has(t) || [...nos].some((n) => t.endsWith(`#${n}`) || t.endsWith(`/${n}`))
    );
  }).length;
}

/** One sweep board (Sweep.projects board entry) -> a metrics-only row, built only from FLEET_PROJECT_FIELDS. */
export function boardRow(slug, b, { runners = null, nowMs = Date.now() } = {}) {
  const epic = b.epic || null;
  const state = epic?.state && typeof epic.state === 'object' ? epic.state : {};
  const profile = boardProfile(b.lists);
  const role = (name) => profile?.roles?.[name] || name;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const cards = (b.cards || []).filter((c) => c && c.id && (!epic || c.id !== epic.id));
  const byList = {};
  for (const l of b.lists || []) if (typeof l?.name === 'string') byList[l.name] = 0;
  for (const c of cards) if (typeof c.list === 'string') byList[c.list] = (byList[c.list] || 0) + 1;
  const waiting = cards.filter((c) => role(c.list) !== LISTS.done && isHumanGate(c, role(c.list)));
  const ages = waiting.map((c) => waitedHours(c, nowMs)).filter((h) => h !== null);
  const findings = Array.isArray(b.findings) ? b.findings : [];
  const rules = {};
  for (const f of findings)
    if (typeof f?.rule === 'string') rules[f.rule] = (rules[f.rule] || 0) + 1;
  const stalled = new Set(
    findings.filter((f) => STALL_RULES.has(f?.rule) || f?.escalate === true).map((f) => f.cardId),
  );
  const row = {
    tenant: slug,
    boardId: String(b.board?.id ?? ''),
    boardName: text(b.board?.name),
    projectId: text(b.board?.projectId),
    profile: profile?.name || null,
    phase: text(state.phase),
    status: text(state.status),
    mode: text(b.mode),
    sweptAt: text(b.sweptAt),
    cards: cards.length,
    byList,
    waitingOnHuman: waiting.length,
    oldestWaitingHours: ages.length ? Math.round(Math.max(...ages) * 10) / 10 : null,
    stalled: stalled.size,
    findings: findings.length,
    rules,
    overEstimate: Boolean(rules.OVER_ESTIMATE || rules.OVER_CAP),
    overCap: Boolean(rules.OVER_CAP),
    estimateUsd: num(state.estimate_usd),
    capUsd: num(state.cap_usd),
    windowSpendUsd: num(b.windowSpendUsd),
    runnersInFlight: runners ? runnersOnBoard(b.cards || [], runners) : null,
  };
  return Object.fromEntries(FLEET_PROJECT_FIELDS.map((k) => [k, row[k]]));
}

export class FleetProjects {
  constructor({ sweep, runners = null, now = Date.now }) {
    this.sweep = sweep;
    this.runners = runners;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.sweep?.enabled);
  }

  /** Runners in flight by tenant slug, or { error }. */
  async inFlight() {
    if (!this.runners?.list) return { error: 'runners are not configured' };
    try {
      const rows = [];
      for (const status of IN_FLIGHT)
        rows.push(...(await this.runners.list({ status, limit: 500 })));
      const bySlug = {};
      // biome-ignore-start lint/suspicious/noAssignInExpressions: assignment expression is intentional
      for (const r of rows)
        (bySlug[r.slug || ''] ||= []).push({ cardId: r.cardId ?? null, ticket: r.ticket ?? null });
      // biome-ignore-end lint/suspicious/noAssignInExpressions: assignment expression is intentional
      return { value: bySlug };
    } catch (err) {
      return { error: reasonOf(err, 'runners unreadable') };
    }
  }

  /** The default shape: { generatedAt, tenants: [{slug, mode, sweptAt, runnersInFlight, boards, unavailable?}], unavailable }. */
  async read() {
    if (!this.enabled)
      throw new HttpError(503, 'fleet projects unavailable', {
        reason: 'project sweep not configured (SWEEP_TENANTS and the tenant JWT signing key)',
      });
    const nowMs = this.now();
    const flight = await this.inFlight();
    const unavailable = flight.error ? { runners: flight.error } : {};
    const tenants = [];
    for (const slug of [...this.sweep.tenantSlugs].sort()) {
      const runners = flight.value ? flight.value[slug] || [] : null;
      try {
        const p = await this.sweep.projects(slug, { history: 1 });
        const boards = (p.boards || [])
          .map((b) => boardRow(slug, b, { runners, nowMs }))
          .sort((a, b) => String(a.boardName).localeCompare(String(b.boardName)));
        tenants.push({
          slug,
          mode: text(p.mode),
          sweptAt: text(p.sweptAt),
          runnersInFlight: runners ? runners.length : null,
          boards,
        });
      } catch (err) {
        tenants.push({
          slug,
          mode: null,
          sweptAt: null,
          runnersInFlight: runners ? runners.length : null,
          boards: [],
          unavailable: reasonOf(err, 'sweep read model unreadable'),
        });
      }
    }
    return { generatedAt: new Date(nowMs).toISOString(), tenants, unavailable };
  }

  /** shape=rows: the `fleet-projects` dataset, one row per tenant x board. */
  rows(out) {
    const rows = [];
    for (const t of out.tenants) {
      for (const b of t.boards) {
        const byRole = Object.fromEntries(Object.values(ROLE_COLUMNS).map((c) => [c, 0]));
        let other = 0;
        const profile = b.profile
          ? boardProfile(Object.keys(b.byList).map((name) => ({ name })))
          : null;
        for (const [list, n] of Object.entries(b.byList)) {
          const mappedRole =
            profile?.roles?.[list] || (reviewListKind(list) !== null ? LISTS.humanReview : list);
          const col = ROLE_COLUMNS[mappedRole];
          if (col) byRole[col] += n;
          else other += n;
        }
        rows.push(
          pickColumns(
            {
              tenant: b.tenant,
              board_id: b.boardId,
              board_name: b.boardName,
              project_id: b.projectId,
              profile: b.profile,
              phase: b.phase,
              status: b.status,
              mode: b.mode,
              swept_at: b.sweptAt,
              cards: b.cards,
              ...byRole,
              cards_other: other,
              list_counts: JSON.stringify(b.byList),
              waiting_on_human: b.waitingOnHuman,
              oldest_waiting_hours: b.oldestWaitingHours,
              stalled: b.stalled,
              findings: b.findings,
              over_estimate: b.overEstimate,
              over_cap: b.overCap,
              estimate_usd: b.estimateUsd,
              cap_usd: b.capUsd,
              window_spend_usd: b.windowSpendUsd,
              runners_in_flight: b.runnersInFlight,
              snapshot_at: out.generatedAt,
            },
            FLEET_PROJECT_COLUMNS,
          ),
        );
      }
    }
    return rows;
  }
}
