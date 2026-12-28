// Break-glass windows: validation, one active grant per identity, revoke, and
// expiry by sweep with the audit trail granted -> expired | revoked.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Breakglass, MAX_DURATION_MINUTES, validateBreakglassInput } from '../src/breakglass.js';
import { FakeAudit } from './fakes.js';

/** Table-backed fake understanding only the SQL shapes breakglass.js issues. `now` is controllable. */
class FakeBgPool {
  constructor() {
    this.rows = [];
    this.now = Date.now();
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const now = new Date(this.now);
    const pick = (r) => ({ ...r });
    if (s.startsWith('SELECT id FROM breakglass_grants WHERE slug = $1 AND identity = $2')) {
      return {
        rows: this.rows
          .filter(
            (r) =>
              r.slug === args[0] &&
              r.identity === args[1] &&
              r.status === 'active' &&
              r.expiresAt > now,
          )
          .map((r) => ({ id: r.id })),
      };
    }
    if (s.startsWith('INSERT INTO breakglass_grants')) {
      const [id, slug, identity, ticket, reason, scope, requester, seconds] = args;
      this.rows.push({
        id,
        slug,
        identity,
        ticket,
        reason,
        scope,
        status: 'active',
        requester,
        durationSeconds: Number(seconds),
        grantedAt: now,
        expiresAt: new Date(now.getTime() + Number(seconds) * 1000),
        endedAt: null,
        endedBy: null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.includes('FROM breakglass_grants WHERE slug = $1 AND id = $2')) {
      return { rows: this.rows.filter((r) => r.slug === args[0] && r.id === args[1]).map(pick) };
    }
    if (s.includes('FROM breakglass_grants WHERE slug = $1')) {
      let out = this.rows.filter((r) => r.slug === args[0]);
      if (args.length > 2) out = out.filter((r) => r.status === args[2]);
      return { rows: out.slice(0, args[1]).map(pick) };
    }
    if (s.startsWith("UPDATE breakglass_grants SET status = 'revoked'")) {
      const r = this.rows.find(
        (x) => x.slug === args[0] && x.id === args[1] && x.status === 'active',
      );
      if (r) Object.assign(r, { status: 'revoked', endedAt: now, endedBy: args[2] });
      return { rows: [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith("UPDATE breakglass_grants SET status = 'expired'")) {
      const due = this.rows.filter((r) => r.status === 'active' && r.expiresAt <= now);
      for (const r of due)
        Object.assign(r, { status: 'expired', endedAt: r.expiresAt, endedBy: 'control-api' });
      return { rows: due.map(pick) };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('FakeBgPool: unhandled SQL ' + s);
  }
}

const hub = { kind: 'hub', slug: null };
const good = {
  identity: 'casey@example.com',
  ticket: 'AXLE-P5-BG',
  reason: 'drill: annotate Service/gateway',
  durationMinutes: 5,
};

test('validation: email identity, ticket, reason, bounded duration, default scope', () => {
  const v = validateBreakglassInput(good);
  assert.deepEqual(v, { ...good, scope: 'namespace' });
  assert.equal(
    validateBreakglassInput({ ...good, durationMinutes: undefined }).durationMinutes,
    15,
  );
  for (const bad of [
    { ...good, identity: 'not-an-email' },
    { ...good, ticket: '' },
    { ...good, reason: 'x' },
    { ...good, durationMinutes: 0 },
    { ...good, durationMinutes: MAX_DURATION_MINUTES + 1 },
    { ...good, durationMinutes: 2.5 },
  ])
    assert.throws(
      () => validateBreakglassInput(bad),
      (e) => e.status === 400,
      JSON.stringify(bad),
    );
});

test('grant -> audit granted; second active grant for the same identity is 409; revoke -> audit revoked', async () => {
  const pool = new FakeBgPool();
  const audit = new FakeAudit();
  const bg = new Breakglass({ pool, audit });
  const g = await bg.grant('canary', validateBreakglassInput(good), hub);
  assert.equal(g.status, 'active');
  assert.equal(g.durationSeconds, 300);
  assert.equal(g.expiresAt.getTime() - g.grantedAt.getTime(), 300_000);
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['breakglass.granted'],
  );
  assert.equal(audit.events[0].subject, g.id);
  assert.equal(audit.events[0].data.ticket, 'AXLE-P5-BG');

  await assert.rejects(
    bg.grant('canary', validateBreakglassInput(good), hub),
    (e) => e.status === 409,
  );
  const other = await bg.grant(
    'canary',
    validateBreakglassInput({ ...good, identity: 'other@example.com' }),
    hub,
  );
  assert.equal((await bg.list('canary', { status: 'active' })).length, 2);

  const r = await bg.revoke('canary', other.id, hub, 'done early');
  assert.equal(r.status, 'revoked');
  assert.equal(r.endedBy, 'hub');
  await assert.rejects(bg.revoke('canary', other.id, hub), (e) => e.status === 409);
  await assert.rejects(bg.revoke('canary', 'nope', hub), (e) => e.status === 404);
  assert.equal(await bg.get('other-tenant', g.id), null, 'grants are slug-scoped');
  assert.deepEqual(
    audit.events.map((e) => e.event),
    ['breakglass.granted', 'breakglass.granted', 'breakglass.revoked'],
  );
});

test('sweep expires only windows whose time is up and audits breakglass.expired once', async () => {
  const pool = new FakeBgPool();
  const audit = new FakeAudit();
  const bg = new Breakglass({ pool, audit });
  const short = await bg.grant(
    'canary',
    validateBreakglassInput({ ...good, durationMinutes: 1 }),
    hub,
  );
  const long = await bg.grant(
    'canary',
    validateBreakglassInput({ ...good, identity: 'b@example.com', durationMinutes: 30 }),
    hub,
  );
  assert.equal(await bg.sweep(), 0);
  pool.now += 61_000;
  assert.equal(await bg.sweep(), 1);
  assert.equal((await bg.get('canary', short.id)).status, 'expired');
  assert.equal((await bg.get('canary', long.id)).status, 'active');
  assert.equal(await bg.sweep(), 0, 'idempotent');
  const expired = audit.events.filter((e) => e.event === 'breakglass.expired');
  assert.equal(expired.length, 1);
  assert.equal(expired[0].subject, short.id);
  assert.equal(expired[0].actor, 'control-api');
  // A new window for the same identity is allowed once the old one has expired.
  await bg.grant('canary', validateBreakglassInput({ ...good, durationMinutes: 1 }), hub);
});

test('an IT operator (human principal, OP03) is named as requester and revoker: human:<email> via <client>', async () => {
  const pool = new FakeBgPool();
  const audit = new FakeAudit();
  const bg = new Breakglass({ pool, audit });
  const operator = {
    kind: 'human',
    binding: 'hub',
    slug: null,
    email: 'casey@example.com',
    client: 'claude-code',
  };
  const g = await bg.grant('canary', validateBreakglassInput(good), operator);
  assert.equal(g.requester, 'human:casey@example.com via claude-code');
  assert.equal(audit.events[0].actor, 'human:casey@example.com via claude-code');
  const r = await bg.revoke('canary', g.id, operator, 'fixed, closing the window');
  assert.equal(r.endedBy, 'human:casey@example.com via claude-code');
  assert.equal(audit.events[1].actor, 'human:casey@example.com via claude-code');
});
