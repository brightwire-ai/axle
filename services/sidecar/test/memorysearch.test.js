// Hub admin assistant memory search (PRD hub-admin-kit 6.10 Reader, plan M3): wing fixed, read-only, Control API
// caller only, 503 before the HTTP hub, labels from the index when present and from drawer metadata otherwise.

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  hitsFromToolResult,
  MemorySearch,
  memoryKgInput,
  memorySearchInput,
  normalizeHit,
  readLabelIndex,
} from '../src/memorysearch.js';

const HUB = 'http://127.0.0.1:8097/mcp';
const remote = { method: 'GET', socket: { remoteAddress: '10.8.0.12' } };
const url = (qs) => new URL(`http://sidecar:9090/memory/search?${qs}`);

function fakeHub(hits, calls = [], { sse = false } = {}) {
  return async (u, init) => {
    const msg = JSON.parse(init.body);
    calls.push({
      url: u,
      auth: init.headers.authorization,
      session: init.headers['mcp-session-id'] || null,
      msg,
    });
    const headers = new Map([
      ['mcp-session-id', 'sess-1'],
      ['content-type', sse ? 'text/event-stream' : 'application/json'],
    ]);
    const reply = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: (k) => headers.get(k) },
      text: async () =>
        sse ? `event: message\ndata: ${JSON.stringify(obj)}\n\n` : JSON.stringify(obj),
    });
    if (msg.method === 'initialize')
      return reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-06-18', capabilities: {} },
      });
    if (msg.method === 'notifications/initialized')
      return { ok: true, status: 202, headers: { get: () => null }, text: async () => '' };
    if (msg.method === 'tools/call')
      return reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: JSON.stringify({ results: hits }) }] },
      });
    throw new Error(`unexpected ${msg.method}`);
  };
}

const drawer = (id, extra = {}) => ({
  id,
  wing: 'hub-admin-assistant',
  room: 'reports',
  text: `report ${id}`,
  similarity: 0.8,
  metadata: { card_id: '1897', date: '2026-10-20' },
  ...extra,
});

test('input: q required, room enum, since ISO date, limit clamped to 25', () => {
  assert.match(memorySearchInput(new URLSearchParams('')).error, /q is required/);
  assert.match(memorySearchInput(new URLSearchParams('q=x&room=secrets')).error, /room must be/);
  assert.match(memorySearchInput(new URLSearchParams('q=x&since=yesterday')).error, /since/);
  assert.equal(memorySearchInput(new URLSearchParams('q=x&limit=100')).limit, 25);
  assert.equal(memorySearchInput(new URLSearchParams('q=x')).limit, 10);
});

test('503 palace hub not enabled while transport is stdio (before MP09.3), and when the hub is unreachable', async () => {
  const stdio = new MemorySearch({
    transport: 'stdio',
    hubUrl: HUB,
    token: 't',
    fetch: async () => {
      throw new Error('must not call');
    },
  });
  let out = await stdio.handle(remote, url('q=merge'));
  assert.equal(out.status, 503);
  assert.equal(out.body.error, 'palace hub not enabled');
  const down = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 't',
    fetch: async () => {
      throw new TypeError('fetch failed');
    },
  });
  out = await down.handle(remote, url('q=merge'));
  assert.equal(out.status, 503);
  assert.equal(out.body.error, 'palace hub not enabled');
  const noToken = new MemorySearch({ transport: 'http', hubUrl: HUB, token: '' });
  assert.equal((await noToken.handle(remote, url('q=merge'))).status, 503);
  const notLoopback = new MemorySearch({
    transport: 'http',
    hubUrl: 'http://evil.example/mcp',
    token: 't',
  });
  assert.equal(notLoopback.enabled, false, 'only the loopback hub');
});

test('Control API caller only: loopback (the gateway container) and non-GET are refused', async () => {
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 't',
    fetch: fakeHub([]),
    labels: async () => null,
  });
  assert.equal(
    (await ms.handle({ method: 'GET', socket: { remoteAddress: '127.0.0.1' } }, url('q=x'))).status,
    403,
  );
  assert.equal(
    (await ms.handle({ method: 'GET', socket: { remoteAddress: '::1' } }, url('q=x'))).status,
    403,
  );
  assert.equal(
    (await ms.handle({ method: 'POST', socket: { remoteAddress: '10.0.0.1' } }, url('q=x'))).status,
    405,
  );
});

test('wing fixed: a wing parameter is ignored, the call names hub-admin-assistant, foreign-wing hits are dropped', async () => {
  const calls = [];
  const hits = [drawer('d1'), drawer('d2', { wing: 'conversations' }), drawer('d3')];
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 'hub-bearer',
    fetch: fakeHub(hits, calls),
    labels: async () => null,
  });
  const out = await ms.handle(remote, url('q=merge+policy&wing=conversations&limit=100'));
  assert.equal(out.status, 200);
  const call = calls.find((c) => c.msg.method === 'tools/call');
  assert.equal(call.msg.params.name, 'mempalace_search');
  assert.equal(call.msg.params.arguments.wing, 'hub-admin-assistant');
  assert.equal(call.msg.params.arguments.limit, 25);
  assert.equal(call.auth, 'Bearer hub-bearer');
  assert.equal(call.session, 'sess-1');
  assert.deepEqual(
    out.body.hits.map((h) => h.drawerId),
    ['d1', 'd3'],
  );
  assert.equal(out.body.wing, 'hub-admin-assistant');
  assert.ok(!('wing' in out.body.hits[0]));
  assert.equal(out.body.hits[0].labels, 'metadata');
  assert.deepEqual(out.body.hits[0].sourceIds, { cardId: '1897' });
  assert.equal(out.body.hits[0].date, '2026-10-20');
  assert.equal(out.body.hits[0].class, 'record');
});

test('since filters on the item date and widens the candidate pool; SSE replies parse', async () => {
  const calls = [];
  const hits = [
    drawer('old', { metadata: { date: '2026-09-01' } }),
    drawer('new', { metadata: { date: '2026-10-25' } }),
  ];
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 't',
    fetch: fakeHub(hits, calls, { sse: true }),
    labels: async () => null,
  });
  const out = await ms.handle(remote, url('q=x&since=2026-10-01&limit=5'));
  assert.deepEqual(
    out.body.hits.map((h) => h.drawerId),
    ['new'],
  );
  assert.equal(calls.find((c) => c.msg.method === 'tools/call').msg.params.arguments.limit, 15);
});

test('labels: the index wins when present (class, room, source ids, date); archive room means class archive', async () => {
  const index = new Map([
    [
      'd1',
      {
        drawer_id: 'd1',
        room: 'archive',
        class: 'archive',
        source_kind: 'archive-file',
        source_id: 'grok-bot-2026-10-29.md',
        date: '2026-10-04',
      },
    ],
  ]);
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 't',
    fetch: fakeHub([drawer('d1'), drawer('d2', { room: 'archive', metadata: {} })]),
    labels: async () => index,
  });
  const out = await ms.handle(remote, url('q=cursor'));
  assert.equal(out.body.labels, 'index');
  assert.deepEqual(out.body.hits[0], {
    drawerId: 'd1',
    room: 'archive',
    class: 'archive',
    sourceIds: { sourceKind: 'archive-file', sourceId: 'grok-bot-2026-10-29.md' },
    date: '2026-10-04',
    score: 0.8,
    text: 'report d1',
    labels: 'index',
  });
  assert.equal(out.body.hits[1].class, 'archive');
  assert.equal(out.body.hits[1].labels, 'metadata');
});

test('tool result shapes: structuredContent, array text, unknown', () => {
  assert.equal(hitsFromToolResult({ structuredContent: { results: [1, 2] } }).length, 2);
  assert.equal(hitsFromToolResult({ content: [{ type: 'text', text: '[{"id":"a"}]' }] }).length, 1);
  assert.deepEqual(hitsFromToolResult({ content: [{ type: 'text', text: 'no results' }] }), []);
  assert.equal(
    normalizeHit({ drawer_id: 7, content: 'x', metadata: { filed_at: '2026-10-29T10:00:00Z' } })
      .date,
    '2026-10-29',
  );
});

test('readLabelIndex: reads drawer_labels from the R24 sqlite file; a missing file or table means no index', async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return t.skip('node:sqlite not available');
  }
  const dir = mkdtempSync(join(tmpdir(), 'labels-'));
  assert.equal(await readLabelIndex(join(dir, 'none.sqlite3'), ['d1']), null);
  const path = join(dir, 'labels.sqlite3');
  const db = new DatabaseSync(path);
  db.exec('CREATE TABLE other (x)');
  db.close();
  assert.equal(await readLabelIndex(path, ['d1']), null, 'no drawer_labels table');
  const db2 = new DatabaseSync(path);
  db2.exec(
    "CREATE TABLE drawer_labels (drawer_id TEXT, room TEXT, class TEXT, card_id TEXT); INSERT INTO drawer_labels VALUES ('d1', 'reports', 'record', '42')",
  );
  db2.close();
  const map = await readLabelIndex(path, ['d1', 'd2']);
  assert.equal(map.get('d1').card_id, '42');
  assert.equal(map.has('d2'), false);
});

test('scope=hub: searches all hub wings when wing is omitted and keeps hit.wing; filters when wing is named', async () => {
  const calls = [];
  const hits = [
    drawer('d1', { wing: 'hub-admin-assistant', room: 'notes' }),
    drawer('d2', { wing: 'hub-chat', room: 'ops' }),
    drawer('d3', { wing: 'facts', room: 'projects' }),
  ];
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 'hub-bearer',
    fetch: fakeHub(hits, calls),
    labels: async () => null,
  });
  // Whole hub palace (all wings)
  const all = await ms.handle(remote, url('q=deploy&scope=hub'));
  assert.equal(all.status, 200);
  assert.equal(all.body.scope, 'hub');
  assert.equal(all.body.wing, 'all');
  const allCall = calls.find((c) => c.msg.method === 'tools/call');
  assert.equal('wing' in allCall.msg.params.arguments, false);
  assert.deepEqual(
    all.body.hits.map((h) => [h.drawerId, h.wing]),
    [
      ['d1', 'hub-admin-assistant'],
      ['d2', 'hub-chat'],
      ['d3', 'facts'],
    ],
  );
  // Specific hub wing + non-assistant room slug
  calls.length = 0;
  const facts = await ms.handle(remote, url('q=deploy&scope=hub&wing=facts&room=projects'));
  assert.equal(facts.status, 200);
  assert.equal(facts.body.wing, 'facts');
  const factsCall = calls.find((c) => c.msg.method === 'tools/call');
  assert.equal(factsCall.msg.params.arguments.wing, 'facts');
  assert.equal(factsCall.msg.params.arguments.room, 'projects');
  assert.deepEqual(
    facts.body.hits.map((h) => h.drawerId),
    ['d3'],
  );
  // Invalid scope or wing rejected with 400
  assert.equal((await ms.handle(remote, url('q=x&scope=spoke'))).status, 400);
  assert.equal((await ms.handle(remote, url('q=x&scope=hub&wing=../bad'))).status, 400);
});

test('GET /memory/kg: read-only kg_query, kg_timeline, status; refuses loopback, mutating tools, and invalid params', async () => {
  assert.match(memoryKgInput(new URLSearchParams('mode=query')).error, /entity is required/);
  assert.match(memoryKgInput(new URLSearchParams('mode=delete')).error, /mode must be/);
  assert.match(memoryKgInput(new URLSearchParams('mode=query&entity=x&as_of=bad')).error, /as_of/);
  const calls = [];
  const kgHub = async (_u, init) => {
    const msg = JSON.parse(init.body);
    calls.push(msg);
    const reply = (obj) => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k === 'mcp-session-id' ? 's1' : 'application/json') },
      text: async () => JSON.stringify(obj),
    });
    if (msg.method === 'initialize')
      return reply({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18' } });
    if (msg.method === 'notifications/initialized')
      return { ok: true, status: 202, headers: { get: () => null }, text: async () => '' };
    if (msg.method === 'tools/call') {
      return reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ tool: msg.params.name, args: msg.params.arguments }),
            },
          ],
        },
      });
    }
    throw new Error(`unexpected ${msg.method}`);
  };
  const ms = new MemorySearch({
    transport: 'http',
    hubUrl: HUB,
    token: 'hub-bearer',
    fetch: kgHub,
  });
  const kgUrl = (qs) => new URL(`http://sidecar:9090/memory/kg?${qs}`);
  assert.equal(
    (
      await ms.handleKg(
        { method: 'GET', socket: { remoteAddress: '127.0.0.1' } },
        kgUrl('mode=status'),
      )
    ).status,
    403,
  );
  const q = await ms.handleKg(
    remote,
    kgUrl('mode=query&entity=axle&as_of=2026-12-01&direction=outgoing'),
  );
  assert.equal(q.status, 200);
  assert.deepEqual(q.body, {
    mode: 'query',
    data: {
      tool: 'mempalace_kg_query',
      args: { entity: 'axle', as_of: '2026-12-01', direction: 'outgoing' },
    },
  });
  const tl = await ms.handleKg(remote, kgUrl('mode=timeline&entity=axle'));
  assert.equal(tl.status, 200);
  assert.equal(tl.body.data.tool, 'mempalace_kg_timeline');
  const st = await ms.handleKg(remote, kgUrl('mode=status'));
  assert.equal(st.status, 200);
  assert.equal(st.body.data.tool, 'mempalace_status');
  await assert.rejects(() => ms.callReadTool('mempalace_add_drawer', {}), /disallowed tool/);
});
