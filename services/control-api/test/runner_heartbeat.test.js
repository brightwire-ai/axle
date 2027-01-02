import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { sha256Hex } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { Runners, validateRunnerInput, validateRunnerProgressInput } from '../src/runners.js';
import { SF_COUNTER_EVENTS } from '../src/sf-counters.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: { labels: { 'app.kubernetes.io/part-of': 'axle' } },
  spec: {
    activeDeadlineSeconds: 1800,
    template: { spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'r:1' }] } },
  },
};

const BASE_ENV = {
  HUB_TOKEN: 'h'.repeat(32),
  DB_HOST: 'db.internal',
  DB_PASSWORD: 'secret-db-password',
};

const BASE_CFG = {
  allowedRepos: ['example-org/fleet'],
  timeoutSeconds: 1800,
  heartbeatLeaseSeconds: 300,
  bootstrapTtlSeconds: 900,
  namespace: 'runners',
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
};

const AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create', 'runners:read'],
};

const CARD_URL = 'https://boards.example.com/cards/602001';

const BRIEF_SECRET_MARKER = 'SECRET-BRIEF-BODY-MUST-NOT-LEAK-TO-AUDIT';

function makeInput(overrides = {}) {
  return validateRunnerInput(
    {
      repo: 'example-org/fleet',
      base: 'main',
      branch: 'card/602001-heartbeat',
      title: 'S602 heartbeat test',
      body: `Work description ${BRIEF_SECRET_MARKER}`,
      reason: 'heartbeat lease test',
      card: CARD_URL,
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'README.md', line: 'ok' }] },
      ...overrides,
    },
    { allowedRepos: BASE_CFG.allowedRepos },
  );
}

function build({ config = {}, startMs = Date.parse('2026-12-09T12:00:00Z') } = {}) {
  const pool = new MemPool();
  pool.now = startMs;
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const github = new FakeGitHubApp();
  const fired = [];
  const reporter = {
    fire(runner, status, extra) {
      fired.push({ id: runner.id, status, extra });
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reporter,
    jobTemplate: TEMPLATE,
    now: () => pool.now,
    config: { ...BASE_CFG, ...config },
  });
  return { pool, audit, kube, github, reporter, fired, runners };
}

function bootstrapTokenOf(kube, jobName) {
  const entry = kube.jobs.find((j) => (j.manifest || j).metadata.name === jobName);
  const job = entry.manifest || entry;
  return job.spec.template.spec.containers[0].env.find((e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN')
    .value;
}

test('S602 schema.sql adds last_heartbeat_at idempotently for restarts and fresh installs', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(
    sql,
    /CREATE TABLE IF NOT EXISTS runners\s*\([\s\S]*?last_heartbeat_at\s+timestamptz[\s\S]*?\);/i,
    'CREATE TABLE runners includes last_heartbeat_at',
  );
  assert.match(
    sql,
    /ALTER TABLE runners ADD COLUMN IF NOT EXISTS last_heartbeat_at\s+timestamptz;/i,
    'ALTER TABLE runners adds last_heartbeat_at with IF NOT EXISTS for idempotent startup',
  );
});

test('S602 config.js parses RUNNER_HEARTBEAT_LEASE_SECONDS with default 300 and floor 60', () => {
  const def = loadConfig(BASE_ENV);
  assert.equal(def.runners.heartbeatLeaseSeconds, 300);
  assert.equal(def.softwareFactory.enabled, false);
  assert.equal(def.softwareFactory.readyQueue, false);

  const custom = loadConfig({ ...BASE_ENV, RUNNER_HEARTBEAT_LEASE_SECONDS: '420' });
  assert.equal(custom.runners.heartbeatLeaseSeconds, 420);

  const floored = loadConfig({ ...BASE_ENV, RUNNER_HEARTBEAT_LEASE_SECONDS: '10' });
  assert.equal(floored.runners.heartbeatLeaseSeconds, 60);

  const sfOff = loadConfig({ ...BASE_ENV, SF_READY_QUEUE: 'true' });
  assert.equal(sfOff.softwareFactory.readyQueue, false);

  const sfOn = loadConfig({ ...BASE_ENV, SF_ENABLED: 'true', SF_READY_QUEUE: 'true' });
  assert.equal(sfOn.softwareFactory.enabled, true);
  assert.equal(sfOn.softwareFactory.readyQueue, true);
});

test('S602 validateRunnerProgressInput accepts heartbeat boolean and rejects non-boolean', () => {
  const hb = validateRunnerProgressInput({ heartbeat: true });
  assert.equal(hb.heartbeat, true);
  assert.equal(hb.note, '');
  assert.deepEqual(hb.touched, []);

  const regular = validateRunnerProgressInput({ note: 'step 1' });
  assert.equal(regular.heartbeat, false);
  assert.equal(regular.note, 'step 1');

  assert.throws(
    () => validateRunnerProgressInput({ heartbeat: 'yes' }),
    (err) => err.status === 400 && /heartbeat must be boolean/.test(err.message),
  );
});

test('S602 claim() and progress() stamp last_heartbeat_at; heartbeat-only does not spam audit or reports', async () => {
  const t0 = Date.parse('2026-12-09T12:00:00Z');
  const { pool, audit, fired, runners } = build({ startMs: t0 });
  const rec = await runners.create(makeInput(), AGENT);
  const principal = { kind: 'runner', runnerId: rec.id };

  assert.equal((await runners.get(rec.id)).lastHeartbeatAt ?? null, null);
  await assert.rejects(
    runners.progress(rec.id, validateRunnerProgressInput({ heartbeat: true }), principal),
    (err) => err.status === 409,
    'queued runner rejects heartbeat',
  );

  // Claim stamps initial last_heartbeat_at so a freshly claimed run starts with a live lease.
  pool.now = t0 + 10_000;
  await runners.claim(rec.id, principal);
  const afterClaim = await runners.get(rec.id);
  assert.equal(afterClaim.status, 'running');
  assert.equal(new Date(afterClaim.lastHeartbeatAt).getTime(), t0 + 10_000);

  const auditCountAfterClaim = audit.events.length;
  const firedCountAfterClaim = fired.length;

  // Heartbeat-only post stamps last_heartbeat_at cleanly with zero runner.progress audit events or card reports.
  pool.now = t0 + 70_000;
  const hbRes = await runners.progress(
    rec.id,
    validateRunnerProgressInput({ heartbeat: true }),
    principal,
  );
  assert.equal(hbRes.status, 'running');
  assert.equal(hbRes.heartbeat, true);
  assert.equal(new Date(hbRes.lastHeartbeatAt).getTime(), t0 + 70_000);

  const afterHb = await runners.get(rec.id);
  assert.equal(new Date(afterHb.lastHeartbeatAt).getTime(), t0 + 70_000);
  assert.equal(afterHb.result ?? null, null, 'heartbeat-only does not touch result');
  assert.equal(
    audit.events.filter((e) => e.event === 'runner.progress').length,
    0,
    'heartbeat-only does not emit runner.progress audit events',
  );
  assert.equal(audit.events.length, auditCountAfterClaim);
  assert.equal(fired.length, firedCountAfterClaim, 'heartbeat-only does not fire card reports');

  // Regular progress post also stamps last_heartbeat_at AND preserves checkpoint audit/reporting.
  pool.now = t0 + 130_000;
  const progRes = await runners.progress(
    rec.id,
    validateRunnerProgressInput({
      note: 'checkpoint 1',
      sha: 'abcdef1234567',
      touched: ['README.md'],
    }),
    principal,
  );
  assert.equal(progRes.status, 'running');
  assert.equal(new Date(progRes.lastHeartbeatAt).getTime(), t0 + 130_000);

  const afterProg = await runners.get(rec.id);
  assert.equal(new Date(afterProg.lastHeartbeatAt).getTime(), t0 + 130_000);
  assert.equal(afterProg.result.progress.note, 'checkpoint 1');
  assert.equal(afterProg.result.progress.sha, 'abcdef1234567');
  assert.equal(audit.events.filter((e) => e.event === 'runner.progress').length, 1);
  assert.equal(fired.length, firedCountAfterClaim + 1);
});

test('S602 flag OFF: reclaimStaleHeartbeats and sweep leave stale running rows untouched with zero claimReclaimed events', async () => {
  const t0 = Date.parse('2026-12-09T12:00:00Z');
  for (const sf of [
    undefined,
    { enabled: false, readyQueue: false },
    { enabled: true, readyQueue: false },
    { enabled: false, readyQueue: true },
  ]) {
    const { pool, audit, kube, runners } = build({
      startMs: t0,
      config: { softwareFactory: sf },
    });
    const rec = await runners.create(makeInput(), AGENT);
    await runners.claim(rec.id, { kind: 'runner', runnerId: rec.id });

    // Advance past heartbeatLeaseSeconds (300s) but well below timeoutSeconds (1800s).
    pool.now = t0 + 600_000;
    assert.equal(await runners.reclaimStaleHeartbeats(), 0);
    assert.equal(await runners.sweep(), 0);

    const row = await runners.get(rec.id);
    assert.equal(row.status, 'running', 'stale running row untouched when reclaim switch is off');
    assert.deepEqual(kube.deletedJobs, []);
    assert.equal(
      audit.events.filter((e) => e.event === SF_COUNTER_EVENTS.claimReclaimed).length,
      0,
    );
    assert.equal((await runners.metrics()).claimReclaimed, 0);
  }
});

test('S602 flag ON: stale running row is reclaimed, lease freed, Job deleted, audited (N2), counted; fresh and queued rows left alone', async () => {
  const t0 = Date.parse('2026-12-09T12:00:00Z');
  const { pool, audit, kube, runners } = build({
    startMs: t0,
    config: {
      heartbeatLeaseSeconds: 300,
      timeoutSeconds: 1800,
      softwareFactory: { enabled: true, readyQueue: true },
    },
  });

  // 1. Stale runner on card 602001: claimed at t0, no subsequent heartbeat.
  const stale = await runners.create(makeInput(), AGENT);
  const staleBoot = bootstrapTokenOf(kube, stale.jobName);
  await runners.claim(stale.id, { kind: 'runner', runnerId: stale.id });

  // 2. Fresh runner on card 602002: claimed at t0, heartbeats at t0 + 250s.
  const fresh = await runners.create(
    makeInput({
      branch: 'card/602002-fresh',
      card: 'https://boards.example.com/cards/602002',
    }),
    AGENT,
  );
  await runners.claim(fresh.id, { kind: 'runner', runnerId: fresh.id });

  // 3. Queued runner on card 602003: never claimed yet.
  const queued = await runners.create(
    makeInput({
      branch: 'card/602003-queued',
      card: 'https://boards.example.com/cards/602003',
    }),
    AGENT,
  );

  // Fresh runner sends heartbeat at t0 + 250s.
  pool.now = t0 + 250_000;
  await runners.progress(fresh.id, { heartbeat: true }, { kind: 'runner', runnerId: fresh.id });

  // At t0 + 350s: stale has been silent for 350s (> 300s lease), fresh for 100s (< 300s lease).
  pool.now = t0 + 350_000;
  const reclaimedCount = await runners.sweep();
  assert.equal(reclaimedCount, 1);

  const staleAfter = await runners.get(stale.id);
  assert.equal(staleAfter.status, 'timed-out');
  assert.match(staleAfter.result.error, /heartbeat expired/i);
  assert.equal(
    await runners.lookupBootstrap(sha256Hex(staleBoot)),
    null,
    'bootstrap token invalidated on reclaim',
  );
  assert.deepEqual(kube.deletedJobs, [`runners/${stale.jobName}`], 'Job cleanup attempted');

  // Fresh running row and queued row are untouched.
  assert.equal((await runners.get(fresh.id)).status, 'running');
  assert.equal((await runners.get(queued.id)).status, 'queued');

  // Audit event emitted without secrets, tokens, or brief text (N2).
  const events = audit.events.filter((e) => e.event === SF_COUNTER_EVENTS.claimReclaimed);
  assert.equal(events.length, 1);
  assert.equal(events[0].subject, stale.id);
  assert.equal(events[0].data.cardId, '602001');
  assert.equal(events[0].data.branch, 'card/602001-heartbeat');
  assert.equal(events[0].data.leaseSeconds, 300);
  const serialized = JSON.stringify(events[0]);
  assert.equal(serialized.includes(BRIEF_SECRET_MARKER), false, 'no brief text in audit event');
  assert.equal(serialized.includes(staleBoot), false, 'no bootstrap token in audit event');

  // Metrics counter increments automatically via SF_COUNTER_EVENTS.
  const metrics = await runners.metrics();
  assert.equal(metrics.claimReclaimed, 1);

  // Lease is freed: a new generation on the same (slug, card_id, branch) can now be dispatched!
  const replacement = await runners.create(
    { ...makeInput({ body: 'Updated brief after lease reclaim' }), cardHash: 'reclaimed-v2' },
    AGENT,
  );
  assert.notEqual(replacement.id, stale.id);
  assert.equal(replacement.status, 'queued');
  assert.equal(replacement.dispatchGeneration, 2);
  assert.equal(replacement.supersedesRunnerId, stale.id);
});

test('S602 flag ON: legacy running rows without last_heartbeat_at fall back to claimed_at then created_at', async () => {
  const t0 = Date.parse('2026-12-09T12:00:00Z');
  const { pool, audit, runners } = build({
    startMs: t0,
    config: {
      heartbeatLeaseSeconds: 300,
      softwareFactory: { enabled: true, readyQueue: true },
    },
  });

  // Legacy running row with claimed_at set but last_heartbeat_at null.
  const recClaimed = await runners.create(makeInput(), AGENT);
  await runners.claim(recClaimed.id, { kind: 'runner', runnerId: recClaimed.id });
  pool.tables.runners.find((r) => r.id === recClaimed.id).last_heartbeat_at = null;

  // Legacy running row with both last_heartbeat_at and claimed_at null (falls back to created_at).
  const recCreated = await runners.create(
    makeInput({
      branch: 'card/602004-created-fallback',
      card: 'https://boards.example.com/cards/602004',
    }),
    AGENT,
  );
  const createdRow = pool.tables.runners.find((r) => r.id === recCreated.id);
  createdRow.status = 'running';
  createdRow.claimed_at = null;
  createdRow.last_heartbeat_at = null;

  // Still inside lease window (200s < 300s): neither reclaimed.
  pool.now = t0 + 200_000;
  assert.equal(await runners.reclaimStaleHeartbeats(), 0);

  // Past lease window (350s > 300s): both reclaimed.
  pool.now = t0 + 350_000;
  assert.equal(await runners.reclaimStaleHeartbeats(), 2);
  assert.equal((await runners.get(recClaimed.id)).status, 'timed-out');
  assert.equal((await runners.get(recCreated.id)).status, 'timed-out');
  assert.equal(audit.events.filter((e) => e.event === SF_COUNTER_EVENTS.claimReclaimed).length, 2);
  assert.equal((await runners.metrics()).claimReclaimed, 2);
});
