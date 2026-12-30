// Hub Mattermost proxy for Axle MCP (docs/runbooks/axle-mcp-hub-mattermost.md).
//
// mcp-axle does not hold Mattermost credentials. A hub-admin calls a typed
// mattermost_* tool. Writes use HUB_MATTERMOST_ASSISTANT_TOKEN (the Hub Admin
// Assistant account) and fail closed when it is unset. Reads use that token
// when set, otherwise the caller's PAT from hub_chat_credentials (Keycloak
// subject → token + mattermost_user_id). The shared MATTERMOST_BOT_TOKEN is
// never used. A channel is usable only when it is a public or private channel
// on the configured hub team and the acting account is a member. Direct and
// group messages are refused. Spoke principals cannot use this edge.
// Channel create/add-member also admit the hub main admin agent, using only
// its existing persona account token; all other tools retain human-only auth.

import {
  ASSISTANT_MATTERMOST_WRITE_TOOLS,
  isRestrictedAssistantPrincipal,
} from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { mattermostCall } from './chat.js';
import { HttpError } from './http.js';
import {
  assertMattermostArguments,
  assistantCredentialMissingMessage,
  HUB_MATTERMOST_CHANNEL_ACCESS,
  HUB_MATTERMOST_CLIENTS,
  HUB_MATTERMOST_POLICY_VERSION,
  hubMattermostTool,
  humanCredentialMissingMessage,
  humanWritesOffMessage,
} from './hub-mattermost-contract.js';
import { log } from './log.js';
import { redactSecrets } from './redact.js';
import { rememberCardsInText } from './thread-loop.js';

const INDEX_TTL_MS = 15_000;
const ID_KEYS = ['postId', 'channelId', 'rootId', 'userId', 'teamId'];
// Channel history is paged newest-first. Search is not used: the mention index
// lags, and `@username` tokenization misses a literal word match. Five pages
// is 1000 posts per member channel, which covers a periodic scan.
const CHANNEL_DENIED = 'channel is not a hub team channel this account belongs to';
const POST_DENIED = 'post is not in a hub team channel this account belongs to';
const MEMBER_CHANNEL_TYPES = new Set(['O', 'P']);
const POSTS_PER_PAGE = 200;
const POSTS_MAX_PAGES = 5;
const MENTION_LIMIT_DEFAULT = 50;
const THREAD_QUIET_HOURS_DEFAULT = 48;
const THREAD_LOOKBACK_DAYS_DEFAULT = 14;
const THREAD_LIMIT_DEFAULT = 50;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const EXCERPT_CHARS = 280;
const CARD_URL_RE = /\/cards\/(\d{6,32})\b/g;
const PULL_URL_RE = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,7}\b/g;
// card.needs_admin plus each card.* event cardEventRow is called with.
// check-run.failure and pr.green are card rows too, but they are not card.* events.
const OPS_POST_EVENTS = new Set([
  'card.needs_admin',
  'card.report',
  'card.comment',
  'card.mention',
  'card.stall',
  'card.no-report',
  'card.review-wait',
  'card.issue',
  'card.followup',
]);

/**
 * Root posts created after sinceMs whose thread has been quiet for at least
 * quietHours, quietest first. `posts` is raw channel history (roots and
 * replies). Last activity is the latest of the root, Mattermost's
 * last_reply_at, and any reply seen. Pure.
 */
export function quietThreads(posts, { sinceMs, nowMs, quietHours, meId }) {
  const roots = new Map();
  const replies = new Map();
  for (const post of posts) {
    if (!post?.id || Number(post.delete_at) > 0) continue;
    if (post.root_id) {
      const list = replies.get(String(post.root_id)) || [];
      list.push(post);
      replies.set(String(post.root_id), list);
    } else if (Number(post.create_at) > sinceMs && !post.type) {
      roots.set(String(post.id), post);
    }
  }
  const out = [];
  for (const [rootId, root] of roots) {
    const seen = (replies.get(rootId) || []).sort(
      (a, b) => Number(a.create_at) - Number(b.create_at),
    );
    const lastSeen = seen[seen.length - 1] || null;
    const createAt = Number(root.create_at);
    const lastReplyAt = Number(root.last_reply_at) || 0;
    const lastActivityAt = Math.max(
      createAt,
      lastReplyAt,
      lastSeen ? Number(lastSeen.create_at) : 0,
    );
    const quiet = Math.floor((nowMs - lastActivityAt) / HOUR_MS);
    if (quiet < quietHours) continue;
    const lastKnown =
      lastSeen && Number(lastSeen.create_at) >= lastActivityAt
        ? lastSeen
        : seen.length || lastReplyAt > createAt
          ? null
          : root;
    const lastUserId = lastKnown ? String(lastKnown.user_id || '') : '';
    const text = [root, ...seen]
      .map((post) => (typeof post.message === 'string' ? post.message : ''))
      .join('\n');
    out.push({
      rootId,
      rootUserId: String(root.user_id || ''),
      createAt,
      lastActivityAt,
      quietHours: quiet,
      replyCount: Math.max(Number(root.reply_count) || 0, seen.length),
      lastUserId,
      lastByMe: Boolean(meId) && lastUserId === String(meId),
      excerpt: redactSecrets(String(root.message || '').slice(0, EXCERPT_CHARS)).text,
      cardIds: [...new Set([...text.matchAll(CARD_URL_RE)].map((m) => m[1]))],
      pullUrls: [...new Set(text.match(PULL_URL_RE) || [])],
    });
  }
  return out.sort(
    (a, b) => a.lastActivityAt - b.lastActivityAt || a.rootId.localeCompare(b.rootId),
  );
}

/**
 * Posts in one channel's history that @mention username, skipping posts by an
 * answerer. A mention is answered when an answerer posted later in the same
 * thread (a reply to it, or a later reply under its root). Pure.
 */
export function mentionsIn(posts, { username, answerers, sinceMs = null }) {
  const byRoot = new Map();
  for (const post of posts) {
    const rootId = post.root_id ? String(post.root_id) : '';
    if (!rootId) continue;
    const list = byRoot.get(rootId) || [];
    list.push(post);
    byRoot.set(rootId, list);
  }
  const out = [];
  for (const post of posts) {
    if (answerers.has(String(post.user_id || ''))) continue;
    const created = Number(post.create_at);
    if (!Number.isFinite(created)) continue;
    if (sinceMs != null && created <= sinceMs) continue;
    if (!messageMentionsUsername(post.message, username)) continue;
    const rootId = post.root_id ? String(post.root_id) : String(post.id);
    const answered = (byRoot.get(rootId) || []).some(
      (reply) => Number(reply.create_at) > created && answerers.has(String(reply.user_id || '')),
    );
    out.push({ post, created, answered });
  }
  return out;
}

/**
 * True when message contains @username as a whole handle. The match is
 * case-insensitive. A longer handle (@username-extra) and an email local-part
 * do not count. Username characters are letters, digits, `.`, `_`, and `-`.
 */
export function messageMentionsUsername(message, username) {
  if (typeof message !== 'string' || typeof username !== 'string' || username.length === 0)
    return false;
  const hay = message.toLowerCase();
  const token = `@${username.toLowerCase()}`;
  let from = 0;
  while (from <= hay.length - token.length) {
    const at = hay.indexOf(token, from);
    if (at < 0) return false;
    const before = at === 0 ? '' : hay[at - 1];
    const after = at + token.length >= hay.length ? '' : hay[at + token.length];
    const beforeOk = before === '' || !/[a-z0-9._-]/.test(before);
    const afterOk = after === '' || !/[a-z0-9._-]/.test(after);
    if (beforeOk && afterOk) return true;
    from = at + 1;
  }
  return false;
}

/** ISO-8601 or epoch milliseconds. The bound is exclusive (posts strictly after it). */
export function parseMattermostSince(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) {
      throw new HttpError(400, 'since must be an ISO timestamp or epoch milliseconds');
    }
    return value;
  }
  const text = String(value ?? '').trim();
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new HttpError(400, 'since must be an ISO timestamp or epoch milliseconds');
    }
    return n;
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms))
    throw new HttpError(400, 'since must be an ISO timestamp or epoch milliseconds');
  return ms;
}

/**
 * Hub Admin Assistant identity. A missing token fails closed and does not call
 * lookupUser. mattermost_post, mattermost_reply, and hub_conversation all use
 * this. lookupUser(token) returns { id, username } or throws.
 */
export async function loadAssistantIdentity({ token, lookupUser, email }) {
  const trimmed = String(token || '').trim();
  if (!trimmed) {
    throw new HttpError(403, assistantCredentialMissingMessage(email), {
      code: 'assistant_credential_missing',
    });
  }
  const me = await lookupUser(trimmed);
  if (!me?.id || typeof me.username !== 'string' || !me.username) {
    throw new HttpError(502, 'Hub Admin Assistant Mattermost user lookup failed', {
      code: 'assistant_lookup_failed',
    });
  }
  return { token: trimmed, userId: String(me.id), username: String(me.username) };
}

function sanitize(message, secrets = []) {
  let out = String(message || 'mattermost call failed')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/x-api-key[^,;\s]*/gi, 'x-api-key=[REDACTED]');
  for (const secret of [...secrets]
    .filter((s) => typeof s === 'string' && s.length >= 8)
    .sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out.slice(0, 400);
}

export function mattermostAuditFields(args) {
  return Object.keys(args || {})
    .filter((key) => !ID_KEYS.includes(key))
    .sort();
}

/** Ids and the responder name for a failed call. Message text stays out of the audit. */
function auditTarget(args) {
  if (!args || typeof args !== 'object') return {};
  const out = {};
  for (const key of ['postId', 'channel', 'responder', 'cardId', 'eventId']) {
    if (typeof args[key] === 'string' && args[key]) out[key] = args[key];
  }
  return out;
}

/** True when the message carries the card id as a whole token, not inside a longer id. */
function messageNamesCard(message, cardId) {
  const text = typeof message === 'string' ? message : '';
  if (!cardId) return false;
  let at = text.indexOf(cardId);
  while (at !== -1) {
    const before = text[at - 1] || '';
    const after = text[at + cardId.length] || '';
    if (!/[A-Za-z0-9]/.test(before) && !/[A-Za-z0-9]/.test(after)) return true;
    at = text.indexOf(cardId, at + 1);
  }
  return false;
}

function publicChannel(channel) {
  if (!channel || typeof channel !== 'object') return null;
  return {
    id: String(channel.id || ''),
    name: String(channel.name || ''),
    displayName: String(channel.display_name || channel.displayName || ''),
    type: String(channel.type || ''),
    teamId: channel.team_id ? String(channel.team_id) : undefined,
  };
}

/**
 * A hub channel this account may use: public (O) or private (P) on `teamId`,
 * not deleted. Direct (D) and group (G) messages are not hub team channels.
 * Returns null when the row must be ignored.
 */
export function memberHubChannel(channel, teamId) {
  if (!channel || typeof channel !== 'object') return null;
  const type = String(channel.type || '');
  if (!MEMBER_CHANNEL_TYPES.has(type)) return null;
  if (!teamId || String(channel.team_id || '') !== String(teamId)) return null;
  if (Number(channel.delete_at) > 0) return null;
  const row = publicChannel(channel);
  if (!row?.id || !row.name) return null;
  return row;
}

function isOpsEventPost(raw, cred, channel, { eventId, cardId, queuePostId }) {
  return Boolean(
    raw?.id &&
      !raw.root_id &&
      String(raw.channel_id || '') === channel.id &&
      String(raw.user_id || '') === String(cred.userId) &&
      raw.props?.axle_event_id === eventId &&
      raw.props?.axle_card_id === cardId &&
      raw.props?.axle_queue_post_id === queuePostId,
  );
}

function publicPost(post) {
  if (!post || typeof post !== 'object') return null;
  return {
    id: String(post.id || ''),
    channelId: String(post.channel_id || ''),
    userId: String(post.user_id || ''),
    rootId: post.root_id ? String(post.root_id) : '',
    createAt: post.create_at ?? null,
    message: typeof post.message === 'string' ? post.message : '',
  };
}

export class HubMattermost {
  /**
   * credentials: { credential(subject) -> Promise<{ token, userId }|null> }.
   * config.url / config.team come from hub chat (MATTERMOST_URL / MATTERMOST_TEAM).
   * botToken is intentionally not accepted.
   */
  constructor({
    slug = 'hub',
    config,
    audit,
    credentials = null,
    fetchImpl = fetch,
    now = Date.now,
    mentionGuard = null,
    loopGuard = null,
    decisionGuard = null,
    threadBindings = null,
    assistantSessions = null,
  }) {
    this.slug = slug || 'hub';
    this.config = {
      enabled: config?.enabled === true,
      allowWrites: config?.allowWrites === true,
      humanWrites: config?.humanWrites === true,
      url: String(config?.url || '').replace(/\/$/, ''),
      team: String(config?.team || ''),
      assistantToken: String(config?.assistantToken || '').trim(),
      agentToken: String(
        config?.personaAccounts?.find((account) => account.persona === 'main')?.token || '',
      ).trim(),
    };
    this.auditStream = audit;
    this.credentials = credentials;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.mentionGuard = mentionGuard;
    // MentionLoopGuard: an assistant reply that mentions a hub agent is checked against the thread.
    this.loopGuard = loopGuard;
    this.decisionGuard = decisionGuard;
    this.threadBindings = threadBindings;
    this.assistantSessions = assistantSessions;
    this.memberIndexes = new Map();
    this.me = null;
    this.meToken = '';
    this.meAt = 0;
  }

  assertCaller(principal, name) {
    if (
      principal?.kind === 'hub-agent' &&
      principal.slug === this.slug &&
      principal.persona === 'main' &&
      principal.role === 'admin' &&
      ['mattermost_create_channel', 'mattermost_add_channel_member'].includes(name)
    )
      return;
    if (isRestrictedAssistantPrincipal(principal)) return;
    if (principal?.kind !== 'human' || principal.role !== 'hub-admin') {
      throw new HttpError(403, 'hub-admin principal with hub binding required');
    }
    if (principal.binding !== 'hub') {
      throw new HttpError(403, 'spoke principals cannot use hub Mattermost on this edge');
    }
    if (!HUB_MATTERMOST_CLIENTS.includes(principal.client)) {
      throw new HttpError(403, 'hub mattermost requires an Axle MCP client');
    }
    if (!principal.email || !principal.subject)
      throw new HttpError(403, 'hub-admin principal with hub binding required');
  }

  async record(principal, data) {
    if (!this.auditStream) return;
    const outcome =
      data.outcome === 'ok'
        ? 'hub.mattermost.call'
        : data.outcome === 'error'
          ? 'hub.mattermost.error'
          : 'hub.mattermost.denied';
    try {
      await this.auditStream.append({
        slug: this.slug,
        event: outcome,
        actor: actorOf(principal),
        subject: data.tool || '',
        data: {
          ...data,
          email: typeof principal?.email === 'string' ? principal.email : '',
          oidcSubject: typeof principal?.subject === 'string' ? principal.subject : '',
        },
      });
    } catch (err) {
      log.error('hub mattermost audit failed', { tool: data.tool, error: err.message });
    }
  }

  chatConfigured() {
    return Boolean(this.config.url && this.config.team);
  }

  async loadCredential(principal) {
    if (!this.credentials || typeof this.credentials.credential !== 'function') return null;
    try {
      return await this.credentials.credential(principal.subject);
    } catch (err) {
      throw new HttpError(502, sanitize(err.message));
    }
  }

  async mm(cred, method, path, body) {
    const result = await mattermostCall({
      url: this.config.url,
      token: cred.token,
      method,
      path,
      body,
      fetchImpl: this.fetchImpl,
    });
    if (!result.ok)
      throw new HttpError(502, sanitize(result.reason || 'mattermost call failed', [cred.token]));
    return result.body;
  }

  /**
   * Public and private channels on the hub team for this credential's user.
   * The index is keyed by Mattermost user id so one admin's membership is
   * never reused for another. A miss refreshes once.
   */
  async memberIndex(cred, force = false) {
    const me = await this.currentUser(cred.token);
    if (String(cred.userId) !== me.id) {
      throw new HttpError(502, 'mattermost user did not match the hub credential');
    }
    const cached = this.memberIndexes.get(me.id);
    if (!force && cached && this.now() - cached.at < INDEX_TTL_MS) return cached;
    const team = await this.mm(cred, 'GET', `/teams/name/${encodeURIComponent(this.config.team)}`);
    if (!team?.id || String(team.name || '') !== this.config.team) {
      throw new HttpError(502, 'mattermost team lookup failed');
    }
    const teamId = String(team.id);
    const listed = await this.mm(
      cred,
      'GET',
      `/users/me/teams/${encodeURIComponent(teamId)}/channels`,
    );
    if (!Array.isArray(listed)) throw new HttpError(502, 'mattermost channel list failed');
    const byName = new Map();
    const byId = new Map();
    for (const channel of listed) {
      const row = memberHubChannel(channel, teamId);
      if (!row || byId.has(row.id)) continue;
      byName.set(row.name, row);
      byId.set(row.id, row);
    }
    const index = { at: this.now(), teamId, byName, byId };
    this.memberIndexes.set(me.id, index);
    return index;
  }

  async requireChannelByName(cred, name) {
    let index = await this.memberIndex(cred);
    if (index.byName.has(name)) return index.byName.get(name);
    index = await this.memberIndex(cred, true);
    const channel = index.byName.get(name);
    if (!channel) throw new HttpError(403, CHANNEL_DENIED);
    return channel;
  }

  async requireChannelById(cred, channelId) {
    const id = String(channelId);
    let index = await this.memberIndex(cred);
    if (index.byId.has(id)) return index.byId.get(id);
    index = await this.memberIndex(cred, true);
    const channel = index.byId.get(id);
    if (!channel) throw new HttpError(403, CHANNEL_DENIED);
    return channel;
  }

  async requirePostInMemberChannel(cred, postId) {
    const result = await mattermostCall({
      url: this.config.url,
      token: cred.token,
      method: 'GET',
      path: `/posts/${encodeURIComponent(postId)}`,
      fetchImpl: this.fetchImpl,
    });
    if (!result.ok) {
      if (result.status === 403 || result.status === 404) throw new HttpError(403, POST_DENIED);
      throw new HttpError(502, sanitize(result.reason || 'mattermost call failed', [cred.token]));
    }
    const raw = result.body;
    if (!raw?.id || !raw.channel_id) throw new HttpError(403, POST_DENIED);
    // The post is fetched to learn its channel. The body is returned only after
    // that channel is in this account's hub-team membership. A direct message,
    // a group message, another team, or a channel this account has not joined
    // stops here, and the thread is not read.
    const channel = await this.requireChannelById(cred, raw.channel_id);
    return { post: publicPost(raw), channel, raw };
  }

  /**
   * Admit an event-bound ops post: one root in the policy ops channel for a claimed
   * originless card event that has no origin thread. Every refusal happens before
   * Mattermost is written. Returns the queue row and the responder that holds it.
   */
  async admitOpsEventPost(principal, args) {
    const guard = this.mentionGuard;
    const store = guard?.store;
    if (
      !store ||
      (!store.locate && !store.get) ||
      !guard.beginReply ||
      !guard.finishReply ||
      !guard.cancelReply ||
      !guard.responderFilter
    ) {
      throw new HttpError(503, 'event-bound ops post refused: mention queue is not configured');
    }
    if (guard.reapClaims) await guard.reapClaims();
    const row = store.locate
      ? await store.locate({ postId: args.eventId })
      : await store.get(args.eventId);
    const caps = row?.caps && typeof row.caps === 'object' ? row.caps : {};
    const eventIds = Array.isArray(caps.eventIds) ? caps.eventIds : [row?.postId];
    if (
      !row ||
      row.kind !== 'event' ||
      !OPS_POST_EVENTS.has(caps.event) ||
      !caps.cardId ||
      String(caps.cardId) !== args.cardId ||
      !eventIds.includes(args.eventId)
    ) {
      throw new HttpError(
        409,
        'event-bound ops post refused: cardId and eventId do not name an originless card event',
      );
    }
    if (row.rootResolved !== false || caps.origin) {
      throw new HttpError(
        409,
        'event-bound ops post refused: the event has an origin thread; reply in that thread',
      );
    }
    const responder = guard.responderFilter(principal, args.responder || '');
    if (!responder) throw new HttpError(400, 'responder is required');
    if (!row.responder || row.responder !== responder) {
      throw new HttpError(
        409,
        'event-bound ops post refused: the event is not claimed by this responder',
      );
    }
    const delivered = row.replyPostId && row.replyPostId !== 'pending' ? row.replyPostId : '';
    const claimed = row.status === 'acked' || row.status === 'waking';
    if (!claimed && !(row.status === 'handled' && delivered)) {
      throw new HttpError(
        409,
        'event-bound ops post refused: the event is not claimed by this responder',
      );
    }

    const policy = guard.hubAdminPolicy;
    let loaded = null;
    if (policy?.enabled) {
      try {
        loaded = await policy.load();
      } catch {
        loaded = null;
      }
    }
    const ops =
      loaded?.valid === true && !loaded.stale && typeof loaded.policy?.channels?.ops === 'string'
        ? loaded.policy.channels.ops
        : '';
    if (!ops) {
      throw new HttpError(
        409,
        'event-bound ops post refused: hub admin policy is unavailable or names no ops channel',
      );
    }
    if (args.channel !== ops) {
      throw new HttpError(
        403,
        'event-bound ops post refused: the channel is not the policy ops channel',
      );
    }
    if (!messageNamesCard(args.message, args.cardId)) {
      throw new HttpError(400, 'event-bound ops post requires the card id in the message');
    }
    return { row, responder };
  }

  /**
   * The ops post already recorded for an event. A stored id that is not a root
   * in the ops channel (a thread reply or a closing notice) is refused.
   */
  async reusedOpsEventPost(cred, channel, replyPostId, expected) {
    let post = null;
    let raw = null;
    try {
      ({ post, raw } = await this.requirePostInMemberChannel(cred, replyPostId));
    } catch (err) {
      if (!(err instanceof HttpError) || err.status !== 403) throw err;
    }
    if (!post || !isOpsEventPost(raw, cred, channel, expected)) {
      throw new HttpError(
        409,
        'event-bound ops post refused: the event is already handled without an ops post',
      );
    }
    return {
      postId: post.id,
      channelId: channel.id,
      channelName: channel.name,
      userId: cred.userId,
      reused: true,
    };
  }

  /**
   * Look up a previously accepted event-bound ops post by its durable Mattermost
   * props, paginating recent channel history. Returns the post only when it is
   * a root in `channel` authored by the acting assistant account and tagged with
   * the exact event, card, and queue row.
   */
  async findDeliveredOpsEventPost(cred, channel, expected) {
    const perPage = 100;
    for (let page = 0; page < 10; page += 1) {
      const data = await this.mm(
        cred,
        'GET',
        `/channels/${encodeURIComponent(channel.id)}/posts?page=${page}&per_page=${perPage}`,
      );
      const posts = data?.posts && typeof data.posts === 'object' ? data.posts : {};
      const ordered = Array.isArray(data?.order)
        ? data.order.map((id) => posts[id])
        : Object.values(posts);
      const match = ordered.find((p) => isOpsEventPost(p, cred, channel, expected));
      if (match) return publicPost(match);
      if (ordered.length < perPage) break;
    }
    return null;
  }

  statusView({ credentialPresent }) {
    return {
      policyVersion: HUB_MATTERMOST_POLICY_VERSION,
      tenant: this.slug,
      configured: this.chatConfigured(),
      credentialPresent: credentialPresent === true,
      edgeEnabled: this.config.enabled,
      edgeWritesEnabled: this.config.allowWrites,
      humanWrites: this.config.humanWrites,
      channelAccess: HUB_MATTERMOST_CHANNEL_ACCESS,
      // Reads use the assistant account when the token is set, otherwise the
      // caller's PAT. Writes never use the per-person path.
      authorship: this.config.assistantToken ? 'assistant' : 'per-person',
      usesBotToken: false,
    };
  }

  async currentUser(token) {
    if (this.me && this.meToken === token && this.now() - this.meAt < INDEX_TTL_MS) return this.me;
    const me = await this.mm({ token }, 'GET', '/users/me');
    if (!me?.id || typeof me.username !== 'string' || !me.username) {
      throw new HttpError(502, 'mattermost user lookup failed');
    }
    const user = { id: String(me.id), username: String(me.username) };
    this.me = user;
    this.meToken = token;
    this.meAt = this.now();
    return user;
  }

  /** Same identity mattermost_post uses. Missing token fails closed. */
  assistantCredential(email) {
    return loadAssistantIdentity({
      token: this.config.assistantToken,
      email,
      lookupUser: (token) => this.currentUser(token),
    });
  }

  async requireHumanCredential(principal, { forWrite }) {
    if (forWrite && !this.config.humanWrites) {
      throw new HttpError(403, humanWritesOffMessage(principal.email));
    }
    if (forWrite || this.config.assistantToken) return this.assistantCredential(principal.email);
    const cred = await this.loadCredential(principal);
    if (!cred?.token || !cred.userId) {
      throw new HttpError(403, humanCredentialMissingMessage(principal.email));
    }
    return cred;
  }

  permalinkFor(postId) {
    if (!this.config.url || !this.config.team || !postId) return '';
    return `${this.config.url}/${encodeURIComponent(this.config.team)}/pl/${encodeURIComponent(postId)}`;
  }

  /**
   * Newest-first pages from one channel. `sinceMs` is forwarded and applied
   * again by the caller on create_at, because Mattermost builds differ on
   * whether `since` filters create time or update time.
   */
  async postsInChannel(cred, channelId, sinceMs) {
    const found = [];
    const seen = new Set();
    for (let page = 0; page < POSTS_MAX_PAGES; page += 1) {
      const params = new URLSearchParams({ page: String(page), per_page: String(POSTS_PER_PAGE) });
      if (sinceMs != null) params.set('since', String(sinceMs));
      const body = await this.mm(
        cred,
        'GET',
        `/channels/${encodeURIComponent(channelId)}/posts?${params}`,
      );
      const order = Array.isArray(body?.order) ? body.order.map(String) : [];
      const posts = body?.posts && typeof body.posts === 'object' ? body.posts : {};
      if (!order.length) break;
      let added = 0;
      let allOlder = sinceMs != null;
      for (const id of order) {
        if (seen.has(id)) continue;
        seen.add(id);
        added += 1;
        const post = posts[id];
        if (!post?.id) continue;
        const created = Number(post.create_at);
        if (sinceMs != null && Number.isFinite(created) && created <= sinceMs) continue;
        if (Number.isFinite(created)) allOlder = false;
        if (Number(post.delete_at) > 0) continue;
        found.push(post);
      }
      if (added === 0 || order.length < POSTS_PER_PAGE || allOlder) break;
    }
    return found;
  }

  async userByName(cred, username) {
    const result = await mattermostCall({
      url: this.config.url,
      token: cred.token,
      method: 'GET',
      path: `/users/username/${encodeURIComponent(username)}`,
      fetchImpl: this.fetchImpl,
    });
    if (result.status === 404) throw new HttpError(404, 'no mattermost user has that username');
    if (!result.ok)
      throw new HttpError(502, sanitize(result.reason || 'mattermost call failed', [cred.token]));
    const user = result.body;
    if (Number(user?.delete_at) > 0) throw new HttpError(403, 'mattermost user is deactivated');
    if (!user?.id || typeof user.username !== 'string' || !user.username)
      throw new HttpError(502, 'mattermost user lookup failed');
    return { id: String(user.id), username: String(user.username) };
  }

  async usernamesFor(cred, ids) {
    const unique = [...new Set(ids.filter(Boolean))];
    const out = new Map();
    if (!unique.length) return out;
    const users = await this.mm(cred, 'POST', '/users/ids', unique);
    const list = Array.isArray(users) ? users : [];
    for (const user of list) {
      if (user?.id && typeof user.username === 'string' && user.username)
        out.set(String(user.id), user.username);
    }
    return out;
  }

  /**
   * body: { name, arguments }. Returns the tool document. Throws HttpError.
   * Never echoes message text into audit.
   */
  async call(principal, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be a JSON object');
    const extra = Object.keys(body).filter((key) => key !== 'name' && key !== 'arguments');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const name = body.name;
    const tool = hubMattermostTool(name);
    const rawArgs = body.arguments == null ? {} : body.arguments;
    const base = { tool: typeof name === 'string' ? name : '', tier: tool?.tier || 'unknown' };
    let args = rawArgs;

    const deny = async (status, message) => {
      await this.record(principal, {
        ...base,
        outcome: 'denied',
        reason: message,
        ...auditTarget(args),
      });
      throw new HttpError(status, message);
    };

    try {
      this.assertCaller(principal, name);
    } catch (err) {
      await this.record(principal, { ...base, outcome: 'denied', reason: err.message });
      throw err;
    }
    if (!tool) return deny(404, 'unknown mattermost tool');
    const restrictedAssistant = isRestrictedAssistantPrincipal(principal);
    if (
      restrictedAssistant &&
      tool.tier === 'write' &&
      !ASSISTANT_MATTERMOST_WRITE_TOOLS.includes(name)
    ) {
      return deny(403, 'assistant restricted tier may only reply to the initiating thread');
    }
    if (!this.config.enabled) return deny(403, 'hub mattermost is disabled');
    if (tool.tier === 'write' && !this.config.allowWrites)
      return deny(403, 'hub mattermost writes are disabled');

    try {
      args = assertMattermostArguments(name, rawArgs);
    } catch (err) {
      return deny(400, err.message);
    }
    // PRD hub-admin-kit F9: a `Decision needed:` post or reply names the hub admin (policies/hub-admin.yaml).
    if ((name === 'mattermost_reply' || name === 'mattermost_post') && this.decisionGuard) {
      const refusal = await this.decisionGuard.checkMessage(args.message);
      if (refusal) return deny(400, refusal);
    }

    try {
      if (name === 'mattermost_status') {
        let credentialPresent = Boolean(this.config.assistantToken);
        if (!credentialPresent) {
          const cred = await this.loadCredential(principal);
          credentialPresent = Boolean(cred?.token && cred.userId);
        }
        const result = this.statusView({ credentialPresent });
        await this.record(principal, { ...base, outcome: 'ok', fields: [] });
        return result;
      }

      if (!this.chatConfigured())
        return deny(503, 'hub mattermost chat url or team is not configured');

      const forWrite = tool.tier === 'write';
      const cred =
        principal.kind === 'hub-agent'
          ? await loadAssistantIdentity({
              token: this.config.agentToken,
              email: 'hub-agent main',
              lookupUser: (token) => this.currentUser(token),
            })
          : restrictedAssistant
            ? await loadAssistantIdentity({
                token: this.config.assistantToken,
                email: principal.subject,
                lookupUser: (token) => this.currentUser(token),
              })
            : await this.requireHumanCredential(principal, { forWrite });

      if (name === 'mattermost_create_channel') {
        const index = await this.memberIndex(cred, true);
        const created = await this.mm(cred, 'POST', '/channels', {
          team_id: index.teamId,
          name: args.channel,
          display_name: args.displayName,
          type: args.visibility === 'private' ? 'P' : 'O',
        });
        const channel = memberHubChannel(created, index.teamId);
        if (!channel || channel.name !== args.channel)
          throw new HttpError(502, 'mattermost channel creation returned an unexpected channel');
        this.memberIndexes.delete(cred.userId);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          channelId: channel.id,
          channelName: channel.name,
          userId: cred.userId,
          fields: mattermostAuditFields(args),
        });
        return { channel, userId: cred.userId };
      }

      if (name === 'mattermost_add_channel_member') {
        const channel = await this.requireChannelByName(cred, args.channel);
        const index = await this.memberIndex(cred);
        const user = await this.userByName(cred, args.user);
        // Do not implicitly enroll a user into the team. Only existing active hub users.
        const teamMember = await mattermostCall({
          url: this.config.url,
          token: cred.token,
          method: 'GET',
          path: `/teams/${encodeURIComponent(index.teamId)}/members/${encodeURIComponent(user.id)}`,
          fetchImpl: this.fetchImpl,
        });
        if (
          teamMember.status === 403 ||
          teamMember.status === 404 ||
          (teamMember.ok &&
            (String(teamMember.body?.user_id || '') !== user.id ||
              String(teamMember.body?.team_id || '') !== index.teamId ||
              Number(teamMember.body.delete_at) > 0))
        ) {
          throw new HttpError(403, 'user is not an active hub team member');
        }
        if (!teamMember.ok)
          throw new HttpError(
            502,
            sanitize(teamMember.reason || 'mattermost team membership lookup failed', [cred.token]),
          );
        const membership = await mattermostCall({
          url: this.config.url,
          token: cred.token,
          method: 'GET',
          path: `/channels/${encodeURIComponent(channel.id)}/members/${encodeURIComponent(user.id)}`,
          fetchImpl: this.fetchImpl,
        });
        if (!membership.ok && membership.status !== 404)
          throw new HttpError(
            502,
            sanitize(membership.reason || 'mattermost membership lookup failed', [cred.token]),
          );
        const alreadyMember = membership.ok;
        if (!alreadyMember)
          await this.mm(cred, 'POST', `/channels/${encodeURIComponent(channel.id)}/members`, {
            user_id: user.id,
          });
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          channelId: channel.id,
          channelName: channel.name,
          userId: user.id,
          alreadyMember,
          fields: mattermostAuditFields(args),
        });
        return {
          channelId: channel.id,
          channelName: channel.name,
          userId: user.id,
          username: user.username,
          alreadyMember,
        };
      }

      if (name === 'mattermost_list_channels') {
        const index = await this.memberIndex(cred, true);
        const channels = [...index.byName.values()].sort((a, b) => a.name.localeCompare(b.name));
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          fields: [],
          channels: channels.map((channel) => channel.name),
        });
        return { channels };
      }

      if (name === 'mattermost_list_mentions') {
        const sinceMs = Object.hasOwn(args, 'since') ? parseMattermostSince(args.since) : null;
        const limit = args.limit ?? MENTION_LIMIT_DEFAULT;
        let channels;
        if (args.channel) {
          channels = [await this.requireChannelByName(cred, args.channel)];
        } else {
          const index = await this.memberIndex(cred, true);
          channels = [...index.byName.values()];
        }
        const me = await this.currentUser(cred.token);
        if (String(cred.userId) !== me.id) {
          throw new HttpError(502, 'mattermost user did not match the hub credential');
        }
        const target =
          args.user && args.user.toLowerCase() !== me.username.toLowerCase()
            ? await this.userByName(cred, args.user)
            : me;
        const answerers = new Set([me.id, target.id]);
        let matched = [];
        for (const channel of channels) {
          const posts = (await this.postsInChannel(cred, channel.id, sinceMs)).filter(
            (post) => String(post.channel_id || '') === channel.id,
          );
          matched.push(
            ...mentionsIn(posts, { username: target.username, answerers, sinceMs }).map((row) => ({
              ...row,
              channel,
            })),
          );
        }
        if (args.unanswered) matched = matched.filter((row) => !row.answered);
        matched.sort(
          (a, b) => a.created - b.created || String(a.post.id).localeCompare(String(b.post.id)),
        );
        const window =
          sinceMs == null && matched.length > limit
            ? matched.slice(matched.length - limit)
            : matched.slice(0, limit);
        const authors = await this.usernamesFor(
          cred,
          window.map((row) => String(row.post.user_id || '')),
        );
        const mentions = window.map((row) => {
          const postId = String(row.post.id);
          const rootId = row.post.root_id ? String(row.post.root_id) : postId;
          return {
            postId,
            rootId,
            channelName: row.channel.name,
            author: authors.get(String(row.post.user_id || '')) || '',
            createAt: new Date(row.created).toISOString(),
            message: typeof row.post.message === 'string' ? row.post.message : '',
            permalink: this.permalinkFor(postId),
            answered: row.answered,
          };
        });
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          channels: [...new Set(mentions.map((row) => row.channelName))],
          user: target.username,
          fields: mattermostAuditFields(args),
        });
        return { username: target.username, actingAs: me.username, mentions };
      }

      if (name === 'mattermost_list_threads') {
        const channel = await this.requireChannelByName(cred, args.channel);
        const me = await this.currentUser(cred.token);
        const nowMs = this.now();
        const quietHours = args.quietHours ?? THREAD_QUIET_HOURS_DEFAULT;
        const lookbackDays = args.lookbackDays ?? THREAD_LOOKBACK_DAYS_DEFAULT;
        const limit = args.limit ?? THREAD_LIMIT_DEFAULT;
        const sinceMs = nowMs - lookbackDays * DAY_MS;
        const posts = (await this.postsInChannel(cred, channel.id, sinceMs)).filter(
          (post) => String(post.channel_id || '') === channel.id,
        );
        const rows = quietThreads(posts, { sinceMs, nowMs, quietHours, meId: me.id });
        const window = rows.slice(0, limit);
        const authors = await this.usernamesFor(
          cred,
          window.flatMap((row) => [row.rootUserId, row.lastUserId]),
        );
        const threads = window.map((row) => ({
          rootId: row.rootId,
          permalink: this.permalinkFor(row.rootId),
          author: authors.get(row.rootUserId) || '',
          createAt: new Date(row.createAt).toISOString(),
          lastActivityAt: new Date(row.lastActivityAt).toISOString(),
          quietHours: row.quietHours,
          replyCount: row.replyCount,
          lastAuthor: authors.get(row.lastUserId) || '',
          lastByMe: row.lastByMe,
          excerpt: row.excerpt,
          cardIds: row.cardIds,
          pullUrls: row.pullUrls,
        }));
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          channelId: channel.id,
          channelName: channel.name,
          threads: threads.length,
          fields: mattermostAuditFields(args),
        });
        return {
          channel: { id: channel.id, name: channel.name },
          quietHours,
          lookbackDays,
          username: me.username,
          threads,
          more: rows.length > window.length,
        };
      }

      if (name === 'mattermost_get_thread') {
        const { post, channel } = await this.requirePostInMemberChannel(cred, args.postId);
        const rootId = post.rootId || post.id;
        const path = args.perPage
          ? `/posts/${encodeURIComponent(rootId)}/thread?perPage=${encodeURIComponent(String(args.perPage))}`
          : `/posts/${encodeURIComponent(rootId)}/thread`;
        const thread = await this.mm(cred, 'GET', path);
        const order = Array.isArray(thread?.order) ? thread.order.map(String) : [];
        const postsById = thread?.posts && typeof thread.posts === 'object' ? thread.posts : {};
        const posts = order
          .map((id) => publicPost(postsById[id]))
          .filter((row) => row && row.channelId === channel.id);
        await this.record(principal, {
          ...base,
          outcome: 'ok',
          channelId: channel.id,
          channelName: channel.name,
          postId: rootId,
          fields: mattermostAuditFields(args),
        });
        return {
          channel: { id: channel.id, name: channel.name },
          rootId,
          posts,
        };
      }

      if (name === 'mattermost_post') {
        const eventBound = Boolean(args.cardId || args.eventId);
        if (eventBound && !(args.cardId && args.eventId)) {
          throw new HttpError(
            400,
            'cardId and eventId are both required for an event-bound ops post',
          );
        }
        if (!eventBound && args.responder) {
          throw new HttpError(400, 'responder is only accepted with cardId and eventId');
        }
        // strict reserves the event whatever its queue mode: a card.needs_admin row is fanout.
        const bound = eventBound
          ? { postId: args.eventId, eventId: args.eventId, cardId: args.cardId, strict: true }
          : null;
        const eventAudit = eventBound ? { cardId: args.cardId, eventId: args.eventId } : {};
        let began = false;
        try {
          let admitted = null;
          if (eventBound) {
            admitted = await this.admitOpsEventPost(principal, args);
            bound.responder = admitted.responder;
          }
          const channel = await this.requireChannelByName(cred, args.channel);
          // Reuse the stored post only while the admitted responder still holds the event.
          const reuse = async (current) => {
            if (!current?.responder || current.responder !== admitted.responder) {
              throw new HttpError(
                409,
                'event-bound ops post refused: the event is not claimed by this responder',
              );
            }
            const result = await this.reusedOpsEventPost(cred, channel, current.replyPostId, {
              eventId: args.eventId,
              cardId: args.cardId,
              queuePostId: admitted.row.postId,
            });
            await this.record(principal, {
              ...base,
              outcome: 'ok',
              channelId: channel.id,
              channelName: channel.name,
              postId: result.postId,
              userId: cred.userId,
              ...eventAudit,
              reused: true,
              fields: mattermostAuditFields(args),
            });
            return result;
          };
          if (eventBound) {
            if (admitted.row.status === 'handled') return await reuse(admitted.row);
            try {
              await this.mentionGuard.beginReply(principal, bound);
            } catch (err) {
              if (
                !(err instanceof HttpError) ||
                err.status !== 409 ||
                err.message !== 'mention already replied'
              )
                throw err;
              const store = this.mentionGuard.store;
              const current = store.locate
                ? await store.locate({ postId: args.eventId })
                : await store.get(args.eventId);
              const stored = current?.replyPostId || '';
              if (stored && stored !== 'pending') return await reuse(current);
              if (!current?.responder || current.responder !== admitted.responder) {
                throw new HttpError(
                  409,
                  'event-bound ops post refused: the event is not claimed by this responder',
                );
              }
              const recovered = await this.findDeliveredOpsEventPost(cred, channel, {
                eventId: args.eventId,
                cardId: args.cardId,
                queuePostId: admitted.row.postId,
              });
              if (recovered?.id) {
                bound.queuePostId = admitted.row.postId;
                await this.mentionGuard.finishReply(principal, bound, recovered.id);
                await this.record(principal, {
                  ...base,
                  outcome: 'ok',
                  channelId: channel.id,
                  channelName: channel.name,
                  postId: recovered.id,
                  userId: cred.userId,
                  ...eventAudit,
                  reused: true,
                  fields: mattermostAuditFields(args),
                });
                return {
                  postId: recovered.id,
                  channelId: channel.id,
                  channelName: channel.name,
                  userId: cred.userId,
                  reused: true,
                };
              }
              throw new HttpError(
                409,
                'event-bound ops post refused: delivery in progress for this event',
              );
            }
            if (!bound.replyHeld || bound.queuePostId !== admitted.row.postId) {
              // Release only a reservation this call took, never another call's.
              if (bound.replyHeld) await this.mentionGuard.cancelReply(bound);
              throw new HttpError(
                409,
                'event-bound ops post refused: the event is not claimed by this responder',
              );
            }
            began = true;
          } else if (this.mentionGuard?.guardRootPost) {
            const me = await this.currentUser(cred.token);
            await this.mentionGuard.guardRootPost(principal, {
              channel: channel.name,
              message: args.message,
              username: me?.username || '',
            });
          }
          const postPayload = {
            channel_id: channel.id,
            message: args.message,
            ...(eventBound
              ? {
                  props: {
                    axle_event_id: args.eventId,
                    axle_card_id: args.cardId,
                    axle_queue_post_id: admitted.row.postId,
                  },
                }
              : {}),
          };
          const posted = await this.mm(cred, 'POST', '/posts', postPayload);
          const post = publicPost(posted);
          // Once Mattermost returns a post id for an event-bound post, keep the
          // reservation held so a subsequent error (including authorship mismatch)
          // cannot cancel it and cause a duplicate post on retry.
          if (eventBound && post?.id) began = false;
          if (
            (eventBound && (!post?.userId || post.userId !== String(cred.userId))) ||
            (post?.userId && post.userId !== String(cred.userId))
          ) {
            throw new HttpError(
              502,
              'mattermost post authorship did not match the Hub Admin Assistant credential',
            );
          }
          if (eventBound) {
            if (!post?.id) throw new HttpError(502, 'mattermost post returned no post id');
            await this.mentionGuard.finishReply(principal, bound, post.id);
          }
          await this.record(principal, {
            ...base,
            outcome: 'ok',
            channelId: channel.id,
            channelName: channel.name,
            postId: post?.id || '',
            userId: cred.userId,
            ...eventAudit,
            ...(eventBound ? { reused: false } : {}),
            fields: mattermostAuditFields(args),
          });
          return {
            postId: post?.id || null,
            channelId: channel.id,
            channelName: channel.name,
            userId: cred.userId,
            ...(eventBound ? { reused: false } : {}),
          };
        } catch (err) {
          if (began) await this.mentionGuard.cancelReply(bound);
          throw err;
        }
      }

      if (name === 'mattermost_reply') {
        let began = false;
        try {
          let post;
          let channel;
          let rootId;
          if (restrictedAssistant) {
            ({ post, channel } = await this.requirePostInMemberChannel(cred, args.postId));
            rootId = post.rootId || post.id;
            const boundThread = principal.session?.threadId;
            if (!boundThread || String(rootId) !== String(boundThread)) {
              throw new HttpError(403, 'assistant session token is not bound to this thread');
            }
            if (
              principal.session?.responder &&
              args.responder &&
              args.responder !== principal.session.responder
            ) {
              throw new HttpError(403, 'assistant session token is not bound to this responder');
            }
            if (this.assistantSessions) {
              await this.assistantSessions.consumeWrite(principal, name);
            }
          }
          if (this.mentionGuard?.beginReply) {
            await this.mentionGuard.beginReply(principal, args);
            began = Boolean(args.replyHeld);
          }
          if (!post) {
            ({ post, channel } = await this.requirePostInMemberChannel(cred, args.postId));
            rootId = post.rootId || post.id;
          }
          let message = args.message;
          let loopGuard = null;
          if (this.loopGuard?.guardOutbound) {
            const me = await this.currentUser(cred.token);
            const guarded = await this.loopGuard.guardOutbound({
              url: this.config.url,
              token: cred.token,
              rootId,
              author: String(me.username || '').toLowerCase(),
              text: args.message,
            });
            message = guarded.message;
            loopGuard = guarded.loopGuard;
          }
          const posted = await this.mm(cred, 'POST', '/posts', {
            channel_id: channel.id,
            root_id: rootId,
            message,
          });
          const reply = publicPost(posted);
          if (reply?.userId && reply.userId !== String(cred.userId)) {
            throw new HttpError(
              502,
              'mattermost reply authorship did not match the Hub Admin Assistant credential',
            );
          }
          began = false;
          if (this.mentionGuard?.finishReply)
            await this.mentionGuard.finishReply(principal, args, reply?.id || '');
          if (this.threadBindings) {
            try {
              await rememberCardsInText(this.threadBindings, {
                text: message,
                rootId,
                channelId: channel.id,
                channelName: channel.name || '',
                source: 'reply',
              });
            } catch (err) {
              log.warn('thread binding from reply failed', {
                error: String(err?.message || err).slice(0, 200),
              });
            }
          }
          await this.record(principal, {
            ...base,
            outcome: 'ok',
            channelId: channel.id,
            channelName: channel.name,
            postId: reply?.id || '',
            rootId,
            userId: cred.userId,
            fields: mattermostAuditFields(args),
            ...(loopGuard
              ? { loopGuard: loopGuard.state, loopGuardTargets: loopGuard.targets }
              : {}),
          });
          if (loopGuard?.state === 'tripped' && this.auditStream) {
            try {
              await this.auditStream.append({
                slug: this.slug,
                event: 'mention.loop_guarded',
                actor: actorOf(principal),
                subject: reply?.id || '',
                data: {
                  direction: 'outbound',
                  postId: reply?.id || '',
                  rootId,
                  channelId: channel.id,
                  channelName: channel.name,
                  targets: loopGuard.targets,
                  reason: loopGuard.reason,
                  exchanges: loopGuard.exchanges,
                  max: loopGuard.max,
                },
              });
            } catch (err) {
              log.error('hub mattermost loop guard audit failed', { error: err.message });
            }
            log.info('mention loop guard tripped', {
              direction: 'outbound',
              postId: reply?.id || '',
              rootId,
              reason: loopGuard.reason,
              exchanges: loopGuard.exchanges,
              max: loopGuard.max,
            });
          }
          return {
            postId: reply?.id || null,
            rootId,
            channelId: channel.id,
            channelName: channel.name,
            userId: cred.userId,
            ...(loopGuard ? { loopGuard } : {}),
          };
        } catch (err) {
          if (began && this.mentionGuard?.cancelReply) await this.mentionGuard.cancelReply(args);
          if (began && this.mentionGuard?.failReply)
            await this.mentionGuard.failReply(principal, args);
          throw err;
        }
      }

      throw new HttpError(500, 'unknown mattermost tool handler');
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      const message = sanitize(err.message);
      if (
        err instanceof HttpError &&
        (status === 403 || status === 400 || status === 404 || status === 429 || status === 503)
      ) {
        await this.record(principal, {
          ...base,
          outcome: 'denied',
          reason: message,
          fields: mattermostAuditFields(args),
          ...auditTarget(args),
        });
        throw err;
      }
      await this.record(principal, {
        ...base,
        outcome: 'error',
        reason: message,
        fields: mattermostAuditFields(args),
        ...auditTarget(args),
      });
      if (err instanceof HttpError) throw err;
      throw new HttpError(status, message);
    }
  }
}
