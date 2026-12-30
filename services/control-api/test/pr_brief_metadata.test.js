// Opt-in pull-request Class and Playbook metadata validation for Control API runner dispatch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  PULL_REQUEST_CLASSES,
  PULL_REQUEST_PLAYBOOKS,
  validatePullRequestBrief,
} from '../src/pr-brief-metadata.js';
import { assertPullRequestBrief, Runners, renderJob, validateRunnerInput } from '../src/runners.js';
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
            image:
              'registry.example.com/axle/runner@sha256:1111111111111111111111111111111111111111111111111111111111111111',
            env: [{ name: 'GIT_TERMINAL_PROMPT', value: '0' }],
            securityContext: { allowPrivilegeEscalation: false },
          },
        ],
      },
    },
  },
};

const REPO = 'example-org/axle';
const CONTENT_REPO = 'example-org/acme-content';
const CARD_URL = 'https://boards.example.test/cards/120';
const BASE_NOTE = 'Update the runner runbook documentation for operators.';
const SOURCE_LINE = 'Source: example-org/axle:docs/runbooks/example.md';

const CFG = {
  namespace: 'runners',
  allowedRepos: [REPO],
  timeoutSeconds: 1800,
  bootstrapTtlSeconds: 900,
  controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
  hubSlug: 'hub',
};

const AGENT = {
  kind: 'hub-agent',
  slug: 'hub',
  persona: 'engineering',
  scopes: ['runners:create', 'runners:read'],
};

const HUMAN_ADMIN = {
  kind: 'human',
  slug: 'hub',
  email: 'admin@example.com',
  client: 'mcp-axle',
  scopes: ['runners:create', 'runners:read'],
};

const TENANT_AGENT = {
  kind: 'tenant',
  slug: 'acme',
  persona: 'engineering',
};

function cardDescription(brief, repo = REPO, extraScope = '') {
  return [
    '## BRIEF',
    brief,
    '## SCOPE',
    `repo: ${repo}`,
    'base: main',
    ...(extraScope ? [extraScope] : []),
    '## VERIFY',
    '- doc note is present',
    '## BUDGET',
    'budget_usd: 2',
    'runner: coding',
  ].join('\n');
}

function makeRig({
  brief = `${BASE_NOTE}\n${SOURCE_LINE}`,
  repo = REPO,
  config = {},
  cards = null,
} = {}) {
  const pool = new MemPool();
  const kube = new FakeKube();
  const audit = new FakeAudit();
  const github = new FakeGitHubApp();
  const runners = new Runners({
    pool,
    kube,
    audit,
    github,
    cards: cards || {
      async call(_slug, tool) {
        if (tool !== 'planka_get_card') throw new Error(tool);
        return { item: { id: '120', description: cardDescription(brief, repo) } };
      },
    },
    jobTemplate: TEMPLATE,
    config: {
      ...CFG,
      llm: { enabled: true },
      ...config,
    },
  });
  return { pool, kube, audit, github, runners };
}

function envMap(manifest) {
  return Object.fromEntries(
    manifest.spec.template.spec.containers[0].env.map((entry) => [entry.name, entry.value]),
  );
}

test('constants match current runner merge classes and playbooks', () => {
  assert.deepEqual(PULL_REQUEST_CLASSES, ['green', 'a', 'b', 'core']);
  assert.deepEqual(PULL_REQUEST_PLAYBOOKS, ['bug-fix', 'feature', 'refactor', 'babysit']);
});

test('validatePullRequestBrief accepts valid Class tokens bare and with trailing prose', () => {
  const cases = [
    'Class: green',
    'Class: a',
    'Class: b',
    'Class: core',
    'Class: a.',
    'Class: a. Reviewer merges on approve plus green checks.',
    'Class: b — human merges.',
    'Class: b – human merges',
    'Class: b - human merges',
    'Class: b, human merges',
    'Class: b: human merges',
    'Class: b; cost impact: none',
    'Class: core (owner merges)',
    'Class: a reviewer merges on green checks',
    '  Class:   core   — owner sign-off required  ',
  ];
  for (const classLine of cases) {
    const res = validatePullRequestBrief({
      pullRequest: true,
      body: `${BASE_NOTE}\n${classLine}\nPlaybook: feature`,
    });
    assert.equal(res.ok, true, `expected valid: ${classLine}, got: ${res.message}`);
    assert.equal(res.errors.length, 0);
  }
});

test('validatePullRequestBrief accepts valid Playbook tokens bare and with trailing prose', () => {
  const cases = [
    'Playbook: feature',
    'Playbook: refactor',
    'Playbook: babysit',
    'Playbook: feature.',
    'Playbook: feature. Data shape below.',
    'Playbook: refactor (no behavior change)',
    'Playbook: babysit: fix CI on PR #123',
    'Playbook: refactor, keep checks green',
    'Playbook: feature; see section 2',
    'Playbook: feature — add opt-in flag',
    'Playbook: babysit – drive to merge-ready',
  ];
  for (const playbookLine of cases) {
    const res = validatePullRequestBrief({
      pullRequest: true,
      body: `${BASE_NOTE}\nClass: a\n${playbookLine}`,
    });
    assert.equal(res.ok, true, `expected valid: ${playbookLine}, got: ${res.message}`);
    assert.equal(res.errors.length, 0);
  }
});

test('bug-fix with trailing prose still enforces failing command or waiver', () => {
  const okWithCommand = validatePullRequestBrief({
    pullRequest: true,
    body: [
      BASE_NOTE,
      'Class: b — human merges',
      'Playbook: bug-fix — repro first',
      '## ACCEPTANCE',
      '- node --test services/control-api/test/pr_brief_metadata.test.js',
    ].join('\n'),
  });
  assert.equal(okWithCommand.ok, true, okWithCommand.message);

  const okWithWaiver = validatePullRequestBrief({
    pullRequest: true,
    body: [
      BASE_NOTE,
      'Class: a. Reviewer merges.',
      'Playbook: bug-fix (production race)',
      'no-automated-repro: only reproduces under live scheduler jitter',
    ].join('\n'),
  });
  assert.equal(okWithWaiver.ok, true, okWithWaiver.message);

  const missingRepro = validatePullRequestBrief({
    pullRequest: true,
    body: [
      BASE_NOTE,
      'Class: a',
      'Playbook: bug-fix — repro first',
      '## ACCEPTANCE',
      '- behavior looks right',
    ].join('\n'),
  });
  assert.equal(missingRepro.ok, false);
  assert.match(missingRepro.message, /failing command/);
});

test('validatePullRequestBrief rejects missing, empty, unrecognized, and malformed Class lines', () => {
  const bad = [
    ['missing', 'Playbook: feature', /Class line/],
    ['empty', 'Class:\nPlaybook: feature', /Class line is empty/],
    ['whitespace only', 'Class:   \t \nPlaybook: feature', /Class line is empty/],
    ['unknown word', 'Class: banana\nPlaybook: feature', /invalid Class line value "banana"/],
    ['uppercase', 'Class: A\nPlaybook: feature', /invalid Class line value "A"/],
    ['risk class', 'Class: R1\nPlaybook: feature', /invalid Class line value "R1"/],
    ['attached dot', 'Class: a.b\nPlaybook: feature', /invalid Class line value "a\.b"/],
    ['double dot', 'Class: a..\nPlaybook: feature', /invalid Class line value "a\.\."/],
    [
      'attached suffix',
      'Class: core-extra\nPlaybook: feature',
      /invalid Class line value "core-extra"/,
    ],
    ['attached underscore', 'Class: a_foo\nPlaybook: feature', /invalid Class line value "a_foo"/],
    ['slash', 'Class: a/b\nPlaybook: feature', /invalid Class line value "a\/b"/],
    ['pipe', 'Class: a|b\nPlaybook: feature', /invalid Class line value "a\|b"/],
    ['comma no space', 'Class: b,human\nPlaybook: feature', /invalid Class line value "b,human"/],
    ['placeholder', 'Class: <a | b | core>\nPlaybook: feature', /invalid Class line value/],
    ['leading dash', 'Class: — reason\nPlaybook: feature', /invalid Class line value/],
    ['dangling em-dash', 'Class: a —\nPlaybook: feature', /malformed Class line for "a"/],
    ['dangling colon', 'Class: b:\nPlaybook: feature', /malformed Class line for "b"/],
    ['empty parens', 'Class: core ()\nPlaybook: feature', /malformed Class line for "core"/],
    ['dangling comma', 'Class: a,\nPlaybook: feature', /malformed Class line for "a"/],
    ['fenced only', '```\nClass: a\n```\nPlaybook: feature', /Class line/],
    [
      'malformed before valid',
      'Class: bogus\nClass: a\nPlaybook: feature',
      /invalid Class line value "bogus"/,
    ],
  ];
  for (const [label, body, pattern] of bad) {
    const res = validatePullRequestBrief({ pullRequest: true, body });
    assert.equal(res.ok, false, `expected failure for ${label}`);
    assert.match(res.message, pattern, `${label}: ${res.message}`);
    assert.throws(
      () => assertPullRequestBrief({ pullRequest: true, body }),
      (err) => err.status === 400 && pattern.test(err.message),
      label,
    );
  }
});

test('validatePullRequestBrief rejects missing, empty, unrecognized, and malformed Playbook lines', () => {
  const bad = [
    ['missing', 'Class: a', /Playbook line/],
    ['empty', 'Class: a\nPlaybook:', /Playbook line is empty/],
    ['unknown', 'Class: a\nPlaybook: refactoring', /invalid Playbook value "refactoring"/],
    ['capitalized', 'Class: a\nPlaybook: Feature', /invalid Playbook value "Feature"/],
    [
      'investigation',
      'Class: a\nPlaybook: investigation',
      /invalid Playbook value "investigation"/,
    ],
    [
      'attached suffix',
      'Class: a\nPlaybook: bug-fix-extra',
      /invalid Playbook value "bug-fix-extra"/,
    ],
    ['attached dot', 'Class: a\nPlaybook: bug-fix.v2', /invalid Playbook value "bug-fix\.v2"/],
    ['slash', 'Class: a\nPlaybook: feature/v2', /invalid Playbook value "feature\/v2"/],
    ['placeholder', 'Class: a\nPlaybook: <bug-fix | feature>', /invalid Playbook value/],
    ['dangling em-dash', 'Class: a\nPlaybook: bug-fix —', /malformed Playbook line for "bug-fix"/],
    [
      'dangling parens',
      'Class: a\nPlaybook: refactor ()',
      /malformed Playbook line for "refactor"/,
    ],
    ['fenced only', 'Class: a\n~~~\nPlaybook: feature\n~~~', /Playbook line/],
    [
      'malformed before valid',
      'Class: a\nPlaybook: nope\nPlaybook: feature',
      /invalid Playbook value "nope"/,
    ],
  ];
  for (const [label, body, pattern] of bad) {
    const res = validatePullRequestBrief({ pullRequest: true, body });
    assert.equal(res.ok, false, `expected failure for ${label}`);
    assert.match(res.message, pattern, `${label}: ${res.message}`);
  }
});

test('validatePullRequestBrief validates structured task.playbook when provided', () => {
  const valid = validatePullRequestBrief({
    pullRequest: true,
    body: 'Class: a',
    task: { kind: 'llm', playbook: 'feature', brief: 'Class: a' },
  });
  assert.equal(valid.ok, true, valid.message);

  for (const badPlaybook of ['', '   ', 'Feature', 'bug-fix\n## injected', 'unknown', 42]) {
    const res = validatePullRequestBrief({
      pullRequest: true,
      body: 'Class: a\nPlaybook: feature',
      task: { kind: 'llm', playbook: badPlaybook, brief: 'Class: a\nPlaybook: feature' },
    });
    assert.equal(
      res.ok,
      false,
      `expected failure for task.playbook=${JSON.stringify(badPlaybook)}`,
    );
    assert.match(res.message, /Playbook/);
  }
});

test('validatePullRequestBrief collects actionable details for multiple invalid fields', () => {
  const res = validatePullRequestBrief({
    pullRequest: true,
    body: 'Just prose with no metadata headers.',
  });
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 2);
  assert.deepEqual(
    res.errors.map((e) => e.field),
    ['Class', 'Playbook'],
  );
  assert.match(res.message, /^pull request brief metadata invalid:/);
  assert.match(res.message, /Class line/);
  assert.match(res.message, /Playbook/);
});

test('validatePullRequestBrief sanitizes echoed invalid tokens', () => {
  const longToken = `bad\u0007\n${'x'.repeat(80)}`;
  const res = validatePullRequestBrief({
    pullRequest: true,
    body: `Class: ${longToken}\nPlaybook: feature`,
  });
  assert.equal(res.ok, false);
  for (const ch of res.message) {
    const code = ch.charCodeAt(0);
    assert.ok(code > 0x1f && code !== 0x7f, `unexpected control character code ${code}`);
  }
  const quoted = /"([^"]+)"/.exec(res.message)?.[1] || '';
  assert.ok(quoted.length <= 40, `token too long: ${quoted.length}`);
});

test('validatePullRequestBrief skips non-PR inputs', () => {
  assert.deepEqual(validatePullRequestBrief(null), {
    ok: true,
    skipped: true,
    skipReason: 'non-pr',
    errors: [],
    message: '',
  });
  assert.deepEqual(validatePullRequestBrief({ pullRequest: false, body: '' }), {
    ok: true,
    skipped: true,
    skipReason: 'non-pr',
    errors: [],
    message: '',
  });
  assert.equal(assertPullRequestBrief({ pullRequest: false, body: '' }).pullRequest, false);
});

test('existing workloads pass when RUNNER_VALIDATE_PR_METADATA (validatePrMetadata) is off', async () => {
  for (const validatePrMetadata of [undefined, false]) {
    const { runners, pool, kube } = makeRig({
      config: {
        ...(validatePrMetadata !== undefined ? { validatePrMetadata } : {}),
        softwareFactory: { enabled: false, playbooks: false },
      },
    });
    const created = await runners.dispatchCard({ card: CARD_URL }, AGENT);
    assert.equal(created.status, 'queued');
    assert.equal(pool.tables.runners.length, 1);
    assert.equal(kube.jobs.length, 1);
    assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(kube.jobs[0].manifest), false);
  }
});

test('validatePrMetadata enforces Class and Playbook independently of SF_PLAYBOOKS on dispatchCard', async () => {
  const sfOff = { enabled: false, playbooks: false };

  // Operator route refused with no DB row or Job created.
  const badOp = makeRig({
    brief: `${BASE_NOTE}\nClass: bogus`,
    config: { validatePrMetadata: true, softwareFactory: sfOff },
  });
  await assert.rejects(
    () => badOp.runners.dispatchCard({ card: CARD_URL }, AGENT, { route: 'operator' }),
    (err) =>
      err.status === 400 &&
      /invalid Class line value "bogus"/.test(err.message) &&
      /Playbook/.test(err.message),
  );
  assert.equal(badOp.pool.tables.runners.length, 0);
  assert.equal(badOp.kube.jobs.length, 0);

  // Tenant route refused.
  const badTenant = makeRig({
    brief: `${BASE_NOTE}\nPlaybook: feature`,
    repo: CONTENT_REPO,
    config: {
      validatePrMetadata: true,
      softwareFactory: sfOff,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
      tenantRepos: { acme: CONTENT_REPO },
    },
  });
  await assert.rejects(
    () =>
      badTenant.runners.dispatchCard({ card: CARD_URL }, TENANT_AGENT, {
        slug: 'acme',
        route: 'tenant',
      }),
    (err) => err.status === 400 && /Class line/.test(err.message),
  );
  assert.equal(badTenant.pool.tables.runners.length, 0);
  assert.equal(badTenant.kube.jobs.length, 0);

  // Hub route refused.
  const badHub = makeRig({
    brief: `${BASE_NOTE}\nClass: a —\nPlaybook: feature\n${SOURCE_LINE}`,
    config: {
      validatePrMetadata: true,
      softwareFactory: sfOff,
      repoPolicies: {
        [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['hub-agent', 'human'] },
      },
    },
  });
  await assert.rejects(
    () => badHub.runners.dispatchCard({ card: CARD_URL }, HUMAN_ADMIN, { route: 'hub' }),
    (err) => err.status === 400 && /malformed Class line for "a"/.test(err.message),
  );
  assert.equal(badHub.pool.tables.runners.length, 0);
  assert.equal(badHub.kube.jobs.length, 0);

  // Valid card with trailing prose passes and sets RUNNER_VALIDATE_PR_METADATA=true on the Job.
  const good = makeRig({
    brief: `${BASE_NOTE}\nClass: a. Reviewer merges on green checks.\nPlaybook: feature — add flag.\n${SOURCE_LINE}`,
    config: { validatePrMetadata: true, softwareFactory: sfOff },
  });
  const created = await good.runners.dispatchCard({ card: CARD_URL }, AGENT);
  assert.equal(created.status, 'queued');
  assert.equal(good.kube.jobs.length, 1);
  assert.equal(envMap(good.kube.jobs[0].manifest).RUNNER_VALIDATE_PR_METADATA, 'true');
});

test('validatePrMetadata enforces on direct runners.create() and skips reviewId continuations', async () => {
  const { runners, pool, kube } = makeRig({
    config: { validatePrMetadata: true, softwareFactory: { enabled: false, playbooks: false } },
  });

  const missingInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: add note',
      body: 'No metadata here.',
      reason: 'test validation',
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/note.md', line: 'hi' }] },
    },
    { allowedRepos: [REPO] },
  );
  await assert.rejects(
    () => runners.create(missingInput, AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);

  // Check-fix continuations carry reviewId and diagnostic context rather than a card brief.
  const checkfixInput = { ...missingInput, reviewId: 'review-123' };
  const cf = await runners.create(checkfixInput, AGENT);
  assert.equal(cf.status, 'queued');
  assert.equal(kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(kube.jobs[0].manifest), false);

  // Direct create with valid metadata passes and injects RUNNER_VALIDATE_PR_METADATA=true.
  const validInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: add note',
      body: 'Class: b — human merges.\nPlaybook: feature. New flag.',
      reason: 'test validation',
      task: { kind: 'edit', ops: [{ op: 'append-line', path: 'docs/note.md', line: 'hi' }] },
    },
    { allowedRepos: [REPO] },
  );
  const ok = await runners.create(validInput, AGENT);
  assert.equal(ok.status, 'queued');
  assert.equal(kube.jobs.length, 2);
  assert.equal(envMap(kube.jobs[1].manifest).RUNNER_VALIDATE_PR_METADATA, 'true');
});

test('non-PR jobs pass when validatePrMetadata is on (preview push and subagent)', async () => {
  const slug = 'acme';
  const branch = `site-preview/${slug}`;
  const previewRig = makeRig({
    config: {
      validatePrMetadata: true,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { [slug]: [{ repo: CONTENT_REPO, paths: ['site/**'], ops: ['write'] }] },
      tenantRepos: { [slug]: CONTENT_REPO },
    },
  });
  const preview = await previewRig.runners.dispatchCard(
    {
      title: 'site: tweak hero',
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
  assert.equal(preview.pullRequest, false);
  assert.equal(previewRig.kube.jobs.length, 1);

  const subagentCard = [
    '## BRIEF',
    'Research the doc layout without Class or Playbook.',
    '## SCOPE',
    'agent: researcher',
    '## BUDGET',
    'budget_usd: 1',
    'runner: subagent',
  ].join('\n');
  const directives = {
    created: [],
    async create(_slug, payload) {
      const row = { id: 'dir-1', ...payload };
      this.created.push(row);
      return row;
    },
  };
  const subRig = makeRig({
    config: { validatePrMetadata: true },
    cards: {
      async call(_slug, tool) {
        if (tool !== 'planka_get_card') throw new Error(tool);
        return { item: { id: '120', description: subagentCard } };
      },
    },
  });
  subRig.runners.directives = directives;
  const sub = await subRig.runners.dispatchCard({ card: CARD_URL }, AGENT);
  assert.equal(sub.kind, 'subagent');
  assert.equal(directives.created.length, 1);
  assert.equal(subRig.kube.jobs.length, 0);
});

test('renderJob omits RUNNER_VALIDATE_PR_METADATA by default and sets true when enabled', () => {
  const args = {
    id: '11111111-2222-3333-4444-555555555555',
    namespace: 'runners',
    requester: 'hub-agent:engineering',
    repo: REPO,
    controlApiUrl: 'http://control-api.platform.svc.cluster.local:8080',
    bootstrapToken: 'axr_testtoken',
    timeoutSeconds: 1800,
  };
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(renderJob(TEMPLATE, args)), false);
  assert.equal(
    'RUNNER_VALIDATE_PR_METADATA' in
      envMap(renderJob(TEMPLATE, { ...args, validatePrMetadata: false })),
    false,
  );
  assert.equal(
    envMap(renderJob(TEMPLATE, { ...args, validatePrMetadata: true })).RUNNER_VALIDATE_PR_METADATA,
    'true',
  );
});
