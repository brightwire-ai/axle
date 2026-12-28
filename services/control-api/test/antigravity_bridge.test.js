import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { AgentProfileCatalog } from '../src/agent-profiles.js';
import { AntigravityBridge } from '../src/antigravity-bridge.js';
import { buildRouter, HUMAN_ROUTES, requireHumanRoute } from '../src/app.js';
import { AUDITOR_KIND, CODING_AGENT_KIND } from '../src/coding-agent-contract.js';
import { parseAntigravityBridgeConfig } from '../src/config.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const REPO = 'example-org/axle';

function makeRepos(audit = new FakeAudit()) {
  const prsCreated = [];
  const branchesCreated = [];
  const commentsCreated = [];
  const github = {
    async createPullRequest(repo, opts) {
      const rec = {
        repo,
        number: prsCreated.length + 101,
        url: `https://github.com/${repo}/pull/${prsCreated.length + 101}`,
        state: 'open',
        draft: opts.draft,
        headRef: opts.head,
        baseRef: opts.base,
        title: opts.title,
        body: opts.body,
      };
      prsCreated.push(rec);
      return rec;
    },
    async headSha(_repo, branch) {
      return branch === 'main' ? 'a'.repeat(40) : 'b'.repeat(40);
    },
    async createBranch(repo, { name, sha }) {
      const rec = { repo, ref: `refs/heads/${name}`, sha };
      branchesCreated.push(rec);
      return rec;
    },
    async createIssueComment(repo, number, body) {
      const rec = { repo, number, id: `c-${commentsCreated.length + 1}`, body };
      commentsCreated.push(rec);
      return rec;
    },
    async mergePullRequest() {
      throw new Error('mergePullRequest must never be called by coding-agent');
    },
  };
  const repos = new Repos({
    github,
    audit,
    config: {
      org: 'example-org',
      allowlist: [REPO],
      maxFileBytes: 64 * 1024,
      cacheSeconds: 0,
      hubSlug: 'hub',
    },
  });
  return { repos, prsCreated, branchesCreated, commentsCreated, audit };
}

function codingPrincipal(tool = 'antigravity') {
  return {
    kind: CODING_AGENT_KIND,
    lane: CODING_AGENT_KIND,
    role: 'coding-agent',
    binding: 'hub',
    client: `axle-coder-${tool}`,
    agentTool: tool,
    scopes: ['agent-profile:read', 'agent-git:push', 'repos:read', 'docs:read'],
  };
}

function auditorPrincipal(tool = 'grok-bot') {
  return {
    kind: AUDITOR_KIND,
    lane: AUDITOR_KIND,
    role: 'independent-auditor',
    binding: 'hub',
    client: `axle-auditor-${tool}`,
    agentTool: tool,
    scopes: ['agent-profile:read', 'repos:read', 'docs:read'],
  };
}

function sfCardBrief({
  cardId = 'card-2323',
  runner = 'antigravity',
  repo = REPO,
  branch = 'agent/antigravity/issue-2323-bridge',
  canonicalIssue = 'example-org/axle#2323',
  mode = 'plan',
} = {}) {
  const description = [
    '## STATE',
    '```json',
    JSON.stringify({
      schemaVersion: 'card-state.v1',
      cardId,
      issue: canonicalIssue,
      owner: 'antigravity',
      status: 'ready',
    }),
    '```',
    '## BRIEF',
    'Implement the decoupled maintenance-spoke Antigravity bridge (#2323).',
    '## SCOPE',
    `repo: ${repo}`,
    'base: main',
    `branch: ${branch}`,
    'owns:',
    '- services/control-api/src/antigravity-bridge.js',
    '## BUDGET',
    'budget_usd: 10',
    'timeout_seconds: 1200',
    'tier: budget',
    `runner: ${runner}`,
    '## VERIFY',
    '- node --test services/control-api/test/antigravity_bridge.test.js',
  ].join('\n');
  return {
    slug: 'axle-maint',
    cardId,
    repo,
    branch,
    canonicalIssue,
    mode,
    cardDescription: description,
  };
}

test('#2323: Control API server-side enforcement locks coding-agent PRs to agent/<tool>/* and forced draft', async () => {
  const { repos, prsCreated, branchesCreated, commentsCreated, audit } = makeRepos();
  const router = buildRouter({ repos, audit });
  const agy = codingPrincipal('antigravity');

  // Even when draft: false is requested directly on Control API, PR is forced draft: true.
  const openMatch = router.match('POST', `/api/repos/${encodeURIComponent(REPO)}/pulls`);
  assert.ok(openMatch.route);
  const created = await openMatch.route.handlers[0]({
    principal: agy,
    params: openMatch.params,
    req: { headers: {} },
    body: {
      title: 'feat: antigravity spoke bridge',
      head: 'agent/antigravity/issue-2323-bridge',
      base: 'main',
      body: 'Refs #2323',
      draft: false,
    },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.draft, true);
  assert.equal(prsCreated.length, 1);
  assert.equal(prsCreated[0].draft, true);
  assert.equal(prsCreated[0].headRef, 'agent/antigravity/issue-2323-bridge');

  // Non-agent branch and cross-tool branch are refused with 403 server-side.
  for (const badHead of ['main', 'agent/claude-code/issue-2323', 'feature/raw']) {
    await assert.rejects(
      () =>
        openMatch.route.handlers[0]({
          principal: agy,
          params: openMatch.params,
          req: { headers: {} },
          body: {
            title: 'bad branch attempt',
            head: badHead,
            base: 'main',
            draft: true,
          },
        }),
      (err) => err.status === 403,
    );
  }
  assert.equal(prsCreated.length, 1);

  // Direct Repos.createBranch refuses wrong-tool destination branches for coding-agent.
  await assert.rejects(
    () =>
      repos.createBranch({
        repo: REPO,
        name: 'agent/claude-code/issue-99',
        from: 'main',
        actor: 'coding-agent',
        audit: repos.writeContext(agy, ''),
        principal: agy,
      }),
    (err) => err.status === 403,
  );
  assert.equal(branchesCreated.length, 0);

  // coding-agent may comment on issues, but is refused 403 on branches, merge, ready, reviews.
  const commentMatch = router.match(
    'POST',
    `/api/repos/${encodeURIComponent(REPO)}/issues/2323/comments`,
  );
  const cm = await commentMatch.route.handlers[0]({
    principal: agy,
    params: commentMatch.params,
    req: { headers: {} },
    body: { body: 'coding-agent(antigravity): draft ready for review.' },
  });
  assert.equal(cm.status, 201);
  assert.equal(commentsCreated.length, 1);

  for (const [routePath, body] of [
    [
      `/api/repos/${encodeURIComponent(REPO)}/branches`,
      { name: 'agent/antigravity/x', from: 'main' },
    ],
    [`/api/repos/${encodeURIComponent(REPO)}/pulls/101/ready`, {}],
    [`/api/repos/${encodeURIComponent(REPO)}/pulls/101/merge`, {}],
    [
      `/api/repos/${encodeURIComponent(REPO)}/pulls/101/reviews`,
      { event: 'APPROVE', body: 'lgtm' },
    ],
  ]) {
    const m = router.match('POST', routePath);
    assert.ok(m.route, `expected route ${routePath}`);
    await assert.rejects(
      () =>
        m.route.handlers[0]({
          principal: agy,
          params: m.params,
          req: { headers: {} },
          body,
        }),
      (err) => err.status === 403,
      `coding-agent must be refused 403 on ${routePath}`,
    );
  }

  // Auditor may only post `maintainer:` issue comments; non-prefixed comments and PRs fail 403.
  const grok = auditorPrincipal('grok-bot');
  await assert.rejects(
    () =>
      commentMatch.route.handlers[0]({
        principal: grok,
        params: commentMatch.params,
        req: { headers: {} },
        body: { body: 'missing prefix' },
      }),
    (err) => err.status === 403,
  );
  const okAuditComment = await commentMatch.route.handlers[0]({
    principal: grok,
    params: commentMatch.params,
    req: { headers: {} },
    body: { body: 'maintainer: advisory observation.' },
  });
  assert.equal(okAuditComment.status, 201);
  await assert.rejects(
    () =>
      openMatch.route.handlers[0]({
        principal: grok,
        params: openMatch.params,
        req: { headers: {} },
        body: { title: 'no', head: 'agent/grok-bot/x', base: 'main' },
      }),
    (err) => err.status === 403,
  );
});

test('#2323: AntigravityBridge stays default-off, enforces maintenance-spoke isolation, SF contract, #2408 ownership, and HMAC signing', async () => {
  const defaultCfg = parseAntigravityBridgeConfig({});
  assert.equal(defaultCfg.enabled, false);

  const disabledBridge = new AntigravityBridge({ enabled: false });
  const routerOff = buildRouter({ antigravityBridge: disabledBridge });
  const hubMain = { kind: 'hub-agent', persona: 'main', scopes: ['hub:write'] };
  const route = routerOff.match('POST', '/api/hub/antigravity/dispatch');
  assert.ok(route.route);

  await assert.rejects(
    () =>
      route.route.handlers[0]({
        principal: hubMain,
        params: route.params,
        body: sfCardBrief(),
      }),
    (err) => err.status === 503,
  );

  const webhookCalls = [];
  const audit = new FakeAudit();
  const agentProfiles = new AgentProfileCatalog({ enabled: true, gitPushEnabled: true });
  let issueCheckCalls = 0;
  let blockReason = null;
  const issueOwnership = {
    async verifyIssueOwnership(args) {
      issueCheckCalls += 1;
      if (blockReason) {
        const err = new Error(blockReason);
        err.status = 409;
        throw err;
      }
      return { ok: true, issue: { key: args.canonicalIssue } };
    },
  };
  const hmacSecret = 'bridge-signing-secret-test';
  const bridge = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [REPO],
    webhookUrl: 'https://antigravity-worker.example.test/webhook',
    webhookSecret: hmacSecret,
    agentProfiles,
    issueOwnership,
    audit,
    fetchImpl: async (url, init) => {
      webhookCalls.push({ url, init });
      return {
        ok: true,
        status: 202,
        async text() {
          return '{"accepted":true}';
        },
      };
    },
    now: () => new Date('2026-12-18T12:00:00Z'),
  });
  const routerOn = buildRouter({ antigravityBridge: bridge });

  // Board isolation: rejects deployment hubs or customer spokes with 403.
  for (const badSlug of ['hub', 'acme', 'example-prod']) {
    await assert.rejects(
      () =>
        routerOn.match('POST', '/api/hub/antigravity/dispatch').route.handlers[0]({
          principal: hubMain,
          params: {},
          body: { ...sfCardBrief(), slug: badSlug },
        }),
      (err) => err.status === 403,
    );
  }

  // SF contract validation: rejects wrong runner, missing sections, non-agent/antigravity branch.
  await assert.rejects(
    () => bridge.dispatch(hubMain, { ...sfCardBrief({ runner: 'coding' }) }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () =>
      bridge.dispatch(hubMain, {
        ...sfCardBrief({ branch: 'agent/claude-code/issue-2323' }),
      }),
    (err) => err.status === 403 || err.status === 400,
  );
  await assert.rejects(
    () => bridge.dispatch(hubMain, { ...sfCardBrief(), cardDescription: '## BRIEF\nonly brief' }),
    (err) => err.status === 400,
  );

  // Refuses coding-agent principal trying to self-dispatch (prevents privilege loops) & refuses secret injection.
  await assert.rejects(
    () => bridge.dispatch(codingPrincipal('antigravity'), sfCardBrief()),
    (err) => err.status === 403,
  );

  // #2408 ownership check blocks dispatch when issue already has open draft / competing claim.
  blockReason = 'example-org/axle#2323 already has open PR #2421';
  await assert.rejects(
    () => bridge.dispatch(hubMain, sfCardBrief()),
    (err) => err.status === 409 && /2421/.test(err.message),
  );
  assert.equal(issueCheckCalls, 1);
  assert.equal(webhookCalls.length, 0);

  // Eligible dispatch delivers signed envelope with /plan command, profile digest, and redacted audit.
  blockReason = null;
  const out = await routerOn.match('POST', '/api/hub/antigravity/dispatch').route.handlers[0]({
    principal: hubMain,
    params: {},
    body: sfCardBrief({ mode: 'plan' }),
  });
  assert.equal(out.status, 202);
  assert.equal(out.body.transport, 'webhook');
  assert.equal(out.body.runner, 'antigravity');
  assert.equal(out.body.slashCommand, '/plan');
  assert.equal(out.body.branch, 'agent/antigravity/issue-2323-bridge');
  assert.equal(out.body.draftPrOnly, true);
  assert.equal(out.body.ownerImpersonation, false);
  assert.match(out.body.profileSha256, /^sha256:[0-9a-f]{64}$/);
  assert.equal(webhookCalls.length, 1);

  const rawBody = webhookCalls[0].init.body;
  const expectedSig = `sha256=${createHmac('sha256', hmacSecret).update(rawBody, 'utf8').digest('hex')}`;
  assert.equal(webhookCalls[0].init.headers['x-axle-signature-256'], expectedSig);
  assert.ok(!JSON.stringify(audit.events).includes(hmacSecret));
});

test('#2323: AntigravityBridge fails closed on empty allowlist, empty persona, unwired issueOwnership, and missing transport', async () => {
  const hubMain = { kind: 'hub-agent', persona: 'main', scopes: ['hub:write'] };
  const okOwnership = {
    async verifyIssueOwnership(args) {
      return { ok: true, issue: { key: args.canonicalIssue } };
    },
  };

  // 1. Empty hub-agent persona is rejected with 403 (fail closed; only persona === 'main' allowed).
  const bridgeWithQueue = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [REPO],
    enqueue: async () => {},
    issueOwnership: okOwnership,
  });
  for (const badPrincipal of [
    { kind: 'hub-agent', scopes: ['hub:write'] },
    { kind: 'hub-agent', persona: '', scopes: ['hub:write'] },
    { kind: 'hub-agent', persona: 'reviewer', scopes: ['hub:write'] },
  ]) {
    await assert.rejects(
      () => bridgeWithQueue.dispatch(badPrincipal, sfCardBrief()),
      (err) => err.status === 403,
    );
  }

  // 2. Empty allowedRepos fails closed with 503 instead of skipping repo validation.
  const emptyAllowlistBridge = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [],
    enqueue: async () => {},
    issueOwnership: okOwnership,
  });
  await assert.rejects(
    () => emptyAllowlistBridge.dispatch(hubMain, sfCardBrief()),
    (err) => err.status === 503 && /allowlist/i.test(err.message),
  );

  // 3. canonicalIssue supplied while issueOwnership is unwired fails closed with 503.
  const unwiredOwnershipBridge = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [REPO],
    enqueue: async () => {},
    issueOwnership: null,
  });
  await assert.rejects(
    () => unwiredOwnershipBridge.dispatch(hubMain, sfCardBrief()),
    (err) => err.status === 503 && /ownership/i.test(err.message),
  );

  // 4. Missing transport (neither webhookUrl nor enqueue) fails closed with 503 instead of silently dropping.
  const noTransportBridge = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [REPO],
    issueOwnership: okOwnership,
  });
  await assert.rejects(
    () => noTransportBridge.dispatch(hubMain, sfCardBrief()),
    (err) => err.status === 503 && /transport/i.test(err.message),
  );

  // 5. Explicit enqueue sink delivers envelope and returns 200 with transport: 'queue'.
  const queued = [];
  const queueBridge = new AntigravityBridge({
    enabled: true,
    maintenanceSpokeSlug: 'axle-maint',
    allowedRepos: [REPO],
    enqueue: async (envelope) => {
      queued.push(envelope);
    },
    issueOwnership: okOwnership,
  });
  const routerQueue = buildRouter({ antigravityBridge: queueBridge });
  const res = await routerQueue.match('POST', '/api/hub/antigravity/dispatch').route.handlers[0]({
    principal: hubMain,
    params: {},
    body: sfCardBrief({ mode: 'goal' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.transport, 'queue');
  assert.equal(res.body.slashCommand, '/goal');
  assert.equal(queued.length, 1);
  assert.equal(queued[0].cardId, 'card-2323');

  // 6. requireHumanRoute admits hub-admin bound to hub on POST /api/hub/antigravity/dispatch,
  // refuses spoke-admin/operator/spoke-bound humans, and keeps HUMAN_ROUTES (operator list) unchanged.
  assert.equal(HUMAN_ROUTES['POST /api/hub/antigravity/dispatch'], undefined);
  assert.doesNotThrow(() =>
    requireHumanRoute(
      { kind: 'human', role: 'hub-admin', binding: 'hub' },
      'POST',
      '/api/hub/antigravity/dispatch',
    ),
  );
  for (const deniedHuman of [
    { kind: 'human', role: 'operator', binding: 'hub' },
    { kind: 'human', role: 'spoke-admin', binding: 'tenant:acme' },
    { kind: 'human', role: 'hub-admin', binding: 'tenant:acme' },
  ]) {
    assert.throws(
      () => requireHumanRoute(deniedHuman, 'POST', '/api/hub/antigravity/dispatch'),
      (err) => err.status === 403,
    );
  }
});
