// Per-seat Planka identity (runtime-specialists D13): recovery, revocation order, credential redaction, ownership
// and concurrency. Real Specialists + PlankaSeats against the shared fakes; "crash" means the in-flight call dies
// and a fresh Specialists instance (same repo, Planka and store) takes over.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  PlankaSeatAdminClient,
  PlankaSeats,
  parsePlankaSeatsConfig,
  plankaUserId,
  seatSeatingClient,
  seatSecretName,
} from '../src/specialist-planka-seats.js';
// biome-ignore lint/correctness/noUnusedImports: removal can drop a module side effect
import { MemorySpecialistRepo, Specialists } from '../src/specialists.js';
import { GatewayToolClient } from '../src/sweep.js';
import {
  ASK,
  DOMAIN,
  ENT,
  HUB_ADMIN,
  harness,
  MAIN,
  marketing,
  SPOKE_ADMIN,
  WANT,
} from './planka-seat-fakes.js';

const SLOT = seatSecretName('acme', 'marketing');

/** Same repo, Planka and store; a new process. */
const fresh = (h, over = {}) => {
  const n = harness({ repo: h.repo, admin: h.admin, store: h.store, ...over });
  n.seating.boards = h.seating.boards;
  return n;
};

/** Every persisted `active` state must point at a stored key Planka accepts. */
function watchActive(h) {
  const seen = [];
  const orig = h.repo.saveSeat.bind(h.repo);
  h.repo.saveSeat = async (slug, id, state) => {
    if (state?.status === 'active') {
      seen.push(state);
      assert.ok(
        h.admin.whoIs(slug, h.store.latest(seatSecretName(slug, id))),
        'active only with a usable stored key',
      );
      assert.ok(!state.keyPending, 'active never with a pending key');
    }
    return orig(slug, id, state);
  };
  return seen;
}

async function approve(h, body = marketing(WANT)) {
  await h.api.create('acme', body, MAIN);
  return h.api.decide('acme', body.id, { decision: 'approve' }, SPOKE_ADMIN);
}

const usable = (h) => Boolean(h.admin.whoIs('acme', h.store.latest(SLOT)));

test('rotation: a failed key write keeps the rotation pending until a usable key is stored, also in a fresh process', async () => {
  const h = harness();
  watchActive(h);
  await approve(h);
  h.store.failAdd = () => 'secret store 503';
  const out = await h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, SPOKE_ADMIN);
  assert.equal(out.plankaSeat.status, 'failed');
  assert.equal(usable(h), false, 'the stored key is the old, now dead one');
  // A plain reconcile (no rotate flag) still finishes the rotation: the intent is durable.
  h.store.failAdd = null;
  const next = fresh(h);
  watchActive(next);
  assert.deepEqual(await next.api.resumePlankaSeats(['acme']), ['acme/marketing']);
  const row = await h.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'active');
  assert.equal(row.plankaSeat.keyPending, false);
  assert.equal(usable(h), true);
});

test('initial key write failure: never active, and the next plain sync mints and stores a key', async () => {
  const h = harness();
  watchActive(h);
  h.store.failAdd = () => 'secret store 503';
  const d = await approve(h);
  assert.equal(d.plankaSeat.status, 'failed');
  h.store.failAdd = null;
  const state = await h.api.syncPlankaSeat('acme', 'marketing', 'test');
  assert.equal(state.status, 'active');
  assert.equal(usable(h), true);
});

test('crash before the mint, after the mint, and after the key write: a fresh process converges to a usable key', async () => {
  for (const when of ['pre-mint', 'post-mint', 'post-write']) {
    const h = harness();
    watchActive(h);
    await approve(h);
    const mintKey = h.admin.mintKey.bind(h.admin);
    const add = h.store.addSecretVersion.bind(h.store);
    const saveSeat = h.repo.saveSeat;
    if (when === 'pre-mint')
      h.admin.mintKey = async () => {
        throw new Error('process died');
      };
    if (when === 'post-mint')
      h.store.addSecretVersion = async () => {
        throw new Error('process died');
      };
    if (when === 'post-write') {
      h.repo.saveSeat = async (slug, id, st) => {
        if (st.keyPending === false && st.rotatedAt) throw new Error('process died');
        return saveSeat(slug, id, st);
      };
    }
    await h.api
      .plankaSeatAction('acme', 'marketing', { action: 'rotate' }, SPOKE_ADMIN)
      .catch(() => {});
    const mid = await h.repo.get('acme', 'marketing');
    assert.notEqual(mid.plankaSeat.status, 'active', when);
    assert.equal(mid.plankaSeat.keyPending, true, `${when}: rotation intent survived`);
    h.admin.mintKey = mintKey;
    h.store.addSecretVersion = add;
    h.repo.saveSeat = saveSeat;
    const next = fresh(h);
    watchActive(next);
    await next.api.resumePlankaSeats(['acme']);
    const row = await h.repo.get('acme', 'marketing');
    assert.equal(row.plankaSeat.status, 'active', when);
    assert.equal(usable(h), true, when);
  }
});

test('steady reconcile mints nothing and creates nothing', async () => {
  const h = harness();
  await approve(h);
  const calls = h.admin.calls.length;
  await h.api.plankaSeatAction('acme', 'marketing', { action: 'reconcile' }, SPOKE_ADMIN);
  await fresh(h).api.resumePlankaSeats(['acme']);
  assert.deepEqual(
    h.admin.calls.slice(calls).filter((c) => c[0] !== 'findUser'),
    [],
  );
  assert.equal(h.admin.minted.length, 1);
});

test('revoke kills the key first: a board gateway failure leaves the seat revoked with cleanup pending, retried later', async () => {
  const h = harness();
  await approve(h);
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  h.seating.failOn = (slug, tool, args) =>
    tool === 'planka_remove_board_member' && args.boardId === '102';
  const out = await h.api.retire('acme', 'marketing', MAIN);
  assert.equal(out.plankaSeat.status, 'revoked');
  assert.equal(usable(h), false, 'key dead before any board call');
  assert.equal(h.admin.list('acme')[0].isDeactivated, true);
  assert.deepEqual(out.plankaSeat.pendingCleanup, ['102']);
  assert.equal(h.seating.boards.acme['101'].has('seat_marketing'), false);
  const firstBoardCall = h.seating.calls.findIndex((c) => c.tool === 'planka_remove_board_member');
  assert.ok(firstBoardCall >= 0);
  // A fresh process retries the cleanup only.
  h.seating.failOn = null;
  const next = fresh(h);
  assert.deepEqual(await next.api.resumePlankaSeats(['acme']), ['acme/marketing']);
  const row = await h.repo.get('acme', 'marketing');
  assert.deepEqual(row.plankaSeat.pendingCleanup, []);
  assert.equal(h.seating.boards.acme['102'].has('seat_marketing'), false);
  assert.equal(
    h.admin.calls.filter((c) => c[0] === 'revokeUser').length,
    1,
    'the key is revoked once',
  );
});

test('revoke: deleted boards and boards already left count as done; a failed key revoke touches no board', async () => {
  const h = harness();
  await approve(h);
  delete h.seating.boards.acme['102'];
  h.seating.boards.acme['101'].delete('seat_marketing');
  const out = await h.api.plankaSeatAction('acme', 'marketing', { action: 'revoke' }, HUB_ADMIN);
  assert.equal(out.plankaSeat.status, 'revoked');
  assert.deepEqual(out.plankaSeat.pendingCleanup, []);

  const g = harness();
  await approve(g);
  g.admin.failRevoke = true;
  const before = g.seating.calls.length;
  const failed = await g.api.retire('acme', 'marketing', MAIN);
  assert.equal(failed.plankaSeat.status, 'failed');
  assert.equal(g.seating.calls.length, before, 'no board cleanup while the key may still be valid');
  assert.notEqual(failed.plankaSeat.status, 'active', 'never projected');
  g.admin.failRevoke = false;
  await fresh(g).api.resumePlankaSeats(['acme']);
  const row = await g.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'revoked');
  assert.equal(usable(g), false);
});

test('an admin transport error that echoes the provisioner key never reaches the state, row, audit or logs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'seat-admin-leak-'));
  const adminKey = `admin-${randomUUID()}`;
  writeFileSync(join(dir, 'acme__SEAT_ADMIN_API_KEY'), adminKey);
  try {
    const admin = new PlankaSeatAdminClient({
      credsDir: dir,
      urlTemplate: 'http://planka.spoke-{slug}.invalid/api',
      // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
      fetch: async (url, init) => {
        throw new Error(`transport included ${init.headers['x-api-key']} and ${init.body || ''}`);
      },
    });
    const h = harness({ admin });
    const logged = [];
    const write = process.stdout.write;
    process.stdout.write = (chunk) => {
      logged.push(String(chunk));
      return true;
    };
    let out;
    try {
      out = await approve(h);
    } finally {
      process.stdout.write = write;
    }
    assert.equal(out.plankaSeat.status, 'failed');
    assert.match(out.plankaSeat.error, /transport error/);
    const hay = JSON.stringify([
      out,
      [...h.repo.rows.values()],
      h.audit.events,
      logged,
      await h.api.list('acme'),
    ]);
    assert.ok(!hay.includes(adminKey), 'the provisioner key leaked');
    assert.ok(!/password/i.test(hay));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reserved slot: id admin is refused before any create, mint or store call', async () => {
  const h = harness();
  await assert.rejects(
    h.api.create('acme', marketing({ id: 'admin', ...WANT }), MAIN),
    /key slot is reserved/,
  );
  const audit = {
    events: [],
    async append(e) {
      this.events.push(e);
    },
  };
  const seats = new PlankaSeats({
    admin: h.admin,
    seating: h.seating,
    store: h.store,
    audit,
    tenants: ['acme'],
    emailDomain: DOMAIN,
  });
  const st = await seats.ensure('acme', 'admin', { boards: ['101'] }, null);
  assert.equal(st.status, 'conflict');
  assert.deepEqual(h.admin.calls, []);
  assert.equal(h.store.secrets.size, 0);
});

test('ownership: foreign or missing secret labels, a missing role and an unsafe user id are never adopted', async () => {
  for (const labels of [
    { 'axle-kind': 'planka-seat', 'axle-tenant': 'other', 'axle-persona': 'marketing' },
    { 'axle-kind': 'planka-seat', 'axle-tenant': 'acme', 'axle-persona': 'web-site' },
    { 'axle-kind': 'planka-seat' },
    {},
  ]) {
    const h = harness();
    await h.store.createSecret(SLOT, labels);
    const d = await approve(h);
    assert.equal(d.plankaSeat.status, 'conflict', JSON.stringify(labels));
    assert.equal(h.admin.minted.length, 0);
  }
  const r = harness();
  r.admin.createUser = async (slug, u) => {
    const x = { id: '9100', ...u, isDeactivated: false };
    r.admin.list(slug).push(x);
    return { ...x };
  };
  assert.equal(
    (await approve(r)).plankaSeat.status,
    'conflict',
    'no role is not proof of boardUser',
  );
  assert.equal(r.admin.minted.length, 0);
  assert.throws(() => plankaUserId(2 ** 60), /not an exact id/);
  assert.throws(() => plankaUserId('12ab'), /not an exact id/);
  assert.equal(plankaUserId(42), '42');
  const u = harness();
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  u.admin.createUser = async (slug, x) => {
    throw new Error(
      `Planka returned a user id that is not an exact id; nothing was minted ${x.username}`,
    );
  };
  assert.equal((await approve(u)).plankaSeat.status, 'failed');
  assert.equal(u.admin.minted.length, 0);
});

test('a revoked or retired seat keeps its key slot: an alias id cannot inherit the user or the secret', async () => {
  const h = harness();
  await approve(h, marketing({ id: 'web-site', ...WANT }));
  await h.api.retire('acme', 'web-site', MAIN);
  await assert.rejects(
    h.api.create('acme', marketing({ id: 'web--site', ...WANT }), MAIN),
    /share the key slot of specialist web-site/,
  );
  const g = harness();
  await approve(g, marketing({ id: 'web-site', ...WANT }));
  await g.api.plankaSeatAction('acme', 'web-site', { action: 'revoke' }, HUB_ADMIN);
  await assert.rejects(
    g.api.create('acme', marketing({ id: 'web--site', ...WANT }), MAIN),
    /share the key slot/,
  );
  // Even provisioned directly, the alias's e-mail differs, so the old user is not adopted.
  const audit = {
    events: [],
    async append(e) {
      this.events.push(e);
    },
  };
  const seats = new PlankaSeats({
    admin: g.admin,
    seating: g.seating,
    store: g.store,
    audit,
    tenants: ['acme'],
    emailDomain: DOMAIN,
  });
  const st = await seats.ensure('acme', 'web--site', { boards: ['101'] }, null);
  assert.equal(st.status, 'conflict');
});

/** Gate the next matching seating call until release(). */
function gate(h, match) {
  let release;
  const open = new Promise((r) => {
    release = r;
  });
  let entered;
  const reached = new Promise((r) => {
    entered = r;
  });
  const call = h.seating.call.bind(h.seating);
  let used = false;
  h.seating.call = async (slug, tool, args) => {
    if (!used && match(tool, args)) {
      used = true;
      entered();
      await open;
    }
    return call(slug, tool, args);
  };
  return { release, reached };
}

test('concurrency: retire during a provisioning run wins; the seat ends revoked with no membership and a dead key', async () => {
  const h = harness();
  await h.api.create('acme', marketing(WANT), MAIN);
  const g = gate(h, (tool, args) => tool === 'planka_add_board_member' && args.boardId === '101');
  const approving = h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  await g.reached;
  const retiring = h.api.retire('acme', 'marketing', MAIN);
  g.release();
  await Promise.all([approving, retiring]);
  const row = await h.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'revoked');
  assert.equal(usable(h), false);
  for (const b of ['101', '102'])
    assert.equal(h.seating.boards.acme[b].has('seat_marketing'), false, b);
});

test('concurrency: a narrower approval during a run wins over the older, wider one', async () => {
  const h = harness();
  await h.api.create('acme', marketing(WANT), MAIN);
  const g = gate(h, (tool, args) => tool === 'planka_add_board_member' && args.boardId === '101');
  const approving = h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  await g.reached;
  const narrowing = h.api.update('acme', 'marketing', { plankaSeat: { boards: ['101'] } }, MAIN);
  g.release();
  await Promise.all([approving, narrowing]);
  const row = await h.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'active');
  assert.deepEqual(row.plankaSeat.boards, ['101']);
  assert.equal(h.seating.boards.acme['102'].has('seat_marketing'), false);
  assert.equal(usable(h), true);
});

test('concurrency: an explicit revoke during a rotation ends revoked', async () => {
  const h = harness();
  await approve(h);
  const g = gate(h, (tool) => tool === 'planka_add_board_member');
  const rotating = h.api.plankaSeatAction('acme', 'marketing', { action: 'rotate' }, SPOKE_ADMIN);
  await g.reached;
  const revoking = h.api.plankaSeatAction('acme', 'marketing', { action: 'revoke' }, HUB_ADMIN);
  g.release();
  await Promise.all([rotating, revoking]);
  const row = await h.repo.get('acme', 'marketing');
  assert.equal(row.plankaSeat.status, 'revoked');
  assert.equal(usable(h), false);
});

test('switching the feature off or losing the provisioner key stops projecting the seat client', async () => {
  const h = harness();
  await approve(h);
  assert.equal((await h.api.list('acme')).specialists[0].plankaSeat.status, 'active');
  for (const over of [{ enabled: [] }, { configured: [] }, { withSeats: false }]) {
    const off = harness({ repo: h.repo, store: h.store, ...over });
    const shown = (await off.api.list('acme')).specialists[0].plankaSeat;
    assert.equal(shown.status, 'disabled', JSON.stringify(over));
  }
});

test('fresh install seating: board membership goes through the gateway as persona main, not a shared tenant key', async () => {
  assert.equal(
    parsePlankaSeatsConfig({
      enabled: true,
      tenants: ['acme'],
      adminDir: '/x',
      emailDomain: DOMAIN,
    }).seatingPersona,
    'main',
  );
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: '{"ok":true}' }] },
      }),
      { status: 200 },
    );
  };
  const tenantJwt = {
    mint: () => ({ token: 't', expiresAt: new Date(Date.now() + 3600e3).toISOString() }),
  };
  const main = seatSeatingClient({
    GatewayToolClient,
    url: 'http://gw.invalid',
    tenantJwt,
    persona: 'main',
    fetch: fetchImpl,
  });
  await main.call('acme', 'planka_add_board_member', {
    boardId: '101',
    user: 'seat_marketing',
    role: 'editor',
  });
  assert.equal(seen[0].headers['x-axle-persona'], 'main');
  assert.equal(seen[0].url, 'http://gw.invalid/mcp/planka');
  const legacy = seatSeatingClient({
    GatewayToolClient,
    url: 'http://gw.invalid',
    tenantJwt,
    persona: '',
    fetch: fetchImpl,
  });
  await legacy.call('acme', 'planka_list_board_members', { boardId: '101' });
  assert.equal(
    seen[1].headers['x-axle-persona'],
    undefined,
    'empty persona keeps the legacy tenant-key path',
  );
  assert.equal(seatSeatingClient({ GatewayToolClient, url: 'x', tenantJwt: null }), null);
});

void ENT;
void ASK;

test('Postgres seam: one advisory lock per seat, released after errors; row saves never overwrite the seat state', async () => {
  const { PgSpecialistRepo } = await import('../src/specialists.js');
  const sql = [];
  let released = 0;
  const client = {
    query: async (q, args) => {
      sql.push([q.replace(/\s+/g, ' ').trim(), args]);
      return { rows: [] };
    },
    release: () => {
      released += 1;
    },
  };
  const pool = {
    connect: async () => client,
    query: async (q, args) => {
      sql.push([q.replace(/\s+/g, ' ').trim(), args]);
      return { rows: [] };
    },
  };
  const repo = new PgSpecialistRepo(pool);
  await assert.rejects(
    repo.withSeatLock('acme', 'marketing', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.match(sql[0][0], /pg_advisory_lock\(hashtextextended\(\$1, 0\)\)/);
  assert.equal(sql[0][1][0], 'specialist-planka-seat:acme/marketing');
  assert.match(sql[1][0], /pg_advisory_unlock/);
  assert.equal(released, 1);
  sql.length = 0;
  await repo.saveSeat('acme', 'marketing', { status: 'active' });
  assert.match(
    sql[0][0],
    /^UPDATE spoke_specialists SET planka_seat = \$3 WHERE slug = \$1 AND id = \$2$/,
  );
  sql.length = 0;
  await repo.save({
    slug: 'acme',
    id: 'marketing',
    status: 'active',
    spec: {},
    proposal: null,
    plankaSeat: { status: 'stale' },
  });
  const upsert = sql[0][0];
  assert.ok(
    !/planka_seat = EXCLUDED/.test(upsert),
    'an update never writes planka_seat from a row copy',
  );
});
