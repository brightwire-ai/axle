import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { AdapterRegistry } from '../src/assistant/adapters.js';
import { AssistantTurns, TurnStore } from '../src/assistant/turns.js';
import { parseCardBrief } from '../src/card-dispatch.js';
import {
  checkAlreadyShipped,
  DelegatedFollowupService,
  extractBriefShippedRefs,
  extractPrRefFromCard,
  MemDelegatedFollowupStore,
  PgDelegatedFollowupStore,
  RECONCILE_DEFAULT_INTERVAL_SECONDS,
  resolveFreshPrEvidence,
  STALE_PENDING_FALLBACK_MS,
} from '../src/delegated-followup.js';
import { FastPath, renderTurnMessage } from '../src/fastpath.js';
import { createGithubHook, parseGithubWebhook } from '../src/hooks/github.js';
import { MemoryMentionQueue, MentionQueueApi } from '../src/mention-queue.js';
import { Runners } from '../src/runners.js';
import { FakeAudit, MemPool } from './fakes.js';

const WEBHOOK_SECRET = `whsec-${'a'.repeat(24)}`;
const SHA_1 = 'abc1234def56789012345678901234567890abcd';
const SHA_2 = 'def5678abc123456789012345678901234567890';
const REPO = 'example-org/example-repo';

function sign(raw, secret = WEBHOOK_SECRET) {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

function humanPrincipal(overrides = {}) {
  return {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    subject: 'sub-alice',
    email: 'alice@example.test',
    client: 'openwebui',
    authorizedParty: 'openwebui-client',
    audiences: ['openwebui-aud'],
    ...overrides,
  };
}

function assistantQueueConfig() {
  return {
    enabled: true,
    assistantQueueEnabled: true,
    assistantAccounts: [],
    queue: {
      callers: [
        {
          kind: 'service-account',
          clientId: 'poller-1',
          responder: 'haa',
          scopes: ['mentions:read', 'mentions:ack'],
        },
      ],
      claimTimeoutSeconds: 600,
      maxPending: 100,
      maxWaitSeconds: 5,
      retentionHours: 24,
    },
    limits: {
      turnsPerMinute: 60,
      turnsPerDay: 500,
      maxQueueSeconds: 900,
      maxTurnSeconds: 900,
      conversationMessages: 20,
      conversationCharacters: 32000,
    },
    rules: [
      {
        name: 'openwebui-haa',
        door: 'openwebui',
        mention: 'hub-admin-assistant',
        clientId: 'openwebui-client',
        audience: 'openwebui-aud',
        responders: [{ name: 'haa', route: { type: 'queue' }, mode: 'pull', priority: 1 }],
      },
    ],
  };
}

async function startServer(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// ---------------------------------------------------------------------------
// 1. Fresh PR evidence resolution: CHANGES_REQUESTED, stale-head, dismissed,
//    closed/merged PR, and missing access escalation (fail closed)
// ---------------------------------------------------------------------------

test('resolveFreshPrEvidence: standing CHANGES_REQUESTED blocks waiting on reviewer with blocker and nextAction', async () => {
  const github = {
    async pullRequest() {
      return {
        number: 1543,
        state: 'open',
        merged: false,
        draft: false,
        headSha: SHA_1,
        url: `https://github.com/${REPO}/pull/1543`,
      };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 6384607764,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1,
          submittedAt: '2026-12-17T03:32:13.000Z',
          body: 'Missing acceptance test.',
        },
      ];
    },
  };

  const ev = await resolveFreshPrEvidence({ github, repo: REPO, prNumber: 1543 });
  assert.equal(ev.ok, true);
  assert.equal(ev.allowWaitingOnReviewer, false);
  assert.equal(ev.disposition, 'changes_requested');
  assert.equal(ev.headSha, SHA_1);
  assert.equal(ev.changesRequestedBy.length, 1);
  assert.equal(ev.changesRequestedBy[0].author, 'independent-reviewer');
  assert.match(ev.blocker, /CHANGES_REQUESTED/);
  assert.match(ev.blocker, /6384607764/);
  assert.match(ev.nextAction, /Do not mark intentionally-idle waiting on reviewer/i);
});

test('resolveFreshPrEvidence: stale-head CHANGES_REQUESTED is ignored after newer push, and DISMISSED restores/clears accurately', async () => {
  const staleGithub = {
    async pullRequest() {
      return {
        number: 1543,
        state: 'open',
        merged: false,
        draft: false,
        headSha: SHA_2,
        url: `https://github.com/${REPO}/pull/1543`,
      };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 1001,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1, // older SHA superseded by SHA_2
          submittedAt: '2026-12-17T03:32:13.000Z',
        },
      ];
    },
  };
  const staleEv = await resolveFreshPrEvidence({ github: staleGithub, repo: REPO, prNumber: 1543 });
  assert.equal(staleEv.ok, true);
  assert.equal(staleEv.staleReviewCount, 1);
  assert.equal(staleEv.changesRequestedBy.length, 0);
  assert.equal(staleEv.allowWaitingOnReviewer, true);
  assert.equal(staleEv.disposition, 'waiting_on_reviewer');

  // Dismissing an approval that superseded CHANGES_REQUESTED on SHA_2 brings CHANGES_REQUESTED back.
  const dismissedApprovalGithub = {
    async pullRequest() {
      return { number: 1543, state: 'open', merged: false, headSha: SHA_2 };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 10,
          author: 'rev-a',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_2,
          submittedAt: '2026-12-17T03:00:00Z',
        },
        {
          id: 11,
          author: 'rev-a',
          state: 'APPROVED',
          commitId: SHA_2,
          submittedAt: '2026-12-17T03:05:00Z',
        },
        {
          id: 12,
          author: 'rev-a',
          state: 'DISMISSED',
          commitId: SHA_2,
          submittedAt: '2026-12-17T03:10:00Z',
        },
      ];
    },
  };
  const restoredEv = await resolveFreshPrEvidence({
    github: dismissedApprovalGithub,
    repo: REPO,
    prNumber: 1543,
  });
  assert.equal(restoredEv.disposition, 'changes_requested');
  assert.equal(restoredEv.allowWaitingOnReviewer, false);
});

test('resolveFreshPrEvidence: missing GitHub client or 403/404/error fails closed with escalate_access (never waiting on reviewer)', async () => {
  const noClient = await resolveFreshPrEvidence({ github: null, repo: REPO, prNumber: 1543 });
  assert.equal(noClient.ok, false);
  assert.equal(noClient.accessMissing, true);
  assert.equal(noClient.allowWaitingOnReviewer, false);
  assert.equal(noClient.disposition, 'escalate_access');
  assert.match(noClient.nextAction, /do not grant write permissions or auto-spend/i);

  const deniedPr = await resolveFreshPrEvidence({
    github: {
      async pullRequest() {
        throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      },
      async listPullRequestReviews() {
        return [];
      },
    },
    repo: REPO,
    prNumber: 1543,
  });
  assert.equal(deniedPr.allowWaitingOnReviewer, false);
  assert.equal(deniedPr.disposition, 'escalate_access');
  assert.equal(deniedPr.reason, 'github_access_denied');

  const deniedReviews = await resolveFreshPrEvidence({
    github: {
      async pullRequest() {
        return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
      },
      async listPullRequestReviews() {
        throw Object.assign(new Error('Forbidden'), { status: 403 });
      },
    },
    repo: REPO,
    prNumber: 1543,
  });
  assert.equal(deniedReviews.allowWaitingOnReviewer, false);
  assert.equal(deniedReviews.disposition, 'escalate_access');
  assert.equal(deniedReviews.reason, 'review_access_denied');
});

test('resolveFreshPrEvidence: closed and merged PRs never allow waiting on reviewer', async () => {
  const mergedEv = await resolveFreshPrEvidence({
    github: {
      async pullRequest() {
        return { number: 1535, state: 'closed', merged: true, headSha: SHA_1, mergeCommit: SHA_2 };
      },
      async listPullRequestReviews() {
        return [];
      },
    },
    repo: REPO,
    prNumber: 1535,
  });
  assert.equal(mergedEv.disposition, 'pr_merged');
  assert.equal(mergedEv.allowWaitingOnReviewer, false);

  const closedEv = await resolveFreshPrEvidence({
    github: {
      async pullRequest() {
        return { number: 1543, state: 'closed', merged: false, headSha: SHA_1 };
      },
      async listPullRequestReviews() {
        return [];
      },
    },
    repo: REPO,
    prNumber: 1543,
  });
  assert.equal(closedEv.disposition, 'pr_closed');
  assert.equal(closedEv.allowWaitingOnReviewer, false);
});

// ---------------------------------------------------------------------------
// 2. FastPath integration: fresh PR evidence before allowing waiting on reviewer
// ---------------------------------------------------------------------------

test('FastPath resolves fresh PR evidence on REPORT wake and forbids intentionally-idle waiting on reviewer when CHANGES_REQUESTED exists', async () => {
  const audit = new FakeAudit();
  const createdDirectives = [];
  const prUrl = `https://github.com/${REPO}/pull/1543`;
  const github = {
    async pullRequest() {
      return {
        number: 1543,
        state: 'open',
        merged: false,
        draft: false,
        headSha: SHA_1,
        url: prUrl,
      };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 6384607764,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1,
          submittedAt: '2026-12-17T03:32:13.000Z',
        },
      ];
    },
  };
  const followupStore = new MemDelegatedFollowupStore();
  const delegatedFollowup = new DelegatedFollowupService({
    store: followupStore,
    github,
    audit,
    hubSlug: 'hub',
  });
  await delegatedFollowup.registerLink(humanPrincipal(), {
    conversationId: 'chat-1',
    door: 'openwebui',
    cardId: 'card-1001',
    repo: REPO,
    prNumber: 1543,
    ownerAgent: 'engineering',
  });

  const cursorRows = new Map([
    [
      'card-1001',
      {
        cardId: 'card-1001',
        lastSeenAt: '2026-12-17T03:30:00.000Z',
        lastCommentId: 'c0',
        lastWakeAt: null,
      },
    ],
  ]);
  const pool = {
    async query(sql) {
      if (/FROM project_fastpath/i.test(sql)) return { rows: [...cursorRows.values()] };
      if (/FROM tokens/i.test(sql)) return { rows: [{ persona: 'engineering' }] };
      return { rows: [] };
    },
  };
  const client = {
    async call(_slug, tool) {
      if (tool === 'planka_list_projects') {
        return {
          items: [{ id: 'p1', name: 'Platform' }],
          included: { boards: [{ id: 'b1', projectId: 'p1', name: 'Delivery' }] },
        };
      }
      if (tool === 'planka_board_summary') {
        return {
          board: { id: 'b1', name: 'Delivery' },
          epic: { id: 'epic1', state: { status: 'active', owner: 'engineering' } },
          cards: [
            {
              id: 'card-1001',
              name: 'Fix handoff',
              list: 'QA',
              state: { owner: 'engineering', card: 'C-1001' },
              lastComment: { at: '2026-12-17T03:32:02.000Z' },
            },
          ],
        };
      }
      if (tool === 'planka_list_comments') {
        return {
          comments: [
            {
              id: 'c1',
              by: 'coding-agent',
              shape: 'REPORT',
              kind: 'coding-agent',
              createdAt: '2026-12-17T03:32:02.000Z',
              text: `## REPORT coding-agent\nstate: **succeeded**\npr: ${prUrl} (#1543)\npr.url: ${prUrl}\npr.number: 1543\npr.sha: ${SHA_1}`,
            },
          ],
        };
      }
      return {};
    },
  };
  const directives = {
    async list() {
      return [];
    },
    async create(slug, spec) {
      const row = { id: `dir-${createdDirectives.length + 1}`, slug, ...spec };
      createdDirectives.push(row);
      return row;
    },
  };

  const fp = new FastPath({
    pool,
    audit,
    client,
    directives,
    github,
    delegatedFollowup,
    config: { mode: 'act', tenants: { hub: { enabled: true, mode: 'act' } }, hubSlug: 'hub' },
  });

  const res = await fp.runTenant('hub');
  assert.equal(createdDirectives.length, 1);
  const turnMsg = createdDirectives[0].params.message;
  assert.match(turnMsg, /Fresh PR evidence: example-org\/example-repo#1543/);
  assert.match(turnMsg, /disposition: changes_requested/);
  assert.match(turnMsg, /Do NOT record `## SWEEP intentionally-idle waiting on reviewer`/);
  assert.equal(res.boards[0].wakes[0].prEvidence.allowWaitingOnReviewer, false);
  assert.equal(res.boards[0].wakes[0].prEvidence.disposition, 'changes_requested');

  // Verify the linked Open WebUI user also received the follow-up event in inbox!
  const inbox = await delegatedFollowup.listInbox(humanPrincipal());
  assert.equal(inbox.followups.length, 1);
  assert.equal(inbox.followups[0].transitionKind, 'review_changes_requested');
  assert.equal(inbox.followups[0].deliveryState, 'inbox');
});

test('renderTurnMessage without pre-fetched prEvidence still requires fresh PR verification before waiting on reviewer', () => {
  const msg = renderTurnMessage(
    {
      rule: 'REPORT',
      cardId: 'card-2',
      card: 'Card 2',
      list: 'QA',
      detail: '## REPORT coding-agent',
      by: 'coding-agent',
      at: '2026-12-17T03:32:02.000Z',
      merged: 1,
    },
    { board: { id: 'b1', name: 'Delivery' } },
    { correlationId: 'corr-2', tools: ['planka_get_card'], model: 'default', timeoutSeconds: 300 },
  );
  assert.match(msg, /fresh PR state\/head SHA\/latest applicable reviews/i);
  assert.match(msg, /Do NOT record `## SWEEP intentionally-idle waiting on reviewer`/);
});

// ---------------------------------------------------------------------------
// 3. Ordering (forward & reverse), duplicates, lost webhooks, closed PR,
//    missing access escalation — exactly one notification per transition
// ---------------------------------------------------------------------------

test('forward ordering (report -> review) + duplicate replays emit exactly one notification per transition and zero idle loop', async () => {
  const audit = new FakeAudit();
  const ownerRoutes = [];
  let reviews = [];
  const github = {
    async pullRequest() {
      return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
    },
    async listPullRequestReviews() {
      return reviews;
    },
  };
  const service = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github,
    audit,
    hubSlug: 'hub',
    onOwnerRoute: async (payload) => ownerRoutes.push(payload),
  });
  await service.registerLink(humanPrincipal(), {
    conversationId: 'chat-fwd',
    door: 'openwebui',
    cardId: 'card-fwd',
    runnerId: 'run-fwd',
    repo: REPO,
    prNumber: 1543,
    ownerAgent: 'engineering',
  });

  // Step 1: runner report arrives BEFORE any review exists.
  const r1 = await service.handleRunnerReport({
    slug: 'hub',
    runnerId: 'run-fwd',
    cardId: 'card-fwd',
    status: 'succeeded',
    repo: REPO,
    pr: { number: 1543, url: `https://github.com/${REPO}/pull/1543`, sha: SHA_1 },
  });
  assert.equal(r1.results[0].emitted, true);
  assert.equal(r1.results[0].event.transitionKind, 'runner_succeeded');
  assert.equal(ownerRoutes.length, 0);

  // Step 2: review webhook arrives with CHANGES_REQUESTED on SHA_1.
  reviews = [
    {
      id: 6384607764,
      author: 'independent-reviewer',
      state: 'CHANGES_REQUESTED',
      commitId: SHA_1,
      submittedAt: '2026-12-17T03:32:13.000Z',
    },
  ];
  const r2 = await service.handleReviewWebhook({
    repo: REPO,
    number: 1543,
    action: 'submitted',
    reviewId: 6384607764,
    reviewState: 'CHANGES_REQUESTED',
    headSha: SHA_1,
  });
  assert.equal(r2.woke, true);
  assert.equal(r2.disposition, 'changes_requested');
  assert.equal(r2.allowWaitingOnReviewer, false);
  assert.equal(ownerRoutes.length, 1);

  // Step 3: duplicate webhook + duplicate report + bounded reconciliation produce ZERO new events or routes.
  const dupWebhook = await service.handleReviewWebhook({
    repo: REPO,
    number: 1543,
    action: 'submitted',
    reviewId: 6384607764,
    reviewState: 'CHANGES_REQUESTED',
    headSha: SHA_1,
  });
  assert.equal(dupWebhook.woke, false);

  const dupReport = await service.handleRunnerReport({
    slug: 'hub',
    runnerId: 'run-fwd',
    cardId: 'card-fwd',
    status: 'succeeded',
    repo: REPO,
    pr: { number: 1543, url: `https://github.com/${REPO}/pull/1543`, sha: SHA_1 },
  });
  assert.equal(dupReport.results[0].emitted, false);
  assert.equal(dupReport.results[0].duplicate, true);

  const rec = await service.reconcile();
  assert.equal(rec.emitted, 0);
  assert.equal(rec.duplicates, 1);
  assert.equal(ownerRoutes.length, 1);

  const inbox = await service.listInbox(humanPrincipal());
  assert.deepEqual(
    inbox.followups.map((f) => f.transitionKind),
    ['runner_succeeded', 'review_changes_requested'],
  );
});

test('reverse ordering (review -> report) never enters waiting on reviewer and produces exactly one CHANGES_REQUESTED notification', async () => {
  const audit = new FakeAudit();
  const ownerRoutes = [];
  const github = {
    async pullRequest() {
      return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 6384607764,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1,
          submittedAt: '2026-12-17T03:32:13.000Z',
        },
      ];
    },
  };
  const service = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github,
    audit,
    hubSlug: 'hub',
    onOwnerRoute: async (payload) => ownerRoutes.push(payload),
  });
  await service.registerLink(humanPrincipal(), {
    conversationId: 'chat-rev',
    door: 'openwebui',
    cardId: 'card-rev',
    runnerId: 'run-rev',
    repo: REPO,
    prNumber: 1543,
    ownerAgent: 'engineering',
  });

  // Step 1: review webhook arrives FIRST.
  const rev = await service.handleReviewWebhook({
    repo: REPO,
    number: 1543,
    action: 'submitted',
    reviewId: 6384607764,
    reviewState: 'CHANGES_REQUESTED',
    headSha: SHA_1,
  });
  assert.equal(rev.woke, true);
  assert.equal(ownerRoutes.length, 1);

  // Step 2: runner report arrives SECOND -> sees CHANGES_REQUESTED on headSha, dedupes, NEVER emits waiting on reviewer!
  const rep = await service.handleRunnerReport({
    slug: 'hub',
    runnerId: 'run-rev',
    cardId: 'card-rev',
    status: 'succeeded',
    repo: REPO,
    pr: { number: 1543, url: `https://github.com/${REPO}/pull/1543`, sha: SHA_1 },
  });
  assert.equal(rep.results[0].emitted, false);
  assert.equal(rep.results[0].duplicate, true);
  assert.equal(rep.results[0].evidence.allowWaitingOnReviewer, false);
  assert.equal(ownerRoutes.length, 1);

  const inbox = await service.listInbox(humanPrincipal());
  assert.equal(inbox.followups.length, 1);
  assert.equal(inbox.followups[0].transitionKind, 'review_changes_requested');
});

test('lost webhook recovery within 10 minutes via bounded reconciliation, plus closed PR link closure and missing-access escalation dedup', async () => {
  assert.ok(
    RECONCILE_DEFAULT_INTERVAL_SECONDS <= 600,
    `reconciliation interval must recover within 10 minutes (<= 600s), got ${RECONCILE_DEFAULT_INTERVAL_SECONDS}`,
  );

  const audit = new FakeAudit();
  const ownerRoutes = [];
  const prState = { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
  const reviews = [
    {
      id: 7001,
      author: 'independent-reviewer',
      state: 'CHANGES_REQUESTED',
      commitId: SHA_1,
      submittedAt: '2026-12-17T03:35:00.000Z',
    },
  ];
  let failAccess = false;
  const github = {
    async pullRequest(_repo, num) {
      if (failAccess) throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (num === 2000) return { number: 2000, state: 'closed', merged: false, headSha: SHA_1 };
      return prState;
    },
    async listPullRequestReviews() {
      if (failAccess) throw Object.assign(new Error('Forbidden'), { status: 403 });
      return reviews;
    },
  };

  const service = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github,
    audit,
    hubSlug: 'hub',
    onOwnerRoute: async (p) => ownerRoutes.push(p),
  });
  await service.registerLink(humanPrincipal(), {
    conversationId: 'chat-lost',
    door: 'openwebui',
    cardId: 'card-lost',
    repo: REPO,
    prNumber: 1543,
    ownerAgent: 'engineering',
  });
  const closedLink = await service.registerLink(humanPrincipal(), {
    conversationId: 'chat-closed',
    door: 'openwebui',
    cardId: 'card-closed',
    repo: REPO,
    prNumber: 2000,
    ownerAgent: 'engineering',
  });

  // Lost webhook: neither review nor PR-close webhook arrived. Reconcile recovers both!
  const rec1 = await service.reconcile();
  assert.equal(rec1.checked, 2);
  assert.equal(rec1.emitted, 2);
  assert.equal(rec1.closed, 1);
  assert.equal(ownerRoutes.length, 1);

  // Closed PR link is now closed; second reconcile checks only the open link and emits 0 duplicates.
  const closedRow = await service.store.getLinkById(closedLink.id);
  assert.equal(closedRow.state, 'closed');
  const rec2 = await service.reconcile();
  assert.equal(rec2.checked, 1);
  assert.equal(rec2.emitted, 0);
  assert.equal(rec2.duplicates, 1);

  // Missing access escalates explicitly ONCE (deduped on repeat sweeps) and never idles.
  failAccess = true;
  const rec3 = await service.reconcile();
  assert.equal(rec3.emitted, 1);
  assert.equal(rec3.escalated, 1);
  const rec4 = await service.reconcile();
  assert.equal(rec4.emitted, 0);
  assert.equal(rec4.duplicates, 1);

  const inbox = await service.listInbox(humanPrincipal());
  assert.deepEqual(
    inbox.followups.map((f) => f.transitionKind),
    ['review_changes_requested', 'pr_closed', 'access_escalated'],
  );
});

// ---------------------------------------------------------------------------
// 4. Single terminal reply preserved + inbox fallback on Open WebUI turn +
//    push adapter + cross-user / cross-hub isolation (fail closed!)
// ---------------------------------------------------------------------------

test('single terminal reply preserved, Open WebUI inbox fallback delivers followups on next turn, and cross-user/cross-hub access is strictly refused', async () => {
  const audit = new FakeAudit();
  const queue = new MemoryMentionQueue();
  await queue.setHealth('haa', 'up', new Date().toISOString());
  const cfg = assistantQueueConfig();
  const github = {
    async pullRequest() {
      return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 6384607764,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1,
          submittedAt: '2026-12-17T03:32:13.000Z',
        },
      ];
    },
  };
  const followup = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github,
    audit,
    hubSlug: 'hub',
    turnLookup: (id) => queue.locateFull({ id }),
  });
  const turns = new AssistantTurns({
    config: cfg,
    store: new TurnStore({ queue }),
    audit,
    hubSlug: 'hub',
    delegatedFollowup: followup,
  });
  const api = new MentionQueueApi({ store: queue, config: cfg, audit, hubSlug: 'hub' });

  const alice = humanPrincipal({ subject: 'sub-alice', email: 'alice@example.test' });
  const bob = humanPrincipal({ subject: 'sub-bob', email: 'bob@example.test' });
  const poller = {
    kind: 'service-account',
    binding: 'hub',
    role: 'hub-admin',
    client: 'poller-1',
    clientId: 'poller-1',
    scopes: ['mentions:read', 'mentions:ack'],
  };

  // 1. Alice starts turn 1 from Open WebUI.
  const t1 = await turns.create(
    alice,
    {
      conversationId: 'conv-alice-1',
      messageId: 'm1',
      replyId: 'r1',
      text: 'Delegate fix for PR 1543',
    },
    'openwebui',
  );
  assert.ok(t1.turnId);
  assert.equal(t1.followups, undefined);

  // 2. Responder claims turn 1, registers scoped continuity link, and sends the SINGLE terminal reply.
  await api.ack(poller, { id: t1.turnId, action: 'ack', responder: 'haa' });
  // Restricted assistant session principal (exact verifyAssistantRowJwt shape: principal.session.rowId)
  // bound to another row OR missing session.rowId MUST be refused fail-closed (403).
  await assert.rejects(
    () =>
      followup.registerLink(
        {
          kind: 'assistant',
          binding: 'hub',
          tier: 'restricted',
          session: { rowId: 'other-row-id', threadId: null, cardId: null, responder: 'haa' },
        },
        { turnId: t1.turnId, cardId: 'card-1543', repo: REPO, prNumber: 1543 },
      ),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      followup.registerLink(
        { kind: 'assistant', binding: 'hub', tier: 'restricted', session: {} },
        { turnId: t1.turnId, cardId: 'card-1543', repo: REPO, prNumber: 1543 },
      ),
    (err) => err.status === 403,
  );
  const link = await followup.registerLink(
    {
      kind: 'assistant',
      binding: 'hub',
      tier: 'restricted',
      session: { rowId: t1.turnId, threadId: null, cardId: 'card-1543', responder: 'haa' },
    },
    {
      turnId: t1.turnId,
      cardId: 'card-1543',
      repo: REPO,
      prNumber: 1543,
      ownerAgent: 'engineering',
    },
  );
  assert.equal(link.principalSubject, 'sub-alice');
  assert.equal(link.principalEmail, 'alice@example.test');
  assert.equal(link.conversationId, 'conv-alice-1');

  const reply1 = await api.replyTurn(poller, {
    id: t1.turnId,
    responder: 'haa',
    text: 'Queued delegated work on card-1543.',
  });
  assert.equal(reply1.status, 'handled');

  // Attempting a SECOND terminal reply on turn 1 MUST fail (single terminal reply invariant).
  await assert.rejects(
    () =>
      api.replyTurn(poller, {
        id: t1.turnId,
        responder: 'haa',
        text: 'Duplicate terminal reply attempt',
      }),
    (err) => err.status === 409,
  );

  // 3. After turn 1 is closed, review CHANGES_REQUESTED arrives -> separate follow-up inbox item!
  const wh = await followup.handleReviewWebhook({
    repo: REPO,
    number: 1543,
    action: 'submitted',
    reviewId: 6384607764,
    reviewState: 'CHANGES_REQUESTED',
    headSha: SHA_1,
  });
  assert.equal(wh.woke, true);
  const aliceInbox = await followup.listInbox(alice);
  assert.equal(aliceInbox.followups.length, 1);
  const eventId = aliceInbox.followups[0].id;

  // 4. Cross-user isolation: Bob CANNOT see, collect, register for, or ack Alice's follow-up!
  const bobInbox = await followup.listInbox(bob);
  assert.equal(bobInbox.followups.length, 0);
  await assert.rejects(
    () => followup.listInbox(bob, { principalSubject: 'sub-alice' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => followup.ackFollowup(bob, eventId),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      followup.registerLink(bob, {
        conversationId: 'conv-alice-1',
        cardId: 'card-1543',
        principalSubject: 'sub-alice',
      }),
    (err) => err.status === 403,
  );
  // Bob's turn on Open WebUI MUST NOT collect Alice's inbox follow-ups!
  const bobTurn = await turns.create(
    bob,
    { conversationId: 'conv-bob-1', messageId: 'bm1', replyId: 'br1', text: 'Any updates?' },
    'openwebui',
  );
  assert.equal(bobTurn.followups, undefined);

  // 5. Cross-hub isolation: another hub slug is strictly refused on list, register, ack, and emit!
  await assert.rejects(
    () => followup.listInbox(alice, { hubSlug: 'other-hub' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () =>
      followup.registerLink(alice, { conversationId: 'c1', cardId: 'k1', hubSlug: 'other-hub' }),
    (err) => err.status === 403,
  );
  await assert.rejects(
    () => followup.ackFollowup(alice, eventId, { hubSlug: 'other-hub' }),
    (err) => err.status === 403,
  );
  const crossHubEmit = await followup.emitTransition(
    { ...link, hubSlug: 'other-hub' },
    {
      transitionKey: 'cross-hub-test',
      transitionKind: 'blocker_escalated',
      summary: 'Should never deliver across hubs',
    },
  );
  assert.equal(crossHubEmit.refused, true);
  assert.equal(crossHubEmit.emitted, false);

  // 6. Alice sends her next Open WebUI turn -> inbox follow-up is collected and delivered to Alice!
  const t2 = await turns.create(
    alice,
    { conversationId: 'conv-alice-1', messageId: 'm2', replyId: 'r2', text: 'What is the status?' },
    'openwebui',
  );
  assert.equal(t2.followups.length, 1);
  assert.equal(t2.followups[0].id, eventId);
  assert.equal(t2.followups[0].transitionKind, 'review_changes_requested');
  assert.equal(t2.followups[0].deliveryState, 'collected');

  // Alice can acknowledge her own follow-up event.
  const acked = await followup.ackFollowup(alice, eventId);
  assert.equal(acked.ok, true);
  assert.equal(acked.followup.deliveryState, 'acked');

  // Verify audit recorded cross-user/cross-hub refusals without leaking secrets.
  assert.ok(audit.events.some((e) => e.event === 'delegated.followup.refused'));
});

test('push-capable door adapter uses pending state during push (no concurrent inbox double-delivery) and falls back to inbox when push fails', async () => {
  const pushed = [];
  let shouldFailPush = false;
  let concurrentInboxDuringPush = null;
  let service;
  const adapters = new AdapterRegistry();
  adapters.register('teams-push', {
    capabilities: { reply: 'push', followup: 'push', attachments: false, progress: false },
    deliverFollowup: async (payload) => {
      // While push is in-flight, concurrent collectInboxForTurn MUST NOT double-deliver!
      concurrentInboxDuringPush = await service.collectInboxForTurn({
        door: 'teams-push',
        principal: humanPrincipal(),
      });
      if (shouldFailPush) throw new Error('push transport unavailable');
      pushed.push(payload);
      return { delivered: true };
    },
  });
  service = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    adapters,
    audit: new FakeAudit(),
    hubSlug: 'hub',
  });
  const link = await service.registerLink(humanPrincipal(), {
    conversationId: 'teams-conv-1',
    door: 'teams-push',
    cardId: 'card-push',
  });

  const okPush = await service.emitTransition(link, {
    transitionKey: 't-push-1',
    transitionKind: 'runner_failed',
    summary: 'Runner failed on verify.',
  });
  assert.equal(okPush.emitted, true);
  assert.equal(okPush.event.deliveryMode, 'push');
  assert.equal(okPush.event.deliveryState, 'pushed');
  assert.deepEqual(
    concurrentInboxDuringPush,
    [],
    'event must remain pending during in-flight push so inbox cannot double-deliver',
  );
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].scope.principalSubject, 'sub-alice');
  assert.equal(pushed[0].scope.hubSlug, 'hub');

  shouldFailPush = true;
  const fallback = await service.emitTransition(link, {
    transitionKey: 't-push-2',
    transitionKind: 'blocker_escalated',
    summary: 'Escalation fell back to inbox.',
  });
  assert.equal(fallback.emitted, true);
  assert.equal(fallback.event.deliveryMode, 'inbox');
  assert.equal(fallback.event.deliveryState, 'inbox');
  // Once push failed and fell back to inbox, collectInboxForTurn now delivers it cleanly.
  const collected = await service.collectInboxForTurn({
    door: 'teams-push',
    principal: humanPrincipal(),
  });
  assert.equal(collected.length, 1);
  assert.equal(collected[0].id, fallback.event.id);
});

test('DelegatedFollowupService.reconcile guards against overlapping concurrent ticks', async () => {
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishPr;
  const prGate = new Promise((resolve) => {
    finishPr = resolve;
  });
  let prCalls = 0;
  const service = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github: {
      async pullRequest() {
        prCalls++;
        releaseFirst();
        await prGate;
        return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
      },
      async listPullRequestReviews() {
        return [];
      },
    },
    audit: new FakeAudit(),
    hubSlug: 'hub',
  });
  await service.registerLink(humanPrincipal(), {
    conversationId: 'conv-overlap',
    door: 'openwebui',
    cardId: 'card-overlap',
    repo: REPO,
    prNumber: 1543,
  });
  const firstPromise = service.reconcile();
  await firstStarted;
  const secondResult = await service.reconcile();
  assert.equal(secondResult.skipped, 'in_flight');
  assert.equal(secondResult.checked, 0);
  finishPr();
  const firstResult = await firstPromise;
  assert.equal(firstResult.checked, 1);
  assert.equal(prCalls, 1);
});

// ---------------------------------------------------------------------------
// 5. Signed GitHub pull_request_review webhook HTTP integration
// ---------------------------------------------------------------------------

test('POST /api/hooks/github parses pull_request_review metadata without raw body, verifies HMAC, dedupes, and routes to DelegatedFollowupService', async () => {
  const audit = new FakeAudit();
  const github = {
    async pullRequest() {
      return { number: 1543, state: 'open', merged: false, headSha: SHA_1 };
    },
    async listPullRequestReviews() {
      return [
        {
          id: 6384607764,
          author: 'independent-reviewer',
          state: 'CHANGES_REQUESTED',
          commitId: SHA_1,
          submittedAt: '2026-12-17T03:32:13.000Z',
        },
      ];
    },
  };
  const followup = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    github,
    audit,
    hubSlug: 'hub',
  });
  await followup.registerLink(humanPrincipal(), {
    conversationId: 'conv-hook',
    door: 'openwebui',
    cardId: 'card-hook',
    repo: REPO,
    prNumber: 1543,
  });

  const hook = createGithubHook({
    secret: WEBHOOK_SECRET,
    allowlist: [REPO],
    onPullRequestReview: (parsed) => followup.handleReviewWebhook(parsed),
    audit,
    hubSlug: 'hub',
  });
  const handler = createHandler({
    router: buildRouter({ audit, hubSlug: 'hub', delegatedFollowup: followup }),
    authenticator: { authenticate: async () => humanPrincipal() },
    readiness: async () => true,
    hooks: { '/api/hooks/github': hook },
  });
  const srv = await startServer(handler);
  try {
    const raw = JSON.stringify({
      action: 'submitted',
      repository: { full_name: REPO },
      pull_request: {
        number: 1543,
        state: 'open',
        draft: false,
        merged: false,
        head: { sha: SHA_1 },
      },
      review: {
        id: 6384607764,
        state: 'changes_requested',
        commit_id: SHA_1,
        body: 'SENSITIVE_REVIEW_PROSE_NEVER_AUDIT',
        user: { login: 'independent-reviewer' },
      },
    });
    const res1 = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request_review',
        'x-github-delivery': 'deliv-rev-1',
        'x-hub-signature-256': sign(raw),
      },
      body: raw,
    });
    assert.equal(res1.status, 202);
    const body1 = await res1.json();
    assert.equal(body1.woke, true);

    // Duplicate delivery -> 202 duplicate: true, zero extra events.
    const res2 = await fetch(`${srv.url}/api/hooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'pull_request_review',
        'x-github-delivery': 'deliv-rev-1',
        'x-hub-signature-256': sign(raw),
      },
      body: raw,
    });
    assert.equal(res2.status, 202);
    assert.equal((await res2.json()).duplicate, true);

    // Audit never contains raw review body!
    assert.equal(
      JSON.stringify(audit.events).includes('SENSITIVE_REVIEW_PROSE_NEVER_AUDIT'),
      false,
    );

    // HTTP inbox route returns the follow-up event and ack works over HTTP.
    const inboxRes = await fetch(`${srv.url}/api/hub/assistant/followups`, {
      headers: { authorization: 'Bearer ignored-by-mock' },
    });
    assert.equal(inboxRes.status, 200);
    const inboxJson = await inboxRes.json();
    assert.equal(inboxJson.followups.length, 1);
    assert.equal(inboxJson.followups[0].transitionKind, 'review_changes_requested');

    const ackRes = await fetch(
      `${srv.url}/api/hub/assistant/followups/${inboxJson.followups[0].id}/ack`,
      { method: 'POST', headers: { authorization: 'Bearer ignored-by-mock' } },
    );
    assert.equal(ackRes.status, 200);
    assert.equal((await ackRes.json()).followup.deliveryState, 'acked');
  } finally {
    await srv.close();
  }
});

test('parseGithubWebhook parses pull_request_review metadata and ignores unsupported actions', () => {
  const parsed = parseGithubWebhook('pull_request_review', {
    action: 'dismissed',
    repository: { full_name: REPO },
    pull_request: { number: 1543, state: 'open', head: { sha: SHA_1 } },
    review: { id: 99, state: 'dismissed', commit_id: SHA_1, user: { login: 'reviewer-1' } },
  });
  assert.equal(parsed.kind, 'pull_request_review');
  assert.equal(parsed.action, 'dismissed');
  assert.equal(parsed.reviewState, 'DISMISSED');

  assert.equal(
    parseGithubWebhook('pull_request_review', {
      action: 'unknown_action',
      repository: { full_name: REPO },
      pull_request: { number: 1543, state: 'open' },
      review: { id: 99, state: 'commented' },
    }),
    null,
  );
});

// ---------------------------------------------------------------------------
// 6. Pre-dispatch check against current `main` and recent merges
// ---------------------------------------------------------------------------

test('checkAlreadyShipped catches closing targets on main, ignores contextual mentions/non-closing refs, and allows re-dispatch of reverted commit+PR pairs', async () => {
  const refs = extractBriefShippedRefs({
    repo: REPO,
    title: 'Fix Open WebUI delegated work follow-up continuity',
    brief: `Fixes #2379 and closes ${REPO}#1543. Follow-up to issue #100; see PR #200; does not fix #300.`,
  });
  assert.deepEqual(refs.issueNumbers, [1543, 2379]);
  assert.deepEqual(refs.prNumbers, []);

  // Contextual-only brief must NOT extract contextual issue/PR references.
  const ctxRefs = extractBriefShippedRefs({
    repo: REPO,
    title: 'Follow-up hardening',
    brief: `Follow-up to issue #100 and see PR #200 (${REPO}#100).`,
  });
  assert.deepEqual(ctxRefs.issueNumbers, []);
  assert.deepEqual(ctxRefs.prNumbers, []);

  // 1. Caught by recent commit on main with explicit closing clause.
  const byCommit = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [
          {
            sha: SHA_1,
            message: 'fix: delegated followup continuity (#1543)\n\nFixes #2379',
            url: 'https://github.com/c/1',
          },
        ];
      },
      async listPullRequests() {
        return [];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(byCommit.alreadyShipped, true);
  assert.equal(byCommit.matchType, 'commit_on_base');

  // 1a. Multi-phase squash commits and merged PR titles with parenthesized issue number `(#2358)`
  //     and non-closing `Part of #2358` MUST NOT block dispatching the next phase of #2358!
  const phasedGithub = {
    async listCommits() {
      return [
        {
          sha: SHA_1,
          message: 'feat(sidecar): wire telemetry (Phase 5B) (#2358) (#2402)\n\nPart of #2358',
          url: 'https://github.com/c/phase5b',
        },
      ];
    },
    async listPullRequests() {
      return [
        {
          number: 2402,
          state: 'closed',
          merged: true,
          mergedAt: '2026-12-17T01:30:00Z',
          mergeCommit: SHA_1,
          title: 'feat(sidecar): wire telemetry (Phase 5B) (#2358)',
          body: 'Part of #2358 — Phase 5B only; Phase 5C follows in a separate PR.',
          url: `https://github.com/${REPO}/pull/2402`,
        },
      ];
    },
  };
  const nextPhase = await checkAlreadyShipped({
    github: phasedGithub,
    repo: REPO,
    base: 'main',
    title: 'Wire sidecar metrics export (Phase 5C)',
    brief: 'Fixes #2358 (Phase 5C metrics export).',
  });
  assert.equal(nextPhase.checked, true);
  assert.equal(nextPhase.alreadyShipped, false);

  // 1a-pr. Parenthesized `(#2402)` in the squash commit DOES still match explicit PR target #2402.
  const samePr = await checkAlreadyShipped({
    github: phasedGithub,
    repo: REPO,
    base: 'main',
    title: 'Re-run PR 2402',
    brief: 'Follow-up work.',
    pull: { number: 2402 },
  });
  assert.equal(samePr.alreadyShipped, true);
  assert.equal(samePr.matchType, 'commit_on_base');
  assert.equal(samePr.prNumber, 2402);

  // 1a-override. Explicit override bypasses already-shipped check.
  const overridden = await checkAlreadyShipped({
    github: phasedGithub,
    repo: REPO,
    base: 'main',
    title: 'Re-run PR 2402',
    brief: 'Follow-up work.',
    pull: { number: 2402 },
    dispatchDespiteShipped: true,
  });
  assert.equal(overridden.alreadyShipped, false);
  assert.equal(overridden.skippedReason, 'override');

  // 1b. Non-closing prose mentions (Refs #N, See #N, Does not fix #N) do NOT trigger false positive!
  const nonClosing = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [
          {
            sha: SHA_1,
            message: 'chore: prep work\n\nRefs #2379. See #2379. Does not fix #2379.',
            url: 'https://github.com/c/2',
          },
        ];
      },
      async listPullRequests() {
        return [
          {
            number: 1500,
            state: 'closed',
            merged: true,
            mergedAt: '2026-12-17T01:00:00Z',
            mergeCommit: SHA_1,
            title: 'chore: preparatory refactor',
            body: 'Refs #2379; partial groundwork, does not close #2379.',
          },
        ];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(nonClosing.checked, true);
  assert.equal(nonClosing.alreadyShipped, false);

  // 2. Caught by recent merged PR targeting main.
  const byMergedPr = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [];
      },
      async listPullRequests() {
        return [
          {
            number: 1535,
            state: 'closed',
            merged: true,
            mergedAt: '2026-12-17T02:00:00Z',
            mergeCommit: SHA_2,
            title: 'Superseding fix for delegated continuity',
            body: 'Closes #2379',
            url: `https://github.com/${REPO}/pull/1535`,
          },
        ];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(byMergedPr.alreadyShipped, true);
  assert.equal(byMergedPr.matchType, 'merged_pr_for_issue');
  assert.equal(byMergedPr.prNumber, 1535);

  // 3. Closed UNMERGED PR does NOT falsely mark as shipped!
  const unmerged = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [];
      },
      async listPullRequests() {
        return [
          {
            number: 1543,
            state: 'closed',
            merged: false,
            mergedAt: null,
            title: 'Draft superseded attempt',
            body: 'Closes #2379',
          },
        ];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(unmerged.checked, true);
  assert.equal(unmerged.alreadyShipped, false);

  // 4. Reverted commit + merged PR pair on main MUST allow clean re-dispatch!
  const revertedPair = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [
          {
            sha: '1111111111111111111111111111111111111111',
            message: `Revert "fix: delegated continuity (#1535)" (#1540)\n\nThis reverts commit ${SHA_2}.`,
          },
          {
            sha: SHA_2,
            message: 'fix: delegated continuity (#1535)\n\nCloses #2379',
          },
        ];
      },
      async listPullRequests() {
        return [
          {
            number: 1535,
            state: 'closed',
            merged: true,
            mergedAt: '2026-12-17T02:00:00Z',
            mergeCommit: SHA_2,
            title: 'fix: delegated continuity',
            body: 'Closes #2379',
            url: `https://github.com/${REPO}/pull/1535`,
          },
        ];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(revertedPair.checked, true);
  assert.equal(revertedPair.alreadyShipped, false);

  // 4b. A newer commit re-landing the fix ABOVE an older revert IS caught as shipped!
  const relanded = await checkAlreadyShipped({
    github: {
      async listCommits() {
        return [
          {
            sha: '2222222222222222222222222222222222222222',
            message: 'fix: delegated continuity re-land (#1545)\n\nCloses #2379',
          },
          {
            sha: '1111111111111111111111111111111111111111',
            message: `Revert "fix: delegated continuity (#1535)"\n\nThis reverts commit ${SHA_2}.`,
          },
          {
            sha: SHA_2,
            message: 'fix: delegated continuity (#1535)\n\nCloses #2379',
          },
        ];
      },
      async listPullRequests() {
        return [];
      },
    },
    repo: REPO,
    base: 'main',
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379 in control-api.',
  });
  assert.equal(relanded.checked, true);
  assert.equal(relanded.alreadyShipped, true);
  assert.equal(relanded.sha, '2222222222222222222222222222222222222222');

  // 5. Read-only GitHub unavailable fails open cleanly.
  const unavailable = await checkAlreadyShipped({
    github: null,
    repo: REPO,
    title: 'Fix delegated continuity',
    brief: 'Fixes #2379',
  });
  assert.equal(unavailable.checked, false);
  assert.equal(unavailable.alreadyShipped, false);
});

test('Runners.dispatchCard refuses paid dispatch with 409 BEFORE creating any Job when work is already shipped on main', async () => {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const createdJobs = [];
  const followup = new DelegatedFollowupService({
    store: new MemDelegatedFollowupStore(),
    audit,
    hubSlug: 'hub',
  });
  await followup.registerLink(humanPrincipal(), {
    conversationId: 'conv-shipped',
    door: 'openwebui',
    cardId: '9001',
    repo: REPO,
  });

  const runners = new Runners({
    pool,
    kube: {
      async createJob(ns, job) {
        createdJobs.push({ ns, job });
        return job;
      },
    },
    audit,
    github: {
      async listCommits() {
        return [
          {
            sha: SHA_2,
            message: 'fix: already shipped change (Closes #2379)',
            url: `https://github.com/${REPO}/commit/${SHA_2}`,
          },
        ];
      },
      async listPullRequests() {
        return [];
      },
    },
    cards: {
      async call(_slug, tool) {
        if (tool === 'planka_get_card') {
          return {
            item: {
              id: '9001',
              boardId: 'b1',
              name: 'Fix delegated continuity',
              description: [
                '## BRIEF',
                `Fixes ${REPO}#2379 delegated work continuity and fresh PR evidence.`,
                '## SCOPE',
                `repo: ${REPO}`,
                'base: main',
                'owns:',
                '- services/control-api/src/fastpath.js',
                '## VERIFY',
                '- npm test',
                '## BUDGET',
                'budget_usd: 2',
              ].join('\n'),
            },
          };
        }
        if (tool === 'planka_list_board_members') {
          return { members: [{ username: 'coding_agent' }] };
        }
        return {};
      },
    },
    llmKeys: {
      async create() {
        throw new Error('must not allocate LLM key for already-shipped work');
      },
    },
    delegatedFollowup: followup,
    jobTemplate: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {},
      spec: { template: { spec: { containers: [{ name: 'runner', env: [] }] } } },
    },
    config: {
      hubSlug: 'hub',
      allowedRepos: [REPO],
      repoPolicies: {
        [REPO]: { principals: ['hub', 'human'], paths: ['services/control-api/**'] },
      },
      llm: { enabled: true, proxyUrl: 'http://llm-proxy:4000', model: 'coder' },
    },
  });

  await assert.rejects(
    () =>
      runners.dispatchCard({ card: 'https://boards.example.test/cards/9001' }, humanPrincipal(), {
        slug: 'hub',
        route: 'hub',
      }),
    (err) => err.status === 409 && err.details?.code === 'already_shipped',
  );
  assert.equal(createdJobs.length, 0, 'zero Jobs must be spawned when work is already shipped');
  assert.ok(audit.events.some((e) => e.event === 'runner.dispatch-already-shipped'));

  const inbox = await followup.listInbox(humanPrincipal());
  assert.equal(inbox.followups.length, 1);
  assert.equal(inbox.followups[0].transitionKind, 'already_shipped');
});

test('Runners.dispatchCard honors audited SCOPE dispatch_despite_shipped: true override', async () => {
  const cardDesc = [
    '## BRIEF',
    `Fixes ${REPO}#2379 follow-up work requiring explicit re-dispatch.`,
    '## SCOPE',
    `repo: ${REPO}`,
    'base: main',
    'dispatch_despite_shipped: true',
    'owns:',
    '- services/control-api/src/fastpath.js',
    '## VERIFY',
    '- npm test',
    '## BUDGET',
    'budget_usd: 2',
  ].join('\n');
  const parsed = parseCardBrief(cardDesc, { cardId: '9002' });
  assert.equal(parsed.dispatchDespiteShipped, true);

  const pool = new MemPool();
  const audit = new FakeAudit();
  const createdJobs = [];
  const runners = new Runners({
    pool,
    kube: {
      async createJob(ns, job) {
        createdJobs.push({ ns, job });
        return job;
      },
    },
    audit,
    github: {
      async listCommits() {
        return [
          {
            sha: SHA_2,
            message: 'fix: already shipped change (Closes #2379)',
            url: `https://github.com/${REPO}/commit/${SHA_2}`,
          },
        ];
      },
      async listPullRequests() {
        return [];
      },
    },
    cards: {
      async call(_slug, tool) {
        if (tool === 'planka_get_card') {
          return {
            item: {
              id: '9002',
              boardId: 'b1',
              name: 'Fix delegated continuity (override)',
              description: cardDesc,
            },
          };
        }
        if (tool === 'planka_list_board_members') {
          return { members: [{ username: 'coding_agent' }] };
        }
        return {};
      },
    },
    llmKeys: {
      async create() {
        return { key: 'sk-test-key', keyId: 'k-9002' };
      },
    },
    jobTemplate: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {},
      spec: { template: { spec: { containers: [{ name: 'runner', env: [] }] } } },
    },
    config: {
      hubSlug: 'hub',
      allowedRepos: [REPO],
      repoPolicies: {
        [REPO]: { principals: ['hub', 'human'], paths: ['services/control-api/**'] },
      },
      llm: { enabled: true, proxyUrl: 'http://llm-proxy:4000', model: 'coder' },
    },
  });

  const created = await runners.dispatchCard(
    { card: 'https://boards.example.test/cards/9002' },
    humanPrincipal(),
    { slug: 'hub', route: 'hub' },
  );
  assert.ok(created.id);
  assert.equal(createdJobs.length, 1);
  assert.ok(
    audit.events.some(
      (e) => e.event === 'runner.dispatch-already-shipped-override' && e.data?.cardId === '9002',
    ),
  );
});

test('reconcile promotes stale pending push events back to inbox after 60s crash/hang window', async () => {
  let nowMs = Date.parse('2026-12-17T04:00:00Z');
  const store = new MemDelegatedFollowupStore({ now: () => nowMs });
  const svc = new DelegatedFollowupService({
    store,
    hubSlug: 'hub',
    now: () => nowMs,
  });
  const link = await svc.registerLink(humanPrincipal(), {
    conversationId: 'conv-pending-recovery',
    door: 'openwebui',
    cardId: 'card-pending-1',
    repo: REPO,
  });
  // Simulate a process crash mid-push leaving a row stuck in `pending`.
  const stuck = await store.recordFollowupEvent({
    linkId: link.id,
    hubSlug: 'hub',
    door: 'openwebui',
    conversationId: 'conv-pending-recovery',
    principalSubject: 'sub-alice',
    principalEmail: 'alice@example.test',
    transitionKey: 'runner:r-stuck:failed',
    transitionKind: 'runner_failed',
    summary: 'Runner failed before push finished',
    deliveryMode: 'push',
    deliveryState: 'pending',
  });
  assert.equal(stuck.inserted, true);

  // At +30s (< 60s), reconcile must NOT prematurely promote an in-flight push.
  nowMs += STALE_PENDING_FALLBACK_MS / 2;
  const early = await svc.reconcile();
  assert.equal(early.promotedPending, 0);
  assert.equal((await svc.listInbox(humanPrincipal())).followups.length, 0);

  // At +65s (>= 60s), reconcile promotes stale pending event to inbox so it recovers within 10m!
  nowMs += STALE_PENDING_FALLBACK_MS / 2 + 5_000;
  const recovered = await svc.reconcile();
  assert.equal(recovered.promotedPending, 1);
  const inbox = await svc.listInbox(humanPrincipal());
  assert.equal(inbox.followups.length, 1);
  assert.equal(inbox.followups[0].deliveryMode, 'inbox');
  assert.equal(inbox.followups[0].deliveryState, 'inbox');
});

// ---------------------------------------------------------------------------
// 7. Utility & PgDelegatedFollowupStore SQL verification
// ---------------------------------------------------------------------------

test('extractPrRefFromCard prefers newest ## REPORT comment PR URL', () => {
  const ref = extractPrRefFromCard(
    { description: `Old link https://github.com/${REPO}/pull/100` },
    [
      {
        id: 'c1',
        shape: 'REPORT',
        createdAt: '2026-12-17T03:00:00Z',
        text: `## REPORT coding-agent\npr.url: https://github.com/${REPO}/pull/1542`,
      },
      {
        id: 'c2',
        shape: 'REPORT',
        createdAt: '2026-12-17T03:32:02Z',
        text: `## REPORT coding-agent\npr.url: https://github.com/${REPO}/pull/1543`,
      },
    ],
  );
  assert.deepEqual(ref, {
    repo: REPO,
    prNumber: 1543,
    prUrl: `https://github.com/${REPO}/pull/1543`,
  });
});

test('PgDelegatedFollowupStore issues parameterized ON CONFLICT dedupe and strict principal+hub scoped SQL', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/INSERT INTO delegated_followup_events/i.test(sql)) {
        return {
          rows: [
            {
              id: params[0],
              link_id: params[1],
              hub_slug: params[2],
              door: params[3],
              conversation_id: params[4],
              principal_subject: params[5],
              principal_email: params[6],
              transition_key: params[7],
              transition_kind: params[8],
              summary: params[17],
              delivery_mode: params[18],
              delivery_state: params[19],
              created_at: new Date('2026-12-17T03:32:13Z'),
            },
          ],
        };
      }
      if (/WITH target AS/i.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const store = new PgDelegatedFollowupStore(fakePool);
  const rec = await store.recordFollowupEvent({
    linkId: 'link-1',
    hubSlug: 'hub',
    door: 'openwebui',
    conversationId: 'conv-1',
    principalSubject: 'sub-alice',
    principalEmail: 'Alice@Example.Test',
    transitionKey: 'k1',
    transitionKind: 'review_changes_requested',
    summary: 'Changes requested',
  });
  assert.equal(rec.inserted, true);
  assert.match(queries[0].sql, /ON CONFLICT \(link_id, transition_key\) DO NOTHING/i);
  assert.equal(queries[0].params[6], 'alice@example.test');

  await store.collectInbox({
    hubSlug: 'hub',
    principalSubject: 'sub-alice',
    principalEmail: 'alice@example.test',
    door: 'openwebui',
  });
  assert.match(queries[1].sql, /hub_slug = \$1/i);
  assert.match(queries[1].sql, /principal_subject = \$2/i);
  assert.match(queries[1].sql, /lower\(principal_email\) = lower\(\$3\)/i);

  await store.promoteStalePendingToInbox({ hubSlug: 'hub', olderThanMs: 60_000 });
  assert.match(queries[2].sql, /delivery_state = 'pending'/i);
  assert.match(queries[2].sql, /delivery_state = 'inbox'/i);
  assert.match(queries[2].sql, /hub_slug = \$2/i);
});
