// Hub Mattermost mention router (ADR-011).
//
// Mattermost outgoing webhooks POST application/json to POST /api/hooks/mattermost.
// The webhook token in the body is compared in constant time with the secret from
// Secret Manager (platform--control-api--MATTERMOST_OUTGOING_WEBHOOK_TOKEN). The
// token is never logged, audited, or copied onto an outbound payload.
//
// One webhook per public channel, with no trigger words, delivers every post in
// that channel, including thread replies. This process matches @username.
// Outgoing webhooks cannot see a private channel, and a team-wide webhook
// (no channel) only fires on a trigger word, which is the first word of the
// post. mention-listener.js is the other intake: the control-api bot's
// websocket, for public and private team channels the bot has joined. Both
// call this handler. A rule with no channel, or channel `*`, matches every
// channel that intake delivered.
//
// Routes, first matching rule wins. A rule fans out to one or more routes:
// a hub persona run-turn (model `agent`, so the seat chain runs), an HMAC-signed
// POST to a harness URL (optional static auth header from Secret Manager), a
// queue row a pull harness claims, or ignore. Replies land in the same thread
// (the post's root_id, or the post itself when it is the root). A webhook that
// does not return 2xx leaves the queue row pending. An ack wins over a later
// webhook success, so two harnesses do not both handle the mention.

import { createHash, createHmac, randomUUID } from 'node:crypto';
import { configuredAdapters, turnContextFor } from './assistant/adapters.js';
import { unansweredNotice } from './assistant/envelope.js';
import { DEFAULT_TURN_LIMITS } from './assistant/limits.js';
import { safeEqual } from './auth.js';
import { eventFields } from './card-events.js';
import { mattermostCall, scrubSecrets } from './chat.js';
import { HttpError } from './http.js';
import { messageMentionsUsername } from './hub-mattermost.js';
import { log } from './log.js';
import {
  LOOP_GUARD_PROP,
  loopGuardNote,
  MentionLoopGuard,
  parseLoopGuardConfig,
} from './mention-loop-guard.js';
import {
  hasPriorClaim,
  isNeedsAdminAutoRow,
  orderWebhookDeliveries,
  responderRow,
  rowRequestId,
  turnConversationKey,
  WORK_KINDS,
  workFields,
} from './mention-queue.js';
import { nextResponderAction, parseAfterSeconds } from './mention-responders.js';
import { parsePlanCommand } from './plans-contract.js';

function configError(message) {
  const err = new Error(message);
  err.code = 'config';
  return err;
}

export const MENTION_SCHEMA = 'axle.mention.v1';
/** AX3 ids-only webhook body (PRD hub-admin-assistant-kit 9.4): no text, no username. */
export const MENTION_V2_SCHEMA = 'axle.mention.v2';
/** Webhook body for a non-mention work row (PRD hub-admin-kit F6): ids and the routine name, no text. */
export const WORK_SCHEMA = 'axle.work.v1';
const MIN_SECRET = 16;
const MAX_TEXT = 8000;
const ID_RE = /^[a-z0-9]{8,32}$/;
const NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
const USER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SKEW_SECONDS = 300;
const HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{0,80}$/;
const QUEUE_SCOPES = new Set(['mentions:read', 'mentions:ack', 'mentions:wait']);

/** Chart default when MENTION_ROUTER_QUEUE_CALLERS is unset. An explicit [] admits nobody but the hub token. */
export const DEFAULT_MENTION_QUEUE_CALLERS = Object.freeze([
  Object.freeze({
    kind: 'human',
    role: 'hub-admin',
    scopes: Object.freeze(['mentions:read', 'mentions:ack']),
  }),
  Object.freeze({
    kind: 'hub-agent',
    persona: 'hub-admin-assistant',
    scopes: Object.freeze(['mentions:read', 'mentions:ack']),
  }),
]);

/** Split a webhook-token secret into one or more tokens (newline or comma separated). */
export function parseWebhookTokens(raw) {
  const parts = String(raw || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const tokens = [];
  for (const part of parts) {
    if (part.length < MIN_SECRET)
      throw configError(
        `MENTION_ROUTER_WEBHOOK_TOKEN: each token must be at least ${MIN_SECRET} characters`,
      );
    tokens.push(part);
  }
  return tokens;
}

function username(raw) {
  const u = String(raw || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  if (!USER_RE.test(u)) throw configError(`mention router: bad username ${JSON.stringify(raw)}`);
  return u;
}

/**
 * A rule channel. Omitted, blank, or `*` matches every channel the intake
 * delivered. Anything else is a channel name or id.
 */
export function channelSelector(raw) {
  if (raw == null) return '';
  const text = String(raw).trim();
  if (text === '' || text === '*') return '';
  return username(text);
}

function httpsUrl(raw, what = 'webhook route url') {
  let url;
  try {
    url = new URL(String(raw || ''));
  } catch {
    throw configError(`mention router: ${what} must be https`);
  }
  if (url.protocol !== 'https:' || url.username || url.password)
    throw configError(`mention router: ${what} must be https and must not carry credentials`);
  return url.toString();
}

/** `grok-bot` -> `MENTION_ROUTER_RESPONDER_GROK_BOT_WORK_URL`. */
export function responderWorkEnv(name, suffix) {
  const id = String(name || '')
    .trim()
    .replace(/-/g, '_')
    .toUpperCase();
  if (!/^[A-Z][A-Z0-9_]{0,40}$/.test(id)) return '';
  return `MENTION_ROUTER_RESPONDER_${id}_${suffix}`;
}

function clampInt(name, raw, fallback, min, max) {
  if (raw == null || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n < min || n > max)
    throw configError(`${name} must be an integer from ${min} to ${max}`);
  return n;
}

function copyCaller(caller) {
  return { ...caller, scopes: [...caller.scopes] };
}

/** Queue callers. Unset uses the hub-admin human and the hub-admin-assistant persona. */
export function parseMentionQueueCallers(raw, name = 'MENTION_ROUTER_QUEUE_CALLERS') {
  if (raw == null || String(raw).trim() === '')
    return DEFAULT_MENTION_QUEUE_CALLERS.map(copyCaller);
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw configError(`${name} must be a JSON array`);
  }
  if (!Array.isArray(parsed)) throw configError(`${name} must be a JSON array`);
  return parsed.map((caller, i) => {
    if (!caller || typeof caller !== 'object' || Array.isArray(caller))
      throw configError(`${name}[${i}] must be an object`);
    const scopes = Array.isArray(caller.scopes) ? [...new Set(caller.scopes)] : [];
    if (!scopes.length || scopes.some((scope) => !QUEUE_SCOPES.has(scope))) {
      throw configError(
        `${name}[${i}].scopes must list mentions:read, mentions:ack, mentions:wait, or a combination`,
      );
    }
    const responder = typeof caller.responder === 'string' ? caller.responder.trim() : '';
    if (responder && !NAME_RE.test(responder))
      throw configError(`${name}[${i}].responder must be a short slug`);
    if (caller.kind === 'human') {
      if (caller.role !== 'hub-admin') throw configError(`${name}[${i}].role must be hub-admin`);
      return { kind: 'human', role: 'hub-admin', scopes, ...(responder ? { responder } : {}) };
    }
    if (caller.kind === 'hub-agent') {
      const persona = typeof caller.persona === 'string' ? caller.persona.trim() : '';
      if (!NAME_RE.test(persona)) throw configError(`${name}[${i}].persona must be a persona id`);
      return { kind: 'hub-agent', persona, scopes, ...(responder ? { responder } : {}) };
    }
    if (caller.kind === 'service-account') {
      if (caller.role || caller.persona)
        throw configError(`${name}[${i}] service-account names clientId, not role or persona`);
      const clientId = typeof caller.clientId === 'string' ? caller.clientId.trim() : '';
      if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(clientId) || clientId.length > 63) {
        throw configError(`${name}[${i}].clientId must be a client id`);
      }
      return { kind: 'service-account', clientId, scopes, ...(responder ? { responder } : {}) };
    }
    throw configError(`${name}[${i}].kind must be human, hub-agent, or service-account`);
  });
}

/** A pasted `Authorization: Bearer ...` badge becomes `Bearer ...`. A normal Bearer value is unchanged. */
function normalizeAuthHeaderValue(name, value) {
  if (String(name || '').toLowerCase() !== 'authorization') return value;
  return String(value || '').replace(/^authorization:\s*/i, '');
}

function readAuthHeaderValue(name, valueEnv, env, label) {
  if (!ENV_KEY_RE.test(valueEnv)) throw configError(`${label} must be an env var name`);
  const value = normalizeAuthHeaderValue(name, String(env[valueEnv] || ''));
  if (value.length < MIN_SECRET || value.length > 4096 || /[\r\n]/.test(value)) {
    throw configError(`${label} is missing or not a single line`);
  }
  return value;
}

function webhookAuthHeader(route, i, env) {
  if (route.authHeader == null) return null;
  const header = route.authHeader;
  if (!header || typeof header !== 'object' || Array.isArray(header))
    throw configError(`MENTION_ROUTER_RULES[${i}] webhook authHeader must be an object`);
  const name =
    typeof header.name === 'string' && header.name.trim() ? header.name.trim() : 'Authorization';
  if (!HEADER_NAME_RE.test(name))
    throw configError(`MENTION_ROUTER_RULES[${i}] webhook auth header name is not accepted`);
  if (typeof header.value === 'string' && header.value)
    throw configError(
      `MENTION_ROUTER_RULES[${i}] webhook auth header value must come from valueEnv, not the rule`,
    );
  const valueEnv = typeof header.valueEnv === 'string' ? header.valueEnv.trim() : '';
  if (!ENV_KEY_RE.test(valueEnv))
    throw configError(`MENTION_ROUTER_RULES[${i}] webhook auth header needs valueEnv`);
  const value = readAuthHeaderValue(
    name,
    valueEnv,
    env,
    `MENTION_ROUTER_RULES[${i}] webhook auth header value`,
  );
  return { name, value };
}

function oneRoute(route, i, env) {
  if (!route || typeof route !== 'object' || Array.isArray(route))
    throw configError(`MENTION_ROUTER_RULES[${i}] route must be an object`);
  const type = route.type;
  if (type !== 'persona' && type !== 'webhook' && type !== 'queue' && type !== 'ignore') {
    throw configError(
      `MENTION_ROUTER_RULES[${i}] route.type must be persona, webhook, queue, or ignore`,
    );
  }
  if (type === 'persona') {
    const persona = typeof route.persona === 'string' ? route.persona.trim() : '';
    if (!NAME_RE.test(persona))
      throw configError(`MENTION_ROUTER_RULES[${i}] persona route needs a persona id`);
    const slug = route.slug == null || route.slug === '' ? 'hub' : String(route.slug).trim();
    if (slug !== 'hub')
      throw configError(`MENTION_ROUTER_RULES[${i}] persona route slug must be hub`);
    return { type, persona, slug };
  }
  if (type === 'webhook') {
    const urlLiteral = typeof route.url === 'string' ? route.url : '';
    const urlEnv = typeof route.urlEnv === 'string' ? route.urlEnv.trim() : '';
    if (urlLiteral && urlEnv)
      throw configError(`MENTION_ROUTER_RULES[${i}] webhook route sets both url and urlEnv`);
    if (!urlLiteral && !urlEnv)
      throw configError(`MENTION_ROUTER_RULES[${i}] webhook route needs an https url or urlEnv`);
    let url = urlLiteral;
    if (urlEnv) {
      if (!ENV_KEY_RE.test(urlEnv))
        throw configError(`MENTION_ROUTER_RULES[${i}] webhook urlEnv must be an env var name`);
      url = String(env[urlEnv] || '');
      if (!url) throw configError(`MENTION_ROUTER_RULES[${i}] webhook urlEnv ${urlEnv} is empty`);
    }
    const parsed = { type, url: httpsUrl(url) };
    const authHeader = webhookAuthHeader(route, i, env);
    if (authHeader) parsed.authHeader = authHeader;
    return parsed;
  }
  if (type === 'queue') return { type: 'queue' };
  return { type: 'ignore' };
}

function responderRouteInput(raw) {
  if (typeof raw?.route === 'string') {
    return {
      type: raw.route,
      url: raw.url,
      urlEnv: raw.urlEnv,
      authHeader: raw.authHeader,
    };
  }
  return raw?.route;
}

function workFieldsOf(raw) {
  const route =
    raw?.route && typeof raw.route === 'object' && !Array.isArray(raw.route) ? raw.route : {};
  return {
    workUrl: raw?.workUrl ?? route.workUrl,
    workUrlEnv: raw?.workUrlEnv ?? route.workUrlEnv,
    workSecret: raw?.workSecret ?? route.workSecret,
    workSecretEnv: raw?.workSecretEnv ?? route.workSecretEnv,
    workAuthHeader: raw?.workAuthHeader ?? route.workAuthHeader,
  };
}

/**
 * Bearer token for the work webhook. Explicit workAuthHeader wins. Otherwise, when a
 * work URL is set, MENTION_ROUTER_RESPONDER_<ID>_WORK_AUTHORIZATION is Authorization.
 * Absent means the primary authHeader is still sent (older single-token responders).
 */
function parseWorkAuthHeader(raw, name, i, env, hasWorkUrl, { conventional = true } = {}) {
  const label = `MENTION_ROUTER_RULES[${i}] responder ${name}`;
  const explicit = workFieldsOf(raw).workAuthHeader;
  if (explicit != null) {
    if (!explicit || typeof explicit !== 'object' || Array.isArray(explicit))
      throw configError(`${label} workAuthHeader must be an object`);
    if (!hasWorkUrl) throw configError(`${label} workAuthHeader requires a work webhook url`);
    if (typeof explicit.value === 'string' && explicit.value)
      throw configError(`${label} workAuthHeader value must come from valueEnv, not the rule`);
    const headerName =
      typeof explicit.name === 'string' && explicit.name.trim()
        ? explicit.name.trim()
        : 'Authorization';
    if (!HEADER_NAME_RE.test(headerName))
      throw configError(`${label} workAuthHeader name is not accepted`);
    const valueEnv = typeof explicit.valueEnv === 'string' ? explicit.valueEnv.trim() : '';
    if (!valueEnv) throw configError(`${label} workAuthHeader needs valueEnv`);
    return {
      name: headerName,
      value: readAuthHeaderValue(headerName, valueEnv, env, `${label} workAuthHeader value`),
    };
  }
  if (!hasWorkUrl || !conventional) return null;
  const key = responderWorkEnv(name, 'WORK_AUTHORIZATION');
  const rawValue = key ? String(env[key] || '') : '';
  if (!rawValue) return null;
  const value = normalizeAuthHeaderValue('Authorization', rawValue);
  if (value.length < MIN_SECRET || value.length > 4096 || /[\r\n]/.test(value)) {
    throw configError(`${label} work authorization is missing or not a single line`);
  }
  return { name: 'Authorization', value };
}

/**
 * Optional background-work webhook for `axle.work.v1`. Absent means the primary
 * responder URL still receives work events. A literal secret in the rule is refused.
 */
function parseResponderWork(raw, name, i, env, { conventional = true } = {}) {
  const fields = workFieldsOf(raw);
  const label = `MENTION_ROUTER_RULES[${i}] responder ${name}`;
  if (typeof fields.workSecret === 'string' && fields.workSecret) {
    throw configError(
      `${label} work secret must come from workSecretEnv or ${responderWorkEnv(name, 'WORK_SECRET')}, not the rule`,
    );
  }
  const workUrlLiteral = typeof fields.workUrl === 'string' ? fields.workUrl.trim() : '';
  const workUrlEnv = typeof fields.workUrlEnv === 'string' ? fields.workUrlEnv.trim() : '';
  if (workUrlLiteral && workUrlEnv) throw configError(`${label} sets both workUrl and workUrlEnv`);
  const workSecretEnv = typeof fields.workSecretEnv === 'string' ? fields.workSecretEnv.trim() : '';
  let url = '';
  if (workUrlLiteral) url = httpsUrl(workUrlLiteral, 'work webhook url');
  else if (workUrlEnv) {
    if (!ENV_KEY_RE.test(workUrlEnv))
      throw configError(`${label} workUrlEnv must be an env var name`);
    const value = String(env[workUrlEnv] || '');
    if (!value) throw configError(`${label} workUrlEnv ${workUrlEnv} is empty`);
    url = httpsUrl(value, 'work webhook url');
  } else if (conventional) {
    const key = responderWorkEnv(name, 'WORK_URL');
    const value = key ? String(env[key] || '').trim() : '';
    if (value) url = httpsUrl(value, 'work webhook url');
  }
  let secret = '';
  if (workSecretEnv) {
    if (!ENV_KEY_RE.test(workSecretEnv))
      throw configError(`${label} workSecretEnv must be an env var name`);
    if (!url) throw configError(`${label} workSecretEnv requires a work webhook url`);
    secret = String(env[workSecretEnv] || '');
    if (secret.length < MIN_SECRET || secret.length > 4096 || /[\r\n]/.test(secret)) {
      throw configError(`${label} work secret is missing or not a single line`);
    }
  } else if (url && conventional) {
    const key = responderWorkEnv(name, 'WORK_SECRET');
    secret = key ? String(env[key] || '') : '';
    if (secret && (secret.length < MIN_SECRET || secret.length > 4096 || /[\r\n]/.test(secret))) {
      throw configError(`${label} work secret is missing or not a single line`);
    }
  }
  if (!url) return null;
  return secret ? { url, secret } : { url };
}

/**
 * A rule-level work webhook covers every webhook route and responder on that rule
 * that does not set its own. Mentions stay on the primary URL. Absent means work
 * events keep using the mentions webhook.
 */
function applyRuleWorkWebhook(parsed, raw, i, env) {
  const work = parseResponderWork(raw, raw?.name || 'rule', i, env, { conventional: false });
  const auth = parseWorkAuthHeader(raw, raw?.name || 'rule', i, env, Boolean(work), {
    conventional: false,
  });
  if (!work && !auth) return;
  const stamp = (route) => {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!route || route.type !== 'webhook' || route.workUrl) return;
    if (work?.url) route.workUrl = work.url;
    if (work?.secret && !route.workSecret) route.workSecret = work.secret;
    if (auth && !route.workAuthHeader) route.workAuthHeader = auth;
  };
  for (const route of parsed.routes || []) stamp(route);
  if (parsed.route) stamp(parsed.route);
  for (const responder of parsed.responders || []) stamp(responder.route);
}

/**
 * Mention posts jump ahead of background work that has not started. An in-flight
 * work POST is left to finish; the next delivery is the oldest waiting mention.
 */
export function createWebhookDeliveryLane() {
  const waiting = [];
  let seq = 0;
  let running = false;
  function pump() {
    if (running || !waiting.length) return;
    waiting.sort((a, b) => a.rank - b.rank || a.seq - b.seq);
    const job = waiting.shift();
    running = true;
    Promise.resolve()
      .then(() => job.run())
      .then(job.resolve, job.reject)
      .finally(() => {
        running = false;
        pump();
      });
  }
  return function schedule(rank, run) {
    return new Promise((resolve, reject) => {
      waiting.push({ rank: rank === 1 ? 1 : 0, seq: seq++, run, resolve, reject });
      pump();
    });
  };
}

export function parseResponders(rule, i, env, label = 'MENTION_ROUTER_RULES') {
  try {
    return parseResponderEntries(rule, i, env);
  } catch (err) {
    if (label === 'MENTION_ROUTER_RULES') throw err;
    throw configError(err.message.replaceAll('MENTION_ROUTER_RULES', label));
  }
}

function parseResponderEntries(rule, i, env) {
  if (rule.responders == null) return null;
  if (!Array.isArray(rule.responders) || rule.responders.length < 1 || rule.responders.length > 8) {
    throw configError(`MENTION_ROUTER_RULES[${i}].responders must be 1 to 8 entries`);
  }
  const names = new Set();
  const priorities = new Set();
  const responders = rule.responders.map((raw, j) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
      throw configError(`MENTION_ROUTER_RULES[${i}].responders[${j}] must be an object`);
    const name = typeof raw.name === 'string' ? raw.name.trim() : '';
    if (!NAME_RE.test(name))
      throw configError(`MENTION_ROUTER_RULES[${i}].responders[${j}].name must be a short slug`);
    if (names.has(name))
      throw configError(`MENTION_ROUTER_RULES[${i}] responder ${name} is duplicated`);
    names.add(name);
    const priority = Number(raw.priority);
    if (!Number.isInteger(priority) || priority < 1 || priority > 99) {
      throw configError(
        `MENTION_ROUTER_RULES[${i}].responders[${j}].priority must be an integer from 1 to 99`,
      );
    }
    if (priorities.has(priority))
      throw configError(`MENTION_ROUTER_RULES[${i}] priority ${priority} is duplicated`);
    priorities.add(priority);
    const route = oneRoute(responderRouteInput(raw), i, env);
    if (route.type !== 'webhook' && route.type !== 'queue') {
      throw configError(
        `MENTION_ROUTER_RULES[${i}].responders[${j}].route must be webhook or queue`,
      );
    }
    const work = parseResponderWork(raw, name, i, env);
    const workAuth = parseWorkAuthHeader(raw, name, i, env, Boolean(work));
    if ((work || workAuth) && route.type !== 'webhook') {
      throw configError(
        `MENTION_ROUTER_RULES[${i}] responder ${name} work webhook is only valid on a webhook route`,
      );
    }
    if (work) {
      route.workUrl = work.url;
      if (work.secret) route.workSecret = work.secret;
      if (workAuth) route.workAuthHeader = workAuth;
    }
    let afterSeconds;
    try {
      afterSeconds = parseAfterSeconds(raw.after);
    } catch (err) {
      throw configError(`MENTION_ROUTER_RULES[${i}].responders[${j}].${err.message}`);
    }
    const kinds = raw.kinds == null ? null : raw.kinds;
    if (
      kinds != null &&
      (!Array.isArray(kinds) ||
        kinds.length < 1 ||
        kinds.some((kind) => !WORK_KINDS.includes(kind)))
    ) {
      throw configError(
        `MENTION_ROUTER_RULES[${i}].responders[${j}].kinds must list ${WORK_KINDS.join(', ')}, or a combination`,
      );
    }
    return {
      name,
      priority,
      afterSeconds,
      route,
      ...(kinds ? { kinds: [...new Set(kinds)] } : {}),
    };
  });
  responders.sort((a, b) => a.priority - b.priority);
  if (responders[0].afterSeconds !== 0)
    throw configError(`MENTION_ROUTER_RULES[${i}] the first responder after must be 0`);
  return responders;
}

function routeList(rule, i, env) {
  const hasRoute = rule.route != null;
  const hasRoutes = rule.routes != null;
  if (!hasRoute && !hasRoutes)
    throw configError(`MENTION_ROUTER_RULES[${i}] needs route or routes`);
  let list;
  if (hasRoute && hasRoutes) {
    if (
      !Array.isArray(rule.routes) ||
      rule.routes.length !== 1 ||
      rule.routes[0]?.type !== rule.route?.type
    ) {
      throw configError(`MENTION_ROUTER_RULES[${i}] route and routes disagree`);
    }
    list = rule.routes;
  } else {
    list = hasRoutes ? rule.routes : [rule.route];
  }
  if (!Array.isArray(list) || list.length < 1 || list.length > 8)
    throw configError(`MENTION_ROUTER_RULES[${i}] needs 1 to 8 routes`);
  const routes = list.map((route) => oneRoute(route, i, env));
  const queues = routes.filter((route) => route.type === 'queue').length;
  if (queues > 1) throw configError(`MENTION_ROUTER_RULES[${i}] has more than one queue route`);
  if (routes.some((route) => route.type === 'ignore') && routes.length !== 1) {
    throw configError(`MENTION_ROUTER_RULES[${i}] ignore must be the only route`);
  }
  return routes;
}

/** Rules from MENTION_ROUTER_RULES (JSON). First matching rule wins. A rule may fan out to several routes. */
export function parseMentionRules(raw, env = process.env) {
  if (!raw || !String(raw).trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    throw configError('MENTION_ROUTER_RULES must be a JSON array');
  }
  if (!Array.isArray(parsed)) throw configError('MENTION_ROUTER_RULES must be a JSON array');
  const names = new Set();
  return parsed.map((rule, i) => {
    if (!rule || typeof rule !== 'object' || Array.isArray(rule))
      throw configError(`MENTION_ROUTER_RULES[${i}] must be an object`);
    const name = typeof rule.name === 'string' ? rule.name.trim() : '';
    if (!NAME_RE.test(name))
      throw configError(`MENTION_ROUTER_RULES[${i}].name must be a short slug`);
    if (names.has(name)) throw configError(`MENTION_ROUTER_RULES name ${name} is duplicated`);
    names.add(name);
    const mention = username(rule.mention);
    const channel = channelSelector(rule.channel);
    const authors = Array.isArray(rule.authors) ? rule.authors.map(username) : [];
    const requireHubAdmin = rule.requireHubAdmin === true;
    if (rule.requireHubAdmin != null && typeof rule.requireHubAdmin !== 'boolean') {
      throw configError(`MENTION_ROUTER_RULES[${i}].requireHubAdmin must be a boolean`);
    }
    const rawPayload = rule.payload == null ? (requireHubAdmin ? 'ids' : 'full') : rule.payload;
    if (rawPayload !== 'ids' && rawPayload !== 'full') {
      throw configError(`MENTION_ROUTER_RULES[${i}].payload must be ids or full`);
    }
    if (requireHubAdmin && rawPayload === 'full') {
      throw configError(
        `MENTION_ROUTER_RULES[${i}].payload: full is refused when requireHubAdmin is set`,
      );
    }
    if (rule.approveGrammar != null && typeof rule.approveGrammar !== 'boolean') {
      throw configError(`MENTION_ROUTER_RULES[${i}].approveGrammar must be a boolean`);
    }
    const approveGrammar = rule.approveGrammar === true;
    let rateLimit = null;
    if (rule.rateLimit != null) {
      if (!rule.rateLimit || typeof rule.rateLimit !== 'object' || Array.isArray(rule.rateLimit)) {
        throw configError(`MENTION_ROUTER_RULES[${i}].rateLimit must be an object`);
      }
      rateLimit = {};
      if (rule.rateLimit.perThreadPerHour != null) {
        const n = Number(rule.rateLimit.perThreadPerHour);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
          throw configError(
            `MENTION_ROUTER_RULES[${i}].rateLimit.perThreadPerHour must be an integer from 1 to 1000`,
          );
        }
        rateLimit.perThreadPerHour = n;
      }
      if (rule.rateLimit.perAuthorPerHour != null) {
        const n = Number(rule.rateLimit.perAuthorPerHour);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
          throw configError(
            `MENTION_ROUTER_RULES[${i}].rateLimit.perAuthorPerHour must be an integer from 1 to 1000`,
          );
        }
        rateLimit.perAuthorPerHour = n;
      }
    }
    const responders = parseResponders(rule, i, env);
    if (!responders && rule.route == null && rule.routes == null) {
      throw configError(`MENTION_ROUTER_RULES[${i}] needs route, routes, or responders`);
    }
    const routes = rule.route == null && rule.routes == null ? [] : routeList(rule, i, env);
    const parsedRule = {
      name,
      channel,
      mention,
      authors,
      routes,
      ...(requireHubAdmin ? { requireHubAdmin: true } : {}),
      ...(rawPayload === 'ids' ? { payload: 'ids' } : {}),
      ...(approveGrammar ? { approveGrammar: true } : {}),
      ...(rateLimit ? { rateLimit } : {}),
      ...(responders ? { responders } : {}),
    };
    if (routes.length === 1) parsedRule.route = routes[0];
    applyRuleWorkWebhook(parsedRule, rule, i, env);
    return parsedRule;
  });
}

/** Routes on a rule. Accepts the parsed `routes` list or a legacy single `route`. */
export function routesOf(rule) {
  if (Array.isArray(rule?.routes) && rule.routes.length) return rule.routes;
  if (rule?.route) return [rule.route];
  return [];
}

export function routeLabel(rule) {
  if (rule?.responders?.length) return rule.responders.map((responder) => responder.name).join(',');
  const types = routesOf(rule).map((route) => route.type);
  if (!types.length) return null;
  return types.length === 1 ? types[0] : types.join(',');
}

/**
 * Config from the process environment. Disabled unless MENTION_ROUTER_ENABLED=true.
 * Enabling without the webhook token, or with a webhook rule and no signing secret, refuses to start.
 */
export function parseMentionRouterConfig(env = process.env) {
  const enabled = env.MENTION_ROUTER_ENABLED === 'true';
  const tokens = enabled ? parseWebhookTokens(env.MENTION_ROUTER_WEBHOOK_TOKEN || '') : [];
  const signingSecret = String(env.MENTION_ROUTER_SIGNING_SECRET || '');
  const rules = parseMentionRules(env.MENTION_ROUTER_RULES || '', env);
  const ignoreUsernames = String(env.MENTION_ROUTER_IGNORE_USERNAMES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(username);
  if (enabled && !tokens.length)
    throw configError(
      'MENTION_ROUTER_WEBHOOK_TOKEN is required when the mention router is enabled',
    );
  if (enabled && signingSecret && signingSecret.length < MIN_SECRET)
    throw configError(`MENTION_ROUTER_SIGNING_SECRET must be at least ${MIN_SECRET} characters`);
  const webhookRoutes = (rule) => [
    ...routesOf(rule),
    ...(rule.responders || []).map((responder) => responder.route),
  ];
  if (
    enabled &&
    rules.some((rule) => webhookRoutes(rule).some((route) => route.type === 'webhook')) &&
    signingSecret.length < MIN_SECRET
  ) {
    throw configError('MENTION_ROUTER_SIGNING_SECRET is required when a rule routes to a webhook');
  }
  // Unset stays on. The chart sets "false" when mentionRouter.listener.enabled is false.
  // The listener still needs MATTERMOST_URL, the bot token, and this webhook token.
  const listener = enabled && env.MENTION_ROUTER_LISTENER !== 'false';
  const replayWindowSeconds = Math.max(
    60,
    Number.parseInt(env.MENTION_ROUTER_REPLAY_SECONDS || '600', 10) || 600,
  );
  const perAuthorPerMinute = Math.max(
    1,
    Number.parseInt(env.MENTION_ROUTER_RATE_AUTHOR || '6', 10) || 6,
  );
  const perChannelPerMinute = Math.max(
    1,
    Number.parseInt(env.MENTION_ROUTER_RATE_CHANNEL || '30', 10) || 30,
  );
  const queue = {
    rootGuardMaxAgeHours: clampInt(
      'MENTION_ROUTER_QUEUE_ROOT_GUARD_MAX_AGE_HOURS',
      env.MENTION_ROUTER_QUEUE_ROOT_GUARD_MAX_AGE_HOURS,
      24,
      1,
      2160,
    ),
    retentionHours: clampInt(
      'MENTION_ROUTER_QUEUE_RETENTION_HOURS',
      env.MENTION_ROUTER_QUEUE_RETENTION_HOURS,
      168,
      1,
      2160,
    ),
    maxPending: clampInt(
      'MENTION_ROUTER_QUEUE_MAX_PENDING',
      env.MENTION_ROUTER_QUEUE_MAX_PENDING,
      500,
      1,
      5000,
    ),
    maxWaitSeconds: clampInt(
      'MENTION_ROUTER_QUEUE_MAX_WAIT_SECONDS',
      env.MENTION_ROUTER_QUEUE_MAX_WAIT_SECONDS,
      25,
      0,
      60,
    ),
    claimTimeoutSeconds: clampInt(
      'MENTION_ROUTER_QUEUE_CLAIM_TIMEOUT_SECONDS',
      env.MENTION_ROUTER_QUEUE_CLAIM_TIMEOUT_SECONDS,
      600,
      30,
      86_400,
    ),
    callers: parseMentionQueueCallers(env.MENTION_ROUTER_QUEUE_CALLERS),
  };
  const { assistantUsernames, agentAuthors, loopGuard } = parseLoopGuardConfig(env);
  return {
    enabled,
    tokens,
    signingSecret,
    rules,
    ignoreUsernames,
    assistantUsernames,
    agentAuthors,
    loopGuard,
    listener,
    replayWindowSeconds,
    perAuthorPerMinute,
    perChannelPerMinute,
    queue,
  };
}

/** True when `presented` equals one of the configured tokens. Every token is hashed, so a miss does not stop early. */
export function webhookTokenMatches(presented, tokens) {
  if (typeof presented !== 'string' || !presented || !tokens?.length) return false;
  let ok = false;
  for (const token of tokens) if (safeEqual(presented, token)) ok = true;
  return ok;
}

/** HMAC of `${timestamp}.${rawBody}`. Harnesses verify the same string. */
export function mentionSignature({ secret, timestamp, rawBody }) {
  return `sha256=${createHmac('sha256', String(secret)).update(`${timestamp}.${rawBody}`).digest('hex')}`;
}

/** Constant-time check plus a clock skew window. `timestamp` is unix seconds. */
export function verifyMentionSignature({
  secret,
  timestamp,
  rawBody,
  signature,
  now = () => Date.now(),
  skewSeconds = SKEW_SECONDS,
}) {
  const ts = Number(timestamp);
  if (
    !Number.isFinite(ts) ||
    !secret ||
    typeof signature !== 'string' ||
    typeof rawBody !== 'string'
  )
    return false;
  if (Math.abs(now() / 1000 - ts) > skewSeconds) return false;
  return safeEqual(
    mentionSignature({ secret, timestamp: String(Math.trunc(ts)), rawBody }),
    signature,
  );
}

/** First rule whose channel, @mention, and author allowlist all match. An empty channel matches every channel. */
export function matchMentionRule(rules, event) {
  const author = String(event.userName || '').toLowerCase();
  const channelName = String(event.channelName || '').toLowerCase();
  const channelId = String(event.channelId || '').toLowerCase();
  for (const rule of rules || []) {
    if (rule.channel && rule.channel !== channelName && rule.channel !== channelId) continue;
    if (!messageMentionsUsername(event.text, rule.mention)) continue;
    if (rule.authors.length && !rule.authors.includes(author)) continue;
    return rule;
  }
  return null;
}

function boolProp(props, key) {
  const v = props?.[key];
  return v === true || v === 'true';
}

/** Normalize a Mattermost outgoing-webhook JSON body. Token is not copied. */
export function normalizeMentionEvent(body) {
  const postId = String(body?.post_id || body?.postId || '');
  const channelId = String(body?.channel_id || body?.channelId || '');
  const userId = String(body?.user_id || body?.userId || '');
  const userName = String(body?.user_name || body?.userName || '')
    .replace(/^@/, '')
    .toLowerCase();
  const text =
    typeof body?.text === 'string'
      ? body.text
      : typeof body?.message === 'string'
        ? body.message
        : '';
  if (!ID_RE.test(postId)) return { error: 'post_id is missing' };
  if (!ID_RE.test(channelId)) return { error: 'channel_id is missing' };
  if (!ID_RE.test(userId)) return { error: 'user_id is missing' };
  if (!USER_RE.test(userName)) return { error: 'user_name is missing' };
  const rootRaw = body?.root_id || body?.rootId || '';
  const rootId = rootRaw && ID_RE.test(String(rootRaw)) ? String(rootRaw) : '';
  return {
    postId,
    channelId,
    channelName: String(body?.channel_name || body?.channelName || '').toLowerCase(),
    teamId: String(body?.team_id || body?.teamId || '').slice(0, 32),
    userId,
    userName,
    text: text.slice(0, 16_000),
    createdAt: Number(body?.timestamp || body?.create_at || 0) || null,
    rootId,
    rootResolved: Boolean(rootId),
    fromBot: false,
  };
}

function slidingFresh(bucket, key, windowMs, now) {
  const t = now();
  const fresh = (bucket.get(key) || []).filter((ts) => t - ts < windowMs);
  bucket.set(key, fresh);
  return fresh;
}

// biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
function eventCaps(event) {
  const caps =
    event?.caps && typeof event.caps === 'object' && !Array.isArray(event.caps) ? event.caps : {};
  const cardId = typeof caps.cardId === 'string' && caps.cardId ? caps.cardId : null;
  const reason = caps.reason === 'REPORT' || caps.reason === 'stale' ? caps.reason : null;
  return { cardId, reason };
}

/** Signed body for one harness POST. Routines and assistant card wakes are axle.work.v1; mentions stay axle.mention.v1. */
export function mentionDeliveryPayload(event, rule, deliveryId) {
  return payloadOf(event, rule, deliveryId);
}

function payloadOf(event, rule, deliveryId) {
  if (event.kind === 'turn') {
    return {
      schema: WORK_SCHEMA,
      deliveryId,
      kind: 'turn',
      rule: rule.name,
      postId: event.postId,
      turnId: event.id,
      door: event.door,
    };
  }
  if (event.kind === 'routine') {
    return {
      schema: WORK_SCHEMA,
      deliveryId,
      kind: 'routine',
      rule: rule.name,
      postId: event.postId,
      routine: event.routine,
      runId: event.runId,
      slot: event.slot,
      caps: event.caps || null,
    };
  }
  if (event.kind === 'event') {
    const fields = eventFields(event);
    return {
      schema: WORK_SCHEMA,
      deliveryId,
      kind: 'event',
      ...fields,
      postId: event.postId,
      rootId: event.rootId || null,
      channelId: event.channelId || null,
      channelName: event.channelName || '',
    };
  }
  if (event.kind === 'issue.watch' || event.kind === 'plan.finished') {
    return {
      schema: WORK_SCHEMA,
      deliveryId,
      rule: rule.name,
      postId: event.postId,
      rootId: event.rootId || null,
      channelId: event.channelId || null,
      channelName: event.channelName || '',
      ...workFields(event),
    };
  }
  const requestId = rowRequestId(event);
  if (rule?.payload === 'ids') {
    return {
      schema: MENTION_V2_SCHEMA,
      deliveryId,
      rule: rule.name,
      provider: event.provider || 'mattermost',
      postId: event.postId,
      rootId: event.rootId || event.postId,
      channelId: event.channelId,
      teamId: event.teamId || null,
      authorSubjectHash: event.authorSubjectHash || null,
      kind: 'mention',
      ...(requestId ? { requestId } : {}),
    };
  }
  const text = event.text.length > MAX_TEXT ? event.text.slice(0, MAX_TEXT) : event.text;
  return {
    schema: MENTION_SCHEMA,
    deliveryId,
    rule: rule.name,
    mention: rule.mention,
    postId: event.postId,
    rootId: event.rootId || event.postId,
    channelId: event.channelId,
    channelName: event.channelName,
    teamId: event.teamId || null,
    userId: event.userId,
    userName: event.userName,
    text,
    textTruncated: event.text.length > MAX_TEXT,
    createdAt: event.createdAt,
    rootResolved: Boolean(event.rootResolved),
    ...(requestId ? { requestId } : {}),
  };
}

/**
 * @param {object} opts
 * @param {ReturnType<typeof parseMentionRouterConfig>} opts.config
 * @param {{ append: Function }} opts.audit
 * @param {string} [opts.hubSlug]
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {{ url?: string, token?: string }} [opts.mattermost]
 * @param {(input: object) => Promise<object>} [opts.wakePersona]
 * @param {{ enqueue: Function, markWebhook: Function }} [opts.queue]
 * @param {MentionLoopGuard} [opts.loopGuard]
 * @param {() => number} [opts.now]
 */
export function createMentionHook({
  config,
  queueConfig = config,
  audit,
  hubSlug = 'hub',
  fetchImpl = fetch,
  mattermost = {},
  wakePersona = null,
  queue = null,
  loopGuard = null,
  chatIdentities = null,
  rateLimiter = null,
  assistantSettings = null,
  plans = null,
  deploymentId = '',
  now = Date.now,
}) {
  const seen = new Map();
  const authorHits = new Map();
  const channelHits = new Map();
  const guard = loopGuard || new MentionLoopGuard({ config, fetchImpl });
  const assistants = new Set(config?.assistantUsernames || []);
  const agentAuthors = new Set(config?.agentAuthors || []);
  let selfUser = null;

  async function ownUser() {
    if (selfUser !== null) return selfUser;
    if (!mattermost?.url || !mattermost?.token) {
      selfUser = { id: '', username: '' };
      return selfUser;
    }
    const me = await mattermostCall({
      url: mattermost.url,
      token: mattermost.token,
      method: 'GET',
      path: '/users/me',
      fetchImpl,
    });
    if (!me.ok || !me.body?.id) return { id: '', username: '' };
    selfUser = { id: String(me.body.id), username: String(me.body.username || '').toLowerCase() };
    return selfUser;
  }

  async function enrich(event) {
    if (!mattermost?.url || !mattermost?.token) return event;
    const post = await mattermostCall({
      url: mattermost.url,
      token: mattermost.token,
      method: 'GET',
      path: `/posts/${encodeURIComponent(event.postId)}`,
      fetchImpl,
    });
    const user = await mattermostCall({
      url: mattermost.url,
      token: mattermost.token,
      method: 'GET',
      path: `/users/${encodeURIComponent(event.userId)}`,
      fetchImpl,
    });
    const props =
      post.ok && post.body?.props && typeof post.body.props === 'object' ? post.body.props : {};
    const rootRaw = post.ok ? String(post.body?.root_id || '') : '';
    const rootId = ID_RE.test(rootRaw) ? rootRaw : '';
    const fromWebhook = boolProp(props, 'from_webhook');
    const fromBot = boolProp(props, 'from_bot') || fromWebhook || user.body?.is_bot === true;
    return {
      ...event,
      rootId: rootId || (post.ok ? '' : event.rootId),
      rootResolved: Boolean(post.ok),
      fromBot: Boolean(fromBot),
      fromWebhook: Boolean(fromWebhook),
      userName:
        user.ok && USER_RE.test(String(user.body?.username || '').toLowerCase())
          ? String(user.body.username).toLowerCase()
          : event.userName,
    };
  }

  /** One rate-limit note per thread/hour window when durable rate limiting triggers (PRD 9.5). */
  async function postRateLimitNote(event, rule, scope, limit) {
    if (!mattermost?.url || !mattermost?.token || !rateLimiter) return null;
    const rootId = event.rootId || event.postId;
    const noteBudget = await rateLimiter.consume({
      scope: 'mention:rate_note',
      key: `${rule.name}:${rootId}`,
      limit: 1,
    });
    if (!noteBudget.allowed) return null;
    const posted = await mattermostCall({
      url: mattermost.url,
      token: mattermost.token,
      method: 'POST',
      path: '/posts',
      body: {
        channel_id: event.channelId,
        root_id: rootId,
        message: `Assistant wake rate limit reached (${scope}, limit ${limit}/hour). Pausing further wakes in this window.`,
        props: { from_axle: true },
      },
      fetchImpl,
    });
    return posted.ok && posted.body?.id ? String(posted.body.id) : null;
  }

  /** One reply in the thread as the control-api bot. Returns the note post id, or null. */
  async function postGuardNote(event, verdict, targets) {
    if (!mattermost?.url || !mattermost?.token) return null;
    const message = loopGuardNote({
      reason: verdict.reason,
      exchanges: verdict.exchanges,
      max: verdict.max,
      targets,
      author: event.userName,
    });
    const posted = await mattermostCall({
      url: mattermost.url,
      token: mattermost.token,
      method: 'POST',
      path: '/posts',
      body: {
        channel_id: event.channelId,
        root_id: event.rootId || event.postId,
        message,
        props: { from_axle: true, [LOOP_GUARD_PROP]: true },
      },
      fetchImpl,
    });
    return posted.ok ? String(posted.body?.id || '') || null : null;
  }

  const scheduleDelivery = createWebhookDeliveryLane();

  function deliveryTarget(route, event) {
    const work =
      event?.kind === 'routine' ||
      event?.kind === 'event' ||
      event?.kind === 'turn' ||
      event?.kind === 'issue.watch' ||
      event?.kind === 'plan.finished';
    if (work && route?.workUrl) {
      return {
        url: route.workUrl,
        authHeader: route.workAuthHeader || route.authHeader,
        secret: route.workSecret || config.signingSecret,
      };
    }
    return { url: route?.url, authHeader: route?.authHeader, secret: config.signingSecret };
  }

  async function postHarnessNow(rule, route, event) {
    const target = deliveryTarget(route, event);
    const deliveryId = randomUUID();
    const payload = payloadOf(event, rule, deliveryId);
    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.trunc(now() / 1000));
    const signature = mentionSignature({ secret: target.secret, timestamp, rawBody });
    const headers = {
      'content-type': 'application/json',
      'user-agent': 'axle-mention-router',
      'x-axle-signature': signature,
      'x-axle-timestamp': timestamp,
      'x-axle-delivery': deliveryId,
    };
    if (target.authHeader?.name && target.authHeader?.value)
      headers[target.authHeader.name] = target.authHeader.value;
    const res = await fetchImpl(target.url, {
      method: 'POST',
      headers,
      body: rawBody,
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const err = new Error(`harness webhook status ${res.status}`);
      err.deliveryId = deliveryId;
      throw err;
    }
    return { deliveryId, rootId: payload.rootId };
  }

  function postHarness(rule, route, event) {
    const work =
      event?.kind === 'routine' ||
      event?.kind === 'event' ||
      event?.kind === 'issue.watch' ||
      event?.kind === 'plan.finished';
    return scheduleDelivery(work ? 1 : 0, () => postHarnessNow(rule, route, event));
  }

  function authHeaderValues() {
    const values = [];
    const add = (route) => {
      if (typeof route?.authHeader?.value === 'string') values.push(route.authHeader.value);
      if (typeof route?.workAuthHeader?.value === 'string') values.push(route.workAuthHeader.value);
      if (typeof route?.workSecret === 'string') values.push(route.workSecret);
    };
    for (const rule of queueConfig.rules || []) {
      for (const route of routesOf(rule)) add(route);
      for (const responder of rule.responders || []) add(responder.route);
    }
    return values;
  }

  async function enqueueResponder(rule, event) {
    if (!queue || typeof queue.enqueue !== 'function')
      throw new Error('mention queue is not configured');
    const idsOnly = rule?.payload === 'ids';
    const text = idsOnly
      ? ''
      : event.text.length > MAX_TEXT
        ? event.text.slice(0, MAX_TEXT)
        : event.text;
    return queue.enqueue({
      id: randomUUID(),
      postId: event.postId,
      rule: rule.name,
      mention: rule.mention,
      rootId: event.rootId || event.postId,
      channelId: event.channelId,
      channelName: idsOnly ? '' : event.channelName || '',
      teamId: event.teamId || null,
      userId: event.userId,
      userName: idsOnly ? '' : event.userName,
      text,
      textTruncated: idsOnly ? false : event.text.length > MAX_TEXT,
      createdAt: event.createdAt,
      rootResolved: Boolean(event.rootResolved),
      mode: 'responders',
    });
  }

  async function deliverWebhookResponder(rule, responder, event, results, secrets) {
    try {
      const dispatch = await postHarness(rule, responder.route, event);
      if (queue?.markAttempt) await queue.markAttempt(event.postId, responder.name, 'delivered');
      results.push({
        type: 'webhook',
        ok: true,
        deliveryId: dispatch.deliveryId,
        responder: responder.name,
      });
      return true;
    } catch (err) {
      if (queue?.markAttempt) await queue.markAttempt(event.postId, responder.name, 'missed');
      results.push({
        type: 'webhook',
        ok: false,
        deliveryId: err.deliveryId || null,
        responder: responder.name,
        error: scrubSecrets(err.message || 'dispatch failed', secrets).slice(0, 300),
      });
      return false;
    }
  }

  async function auditEscalation(rule, event, responder, reason) {
    if (!responder || responder.name === rule.responders[0]?.name || !queue?.noteEscalation) return;
    const changed = await queue.noteEscalation(event.postId, responder.name);
    if (!changed?.changed) return;
    await audit.append({
      slug: hubSlug,
      event: 'mention.escalated',
      actor: 'mattermost',
      subject: event.postId,
      data: { postId: event.postId, rule: rule.name, responder: responder.name, reason },
    });
  }

  async function dispatchResponderRule(rule, event, results, secrets) {
    let queued;
    try {
      queued = await enqueueResponder(rule, event);
    } catch (err) {
      results.push({
        type: 'queue',
        ok: false,
        error: scrubSecrets(err.message || 'queue failed', secrets).slice(0, 300),
      });
      return 'dispatch_failed';
    }
    if (!queued.inserted && queued.status !== 'full') {
      results.push({ type: 'queue', ok: false, duplicate: true, status: queued.status });
      return 'duplicate';
    }
    if (queued.status === 'full') {
      results.push({ type: 'queue', ok: false, error: 'queue full' });
      return 'dispatch_failed';
    }
    results.push({ type: 'queue', ok: true, id: queued.id });
    const health = queue.healthMap ? await queue.healthMap() : {};
    for (let guard = 0; guard < 8; guard += 1) {
      const row = queue.get ? await queue.get(event.postId) : null;
      if (!row) break;
      const action = nextResponderAction(rule, responderRow(rule, row), health, now());
      if (action.action === 'webhook') {
        const ok = await deliverWebhookResponder(rule, action.responder, event, results, secrets);
        if (ok) break;
        continue;
      }
      if (action.action === 'queue') {
        const missed = Object.values(row.attempts || {}).includes('missed');
        await auditEscalation(rule, event, action.responder, missed ? 'webhook_miss' : 'eligible');
      }
      break;
    }
    return results.some((item) => item.ok) ? 'routed' : 'dispatch_failed';
  }

  const handle = async function handle({ body, intake = 'webhook' }) {
    const source = intake === 'listener' ? 'listener' : 'webhook';
    if (!config?.enabled || !config.tokens?.length)
      throw new HttpError(503, 'mattermost mention router is not configured');
    const presented = typeof body?.token === 'string' ? body.token : '';
    if (!webhookTokenMatches(presented, config.tokens))
      throw new HttpError(401, 'invalid webhook token');

    const normalized = normalizeMentionEvent(body);
    if (normalized.error) throw new HttpError(400, normalized.error);
    const secrets = [
      ...config.tokens,
      config.signingSecret,
      mattermost?.token,
      ...authHeaderValues(),
    ].filter((s) => typeof s === 'string' && s.length >= 8);

    const t = now();
    if (seen.size > 2000) for (const [k, exp] of seen) if (exp <= t) seen.delete(k);
    const duplicate = (seen.get(normalized.postId) || 0) > t;
    seen.set(normalized.postId, t + config.replayWindowSeconds * 1000);

    let event = normalized;
    let outcome = 'nomatch';
    let rule = null;
    let detail = {};
    let guardNote = null;
    let dropNotAdmin = null;
    let rateLimited = null;
    try {
      if (!duplicate) event = await enrich(normalized);
      const self = await ownUser();
      const routerBot = Boolean(
        (self.username && event.userName === self.username) ||
          (self.id && event.userId === self.id),
      );
      // AX3 (PRD hub-admin-assistant-kit 9.4, A1): check requireHubAdmin rules first so bots,
      // webhooks, ignoreUsernames, agentAuthors, and unenrolled users all produce zero rows and
      // exactly one ids-only `mention.dropped_not_admin` audit event.
      const hardenedMatch =
        !duplicate && event.text.trim()
          ? (config.rules || []).find((item) => {
              if (!item.requireHubAdmin) return false;
              const channelName = String(event.channelName || '').toLowerCase();
              const channelId = String(event.channelId || '').toLowerCase();
              if (item.channel && item.channel !== channelName && item.channel !== channelId) {
                return false;
              }
              return messageMentionsUsername(event.text, item.mention);
            })
          : null;
      if (hardenedMatch) {
        rule = hardenedMatch;
        const dropReason = routerBot
          ? 'router_bot'
          : event.fromWebhook
            ? 'from_webhook'
            : event.fromBot
              ? 'bot_user'
              : config.ignoreUsernames.includes(event.userName)
                ? 'ignored_username'
                : agentAuthors.has(event.userName)
                  ? 'agent_author'
                  : assistants.has(event.userName)
                    ? 'assistant_author'
                    : null;
        if (dropReason) {
          outcome = 'dropped_not_admin';
          dropNotAdmin = { reason: dropReason, rule: rule.name };
        } else if (!chatIdentities) {
          outcome = 'dropped_not_admin';
          dropNotAdmin = { reason: 'directory_unavailable', rule: rule.name };
        } else {
          const authz = await chatIdentities.resolveHubAdminAuthor({
            provider: 'mattermost',
            providerUserId: event.userId,
            autoEnrollMattermost: true,
          });
          if (!authz.ok) {
            outcome = 'dropped_not_admin';
            dropNotAdmin = { reason: authz.reason || 'not_hub_admin', rule: rule.name };
          } else {
            event = {
              ...event,
              provider: 'mattermost',
              keycloakSubject: authz.keycloakSubject,
              authorSubjectHash: createHash('sha256')
                .update(authz.keycloakSubject)
                .digest('hex')
                .slice(0, 32),
            };
            const planned = routesOf(rule);
            if (planned.length === 1 && planned[0].type === 'ignore') {
              outcome = 'ignore';
            } else {
              let limited = null;
              if (rule.rateLimit && rateLimiter) {
                const rootId = event.rootId || event.postId;
                if (rule.rateLimit.perThreadPerHour) {
                  const res = await rateLimiter.consume({
                    scope: 'mention:thread',
                    key: `${rule.name}:${rootId}`,
                    limit: rule.rateLimit.perThreadPerHour,
                  });
                  if (!res.allowed) {
                    limited = {
                      scope: 'mention:thread',
                      limit: rule.rateLimit.perThreadPerHour,
                    };
                  }
                }
                if (!limited && rule.rateLimit.perAuthorPerHour) {
                  const res = await rateLimiter.consume({
                    scope: 'mention:author',
                    key: `${rule.name}:${authz.keycloakSubject}`,
                    limit: rule.rateLimit.perAuthorPerHour,
                  });
                  if (!res.allowed) {
                    limited = {
                      scope: 'mention:author',
                      limit: rule.rateLimit.perAuthorPerHour,
                    };
                  }
                }
              }
              if (limited) {
                outcome = 'rate_limited';
                rateLimited = limited;
              } else {
                const authors = slidingFresh(authorHits, event.userName, 60_000, now);
                const channels = slidingFresh(channelHits, event.channelId, 60_000, now);
                if (
                  authors.length >= config.perAuthorPerMinute ||
                  channels.length >= config.perChannelPerMinute
                ) {
                  outcome = 'rate_limited';
                  rateLimited = { scope: 'mention:minute', limit: config.perAuthorPerMinute };
                } else {
                  authors.push(now());
                  channels.push(now());
                  if (plans?.handleApproval && parsePlanCommand(event.text)) {
                    const approval = await plans.handleApproval({
                      provider: 'mattermost',
                      messageId: event.postId,
                      threadRef: `mattermost:${event.rootId || event.postId}`,
                      authorProviderUserId: event.userId,
                      text: event.text,
                      postedAt: event.createdAt || new Date(now()).toISOString(),
                    });
                    if (approval?.handled) {
                      outcome = approval.ok ? 'plan_approved' : 'plan_refused';
                      detail = {
                        handledBy: 'plans',
                        ok: Boolean(approval.ok),
                        reason: approval.reason || null,
                        planId: approval.plan?.id || null,
                      };
                      if (approval.ok && typeof plans.drainOutbox === 'function') {
                        setImmediate(() => {
                          plans.drainOutbox().catch((err) => {
                            log.warn('mattermost approval outbox drain failed', {
                              postId: event.postId,
                              error: err.message,
                            });
                          });
                        });
                      }
                    } else {
                      outcome = 'routed';
                    }
                  } else {
                    outcome = 'routed';
                  }
                }
              }
            }
          }
        }
      } else {
        // Legacy path (requireHubAdmin not set): preserves 100% existing behavior.
        // The assistant acts for the hub admin: an ignore-list entry or a bot flag
        // does not drop it. A configured agent author may wake an assistant rule only.
        const assistantAuthor = !routerBot && assistants.has(event.userName);
        const listedOrBot = config.ignoreUsernames.includes(event.userName) || event.fromBot;
        const agentAuthor =
          !routerBot && !assistantAuthor && listedOrBot && agentAuthors.has(event.userName);
        const ignoredAuthor = routerBot || (listedOrBot && !assistantAuthor && !agentAuthor);
        const candidates = (config.rules || []).filter(
          (item) =>
            !item.requireHubAdmin &&
            item.mention !== event.userName &&
            (!agentAuthor || assistants.has(item.mention)),
        );
        if (duplicate) outcome = 'duplicate';
        else if (ignoredAuthor) outcome = 'loop';
        else if (!event.text.trim()) outcome = 'empty';
        else {
          rule = matchMentionRule(candidates, event);
          const planned = routesOf(rule);
          let guarded = false;
          if (
            rule &&
            (assistantAuthor || agentAuthor) &&
            !(planned.length === 1 && planned[0].type === 'ignore')
          ) {
            const verdict = await guard.check({
              url: mattermost?.url,
              token: mattermost?.token,
              rootId: event.rootId || event.postId,
              postId: event.postId,
              author: event.userName,
              text: event.text,
              selfUserId: self.id,
            });
            detail.loopGuard = verdict.unavailable ? 'unavailable' : verdict.reason || 'ok';
            if (!verdict.unavailable) detail.exchanges = verdict.exchanges;
            if (verdict.unavailable)
              log.warn('mention loop guard could not read the thread; routing', {
                postId: event.postId,
                rule: rule.name,
              });
            if (verdict.tripped) {
              guarded = true;
              guardNote = { verdict, targets: [rule.mention] };
            }
          }
          if (!rule) {
            const selfOnly = (config.rules || []).some(
              (item) =>
                item.mention === event.userName &&
                messageMentionsUsername(event.text, item.mention),
            );
            outcome = selfOnly ? 'self' : agentAuthor ? 'loop' : 'nomatch';
          } else if (planned.length === 1 && planned[0].type === 'ignore') outcome = 'ignore';
          else if (guarded) outcome = 'loop_guard';
          else {
            const authors = slidingFresh(authorHits, event.userName, 60_000, now);
            const channels = slidingFresh(channelHits, event.channelId, 60_000, now);
            if (
              authors.length >= config.perAuthorPerMinute ||
              channels.length >= config.perChannelPerMinute
            )
              outcome = 'rate_limited';
            else {
              authors.push(now());
              channels.push(now());
              outcome = 'routed';
            }
          }
        }
      }
    } catch (err) {
      outcome = 'dispatch_failed';
      detail = { error: scrubSecrets(err.message || 'enrich failed', secrets).slice(0, 200) };
      log.warn('mention enrich failed', { postId: normalized.postId, error: detail.error });
    }

    const auditData = {
      postId: event.postId,
      rootId: event.rootResolved ? event.rootId || event.postId : null,
      rootResolved: Boolean(event.rootResolved),
      channelId: event.channelId,
      channelName: event.channelName || null,
      userId: event.userId,
      userName: rule?.payload === 'ids' ? null : event.userName,
      rule: rule?.name || null,
      route: rule ? routeLabel(rule) : null,
      mention: rule?.mention || null,
      outcome,
      intake: source,
      duplicate,
      fromBot: Boolean(event.fromBot),
      textBytes: event.text.length,
      ...detail,
    };
    const intakeOutcome = outcome;

    if (outcome === 'dropped_not_admin' && dropNotAdmin) {
      await audit.append({
        slug: hubSlug,
        event: 'mention.dropped_not_admin',
        actor: 'mattermost',
        subject: event.postId,
        data: {
          postId: event.postId,
          rootId: event.rootId || event.postId,
          channelId: event.channelId,
          userId: event.userId,
          rule: dropNotAdmin.rule,
          reason: dropNotAdmin.reason,
          intake: source,
        },
      });
    }

    if (outcome === 'rate_limited' && rateLimited && rule) {
      let notePostId = null;
      try {
        notePostId = await postRateLimitNote(event, rule, rateLimited.scope, rateLimited.limit);
      } catch (err) {
        log.warn('mention rate limit note failed', {
          postId: event.postId,
          error: scrubSecrets(err.message || 'rate note failed', secrets).slice(0, 200),
        });
      }
      await audit.append({
        slug: hubSlug,
        event: 'mention.rate_limited',
        actor: 'mattermost',
        subject: event.postId,
        data: {
          postId: event.postId,
          rootId: event.rootId || event.postId,
          channelId: event.channelId,
          rule: rule.name,
          scope: rateLimited.scope,
          limit: rateLimited.limit,
          notePostId,
          intake: source,
        },
      });
    }

    if (outcome === 'loop_guard' && guardNote) {
      const { verdict, targets } = guardNote;
      let notePostId = null;
      if (!verdict.noted) {
        try {
          notePostId = await postGuardNote(event, verdict, targets);
        } catch (err) {
          log.warn('mention loop guard note failed', {
            postId: event.postId,
            error: scrubSecrets(err.message || 'note failed', secrets).slice(0, 200),
          });
        }
      }
      auditData.notePostId = notePostId;
      await audit.append({
        slug: hubSlug,
        event: 'mention.loop_guarded',
        actor: 'mattermost',
        subject: event.postId,
        data: {
          direction: 'inbound',
          postId: event.postId,
          rootId: event.rootId || event.postId,
          channelId: event.channelId,
          channelName: event.channelName || null,
          userName: event.userName,
          rule: rule?.name || null,
          targets,
          reason: verdict.reason,
          exchanges: verdict.exchanges,
          max: verdict.max,
          notePostId,
          alreadyNoted: Boolean(verdict.noted),
        },
      });
      log.info('mention loop guard tripped', {
        postId: event.postId,
        rootId: event.rootId || event.postId,
        author: event.userName,
        rule: rule?.name || null,
        reason: verdict.reason,
        exchanges: verdict.exchanges,
        max: verdict.max,
      });
    }

    const results = [];
    if (outcome === 'routed' && rule?.responders?.length) {
      outcome = await dispatchResponderRule(rule, event, results, secrets);
    } else if (outcome === 'routed' && rule) {
      const planned = routesOf(rule);
      const queueRoute = planned.find((route) => route.type === 'queue');
      let queuePostId = null;
      if (queueRoute) {
        try {
          if (!queue || typeof queue.enqueue !== 'function')
            throw new Error('mention queue is not configured');
          const idsOnly = rule.payload === 'ids';
          const text = idsOnly
            ? ''
            : event.text.length > MAX_TEXT
              ? event.text.slice(0, MAX_TEXT)
              : event.text;
          const queued = await queue.enqueue({
            id: randomUUID(),
            postId: event.postId,
            rule: rule.name,
            mention: rule.mention,
            rootId: event.rootId || event.postId,
            channelId: event.channelId,
            channelName: idsOnly ? '' : event.channelName || '',
            teamId: event.teamId || null,
            userId: event.userId,
            userName: idsOnly ? '' : event.userName,
            text,
            textTruncated: idsOnly ? false : event.text.length > MAX_TEXT,
            createdAt: event.createdAt,
            rootResolved: Boolean(event.rootResolved),
          });
          if (!queued.inserted && queued.status !== 'full') {
            outcome = 'duplicate';
            results.push({ type: 'queue', ok: false, duplicate: true, status: queued.status });
          } else if (queued.status === 'full') {
            results.push({ type: 'queue', ok: false, error: 'queue full' });
          } else {
            queuePostId = event.postId;
            results.push({ type: 'queue', ok: true, id: queued.id });
          }
        } catch (err) {
          results.push({
            type: 'queue',
            ok: false,
            error: scrubSecrets(err.message || 'queue failed', secrets).slice(0, 300),
          });
        }
      }
      if (outcome === 'routed') {
        let webhookOk = 0;
        let webhookFail = 0;
        for (const route of planned) {
          if (route.type === 'queue' || route.type === 'ignore') continue;
          try {
            if (route.type === 'persona') {
              if (!event.rootResolved) throw new Error('thread root could not be read');
              if (typeof wakePersona !== 'function')
                throw new Error('persona turn is not configured');
              const dispatch = await wakePersona({
                persona: route.persona,
                slug: route.slug,
                message: event.text,
                channelName: event.channelName,
                author: event.userName,
                threadId: event.rootId || event.postId,
                channelId: event.channelId,
                postId: event.postId,
                rule: rule.name,
              });
              results.push({
                type: 'persona',
                ok: true,
                persona: route.persona,
                conversationId: dispatch?.conversationId || null,
                directiveId: dispatch?.directiveId || null,
              });
            } else if (route.type === 'webhook') {
              const dispatch = await postHarness(rule, route, event);
              webhookOk += 1;
              results.push({ type: 'webhook', ok: true, deliveryId: dispatch.deliveryId });
            }
          } catch (err) {
            if (route.type === 'webhook') webhookFail += 1;
            const deliveryId = err.deliveryId || null;
            results.push({
              type: route.type,
              ok: false,
              deliveryId,
              error: scrubSecrets(err.message || 'dispatch failed', secrets).slice(0, 300),
            });
          }
        }
        if (queuePostId && queue?.markWebhook) {
          try {
            if (
              webhookFail > 0 ||
              (planned.some((route) => route.type === 'webhook') &&
                webhookOk === 0 &&
                webhookFail === 0)
            ) {
              await queue.markWebhook(queuePostId, 'missed');
            } else if (webhookOk > 0 && webhookFail === 0) {
              await queue.markWebhook(queuePostId, 'delivered');
            }
          } catch (err) {
            log.warn('mention queue webhook mark failed', {
              postId: event.postId,
              error: scrubSecrets(err.message || 'mark failed', secrets).slice(0, 200),
            });
          }
        }
      }
      const failed = results.filter((item) => !item.ok && !item.duplicate);
      const succeeded = results.filter((item) => item.ok);
      if (outcome === 'routed' && !succeeded.length) outcome = 'dispatch_failed';
      const webhookHit = results.find((item) => item.type === 'webhook' && item.ok);
      const personaHit = results.find((item) => item.type === 'persona' && item.ok);
      const summary = {
        postId: event.postId,
        rule: rule.name,
        route: routeLabel(rule),
        persona: personaHit?.persona || null,
        rootId: event.rootId || event.postId,
        conversationId: personaHit?.conversationId || null,
        directiveId: personaHit?.directiveId || null,
        deliveryId: webhookHit?.deliveryId || null,
        routes: results.map((item) => ({
          type: item.type,
          ok: Boolean(item.ok),
          deliveryId: item.deliveryId || null,
          conversationId: item.conversationId || null,
          directiveId: item.directiveId || null,
          persona: item.persona || null,
          duplicate: item.duplicate || false,
          ...(item.error ? { error: item.error } : {}),
        })),
        ...(failed[0]?.error ? { error: failed[0].error } : {}),
      };
      if (succeeded.length) {
        await audit.append({
          slug: hubSlug,
          event: 'mention.routed',
          actor: 'mattermost',
          subject: event.postId,
          data: summary,
        });
      }
      if (failed.length) {
        await audit.append({
          slug: hubSlug,
          event: 'mention.dispatch_failed',
          actor: 'mattermost',
          subject: event.postId,
          data: summary,
        });
        log.warn('mention dispatch failed', {
          postId: event.postId,
          rule: rule.name,
          failed: failed.length,
        });
      }
    }

    if (outcome === 'dispatch_failed') auditData.outcome = intakeOutcome;
    else auditData.outcome = outcome;
    auditData.duplicate = duplicate || outcome === 'duplicate';
    const rec = await audit.append({
      slug: hubSlug,
      event: 'mention.received',
      actor: 'mattermost',
      subject: event.postId,
      data: auditData,
    });
    log.info('mattermost mention', {
      postId: event.postId,
      channel: event.channelName || event.channelId,
      user: event.userName,
      outcome: auditData.outcome,
      rule: rule?.name || null,
    });

    const label = rule ? routeLabel(rule) : null;
    return {
      status: 202,
      body: {
        accepted: true,
        outcome,
        duplicate: duplicate || outcome === 'duplicate',
        rule: rule?.name || null,
        route: label,
        routes: rule
          ? rule.responders?.length
            ? rule.responders.map((responder) => responder.route.type)
            : routesOf(rule).map((route) => route.type)
          : undefined,
        partial: outcome === 'routed' && results.some((item) => !item.ok) ? true : undefined,
        auditId: rec.id,
        rootId:
          outcome === 'routed' || outcome === 'dispatch_failed'
            ? event.rootId || event.postId
            : undefined,
      },
    };
  };

  function terminalReasonForFailedClaim(row) {
    const cat = row?.lastFailureCategory || '';
    const failureReason = row?.lastFailureReason || '';
    const attempts = row?.attempts && typeof row.attempts === 'object' ? row.attempts : {};
    if (
      cat === 'subprocess_timeout' ||
      cat === 'claim_timeout' ||
      cat === 'max_turn_timeout' ||
      failureReason === 'subprocess_timeout' ||
      failureReason === 'claim_timeout' ||
      failureReason === 'max_turn_timeout' ||
      (!cat && Object.values(attempts).includes('expired'))
    ) {
      return 'claimed_attempt_timeout';
    }
    return 'claimed_responder_failed';
  }

  async function closeTurnUnanswered(row, reason, adapters) {
    if (!queue?.closeUnanswered || row?.kind !== 'turn') return false;
    const notice = unansweredNotice(row.id, reason, {
      lastFailureCategory: row.lastFailureCategory || null,
      lastFailureReason: row.lastFailureReason || null,
    });
    const door = row.door || '';
    const adapter = door && adapters?.has?.(door) ? adapters.get(door) : null;
    let delivery = 'pull';
    let replyPostId = `unanswered:${row.id}`;
    if (typeof adapter?.deliver === 'function') {
      try {
        const sent = await adapter.deliver({
          class: 'terminal',
          row,
          text: notice,
          responder: null,
          system: true,
        });
        delivery = 'push';
        if (sent?.replyPostId || sent?.postId) {
          replyPostId = String(sent.replyPostId || sent.postId);
        }
      } catch (err) {
        log.warn('unanswered turn push delivery failed; storing notice', {
          postId: row.postId,
          error: String(err?.message || err).slice(0, 200),
        });
      }
    }
    const closed = await queue.closeUnanswered(row.postId, {
      notice,
      delivery,
      replyPostId,
      reason,
    });
    if (!closed?.changed) return false;
    const claimedEver = Boolean(
      closed.claimedEver || row.claimedEver || hasPriorClaim(row) || row.responder,
    );
    const lastClaimOwner = closed.lastClaimOwner || row.lastClaimOwner || row.responder || null;
    const lastClaimedAt = closed.lastClaimedAt || row.lastClaimedAt || row.ackedAt || null;
    const lastFailureReason = closed.lastFailureReason || row.lastFailureReason || null;
    const lastFailureCategory = closed.lastFailureCategory || row.lastFailureCategory || null;
    const attemptCount = Number(closed.attemptCount ?? row.attemptCount ?? 0) || 0;
    await audit.append({
      slug: hubSlug,
      event: 'assistant.turn.unanswered',
      actor: 'control-api',
      subject: row.id,
      data: {
        id: row.id,
        turnId: row.id,
        postId: row.postId,
        door: door || null,
        rule: row.rule,
        outcome: 'unanswered',
        reason,
        responder: row.responder || lastClaimOwner || null,
        claimedEver,
        attemptCount,
        lastClaimOwner,
        lastClaimedAt,
        lastFailureReason,
        lastFailureCategory,
      },
    });
    return true;
  }

  handle.sweep = async function sweep() {
    if (!queue?.listForSweep || !queue.markAttempt) return;
    const t = now();
    const timeoutMs = (queueConfig.queue?.claimTimeoutSeconds || 600) * 1000;
    const ctx = turnContextFor(queue);
    const limits = {
      ...DEFAULT_TURN_LIMITS,
      ...ctx?.config?.limits,
      ...queueConfig.limits,
    };
    const maxQueueMs = limits.maxQueueSeconds * 1000;
    const maxTurnMs = limits.maxTurnSeconds * 1000;
    const adapters = ctx?.adapters || configuredAdapters(queueConfig);
    if (queue.releaseUnknownResponders)
      await queue.releaseUnknownResponders(queueConfig.rules || []);
    if (queue.releaseExpired) await queue.releaseExpired({ now: t, claimTimeoutMs: timeoutMs });
    const secrets = [
      ...(config.tokens || []),
      config.signingSecret,
      mattermost?.token,
      ...authHeaderValues(),
    ].filter((s) => typeof s === 'string' && s.length >= 8);
    const rows = orderWebhookDeliveries(await queue.listForSweep({ limit: 100 }));
    const health = queue.healthMap ? await queue.healthMap() : {};
    const seenTurnConversations = new Set();
    for (const row of rows) {
      const rule = (queueConfig.rules || []).find((item) => item.name === row.rule);
      if (row.kind === 'turn') {
        if (row.status === 'handled') continue;
        const convKey = turnConversationKey(row);
        if (row.status === 'acked' || row.status === 'waking') {
          const claimedAtMs = Date.parse(row.caps?.claimedAt || row.ackedAt || '');
          if (Number.isFinite(claimedAtMs) && t - claimedAtMs >= maxTurnMs) {
            await closeTurnUnanswered(row, 'max_turn_timeout', adapters);
          } else if (convKey) {
            seenTurnConversations.add(convKey);
          }
          continue;
        }
        if (row.status === 'pending') {
          const priorClaim = hasPriorClaim(row);
          const queuedAtMs = Date.parse(row.receivedAt || row.createdAt || '');
          if (Number.isFinite(queuedAtMs) && t - queuedAtMs >= maxQueueMs) {
            const reason = priorClaim ? terminalReasonForFailedClaim(row) : 'max_queue_timeout';
            await closeTurnUnanswered(row, reason, adapters);
            continue;
          }
          if (convKey && seenTurnConversations.has(convKey)) continue;
          if (convKey) seenTurnConversations.add(convKey);
          if (row.mode !== 'responders') continue;
          if (!rule?.responders?.length) {
            const reason = priorClaim ? terminalReasonForFailedClaim(row) : 'no_responder';
            await closeTurnUnanswered(row, reason, adapters);
            continue;
          }
          const action = nextResponderAction(rule, responderRow(rule, row), health, t);
          if (action.action === 'none') {
            const reason = priorClaim ? terminalReasonForFailedClaim(row) : 'no_responder';
            await closeTurnUnanswered(row, reason, adapters);
            continue;
          }
          if (action.action !== 'webhook') continue;
          const results = [];
          const ok = await deliverWebhookResponder(rule, action.responder, row, results, secrets);
          if (!ok) {
            const fresh = queue.get ? await queue.get(row.postId) : row;
            const next = nextResponderAction(rule, responderRow(rule, fresh), health, t);
            if (next.action === 'queue')
              await auditEscalation(rule, row, next.responder, 'webhook_miss');
            else if (next.action === 'none') {
              const reason = hasPriorClaim(fresh)
                ? terminalReasonForFailedClaim(fresh)
                : 'no_responder';
              await closeTurnUnanswered(fresh, reason, adapters);
            }
          }
        }
        continue;
      }
      if (
        !rule?.responders ||
        row.mode !== 'responders' ||
        row.status === 'acked' ||
        row.status === 'handled'
      )
        continue;
      if (assistantSettings && isNeedsAdminAutoRow(row)) {
        const depId = String(row.caps?.deploymentId || deploymentId || hubSlug || 'hub');
        const autoEnabled = await assistantSettings.isNeedsAdminAutoEnabled(depId);
        if (!autoEnabled) {
          const held = queue.holdAutoOff
            ? await queue.holdAutoOff(row.postId, {
                actor: 'control-api',
                reason: 'needs_admin_auto_mode_off',
              })
            : { changed: false, previousStatus: row.status };
          if (held?.changed) {
            await audit.append({
              slug: depId,
              event: 'assistant.needs_admin.held_auto_off',
              actor: 'control-api',
              subject: row.postId,
              data: {
                id: row.id,
                postId: row.postId,
                deploymentId: depId,
                sourceKind: row.caps?.sourceKind || null,
                requestId: rowRequestId(row) || null,
                cardId: row.caps?.cardId || null,
                decisionKey: row.caps?.decisionKey || null,
                previousStatus: held.previousStatus || row.status,
                reason: 'needs_admin_auto_mode_off',
              },
            });
          }
          continue;
        }
      }
      const action = nextResponderAction(rule, responderRow(rule, row), health, t);
      if (action.action !== 'webhook') continue;
      const results = [];
      const ok = await deliverWebhookResponder(rule, action.responder, row, results, secrets);
      if (!ok) {
        const fresh = queue.get ? await queue.get(row.postId) : row;
        const next = nextResponderAction(rule, responderRow(rule, fresh), health, t);
        if (next.action === 'queue')
          await auditEscalation(rule, row, next.responder, 'webhook_miss');
      }
    }
  };

  return handle;
}
