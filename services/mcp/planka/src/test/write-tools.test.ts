/**
 * Write tools (plan C12): labels, due date, assignee, checklist, move_card by list name,
 * create_board_from_template, rename_board, archive_board. One test per tool, the write gate
 * (MCP_PLANKA_ALLOW_WRITES) for every one of them, the board template compared field by field
 * with board-conventions (lists in order, fixed labels with identical colours), and archive_board
 * refusing while the EPIC is not `done`.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { hubRunnerTimeoutSeconds } from '../plan-cards.js';
import { buildMcpServer, TOOL_NAMES } from '../server.js';
import {
  FIXED_LABELS,
  LEGACY_FIXED_LABELS,
  PLANKA_COLORS,
  PROJECT_LISTS,
  resolveMoveTargetList,
  WORKFLOW_LISTS,
} from '../template.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka, FIXTURE } from './fake-planka.js';

// board-conventions (agent-packs spoke-base/skills/board-conventions/SKILL.md, sections 1 and 2),
// copied verbatim so a drift in either place fails here.
const CONVENTIONS_PROJECT_LISTS = [
  'Backlog',
  'In Progress',
  'QA',
  'Question',
  'Blockers',
  'Admin Review',
  'Done',
];
const CONVENTIONS_WORKFLOW_LISTS = ['Backlog', 'This Week', 'In Progress', 'Review', 'Published'];
const CONVENTIONS_LABELS = [
  'epic',
  'planning',
  'lane:persona',
  'lane:coder',
  'tier:budget',
  'tier:premium',
  'artifact:doc',
  'artifact:deck',
  'artifact:page',
  'artifact:dashboard',
  'artifact:dataset',
  'artifact:code',
  'risk:R0',
  'risk:R1',
  'risk:R2',
  'needs-admin',
  'over-estimate',
  'stalled',
  'residual',
  'retro',
];

let alpha: FakePlanka;
let beta: FakePlanka;
let gamma: FakePlanka; // two projects share one name
let resolver: TenantResolver;

before(async () => {
  alpha = await new FakePlanka('key-alpha').start();
  beta = await new FakePlanka('key-beta').start();
  const dup = structuredClone(FIXTURE);
  dup.projects.items.push({
    id: 'p9',
    name: 'Example project',
    createdAt: '2026-09-02T09:00:00.000Z',
  });
  dup.project.p9 = { item: dup.projects.items[1], included: { boards: [], users: [] } };
  gamma = await new FakePlanka('key-gamma', dup).start();
  resolver = new TenantResolver(
    new Map([
      ['alpha', { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' }],
      ['beta', { slug: 'beta', apiUrl: beta.apiUrl, apiKey: 'key-beta' }],
      ['gamma', { slug: 'gamma', apiUrl: gamma.apiUrl, apiKey: 'key-gamma' }],
    ]),
  );
});
after(() => {
  alpha.stop();
  beta.stop();
  gamma.stop();
});

async function call(
  tool: string,
  args: Record<string, unknown> = {},
  opts: { slug?: string; writes?: boolean } = {},
) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer(opts.slug ?? 'alpha', resolver, opts.writes ?? true) as any;
  const reg = mcp._registeredTools?.[tool];
  assert.ok(reg, `tool ${tool} is registered`);
  const r = await reg.handler(args, {});
  const text: string = r.content?.[0]?.text ?? '';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let json: any = null;
  try {
    json = JSON.parse(text.slice(text.indexOf('{')));
  } catch {
    /* prose */
  }
  return { text, isError: r.isError === true, json };
}

const WRITE_TOOLS: [string, Record<string, unknown>][] = [
  ['planka_add_label', { cardId: 'c3', label: 'risk:R0' }],
  ['planka_remove_label', { cardId: 'c1', label: 'coder' }],
  ['planka_set_due_date', { cardId: 'c3', dueDate: '2026-10-01T17:00:00.000Z' }],
  ['planka_assign_member', { cardId: 'c3', user: 'coding-agent' }],
  ['planka_add_checklist_item', { cardId: 'c3', name: 'renders' }],
  ['planka_set_checklist_item', { taskId: 't1', isCompleted: true }],
  ['planka_move_card', { cardId: 'c3', listName: 'In Progress' }],
  ['planka_create_board_from_template', { projectId: 'p1', name: 'T', kind: 'project' }],
  ['planka_rename_board', { boardId: 'b2', name: 'Content (workflow)' }],
  ['planka_create_project', { name: 'Side project' }],
  ['planka_update_project', { projectId: 'p1', description: 'kept' }],
  ['planka_create_board', { projectId: 'p1', name: 'Empty' }],
  ['planka_create_list', { boardId: 'b2', name: 'Later' }],
  ['planka_update_list', { listId: 'm1', name: 'Inbox' }],
  ['planka_archive_list', { listId: 'l5' }],
  ['planka_create_label', { boardId: 'b2', name: 'local', color: 'lagoon-blue' }],
  ['planka_add_board_member', { boardId: 'b2', user: 'casey', role: 'viewer' }],
  ['planka_remove_board_member', { boardId: 'b2', user: 'casey' }],
  ['planka_add_project_manager', { projectId: 'p1', user: 'coding-agent' }],
  ['planka_remove_project_manager', { projectId: 'p1', user: 'coding-agent' }],
  ['deploy_seed_board', { customer: 'Acme', profile: 'azure-customer', projectId: 'p1' }],
  ['planka_archive_board', { boardId: 'b1' }],
  ['planka_delete_list', { listId: 'l99' }],
  ['planka_delete_board', { boardId: 'b2' }],
  ['planka_delete_project', { projectId: 'p1' }],
];

const ISOLATION_SKIP = new Set([
  'planka_archive_board',
  'planka_delete_card',
  'planka_delete_list',
  'planka_delete_label',
  'planka_delete_board',
  'planka_delete_project',
]);

test('every write tool is registered and denied, with zero upstream requests, when writes are off', async () => {
  for (const [tool] of WRITE_TOOLS)
    assert.ok((TOOL_NAMES as readonly string[]).includes(tool), tool);
  const n = alpha.seen.length;
  for (const [tool, args] of WRITE_TOOLS) {
    const r = await call(tool, args, { writes: false });
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /MCP_PLANKA_ALLOW_WRITES/, tool);
  }
  assert.equal(alpha.seen.length, n, 'no request while writes are off');
});

test('planka_add_label attaches a fixed label by name, creating it with the template colour and a position when the board lacks it', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_add_label', { cardId: 'c3', label: 'risk:R0' });
  assert.equal(r.isError, false, r.text);
  const posts = alpha.since(n).filter((s) => s.method === 'POST');
  const created = posts.find((s) => s.path === '/boards/b1/labels');
  assert.ok(created, "label created on the card's board");
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(created!.body.name, 'risk:R0');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(created!.body.color, FIXED_LABELS['risk:R0']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(typeof created!.body.position, 'number');
  const attached = posts.find((s) => s.path === '/cards/c3/card-labels');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(attached!.body.labelId, r.json.labelId);
  // Second call: the label exists now, so no second create.
  const n2 = alpha.seen.length;
  const r2 = await call('planka_add_label', { cardId: 'c0', label: 'risk:R0' });
  assert.equal(r2.isError, false, r2.text);
  assert.ok(!alpha.since(n2).some((s) => s.path === '/boards/b1/labels'), 'existing label reused');
  assert.equal(r2.json.labelId, r.json.labelId);
});

test('planka_add_label with a tenant-local label needs a valid colour; an invalid colour is refused before any request', async () => {
  const n = alpha.seen.length;
  const bad = await call('planka_add_label', {
    cardId: 'c3',
    label: 'my-label',
    color: 'indian-red',
  });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /indian-red/);
  assert.equal(alpha.seen.length, n, 'no request for an invalid colour');
  const none = await call('planka_add_label', { cardId: 'c3', label: 'my-label' });
  assert.equal(none.isError, true);
  assert.match(none.text, /colou?r/i);
  assert.ok(
    alpha.since(n).every((s) => s.method === 'GET'),
    'a missing colour is refused after the board read, before any write',
  );
  const ok = await call('planka_add_label', {
    cardId: 'c3',
    label: 'my-label',
    color: 'lagoon-blue',
  });
  assert.equal(ok.isError, false, ok.text);
});

test('planka_remove_label detaches by name with the literal labelId: prefix route', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_remove_label', { cardId: 'c1', label: 'coder' });
  assert.equal(r.isError, false, r.text);
  const del = alpha.since(n).find((s) => s.method === 'DELETE');
  assert.equal(del?.path, '/cards/c1/card-labels/labelId:lb1');
  const missing = await call('planka_remove_label', { cardId: 'c1', label: 'not-there' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /not-there/);
});

test('planka_set_due_date sets, completes and clears; a malformed date is refused before any request', async () => {
  const n = alpha.seen.length;
  const bad = await call('planka_set_due_date', { cardId: 'c3', dueDate: 'next friday' });
  assert.equal(bad.isError, true);
  assert.equal(alpha.seen.length, n);
  const r = await call('planka_set_due_date', { cardId: 'c3', dueDate: '2026-10-01T17:00:00Z' });
  assert.equal(r.isError, false, r.text);
  const patch = alpha.since(n).find((s) => s.method === 'PATCH' && s.path === '/cards/c3');
  assert.equal(patch?.body.dueDate, '2026-10-01T17:00:00.000Z');
  const done = await call('planka_set_due_date', { cardId: 'c3', isDueCompleted: true });
  assert.equal(done.isError, false, done.text);
  const cleared = await call('planka_set_due_date', { cardId: 'c3', dueDate: null });
  assert.equal(cleared.isError, false, cleared.text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const last = alpha.seen[alpha.seen.length - 1]!;
  assert.equal(last.body.dueDate, null);
});

test('planka_assign_member resolves the user by username or name (never e-mail) and adds or removes the membership', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_assign_member', { cardId: 'c3', user: 'Coding Agent' });
  assert.equal(r.isError, false, r.text);
  const post = alpha
    .since(n)
    .find((s) => s.method === 'POST' && s.path === '/cards/c3/card-memberships');
  assert.equal(post?.body.userId, 'u2', 'SSO user with null e-mail resolved by name');
  const r2 = await call('planka_assign_member', { cardId: 'c3', user: 'casey', remove: true });
  assert.equal(r2.isError, false, r2.text);
  assert.ok(
    alpha.seen.some(
      (s) => s.method === 'DELETE' && s.path === '/cards/c3/card-memberships/userId:u3',
    ),
  );
  const n3 = alpha.seen.length;
  const byMail = await call('planka_assign_member', { cardId: 'c3', user: 'owner@example.test' });
  assert.equal(byMail.isError, true, 'e-mail lookup is refused');
  assert.ok(!alpha.since(n3).some((s) => s.method !== 'GET'), 'no write for an unresolved user');
});

test('planka_add_checklist_item appends to the named checklist (creating it when absent) with computed positions', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_add_checklist_item', { cardId: 'c1', name: 'tests green' });
  assert.equal(r.isError, false, r.text);
  const posts = alpha.since(n).filter((s) => s.method === 'POST');
  assert.ok(
    !posts.some((s) => s.path === '/cards/c1/task-lists'),
    'existing Acceptance checklist reused',
  );
  assert.equal(posts[0]?.path, '/task-lists/tl1/tasks');
  assert.equal(posts[0]?.body.position, 131072, 'position after the existing task');
  const n2 = alpha.seen.length;
  const r2 = await call('planka_add_checklist_item', {
    cardId: 'c2',
    name: 'chart renders',
    checklist: 'Acceptance',
  });
  assert.equal(r2.isError, false, r2.text);
  const p2 = alpha.since(n2).filter((s) => s.method === 'POST');
  assert.equal(p2[0]?.path, '/cards/c2/task-lists');
  assert.equal(p2[0]?.body.name, 'Acceptance');
  assert.equal(p2[0]?.body.position, 65536);
  assert.match(p2[1]?.path ?? '', /^\/task-lists\/.+\/tasks$/);
  assert.equal(p2[1]?.body.position, 65536);
});

test('planka_set_checklist_item ticks by task id or by card + item name', async () => {
  const r = await call('planka_set_checklist_item', { taskId: 't1', isCompleted: true });
  assert.equal(r.isError, false, r.text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.deepEqual(alpha.seen[alpha.seen.length - 1]!.body, { isCompleted: true });
  const r2 = await call('planka_set_checklist_item', {
    cardId: 'c1',
    name: 'schema validates',
    isCompleted: false,
  });
  assert.equal(r2.isError, false, r2.text);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(alpha.seen[alpha.seen.length - 1]!.path, '/tasks/t1');
  const miss = await call('planka_set_checklist_item', {
    cardId: 'c1',
    name: 'nope',
    isCompleted: true,
  });
  assert.equal(miss.isError, true);
});

test('planka_move_card by list name resolves the real list id from the board; unknown names fail with the list of names and no PATCH', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_move_card', { cardId: 'c3', listName: 'in progress' });
  assert.equal(r.isError, false, r.text);
  const patch = alpha.since(n).find((s) => s.method === 'PATCH' && s.path === '/cards/c3');
  assert.equal(patch?.body.listId, 'l2', 'case-insensitive name -> real id');
  const n2 = alpha.seen.length;
  const bad = await call('planka_move_card', { cardId: 'c3', listName: 'Doing' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Backlog.*In Progress.*Done/s);
  assert.ok(
    !alpha.since(n2).some((s) => s.method === 'PATCH'),
    'no PATCH for an unknown list name',
  );
  const byId = await call('planka_move_card', { cardId: 'c3', listId: 'l1' });
  assert.equal(byId.isError, false, byId.text);
  const neither = await call('planka_move_card', { cardId: 'c3' });
  assert.equal(neither.isError, true);
});

test('planka_create_board_from_template kind project: seven active lists in order, the fixed labels with the template colours, EPIC + P1-P4 in Backlog', async () => {
  assert.deepEqual(
    PROJECT_LISTS,
    CONVENTIONS_PROJECT_LISTS,
    'template lists match board-conventions section 1',
  );
  assert.deepEqual(WORKFLOW_LISTS, CONVENTIONS_WORKFLOW_LISTS);
  assert.deepEqual(
    Object.keys(FIXED_LABELS),
    CONVENTIONS_LABELS,
    'template labels match board-conventions section 2',
  );
  for (const [name, color] of Object.entries(FIXED_LABELS))
    assert.ok(PLANKA_COLORS.includes(color), `${name}: ${color} is a Planka colour`);
  const n = alpha.seen.length;
  const r = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'Finance runway dashboard',
    kind: 'project',
    epic: {
      archetype: 'dashboard',
      risk_class: 'R1',
      owner: 'owner-persona',
      reviewer: 'reviewer-persona',
      human: 'casey',
      origin: 'thread:finance:8f3a',
      estimate_usd: 40,
    },
  });
  assert.equal(r.isError, false, r.text);
  const boardId = r.json.boardId;
  const board = alpha.fixture.boards[boardId];
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.lists.map((l: any) => l.name),
    CONVENTIONS_PROJECT_LISTS,
  );
  assert.ok(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.lists.every((l: any) => l.type === 'active'),
    'all lists active (no archive-only board)',
  );
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.lists.map((l: any) => l.position),
    CONVENTIONS_PROJECT_LISTS.map((_, i) => (i + 1) * 65536),
    'positions computed upfront',
  );
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.labels.map((l: any) => [l.name, l.color]),
    Object.entries(FIXED_LABELS),
    'labels: names and colours identical to the template',
  );
  const cards = board.included.cards;
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    cards.map((c: any) => c.name),
    [
      'EPIC — Finance runway dashboard',
      'P1 — Intake',
      'P2 — PRD',
      'P3 — Implementation plan',
      'P4 — Cards from plan',
    ],
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const backlog = board.included.lists.find((l: any) => l.name === 'Backlog').id;
  assert.ok(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    cards.every((c: any) => c.listId === backlog),
    'EPIC and planning cards start in Backlog',
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const state = JSON.parse(/```json\n([\s\S]*?)```/.exec(cards[0].description)![1]!);
  assert.equal(state.card, 'EPIC');
  assert.equal(state.status, 'intake');
  assert.equal(state.owner, 'owner-persona');
  assert.equal(state.cap_usd, 60, 'cap defaults to 1.5 x estimate');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const epicLabel = board.included.labels.find((l: any) => l.name === 'epic').id;
  assert.ok(
    board.included.cardLabels.some(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (cl: any) => cl.cardId === cards[0].id && cl.labelId === epicLabel,
    ),
    'EPIC carries label epic',
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const planning = board.included.labels.find((l: any) => l.name === 'planning').id;
  for (const c of cards.slice(1))
    assert.ok(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      board.included.cardLabels.some((cl: any) => cl.cardId === c.id && cl.labelId === planning),
      `${c.name} carries label planning`,
    );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const p4 = cards.find((c: any) => c.name.startsWith('P4'));
  for (const heading of ['## BRIEF', '## SCOPE', '## VERIFY', '## BUDGET'])
    assert.match(p4.description, new RegExp(heading));
  assert.match(p4.description, new RegExp(`timeout_seconds: ${hubRunnerTimeoutSeconds()}`));
  assert.match(p4.description, /agent: owner-persona/);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    r.json.lists.map((l: any) => l.name),
    CONVENTIONS_PROJECT_LISTS,
  );
  assert.equal(Object.keys(r.json.labels).length, CONVENTIONS_LABELS.length);
  const reqs = alpha.since(n);
  assert.ok(!reqs.some((s) => /project-managers/.test(s.path)), 'never touches project-managers');
  const firstPost = reqs.findIndex((s) => s.method === 'POST');
  const before = reqs.slice(0, firstPost).filter((s) => s.method === 'GET');
  assert.ok(
    before.length >= 1 && before.length <= 2,
    'project read, plus /users when a default editor is not a project manager',
  );
  assert.ok(before.every((s) => s.path === '/projects/p1' || s.path === '/users'));
  assert.equal(
    reqs.slice(firstPost).filter((s) => s.method === 'GET').length,
    0,
    'positions are not re-read between inserts',
  );
});

test('planka_create_board_from_template kind workflow: five lists and the Cadence card; members are added as board editors', async () => {
  const r = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'Content',
    kind: 'workflow',
    cadence: { owner: 'owner-persona', weekly_capacity: 3 },
    members: ['Coding Agent'],
  });
  assert.equal(r.isError, false, r.text);
  const board = alpha.fixture.boards[r.json.boardId];
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.lists.map((l: any) => l.name),
    CONVENTIONS_WORKFLOW_LISTS,
  );
  assert.equal(board.included.cards.length, 1);
  assert.match(board.included.cards[0].name, /^Cadence/);
  assert.match(board.included.cards[0].description, /weekly_capacity/);
  assert.deepEqual(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    board.included.boardMemberships.map((m: any) => [m.userId, m.role]),
    [['u2', 'editor']],
  );
  const bad = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'X',
    kind: 'kanban',
  });
  assert.equal(bad.isError, true);
});

test('planka_create_board_from_template by project name: resolved among the visible projects; zero, several, both or neither refused before any write', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_create_board_from_template', {
    project: 'Example project',
    name: 'Brand refresh',
    kind: 'workflow',
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(r.json.projectId, 'p1', 'exact name resolves to its project id');
  assert.equal(alpha.fixture.boards[r.json.boardId].item.projectId, 'p1');
  const post = alpha
    .since(n)
    .find((s) => s.method === 'POST' && /^\/projects\/[^/]+\/boards$/.test(s.path));
  assert.equal(post?.path, '/projects/p1/boards');
  const n2 = alpha.seen.length;
  const none = await call('planka_create_board_from_template', {
    project: 'example project',
    name: 'X',
    kind: 'project',
  });
  assert.equal(none.isError, true);
  assert.match(
    none.text,
    /No project named 'example project' is visible to you \(visible: 'Example project'\)/,
  );
  const both = await call('planka_create_board_from_template', {
    projectId: 'p1',
    project: 'Example project',
    name: 'X',
    kind: 'project',
  });
  assert.equal(both.isError, true);
  assert.match(both.text, /exactly one of projectId and project/);
  const neither = await call('planka_create_board_from_template', { name: 'X', kind: 'project' });
  assert.equal(neither.isError, true);
  assert.match(neither.text, /exactly one of projectId and project/);
  assert.ok(!alpha.since(n2).some((s) => s.method !== 'GET'), 'no write for a refused call');
  const g = gamma.seen.length;
  const many = await call(
    'planka_create_board_from_template',
    { project: 'Example project', name: 'X', kind: 'project' },
    { slug: 'gamma' },
  );
  assert.equal(many.isError, true);
  assert.match(
    many.text,
    /2 projects are named 'Example project' \(ids p1, p9\): pass projectId instead/,
  );
  assert.ok(!gamma.since(g).some((s) => s.method !== 'GET'), 'no write for an ambiguous name');
});

test('planka_rename_board patches the name only', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_rename_board', { boardId: 'b2', name: 'Content (workflow)' });
  assert.equal(r.isError, false, r.text);
  const patch = alpha.since(n).find((s) => s.method === 'PATCH');
  assert.equal(patch?.path, '/boards/b2');
  assert.deepEqual(patch?.body, { name: 'Content (workflow)' });
});

test('planka_archive_board refuses while the EPIC is not done, then renames with the [ARCHIVED date] prefix and never deletes', async () => {
  const n = alpha.seen.length;
  const refused = await call('planka_archive_board', { boardId: 'b1' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /status.*executing/);
  assert.ok(!alpha.since(n).some((s) => s.method !== 'GET'), 'refusal makes no write');
  // Flip the EPIC to done and archive.
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const epic = alpha.fixture.boards.b1.included.cards.find((c: any) => c.id === 'c0');
  epic.description = epic.description.replace('"status": "executing"', '"status": "done"');
  const n2 = alpha.seen.length;
  const r = await call('planka_archive_board', { boardId: 'b1' });
  assert.equal(r.isError, false, r.text);
  const writes = alpha.since(n2).filter((s) => s.method !== 'GET');
  assert.equal(writes.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.method, 'PATCH');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.path, '/boards/b1');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(writes[0]!.body.name, /^\[ARCHIVED \d{4}-\d{2}-\d{2}\] Runway dashboard$/);
  assert.ok(
    !alpha.seen.some((s) => s.method === 'DELETE' && /^\/(boards|projects)\//.test(s.path)),
    'archive never deletes a board or project',
  );
  const again = await call('planka_archive_board', { boardId: 'b1' });
  assert.equal(again.isError, false);
  assert.match(again.text, /alreadyArchived/);
  const noEpic = await call('planka_archive_board', { boardId: 'b2' });
  assert.equal(
    noEpic.isError,
    true,
    'a board without an EPIC state block cannot be archived by the tool',
  );
});

test('planka_create_list appends an active list after the last list unless a position is given', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_create_list', { boardId: 'b2', name: 'Later' });
  assert.equal(r.isError, false, r.text);
  const post = alpha.since(n).find((s) => s.method === 'POST');
  assert.equal(post?.path, '/boards/b2/lists');
  assert.deepEqual(post?.body, { name: 'Later', type: 'active', position: 327680 + 65536 });
  assert.equal(r.json.listId, alpha.fixture.boards.b2.included.lists.at(-1).id);
  const n2 = alpha.seen.length;
  const placed = await call('planka_create_list', { boardId: 'b2', name: 'Inbox', position: 1000 });
  assert.equal(placed.isError, false, placed.text);
  assert.equal(alpha.since(n2).find((s) => s.method === 'POST')?.body.position, 1000);
});

test('planka_update_list renames and repositions with name/position only (never boardId); nothing to change, unknown and system lists make no PATCH', async () => {
  const n = alpha.seen.length;
  const r = await call('planka_update_list', {
    listId: 'm4',
    name: 'Waiting on Casey',
    position: 1,
  });
  assert.equal(r.isError, false, r.text);
  const patch = alpha.since(n).find((s) => s.method === 'PATCH');
  assert.equal(patch?.path, '/lists/m4');
  assert.deepEqual(patch?.body, { name: 'Waiting on Casey', position: 1 });
  assert.equal(r.json.previousName, 'Review');
  assert.equal(r.json.boardId, 'b2');
  const n2 = alpha.seen.length;
  const empty = await call('planka_update_list', { listId: 'm4' });
  assert.equal(empty.isError, true);
  assert.equal(alpha.seen.length, n2, 'no request when there is nothing to update');
  const missing = await call('planka_update_list', { listId: 'nope', name: 'x' });
  assert.equal(missing.isError, true);
  const system = await call('planka_update_list', { listId: 'l99', name: 'x' });
  assert.equal(system.isError, true, "the board's archive list is not editable");
  assert.ok(
    !alpha.since(n2).some((s) => s.method !== 'GET'),
    'no write for an unknown or system list',
  );
});

test('planka_archive_list refuses a list that holds cards, then closes an empty list, prefixes [ARCHIVED date], moves it last and never deletes', async () => {
  const n = alpha.seen.length;
  const refused = await call('planka_archive_list', { listId: 'l2' });
  assert.equal(refused.isError, true);
  assert.match(refused.text, /still holds 2 card/);
  assert.ok(!alpha.since(n).some((s) => s.method !== 'GET'), 'refusal makes no write');
  const n2 = alpha.seen.length;
  const r = await call('planka_archive_list', { listId: 'l5' });
  assert.equal(r.isError, false, r.text);
  const writes = alpha.since(n2).filter((s) => s.method !== 'GET');
  assert.equal(writes.length, 1);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.method, 'PATCH');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.path, '/lists/l5');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.deepEqual(Object.keys(writes[0]!.body).sort(), ['name', 'position', 'type']);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.match(writes[0]!.body.name, /^\[ARCHIVED \d{4}-\d{2}-\d{2}\] Blockers$/);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.body.type, 'closed');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(writes[0]!.body.position, 458752 + 65536, 'after the last finite list (Done)');
  const again = await call('planka_archive_list', { listId: 'l5' });
  assert.equal(again.isError, false);
  assert.match(again.text, /alreadyArchived/);
  assert.ok(
    !alpha.seen.some((s) => s.method === 'DELETE' && /^\/lists\//.test(s.path)),
    'archive never deletes a list',
  );
});

test('isolation: every write tool as beta reaches beta only; alpha sees nothing', async () => {
  const a = alpha.seen.length;
  const b = beta.seen.length;
  for (const [tool, args] of WRITE_TOOLS.filter(([t]) => !ISOLATION_SKIP.has(t))) {
    const r = await call(tool, args, { slug: 'beta' });
    assert.equal(r.isError, false, `${tool}: ${r.text}`);
  }
  assert.equal(alpha.seen.length, a);
  for (const s of beta.since(b)) assert.equal(s.apiKey, 'key-beta');
});

// Default board editors (Casey 2026-10-06: engineering and reviewer on every new board) and the
// already-member 409 that aborted the member loop on the hub Governance policy board.
test('planka_create_board_from_template: default editors engineering and reviewer are added when the instance has them; an already-present member (409) is reported, not fatal', async () => {
  const fx = structuredClone(FIXTURE);
  const triad = [
    { id: 'u-eng', username: 'engineering', name: 'engineering' },
    { id: 'u-rev', username: 'reviewer', name: 'reviewer' },
  ];
  fx.users.items.push(...triad);
  fx.project.p1.included.users = [...(fx.project.p1.included.users ?? []), ...triad]; // project managers, visible on the project read
  fx.creatorUserId = 'u3'; // the API user (casey) is a member of the board it creates
  const delta = await new FakePlanka('key-delta', fx).start();
  try {
    const res = new TenantResolver(
      new Map([['delta', { slug: 'delta', apiUrl: delta.apiUrl, apiKey: 'key-delta' }]]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const mcp = buildMcpServer('delta', res, true) as any;
    const n = delta.seen.length;
    // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
    const r = await mcp._registeredTools['planka_create_board_from_template'].handler(
      { projectId: 'p1', name: 'Triad', kind: 'project', members: ['casey'] },
      {},
    );
    assert.ok(!r.isError, r.content?.[0]?.text);
    const json = JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('{')));
    assert.deepEqual(json.members.sort(), ['casey', 'coding-agent', 'engineering', 'reviewer']);
    assert.deepEqual(json.membersAlreadyPresent, ['casey'], "the creator's 409 is reported");
    assert.deepEqual(json.membersSkipped, ['main'], 'main is not a user on this fixture');
    const posts = delta
      .since(n)
      .filter((s) => /\/board-memberships$/.test(s.path))
      .map((s) => s.body.userId)
      .sort();
    assert.deepEqual(
      posts,
      ['u-eng', 'u-rev', 'u2', 'u3'],
      'every member is attempted; the 409 did not stop the loop',
    );
    const board = delta.fixture.boards[json.boardId];
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.deepEqual(board.included.boardMemberships.map((m: any) => m.userId).sort(), [
      'u-eng',
      'u-rev',
      'u2',
      'u3',
    ]);
    assert.ok(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      board.included.boardMemberships.every((m: any) => m.role === 'editor'),
      'editors, never managers',
    );
  } finally {
    delta.stop();
  }
});

test('planka_create_board_from_template: a default editor with no user on the instance is skipped and listed; an explicit unknown member is still refused', async () => {
  const r = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'No triad here',
    kind: 'workflow',
  });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(
    r.json.members,
    ['coding-agent'],
    'the fixture user is seated; the triad is not',
  );
  assert.deepEqual(r.json.membersSkipped, ['main', 'engineering', 'reviewer']);
  const bad = await call('planka_create_board_from_template', {
    projectId: 'p1',
    name: 'Nope',
    kind: 'workflow',
    members: ['nobody'],
  });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /No Planka user named 'nobody'/);
});

test('planka_create_board_from_template: MCP_PLANKA_DEFAULT_BOARD_EDITORS overrides the triad and an empty value means none', async () => {
  const { defaultBoardEditors, DEFAULT_BOARD_EDITORS } = await import('../server.js');
  assert.deepEqual([...DEFAULT_BOARD_EDITORS], ['main', 'engineering', 'reviewer', 'coding-agent']);
  assert.deepEqual(
    [...defaultBoardEditors({})],
    ['main', 'engineering', 'reviewer', 'coding-agent'],
  );
  assert.deepEqual(
    [...defaultBoardEditors({ MCP_PLANKA_DEFAULT_BOARD_EDITORS: ' main , ops ' })],
    ['main', 'ops'],
  );
  assert.deepEqual([...defaultBoardEditors({ MCP_PLANKA_DEFAULT_BOARD_EDITORS: '' })], []);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', resolver, true, null, null, []) as any;
  // biome-ignore lint/complexity/useLiteralKeys: computed key syntax is existing
  const r = await mcp._registeredTools['planka_create_board_from_template'].handler(
    { projectId: 'p1', name: 'No defaults', kind: 'workflow' },
    {},
  );
  const json = JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf('{')));
  assert.deepEqual(json.membersSkipped, []);
});

test('resolveMoveTargetList and planka_move_card fall back on single-review-list boards and refuse ambiguous mixed boards', async () => {
  assert.equal(LEGACY_FIXED_LABELS['needs-human'], 'pumpkin-orange');
  assert.equal(FIXED_LABELS['needs-admin'], 'pumpkin-orange');

  const legacyOnly = [
    { id: 'l1', name: 'Backlog' },
    { id: 'l-hr', name: 'Human Review' },
  ];
  assert.deepEqual(resolveMoveTargetList(legacyOnly, 'Admin Review'), {
    list: { id: 'l-hr', name: 'Human Review' },
  });

  const canonicalOnly = [
    { id: 'l1', name: 'Backlog' },
    { id: 'l-ar', name: 'Admin Review' },
  ];
  assert.deepEqual(resolveMoveTargetList(canonicalOnly, 'Human Review'), {
    list: { id: 'l-ar', name: 'Admin Review' },
  });

  const mixed = [
    { id: 'l-hr', name: 'Human Review' },
    { id: 'l-ar', name: 'Admin Review' },
  ];
  assert.deepEqual(resolveMoveTargetList(mixed, 'Admin Review'), {
    list: { id: 'l-ar', name: 'Admin Review' },
  });
  assert.deepEqual(resolveMoveTargetList(mixed, 'Human Review'), {
    list: { id: 'l-hr', name: 'Human Review' },
  });
  const duplicateLegacy = [
    { id: 'l-hr-1', name: 'Human Review' },
    { id: 'l-hr-2', name: 'human review' },
  ];
  const amb = resolveMoveTargetList(duplicateLegacy, 'Admin Review');
  assert.equal('error' in amb && amb.error, 'ambiguous');

  // Legacy needs-human label still resolves its template colour through planka_add_label
  const addLegacy = await call('planka_add_label', { cardId: 'c3', label: 'needs-human' });
  assert.equal(addLegacy.isError, false, addLegacy.text);
  const addCanonical = await call('planka_add_label', { cardId: 'c3', label: 'needs-admin' });
  assert.equal(addCanonical.isError, false, addCanonical.text);
});
