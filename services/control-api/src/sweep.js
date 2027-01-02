// Deterministic project sweep (plan C20, PRD 5.6, D11, D15): an in-process schedule that, per
// tenant with a sweep entry, mints its own tenant JWT (the Control API is the issuer), reads every
// active project board through the governed gateway (mcp-planka read tools) and evaluates the
// rule table from data alone. No model is ever called: a quiet spoke costs nothing to supervise.
//
//   report  read, evaluate, persist, audit; writes nothing to the board (canary soak)
//   comment + one `## SWEEP <rule>` comment per new finding, window spend into the EPIC STATE block
//   act     + one bounded turn per fresh recoverable stall, and OWNS_OVERLAP / escalated cards moved
//           to Human Review without mentioning the assistant or EPIC human
//
// Spend is tracked, never enforced (Casey 2026-10-06): OVER_ESTIMATE and OVER_CAP are warnings
// (action `warn`): one `## SWEEP` comment and the over-estimate label, no turn, no move, and they do
// not count towards the third-finding escalation. A project is never halted for its cost.
//
// A recoverable stall (action `turn`, flag `stall`) is NO_REPORT, STOPPED_NO_REPORT, OVERDUE,
// CODER_FAILED, QUESTION_WAIT, QA_WAIT, REVIEW_WAIT or NEAR_DONE on a card that is not already a
// human gate. A card runners_create would refuse for a missing brief field, needs_split,
// or a timeout outside 60..3600 is UNDISPATCHABLE (`undispatchable: missing …`),
// not a stall and not intentionally idle. That ceiling stays 3600. The hub chart
// ceiling matches it (runners.timeoutSeconds 3600). A deployment that sets a
// lower RUNNER_TIMEOUT_SECONDS still refuses a longer card, and this sweep does
// not lower the 3600 bound to match. A merged pull request named by the runner row or by
// STATE `pr` moves the card to Done. A github URL in the description prose is not that link.
// REVIEW_WAIT (2026-11-09) is the reviewer seat's clock on a QA card: a reviewer
// DISPATCH older than reviewWaitMinutes with no ## REVIEW for that pull-request head. Its answer
// is one gateway reviewer sub-agent (section 5 of the card), never a run-turn and never a human
// mention. On an assistant-owned card (hub admin kit, HK-D14, PRD 6.12) the wait is instead a
// `card.review-wait` event row for the hub-admin assistant, the DISPATCH_NO_REPORT shape: no
// reviewer sub-agent, no Blockers move, no run-turn. OVERDUE stays off QA (a stale build due
// date is not a QA finding and never spends maxFindingsPerCard) on every card.
// Act mode does not wake a card in Human Review, owned by a human, or marked needs-human, and it
// does not issue the sweep turn that could move that card (action `stop`). HUMAN_NO_MENTION and
// HUMAN_WAIT are that gate (flag `human-only`). OWNS_OVERLAP and the third finding on a card stay a
// Human Review move without a mention, with no turn (O2). The EPIC human is a `human:` line
// on the comment, never an @mention. The hourly unblock pass handles the remaining gate queue.

import { randomUUID } from 'node:crypto';
import { PERSONA_RE } from './auth.js';
import {
  cardContentHash,
  cardTaskText,
  DISPATCH_TIMEOUT_MAX,
  dispatchGaps,
  postSubagentReport,
  undispatchableDetail,
} from './card-dispatch.js';
import { assistantOwned, cardEventRow } from './card-events.js';
import { SLUG_RE } from './config.js';
import {
  ACTIVE_STATES,
  classifyDispatchOutcome,
  normalizeRunnerStatus,
} from './dispatch-outcome.js';
import {
  classifyIssueFollow,
  issueUrlFromCard,
  parseFollowCursor,
  renderIssueFollowComment,
} from './issue-follow.js';
import { log } from './log.js';
import { cardStateObject } from './model-tiers.js';
import { resolvePersona } from './persona-alias.js';
import { classifyRunnerFailure } from './reporting.js';
import { reviewDisposition, workingListFor } from './review-hold.js';
import { resolveReviewLists, reviewListKind } from './review-list-compat.js';
import { SF_COUNTER_EVENTS } from './sf-counters.js';
import {
  DEFAULT_MACHINE_AUTHORS,
  decisionNeeded,
  digestDue,
  digestMessages,
  followupFor,
  isMachineComment,
  MemoryThreadBindings,
  renderFollowup,
  stallAnchor,
  threadRootFromCard,
  waitingAgeMs,
} from './thread-loop.js';

export { personaId, resolvePersona } from './persona-alias.js';

import { hasLearned, isHarnessReport, REPORT_HARNESS_KINDS } from './report-contract.js';

export const SWEEP_RULES = Object.freeze([
  'NO_REPORT',
  'DISPATCH_NO_REPORT',
  'STOPPED_NO_REPORT',
  'HUMAN_NO_MENTION',
  'HUMAN_WAIT',
  'OVERDUE',
  'OVER_ESTIMATE',
  'OVER_CAP',
  'CODER_FAILED',
  'QUESTION_WAIT',
  'QA_WAIT',
  'REVIEW_WAIT',
  'NEAR_DONE',
  'OWNS_OVERLAP',
  'WRONG_CARD',
  'REPORT_NO_LEARNED',
  'UNDISPATCHABLE',
  'RETURN_TO_WORK',
  'DEPENDENCY_MET',
  'PR_MERGED',
  'CRON_CLOSED',
]);
export const SWEEP_MODES = Object.freeze(['report', 'comment', 'act']);
// Placeholder thresholds (D11): tuned after the pilot; per tenant in SWEEP_TENANTS.
export const DEFAULT_THRESHOLDS = Object.freeze({
  noReportHours: 6,
  humanWaitBusinessDays: 2,
  questionWaitHours: 24,
  qaWaitHours: 24,
  reviewWaitMinutes: 45,
  maxFindingsPerCard: 2,
  reportLookbackHours: 6,
});
// board-conventions list names (spoke-base skill, section 1).
export const LISTS = Object.freeze({
  backlog: 'Backlog',
  inProgress: 'In Progress',
  qa: 'QA',
  question: 'Question',
  blockers: 'Blockers',
  humanReview: 'Human Review',
  done: 'Done',
});
// List sets the rule table knows (a board's active lists must contain every list of one profile, checked in
// order). `roles` maps a list of the profile onto the standard list whose rules it takes; a list without a role
// and without a standard name (Intake, P0 Research, Plan, Ready) is a queue state no rule reads.
//   standard     the board-conventions project board (mcp-planka PROJECT_LISTS)
//   workflow-v1  the hub's `Spoke project workflow v1` / `Website module migration` boards: Review takes the QA
//                rules (QA_WAIT); In Progress, Human Review, Blockers and Done keep their standard rules
// A board matching no profile is skipped and counted (counts.skipped.nonStandard): no rule guesses at lists.
export const BOARD_PROFILES = Object.freeze([
  Object.freeze({
    name: 'standard',
    lists: Object.freeze(Object.values(LISTS)),
    roles: Object.freeze({}),
  }),
  Object.freeze({
    name: 'workflow-v1',
    lists: Object.freeze([
      'Intake',
      'P0 Research',
      'Plan',
      'Ready',
      'In Progress',
      'Review',
      'Human Review',
      'Blockers',
      'Done',
    ]),
    roles: Object.freeze({ Review: LISTS.qa }),
  }),
]);

/** The profile of a planka_board_summary's lists ({ name, roles }), or null for a list set no rule knows. */
export function boardProfile(lists, profiles = BOARD_PROFILES) {
  const entries = Array.isArray(lists) ? lists : [];
  const names = new Set(entries.map((l) => String(l?.name ?? '')));
  const reviewResolution = resolveReviewLists(entries);
  const reviewEntries = entries.filter((l) => reviewListKind(l?.name) !== null);
  const hasReviewList = reviewResolution.state !== 'none' || reviewEntries.length > 0;
  const p = profiles.find((x) =>
    x.lists.every((n) => (n === LISTS.humanReview ? hasReviewList : names.has(n))),
  );
  if (!p) return null;
  const roles = { ...p.roles };
  for (const list of reviewEntries) {
    const name = String(list.name);
    if (name !== LISTS.humanReview) roles[name] = LISTS.humanReview;
  }
  return { name: p.name, roles };
}
// Bounded turn defaults (plan C21): timeout, tool allowlist and budget lane; the Control API's
// directive validation (directives.js RUN_TURN_DEFAULTS / RUN_TURN_* env) is the hard cap.
export const TURN_DEFAULTS = Object.freeze({
  timeoutSeconds: 300,
  model: 'agent', // sentinel: persona chain. RUN_TURN_MODEL / RUN_TURN_AGENT_CHAIN=0 pin litellm/default (server.js)
  tools: Object.freeze([
    'planka_get_card',
    'planka_list_comments',
    'planka_board_summary',
    'planka_create_comment',
    'planka_move_card',
    'planka_update_card',
    'planka_create_card',
  ]),
  maxPerRun: 5,
});
const ENDED = new Set(['succeeded', 'failed', 'timed-out', 'cancelled']);
const HUMAN_REVIEW_RULES = new Set(['OWNS_OVERLAP']);
// Nudges (hub-card-report.v1): a comment only. Never a turn, a stall, an escalation count or a lesson.
const NUDGE_RULES = new Set(['REPORT_NO_LEARNED']);
// Reported, never a step towards the third-finding Human Review move.
const QUIET_RULES = new Set([
  'WRONG_CARD',
  'OVERDUE',
  'UNDISPATCHABLE',
  'RETURN_TO_WORK',
  'DEPENDENCY_MET',
  'PR_MERGED',
  'CRON_CLOSED',
  'REPORT_NO_LEARNED',
]);
const KNOWN_FLAGS = new Set(['stall', 'human-only', 'undispatchable', 'return']);
const DISPATCH_LISTS = new Set([LISTS.backlog, LISTS.inProgress, 'Ready']);
const CRON_CARD_RE = /^(?:WIKI|GUIDE)-/i;
// Cost warnings: commented and labelled only; never a turn, a move, or a step towards escalation.
export const WARN_RULES = Object.freeze(['OVER_ESTIMATE', 'OVER_CAP']);
const WARN = new Set(WARN_RULES);
const HOUR = 3600_000;

// These lists belong to the unblock pass; detection must never mutate them.
export function isUnblockList(list) {
  return list === LISTS.blockers || list === LISTS.humanReview || reviewListKind(list) !== null;
}

/**
 * Already a human gate, so act mode must not wake it and must not let a sweep turn move it.
 * `list` is the list after BOARD_PROFILES role mapping (a workflow list that plays Human Review).
 * Blockers is always a gate. Human Review is a gate only for a human-owned card
 * (reviewDisposition); an agent-owned or STATE-less card there is not waiting on a person.
 * needs-human is the label of that name, or `status: "needs-human"` in the STATE block.
 */
export function isHumanGate(card, list = card?.list) {
  if (!card) return false;
  if (list === LISTS.blockers) return true;
  if (list === LISTS.humanReview || reviewListKind(list) !== null)
    return reviewDisposition(card) === 'human';
  const state =
    card.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : {};
  if (
    String(state.owner_type ?? '')
      .trim()
      .toLowerCase() === 'human'
  )
    return true;
  const status = String(state.status ?? '')
    .trim()
    .toLowerCase();
  if (status === 'needs-human' || status === 'needs-admin') return true;
  return (Array.isArray(card.labels) ? card.labels : []).some((l) => {
    const name = String(l).trim().toLowerCase();
    return (
      name === 'needs-human' ||
      name === 'needs-admin' ||
      name === 'human-only' ||
      name === 'protected' ||
      name === 'hard-limit'
    );
  });
}

/** Who a human-only escalation wakes. The EPIC human is named on the comment and is not mentioned. */
export const HUB_ADMIN_ASSISTANT = 'hub-admin-assistant';
const HUMAN_ONLY_RULES = new Set(['HUMAN_NO_MENTION', 'HUMAN_WAIT']);

/**
 * `stall` or `human-only` when the finding is an input to the project-sweep skill, else null.
 * A stored `flag` wins, including null (a held stall). Rows written before `flag` existed are inferred.
 */
export function findingFlag(f) {
  if (!f || typeof f !== 'object') return null;
  if (Object.hasOwn(f, 'flag')) return KNOWN_FLAGS.has(f.flag) ? f.flag : null;
  if (HUMAN_ONLY_RULES.has(f.rule) || f.action === 'human-review') return 'human-only';
  if (f.action === 'turn') return 'stall';
  return null;
}

function flagFor(rule, action, card, list) {
  if (HUMAN_ONLY_RULES.has(rule) || action === 'human-review') return 'human-only';
  if (action === 'turn') return 'stall';
  if (action === 'stop' && isHumanGate(card, list)) return 'human-only';
  return null;
}

export function parseThresholds(raw, base = DEFAULT_THRESHOLDS) {
  const out = { ...base };
  if (raw === undefined || raw === null || raw === '') return out;
  const obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('thresholds must be an object');
  for (const [k, v] of Object.entries(obj)) {
    if (!(k in DEFAULT_THRESHOLDS)) throw new Error(`unknown threshold ${k}`);
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`threshold ${k} must be a positive number`);
    out[k] = n;
  }
  return out;
}

/** SWEEP_TENANTS: JSON {"<slug>": {"enabled": true, "mode": "report", "thresholds": {...}}}. */
export function parseSweepTenants(raw, defaults = {}) {
  if (!raw) return {};
  const obj = JSON.parse(raw);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw new Error('SWEEP_TENANTS must be a JSON object keyed by slug');
  const out = {};
  for (const [slug, v] of Object.entries(obj)) {
    if (!SLUG_RE.test(slug)) throw new Error(`SWEEP_TENANTS: bad slug ${JSON.stringify(slug)}`);
    const e = v && typeof v === 'object' ? v : {};
    const mode = e.mode ?? defaults.mode ?? 'report';
    if (!SWEEP_MODES.includes(mode))
      throw new Error(`SWEEP_TENANTS: ${slug}: mode must be one of ${SWEEP_MODES.join(', ')}`);
    out[slug] = {
      enabled: e.enabled !== false,
      mode,
      thresholds: parseThresholds(e.thresholds, defaults.thresholds || DEFAULT_THRESHOLDS),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pure helpers

/** Week days strictly after `from`'s UTC date up to and including `to`'s. */
export function businessDaysBetween(fromMs, toMs) {
  const d = new Date(fromMs);
  d.setUTCHours(0, 0, 0, 0);
  const end = new Date(toMs);
  end.setUTCHours(0, 0, 0, 0);
  let n = 0;
  for (d.setUTCDate(d.getUTCDate() + 1); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const w = d.getUTCDay();
    if (w !== 0 && w !== 6) n++;
  }
  return n;
}

/** `## OWNS` section of a card brief -> ["<repo>:<path>", ...] (null when the section is absent). */
export function parseOwns(description) {
  if (!description) return null;
  const m = /^##\s+OWNS[^\n]*\n([\s\S]*?)(?=^##\s|\s*$(?![\s\S]))/m.exec(description);
  if (!m) return null;
  const out = [];
  for (const raw of m[1].split('\n')) {
    const line = raw.replace(/^\s*[-*]\s*/, '').trim();
    if (!line) continue;
    let repo = '';
    const rm = /^([a-z0-9_.-]+):\s*(.*)$/i.exec(line);
    let rest = line;
    if (rm && !/[/*]/.test(rm[1])) {
      repo = rm[1].toLowerCase();
      rest = rm[2];
    }
    for (const item of rest.split(',')) {
      const p = item.trim().replace(/^`|`$/g, '');
      if (!p) continue;
      out.push(
        p.includes(':') && !p.startsWith('/') && !/^[./]/.test(p) && /^[a-z0-9_.-]+:/i.test(p)
          ? p
              .replace(/:\s*/, ':')
              .toLowerCase()
              .replace(/(:)(.*)$/, (_, c, rest2) => c + rest2)
          : `${repo}:${p}`,
      );
    }
  }
  return out;
}

function ownsPath(entry) {
  const i = entry.indexOf(':');
  const repo = i >= 0 ? entry.slice(0, i) : '';
  let path = (i >= 0 ? entry.slice(i + 1) : entry).trim().replace(/^\.\//, '');
  path = path
    .replace(/\/?\*\*$/, '')
    .replace(/\/?\*$/, '')
    .replace(/\/+$/, '');
  return { repo, path };
}

/** Two OWNS sets intersect when an entry equals, contains or is contained in an entry of the other, same repo. */
export function ownsIntersect(a, b) {
  for (const x of a || []) {
    const px = ownsPath(x);
    for (const y of b || []) {
      const py = ownsPath(y);
      if (px.repo !== py.repo) continue;
      if (px.path === py.path) return true;
      if (px.path === '' || py.path === '') return true;
      if (px.path.startsWith(`${py.path}/`) || py.path.startsWith(`${px.path}/`)) return true;
    }
  }
  return false;
}

const ms = (iso) => (iso ? Date.parse(iso) : NaN);
const isoOf = (v) => (Number.isFinite(ms(v)) ? new Date(ms(v)).toISOString() : '?');
const hoursSince = (iso, now) => (Number.isFinite(ms(iso)) ? (now - ms(iso)) / HOUR : null);
const fmtH = (hours) => `${Math.floor(hours)}h`;
const cardNo = (c) => (c.state && typeof c.state.card === 'string' ? c.state.card : null);

function runnerStamp(iso) {
  const t = ms(iso);
  return Number.isFinite(t) ? t : NaN;
}

/** createdAt, else an in-flight row, else completedAt / finishedAt. */
function runnerRecency(runner) {
  const created = runnerStamp(runner?.createdAt);
  if (Number.isFinite(created)) return created;
  if (runner?.status === 'queued' || runner?.status === 'running')
    return Number.MAX_SAFE_INTEGER - 1;
  const done = runnerStamp(runner?.completedAt);
  if (Number.isFinite(done)) return done;
  const finished = runnerStamp(runner?.finishedAt);
  return Number.isFinite(finished) ? finished : 0;
}

function runnerFinishedAt(runner) {
  const done = runnerStamp(runner?.completedAt);
  if (Number.isFinite(done)) return done;
  const finished = runnerStamp(runner?.finishedAt);
  return Number.isFinite(finished) ? finished : NaN;
}

function sameRunnerId(entry, id) {
  const a = String(entry || '').trim();
  const b = String(id || '').trim();
  if (!a || !b) return false;
  if (a === b) return true;
  const short = a.length <= b.length ? a : b;
  const long = a.length <= b.length ? b : a;
  return short.length >= 8 && long.startsWith(short);
}

function idList(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') return raw.split(/[\s,]+/);
  return [];
}

/** `superseded_runners` from card-state.v1 on the summary, or the description when the summary omitted it. */
function supersededRunnerIds(card, description) {
  const state =
    card?.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : {};
  let raw = state.superseded_runners ?? state.supersededRunners;
  if (raw == null && description) {
    const parsed = cardStateObject(description);
    raw = parsed?.superseded_runners ?? parsed?.supersededRunners;
  }
  return idList(raw)
    .map((id) => String(id || '').trim())
    .filter(Boolean);
}

function runnerIsSuperseded(runner, ids) {
  return ids.some((entry) => sameRunnerId(entry, runner?.id));
}

/** The latest runner that still represents this card. Superseded ids are not current coder state. */
function currentCoderRunner(linked, card, description) {
  const ids = supersededRunnerIds(card, description);
  const active = (linked || []).filter((runner) => !runnerIsSuperseded(runner, ids));
  if (!active.length) return null;
  return active.reduce((best, row) => (runnerRecency(row) > runnerRecency(best) ? row : best));
}

function commentHead(comment) {
  const text = String(comment?.text || '').trimStart();
  const m = /^##\s+(TRIAGE|REPORT|DISPATCH|SWEEP)\b(?:[ \t]+([A-Za-z0-9_.:-]+))?/m.exec(text);
  const shape = comment?.shape ? String(comment.shape).trim().toUpperCase() : m ? m[1] : '';
  const kind = comment?.kind
    ? String(comment.kind).trim().toUpperCase()
    : // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      m && m[2]
      ? m[2].toUpperCase()
      : '';
  return { shape, kind };
}

// ---------------------------------------------------------------------------
// Reviewer seat (2026-11-09): a reviewer DISPATCH names the `reviewer` agent; the head SHA it
// names (a 40-hex commit) is what a later ## REVIEW must echo. A ## REPORT reviewer is the
// reviewer seat's own report back (the sub-agent report shape); a queued or running copy of it
// is bookkeeping, not the reviewer having reported.

const REVIEWER_AGENT_ID = 'reviewer';
export const REVIEWER_AGENT = REVIEWER_AGENT_ID;
export const REVIEW_WAIT_SUBAGENT = Object.freeze({
  agent: REVIEWER_AGENT_ID,
  budgetUsd: 4,
  timeoutSeconds: 1200,
});

function isReviewerKind(kind) {
  return (
    String(kind || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '-') === REVIEWER_AGENT_ID
  );
}

/** `state: **succeeded**` line of a runner / sub-agent report, lowercase; null when absent. */
export function reportStateOf(text) {
  return /^state:[ \t]*\*\*([A-Za-z-]+)\*\*/m.exec(String(text || ''))?.[1]?.toLowerCase() || null;
}

/** The `runner:` line of a report (`r1`, `subagent:<uuid>`); null when absent. */
export function reportRunnerId(text) {
  return /^runner:[ \t]*`?([A-Za-z0-9_:-]+)`?/m.exec(String(text || ''))?.[1] || null;
}

/** A 40-hex commit SHA a comment names (a labeled `head:` / `sha:` / `pr.sha:` line first); null. */
export function headShaOf(text) {
  const s = String(text || '');
  const line = /^(?:head|sha|pull-request head|pr\.sha)[ \t]*:[ \t]*`?([0-9a-f]{40})`?/im.exec(s);
  if (line) return line[1].toLowerCase();
  return (/\b[0-9a-f]{40}\b/i.exec(s) || [null])[0]?.toLowerCase() ?? null;
}

/** The latest DISPATCH that names the reviewer seat. Ties go to the later comment. */
export function latestReviewerDispatch(rows) {
  let best = null;
  let bestAt = -Infinity;
  for (const c of rows || []) {
    const head = commentHead(c);
    if (head.shape !== 'DISPATCH' || !isReviewerKind(head.kind)) continue;
    const at = commentAt(c);
    if (!Number.isFinite(at)) continue;
    if (at >= bestAt) {
      bestAt = at;
      best = c;
    }
  }
  return best;
}

/**
 * The reviewer wait is answered after the dispatch: a later ## REVIEW that contains the head SHA
 * the dispatch named (any ## REVIEW when it named none), or a later terminal ## REPORT reviewer
 * that contains that SHA. A queued or running reviewer report is bookkeeping and never answers.
 */
export function reviewAnsweredAfter(rows, dispatchAt, sha) {
  return (rows || []).some((c) => {
    const at = commentAt(c);
    if (!Number.isFinite(at) || at < dispatchAt) return false;
    const head = commentHead(c);
    const text = String(c.text || '').toLowerCase();
    if (head.shape === 'REVIEW') return !sha || text.includes(sha);
    if (head.shape === 'REPORT' && isReviewerKind(head.kind)) {
      const state = reportStateOf(c.text);
      if (state === 'queued' || state === 'running') return false;
      return !sha || text.includes(sha);
    }
    return false;
  });
}

/** Head SHA of the latest succeeded coding-agent report that carries a pull-request SHA; null. */
export function succeededCodingReportHead(rows) {
  let best = null;
  let bestAt = -Infinity;
  for (const c of rows || []) {
    if (!isCodingAgentReport(c)) continue;
    if (reportStateOf(c.text) !== 'succeeded') continue;
    const sha = headShaOf(c.text);
    const at = commentAt(c);
    if (!sha || !Number.isFinite(at)) continue;
    if (at >= bestAt) {
      bestAt = at;
      best = sha;
    }
  }
  return best;
}

/** `## REPORT reviewer` rows whose `runner:` is a `subagent:` run, in order. */
function reviewerSubagentReports(rows) {
  return (rows || []).filter((c) => {
    const head = commentHead(c);
    return (
      head.shape === 'REPORT' &&
      isReviewerKind(head.kind) &&
      /^runner:[ \t]*`?subagent:[A-Za-z0-9_-]+`?/m.test(String(c.text || ''))
    );
  });
}

/** Latest report per sub-agent run: a run is in flight while its newest report is queued/running. */
function subagentRuns(rows) {
  const map = new Map();
  for (const r of reviewerSubagentReports(rows)) {
    const id = reportRunnerId(r.text) || '';
    const at = commentAt(r);
    const cur = map.get(id);
    if (!cur || (Number.isFinite(at) && at >= commentAt(cur))) map.set(id, r);
  }
  return [...map.values()];
}

function subagentStateOf(row) {
  return reportStateOf(row?.text) || null;
}

/** A CODER_FAILED sweep after this failure. A comment that names a different runner does not count. */
function sweepClaimsRunner(comment, runner) {
  if (commentNamesRunner(comment, runner)) return true;
  const id = String(runner?.id || '');
  const text = String(comment?.text || '');
  if (id && text.includes(id)) return true;
  if (id.length >= 8 && text.includes(id.slice(0, 8))) return true;
  if (commentRunnerId(comment)) return false;
  if (/runner[:\s]+`?[A-Za-z0-9_-]{8,}/.test(text)) return false;
  return true;
}

/**
 * This failed runner was already answered: a TRIAGE, REPORT, or DISPATCH after it
 * finished, or one CODER_FAILED sweep for it and no newer runner since.
 */
function coderFailureHandled(card, comments, runner) {
  const after = runnerFinishedAt(runner);
  if (!Number.isFinite(after)) return false;
  return listedComments(card, comments).some((comment) => {
    const at = commentAt(comment);
    if (!(at > after)) return false;
    const head = commentHead(comment);
    if (head.shape === 'TRIAGE' || head.shape === 'REPORT' || head.shape === 'DISPATCH')
      return true;
    if (head.shape === 'SWEEP' && head.kind === 'CODER_FAILED')
      return sweepClaimsRunner(comment, runner);
    return false;
  });
}

function linkedRunners(card, runners) {
  const no = cardNo(card);
  const id = String(card.id);
  return (runners || []).filter((r) => {
    // card_id is the join. ticket stays for rows written before the column was filled.
    if (r.cardId != null && String(r.cardId) !== '' && String(r.cardId) === id) return true;
    const t = String(r.ticket || '');
    return (
      t === id ||
      (no && (t === no || t.endsWith(`#${no}`) || t.endsWith(`/${no}`))) ||
      t.endsWith(`#${id}`)
    );
  });
}

const STALL_RULES = new Set(['NO_REPORT', 'STOPPED_NO_REPORT', 'CODER_FAILED', 'OVERDUE']);

function commentAt(comment) {
  return ms(comment?.at || comment?.createdAt);
}

/** `## REPORT coding-agent` (or the same heading in the text) that names this runner. */
function isCodingAgentReport(comment) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!comment || comment.shape !== 'REPORT') return false;
  if (comment.kind === 'coding-agent') return true;
  return /^## REPORT coding-agent\b/m.test(String(comment.text || ''));
}

/** A `runner:` line (full id or a backticked 8-character prefix) or an explicit runnerId. */
function commentNamesRunner(comment, runner) {
  const id = String(runner?.id || '');
  if (!id) return false;
  const named = comment.runnerId != null ? String(comment.runnerId) : '';
  if (named && (named === id || (named.length >= 8 && id.startsWith(named)))) return true;
  const line = /^runner:\s*`?([A-Za-z0-9_-]+)`?/m.exec(String(comment.text || ''));
  if (!line) return false;
  return line[1] === id || (line[1].length >= 8 && id.startsWith(line[1]));
}

function codingAgentReportAfter(card, comments, runner) {
  const after = ms(runner.completedAt);
  if (!Number.isFinite(after)) return false;
  const items = [];
  if (card.lastComment) items.push(card.lastComment);
  for (const c of comments?.[card.id] || []) items.push(c);
  return items.some(
    (c) => isCodingAgentReport(c) && commentNamesRunner(c, runner) && commentAt(c) > after,
  );
}

function writeBackFailed(runner, failures) {
  if (!runner?.id || !Array.isArray(failures)) return false;
  const id = String(runner.id);
  const rows = failures.filter((f) => f.subject === id || f.runnerId === id);
  const failedAt = rows
    .filter((f) => f.event === 'runner.report-failed')
    .reduce((m, f) => Math.max(m, ms(f.at) || 0), 0);
  const reportedAt = rows
    .filter((f) => f.event === 'runner.reported')
    .reduce((m, f) => Math.max(m, ms(f.at) || 0), 0);
  return failedAt > 0 && failedAt >= reportedAt;
}

function openPrForQa(card, linked, role) {
  const listRole = role(card.list);
  if (listRole !== LISTS.inProgress && listRole !== LISTS.humanReview) return null;
  return (
    linked.find(
      (r) => r.status === 'succeeded' && r.prState === 'open' && r.pr && (r.pr.url || r.pr.number),
    ) || null
  );
}

/** DISPATCH report_by is a positive integer number of minutes; malformed values use policy/default. */
export function parseReportBy(text, fallback = 90) {
  const valid = (v) => Number.isSafeInteger(v) && v > 0 && v <= 525600;
  const minutes = Number(/^report_by:[ \t]*([0-9]+)[ \t]*$/m.exec(String(text || ''))?.[1]);
  return valid(minutes) ? minutes : valid(fallback) ? fallback : 90;
}

/** All unanswered dispatches, keyed by their durable Planka comment ids. */
export function dispatchesWithoutReport(comments, now, fallback = 90) {
  const rows = (comments || []).map(viewedComment);
  return rows.filter(
    (c) =>
      c.id &&
      c.shape === 'DISPATCH' &&
      Number.isFinite(commentAt(c)) &&
      now >= commentAt(c) + parseReportBy(c.text, fallback) * 60_000 &&
      !rows.some(
        (r) =>
          r.shape === 'SWEEP' &&
          r.kind === 'DISPATCH_NO_REPORT' &&
          /^dispatch:[ \t]*(\S+)[ \t]*$/m.exec(r.text)?.[1] === c.id,
      ) &&
      !rows.some((r) => r.shape === 'REPORT' && commentAt(r) >= commentAt(c)),
  );
}

function viewedComment(x) {
  const text = String(x?.text ?? '');
  let shape = x?.shape ?? null;
  let kind = x?.kind ?? null;
  if (!shape) {
    const m = /^##\s+(REPORT|REVIEW|DISPATCH|DECISION NEEDED|SWEEP|TRIAGE)\b[ \t]*([^\n]*)/m.exec(
      text.trimStart(),
    );
    if (m) {
      shape = m[1];
      const rest = (m[2] || '').trim();
      kind = rest ? rest.split(/\s+/)[0].replace(/[^A-Za-z0-9_.:-]/g, '') || null : null;
    }
  }
  return {
    id: x?.id ?? null,
    by: x?.by ?? null,
    text,
    at: x?.createdAt ?? x?.at ?? null,
    shape,
    kind,
    runnerId: x?.runnerId ?? null,
  };
}

/**
 * True when a finding repeats this rule's earlier `## SWEEP` on the card, so it is not fresh.
 * `rows` are the card's comments in the `viewedComment` shape, in any order. A `turn` finding
 * repeats only while sweep comments alone followed its own; any other action repeats while a
 * comment holds the same rule and detail.
 */
export function repeatsSweep(finding, lastComment, rows = []) {
  if (NUDGE_RULES.has(finding.rule)) return false;
  if (lastComment?.shape === 'SWEEP' && lastComment.kind === finding.rule) return true;
  const list = Array.isArray(rows) ? rows : [];
  if (finding.action === 'turn') {
    const newest = [...list]
      .sort((a, b) => (ms(b.at) || 0) - (ms(a.at) || 0))
      .find((r) => !(r.shape === 'SWEEP' && r.kind !== finding.rule));
    return newest?.shape === 'SWEEP' && newest.kind === finding.rule;
  }
  const head = `## SWEEP ${finding.rule}\n${finding.detail}\n`;
  return list.some((r) => String(r.text ?? '').startsWith(head));
}

function asObject(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string' || !v) return null;
  try {
    return JSON.parse(v);
  } catch {
    return null;
  }
}

function errorClassOf(result) {
  const doc = asObject(result);
  const err = doc && (typeof doc.error === 'string' ? doc.error : doc.error?.message);
  const line = String(err || '')
    .split('\n')[0]
    .trim();
  return line ? line.slice(0, 80) : null;
}

function commentRunnerId(comment) {
  if (!comment) return '';
  if (comment.runnerId != null && String(comment.runnerId)) return String(comment.runnerId);
  const line = /^runner:\s*`?([A-Za-z0-9_-]+)`?/m.exec(String(comment.text || ''));
  return line && line[1].length >= 8 ? line[1] : '';
}

function runnerOwning(runners, named) {
  if (!named) return null;
  return (
    (runners || []).find(
      (r) => r.id === named || (named.length >= 8 && String(r.id || '').startsWith(named)),
    ) || null
  );
}

/** A REPORT on this card that names a runner whose card_id is a different card. */
function foreignOf(card, comment, runners) {
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  if (!comment || comment.shape !== 'REPORT') return null;
  const named = commentRunnerId(comment);
  if (!named) return null;
  const row = runnerOwning(runners, named);
  if (!row?.cardId || String(row.cardId) === String(card.id)) return null;
  return { runnerId: row.id, ownerCardId: String(row.cardId) };
}

function foreignReportOn(card, comments, runners) {
  const items = [];
  if (card.lastComment) items.push(card.lastComment);
  for (const c of comments?.[card.id] || []) items.push(c);
  for (const c of items) {
    const hit = foreignOf(card, c, runners);
    if (hit) return hit;
  }
  return null;
}

/**
 * Clock for NO_REPORT and the wait rules. A wrong-card report is not activity, same as a sweep
 * comment, and a ## DISPATCH is not progress (2026-11-09): a dispatch never resets the clock, it
 * only marks work that was requested and not answered, so a card is never fresher than either
 * its own update or the dispatch that has gone unanswered.
 */
export function activityAt(card, comments, runners, machineAuthors = null) {
  const machine = (c) => Boolean(machineAuthors && isMachineComment(c, machineAuthors));
  // A bot or responder comment is not progress when the thread loop is on. It must not
  // refresh the stall clock or stand in for the last human comment.
  const last = machine(card.lastComment) ? null : card.lastComment;
  const foreignLast = foreignOf(card, last, runners);
  // commentHead derives the shape from the text when the row carries none.
  const shapeOf = (c) =>
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    c && c.shape ? String(c.shape).trim().toUpperCase() : commentHead(c).shape;
  if (
    last &&
    shapeOf(last) !== 'SWEEP' &&
    shapeOf(last) !== 'DISPATCH' &&
    !foreignLast &&
    (last.at || last.createdAt)
  )
    return last.at || last.createdAt;
  const genuine = (c) =>
    c &&
    !machine(c) &&
    shapeOf(c) !== 'SWEEP' &&
    shapeOf(c) !== 'DISPATCH' &&
    !foreignOf(card, c, runners) &&
    commentAt(c);
  const earlier = (comments?.[card.id] || []).filter(genuine);
  if (earlier.length)
    return earlier[earlier.length - 1].at || earlier[earlier.length - 1].createdAt;
  if (machine(card.lastComment)) return card.createdAt || card.updatedAt;
  if (
    foreignLast &&
    card.updatedAt &&
    Number.isFinite(commentAt(last)) &&
    Math.abs(ms(card.updatedAt) - commentAt(last)) < 60_000
  )
    return card.createdAt || card.updatedAt;
  const dispatchAt = [...(comments?.[card.id] || []), ...(last ? [last] : [])].reduce(
    (m, c) =>
      shapeOf(c) === 'DISPATCH' && Number.isFinite(commentAt(c)) ? Math.max(m, commentAt(c)) : m,
    0,
  );
  const base = card.updatedAt || card.createdAt;
  if (dispatchAt && Number.isFinite(ms(base)))
    return new Date(Math.min(ms(base), dispatchAt)).toISOString();
  return base;
}

const RECOVERABLE_CLASSES = ['no result within timeout', 'coder timed out', 'Reached max turns'];

/** Timeout and max-turn endings can be retried once. Anything else is not this ladder's retry. */
export function isRecoverableClass(errorClass) {
  const line = String(errorClass || '').trim();
  return RECOVERABLE_CLASSES.some(
    (c) => line === c || line.startsWith(`${c} `) || line.startsWith(`${c}:`),
  );
}

/** Path policy, workflow permission, placeholder content, or an HTTP 4xx from create. */
export function isTerminalClass(errorClass) {
  const line = String(errorClass || '').trim();
  if (!line) return false;
  return (
    /path-policy/i.test(line) ||
    /workflow-permission/i.test(line) ||
    /placeholder/i.test(line) ||
    /\b4\d\d\b/.test(line)
  );
}

/** A red-class merge or a policy change only the EPIC human can approve. */
export function humanApprovalReason(runner) {
  const colour = String(runner?.colour || '').toLowerCase();
  const mergeClass = String(runner?.mergeClass || '').toLowerCase();
  if (colour === 'red' || mergeClass === 'core' || mergeClass === 'b') return 'red-class merge';
  if (/policy change/i.test(String(runner?.errorClass || ''))) return 'policy change';
  return '';
}

function mentionRe(human) {
  const name = String(human || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|\\s)@${name}\\b`);
}

function listedComments(card, comments) {
  const list = [...(comments?.[card.id] || [])];
  if (card?.lastComment) list.push(card.lastComment);
  return list;
}

function mentions(text, name) {
  return Boolean(name) && mentionRe(name).test(String(text || ''));
}

/**
 * A person comment newer than the sweep's own ping. The ping is `@hub-admin-assistant` or, on older
 * comments, `@<EPIC human>`. A later non-sweep comment by that human or by the assistant clears it.
 * The ping itself and a later persona reply are not a new answer.
 */
export function humanAnsweredPing(card, comments, human) {
  const list = listedComments(card, comments);
  const pingAt = list.reduce((m, c) => {
    if (c?.shape !== 'SWEEP') return m;
    const text = String(c.text || '');
    return mentions(text, HUB_ADMIN_ASSISTANT) || mentions(text, human)
      ? Math.max(m, commentAt(c) || 0)
      : m;
  }, 0);
  if (!pingAt) return false;
  const humanBy = human ? String(human).toLowerCase() : '';
  return list.some((c) => {
    if (c?.shape === 'SWEEP' || !(commentAt(c) > pingAt)) return false;
    const by = String(c?.by || '').toLowerCase();
    return by === HUB_ADMIN_ASSISTANT || (humanBy && by === humanBy);
  });
}

function noPull(runner) {
  if (!runner) return false;
  if (runner.pr && (runner.pr.url || runner.pr.number) && runner.status === 'succeeded')
    return false;
  return (
    runner.status === 'failed' || runner.status === 'timed-out' || runner.status === 'succeeded'
  );
}

function ownerSpokeSince(comments, owner, sinceMs) {
  if (!owner || !Number.isFinite(sinceMs)) return false;
  return (comments || []).some(
    (c) =>
      c?.shape !== 'SWEEP' &&
      String(c?.by || '').toLowerCase() === String(owner).toLowerCase() &&
      commentAt(c) > sinceMs,
  );
}

/** List role after BOARD_PROFILES mapping, or the card's own list when the caller has no map. */
function resolvedList(card, listRole) {
  return listRole == null || listRole === '' ? card?.list : listRole;
}

/**
 * Done list (the same role mapping CODER_FAILED uses) or STATE status done.
 * Either one means the card is finished and recovery must not dispatch again.
 */
function cardIsDone(card, listRole) {
  if (resolvedList(card, listRole) === LISTS.done) return true;
  const state =
    card?.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : {};
  return (
    String(state.status || '')
      .trim()
      .toLowerCase() === 'done'
  );
}

/** 'merged' or 'open' when one of these pulls landed that way. A closed unmerged pull is null. */
function landedPullState(pulls, branch) {
  const rows = (Array.isArray(pulls) ? pulls : []).filter((pull) => {
    if (!pull || typeof pull !== 'object') return false;
    if (!branch) return true;
    return pull.headRef === branch;
  });
  if (rows.some((pull) => pull.merged === true || pull.mergedAt || pull.merged_at)) return 'merged';
  if (rows.some((pull) => pull.state === 'open')) return 'open';
  return null;
}

/**
 * The runner's own pull state, a branch lookup already stored on the runner, or the card STATE
 * pull in `pullStates`. Those are already in the sweep context. Unknown and closed are not landed.
 */
function knownLandedPull(card, runner, pullStates) {
  const direct = String(runner?.branchPrState || runner?.prState || '').toLowerCase();
  if (direct === 'open' || direct === 'merged') return true;
  const recorded = pullStates?.[pullKey(pullRefFromState(card?.state))];
  return recorded === 'open' || recorded === 'merged';
}

/** Card id as its own token, so a shorter id does not match inside a longer one. */
function mentionsCardId(text, cardId) {
  const id = String(cardId || '');
  if (!id) return false;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?=$|[^A-Za-z0-9_-])`).test(String(text || ''));
}

/** The pull names this card by id, or by that id in its title or body. Branch is not compared. */
function pullReferencesCard(pull, card) {
  if (!pull || !card?.id) return false;
  if (pull.cardId != null && String(pull.cardId) !== '' && String(pull.cardId) === String(card.id))
    return true;
  return mentionsCardId(`${pull.title || ''}\n${pull.body || ''}`, card.id);
}

function pullAfter(pull, sinceMs) {
  if (!Number.isFinite(sinceMs)) return false;
  const opened = ms(pull?.openedAt || pull?.createdAt);
  const merged = ms(pull?.mergedAt);
  return (
    (Number.isFinite(opened) && opened > sinceMs) || (Number.isFinite(merged) && merged > sinceMs)
  );
}

/**
 * Taken over after `sinceMs`. A non-SWEEP comment counts only from the card owner or the hub
 * admin, using the same author check as ownerSpokeSince. A pull request that references the card
 * counts when it was opened or merged after `sinceMs`, on any branch. Any other comment does not.
 */
function cardTakenOver(card, comments, { owner, sinceMs, cardPulls }) {
  if (!Number.isFinite(sinceMs)) return false;
  if (ownerSpokeSince(comments, owner, sinceMs)) return true;
  if (ownerSpokeSince(comments, HUB_ADMIN_ASSISTANT, sinceMs)) return true;
  return (cardPulls || []).some(
    (pull) => pullReferencesCard(pull, card) && pullAfter(pull, sinceMs),
  );
}

/** Latest no-PR ending per card that recovery would consider, so a branch lookup stays one call. */
function recoveryLookupCandidates(runners) {
  const latest = new Map();
  for (const runner of runners || []) {
    if (!noPull(runner) || !runner.completedAt || !runner.cardId) continue;
    const id = String(runner.cardId);
    const prev = latest.get(id);
    if (!prev || (ms(runner.completedAt) || 0) >= (ms(prev.completedAt) || 0))
      latest.set(id, runner);
  }
  return [...latest.values()].filter(
    (runner) =>
      runner.repo &&
      runner.branch &&
      !(runner.pr && (runner.pr.url || runner.pr.number)) &&
      (isRecoverableClass(runner.errorClass) ||
        isTerminalClass(runner.errorClass) ||
        humanApprovalReason(runner)),
  );
}

/**
 * One card's recovery rung, before any model turn. `retry` is the single automatic re-dispatch.
 * `handoff` is the owner comment. `human` records a human-only queue flag. `edited` only holds the stall
 * so a changed card is not rewritten by a turn. Null leaves the existing stall rules alone.
 * A Done card is null. An open or merged pull request already known for the card or the
 * runner's branch is null: that work landed another way, and a no-PR timeout row is stale.
 * A card taken over after the last runner finished is null: a later non-SWEEP comment by the
 * card owner or the hub admin, or a pull request that references the card and was opened or
 * merged after that finish, on any branch.
 */
export function planCardRecovery(
  card,
  linked,
  {
    description = '',
    recoveries = [],
    epic = null,
    comments = [],
    now = Date.now(),
    thresholds = DEFAULT_THRESHOLDS,
    listRole,
    pullStates = {},
    cardPulls = [],
    linkedComplete = true,
    recoveriesComplete = true,
  } = {},
) {
  if (!card?.id || cardIsDone(card, listRole)) return null;
  if ((linked || []).some((r) => ACTIVE_STATES.includes(normalizeRunnerStatus(r?.status))))
    return null;
  const ended = (linked || []).filter((r) => noPull(r) && r.completedAt);
  if (!ended.length) return null;
  const last = ended.reduce((a, b) =>
    (ms(a.completedAt) || 0) >= (ms(b.completedAt) || 0) ? a : b,
  );
  if (knownLandedPull(card, last, pullStates)) return null;
  const owner = epic?.state?.owner ? String(epic.state.owner) : null;
  if (
    cardTakenOver(card, comments, {
      owner,
      sinceMs: ms(last.completedAt),
      cardPulls,
    })
  )
    return null;
  const recoverable = isRecoverableClass(last.errorClass);
  const terminal = isTerminalClass(last.errorClass);
  const humanReason = humanApprovalReason(last);
  if (!recoverable && !terminal && !humanReason) return null;
  const hash = description ? cardContentHash(description) : '';
  const row = hash ? (recoveries || []).find((r) => r.cardId === card.id && r.hash === hash) : null;
  const attempts = row ? Number(row.attempts) || 0 : 0;
  const human = epic?.state?.human ? String(epic.state.human) : null;
  const previous = {
    id: last.id,
    status: last.status,
    errorClass: last.errorClass || '',
    spendUsd: last.spendUsd ?? null,
    budgetUsd: last.budgetUsd ?? null,
    attempt: attempts + 1,
    pr:
      last.pr && (last.pr.url || last.pr.number)
        ? { url: last.pr.url || null, number: last.pr.number ?? null }
        : null,
  };
  const base = { cardId: card.id, hash, card: last.card || null, previous, owner, human: null };
  if (row?.handedOff) {
    const since = ms(row.handedOffAt);
    if (humanReason) return { ...base, kind: 'human', human, reason: humanReason };
    if (ownerSpokeSince(comments, owner, since)) return null;
    if (
      Number.isFinite(since) &&
      businessDaysBetween(since, now) >=
        (thresholds.humanWaitBusinessDays ?? DEFAULT_THRESHOLDS.humanWaitBusinessDays)
    ) {
      return { ...base, kind: 'human', human, reason: 'the handoff had no owner comment' };
    }
    return null;
  }
  if (humanReason) return { ...base, kind: 'human', human, reason: humanReason };
  if (recoverable && attempts < 1) {
    if (last.cardHash && hash && hash !== last.cardHash) return { ...base, kind: 'edited' };
    if (!hash || !last.card) return { ...base, kind: 'handoff', reason: 'rebuild failed' };
    const lastId = typeof last.id === 'string' ? last.id.trim() : '';
    const decision = classifyDispatchOutcome({
      cardId: String(card.id),
      submission: {
        acknowledged: Boolean(lastId),
        runnerId: lastId || null,
        transport: 'sweep-ledger',
      },
      inventory: (linked || []).map((r) => {
        if (!r || typeof r !== 'object') return r;
        const hasCardId = r.cardId != null && String(r.cardId).trim() !== '';
        const hasTicket = typeof r.ticket === 'string' && r.ticket.trim() !== '';
        return {
          id: r.id,
          cardId: hasCardId
            ? String(r.cardId)
            : r.cardId === undefined || hasTicket
              ? String(card.id)
              : r.cardId,
          status: r.status,
        };
      }),
      inventoryComplete: linkedComplete === true,
      recoveryAttempts: recoveriesComplete === true ? attempts : null,
      ownershipOk: true,
      policyOk: true,
    });
    if (decision.action === 'retry-once') {
      return { ...base, kind: 'retry', dispatchOutcome: decision };
    }
    if (decision.action === 'blocked') {
      return { ...base, kind: 'handoff', reason: 'second no-PR ending', dispatchOutcome: decision };
    }
    return null;
  }
  if (terminal || attempts >= 1)
    return {
      ...base,
      kind: 'handoff',
      reason: attempts >= 1 ? 'second no-PR ending' : 'not recoverable',
    };
  return null;
}

/** Owner handoff or a human-review queue record. Neither mentions an assistant or human. */
export function renderRecoveryComment(rec, { runId = '' } = {}) {
  const previous = rec?.previous || {};
  const pr = previous.pr?.url
    ? `${previous.pr.url}${previous.pr.number ? ` (#${previous.pr.number})` : ''}`
    : 'none';
  const lines = [
    rec?.kind === 'human' ? '## SWEEP HUMAN' : '## SWEEP HANDOFF',
    `runner: ${previous.id || ''}`,
    `error_class: ${previous.errorClass || 'unknown'}`,
    `spend_usd: ${previous.spendUsd ?? 'unknown'}`,
    `pr: ${pr}`,
    'edit the card before dispatching again',
  ];
  if (rec?.owner) lines.push(`owner: ${rec.owner}`);
  if (rec?.kind === 'human') {
    lines.push(`Human Review: ${rec.reason || 'the handoff had no owner comment'}.`);
    if (rec.human) lines.push(`human: ${rec.human}`);
  }
  lines.push(`sweep: act; run ${runId}; no model was called`);
  return lines.join('\n');
}

function holdStall(findings, cardId, rules = STALL_RULES) {
  for (const f of findings) {
    if (f.cardId !== cardId || !rules.has(f.rule)) continue;
    if (f.action === 'turn' || f.action === 'human-review') {
      f.action = 'stop';
      f.escalate = false;
      f.flag = null;
      f.labels = (f.labels || []).filter((l) => l !== 'stalled');
    }
  }
}

function isCloseout(c) {
  return (
    c.state?.closeout === true || cardNo(c) === 'CLOSEOUT' || /\bcloseout\b/i.test(c.name || '')
  );
}

const PULL_URL_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d{1,10})\/?$/;
const PULL_SHORT_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,10})$/;

function parsePullText(text) {
  const value = String(text || '').trim();
  if (!value) return null;
  const url = PULL_URL_RE.exec(value);
  if (url) return { repo: url[1], number: Number(url[2]), url: value.replace(/\/$/, '') };
  const short = PULL_SHORT_RE.exec(value);
  if (short)
    return {
      repo: short[1],
      number: Number(short[2]),
      url: `https://github.com/${short[1]}/pull/${short[2]}`,
    };
  return null;
}

/**
 * The card's pull request from card-state.v1 (`pr`, `pull`, `pr_url`, `pull_url`).
 * A URL elsewhere in the description is not the card's pull request.
 * String forms: `owner/repo#N` or `https://github.com/owner/repo/pull/N`.
 */
export function pullRefFromState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const raw = state.pr ?? state.pull ?? state.pr_url ?? state.pull_url ?? null;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string') return parsePullText(raw);
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    const fromUrl = parsePullText(url);
    const repo = typeof raw.repo === 'string' && raw.repo.includes('/') ? raw.repo : fromUrl?.repo;
    const number = Number(raw.number);
    const n = Number.isInteger(number) && number > 0 ? number : fromUrl?.number;
    if (!repo || !n) return null;
    return { repo, number: n, url: url || `https://github.com/${repo}/pull/${n}` };
  }
  return null;
}

export function isCronOutputCard(card) {
  const name = String(card?.name || '').trim();
  const id = String(card?.state?.card || '').trim();
  return CRON_CARD_RE.test(name) || CRON_CARD_RE.test(id);
}

function cronOutputLanded(card, comments, linked) {
  const state =
    card?.state && typeof card.state === 'object' && !Array.isArray(card.state) ? card.state : {};
  if (state.landed === true) return true;
  if (typeof state.output === 'string' && state.output.trim()) return true;
  if (listedComments(card, comments).some((row) => row?.shape === 'REPORT')) return true;
  return (linked || []).some((row) => row.status === 'succeeded');
}

function pullKey(ref) {
  return ref ? `${ref.repo}#${ref.number}` : '';
}

/**
 * Evaluate the PRD 5.6 rule table over one planka_board_summary document.
 * ctx: { now, thresholds, windowSpendUsd, runners, comments: {cardId: [{by,text,at,shape}]},
 *        descriptions: {cardId: text}, priorFindings: {cardId: n},
 *        reportFailures: [{ event, subject, at }], pullStates: { 'owner/repo#N': 'merged'|'open'|'closed' } }
 * Returns { findings, qaMoves, doneMoves, epic, windowSpendUsd, recoveries, resets }.
 * A runner linked by card_id (or ticket, for older rows) is resolved here, before any turn:
 * in flight suppresses NO_REPORT; a coding-agent report for that runner suppresses STOPPED_NO_REPORT;
 * an open PR on In Progress or Human Review is a server move to QA; a merged PR (runner row or
 * STATE `pr`) moves the card to Done and releases cards whose depends_on are all Done.
 */
export function evaluateBoard(summary, ctx = {}) {
  const now = ctx.now ?? Date.now();
  const th = { ...DEFAULT_THRESHOLDS, ...(ctx.thresholds || {}) };
  const runners = ctx.runners || [];
  const comments = ctx.comments || {};
  const descriptions = ctx.descriptions || {};
  const prior = ctx.priorFindings || {};
  const reportFailures = ctx.reportFailures || [];
  const cleared = new Set();
  const qaMoves = [];
  const doneMoves = [];
  const closing = new Set();
  const undispatchable = new Set();
  const recoveries = [];
  const resets = [];
  const pullStates = ctx.pullStates || {};
  const maxTimeoutSeconds = ctx.maxTimeoutSeconds ?? DISPATCH_TIMEOUT_MAX;
  // Rules read a card's list through its role (BOARD_PROFILES): `Review` on a workflow-v1 board is QA.
  const roles = ctx.listRoles || {};
  const role = (name) => roles[name] || (reviewListKind(name) !== null ? LISTS.humanReview : name);
  const epic = summary.epic || null;
  const human = epic?.state?.human ? String(epic.state.human) : null;
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const cards = (summary.cards || []).filter((c) => c && c.id);
  const findings = [];
  const seen = new Set();
  const fire = (rule, card, detail, extra = {}) => {
    const key = `${card.id}:${rule}:${extra.commentId || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    const warn = WARN.has(rule);
    if (rule === 'DISPATCH_NO_REPORT') {
      findings.push({
        rule,
        cardId: card.id,
        card: card.name || card.id,
        cardNo: cardNo(card),
        list: card.list,
        detail,
        action: 'event',
        escalate: false,
        labels: [],
        human,
        flag: 'stall',
        ...extra,
      });
      return;
    }
    if (rule === 'WRONG_CARD') {
      findings.push({
        rule,
        cardId: card.id,
        card: card.name || card.id,
        cardNo: cardNo(card),
        list: card.list,
        detail,
        action: 'stop',
        escalate: false,
        labels: [],
        human,
        flag: null,
      });
      return;
    }
    // An assistant-owned card never takes the reviewer seat (hub admin kit, HK-D14): REVIEW_WAIT
    // is the same event-row shape as DISPATCH_NO_REPORT, carried by the assistant route as
    // card.review-wait. Only a project card keeps the reviewer sub-agent answer.
    if (rule === 'REVIEW_WAIT' && assistantOwned(card)) {
      findings.push({
        rule,
        cardId: card.id,
        card: card.name || card.id,
        cardNo: cardNo(card),
        list: card.list,
        detail,
        action: 'event',
        escalate: false,
        labels: [],
        human: null,
        flag: 'stall',
        event: 'card.review-wait',
        ...extra,
      });
      return;
    }
    // A stale build due date (OVERDUE) and the reviewer wait never escalate to the EPIC human
    // (2026-11-09): the due date never spends maxFindingsPerCard, and REVIEW_WAIT never sets the
    // human mention. Cost warnings never escalate either.
    const noEscalate = warn || QUIET_RULES.has(rule) || rule === 'REVIEW_WAIT';
    const escalate =
      !noEscalate && !cleared.has(card.id) && (prior[card.id] || 0) >= th.maxFindingsPerCard;
    const labels = [];
    if (warn) labels.push('over-estimate');
    if (escalate) labels.push('stalled');
    // Escalations still enter Human Review. A card already at a human gate does not take a turn,
    // so the woken turn cannot move it out. Everything else is a recoverable stall.
    const list = role(card.list);
    const action = isUnblockList(list)
      ? 'stop'
      : warn
        ? 'warn'
        : HUMAN_REVIEW_RULES.has(rule) || escalate
          ? 'human-review'
          : isHumanGate(card, list)
            ? 'stop'
            : 'turn';
    const flag = flagFor(rule, action, card, list);
    findings.push({
      rule,
      cardId: card.id,
      card: card.name || card.id,
      cardNo: cardNo(card),
      list: card.list,
      detail,
      action,
      escalate,
      labels,
      human: rule === 'REVIEW_WAIT' ? null : human,
      flag,
      ...extra,
    });
  };

  for (const c of cards) {
    if (epic && c.id === epic.id) continue;
    // A `## SWEEP` comment is the sweep's own voice, not activity on the card: it never resets the clock.
    // A `## REPORT` that names another card's runner does not reset it either.
    const ref = activityAt(c, comments, runners, ctx.machineAuthors || null);
    const age = hoursSince(ref, now);
    const foreign = foreignReportOn(c, comments, runners);
    if (foreign)
      fire('WRONG_CARD', c, `runner ${foreign.runnerId} belongs to card ${foreign.ownerCardId}`);
    const linked = linkedRunners(c, runners);
    const currentRunner = currentCoderRunner(linked, c, descriptions[c.id]);
    const failed =
      currentRunner &&
      (currentRunner.status === 'failed' || currentRunner.status === 'timed-out') &&
      !coderFailureHandled(c, comments, currentRunner)
        ? [currentRunner]
        : [];
    const inflight = linked.some((r) => r.status === 'queued' || r.status === 'running');
    const qa = openPrForQa(c, linked, role);
    const answered = humanAnsweredPing(c, comments, human);
    const statePull = pullRefFromState(c.state);
    const runnerMerged = linked.some((r) => r.status === 'succeeded' && r.prState === 'merged');
    const stateMerged = statePull ? pullStates[pullKey(statePull)] === 'merged' : false;
    const listRole = role(c.list);
    const cron = isCronOutputCard(c);
    const cronLanded = cron && cronOutputLanded(c, comments, linked);
    const humanReviewHold = listRole === LISTS.humanReview && reviewDisposition(c) === 'human';
    const mergedClose =
      (runnerMerged || stateMerged) &&
      listRole !== LISTS.done &&
      listRole !== LISTS.blockers &&
      !humanReviewHold;
    const cronClose = cronLanded && listRole !== LISTS.done && listRole !== LISTS.blockers;
    if (runnerMerged || stateMerged || inflight || answered || cronClose) {
      cleared.add(c.id);
      resets.push(c.id);
    }
    if (mergedClose || cronClose) {
      closing.add(c.id);
      const mergedRunner = linked.find(
        (r) => r.status === 'succeeded' && r.prState === 'merged' && r.pr,
      );
      const pr = mergedRunner?.pr || statePull;
      doneMoves.push({
        cardId: c.id,
        reason: mergedClose ? 'merged-pr' : 'cron-output',
        pr:
          pr && (pr.url || pr.number)
            ? {
                url: pr.url || null,
                number: pr.number ?? null,
                repo: pr.repo || mergedRunner?.repo || null,
              }
            : null,
      });
      const where =
        pr?.url || (pr?.repo && pr?.number ? `${pr.repo}#${pr.number}` : 'the linked pull request');
      if (mergedClose)
        fire('PR_MERGED', c, `pull request ${where} merged; card moves to Done`, {
          action: 'stop',
          flag: null,
          escalate: false,
          labels: [],
        });
      else
        fire(
          'CRON_CLOSED',
          c,
          `recurring ${cron ? 'WIKI/GUIDE' : 'cron'} output landed; card moves to Done`,
          { action: 'stop', flag: null, escalate: false, labels: [] },
        );
    }
    if (qa && !closing.has(c.id) && !isUnblockList(listRole))
      qaMoves.push({
        cardId: c.id,
        runnerId: qa.id,
        pr: { url: qa.pr.url || null, number: qa.pr.number },
      });

    if (!closing.has(c.id) && !isCloseout(c) && DISPATCH_LISTS.has(listRole)) {
      const gaps = dispatchGaps(
        typeof descriptions[c.id] === 'string' ? descriptions[c.id] : undefined,
        { state: c.state, maxTimeoutSeconds },
      );
      if (gaps.length) {
        undispatchable.add(c.id);
        fire('UNDISPATCHABLE', c, undispatchableDetail(gaps), {
          action: 'stop',
          flag: 'undispatchable',
          escalate: false,
          labels: [],
        });
      }
    }

    const dispatchWatch = assistantOwned(c) && ctx.assistantRoute !== 'off';
    if (dispatchWatch && role(c.list) === LISTS.inProgress) {
      for (const dispatch of dispatchesWithoutReport(comments[c.id], now, ctx.reportByMinutes)) {
        fire(
          'DISPATCH_NO_REPORT',
          c,
          `DISPATCH ${dispatch.id} has no ## REPORT after ${parseReportBy(dispatch.text, ctx.reportByMinutes)} minutes`,
          { commentId: dispatch.id, event: 'card.no-report' },
        );
      }
    }
    if (
      role(c.list) === LISTS.inProgress &&
      !inflight &&
      !qa &&
      !closing.has(c.id) &&
      !undispatchable.has(c.id) &&
      !(dispatchWatch && ctx.assistantRoute !== 'shadow')
    ) {
      const ended = linked.filter((r) => ENDED.has(r.status) && r.completedAt);
      const lastEnd = ended.reduce((m, r) => Math.max(m, ms(r.completedAt) || 0), 0);
      const last = ended.find((r) => ms(r.completedAt) === lastEnd);
      const reportAfter = last && codingAgentReportAfter(c, comments, last);
      if (lastEnd && !reportAfter) {
        const detail = writeBackFailed(last, reportFailures)
          ? `write-back failed for runner ${last.id}; the runner row exists (${last.status})`
          : `runner ${last.id || ''} ended ${fmtH((now - lastEnd) / HOUR)} ago (${last.status}); no ## REPORT coding-agent for that runner since`;
        fire('STOPPED_NO_REPORT', c, detail);
      } else if (age !== null && age > th.noReportHours)
        fire(
          'NO_REPORT',
          c,
          `in ${LISTS.inProgress} with no ## REPORT for ${fmtH(age)} (limit ${th.noReportHours}h; last ${c.lastComment ? `${c.lastComment.shape || 'comment'} by ${c.lastComment.by || '?'}` : 'no comment since the move'})`,
        );
    }
    if (role(c.list) === LISTS.humanReview && !answered && !closing.has(c.id)) {
      if (reviewDisposition(c) !== 'human') {
        const why =
          c.state == null
            ? 'no STATE block'
            : `STATE status ${c.state.status || 'unset'} owner_type ${c.state.owner_type || 'unset'} is not a human gate`;
        fire('RETURN_TO_WORK', c, `return to ${workingListFor(c)}: ${why}`, {
          action: 'stop',
          flag: 'return',
          escalate: false,
          labels: [],
        });
      } else {
        const machineAuthors = ctx.machineAuthors || null;
        const cs = Array.isArray(comments[c.id])
          ? comments[c.id].filter(
              (row) => !machineAuthors || !isMachineComment(row, machineAuthors),
            )
          : comments[c.id];
        const lastOnCard =
          machineAuthors && isMachineComment(c.lastComment, machineAuthors) ? null : c.lastComment;
        let mentioned;
        let lastAt = lastOnCard?.at || c.updatedAt;
        if (Array.isArray(cs)) {
          const last = cs[cs.length - 1];
          mentioned = Boolean(last && /(^|\s)@\S/.test(String(last.text || '')));
          if (last?.at || last?.createdAt) lastAt = last.at || last.createdAt;
        } else if (lastOnCard) {
          mentioned = lastOnCard.shape === 'DECISION NEEDED' ? true : undefined;
        } else {
          mentioned = false;
        }
        if (mentioned === false)
          fire(
            'HUMAN_NO_MENTION',
            c,
            `in ${LISTS.humanReview} and the last comment mentions nobody (@<human> is how a decision is requested)`,
          );
        else if (mentioned === true) {
          const bd = Number.isFinite(ms(lastAt)) ? businessDaysBetween(ms(lastAt), now) : 0;
          if (bd >= th.humanWaitBusinessDays)
            fire(
              'HUMAN_WAIT',
              c,
              `human mentioned ${bd} business day(s) ago and silent since (limit ${th.humanWaitBusinessDays})`,
            );
        }
      }
    }
    // A QA card is waiting on review, not on the (often stale) build due date (2026-11-09):
    // OVERDUE stays off that list and never spends maxFindingsPerCard.
    if (
      c.overdue === true &&
      role(c.list) !== LISTS.done &&
      role(c.list) !== LISTS.qa &&
      !closing.has(c.id) &&
      !undispatchable.has(c.id) &&
      !(role(c.list) === LISTS.humanReview && reviewDisposition(c) !== 'human')
    )
      fire('OVERDUE', c, `due ${c.dueDate} passed; card in ${c.list}`);
    if (failed.length && role(c.list) !== LISTS.done) {
      const r = failed[0];
      const detail = writeBackFailed(r, reportFailures)
        ? `write-back failed for runner ${r.id}; the runner row exists (${r.status})`
        : `runner ${r.id} ${r.status}${r.completedAt ? ` at ${r.completedAt}` : ''}`;
      fire('CODER_FAILED', c, detail);
    }
    if (inflight || qa || cleared.has(c.id)) holdStall(findings, c.id);
    const recovery =
      isUnblockList(role(c.list)) || (dispatchWatch && ctx.assistantRoute !== 'shadow')
        ? null
        : planCardRecovery(c, linked, {
            description: descriptions[c.id] || '',
            recoveries: ctx.recoveries || [],
            epic,
            comments: listedComments(c, comments),
            now,
            thresholds: th,
            listRole: role(c.list),
            pullStates,
            cardPulls: ctx.cardPulls || [],
            linkedComplete: ctx.runnersComplete !== false,
            recoveriesComplete: ctx.recoveriesComplete !== false,
          });
    if (recovery) {
      if (recovery.kind !== 'edited') recoveries.push(recovery);
      holdStall(findings, c.id);
    }
    if (role(c.list) === LISTS.question && age !== null && age > th.questionWaitHours)
      fire('QUESTION_WAIT', c, `in ${c.list} for ${fmtH(age)} (limit ${th.questionWaitHours}h)`);
    if (role(c.list) === LISTS.qa && !closing.has(c.id)) {
      // The reviewer seat's clock (2026-11-09): a QA card with a reviewer DISPATCH waits on
      // REVIEW_WAIT, never on QA_WAIT; a QA card without one keeps the 24-hour QA_WAIT.
      const rows = listedComments(c, comments);
      const dispatch = latestReviewerDispatch(rows);
      if (dispatch) {
        const dispatchAt = commentAt(dispatch);
        const dispatchSha = headShaOf(dispatch.text);
        if (
          Number.isFinite(dispatchAt) &&
          now - dispatchAt >= th.reviewWaitMinutes * 60_000 &&
          !reviewAnsweredAfter(rows, dispatchAt, dispatchSha)
        ) {
          const headSha = dispatchSha || succeededCodingReportHead(rows);
          const minutes = Math.max(1, Math.round((now - dispatchAt) / 60_000));
          fire(
            'REVIEW_WAIT',
            c,
            `reviewer DISPATCH ${minutes}m ago with no ## REVIEW${dispatchSha ? ` for pull-request head ${dispatchSha.slice(0, 7)}` : ''} (limit ${th.reviewWaitMinutes} minutes)${headSha ? '' : '; the dispatch and the succeeded coding-agent report name no pull-request head'}`,
            { headSha: headSha || null },
          );
        }
      } else if (age !== null && age > th.qaWaitHours)
        fire('QA_WAIT', c, `in ${c.list} for ${fmtH(age)} (limit ${th.qaWaitHours}h)`);
    }
  }

  // REPORT_NO_LEARNED (PRD hub-admin-kit 6.11.2): a kit harness `## REPORT <kind>` without `### Learned` gets one
  // `## SWEEP REPORT_NO_LEARNED` per report (keyed by comment id). Never on `coding-agent` state reports, never a
  // stall, never escalated. Only reports inside the lookback window, so a first run does not nudge history.
  const harnessKinds = Array.isArray(ctx.reportKinds) ? ctx.reportKinds : REPORT_HARNESS_KINDS;
  const nudged =
    ctx.nudgedReports instanceof Set ? ctx.nudgedReports : new Set(ctx.nudgedReports || []);
  const reportComments = ctx.reportComments || {};
  if (harnessKinds.length) {
    for (const c of cards) {
      const items = reportComments[c.id] || comments[c.id] || [];
      for (const x of items) {
        if (!x?.id || nudged.has(String(x.id))) continue;
        if (!isHarnessReport(x, harnessKinds) || hasLearned(x.text)) continue;
        const age = hoursSince(x.at || x.createdAt, now);
        if (age === null || age > th.reportLookbackHours) continue;
        // A nudge already on the card for this report (its `report:` line) counts as sent.
        if (
          items.some(
            (y) =>
              y?.shape === 'SWEEP' &&
              y.kind === 'REPORT_NO_LEARNED' &&
              new RegExp(`^report: ${String(x.id).replace(/[^0-9A-Za-z_-]/g, '')}\\b`, 'm').test(
                String(y.text || ''),
              ),
          )
        )
          continue;
        nudged.add(String(x.id));
        findings.push({
          rule: 'REPORT_NO_LEARNED',
          cardId: c.id,
          card: c.name || c.id,
          cardNo: cardNo(c),
          list: c.list,
          detail: `## REPORT ${x.kind || ''} by ${x.by || '?'} at ${isoOf(x.at || x.createdAt)} has no ### Learned section (hub-card-report.v1)`,
          action: 'nudge',
          escalate: false,
          labels: [],
          human,
          flag: null,
          commentId: String(x.id),
          reportKind: x.kind || null,
        });
      }
    }
  }

  // Spend (D7): the tenant's window spend since the EPIC started, against the plan's estimate and cap.
  // Warnings only (WARN_RULES): the estimate and cap are planning numbers, not limits.
  const spend =
    typeof ctx.windowSpendUsd === 'number' && Number.isFinite(ctx.windowSpendUsd)
      ? ctx.windowSpendUsd
      : null;
  if (epic && spend !== null) {
    const est = Number(epic.state?.estimate_usd);
    const cap = Number(epic.state?.cap_usd);
    if (Number.isFinite(cap) && cap > 0 && spend > cap)
      fire('OVER_CAP', epic, `window spend ${spend} USD over cap_usd ${cap} (estimate ${est})`);
    else if (Number.isFinite(est) && est > 0 && spend > est)
      fire(
        'OVER_ESTIMATE',
        epic,
        `window spend ${spend} USD over estimate_usd ${est} (cap ${Number.isFinite(cap) ? cap : 'n/a'})`,
      );
  }

  // Near done: every work card Done, the closeout not.
  if (epic) {
    const work = cards.filter((c) => c.id !== epic.id && !isCloseout(c));
    const closeout = cards.find((c) => c.id !== epic.id && isCloseout(c));
    if (
      work.length &&
      work.every((c) => role(c.list) === LISTS.done) &&
      ((closeout && role(closeout.list) !== LISTS.done) ||
        (!closeout && epic.state?.status !== 'done'))
    ) {
      fire(
        'NEAR_DONE',
        epic,
        `${work.length} work card(s) Done; ${closeout ? `closeout ${closeout.name} in ${closeout.list}` : 'no closeout card yet'}`,
      );
    }
  }

  // Overlap: two In Progress cards whose ## OWNS intersect (descriptions fetched for that list only).
  const inProgress = cards
    .filter(
      (c) =>
        role(c.list) === LISTS.inProgress &&
        (!epic || c.id !== epic.id) &&
        typeof descriptions[c.id] === 'string',
    )
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  for (let i = 0; i < inProgress.length; i++) {
    const oa = parseOwns(descriptions[inProgress[i].id]);
    if (!oa) continue;
    for (let j = i + 1; j < inProgress.length; j++) {
      const ob = parseOwns(descriptions[inProgress[j].id]);
      if (ob && ownsIntersect(oa, ob))
        fire(
          'OWNS_OVERLAP',
          inProgress[j],
          `## OWNS intersects with ${cardNo(inProgress[i]) || inProgress[i].name} (${inProgress[i].id}); one implementer per path (L2)`,
        );
    }
  }

  // A card whose depends_on are all Done (or moving to Done this pass) is released.
  // Short ids match STATE.card; unknown names stay blocked.
  const doneIds = new Set(doneMoves.map((move) => move.cardId));
  const satisfied = (name) => {
    const hit = cards.find((card) => card.id === name || cardNo(card) === name);
    if (!hit) return false;
    return role(hit.list) === LISTS.done || doneIds.has(hit.id);
  };
  for (const c of cards) {
    if (epic && c.id === epic.id) continue;
    if (role(c.list) === LISTS.done || doneIds.has(c.id) || isCloseout(c)) continue;
    const deps = idList(c.state?.depends_on ?? c.state?.dependsOn)
      .map((name) => String(name || '').trim())
      .filter(Boolean);
    if (!deps.length || !deps.every(satisfied)) continue;
    fire('DEPENDENCY_MET', c, `depends_on ${deps.join(', ')} is Done`, {
      action: 'stop',
      flag: null,
      escalate: false,
      labels: [],
    });
  }

  return { findings, qaMoves, doneMoves, epic, windowSpendUsd: spend, recoveries, resets };
}

/** Personas that may take a turn on this board: assignees, owner, reviewer, contributors, plus alias targets. */
export function knownAgentsOf(summary, aliases = {}) {
  const out = new Set();
  const add = (raw) => {
    const id = resolvePersona(raw, aliases);
    if (id) out.add(id);
  };
  for (const c of summary.cards || []) for (const a of c.assignees || []) add(a);
  const st = summary.epic?.state || {};
  for (const k of ['owner', 'reviewer']) if (typeof st[k] === 'string') add(st[k]);
  for (const c of Array.isArray(st.contributors) ? st.contributors : []) add(c);
  for (const id of Object.values(aliases)) if (typeof id === 'string' && id) out.add(id);
  return [...out].sort();
}

// A work card whose state.parent is the literal placeholder "EPIC" (no real epic id)
// still resolves to the EPIC owner here; the fast path wakes that owner on a human
// comment. Board-level noEpic/done skips are audited via data.skipped[].
/** The persona that takes the turn: the card's first assignee, else the EPIC owner. */
export function agentFor(f, summary, aliases = {}) {
  const card = (summary.cards || []).find((c) => c.id === f.cardId);
  const assignee = card?.assignees
    ?.map((a) => resolvePersona(a, aliases))
    .find((a) => a && a !== 'coding-agent');
  return assignee || resolvePersona(summary.epic?.state?.owner, aliases) || null;
}

export function renderTurnMessage(
  f,
  summary,
  { correlationId, tools = [], model = '', timeoutSeconds = 0 } = {},
) {
  return [
    `## SWEEP ${f.rule} — bounded turn for card ${f.cardNo || f.cardId} (${f.card}) in ${f.list} on board ${summary.board?.name || summary.board?.id || ''}`,
    f.detail,
    '',
    'You own this card. Finish in ONE durable action on the board (board-conventions): re-dispatch with a diagnosis (forked card), answer the question, review and move to Done, cut the closeout card, move to Human Review with a mention, or comment `## SWEEP intentionally-idle <reason>`. Status-only output is a defect.',
    `Tools you may use: ${tools.join(', ')}. Do not call anything else. Model lane: ${model}. Deadline: ${timeoutSeconds}s.`,
    `bw_correlation_id: ${correlationId}`,
  ].join('\n');
}

export function renderSweepComment(f, { mode = 'report', runId = '' } = {}) {
  const lines = [
    `## SWEEP ${f.rule}`,
    f.detail,
    `card: ${f.cardNo || f.card}; list: ${f.list}; action: ${f.action}${f.labels?.length ? `; labels: ${f.labels.join(', ')}` : ''}`,
  ];
  if (f.rule === 'CODER_FAILED') {
    const named = /runner\s+([A-Za-z0-9_-]+)/.exec(String(f.detail || ''));
    if (named) lines.push(`runner: ${named[1]}`);
  }
  if (f.rule === 'DISPATCH_NO_REPORT' && f.commentId) lines.push(`dispatch: ${f.commentId}`);
  if (f.action === 'warn')
    lines.push('cost warning only: work continues; nothing was moved or paused.');
  if (f.rule === 'REPORT_NO_LEARNED') {
    lines.push(`report: ${f.commentId}`);
    lines.push(
      'Please add a `### Learned` section to your next REPORT (or an addendum to this one): durable facts with their source, `rule:` for a standing rule the hub admin stated, `decision:` for who decided what. Write `- none` when nothing was learned. This nudge is sent once per report.',
    );
  }
  if (f.action === 'human-review') {
    const why =
      f.rule === 'OWNS_OVERLAP'
        ? 'two cards claim the same paths'
        : 'the third finding on this card (stalled)';
    lines.push(`Human Review: ${why}. Answer on this card.`);
    if (f.human) lines.push(`human: ${f.human}`);
  }
  lines.push(`sweep: ${mode}; run ${runId}; no model was called`);
  return lines.join('\n');
}

/** Rewrite fields of the first fenced ```json block (the `## STATE` block); null when there is none. */
export function patchStateBlock(description, patch) {
  if (typeof description !== 'string') return null;
  const re = /```json\s*\n([\s\S]*?)```/;
  const m = re.exec(description);
  if (!m) return null;
  let state;
  try {
    state = JSON.parse(m[1]);
  } catch {
    return null;
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const next = `\`\`\`json\n${JSON.stringify({ ...state, ...patch }, null, 2)}\n\`\`\``;
  return description.slice(0, m.index) + next + description.slice(m.index + m[0].length);
}

// ---------------------------------------------------------------------------
// Governed gateway client (MCP streamable-http, JSON-RPC tools/call)

/**
 * JSON or SSE body of a tools/call -> the tool's document; throws on errors. The document is the result's
 * `structuredContent` when the server sends one (mcp-planka >= 0.7.0: lossless), else the JSON of its text.
 * `expect: 'object'` (every read the sweep and fast path make) throws unless that yields a JSON object: a text
 * that is not JSON (a clipped prefix, "(no projects)") is an error on the audit record, never an empty tenant.
 * Without `expect` a non-JSON text comes back as the string (write confirmations).
 */
export function parseToolResult(body, { expect = null, tool = 'tool' } = {}) {
  let text = String(body || '').trim();
  if (/^(event|data|id|retry):/m.test(text) && !text.startsWith('{')) {
    const datas = text
      .split('\n')
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim());
    text = datas.length ? datas[datas.length - 1] : '';
  }
  let rpc;
  try {
    rpc = JSON.parse(text);
  } catch {
    throw new Error(`gateway answered non-JSON (${text.slice(0, 120)})`);
  }
  if (rpc.error)
    throw new Error(
      `gateway error: ${rpc.error.message || 'error'}${rpc.error.data?.type ? ` (${rpc.error.data.type})` : ''}`,
    );
  const content = rpc.result?.content?.[0]?.text ?? '';
  if (rpc.result?.isError) throw new Error(`tool error: ${String(content).slice(0, 300)}`);
  const sc = rpc.result?.structuredContent;
  if (sc && typeof sc === 'object' && !Array.isArray(sc)) return sc;
  let doc;
  try {
    doc = JSON.parse(content);
  } catch {
    if (expect === 'object') {
      const text = String(content);
      const cut = /\[truncated: /.test(text) ? '; the server cut it at its text limit' : '';
      throw new Error(
        `${tool} answered ${text.length} chars of non-JSON text${cut} (no structuredContent): ${text.slice(0, 80)}`,
      );
    }
    return content;
  }
  if (expect === 'object' && (!doc || typeof doc !== 'object' || Array.isArray(doc)))
    throw new Error(
      `${tool} answered ${Array.isArray(doc) ? 'an array' : typeof doc}, not a JSON object`,
    );
  return doc;
}

/** Read tools of the sweep and fast path: their answer must be a JSON object (parseToolResult `expect`). */
const OBJECT_READS = new Set([
  'planka_list_projects',
  'planka_list_boards',
  'planka_board_summary',
  'planka_list_comments',
  'planka_get_card',
  'planka_list_board_members',
]);

/**
 * Every active board of the tenant, as the caller's Planka user sees it: [{ boardId, projectId }] from
 * planka_list_projects (its `included.boards`, mcp-planka >= 0.7.0; else one planka_list_boards per project).
 * Hidden projects (the module's template project) are skipped. Throws on a malformed answer.
 */
export async function projectBoards(client, slug) {
  const projects = await client.call(slug, 'planka_list_projects', {});
  if (!Array.isArray(projects?.items))
    throw new Error(`planka_list_projects: no items array in the answer (${typeof projects})`);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const visible = projects.items.filter((p) => p && p.id && p.isHidden !== true);
  const ids = new Set(visible.map((p) => String(p.id)));
  const out = [];
  const included = projects.included?.boards;
  if (Array.isArray(included)) {
    // biome-ignore-start lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    for (const b of included)
      if (b && b.id && ids.has(String(b.projectId)))
        out.push({ boardId: String(b.id), projectId: String(b.projectId) });
    // biome-ignore-end lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  } else {
    for (const p of visible) {
      const lb = await client.call(slug, 'planka_list_boards', { projectId: String(p.id) });
      if (!Array.isArray(lb?.boards))
        throw new Error(`planka_list_boards ${p.id}: no boards array in the answer`);
      // biome-ignore-start lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      for (const b of lb.boards)
        if (b && b.id) out.push({ boardId: String(b.id), projectId: String(p.id) });
      // biome-ignore-end lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    }
  }
  return {
    projects: visible.length,
    hiddenProjects: projects.items.length - visible.length,
    boards: out,
  };
}

const HUB_AGENT_ACTOR = 'hub-agent';

/** Teams / Entra object id (X-Axle-Actor). Anything else, including the hub agent, is dropped. */
export function microsoftActor(raw) {
  if (typeof raw !== 'string') return '';
  const actor = raw.trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(actor) ? actor : '';
}

/** A Microsoft object id, or the exact hub-agent actor. Lookalikes are dropped. */
export function gatewayActor(raw) {
  const oid = microsoftActor(raw);
  if (oid) return oid;
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase() === HUB_AGENT_ACTOR ? HUB_AGENT_ACTOR : '';
}

export class GatewayToolClient {
  /** `persona`: optional roster persona id sent as X-Axle-Persona (the gateway signs it, C13 v2); the sweep sends none. */
  constructor({
    url,
    tenantJwt,
    fetch: fetchImpl = globalThis.fetch,
    server = 'planka',
    timeoutMs = 30_000,
    now = Date.now,
    persona = '',
  }) {
    this.url = String(url || '').replace(/\/$/, '');
    this.tenantJwt = tenantJwt;
    this.fetch = fetchImpl;
    this.server = server;
    this.timeoutMs = timeoutMs;
    this.now = now;
    this.persona = String(persona || '')
      .trim()
      .toLowerCase();
    this.seq = 0;
    this.tokens = new Map();
  }

  token(slug) {
    const cached = this.tokens.get(slug);
    if (cached && Date.parse(cached.expiresAt) - this.now() > 120_000) return cached.token;
    const minted = this.tenantJwt.mint(slug, 900);
    this.tokens.set(slug, minted);
    return minted.token;
  }

  /** Per-person Planka write. Never the cached hub-tenant token, and never a persona header. */
  humanToken(slug, human) {
    const subject = String(human?.subject || '').trim();
    const email = String(human?.email || '')
      .trim()
      .toLowerCase();
    if (!subject || !email)
      throw new Error('human planka write requires the OIDC subject and email');
    const cacheKey = `${slug}\0${subject}\0${email}`;
    const cached = this.tokens.get(cacheKey);
    if (cached && Date.parse(cached.expiresAt) - this.now() > 120_000) return cached.token;
    if (typeof this.tenantJwt.mintHuman !== 'function')
      throw new Error('tenant JWT signer cannot mint a per-person Planka token');
    const minted = this.tenantJwt.mintHuman(slug, { subject, email }, 900);
    this.tokens.set(cacheKey, minted);
    return minted.token;
  }

  async call(
    slug,
    name,
    args = {},
    {
      expect = OBJECT_READS.has(name) ? 'object' : null,
      human = null,
      persona = undefined,
      actor = null,
      hubAgentAudit = '',
      hubAgentFetch = '',
    } = {},
  ) {
    const id = ++this.seq;
    const bearer = human ? this.humanToken(slug, human) : this.token(slug);
    // Entra object id from the brief's turn, or the exact hub-agent actor. The gateway
    // drops caller signatures and re-signs the actor. A hub-agent download also sends the
    // audit line and the fetch grant for the file this brief named. This process never
    // sends an index-purpose header.
    const callPersona =
      persona === undefined
        ? this.persona
        : String(persona || '')
            .trim()
            .toLowerCase();
    const personaId = PERSONA_RE.test(callPersona) ? callPersona : '';
    const actorId = gatewayActor(actor);
    const hubAgent = actorId === HUB_AGENT_ACTOR;
    const audit = hubAgent ? String(hubAgentAudit || '').trim() : '';
    const fetchGrant = hubAgent ? String(hubAgentFetch || '').trim() : '';
    const res = await this.fetch(`${this.url}/mcp/${this.server}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bearer}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(human || !personaId ? {} : { 'x-axle-persona': personaId }),
        ...(actorId ? { 'x-axle-actor': actorId } : {}),
        ...(audit ? { 'x-axle-hub-agent-audit': audit } : {}),
        ...(fetchGrant ? { 'x-axle-hub-agent-fetch': fetchGrant } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`gateway ${res.status} on ${name}: ${text.slice(0, 200)}`);
    return parseToolResult(text, { expect, tool: name });
  }
}

// ---------------------------------------------------------------------------

/** Sweep rules whose fresh findings become lessons (PRD F3a): stalls, overruns and failed coders; not the human gates. */
export const LESSON_RULES = new Set([
  'NO_REPORT',
  'STOPPED_NO_REPORT',
  'OVERDUE',
  'OVER_ESTIMATE',
  'OVER_CAP',
  'CODER_FAILED',
]);

const MISSED_FAILURE_STATUSES = new Set(['failed', 'timed-out']);
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REMEDIATION_TOUCH_WINDOW_HOURS = 24 * 30;

/**
 * Software Factory Phase 7 (S701, SF decision 36): select failed or timed-out runner rows that the
 * board sweep missed in this pass — either cardless runs (no `cardId`) or runs whose board/card
 * was not on any board the sweep read. Returned oldest-first so earlier runs file and repeats touch.
 */
function missedFailedRunners(runners, { sweptCards = [], sweptBoardIds = new Set() } = {}) {
  const missed = [];
  for (const runner of runners || []) {
    if (!runner?.id || !MISSED_FAILURE_STATUSES.has(runner.status)) continue;
    const hasBoard = runner.boardId != null && String(runner.boardId).trim() !== '';
    if (hasBoard && !sweptBoardIds.has(String(runner.boardId))) {
      missed.push({ runner, missReason: 'unread-board' });
      continue;
    }
    if ((sweptCards || []).some((card) => card && linkedRunners(card, [runner]).length > 0)) {
      continue;
    }
    const hasCard = runner.cardId != null && String(runner.cardId).trim() !== '';
    missed.push({ runner, missReason: hasCard || hasBoard ? 'unread-board' : 'cardless' });
  }
  return missed.reverse();
}

/**
 * Build a redacted, content-free lesson input and N2-safe audit metadata for a missed failed run.
 * Never includes runner titles, brief bodies, raw errors, secrets, or tokens.
 */
function remediationLessonInput(runner, missReason) {
  const safeRepo = SAFE_REPO_RE.test(String(runner.repo || '').trim())
    ? String(runner.repo).trim()
    : 'unknown';
  const failureReason =
    runner.failureReason ||
    classifyRunnerFailure(runner.errorClass || '', runner.status).errorClass ||
    (runner.status === 'timed-out' ? 'timeout' : 'failed');
  const dedupeKey = `sweep:remediation:${missReason}:${safeRepo}:${failureReason}`.slice(0, 200);
  const scopeDesc = missReason === 'cardless' ? 'cardless run' : 'run on unread board';
  const symptom = `Missed ${scopeDesc} ${runner.status} (${failureReason}) on repo ${safeRepo}`
    .replace(/\s+/g, ' ')
    .slice(0, 500);
  return {
    input: {
      source: 'run_failure',
      symptom,
      target: null,
      proposedChange: null,
      scope: 'tenant',
      evidence: [{ kind: 'runner', ref: String(runner.id) }],
      persona: 'sweep',
      dedupeKey,
      labels: [],
    },
    meta: {
      dedupeKey,
      missReason,
      failureReason,
      repo: safeRepo,
    },
  };
}

export class Sweep {
  /**
   * config: { intervalSeconds, mode, tenants: parseSweepTenants(...), thresholds }
   * spend: async (slug, sinceIso) => usd | null  (window spend; C23 wires LiteLLM; null = spend rules off)
   */
  constructor({
    pool,
    audit,
    tenantJwt,
    gatewayUrl,
    fetch: fetchImpl,
    config,
    spend = null,
    directives = null,
    lessons = null,
    github = null,
    repos = null,
    mentionQueue = null,
    assistantSettings = null,
    needsAdmin = null,
    issueWatcher = null,
    recover = null,
    now = Date.now,
    boardProfiles = BOARD_PROFILES,
    threadBindings = null,
    threadPoster = null,
    softwareFactory = null,
  }) {
    this.boardProfiles = boardProfiles;
    this.pool = pool;
    this.audit = audit;
    this.directives = directives;
    this.github = github;
    this.repos = repos;
    this.mentionQueue = mentionQueue;
    this.assistantSettings = assistantSettings;
    this.needsAdmin = needsAdmin;
    this.issueWatcher = issueWatcher;
    // Card-only re-dispatch (section 4.3). Null in report mode and in tests that do not recover.
    this.recover = recover;
    // Fleet self-improvement F3: fresh findings on LESSON_RULES file or touch a lesson (deterministic; null = off).
    this.lessons = lessons;
    // Software Factory flags (S701, default off). Accepts top-level option or config.softwareFactory.
    this.softwareFactory =
      softwareFactory && typeof softwareFactory === 'object'
        ? softwareFactory
        : config?.softwareFactory && typeof config.softwareFactory === 'object'
          ? config.softwareFactory
          : {};
    this.cfg = {
      mode: 'report',
      tenants: {},
      assistantRoute: 'off',
      hubSlug: 'hub',
      thresholds: DEFAULT_THRESHOLDS,
      intervalSeconds: 3600,
      ...(config || {}),
    };
    const follow =
      config?.issueFollow && typeof config.issueFollow === 'object' ? config.issueFollow : {};
    const followMode = ['inherit', 'report', 'act'].includes(follow.mode) ? follow.mode : 'inherit';
    this.cfg.issueFollow = {
      enabled: follow.enabled === true,
      boardId: String(follow.boardId || '').trim(),
      mode: followMode,
    };
    this.cfg.turn = { ...TURN_DEFAULTS, ...(config?.turn || {}) };
    const loop = config?.threadLoop || {};
    this.cfg.threadLoop = {
      enabled: false,
      followup: 'post',
      staleHours: 24,
      rule: 'hub-admin-assistant',
      botAuthors: [...DEFAULT_MACHINE_AUTHORS],
      ...loop,
      digest: {
        hour: 8,
        timeZone: 'America/Chicago',
        weekdays: true,
        channel: 'hub-ops',
        ...(loop.digest || {}),
      },
    };
    this.threadPoster = threadPoster;
    this.threadBindings =
      threadBindings || (this.cfg.threadLoop.enabled ? new MemoryThreadBindings() : null);
    this.parkedWaiting = [];
    // REPORT_NO_LEARNED harness kinds (SWEEP_REPORT_HARNESS_KINDS); [] turns the rule off.
    this.cfg.reportKinds = Array.isArray(config?.reportKinds)
      ? config.reportKinds
      : [...REPORT_HARNESS_KINDS];
    this.spend = spend;
    this.now = now;
    this.client = tenantJwt
      ? new GatewayToolClient({ url: gatewayUrl, tenantJwt, fetch: fetchImpl, now })
      : null;
    this.running = false;
    this.last = {};
    // REVIEW_WAIT starts (2026-11-09): slug:cardId -> Set(head SHA). The card's own queued
    // sub-agent report is the durable marker; this map covers a failed report post.
    this.reviewStarts = new Map();
    // S701 remediation dedupe within process: `${slug}:${runnerId}` already processed.
    this.remediatedRunners = new Set();
  }

  get tenantSlugs() {
    return Object.entries(this.cfg.tenants)
      .filter(([, t]) => t.enabled)
      .map(([slug]) => slug);
  }

  get enabled() {
    return Boolean(this.client) && this.tenantSlugs.length > 0;
  }

  aliasesFor(slug) {
    const map = this.cfg.personaAliases;
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    return (map && map[slug]) || {};
  }

  /**
   * Fleet self-improvement F3a: a fresh finding on a capture rule files a lesson (source `sweep`) keyed by
   * rule and card archetype, so a second occurrence touches the row (recurrence) instead of adding one. The
   * Lessons class redacts and caps; this never throws into the sweep.
   */
  async captureLesson(slug, finding, card, summary) {
    if (!this.lessons || !LESSON_RULES.has(finding.rule)) return null;
    const archetype = card?.state?.archetype || summary?.epic?.state?.archetype || 'project';
    const input = {
      source: 'sweep',
      symptom: `Sweep ${finding.rule} on card ${finding.card}: ${finding.detail || finding.action}`
        .replace(/\s+/g, ' ')
        .slice(0, 500),
      target: null,
      proposedChange: null,
      scope: 'tenant',
      evidence: [{ kind: 'card', ref: String(finding.cardId) }],
      persona: 'sweep',
      dedupeKey: `sweep:${finding.rule}:${String(archetype).replace(/\s+/g, '-')}`,
      labels: [],
    };
    try {
      // Hourly ticks on the same stalled card are one occurrence: touch at most once per card per 20 h.
      return await this.lessons.file(
        slug,
        input,
        { kind: 'hub', slug: null },
        { mirror: true, touchWindowHours: 20 },
      );
    } catch (err) {
      log.warn('sweep lesson capture failed', {
        slug,
        rule: finding.rule,
        card: finding.cardId,
        error: err.message,
      });
      return null;
    }
  }

  /** Runner ids already remediated for this tenant (in-memory + durable audit_events). */
  async processedRemediationRunners(slug) {
    const seen = new Set();
    const prefix = `${slug}:`;
    for (const key of this.remediatedRunners) {
      if (key.startsWith(prefix)) seen.add(key.slice(prefix.length));
    }
    if (typeof this.audit?.list === 'function') {
      try {
        const rows = await this.audit.list(slug, {
          event: SF_COUNTER_EVENTS.remediationLessonsFiled,
          limit: 500,
        });
        for (const row of rows || []) {
          const id = row?.data?.runnerId || row?.subject;
          if (id) seen.add(String(id));
        }
      } catch (err) {
        log.warn('sweep remediation audit lookup failed', { slug, error: err.message });
      }
    }
    return seen;
  }

  /**
   * Software Factory Phase 7 (S701, SF decision 36, N1, N2): when `softwareFactory.enabled` and
   * `softwareFactory.remediation` are both true, inspect recent failed/timed-out runners missed by
   * the board sweep (cardless runs or runs whose board/card was not read in this pass) and file or
   * touch one redacted lesson per stable dedupe key. Never opens a Planka card and never dispatches
   * a runner. Records `sf.remediation-lesson-filed` (allowlisted, content-free) when a new lesson
   * is filed, avoiding duplicate audit counts for an already-processed `runnerId`.
   */
  async captureMissedFailedRuns(slug, { runId, sweptCards = [], sweptBoardIds = new Set() } = {}) {
    const remediationOn = Boolean(
      this.softwareFactory?.enabled && this.softwareFactory?.remediation,
    );
    if (!remediationOn || !this.lessons) return { checked: 0, filed: 0, touched: 0 };
    const runners = await this.runnersFor(slug);
    const missed = missedFailedRunners(runners, { sweptCards, sweptBoardIds });
    if (!missed.length) return { checked: 0, filed: 0, touched: 0 };
    const processed = await this.processedRemediationRunners(slug);
    let checked = 0;
    let filed = 0;
    let touched = 0;
    for (const { runner, missReason } of missed) {
      const runnerId = String(runner.id);
      if (processed.has(runnerId)) continue;
      checked += 1;
      const { input, meta } = remediationLessonInput(runner, missReason);
      let lesson = null;
      try {
        lesson = await this.lessons.file(
          slug,
          input,
          { kind: 'hub', slug: null },
          { mirror: true, touchWindowHours: REMEDIATION_TOUCH_WINDOW_HOURS },
        );
      } catch (err) {
        log.warn('sweep remediation lesson capture failed', {
          slug,
          runnerId,
          missReason,
          error: err.message,
        });
        continue;
      }
      this.remediatedRunners.add(`${slug}:${runnerId}`);
      processed.add(runnerId);
      if (!lesson) continue;
      const isNew = lesson.recurrence === undefined || Number(lesson.recurrence) === 1;
      if (isNew) {
        filed += 1;
        if (typeof this.audit?.append === 'function') {
          await this.audit.append({
            slug,
            event: SF_COUNTER_EVENTS.remediationLessonsFiled,
            actor: 'control-api',
            subject: runnerId,
            data: {
              runnerId,
              lessonId: lesson.id ? String(lesson.id) : null,
              dedupeKey: meta.dedupeKey,
              missReason: meta.missReason,
              status: runner.status,
              failureReason: meta.failureReason,
              repo: meta.repo,
              runId: runId || null,
            },
          });
        }
      } else {
        touched += 1;
      }
    }
    return { checked, filed, touched };
  }

  async run() {
    if (this.running) return this.last;
    this.running = true;
    const out = {};
    try {
      for (const slug of this.tenantSlugs) out[slug] = await this.runTenant(slug);
    } finally {
      this.running = false;
    }
    this.last = out;
    return out;
  }

  async runTenant(slug, { mode: modeOverride, trigger = 'schedule', boardId = null } = {}) {
    const t = this.cfg.tenants[slug];
    if (!this.client)
      throw Object.assign(new Error('sweep disabled: no tenant JWT signing key'), { status: 503 });
    if (!t)
      throw Object.assign(new Error(`tenant ${slug} has no sweep entry (SWEEP_TENANTS)`), {
        status: 404,
      });
    const mode = modeOverride || t.mode || this.cfg.mode;
    if (!SWEEP_MODES.includes(mode))
      throw Object.assign(new Error(`mode must be one of ${SWEEP_MODES.join(', ')}`), {
        status: 400,
      });
    const thresholds = t.thresholds || this.cfg.thresholds;
    this.parkedWaiting = [];
    const runId = randomUUID();
    // projects / boardsSeen: what the tenant's Planka user sees; boards: project boards swept; skipped: boards
    // seen but not swept (noEpic, done, nonStandard); errors: the tenant read or a board that failed.
    const counts = {
      projects: 0,
      boardsSeen: 0,
      boards: 0,
      cards: 0,
      findings: 0,
      writes: 0,
      turns: 0,
      turnErrors: 0,
      errors: 0,
      modelCalls: 0,
      skipped: { noEpic: 0, done: 0, nonStandard: 0 },
      rules: {},
    };
    const budget = { turnsLeft: this.cfg.turn.maxPerRun };
    const boards = [];
    const boardErrors = [];
    const nonStandard = [];
    const skipped = [];
    const sweptCards = [];
    const sweptBoardIds = new Set();
    let error = null;
    const started = this.now();
    try {
      const seen = await projectBoards(this.client, slug);
      counts.projects = seen.projects;
      // A drill selects one visible board; an unknown id never falls back to all boards.
      // Scheduled runs omit boardId and retain the complete sweep.
      const selected = boardId ? seen.boards.filter((b) => b.boardId === boardId) : seen.boards;
      if (boardId && !selected.length) throw new Error('requested sweep board was not found');
      counts.boardsSeen = selected.length;
      const followId = this.shouldFollowIssues(slug, this.cfg.issueFollow?.boardId)
        ? String(this.cfg.issueFollow.boardId)
        : '';
      let followSeen = false;
      for (const b of selected) {
        if (followId && b.boardId === followId) followSeen = true;
        try {
          const result = await this.sweepBoard(slug, {
            ...b,
            mode,
            thresholds,
            runId,
            counts,
            budget,
            nonStandard,
            skipped,
            sweptCards,
            sweptBoardIds,
          });
          if (result) boards.push(result);
        } catch (err) {
          // One board's failure (a malformed answer, a gateway 429) is on the record and the rest are swept.
          counts.errors++;
          boardErrors.push({ boardId: b.boardId, error: err.message.slice(0, 300) });
          log.warn('sweep board failed', { slug, runId, boardId: b.boardId, error: err.message });
        }
      }
      // A drill of some other board does not also scan the issue-follow board.
      if (followId && !followSeen && !boardId) {
        try {
          const summary = await this.client.call(slug, 'planka_board_summary', {
            boardId: followId,
            withComments: true,
          });
          const followed = await this.followLinkedIssues(slug, summary, { mode, runId });
          counts.issueFollow = (counts.issueFollow || 0) + followed.checked;
          counts.writes += followed.writes || 0;
        } catch (err) {
          counts.errors++;
          log.warn('issue follow board failed', {
            slug,
            runId,
            boardId: followId,
            error: err.message,
          });
        }
      }
    } catch (err) {
      counts.errors++;
      error = err.message;
      log.warn('sweep tenant failed', { slug, runId, error: err.message });
    }
    const remediationOn = Boolean(
      this.softwareFactory?.enabled && this.softwareFactory?.remediation,
    );
    if (!error && remediationOn && !boardId) {
      try {
        const remediation = await this.captureMissedFailedRuns(slug, {
          runId,
          sweptCards,
          sweptBoardIds,
        });
        counts.remediationLessonsFiled = remediation.filed;
        counts.remediationLessonsTouched = remediation.touched;
      } catch (err) {
        log.warn('sweep remediation failed', { slug, runId, error: err.message });
      }
    }
    if (!error) {
      try {
        const digest = await this.maybePostDigest();
        if (digest) counts.digest = digest;
      } catch (err) {
        log.warn('waiting digest failed', { slug, runId, error: err.message });
      }
    }
    const data = {
      runId,
      mode,
      trigger,
      ...(boardId ? { boardId } : {}),
      counts,
      durationMs: this.now() - started,
      ...(error ? { error } : {}),
      ...(boardErrors.length ? { boardErrors: boardErrors.slice(0, 20) } : {}),
      ...(nonStandard.length ? { nonStandard: nonStandard.slice(0, 20) } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {}),
    };
    await this.audit.append({
      slug,
      event: 'sweep.run',
      actor: 'control-api',
      subject: runId,
      data,
    });
    return {
      runId,
      mode,
      ...(boardId ? { boardId } : {}),
      counts,
      boards,
      ...(error ? { error } : {}),
      ...(boardErrors.length ? { boardErrors } : {}),
      ...(nonStandard.length ? { nonStandard } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, 20) } : {}),
    };
  }

  /**
   * Issue follow is off unless this hub turned it on for one board. A spoke sweep never follows.
   * The board does not have to match a project-board profile; Axle Issues may only have Done.
   */
  shouldFollowIssues(slug, boardId) {
    const follow = this.cfg.issueFollow;
    if (!follow?.enabled || !follow.boardId) return false;
    if (String(boardId) !== String(follow.boardId)) return false;
    return slug === this.cfg.hubSlug;
  }

  async sweepBoard(
    slug,
    {
      boardId,
      projectId,
      mode,
      thresholds,
      runId,
      counts,
      budget = { turnsLeft: this.cfg.turn.maxPerRun },
      nonStandard = [],
      skipped = [],
      sweptCards = null,
      sweptBoardIds = null,
    },
  ) {
    const summary = await this.client.call(slug, 'planka_board_summary', {
      boardId,
      withComments: true,
    });
    if (this.shouldFollowIssues(slug, boardId)) {
      try {
        const followed = await this.followLinkedIssues(slug, summary, { mode, runId });
        counts.issueFollow = (counts.issueFollow || 0) + followed.checked;
        counts.writes += followed.writes || 0;
      } catch (err) {
        counts.errors++;
        log.warn('issue follow failed', { slug, runId, boardId, error: err.message });
      }
    }
    const skip = (why, extra = {}) => {
      if (counts.skipped) counts.skipped[why] = (counts.skipped[why] || 0) + 1;
      skipped.push({
        boardId,
        boardName: String(summary?.board?.name || ''),
        reason: why,
        ...extra,
      });
      return null;
    };
    if (!summary.epic && !(slug === this.cfg.hubSlug && (summary.cards || []).some(assistantOwned)))
      return skip('noEpic'); // not a project board (workflow boards, templates)
    if (summary.epic?.state?.status === 'done') return skip('done');
    const profile = boardProfile(summary.lists, this.boardProfiles);
    const role = (list) =>
      profile?.roles?.[list] || (reviewListKind(list) !== null ? LISTS.humanReview : list);
    if (!profile) {
      nonStandard.push({
        boardId,
        name: String(summary.board?.name || ''),
        lists: (summary.lists || []).map((l) => l.name),
      });
      return skip('nonStandard');
    }
    counts.boards++;
    const cards = summary.cards || [];
    counts.cards += cards.length;
    if (sweptBoardIds) sweptBoardIds.add(String(boardId));
    if (sweptCards) for (const c of cards) if (c?.id) sweptCards.push(c);
    const comments = {};
    for (const c of cards.filter(
      (x) => role(x.list) === LISTS.humanReview && x.id !== summary.epic?.id,
    )) {
      const doc = await this.client.call(slug, 'planka_list_comments', { cardId: c.id, limit: 5 });
      comments[c.id] = (doc?.comments || []).map(viewedComment);
    }
    for (const c of cards.filter((x) => assistantOwned(x) && !comments[x.id])) {
      const doc = await this.client.call(slug, 'planka_list_comments', {
        cardId: c.id,
        limit: 100,
      });
      comments[c.id] = (doc?.comments || []).map(viewedComment);
    }
    const descriptions = {};
    await this.descriptionsForDispatch(slug, cards, summary.epic?.id, descriptions, role);
    const inProgress = cards.filter(
      (x) => x.list === LISTS.inProgress && x.id !== summary.epic?.id,
    );
    if (inProgress.length >= 2) {
      for (const c of inProgress) {
        if (typeof descriptions[c.id] === 'string') continue;
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: c.id });
        if (typeof doc?.item?.description === 'string') descriptions[c.id] = doc.item.description;
      }
    }
    const { rows: runners, complete: runnersComplete } =
      await this.runnersForWithCompleteness(slug);
    await this.annotatePulls(runners);
    const pullStates = await this.annotateCardPulls(cards);
    await this.annotateBranchPulls(runners, cards, role);
    await this.descriptionsForRecovery(slug, cards, summary.epic?.id, runners, descriptions);
    const { rows: recoveryRows, complete: recoveriesComplete } =
      await this.recoveryRowsWithCompleteness(slug);
    for (const c of cards) {
      if (!c?.id || c.id === summary.epic?.id || comments[c.id]) continue;
      if (!linkedRunners(c, runners).some((r) => ENDED.has(r.status))) continue;
      const doc = await this.client.call(slug, 'planka_list_comments', { cardId: c.id, limit: 20 });
      comments[c.id] = (doc?.comments || []).map(viewedComment);
    }
    // A QA card carries the reviewer DISPATCH and the coding-agent reports REVIEW_WAIT reads.
    for (const c of cards) {
      if (!c?.id || c.id === summary.epic?.id || comments[c.id]) continue;
      if (role(c.list) !== LISTS.qa) continue;
      const doc = await this.client.call(slug, 'planka_list_comments', {
        cardId: c.id,
        limit: 100,
      });
      comments[c.id] = (doc?.comments || []).map(viewedComment);
    }
    const reportFailures = await this.reportEvents(slug);
    const reportComments = await this.reportCommentsFor(slug, cards, comments, thresholds);
    const nudgedReports = reportComments ? await this.nudgedReports(slug, boardId) : new Set();
    const priorFindings = await this.priorFindings(slug, boardId);
    let windowSpendUsd = null;
    if (this.spend) {
      try {
        const v = await this.spend(slug, summary.epic?.createdAt || null);
        windowSpendUsd = typeof v === 'number' && Number.isFinite(v) ? v : null;
      } catch (err) {
        log.warn('sweep spend lookup failed', { slug, boardId, error: err.message });
      }
    }
    const policy = this.policy?.current ? await this.policy.current() : null;
    const result = evaluateBoard(summary, {
      assistantRoute: this.cfg.assistantRoute,
      reportByMinutes: policy?.delegation?.report_by_minutes,
      now: this.now(),
      thresholds,
      windowSpendUsd,
      runners,
      comments,
      descriptions,
      priorFindings,
      reportFailures,
      listRoles: profile.roles,
      recoveries: recoveryRows,
      runnersComplete,
      recoveriesComplete,
      reportComments: reportComments || {},
      reportKinds: this.cfg.reportKinds,
      nudgedReports,
      pullStates,
      cardPulls: await this.referencingPulls(runners, cards, role),
      maxTimeoutSeconds: this.cfg.maxTimeoutSeconds ?? DISPATCH_TIMEOUT_MAX,
      machineAuthors: this.threadLoopOn() ? this.cfg.threadLoop.botAuthors : null,
    });
    counts.findings += result.findings.length;
    for (const f of result.findings) counts.rules[f.rule] = (counts.rules[f.rule] || 0) + 1;

    // A finding is `fresh` unless it repeats this rule's earlier `## SWEEP` on the card
    // (repeatsSweep): only fresh findings are commented and counted towards the escalation
    // (O2: two recoveries, then Human Review). Rows read here stay in `sweepRows`, not `comments`.
    const byId = new Map(cards.map((c) => [c.id, c]));
    const sweepRows = new Map();
    for (const f of result.findings) {
      const card = byId.get(f.cardId);
      f.fresh =
        NUDGE_RULES.has(f.rule) ||
        !(card?.lastComment?.shape === 'SWEEP' && card.lastComment.kind === f.rule);
      if (!f.fresh || NUDGE_RULES.has(f.rule)) continue;
      if (f.action === 'turn' && card?.lastComment?.shape !== 'SWEEP') continue;
      if (!comments[f.cardId] && !sweepRows.has(f.cardId)) {
        try {
          const doc = await this.client.call(slug, 'planka_list_comments', {
            cardId: f.cardId,
            limit: 20,
          });
          sweepRows.set(f.cardId, (doc?.comments || []).map(viewedComment));
        } catch {
          sweepRows.set(f.cardId, []);
        }
      }
      const rows = comments[f.cardId] || sweepRows.get(f.cardId) || [];
      if (repeatsSweep(f, card?.lastComment, rows)) f.fresh = false;
    }
    // REVIEW_WAIT's answer is the reviewer sub-agent (below), never a run-turn. The queued
    // sub-agent report is posted before the finding comment, so the card's last comment stays
    // this rule's own ## SWEEP and the next sweep does not repeat either.
    if (mode === 'act') {
      for (const f of result.findings) {
        if (f.rule !== 'REVIEW_WAIT' || !f.fresh) continue;
        const out = await this.respondReviewWait(slug, {
          summary,
          profile,
          card: byId.get(f.cardId),
          finding: f,
          rows: comments[f.cardId] || [],
          counts,
        });
        if (out && out.reason === 'the reviewer sub-agent delivered a review') f.fresh = false;
      }
    }
    let writes = 0;
    if (mode !== 'report') {
      writes += await this.applyQaMoves(slug, summary, profile, result.qaMoves);
      writes += await this.applyDoneMoves(slug, summary, result.doneMoves);
      writes += await this.applyRecoveries(slug, cards, result.recoveries, { mode, runId });
      if (result.resets?.length) await this.noteResets(slug, boardId, result.resets);
      const reviewResolution = resolveReviewLists(summary.lists);
      const humanReviewListId =
        reviewResolution.lists.length === 1 ? reviewResolution.lists[0].id : null;
      for (const f of result.findings) {
        const card = byId.get(f.cardId);
        if (isUnblockList(role(card?.list))) continue;
        if (f.fresh && f.action !== 'event') {
          await this.client.call(slug, 'planka_create_comment', {
            cardId: f.cardId,
            text: renderSweepComment(f, { mode, runId }),
          });
          writes++;
        }
        // Escalation only, and only into the board's single review list. A mixed board holds the move.
        if (
          mode === 'act' &&
          f.action === 'human-review' &&
          card &&
          reviewListKind(card.list) === null
        ) {
          if (reviewResolution.lists.length > 1) {
            log.warn('sweep review escalation held on mixed review lists', {
              slug,
              runId,
              boardId,
              cardId: card.id,
            });
            await this.audit.append({
              slug,
              event: 'sweep.review_escalation_held',
              actor: 'control-api',
              subject: String(card.id),
              data: {
                boardId,
                cardId: card.id,
                reason: 'mixed_review_lists',
                lists: reviewResolution.lists.map((list) => list.name),
              },
            });
          } else if (humanReviewListId) {
            await this.client.call(slug, 'planka_move_card', {
              cardId: f.cardId,
              listId: humanReviewListId,
            });
            writes++;
          }
        }
      }
      if (
        !isUnblockList(role(summary.epic?.list)) &&
        windowSpendUsd !== null &&
        summary.epic?.state &&
        summary.epic?.state.window_spend_usd !== windowSpendUsd
      ) {
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: summary.epic?.id });
        const patched = patchStateBlock(doc?.item?.description, {
          window_spend_usd: windowSpendUsd,
        });
        if (patched) {
          await this.client.call(slug, 'planka_update_card', {
            cardId: summary.epic?.id,
            description: patched,
          });
          writes++;
        }
      }
    }
    // Independent admin intake: gate inventory and old flags remain deliverable even
    // after a SWEEP comment. Only identifiers cross the trust boundary, never card text.
    // AX3 assistantKit.humanEscalation: when true, human escalations do not wake the assistant.
    // #2405 per-deployment Needs Admin Auto mode: when configured and OFF, never enqueue assistant
    // reviews for Human Review / Needs Admin cards during sweeps.
    const needsAdminAutoEnabled = this.assistantSettings
      ? await this.assistantSettings.isNeedsAdminAutoEnabled(this.cfg.hubSlug || 'hub')
      : null;
    if (mode === 'act' && slug === this.cfg.hubSlug && this.needsAdmin?.handleBoardCards) {
      try {
        await this.needsAdmin.handleBoardCards({
          slug,
          boardId,
          summary,
          commentsByCardId: comments,
          trigger: 'sweep',
        });
      } catch (err) {
        log.warn('sweep needs-admin card check failed', { slug, boardId, error: err.message });
      }
    }
    if (
      mode === 'act' &&
      slug === this.cfg.hubSlug &&
      this.cfg.assistantRoute === 'live' &&
      !this.cfg.humanEscalation &&
      needsAdminAutoEnabled !== false
    ) {
      const adminCards = new Map();
      for (const f of result.findings) {
        if (f.rule === 'CODER_FAILED' && !f.fresh) continue;
        if (findingFlag(f) === 'human-only' || f.rule === 'CODER_FAILED') {
          const owned = byId.get(f.cardId);
          // An agent-owned or STATE-less Human Review card is a return flag, not a Casey handoff.
          if (
            owned &&
            role(owned.list) === LISTS.humanReview &&
            reviewDisposition(owned) !== 'human'
          )
            continue;
          adminCards.set(f.cardId, f.rule);
        }
      }
      for (const card of cards) {
        const list = role(card.list);
        if (list === LISTS.blockers) adminCards.set(card.id, 'HUMAN_HANDOFF');
        else if (list === LISTS.humanReview && reviewDisposition(card) === 'human')
          adminCards.set(card.id, 'HUMAN_HANDOFF');
      }
      for (const [cardId, rule] of adminCards) {
        const card = byId.get(cardId);
        if (!card || role(card.list) === LISTS.done) continue;
        // Parked and human-gated cards are the weekday digest, not another silent stall.
        if (this.threadLoopOn() && isHumanGate(card, role(card.list))) continue;
        try {
          if (!this.mentionQueue) throw new Error('assistant queue unavailable');
          const commentId = this.threadLoopOn()
            ? stallAnchor(card, comments, rule, this.cfg.threadLoop.botAuthors)
            : card.updatedAt || card.createdAt || rule;
          const row = cardEventRow({
            card,
            boardId,
            commentId,
            event: 'card.stall',
            rule,
            now: this.now(),
          });
          const queued = await this.mentionQueue.enqueueEvent(row);
          if (!queued.postId || queued.status === 'full') throw new Error('assistant queue full');
          await this.audit.append({
            slug,
            event: 'event.queued',
            actor: 'control-api',
            subject: row.postId,
            data: { cardId, boardId, rule, source: 'admin-gate-inventory', status: queued.status },
          });
          // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
        } catch (err) {
          counts.turnErrors++;
          await this.audit.append({
            slug,
            event: 'event.queue_failed',
            actor: 'control-api',
            subject: cardId,
            data: { boardId, rule, source: 'admin-gate-inventory' },
          });
        }
      }
    }
    counts.writes += writes;
    for (const f of result.findings)
      if (f.fresh) await this.captureLesson(slug, f, byId.get(f.cardId), summary);

    // Bounded turns (C21): act mode only, one per fresh recoverable stall (`turn`), capped per run.
    // No turn for action `warn` (OVER_ESTIMATE, OVER_CAP), `human-review` (OWNS_OVERLAP, the third finding) or `stop`
    // (Human Review, owner_type human, needs-human): the sweep turn's tools include planka_move_card,
    // so waking a human gate would let that turn move the card. The directive path dispatches to the
    // sidecar, which runs the turn through the gateway `agent` RPC under the bounds.
    if (mode === 'act' && (this.directives || this.mentionQueue)) {
      const known = knownAgentsOf(summary, this.aliasesFor(slug));
      const turnCfg = this.cfg.turn;
      for (const f of result.findings) {
        if (f.rule === 'CODER_FAILED' && !f.fresh) continue;
        // A project card's REVIEW_WAIT is answered by the reviewer sub-agent, never a turn; an
        // assistant-owned card's is the card.review-wait event row below (HK-D14).
        if (f.rule === 'REVIEW_WAIT' && f.action !== 'event') continue;
        const assistantWake =
          slug === this.cfg.hubSlug &&
          assistantOwned(byId.get(f.cardId)) &&
          this.cfg.assistantRoute === 'live';
        if (
          (!f.fresh && !assistantWake) ||
          (f.action !== 'turn' &&
            f.action !== 'event' &&
            !(assistantWake && f.action === 'human-review' && !this.cfg.humanEscalation))
        )
          continue;
        if (isHumanGate(byId.get(f.cardId))) continue;
        if (f.action === 'event' && this.cfg.assistantRoute === 'off') continue;
        if (budget.turnsLeft <= 0) {
          f.turnError = 'per-run turn cap reached';
          continue;
        }
        if (!(f.action === 'event' && this.cfg.assistantRoute === 'shadow')) budget.turnsLeft--;
        const card = byId.get(f.cardId);
        if (
          slug === this.cfg.hubSlug &&
          assistantOwned(card) &&
          this.cfg.assistantRoute !== 'off'
        ) {
          const row = cardEventRow({
            card,
            boardId,
            commentId:
              f.commentId ||
              (comments[card.id] || [])
                .filter((c) => c.shape !== 'SWEEP')
                .sort((a, b) => ms(b.at) - ms(a.at))[0]?.id ||
              card.createdAt ||
              f.rule,
            event: f.event || 'card.stall',
            rule: f.rule,
            now: this.now(),
          });
          await this.audit.append({
            slug,
            event: this.cfg.assistantRoute === 'live' ? 'event.queued' : 'event.shadow',
            actor: 'control-api',
            subject: row.postId,
            data: row.caps,
          });
          if (this.cfg.assistantRoute === 'live') {
            if (!this.mentionQueue) {
              f.turnError = 'assistant queue unavailable';
              counts.turnErrors++;
              continue;
            }
            const queued = await this.mentionQueue.enqueueEvent(row);
            f.mentionId = queued.postId || null;
            if (
              f.action === 'event' &&
              queued.postId &&
              queued.status !== 'full' &&
              (f.rule !== 'REVIEW_WAIT' || f.fresh)
            ) {
              // Durable per-DISPATCH marker survives the queue retention window. Write only
              // after enqueue, so a cap/failed insert cannot consume an undelivered deadline.
              // REVIEW_WAIT has no marker-based suppression (its clock is the dispatch age), so
              // its marker posts once per wait, fresh-gated like every other sweep comment.
              await this.client.call(slug, 'planka_create_comment', {
                cardId: f.cardId,
                text: renderSweepComment(f, { mode, runId }),
              });
              counts.writes++;
            }
            continue;
          }
        }
        if (f.action === 'event' || !this.directives) continue;
        const agent = agentFor(f, summary, this.aliasesFor(slug));
        if (!agent || !known.includes(agent)) {
          f.turnError = `no known agent for the card (${agent || 'none'})`;
          counts.turnErrors++;
          continue;
        }
        const correlationId = `sweep:${slug}:${f.cardId}:${this.now()}`;
        const tools = [...new Set(turnCfg.tools)].sort();
        const params = {
          agent,
          cardId: f.cardId,
          boardId,
          rule: f.rule,
          timeoutSeconds: turnCfg.timeoutSeconds,
          tools,
          model: turnCfg.model,
          correlationId,
          message: renderTurnMessage(f, summary, {
            correlationId,
            tools,
            model: turnCfg.model,
            timeoutSeconds: turnCfg.timeoutSeconds,
          }),
        };
        try {
          const d = await this.directives.create(
            slug,
            {
              type: 'run-turn',
              reason: `sweep ${f.rule} on ${f.cardNo || f.cardId}`,
              ticket: f.cardNo || f.cardId,
              params,
            },
            { requester: 'control-api' },
          );
          f.directiveId = d?.id || null;
          f.correlationId = correlationId;
          counts.turns++;
        } catch (err) {
          f.turnError = err.message;
          counts.turnErrors++;
          log.warn('run-turn directive failed', {
            slug,
            boardId,
            cardId: f.cardId,
            rule: f.rule,
            error: err.message,
          });
        }
      }
    }

    if (mode === 'act' && this.threadLoopOn()) {
      try {
        await this.followBoundCards(slug, {
          cards,
          comments,
          runners,
          pullStates,
          role,
          boardId,
          epicId: summary.epic?.id || null,
          epicHuman: summary.epic?.state?.human || null,
          findings: result.findings,
        });
      } catch (err) {
        counts.turnErrors++;
        log.warn('thread follow-up failed', { slug, boardId, error: err.message });
      }
    }

    const handoffs = (result.recoveries || [])
      .filter((rec) => rec.kind === 'human')
      .map((rec) => {
        const card = byId.get(rec.cardId);
        return {
          cardId: rec.cardId,
          card: card?.name || rec.card || rec.cardId,
          cardNo: card ? cardNo(card) : null,
          list: card?.list || null,
          human: rec.human || null,
          reason: rec.reason || null,
        };
      });
    const snapshot = {
      board: summary.board,
      profile: profile.name,
      lists: summary.lists,
      epic: summary.epic,
      cards,
      generatedAt: summary.generatedAt,
      windowSpendUsd,
      handoffs,
    };
    const boardCounts = {
      cards: cards.length,
      findings: result.findings.length,
      // biome-ignore lint/performance/noAccumulatingSpread: spread accumulator is existing
      rules: result.findings.reduce((m, f) => ({ ...m, [f.rule]: (m[f.rule] || 0) + 1 }), {}),
    };
    await this.pool.query(
      `INSERT INTO project_sweep (id, run_id, slug, board_id, board_name, project_id, mode, epic, snapshot, findings, counts, writes, swept_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
      [
        randomUUID(),
        runId,
        slug,
        boardId,
        String(summary.board?.name || ''),
        projectId,
        mode,
        JSON.stringify(summary.epic),
        JSON.stringify(snapshot),
        JSON.stringify(result.findings),
        JSON.stringify(boardCounts),
        writes,
      ],
    );
    for (const f of result.findings.filter((x) => x.fresh)) {
      await this.pool.query(
        `INSERT INTO project_findings (id, run_id, slug, board_id, card_id, rule, action, detail, escalated, consumed_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
        [
          randomUUID(),
          runId,
          slug,
          boardId,
          f.cardId,
          f.rule,
          f.action,
          JSON.stringify({
            card: f.card,
            cardNo: f.cardNo,
            list: f.list,
            detail: f.detail,
            labels: f.labels,
            directiveId: f.directiveId || null,
            correlationId: f.correlationId || null,
            turnError: f.turnError || null,
            ...(f.commentId ? { commentId: f.commentId } : {}),
          }),
          f.escalate,
          f.directiveId ? new Date(this.now()) : null,
        ],
      );
    }
    return {
      id: boardId,
      name: summary.board?.name || '',
      findings: result.findings.map((f) => ({
        rule: f.rule,
        cardId: f.cardId,
        card: f.cardNo || f.card,
        action: f.action,
        flag: findingFlag(f),
        fresh: f.fresh,
        directiveId: f.directiveId || null,
        correlationId: f.correlationId || null,
        turnError: f.turnError || null,
      })),
    };
  }

  /**
   * The REVIEW_WAIT answer (2026-11-09): at most one gateway sub-agent for the reviewer seat per
   * card plus head SHA, in-process through the card-dispatch sub-agent path (a run-subagent
   * directive and its queued report; never the coding-runner create path, never sessions_send).
   * The budget is fixed, not the card's. While a reviewer sub-agent is queued or running nothing
   * starts; a terminal report without a ## REVIEW moves the card to Blockers once and is never
   * retried. The EPIC human is never mentioned. A dispatch that names no head, with no succeeded
   * coding-agent report to take one from, starts nothing: the ## SWEEP REVIEW_WAIT comment (the
   * finding comment) carries that gap and the card stays in QA. An assistant-owned card (hub
   * admin kit, HK-D14) never reaches any of this: its REVIEW_WAIT is a card.review-wait event row
   * for the assistant route, so no sub-agent, no Blockers move, no run-turn.
   */
  async respondReviewWait(
    slug,
    { summary, profile, card, finding, rows = [], counts = null } = {},
  ) {
    if (!card?.id || !finding) return null;
    if (assistantOwned(card)) return null;
    const listRole = profile?.roles?.[card.list] || card.list;
    if (listRole !== LISTS.qa) return null;
    const items = [
      ...rows,
      ...(card.lastComment && !rows.some((c) => c.id && c.id === card.lastComment.id)
        ? [card.lastComment]
        : []),
    ];
    const runs = subagentRuns(items);
    if (runs.some((r) => ['queued', 'running'].includes(subagentStateOf(r) || '')))
      return { started: false, reason: 'a reviewer sub-agent is queued or running' };
    const terminal =
      runs
        .filter((r) => ['succeeded', 'failed', 'timed-out'].includes(subagentStateOf(r) || ''))
        .sort((a, b) => (commentAt(b) || 0) - (commentAt(a) || 0))[0] || null;
    if (terminal) {
      const state = subagentStateOf(terminal);
      if (state === 'succeeded' && /##[ \t]+REVIEW\b/m.test(String(terminal.text || '')))
        return { started: false, reason: 'the reviewer sub-agent delivered a review' };
      const blockers = (summary.lists || []).find(
        (l) => (profile?.roles?.[l.name] || l.name) === LISTS.blockers,
      );
      if (blockers?.id && card.listId !== blockers.id) {
        await this.client.call(slug, 'planka_move_card', { cardId: card.id, listId: blockers.id });
        if (counts) counts.writes++;
      }
      return {
        started: false,
        reason: `the reviewer sub-agent ended ${state} without a ## REVIEW`,
      };
    }
    const sha = finding.headSha || null;
    if (!sha) return { started: false, reason: 'no pull-request head to review' };
    const shas = this.reviewStarts.get(`${slug}:${card.id}`) || new Set();
    if (
      shas.has(sha) ||
      reviewerSubagentReports(items).some((c) =>
        String(c.text || '')
          .toLowerCase()
          .includes(sha),
      )
    )
      return { started: false, reason: 'a reviewer sub-agent already started for this head' };
    if (!this.directives || typeof this.directives.create !== 'function') {
      finding.turnError = 'reviewer sub-agent dispatch needs directives';
      return { started: false, reason: finding.turnError };
    }
    const sub = REVIEW_WAIT_SUBAGENT;
    const runId = randomUUID();
    const title = `Review pull-request head ${sha.slice(0, 7)}`;
    const task = cardTaskText({
      brief: `Review-only: open the pull-request head ${sha} of this card, read the diff at that head, and review it. Post exactly one ## REVIEW comment on this card; do not edit code, do not open a pull request, do not merge.`,
      repo: '',
      base: '',
      owns: [],
      agent: sub.agent,
      verify: [`one ## REVIEW comment on this card that names the pull-request head ${sha}`],
      budgetUsd: sub.budgetUsd,
      timeoutSeconds: sub.timeoutSeconds,
      tier: null,
      runner: 'subagent',
    });
    try {
      await this.directives.create(
        slug,
        {
          type: 'run-subagent',
          reason: `sweep REVIEW_WAIT on card ${finding.cardNo || card.id}`,
          ticket: String(finding.cardNo || card.id).slice(0, 120),
          params: {
            runId,
            agent: sub.agent,
            cardId: card.id,
            title,
            task,
            budgetUsd: sub.budgetUsd,
            timeoutSeconds: sub.timeoutSeconds,
            tier: null,
            repo: null,
          },
        },
        { requester: 'control-api' },
      );
    } catch (err) {
      finding.turnError = err.message;
      if (counts) counts.turnErrors++;
      log.warn('sweep reviewer sub-agent dispatch failed', {
        slug,
        cardId: card.id,
        error: err.message,
      });
      return { started: false, reason: err.message };
    }
    shas.add(sha);
    this.reviewStarts.set(`${slug}:${card.id}`, shas);
    await postSubagentReport(
      { id: runId, agent: sub.agent, slug, cardId: card.id, title, budgetUsd: sub.budgetUsd },
      'queued',
      {},
      { client: this.client, audit: this.audit, now: this.now },
    );
    return { started: true, runId, reason: 'reviewer sub-agent queued' };
  }

  /**
   * Comments of cards whose own last comment (from the board summary, no text there) is a kit harness REPORT
   * inside the REPORT_NO_LEARNED lookback: only those can need a nudge, so only those cost an extra read.
   * Comments the sweep already fetched for other rules are reused. null when the rule is off.
   */
  async reportCommentsFor(slug, cards, fetched, thresholds) {
    if (!this.cfg.reportKinds.length) return null;
    const lookback = Number(
      // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
      (thresholds || {}).reportLookbackHours ?? DEFAULT_THRESHOLDS.reportLookbackHours,
    );
    const now = this.now();
    const kinds = new Set(this.cfg.reportKinds.map((k) => String(k).toLowerCase()));
    const out = {};
    for (const c of cards || []) {
      if (!c?.id) continue;
      const last = c.lastComment || {};
      if (
        String(last.shape ?? '') !== 'REPORT' ||
        !kinds.has(String(last.kind ?? '').toLowerCase())
      )
        continue;
      const age = hoursSince(last.at || last.createdAt, now);
      if (age === null || age > lookback) continue;
      if (fetched[c.id] && fetched[c.id].length >= 10) {
        out[c.id] = fetched[c.id];
        continue;
      }
      try {
        const doc = await this.client.call(slug, 'planka_list_comments', {
          cardId: c.id,
          limit: 10,
        });
        out[c.id] = (doc?.comments || []).map(viewedComment);
      } catch (err) {
        log.warn('sweep report comments read failed', { slug, cardId: c.id, error: err.message });
      }
    }
    return out;
  }

  /** Comment ids of reports already nudged on this board (REPORT_NO_LEARNED findings, any mode). */
  async nudgedReports(slug, boardId) {
    try {
      const { rows } = await this.pool.query(
        `SELECT detail->>'commentId' AS "commentId" FROM project_findings WHERE slug = $1 AND board_id = $2 AND rule = 'REPORT_NO_LEARNED'`,
        [slug, boardId],
      );
      return new Set(
        rows
          .map((r) => r.commentId)
          .filter(Boolean)
          .map(String),
      );
    } catch (err) {
      log.warn('sweep nudge lookup failed', { slug, boardId, error: err.message });
      return null;
    }
  }

  async runnersFor(slug) {
    return (await this.runnersForWithCompleteness(slug)).rows;
  }

  async runnersForWithCompleteness(slug) {
    const LIMIT = 200;
    try {
      const { rows: rawRows } = await this.pool.query(
        `SELECT id, status, ticket, title, card_id AS "cardId", card, card_hash AS "cardHash", repo, branch, pr, result, budget_usd AS "budgetUsd", created_at AS "createdAt", completed_at AS "completedAt" FROM runners WHERE slug = $1 AND status IN ('queued', 'running', 'partial', 'needs-input', 'succeeded', 'failed', 'timed-out', 'cancelled') ORDER BY created_at DESC LIMIT 201`,
        [slug],
      );
      const complete = rawRows.length <= LIMIT;
      const rows = (complete ? rawRows : rawRows.slice(0, LIMIT)).map((r) => {
        const pr = asObject(r.pr);
        const doc = asObject(r.result) || {};
        const spend = doc.spendUsd ?? doc.keySpendUsd ?? null;
        const rawError = typeof doc.error === 'string' ? doc.error : doc.error?.message || '';
        const failureReason = MISSED_FAILURE_STATUSES.has(r.status)
          ? classifyRunnerFailure(rawError, r.status).errorClass ||
            (r.status === 'timed-out' ? 'timeout' : 'failed')
          : null;
        return {
          id: r.id,
          status: r.status,
          ticket: r.ticket,
          title: r.title,
          cardId: r.cardId ?? null,
          card: r.card || null,
          cardHash: r.cardHash || null,
          ...(doc.boardId ? { boardId: String(doc.boardId) } : {}),
          repo: r.repo || null,
          branch: r.branch || null,
          budgetUsd: r.budgetUsd == null ? null : Number(r.budgetUsd),
          spendUsd: spend == null ? null : Number(spend),
          colour: doc.colour || null,
          mergeClass: doc.mergeClass || null,
          pr:
            pr && (pr.url || pr.number)
              ? { url: pr.url || null, number: pr.number ?? null, sha: pr.sha || null }
              : null,
          createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : r.createdAt || null,
          completedAt: r.completedAt instanceof Date ? r.completedAt.toISOString() : r.completedAt,
          errorClass: errorClassOf(r.result),
          failureReason,
        };
      });
      return { rows, complete };
    } catch (err) {
      log.warn('sweep runner lookup failed', { slug, error: err.message });
      return { rows: [], complete: false };
    }
  }

  /**
   * One pass over the issue-follow board. Report and comment modes read and do not write, so a
   * later act pass still sees the update. Act mode records a baseline on first sight, comments
   * and wakes on an external comment or a state change, and moves a closed issue's card to Done.
   * The card comment is the cursor. It never copies GitHub comment text.
   */
  async followLinkedIssues(slug, summary, { mode, runId }) {
    if (!this.cfg.issueFollow?.enabled) return { checked: 0, writes: 0, wakes: 0 };
    const effectiveMode =
      this.cfg.issueFollow.mode === 'act' || this.cfg.issueFollow.mode === 'report'
        ? this.cfg.issueFollow.mode
        : mode;
    const cards = summary?.cards || [];
    const doneList = (summary?.lists || []).find((list) => list.name === LISTS.done);
    const boardId = String(summary?.board?.id || this.cfg.issueFollow.boardId || '');
    let checked = 0;
    let writes = 0;
    let wakes = 0;
    for (const card of cards) {
      if (!card?.id || card.id === summary?.epic?.id) continue;
      if (card.list === LISTS.done || (doneList?.id && card.listId === doneList.id)) continue;
      let issue = issueUrlFromCard(card);
      if (!issue && this.client) {
        try {
          const doc = await this.client.call(slug, 'planka_get_card', { cardId: card.id });
          const description =
            typeof doc?.item?.description === 'string' ? doc.item.description : '';
          const name = typeof doc?.item?.name === 'string' ? doc.item.name : card.name;
          issue = issueUrlFromCard({ ...card, description, name });
        } catch (err) {
          log.warn('issue follow card read failed', { slug, cardId: card.id, error: err.message });
          continue;
        }
      }
      if (!issue) continue;
      const delegated =
        this.repos &&
        typeof this.repos.shouldDelegate === 'function' &&
        this.repos.shouldDelegate(issue.repo);
      if (!delegated && (!this.github || typeof this.github.getIssue !== 'function')) {
        log.warn('issue follow has no github client', { slug, cardId: card.id });
        continue;
      }
      let ghIssue;
      let ghComments = [];
      let ghEvents = [];
      try {
        if (delegated) {
          ghIssue = await this.repos.issue({
            repo: issue.repo,
            number: issue.number,
            actor: 'control-api:issue-follow',
          });
          if (ghIssue?.pullRequest) continue;
          if (typeof this.repos.issueComments === 'function') {
            const listed = await this.repos.issueComments({
              repo: issue.repo,
              number: issue.number,
              perPage: 100,
              actor: 'control-api:issue-follow',
            });
            ghComments = listed?.comments || [];
          }
          if (typeof this.repos.issueEvents === 'function') {
            const listed = await this.repos.issueEvents({
              repo: issue.repo,
              number: issue.number,
              perPage: 100,
              actor: 'control-api:issue-follow',
            });
            ghEvents = listed?.events || [];
          }
        } else {
          ghIssue = await this.github.getIssue(issue.repo, issue.number);
          if (ghIssue?.pullRequest) continue;
          if (typeof this.github.listIssueComments === 'function') {
            ghComments = await this.github.listIssueComments(issue.repo, issue.number, {
              perPage: 100,
            });
          }
          if (typeof this.github.listIssueEvents === 'function') {
            ghEvents = await this.github.listIssueEvents(issue.repo, issue.number, {
              perPage: 100,
            });
          }
        }
      } catch (err) {
        log.warn('issue follow github read failed', {
          slug,
          cardId: card.id,
          repo: issue.repo,
          number: issue.number,
          error: err.message,
        });
        continue;
      }
      let cursor = null;
      try {
        const listed = await this.client.call(slug, 'planka_list_comments', {
          cardId: card.id,
          limit: 100,
        });
        cursor = parseFollowCursor(listed?.comments || []);
      } catch (err) {
        log.warn('issue follow comment read failed', { slug, cardId: card.id, error: err.message });
        continue;
      }
      const row = classifyIssueFollow({
        issue: ghIssue,
        comments: (ghComments || []).map((comment) => ({
          id: comment.id,
          body: comment.body,
          createdAt: comment.createdAt,
        })),
        events: ghEvents || [],
        cursor,
      });
      checked++;
      if (row.action === 'quiet' || row.action === 'ignore' || effectiveMode !== 'act') continue;
      const wake = row.action === 'wake' || row.action === 'close';
      const dedupedByWatcher =
        wake &&
        this.issueWatcher &&
        typeof this.issueWatcher.hasActiveAssistantWatch === 'function' &&
        (await this.issueWatcher.hasActiveAssistantWatch(issue.repo, issue.number));
      if (wake && !dedupedByWatcher) {
        if (!this.mentionQueue) {
          log.warn('issue follow assistant queue unavailable', { slug, cardId: card.id });
          continue;
        }
        const eventRow = cardEventRow({
          card,
          boardId,
          commentId: `issue:${issue.repo}#${issue.number}:${row.reason}:${row.seenComment}:${row.state}`,
          event: 'card.issue',
          rule: 'ISSUE_FOLLOW',
          now: this.now(),
        });
        try {
          const queued = await this.mentionQueue.enqueueEvent(eventRow);
          if (!queued?.postId || queued.status === 'full') throw new Error('assistant queue full');
          wakes++;
          await this.audit.append({
            slug,
            event: 'event.queued',
            actor: 'control-api',
            subject: eventRow.postId,
            data: {
              cardId: card.id,
              boardId,
              rule: 'ISSUE_FOLLOW',
              event: 'card.issue',
              reason: row.reason,
            },
          });
        } catch (err) {
          log.warn('issue follow wake failed', { slug, cardId: card.id, error: err.message });
          continue;
        }
      }
      await this.client.call(slug, 'planka_create_comment', {
        cardId: card.id,
        text: renderIssueFollowComment({ url: issue.url, decision: row, runId }),
      });
      writes++;
      if (row.action === 'close' && doneList?.id && card.listId !== doneList.id) {
        await this.client.call(slug, 'planka_move_card', { cardId: card.id, listId: doneList.id });
        writes++;
      }
    }
    return { checked, writes, wakes };
  }

  /**
   * Open, merged or closed, from the GitHub App. No model call. Unknown when the client is absent.
   * A failed or timed-out row that already recorded a pull request is included, so recovery can
   * see that the branch is open or merged even though the run did not succeed.
   */
  async annotatePulls(runners) {
    if (!this.github || typeof this.github.pullRequestState !== 'function') return;
    for (const r of runners) {
      const number = r.pr && Number(r.pr.number);
      const ended = r.status === 'succeeded' || r.status === 'failed' || r.status === 'timed-out';
      if (!ended || !r.repo || !Number.isInteger(number)) continue;
      try {
        const st = await this.github.pullRequestState(r.repo, number);
        r.prState = st?.merged
          ? 'merged'
          : st?.state === 'open'
            ? 'open'
            : st?.state === 'closed'
              ? 'closed'
              : null;
      } catch (err) {
        log.warn('sweep pull state failed', { repo: r.repo, number, error: err.message });
        r.prState = null;
      }
    }
  }

  /**
   * One list call per branch that recovery might retry, when the runner row has no pull request.
   * Done cards are skipped. A missing client, a closed unmerged pull, or a failed read leaves the
   * runner unchanged so the existing retry rule still applies.
   */
  async annotateBranchPulls(runners, cards, role = (name) => name) {
    if (!this.github || typeof this.github.listPullRequests !== 'function') return;
    const doneIds = new Set(
      (cards || [])
        .filter((card) => card?.id && cardIsDone(card, role(card.list)))
        .map((card) => String(card.id)),
    );
    const pending = new Map();
    for (const runner of recoveryLookupCandidates(runners)) {
      if (doneIds.has(String(runner.cardId))) continue;
      const owner = String(runner.repo).split('/')[0];
      if (!owner) continue;
      const key = `${runner.repo}\n${runner.branch}`;
      if (!pending.has(key))
        pending.set(key, this.lookupBranchPull(runner.repo, owner, runner.branch));
      const state = await pending.get(key);
      if (state) runner.branchPrState = state;
    }
  }

  async lookupBranchPull(repo, owner, branch) {
    try {
      const pulls = await this.github.listPullRequests(repo, {
        state: 'all',
        head: `${owner}:${branch}`,
        perPage: 20,
      });
      return landedPullState(pulls, branch);
    } catch (err) {
      log.warn('sweep branch pull lookup failed', { repo, branch, error: err.message });
      return null;
    }
  }

  /**
   * Pull requests whose title or body names a card recovery might retry. One search per card.
   * Done cards are skipped. A missing client or a failed read leaves that card with no pulls,
   * so recovery still applies. The head branch is not required to be the runner's branch.
   */
  async referencingPulls(runners, cards, role = (name) => name) {
    if (!this.github || typeof this.github.searchIssues !== 'function') return [];
    const doneIds = new Set(
      (cards || [])
        .filter((card) => card?.id && cardIsDone(card, role(card.list)))
        .map((card) => String(card.id)),
    );
    const pulls = [];
    const seen = new Set();
    for (const runner of recoveryLookupCandidates(runners)) {
      const cardId = String(runner.cardId);
      if (doneIds.has(cardId) || seen.has(`${runner.repo}\n${cardId}`)) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(cardId)) continue;
      seen.add(`${runner.repo}\n${cardId}`);
      try {
        const found = await this.github.searchIssues(runner.repo, `is:pr in:title,body ${cardId}`, {
          perPage: 20,
        });
        for (const item of found?.items || []) {
          if (item?.pullRequest === false) continue;
          const pull = {
            number: item.number ?? null,
            title: item.title || '',
            body: item.body || '',
            state: item.state || null,
            openedAt: item.openedAt || item.createdAt || null,
            mergedAt: item.mergedAt || null,
            headRef: item.headRef || null,
          };
          if (!mentionsCardId(`${pull.title}\n${pull.body}`, cardId)) continue;
          pulls.push({ ...pull, cardId });
        }
      } catch (err) {
        log.warn('sweep card pull search failed', {
          repo: runner.repo,
          cardId,
          error: err.message,
        });
      }
    }
    return pulls;
  }

  async reportEvents(slug) {
    try {
      const { rows } = await this.pool.query(
        `SELECT event, subject, ts FROM audit_events WHERE slug = $1 AND event IN ('runner.report-failed', 'runner.reported') ORDER BY ts DESC LIMIT 100`,
        [slug],
      );
      return rows.map((r) => ({
        event: r.event,
        subject: r.subject,
        at: r.ts instanceof Date ? r.ts.toISOString() : r.ts,
      }));
    } catch (err) {
      log.warn('sweep report audit lookup failed', { slug, error: err.message });
      return [];
    }
  }

  /** Backlog, In Progress and Ready cards, so a missing BRIEF is visible without a second stall scan. */
  async descriptionsForDispatch(slug, cards, epicId, descriptions, role) {
    for (const c of cards || []) {
      if (!c?.id || c.id === epicId || typeof descriptions[c.id] === 'string') continue;
      if (!DISPATCH_LISTS.has(role(c.list))) continue;
      try {
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: c.id });
        if (typeof doc?.item?.description === 'string') descriptions[c.id] = doc.item.description;
      } catch (err) {
        log.warn('sweep dispatch card read failed', { slug, cardId: c.id, error: err.message });
      }
    }
  }

  /** STATE `pr` on each card. Description prose is not scanned. Unknown when the GitHub client is absent. */
  async annotateCardPulls(cards) {
    const pullStates = {};
    if (!this.github || typeof this.github.pullRequestState !== 'function') return pullStates;
    for (const card of cards || []) {
      const ref = pullRefFromState(card?.state);
      const key = pullKey(ref);
      if (!key || Object.hasOwn(pullStates, key)) continue;
      try {
        const st = await this.github.pullRequestState(ref.repo, ref.number);
        pullStates[key] = st?.merged
          ? 'merged'
          : st?.state === 'open'
            ? 'open'
            : st?.state === 'closed'
              ? 'closed'
              : null;
      } catch (err) {
        log.warn('sweep card pull state failed', {
          repo: ref.repo,
          number: ref.number,
          error: err.message,
        });
        pullStates[key] = null;
      }
    }
    return pullStates;
  }

  /** An open PR on In Progress or Human Review moves to QA and patches status. No turn. */
  async applyQaMoves(slug, summary, profile, moves) {
    if (!moves?.length) return 0;
    const qaList = (summary.lists || []).find(
      (l) => (profile.roles[l.name] || l.name) === LISTS.qa,
    );
    if (!qaList?.id) return 0;
    let writes = 0;
    for (const move of moves) {
      const card = (summary.cards || []).find((c) => c.id === move.cardId);
      if (!card || card.listId === qaList.id) continue;
      await this.client.call(slug, 'planka_move_card', { cardId: move.cardId, listId: qaList.id });
      writes++;
      try {
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: move.cardId });
        const desc = typeof doc?.item?.description === 'string' ? doc.item.description : '';
        const patched = patchStateBlock(desc, { status: 'qa' });
        if (patched && patched !== desc) {
          await this.client.call(slug, 'planka_update_card', {
            cardId: move.cardId,
            description: patched,
          });
          writes++;
        }
      } catch (err) {
        log.warn('sweep qa status patch failed', { slug, cardId: move.cardId, error: err.message });
      }
    }
    return writes;
  }

  /** A merged pull request, or a WIKI/GUIDE card whose output landed, moves to Done and sets status done. */
  async applyDoneMoves(slug, summary, moves) {
    if (!moves?.length) return 0;
    const doneList = (summary.lists || []).find((l) => l.name === LISTS.done);
    if (!doneList?.id) return 0;
    let writes = 0;
    const seen = new Set();
    for (const move of moves) {
      if (!move?.cardId || seen.has(move.cardId)) continue;
      seen.add(move.cardId);
      const card = (summary.cards || []).find((c) => c.id === move.cardId);
      if (!card || card.listId === doneList.id || card.list === LISTS.done) continue;
      await this.client.call(slug, 'planka_move_card', {
        cardId: move.cardId,
        listId: doneList.id,
      });
      writes++;
      try {
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: move.cardId });
        const desc = typeof doc?.item?.description === 'string' ? doc.item.description : '';
        const patched = patchStateBlock(desc, { status: 'done' });
        if (patched && patched !== desc) {
          await this.client.call(slug, 'planka_update_card', {
            cardId: move.cardId,
            description: patched,
          });
          writes++;
        }
      } catch (err) {
        log.warn('sweep done status patch failed', {
          slug,
          cardId: move.cardId,
          error: err.message,
        });
      }
    }
    return writes;
  }

  /** Cards with a no-PR runner need the description so the retry hash matches the card. */
  async descriptionsForRecovery(slug, cards, epicId, runners, descriptions) {
    for (const c of cards || []) {
      if (!c?.id || c.id === epicId || typeof descriptions[c.id] === 'string') continue;
      const linked = linkedRunners(c, runners);
      const ended = linked.some(
        (r) =>
          (r.status === 'failed' || r.status === 'timed-out') &&
          (isRecoverableClass(r.errorClass) ||
            isTerminalClass(r.errorClass) ||
            humanApprovalReason(r)),
      );
      if (!ended) continue;
      try {
        const doc = await this.client.call(slug, 'planka_get_card', { cardId: c.id });
        if (typeof doc?.item?.description === 'string') descriptions[c.id] = doc.item.description;
      } catch (err) {
        log.warn('sweep recovery card read failed', { slug, cardId: c.id, error: err.message });
      }
    }
  }

  async recoveryRows(slug) {
    return (await this.recoveryRowsWithCompleteness(slug)).rows;
  }

  async recoveryRowsWithCompleteness(slug) {
    try {
      const { rows } = await this.pool.query(
        `SELECT card_id AS "cardId", card_hash AS hash, attempts, handed_off AS "handedOff", handed_off_at AS "handedOffAt" FROM runner_recovery WHERE slug = $1`,
        [slug],
      );
      return {
        rows: rows.map((r) => ({
          ...r,
          handedOffAt:
            r.handedOffAt instanceof Date ? r.handedOffAt.toISOString() : r.handedOffAt || null,
        })),
        complete: true,
      };
    } catch (err) {
      log.warn('sweep recovery lookup failed', { slug, error: err.message });
      return { rows: [], complete: false };
    }
  }

  /** Retry from the card, or post the owner handoff. A failed rebuild becomes the handoff in this sweep. */
  async applyRecoveries(slug, cards, recoveries, { mode, runId }) {
    if (mode === 'report' || !recoveries?.length) return 0;
    const byId = new Map((cards || []).map((c) => [c.id, c]));
    let writes = 0;
    for (const rec of recoveries) {
      if (rec.kind === 'retry') {
        if (mode !== 'act' || typeof this.recover !== 'function') continue;
        try {
          await this.recover({ slug, card: rec.card, previous: rec.previous });
          writes++;
        } catch (err) {
          if (err?.status === 409 && err?.details?.code === 'dispatch_outcome_hold') {
            if (err.details.action === 'blocked') {
              writes += await this.postRecovery(
                slug,
                {
                  ...rec,
                  kind: 'handoff',
                  human: null,
                  reason: 'second no-PR ending',
                  dispatchOutcome: err.details.classification,
                },
                byId.get(rec.cardId),
                runId,
              );
              continue;
            }
            log.warn('sweep recovery held', {
              slug,
              cardId: rec.cardId,
              reason: err.details.reason,
              outcome: err.details.outcome,
            });
            continue;
          }
          log.warn('sweep recovery dispatch failed', {
            slug,
            cardId: rec.cardId,
            error: err.message,
          });
          writes += await this.postRecovery(
            slug,
            { ...rec, kind: 'handoff', human: null, reason: 'rebuild failed' },
            byId.get(rec.cardId),
            runId,
          );
        }
        continue;
      }
      if (rec.kind === 'handoff' || rec.kind === 'human')
        writes += await this.postRecovery(slug, rec, byId.get(rec.cardId), runId);
    }
    return writes;
  }

  async postRecovery(slug, rec, card, runId) {
    const kind = rec.kind === 'human' ? 'HUMAN' : 'HANDOFF';
    if (card?.lastComment?.shape === 'SWEEP' && card.lastComment.kind === kind) return 0;
    await this.client.call(slug, 'planka_create_comment', {
      cardId: rec.cardId,
      text: renderRecoveryComment(rec, { runId }),
    });
    await this.markHandedOff(slug, rec);
    return 1;
  }

  async markHandedOff(slug, rec) {
    if (!rec?.hash) return;
    const { rows } = await this.pool.query(
      `SELECT attempts FROM runner_recovery WHERE slug = $1 AND card_id = $2 AND card_hash = $3`,
      [slug, rec.cardId, rec.hash],
    );
    if (rows[0]) {
      await this.pool.query(
        `UPDATE runner_recovery SET handed_off = $4, handed_off_at = now(), updated_at = now() WHERE slug = $1 AND card_id = $2 AND card_hash = $3`,
        [slug, rec.cardId, rec.hash, true],
      );
      return;
    }
    await this.pool.query(
      `INSERT INTO runner_recovery (slug, card_id, card_hash, attempts, error_class, runner_id, handed_off, handed_off_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,now(),now())`,
      [
        slug,
        rec.cardId,
        rec.hash,
        0,
        rec.previous?.errorClass || null,
        rec.previous?.id || null,
        true,
      ],
    );
  }

  /** Drop this card's escalation count going forward. Findings at or before now no longer count. */
  async noteResets(slug, boardId, cardIds) {
    for (const cardId of [...new Set(cardIds || [])]) {
      const { rows } = await this.pool.query(
        `SELECT card_id AS "cardId" FROM project_finding_resets WHERE slug = $1 AND board_id = $2 AND card_id = $3`,
        [slug, boardId, cardId],
      );
      if (rows[0]) {
        await this.pool.query(
          `UPDATE project_finding_resets SET reset_at = now() WHERE slug = $1 AND board_id = $2 AND card_id = $3`,
          [slug, boardId, cardId],
        );
      } else {
        await this.pool.query(
          `INSERT INTO project_finding_resets (slug, board_id, card_id, reset_at) VALUES ($1,$2,$3,now())`,
          [slug, boardId, cardId],
        );
      }
    }
  }

  /** Findings per card on this board in the last 30 days (the escalation count, O2); cost warnings do not count.
   * A reset (in-flight runner, merged PR, or a human answer newer than the ping) drops findings at or before it. */
  async priorFindings(slug, boardId) {
    const since = new Date(this.now() - 30 * 24 * HOUR).toISOString();
    const resets = await this.pool.query(
      `SELECT card_id AS "cardId", reset_at AS "resetAt" FROM project_finding_resets WHERE slug = $1 AND board_id = $2`,
      [slug, boardId],
    );
    const resetAt = new Map(resets.rows.map((r) => [r.cardId, r.resetAt]));
    const { rows } = await this.pool.query(
      `SELECT card_id AS "cardId", rule, created_at AS "createdAt" FROM project_findings WHERE slug = $1 AND board_id = $2 AND created_at > $3`,
      [slug, boardId, since],
    );
    const out = {};
    for (const r of rows) {
      // Cost warnings, wrong-card noise, a stale build due date and a learned-section nudge never spend the finding cap.
      if (WARN.has(r.rule) || QUIET_RULES.has(r.rule)) continue;
      const at = resetAt.get(r.cardId);
      if (at && (ms(r.createdAt) || 0) <= (ms(at) || 0)) continue;
      out[r.cardId] = (out[r.cardId] || 0) + 1;
    }
    return out;
  }

  threadLoopOn() {
    return this.cfg.threadLoop?.enabled === true;
  }

  cardWatchSnapshot(card, runners, pullStates) {
    const linked = linkedRunners(card, runners);
    let job = 'none';
    if (linked.some((r) => r.status === 'failed')) job = 'failed';
    else if (linked.some((r) => r.status === 'timed-out')) job = 'timed-out';
    else if (linked.some((r) => r.status === 'running' || r.status === 'queued')) job = 'running';
    else if (linked.some((r) => r.status === 'succeeded')) job = 'succeeded';
    let pull = 'none';
    if (linked.some((r) => r.prState === 'merged')) pull = 'merged';
    else if (linked.some((r) => r.prState === 'closed')) pull = 'closed';
    else if (linked.some((r) => r.pr && (r.pr.url || r.pr.number))) pull = 'open';
    const ref = pullRefFromState(card.state);
    const statePull = ref ? pullStates?.[pullKey(ref)] : '';
    if (statePull === 'merged') pull = 'merged';
    else if (statePull === 'closed') pull = 'closed';
    else if (statePull === 'open' && pull === 'none') pull = 'open';
    return {
      list: card.list || '',
      status: String(card.state?.status || ''),
      owner: String(card.state?.owner_type || ''),
      pull,
      job,
    };
  }

  async followBoundCards(
    slug,
    { cards, comments, runners, pullStates, role, boardId, epicId = null, epicHuman, findings },
  ) {
    const cfg = this.cfg.threadLoop;
    if (!this.threadBindings) return;
    const now = this.now();
    for (const card of cards || []) {
      if (!card?.id || (epicId && card.id === epicId)) continue;
      const list = role(card.list);
      const parked = isHumanGate(card, list);
      if (parked) {
        const detail =
          (findings || []).find(
            (f) => f.cardId === card.id && (f.flag === 'human-only' || f.rule === 'HUMAN_HANDOFF'),
          )?.detail || '';
        this.parkedWaiting.push({
          human: card.state?.human || epicHuman || 'casey',
          cardId: String(card.id),
          name: card.name || card.id,
          list: card.list,
          decision: decisionNeeded(card, comments?.[card.id] || [], {
            machineAuthors: cfg.botAuthors,
            detail,
          }),
          ageMs: waitingAgeMs(card, now),
        });
      }
      const root = threadRootFromCard(card);
      if (root) {
        await this.threadBindings.remember({
          cardId: String(card.id),
          rootId: root,
          channelId: card.channelId || '',
          channelName: card.channelName || '',
          rule: cfg.rule,
          source: 'card',
        });
      }
      const bindings = await this.threadBindings.forCard(String(card.id));
      if (!bindings.length) continue;
      const snapshot = this.cardWatchSnapshot(card, runners, pullStates);
      const activity = activityAt(card, comments, runners, cfg.botAuthors);
      for (const binding of bindings) {
        const change = followupFor(binding, snapshot, {
          now,
          staleHours: cfg.staleHours,
          activityAt: activity,
          parked,
        });
        if (!change) continue;
        if (!change.post) {
          await this.threadBindings.note(binding.cardId, binding.rootId, change.signature, null);
          continue;
        }
        const message = renderFollowup(card, change);
        if (cfg.followup === 'wake') {
          if (!this.mentionQueue) continue;
          const row = cardEventRow({
            card: { ...card, state: { ...(card.state || {}), origin: `thread:${binding.rootId}` } },
            boardId,
            commentId: change.signature,
            event: 'card.followup',
            rule: 'THREAD_FOLLOWUP',
            now,
          });
          await this.mentionQueue.enqueueEvent(row);
        } else if (this.threadPoster) {
          const posted = await this.threadPoster({
            channelId: binding.channelId,
            channelName: binding.channelName || cfg.digest.channel,
            rootId: binding.rootId,
            message,
          });
          if (posted && posted.ok === false)
            throw new Error(posted.reason || 'thread follow-up was not posted');
        } else {
          continue;
        }
        await this.threadBindings.note(
          binding.cardId,
          binding.rootId,
          change.signature,
          new Date(now).toISOString(),
        );
        await this.audit.append({
          slug,
          event: 'thread.followup',
          actor: 'control-api',
          subject: String(card.id),
          data: {
            cardId: String(card.id),
            rootId: binding.rootId,
            reason: change.reason,
            followup: cfg.followup,
          },
        });
      }
    }
  }

  async maybePostDigest() {
    if (!this.threadLoopOn() || !this.threadPoster || !this.parkedWaiting?.length) return null;
    const cfg = this.cfg.threadLoop.digest;
    const sent = [];
    const byHuman = new Map();
    for (const entry of this.parkedWaiting) {
      const human = String(entry.human || 'casey')
        .replace(/^@/, '')
        .toLowerCase();
      const list = byHuman.get(human) || [];
      if (!list.some((item) => item.cardId === entry.cardId)) list.push(entry);
      byHuman.set(human, list);
    }
    for (const [human, items] of byHuman) {
      const lastDate = this.threadBindings?.digestDate
        ? await this.threadBindings.digestDate(human)
        : '';
      const due = digestDue(this.now(), { ...cfg, lastDate });
      if (!due.due) continue;
      const [message] = digestMessages(items, { date: due.date, fallback: human });
      if (!message) continue;
      const posted = await this.threadPoster({ channelName: cfg.channel, message: message.text });
      if (posted && posted.ok === false) throw new Error(posted.reason || 'digest was not posted');
      if (this.threadBindings?.markDigest) await this.threadBindings.markDigest(human, due.date);
      sent.push(human);
    }
    return sent.length ? sent : null;
  }

  /** Read model for GET /api/tenants/:slug/projects (the dataset producer's source, C50/C51). */
  async projects(slug, { history = 1 } = {}) {
    const keep = Math.min(Math.max(Number(history) || 1, 1), 20);
    const { rows } = await this.pool.query(
      `SELECT id, run_id AS "runId", board_id AS "boardId", board_name AS "boardName", project_id AS "projectId", mode, snapshot, findings, counts, writes, swept_at AS "sweptAt" FROM project_sweep WHERE slug = $1 ORDER BY swept_at DESC LIMIT 500`,
      [slug],
    );
    const parse = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
    const perBoard = new Map();
    for (const r of rows) {
      const arr = perBoard.get(r.boardId) || [];
      if (arr.length >= keep) continue;
      arr.push(r);
      perBoard.set(r.boardId, arr);
    }
    const boards = [];
    for (const [, arr] of perBoard) {
      const latest = arr[0];
      const snap = parse(latest.snapshot) || {};
      boards.push({
        board: snap.board || {
          id: latest.boardId,
          name: latest.boardName,
          projectId: latest.projectId,
        },
        lists: snap.lists || [],
        epic: snap.epic || null,
        cards: snap.cards || [],
        windowSpendUsd: snap.windowSpendUsd ?? null,
        findings: (parse(latest.findings) || []).map((f) => ({ ...f, flag: findingFlag(f) })),
        handoffs: Array.isArray(snap.handoffs) ? snap.handoffs : [],
        counts: parse(latest.counts) || {},
        writes: latest.writes,
        mode: latest.mode,
        runId: latest.runId,
        sweptAt: latest.sweptAt instanceof Date ? latest.sweptAt.toISOString() : latest.sweptAt,
        history: arr.slice(1).map((r) => ({
          runId: r.runId,
          sweptAt: r.sweptAt instanceof Date ? r.sweptAt.toISOString() : r.sweptAt,
          findings: parse(r.findings) || [],
          counts: parse(r.counts) || {},
        })),
      });
    }
    const latest = rows[0] || null;
    return {
      slug,
      mode: latest?.mode || this.cfg.tenants[slug]?.mode || this.cfg.mode,
      runId: latest?.runId || null,
      sweptAt: latest
        ? latest.sweptAt instanceof Date
          ? latest.sweptAt.toISOString()
          : latest.sweptAt
        : null,
      rules: [...SWEEP_RULES],
      boards,
    };
  }

  /**
   * Stall and human-only rows from the latest sweep of each board. The project-sweep skill starts
   * here (`GET /api/tenants/:slug/projects?flags=1`) instead of reading every board again.
   * A `HUMAN_HANDOFF` row is a recovery the watchdog already handed to the hub-admin assistant.
   */
  async projectFlags(slug) {
    const full = await this.projects(slug, { history: 1 });
    const flags = [];
    for (const b of full.boards || []) {
      const boardId = String(b.board?.id ?? '');
      const boardName = typeof b.board?.name === 'string' ? b.board.name : null;
      for (const f of b.findings || []) {
        const flag = findingFlag(f);
        if (!flag) continue;
        flags.push({
          flag,
          rule: f.rule,
          action: f.action,
          escalate: Boolean(f.escalate),
          cardId: f.cardId,
          card: f.card || null,
          cardNo: f.cardNo || null,
          list: f.list || null,
          boardId,
          boardName,
          human: f.human || null,
          fresh: f.fresh !== false,
          detail: f.detail || null,
          labels: Array.isArray(f.labels) ? f.labels : [],
          sweptAt: b.sweptAt,
        });
      }
      for (const h of b.handoffs || []) {
        flags.push({
          flag: 'human-only',
          rule: 'HUMAN_HANDOFF',
          action: 'human-review',
          escalate: false,
          cardId: h.cardId,
          card: h.card || null,
          cardNo: h.cardNo || null,
          list: h.list || null,
          boardId,
          boardName,
          human: h.human || null,
          fresh: true,
          detail: h.reason || null,
          labels: [],
          sweptAt: b.sweptAt,
        });
      }
    }
    return { slug: full.slug, mode: full.mode, runId: full.runId, sweptAt: full.sweptAt, flags };
  }
}
