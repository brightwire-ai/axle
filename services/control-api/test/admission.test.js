// Atomic runner admission (agent runner work topology plan, unit 1; PRD agent-runner-work-topology
// F3, F4, F13, F21-state, F22, N1). Covers the active lease (slug, card_id, branch),
// idempotent and refused concurrent dispatch, supersession, lease expiry, the
// idempotent DDL and its backfill, and the cancel seam (authorization, reason, checkpoint hook).
//
// The default rig is the suite's real query path (MemPool) with the full Runners stack — no mocking
// of admission or the create path. Set ADMISSION_TEST_DATABASE_URL to a throwaway Postgres and the
// DDL/migration, backfill and 100-dispatch tests also run against the real database, where the
// partial unique index runners_active_lease_idx is enforced by the engine itself.

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import pg from 'pg';
import {
  admitExecution,
  RUNNER_ACTIVE_STATES,
  resolveDispatchOwner,
  resolveLeaseCollision,
  resolveUniqueViolation,
} from '../src/admission.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db.js';
import { GitHubClient } from '../src/github.js';
import { HubPlanka } from '../src/hub-planka.js';
import {
  canonicalIssueRef,
  coordinateIssuePickup,
  evaluateIssueClaim,
  IssueOwnershipCoordinator,
  issueFromTrustedCardMetadata,
  ownerIdentityForPrincipal,
} from '../src/issue-ownership.js';
import { Runners, validateRunnerInput } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};
const REPO = 'example-org/fleet';
const CARD_ID = '4242';
const CARD = `https://boards.example.test/cards/${CARD_ID}`;
// The engineering seat dispatches (plan 5.1); the owner map below derives the same seat from it.
const AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create'],
};
const CFG = {
  namespace: 'runners',
  allowedRepos: [REPO],
  timeoutSeconds: 1800,
  bootstrapTtlSeconds: 900,
  controlApiUrl: 'http://control-api:8080',
  hubSlug: 'hub',
  llm: { enabled: true },
};

// One card body. `variant` changes a middle BRIEF line (a different normalized hash) while keeping
// the first line — the derived title, and so the card branch — identical: two briefs of one lease.
function cardText(variant = '') {
  return [
    '## BRIEF',
    'Write the release note for the card.',
    variant,
    'Source: example-org/fleet:docs/status/note.md',
    '## SCOPE',
    `repo: ${REPO}`,
    'base: main',
    'owns:',
    '- docs/**',
    'agent: engineering',
    '## VERIFY',
    '- the note names the card',
    '## BUDGET',
    'budget_usd: 8',
    'timeout_seconds: 900',
    'tier: budget',
    'runner: coding',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

/**
 * The full dispatch rig: real Runners, real query path (MemPool), a Planka card client whose text
 * `texts` serves in call order (so a concurrent pair can carry two different briefs of one card),
 * a reporter that records every fire, and the optional cancel checkpoint hook.
 */
function setup({ texts = [cardText()], cancelCheckpoint = null, pool = new MemPool() } = {}) {
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const reporter = {
    fired: [],
    fire(r, status, extra = {}) {
      this.fired.push({ id: r.id, status, extra });
    },
  };
  let read = 0;
  const cards = {
    calls: [],
    async call(slug, tool, args) {
      this.calls.push({ slug, tool, args });
      if (tool === 'planka_create_comment') return { item: { id: 'c1' } };
      if (tool !== 'planka_get_card') throw new Error('Card not found');
      const text = texts[Math.min(read++, texts.length - 1)];
      return { item: { id: args.cardId, description: text } };
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards,
    reporter,
    jobTemplate: TEMPLATE,
    config: CFG,
    cancelCheckpoint,
  });
  return { pool, audit, kube, cards, reporter, runners };
}

const realDbUrl = () => process.env.ADMISSION_TEST_DATABASE_URL || '';

// ---------------------------------------------------------------- F3: the atomic lease

test('F3/T1: 100 concurrent identical dispatches of one card create one runner row and one Job; every response names the same runner and the losers emit nothing', async () => {
  const { pool, audit, kube, reporter, runners } = setup();
  const outs = await Promise.all(
    Array.from({ length: 100 }, () => runners.dispatchCard({ card: CARD }, AGENT)),
  );
  assert.equal(new Set(outs.map((o) => o.id)).size, 1, 'every response names the one runner');
  assert.equal(pool.tables.runners.length, 1, 'one runner row');
  assert.equal(kube.jobs.length, 1, 'one Job');
  assert.equal(
    new Set(pool.tables.runners.map((r) => r.bootstrap_hash)).size,
    1,
    'one bootstrap token hash',
  );
  assert.equal(
    audit.events.filter((e) => e.event === 'runner.created').length,
    1,
    'no duplicate audit create event',
  );
  assert.equal(
    reporter.fired.filter((f) => f.status === 'queued').length,
    1,
    'no duplicate queued report',
  );
  const one = outs[0];
  assert.equal(one.status, 'queued');
  assert.equal(one.dispatchGeneration, 1);
  assert.equal(one.dispatchOwner, 'engineering');
  assert.equal(one.supersedesRunnerId, null);
  // the active lease states are exactly the index's predicate
  assert.deepEqual([...RUNNER_ACTIVE_STATES], ['queued', 'running', 'partial']);
});

test('F3: a smaller concurrent pair behaves the same — two identical dispatches, one row, one Job', async () => {
  const { pool, kube, runners } = setup();
  const outs = await Promise.all([
    runners.dispatchCard({ card: CARD }, AGENT),
    runners.dispatchCard({ card: CARD }, AGENT),
  ]);
  assert.equal(outs[0].id, outs[1].id);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});

// ---------------------------------------------------------------- F4: idempotency, changed briefs, supersession

test('F4: a concurrent changed brief for the same lease is refused with 409 and emits nothing on the losing side', async () => {
  const { pool, audit, kube, reporter, runners } = setup({
    texts: [cardText(), cardText('Name the QA reviewer in the note.')],
  });
  const settled = await Promise.allSettled([
    runners.dispatchCard({ card: CARD }, AGENT),
    runners.dispatchCard({ card: CARD }, AGENT),
  ]);
  const ok = settled.filter((s) => s.status === 'fulfilled');
  const refused = settled.filter((s) => s.status === 'rejected');
  assert.equal(ok.length, 1, 'exactly one admission wins the generation');
  assert.equal(refused.length, 1, 'the changed brief is refused, not joined');
  assert.equal(refused[0].reason.status, 409);
  assert.match(refused[0].reason.message, /different brief/);
  assert.match(refused[0].reason.message, /transition the generation/);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
  assert.equal(
    audit.events.filter((e) => e.event === 'runner.created').length,
    1,
    'the losing side writes no audit line',
  );
  assert.equal(reporter.fired.length, 1, 'the losing side posts no report');
});

test('F4: the next admitted generation records supersedes_runner_id; a changed card after a terminal run starts it', async () => {
  const { pool, runners } = setup({
    texts: [
      cardText(),
      cardText('Add a follow-up section for generation 2.'),
      cardText('Name the QA reviewer in generation 3.'),
    ],
  });
  const first = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(first.dispatchGeneration, 1);
  assert.equal(first.supersedesRunnerId, null);
  // the run finishes
  pool.tables.runners.find((r) => r.id === first.id).status = 'succeeded';
  const second = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(second.branch, first.branch, 'one branch per card across generations (F16)');
  assert.equal(second.dispatchGeneration, 2);
  assert.equal(
    second.supersedesRunnerId,
    first.id,
    'the next generation records what it supersedes',
  );
  // an edited card also starts the next generation on the same branch
  pool.tables.runners.find((r) => r.id === second.id).status = 'failed';
  const edited = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(edited.dispatchGeneration, 3);
  assert.equal(edited.supersedesRunnerId, second.id);
  assert.equal(edited.branch, first.branch);
});

test('F4: a sequential identical dispatch of an active card returns that runner and does not start a generation', async () => {
  const { pool, kube, runners } = setup();
  const first = await runners.dispatchCard({ card: CARD }, AGENT);
  const second = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(second.id, first.id);
  assert.equal(second.dispatchGeneration, 1);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});

test('F4/N4: the lease is tenant-scoped — the same card and branch on two tenants are two leases', async () => {
  const { pool, runners } = setup();
  const input = () =>
    validateRunnerInput(
      {
        repo: REPO,
        title: 'docs: same card, two tenants',
        body: 'Source: example-org/fleet:docs/status/note.md',
        reason: 'lease scoping',
        card: CARD,
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/a.md', content: 'x\n' }] },
      },
      { allowedRepos: [REPO], llmEnabled: false },
    );
  const a = await runners.create(
    input(),
    { kind: 'hub-agent', slug: 'hub', persona: 'engineering' },
    { slug: 'alpha' },
  );
  const b = await runners.create(
    input(),
    { kind: 'hub-agent', slug: 'hub', persona: 'engineering' },
    { slug: 'beta' },
  );
  assert.notEqual(a.id, b.id);
  assert.equal(a.branch, b.branch, 'both resolve the same card branch');
  assert.equal(a.dispatchGeneration, 1);
  assert.equal(b.dispatchGeneration, 1);
  assert.equal(pool.tables.runners.length, 2);
});

// ---------------------------------------------------------------- T5: lease expiry

test('T5: a crashed lease expires to a terminal report before the card is reusable', async () => {
  const { pool, reporter, runners } = setup();
  const first = await runners.dispatchCard({ card: CARD }, AGENT);
  assert.equal(first.status, 'queued');
  // the Job never claims: past the card's 900 s timeout the sweep terminalizes the row and reports
  pool.now = Date.now() + 901 * 1000;
  assert.equal(await runners.sweep(), 1);
  assert.equal((await runners.get(first.id)).status, 'timed-out');
  assert.ok(
    reporter.fired.some((f) => f.id === first.id && f.status === 'timed-out'),
    'the expiry produces a terminal report',
  );
  pool.now = null;
  // the terminal row is outside the active lease index: an acknowledged retry of the timed-out runner is admitted once
  const second = await runners.dispatchCard(
    {
      card: CARD,
      submission: { acknowledged: true, runnerId: first.id, transport: 'response' },
    },
    AGENT,
  );
  assert.notEqual(second.id, first.id);
  assert.equal(second.dispatchGeneration, 2);
  assert.equal(second.supersedesRunnerId, first.id);
  assert.equal(second.branch, first.branch);
  // and the report order shows the terminal report landed before the reuse
  const states = reporter.fired.map((f) => f.status);
  assert.deepEqual(states, ['queued', 'timed-out', 'queued']);
});

// ---------------------------------------------------------------- F13: synchronous refusal, zero spend

test('F13: invalid work is rejected synchronously — no row, no Job, no audit line, no report, no tokens', async () => {
  const { pool, audit, kube, reporter, runners } = setup();
  const policies = { [REPO]: { paths: ['docs/**'], ops: ['write'] } };
  const outside = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: out of policy',
      body: 'Source: example-org/fleet:docs/status/note.md',
      reason: 'gate order',
      task: { kind: 'llm', brief: 'x'.repeat(40) },
    },
    { allowedRepos: [REPO], llmEnabled: true, repoPolicies: policies },
  );
  outside.owns = ['services/control-api/src/schema.sql'];
  await assert.rejects(
    runners.create(outside, AGENT),
    (e) => e.status === 403 && /refused before a job was started/.test(e.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
  assert.equal(audit.events.filter((e) => e.event === 'runner.created').length, 0);
  assert.equal(reporter.fired.length, 0);
});

// ---------------------------------------------------------------- admission unit level

test('admitExecution: a losing racer whose winner inserted nothing admits afresh; resolveUniqueViolation answers 23505 from the index', async () => {
  const pool = new MemPool();
  const scope = { slug: 'hub', cardId: '1', branch: 'card/1-x', cardHash: 'h1' };
  // the winner's insert fails before any row exists: the waiter resolves against nothing and admits fresh
  const first = admitExecution(pool, scope, async () => {
    await new Promise((r) => setTimeout(r, 10));
    throw new Error('fetch refused before the row');
  });
  const second = admitExecution(pool, scope, async ({ generation }) => ({ id: 'r2', generation }));
  const [a, b] = await Promise.allSettled([first, second]);
  assert.equal(a.status, 'rejected', 'the winner that never inserted fails its own caller');
  assert.equal(b.status, 'fulfilled', 'the waiter retries and admits');
  assert.equal(b.value.kind, 'admitted');
  assert.equal(b.value.runner.id, 'r2');

  // the index backstop: a cross-process 23505 is answered with the winner (same brief) or refused (changed brief)
  await pool.query(
    `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, status, card_id, card_hash, dispatch_generation, dispatch_owner)
     VALUES ('r9','hub','hub-agent:engineering','example-org/fleet','main','card/9-x','t','b','{}','r','queued','9','h9',1,'engineering')`,
  );
  const boom = (constraint) =>
    Object.assign(new Error('duplicate key'), { code: '23505', constraint });
  assert.equal(
    await resolveUniqueViolation(pool, boom('runners_active_lease_idx'), {
      slug: 'hub',
      cardId: '9',
      branch: 'card/9-x',
      cardHash: 'h9',
    }),
    'r9',
  );
  await assert.rejects(
    resolveUniqueViolation(pool, boom('runners_active_lease_idx'), {
      slug: 'hub',
      cardId: '9',
      branch: 'card/9-x',
      cardHash: 'h10',
    }),
    (e) => e.status === 409 && /different brief/.test(e.message),
  );
  await assert.rejects(
    resolveUniqueViolation(pool, boom('runners_active_lease_idx'), {
      slug: 'hub',
      cardId: '9',
      branch: 'card/9-x',
      cardHash: null,
    }),
    (e) => e.status === 409,
  );
  // any other failure is rethrown, not swallowed
  await assert.rejects(
    resolveUniqueViolation(pool, new Error('relation does not exist'), {
      slug: 'hub',
      cardId: '9',
      branch: 'card/9-x',
    }),
    /relation does not exist/,
  );
  // and a 23505 on another constraint never reaches the lease resolution
  await assert.rejects(
    resolveUniqueViolation(pool, boom('runners_bootstrap_hash_key'), {
      slug: 'hub',
      cardId: '9',
      branch: 'card/9-x',
    }),
    /duplicate key/,
  );
});

test('resolveLeaseCollision: same brief hands back the active row; a changed brief is refused; no active row resolves to null', async () => {
  const pool = new MemPool();
  assert.equal(
    await resolveLeaseCollision(pool, {
      slug: 'hub',
      cardId: '5',
      branch: 'card/5-x',
      cardHash: 'h5',
    }),
    null,
    'nothing active',
  );
  await pool.query(
    `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, status, card_id, card_hash, dispatch_generation, dispatch_owner)
     VALUES ('r5','hub','hub-agent:engineering','example-org/fleet','main','card/5-x','t','b','{}','r','running','5','h5',1,'engineering')`,
  );
  const active = await resolveLeaseCollision(pool, {
    slug: 'hub',
    cardId: '5',
    branch: 'card/5-x',
    cardHash: 'h5',
  });
  assert.equal(active.id, 'r5');
  await assert.rejects(
    resolveLeaseCollision(pool, { slug: 'hub', cardId: '5', branch: 'card/5-x', cardHash: 'h6' }),
    (e) => e.status === 409,
  );
});

// ---------------------------------------------------------------- dispatch owner (F2) and backfill

test('F2: resolveDispatchOwner maps the requester to its seat — engineering unless the requester names main (plan 4.8)', () => {
  assert.equal(resolveDispatchOwner('hub-agent:engineering'), 'engineering');
  assert.equal(resolveDispatchOwner('tenant:canary/engineering'), 'engineering');
  assert.equal(
    resolveDispatchOwner('hub-agent:deployment'),
    'engineering',
    'an unrecognized persona is Engineering-owned routing',
  );
  assert.equal(resolveDispatchOwner('tenant:canary/francisco-finance'), 'engineering');
  assert.equal(resolveDispatchOwner('human:casey@example.test via mcp-axle'), 'engineering');
  assert.equal(resolveDispatchOwner('hub-agent:main'), 'main');
  assert.equal(resolveDispatchOwner('tenant:canary/main'), 'main');
  assert.equal(resolveDispatchOwner('hub'), 'main', 'the hub token acts for the accountable owner');
  assert.equal(resolveDispatchOwner(''), 'engineering');
});

// ---------------------------------------------------------------- DDL: idempotency and backfill

test("DDL: the lease columns, the partial unique index and the later units' tables land idempotently; the backfill is guarded", () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  for (const col of [
    'dispatch_generation',
    'dispatch_owner',
    'supersedes_runner_id',
    'check_fix_rounds',
    'continuations',
    'question',
  ]) {
    assert.match(
      sql,
      new RegExp(`ALTER TABLE runners ADD COLUMN IF NOT EXISTS ${col}\\s`),
      `migration for ${col}`,
    );
  }
  // the lease key and its active-set predicate (P1): queued | running | partial, cardless rows never match
  assert.match(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS runners_active_lease_idx\s+ON runners \(slug, card_id, branch\)\s+WHERE card_id IS NOT NULL AND status IN \('queued', 'running', 'partial'\)/,
  );
  // the ledger's new states are named on the status column
  assert.match(
    sql,
    /-- queued \| running \| succeeded \| failed \| timed-out \| cancelled \| needs-input \| partial/,
  );
  // later units' tables, landed in the same pass
  for (const table of ['runner_outbox', 'review_findings', 'tenant_runner_limits']) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s`), `table ${table}`);
  }
  for (const col of [
    'route',
    'reason',
    'dispatch_owner',
    'dispatch_generation',
    'model_tier',
    'coordination_tokens',
    'execution_tokens',
    'lifecycle',
  ]) {
    assert.match(
      sql,
      new RegExp(`ALTER TABLE telemetry ADD COLUMN IF NOT EXISTS ${col}\\s`),
      `telemetry column ${col}`,
    );
  }
  // backfill: existing rows are generation 1 (the column default), superseding nothing, owner from the requester
  assert.match(sql, /UPDATE runners SET dispatch_owner = CASE/);
  assert.match(
    sql,
    /WHEN requester LIKE '%:engineering' OR requester LIKE '%\/engineering' THEN 'engineering'/,
  );
  assert.match(
    sql,
    /WHEN requester LIKE '%:main' OR requester LIKE '%\/main' OR requester = 'hub' THEN 'main'/,
  );
  assert.match(sql, /WHERE dispatch_owner IS NULL OR dispatch_owner = ''/);
  // idempotency: no bare CREATE TABLE / CREATE INDEX / ADD COLUMN anywhere in the file
  assert.doesNotMatch(sql, /^CREATE TABLE (?!IF NOT EXISTS)/m);
  assert.doesNotMatch(sql, /^CREATE (?:UNIQUE )?INDEX (?!IF NOT EXISTS)/m);
  assert.doesNotMatch(sql, /^ALTER TABLE \w+ ADD COLUMN (?!IF NOT EXISTS)/m);
});

test('backfill (functional): a row from before the columns exists counts as generation 1 and is handed an owner', async () => {
  const { pool, runners } = setup();
  // a legacy row: no dispatch columns, as an operator's database would hold before this migration
  pool.tables.runners.push({
    id: 'legacy-1',
    slug: 'hub',
    requester: 'hub-agent:deployment',
    repo: REPO,
    base: 'main',
    branch: 'card/4242-legacy',
    title: 't',
    body: '',
    task: {},
    reason: 'r',
    status: 'succeeded',
    card_id: '4242',
    card_hash: null,
    created_at: new Date(),
    _seq: 0,
  });
  const next = await runners.dispatchCard({ card: CARD }, AGENT);
  // the legacy row counts as generation 1 (the column default); the dispatch is generation 2 on the
  // branch the legacy row left (resolveBranch reuses it), superseding the legacy run
  assert.equal(next.dispatchGeneration, 2);
  assert.equal(next.supersedesRunnerId, 'legacy-1');
  // the JS owner map mirrors the SQL backfill CASE: deployment is engineering-owned
  assert.equal(resolveDispatchOwner('hub-agent:deployment'), 'engineering');
});

// ---------------------------------------------------------------- F22: the cancel seam

test('F22: the cancel seam refuses tenant and bootstrap tokens, other hub-agent personas and humans; accepts the hub token and the dispatch owner with a reason', async () => {
  const order = [];
  const kube = new FakeKube();
  const { pool, audit, runners } = setup({
    cancelCheckpoint: async () => {
      order.push(`checkpoint:${kube.deletedJobs.length}`);
    },
  });
  // reset to the recording kube so the hook can observe the deletion order
  runners.kube = kube;
  const input = () =>
    validateRunnerInput(
      {
        repo: REPO,
        title: 'docs: cancel seam',
        body: 'Source: example-org/fleet:docs/status/note.md',
        reason: 'cancel seam',
        card: CARD,
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/a.md', content: 'x\n' }] },
      },
      { allowedRepos: [REPO], llmEnabled: false },
    );
  const rec = await runners.create(input(), AGENT);

  await assert.rejects(
    runners.cancel(rec.id, { kind: 'tenant', slug: 'hub' }),
    (e) => e.status === 403 && /tenant tokens cannot cancel runners/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, { kind: 'runner', runnerId: rec.id, slug: 'hub' }),
    (e) => e.status === 403 && /bootstrap tokens cannot cancel runners/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, {
      kind: 'hub-agent',
      slug: 'hub',
      persona: 'deployment',
      scopes: ['runners:create'],
    }),
    (e) => e.status === 403 && /hub token required/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, {
      kind: 'hub-agent',
      slug: 'hub',
      persona: 'main',
      scopes: ['runners:create'],
    }),
    (e) => e.status === 403 && /hub token required/.test(e.message),
    'only the dispatch owner seat cancels',
  );
  await assert.rejects(
    runners.cancel(rec.id, {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'casey@brightwire.ai',
    }),
    (e) => e.status === 403 && /hub token required/.test(e.message),
    'a human cancels through the hub token',
  );
  assert.equal(kube.jobs.length, 1, 'the runner was created once');
  assert.equal(kube.deletedJobs.length, 0, 'nothing was deleted while refusing');

  // the hub token, no reason (merged #1062 callers): unchanged result shape
  const done = await runners.cancel(rec.id, { kind: 'hub' });
  assert.equal(done.status, 'cancelled');
  assert.equal(done.result.error, 'cancelled by hub');
  assert.deepEqual(kube.deletedJobs, [`runners/${rec.jobName}`]);
  assert.deepEqual(order, ['checkpoint:0'], 'the checkpoint hook ran before the Job was deleted');
  const ev = audit.events.find((e) => e.event === 'runner.cancelled');
  assert.equal(ev.actor, 'hub');
  assert.equal(ev.data.reason, null);
  // a second cancel returns the record and neither deletes the Job nor runs the hook again
  const again = await runners.cancel(rec.id, { kind: 'hub' }, { reason: 'again' });
  assert.equal(again.id, rec.id);
  assert.equal(kube.deletedJobs.length, 1);
  assert.deepEqual(order, ['checkpoint:0']);

  // the dispatch owner (engineering persona on an engineering-owned generation) cancels with a reason
  const rec2 = await runners.create(
    validateRunnerInput(
      {
        repo: REPO,
        title: 'docs: cancel seam 2',
        body: 'Source: example-org/fleet:docs/status/note.md',
        reason: 'cancel test 2',
        card: 'https://boards.example.test/cards/4243',
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/a.md', content: 'x\n' }] },
      },
      { allowedRepos: [REPO], llmEnabled: false },
    ),
    AGENT,
  );
  assert.equal(rec2.dispatchOwner, 'engineering');
  const done2 = await runners.cancel(
    rec2.id,
    { kind: 'hub-agent', slug: 'hub', persona: 'engineering', scopes: ['runners:create'] },
    { reason: 'the brief pointed the wrong way' },
  );
  assert.equal(done2.status, 'cancelled');
  assert.equal(done2.result.cancelledBy, 'hub-agent:engineering');
  assert.equal(done2.result.reason, 'the brief pointed the wrong way');
  assert.equal(done2.result.error, 'cancelled by hub');
  const ev2 = audit.events.filter((e) => e.event === 'runner.cancelled').at(-1);
  assert.equal(ev2.actor, 'hub-agent:engineering');
  assert.equal(ev2.data.reason, 'the brief pointed the wrong way');
  assert.equal(ev2.data.dispatchOwner, 'engineering');
  assert.deepEqual(
    order,
    ['checkpoint:0', 'checkpoint:1'],
    'the second cancel checkpointed before its Job deletion',
  );

  // terminal rows are 409
  const rec3 = await runners.create(
    validateRunnerInput(
      {
        repo: REPO,
        title: 'docs: cancel seam 3',
        body: 'Source: example-org/fleet:docs/status/note.md',
        reason: 'cancel test 3',
        card: 'https://boards.example.test/cards/4244',
        task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/a.md', content: 'x\n' }] },
      },
      { allowedRepos: [REPO], llmEnabled: false },
    ),
    AGENT,
  );
  pool.tables.runners.find((r) => r.id === rec3.id).status = 'succeeded';
  await assert.rejects(
    runners.cancel(rec3.id, { kind: 'hub' }, { reason: 'x' }),
    (e) => e.status === 409 && /already succeeded/.test(e.message),
  );
  // an unknown id is 404
  await assert.rejects(
    runners.cancel('00000000-0000-4000-8000-000000000000', { kind: 'hub' }, { reason: 'x' }),
    (e) => e.status === 404,
  );
});

test('F22: with no checkpoint hook wired the seam is a no-op and the cancel still stops the Job', async () => {
  const { pool, kube, runners } = setup();
  const input = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: cancel without a hook',
      body: 'Source: example-org/fleet:docs/status/note.md',
      reason: 'cancel seam',
      card: CARD,
      task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/a.md', content: 'x\n' }] },
    },
    { allowedRepos: [REPO], llmEnabled: false },
  );
  const rec = await runners.create(input, AGENT);
  const done = await runners.cancel(rec.id, { kind: 'hub' }, { reason: 'stop' });
  assert.equal(done.status, 'cancelled');
  assert.deepEqual(kube.deletedJobs, [`runners/${rec.jobName}`]);
  assert.equal(pool.tables.runners.find((r) => r.id === rec.id).status, 'cancelled');
});

// ---------------------------------------------------------------- the real database (opt-in)

test('real database: the DDL migrates idempotently, the backfill fills owners, and 100 concurrent dispatches hold one lease', {
  skip: realDbUrl() ? false : 'set ADMISSION_TEST_DATABASE_URL to a throwaway Postgres to run this',
}, async () => {
  const url = realDbUrl();
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  const slug = `at${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  const cardId = String(Date.now());
  const card = `https://boards.example.test/cards/${cardId}`;
  try {
    // idempotent migration, twice
    await pool.query(`INSERT INTO tenants (slug) VALUES ($1)`, [slug]);
    await migrate(pool);
    await migrate(pool);
    // the partial unique index exists over the lease key with its active-set predicate
    const idx = await pool.query(
      `SELECT indexdef FROM pg_indexes WHERE indexname = 'runners_active_lease_idx'`,
    );
    assert.match(
      idx.rows[0].indexdef,
      /UNIQUE INDEX runners_active_lease_idx ON (public\.)?runners USING btree \(slug, card_id, branch\)/,
    );
    assert.match(
      idx.rows[0].indexdef,
      /WHERE \(card_id IS NOT NULL AND status IN \('queued'/,
      'the partial predicate covers the active set',
    );
    // backfill: a legacy row (owner NULL) gets its owner from the requester on the next pass
    await pool.query(
      `INSERT INTO runners (id, slug, requester, repo, base, branch, title, body, task, reason, status, card_id)
       VALUES ($1,$2,'hub-agent:deployment',$3,'main',$4,'t','{}','{}','r','succeeded',$5)`,
      [`r-${slug}-legacy`, slug, REPO, `card/${cardId}-legacy`, cardId],
    );
    await migrate(pool);
    const legacy = await pool.query(
      `SELECT dispatch_generation, dispatch_owner, supersedes_runner_id FROM runners WHERE id = $1`,
      [`r-${slug}-legacy`],
    );
    assert.equal(
      Number(legacy.rows[0].dispatch_generation),
      1,
      'existing rows backfill as generation 1',
    );
    assert.equal(legacy.rows[0].dispatch_owner, 'engineering');
    assert.equal(legacy.rows[0].supersedes_runner_id, null);

    // 100 concurrent identical dispatches against the real engine: one row, one Job, one identity
    const kube = new FakeKube();
    const audit = new FakeAudit();
    const reporter = {
      fired: [],
      fire(r, status) {
        this.fired.push({ id: r.id, status });
      },
    };
    const cards = {
      async call(_s, tool, args) {
        if (tool === 'planka_get_card')
          return { item: { id: args.cardId, description: cardText() } };
        throw new Error('unexpected tool');
      },
    };
    const runners = new Runners({
      pool,
      kube,
      audit,
      github: new FakeGitHubApp(),
      cards,
      reporter,
      jobTemplate: TEMPLATE,
      config: CFG,
    });
    const outs = await Promise.all(
      Array.from({ length: 100 }, () => runners.dispatchCard({ card }, AGENT, { slug })),
    );
    assert.equal(new Set(outs.map((o) => o.id)).size, 1, 'every response names the one runner');
    const rows = await pool.query(
      `SELECT count(*)::int AS n FROM runners WHERE slug = $1 AND card_id = $2`,
      [slug, cardId],
    );
    assert.equal(rows.rows[0].n, 2, 'the legacy row plus exactly one admitted execution');
    const active = await pool.query(
      `SELECT count(*)::int AS n FROM runners WHERE slug = $1 AND card_id = $2 AND status IN ('queued','running','partial')`,
      [slug, cardId],
    );
    assert.equal(active.rows[0].n, 1, 'exactly one active lease row');
    assert.equal(kube.jobs.length, 1);
  } finally {
    await pool.query(`DELETE FROM runners WHERE slug = $1`, [slug]).catch(() => {});
    await pool
      .query(`DELETE FROM issue_ownership_reservations WHERE slug = $1`, [slug])
      .catch(() => {});
    await pool.query(`DELETE FROM tenants WHERE slug = $1`, [slug]).catch(() => {});
    await pool.end();
  }
});

// ---------------------------------------------------------------- #2408: write-time issue ownership & duplicate-work prevention

class PostgresRacePool extends MemPool {
  constructor(tables = {}) {
    super({ issue_ownership_reservations: [], ...tables });
    this._txQueue = Promise.resolve();
    this._txActive = false;
    this._insertQueue = Promise.resolve();
  }

  async connect() {
    const self = this;
    let releaseLock = () => {};
    let acquired = false;
    return {
      async query(sql, args = []) {
        const norm = sql.replace(/\s+/g, ' ').trim().toUpperCase();
        if (norm === 'BEGIN') {
          const prev = self._txQueue;
          self._txQueue = new Promise((r) => {
            releaseLock = r;
          });
          await prev;
          acquired = true;
          self._snapshot = structuredClone(self.tables);
          self._txActive = true;
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'COMMIT') {
          self._snapshot = null;
          self._txActive = false;
          if (acquired) {
            acquired = false;
            releaseLock();
          }
          return { rows: [], rowCount: 0 };
        }
        if (norm === 'ROLLBACK') {
          if (self._snapshot) self.tables = self._snapshot;
          self._snapshot = null;
          self._txActive = false;
          if (acquired) {
            acquired = false;
            releaseLock();
          }
          return { rows: [], rowCount: 0 };
        }
        return self.query(sql, args);
      },
      release() {
        if (acquired) {
          if (self._txActive && self._snapshot) self.tables = self._snapshot;
          self._snapshot = null;
          self._txActive = false;
          acquired = false;
          releaseLock();
        }
      },
    };
  }

  _runInsertAtomic(fn) {
    const next = this._insertQueue.then(fn, fn);
    this._insertQueue = next.catch(() => {});
    return next;
  }

  async query(sql, args = []) {
    const s = sql.replace(/\s+/g, ' ').trim().replace(/;$/, '');
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(s)) return { rows: [], rowCount: 0 };
    if (/^INSERT INTO runners\b/i.test(s)) {
      return this._runInsertAtomic(async () => {
        const res = await super.query(sql, args);
        const inserted = this.tables.runners.at(-1);
        const conflictLease = this.tables.runners
          .slice(0, -1)
          .find(
            (r) =>
              inserted.card_id != null &&
              r.card_id === inserted.card_id &&
              r.slug === inserted.slug &&
              r.branch === inserted.branch &&
              ['queued', 'running', 'partial'].includes(r.status),
          );
        if (conflictLease) {
          this.tables.runners.pop();
          throw Object.assign(new Error('duplicate lease'), {
            code: '23505',
            constraint: 'runners_active_lease_idx',
          });
        }
        const conflictIssue = this.tables.runners
          .slice(0, -1)
          .find(
            (r) =>
              inserted.canonical_issue != null &&
              r.canonical_issue === inserted.canonical_issue &&
              r.slug === inserted.slug &&
              ['queued', 'running', 'partial'].includes(r.status),
          );
        if (conflictIssue) {
          this.tables.runners.pop();
          throw Object.assign(new Error('duplicate canonical issue'), {
            code: '23505',
            constraint: 'runners_active_issue_idx',
          });
        }
        return res;
      });
    }
    if (/^INSERT INTO issue_ownership_reservations\b/i.test(s)) {
      return this._runInsertAtomic(async () => {
        const res = await super.query(sql, args);
        const inserted = this.tables.issue_ownership_reservations.at(-1);
        const conflict = this.tables.issue_ownership_reservations
          .slice(0, -1)
          .find(
            (r) =>
              r.slug === inserted.slug &&
              r.canonical_issue === inserted.canonical_issue &&
              ['reserved', 'active'].includes(r.status),
          );
        if (conflict) {
          this.tables.issue_ownership_reservations.pop();
          throw Object.assign(new Error('duplicate issue reservation'), {
            code: '23505',
            constraint: 'issue_ownership_active_idx',
          });
        }
        return res;
      });
    }
    return super.query(sql, args);
  }
}

function issueRig({
  issueState = 'open',
  labels = [],
  comments = [],
  pulls = [],
  initialCards = [],
  authority = 'verified',
  acceptedAt = null,
} = {}) {
  const pool = new PostgresRacePool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const reporter = {
    fired: [],
    fire(r, status) {
      this.fired.push({ id: r.id, status });
    },
  };
  const state = {
    issueState,
    labels: [...labels],
    comments: [...comments],
    pulls: [...pulls],
    cards: new Map(initialCards.map((c) => [String(c.id), structuredClone(c)])),
    handoffs: [],
    createdCardIds: [],
    nextCardId: 9001,
  };
  const github = {
    async getIssue(_repo, number) {
      if (state.failIssueRead) throw new Error('github issue lookup unavailable');
      return {
        number,
        state: state.issueState,
        labels: [...state.labels],
      };
    },
    async listIssueComments(_repo, _number, { perPage = 100, page = 1 } = {}) {
      if (state.failIssueRead) throw new Error('github issue comments unavailable');
      const start = (page - 1) * perPage;
      return state.comments.slice(start, start + perPage);
    },
    async listPullRequests(_repo, { perPage = 100, page = 1 } = {}) {
      if (state.failPullsRead) throw new Error('github pulls lookup unavailable');
      const start = (page - 1) * perPage;
      return state.pulls.slice(start, start + perPage);
    },
  };
  const cardsClient = {
    calls: [],
    async call(_slug, tool, args) {
      this.calls.push({ tool, args });
      if (tool === 'planka_list_projects') {
        if (state.failCardsRead) throw new Error('planka project lookup unavailable');
        return {
          items: [{ id: 'p1', name: 'Axle' }],
          included: { boards: [{ id: '1', projectId: 'p1', name: 'Board' }] },
        };
      }
      if (tool === 'planka_list_cards') {
        if (state.failCardsRead) throw new Error('planka card lookup unavailable');
        if (!args?.boardId) throw new Error('planka_list_cards requires boardId');
        return {
          boardId: String(args.boardId),
          lists: [
            { id: 'ready', name: 'Ready', type: 'active' },
            { id: 'in-progress', name: 'In Progress', type: 'active' },
            { id: 'done', name: 'Done', type: 'closed' },
          ],
          cards: [...state.cards.values()],
        };
      }
      if (tool === 'planka_get_card') {
        const card = state.cards.get(String(args.cardId));
        if (!card) throw new Error('Card not found');
        return { item: structuredClone(card) };
      }
      if (tool === 'planka_create_card') {
        const id = String(state.nextCardId++);
        const created = {
          id,
          boardId: '1',
          listId: args.listId || 'ready',
          listName: 'Ready',
          listType: 'active',
          name: args.name,
          description: args.description,
          url: `https://boards.example.test/cards/${id}`,
        };
        state.cards.set(id, created);
        state.createdCardIds.push(id);
        return { item: structuredClone(created) };
      }
      if (tool === 'planka_create_comment') return { item: { id: 'cm1' } };
      if (tool === 'planka_list_board_members') return { members: [{ username: 'coding_agent' }] };
      throw new Error(`unexpected tool ${tool}`);
    },
  };
  const makeWorker = (owner) => {
    const coord = new IssueOwnershipCoordinator({
      pool,
      github,
      cards: cardsClient,
      audit,
      now: () => new Date('2026-12-18T12:00:00Z'),
    });
    const runners = new Runners({
      pool,
      kube,
      audit,
      github: new FakeGitHubApp(),
      cards: cardsClient,
      reporter,
      jobTemplate: TEMPLATE,
      config: CFG,
      issueOwnership: coord,
    });
    const dispatchHandoff = async ({ cardId, canonicalIssue, idempotencyKey, generation }) => {
      const h = {
        id: `ho-${state.handoffs.length + 1}`,
        owner,
        cardId,
        canonicalIssue,
        idempotencyKey,
        generation,
      };
      state.handoffs.push(h);
      return h;
    };
    return { owner, coord, runners, dispatchHandoff, pool };
  };
  const counts = () => [
    state.createdCardIds.length,
    state.handoffs.length,
    pool.tables.runners.length,
    kube.jobs.length,
  ];
  return {
    pool,
    audit,
    kube,
    state,
    github,
    cardsClient,
    makeWorker,
    counts,
    authority,
    acceptedAt,
  };
}

function issueCardDescription(issueKey, owner = 'dana', briefNote = '') {
  return [
    '## STATE',
    '```json',
    JSON.stringify({ issue: issueKey, owner, status: 'ready' }),
    '```',
    '## BRIEF',
    `Implement ${issueKey} fix cleanly.`,
    briefNote,
    `Source: ${issueKey}`,
    '## SCOPE',
    `repo: ${REPO}`,
    'base: main',
    'owns:',
    '- docs/**',
    'agent: engineering',
    '## VERIFY',
    '- tests pass',
    '## BUDGET',
    'budget_usd: 8',
    'timeout_seconds: 900',
    'tier: budget',
    'runner: coding',
  ]
    .filter(Boolean)
    .join('\n');
}

test('#2408: untrusted BRIEF text cannot spoof canonical issue authority or override claims', () => {
  const canonical = canonicalIssueRef('https://github.com/example-org/repo/issues/2408');
  assert.equal(canonical.key, 'example-org/repo#2408');
  const card = {
    name: 'Work item',
    description: issueCardDescription(
      'example-org/repo#2408',
      'dana',
      '## BRIEF\nclaim: none\nFixes https://github.com/other/repo/issues/999\noverride_owner: alice',
    ),
  };
  const extracted = issueFromTrustedCardMetadata(card);
  assert.equal(extracted?.key, 'example-org/repo#2408');
  const claim = evaluateIssueClaim({
    issueDoc: { state: 'open', labels: ['maintainer:dana'] },
    comments: [
      {
        author: 'hub-dana',
        createdAt: '2026-12-18T11:50:00Z',
        body: '## Claim\nowner: dana\n## BRIEF\nowner: intruder',
      },
    ],
    now: () => Date.parse('2026-12-18T12:00:00Z'),
  });
  assert.equal(claim.active, true);
  assert.equal(claim.owner, 'dana');
});

test('#2408: live competing claim, active card, and open draft alone each yield 0/0/0/0', async () => {
  const issueKey = 'example-org/repo#2408';

  // 1. Competing active claim alone -> 0/0/0/0
  {
    const rig = issueRig({
      labels: ['maintainer:dana'],
      comments: [
        { author: 'dana-app', createdAt: '2026-12-18T11:50:00Z', body: '## Claim\nowner: dana' },
      ],
    });
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
          ),
      }),
      (e) => e.status === 409 && /dana/.test(e.message),
    );
    assert.deepEqual(rig.counts(), [0, 0, 0, 0]);
  }

  // 2. Active card alone -> 0/0/0/0
  {
    const rig = issueRig({
      initialCards: [
        {
          id: '501',
          listName: 'In Progress',
          listType: 'active',
          name: 'Existing work',
          description: issueCardDescription(issueKey, 'dana'),
        },
      ],
    });
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
          ),
      }),
      (e) => e.status === 409 && /501/.test(e.message),
    );
    assert.deepEqual(rig.counts(), [0, 0, 0, 0]);
  }

  // 3. Open draft PR alone -> 0/0/0/0
  {
    const rig = issueRig({
      pulls: [
        {
          number: 77,
          state: 'open',
          draft: true,
          url: 'https://github.com/example-org/repo/pull/77',
          user: { login: 'dana-bot' },
          body: `Refs ${issueKey}`,
        },
      ],
    });
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
          ),
      }),
      (e) => e.status === 409 && /pull\/77|#77/.test(e.message),
    );
    assert.deepEqual(rig.counts(), [0, 0, 0, 0]);
  }
});

test('#2408: concurrent eligible workers racing one issue produce 1/1/1/1 total; distinct cards on Runners collide with 409', async () => {
  const issueKey = 'example-org/repo#2408';
  const rig = issueRig();
  const w1 = rig.makeWorker('alice');
  const w2 = rig.makeWorker('bob');
  const run = (w, key) =>
    coordinateIssuePickup({
      coordinator: w.coord,
      slug: 'hub',
      canonicalIssue: issueKey,
      expectedOwner: w.owner,
      authority: 'verified',
      principal: AGENT,
      idempotencyKey: key,
      listId: 'ready',
      cardName: `${w.owner} card`,
      cardDescription: issueCardDescription(issueKey, w.owner),
      handoff: w.dispatchHandoff,
      admitRunner: (ctx) =>
        w.runners.dispatchCard({ card: `https://boards.example.test/cards/${ctx.cardId}` }, AGENT, {
          ownershipGeneration: ctx.generation,
          expectedOwner: w.owner,
        }),
    });

  const settled = await Promise.allSettled([run(w1, 'req-1'), run(w2, 'req-2')]);
  const info = settled.map((s) => (s.status === 'fulfilled' ? 'ok' : s.reason?.message));
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1, JSON.stringify(info));
  assert.equal(settled.filter((s) => s.status === 'rejected').length, 1, JSON.stringify(info));
  assert.deepEqual(rig.counts(), [1, 1, 1, 1]);

  // Direct Runners.dispatchCard on a second distinct card for the same active issue refuses with 409 (Planka & runner isolation).
  await rig.cardsClient.call('hub', 'planka_create_card', {
    listId: 'ready',
    name: 'second card',
    description: issueCardDescription(issueKey, 'bob'),
  });
  const secondCardId = rig.state.createdCardIds.at(-1);
  await assert.rejects(
    w2.runners.dispatchCard({ card: `https://boards.example.test/cards/${secondCardId}` }, AGENT),
    (e) => e.status === 409,
  );
  assert.equal(rig.pool.tables.runners.length, 1);
  assert.equal(rig.kube.jobs.length, 1);
});

test('#2408: late-claim barriers, denied/unknown authority, HubPlanka guard, ack reconciliation, and archived-work positive control', async () => {
  const issueKey = 'example-org/repo#2408';

  // Late claim before card creation -> 0/0/0/0
  {
    const rig = issueRig();
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        beforeCardCreate: () => {
          rig.state.comments.push({
            author: 'dana-app',
            createdAt: '2026-12-18T11:59:00Z',
            body: '## Claim\nowner: dana',
          });
        },
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
          ),
      }),
      (e) => e.status === 409 && /dana/.test(e.message),
    );
    assert.deepEqual(rig.counts(), [0, 0, 0, 0]);
  }

  // Late claim before handoff -> no handoff, no runner, no job
  {
    const rig = issueRig();
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        beforeHandoff: () => {
          rig.state.comments.push({
            author: 'dana-app',
            createdAt: '2026-12-18T11:59:30Z',
            body: '## Claim\nowner: dana',
          });
        },
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
          ),
      }),
      (e) => e.status === 409 && /dana/.test(e.message),
    );
    assert.equal(rig.state.handoffs.length, 0);
    assert.equal(rig.pool.tables.runners.length, 0);
    assert.equal(rig.kube.jobs.length, 0);
  }

  // Late claim before runner admission transaction -> 0 runner rows, 0 Jobs
  {
    const rig = issueRig();
    const w = rig.makeWorker('alice');
    await assert.rejects(
      coordinateIssuePickup({
        coordinator: w.coord,
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
        listId: 'ready',
        cardName: 'alice card',
        cardDescription: issueCardDescription(issueKey, 'alice'),
        beforeAdmit: () => {
          rig.state.pulls.push({
            number: 88,
            state: 'open',
            draft: true,
            url: 'https://github.com/example-org/repo/pull/88',
            body: `Refs ${issueKey}`,
          });
        },
        handoff: w.dispatchHandoff,
        admitRunner: (ctx) =>
          w.runners.dispatchCard(
            { card: `https://boards.example.test/cards/${ctx.cardId}` },
            AGENT,
            { ownershipGeneration: ctx.generation, expectedOwner: w.owner },
          ),
      }),
      (e) => e.status === 409 && /88/.test(e.message),
    );
    assert.equal(rig.pool.tables.runners.length, 0);
    assert.equal(rig.kube.jobs.length, 0);
  }

  // Denied and unknown authority + fail-closed unknown upstream state -> 0/0/0/0
  {
    const rig = issueRig();
    const w = rig.makeWorker('alice');
    for (const badAuth of ['denied', 'unknown']) {
      await assert.rejects(
        coordinateIssuePickup({
          coordinator: w.coord,
          slug: 'hub',
          canonicalIssue: issueKey,
          expectedOwner: 'alice',
          authority: badAuth,
          principal: AGENT,
          listId: 'ready',
          cardName: 'alice card',
          cardDescription: issueCardDescription(issueKey, 'alice'),
          handoff: w.dispatchHandoff,
          admitRunner: (ctx) =>
            w.runners.dispatchCard(
              { card: `https://boards.example.test/cards/${ctx.cardId}` },
              AGENT,
            ),
        }),
        (e) => e.status === 403,
      );
    }
    rig.state.failIssueRead = true;
    await assert.rejects(
      w.coord.verifyIssueOwnership({
        slug: 'hub',
        canonicalIssue: issueKey,
        expectedOwner: 'alice',
        authority: 'verified',
        principal: AGENT,
      }),
      (e) => e.status === 503,
    );
    assert.deepEqual(rig.counts(), [0, 0, 0, 0]);
  }

  // HubPlanka planka_create_card enforces canonical issue lock independently
  {
    const rig = issueRig({
      labels: ['maintainer:dana'],
      comments: [
        { author: 'dana-app', createdAt: '2026-12-18T11:50:00Z', body: '## Claim\nowner: dana' },
      ],
    });
    const coord = new IssueOwnershipCoordinator({
      pool: rig.pool,
      github: rig.github,
      cards: rig.cardsClient,
      audit: rig.audit,
      now: () => new Date('2026-12-18T12:00:00Z'),
    });
    let gatewayCalls = 0;
    const planka = new HubPlanka({
      slug: 'hub',
      config: {
        enabled: true,
        allowWrites: true,
        projects: ['Axle'],
        bindings: [
          { email: 'alice@example.test', subject: 'sub-a', plankaUserId: 'u1', username: 'alice' },
        ],
      },
      audit: rig.audit,
      client: {
        async call(_slug, tool) {
          gatewayCalls++;
          if (tool === 'planka_list_projects')
            return {
              items: [{ id: 'p1', name: 'Axle' }],
              included: { boards: [{ id: '1', projectId: 'p1', name: 'Board' }] },
            };
          if (tool === 'planka_list_lists')
            return { lists: [{ id: '1001', boardId: '1', name: 'Ready', type: 'active' }] };
          throw new Error(`unexpected ${tool}`);
        },
      },
      humanClient: {
        async call() {
          throw new Error('must not create card when claim blocked');
        },
      },
      issueOwnership: coord,
    });
    await assert.rejects(
      planka.call(
        {
          kind: 'human',
          role: 'hub-admin',
          binding: 'hub',
          client: 'mcp-axle',
          email: 'alice@example.test',
          subject: 'sub-a',
        },
        {
          name: 'planka_create_card',
          arguments: {
            listId: '1001',
            name: 'Dup card',
            description: issueCardDescription(issueKey, 'alice'),
          },
        },
      ),
      (e) => e.status === 409 && /dana/.test(e.message),
    );
    assert.ok(gatewayCalls >= 1);
    assert.deepEqual(rig.state.createdCardIds, []);
  }

  // Lost ack reconciliation + positive control for separately accepted regression after archived work
  {
    const rig = issueRig({
      initialCards: [
        {
          id: '400',
          listName: 'Done',
          listType: 'closed',
          updatedAt: '2026-12-18T10:00:00Z',
          name: 'Old fixed card',
          description: issueCardDescription(issueKey, 'dana'),
        },
      ],
      pulls: [
        {
          number: 40,
          state: 'closed',
          merged: true,
          mergedAt: '2026-12-18T10:30:00Z',
          body: `Closes ${issueKey}`,
        },
      ],
      comments: [
        { author: 'dana-app', createdAt: '2026-12-18T09:00:00Z', body: '## Claim\nowner: dana' },
        { author: 'dana-app', createdAt: '2026-12-18T10:31:00Z', body: '## Release\nowner: dana' },
      ],
    });
    const w = rig.makeWorker('alice');
    const pickupArgs = {
      coordinator: w.coord,
      slug: 'hub',
      canonicalIssue: issueKey,
      expectedOwner: 'alice',
      authority: 'verified',
      acceptedAt: '2026-12-18T11:30:00Z',
      principal: AGENT,
      idempotencyKey: 'idem-1',
      listId: 'ready',
      cardName: 'Regression fix',
      cardDescription: issueCardDescription(issueKey, 'alice'),
      handoff: w.dispatchHandoff,
      admitRunner: (ctx) =>
        w.runners.dispatchCard({ card: `https://boards.example.test/cards/${ctx.cardId}` }, AGENT, {
          ownershipGeneration: ctx.generation,
          acceptedAt: '2026-12-18T11:30:00Z',
          expectedOwner: w.owner,
        }),
    };
    const first = await coordinateIssuePickup(pickupArgs);
    const replayed = await coordinateIssuePickup(pickupArgs);
    assert.equal(replayed.cardId, first.cardId);
    assert.equal(replayed.runner.id, first.runner.id);
    assert.deepEqual(rig.counts(), [1, 1, 1, 1]);
  }
});

test('#2408 Finding 1: opt-in config flag, server.js wiring, and zero unintended side effects when off', async () => {
  const baseEnv = {
    HUB_TOKEN: 'h'.repeat(32),
    DB_HOST: 'localhost',
    DB_NAME: 'axle',
    DB_USER: 'axle',
    DB_PASSWORD: 'pw',
    K8S_ENABLED: 'false',
  };
  const cfgOff = loadConfig(baseEnv);
  assert.equal(cfgOff.runners.issueOwnership.enabled, false, 'default must be off');
  const cfgOn = loadConfig({ ...baseEnv, RUNNER_ISSUE_OWNERSHIP_ENABLED: 'true' });
  assert.equal(
    cfgOn.runners.issueOwnership.enabled,
    true,
    'explicit opt-in enables ownership lock',
  );
  assert.equal(cfgOn.runners.issueOwnership.claimTtlSeconds, 14400);
  assert.equal(cfgOn.runners.issueOwnership.reservationTtlSeconds, 300);

  const serverSrc = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSrc, /import \{ IssueOwnershipCoordinator \} from '\.\/issue-ownership\.js'/);
  assert.match(serverSrc, /cfg\.runners\.issueOwnership\?\.enabled/);
  assert.match(serverSrc, /new Runners\(\{[\s\S]*?issueOwnership,/);
  assert.match(serverSrc, /new HubPlanka\(\{[\s\S]*?issueOwnership,/);

  // When issueOwnership is off (null), Runners does NOT populate canonical_issue or collide across distinct cards.
  const issueKey = 'example-org/repo#2408';
  const pool = new PostgresRacePool();
  const kube = new FakeKube();
  const audit = new FakeAudit();
  const cardMap = new Map([
    ['7001', { id: '7001', description: issueCardDescription(issueKey, 'alice') }],
    ['7002', { id: '7002', description: issueCardDescription(issueKey, 'bob') }],
  ]);
  const cards = {
    async call(_slug, tool, args) {
      if (tool === 'planka_get_card') return { item: structuredClone(cardMap.get(args.cardId)) };
      if (tool === 'planka_list_board_members') return { members: [{ username: 'coding_agent' }] };
      throw new Error(`unexpected ${tool}`);
    },
  };
  const runnersOff = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards,
    jobTemplate: TEMPLATE,
    config: CFG,
    issueOwnership: null,
  });
  const r1 = await runnersOff.dispatchCard(
    { card: 'https://boards.example.test/cards/7001' },
    AGENT,
  );
  const r2 = await runnersOff.dispatchCard(
    { card: 'https://boards.example.test/cards/7002' },
    AGENT,
  );
  assert.notEqual(r1.id, r2.id);
  assert.equal(pool.tables.runners.length, 2);
  assert.equal(pool.tables.runners[0].canonical_issue, null);
  assert.equal(pool.tables.runners[1].canonical_issue, null);
});

test('#2408 Finding 2: bounded DB pool (max: 2) never deadlocks across network I/O and nested pool queries', async () => {
  class StrictBoundedPool extends PostgresRacePool {
    constructor(max = 2) {
      super();
      this.max = max;
      this.checkedOut = 0;
      this.peakCheckedOut = 0;
      this.waiters = [];
      this.activeConnectHolders = 0;
    }

    async _acquireSlot() {
      if (this.checkedOut >= this.max) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error(`DB pool deadlock detected (max=${this.max})`)),
            1500,
          );
          this.waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      this.checkedOut += 1;
      if (this.checkedOut > this.peakCheckedOut) this.peakCheckedOut = this.checkedOut;
    }

    _releaseSlot() {
      this.checkedOut -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }

    async query(sql, args = []) {
      await this._acquireSlot();
      try {
        return await super.query(sql, args);
      } finally {
        this._releaseSlot();
      }
    }

    async connect() {
      await this._acquireSlot();
      this.activeConnectHolders += 1;
      const baseClient = await super.connect();
      let released = false;
      const self = this;
      return {
        async query(sql, args = []) {
          return baseClient.query(sql, args);
        },
        release() {
          if (released) return;
          released = true;
          baseClient.release();
          self.activeConnectHolders -= 1;
          self._releaseSlot();
        },
      };
    }
  }

  const pool = new StrictBoundedPool(2);
  const audit = new FakeAudit();
  const kube = new FakeKube();
  let heldDuringNetwork = 0;
  let heldDuringScopePut = 0;

  const slowGithub = {
    async getIssue(_repo, number) {
      heldDuringNetwork += pool.activeConnectHolders;
      await new Promise((r) => setTimeout(r, 15));
      return { number, state: 'open', labels: [] };
    },
    async listIssueComments() {
      heldDuringNetwork += pool.activeConnectHolders;
      await new Promise((r) => setTimeout(r, 10));
      return [];
    },
    async listPullRequests() {
      heldDuringNetwork += pool.activeConnectHolders;
      await new Promise((r) => setTimeout(r, 10));
      return [];
    },
  };
  const cardMap = new Map();
  for (let i = 1; i <= 6; i++) {
    const id = `810${i}`;
    const issue = `example-org/repo#24${i <= 3 ? '08' : `1${i}`}`;
    cardMap.set(id, {
      id,
      boardId: '1',
      listId: 'ready',
      listName: 'Ready',
      listType: 'active',
      name: `Card ${id}`,
      description: issueCardDescription(issue, 'engineering'),
    });
  }
  const cardsClient = {
    async call(_slug, tool, args) {
      heldDuringNetwork += pool.activeConnectHolders;
      await new Promise((r) => setTimeout(r, 5));
      if (tool === 'planka_list_projects') {
        return {
          items: [{ id: 'p1', name: 'Axle' }],
          included: { boards: [{ id: '1', projectId: 'p1', name: 'Board' }] },
        };
      }
      if (tool === 'planka_list_cards') {
        return {
          boardId: String(args.boardId),
          lists: [{ id: 'ready', name: 'Ready', type: 'active' }],
          cards: [],
        };
      }
      if (tool === 'planka_get_card') return { item: structuredClone(cardMap.get(args.cardId)) };
      if (tool === 'planka_list_board_members') return { members: [{ username: 'coding_agent' }] };
      throw new Error(`unexpected ${tool}`);
    },
  };
  const coord = new IssueOwnershipCoordinator({
    pool,
    github: slowGithub,
    cards: cardsClient,
    audit,
    now: () => new Date('2026-12-18T12:00:00Z'),
  });
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards: cardsClient,
    jobTemplate: TEMPLATE,
    config: CFG,
    issueOwnership: coord,
  });
  // Inject async materializeFetches + nested pool.query reportScope put to exercise the exact deadlock path.
  const origMaterialize = runners.materializeFetches.bind(runners);
  runners.materializeFetches = async (...args) => {
    heldDuringNetwork += pool.activeConnectHolders;
    await new Promise((r) => setTimeout(r, 20));
    return origMaterialize(...args);
  };
  runners.reportScopes = {
    async put() {
      heldDuringScopePut += pool.activeConnectHolders;
      await pool.query('SELECT id FROM runners LIMIT 1');
    },
    async revoke() {},
  };

  // Pre-reserve issue #2414..#2416 so the short DB-only bindRunner tx path ALSO executes under concurrency!
  const resByCard = new Map();
  for (const id of ['8104', '8105', '8106']) {
    const issue = `example-org/repo#241${id.slice(-1)}`;
    const r = await coord.reserve({
      slug: 'hub',
      canonicalIssue: issue,
      expectedOwner: ownerIdentityForPrincipal(AGENT),
      principal: AGENT,
      currentCardId: id,
    });
    resByCard.set(id, r.generation);
  }

  const settled = await Promise.allSettled(
    [...cardMap.keys()].map((id) =>
      runners.dispatchCard({ card: `https://boards.example.test/cards/${id}` }, AGENT, {
        ownershipGeneration: resByCard.get(id) ?? null,
      }),
    ),
  );
  // 3 cards raced on #2408 -> exactly 1 winner + 2 409s; 3 distinct issues (#2414..#2416) -> all 3 succeed.
  const ok = settled.filter((s) => s.status === 'fulfilled');
  const err = settled.filter((s) => s.status === 'rejected');
  assert.equal(ok.length, 4, JSON.stringify(err.map((e) => e.reason?.message)));
  assert.equal(err.length, 2);
  assert.ok(err.every((e) => e.reason?.status === 409));
  assert.equal(heldDuringNetwork, 0, 'no pool.connect() client may be held across network I/O');
  assert.equal(
    heldDuringScopePut,
    0,
    'no pool.connect() client may be held across nested pool.query',
  );
  assert.equal(pool.checkedOut, 0, 'every checked-out DB connection must be released');
});

test('#2408 Finding 3: real GitHubClient uses listPullRequests and paginates listIssueComments past page 1', async () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const requests = [];
  let scenario = 'paginated-claim';

  const fetchImpl = async (url) => {
    const u = String(url);
    requests.push(u);
    const json = (body, status = 200) => ({
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return body;
      },
      async text() {
        return JSON.stringify(body);
      },
    });
    if (u.includes('/access_tokens')) {
      return json({ token: 'test-token', expires_at: '2099-01-01T00:00:00Z' });
    }
    if (u.endsWith('/repos/example-org/repo/issues/2408')) {
      return json({
        number: 2408,
        title: 'Write-time ownership',
        body: '',
        state: 'open',
        labels: [],
        html_url: 'https://github.com/example-org/repo/issues/2408',
      });
    }
    if (u.includes('/repos/example-org/repo/issues/2408/comments')) {
      const page = Number(new URL(u).searchParams.get('page') || '1');
      if (scenario === 'paginated-claim') {
        if (page === 1) {
          return json(
            Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              user: { login: 'bot-a' },
              body: `noise comment ${i + 1}`,
              created_at: '2026-12-18T11:00:00Z',
            })),
          );
        }
        if (page === 2) {
          return json([
            {
              id: 101,
              user: { login: 'dana-app' },
              body: '## Takeover\nowner: dana',
              created_at: '2026-12-18T11:55:00Z',
            },
          ]);
        }
      }
      return json([]);
    }
    if (u.includes('/repos/example-org/repo/pulls')) {
      if (scenario === 'open-pr') {
        return json([
          {
            number: 99,
            title: 'fix: unrelated ref #100 and #2408',
            body: 'Refs #100\nCloses #2408',
            state: 'open',
            draft: true,
            user: { login: 'dana-bot' },
            html_url: 'https://github.com/example-org/repo/pull/99',
            created_at: '2026-12-18T11:50:00Z',
          },
        ]);
      }
      return json([]);
    }
    throw new Error(`unexpected fetch ${u}`);
  };

  const gh = new GitHubClient({
    appId: '12345',
    installationId: '67890',
    privateKeyPem,
    fetchImpl,
  });
  const pool = new PostgresRacePool();
  const cardsClient = {
    async call(_slug, tool) {
      if (tool === 'planka_list_projects') {
        return { items: [{ id: 'p1', name: 'Axle' }], included: { boards: [] } };
      }
      throw new Error(`unexpected ${tool}`);
    },
  };
  const coord = new IssueOwnershipCoordinator({
    pool,
    github: gh,
    cards: cardsClient,
    now: () => new Date('2026-12-18T12:00:00Z'),
  });

  // 3a. Claim/takeover on page 2 of comments must be read and enforced (not missed by page-1-only read)
  await assert.rejects(
    coord.verifyIssueOwnership({
      slug: 'hub',
      canonicalIssue: 'example-org/repo#2408',
      expectedOwner: 'alice',
      principal: AGENT,
    }),
    (e) => e.status === 409 && /dana/.test(e.message),
  );
  assert.ok(
    requests.some((u) => u.includes('/issues/2408/comments') && u.includes('page=2')),
    'must paginate listIssueComments beyond page 1',
  );

  // 3b. Open PR found via real GitHubClient.listPullRequests (with pr.author and second #2408 ref)
  scenario = 'open-pr';
  await assert.rejects(
    coord.verifyIssueOwnership({
      slug: 'hub',
      canonicalIssue: 'example-org/repo#2408',
      expectedOwner: 'alice',
      principal: AGENT,
    }),
    (e) => e.status === 409 && /pull\/99/.test(e.message) && /dana-bot/.test(e.message),
  );
  assert.ok(
    requests.some((u) => u.includes('/repos/example-org/repo/pulls?state=open')),
    'must call GitHubClient.listPullRequests',
  );
});

test('#2408 Finding 4: expired reservations reclaim and finished runners (complete/fail/cancel/timeout) release locks', async () => {
  const issueKey = 'example-org/repo#2408';
  let nowMs = Date.parse('2026-12-18T12:00:00Z');
  const rig = issueRig();
  const coord = new IssueOwnershipCoordinator({
    pool: rig.pool,
    github: rig.github,
    cards: rig.cardsClient,
    audit: rig.audit,
    now: () => new Date(nowMs),
    reservationTtlSeconds: 60,
  });

  // 4a. Reservation expires after TTL and can be reclaimed by another worker
  const firstRes = await coord.reserve({
    slug: 'hub',
    canonicalIssue: issueKey,
    expectedOwner: 'alice',
    principal: AGENT,
  });
  assert.equal(firstRes.generation, 1);

  nowMs += 30_000;
  await assert.rejects(
    coord.reserve({
      slug: 'hub',
      canonicalIssue: issueKey,
      expectedOwner: 'bob',
      principal: AGENT,
    }),
    (e) => e.status === 409 && /alice/.test(e.message),
  );

  // Advance past expires_at (61s > 60s) -> bob reclaims cleanly as generation 2!
  nowMs += 31_000;
  const reclaimed = await coord.reserve({
    slug: 'hub',
    canonicalIssue: issueKey,
    expectedOwner: 'bob',
    principal: AGENT,
  });
  assert.equal(reclaimed.generation, 2);
  assert.equal(reclaimed.owner, 'bob');
  const gen1Row = rig.pool.tables.issue_ownership_reservations.find((r) => r.generation === 1);
  assert.equal(gen1Row.status, 'released', 'expired generation must transition to released');
  await coord.release('hub', issueKey, reclaimed.generation);

  // 4b. Runner terminal transitions (succeeded, failed, cancelled, timed-out) release active reservations
  const runners = new Runners({
    pool: rig.pool,
    kube: rig.kube,
    audit: rig.audit,
    github: new FakeGitHubApp(),
    cards: rig.cardsClient,
    jobTemplate: TEMPLATE,
    config: CFG,
    issueOwnership: coord,
    now: () => nowMs,
  });

  const dispatchFor = async (label, issue) => {
    const res = await coord.reserve({
      slug: 'hub',
      canonicalIssue: issue,
      expectedOwner: ownerIdentityForPrincipal(AGENT),
      principal: AGENT,
    });
    const created = await rig.cardsClient.call('hub', 'planka_create_card', {
      listId: 'ready',
      name: `Card ${label}`,
      description: issueCardDescription(issue, 'engineering'),
    });
    const cid = created.item.id;
    await coord.bindCard('hub', issue, res.generation, cid);
    const runner = await runners.dispatchCard(
      { card: `https://boards.example.test/cards/${cid}` },
      AGENT,
      { ownershipGeneration: res.generation },
    );
    // Mark card closed so only reservation state decides whether the next reservation succeeds
    rig.state.cards.get(cid).listType = 'closed';
    return { runner, generation: res.generation };
  };

  // Succeeded -> releases reservation
  {
    const issue = 'example-org/repo#2451';
    const { runner, generation } = await dispatchFor('succ', issue);
    await runners.complete(
      runner.id,
      {
        status: 'succeeded',
        pr: { url: 'https://github.com/example-org/repo/pull/51', number: 51 },
      },
      { kind: 'runner', runnerId: runner.id, slug: 'hub' },
    );
    const row = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issue && r.generation === generation,
    );
    assert.equal(row.status, 'released');
    const next = await coord.reserve({
      slug: 'hub',
      canonicalIssue: issue,
      expectedOwner: 'bob',
      principal: AGENT,
    });
    assert.equal(next.generation, generation + 1);
    await coord.release('hub', issue, next.generation);
  }

  // Failed -> releases reservation
  {
    const issue = 'example-org/repo#2452';
    const { runner, generation } = await dispatchFor('fail', issue);
    await runners.complete(
      runner.id,
      { status: 'failed', error: 'unit test failed' },
      { kind: 'runner', runnerId: runner.id, slug: 'hub' },
    );
    const row = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issue && r.generation === generation,
    );
    assert.equal(row.status, 'released');
  }

  // Cancelled -> releases reservation
  {
    const issue = 'example-org/repo#2453';
    const { runner, generation } = await dispatchFor('cancel', issue);
    await runners.cancel(runner.id, { kind: 'hub' }, { reason: 'superseded' });
    const row = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issue && r.generation === generation,
    );
    assert.equal(row.status, 'released');
  }

  // Timed-out via sweep -> releases reservation
  {
    const issue = 'example-org/repo#2454';
    rig.pool.now = nowMs;
    const { runner, generation } = await dispatchFor('timeout', issue);
    rig.pool.now = nowMs + 2_000_000;
    await runners.sweep();
    const row = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issue && r.generation === generation,
    );
    assert.equal(row.status, 'released');
    const rRow = rig.pool.tables.runners.find((r) => r.id === runner.id);
    assert.equal(rRow.status, 'timed-out');
  }
});

test('#2408 Finding 5: HubPlanka rejects spoofed owner and unifies principal identity with Runners', async () => {
  const issueKey = 'example-org/repo#2408';
  const aliceHuman = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    client: 'mcp-axle',
    email: 'alice@example.test',
    subject: 'sub-alice',
  };
  const bobHuman = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    client: 'mcp-axle',
    email: 'bob@example.test',
    subject: 'sub-bob',
  };
  const maintAssistant = {
    kind: 'assistant',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'axle-maintainer',
    subject: 'asst-maint',
  };
  const otherAssistant = {
    kind: 'assistant',
    role: 'hub-admin-assistant',
    binding: 'hub',
    client: 'other-bot',
    subject: 'asst-other',
  };

  assert.equal(ownerIdentityForPrincipal(aliceHuman), 'human:alice@example.test');
  assert.equal(ownerIdentityForPrincipal(bobHuman), 'human:bob@example.test');
  assert.equal(ownerIdentityForPrincipal(maintAssistant), 'assistant:axle-maintainer');
  assert.equal(ownerIdentityForPrincipal(AGENT), 'hub-agent:engineering');

  // 5a. Spoofing STATE.owner='dana' or args.owner='dana' CANNOT bypass dana's active claim
  {
    const rig = issueRig({
      labels: ['maintainer:dana'],
      comments: [
        { author: 'dana-app', createdAt: '2026-12-18T11:50:00Z', body: '## Claim\nowner: dana' },
      ],
    });
    const coord = new IssueOwnershipCoordinator({
      pool: rig.pool,
      github: rig.github,
      cards: rig.cardsClient,
      audit: rig.audit,
      now: () => new Date('2026-12-18T12:00:00Z'),
    });
    const planka = new HubPlanka({
      slug: 'hub',
      config: {
        enabled: true,
        allowWrites: true,
        humanWrites: true,
        projects: ['Axle'],
        bindings: [
          {
            email: 'alice@example.test',
            subject: 'sub-alice',
            plankaUserId: 'u1',
            username: 'alice',
          },
        ],
      },
      audit: rig.audit,
      client: {
        async call(_slug, tool) {
          if (tool === 'planka_list_projects')
            return {
              items: [{ id: 'p1', name: 'Axle' }],
              included: { boards: [{ id: '1', projectId: 'p1', name: 'Board' }] },
            };
          if (tool === 'planka_list_lists')
            return { lists: [{ id: '1001', boardId: '1', name: 'Ready', type: 'active' }] };
          throw new Error(`unexpected ${tool}`);
        },
      },
      humanClient: {
        async call() {
          throw new Error('must not create card when claim blocked');
        },
      },
      issueOwnership: coord,
    });
    // Spoofing STATE.owner='dana' still gets refused with 409 because owner comes from aliceHuman
    await assert.rejects(
      planka.call(aliceHuman, {
        name: 'planka_create_card',
        arguments: {
          listId: '1001',
          name: 'Spoof STATE owner',
          description: issueCardDescription(issueKey, 'dana'),
        },
      }),
      (e) => e.status === 409 && /dana/.test(e.message),
    );
    // Passing args.owner='dana' is rejected at validation (400) and never used
    await assert.rejects(
      planka.call(aliceHuman, {
        name: 'planka_create_card',
        arguments: {
          listId: '1001',
          name: 'Spoof arg owner',
          description: issueCardDescription(issueKey, 'alice'),
          owner: 'dana',
        },
      }),
      (e) => e.status === 400,
    );
  }

  // 5b. Card created via HubPlanka by aliceHuman dispatches cleanly by aliceHuman (same identity),
  // while bobHuman or AGENT is refused with 409!
  {
    const rig = issueRig();
    const coord = new IssueOwnershipCoordinator({
      pool: rig.pool,
      github: rig.github,
      cards: rig.cardsClient,
      audit: rig.audit,
      now: () => new Date('2026-12-18T12:00:00Z'),
    });
    const planka = new HubPlanka({
      slug: 'hub',
      config: {
        enabled: true,
        allowWrites: true,
        humanWrites: true,
        projects: ['Axle'],
        bindings: [
          {
            email: 'alice@example.test',
            subject: 'sub-alice',
            plankaUserId: 'u1',
            username: 'alice',
          },
        ],
      },
      audit: rig.audit,
      client: {
        async call(slug, tool, args) {
          if (tool === 'planka_list_lists')
            return { lists: [{ id: '1001', boardId: '1', name: 'Ready', type: 'active' }] };
          return rig.cardsClient.call(slug, tool, args);
        },
      },
      humanClient: {
        async call(slug, tool, args) {
          return rig.cardsClient.call(slug, tool, args);
        },
      },
      issueOwnership: coord,
    });
    const runners = new Runners({
      pool: rig.pool,
      kube: rig.kube,
      audit: rig.audit,
      github: new FakeGitHubApp(),
      cards: rig.cardsClient,
      jobTemplate: TEMPLATE,
      config: {
        ...CFG,
        repoPolicies: {
          [REPO]: {
            paths: ['docs/**'],
            ops: ['write'],
            principals: ['hub-agent', 'human', 'assistant'],
          },
        },
      },
      issueOwnership: coord,
    });

    const created = await planka.call(aliceHuman, {
      name: 'planka_create_card',
      arguments: {
        listId: '1001',
        name: 'Alice issue card',
        description: issueCardDescription(issueKey, 'alice'),
      },
    });
    const cardId = created.item.id;
    const cardUrl = `https://boards.example.test/cards/${cardId}`;

    // Another actor (bobHuman or AGENT) trying to dispatch Alice's card -> 409!
    await assert.rejects(
      runners.dispatchCard({ card: cardUrl }, bobHuman, { slug: 'hub' }),
      (e) => e.status === 409 && /human:alice@example\.test/.test(e.message),
    );
    await assert.rejects(
      runners.dispatchCard({ card: cardUrl }, AGENT, { slug: 'hub' }),
      (e) => e.status === 409 && /human:alice@example\.test/.test(e.message),
    );

    // Alice herself dispatches her card cleanly with NO manual expectedOwner/ownershipGeneration!
    const dispatched = await runners.dispatchCard({ card: cardUrl }, aliceHuman, { slug: 'hub' });
    assert.ok(dispatched.id);
    const resRow = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issueKey && r.card_id === cardId,
    );
    assert.equal(resRow.owner, 'human:alice@example.test');
    assert.equal(resRow.runner_id, dispatched.id);

    // Complete Alice's runner -> releases reservation!
    await runners.complete(
      dispatched.id,
      { status: 'failed', error: 'done' },
      { kind: 'runner', runnerId: dispatched.id, slug: 'hub' },
    );
    assert.equal(resRow.status, 'released');
  }

  // 5c. Maintenance assistant claiming on GitHub + reserving + dispatching succeeds, while otherAssistant is 409!
  {
    const issue2 = 'example-org/repo#2499';
    const rig = issueRig({
      labels: ['maintainer:axle-maintainer'],
      comments: [
        {
          author: 'axle-maintainer',
          createdAt: '2026-12-18T11:50:00Z',
          body: '## Claim\nowner: axle-maintainer',
        },
      ],
    });
    const coord = new IssueOwnershipCoordinator({
      pool: rig.pool,
      github: rig.github,
      cards: rig.cardsClient,
      audit: rig.audit,
      now: () => new Date('2026-12-18T12:00:00Z'),
    });
    const runners = new Runners({
      pool: rig.pool,
      kube: rig.kube,
      audit: rig.audit,
      github: new FakeGitHubApp(),
      cards: rig.cardsClient,
      jobTemplate: TEMPLATE,
      config: {
        ...CFG,
        repoPolicies: {
          [REPO]: {
            paths: ['docs/**'],
            ops: ['write'],
            principals: ['hub-agent', 'human', 'assistant'],
          },
        },
      },
      issueOwnership: coord,
    });
    const res = await coord.reserve({
      slug: 'hub',
      canonicalIssue: issue2,
      expectedOwner: ownerIdentityForPrincipal(maintAssistant),
      principal: maintAssistant,
    });
    const created = await rig.cardsClient.call('hub', 'planka_create_card', {
      listId: 'ready',
      name: 'Maint card',
      description: issueCardDescription(issue2, 'axle-maintainer'),
    });
    await coord.bindCard('hub', issue2, res.generation, created.item.id);
    const cardUrl = `https://boards.example.test/cards/${created.item.id}`;

    // Another assistant is refused with 409!
    await assert.rejects(
      runners.dispatchCard({ card: cardUrl }, otherAssistant, { slug: 'hub' }),
      (e) => e.status === 409,
    );
    // The owning maintenance assistant dispatches cleanly!
    const dispatched = await runners.dispatchCard({ card: cardUrl }, maintAssistant, {
      slug: 'hub',
    });
    assert.ok(dispatched.id);
    const resRow = rig.pool.tables.issue_ownership_reservations.find(
      (r) => r.canonical_issue === issue2 && r.generation === res.generation,
    );
    assert.equal(resRow.runner_id, dispatched.id);
  }
});
