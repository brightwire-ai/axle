/**
 * The legacy Planka cookbooks' pitfall list (PRD 7.2 "port the legacy pitfall list as regression
 * tests"), twelve items, each pinned against the fake Planka that behaves like the live server did.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildMcpServer } from '../server.js';
import { FIXED_LABELS, PLANKA_COLORS } from '../template.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka, VALID_COLORS } from './fake-planka.js';

let alpha: FakePlanka;
let resolver: TenantResolver;
before(async () => {
  alpha = await new FakePlanka('key-alpha').start();
  resolver = new TenantResolver(
    new Map([['alpha', { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' }]]),
  );
});
after(() => alpha.stop());

async function call(tool: string, args: Record<string, unknown> = {}) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', resolver, true) as any;
  const r = await mcp._registeredTools[tool].handler(args, {});
  return { text: r.content?.[0]?.text ?? '', isError: r.isError === true };
}
const writes = () => alpha.seen.filter((s) => s.method !== 'GET');

test('P1 auth is the x-api-key header, never Authorization: Bearer', async () => {
  await call('planka_list_projects');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const s = alpha.seen[alpha.seen.length - 1]!;
  assert.equal(s.apiKey, 'key-alpha');
  assert.equal(s.authorization, undefined);
});

test('P2 label creation always sends position (missing position is a 400 on Planka)', async () => {
  await call('planka_add_label', { cardId: 'c3', label: 'retro' });
  const c = alpha.seen.filter((s) => s.method === 'POST' && /\/labels$/.test(s.path));
  assert.ok(c.length > 0);
  for (const s of c) assert.equal(typeof s.body.position, 'number');
});

test('P3 indian-red is not a Planka colour: the palette excludes it and the tool refuses it before any request', async () => {
  assert.ok(!(PLANKA_COLORS as readonly string[]).includes('indian-red'));
  assert.deepEqual(
    [...PLANKA_COLORS].sort(),
    [...VALID_COLORS].sort(),
    'server palette equals the live-verified palette',
  );
  const n = alpha.seen.length;
  const r = await call('planka_add_label', { cardId: 'c3', label: 'x', color: 'indian-red' });
  assert.equal(r.isError, true);
  assert.equal(alpha.seen.length, n);
});

test('P4 comments are written and read under /cards/:id/comments, never /comment-actions or /actions', async () => {
  await call('planka_create_comment', { cardId: 'c1', text: '## REPORT\nok' });
  await call('planka_list_comments', { cardId: 'c1' });
  assert.ok(alpha.seen.some((s) => s.method === 'POST' && s.path === '/cards/c1/comments'));
  assert.ok(alpha.seen.some((s) => s.method === 'GET' && s.path === '/cards/c1/comments'));
  assert.ok(!alpha.seen.some((s) => /comment-actions|\/actions$/.test(s.path)));
});

test('P5 card and board detail omit comment bodies: board_summary withComments reads /comments per card', async () => {
  const n = alpha.seen.length;
  await call('planka_board_summary', { boardId: 'b1', withComments: true });
  const gets = alpha.since(n).filter((s) => s.method === 'GET');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(gets[0]!.path, '/boards/b1');
  assert.ok(gets.slice(1).every((s) => /^\/cards\/[^/]+\/comments$/.test(s.path)));
  assert.ok(gets.length > 1);
});

test('P6 a board with only archive/trash lists breaks the comment UI: the template creates type active lists and cards land in an active list', async () => {
  const r = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'P6',
    kind: 'project',
  });
  assert.equal(r.isError, false, r.text);
  const lists = alpha.seen
    .filter((s) => s.method === 'POST' && /\/boards\/nb\d+\/lists$/.test(s.path))
    .slice(-7);
  for (const s of lists) assert.equal(s.body.type, 'active');
  const created = alpha.seen.filter(
    (s) => s.method === 'POST' && /^\/lists\/nl\d+\/cards$/.test(s.path),
  );
  assert.ok(created.length >= 5);
});

test('P7 project delete needs boards-first (422): archive never deletes; planka_delete_project refuses while boards remain', async () => {
  const before = writes().length;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const epic = alpha.fixture.boards.b1.included.cards.find((c: any) => c.id === 'c0');
  epic.description = epic.description.replace('"status": "executing"', '"status": "done"');
  await call('planka_archive_board', { boardId: 'b1' });
  assert.ok(writes().length > before);
  const n = alpha.seen.length;
  const refused = await call('planka_delete_project', { projectId: 'p1' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /planka_delete_board/);
  assert.ok(!alpha.since(n).some((s) => s.method === 'DELETE'));
  assert.ok(
    !alpha.seen
      .slice(0, n)
      .some((s) => s.method === 'DELETE' && /^\/(boards|projects)\//.test(s.path)),
    'archive never deletes a board or project',
  );
});

test('P8 a bad listId is a 400: move by name resolves the real id from board detail and refuses unknown names without a PATCH', async () => {
  const n = alpha.seen.length;
  const bad = await call('planka_move_card', { cardId: 'c3', listName: '0001' });
  assert.equal(bad.isError, true);
  assert.ok(!alpha.since(n).some((s) => s.method === 'PATCH'));
  const ok = await call('planka_move_card', { cardId: 'c3', listName: 'QA' });
  assert.equal(ok.isError, false, ok.text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const patch = alpha.since(n).find((s) => s.method === 'PATCH')!;
  assert.equal(patch.body.listId, 'l3');
});

test('P9 SSO users have null e-mail: people are matched by username or name, an e-mail is refused', async () => {
  const r = await call('planka_assign_member', { cardId: 'c3', user: 'coding-agent' });
  assert.equal(r.isError, false, r.text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const post = alpha.seen[alpha.seen.length - 1]!;
  assert.equal(post.body.userId, 'u2');
  const mail = await call('planka_assign_member', { cardId: 'c3', user: 'owner@example.test' });
  assert.equal(mail.isError, true);
});

test('P10 bulk inserts compute positions upfront in 65536 steps instead of re-reading after each insert', async () => {
  const n = alpha.seen.length;
  await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'P10',
    kind: 'workflow',
  });
  const reqs = alpha.since(n);
  const gets = reqs.filter((s) => s.method === 'GET');
  assert.ok(
    gets.length >= 1 && gets.length <= 2,
    'project read, plus one users read when a default editor is not on the project',
  );
  assert.ok(gets.every((s) => s.path === '/projects/p1' || s.path === '/users'));
  const firstPost = reqs.findIndex((s) => s.method === 'POST');
  assert.ok(
    firstPost > 0 && reqs.slice(firstPost).every((s) => s.method !== 'GET'),
    'positions are not recomputed by re-reading',
  );
  const lists = reqs
    .filter((s) => s.method === 'POST' && /\/lists$/.test(s.path))
    .map((s) => s.body.position);
  assert.deepEqual(
    lists,
    [1, 2, 3, 4, 5].map((i) => i * 65536),
  );
  const labels = reqs
    .filter((s) => s.method === 'POST' && /\/labels$/.test(s.path))
    .map((s) => s.body.position);
  assert.deepEqual(
    labels,
    labels.map((_, i) => (i + 1) * 65536),
  );
});

test('P11 POST /projects/:id/project-managers is E_FORBIDDEN for the API user: sharing goes through board-memberships', async () => {
  const n = alpha.seen.length;
  await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'P11',
    kind: 'workflow',
    members: ['casey'],
  });
  const reqs = alpha.since(n);
  assert.ok(!reqs.some((s) => /project-managers/.test(s.path)));
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const bm = reqs.find((s) => /\/board-memberships$/.test(s.path))!;
  assert.deepEqual(bm.body, { userId: 'u3', role: 'editor' });
});

test("P12 never mix instances or rotate keys: every request goes to the tenant's apiUrl and no tool touches /users/:id/api-key", async () => {
  for (const s of alpha.seen) assert.equal(s.apiKey, 'key-alpha');
  assert.ok(!alpha.seen.some((s) => /api-key$/.test(s.path)));
  const other = new TenantResolver(
    new Map([['alpha', { slug: 'alpha', apiUrl: 'http://127.0.0.1:9/api', apiKey: 'key-alpha' }]]),
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', other, true) as any;
  const n = alpha.seen.length;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const r = await mcp._registeredTools['planka_rename_board'].handler(
    { boardId: 'b1', name: 'x' },
    {},
  );
  assert.equal(r.isError, true, 'a different apiUrl never falls back to another instance');
  assert.equal(alpha.seen.length, n);
});

// Planka 2.1.1 server/api/models/Label.js COLORS: the server rejects any other label colour with 400
// E_MISSING_OR_INVALID_PARAMS (2026-09-25: "navajo-white" broke planka_create_board_from_template on the hub).
const PLANKA_2_1_1_COLORS = [
  'muddy-grey',
  'autumn-leafs',
  'morning-sky',
  'antique-blue',
  'egg-yellow',
  'desert-sand',
  'dark-granite',
  'fresh-salad',
  'lagoon-blue',
  'midnight-blue',
  'light-orange',
  'pumpkin-orange',
  'light-concrete',
  'sunny-grass',
  'navy-blue',
  'lilac-eyes',
  'apricot-red',
  'orange-peel',
  'silver-glint',
  'bright-moss',
  'deep-ocean',
  'summer-sky',
  'berry-red',
  'light-cocoa',
  'grey-stone',
  'tank-green',
  'coral-green',
  'sugar-plum',
  'pink-tulip',
  'shady-rust',
  'wet-rock',
  'wet-moss',
  'turquoise-sea',
  'lavender-fields',
  'piggy-red',
  'light-mud',
  'gun-metal',
  'modern-green',
  'french-coast',
  'sweet-lilac',
  'red-burgundy',
  'pirate-gold',
];

test('every palette and fixed-label colour is a Planka 2.1.1 label colour', () => {
  for (const c of PLANKA_COLORS)
    assert.ok(
      PLANKA_2_1_1_COLORS.includes(c),
      `palette colour ${c} is not accepted by Planka 2.1.1`,
    );
  for (const [name, c] of Object.entries(FIXED_LABELS))
    assert.ok(
      PLANKA_2_1_1_COLORS.includes(c),
      `label ${name} uses ${c}, not accepted by Planka 2.1.1`,
    );
});
