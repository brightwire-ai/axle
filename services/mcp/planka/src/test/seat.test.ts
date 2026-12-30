/**
 * Runtime specialist seat identity (runtime-specialists D13, website plan U13): a call the gateway resolved with
 * a seat persona uses that seat's own key (`<slug>__SEAT_<ID>_API_KEY`) and nothing else. The seat moves and
 * comments on cards as itself; a missing or revoked key, another tenant, or a non-seat tool is refused before any
 * upstream request, and never falls back to the tenant key. Calls without a persona (the shared read client) keep
 * the tenant key. Keys are built at run time; none is a literal.
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildMcpServer } from '../server.js';
import { loadTenantCredsFromDir, TenantResolver } from '../tenants.js';
import { FakePlanka } from './fake-planka.js';

const tenantKey = `tenant-${randomUUID()}`;
const seatKey = `seat-${randomUUID()}`;
const rotatedKey = `seat-${randomUUID()}`;
const adminKey = `admin-${randomUUID()}`;
const betaKey = `beta-${randomUUID()}`;
let alpha: FakePlanka;
let beta: FakePlanka;
let dir: string;
let resolver: TenantResolver;

before(async () => {
  alpha = await new FakePlanka([tenantKey, seatKey, rotatedKey, adminKey]).start();
  alpha.fixture.me = { item: { id: 'u-seat' } };
  alpha.fixture.boards.b1.included.boardMemberships = [
    { boardId: 'b1', userId: 'u-seat', role: 'editor' },
  ];
  beta = await new FakePlanka([betaKey]).start();
  dir = mkdtempSync(join(tmpdir(), 'planka-seat-'));
  writeFileSync(join(dir, 'alpha__API_KEY'), tenantKey);
  writeFileSync(join(dir, 'alpha__URL'), alpha.apiUrl);
  writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), seatKey);
  writeFileSync(join(dir, 'alpha__SEAT_ADMIN_API_KEY'), adminKey);
  writeFileSync(join(dir, 'beta__API_KEY'), betaKey);
  writeFileSync(join(dir, 'beta__URL'), beta.apiUrl);
  resolver = new TenantResolver(loadTenantCredsFromDir(dir, 'http://unused-{slug}/api'), dir);
});
after(() => {
  alpha.stop();
  beta.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function call(
  slug: string,
  persona: string | null,
  tool: string,
  args: Record<string, unknown>,
) {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const mcp = buildMcpServer(slug, resolver, true, persona) as any;
  const r = await mcp._registeredTools[tool].handler(args, {});
  return { text: (r.content?.[0]?.text ?? '') as string, isError: r.isError === true };
}

test('the seat moves a card and comments as itself: every upstream request carries the seat key, never the tenant key', async () => {
  const n = alpha.seen.length;
  const moved = await call('alpha', 'marketing', 'planka_move_card', {
    cardId: 'c3',
    listName: 'In Progress',
  });
  assert.equal(moved.isError, false, moved.text);
  const comment = await call('alpha', 'marketing', 'planka_create_comment', {
    cardId: 'c3',
    text: '## REPORT\nmoved by the seat',
  });
  assert.equal(comment.isError, false, comment.text);
  const reqs = alpha.since(n);
  assert.ok(
    reqs.some((s) => s.method === 'PATCH' && s.path.endsWith('/cards/c3')),
    'the move reached Planka',
  );
  for (const s of reqs) assert.equal(s.apiKey, seatKey, `${s.method} ${s.path}`);
  for (const text of [moved.text, comment.text])
    assert.ok(!text.includes(seatKey) && !text.includes(tenantKey));
});

test('a seat move to Admin Review resolves the board single Human Review list', async () => {
  const n = alpha.seen.length;
  const moved = await call('alpha', 'marketing', 'planka_move_card', {
    cardId: 'c3',
    listName: 'Admin Review',
  });
  assert.equal(moved.isError, false, moved.text);
  const patch = alpha.since(n).find((s) => s.method === 'PATCH' && s.path.endsWith('/cards/c3'));
  assert.equal(patch?.body.listId, 'l6', 'Admin Review falls back to the single Human Review list');
});

test('a seat move by review-list name fails closed on a mixed board', async () => {
  const lists = alpha.fixture.boards.b1.included.lists;
  lists.push({
    id: 'l-admin-mixed',
    boardId: 'b1',
    name: 'Admin Review',
    position: 400000,
    type: 'active',
  });
  try {
    const n = alpha.seen.length;
    const moved = await call('alpha', 'marketing', 'planka_move_card', {
      cardId: 'c3',
      listName: 'Human Review',
    });
    assert.equal(moved.isError, true);
    assert.match(moved.text, /[Aa]mbiguous review list|could not be resolved/);
    assert.ok(
      !alpha.since(n).some((s) => s.method === 'PATCH' && s.path.endsWith('/cards/c3')),
      'no PATCH on a mixed board',
    );
  } finally {
    alpha.fixture.boards.b1.included.lists = lists.filter(
      (l: { id: string }) => l.id !== 'l-admin-mixed',
    );
  }
});

test('shared tenant reads are unchanged: no persona -> the tenant key', async () => {
  const n = alpha.seen.length;
  const r = await call('alpha', null, 'planka_list_projects', {});
  assert.equal(r.isError, false, r.text);
  assert.ok(alpha.since(n).every((s) => s.apiKey === tenantKey));
});

test('a seat is held to the seat tools: anything else is refused with no request', async () => {
  const n = alpha.seen.length;
  for (const [tool, args] of [
    ['planka_list_projects', {}],
    ['planka_add_board_member', { boardId: 'b1', user: 'seat_marketing', role: 'editor' }],
    ['planka_delete_card', { cardId: 'c3' }],
    ['planka_update_card', { cardId: 'c3', name: 'x' }],
  ] as const) {
    const r = await call('alpha', 'marketing', tool, args);
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /not a seat tool/);
  }
  assert.equal(alpha.seen.length, n);
  const status = await call('alpha', 'marketing', 'planka_status', {});
  assert.equal(JSON.parse(status.text).personaConfigured, true);
});

test('wrong tenant: the alpha seat key never serves another tenant', async () => {
  const n = beta.seen.length;
  const na = alpha.seen.length;
  const r = await call('beta', 'marketing', 'planka_move_card', { cardId: 'c3', listId: 'l2' });
  assert.equal(r.isError, true);
  assert.match(r.text, /persona 'marketing' of tenant 'beta' not configured/);
  assert.equal(beta.seen.length, n);
  assert.equal(alpha.seen.length, na);
});

test('rotation and revoke: the next call reads the mounted file; a missing key is refused and never falls back to the tenant key', async () => {
  writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), rotatedKey);
  let n = alpha.seen.length;
  const r1 = await call('alpha', 'marketing', 'planka_create_comment', {
    cardId: 'c3',
    text: 'after rotation',
  });
  assert.equal(r1.isError, false, r1.text);
  assert.ok(alpha.since(n).every((s) => s.apiKey === rotatedKey));
  rmSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'));
  n = alpha.seen.length;
  for (const tool of ['planka_move_card', 'planka_create_comment']) {
    const r = await call('alpha', 'marketing', tool, { cardId: 'c3', listId: 'l2', text: 'x' });
    assert.equal(r.isError, true, tool);
    assert.match(r.text, /persona 'marketing' of tenant 'alpha' not configured/);
  }
  assert.equal(alpha.seen.length, n, 'no request, and in particular none with the tenant key');
  writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), tenantKey);
  const copy = await call('alpha', 'marketing', 'planka_create_comment', {
    cardId: 'c3',
    text: 'x',
  });
  assert.equal(copy.isError, true);
  assert.match(copy.text, /is the tenant key; nothing was modified/);
  assert.equal(alpha.seen.length, n);
  writeFileSync(join(dir, 'alpha__SEAT_MARKETING_API_KEY'), seatKey);
});

test('the Control API provisioner key is never a caller key', async () => {
  const n = alpha.seen.length;
  for (const persona of ['admin', 'seat-admin']) {
    const r = await call('alpha', persona, 'planka_create_comment', { cardId: 'c3', text: 'x' });
    assert.equal(r.isError, true, persona);
    assert.match(r.text, /not configured/);
  }
  assert.equal(alpha.seen.length, n);
  assert.deepEqual(
    resolver.personasOf('alpha'),
    [],
    'seat and provisioner keys are not pack persona keys',
  );
});
