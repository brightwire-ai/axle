// End-to-end tests for wiring classifyDispatchOutcome into every runner create/retry path,
// including HTTP routes, HubRunners (runners_create), Sweep recovery, CheckFixLoop, and
// coder-dispatch guidance. All fixtures are synthetic.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cardDispatchId } from '../../sidecar/src/dispatch-grants.js';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { cardContentHash } from '../src/card-dispatch.js';
import { CheckFixLoop } from '../src/checkfix.js';
import { HubRunners } from '../src/hub-runners.js';
import {
  parseRepoPolicies,
  parseTenantPolicies,
  Runners,
  validateRunnerInput,
} from '../src/runners.js';
import { planCardRecovery } from '../src/sweep.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const REPO = 'example-org/sample-repo';
const TENANT_SLUG = 'sample-tenant';
const TENANT_REPO = 'example-org/sample-content';
const CARD_ID = '9001';
const CARD_URL = `https://boards.example.test/cards/${CARD_ID}`;

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: {
      spec: { restartPolicy: 'Never', containers: [{ name: 'runner', image: 'runner:1' }] },
    },
  },
};

const HUB_AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create', 'runners:read'],
};

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'operator@example.test',
  subject: 'subject-operator',
  client: 'mcp-axle',
};

const TENANT_CALLER = {
  kind: 'tenant',
  slug: TENANT_SLUG,
  persona: 'engineering',
};

function cardDescription({
  repo = REPO,
  owns = ['docs/**'],
  brief = 'Update the sample doc note.\nSource: example-org/sample-repo:docs/note.md',
  budget = 8,
  resume = true,
} = {}) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    `repo: ${repo}`,
    'base: main',
    'owns:',
    ...owns.map((g) => `- ${g}`),
    'agent: engineering',
    '## VERIFY',
    '- doc note matches expectation',
    '## BUDGET',
    `budget_usd: ${budget}`,
    'timeout_seconds: 900',
    'tier: budget',
    'runner: coding',
    ...(resume === false ? ['resume: false'] : []),
  ].join('\n');
}

function setupRig({
  descriptions = {},
  repoPolicies = null,
  tenantPolicies = null,
  tenantRepos = null,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const cardMap = {
    [CARD_ID]: cardDescription(),
    ...descriptions,
  };
  const cards = {
    calls: [],
    async call(slug, tool, args) {
      this.calls.push({ slug, tool, args });
      if (tool === 'planka_create_comment') return { item: { id: 'comment-1' } };
      if (tool !== 'planka_get_card') throw new Error(`unexpected tool ${tool}`);
      const description = cardMap[args.cardId];
      if (description == null) throw new Error('Card not found');
      return { item: { id: args.cardId, description } };
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    cards,
    jobTemplate: TEMPLATE,
    config: {
      namespace: 'runners',
      allowedRepos: [REPO, TENANT_REPO],
      repoPolicies: parseRepoPolicies(
        repoPolicies ?? {
          [REPO]: {
            paths: ['docs/**'],
            ops: ['write', 'replace'],
            principals: ['hub-agent', 'human'],
          },
        },
      ),
      tenantPolicies: parseTenantPolicies(
        tenantPolicies ??
          JSON.stringify({
            [TENANT_SLUG]: [
              { repo: TENANT_REPO, paths: ['docs/**', 'site/**'], ops: ['write', 'replace'] },
            ],
          }),
      ),
      tenantRepos: tenantRepos ?? { [TENANT_SLUG]: TENANT_REPO },
      hubSlug: 'hub',
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      controlApiUrl: 'http://control-api:8080',
      llm: { enabled: true },
    },
  });
  const hubRunners = new HubRunners({
    slug: 'hub',
    config: { enabled: true, allowWrites: true },
    audit,
    runners,
  });
  return { pool, audit, kube, cards, cardMap, runners, hubRunners };
}

async function withHttpServer(
  { runners, hubRunners, audit, tenantTokenHash = null, agentTokenHash = null },
  fn,
) {
  const hubToken = 'H'.repeat(48);
  const authenticator = createAuthenticator({
    hubToken,
    lookupTenantToken: async (hash) => {
      if (tenantTokenHash && hash === tenantTokenHash) {
        return { id: 't-tok', slug: TENANT_SLUG, kind: 'tenant', persona: 'engineering' };
      }
      if (agentTokenHash && hash === agentTokenHash) {
        return {
          id: 'a-tok',
          slug: 'hub',
          kind: 'hub-agent',
          persona: 'engineering',
          role: 'engineering',
          scopes: ['runners:create', 'runners:read'],
        };
      }
      return null;
    },
  });
  const server = createServer(
    createHandler({
      router: buildRouter({
        tenants: { mustExist: async (slug) => ({ slug }) },
        directives: {},
        telemetry: {},
        requests: {},
        tokens: {},
        audit,
        breakglass: {},
        runners,
        hubRunners,
      }),
      authenticator,
      readiness: async () => true,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ baseUrl, hubToken });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const LOST_TIMEOUT = { acknowledged: false, runnerId: null, transport: 'timeout' };
const ACKED = (runnerId) => ({ acknowledged: true, runnerId, transport: 'response' });

// ---------------------------------------------------------------- 1. Late success after client timeout

test('late success after client timeout holds across operator, tenant, and hub runners_create routes', async () => {
  const tenantDesc = cardDescription({
    repo: TENANT_REPO,
    brief: 'Update tenant doc note.\nSource: example-org/sample-content:docs/note.md',
  });
  const { pool, kube, audit, runners, hubRunners } = setupRig({
    descriptions: { [CARD_ID]: cardDescription(), 9002: tenantDesc },
  });

  // Hub card 9001 succeeded after the client lost the submission response.
  const firstHub = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === firstHub.id).status = 'succeeded';

  // Tenant card 9002 succeeded after the client lost the submission response.
  const firstTenant = await runners.dispatchCard(
    { card: 'https://boards.example.test/cards/9002' },
    TENANT_CALLER,
    { slug: TENANT_SLUG, route: 'tenant' },
  );
  pool.tables.runners.find((r) => r.id === firstTenant.id).status = 'succeeded';

  const tenantMint = mintTenantToken(TENANT_SLUG);
  const agentMint = mintTenantToken('hub');

  await withHttpServer(
    {
      runners,
      hubRunners,
      audit,
      tenantTokenHash: tenantMint.hash,
      agentTokenHash: agentMint.hash,
    },
    async ({ baseUrl }) => {
      // Operator route POST /api/runners with body submission.
      const opRes = await fetch(`${baseUrl}/api/runners`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${agentMint.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ card: CARD_URL, submission: LOST_TIMEOUT }),
      });
      assert.equal(opRes.status, 409);
      const opBody = await opRes.json();
      assert.equal(opBody.hold, true);
      assert.equal(opBody.classification.outcome, 'succeeded');
      assert.equal(opBody.classification.action, 'done');
      assert.equal(opBody.classification.runnerId, firstHub.id);
      assert.equal(opBody.classification.attempts, 1);
      assert.equal(opBody.classification.retriesLeft, null);
      assert.equal(opBody.retriesLeftStatus, 'unknown');

      // Tenant route POST /api/tenants/:slug/runners with X-Axle-Dispatch-* headers.
      const tenRes = await fetch(`${baseUrl}/api/tenants/${TENANT_SLUG}/runners`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${tenantMint.token}`,
          'content-type': 'application/json',
          'x-axle-dispatch-acknowledged': 'false',
          'x-axle-dispatch-transport': 'timeout',
        },
        body: JSON.stringify({ cardId: '9002' }),
      });
      assert.equal(tenRes.status, 409);
      const tenBody = await tenRes.json();
      assert.equal(tenBody.hold, true);
      assert.equal(tenBody.classification.outcome, 'succeeded');
      assert.equal(tenBody.classification.action, 'done');
      assert.equal(tenBody.classification.runnerId, firstTenant.id);
      assert.equal(tenBody.classification.attempts, 1);
      assert.equal(tenBody.retriesLeftStatus, 'unknown');
    },
  );

  // HubRunners.call (POST /api/hub/runners -> runners_create).
  await assert.rejects(
    hubRunners.call(HUB_ADMIN, {
      name: 'runners_create',
      arguments: { card: CARD_URL, submission: LOST_TIMEOUT },
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'succeeded' &&
      err.details?.classification?.action === 'done' &&
      err.details?.classification?.runnerId === firstHub.id &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  assert.equal(pool.tables.runners.length, 2, 'zero duplicate runner rows created');
  assert.equal(kube.jobs.length, 2, 'zero duplicate Jobs created');
});

// ---------------------------------------------------------------- 2. Stale empty inventory

test('stale or unreadable empty inventory after client timeout holds with unknown counts and creates nothing', async () => {
  const { pool, kube, runners } = setupRig();

  // (a) Partial empty inventory.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT, {
      inventoryReader: async () => ({ inventory: [], inventoryComplete: false }),
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.action === 'hold' &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.classification?.attempts === null &&
      err.details?.classification?.retriesLeft === null &&
      err.details?.attemptsStatus === 'unknown' &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (b) Throwing inventory reader (ledger unreadable).
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT, {
      inventoryReader: async () => {
        throw new Error('db connection reset');
      },
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.attemptsStatus === 'unknown' &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (c) Complete empty inventory with unacknowledged client timeout still holds.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unacknowledged' &&
      err.details?.classification?.action === 'hold' &&
      err.details?.classification?.reason === 'no-runner-for-card' &&
      err.details?.classification?.attempts === 0 &&
      err.details?.classification?.retriesLeft === null &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
});

// ---------------------------------------------------------------- 3. Duplicate notices & concurrent duplicate prevention

test('duplicate notices count distinct runner ids once, conflicting duplicates hold, and concurrent retries admit at most one', async () => {
  const { pool, kube, runners } = setupRig();
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === first.id).status = 'failed';

  // (a) Duplicate notice for the same failed runner with matching lease scope and unacknowledged submission: attempts=1, HOLD.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT, {
      extraInventoryRows: [
        { id: first.id, slug: 'hub', branch: first.branch, cardId: CARD_ID, status: 'failed' },
      ],
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'unacknowledged-terminal-failure' &&
      err.details?.classification?.attempts === 1 &&
      err.details?.classification?.retriesLeft === null &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (a2) Duplicate notice omitting lease-scope fields fails closed as ambiguous-rows with attempts=1.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT, {
      extraInventoryRows: [{ id: first.id, cardId: CARD_ID, status: 'failed' }],
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'ambiguous-rows' &&
      err.details?.classification?.attempts === 1 &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (b) Duplicate notice with conflicting status for the same runner id: ambiguous-rows, HOLD.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT, {
      extraInventoryRows: [{ id: first.id, cardId: CARD_ID, status: 'running' }],
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'ambiguous-rows' &&
      err.details?.classification?.attempts === 1 &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (c) Concurrent retries racing for one acknowledged terminal failure: exactly one wins!
  const settled = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    ),
  );
  const winners = settled.filter((s) => s.status === 'fulfilled');
  const losers = settled.filter((s) => s.status === 'rejected');
  assert.equal(winners.length, 1, 'exactly one concurrent retry is admitted');
  assert.equal(losers.length, 5, 'all competing retries are held');
  for (const l of losers) {
    assert.equal(l.reason.status, 409);
    assert.match(
      l.reason.details?.classification?.reason || '',
      /^(other-runner-active|recovery-used)$/,
    );
  }
  assert.equal(pool.tables.runners.length, 2);
  assert.equal(kube.jobs.length, 2);
  assert.equal(pool.tables.runner_recovery.length, 1);
  assert.equal(pool.tables.runner_recovery[0].attempts, 1);
});

// ---------------------------------------------------------------- 4. Already active runner

test('already active runner (queued, running, partial) holds retries and cross-branch dispatches', async () => {
  for (const activeStatus of ['queued', 'running', 'partial']) {
    const { pool, kube, runners } = setupRig();
    const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    pool.tables.runners.find((r) => r.id === first.id).status = activeStatus;

    // Unacknowledged retry adopts the active runner and holds.
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.outcome === 'active' &&
        err.details?.classification?.action === 'adopt' &&
        err.details?.classification?.reason === 'late-acceptance' &&
        err.details?.classification?.runnerId === first.id &&
        err.details?.retriesLeftStatus === 'unknown',
      `unacknowledged ${activeStatus}`,
    );

    // Acknowledged retry naming active runner waits and holds.
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.outcome === 'active' &&
        err.details?.classification?.action === 'wait' &&
        err.details?.classification?.reason === 'runner-active' &&
        err.details?.classification?.runnerId === first.id,
      `acknowledged ${activeStatus}`,
    );

    // Sibling active runner blocks retrying an earlier failed runner on the same card.
    pool.tables.runners.push({
      id: `failed-earlier-${activeStatus}`,
      slug: 'hub',
      requester: 'hub-agent:engineering',
      repo: REPO,
      base: 'main',
      branch: first.branch,
      title: 'earlier',
      body: '',
      task: { kind: 'llm' },
      reason: 'earlier',
      status: 'failed',
      card_id: CARD_ID,
      card_hash: first.cardHash,
      dispatch_generation: 0,
      created_at: new Date(Date.now() - 10_000),
      _seq: -1,
    });
    await assert.rejects(
      runners.dispatchCard(
        { card: CARD_URL, submission: ACKED(`failed-earlier-${activeStatus}`) },
        HUB_AGENT,
      ),
      (err) => err.status === 409 && err.details?.classification?.reason === 'other-runner-active',
      `sibling active ${activeStatus}`,
    );

    // Reconciliation/retry with resume: false (different branch) must not start a duplicate active runner.
    const freshCard = cardDescription({ resume: false });
    pool.tables.runners = pool.tables.runners.filter((r) => r.id === first.id);
    const {
      runners: r2,
      pool: p2,
      kube: k2,
    } = setupRig({
      descriptions: { [CARD_ID]: freshCard },
    });
    const orig = await r2.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    p2.tables.runners.find((r) => r.id === orig.id).status = activeStatus;
    await assert.rejects(
      r2.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.outcome === 'active' &&
        err.details?.classification?.action === 'adopt' &&
        err.details?.classification?.reason === 'late-acceptance' &&
        err.details?.classification?.runnerId === orig.id,
      `cross-branch resume:false ${activeStatus}`,
    );
    assert.equal(p2.tables.runners.length, 1);
    assert.equal(k2.jobs.length, 1);
    assert.equal(kube.jobs.length, 1);
  }
});

// ---------------------------------------------------------------- 5. Genuinely terminal failure with permission for one retry

test('confirmed terminal failure proceeds once, blocks second retry, and holds on failed ownership/policy/identity', async () => {
  for (const terminalStatus of ['failed', 'timed-out']) {
    const { pool, kube, runners } = setupRig();
    const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    pool.tables.runners.find((r) => r.id === first.id).status = terminalStatus;

    // Ownership check failure holds without consuming recovery.
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT, {
        ownershipOk: false,
      }),
      (err) => err.status === 409 && err.details?.classification?.reason === 'ownership',
    );
    // Policy check failure holds without consuming recovery.
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT, {
        policyOk: false,
      }),
      (err) => err.status === 409 && err.details?.classification?.reason === 'policy',
    );
    // Missing or wrong runner id holds without consuming recovery.
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: ACKED('nonexistent-runner') }, HUB_AGENT),
      (err) =>
        err.status === 409 && err.details?.classification?.reason === 'acknowledged-runner-missing',
    );
    // Runner recorded on another card holds.
    pool.tables.runners.push({
      id: `other-card-runner-${terminalStatus}`,
      slug: 'hub',
      requester: 'hub-agent:engineering',
      repo: REPO,
      base: 'main',
      branch: 'card/9999-other',
      title: 'other',
      body: '',
      task: { kind: 'llm' },
      reason: 'other',
      status: terminalStatus,
      card_id: '9999',
      created_at: new Date(),
      _seq: 99,
    });
    await assert.rejects(
      runners.dispatchCard(
        { card: CARD_URL, submission: ACKED(`other-card-runner-${terminalStatus}`) },
        HUB_AGENT,
      ),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.reason === 'acknowledged-runner-card-mismatch',
    );
    // Runner recorded on another tenant slug holds.
    pool.tables.runners.push({
      id: `other-slug-runner-${terminalStatus}`,
      slug: TENANT_SLUG,
      requester: `tenant:${TENANT_SLUG}/engineering`,
      repo: TENANT_REPO,
      base: 'main',
      branch: `card/${CARD_ID}-other`,
      title: 'other tenant',
      body: '',
      task: { kind: 'llm' },
      reason: 'other tenant',
      status: terminalStatus,
      card_id: CARD_ID,
      created_at: new Date(),
      _seq: 100,
    });
    await assert.rejects(
      runners.dispatchCard(
        { card: CARD_URL, submission: ACKED(`other-slug-runner-${terminalStatus}`) },
        HUB_AGENT,
      ),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.reason === 'acknowledged-runner-card-mismatch',
    );
    assert.equal((pool.tables.runner_recovery || []).length, 0);
    assert.equal(kube.jobs.length, 1);

    // Genuinely confirmed terminal failure with unused retry and passing checks proceeds ONCE.
    const retry = await runners.dispatchCard(
      { card: CARD_URL, submission: ACKED(first.id) },
      HUB_AGENT,
    );
    assert.notEqual(retry.id, first.id);
    assert.equal(retry.supersedesRunnerId, first.id);
    assert.equal(kube.jobs.length, 2);
    assert.equal(pool.tables.runner_recovery[0].attempts, 1);

    // Second retry after the retry also fails is blocked (retriesLeft: 0).
    pool.tables.runners.find((r) => r.id === retry.id).status = terminalStatus;
    await assert.rejects(
      runners.dispatchCard({ card: CARD_URL, submission: ACKED(retry.id) }, HUB_AGENT),
      (err) =>
        err.status === 409 &&
        err.details?.classification?.action === 'blocked' &&
        err.details?.classification?.reason === 'recovery-used' &&
        err.details?.classification?.retriesLeft === 0 &&
        err.details?.retriesLeftStatus === 0,
    );
    assert.equal(kube.jobs.length, 2, 'second retry creates no Job');
  }
});

// ---------------------------------------------------------------- 6. Sweep, CheckFixLoop, and guidance

test('Sweep planCardRecovery enforces classifyDispatchOutcome (partial, incomplete ledger, retry-once)', () => {
  const desc = cardDescription();
  const hash = cardContentHash(desc);
  const card = {
    id: CARD_ID,
    name: 'Sample card',
    listName: 'In Progress',
    state: {},
    lastComment: null,
  };
  const failed = {
    id: 'runner-1',
    cardId: CARD_ID,
    card: CARD_URL,
    cardHash: hash,
    status: 'timed-out',
    errorClass: 'coder timed out',
    completedAt: new Date(Date.now() - 60_000).toISOString(),
    budgetUsd: 8,
    spendUsd: 1,
    pr: null,
  };

  // Sibling partial runner holds recovery.
  const withPartial = planCardRecovery(
    card,
    [failed, { id: 'runner-2', cardId: CARD_ID, status: 'partial' }],
    { description: desc, recoveries: [] },
  );
  assert.equal(withPartial, null);

  // Incomplete runner ledger holds recovery.
  const incompleteLinked = planCardRecovery(card, [failed], {
    description: desc,
    recoveries: [],
    linkedComplete: false,
  });
  assert.equal(incompleteLinked, null);

  // Incomplete recovery budget read holds recovery.
  const incompleteRecoveries = planCardRecovery(card, [failed], {
    description: desc,
    recoveries: [],
    recoveriesComplete: false,
  });
  assert.equal(incompleteRecoveries, null);

  // Confirmed terminal failure with complete inventory and unused recovery retries once.
  const ok = planCardRecovery(card, [failed], { description: desc, recoveries: [] });
  assert.equal(ok?.kind, 'retry');
  assert.equal(ok?.dispatchOutcome?.action, 'retry-once');
  assert.equal(ok?.dispatchOutcome?.retriesLeft, 1);

  // Missing runner identity holds recovery.
  const noId = planCardRecovery(card, [{ ...failed, id: '' }], {
    description: desc,
    recoveries: [],
  });
  assert.equal(noId, null);
});

test('CheckFixLoop forwards submission metadata and enforces classifyDispatchOutcome on Runners.create', async () => {
  const { pool, kube, audit, runners } = setupRig();
  const baseInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'sample fix',
      body: 'Source: example-org/sample-repo:docs/note.md',
      reason: 'checkfix test',
      card: CARD_URL,
      task: { kind: 'llm', brief: 'Fix the failing doc note check carefully.' },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  const first = await runners.create(baseInput, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === first.id).status = 'failed';

  const checkfix = new CheckFixLoop({
    pool,
    audit,
    runners,
    cfg: { hubSlug: 'hub', enabled: true },
  });
  const lineage = {
    latestRunner: {
      id: first.id,
      slug: 'hub',
      requester: 'hub-agent:engineering',
      branch: first.branch,
      card: CARD_URL,
      cardId: CARD_ID,
      title: 'sample fix',
      task: { kind: 'llm', brief: 'fix', paths: ['docs/**'] },
      owns: ['docs/**'],
    },
    runs: [],
    buildId: 'build-1',
    target: 'hub',
  };

  // Unacknowledged submission holds without creating a duplicate correction runner.
  await assert.rejects(
    checkfix.dispatchCorrectionRunner({
      review: { id: 'rev-1', slug: 'hub', repo: REPO, prNumber: 12, runnerId: first.id },
      lineage,
      branch: first.branch,
      headSha: 'a'.repeat(40),
      fixRound: 1,
      correctionContext: { text: 'Fix lint error on docs/note.md', generation: 2 },
      principal: HUB_AGENT,
      track: 'quick',
      submission: LOST_TIMEOUT,
    }),
    (err) => err.status === 409 && err.details?.classification?.action === 'hold',
  );
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);

  // Confirmed acknowledged terminal failure proceeds once.
  const fixed = await checkfix.dispatchCorrectionRunner({
    review: { id: 'rev-1', slug: 'hub', repo: REPO, prNumber: 12, runnerId: first.id },
    lineage,
    branch: first.branch,
    headSha: 'a'.repeat(40),
    fixRound: 1,
    correctionContext: { text: 'Fix lint error on docs/note.md', generation: 2 },
    principal: HUB_AGENT,
    track: 'quick',
    submission: ACKED(first.id),
  });
  assert.ok(fixed?.id);
  assert.notEqual(fixed.id, first.id);
  assert.equal(pool.tables.runners.length, 2);
  assert.equal(kube.jobs.length, 2);
});

test('sidecar cardDispatchId accepts optional submission object and rejects brief keys', () => {
  assert.equal(
    cardDispatchId(JSON.stringify({ cardId: CARD_ID, submission: LOST_TIMEOUT })),
    CARD_ID,
  );
  assert.equal(
    cardDispatchId(JSON.stringify({ cardId: CARD_ID, submission: LOST_TIMEOUT, title: 'x' })),
    null,
  );
  assert.equal(cardDispatchId(JSON.stringify({ cardId: CARD_ID, submission: 'bad' })), null);
});

test('coder-dispatch SKILL.md distinguishes submission transport timeout from terminal timed-out runner', () => {
  const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
  const skill = readFileSync(
    resolve(repoRoot, 'packs/spoke-base/skills/coder-dispatch/SKILL.md'),
    'utf8',
  );
  assert.match(skill, /submission transport timeout|lost submission response/i);
  assert.match(skill, /HOLD/i);
  assert.match(skill, /original dispatch identity/i);
  assert.match(skill, /distinct authoritative/i);
  assert.match(skill, /unknown/i);
  assert.match(skill, /retry budget/i);
});
