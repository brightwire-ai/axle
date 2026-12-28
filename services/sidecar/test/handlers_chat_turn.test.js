// chat-turn at the handler level (hub conversation chat mode): the persona bot username arrives
// already resolved from gateway.channels.mattermost.hubAgent.personaBots (params.persona) and is
// kept as given; a missing or deactivated bot fails closed before anything is posted; the turn is
// the persona's own channel turn, so its tool bound is the persona's pack policy, and the scoped
// pack allowlist (control_api_request included when the pack allows it, destructive and peer tools
// never) is recorded on the result.

import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHandlers } from '../src/handlers.js';

const TOKEN = 'hubagenttoken0123456789abcd';
const HUB_AGENT = 'u'.repeat(26);
const PERSONA_ID = 'billing';
const BOT = 'billing-bot';
const BOT_ID = 'p'.repeat(26);
const DEACTIVATED = 'quinton-quality';
const TEAM = { id: 't'.repeat(26), name: 'brightwire' };
const HUB = 'h'.repeat(26);

/**
 * In-memory Mattermost with a configurable bot directory: each entry maps a username to
 * { id, delete_at } (delete_at > 0 is a deactivated bot); a username not in the map is 404.
 * `script(t, mm)` runs on every poll and may add persona replies.
 */
function fakeMattermost({
  bots = { [BOT]: { id: BOT_ID, delete_at: 0 } },
  script = () => {},
} = {}) {
  const posts = [];
  const channels = [{ id: HUB, team_id: TEAM.id, name: 'hub', last_post_at: 0 }];
  const calls = [];
  const clock = { t: 1_000_000 };
  let seq = 0;
  let promptAt = null;
  const mm = {
    add(channelId, rootId, message, userId = BOT_ID) {
      const p = {
        id: `post${String(++seq).padStart(22, '0')}`,
        channel_id: channelId,
        root_id: rootId,
        user_id: userId,
        message,
        create_at: clock.t,
        delete_at: 0,
      };
      posts.push(p);
      channels.find((c) => c.id === channelId).last_post_at = clock.t;
      return p;
    },
    get prompt() {
      return posts.find((p) => p.user_id === HUB_AGENT);
    },
  };
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const fetchImpl = async (url, init = {}) => {
    calls.push({
      url,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : null,
    });
    if ((init.headers?.authorization || '') !== `Bearer ${TOKEN}`)
      return json(401, { message: 'invalid token' });
    const path = url.replace('http://mattermost.spoke:8065/api/v4', '');
    if (path === '/users/me') return json(200, { id: HUB_AGENT, username: 'hub-agent' });
    if (path === '/users/me/teams') return json(200, [TEAM]);
    if (path === '/users/me/channels') return json(200, channels);
    let m;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/teams\/([^/]+)\/channels\/name\/([^/]+)$/.exec(path))) {
      const c = channels.find((x) => x.team_id === m[1] && x.name === m[2]);
      return c ? json(200, c) : json(404, { message: 'not found' });
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/users\/username\/([^/]+)$/.exec(path))) {
      const bot = bots[m[1]];
      return bot
        ? json(200, { id: bot.id, username: m[1], delete_at: bot.delete_at })
        : json(404, { message: 'no user' });
    }
    if (path === '/posts' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      const p = mm.add(body.channel_id, '', body.message, HUB_AGENT);
      promptAt = clock.t;
      return json(201, p);
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/channels\/([^/?]+)\/posts\?since=(\d+)$/.exec(path))) {
      if (m[1] === HUB) script(clock.t - promptAt, mm);
      const since = Number(m[2]);
      const out = {};
      for (const p of posts) if (p.channel_id === m[1] && p.create_at >= since) out[p.id] = p;
      return json(200, { order: Object.keys(out), posts: out });
    }
    return json(500, { message: `unexpected ${path}` });
  };
  return {
    fetchImpl,
    sleep: async (ms) => {
      clock.t += ms;
    },
    now: () => clock.t,
    calls,
    mm,
  };
}

const PACK = {
  entries: {
    [PERSONA_ID]: {
      tools: {
        allow: [
          'control_api_request',
          `planka-${PERSONA_ID}/*`,
          'planka_delete_card',
          'sessions_send',
        ],
        deny: [],
      },
    },
  },
};

async function setup({ bots, script, pack = null } = {}) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'chat-turn-handler-'));
  if (pack) {
    await fs.mkdir(join(dir, 'overlay'), { recursive: true });
    await fs.writeFile(
      join(dir, 'overlay', 'agents.local.json5'),
      // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
      JSON.stringify(pack, null, 2) + '\n',
    );
  }
  const fake = fakeMattermost({ bots, script });
  const config = {
    stateDir: dir,
    overlayDir: join(dir, 'overlay'),
    hubAgent: {
      token: TOKEN,
      url: 'http://mattermost.spoke:8065',
      team: 'brightwire',
      channel: 'hub',
    },
  };
  const handlers = createHandlers({
    config,
    gateway: {},
    kube: {},
    state: { paused: false },
    backup: null,
    fetchImpl: fake.fetchImpl,
    sleep: fake.sleep,
    now: fake.now,
  });
  return { handlers, fake, dir };
}

const directive = (params = {}) => ({
  id: 'd-chat-turn-0001',
  type: 'chat-turn',
  requester: 'human:casey@brightwire.ai via cursor',
  params: {
    persona: BOT,
    agent: PERSONA_ID,
    message: 'Please confirm you can see this thread.',
    attribution: '[assistant] [hub admin casey@brightwire.ai]',
    timeoutSeconds: 300,
    correlationId: 'conversation:c1',
    ...params,
  },
});

test('chat mode keeps the personaBots-resolved bot username and records the scoped pack allowlist (control_api_request present when the pack allows it)', async () => {
  const { handlers, fake } = await setup({
    pack: PACK,
    script: (t, mm) => {
      if (t === 10_000) mm.add(HUB, mm.prompt.id, 'Yes, I can see it.');
    },
  });
  const r = await handlers['chat-turn'](directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  const posted = fake.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1, 'exactly one prompt post');
  assert.match(
    posted[0].body.message,
    new RegExp(`@${BOT} `),
    'the prompt mentions the bot username personaBots resolved, not the persona id',
  );
  assert.equal(r.reply, 'Yes, I can see it.');
  assert.equal(r.toolsFromPack, true);
  assert.ok(
    r.tools.includes('control_api_request'),
    'a pack tool outside the run-turn defaults is on the record',
  );
  assert.ok(r.tools.includes(`planka-${PERSONA_ID}/*`));
  assert.ok(
    !r.tools.includes('planka_delete_card'),
    'a destructive tool the pack lists stays denied',
  );
  assert.ok(!r.tools.includes('sessions_send'), 'peer sends stay denied');
  assert.equal(JSON.stringify(r).includes(TOKEN), false);
});

test('a deactivated persona bot fails closed: nothing is posted, the turn is not started', async () => {
  const { handlers, fake } = await setup({
    bots: { [DEACTIVATED]: { id: 'q'.repeat(26), delete_at: 1_760_000_000_000 } },
    script: () => {
      throw new Error('no persona turn should run');
    },
  });
  const r = await handlers['chat-turn'](directive({ persona: DEACTIVATED, agent: DEACTIVATED }));
  assert.equal(r.__status, 'rejected');
  assert.match(r.error, /deactivated/);
  assert.match(r.error, new RegExp(DEACTIVATED));
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 0, 'nothing was posted');
  assert.equal(JSON.stringify(r).includes(TOKEN), false);
});

test('a missing persona bot fails closed before any post', async () => {
  const { handlers, fake } = await setup({ bots: {} });
  const r = await handlers['chat-turn'](directive({ persona: 'ghost-bot', agent: 'ghost' }));
  assert.equal(r.__status, 'rejected');
  assert.match(r.error, /missing or deactivated/);
  assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 0, 'nothing was posted');
});

test('a persona with no pack tool policy on the spoke keeps the plain chat-turn result', async () => {
  const { handlers } = await setup({
    script: (t, mm) => {
      if (t === 10_000) mm.add(HUB, mm.prompt.id, 'Yes, I can see it.');
    },
  });
  const r = await handlers['chat-turn'](directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal('tools' in r, false, 'no allowlist is invented for a persona without a pack policy');
  assert.equal(r.reply, 'Yes, I can see it.');
});
