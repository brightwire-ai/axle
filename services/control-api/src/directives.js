// `directives` (PRD 12.1, ADR-003 channel 2): typed commands to a spoke
// sidecar. The Control API writes exactly one in-flight directive per tenant
// into the `axle.dev/directive` annotation of ConfigMap axle-directives in the
// tenant namespace; the sidecar executes it, records the result in the
// `axle.dev/directive-result` annotation and POSTs it back. Every transition is
// an audit event carrying requester, reason and ticket.

import { randomUUID } from 'node:crypto';
import { actorOf } from './auth.js';
import { splitList } from './config.js';
import { FASTPATH_RULES } from './fastpath.js';
import {
  GITHUB_EVENT_READ_ONLY_TOOLS,
  GITHUB_EVENT_RUN_TURN_RULE,
} from './github-spoke-routing-contract.js';
import { HttpError } from './http.js';
import { k8sErrorToHttp } from './k8s.js';
import { log } from './log.js';
import {
  AUTH_CODE_TTL_SECONDS,
  auditResult,
  DEFAULT_VERIFICATION_HOSTS,
  isHubAssistantSlug,
  isModelAuthType,
  laneOf,
  MODEL_AUTH_ANNOTATION,
  MODEL_AUTH_LANE,
  MODEL_AUTH_TIMEOUT_SECONDS,
  MODEL_AUTH_TYPES,
  opOf,
  providerOf,
  SERIAL_LANE,
  sanitizeDirective,
  sanitizeModelAuthResult,
  transportOf,
  validateModelAuthParams,
} from './modelauth.js';
import { validateTurnStamp } from './spoke-broker-identity-contract.js';
import { SWEEP_RULES } from './sweep.js';

export const DIRECTIVE_TYPES = Object.freeze([
  'restart',
  'reload-config',
  'run-diagnostic',
  'rotate-tokens',
  'pause',
  'resume',
  // Tenant-side application of an approved request (PRD 12.3): the sidecar
  // merges a patch into one overlay file within the pack's limits.
  'apply-overlay-patch',
  // One bounded agent turn for a board finding (plan C21, PRD 5.6 (2)): the
  // sidecar runs one turn for the card owner through the gateway `agent` RPC
  // under timeout, tool allowlist and budget model lane, never delivering to a
  // chat channel; spend is read back by correlation id.
  'run-turn',
  // Gateway templates F8/F9 / GT07: archive named persona workspaces after backup,
  // then restart. Hub-token / admin scope directives:archive only; never on a
  // routine specialist token. Audit: requester, reason, ticket, personas[], archivePath.
  'archive-personas',
  // Spoke Hub Agent chat turn (hub-admin MCP conversations PRD v0.3 H2/H3, plan HA02): the spoke sidecar posts as
  // the spoke's Hub Agent bot in <team>/<channel> (default <team>/hub), @mentions the persona's bot, and collects
  // that bot's posts until idle or timeout. Hub token only (like run-turn) or the conversations path.
  'chat-turn',
  // Teams hub notice (hub-admin MCP conversations PRD v0.3 H7 / D4, plan HA08): after a hub admin's run-turn on a
  // spoke whose fleet values turn on gateway.channels.msteams.hubNotices, the spoke sidecar posts one short plain-text
  // note as the spoke's own bot (gateway `message.action` send) in that Teams channel. Hub-only: not in app.js
  // DIRECTIVE_SCOPE, so a hub agent, a tenant token and a human cannot issue it; the conversations path does.
  'hub-notice',
  // Axle channel announcement on a Mattermost spoke (HA10 phase 2): the spoke sidecar posts one plain-text message as
  // the spoke's Hub Agent bot (MATTERMOST_HUB_AGENT_TOKEN) in <team>/<channel> (default the Hub Agent team and channel,
  // usually <team>/hub). No agent turn. Hub-only: not in app.js DIRECTIVE_SCOPE; the announcements path issues it.
  'hub-agent-post',
  // Card-first gateway sub-agent (runner card recovery plan, section 4.4). Issued by card
  // dispatch only. validateDirectiveInput refuses a caller-supplied copy so a persona cannot
  // pass an inline task through POST /api/tenants/:slug/directives.
  'run-subagent',
  // Project the spoke specialist registry into the overlay. Issued by Specialists only.
  // validateDirectiveInput refuses a caller-supplied copy.
  'reconcile-specialists',
  // Spoke verification (docs/plan/spoke-verify-turn-plan.md). One turn on the seat's existing channel session,
  // with that session's tool policy, deliver false, no Mattermost post. Not in DIRECTIVE_SCOPE: a hub agent
  // reaches it only through POST /api/tenants/:slug/verify-turns. A raw directive, including the hub token, is refused.
  'verify-turn',
  // Model sign-ins (MS01): subscription OAuth on the tenant gateway. Their own lane (`model-auth`): concurrent
  // with the serial lane above, one in flight per tenant, annotation axle.dev/model-auth-directive, 1200 s timeout.
  // Hub token or a hub-realm hub-admin human only (app.js); never a hub agent or a tenant token.
  ...MODEL_AUTH_TYPES,
]);

// The gateway has no USD cap per run (P0 (d)); these are the bounds that exist.
// RUN_TURN_MAX_TIMEOUT_SECONDS / RUN_TURN_TOOLS_ALLOW / RUN_TURN_MODELS narrow
// them per hub; nothing widens the timeout past one hour or admits a destructive tool.
export const RUN_TURN_DEFAULTS = Object.freeze({
  maxTimeoutSeconds: 600,
  minTimeoutSeconds: 30,
  toolsAllow: Object.freeze([
    'planka_status',
    'planka_list_projects',
    'planka_list_boards',
    'planka_list_cards',
    'planka_get_card',
    'planka_list_lists',
    'planka_list_labels',
    'planka_list_comments',
    'planka_board_summary',
    'planka_search_cards',
    'planka_list_mentions',
    'planka_create_card',
    'planka_update_card',
    'planka_move_card',
    'planka_create_comment',
    'planka_add_label',
    'planka_remove_label',
    'planka_set_due_date',
    'planka_assign_member',
    'planka_add_checklist_item',
    'planka_set_checklist_item',
  ]),
  // Flag-off pin. `litellm/default` is in every gateway's catalog (spoke and hub) and is the proxy's
  // cheap default route; there is no `budget` model on either side. The gateway rejects an unknown
  // provider/model override before the turn starts.
  models: Object.freeze(['litellm/default']),
});
// Sentinel the sidecar understands: omit the gateway `model` override so the turn uses that
// persona's configured chain (xAI grok-4.7, then OpenAI gpt-5.6-sol, then litellm/default).
// The named models stay allowed so an operator can pin one. `litellm/default` is the fallback
// and an explicit pin.
export const RUN_TURN_AGENT_CHAIN_MODEL = 'agent';
// Budget lane only. `max` (litellm/max) is opt-in and is not on this chain.
export const RUN_TURN_AGENT_CHAIN = Object.freeze([
  RUN_TURN_AGENT_CHAIN_MODEL,
  'xai/grok-4.7',
  'openai/gpt-5.6-sol',
  'litellm/default',
]);
const RUN_TURN_AGENT_CHAIN_OFF = new Set(['0', 'false', 'off', 'no']);
const RUN_TURN_HARD_MAX_TIMEOUT = 3600;
const DESTRUCTIVE_TOOL_RE = /delete|destroy|archive_board|purge/i;
// Peer sends (gateway tools.agentToAgent) and subagent spawning are delegation, never bounded-turn
// tools: no allowlist, env or directive can name them, same as a destructive tool.
const PEER_TOOL_RE = /^sessions_(send|spawn)$/;
const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const CARD_RE = /^[A-Za-z0-9._-]{1,80}$/;
const MODEL_RE = /^[A-Za-z0-9._/:-]{1,80}$/;
const CORRELATION_RE = /^sweep:[a-z0-9-]+:[A-Za-z0-9._-]+:\d+$/;
// Ticket resume turns (tickets plan TK02, PRD 3.2 / A.2): ticket:<id>:resume[:<event>].
const TICKET_CORRELATION_RE = /^ticket:[A-Za-z0-9._-]{1,80}:resume(?::[A-Za-z0-9._-]{1,80})?$/;
// Ticket wake rules (TK02, TK21, TK22): issued by the tickets service, never by the sweep or the fast path.
export const TICKET_RUN_TURN_RULES = Object.freeze(['TICKET_RESOLVED', 'TICKET_QUESTION']);
// Review kickback wake (fleet self-improvement P1c): a request_changes review on a runner PR wakes the
// persona that briefed that runner, at most twice per PR (reviews.js wakeAuthorOnKickback).
export const REVIEW_KICKBACK_RULE = 'REVIEW_KICKBACK';
// Hub-admin MCP conversation (HC1). A session on the persona's own gateway, correlated in the
// Control API. Not a sweep, a ticket resume, or a shared session across gateways.
export const CONVERSATION_RUN_TURN_RULE = 'CONVERSATION';
const CONVERSATION_CORRELATION_RE = /^conversation:[A-Za-z0-9._-]{1,80}$/;
// Durable runner terminal notification owner wake (#2309).
export const RUNNER_TERMINAL_RULE = 'RUNNER_TERMINAL';
const RUNNER_TERMINAL_CORRELATION_RE = /^runner-term-[A-Za-z0-9._-]{1,80}$/;

// Opt-in GitHub App event routing to scoped maintenance-spoke personas (#2580).
// Strictly limited to read-only GitHub + Planka read tools; never widens to pack write tools.
export { GITHUB_EVENT_READ_ONLY_TOOLS, GITHUB_EVENT_RUN_TURN_RULE };

const GITHUB_EVENT_CORRELATION_RE = /^ghroute:[A-Za-z0-9._-]{1,80}$/;
const GITHUB_EVENT_READ_ONLY_TOOL_SET = new Set(GITHUB_EVENT_READ_ONLY_TOOLS);
// Optional session override (TK02): a gateway session key inside the persona's own namespace,
// agent:<persona>:<segment>[:<segment>...]; no empty segment, no whitespace, no slash, 200 chars.
// The persona segment must equal params.agent, so a caller can never address another persona;
// the directive goes to one tenant's sidecar, so it can never address another tenant.
export const MAX_SESSION_KEY = 200;
const SESSION_KEY_RE = /^agent:([a-z0-9][a-z0-9-]{0,40})(?::[A-Za-z0-9._@+-]{1,120}){1,8}$/;

/**
 * Validate an optional run-turn session key for `agent`. Returns the key, or throws a 400 naming
 * the rule it broke. Shared shape with the sidecar handler (services/sidecar/src/handlers.js).
 */
export function validateRunTurnSessionKey(raw, agent) {
  if (typeof raw !== 'string') throw new HttpError(400, 'params.sessionKey must be a string');
  const key = raw.trim();
  const m = key.length <= MAX_SESSION_KEY ? SESSION_KEY_RE.exec(key) : null;
  if (!m)
    throw new HttpError(
      400,
      `params.sessionKey must look like agent:<persona>:<rest> (letters, digits, . _ @ + -, colon-separated, max ${MAX_SESSION_KEY} chars)`,
    );
  if (m[1] !== agent)
    throw new HttpError(
      400,
      `params.sessionKey belongs to persona ${m[1]}, not params.agent ${agent}`,
    );
  return key;
}
export const MAX_RUN_TURN_MESSAGE = 8000;

/**
 * Card and sweep turns follow the persona's configured chain unless RUN_TURN_AGENT_CHAIN is
 * 0, false, off, or no. Unset is on. RUN_TURN_MODELS, when set, still replaces the list.
 */
export function runTurnAgentChainEnabled(env = process.env) {
  const raw = String(env.RUN_TURN_AGENT_CHAIN ?? '')
    .trim()
    .toLowerCase();
  if (!raw) return true;
  return !RUN_TURN_AGENT_CHAIN_OFF.has(raw);
}

export function runTurnLimits(env = process.env) {
  const max = Math.min(
    RUN_TURN_HARD_MAX_TIMEOUT,
    Math.max(
      RUN_TURN_DEFAULTS.minTimeoutSeconds,
      Number.parseInt(env.RUN_TURN_MAX_TIMEOUT_SECONDS || '', 10) ||
        RUN_TURN_DEFAULTS.maxTimeoutSeconds,
    ),
  );
  const toolsAllow = splitList(env.RUN_TURN_TOOLS_ALLOW || '');
  for (const t of toolsAllow)
    if (DESTRUCTIVE_TOOL_RE.test(t) || PEER_TOOL_RE.test(t))
      throw new Error(
        `RUN_TURN_TOOLS_ALLOW: ${t} is a destructive or peer/delegation tool and never runs in a bounded turn`,
      );
  const models = splitList(env.RUN_TURN_MODELS || '');
  const fallback = runTurnAgentChainEnabled(env)
    ? [...RUN_TURN_AGENT_CHAIN]
    : [...RUN_TURN_DEFAULTS.models];
  return {
    maxTimeoutSeconds: max,
    minTimeoutSeconds: RUN_TURN_DEFAULTS.minTimeoutSeconds,
    toolsAllow: toolsAllow.length ? toolsAllow : [...RUN_TURN_DEFAULTS.toolsAllow],
    models: models.length ? models : fallback,
  };
}

/**
 * The model the sweep and the fast path put in a run-turn: RUN_TURN_MODEL, else the first allowed
 * model. With the chain flag on and no pin, that is `agent` (no gateway override). It must be
 * inside the allowlist, so the issued model and the validator cannot drift.
 */
export function runTurnModel(env = process.env, limits = runTurnLimits(env)) {
  const m = String(env.RUN_TURN_MODEL || '').trim() || limits.models[0];
  if (!MODEL_RE.test(m) || !limits.models.includes(m))
    throw new Error(
      `RUN_TURN_MODEL: ${m} is not one of the budget lane models (${limits.models.join(', ')})`,
    );
  return m;
}

/**
 * Validate and normalise the params of a run-turn directive. `knownAgents` (the persona ids seen
 * on the board: assignees, owner, reviewer, contributors) makes an unknown agent a 400; without it
 * the id is checked by shape only.
 */
export function validateRunTurnParams(
  p,
  { limits = runTurnLimits(), knownAgents = null, allowHubAgentStamp = false } = {},
) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'run-turn params must be an object');
  const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
  if (!AGENT_RE.test(agent))
    throw new HttpError(
      400,
      'params.agent must be a persona id (lowercase letters, digits, dashes)',
    );
  if (Array.isArray(knownAgents) && !knownAgents.includes(agent))
    throw new HttpError(
      400,
      `params.agent ${agent} is not on the board (known: ${knownAgents.join(', ') || 'none'})`,
    );
  const cardId = typeof p.cardId === 'string' ? p.cardId.trim() : '';
  if (!CARD_RE.test(cardId)) throw new HttpError(400, 'params.cardId is required');
  const boardId = p.boardId == null ? '' : String(p.boardId).trim();
  if (boardId && !CARD_RE.test(boardId)) throw new HttpError(400, 'params.boardId is malformed');
  const rules = [
    ...SWEEP_RULES,
    ...FASTPATH_RULES,
    REVIEW_KICKBACK_RULE,
    ...TICKET_RUN_TURN_RULES,
    CONVERSATION_RUN_TURN_RULE,
    RUNNER_TERMINAL_RULE,
    GITHUB_EVENT_RUN_TURN_RULE,
  ];
  if (!rules.includes(p.rule))
    throw new HttpError(400, `params.rule must be one of ${rules.join(', ')}`);
  const ticketRule = TICKET_RUN_TURN_RULES.includes(p.rule);
  const conversationRule = p.rule === CONVERSATION_RUN_TURN_RULE;
  const runnerTerminalRule = p.rule === RUNNER_TERMINAL_RULE;
  const githubEventRule = p.rule === GITHUB_EVENT_RUN_TURN_RULE;
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > MAX_RUN_TURN_MESSAGE)
    throw new HttpError(400, `params.message is required (1-${MAX_RUN_TURN_MESSAGE} chars)`);
  const timeoutSeconds =
    typeof p.timeoutSeconds === 'string' && /^\d+$/.test(p.timeoutSeconds)
      ? Number(p.timeoutSeconds)
      : p.timeoutSeconds;
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < limits.minTimeoutSeconds ||
    timeoutSeconds > limits.maxTimeoutSeconds
  ) {
    throw new HttpError(
      400,
      `params.timeoutSeconds must be an integer between ${limits.minTimeoutSeconds} and ${limits.maxTimeoutSeconds}`,
    );
  }
  if (!Array.isArray(p.tools) || !p.tools.length || !p.tools.every((t) => typeof t === 'string'))
    throw new HttpError(400, 'params.tools must be a non-empty list of tool names');
  const tools = [...new Set(p.tools.map((t) => t.trim()))].sort();
  // Destructive and peer/delegation tools never run in a bounded turn, whatever the rule.
  const never = tools.filter((t) => DESTRUCTIVE_TOOL_RE.test(t) || PEER_TOOL_RE.test(t));
  if (never.length)
    throw new HttpError(
      400,
      `params.tools names tools that never run in a bounded turn: ${never.join(', ')}`,
    );
  // A hub-started conversation turn runs on the target persona's own gateway, where that
  // persona's pack tool allowlist is the bound: the spoke sidecar (services/sidecar/src/
  // handlers.js) scopes the pack allow by the spoke policy, so RUN_TURN_DEFAULTS.toolsAllow is
  // not this turn's ceiling and the directive may carry pack tools (e.g. control_api_request).
  // GitHub event spoke-routing turns strictly enforce the closed read-only tool allowlist.
  // Board turns (sweep, fast path, tickets, kickback) keep the strict allowlist.
  if (githubEventRule) {
    const outside = tools.filter((t) => !GITHUB_EVENT_READ_ONLY_TOOL_SET.has(t));
    if (outside.length)
      throw new HttpError(
        400,
        `params.tools for ${GITHUB_EVENT_RUN_TURN_RULE} must be strictly read-only: ${outside.join(', ')}`,
      );
  } else if (!conversationRule) {
    const outside = tools.filter((t) => !limits.toolsAllow.includes(t));
    if (outside.length)
      throw new HttpError(400, `params.tools outside the allowlist: ${outside.join(', ')}`);
  }
  const model = typeof p.model === 'string' ? p.model.trim() : '';
  if (!MODEL_RE.test(model) || !limits.models.includes(model))
    throw new HttpError(
      400,
      `params.model must be one of the budget lane models: ${limits.models.join(', ')}`,
    );
  const correlationId = typeof p.correlationId === 'string' ? p.correlationId.trim() : '';
  // A ticket rule carries a ticket correlation, a conversation rule a conversation correlation, and a
  // sweep/fast-path rule a sweep correlation, so spend read-back by correlation prefix never mixes them.
  if (conversationRule && !CONVERSATION_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId must look like conversation:<id>');
  if (ticketRule && !TICKET_CORRELATION_RE.test(correlationId))
    throw new HttpError(
      400,
      `params.correlationId must look like ticket:<id>:resume[:<event>] for rule ${p.rule}`,
    );
  if (runnerTerminalRule && !RUNNER_TERMINAL_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId must look like runner-term-<runnerId>');
  if (githubEventRule && !GITHUB_EVENT_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId must look like ghroute:<id>');
  if (
    !ticketRule &&
    !conversationRule &&
    !runnerTerminalRule &&
    !githubEventRule &&
    !CORRELATION_RE.test(correlationId)
  )
    throw new HttpError(400, 'params.correlationId must look like sweep:<slug>:<cardId>:<ms>');
  // sessionKey: the session the turn should run in. Default: the card session. An override names a
  // parked session; the sidecar uses it only if it still exists and reports resumed: existing|fresh.
  const sessionKey =
    p.sessionKey == null || p.sessionKey === ''
      ? `agent:${agent}:card:${cardId}`
      : validateRunTurnSessionKey(p.sessionKey, agent);
  let hubAgent;
  if (p.hubAgent != null) {
    if (!allowHubAgentStamp || !conversationRule)
      throw new HttpError(400, 'params.hubAgent is only set on a spoke hub conversation');
    const checked = validateTurnStamp(p.hubAgent);
    if (!checked.ok) throw new HttpError(400, checked.detail);
    hubAgent = checked.value;
  }
  return {
    agent,
    cardId,
    boardId,
    rule: p.rule,
    message,
    timeoutSeconds,
    tools,
    model,
    correlationId,
    sessionKey,
    ...(hubAgent ? { hubAgent } : {}),
  };
}

// chat-turn params (plan HA02). persona is the persona's Mattermost bot username (persona ids are a subset);
// channel is <team>/<channel>, the team a name or a 26-char Mattermost id.
export const CHAT_TURN_LIMITS = Object.freeze({
  minTimeoutSeconds: 30,
  maxTimeoutSeconds: 600,
  defaultTimeoutSeconds: 300,
  maxAttribution: 200,
});
const MM_USERNAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const CHAT_CHANNEL_RE = /^(?:[a-z0-9][a-z0-9._-]*|[a-z0-9]{26})\/[a-z0-9][a-z0-9._-]*$/;
const CHAT_CORRELATION_RE = /^[A-Za-z0-9._:-]{1,120}$/;

const CHAT_AGENT_RE = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * Validate and normalise the params of a chat-turn directive. Throws a 400 naming the rule it broke.
 * `allowHubAgentStamp` is set only by a spoke hub conversation. A raw directive cannot carry the stamp.
 */
export function validateChatTurnParams(p, { allowHubAgentStamp = false } = {}) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'chat-turn params must be an object');
  const persona = typeof p.persona === 'string' ? p.persona.trim() : '';
  if (!MM_USERNAME_RE.test(persona))
    throw new HttpError(
      400,
      'params.persona must be the persona bot username (lowercase letters, digits, . _ -)',
    );
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > MAX_RUN_TURN_MESSAGE)
    throw new HttpError(400, `params.message is required (1-${MAX_RUN_TURN_MESSAGE} chars)`);
  const channel = p.channel == null || p.channel === '' ? '' : String(p.channel).trim();
  if (channel && (channel.length > 130 || !CHAT_CHANNEL_RE.test(channel)))
    throw new HttpError(400, 'params.channel must look like <team>/<channel>');
  const raw =
    p.timeoutSeconds == null
      ? CHAT_TURN_LIMITS.defaultTimeoutSeconds
      : typeof p.timeoutSeconds === 'string' && /^\d+$/.test(p.timeoutSeconds)
        ? Number(p.timeoutSeconds)
        : p.timeoutSeconds;
  if (
    !Number.isInteger(raw) ||
    raw < CHAT_TURN_LIMITS.minTimeoutSeconds ||
    raw > CHAT_TURN_LIMITS.maxTimeoutSeconds
  ) {
    throw new HttpError(
      400,
      `params.timeoutSeconds must be an integer between ${CHAT_TURN_LIMITS.minTimeoutSeconds} and ${CHAT_TURN_LIMITS.maxTimeoutSeconds}`,
    );
  }
  const attribution = p.attribution == null ? '' : String(p.attribution).trim();
  if (attribution.length > CHAT_TURN_LIMITS.maxAttribution || /[\r\n]/.test(attribution))
    throw new HttpError(
      400,
      `params.attribution must be one line of at most ${CHAT_TURN_LIMITS.maxAttribution} chars`,
    );
  const correlationId = p.correlationId == null ? '' : String(p.correlationId).trim();
  if (correlationId && !CHAT_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId is malformed');
  if ((p.hubAgent != null || (p.agent != null && p.agent !== '')) && !allowHubAgentStamp) {
    throw new HttpError(400, 'params.hubAgent is only set on a spoke hub conversation');
  }
  let hubAgent;
  let agent;
  if (allowHubAgentStamp && p.hubAgent != null) {
    const checked = validateTurnStamp(p.hubAgent);
    if (!checked.ok) throw new HttpError(400, checked.detail);
    hubAgent = checked.value;
  }
  if (allowHubAgentStamp && p.agent != null && p.agent !== '') {
    agent = String(p.agent).trim();
    if (!CHAT_AGENT_RE.test(agent))
      throw new HttpError(400, 'params.agent must be the spoke persona id');
  }
  return {
    persona,
    message,
    ...(channel ? { channel } : {}),
    timeoutSeconds: raw,
    attribution,
    correlationId,
    ...(agent ? { agent } : {}),
    ...(hubAgent ? { hubAgent } : {}),
  };
}

// hub-notice params (plan HA08). target is a channel target as the gateway's message tool takes it, e.g. Teams
// conversation:19:abc@thread.tacv2 (also channel:/user: or a bare id); message is plain text.
// verify-turn (docs/plan/spoke-verify-turn-plan.md). The sidecar reads tools.effective on the seat's existing
// channel session (mattermost/msteams) or a fresh hub-owned session (hub, with no external delivery context),
// and runs one agent turn there with deliver false. surface is the channel plugin or "hub". channel is the
// channel name or id used to pick an external channel session (optional on surface "hub", defaulting to "hub"),
// never a post target. expectTool, when set, is the tool a pass requires to be present and called.
// No Planka allowlist: the session's own policy is the tool set.
export const VERIFY_TURN_SURFACES = Object.freeze(['mattermost', 'msteams', 'hub']);
const VERIFY_CHANNEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const VERIFY_TEAMS_CHANNEL_RE = /^19:[A-Za-z0-9_.-]{1,200}@thread\.[a-z0-9]{1,12}$/;
const VERIFY_TOOL_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,80}$/;
const VERIFY_CORRELATION_RE =
  /^verify:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Validate and normalise verify-turn params. Throws a 400 naming the rule it broke.
 * `allowHubAgentStamp` is set only by the spoke verify route. A raw directive cannot carry the stamp.
 */
export function validateVerifyTurnParams(
  p,
  { limits = runTurnLimits(), allowHubAgentStamp = false } = {},
) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'verify-turn params must be an object');
  const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
  if (!AGENT_RE.test(agent))
    throw new HttpError(
      400,
      'params.agent must be a persona id (lowercase letters, digits, dashes)',
    );
  const surface = typeof p.surface === 'string' ? p.surface.trim() : '';
  if (!VERIFY_TURN_SURFACES.includes(surface))
    throw new HttpError(400, `params.surface must be one of ${VERIFY_TURN_SURFACES.join(', ')}`);
  const rawChannel = typeof p.channel === 'string' ? p.channel.trim() : '';
  const channel = surface === 'hub' && !rawChannel ? 'hub' : rawChannel;
  if (
    !VERIFY_CHANNEL_RE.test(channel) &&
    !(surface === 'msteams' && VERIFY_TEAMS_CHANNEL_RE.test(channel))
  ) {
    throw new HttpError(
      400,
      'params.channel must be a channel name or id, or a Teams conversation id on msteams',
    );
  }
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > MAX_RUN_TURN_MESSAGE)
    throw new HttpError(400, `params.message is required (1-${MAX_RUN_TURN_MESSAGE} chars)`);
  const preferredTimeout = Math.min(
    limits.maxTimeoutSeconds,
    Math.max(limits.minTimeoutSeconds, 300),
  );
  const timeoutSeconds =
    p.timeoutSeconds == null
      ? preferredTimeout
      : typeof p.timeoutSeconds === 'string' && /^\d+$/.test(p.timeoutSeconds)
        ? Number(p.timeoutSeconds)
        : p.timeoutSeconds;
  if (
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < limits.minTimeoutSeconds ||
    timeoutSeconds > limits.maxTimeoutSeconds
  ) {
    throw new HttpError(
      400,
      `params.timeoutSeconds must be an integer between ${limits.minTimeoutSeconds} and ${limits.maxTimeoutSeconds}`,
    );
  }
  let expectTool = null;
  if (p.expectTool != null && p.expectTool !== '') {
    expectTool = String(p.expectTool).trim();
    if (!VERIFY_TOOL_RE.test(expectTool))
      throw new HttpError(400, 'params.expectTool must be a tool name');
  }
  let expectTarget = null;
  if (p.expectTarget != null && p.expectTarget !== '') {
    if (typeof p.expectTarget !== 'string')
      throw new HttpError(400, 'params.expectTarget must be a persona id');
    expectTarget = p.expectTarget.trim();
    if (!AGENT_RE.test(expectTarget))
      throw new HttpError(
        400,
        'params.expectTarget must be a persona id (lowercase letters, digits, dashes)',
      );
    if (!expectTool) throw new HttpError(400, 'params.expectTarget requires params.expectTool');
  }
  let expectReply = null;
  if (p.expectReply != null && p.expectReply !== '') {
    if (typeof p.expectReply !== 'string')
      throw new HttpError(400, 'params.expectReply must be a string');
    expectReply = p.expectReply;
    if (!expectReply.trim() || expectReply.length > 200 || /[\r\n\0]/.test(expectReply))
      throw new HttpError(400, 'params.expectReply must be a single-line string (1-200 chars)');
    if (!expectTool) throw new HttpError(400, 'params.expectReply requires params.expectTool');
  }
  const correlationId = typeof p.correlationId === 'string' ? p.correlationId.trim() : '';
  if (!VERIFY_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId must look like verify:<uuid>');
  if (!allowHubAgentStamp || p.hubAgent == null)
    throw new HttpError(400, 'params.hubAgent is only set on a spoke verification');
  const checked = validateTurnStamp(p.hubAgent);
  if (!checked.ok) throw new HttpError(400, checked.detail);
  return {
    agent,
    surface,
    channel,
    message,
    timeoutSeconds,
    expectTool,
    expectTarget,
    expectReply,
    correlationId,
    hubAgent: checked.value,
  };
}

export const HUB_NOTICE_CHANNELS = Object.freeze(['msteams', 'mattermost']);
export const HUB_NOTICE_LIMITS = Object.freeze({ maxTarget: 200, maxMessage: 2000 });
export const HUB_NOTICE_TARGET_RE = /^(conversation:|channel:|user:)?[A-Za-z0-9:@._;=-]+$/;

// hub-agent-post params (HA10 phase 2). team and channel are Mattermost names; empty means the sidecar's Hub Agent
// defaults (MATTERMOST_HUB_AGENT_TEAM or the first team, MATTERMOST_HUB_AGENT_CHANNEL or hub).
const MM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Validate and normalise the params of a hub-agent-post directive. Throws a 400 naming the rule it broke. */
export function validateHubAgentPostParams(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'hub-agent-post params must be an object');
  const team = typeof p.team === 'string' ? p.team.trim() : '';
  const channel = typeof p.channel === 'string' ? p.channel.trim() : '';
  if (team && !MM_NAME_RE.test(team))
    throw new HttpError(400, 'params.team must be a Mattermost team name');
  if (channel && !MM_NAME_RE.test(channel))
    throw new HttpError(400, 'params.channel must be a Mattermost channel name');
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > HUB_NOTICE_LIMITS.maxMessage || message.includes('\0')) {
    throw new HttpError(
      400,
      `params.message is required (1-${HUB_NOTICE_LIMITS.maxMessage} chars, no NUL)`,
    );
  }
  return { ...(team ? { team } : {}), ...(channel ? { channel } : {}), message };
}

/** Validate and normalise the params of a hub-notice directive. Throws a 400 naming the rule it broke. */
export function validateHubNoticeParams(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'hub-notice params must be an object');
  const channel = typeof p.channel === 'string' ? p.channel.trim() : '';
  if (!HUB_NOTICE_CHANNELS.includes(channel))
    throw new HttpError(400, `params.channel must be one of ${HUB_NOTICE_CHANNELS.join(', ')}`);
  const target = typeof p.target === 'string' ? p.target.trim() : '';
  if (
    !target ||
    target.length > HUB_NOTICE_LIMITS.maxTarget ||
    !HUB_NOTICE_TARGET_RE.test(target)
  ) {
    throw new HttpError(
      400,
      `params.target must be a channel target like conversation:<id> (letters, digits, : @ . _ ; = -, max ${HUB_NOTICE_LIMITS.maxTarget} chars)`,
    );
  }
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > HUB_NOTICE_LIMITS.maxMessage || message.includes('\0')) {
    throw new HttpError(
      400,
      `params.message is required (1-${HUB_NOTICE_LIMITS.maxMessage} chars, no NUL)`,
    );
  }
  const correlationId = p.correlationId == null ? '' : String(p.correlationId).trim();
  if (correlationId && !CHAT_CORRELATION_RE.test(correlationId))
    throw new HttpError(400, 'params.correlationId is malformed');
  return { channel, target, message, correlationId };
}

export const TERMINAL = new Set(['done', 'failed', 'timed-out', 'rejected']);

/** Failed check names from a run-diagnostic result, independent of directive completion status. */
export function diagnosticFailedChecks(result) {
  if (!result || typeof result !== 'object') return [];
  const failed = new Set();
  if (Array.isArray(result.failedChecks)) {
    for (const name of result.failedChecks) {
      if (typeof name === 'string' && name.trim()) failed.add(name.trim());
    }
  }
  if (
    Object.hasOwn(result, 'webScrape') &&
    !(result.webScrape && typeof result.webScrape === 'object' && result.webScrape.ok === true)
  ) {
    failed.add('web-scrape');
  }
  return [...failed];
}

/** Optional params.checks is only the spoke-path web/scrape smoke. Other keys stay. */
export function validateRunDiagnosticParams(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'run-diagnostic params must be an object');
  if (p.checks === undefined) return p;
  if (!Array.isArray(p.checks) || p.checks.length !== 1 || p.checks[0] !== 'web-scrape') {
    throw new HttpError(400, 'params.checks must be ["web-scrape"]');
  }
  return { ...p, checks: ['web-scrape'] };
}

export function validateDirectiveInput(body, opts = {}) {
  if (!DIRECTIVE_TYPES.includes(body.type)) {
    throw new HttpError(400, `type must be one of ${DIRECTIVE_TYPES.join(', ')}`);
  }
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500)
    throw new HttpError(400, 'reason is required (3-500 chars)');
  const ticket = body.ticket == null ? '' : String(body.ticket).trim();
  if (ticket.length > 120) throw new HttpError(400, 'ticket too long');
  let params =
    body.params && typeof body.params === 'object' && !Array.isArray(body.params)
      ? body.params
      : {};
  if (JSON.stringify(params).length > 16384) throw new HttpError(400, 'params too large');
  if (body.type === 'run-diagnostic') params = validateRunDiagnosticParams(params);
  if (body.type === 'run-turn')
    params = validateRunTurnParams(params, {
      limits: opts.runTurn?.limits || runTurnLimits(),
      knownAgents: opts.runTurn?.knownAgents ?? null,
    });
  if (body.type === 'run-subagent')
    throw new HttpError(
      400,
      'a task sub-agent is dispatched from its card, not with an inline task',
    );
  if (body.type === 'reconcile-specialists')
    throw new HttpError(400, 'specialist reconcile is issued by the control api, not by a caller');
  if (body.type === 'chat-turn') params = validateChatTurnParams(params);
  if (body.type === 'hub-notice') params = validateHubNoticeParams(params);
  if (body.type === 'hub-agent-post') params = validateHubAgentPostParams(params);
  if (body.type === 'verify-turn') {
    if (!opts.allowVerifyTurn)
      throw new HttpError(400, 'verify-turn is issued only by the spoke verify route');
    params = validateVerifyTurnParams(params, {
      limits: opts.runTurn?.limits || runTurnLimits(),
      allowHubAgentStamp: true,
    });
  }
  if (body.type === 'archive-personas') params = validateArchivePersonasParams(params);
  if (isModelAuthType(body.type)) params = validateModelAuthParams(body.type, params);
  return { type: body.type, reason, ticket, params };
}

const PERSONA_ID_ARCHIVE_RE = /^[a-z][a-z0-9-]{0,40}$/;

/** params for archive-personas: personas[] required; optional archiveLabel (safe path segment), sessions, palace, resetRoster, requireBackup. */
export function validateArchivePersonasParams(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p))
    throw new HttpError(400, 'archive-personas params must be an object');
  if (!Array.isArray(p.personas) || !p.personas.length)
    throw new HttpError(400, 'params.personas must be a non-empty array of persona ids');
  const personas = [...new Set(p.personas.map((x) => String(x).trim()))];
  for (const id of personas) {
    if (!PERSONA_ID_ARCHIVE_RE.test(id))
      throw new HttpError(400, `params.personas entry invalid: ${id}`);
  }
  const archiveLabel = p.archiveLabel == null ? '' : String(p.archiveLabel).trim();
  if (archiveLabel && !/^[A-Za-z0-9._-]{1,80}$/.test(archiveLabel))
    throw new HttpError(400, 'params.archiveLabel must be a safe path segment');
  for (const k of ['sessions', 'palace', 'resetRoster', 'requireBackup']) {
    if (p[k] != null && typeof p[k] !== 'boolean')
      throw new HttpError(400, `params.${k} must be a boolean`);
  }
  // main is archivable: the hub rebuild (F9) reseeds the chief of staff too; the scope is admin/hub-token only.
  return {
    personas,
    archiveLabel: archiveLabel || null,
    requireBackup: p.requireBackup !== false,
    sessions: p.sessions !== false,
    palace: p.palace === true,
    resetRoster: p.resetRoster === true,
  };
}

export function validateResultInput(body) {
  const status = body.status;
  if (!['done', 'failed', 'rejected'].includes(status)) {
    throw new HttpError(400, 'status must be done, failed or rejected');
  }
  const result = body.result && typeof body.result === 'object' ? body.result : {};
  if (JSON.stringify(result).length > 64 * 1024) throw new HttpError(400, 'result too large');
  return { status, result };
}

/** The annotation payload the sidecar reads. */
export function annotationPayload(d) {
  return JSON.stringify({
    id: d.id,
    type: d.type,
    reason: d.reason,
    ticket: d.ticket,
    params: d.params,
    requester: d.requester,
    issuedAt: (d.dispatchedAt || new Date()).toISOString(),
  });
}

const DIRECTIVE_COLUMNS = `id, slug, type, lane, reason, ticket, params, requester, status, result, progress,
              progress_at AS "progressAt", created_at AS "createdAt", dispatched_at AS "dispatchedAt", completed_at AS "completedAt"`;

export class Directives {
  constructor({
    pool,
    kube,
    audit,
    k8sConfig,
    timeoutSeconds,
    tenants = null,
    modelAuth = {},
    now = () => Date.now(),
  }) {
    this.pool = pool;
    this.kube = kube;
    this.audit = audit;
    this.k8s = k8sConfig;
    this.timeoutSeconds = timeoutSeconds;
    this.tenants = tenants;
    this.terminal = TERMINAL;
    this.now = now;
    const rawTtl = Number(modelAuth.authCodeTtlSeconds);
    const authCodeTtlSeconds =
      Number.isFinite(rawTtl) && rawTtl > 0
        ? Math.min(AUTH_CODE_TTL_SECONDS, Math.floor(rawTtl))
        : AUTH_CODE_TTL_SECONDS;
    this.modelAuth = {
      timeoutSeconds: modelAuth.timeoutSeconds || MODEL_AUTH_TIMEOUT_SECONDS,
      verificationHosts: modelAuth.verificationHosts || [...DEFAULT_VERIFICATION_HOSTS],
      authCodeTtlSeconds,
    };
    // Ephemeral in-memory single-read code exchange for hub-assistant code-paste OAuth flows.
    // Never persisted to Postgres, never logged, never audited, never returned on GET routes.
    this.authCodes = new Map();
  }

  isPull(slug, lane) {
    return transportOf(slug, lane) === 'pull';
  }

  /** ConfigMap annotation the lane's in-flight directive is written to. */
  annotationFor(lane) {
    if (lane === MODEL_AUTH_LANE)
      return this.k8s.modelAuthDirectiveAnnotation || MODEL_AUTH_ANNOTATION;
    return this.k8s.directiveAnnotation;
  }

  /**
   * A tenant that left the roster (status `decommissioned`: migrated to another installation or retired, fleet
   * roster.yaml `retired`) has no live spoke on this hub, so no directive reaches it: refuse with 409 instead of
   * queueing a directive that can only time out (tenant-a-energy after its Azure move, 2026-11-04). A failed lookup
   * does not block (same rule as namespaceFor).
   */
  async refuseRetired(slug) {
    if (!this.tenants) return;
    let t = null;
    try {
      t = await this.tenants.get(slug);
    } catch (err) {
      log.warn('tenant status lookup failed; not refusing', { slug, error: err.message });
      return;
    }
    if (t && t.status === 'decommissioned') {
      throw new HttpError(
        409,
        `tenant ${slug} is decommissioned on this hub (left the roster; see the fleet roster.yaml retired record for its owner); no directive sent`,
      );
    }
  }

  /** Tenant namespace: the tenant's `namespace` override when set, else prefix+slug. */
  async namespaceFor(slug) {
    if (this.tenants) {
      try {
        const t = await this.tenants.get(slug);
        if (t && typeof t.namespace === 'string' && t.namespace) return t.namespace;
      } catch (err) {
        log.warn('tenant namespace lookup failed; using prefix', { slug, error: err.message });
      }
    }
    return `${this.k8s.namespacePrefix}${slug}`;
  }

  /** Model-auth audit event (`model-auth.<op>.<what>`); data never holds a code, the subscription account email or a token. */
  async modelAuthAudit(d, what, actor, extra = {}) {
    if (!isModelAuthType(d.type)) return;
    await this.audit.append({
      slug: d.slug,
      event: `model-auth.${opOf(d.type)}.${what}`,
      actor,
      subject: d.id,
      data: {
        type: d.type,
        agentId: d.params?.agentId ?? null,
        provider: providerOf(d),
        requester: d.requester,
        reason: d.reason,
        ticket: d.ticket,
        ...extra,
      },
    });
  }

  async create(slug, input, principal) {
    if (isHubAssistantSlug(slug)) {
      if (!isModelAuthType(input.type)) {
        throw new HttpError(400, 'hub-assistant accepts model-auth directives only');
      }
    } else {
      await this.refuseRetired(slug);
    }
    // hub -> "hub", hub-agent -> "hub-agent:<persona>", tenant -> "tenant:<slug>"; internal callers (requests) and
    // spoke Pulse (model sign-ins, MS04b: "tenant:<slug> (pulse: <email>)") pass an explicit requester.
    const requester = principal.requester || actorOf(principal);
    const onBehalfOf = principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {};
    const id = randomUUID();
    const lane = laneOf(input.type);
    await this.pool.query(
      `INSERT INTO directives (id, slug, type, reason, ticket, params, requester, status, lane)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'queued',$8)`,
      [
        id,
        slug,
        input.type,
        input.reason,
        input.ticket,
        JSON.stringify(input.params),
        requester,
        lane,
      ],
    );
    try {
      await this.audit.append({
        slug,
        event: 'directive.created',
        actor: requester,
        subject: id,
        data: {
          type: input.type,
          reason: input.reason,
          ticket: input.ticket,
          ...(input.params?.cardAccess
            ? {
                cardAccess: input.params.cardAccess,
                persona: input.params.cardAccessPersona,
              }
            : {}),
          ...onBehalfOf,
        },
      });
      await this.modelAuthAudit(
        {
          id,
          slug,
          type: input.type,
          params: input.params,
          requester,
          reason: input.reason,
          ticket: input.ticket,
        },
        'requested',
        requester,
        onBehalfOf,
      );
      await this.dispatchNext(slug, lane);
      return this.get(slug, id);
    } catch (err) {
      if (err && typeof err === 'object') {
        err.directiveStored = true;
        err.directiveId = id;
      }
      throw err;
    }
  }

  /** One directive (a model-auth one without its device code once terminal or expired). */
  async get(slug, id) {
    const { rows } = await this.pool.query(
      `SELECT ${DIRECTIVE_COLUMNS}
       FROM directives WHERE slug = $1 AND id = $2`,
      [slug, id],
    );
    return rows[0] ? sanitizeDirective(rows[0], { terminal: TERMINAL, nowMs: this.now() }) : null;
  }

  /**
   * An in-flight `run-subagent` for this seat. The child turn's dispatch is
   * this row: the seat is `params.agent`, and the status is still open.
   * A finished child does not count. Null when this seat has none.
   */
  async activeSubagent({ slug, agent }) {
    const persona = String(agent || '');
    if (!persona) return null;
    const { rows } = await this.pool.query(
      `SELECT id, params, requester, status FROM directives WHERE slug = $1 AND type = 'run-subagent'`,
      [slug],
    );
    const open = new Set(['queued', 'dispatched', 'running']);
    for (const row of rows) {
      if (!open.has(row.status)) continue;
      const params = typeof row.params === 'string' ? JSON.parse(row.params) : row.params || {};
      if (params.agent === persona) return { id: row.id, status: row.status, params };
    }
    return null;
  }

  /**
   * List `run-subagent` directives for a tenant (and optionally lookup one by directive id across
   * tenants so cross-tenant mismatches are surfaced to `classifyDispatchOutcome`).
   */
  async listSubagents({
    slug,
    runnerId = null,
    cardId = null,
    rootCardId = null,
    limit = 201,
  } = {}) {
    const slugStr = String(slug || '');
    const cardStr = cardId == null ? '' : String(cardId);
    const rootStr = rootCardId == null || rootCardId === '' ? cardStr : String(rootCardId);
    const cap = Number.isInteger(limit) && limit > 0 ? limit : 201;
    const { rows } = cardStr
      ? await this.pool.query(
          `SELECT id, slug, params, requester, status, result FROM directives WHERE slug = $1 AND type = 'run-subagent' AND (params->>'cardId' = $2 OR params->>'rootCardId' = $2 OR params->>'cardId' = $3 OR params->>'rootCardId' = $3) ORDER BY created_at DESC LIMIT $4`,
          [slugStr, cardStr, rootStr, cap],
        )
      : await this.pool.query(
          `SELECT id, slug, params, requester, status, result FROM directives WHERE slug = $1 AND type = 'run-subagent' ORDER BY created_at DESC LIMIT $2`,
          [slugStr, cap],
        );
    const out = Array.isArray(rows) ? [...rows] : [];
    const targetId = typeof runnerId === 'string' && runnerId.trim() ? runnerId.trim() : null;
    if (targetId && !targetId.startsWith('subagent:')) {
      const byId = await this.pool.query(
        `SELECT id, slug, params, requester, status, result FROM directives WHERE id = $1 AND type = 'run-subagent'`,
        [targetId],
      );
      for (const r of byId?.rows || []) {
        if (!out.some((existing) => existing.id === r.id)) out.push(r);
      }
    }
    return out;
  }

  /** Run-turns already issued for one ticket, oldest first. The blocker resume cap, its idempotency key, and the ticket-wake coalesce read this. */
  async listByTicket(slug, ticket) {
    const { rows } = await this.pool.query(
      `SELECT id, slug, type, ticket, params, status, result, created_at AS "createdAt" FROM directives WHERE slug = $1 AND ticket = $2 ORDER BY created_at ASC`,
      [slug, ticket],
    );
    return rows;
  }

  async list(slug, { limit = 50, status, types } = {}) {
    const args = [slug, Math.min(Math.max(limit, 1), 500)];
    let where = 'slug = $1';
    if (status) {
      args.push(status);
      where += ` AND status = $${args.length}`;
    }
    if (Array.isArray(types)) {
      args.push(types);
      where += ` AND type = ANY($${args.length})`;
    }
    const { rows } = await this.pool.query(
      `SELECT ${DIRECTIVE_COLUMNS}
       FROM directives WHERE ${where} ORDER BY created_at DESC LIMIT $2`,
      args,
    );
    return rows.map((d) => sanitizeDirective(d, { terminal: TERMINAL, nowMs: this.now() }));
  }

  /**
   * Dispatch the oldest queued directive of `lane` if nothing of that lane is in flight for the tenant. The serial
   * lane and the model-auth lane never wait on each other; each holds at most one dispatched directive.
   */
  async dispatchNext(slug, lane = SERIAL_LANE) {
    if (this.isPull(slug, lane)) return null;
    const inflight = await this.pool.query(
      `SELECT id FROM directives WHERE slug = $1 AND lane = $2 AND status = 'dispatched' LIMIT 1`,
      [slug, lane],
    );
    if (inflight.rows.length) return null;
    const next = await this.pool.query(
      `SELECT id, slug, type, lane, reason, ticket, params, requester FROM directives
       WHERE slug = $1 AND lane = $2 AND status = 'queued' ORDER BY created_at ASC LIMIT 1`,
      [slug, lane],
    );
    if (!next.rows.length) return null;
    const d = { ...next.rows[0], dispatchedAt: new Date() };
    if (this.kube) {
      try {
        await this.kube.patchConfigMap(
          await this.namespaceFor(slug),
          this.k8s.directivesConfigMap,
          {
            metadata: { annotations: { [this.annotationFor(lane)]: annotationPayload(d) } },
          },
        );
      } catch (err) {
        log.error('directive dispatch failed', {
          slug,
          id: d.id,
          error: err.message,
          status: err.status,
        });
        await this.pool.query(
          `UPDATE directives SET status = 'failed', completed_at = now(), result = $3 WHERE slug = $1 AND id = $2`,
          [
            slug,
            d.id,
            JSON.stringify({ error: 'dispatch failed', detail: k8sErrorToHttp(err).message }),
          ],
        );
        await this.audit.append({
          slug,
          event: 'directive.failed',
          actor: 'control-api',
          subject: d.id,
          data: { type: d.type, error: 'dispatch failed' },
        });
        await this.modelAuthAudit(d, 'failed', 'control-api', {
          status: 'failed',
          error: 'dispatch failed',
        });
        throw k8sErrorToHttp(err);
      }
    }
    await this.pool.query(
      `UPDATE directives SET status = 'dispatched', dispatched_at = $3 WHERE slug = $1 AND id = $2`,
      [slug, d.id, d.dispatchedAt],
    );
    await this.audit.append({
      slug,
      event: 'directive.dispatched',
      actor: 'control-api',
      subject: d.id,
      data: { type: d.type, requester: d.requester, reason: d.reason, ticket: d.ticket },
    });
    return d.id;
  }

  /** Dispatch the next directive of every lane; a failure in one lane does not stop the other. */
  async dispatchAll(slug) {
    for (const lane of [SERIAL_LANE, MODEL_AUTH_LANE]) {
      try {
        await this.dispatchNext(slug, lane);
      } catch (err) {
        log.warn('dispatch of next directive failed', { slug, lane, error: err.message });
      }
    }
  }

  async clearChannel(slug, lane, id) {
    if (this.isPull(slug, lane) || isHubAssistantSlug(slug)) return;
    if (!this.kube) return;
    try {
      // Clear the channel; the sidecar's own result annotation stays for inspection.
      await this.kube.patchConfigMap(await this.namespaceFor(slug), this.k8s.directivesConfigMap, {
        metadata: { annotations: { [this.annotationFor(lane)]: null } },
      });
    } catch (err) {
      log.warn('directive channel clear failed', { slug, id, error: err.message });
    }
  }

  /** Pull the next queued or currently dispatched model-auth directive for `hub-assistant`. */
  async pullNext(slug, principal) {
    if (!isHubAssistantSlug(slug)) {
      throw new HttpError(403, 'directive pull is restricted to hub-assistant');
    }
    const nowMs = this.now();
    const inflight = await this.pool.query(
      `SELECT ${DIRECTIVE_COLUMNS}
       FROM directives WHERE slug = $1 AND lane = $2 AND status = 'dispatched' ORDER BY created_at ASC LIMIT 1`,
      [slug, MODEL_AUTH_LANE],
    );
    if (inflight.rows.length) {
      return sanitizeDirective(inflight.rows[0], { terminal: TERMINAL, nowMs });
    }
    const next = await this.pool.query(
      `SELECT id, slug, type, lane, reason, ticket, params, requester FROM directives
       WHERE slug = $1 AND lane = $2 AND status = 'queued' ORDER BY created_at ASC LIMIT 1`,
      [slug, MODEL_AUTH_LANE],
    );
    if (!next.rows.length) return null;
    const d = { ...next.rows[0], dispatchedAt: new Date(nowMs) };
    await this.pool.query(
      `UPDATE directives SET status = 'dispatched', dispatched_at = $3 WHERE slug = $1 AND id = $2 AND status = 'queued'`,
      [slug, d.id, d.dispatchedAt],
    );
    await this.audit.append({
      slug,
      event: 'directive.dispatched',
      actor: actorOf(principal),
      subject: d.id,
      data: { type: d.type, requester: d.requester, reason: d.reason, ticket: d.ticket },
    });
    return this.get(slug, d.id);
  }

  /** Store a human-submitted one-time OAuth confirmation code in the ephemeral single-read slot. */
  async submitAuthCode(slug, id, code, principal) {
    if (!isHubAssistantSlug(slug)) {
      throw new HttpError(400, 'code submission is restricted to hub-assistant');
    }
    const d = await this.get(slug, id);
    if (!d) throw new HttpError(404, 'unknown directive');
    if (!isModelAuthType(d.type)) {
      throw new HttpError(400, 'code submission is for model-auth directives only');
    }
    if (d.status !== 'dispatched') {
      throw new HttpError(409, `directive is ${d.status}; code is accepted only while dispatched`);
    }
    const expiresAtMs = this.now() + this.modelAuth.authCodeTtlSeconds * 1000;
    this.authCodes.set(id, { slug, code, expiresAtMs });
    const expiresAt = new Date(expiresAtMs).toISOString();
    await this.modelAuthAudit(d, 'code-submitted', actorOf(principal), { expiresAt });
    return { id, status: d.status, accepted: true, expiresAt };
  }

  /** Consume and immediately wipe the ephemeral one-time OAuth confirmation code for `hub-assistant`. */
  async consumeAuthCode(slug, id) {
    if (!isHubAssistantSlug(slug)) {
      throw new HttpError(403, 'code consumption is restricted to hub-assistant');
    }
    const d = await this.get(slug, id);
    if (!d) throw new HttpError(404, 'unknown directive');
    if (d.status !== 'dispatched') {
      this.authCodes.delete(id);
      return null;
    }
    const entry = this.authCodes.get(id);
    if (!entry || entry.slug !== slug) return null;
    this.authCodes.delete(id);
    if (entry.expiresAtMs <= this.now()) return null;
    return { code: entry.code };
  }

  /** Result reported by the sidecar (tenant token), responder (service-account), or the hub. */
  async complete(slug, id, input, principal) {
    const d = await this.get(slug, id);
    if (!d) throw new HttpError(404, 'unknown directive');
    if (TERMINAL.has(d.status)) throw new HttpError(409, `directive already ${d.status}`);
    const actor =
      principal.kind === 'hub'
        ? 'hub'
        : principal.kind === 'tenant'
          ? `sidecar:${principal.slug}`
          : actorOf(principal);
    const modelAuth = isModelAuthType(d.type);
    // A model-auth result keeps only {provider, status, expiresAt, accountEmail, message} plus failure detail: never a token.
    // Email results can contain correspondence. Only retain the transition status.
    const result =
      d.type === 'email-turn'
        ? {}
        : modelAuth
          ? sanitizeModelAuthResult(input.result)
          : input.result;
    // The device code and verification link go with the terminal transition (jsonb - key; NULL stays NULL).
    const { rowCount } = await this.pool.query(
      `UPDATE directives SET status = $3, result = $4, completed_at = now(),
              progress = progress - 'userCode' - 'verificationUrl'
       WHERE slug = $1 AND id = $2 AND status IN ('queued', 'dispatched')`,
      [slug, id, input.status, JSON.stringify(result)],
    );
    if (rowCount === 0) throw new HttpError(409, 'directive already terminal');
    this.authCodes.delete(id);
    const failedChecks = d.type === 'run-diagnostic' ? diagnosticFailedChecks(result) : [];
    const checksExplicitlyFailed =
      d.type === 'run-diagnostic' &&
      Boolean(result && typeof result === 'object' && result.checksOk === false);
    const checksOk = !checksExplicitlyFailed && failedChecks.length === 0;
    const hasDiagnosticChecks =
      d.type === 'run-diagnostic' &&
      Boolean(
        result &&
          typeof result === 'object' &&
          (Object.hasOwn(result, 'webScrape') ||
            Object.hasOwn(result, 'checksOk') ||
            Array.isArray(result.failedChecks) ||
            failedChecks.length > 0),
      );
    if (!checksOk) {
      log.warn('run-diagnostic completed with failed checks', {
        slug,
        id,
        status: input.status,
        failedChecks,
        webScrapeStatus: result?.webScrape?.status ?? null,
        webScrapeError:
          typeof result?.webScrape?.error === 'string'
            ? result.webScrape.error.slice(0, 200)
            : null,
      });
    }
    await this.audit.append({
      slug,
      event: `directive.${input.status}`,
      actor,
      subject: id,
      data: {
        type: d.type,
        requester: d.requester,
        reason: d.reason,
        ticket: d.ticket,
        ...(hasDiagnosticChecks ? { checksOk, failedChecks } : {}),
        result: modelAuth ? auditResult(result) : result,
      },
    });
    if (modelAuth) {
      const what = input.status === 'done' ? 'done' : result.cancelled ? 'cancelled' : 'failed';
      await this.modelAuthAudit(d, what, actor, {
        status: input.status,
        result: auditResult(result),
      });
    }
    await this.clearChannel(slug, d.lane || laneOf(d.type), id);
    await this.dispatchAll(slug);
    const done = await this.get(slug, id);
    if (typeof this.onComplete === 'function') {
      try {
        await this.onComplete(done);
      } catch (err) {
        log.warn('directive completion hook failed', { slug, id, error: err.message });
      }
    }
    return done;
  }

  /**
   * Sign-in progress from the sidecar (model-auth lane only, while dispatched). Stored as `progress` + `progressAt`;
   * the first device code a login shows is audited as `model-auth.login.code-issued` without the code.
   */
  async progress(slug, id, progress, principal) {
    const d = await this.get(slug, id);
    if (!d) throw new HttpError(404, 'unknown directive');
    if (!isModelAuthType(d.type))
      throw new HttpError(400, 'progress is reported for model-auth directives only');
    if (d.status !== 'dispatched')
      throw new HttpError(
        409,
        `directive is ${d.status}; progress is accepted only while dispatched`,
      );
    const { rowCount } = await this.pool.query(
      `UPDATE directives SET progress = $3, progress_at = now() WHERE slug = $1 AND id = $2 AND status = 'dispatched'`,
      [slug, id, JSON.stringify(progress)],
    );
    if (rowCount === 0) throw new HttpError(409, 'directive is no longer dispatched');
    if (progress.userCode && progress.userCode !== d.progress?.userCode) {
      const actor =
        principal.kind === 'hub'
          ? 'hub'
          : principal.kind === 'tenant'
            ? `sidecar:${principal.slug}`
            : actorOf(principal);
      await this.modelAuthAudit(d, 'code-issued', actor, { expiresAt: progress.expiresAt ?? null });
    }
    return this.get(slug, id);
  }

  /**
   * Cancel a queued or dispatched model-auth directive (hub or spoke Pulse "Cancel"). Terminal as `failed` with
   * `result.cancelled: true`; the lane annotation is cleared, which tells the sidecar to cancel the wizard.
   */
  async cancel(slug, id, principal) {
    const d = await this.get(slug, id);
    if (!d || !isModelAuthType(d.type)) throw new HttpError(404, 'unknown directive');
    if (TERMINAL.has(d.status)) throw new HttpError(409, `directive already ${d.status}`);
    const actor = principal.requester || actorOf(principal);
    const onBehalfOf = principal.onBehalfOf ? { onBehalfOf: principal.onBehalfOf } : {};
    const result = { error: 'cancelled', cancelled: true };
    const { rowCount } = await this.pool.query(
      `UPDATE directives SET status = $3, result = $4, completed_at = now(),
              progress = progress - 'userCode' - 'verificationUrl'
       WHERE slug = $1 AND id = $2 AND status IN ('queued', 'dispatched')`,
      [slug, id, 'failed', JSON.stringify(result)],
    );
    if (rowCount === 0) throw new HttpError(409, 'directive already terminal');
    this.authCodes.delete(id);
    await this.audit.append({
      slug,
      event: 'directive.failed',
      actor,
      subject: id,
      data: { type: d.type, requester: d.requester, reason: d.reason, ticket: d.ticket, result },
    });
    await this.modelAuthAudit(d, 'cancelled', actor, {
      status: 'failed',
      wasDispatched: d.status === 'dispatched',
      ...onBehalfOf,
    });
    if (d.status === 'dispatched') await this.clearChannel(slug, MODEL_AUTH_LANE, id);
    await this.dispatchAll(slug);
    return this.get(slug, id);
  }

  /**
   * Periodic: time out stale dispatched directives (serial lane after `timeoutSeconds`, model-auth lane after
   * 1200 s), drop expired device codes from in-flight logins, and kick queued directives in every lane.
   */
  async sweep() {
    const stale = await this.pool.query(
      `UPDATE directives SET status = 'timed-out', completed_at = now(),
              result = jsonb_build_object('error', 'no result within timeout'),
              progress = progress - 'userCode' - 'verificationUrl'
       WHERE status = 'dispatched'
         AND dispatched_at < now() - ((CASE WHEN lane = 'model-auth' THEN $2::text ELSE $1::text END) || ' seconds')::interval
       RETURNING id, slug, type, lane, params, requester, reason, ticket`,
      [String(this.timeoutSeconds), String(this.modelAuth.timeoutSeconds)],
    );
    for (const d of stale.rows) {
      this.authCodes.delete(d.id);
      await this.audit.append({
        slug: d.slug,
        event: 'directive.timed-out',
        actor: 'control-api',
        subject: d.id,
        data: { type: d.type, requester: d.requester, reason: d.reason, ticket: d.ticket },
      });
      if (isModelAuthType(d.type)) {
        await this.modelAuthAudit(d, 'failed', 'control-api', { status: 'timed-out' });
        await this.clearChannel(d.slug, MODEL_AUTH_LANE, d.id);
      } else if (typeof this.onComplete === 'function') {
        try {
          const timedOut = await this.get(d.slug, d.id);
          await this.onComplete(timedOut);
        } catch (err) {
          log.warn('directive completion hook failed', {
            slug: d.slug,
            id: d.id,
            error: err.message,
          });
        }
      }
    }
    await this.pool.query(
      `UPDATE directives SET progress = progress - 'userCode' - 'verificationUrl'
       WHERE lane = 'model-auth' AND status = 'dispatched'
         AND (progress->>'userCode' IS NOT NULL OR progress->>'verificationUrl' IS NOT NULL)
         AND (progress->>'expiresAt')::timestamptz <= now()`,
    );
    const nowMs = this.now();
    for (const [codeId, entry] of this.authCodes.entries()) {
      if (entry.expiresAtMs <= nowMs) this.authCodes.delete(codeId);
    }
    const queued = await this.pool.query(
      `SELECT DISTINCT slug, lane FROM directives WHERE status = 'queued'`,
    );
    for (const { slug, lane } of queued.rows) {
      try {
        await this.dispatchNext(slug, lane || SERIAL_LANE);
      } catch (err) {
        log.warn('sweep dispatch failed', { slug, lane, error: err.message });
      }
    }
    return stale.rows.length;
  }
}
