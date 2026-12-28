// Hub chat notifications (Mattermost). v1: one bot account posting to one
// channel; used for budget alerts and request state changes the hub agents and
// admins should see. The bot token comes from Secret Manager
// (platform--control-api--MATTERMOST_BOT_TOKEN); failures are logged, never
// propagated to the caller.

import { log } from './log.js';

/** Remove secret values from text. Short strings are left alone so a marker is not eaten. */
export function scrubSecrets(text, secrets) {
  let out = String(text ?? '');
  const list = [...(secrets || [])].filter((s) => typeof s === 'string' && s.length >= 8);
  list.sort((a, b) => b.length - a.length);
  for (const secret of list) out = out.split(secret).join('[REDACTED]');
  return out;
}

/**
 * One Mattermost call with a caller-supplied token. The token is used only as the Authorization
 * header and is scrubbed from any failure reason. The return value never includes it.
 */
export async function mattermostCall({ url, token, method, path, body, fetchImpl = fetch }) {
  const base = String(url || '').replace(/\/$/, '');
  if (!base || !token) return { ok: false, reason: 'mattermost is not configured' };
  try {
    const res = await fetchImpl(`${base}/api/v4${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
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
    if (!res.ok)
      return {
        ok: false,
        status: res.status,
        reason: scrubSecrets(`mattermost ${method} ${path} -> ${res.status}`, [token]),
      };
    return { ok: true, status: res.status, body: parsed };
  } catch (err) {
    return { ok: false, reason: scrubSecrets(err.message || 'mattermost request failed', [token]) };
  }
}

export class MattermostNotifier {
  constructor({ url, token, team, channel, fetchImpl = fetch }) {
    this.url = String(url || '').replace(/\/$/, '');
    this.token = token;
    this.team = team;
    this.channel = channel;
    this.fetch = fetchImpl;
    this.channelId = null;
  }

  get enabled() {
    return Boolean(this.url && this.token && this.team && this.channel);
  }

  async api(method, path, body) {
    const res = await this.fetch(`${this.url}/api/v4${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`mattermost ${method} ${path} -> ${res.status}`);
    return res.json();
  }

  async resolveChannel() {
    if (this.channelId) return this.channelId;
    const ch = await this.api(
      'GET',
      `/teams/name/${encodeURIComponent(this.team)}/channels/name/${encodeURIComponent(this.channel)}`,
    );
    this.channelId = ch.id;
    return ch.id;
  }

  /**
   * Failure notice in an existing thread, as this notifier's bot. Returns { ok, postId, userId }
   * and never throws. The caller's token is not an argument.
   */
  async postInThread(channelId, rootId, message) {
    if (!this.enabled || !channelId || !rootId) return { ok: false, reason: 'disabled' };
    try {
      const post = await this.api('POST', '/posts', {
        channel_id: channelId,
        root_id: rootId,
        message: String(message).slice(0, 16_000),
        props: { from_axle: true, conversation_failure: true },
      });
      return { ok: true, postId: post.id, userId: post.user_id || null };
    } catch (err) {
      log.warn('chat thread notice failed', { error: err.message });
      return { ok: false, reason: err.message };
    }
  }

  /** Resolve a trusted STATE root with the control bot and reply in that exact thread. */
  async postToRoot(rootId, message) {
    if (!this.enabled || !/^[a-z0-9]{8,32}$/.test(rootId))
      return { ok: false, reason: 'disabled or invalid root' };
    try {
      const root = await this.api('GET', `/posts/${encodeURIComponent(rootId)}`);
      if (!root?.channel_id || root.root_id) return { ok: false, reason: 'not a thread root' };
      return this.postInThread(root.channel_id, rootId, message);
    } catch {
      return { ok: false, reason: 'origin unavailable' };
    }
  }

  /** Delete a post this bot authored. Never throws. */
  async deletePost(postId) {
    if (!this.enabled || !postId) return { ok: false, reason: 'disabled' };
    try {
      await this.api('DELETE', `/posts/${encodeURIComponent(postId)}`);
      return { ok: true };
    } catch (err) {
      log.warn('chat thread delete failed', { error: err.message });
      return { ok: false, reason: err.message };
    }
  }

  /** Post a markdown message; returns { ok, postId } and never throws. */
  async post(message, props = {}) {
    if (!this.enabled) return { ok: false, reason: 'disabled' };
    try {
      const channelId = await this.resolveChannel();
      const post = await this.api('POST', '/posts', {
        channel_id: channelId,
        message: String(message).slice(0, 16_000),
        props: { from_axle: true, ...props },
      });
      return { ok: true, postId: post.id };
    } catch (err) {
      log.warn('chat post failed', { error: err.message });
      this.channelId = null;
      return { ok: false, reason: err.message };
    }
  }
}
