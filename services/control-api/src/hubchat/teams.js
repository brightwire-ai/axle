// Hub chat on Microsoft Teams (plan unit A11, PRD D9): the hub's one bot registration (Terraform modules/entra,
// Key Vault platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID}, mounted as HUB_MSTEAMS_*) posts through the
// Bot Framework REST API. A root post is a proactive new conversation in a channel; a reply goes to
// `<channel>;messageid=<root>` on the stored serviceUrl. Reads for the hub_chat_* tools use Microsoft Graph with the
// same app (application permissions Team.ReadBasic.All, Channel.ReadBasic.All, ChannelMessage.Read.All).
//
// Targets: the ops and alerts channels come from config (HUB_CHAT_TEAMS_{OPS,ALERTS}_CONVERSATION_ID and
// HUB_CHAT_TEAMS_SERVICE_URL). The first post to a channel writes its conversation reference into hub_chat_targets;
// replies in that channel use the serviceUrl stored there. The client secret and bearer tokens never leave this file:
// failure reasons are scrubbed and results carry ids only.

import { scrubSecrets } from '../chat.js';
import { HttpError } from '../http.js';
import { log } from '../log.js';

export const BOT_FRAMEWORK_SCOPE = 'https://api.botframework.com/.default';
export const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
export const DEFAULT_AUTHORITY_HOST = 'https://login.microsoftonline.com';
export const DEFAULT_GRAPH_URL = 'https://graph.microsoft.com/v1.0';
const GUID_RE = /^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$/;
/** A Teams channel conversation id: 19:<id>@thread.tacv2 (or the older @thread.skype). */
export const TEAMS_CHANNEL_RE = /^19:[A-Za-z0-9_.-]{1,200}@thread\.(tacv2|skype)$/;
const MESSAGE_ID_RE = /^[0-9]{1,20}$/;
const MAX_TEXT = 16_000;

/** Mattermost shortcodes the hub notices use, as the emoji Teams shows. Unknown shortcodes stay as text. */
const EMOJI = Object.freeze({
  globe_with_meridians: '🌐',
  key: '🔑',
  mag: '🔍',
  memo: '📝',
  robot_face: '🤖',
  rocket: '🚀',
  rotating_light: '🚨',
  twisted_rightwards_arrows: '🔀',
  warning: '⚠️',
  white_check_mark: '✅',
  x: '❌',
});

/**
 * Bot text for Teams default text mode: Mattermost shortcodes become emoji and newlines become <br> outside code
 * fences, consecutive table rows and consecutive quote lines (the same rule as the gateway's msteams-line-breaks
 * patch, which Casey's 2026-10-08 A/B settled).
 */
export function teamsText(text) {
  let out = String(text ?? '')
    .slice(0, MAX_TEXT)
    .replace(/(^|[\s(]):([a-z_]+):(?=$|[\s).,:;!?])/g, (all, pre, name) =>
      EMOJI[name] ? `${pre}${EMOJI[name]}` : all,
    );
  if (!out.includes('\n')) return out;
  const lines = out.replace(/\r\n?/g, '\n').split('\n');
  const fenceOf = (line) => {
    const m = /^\s*(`{3,}|~{3,})/.exec(line);
    return m ? m[1] : null;
  };
  const isTableRow = (line) => /^\s*\|/.test(line);
  const isQuote = (line) => /^\s*>/.test(line);
  let fence = null;
  out = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i > 0) {
      const prev = lines[i - 1];
      const keep =
        fence !== null ||
        fenceOf(line) !== null ||
        fenceOf(prev) !== null ||
        (isTableRow(prev) && isTableRow(line)) ||
        (isQuote(prev) && isQuote(line));
      out += keep ? '\n' : '<br>';
    }
    out += line;
    const f = fenceOf(line);
    if (f) {
      if (fence === null) fence = f;
      else if (f[0] === fence[0] && f.length >= fence.length) fence = null;
    }
  }
  return out;
}

/**
 * A thread id on a Teams hub: `<channel conversation id>;messageid=<root message id>` (the Bot Framework conversation
 * id of that thread), or a bare message id with the channel given separately. Returns { channelId, messageId } or null.
 */
export function parseTeamsThread(threadId, channelId = '') {
  const raw = String(threadId ?? '').trim();
  const m = /^(19:[^;]+);messageid=([0-9]{1,20})$/.exec(raw);
  if (m && TEAMS_CHANNEL_RE.test(m[1])) return { channelId: m[1], messageId: m[2] };
  if (MESSAGE_ID_RE.test(raw) && TEAMS_CHANNEL_RE.test(String(channelId || '')))
    return { channelId: String(channelId), messageId: raw };
  return null;
}

export function teamsThreadId(channelId, messageId) {
  return `${channelId};messageid=${messageId}`;
}

/**
 * A Teams channel link (Copy link to channel): https://teams.microsoft.com/l/channel/<encoded 19:...>/<name>?groupId=<team>&tenantId=...
 * Returns { channelId, teamId, name } or null. Not a fetch: the link is parsed only.
 */
export function parseTeamsChannelLink(value) {
  let u;
  try {
    u = new URL(String(value ?? '').trim());
  } catch {
    return null;
  }
  if (
    u.protocol !== 'https:' ||
    !/(^|\.)teams\.(microsoft|cloud\.microsoft)(\.com)?$/.test(u.hostname)
  )
    return null;
  const m = /^\/l\/channel\/([^/]+)(?:\/([^/]*))?/.exec(u.pathname);
  if (!m) return null;
  let channelId;
  let name = '';
  try {
    channelId = decodeURIComponent(m[1]);
    name = m[2] ? decodeURIComponent(m[2]) : '';
  } catch {
    return null;
  }
  if (!TEAMS_CHANNEL_RE.test(channelId)) return null;
  const teamId = u.searchParams.get('groupId') || '';
  return { channelId, teamId: GUID_RE.test(teamId) ? teamId.toLowerCase() : '', name };
}

/** Graph message body to plain text: tags dropped, <br> and block ends as newlines, the common entities decoded. */
export function graphMessageText(body) {
  const content = typeof body?.content === 'string' ? body.content : '';
  if (String(body?.contentType || '').toLowerCase() !== 'html') return content;
  return content
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * hub_chat_targets: one row per Teams channel the hub bot has posted to, keyed by conversation id. `name` is ops or
 * alerts for the configured targets. The row is written on first use; replies read the serviceUrl from it.
 */
export class HubChatTargets {
  constructor({ pool = null } = {}) {
    this.pool = pool;
    this.cache = new Map();
  }

  async get(conversationId) {
    if (this.cache.has(conversationId)) return this.cache.get(conversationId);
    if (!this.pool) return null;
    const { rows } = await this.pool.query(
      `SELECT conversation_id, name, provider, service_url, team_id FROM hub_chat_targets WHERE conversation_id = $1`,
      [conversationId],
    );
    const row = rows[0] || null;
    if (row) this.cache.set(conversationId, row);
    return row;
  }

  /** The stored reference, or a new row from the given defaults (first use). */
  async ensure({ conversationId, name = null, serviceUrl, teamId = null }) {
    const existing = await this.get(conversationId);
    if (existing) return existing;
    const row = {
      conversation_id: conversationId,
      name,
      provider: 'teams',
      service_url: serviceUrl,
      team_id: teamId,
    };
    if (this.pool) {
      try {
        await this.pool.query(
          `INSERT INTO hub_chat_targets (conversation_id, name, provider, service_url, team_id) VALUES ($1,$2,$3,$4,$5)`,
          [conversationId, name, 'teams', serviceUrl, teamId],
        );
      } catch (err) {
        // A concurrent first use stored the same reference; this row is equivalent.
        log.warn('hub chat target was not stored', { conversationId, error: err.message });
      }
    }
    this.cache.set(conversationId, row);
    return row;
  }
}

/**
 * Bot Framework + Graph REST client for the hub bot. Every call returns { ok, status, body, reason } and never
 * throws; the client secret and tokens are scrubbed from every reason.
 */
export class TeamsBotClient {
  constructor({
    appId = '',
    appPassword = '',
    tenantId = '',
    authorityHost = DEFAULT_AUTHORITY_HOST,
    graphUrl = DEFAULT_GRAPH_URL,
    fetchImpl = fetch,
    now = Date.now,
  } = {}) {
    this.appId = String(appId || '').trim();
    this.appPassword = String(appPassword || '');
    this.tenantId = String(tenantId || '').trim();
    this.authorityHost = String(authorityHost || DEFAULT_AUTHORITY_HOST).replace(/\/$/, '');
    this.graphUrl = String(graphUrl || DEFAULT_GRAPH_URL).replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.now = now;
    this.tokens = new Map();
  }

  get credentialPresent() {
    return Boolean(this.appId && this.appPassword && this.tenantId);
  }

  /** The bot's Teams user id (`28:<app id>`): the author of every post this client makes. */
  get botUserId() {
    return this.appId ? `28:${this.appId}` : '';
  }

  secrets() {
    return [this.appPassword, ...[...this.tokens.values()].map((t) => t.token)].filter(
      (s) => typeof s === 'string' && s.length >= 8,
    );
  }

  scrub(text) {
    return scrubSecrets(String(text ?? ''), this.secrets())
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .slice(0, 400);
  }

  async token(scope) {
    const hit = this.tokens.get(scope);
    if (hit && hit.exp - 60_000 > this.now()) return { ok: true, token: hit.token };
    if (!this.credentialPresent)
      return {
        ok: false,
        reason: 'hub Teams bot credential is not configured (platform--hub-msteams--*)',
      };
    try {
      const form = new URLSearchParams({
        client_id: this.appId,
        client_secret: this.appPassword,
        scope,
        grant_type: 'client_credentials',
      });
      const res = await this.fetch(
        `${this.authorityHost}/${encodeURIComponent(this.tenantId)}/oauth2/v2.0/token`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form,
          signal: AbortSignal.timeout(10_000),
        },
      );
      const j = await res.json().catch(() => ({}));
      if (!res.ok || typeof j.access_token !== 'string' || !j.access_token) {
        return {
          ok: false,
          status: res.status,
          reason: this.scrub(`hub Teams bot token -> ${res.status}${j.error ? ` ${j.error}` : ''}`),
        };
      }
      this.tokens.set(scope, {
        token: j.access_token,
        exp: this.now() + Number(j.expires_in || 3600) * 1000,
      });
      return { ok: true, token: j.access_token };
    } catch (err) {
      return { ok: false, reason: this.scrub(err.message || 'hub Teams bot token request failed') };
    }
  }

  async call(scope, method, url, body) {
    const t = await this.token(scope);
    if (!t.ok) return t;
    const path = url.replace(/^https?:\/\/[^/]+/, '');
    try {
      const res = await this.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${t.token}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      let parsed = null;
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }
      if (res.status === 401) this.tokens.delete(scope);
      if (!res.ok)
        return {
          ok: false,
          status: res.status,
          reason: this.scrub(`teams ${method} ${path.split('?')[0]} -> ${res.status}`),
        };
      return { ok: true, status: res.status, body: parsed };
    } catch (err) {
      return { ok: false, reason: this.scrub(err.message || 'teams request failed') };
    }
  }

  bot(method, serviceUrl, path, body) {
    return this.call(
      BOT_FRAMEWORK_SCOPE,
      method,
      `${String(serviceUrl).replace(/\/$/, '')}${path}`,
      body,
    );
  }

  graph(path, method = 'GET', body) {
    return this.call(GRAPH_SCOPE, method, `${this.graphUrl}${path}`, body);
  }

  /** New thread in a channel (proactive). Returns { ok, messageId, reason }. */
  async createRoot({ serviceUrl, channelId, text }) {
    const r = await this.bot('POST', serviceUrl, '/v3/conversations', {
      isGroup: true,
      tenantId: this.tenantId,
      channelData: { channel: { id: channelId }, tenant: { id: this.tenantId } },
      activity: { type: 'message', text: teamsText(text) },
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    const fromId = /;messageid=([0-9]+)$/.exec(String(r.body?.id || ''))?.[1] || '';
    const messageId = String(r.body?.activityId || fromId || '');
    if (!MESSAGE_ID_RE.test(messageId))
      return { ok: false, reason: 'teams did not return the new message id' };
    return { ok: true, messageId };
  }

  /** Reply in the thread rooted at messageId. Returns { ok, messageId, reason }. */
  async reply({ serviceUrl, channelId, rootId, text }) {
    const conversation = encodeURIComponent(teamsThreadId(channelId, rootId));
    const r = await this.bot(
      'POST',
      serviceUrl,
      `/v3/conversations/${conversation}/activities/${encodeURIComponent(rootId)}`,
      {
        type: 'message',
        text: teamsText(text),
        replyToId: rootId,
        conversation: {
          id: teamsThreadId(channelId, rootId),
          isGroup: true,
          conversationType: 'channel',
          tenantId: this.tenantId,
        },
      },
    );
    if (!r.ok) return { ok: false, reason: r.reason };
    const messageId = String(r.body?.id || '');
    if (!MESSAGE_ID_RE.test(messageId))
      return { ok: false, reason: 'teams did not return the reply id' };
    return { ok: true, messageId };
  }

  /** Withdraw (delete) a message this bot posted. */
  async withdraw({ serviceUrl, channelId, rootId, messageId }) {
    const conversation = encodeURIComponent(teamsThreadId(channelId, rootId || messageId));
    const r = await this.bot(
      'DELETE',
      serviceUrl,
      `/v3/conversations/${conversation}/activities/${encodeURIComponent(messageId)}`,
    );
    return { ok: r.ok, reason: r.reason || null };
  }
}

function conversationError(status, code, message) {
  return new HttpError(status, message, { code });
}

/**
 * Conversation transport on a Teams hub (conversations.js). The brief is a root post by the hub bot in the ops
 * channel; the relay and the failure notice are replies in that thread by the same bot. Persona replies are
 * always relays with the `**persona** (hub):` prefix: D9 has one hub bot, not one per persona.
 */
export class TeamsHubChat {
  constructor({
    client,
    targets = new HubChatTargets(),
    serviceUrl = '',
    opsConversationId = '',
    teamId = '',
  }) {
    this.provider = 'teams';
    this.client = client;
    this.targets = targets;
    this.serviceUrl = String(serviceUrl || '').replace(/\/$/, '');
    this.opsConversationId = String(opsConversationId || '').trim();
    this.teamId = String(teamId || '').trim();
    this.assistantToken = '';
  }

  get configured() {
    return Boolean(this.serviceUrl && TEAMS_CHANNEL_RE.test(this.opsConversationId));
  }

  get canRelay() {
    return this.client.credentialPresent && this.configured;
  }

  secrets() {
    return this.client.secrets();
  }

  personaAccount() {
    return null;
  }

  /** The hub bot is the brief's author. A missing credential fails closed before any Teams call. */
  async briefCredential(email) {
    if (!this.client.credentialPresent) {
      const who = typeof email === 'string' && email.includes('@') ? email : 'this hub admin';
      throw conversationError(
        403,
        'assistant_credential_missing',
        `hub admin ${who}: the hub Teams bot credential is not configured (platform--hub-msteams--*); nothing was modified`,
      );
    }
    if (!this.configured)
      throw conversationError(
        409,
        'chat_not_connected',
        'hub Teams ops channel is not configured (controlApi.chat.teams.opsConversationId, serviceUrl)',
      );
    return { token: '', userId: this.client.botUserId };
  }

  async serviceUrlFor(channelId, name = null) {
    const row = await this.targets.ensure({
      conversationId: channelId,
      name,
      serviceUrl: this.serviceUrl,
      teamId: this.teamId || null,
    });
    return row?.service_url || this.serviceUrl;
  }

  /** Root post in the ops channel. postId is the Teams message id (conversations.thread_id). */
  async postBrief(_cred, message) {
    const serviceUrl = await this.serviceUrlFor(this.opsConversationId, 'ops');
    const r = await this.client.createRoot({
      serviceUrl,
      channelId: this.opsConversationId,
      text: message,
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    return {
      ok: true,
      postId: r.messageId,
      channelId: this.opsConversationId,
      userId: this.client.botUserId,
      reason: null,
    };
  }

  async postInThread({ channelId, threadId, message }) {
    const serviceUrl = await this.serviceUrlFor(channelId);
    const r = await this.client.reply({ serviceUrl, channelId, rootId: threadId, text: message });
    if (!r.ok) return { ok: false, reason: r.reason };
    return {
      ok: true,
      postId: r.messageId,
      userId: this.client.botUserId,
      channelId,
      reason: null,
    };
  }

  async withdraw({ channelId, threadId = null, postId }) {
    if (!postId) return { ok: false };
    const serviceUrl = await this.serviceUrlFor(channelId);
    return this.client.withdraw({
      serviceUrl,
      channelId,
      rootId: threadId || postId,
      messageId: postId,
    });
  }

  /** The failure notice is the hub bot's own reply: there is no separate platform account on Teams. */
  async failureNotice(row, text) {
    return this.postInThread({ channelId: row.channel_id, threadId: row.thread_id, message: text });
  }
}

/**
 * HubNotifier on Teams: root posts by the hub bot in one channel (ops or alerts). Same surface as
 * MattermostNotifier.post: { ok, postId } and never throws. Props are Mattermost post props and are not sent.
 */
export class TeamsNotifier {
  constructor({
    client,
    targets = new HubChatTargets(),
    serviceUrl = '',
    conversationId = '',
    name = 'ops',
    teamId = '',
  }) {
    this.provider = 'teams';
    this.client = client;
    this.targets = targets;
    this.serviceUrl = String(serviceUrl || '').replace(/\/$/, '');
    this.conversationId = String(conversationId || '').trim();
    this.name = name;
    this.teamId = teamId;
  }

  get enabled() {
    return Boolean(
      this.client?.credentialPresent &&
        this.serviceUrl &&
        TEAMS_CHANNEL_RE.test(this.conversationId),
    );
  }

  async post(message) {
    if (!this.enabled) return { ok: false, reason: 'disabled' };
    try {
      const row = await this.targets.ensure({
        conversationId: this.conversationId,
        name: this.name,
        serviceUrl: this.serviceUrl,
        teamId: this.teamId || null,
      });
      const r = await this.client.createRoot({
        serviceUrl: row?.service_url || this.serviceUrl,
        channelId: this.conversationId,
        text: message,
      });
      if (!r.ok) {
        log.warn('chat post failed', { provider: 'teams', target: this.name, error: r.reason });
        return { ok: false, reason: r.reason };
      }
      return { ok: true, postId: r.messageId };
    } catch (err) {
      const reason = this.client.scrub(err.message || 'teams post failed');
      log.warn('chat post failed', { provider: 'teams', target: this.name, error: reason });
      return { ok: false, reason };
    }
  }
}
