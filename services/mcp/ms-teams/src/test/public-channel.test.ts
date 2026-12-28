import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { parseActorAcl } from '../actor-acl.js';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const team = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  channel = '19:approved@thread.tacv2';
const json = (v: unknown) =>
  new Response(JSON.stringify(v), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
function setup(kind = 'standard') {
  const calls: string[] = [];
  clearTokenCache();
  setGraphFetchImpl(async (input) => {
    const u = String(input);
    calls.push(u);
    if (u.includes('login.microsoftonline.com'))
      return json({ access_token: 'test-token', expires_in: 3600 });
    if (u.includes('membershipType')) return json({ id: channel, membershipType: kind });
    if (u.includes('/messages')) return json({ value: [] });
    throw new Error('unexpected provider path');
  });
  const acl = parseActorAcl({
    actorAcl: true,
    openChannels: [{ team_id: team, channel_id: channel }],
  });
  const resolver = new TenantResolver(
    new EnvCredSource({
      MSFT__ALPHA__TENANT_ID: 'test',
      MSFT__ALPHA__CLIENT_ID: 'test',
      MSFT__ALPHA__CLIENT_SECRET: 'test',
    }),
  );
  const s = buildMcpServer(
    'alpha',
    resolver,
    loadTeamsPolicy({ TEAMS_WRITES_ENABLED: 'true' }),
    new DailyQuotaTracker(),
    { actor: null, acl },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  return { tools: s._registeredTools, calls };
}
afterEach(() => {
  setGraphFetchImpl(null);
  clearTokenCache();
});
test('approved standard channel reads work without a forged Microsoft actor', async () => {
  const w = setup();
  const r = await w.tools.teams_list_messages.handler({
    team_id: team,
    channel_id: channel,
  });
  assert.notEqual(r.isError, true);
  assert.deepEqual(r.structuredContent.messages, []);
  assert.ok(w.calls.some((x) => x.includes('membershipType')));
  assert.ok(!w.calls.some((x) => x.includes('joinedTeams')));
});
test('public approval never grants private/shared/missing-type reads, other channels or writes', async () => {
  for (const kind of ['private', 'shared', '']) {
    const w = setup(kind);
    const r = await w.tools.teams_list_messages.handler({
      team_id: team,
      channel_id: channel,
    });
    assert.equal(r.isError, true);
    assert.ok(!w.calls.some((x) => x.includes('/messages')));
  }
  const w = setup();
  for (const [name, args] of [
    ['teams_list_messages', { team_id: team, channel_id: '19:other@thread.tacv2' }],
    ['teams_list_channels', { team_id: team }],
    ['teams_list_channel_members', { team_id: team, channel_id: channel }],
    ['teams_update_channel', { team_id: team, channel_id: channel, display_name: 'not allowed' }],
  ] as const) {
    const r = await w.tools[name].handler(args);
    assert.equal(r.isError, true, name);
  }
  assert.equal(w.calls.length, 0);
});
test('public-channel policy is explicit, bounded and cannot turn off actor enforcement', () => {
  for (const p of [
    { actorAcl: false, openChannels: [{ team_id: team, channel_id: channel }] },
    { actorAcl: true, openChannels: [{ team_id: '*', channel_id: channel }] },
    { actorAcl: true, openChannels: [{ team_id: team, channel_id: '*' }] },
  ])
    assert.throws(() => parseActorAcl(p), /actorAcl|openChannels/);
});
