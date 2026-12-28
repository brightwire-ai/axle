import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EVIDENCE_MISSING_EVENT, EVIDENCE_RECORDED_EVENT } from '../src/run-evidence.js';
import {
  parseTenantPolicies,
  previewBranch,
  Runners,
  renderJob,
  validateRunnerInput,
  validateRunnerResultInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { SF_COUNTER_EVENTS } from '../src/sf-counters.js';
import { SF_EVIDENCE_STATUS_CONTEXT } from '../src/sf-evidence-status.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const DIGEST = 'b'.repeat(64);
const IMAGE = `registry.example/axle/runner@sha256:${DIGEST}`;
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: { spec: { containers: [{ name: 'runner', image: IMAGE }] } },
  },
};

const HUB_REPO = 'example-org/axle';
const TENANT_REPO = 'example-org/canary-content';
const TENANT_POLICIES = parseTenantPolicies({
  canary: [{ repo: TENANT_REPO, paths: ['wiki/**', 'site/**'], ops: ['write'] }],
});

const HEAD_SHA = '11223344556677889900aabbccddeeff00112233';
const HUB_PR = {
  url: `https://github.com/${HUB_REPO}/pull/42`,
  number: 42,
  branch: 'card/101-evidence',
  sha: HEAD_SHA,
};

const VALID_VERIFY = {
  outcomes: ['pass', 'not-run'],
  total: 2,
  passed: 1,
  failed: 0,
  notRun: 1,
  truncated: false,
  headSha: HEAD_SHA,
  pointers: {
    ciRunId: '98765',
    commitSha: HEAD_SHA,
    logObject: 'gs://example-hub-audit/runs/1/verify.json',
  },
};

const HUB_AGENT = { kind: 'hub-agent', persona: 'engineering', slug: 'hub' };
const TENANT_CALLER = { kind: 'tenant', slug: 'canary', persona: 'builder' };

function makeLlmKeys() {
  return {
    enabled: true,
    async mint({ runnerId }) {
      return {
        key: 'sk-test-runner-key',
        alias: `runner-${runnerId.slice(0, 8)}`,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      };
    },
    async spend() {
      return 0.12;
    },
    async revoke() {
      return true;
    },
  };
}

function makeHubInput({ verify = ['npm test', 'doc lint passes'], brief, kind = 'llm' } = {}) {
  const task =
    kind === 'edit'
      ? { kind: 'edit', ops: [{ op: 'write', path: 'docs/x.md', content: 'hello' }] }
      : {
          kind: 'llm',
          brief: brief || 'Implement evidence ledger support and verify all checks pass.',
          verify,
        };
  return validateRunnerInput(
    {
      repo: HUB_REPO,
      title: 'sf: evidence test run',
      body: 'From card 101.',
      reason: 'card 101',
      task,
    },
    { allowedRepos: [HUB_REPO], llmEnabled: true },
  );
}

function rig({
  softwareFactory = undefined,
  auditRecord = false,
  withReviewerClient = true,
  reviewerGithubOverride = null,
} = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  audit.objects = new FakeObjects();
  const kube = new FakeKube();
  const github = new FakeGitHubApp({ slug: 'axle-fleet' });
  const reviewerGithub = withReviewerClient
    ? reviewerGithubOverride || new FakeGitHubApp({ slug: 'axle-reviewer' })
    : null;
  const reviews = reviewerGithub
    ? {
        reviewerGithub,
        requestForRunner: async () => {},
      }
    : null;
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    reviews,
    llmKeys: makeLlmKeys(),
    jobTemplate: TEMPLATE,
    config: {
      namespace: 'runners',
      allowedRepos: [HUB_REPO],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantRepos: { canary: TENANT_REPO },
      tenantPolicies: TENANT_POLICIES,
      auditRecord,
      llm: { enabled: true, model: 'coder' },
      ...(softwareFactory !== undefined ? { softwareFactory } : {}),
    },
  });
  return { pool, audit, kube, github, reviewerGithub, reviews, runners };
}

async function createAndClaim(runners, input, caller, opts) {
  const rec = await runners.create(input, caller, opts);
  const principal = { kind: 'runner', runnerId: rec.id, slug: rec.slug };
  await runners.claim(rec.id, principal);
  return { rec, principal };
}

test('validateRunnerResultInput sanitizes valid verify and never returns 400 for malformed or oversized verify', () => {
  const valid = validateRunnerResultInput({
    status: 'succeeded',
    pr: HUB_PR,
    verify: {
      ...VALID_VERIFY,
      extraSecretField: `ghp_${'a'.repeat(36)}`,
      briefText: 'must be stripped',
    },
  });
  assert.deepEqual(valid.verify, VALID_VERIFY);
  assert.equal(JSON.stringify(valid.verify).includes('ghp_'), false);
  assert.equal(JSON.stringify(valid.verify).includes('must be stripped'), false);

  const circular = {};
  circular.self = circular;
  const throwingBody = {
    status: 'succeeded',
    pr: HUB_PR,
    get verify() {
      throw new Error('getter boom');
    },
  };
  const oversized = {
    outcomes: ['pass'],
    total: 1,
    passed: 1,
    failed: 0,
    notRun: 0,
    truncated: false,
    padding: 'x'.repeat(5000),
  };

  for (const bad of [
    'not-an-object',
    123,
    [],
    { outcomes: ['invalid-outcome'], total: 1, passed: 0, failed: 0, notRun: 0, truncated: false },
    { outcomes: ['pass'], total: 99, passed: 1, failed: 0, notRun: 0, truncated: false },
    {
      ...VALID_VERIFY,
      pointers: { logObject: `https://user:pass@example.com/secret` },
    },
    oversized,
    circular,
  ]) {
    const parsed = validateRunnerResultInput({ status: 'succeeded', pr: HUB_PR, verify: bad });
    assert.equal(parsed.verify, null);
  }
  assert.equal(validateRunnerResultInput(throwingBody).verify, null);
  assert.equal(validateRunnerResultInput({ status: 'failed', error: 'err' }).verify, null);
});

test('flags off keep result, audit events, and commit statuses completely identical to today', async () => {
  for (const sf of [
    undefined,
    { enabled: false, evidenceLog: false },
    { enabled: true, evidenceLog: false },
    { enabled: false, evidenceLog: true },
  ]) {
    const { audit, github, reviewerGithub, runners } = rig({ softwareFactory: sf });
    const { rec, principal } = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
    const done = await runners.complete(
      rec.id,
      validateRunnerResultInput({
        status: 'succeeded',
        pr: { ...HUB_PR, branch: rec.branch },
        verify: VALID_VERIFY,
      }),
      principal,
    );
    assert.equal(done.status, 'succeeded');
    assert.equal(
      'verify' in done.result,
      false,
      'result.verify must not be set when flags are off',
    );
    assert.equal(
      audit.events.some(
        (e) => e.event === EVIDENCE_RECORDED_EVENT || e.event === EVIDENCE_MISSING_EVENT,
      ),
      false,
      'no evidence audit events when flags are off',
    );
    assert.equal(reviewerGithub.statuses, undefined, 'no sf/evidence status when flags are off');
    assert.equal(github.statuses, undefined, 'fleet github app never posts status');
  }
});

test('flags on with valid verify stores result.verify, appends runner.evidence-recorded, folds into ?run=, and posts sf/evidence as success', async () => {
  const { audit, github, reviewerGithub, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
    auditRecord: true,
  });
  const { rec, principal } = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { ...HUB_PR, branch: rec.branch },
      verify: { ...VALID_VERIFY, commandText: 'MUST-NOT-PERSIST' },
    }),
    principal,
  );

  assert.deepEqual(done.result.verify, VALID_VERIFY);
  assert.equal(JSON.stringify(done.result).includes('MUST-NOT-PERSIST'), false);

  const recorded = audit.events.filter((e) => e.event === EVIDENCE_RECORDED_EVENT);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].slug, 'hub');
  assert.equal(recorded[0].subject, rec.id);
  assert.equal(recorded[0].data.runId, rec.task.runId);
  assert.equal(recorded[0].data.runnerId, rec.id);
  assert.equal(recorded[0].data.headSha, HEAD_SHA);
  assert.deepEqual(recorded[0].data.outcomes, ['pass', 'not-run']);
  assert.equal(audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT).length, 0);

  // Assembled run record (`GET /api/runners/report?run=<id>`) folds verify from the audit event.
  const runRecord = await runners.auditRecord({ runId: rec.task.runId });
  assert.deepEqual(runRecord.verify, VALID_VERIFY);

  // Reviewer client (same client as axle/independent-review) posts sf/evidence with state 'success'.
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.deepEqual(reviewerGithub.statuses[0], {
    repo: HUB_REPO,
    sha: HEAD_SHA,
    state: 'success',
    context: SF_EVIDENCE_STATUS_CONTEXT,
    description: 'evidence 1 of 2 lines',
  });
  assert.equal(github.statuses, undefined, 'fleet github client is not used for sf/evidence');

  const metrics = await runners.metrics({ slug: 'hub' });
  assert.equal(metrics.evidenceRecorded, 1);
  assert.equal(metrics.evidenceMissing, 0);
});

test('flags on with failing verify lines still posts sf/evidence as state success and handles failed runs without PR', async () => {
  const { audit, reviewerGithub, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
  });
  const failingVerify = {
    outcomes: ['pass', 'fail'],
    total: 2,
    passed: 1,
    failed: 1,
    notRun: 0,
    truncated: false,
    headSha: HEAD_SHA,
  };

  // Failed run that still kept a checkpoint PR -> records evidence and posts sf/evidence as 'success'.
  const r1 = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
  const done1 = await runners.complete(
    r1.rec.id,
    validateRunnerResultInput({
      status: 'failed',
      error: 'verify failed',
      pr: { ...HUB_PR, branch: r1.rec.branch },
      verify: failingVerify,
    }),
    r1.principal,
  );
  assert.deepEqual(done1.result.verify, failingVerify);
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.equal(reviewerGithub.statuses[0].state, 'success');
  assert.equal(reviewerGithub.statuses[0].context, 'sf/evidence');
  assert.equal(reviewerGithub.statuses[0].description, 'evidence 1 of 2 lines (1 failed)');

  // Failed run with no PR/push and valid verify -> records evidence, no commit status.
  const r2 = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
  const done2 = await runners.complete(
    r2.rec.id,
    validateRunnerResultInput({
      status: 'failed',
      error: 'verify failed before push',
      verify: failingVerify,
    }),
    r2.principal,
  );
  assert.deepEqual(done2.result.verify, failingVerify);
  assert.equal(audit.events.filter((e) => e.event === EVIDENCE_RECORDED_EVENT).length, 2);
  assert.equal(reviewerGithub.statuses.length, 1, 'no status posted without a PR');

  // Failed run with no PR/push and no verify -> no evidence-missing event, no status.
  const r3 = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
  await runners.complete(
    r3.rec.id,
    validateRunnerResultInput({ status: 'failed', error: 'coder crashed early' }),
    r3.principal,
  );
  assert.equal(audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT).length, 0);
  assert.equal(reviewerGithub.statuses.length, 1);
});

test('flags on with missing or malformed verify appends runner.evidence-missing when task had VERIFY lines and posts report-only status', async () => {
  const { audit, reviewerGithub, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
  });

  // 1. Task with task.verify lines and missing verify -> evidence-missing + sf/evidence report-only.
  const r1 = await createAndClaim(
    runners,
    makeHubInput({ verify: ['npm test', 'lint'] }),
    HUB_AGENT,
  );
  const done1 = await runners.complete(
    r1.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { ...HUB_PR, branch: r1.rec.branch },
    }),
    r1.principal,
  );
  assert.equal('verify' in done1.result, false);
  const missing1 = audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT);
  assert.equal(missing1.length, 1);
  assert.equal(missing1[0].data.runnerId, r1.rec.id);
  assert.equal(missing1[0].data.headSha, HEAD_SHA);
  assert.equal(missing1[0].data.expectedLines, 2);
  assert.equal(reviewerGithub.statuses.length, 1);
  assert.deepEqual(reviewerGithub.statuses[0], {
    repo: HUB_REPO,
    sha: HEAD_SHA,
    state: 'success',
    context: 'sf/evidence',
    description: 'report-only: no evidence',
  });

  // 2. Task with ## VERIFY in brief and malformed verify -> no 400, evidence-missing appended.
  const r2 = await createAndClaim(
    runners,
    makeHubInput({
      verify: [],
      brief: 'Fix the handler.\n\n## VERIFY\n- npm test\n',
    }),
    HUB_AGENT,
  );
  await runners.complete(
    r2.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        ...HUB_PR,
        number: 43,
        url: `https://github.com/${HUB_REPO}/pull/43`,
        branch: r2.rec.branch,
      },
      verify: { outcomes: ['not-a-valid-outcome'] },
    }),
    r2.principal,
  );
  assert.equal(audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT).length, 2);
  assert.equal(reviewerGithub.statuses.length, 2);
  assert.equal(reviewerGithub.statuses[1].state, 'success');
  assert.equal(reviewerGithub.statuses[1].description, 'report-only: no evidence');

  // 3. Task with NO VERIFY lines (edit task) -> no evidence-missing, still posts sf/evidence on PR.
  const r3 = await createAndClaim(runners, makeHubInput({ kind: 'edit' }), HUB_AGENT);
  await runners.complete(
    r3.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        ...HUB_PR,
        number: 44,
        url: `https://github.com/${HUB_REPO}/pull/44`,
        branch: r3.rec.branch,
      },
    }),
    r3.principal,
  );
  assert.equal(audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT).length, 2);
  assert.equal(reviewerGithub.statuses.length, 3);
  assert.equal(reviewerGithub.statuses[2].state, 'success');
  assert.equal(reviewerGithub.statuses[2].description, 'report-only: no evidence');

  const metrics = await runners.metrics({ slug: 'hub' });
  assert.equal(metrics.evidenceRecorded, 0);
  assert.equal(metrics.evidenceMissing, 2);
});

test('flags on supports tenant coding runs, preview pushes, and tenant-scoped SF_COUNTER_EVENTS metrics', async () => {
  const { audit, reviewerGithub, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
  });

  // Tenant coding run with PR and valid verify.
  const tenantInput = validateTenantRunnerInput(
    {
      title: 'wiki: update guide',
      body: 'Update tenant wiki.',
      reason: 'card 201',
      owns: ['wiki/**'],
      task: {
        kind: 'llm',
        brief: 'Update wiki/index.md with the latest release notes and verify.',
        verify: ['wiki builds cleanly'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const t1 = await createAndClaim(runners, tenantInput, TENANT_CALLER, { slug: 'canary' });
  await runners.complete(
    t1.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        url: `https://github.com/${TENANT_REPO}/pull/7`,
        number: 7,
        branch: t1.rec.branch,
        sha: HEAD_SHA,
      },
      verify: {
        outcomes: ['pass'],
        total: 1,
        passed: 1,
        failed: 0,
        notRun: 0,
        truncated: false,
      },
    }),
    t1.principal,
  );

  // Tenant preview push with VERIFY lines and missing verify -> evidence-missing, no PR status.
  const previewInput = validateTenantRunnerInput(
    {
      title: 'site: preview update',
      body: 'Push preview.',
      reason: 'card 202',
      pullRequest: false,
      branch: previewBranch('canary'),
      owns: ['site/**'],
      task: {
        kind: 'llm',
        brief: 'Update site/index.html and verify preview build.',
        verify: ['preview renders'],
      },
    },
    { slug: 'canary', tenantPolicies: TENANT_POLICIES, llmEnabled: true },
  );
  const t2 = await createAndClaim(runners, previewInput, TENANT_CALLER, { slug: 'canary' });
  await runners.complete(
    t2.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      push: { sha: HEAD_SHA, ref: previewBranch('canary') },
    }),
    t2.principal,
  );

  assert.equal(reviewerGithub.statuses.length, 1);
  assert.equal(reviewerGithub.statuses[0].repo, TENANT_REPO);
  assert.equal(reviewerGithub.statuses[0].state, 'success');
  assert.equal(reviewerGithub.statuses[0].description, 'evidence 1 of 1 lines');

  const canaryMetrics = await runners.metrics({ slug: 'canary' });
  assert.equal(canaryMetrics.evidenceRecorded, 1);
  assert.equal(canaryMetrics.evidenceMissing, 1);
  for (const key of Object.keys(SF_COUNTER_EVENTS)) {
    assert.equal(typeof canaryMetrics[key], 'number');
  }

  const otherMetrics = await runners.metrics({ slug: 'other' });
  assert.equal(otherMetrics.evidenceRecorded, 0);
  assert.equal(otherMetrics.evidenceMissing, 0);

  const allMetrics = await runners.metrics();
  assert.equal(allMetrics.evidenceRecorded, 1);
  assert.equal(allMetrics.evidenceMissing, 1);
  assert.equal(
    audit.events.filter((e) => e.slug === 'canary' && e.event === EVIDENCE_MISSING_EVENT).length,
    1,
  );
});

test('sf/evidence resolves PR head sha from github when omitted and never fails complete() on status post error', async () => {
  const failingReviewer = new FakeGitHubApp({ slug: 'axle-reviewer' });
  const calls = [];
  failingReviewer.createCommitStatus = async (repo, sha, payload) => {
    calls.push({ repo, sha, payload });
    throw new Error('GitHub 500');
  };
  const { github, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
    reviewerGithubOverride: failingReviewer,
  });
  github.pulls = {
    [`${HUB_REPO}#55`]: { headSha: HEAD_SHA },
  };
  const { rec, principal } = await createAndClaim(runners, makeHubInput(), HUB_AGENT);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { url: `https://github.com/${HUB_REPO}/pull/55`, number: 55, branch: rec.branch },
    }),
    principal,
  );
  assert.equal(done.status, 'succeeded');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sha, HEAD_SHA);
  assert.equal(calls[0].payload.state, 'success');
  assert.equal(calls[0].payload.context, 'sf/evidence');
  assert.equal(calls[0].payload.description, 'report-only: no evidence');
});

test('validateRunnerResultInput preserves invalid vs missing reason through complete() without serializing verifyInvalid into result', async () => {
  const { audit, runners } = rig({
    softwareFactory: { enabled: true, evidenceLog: true },
  });

  // 1. Malformed body.verify -> verifyInvalid: true on parsed input, reason: 'invalid' on audit event, never in result.
  const badParsed = validateRunnerResultInput({
    status: 'succeeded',
    pr: HUB_PR,
    verify: { outcomes: ['not-a-valid-outcome'] },
  });
  assert.equal(badParsed.verify, null);
  assert.equal(badParsed.verifyInvalid, true);

  const rInvalid = await createAndClaim(
    runners,
    makeHubInput({ verify: ['npm test', 'lint'] }),
    HUB_AGENT,
  );
  const doneInvalid = await runners.complete(
    rInvalid.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: { ...HUB_PR, branch: rInvalid.rec.branch },
      verify: { outcomes: ['not-a-valid-outcome'] },
    }),
    rInvalid.principal,
  );
  assert.equal('verify' in doneInvalid.result, false);
  assert.equal('verifyInvalid' in doneInvalid.result, false);

  // 2. Omitted body.verify -> verifyInvalid omitted, reason: 'missing'.
  const missingParsed = validateRunnerResultInput({
    status: 'succeeded',
    pr: HUB_PR,
  });
  assert.equal(missingParsed.verify, null);
  assert.equal('verifyInvalid' in missingParsed, false);

  const rMissing = await createAndClaim(runners, makeHubInput({ verify: ['npm test'] }), HUB_AGENT);
  const doneMissing = await runners.complete(
    rMissing.rec.id,
    validateRunnerResultInput({
      status: 'succeeded',
      pr: {
        ...HUB_PR,
        number: 45,
        url: `https://github.com/${HUB_REPO}/pull/45`,
        branch: rMissing.rec.branch,
      },
    }),
    rMissing.principal,
  );
  assert.equal('verifyInvalid' in doneMissing.result, false);

  // 3. Explicit null body.verify -> treated as missing (not invalid).
  const nullParsed = validateRunnerResultInput({
    status: 'succeeded',
    pr: HUB_PR,
    verify: null,
  });
  assert.equal(nullParsed.verify, null);
  assert.equal('verifyInvalid' in nullParsed, false);

  const events = audit.events.filter((e) => e.event === EVIDENCE_MISSING_EVENT);
  assert.equal(events.length, 2);
  assert.equal(events[0].data.runnerId, rInvalid.rec.id);
  assert.equal(events[0].data.reason, 'invalid');
  assert.equal(events[1].data.runnerId, rMissing.rec.id);
  assert.equal(events[1].data.reason, 'missing');
});

test('SF Phase 3 (S301): runner Job env omits SF_PLAYBOOKS when off and sets true when enabled', async () => {
  const envMap = (manifest) =>
    Object.fromEntries(manifest.spec.template.spec.containers[0].env.map((e) => [e.name, e.value]));

  // Direct renderJob check: default/false omits SF_PLAYBOOKS; true sets 'true'.
  const baseArgs = {
    id: '11111111-2222-3333-4444-555555555555',
    namespace: 'runners',
    requester: 'hub-agent:engineering',
    repo: HUB_REPO,
    controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
    bootstrapToken: 'axr_testtoken',
    timeoutSeconds: 1800,
  };
  assert.equal('SF_PLAYBOOKS' in envMap(renderJob(TEMPLATE, baseArgs)), false);
  assert.equal(
    'SF_PLAYBOOKS' in envMap(renderJob(TEMPLATE, { ...baseArgs, playbooks: false })),
    false,
  );
  assert.equal(envMap(renderJob(TEMPLATE, { ...baseArgs, playbooks: true })).SF_PLAYBOOKS, 'true');

  // End-to-end through Runners.create(): off when unset, when enabled=false, or when playbooks=false.
  for (const sf of [
    undefined,
    { enabled: false, playbooks: true },
    { enabled: true, playbooks: false },
  ]) {
    const { runners, kube } = rig({ softwareFactory: sf });
    await runners.create(makeHubInput(), HUB_AGENT);
    assert.equal(kube.jobs.length, 1);
    assert.equal('SF_PLAYBOOKS' in envMap(kube.jobs[0].manifest), false);
  }

  // Enabled when both softwareFactory.enabled and softwareFactory.playbooks are true.
  const { runners, kube } = rig({
    softwareFactory: { enabled: true, playbooks: true },
  });
  await runners.create(makeHubInput(), HUB_AGENT);
  assert.equal(kube.jobs.length, 1);
  assert.equal(envMap(kube.jobs[0].manifest).SF_PLAYBOOKS, 'true');
});
