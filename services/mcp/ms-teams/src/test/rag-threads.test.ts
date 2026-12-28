import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { clearTokenCache, encodePageToken, setGraphFetchImpl } from '../graph.js';
import { DailyQuotaTracker, loadTeamsPolicy } from '../policy.js';
import { buildMcpServer, UNTRUSTED_TEAMS_NOTE } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';

const team = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  channel = '19:public@thread.tacv2';
const root = {
  id: '100',
  webUrl: 'https://teams.microsoft.com/l/message/channel/100',
  body: { contentType: 'text', content: 'Thread root' },
};
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
function setup(actorAcl = false) {
  const calls: string[] = [];
  clearTokenCache();
  setGraphFetchImpl(async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes('login.microsoftonline.com'))
      return json({ access_token: 'test-token', expires_in: 3600 });
    if (url.includes('/replies'))
      return json(
        url.includes('skiptoken')
          ? { value: [{ id: '102', replyToId: '100', body: { content: 'Second page' } }] }
          : {
              value: [{ id: '101', replyToId: '100', body: { content: 'First page' } }],
              '@odata.nextLink': `https://graph.microsoft.com/v1.0/teams/${team}/channels/${encodeURIComponent(channel)}/messages/100/replies?$skiptoken=next`,
            },
      );
    return json({ value: [root] });
  });
  const resolver = new TenantResolver(
    new EnvCredSource({
      MSFT__ALPHA__TENANT_ID: 'test',
      MSFT__ALPHA__CLIENT_ID: 'test',
      MSFT__ALPHA__CLIENT_SECRET: 'test-secret',
    }),
  );
  const server = buildMcpServer('alpha', resolver, loadTeamsPolicy({}), new DailyQuotaTracker(), {
    actor: null,
    acl: { enabled: actorAcl, adminObjectIds: [], adminTeamIds: [] },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  return { tools: server._registeredTools, calls };
}
afterEach(() => {
  setGraphFetchImpl(null);
  clearTokenCache();
});

test('thread reads expose complete structured bodies and bounded reply cursors', async () => {
  const { tools, calls } = setup();
  const args = { team_id: team, channel_id: channel };
  const roots = await tools.teams_list_messages.handler(args);
  assert.deepEqual(roots.structuredContent.messages, [root]);
  assert.equal(roots.structuredContent.has_more, false);
  const first = await tools.teams_list_replies.handler({ ...args, message_id: '100' });
  assert.equal(first.content[0].text.split('\n')[0], UNTRUSTED_TEAMS_NOTE);
  assert.equal(first.structuredContent.has_more, true);
  const next = await tools.teams_list_replies.handler({
    ...args,
    message_id: '100',
    page_token: first.structuredContent.page_token,
  });
  assert.equal(next.structuredContent.messages[0].id, '102');
  assert.equal(next.structuredContent.has_more, false);
  assert.ok(
    calls.some((u) => u.includes('/messages/100/replies?') && u.includes('$skiptoken=next')),
  );
});

test('a reply cursor cannot redirect Graph to another resource', async () => {
  const { tools, calls } = setup();
  const token = encodePageToken(
    'https://graph.microsoft.com/v1.0/teams/other/channels/other/messages/999/replies?$skiptoken=next',
  );
  await tools.teams_list_replies.handler({
    team_id: team,
    channel_id: channel,
    message_id: '100',
    page_token: token,
  });
  const reads = calls.filter((u) => u.includes('graph.microsoft.com'));
  assert.equal(reads.length, 1);
  assert.ok(
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    reads[0]!.includes(
      `/teams/${team}/channels/${encodeURIComponent(channel)}/messages/100/replies?`,
    ),
  );
});

test('structured reads retain the signed-actor gate', async () => {
  const { tools, calls } = setup(true);
  for (const name of ['teams_get_channel', 'teams_list_messages', 'teams_list_replies']) {
    const result = await tools[name].handler({
      team_id: team,
      channel_id: channel,
      message_id: '100',
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
  }
  assert.equal(calls.length, 0);
});
