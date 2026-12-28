// Per-seat Planka identity for runtime specialists (runtime-specialists D13, website plan U13).
// The real Specialists registry and PlankaSeats provisioner run end to end against in-memory fakes of Planka (admin
// API and the tenant-key gateway seating client) and the write-only secret store. No live endpoint is called.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { toolsFor as sidecarToolsFor } from '../../sidecar/src/specialists.js';
import { buildRouter, createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { HttpError } from '../src/http.js';
import {
  cleanPlankaSeat,
  PlankaSeatAdminClient,
  // biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
  PlankaSeats,
  parsePlankaSeatsConfig,
  SEAT_READ_TOOLS,
  SEAT_WRITE_TOOLS,
  seatEmail,
  seatKeyName,
  seatSecretName,
  seatUsername,
} from '../src/specialist-planka-seats.js';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { MemorySpecialistRepo, projectEntry, Specialists, toolsFor } from '../src/specialists.js';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { FakeAudit } from './fakes.js';

import {
  ASK,
  DOMAIN,
  ENT,
  HUB_ADMIN,
  harness,
  MAIN,
  marketing,
  OTHER_ADMIN,
  SPOKE_ADMIN,
  WANT,
} from './planka-seat-fakes.js';

function assertNoKeys(h, ...extra) {
  const haystack = JSON.stringify([h.audit.events, [...h.repo.rows.values()], ...extra]);
  for (const key of h.admin.minted)
    assert.ok(
      !haystack.includes(key),
      'a minted key leaked into a response, the registry or the audit',
    );
}

async function approved(h, body = marketing(WANT)) {
  const created = await h.api.create('acme', body, MAIN);
  const decided = await h.api.decide('acme', body.id, { decision: 'approve' }, SPOKE_ADMIN);
  return { created, decided };
}

test('off by default: no provisioner means plankaSeat is refused and existing callers are unchanged', async () => {
  const h = harness({ withSeats: false });
  await assert.rejects(
    h.api.create('acme', marketing(WANT), MAIN),
    /per-seat Planka identity is not enabled/,
  );
  const plain = await h.api.create('acme', marketing(), MAIN);
  assert.equal(plain.status, 'active');
  assert.equal(plain.plankaSeat, null);
  assert.equal(plain.spec.plankaSeat, null);
  assert.ok(
    !toolsFor(plain.spec).some((t) => t.startsWith('planka-')),
    'no seat client without a seat',
  );
  assert.deepEqual(h.admin.calls, []);
  assert.equal(parsePlankaSeatsConfig({ enabled: false }), null);
  assert.throws(
    () =>
      parsePlankaSeatsConfig({ enabled: true, tenants: ['acme'], adminDir: '/x', emailDomain: '' }),
    /EMAIL_DOMAIN/,
  );
});

test('a spoke outside the tenant list, or without its own provisioner key, is refused', async () => {
  const notListed = harness({ enabled: ['other'] });
  await assert.rejects(
    notListed.api.create('acme', marketing(WANT), MAIN),
    /not enabled for this spoke/,
  );
  const noKey = harness({ enabled: ['acme'], configured: [] });
  await assert.rejects(
    noKey.api.create('acme', marketing(WANT), MAIN),
    /not enabled for this spoke/,
  );
});

test('input: boards are Planka ids only, nothing else is accepted, and the user ask is required', async () => {
  assert.throws(() => cleanPlankaSeat({ boards: ['Website'] }, HttpError), /board ids/);
  assert.throws(() => cleanPlankaSeat({ boards: ['101'], role: 'admin' }, HttpError), /sets role/);
  assert.throws(() => cleanPlankaSeat({ boards: [] }, HttpError), /1-10/);
  assert.deepEqual(cleanPlankaSeat({ boards: [102, '101', '101'] }, HttpError), {
    boards: ['101', '102'],
  });
  const h = harness();
  await assert.rejects(
    h.api.create('acme', marketing({ plankaSeat: { boards: ['101'] } }), MAIN),
    /plankaSeatRequestedBy is required/,
  );
  await assert.rejects(
    h.api.create('acme', marketing({ plankaSeatRequestedBy: ASK }), MAIN),
    /only accepted with plankaSeat/,
  );
});

test('a seat identity always waits for the approver; nothing is provisioned or projected before', async () => {
  const h = harness();
  const out = await h.api.create('acme', marketing(WANT), MAIN);
  assert.equal(out.status, 'pending');
  assert.equal(out.approval, 'spoke-admin');
  assert.match(out.reasons.join(' '), /seat Planka identity/);
  assert.deepEqual(h.admin.calls, []);
  assert.deepEqual(h.directives.created, []);
  await assert.rejects(
    h.api.decide('acme', 'marketing', { decision: 'approve' }, MAIN),
    /spoke admin/,
  );
  await assert.rejects(
    h.api.decide('acme', 'marketing', { decision: 'approve' }, OTHER_ADMIN),
    /spoke admin/,
  );
  await assert.rejects(
    h.api.decide('acme', 'marketing', { decision: 'approve' }, HUB_ADMIN),
    /spoke admin/,
    'a hub admin does not approve when the spoke has a spoke-admins group',
  );
  assert.deepEqual(h.admin.calls, []);
});

test('approval provisions one boardUser, stores its key write-only, and seats it on exactly the named boards', async () => {
  const h = harness();
  const { decided } = await approved(h);
  assert.equal(decided.status, 'active');
  assert.equal(decided.plankaSeat.status, 'active');
  assert.deepEqual(decided.plankaSeat.boards, ['101', '102']);
  assert.equal(decided.plankaSeat.username, 'seat_marketing');
  assert.equal(decided.plankaSeat.secretSlot, 'int--planka--acme--SEAT_MARKETING_API_KEY');
  const user = h.admin.list('acme')[0];
  assert.equal(user.role, 'boardUser');
  assert.equal(h.admin.minted.length, 1);
  assert.equal(
    h.store.latest(seatSecretName('acme', 'marketing')),
    h.admin.minted[0],
    'the minted key is the stored version',
  );
  assert.equal(
    h.store.secrets.get(seatSecretName('acme', 'marketing')).labels['axle-kind'],
    'planka-seat',
  );
  assert.equal(h.seating.boards.acme['101'].get('seat_marketing'), 'editor');
  assert.equal(h.seating.boards.acme['102'].get('seat_marketing'), 'editor');
  assert.equal(
    h.seating.boards.acme['103'].has('seat_marketing'),
    false,
    'no board it was not approved for',
  );
  assert.ok(h.seating.calls.every((c) => c.slug === 'acme'));
  assert.ok(h.admin.calls.every((c) => c[1] === 'acme'));
  // The sidecar reconcile is queued after the seat is active, so the projection sees it.
  assert.equal(h.directives.created.at(-1).body.type, 'reconcile-specialists');
  const ev = h.audit.events.find((e) => e.event === 'specialist.planka_seat.provisioned');
  assert.equal(ev.data.status, 'active');
  assert.equal(ev.data.keyMinted, true);
  const listed = await h.api.list('acme');
  assert.equal(listed.specialists[0].plankaSeat.status, 'active');
  assertNoKeys(h, decided, listed);
  const seatTools = toolsFor(decided.spec, { plankaSeat: true }).filter((t) =>
    t.startsWith('planka-'),
  );
  assert.deepEqual(seatTools, [
    'planka-marketing__planka_create_card',
    'planka-marketing__planka_create_comment',
    'planka-marketing__planka_get_card',
    'planka-marketing__planka_list_lists',
    'planka-marketing__planka_move_card',
    'planka-marketing__planka_status',
  ]);
  assert.ok(
    projectEntry(decided.spec).tools.allow.includes('planka__planka_get_card'),
    'shared reads stay on the tenant client',
  );
  assert.ok(
    !toolsFor(decided.spec).some((t) => t.startsWith('planka-')),
    'no own-client grants without the active seat flag',
  );
  assert.deepEqual(SEAT_READ_TOOLS, ['planka_status', 'planka_get_card', 'planka_list_lists']);
  assert.deepEqual(SEAT_WRITE_TOOLS, [
    'planka_move_card',
    'planka_create_comment',
    'planka_create_card',
  ]);
  assert.deepEqual(
    toolsFor(decided.spec, { plankaSeat: true }),
    sidecarToolsFor(decided.spec, { plankaSeat: true }),
    'control-api and sidecar seat projection stay identical',
  );
});

test('idempotent: a second sync or a new process mints nothing and creates no second user', async () => {
  const h = harness();
  await approved(h);
  await h.api.syncPlankaSeat('acme', 'marketing', 'test');
  const again = harness({ repo: h.repo, admin: h.admin, store: h.store });
  assert.deepEqual(await again.api.resumePlankaSeats(['acme']), []);
  assert.equal(h.admin.list('acme').length, 1);
  assert.equal(h.admin.minted.length, 1);
  assert.equal(h.store.secrets.get(seatSecretName('acme', 'marketing')).versions.length, 1);
});

test('restart-safe: a failure part-way is recorded, then resumed by a new process without re-minting', async () => {
  const h = harness();
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  h.seating.failOn = (slug, tool, args) =>
    tool === 'planka_add_board_member' && args.boardId === '102';
  const { decided } = await approved(h);
  assert.equal(decided.status, 'active', 'the approval itself stands');
  assert.equal(decided.plankaSeat.status, 'failed');
  assert.match(decided.plankaSeat.error, /gateway 502/);
  assert.deepEqual(
    decided.plankaSeat.boards,
    ['101', '102'],
    'boards it may have touched stay on record for a later revoke',
  );
  assert.equal(h.admin.minted.length, 1);
  const after = harness({ repo: h.repo, admin: h.admin, store: h.store });
  after.seating.boards = h.seating.boards;
  assert.deepEqual(await after.api.resumePlankaSeats(['acme']), ['acme/marketing']);
  const row = await h.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'active');
  assert.equal(h.admin.minted.length, 1, 'the key already stored is kept');
  assert.equal(h.seating.boards.acme['102'].get('seat_marketing'), 'editor');
  assert.equal(after.directives.created.at(-1).body.type, 'reconcile-specialists');
});

test("tenant isolation: another tenant's board is not reachable, and other tenants' admins cannot operate the seat", async () => {
  const h = harness();
  const out = await approved(
    h,
    marketing({ plankaSeat: { boards: ['101', '201'] }, plankaSeatRequestedBy: ASK }),
  );
  assert.equal(out.decided.plankaSeat.status, 'failed');
  assert.match(out.decided.plankaSeat.error, /404 board 201/);
  assert.equal(h.seating.boards.other['201'].size, 0, 'nothing was added on the other tenant');
  assert.ok(h.seating.calls.every((c) => c.slug === 'acme'));
  assert.ok([...h.store.secrets.keys()].every((n) => n.startsWith('int--planka--acme--')));
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, OTHER_ADMIN),
    /approver of this spoke/,
  );
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'revoke' }, OTHER_ADMIN),
    /approver of this spoke/,
  );
  // The other spoke is not enabled, even though acme is.
  await assert.rejects(
    h.api.create('other', marketing(WANT), { kind: 'tenant', slug: 'other', persona: 'main' }),
    /not enabled for this spoke/,
  );
});

test('conflicts: a stranger on the username, an admin user, or a non-seat secret is never adopted and no key is minted', async () => {
  const a = harness();
  a.admin
    .list('acme')
    .push({ id: '77', username: 'seat_marketing', email: 'someone@else.test', role: 'boardUser' });
  assert.equal((await approved(a)).decided.plankaSeat.status, 'conflict');
  assert.equal(a.admin.minted.length, 0);
  const b = harness();
  b.admin.list('acme').push({
    id: '78',
    username: 'seat_marketing',
    email: seatEmail('acme', 'marketing', DOMAIN),
    role: 'admin',
  });
  const bo = await approved(b);
  assert.equal(bo.decided.plankaSeat.status, 'conflict');
  assert.match(bo.decided.plankaSeat.error, /role admin/);
  assert.equal(b.admin.minted.length, 0);
  const c = harness();
  await c.store.createSecret(seatSecretName('acme', 'marketing'), { 'axle-kind': 'generate' });
  assert.equal((await approved(c)).decided.plankaSeat.status, 'conflict');
  assert.equal(c.admin.minted.length, 0);
});

test('duplicates: two seats that would share one key slot are refused', async () => {
  const h = harness();
  await approved(h, marketing({ id: 'web-site', ...WANT }));
  assert.equal(seatKeyName('web-site'), seatKeyName('web--site'));
  await assert.rejects(
    h.api.create('acme', marketing({ id: 'web--site', ...WANT }), MAIN),
    /share the key slot of specialist web-site/,
  );
  assert.notEqual(seatUsername('acme', 'web-site'), seatUsername('acme', 'a-very-long-seat-name'));
  assert.ok(seatUsername('acme', 'a-very-long-seat-name').length <= 16);
});

test('rotate: the approver gets a new key; the old one stops working; agents and the hub admin (with a spoke group) cannot', async () => {
  const h = harness();
  await approved(h);
  const old = h.admin.minted[0];
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, MAIN),
    /approver of this spoke/,
  );
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, HUB_ADMIN),
    /approver of this spoke/,
  );
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate', boards: ['103'] }, SPOKE_ADMIN),
    /unknown field/,
  );
  const out = await h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, SPOKE_ADMIN);
  assert.equal(out.plankaSeat.status, 'active');
  assert.ok(out.plankaSeat.rotatedAt);
  assert.equal(h.admin.minted.length, 2);
  assert.equal(h.admin.whoIs('acme', old), null, 'the previous key is dead');
  assert.ok(h.admin.whoIs('acme', h.admin.minted[1]));
  assert.equal(h.store.latest(seatSecretName('acme', 'marketing')), h.admin.minted[1]);
  assert.ok(h.audit.events.some((e) => e.event === 'specialist.planka_seat.rotated'));
  assertNoKeys(h, out);
});

test('narrowing applies now, widening waits, removing revokes', async () => {
  const h = harness();
  await approved(h);
  const narrowed = await h.api.update(
    'acme',
    'marketing',
    { plankaSeat: { boards: ['101'] } },
    MAIN,
  );
  assert.equal(narrowed.approval, 'applied');
  assert.deepEqual(narrowed.plankaSeat.boards, ['101']);
  assert.equal(h.seating.boards.acme['102'].has('seat_marketing'), false);
  const widened = await h.api.update(
    'acme',
    'marketing',
    { plankaSeat: { boards: ['101', '103'] }, plankaSeatRequestedBy: ASK },
    MAIN,
  );
  assert.equal(widened.approval, 'spoke-admin');
  assert.equal(
    h.seating.boards.acme['103'].has('seat_marketing'),
    false,
    'nothing before approval',
  );
  await assert.rejects(
    h.api.update('acme', 'marketing', { plankaSeat: { boards: ['103'] } }, MAIN),
    /plankaSeatRequestedBy is required/,
  );
  await h.api.decide('acme', 'marketing', { decision: 'reject' }, SPOKE_ADMIN);
  const removed = await h.api.update('acme', 'marketing', { plankaSeat: null }, MAIN);
  assert.equal(removed.approval, 'applied');
  assert.equal(removed.plankaSeat.status, 'revoked');
  assert.equal(h.seating.boards.acme['101'].has('seat_marketing'), false);
  assert.equal(h.admin.whoIs('acme', h.admin.minted[0]), null);
  assert.ok(!toolsFor(removed.spec, { plankaSeat: true }).some((t) => t.startsWith('planka-')));
});

test('retire revokes; a hub admin may revoke at any time; re-creating the seat reuses its user after a new approval', async () => {
  const h = harness();
  await approved(h);
  const userId = h.admin.list('acme')[0].id;
  const retired = await h.api.retire('acme', 'marketing', MAIN);
  assert.equal(retired.plankaSeat.status, 'revoked');
  assert.equal(h.admin.list('acme')[0].isDeactivated, true);
  assert.equal(h.admin.whoIs('acme', h.admin.minted[0]), null);
  assert.ok(['101', '102'].every((b) => !h.seating.boards.acme[b].has('seat_marketing')));
  const again = await h.api.create('acme', marketing(WANT), MAIN);
  assert.equal(again.status, 'pending', 'a returning seat waits for approval again');
  const back = await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(back.plankaSeat.status, 'active');
  assert.equal(back.plankaSeat.plankaUserId, userId, 'same Planka user, not a duplicate');
  assert.equal(h.admin.list('acme').length, 1);
  assert.equal(h.admin.list('acme')[0].isDeactivated, false);
  assert.ok(h.admin.whoIs('acme', h.admin.minted.at(-1)));
  const revoked = await h.api.plankaSeatAction(
    'acme',
    'marketing',
    { action: 'revoke' },
    HUB_ADMIN,
  );
  assert.equal(revoked.plankaSeat.status, 'revoked');
  assert.equal(
    revoked.spec.plankaSeat,
    null,
    'the live spec drops the seat so a later edit cannot re-provision it quietly',
  );
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'reconcile' }, SPOKE_ADMIN),
    /no approved seat/,
  );
  const repeat = await h.api.plankaSeatAction('acme', 'marketing', { action: 'revoke' }, HUB_ADMIN);
  assert.equal(repeat.plankaSeat.status, 'revoked');
  assertNoKeys(h, retired, back, revoked);
});

test('error redaction: a failure that echoes the key never stores, returns or audits it', async () => {
  const h = harness();
  h.store.failAdd = (value) => `secret addVersion failed for payload ${value}`;
  const logged = [];
  const write = process.stdout.write;
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  process.stdout.write = (chunk, ...rest) => {
    logged.push(String(chunk));
    return true;
  };
  let out;
  try {
    out = await approved(h);
  } finally {
    process.stdout.write = write;
  }
  assert.equal(out.decided.plankaSeat.status, 'failed');
  assert.match(out.decided.plankaSeat.error, /\[REDACTED\]/);
  assert.equal(h.admin.minted.length, 1);
  assertNoKeys(h, out, logged);
});

test('without a spoke-admins group a hub admin approves and operates the seat', async () => {
  const h = harness({ ent: { ...ENT, spokeAdminGroup: false } });
  const out = await h.api.create('acme', marketing(WANT), MAIN);
  assert.equal(out.approval, 'hub-admin');
  const decided = await h.api.decide('acme', 'marketing', { decision: 'approve' }, HUB_ADMIN);
  assert.equal(decided.plankaSeat.status, 'active');
  const rotated = await h.api.plankaSeatAction(
    'acme',
    'marketing',
    { action: 'rotate' },
    HUB_ADMIN,
  );
  assert.equal(rotated.plankaSeat.status, 'active');
  await assert.rejects(
    h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, SPOKE_ADMIN),
    /approver of this spoke/,
  );
});

test("the admin client reads only the spoke's own provisioner key and never the tenant key", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seat-admin-'));
  try {
    const tenantKey = `tenant-${randomUUID()}`;
    const adminKey = `admin-${randomUUID()}`;
    writeFileSync(join(dir, 'acme__API_KEY'), tenantKey);
    writeFileSync(join(dir, 'other__SEAT_ADMIN_API_KEY'), adminKey);
    const seen = [];
    const client = new PlankaSeatAdminClient({
      credsDir: dir,
      urlTemplate: 'http://planka.spoke-{slug}.svc:1337/api',
      fetch: async (url, init) => {
        seen.push({ url, key: init.headers['x-api-key'] });
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    assert.equal(client.configured('acme'), false, 'a tenant key alone is not a provisioner key');
    await assert.rejects(client.findUser('acme', 'seat_marketing'), /not configured for acme/);
    assert.equal(seen.length, 0);
    assert.equal(client.configured('other'), true);
    assert.equal(await client.findUser('other', 'seat_marketing'), null);
    assert.equal(seen[0].url, 'http://planka.spoke-other.svc:1337/api/users');
    assert.equal(seen[0].key, adminKey);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('route: only a person reaches the seat operation; tenant tokens (main) and agents are refused', async () => {
  assert.doesNotThrow(() =>
    requireHumanRoute(SPOKE_ADMIN, 'POST', '/api/tenants/:slug/specialists/:id/planka-seat', {
      slug: 'acme',
    }),
  );
  assert.throws(
    () =>
      requireHumanRoute(OTHER_ADMIN, 'POST', '/api/tenants/:slug/specialists/:id/planka-seat', {
        slug: 'acme',
      }),
    /not accepted/,
  );
  const h = harness();
  const minted = mintTenantToken('acme');
  const authenticator = createAuthenticator({
    hubToken: 'H'.repeat(48),
    lookupTenantToken: async (hash) => (hash === minted.hash ? { id: 't', slug: 'acme' } : null),
  });
  const router = buildRouter({
    tenants: { mustExist: async () => ({}) },
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: {},
    breakglass: {},
    specialists: h.api,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/tenants/acme/specialists/marketing/planka-seat`;
    for (const bearer of [minted.token, 'H'.repeat(48)]) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: '{"action":"rotate"}',
      });
      assert.equal(res.status, 403);
    }
  } finally {
    server.close();
  }
  assert.deepEqual(h.admin.calls, []);
});

test('removing a spoke opt-in prevents provisioner cleanup even while its admin key remains configured', async () => {
  const h = harness();
  await approved(h);
  const calls = h.admin.calls.length;
  const off = harness({ repo: h.repo, admin: h.admin, store: h.store, enabled: [] });
  const out = await off.api.plankaSeatAction('acme', 'marketing', { action: 'revoke' }, HUB_ADMIN);
  assert.equal(out.plankaSeat.status, 'disabled');
  assert.equal(h.admin.calls.length, calls, 'no admin request after opt-out');
  assert.deepEqual(off.seating.calls, [], 'no board mutation after opt-out');
});

test('dependency-steward without an existing Planka user updates plankaSeat without HTTP 400 and projects scoped board reads once approved (#2412)', async () => {
  const h = harness();
  const created = await h.api.create(
    'acme',
    marketing({ id: 'dependency-steward', name: 'Dependency Steward', dataAccess: ['workspace'] }),
    MAIN,
  );
  assert.equal(created.status, 'active');
  assert.equal(created.spec.dependencyStewardReads, false);
  assert.equal(created.plankaSeat, null);
  assert.deepEqual(h.admin.list('acme'), []);
  // Without admin-approved opt-in, no repo/RAG/Planka-list reads are projected.
  assert.equal(toolsFor(created.spec, { plankaSeat: false }).includes('hub_repo_file'), false);

  const updated = await h.api.update(
    'acme',
    'dependency-steward',
    {
      dependencyStewardReads: true,
      plankaSeat: { boards: ['101'] },
      plankaSeatRequestedBy: ASK,
    },
    MAIN,
  );
  assert.equal(updated.approval, 'spoke-admin');

  const decided = await h.api.decide(
    'acme',
    'dependency-steward',
    { decision: 'approve' },
    SPOKE_ADMIN,
  );
  assert.equal(decided.plankaSeat.status, 'active');
  assert.deepEqual(decided.plankaSeat.boards, ['101']);
  assert.equal(decided.spec.dependencyStewardReads, true);
  const username = seatUsername('acme', 'dependency-steward');
  assert.equal(h.seating.boards.acme['101'].get(username), 'editor');

  const allow = toolsFor(decided.spec, { plankaSeat: true });
  assert.deepEqual(allow, sidecarToolsFor(decided.spec, { plankaSeat: true }));
  assert.ok(allow.includes('planka-dependency-steward__planka_list_boards'));
  assert.ok(allow.includes('planka-dependency-steward__planka_list_cards'));
  assert.ok(allow.includes('hub_repo_file'));
  assert.ok(allow.includes('github__github_get_file'));
  assert.ok(allow.includes('rag_search'));
  assert.equal(allow.includes('hub_repo_labels'), false);
});
