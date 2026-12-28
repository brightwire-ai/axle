// hub-admin-assistant <-> hub agent mentions: the assistant wakes an agent like a
// hub admin does, and a per-thread loop guard (not an ignore list) stops the two
// from waking each other forever. A tripped guard is never silent.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HubMattermost } from '../src/hub-mattermost.js';
import {
  DEFAULT_LOOP_GUARD_MAX,
  delinkMentions,
  LOOP_GUARD_PROP,
  loopGuardNote,
  MentionLoopGuard,
  parseLoopGuardConfig,
} from '../src/mention-loop-guard.js';
import { createMentionHook, parseMentionRouterConfig } from '../src/mention-router.js';
import { FakeAudit } from './fakes.js';

const TOKEN = 'w'.repeat(32);
const BOT_TOKEN = 'mm-bot-token-0123456789';
const ASSISTANT_TOKEN = 'pat-assistant-secret-token';
const CHAN = 'c'.repeat(26);
const ROOT = 'r'.repeat(26);
const IDS = {
  bot: 'b'.repeat(26),
  casey: 'k'.repeat(26),
  assistant: 'a'.repeat(26),
  carlos: 'g'.repeat(26),
};
const USERS = {
  [IDS.bot]: { id: IDS.bot, username: 'axle-control', is_bot: true },
  [IDS.casey]: { id: IDS.casey, username: 'casey', is_bot: false },
  [IDS.assistant]: { id: IDS.assistant, username: 'hub-admin-assistant', is_bot: false },
  [IDS.carlos]: { id: IDS.carlos, username: 'carlos-admin', is_bot: true },
};

const RULES = [
  {
    name: 'hub-admin-assistant',
    channel: '',
    mention: 'hub-admin-assistant',
    authors: ['casey', 'carlos-admin'],
    routes: [{ type: 'webhook', url: 'https://hooks.example.test/grok' }],
    route: { type: 'webhook', url: 'https://hooks.example.test/grok' },
  },
  {
    name: 'hub-ops',
    channel: '',
    mention: 'hub-ops',
    authors: [],
    routes: [{ type: 'persona', persona: 'main', slug: 'hub' }],
    route: { type: 'persona', persona: 'main', slug: 'hub' },
  },
];

function routerConfig(over = {}) {
  return {
    enabled: true,
    tokens: [TOKEN],
    signingSecret: 's'.repeat(40),
    rules: RULES,
    ignoreUsernames: ['hub-admin-assistant', 'carlos-admin'],
    assistantUsernames: ['hub-admin-assistant'],
    agentAuthors: [],
    loopGuard: { maxExchanges: DEFAULT_LOOP_GUARD_MAX },
    replayWindowSeconds: 600,
    perAuthorPerMinute: 60,
    perChannelPerMinute: 300,
    ...over,
  };
}

let seq = 0;
function postId() {
  seq += 1;
  return `p${String(seq).padStart(25, '0')}`;
}

/** A Mattermost thread rooted at ROOT. Each entry: [authorKey, message, props?]. */
function thread(entries) {
  const posts = {};
  const order = [];
  entries.forEach(([who, message, props = {}], i) => {
    const id = i === 0 ? ROOT : postId();
    posts[id] = {
      id,
      channel_id: CHAN,
      user_id: IDS[who],
      root_id: i === 0 ? '' : ROOT,
      message,
      props,
      create_at: 1_000 + i,
    };
    order.push(id);
  });
  return { posts, order };
}

function append(t, who, message, props = {}) {
  const id = postId();
  t.posts[id] = {
    id,
    channel_id: CHAN,
    user_id: IDS[who],
    root_id: ROOT,
    message,
    props,
    create_at: 1_000 + t.order.length,
  };
  t.order.push(id);
  return id;
}

function json(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** Fake Mattermost: thread reads, user lookups, posts (as whichever token calls). */
function fakeMattermost(t, { threadStatus = 200 } = {}) {
  const created = [];
  const harness = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url);
    const method = init.method || 'GET';
    const auth = String(init.headers?.authorization || '');
    const me = auth.includes(ASSISTANT_TOKEN) ? USERS[IDS.assistant] : USERS[IDS.bot];
    if (path.includes('hooks.example.test')) {
      harness.push(JSON.parse(init.body));
      return json(200, {});
    }
    if (path.endsWith('/users/me')) return json(200, me);
    if (path.endsWith('/users/ids') && method === 'POST') {
      const ids = JSON.parse(init.body);
      return json(200, ids.map((id) => USERS[id]).filter(Boolean));
    }
    const threadMatch = /\/posts\/([^/?]+)\/thread/.exec(path);
    if (threadMatch && method === 'GET') {
      if (threadStatus !== 200) return json(threadStatus, { message: 'down' });
      return json(200, { order: [...t.order].reverse(), posts: t.posts });
    }
    if (path.endsWith('/posts') && method === 'POST') {
      const body = JSON.parse(init.body);
      const id = postId();
      const post = {
        id,
        channel_id: body.channel_id,
        root_id: body.root_id || '',
        user_id: me.id,
        message: body.message,
        props: body.props || {},
        create_at: 1_000 + t.order.length,
      };
      t.posts[id] = post;
      t.order.push(id);
      created.push(post);
      return json(201, post);
    }
    const postMatch = /\/posts\/([^/?]+)$/.exec(path);
    if (postMatch && method === 'GET') {
      const post = t.posts[postMatch[1]];
      return post ? json(200, post) : json(404, { message: 'missing' });
    }
    const userMatch = /\/users\/([^/?]+)$/.exec(path);
    if (userMatch && method === 'GET')
      return json(200, USERS[userMatch[1]] || { id: userMatch[1], username: 'stranger' });
    if (path.endsWith('/teams/name/hub')) return json(200, { id: 'team-1', name: 'hub' });
    if (path.includes('/users/me/teams/team-1/channels')) {
      return json(200, [
        {
          id: CHAN,
          name: 'akaunting-books',
          display_name: 'Akaunting Books',
          type: 'O',
          team_id: 'team-1',
        },
      ]);
    }
    return json(500, { message: `unexpected ${method} ${path}` });
  };
  return { fetchImpl, created, harness };
}

function routerSetup(t, { cfg = routerConfig(), threadStatus } = {}) {
  const audit = new FakeAudit();
  const wakes = [];
  const mm = fakeMattermost(t, { threadStatus });
  const hook = createMentionHook({
    config: cfg,
    audit,
    mattermost: { url: 'https://chat.example.test', token: BOT_TOKEN },
    fetchImpl: mm.fetchImpl,
    wakePersona: async (input) => {
      wakes.push(input);
      return { conversationId: 'conv-1', directiveId: 'dir-1' };
    },
    now: () => 1_700_000_000_000,
  });
  return { hook, audit, wakes, ...mm };
}

function body(t, id, who, text) {
  const post = t.posts[id];
  return {
    token: TOKEN,
    team_id: 'team-1',
    channel_id: CHAN,
    channel_name: 'akaunting-books',
    user_id: IDS[who],
    user_name: USERS[IDS[who]].username,
    post_id: id,
    text: text ?? post.message,
    timestamp: 1_700_000_000_000,
  };
}

/** n alternating exchanges after a human root: assistant -> @hub-ops, carlos-admin -> @hub-admin-assistant. */
function pingPong(n) {
  const t = thread([['casey', 'please sort out unit 2']]);
  for (let i = 0; i < n; i += 1) {
    if (i % 2 === 0) append(t, 'assistant', `@hub-ops step ${i}`);
    else append(t, 'carlos', `@hub-admin-assistant done ${i}`);
  }
  return t;
}

test('an assistant mention wakes the agent through the same persona path and thread as a human mention', async () => {
  const t = thread([['casey', '@hub-admin-assistant what is the status of the PDF project?']]);
  const id = append(
    t,
    'assistant',
    'Found it. @hub-ops please open a card for unit 2 and report the PR here.',
  );
  const { hook, audit, wakes, created } = routerSetup(t);
  const out = await hook({ body: body(t, id, 'assistant'), intake: 'listener' });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(out.body.rule, 'hub-ops');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].persona, 'main');
  assert.equal(wakes[0].threadId, ROOT);
  assert.equal(wakes[0].channelId, CHAN);
  assert.equal(wakes[0].author, 'hub-admin-assistant');
  assert.equal(created.length, 0);
  const received = audit.events.find((e) => e.event === 'mention.received');
  assert.equal(received.data.outcome, 'routed');
  assert.equal(received.data.loopGuard, 'ok');
  assert.equal(received.data.exchanges, 1);
});

test('a human mention still wakes the agent and skips the guard', async () => {
  const t = thread([['casey', '@hub-ops why did you not respond?']]);
  const { hook, audit, wakes } = routerSetup(t, { threadStatus: 500 });
  const out = await hook({ body: body(t, ROOT, 'casey') });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].author, 'casey');
  assert.equal(audit.events.find((e) => e.event === 'mention.received').data.loopGuard, undefined);
});

test('the loop guard trips after the cap, posts one note in the thread, and audits the skip', async () => {
  const t = pingPong(DEFAULT_LOOP_GUARD_MAX);
  const id = append(t, 'assistant', '@hub-ops one more thing');
  const { hook, audit, wakes, created } = routerSetup(t);
  const out = await hook({ body: body(t, id, 'assistant') });
  assert.equal(out.body.outcome, 'loop_guard');
  assert.equal(wakes.length, 0);
  assert.equal(created.length, 1);
  const note = created[0];
  assert.equal(note.root_id, ROOT);
  assert.equal(note.user_id, IDS.bot);
  assert.equal(note.props[LOOP_GUARD_PROP], true);
  assert.equal(note.message.includes('@'), false);
  assert.match(note.message, /hub-ops was not woken/);
  assert.match(note.message, /7 agent\/assistant mentions in a row with no human post \(limit 6\)/);
  const guarded = audit.events.find((e) => e.event === 'mention.loop_guarded');
  assert.equal(guarded.data.direction, 'inbound');
  assert.equal(guarded.data.reason, 'cap');
  assert.equal(guarded.data.exchanges, 7);
  assert.equal(guarded.data.notePostId, note.id);
  assert.equal(JSON.stringify(audit.events).includes('one more thing'), false);

  const again = append(t, 'assistant', '@hub-ops still there?');
  const second = await hook({ body: body(t, again, 'assistant') });
  assert.equal(second.body.outcome, 'loop_guard');
  assert.equal(created.length, 1, 'one note per run, not one per suppressed mention');
  assert.equal(
    audit.events.filter((e) => e.event === 'mention.loop_guarded').at(-1).data.alreadyNoted,
    true,
  );
});

test('a human post in the thread resets the guard, even one that mentions nobody', async () => {
  const t = pingPong(DEFAULT_LOOP_GUARD_MAX + 2);
  append(t, 'casey', 'ok keep going');
  const id = append(t, 'assistant', '@hub-ops go ahead with unit 3');
  const { hook, wakes } = routerSetup(t);
  const out = await hook({ body: body(t, id, 'assistant') });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(wakes.length, 1);
});

test('exactly the cap is allowed; the next exchange is not', async () => {
  const t = pingPong(DEFAULT_LOOP_GUARD_MAX - 1);
  const local = new MentionLoopGuard({
    config: routerConfig(),
    fetchImpl: fakeMattermost(t).fetchImpl,
  });
  const read = await local.readThread({
    url: 'https://chat.example.test',
    token: BOT_TOKEN,
    rootId: ROOT,
  });
  const atCap = local.verdict({
    posts: read,
    author: 'hub-admin-assistant',
    text: '@hub-ops next',
  });
  assert.equal(atCap.exchanges, DEFAULT_LOOP_GUARD_MAX);
  assert.equal(atCap.tripped, false);
  append(t, 'carlos', '@hub-admin-assistant ack');
  const over = local.verdict({
    posts: await local.readThread({
      url: 'https://chat.example.test',
      token: BOT_TOKEN,
      rootId: ROOT,
    }),
    author: 'hub-admin-assistant',
    text: '@hub-ops next',
  });
  assert.equal(over.exchanges, DEFAULT_LOOP_GUARD_MAX + 1);
  assert.equal(over.reason, 'cap');
});

test('the same assistant message twice in one run is a repeat', async () => {
  const t = thread([['casey', 'unit 2 please']]);
  append(t, 'assistant', '@hub-ops please open the unit 2 card');
  append(t, 'carlos', 'working on it');
  const id = append(t, 'assistant', '@hub-ops  please open the unit 2 card ');
  const { hook, wakes, created, audit } = routerSetup(t);
  const out = await hook({ body: body(t, id, 'assistant') });
  assert.equal(out.body.outcome, 'loop_guard');
  assert.equal(wakes.length, 0);
  assert.match(created[0].message, /already sent the same message/);
  assert.equal(audit.events.find((e) => e.event === 'mention.loop_guarded').data.reason, 'repeat');
});

test('self-mentions stay ignored: an agent naming its own seat, the assistant naming itself, the router bot', async () => {
  const t = thread([['casey', 'root']]);
  const agentSelf = append(t, 'carlos', 'noted, @hub-ops will follow up');
  const assistantSelf = append(t, 'assistant', 'signed, @hub-admin-assistant');
  const botPost = append(t, 'bot', '@hub-ops ping');
  const { hook, wakes, harness } = routerSetup(t);
  assert.equal((await hook({ body: body(t, agentSelf, 'carlos') })).body.outcome, 'loop');
  assert.equal((await hook({ body: body(t, assistantSelf, 'assistant') })).body.outcome, 'self');
  assert.equal((await hook({ body: body(t, botPost, 'bot') })).body.outcome, 'loop');
  assert.equal(wakes.length, 0);
  assert.equal(harness.length, 0);
});

test('an agent mention of the assistant is routed only when the agent is an agent author, under the same guard', async () => {
  const t = thread([['casey', 'root']]);
  const ask = append(t, 'carlos', '@hub-admin-assistant can you grant the invoker role?');
  const off = routerSetup(t);
  assert.equal((await off.hook({ body: body(t, ask, 'carlos') })).body.outcome, 'loop');
  assert.equal(off.harness.length, 0);

  const on = routerSetup(t, { cfg: routerConfig({ agentAuthors: ['carlos-admin'] }) });
  const routed = await on.hook({ body: body(t, ask, 'carlos') });
  assert.equal(routed.body.outcome, 'routed');
  assert.equal(on.harness.length, 1);
  assert.equal(on.harness[0].userName, 'carlos-admin');
  const other = append(t, 'carlos', '@hub-ops note to my other handle');
  assert.equal((await on.hook({ body: body(t, other, 'carlos') })).body.outcome, 'loop');

  const busy = pingPong(DEFAULT_LOOP_GUARD_MAX);
  const last = append(busy, 'carlos', '@hub-admin-assistant again');
  const guarded = routerSetup(busy, { cfg: routerConfig({ agentAuthors: ['carlos-admin'] }) });
  const out = await guarded.hook({ body: body(busy, last, 'carlos') });
  assert.equal(out.body.outcome, 'loop_guard');
  assert.equal(guarded.harness.length, 0);
  assert.match(guarded.created[0].message, /hub-admin-assistant was not woken/);
});

test('an unreadable thread routes and records that the guard was unavailable', async () => {
  const t = thread([['casey', 'root']]);
  const id = append(t, 'assistant', '@hub-ops ping');
  const { hook, wakes, audit } = routerSetup(t, { threadStatus: 500 });
  const out = await hook({ body: body(t, id, 'assistant') });
  assert.equal(out.body.outcome, 'routed');
  assert.equal(wakes.length, 1);
  assert.equal(
    audit.events.find((e) => e.event === 'mention.received').data.loopGuard,
    'unavailable',
  );
});

function hubSetup(t) {
  const audit = new FakeAudit();
  const mm = fakeMattermost(t);
  const guard = new MentionLoopGuard({ config: routerConfig(), fetchImpl: mm.fetchImpl });
  const hub = new HubMattermost({
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites: true,
      url: 'https://chat.example.test',
      team: 'hub',
      assistantToken: ASSISTANT_TOKEN,
    },
    audit,
    fetchImpl: mm.fetchImpl,
    loopGuard: guard,
  });
  return { hub, audit, ...mm };
}

const admin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'casey@example.test',
  subject: 'sub-casey',
  client: 'mcp-axle',
};

test('an assistant reply that mentions a gateway-answered agent posts as written under the cap', async () => {
  const t = thread([['casey', '@hub-admin-assistant status?']]);
  const { hub, created } = hubSetup(t);
  const message = '@carlos-admin please open a card for unit 2 and report the PR here.';
  const out = await hub.call(admin, {
    name: 'mattermost_reply',
    arguments: { postId: ROOT, message },
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].message, message);
  assert.equal(created[0].user_id, IDS.assistant);
  assert.deepEqual(out.loopGuard, {
    state: 'ok',
    targets: ['carlos-admin'],
    exchanges: 1,
    max: DEFAULT_LOOP_GUARD_MAX,
  });
});

test('over the cap an assistant reply de-links the agent and says so in the same post', async () => {
  const t = pingPong(DEFAULT_LOOP_GUARD_MAX);
  const { hub, created, audit } = hubSetup(t);
  const out = await hub.call(admin, {
    name: 'mattermost_reply',
    arguments: { postId: ROOT, message: 'Thanks @carlos-admin, also ping @casey.' },
  });
  assert.equal(created.length, 1);
  assert.match(created[0].message, /^Thanks carlos-admin, also ping @casey\./);
  assert.match(
    created[0].message,
    /_Loop guard: carlos-admin was not woken because .*\(limit 6\)\. Any human post in this thread resets the guard\._$/,
  );
  assert.equal(out.loopGuard.state, 'tripped');
  assert.equal(out.loopGuard.reason, 'cap');
  const guarded = audit.events.find((e) => e.event === 'mention.loop_guarded');
  assert.equal(guarded.data.direction, 'outbound');
  assert.deepEqual(guarded.data.targets, ['carlos-admin']);
  assert.equal(JSON.stringify(audit.events).includes('also ping'), false);
});

test('an assistant reply that mentions no agent does not read the thread', async () => {
  const t = thread([['casey', 'root']]);
  const { hub, created } = hubSetup(t);
  const out = await hub.call(admin, {
    name: 'mattermost_reply',
    arguments: { postId: ROOT, message: 'done, @casey' },
  });
  assert.equal(created[0].message, 'done, @casey');
  assert.equal(out.loopGuard, undefined);
});

test('config defaults treat hub-admin-assistant as the assistant and cap at 6; bad values refuse to start', () => {
  const defaults = parseMentionRouterConfig({});
  assert.deepEqual(defaults.assistantUsernames, ['hub-admin-assistant']);
  assert.deepEqual(defaults.agentAuthors, []);
  assert.equal(defaults.loopGuard.maxExchanges, 6);
  const set = parseLoopGuardConfig({
    MENTION_ROUTER_ASSISTANT_USERNAMES: '@Hub-Admin-Assistant, other-assistant',
    MENTION_ROUTER_AGENT_AUTHORS: 'carlos-admin',
    MENTION_ROUTER_LOOP_GUARD_MAX: '3',
  });
  assert.deepEqual(set.assistantUsernames, ['hub-admin-assistant', 'other-assistant']);
  assert.deepEqual(set.agentAuthors, ['carlos-admin']);
  assert.equal(set.loopGuard.maxExchanges, 3);
  assert.deepEqual(
    parseLoopGuardConfig({ MENTION_ROUTER_ASSISTANT_USERNAMES: '' }).assistantUsernames,
    [],
  );
  assert.throws(() => parseLoopGuardConfig({ MENTION_ROUTER_LOOP_GUARD_MAX: '0' }), /1 to 50/);
  assert.throws(
    () => parseLoopGuardConfig({ MENTION_ROUTER_AGENT_AUTHORS: 'Bad Name' }),
    /bad username/,
  );
});

test('delink keeps the word boundary of a mention and the note carries no @', () => {
  assert.equal(
    delinkMentions('@carlos-admin and @carlos-admin-x, mail carlos@carlos-admin.test', [
      'carlos-admin',
    ]),
    'carlos-admin and @carlos-admin-x, mail carlos@carlos-admin.test',
  );
  assert.equal(delinkMentions('(@Hub-Ops)', ['hub-ops']), '(Hub-Ops)');
  const note = loopGuardNote({ reason: 'cap', exchanges: 7, max: 6, targets: ['hub-ops'] });
  assert.equal(note.includes('@'), false);
});
