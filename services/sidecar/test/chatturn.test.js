// chat-turn (plan HA01): the sidecar posts as the spoke's Hub Agent bot in <team>/hub with the attribution line and
// an @mention of the persona bot, then collects the persona's posts (thread replies and new roots in any channel
// the Hub Agent reads) until 60 s idle or the timeout, against an in-memory Mattermost. The token never reaches a
// result, an error or a log line.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatTurn, hubAgentConfig } from '../src/chatturn.js';
import { loadConfig } from '../src/config.js';
import { MANIFEST } from '../src/directives.js';
import { createHandlers } from '../src/handlers.js';

const TOKEN = 'hubagenttoken0123456789abcd';
const HUB_AGENT = 'u'.repeat(26);
const PERSONA = 'p'.repeat(26);
const TEAM = { id: 't'.repeat(26), name: 'brightwire' };
const OTHER_TEAM = { id: 'o'.repeat(26), name: 'ops' };
const HUB = 'h'.repeat(26);
const TOWN = 'w'.repeat(26);

/**
 * In-memory Mattermost. `script(t, mm)` runs on every poll with the fake clock (ms since the prompt) and may add
 * persona posts with mm.add(...). Everything the sidecar sends is recorded in `calls`.
 */
function fakeMattermost({ script = () => {}, failAuth = false, echoToken = false } = {}) {
  const posts = [];
  const channels = [
    { id: HUB, team_id: TEAM.id, name: 'hub', last_post_at: 0 },
    { id: TOWN, team_id: OTHER_TEAM.id, name: 'town-square', last_post_at: 0 },
  ];
  const calls = [];
  const clock = { t: 1_000_000 };
  let seq = 0;
  let promptAt = null;
  const mm = {
    add(channelId, rootId, message, userId = PERSONA) {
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
    text: async () => JSON.stringify(body),
  });
  const fetchImpl = async (url, init = {}) => {
    const auth = init.headers?.authorization || '';
    calls.push({ url, method: init.method, auth, body: init.body ? JSON.parse(init.body) : null });
    if (failAuth || auth !== `Bearer ${TOKEN}`)
      return json(401, { message: echoToken ? `invalid token ${TOKEN}` : 'invalid token' });
    const path = url.replace('http://mattermost.spoke-example.svc:8065/api/v4', '');
    if (path === '/users/me') return json(200, { id: HUB_AGENT, username: 'hub-agent' });
    if (path === '/users/me/teams') return json(200, [TEAM, OTHER_TEAM]);
    if (path === '/users/me/channels') return json(200, channels);
    let m;
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/teams\/([^/]+)\/channels\/name\/([^/]+)$/.exec(path))) {
      const c = channels.find((x) => x.team_id === m[1] && x.name === m[2]);
      return c ? json(200, c) : json(404, { message: 'not found' });
    }
    // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
    if ((m = /^\/users\/username\/([^/]+)$/.exec(path)))
      return m[1] === 'antonio-admin'
        ? json(200, { id: PERSONA, username: 'antonio-admin' })
        : json(404, { message: 'no user' });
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
  const sleep = async (ms) => {
    clock.t += ms;
  };
  return { fetchImpl, sleep, now: () => clock.t, calls, mm, posts };
}

const hubAgent = {
  token: TOKEN,
  url: 'http://mattermost.spoke-example.svc:8065',
  team: 'brightwire',
  channel: 'hub',
};
const directive = (params = {}) => ({
  id: 'd-chat-turn-0001',
  type: 'chat-turn',
  requester: 'human:casey@brightwire.ai via cursor',
  params: {
    persona: 'antonio-admin',
    message: 'Please confirm you can see this thread.',
    attribution: '[assistant] [hub admin casey@brightwire.ai]',
    timeoutSeconds: 300,
    correlationId: 'conversation:c1',
    ...params,
  },
});

function run(fake, { hub = hubAgent, audits = [], logs = [], stampDir = '' } = {}) {
  const log = {
    info: (m, f) => logs.push(JSON.stringify([m, f])),
    warn: (m, f) => logs.push(JSON.stringify([m, f])),
  };
  const controlApi = {
    enabled: true,
    postAudit: async (event, data, subject) => audits.push({ event, data, subject }),
  };
  return createChatTurn({
    hubAgent: hub,
    fetchImpl: fake.fetchImpl,
    sleep: fake.sleep,
    now: fake.now,
    controlApi,
    log,
    stampDir,
  });
}

test('chat-turn is in the sidecar manifest and wired as a handler', () => {
  assert.ok(MANIFEST.includes('chat-turn'));
  const handlers = createHandlers({
    config: { hubAgent },
    gateway: {},
    kube: {},
    state: { paused: false },
    backup: null,
  });
  assert.equal(typeof handlers['chat-turn'], 'function');
});

test('the chart env becomes the hub-agent config; the channel defaults to hub', () => {
  assert.deepEqual(hubAgentConfig({}), { token: '', url: '', team: '', channel: 'hub' });
  const cfg = loadConfig({
    AXLE_TENANT_SLUG: 'brightwire',
    AXLE_CONTROL_API_URL: 'http://capi',
    MATTERMOST_HUB_AGENT_TOKEN: TOKEN,
    MATTERMOST_URL: 'http://mm:8065/',
    MATTERMOST_HUB_AGENT_TEAM: 'brightwire',
    MATTERMOST_HUB_AGENT_CHANNEL: 'agent-tests',
  });
  assert.deepEqual(cfg.hubAgent, {
    token: TOKEN,
    url: 'http://mm:8065',
    team: 'brightwire',
    channel: 'agent-tests',
  });
});

test('thread reply: posts as the Hub Agent with attribution and @mention, collects the persona reply, stops 60 s after it', async () => {
  const fake = fakeMattermost({
    script: (t, mm) => {
      if (t === 10_000) mm.add(HUB, mm.prompt.id, 'Yes, I can see it.');
      if (t === 15_000) mm.add(HUB, mm.prompt.id, 'Anything else?');
      if (t === 20_000) mm.add(HUB, mm.prompt.id, 'Someone else', 'x'.repeat(26));
    },
  });
  const audits = [];
  const logs = [];
  const r = await run(fake, { audits, logs })(directive());
  assert.equal(r.__status, undefined, JSON.stringify(r));
  const posted = fake.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].body, {
    channel_id: HUB,
    message:
      '[assistant] [hub admin casey@brightwire.ai] @antonio-admin Please confirm you can see this thread.',
  });
  assert.equal(r.promptPostId, fake.mm.prompt.id);
  assert.equal(r.channelId, HUB);
  assert.deepEqual(
    r.replies.map((x) => x.text),
    ['Yes, I can see it.', 'Anything else?'],
  );
  assert.ok(r.replies.every((x) => x.rootId === r.promptPostId && x.channelId === HUB && x.postId));
  assert.deepEqual(r.newRoots, []);
  assert.equal(r.reply, 'Yes, I can see it.\n\nAnything else?');
  assert.equal(r.timedOut, false);
  assert.ok(
    r.durationMs >= 75_000 && r.durationMs < 90_000,
    `idle stop at ~75 s, got ${r.durationMs}`,
  );
  const posted_ = audits.find((a) => a.event === 'sidecar.chat-turn.posted');
  assert.equal(posted_.data.promptPostId, r.promptPostId);
  assert.equal(posted_.subject, 'd-chat-turn-0001');
  for (const blob of [JSON.stringify(r), JSON.stringify(audits), logs.join('\n')])
    assert.equal(blob.includes(TOKEN), false);
});

test('new root in another channel and team is collected; a reply in another thread is not', async () => {
  const fake = fakeMattermost({
    script: (t, mm) => {
      if (t === 5_000) mm.add(TOWN, '', 'Hello ops team, new announcement.');
      if (t === 5_000) mm.add(TOWN, 'q'.repeat(26), 'reply in some other thread');
      if (t === 10_000) mm.add(HUB, mm.prompt.id, 'Posted it in ops/town-square.');
    },
  });
  const r = await run(fake)(directive({ channel: 'brightwire/hub' }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.newRoots.length, 1);
  assert.deepEqual(
    { channelId: r.newRoots[0].channelId, rootId: r.newRoots[0].rootId, text: r.newRoots[0].text },
    { channelId: TOWN, rootId: '', text: 'Hello ops team, new announcement.' },
  );
  assert.deepEqual(
    r.replies.map((x) => x.text),
    ['Posted it in ops/town-square.'],
  );
  assert.equal(r.reply, 'Posted it in ops/town-square.');
});

test('timeout: no persona post returns timedOut with a short note', async () => {
  const fake = fakeMattermost();
  const r = await run(fake)(directive({ timeoutSeconds: 30 }));
  assert.equal(r.__status, undefined, JSON.stringify(r));
  assert.equal(r.timedOut, true);
  assert.deepEqual(r.replies, []);
  assert.equal(r.reply, 'No reply from @antonio-admin in the thread within 30 s.');
  assert.ok(r.durationMs >= 30_000 && r.durationMs <= 35_000);
});

test('the timeout is capped at 600 s and a named team that the bot is not in fails', async () => {
  const fake = fakeMattermost();
  const r = await run(fake)(directive({ timeoutSeconds: 5000 }));
  assert.equal(r.timeoutSeconds, 600);
  assert.equal(r.timedOut, true);
  const bad = await run(fakeMattermost())(directive({ channel: 'other-team/hub' }));
  assert.equal(bad.__status, 'failed');
  assert.match(bad.error, /not a member of team other-team/);
});

test('missing token fails closed before any Mattermost call', async () => {
  const fake = fakeMattermost();
  const r = await run(fake, { hub: { ...hubAgent, token: '' } })(directive());
  assert.equal(r.__status, 'rejected');
  assert.match(r.error, /MATTERMOST_HUB_AGENT_TOKEN is not set/);
  assert.equal(fake.calls.length, 0);
  const noUrl = await run(fake, { hub: { ...hubAgent, url: '' } })(directive());
  assert.equal(noUrl.__status, 'rejected');
  assert.equal(fake.calls.length, 0);
});

test('bad params are rejected before posting', async () => {
  const fake = fakeMattermost();
  for (const params of [
    { persona: 'Not A User' },
    { message: '' },
    { attribution: 'x'.repeat(201) },
    { channel: 'no-slash' },
  ]) {
    const r = await run(fake)(directive(params));
    assert.equal(r.__status, 'rejected', JSON.stringify(params));
  }
  assert.equal(fake.calls.length, 0);
});

test('a Mattermost error that echoes the token does not return or log it', async () => {
  const fake = fakeMattermost({ failAuth: true, echoToken: true });
  const logs = [];
  const r = await run(fake, { logs })(directive());
  assert.equal(r.__status, 'failed');
  assert.match(r.error, /401/);
  assert.equal(r.error.includes(TOKEN), false);
  assert.match(r.error, /\[REDACTED\]/);
  assert.equal(logs.join('\n').includes(TOKEN), false);
});

test('a hub agent chat turn stamps the mattermost session and fails closed before the post when it cannot', async () => {
  const { mkdtempSync, existsSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { createHash } = await import('node:crypto');
  const { join } = await import('node:path');
  const stamp = {
    kind: 'hub-agent',
    actor: 'hub-agent',
    audit: 'Hub agent (Carlos) for Casey',
    tenant: 'brightwire',
  };
  const dir = mkdtempSync(join(tmpdir(), 'hub-agent-chat-'));
  const hash = (key) => `${createHash('sha256').update(key).digest('hex').slice(0, 24)}.json`;
  let during = null;
  try {
    const closed = await run(fakeMattermost(), { stampDir: '' })(directive({ hubAgent: stamp }));
    assert.equal(closed.__status, 'rejected');
    assert.match(closed.error, /stamp directory is not set/);
    const bad = await run(fakeMattermost(), { stampDir: dir })(
      directive({ hubAgent: { actor: 'hub-agent', audit: 'nope' } }),
    );
    assert.equal(bad.__status, 'rejected');
    assert.match(bad.error, /not valid/);
    const fake = fakeMattermost({
      script: (t, mm) => {
        if (t === 10_000 && !during) {
          const thread = `agent:billing:mattermost:channel:${HUB}:thread:${mm.prompt.id}`;
          const channel = `agent:antonio-admin:mattermost:channel:${HUB}`;
          during = existsSync(join(dir, hash(thread))) && existsSync(join(dir, hash(channel)));
          mm.add(HUB, mm.prompt.id, 'The file is in the dev site.');
        }
      },
    });
    const r = await run(fake, { stampDir: dir })(
      directive({ agent: 'billing', hubAgent: stamp, attribution: stamp.audit }),
    );
    assert.equal(r.__status, undefined, JSON.stringify(r));
    assert.equal(during, true);
    assert.equal(r.reply, 'The file is in the dev site.');
    const thread = `agent:billing:mattermost:channel:${HUB}:thread:${r.promptPostId}`;
    const personaThread = `agent:antonio-admin:mattermost:channel:${HUB}:thread:${r.promptPostId}`;
    assert.equal(existsSync(join(dir, hash(thread))), false);
    assert.equal(existsSync(join(dir, hash(personaThread))), false);
    assert.equal(fake.calls.filter((c) => c.method === 'POST').length, 1);
    const missed = fakeMattermost();
    assert.equal(
      (
        await run(missed, { stampDir: '' })(
          directive({ hubAgent: { ...stamp, audit: 'Hub agent (Nope' } }),
        )
      ).__status,
      'rejected',
    );
    assert.equal(missed.calls.length, 0);
    assert.equal(fakeMattermost().calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a paused tenant rejects chat-turn', async () => {
  const handlers = createHandlers({
    config: { hubAgent },
    gateway: {},
    kube: {},
    state: { paused: true },
    backup: null,
  });
  const r = await handlers['chat-turn'](directive());
  assert.equal(r.__status, 'rejected');
});
