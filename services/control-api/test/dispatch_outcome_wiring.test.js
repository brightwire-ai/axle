// End-to-end and regression tests for wiring classifyDispatchOutcome into every runner
// create/retry path, including metadata-omitted resubmissions, forked-card retries,
// multi-replica races, transactional recovery recording, idempotent adoption before ownership
// checks, subagent classification, CheckFix, Sweep completeness/hold handling, dispatchId
// correlation, and coder-dispatch guidance. All fixtures are synthetic.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cardDispatchId } from '../../sidecar/src/dispatch-grants.js';
import { createGateRegistry, resolveUniqueViolation } from '../src/admission.js';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintTenantToken } from '../src/auth.js';
import { cardContentHash } from '../src/card-dispatch.js';
import { CheckFixLoop } from '../src/checkfix.js';
import { Directives } from '../src/directives.js';
import { dispatchIdFromHeaders, submissionFromHeaders } from '../src/dispatch-reconcile.js';
import { HttpError } from '../src/http.js';
import { HubRunners } from '../src/hub-runners.js';
import {
  parseRepoPolicies,
  parseTenantPolicies,
  Runners,
  validateRunnerInput,
} from '../src/runners.js';
import { planCardRecovery, Sweep } from '../src/sweep.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakePool, MemPool } from './fakes.js';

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
  runner = 'coding',
  branch = '',
  parentCardId = '',
  stateBlock = null,
} = {}) {
  const parts = [];
  if (stateBlock) {
    parts.push('## STATE', '```json', JSON.stringify(stateBlock), '```');
  }
  parts.push(
    '## BRIEF',
    brief,
    '## SCOPE',
    ...(runner === 'coding' ? [`repo: ${repo}`, 'base: main'] : []),
    ...(branch ? [`branch: ${branch}`] : []),
    ...(parentCardId ? [`parent_card_id: ${parentCardId}`] : []),
    'owns:',
    ...owns.map((g) => `- ${g}`),
    'agent: engineering',
    '## VERIFY',
    '- doc note matches expectation',
    '## BUDGET',
    `budget_usd: ${budget}`,
    'timeout_seconds: 900',
    'tier: budget',
    `runner: ${runner}`,
    ...(resume === false ? ['resume: false'] : []),
  );
  return parts.join('\n');
}

function setupRig({
  descriptions = {},
  repoPolicies = null,
  tenantPolicies = null,
  tenantRepos = null,
  pool = new MemPool(),
  directives = null,
  issueOwnership = null,
  dispatchInventoryReader = null,
  gateRegistry = null,
  extraConfig = {},
} = {}) {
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
    directives,
    issueOwnership,
    dispatchInventoryReader,
    gateRegistry,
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
      ...extraConfig,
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
const ACKED = (runnerId, extra = {}) => ({
  acknowledged: true,
  runnerId,
  transport: 'response',
  ...extra,
});

// ---------------------------------------------------------------- 1. Late success after client timeout

test('late success after client timeout holds across operator, tenant, and hub runners_create routes', async () => {
  const tenantDesc = cardDescription({
    repo: TENANT_REPO,
    brief: 'Update tenant doc note.\nSource: example-org/sample-content:docs/note.md',
  });
  const { pool, kube, audit, runners, hubRunners } = setupRig({
    descriptions: { [CARD_ID]: cardDescription(), 9002: tenantDesc },
  });

  const firstHub = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === firstHub.id).status = 'succeeded';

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
  // (a) Partial empty inventory via constructor-injected reader.
  const partialRig = setupRig({
    dispatchInventoryReader: async () => ({ inventory: [], inventoryComplete: false }),
  });
  await assert.rejects(
    partialRig.runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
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
  assert.equal(partialRig.pool.tables.runners.length, 0);
  assert.equal(partialRig.kube.jobs.length, 0);

  // (b) Throwing inventory reader (ledger unreadable).
  const throwingRig = setupRig({
    dispatchInventoryReader: async () => {
      throw new Error('db connection reset');
    },
  });
  await assert.rejects(
    throwingRig.runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.attemptsStatus === 'unknown' &&
      err.details?.retriesLeftStatus === 'unknown',
  );
  assert.equal(throwingRig.pool.tables.runners.length, 0);
  assert.equal(throwingRig.kube.jobs.length, 0);

  // (c) Complete empty inventory with unacknowledged client timeout still holds.
  const emptyRig = setupRig();
  await assert.rejects(
    emptyRig.runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unacknowledged' &&
      err.details?.classification?.action === 'hold' &&
      err.details?.classification?.reason === 'no-runner-for-card' &&
      err.details?.classification?.attempts === 0 &&
      err.details?.classification?.retriesLeft === null &&
      err.details?.retriesLeftStatus === 'unknown',
  );
  assert.equal(emptyRig.pool.tables.runners.length, 0);
  assert.equal(emptyRig.kube.jobs.length, 0);
});

// ---------------------------------------------------------------- 3. Duplicate notices & concurrent duplicate prevention

test('duplicate notices count distinct runner ids once, conflicting duplicates hold, and concurrent retries admit at most one', async () => {
  const { pool, kube, runners } = setupRig();
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === first.id).status = 'failed';
  const baseRow = pool.tables.runners.find((r) => r.id === first.id);

  // (a) Duplicate notice for the same failed runner with matching lease scope and unacknowledged submission: attempts=1, HOLD.
  const dupMatchRig = setupRig({
    pool,
    dispatchInventoryReader: async () => ({
      inventory: [
        {
          id: first.id,
          slug: 'hub',
          branch: first.branch,
          cardId: CARD_ID,
          rootCardId: CARD_ID,
          cardHash: baseRow.card_hash,
          status: 'failed',
        },
        {
          id: first.id,
          slug: 'hub',
          branch: first.branch,
          cardId: CARD_ID,
          rootCardId: CARD_ID,
          cardHash: baseRow.card_hash,
          status: 'failed',
        },
      ],
      inventoryComplete: true,
    }),
  });
  await assert.rejects(
    dupMatchRig.runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'unacknowledged-terminal-failure' &&
      err.details?.classification?.attempts === 1 &&
      err.details?.classification?.retriesLeft === null &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (a2) Duplicate notice omitting lease-scope fields fails closed as ambiguous-rows with attempts=1.
  const dupMissingScopeRig = setupRig({
    pool,
    dispatchInventoryReader: async () => ({
      inventory: [
        {
          id: first.id,
          slug: 'hub',
          branch: first.branch,
          cardId: CARD_ID,
          rootCardId: CARD_ID,
          status: 'failed',
        },
        { id: first.id, cardId: CARD_ID, status: 'failed' },
      ],
      inventoryComplete: true,
    }),
  });
  await assert.rejects(
    dupMissingScopeRig.runners.dispatchCard(
      { card: CARD_URL, submission: LOST_TIMEOUT },
      HUB_AGENT,
    ),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.outcome === 'unknown' &&
      err.details?.classification?.reason === 'ambiguous-rows' &&
      err.details?.classification?.attempts === 1 &&
      err.details?.retriesLeftStatus === 'unknown',
  );

  // (b) Duplicate notice with conflicting status for the same runner id: ambiguous-rows, HOLD.
  const dupConflictRig = setupRig({
    pool,
    dispatchInventoryReader: async () => ({
      inventory: [
        { id: first.id, cardId: CARD_ID, status: 'failed' },
        { id: first.id, cardId: CARD_ID, status: 'running' },
      ],
      inventoryComplete: true,
    }),
  });
  await assert.rejects(
    dupConflictRig.runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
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
      root_card_id: CARD_ID,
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

test('confirmed terminal failure proceeds once, blocks second retry, and holds on real policy/identity failures', async () => {
  for (const terminalStatus of ['failed', 'timed-out']) {
    const { pool, kube, runners } = setupRig();
    const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    pool.tables.runners.find((r) => r.id === first.id).status = terminalStatus;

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
      root_card_id: '9999',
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
      root_card_id: CARD_ID,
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

  // Real policy failure (card OWNS outside repo policy) attaches policy classification and consumes no recovery.
  const policyRig = setupRig({
    descriptions: {
      [CARD_ID]: cardDescription({ owns: ['docs/**'] }),
    },
  });
  const firstPol = await policyRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  policyRig.pool.tables.runners.find((r) => r.id === firstPol.id).status = 'failed';
  policyRig.cardMap[CARD_ID] = cardDescription({ owns: ['charts/secret.yaml'] });
  await assert.rejects(
    policyRig.runners.dispatchCard({ card: CARD_URL, submission: ACKED(firstPol.id) }, HUB_AGENT),
    (err) =>
      err.status === 403 &&
      err.details?.classification?.outcome === 'terminal-failed' &&
      err.details?.classification?.action === 'hold' &&
      err.details?.classification?.reason === 'policy',
  );
  assert.equal((policyRig.pool.tables.runner_recovery || []).length, 0);
  assert.equal(policyRig.kube.jobs.length, 1);
});

// ---------------------------------------------------------------- 6. B1: Metadata-omitted resubmissions

test('B1: metadata-omitted resubmits hold on late success, stale inventory, resume:false active, and terminal failure', async () => {
  // (a) Late success without submission metadata starts the next generation.
  // Lost-response metadata still holds succeeded rows (see the late-success route test).
  const lateSuccessRig = setupRig();
  const first = await lateSuccessRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  lateSuccessRig.pool.tables.runners.find((r) => r.id === first.id).status = 'succeeded';
  const next = await lateSuccessRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  assert.notEqual(next.id, first.id);
  assert.equal(lateSuccessRig.kube.jobs.length, 2);

  // (b) Stale/unreadable empty inventory without submission metadata holds with unknown counts.
  const staleRig = setupRig({
    dispatchInventoryReader: async () => ({ inventory: [], inventoryComplete: false }),
  });
  await assert.rejects(
    staleRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.attemptsStatus === 'unknown' &&
      err.details?.retriesLeftStatus === 'unknown',
  );
  assert.equal(staleRig.kube.jobs.length, 0);

  // (c) resume: false active runner without submission metadata holds (no cross-branch duplicate).
  const resumeFalseRig = setupRig({
    descriptions: { [CARD_ID]: cardDescription({ resume: false }) },
  });
  const activeFresh = await resumeFalseRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  resumeFalseRig.pool.tables.runners.find((r) => r.id === activeFresh.id).status = 'running';
  await assert.rejects(
    resumeFalseRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.code === 'dispatch_outcome_hold' &&
      err.details?.classification?.outcome === 'active' &&
      err.details?.classification?.runnerId === activeFresh.id,
  );
  assert.equal(resumeFalseRig.pool.tables.runners.length, 1);
  assert.equal(resumeFalseRig.kube.jobs.length, 1);

  // (d) Unacknowledged terminal failure without submission metadata holds (no unlimited retries).
  const terminalRig = setupRig();
  const failed = await terminalRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  terminalRig.pool.tables.runners.find((r) => r.id === failed.id).status = 'failed';
  await assert.rejects(
    terminalRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.code === 'dispatch_outcome_hold' &&
      err.details?.classification?.reason === 'unacknowledged-terminal-failure' &&
      err.details?.retriesLeftStatus === 'unknown',
  );
  assert.equal(terminalRig.pool.tables.runners.length, 1);
  assert.equal(terminalRig.kube.jobs.length, 1);
});

// ---------------------------------------------------------------- 7. B2: Forked-card retry path

test('B2: forked fix cards reconcile against parent card, reuse parent branch, allow one retry, and block second fork', async () => {
  const { pool, kube, cardMap, runners } = setupRig();
  const parentRun = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);

  const forkCard1 = '9011';
  const forkCard2 = '9012';
  const forkUnresolved = '9013';
  const makeForkDesc = (code, parentCardId = CARD_ID, branch = parentRun.branch) =>
    cardDescription({
      brief: `Fork retry ${code} with log excerpt.\nSource: example-org/sample-repo:docs/note.md`,
      branch,
      parentCardId,
      stateBlock: {
        card: code,
        status: 'ready',
        owner_type: 'coder',
        risk_class: 'R0',
        tier: 'budget',
        parent: 'C01',
        fork_reason: 'fix',
        fix_cycle: 1,
      },
    });
  cardMap[forkCard1] = makeForkDesc('C01.1');
  cardMap[forkCard2] = makeForkDesc('C01.2');
  cardMap[forkUnresolved] = makeForkDesc('C01.3', '', '');

  // Unresolved fork parent holds with 409.
  await assert.rejects(
    runners.dispatchCard({ cardId: forkUnresolved }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'fork-parent-unresolved' &&
      err.details?.attemptsStatus === 'unknown',
  );

  // Active parent holds fork dispatch.
  await assert.rejects(
    runners.dispatchCard({ cardId: forkCard1, submission: ACKED(parentRun.id) }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.outcome === 'active',
  );

  // Succeeded parent holds fork dispatch.
  pool.tables.runners.find((r) => r.id === parentRun.id).status = 'succeeded';
  await assert.rejects(
    runners.dispatchCard({ cardId: forkCard1, submission: ACKED(parentRun.id) }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.outcome === 'succeeded',
  );

  // Confirmed terminal failure on parent + acknowledged original runnerId allows fork retry ONCE on parent branch.
  pool.tables.runners.find((r) => r.id === parentRun.id).status = 'timed-out';
  const forkRun1 = await runners.dispatchCard(
    { cardId: forkCard1, submission: ACKED(parentRun.id) },
    HUB_AGENT,
  );
  assert.notEqual(forkRun1.id, parentRun.id);
  assert.equal(forkRun1.branch, parentRun.branch, 'fork reuses parent branch without 409');
  assert.equal(forkRun1.rootCardId, CARD_ID);
  assert.equal(kube.jobs.length, 2);
  assert.equal(pool.tables.runner_recovery.length, 1);
  assert.equal(pool.tables.runner_recovery[0].card_id, CARD_ID);

  // Second fork after first fork fails is blocked (recovery-used, retriesLeft: 0).
  pool.tables.runners.find((r) => r.id === forkRun1.id).status = 'failed';
  await assert.rejects(
    runners.dispatchCard({ cardId: forkCard2, submission: ACKED(forkRun1.id) }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.action === 'blocked' &&
      err.details?.classification?.reason === 'recovery-used' &&
      err.details?.classification?.retriesLeft === 0,
  );
  assert.equal(kube.jobs.length, 2);

  // Fork targeting a parent with no runners holds with no-runner-for-card.
  const emptyParentRig = setupRig({
    descriptions: {
      9020: cardDescription(),
      9021: makeForkDesc('C02.1', '9020', ''),
    },
  });
  await assert.rejects(
    emptyParentRig.runners.dispatchCard({ cardId: '9021' }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.reason === 'no-runner-for-card',
  );
});

// ---------------------------------------------------------------- 8. I1: Cross-process / multi-replica card lock

test('I1: multi-replica race enforcing runners_active_card_idx admits at most one runner across different branches', async () => {
  const sharedPool = new MemPool();
  const baseQuery = sharedPool.query.bind(sharedPool);
  sharedPool.query = async (sql, args = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO runners\b/i.test(s)) {
      // Yield first to simulate two replicas passing the pre-insert SELECT before either commits,
      // then enforce Postgres runners_active_card_idx atomically at insert time.
      await new Promise((r) => setTimeout(r, 15));
      const slug = args[1];
      const cardId = args[17];
      const rootCardId = args[18] || cardId;
      const activeExists = (sharedPool.tables.runners || []).some(
        (r) =>
          r.slug === slug &&
          (r.root_card_id || r.card_id) === rootCardId &&
          ['queued', 'running', 'partial'].includes(r.status),
      );
      if (rootCardId && activeExists) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        err.constraint = 'runners_active_card_idx';
        throw err;
      }
    }
    return baseQuery(sql, args);
  };

  const desc = cardDescription({ resume: false });
  const replicaA = setupRig({
    pool: sharedPool,
    descriptions: { [CARD_ID]: desc },
    gateRegistry: createGateRegistry(),
  });
  const replicaB = setupRig({
    pool: sharedPool,
    descriptions: { [CARD_ID]: desc },
    gateRegistry: createGateRegistry(),
  });

  const settled = await Promise.allSettled([
    replicaA.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    replicaB.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
  ]);
  const winners = settled.filter((s) => s.status === 'fulfilled');
  const losers = settled.filter((s) => s.status === 'rejected');
  assert.equal(winners.length, 1, 'exactly one replica inserts');
  assert.equal(losers.length, 1, 'competing replica is held');
  assert.equal(losers[0].reason.status, 409);
  assert.equal(losers[0].reason.details?.code, 'dispatch_outcome_hold');
  assert.equal(sharedPool.tables.runners.length, 1);

  // Direct resolveUniqueViolation check for runners_active_card_idx.
  const boom = Object.assign(new Error('dup'), {
    code: '23505',
    constraint: 'runners_active_card_idx',
  });
  const winner = winners[0].value;
  const winnerHash = sharedPool.tables.runners[0].card_hash;
  assert.equal(
    await resolveUniqueViolation(sharedPool, boom, {
      slug: 'hub',
      cardId: CARD_ID,
      rootCardId: CARD_ID,
      branch: winner.branch,
      cardHash: winnerHash,
    }),
    winner.id,
  );
  await assert.rejects(
    resolveUniqueViolation(sharedPool, boom, {
      slug: 'hub',
      cardId: CARD_ID,
      rootCardId: CARD_ID,
      branch: 'card/9001-different-branch',
      cardHash: winnerHash,
    }),
    (err) => err.status === 409 && err.details?.hold === true,
  );
});

// ---------------------------------------------------------------- 9. I2: markRecoveryAttempt failure rolls back / fails row

test('I2: markRecoveryAttempt failure leaves zero Jobs and zero orphan queued rows (both transactional and non-transactional)', async () => {
  // (a) Non-transactional pool (MemPool): runner is marked failed, zero Jobs created.
  const memPool = new MemPool();
  const rig = setupRig({ pool: memPool });
  const first = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  memPool.tables.runners.find((r) => r.id === first.id).status = 'failed';
  const origQuery = memPool.query.bind(memPool);
  memPool.query = async (sql, args = []) => {
    if (/INSERT INTO runner_recovery/i.test(sql)) throw new Error('recovery table unavailable');
    return origQuery(sql, args);
  };
  await assert.rejects(
    rig.runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    /recovery table unavailable/,
  );
  assert.equal(rig.kube.jobs.length, 1, 'no Job created on recovery write failure');
  const orphans = memPool.tables.runners.filter((r) => r.id !== first.id && r.status === 'queued');
  assert.equal(orphans.length, 0, 'no orphan queued row left behind');

  // (b) Transactional pool (pool.connect()): INSERT + markRecoveryAttempt roll back together.
  const txPool = new MemPool();
  const txRig = setupRig({ pool: txPool });
  const txFirst = await txRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  txPool.tables.runners.find((r) => r.id === txFirst.id).status = 'failed';
  const txEvents = [];
  txPool.connect = async () => {
    let snapshot = null;
    const txBase = MemPool.prototype.query.bind(txPool);
    return {
      async query(sql, args = []) {
        const s = sql.replace(/\s+/g, ' ').trim();
        if (s === 'BEGIN') {
          txEvents.push('BEGIN');
          snapshot = structuredClone(txPool.tables.runners);
          return { rows: [], rowCount: 0 };
        }
        if (s === 'COMMIT') {
          txEvents.push('COMMIT');
          return { rows: [], rowCount: 0 };
        }
        if (s === 'ROLLBACK') {
          txEvents.push('ROLLBACK');
          if (snapshot) txPool.tables.runners = snapshot;
          return { rows: [], rowCount: 0 };
        }
        if (/INSERT INTO runner_recovery/i.test(s)) {
          throw new Error('recovery tx failed');
        }
        return txBase(sql, args);
      },
      release() {
        txEvents.push('RELEASE');
      },
    };
  };
  await assert.rejects(
    txRig.runners.dispatchCard({ card: CARD_URL, submission: ACKED(txFirst.id) }, HUB_AGENT),
    /recovery tx failed/,
  );
  assert.deepEqual(txEvents, ['BEGIN', 'ROLLBACK', 'RELEASE']);
  assert.equal(txPool.tables.runners.length, 1, 'INSERT rolled back cleanly');
  assert.equal(txRig.kube.jobs.length, 1, 'no Job created on rolled-back tx');
});

// ---------------------------------------------------------------- 10. I3: Idempotent re-dispatch before ownership check & single inventory eval

test('I3: unchanged re-dispatch of issue-bound active runner adopts before verifyIssueOwnership and retries evaluate inventory once', async () => {
  let ownershipCalls = 0;
  let shouldFailOwnership = false;
  const issueOwnership = {
    async verifyIssueOwnership() {
      ownershipCalls += 1;
      if (shouldFailOwnership) {
        throw new HttpError(409, 'ownership conflicted with runner own open draft PR');
      }
      return { reservation: { generation: 1 } };
    },
    async bindRunner() {},
    async releaseRunner() {},
  };
  let readerCalls = 0;
  const pool = new MemPool();
  const rig = setupRig({
    pool,
    issueOwnership,
  });
  const baseInput = {
    ...validateRunnerInput(
      {
        repo: REPO,
        title: 'issue-bound run',
        body: 'Source: example-org/sample-repo:docs/note.md',
        reason: 'test',
        card: CARD_URL,
        cardId: CARD_ID,
        owns: ['docs/**'],
        task: { kind: 'llm', brief: 'Update the sample doc note carefully.' },
      },
      { allowedRepos: [REPO], llmEnabled: true },
    ),
    cardHash: cardContentHash(cardDescription()),
    canonicalIssue: `${REPO}#42`,
  };

  // First dispatch runs ownership check once and succeeds.
  const active = await rig.runners.create(baseInput, HUB_AGENT);
  assert.equal(ownershipCalls, 1);

  // Now simulate runner's own draft PR causing verifyIssueOwnership to throw 409!
  shouldFailOwnership = true;
  const adopted = await rig.runners.create(baseInput, HUB_AGENT);
  assert.equal(adopted.id, active.id, 'unchanged re-dispatch returns existing active runner');
  assert.equal(ownershipCalls, 1, 'verifyIssueOwnership is NOT called for idempotent adoption');
  assert.equal(rig.kube.jobs.length, 1);

  // On a real terminal retry where ownership fails, inventory is read ONCE (no double evaluation).
  pool.tables.runners.find((r) => r.id === active.id).status = 'failed';
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, args = []) => {
    if (/FROM runners WHERE slug = \$1 AND card_id = \$2/i.test(sql.replace(/\s+/g, ' '))) {
      readerCalls += 1;
    }
    return origQuery(sql, args);
  };
  await assert.rejects(
    rig.runners.create(baseInput, HUB_AGENT, { submission: ACKED(active.id) }),
    (err) =>
      err.status === 409 &&
      /ownership conflicted/.test(err.message) &&
      err.details?.classification?.reason === 'ownership',
  );
  assert.equal(readerCalls, 1, 'inventory read executed once on ownership failure');
});

// ---------------------------------------------------------------- 11. I4: Subagent classification

test('I4: subagent dispatch path classifies phantom, mismatched, active, succeeded, unreadable, and confirmed terminal retries', async () => {
  const dirPool = new FakePool();
  const directives = new Directives({
    pool: dirPool,
    kube: null,
    audit: new FakeAudit(),
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const subDesc = cardDescription({ runner: 'subagent' });
  const { pool, runners } = setupRig({
    descriptions: { [CARD_ID]: subDesc, 9050: subDesc },
    directives,
  });

  // First subagent dispatch succeeds.
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  assert.equal(first.kind, 'subagent');
  assert.equal(dirPool.directives.length, 1);

  // Active subagent with metadata omitted is adopted idempotently.
  const adopted = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  assert.equal(adopted.id, first.id);
  assert.equal(dirPool.directives.length, 1);

  // Active subagent with acknowledged retry waits and holds.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.action === 'wait',
  );

  // Unacknowledged submission holds.
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: LOST_TIMEOUT }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.action === 'adopt',
  );

  // Phantom runnerId holds even when acknowledged: true!
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED('phantom-sub-id') }, HUB_AGENT),
    (err) =>
      err.status === 409 && err.details?.classification?.reason === 'acknowledged-runner-missing',
  );

  // Succeeded subagent holds.
  dirPool.directives[0].status = 'done';
  dirPool.directives[0].result = { status: 'succeeded' };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    (err) => err.status === 409 && err.details?.classification?.outcome === 'succeeded',
  );

  // Wrong-card subagent runnerId holds.
  const other = await runners.dispatchCard({ cardId: '9050' }, HUB_AGENT);
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(other.id) }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'acknowledged-runner-card-mismatch',
  );

  // Confirmed terminal failure on subagent retries ONCE, then blocks second retry.
  dirPool.directives[0].status = 'timed-out';
  dirPool.directives[0].result = { status: 'timed-out' };
  const retry = await runners.dispatchCard(
    { card: CARD_URL, submission: ACKED(first.id) },
    HUB_AGENT,
  );
  assert.notEqual(retry.id, first.id);
  assert.equal(pool.tables.runner_recovery.length, 1);

  const retryDir = dirPool.directives.find((d) => d.id === retry.directiveId);
  retryDir.status = 'failed';
  retryDir.result = { status: 'failed' };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(retry.id) }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.action === 'blocked' &&
      err.details?.classification?.reason === 'recovery-used',
  );

  // Unreadable directive inventory holds with unknown counts.
  const badDir = {
    async listSubagents() {
      throw new Error('directives table unreachable');
    },
  };
  const badRig = setupRig({
    descriptions: { [CARD_ID]: subDesc },
    directives: badDir,
  });
  await assert.rejects(
    badRig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.attemptsStatus === 'unknown',
  );
});

// ---------------------------------------------------------------- 12. dispatchId correlation & header validation

test('dispatchId correlates retries, refuses mismatches, and strict header parsing handles lone dispatchId and malformed headers', async () => {
  // Lone x-axle-dispatch-id validates without becoming acknowledged: false.
  assert.equal(submissionFromHeaders({ 'x-axle-dispatch-id': 'disp-1' }), null);
  assert.equal(dispatchIdFromHeaders({ 'x-axle-dispatch-id': 'disp-1' }), 'disp-1');
  assert.throws(
    () => submissionFromHeaders({ 'x-axle-dispatch-transport': 'timeout' }),
    (err) => err.status === 400 && /x-axle-dispatch-acknowledged/.test(err.message),
  );
  assert.throws(
    () => dispatchIdFromHeaders({ 'x-axle-dispatch-id': 'has space' }),
    (err) => err.status === 400,
  );

  const { pool, kube, runners } = setupRig({
    descriptions: {
      [CARD_ID]: cardDescription(),
      9060: cardDescription(),
    },
  });
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT, {
    dispatchId: 'disp-orig-1',
  });
  assert.equal(first.dispatchId, 'disp-orig-1');

  // Re-POST on another card with the same dispatchId holds as runner-card-mismatch.
  await assert.rejects(
    runners.dispatchCard({ cardId: '9060' }, HUB_AGENT, { dispatchId: 'disp-orig-1' }),
    (err) => err.status === 409 && err.details?.classification?.reason === 'runner-card-mismatch',
  );

  // Acknowledged retry with mismatched dispatchId holds as dispatch-id-mismatch.
  pool.tables.runners.find((r) => r.id === first.id).status = 'failed';
  await assert.rejects(
    runners.dispatchCard(
      { card: CARD_URL, submission: ACKED(first.id, { dispatchId: 'disp-wrong' }) },
      HUB_AGENT,
    ),
    (err) => err.status === 409 && err.details?.classification?.reason === 'dispatch-id-mismatch',
  );

  // Acknowledged retry with matching dispatchId succeeds.
  const retried = await runners.dispatchCard(
    { card: CARD_URL, submission: ACKED(first.id, { dispatchId: 'disp-orig-1' }) },
    HUB_AGENT,
  );
  assert.notEqual(retried.id, first.id);
  assert.equal(kube.jobs.length, 2);
});

// ---------------------------------------------------------------- 13. Sweep completeness, ticket-linked rows, hold handling

test('Sweep tracks completeness without mutable state, handles ticket-linked rows, and does not misreport 409 holds as rebuild failed', async () => {
  const desc = cardDescription();
  const hash = cardContentHash(desc);
  const card = {
    id: CARD_ID,
    name: 'C01 Sample card',
    listName: 'In Progress',
    state: { card: 'C01' },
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
  assert.equal(
    planCardRecovery(card, [failed, { id: 'runner-2', cardId: CARD_ID, status: 'partial' }], {
      description: desc,
      recoveries: [],
    }),
    null,
  );
  // Incomplete runner ledger holds recovery.
  assert.equal(
    planCardRecovery(card, [failed], {
      description: desc,
      recoveries: [],
      linkedComplete: false,
    }),
    null,
  );
  // Incomplete recovery budget read holds recovery.
  assert.equal(
    planCardRecovery(card, [failed], {
      description: desc,
      recoveries: [],
      recoveriesComplete: false,
    }),
    null,
  );
  // Confirmed terminal failure retries once.
  const ok = planCardRecovery(card, [failed], { description: desc, recoveries: [] });
  assert.equal(ok?.kind, 'retry');
  assert.equal(ok?.dispatchOutcome?.action, 'retry-once');
  assert.equal(ok?.dispatchOutcome?.retriesLeft, 1);

  // Legacy ticket-linked row (cardId: null, ticket: 'C01') still classifies instead of stalling.
  const ticketLinked = { ...failed, cardId: null, ticket: 'C01' };
  const fromTicket = planCardRecovery(card, [ticketLinked], { description: desc, recoveries: [] });
  assert.equal(fromTicket?.kind, 'retry');
  assert.equal(fromTicket?.dispatchOutcome?.action, 'retry-once');

  // Missing runner identity holds recovery.
  assert.equal(
    planCardRecovery(card, [{ ...failed, id: '' }], { description: desc, recoveries: [] }),
    null,
  );

  // runnersForWithCompleteness marks error and >200 truncation as incomplete.
  const failingPool = {
    async query() {
      throw new Error('db down');
    },
  };
  const failSweep = new Sweep({ pool: failingPool, config: { enabled: true } });
  const errRes = await failSweep.runnersForWithCompleteness('hub');
  assert.equal(errRes.complete, false);
  assert.deepEqual(errRes.rows, []);

  const manyPool = {
    async query() {
      return {
        rows: Array.from({ length: 201 }, (_, i) => ({
          id: `r-${i}`,
          status: 'succeeded',
          ticket: '',
          title: 't',
          cardId: String(i),
          card: null,
          cardHash: null,
          repo: REPO,
          branch: `b-${i}`,
          pr: null,
          result: null,
          budgetUsd: 1,
          createdAt: new Date(),
          completedAt: new Date(),
        })),
      };
    },
  };
  const truncSweep = new Sweep({ pool: manyPool, config: { enabled: true } });
  const truncRes = await truncSweep.runnersForWithCompleteness('hub');
  assert.equal(truncRes.complete, false);
  assert.equal(truncRes.rows.length, 200);

  // applyRecoveries does NOT post 'rebuild failed' on a 409 dispatch_outcome_hold (non-blocked).
  const posted = [];
  const holdSweep = new Sweep({
    pool: new MemPool(),
    client: {
      async call(_slug, tool, args) {
        posted.push({ tool, args });
        return { item: { id: 'c1' } };
      },
    },
    recover: async () => {
      throw new HttpError(409, 'held', {
        code: 'dispatch_outcome_hold',
        action: 'hold',
        outcome: 'unknown',
        reason: 'inventory-unavailable',
      });
    },
    config: { enabled: true },
  });
  const writes = await holdSweep.applyRecoveries('hub', [card], [ok], {
    mode: 'act',
    runId: 'run-1',
  });
  assert.equal(writes, 0);
  assert.equal(posted.length, 0, '409 HOLD must not post rebuild failed handoff');
});

// ---------------------------------------------------------------- 14. CheckFixLoop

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

  // Metadata-omitted CheckFix dispatch holds while an active runner exists on the card.
  await assert.rejects(
    checkfix.dispatchCorrectionRunner({
      review: { id: 'rev-1', slug: 'hub', repo: REPO, prNumber: 12, runnerId: fixed.id },
      lineage: { ...lineage, latestRunner: { ...lineage.latestRunner, id: fixed.id } },
      branch: first.branch,
      headSha: 'b'.repeat(40),
      fixRound: 2,
      correctionContext: { text: 'Fix lint error round 2', generation: 3 },
      principal: HUB_AGENT,
      track: 'quick',
    }),
    (err) =>
      err.status === 409 &&
      err.details?.hold === true &&
      err.details?.classification?.outcome === 'active',
  );
  assert.equal(pool.tables.runners.length, 2);

  // Metadata-omitted CheckFix dispatch proceeds on a normal next round (new cardHash after terminal runner).
  pool.tables.runners.find((r) => r.id === fixed.id).status = 'failed';
  const nextRound = await checkfix.dispatchCorrectionRunner({
    review: { id: 'rev-1', slug: 'hub', repo: REPO, prNumber: 12, runnerId: fixed.id },
    lineage: {
      ...lineage,
      latestRunner: { ...lineage.latestRunner, id: fixed.id, cardHash: 'hash-round-1' },
    },
    branch: first.branch,
    headSha: 'c'.repeat(40),
    fixRound: 2,
    correctionContext: { text: 'Fix lint error round 2', generation: 3 },
    principal: HUB_AGENT,
    track: 'quick',
  });
  assert.ok(nextRound?.id);
  assert.equal(pool.tables.runners.length, 3);
  assert.equal(kube.jobs.length, 3);

  // Metadata-omitted CheckFix dispatch holds on unreadable inventory.
  const brokenRig = setupRig({
    dispatchInventoryReader: async () => {
      throw new Error('inventory down');
    },
  });
  const brokenCheckfix = new CheckFixLoop({
    pool: brokenRig.pool,
    audit: brokenRig.audit,
    runners: brokenRig.runners,
    cfg: { hubSlug: 'hub', enabled: true },
  });
  await assert.rejects(
    brokenCheckfix.dispatchCorrectionRunner({
      review: { id: 'rev-2', slug: 'hub', repo: REPO, prNumber: 13, runnerId: null },
      lineage: { ...lineage, latestRunner: { ...lineage.latestRunner, id: 'old-1' } },
      branch: 'card/9001-checkfix',
      headSha: 'd'.repeat(40),
      fixRound: 1,
      correctionContext: { text: 'Fix lint error', generation: 2 },
      principal: HUB_AGENT,
      track: 'quick',
    }),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'inventory-unavailable' &&
      err.details?.attemptsStatus === 'unknown',
  );
  assert.equal(brokenRig.kube.jobs.length, 0);
});

// ---------------------------------------------------------------- 15. Sidecar & SKILL.md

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

test('N2: metadata-omitted re-dispatch proceeds after succeeded, cancelled, and needs-input', async () => {
  for (const status of ['succeeded', 'cancelled', 'needs-input']) {
    const rig = setupRig();
    const first = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    rig.pool.tables.runners.find((r) => r.id === first.id).status = status;
    const second = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
    assert.notEqual(second.id, first.id, `${status} starts the next generation`);
    assert.equal(rig.kube.jobs.length, 2);
  }
});

test('N2: hash-less create() is not held forever after a succeeded run', async () => {
  const { pool, kube, runners } = setupRig();
  const baseInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'hashless run',
      body: 'Source: example-org/sample-repo:docs/note.md',
      reason: 'n2 hashless',
      card: CARD_URL,
      cardId: CARD_ID,
      owns: ['docs/**'],
      task: { kind: 'llm', brief: 'Update the sample doc note carefully.' },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  const first = await runners.create(baseInput, HUB_AGENT);
  pool.tables.runners.find((r) => r.id === first.id).status = 'succeeded';
  const second = await runners.create(baseInput, HUB_AGENT);
  assert.notEqual(second.id, first.id);
  assert.equal(kube.jobs.length, 2);
});

test('N2: hash-less create() still holds after failed or timed-out', async () => {
  for (const status of ['failed', 'timed-out']) {
    const { pool, kube, runners } = setupRig();
    const baseInput = validateRunnerInput(
      {
        repo: REPO,
        title: 'hashless fail',
        body: 'Source: example-org/sample-repo:docs/note.md',
        reason: 'n2 hashless fail',
        card: CARD_URL,
        cardId: CARD_ID,
        owns: ['docs/**'],
        task: { kind: 'llm', brief: 'Update the sample doc note carefully.' },
      },
      { allowedRepos: [REPO], llmEnabled: true },
    );
    const first = await runners.create(baseInput, HUB_AGENT);
    pool.tables.runners.find((r) => r.id === first.id).status = status;
    await assert.rejects(
      runners.create(baseInput, HUB_AGENT),
      (err) =>
        err.status === 409 &&
        err.details?.code === 'dispatch_outcome_hold' &&
        err.details?.classification?.reason === 'unacknowledged-terminal-failure',
    );
    assert.equal(kube.jobs.length, 1);
  }
});

test('N4: a changed card hash after a terminal run is a new generation with its own recovery budget', async () => {
  const rig = setupRig({
    descriptions: {
      [CARD_ID]: cardDescription(),
    },
  });
  const first = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  rig.pool.tables.runners.find((r) => r.id === first.id).status = 'failed';
  rig.cardMap[CARD_ID] = cardDescription({
    brief: 'Edited brief after a confirmed failure.\nSource: example-org/sample-repo:docs/note.md',
  });
  const edited = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  assert.notEqual(edited.id, first.id);
  assert.equal(rig.kube.jobs.length, 2);
  assert.equal((rig.pool.tables.runner_recovery || []).length, 0);
});

test('N3: unknown subagent directive status is classified as failed and inventory reads are bounded', async () => {
  const dirPool = new FakePool();
  const directives = new Directives({
    pool: dirPool,
    kube: null,
    audit: new FakeAudit(),
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const subDesc = cardDescription({ runner: 'subagent' });
  const { runners } = setupRig({
    descriptions: { [CARD_ID]: subDesc },
    directives,
  });
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  dirPool.directives[0].status = 'mystery-state';
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'unacknowledged-terminal-failure',
  );
  // An acknowledged retry is classified as a confirmed failure rather than an
  // unrecognized-status hold. The open unknown row still occupies the unique slot
  // until it is marked terminal.
  const retry = await runners.dispatchCard(
    { card: CARD_URL, submission: ACKED(first.id) },
    HUB_AGENT,
  );
  assert.notEqual(retry.id, first.id);

  const listed = await directives.listSubagents({ slug: 'hub', cardId: CARD_ID, limit: 201 });
  assert.ok(listed.length <= 201);
  const schema = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /directives_active_subagent_card_idx/);
  assert.match(schema, /LIMIT|SUBAGENT|params->>'cardId'/);
});

test('latest relevant run: fail then success then plain re-dispatch is not 409', async () => {
  const rig = setupRig();
  const first = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  const failed = rig.pool.tables.runners.find((r) => r.id === first.id);
  failed.status = 'failed';
  await assert.rejects(
    rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      err.details?.classification?.reason === 'unacknowledged-terminal-failure',
  );
  const laterSuccess = {
    ...failed,
    id: 'later-success-run',
    status: 'succeeded',
    dispatch_generation: (Number(failed.dispatch_generation) || 1) + 1,
    created_at: new Date(Date.parse(failed.created_at || Date.now()) + 1000).toISOString(),
  };
  rig.pool.tables.runners.push(laterSuccess);
  const third = await rig.runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  assert.notEqual(third.id, first.id);
  assert.notEqual(third.id, laterSuccess.id);
  assert.equal(rig.kube.jobs.length, 2);
});

test('subagent retry reservation rolls back only when start fails before the directive is stored', async () => {
  const dirPool = new FakePool();
  const directives = new Directives({
    pool: dirPool,
    kube: null,
    audit: new FakeAudit(),
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const subDesc = cardDescription({ runner: 'subagent' });
  const { pool, runners } = setupRig({
    descriptions: { [CARD_ID]: subDesc },
    directives,
  });
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  dirPool.directives[0].status = 'failed';
  dirPool.directives[0].result = { status: 'failed' };

  const origCreate = directives.create.bind(directives);
  directives.create = async () => {
    throw new Error('directive store unavailable');
  };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    /directive store unavailable/,
  );
  assert.equal(dirPool.directives.length, 1, 'pre-store failure creates no directive');
  assert.equal(
    pool.tables.runner_recovery[0]?.attempts ?? 0,
    0,
    'pre-store failure releases the retry reservation',
  );

  directives.create = origCreate;
  const retry = await runners.dispatchCard(
    { card: CARD_URL, submission: ACKED(first.id) },
    HUB_AGENT,
  );
  assert.notEqual(retry.id, first.id);
  assert.equal(dirPool.directives.length, 2);
});

test('subagent retry reservation stays held when start fails after the directive is stored', async () => {
  const dirPool = new FakePool();
  const audit = new FakeAudit();
  const directives = new Directives({
    pool: dirPool,
    kube: null,
    audit,
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const subDesc = cardDescription({ runner: 'subagent' });
  const { pool, runners } = setupRig({
    descriptions: { [CARD_ID]: subDesc },
    directives,
  });
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  dirPool.directives[0].status = 'failed';
  dirPool.directives[0].result = { status: 'failed' };

  const origAppend = audit.append.bind(audit);
  audit.append = async (event, ...rest) => {
    if (event?.event === 'directive.created' && dirPool.directives.length >= 2) {
      throw new Error('audit write failed after directive store');
    }
    return origAppend(event, ...rest);
  };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    /audit write failed after directive store/,
  );
  assert.equal(dirPool.directives.length, 2, 'directive exists after the post-store error');
  assert.equal(
    pool.tables.runner_recovery[0]?.attempts,
    1,
    'post-store failure keeps the retry reservation',
  );

  audit.append = origAppend;
  dirPool.directives[1].status = 'failed';
  dirPool.directives[1].result = { status: 'failed' };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    (err) =>
      err.status === 409 &&
      (err.details?.classification?.reason === 'recovery-used' ||
        err.details?.code === 'dispatch_outcome_hold'),
  );
});

test('N3: subagent recovery is recorded before the directive is created', async () => {
  const dirPool = new FakePool();
  const directives = new Directives({
    pool: dirPool,
    kube: null,
    audit: new FakeAudit(),
    k8sConfig: {
      namespacePrefix: 'spoke-',
      directivesConfigMap: 'axle-directives',
      directiveAnnotation: 'axle.dev/directive',
    },
    timeoutSeconds: 900,
  });
  const subDesc = cardDescription({ runner: 'subagent' });
  const { pool, runners } = setupRig({
    descriptions: { [CARD_ID]: subDesc },
    directives,
  });
  const first = await runners.dispatchCard({ card: CARD_URL }, HUB_AGENT);
  dirPool.directives[0].status = 'failed';
  dirPool.directives[0].result = { status: 'failed' };
  const origQuery = pool.query.bind(pool);
  pool.query = async (sql, args = []) => {
    if (/INSERT INTO runner_recovery/i.test(sql)) throw new Error('recovery table unavailable');
    return origQuery(sql, args);
  };
  await assert.rejects(
    runners.dispatchCard({ card: CARD_URL, submission: ACKED(first.id) }, HUB_AGENT),
    /recovery table unavailable/,
  );
  assert.equal(dirPool.directives.length, 1, 'failed recovery write creates no second directive');
});
