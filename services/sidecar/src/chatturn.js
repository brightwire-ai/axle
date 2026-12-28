// chat-turn (hub-admin MCP conversations PRD v0.3 H3, plan HA01): one visible chat turn on the spoke's own
// Mattermost. The sidecar posts as the spoke's Hub Agent bot (MATTERMOST_HUB_AGENT_TOKEN, Secret
// gateway-tokens) in `<team>/<channel>` (default `<MATTERMOST_HUB_AGENT_TEAM or first team>/hub`), with the
// attribution line and an @mention of the persona's bot, so the gateway starts a normal channel turn for that
// persona. It then collects the persona bot's posts made after the prompt: replies in the prompt thread, and
// new roots (root_id "") in any channel the Hub Agent can read. It stops 60 s after the last new persona post
// once at least one arrived, or at timeoutSeconds. The token stays in this pod: it is never in a result, an
// error or a log line (every message passes through scrub()).

import { clearHubAgentStamp, validHubAgentStamp, writeHubAgentStamp } from './hubagentstamp.js';

const USERNAME_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const AGENT_RE = /^[a-z][a-z0-9-]{0,40}$/;
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^[a-z0-9]{26}$/;
const MAX_TIMEOUT_SECONDS = 600;
const DEFAULT_TIMEOUT_SECONDS = 300;
const MAX_POSTS = 20;
// 2 lists x 20 posts x 1000 chars + the reply stay under the Control API's 64 KiB result cap.
const MAX_POST_CHARS = 1000;
const MAX_REPLY_CHARS = 6000;
const MAX_MESSAGE_CHARS = 8000;

export const CHAT_TURN_DEFAULTS = Object.freeze({
  channel: 'hub',
  pollSeconds: 5,
  idleSeconds: 60,
});

/** The hub-agent config the chart sets (templates/deployment-gateway.yaml, gateway.channels.mattermost.hubAgent). */
export function hubAgentConfig(env = process.env) {
  return {
    token: String(env.MATTERMOST_HUB_AGENT_TOKEN || '').trim(),
    url: String(env.MATTERMOST_URL || '')
      .trim()
      .replace(/\/$/, ''),
    team: String(env.MATTERMOST_HUB_AGENT_TEAM || '').trim(),
    channel: String(env.MATTERMOST_HUB_AGENT_CHANNEL || '').trim() || CHAT_TURN_DEFAULTS.channel,
  };
}

function scrubber(token) {
  return (value) => {
    const s = String(value ?? '');
    return token ? s.split(token).join('[REDACTED]') : s;
  };
}

class ChatTurnError extends Error {}

/**
 * createChatTurn({ hubAgent, fetchImpl, sleep, now, controlApi, log, stampDir }) -> async (directive) => result.
 * Returns `{ __status: 'rejected', error }` for bad params or missing configuration (fail closed, nothing posted)
 * and `{ __status: 'failed', error }` when Mattermost refuses a call.
 * A hub-agent stamp is checked before the post. The stamp directory must be set, and the
 * files are written for the Mattermost channel and thread session keys after the prompt
 * exists, then removed when the poll ends.
 */
export function createChatTurn({
  hubAgent = {},
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  now = () => Date.now(),
  controlApi = null,
  log = null,
  pollSeconds = CHAT_TURN_DEFAULTS.pollSeconds,
  idleSeconds = CHAT_TURN_DEFAULTS.idleSeconds,
  stampDir = process.env.AXLE_HUB_AGENT_STAMP_DIR || '',
} = {}) {
  const token = String(hubAgent.token || '');
  const scrub = scrubber(token);
  const rejected = (error) => ({ __status: 'rejected', error: scrub(error) });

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
      throw new ChatTurnError(scrub(`mattermost ${method} ${path.split('?')[0]}: ${err.message}`));
    }
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = typeof parsed?.message === 'string' ? parsed.message : text.slice(0, 200);
      throw new ChatTurnError(
        scrub(`mattermost ${method} ${path.split('?')[0]} ${res.status}: ${detail}`),
      );
    }
    return parsed;
  }

  function parseParams(p) {
    const persona = typeof p.persona === 'string' ? p.persona.trim().replace(/^@/, '') : '';
    if (!USERNAME_RE.test(persona))
      throw new ChatTurnError(
        'params.persona must be the persona bot username (lowercase letters, digits, . _ -)',
      );
    const message = typeof p.message === 'string' ? p.message.trim() : '';
    if (!message || message.length > MAX_MESSAGE_CHARS)
      throw new ChatTurnError(`params.message is required (1-${MAX_MESSAGE_CHARS} chars)`);
    const attribution = typeof p.attribution === 'string' ? p.attribution.trim() : '';
    if (attribution.length > 200 || /[\r\n]/.test(attribution))
      throw new ChatTurnError('params.attribution must be one line of at most 200 chars');
    const rawTimeout =
      p.timeoutSeconds == null ? DEFAULT_TIMEOUT_SECONDS : Number(p.timeoutSeconds);
    if (!Number.isInteger(rawTimeout) || rawTimeout < 1)
      throw new ChatTurnError(
        `params.timeoutSeconds must be an integer between 1 and ${MAX_TIMEOUT_SECONDS}`,
      );
    const timeoutSeconds = Math.min(rawTimeout, MAX_TIMEOUT_SECONDS);
    let team = hubAgent.team || '';
    let channel = hubAgent.channel || CHAT_TURN_DEFAULTS.channel;
    if (p.channel != null && p.channel !== '') {
      const m = /^([a-z0-9][a-z0-9._-]{0,63})\/([a-z0-9][a-z0-9._-]{0,63})$/.exec(
        String(p.channel).trim(),
      );
      if (!m) throw new ChatTurnError('params.channel must look like <team>/<channel>');
      [, team, channel] = m;
    }
    if (!NAME_RE.test(channel))
      throw new ChatTurnError('configured hub-agent channel is not a channel name');
    const correlationId = typeof p.correlationId === 'string' ? p.correlationId.slice(0, 120) : '';
    const agent = typeof p.agent === 'string' ? p.agent.trim() : '';
    if (agent && !AGENT_RE.test(agent))
      throw new ChatTurnError('params.agent must be the spoke persona id');
    return {
      persona,
      message,
      attribution,
      timeoutSeconds,
      team,
      channel,
      correlationId,
      agent,
      hubAgent: p.hubAgent ?? null,
    };
  }

  async function writeChatStamps(stamp, persona, agent, channelId, promptId) {
    const ids = [];
    if (agent) ids.push(agent);
    if (persona && !ids.includes(persona)) ids.push(persona);
    const files = [];
    for (const id of ids) {
      for (const key of [
        `agent:${id}:mattermost:channel:${channelId}`,
        `agent:${id}:mattermost:channel:${channelId}:thread:${promptId}`,
      ]) {
        const file = await writeHubAgentStamp(String(stampDir).trim(), key, stamp);
        if (!file) throw new ChatTurnError('hub agent stamp could not be written');
        files.push(file);
      }
    }
    if (!files.length) throw new ChatTurnError('hub agent stamp could not be written');
    return files;
  }

  async function resolveTeam(team) {
    const teams = await mm('GET', '/users/me/teams');
    const list = Array.isArray(teams) ? teams : [];
    if (!list.length) throw new ChatTurnError('the Hub Agent bot is not a member of any team');
    if (!team) return list[0];
    const found = list.find((t) => t.name === team || (ID_RE.test(team) && t.id === team));
    if (!found) throw new ChatTurnError(`the Hub Agent bot is not a member of team ${team}`);
    return found;
  }

  function shape(post) {
    return {
      postId: post.id,
      channelId: post.channel_id,
      rootId: post.root_id || '',
      text: String(post.message || '').slice(0, MAX_POST_CHARS),
      createAt: post.create_at,
    };
  }

  async function chatTurn(d) {
    const p = d.params && typeof d.params === 'object' ? d.params : {};
    let args;
    try {
      args = parseParams(p);
    } catch (err) {
      return rejected(err.message);
    }
    const stamp = args.hubAgent;
    if (stamp != null) {
      if (!validHubAgentStamp(stamp))
        return rejected('hub agent stamp is not valid; the turn was not started');
      if (!String(stampDir || '').trim())
        return rejected('hub agent stamp directory is not set; the turn was not started');
    }
    if (!token)
      return rejected(
        'MATTERMOST_HUB_AGENT_TOKEN is not set: the spoke has no Hub Agent credential (gateway.channels.mattermost.hubAgent.enabled); nothing was posted',
      );
    if (!/^https?:\/\//.test(hubAgent.url || ''))
      return rejected(
        'MATTERMOST_URL is not set: the sidecar does not know the spoke Mattermost; nothing was posted',
      );

    const base = {
      persona: args.persona,
      correlationId: args.correlationId,
      timeoutSeconds: args.timeoutSeconds,
    };
    const stampFiles = [];
    try {
      const me = await mm('GET', '/users/me');
      const team = await resolveTeam(args.team);
      const channel = await mm(
        'GET',
        `/teams/${encodeURIComponent(team.id)}/channels/name/${encodeURIComponent(args.channel)}`,
      );
      if (!channel?.id)
        throw new ChatTurnError(`channel ${args.channel} not found in team ${team.name}`);
      const bot = await mm('GET', `/users/username/${encodeURIComponent(args.persona)}`);
      if (!bot?.id) throw new ChatTurnError(`persona bot ${args.persona} not found`);
      if (bot.id === me?.id) throw new ChatTurnError('params.persona is the Hub Agent itself');

      const text = `${args.attribution ? `${args.attribution} ` : ''}@${args.persona} ${args.message}`;
      const prompt = await mm('POST', '/posts', { channel_id: channel.id, message: text });
      if (!prompt?.id) throw new ChatTurnError('mattermost did not return the prompt post');
      if (stamp) {
        try {
          stampFiles.push(
            ...(await writeChatStamps(stamp, args.persona, args.agent, channel.id, prompt.id)),
          );
          // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
        } catch (err) {
          await mm('DELETE', `/posts/${encodeURIComponent(prompt.id)}`).catch(() => {});
          return rejected('hub agent stamp could not be written; the turn was not started');
        }
      }
      const since = Number(prompt.create_at) || 0;
      const where = {
        team: team.name,
        channel: args.channel,
        channelId: channel.id,
        promptPostId: prompt.id,
      };
      if (controlApi?.enabled) {
        controlApi
          .postAudit(
            'sidecar.chat-turn.posted',
            { ...base, ...where, directive: d.id, requester: d.requester },
            d.id,
          )
          .catch(() => {});
      }
      log?.info?.('chat-turn prompt posted', { id: d.id, persona: args.persona, ...where });

      // Collect the persona's posts after the prompt until idle or timeout.
      const seen = new Map();
      const started = now();
      let lastNew = null;
      let timedOut = false;
      let pollError = null;
      for (;;) {
        try {
          const channels = [channel.id];
          const mine = await mm('GET', '/users/me/channels');
          for (const c of Array.isArray(mine) ? mine : []) {
            if (c?.id && c.id !== channel.id && Number(c.last_post_at) >= since)
              channels.push(c.id);
          }
          for (const id of channels) {
            const page = await mm(
              'GET',
              `/channels/${encodeURIComponent(id)}/posts?since=${since}`,
            );
            for (const post of Object.values(page?.posts || {})) {
              if (
                !post ||
                post.user_id !== bot.id ||
                post.id === prompt.id ||
                Number(post.delete_at) > 0
              )
                continue;
              if (Number(post.create_at) < since) continue;
              const inThread = post.root_id === prompt.id;
              const isRoot = !post.root_id;
              if (!inThread && !isRoot) continue;
              if (!seen.has(post.id)) lastNew = now();
              seen.set(post.id, shape(post));
            }
          }
          pollError = null;
        } catch (err) {
          pollError = err.message;
          log?.warn?.('chat-turn poll failed', { id: d.id, error: scrub(err.message) });
        }
        const t = now();
        if (lastNew !== null && t - lastNew >= idleSeconds * 1000) break;
        if (t - started >= args.timeoutSeconds * 1000) {
          timedOut = true;
          break;
        }
        await sleep(pollSeconds * 1000);
      }

      const posts = [...seen.values()].sort((a, b) => a.createAt - b.createAt);
      const strip = ({ createAt, ...rest }) => rest;
      const replies = posts
        .filter((x) => x.rootId === prompt.id)
        .slice(0, MAX_POSTS)
        .map(strip);
      const newRoots = posts
        .filter((x) => !x.rootId)
        .slice(0, MAX_POSTS)
        .map(strip);
      let reply = replies
        .map((x) => x.text.trim())
        .filter(Boolean)
        .join('\n\n')
        .slice(0, MAX_REPLY_CHARS);
      if (!reply) {
        reply = `No reply from @${args.persona} in the thread within ${args.timeoutSeconds} s.`;
        if (newRoots.length)
          reply += ` ${newRoots.length} new post(s) by @${args.persona} elsewhere.`;
      }
      return scrubResult(
        {
          ...base,
          ...where,
          replies,
          newRoots,
          reply,
          timedOut,
          durationMs: now() - started,
          ...(pollError ? { lastPollError: pollError } : {}),
        },
        scrub,
      );
    } catch (err) {
      const msg = err instanceof ChatTurnError ? err.message : `chat-turn failed: ${err.message}`;
      return { __status: 'failed', error: scrub(msg), ...base };
    } finally {
      for (const file of stampFiles) await clearHubAgentStamp(file);
    }
  }

  return chatTurn;
}

function scrubResult(result, scrub) {
  return JSON.parse(scrub(JSON.stringify(result)));
}
