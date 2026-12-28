import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HubMattermost } from '../src/hub-mattermost.js';
import { assertMattermostArguments, hubMattermostCatalog } from '../src/hub-mattermost-contract.js';

const human = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  subject: 'sub',
  client: 'mcp-axle',
};
const agent = { kind: 'hub-agent', slug: 'hub', persona: 'main', role: 'admin' };
function setup({
  member = false,
  teamMember = true,
  agentToken = 'agent-pat',
  humanWrites = true,
} = {}) {
  const calls = [],
    audit = [];
  const hub = new HubMattermost({
    config: {
      enabled: true,
      allowWrites: true,
      humanWrites,
      url: 'https://mm.test',
      team: 'hub',
      assistantToken: 'assistant-pat',
      personaAccounts: [{ persona: 'main', token: agentToken }],
    },
    audit: { append: async (row) => audit.push(row) },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname.replace('/api/v4', '');
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ path, method: init.method, body, token: init.headers.authorization });
      let result,
        status = 200;
      if (path === '/users/me') result = { id: 'actor', username: 'acting-user' };
      else if (path === '/teams/name/hub') result = { id: 'team', name: 'hub' };
      else if (path === '/users/me/teams/team/channels')
        result = [{ id: 'ch', team_id: 'team', name: 'existing', type: 'P' }];
      else if (path === '/channels' && init.method === 'POST') result = { ...body, id: 'new' };
      else if (path === '/users/username/alice') result = { id: 'alice-id', username: 'alice' };
      else if (path === '/teams/team/members/alice-id') {
        result = { user_id: 'alice-id', team_id: 'team' };
        if (!teamMember) status = 404;
      } else if (path === '/channels/ch/members/alice-id') {
        result = { user_id: 'alice-id' };
        if (!member) status = 404;
      } else if (path === '/channels/ch/members' && init.method === 'POST') result = body;
      else throw new Error(`unexpected ${init.method} ${path}`);
      return { ok: status === 200, status, text: async () => JSON.stringify(result) };
    },
  });
  return { hub, calls, audit };
}
for (const principal of [human, agent]) {
  for (const visibility of ['public', 'private'])
    test(`${principal.kind} creates ${visibility} channel with own credential and audit`, async () => {
      const { hub, calls, audit } = setup();
      const result = await hub.call(principal, {
        name: 'mattermost_create_channel',
        arguments: { channel: 'new-channel', displayName: 'New channel', visibility },
      });
      assert.equal(result.channel.id, 'new');
      const write = calls.find((c) => c.method === 'POST');
      assert.deepEqual(write.body, {
        team_id: 'team',
        name: 'new-channel',
        display_name: 'New channel',
        type: visibility === 'public' ? 'O' : 'P',
      });
      assert.equal(
        write.token,
        `Bearer ${principal.kind === 'human' ? 'assistant-pat' : 'agent-pat'}`,
      );
      assert.equal(audit.at(-1).event, 'hub.mattermost.call');
      assert.equal(
        audit.at(-1).actor,
        principal.kind === 'human' ? 'human:admin@example.test via mcp-axle' : 'hub-agent:main',
      );
    });
  for (const member of [false, true])
    test(`${principal.kind} adds named hub user; already member=${member}`, async () => {
      const { hub, calls, audit } = setup({ member });
      const result = await hub.call(principal, {
        name: 'mattermost_add_channel_member',
        arguments: { channel: 'existing', user: 'alice' },
      });
      assert.equal(result.alreadyMember, member);
      assert.equal(calls.filter((c) => c.method === 'POST').length, member ? 0 : 1);
      assert.equal(audit.at(-1).data.userId, 'alice-id');
    });
}
for (const principal of [
  { ...agent, slug: 'spoke' },
  { ...agent, role: 'reviewer' },
  { ...agent, persona: 'reviewer' },
  { kind: 'tenant', slug: 'hub', persona: 'main', role: 'admin' },
  { kind: 'hub' },
  { ...human, binding: 'tenant:spoke' },
  { ...human, role: 'reviewer' },
])
  for (const name of ['mattermost_create_channel', 'mattermost_add_channel_member'])
    test(`${JSON.stringify(principal)} denied ${name}`, async () => {
      const { hub, calls, audit } = setup();
      await assert.rejects(hub.call(principal, { name }), { status: 403 });
      assert.equal(calls.length, 0);
      assert.equal(audit.at(-1).event, 'hub.mattermost.denied');
    });
test('missing own account fails closed; never falls back to assistant', async () => {
  const { hub, calls } = setup({ agentToken: '' });
  await assert.rejects(
    hub.call(agent, {
      name: 'mattermost_create_channel',
      arguments: { channel: 'new-channel', displayName: 'New', visibility: 'public' },
    }),
    { status: 403 },
  );
  assert.equal(calls.length, 0);
});
test('non-team users and channels outside membership cannot be added', async () => {
  const { hub, calls } = setup({ teamMember: false });
  for (const channel of ['existing', 'foreign'])
    await assert.rejects(
      hub.call(agent, {
        name: 'mattermost_add_channel_member',
        arguments: { channel, user: 'alice' },
      }),
      { status: 403 },
    );
  assert.equal(calls.filter((c) => c.method === 'POST').length, 0);
});
test('agent access remains limited to channel administration', async () => {
  const { hub } = setup();
  await assert.rejects(
    hub.call(agent, { name: 'mattermost_post', arguments: { channel: 'existing', message: 'hi' } }),
    { status: 403 },
  );
});
test('new tools advertise only with writes enabled and reject arbitrary tenant, type and malformed input', () => {
  const env = { MCP_AXLE_MATTERMOST_ENABLED: 'true', MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'true' };
  assert.equal(
    hubMattermostCatalog(env).filter((t) => /create_channel|add_channel_member/.test(t.name))
      .length,
    2,
  );
  assert.equal(
    hubMattermostCatalog({ ...env, MCP_AXLE_MATTERMOST_ALLOW_WRITES: 'false' }).filter((t) =>
      /create_channel|add_channel_member/.test(t.name),
    ).length,
    0,
  );
  for (const extra of [
    { slug: 'spoke' },
    { visibility: 'D' },
    { channel: 'Bad channel' },
    { displayName: '' },
  ])
    assert.throws(() =>
      assertMattermostArguments('mattermost_create_channel', {
        channel: 'new-channel',
        displayName: 'New',
        visibility: 'public',
        ...extra,
      }),
    );
});
