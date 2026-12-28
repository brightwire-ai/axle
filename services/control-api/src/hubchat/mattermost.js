// Hub chat on Mattermost: the conversation transport conversations.js used inline before plan unit A11. The brief
// posts as the Hub Admin Assistant account (HUB_MATTERMOST_ASSISTANT_TOKEN, the credential mattermost_post uses) on
// the hub channel; a persona with its own hub account (HUB_PERSONA_MM_ACCOUNTS) replies as itself; anyone else is
// relayed by the assistant. Behaviour is unchanged from the inline version.

import { mattermostCall, scrubSecrets } from '../chat.js';
import { HttpError } from '../http.js';
import { loadAssistantIdentity } from '../hub-mattermost.js';
import { assistantCredentialMissingMessage } from '../hub-mattermost-contract.js';

const PERSONA_RE = /^[a-z][a-z0-9-]{0,40}$/;

function conversationError(status, code, message) {
  return new HttpError(status, message, { code });
}

export class MattermostHubChat {
  constructor({
    url = '',
    team = '',
    channel = '',
    assistantToken = '',
    personaAccounts = [],
    fetchImpl = fetch,
  } = {}) {
    this.provider = 'mattermost';
    this.url = String(url || '').replace(/\/$/, '');
    this.team = team || '';
    this.channel = channel || '';
    this.assistantToken = String(assistantToken || '').trim();
    this.personaAccounts = new Map();
    for (const account of personaAccounts || []) {
      const persona = typeof account?.persona === 'string' ? account.persona.trim() : '';
      const token = typeof account?.token === 'string' ? account.token.trim() : '';
      if (!PERSONA_RE.test(persona) || token.length < 8) continue;
      this.personaAccounts.set(persona, { persona, token });
    }
    this.users = new Map();
    this.fetchImpl = fetchImpl;
  }

  get configured() {
    return Boolean(this.url && this.team && this.channel);
  }

  get canRelay() {
    return Boolean(this.assistantToken);
  }

  secrets() {
    return [this.assistantToken, ...[...this.personaAccounts.values()].map((a) => a.token)].filter(
      Boolean,
    );
  }

  call(token, method, path, body) {
    return mattermostCall({ url: this.url, token, method, path, body, fetchImpl: this.fetchImpl });
  }

  /** Hub-gateway account configured for this persona. Spoke turns never match, even on the same id. */
  personaAccount(row) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    if (!row || row.gateway !== 'hub') return null;
    return this.personaAccounts.get(row.persona) || null;
  }

  /**
   * Mattermost identity for the brief. Same resolver as mattermost_post (loadAssistantIdentity). Missing token fails
   * closed before any Mattermost call. The hub admin PAT in hub_chat_credentials is not a fallback.
   */
  async briefCredential(email) {
    if (!this.assistantToken) {
      throw conversationError(
        403,
        'assistant_credential_missing',
        assistantCredentialMissingMessage(email),
      );
    }
    if (!this.configured) {
      throw conversationError(409, 'chat_not_connected', 'hub chat channel is not configured');
    }
    return loadAssistantIdentity({
      token: this.assistantToken,
      email,
      lookupUser: async (token) => {
        const me = await this.call(token, 'GET', '/users/me');
        if (!me.ok || !me.body?.id || typeof me.body.username !== 'string' || !me.body.username) {
          throw conversationError(
            502,
            'chat_post_failed',
            scrubSecrets(me.reason || 'Hub Admin Assistant Mattermost user lookup failed', [token]),
          );
        }
        return { id: me.body.id, username: me.body.username };
      },
    });
  }

  async user(token) {
    if (this.users.has(token)) return this.users.get(token);
    const me = await this.call(token, 'GET', '/users/me');
    if (!me.ok || !me.body?.id) return null;
    const user = {
      id: me.body.id,
      username: typeof me.body.username === 'string' ? me.body.username : '',
    };
    this.users.set(token, user);
    return user;
  }

  /** Add the posting account to the thread's channel when it is not already a member. */
  async ensureChannelMember(token, userId, channelId) {
    const existing = await this.call(
      token,
      'GET',
      `/channels/${encodeURIComponent(channelId)}/members/${encodeURIComponent(userId)}`,
    );
    if (existing.ok) return { ok: true, joined: false };
    const added = await this.call(
      token,
      'POST',
      `/channels/${encodeURIComponent(channelId)}/members`,
      { user_id: userId },
    );
    return {
      ok: Boolean(added.ok),
      joined: Boolean(added.ok),
      reason: added.ok
        ? null
        : scrubSecrets(added.reason || existing.reason || 'channel join failed', [token]),
    };
  }

  async postBrief(cred, message) {
    const channel = await this.call(
      cred.token,
      'GET',
      `/teams/name/${encodeURIComponent(this.team)}/channels/name/${encodeURIComponent(this.channel)}`,
    );
    if (!channel.ok || !channel.body?.id)
      return { ok: false, reason: channel.reason || 'mattermost channel is missing' };
    return this.post({ token: cred.token, channelId: channel.body.id, message, rootId: null });
  }

  /** Reply in a thread as `token` (the assistant unless a persona account is given). */
  async postInThread({ token = this.assistantToken, channelId, threadId, message }) {
    return this.post({ token, channelId, message, rootId: threadId });
  }

  async post({ token, channelId, message, rootId }) {
    const body = { channel_id: channelId, message: String(message).slice(0, 16_000) };
    if (rootId) body.root_id = rootId;
    const posted = await this.call(token, 'POST', '/posts', body);
    if (!posted.ok) return { ok: false, reason: posted.reason };
    const post = posted.body || {};
    return {
      ok: true,
      postId: post.id || null,
      userId: post.user_id || null,
      channelId: post.channel_id || channelId,
      reason: null,
    };
  }

  /** A post authored by the wrong account is deleted (Mattermost has no withdraw). */
  async withdraw({ token = this.assistantToken, postId }) {
    if (!postId) return { ok: false };
    const r = await this.call(token, 'DELETE', `/posts/${encodeURIComponent(postId)}`);
    return { ok: r.ok, reason: r.reason || null };
  }
}
