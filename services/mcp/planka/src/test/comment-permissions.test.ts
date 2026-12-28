/**
 * Comment permission and 404/403 diagnosis tests (issue #2670):
 * - When a caller can read a board/card but lacks comment/write permission, upstream Planka
 *   HTTP 404 E_NOT_FOUND ("Card not found") or 403 must be translated into a clear, actionable
 *   denial distinguishing missing permission from a genuinely deleted/missing card.
 * - Runtime specialist seats enforce board role fail-closed in seatWriteScope (editor, or
 *   viewer with canComment: true for comments only).
 * - Genuinely deleted/missing cards (404 on both POST and GET) remain clearly reported as missing.
 * - Authorized writers still succeed with zero extra preflight calls on non-seat happy paths.
 * - Keys and email-like usernames never leak in error text.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { buildMcpServer } from '../server.js';
import { humanPlankaKeyId, TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

interface TestSetup {
  fake: FakePlanka;
  // biome-ignore lint/suspicious/noExplicitAny: test mutates fake fixture directly
  f: any;
  // biome-ignore lint/suspicious/noExplicitAny: audit log records are parsed JSON objects
  audits: any[];
  tenantKey: string;
  humanKey: string;
  personaKey: string;
  seatKey: string;
  humanEmail: string;
  call: (
    tool: string,
    args: Record<string, unknown>,
    opts?: {
      persona?: string | null;
      human?: { subject: string; email: string } | null;
      directHuman?: boolean;
    },
  ) => Promise<{ text: string; isError: boolean }>;
  setCommentPostOverride: (
    fn: ((path: string) => { status: number; body: Record<string, unknown> } | null) | null,
  ) => void;
}

// biome-ignore lint/suspicious/noExplicitAny: node:test context mock API
function setup(t: any): TestSetup {
  const tenantKey = `tenant-${randomUUID()}`;
  const humanKey = `human-${randomUUID()}`;
  const personaKey = `persona-${randomUUID()}`;
  const seatKey = `seat-${randomUUID()}`;
  const humanEmail = 'reviewer@example.test';
  const humanId = humanPlankaKeyId(humanEmail);

  const fake = new FakePlanka([tenantKey, humanKey, personaKey, seatKey]);
  const f = fake.fixture;
  f.me = { item: { id: 'u-reviewer', username: 'reviewer-user' } };
  f.boards.b1.included.boardMemberships = [];

  let commentPostOverride:
    | ((path: string) => { status: number; body: Record<string, unknown> } | null)
    | null = null;

  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace(/^\/api/, '');
    if (method === 'POST' && commentPostOverride) {
      const override = commentPostOverride(path);
      if (override) {
        const headers = new Headers(init?.headers);
        fake.seen.push({
          method,
          path,
          apiKey: headers.get('x-api-key') ?? undefined,
          authorization: headers.get('authorization') ?? undefined,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify(override.body), {
          status: override.status,
          headers: { 'content-type': 'application/json' },
        });
      }
    }
    return fake.fetch(input, init);
  });

  // biome-ignore lint/suspicious/noExplicitAny: audit log records are parsed JSON objects
  const audits: any[] = [];
  t.mock.method(console, 'log', (line: string) => {
    try {
      audits.push(JSON.parse(line));
    } catch {
      /* ignore non-JSON test output */
    }
  });

  const resolver = new TenantResolver(
    new Map([
      [
        'alpha',
        {
          slug: 'alpha',
          apiUrl: 'http://fake/api',
          apiKey: tenantKey,
          humanKeys: { [humanId]: humanKey },
          personaKeys: { REVIEWER: personaKey },
          seatKeys: { MARKETING: seatKey },
        },
      ],
    ]),
  );

  const call: TestSetup['call'] = async (tool, args, opts = {}) => {
    const persona = opts.persona === undefined ? null : opts.persona;
    const human = opts.human === undefined ? null : opts.human;
    const directHuman = opts.directHuman ?? Boolean(human && !persona);
    const mcp = buildMcpServer('alpha', resolver, true, persona, human, undefined, {
      actorKind: human ? 'human' : 'autonomous',
      directHuman,
      // biome-ignore lint/suspicious/noExplicitAny: test invokes registered tool handlers directly
    }) as any;
    const r = await mcp._registeredTools[tool].handler(args, {});
    return { text: String(r.content?.[0]?.text ?? ''), isError: r.isError === true };
  };

  return {
    fake,
    f,
    audits,
    tenantKey,
    humanKey,
    personaKey,
    seatKey,
    humanEmail,
    call,
    setCommentPostOverride: (fn) => {
      commentPostOverride = fn;
    },
  };
}

test('non-member hub admin: reads succeed, 404 comment write reports missing board membership instead of deleted card', async (t) => {
  const { fake, f, audits, humanKey, tenantKey, humanEmail, call, setCommentPostOverride } =
    setup(t);
  const human = { subject: 'sub-reviewer', email: humanEmail };
  f.boards.b1.included.boardMemberships = [
    { id: 'bm-other', boardId: 'b1', userId: 'u-other', role: 'editor' },
  ];

  const listCards = await call('planka_list_cards', { boardId: 'b1' }, { human });
  assert.equal(listCards.isError, false, listCards.text);
  const getCard = await call('planka_get_card', { cardId: 'c1' }, { human });
  assert.equal(getCard.isError, false, getCard.text);
  const listComments = await call('planka_list_comments', { cardId: 'c1' }, { human });
  assert.equal(listComments.isError, false, listComments.text);

  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? { status: 404, body: { code: 'E_NOT_FOUND', message: 'Card not found' } }
      : null,
  );

  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: '## REVIEW\nLooks good' },
    { human },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /c1/);
  assert.match(res.text, /b1/);
  assert.match(res.text, /is readable/);
  assert.match(res.text, /not a member of board b1/);
  assert.match(res.text, /reviewer-user/);
  assert.match(res.text, /No data was modified/);
  assert.ok(!res.text.includes(humanKey));
  assert.ok(!res.text.includes(tenantKey));

  // Read/write identity parity: every request used the human's key, never the tenant key.
  assert.ok(fake.seen.length > 0);
  assert.ok(fake.seen.every((s) => s.apiKey === humanKey));
  assert.ok(!fake.seen.some((s) => s.path.includes('board-memberships')));
  assert.deepEqual(audits, []);
});

for (const upstream of [
  { status: 404, body: { code: 'E_NOT_FOUND', message: 'Card not found' } },
  { status: 403, body: { code: 'E_FORBIDDEN', message: 'Not enough rights' } },
]) {
  test(`viewer without comment permission (upstream HTTP ${upstream.status}) reports role clearly`, async (t) => {
    const { fake, f, audits, personaKey, call, setCommentPostOverride } = setup(t);
    f.boards.b1.included.boardMemberships = [
      { id: 'bm-1', boardId: 'b1', userId: 'u-reviewer', role: 'viewer' },
    ];
    setCommentPostOverride((path) => (path === '/cards/c1/comments' ? upstream : null));

    const res = await call(
      'planka_create_comment',
      { cardId: 'c1', text: '## REVIEW\nNote' },
      { persona: 'reviewer' },
    );
    assert.equal(res.isError, true);
    assert.match(res.text, /exists on board b1 and is readable/);
    assert.match(res.text, /board role 'viewer' without comment permission/);
    assert.match(res.text, new RegExp(`HTTP ${upstream.status}`));
    assert.match(res.text, /No data was modified/);
    assert.ok(!res.text.includes(personaKey));
    assert.ok(fake.seen.every((s) => s.apiKey === personaKey));
    assert.ok(!fake.seen.some((s) => s.path.includes('board-memberships')));
    assert.deepEqual(audits, []);
  });
}

test('seat viewer without comment permission is refused before any mutation', async (t) => {
  const { fake, f, audits, seatKey, call } = setup(t);
  f.me = { item: { id: 'u-seat', username: 'seat-marketing' } };
  for (const membership of [
    { id: 'bm-v1', boardId: 'b1', userId: 'u-seat', role: 'viewer' },
    { id: 'bm-v2', boardId: 'b1', userId: 'u-seat', role: 'viewer', canComment: false },
  ]) {
    f.boards.b1.included.boardMemberships = [membership];
    const start = fake.seen.length;
    for (const [tool, args] of [
      ['planka_create_comment', { cardId: 'c3', text: 'hi' }],
      ['planka_create_card', { listId: 'l1', name: 'card' }],
      ['planka_move_card', { cardId: 'c3', listId: 'l2' }],
    ] as const) {
      const res = await call(tool, args, { persona: 'marketing' });
      assert.equal(res.isError, true, tool);
      assert.match(res.text, /board role 'viewer'/);
      assert.match(res.text, /No data was modified/);
      assert.ok(!res.text.includes(seatKey));
    }
    assert.deepEqual(
      fake.since(start).filter((s) => s.method !== 'GET'),
      [],
    );
  }
  assert.deepEqual(audits, []);
});

test('seat viewer with canComment: true may comment but cannot create or move cards', async (t) => {
  const { fake, f, audits, seatKey, call } = setup(t);
  f.me = { item: { id: 'u-seat', username: 'seat-marketing' } };
  f.boards.b1.included.boardMemberships = [
    { id: 'bm-vc', boardId: 'b1', userId: 'u-seat', role: 'viewer', canComment: true },
  ];

  const commentRes = await call(
    'planka_create_comment',
    { cardId: 'c3', text: '## REVIEW\nComment allowed' },
    { persona: 'marketing' },
  );
  assert.equal(commentRes.isError, false, commentRes.text);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].tool, 'planka_create_comment');

  const start = fake.seen.length;
  for (const [tool, args] of [
    ['planka_create_card', { listId: 'l1', name: 'card' }],
    ['planka_move_card', { cardId: 'c3', listId: 'l2' }],
  ] as const) {
    const res = await call(tool, args, { persona: 'marketing' });
    assert.equal(res.isError, true, tool);
    assert.match(res.text, /editor role required/);
    assert.match(res.text, /No data was modified/);
  }
  assert.deepEqual(
    fake.since(start).filter((s) => s.method !== 'GET'),
    [],
  );
  assert.ok(fake.seen.every((s) => s.apiKey === seatKey));
  assert.equal(audits.length, 1);
});

for (const role of [null, '', 'guest']) {
  test(`seat malformed/unknown role (${JSON.stringify(role)}) fails closed`, async (t) => {
    const { fake, f, audits, call } = setup(t);
    f.me = { item: { id: 'u-seat', username: 'seat-marketing' } };
    f.boards.b1.included.boardMemberships = [
      { id: 'bm-bad', boardId: 'b1', userId: 'u-seat', role },
    ];
    const res = await call(
      'planka_create_comment',
      { cardId: 'c3', text: 'should fail closed' },
      { persona: 'marketing' },
    );
    assert.equal(res.isError, true);
    assert.match(res.text, /without comment permission/);
    assert.match(res.text, /No data was modified/);
    assert.deepEqual(
      fake.seen.filter((s) => s.method !== 'GET'),
      [],
    );
    assert.deepEqual(audits, []);
  });
}

test('seat omitted role (missing property or undefined) fails closed', async (t) => {
  const { fake, f, audits, call } = setup(t);
  f.me = { item: { id: 'u-seat', username: 'seat-marketing' } };
  for (const membership of [
    { id: 'bm-omitted', boardId: 'b1', userId: 'u-seat' },
    { id: 'bm-undefined', boardId: 'b1', userId: 'u-seat', role: undefined },
  ]) {
    f.boards.b1.included.boardMemberships = [membership];
    const start = fake.seen.length;
    for (const [tool, args] of [
      ['planka_create_comment', { cardId: 'c3', text: 'should fail closed' }],
      ['planka_create_card', { listId: 'l1', name: 'card' }],
      ['planka_move_card', { cardId: 'c3', listId: 'l2' }],
    ] as const) {
      const res = await call(tool, args, { persona: 'marketing' });
      assert.equal(res.isError, true, tool);
      assert.match(res.text, /board role 'unknown'/);
      assert.match(res.text, /No data was modified/);
    }
    assert.deepEqual(
      fake.since(start).filter((s) => s.method !== 'GET'),
      [],
    );
  }
  assert.deepEqual(audits, []);
});

test('non-seat 404 comment write diagnosis treats omitted role as unknown and fails closed', async (t) => {
  const { f, audits, call, setCommentPostOverride } = setup(t);
  f.boards.b1.included.boardMemberships = [
    { id: 'bm-omitted', boardId: 'b1', userId: 'u-reviewer' },
  ];
  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? { status: 404, body: { code: 'E_NOT_FOUND', message: 'Card not found' } }
      : null,
  );
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: 'hello' },
    { persona: 'reviewer' },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /board role 'unknown' without comment permission/);
  assert.doesNotMatch(res.text, /despite board role 'editor'/);
  assert.match(res.text, /No data was modified/);
  assert.deepEqual(audits, []);
});

test('genuinely missing/deleted card returns card-not-found error (404 on POST and GET)', async (t) => {
  const { audits, call } = setup(t);
  const res = await call(
    'planka_create_comment',
    { cardId: 'deleted-card', text: 'hello' },
    { persona: 'reviewer' },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /Card deleted-card not found or not readable by this caller/);
  assert.match(res.text, /HTTP 404/);
  assert.doesNotMatch(res.text, /is readable/);
  assert.doesNotMatch(res.text, /board role/);
  assert.deepEqual(audits, []);
});

test('readable card 404 fallback when /users/me or boardMemberships is unavailable', async (t) => {
  const { f, call, setCommentPostOverride } = setup(t);
  delete f.me;
  delete f.boards.b1.included.boardMemberships;
  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? { status: 404, body: { code: 'E_NOT_FOUND', message: 'Card not found' } }
      : null,
  );
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: 'hello' },
    { persona: 'reviewer' },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /exists on board b1 and is readable \(not deleted\)/);
  assert.match(res.text, /board membership could not be verified/);
  assert.match(res.text, /No data was modified/);
});

test('readable card 404 fallback when caller has editor role still distinguishes from deleted card', async (t) => {
  const { f, call, setCommentPostOverride } = setup(t);
  f.boards.b1.included.boardMemberships = [
    { id: 'bm-ed', boardId: 'b1', userId: 'u-reviewer', role: 'editor' },
  ];
  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? { status: 404, body: { code: 'E_NOT_FOUND', message: 'Card not found' } }
      : null,
  );
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: 'hello' },
    { persona: 'reviewer' },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /exists on board b1 and is readable \(not deleted\)/);
  assert.match(res.text, /despite board role 'editor'/);
  assert.match(res.text, /No data was modified/);
});

test('authorized non-seat writer succeeds in one POST without diagnostic reads', async (t) => {
  const { fake, audits, humanKey, humanEmail, call } = setup(t);
  const human = { subject: 'sub-reviewer', email: humanEmail };
  const start = fake.seen.length;
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: '## REVIEW\nApproved' },
    { human },
  );
  assert.equal(res.isError, false, res.text);
  const reqs = fake.since(start);
  assert.equal(reqs.length, 1);
  assert.equal(reqs[0]?.method, 'POST');
  assert.equal(reqs[0]?.path, '/cards/c1/comments');
  assert.equal(reqs[0]?.apiKey, humanKey);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].tool, 'planka_create_comment');
});

test('authorized seat editor succeeds and audits', async (t) => {
  const { fake, f, audits, seatKey, call } = setup(t);
  f.me = { item: { id: 'u-seat', username: 'seat-marketing' } };
  f.boards.b1.included.boardMemberships = [
    { id: 'bm-ed', boardId: 'b1', userId: 'u-seat', role: 'editor' },
  ];
  const res = await call(
    'planka_create_comment',
    { cardId: 'c3', text: '## REPORT\nDone' },
    { persona: 'marketing' },
  );
  assert.equal(res.isError, false, res.text);
  assert.ok(fake.seen.every((s) => s.apiKey === seatKey));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].persona, 'marketing');
});

test('non-404/403 upstream error skips diagnostic GET probes', async (t) => {
  const { fake, call, setCommentPostOverride } = setup(t);
  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? { status: 400, body: { code: 'E_INVALID', message: 'text is required' } }
      : null,
  );
  const start = fake.seen.length;
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: '' },
    { persona: 'reviewer' },
  );
  assert.equal(res.isError, true);
  assert.match(res.text, /Planka HTTP 400/);
  assert.equal(fake.since(start).length, 1);
});

test('diagnostic error never leaks email-like username or API key', async (t) => {
  const { f, humanKey, humanEmail, call, setCommentPostOverride } = setup(t);
  f.me = { item: { id: 'u-email', username: 'secret.person@example.test' } };
  f.boards.b1.included.boardMemberships = [];
  setCommentPostOverride((path) =>
    path === '/cards/c1/comments'
      ? {
          status: 404,
          body: { code: 'E_NOT_FOUND', message: `Card not found x-api-key=${humanKey}` },
        }
      : null,
  );
  const res = await call(
    'planka_create_comment',
    { cardId: 'c1', text: 'hello' },
    { human: { subject: 'sub-reviewer', email: humanEmail } },
  );
  assert.equal(res.isError, true);
  assert.ok(!res.text.includes('secret.person@example.test'));
  assert.ok(!res.text.includes(humanKey));
  assert.match(res.text, /user u-email/);
});
