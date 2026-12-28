// hub-agent-post (HA10 phase 2, Axle channel announcements on Mattermost spokes): the Control API asks this sidecar to
// post one plain-text message as the spoke's Hub Agent bot (MATTERMOST_HUB_AGENT_TOKEN) in <team>/<channel>
// (default MATTERMOST_HUB_AGENT_TEAM or the bot's first team, and MATTERMOST_HUB_AGENT_CHANNEL or `hub`). No agent
// turn runs: the post @mentions nobody. The post carries props.axle_directive = the directive id, and a re-dispatch
// finds that post instead of posting twice. The token stays in this pod: every message passes through scrub().

import { CHAT_TURN_DEFAULTS } from './chatturn.js';

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^[a-z0-9]{26}$/;
const MAX_MESSAGE = 2000;
const MAX_ERROR = 500;

class HubAgentPostError extends Error {}

function parseParams(p) {
  const team = typeof p.team === 'string' ? p.team.trim() : '';
  const channel = typeof p.channel === 'string' ? p.channel.trim() : '';
  if (team && !NAME_RE.test(team)) throw new Error('params.team must be a Mattermost team name');
  if (channel && !NAME_RE.test(channel))
    throw new Error('params.channel must be a Mattermost channel name');
  const message = typeof p.message === 'string' ? p.message : '';
  if (!message.trim() || message.length > MAX_MESSAGE || message.includes('\0'))
    throw new Error(`params.message is required (1-${MAX_MESSAGE} chars, no NUL)`);
  return { team, channel, message: message.trim() };
}

/**
 * createHubAgentPost({ hubAgent, fetchImpl, state }) -> async (directive) => result.
 * `{ posted: true, messageId, channelId, team, channel }` on success (also when a re-dispatch finds its own post);
 * `{ __status: 'rejected', error }` for bad params, a paused tenant or no Hub Agent credential (nothing posted);
 * `{ __status: 'failed', posted: false, error }` when Mattermost refuses a call.
 */
export function createHubAgentPost({ hubAgent = {}, fetchImpl = fetch, state = {} } = {}) {
  const token = String(hubAgent.token || '');
  const scrub = (value) => {
    const s = String(value ?? '');
    return token ? s.split(token).join('[REDACTED]') : s;
  };

  async function mm(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${hubAgent.url}/api/v4${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw new HubAgentPostError(
        scrub(`mattermost ${method} ${path.split('?')[0]}: ${err.message}`),
      );
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = parsed?.message || text.slice(0, 200) || `HTTP ${res.status}`;
      throw new HubAgentPostError(
        scrub(`mattermost ${method} ${path.split('?')[0]} ${res.status}: ${detail}`),
      );
    }
    return parsed;
  }

  return async (d) => {
    if (state.paused)
      return { __status: 'rejected', posted: false, error: 'tenant is paused; resume first' };
    let args;
    try {
      args = parseParams(d.params && typeof d.params === 'object' ? d.params : {});
    } catch (err) {
      return { __status: 'rejected', posted: false, error: err.message };
    }
    if (!token)
      return {
        __status: 'rejected',
        posted: false,
        error:
          'MATTERMOST_HUB_AGENT_TOKEN is not set: the spoke has no Hub Agent credential (gateway.channels.mattermost.hubAgent.enabled); nothing was posted',
      };
    if (!/^https?:\/\//.test(hubAgent.url || ''))
      return {
        __status: 'rejected',
        posted: false,
        error:
          'MATTERMOST_URL is not set: the sidecar does not know the spoke Mattermost; nothing was posted',
      };

    const teamName = args.team || String(hubAgent.team || '');
    const channelName =
      args.channel || String(hubAgent.channel || '') || CHAT_TURN_DEFAULTS.channel;
    try {
      const me = await mm('GET', '/users/me');
      const teams = await mm('GET', '/users/me/teams');
      const list = Array.isArray(teams) ? teams : [];
      if (!list.length)
        throw new HubAgentPostError('the Hub Agent bot is not a member of any team');
      const team = teamName
        ? list.find((t) => t.name === teamName || (ID_RE.test(teamName) && t.id === teamName))
        : list[0];
      if (!team)
        throw new HubAgentPostError(`the Hub Agent bot is not a member of team ${teamName}`);
      const channel = await mm(
        'GET',
        `/teams/${encodeURIComponent(team.id)}/channels/name/${encodeURIComponent(channelName)}`,
      );
      if (!channel?.id)
        throw new HubAgentPostError(`channel ${channelName} not found in team ${team.name}`);
      const base = { team: team.name, channel: channelName, channelId: channel.id };

      const recent = await mm(
        'GET',
        `/channels/${encodeURIComponent(channel.id)}/posts?per_page=50`,
      );
      const posts = recent && typeof recent.posts === 'object' ? Object.values(recent.posts) : [];
      const mine = posts.find(
        (x) => x && x.user_id === me?.id && x.props && x.props.axle_directive === d.id,
      );
      if (mine) return { posted: true, ...base, messageId: mine.id, reused: true };

      const post = await mm('POST', '/posts', {
        channel_id: channel.id,
        message: args.message,
        props: { axle_directive: d.id },
      });
      if (!post?.id) throw new HubAgentPostError('mattermost did not return the post');
      return { posted: true, ...base, messageId: post.id };
    } catch (err) {
      return {
        __status: 'failed',
        posted: false,
        error: scrub(String(err.message || 'failed')).slice(0, MAX_ERROR),
      };
    }
  };
}
