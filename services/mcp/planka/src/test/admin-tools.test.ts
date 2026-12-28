/**
 * Project, board, list, label and membership tools. Deletes are named and audited.
 * Credentials stay on the request header and never appear in a tool result.
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildMcpServer, DEFAULT_BOARD_EDITORS } from '../server.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka, FIXTURE } from './fake-planka.js';

let alpha: FakePlanka;
let resolver: TenantResolver;

before(async () => {
  alpha = await new FakePlanka('key-alpha').start();
  resolver = new TenantResolver(
    new Map([['alpha', { slug: 'alpha', apiUrl: alpha.apiUrl, apiKey: 'key-alpha' }]]),
  );
});
after(() => alpha.stop());

async function call(tool: string, args: Record<string, unknown> = {}, writes = true) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', resolver, writes) as any;
  const r = await mcp._registeredTools[tool].handler(args, {});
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

test('admin writes are refused with no upstream request when the kill switch is off', async () => {
  const tools: [string, Record<string, unknown>][] = [
    ['planka_create_project', { name: 'X' }],
    ['planka_create_board', { projectId: 'p1', name: 'X' }],
    ['planka_add_board_member', { boardId: 'b1', user: 'casey' }],
    ['planka_add_project_manager', { projectId: 'p1', user: 'casey' }],
    ['planka_delete_board', { boardId: 'b1' }],
    ['planka_delete_list', { listId: 'l1' }],
    ['planka_delete_label', { boardId: 'b1', labelId: 'lb1' }],
    ['planka_delete_project', { projectId: 'p1' }],
  ];
  const n = alpha.seen.length;
  for (const [tool, args] of tools) {
    const r = await call(tool, args, false);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /MCP_PLANKA_ALLOW_WRITES/, tool);
    assert.equal(r.text.includes('key-alpha'), false, tool);
  }
  assert.equal(alpha.seen.length, n);
});

test('planka_create_board adds main from the user list even when main is not a project manager', async () => {
  const fx = structuredClone(FIXTURE);
  fx.users.items.push({ id: 'u-main', username: 'main', name: 'main', email: null });
  fx.project.p1.included.users = [{ id: 'u-eng', username: 'engineering', name: 'engineering' }];
  fx.users.items.push({ id: 'u-eng', username: 'engineering', name: 'engineering', email: null });
  const local = await new FakePlanka('key-alpha', fx).start();
  try {
    const res = new TenantResolver(
      new Map([['alpha', { slug: 'alpha', apiUrl: local.apiUrl, apiKey: 'key-alpha' }]]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const mcp = buildMcpServer('alpha', res, true) as any;
    const r = await mcp._registeredTools.planka_create_board.handler(
      { projectId: 'p1', name: 'Diagram rendering for spokes' },
      {},
    );
    assert.equal(r.isError, undefined, r.content?.[0]?.text);
    const json = JSON.parse(r.content[0].text);
    assert.deepEqual(json.members.sort(), ['coding-agent', 'engineering', 'main']);
    assert.deepEqual(json.membersSkipped, ['reviewer']);
    const posts = local.seen.filter(
      (s) => s.method === 'POST' && /\/board-memberships$/.test(s.path),
    );
    assert.deepEqual(
      posts.map((s) => s.body).sort((a, b) => String(a.userId).localeCompare(String(b.userId))),
      [
        { userId: 'u-eng', role: 'editor' },
        { userId: 'u-main', role: 'editor' },
        { userId: 'u2', role: 'editor' },
      ],
    );
    assert.ok(local.seen.every((s) => s.apiKey === 'key-alpha' && s.authorization === undefined));
    assert.equal(r.content[0].text.includes('key-alpha'), false);
  } finally {
    local.stop();
  }
});

test('board membership add, role change and remove; email is refused before a write', async () => {
  const n = alpha.seen.length;
  const mail = await call('planka_add_board_member', {
    boardId: 'b2',
    user: 'casey@example.test',
    role: 'editor',
  });
  assert.equal(mail.isError, true);
  assert.equal(alpha.seen.length, n);
  const added = await call('planka_add_board_member', {
    boardId: 'b2',
    user: 'casey',
    role: 'editor',
  });
  assert.equal(added.isError, false, added.text);
  assert.equal(added.json.userId, 'u3');
  assert.equal(added.json.role, 'editor');
  const again = await call('planka_add_board_member', {
    boardId: 'b2',
    user: 'Casey',
    role: 'editor',
  });
  assert.equal(again.json.alreadyMember, true);
  assert.ok(
    !alpha.seen.slice(-2).some((s) => s.method === 'POST' && /board-memberships$/.test(s.path)),
  );
  const viewer = await call('planka_add_board_member', {
    boardId: 'b2',
    user: 'casey',
    role: 'viewer',
  });
  assert.equal(viewer.json.updated, true);
  assert.equal(viewer.json.role, 'viewer');
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const patch = alpha.seen
    .filter((s) => s.method === 'PATCH' && /^\/board-memberships\//.test(s.path))
    .at(-1)!;
  assert.deepEqual(patch.body, { role: 'viewer' });
  const listed = await call('planka_list_board_members', { boardId: 'b2' });
  assert.equal(
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    listed.json.members.some((m: any) => m.username === 'casey' && m.role === 'viewer'),
    true,
  );
  const removed = await call('planka_remove_board_member', { boardId: 'b2', user: 'casey' });
  assert.equal(removed.json.removed, true);
  assert.ok(
    alpha.seen.some(
      (s) => s.method === 'DELETE' && s.path === `/board-memberships/${removed.json.membershipId}`,
    ),
  );
});

test('project manager add and remove use the project-managers routes and audit the id, not the username value', async () => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    const added = await call('planka_add_project_manager', {
      project: 'Example project',
      user: 'coding-agent',
    });
    assert.equal(added.isError, false, added.text);
    assert.equal(added.json.role, 'manager');
    assert.equal(added.json.userId, 'u2');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = alpha.seen
      .filter((s) => s.method === 'POST' && /\/project-managers$/.test(s.path))
      .at(-1)!;
    assert.deepEqual(post.body, { userId: 'u2' });
    const dup = await call('planka_add_project_manager', { projectId: 'p1', user: 'coding-agent' });
    assert.equal(dup.json.alreadyManager, true);
    const removed = await call('planka_remove_project_manager', {
      projectId: 'p1',
      user: 'Coding Agent',
    });
    assert.equal(removed.json.removed, true);
    assert.ok(
      alpha.seen.some(
        (s) => s.method === 'DELETE' && s.path === `/project-managers/${removed.json.managerId}`,
      ),
    );
  } finally {
    console.log = orig;
  }
  const audits = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((row) => row?.type === 'mcp.mutation');
  const add = audits.find((row) => row.tool === 'planka_add_project_manager');
  assert.equal(add.tenant, 'alpha');
  assert.equal(add.server, 'planka');
  assert.deepEqual(add.fields, ['userId']);
  assert.equal(JSON.stringify(add).includes('coding-agent'), false);
  assert.equal(JSON.stringify(add).includes('key-alpha'), false);
});

test('list and label create, archive, update and delete (deletes are tier destructive)', async () => {
  const list = await call('planka_create_list', { boardId: 'b2', name: 'Parking' });
  assert.equal(list.isError, false, list.text);
  assert.equal(list.json.type, 'active');
  // planka_archive_list keeps main's (#782) behaviour: an empty list becomes closed and [ARCHIVED ...]-prefixed.
  const archived = await call('planka_archive_list', { listId: list.json.listId });
  assert.equal(archived.json.type, 'closed');
  assert.equal(archived.json.archived, true);
  const renamed = await call('planka_update_list', { listId: list.json.listId, name: 'Parked' });
  assert.equal(renamed.json.name, 'Parked');
  const badColor = await call('planka_create_label', {
    boardId: 'b2',
    name: 'nope',
    color: 'indian-red',
  });
  assert.equal(badColor.isError, true);
  const label = await call('planka_create_label', {
    boardId: 'b2',
    name: 'local',
    color: 'lagoon-blue',
  });
  assert.equal(label.isError, false, label.text);
  const recolored = await call('planka_update_label', {
    boardId: 'b2',
    labelId: label.json.labelId,
    name: 'local-2',
  });
  assert.equal(recolored.json.name, 'local-2');
  const wrongBoard = await call('planka_delete_label', {
    boardId: 'b1',
    labelId: label.json.labelId,
  });
  assert.equal(wrongBoard.isError, true);
  assert.match(wrongBoard.text, /not on board/);
  const deletedLabel = await call('planka_delete_label', {
    boardId: 'b2',
    labelId: label.json.labelId,
  });
  assert.equal(deletedLabel.json.deleted, true);
  const deletedList = await call('planka_delete_list', { listId: list.json.listId });
  assert.equal(deletedList.isError, false, deletedList.text);
  assert.ok(
    alpha.seen.some((s) => s.method === 'DELETE' && s.path === `/lists/${list.json.listId}`),
  );
  assert.ok(
    alpha.seen.some((s) => s.method === 'DELETE' && s.path === `/labels/${label.json.labelId}`),
  );
});

test('planka_delete_board removes the board; planka_delete_project refuses while boards remain and then deletes an empty project', async () => {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (line?: unknown) => {
    lines.push(String(line));
  };
  try {
    const project = await call('planka_create_project', { name: 'Temporary', type: 'shared' });
    assert.equal(project.isError, false, project.text);
    assert.equal(project.json.type, 'shared');
    const board = await call('planka_create_board', {
      projectId: project.json.projectId,
      name: 'Scratch',
    });
    assert.equal(board.isError, false, board.text);
    const blocked = await call('planka_delete_project', { projectId: project.json.projectId });
    assert.equal(blocked.isError, true);
    assert.match(blocked.text, /planka_delete_board/);
    assert.ok(
      !alpha.seen.some(
        (s) => s.method === 'DELETE' && s.path === `/projects/${project.json.projectId}`,
      ),
    );
    const gone = await call('planka_delete_board', { boardId: board.json.boardId });
    assert.equal(gone.json.deleted, true);
    const removed = await call('planka_delete_project', { projectId: project.json.projectId });
    assert.equal(removed.json.deleted, true);
    assert.ok(
      alpha.seen.some((s) => s.method === 'DELETE' && s.path === `/boards/${board.json.boardId}`),
    );
    assert.ok(
      alpha.seen.some(
        (s) => s.method === 'DELETE' && s.path === `/projects/${project.json.projectId}`,
      ),
    );
  } finally {
    console.log = orig;
  }
  const audits = lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter((row) => row?.type === 'mcp.mutation' && String(row.tool).startsWith('planka_delete_'));
  assert.ok(audits.some((row) => row.tool === 'planka_delete_board'));
  assert.ok(audits.some((row) => row.tool === 'planka_delete_project'));
  assert.equal(JSON.stringify(audits).includes('key-alpha'), false);
});

test('the default editor list is the hub triad plus coding-agent', () => {
  assert.deepEqual([...DEFAULT_BOARD_EDITORS], ['main', 'engineering', 'reviewer', 'coding-agent']);
});

test('planka_list_board_members succeeds from board.included.users even when GET /users returns 403 for a boardUser', async (t) => {
  const fx = structuredClone(FIXTURE);
  fx.boards.b1.included.boardMemberships = [
    { id: 'bm-1', boardId: 'b1', userId: 'u-ca', role: 'editor' },
    { id: 'bm-2', boardId: 'b1', userId: 'u-seat', role: 'editor' },
  ];
  fx.boards.b1.included.users = [
    { id: 'u-ca', username: 'coding_agent', name: 'coding-agent' },
    { id: 'u-seat', username: 'engineering', name: 'engineering' },
  ];
  const fake = new FakePlanka('key-boarduser', fx);
  const res = new TenantResolver(
    new Map([
      [
        'alpha',
        {
          slug: 'alpha',
          apiUrl: 'http://fake/api',
          apiKey: '',
          personaKeys: { ENGINEERING: 'key-boarduser' },
        },
      ],
    ]),
  );
  let usersCalls = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/users')) {
      usersCalls += 1;
      return new Response(JSON.stringify({ code: 'E_FORBIDDEN', message: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    return fake.fetch(input, init);
  });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', res, false, 'engineering') as any;
  const r = await mcp._registeredTools.planka_list_board_members.handler({ boardId: 'b1' }, {});
  assert.equal(r.isError, undefined, r.content?.[0]?.text);
  assert.equal(
    usersCalls,
    0,
    'GET /users is skipped when board.included.users covers every member',
  );
  assert.deepEqual(r.structuredContent?.members, [
    {
      membershipId: 'bm-1',
      userId: 'u-ca',
      username: 'coding_agent',
      name: 'coding-agent',
      role: 'editor',
    },
    {
      membershipId: 'bm-2',
      userId: 'u-seat',
      username: 'engineering',
      name: 'engineering',
      role: 'editor',
    },
  ]);

  // When board.included.users is empty and GET /users returns 403, fail closed (isError) rather than returning unresolved members.
  fx.boards.b1.included.users = [];
  const fakeEmpty = new FakePlanka('key-boarduser', fx);
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/users')) {
      return new Response(JSON.stringify({ code: 'E_FORBIDDEN', message: 'Forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      });
    }
    return fakeEmpty.fetch(input, init);
  });
  const rFail = await mcp._registeredTools.planka_list_board_members.handler({ boardId: 'b1' }, {});
  assert.equal(rFail.isError, true, 'empty included.users + 403 /users must fail closed');
});
