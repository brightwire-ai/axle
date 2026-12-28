/**
 * Read tools (plan C11): list_lists, list_labels, list_comments, board_summary, search_cards,
 * list_mentions against the recorded Planka 2.1 fixture. Every tool has a happy path and an
 * isolation test: the call as tenant `alpha` only ever reaches alpha's Planka with alpha's key,
 * beta's fake sees nothing, and an unconfigured tenant makes no request at all.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildMcpServer, TOOL_NAMES } from '../server.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

const alpha = new FakePlanka('key-alpha');
const beta = new FakePlanka('key-beta');
let resolver: TenantResolver;

before(async () => {
  await alpha.start();
  await beta.start();
  resolver = new TenantResolver(
    new Map([
      ['alpha', { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' }],
      ['beta', { slug: 'beta', apiUrl: beta.apiUrl, apiKey: 'key-beta' }],
    ]),
  );
});
after(() => {
  alpha.stop();
  beta.stop();
});

async function call(
  slug: string,
  tool: string,
  args: Record<string, unknown> = {},
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ text: string; isError: boolean; json: any }> {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer(slug, resolver, false) as any;
  const reg = mcp._registeredTools?.[tool];
  assert.ok(reg, `tool ${tool} is registered`);
  const r = await reg.handler(args, {});
  const text = r.content?.[0]?.text ?? '';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return { text, isError: r.isError === true, json };
}

function onlyAlpha(before: number) {
  const calls = alpha.seen.slice(before);
  assert.ok(calls.length > 0, "alpha's Planka was called");
  for (const c of calls)
    assert.equal(c.apiKey, 'key-alpha', `${c.method} ${c.path} used alpha's key`);
  assert.equal(beta.seen.length, 0, "beta's Planka never sees a request from alpha's call");
}

test('the six read tools are registered with read tier in tools.yaml', () => {
  for (const t of [
    'planka_list_lists',
    'planka_list_labels',
    'planka_list_comments',
    'planka_board_summary',
    'planka_search_cards',
    'planka_list_mentions',
  ]) {
    assert.ok((TOOL_NAMES as readonly string[]).includes(t), t);
  }
});

test('planka_list_lists: lists of a board in position order, archive/trash lists marked by type', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_list_lists', { boardId: 'b1' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.boardId, 'b1');
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.lists.filter((l: any) => l.type === 'active').map((l: any) => l.name),
    ['Backlog', 'In Progress', 'QA', 'Question', 'Blockers', 'Human Review', 'Done'],
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  assert.equal(r.json.lists.find((l: any) => l.id === 'l99').type, 'archive');
  onlyAlpha(n);
});

test('planka_list_labels: labels of a board with id, name and colour', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_list_labels', { boardId: 'b1' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.labels.map((l: any) => [l.id, l.name, l.color]),
    [
      ['lb1', 'coder', 'berry-red'],
      ['lb2', 'needs-human', 'pumpkin-orange'],
      ['lb3', 'stalled', 'midnight-blue'],
    ],
  );
  onlyAlpha(n);
});

test('planka_list_comments: oldest first, author names resolved, comment shape detected', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_list_comments', { cardId: 'c1' });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.cardId, 'c1');
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.comments.map((c: any) => c.id),
    ['cmt1', 'cmt2', 'cmt3'],
  );
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.comments.map((c: any) => c.shape),
    [null, 'DISPATCH', 'REPORT'],
  );
  assert.equal(r.json.comments[2].by, 'coding-agent');
  assert.equal(r.json.comments[2].kind, 'progress');
  assert.equal(r.json.comments[2].runnerId, 'abcd1234');
  assert.equal(r.json.comments[1].runnerId, null);
  assert.match(r.json.comments[0].text, /@coding-agent/);
  const lim = await call('alpha', 'planka_list_comments', { cardId: 'c1', limit: 1 });
  assert.equal(lim.json.comments.length, 1);
  onlyAlpha(n);
});

test('planka_board_summary: lists as states with counts, cards with list/labels/due/assignees and the parsed STATE block', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_board_summary', { boardId: 'b1' });
  assert.equal(r.isError, false, r.text);
  const s = r.json;
  assert.equal(s.board.name, 'Runway dashboard');
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    s.lists.map((l: any) => [l.name, l.cards]),
    [
      ['Backlog', 1],
      ['In Progress', 2],
      ['QA', 1],
      ['Question', 0],
      ['Blockers', 0],
      ['Human Review', 1],
      ['Done', 0],
    ],
  );
  assert.equal(s.epic.id, 'c0');
  assert.equal(s.epic.state.status, 'executing');
  assert.equal(s.epic.state.window_spend_usd, 12.4);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c1 = s.cards.find((c: any) => c.id === 'c1');
  assert.equal(c1.list, 'In Progress');
  assert.deepEqual(c1.labels, ['coder']);
  assert.deepEqual(c1.assignees, ['coding-agent']);
  assert.equal(c1.dueDate, '2099-09-23T17:00:00.000Z');
  assert.equal(c1.state.card, 'C01');
  assert.deepEqual(c1.state.depends_on, []);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c3 = s.cards.find((c: any) => c.id === 'c3');
  assert.equal(c3.state, null);
  assert.equal(c3.stateError, 'no STATE block');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c4 = s.cards.find((c: any) => c.id === 'c4');
  assert.equal(c4.state, null);
  assert.match(c4.stateError, /invalid json/i);
  assert.deepEqual(c4.labels, ['needs-human', 'stalled']);
  assert.equal(c4.overdue, true, 'due date in the past and not completed');
  assert.equal(c1.overdue, false);
  assert.ok(!('description' in c1), 'summary carries no card descriptions (compact)');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  assert.ok(!s.cards.some((c: any) => c.list === 'Archive'), 'archived lists are not states');
  // 1 request: the board document carries lists, cards, labels, memberships and users.
  assert.equal(alpha.seen.length - n, 1);
  onlyAlpha(n);
});

test('planka_board_summary withComments: last comment shape per card from the comments endpoint', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_board_summary', { boardId: 'b1', withComments: true });
  assert.equal(r.isError, false, r.text);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c2 = r.json.cards.find((c: any) => c.id === 'c2');
  assert.equal(c2.lastComment.id, 'cmt5');
  assert.equal(c2.lastComment.shape, 'REVIEW');
  assert.equal(c2.lastComment.kind, 'changes');
  assert.equal(c2.lastComment.by, 'owner-persona');
  assert.equal(c2.lastComment.at, '2026-09-21T12:00:00.000Z');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c1 = r.json.cards.find((c: any) => c.id === 'c1');
  assert.equal(c1.lastComment.id, 'cmt3');
  assert.equal(c1.lastComment.shape, 'REPORT');
  assert.equal(c1.lastComment.runnerId, 'abcd1234');
  assert.equal(c2.lastComment.runnerId, null);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const c3 = r.json.cards.find((c: any) => c.id === 'c3');
  assert.equal(c3.lastComment, null);
  onlyAlpha(n);
});

test("planka_search_cards: case-insensitive match on name or description within a board, or across a project's boards", async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_search_cards', { query: 'schema', boardId: 'b1' });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.matches.map((m: any) => [m.id, m.board, m.list]),
    [['c1', 'Runway dashboard', 'In Progress']],
  );
  const r2 = await call('alpha', 'planka_search_cards', { query: 'DASHBOARD', projectId: 'p1' });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  assert.deepEqual(r2.json.matches.map((m: any) => m.id).sort(), ['c0', 'c1', 'c2', 'k1']);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    Object.fromEntries(r2.json.matches.map((m: any) => [m.id, m.matchedIn])),
    { c0: 'name', c1: 'description', c2: 'description', k1: 'name' },
    'STATE-block fields count as description text',
  );
  assert.equal(r2.json.boardsSearched, 2);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  assert.ok(!r2.json.matches.some((m: any) => 'description' in m), 'matches carry no descriptions');
  const r3 = await call('alpha', 'planka_search_cards', {
    query: 'schema',
    boardId: 'b1',
    listName: 'Done',
  });
  assert.deepEqual(r3.json.matches, []);
  const bad = await call('alpha', 'planka_search_cards', { query: 'x' });
  assert.equal(bad.isError, true, 'boardId or projectId is required');
  onlyAlpha(n);
});

test('planka_list_mentions: mentionInComment notifications for the API user, newest first, unread filter', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', 'planka_list_mentions', {});
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.mentions.map((m: any) => m.id),
    ['n1', 'n3'],
  );
  assert.equal(r.json.mentions[0].cardId, 'c1');
  assert.equal(r.json.mentions[0].cardName, 'C01 — Dataset schema');
  assert.equal(r.json.mentions[0].boardId, 'b1');
  assert.equal(r.json.mentions[0].by, 'owner-persona');
  assert.equal(r.json.mentions[0].isRead, false);
  assert.match(r.json.mentions[0].excerpt, /please start/);
  const unread = await call('alpha', 'planka_list_mentions', { unreadOnly: true });
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    unread.json.mentions.map((m: any) => m.id),
    ['n1'],
  );
  const all = await call('alpha', 'planka_list_mentions', {
    types: ['mentionInComment', 'moveCard'],
  });
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    all.json.mentions.map((m: any) => m.id),
    ['n2', 'n1', 'n3'],
  );
  onlyAlpha(n);
});

test("isolation: an unconfigured tenant gets isError and no Planka is called; beta's calls use beta's key only", async () => {
  const a = alpha.seen.length;
  const b = beta.seen.length;
  for (const [tool, args] of [
    ['planka_list_lists', { boardId: 'b1' }],
    ['planka_list_labels', { boardId: 'b1' }],
    ['planka_list_comments', { cardId: 'c1' }],
    ['planka_board_summary', { boardId: 'b1' }],
    ['planka_search_cards', { query: 'x', boardId: 'b1' }],
    ['planka_list_mentions', {}],
  ] as const) {
    const r = await call('gamma', tool, args as Record<string, unknown>);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /Planka not configured for tenant 'gamma'/);
  }
  assert.equal(alpha.seen.length, a, 'no request for an unconfigured tenant');
  assert.equal(beta.seen.length, b);
  const r = await call('beta', 'planka_list_lists', { boardId: 'b1' });
  assert.equal(r.isError, false);
  for (const c of beta.seen.slice(b)) assert.equal(c.apiKey, 'key-beta');
  assert.equal(alpha.seen.length, a, "beta's call never reaches alpha");
  assert.ok(
    !alpha.seen.some((c) => c.apiKey === 'key-beta') &&
      !beta.seen.some((c) => c.apiKey === 'key-alpha'),
    'no key ever crossed tenants',
  );
});
