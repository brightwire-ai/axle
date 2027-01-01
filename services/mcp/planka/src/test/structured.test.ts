/**
 * Lossless read replies (2026-09-24 sweep blindness): every read tool returns the whole document as
 * MCP structuredContent, and its text is either complete JSON or visibly marked as cut. Before this,
 * `clip()` cut planka_list_projects at 12,000 characters of pretty JSON; a Planka 2.1 tenant with a
 * dozen projects answers ~60,000, so the Control API sweep parsed a JSON prefix, fell back to a
 * string and saw no projects (sweep.run boards:0 on every run).
 */

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buildMcpServer, createApp, jsonText } from '../server.js';
import { projectsView } from '../summary.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka, FIXTURE } from './fake-planka.js';

const TS = '2026-09-24T16:45:46.294Z';
let seq = 9000000000000001001n;
const id = () => String(seq++);

/** A `GET /projects` answer shaped like Planka 2.1.1's for a tenant user with `n` projects. */
function bigProjects(n: number, boardsPer = 3) {
  const items = Array.from({ length: n }, (_, i) => ({
    id: id(),
    createdAt: TS,
    updatedAt: TS,
    name: `Department project number ${i + 1} with a long legacy name`,
    description: null,
    backgroundType: 'gradient',
    backgroundGradient: 'ocean-dive',
    isHidden: false,
    ownerProjectManagerId: null,
    backgroundImageId: null,
    isFavorite: false,
  }));
  const boards = items.flatMap((p) =>
    Array.from({ length: boardsPer }, (_, j) => ({
      id: id(),
      createdAt: TS,
      updatedAt: TS,
      position: 65536 * (j + 1),
      name: `${p.name} board ${j + 1}`,
      defaultView: 'kanban',
      defaultCardType: 'project',
      limitCardTypesToDefaultOne: false,
      alwaysDisplayCardCreator: false,
      displayCardAges: false,
      expandTaskListsByDefault: false,
      projectId: p.id,
    })),
  );
  const users = Array.from({ length: 10 }, (_, i) => ({
    id: id(),
    createdAt: TS,
    updatedAt: TS,
    email: `persona${i}@example.test`,
    role: 'projectOwner',
    name: `Persona ${i}`,
    username: `persona_${i}`,
    phone: null,
    organization: null,
    language: 'en-US',
    subscribeToOwnCards: false,
    subscribeToCardWhenCommenting: true,
    turnOffRecentCardHighlighting: false,
    enableFavoritesByDefault: false,
    defaultEditorMode: 'wysiwyg',
    defaultHomeView: 'groupedProjects',
    defaultProjectsOrder: 'byDefault',
    isSsoUser: false,
    isDeactivated: false,
    avatar: null,
    gravatarUrl: null,
  }));
  const projectManagers = items.flatMap((p) =>
    users
      .slice(0, 3)
      .map((u) => ({ id: id(), createdAt: TS, updatedAt: TS, projectId: p.id, userId: u.id })),
  );
  const boardMemberships = boards.map((b) => ({
    id: id(),
    createdAt: TS,
    updatedAt: TS,
    role: 'editor',
    canComment: null,
    projectId: b.projectId,
    boardId: b.id,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    userId: users[0]!.id,
  }));
  return {
    items,
    included: {
      projectManagers,
      baseCustomFieldGroups: [],
      boards,
      boardMemberships,
      customFields: [],
      notificationServices: [],
      users,
      backgroundImages: [],
    },
  };
}

const big = bigProjects(15);
const fixture = { ...structuredClone(FIXTURE), projects: big };
const planka = new FakePlanka('key-alpha', fixture);
let resolver: TenantResolver;

before(async () => {
  await planka.start();
  resolver = new TenantResolver(
    new Map([['alpha', { slug: 'alpha', apiUrl: planka.apiUrl, apiKey: 'key-alpha' }]]),
  );
});
after(() => planka.stop());

async function call(tool: string, args: Record<string, unknown> = {}) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer('alpha', resolver, false) as any;
  return mcp._registeredTools[tool].handler(args, {});
}

test('the raw Planka 2.1 answer for 15 projects is far over the old 12,000-character clip (the failure it caused)', () => {
  const pretty = JSON.stringify(big, null, 2);
  assert.ok(pretty.length > 40000, `pretty length ${pretty.length}`);
  assert.throws(() => JSON.parse(pretty.slice(0, 12000)), 'the old clip() output is not JSON');
});

test('jsonText: pretty when it fits, compact when only that fits, otherwise visibly marked as cut', () => {
  const small = { a: 1, b: [1, 2, 3] };
  assert.equal(jsonText(small), JSON.stringify(small, null, 2));
  const mid = { rows: Array.from({ length: 200 }, (_, i) => ({ i, name: `row ${i}` })) };
  const pretty = JSON.stringify(mid, null, 2).length;
  const compact = JSON.stringify(mid).length;
  const max = Math.floor((pretty + compact) / 2);
  assert.deepEqual(JSON.parse(jsonText(mid, max)), mid);
  const cut = jsonText(mid, 500);
  assert.ok(cut.length <= 500, `length ${cut.length}`);
  assert.match(cut, /\[truncated: \d+ chars over the 500-char text limit/);
  assert.throws(() => JSON.parse(cut));
});

test('planka_list_projects: every project and board in structuredContent, complete JSON text, no user settings', async () => {
  const r = await call('planka_list_projects');
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  const sc = r.structuredContent;
  assert.equal(sc.items.length, 15);
  assert.equal(sc.included.boards.length, 45);
  assert.equal(sc.included.projectManagers.length, 45);
  assert.deepEqual(Object.keys(sc.included).sort(), ['boards', 'projectManagers', 'users']);
  assert.deepEqual(Object.keys(sc.included.users[0]).sort(), ['id', 'name', 'username']);
  for (const b of sc.included.boards)
    assert.ok(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      sc.items.some((p: any) => p.id === b.projectId),
      `board ${b.id} has its project`,
    );
  const text = r.content[0].text;
  assert.ok(text.length <= 40000, `text length ${text.length}`);
  assert.deepEqual(JSON.parse(text), sc, 'the text is the same document, complete');
});

test('projectsView: keeps the fields the sweep and personas use, tolerates a partial document', () => {
  const v = projectsView({
    items: [{ id: 1, name: 'P', isHidden: true, ownerProjectManagerId: 7 }, null],
    included: {
      boards: [
        { id: 2, projectId: 1, name: 'B', position: 2 },
        { id: 3, projectId: 1, name: 'A', position: 1 },
      ],
    },
  });
  assert.deepEqual(v.items, [
    {
      id: '1',
      name: 'P',
      description: null,
      isHidden: true,
      isFavorite: false,
      ownerProjectManagerId: '7',
      createdAt: null,
      updatedAt: null,
    },
  ]);
  assert.deepEqual(
    v.included.boards.map((b) => b.id),
    ['3', '2'],
  );
  assert.deepEqual(projectsView(null), {
    items: [],
    included: { boards: [], projectManagers: [], users: [] },
  });
});

test('planka_board_summary over its text limit: the text says so, structuredContent still has every card', async () => {
  const board = structuredClone(fixture.boards.b1);
  const cards = board.included.cards;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const tpl = cards.find((c: any) => c.id !== undefined);
  for (let i = 0; i < 400; i++)
    cards.push({
      ...tpl,
      id: `x${i}`,
      name: `Work card ${i} with a reasonably long descriptive name for the summary`,
      description: null,
    });
  planka.fixture.boards.bx = board;
  const r = await call('planka_board_summary', { boardId: 'bx' });
  assert.notEqual(r.isError, true, r.content?.[0]?.text);
  assert.ok(r.structuredContent.cards.length >= 400, `cards ${r.structuredContent.cards.length}`);
  assert.ok(r.structuredContent.epic, 'the EPIC survives');
  const text = r.content[0].text;
  assert.ok(text.length <= 60000);
  assert.match(text, /\[truncated: /);
});

test('structuredContent survives the Streamable HTTP transport (what the governed gateway relays)', async () => {
  const { app } = createApp({
    MCP_TENANT_SLUGS: 'alpha',
    PLANKA__ALPHA__URL: planka.apiUrl,
    PLANKA__ALPHA__KEY: 'key-alpha',
  } as NodeJS.ProcessEnv);
  const srv = app.listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const port = (srv.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': 'alpha',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'planka_list_projects', arguments: {} },
      }),
    });
    assert.equal(res.status, 200);
    let body = (await res.text()).trim();
    if (!body.startsWith('{'))
      body =
        body
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .pop() ?? '';
    const rpc = JSON.parse(body);
    assert.equal(rpc.result.structuredContent.items.length, 15);
    assert.equal(rpc.result.structuredContent.included.boards.length, 45);
  } finally {
    srv.close();
  }
});
