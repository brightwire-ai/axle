import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildRouter, createHandler, HUMAN_ROUTES } from '../src/app.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const ORG = 'example-org';
const FLEET = `${ORG}/example-fleet`;
const SHA = 'a'.repeat(40);
const DIGEST = `sha256:${'b'.repeat(64)}`;

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin-1',
  email: 'admin@example.test',
  scopes: ['requests:approve', 'repos:read', 'releases:read'],
};

const OTHER_ADMIN = {
  ...HUB_ADMIN,
  subject: 'sub-admin-2',
  email: 'other@example.test',
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  subject: 'sub-spoke-1',
  scopes: ['secrets:write-value'],
};

function makeHarness({
  prOverrides = {},
  workflowDispatches = [],
  merged = [],
  setDrafts = [],
  workflowAllowlist = [
    {
      repo: FLEET,
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: ['version', 'digest', 'downgrade'],
    },
  ],
  fleet = { repo: FLEET, base: 'main' },
  releaseAdoptImplicit = true,
  githubEnabled = true,
  allowlist = ['example-fleet'],
} = {}) {
  const audit = new FakeAudit();
  const prState = {
    number: 42,
    title: 'Adopt Axle release v1.4.0',
    state: 'open',
    merged: false,
    draft: false,
    headRef: 'release/v1.4.0',
    baseRef: 'main',
    headSha: SHA,
    author: 'github-actions[bot]',
    mergeable: true,
    mergeableState: 'clean',
    url: `https://github.com/${FLEET}/pull/42`,
    ...prOverrides,
  };
  const github = {
    appLogin: 'axle-bot[bot]',
    installationRepositories: async () => [{ fullName: FLEET, name: 'example-fleet' }],
    dispatchWorkflow: async (repo, workflow, ref, inputs) => {
      workflowDispatches.push({ repo, workflow, ref, inputs });
      return { runId: null, url: null };
    },
    listWorkflowRuns: async () => [
      {
        id: 9001,
        runNumber: 12,
        status: 'queued',
        conclusion: null,
        event: 'workflow_dispatch',
        headBranch: 'main',
        headSha: SHA,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        url: `https://github.com/${FLEET}/actions/runs/9001`,
      },
    ],
    pullRequest: async () => ({ ...prState }),
    markPullRequestReady: async (_repo, number) => {
      setDrafts.push({ number, draft: false });
      prState.draft = false;
      return { number, draft: false };
    },
    pullRequestFiles: async () => [
      { filename: 'versions.yaml', status: 'modified', additions: 2, deletions: 2 },
    ],
    listPullRequestReviews: async () => [],
    commitChecks: async () => ({
      pending: 0,
      failed: 0,
      total: 1,
      names: ['ci'],
      outcomes: [{ name: 'ci', state: 'success' }],
    }),
    mergeQueueStatus: async () => ({ enabled: false }),
    mergePullRequest: async (repo, number, opts) => {
      merged.push({ repo, number, opts });
      prState.merged = true;
      prState.state = 'closed';
      return { merged: true, sha: SHA, message: 'merged' };
    },
  };
  const repos = new Repos({
    github: githubEnabled ? github : null,
    audit,
    loadPolicy: async () => ({
      defaultClass: 'class_b',
      rules: [],
      hubAdmin: { mergeWithoutApproval: true },
      hubAgent: { mergeWhenGreen: [] },
    }),
    config: {
      org: ORG,
      allowlist,
      fleet,
      workflowAllowlist,
      releaseAdoptImplicit,
    },
  });
  const confirmations = new ConfirmationStore();
  const router = buildRouter({ repos, confirmations });
  const call = async (principal, method, path, body = undefined) => {
    const handler = createHandler({
      router,
      authenticator: { authenticate: async () => principal },
      audit,
    });
    let status = 200;
    let raw = '';
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Object.assign(Readable.from(payload ? [Buffer.from(payload)] : []), {
      method,
      url: path,
      headers: {
        host: 'example.test',
        authorization: 'Bearer test',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
    });
    const res = {
      writeHead(code) {
        status = code;
      },
      end(chunk) {
        raw = chunk ? String(chunk) : '';
      },
    };
    await handler(req, res);
    return { status, body: raw ? JSON.parse(raw) : null };
  };
  return { call, repos, workflowDispatches, merged, setDrafts };
}

test('POST /api/hub/releases/adopt requires confirmation, refuses mutable aliases and replays, and correlates run URL', async () => {
  assert.equal(HUMAN_ROUTES['POST /api/hub/releases/adopt'], undefined);
  assert.equal(HUMAN_ROUTES['POST /api/hub/releases/merge'], undefined);

  const dispatches = [];
  const { call } = makeHarness({ workflowDispatches: dispatches });

  // Mutable ref refused at confirmation preview.
  const mutable = await call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    version: 'main',
  });
  assert.equal(mutable.status, 400);

  // Non-hub-admin refused.
  const spoke = await call(SPOKE_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    version: 'v1.4.0',
    digest: DIGEST,
  });
  assert.equal(spoke.status, 403);

  // Missing confirmationId on adopt is refused.
  const unconfirmed = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.4.0',
    digest: DIGEST,
  });
  assert.equal(unconfirmed.status, 403);

  // Step 1: preview creates confirmation.
  const preview = await call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    version: 'v1.4.0',
    digest: DIGEST,
  });
  assert.equal(preview.status, 200);
  assert.match(preview.body.id, /^cnf_/);
  assert.equal(preview.body.preview.repo, FLEET);
  assert.equal(preview.body.preview.version, 'v1.4.0');
  assert.equal(preview.body.preview.digest, DIGEST);

  // Unaccepted confirmation fails closed.
  const notAccepted = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.4.0',
    digest: DIGEST,
    confirmationId: preview.body.id,
  });
  assert.equal(notAccepted.status, 403);

  // Another person cannot accept it.
  const wrongPerson = await call(
    OTHER_ADMIN,
    'POST',
    `/api/confirmations/${preview.body.id}/accept`,
  );
  assert.equal(wrongPerson.status, 403);

  // Step 2: accept and dispatch.
  const accepted = await call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  assert.equal(accepted.status, 200);

  // Parameter tampering after confirmation fails closed.
  const tampered = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.5.0',
    digest: DIGEST,
    confirmationId: preview.body.id,
  });
  assert.equal(tampered.status, 403);

  const ok = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.4.0',
    digest: DIGEST,
    confirmationId: preview.body.id,
  });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.repo, FLEET);
  assert.equal(ok.body.version, 'v1.4.0');
  assert.equal(ok.body.runId, '9001');
  assert.equal(ok.body.url, `https://github.com/${FLEET}/actions/runs/9001`);
  assert.equal(dispatches.length, 1);
  assert.deepEqual(dispatches[0].inputs, { version: 'v1.4.0', digest: DIGEST });

  // Replay fails closed.
  const replay = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.4.0',
    digest: DIGEST,
    confirmationId: preview.body.id,
  });
  assert.equal(replay.status, 403);
});

test('POST /api/hub/releases/merge restricts to release/* PRs, enforces exact SHA & confirmation, and marks draft ready when confirmed', async () => {
  // Non-release PR is refused at preview.
  const nonAdopt = makeHarness({ prOverrides: { headRef: 'feat/something-else' } });
  const refused = await nonAdopt.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.merge',
    number: 42,
    sha: SHA,
  });
  assert.equal(refused.status, 403);

  // Draft release/* PR can be previewed, accepted, marked ready, and merged in one confirmed call.
  const merged = [];
  const setDrafts = [];
  const { call } = makeHarness({ prOverrides: { draft: true }, merged, setDrafts });

  const preview = await call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.merge',
    number: 42,
    sha: SHA,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.preview.number, 42);
  assert.equal(preview.body.preview.draft, true);
  assert.equal(preview.body.preview.headRef, 'release/v1.4.0');

  const accepted = await call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  assert.equal(accepted.status, 200);

  const ok = await call(HUB_ADMIN, 'POST', '/api/hub/releases/merge', {
    number: 42,
    sha: SHA,
    confirmationId: preview.body.id,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.merged, true);
  assert.deepEqual(setDrafts, [{ number: 42, draft: false }]);
  assert.equal(merged.length, 1);
});

test('Hub Pulse adoption works with workflowAllowlist [] when the fleet repo and GitHub App are configured', async () => {
  const dispatches = [];
  const { call, repos } = makeHarness({
    workflowDispatches: dispatches,
    workflowAllowlist: [],
  });

  const ctx = repos.hubContext();
  assert.equal(ctx.adoptWorkflow.configured, true);
  assert.equal(ctx.adoptWorkflow.repo, FLEET);
  assert.equal(ctx.adoptWorkflow.workflow, 'adopt-release.yml');
  assert.equal(ctx.adoptWorkflow.ref, 'main');
  assert.deepEqual(ctx.adoptWorkflow.allowedInputs, ['version', 'digest', 'downgrade']);

  const preview = await call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    version: 'v1.4.0',
    digest: DIGEST,
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.preview.repo, FLEET);
  assert.equal(preview.body.preview.ref, 'main');

  const accepted = await call(HUB_ADMIN, 'POST', `/api/confirmations/${preview.body.id}/accept`);
  assert.equal(accepted.status, 200);

  const ok = await call(HUB_ADMIN, 'POST', '/api/hub/releases/adopt', {
    version: 'v1.4.0',
    digest: DIGEST,
    confirmationId: preview.body.id,
  });
  assert.equal(ok.status, 202);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].repo, FLEET);
  assert.equal(dispatches[0].workflow, 'adopt-release.yml');
  assert.equal(dispatches[0].ref, 'main');

  await assert.rejects(
    () =>
      repos.dispatchWorkflow({
        repo: FLEET,
        workflow: 'adopt-release.yml',
        inputs: { version: 'v1.4.0' },
        actor: 'human:admin@example.test',
        audit: { audit: 'test', for: 'test' },
      }),
    (e) => e.status === 403 && /REPOS_WORKFLOW_ALLOWLIST/.test(e.message),
  );
  await assert.rejects(
    () =>
      repos.workflowRuns({
        repo: FLEET,
        workflow: 'adopt-release.yml',
        actor: 'human:admin@example.test',
      }),
    (e) => e.status === 403 && /REPOS_WORKFLOW_ALLOWLIST/.test(e.message),
  );
});

test('implicit adopt-release permit stays fail-closed for other repos, workflows, aliases, disable, and missing fleet or App', async () => {
  const implicit = makeHarness({ workflowAllowlist: [] });
  for (const version of ['main', 'latest', 'edge', 'HEAD']) {
    const refused = await implicit.call(HUB_ADMIN, 'POST', '/api/confirmations', {
      action: 'release.adopt',
      version,
    });
    assert.equal(refused.status, 400, version);
  }
  const otherRepo = await implicit.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    repo: `${ORG}/other-fleet`,
    version: 'v1.4.0',
  });
  assert.equal(otherRepo.status, 403);
  const otherWf = await implicit.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    workflow: 'install.yml',
    version: 'v1.4.0',
  });
  assert.equal(otherWf.status, 403);

  const disabled = makeHarness({ workflowAllowlist: [], releaseAdoptImplicit: false });
  assert.equal(disabled.repos.hubContext().adoptWorkflow.configured, false);
  const disabledPreview = await disabled.call(HUB_ADMIN, 'POST', '/api/confirmations', {
    action: 'release.adopt',
    version: 'v1.4.0',
  });
  assert.equal(disabledPreview.status, 403);

  const noFleet = makeHarness({ workflowAllowlist: [], fleet: { repo: '', base: 'main' } });
  assert.equal(noFleet.repos.hubContext().adoptWorkflow.configured, false);

  const noApp = makeHarness({ workflowAllowlist: [], githubEnabled: false });
  assert.equal(noApp.repos.hubContext().adoptWorkflow.configured, false);

  const badBase = makeHarness({
    workflowAllowlist: [],
    fleet: { repo: FLEET, base: '../escape' },
  });
  assert.equal(badBase.repos.hubContext().adoptWorkflow.configured, false);

  const invalidRefs = [
    'release.',
    '.hidden',
    'foo/.bar',
    'foo.lock',
    'foo/bar.lock',
    'foo.lock/bar',
    'foo.',
    'foo/',
    '/foo',
    'foo//bar',
    'foo..bar',
    'foo@{bar',
    'foo bar',
    'foo~bar',
    'foo^bar',
    'foo:bar',
    'foo?bar',
    'foo*bar',
    'foo[bar',
    'foo\\bar',
    'foo\nbar',
    '@',
  ];
  for (const base of invalidRefs) {
    const harness = makeHarness({
      workflowAllowlist: [],
      fleet: { repo: FLEET, base },
    });
    assert.equal(
      harness.repos.hubContext().adoptWorkflow.configured,
      false,
      `invalid fleet base branch ${JSON.stringify(base)}`,
    );
    assert.equal(harness.repos.validFleetBaseBranch(), null, JSON.stringify(base));
  }
  for (const base of ['main', 'release-base', 'feature/foo', 'release/v1.2']) {
    const harness = makeHarness({
      workflowAllowlist: [],
      fleet: { repo: FLEET, base },
    });
    assert.equal(harness.repos.validFleetBaseBranch(), base);
    assert.equal(harness.repos.hubContext().adoptWorkflow.configured, true);
  }
});

test('malformed fleet repo that matches an allowlist glob stays unconfigured', () => {
  const name = `example-${'a'.repeat(100)}`;
  const fleet = `${ORG}/${name}`;
  const { repos } = makeHarness({
    workflowAllowlist: [],
    fleet: { repo: fleet, base: 'main' },
    allowlist: [`${ORG}/*`],
  });
  assert.equal(name.length > 100, true);
  assert.equal(repos.allowed(fleet), true);
  assert.equal(repos.validFleetRepo(), null);
  assert.equal(repos.hubContext().fleetRepo, null);
  assert.equal(repos.hubContext().adoptWorkflow.configured, false);
});

test('explicit adopt-release entry is not configured when its repo is outside REPOS_ALLOWLIST', () => {
  const { repos } = makeHarness({
    allowlist: ['other-repo'],
    workflowAllowlist: [
      {
        repo: FLEET,
        workflow: 'adopt-release.yml',
        ref: 'main',
        allowedInputs: ['version', 'digest', 'downgrade'],
      },
    ],
  });
  assert.equal(repos.enabled, true);
  assert.equal(repos.hubContext().adoptWorkflow.configured, false);
});

test('explicit adopt-release allowlist is not configured when the GitHub App or repos access is missing', () => {
  const allowlist = [
    {
      repo: FLEET,
      workflow: 'adopt-release.yml',
      ref: 'main',
      allowedInputs: ['version', 'digest', 'downgrade'],
    },
  ];
  const noApp = makeHarness({ workflowAllowlist: allowlist, githubEnabled: false });
  assert.equal(noApp.repos.hubContext().adoptWorkflow.configured, false);
  assert.equal(noApp.repos.hubContext().adoptWorkflow.unavailableReason, 'no-github');
});

test('explicit adopt-release.yml allowlist entry takes precedence over the implicit permit', async () => {
  const { repos } = makeHarness({
    workflowAllowlist: [
      {
        repo: FLEET,
        workflow: 'adopt-release.yml',
        ref: 'release-base',
        allowedInputs: ['version'],
      },
    ],
    fleet: { repo: FLEET, base: 'main' },
    releaseAdoptImplicit: false,
  });
  const ctx = repos.hubContext();
  assert.equal(ctx.adoptWorkflow.configured, true);
  assert.equal(ctx.adoptWorkflow.ref, 'release-base');
  assert.deepEqual(ctx.adoptWorkflow.allowedInputs, ['version']);
  const preview = repos.previewReleaseAdopt({ version: 'v1.4.0', digest: DIGEST });
  assert.equal(preview.ref, 'release-base');
  assert.deepEqual(preview.inputs, { version: 'v1.4.0' });
});

test('GET /api/hub/releases/adopt-runs lists fleet adopt-release runs without widening general workflow listing', async () => {
  const { call, repos } = makeHarness({ workflowAllowlist: [] });
  const listed = await call(HUB_ADMIN, 'GET', '/api/hub/releases/adopt-runs?limit=5');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.repo, FLEET);
  assert.equal(listed.body.workflow, 'adopt-release.yml');
  assert.equal(listed.body.runs[0].id, 9001);

  const spoke = await call(SPOKE_ADMIN, 'GET', '/api/hub/releases/adopt-runs');
  assert.equal(spoke.status, 403);

  await assert.rejects(
    () =>
      repos.workflowRuns({
        repo: FLEET,
        workflow: 'adopt-release.yml',
        actor: 'human:admin@example.test',
      }),
    (e) => e.status === 403 && /REPOS_WORKFLOW_ALLOWLIST/.test(e.message),
  );
});
