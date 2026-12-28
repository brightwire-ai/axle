import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildMcpServer, SEAT_TOOLS } from '../server.js';
import { TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
const calls: [string, any][] = [
  ['planka_create_card', { listId: 'l1', name: 'Finding' }],
  ['planka_move_card', { cardId: 'c3', listId: 'l2' }],
  ['planka_create_comment', { cardId: 'c3', text: 'Finding' }],
];
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
function setup(t: any) {
  const seatKey = randomUUID(),
    tenantKey = randomUUID(),
    packKey = randomUUID();
  const fake = new FakePlanka([seatKey, tenantKey, packKey]);
  const f = fake.fixture;
  f.me = { item: { id: 'u-seat' } };
  f.boards.b1.included.boardMemberships = [{ boardId: 'b1', userId: 'u-seat', role: 'editor' }];
  f.boards.b2.included.lists = [
    { id: 'foreign-list', boardId: 'b2', type: 'active', name: 'Other' },
  ];
  f.cards.foreign = { item: { id: 'foreign', boardId: 'b2' } };
  f.comments.foreign = { items: [] };
  const resolver = new TenantResolver(
    new Map([
      [
        'alpha',
        {
          slug: 'alpha',
          apiUrl: 'http://fake/api',
          apiKey: tenantKey,
          seatKeys: { MARKETING: seatKey },
          personaKeys: { OWNER: packKey },
        },
      ],
      ['beta', { slug: 'beta', apiUrl: 'http://fake/api', apiKey: randomUUID() }],
    ]),
  );
  t.mock.method(globalThis, 'fetch', fake.fetch);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const audits: any[] = [];
  t.mock.method(console, 'log', (line: string) => audits.push(JSON.parse(line)));
  const call = async (
    tool: string,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    a: any,
    persona: string | null = 'marketing',
    slug = 'alpha',
  ) => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const mcp = buildMcpServer(slug, resolver, true, persona) as any;
    return mcp._registeredTools[tool].handler(a, {});
  };
  return { fake, f, call, audits, seatKey };
}
test('seat surface adds only create card', () => {
  assert.deepEqual(
    [...SEAT_TOOLS].sort(),
    ['planka_status', 'planka_get_card', 'planka_list_lists', ...calls.map((c) => c[0])].sort(),
  );
});
for (const [tool, args] of calls) {
  test(`${tool}: own board allowed and audited as persona`, async (t) => {
    const { fake, call, audits, seatKey } = setup(t);
    const r = await call(tool, args);
    assert.ok(!r.isError, JSON.stringify(r));
    assert.equal(audits.length, 1);
    assert.equal(audits[0].persona, 'marketing');
    assert.equal(audits[0].tool, tool);
    assert.ok(fake.seen.every((r) => r.apiKey === seatKey));
    assert.equal(fake.seen.filter((r) => r.method !== 'GET').length, 1);
  });
  for (const memberships of [undefined, [], [{ boardId: 'b1', userId: 'other', role: 'editor' }]]) {
    test(`${tool}: denied membership ${JSON.stringify(memberships)}`, async (t) => {
      const { f, fake, call, audits } = setup(t);
      f.boards.b1.included.boardMemberships = memberships;
      const r = await call(tool, args);
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /No data was modified/);
      assert.match(r.content[0].text, new RegExp(tool));
      assert.deepEqual(
        fake.seen.filter((r) => r.method !== 'GET'),
        [],
      );
      assert.deepEqual(audits, []);
    });
  }
}
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
const denials: [string, number, any, ((f: any) => void)?][] = [
  ['foreign comment', 2, { cardId: 'foreign', text: 'x' }],
  ['foreign create', 0, { listId: 'foreign-list', name: 'x' }],
  [
    'cross-board even with both memberships',
    1,
    { cardId: 'c3', listId: 'foreign-list' },
    (f) => {
      f.boards.b2.included.boardMemberships = [{ boardId: 'b2', userId: 'u-seat', role: 'editor' }];
    },
  ],
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ...['closed', 'archive', 'trash'].map((type): [string, number, any, (f: any) => void] => [
    type,
    1,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    calls[1]![1],
    (f) => {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      f.boards.b1.included.lists.find((l: any) => l.id === 'l2').type = type;
    },
  ]),
  [
    'missing board',
    2,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    calls[2]![1],
    (f) => {
      delete f.cards.c3.item.boardId;
    },
  ],
  [
    'forged board',
    2,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    calls[2]![1],
    (f) => {
      f.cards.c3.item.boardId = 'forged';
    },
  ],
  [
    'list missing board',
    0,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    calls[0]![1],
    (f) => {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      delete f.boards.b1.included.lists.find((l: any) => l.id === 'l1').boardId;
    },
  ],
  [
    'missing identity',
    2,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    calls[2]![1],
    (f) => {
      delete f.me;
    },
  ],
  ['missing list', 0, { name: 'x' }],
  ['forged list', 0, { listId: 'forged', name: 'x' }],
  ['missing card', 2, { text: 'x' }],
  ['forged card', 2, { cardId: 'forged', text: 'x' }],
  ['missing move target', 1, { cardId: 'c3' }],
  ['forged move target', 1, { cardId: 'c3', listId: 'forged' }],
  ['unknown list name', 1, { cardId: 'c3', listName: 'forged' }],
];
for (const [name, index, args, modify] of denials)
  test(`no mutation or audit: ${name}`, async (t) => {
    const { f, fake, call, audits, seatKey } = setup(t);
    modify?.(f);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tool = calls[index]![0];
    const r = await call(tool, args);
    assert.equal(r.isError, true, JSON.stringify(r));
    assert.match(r.content[0].text, /No data was modified/);
    assert.match(r.content[0].text, new RegExp(tool));
    assert.ok(!r.content[0].text.includes(seatKey));
    assert.deepEqual(
      fake.seen.filter((r) => r.method !== 'GET'),
      [],
    );
    assert.deepEqual(audits, []);
  });
test('move by active list name', async (t) => {
  const { call } = setup(t);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.ok(!(await call(calls[1]![0], { cardId: 'c3', listName: 'In Progress' })).isError);
});
test('another tenant never resolves seat key', async (t) => {
  const { fake, call } = setup(t);
  for (const [tool, args] of calls)
    assert.equal((await call(tool, args, 'marketing', 'beta')).isError, true);
  assert.deepEqual(fake.seen, []);
});
for (const persona of [null, 'owner'])
  test(`non-seat writes unchanged: ${persona}`, async (t) => {
    const { f, fake, call } = setup(t);
    delete f.me;
    delete f.boards.b1.included.boardMemberships;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    f.boards.b1.included.lists.find((l: any) => l.id === 'l2').type = 'closed';
    for (const [tool, args] of calls) assert.ok(!(await call(tool, args, persona)).isError);
    assert.equal(fake.seen.filter((r) => r.method !== 'GET').length, 3);
    assert.ok(!fake.seen.some((r) => r.path === '/users/me'));
  });
test('dependency-steward seat allows scoped Planka board reads while denying destructive/admin tools and keeping generic seats unchanged (#2412)', async (t) => {
  const { call, f, fake, seatKey } = setup(t);
  f.projects = { items: [{ id: 'p1', name: 'Ops' }], included: { boards: [{ id: 'b1' }] } };
  f.boards.b1.included.cards = [];
  const resolver = new TenantResolver(
    new Map([
      [
        'alpha',
        {
          slug: 'alpha',
          apiUrl: 'http://fake/api',
          apiKey: randomUUID(),
          seatKeys: { MARKETING: seatKey, DEPENDENCY_STEWARD: seatKey },
        },
      ],
    ]),
  );
  const { buildMcpServer: build } = await import('../server.js');
  type MockMcp = {
    _registeredTools: Record<
      string,
      { handler: (a: unknown, extra: unknown) => Promise<{ isError?: boolean }> }
    >;
  };
  const stewardMcp = build('alpha', resolver, true, 'dependency-steward') as unknown as MockMcp;
  const marketingMcp = build('alpha', resolver, true, 'marketing') as unknown as MockMcp;
  const stewardHandler = stewardMcp._registeredTools.planka_list_cards?.handler;
  const marketingHandler = marketingMcp._registeredTools.planka_list_cards?.handler;
  assert.ok(stewardHandler && marketingHandler);
  const listRes = await stewardHandler({ boardId: 'b1' }, {});
  assert.ok(!listRes.isError, JSON.stringify(listRes));
  assert.ok(fake.seen.every((r) => r.apiKey === seatKey));
  const denied = await marketingHandler({ boardId: 'b1' }, {});
  assert.equal(denied.isError, true);
  for (const forbidden of [
    'planka_delete_card',
    'planka_archive_board',
    'planka_add_board_member',
  ]) {
    const h = stewardMcp._registeredTools[forbidden]?.handler;
    assert.ok(h, forbidden);
    const res = await h({ cardId: 'c3', boardId: 'b1', user: 'someone', role: 'editor' }, {});
    assert.equal(res.isError, true, `dependency-steward must be denied ${forbidden}`);
  }
  assert.deepEqual(
    fake.seen.filter((r) => r.method !== 'GET'),
    [],
  );
  void call;
});
