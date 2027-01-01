// Runner -> card reporting as `coding-agent` (spoke project workflow, plan C63; PRD 5 C3 "v2 push").
//
// Every runner state change (queued, running, succeeded, failed, timed-out, cancelled) becomes a `## REPORT
// coding-agent` comment on the card the brief came from, posted through the governed gateway to
// mcp-planka (`planka_create_comment`) with the tenant's JWT and the `coding-agent` persona, which the
// gateway signs into X-Axle-Persona (C13 v2) so Planka attributes the comment to the coding agent's own
// identity. The card is the runner record's `card` / `cardId` (plan C60) or the `Card: <url>` line of
// the brief. No card: nothing is posted, and the skip is audited (`runner.report-skipped`). A failed
// post is logged and audited (`runner.report-failed`) and never fails the runner call that triggered
// it. A succeeded run with an open PR moves the card to QA (status `qa`) from Backlog, Ready, In
// Progress or Human Review. A non-recoverable failure moves it to Blockers (status `blocked`). A
// recoverable failure leaves the list alone. Status is patched only inside the existing fenced JSON
// block. The owner persona's v1 mirror (`## Runner` at check-in from GET /api/runners/:id) is
// untouched: this is the push half of PRD C3.
import {
  reportScopeRefusal,
  scopeAuthorization,
  scopedCardReader,
  scopedReportWriter,
} from './dispatch-grants.js';
import { log } from './log.js';
import { isContractBlock } from './report-contract.js';
import { patchStateBlock } from './sweep.js';

export const REPORT_STATES = Object.freeze([
  'queued',
  'running',
  'succeeded',
  'failed',
  'timed-out',
  'cancelled',
]);
const TERMINAL_REPORT = new Set(['succeeded', 'failed', 'timed-out', 'cancelled']);
export const REPORT_PERSONA = 'coding-agent';
export const CODING_AGENT_USERNAME = 'coding_agent';
const CARD_IN_TEXT_RE = /https:\/\/[a-z0-9][a-z0-9.-]{0,120}(?::\d{2,5})?\/cards\/(\d{1,32})/;
const LOG_TAIL_CHARS = 1200;
const ERROR_MAX_CHARS = 400;
// Same token shapes the runner image redacts (services/runner/src/lib.mjs): belt and braces before a card sees text.
const TOKEN_RE =
  /ghs_[A-Za-z0-9]+|ghp_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|axr_[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{8,}|Bearer [A-Za-z0-9._-]+|basic [A-Za-z0-9+/=]+/gi;

const redact = (s) => String(s ?? '').replace(TOKEN_RE, '[REDACTED]');
export const redactReportText = redact;

// hub-card-report.v1 (PRD hub-admin-kit 6.11.2, HAK-PM PM2): a succeeded run that wrote `.axle/report.md` in the
// contract shape gets that block after the state lines. The runner sends it as `report` on the result post.
export const RUN_REPORT_MAX_CHARS = 6000;

/**
 * The run's `.axle/report.md` as it goes on the card, or null (absent, empty, or not the contract shape).
 * Redacted with TOKEN_RE, `#`/`##` headings demoted to `###` (the comment has one `## REPORT` heading), fenced
 * blocks left as they are, capped at RUN_REPORT_MAX_CHARS on a line boundary.
 */
export function runReportBlock(raw, { maxChars = RUN_REPORT_MAX_CHARS } = {}) {
  if (typeof raw !== 'string') return null;
  let text = redact(raw.replace(/\r\n?/g, '\n')).trim();
  if (!text || !isContractBlock(text)) return null;
  text = text.replace(/^#{1,2}(?=[ \t])/gm, '###');
  if (text.length > maxChars) {
    let cut = text.slice(0, maxChars);
    const nl = cut.lastIndexOf('\n');
    if (nl > maxChars / 2) cut = cut.slice(0, nl);
    text = `${cut.trimEnd()}\n(report truncated at ${maxChars} characters)`;
  }
  return text;
}

/**
 * Planka 2.1 answers 404 E_NOT_FOUND "Card not found" when the caller is not a board member,
 * the same body it uses for a missing card. The tenant key can tell those apart by reading the card.
 */
export function isPlankaCardNotFound(err) {
  const msg = String(err?.message || err);
  return /\b404\b/.test(msg) && /E_NOT_FOUND|Card not found/i.test(msg);
}

/**
 * Planka 2.1 answers 404 E_NOT_FOUND "Board not found" when a boardUser caller is not a
 * member of that board.
 */
export function isPlankaBoardNotFound(err) {
  const msg = String(err?.message || err);
  return /\b404\b/.test(msg) && /E_NOT_FOUND|Board not found/i.test(msg);
}

const BOARD_LOOKUP_CLASSES = new Set([
  'not-found',
  'permission',
  'unreachable',
  'malformed',
  'unreadable',
]);

/**
 * Classify a board-membership lookup failure for a fail-closed dispatch refusal.
 * The HTTP response names only this class. Unknown errors stay `unreadable`.
 * A gateway 404 is unreachable: it is not a Planka board 404.
 */
export function classifyBoardLookupFailure(err) {
  const msg = String(err?.message || err || '');
  if (
    /returned no members array/i.test(msg) ||
    /unresolved usernames/i.test(msg) ||
    /\bmalformed\b/i.test(msg)
  ) {
    return 'malformed';
  }
  if (/gateway 404\b/i.test(msg)) return 'unreachable';
  if (isPlankaBoardNotFound(err)) return 'not-found';
  if (
    /\b(?:HTTP\s*)?40[13]\b/.test(msg) ||
    /Denied:.*is not a seat tool/i.test(msg) ||
    /\bForbidden\b/i.test(msg) ||
    /\bUnauthorized\b/i.test(msg)
  ) {
    return 'permission';
  }
  if (
    /gateway 5\d\d\b/i.test(msg) ||
    /\bHTTP\s*5\d\d\b/.test(msg) ||
    /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|fetch failed|network error|timed out|timeout|gateway unavailable|non-JSON/i.test(
      msg,
    )
  ) {
    return 'unreachable';
  }
  return 'unreadable';
}

/** Parenthetical lookup classes for a membership refusal. Empty when no class is known. */
export function boardLookupRefusalDetail({
  primaryClass = '',
  fallbackClass = '',
  fallbackPersona = '',
} = {}) {
  const parts = [];
  if (BOARD_LOOKUP_CLASSES.has(primaryClass)) parts.push(`primary: ${primaryClass}`);
  if (BOARD_LOOKUP_CLASSES.has(fallbackClass)) {
    const persona = String(fallbackPersona || '').trim();
    parts.push(persona ? `fallback ${persona}: ${fallbackClass}` : `fallback: ${fallbackClass}`);
  }
  return parts.length ? ` (${parts.join('; ')})` : '';
}

export function isPlankaTenantKeyMissing(err) {
  const msg = String(err?.message || err);
  return /Planka tenant key for '[^']+' is not configured \(only persona keys are\); call as a persona/.test(
    msg,
  );
}

/** Board id as a decimal string. A rounded snowflake (a JS number past 2^53) is refused. */
export function boardIdOf(doc) {
  const raw = doc?.item?.boardId ?? doc?.boardId;
  if (typeof raw === 'string' && /^\d{1,32}$/.test(raw)) return raw;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) return String(raw);
  return null;
}

/** { card, cardId } from the runner record (C60 columns) or the brief's `Card:` line; null when absent. */
export function extractCardRef(runner) {
  if (!runner || typeof runner !== 'object') return null;
  const columnId =
    typeof runner.cardId === 'string' && /^\d{1,32}$/.test(runner.cardId) ? runner.cardId : null;
  const fromText = (text) => {
    const m = CARD_IN_TEXT_RE.exec(String(text || ''));
    return m ? { card: m[0], cardId: m[1] } : null;
  };
  const url =
    (typeof runner.card === 'string' && runner.card && fromText(runner.card)) ||
    fromText(runner.body);
  if (url && (!columnId || columnId === url.cardId))
    return { card: url.card, cardId: columnId || url.cardId };
  if (columnId) return { card: null, cardId: columnId };
  return url || null;
}

const NEXT = {
  queued: () => 'the Job starts; the next report says running or failed',
  running: () =>
    'the runner clones, edits, pushes and opens the PR; the next report carries the PR or the error',
  succeeded: () =>
    'reviewer runs critical-review on the PR; routine paths auto-merge on approve + green CI, anything else is a human merge; the card moves on merge, not on this report',
  failed: (r) =>
    `owner reads \`result.log\` on GET /api/tenants/${r.slug}/runners/${r.id}, fixes the brief, resubmits once, then Blocked`,
  'timed-out': (r) =>
    `no result within ${r.timeoutSeconds || r.timeout || 'the'} s: the Job was deleted; owner resubmits once with a longer timeout_seconds or a smaller brief, then Blocked`,
  cancelled: () =>
    'the Job was deleted; the branch and any pull request were left open; the owner may dispatch again',
};

// Lists a succeeded PR may leave. Human Review is included: a card parked there for a person is
// not a policy hold once the run opened a PR (plan risk table). Blockers and Done stay put.
const QA_FROM = new Set(['backlog', 'ready', 'in progress', 'human review', 'admin review']);
// A non-recoverable failure may leave these. Done and QA are not pulled backwards.
const BLOCK_FROM = new Set([
  'backlog',
  'ready',
  'in progress',
  'human review',
  'admin review',
  'question',
]);
const TERMINAL = new Set(['succeeded', 'failed', 'timed-out', 'cancelled']);

/**
 * The fixed list of reasons a run that does not succeed ends with, and the outcome of each:
 * `blocked` when a person changes something first, `failed` when the run did not finish.
 */
export const FAILURE_REASONS = Object.freeze({
  timeout: 'failed',
  'max-turns': 'failed',
  'pace-stop': 'failed',
  'gateway-error': 'failed',
  'connection-reset': 'failed',
  'token-refresh': 'failed',
  'no-changes': 'failed',
  'verify-failed': 'failed',
  failed: 'failed',
  'path-policy': 'blocked',
  placeholder: 'blocked',
  'workflow-permission': 'blocked',
  'create-rejected': 'blocked',
  'spend-ceiling': 'blocked',
  'fetch-failed': 'blocked',
});

/** `success`, `blocked` or `failed` for an ended run; null for a run that has not ended. */
export function runOutcome(state, error) {
  if (state === 'succeeded') return 'success';
  if (state === 'cancelled') return 'blocked';
  if (state !== 'failed' && state !== 'timed-out') return null;
  const { errorClass } = classifyRunnerFailure(error, state);
  return FAILURE_REASONS[errorClass] || 'failed';
}

/**
 * Error class for a terminal failure. Recoverable classes stay on the current list so a later
 * sweep can retry once. Everything else is not recoverable. Matching is on the error text, not
 * on which coder binary produced it.
 */
export function classifyRunnerFailure(error, state) {
  const text = String(error || '');
  const stdoutMark = '\n--- coder stdout (last';
  const stdoutAt = text.indexOf(stdoutMark);
  const head = stdoutAt === -1 ? text : text.slice(0, stdoutAt);
  const tail = stdoutAt === -1 ? '' : text.slice(stdoutAt + stdoutMark.length);
  const headLower = head.toLowerCase();
  if (
    state === 'timed-out' ||
    /no result within timeout/i.test(text) ||
    /coder timed out/i.test(text)
  ) {
    return { errorClass: 'timeout', recoverable: true };
  }
  if (/reached max turns/i.test(text)) return { errorClass: 'max-turns', recoverable: true };
  if (/outside the allowed paths/i.test(text) || /path policy/i.test(text))
    return { errorClass: 'path-policy', recoverable: false };
  if (/placeholder/i.test(text)) return { errorClass: 'placeholder', recoverable: false };
  if (/checkout reverted/i.test(text)) return { errorClass: 'path-policy', recoverable: false };
  if (/workflow/i.test(text) && /permission|refused|not granted/i.test(text))
    return { errorClass: 'workflow-permission', recoverable: false };
  if (state === 'failed' && headLower.startsWith('github token refresh failed')) {
    return { errorClass: 'token-refresh', recoverable: false };
  }
  if (/\bHTTP 4\d\d\b/.test(text)) return { errorClass: 'create-rejected', recoverable: false };
  if (state === 'failed' && headLower.includes('spend ceiling')) {
    return { errorClass: 'spend-ceiling', recoverable: false };
  }
  if (state === 'failed' && headLower.startsWith('coding pace:')) {
    return { errorClass: 'pace-stop', recoverable: false };
  }
  if (state === 'failed' && headLower.startsWith('verify failed')) {
    return { errorClass: 'verify-failed', recoverable: false };
  }
  if (state === 'failed' && headLower.startsWith('no changes produced')) {
    return { errorClass: 'no-changes', recoverable: false };
  }
  if (state === 'failed' && headLower.startsWith('fetch failed')) {
    return { errorClass: 'fetch-failed', recoverable: false };
  }
  if (state === 'failed') {
    const lines = tail.split('\n');
    if (lines.some((line) => /^API Error: 5\d\d/i.test(line))) {
      return { errorClass: 'gateway-error', recoverable: false };
    }
    const dropped =
      /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN|socket hang up|other side closed/i;
    if (lines.some((line) => /^API Error:/i.test(line) && dropped.test(line))) {
      return { errorClass: 'connection-reset', recoverable: false };
    }
  }
  if (state === 'failed') return { errorClass: 'failed', recoverable: false };
  return { errorClass: null, recoverable: false };
}

function listNameOf(cardDoc, listsDoc = null) {
  const item = cardDoc?.item && typeof cardDoc.item === 'object' ? cardDoc.item : null;
  const listId = item?.listId;
  if (listId == null || listId === '') return null;
  const lists = [
    ...(Array.isArray(cardDoc?.included?.lists) ? cardDoc.included.lists : []),
    ...(Array.isArray(listsDoc?.lists) ? listsDoc.lists : []),
    ...(Array.isArray(listsDoc?.included?.lists) ? listsDoc.included.lists : []),
  ];
  const hit = lists.find((l) => l && String(l.id) === String(listId));
  return hit?.name == null || hit.name === '' ? null : String(hit.name);
}

/** Where a terminal report moves the card, or null when the list stays. `list` is the current list name. */
export function mirrorTarget(state, { pr = null, error = '', list = null } = {}) {
  const listKey = String(list || '')
    .trim()
    .toLowerCase();
  if (!listKey) return null;
  if (state === 'succeeded' && pr?.url) {
    if (!QA_FROM.has(listKey)) return null;
    return { listName: 'QA', status: 'qa' };
  }
  if (state !== 'failed' && state !== 'timed-out') return null;
  const failure = classifyRunnerFailure(error, state);
  if (failure.recoverable) return null;
  if (listKey === 'blockers') return { listName: null, status: 'blocked' };
  if (!BLOCK_FROM.has(listKey)) return null;
  return { listName: 'Blockers', status: 'blocked' };
}

function formatSpend(value) {
  if (value == null || value === '') return 'unknown';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'unknown';
  return String(Math.round(n * 10000) / 10000);
}

function usageCountText(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'unknown';
}

function formatUsageLine(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return null;
  const requests = usageCountText(usage.requests);
  const failed = usageCountText(usage.failed);
  const prompt = usageCountText(usage.promptTokens);
  const completion = usageCountText(usage.completionTokens);
  return (
    `usage: ${requests} requests (${failed} failed)` +
    ` · tokens in ${prompt} · out ${completion}` +
    ' · cost unknown (subscription sign-in)'
  );
}

/** The `## REPORT coding-agent` body for one state. Deterministic given `now`. */
export function renderRunnerReport(
  runner,
  state,
  extra = {},
  { now = Date.now, persona = REPORT_PERSONA } = {},
) {
  if (!REPORT_STATES.includes(state)) throw new Error(`unknown runner report state ${state}`);
  const ref = extractCardRef(runner);
  const meta = [`requested_by: ${runner.requester || 'unknown'}`];
  if (runner.tier) meta.push(`tier: ${runner.tier}`);
  if (runner.budgetUsd != null) meta.push(`budget_usd: ${runner.budgetUsd}`);
  if (runner.timeoutSeconds) meta.push(`timeout: ${runner.timeoutSeconds} s`);
  const lines = [
    `## REPORT ${persona}`,
    `runner: ${runner.id || ''}`,
    `card: ${ref?.cardId || ''}`,
    `state: **${state}**`,
    `repo: \`${runner.repo}\` · branch: \`${runner.branch}\` · base: \`${runner.base || 'main'}\``,
    `title: ${redact(runner.title)}`,
    meta.join(' · '),
  ];
  const pr = extra.pr || runner.pr;
  if (state === 'succeeded' && pr?.url) {
    lines.push(
      `pr: ${pr.url} (#${pr.number}${pr.sha ? `, \`${String(pr.sha).slice(0, 7)}\`` : ''})`,
    );
    lines.push(`pr.url: ${pr.url}`);
    lines.push(`pr.number: ${pr.number}`);
    if (pr.sha) lines.push(`pr.sha: ${pr.sha}`);
  }
  if (state === 'running' && extra.progress) {
    lines.push(`progress: ${redact(extra.progress).slice(0, 500)}`);
  }
  const errorText = extra.error ?? runner.result?.error ?? '';
  if (state === 'cancelled') {
    lines.push(
      'error: cancelled by hub; the Job was deleted; the branch and any pull request were left open',
    );
  }
  if (state === 'failed' || state === 'timed-out') {
    const failure = classifyRunnerFailure(
      errorText || (state === 'timed-out' ? 'no result within timeout' : ''),
      state,
    );
    lines.push(`error_class: ${failure.errorClass}`);
    if (state === 'failed') {
      const error = redact(errorText || 'no error recorded').slice(0, ERROR_MAX_CHARS);
      lines.push(`error: ${error}`);
      const logText = redact(extra.log ?? runner.result?.log ?? '').trim();
      if (logText) {
        let tail = logText.slice(-LOG_TAIL_CHARS);
        const nl = tail.indexOf('\n');
        if (tail.length === LOG_TAIL_CHARS && nl >= 0) tail = tail.slice(nl + 1);
        lines.push('log (tail):', '```', tail.replace(/```/g, "'''"), '```');
      }
    }
    if (pr?.url) {
      lines.push(
        `pr: ${pr.url} (#${pr.number}${pr.sha ? `, \`${String(pr.sha).slice(0, 7)}\`` : ''})`,
      );
      lines.push('partial: draft pull request holds the branch; dispatch the card again to resume');
    }
  }
  if (TERMINAL.has(state)) {
    lines.push(
      `spend_usd: ${formatSpend(extra.spendUsd ?? runner.result?.spendUsd ?? runner.result?.keySpendUsd)}`,
    );
    const usageLine = formatUsageLine(extra.usage ?? runner.result?.usage);
    if (usageLine) lines.push(usageLine);
  }
  lines.push(`at: ${new Date(now()).toISOString()}`);
  lines.push(`next: ${NEXT[state](runner)}`);
  if (state === 'succeeded') {
    // Last, so its `### Next` section does not swallow the state lines above. No file: the report is as before.
    const block = runReportBlock(extra.report ?? runner.result?.report);
    if (block) lines.push('', block);
  }
  return lines.join('\n');
}

/**
 * A plain card note. Heading is `## SWEEP` so the fast path does not start a turn.
 * `queued` / `running` is the silence check (no pull request yet). Any other status
 * is a terminal failure or timeout: the reason is the error text, redacted.
 */
export function renderRunnerNote(runner, { ageSeconds = null, error = '', now = Date.now } = {}) {
  const id = String(runner?.id || '').slice(0, 8);
  const status = String(runner?.status || '');
  const lines = ['## SWEEP RUNNER'];
  if (status === 'queued' || status === 'running') {
    const mins = Math.max(1, Math.round(Number(ageSeconds) / 60) || 1);
    lines.push(
      `runner \`${id}\` is still ${status} with no pull request, ${mins} minutes after dispatch. No turn was started.`,
    );
  } else {
    const reason = redact(
      error || (status === 'timed-out' ? 'no result within timeout' : 'no reason recorded'),
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 500);
    lines.push(`runner \`${id}\` ${status}: ${reason}`);
    lines.push('No turn was started. The branch and any open pull request were left as they are.');
  }
  lines.push(`at: ${new Date(now()).toISOString()}`);
  return lines.join('\n');
}

function scopeRefused(reason) {
  const err = new Error('report writer scope refused');
  err.reportScope = reason || 'refused';
  return err;
}

/**
 * Post `text` as the pre-authorized report writer. When `authorization` is set, the
 * writer may comment only on that tenant, card, and board. A revoked writer, a mismatched
 * scope, or a card whose board no longer matches is a refusal. This path never adds a
 * board member. With no stored authorization the comment is posted as the writer and a
 * failure is returned to the caller unchanged.
 */
export async function postCardComment({
  client,
  slug,
  cardId,
  text,
  persona = REPORT_PERSONA,
  authorization = null,
  runId = '',
}) {
  const reason = reportScopeRefusal(authorization, {
    slug,
    cardId,
    persona,
    runId,
  });
  if (reason) throw scopeRefused(reason);
  if (authorization) {
    let doc;
    try {
      doc = await scopedCardReader(client, {
        slug,
        cardId: String(cardId),
        persona,
      }).read();
    } catch (err) {
      log.warn('report scope read failed', {
        slug,
        cardId: String(cardId),
        error: String(err?.message || err).slice(0, 200),
      });
      throw scopeRefused('read');
    }
    const boardId = boardIdOf(doc);
    if (!boardId || boardId !== authorization.boardId) throw scopeRefused('board');
  }
  await scopedReportWriter(client, { slug, cardId: String(cardId) }).comment(text);
  return { posted: true, seated: false };
}

export class RunnerReporter {
  /**
   * client: anything with `call(slug, toolName, args)` (sweep.GatewayToolClient built with `persona`);
   * null disables reporting. `loadScope` reads the dispatch-time report authorization.
   * `audit` records runner.reported / runner.report-failed. A missing seat is not repaired.
   */
  constructor({
    client = null,
    audit = null,
    persona = REPORT_PERSONA,
    now = Date.now,
    loadScope = null,
    revokeScope = null,
  } = {}) {
    this.client = client;
    this.audit = audit;
    this.persona = persona;
    this.now = now;
    this.loadScope = loadScope;
    this.revokeScope = revokeScope;
  }

  get enabled() {
    return Boolean(this.client);
  }

  /** A card read is worth it only when this state can change the list. */
  shouldMirror(runner, state, extra) {
    if (state === 'succeeded') return Boolean((extra.pr || runner.pr)?.url);
    if (state === 'failed')
      return !classifyRunnerFailure(extra.error ?? runner.result?.error ?? '', state).recoverable;
    return false;
  }

  /** Move the card and patch `status` inside the existing STATE block. Never throws. */
  async mirror(runner, state, extra, ref) {
    const error =
      extra.error ??
      runner.result?.error ??
      (state === 'timed-out' ? 'no result within timeout' : '');
    const pr = extra.pr || runner.pr || null;
    try {
      const cardDoc = await this.client.call(runner.slug, 'planka_get_card', {
        cardId: ref.cardId,
      });
      let list = listNameOf(cardDoc);
      const boardId = cardDoc?.item?.boardId;
      if (!list && boardId != null && boardId !== '') {
        const listsDoc = await this.client.call(runner.slug, 'planka_list_lists', {
          boardId: String(boardId),
        });
        list = listNameOf(cardDoc, listsDoc);
      }
      const target = mirrorTarget(state, { pr, error, list });
      if (!target) return { mirrored: false, reason: 'list stays', list };
      if (target.listName)
        await this.client.call(runner.slug, 'planka_move_card', {
          cardId: ref.cardId,
          listName: target.listName,
        });
      const description = cardDoc?.item?.description;
      const patched = patchStateBlock(typeof description === 'string' ? description : '', {
        status: target.status,
      });
      let statusPatched = false;
      if (patched) {
        await this.client.call(runner.slug, 'planka_update_card', {
          cardId: ref.cardId,
          description: patched,
        });
        statusPatched = true;
      }
      return { mirrored: true, list: target.listName, status: target.status, statusPatched };
    } catch (err) {
      const message = redact(err?.message || String(err)).slice(0, 300);
      log.warn('runner card mirror failed', {
        runner: runner.id,
        state,
        cardId: ref.cardId,
        error: message,
      });
      return { mirrored: false, reason: message };
    }
  }

  /** Post the state's report on the runner's card. Resolves always; never throws for gateway or Planka errors. */
  async report(runner, state, extra = {}) {
    if (!REPORT_STATES.includes(state)) throw new Error(`unknown runner report state ${state}`);
    if (!this.enabled) return { posted: false, reason: 'reporting disabled', state };
    const ref = extractCardRef(runner);
    if (!ref) {
      await this.audit
        ?.append({
          slug: runner.slug,
          event: 'runner.report-skipped',
          actor: this.persona,
          subject: runner.id,
          data: { state, reason: 'no card' },
        })
        .catch(() => {});
      return { posted: false, reason: 'no card', state };
    }
    const text = renderRunnerReport(runner, state, extra, { now: this.now, persona: this.persona });
    try {
      // Inside the try: a failed scope lookup is an audited refusal; report() never throws.
      const stored = typeof this.loadScope === 'function' ? await this.loadScope(runner.id) : null;
      const posted = await postCardComment({
        client: this.client,
        slug: runner.slug,
        cardId: ref.cardId,
        text,
        persona: this.persona,
        authorization: scopeAuthorization(stored),
        runId: runner.id,
      });
      const mirror = this.shouldMirror(runner, state, extra)
        ? await this.mirror(runner, state, extra, ref)
        : null;
      await this.audit?.append({
        slug: runner.slug,
        event: 'runner.reported',
        actor: this.persona,
        subject: runner.id,
        data: {
          state,
          card: ref.card,
          cardId: ref.cardId,
          repo: runner.repo,
          pr: extra.pr
            ? { url: extra.pr.url, number: extra.pr.number, sha: extra.pr.sha || null }
            : null,
          spendUsd: extra.spendUsd ?? null,
          mirror,
          seated: posted.seated === true,
          ...(posted.boardId ? { boardId: posted.boardId } : {}),
          ...(posted.cardAccess ? { cardAccess: posted.cardAccess, persona: posted.persona } : {}),
        },
      });
      await this.endReportScope(state, runner.id);
      return { posted: true, cardId: ref.cardId, state, seated: posted.seated === true, mirror };
    } catch (err) {
      const error = redact(err?.message || String(err)).slice(0, 300);
      log.warn('runner card report failed', {
        runner: runner.id,
        state,
        cardId: ref.cardId,
        error,
      });
      await this.audit
        ?.append({
          slug: runner.slug,
          event: 'runner.report-failed',
          actor: this.persona,
          subject: runner.id,
          data: {
            state,
            card: ref.card,
            cardId: ref.cardId,
            error,
            ...(err?.cardAccess ? { cardAccess: err.cardAccess, persona: err.persona } : {}),
          },
        })
        .catch(() => {});
      await this.endReportScope(state, runner.id);
      return { posted: false, reason: error, state };
    }
  }

  /** A finished run cannot post again. Queued and running reports leave the scope in place. */
  async endReportScope(state, runId) {
    if (!TERMINAL_REPORT.has(state) || typeof this.revokeScope !== 'function' || !runId) return;
    try {
      await this.revokeScope(runId);
    } catch (err) {
      log.warn('report scope revoke failed', { runId, error: err.message });
    }
  }

  /** Fire-and-forget variant for the runner state machine: nothing here can reject. */
  fire(runner, state, extra = {}) {
    if (!this.enabled || !runner) return;
    Promise.resolve()
      .then(() => this.report(runner, state, extra))
      .catch((err) =>
        log.warn('runner card report threw', { runner: runner?.id, state, error: err.message }),
      );
  }
}
