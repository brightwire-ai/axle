// Spoke self-unblocking phase 1 (docs/plan/spoke-self-unblocking-plan.md, units 1–2 and 4).
// A support request may carry payload.blocker. The loop is off unless the spoke's fleet
// values set blockerLoop.enabled true (default false; unit 6 turns it on for Brightwire).
// With the flag off, or with no blocker object, create/comment/close behave as they do today.
//
// The callback stays on the request row. It is not copied into a lesson or a hub wake message.

import { parse as parseFullYaml } from 'yaml';
import { SLUG_RE } from './config.js';
import {
  MAX_RUN_TURN_MESSAGE,
  runTurnLimits,
  validateRunTurnParams,
  validateRunTurnSessionKey,
} from './directives.js';
import { HttpError } from './http.js';
import { HUB_SEAT_DEFAULTS, isHubSeat } from './hub-seats.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { classifySupportGap } from './support-gap.js';

export const BLOCKER_CLASSES = Object.freeze([
  'tool',
  'auth',
  'integration',
  'data',
  'skill',
  'model',
  'local',
  'human',
]);
export const BLOCKER_CHANNELS = Object.freeze([
  'mattermost',
  'teams',
  'webchat',
  'email',
  'cron',
  'none',
]);
/** Channels with an outbound chat return route that can accept `deliver: true` on TICKET_RESOLVED. */
export const BLOCKER_DELIVERY_CHANNELS = Object.freeze(['mattermost', 'teams']);
const INTERNAL_SESSION_KINDS = new Set([
  'subagent',
  'cron',
  'card',
  'support',
  'conversation',
  'heartbeat',
]);

function sessionKeyKind(sessionKey) {
  if (typeof sessionKey !== 'string') return '';
  const parts = sessionKey.trim().toLowerCase().split(':');
  return parts[0] === 'agent' && parts.length >= 3 ? parts[2] : '';
}

/**
 * True only when a blocker callback names an explicit outbound chat return route
 * (`mattermost` or `teams` plus a `threadId` or `conversationId`) on a non-internal
 * session that does not contradict that channel. Never infers a channel.
 */
export function blockerDeliveryAuthorized(callback, sessionKey = '') {
  if (!callback || typeof callback !== 'object') return false;
  const channel = typeof callback.channel === 'string' ? callback.channel.trim().toLowerCase() : '';
  if (!BLOCKER_DELIVERY_CHANNELS.includes(channel)) return false;
  const threadId = typeof callback.threadId === 'string' ? callback.threadId.trim() : '';
  const conversationId =
    typeof callback.conversationId === 'string' ? callback.conversationId.trim() : '';
  if (!threadId && !conversationId) return false;
  const key =
    typeof sessionKey === 'string' && sessionKey.trim()
      ? sessionKey.trim()
      : typeof callback.sessionKey === 'string'
        ? callback.sessionKey.trim()
        : '';
  const kind = sessionKeyKind(key);
  if (!kind || INTERNAL_SESSION_KINDS.has(kind)) return false;
  if (channel === 'mattermost' && (kind === 'msteams' || kind === 'teams')) return false;
  if (channel === 'teams' && kind === 'mattermost') return false;
  return true;
}
/** Default blocker wake seat (the triage seat). Requests passes the configured seat as `persona`. */
export const BLOCKER_HUB_PERSONA = HUB_SEAT_DEFAULTS.triage;
export const BLOCKER_PERSONA_CAP = 3;
export const BLOCKER_TENANT_CAP = 8;
export const BLOCKER_RESUME_CAP = 3;

const PERSONA_RE = /^[a-z][a-z0-9-]{0,30}$/;
const CALLBACK_ID_RE = /^[A-Za-z0-9:@._;=+-]{1,200}$/;
const BLOCKER_KEYS = new Set([
  'class',
  'agent',
  'tenant',
  'summary',
  'tried',
  'error',
  'need',
  'verify',
  'callback',
]);
const CALLBACK_KEYS = new Set(['sessionKey', 'channel', 'threadId', 'conversationId']);

function plain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Lower case, collapsed whitespace, digit runs longer than four removed. The raw error is not part of this. */
export function normalizeBlockerNeed(need) {
  return String(need || '')
    .toLowerCase()
    .replace(/\d{5,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** slug + class + agent + normalised need. Equal fingerprints attach to the open row. */
export function blockerFingerprint({ slug, className, agent, need }) {
  return `${slug}|${className}|${agent}|${normalizeBlockerNeed(need)}`;
}

function redactField(value) {
  return redactSecrets(value == null ? '' : String(value)).text;
}

/**
 * Validate and redact a support payload that contains blocker. Throws 400.
 * Returns the request summary and payload to store, plus the fields the hub wake reads.
 * Unknown blocker keys are refused so a transcript cannot ride along.
 */
export function prepareBlockerFiling({ slug, summary, payload }) {
  const blocker = payload?.blocker;
  if (!plain(blocker)) throw new HttpError(400, 'payload.blocker must be an object');
  const extra = Object.keys(blocker).filter((key) => !BLOCKER_KEYS.has(key));
  if (extra.length) throw new HttpError(400, `payload.blocker has unexpected field ${extra[0]}`);
  if (!BLOCKER_CLASSES.includes(blocker.class)) {
    throw new HttpError(400, `payload.blocker.class must be one of ${BLOCKER_CLASSES.join(', ')}`);
  }
  const agent = typeof blocker.agent === 'string' ? blocker.agent.trim() : '';
  if (!PERSONA_RE.test(agent))
    throw new HttpError(400, 'payload.blocker.agent must be a persona id');
  if (blocker.tenant !== undefined && blocker.tenant !== slug) {
    throw new HttpError(400, 'payload.blocker.tenant must match the request tenant');
  }
  if (
    typeof blocker.need !== 'string' ||
    !blocker.need.trim() ||
    blocker.need.length > 500 ||
    /[\r\n]/.test(blocker.need)
  ) {
    throw new HttpError(400, 'payload.blocker.need must be one line (1-500 characters)');
  }
  if (
    typeof blocker.verify !== 'string' ||
    !blocker.verify.trim() ||
    blocker.verify.length > 1000 ||
    blocker.verify.split(/\r?\n/).length > 2
  ) {
    throw new HttpError(400, 'payload.blocker.verify must be one or two lines (1-1000 characters)');
  }
  const callback = blocker.callback;
  if (!plain(callback)) throw new HttpError(400, 'payload.blocker.callback must be an object');
  const callbackExtra = Object.keys(callback).filter((key) => !CALLBACK_KEYS.has(key));
  if (callbackExtra.length)
    throw new HttpError(400, `payload.blocker.callback has unexpected field ${callbackExtra[0]}`);
  let sessionKey;
  try {
    sessionKey = validateRunTurnSessionKey(callback.sessionKey, agent);
  } catch {
    throw new HttpError(
      400,
      `payload.blocker.callback.sessionKey must be a session of persona ${agent}`,
    );
  }
  let channel = 'none';
  if (callback.channel !== undefined) {
    if (!BLOCKER_CHANNELS.includes(callback.channel)) {
      throw new HttpError(
        400,
        `payload.blocker.callback.channel must be one of ${BLOCKER_CHANNELS.join(', ')}`,
      );
    }
    channel = callback.channel;
  }
  let threadId = '';
  if (callback.threadId !== undefined && callback.threadId !== null && callback.threadId !== '') {
    if (typeof callback.threadId !== 'string' || !CALLBACK_ID_RE.test(callback.threadId)) {
      throw new HttpError(400, 'payload.blocker.callback.threadId must be a channel thread id');
    }
    threadId = callback.threadId;
  }
  let conversationId = '';
  if (
    callback.conversationId !== undefined &&
    callback.conversationId !== null &&
    callback.conversationId !== ''
  ) {
    if (
      typeof callback.conversationId !== 'string' ||
      !CALLBACK_ID_RE.test(callback.conversationId)
    ) {
      throw new HttpError(
        400,
        'payload.blocker.callback.conversationId must be a channel conversation id',
      );
    }
    conversationId = callback.conversationId;
  }
  let tried;
  if (blocker.tried !== undefined) {
    if (
      !Array.isArray(blocker.tried) ||
      blocker.tried.length > 5 ||
      blocker.tried.some((line) => typeof line !== 'string' || line.length > 300)
    ) {
      throw new HttpError(400, 'payload.blocker.tried must be at most five short lines');
    }
    tried = blocker.tried.map((line) => redactField(line));
  }
  let error;
  if (blocker.error !== undefined) {
    if (typeof blocker.error !== 'string' || blocker.error.length > 8000)
      throw new HttpError(
        400,
        'payload.blocker.error must be a string of at most 1000 characters after redaction',
      );
    error = redactField(blocker.error);
    if (error.length > 1000)
      throw new HttpError(
        400,
        'payload.blocker.error must be at most 1000 characters after redaction',
      );
  }
  let blockerSummary;
  if (blocker.summary !== undefined) {
    if (
      typeof blocker.summary !== 'string' ||
      blocker.summary.trim().length < 3 ||
      blocker.summary.length > 500
    ) {
      throw new HttpError(400, 'payload.blocker.summary must be 3-500 characters');
    }
    blockerSummary = redactField(blocker.summary).slice(0, 500);
  }
  const redactedSummary = redactField(summary).slice(0, 500);
  const need = redactField(blocker.need).trim();
  const verify = redactField(blocker.verify).trim();
  const className = blocker.class;
  const fingerprint = blockerFingerprint({ slug, className, agent, need });
  const stored = {
    class: className,
    agent,
    tenant: slug,
    summary: blockerSummary || redactedSummary,
    need,
    verify,
    callback: {
      sessionKey,
      channel,
      ...(threadId ? { threadId } : {}),
      ...(conversationId ? { conversationId } : {}),
    },
    fingerprint,
    ...(tried ? { tried } : {}),
    ...(error !== undefined ? { error } : {}),
  };
  return {
    summary: redactedSummary,
    payload: { ...payload, blocker: stored },
    fingerprint,
    agent,
    className,
    need,
  };
}

/** Daily cap over the blocker rows already stored for this slug. Attach is decided by the caller before this. */
export function assessBlockerCap(rows, { agent, now }) {
  const start = utcDayStartMs(now);
  const filed = (Array.isArray(rows) ? rows : []).filter(
    (row) =>
      typeof row?.payload?.blocker?.fingerprint === 'string' && row.payload.blocker.fingerprint,
  );
  const today = filed.filter((row) => new Date(row.createdAt).getTime() >= start);
  const personaCount = today.filter((row) => row.payload.blocker.agent === agent).length;
  const tenantCount = today.length;
  let newest = null;
  for (const row of filed) {
    if (row.status !== 'open' && row.status !== 'needs-human') continue;
    if (!newest || new Date(row.createdAt).getTime() >= new Date(newest.createdAt).getTime())
      newest = row;
  }
  const blocked = personaCount >= BLOCKER_PERSONA_CAP || tenantCount >= BLOCKER_TENANT_CAP;
  return {
    blocked,
    requestId: newest?.id || null,
    personaCount,
    tenantCount,
    message: `blocker filing cap reached (${BLOCKER_PERSONA_CAP} per persona and ${BLOCKER_TENANT_CAP} per tenant per UTC day); stop filing`,
  };
}

function utcDayStartMs(now) {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Fixed user-visible line. Not model output. */
export function blockerStatusLine(requestId, text) {
  const one = redactField(text).replace(/\s+/g, ' ').trim().slice(0, 300);
  return `Hub request ${requestId}: ${one || 'updated'}.`;
}

export function blockerResumeMessage({ text, outcome, rule = '', slug = '' }) {
  const body = redactField(text).trim();
  const capPath = slug
    ? `GET /api/tenants/${slug}/capabilities`
    : 'GET /api/tenants/<slug>/capabilities';
  const refreshLine =
    rule === 'TICKET_RESOLVED'
      ? `re-probe the capability once (via ${capPath} or a single live probe) and overwrite any stale capability notes in memory with the dated result`
      : '';
  const parts = [
    body,
    outcome,
    'continue the original ask if the verify check passes; if it fails, stop and comment, do not file again',
    refreshLine,
  ].filter((part) => typeof part === 'string' && part.trim());
  return parts.join('\n\n').slice(0, MAX_RUN_TURN_MESSAGE);
}

function resumeEventToken(rule, eventKey) {
  const prefix = rule === 'TICKET_RESOLVED' ? 'close' : 'c';
  const token = `${prefix}-${String(eventKey || '')}`.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80);
  if (!token || token === prefix || token === `${prefix}-`) return null;
  return token;
}

function turnLimits() {
  const limits = runTurnLimits();
  const timeoutSeconds = Math.min(
    limits.maxTimeoutSeconds,
    Math.max(limits.minTimeoutSeconds, 300),
  );
  return { limits, timeoutSeconds, tools: [...limits.toolsAllow], model: limits.models[0] };
}

/**
 * Spoke resume directive for one comment or one close. Null when the row was not accepted by the
 * loop, or the session persona is not the blocker agent (the turn is not issued).
 */
export function buildBlockerResume({ request, eventKey, rule, text }) {
  const blocker = request?.payload?.blocker;
  if (!blocker || typeof blocker.fingerprint !== 'string' || !blocker.fingerprint) return null;
  if (rule !== 'TICKET_RESOLVED' && rule !== 'TICKET_QUESTION') return null;
  const agent = typeof blocker.agent === 'string' ? blocker.agent : '';
  const rawKey =
    blocker.callback && typeof blocker.callback.sessionKey === 'string'
      ? blocker.callback.sessionKey
      : '';
  if (!agent || !rawKey) return null;
  let sessionKey;
  try {
    sessionKey = validateRunTurnSessionKey(rawKey, agent);
  } catch {
    return null;
  }
  const id = String(request.id || '');
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) return null;
  const eventToken = resumeEventToken(rule, eventKey);
  if (!eventToken) return null;
  const { limits, timeoutSeconds, tools, model } = turnLimits();
  const callback = blocker.callback || {};
  const channel = BLOCKER_CHANNELS.includes(callback.channel) ? callback.channel : 'none';
  const threadId = typeof callback.threadId === 'string' ? callback.threadId : '';
  const conversationId = typeof callback.conversationId === 'string' ? callback.conversationId : '';
  const params = validateRunTurnParams(
    {
      agent,
      cardId: id,
      boardId: '',
      rule,
      message: blockerResumeMessage({
        text,
        outcome: request.outcome || '',
        rule,
        slug: request.slug || '',
      }),
      timeoutSeconds,
      tools,
      model,
      correlationId: `ticket:${id}:resume:${eventToken}`,
      sessionKey,
    },
    { limits },
  );
  // Added after validation. The public directive route strips unknown run-turn fields;
  // only this service sets the status line the sidecar posts before the turn.
  params.blockerStatus = {
    requestId: id,
    line: blockerStatusLine(id, text),
    channel,
    ...(threadId ? { threadId } : {}),
    ...(conversationId ? { conversationId } : {}),
  };
  if (
    rule === 'TICKET_RESOLVED' &&
    blockerDeliveryAuthorized({ channel, threadId, conversationId }, sessionKey)
  ) {
    params.blockerDelivery = true;
  }
  const verb = rule === 'TICKET_RESOLVED' ? 'resolved' : 'updated';
  return {
    eventToken,
    params,
    directive: {
      type: 'run-turn',
      reason: `blocker ${id} ${verb}`.slice(0, 500),
      ticket: id,
      params,
    },
  };
}

/** One hub run-turn for the triage seat. The message is the id, the class, the redacted need, the gap classification, and the triage line. */
export function buildBlockerHubWake(request, { persona = BLOCKER_HUB_PERSONA } = {}) {
  const agent = isHubSeat(persona) ? persona : BLOCKER_HUB_PERSONA;
  const blocker = request?.payload?.blocker;
  const id = String(request?.id || '');
  if (!blocker || !/^[A-Za-z0-9._-]{1,80}$/.test(id)) return null;
  const { limits, timeoutSeconds, tools, model } = turnLimits();
  const gap = classifySupportGap({ ...request, kind: request?.kind || 'support' });
  const message = [
    `Request ${id}`,
    `Class: ${blocker.class}`,
    `Need: ${blocker.need}`,
    `Gap: ${gap.action} ${gap.reason}`,
    'Follow the Gap line. Do not reclassify it from the ticket text.',
    'run support-triage for this id',
  ].join('\n');
  const params = validateRunTurnParams(
    {
      agent,
      cardId: id,
      boardId: '',
      rule: 'CONVERSATION',
      message,
      timeoutSeconds,
      tools,
      model,
      correlationId: `conversation:${id}`,
      sessionKey: `agent:${agent}:support:${id}`,
    },
    { limits },
  );
  return {
    type: 'run-turn',
    reason: `blocker ${id} needs support-triage`.slice(0, 500),
    ticket: id,
    params,
  };
}

/** True only for the boolean the fleet file sets. The string "true" stays off. */
export function blockerLoopEnabledFromValues(doc) {
  return doc?.blockerLoop?.enabled === true;
}

/**
 * blockerLoop(slug) from spokes/<slug>/values.yaml. Missing repo, file, or key is off.
 * A read error is off: a fleet outage does not start wakes.
 */
export function blockerLoopLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return false;
    try {
      const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
      if (!file?.text) return false;
      return blockerLoopEnabledFromValues(parse(file.text));
    } catch (err) {
      log.warn('blocker loop flag unreadable', { slug, error: err.message });
      return false;
    }
  };
}

/** Create route: an attach is 200 with the existing row; a new row stays 201. */
export function requestCreatedResponse(row) {
  return row?.attached === true ? { status: 200, body: row } : { status: 201, body: row };
}
