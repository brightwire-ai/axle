// Hub-admin MCP conversations (HC1–HC4). A hub admin's assistant assigns one hub
// persona, or one spoke persona, a brief. The Control API posts that brief as
// the Hub Admin Assistant account (HUB_MATTERMOST_ASSISTANT_TOKEN, the same
// credential mattermost_post uses), with the [assistant] marker and no footer,
// on the hub Mattermost channel, then delivers the existing run-turn on that
// persona's gateway. A missing assistant token fails closed and does not post
// as the hub admin. A spoke persona's turn is created on the spoke tenant, so
// the spoke sidecar runs it on the spoke gateway. The thread id stays the hub
// post. The reply is posted in that same thread as the persona's own hub
// Mattermost account when one is configured (HUB_PERSONA_MM_ACCOUNTS), and
// only for a turn that ran on the hub gateway. A spoke persona does not use a
// hub persona's token, even when the persona id is the same. A persona with no
// hub account is relayed by the Hub Admin Assistant, with the persona named in
// the text. hub_persona_bots is not a reply credential. A sweep, a ticket
// resume, or a hub-agent run-turn does not
// create a row and does not open a thread, including a hub-agent turn aimed at
// a spoke. The Mattermost credential stays here: tool results, logs, and audit
// payloads do not include it.
//
// Chat mode (PRD v0.3 H2-H5, plan HA02): body.mode 'chat' on a spoke whose fleet
// values turn on the Mattermost channel and its Hub Agent bot
// (spokes/<slug>/values.yaml gateway.channels.mattermost.enabled and .hubAgent.enabled)
// posts the hub brief exactly as in turn mode, then issues a `chat-turn` on the
// spoke instead of a run-turn: the spoke sidecar posts as the spoke's Hub Agent in
// the spoke `hub` channel (or body.channel), @mentioning the persona's bot, and
// returns the persona's posts. The persona's bot username is the persona id unless
// spokes/<slug>/values.yaml gateway.channels.mattermost.hubAgent.personaBots maps it. The
// relay in the hub thread carries the reply and the spoke post ids. The hub, and a
// spoke without that signal, refuse chat mode (chat_mode_unavailable).
//
// Teams hub notices (PRD v0.3 H7 / D4, plan HA08): a Teams spoke has no Hub Agent user. When a turn-mode
// conversation's run-turn on a spoke completes and spokes/<slug>/values.yaml sets
// gateway.channels.msteams.hubNotices.enabled true with a target, a `hub-notice` directive follows the hub-thread
// relay: the spoke sidecar posts one short plain-text note as the spoke's own bot in that Teams channel, saying what
// the hub asked and what the agent did. Chat mode, sweeps, tickets, hub-agent run-turns, hub turns and spokes
// without hubNotices get no note. A notice failure is logged and audited and never affects the relay.
//
// Hub chat transport (plan unit A11): the thread above goes through src/hubchat. On a Mattermost hub (the default)
// everything here is as described. On a Teams hub (controlApi.chat.provider teams, PRD D9) the brief is a root post
// by the hub bot in the ops channel, thread_id is the Teams message id and channel_id the channel conversation id,
// every reply is the hub bot's `**persona** (where):` relay in that thread, and mode chat and mention wakes are
// refused. With provider none, hub_conversation refuses before any directive.

import { randomUUID } from 'node:crypto';
import { parse as parseFullYaml } from 'yaml';
import { actorOf } from './auth.js';
import { scrubSecrets } from './chat.js';
import { SLUG_RE } from './config.js';
import {
  CHAT_TURN_LIMITS,
  CONVERSATION_RUN_TURN_RULE,
  HUB_NOTICE_LIMITS,
  HUB_NOTICE_TARGET_RE,
  MAX_RUN_TURN_MESSAGE,
  runTurnLimits,
  validateChatTurnParams,
  validateHubNoticeParams,
  validateRunTurnParams,
  validateVerifyTurnParams,
} from './directives.js';
import { HttpError } from './http.js';
import {
  applyRegistrations,
  registrationEnabled,
  rosterFromRegistration,
} from './hub-registration.js';
import { MattermostHubChat } from './hubchat/mattermost.js';
import { log } from './log.js';
import { parseYaml } from './miniyaml.js';
import { operatorContract } from './operator-contract.js';
import {
  identityFromSpokeValues,
  personLabel,
  preflight,
  stampTurnActor,
} from './spoke-broker-identity-contract.js';

export const ASSISTANT_MARKER = '[assistant]';
const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;
const FAILURE_NOTICE = 'The persona reply could not be posted in this thread.';
export const CONVERSATION_MODES = Object.freeze(['turn', 'chat']);
const MM_USERNAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const BRIEF_FAILED = { mattermost: 'Mattermost post failed', teams: 'Teams post failed' };

/**
 * Relay body posted by the Hub Admin Assistant when the persona has no hub
 * Mattermost account. The first line names the persona and where the turn ran.
 * The assistant marker is not used: that marker is the hub admin's brief.
 */
export function personaRelayMessage({ persona, gateway, slug, hubSlug, reply }) {
  const where = gateway === 'spoke' && slug && slug !== hubSlug ? `spoke ${slug}` : 'hub';
  return `**${persona}** (${where}):\n\n${String(reply || '').trim()}`;
}

/** Persona ids listed for one tenant in fleet hub/values.yaml governedGateway.tenants. */
export function personasFromHubValues(doc, slug) {
  const list = doc?.governedGateway?.tenants?.[slug]?.personas;
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((p) => String(p).trim()).filter((p) => PERSONA_RE.test(p)))];
}

/** spokePersonas(slug) from the fleet hub values file. Missing file or repo yields no personas. */
export function spokePersonaLoader({
  github = null,
  repo = '',
  base = 'main',
  parse = parseYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo) return [];
    if (typeof slug !== 'string' || !/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(slug)) return [];
    const file = await github.getFile(repo, 'hub/values.yaml', base);
    if (!file?.text) return [];
    let doc = parse(file.text);
    if (registrationEnabled(doc)) {
      const reg = await github.getFile(repo, `spokes/${slug}/hub-registration.yaml`, base);
      if (reg?.text) doc = applyRegistrations(doc, [parse(reg.text)]);
    }
    return personasFromHubValues(doc, slug);
  };
}

/**
 * Load a spoke's declared core agent roster from fleet hub registration (`agents`) when enabled,
 * falling back to `spokes/<slug>/values.yaml` (`pack.roster`). Returns `[]` when neither declares one.
 */
export function spokeRosterLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return [];
    const hubFile = await github.getFile(repo, 'hub/values.yaml', base);
    const hubDoc = hubFile?.text ? parse(hubFile.text) : null;
    if (hubDoc && registrationEnabled(hubDoc)) {
      const regFile = await github.getFile(
        repo,
        `${spokesPath}/${slug}/hub-registration.yaml`,
        base,
      );
      if (regFile?.text) {
        const regRoster = rosterFromRegistration(parse(regFile.text));
        if (regRoster.length > 0) return regRoster;
      }
    }
    const spokeFile = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!spokeFile?.text) return [];
    const spokeDoc = parse(spokeFile.text);
    const roster = spokeDoc?.pack?.roster;
    if (Array.isArray(roster) && roster.length > 0) {
      return rosterFromRegistration({ agents: roster });
    }
    return [];
  };
}

/**
 * Persona id -> Mattermost bot username overrides in fleet spokes/<slug>/values.yaml
 * gateway.channels.mattermost.hubAgent.personaBots (next to hubAgent.enabled; the hub values tenant block is
 * rendered whole into the governed gateway config, so it does not carry this map).
 */
export function personaBotsFromSpokeValues(doc) {
  const map = doc?.gateway?.channels?.mattermost?.hubAgent?.personaBots;
  const out = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return out;
  for (const [persona, username] of Object.entries(map)) {
    const u = String(username ?? '')
      .trim()
      .replace(/^@/, '');
    if (PERSONA_RE.test(persona) && MM_USERNAME_RE.test(u)) out[persona] = u;
  }
  return out;
}

/** mattermostUsernames(slug) from fleet spokes/<slug>/values.yaml. Missing file or repo yields no overrides. */
export function mattermostUsernameLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return {};
    const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!file?.text) return {};
    return personaBotsFromSpokeValues(parse(file.text));
  };
}

/** True when a spoke values doc turns on the Mattermost channel and its Hub Agent bot (chart HA04). */
export function chatEnabledFromSpokeValues(doc) {
  const mm = doc?.gateway?.channels?.mattermost;
  return Boolean(mm && mm.enabled === true && mm.hubAgent && mm.hubAgent.enabled === true);
}

/**
 * chatSpokes(slug) from fleet spokes/<slug>/values.yaml. Missing file or repo is not chat-capable. Spoke values
 * files use YAML flow sequences across lines, which miniyaml does not read; the full parser does.
 */
export function chatSpokeLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return false;
    const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!file?.text) return false;
    return chatEnabledFromSpokeValues(parse(file.text));
  };
}

/**
 * spokeIdentities(slug) from fleet spokes/<slug>/values.yaml hubAgentIdentity.
 * Missing file, repo, or key is not declared (the caller fail-closes). A present
 * block is the contract decision: ready, or a refusal. No credential is read.
 */
export function spokeIdentityLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return preflight(null);
    const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!file?.text) return preflight(null);
    return identityFromSpokeValues(parse(file.text), slug);
  };
}

/**
 * The Teams hub-notice target in a spoke values doc (gateway.channels.msteams.hubNotices, plan HA08), or null when
 * notices are off, the target is missing, or it is not a valid channel target.
 */
export function hubNoticeTargetFromSpokeValues(doc) {
  const hn = doc?.gateway?.channels?.msteams?.hubNotices;
  if (!hn || typeof hn !== 'object' || hn.enabled !== true) return null;
  const target = typeof hn.target === 'string' ? hn.target.trim() : '';
  if (!target || target.length > HUB_NOTICE_LIMITS.maxTarget || !HUB_NOTICE_TARGET_RE.test(target))
    return null;
  return target;
}

/** hubNoticeTarget(slug) from fleet spokes/<slug>/values.yaml. Missing file or repo has no notices. */
export function hubNoticeTargetLoader({
  github = null,
  repo = '',
  base = 'main',
  spokesPath = 'spokes',
  parse = parseFullYaml,
} = {}) {
  return async (slug) => {
    if (!github || !repo || !SLUG_RE.test(slug || '')) return null;
    const file = await github.getFile(repo, `${spokesPath}/${slug}/values.yaml`, base);
    if (!file?.text) return null;
    return hubNoticeTargetFromSpokeValues(parse(file.text));
  };
}

/** One line of plain text for a Teams note: no code fences, no table rules, no line breaks, at most `max` chars. */
export function noticeLine(text, max) {
  const flat = String(text ?? '')
    .replace(/```[A-Za-z0-9_-]*/g, ' ')
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(?:\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, ' ')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/**
 * The Teams note (H7): what the hub asked and what the agent did, two plain-text lines. A turn that did not finish
 * is named by its status only; error detail stays in the hub thread and the audit.
 */
/** Prompt for a mention-router run-turn. The reply is relayed; the persona does not post itself. */
export function mentionTurnMessage({ channelName = '', author = '', text = '' }) {
  const where = channelName ? `#${channelName}` : 'a hub channel';
  const who = author ? `@${author}` : 'someone';
  const head = `Mattermost mention in ${where} from ${who}. Reply in this turn. The reply is posted back into the same thread.`;
  const body = String(text || '').trim();
  const room = Math.max(0, MAX_RUN_TURN_MESSAGE - head.length - 2);
  return `${head}\n\n${body.slice(0, room)}`;
}

export function hubNoticeMessage({ person, persona, message, reply, status }) {
  const asked = noticeLine(message, 300) || '(empty request)';
  const done = status === 'done';
  const outcome = done
    ? noticeLine(reply, 500) || 'No reply.'
    : `Not completed (${status || 'unknown'}).`;
  return `Hub request (hub admin ${person} via the assistant) to ${persona}: ${asked}\nOutcome: ${outcome}`;
}

/**
 * Relay suffix for a chat-turn result: where the exchange is on the spoke. The Control API does not know the
 * spoke's public Mattermost URL, so posts are named by id and channel id.
 */
export function chatTurnLinks(result, slug) {
  const r = result && typeof result === 'object' ? result : {};
  if (typeof r.promptPostId !== 'string' || !r.promptPostId) return '';
  const lines = [
    `Spoke ${slug}: prompt post ${r.promptPostId} in channel ${r.channelId || '?'}${r.timedOut ? ' (stopped at the timeout)' : ''}`,
  ];
  for (const x of Array.isArray(r.replies) ? r.replies.slice(0, 20) : []) {
    if (x && typeof x.postId === 'string')
      lines.push(`- reply: spoke post ${x.postId} in channel ${x.channelId || r.channelId || '?'}`);
  }
  for (const x of Array.isArray(r.newRoots) ? r.newRoots.slice(0, 20) : []) {
    if (!x || typeof x.postId !== 'string') continue;
    const text = typeof x.text === 'string' ? x.text.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    lines.push(
      `- new post: spoke post ${x.postId} in channel ${x.channelId || '?'}${text ? `: ${text}` : ''}`,
    );
  }
  return lines.join('\n');
}

function conversationError(status, code, message) {
  return new HttpError(status, message, { code });
}

function replyText(directive) {
  const result = directive?.result && typeof directive.result === 'object' ? directive.result : {};
  if (typeof result.reply === 'string' && result.reply.trim()) return result.reply.trim();
  if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  return '';
}

/** Fields a caller may see. Credential columns are not on this object. */
export function conversationView(row) {
  if (!row) return null;
  return {
    conversationId: row.id,
    person: row.person,
    client: row.client,
    persona: row.persona,
    sessionKey: row.session_key,
    correlationId: row.correlation_id,
    threadId: row.thread_id,
    mode: row.mode || 'turn',
  };
}

export class Conversations {
  /**
   * hubChat: the hub chat transport (src/hubchat, plan unit A11). Omitted, the Mattermost transport is built from
   * chat, assistantToken, personaAccounts and fetchImpl, exactly as before.
   */
  constructor({
    pool,
    audit,
    directives,
    hubSlug = 'hub',
    chat = {},
    fetchImpl = fetch,
    notifier = null,
    clients = null,
    spokePersonas = null,
    runtimeSpecialists = null,
    chatSpokes = null,
    mattermostUsernames = null,
    hubNoticeTarget = null,
    spokeIdentities = null,
    assistantToken = '',
    personaAccounts = [],
    hubChat = null,
  }) {
    this.pool = pool;
    this.audit = audit;
    this.directives = directives;
    this.hubSlug = hubSlug;
    this.hubChat =
      hubChat ||
      new MattermostHubChat({
        url: chat.url,
        team: chat.team,
        channel: chat.channel,
        assistantToken,
        personaAccounts,
        fetchImpl,
      });
    this.notifier = notifier;
    this.clients = new Set([...(clients || operatorContract.launchClients), 'mcp-axle']);
    this.spokePersonas = spokePersonas;
    this.runtimeSpecialists = runtimeSpecialists;
    // Chat mode (HA02): chatSpokes(slug) -> bool, mattermostUsernames(slug) -> { persona: botUsername }.
    this.chatSpokes = chatSpokes;
    this.mattermostUsernames = mattermostUsernames;
    // D4.3: spokeIdentities(slug) -> a ready record, or a contract decision. Missing refuses.
    this.spokeIdentities = spokeIdentities;
    // Teams hub notices (HA08): hubNoticeTarget(slug) -> Teams target string or null.
    this.hubNoticeTarget = hubNoticeTarget;
  }

  /** The Mattermost Hub Admin Assistant token ('' on a Teams or chat-off hub). */
  get assistantToken() {
    return this.hubChat.assistantToken || '';
  }

  set assistantToken(value) {
    this.hubChat.assistantToken = String(value || '').trim();
  }

  /** Secrets to scrub from anything this class logs, audits or returns. */
  chatSecrets() {
    return this.hubChat.secrets();
  }

  /** Store the hub admin's Mattermost credential. The return value is not the token. */
  async connectChat(subject, { token, userId }) {
    if (
      typeof subject !== 'string' ||
      !subject ||
      typeof token !== 'string' ||
      token.length < 8 ||
      typeof userId !== 'string' ||
      !userId
    ) {
      throw conversationError(
        400,
        'chat_not_connected',
        'a Mattermost user id and credential are required',
      );
    }
    const existing = await this.pool.query(
      `SELECT subject FROM hub_chat_credentials WHERE subject = $1`,
      [subject],
    );
    if (existing.rows.length) {
      await this.pool.query(
        `UPDATE hub_chat_credentials SET token = $2, mattermost_user_id = $3 WHERE subject = $1`,
        [subject, token, userId],
      );
    } else {
      await this.pool.query(
        `INSERT INTO hub_chat_credentials (subject, token, mattermost_user_id) VALUES ($1,$2,$3)`,
        [subject, token, userId],
      );
    }
    return { connected: true };
  }

  /** Store the persona's existing Mattermost bot credential. The return value is not the token. */
  async savePersonaBot(persona, { token, userId }) {
    if (
      !PERSONA_RE.test(persona || '') ||
      typeof token !== 'string' ||
      token.length < 8 ||
      typeof userId !== 'string' ||
      !userId
    ) {
      throw conversationError(
        400,
        'persona_bot_missing',
        'a persona bot id and credential are required',
      );
    }
    const existing = await this.pool.query(
      `SELECT persona FROM hub_persona_bots WHERE persona = $1`,
      [persona],
    );
    if (existing.rows.length) {
      await this.pool.query(
        `UPDATE hub_persona_bots SET token = $2, mattermost_user_id = $3 WHERE persona = $1`,
        [persona, token, userId],
      );
    } else {
      await this.pool.query(
        `INSERT INTO hub_persona_bots (persona, token, mattermost_user_id) VALUES ($1,$2,$3)`,
        [persona, token, userId],
      );
    }
    return { persona, connected: true };
  }

  async knownHubPersonas() {
    const { rows } = await this.pool.query(
      `SELECT persona FROM tokens WHERE kind = $1 AND slug = $2 AND revoked_at IS NULL`,
      ['hub-agent', this.hubSlug],
    );
    return [...new Set(rows.map((r) => r.persona).filter((p) => PERSONA_RE.test(p || '')))];
  }

  async credential(subject) {
    const { rows } = await this.pool.query(
      `SELECT token, mattermost_user_id FROM hub_chat_credentials WHERE subject = $1`,
      [subject],
    );
    const row = rows[0];
    if (!row?.token || !row.mattermost_user_id) return null;
    return { token: row.token, userId: row.mattermost_user_id };
  }

  async personaBot(persona) {
    const { rows } = await this.pool.query(
      `SELECT token, mattermost_user_id FROM hub_persona_bots WHERE persona = $1`,
      [persona],
    );
    const row = rows[0];
    if (!row?.token || !row.mattermost_user_id) return null;
    return { token: row.token, userId: row.mattermost_user_id };
  }

  async rowById(id) {
    const { rows } = await this.pool.query(
      `SELECT id, person, subject, client, persona, gateway, slug, session_key, correlation_id, thread_id, channel_id, person_user_id, directive_id, reply, reply_post_id, reply_error, mode FROM conversations WHERE id = $1`,
      [id],
    );
    return rows[0] || null;
  }

  async rowByDirective(directiveId) {
    const { rows } = await this.pool.query(
      `SELECT id, person, subject, client, persona, gateway, slug, session_key, correlation_id, thread_id, channel_id, person_user_id, directive_id, reply, reply_post_id, reply_error, mode, message FROM conversations WHERE directive_id = $1`,
      [directiveId],
    );
    return rows[0] || null;
  }

  assertCaller(principal) {
    if (
      principal?.kind !== 'human' ||
      principal.role !== 'hub-admin' ||
      principal.binding !== 'hub'
    ) {
      throw conversationError(403, 'not_hub_admin', 'hub-admin MCP caller required');
    }
    if (!this.clients.has(principal.client)) {
      throw conversationError(
        403,
        'not_mcp_client',
        'conversation requires a hub-admin MCP client',
      );
    }
    const person = typeof principal.email === 'string' ? principal.email.trim().toLowerCase() : '';
    const subject = typeof principal.subject === 'string' ? principal.subject.trim() : '';
    if (!person || !subject)
      throw conversationError(403, 'not_hub_admin', 'hub-admin MCP caller required');
    return { person, subject, client: principal.client };
  }

  async knownSpokePersonas(slug) {
    if (typeof this.spokePersonas !== 'function') return [];
    let list;
    try {
      list = await this.spokePersonas(slug);
      // Runtime seats are admitted by their active registry row, never a pending proposal.
      const rows =
        typeof this.runtimeSpecialists === 'function' ? await this.runtimeSpecialists(slug) : [];
      list = [
        ...(Array.isArray(list) ? list : []),
        ...rows.filter((r) => r.status === 'active').map((r) => r.id),
      ];
    } catch (err) {
      log.warn('spoke persona roster unreadable', { slug, error: err.message });
      throw conversationError(
        503,
        'spoke_roster_unavailable',
        'spoke persona roster is unreadable',
      );
    }
    if (!Array.isArray(list)) return [];
    return [...new Set(list.map((p) => String(p).trim()).filter((p) => PERSONA_RE.test(p)))];
  }

  async tenantExists(slug) {
    const { rows } = await this.pool.query(`SELECT slug FROM tenants WHERE slug = $1`, [slug]);
    return Boolean(rows[0]);
  }

  /**
   * Hub when slug is omitted or is the hub. Otherwise the named spoke, and only a persona
   * on that spoke's gateway roster. The Mattermost thread is not involved here.
   */
  async resolveTarget(persona, slugRaw) {
    if (slugRaw != null && typeof slugRaw !== 'string') {
      throw conversationError(400, 'unknown_persona', 'slug must name a spoke');
    }
    const slug = typeof slugRaw === 'string' ? slugRaw.trim() : '';
    if (!PERSONA_RE.test(persona)) {
      throw conversationError(400, 'unknown_persona', `unknown persona ${persona || '(missing)'}`);
    }
    if (!slug || slug === this.hubSlug) {
      const known = await this.knownHubPersonas();
      if (!known.includes(persona))
        throw conversationError(400, 'unknown_persona', `unknown hub persona ${persona}`);
      return { gateway: 'hub', slug: this.hubSlug, known };
    }
    if (!SLUG_RE.test(slug) || !(await this.tenantExists(slug))) {
      throw conversationError(400, 'unknown_persona', `unknown spoke ${slug}`);
    }
    const known = await this.knownSpokePersonas(slug);
    if (!known.includes(persona))
      throw conversationError(
        400,
        'unknown_persona',
        `unknown spoke persona ${persona} on ${slug}`,
      );
    return { gateway: 'spoke', slug, known };
  }

  /** body.mode: 'turn' (default) or 'chat'. */
  parseMode(raw) {
    if (raw == null || raw === '') return 'turn';
    if (typeof raw !== 'string' || !CONVERSATION_MODES.includes(raw.trim())) {
      throw conversationError(
        400,
        'invalid_mode',
        `mode must be one of ${CONVERSATION_MODES.join(', ')}`,
      );
    }
    return raw.trim();
  }

  /**
   * Chat mode is only for a spoke with Mattermost and a Hub Agent bot. Refused on the hub and on any other spoke
   * (a Teams-only spoke, or one whose Hub Agent is not provisioned) before anything is posted.
   */
  async assertChatTarget(target) {
    if (this.hubChat.provider !== 'mattermost') {
      throw conversationError(
        400,
        'chat_mode_unavailable',
        `mode chat needs a Mattermost hub; this hub's chat is ${this.hubChat.provider}; use mode turn`,
      );
    }
    if (target.gateway !== 'spoke') {
      throw conversationError(
        400,
        'chat_mode_unavailable',
        'mode chat is for a spoke with Mattermost and a Hub Agent; the hub uses mode turn',
      );
    }
    let ok = false;
    if (typeof this.chatSpokes === 'function') {
      try {
        ok = Boolean(await this.chatSpokes(target.slug));
      } catch (err) {
        log.warn('spoke chat signal unreadable', { slug: target.slug, error: err.message });
        ok = false;
      }
    }
    if (!ok) {
      throw conversationError(
        400,
        'chat_mode_unavailable',
        `spoke ${target.slug} has no Mattermost Hub Agent (gateway.channels.mattermost.hubAgent); use mode turn`,
      );
    }
  }

  /** The persona's Mattermost bot username on that spoke: the override map, else the persona id. */
  async personaUsername(slug, persona) {
    if (typeof this.mattermostUsernames !== 'function') return persona;
    try {
      const map = await this.mattermostUsernames(slug);
      const u = map && typeof map[persona] === 'string' ? map[persona] : '';
      return MM_USERNAME_RE.test(u) ? u : persona;
    } catch (err) {
      log.warn('mattermost username overrides unreadable; using the persona id', {
        slug,
        error: err.message,
      });
      return persona;
    }
  }

  /** Contract decision for one spoke. A missing loader refuses. Never reads a credential. */
  async spokeIdentityGate(slug) {
    if (typeof this.spokeIdentities !== 'function') return preflight(null);
    let loaded;
    try {
      loaded = await this.spokeIdentities(slug);
    } catch (err) {
      log.warn('hub agent identity unreadable', { slug, error: err.message });
      return { ok: false, code: 'identity_not_ready', detail: 'hub agent identity is unreadable' };
    }
    if (loaded && typeof loaded.ok === 'boolean') return loaded;
    return preflight(loaded);
  }

  /**
   * Who the stamp names. A hub agent supplies onBehalfOf. The assistant is the
   * human session, named assistant, for that person. An admin-shaped agent name refuses.
   */
  turnAttribution(principal, body, target) {
    const explicit = typeof body?.onBehalfOf === 'string' ? body.onBehalfOf.trim() : '';
    if (principal?.kind === 'hub-agent') {
      if (target.gateway !== 'spoke')
        throw conversationError(403, 'not_hub_admin', 'hub-admin MCP caller required');
      const persona = typeof principal.persona === 'string' ? principal.persona.trim() : '';
      if (!/^[a-z][a-z0-9-]{0,40}$/.test(persona))
        throw conversationError(403, 'not_hub_agent', 'hub agent persona required');
      if (!explicit)
        throw conversationError(
          400,
          'missing_person',
          'onBehalfOf names the person this hub agent acts for',
        );
      return {
        person: explicit,
        subject:
          typeof principal.subject === 'string' && principal.subject.trim()
            ? principal.subject.trim()
            : `hub-agent:${persona}`,
        client: 'hub-agent',
        hubAgent: persona,
        email: explicit,
      };
    }
    const caller = this.assertCaller(principal);
    const person = explicit || personLabel(caller.person);
    if (target.gateway === 'spoke' && !person)
      throw conversationError(
        400,
        'missing_person',
        'the person this turn is for could not be named',
      );
    return {
      ...caller,
      hubAgent: 'assistant',
      email: caller.person,
      person: target.gateway === 'spoke' ? person : caller.person,
    };
  }

  /**
   * Assign one hub persona, or one spoke persona when body.slug names that spoke.
   * Posts the hub thread first. run-turn is issued only after that post succeeds,
   * on the persona's gateway, and only for this caller. Returns the public view, never a credential.
   * A spoke turn is refused before that post when the hub agent identity is not ready.
   */
  async assign(principal, body = {}) {
    const message = typeof body?.message === 'string' ? body.message : '';
    if (!message.trim() || message.length > MAX_RUN_TURN_MESSAGE) {
      throw conversationError(
        400,
        'missing_message',
        `message is required (1-${MAX_RUN_TURN_MESSAGE} chars)`,
      );
    }
    const persona = typeof body?.persona === 'string' ? body.persona.trim() : '';
    const mode = this.parseMode(body?.mode);
    if (body?.channel != null && mode !== 'chat')
      throw conversationError(400, 'invalid_mode', 'channel is only used with mode chat');
    const target = await this.resolveTarget(persona, body?.slug);
    if (mode === 'chat') await this.assertChatTarget(target);
    const caller = this.turnAttribution(principal, body, target);

    // Spoke turns refuse before the hub post and before the directive when the
    // per-spoke hub agent is missing, disabled, revoked, or switched off.
    let stamp = null;
    if (target.gateway === 'spoke') {
      const gate = await this.spokeIdentityGate(target.slug);
      if (!gate.ok) throw conversationError(403, gate.code, gate.detail);
      const stamped = stampTurnActor({
        spoke: target.slug,
        hubAgent: caller.hubAgent,
        person: caller.person,
      });
      if (!stamped.ok) throw conversationError(400, stamped.code, stamped.detail);
      stamp = stamped.value;
    }

    // The directive params are validated before the credential lookup, so a bad channel touches no Mattermost.
    const id = randomUUID();
    const correlationId = `conversation:${id}`;
    const { type, params, sessionKey } =
      mode === 'chat'
        ? await this.chatTurnDirective({
            persona,
            target,
            message,
            person: caller.person,
            channel: body?.channel,
            correlationId,
            id,
            attribution: stamp?.audit,
            hubAgent: stamp,
          })
        : this.runTurnDirective({ persona, target, message, correlationId, id, hubAgent: stamp });
    const cred = await this.hubChat.briefCredential(caller.email);

    const brief = await this.hubChat.postBrief(cred, `${ASSISTANT_MARKER} ${message.trim()}`);
    if (!brief.ok || !brief.postId) {
      throw conversationError(
        502,
        'chat_post_failed',
        scrubSecrets(
          brief.reason || BRIEF_FAILED[this.hubChat.provider] || 'hub chat post failed',
          [cred.token, ...this.chatSecrets()],
        ),
      );
    }
    if (brief.userId !== cred.userId) {
      await this.hubChat.withdraw({
        token: cred.token,
        channelId: brief.channelId,
        postId: brief.postId,
      });
      throw conversationError(
        502,
        'chat_author_mismatch',
        'the hub chat post was not authored as the Hub Admin Assistant',
      );
    }

    await this.pool.query(
      `INSERT INTO conversations (id, person, subject, client, persona, gateway, session_key, correlation_id, thread_id, channel_id, person_user_id, slug, message, mode) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        id,
        caller.email,
        caller.subject,
        caller.client,
        persona,
        target.gateway,
        sessionKey,
        correlationId,
        brief.postId,
        brief.channelId,
        cred.userId,
        target.slug,
        message.trim(),
        mode,
      ],
    );
    await this.audit.append({
      slug: this.hubSlug,
      event: 'conversation.opened',
      actor: actorOf(principal),
      subject: id,
      data: this.auditData(
        {
          person: caller.email,
          client: caller.client,
          persona,
          gateway: target.gateway,
          slug: target.slug,
          conversationId: id,
          threadId: brief.postId,
          sessionKey,
          correlationId,
          mode,
          ...(stamp
            ? {
                hubAgentAudit: stamp.audit,
                hubAgent: stamp.hubAgent,
                onBehalfOf: stamp.onBehalfOf,
                hubAgentIdentity: stamp.identity,
              }
            : {}),
          ...(mode === 'chat'
            ? { spokeBot: params.persona, spokeChannel: params.channel || null }
            : {}),
        },
        [cred.token],
      ),
    });

    try {
      const directive = await this.directives.create(
        target.slug,
        {
          type,
          reason: stamp ? stamp.audit : `hub-admin conversation with ${persona}`,
          ticket: id,
          params,
        },
        principal,
      );
      await this.pool.query(`UPDATE conversations SET directive_id = $2 WHERE id = $1`, [
        id,
        directive.id,
      ]);
    } catch (err) {
      const reason = scrubSecrets(err.message || `${type} failed`, [cred.token]);
      log.warn('conversation directive failed', {
        conversationId: id,
        persona,
        type,
        error: reason,
      });
      await this.audit.append({
        slug: this.hubSlug,
        event: 'conversation.run_turn_failed',
        actor: actorOf(principal),
        subject: id,
        data: this.auditData(
          {
            person: caller.person,
            client: caller.client,
            persona,
            mode,
            conversationId: id,
            threadId: brief.postId,
            error: reason,
          },
          [cred.token],
        ),
      });
      throw conversationError(502, 'run_turn_failed', reason);
    }
    log.info('conversation opened', {
      conversationId: id,
      persona,
      mode,
      gateway: target.gateway,
      slug: target.slug,
      threadId: brief.postId,
      person: caller.email,
      client: caller.client,
      ...(stamp ? { hubAgentAudit: stamp.audit } : {}),
    });
    return conversationView(await this.rowById(id));
  }

  /**
   * One verification turn on a spoke seat's existing channel session. Hub-agent callers only.
   * Does not post to Mattermost and does not open a conversation row. The directive id is what
   * the caller reads back (GET /api/tenants/:slug/directives/:id, or the spoke audit).
   */
  async verifySpoke(principal, slug, body = {}) {
    if (principal?.kind !== 'hub-agent')
      throw conversationError(403, 'not_hub_agent', 'a hub agent runs a spoke verification');
    const persona = typeof body?.persona === 'string' ? body.persona.trim() : '';
    const target = await this.resolveTarget(persona, slug);
    if (target.gateway !== 'spoke')
      throw conversationError(403, 'not_spoke', 'verification runs on a spoke seat');
    const caller = this.turnAttribution(principal, body, target);
    const gate = await this.spokeIdentityGate(target.slug);
    if (!gate.ok) throw conversationError(403, gate.code, gate.detail);
    const stamped = stampTurnActor({
      spoke: target.slug,
      hubAgent: caller.hubAgent,
      person: caller.person,
    });
    if (!stamped.ok) throw conversationError(400, stamped.code, stamped.detail);
    const id = randomUUID();
    let params;
    try {
      params = validateVerifyTurnParams(
        {
          agent: persona,
          message: body?.message,
          surface: body?.surface,
          channel: body?.channel,
          expectTool: body?.expectTool,
          expectTarget: body?.expectTarget,
          expectReply: body?.expectReply,
          timeoutSeconds: body?.timeoutSeconds,
          correlationId: `verify:${id}`,
          hubAgent: stamped.value,
        },
        { allowHubAgentStamp: true },
      );
    } catch (err) {
      throw conversationError(err.status || 400, 'invalid_verify_turn', err.message);
    }
    const directive = await this.directives.create(
      target.slug,
      {
        type: 'verify-turn',
        reason: stamped.value.audit,
        ticket: id,
        params,
      },
      principal,
    );
    await this.audit.append({
      slug: this.hubSlug,
      event: 'verify_turn.opened',
      actor: actorOf(principal),
      subject: directive.id,
      data: this.auditData(
        {
          persona,
          slug: target.slug,
          surface: params.surface,
          channel: params.channel,
          expectTool: params.expectTool,
          expectTarget: params.expectTarget,
          hasExpectReply: Boolean(params.expectReply),
          directiveId: directive.id,
          hubAgentAudit: stamped.value.audit,
          hubAgent: stamped.value.hubAgent,
          onBehalfOf: stamped.value.onBehalfOf,
        },
        [],
      ),
    });
    log.info('verify turn opened', {
      directiveId: directive.id,
      persona,
      slug: target.slug,
      surface: params.surface,
      channel: params.channel,
      expectTool: params.expectTool,
      expectTarget: params.expectTarget,
      hasExpectReply: Boolean(params.expectReply),
      hubAgentAudit: stamped.value.audit,
    });
    return {
      directiveId: directive.id,
      slug: target.slug,
      persona,
      surface: params.surface,
      channel: params.channel,
      expectTool: params.expectTool,
      expectTarget: params.expectTarget,
      status: directive.status,
    };
  }

  /** Turn mode: the existing run-turn on the persona's gateway, in a conversation session. */
  runTurnDirective({
    persona,
    target,
    message,
    correlationId,
    id,
    hubAgent = null,
    sessionKey = null,
  }) {
    const limits = runTurnLimits();
    const params = validateRunTurnParams(
      {
        agent: persona,
        cardId: id,
        boardId: '',
        rule: CONVERSATION_RUN_TURN_RULE,
        message,
        timeoutSeconds: limits.maxTimeoutSeconds,
        tools: [...limits.toolsAllow],
        model: limits.models[0],
        correlationId,
        sessionKey: sessionKey || `agent:${persona}:conversation:${id}`,
        ...(hubAgent ? { hubAgent } : {}),
      },
      { limits, knownAgents: target.known, allowHubAgentStamp: Boolean(hubAgent) },
    );
    return { type: 'run-turn', params, sessionKey: params.sessionKey };
  }

  /**
   * A hub Mattermost mention woke this persona. The thread already exists, so nothing new is
   * posted as the brief. The run-turn uses model `agent` (the seat chain, including a signed-in
   * subscription). onDirectiveComplete posts the reply into threadId.
   */
  async wakeMention({
    persona,
    slug = 'hub',
    message,
    channelName = '',
    author = '',
    threadId,
    channelId,
    postId,
  }) {
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) throw conversationError(400, 'missing_message', 'mention text is required');
    if (!threadId || !channelId)
      throw conversationError(400, 'missing_thread', 'a thread and channel are required');
    const target = await this.resolveTarget(persona, slug || this.hubSlug);
    if (target.gateway !== 'hub')
      throw conversationError(400, 'not_hub', 'a mention route wakes a hub persona');
    // ADR-011 is Mattermost-only: on a Teams hub the hub gateway's msteams channel wakes main itself.
    if (this.hubChat.provider !== 'mattermost')
      throw conversationError(
        400,
        'unsupported_on_hub',
        `mention routing is unsupported on this hub (hub chat ${this.hubChat.provider})`,
      );
    let personUserId = '';
    if (this.assistantToken) {
      const cred = await this.hubChat.briefCredential(author || 'mention-router');
      personUserId = cred.userId;
    } else if (!this.hubChat.personaAccount({ gateway: 'hub', persona })) {
      throw conversationError(
        403,
        'assistant_credential_missing',
        'no hub account can post the persona reply',
      );
    }
    const id = randomUUID();
    const correlationId = `conversation:${id}`;
    const prompt = mentionTurnMessage({ channelName, author, text });
    const sessionKey = `agent:${persona}:mention:${threadId}`;
    const { type, params } = this.runTurnDirective({
      persona,
      target,
      message: prompt,
      correlationId,
      id,
      sessionKey,
    });
    const person = (author || 'mattermost').slice(0, 200);
    await this.pool.query(
      `INSERT INTO conversations (id, person, subject, client, persona, gateway, session_key, correlation_id, thread_id, channel_id, person_user_id, slug, message, mode) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        id,
        person,
        `mattermost:${postId || threadId}`,
        'mention-router',
        persona,
        'hub',
        params.sessionKey,
        correlationId,
        threadId,
        channelId,
        personUserId,
        this.hubSlug,
        text.slice(0, MAX_RUN_TURN_MESSAGE),
        'turn',
      ],
    );
    const directive = await this.directives.create(
      this.hubSlug,
      {
        type,
        reason: `mattermost mention for ${persona}`,
        ticket: id,
        params,
      },
      { requester: 'mention-router' },
    );
    await this.pool.query(`UPDATE conversations SET directive_id = $2 WHERE id = $1`, [
      id,
      directive.id,
    ]);
    await this.audit.append({
      slug: this.hubSlug,
      event: 'conversation.opened',
      actor: 'mention-router',
      subject: id,
      data: this.auditData(
        {
          person,
          client: 'mention-router',
          persona,
          gateway: 'hub',
          slug: this.hubSlug,
          conversationId: id,
          threadId,
          channelId,
          postId: postId || null,
          sessionKey: params.sessionKey,
          correlationId,
          mode: 'turn',
          model: params.model,
        },
        this.chatSecrets(),
      ),
    });
    log.info('mention turn opened', {
      conversationId: id,
      persona,
      threadId,
      directiveId: directive.id,
      model: params.model,
    });
    return { conversationId: id, directiveId: directive.id, threadId, model: params.model };
  }

  /**
   * Chat mode: a chat-turn on the spoke. The attribution is the hub agent audit line. The spoke
   * gateway's Mattermost session is not this label; the sidecar writes the hub-agent stamp on the
   * channel and thread session keys so that turn carries the same actor.
   */
  async chatTurnDirective({
    persona,
    target,
    message,
    person,
    channel,
    correlationId,
    id,
    attribution,
    hubAgent = null,
  }) {
    let params;
    try {
      params = validateChatTurnParams(
        {
          persona: await this.personaUsername(target.slug, persona),
          agent: persona,
          message: message.trim(),
          ...(channel != null && channel !== ''
            ? { channel: typeof channel === 'string' ? channel.trim() : channel }
            : {}),
          attribution: attribution || `${ASSISTANT_MARKER} [hub admin ${person}]`,
          timeoutSeconds: CHAT_TURN_LIMITS.defaultTimeoutSeconds,
          correlationId,
          ...(hubAgent ? { hubAgent } : {}),
        },
        { allowHubAgentStamp: Boolean(hubAgent) },
      );
    } catch (err) {
      throw conversationError(
        400,
        /channel/.test(err.message) ? 'invalid_channel' : 'invalid_chat_turn',
        err.message,
      );
    }
    return {
      type: 'chat-turn',
      params,
      sessionKey: `mattermost:${target.slug}:${persona}:conversation:${id}`,
    };
  }

  /**
   * Persona reply for a conversation run-turn. Sweep and hub-agent completions do not match a
   * row, so they do not post. A hub persona with a configured hub account posts as that
   * account, after a membership check. Anyone else is an attributed assistant relay.
   * A configured account that cannot post is not relayed as the assistant.
   */
  async onDirectiveComplete(directive) {
    try {
      if (!directive) return;
      const chatTurn = directive.type === 'chat-turn';
      if (
        !chatTurn &&
        (directive.type !== 'run-turn' || directive.params?.rule !== CONVERSATION_RUN_TURN_RULE)
      )
        return;
      const row = await this.rowByDirective(directive.id);
      if (!row) return;
      const reply = replyText(directive);
      if (chatTurn) {
        await this.relayChatTurn(row, directive, reply);
        return;
      }
      try {
        await this.relayTurnReply(row, reply);
      } catch (err) {
        log.warn('conversation reply failed', {
          directiveId: directive.id,
          error: scrubSecrets(err.message || 'reply failed', this.chatSecrets()),
        });
      }
      // After the relay, never instead of it: a Teams spoke's own bot tells the tenant what the hub asked (HA08).
      await this.postHubNotice(row, directive, reply);
    } catch (err) {
      log.warn('conversation reply failed', {
        directiveId: directive?.id,
        error: scrubSecrets(err.message || 'reply failed', []),
      });
    }
  }

  /** Turn mode: the persona's own hub account, else an attributed assistant relay. No reply stores an empty one. */
  async relayTurnReply(row, reply) {
    if (!reply) {
      await this.storeReply(row.id, '', null, null);
      return;
    }
    const account = this.personaAccount(row);
    const secrets = [account?.token, ...this.chatSecrets()].filter(Boolean);
    if (account) {
      await this.postAsPersona(row, reply, account, secrets);
      return;
    }
    await this.postRelay(row, reply, secrets);
  }

  /**
   * Teams hub notice (PRD v0.3 H7 / D4, plan HA08): for a turn-mode conversation on a spoke whose fleet values turn
   * on gateway.channels.msteams.hubNotices, issue one `hub-notice` directive on that spoke. Returns the directive,
   * or null when no notice applies or it could not be issued. Never throws: a failure is logged and audited.
   */
  async postHubNotice(row, directive, reply) {
    if (
      !row ||
      (row.mode || 'turn') !== 'turn' ||
      row.gateway !== 'spoke' ||
      !row.slug ||
      row.slug === this.hubSlug
    )
      return null;
    if (typeof this.hubNoticeTarget !== 'function') return null;
    const base = {
      conversationId: row.id,
      spoke: row.slug,
      persona: row.persona,
      person: row.person,
      runTurnDirectiveId: directive.id,
    };
    let target = null;
    try {
      target = await this.hubNoticeTarget(row.slug);
    } catch (err) {
      const error = scrubSecrets(err.message || 'hub notice target unreadable', []);
      log.warn('hub notice target unreadable; no notice posted', {
        conversationId: row.id,
        slug: row.slug,
        error,
      });
      await this.auditHubNotice('conversation.hub_notice_failed', row, { ...base, error });
      return null;
    }
    if (!target) return null;
    try {
      const params = validateHubNoticeParams({
        channel: 'msteams',
        target,
        message: hubNoticeMessage({
          person: row.person,
          persona: row.persona,
          message: row.message,
          reply,
          status: directive.status,
        }),
        correlationId: row.correlation_id || `conversation:${row.id}`,
      });
      const notice = await this.directives.create(
        row.slug,
        {
          type: 'hub-notice',
          reason: `Teams hub notice for hub-admin conversation with ${row.persona} on ${row.slug}`,
          ticket: row.id,
          params,
        },
        { kind: 'conversation', requester: `human:${row.person} via ${row.client || 'unknown'}` },
      );
      await this.auditHubNotice('conversation.hub_notice', row, {
        ...base,
        directiveId: notice.id,
        channel: params.channel,
        target,
      });
      log.info('hub notice issued', {
        conversationId: row.id,
        slug: row.slug,
        directiveId: notice.id,
      });
      return notice;
    } catch (err) {
      const error = scrubSecrets(err.message || 'hub notice failed', this.chatSecrets());
      log.warn('hub notice was not issued', { conversationId: row.id, slug: row.slug, error });
      await this.auditHubNotice('conversation.hub_notice_failed', row, { ...base, target, error });
      return null;
    }
  }

  async auditHubNotice(event, row, data) {
    try {
      await this.audit.append({
        slug: this.hubSlug,
        event,
        actor: 'control-api',
        subject: row.id,
        data: this.auditData(data, this.chatSecrets()),
      });
    } catch (err) {
      log.warn('hub notice audit failed', { conversationId: row.id, event, error: err.message });
    }
  }

  /**
   * chat-turn completion: the Hub Admin Assistant relays the persona's spoke reply (or the failure) into the hub
   * thread with the spoke post ids. The audit row carries the spoke prompt post id (H5).
   */
  async relayChatTurn(row, directive, reply) {
    const result = directive.result && typeof directive.result === 'object' ? directive.result : {};
    const secrets = this.chatSecrets();
    const text = reply || `No reply from ${row.persona} (chat-turn ${directive.status}).`;
    const links = chatTurnLinks(result, row.slug);
    const spoke = {
      mode: 'chat',
      directiveStatus: directive.status,
      spokePromptPostId: typeof result.promptPostId === 'string' ? result.promptPostId : null,
      spokeChannelId: typeof result.channelId === 'string' ? result.channelId : null,
      spokeReplyPostIds: (Array.isArray(result.replies) ? result.replies : [])
        .map((x) => x?.postId)
        .filter((x) => typeof x === 'string')
        .slice(0, 20),
      spokeNewRootPostIds: (Array.isArray(result.newRoots) ? result.newRoots : [])
        .map((x) => x?.postId)
        .filter((x) => typeof x === 'string')
        .slice(0, 20),
      timedOut: result.timedOut === true,
    };
    await this.postRelay(row, text, secrets, { suffix: links, audit: spoke });
  }

  /** Hub-gateway account configured for this persona (Mattermost hubs only). Spoke turns never match. */
  personaAccount(row) {
    return this.hubChat.personaAccount(row);
  }

  async postAsPersona(row, reply, account, secrets) {
    const identity = await this.hubChat.user(account.token);
    if (!identity?.id || identity.id === row.person_user_id) {
      await this.failReply(
        row,
        reply,
        identity
          ? 'persona hub account is the Hub Admin Assistant account'
          : 'persona hub account cannot post',
        secrets,
      );
      return;
    }
    const member = await this.hubChat.ensureChannelMember(
      account.token,
      identity.id,
      row.channel_id,
    );
    if (!member.ok)
      log.warn('persona channel membership was not confirmed', {
        channelId: row.channel_id,
        error: member.reason,
      });
    const posted = await this.hubChat.postInThread({
      token: account.token,
      channelId: row.channel_id,
      threadId: row.thread_id,
      message: reply,
    });
    const authoredAsAssistant = posted.userId && posted.userId === row.person_user_id;
    if (!posted.ok || !posted.postId || posted.userId !== identity.id || authoredAsAssistant) {
      if (posted.postId)
        await this.hubChat.withdraw({
          token: account.token,
          channelId: row.channel_id,
          threadId: row.thread_id,
          postId: posted.postId,
        });
      await this.failReply(
        row,
        reply,
        posted.reason || 'persona reply was not authored by the persona hub account',
        secrets,
      );
      return;
    }
    await this.recordReply(row, reply, posted.postId, secrets, { authorship: 'persona' });
  }

  /**
   * The persona's reply in the brief's thread, by the account that posted the brief (the Hub Admin Assistant on
   * Mattermost, the hub bot on Teams), named `**persona** (where):`.
   */
  async postRelay(row, reply, secrets, { suffix = '', audit = {} } = {}) {
    if (!this.hubChat.canRelay) {
      await this.failReply(
        row,
        reply,
        'persona has no hub account and the assistant cannot relay',
        secrets,
      );
      return;
    }
    const message =
      personaRelayMessage({
        persona: row.persona,
        gateway: row.gateway,
        slug: row.slug,
        hubSlug: this.hubSlug,
        reply,
      }) + (suffix ? `\n\n${suffix}` : '');
    const posted = await this.hubChat.postInThread({
      channelId: row.channel_id,
      threadId: row.thread_id,
      message,
    });
    if (!posted.ok || !posted.postId || posted.userId !== row.person_user_id) {
      if (posted.postId)
        await this.hubChat.withdraw({
          channelId: row.channel_id,
          threadId: row.thread_id,
          postId: posted.postId,
        });
      await this.failReply(
        row,
        reply,
        posted.reason || 'persona relay was not authored by the Hub Admin Assistant',
        secrets,
      );
      return;
    }
    await this.recordReply(row, reply, posted.postId, secrets, {
      authorship: 'relay',
      extra: audit,
    });
  }

  async recordReply(row, reply, replyPostId, secrets, { authorship, extra = {} }) {
    await this.storeReply(row.id, reply, replyPostId, null);
    await this.audit.append({
      slug: this.hubSlug,
      event: 'conversation.replied',
      actor: `persona:${row.persona}`,
      subject: row.id,
      data: this.auditData(
        {
          person: row.person,
          client: row.client,
          persona: row.persona,
          gateway: row.gateway,
          slug: row.slug,
          authorship,
          conversationId: row.id,
          threadId: row.thread_id,
          replyPostId,
          ...extra,
        },
        secrets,
      ),
    });
  }

  async failReply(row, reply, reason, secrets) {
    const safe = scrubSecrets(reason, secrets);
    await this.storeReply(row.id, reply, null, safe);
    await this.noticeFailure(row, secrets);
    await this.audit.append({
      slug: this.hubSlug,
      event: 'conversation.reply_failed',
      actor: `persona:${row.persona}`,
      subject: row.id,
      data: this.auditData(
        {
          person: row.person,
          client: row.client,
          persona: row.persona,
          conversationId: row.id,
          threadId: row.thread_id,
          error: safe,
        },
        secrets,
      ),
    });
    log.warn('persona reply was not posted', {
      conversationId: row.id,
      persona: row.persona,
      error: safe,
    });
  }

  async noticeFailure(row, secrets) {
    if (typeof this.hubChat.failureNotice === 'function') {
      const notice = await this.hubChat.failureNotice(row, FAILURE_NOTICE);
      if (notice && notice.ok === false)
        log.warn('conversation failure notice was not posted', {
          conversationId: row.id,
          error: scrubSecrets(notice.reason || '', secrets),
        });
      return;
    }
    if (!this.notifier?.enabled || typeof this.notifier.postInThread !== 'function') return;
    if (this.assistantToken && this.notifier.token === this.assistantToken) return;
    const cred = await this.credential(row.subject);
    if (cred && this.notifier.token && this.notifier.token === cred.token) return;
    const notice = await this.notifier.postInThread(row.channel_id, row.thread_id, FAILURE_NOTICE);
    if (
      notice?.userId &&
      notice.userId === row.person_user_id &&
      notice.postId &&
      typeof this.notifier.deletePost === 'function'
    ) {
      await this.notifier.deletePost(notice.postId);
    }
    if (notice && notice.ok === false) {
      log.warn('conversation failure notice was not posted', {
        conversationId: row.id,
        error: scrubSecrets(notice.reason || '', secrets),
      });
    }
  }

  async storeReply(id, reply, replyPostId, replyError) {
    await this.pool.query(
      `UPDATE conversations SET reply = $2, reply_post_id = $3, reply_error = $4 WHERE id = $1`,
      [id, reply, replyPostId, replyError],
    );
  }

  auditData(data, secrets) {
    return JSON.parse(scrubSecrets(JSON.stringify(data), secrets));
  }
}
