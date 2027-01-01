const test = require('node:test');
const assert = require('node:assert/strict');
const teams = require('../src/sources/teams');
const { GovernedMcp } = require('../src/mcp');
const { CHUNKER_VERSION } = require('../src/chunk');
process.env.RAG_API_TOKEN = 'test-token';
const channel = {
  team_id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  channel_id: '19:public@thread.tacv2',
};
const env = {
  TEAMS_CHANNELS_JSON: JSON.stringify([channel]),
  TEAMS_FULL_AUDIENCE_APPROVED: 'true',
};
const root = {
  id: '100',
  subject: 'Retention decision',
  webUrl: 'https://teams.microsoft.com/l/message/19%3Apublic%40thread.tacv2/100',
  createdDateTime: '2026-09-01T00:00:00Z',
  lastModifiedDateTime: '2026-09-01T00:00:00Z',
  body: {
    contentType: 'html',
    content:
      '<p>The approved retention period is seven years. Keep the signed records in the archive.</p>',
  },
};
function world({
  indexed = [],
  replyError,
  cap = false,
  replyText = 'Confirmed by the operations lead on the second page.',
} = {}) {
  const calls = { tools: [], ingest: [], deletes: [] };
  const mcp = {
    async listTools() {
      return new Map(
        ['teams_get_channel', 'teams_list_messages', 'teams_list_replies'].map((name) => [
          name,
          {},
        ]),
      );
    },
    async callStructured(server, name, args) {
      calls.tools.push({ server, name, args });
      assert.equal(server, 'ms-teams');
      assert.equal(args.team_id, channel.team_id);
      assert.equal(args.channel_id, channel.channel_id);
      if (name === 'teams_get_channel')
        return { channel: { id: channel.channel_id, membershipType: 'standard' } };
      if (name === 'teams_list_messages')
        return args.page_token
          ? { messages: [], has_more: cap, page_token: cap ? 'roots' : null }
          : { messages: [root], has_more: true, page_token: 'roots' };
      assert.equal(name, 'teams_list_replies');
      assert.equal(args.message_id, root.id);
      if (replyError) throw Object.assign(new Error('access denied'), { toolError: true });
      return args.page_token
        ? {
            messages: [{ id: '102', replyToId: '100', body: { content: replyText } }],
            has_more: false,
          }
        : {
            messages: [
              {
                id: '101',
                replyToId: '100',
                body: { content: 'Confirmed by the records owner on the first page.' },
              },
            ],
            has_more: true,
            page_token: 'replies',
          };
    },
  };
  const ok = (body) => ({
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  });
  const fetchImpl = async (url, opts = {}) => {
    if (url === 'http://rag/health') return ok({ embed_profile: 'profile' });
    if (url === 'http://rag/documents?include_unembedded=true&access_all=true') return ok(indexed);
    if (url === 'http://rag/ingest') {
      calls.ingest.push(JSON.parse(opts.body));
      return ok({});
    }
    if (opts.method === 'DELETE') {
      calls.deletes.push(url);
      return ok({});
    }
    if (String(url).startsWith('http://rag/documents/') && (opts.method || 'GET') === 'GET') {
      return { ok: false, status: 404, json: async () => ({}), text: async () => 'missing' };
    }
    throw new Error(`unexpected ${url}`);
  };
  return { mcp, fetchImpl, calls };
}

test('Teams refuses missing approval, empty or malformed allowlist before tool calls', async () => {
  for (const bad of [
    {},
    { ...env, TEAMS_FULL_AUDIENCE_APPROVED: 'false' },
    { ...env, TEAMS_CHANNELS_JSON: '[]' },
    { ...env, TEAMS_CHANNELS_JSON: '[{"team_id":"*","channel_id":"*"}]' },
  ]) {
    const w = world();
    await assert.rejects(
      () => teams.run({ ragUrl: 'http://rag', ...w, env: bad }),
      /approv|allowlist|channel/i,
    );
    assert.equal(w.calls.tools.length, 0);
  }
});

test('Teams joins paged roots and replies into one opt-in document with the root permalink', async () => {
  const w = world();
  const result = await teams.run({ ragUrl: 'http://rag', ...w, env });
  assert.equal(result.indexed, 1);
  assert.equal(result.error, undefined);
  const doc = w.calls.ingest[0];
  assert.equal(doc.metadata.collection, 'conversations');
  assert.equal(doc.url, root.webUrl);
  assert.match(doc.source, /^teams:\/\//);
  assert.equal(doc.acl.visibility, 'tenant');
  const text = doc.chunks.map((c) => c.text).join('\n');
  assert.match(text, /seven years/);
  assert.match(text, /first page/);
  assert.match(text, /second page/);
  assert.doesNotMatch(text, /<p>/);
  assert.equal(w.calls.deletes.length, 0);
  assert.equal(w.calls.tools.filter((c) => c.name === 'teams_list_messages').length, 2);
  assert.equal(w.calls.tools.filter((c) => c.name === 'teams_list_replies').length, 2);
});

test('Teams rechecks replies even when the root timestamp is unchanged; content hash avoids re-embedding', async () => {
  const first = world();
  await teams.run({ ragUrl: 'http://rag', ...first, env });
  const payload = first.calls.ingest[0];
  const indexed = [
    {
      id: 1,
      source: payload.source,
      updated_at: '2026-10-01T00:00:00Z',
      embed_profile: 'profile',
      metadata: {
        ...payload.metadata,
        modified_time: root.lastModifiedDateTime,
        chunker: CHUNKER_VERSION,
      },
    },
  ];
  const next = world({ indexed });
  const result = await teams.run({ ragUrl: 'http://rag', ...next, env });
  assert.equal(result.unchanged, 1);
  assert.equal(next.calls.ingest.length, 0);
  assert.equal(next.calls.tools.filter((c) => c.name === 'teams_list_replies').length, 2);
  const changed = world({
    indexed,
    replyText: 'An edited reply updates the approved policy to eight years.',
  });
  const update = await teams.run({ ragUrl: 'http://rag', ...changed, env });
  assert.equal(update.indexed, 1);
  assert.match(changed.calls.ingest[0].chunks.map((c) => c.text).join('\n'), /eight years/);
});

test('Teams refuses incomplete listings and fails a read-denied thread without ingesting partial replies', async () => {
  const looping = world({ cap: true });
  await assert.rejects(
    () => teams.run({ ragUrl: 'http://rag', ...looping, env }),
    /cursor|page|incomplete/i,
  );
  assert.equal(looping.calls.ingest.length, 0);
  const denied = world({ replyError: true });
  const result = await teams.run({ ragUrl: 'http://rag', ...denied, env });
  assert.equal(result.error, 'document read failed');
  assert.equal(denied.calls.ingest.length, 0);
  assert.equal(denied.calls.deletes.length, 0);
});

test('structured MCP transport rejects tool errors and missing structured data', async () => {
  const client = new GovernedMcp({
    gatewayUrl: 'http://gw',
    controlApiUrl: 'http://control',
    slug: 'alpha',
    controlToken: 'test',
  });
  client.rpc = async () => ({
    isError: true,
    structuredContent: { messages: [] },
    content: [{ type: 'text', text: 'denied' }],
  });
  await assert.rejects(
    () => client.callStructured('ms-teams', 'teams_list_messages'),
    (e) => e.toolError,
  );
  client.rpc = async () => ({ content: [{ type: 'text', text: 'old server response' }] });
  await assert.rejects(
    () => client.callStructured('ms-teams', 'teams_list_messages'),
    /structured/,
  );
});

test('Teams caps a thread before ingesting an incomplete reply set', async () => {
  const w = world();
  const result = await teams.run({
    ragUrl: 'http://rag',
    ...w,
    env: { ...env, TEAMS_MAX_REPLIES: '1' },
  });
  assert.equal(result.error, 'document read failed');
  assert.equal(w.calls.ingest.length, 0);
});

test('Teams reports an unavailable prior index even without retention reconciliation', async () => {
  const w = world();
  const fetchImpl = (url, opts) =>
    url.includes('/documents?')
      ? Promise.resolve({ ok: false, status: 503 })
      : w.fetchImpl(url, opts);
  const result = await teams.run({ ragUrl: 'http://rag', ...w, fetchImpl, env });
  assert.equal(result.error, 'index listing failed');
  assert.equal(w.calls.deletes.length, 0);
});

test('Teams refuses private, shared or unknown channel types before listing any messages', async () => {
  for (const membershipType of ['private', 'shared', undefined]) {
    const w = world();
    const original = w.mcp.callStructured;
    w.mcp.callStructured = (server, name, args) =>
      name === 'teams_get_channel'
        ? Promise.resolve({ channel: { id: channel.channel_id, membershipType } })
        : original(server, name, args);
    await assert.rejects(() => teams.run({ ragUrl: 'http://rag', ...w, env }), /standard|public/i);
    assert.equal(w.calls.tools.length, 0);
    assert.equal(w.calls.ingest.length, 0);
  }
});
