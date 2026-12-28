// Tenant auto-merge for routine project paths (spoke project workflow, plan C61; PRD C5, O4/O6): the
// spoke-wiki auto-merge path (REVIEW_TENANT_AUTO_MERGE on a tenant reviewer `approve` + green CI) is
// generalised to the routine project paths datasets/**, dashboards/**, content/**, wiki/**. A PR
// touching anything else, or a mix, is never merged by the Control API: the approval is recorded as a
// comment and a human merges.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyTenantFiles,
  DASHBOARD_V1_SCHEMA,
  DASHBOARD_V2_SCHEMA,
  isDashboardPath,
  isKioskPath,
  parseTenantAutoMerge,
  parseTenantEntryAutoMerge,
  resolveTenantAutoMerge,
  TENANT_ROUTINE_PATHS,
  tenantDecision,
  validateDashboardForAutoMerge,
} from '../src/automerge.js';
import { MERGE_SKIP_DRAFT, Reviews } from '../src/reviews.js';
import { parseTenantPolicies, tenantAutoMergeOverrides } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, MemPool } from './fakes.js';

const REPO = 'example-org/canary-content';

function validV2Dashboard(overrides = {}) {
  return {
    schema: DASHBOARD_V2_SCHEMA,
    id: 'projects-overview',
    section: 'ops',
    title: 'Projects Overview',
    visibility: 'shared',
    blocks: [
      { id: 'intro', type: 'text', markdown: 'Open project summary.' },
      {
        id: 'summary-kpis',
        type: 'kpis',
        tiles: [{ id: 'open-count', label: 'Open', value: 12 }],
      },
      {
        id: 'breakdown',
        type: 'section',
        title: 'Breakdown',
        blocks: [
          {
            id: 'by-owner',
            type: 'chart',
            chart: { kind: 'bar', x: 'owner', y: 'count' },
            dataSource: {
              ref: 'projects',
              query: { select: [{ col: 'owner' }, { col: 'count', agg: 'count' }] },
            },
          },
        ],
      },
    ],
    ...overrides,
  };
}

class ContentGitHub extends FakeGitHubApp {
  constructor(files, o = {}) {
    super({ files, diff: 'diff --git a/x b/x\n+x\n', prAuthor: 'example-agent[bot]', ...o });
    this.merges = [];
    this.merged = false;
    this.checks = o.checks || { pending: 0, failed: 0, total: 2, names: ['gitleaks', 'validate'] };
    this.contents = o.contents || {};
    this.failGetFile = o.failGetFile || null;
  }
  async pullRequest(repo, number) {
    return {
      number,
      title: 'datasets: projects manifest',
      body: 'Card: https://boards.example.test/cards/1',
      author: this.prAuthor,
      state: 'open',
      merged: this.merged,
      draft: false,
      headSha: 'c'.repeat(40),
      headRef: 'card/1-x',
      baseRef: 'main',
      mergeableState: 'clean',
      url: `https://github.com/${repo}/pull/${number}`,
    };
  }
  async commitChecks() {
    return this.checks;
  }
  async mergePullRequest(repo, number, opts) {
    this.merges.push({ repo, number, ...opts });
    this.merged = true;
    return { sha: 'd'.repeat(40), merged: true, message: 'merged' };
  }
}

const reviewer = { kind: 'tenant', slug: 'canary', persona: 'reviewer' };

function stack(
  files,
  {
    tenantAutoMerge = parseTenantAutoMerge('{"method":"squash","waitSeconds":1}'),
    tenantAutoMergeOverrides: overrides = new Map(),
    tenantPaths = TENANT_ROUTINE_PATHS,
    checks,
    contents,
    failGetFile,
    github = null,
  } = {},
) {
  const gh = github || new ContentGitHub(files, { checks, contents, failGetFile });
  const pool = new MemPool();
  const audit = new FakeAudit();
  const reviews = new Reviews({
    pool,
    audit,
    github: gh,
    config: {
      routinePaths: ['docs/**'],
      auto: false,
      hubSlug: 'hub',
      tenantPaths,
      tenantAutoMerge,
      tenantAutoMergeOverrides: overrides,
      mergePollSeconds: 0,
    },
  });
  return { github: gh, pool, audit, reviews };
}

async function reviewAndApprove(s, n = 4, { slug = 'canary', repo = REPO } = {}) {
  const rv = await s.reviews.requestForRunner({
    id: `run-${n}`,
    slug,
    repo,
    pr: { url: `https://github.com/${repo}/pull/${n}`, number: n },
  });
  // biome-ignore lint/correctness/noUnusedVariables: removal can drop an initializer side effect
  const out = await s.reviews.decide(
    rv.id,
    {
      event: 'approve',
      body: 'critical-review approve: in scope, no secrets, verify block honoured.',
      model: 'n/a',
    },
    { kind: 'tenant', slug, persona: reviewer.persona },
  );
  await s.reviews.settle();
  return { rv, out: await s.reviews.get(rv.id) };
}

test('C61 routine-path matrix: the four project prefixes are routine, everything else is not, a mix is not', () => {
  assert.deepEqual(
    [...TENANT_ROUTINE_PATHS],
    ['wiki/**', 'datasets/**', 'dashboards/**', 'content/**'],
  );
  const routine = [
    'wiki/customers.md',
    'datasets/projects/manifest.json',
    'datasets/projects/2026-09.parquet',
    'dashboards/projects-overview.json',
    'content/posts/hello.md',
    'content/index.md',
  ];
  const other = [
    'README.md',
    '.github/workflows/publish.yml',
    'hub/values.yaml',
    'brand/brand.json',
    'wiki.md',
    'datasets.json',
    'src/index.js',
    'Dockerfile',
    'wikis/a.md',
  ];
  for (const f of routine)
    assert.equal(
      classifyTenantFiles([f], TENANT_ROUTINE_PATHS).allRoutine,
      true,
      `${f} is routine`,
    );
  for (const f of other)
    assert.equal(
      classifyTenantFiles([f], TENANT_ROUTINE_PATHS).allRoutine,
      false,
      `${f} is not routine`,
    );
  const mixed = classifyTenantFiles(
    ['datasets/projects/manifest.json', '.github/workflows/publish.yml'],
    TENANT_ROUTINE_PATHS,
  );
  assert.deepEqual(mixed, {
    routine: ['datasets/projects/manifest.json'],
    other: ['.github/workflows/publish.yml'],
    allRoutine: false,
  });
  assert.equal(
    classifyTenantFiles([], TENANT_ROUTINE_PATHS).allRoutine,
    false,
    'no files is not routine',
  );
  assert.equal(classifyTenantFiles(null, TENANT_ROUTINE_PATHS).allRoutine, false);
});

test('C61 parseTenantAutoMerge: defaults to the routine project paths; off/empty disables; explicit paths, method and wait bounded', () => {
  assert.deepEqual(parseTenantAutoMerge(''), null);
  assert.deepEqual(parseTenantAutoMerge('off'), null);
  assert.deepEqual(parseTenantAutoMerge(null), null);
  assert.deepEqual(parseTenantAutoMerge('{}'), {
    paths: [...TENANT_ROUTINE_PATHS],
    method: 'squash',
    waitSeconds: 600,
  });
  assert.deepEqual(
    parseTenantAutoMerge('{"paths":["wiki/**"],"method":"squash","waitSeconds":600}'),
    { paths: ['wiki/**'], method: 'squash', waitSeconds: 600 },
    'the spoke-wiki shape still parses',
  );
  assert.deepEqual(parseTenantAutoMerge({ method: 'rebase', waitSeconds: 99999 }), {
    paths: [...TENANT_ROUTINE_PATHS],
    method: 'rebase',
    waitSeconds: 3600,
  });
  assert.deepEqual(parseTenantAutoMerge({ method: 'ff' }).method, 'squash');
  assert.deepEqual(
    parseTenantAutoMerge('{}', { paths: ['content/**'] }).paths,
    ['content/**'],
    'caller defaults win over the built-in list',
  );
  assert.throws(() => parseTenantAutoMerge('nope'), /JSON object/);
  assert.throws(() => parseTenantAutoMerge('[]'), /JSON object/);
  assert.throws(() => parseTenantAutoMerge('{"paths":[]}'), /path glob/);
});

test('C61 tenantDecision: approve merges only when routine and every file is inside the policy; otherwise the approval is a comment for a human merge', () => {
  const policy = { paths: [...TENANT_ROUTINE_PATHS], method: 'squash', waitSeconds: 600 };
  const ok = tenantDecision({
    verdict: 'approve',
    files: ['datasets/a.json'],
    routinePaths: TENANT_ROUTINE_PATHS,
    policy,
  });
  assert.deepEqual(ok, { verdict: 'approve', merge: true, downgraded: false, findings: [] });
  const mixed = tenantDecision({
    verdict: 'approve',
    files: ['datasets/a.json', 'README.md'],
    routinePaths: TENANT_ROUTINE_PATHS,
    policy,
  });
  assert.equal(mixed.verdict, 'comment');
  assert.equal(mixed.merge, false);
  assert.equal(mixed.downgraded, true);
  assert.match(mixed.findings[0], /Approval downgraded to comment/);
  assert.match(mixed.findings[0], /README\.md/);
  assert.match(mixed.findings[0], /human merges/);
  const narrow = tenantDecision({
    verdict: 'approve',
    files: ['datasets/a.json'],
    routinePaths: TENANT_ROUTINE_PATHS,
    policy: { ...policy, paths: ['wiki/**'] },
  });
  assert.deepEqual(
    { verdict: narrow.verdict, merge: narrow.merge, downgraded: narrow.downgraded },
    { verdict: 'approve', merge: false, downgraded: false },
    'routine approval counts; the merge stays human when the policy is narrower',
  );
  assert.equal(
    tenantDecision({
      verdict: 'approve',
      files: ['datasets/a.json'],
      routinePaths: TENANT_ROUTINE_PATHS,
      policy: null,
    }).merge,
    false,
    'no policy -> no merge',
  );
  assert.equal(
    tenantDecision({
      verdict: 'request_changes',
      files: ['datasets/a.json'],
      routinePaths: TENANT_ROUTINE_PATHS,
      policy,
    }).merge,
    false,
  );
  assert.equal(
    tenantDecision({
      verdict: 'comment',
      files: ['README.md'],
      routinePaths: TENANT_ROUTINE_PATHS,
      policy,
    }).downgraded,
    false,
    'only approvals downgrade',
  );
});

test('C61 through Reviews: a datasets/** runner PR is routine, the tenant reviewer approves, the PR squash-merges after green CI (review.merged)', async () => {
  const s = stack(['datasets/projects/manifest.json', 'datasets/projects/README.md']);
  const { rv, out } = await reviewAndApprove(s);
  assert.equal(rv.routine, true);
  assert.equal(out.status, 'approved');
  assert.equal(out.merge.status, 'merged');
  assert.equal(s.github.merges.length, 1);
  assert.equal(s.github.merges[0].method, 'squash');
  assert.match(s.github.reviews[0].body, /Auto-merge path/);
  assert.ok(s.audit.events.some((e) => e.event === 'review.merged' && e.slug === 'canary'));
  const validDashContents = {
    'dashboards/projects-overview.json': JSON.stringify(validV2Dashboard()),
  };
  for (const files of [
    ['dashboards/projects-overview.json'],
    ['content/posts/a.md', 'content/posts/b.md'],
    ['wiki/customers.md'],
  ]) {
    const t = stack(files, { contents: validDashContents });
    const r = await reviewAndApprove(t, 5);
    assert.equal(r.out.merge?.status, 'merged', `${files.join(',')} merges`);
  }
});

test('C61 through Reviews: a PR touching a routine and a non-routine path is not routine; the approval is posted as a comment and nothing merges (human merge)', async () => {
  const s = stack(['datasets/projects/manifest.json', '.github/workflows/publish.yml']);
  const { rv, out } = await reviewAndApprove(s);
  assert.equal(rv.routine, false);
  assert.equal(out.status, 'commented', 'approve downgraded to comment');
  assert.equal(out.verdict, 'comment');
  assert.ok(out.merge == null, 'no merge recorded');
  assert.equal(s.github.merges.length, 0);
  assert.equal(s.github.reviews.length, 1);
  assert.equal(s.github.reviews[0].event, 'COMMENT');
  assert.match(s.github.reviews[0].body, /Approval downgraded to comment/);
  assert.match(s.github.reviews[0].body, /\.github\/workflows\/publish\.yml/);
  assert.match(s.github.reviews[0].body, /This review never merges/);
  const posted = s.audit.events.find((e) => e.event === 'review.posted');
  assert.equal(posted.data.verdict, 'comment');
  assert.equal(posted.data.downgraded, true);
  // an entirely non-routine PR behaves the same
  const t = stack(['hub/values.yaml']);
  const r = await reviewAndApprove(t, 6);
  assert.equal(r.out.status, 'commented');
  assert.equal(t.github.merges.length, 0);
});

test('C61 through Reviews: red CI, a narrower merge policy, or the policy off never merges; the hub reviewer keeps its 400 on non-routine approvals', async () => {
  const red = stack(['datasets/a.json'], {
    checks: { pending: 0, failed: 1, total: 2, names: ['gitleaks', 'validate'] },
  });
  const r1 = await reviewAndApprove(red);
  assert.equal(r1.out.status, 'approved');
  assert.equal(r1.out.merge.status, 'skipped');
  assert.match(r1.out.merge.reason, /checks failed/);
  assert.equal(red.github.merges.length, 0);
  const narrow = stack(['datasets/a.json'], {
    tenantAutoMerge: parseTenantAutoMerge('{"paths":["wiki/**"],"waitSeconds":1}'),
  });
  const r2 = await reviewAndApprove(narrow);
  assert.equal(r2.out.status, 'approved', 'routine approval still counts');
  assert.ok(r2.out.merge == null, 'merge policy does not cover datasets/** -> human merge');
  assert.doesNotMatch(narrow.github.reviews[0].body, /Auto-merge path/);
  const off = stack(['datasets/a.json'], { tenantAutoMerge: parseTenantAutoMerge('off') });
  const r3 = await reviewAndApprove(off);
  assert.equal(r3.out.status, 'approved');
  assert.equal(off.github.merges.length, 0);
  // hub reviews are unchanged: approve outside the hub routine paths is refused, not downgraded
  const hub = stack(['charts/x/values.yaml']);
  const rv = await hub.reviews.requestForRunner({
    id: 'run-h',
    slug: 'hub',
    repo: 'example-org/fleet',
    pr: { url: 'https://github.com/example-org/fleet/pull/1', number: 1 },
  });
  await assert.rejects(
    hub.reviews.decide(
      rv.id,
      { event: 'approve', body: 'x', model: 'n/a' },
      { kind: 'hub-agent', slug: 'hub', persona: 'governance', scopes: ['reviews:post'] },
    ),
    (e) => e.status === 400 && /limited to routine paths/.test(e.message),
  );
});

// The auto-merge review race (card 1902761267353879621): the tenant reviewer approves, a human
// then requests changes on the same head, the checks are green — the merge must refuse and record
// exactly why. Without an effective change request on the head the same approval still merges.
const CONTENT_HEAD = 'c'.repeat(40);

class ReviewedContentGitHub extends ContentGitHub {
  constructor(files, o = {}) {
    super(files, o);
    this.prReviews = o.prReviews || [];
    this.reviewListCalls = 0;
  }
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  async listPullRequestReviews(repo, number) {
    this.reviewListCalls += 1;
    return this.prReviews.map((r) => ({ ...r }));
  }
}

test('C61 review race: APPROVED then CHANGES_REQUESTED on the same head, checks green — no merge, review.merge-skipped names the reviewer; no change request still merges', async () => {
  const blocked = stack(['datasets/projects/manifest.json'], {
    github: new ReviewedContentGitHub(['datasets/projects/manifest.json'], {
      prReviews: [
        {
          id: 1,
          author: 'your-org-agent[bot]',
          state: 'APPROVED',
          submittedAt: '2026-11-07T10:00:00Z',
          commitId: CONTENT_HEAD,
          body: '',
          url: null,
        },
        {
          id: 2,
          author: 'casey-human',
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-11-07T10:10:00Z',
          commitId: CONTENT_HEAD,
          body: 'the manifest mixes tenants',
          url: null,
        },
      ],
    }),
  });
  const r1 = await reviewAndApprove(blocked, 7);
  assert.equal(r1.out.status, 'approved');
  assert.equal(r1.out.merge.status, 'skipped');
  assert.match(r1.out.merge.reason, /changes were requested on the reviewed head/);
  assert.match(r1.out.merge.reason, /casey-human/);
  assert.equal(
    blocked.github.merges.length,
    0,
    'the change request beat the approval: nothing merged',
  );
  assert.equal(
    blocked.github.reviewListCalls,
    1,
    'the reviews of the reviewed head were re-read before the merge',
  );
  const skipped = blocked.audit.events.find((e) => e.event === 'review.merge-skipped');
  assert.ok(skipped, 'the skip is audited');
  assert.match(skipped.data.reason, /changes were requested/);
  assert.deepEqual(skipped.data.reviewers, ['casey-human']);
  assert.equal(skipped.data.sha, CONTENT_HEAD);
  assert.equal(skipped.slug, 'canary');

  // The same approve with green checks and no effective change request on the head still merges.
  const clear = stack(['datasets/projects/manifest.json'], {
    github: new ReviewedContentGitHub(['datasets/projects/manifest.json'], {
      prReviews: [
        {
          id: 1,
          author: 'your-org-agent[bot]',
          state: 'APPROVED',
          submittedAt: '2026-11-07T10:00:00Z',
          commitId: CONTENT_HEAD,
          body: '',
          url: null,
        },
      ],
    }),
  });
  const r2 = await reviewAndApprove(clear, 8);
  assert.equal(r2.out.status, 'approved');
  assert.equal(r2.out.merge.status, 'merged');
  assert.equal(clear.github.merges.length, 1);
  assert.ok(clear.audit.events.some((e) => e.event === 'review.merged'));
});

// ------------------------------------------------------------------ L204: Per-tenant auto-merge setting (PL Q13)

test('L204 parseTenantEntryAutoMerge & parseTenantPolicies: array, object, off, omitted, and invalid shapes', () => {
  assert.equal(parseTenantEntryAutoMerge(undefined), undefined);
  assert.equal(parseTenantEntryAutoMerge('off'), null);
  assert.equal(parseTenantEntryAutoMerge({ enabled: false }), null);
  assert.equal(parseTenantEntryAutoMerge({ enabled: false, paths: ['wiki/**'] }), null);
  assert.deepEqual(parseTenantEntryAutoMerge(['wiki/**', ' dashboards/** ']), {
    paths: ['wiki/**', 'dashboards/**'],
  });
  assert.deepEqual(
    parseTenantEntryAutoMerge({
      enabled: true,
      paths: ['wiki/**'],
      method: 'rebase',
      waitSeconds: 120,
    }),
    { paths: ['wiki/**'], method: 'rebase', waitSeconds: 120 },
  );

  for (const bad of [
    true,
    false,
    42,
    'on',
    [],
    [''],
    [123],
    {},
    { enabled: true },
    { enabled: 'yes', paths: ['wiki/**'] },
    { paths: [] },
    { paths: ['wiki/**'], method: 'fast-forward' },
    { paths: ['wiki/**'], waitSeconds: -1 },
    { paths: ['wiki/**'], waitSeconds: 3601 },
    { paths: ['wiki/**'], waitSeconds: 1.5 },
    { paths: ['wiki/**'], extra: true },
  ]) {
    assert.throws(
      () => parseTenantEntryAutoMerge(bad),
      /autoMerge/,
      `rejects ${JSON.stringify(bad)}`,
    );
  }

  const policies = parseTenantPolicies({
    canary: [
      {
        repo: 'example-org/canary-content',
        paths: ['wiki/**', 'dashboards/**'],
        autoMerge: ['wiki/**', 'dashboards/**'],
      },
      {
        repo: 'example-org/canary-site',
        paths: ['content/**'],
        autoMerge: 'off',
      },
    ],
    acme: [
      {
        repo: 'example-org/acme-content',
        paths: ['wiki/**'],
        autoMerge: { paths: ['wiki/**'], method: 'merge', waitSeconds: 45 },
      },
    ],
    other: 'example-org/other-content',
  });
  assert.deepEqual(policies.canary[0].autoMerge, { paths: ['wiki/**', 'dashboards/**'] });
  assert.equal(policies.canary[1].autoMerge, null);
  assert.deepEqual(policies.acme[0].autoMerge, {
    paths: ['wiki/**'],
    method: 'merge',
    waitSeconds: 45,
  });
  assert.equal('autoMerge' in policies.other[0], false, 'omitted autoMerge leaves entry unchanged');

  const overrides = tenantAutoMergeOverrides(policies);
  assert.equal(overrides.size, 3);
  assert.deepEqual(overrides.get('canary example-org/canary-content'), {
    paths: ['wiki/**', 'dashboards/**'],
  });
  assert.equal(overrides.get('canary example-org/canary-site'), null);
  assert.equal(overrides.has('other example-org/other-content'), false);

  const fleetWide = { paths: ['wiki/**'], method: 'rebase', waitSeconds: 180 };
  assert.deepEqual(
    resolveTenantAutoMerge({
      slug: 'canary',
      repo: 'example-org/canary-content',
      overrides,
      fallback: fleetWide,
    }),
    { paths: ['wiki/**', 'dashboards/**'], method: 'rebase', waitSeconds: 180 },
    'array override replaces paths and inherits fleet-wide method/waitSeconds',
  );
  assert.deepEqual(
    resolveTenantAutoMerge({
      slug: 'canary',
      repo: 'example-org/canary-content',
      overrides,
      fallback: null,
    }),
    { paths: ['wiki/**', 'dashboards/**'], method: 'squash', waitSeconds: 600 },
    'per-tenant override works even when fleet-wide is off',
  );
  assert.equal(
    resolveTenantAutoMerge({
      slug: 'canary',
      repo: 'example-org/canary-site',
      overrides,
      fallback: fleetWide,
    }),
    null,
    'explicit off disables auto-merge even when fleet-wide is enabled',
  );
  assert.deepEqual(
    resolveTenantAutoMerge({
      slug: 'acme',
      repo: 'example-org/acme-content',
      overrides,
      fallback: fleetWide,
    }),
    { paths: ['wiki/**'], method: 'merge', waitSeconds: 45 },
  );
  assert.deepEqual(
    resolveTenantAutoMerge({
      slug: 'other',
      repo: 'example-org/other-content',
      overrides,
      fallback: fleetWide,
    }),
    fleetWide,
    'omitted tenant entry falls back cleanly to fleet-wide policy',
  );
});

test('L204 through Reviews: per-tenant autoMerge override vs fleet-wide fallback, explicit off, and fleet-wide off', async () => {
  const dashFile = 'dashboards/projects-overview.json';
  const dashContents = { [dashFile]: JSON.stringify(validV2Dashboard()) };
  const policies = parseTenantPolicies({
    canary: [
      {
        repo: REPO,
        paths: ['wiki/**', 'dashboards/**'],
        autoMerge: ['wiki/**', 'dashboards/**'],
      },
    ],
    disabled: [
      {
        repo: 'example-org/disabled-content',
        paths: ['wiki/**'],
        autoMerge: 'off',
      },
    ],
    other: 'example-org/other-content',
  });
  const overrides = tenantAutoMergeOverrides(policies);
  const fleetWide = parseTenantAutoMerge('{"paths":["wiki/**"],"method":"squash","waitSeconds":1}');

  // Tenant with per-tenant dashboards/** override auto-merges a valid v2 dashboard.
  const optedIn = stack([dashFile], {
    tenantAutoMerge: fleetWide,
    tenantAutoMergeOverrides: overrides,
    contents: dashContents,
  });
  const rOptIn = await reviewAndApprove(optedIn, 10, { slug: 'canary', repo: REPO });
  assert.equal(rOptIn.out.status, 'approved');
  assert.equal(rOptIn.out.merge?.status, 'merged');
  assert.equal(optedIn.github.merges.length, 1);

  // Tenant without per-tenant override falls back to fleet-wide (wiki/** only): dashboard does NOT merge.
  const fallbackTenant = stack([dashFile], {
    tenantAutoMerge: fleetWide,
    tenantAutoMergeOverrides: overrides,
    contents: dashContents,
  });
  const rFallback = await reviewAndApprove(fallbackTenant, 11, {
    slug: 'other',
    repo: 'example-org/other-content',
  });
  assert.equal(rFallback.out.status, 'approved');
  assert.ok(rFallback.out.merge == null);
  assert.equal(fallbackTenant.github.merges.length, 0);

  // Tenant with per-tenant autoMerge: "off" does NOT auto-merge even wiki/** covered by fleet-wide.
  const disabledTenant = stack(['wiki/customers.md'], {
    tenantAutoMerge: fleetWide,
    tenantAutoMergeOverrides: overrides,
  });
  const rDisabled = await reviewAndApprove(disabledTenant, 12, {
    slug: 'disabled',
    repo: 'example-org/disabled-content',
  });
  assert.equal(rDisabled.out.status, 'approved');
  assert.ok(rDisabled.out.merge == null);
  assert.equal(disabledTenant.github.merges.length, 0);

  // Fleet-wide is off (null), but tenant overrides with { paths, method: 'rebase', waitSeconds: 1 }.
  const perTenantOnlyPolicies = parseTenantPolicies({
    canary: [
      {
        repo: REPO,
        paths: ['wiki/**'],
        autoMerge: { paths: ['wiki/**'], method: 'rebase', waitSeconds: 1 },
      },
    ],
  });
  const fleetOff = stack(['wiki/customers.md'], {
    tenantAutoMerge: null,
    tenantAutoMergeOverrides: tenantAutoMergeOverrides(perTenantOnlyPolicies),
  });
  const rFleetOff = await reviewAndApprove(fleetOff, 13, { slug: 'canary', repo: REPO });
  assert.equal(rFleetOff.out.status, 'approved');
  assert.equal(rFleetOff.out.merge?.status, 'merged');
  assert.equal(fleetOff.github.merges.length, 1);
  assert.equal(fleetOff.github.merges[0].method, 'rebase');
});

test('L204 sweepTenantReady: uses per-tenant autoMerge override instead of fleet-wide when restarting draft merge', async () => {
  const HEAD = 'e'.repeat(40);
  const pool = new MemPool();
  const audit = new FakeAudit();
  const mergedWith = [];
  const github = {
    pullRequest: async () => ({
      number: 20,
      state: 'open',
      merged: false,
      draft: true,
      headSha: HEAD,
    }),
    commitChecks: async () => ({ total: 1, pending: 0, failed: 0 }),
    markPullRequestReady: async () => ({ ready: true }),
  };
  const overrides = tenantAutoMergeOverrides(
    parseTenantPolicies({
      canary: [
        {
          repo: REPO,
          paths: ['dashboards/**'],
          readyWhenGreen: true,
          autoMerge: { paths: ['dashboards/**'], method: 'rebase', waitSeconds: 0 },
        },
      ],
    }),
  );
  const reviews = new Reviews({
    pool,
    audit,
    github,
    config: {
      hubSlug: 'hub',
      tenantReadyRepos: new Set([`canary ${REPO}`]),
      tenantAutoMerge: null,
      tenantAutoMergeOverrides: overrides,
    },
  });
  reviews.autoMerge = async (_rv, pol) => {
    mergedWith.push(pol);
  };
  await pool.query(
    `INSERT INTO reviews (id, slug, repo, pr_number, routine, status, head_sha, merge) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      'r-draft',
      'canary',
      REPO,
      20,
      true,
      'approved',
      HEAD,
      JSON.stringify({ status: 'skipped', reason: MERGE_SKIP_DRAFT }),
    ],
  );
  await reviews.sweepTenantReady();
  await reviews.settle();
  assert.equal(mergedWith.length, 1);
  assert.deepEqual(mergedWith[0], { paths: ['dashboards/**'], method: 'rebase', waitSeconds: 0 });
});

// ------------------------------------------------------------------ L206: Auto-merge only v2 dashboards with no embed (PL 7, Q4a)

test('L206 validateDashboardForAutoMerge & path helpers: v2 without embed passes; v1, embed, html-kiosk, public, malformed fail closed', () => {
  assert.equal(isKioskPath('kiosk/my-app/index.html'), true);
  assert.equal(isKioskPath('./kiosk/index.html'), true);
  assert.equal(isKioskPath('dashboards/overview.json'), false);
  assert.equal(isDashboardPath('dashboards/overview.json'), true);
  assert.equal(isDashboardPath('dashboards/ops/overview.json'), true);
  assert.equal(isDashboardPath('wiki/dashboards.md'), false);

  // Valid v2 dashboard without embed (including migratedFrom metadata).
  assert.deepEqual(
    validateDashboardForAutoMerge(
      JSON.stringify(
        validV2Dashboard({
          migratedFrom: {
            schema: DASHBOARD_V1_SCHEMA,
            id: 'legacy',
            section: 'ops',
            convertedAt: '2026-12-01T00:00:00Z',
          },
        }),
      ),
      'dashboards/projects-overview.json',
    ),
    { ok: true },
  );

  // v2 dashboard with top-level embed block -> refused.
  const topEmbed = validateDashboardForAutoMerge(
    validV2Dashboard({
      blocks: [{ id: 'e1', type: 'embed', bundleId: 'my-bundle', datasets: ['projects'] }],
    }),
    'dashboards/embed.json',
  );
  assert.equal(topEmbed.ok, false);
  assert.match(topEmbed.reason, /embed/);

  // v2 dashboard with deeply nested embed inside section -> columns -> blocks -> refused.
  const nestedEmbed = validateDashboardForAutoMerge(
    validV2Dashboard({
      blocks: [
        {
          id: 'sec',
          type: 'section',
          title: 'Details',
          blocks: [
            {
              id: 'cols',
              type: 'columns',
              blocks: [
                { id: 't1', type: 'text', markdown: 'ok' },
                { id: 'e2', type: 'embed', bundleId: 'nested-bundle', datasets: ['projects'] },
              ],
            },
          ],
        },
      ],
    }),
    'dashboards/nested-embed.json',
  );
  assert.equal(nestedEmbed.ok, false);
  assert.match(nestedEmbed.reason, /embed/);

  // v1 dashboard without kiosk -> refused.
  const v1 = validateDashboardForAutoMerge(
    {
      schema: DASHBOARD_V1_SCHEMA,
      id: 'legacy',
      section: 'ops',
      title: 'Legacy',
      visibility: 'shared',
      layout: { cols: 12 },
      panels: [
        {
          id: 'p1',
          type: 'kpi',
          grid: { x: 0, y: 0, w: 4, h: 2 },
          metrics: [{ key: 'm1', label: 'Open', value: 1 }],
        },
      ],
    },
    'dashboards/legacy.json',
  );
  assert.equal(v1.ok, false);
  assert.match(v1.reason, /v1 dashboard/);

  // v1 dashboard with html-kiosk panel -> refused naming html-kiosk.
  const v1Kiosk = validateDashboardForAutoMerge(
    {
      schema: DASHBOARD_V1_SCHEMA,
      id: 'kiosk-legacy',
      section: 'ops',
      title: 'Legacy Kiosk',
      visibility: 'shared',
      layout: { cols: 12 },
      panels: [
        {
          id: 'p1',
          type: 'html-kiosk',
          grid: { x: 0, y: 0, w: 12, h: 6 },
          bundleId: 'kiosk-a',
          datasets: ['projects'],
        },
      ],
    },
    'dashboards/kiosk-legacy.json',
  );
  assert.equal(v1Kiosk.ok, false);
  assert.match(v1Kiosk.reason, /html-kiosk/);

  // v2 dashboard smuggling html-kiosk block -> refused.
  const v2Kiosk = validateDashboardForAutoMerge(
    validV2Dashboard({
      blocks: [{ id: 'k1', type: 'html-kiosk', bundleId: 'kiosk-a', datasets: ['projects'] }],
    }),
    'dashboards/v2-kiosk.json',
  );
  assert.equal(v2Kiosk.ok, false);
  assert.match(v2Kiosk.reason, /html-kiosk/);

  // Public v2 dashboard -> refused.
  const pub = validateDashboardForAutoMerge(
    validV2Dashboard({ visibility: 'public', shareToken: 'a'.repeat(24) }),
    'dashboards/public.json',
  );
  assert.equal(pub.ok, false);
  assert.match(pub.reason, /public/);

  // Malformed, empty, non-object, missing schema/blocks, unknown property -> all fail closed.
  for (const [label, input] of [
    ['malformed json', '{bad json'],
    ['empty string', '   '],
    ['json array', '[]'],
    [
      'missing schema',
      JSON.stringify({ id: 'x', section: 'ops', title: 'X', visibility: 'shared', blocks: [] }),
    ],
    ['empty blocks', JSON.stringify(validV2Dashboard({ blocks: [] }))],
    ['unknown top-level key', JSON.stringify({ ...validV2Dashboard(), panels: [] })],
    [
      'unknown block type',
      JSON.stringify(validV2Dashboard({ blocks: [{ id: 'x', type: 'iframe' }] })),
    ],
  ]) {
    const res = validateDashboardForAutoMerge(input, 'dashboards/bad.json');
    assert.equal(res.ok, false, `${label} must be refused`);
  }
});

test('L206 through Reviews: v2 dashboard without embed auto-merges; embed, v1, html-kiosk, kiosk/**, non-JSON, malformed, and unreadable all fail closed', async () => {
  const dashPath = 'dashboards/ops-overview.json';

  // 1. Valid v2 dashboard without embed -> auto-merges on reviewer approve.
  const okV2 = stack([dashPath], {
    contents: { [dashPath]: JSON.stringify(validV2Dashboard()) },
  });
  const rOk = await reviewAndApprove(okV2, 30);
  assert.equal(rOk.out.status, 'approved');
  assert.equal(rOk.out.merge?.status, 'merged');
  assert.equal(okV2.github.merges.length, 1);
  assert.equal(okV2.github.fileReads.length, 1);
  assert.equal(okV2.github.fileReads[0].ref, 'c'.repeat(40));

  // 2. Multi-file PR: wiki + valid v2 dashboard -> auto-merges.
  const mixedOk = stack(['wiki/overview.md', dashPath], {
    contents: { [dashPath]: JSON.stringify(validV2Dashboard()) },
  });
  const rMixedOk = await reviewAndApprove(mixedOk, 31);
  assert.equal(rMixedOk.out.merge?.status, 'merged');
  assert.equal(mixedOk.github.merges.length, 1);

  // 3. v2 dashboard with nested embed block -> blocked.
  const withEmbed = stack([dashPath], {
    contents: {
      [dashPath]: JSON.stringify(
        validV2Dashboard({
          blocks: [
            {
              id: 's1',
              type: 'section',
              title: 'Embed section',
              blocks: [{ id: 'e1', type: 'embed', bundleId: 'app-a', datasets: ['projects'] }],
            },
          ],
        }),
      ),
    },
  });
  const rEmbed = await reviewAndApprove(withEmbed, 32);
  assert.equal(rEmbed.out.status, 'approved');
  assert.equal(rEmbed.out.merge?.status, 'skipped');
  assert.match(rEmbed.out.merge.reason, /embed/);
  assert.equal(withEmbed.github.merges.length, 0);
  const embedSkip = withEmbed.audit.events.find((e) => e.event === 'review.merge-skipped');
  assert.equal(embedSkip?.data?.dashboard, true);
  assert.equal(embedSkip?.data?.path, dashPath);

  // 4. v1 dashboard -> blocked.
  const v1Dash = stack([dashPath], {
    contents: {
      [dashPath]: JSON.stringify({
        schema: DASHBOARD_V1_SCHEMA,
        id: 'ops-overview',
        section: 'ops',
        title: 'Ops',
        visibility: 'shared',
        layout: { cols: 12 },
        panels: [
          {
            id: 'p1',
            type: 'markdown',
            grid: { x: 0, y: 0, w: 12, h: 4 },
            content: 'hello',
          },
        ],
      }),
    },
  });
  const rV1 = await reviewAndApprove(v1Dash, 33);
  assert.equal(rV1.out.merge?.status, 'skipped');
  assert.match(rV1.out.merge.reason, /v1 dashboard/);
  assert.equal(v1Dash.github.merges.length, 0);

  // 5. v1 dashboard with html-kiosk -> blocked.
  const htmlKiosk = stack([dashPath], {
    contents: {
      [dashPath]: JSON.stringify({
        schema: DASHBOARD_V1_SCHEMA,
        id: 'ops-kiosk',
        section: 'ops',
        title: 'Kiosk',
        visibility: 'shared',
        layout: { cols: 12 },
        panels: [{ id: 'p1', type: 'html-kiosk', grid: { x: 0, y: 0, w: 12, h: 6 } }],
      }),
    },
  });
  const rHtmlKiosk = await reviewAndApprove(htmlKiosk, 34);
  assert.equal(rHtmlKiosk.out.merge?.status, 'skipped');
  assert.match(rHtmlKiosk.out.merge.reason, /html-kiosk/);
  assert.equal(htmlKiosk.github.merges.length, 0);

  // 6. kiosk/** file -> downgraded to comment even if misconfigured routinePaths/policy allow kiosk/**, AND blocked if autoMerge invoked directly.
  const kioskStack = stack(['kiosk/bundle-a/index.html'], {
    tenantPaths: ['**'],
    tenantAutoMerge: { paths: ['**'], method: 'squash', waitSeconds: 1 },
  });
  const rKiosk = await reviewAndApprove(kioskStack, 35);
  assert.equal(rKiosk.rv.routine, false, 'kiosk/** is never routine even with **');
  assert.equal(rKiosk.out.status, 'commented', 'kiosk/** approve is downgraded to comment');
  assert.equal(kioskStack.github.merges.length, 0);
  const directKioskSkip = await kioskStack.reviews.autoMerge(rKiosk.rv, {
    paths: ['**'],
    method: 'squash',
    waitSeconds: 1,
  });
  assert.equal(directKioskSkip.status, 'skipped');
  assert.match(directKioskSkip.reason, /kiosk/);
  assert.equal(kioskStack.github.merges.length, 0);

  // 7. Non-JSON file under dashboards/** -> blocked.
  const nonJson = stack(['dashboards/widget.html'], {
    contents: { 'dashboards/widget.html': '<script>alert(1)</script>' },
  });
  const rNonJson = await reviewAndApprove(nonJson, 36);
  assert.equal(rNonJson.out.merge?.status, 'skipped');
  assert.match(rNonJson.out.merge.reason, /non-JSON/);
  assert.equal(nonJson.github.merges.length, 0);

  // 8. Malformed JSON under dashboards/** -> fail-closed blocked.
  const malformed = stack([dashPath], {
    contents: { [dashPath]: '{not valid json' },
  });
  const rMalformed = await reviewAndApprove(malformed, 37);
  assert.equal(rMalformed.out.merge?.status, 'skipped');
  assert.match(rMalformed.out.merge.reason, /malformed JSON/);
  assert.equal(malformed.github.merges.length, 0);

  // 9. Missing / 404 dashboard content (getFile returns null) -> fail-closed blocked.
  const missing = stack([dashPath], { contents: {} });
  const rMissing = await reviewAndApprove(missing, 38);
  assert.equal(rMissing.out.merge?.status, 'skipped');
  assert.match(rMissing.out.merge.reason, /could not be read/);
  assert.equal(missing.github.merges.length, 0);

  // 10. GitHub getFile throws network error -> fail-closed blocked.
  const unreadable = stack([dashPath], { failGetFile: new Error('github 502 upstream error') });
  const rUnreadable = await reviewAndApprove(unreadable, 39);
  assert.equal(rUnreadable.out.merge?.status, 'skipped');
  assert.match(rUnreadable.out.merge.reason, /could not read/);
  assert.equal(unreadable.github.merges.length, 0);

  // 11. GitHub client lacks getFile -> fail-closed blocked.
  const noReaderGh = new ContentGitHub([dashPath]);
  noReaderGh.getFile = undefined;
  const noReader = stack([dashPath], { github: noReaderGh });
  const rNoReader = await reviewAndApprove(noReader, 40);
  assert.equal(rNoReader.out.merge?.status, 'skipped');
  assert.match(rNoReader.out.merge.reason, /could not be read/);
  assert.equal(noReaderGh.merges.length, 0);

  // 12. Multi-file PR with one valid v2 dashboard + one v2 dashboard with embed -> blocked.
  const multiDash = stack(['dashboards/good.json', 'dashboards/bad.json'], {
    contents: {
      'dashboards/good.json': JSON.stringify(validV2Dashboard({ id: 'good' })),
      'dashboards/bad.json': JSON.stringify(
        validV2Dashboard({
          id: 'bad',
          blocks: [{ id: 'e1', type: 'embed', bundleId: 'app-a', datasets: ['projects'] }],
        }),
      ),
    },
  });
  const rMulti = await reviewAndApprove(multiDash, 41);
  assert.equal(rMulti.out.merge?.status, 'skipped');
  assert.match(rMulti.out.merge.reason, /embed/);
  assert.equal(multiDash.github.merges.length, 0);
});
