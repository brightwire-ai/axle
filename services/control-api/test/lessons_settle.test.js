// Lessons settle (fleet self-improvement PRD F8, P2c part 2): a proposed lesson becomes `merged` only once
// its PR is merged, the pack carrying it has been built, that build's digest is the one pinned for the canary,
// and the canary has run it quietly for the soak window. Everything short of that leaves the lesson proposed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carrierPack, Lessons, validateLessonInput } from '../src/lessons.js';
import { FakeAudit } from './fakes.js';

/** Table-backed fake understanding only the SQL shapes lessons.js issues. `now` is controllable. */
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
    if (
      s.startsWith(
        'SELECT count(*)::int AS n FROM lessons WHERE slug = $1 AND persona = $2 AND created_at >= $3',
      )
    ) {
      return {
        rows: [
          {
            n: this.rows.filter(
              (r) =>
                r.slug === args[0] && r.persona === args[1] && r.createdAt >= new Date(args[2]),
            ).length,
          },
        ],
      };
    }
    // settleMerged: lessons awaiting their soak, and whether their key was filed again after the build.
    if (s.includes("FROM lessons WHERE status = 'proposed' AND proposal_pr IS NOT NULL")) {
      const out = this.rows
        .filter((r) => r.status === 'proposed' && r.proposalPr)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      return { rows: out.map(pick) };
    }
    if (
      s.startsWith(
        'SELECT count(*)::int AS n FROM lessons WHERE dedupe_key = $1 AND id <> $2 AND created_at > $3',
      )
    ) {
      return {
        rows: [
          {
            n: this.rows.filter(
              (r) => r.dedupeKey === args[0] && r.id !== args[1] && r.createdAt > new Date(args[2]),
            ).length,
          },
        ],
      };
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

const DAY = 86400 * 1000;
const T0 = Date.parse('2026-10-08T12:00:00Z');
const BUILT_AT = new Date(T0 + DAY).toISOString();
const NOW = T0 + 9 * DAY; // eight days after the build
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;
const FLEET = { repo: 'your-org/fleet-repo', base: 'main' };
const hub = { kind: 'hub', slug: null };

const pin = (pack, digest) =>
  `spoke:\n  image: us-central1-docker.pkg.dev/example-project-b/axle-images/packs/${pack}@${digest}\n  replicas: 1\n`;

/**
 * A canary lesson already proposed with its PR, plus stubs: `prFiles` decide the carrier pack,
 * `releaseRows` what the pack has built, `files` what the fleet repo pins.
 */
async function build({
  prFiles = ['spoke-base/skills/x/SKILL.md'],
  merged = true,
  releaseRows,
  files,
  throws = null,
} = {}) {
  const audit = new FakeAudit();
  const pool = new FakeLessonPool();
  let now = T0;
  const lessons = new Lessons({ pool, audit, now: () => now });
  const input = validateLessonInput({
    source: 'skill_bug',
    symptom: 'The skill tells the agent to call the list tool with the wrong argument name',
    target: 'spoke-base/skills/x/SKILL.md',
    scope: 'fleet',
  });
  const filed = await lessons.file('canary', input, hub);
  const lesson = await lessons.decide(
    filed.id,
    { status: 'proposed', proposalPr: 'your-org/packs-repo#42' },
    hub,
  );
  now = NOW;
  const calls = { getFile: [], list: [] };
  const github = {
    async pullRequest(repo, number) {
      if (throws) throw throws;
      return { state: merged ? 'closed' : 'open', merged, headSha: 'c'.repeat(40), repo, number };
    },
    async pullRequestFiles() {
      return prFiles;
    },
    async getFile(repo, path, ref) {
      calls.getFile.push({ repo, path, ref });
      return files[path] === undefined ? null : { text: files[path] };
    },
  };
  const releases = {
    async list(q) {
      calls.list.push(q);
      return (releaseRows || []).filter((r) => r.pack === q.pack);
    },
  };
  const settle = (over = {}) =>
    lessons.settleMerged({
      github,
      releases,
      fleetRepo: FLEET.repo,
      fleetBase: FLEET.base,
      canary: 'canary',
      now: () => NOW,
      ...over,
    });
  return { audit, pool, lessons, lesson, calls, settle };
}

const canaryRelease = (over = {}) => ({
  kind: 'pack',
  pack: 'tenants/canary',
  version: '2026.10.09-1',
  digest: DIGEST,
  onMain: true,
  createdAt: BUILT_AT,
  ...over,
});

test('carrier pack: a hub-only PR ships in the hub pack, anything else through the canary tenant pack', () => {
  assert.equal(carrierPack(['hub/skills/y/SKILL.md', 'hub/agents/sonya.md']).pack, 'hub');
  assert.equal(carrierPack(['hub/skills/y/SKILL.md']).pinPath, 'hub/agents-values.yaml');
  assert.equal(carrierPack(['spoke-base/skills/x/SKILL.md'], 'canary').pack, 'tenants/canary');
  assert.equal(
    carrierPack(['hub/skills/y.md', 'spoke-base/skills/x.md'], 'canary').pinPath,
    'spokes/canary/values.yaml',
  );
  assert.equal(carrierPack([], 'canary').pack, 'tenants/canary');
  // The canary comes from fleet roster.yaml, never from core code (ADR-012 decision 7).
  assert.equal(
    carrierPack(['spoke-base/skills/x/SKILL.md'], 'tenant-c').pinPath,
    'spokes/tenant-c/values.yaml',
  );
  assert.equal(carrierPack(['spoke-base/skills/x/SKILL.md'], ''), null);
  assert.equal(carrierPack(['spoke-base/skills/x/SKILL.md'], '../x'), null);
  assert.equal(carrierPack(['hub/skills/y/SKILL.md'], null).pack, 'hub');
});

test('unknown roster canary: a non-hub lesson is skipped, not settled against a guessed tenant', async () => {
  const { settle, calls } = await build({
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await settle({ canary: async () => '' }), { checked: 1, merged: 0, skipped: 1 });
  assert.equal(calls.getFile.length, 0);
});

test('the canary may be an async loader (requests.loadCanary)', async () => {
  const { settle } = await build({
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await settle({ canary: async () => 'canary' }), {
    checked: 1,
    merged: 1,
    skipped: 0,
  });
});

test('merged PR, pinned build, quiet soak: the lesson becomes merged with the soak reason', async () => {
  const { settle, lessons, lesson, audit, calls } = await build({
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 1, skipped: 0 });
  const after = await lessons.get(lesson.id);
  assert.equal(after.status, 'merged');
  assert.match(after.decisionReason, /canary soak/);
  assert.match(after.decisionReason, /tenants\/canary 2026\.10\.09-1 live, quiet 7 days/);
  assert.equal(after.decidedBy, 'control-api');
  assert.deepEqual(calls.list[0], { kind: 'pack', pack: 'tenants/canary', limit: 20 });
  assert.deepEqual(calls.getFile[0], {
    repo: FLEET.repo,
    path: 'spokes/canary/values.yaml',
    ref: FLEET.base,
  });
  assert.ok(audit.events.some((e) => e.event === 'lesson.decided' && e.data.to === 'merged'));
});

test('the same key filed again after the build is not a quiet soak: the lesson stays proposed', async () => {
  const { settle, lessons, lesson, pool } = await build({
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  pool.rows.push({
    ...pool.rows[0],
    id: 'repeat',
    status: 'new',
    createdAt: new Date(Date.parse(BUILT_AT) + 2 * DAY),
    proposalPr: null,
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await lessons.get(lesson.id)).status, 'proposed');
});

test('a pin that is not this build: the lesson stays proposed', async () => {
  const { settle, lessons, lesson } = await build({
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', OTHER_DIGEST) },
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await lessons.get(lesson.id)).status, 'proposed');
});

test('a build still inside the quiet window, or older than the proposal: the lesson stays proposed', async () => {
  const fresh = await build({
    releaseRows: [canaryRelease({ createdAt: new Date(NOW - 2 * DAY).toISOString() })],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await fresh.settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await fresh.lessons.get(fresh.lesson.id)).status, 'proposed');
  const stale = await build({
    releaseRows: [canaryRelease({ createdAt: new Date(T0 - DAY).toISOString() })],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await stale.settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await stale.lessons.get(stale.lesson.id)).status, 'proposed');
});

test('a PR that is not merged is left untouched', async () => {
  const { settle, lessons, lesson, calls } = await build({
    merged: false,
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await lessons.get(lesson.id)).status, 'proposed');
  assert.equal(calls.getFile.length, 0);
});

test('a hub-only PR soaks against the hub pack and its hub pin', async () => {
  const { settle, lessons, lesson, calls } = await build({
    prFiles: ['hub/skills/y/SKILL.md'],
    releaseRows: [canaryRelease({ pack: 'hub', version: 'hub-2026.10.09' })],
    files: { 'hub/agents-values.yaml': pin('hub', DIGEST) },
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 1, skipped: 0 });
  assert.deepEqual(calls.list[0], { kind: 'pack', pack: 'hub', limit: 20 });
  assert.deepEqual(calls.getFile[0], {
    repo: FLEET.repo,
    path: 'hub/agents-values.yaml',
    ref: FLEET.base,
  });
  assert.match(
    (await lessons.get(lesson.id)).decisionReason,
    /canary soak: hub hub-2026\.10\.09 live/,
  );
});

test('a GitHub error counts as skipped and never throws', async () => {
  const { settle, lessons, lesson } = await build({
    throws: Object.assign(new Error('502 from GitHub'), { status: 502 }),
    releaseRows: [canaryRelease()],
    files: { 'spokes/canary/values.yaml': pin('tenants/canary', DIGEST) },
  });
  assert.deepEqual(await settle(), { checked: 1, merged: 0, skipped: 1 });
  assert.equal((await lessons.get(lesson.id)).status, 'proposed');
});

test('without a GitHub App, a releases store or a fleet repo the sweep is a no-op', async () => {
  const { lessons } = await build({ releaseRows: [], files: {} });
  assert.deepEqual(await lessons.settleMerged({}), { checked: 0, merged: 0, skipped: 0 });
  assert.deepEqual(await lessons.settleMerged(), { checked: 0, merged: 0, skipped: 0 });
});
