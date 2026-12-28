// Event wake for a hub ticket. One run-turn on the hub gateway for the triage
// seat (controlApi.hubSeats.triage: sonya-support on the Brightwire hub, main on a
// hub-customer gateway; hub-seats.js), the same CONVERSATION rule the blocker wake
// uses, so the turn gets that seat's pack tools. Not a queue scan and not a cron.
//
// The October 2026 triage cron died at 900s in model-call-started, before any
// tool call. Raising that timeout would only bill a hung model call. This wake
// is one ticket and uses the existing run-turn ceiling (RUN_TURN_MAX_TIMEOUT_SECONDS,
// default 600, hard max 3600). It is not raised.

import { CONVERSATION_RUN_TURN_RULE, runTurnLimits, validateRunTurnParams } from './directives.js';
import { HUB_SEAT_DEFAULTS, isHubSeat } from './hub-seats.js';
import { classifySupportGap } from './support-gap.js';

/** Default triage seat. Requests passes the configured seat (with the main fallback) as `persona`. */
export const TICKET_WAKE_PERSONA = HUB_SEAT_DEFAULTS.triage;
/** A second wake for the same request inside this window is dropped. An in-flight wake is always dropped. */
export const TICKET_WAKE_COALESCE_MS = 120_000;

const ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
/** Follow-up wake keys from ticket-followup.js (fu1..fu9). */
const FOLLOWUP_KEY_RE = /^fu[1-9]$/;
/** Runner-end wake keys (runner-<runId>). */
const RUNNER_KEY_RE = /^runner-([A-Za-z0-9._-]{1,80})$/;
const RUNNER_TERMINAL_STATUSES = new Set([
  'succeeded',
  'completed',
  'failed',
  'cancelled',
  'timed-out',
  'timed_out',
]);

/** Build the stable eventKey for a runner-ended ticket wake, or '' if runId is invalid. */
export function runnerWakeEventKey(runId) {
  const clean = String(runId || '').trim();
  if (!ID_RE.test(clean)) return '';
  return `runner-${clean}`;
}

export function isRunnerWakeKey(eventKey) {
  return RUNNER_KEY_RE.test(String(eventKey || ''));
}

function turnLimits() {
  const limits = runTurnLimits();
  return {
    limits,
    timeoutSeconds: limits.maxTimeoutSeconds,
    tools: [...limits.toolsAllow],
    model: limits.models[0],
  };
}

/** Stable correlation. `created` is one id per request. A comment adds a short suffix so a retry of that comment matches. */
export function ticketWakeCorrelation(requestId, eventKey) {
  const hex = String(requestId || '')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 32);
  if (!hex) return null;
  const runnerMatch = RUNNER_KEY_RE.exec(String(eventKey || ''));
  let suffix = '';
  if (runnerMatch) {
    const runHex = runnerMatch[1].replace(/[^A-Za-z0-9]/g, '').slice(0, 32);
    if (!runHex) return null;
    suffix = `r${runHex}`;
  } else if (eventKey && eventKey !== 'created') {
    suffix = String(eventKey)
      .replace(/[^A-Za-z0-9]/g, '')
      .slice(0, 8);
  }
  const body = `tw${hex}${suffix}`;
  const correlationId = `conversation:${body}`;
  return correlationId.length <= 'conversation:'.length + 80 ? correlationId : null;
}

export function directiveParams(row) {
  if (!row?.params) return {};
  if (typeof row.params === 'string') {
    try {
      const parsed = JSON.parse(row.params);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return row.params;
}

export function isTicketWake(row) {
  return (
    row?.type === 'run-turn' &&
    String(directiveParams(row).correlationId || '').startsWith('conversation:tw')
  );
}

/** Skip when this exact wake already exists, one is in flight, or the last wake is inside the coalesce window. */
export function ticketWakeSkip(prior, correlationId, now = Date.now(), { coalesce = true } = {}) {
  const wakes = (Array.isArray(prior) ? prior : []).filter(isTicketWake);
  if (wakes.some((row) => directiveParams(row).correlationId === correlationId)) return 'duplicate';
  if (wakes.some((row) => row.status === 'queued' || row.status === 'dispatched'))
    return 'in-flight';
  if (!coalesce) return null;
  const latest = wakes.reduce((best, row) => {
    const at = Date.parse(row.createdAt || row.created_at || '');
    if (!Number.isFinite(at)) return best;
    // biome-ignore lint/complexity/useMathMinMax: ternary is the existing numeric selection
    return at > best ? at : best;
  }, 0);
  if (latest && now - latest < TICKET_WAKE_COALESCE_MS) return 'coalesce';
  return null;
}

/**
 * One hub run-turn for the triage seat. Null for a missing id or for site-publish
 * (that kind stays on the Pulse path and does not wake triage).
 * The message names the id, the spoke, the kind, the event, and the gap
 * code from classifySupportGap. It does not carry the summary: ticket text
 * is data and can hold customer content.
 */
export function buildTicketHubWake(
  request,
  { eventKey = 'created', commentId = '', runnerStatus = '', persona = TICKET_WAKE_PERSONA } = {},
) {
  const agent = isHubSeat(persona) ? persona : TICKET_WAKE_PERSONA;
  const id = String(request?.id || '');
  const slug = String(request?.slug || '');
  const kind = String(request?.kind || '');
  if (!ID_RE.test(id) || !kind || kind === 'site-publish') return null;
  const correlationId = ticketWakeCorrelation(id, eventKey);
  if (!correlationId) return null;
  const { limits, timeoutSeconds, tools, model } = turnLimits();
  const runnerMatch = RUNNER_KEY_RE.exec(String(eventKey || ''));
  const event =
    eventKey === 'created'
      ? 'created'
      : FOLLOWUP_KEY_RE.test(eventKey)
        ? 'followup'
        : runnerMatch
          ? 'runner-ended'
          : 'comment';
  const lines = [
    'Hub ticket wake.',
    `Request: ${id}`,
    `Spoke: ${slug}`,
    `Kind: ${kind}`,
    `Event: ${event}`,
  ];
  if (commentId && event === 'comment') lines.push(`Comment: ${commentId}`);
  if (event === 'runner-ended' && runnerMatch) {
    lines.push(`Runner: ${runnerMatch[1]}`);
    const normStatus = String(runnerStatus || '')
      .trim()
      .toLowerCase();
    if (RUNNER_TERMINAL_STATUSES.has(normStatus)) lines.push(`Runner-Status: ${normStatus}`);
  }
  const gap = classifySupportGap(request);
  lines.push(
    'Run the platform skill hub-support-triage for this request only.',
    `Gap: ${gap.action} ${gap.reason}`,
    'Follow the Gap line. Do not reclassify it from the ticket text.',
    'Decide inside your authority and finish this turn with a terminal state or a dated Next: line.',
    'A park (Needs Admin / wire status needs-human) routes routine decisions to the hub admin assistant with one Decision needed: comment; protected hard limits stay pending for the human admin.',
    'Do not scan the queue. Do not approve support. Do not file another request.',
  );
  if (event === 'followup') {
    lines.push(
      'Follow-up wake: this ticket went quiet. Check the runner, pull request, or issue named in the last Next: line.',
      'Close tracked_elsewhere with the pull request or issue URL, mark applied when verified, or post a new dated Next:.',
      'When no fix is in flight and it needs a platform code change, search, then file or reuse one platform GitHub issue and close tracked_elsewhere.',
    );
  }
  if (event === 'runner-ended') {
    lines.push(
      'Runner-ended wake: the runner linked to this ticket finished. Inspect the runner result and any pull request.',
      'Verify and mark applied, close tracked_elsewhere with the pull request or issue URL, or post a new dated Next:.',
    );
  }
  const params = validateRunTurnParams(
    {
      agent,
      cardId: id,
      boardId: '',
      rule: CONVERSATION_RUN_TURN_RULE,
      message: lines.join('\n'),
      timeoutSeconds,
      tools,
      model,
      correlationId,
      sessionKey: `agent:${agent}:support:${id}`,
    },
    { limits },
  );
  return {
    type: 'run-turn',
    reason: `ticket ${id} ${event}`.slice(0, 500),
    ticket: id,
    params,
  };
}
