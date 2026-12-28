// Bot websocket intake. The socket authenticates with the bot token. Candidate
// mentions are handed to the same handler as POST /api/hooks/mattermost.
// The bot token and the webhook token stay out of logs and out of the URL.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  candidateHookBody,
  mattermostWebSocketUrl,
  startMentionListener,
} from '../src/mention-listener.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { createMentionHook } from '../src/mention-router.js';
import { FakeAudit } from './fakes.js';

const TOKEN = 'w'.repeat(32);
const SIGNING = 's'.repeat(40);
const BOT = 'b'.repeat(24);
const POST = 'p'.repeat(26);
const CHAN = 'c'.repeat(26);
const USER = 'u'.repeat(26);

class FakeSocket {
  static sockets = [];

  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.listeners = {};
    FakeSocket.sockets.push(this);
  }

  addEventListener(type, fn) {
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    (this.listeners[type] ||= []).push(fn);
  }

  send(data) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
    for (const fn of this.listeners.close || []) fn({ code: 1000 });
  }

  emit(type, ev) {
    if (type === 'open') this.readyState = 1;
    for (const fn of this.listeners[type] || []) fn(ev);
  }
}

function quietLog() {
  const lines = [];
  const push = (level, msg, extra) => lines.push({ level, msg, extra });
  return {
    lines,
    info: (msg, extra) => push('info', msg, extra),
    warn: (msg, extra) => push('warn', msg, extra),
  };
}

function timers() {
  const pending = [];
  return {
    pending,
    schedule(fn, ms) {
      const timer = { fn, ms, cleared: false };
      pending.push(timer);
      return timer;
    },
    cancel(timer) {
      if (timer) timer.cleared = true;
    },
  };
}

function posted({
  channelType = 'P',
  channelName = 'your-org-ops',
  message = 'hey @hub-admin-assistant status',
  sender = '@casey',
  postId = POST,
  userId = USER,
} = {}) {
  return JSON.stringify({
    event: 'posted',
    broadcast: { channel_id: CHAN, team_id: 'team0000000000000000000001' },
    data: {
      channel_type: channelType,
      channel_name: channelName,
      channel_display_name: channelName,
      team_id: 'team0000000000000000000001',
      sender_name: sender,
      post: JSON.stringify({
        id: postId,
        create_at: 1_700_000_000_000,
        user_id: userId,
        channel_id: CHAN,
        root_id: '',
        message,
        type: '',
        props: {},
      }),
    },
  });
}

function start(over = {}) {
  FakeSocket.sockets = [];
  const log = quietLog();
  const clock = timers();
  const delivered = [];
  const listener = startMentionListener({
    config: {
      enabled: true,
      listener: true,
      tokens: [TOKEN],
      rules: [
        {
          name: 'hub-admin-assistant',
          channel: '',
          mention: 'hub-admin-assistant',
          authors: ['casey', 'carlos'],
        },
      ],
    },
    mattermost: { url: 'https://chat.example.test', token: BOT },
    hook: async (input) => {
      delivered.push(input);
      return { status: 202, body: { outcome: 'routed' } };
    },
    WebSocketImpl: FakeSocket,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '[]' }),
    schedule: clock.schedule,
    cancel: clock.cancel,
    every: () => ({ kind: 'ping' }),
    cancelEvery: () => {},
    log,
    ...over,
  });
  return { listener, log, clock, delivered, ws: () => FakeSocket.sockets.at(-1) };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function authenticate(ws) {
  ws.emit('open');
  ws.emit('message', { data: JSON.stringify({ status: 'OK', seq_reply: ws.sent[0].seq }) });
  await flush();
}

test('the websocket url carries no userinfo, query, or token', () => {
  const url = mattermostWebSocketUrl('https://user:secret@chat.example.test/team?token=secret');
  assert.equal(url, 'wss://chat.example.test/api/v4/websocket');
  assert.equal(url.includes('secret'), false);
  assert.equal(
    mattermostWebSocketUrl('http://chat.example.test'),
    'ws://chat.example.test/api/v4/websocket',
  );
  assert.throws(() => mattermostWebSocketUrl('ftp://chat.example.test'), /http or https/);
});

test('a private or public team-channel mention is delivered; DMs, group messages, and other posts are not', async () => {
  const { listener, log, delivered, ws } = start();
  const socket = ws();
  assert.equal(socket.url, 'wss://chat.example.test/api/v4/websocket');
  await authenticate(socket);
  assert.equal(socket.sent[0].action, 'authentication_challenge');
  assert.equal(socket.sent[0].data.token, BOT);
  assert.equal(
    log.lines.some((line) => line.msg === 'mention listener authenticated'),
    true,
  );

  socket.emit('message', { data: posted() });
  await flush();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].intake, 'listener');
  assert.equal(delivered[0].body.token, TOKEN);
  assert.equal(delivered[0].body.user_name, 'casey');
  assert.equal(delivered[0].body.channel_name, 'your-org-ops');
  assert.equal(delivered[0].body.text.includes('@hub-admin-assistant'), true);

  socket.emit('message', {
    data: posted({ channelType: 'O', channelName: 'town-square', postId: 'o'.repeat(26) }),
  });
  socket.emit('message', {
    data: posted({ channelType: 'D', channelName: 'dm', postId: 'd'.repeat(26) }),
  });
  socket.emit('message', {
    data: posted({ channelType: 'G', channelName: 'group', postId: 'g'.repeat(26) }),
  });
  socket.emit('message', { data: posted({ message: 'no mention here', postId: 'n'.repeat(26) }) });
  socket.emit('message', {
    data: JSON.stringify({
      event: 'posted',
      data: {
        channel_type: 'P',
        channel_name: 'your-org-ops',
        post: JSON.stringify({
          id: 's'.repeat(26),
          channel_id: CHAN,
          user_id: USER,
          message: '@hub-admin-assistant joined',
          type: 'system_join_channel',
        }),
      },
    }),
  });
  await flush();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].body.channel_name, 'town-square');
  const logged = JSON.stringify(log.lines);
  assert.equal(logged.includes(TOKEN), false);
  assert.equal(logged.includes(BOT), false);
  listener.stop();
});

test('a display name is resolved before the handler sees the post', async () => {
  const lookups = [];
  const { listener, delivered, ws } = start({
    lookupUser: async (userId) => {
      lookups.push(userId);
      return 'carlos';
    },
  });
  const socket = ws();
  await authenticate(socket);
  socket.emit('message', { data: posted({ sender: 'Carlos Admin', postId: 'k'.repeat(26) }) });
  await flush();
  assert.deepEqual(lookups, [USER]);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].body.user_name, 'carlos');
  listener.stop();
});

test('the socket reconnects after close and stops cleanly', async () => {
  const { listener, clock, ws } = start();
  const first = ws();
  await authenticate(first);
  first.close();
  const retry = clock.pending.filter((timer) => !timer.cleared);
  assert.equal(retry.length, 1);
  assert.equal(retry[0].ms, 1000);
  retry[0].fn();
  assert.equal(FakeSocket.sockets.length, 2);
  const queued = clock.pending.length;
  listener.stop();
  FakeSocket.sockets[1].close();
  assert.equal(clock.pending.length, queued);
});

test('the listener is idle when the router or the flag is off', () => {
  FakeSocket.sockets = [];
  const off = startMentionListener({
    config: { enabled: false, listener: false, tokens: [], rules: [] },
    mattermost: { url: 'https://chat.example.test', token: BOT },
    hook: async () => {},
    WebSocketImpl: FakeSocket,
  });
  off.stop();
  assert.equal(FakeSocket.sockets.length, 0);
  const flagged = startMentionListener({
    config: { enabled: true, listener: false, tokens: [TOKEN], rules: [] },
    mattermost: { url: 'https://chat.example.test', token: BOT },
    hook: async () => {},
    WebSocketImpl: FakeSocket,
  });
  flagged.stop();
  assert.equal(FakeSocket.sockets.length, 0);
});

test('a private-channel mention fans out through the mention handler', async () => {
  const queue = new MemoryMentionQueue();
  const harness = [];
  const audit = new FakeAudit();
  const hook = createMentionHook({
    config: {
      enabled: true,
      listener: true,
      tokens: [TOKEN],
      signingSecret: SIGNING,
      rules: [
        {
          name: 'hub-admin-assistant',
          channel: '',
          mention: 'hub-admin-assistant',
          authors: ['casey', 'carlos'],
          routes: [{ type: 'queue' }, { type: 'webhook', url: 'https://hooks.example.test/grok' }],
        },
      ],
      ignoreUsernames: ['hub-admin-assistant', 'carlos-admin'],
      replayWindowSeconds: 600,
      perAuthorPerMinute: 6,
      perChannelPerMinute: 30,
    },
    audit,
    queue,
    mattermost: { url: 'https://chat.example.test', token: 'mm-bot-token-0123456789' },
    fetchImpl: async (url) => {
      const path = String(url);
      const json = (status, body) => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(body),
      });
      if (path.includes('hooks.example.test')) {
        harness.push(path);
        return json(200, {});
      }
      if (path.endsWith('/users/me'))
        return json(200, { id: 'm'.repeat(26), username: 'axle-control' });
      if (path.includes('/posts/')) return json(200, { id: POST, root_id: '', props: {} });
      if (path.includes('/users/'))
        return json(200, { id: USER, username: 'casey', is_bot: false });
      return json(500, {});
    },
    now: () => 1_700_000_000_000,
  });
  const { listener, delivered, ws } = start({ hook });
  await authenticate(ws());
  ws().emit('message', { data: posted() });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(delivered.length, 0);
  assert.equal(harness.length, 1);
  const row = queue.rows.get(POST);
  assert.equal(row.status, 'handled');
  assert.equal(row.channelName, 'your-org-ops');
  const received = audit.events.find((event) => event.event === 'mention.received');
  assert.equal(received.data.intake, 'listener');
  assert.equal(received.data.outcome, 'routed');
  assert.equal(received.data.channelName, 'your-org-ops');
  assert.equal(JSON.stringify(audit.events).includes('@hub-admin-assistant'), false);
  assert.equal(JSON.stringify(audit.events).includes(TOKEN), false);
  listener.stop();
});

const LOOKBACK_MS = 30 * 60 * 1000;
const TEAM = 't'.repeat(26);
const NOW = 1_700_000_000_000;

function mmJson(body) {
  return { ok: true, status: 200, text: async () => JSON.stringify(body) };
}

function restPost({ id, createAt, message }) {
  return {
    id,
    create_at: createAt,
    user_id: USER,
    channel_id: CHAN,
    root_id: '',
    message,
    type: '',
  };
}

function reconnect(clock) {
  const retry = clock.pending.filter((timer) => !timer.cleared).at(-1);
  assert.ok(retry);
  retry.fn();
}

test('a post during disconnect is routed once on reconnect', async () => {
  const missed = 'm'.repeat(26);
  let online = true;
  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'P', name: 'your-org-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        if (online) return mmJson({ order: [], posts: {} });
        const post = restPost({
          id: missed,
          createAt: NOW - 60_000,
          message: '@hub-admin-assistant while you were gone',
        });
        return mmJson({ order: [missed], posts: { [missed]: post } });
      }
      return mmJson([]);
    },
  });
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 0);
  online = false;
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].body.post_id, missed);
  assert.equal(delivered[0].intake, 'listener');
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 1);
  listener.stop();
});

test('an already routed post is not routed again from catch-up', async () => {
  const live = 'l'.repeat(26);
  const message = '@hub-admin-assistant already here';
  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'O', name: 'hub-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const post = restPost({ id: live, createAt: NOW - 5_000, message });
        return mmJson({ order: [live], posts: { [live]: post } });
      }
      return mmJson([]);
    },
  });
  const socket = ws();
  await authenticate(socket);
  await flush();
  assert.equal(delivered.length, 1);
  socket.emit('message', { data: posted({ postId: live, message }) });
  await flush();
  assert.equal(delivered.length, 1);
  socket.close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 1);
  listener.stop();
});

test('catch-up honors a 30 minute lookback', async () => {
  const oldId = 'o'.repeat(26);
  const freshId = 'f'.repeat(26);
  const sinceSeen = [];
  const { listener, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'P', name: 'your-org-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        sinceSeen.push(Number(new URL(url).searchParams.get('since')));
        const old = restPost({
          id: oldId,
          createAt: NOW - 31 * 60 * 1000,
          message: '@hub-admin-assistant old',
        });
        const fresh = restPost({
          id: freshId,
          createAt: NOW - 60_000,
          message: '@hub-admin-assistant fresh',
        });
        return mmJson({ order: [freshId, oldId], posts: { [oldId]: old, [freshId]: fresh } });
      }
      return mmJson([]);
    },
  });
  await authenticate(ws());
  await flush();
  assert.ok(sinceSeen.length >= 1);
  assert.ok(sinceSeen.every((since) => since >= NOW - LOOKBACK_MS));
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [freshId],
  );
  listener.stop();
});

test('candidateHookBody accepts an edited post and rejects a frame with no post', () => {
  const rules = [{ mention: 'hub-admin-assistant' }];
  const frame = JSON.parse(posted());
  frame.event = 'post_edited';
  const edited = candidateHookBody({ frame, token: TOKEN, rules });
  assert.equal(edited.body.post_id, POST);
  assert.equal(
    candidateHookBody({ frame: { event: 'posted', data: {} }, token: TOKEN, rules }),
    null,
  );
});

test('ping seq_reply and duplicate auth replies do not re-authenticate or re-run catch-up', async () => {
  let pingFn = null;
  let catchUpCalls = 0;
  const { listener, clock, log, ws } = start({
    now: () => NOW,
    every: (fn) => {
      pingFn = fn;
      return { kind: 'ping' };
    },
    fetchImpl: async (url) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/users/me/teams')) {
        catchUpCalls += 1;
        return mmJson([{ id: TEAM }]);
      }
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'P', name: 'your-org-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) return mmJson({ order: [], posts: {} });
      return mmJson([]);
    },
  });

  const first = ws();
  await authenticate(first);
  await flush();
  assert.equal(log.lines.filter((line) => line.msg === 'mention listener authenticated').length, 1);
  assert.equal(catchUpCalls, 1);
  assert.equal(typeof pingFn, 'function');

  // Trigger a periodic ping and reply with Mattermost's OK seq_reply.
  pingFn();
  const pingFrame = first.sent.at(-1);
  assert.equal(pingFrame.action, 'ping');
  assert.notEqual(pingFrame.seq, first.sent[0].seq);
  first.emit('message', {
    data: JSON.stringify({
      status: 'OK',
      seq_reply: pingFrame.seq,
      data: { text: 'pong', node_id: 'node-1' },
    }),
  });
  await flush();

  // Duplicate auth reply and non-auth FAIL reply must also be no-ops.
  first.emit('message', {
    data: JSON.stringify({ status: 'OK', seq_reply: first.sent[0].seq }),
  });
  first.emit('message', {
    data: JSON.stringify({ status: 'FAIL', seq_reply: pingFrame.seq + 1 }),
  });
  await flush();

  assert.equal(log.lines.filter((line) => line.msg === 'mention listener authenticated').length, 1);
  assert.equal(catchUpCalls, 1);
  assert.equal(first.readyState, 1);
  assert.equal(
    log.lines.some((line) => line.msg === 'mention listener auth failed'),
    false,
  );

  // An actual auth FAIL matching the new connection's authSeq still closes the socket.
  first.close();
  reconnect(clock);
  const second = ws();
  second.emit('open');
  second.emit('message', {
    data: JSON.stringify({ status: 'FAIL', seq_reply: second.sent[0].seq }),
  });
  await flush();
  assert.equal(second.readyState, 3);
  assert.equal(
    log.lines.some((line) => line.msg === 'mention listener auth failed'),
    true,
  );
  listener.stop();
});

test('catch-up advances since cursor to newest handled post create_at across out-of-order posts and reconnects', async () => {
  const idA = 'a'.repeat(26);
  const idB = 'b'.repeat(26);
  const idC = 'c'.repeat(26);
  const tA = NOW - 60_000;
  const tB = NOW - 30_000;
  const tC = NOW - 10_000;
  const sinceSeen = [];
  const allPosts = [
    restPost({ id: idB, createAt: tB, message: 'plain update with no mention' }),
    restPost({ id: idA, createAt: tA, message: '@hub-admin-assistant first check' }),
  ];

  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'P', name: 'your-org-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceSeen.push(since);
        const matching = allPosts.filter((post) => post.create_at > since);
        const posts = Object.fromEntries(matching.map((post) => [post.id, post]));
        return mmJson({ order: matching.map((post) => post.id), posts });
      }
      return mmJson([]);
    },
  });

  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS]);
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [idA],
  );

  // Reconnect with no new posts: since advances to tB - 1 (1ms overlap for strict `>` API),
  // so idA is no longer re-read and no mention is re-delivered.
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS, tB - 1]);
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [idA],
  );

  // Empty/unchanged catch-up keeps cursor at tB - 1, then a new mention at tC advances cursor to tC - 1.
  allPosts.push(restPost({ id: idC, createAt: tC, message: '@hub-admin-assistant follow-up' }));
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS, tB - 1, tB - 1]);
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [idA, idC],
  );

  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS, tB - 1, tB - 1, tC - 1]);
  listener.stop();
});

test('equal-timestamp posts across two channels are not skipped on reconnect', async () => {
  const chan2 = 'g'.repeat(26);
  const idChan1 = 'h'.repeat(26);
  const idChan2 = 'i'.repeat(26);
  const sameTs = NOW - 30_000;
  let disconnectHappened = false;
  const sinceSeen = [];

  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`)) {
        return mmJson([
          { id: CHAN, type: 'P', name: 'chan-one', team_id: TEAM },
          { id: chan2, type: 'P', name: 'chan-two', team_id: TEAM },
        ]);
      }
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceSeen.push(since);
        if (!disconnectHappened) return mmJson({ order: [], posts: {} });
        const p = restPost({ id: idChan1, createAt: sameTs, message: '@hub-admin-assistant ch1' });
        return p.create_at > since
          ? mmJson({ order: [idChan1], posts: { [idChan1]: p } })
          : mmJson({ order: [], posts: {} });
      }
      if (path.endsWith(`/channels/${chan2}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        if (!disconnectHappened) return mmJson({ order: [], posts: {} });
        const p = {
          ...restPost({ id: idChan2, createAt: sameTs, message: '@hub-admin-assistant ch2' }),
          channel_id: chan2,
        };
        return p.create_at > since
          ? mmJson({ order: [idChan2], posts: { [idChan2]: p } })
          : mmJson({ order: [], posts: {} });
      }
      return mmJson([]);
    },
  });

  const first = ws();
  await authenticate(first);
  await flush();

  // Live mention arrives on chan1 at sameTs, advancing lastSeenAt to sameTs.
  first.emit('message', {
    data: JSON.stringify({
      event: 'posted',
      broadcast: { channel_id: CHAN, team_id: TEAM },
      data: {
        channel_type: 'P',
        channel_name: 'chan-one',
        team_id: TEAM,
        sender_name: '@casey',
        post: JSON.stringify(
          restPost({ id: idChan1, createAt: sameTs, message: '@hub-admin-assistant ch1' }),
        ),
      },
    }),
  });
  await flush();
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [idChan1],
  );

  // Another channel receives a mention at the exact same millisecond during disconnect.
  disconnectHappened = true;
  first.close();
  reconnect(clock);
  await authenticate(ws());
  await flush();

  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS, sameTs - 1]);
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [idChan1, idChan2],
  );
  listener.stop();
});

test('user-lookup failure removes post from handed so catch-up replay delivers it', async () => {
  const missedId = 'j'.repeat(26);
  const ts = NOW - 40_000;
  let lookupAttempt = 0;
  const sinceSeen = [];

  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    lookupUser: async () => {
      lookupAttempt += 1;
      if (lookupAttempt === 1) throw new Error('temporary directory error');
      if (lookupAttempt === 2) return '';
      return 'casey';
    },
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/teams/${TEAM}/channels`))
        return mmJson([{ id: CHAN, type: 'P', name: 'your-org-ops', team_id: TEAM }]);
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceSeen.push(since);
        const p = restPost({ id: missedId, createAt: ts, message: '@hub-admin-assistant retry' });
        return p.create_at > since
          ? mmJson({ order: [missedId], posts: { [missedId]: p } })
          : mmJson({ order: [], posts: {} });
      }
      return mmJson([]);
    },
  });

  // Attempt 1: lookupUser throws -> not delivered, not stuck in handed, cursor not advanced.
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 0);

  // Attempt 2: lookupUser returns empty -> still not delivered, cursor not advanced.
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.equal(delivered.length, 0);

  // Attempt 3: lookupUser succeeds -> replayed and delivered, cursor advances on next reconnect.
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [missedId],
  );

  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceSeen, [NOW - LOOKBACK_MS, NOW - LOOKBACK_MS, NOW - LOOKBACK_MS, ts - 1]);
  listener.stop();
});

test('live websocket delivery after a failed catch-up does not advance cursor past unreplayed posts', async () => {
  const chan2 = 'k'.repeat(26);
  const missedId = 'l'.repeat(26);
  const liveId = 'm'.repeat(26);
  const tMissed = NOW - 60_000;
  const tLive = NOW - 20_000;
  let chan1Fails = true;
  const sinceByChan = { [CHAN]: [], [chan2]: [] };

  const { listener, clock, delivered, ws } = start({
    now: () => NOW,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`)) {
        return mmJson([
          { id: CHAN, type: 'P', name: 'chan-one', team_id: TEAM },
          { id: chan2, type: 'P', name: 'chan-two', team_id: TEAM },
        ]);
      }
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceByChan[CHAN].push(since);
        if (chan1Fails) return { ok: false, status: 500, text: async () => 'error' };
        const p = restPost({
          id: missedId,
          createAt: tMissed,
          message: '@hub-admin-assistant ch1',
        });
        return p.create_at > since
          ? mmJson({ order: [missedId], posts: { [missedId]: p } })
          : mmJson({ order: [], posts: {} });
      }
      if (path.endsWith(`/channels/${chan2}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceByChan[chan2].push(since);
        return mmJson({ order: [], posts: {} });
      }
      return mmJson([]);
    },
  });

  // Catch-up #1 fails on chan1.
  const first = ws();
  await authenticate(first);
  await flush();
  assert.equal(delivered.length, 0);

  // Live websocket mention arrives on chan2 at tLive > tMissed while catch-up is unsettled.
  first.emit('message', {
    data: JSON.stringify({
      event: 'posted',
      broadcast: { channel_id: chan2, team_id: TEAM },
      data: {
        channel_type: 'P',
        channel_name: 'chan-two',
        team_id: TEAM,
        sender_name: '@casey',
        post: JSON.stringify({
          ...restPost({ id: liveId, createAt: tLive, message: '@hub-admin-assistant live' }),
          channel_id: chan2,
        }),
      },
    }),
  });
  await flush();
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [liveId],
  );

  // Reconnect after chan1 recovers: cursor must NOT have jumped to tLive; missedId is replayed.
  chan1Fails = false;
  first.close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceByChan[CHAN], [NOW - LOOKBACK_MS, NOW - LOOKBACK_MS]);
  assert.deepEqual(
    delivered.map((item) => item.body.post_id),
    [liveId, missedId],
  );

  // Subsequent reconnect now advances cursor to tLive - 1 (preserving the live high-water mark).
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceByChan[CHAN], [NOW - LOOKBACK_MS, NOW - LOOKBACK_MS, tLive - 1]);
  listener.stop();
});

test('failed catch-up channel fetch or delivery failure does not advance the since cursor', async () => {
  const chan2 = 'd'.repeat(26);
  const idChan1 = 'e'.repeat(26);
  const idChan2 = 'f'.repeat(26);
  const tChan1 = NOW - 60_000;
  const tChan2 = NOW - 30_000;
  let chan1Fails = true;
  let failHookOnce = true;
  const sinceByChan = { [CHAN]: [], [chan2]: [] };

  const routed = [];
  const { listener, clock, ws } = start({
    now: () => NOW,
    hook: async (input) => {
      if (input.body.post_id === idChan1 && failHookOnce) {
        failHookOnce = false;
        throw new Error('transient delivery failure');
      }
      routed.push(input);
      return { status: 202, body: { outcome: 'routed' } };
    },
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const path = parsed.pathname;
      if (path.endsWith('/users/me/teams')) return mmJson([{ id: TEAM }]);
      if (path.endsWith(`/users/${USER}`)) return mmJson({ id: USER, username: 'casey' });
      if (path.endsWith(`/teams/${TEAM}/channels`)) {
        return mmJson([
          { id: CHAN, type: 'P', name: 'chan-one', team_id: TEAM },
          { id: chan2, type: 'P', name: 'chan-two', team_id: TEAM },
        ]);
      }
      if (path.endsWith(`/channels/${CHAN}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceByChan[CHAN].push(since);
        if (chan1Fails) return { ok: false, status: 500, text: async () => 'error' };
        const p = restPost({ id: idChan1, createAt: tChan1, message: '@hub-admin-assistant ch1' });
        return p.create_at > since
          ? mmJson({ order: [idChan1], posts: { [idChan1]: p } })
          : mmJson({ order: [], posts: {} });
      }
      if (path.endsWith(`/channels/${chan2}/posts`)) {
        const since = Number(parsed.searchParams.get('since'));
        sinceByChan[chan2].push(since);
        const p = {
          ...restPost({ id: idChan2, createAt: tChan2, message: '@hub-admin-assistant ch2' }),
          channel_id: chan2,
        };
        return p.create_at > since
          ? mmJson({ order: [idChan2], posts: { [idChan2]: p } })
          : mmJson({ order: [], posts: {} });
      }
      return mmJson([]);
    },
  });

  // Catch-up #1: chan1 fails HTTP 500, chan2 delivers idChan2. Cursor must NOT advance to tChan2.
  await authenticate(ws());
  await flush();
  assert.deepEqual(
    routed.map((item) => item.body.post_id),
    [idChan2],
  );
  assert.deepEqual(sinceByChan[CHAN], [NOW - LOOKBACK_MS]);

  // Catch-up #2: chan1 recovers, idChan1 fails hook once -> cursor must STILL not advance.
  chan1Fails = false;
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceByChan[CHAN], [NOW - LOOKBACK_MS, NOW - LOOKBACK_MS]);
  assert.deepEqual(
    routed.map((item) => item.body.post_id),
    [idChan2],
  );

  // Catch-up #3: idChan1 succeeds, idChan2 is deduped, and cursor now advances to tChan2.
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceByChan[CHAN], [NOW - LOOKBACK_MS, NOW - LOOKBACK_MS, NOW - LOOKBACK_MS]);
  assert.deepEqual(
    routed.map((item) => item.body.post_id),
    [idChan2, idChan1],
  );

  // Catch-up #4: cursor is now at tChan2 - 1.
  ws().close();
  reconnect(clock);
  await authenticate(ws());
  await flush();
  assert.deepEqual(sinceByChan[CHAN], [
    NOW - LOOKBACK_MS,
    NOW - LOOKBACK_MS,
    NOW - LOOKBACK_MS,
    tChan2 - 1,
  ]);
  listener.stop();
});
