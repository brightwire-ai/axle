// Durable terminal notifications for card-dispatched Control runners (#2309).
//
// Proves:
//   1. Card-dispatched runners create a durable subscription keyed on runner_id
//      (not only the agent session) that survives initiating turn exit and control-api restarts.
//   2. Every terminal state (completed, failed, timed_out, cancelled — across complete,
//      cancel, sweep, reclaimStaleHeartbeats, failQueuedRunner, and job-creation failure)
//      delivers exact 1 final status message to the originating conversation (with runnerId,
//      final state, and error or PR link) and wakes the dispatch owner once with durable
//      correlation ID `runner-term-<runnerId>`.
//   3. Duplicate terminal callbacks (sequential & concurrent) and repeated reconciler passes
//      produce zero duplicate thread messages and zero duplicate owner wakes.
//   4. Delivery failure records bounded retryable backoff, creates exact 1 visible card/blocker
//      escalation comment (never spamming duplicates), and succeeds cleanly on later retry.
//   5. Missed callbacks are recovered by the bounded reconciler within the <= 2 min SLA.
//   6. Governed HTTP routes fail closed (403) on cross-tenant or unauthorized access and
//      return 404 when no durable subscription exists.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHandlers as createSidecarHandlers } from '../../sidecar/src/handlers.js';
import { buildRouter, createHandler } from '../src/app.js';
import { validateDirectiveInput } from '../src/directives.js';
import {
  MemRunnerNotificationStore,
  PgRunnerNotificationStore,
  RUNNER_NOTIFICATIONS_MAX_RECONCILE_INTERVAL_MS,
  RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS,
  RunnerNotifications,
  runnerTerminalWakeCorrelationId,
} from '../src/runner-notifications.js';
import { Runners, validateRunnerResultInput } from '../src/runners.js';
import { FakeAudit, FakeDirectives, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');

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
  allowedRepos: ['example-org/example-repo'],
  tenantRepos: { acme: 'example-org/acme-content', beta: 'example-org/beta-content' },
  timeoutSeconds: 1800,
  heartbeatLeaseSeconds: 300,
  bootstrapTtlSeconds: 900,
  namespace: 'runners',
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
  llm: { enabled: true, model: 'coding' },
  softwareFactory: { enabled: true, readyQueue: true },
};

const HUB = { kind: 'hub', slug: 'hub' };
const ENGINEERING = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  role: 'engineering',
  scopes: ['runners:create', 'runners:read'],
};
const READONLY_AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'observer',
  role: 'observer',
  scopes: ['runners:read'],
};
const NO_SCOPE_AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'support',
  role: 'support',
  scopes: ['requests:read'],
};
const TENANT_ACME = { kind: 'tenant', slug: 'acme', persona: 'engineering' };
const TENANT_BETA = { kind: 'tenant', slug: 'beta', persona: 'engineering' };

function makeCardDoc({
  cardId = '1000000000000000001',
  boardId = '2000000000000000001',
  repo = 'example-org/example-repo',
  origin = 'thread:mattermost:rootpost123456',
  title = 'Fix durable runner notification path',
  ownsPath = 'services/control-api/src/runner-notifications.js',
} = {}) {
  return {
    item: {
      id: cardId,
      boardId,
      name: title,
      description: [
        '```json',
        JSON.stringify({
          schema: 'card-state.v1',
          origin,
          owner: 'engineering',
        }),
        '```',
        '',
        '## BRIEF',
        title,
        'Source: example-org/example-repo#2309',
        'Class: a',
        'Playbook: bug-fix',
        '',
        'Deliver durable terminal notifications for card-dispatched Control runners.',
        '',
        '## SCOPE',
        `repo: ${repo}`,
        'base: main',
        'agent: engineering',
        'owns:',
        `- ${ownsPath}`,
        '',
        '## VERIFY',
        '- npm test',
        '',
        '## BUDGET',
        'budget_usd: 4',
        'timeout_seconds: 600',
      ].join('\n'),
    },
  };
}

function makeFakeCards(cardMap) {
  return {
    async call(_slug, tool, args) {
      if (tool === 'planka_get_card') {
        const doc = cardMap.get(String(args.cardId));
        if (!doc) throw new Error('404 Card not found');
        return doc;
      }
      if (tool === 'planka_list_board_members') {
        return { members: [{ username: 'coding_agent', role: 'editor' }] };
      }
      throw new Error(`unexpected tool ${tool}`);
    },
  };
}

function buildHarness({
  startMs = Date.parse('2026-12-16T18:00:00.000Z'),
  cardMap = new Map(),
  deliverConversation = null,
  escalateBlocker = null,
  kube = null,
  store = null,
} = {}) {
  let nowMs = startMs;
  const now = () => nowMs;
  const runnerPool = new MemPool();
  runnerPool.now = startMs;
  const audit = new FakeAudit();
  const directives = new FakeDirectives();
  const notifStore = store || new MemRunnerNotificationStore({ now });
  const deliveredMessages = [];
  const blockerComments = [];

  const defaultDeliver = async (payload) => {
    deliveredMessages.push(payload);
    return { ok: true, postId: `post-${deliveredMessages.length}` };
  };
  const defaultEscalate = async (payload) => {
    blockerComments.push(payload);
    return { commentId: `blocker-comment-${blockerComments.length}` };
  };

  let runners;
  const runnerNotifications = new RunnerNotifications({
    store: notifStore,
    directives,
    audit,
    hubSlug: 'hub',
    runnerLookup: (id) => runners.get(id),
    deliverConversation: deliverConversation || defaultDeliver,
    escalateBlocker: escalateBlocker || defaultEscalate,
    now,
  });

  runners = new Runners({
    pool: runnerPool,
    kube: kube || new FakeKube(),
    audit,
    github: new FakeGitHubApp(),
    directives,
    cards: makeFakeCards(cardMap),
    runnerNotifications,
    jobTemplate: TEMPLATE,
    now: () => runnerPool.now,
    config: BASE_CFG,
  });

  return {
    runnerPool,
    audit,
    directives,
    notifStore,
    runnerNotifications,
    runners,
    deliveredMessages,
    blockerComments,
    now,
    advance(ms) {
      nowMs += ms;
      runnerPool.now += ms;
    },
  };
}

async function startHttpServer(handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

test('reconciler interval constant satisfies <= 60_000 ms (within 2-minute SLA)', () => {
  assert.ok(RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS > 0);
  assert.ok(
    RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS <= 60_000,
    `expected reconcile interval <= 60000ms, got ${RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS}`,
  );
  assert.equal(RUNNER_NOTIFICATIONS_MAX_RECONCILE_INTERVAL_MS, 60_000);
});

test('card-dispatched runner creates durable runner_id subscription surviving turn exit and control-api restart', async () => {
  const cardId = '1000000000000000101';
  const cardMap = new Map([
    [
      cardId,
      makeCardDoc({
        cardId,
        origin: 'thread:mattermost:rootthread1234',
      }),
    ],
  ]);
  const h = buildHarness({ cardMap });

  // 1. Dispatch a runner from a build card (initiating agent turn runs and then exits).
  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });
  assert.ok(created.id);

  // Durable subscription exists immediately, keyed on runner_id (not session).
  const sub = await h.runnerNotifications.getSubscription(created.id);
  assert.ok(sub, 'card dispatch must persist a durable runner_id subscription');
  assert.equal(sub.runnerId, created.id);
  assert.equal(sub.slug, 'hub');
  assert.equal(sub.cardId, cardId);
  assert.equal(sub.ownerPersona, 'engineering');
  assert.equal(sub.originChannel, 'mattermost');
  assert.equal(sub.originThreadId, 'rootthread1234');
  assert.equal(sub.status, 'subscribed');

  // 2. Simulate initiating agent turn ended AND control-api process restarted
  //    (brand new RunnerNotifications & Runners instances on the same durable store + pool).
  const restartedMessages = [];
  const restartedDirectives = new FakeDirectives();
  const restartedNotifications = new RunnerNotifications({
    store: h.notifStore,
    directives: restartedDirectives,
    audit: h.audit,
    hubSlug: 'hub',
    deliverConversation: async (payload) => {
      restartedMessages.push(payload);
      return { ok: true, postId: 'post-after-restart' };
    },
    now: h.now,
  });
  const restartedRunners = new Runners({
    pool: h.runnerPool,
    kube: new FakeKube(),
    audit: h.audit,
    github: new FakeGitHubApp(),
    directives: restartedDirectives,
    cards: makeFakeCards(cardMap),
    runnerNotifications: restartedNotifications,
    jobTemplate: TEMPLATE,
    now: () => h.runnerPool.now,
    config: BASE_CFG,
  });

  // 3. Runner hits terminal failure with coding pace stop and no PR (exact #2309 symptom!).
  h.advance(5 * 60 * 1000);
  const paceError = 'coding pace: no work after 5 min; stopped instead of waiting out the timeout';
  await restartedRunners.complete(
    created.id,
    validateRunnerResultInput({ status: 'failed', error: paceError }),
    { kind: 'runner', runnerId: created.id, slug: 'hub' },
  );

  // Exact 1 final status message delivered to originating thread with runnerId, final state, and error.
  assert.equal(restartedMessages.length, 1);
  assert.equal(restartedMessages[0].subscription.originThreadId, 'rootthread1234');
  assert.ok(restartedMessages[0].message.includes(created.id));
  assert.match(restartedMessages[0].message, /\bfailed\b/i);
  assert.ok(restartedMessages[0].message.includes(paceError));

  // Dispatch owner woken exact 1 time with durable correlationId `runner-term-<runnerId>`.
  assert.equal(restartedDirectives.created.length, 1);
  assert.equal(restartedDirectives.created[0].params.agent, 'engineering');
  assert.equal(
    restartedDirectives.created[0].params.correlationId,
    runnerTerminalWakeCorrelationId(created.id),
  );
  assert.equal(restartedDirectives.created[0].params.correlationId, `runner-term-${created.id}`);

  // Subscription state persisted as delivered.
  const finalSub = await restartedNotifications.getSubscription(created.id);
  assert.equal(finalSub.status, 'delivered');
  assert.equal(finalSub.terminalState, 'failed');
  assert.ok(finalSub.deliveredAt);
  assert.ok(finalSub.conversationDeliveredAt);
  assert.ok(finalSub.ownerWokenAt);
});

test('all terminal states (completed, failed, timed_out via sweep & heartbeat reclaim, cancelled, failQueuedRunner, job-creation failure) deliver exact 1 status and exact 1 owner wake', async () => {
  const cards = new Map([
    ['1000000000000000201', makeCardDoc({ cardId: '1000000000000000201', title: 'Success run' })],
    ['1000000000000000202', makeCardDoc({ cardId: '1000000000000000202', title: 'Timeout run' })],
    ['1000000000000000203', makeCardDoc({ cardId: '1000000000000000203', title: 'Cancel run' })],
    ['1000000000000000204', makeCardDoc({ cardId: '1000000000000000204', title: 'Heartbeat run' })],
    [
      '1000000000000000205',
      makeCardDoc({ cardId: '1000000000000000205', title: 'Queued fail run' }),
    ],
    [
      '1000000000000000206',
      makeCardDoc({ cardId: '1000000000000000206', title: 'Job create fail run' }),
    ],
  ]);

  const h = buildHarness({ cardMap: cards });

  // 1. Completed (succeeded with PR URL)
  const rOk = await h.runners.dispatchCard({ cardId: '1000000000000000201' }, ENGINEERING, {
    route: 'operator',
  });
  await h.runners.complete(
    rOk.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/example-repo/pull/99', number: 99 },
    }),
    { kind: 'runner', runnerId: rOk.id, slug: 'hub' },
  );
  const okMsgs = h.deliveredMessages.filter((m) => m.subscription.runnerId === rOk.id);
  assert.equal(okMsgs.length, 1);
  assert.ok(okMsgs[0].message.includes(rOk.id));
  assert.match(okMsgs[0].message, /\bcompleted\b/i);
  assert.ok(okMsgs[0].message.includes('https://github.com/example-org/example-repo/pull/99'));
  assert.equal(
    h.directives.created.filter((d) => d.params.correlationId === `runner-term-${rOk.id}`).length,
    1,
  );

  // 2. Cancelled
  const rCancel = await h.runners.dispatchCard({ cardId: '1000000000000000203' }, ENGINEERING, {
    route: 'operator',
  });
  await h.runners.cancel(rCancel.id, HUB, { reason: 'superseded by revised card' });
  const cancelMsgs = h.deliveredMessages.filter((m) => m.subscription.runnerId === rCancel.id);
  assert.equal(cancelMsgs.length, 1);
  assert.ok(cancelMsgs[0].message.includes(rCancel.id));
  assert.match(cancelMsgs[0].message, /\bcancelled\b/i);
  assert.ok(cancelMsgs[0].message.includes('superseded by revised card'));
  assert.equal(
    h.directives.created.filter((d) => d.params.correlationId === `runner-term-${rCancel.id}`)
      .length,
    1,
  );

  // 3. Timed out via sweep
  const rTimeout = await h.runners.dispatchCard({ cardId: '1000000000000000202' }, ENGINEERING, {
    route: 'operator',
  });
  h.advance(700 * 1000);
  await h.runners.sweep();
  const timeoutMsgs = h.deliveredMessages.filter((m) => m.subscription.runnerId === rTimeout.id);
  assert.equal(timeoutMsgs.length, 1);
  assert.ok(timeoutMsgs[0].message.includes(rTimeout.id));
  assert.match(timeoutMsgs[0].message, /\btimed_out\b/i);
  assert.match(timeoutMsgs[0].message, /timeout/i);
  assert.equal(
    h.directives.created.filter((d) => d.params.correlationId === `runner-term-${rTimeout.id}`)
      .length,
    1,
  );

  // 4. Timed out via reclaimStaleHeartbeats
  const rHb = await h.runners.dispatchCard({ cardId: '1000000000000000204' }, ENGINEERING, {
    route: 'operator',
  });
  await h.runnerPool.query(
    `UPDATE runners SET status = 'running', claimed_at = $2, last_heartbeat_at = $2 WHERE id = $1`,
    [rHb.id, new Date(h.now()).toISOString()],
  );
  h.advance(350 * 1000);
  const reclaimed = await h.runners.reclaimStaleHeartbeats();
  assert.equal(reclaimed, 1);
  const hbMsgs = h.deliveredMessages.filter((m) => m.subscription.runnerId === rHb.id);
  assert.equal(hbMsgs.length, 1);
  assert.match(hbMsgs[0].message, /\btimed_out\b/i);
  assert.match(hbMsgs[0].message, /heartbeat expired/i);
  assert.equal(
    h.directives.created.filter((d) => d.params.correlationId === `runner-term-${rHb.id}`).length,
    1,
  );

  // 5. Failed via failQueuedRunner
  const rQueuedFail = await h.runners.dispatchCard({ cardId: '1000000000000000205' }, ENGINEERING, {
    route: 'operator',
  });
  await h.runners.failQueuedRunner(rQueuedFail.id, {
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: 'example-org/example-repo',
    jobName: rQueuedFail.jobName,
    error: 'token mint refused',
  });
  const qFailMsgs = h.deliveredMessages.filter((m) => m.subscription.runnerId === rQueuedFail.id);
  assert.equal(qFailMsgs.length, 1);
  assert.match(qFailMsgs[0].message, /\bfailed\b/i);
  assert.ok(qFailMsgs[0].message.includes('token mint refused'));

  // 6. Failed via job-creation failure
  const failingKube = new FakeKube();
  failingKube.createJob = async () => {
    const err = new Error('quota exceeded in runners namespace');
    err.status = 403;
    throw err;
  };
  const hFail = buildHarness({ cardMap: cards, kube: failingKube });
  await assert.rejects(
    () =>
      hFail.runners.dispatchCard({ cardId: '1000000000000000206' }, ENGINEERING, {
        route: 'operator',
      }),
    /not permitted to create runner jobs|job creation/i,
  );
  assert.equal(hFail.deliveredMessages.length, 1);
  assert.match(hFail.deliveredMessages[0].message, /\bfailed\b/i);
  assert.match(hFail.deliveredMessages[0].message, /job creation failed/i);
  assert.equal(hFail.directives.created.length, 1);
});

test('duplicate terminal callbacks (concurrent & sequential) and repeated reconciler passes emit zero duplicate messages and zero duplicate owner wakes', async () => {
  const cardId = '1000000000000000301';
  const cardMap = new Map([[cardId, makeCardDoc({ cardId })]]);
  let deliverDelayResolve;
  let deliverCalls = 0;
  const h = buildHarness({
    cardMap,
    deliverConversation: async () => {
      deliverCalls++;
      if (deliverCalls === 1) {
        await new Promise((r) => {
          deliverDelayResolve = r;
        });
      }
      return { ok: true, postId: `post-${deliverCalls}` };
    },
  });

  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });

  // Fire two concurrent terminal notifications for the exact same runnerId!
  const p1 = h.runnerNotifications.notifyTerminal(created, 'failed', {
    error: 'build failed',
  });
  const p2 = h.runnerNotifications.notifyTerminal(created, 'failed', {
    error: 'build failed',
  });
  await new Promise((r) => setImmediate(r));
  deliverDelayResolve();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.delivered, true);
  assert.equal(res2.delivered, false);
  assert.equal(res2.duplicate, true);
  assert.equal(deliverCalls, 1);
  assert.equal(h.directives.created.length, 1);

  // Sequential duplicate callback + multiple reconciler passes -> still 1 message & 1 wake.
  const res3 = await h.runnerNotifications.notifyTerminal(created, 'failed', {
    error: 'build failed',
  });
  assert.equal(res3.delivered, false);
  assert.equal(res3.duplicate, true);

  await h.runnerNotifications.reconcile();
  await h.runnerNotifications.reconcile();
  assert.equal(deliverCalls, 1);
  assert.equal(h.directives.created.length, 1);
});

test('delivery failure records retryable backoff, creates exact 1 visible card/blocker escalation comment, and recovers cleanly on retry without duplicating', async () => {
  const cardId = '1000000000000000401';
  const cardMap = new Map([[cardId, makeCardDoc({ cardId })]]);
  let outage = true;
  const postedMessages = [];
  const blockerComments = [];

  const h = buildHarness({
    cardMap,
    deliverConversation: async (payload) => {
      if (outage) return { ok: false, error: 'mattermost 503 service unavailable' };
      postedMessages.push(payload);
      return { ok: true, postId: `post-${postedMessages.length}` };
    },
    escalateBlocker: async (payload) => {
      blockerComments.push(payload);
      return { commentId: `blk-${blockerComments.length}` };
    },
  });

  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });

  // Attempt 1 during outage: fails delivery, creates exact 1 visible blocker escalation, wakes owner once.
  await h.runners.complete(
    created.id,
    validateRunnerResultInput({ status: 'failed', error: 'unit tests failed' }),
    { kind: 'runner', runnerId: created.id, slug: 'hub' },
  );

  assert.equal(postedMessages.length, 0);
  assert.equal(blockerComments.length, 1, 'delivery failure must create visible card blocker');
  assert.match(blockerComments[0].comment, /## BLOCKER:/);
  assert.ok(blockerComments[0].comment.includes(created.id));
  assert.match(blockerComments[0].comment, /mattermost 503 service unavailable/);
  assert.equal(h.directives.created.length, 1, 'owner still woken despite chat outage');

  const sub1 = await h.runnerNotifications.getSubscription(created.id);
  assert.equal(sub1.status, 'escalated');
  assert.equal(sub1.attempts, 1);
  assert.equal(sub1.blockerCardCommentId, 'blk-1');
  assert.ok(sub1.blockerEscalatedAt);
  assert.ok(sub1.nextRetryAt, 'bounded retry must be scheduled');

  // Reconcile BEFORE backoff expires -> does not hammer chat or spam blocker comments.
  h.advance(5_000);
  const earlyReconcile = await h.runnerNotifications.reconcile();
  assert.equal(earlyReconcile.retried, 0);
  assert.equal(blockerComments.length, 1);

  // Attempt 2 still during outage after backoff -> increments attempts, STILL exact 1 blocker comment!
  h.advance(20_000);
  const failReconcile = await h.runnerNotifications.reconcile();
  assert.equal(failReconcile.retried, 1);
  assert.equal(failReconcile.failed, 1);
  assert.equal(blockerComments.length, 1, 'must never spam duplicate blocker comments');
  assert.equal(h.directives.created.length, 1, 'must never duplicate owner wake on retry');
  const sub2 = await h.runnerNotifications.getSubscription(created.id);
  assert.equal(sub2.attempts, 2);

  // Outage ends -> attempt 3 succeeds cleanly!
  outage = false;
  h.advance(40_000);
  const okReconcile = await h.runnerNotifications.reconcile();
  assert.equal(okReconcile.retried, 1);
  assert.equal(okReconcile.delivered, 1);
  assert.equal(postedMessages.length, 1, 'exactly 1 final status message after recovery');
  assert.ok(postedMessages[0].message.includes(created.id));
  assert.ok(postedMessages[0].message.includes('unit tests failed'));
  assert.equal(h.directives.created.length, 1, 'zero duplicate owner wakes after recovery');
  assert.equal(blockerComments.length, 1, 'zero duplicate blocker comments after recovery');

  const subFinal = await h.runnerNotifications.getSubscription(created.id);
  assert.equal(subFinal.status, 'delivered');
  assert.equal(subFinal.lastError, '');
  assert.equal(subFinal.nextRetryAt, null);

  // Subsequent reconciler pass is a complete no-op.
  h.advance(60_000);
  const noopReconcile = await h.runnerNotifications.reconcile();
  assert.equal(noopReconcile.checked, 0);
  assert.equal(postedMessages.length, 1);
});

test('missed terminal callback is recovered by bounded reconciler within <= 2 min SLA', async () => {
  const cardId = '1000000000000000501';
  const cardMap = new Map([[cardId, makeCardDoc({ cardId })]]);
  const h = buildHarness({ cardMap });

  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });

  // Simulate a missed terminal callback (DB row reached terminal 'failed', but notifyTerminal never ran).
  await h.runnerPool.query(
    `UPDATE runners SET status = 'failed', result = $2, completed_at = now() WHERE id = $1`,
    [
      created.id,
      JSON.stringify({
        error: 'process crashed before callback',
        reportedAt: new Date(h.now()).toISOString(),
      }),
    ],
  );
  assert.equal(h.deliveredMessages.length, 0);

  // Reconciler ticks within <= 2 minutes (30s default interval).
  h.advance(RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS);
  const rec = await h.runnerNotifications.reconcile();
  assert.equal(rec.recovered, 1);
  assert.equal(rec.delivered, 1);
  assert.equal(h.deliveredMessages.length, 1);
  assert.ok(h.deliveredMessages[0].message.includes(created.id));
  assert.match(h.deliveredMessages[0].message, /\bfailed\b/i);
  assert.ok(h.deliveredMessages[0].message.includes('process crashed before callback'));
  assert.equal(h.directives.created.length, 1);

  // Second reconcile pass does not redeliver.
  h.advance(RUNNER_NOTIFICATIONS_RECONCILE_INTERVAL_MS);
  const rec2 = await h.runnerNotifications.reconcile();
  assert.equal(rec2.checked, 0);
  assert.equal(h.deliveredMessages.length, 1);
  assert.equal(h.directives.created.length, 1);
});

test('governed HTTP routes enforce fail-closed 403 on cross-tenant/unauthorized access and confirm durable subscription existence', async () => {
  const cardId = '1000000000000000601';
  const cardMap = new Map([
    [
      cardId,
      makeCardDoc({
        cardId,
        repo: 'example-org/acme-content',
        origin: 'thread:mattermost:acmeroot1234',
        ownsPath: 'wiki/index.md',
      }),
    ],
  ]);
  const h = buildHarness({ cardMap });

  const acmeRunner = await h.runners.dispatchCard({ cardId }, TENANT_ACME, {
    slug: 'acme',
    route: 'tenant',
  });
  const hubRunner = await h.runners.create(
    {
      repo: 'example-org/example-repo',
      base: 'main',
      branch: 'card/no-sub-test',
      title: 'Cardless hub runner',
      body: 'No card attached',
      reason: 'test',
      ticket: '',
      review: true,
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'README.md', line: 'ok' }] },
    },
    ENGINEERING,
  );
  const OTHER_AGENT = {
    kind: 'hub-agent',
    slug: 'hub',
    persona: 'other-seat',
    role: 'engineering',
    scopes: ['runners:create', 'runners:read'],
  };
  const TENANT_ACME_OTHER = { kind: 'tenant', slug: 'acme', persona: 'other-seat' };

  const tokens = new Map([
    ['tok-hub', HUB],
    ['tok-eng', ENGINEERING],
    ['tok-other-agent', OTHER_AGENT],
    ['tok-read', READONLY_AGENT],
    ['tok-noscope', NO_SCOPE_AGENT],
    ['tok-acme', TENANT_ACME],
    ['tok-acme-other', TENANT_ACME_OTHER],
    ['tok-beta', TENANT_BETA],
    ['tok-boot', { kind: 'runner', runnerId: acmeRunner.id, slug: 'acme' }],
  ]);

  const tenants = {
    async mustExist(slug) {
      if (!['hub', 'acme', 'beta'].includes(slug)) {
        const err = new Error('unknown tenant');
        err.status = 404;
        throw err;
      }
      return { slug };
    },
  };

  const router = buildRouter({
    db: { query: async () => ({ rows: [] }) },
    tenants,
    audit: h.audit,
    runners: h.runners,
    runnerNotifications: h.runnerNotifications,
    config: {},
  });

  const handler = createHandler({
    router,
    authenticator: {
      authenticate: async (req) => {
        const auth = String(req.headers.authorization || '');
        const tok = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        return tokens.get(tok) || null;
      },
    },
    readiness: async () => true,
  });
  const srv = await startHttpServer(handler);
  try {
    const req = async (method, path, token, body = null) => {
      const res = await fetch(`${srv.url}${path}`, {
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    // 1. Tenant acme can inspect its own card-dispatched runner subscription -> 200 confirmed.
    const ownGet = await req(
      'GET',
      `/api/tenants/acme/runners/${acmeRunner.id}/subscription`,
      'tok-acme',
    );
    assert.equal(ownGet.status, 200);
    assert.equal(ownGet.body.subscribed, true);
    assert.equal(ownGet.body.subscription.runnerId, acmeRunner.id);
    assert.equal(ownGet.body.subscription.status, 'subscribed');

    // 2. Cross-tenant beta accessing acme's URL -> 403 fail closed.
    const crossUrl = await req(
      'GET',
      `/api/tenants/acme/runners/${acmeRunner.id}/subscription`,
      'tok-beta',
    );
    assert.equal(crossUrl.status, 403);

    // 3. Cross-tenant beta passing acme's runnerId under /api/tenants/beta/... -> 403 fail closed!
    const crossRunnerGet = await req(
      'GET',
      `/api/tenants/beta/runners/${acmeRunner.id}/subscription`,
      'tok-beta',
    );
    assert.equal(crossRunnerGet.status, 403);
    const crossRunnerPost = await req(
      'POST',
      `/api/tenants/beta/runners/${acmeRunner.id}/subscription`,
      'tok-beta',
      {
        originChannel: 'mattermost',
        originThreadId: 'evilthread9999',
      },
    );
    assert.equal(crossRunnerPost.status, 403);

    // 4. Tenant token trying hub-level /api/runners/:id/subscription -> 403 fail closed.
    const tenantOnHub = await req('GET', `/api/runners/${acmeRunner.id}/subscription`, 'tok-acme');
    assert.equal(tenantOnHub.status, 403);

    // 5. Unauthorized hub-agent (missing runners:read / runners:create) and runner bootstrap token -> 403.
    const noScopeGet = await req(
      'GET',
      `/api/runners/${acmeRunner.id}/subscription`,
      'tok-noscope',
    );
    assert.equal(noScopeGet.status, 403);
    const readOnlyPost = await req(
      'POST',
      `/api/runners/${acmeRunner.id}/subscription`,
      'tok-read',
      {
        originChannel: 'mattermost',
      },
    );
    assert.equal(readOnlyPost.status, 403);
    const bootGet = await req('GET', `/api/runners/${acmeRunner.id}/subscription`, 'tok-boot');
    assert.equal(bootGet.status, 403);

    // 6. Cardless hub runner has NO subscription yet -> GET returns 404 (so agent CANNOT claim watcher active!).
    const missingGet = await req('GET', `/api/runners/${hubRunner.id}/subscription`, 'tok-read');
    assert.equal(missingGet.status, 404);

    // 7. Authorized hub-agent (runners:create) explicitly creates durable subscription -> 201, then GET -> 200.
    const createdPost = await req('POST', `/api/runners/${hubRunner.id}/subscription`, 'tok-eng', {
      originChannel: 'mattermost',
      originThreadId: 'hubthread7788',
      originConversationId: 'chan-ops',
      ownerPersona: 'engineering',
    });
    assert.equal(createdPost.status, 201);
    assert.equal(createdPost.body.subscribed, true);
    assert.equal(createdPost.body.subscription.runnerId, hubRunner.id);
    assert.equal(createdPost.body.subscription.originThreadId, 'hubthread7788');

    const confirmedGet = await req('GET', `/api/runners/${hubRunner.id}/subscription`, 'tok-read');
    assert.equal(confirmedGet.status, 200);
    assert.equal(confirmedGet.body.subscribed, true);
    assert.equal(confirmedGet.body.subscription.originThreadId, 'hubthread7788');

    // 8. Input validation & anti-hijack / anti-spoof enforcement fail closed!
    const badField = await req('POST', `/api/runners/${hubRunner.id}/subscription`, 'tok-eng', {
      unexpectedField: 'nope',
    });
    assert.equal(badField.status, 400);
    const badChannel = await req('POST', `/api/runners/${hubRunner.id}/subscription`, 'tok-eng', {
      originChannel: 'bad channel with spaces!',
    });
    assert.equal(badChannel.status, 400);
    const badTypeThread = await req(
      'POST',
      `/api/runners/${hubRunner.id}/subscription`,
      'tok-eng',
      {
        originThreadId: 12345,
      },
    );
    assert.equal(badTypeThread.status, 400);
    const badTypeCard = await req('POST', `/api/runners/${hubRunner.id}/subscription`, 'tok-eng', {
      cardId: { nested: true },
    });
    assert.equal(badTypeCard.status, 400);

    // Another hub-agent persona with runners:create CANNOT hijack engineering's runner subscription (403).
    const hijackHub = await req(
      'POST',
      `/api/runners/${hubRunner.id}/subscription`,
      'tok-other-agent',
      {
        originChannel: 'mattermost',
        originThreadId: 'hijackedthread',
      },
    );
    assert.equal(hijackHub.status, 403);

    // Another persona on the same tenant CANNOT hijack acme engineering's runner subscription (403).
    const hijackTenant = await req(
      'POST',
      `/api/tenants/acme/runners/${acmeRunner.id}/subscription`,
      'tok-acme-other',
      {
        originChannel: 'mattermost',
        originThreadId: 'hijackedthread',
      },
    );
    assert.equal(hijackTenant.status, 403);

    // Non-hub caller CANNOT spoof originPrincipalSubject or override authoritative ownerPersona (403).
    const spoofPrincipal = await req(
      'POST',
      `/api/runners/${hubRunner.id}/subscription`,
      'tok-eng',
      {
        originPrincipalSubject: 'sub-victim',
        originPrincipalEmail: 'victim@example.test',
      },
    );
    assert.equal(spoofPrincipal.status, 403);
    const overrideOwner = await req(
      'POST',
      `/api/runners/${hubRunner.id}/subscription`,
      'tok-eng',
      {
        ownerPersona: 'other-seat',
      },
    );
    assert.equal(overrideOwner.status, 403);

    // Re-calling POST .../subscription by the creator preserves existing non-empty routing fields (no overwrite).
    const reconfirm = await req('POST', `/api/runners/${hubRunner.id}/subscription`, 'tok-eng', {
      originChannel: 'teams',
      originThreadId: 'attempted-overwrite-thread',
      originConversationId: 'attempted-overwrite-conv',
    });
    assert.equal(reconfirm.status, 200);
    assert.equal(reconfirm.body.subscription.originChannel, 'mattermost');
    assert.equal(reconfirm.body.subscription.originThreadId, 'hubthread7788');
    assert.equal(reconfirm.body.subscription.originConversationId, 'chan-ops');

    const hubAgentOnTenantPost = await req(
      'POST',
      `/api/tenants/acme/runners/${acmeRunner.id}/subscription`,
      'tok-eng',
      { originChannel: 'mattermost' },
    );
    assert.equal(hubAgentOnTenantPost.status, 403);
  } finally {
    await srv.close();
  }
});

test('reconciler overlap guard, bounded maxAttempts exhaustion, late subscription on terminal runner, and secret redaction', async () => {
  const cardId = '1000000000000000701';
  const cardMap = new Map([[cardId, makeCardDoc({ cardId })]]);
  const leakedSecret = ['ghp', 'a'.repeat(36)].join('_');
  const blockerComments = [];
  let releaseReconcile;
  let deliverAttempts = 0;

  const h = buildHarness({
    cardMap,
    deliverConversation: async () => {
      deliverAttempts++;
      if (deliverAttempts === 2) {
        await new Promise((r) => {
          releaseReconcile = r;
        });
      }
      return { ok: false, error: `chat proxy failed with ${leakedSecret}` };
    },
    escalateBlocker: async (payload) => {
      blockerComments.push(payload);
      return { commentId: `blk-${blockerComments.length}` };
    },
  });
  h.runnerNotifications.maxAttempts = 3;

  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });
  await h.runners.complete(
    created.id,
    validateRunnerResultInput({
      status: 'failed',
      error: `push rejected while using token ${leakedSecret}`,
    }),
    { kind: 'runner', runnerId: created.id, slug: 'hub' },
  );

  // Secret must be redacted from blocker escalation comment and persisted subscription errors.
  assert.equal(blockerComments.length, 1);
  assert.equal(blockerComments[0].comment.includes(leakedSecret), false);
  const after1 = await h.runnerNotifications.getSubscription(created.id);
  assert.equal(after1.terminalError.includes(leakedSecret), false);
  assert.equal(after1.lastError.includes(leakedSecret), false);

  // Overlap guard: concurrent reconcile returns skipped: 'in_flight'.
  h.advance(20_000);
  const recA = h.runnerNotifications.reconcile();
  await new Promise((r) => setImmediate(r));
  const recOverlap = await h.runnerNotifications.reconcile();
  assert.equal(recOverlap.skipped, 'in_flight');
  releaseReconcile();
  await recA;

  // Attempt 3 exhausts maxAttempts (3) -> nextRetryAt becomes null and stops retrying.
  h.advance(40_000);
  await h.runnerNotifications.reconcile();
  const after3 = await h.runnerNotifications.getSubscription(created.id);
  assert.equal(after3.attempts, 3);
  assert.equal(after3.nextRetryAt, null);
  assert.equal(after3.status, 'escalated');

  h.advance(300_000);
  const recExhausted = await h.runnerNotifications.reconcile();
  assert.equal(recExhausted.checked, 0);
  assert.equal(deliverAttempts, 3);
  assert.equal(blockerComments.length, 1);

  // Late subscription on an already-terminal runner triggers immediate delivery.
  const lateMessages = [];
  const hLate = buildHarness({
    cardMap: new Map(),
    deliverConversation: async (payload) => {
      lateMessages.push(payload);
      return { ok: true, postId: 'late-1' };
    },
  });
  const cardless = await hLate.runners.create(
    {
      repo: 'example-org/example-repo',
      base: 'main',
      branch: 'card/late-sub',
      title: 'Already finished runner',
      body: 'Already finished',
      reason: 'test',
      ticket: '',
      review: true,
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'README.md', line: 'ok' }] },
    },
    HUB,
  );
  await hLate.runners.complete(
    cardless.id,
    validateRunnerResultInput({ status: 'failed', error: 'already failed before subscribe' }),
    { kind: 'runner', runnerId: cardless.id, slug: 'hub' },
  );
  const lateRunner = await hLate.runners.get(cardless.id);
  const subRes = await hLate.runnerNotifications.subscribeForPrincipal(HUB, lateRunner, {
    originChannel: 'mattermost',
    originThreadId: 'latethread1234',
    ownerPersona: 'engineering',
  });
  assert.equal(subRes.subscribed, true);
  assert.equal(subRes.subscription.status, 'delivered');
  assert.equal(lateMessages.length, 1);
  assert.ok(lateMessages[0].message.includes('already failed before subscribe'));
});

test('owner-wake run-turn directives pass real directives.js validateDirectiveInput AND real sidecar handlers["run-turn"]', async () => {
  const cardId = '1000000000000000801';
  const cardMap = new Map([[cardId, makeCardDoc({ cardId })]]);
  const h = buildHarness({ cardMap });

  const created = await h.runners.dispatchCard({ cardId }, ENGINEERING, { route: 'operator' });
  await h.runners.complete(
    created.id,
    validateRunnerResultInput({ status: 'failed', error: 'unit test failed' }),
    { kind: 'runner', runnerId: created.id, slug: 'hub' },
  );

  assert.equal(h.directives.created.length, 1);
  const emitted = h.directives.created[0];

  // 1. Validate against real Control API directives.js validator (catches missing model/tools/rule/correlationId).
  const validated = validateDirectiveInput({
    type: emitted.type,
    reason: emitted.reason,
    ticket: emitted.ticket,
    params: emitted.params,
  });
  assert.equal(validated.type, 'run-turn');
  assert.equal(validated.params.rule, 'RUNNER_TERMINAL');
  assert.equal(validated.params.correlationId, `runner-term-${created.id}`);
  assert.ok(validated.params.model && validated.params.model.length > 0);
  assert.ok(Array.isArray(validated.params.tools) && validated.params.tools.length > 0);

  // 2. Execute against real sidecar handlers['run-turn'] (catches sidecar rejections masked by FakeDirectives!).
  const rpcCalls = [];
  const sidecarHandlers = createSidecarHandlers({
    config: {
      tenantSlug: 'hub',
      overlayDir: '/tmp/nonexistent-overlay',
      runTurn: { maxTimeoutSeconds: 600 },
    },
    gateway: {
      rpc: {
        enabled: true,
        async runTurn(args) {
          rpcCalls.push(args);
          return { ok: true, runId: 'rpc-run-1', reply: 'acknowledged', status: 'ok' };
        },
      },
    },
    kube: {},
    state: { paused: false },
    backup: {},
  });
  const sidecarResult = await sidecarHandlers['run-turn']({
    id: emitted.id,
    type: validated.type,
    params: validated.params,
  });
  assert.notEqual(
    sidecarResult?.__status,
    'rejected',
    `sidecar rejected owner-wake directive: ${JSON.stringify(sidecarResult)}`,
  );
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0].params.agentId, 'engineering');
  assert.equal(rpcCalls[0].params.sessionKey, `agent:engineering:card:${cardId}`);
  assert.equal(sidecarResult.correlationId, `runner-term-${created.id}`);
  assert.equal(sidecarResult.agent, 'engineering');
  assert.equal(sidecarResult.cardId, cardId);
});

test('originResolver enriches missing thread/conversation IDs even when originChannel or originPrincipalSubject is already set (without clobbering existing fields)', async () => {
  const store = new MemRunnerNotificationStore();
  const delivered = [];
  let resolveCalls = 0;

  const svc = new RunnerNotifications({
    store,
    directives: new FakeDirectives(),
    audit: new FakeAudit(),
    hubSlug: 'hub',
    originResolver: async ({ cardId }) => {
      resolveCalls++;
      if (cardId === '1000000000000000902') {
        return {
          originChannel: 'mattermost', // must NOT overwrite existing 'teams'
          originThreadId: 'teams-root-msg-42',
          originConversationId: '19:teams-conv-42@thread.tacv2',
          ownerPersona: 'main', // must NOT overwrite existing 'engineering'
        };
      }
      return null;
    },
    deliverConversation: async (payload) => {
      delivered.push(payload);
      return { ok: true, postId: 'teams-post-1' };
    },
  });

  // Subscribe with originChannel='teams' + originPrincipalSubject set, but empty thread/conversation IDs.
  const subRes = await svc.subscribe({
    runnerId: 'runner-teams-resolve-1',
    slug: 'hub',
    cardId: '1000000000000000902',
    ownerPersona: 'engineering',
    originChannel: 'teams',
    originPrincipalSubject: 'sub-alice',
  });
  assert.equal(resolveCalls, 1, 'originResolver must run when thread/conversation IDs are empty');
  assert.equal(subRes.subscription.originChannel, 'teams', 'existing originChannel preserved');
  assert.equal(subRes.subscription.ownerPersona, 'engineering', 'existing ownerPersona preserved');
  assert.equal(subRes.subscription.originThreadId, 'teams-root-msg-42');
  assert.equal(subRes.subscription.originConversationId, '19:teams-conv-42@thread.tacv2');

  // Terminal notification delivers cleanly to the resolved Teams thread/conversation!
  const term = await svc.notifyTerminal(
    { id: 'runner-teams-resolve-1', status: 'failed' },
    'failed',
    { error: 'coding pace stop' },
  );
  assert.equal(term.delivered, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].subscription.originChannel, 'teams');
  assert.equal(delivered[0].subscription.originThreadId, 'teams-root-msg-42');
  assert.equal(delivered[0].subscription.originConversationId, '19:teams-conv-42@thread.tacv2');
});

test('PgRunnerNotificationStore executes parameterized SQL for upsert, terminal update, atomic idempotent marks, failure backoff, and blocker escalation', async () => {
  const queries = [];
  const fakeRow = {
    runner_id: 'run-pg-1',
    slug: 'hub',
    card_id: '1000000000000000901',
    owner_persona: 'engineering',
    origin_channel: 'mattermost',
    origin_thread_id: 'rootpg1234',
    origin_conversation_id: 'chan-1',
    origin_principal_subject: '',
    origin_principal_email: '',
    status: 'subscribed',
    terminal_state: '',
    terminal_error: '',
    terminal_pr_url: '',
    terminal_summary: '',
    attempts: 0,
    last_error: '',
    next_retry_at: null,
    conversation_delivered_at: null,
    owner_woken_at: null,
    owner_wake_directive_id: '',
    blocker_card_comment_id: '',
    blocker_escalated_at: null,
    created_at: '2026-12-16T18:00:00.000Z',
    terminal_at: null,
    delivered_at: null,
    updated_at: '2026-12-16T18:00:00.000Z',
  };
  const fakePool = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/INSERT INTO runner_terminal_subscriptions/i.test(sql)) {
        return { rows: [{ ...fakeRow, _inserted: true }] };
      }
      if (/conversation_delivered_at IS NULL/i.test(sql)) {
        return { rows: [{ ...fakeRow, conversation_delivered_at: '2026-12-16T18:05:00.000Z' }] };
      }
      if (/owner_woken_at IS NULL/i.test(sql)) {
        return { rows: [{ ...fakeRow, owner_woken_at: '2026-12-16T18:05:00.000Z' }] };
      }
      if (/blocker_escalated_at IS NULL/i.test(sql)) {
        return {
          rows: [
            {
              ...fakeRow,
              status: 'escalated',
              blocker_card_comment_id: 'cmt-1',
              blocker_escalated_at: '2026-12-16T18:05:00.000Z',
            },
          ],
        };
      }
      return { rows: [fakeRow] };
    },
  };

  const pgStore = new PgRunnerNotificationStore(fakePool);
  const up = await pgStore.upsertSubscription({
    runnerId: 'run-pg-1',
    slug: 'hub',
    cardId: '1000000000000000901',
    ownerPersona: 'engineering',
    originChannel: 'mattermost',
    originThreadId: 'rootpg1234',
    originConversationId: 'chan-1',
  });
  assert.equal(up.created, true);
  assert.equal(up.subscription.runnerId, 'run-pg-1');

  const conv = await pgStore.markConversationDelivered('run-pg-1', {
    deliveredAt: '2026-12-16T18:05:00.000Z',
  });
  assert.equal(conv.newlyMarked, true);

  const wake = await pgStore.markOwnerWoken('run-pg-1', {
    directiveId: 'dir-1',
    wokenAt: '2026-12-16T18:05:00.000Z',
  });
  assert.equal(wake.newlyMarked, true);

  const blk = await pgStore.markBlockerEscalated('run-pg-1', {
    commentId: 'cmt-1',
    escalatedAt: '2026-12-16T18:05:00.000Z',
  });
  assert.equal(blk.newlyEscalated, true);
  assert.equal(blk.subscription.blockerCardCommentId, 'cmt-1');

  await pgStore.listPendingReconcile({ limit: 25, maxAttempts: 5 });
  assert.ok(queries.length >= 5);
  const upsertSql = queries[0].sql;
  assert.match(
    upsertSql,
    /origin_thread_id = CASE WHEN runner_terminal_subscriptions\.origin_thread_id = '' THEN EXCLUDED\.origin_thread_id ELSE runner_terminal_subscriptions\.origin_thread_id END/,
    'PG upsert must not overwrite existing non-empty routing fields',
  );
});

test('PgRunnerNotificationStore.listPendingReconcile converts numeric epoch ms nowMs to ISO timestamptz (#2761)', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      return { rows: [], rowCount: 0 };
    },
  };
  const epochMs = 1766590000000;
  const expectedIso = new Date(epochMs).toISOString();
  const pgStore = new PgRunnerNotificationStore(fakePool, { now: () => epochMs });

  await pgStore.listPendingReconcile({ limit: 25, maxAttempts: 5, nowMs: epochMs });
  assert.equal(queries[0].params[1], expectedIso);

  await pgStore.listPendingReconcile({ limit: 25, maxAttempts: 5 });
  assert.equal(queries[1].params[1], expectedIso);

  await pgStore.listPendingReconcile({ limit: 25, maxAttempts: 5, nowMs: 0 });
  assert.equal(queries[2].params[1], '1970-01-01T00:00:00.000Z');

  await pgStore.listPendingReconcile({
    limit: 25,
    maxAttempts: 5,
    nowMs: new Date('2026-12-24T12:00:00.000Z'),
  });
  assert.equal(queries[3].params[1], '2026-12-24T12:00:00.000Z');

  await pgStore.listPendingReconcile({
    limit: 25,
    maxAttempts: 5,
    nowMs: '2026-12-24T12:00:00.000Z',
  });
  assert.equal(queries[4].params[1], '2026-12-24T12:00:00.000Z');

  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '']) {
    queries.length = 0;
    const storeNullClock = new PgRunnerNotificationStore(fakePool, { now: () => invalid });
    await storeNullClock.listPendingReconcile({ limit: 25, maxAttempts: 5, nowMs: invalid });
    assert.equal(queries[0].params[1], null, `expected null for ${String(invalid)}`);
  }

  queries.length = 0;
  await pgStore.recordDeliveryFailure('run-pg-epoch', {
    error: 'transient',
    nextRetryAt: epochMs + 60_000,
    escalated: true,
  });
  assert.equal(queries[0].params[2], new Date(epochMs + 60_000).toISOString());

  queries.length = 0;
  await pgStore.recordTerminal('run-pg-epoch', {
    terminalState: 'failed',
    terminalAt: epochMs,
  });
  assert.equal(queries[0].params[5], expectedIso);
});

test('coder-dispatch and engineering guidance forbid claiming a watcher is active without confirmed durable runner_id subscription', () => {
  const coderDispatch = readFileSync(
    resolve(repoRoot, 'packs/spoke-base/skills/coder-dispatch/SKILL.md'),
    'utf8',
  );
  assert.match(coderDispatch, /durable.*subscription/i);
  assert.match(coderDispatch, /\/subscription/);
  assert.match(coderDispatch, /never claim.*watcher.*active|not claim.*watcher.*active/i);

  for (const rel of [
    'packs/spoke-base/defaults/personas/engineering/AGENTS.md',
    'packs/hub/defaults/personas/engineering/AGENTS.md',
    'packs/hub-customer/defaults/personas/engineering/AGENTS.md',
  ]) {
    const content = readFileSync(resolve(repoRoot, rel), 'utf8');
    assert.match(content, /watcher/i, `${rel} must cover watcher claim guardrail`);
    assert.match(content, /subscription/i, `${rel} must require durable subscription confirmation`);
  }
});
