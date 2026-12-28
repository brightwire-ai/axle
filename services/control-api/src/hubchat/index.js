// Hub chat transport (plan unit A11): one interface over the hub's chat surface, chosen by
// controlApi.chat.provider (HUB_CHAT_PROVIDER): mattermost (default, unchanged), teams (the hub bot through the Bot
// Framework, PRD D9) or none.
//
// Conversation transport (conversations.js), per provider:
//   briefCredential(email) -> { token, userId }       fails closed (403 assistant_credential_missing, 409 chat_not_connected)
//   postBrief(cred, text)  -> { ok, postId, channelId, userId, reason }   postId is the thread id (conversations.thread_id)
//   postInThread({ token?, channelId, threadId, message }) -> { ok, postId, userId, reason }
//   withdraw({ token?, channelId, threadId?, postId })     a post by the wrong author is withdrawn, never left up
//   personaAccount(row), canRelay, secrets(), failureNotice?(row, text)
// HubNotifier (requests, reviews, runners, siteprovision, llmbudget, digest, hooks; gateway alerts on the alerts
// target): `enabled` and post(message, props) -> { ok, postId }, never throws. On Mattermost it is MattermostNotifier
// itself, so those posts are byte-identical.

import { MattermostNotifier } from '../chat.js';
import { MattermostHubChat } from './mattermost.js';
import { DisabledNotifier, NoneHubChat } from './none.js';
import { HubChatTargets, TeamsBotClient, TeamsHubChat, TeamsNotifier } from './teams.js';

export const HUB_CHAT_PROVIDERS = Object.freeze(['mattermost', 'teams', 'none']);

/**
 * The hub chat services for one Control API: { provider, transport, notifier(target), teamsClient }.
 * cfg is loadConfig() output (chat, hubChat, hubMattermost). A Teams client is built once and shared, so the
 * conversation thread, the notices and the hub_chat tools use one token cache.
 */
export function createHubChat({ cfg, pool = null, fetchImpl = fetch } = {}) {
  const provider = cfg?.hubChat?.provider || 'mattermost';
  if (provider === 'teams') {
    const t = cfg.hubChat.teams;
    const client = new TeamsBotClient({
      appId: t.appId,
      appPassword: t.appPassword,
      tenantId: t.tenantId,
      authorityHost: t.authorityHost,
      graphUrl: t.graphUrl,
      fetchImpl,
    });
    const targets = new HubChatTargets({ pool });
    const transport = new TeamsHubChat({
      client,
      targets,
      serviceUrl: t.serviceUrl,
      opsConversationId: t.opsConversationId,
      teamId: t.teamId,
    });
    const notifier = (target) =>
      new TeamsNotifier({
        client,
        targets,
        serviceUrl: t.serviceUrl,
        name: target,
        teamId: t.teamId,
        conversationId: target === 'alerts' ? t.alertsConversationId : t.opsConversationId,
      });
    return {
      provider,
      transport,
      notifier,
      teamsClient: client,
      targets,
      alertsConfigured: Boolean(t.alertsConversationId),
    };
  }
  if (provider === 'none') {
    return {
      provider,
      transport: new NoneHubChat(),
      notifier: () => new DisabledNotifier(),
      teamsClient: null,
      targets: null,
      alertsConfigured: false,
    };
  }
  const chat = cfg?.chat || {};
  const transport = new MattermostHubChat({
    url: chat.url,
    team: chat.team,
    channel: chat.channel,
    assistantToken: cfg?.hubMattermost?.assistantToken,
    personaAccounts: cfg?.hubMattermost?.personaAccounts,
    fetchImpl,
  });
  const notifier = (target) =>
    new MattermostNotifier({
      url: chat.url,
      token: chat.token,
      team: chat.team,
      channel: target === 'alerts' ? chat.alertsChannel : chat.channel,
      fetchImpl,
    });
  return {
    provider,
    transport,
    notifier,
    teamsClient: null,
    targets: null,
    alertsConfigured: Boolean(chat.alertsChannel),
  };
}

export {
  DisabledNotifier,
  HubChatTargets,
  MattermostHubChat,
  NoneHubChat,
  TeamsBotClient,
  TeamsHubChat,
  TeamsNotifier,
};
