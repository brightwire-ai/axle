// Per-seat Planka identity (runtime-specialists D13): credential generations across retire / re-create cycles,
// and the Postgres seat lock on a bounded pool. Real Specialists + PlankaSeats; no live endpoint.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PlankaSeats, seatSecretName } from '../src/specialist-planka-seats.js';
import { PgSpecialistRepo, Specialists } from '../src/specialists.js';
import { FakeAudit } from './fakes.js';
import {
  DOMAIN,
  ENT,
  FakePlankaAdmin,
  FakeSeating,
  FakeStore,
  harness,
  MAIN,
  marketing,
  SPOKE_ADMIN,
  WANT,
} from './planka-seat-fakes.js';

const SLOT = seatSecretName('acme', 'marketing');
const usable = (h) => Boolean(h.admin.whoIs('acme', h.store.latest(SLOT)));
const member = (h, b) => h.seating.boards.acme[b].has('seat_marketing');

async function approve(api, body = marketing(WANT)) {
  await api.create('acme', body, MAIN);
  return api.decide('acme', body.id, { decision: 'approve' }, SPOKE_ADMIN);
}

test('every generation dies on retire: approve, retire, re-create, re-approve, retire (three cycles)', async () => {
  const h = harness();
  for (let cycle = 1; cycle <= 3; cycle += 1) {
    const boards = cycle === 2 ? ['103'] : ['101', '102'];
    const d = await approve(
      h.api,
      marketing({ plankaSeat: { boards }, plankaSeatRequestedBy: 'Ana: yes' }),
    );
    assert.equal(d.plankaSeat.status, 'active', `cycle ${cycle}`);
    assert.equal(usable(h), true, `cycle ${cycle}: new key works`);
    for (const b of boards) assert.equal(member(h, b), true);
    const r = await h.api.retire('acme', 'marketing', MAIN);
    assert.equal(r.plankaSeat.status, 'revoked', `cycle ${cycle}`);
    assert.equal(
      usable(h),
      false,
      `cycle ${cycle}: the key of this generation is dead, not only the status`,
    );
    assert.equal(h.admin.list('acme')[0].isDeactivated, true);
    for (const b of ['101', '102', '103'])
      assert.equal(member(h, b), false, `cycle ${cycle} board ${b}`);
  }
  assert.equal(h.admin.list('acme').length, 1, 'one user across generations');
  assert.equal(h.admin.calls.filter((c) => c[0] === 'revokeUser').length, 3);
});

test('re-approval interrupted after reactivation, after the mint, or after the key write: a retire still kills access', async () => {
  for (const when of ['post-reactivate', 'post-mint', 'post-write']) {
    const h = harness();
    await approve(h.api);
    await h.api.retire('acme', 'marketing', MAIN);
    await h.api.create('acme', marketing(WANT), MAIN);
    const setDeactivated = h.admin.setDeactivated.bind(h.admin);
    const mintKey = h.admin.mintKey.bind(h.admin);
    const add = h.store.addSecretVersion.bind(h.store);
    if (when === 'post-reactivate')
      h.admin.setDeactivated = async (...a) => {
        await setDeactivated(...a);
        throw new Error('process died');
      };
    if (when === 'post-mint')
      h.admin.mintKey = async (...a) => {
        await mintKey(...a);
        throw new Error('process died');
      };
    if (when === 'post-write')
      h.store.addSecretVersion = async (...a) => {
        await add(...a);
        throw new Error('process died');
      };
    const d = await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
    assert.notEqual(d.plankaSeat.status, 'active', when);
    h.admin.setDeactivated = setDeactivated;
    h.admin.mintKey = mintKey;
    h.store.addSecretVersion = add;
    // A fresh process sees the retire, not the approval.
    const next = harness({ repo: h.repo, admin: h.admin, store: h.store });
    next.seating.boards = h.seating.boards;
    await next.api.retire('acme', 'marketing', MAIN);
    const row = await h.repo.get('acme', 'marketing');
    assert.equal(row.plankaSeat.status, 'revoked', when);
    for (const k of h.admin.minted)
      assert.equal(h.admin.whoIs('acme', k), null, `${when}: no minted key authenticates`);
    assert.equal(h.admin.list('acme')[0].isDeactivated, true, when);
    for (const b of ['101', '102']) assert.equal(member(h, b), false, `${when} board ${b}`);
  }
});

/**
 * A pg Pool double with `max` connections that understands PgSpecialistRepo's SQL. pool.query needs a free
 * connection too; with `strict` it throws instead of waiting, so a nested pool.query under a held lock fails the test
 * instead of hanging.
 */
class FakePgPool {
  constructor({ max = 1, strict = true } = {}) {
    this.max = max;
    this.strict = strict;
    this.out = 0;
    this.waiters = [];
    this.rows = new Map();
    this.locks = new Map();
    this.poolQueriesWhileOut = 0;
  }
  async acquire() {
    if (this.out < this.max) {
      this.out += 1;
      return;
    }
    if (this.strict)
      throw new Error('pool exhausted: a query waited for a connection held by the same flow');
    await new Promise((r) => this.waiters.push(r));
    this.out += 1;
  }
  release() {
    this.out -= 1;
    const w = this.waiters.shift();
    if (w) w();
  }
  async query(sql, args) {
    if (this.out >= this.max) this.poolQueriesWhileOut += 1;
    await this.acquire();
    try {
      return await this.exec(sql, args);
    } finally {
      this.release();
    }
  }
  async connect() {
    await this.acquire();
    let released = false;
    return {
      query: (sql, args) => this.exec(sql, args),
      release: () => {
        if (!released) {
          released = true;
          this.release();
        }
      },
    };
  }
  async exec(sql, args = []) {
    const q = sql.replace(/\s+/g, ' ').trim();
    if (q.startsWith('SELECT pg_advisory_lock')) {
      while (this.locks.get(args[0])) await this.locks.get(args[0]).p;
      let r;
      const p = new Promise((x) => {
        r = x;
      });
      this.locks.set(args[0], { p, r });
      return { rows: [] };
    }
    if (q.startsWith('SELECT pg_advisory_unlock')) {
      const l = this.locks.get(args[0]);
      this.locks.delete(args[0]);
      l?.r();
      return { rows: [] };
    }
    if (q.startsWith('SELECT') && q.includes('WHERE slug = $1 AND id = $2')) {
      const r = this.rows.get(`${args[0]}/${args[1]}`);
      return { rows: r ? [structuredClone(r)] : [] };
    }
    if (q.startsWith('SELECT') && q.includes('WHERE slug = $1 ORDER BY id')) {
      return {
        rows: [...this.rows.values()]
          .filter((r) => r.slug === args[0])
          .map((r) => structuredClone(r)),
      };
    }
    if (q.startsWith('INSERT INTO spoke_specialists')) {
      const [slug, id, status, spec, proposal, cap, cby, uby, cat, uat, rat, la, ch, seat] = args;
      const k = `${slug}/${id}`;
      const old = this.rows.get(k);
      const row = {
        slug,
        id,
        status,
        spec: JSON.parse(spec),
        proposal: proposal ? JSON.parse(proposal) : null,
        spend_cap_usd: cap,
        created_by: old?.created_by ?? cby,
        updated_by: uby,
        created_at: old?.created_at ?? cat,
        updated_at: uat,
        retired_at: rat,
        last_activity_at: la,
        channel_state: ch ? JSON.parse(ch) : null,
        planka_seat: old ? old.planka_seat : seat ? JSON.parse(seat) : null,
      };
      this.rows.set(k, row);
      return { rows: [] };
    }
    if (q.startsWith('UPDATE spoke_specialists SET planka_seat')) {
      const r = this.rows.get(`${args[0]}/${args[1]}`);
      if (r) r.planka_seat = args[2] ? JSON.parse(args[2]) : null;
      return { rows: [] };
    }
    throw new Error(`unexpected SQL: ${q.slice(0, 80)}`);
  }
}

function pgHarness(pool) {
  const admin = new FakePlankaAdmin(['acme']);
  const seating = new FakeSeating(admin, {
    acme: { 101: new Map(), 102: new Map(), 103: new Map() },
  });
  const store = new FakeStore();
  const audit = new FakeAudit();
  const plankaSeats = new PlankaSeats({
    admin,
    seating,
    store,
    audit,
    tenants: ['acme'],
    emailDomain: DOMAIN,
  });
  const directives = {
    async create() {
      return { id: 'd' };
    },
  };
  const api = new Specialists({
    repo: new PgSpecialistRepo(pool),
    audit,
    directives,
    entitlement: async () => ENT,
    plankaSeats,
  });
  return { api, admin, store, seating, pool };
}

test('pool of one: approve, rotate and retire run the seat lock without a second connection', async () => {
  const pool = new FakePgPool({ max: 1, strict: true });
  const h = pgHarness(pool);
  const d = await approve(h.api);
  assert.equal(d.plankaSeat.status, 'active');
  assert.ok(h.admin.whoIs('acme', h.store.latest(SLOT)));
  const rotated = await h.api.syncPlankaSeat('acme', 'marketing', 'test', { rotate: true });
  assert.equal(rotated.status, 'active');
  const r = await h.api.retire('acme', 'marketing', MAIN);
  assert.equal(r.plankaSeat.status, 'revoked');
  assert.equal(h.admin.whoIs('acme', h.store.latest(SLOT)), null);
  assert.equal(
    pool.poolQueriesWhileOut,
    0,
    'no pool.query while the lock connection was checked out',
  );
  assert.equal(pool.out, 0, 'every connection released');
  assert.equal(
    pool.rows.get('acme/marketing').planka_seat.status,
    'revoked',
    'the seat state is in the row',
  );
});

test('pool of ten, ten seats provisioning at once: all finish', async () => {
  const pool = new FakePgPool({ max: 10, strict: false });
  const h = pgHarness(pool);
  const ids = Array.from({ length: 10 }, (_, i) => `seat${i}`);
  for (const id of ids)
    await h.api.create(
      'acme',
      marketing({ id, plankaSeat: { boards: ['101'] }, plankaSeatRequestedBy: 'Ana: yes' }),
      MAIN,
    );
  const all = Promise.all(
    ids.map((id) => h.api.decide('acme', id, { decision: 'approve' }, SPOKE_ADMIN)),
  );
  const timeout = new Promise((_, rej) =>
    setTimeout(() => rej(new Error('starved: provisioning hung')), 5000),
  );
  const out = await Promise.race([all, timeout]);
  assert.ok(out.every((d) => d.plankaSeat.status === 'active'));
  assert.equal(pool.out, 0);
});

test('a row save from an old copy never rolls back the seat state; no-seat syncs take no lock', async () => {
  const pool = new FakePgPool({ max: 1, strict: true });
  const h = pgHarness(pool);
  await approve(h.api);
  const repo = new PgSpecialistRepo(pool);
  const stale = await repo.get('acme', 'marketing');
  await h.api.retire('acme', 'marketing', MAIN);
  await repo.save({ ...stale, plankaSeat: { status: 'active' } });
  assert.equal(pool.rows.get('acme/marketing').planka_seat.status, 'revoked');
  let connects = 0;
  const connect = pool.connect.bind(pool);
  pool.connect = async () => {
    connects += 1;
    return connect();
  };
  await h.api.create('acme', marketing({ id: 'plain' }), MAIN);
  assert.equal(connects, 0, 'a seat without plankaSeat never takes the lock');
});

test('projection contract: a workspace-only seat gaining or losing its Planka client needs a restart; old docs/channel metadata kept', async () => {
  const { projectionEffect } = await import('../src/specialists.js');
  const base = { dataAccess: ['workspace'], channel: null, plankaSeat: null };
  const seat = { ...base, plankaSeat: { boards: ['101'] } };
  const added = projectionEffect(seat, base);
  assert.equal(added.mcpClient, 'restart');
  assert.equal(added.usableAfter, 'restart');
  assert.equal(added.plankaSeatClient, 'add');
  assert.equal(added.plankaSeatKey, 'fleet-sync-then-restart');
  const fresh = projectionEffect(seat, null);
  assert.equal(
    fresh.usableAfter,
    'restart',
    'a brand-new seat with a Planka identity is not usable after a reload',
  );
  const removed = projectionEffect(base, seat);
  assert.deepEqual(
    [removed.mcpClient, removed.usableAfter, removed.plankaSeatClient],
    ['restart', 'restart', 'remove'],
  );
  const boards = projectionEffect({ ...base, plankaSeat: { boards: ['101', '102'] } }, seat);
  assert.deepEqual(
    [boards.mcpClient, boards.usableAfter, boards.plankaSeatClient],
    ['none', 'reload', 'unchanged'],
  );
  const plain = projectionEffect(base, base);
  assert.deepEqual(
    [plain.mcpClient, plain.usableAfter, plain.plankaSeatClient, plain.channelBinding],
    ['none', 'reload', 'none', 'none'],
  );
  const docs = projectionEffect({ ...base, dataAccess: ['workspace', 'sharepoint'] }, null);
  assert.deepEqual([docs.mcpClient, docs.usableAfter], ['restart', 'restart']);
  // The approval response carries it.
  const h = harness();
  await h.api.create('acme', marketing(WANT), MAIN);
  const d = await h.api.decide('acme', 'marketing', { decision: 'approve' }, SPOKE_ADMIN);
  assert.equal(d.projection.plankaSeatClient, 'add');
  assert.equal(d.projection.usableAfter, 'restart');
});
