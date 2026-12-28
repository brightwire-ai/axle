// hub_chat_* for Axle MCP (plan unit A11; contract in hub-chat-contract.js), POST /api/hub/chat.
//
// Mattermost hub: each call is the matching mattermost_* call on HubMattermost (same credential, membership rule and
// audit), with threadId in the result. Teams hub: HubTeams below. The hub bot app reads through Microsoft Graph
// (application permissions Team.ReadBasic.All, Channel.ReadBasic.All, ChannelMessage.Read.All, granted in Terraform
// modules/entra) and posts through the Bot Framework as the hub bot. Channel access is the configured hub team
// Channel administration uses customer-IT-consented Graph application permissions (see Teams runbook).
// (HUB_CHAT_TEAMS_TEAM_ID): a channel of another team, a chat or a meeting is refused before any read. Message text is
// never written to the audit, and no credential reaches a result.

import {
  ASSISTANT_HUB_CHAT_WRITE_TOOLS,
  isRestrictedAssistantPrincipal,
} from './assistant-session-contract.js';
import { actorOf } from './auth.js';
import { HttpError } from './http.js';
import {
  assertHubChatArguments,
  HUB_CHAT_POLICY_VERSION,
  hubChatTool,
  mattermostEquivalent,
} from './hub-chat-contract.js';
import { HUB_MATTERMOST_CLIENTS } from './hub-mattermost-contract.js';
import {
  graphMessageText,
  parseTeamsChannelLink,
  parseTeamsThread,
  TEAMS_CHANNEL_RE,
  teamsThreadId,
} from './hubchat/teams.js';
import { log } from './log.js';

const CHANNEL_DENIED = 'channel is not a channel of the hub team';
const INDEX_TTL_MS = 15_000;

function auditFields(args) {
  return Object.keys(args || {})
    .filter((key) => !['threadId', 'message'].includes(key))
    .sort();
}

function teamsChannelView(c) {
  return {
    id: String(c.id || ''),
    name: String(c.displayName || ''),
    displayName: String(c.displayName || ''),
    type: String(c.membershipType || 'standard'),
  };
}

function teamsPost(m, channelId) {
  return {
    id: String(m.id || ''),
    channelId,
    userId: String(m.from?.user?.id || m.from?.application?.id || ''),
    author: String(m.from?.user?.displayName || m.from?.application?.displayName || ''),
    rootId: m.replyToId ? String(m.replyToId) : '',
    createAt: m.createdDateTime || null,
    message: graphMessageText(m.body),
  };
}

/**
 * Teams side of hub_chat_*. client: TeamsBotClient; targets: HubChatTargets. serviceUrl, teamId and the ops / alerts
 * conversation ids come from HUB_CHAT_TEAMS_*.
 */
export class HubTeams {
  constructor({ client, targets = null, teams = {}, now = Date.now }) {
    this.client = client;
    this.targets = targets;
    this.serviceUrl = String(teams.serviceUrl || '').replace(/\/$/, '');
    this.teamId = String(teams.teamId || '').toLowerCase();
    this.opsConversationId = teams.opsConversationId || '';
    this.alertsConversationId = teams.alertsConversationId || '';
    this.now = now;
    this.index = null;
  }

  get configured() {
    return Boolean(this.client?.credentialPresent && this.serviceUrl && this.teamId);
  }

  status() {
    return {
      teamConfigured: Boolean(this.teamId),
      serviceUrlConfigured: Boolean(this.serviceUrl),
      opsConversationId: this.opsConversationId || null,
      alertsConversationId: this.alertsConversationId || null,
      credentialPresent: Boolean(this.client?.credentialPresent),
      authorship: 'hub-bot',
      botUserId: this.client?.botUserId || null,
    };
  }

  async graph(path) {
    const r = await this.client.graph(path);
    if (!r.ok) {
      if (r.status === 403 || r.status === 404) throw new HttpError(403, CHANNEL_DENIED);
      throw new HttpError(502, r.reason || 'graph call failed');
    }
    return r.body;
  }

  /** Channels of the hub team, by id and by display name (lower-cased). A miss refreshes once. */
  async channels(force = false) {
    if (!force && this.index && this.now() - this.index.at < INDEX_TTL_MS) return this.index;
    const body = await this.graph(
      `/teams/${encodeURIComponent(this.teamId)}/channels?$select=id,displayName,membershipType`,
    );
    const byId = new Map();
    const byName = new Map();
    for (const c of Array.isArray(body?.value) ? body.value : []) {
      if (!TEAMS_CHANNEL_RE.test(String(c?.id || ''))) continue;
      const row = teamsChannelView(c);
      byId.set(row.id, row);
      byName.set(row.name.toLowerCase(), row);
    }
    this.index = { at: this.now(), byId, byName };
    return this.index;
  }

  /** A channel name, conversation id or channel link of the hub team; anything else is refused. */
  async requireChannel(value) {
    const raw = String(value || '').trim();
    const link = parseTeamsChannelLink(raw);
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (link && link.teamId && link.teamId !== this.teamId)
      throw new HttpError(403, CHANNEL_DENIED);
    const id = link ? link.channelId : TEAMS_CHANNEL_RE.test(raw) ? raw : '';
    const find = (index) =>
      id ? index.byId.get(id) : index.byName.get(raw.replace(/^#/, '').toLowerCase());
    let channel = find(await this.channels());
    if (!channel) channel = find(await this.channels(true));
    if (!channel) throw new HttpError(403, CHANNEL_DENIED);
    return channel;
  }

  async adminGraph(path, method, body, permission) {
    const r = await this.client.graph(path, method, body);
    if (!r.ok) {
      if (r.status === 403)
        throw new HttpError(
          403,
          `Graph access denied: ${permission} is required. Customer IT must grant admin consent for ${permission} on the hub bot app (see Pulse Admin > Integrations > Microsoft permissions for the copy-paste Cloud Shell block); if already consented, check team policy.`,
        );
      throw new HttpError(
        r.status === 404 ? 404 : 502,
        r.reason || 'Graph channel administration failed',
      );
    }
    return r.body;
  }

  // Only follow Graph pagination within this exact collection; never forward credentials to a supplied host.
  async adminCollection(path, permission) {
    const rows = [];
    let next = path;
    const seen = new Set();
    while (next) {
      if (seen.has(next) || seen.size >= 100)
        throw new HttpError(502, 'Graph membership pagination incomplete');
      seen.add(next);
      const body = await this.adminGraph(next, 'GET', undefined, permission);
      if (!Array.isArray(body?.value))
        throw new HttpError(502, 'Graph membership response invalid');
      rows.push(...body.value);
      next = '';
      if (body['@odata.nextLink']) {
        const url = new URL(body['@odata.nextLink']);
        const expected = new URL(`${this.client.graphUrl}${path}`);
        if (url.origin !== expected.origin || url.pathname !== expected.pathname)
          throw new HttpError(502, 'Graph membership pagination target invalid');
        next = `${path.split('?')[0]}${url.search}`;
      }
    }
    return rows;
  }

  async requireTeamMember(user) {
    if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(user || ''))
      throw new HttpError(400, 'user/owner must be an existing hub-team member Entra object ID');
    const members = await this.adminCollection(
      `/teams/${encodeURIComponent(this.teamId)}/members`,
      'TeamMember.Read.All',
    );
    const member = members.find((m) => String(m.userId || '').toLowerCase() === user.toLowerCase());
    if (!member) throw new HttpError(403, 'user is not an existing hub-team member');
    return member;
  }

  memberBody(userId, roles = []) {
    return {
      '@odata.type': '#microsoft.graph.aadUserConversationMember',
      roles,
      'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${userId}')`,
    };
  }

  async createChannel(args) {
    if (!['standard', 'private'].includes(args.membershipType))
      throw new HttpError(400, 'membershipType must be standard or private');
    if (args.membershipType === 'standard' && args.owner)
      throw new HttpError(400, 'owner is only accepted for private channels');
    const body = {
      displayName: args.displayName.trim(),
      membershipType: args.membershipType,
      ...(args.description ? { description: args.description } : {}),
    };
    if (args.membershipType === 'private') {
      const owner = await this.requireTeamMember(args.owner);
      body.members = [this.memberBody(owner.userId, ['owner'])];
    }
    const channel = await this.adminGraph(
      `/teams/${encodeURIComponent(this.teamId)}/channels`,
      'POST',
      body,
      'Channel.Create',
    );
    this.index = null;
    if (!TEAMS_CHANNEL_RE.test(channel?.id || ''))
      throw new HttpError(
        502,
        'Graph did not return the created channel id; check before retrying',
      );
    return {
      channel: teamsChannelView(channel),
      channelId: channel.id,
      channelName: channel.displayName,
    };
  }

  async addChannelMember(args) {
    const channel = await this.requireChannel(args.channel);
    if (!['standard', 'private'].includes(channel.type))
      throw new HttpError(403, 'only standard and private hub-team channels are supported');
    const member = await this.requireTeamMember(args.user);
    const result = { channelId: channel.id, channelName: channel.name, userId: member.userId };
    if (channel.type === 'standard') return { ...result, alreadyMember: true };
    const path = `/teams/${encodeURIComponent(this.teamId)}/channels/${encodeURIComponent(channel.id)}/members`;
    const members = await this.adminCollection(path, 'ChannelMember.ReadWrite.All');
    if (members.some((m) => String(m.userId || '').toLowerCase() === member.userId.toLowerCase()))
      return { ...result, alreadyMember: true };
    await this.adminGraph(
      path,
      'POST',
      this.memberBody(member.userId),
      'ChannelMember.ReadWrite.All',
    );
    return { ...result, alreadyMember: false };
  }

  async requireThread(args) {
    let channelHint = '';
    if (args.channel) channelHint = (await this.requireChannel(args.channel)).id;
    const thread = parseTeamsThread(args.threadId, channelHint);
    if (!thread)
      throw new HttpError(
        400,
        'threadId must be <channel id>;messageid=<id>, or a message id with channel',
      );
    const channel = await this.requireChannel(thread.channelId);
    return { channel, messageId: thread.messageId };
  }

  async serviceUrlFor(channelId) {
    if (!this.targets) return this.serviceUrl;
    const name =
      channelId === this.opsConversationId
        ? 'ops'
        : channelId === this.alertsConversationId
          ? 'alerts'
          : null;
    const row = await this.targets.ensure({
      conversationId: channelId,
      name,
      serviceUrl: this.serviceUrl,
      teamId: this.teamId,
    });
    return row?.service_url || this.serviceUrl;
  }

  async listChannels() {
    const index = await this.channels(true);
    return { channels: [...index.byId.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  async getThread(args) {
    const { channel, messageId } = await this.requireThread(args);
    const base = `/teams/${encodeURIComponent(this.teamId)}/channels/${encodeURIComponent(channel.id)}/messages/${encodeURIComponent(messageId)}`;
    const root = await this.graph(base);
    const top = args.limit || 50;
    const replies = await this.graph(
      `${base}/replies?$top=${encodeURIComponent(String(Math.min(top, 50)))}`,
    );
    const list = (Array.isArray(replies?.value) ? replies.value : []).filter(
      (m) => !m.deletedDateTime,
    );
    list.sort((a, b) =>
      String(a.createdDateTime || '').localeCompare(String(b.createdDateTime || '')),
    );
    const posts = [root, ...list]
      .filter((m) => m && !m.deletedDateTime)
      .slice(0, top)
      .map((m) => teamsPost(m, channel.id));
    return {
      channel: { id: channel.id, name: channel.name },
      threadId: teamsThreadId(channel.id, messageId),
      rootId: messageId,
      posts,
    };
  }

  async post(args) {
    const channel = await this.requireChannel(args.channel);
    const r = await this.client.createRoot({
      serviceUrl: await this.serviceUrlFor(channel.id),
      channelId: channel.id,
      text: args.message,
    });
    if (!r.ok) throw new HttpError(502, r.reason || 'teams post failed');
    return {
      postId: r.messageId,
      threadId: teamsThreadId(channel.id, r.messageId),
      channelId: channel.id,
      channelName: channel.name,
      userId: this.client.botUserId,
    };
  }

  async reply(args) {
    const { channel, messageId } = await this.requireThread(args);
    const r = await this.client.reply({
      serviceUrl: await this.serviceUrlFor(channel.id),
      channelId: channel.id,
      rootId: messageId,
      text: args.message,
    });
    if (!r.ok) throw new HttpError(502, r.reason || 'teams reply failed');
    return {
      postId: r.messageId,
      rootId: messageId,
      threadId: teamsThreadId(channel.id, messageId),
      channelId: channel.id,
      channelName: channel.name,
      userId: this.client.botUserId,
    };
  }
}

export class HubChatTools {
  /**
   * provider: mattermost | teams | none. mattermost: HubMattermost serves the calls. teams: HubTeams. config.tools
   * { enabled, allowWrites } gate the Teams side (HUB_CHAT_TOOLS_*); HubMattermost keeps its own flags.
   */
  constructor({
    slug = 'hub',
    provider = 'mattermost',
    mattermost = null,
    teams = null,
    adminBot = null,
    mentionQueue = null,
    config = {},
    audit = null,
    assistantSessions = null,
  }) {
    this.slug = slug || 'hub';
    this.provider = provider;
    this.mattermost = mattermost;
    this.teams = teams;
    this.adminBot = adminBot;
    this.mentionQueue = mentionQueue;
    this.config = { enabled: config?.enabled === true, allowWrites: config?.allowWrites === true };
    this.auditStream = audit;
    this.assistantSessions = assistantSessions;
  }

  assertCaller(principal, name) {
    if (
      principal?.kind === 'hub-agent' &&
      principal.slug === this.slug &&
      principal.persona === 'main' &&
      principal.role === 'admin' &&
      ['hub_chat_create_channel', 'hub_chat_add_channel_member'].includes(name)
    )
      return;
    if (isRestrictedAssistantPrincipal(principal)) return;
    if (principal?.kind !== 'human' || principal.role !== 'hub-admin')
      throw new HttpError(403, 'hub-admin principal with hub binding required');
    if (principal.binding !== 'hub')
      throw new HttpError(403, 'spoke principals cannot use hub chat on this edge');
    if (!HUB_MATTERMOST_CLIENTS.includes(principal.client))
      throw new HttpError(403, 'hub chat requires an Axle MCP client');
    if (!principal.email || !principal.subject)
      throw new HttpError(403, 'hub-admin principal with hub binding required');
  }

  async record(principal, data) {
    if (!this.auditStream) return;
    const event =
      data.outcome === 'ok'
        ? 'hub.chat.call'
        : data.outcome === 'error'
          ? 'hub.chat.error'
          : 'hub.chat.denied';
    try {
      await this.auditStream.append({
        slug: this.slug,
        event,
        actor: actorOf(principal),
        subject: data.tool || '',
        data: {
          ...data,
          provider: this.provider,
          email: typeof principal?.email === 'string' ? principal.email : '',
          oidcSubject: typeof principal?.subject === 'string' ? principal.subject : '',
        },
      });
    } catch (err) {
      log.error('hub chat audit failed', { tool: data.tool, error: err.message });
    }
  }

  /** body: { name, arguments }. Returns the tool document with `provider`. Throws HttpError. */
  async call(principal, body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body))
      throw new HttpError(400, 'body must be a JSON object');
    const extra = Object.keys(body).filter((key) => key !== 'name' && key !== 'arguments');
    if (extra.length) throw new HttpError(400, `unexpected field ${extra[0]}`);
    const name = body.name;
    const tool = hubChatTool(name);
    if (this.provider === 'mattermost' && tool && !tool.provider)
      return this.callMattermost(principal, name, body.arguments);

    const base = { tool: typeof name === 'string' ? name : '', tier: tool?.tier || 'unknown' };
    const deny = async (status, message) => {
      await this.record(principal, { ...base, outcome: 'denied', reason: message });
      throw new HttpError(status, message);
    };
    try {
      this.assertCaller(principal, name);
    } catch (err) {
      await this.record(principal, { ...base, outcome: 'denied', reason: err.message });
      throw err;
    }
    if (!tool || (tool.provider && tool.provider !== this.provider))
      return deny(404, 'unknown hub chat tool');
    if (
      isRestrictedAssistantPrincipal(principal) &&
      tool.tier === 'write' &&
      !ASSISTANT_HUB_CHAT_WRITE_TOOLS.includes(name)
    ) {
      return deny(403, 'assistant restricted tier may only reply to the initiating thread');
    }
    if (this.provider !== 'teams' || !this.teams)
      return deny(503, `hub chat is not available on this hub (provider ${this.provider})`);
    if (!this.config.enabled) return deny(403, 'hub chat tools are disabled');
    if (tool.tier === 'write' && !this.config.allowWrites)
      return deny(403, 'hub chat writes are disabled');
    let args;
    try {
      args = assertHubChatArguments(name, body.arguments);
    } catch (err) {
      return deny(400, err.message);
    }
    if (isRestrictedAssistantPrincipal(principal) && tool.tier === 'write') {
      const boundThread = principal.session?.threadId;
      if (!boundThread || String(args.threadId || '') !== String(boundThread)) {
        return deny(403, 'assistant session token is not bound to this thread');
      }
      if (this.assistantSessions) {
        await this.assistantSessions.consumeWrite(principal, name);
      }
    }
    try {
      let result;
      let replyIdentity = null;
      if (name === 'hub_chat_status') {
        result = {
          policyVersion: HUB_CHAT_POLICY_VERSION,
          provider: 'teams',
          tenant: this.slug,
          configured: this.teams.configured,
          edgeEnabled: this.config.enabled,
          edgeWritesEnabled: this.config.allowWrites,
          channelAccess: 'hub-team',
          ...this.teams.status(),
        };
      } else {
        if (!this.teams.configured)
          return deny(503, 'hub Teams chat is not configured (bot credential, serviceUrl, teamId)');
        if (name === 'hub_chat_list_channels') result = await this.teams.listChannels();
        else if (name === 'hub_chat_get_thread') result = await this.teams.getThread(args);
        else if (name === 'hub_chat_create_channel') result = await this.teams.createChannel(args);
        else if (name === 'hub_chat_add_channel_member')
          result = await this.teams.addChannelMember(args);
        else if (name === 'hub_chat_post') result = await this.teams.post(args);
        else {
          // AX5 (PRD 9.3): hub_chat_reply with responder (or restricted assistant) selects the
          // admin bot reply identity and binds the one-reply-per-claim lock to the queue claim.
          const isAdminQueueReply = Boolean(
            args.responder || isRestrictedAssistantPrincipal(principal),
          );
          const replyClient =
            isAdminQueueReply && this.adminBot?.configured ? this.adminBot : this.teams;
          replyIdentity = isAdminQueueReply && this.adminBot?.configured ? 'admin-bot' : 'hub-bot';
          const replyArgs = isAdminQueueReply
            ? {
                postId: args.threadId,
                responder: args.responder || '',
                cardId: args.cardId || '',
                eventId: args.eventId || '',
                strict: Boolean(args.responder),
              }
            : null;
          if (replyArgs && this.mentionQueue?.beginReply) {
            await this.mentionQueue.beginReply(principal, replyArgs);
          }
          try {
            result = await replyClient.reply(args);
          } catch (replyErr) {
            if (replyArgs && this.mentionQueue?.cancelReply) {
              await this.mentionQueue.cancelReply(replyArgs);
            }
            throw replyErr;
          }
          if (replyArgs && this.mentionQueue?.finishReply) {
            await this.mentionQueue.finishReply(
              principal,
              replyArgs,
              result?.postId || `teams-reply:${Date.now()}`,
            );
          }
        }
      }
      await this.record(principal, {
        ...base,
        outcome: 'ok',
        fields: auditFields(args),
        channelId: result.channelId || result.channel?.id || '',
        postId: result.postId || result.rootId || '',
        userId: result.userId || '',
        alreadyMember: result.alreadyMember,
        ...(replyIdentity ? { replyIdentity } : {}),
      });
      return { provider: 'teams', ...result, ...(replyIdentity ? { replyIdentity } : {}) };
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 502;
      const message = this.teams.client.scrub(err.message || 'hub chat call failed');
      if (err instanceof HttpError && [400, 403, 404, 409, 429, 503].includes(status)) {
        await this.record(principal, {
          ...base,
          outcome: 'denied',
          reason: message,
          fields: auditFields(args),
        });
        throw new HttpError(status, message);
      }
      await this.record(principal, {
        ...base,
        outcome: 'error',
        reason: message,
        fields: auditFields(args),
      });
      throw new HttpError(status, message);
    }
  }

  /** Mattermost hub: the mattermost_* tool under its neutral name. HubMattermost checks the caller and audits. */
  async callMattermost(principal, name, rawArgs) {
    if (!this.mattermost) throw new HttpError(503, 'hub mattermost is not configured');
    let args;
    try {
      args = assertHubChatArguments(name, rawArgs);
    } catch (err) {
      // Same refusal shape as the Mattermost edge: the caller check first, then the arguments.
      this.mattermost.assertCaller(principal);
      throw new HttpError(400, err.message);
    }
    const call = mattermostEquivalent(name, args);
    const result = await this.mattermost.call(principal, call);
    const threadId =
      name === 'hub_chat_post'
        ? result?.postId
        : name === 'hub_chat_reply'
          ? result?.rootId
          : name === 'hub_chat_get_thread'
            ? result?.rootId
            : undefined;
    return { provider: 'mattermost', ...result, ...(threadId ? { threadId } : {}) };
  }
}
