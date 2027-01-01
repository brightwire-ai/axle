const test = require('node:test');
const assert = require('node:assert/strict');
const mattermost = require('../src/sources/mattermost');
process.env.RAG_API_TOKEN = 'test';
const channel = 'a'.repeat(26),
  root = 'b'.repeat(26);
const env = {
  MATTERMOST_FULL_AUDIENCE_APPROVED: 'true',
  MATTERMOST_CHANNELS_JSON: JSON.stringify([channel]),
};
function world(fail = false) {
  const calls = { tools: [], ingest: [], deletes: [] };
  const mcp = {
    listTools: async () =>
      new Map(['mattermost_list_threads', 'mattermost_get_thread'].map((x) => [x, {}])),
    callStructured: async (server, name, args) => {
      calls.tools.push({ server, name, args });
      assert.equal(server, 'mattermost');
      assert.equal(args.channel_id, channel);
      if (name === 'mattermost_list_threads')
        return args.page === 0
          ? {
              threads: [
                {
                  id: root,
                  title: 'Retention decision',
                  url: `https://threads.example.com/team/pl/${root}`,
                  ticket: 'opaque',
                },
              ],
              next_page: 1,
            }
          : { threads: [], next_page: null };
      if (fail) throw Object.assign(new Error('denied'), { toolError: true });
      assert.equal(args.ticket, 'opaque');
      return {
        root_id: root,
        posts: [
          {
            id: root,
            user_id: 'owner',
            message: 'The approved retention period is seven years and includes signed records.',
            create_at: 100,
          },
          {
            id: 'c'.repeat(26),
            root_id: root,
            user_id: 'reviewer',
            message: 'Confirmed. The archive owner will keep the records.',
            create_at: 200,
          },
        ],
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
    if (url.endsWith('/health')) return ok({ embed_profile: 'profile' });
    if (url.includes('/documents?')) return ok([]);
    if (url.endsWith('/ingest')) {
      calls.ingest.push(JSON.parse(opts.body));
      return ok({});
    }
    if (opts.method === 'DELETE') {
      calls.deletes.push(url);
      return ok({});
    }
    if (String(url).includes('/documents/') && (opts.method || 'GET') === 'GET') {
      return { ok: false, status: 404, json: async () => ({}), text: async () => 'missing' };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('unexpected ' + url);
  };
  return { calls, mcp, fetchImpl };
}
test('Mattermost requires explicit approval and exact channels before listing', async () => {
  for (const bad of [
    {},
    { ...env, MATTERMOST_FULL_AUDIENCE_APPROVED: 'false' },
    { ...env, MATTERMOST_CHANNELS_JSON: '["*"]' },
  ]) {
    const w = world();
    await assert.rejects(
      () => mattermost.run({ ragUrl: 'http://rag', ...w, env: bad }),
      /approv|channel/,
    );
    assert.equal(w.calls.tools.length, 0);
  }
});
test('Mattermost follows complete pages and indexes root plus replies with a permalink', async () => {
  const w = world();
  const result = await mattermost.run({ ragUrl: 'http://rag', ...w, env });
  assert.equal(result.indexed, 1);
  const p = w.calls.ingest[0];
  assert.equal(p.metadata.collection, 'conversations');
  assert.equal(p.source, `mattermost://${channel}/${root}`);
  assert.match(p.url, /\/team\/pl\//);
  assert.match(p.chunks.map((x) => x.text).join('\n'), /archive owner/);
  assert.equal(JSON.stringify(p).includes('opaque'), false, 'read tickets must not persist in RAG');
  assert.equal(w.calls.deletes.length, 0);
});
test('Mattermost refuses incomplete pages and failed thread reads without deleting other conversation sources', async () => {
  const w = world(true);
  const result = await mattermost.run({ ragUrl: 'http://rag', ...w, env });
  assert.equal(result.error, 'document read failed');
  assert.equal(w.calls.ingest.length, 0);
  assert.equal(w.calls.deletes.length, 0);
  const loop = world();
  loop.mcp.callStructured = async () => ({ threads: [], next_page: 0 });
  await assert.rejects(() => mattermost.run({ ragUrl: 'http://rag', ...loop, env }), /page|cursor/);
});
