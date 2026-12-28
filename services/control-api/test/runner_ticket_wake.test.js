// Runner-end ticket wake (docs/plan/hub-ticket-loop-plan.md Phase 2):
// when a runner linked to an open hub ticket reaches a terminal state (succeeded, failed,
// cancelled, timed-out), trigger a bounded, deduplicated ticket wake keyed on runner-<runId>.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseCardBrief, runnerBodyFromCard } from '../src/card-dispatch.js';
import { Requests, validateRequestInput } from '../src/requests.js';
import {
  Runners,
  runnerTicketId,
  validateRunnerInput,
  validateRunnerResultInput,
} from '../src/runners.js';
import {
  buildTicketHubWake,
  runnerWakeEventKey,
  ticketWakeCorrelation,
} from '../src/ticket-wake.js';
import {
  FakeAudit,
  FakeDirectives,
  FakeGitHubApp,
  FakeKube,
  FakeReqPool,
  MemPool,
} from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: { labels: { 'app.kubernetes.io/part-of': 'axle' } },
  spec: {
    activeDeadlineSeconds: 1800,
    template: { spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'r:1' }] } },
  },
};

const BASE_CFG = {
  allowedRepos: ['example-org/fleet'],
  timeoutSeconds: 1800,
  heartbeatLeaseSeconds: 300,
  bootstrapTtlSeconds: 900,
  namespace: 'runners',
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
};

const HUB = { kind: 'hub', slug: 'hub' };
const SPOKE = { kind: 'tenant', slug: 'acme', persona: 'main' };
const SONYA = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'sonya-support',
  role: 'support',
  scopes: ['requests:approve', 'requests:triage'],
};

function makeRunnerInput(ticket, overrides = {}) {
  return validateRunnerInput(
    {
      repo: 'example-org/fleet',
      base: 'main',
      branch: `card/ticket-${String(ticket || 'none').slice(0, 8)}`,
      title: 'Fix spoke capability gap',
      body: 'Bounded fix for the support ticket.',
      reason: 'ticket runner wake test',
      ticket,
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'README.md', line: 'ok' }] },
      ...overrides,
    },
    { allowedRepos: BASE_CFG.allowedRepos },
  );
}

function buildHarness(startMs = Date.parse('2026-12-16T18:00:00.000Z')) {
  let nowMs = startMs;
  const now = () => nowMs;
  const runnerPool = new MemPool();
  runnerPool.now = startMs;
  const audit = new FakeAudit();
  const directives = new FakeDirectives();
  const requests = new Requests({
    pool: new FakeReqPool({ now }),
    audit,
    github: null,
    fleet: {},
    directives,
    now,
    hubSlug: 'hub',
  });
  const runners = new Runners({
    pool: runnerPool,
    kube: new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    requests,
    jobTemplate: TEMPLATE,
    now: () => runnerPool.now,
    config: BASE_CFG,
  });
  return {
    runnerPool,
    audit,
    directives,
    requests,
    runners,
    advance(ms) {
      nowMs += ms;
      runnerPool.now += ms;
    },
  };
}

function wakesFor(directives, ticketId) {
  return directives.created.filter(
    (d) =>
      d.slug === 'hub' &&
      d.ticket === ticketId &&
      String(d.params?.correlationId || '').startsWith('conversation:tw'),
  );
}

test('ticketWakeCorrelation gives distinct runner-<runId> keys without prefix collision and buildTicketHubWake formats runner-ended', () => {
  const ticketId = '00000000-0000-0000-0000-000000000042';
  const r1 = '9f000000-1111-4000-8000-000000000001';
  const r2 = '9f000000-2222-4000-8000-000000000002';
  const c1 = ticketWakeCorrelation(ticketId, runnerWakeEventKey(r1));
  const c2 = ticketWakeCorrelation(ticketId, runnerWakeEventKey(r2));
  assert.ok(c1 && c2);
  assert.notEqual(c1, c2, 'distinct runners sharing a prefix must not collide');
  assert.equal(c1, ticketWakeCorrelation(ticketId, runnerWakeEventKey(r1)));

  const wake = buildTicketHubWake(
    {
      id: ticketId,
      slug: 'acme',
      kind: 'support',
      summary: 'customer private summary',
    },
    { eventKey: runnerWakeEventKey(r1), runnerStatus: 'succeeded' },
  );
  assert.ok(wake);
  assert.equal(wake.params.correlationId, c1);
  assert.match(wake.params.message, /Event: runner-ended/);
  assert.match(wake.params.message, new RegExp(`Runner: ${r1}`));
  assert.match(wake.params.message, /Runner-Status: succeeded/);
  assert.equal(wake.params.message.includes('customer private summary'), false);
});

test('runner completion (succeeded/failed), cancel, and timeout wake an open linked hub ticket once and deduplicate retries', async () => {
  const h = buildHarness();
  const ticket = await h.requests.create(
    'acme',
    validateRequestInput({
      kind: 'support',
      summary: 'Missing read-only transcript tool. The binary is absent.',
      payload: { urgency: 'green' },
    }),
    SPOKE,
  );
  // Complete the create wake so the triage seat is no longer in-flight.
  const initialWakes = wakesFor(h.directives, ticket.id);
  assert.equal(initialWakes.length, 1);
  initialWakes[0].status = 'done';

  // 1. Runner succeeds even within the 2-minute coalesce window -> wakes triage immediately!
  h.advance(30_000);
  const run1 = await h.runners.create(makeRunnerInput(ticket.id), HUB);
  await h.runners.complete(
    run1.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/fleet/pull/42', number: 42 },
    }),
    { kind: 'runner', runnerId: run1.id, slug: 'hub' },
  );
  const afterRun1 = wakesFor(h.directives, ticket.id);
  assert.equal(afterRun1.length, 2, 'runner completion wakes open ticket immediately');
  assert.match(afterRun1[1].params.message, /Event: runner-ended/);
  assert.match(afterRun1[1].params.message, new RegExp(`Runner: ${run1.id}`));
  assert.match(afterRun1[1].params.message, /Runner-Status: succeeded/);

  // Duplicate runner-end notification for same runId -> deduplicated (no third wake).
  afterRun1[1].status = 'done';
  const dup = await h.requests.wakeTicketOnRunnerEnd({
    ticketId: ticket.id,
    runId: run1.id,
    runnerSlug: 'hub',
    status: 'succeeded',
  });
  assert.equal(dup.woke, false);
  assert.equal(dup.reason, 'duplicate');
  assert.equal(wakesFor(h.directives, ticket.id).length, 2);

  // 2. Runner cancelled -> wakes open ticket once; second cancel does NOT wake again.
  const run2 = await h.runners.create(
    makeRunnerInput(ticket.id, { branch: 'card/ticket-cancel' }),
    HUB,
  );
  await h.runners.cancel(run2.id, HUB, { reason: 'superseded' });
  const afterCancel = wakesFor(h.directives, ticket.id);
  assert.equal(afterCancel.length, 3, 'runner cancel wakes open ticket');
  assert.match(afterCancel[2].params.message, /Runner-Status: cancelled/);
  afterCancel[2].status = 'done';
  await h.runners.cancel(run2.id, HUB, { reason: 'repeat' });
  assert.equal(wakesFor(h.directives, ticket.id).length, 3, 'repeat cancel produces no extra wake');

  // 3. Runner times out during sweep -> wakes open ticket once.
  const run3 = await h.runners.create(
    makeRunnerInput(ticket.id, { branch: 'card/ticket-timeout' }),
    HUB,
  );
  h.advance(2000 * 1000);
  await h.runners.sweep();
  const afterTimeout = wakesFor(h.directives, ticket.id);
  assert.equal(afterTimeout.length, 4, 'runner timeout wakes open ticket');
  assert.match(afterTimeout[3].params.message, new RegExp(`Runner: ${run3.id}`));
  assert.match(afterTimeout[3].params.message, /Runner-Status: timed-out/);
});

test('runner end never wakes closed, applied, or needs-human tickets, and never wakes non-ticket refs', async () => {
  const h = buildHarness();
  const ticket = await h.requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'fix board', payload: {} }),
    SPOKE,
  );
  wakesFor(h.directives, ticket.id)[0].status = 'done';

  // Close the ticket before the runner finishes.
  const preview = await h.requests.preview(ticket.id);
  await h.requests.close(ticket.id, SONYA, {
    closeReason: 'tracked_elsewhere',
    note: 'Tracked on platform GitHub issue.',
    trackingRef: 'https://github.com/example-org/axle/issues/2349',
    payloadHash: preview.payloadHash,
    updatedAt: preview.updatedAt,
  });

  const run = await h.runners.create(makeRunnerInput(ticket.id), HUB);
  await h.runners.complete(
    run.id,
    validateRunnerResultInput({ status: 'failed', error: 'lint failed' }),
    { kind: 'runner', runnerId: run.id, slug: 'hub' },
  );
  assert.equal(
    wakesFor(h.directives, ticket.id).length,
    1,
    'closed ticket must not be woken when runner finishes',
  );

  // Needs-human ticket must not be woken when runner finishes.
  const parked = await h.requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'needs review', payload: {} }),
    SPOKE,
  );
  wakesFor(h.directives, parked.id)[0].status = 'done';
  await h.requests.transition(parked.id, 'needs-human', SONYA, 'Waiting for admin');
  const runParked = await h.runners.create(
    makeRunnerInput(parked.id, { branch: 'card/parked-run' }),
    HUB,
  );
  await h.runners.complete(
    runParked.id,
    validateRunnerResultInput({ status: 'failed', error: 'stopped' }),
    { kind: 'runner', runnerId: runParked.id, slug: 'hub' },
  );
  assert.equal(
    wakesFor(h.directives, parked.id).length,
    1,
    'needs-human ticket must not be woken when runner finishes',
  );

  // Runner linked to a non-existent / Planka card id does not error or wake.
  const unrelatedRun = await h.runners.create(
    makeRunnerInput('1906931252812842192', { branch: 'card/non-ticket' }),
    HUB,
  );
  const done = await h.runners.complete(
    unrelatedRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/fleet/pull/43', number: 43 },
    }),
    { kind: 'runner', runnerId: unrelatedRun.id, slug: 'hub' },
  );
  assert.equal(done.status, 'succeeded');
});

test('wake failure never crashes or blocks runner completion', async () => {
  const h = buildHarness();
  const ticket = await h.requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'fix tool', payload: {} }),
    SPOKE,
  );
  wakesFor(h.directives, ticket.id)[0].status = 'done';

  // Force wakeTicketOnRunnerEnd to throw synchronously / asynchronously.
  h.requests.wakeTicketOnRunnerEnd = async () => {
    throw new Error('simulated directive outage');
  };

  const run = await h.runners.create(makeRunnerInput(ticket.id), HUB);
  const done = await h.runners.complete(
    run.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/fleet/pull/44', number: 44 },
    }),
    { kind: 'runner', runnerId: run.id, slug: 'hub' },
  );
  assert.equal(done.status, 'succeeded', 'runner completion still succeeds when wake fails');
});

test('parseCardBrief and runnerBodyFromCard preserve SCOPE ticket link onto runner.ticket', () => {
  const ticketId = '00000000-0000-0000-0000-000000000077';
  const desc = [
    '## BRIEF',
    'Add read-only capability for the spoke ticket. Source: example-org/fleet:README.md',
    '',
    '## SCOPE',
    'repo: example-org/fleet',
    `ticket: ${ticketId}`,
    'owns:',
    '- README.md',
    '',
    '## VERIFY',
    '- npm test',
    '',
    '## BUDGET',
    'budget_usd: 2',
    'runner: coding',
  ].join('\n');
  const spec = parseCardBrief(desc, {
    cardId: '12345',
    maxBudgetUsd: 5,
    maxTimeoutSeconds: 3600,
  });
  assert.equal(spec.ticket, ticketId);
  const body = runnerBodyFromCard(spec, {
    card: 'https://boards.example.com/cards/12345',
    cardId: '12345',
  });
  assert.equal(body.ticket, ticketId);
  assert.equal(runnerTicketId(body), ticketId);
  // Free-form task.* / requestId fallbacks must NOT be trusted.
  assert.equal(runnerTicketId({ task: { ticket: ticketId } }), '');
  assert.equal(runnerTicketId({ task: { requestId: ticketId } }), '');
  assert.equal(runnerTicketId({ requestId: ticketId }), '');
});

test('runner-end wake enforces tenant scope: cross-tenant runner is refused, own-tenant and hub runners are allowed', async () => {
  const h = buildHarness();
  const acmeTicket = await h.requests.create(
    'acme',
    validateRequestInput({ kind: 'support', summary: 'acme support issue', payload: {} }),
    SPOKE,
  );
  wakesFor(h.directives, acmeTicket.id)[0].status = 'done';

  // Cross-tenant runner in slug "beta" pointing at acme's open ticket -> MUST NOT wake!
  const crossRun = await h.runners.create(
    makeRunnerInput(acmeTicket.id, { branch: 'card/cross-tenant' }),
    HUB,
    { slug: 'beta' },
  );
  await h.runners.complete(
    crossRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/fleet/pull/90', number: 90 },
    }),
    { kind: 'runner', runnerId: crossRun.id, slug: 'beta' },
  );
  assert.equal(
    wakesFor(h.directives, acmeTicket.id).length,
    1,
    'runner in tenant beta must not wake an open ticket belonging to tenant acme',
  );

  // Direct call with cross-tenant or missing runnerSlug fails closed with tenant-scope.
  const crossRes = await h.requests.wakeTicketOnRunnerEnd({
    ticketId: acmeTicket.id,
    runId: '9f000000-3333-4000-8000-000000000003',
    runnerSlug: 'beta',
    status: 'succeeded',
  });
  assert.deepEqual(crossRes, { woke: false, reason: 'tenant-scope' });
  const missingSlugRes = await h.requests.wakeTicketOnRunnerEnd({
    ticketId: acmeTicket.id,
    runId: '9f000000-4444-4000-8000-000000000004',
    status: 'succeeded',
  });
  assert.deepEqual(missingSlugRes, { woke: false, reason: 'tenant-scope' });

  // Same-tenant runner (slug "acme") -> allowed and wakes acme's open ticket!
  const ownRun = await h.runners.create(
    makeRunnerInput(acmeTicket.id, { branch: 'card/own-tenant' }),
    HUB,
    { slug: 'acme' },
  );
  await h.runners.complete(
    ownRun.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/fleet/pull/91', number: 91 },
    }),
    { kind: 'runner', runnerId: ownRun.id, slug: 'acme' },
  );
  assert.equal(
    wakesFor(h.directives, acmeTicket.id).length,
    2,
    'same-tenant runner must wake its own tenant open ticket',
  );
});
