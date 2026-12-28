// Bot websocket intake for the Hub Mattermost mention router (ADR-011 amendment).
//
// Mattermost outgoing webhooks fire only in a public channel, and only for
// every post when that channel is set and trigger words are empty. A webhook
// with no channel requires trigger words, and a trigger word matches the first
// word of the post. Neither form can see a private channel.
//
// This listener connects as MATTERMOST_BOT_TOKEN (the axle-control bot) and
// forwards `posted` and `post_edited` events from public (O) and private (P)
// team channels into the same handler as POST /api/hooks/mattermost. Direct
// and group messages are dropped. The bot only receives a channel it has
// joined; hubMattermost.channelAutoJoin is what adds it to private channels.
//
// Posts that mention none of the configured usernames are not delivered, so
// the audit does not gain a row for every message in the team. The handler
// still checks the token, the author allowlist, loop protection, and dedupe.
// A post the hub-ops webhook also delivers is `duplicate` on the second arrival.
//
// The bot token authenticates the socket. It is not placed on the URL and it
// is not logged. The webhook token is passed only into the handler, the same
// way Mattermost presents it.

import { mattermostCall, scrubSecrets } from './chat.js';
import { messageMentionsUsername } from './hub-mattermost.js';
import { log as defaultLog } from './log.js';

const USER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RE = /^[a-z0-9]{8,32}$/;
const TEAM_CHANNEL = new Set(['O', 'P']);
const AUTH_WAIT_MS = 10_000;
const PING_MS = 30_000;
/** Posts older than this are not replayed on start or reconnect. */
export const CATCHUP_LOOKBACK_MS = 30 * 60 * 1000;
const CATCHUP_PAGES = 10;
const CATCHUP_PER_PAGE = 60;

/** `https://host` -> `wss://host/api/v4/websocket`, with userinfo and query stripped. */
export function mattermostWebSocketUrl(httpUrl) {
  let url;
  try {
    url = new URL(String(httpUrl || ''));
  } catch {
    throw new Error('mention listener: mattermost url is not a URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error('mention listener: mattermost url must be http or https');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = '/api/v4/websocket';
  return url.toString();
}

function usernameOf(raw) {
  const name = String(raw || '')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  return USER_RE.test(name) ? name : '';
}

async function frameText(data) {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data))
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  if (data && typeof data.text === 'function') return data.text();
  return '';
}

/**
 * A Mattermost `posted` or `post_edited` frame, as the outgoing-webhook body
 * the mention handler already accepts. Null when it is not a team-channel
 * post, not a configured @mention, or not a usable id. `token` is the webhook
 * token, not the bot token.
 */
export function candidateHookBody({ frame, token, rules }) {
  const event = frame?.event;
  if (event !== 'posted' && event !== 'post_edited') return null;
  const data = frame.data && typeof frame.data === 'object' ? frame.data : {};
  const channelType = String(data.channel_type || '');
  if (!TEAM_CHANNEL.has(channelType)) return null;
  let post = data.post;
  if (typeof post === 'string') {
    try {
      post = JSON.parse(post);
    } catch {
      return null;
    }
  }
  if (!post || typeof post !== 'object') return null;
  if (typeof post.type === 'string' && post.type.startsWith('system_')) return null;
  const text = typeof post.message === 'string' ? post.message : '';
  if (!text.trim()) return null;
  if (!(rules || []).some((rule) => messageMentionsUsername(text, rule.mention))) return null;
  const postId = String(post.id || '');
  const channelId = String(post.channel_id || '');
  const userId = String(post.user_id || '');
  if (!ID_RE.test(postId) || !ID_RE.test(channelId) || !ID_RE.test(userId)) return null;
  const rootRaw = String(post.root_id || '');
  return {
    body: {
      token,
      post_id: postId,
      channel_id: channelId,
      channel_name: String(data.channel_name || '').toLowerCase(),
      team_id: String(data.team_id || frame.broadcast?.team_id || ''),
      user_id: userId,
      user_name: usernameOf(data.sender_name),
      text,
      root_id: ID_RE.test(rootRaw) ? rootRaw : '',
      create_at: Number(post.create_at) || undefined,
    },
  };
}

/**
 * Connect, authenticate, and forward candidate mentions. Returns `{ stop }`.
 * Does nothing when the router is off, the listener flag is false, or the
 * Mattermost URL, bot token, or webhook token is missing.
 */
export function startMentionListener({
  config,
  mattermost = {},
  hook,
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = fetch,
  lookupUser = null,
  now = () => Date.now(),
  log = defaultLog,
  schedule = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  cancel = (timer) => clearTimeout(timer),
  every = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
  cancelEvery = (timer) => clearInterval(timer),
} = {}) {
  const idle = { stop() {} };
  if (!config?.enabled || config.listener === false) return idle;
  if (
    !mattermost.url ||
    !mattermost.token ||
    !config.tokens?.length ||
    typeof hook !== 'function'
  ) {
    log.warn('mention listener idle', {
      reason: 'mattermost url, bot token, or webhook token is missing',
    });
    return idle;
  }
  if (typeof WebSocketImpl !== 'function') {
    log.warn('mention listener idle', { reason: 'WebSocket is not available' });
    return idle;
  }

  let stopped = false;
  let generation = 0;
  let attempt = 0;
  let seq = 0;
  let socket = null;
  let retry = null;
  let authWait = null;
  let ping = null;
  let lastSeenAt = 0;
  let catchUpSettled = false;
  let pendingLiveAt = 0;
  const handed = new Set();
  const secrets = [mattermost.token, ...config.tokens].filter(
    (s) => typeof s === 'string' && s.length >= 8,
  );

  const resolveUser =
    lookupUser ||
    (async (userId) => {
      const res = await mattermostCall({
        url: mattermost.url,
        token: mattermost.token,
        method: 'GET',
        path: `/users/${encodeURIComponent(userId)}`,
        fetchImpl,
      });
      return usernameOf(res.body?.username);
    });

  function clearSocketTimers() {
    if (authWait) cancel(authWait);
    authWait = null;
    if (ping) cancelEvery(ping);
    ping = null;
  }

  function scheduleReconnect() {
    if (stopped || retry) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    attempt += 1;
    retry = schedule(() => {
      retry = null;
      connect();
    }, delay);
  }

  function advanceLastSeen(createAt) {
    const at = Number(createAt);
    if (Number.isFinite(at) && at > lastSeenAt) lastSeenAt = at;
  }

  function noteSeen(postId, createAt, { advanceCursor = true } = {}) {
    if (advanceCursor) {
      if (catchUpSettled) {
        advanceLastSeen(createAt);
      } else {
        const at = Number(createAt);
        if (Number.isFinite(at) && at > pendingLiveAt) pendingLiveAt = at;
      }
    }
    if (postId) handed.add(postId);
  }

  async function deliver(frame, { advanceCursor = true } = {}) {
    const candidate = candidateHookBody({ frame, token: config.tokens[0], rules: config.rules });
    if (!candidate) return 'ignored';
    let { body } = candidate;
    if (handed.has(body.post_id)) return 'duplicate';
    handed.add(body.post_id);
    if (!body.user_name) {
      try {
        body = { ...body, user_name: await resolveUser(body.user_id) };
      } catch (err) {
        handed.delete(body.post_id);
        log.warn('mention listener user lookup failed', {
          error: scrubSecrets(err.message || 'lookup failed', secrets).slice(0, 200),
        });
        return 'failed';
      }
    }
    if (!body.user_name) {
      handed.delete(body.post_id);
      return 'failed';
    }
    try {
      await hook({ body, intake: 'listener' });
      noteSeen(body.post_id, body.create_at, { advanceCursor });
      return 'handled';
    } catch (err) {
      handed.delete(body.post_id);
      log.warn('mention listener delivery failed', {
        postId: body.post_id,
        error: scrubSecrets(err.message || 'delivery failed', secrets).slice(0, 200),
      });
      return 'failed';
    }
  }

  async function catchUp(gen) {
    const floor = now() - CATCHUP_LOOKBACK_MS;
    const since = lastSeenAt > 0 ? Math.max(floor, lastSeenAt - 1) : floor;
    let teamsRes;
    try {
      teamsRes = await mattermostCall({
        url: mattermost.url,
        token: mattermost.token,
        method: 'GET',
        path: '/users/me/teams',
        fetchImpl,
      });
    } catch (err) {
      log.warn('mention listener catch-up failed', {
        error: scrubSecrets(err.message || 'teams failed', secrets).slice(0, 200),
      });
      return;
    }
    if (gen !== generation || stopped) return;
    if (!teamsRes.ok) {
      log.warn('mention listener catch-up failed', { error: teamsRes.reason || 'teams failed' });
      return;
    }
    const teams = Array.isArray(teamsRes.body) ? teamsRes.body : [];
    const channels = [];
    let complete = true;
    for (const team of teams) {
      if (gen !== generation || stopped) return;
      const teamId = String(team?.id || '');
      if (!ID_RE.test(teamId)) continue;
      const listed = await mattermostCall({
        url: mattermost.url,
        token: mattermost.token,
        method: 'GET',
        path: `/users/me/teams/${encodeURIComponent(teamId)}/channels`,
        fetchImpl,
      });
      if (!listed.ok || !Array.isArray(listed.body)) {
        complete = false;
        continue;
      }
      for (const channel of listed.body) {
        const type = String(channel?.type || '');
        const id = String(channel?.id || '');
        if (!TEAM_CHANNEL.has(type) || !ID_RE.test(id)) continue;
        channels.push({ id, type, name: String(channel.name || ''), team_id: teamId });
      }
    }
    const pending = [];
    for (const channel of channels) {
      if (gen !== generation || stopped) return;
      for (let page = 0; page < CATCHUP_PAGES; page += 1) {
        const listed = await mattermostCall({
          url: mattermost.url,
          token: mattermost.token,
          method: 'GET',
          path: `/channels/${encodeURIComponent(channel.id)}/posts?since=${since}&page=${page}&per_page=${CATCHUP_PER_PAGE}`,
          fetchImpl,
        });
        if (
          !listed.ok ||
          !listed.body ||
          typeof listed.body !== 'object' ||
          Array.isArray(listed.body)
        ) {
          complete = false;
          break;
        }
        const posts =
          listed.body.posts && typeof listed.body.posts === 'object' ? listed.body.posts : {};
        const batch = Object.values(posts);
        for (const post of batch) {
          const at = Number(post?.create_at) || 0;
          if (at < floor) continue;
          pending.push({ post, channel });
        }
        if (batch.length < CATCHUP_PER_PAGE) break;
        if (page === CATCHUP_PAGES - 1) complete = false;
      }
    }
    pending.sort(
      (a, b) =>
        (Number(a.post.create_at) || 0) - (Number(b.post.create_at) || 0) ||
        String(a.post.id).localeCompare(String(b.post.id)),
    );
    let newestHandledAt = 0;
    let failedDelivery = false;
    for (const { post, channel } of pending) {
      if (gen !== generation || stopped) return;
      const outcome = await deliver(
        {
          event: 'posted',
          broadcast: { team_id: channel.team_id },
          data: {
            channel_type: channel.type,
            channel_name: channel.name,
            team_id: channel.team_id,
            sender_name: '',
            post,
          },
        },
        { advanceCursor: false },
      );
      if (outcome === 'failed') {
        failedDelivery = true;
        continue;
      }
      const at = Number(post?.create_at);
      if (Number.isFinite(at) && at > newestHandledAt) newestHandledAt = at;
    }
    if (gen !== generation || stopped) return;
    if (complete && !failedDelivery) {
      catchUpSettled = true;
      advanceLastSeen(Math.max(newestHandledAt, pendingLiveAt));
      pendingLiveAt = 0;
    }
    if (pending.length) log.info('mention listener catch-up', { posts: pending.length, since });
  }

  function connect() {
    if (stopped) return;
    const gen = ++generation;
    clearSocketTimers();
    let url;
    try {
      url = mattermostWebSocketUrl(mattermost.url);
    } catch (err) {
      log.warn('mention listener url rejected', { error: err.message });
      return;
    }
    let ws;
    try {
      ws = new WebSocketImpl(url);
    } catch (err) {
      log.warn('mention listener connect failed', {
        error: scrubSecrets(err.message || 'connect failed', secrets).slice(0, 200),
      });
      scheduleReconnect();
      return;
    }
    socket = ws;
    let authed = false;
    let authSeq = null;

    const send = (action, data = {}) => {
      seq += 1;
      const id = seq;
      ws.send(JSON.stringify({ seq: id, action, data }));
      return id;
    };

    const onOpen = () => {
      if (gen !== generation || stopped || authSeq !== null) return;
      try {
        authSeq = send('authentication_challenge', { token: mattermost.token });
      } catch (err) {
        log.warn('mention listener auth send failed', {
          error: scrubSecrets(err.message || 'auth send failed', secrets).slice(0, 200),
        });
        try {
          ws.close();
        } catch {
          /* close handler reconnects */
        }
        return;
      }
      authWait = schedule(() => {
        authWait = null;
        if (authed || gen !== generation || stopped) return;
        log.warn('mention listener auth timed out');
        try {
          ws.close();
        } catch {
          /* close handler reconnects */
        }
      }, AUTH_WAIT_MS);
    };
    ws.addEventListener('open', onOpen);
    if (ws.readyState === 1) onOpen();

    ws.addEventListener('message', (ev) => {
      if (gen !== generation || stopped) return;
      void (async () => {
        let frame;
        try {
          frame = JSON.parse(await frameText(ev.data));
        } catch {
          return;
        }
        if (gen !== generation || stopped) return;
        if (!frame || typeof frame !== 'object') return;
        if (frame.seq_reply !== undefined) {
          if (frame.seq_reply !== authSeq || authed) return;
          if (frame.status === 'OK') {
            authed = true;
            attempt = 0;
            if (authWait) cancel(authWait);
            authWait = null;
            if (!ping) {
              ping = every(() => {
                if (gen !== generation || stopped || ws.readyState !== 1) return;
                try {
                  send('ping');
                } catch {
                  /* close handler reconnects */
                }
              }, PING_MS);
            }
            log.info('mention listener authenticated');
            catchUpSettled = false;
            void catchUp(gen);
          } else {
            log.warn('mention listener auth failed');
            try {
              ws.close();
            } catch {
              /* close handler reconnects */
            }
          }
          return;
        }
        if (!authed) return;
        await deliver(frame);
      })();
    });

    ws.addEventListener('close', () => {
      if (gen !== generation || stopped) return;
      clearSocketTimers();
      log.warn('mention listener closed');
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      if (gen !== generation || stopped) return;
      log.warn('mention listener socket error');
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      generation += 1;
      clearSocketTimers();
      if (retry) cancel(retry);
      retry = null;
      try {
        socket?.close();
      } catch {
        /* already closed */
      }
      socket = null;
    },
  };
}
