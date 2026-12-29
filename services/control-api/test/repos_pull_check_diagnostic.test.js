import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ANNOTATION_TEXT_LIMIT } from '../src/check-annotation-diagnostic.js';
import { Repos } from '../src/repos.js';
import { FakeAudit } from './fakes.js';

const ORG = 'example-org';
const REPO = 'example-repo';
const FULL = `${ORG}/${REPO}`;
const SHA = 'a'.repeat(40);
const FAKE_TOKEN = ['gh', 'p_', 'A1b2C3d4E5'.repeat(4)].join('');
const MARKER = '[redacted:github-token]';

function mappedPull(number = 12) {
  return {
    number,
    title: `pr ${number}`,
    body: '',
    author: 'dev',
    state: 'open',
    draft: false,
    merged: false,
    mergeable: true,
    mergeableState: 'clean',
    createdAt: '2026-10-09T00:00:00Z',
    updatedAt: '2026-10-09T00:00:00Z',
    mergedAt: null,
    url: `https://github.com/${FULL}/pull/${number}`,
    headRef: 'docs',
    baseRef: 'main',
    headSha: SHA,
    labels: ['docs'],
  };
}

function permissionError({ missing, missingPermissions }) {
  const err = new Error('github commit checks unavailable');
  err.status = 403;
  err.permission = true;
  err.missing = missing;
  err.missingPermissions = missingPermissions;
  return err;
}

class StubGitHub {
  constructor({ checks, annotations = {}, annotationError = null, overviewDenied = false } = {}) {
    this.checks = checks;
    this.annotations = annotations;
    this.annotationError = annotationError;
    this.overviewDenied = overviewDenied;
    this.annotationCalls = [];
    this.merges = [];
  }
  async pullRequest() {
    return mappedPull();
  }
  async commitChecks() {
    if (this.checks instanceof Error) throw this.checks;
    return this.checks;
  }
  async checkRunAnnotations(repo, id) {
    this.annotationCalls.push({ repo, id: String(id) });
    if (this.annotationError) throw this.annotationError;
    if (Object.hasOwn(this.annotations, String(id))) return this.annotations[String(id)];
    return [];
  }
  async listPullRequestReviews() {
    return [{ author: 'reviewer-app[bot]', state: 'APPROVED', body: '' }];
  }
  async pullRequestFiles() {
    return ['docs/guide.md'];
  }
  async listPullRequests() {
    return [mappedPull()];
  }
  async installationRepositories() {
    return [{ fullName: FULL, name: REPO }];
  }
  async mergePullRequest() {
    this.merges.push(true);
    return { sha: SHA, merged: true };
  }
}

function build(github) {
  const audit = new FakeAudit();
  const repos = new Repos({
    github,
    audit,
    loadPolicy: async () => ({
      defaults: { unlisted: 'b' },
      repos: { [FULL]: { a: ['docs/**'], b: ['src/**'] } },
    }),
    config: {
      org: ORG,
      allowlist: [REPO],
      hubSlug: 'hub',
      mergeReviewerLogins: ['reviewer-app[bot]'],
      mergeHumanLogins: [],
    },
  });
  return { repos, audit, github };
}

function healthyChecks() {
  return {
    pending: 0,
    failed: 0,
    total: 1,
    names: ['ci'],
    outcomes: [
      { name: 'ci', kind: 'check', state: 'success', id: '1', title: 'ok', summary: 'ok' },
    ],
  };
}

function failedRun(id, extra = {}) {
  return { name: `job-${id}`, kind: 'check', state: 'failure', id: String(id), ...extra };
}

test('pull() attaches a diagnostic and makes no annotation reads when checks are healthy', async () => {
  const github = new StubGitHub({ checks: healthyChecks() });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(pr.headSha, SHA);
  assert.equal(pr.checks.diagnostic.blocksMerge, false);
  assert.equal(pr.checks.diagnostic.blockReason, null);
  assert.equal(pr.checks.diagnostic.accessError, null);
  assert.deepEqual(pr.checks.diagnostic.failures, []);
  assert.equal(github.annotationCalls.length, 0);
});

test('a 403 on check-runs is a checks-permission access error that still blocks merge', async () => {
  const github = new StubGitHub({
    checks: permissionError({
      missing: ['checks'],
      missingPermissions: ['Checks: Read-only'],
    }),
  });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(pr.checks.unavailable, 'permission');
  assert.equal(pr.checks.diagnostic.accessError.code, 'checks-permission');
  assert.deepEqual(pr.checks.diagnostic.accessError.missingPermissions, ['Checks: Read-only']);
  assert.match(pr.checks.diagnostic.accessError.message, /Checks: Read-only/);
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
  assert.equal(pr.checks.diagnostic.blockReason, 'ci-unavailable');
  assert.equal(github.annotationCalls.length, 0);
});

test('a 403 on statuses only names Commit statuses: Read-only', async () => {
  const github = new StubGitHub({
    checks: permissionError({
      missing: ['statuses'],
      missingPermissions: ['Commit statuses: Read-only'],
    }),
  });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(pr.checks.diagnostic.accessError.code, 'checks-permission');
  assert.deepEqual(pr.checks.diagnostic.accessError.missingPermissions, [
    'Commit statuses: Read-only',
  ]);
  assert.match(pr.checks.diagnostic.accessError.message, /Commit statuses: Read-only/);
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
  assert.equal(pr.checks.diagnostic.blockReason, 'ci-unavailable');
});

test('a pre-run failure surfaces the first sanitized annotation', async () => {
  const long = `The job was not started. ${'x'.repeat(ANNOTATION_TEXT_LIMIT)}`;
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 1,
      total: 1,
      names: ['build'],
      outcomes: [failedRun(101)],
    },
    annotations: {
      101: [
        {
          annotation_level: 'failure',
          title: null,
          message: long,
          path: '.github',
          start_line: 1,
        },
      ],
    },
  });
  const { repos, audit } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(github.annotationCalls.length, 1);
  assert.equal(github.annotationCalls[0].id, '101');
  const failure = pr.checks.diagnostic.failures[0];
  assert.equal(failure.source, 'annotation');
  assert.equal(failure.text.length <= ANNOTATION_TEXT_LIMIT, true);
  assert.equal(failure.truncated, true);
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
  const recorded = JSON.stringify(audit.events);
  assert.equal(recorded.includes(long), false);
  assert.equal(recorded.includes('The job was not started'), false);
  const pullAudit = audit.events.find((e) => e.data?.op === 'pull');
  assert.deepEqual(pullAudit.data.diagnostic, {
    blockReason: 'checks-failed',
    failures: 1,
    accessError: null,
  });
});

test('a pre-run failure with an empty annotation list reports source none', async () => {
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 1,
      total: 1,
      names: ['build'],
      outcomes: [failedRun(101)],
    },
    annotations: { 101: [] },
  });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(pr.checks.diagnostic.failures[0].source, 'none');
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
});

test('an annotation read that throws is annotation-unavailable and never passing', async () => {
  const err = new Error('annotation lookup exploded with secret-shaped text');
  err.status = 500;
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 1,
      total: 1,
      names: ['build'],
      outcomes: [failedRun(101)],
    },
    annotationError: err,
  });
  const { repos, audit } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(pr.checks.diagnostic.failures[0].source, 'annotation-unavailable');
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
  assert.equal(JSON.stringify(pr).includes('exploded'), false);
  assert.equal(JSON.stringify(audit.events).includes('exploded'), false);
});

test('pull() reads annotations for at most 5 failed check runs', async () => {
  const outcomes = [1, 2, 3, 4, 5, 6, 7].map((id) => failedRun(id));
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 7,
      total: 7,
      names: outcomes.map((row) => row.name),
      outcomes,
    },
    annotations: Object.fromEntries(
      outcomes.map((row) => [
        row.id,
        [{ annotation_level: 'failure', message: `failed ${row.id}` }],
      ]),
    ),
  });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(github.annotationCalls.length, 5);
  assert.deepEqual(
    github.annotationCalls.map((call) => call.id),
    ['1', '2', '3', '4', '5'],
  );
  assert.equal(pr.checks.diagnostic.failures.length, 7);
  assert.equal(pr.checks.diagnostic.blocksMerge, true);
});

test('a secret-shaped annotation is redacted before it is returned', async () => {
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 1,
      total: 1,
      names: ['build'],
      outcomes: [failedRun(101)],
    },
    annotations: {
      101: [{ annotation_level: 'failure', message: `token ${FAKE_TOKEN} leaked` }],
    },
  });
  const { repos, audit } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  const text = pr.checks.diagnostic.failures[0].text;
  assert.equal(text.includes(FAKE_TOKEN), false);
  assert.equal(text.includes(MARKER), true);
  assert.equal(JSON.stringify(audit.events).includes(FAKE_TOKEN), false);
});

test('a failed check that already has a title or summary does not fetch annotations', async () => {
  const github = new StubGitHub({
    checks: {
      pending: 0,
      failed: 1,
      total: 1,
      names: ['build'],
      outcomes: [failedRun(101, { title: 'Build failed', summary: 'step failed' })],
    },
  });
  const { repos } = build(github);
  const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
  assert.equal(github.annotationCalls.length, 0);
  assert.equal(pr.checks.diagnostic.failures[0].source, 'summary');
});

test('the unavailable error path keeps missingPermissions and logs the error class only', async () => {
  const err = new Error('lookup failed with annotation text that must not be logged');
  err.missingPermissions = ['Checks: Read-only'];
  const github = new StubGitHub({ checks: err });
  const { repos } = build(github);
  const lines = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    lines.push(String(chunk));
    return original.call(process.stdout, chunk, ...rest);
  };
  try {
    const pr = await repos.pull({ repo: REPO, number: 12, actor: 'hub' });
    assert.equal(pr.checks.unavailable, 'error');
    assert.deepEqual(pr.checks.missingPermissions, ['Checks: Read-only']);
    assert.equal(pr.checks.diagnostic.accessError.code, 'checks-error');
    assert.equal(pr.checks.diagnostic.blocksMerge, true);
  } finally {
    process.stdout.write = original;
  }
  const joined = lines.join('');
  assert.equal(joined.includes('annotation text that must not be logged'), false);
  assert.match(joined, /"error":"Error"/);
});

test('the pulls overview passes missingPermissions through and does not fetch annotations', async () => {
  const github = new StubGitHub({
    checks: permissionError({
      missing: ['checks', 'statuses'],
      missingPermissions: ['Checks: Read-only', 'Commit statuses: Read-only'],
    }),
  });
  const { repos } = build(github);
  const out = await repos.pullsOverview({ actor: 'hub', detail: true });
  const row = out.pulls.find((item) => item.number === 12);
  assert.equal(row.checks.unavailable, 'permission');
  assert.deepEqual(row.checks.missing, ['checks', 'statuses']);
  assert.deepEqual(row.checks.missingPermissions, [
    'Checks: Read-only',
    'Commit statuses: Read-only',
  ]);
  assert.equal(github.annotationCalls.length, 0);
});

test('merge refusal is unchanged for failed, pending, unavailable, and zero-check heads', async () => {
  const cases = [
    {
      checks: {
        pending: 0,
        failed: 1,
        total: 1,
        names: ['ci'],
        outcomes: [failedRun(1, { summary: 'boom' })],
      },
      reason: /failed/,
    },
    {
      checks: { pending: 1, failed: 0, total: 1, names: ['ci'] },
      reason: /pending/,
    },
    {
      checks: permissionError({
        missing: ['checks'],
        missingPermissions: ['Checks: Read-only'],
      }),
      reason: /CI is unavailable/,
    },
    {
      checks: { pending: 0, failed: 0, total: 0, names: [] },
      reason: /no completed checks/,
    },
  ];
  for (const { checks, reason } of cases) {
    const github = new StubGitHub({ checks });
    const { repos } = build(github);
    await assert.rejects(
      repos.merge({
        repo: REPO,
        number: 12,
        actor: 'hub-agent:dev',
        audit: { audit: 'Hub agent', for: 'operator' },
        callerKind: 'hub-agent',
      }),
      (e) => e.status === 409 && reason.test(e.message),
    );
    assert.equal(github.merges.length, 0);
    assert.equal(github.annotationCalls.length, 0);
  }
});
