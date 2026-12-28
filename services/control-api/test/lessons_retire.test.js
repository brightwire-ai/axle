// Lessons.retireCleared (P2c part 1): when ScopeDrift.check() reports a persona clean, the scope-drift
// lesson filed while its token was behind is answered, so the row is retired instead of left open to
// expire. Only that persona's open rows move; an already-decided row and an empty list are no-ops.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Lessons } from '../src/lessons.js';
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
        "FROM lessons WHERE dedupe_key = $1 AND status IN ('new', 'clustered') ORDER BY created_at DESC",
      )
    ) {
      const out = this.rows
        .filter((r) => r.dedupeKey === args[0] && ['new', 'clustered'].includes(r.status))
        .sort((a, b) => b.createdAt - a.createdAt);
      return { rows: out.map(pick) };
    }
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
    if (s.startsWith('UPDATE lessons SET status = $2, proposal_pr = $3')) {
      const r = this.rows.find((x) => x.id === args[0]);
      Object.assign(r, {
        status: args[1],
        proposalPr: args[2],
        decidedBy: args[3],
        decisionReason: args[4],
        labels: JSON.parse(args[5]),
        updatedAt: new Date(args[6]),
      });
      return { rows: [], rowCount: 1 };
    }
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    throw new Error('FakeLessonPool: unhandled ' + s.slice(0, 90));
  }
}

const T0 = Date.parse('2026-10-18T09:00:00Z');

function build() {
  const audit = new FakeAudit();
  const pool = new FakeLessonPool();
  const lessons = new Lessons({ pool, audit, now: () => T0 });
  return { audit, pool, lessons };
}

/** A scope-drift lesson as ScopeDrift.file() leaves it, in the given status. */
function seed(pool, persona, status = 'new') {
  const row = {
    id: `lesson-${persona}-${status}`,
    slug: 'hub',
    source: 'sweep',
    persona: 'scope-drift',
    symptom: `hub persona ${persona} token lacks 2 scopes its role now carries`,
    target: persona,
    proposedChange: null,
    evidence: [{ kind: 'token', ref: `tok-${persona}` }],
    scope: 'fleet',
    dedupeKey: `sweep:SCOPE_DRIFT:${persona}`,
    status,
    recurrence: 1,
    spokesSeen: ['hub'],
    labels: [],
    redacted: false,
    proposalPr: null,
    decidedBy: null,
    decisionReason: null,
    createdAt: new Date(T0 - 86400000),
    lastSeenAt: new Date(T0 - 86400000),
    updatedAt: new Date(T0 - 86400000),
  };
  pool.rows.push(row);
  return row;
}

test('retireCleared: a clean persona retires its open scope-drift lesson, naming why', async () => {
  const { pool, lessons, audit } = build();
  seed(pool, 'pulse');

  const out = await lessons.retireCleared(['pulse']);
  assert.deepEqual(out, { checked: 1, retired: 1 });
  assert.equal(pool.rows[0].status, 'retired');
  assert.match(pool.rows[0].decisionReason, /drift cleared/);
  assert.equal(pool.rows[0].decidedBy, 'control-api');

  const decided = (await audit.list('hub', { limit: 10 })).filter(
    (e) => e.event === 'lesson.decided',
  );
  assert.equal(decided.length, 1);
  assert.equal(decided[0].data.to, 'retired');
});

test('retireCleared: another persona being clean leaves this one alone', async () => {
  const { pool, lessons } = build();
  seed(pool, 'pulse');

  const out = await lessons.retireCleared(['main']);
  assert.deepEqual(out, { checked: 0, retired: 0 });
  assert.equal(pool.rows[0].status, 'new');
  assert.equal(pool.rows[0].decisionReason, null);
});

test('retireCleared: an already retired lesson is left as it is, and nothing throws', async () => {
  const { pool, lessons } = build();
  seed(pool, 'pulse', 'retired');

  const out = await lessons.retireCleared(['pulse']);
  assert.deepEqual(out, { checked: 0, retired: 0 });
  assert.equal(pool.rows[0].status, 'retired');
  assert.equal(pool.rows[0].decidedBy, null);
});

test('retireCleared: no clean personas is a no-op', async () => {
  const { pool, lessons } = build();
  seed(pool, 'pulse');

  assert.deepEqual(await lessons.retireCleared([]), { checked: 0, retired: 0 });
  assert.deepEqual(await lessons.retireCleared(undefined), { checked: 0, retired: 0 });
  assert.equal(pool.rows[0].status, 'new');
});
