const test = require('node:test');
const assert = require('node:assert/strict');
const teams = require('../src/sources/teams');
const mattermost = require('../src/sources/mattermost');
process.env.RAG_API_TOKEN = 'test-token';

const team = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const chA = '19:publicA@thread.tacv2';
const chB = '19:publicB@thread.tacv2';
const src = (ch, id) => 'teams://' + [team, ch, id].map(encodeURIComponent).join('/');
const rootMsg = (id, extra = {}) => ({
  id,
  subject: 'Thread ' + id,
  webUrl: 'https://teams.microsoft.com/l/message/x/' + id,
  body: {
    contentType: 'text',
    content: 'A conversation thread body long enough to be indexed as a document.',
  },
  ...extra,
});
const row = (id, source, channel_id) => ({
  id,
  source,
  metadata: { collection: 'conversations', channel_id },
});

function teamsWorld({ indexed = [], channels }) {
  const calls = { deletes: [], ingest: [] };
  const mcp = {
    async listTools() {
      return new Map(
        ['teams_get_channel', 'teams_list_messages', 'teams_list_replies'].map((n) => [n, {}]),
      );
    },
    async callStructured(server, name, args) {
      const c = channels[args.channel_id];
      if (!c) throw Object.assign(new Error('not found'), { toolError: true });
      if (name === 'teams_get_channel') {
        if (c.error) throw Object.assign(new Error('provider error'), { toolError: true });
        return { channel: { id: args.channel_id, membershipType: c.type || 'standard' } };
      }
      if (c.type && c.type !== 'standard')
        throw Object.assign(new Error('refused'), { toolError: true });
      if (name === 'teams_list_messages') return { messages: c.roots || [], has_more: false };
      return { messages: [], has_more: false };
    },
  };
  const ok = (b) => ({
    ok: true,
    status: 200,
    json: async () => b,
    text: async () => JSON.stringify(b),
  });
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u === 'http://rag/health') return ok({ embed_profile: 'p' });
    if (u.startsWith('http://rag/documents?')) return ok(indexed);
    if (u === 'http://rag/ingest') {
      calls.ingest.push(JSON.parse(opts.body));
      return ok({});
    }
    if (opts.method === 'DELETE') {
      calls.deletes.push(decodeURIComponent(u.split('/documents/')[1]));
      return ok({});
    }
    throw new Error('unexpected ' + u);
  };
  return { mcp, fetchImpl, calls };
}
const tenv = (chs, extra = {}) => ({
  TEAMS_FULL_AUDIENCE_APPROVED: 'true',
  TEAMS_CHANNELS_JSON: JSON.stringify(chs.map((channel_id) => ({ team_id: team, channel_id }))),
  ...extra,
});
const on = { TEAMS_RECONCILE_DELETED: 'true' };

test('default: a deleted Teams thread stays indexed (retention unchanged)', async () => {
  const w = teamsWorld({
    indexed: [row('t1', src(chA, '100'), chA)],
    channels: { [chA]: { roots: [rootMsg('100', { deletedDateTime: '2026-12-30T00:00:00Z' })] } },
  });
  const r = await teams.run({ ragUrl: 'http://rag', ...w, env: tenv([chA]) });
  assert.equal(r.reconciled, 0);
  assert.deepEqual(w.calls.deletes, []);
});

test('opt-in: a deleted Teams thread is removed, live threads and other providers stay', async () => {
  const w = teamsWorld({
    indexed: [
      row('gone', src(chA, '100'), chA),
      row('kept', src(chA, '200'), chA),
      row('mm', 'mattermost://' + 'a'.repeat(26) + '/' + 'b'.repeat(26), 'a'.repeat(26)),
    ],
    channels: {
      [chA]: {
        roots: [rootMsg('100', { deletedDateTime: '2026-12-30T00:00:00Z' }), rootMsg('200')],
      },
    },
  });
  const r = await teams.run({ ragUrl: 'http://rag', ...w, env: tenv([chA], on) });
  assert.equal(r.reconciled, 1);
  assert.deepEqual(w.calls.deletes, ['gone']);
});

test('opt-in: threads of a channel removed from the allowlist are removed', async () => {
  const w = teamsWorld({
    indexed: [row('b1', src(chB, '300'), chB), row('a1', src(chA, '200'), chA)],
    channels: { [chA]: { roots: [rootMsg('200')] } },
  });
  await teams.run({ ragUrl: 'http://rag', ...w, env: tenv([chA], on) });
  assert.deepEqual(w.calls.deletes, ['b1']);
});

test('opt-in: a channel verified as private loses its threads; default still refuses the run', async () => {
  const indexed = [row('p1', src(chB, '300'), chB), row('a1', src(chA, '200'), chA)];
  const channels = { [chA]: { roots: [rootMsg('200')] }, [chB]: { type: 'private' } };
  const w = teamsWorld({ indexed, channels });
  await teams.run({ ragUrl: 'http://rag', ...w, env: tenv([chA, chB], on) });
  assert.deepEqual(w.calls.deletes, ['p1']);
  const d = teamsWorld({ indexed, channels });
  await assert.rejects(
    () => teams.run({ ragUrl: 'http://rag', ...d, env: tenv([chA, chB]) }),
    /standard/,
  );
  assert.deepEqual(d.calls.deletes, []);
});

test('opt-in: a channel whose metadata read fails deletes nothing', async () => {
  const w = teamsWorld({
    indexed: [row('x1', src(chB, '300'), chB)],
    channels: { [chA]: { roots: [rootMsg('200')] }, [chB]: { error: true } },
  });
  await assert.rejects(() => teams.run({ ragUrl: 'http://rag', ...w, env: tenv([chA, chB], on) }));
  assert.deepEqual(w.calls.deletes, []);
});

test('opt-in: an index listing failure deletes nothing', async () => {
  const w = teamsWorld({ indexed: [], channels: { [chA]: { roots: [] } } });
  const orig = w.fetchImpl;
  const fetchImpl = (url, opts) =>
    String(url).startsWith('http://rag/documents?')
      ? Promise.resolve({ ok: false, status: 503, json: async () => ({}), text: async () => '' })
      : orig(url, opts);
  const r = await teams.run({ ragUrl: 'http://rag', mcp: w.mcp, fetchImpl, env: tenv([chA], on) });
  assert.equal(r.error, 'index listing failed');
  assert.deepEqual(w.calls.deletes, []);
});

test('opt-in: RAG_RECONCILE=false still disables removal', async () => {
  const w = teamsWorld({
    indexed: [row('gone', src(chA, '100'), chA)],
    channels: { [chA]: { roots: [rootMsg('200')] } },
  });
  await teams.run({
    ragUrl: 'http://rag',
    ...w,
    env: tenv([chA], { ...on, RAG_RECONCILE: 'false' }),
  });
  assert.deepEqual(w.calls.deletes, []);
});

// Mattermost
const mc = 'a'.repeat(26);
const mr = 'b'.repeat(26);
const mrow = (id, source) => ({
  id,
  source,
  metadata: { collection: 'conversations', channel_id: mc },
});
function mmWorld({ indexed = [], threads = [], fail = false }) {
  const calls = { deletes: [] };
  const mcp = {
    listTools: async () =>
      new Map(['mattermost_list_threads', 'mattermost_get_thread'].map((x) => [x, {}])),
    callStructured: async (server, name) => {
      if (fail)
        throw Object.assign(new Error('only active public channels may be read'), {
          toolError: true,
        });
      if (name === 'mattermost_list_threads') return { threads, next_page: null };
      return {
        root_id: mr,
        posts: [
          {
            id: mr,
            user_id: 'u',
            message: 'A thread body long enough to be indexed as a conversation document.',
            create_at: 1,
          },
        ],
      };
    },
  };
  const ok = (b) => ({
    ok: true,
    status: 200,
    json: async () => b,
    text: async () => JSON.stringify(b),
  });
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    if (u.endsWith('/health')) return ok({ embed_profile: 'p' });
    if (u.includes('/documents?')) return ok(indexed);
    if (u.endsWith('/ingest')) return ok({});
    if (opts.method === 'DELETE') {
      calls.deletes.push(decodeURIComponent(u.split('/documents/')[1]));
      return ok({});
    }
    throw new Error('unexpected ' + u);
  };
  return { mcp, fetchImpl, calls };
}
const menv = (extra = {}) => ({
  MATTERMOST_FULL_AUDIENCE_APPROVED: 'true',
  MATTERMOST_CHANNELS_JSON: JSON.stringify([mc]),
  ...extra,
});

test('Mattermost default keeps deleted threads; opt-in removes them and keeps Teams rows', async () => {
  const indexed = [
    mrow('gone', 'mattermost://' + mc + '/' + 'd'.repeat(26)),
    mrow('ts', src(chA, '100')),
  ];
  const d = mmWorld({ indexed });
  await mattermost.run({ ragUrl: 'http://rag', ...d, env: menv() });
  assert.deepEqual(d.calls.deletes, []);
  const w = mmWorld({ indexed });
  await mattermost.run({
    ragUrl: 'http://rag',
    ...w,
    env: menv({ MATTERMOST_RECONCILE_DELETED: 'true' }),
  });
  assert.deepEqual(w.calls.deletes, ['gone']);
});

test('Mattermost opt-in: a refused channel (private, deleted or error) deletes nothing', async () => {
  const w = mmWorld({ indexed: [mrow('k', 'mattermost://' + mc + '/' + mr)], fail: true });
  await assert.rejects(() =>
    mattermost.run({
      ragUrl: 'http://rag',
      ...w,
      env: menv({ MATTERMOST_RECONCILE_DELETED: 'true' }),
    }),
  );
  assert.deepEqual(w.calls.deletes, []);
});

test('opt-in dry-run logs the would-remove count per source and deletes nothing', async () => {
  const logs = [];
  const w = teamsWorld({
    indexed: [
      row('gone', src(chA, '100'), chA),
      row('kept', src(chA, '200'), chA),
      row('mm', 'mattermost://' + 'a'.repeat(26) + '/' + 'b'.repeat(26), 'a'.repeat(26)),
    ],
    channels: {
      [chA]: {
        roots: [rootMsg('100', { deletedDateTime: '2026-12-30T00:00:00Z' }), rootMsg('200')],
      },
    },
  });
  const r = await teams.run({
    ragUrl: 'http://rag',
    ...w,
    log: (m) => logs.push(m),
    env: tenv([chA], { ...on, RAG_RECONCILE_DRY_RUN: 'true' }),
  });
  assert.equal(r.reconciled, 0);
  assert.equal(r.reconcile_dry_run, 1);
  assert.deepEqual(w.calls.deletes, []);
  assert.match(logs.join('\n'), /teams: reconcile dry-run would remove 1 row/);

  const mmLogs = [];
  const indexed = [
    mrow('gone', 'mattermost://' + mc + '/' + 'd'.repeat(26)),
    mrow('ts', src(chA, '100')),
  ];
  const m = mmWorld({ indexed });
  const mrslt = await mattermost.run({
    ragUrl: 'http://rag',
    ...m,
    log: (msg) => mmLogs.push(msg),
    env: menv({ MATTERMOST_RECONCILE_DELETED: 'true', RAG_RECONCILE_DRY_RUN: 'true' }),
  });
  assert.equal(mrslt.reconciled, 0);
  assert.equal(mrslt.reconcile_dry_run, 1);
  assert.deepEqual(m.calls.deletes, []);
  assert.match(mmLogs.join('\n'), /mattermost: reconcile dry-run would remove 1 row/);
});
