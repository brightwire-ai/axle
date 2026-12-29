// Coding runners (PRD 9.3): validation, Job manifest rendering from the
// template, bootstrap token lifecycle (create -> claim -> result), repo-scoped
// GitHub token request, audit events, review hand-off, timeout sweep.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createAuthenticator, sha256Hex } from '../src/auth.js';
import { classifyTenantFiles } from '../src/automerge.js';
import { hubPolicyEntry } from '../src/hub-policy-defaults.js';
import { parseMergeClassesPolicy } from '../src/mergeclasses.js';
import { RunnerReporter } from '../src/reporting.js';
import {
  assertOwnsInsidePolicy,
  assertPullRequestBrief,
  enforceRepoPolicy,
  globNamesWorkflow,
  isPlaceholderContent,
  labelValue,
  ownsOutsidePolicy,
  parseRepoPolicies,
  Runners,
  remainingRunSeconds,
  renderJob,
  reviewForcedForWorkflow,
  runnerGithubPermissions,
  SILENCE_MARKS_SECONDS,
  silenceCheckDue,
  TASK_OPS,
  validateRunnerInput,
  validateRunnerResultInput,
  validateTask,
} from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, MemPool } from './fakes.js';

const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: { labels: { 'app.kubernetes.io/name': 'axle-runner' } },
  spec: {
    backoffLimit: 0,
    ttlSecondsAfterFinished: 3600,
    template: {
      metadata: { labels: { 'app.kubernetes.io/name': 'axle-runner' } },
      spec: {
        serviceAccountName: 'runner',
        automountServiceAccountToken: false,
        restartPolicy: 'Never',
        securityContext: { runAsNonRoot: true, runAsUser: 1000 },
        containers: [
          {
            name: 'runner',
            image: 'ghcr.io/brightwire-ai/axle-runner:1.2.3',
            env: [
              { name: 'GIT_TERMINAL_PROMPT', value: '0' },
              { name: 'RUNNER_REPO', value: 'stale' },
            ],
            securityContext: { allowPrivilegeEscalation: false },
          },
          { name: 'sidecar', image: 'ghcr.io/brightwire-ai/axle-runner-sidecar:1.2.3' },
        ],
      },
    },
  },
};

const CFG = {
  namespace: 'runners',
  allowedRepos: ['your-org/fleet-repo'],
  timeoutSeconds: 1800,
  bootstrapTtlSeconds: 900,
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
  hubSlug: 'hub',
};
const agent = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'deployment',
  scopes: ['runners:create', 'runners:read'],
};
const INPUT = {
  repo: 'your-org/fleet-repo',
  title: 'docs: note the runner flow',
  body: 'why',
  reason: 'document phase 6',
  ticket: 'AX-42',
  task: {
    kind: 'edit',
    ops: [{ op: 'append-line', path: 'docs/runbook.md', line: '- runners exist' }],
  },
};

function build(opts = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  const kube = new FakeKube();
  const github = new FakeGitHubApp();
  const reviews = {
    requested: [],
    async requestForRunner(r) {
      this.requested.push(r);
      return { id: 'rv' };
    },
  };
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    config: CFG,
    reviews,
    jobTemplate: TEMPLATE,
    ...opts,
  });
  return { pool, audit, kube, github, reviews, runners };
}

test('claim author is the deployment identity, not a fixed vendor', async () => {
  const author = {
    name: 'axle-runner[bot]',
    email: '1000+axle-runner[bot]@users.noreply.github.com',
  };
  const { kube, runners } = build({ config: { ...CFG, author } });
  const input = validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos });
  const rec = await runners.create(input, agent);
  const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  const auth = createAuthenticator({
    hubToken: 'H'.repeat(40),
    lookupTenantToken: async () => null,
    lookupRunnerToken: (h) => runners.lookupBootstrap(h),
  });
  const principal = await auth.authenticate({ headers: { authorization: `Bearer ${boot}` } });
  const claimed = await runners.claim(rec.id, principal);
  assert.deepEqual(claimed.author, author);
});

test('validateRunnerInput: allowlist, refs, task ops and path hygiene', () => {
  const o = { allowedRepos: ['your-org/fleet-repo'] };
  const ok = validateRunnerInput(INPUT, o);
  assert.equal(ok.base, 'main');
  assert.equal(ok.branch, null);
  assert.equal(ok.review, true);
  assert.deepEqual(ok.task.ops[0], {
    op: 'append-line',
    path: 'docs/runbook.md',
    line: '- runners exist',
  });
  assert.throws(
    () => validateRunnerInput({ ...INPUT, repo: 'evil/repo' }, o),
    (e) => e.status === 403,
  );
  assert.throws(
    () => validateRunnerInput({ ...INPUT, repo: 'not a repo' }, o),
    (e) => e.status === 400,
  );
  assert.throws(() => validateRunnerInput({ ...INPUT, title: 'no' }, o), /title/);
  assert.throws(() => validateRunnerInput({ ...INPUT, base: 'main;rm -rf' }, o), /base/);
  assert.throws(() => validateRunnerInput({ ...INPUT, branch: 'main' }, o), /branch/);
  assert.throws(() => validateRunnerInput({ ...INPUT, review: 'yes' }, o), /review/);
  assert.throws(
    () => validateRunnerInput({ ...INPUT, task: { kind: 'shell', ops: [] } }, o),
    /task.kind/,
  );
  assert.throws(
    () => validateRunnerInput({ ...INPUT, task: { kind: 'llm', ops: [] } }, o),
    /brief, not ops/,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        { ...INPUT, budget_usd: 1, task: { kind: 'llm', brief: 'x'.repeat(40) } },
        o,
      ),
    /RUNNER_LLM_ENABLED/,
    'llm is a feature flag, off by default',
  );
  const draftOpts = { allowedRepos: ['brightwire-ai/axle'], llmEnabled: true, repoPolicies: {} };
  const draftBody = {
    repo: 'brightwire-ai/axle',
    title: 'fix draft pass-through',
    reason: 'task.draft must survive onto the claim',
    body: 'Source: brightwire-ai/axle:services/control-api/src/runners.js\n',
    budget_usd: 2,
    task: { kind: 'llm', brief: 'x'.repeat(40), draft: true },
  };
  const kept = validateRunnerInput(draftBody, draftOpts);
  assert.equal(kept.task.draft, true);
  assert.equal(Boolean(kept.task.draft), true, 'claim reads Boolean(task.draft)');
  assert.equal(
    validateTask({
      kind: 'edit',
      ops: [{ op: 'replace', path: 'a.txt', find: 'a', replace: 'b' }],
      draft: true,
    }).draft,
    true,
  );
  const policy = {
    'brightwire-ai/axle': { paths: ['services/control-api/**'], ops: ['write'], draft: true },
  };
  assert.equal(
    enforceRepoPolicy(
      'brightwire-ai/axle',
      validateTask({ kind: 'llm', brief: 'x'.repeat(40) }),
      policy,
    ).draft,
    true,
    'existing enforceRepoPolicy forces draft when the brief omits it',
  );
  assert.equal(
    enforceRepoPolicy(
      'brightwire-ai/axle',
      validateTask({ kind: 'llm', brief: 'x'.repeat(40), draft: false }),
      policy,
    ).draft,
    true,
    'existing enforceRepoPolicy still forces draft',
  );
  assert.throws(
    () => validateTask({ kind: 'llm', brief: 'x'.repeat(40), draft: 'yes' }),
    (e) => e.status === 400,
  );
  assert.throws(
    () => validateRunnerInput({ ...INPUT, task: { kind: 'edit', ops: [] } }, o),
    /1-20/,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        { ...INPUT, task: { kind: 'edit', ops: [{ op: 'write', path: '../x', content: 'a' }] } },
        o,
      ),
    /\.\./,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          task: { kind: 'edit', ops: [{ op: 'write', path: '/etc/passwd', content: 'a' }] },
        },
        o,
      ),
    /relative/,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        { ...INPUT, task: { kind: 'edit', ops: [{ op: 'exec', path: 'x', content: 'a' }] } },
        o,
      ),
    /op must be one of/,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          task: { kind: 'edit', ops: [{ op: 'replace', path: 'x', find: '', replace: 'a' }] },
        },
        o,
      ),
    /non-empty find/,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          task: { kind: 'edit', ops: [{ op: 'write', path: 'x', content: 'a'.repeat(65 * 1024) }] },
        },
        o,
      ),
    /64 KiB/,
  );
  const rep = validateRunnerInput(
    {
      ...INPUT,
      branch: 'feat/x',
      task: {
        kind: 'edit',
        ops: [{ op: 'replace', path: 'versions.yaml', find: '1.0', replace: '1.1', all: true }],
      },
    },
    o,
  );
  assert.deepEqual(rep.task.ops[0], {
    op: 'replace',
    path: 'versions.yaml',
    find: '1.0',
    replace: '1.1',
    all: true,
  });
  assert.throws(() => validateRunnerResultInput({ status: 'succeeded' }), /needs pr/);
  assert.throws(
    () =>
      validateRunnerResultInput({
        status: 'succeeded',
        pr: { url: 'https://evil.example/pull/1', number: 1 },
      }),
    /github.com/,
  );
  assert.equal(validateRunnerResultInput({ status: 'failed', error: 'no changes' }).pr, null);
  assert.equal(labelValue('hub-agent:deployment'), 'hub-agent_deployment');
  assert.equal(labelValue(':::'), 'unknown');
});

test('hub-card-report.v1 (HAK-PM PM2): the result post carries the run report, capped at 8 KiB, stored redacted, and passed to the card reporter', async () => {
  const pr = {
    url: 'https://github.com/your-org/fleet-repo/pull/9',
    number: 9,
    branch: 'runner/01234567',
    sha: 'abcdef1',
  };
  const report =
    '### Learned\n- a token in the log: ghp_EXAMPLE0000000000000000000000000000\nRESULT: PASS';
  const withReport = validateRunnerResultInput({ status: 'succeeded', pr, report });
  assert.equal(withReport.report, report);
  assert.equal(
    'report' in validateRunnerResultInput({ status: 'succeeded', pr, report: '' }),
    false,
    'an empty report is not stored',
  );
  assert.equal(
    'report' in validateRunnerResultInput({ status: 'succeeded', pr, report: null }),
    false,
  );
  assert.throws(
    () => validateRunnerResultInput({ status: 'succeeded', pr, report: 'x'.repeat(8 * 1024 + 1) }),
    /report exceeds 8 KiB/,
  );
  assert.equal(
    validateRunnerResultInput({ status: 'succeeded', pr, report: 'é'.repeat(4 * 1024) }).report
      .length,
    4 * 1024,
    'the cap is UTF-8 bytes, not characters',
  );

  const fired = [];
  const reporter = { fire: (runner, state, extra) => fired.push({ runner, state, extra }) };
  const { runners } = build({ reporter });
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({ status: 'succeeded', pr: { ...pr, branch: rec.branch }, report }),
    principal,
  );
  assert.equal(done.status, 'succeeded');
  assert.equal(
    done.result.report,
    '### Learned\n- a token in the log: [REDACTED]\nRESULT: PASS',
    'the stored result.report is redacted',
  );
  assert.equal(
    fired.at(-1).extra.report,
    report,
    'the reporter gets the report for the succeeded card comment',
  );
  const noReportFires = [];
  const { runners: r2 } = build({
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    reporter: { fire: (runner, state, extra) => noReportFires.push({ state, extra }) },
  });
  const rec2 = await r2.create(
    validateRunnerInput({ ...INPUT, ticket: 'AX-43' }, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const p2 = { kind: 'runner', runnerId: rec2.id, slug: 'hub' };
  await r2.claim(rec2.id, p2);
  await r2.complete(
    rec2.id,
    validateRunnerResultInput({ status: 'succeeded', pr: { ...pr, branch: rec2.branch } }),
    p2,
  );
  const succeededFire = noReportFires.find((x) => x.state === 'succeeded');
  assert.ok(succeededFire, 'the succeeded report fires');
  assert.equal(
    'report' in succeededFire.extra,
    false,
    'a result without a report wakes the reporter exactly as today',
  );
});

test('destructive-write guard: placeholder write content is refused up front; allowShrink passes through to the claim task', () => {
  const o = { allowedRepos: ['your-org/fleet-repo'] };
  const edit = (op) => ({ ...INPUT, task: { kind: 'edit', ops: [op] } });
  for (const content of [
    'PLACEHOLDER',
    'placeholder\n',
    '# TODO',
    'TODO: fill in',
    '<!-- placeholder -->',
    'TBD.',
  ]) {
    assert.throws(
      () =>
        validateRunnerInput(
          edit({ op: 'write', path: 'charts/axle-spoke/values.yaml', content }),
          o,
        ),
      (e) => e.status === 400 && /is a placeholder.*allowShrink: true/.test(e.message),
      JSON.stringify(content),
    );
  }
  assert.equal(
    isPlaceholderContent(''),
    false,
    'blank content is left to the runner (a new .gitkeep is legal)',
  );
  assert.equal(isPlaceholderContent('TODO list\n- a\n- b\n'), false);
  assert.deepEqual(
    validateRunnerInput(edit({ op: 'write', path: 'keep/.gitkeep', content: '' }), o).task.ops[0],
    { op: 'write', path: 'keep/.gitkeep', content: '' },
  );
  assert.deepEqual(
    validateRunnerInput(edit({ op: 'write', path: 'x.md', content: 'TODO', allowShrink: true }), o)
      .task.ops[0],
    { op: 'write', path: 'x.md', content: 'TODO', allowShrink: true },
  );
  assert.equal(
    'allowShrink' in
      validateRunnerInput(
        edit({ op: 'write', path: 'x.md', content: 'real', allowShrink: false }),
        o,
      ).task.ops[0],
    false,
  );
  assert.throws(
    () =>
      validateRunnerInput(
        edit({ op: 'write', path: 'x.md', content: 'real', allowShrink: 'yes' }),
        o,
      ),
    /allowShrink must be boolean/,
  );
  const brief = 'x'.repeat(40);
  assert.deepEqual(validateTask({ kind: 'llm', brief, allowShrink: true }), {
    kind: 'llm',
    brief,
    verify: [],
    allowShrink: true,
  });
  assert.deepEqual(validateTask({ kind: 'llm', brief, allowShrink: [' wiki/** '] }).allowShrink, [
    'wiki/**',
  ]);
  assert.equal('allowShrink' in validateTask({ kind: 'llm', brief, allowShrink: false }), false);
  assert.equal('allowShrink' in validateTask({ kind: 'llm', brief, allowShrink: [] }), false);
  assert.throws(
    () => validateTask({ kind: 'llm', brief, allowShrink: 'all' }),
    /task.allowShrink must be a boolean or a list/,
  );
  assert.throws(
    () => validateTask({ kind: 'llm', brief, allowShrink: ['../x'] }),
    /task.allowShrink glob must be relative/,
  );
});

test('renderJob sets name/namespace/labels and the runner env on every container without touching image or securityContext', () => {
  const id = '0123456789abcdef-uuid';
  const job = renderJob(TEMPLATE, {
    id,
    namespace: 'runners',
    requester: 'hub-agent:deployment',
    repo: 'your-org/fleet-repo',
    controlApiUrl: 'http://cp',
    bootstrapToken: 'axr_x_y',
    timeoutSeconds: 1800,
  });
  assert.equal(job.metadata.name, 'runner-01234567');
  assert.equal(job.metadata.namespace, 'runners');
  assert.equal(job.metadata.labels['axle.dev/component'], 'runner');
  assert.equal(job.metadata.labels['axle.dev/runner-id'], id);
  assert.equal(job.metadata.labels['axle.dev/requester'], 'hub-agent_deployment');
  assert.equal(
    job.metadata.labels['app.kubernetes.io/name'],
    'axle-runner',
    'template labels kept',
  );
  assert.equal(job.spec.template.metadata.labels['axle.dev/runner-id'], id);
  assert.equal(job.spec.activeDeadlineSeconds, 1800);
  assert.equal(job.spec.backoffLimit, 0);
  for (const c of job.spec.template.spec.containers) {
    const names = c.env.map((e) => e.name);
    for (const n of [
      'AXLE_CONTROL_API_URL',
      'RUNNER_JOB_ID',
      'RUNNER_BOOTSTRAP_TOKEN',
      'RUNNER_REPO',
    ])
      assert.ok(names.includes(n), `${c.name} has ${n}`);
    assert.equal(
      names.filter((n) => n === 'RUNNER_REPO').length,
      1,
      'stale template value replaced, not duplicated',
    );
    assert.equal(c.env.find((e) => e.name === 'RUNNER_REPO').value, 'your-org/fleet-repo');
    assert.equal(c.env.find((e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN').value, 'axr_x_y');
  }
  assert.equal(
    job.spec.template.spec.containers[0].image,
    TEMPLATE.spec.template.spec.containers[0].image,
  );
  assert.deepEqual(
    job.spec.template.spec.securityContext,
    TEMPLATE.spec.template.spec.securityContext,
  );
  assert.equal(job.spec.template.spec.serviceAccountName, 'runner');
  assert.deepEqual(job.spec.template.spec.containers[0].env[0], {
    name: 'GIT_TERMINAL_PROMPT',
    value: '0',
  });
  assert.equal(TEMPLATE.spec.template.spec.containers[0].env.length, 2, 'template untouched');
  assert.throws(
    () =>
      renderJob(
        { kind: 'Deployment' },
        {
          id,
          namespace: 'x',
          requester: 'r',
          repo: 'o/r',
          controlApiUrl: 'u',
          bootstrapToken: 't',
          timeoutSeconds: 1,
        },
      ),
    (e) => e.status === 503,
  );
});

test('create -> Job with bootstrap token; claim mints a repo-scoped GitHub token; result records the PR, audits and requests review', async () => {
  const { pool, audit, kube, github, reviews, runners } = build();
  assert.equal(runners.enabled, true);
  const input = validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos });
  const rec = await runners.create(input, agent);
  assert.equal(rec.status, 'queued');
  assert.equal(rec.slug, 'hub');
  assert.equal(rec.requester, 'hub-agent:deployment');
  assert.equal(rec.branch, `runner/${rec.id.slice(0, 8)}`);
  assert.equal(rec.jobName, `runner-${rec.id.slice(0, 8)}`);
  assert.equal(rec.bootstrapHash, undefined);
  assert.equal(rec.bootstrap_hash, undefined);
  assert.equal(kube.jobs.length, 1);
  const manifest = kube.jobs[0].manifest;
  assert.equal(kube.jobs[0].ns, 'runners');
  assert.equal(manifest.metadata.name, rec.jobName);
  const boot = manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  assert.match(boot, new RegExp(`^axr_${rec.id.slice(0, 8)}_[A-Za-z0-9_-]{43}$`));
  assert.equal(
    manifest.spec.template.spec.containers[0].env.find((e) => e.name === 'RUNNER_JOB_ID').value,
    rec.id,
  );
  assert.equal(
    manifest.spec.template.spec.containers[0].env.find((e) => e.name === 'AXLE_CONTROL_API_URL')
      .value,
    CFG.controlApiUrl,
  );
  assert.equal(pool.tables.runners[0].bootstrap_hash, sha256Hex(boot));
  const created = audit.events.find((e) => e.event === 'runner.created');
  assert.equal(created.actor, 'hub-agent:deployment');
  assert.equal(created.subject, rec.id);
  assert.deepEqual(
    { repo: created.data.repo, jobName: created.data.jobName, review: created.data.review },
    { repo: 'your-org/fleet-repo', jobName: rec.jobName, review: true },
  );
  assert.ok(!JSON.stringify(audit.events).includes(boot), 'bootstrap token never audited');

  // The authenticator resolves the bootstrap token to a runner principal.
  const auth = createAuthenticator({
    hubToken: 'H'.repeat(40),
    lookupTenantToken: async () => null,
    lookupRunnerToken: (h) => runners.lookupBootstrap(h),
  });
  const principal = await auth.authenticate({ headers: { authorization: `Bearer ${boot}` } });
  assert.deepEqual(principal, {
    kind: 'runner',
    slug: 'hub',
    runnerId: rec.id,
    role: '',
    persona: '',
    scopes: [],
  });

  await assert.rejects(
    runners.claim(rec.id, agent),
    (e) => e.status === 403,
    'only the runner principal claims',
  );
  await assert.rejects(
    runners.claim(rec.id, { kind: 'runner', runnerId: 'other' }),
    (e) => e.status === 403,
  );
  const claimed = await runners.claim(rec.id, principal);
  assert.deepEqual(github.scopedTokenBodies, [
    {
      repositories: ['fleet-repo'],
      permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
    },
  ]);
  assert.match(claimed.github.token, /^ghs_/);
  assert.ok(claimed.github.expiresAt);
  assert.equal(claimed.commitMessage, INPUT.title);
  assert.deepEqual(claimed.author, {
    name: 'axle-runner[bot]',
    email: 'axle-runner@noreply.invalid',
  });
  assert.deepEqual(claimed.task, input.task);
  assert.equal(claimed.controlApiUrl, CFG.controlApiUrl);
  assert.equal((await runners.get(rec.id)).status, 'running');
  await assert.rejects(
    runners.claim(rec.id, principal),
    (e) => e.status === 409,
    'claim is single-shot',
  );
  assert.ok(
    audit.events.some((e) => e.event === 'runner.claimed' && e.actor === `runner:${rec.id}`),
  );
  assert.ok(await runners.lookupBootstrap(sha256Hex(boot)), 'bootstrap stays valid while running');

  const refreshed = await runners.refreshGithubToken(rec.id, principal);
  assert.match(refreshed.token, /^ghs_/);
  assert.ok(refreshed.expiresAt);
  assert.equal(github.scopedTokenBodies.length, 2);
  assert.deepEqual(github.scopedTokenBodies[1], github.scopedTokenBodies[0]);
  const tokenRefreshed = audit.events.filter((e) => e.event === 'runner.github-token-refreshed');
  assert.equal(tokenRefreshed.length, 1);
  assert.equal(tokenRefreshed[0].data.githubTokenExpiresAt, refreshed.expiresAt);
  assert.ok(!JSON.stringify(tokenRefreshed[0]).includes(refreshed.token));
  await assert.rejects(runners.refreshGithubToken(rec.id, agent), (e) => e.status === 403);

  const result = validateRunnerResultInput({
    status: 'succeeded',
    pr: {
      url: 'https://github.com/your-org/fleet-repo/pull/7',
      number: 7,
      branch: rec.branch,
      sha: 'abcdef1',
    },
    log: 'ok',
  });
  const done = await runners.complete(rec.id, result, principal);
  assert.equal(done.status, 'succeeded');
  assert.deepEqual(done.pr, {
    url: 'https://github.com/your-org/fleet-repo/pull/7',
    number: 7,
    branch: rec.branch,
    sha: 'abcdef1',
  });
  assert.equal(done.result.log, 'ok');
  const ok = audit.events.find((e) => e.event === 'runner.succeeded');
  assert.equal(ok.actor, `runner:${rec.id}`);
  assert.deepEqual(ok.data.pr, { url: 'https://github.com/your-org/fleet-repo/pull/7', number: 7 });
  assert.equal(ok.data.requester, 'hub-agent:deployment');
  assert.equal(ok.data.jobName, rec.jobName);
  assert.equal(
    await runners.lookupBootstrap(sha256Hex(boot)),
    null,
    'bootstrap invalidated on completion',
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(reviews.requested.length, 1);
  assert.equal(reviews.requested[0].id, rec.id);
  assert.equal(reviews.requested[0].pr.number, 7);
  await assert.rejects(runners.complete(rec.id, result, principal), (e) => e.status === 409);
  assert.equal((await runners.list({ slug: 'hub' })).length, 1);
  assert.equal((await runners.list({ status: 'queued' })).length, 0);
});

test('review=false or a failed result never requests a review; failed result carries the error', async () => {
  const { audit, kube, reviews, runners } = build();
  const rec = await runners.create(
    validateRunnerInput({ ...INPUT, review: false }, { allowedRepos: CFG.allowedRepos }),
    { kind: 'hub' },
  );
  assert.equal(rec.slug, 'hub', 'hub-issued runners land on the hub tenant');
  assert.equal(rec.requester, 'hub');
  const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  void boot;
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({ status: 'failed', error: 'no changes produced' }),
    principal,
  );
  assert.equal(done.status, 'failed');
  assert.equal(done.result.error, 'no changes produced');
  assert.equal(
    audit.events.find((e) => e.event === 'runner.failed').data.error,
    'no changes produced',
  );
  await new Promise((r) => setImmediate(r));
  assert.equal(reviews.requested.length, 0);
});

test('Job creation failure marks the runner failed and answers 502; disabled runners answer 503', async () => {
  const { audit, kube, runners } = build();
  kube.failJobWith = Object.assign(new Error('forbidden'), { status: 403 });
  await assert.rejects(
    runners.create(validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }), agent),
    (e) => e.status === 502 && /not permitted/.test(e.message),
  );
  const list = await runners.list();
  assert.equal(list[0].status, 'failed');
  assert.equal(list[0].result.error, 'job creation failed');
  assert.ok(audit.events.some((e) => e.event === 'runner.failed' && e.actor === 'control-api'));
  const off = new Runners({ pool: new MemPool(), kube: null, audit, github: null, config: CFG });
  assert.equal(off.enabled, false);
  await assert.rejects(
    off.create(validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }), agent),
    (e) => e.status === 503,
  );
  const noGh = new Runners({
    pool: new MemPool(),
    kube: new FakeKube(),
    audit,
    github: null,
    config: CFG,
    jobTemplate: TEMPLATE,
  });
  await assert.rejects(
    noGh.create(validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }), agent),
    (e) => e.status === 503 && /GitHub/.test(e.message),
  );
});

test('sweep times out stale queued/running runners, audits and deletes the Job; bootstrap expires with the TTL', async () => {
  const { pool, audit, kube, runners } = build();
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  assert.equal(await runners.sweep(), 0);
  pool.now = Date.now() + 901 * 1000;
  assert.equal(
    await runners.lookupBootstrap(sha256Hex(boot)),
    null,
    'unclaimed bootstrap expires after RUNNER_BOOTSTRAP_TTL_SECONDS',
  );
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(await runners.sweep(), 1);
  const r = await runners.get(rec.id);
  assert.equal(r.status, 'timed-out');
  assert.deepEqual(r.result, { error: 'no result within timeout' });
  assert.deepEqual(kube.deletedJobs, [`runners/${rec.jobName}`]);
  assert.ok(
    audit.events.some(
      (e) =>
        e.event === 'runner.timed-out' && e.subject === rec.id && e.data.jobName === rec.jobName,
    ),
  );
  assert.equal(await runners.sweep(), 0);
});

test('RUNNER_REPO_POLICIES: the docs repo accepts write ops under wiki/** only; other repos are unaffected; parsing validates', () => {
  const policies = parseRepoPolicies(
    JSON.stringify({ 'example-org/axle-docs': { paths: ['wiki/**'], ops: ['write'] } }),
  );
  assert.deepEqual(policies, {
    'example-org/axle-docs': {
      paths: ['wiki/**'],
      ops: ['write'],
      principals: ['hub', 'hub-agent', 'tenant'],
      draft: false,
      requireSources: false,
    },
  });
  const o = {
    allowedRepos: ['your-org/fleet-repo', 'example-org/axle-docs'],
    repoPolicies: policies,
  };
  const ok = validateRunnerInput(
    {
      ...INPUT,
      repo: 'example-org/axle-docs',
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'wiki/cost-management.md', content: '# Cost management\n' }],
      },
    },
    o,
  );
  assert.equal(ok.task.ops[0].path, 'wiki/cost-management.md');
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          repo: 'example-org/axle-docs',
          task: {
            kind: 'edit',
            ops: [{ op: 'append-line', path: 'wiki/whats-new.md', line: 'x' }],
          },
        },
        o,
      ),
    (e) => e.status === 403 && /accepts only write/.test(e.message),
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          repo: 'example-org/axle-docs',
          task: {
            kind: 'edit',
            ops: [
              { op: 'write', path: 'wiki/a.md', content: 'a' },
              { op: 'write', path: '.github/workflows/publish.yml', content: 'b' },
            ],
          },
        },
        o,
      ),
    (e) => e.status === 403 && /wiki\/\*\* only/.test(e.message),
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...INPUT,
          repo: 'example-org/axle-docs',
          task: { kind: 'edit', ops: [{ op: 'write', path: 'README.md', content: 'a' }] },
        },
        o,
      ),
    (e) => e.status === 403,
  );
  assert.equal(
    validateRunnerInput(INPUT, o).repo,
    'your-org/fleet-repo',
    'no policy for the fleet: append-line on docs/ still fine',
  );
  assert.deepEqual(parseRepoPolicies(''), {});
  assert.deepEqual(parseRepoPolicies({ 'example-org/x': { paths: ['a/**'] } }), {
    'example-org/x': {
      paths: ['a/**'],
      ops: ['append-line', 'write', 'replace'],
      principals: ['hub', 'hub-agent', 'tenant'],
      draft: false,
      requireSources: false,
    },
  });
  assert.throws(
    () => parseRepoPolicies({ 'example-org/x': { paths: ['a/**'], principals: ['root'] } }),
    /principals/,
  );
  assert.throws(() => parseRepoPolicies('nope'), /JSON object/);
  assert.throws(() => parseRepoPolicies({ 'example-org/x': { ops: ['write'] } }), /path glob/);
  assert.equal(
    enforceRepoPolicy(
      'any/repo',
      { kind: 'edit', ops: [{ op: 'replace', path: 'x', find: 'a', replace: 'b' }] },
      {},
    ).ops.length,
    1,
  );
});

test('planning-PR policy: hub-agent personas write drafts under docs/plan|prd|status with cited sources; the hub token is unbound; the claim carries draft', async () => {
  const policies = parseRepoPolicies({
    'example-org/axle': {
      paths: ['docs/plan/**', 'docs/prd/**', 'docs/status/**'],
      ops: ['write'],
      principals: ['hub-agent'],
      draft: true,
      requireSources: true,
    },
  });
  assert.deepEqual(policies['example-org/axle'], {
    paths: ['docs/plan/**', 'docs/prd/**', 'docs/status/**'],
    ops: ['write'],
    principals: ['hub-agent'],
    draft: true,
    requireSources: true,
  });
  const o = {
    allowedRepos: ['example-org/axle'],
    repoPolicies: policies,
    principalKind: 'hub-agent',
  };
  const plan = {
    ...INPUT,
    repo: 'example-org/axle',
    body: 'Sources: example-org/site-platform:README.md, example-org/axle#12, ADR-006',
    task: {
      kind: 'edit',
      ops: [{ op: 'write', path: 'docs/plan/site-module-plan-hub.md', content: '# Plan\n' }],
    },
  };
  const ok = validateRunnerInput(plan, o);
  assert.equal(ok.task.draft, true, 'policy marks the task draft');
  assert.throws(
    () => validateRunnerInput({ ...plan, body: 'no citations at all' }, o),
    (e) => e.status === 400 && /cite its sources/.test(e.message),
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...plan,
          task: {
            kind: 'edit',
            ops: [{ op: 'write', path: 'services/control-api/src/auth.js', content: 'x' }],
          },
        },
        o,
      ),
    (e) => e.status === 403 && /docs\/plan\/\*\*/.test(e.message),
  );
  assert.throws(
    () =>
      validateRunnerInput(
        {
          ...plan,
          task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/status/x.md', line: 'x' }] },
        },
        o,
      ),
    (e) => e.status === 403 && /accepts only write/.test(e.message),
  );
  const hub = validateRunnerInput(
    {
      ...plan,
      body: 'no citations',
      task: {
        kind: 'edit',
        ops: [{ op: 'replace', path: 'charts/x/values.yaml', find: 'a', replace: 'b' }],
      },
    },
    { ...o, principalKind: 'hub' },
  );
  assert.equal(hub.task.draft, undefined, 'the hub token is not bound by a hub-agent policy');
  // Through the service: the claim hands `draft` to the runner and the result converts a ready PR to a draft.
  const { runners, github, audit } = build({
    config: { ...CFG, allowedRepos: ['example-org/axle'] },
  });
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.pullRequest = async (repo, number) => ({ number, draft: false, node_id: 'PR_kwDO' });
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  github.api = async (m, p, body) =>
    p === '/graphql'
      ? { data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } } }
      : { draft: false, node_id: 'PR_kwDO' };
  const { GitHubClient } = await import('../src/github.js');
  github.convertPullRequestToDraft = GitHubClient.prototype.convertPullRequestToDraft;
  const rec = await runners.create(ok, agent);
  const bootstrap = runners.pool.tables.runners[0].bootstrap_hash;
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  void bootstrap;
  const claimed = await runners.claim(rec.id, principal);
  assert.equal(claimed.draft, true);
  await runners.complete(
    rec.id,
    {
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/axle/pull/9', number: 9, branch: '', sha: '' },
      error: '',
      log: '',
    },
    principal,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    audit.events.some((e) => e.event === 'runner.pr-drafted' && e.data.pr.number === 9),
    'ready PR converted to draft and audited',
  );
});

// ---------------------------------------------------------------------------
// Card C60 (spoke project workflow): the tenant runner path widened. RUNNER_TENANT_REPOS is a
// per-tenant list of {repo, paths, ops} (the legacy {slug: "owner/repo"} shape still parses), a
// brief may carry card / budget_usd / timeout_seconds / tier / owns, a card brief lands on
// `card/<cardId>-<slug>` and reuses it, a branch bound to another card is refused, and an op
// outside owns ∩ policy paths is refused before a Job exists.
import { readFileSync } from 'node:fs';
import {
  assertDirectPreviewBrief,
  assertHubTopologyOwns,
  cardBranch,
  cardListName,
  HUMAN_REVIEW_LIST,
  ownsTouchingHubTopology,
  parseTenantPolicies,
  parseTenantRepos,
  previewBranch,
  RUNNER_TIERS,
  validateTenantRunnerInput,
} from '../src/runners.js';

const CONTENT = 'your-org/content-repo';
const SITE = 'your-org/site-repo';
const CARD = 'https://boards.example.test/cards/1869359967958467778';
const TBRIEF = {
  title: 'datasets: projects manifest',
  body: 'From card C50.',
  reason: 'card C50 dataset manifest',
  task: {
    kind: 'edit',
    ops: [{ op: 'write', path: 'datasets/projects/manifest.json', content: '{}' }],
  },
};
const POLICIES_JSON = JSON.stringify({
  canary: [
    {
      repo: CONTENT,
      paths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
      ops: ['write', 'replace'],
    },
    { repo: SITE, paths: ['content/**'] },
  ],
  other: 'your-org/content-repo',
});

test('C60 parseTenantPolicies: list shape with paths/ops per repo, legacy string shape with the defaults; parseTenantRepos keeps slug -> first repo', () => {
  const pol = parseTenantPolicies(POLICIES_JSON, { paths: ['wiki/**'], ops: ['write'] });
  assert.deepEqual(pol.canary, [
    {
      repo: CONTENT,
      paths: ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
      ops: ['write', 'replace'],
    },
    { repo: SITE, paths: ['content/**'], ops: ['write'] },
  ]);
  assert.deepEqual(
    pol.other,
    [{ repo: 'your-org/content-repo', paths: ['wiki/**'], ops: ['write'] }],
    'legacy string entry gets RUNNER_TENANT_PATHS / RUNNER_TENANT_OPS',
  );
  assert.deepEqual(parseTenantPolicies('', {}), {});
  assert.deepEqual(
    parseTenantRepos(POLICIES_JSON),
    { canary: CONTENT, other: 'your-org/content-repo' },
    'site releases keep the first repo as the content repository',
  );
  assert.throws(() => parseTenantPolicies('{"canary":[{"paths":["a/**"]}]}'), /repo/);
  assert.throws(() => parseTenantPolicies('{"canary":[{"repo":"x/y","paths":[]}]}'), /path glob/);
  assert.throws(
    () => parseTenantPolicies('{"canary":[{"repo":"x/y","paths":["a/**"],"ops":["exec"]}]}'),
    /ops/,
  );
  assert.throws(() => parseTenantPolicies('{"canary":[]}'), /at least one repo/);
  assert.throws(() => parseTenantPolicies('{"Bad Slug":"x/y"}'), /bad slug/);
  assert.throws(() => parseTenantPolicies('nope'), /JSON object/);
});

test('C60 validateTenantRunnerInput: repo from the list (first by default), per-repo paths/ops, owns ∩ policy, every new field validated', () => {
  const tenantPolicies = parseTenantPolicies(POLICIES_JSON, { paths: ['wiki/**'], ops: ['write'] });
  const o = { slug: 'canary', tenantPolicies, maxTimeoutSeconds: 1800 };
  const ok = validateTenantRunnerInput(TBRIEF, o);
  assert.equal(ok.repo, CONTENT, 'first repo is the default');
  assert.equal(ok.review, true);
  assert.equal(ok.card, null);
  assert.equal(ok.cardId, null);
  assert.equal(ok.budgetUsd, null);
  assert.equal(ok.timeoutSeconds, null);
  assert.equal(ok.tier, null);
  assert.deepEqual(ok.owns, []);
  // second repo of the list, with its own paths
  assert.equal(
    validateTenantRunnerInput(
      {
        ...TBRIEF,
        repo: SITE,
        task: { kind: 'edit', ops: [{ op: 'write', path: 'content/posts/a.md', content: 'x' }] },
      },
      o,
    ).repo,
    SITE,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, repo: SITE }, o),
    (e) => e.status === 403 && /content\/\*\* only/.test(e.message),
    'datasets/** is not allowed on the site repo',
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(
        {
          ...TBRIEF,
          repo: SITE,
          task: {
            kind: 'edit',
            ops: [{ op: 'replace', path: 'content/a.md', find: 'a', replace: 'b' }],
          },
        },
        o,
      ),
    (e) => e.status === 403 && /accepts only write/.test(e.message),
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, repo: 'your-org/fleet-repo' }, o),
    (e) => e.status === 403 && /not in this tenant/.test(e.message),
  );
  assert.throws(
    () => validateTenantRunnerInput(TBRIEF, { ...o, slug: 'nobody' }),
    (e) => e.status === 403 && /RUNNER_TENANT_REPOS/.test(e.message),
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(
        {
          ...TBRIEF,
          task: {
            kind: 'edit',
            ops: [{ op: 'write', path: '.github/workflows/x.yml', content: 'x' }],
          },
        },
        o,
      ),
    (e) => e.status === 403,
  );
  // owns: the card's OWNS globs narrow the policy paths; an op outside owns is refused even when the policy allows the path
  const owned = validateTenantRunnerInput({ ...TBRIEF, owns: ['datasets/projects/**'] }, o);
  assert.deepEqual(owned.owns, ['datasets/projects/**']);
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, owns: ['dashboards/**'] }, o),
    (e) => e.status === 403 && /owns/.test(e.message),
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(
        {
          ...TBRIEF,
          owns: ['**'],
          task: { kind: 'edit', ops: [{ op: 'write', path: 'README.md', content: 'x' }] },
        },
        o,
      ),
    (e) => e.status === 403,
    'owns never widens the policy',
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, owns: 'datasets/**' }, o),
    /owns must be/,
  );
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, owns: ['../x/**'] }, o), /owns/);
  assert.throws(
    () =>
      validateTenantRunnerInput(
        { ...TBRIEF, owns: Array.from({ length: 21 }, (_, i) => `d${i}/**`) },
        o,
      ),
    /1-20/,
  );
  // card: a Planka card URL; the id is extracted; the body gains the card line
  const carded = validateTenantRunnerInput({ ...TBRIEF, card: CARD }, o);
  assert.equal(carded.card, CARD);
  assert.equal(carded.cardId, '1869359967958467778');
  assert.match(carded.body, /Card: https:\/\/boards\.example\.test\/cards\/1869359967958467778/);
  assert.equal(
    validateTenantRunnerInput({ ...TBRIEF, card: CARD, body: `see ${CARD}` }, o).body,
    `see ${CARD}`,
    'body already naming the card is left alone',
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, card: 'http://boards.example.test/cards/1' }, o),
    /card must be/,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, card: 'https://evil.example/cards/1;rm' }, o),
    /card must be/,
  );
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, card: 42 }, o), /card must be/);
  // budget_usd: positive finite number, capped
  assert.equal(validateTenantRunnerInput({ ...TBRIEF, budget_usd: 12.5 }, o).budgetUsd, 12.5);
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, budget_usd: 0 }, o), /budget_usd/);
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, budget_usd: -1 }, o), /budget_usd/);
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, budget_usd: '12' }, o), /budget_usd/);
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, budget_usd: 1e9 }, o), /budget_usd/);
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, budget_usd: 60 }, { ...o, maxBudgetUsd: 50 }),
    /budget_usd/,
  );
  // timeout_seconds: integer, >= 60, never above the global timeout
  assert.equal(
    validateTenantRunnerInput({ ...TBRIEF, timeout_seconds: 600 }, o).timeoutSeconds,
    600,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, timeout_seconds: 30 }, o),
    /timeout_seconds/,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, timeout_seconds: 1801 }, o),
    /timeout_seconds/,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, timeout_seconds: 600.5 }, o),
    /timeout_seconds/,
  );
  assert.throws(
    () => validateTenantRunnerInput({ ...TBRIEF, timeout_seconds: '600' }, o),
    /timeout_seconds/,
  );
  // tier: budget | premium
  assert.deepEqual([...RUNNER_TIERS], ['budget', 'premium']);
  assert.equal(validateTenantRunnerInput({ ...TBRIEF, tier: 'premium' }, o).tier, 'premium');
  assert.throws(() => validateTenantRunnerInput({ ...TBRIEF, tier: 'gold' }, o), /tier/);
  // legacy options (tenantRepos + tenantPaths + tenantOps) still work
  const legacy = validateTenantRunnerInput(
    { ...TBRIEF, task: { kind: 'edit', ops: [{ op: 'write', path: 'wiki/a.md', content: 'x' }] } },
    {
      slug: 'canary',
      tenantRepos: { canary: CONTENT },
      tenantPaths: ['wiki/**'],
      tenantOps: ['write'],
    },
  );
  assert.equal(legacy.repo, CONTENT);
  // the hub-wide validator accepts the same card fields
  const hub = validateRunnerInput(
    { ...INPUT, card: CARD, budget_usd: 5, timeout_seconds: 900, tier: 'budget' },
    { allowedRepos: ['your-org/fleet-repo'], maxTimeoutSeconds: 1800 },
  );
  assert.equal(hub.cardId, '1869359967958467778');
  assert.equal(hub.budgetUsd, 5);
  assert.equal(hub.timeoutSeconds, 900);
  assert.equal(hub.tier, 'budget');
});

test('C60 cardBranch: card/<cardId>-<slug> from the title, git-safe and bounded', () => {
  assert.equal(
    cardBranch('1869359967958467778', 'datasets: projects manifest'),
    'card/1869359967958467778-datasets-projects-manifest',
  );
  assert.equal(
    cardBranch(
      '42',
      'C50 — Dataset-producer CronJob template in charts/axle-spoke (tenant identity)!!',
    ),
    'card/42-c50-dataset-producer-cronjob-template-in-charts',
  );
  assert.equal(cardBranch('42', '***'), 'card/42-work');
  assert.ok(cardBranch('1'.repeat(20), 'x'.repeat(200)).length <= 100);
});

test('C60 create: a card brief lands on card/<cardId>-<slug>, reuses the branch of an earlier runner for the same card, refuses a branch bound to another card; audit/claim carry the fields; per-run timeout bounds the Job and the sweep', async () => {
  const tenantPolicies = parseTenantPolicies(POLICIES_JSON, { paths: ['wiki/**'], ops: ['write'] });
  const { pool, audit, kube, runners } = build({ config: { ...CFG, tenantPolicies } });
  const o = { slug: 'canary', tenantPolicies, maxTimeoutSeconds: 1800 };
  const tenant = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };
  const first = await runners.create(
    validateTenantRunnerInput(
      {
        ...TBRIEF,
        card: CARD,
        budget_usd: 8,
        timeout_seconds: 600,
        tier: 'premium',
        owns: ['datasets/**'],
      },
      o,
    ),
    tenant,
    { slug: 'canary' },
  );
  assert.equal(first.branch, 'card/1869359967958467778-datasets-projects-manifest');
  assert.equal(first.card, CARD);
  assert.equal(first.cardId, '1869359967958467778');
  assert.equal(first.budgetUsd, 8);
  assert.equal(first.timeoutSeconds, 600);
  assert.equal(first.tier, 'premium');
  assert.deepEqual(first.owns, ['datasets/**']);
  const created = audit.events.find((e) => e.event === 'runner.created');
  assert.equal(created.data.card, CARD);
  assert.equal(created.data.cardId, '1869359967958467778');
  assert.equal(created.data.budgetUsd, 8);
  assert.equal(created.data.timeoutSeconds, 600);
  assert.equal(created.data.tier, 'premium');
  assert.deepEqual(created.data.owns, ['datasets/**']);
  assert.equal(
    kube.jobs[0].manifest.spec.activeDeadlineSeconds,
    600,
    'per-run timeout tightens the Job deadline',
  );
  // The title is not part of the card hash. While the first row is active, the
  // same card returns that runner instead of starting a second one.
  const second = await runners.create(
    validateTenantRunnerInput(
      { ...TBRIEF, title: 'datasets: projects manifest, take two', card: CARD },
      o,
    ),
    tenant,
    { slug: 'canary' },
  );
  assert.equal(second.id, first.id);
  assert.equal(second.branch, first.branch, 'same card -> same branch');
  const linger = await runners.create(
    validateTenantRunnerInput({ ...TBRIEF, card: 'https://boards.example.test/cards/77' }, o),
    tenant,
    { slug: 'canary' },
  );
  // a brief naming a branch that belongs to another card is refused before a Job exists
  const jobsBefore = kube.jobs.length;
  await assert.rejects(
    runners.create(
      validateTenantRunnerInput(
        { ...TBRIEF, card: 'https://boards.example.test/cards/99', branch: first.branch },
        o,
      ),
      tenant,
      { slug: 'canary' },
    ),
    (e) => e.status === 409 && /bound to card/.test(e.message),
  );
  assert.equal(kube.jobs.length, jobsBefore, 'no Job for the refused brief');
  await assert.rejects(
    runners.create(validateTenantRunnerInput({ ...TBRIEF, branch: first.branch }, o), tenant, {
      slug: 'canary',
    }),
    (e) => e.status === 409,
    'a cardless brief may not take over a card branch',
  );
  // a brief without a card keeps runner/<id8>
  const plain = await runners.create(validateTenantRunnerInput(TBRIEF, o), tenant, {
    slug: 'canary',
  });
  assert.equal(plain.branch, `runner/${plain.id.slice(0, 8)}`);
  // claim hands the card fields to the runner; the bootstrap outlives the claim by the per-run timeout
  const principal = { kind: 'runner', runnerId: first.id, slug: 'canary' };
  const claimed = await runners.claim(first.id, principal);
  assert.equal(claimed.card, CARD);
  assert.equal(claimed.budgetUsd, 8);
  assert.equal(claimed.tier, 'premium');
  assert.deepEqual(claimed.owns, ['datasets/**']);
  assert.equal(claimed.timeoutSeconds, 600);
  // sweep: the 600 s runner times out before the global 1800 s
  pool.now = Date.now() + 601 * 1000;
  assert.equal(await runners.sweep(), 1);
  assert.equal((await runners.get(first.id)).status, 'timed-out');
  assert.equal(
    (await runners.get(linger.id)).status,
    'queued',
    'runners without a per-run timeout keep the global one',
  );
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(await runners.sweep(), 2);
});

// C72: tenant hub may not grant an owns list that touches fleet topology, the roster,
// a versions.yaml tenant list, or a hub/values.yaml tenant or canary section, unless the
// brief's card is on Human Review. The check runs before a Job exists.
const FLEET = 'your-org/fleet-repo';
const HUB_POLICIES = {
  hub: [{ repo: FLEET, paths: ['**'], ops: ['write', 'replace'] }],
  canary: [{ repo: FLEET, paths: ['**'], ops: ['write'] }],
};
const HUB_CARD_ID = '1869359967958467778';
const topologyBrief = (owns, path, extra = {}) => ({
  title: 'roster: consolidate the canaries',
  body: 'From the human directive.',
  reason: 'card C72 topology change',
  owns,
  task: { kind: 'edit', ops: [{ op: 'write', path, content: 'canary: tenant-a-energy\n' }] },
  ...extra,
});
function topologyCards(listName, { fail = false, withLists = false } = {}) {
  const listId = 'l-hr';
  const boardId = 'b1';
  return {
    calls: [],
    async call(slug, name, args) {
      this.calls.push({ slug, name, args });
      if (fail) throw new Error('planka down');
      if (name === 'planka_get_card') {
        return {
          item: { id: args.cardId, boardId, listId },
          ...(withLists ? { included: { lists: [{ id: listId, name: listName }] } } : {}),
        };
      }
      if (name === 'planka_list_lists')
        return {
          boardId,
          lists: [
            { id: listId, name: listName },
            { id: 'l-ready', name: 'Ready' },
          ],
        };
      throw new Error(`unexpected tool ${name}`);
    },
  };
}

test('C72 ownsTouchingHubTopology: bootstrap, roster, versions.yaml and hub/values.yaml; a glob that cannot select them does not', () => {
  assert.equal(HUMAN_REVIEW_LIST, 'Human Review');
  for (const glob of [
    'bootstrap/**',
    'bootstrap/values/axle-argocd-bootstrap.yaml',
    'bootstrap/hub-agents.yaml',
    'roster.yaml',
    'versions.yaml',
    'hub/values.yaml',
    'hub/**',
    '**',
    '**/roster.yaml',
    '**/values.yaml',
    '*.yaml',
  ]) {
    assert.deepEqual(ownsTouchingHubTopology([glob]), [glob], glob);
  }
  assert.deepEqual(
    ownsTouchingHubTopology([
      'docs/**',
      'spokes/**',
      'spokes/canary/values.yaml',
      'hub/agents-values.yaml',
      'wiki/**',
      'datasets/projects/**',
    ]),
    [],
  );
  assert.deepEqual(ownsTouchingHubTopology([]), []);
  assert.deepEqual(ownsTouchingHubTopology(['docs/**', 'roster.yaml']), ['roster.yaml']);
  assert.equal(
    cardListName({
      item: { listId: 'l-hr' },
      included: { lists: [{ id: 'l-hr', name: 'Human Review' }] },
    }),
    'Human Review',
  );
  assert.equal(
    cardListName(
      { item: { listId: 'l2', boardId: 'b1' } },
      { lists: [{ id: 'l2', name: 'Ready' }] },
    ),
    'Ready',
  );
  assert.equal(
    cardListName({ item: { listId: 'missing' } }, { lists: [{ id: 'l2', name: 'Ready' }] }),
    null,
  );
});

test('C72 assertHubTopologyOwns: tenant hub only, and only until the card is on Human Review', () => {
  assert.throws(
    () => assertHubTopologyOwns(['bootstrap/**'], { slug: 'hub' }),
    (e) =>
      e.status === 403 &&
      /Human Review/.test(e.message) &&
      /bootstrap\/\*\*/.test(e.message) &&
      /versions\.yaml tenant lists/.test(e.message),
  );
  assert.throws(
    () =>
      assertHubTopologyOwns(['roster.yaml', 'hub/values.yaml'], {
        slug: 'hub',
        cardId: HUB_CARD_ID,
        cardList: 'Ready',
      }),
    (e) => e.status === 403 && /Ready/.test(e.message) && new RegExp(HUB_CARD_ID).test(e.message),
  );
  assert.throws(
    () =>
      assertHubTopologyOwns(['versions.yaml'], {
        slug: 'hub',
        cardId: HUB_CARD_ID,
        cardList: null,
      }),
    (e) => e.status === 403 && /unknown list/.test(e.message),
  );
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['bootstrap/**', 'roster.yaml', 'versions.yaml', 'hub/values.yaml'], {
      slug: 'hub',
      cardId: HUB_CARD_ID,
      cardList: 'Human Review',
    }),
  );
  assert.doesNotThrow(() => assertHubTopologyOwns(['bootstrap/**'], { slug: 'canary' }));
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['docs/**', 'hub/agents-values.yaml'], { slug: 'hub' }),
  );
  assert.throws(
    () => assertHubTopologyOwns(['roster.yaml'], { slug: 'platform', hubSlug: 'platform' }),
    (e) => e.status === 403,
  );
  assert.doesNotThrow(() =>
    assertHubTopologyOwns(['roster.yaml'], { slug: 'hub', hubSlug: 'platform' }),
  );
});

test('C72 create: tenant hub refuses topology owns before a Job unless the card is in Human Review', async () => {
  const o = {
    slug: 'hub',
    tenantPolicies: HUB_POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  };
  const tenant = { kind: 'tenant', slug: 'hub', persona: 'engineering' };
  const refused = async (input, runners) => {
    const jobs = runners.kube.jobs.length;
    const rows = runners.pool.tables.runners.length;
    await assert.rejects(
      runners.create(input, tenant, { slug: 'hub' }),
      (e) => e.status === 403 && /Human Review/.test(e.message),
    );
    assert.equal(runners.kube.jobs.length, jobs, 'no Job for the refused brief');
    assert.equal(runners.pool.tables.runners.length, rows, 'no runner row for the refused brief');
  };
  const bare = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES } });
  const roster = validateTenantRunnerInput(topologyBrief(['roster.yaml'], 'roster.yaml'), o);
  await refused(roster, bare.runners);
  const readyCards = topologyCards('Ready');
  const ready = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES }, cards: readyCards });
  await refused(
    validateTenantRunnerInput(
      topologyBrief(
        ['bootstrap/**', 'versions.yaml'],
        'bootstrap/values/axle-argocd-bootstrap.yaml',
        { card: CARD },
      ),
      o,
    ),
    ready.runners,
  );
  assert.deepEqual(
    readyCards.calls.map((c) => c.name),
    ['planka_get_card', 'planka_list_lists'],
  );
  const down = build({
    config: { ...CFG, tenantPolicies: HUB_POLICIES },
    cards: topologyCards('Human Review', { fail: true }),
  });
  await refused(
    validateTenantRunnerInput(
      topologyBrief(['hub/values.yaml'], 'hub/values.yaml', { card: CARD }),
      o,
    ),
    down.runners,
  );
  const unknown = build({
    config: { ...CFG, tenantPolicies: HUB_POLICIES },
    cards: {
      async call() {
        return { item: { id: HUB_CARD_ID, boardId: 'b1', listId: 'gone' } };
      },
    },
  });
  await refused(
    validateTenantRunnerInput(topologyBrief(['hub/**'], 'hub/values.yaml', { card: CARD }), o),
    unknown.runners,
  );
  const reviewCards = topologyCards('Human Review');
  const allowed = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES }, cards: reviewCards });
  const created = await allowed.runners.create(
    validateTenantRunnerInput(
      topologyBrief(
        ['roster.yaml', 'bootstrap/**', 'versions.yaml', 'hub/values.yaml'],
        'roster.yaml',
        { card: CARD },
      ),
      o,
    ),
    tenant,
    { slug: 'hub' },
  );
  assert.equal(created.slug, 'hub');
  assert.deepEqual(created.owns, [
    'roster.yaml',
    'bootstrap/**',
    'versions.yaml',
    'hub/values.yaml',
  ]);
  assert.equal(allowed.kube.jobs.length, 1);
  const included = topologyCards('Human Review', { withLists: true });
  const fromCard = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES }, cards: included });
  await fromCard.runners.create(
    validateTenantRunnerInput(topologyBrief(['versions.yaml'], 'versions.yaml', { card: CARD }), o),
    tenant,
    { slug: 'hub' },
  );
  assert.deepEqual(
    included.calls.map((c) => c.name),
    ['planka_get_card'],
    'lists on the card document are enough',
  );
  const docs = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES } });
  const docRun = await docs.runners.create(
    validateTenantRunnerInput(topologyBrief(['docs/**'], 'docs/guide.md'), o),
    tenant,
    { slug: 'hub' },
  );
  assert.equal(docRun.owns[0], 'docs/**');
  const spoke = build({ config: { ...CFG, tenantPolicies: HUB_POLICIES } });
  const spokeRun = await spoke.runners.create(
    validateTenantRunnerInput(topologyBrief(['roster.yaml'], 'roster.yaml'), {
      ...o,
      slug: 'canary',
    }),
    { kind: 'tenant', slug: 'canary' },
    { slug: 'canary' },
  );
  assert.equal(spokeRun.slug, 'canary');
  assert.deepEqual(spokeRun.owns, ['roster.yaml'], 'the gate is tenant hub');
  const llm = validateTenantRunnerInput(
    {
      title: 'roster: consolidate the canaries',
      body: 'Quote the human directive.',
      reason: 'card C72 topology change',
      owns: ['bootstrap/**'],
      budget_usd: 8,
      task: {
        kind: 'llm',
        brief: 'Edit the bootstrap tenant list and nothing else in the fleet repo.',
      },
    },
    o,
  );
  const llmRunners = build({
    config: { ...CFG, tenantPolicies: HUB_POLICIES, llm: { enabled: true } },
  });
  await refused(llm, llmRunners.runners);
});

test('C60 schema: the new runner columns migrate idempotently and are projected', () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  for (const col of [
    'card',
    'card_id',
    'budget_usd',
    'timeout_seconds',
    'tier',
    'owns',
    'pull_request',
    'silence_noted_at',
  ]) {
    assert.match(
      sql,
      new RegExp(`ALTER TABLE runners ADD COLUMN IF NOT EXISTS ${col}\\s`),
      `migration for ${col}`,
    );
  }
  assert.match(sql, /CREATE INDEX IF NOT EXISTS runners_card_idx ON runners \(slug, card_id\)/);
});

// Documents provider `repo` (spoke project workflow on the hub): a planning PR stays a draft while the card review
// runs; the persona that briefed it marks it ready under the policy's readyPaths, which requests a fresh review.
test('markReady: readyPaths parse; only the briefing persona, only a succeeded runner, only PRs inside readyPaths; ready -> audit + fresh review', async () => {
  const raw = {
    'example-org/axle': {
      paths: ['docs/plan/**', 'docs/prd/**', 'services/control-api/src/**'],
      ops: ['write'],
      principals: ['hub-agent'],
      draft: true,
      requireSources: true,
      readyPaths: ['docs/plan/**', 'docs/prd/**'],
    },
  };
  const policies = parseRepoPolicies(raw);
  assert.deepEqual(policies['example-org/axle'].readyPaths, ['docs/plan/**', 'docs/prd/**']);
  assert.equal(
    'readyPaths' in parseRepoPolicies({ 'example-org/x': { paths: ['a/**'] } })['example-org/x'],
    false,
    'absent unless configured',
  );
  const { runners, github, audit, reviews } = build({
    config: { ...CFG, allowedRepos: ['example-org/axle'], repoPolicies: policies },
  });
  const input = validateRunnerInput(
    {
      ...INPUT,
      repo: 'example-org/axle',
      body: 'Sources: example-org/axle:docs/templates/prd-template.md',
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'docs/prd/runway-prd.md', content: '# PRD\n' }],
      },
    },
    { allowedRepos: ['example-org/axle'], repoPolicies: policies, principalKind: 'hub-agent' },
  );
  const rec = await runners.create(input, agent);
  const runner = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await assert.rejects(runners.markReady(rec.id, agent), (e) => e.status === 409, 'no PR yet');
  await runners.claim(rec.id, runner);
  github.convertPullRequestToDraft = async () => ({ draft: true, already: true });
  await runners.complete(
    rec.id,
    {
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/axle/pull/12', number: 12, branch: '', sha: '' },
      error: '',
      log: '',
    },
    runner,
  );
  await new Promise((r) => setTimeout(r, 10));
  const before = reviews.requested.length;
  const calls = [];
  github.markPullRequestReady = async (repo, number) => {
    calls.push([repo, number]);
    return { ready: true, already: calls.length > 1 };
  };
  await assert.rejects(
    runners.markReady(rec.id, { ...agent, persona: 'reliability' }),
    (e) => e.status === 403 && /briefed/.test(e.message),
    'another persona',
  );
  github.prFiles = ['docs/prd/runway-prd.md', 'services/control-api/src/auth.js'];
  await assert.rejects(
    runners.markReady(rec.id, agent),
    (e) => e.status === 403 && /outside readyPaths/.test(e.message),
    'a file outside readyPaths',
  );
  github.prFiles = [];
  await assert.rejects(
    runners.markReady(rec.id, agent),
    (e) => e.status === 403,
    'an empty file list never qualifies',
  );
  assert.equal(calls.length, 0, 'nothing marked ready on a refusal');
  github.prFiles = ['docs/prd/runway-prd.md'];
  const out = await runners.markReady(rec.id, agent);
  assert.deepEqual(out, {
    id: rec.id,
    repo: 'example-org/axle',
    pr: { url: 'https://github.com/example-org/axle/pull/12', number: 12 },
    ready: true,
    already: false,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(audit.events.some((e) => e.event === 'runner.pr-ready' && e.data.pr.number === 12));
  assert.equal(
    reviews.requested.length,
    before + 1,
    'a fresh review is requested for the now-ready PR',
  );
  const again = await runners.markReady(rec.id, { kind: 'hub' });
  assert.equal(again.already, true, 'the hub token may call it; an already-ready PR is a no-op');
  assert.equal(reviews.requested.length, before + 1, 'no second review for a no-op');
  // A policy without readyPaths keeps the human step.
  const plain = build({
    config: {
      ...CFG,
      allowedRepos: ['example-org/axle'],
      repoPolicies: parseRepoPolicies({
        'example-org/axle': { ...raw['example-org/axle'], readyPaths: undefined },
      }),
    },
  });
  const rec2 = await plain.runners.create(input, agent);
  await plain.runners.claim(rec2.id, { kind: 'runner', runnerId: rec2.id, slug: 'hub' });
  plain.github.convertPullRequestToDraft = async () => ({ draft: true, already: true });
  await plain.runners.complete(
    rec2.id,
    {
      status: 'succeeded',
      pr: { url: 'https://github.com/example-org/axle/pull/13', number: 13, branch: '', sha: '' },
      error: '',
      log: '',
    },
    { kind: 'runner', runnerId: rec2.id, slug: 'hub' },
  );
  await assert.rejects(
    plain.runners.markReady(rec2.id, agent),
    (e) => e.status === 403 && /a human marks/.test(e.message),
  );
});

test('GitHubClient.markPullRequestReady: GraphQL mutation on a draft, no-op on a ready PR, 409 on a closed one', async () => {
  const { GitHubClient } = await import('../src/github.js');
  const sent = [];
  const fake = (pr) => ({
    api: async (m, p, body) => {
      sent.push([m, p, body]);
      return p === '/graphql'
        ? { data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } }
        : pr;
    },
  });
  const mark = GitHubClient.prototype.markPullRequestReady;
  assert.deepEqual(
    await mark.call(fake({ state: 'open', draft: true, node_id: 'PR_x' }), 'o/r', 1),
    { ready: true, already: false },
  );
  assert.match(sent.at(-1)[2].query, /markPullRequestReadyForReview/);
  assert.deepEqual(
    await mark.call(fake({ state: 'open', draft: false, node_id: 'PR_x' }), 'o/r', 2),
    { ready: true, already: true },
  );
  await assert.rejects(
    mark.call(fake({ state: 'closed', draft: true, node_id: 'PR_x' }), 'o/r', 3),
    (e) => e.status === 409,
  );
});

// ---------------------------------------------------------------- WR15: `fetch` op for binary media (PRD S4)
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(1024, 7),
]);
const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(512, 1)]);
const sha256Of = (b) => createHash('sha256').update(b).digest('hex');
const gitBlobSha = (b) =>
  createHash('sha1')
    .update(Buffer.concat([Buffer.from(`blob ${b.length}\0`), b]))
    .digest('hex');
const MEDIA_TENANT = {
  acme: [{ repo: 'your-org/content-repo', paths: ['site/**'], ops: ['write', 'fetch'] }],
};
const fetchOp = (extra = {}) => ({
  op: 'fetch',
  path: 'site/media/team/photo.png',
  url: 'https://drive.example.com/dl/photo.png?token=s3cr3t',
  ...extra,
});
const mediaBrief = (ops) => ({
  title: 'site: team photo',
  body: 'add the team photo',
  reason: 'about page',
  task: { kind: 'edit', ops },
});

/** Fake fetch: `routes` maps a URL to { status, headers, body (Buffer | () => ReadableStream) }; records calls. */
function fakeFetch(routes) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const r = routes[String(url)];
    if (!r) return new Response('not found', { status: 404 });
    const body = typeof r.body === 'function' ? r.body(init) : (r.body ?? null);
    return new Response(body, { status: r.status ?? 200, headers: r.headers ?? {} });
  };
  impl.calls = calls;
  return impl;
}
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

function mediaBuild({
  routes,
  lookup = publicLookup,
  sharepoint = null,
  tenantPolicies = MEDIA_TENANT,
} = {}) {
  const fetchImpl = fakeFetch(routes);
  const blobs = [];
  const b = build({
    config: { ...CFG, allowedRepos: ['your-org/fleet-repo'], tenantPolicies },
    fetchImpl,
    lookup,
    sharepoint,
  });
  b.github.createBlob = async (repo, bytes) => {
    blobs.push({ repo, base64: Buffer.from(bytes).toString('base64') });
    return { sha: gitBlobSha(Buffer.from(bytes)), size: bytes.length };
  };
  return { ...b, fetchImpl, blobs };
}
const tenantInput = (ops) =>
  validateTenantRunnerInput(mediaBrief(ops), { slug: 'acme', tenantPolicies: MEDIA_TENANT });
const tenantPrincipal = { kind: 'tenant', slug: 'acme', persona: 'engineering', scopes: [] };

test('WR15 validateTask fetch: https only, site/media/** only, no traversal, typed extension, optional sha256; tenant ops must list fetch', () => {
  assert.ok(TASK_OPS.includes('fetch'));
  const ok = validateTask({
    kind: 'edit',
    ops: [fetchOp({ sha256: sha256Of(PNG).toUpperCase() })],
  });
  assert.deepEqual(ok.ops[0], {
    op: 'fetch',
    path: 'site/media/team/photo.png',
    url: 'https://drive.example.com/dl/photo.png?token=s3cr3t',
    sha256: sha256Of(PNG),
  });
  assert.equal('sha256' in validateTask({ kind: 'edit', ops: [fetchOp()] }).ops[0], false);
  const bad = (extra, re) =>
    assert.throws(
      () => validateTask({ kind: 'edit', ops: [fetchOp(extra)] }),
      (e) => e.status === 400 && re.test(e.message),
      JSON.stringify(extra),
    );
  bad({ url: 'http://drive.example.com/photo.png' }, /https/);
  bad({ url: 'ftp://drive.example.com/photo.png' }, /https/);
  bad({ url: 'not a url' }, /https/);
  bad({ url: 'https://user:pw@drive.example.com/photo.png' }, /credentials/);
  bad({ url: 'https://drive.example.com:8443/photo.png' }, /port/);
  bad({ url: `https://drive.example.com/${'a'.repeat(2100)}` }, /2048/);
  bad({ path: 'site/pages/photo.png' }, /site\/media\//);
  bad({ path: 'wiki/photo.png' }, /site\/media\//);
  bad({ path: 'site/media/../pages/index.mdx' }, /\.\./);
  bad({ path: 'site/media/' }, /1-200|normalised|site\/media\//);
  bad({ path: 'site/media/logo.svg' }, /extension/);
  bad({ path: 'site/media/run.exe' }, /extension/);
  bad({ path: 'site/media/noext' }, /extension/);
  bad({ sha256: 'abc' }, /sha256/);
  assert.throws(
    () =>
      validateTenantRunnerInput(mediaBrief([fetchOp()]), {
        slug: 'acme',
        tenantPolicies: {
          acme: [{ repo: 'your-org/content-repo', paths: ['site/**'], ops: ['write'] }],
        },
      }),
    (e) => e.status === 403 && /accepts only write/.test(e.message),
  );
  assert.equal(tenantInput([fetchOp()]).task.ops[0].op, 'fetch');
});

test('WR15 happy path: the Control API downloads, checks and uploads a binary blob; the claim op carries the blob sha (the PR tree entry), never the URL or bytes', async () => {
  const url = fetchOp().url;
  const pdfUrl = 'https://files.example.org/brochure.pdf';
  const { runners, kube, audit, blobs, fetchImpl, pool } = mediaBuild({
    routes: {
      [url]: {
        headers: { 'content-type': 'image/png', 'content-length': String(PNG.length) },
        body: PNG,
      },
      [pdfUrl]: { headers: { 'content-type': 'application/octet-stream' }, body: PDF },
    },
  });
  const input = tenantInput([
    fetchOp({ sha256: sha256Of(PNG) }),
    { op: 'fetch', path: 'site/media/brochure.pdf', url: pdfUrl },
  ]);
  const rec = await runners.create(input, tenantPrincipal, { slug: 'acme' });
  assert.equal(kube.jobs.length, 1);
  assert.equal(
    fetchImpl.calls[0].init.redirect,
    'manual',
    'redirects are followed by hand so every hop is re-checked',
  );
  assert.equal(blobs.length, 2);
  assert.equal(blobs[0].repo, 'your-org/content-repo');
  assert.deepEqual(
    Buffer.from(blobs[0].base64, 'base64'),
    PNG,
    'the base64 blob is the downloaded bytes',
  );
  assert.deepEqual(rec.task.ops[0], {
    op: 'fetch',
    path: 'site/media/team/photo.png',
    blob: gitBlobSha(PNG),
    size: PNG.length,
    contentType: 'image/png',
    sha256: sha256Of(PNG),
    host: 'drive.example.com',
  });
  assert.equal(
    rec.task.ops[1].contentType,
    'application/pdf',
    'octet-stream is accepted when the magic bytes name an allowed type',
  );
  const claim = await runners.claim(rec.id, { kind: 'runner', runnerId: rec.id, slug: 'acme' });
  assert.equal(
    claim.task.ops[0].blob,
    gitBlobSha(PNG),
    'the runner commits exactly this blob into the PR tree',
  );
  const stored = JSON.stringify(pool.tables.runners);
  const auditText = JSON.stringify(audit.events);
  for (const text of [JSON.stringify(rec), JSON.stringify(claim.task), auditText, stored]) {
    assert.ok(
      !text.includes('s3cr3t') && !text.includes('/dl/photo.png'),
      'the URL (it may carry a pre-signed token) is never stored',
    );
    assert.ok(
      !text.includes(PNG.toString('base64').slice(0, 40)),
      'bytes never reach the record or audit',
    );
  }
  const created = audit.events.find((e) => e.event === 'runner.created');
  assert.deepEqual(created.data.media, [
    {
      path: 'site/media/team/photo.png',
      host: 'drive.example.com',
      bytes: PNG.length,
      contentType: 'image/png',
    },
    {
      path: 'site/media/brochure.pdf',
      host: 'files.example.org',
      bytes: PDF.length,
      contentType: 'application/pdf',
    },
  ]);
});

test('WR15 refusals before any Job exists: type, sniffed type, size (header, stream, per brief), sha mismatch, private address, redirect to http', async () => {
  const url = fetchOp().url;
  const MiB = 1024 * 1024;
  const refuse = async ({ routes, ops = [fetchOp()], lookup }, status, re) => {
    const { runners, kube, blobs, pool } = mediaBuild({ routes, lookup });
    await assert.rejects(
      runners.create(tenantInput(ops), tenantPrincipal, { slug: 'acme' }),
      (e) => e.status === status && re.test(e.message),
      `${status} ${re}`,
    );
    assert.equal(kube.jobs.length, 0, 'no Job');
    assert.equal(blobs.length, 0, 'no blob');
    assert.equal(pool.tables.runners.length, 0, 'no runner row');
  };
  await refuse(
    {
      routes: {
        [url]: { headers: { 'content-type': 'text/html' }, body: Buffer.from('<html></html>') },
      },
    },
    415,
    /text\/html.*image\/\*, application\/pdf, font\/\*/,
  );
  await refuse(
    {
      routes: {
        [url]: {
          headers: { 'content-type': 'image/png' },
          body: Buffer.from('<html><script>x</script></html>'),
        },
      },
    },
    415,
    /do not match image\/png/,
  );
  await refuse(
    {
      routes: {
        [url]: {
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.from('MZ\x90\x00 not media'),
        },
      },
    },
    415,
    /octet-stream/,
  );
  await refuse(
    { routes: { [url]: { headers: { 'content-type': 'application/pdf' }, body: PDF } } },
    415,
    /extension \.png/,
  );
  await refuse(
    {
      routes: {
        [url]: {
          headers: { 'content-type': 'image/png', 'content-length': String(11 * MiB) },
          body: PNG,
        },
      },
    },
    413,
    /10 MiB/,
  );
  // No Content-Length: the stream is cut as soon as it passes the cap.
  let pulled = 0;
  const endless = () =>
    new ReadableStream({
      pull(c) {
        pulled++;
        c.enqueue(pulled === 1 ? PNG : new Uint8Array(MiB));
      },
    });
  await refuse(
    { routes: { [url]: { headers: { 'content-type': 'image/png' }, body: endless } } },
    413,
    /10 MiB/,
  );
  assert.ok(pulled <= 12, `stream aborted near the cap (pulled ${pulled} chunks)`);
  // 30 MiB per brief: four 8 MiB files.
  const big = Buffer.concat([PNG, Buffer.alloc(8 * MiB)]);
  const routes = {};
  const ops = [1, 2, 3, 4].map((i) => {
    routes[`https://cdn.example.com/${i}.png`] = {
      headers: { 'content-type': 'image/png' },
      body: big,
    };
    return { op: 'fetch', path: `site/media/${i}.png`, url: `https://cdn.example.com/${i}.png` };
  });
  await refuse({ routes, ops }, 413, /30 MiB per brief/);
  await refuse(
    {
      routes: { [url]: { headers: { 'content-type': 'image/png' }, body: PNG } },
      ops: [fetchOp({ sha256: 'a'.repeat(64) })],
    },
    422,
    /sha256 mismatch/,
  );
  await refuse({ routes: { [url]: { status: 404 } } }, 422, /HTTP 404 from drive\.example\.com/);
  for (const address of [
    '10.1.2.3',
    '127.0.0.1',
    '169.254.169.254',
    '100.64.0.9',
    '192.168.1.1',
    '::1',
    'fd00::1',
    '::ffff:10.0.0.1',
  ]) {
    await refuse(
      {
        routes: { [url]: { headers: { 'content-type': 'image/png' }, body: PNG } },
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address, family: address.includes(':') ? 6 : 4 },
        ],
      },
      403,
      /private|egress/,
    );
  }
  await refuse(
    { routes: {}, ops: [fetchOp({ url: 'https://metadata.google.internal/x.png' })] },
    403,
    /egress/,
  );
  await refuse(
    { routes: {}, ops: [fetchOp({ url: 'https://10.0.0.5/x.png' })] },
    403,
    /private|egress/,
  );
  await refuse(
    {
      routes: {
        [url]: { status: 302, headers: { location: 'http://drive.example.com/plain.png' } },
      },
    },
    400,
    /https/,
  );
});

test('WR15 redirects: an https hop to a public host is followed and re-checked; the audit names the final host', async () => {
  const url = fetchOp().url;
  const { runners, audit, fetchImpl } = mediaBuild({
    routes: {
      [url]: { status: 302, headers: { location: 'https://cdn.example.net/blob/abc' } },
      'https://cdn.example.net/blob/abc': { headers: { 'content-type': 'image/png' }, body: PNG },
    },
  });
  const rec = await runners.create(tenantInput([fetchOp()]), tenantPrincipal, { slug: 'acme' });
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(rec.task.ops[0].host, 'cdn.example.net');
  assert.equal(
    audit.events.find((e) => e.event === 'runner.created').data.media[0].host,
    'cdn.example.net',
  );
});

test('WR15 GitHubClient.createBlob: POST git/blobs with base64 content', async () => {
  const { GitHubClient } = await import('../src/github.js');
  const sent = [];
  const fake = {
    api: async (m, p, body) => {
      sent.push([m, p, body]);
      return { sha: gitBlobSha(PNG), url: 'x' };
    },
  };
  const out = await GitHubClient.prototype.createBlob.call(fake, 'o/r', PNG);
  assert.deepEqual(out, { sha: gitBlobSha(PNG), size: PNG.length });
  assert.deepEqual(sent, [
    ['POST', '/repos/o/r/git/blobs', { content: PNG.toString('base64'), encoding: 'base64' }],
  ]);
});

// SharePoint as a fetch source: opt-in on the tenant runner policy, bytes via mcp-sharepoint as that tenant.
const SP_DRIVE = 'b!drive-acme';
const OTHER_DRIVE = 'b!drive-other';
const SP_ITEM = 'item-photo';
const spFile = (contentType, size, encoding, body) =>
  `contentType=${contentType} size=${size}\nencoding=${encoding}\n---\n${body}`;
const spOp = (extra = {}) => ({
  op: 'fetch',
  path: 'site/media/team/photo.png',
  sharepoint: { drive_id: SP_DRIVE, item_id: SP_ITEM },
  ...extra,
});
const SP_TENANT = {
  acme: [
    {
      repo: 'your-org/content-repo',
      paths: ['site/**'],
      ops: ['write', 'fetch'],
      fetchSources: ['sharepoint'],
    },
  ],
};
const spInput = (ops = [spOp({ sha256: sha256Of(PNG) })]) =>
  validateTenantRunnerInput(mediaBrief(ops), { slug: 'acme', tenantPolicies: SP_TENANT });

/** Gateway stand-in. Lists only `drives[slug]`; never answers a sharing-link tool. */
function sharePointGateway(files) {
  const drives = {
    acme: [{ id: 'site-acme', name: 'Corporate', drives: [SP_DRIVE] }],
    other: [{ id: 'site-other', name: 'Other', drives: [OTHER_DRIVE] }],
  };
  const calls = [];
  const client = {
    calls,
    async call(slug, name, args, opts = {}) {
      calls.push({
        slug,
        name,
        args: { ...args },
        actor: opts.actor || null,
        hubAgentAudit: opts.hubAgentAudit || null,
        hubAgentFetch: opts.hubAgentFetch || null,
      });
      if (
        !['sharepoint_list_sites', 'sharepoint_list_drives', 'sharepoint_download_file'].includes(
          name,
        )
      )
        throw new Error(`unexpected tool ${name}`);
      const sites = drives[slug];
      if (!sites) throw new Error(`tool error: tenant ${slug} has no SharePoint`);
      if (name === 'sharepoint_list_sites')
        return sites
          .map((s) => `• ${s.name} id=${s.id} url=https://contoso.sharepoint.com/sites/${s.name}`)
          .join('\n');
      if (name === 'sharepoint_list_drives') {
        const site = sites.find((s) => s.id === args.site_id);
        if (!site) return '(no drives)';
        return site.drives
          .map(
            (id) =>
              `• Docs id=${id} type=documentLibrary url=https://contoso.sharepoint.com/sites/${site.name}/Shared%20Documents`,
          )
          .join('\n');
      }
      const file = files[`${slug}:${args.drive_id}:${args.item_id}`];
      if (!file)
        throw new Error(
          `tool error: Drive ${args.drive_id} belongs to a site that is not on the allowlist for tenant '${slug}'`,
        );
      return file;
    },
  };
  return client;
}

test('sharepoint fetch: no opt-in refuses, and a url or a link is not a stand-in for the opt-in', () => {
  const parsed = parseTenantPolicies({
    acme: [
      {
        repo: 'your-org/content-repo',
        paths: ['site/**'],
        ops: ['fetch'],
        fetchSources: ['sharepoint', 'sharepoint'],
      },
    ],
  });
  assert.deepEqual(parsed.acme[0].fetchSources, ['sharepoint']);
  assert.equal(
    'fetchSources' in parseTenantPolicies({ acme: 'your-org/content-repo' }).acme[0],
    false,
    'legacy entries stay off',
  );
  assert.throws(
    () =>
      parseTenantPolicies({ acme: [{ repo: 'o/r', paths: ['a/**'], fetchSources: ['gdrive'] }] }),
    /fetchSources/,
  );
  assert.throws(
    () =>
      validateTenantRunnerInput(mediaBrief([spOp()]), {
        slug: 'acme',
        tenantPolicies: MEDIA_TENANT,
      }),
    (e) => e.status === 403 && /fetchSources does not include sharepoint/.test(e.message),
  );
  assert.equal(
    validateTenantRunnerInput(mediaBrief([fetchOp()]), {
      slug: 'acme',
      tenantPolicies: MEDIA_TENANT,
    }).task.ops[0].url,
    fetchOp().url,
    'https fetch does not need fetchSources',
  );
  assert.throws(
    () =>
      validateRunnerInput(
        { ...mediaBrief([spOp()]), repo: 'your-org/fleet-repo' },
        { allowedRepos: ['your-org/fleet-repo'] },
      ),
    (e) => e.status === 403 && /fetchSources/.test(e.message),
  );
  const bad = (op, re) =>
    assert.throws(
      () => validateTask({ kind: 'edit', ops: [op] }),
      (e) => e.status === 400 && re.test(e.message),
    );
  bad(
    {
      op: 'fetch',
      path: 'site/media/team/photo.png',
      url: 'https://cdn.example.com/a.png',
      sharepoint: { drive_id: SP_DRIVE, item_id: SP_ITEM },
    },
    /not both/,
  );
  bad({ op: 'fetch', path: 'site/media/team/photo.png' }, /needs a url or sharepoint/);
  bad(
    {
      op: 'fetch',
      path: 'site/media/team/photo.png',
      sharepoint: { drive_id: 'https://contoso.sharepoint.com/:i:/s/x', item_id: SP_ITEM },
    },
    /not a url/,
  );
  bad(
    {
      op: 'fetch',
      path: 'site/media/team/photo.png',
      sharepoint: {
        drive_id: SP_DRIVE,
        item_id: SP_ITEM,
        web_url: 'https://contoso.sharepoint.com/sharing',
      },
    },
    /sharing links are not a source/,
  );
  assert.equal(spInput().task.ops[0].sharepoint.drive_id, SP_DRIVE);
});

test('sharepoint fetch: another tenant drive, a non-image, and an oversize file are refused before a Job exists', async () => {
  const png = spFile('image/png', PNG.length, 'base64', PNG.toString('base64'));
  const refuse = async (
    ops,
    status,
    re,
    { files = { [`acme:${SP_DRIVE}:${SP_ITEM}`]: png } } = {},
  ) => {
    const sharepoint = sharePointGateway(files);
    const { runners, kube, blobs, pool } = mediaBuild({
      routes: {},
      sharepoint,
      tenantPolicies: SP_TENANT,
    });
    await assert.rejects(
      runners.create(spInput(ops), tenantPrincipal, { slug: 'acme' }),
      (e) => e.status === status && re.test(e.message),
      `${status} ${re}`,
    );
    assert.equal(kube.jobs.length, 0);
    assert.equal(blobs.length, 0);
    assert.equal(pool.tables.runners.length, 0);
    assert.ok(
      sharepoint.calls.every((c) => c.slug === 'acme'),
      'calls stay on the brief tenant',
    );
    assert.ok(sharepoint.calls.every((c) => c.name !== 'sharepoint_create_link'));
    return sharepoint;
  };
  const other = await refuse(
    [spOp({ sharepoint: { drive_id: OTHER_DRIVE, item_id: 'item-other' } })],
    403,
    new RegExp(
      `drive ${OTHER_DRIVE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is not a drive of tenant acme`,
    ),
  );
  assert.deepEqual(
    other.calls.map((c) => c.name),
    ['sharepoint_list_sites', 'sharepoint_list_drives'],
    'the other drive is not downloaded',
  );
  const plain = await refuse([spOp()], 415, /text\/plain/, {
    files: { [`acme:${SP_DRIVE}:${SP_ITEM}`]: spFile('text/plain', 5, 'utf-8', 'hello') },
  });
  assert.ok(plain.calls.some((c) => c.name === 'sharepoint_download_file'));
  assert.equal(plain.calls.filter((c) => c.name === 'sharepoint_download_file').length, 1);
  await refuse([spOp()], 413, /10 MiB/, {
    files: {
      [`acme:${SP_DRIVE}:${SP_ITEM}`]: spFile(
        'image/png',
        11 * 1024 * 1024,
        'base64',
        PNG.toString('base64'),
      ),
    },
  });
  await refuse([spOp({ sha256: 'ab'.repeat(32) })], 422, /sha256 mismatch/);
});

test('sharepoint fetch happy path: bytes are checked and stored as a blob; the claim never carries the drive id', async () => {
  const sharepoint = sharePointGateway({
    [`acme:${SP_DRIVE}:${SP_ITEM}`]: spFile(
      'image/png',
      PNG.length,
      'base64',
      PNG.toString('base64'),
    ),
  });
  const { runners, kube, audit, blobs, fetchImpl, pool } = mediaBuild({
    routes: {},
    sharepoint,
    tenantPolicies: SP_TENANT,
  });
  const rec = await runners.create(spInput(), tenantPrincipal, { slug: 'acme' });
  assert.equal(kube.jobs.length, 1);
  assert.equal(fetchImpl.calls.length, 0, 'no https fetch and no sharing link');
  assert.deepEqual(
    sharepoint.calls.map((c) => [c.slug, c.name]),
    [
      ['acme', 'sharepoint_list_sites'],
      ['acme', 'sharepoint_list_drives'],
      ['acme', 'sharepoint_download_file'],
    ],
  );
  assert.deepEqual(sharepoint.calls[2].args, {
    site_id: 'site-acme',
    drive_id: SP_DRIVE,
    item_id: SP_ITEM,
  });
  assert.deepEqual(Buffer.from(blobs[0].base64, 'base64'), PNG);
  assert.deepEqual(rec.task.ops[0], {
    op: 'fetch',
    path: 'site/media/team/photo.png',
    blob: gitBlobSha(PNG),
    size: PNG.length,
    contentType: 'image/png',
    sha256: sha256Of(PNG),
    host: 'sharepoint',
  });
  const claim = await runners.claim(rec.id, { kind: 'runner', runnerId: rec.id, slug: 'acme' });
  const stored = JSON.stringify({
    rec,
    claim: claim.task,
    audit: audit.events,
    row: pool.tables.runners,
  });
  assert.ok(
    !stored.includes(SP_DRIVE) && !stored.includes(SP_ITEM),
    'drive and item ids are not stored',
  );
  assert.ok(!stored.includes('sharepoint.com'), 'no SharePoint URL is stored');
  assert.equal(
    audit.events.find((e) => e.event === 'runner.created').data.media[0].host,
    'sharepoint',
  );
});

test('sharepoint fetch: the turn Microsoft actor is forwarded on the download, and a brief cannot name one', async () => {
  const actor = '00000000-0000-0000-0000-0000000000a1';
  const named = validateTenantRunnerInput(mediaBrief([spOp({ actor })]), {
    slug: 'acme',
    tenantPolicies: SP_TENANT,
  });
  assert.equal(named.task.ops[0].actor, undefined, 'an actor field on the brief is not a source');
  assert.throws(
    () =>
      validateTask({
        kind: 'edit',
        ops: [
          {
            op: 'fetch',
            path: 'site/media/team/photo.png',
            sharepoint: { drive_id: SP_DRIVE, item_id: SP_ITEM, actor },
          },
        ],
      }),
    /actor/,
  );
  const input = validateTenantRunnerInput(mediaBrief([spOp()]), {
    slug: 'acme',
    tenantPolicies: SP_TENANT,
    actor: actor.toUpperCase(),
  });
  assert.equal(input.task.ops[0].actor, actor);
  assert.equal(
    validateTenantRunnerInput(mediaBrief([spOp()]), {
      slug: 'acme',
      tenantPolicies: SP_TENANT,
      actor: 'cynthia',
    }).task.ops[0].actor,
    undefined,
  );
  const sharepoint = sharePointGateway({
    [`acme:${SP_DRIVE}:${SP_ITEM}`]: spFile(
      'image/png',
      PNG.length,
      'base64',
      PNG.toString('base64'),
    ),
  });
  const { runners, audit, pool } = mediaBuild({
    routes: {},
    sharepoint,
    tenantPolicies: SP_TENANT,
  });
  const rec = await runners.create(input, tenantPrincipal, { slug: 'acme' });
  assert.ok(sharepoint.calls.length >= 3);
  assert.ok(
    sharepoint.calls.every((c) => c.actor === actor),
    'list and download run as the turn user',
  );
  assert.equal(sharepoint.calls.find((c) => c.name === 'sharepoint_download_file').actor, actor);
  assert.equal(rec.task.ops[0].actor, undefined, 'the stored op does not keep the actor');
  const stored = JSON.stringify({ rec, audit: audit.events, row: pool.tables.runners });
  assert.ok(!stored.includes(actor), 'the Entra id is not stored');
});

test('sharepoint fetch: a hub agent turn is app-only, own-tenant, and records the audit line', async () => {
  const line = 'Hub agent (Carlos) for Casey';
  assert.throws(
    () =>
      validateTenantRunnerInput(mediaBrief([spOp()]), {
        slug: 'acme',
        tenantPolicies: SP_TENANT,
        actor: 'hub-agent',
      }),
    (e) => e.status === 403 && /audit line/.test(e.message),
  );
  assert.equal(
    validateTenantRunnerInput(mediaBrief([spOp()]), {
      slug: 'acme',
      tenantPolicies: SP_TENANT,
      actor: 'hub-agent-evil',
      hubAgentAudit: line,
    }).task.ops[0].actor,
    undefined,
  );
  const input = validateTenantRunnerInput(mediaBrief([spOp()]), {
    slug: 'acme',
    tenantPolicies: SP_TENANT,
    actor: 'Hub-Agent',
    hubAgentAudit: line,
  });
  assert.equal(input.task.ops[0].actor, 'hub-agent');
  assert.equal(input.hubAgentAudit, line);
  const sharepoint = sharePointGateway({
    [`acme:${SP_DRIVE}:${SP_ITEM}`]: spFile(
      'image/png',
      PNG.length,
      'base64',
      PNG.toString('base64'),
    ),
  });
  const { runners, audit, pool } = mediaBuild({
    routes: {},
    sharepoint,
    tenantPolicies: SP_TENANT,
  });
  const rec = await runners.create(input, tenantPrincipal, { slug: 'acme' });
  assert.ok(sharepoint.calls.every((c) => c.slug === 'acme' && c.actor === 'hub-agent'));
  const download = sharepoint.calls.find((c) => c.name === 'sharepoint_download_file');
  assert.equal(download.actor, 'hub-agent');
  assert.equal(download.hubAgentAudit, line);
  assert.equal(
    download.hubAgentFetch,
    JSON.stringify([{ drive_id: SP_DRIVE, item_id: SP_ITEM, path: 'site/media/team/photo.png' }]),
  );
  assert.ok(
    sharepoint.calls
      .filter((c) => c.name !== 'sharepoint_download_file')
      .every((c) => c.hubAgentFetch == null && c.hubAgentAudit == null),
  );
  assert.equal(rec.task.ops[0].actor, undefined);
  const created = audit.events.find((e) => e.event === 'runner.created');
  assert.equal(created.data.hubAgentAudit, line);
  const stored = JSON.stringify({ rec, audit: audit.events, row: pool.tables.runners });
  assert.ok(
    !stored.includes(SP_DRIVE) && !stored.includes(SP_ITEM),
    'drive and item ids are not stored',
  );
  assert.ok(stored.includes(line));
});

const WORKFLOW_REPO = 'example-org/acme-content';
const contentPolicies = () => parseRepoPolicies({ [WORKFLOW_REPO]: hubPolicyEntry() });
const workflowBrief = (over = {}) => ({
  repo: WORKFLOW_REPO,
  title: 'ci: edit the publish workflow',
  body: `Source: ${WORKFLOW_REPO}:.github/workflows/publish.yml`,
  reason: 'deliberate workflow edit',
  review: false,
  task: {
    kind: 'edit',
    ops: [{ op: 'write', path: '.github/workflows/publish.yml', content: 'name: publish\n' }],
  },
  ...over,
});

test('content-repo policy: missing allowlist is 403; workflow paths are allowed for human and hub-agent; review:false stays false off a workflow', () => {
  const policies = contentPolicies();
  const opts = { allowedRepos: [WORKFLOW_REPO], repoPolicies: policies };
  assert.throws(
    () => validateRunnerInput(workflowBrief(), { ...opts, allowedRepos: [] }),
    (e) => e.status === 403 && /RUNNER_ALLOWED_REPOS/.test(e.message),
  );
  const human = validateRunnerInput(workflowBrief(), { ...opts, principalKind: 'human' });
  const persona = validateRunnerInput(workflowBrief(), { ...opts, principalKind: 'hub-agent' });
  assert.equal(human.review, true, 'a workflow path stores review on');
  assert.equal(persona.review, true);
  assert.equal(human.task.draft, true);
  assert.equal(persona.task.ops[0].path, '.github/workflows/publish.yml');
  const wiki = validateRunnerInput(
    workflowBrief({
      review: false,
      task: { kind: 'edit', ops: [{ op: 'write', path: 'wiki/a.md', content: 'a' }] },
    }),
    { ...opts, principalKind: 'hub-agent' },
  );
  assert.equal(wiki.review, false, 'a non-workflow brief may still pass review: false');
  assert.equal(reviewForcedForWorkflow(wiki.task, policies[CONTENT]), false);
  assert.equal(globNamesWorkflow('**'), false);
  assert.equal(globNamesWorkflow('.github/workflows/**'), true);
  assert.throws(
    () =>
      parseRepoPolicies({
        [WORKFLOW_REPO]: { ...hubPolicyEntry(), readyPaths: ['.github/workflows/**'] },
      }),
    /readyPaths must not name workflow files/,
  );
});

test('claim: workflows write only when the binding policy names a workflow glob and the task may edit those files', async () => {
  const policies = contentPolicies();
  const broad = parseRepoPolicies({
    [WORKFLOW_REPO]: { paths: ['**'], ops: ['write'], principals: ['human', 'hub-agent', 'hub'] },
  });
  const { runners, github } = build({
    config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: policies },
  });
  const humanPrincipal = {
    kind: 'human',
    email: 'casey@example.test',
    client: 'cursor',
    role: 'hub-admin',
    binding: 'hub',
    slug: 'hub',
  };
  const created = await runners.create(
    validateRunnerInput(workflowBrief(), {
      allowedRepos: [WORKFLOW_REPO],
      repoPolicies: policies,
      principalKind: 'human',
    }),
    humanPrincipal,
  );
  await runners.claim(created.id, { kind: 'runner', runnerId: created.id, slug: 'hub' });
  assert.deepEqual(github.scopedTokenBodies[0].permissions, {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
    workflows: 'write',
  });

  const wikiRun = build({
    config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: policies },
  });
  const wiki = await wikiRun.runners.create(
    validateRunnerInput(
      workflowBrief({
        task: { kind: 'edit', ops: [{ op: 'write', path: 'wiki/a.md', content: 'a' }] },
      }),
      { allowedRepos: [WORKFLOW_REPO], repoPolicies: policies, principalKind: 'hub-agent' },
    ),
    agent,
  );
  await wikiRun.runners.claim(wiki.id, { kind: 'runner', runnerId: wiki.id, slug: 'hub' });
  assert.deepEqual(wikiRun.github.scopedTokenBodies[0].permissions, {
    contents: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });

  const star = build({ config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: broad } });
  const touched = await star.runners.create(
    validateRunnerInput(workflowBrief(), {
      allowedRepos: [WORKFLOW_REPO],
      repoPolicies: broad,
      principalKind: 'hub-agent',
    }),
    agent,
  );
  await star.runners.claim(touched.id, { kind: 'runner', runnerId: touched.id, slug: 'hub' });
  assert.equal(
    star.github.scopedTokenBodies[0].permissions.workflows,
    undefined,
    'a catch-all ** does not mint workflows write',
  );
  assert.equal(touched.review, true, 'the workflow path still forces review');

  const llmPolicy = policies[WORKFLOW_REPO];
  assert.deepEqual(
    runnerGithubPermissions({ kind: 'llm', brief: 'edit the workflow' }, llmPolicy).workflows,
    'write',
  );
  assert.equal(
    runnerGithubPermissions({ kind: 'llm', brief: 'edit services' }, llmPolicy, ['services/**'])
      .workflows,
    undefined,
    'ordinary OWNS does not request workflows write',
  );
  assert.equal(
    runnerGithubPermissions({ kind: 'llm', brief: 'edit the workflow' }, llmPolicy, []).workflows,
    'write',
    'empty OWNS is no narrowing',
  );
  assert.equal(
    runnerGithubPermissions({ kind: 'llm', brief: 'edit the workflow' }, llmPolicy, [
      '.github/workflows/**',
    ]).workflows,
    'write',
  );
  assert.equal(
    runnerGithubPermissions({ kind: 'edit', ops: [{ op: 'write', path: 'wiki/a.md' }] }, llmPolicy)
      .workflows,
    undefined,
  );
});

test('claim: a 422 from the GitHub token mint fails the queued runner and reports the card', async () => {
  const policies = contentPolicies();
  const reports = [];
  const { runners, github, kube, audit } = build({
    config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: policies },
    reporter: {
      fire(runner, status, extra) {
        reports.push({ status, runnerStatus: runner.status, error: extra?.error });
      },
    },
  });
  github.mintError = Object.assign(new Error('github scoped installation token -> 422'), {
    status: 422,
  });
  const humanPrincipal = {
    kind: 'human',
    email: 'casey@example.test',
    client: 'cursor',
    role: 'hub-admin',
    binding: 'hub',
    slug: 'hub',
  };
  const created = await runners.create(
    validateRunnerInput(workflowBrief(), {
      allowedRepos: [WORKFLOW_REPO],
      repoPolicies: policies,
      principalKind: 'human',
    }),
    humanPrincipal,
  );
  await assert.rejects(
    runners.claim(created.id, { kind: 'runner', runnerId: created.id, slug: 'hub' }),
    (e) => e.status === 422 && /workflows:write/.test(e.message) && !/ghs_/.test(e.message),
  );
  const row = await runners.get(created.id);
  assert.equal(row.status, 'failed');
  assert.match(row.result.error, /No token was issued/);
  assert.equal(github.scopedTokenBodies.length, 0);
  assert.equal(kube.jobs.length, 1, 'the Job was created before claim');
  assert.equal(reports.at(-1).status, 'failed');
  assert.equal(reports.at(-1).runnerStatus, 'failed');
  assert.ok(audit.events.some((e) => e.event === 'runner.failed'));
  await assert.rejects(
    runners.claim(created.id, { kind: 'runner', runnerId: created.id, slug: 'hub' }),
    (e) => e.status === 409,
  );
});

test('create: a known missing workflows grant fails before the Job', async () => {
  const policies = contentPolicies();
  const reports = [];
  const { runners, github, kube } = build({
    config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: policies },
    reporter: {
      fire(runner, status) {
        reports.push({ status, runnerStatus: runner.status });
      },
    },
  });
  github.grantedPermissions = { contents: 'write', pull_requests: 'write', metadata: 'read' };
  const humanPrincipal = {
    kind: 'human',
    email: 'casey@example.test',
    client: 'cursor',
    role: 'hub-admin',
    binding: 'hub',
    slug: 'hub',
  };
  await assert.rejects(
    runners.create(
      validateRunnerInput(workflowBrief(), {
        allowedRepos: [WORKFLOW_REPO],
        repoPolicies: policies,
        principalKind: 'human',
      }),
      humanPrincipal,
    ),
    (e) => e.status === 422 && /No runner Job was started/.test(e.message),
  );
  assert.equal(kube.jobs.length, 0);
  assert.equal(reports[0].runnerStatus, 'failed');
});

test('markReady refuses a workflow file even when readyPaths is **, and tenant auto-merge still marks publish.yml as other', async () => {
  const policies = parseRepoPolicies({
    [WORKFLOW_REPO]: { ...hubPolicyEntry(), readyPaths: ['**'] },
  });
  const { runners, github } = build({
    config: { ...CFG, allowedRepos: [WORKFLOW_REPO], repoPolicies: policies },
  });
  const input = validateRunnerInput(
    workflowBrief({
      review: true,
      task: { kind: 'edit', ops: [{ op: 'write', path: 'wiki/a.md', content: 'a' }] },
    }),
    { allowedRepos: [WORKFLOW_REPO], repoPolicies: policies, principalKind: 'hub-agent' },
  );
  const rec = await runners.create(input, agent);
  const runner = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, runner);
  github.convertPullRequestToDraft = async () => ({ draft: true, already: true });
  await runners.complete(
    rec.id,
    {
      status: 'succeeded',
      pr: { url: `https://github.com/${WORKFLOW_REPO}/pull/4`, number: 4, branch: '', sha: '' },
      error: '',
      log: '',
    },
    runner,
  );
  github.prFiles = ['.github/workflows/publish.yml'];
  let marked = 0;
  github.markPullRequestReady = async () => {
    marked += 1;
    return { ready: true, already: false };
  };
  await assert.rejects(
    runners.markReady(rec.id, agent),
    (e) => e.status === 403 && /workflow files/.test(e.message) && /a human marks/.test(e.message),
  );
  assert.equal(marked, 0);
  const cls = classifyTenantFiles(['.github/workflows/publish.yml', 'wiki/a.md']);
  assert.deepEqual(cls.other, ['.github/workflows/publish.yml']);
  assert.equal(cls.allRoutine, false);
});

const AXLE = 'brightwire-ai/axle';
const REPAIR_CONTENT = 'example-org/acme-content';
const repairPolicies = parseRepoPolicies({
  [AXLE]: {
    paths: ['**'],
    ops: ['write', 'replace', 'append-line'],
    principals: ['human', 'hub-agent', 'hub'],
    draft: true,
  },
  [REPAIR_CONTENT]: {
    paths: ['**'],
    ops: ['write', 'replace', 'append-line'],
    principals: ['human', 'hub-agent', 'hub'],
    draft: true,
  },
});
const repairMergePolicy = parseMergeClassesPolicy(`
version: 1
defaults:
  unlisted: b
repos:
  ${AXLE}:
    core:
      - .github/**
      - services/control-api/src/auth.js
    b:
      - services/**
      - policies/**
      - "*/tools/**"
      - "*/pack.yaml"
    a:
      - docs/**
`);

function repairBuild(prFiles) {
  const built = build({
    config: {
      ...CFG,
      allowedRepos: [AXLE, REPAIR_CONTENT],
      repoPolicies: repairPolicies,
      mergePolicy: repairMergePolicy,
    },
  });
  built.github.prFiles = prFiles;
  built.github.pullRequest = async (repo, number) => ({
    number,
    title: 'fix',
    body: '',
    author: 'dev',
    state: 'open',
    merged: false,
    draft: false,
    headSha: 'c'.repeat(40),
    headRef: 'fix/checks',
    baseRef: 'release',
    mergeableState: 'clean',
    url: `https://github.com/${repo}/pull/${number}`,
  });
  return built;
}

function repairBrief(repo, path, extra = {}) {
  return {
    repo,
    title: 'fix the check',
    body: `Source: ${repo}:${path}`,
    reason: 'checks failed on a green or yellow pull request',
    pull: 41,
    task: { kind: 'edit', ops: [{ op: 'write', path, content: 'fixed\n' }], draft: true },
    ...extra,
  };
}

function repairInput(repo, path, extra = {}) {
  return validateRunnerInput(repairBrief(repo, path, extra), {
    allowedRepos: [AXLE, REPAIR_CONTENT],
    repoPolicies: repairPolicies,
    principalKind: 'hub-agent',
  });
}

test('pull repair: a hub agent commits onto a green or class a head and a red path or a non-agent caller is refused before a job', async () => {
  const yellow = repairBuild(['docs/runbook.md']);
  const yellowInput = repairInput(AXLE, 'docs/runbook.md');
  assert.equal(yellowInput.pull, 41);
  assert.equal(
    yellowInput.task.draft,
    true,
    'the repo policy still marks a new brief draft before the repair pin',
  );
  const rec = await yellow.runners.create(yellowInput, agent);
  assert.equal(rec.branch, 'fix/checks');
  assert.equal(rec.base, 'release');
  assert.equal(rec.task.draft, undefined, 'a repair does not demote a ready pull request to draft');
  assert.equal(yellow.kube.jobs.length, 1);
  const repair = yellow.audit.events.find((e) => e.event === 'runner.repair');
  assert.equal(repair.actor, 'hub-agent:deployment');
  assert.equal(repair.data.pull, 41);
  assert.equal(repair.data.branch, 'fix/checks');
  assert.equal(repair.data.base, 'release');
  assert.equal(repair.data.colour, 'yellow');
  assert.equal(repair.data.mergeClass, 'a');
  assert.equal(repair.data.persona, 'deployment');
  assert.ok(yellow.audit.events.some((e) => e.event === 'runner.created' && e.subject === rec.id));

  const green = repairBuild(['wiki/page.md']);
  const greenRec = await green.runners.create(repairInput(REPAIR_CONTENT, 'wiki/page.md'), agent);
  assert.equal(greenRec.branch, 'fix/checks');
  const greenAudit = green.audit.events.find((e) => e.event === 'runner.repair');
  assert.equal(greenAudit.data.colour, 'green');
  assert.equal(greenAudit.data.mergeClass, 'green');

  for (const [files, path] of [
    [['.github/workflows/ci.yml'], '.github/workflows/ci.yml'],
    [['policies/delegation.yaml'], 'policies/delegation.yaml'],
    [['services/control-api/src/auth.js'], 'services/control-api/src/auth.js'],
    [['docs/runbook.md'], 'policies/delegation.yaml'],
    [['docs/runbook.md'], 'hub/tools/allow.json'],
    [['docs/runbook.md'], 'hub/pack.yaml'],
    [[], 'docs/runbook.md'],
  ]) {
    const denied = repairBuild(files);
    await assert.rejects(
      denied.runners.create(repairInput(AXLE, path), agent),
      (e) => e.status === 403 && /red/.test(e.message),
      `${files.join(',') || '(empty)'} + ${path}`,
    );
    assert.equal(denied.kube.jobs.length, 0, path);
  }

  const llm = repairBuild(['docs/runbook.md']);
  await assert.rejects(
    llm.runners.create(
      { ...repairInput(AXLE, 'docs/runbook.md'), task: { kind: 'llm', brief: 'x'.repeat(40) } },
      agent,
    ),
    (e) => e.status === 403 && /edit task/.test(e.message),
  );
  assert.equal(llm.kube.jobs.length, 0);

  const callers = repairBuild(['docs/runbook.md']);
  const pinned = repairInput(AXLE, 'docs/runbook.md');
  for (const who of [
    { kind: 'tenant', slug: 'canary', persona: 'owner' },
    { kind: 'hub', slug: null },
    {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'casey@example.test',
      slug: 'hub',
      client: 'cursor',
    },
  ]) {
    await assert.rejects(
      callers.runners.create(pinned, who),
      (e) => e.status === 403 && /hub-agent action/.test(e.message),
      who.kind,
    );
  }
  assert.equal(callers.kube.jobs.length, 0);

  const fresh = repairBuild(['docs/runbook.md']);
  const opened = await fresh.runners.create(
    repairInput(AXLE, 'docs/runbook.md', { pull: undefined }),
    agent,
  );
  assert.match(opened.branch, /^runner\//);
  assert.equal(opened.task.draft, true, 'a brief without pull stays a draft under the repo policy');
  assert.equal(
    fresh.audit.events.some((e) => e.event === 'runner.repair'),
    false,
  );
});

test('preview push: pullRequest false is only site-preview/<slug> on the content repo, and a success is a push with no PR', async () => {
  const slug = 'tenant-d';
  const repo = 'your-org/content-repo';
  const branch = previewBranch(slug);
  const tenantPolicies = { [slug]: [{ repo, paths: ['site/**'], ops: ['write'] }] };
  const tenantRepos = { [slug]: repo };
  const { audit, github, reviews, runners } = build({
    config: { ...CFG, allowedRepos: [repo], tenantPolicies, tenantRepos },
  });
  const tenant = { kind: 'tenant', slug, persona: 'engineering' };
  const opts = { slug, tenantPolicies, maxTimeoutSeconds: 1800 };
  const task = {
    kind: 'edit',
    ops: [{ op: 'write', path: 'site/pages/index.astro', content: '<p>hi</p>' }],
  };
  const brief = (over = {}) =>
    validateTenantRunnerInput(
      {
        title: 'site: tweak the hero',
        body: 'copy',
        reason: 'dev site iteration',
        branch,
        pullRequest: false,
        task,
        ...over,
      },
      opts,
    );

  assert.throws(() => brief({ branch: 'main' }), /differ from base/);
  assert.throws(() => brief({ pullRequest: 'no' }), /pullRequest must be boolean/);
  assert.throws(
    () =>
      assertDirectPreviewBrief({
        slug,
        repo,
        branch: 'refs/tags/site-v1',
        contentRepo: repo,
        pullRequest: false,
      }),
    /site-preview\/tenant-d/,
  );
  assert.throws(
    () =>
      assertDirectPreviewBrief({
        slug,
        repo: 'brightwire-ai/other',
        branch,
        contentRepo: repo,
        pullRequest: false,
      }),
    /content repository/,
  );
  assert.doesNotThrow(() =>
    assertDirectPreviewBrief({ slug, repo, branch, contentRepo: repo, pullRequest: true }),
  );

  await assert.rejects(
    runners.create(
      validateTenantRunnerInput(
        { title: 'site: tweak the hero', reason: 'dev site iteration', pullRequest: false, task },
        opts,
      ),
      tenant,
      { slug },
    ),
    (e) => e.status === 400 && /site-preview\/tenant-d/.test(e.message),
    'omitting the branch must not fall through to runner/<id>',
  );
  await assert.rejects(
    runners.create(brief({ branch: 'runner/abcd1234' }), tenant, { slug }),
    (e) => e.status === 400 && /site-preview\/tenant-d/.test(e.message),
  );

  const created = await runners.create(brief(), tenant, { slug });
  assert.equal(created.branch, branch);
  assert.equal(created.pullRequest, false);
  assert.equal(created.review, false);
  assert.equal(audit.events.find((e) => e.event === 'runner.created').data.pullRequest, false);

  const other = await runners.create(
    brief({ card: 'https://boards.example.test/cards/42', title: 'site: follow-up tweak' }),
    tenant,
    { slug },
  );
  assert.equal(other.branch, branch, 'the preview branch is shared across cards');

  const principal = { kind: 'runner', runnerId: created.id, slug };
  const claimed = await runners.claim(created.id, principal);
  assert.equal(claimed.pullRequest, false);
  assert.deepEqual(
    github.scopedTokenBodies.at(-1).permissions,
    { contents: 'write', pull_requests: 'write', metadata: 'read' },
    'the token is not widened',
  );

  const sha = 'abc1234def5678';
  await assert.rejects(
    runners.complete(
      created.id,
      validateRunnerResultInput({
        status: 'succeeded',
        pr: { url: `https://github.com/${repo}/pull/1`, number: 1 },
      }),
      principal,
    ),
    (e) => e.status === 400 && /does not open a pull request/.test(e.message),
  );
  await assert.rejects(
    runners.complete(
      created.id,
      validateRunnerResultInput({ status: 'succeeded', push: { sha, ref: 'main' } }),
      principal,
    ),
    (e) => e.status === 400,
  );
  const done = await runners.complete(
    created.id,
    validateRunnerResultInput({ status: 'succeeded', push: { sha, ref: branch } }),
    principal,
  );
  assert.equal(done.status, 'succeeded');
  assert.equal(done.pr, null);
  const ok = audit.events.find((e) => e.event === 'runner.succeeded' && e.subject === created.id);
  assert.equal(ok.data.pr, null);
  assert.equal(ok.data.sha, sha);
  assert.equal(ok.data.ref, branch);
  await new Promise((r) => setImmediate(r));
  assert.equal(reviews.requested.length, 0, 'a preview push does not request a review');

  const prBrief = validateTenantRunnerInput(
    { title: 'site: keep the PR path', reason: 'dev site iteration', task },
    opts,
  );
  const prRun = await runners.create(prBrief, tenant, { slug });
  assert.notEqual(prRun.pullRequest, false);
  const prPrincipal = { kind: 'runner', runnerId: prRun.id, slug };
  await runners.claim(prRun.id, prPrincipal);
  await assert.rejects(
    runners.complete(
      prRun.id,
      validateRunnerResultInput({ status: 'succeeded', push: { sha, ref: branch } }),
      prPrincipal,
    ),
    (e) => e.status === 400 && /only for a site-preview/.test(e.message),
  );
});

test('silence marks and card OWNS versus runner path policy', () => {
  assert.deepEqual([...SILENCE_MARKS_SECONDS], [300, 600]);
  assert.equal(silenceCheckDue(299), null);
  assert.equal(silenceCheckDue(300), 300);
  assert.equal(silenceCheckDue(599), 300);
  assert.equal(silenceCheckDue(600), 600);
  assert.equal(silenceCheckDue(601, { noted: true }), null);
  assert.equal(silenceCheckDue(Number.NaN), null);
  const openapi = 'services/control-api/openapi.yaml';
  assert.deepEqual(ownsOutsidePolicy([openapi], ['docs/**']), [openapi]);
  assert.deepEqual(ownsOutsidePolicy(['services/control-api/**'], ['docs/**']), [
    'services/control-api/**',
  ]);
  assert.deepEqual(ownsOutsidePolicy(['docs/plan/**'], ['docs/**']), []);
  assert.deepEqual(ownsOutsidePolicy(['**'], ['docs/**']), ['**']);
  assert.deepEqual(ownsOutsidePolicy([], ['docs/**']), []);
  assert.deepEqual(
    ownsOutsidePolicy([openapi], null),
    [],
    'null policy paths are the whole repository',
  );
  assert.deepEqual(ownsOutsidePolicy([openapi], []), [openapi]);
  assert.doesNotThrow(() => assertOwnsInsidePolicy(['docs/**'], ['docs/**']));
  assert.throws(
    () => assertOwnsInsidePolicy([openapi], ['docs/**']),
    (e) =>
      e.status === 403 &&
      /refused before a job was started/.test(e.message) &&
      /docs\/\*\*/.test(e.message),
  );
  assert.throws(
    () => assertOwnsInsidePolicy(['docs/a.md'], []),
    (e) => e.status === 403 && /\(none\)/.test(e.message),
  );
});

test('create refuses card OWNS outside the llm path policy before a row or a Job', async () => {
  const repo = 'brightwire-ai/axle';
  const policies = { [repo]: { paths: ['docs/**'], ops: ['write'] } };
  const opts = { allowedRepos: [repo], llmEnabled: true, repoPolicies: policies };
  const body = {
    repo,
    title: 'add a cancel route',
    reason: 'the card asked for a cancel route',
    body: 'Sources: brightwire-ai/axle:docs/plan/note.md\n',
    budget_usd: 2,
    task: { kind: 'llm', brief: 'x'.repeat(40) },
  };
  const { kube, pool, runners } = build({
    config: { ...CFG, allowedRepos: [repo], llm: { enabled: true }, repoPolicies: policies },
  });
  const outside = validateRunnerInput(body, opts);
  outside.owns = ['services/control-api/openapi.yaml'];
  assert.deepEqual(outside.task.paths, ['docs/**']);
  await assert.rejects(
    runners.create(outside, { kind: 'hub' }),
    (e) =>
      e.status === 403 &&
      /openapi\.yaml/.test(e.message) &&
      /refused before a job was started/.test(e.message),
  );
  assert.equal(kube.jobs.length, 0);
  assert.equal(pool.tables.runners.length, 0);
  const allowed = validateRunnerInput(body, opts);
  allowed.owns = ['docs/plan/**'];
  const rec = await runners.create(allowed, { kind: 'hub' });
  assert.equal(rec.status, 'queued');
  assert.deepEqual(rec.owns, ['docs/plan/**']);
  assert.equal(kube.jobs.length, 1);
  const empty = validateRunnerInput(body, opts);
  assert.deepEqual(empty.owns, []);
  const whole = await runners.create(empty, { kind: 'hub' });
  assert.equal(
    whole.status,
    'queued',
    'empty OWNS is the policy paths alone and is not refused here',
  );
});

test('cancel is hub-only: deletes the Job, leaves the branch and pull request, invalidates the bootstrap', async () => {
  const posts = [];
  const comments = [];
  const chat = {
    enabled: true,
    post(text, extra) {
      posts.push({ text, extra });
      return Promise.resolve();
    },
  };
  const client = {
    async call(_slug, name, args) {
      comments.push({ name, text: args.text });
      return { id: 'c1' };
    },
  };
  const built = build({ chat });
  const { pool, audit, kube, github, runners } = built;
  runners.reporter = new RunnerReporter({ client, audit });
  const input = validateRunnerInput(
    { ...INPUT, card: 'https://boards.example.test/cards/1869359967958467778' },
    { allowedRepos: CFG.allowedRepos },
  );
  const rec = await runners.create(input, agent);
  const boot = kube.jobs[0].manifest.spec.template.spec.containers[0].env.find(
    (e) => e.name === 'RUNNER_BOOTSTRAP_TOKEN',
  ).value;
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  const pr = {
    url: 'https://github.com/your-org/fleet-repo/pull/9',
    number: 9,
    branch: rec.branch,
    sha: 'abc1234',
  };
  await pool.query('UPDATE runners SET pr = $2 WHERE id = $1', [rec.id, JSON.stringify(pr)]);
  const githubCalls = [];
  for (const name of Object.getOwnPropertyNames(Object.getPrototypeOf(github))) {
    if (name === 'constructor' || typeof github[name] !== 'function') continue;
    const fn = github[name];
    github[name] = function (...args) {
      githubCalls.push(name);
      return fn.apply(this, args);
    };
  }
  await assert.rejects(
    runners.cancel(rec.id, { kind: 'tenant', slug: 'canary' }),
    (e) => e.status === 403 && /tenant tokens cannot cancel runners/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, principal),
    (e) => e.status === 403 && /bootstrap tokens cannot cancel runners/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, agent),
    (e) => e.status === 403 && /hub token required/.test(e.message),
  );
  await assert.rejects(
    runners.cancel(rec.id, {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      email: 'casey@brightwire.ai',
    }),
    (e) => e.status === 403 && /hub token required/.test(e.message),
  );
  await assert.rejects(
    runners.cancel('00000000-0000-4000-8000-000000000000', { kind: 'hub' }),
    (e) => e.status === 404,
  );
  assert.equal(kube.deletedJobs.length, 0);
  assert.equal((await runners.get(rec.id)).status, 'running');
  const done = await runners.cancel(rec.id, { kind: 'hub' });
  assert.equal(done.status, 'cancelled');
  assert.equal(done.branch, rec.branch);
  assert.deepEqual(done.pr, pr);
  assert.equal(done.result.error, 'cancelled by hub');
  assert.deepEqual(kube.deletedJobs, [`runners/${rec.jobName}`]);
  assert.equal(await runners.lookupBootstrap(sha256Hex(boot)), null);
  assert.deepEqual(githubCalls, [], 'cancel does not delete a branch or close a pull request');
  const ev = audit.events.find((e) => e.event === 'runner.cancelled');
  assert.equal(ev.actor, 'hub');
  assert.equal(ev.subject, rec.id);
  assert.equal(ev.data.branch, rec.branch);
  assert.equal(posts.filter((p) => p.text.includes('cancelled')).length, 1);
  const again = await runners.cancel(rec.id, { kind: 'hub' });
  assert.equal(again.status, 'cancelled');
  assert.equal(again.id, rec.id);
  assert.equal(again.result.error, 'cancelled by hub');
  assert.equal(again.branch, rec.branch);
  assert.equal(kube.deletedJobs.length, 1, 'a second cancel does not delete the Job again');
  assert.equal(
    audit.events.filter((e) => e.event === 'runner.cancelled').length,
    1,
    'a second cancel does not write another audit line',
  );
  assert.equal(posts.filter((p) => p.text.includes('cancelled')).length, 1);
  for (const [idx, status] of ['succeeded', 'failed', 'timed-out'].entries()) {
    const other = await runners.create(
      { ...input, cardId: String(BigInt(input.cardId) + BigInt(idx + 1)) },
      agent,
    );
    await pool.query(
      'UPDATE runners SET status = $2, completed_at = now(), bootstrap_hash = NULL WHERE id = $1',
      [other.id, status],
    );
    await assert.rejects(
      runners.cancel(other.id, { kind: 'hub' }),
      (e) => e.status === 409 && new RegExp(`already ${status}`).test(e.message),
    );
    assert.equal((await runners.get(other.id)).status, status);
  }
  await new Promise((r) => setImmediate(r));
  assert.ok(comments.some((c) => c.text.includes('state: **cancelled**')));
  assert.equal(
    comments.filter((c) => c.text.startsWith('## SWEEP')).length,
    0,
    'cancel uses the terminal report, not a second sweep note',
  );
});

test('a silent runner is noted once; timeout and path-policy failure are posted immediately', async () => {
  const posts = [];
  const comments = [];
  const chat = {
    enabled: true,
    post(text, extra) {
      posts.push(text);
      return Promise.resolve({ extra });
    },
  };
  const client = {
    fail: null,
    async call(_slug, name, args) {
      if (this.fail) throw this.fail;
      comments.push({ name, text: args.text, cardId: args.cardId });
      return { id: `c${comments.length}` };
    },
  };
  const built = build({ chat });
  const { pool, audit, kube, runners } = built;
  runners.reporter = new RunnerReporter({ client, audit });
  const card = 'https://boards.example.test/cards/1869359967958467778';
  const input = validateRunnerInput({ ...INPUT, card }, { allowedRepos: CFG.allowedRepos });
  const running = await runners.create(input, agent);
  const createdAt = pool.tables.runners[0].created_at.getTime();
  await runners.claim(running.id, { kind: 'runner', runnerId: running.id, slug: 'hub' });
  const withPr = await runners.create(
    validateRunnerInput(
      { ...INPUT, card: 'https://boards.example.test/cards/1869359967958467779' },
      { allowedRepos: CFG.allowedRepos },
    ),
    agent,
  );
  await pool.query('UPDATE runners SET pr = $2 WHERE id = $1', [
    withPr.id,
    JSON.stringify({
      url: 'https://github.com/your-org/fleet-repo/pull/4',
      number: 4,
      branch: withPr.branch,
      sha: 'abc1234',
    }),
  ]);
  const notes = () =>
    comments.filter((c) => typeof c.text === 'string' && c.text.startsWith('## SWEEP RUNNER'));
  pool.now = createdAt + 4 * 60 * 1000;
  assert.equal(await runners.sweep(), 0);
  assert.equal(notes().length, 0);
  client.fail = new Error('gateway down');
  pool.now = createdAt + 6 * 60 * 1000;
  assert.equal(await runners.sweep(), 0);
  assert.equal(notes().length, 0);
  assert.equal(
    audit.events.filter((e) => e.event === 'runner.note-failed' && e.subject === running.id).length,
    1,
  );
  assert.equal(posts.filter((t) => t.includes('still running')).length, 1);
  assert.equal(
    pool.tables.runners.find((r) => r.id === running.id).silence_noted_at ?? null,
    null,
    'a failed card post is retried',
  );
  client.fail = null;
  pool.now = createdAt + 11 * 60 * 1000;
  assert.equal(await runners.sweep(), 0);
  assert.equal(notes().length, 1);
  assert.match(notes()[0].text, /still running with no pull request, 11 minutes/);
  assert.match(notes()[0].text, /No turn was started/);
  assert.doesNotMatch(notes()[0].text, /## REPORT/);
  assert.equal(
    posts.filter((t) => t.includes('still running')).length,
    1,
    'the hub chat line is not repeated',
  );
  assert.ok(pool.tables.runners.find((r) => r.id === running.id).silence_noted_at);
  assert.equal(
    notes().filter((c) => c.text.includes(withPr.id.slice(0, 8))).length,
    0,
    'a runner that already has a pull request is skipped',
  );
  pool.now = createdAt + 12 * 60 * 1000;
  assert.equal(await runners.sweep(), 0);
  assert.equal(notes().length, 1);

  pool.now = null;
  const stale = await runners.create(
    validateRunnerInput(
      { ...INPUT, card: 'https://boards.example.test/cards/1869359967958467780' },
      { allowedRepos: CFG.allowedRepos },
    ),
    agent,
  );
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(
    await runners.sweep(),
    3,
    'the silent runner, the one with a PR, and the new one are all past the timeout',
  );
  const timeoutNotes = notes().filter((c) => c.text.includes('no result within timeout'));
  assert.ok(timeoutNotes.length >= 1);
  assert.ok(posts.some((t) => t.includes('timed out') && t.includes(stale.id.slice(0, 8))));
  assert.ok(kube.deletedJobs.includes(`runners/${stale.jobName}`));

  const fresh = await runners.create(
    validateRunnerInput(
      { ...INPUT, card: 'https://boards.example.test/cards/1869359967958467781' },
      { allowedRepos: CFG.allowedRepos },
    ),
    agent,
  );
  const pathError = `diff outside the allowed paths (OWNS / repo policy), checkout reverted: services/control-api/openapi.yaml token ghs_${'a'.repeat(20)}`;
  await runners.claim(fresh.id, { kind: 'runner', runnerId: fresh.id, slug: 'hub' });
  const failed = await runners.complete(
    fresh.id,
    validateRunnerResultInput({ status: 'failed', error: pathError, log: '' }),
    { kind: 'runner', runnerId: fresh.id, slug: 'hub' },
  );
  assert.equal(failed.status, 'failed');
  const failureNote = notes().find(
    (c) => c.text.includes(fresh.id.slice(0, 8)) && c.text.includes('openapi.yaml'),
  );
  assert.ok(failureNote);
  assert.match(failureNote.text, /outside the allowed paths/);
  assert.doesNotMatch(failureNote.text, /ghs_a/);
  assert.equal(
    kube.deletedJobs.includes(`runners/${fresh.jobName}`),
    false,
    'a failed result does not delete the Job',
  );
});

test('remainingRunSeconds: queue time comes out of the run timeout', () => {
  const created = new Date('2026-12-03T05:20:57Z');
  assert.equal(remainingRunSeconds(created, 3600, created.getTime()), 3600);
  assert.equal(remainingRunSeconds(created, 3600, created.getTime() + 82_000), 3518);
  assert.equal(remainingRunSeconds(created.toISOString(), 1800, created.getTime() + 157_400), 1643);
  assert.equal(remainingRunSeconds(created, 600, created.getTime() + 900_000), 1, 'never below 1');
  assert.equal(
    remainingRunSeconds(created, 600, created.getTime() - 5_000),
    600,
    'clock skew keeps the full timeout',
  );
  assert.equal(
    remainingRunSeconds(null, 600, Date.now()),
    600,
    'unknown createdAt keeps the full timeout',
  );
  assert.equal(remainingRunSeconds(created, null, Date.now()), null);
});

test('claim: timeoutSeconds is what is left of the run, so the coder stops before the sweep', async () => {
  let clock = Date.now();
  const { runners, pool } = build({ now: () => clock });
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const createdAt = pool.tables.runners.find((r) => r.id === rec.id).created_at.getTime();
  const total = rec.timeoutSeconds || CFG.timeoutSeconds;
  clock = createdAt + 150_000; // 2.5 min waiting for the pod
  const claimed = await runners.claim(rec.id, { kind: 'runner', runnerId: rec.id, slug: 'hub' });
  assert.equal(claimed.timeoutSeconds, total - 150);
});

const CODING_RUN_ID = '01234567-89ab-4cde-8fab-0123456789ab';
const CODING_TURN_USAGE = {
  requests: 3,
  failed: 1,
  promptTokens: 150,
  completionTokens: 30,
  totalTokens: 180,
  cost: 'unknown',
};
const RESULT_PR = {
  url: 'https://github.com/example-org/fleet/pull/9',
  number: 9,
  branch: 'runner/01234567',
  sha: 'abcdef1',
};

function stampRunId(pool, id) {
  const row = pool.tables.runners.find((r) => r.id === id);
  row.task = { ...row.task, runId: CODING_RUN_ID };
}

async function appendCodingTurns(audit, slug) {
  await audit.append({
    slug,
    event: 'runner.coding-turn',
    data: {
      runId: CODING_RUN_ID,
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    },
  });
  await audit.append({
    slug,
    event: 'runner.coding-turn',
    data: {
      runId: CODING_RUN_ID,
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    },
  });
  await audit.append({
    slug,
    event: 'runner.coding-turn-failed',
    data: { runId: CODING_RUN_ID },
  });
}

test('a completed run stores coding-turn usage and passes it to the card report', async () => {
  const fired = [];
  const reporter = { fire: (runner, state, extra) => fired.push({ runner, state, extra }) };
  const { pool, audit, runners } = build({ reporter });
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  stampRunId(pool, rec.id);
  await appendCodingTurns(audit, rec.slug);
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({ status: 'succeeded', pr: { ...RESULT_PR, branch: rec.branch } }),
    principal,
  );
  assert.deepEqual(done.result.usage, CODING_TURN_USAGE);
  assert.deepEqual(fired.find((x) => x.state === 'succeeded').extra.usage, CODING_TURN_USAGE);
});

test('an audit read error still completes and times out, both without usage', async () => {
  const fired = [];
  const reporter = { fire: (runner, state, extra) => fired.push({ runner, state, extra }) };
  const { pool, audit, runners } = build({ reporter });
  audit.eventsForRun = async () => {
    throw new Error('audit down');
  };
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  stampRunId(pool, rec.id);
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({ status: 'succeeded', pr: { ...RESULT_PR, branch: rec.branch } }),
    principal,
  );
  assert.equal(done.status, 'succeeded');
  assert.equal('usage' in done.result, false);
  const succeeded = fired.find((x) => x.state === 'succeeded');
  assert.ok(succeeded);
  assert.equal('usage' in succeeded.extra, false);

  const swept = [];
  const second = build({
    reporter: { fire: (runner, state, extra) => swept.push({ runner, state, extra }) },
  });
  second.audit.eventsForRun = async () => {
    throw new Error('audit down');
  };
  const rec2 = await second.runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  stampRunId(second.pool, rec2.id);
  second.pool.now = Date.now() + 1801 * 1000;
  assert.equal(await second.runners.sweep(), 1);
  const timed = await second.runners.get(rec2.id);
  assert.equal(timed.status, 'timed-out');
  assert.deepEqual(timed.result, { error: 'no result within timeout' });
  const timeout = swept.find((x) => x.state === 'timed-out');
  assert.ok(timeout);
  assert.equal('usage' in timeout.extra, false);
});

test('a run id with no coding turn stores and reports exactly as before', async () => {
  const fired = [];
  const reporter = { fire: (runner, state, extra) => fired.push({ runner, state, extra }) };
  const { pool, runners } = build({ reporter });
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  stampRunId(pool, rec.id);
  const principal = { kind: 'runner', runnerId: rec.id, slug: 'hub' };
  await runners.claim(rec.id, principal);
  const done = await runners.complete(
    rec.id,
    validateRunnerResultInput({ status: 'succeeded', pr: { ...RESULT_PR, branch: rec.branch } }),
    principal,
  );
  assert.equal('usage' in done.result, false);
  const succeeded = fired.find((x) => x.state === 'succeeded');
  assert.ok(succeeded);
  assert.equal('usage' in succeeded.extra, false);
});

test('a timed-out run stores coding-turn usage and passes it to the card report', async () => {
  const fired = [];
  const reporter = { fire: (runner, state, extra) => fired.push({ runner, state, extra }) };
  const { pool, audit, runners } = build({ reporter });
  const rec = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  stampRunId(pool, rec.id);
  await appendCodingTurns(audit, rec.slug);
  pool.now = Date.now() + 1801 * 1000;
  assert.equal(await runners.sweep(), 1);
  const timed = await runners.get(rec.id);
  assert.deepEqual(timed.result, { error: 'no result within timeout', usage: CODING_TURN_USAGE });
  assert.deepEqual(fired.find((x) => x.state === 'timed-out').extra.usage, CODING_TURN_USAGE);
});

test('refreshGithubToken: a runner that was never claimed is 409, and a 422 mint leaves it running', async () => {
  const { github, runners } = build();
  const created = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const queuedPrincipal = { kind: 'runner', runnerId: created.id, slug: 'hub' };
  await assert.rejects(
    runners.refreshGithubToken(created.id, queuedPrincipal),
    (e) => e.status === 409,
  );

  const running = await runners.create(
    validateRunnerInput(INPUT, { allowedRepos: CFG.allowedRepos }),
    agent,
  );
  const principal = { kind: 'runner', runnerId: running.id, slug: 'hub' };
  await runners.claim(running.id, principal);
  github.mintError = Object.assign(new Error('github scoped installation token -> 422'), {
    status: 422,
  });
  await assert.rejects(runners.refreshGithubToken(running.id, principal), (e) => e.status === 422);
  assert.equal((await runners.get(running.id)).status, 'running');
});

// Unit 8 (docs/plan/pstack-practices-plan.md section 4.4). Enforcement is gated
// on softwareFactory.enabled && softwareFactory.playbooks (SF_PLAYBOOKS, default false).
const CLASS_CARD = 'https://boards.example.test/cards/80';
const CLASS_NOTE = 'Note the runner flow in the runbook so operators can follow it.';
const PLAYBOOKS_ON = { enabled: true, playbooks: true };

function classCard(brief) {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    `repo: ${CFG.allowedRepos[0]}`,
    'base: main',
    '## VERIFY',
    '- the note is present',
    '## BUDGET',
    'budget_usd: 2',
    'runner: coding',
  ].join('\n');
}

function classRig(brief, opts = { softwareFactory: PLAYBOOKS_ON }) {
  const softwareFactory = opts.softwareFactory;
  const pool = new MemPool();
  const kube = new FakeKube();
  const runners = new Runners({
    pool,
    kube,
    audit: new FakeAudit(),
    github: new FakeGitHubApp(),
    cards: {
      async call(_slug, tool) {
        if (tool !== 'planka_get_card') throw new Error(tool);
        return { item: { id: '80', description: classCard(brief) } };
      },
    },
    jobTemplate: TEMPLATE,
    config: {
      ...CFG,
      llm: { enabled: true },
      ...(softwareFactory !== undefined ? { softwareFactory } : {}),
    },
  });
  return { pool, kube, runners };
}

async function classRefused(brief, re) {
  const { runners, pool, kube } = classRig(brief);
  await assert.rejects(
    () => runners.dispatchCard({ card: CLASS_CARD }, agent),
    (err) => err.status === 400 && re.test(err.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);
}

async function classAccepted(brief, opts) {
  const { runners, pool, kube } = classRig(brief, opts);
  const created = await runners.dispatchCard({ card: CLASS_CARD }, agent);
  assert.equal(created.pullRequest, true);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
  return created;
}

test('POST /api/runners: Class/Playbook check is skipped when SF_PLAYBOOKS is off', async () => {
  for (const sf of [
    undefined,
    { enabled: false, playbooks: false },
    { enabled: false, playbooks: true },
    { enabled: true, playbooks: false },
  ]) {
    const created = await classAccepted(CLASS_NOTE, { softwareFactory: sf });
    assert.equal(created.status, 'queued');
  }
});

test('POST /api/runners: pullRequest true with no Class line creates no job when SF_PLAYBOOKS is on', async () => {
  await classRefused(CLASS_NOTE, /Class line/);
  await classRefused(`${CLASS_NOTE}\nPlaybook: feature`, /Class line/);
  await classRefused(`${CLASS_NOTE}\nClass:`, /Class line/);
});

test('POST /api/runners: a Class line with no valid Playbook creates no job when SF_PLAYBOOKS is on', async () => {
  await classRefused(`${CLASS_NOTE}\nClass: core`, /Playbook/);
  await classRefused(`${CLASS_NOTE}\nClass: core\nPlaybook: refactoring`, /Playbook/);
  await classRefused(`${CLASS_NOTE}\nClass: core\nPlaybook: Feature`, /Playbook/);
  await classRefused(`${CLASS_NOTE}\nClass: core\nPlaybook: investigation`, /Playbook/);
});

test('POST /api/runners: feature, refactor, and babysit are accepted with Class and Playbook', async () => {
  for (const playbook of ['feature', 'refactor', 'babysit']) {
    const created = await classAccepted(`${CLASS_NOTE}\nClass: core\nPlaybook: ${playbook}`);
    assert.equal(created.status, 'queued');
  }
});

test('POST /api/runners: a bug-fix body is accepted with a failing command or a waiver', async () => {
  const head = `${CLASS_NOTE}\nClass: core\nPlaybook: bug-fix`;
  await classAccepted(
    `${head}\n## ACCEPTANCE\n- node --test services/control-api/test/runners.test.js`,
  );
  await classAccepted(
    `${head}\n## ACCEPTANCE\n- \`node --test services/control-api/test/runners.test.js\``,
  );
  await classAccepted(`${head}\n## ACCEPTANCE\n- cd services/control-api && npm test`);
  await classAccepted(`${head}\nrepro: recorded https://github.com/example-org/axle/issues/1575`);
  await classAccepted(
    `${head}\n- repro: recorded\nhttps://github.com/example-org/axle/issues/1575`,
  );
  await classAccepted(`${head}\nno-automated-repro: the race only shows up in production metrics`);
  await classAccepted(`${head}\n- no-automated-repro: requires live hardware device`);
});

test('POST /api/runners: a bug-fix body without a failing command or a waiver creates no job', async () => {
  const head = `${CLASS_NOTE}\nClass: core\nPlaybook: bug-fix`;
  await classRefused(`${head}\n## ACCEPTANCE\n- the note is easier to follow`, /failing command/);
  await classRefused(`${head}\nrepro: recorded see the thread`, /failing command/);
  await classRefused(
    `${head}\nrepro: recorded\nCard: https://boards.example.test/cards/80`,
    /failing command/,
  );
  await classRefused(`${head}\nno-automated-repro`, /failing command/);
  await classRefused(
    `${head}\nWe discussed no-automated-repro: it was mentioned in prose only.`,
    /failing command/,
  );
  await classRefused(
    `${head}\nEarlier notes mention repro: recorded https://github.com/example-org/axle/issues/1`,
    /failing command/,
  );
});

test('assertPullRequestBrief ignores fenced code blocks', () => {
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: 'Example:\n```markdown\nClass: core\nPlaybook: feature\n```',
      }),
    (err) => err.status === 400 && /Class line/.test(err.message),
  );
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: 'Class: core\n~~~\nPlaybook: feature\n~~~',
      }),
    (err) => err.status === 400 && /Playbook/.test(err.message),
  );
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: [
          'Class: core',
          'Playbook: bug-fix',
          '```markdown',
          '## ACCEPTANCE',
          '- node --test services/control-api/test/runners.test.js',
          'no-automated-repro: quoted example only',
          'repro: recorded https://github.com/example-org/axle/issues/1',
          '```',
        ].join('\n'),
      }),
    (err) => err.status === 400 && /failing command/.test(err.message),
  );
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: [
          'Class: core',
          'Playbook: bug-fix',
          'repro: recorded',
          '```',
          'https://github.com/example-org/axle/issues/1',
          '```',
        ].join('\n'),
      }),
    (err) => err.status === 400 && /failing command/.test(err.message),
  );
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: [
          'Class: core',
          'Playbook: bug-fix',
          'no-automated-repro',
          '```',
          'not a real reason',
          '```',
        ].join('\n'),
      }),
    (err) => err.status === 400 && /failing command/.test(err.message),
  );
});

test('a pullRequest false preview push creates a job with no Class or Playbook line when SF_PLAYBOOKS is on', async () => {
  const slug = 'acme';
  const repo = 'example-org/acme-content';
  const branch = `site-preview/${slug}`;
  const { kube, pool, runners } = build({
    config: {
      ...CFG,
      softwareFactory: PLAYBOOKS_ON,
      allowedRepos: [repo],
      tenantPolicies: { [slug]: [{ repo, paths: ['site/**'], ops: ['write'] }] },
      tenantRepos: { [slug]: repo },
    },
  });
  const created = await runners.dispatchCard(
    {
      title: 'site: tweak the hero',
      reason: 'dev site iteration',
      base: 'main',
      branch,
      pullRequest: false,
      task: {
        kind: 'edit',
        ops: [{ op: 'write', path: 'site/pages/index.astro', content: '<p>hi</p>' }],
      },
    },
    { kind: 'tenant', slug, persona: 'engineering' },
    { slug, route: 'tenant' },
  );
  assert.equal(created.pullRequest, false);
  assert.equal(created.branch, branch);
  assert.equal(pool.tables.runners.length, 1);
  assert.equal(kube.jobs.length, 1);
});
