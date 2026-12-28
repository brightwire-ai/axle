// Scope drift (P1e): the hub's `token.minted` record against the live ROLES table. A persona whose
// newest hub-agent token lacks scopes its role now carries files one lesson keyed by persona, so the
// hourly tick touches the row; a token that matches its role is silent, and an unknown role is skipped.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Lessons } from '../src/lessons.js';
import { ScopeDrift } from '../src/scopedrift.js';
import { FakeAudit } from './fakes.js';

/** Table-backed fake for the SQL shapes lessons.js issues (copy of the one in lessons.test.js). */
class FakeLessonPool {
  constructor() {
    this.rows = [];
  }
  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim();
    const pick = (r) => ({ ...r });
    if (s.startsWith('INSERT INTO lessons')) {
      const [
        id,
        slug,
        source,
        persona,
        symptom,
        target,
        proposedChange,
        evidence,
        scope,
        dedupeKey,
        spokesSeen,
        labels,
        redacted,
        nowIso,
      ] = args;
      this.rows.push({
        id,
        slug,
        source,
        persona,
        symptom,
        target,
        proposedChange,
        evidence: JSON.parse(evidence),
        scope,
        dedupeKey,
        status: 'new',
        recurrence: 1,
        spokesSeen: JSON.parse(spokesSeen),
        labels: JSON.parse(labels),
        redacted,
        proposalPr: null,
        decidedBy: null,
        decisionReason: null,
        createdAt: new Date(nowIso),
        lastSeenAt: new Date(nowIso),
        updatedAt: new Date(nowIso),
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('SELECT count(*)::int AS n FROM lessons'))
      return {
        rows: [{ n: this.rows.filter((r) => r.slug === args[0] && r.persona === args[1]).length }],
      };
    if (
      s.includes(
        "FROM lessons WHERE dedupe_key = $1 AND status IN ('new', 'clustered', 'proposed')",
      )
    ) {
      const out = this.rows
        .filter(
          (r) => r.dedupeKey === args[0] && ['new', 'clustered', 'proposed'].includes(r.status),
        )
        .sort((a, b) => b.createdAt - a.createdAt);
      return { rows: out.slice(0, 1).map(pick) };
    }
    if (s.includes('FROM lessons WHERE id = $1'))
      return { rows: this.rows.filter((r) => r.id === args[0]).map(pick) };
    if (s.startsWith('UPDATE lessons SET recurrence = recurrence + 1')) {
      const r = this.rows.find((x) => x.id === args[0]);
      Object.assign(r, {
        recurrence: r.recurrence + 1,
        spokesSeen: JSON.parse(args[1]),
        evidence: JSON.parse(args[2]),
        status: args[3],
        lastSeenAt: new Date(args[4]),
        updatedAt: new Date(args[4]),
      });
      return { rows: [], rowCount: 1 };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('FakeLessonPool: unhandled ' + s.slice(0, 90));
  }
}

const ROLES = {
  reliability: ['a:read', 'b:read', 'c:read', 'd:read'],
  reviewer: ['a:read', 'b:read'],
};
const quiet = { warn() {} };

/** `token.minted` as tokens.js appends it, oldest first (FakeAudit.list answers newest first). */
async function auditWith(...mints) {
  const audit = new FakeAudit();
  for (const m of mints) {
    await audit.append({
      slug: 'hub',
      event: m.event || 'token.minted',
      actor: 'hub',
      subject: m.id,
      data: {
        kind: m.kind || 'hub-agent',
        persona: m.persona,
        role: m.role,
        scopes: m.scopes,
        label: m.label || `${m.persona} token`,
      },
    });
  }
  return audit;
}

/** A lessons store that records what it was asked to file, and answers with a stable row id per key. */
function recorder() {
  const calls = [];
  return {
    calls,
    file: async (slug, input, principal, opts) => {
      calls.push({ slug, input, principal, opts });
      return { id: `lesson-${input.dedupeKey}`, ...input };
    },
  };
}

test('scope drift: a persona whose live token lacks role scopes files one lesson naming the token', async () => {
  const audit = await auditWith({
    id: 'tok-1111aaaa-2222-3333-4444-555566667777',
    persona: 'rae-reliability',
    role: 'reliability',
    scopes: ['a:read', 'b:read'],
  });
  const lessons = recorder();
  const drift = new ScopeDrift({ audit, lessons, hubSlug: 'hub', roles: ROLES, log: quiet });

  const out = await drift.check();
  assert.deepEqual(out.drifted, ['rae-reliability']);
  assert.equal(out.personas, 1);
  assert.equal(out.filed, 1);
  assert.equal(out.touched, 0);
  assert.equal(out.skipped, 0);
  assert.equal(lessons.calls.length, 1);

  const [call] = lessons.calls;
  assert.equal(call.slug, 'hub');
  assert.equal(call.input.source, 'sweep');
  assert.equal(call.input.dedupeKey, 'sweep:SCOPE_DRIFT:rae-reliability');
  assert.equal(call.input.target, 'rae-reliability');
  assert.match(
    call.input.symptom,
    /hub persona rae-reliability \(role reliability\) token \S+ lacks 2 scopes its role now carries: c:read, d:read/,
  );
  assert.ok(
    call.input.evidence.some((e) => e.ref === 'tok-1111aaaa-2222-3333-4444-555566667777'),
    'the token id is evidence',
  );
  assert.equal(call.opts.touchWindowHours, 20);
});

test('scope drift: a token that matches its role is silent, and a stale older token does not count', async () => {
  // Oldest first: the complete token is the newest mint for this persona, so the stale one is not the live token.
  const audit = await auditWith(
    { id: 'tok-stale', persona: 'rae-reliability', role: 'reliability', scopes: ['a:read'] },
    {
      id: 'tok-live',
      persona: 'rae-reliability',
      role: 'reliability',
      scopes: ['a:read', 'b:read', 'c:read', 'd:read'],
    },
    { id: 'tok-tenant', kind: 'tenant', persona: undefined, role: undefined, scopes: undefined },
  );
  const lessons = recorder();
  const drift = new ScopeDrift({ audit, lessons, hubSlug: 'hub', roles: ROLES, log: quiet });

  const out = await drift.check();
  assert.equal(out.personas, 1); // the tenant mint carries no persona and is not a hub-agent token
  assert.deepEqual(out.drifted, []);
  // The complete token is reported clean, so the caller can retire the lesson an earlier tick filed.
  assert.deepEqual(out.clean, ['rae-reliability']);
  assert.equal(out.filed, 0);
  assert.equal(lessons.calls.length, 0);
});

test('scope drift: a second check touches the lesson instead of filing a second one', async () => {
  const audit = await auditWith({
    id: 'tok-2222bbbb-3333-4444-5555-666677778888',
    persona: 'val-reviewer',
    role: 'reviewer',
    scopes: [],
  });
  const pool = new FakeLessonPool();
  const now = () => Date.parse('2026-10-18T09:00:00Z');
  const lessons = new Lessons({ pool, audit: new FakeAudit(), now });
  const drift = new ScopeDrift({ audit, lessons, hubSlug: 'hub', roles: ROLES, now, log: quiet });

  const first = await drift.check();
  assert.equal(first.filed, 1);
  assert.equal(first.touched, 0);
  const second = await drift.check();
  assert.equal(second.filed, 0);
  assert.equal(second.touched, 1);
  // One row, still its first occurrence: the same unchanged token inside the touch window is not a recurrence.
  assert.equal(pool.rows.length, 1);
  assert.equal(pool.rows[0].dedupeKey, 'sweep:SCOPE_DRIFT:val-reviewer');
  assert.equal(pool.rows[0].recurrence, 1);
  assert.equal(pool.rows[0].slug, 'hub');
  assert.equal(pool.rows[0].source, 'sweep');
});

test('scope drift: an unknown role is skipped, and a failing lessons store never throws out of check()', async () => {
  const audit = await auditWith(
    { id: 'tok-gone', persona: 'old-persona', role: 'retired-role', scopes: [] },
    { id: 'tok-drift', persona: 'val-reviewer', role: 'reviewer', scopes: ['a:read'] },
  );
  const lessons = recorder();
  const out = await new ScopeDrift({
    audit,
    lessons,
    hubSlug: 'hub',
    roles: ROLES,
    log: quiet,
  }).check();
  assert.equal(out.personas, 2);
  assert.equal(out.skipped, 1);
  assert.deepEqual(out.drifted, ['val-reviewer']);
  assert.equal(lessons.calls.length, 1);

  const broken = {
    file: async () => {
      throw new Error('db down');
    },
  };
  const failed = await new ScopeDrift({
    audit,
    lessons: broken,
    hubSlug: 'hub',
    roles: ROLES,
    log: quiet,
  }).check();
  assert.deepEqual(failed.drifted, ['val-reviewer']);
  assert.equal(failed.filed, 0);

  // A broken audit read is logged, not thrown.
  const noAudit = {
    list: async () => {
      throw new Error('audit down');
    },
  };
  const empty = await new ScopeDrift({
    audit: noAudit,
    lessons,
    hubSlug: 'hub',
    roles: ROLES,
    log: quiet,
  }).check();
  assert.deepEqual(empty, {
    personas: 0,
    drifted: [],
    clean: [],
    filed: 0,
    touched: 0,
    skipped: 0,
  });
});
