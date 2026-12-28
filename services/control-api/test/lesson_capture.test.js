// Fleet self-improvement F3 (docs/prd/fleet-self-improvement-prd.md): a fresh sweep finding on a capture rule
// and a request_changes review verdict file or touch a lesson through the Lessons class, deterministically,
// keyed so that a repeat touches the row; a null `lessons` is a no-op and a failing store never throws.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Lessons } from '../src/lessons.js';
import { Reviews } from '../src/reviews.js';
import { LESSON_RULES, Sweep } from '../src/sweep.js';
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

function lessonsStore() {
  const pool = new FakeLessonPool();
  return {
    pool,
    lessons: new Lessons({
      pool,
      audit: new FakeAudit(),
      now: () => Date.parse('2026-10-17T22:00:00Z'),
    }),
  };
}

test('sweep: a capture-rule finding files a lesson keyed by rule and archetype; a repeat touches it; other rules do not', async () => {
  const { pool, lessons } = lessonsStore();
  const sweep = { lessons };
  const card = { id: 'c1', name: 'P1b', state: { archetype: 'code' } };
  const finding = {
    rule: 'OVER_ESTIMATE',
    cardId: 'c1',
    card: 'P1b',
    detail: 'window spend 9.10 over estimate 6',
    action: 'warn',
  };
  const a = await Sweep.prototype.captureLesson.call(sweep, 'canary', finding, card, {});
  assert.equal(a.source, 'sweep');
  assert.equal(a.dedupeKey, 'sweep:OVER_ESTIMATE:code');
  assert.equal(a.persona, 'sweep');
  assert.deepEqual(a.evidence, [{ kind: 'card', ref: 'c1' }]);
  assert.match(a.symptom, /^Sweep OVER_ESTIMATE on card P1b: window spend/);
  // The same card an hour later is the same occurrence (no recurrence); a different card is a recurrence.
  const same = await Sweep.prototype.captureLesson.call(sweep, 'canary', finding, card, {});
  assert.equal(same.id, a.id);
  assert.equal(same.recurrence, 1);
  const b = await Sweep.prototype.captureLesson.call(
    sweep,
    'canary',
    { ...finding, cardId: 'c2', card: 'F3' },
    { id: 'c2', state: { archetype: 'code' } },
    {},
  );
  assert.equal(b.id, a.id);
  assert.equal(b.recurrence, 2);
  assert.equal(pool.rows.length, 1);
  // Archetype falls back to the EPIC's, then to `project`.
  const c = await Sweep.prototype.captureLesson.call(
    sweep,
    'canary',
    { ...finding, rule: 'CODER_FAILED', detail: 'runner x failed' },
    { id: 'c3' },
    { epic: { state: { archetype: 'skills' } } },
  );
  assert.equal(c.dedupeKey, 'sweep:CODER_FAILED:skills');
  const d = await Sweep.prototype.captureLesson.call(
    sweep,
    'canary',
    { ...finding, rule: 'NO_REPORT', detail: 'no report for 7h' },
    null,
    {},
  );
  assert.equal(d.dedupeKey, 'sweep:NO_REPORT:project');
  assert.equal(
    await Sweep.prototype.captureLesson.call(
      sweep,
      'canary',
      { ...finding, rule: 'HUMAN_WAIT' },
      card,
      {},
    ),
    null,
  );
  assert.equal(
    await Sweep.prototype.captureLesson.call({ lessons: null }, 'canary', finding, card, {}),
    null,
  );
  assert.ok(LESSON_RULES.has('STOPPED_NO_REPORT') && !LESSON_RULES.has('QA_WAIT'));
  // A failing store is logged, never thrown.
  const broken = {
    lessons: {
      file: async () => {
        throw new Error('db down');
      },
    },
  };
  assert.equal(await Sweep.prototype.captureLesson.call(broken, 'canary', finding, card, {}), null);
});

test('reviews: a request_changes verdict files a kickback lesson for the PR tenant, targeted at the first changed file', async () => {
  const { pool, lessons } = lessonsStore();
  const reviews = { lessons, cfg: { hubSlug: 'hub' } };
  const review = {
    id: 'r1',
    slug: 'canary',
    repo: 'org/packs',
    prNumber: 208,
    prUrl: 'https://example.test/pr/208',
  };
  const a = await Reviews.prototype.captureKickback.call(reviews, review, {
    summary: 'Missing a Changed on entry',
    findings: ['Add a dated Changed on entry citing the request'],
    files: [{ filename: 'spoke-base/skills/x/SKILL.md' }],
  });
  assert.equal(a.source, 'review_kickback');
  assert.equal(a.slug, 'canary');
  assert.equal(a.target, 'spoke-base/skills/x/SKILL.md');
  assert.equal(a.proposedChange, 'Add a dated Changed on entry citing the request');
  assert.deepEqual(a.evidence, [{ kind: 'pr', ref: 'https://example.test/pr/208' }]);
  assert.match(a.dedupeKey, /^review_kickback:spoke-base\/skills\/x\/SKILL\.md:/);
  const b = await Reviews.prototype.captureKickback.call(
    reviews,
    { ...review, id: 'r2', prNumber: 209, prUrl: 'https://example.test/pr/209' },
    {
      summary: 'Missing a Changed on entry',
      findings: [],
      files: ['spoke-base/skills/x/SKILL.md'],
    },
  );
  assert.equal(b.id, a.id);
  assert.equal(b.recurrence, 2);
  assert.equal(pool.rows.length, 1);
  // Hub PRs land on the hub slug; no lessons store is a no-op; a failing store never throws.
  const h = await Reviews.prototype.captureKickback.call(
    reviews,
    { id: 'r3', slug: null, repo: 'org/axle', prNumber: 1, prUrl: 'u' },
    { summary: 'tests missing for the new route', findings: [], files: [] },
  );
  assert.equal(h.slug, 'hub');
  assert.equal(h.target, null);
  assert.equal(
    await Reviews.prototype.captureKickback.call({ lessons: null, cfg: {} }, review, {}),
    null,
  );
  assert.equal(
    await Reviews.prototype.captureKickback.call(
      {
        lessons: {
          file: async () => {
            throw new Error('x');
          },
        },
        cfg: {},
      },
      review,
      {},
    ),
    null,
  );
});
