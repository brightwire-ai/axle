import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requireHumanRoute } from '../src/app.js';
import { HubChatTools, HubTeams } from '../src/hub-chat.js';
import { TeamsBotClient } from '../src/hubchat/teams.js';

const human = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'a@test',
  subject: 'sub',
  client: 'mcp-axle',
};
const agent = { kind: 'hub-agent', slug: 'hub', persona: 'main', role: 'admin' };
const user = '11111111-2222-4333-8444-555555555555';
const channel = '19:private@thread.tacv2';
function setup({
  denied = '',
  existing = false,
  type = 'private',
  teamMember = true,
  allowWrites = true,
  pagination = false,
} = {}) {
  const calls = [],
    audit = [];
  const client = new TeamsBotClient({
    appId: 'bot',
    appPassword: 'secret-password',
    tenantId: 'tenant',
    fetchImpl: async (url, init) => {
      const u = new URL(url),
        path = decodeURIComponent(u.pathname.replace('/v1.0', ''));
      const body = init.body && typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path, method: init.method, body });
      let status = 200,
        result;
      if (path.endsWith('/token'))
        result = { access_token: 'graph-token-secret', expires_in: 3600 };
      else if (path === '/teams/hub-team/channels' && init.method === 'GET')
        result = { value: [{ id: channel, displayName: 'Private', membershipType: type }] };
      else if (path === '/teams/hub-team/members') {
        if (denied === 'TeamMember.Read.All') status = 403;
        result = { value: teamMember ? [{ userId: user }] : [] };
        if (pagination && !u.search)
          result = {
            value: [],
            '@odata.nextLink':
              'https://graph.microsoft.com/v1.0/teams/hub-team/members?$skiptoken=next',
          };
      } else if (path.endsWith('/members')) {
        if (denied === 'ChannelMember.ReadWrite.All') status = 403;
        result =
          init.method === 'GET' ? { value: existing ? [{ userId: user }] : [] } : { userId: user };
      } else if (path === '/teams/hub-team/channels' && init.method === 'POST') {
        if (denied === 'Channel.Create') status = 403;
        result = { ...body, id: channel };
      } else throw new Error(`Unexpected ${init.method} ${path}`);
      return new Response(JSON.stringify(result), { status });
    },
  });
  const teams = new HubTeams({
    client,
    teams: { teamId: 'hub-team', serviceUrl: 'https://bot.test' },
  });
  const tools = new HubChatTools({
    teams,
    provider: 'teams',
    config: { enabled: true, allowWrites },
    audit: { append: async (e) => audit.push(e) },
  });
  return { tools, calls, audit };
}
for (const principal of [human, agent]) {
  for (const membershipType of ['standard', 'private'])
    test(`${principal.kind} creates ${membershipType}`, async () => {
      const { tools, calls, audit } = setup({ pagination: true });
      const result = await tools.call(principal, {
        name: 'hub_chat_create_channel',
        arguments: {
          displayName: 'New',
          membershipType,
          ...(membershipType === 'private' ? { owner: user } : {}),
        },
      });
      assert.equal(result.channel.type, membershipType);
      const write = calls.find((c) => c.method === 'POST' && c.path.endsWith('/channels'));
      if (membershipType === 'private')
        assert.deepEqual(write.body.members, [
          {
            '@odata.type': '#microsoft.graph.aadUserConversationMember',
            roles: ['owner'],
            'user@odata.bind': `https://graph.microsoft.com/v1.0/users('${user}')`,
          },
        ]);
      assert.equal(audit.at(-1).event, 'hub.chat.call');
    });
  for (const existing of [true, false])
    test(`${principal.kind} add alreadyMember=${existing}`, async () => {
      const { tools, calls, audit } = setup({ existing });
      const result = await tools.call(principal, {
        name: 'hub_chat_add_channel_member',
        arguments: { channel, user },
      });
      assert.equal(result.alreadyMember, existing);
      const writes = calls.filter((c) => c.method === 'POST' && c.path.endsWith('/members'));
      assert.equal(writes.length, existing ? 0 : 1);
      if (!existing) assert.deepEqual(writes[0].body.roles, []);
      assert.equal(audit.at(-1).data.userId, user);
    });
}
for (const principal of [
  { ...agent, persona: 'reviewer' },
  { ...agent, persona: 'engineering' },
  { ...agent, slug: 'spoke' },
  { kind: 'spoke', role: 'admin' },
  { ...human, binding: 'tenant:spoke' },
  { kind: 'hub', role: 'admin' },
]) {
  for (const name of ['hub_chat_create_channel', 'hub_chat_add_channel_member'])
    test(`refuses ${JSON.stringify(principal)} ${name}`, async () => {
      const { tools, calls, audit } = setup();
      await assert.rejects(tools.call(principal, { name, arguments: {} }), { status: 403 });
      assert.equal(calls.length, 0);
      assert.equal(audit.at(-1).event, 'hub.chat.denied');
    });
}
for (const denied of ['Channel.Create', 'TeamMember.Read.All', 'ChannelMember.ReadWrite.All'])
  test(`missing consent ${denied}`, async () => {
    const { tools, audit } = setup({ denied });
    const name =
      denied === 'Channel.Create' ? 'hub_chat_create_channel' : 'hub_chat_add_channel_member';
    const args =
      denied === 'Channel.Create'
        ? { displayName: 'New', membershipType: 'standard' }
        : { channel, user };
    await assert.rejects(
      tools.call(agent, { name, arguments: args }),
      (e) =>
        e.status === 403 &&
        e.message.includes(denied) &&
        e.message.includes('Customer IT') &&
        e.message.includes('admin consent'),
    );
    assert.ok(!JSON.stringify(audit).includes('graph-token-secret'));
  });
test('standard membership automatic, shared and non-team users refused', async () => {
  const standard = setup({ type: 'standard' });
  assert.equal(
    (
      await standard.tools.call(human, {
        name: 'hub_chat_add_channel_member',
        arguments: { channel, user },
      })
    ).alreadyMember,
    true,
  );
  for (const options of [{ type: 'shared' }, { teamMember: false }]) {
    const { tools, calls } = setup(options);
    await assert.rejects(
      tools.call(agent, { name: 'hub_chat_add_channel_member', arguments: { channel, user } }),
      { status: 403 },
    );
    assert.ok(!calls.some((c) => c.method === 'POST' && c.path.endsWith('/members')));
  }
});
test('validation, gates, foreign channel and old agent operations fail closed', async () => {
  const { tools } = setup();
  for (const args of [
    { displayName: 'New', membershipType: 'shared' },
    { displayName: 'New', membershipType: 'private' },
    { displayName: 'New', membershipType: 'standard', slug: 'spoke' },
  ])
    await assert.rejects(tools.call(agent, { name: 'hub_chat_create_channel', arguments: args }), {
      status: 400,
    });
  for (const name of ['hub_chat_post', 'hub_chat_status', 'hub_chat_list_channels'])
    await assert.rejects(tools.call(agent, { name }), { status: 403 });
  await assert.rejects(
    tools.call(agent, {
      name: 'hub_chat_add_channel_member',
      arguments: { channel: '19:foreign@thread.tacv2', user },
    }),
    { status: 403 },
  );
  await assert.rejects(
    setup({ allowWrites: false }).tools.call(human, {
      name: 'hub_chat_create_channel',
      arguments: { displayName: 'New', membershipType: 'standard' },
    }),
    { status: 403 },
  );
});

test('human HTTP route gate admits hub admin and refuses spoke/operator', () => {
  assert.doesNotThrow(() => requireHumanRoute(human, 'POST', '/api/hub/chat'));
  for (const principal of [
    { ...human, role: 'operator' },
    { ...human, binding: 'tenant:spoke' },
    { ...human, role: 'spoke-admin', binding: 'tenant:spoke' },
  ])
    assert.throws(() => requireHumanRoute(principal, 'POST', '/api/hub/chat'), { status: 403 });
});
