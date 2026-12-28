// hub-agent-post (HA10 phase 2): one post as the Hub Agent bot, default team and channel, no double post on a
// re-dispatch, token never in a result, fail closed without a credential.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MANIFEST } from '../src/directives.js';
import { createHubAgentPost } from '../src/hubagentpost.js';

const TOKEN = 'hub-agent-secret-token-value';
const ME = 'a'.repeat(26);

function fakeMattermost({
  teams = [
    { id: 't'.repeat(26), name: 'brightwire' },
    { id: 'u'.repeat(26), name: 'marketing' },
  ],
  channels = { hub: 'c'.repeat(26) },
  existing = [],
  failPost = false,
} = {}) {
  const calls = [];
  const posts = [...existing];
  const fetchImpl = async (url, init = {}) => {
    const path = url.replace('https://mm.example.test/api/v4', '');
    const method = init.method || 'GET';
    calls.push({
      method,
      path,
      auth: init.headers?.authorization,
      body: init.body ? JSON.parse(init.body) : null,
    });
    const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
    if (method === 'GET' && path === '/users/me') return ok({ id: ME });
    if (method === 'GET' && path === '/users/me/teams') return ok(teams);
    const ch = path.match(/^\/teams\/([^/]+)\/channels\/name\/([^/?]+)$/);
    if (method === 'GET' && ch) {
      const id = channels[decodeURIComponent(ch[2])];
      return id
        ? ok({ id })
        : { ok: false, status: 404, text: async () => JSON.stringify({ message: 'not found' }) };
    }
    if (method === 'GET' && /^\/channels\/[^/]+\/posts/.test(path))
      return ok({ posts: Object.fromEntries(posts.map((p) => [p.id, p])) });
    if (method === 'POST' && path === '/posts') {
      if (failPost)
        return {
          ok: false,
          status: 403,
          text: async () => JSON.stringify({ message: `no permission for ${TOKEN}` }),
        };
      const body = JSON.parse(init.body);
      const post = { id: 'p'.repeat(26), user_id: ME, ...body };
      posts.push(post);
      return ok(post);
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { fetchImpl, calls, posts };
}

const hubAgent = { token: TOKEN, url: 'https://mm.example.test', team: '', channel: '' };
const directive = (params, id = 'dir-00000001') => ({ id, type: 'hub-agent-post', params });

test('hub-agent-post is on the sidecar manifest', () => {
  assert.ok(MANIFEST.includes('hub-agent-post'));
});

test('posts once as the Hub Agent in the first team and the hub channel by default; the directive id is on the post', async () => {
  const mm = fakeMattermost();
  const run = createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl });
  const out = await run(directive({ message: 'Brightwire: gateway update tonight.' }));
  assert.deepEqual(out, {
    posted: true,
    team: 'brightwire',
    channel: 'hub',
    channelId: 'c'.repeat(26),
    messageId: 'p'.repeat(26),
  });
  const post = mm.calls.find((c) => c.method === 'POST');
  assert.deepEqual(post.body, {
    channel_id: 'c'.repeat(26),
    message: 'Brightwire: gateway update tonight.',
    props: { axle_directive: 'dir-00000001' },
  });
  assert.ok(mm.calls.every((c) => c.auth === `Bearer ${TOKEN}`));

  const again = await run(directive({ message: 'Brightwire: gateway update tonight.' }));
  assert.equal(again.reused, true);
  assert.equal(
    mm.calls.filter((c) => c.method === 'POST').length,
    1,
    'a re-dispatch does not post twice',
  );
});

test('named team and channel; a team the bot is not in fails and posts nothing', async () => {
  const mm = fakeMattermost({ channels: { announcements: 'd'.repeat(26) } });
  const run = createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl });
  const out = await run(directive({ team: 'marketing', channel: 'announcements', message: 'hi' }));
  assert.equal(out.team, 'marketing');
  assert.equal(out.channelId, 'd'.repeat(26));
  const bad = await run(directive({ team: 'sales', message: 'hi' }, 'dir-00000002'));
  assert.equal(bad.__status, 'failed');
  assert.match(bad.error, /not a member of team sales/);
});

test('fail closed: bad params, no token, no url, paused; a Mattermost refusal never leaks the token', async () => {
  const mm = fakeMattermost({ failPost: true });
  assert.equal(
    (await createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl })(directive({ message: ' ' })))
      .__status,
    'rejected',
  );
  assert.equal(
    (
      await createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl })(
        directive({ team: 'Bad Team', message: 'x' }),
      )
    ).__status,
    'rejected',
  );
  assert.match(
    (
      await createHubAgentPost({ hubAgent: { ...hubAgent, token: '' }, fetchImpl: mm.fetchImpl })(
        directive({ message: 'x' }),
      )
    ).error,
    /MATTERMOST_HUB_AGENT_TOKEN/,
  );
  assert.match(
    (
      await createHubAgentPost({ hubAgent: { ...hubAgent, url: '' }, fetchImpl: mm.fetchImpl })(
        directive({ message: 'x' }),
      )
    ).error,
    /MATTERMOST_URL/,
  );
  assert.match(
    (
      await createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl, state: { paused: true } })(
        directive({ message: 'x' }),
      )
    ).error,
    /paused/,
  );
  const refused = await createHubAgentPost({ hubAgent, fetchImpl: mm.fetchImpl })(
    directive({ message: 'x' }),
  );
  assert.equal(refused.__status, 'failed');
  assert.equal(refused.error.includes(TOKEN), false);
  assert.match(refused.error, /\[REDACTED\]/);
});
