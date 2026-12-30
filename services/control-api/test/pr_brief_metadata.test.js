// Opt-in pull-request Class and Playbook metadata validation for Control API runner dispatch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CheckFixLoop } from '../src/checkfix.js';
import { parseMergeClassesPolicy } from '../src/mergeclasses.js';
import {
  PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
  PULL_REQUEST_CLASSES,
  PULL_REQUEST_PLAYBOOKS,
  shouldValidatePrMetadata,
  validatePullRequestBrief,
} from '../src/pr-brief-metadata.js';
import { Reviews } from '../src/reviews.js';
import {
  assertPullRequestBrief,
  parseRepoPolicies,
  Runners,
  renderJob,
  validateRunnerInput,
  validateTenantRunnerInput,
} from '../src/runners.js';
import { SiteProvisioner } from '../src/siteprovision.js';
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

const TEMPLATE_WITH_PR_METADATA = {
  ...TEMPLATE,
  spec: {
    ...TEMPLATE.spec,
    template: {
      ...TEMPLATE.spec.template,
      spec: {
        ...TEMPLATE.spec.template.spec,
        containers: [
          {
            ...TEMPLATE.spec.template.spec.containers[0],
            env: [
              { name: 'GIT_TERMINAL_PROMPT', value: '0' },
              { name: 'RUNNER_VALIDATE_PR_METADATA', value: 'true' },
            ],
          },
        ],
      },
    },
  },
};

function makeRig({
  brief = `${BASE_NOTE}\n${SOURCE_LINE}`,
  repo = REPO,
  config = {},
  cards = null,
  jobTemplate = TEMPLATE,
  github = null,
  llmKeys = null,
} = {}) {
  const pool = new MemPool();
  const kube = new FakeKube();
  const audit = new FakeAudit();
  const gh = github || new FakeGitHubApp();
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: gh,
    ...(llmKeys ? { llmKeys } : {}),
    cards: cards || {
      async call(_slug, tool) {
        if (tool !== 'planka_get_card') throw new Error(tool);
        return { item: { id: '120', description: cardDescription(brief, repo) } };
      },
    },
    jobTemplate,
    config: {
      ...CFG,
      llm: { enabled: true },
      ...config,
    },
  });
  return { pool, kube, audit, github: gh, runners };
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
      () => assertPullRequestBrief({ pullRequest: true, body }, { strict: true }),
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

test('legacy SF_PLAYBOOKS semantics are preserved when validatePrMetadata is off', async () => {
  const sfOn = { enabled: true, playbooks: true };

  // Arbitrary [A-Za-z0-9][A-Za-z0-9._-]* Class tokens remain accepted when only SF_PLAYBOOKS is on.
  for (const classToken of ['docs', 'B', 'Core', 'yellow', 'red']) {
    for (const validatePrMetadata of [undefined, false]) {
      const { runners, pool, kube } = makeRig({
        brief: `${BASE_NOTE}\nClass: ${classToken}\nPlaybook: feature`,
        config: {
          ...(validatePrMetadata !== undefined ? { validatePrMetadata } : {}),
          softwareFactory: sfOn,
        },
      });
      const created = await runners.dispatchCard({ card: CARD_URL }, AGENT);
      assert.equal(created.status, 'queued', `expected legacy accept for Class: ${classToken}`);
      assert.equal(pool.tables.runners.length, 1);
      assert.equal(kube.jobs.length, 1);
      const env = envMap(kube.jobs[0].manifest);
      assert.equal(env.SF_PLAYBOOKS, 'true');
      assert.equal('RUNNER_VALIDATE_PR_METADATA' in env, false);
    }
  }

  // Trailing text on Class/Playbook remains rejected with the original single-field messages.
  for (const badClass of ['Class: a. reason', 'Class: b — human merges']) {
    const { runners, pool, kube } = makeRig({
      brief: `${BASE_NOTE}\n${badClass}\nPlaybook: feature`,
      config: { validatePrMetadata: false, softwareFactory: sfOn },
    });
    await assert.rejects(
      () => runners.dispatchCard({ card: CARD_URL }, AGENT),
      (err) => err.status === 400 && err.message === 'a pull request runner needs a Class line',
    );
    assert.equal(pool.tables.runners.length, 0);
    assert.equal(kube.jobs.length, 0);
  }

  const badPlaybook = makeRig({
    brief: `${BASE_NOTE}\nClass: core\nPlaybook: feature because x`,
    config: { validatePrMetadata: false, softwareFactory: sfOn },
  });
  await assert.rejects(
    () => badPlaybook.runners.dispatchCard({ card: CARD_URL }, AGENT),
    (err) =>
      err.status === 400 &&
      err.message ===
        'a pull request runner needs Playbook: bug-fix, feature, refactor, or babysit',
  );
  assert.equal(badPlaybook.pool.tables.runners.length, 0);
  assert.equal(badPlaybook.kube.jobs.length, 0);

  // Two problems at once still return only the first (Class) message.
  const missingBoth = makeRig({
    brief: BASE_NOTE,
    config: { validatePrMetadata: false, softwareFactory: sfOn },
  });
  await assert.rejects(
    () => missingBoth.runners.dispatchCard({ card: CARD_URL }, AGENT),
    (err) => err.status === 400 && err.message === 'a pull request runner needs a Class line',
  );

  // Default (non-strict) assertPullRequestBrief reads body only and ignores task.brief/task.playbook.
  assert.throws(
    () =>
      assertPullRequestBrief({
        pullRequest: true,
        body: BASE_NOTE,
        task: { kind: 'llm', brief: 'Class: a\nPlaybook: feature' },
      }),
    (err) => err.status === 400 && err.message === 'a pull request runner needs a Class line',
  );
  assert.doesNotThrow(() =>
    assertPullRequestBrief({
      pullRequest: true,
      body: 'Class: docs\nPlaybook: feature',
      task: { kind: 'llm', brief: 'Class: bad\nPlaybook: bad', playbook: 'invalid' },
    }),
  );
});

test('validatePrMetadata=true takes precedence over legacy SF_PLAYBOOKS rules when both are on', async () => {
  const sfOn = { enabled: true, playbooks: true };

  const validTrailing = makeRig({
    brief: `${BASE_NOTE}\nClass: a. Reviewer merges.\nPlaybook: feature — opt-in`,
    config: { validatePrMetadata: true, softwareFactory: sfOn },
  });
  const created = await validTrailing.runners.dispatchCard({ card: CARD_URL }, AGENT);
  assert.equal(created.status, 'queued');
  const env = envMap(validTrailing.kube.jobs[0].manifest);
  assert.equal(env.SF_PLAYBOOKS, 'true');
  assert.equal(env.RUNNER_VALIDATE_PR_METADATA, 'true');

  const invalidClass = makeRig({
    brief: `${BASE_NOTE}\nClass: docs\nPlaybook: feature`,
    config: { validatePrMetadata: true, softwareFactory: sfOn },
  });
  await assert.rejects(
    () => invalidClass.runners.dispatchCard({ card: CARD_URL }, AGENT),
    (err) => err.status === 400 && /invalid Class line value "docs"/.test(err.message),
  );
  assert.equal(invalidClass.pool.tables.runners.length, 0);
  assert.equal(invalidClass.kube.jobs.length, 0);
});

test('dispatch exempt from strict validation still applies legacy SF_PLAYBOOKS rules', async () => {
  const config = { validatePrMetadata: true, softwareFactory: { enabled: true, playbooks: true } };
  const internal = { ...AGENT, kind: 'control-api' };
  const rig = makeRig({ brief: BASE_NOTE, config });
  await assert.rejects(
    () => rig.runners.dispatchCard({ card: CARD_URL }, internal),
    (err) => err.status === 400 && /needs a Class line/.test(err.message),
  );
  assert.equal(rig.kube.jobs.length, 0);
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

test('validatePrMetadata enforces on direct llm runners.create() and rejects caller-supplied reviewId', async () => {
  const { runners, pool, kube } = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    llmKeys: {
      enabled: true,
      async mint() {
        return {
          alias: 'key-1',
          token: 'test-key',
          budgetUsd: 1,
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
      async revoke() {},
    },
    config: {
      validatePrMetadata: true,
      softwareFactory: { enabled: false, playbooks: false },
    },
  });

  const missingInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: add note',
      body: 'No metadata here.',
      reason: 'test validation',
      task: {
        kind: 'llm',
        brief: 'Update the operator runbook with no metadata headers.',
      },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  await assert.rejects(
    () => runners.create(missingInput, AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);

  // Forged caller-supplied reviewId and spoofed exemption markers in request body
  // must NOT bypass strict validation.
  const forgedInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: add note',
      body: 'No metadata here.',
      reason: 'test validation',
      reviewId: 'review-forged-123',
      reviewContinuation: true,
      prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      task: {
        kind: 'llm',
        brief: 'Update the operator runbook with no metadata headers.',
        reviewContinuation: true,
        prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
        existingHead: { branch: 'card/120', prNumber: 50, headSha: 'a'.repeat(40) },
      },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  assert.equal(forgedInput.reviewId, 'review-forged-123');
  assert.equal(forgedInput.reviewContinuation, undefined);
  assert.equal(forgedInput.prMetadataExempt, undefined);
  assert.equal(forgedInput.task.reviewContinuation, undefined);
  assert.equal(forgedInput.task.prMetadataExempt, undefined);
  assert.equal(forgedInput.task.existingHead, undefined);
  await assert.rejects(
    () => runners.create(forgedInput, AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  assert.equal(pool.tables.runners.length, 0);
  assert.equal(kube.jobs.length, 0);

  // Tenant caller with a forged reviewId is also rejected.
  const tenantRig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    config: {
      validatePrMetadata: true,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
      tenantRepos: { acme: CONTENT_REPO },
    },
  });
  const forgedTenantInput = validateTenantRunnerInput(
    {
      title: 'docs: add note',
      body: 'No metadata here.',
      reason: 'tenant test validation',
      reviewId: 'review-forged-tenant',
      task: {
        kind: 'llm',
        brief: 'Update tenant docs without Class or Playbook.',
      },
    },
    {
      slug: 'acme',
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
      llmEnabled: true,
    },
  );
  await assert.rejects(
    () => tenantRig.runners.create(forgedTenantInput, TENANT_AGENT, { slug: 'acme' }),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  assert.equal(tenantRig.pool.tables.runners.length, 0);
  assert.equal(tenantRig.kube.jobs.length, 0);

  // Direct create with valid metadata passes and injects RUNNER_VALIDATE_PR_METADATA=true
  // (an untrusted reviewId is stored in the ledger for correlation, never emitted on claim or exempt).
  const validInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: add note',
      body: 'Class: b — human merges.\nPlaybook: feature. New flag.',
      reason: 'test validation',
      reviewId: 'review-forged-123',
      task: {
        kind: 'llm',
        brief: 'Class: b — human merges.\nPlaybook: feature. New flag.\nUpdate runbook.',
      },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  const ok = await runners.create(validInput, AGENT);
  assert.equal(ok.status, 'queued');
  assert.equal(ok.reviewId, 'review-forged-123');
  assert.equal(kube.jobs.length, 1);
  assert.equal(envMap(kube.jobs[0].manifest).RUNNER_VALIDATE_PR_METADATA, 'true');
  const claimedValid = await runners.claim(ok.id, {
    kind: 'runner',
    runnerId: ok.id,
    slug: ok.slug,
  });
  assert.equal('reviewId' in claimedValid, false);
  assert.equal('prMetadataExempt' in claimedValid, false);
  assert.equal(claimedValid.task.reviewContinuation, undefined);
});

test('validatePrMetadata only exempts server-verified review continuations bound to a real review row', async () => {
  const SHA_1 = '1'.repeat(40);
  const SHA_2 = '2'.repeat(40);
  const llmKeys = {
    enabled: true,
    async mint() {
      return {
        alias: 'key-cf',
        token: 'test-key',
        budgetUsd: 2,
        expiresAt: '2099-01-01T00:00:00Z',
      };
    },
    async revoke() {},
  };

  // Seed an origin runner + real review row for hub PR #50 (card 101).
  const github = new FakeGitHubApp();
  github.pulls = {
    [`${REPO}#50`]: {
      number: 50,
      title: 'docs: add note',
      state: 'open',
      merged: false,
      draft: true,
      headSha: SHA_1,
      headRef: 'card/101',
      baseRef: 'main',
      url: `https://github.com/${REPO}/pull/50`,
    },
  };
  github.commitChecks = async (_repo, sha) =>
    sha === SHA_1
      ? {
          pending: 0,
          failed: 1,
          total: 1,
          superseded: 0,
          names: ['unit-tests'],
          outcomes: [
            {
              name: 'unit-tests',
              kind: 'check',
              state: 'failure',
              id: '101',
              url: `https://github.com/${REPO}/runs/101`,
              title: 'Test failed',
              summary: 'assert failed',
            },
          ],
        }
      : {
          pending: 0,
          failed: 1,
          total: 2,
          superseded: 0,
          names: ['unit-tests', 'lint'],
          outcomes: [
            { name: 'unit-tests', kind: 'check', state: 'success', id: '101' },
            {
              name: 'lint',
              kind: 'check',
              state: 'failure',
              id: '102',
              url: `https://github.com/${REPO}/runs/102`,
              title: 'Lint failed',
              summary: 'formatting',
            },
          ],
        };
  const rig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    github,
    llmKeys,
    config: {
      validatePrMetadata: true,
      softwareFactory: { enabled: true, playbooks: true },
      repoPolicies: parseRepoPolicies({
        [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['hub-agent', 'hub'] },
      }),
    },
  });
  const originRunnerId = '00000000-0000-4000-8000-000000000101';
  rig.pool.tables.runners.push({
    id: originRunnerId,
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    base: 'main',
    branch: 'card/101',
    title: 'docs: add note',
    body: 'Class: a\nPlaybook: feature',
    task: {
      kind: 'llm',
      brief: 'Class: a\nPlaybook: feature',
      verify: ['npm test'],
      paths: ['docs/**'],
    },
    reason: 'dispatched from card 101',
    ticket: '',
    review: true,
    pull_request: true,
    status: 'succeeded',
    job_name: 'runner-00000000',
    result: { report: 'opened PR' },
    pr: { url: `https://github.com/${REPO}/pull/50`, number: 50, branch: 'card/101', sha: SHA_1 },
    created_at: new Date(),
    completed_at: new Date(),
    card: 'https://boards.example.test/cards/101',
    card_id: '101',
    budget_usd: 5,
    timeout_seconds: 1800,
    tier: 'budget',
    owns: ['docs/**'],
    dispatch_generation: 1,
    dispatch_owner: 'engineering',
    supersedes_runner_id: null,
    check_fix_rounds: 0,
    continuations: 0,
    question: null,
    build_id: 'card:101',
    parent_run_id: null,
    review_id: null,
    target: 'other',
    track: 'quick',
    coder_runs: 1,
    change_rounds: 0,
    elapsed_ms: 1000,
    outcome: 'succeeded',
  });
  const reviews = new Reviews({
    pool: rig.pool,
    github,
    audit: rig.audit,
    config: { enabled: true, hubSlug: 'hub' },
  });
  const realReview = await reviews.requestForRunner({
    id: originRunnerId,
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/50`, number: 50, sha: SHA_1 },
  });

  const makeContinuationInput = (overrides = {}) => ({
    repo: REPO,
    base: 'main',
    branch: 'card/101',
    title: 'docs: add note (check-fix #1)',
    body: 'Fix failing unit-tests on PR #50 (no Class or Playbook).',
    reason: 'check-fix round 1',
    ticket: '',
    review: true,
    pullRequest: true,
    card: 'https://boards.example.test/cards/101',
    cardId: '101',
    owns: ['docs/**'],
    parentRunId: originRunnerId,
    reviewId: realReview.id,
    task: {
      kind: 'llm',
      brief: 'Fix failing unit-tests on PR #50 (no Class or Playbook).',
      verify: ['npm test'],
      resume: true,
      paths: ['docs/**'],
      existingHead: { branch: 'card/101', prNumber: 50, headSha: SHA_1 },
    },
    ...overrides,
  });

  // 1. Even a REAL reviewId from the DB MUST NOT bypass when supplied by a caller
  //    without the server-only reviewContinuation: true option.
  const callerWithRealReviewId = validateRunnerInput(
    {
      repo: REPO,
      title: 'docs: sneak without metadata',
      body: 'No Class or Playbook.',
      reason: 'caller supplied real review id',
      reviewId: realReview.id,
      cardId: '101',
      branch: 'card/101',
      task: { kind: 'llm', brief: 'Sneak change without Class or Playbook.' },
    },
    { allowedRepos: [REPO], llmEnabled: true },
  );
  await assert.rejects(
    () => rig.runners.create(callerWithRealReviewId, AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  // Even calling runners.create directly with a full existingHead + real reviewId
  // but without { reviewContinuation: true } is refused.
  await assert.rejects(
    () => rig.runners.create(makeContinuationInput(), AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );

  // 2. With { reviewContinuation: true }, missing, forged, or misbound reviewIds MUST STILL fail 400.
  const unrelatedRunnerId = '00000000-0000-4000-8000-000000000999';
  rig.pool.tables.runners.push({
    ...rig.pool.tables.runners[0],
    id: unrelatedRunnerId,
    card_id: '101',
    review_id: 'other-review-id',
  });
  const badContinuations = [
    ['missing reviewId', makeContinuationInput({ reviewId: null }), {}],
    ['empty reviewId', makeContinuationInput({ reviewId: '   ' }), {}],
    ['forged reviewId', makeContinuationInput({ reviewId: 'nonexistent-review-id' }), {}],
    ['wrong slug', makeContinuationInput(), { slug: 'acme' }],
    ['wrong repo', makeContinuationInput({ repo: CONTENT_REPO }), {}],
    [
      'wrong prNumber',
      makeContinuationInput({
        task: {
          ...makeContinuationInput().task,
          existingHead: { branch: 'card/101', prNumber: 999, headSha: SHA_1 },
        },
      }),
      {},
    ],
    [
      'missing existingHead',
      makeContinuationInput({
        task: { kind: 'llm', brief: 'No existingHead', verify: [], paths: ['docs/**'] },
      }),
      {},
    ],
    [
      'branch mismatch',
      makeContinuationInput({
        branch: 'card/101-other',
        task: {
          ...makeContinuationInput().task,
          existingHead: { branch: 'card/101', prNumber: 50, headSha: SHA_1 },
        },
      }),
      {},
    ],
    [
      'missing headSha when review has headSha',
      makeContinuationInput({
        task: {
          ...makeContinuationInput().task,
          existingHead: { branch: 'card/101', prNumber: 50, headSha: '' },
        },
      }),
      {},
    ],
    [
      'malformed headSha',
      makeContinuationInput({
        task: {
          ...makeContinuationInput().task,
          existingHead: { branch: 'card/101', prNumber: 50, headSha: 'not-a-sha!' },
        },
      }),
      {},
    ],
    ['wrong cardId', makeContinuationInput({ cardId: '999', card: null }), {}],
    [
      'missing cardId when origin has cardId',
      makeContinuationInput({ cardId: null, card: null }),
      {},
    ],
    ['unrelated parentRunId', makeContinuationInput({ parentRunId: unrelatedRunnerId }), {}],
  ];
  for (const [label, badInput, opts] of badContinuations) {
    await assert.rejects(
      () => rig.runners.create(badInput, AGENT, { ...opts, reviewContinuation: true }),
      (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
      `expected 400 for ${label}`,
    );
  }
  assert.equal(rig.kube.jobs.length, 0);

  // 3. Legitimate CheckFixLoop dispatch (Round 1 and Round 2 with advanced head SHA)
  //    passes with validatePrMetadata: true, omits RUNNER_VALIDATE_PR_METADATA, and
  //    emits server-derived prMetadataExempt: 'review-continuation' on claim().
  const checkfix = new CheckFixLoop({
    pool: rig.pool,
    reviews,
    runners: rig.runners,
    github,
    audit: rig.audit,
    config: { enabled: true, hubSlug: 'hub', maxAutoReruns: 0, maxFixRounds: 2 },
  });

  const step1 = await checkfix.step(realReview, { principal: AGENT, input: {} });
  assert.equal(step1.action, 'dispatch_fix');
  assert.equal(step1.fixRound, 1);
  assert.equal(rig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(rig.kube.jobs[0].manifest), false);

  const claim1 = await rig.runners.claim(step1.runner.id, {
    kind: 'runner',
    runnerId: step1.runner.id,
    slug: 'hub',
  });
  assert.equal(claim1.reviewId, realReview.id);
  assert.equal(claim1.prMetadataExempt, PR_METADATA_EXEMPT_REVIEW_CONTINUATION);

  // Complete Round 1 and advance PR head to SHA_2 -> Round 2 also succeeds.
  rig.pool.tables.runners.find((r) => r.id === step1.runner.id).status = 'succeeded';
  github.pulls[`${REPO}#50`].headSha = SHA_2;
  const step2 = await checkfix.step(realReview, { principal: AGENT, input: {} });
  assert.equal(step2.action, 'dispatch_fix');
  assert.equal(step2.fixRound, 2);
  assert.equal(rig.kube.jobs.length, 2);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(rig.kube.jobs[1].manifest), false);

  const claim2 = await rig.runners.claim(step2.runner.id, {
    kind: 'runner',
    runnerId: step2.runner.id,
    slug: 'hub',
  });
  assert.equal(claim2.reviewId, realReview.id);
  assert.equal(claim2.prMetadataExempt, PR_METADATA_EXEMPT_REVIEW_CONTINUATION);

  // Manual (runner_id = null) review continuation also works when bound to matching PR/head,
  // and refuses a spoofed cardId on a cardless manual review.
  const manualReview = {
    id: '00000000-0000-4000-8000-000000000555',
    runner_id: null,
    slug: 'hub',
    repo: REPO,
    pr_number: 55,
    pr_url: `https://github.com/${REPO}/pull/55`,
    routine: false,
    status: 'pending',
    reviewer: '',
    model: '',
    summary: '',
    verdict: '',
    posted_as: '',
    github_review_id: null,
    head_sha: SHA_1,
    merge: null,
    created_at: new Date(),
    decided_at: null,
  };
  rig.pool.tables.reviews.push(manualReview);
  await assert.rejects(
    () =>
      rig.runners.create(
        makeContinuationInput({
          reviewId: manualReview.id,
          cardId: '101',
          card: 'https://boards.example.test/cards/101',
          parentRunId: null,
          branch: 'fix/manual-55',
          task: {
            ...makeContinuationInput().task,
            existingHead: { branch: 'fix/manual-55', prNumber: 55, headSha: SHA_1 },
          },
        }),
        AGENT,
        { reviewContinuation: true },
      ),
    (err) => err.status === 400 && /Class line/.test(err.message),
  );
  const manualRun = await rig.runners.create(
    makeContinuationInput({
      reviewId: manualReview.id,
      cardId: null,
      card: null,
      parentRunId: null,
      branch: 'fix/manual-55',
      task: {
        ...makeContinuationInput().task,
        existingHead: { branch: 'fix/manual-55', prNumber: 55, headSha: SHA_1 },
      },
    }),
    AGENT,
    { reviewContinuation: true },
  );
  assert.equal(manualRun.status, 'queued');
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(rig.kube.jobs[2].manifest), false);
  const manualClaim = await rig.runners.claim(manualRun.id, {
    kind: 'runner',
    runnerId: manualRun.id,
    slug: 'hub',
  });
  assert.equal(manualClaim.reviewId, manualReview.id);
  assert.equal(manualClaim.prMetadataExempt, PR_METADATA_EXEMPT_REVIEW_CONTINUATION);

  // Tenant check-fix continuation also works end-to-end with validatePrMetadata: true.
  const tenantGh = new FakeGitHubApp();
  tenantGh.pulls = {
    [`${CONTENT_REPO}#12`]: {
      number: 12,
      title: 'docs: tenant update',
      state: 'open',
      merged: false,
      draft: true,
      headSha: SHA_1,
      headRef: 'card/202',
      baseRef: 'main',
      url: `https://github.com/${CONTENT_REPO}/pull/12`,
    },
  };
  tenantGh.commitChecks = async () => ({
    pending: 0,
    failed: 1,
    total: 1,
    superseded: 0,
    names: ['validate-docs'],
    outcomes: [
      {
        name: 'validate-docs',
        kind: 'check',
        state: 'failure',
        id: '201',
        url: `https://github.com/${CONTENT_REPO}/runs/201`,
        title: 'Doc check failed',
        summary: 'broken link',
      },
    ],
  });
  const tenantRig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    github: tenantGh,
    llmKeys,
    config: {
      validatePrMetadata: true,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
      tenantRepos: { acme: CONTENT_REPO },
    },
  });
  const tenantOriginId = '00000000-0000-4000-8000-000000000202';
  tenantRig.pool.tables.runners.push({
    ...rig.pool.tables.runners[0],
    id: tenantOriginId,
    slug: 'acme',
    requester: 'tenant:acme/engineering',
    repo: CONTENT_REPO,
    branch: 'card/202',
    card: 'https://boards.example.test/cards/202',
    card_id: '202',
    build_id: 'card:202',
    pr: {
      url: `https://github.com/${CONTENT_REPO}/pull/12`,
      number: 12,
      branch: 'card/202',
      sha: SHA_1,
    },
  });
  const tenantReviews = new Reviews({
    pool: tenantRig.pool,
    github: tenantGh,
    audit: tenantRig.audit,
    config: { enabled: true, hubSlug: 'hub' },
  });
  const tenantReview = await tenantReviews.requestForRunner({
    id: tenantOriginId,
    slug: 'acme',
    repo: CONTENT_REPO,
    pr: { url: `https://github.com/${CONTENT_REPO}/pull/12`, number: 12, sha: SHA_1 },
  });
  const tenantCheckfix = new CheckFixLoop({
    pool: tenantRig.pool,
    reviews: tenantReviews,
    runners: tenantRig.runners,
    github: tenantGh,
    audit: tenantRig.audit,
    config: { enabled: true, hubSlug: 'hub', maxAutoReruns: 0, maxFixRounds: 2 },
  });
  const tenantStep = await tenantCheckfix.step(tenantReview, {
    principal: TENANT_AGENT,
    input: {},
  });
  assert.equal(tenantStep.action, 'dispatch_fix');
  assert.equal(tenantRig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(tenantRig.kube.jobs[0].manifest), false);
  const tenantClaim = await tenantRig.runners.claim(tenantStep.runner.id, {
    kind: 'runner',
    runnerId: tenantStep.runner.id,
    slug: 'acme',
  });
  assert.equal(tenantClaim.reviewId, tenantReview.id);
  assert.equal(tenantClaim.prMetadataExempt, PR_METADATA_EXEMPT_REVIEW_CONTINUATION);
});

test('default-off runners.create strips spoofed continuation markers and matches main on claim', async () => {
  const { runners, kube, pool } = makeRig({
    llmKeys: {
      enabled: true,
      async mint() {
        return {
          alias: 'key-off',
          token: 'test-key',
          budgetUsd: 1,
          expiresAt: '2099-01-01T00:00:00Z',
        };
      },
      async revoke() {},
    },
    config: { validatePrMetadata: false },
  });
  const created = await runners.create(
    {
      repo: REPO,
      base: 'main',
      branch: null,
      title: 'docs: default off run',
      body: 'No Class or Playbook.',
      reason: 'default off test',
      ticket: '',
      review: true,
      pullRequest: true,
      reviewId: 'forged-review-id',
      owns: [],
      task: {
        kind: 'llm',
        brief: 'No Class or Playbook.',
        verify: [],
        reviewContinuation: true,
        prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      },
    },
    AGENT,
  );
  assert.equal(created.status, 'queued');
  assert.equal(created.reviewId, 'forged-review-id');
  assert.equal(kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(kube.jobs[0].manifest), false);
  const stored = pool.tables.runners.find((row) => row.id === created.id);
  assert.equal('reviewContinuation' in stored.task, false);
  assert.equal('prMetadataExempt' in stored.task, false);
  const claimed = await runners.claim(created.id, {
    kind: 'runner',
    runnerId: created.id,
    slug: created.slug,
  });
  assert.equal('reviewId' in claimed, false);
  assert.equal('prMetadataExempt' in claimed, false);
  assert.equal('reviewContinuation' in claimed.task, false);
  assert.equal('prMetadataExempt' in claimed.task, false);
});

test('flag-off CheckFixLoop dispatch skips continuation verification queries and matches main storage/claim', async () => {
  const SHA_1 = 'a'.repeat(40);
  const llmKeys = {
    enabled: true,
    async mint() {
      return {
        alias: 'key-cf-off',
        token: 'test-key',
        budgetUsd: 2,
        expiresAt: '2099-01-01T00:00:00Z',
      };
    },
    async revoke() {},
  };
  const github = new FakeGitHubApp();
  github.pulls = {
    [`${REPO}#61`]: {
      number: 61,
      title: 'docs: add note',
      state: 'open',
      merged: false,
      draft: true,
      headSha: SHA_1,
      headRef: 'card/610',
      baseRef: 'main',
      url: `https://github.com/${REPO}/pull/61`,
    },
  };
  github.commitChecks = async () => ({
    pending: 0,
    failed: 1,
    total: 1,
    superseded: 0,
    names: ['unit-tests'],
    outcomes: [
      {
        name: 'unit-tests',
        kind: 'check',
        state: 'failure',
        id: '611',
        url: `https://github.com/${REPO}/runs/611`,
        title: 'Test failed',
        summary: 'assert failed',
      },
    ],
  });

  const rig = makeRig({
    github,
    llmKeys,
    config: {
      validatePrMetadata: false,
      repoPolicies: parseRepoPolicies({
        [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['hub-agent', 'hub'] },
      }),
    },
  });
  const originRunnerId = '00000000-0000-4000-8000-000000000610';
  rig.pool.tables.runners.push({
    id: originRunnerId,
    slug: 'hub',
    requester: 'hub-agent:engineering',
    repo: REPO,
    base: 'main',
    branch: 'card/610',
    title: 'docs: add note',
    body: 'Update docs.',
    task: {
      kind: 'llm',
      brief: 'Update docs.',
      verify: ['npm test'],
      paths: ['docs/**'],
    },
    reason: 'dispatched from card 610',
    ticket: '',
    review: true,
    pull_request: true,
    status: 'succeeded',
    job_name: 'runner-00000610',
    result: { report: 'opened PR' },
    pr: { url: `https://github.com/${REPO}/pull/61`, number: 61, branch: 'card/610', sha: SHA_1 },
    created_at: new Date(),
    completed_at: new Date(),
    card: 'https://boards.example.test/cards/610',
    card_id: '610',
    budget_usd: 5,
    timeout_seconds: 1800,
    tier: 'budget',
    owns: ['docs/**'],
    dispatch_generation: 1,
    dispatch_owner: 'engineering',
    supersedes_runner_id: null,
    check_fix_rounds: 0,
    continuations: 0,
    question: null,
    build_id: 'card:610',
    parent_run_id: null,
    review_id: null,
    target: 'other',
    track: 'quick',
    coder_runs: 1,
    change_rounds: 0,
    elapsed_ms: 1000,
    outcome: 'succeeded',
  });
  const reviews = new Reviews({
    pool: rig.pool,
    github,
    audit: rig.audit,
    config: { enabled: true, hubSlug: 'hub' },
  });
  const realReview = await reviews.requestForRunner({
    id: originRunnerId,
    slug: 'hub',
    repo: REPO,
    pr: { url: `https://github.com/${REPO}/pull/61`, number: 61, sha: SHA_1 },
  });

  // Fail any continuation verification query during runners.create() so a regression
  // that still queries reviews or origin/parent runners immediately breaks this test.
  const origCreate = rig.runners.create.bind(rig.runners);
  let inCreate = false;
  const createQueries = [];
  const origQuery = rig.pool.query.bind(rig.pool);
  rig.pool.query = async (sql, params) => {
    const text = String(sql || '');
    if (inCreate) {
      createQueries.push(text);
      if (
        /FROM\s+reviews\b/i.test(text) ||
        /SELECT\s+id,\s*slug,\s*repo,\s*card_id\s+AS\s+"cardId",\s*(?:pr|review_id)/i.test(text)
      ) {
        throw new Error('transient db outage on verification query');
      }
    }
    return origQuery(sql, params);
  };
  rig.runners.create = async (...args) => {
    inCreate = true;
    try {
      return await origCreate(...args);
    } finally {
      inCreate = false;
    }
  };

  const checkfix = new CheckFixLoop({
    pool: rig.pool,
    reviews,
    runners: rig.runners,
    github,
    audit: rig.audit,
    config: { enabled: true, hubSlug: 'hub', maxAutoReruns: 0, maxFixRounds: 2 },
  });

  const step = await checkfix.step(realReview, { principal: AGENT, input: {} });
  assert.equal(step.action, 'dispatch_fix');
  assert.equal(step.fixRound, 1);
  assert.equal(rig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(rig.kube.jobs[0].manifest), false);

  // Zero review/origin/parent verification queries ran during runners.create().
  assert.equal(
    createQueries.some((q) => /FROM\s+reviews\b/i.test(q)),
    false,
    `unexpected reviews verification query: ${createQueries.join(' | ')}`,
  );
  assert.equal(
    createQueries.some((q) =>
      /SELECT\s+id,\s*slug,\s*repo,\s*card_id\s+AS\s+"cardId",\s*(?:pr|review_id)/i.test(q),
    ),
    false,
    `unexpected runner lineage verification query: ${createQueries.join(' | ')}`,
  );

  // Stored task and claim payload match origin/main (no reviewContinuation, reviewId, or prMetadataExempt).
  const stored = rig.pool.tables.runners.find((row) => row.id === step.runner.id);
  assert.equal(stored.review_id, realReview.id);
  assert.equal('reviewContinuation' in stored.task, false);
  assert.equal('prMetadataExempt' in stored.task, false);

  const claim = await rig.runners.claim(step.runner.id, {
    kind: 'runner',
    runnerId: step.runner.id,
    slug: 'hub',
  });
  assert.equal('reviewId' in claim, false);
  assert.equal('prMetadataExempt' in claim, false);
  assert.equal('reviewContinuation' in claim.task, false);
  assert.equal('prMetadataExempt' in claim.task, false);
});

test('flag transitions between create and claim preserve main behavior when off and block reviewId bypass when on', async () => {
  const SHA_1 = 'b'.repeat(40);
  const llmKeys = {
    enabled: true,
    async mint() {
      return {
        alias: 'key-transition',
        token: 'test-key',
        budgetUsd: 2,
        expiresAt: '2099-01-01T00:00:00Z',
      };
    },
    async revoke() {},
  };
  const github = new FakeGitHubApp();
  const pool = new MemPool();
  const kube = new FakeKube();
  const audit = new FakeAudit();

  const makeRunners = (validatePrMetadata) =>
    new Runners({
      pool,
      kube,
      audit,
      github,
      llmKeys,
      jobTemplate: TEMPLATE,
      config: {
        ...CFG,
        llm: { enabled: true },
        validatePrMetadata,
        repoPolicies: parseRepoPolicies({
          [REPO]: { paths: ['docs/**'], ops: ['write'], principals: ['hub-agent', 'hub'] },
        }),
      },
    });

  const runnersOff = makeRunners(false);
  const runnersOn = makeRunners(true);

  // 1. Created while flag is OFF with caller-supplied reviewId + spoofed task markers,
  //    then claimed after flag is turned ON: must NEVER emit reviewId or prMetadataExempt.
  const spoofedOff = await runnersOff.create(
    {
      repo: REPO,
      base: 'main',
      branch: 'card/701',
      title: 'docs: queued before toggle on',
      body: 'No Class or Playbook.',
      reason: 'flag transition test',
      ticket: '',
      review: true,
      pullRequest: true,
      reviewId: 'caller-review-701',
      owns: [],
      task: {
        kind: 'llm',
        brief: 'No Class or Playbook.',
        verify: [],
        reviewContinuation: true,
        prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      },
    },
    AGENT,
  );
  const claimAfterEnable = await runnersOn.claim(spoofedOff.id, {
    kind: 'runner',
    runnerId: spoofedOff.id,
    slug: 'hub',
  });
  assert.equal('reviewId' in claimAfterEnable, false);
  assert.equal('prMetadataExempt' in claimAfterEnable, false);
  assert.equal('reviewContinuation' in claimAfterEnable.task, false);
  assert.equal('prMetadataExempt' in claimAfterEnable.task, false);

  // 2. Verified review continuation created while flag is ON, then claimed after rollback
  //    to flag OFF: claim response matches origin/main (no reviewId, prMetadataExempt, or marker).
  const manualReview = {
    id: '00000000-0000-4000-8000-000000000702',
    runner_id: null,
    slug: 'hub',
    repo: REPO,
    pr_number: 72,
    pr_url: `https://github.com/${REPO}/pull/72`,
    routine: false,
    status: 'pending',
    reviewer: '',
    model: '',
    summary: '',
    verdict: '',
    posted_as: '',
    github_review_id: null,
    head_sha: SHA_1,
    merge: null,
    created_at: new Date(),
    decided_at: null,
  };
  pool.tables.reviews.push(manualReview);
  const verifiedOn = await runnersOn.create(
    {
      repo: REPO,
      base: 'main',
      branch: 'fix/manual-72',
      title: 'docs: check-fix before rollback',
      body: 'Fix CI check.',
      reason: 'check-fix round 1',
      ticket: '',
      review: true,
      pullRequest: true,
      cardId: null,
      reviewId: manualReview.id,
      owns: ['docs/**'],
      task: {
        kind: 'llm',
        brief: 'Fix CI check.',
        verify: [],
        paths: ['docs/**'],
        existingHead: { branch: 'fix/manual-72', prNumber: 72, headSha: SHA_1 },
      },
    },
    AGENT,
    { reviewContinuation: true },
  );
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(kube.jobs.at(-1).manifest), false);
  const claimAfterRollback = await runnersOff.claim(verifiedOn.id, {
    kind: 'runner',
    runnerId: verifiedOn.id,
    slug: 'hub',
  });
  assert.equal('reviewId' in claimAfterRollback, false);
  assert.equal('prMetadataExempt' in claimAfterRollback, false);
  assert.equal('reviewContinuation' in claimAfterRollback.task, false);

  // 3. CheckFixLoop continuation created while flag is OFF, then claimed after flag is
  //    turned ON: Job had no RUNNER_VALIDATE_PR_METADATA env and claim does not fabricate an exemption.
  const unverifiedOffContinuation = await runnersOff.create(
    {
      repo: REPO,
      base: 'main',
      branch: 'fix/manual-73',
      title: 'docs: check-fix queued before toggle on',
      body: 'Fix CI check.',
      reason: 'check-fix round 1',
      ticket: '',
      review: true,
      pullRequest: true,
      cardId: null,
      reviewId: manualReview.id,
      owns: ['docs/**'],
      task: {
        kind: 'llm',
        brief: 'Fix CI check.',
        verify: [],
        paths: ['docs/**'],
        existingHead: { branch: 'fix/manual-73', prNumber: 72, headSha: SHA_1 },
      },
    },
    AGENT,
    { reviewContinuation: true },
  );
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(kube.jobs.at(-1).manifest), false);
  const claimOffContinuationUnderOn = await runnersOn.claim(unverifiedOffContinuation.id, {
    kind: 'runner',
    runnerId: unverifiedOffContinuation.id,
    slug: 'hub',
  });
  assert.equal('reviewId' in claimOffContinuationUnderOn, false);
  assert.equal('prMetadataExempt' in claimOffContinuationUnderOn, false);
  assert.equal('reviewContinuation' in claimOffContinuationUnderOn.task, false);
});

test('validatePrMetadata exempts platform-generated and edit PR jobs and strips template env', async () => {
  // 1. SiteProvisioner.seed (control-api principal + edit task, no Class/Playbook)
  const seedGithub = new FakeGitHubApp();
  seedGithub.repoReachable = async () => true;
  seedGithub.getFile = async () => null;
  const seedRig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    github: seedGithub,
    config: {
      validatePrMetadata: true,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['site/**'], ops: ['write'] }] },
      tenantRepos: { acme: CONTENT_REPO },
    },
  });
  const provisioner = new SiteProvisioner({
    runners: seedRig.runners,
    github: seedGithub,
    audit: seedRig.audit,
  });
  const application = { contentRepo: CONTENT_REPO, displayName: 'Acme' };
  await provisioner.seed(
    { id: 'req-seed-1', slug: 'acme', payload: { title: 'Acme Site', description: 'Welcome' } },
    application,
  );
  assert.equal(application.seed?.error, undefined, application.seed?.error);
  assert.ok(application.seed?.runnerId);
  assert.equal(seedRig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(seedRig.kube.jobs[0].manifest), false);

  // 2. PR repair dispatch (pull: 41, edit task, hub-agent principal, no Class/Playbook)
  const repairPolicies = parseRepoPolicies({
    [REPO]: {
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
  ${REPO}:
    a:
      - docs/**
`);
  const repairGithub = new FakeGitHubApp();
  repairGithub.prFiles = ['docs/runbook.md'];
  repairGithub.pullRequest = async (repo, number) => ({
    number,
    title: 'fix',
    body: '',
    author: 'dev',
    state: 'open',
    merged: false,
    draft: false,
    headSha: 'c'.repeat(40),
    headRef: 'fix/checks',
    baseRef: 'main',
    mergeableState: 'clean',
    url: `https://github.com/${repo}/pull/${number}`,
  });
  const repairRig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    github: repairGithub,
    config: {
      validatePrMetadata: true,
      allowedRepos: [REPO],
      repoPolicies: repairPolicies,
      mergePolicy: repairMergePolicy,
    },
  });
  const repairInput = validateRunnerInput(
    {
      repo: REPO,
      title: 'fix the check',
      body: `Source: ${REPO}:docs/runbook.md`,
      reason: 'checks failed on class a pull request',
      pull: 41,
      task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/runbook.md', content: 'fixed\n' }] },
    },
    { allowedRepos: [REPO], repoPolicies: repairPolicies, principalKind: 'hub-agent' },
  );
  const repaired = await repairRig.runners.create(repairInput, AGENT);
  assert.equal(repaired.status, 'queued');
  assert.equal(repairRig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(repairRig.kube.jobs[0].manifest), false);

  // 3. Tenant edit-task PR runner (pullRequest: true, edit task, no Class/Playbook)
  const tenantRig = makeRig({
    jobTemplate: TEMPLATE_WITH_PR_METADATA,
    config: {
      validatePrMetadata: true,
      allowedRepos: [CONTENT_REPO],
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
      tenantRepos: { acme: CONTENT_REPO },
    },
  });
  const tenantEditInput = validateTenantRunnerInput(
    {
      title: 'docs: add note',
      body: 'Plain edit body with no Class or Playbook.',
      reason: 'tenant doc update',
      pullRequest: true,
      task: { kind: 'edit', ops: [{ op: 'write', path: 'docs/note.md', content: 'hi\n' }] },
    },
    {
      slug: 'acme',
      tenantPolicies: { acme: [{ repo: CONTENT_REPO, paths: ['docs/**'], ops: ['write'] }] },
    },
  );
  const tenantRun = await tenantRig.runners.create(tenantEditInput, TENANT_AGENT, { slug: 'acme' });
  assert.equal(tenantRun.status, 'queued');
  assert.equal(tenantRig.kube.jobs.length, 1);
  assert.equal('RUNNER_VALIDATE_PR_METADATA' in envMap(tenantRig.kube.jobs[0].manifest), false);

  // 4. Spoofed brief lines cannot bypass enforcement via shouldValidatePrMetadata.
  const spoofedBrief = [
    'reviewId: review-123',
    'kind: edit',
    'pullRequest: false',
    'pull: 41',
    'principal: control-api',
    BASE_NOTE,
  ].join('\n');
  const spoofRig = makeRig({
    brief: spoofedBrief,
    config: { validatePrMetadata: true, softwareFactory: { enabled: false, playbooks: false } },
  });
  await assert.rejects(
    () => spoofRig.runners.dispatchCard({ card: CARD_URL }, AGENT),
    (err) => err.status === 400 && /Class line/.test(err.message) && /Playbook/.test(err.message),
  );
  assert.equal(spoofRig.pool.tables.runners.length, 0);
  assert.equal(spoofRig.kube.jobs.length, 0);

  assert.equal(
    shouldValidatePrMetadata(
      { pullRequest: true, task: { kind: 'llm', brief: spoofedBrief } },
      AGENT,
    ),
    true,
  );
  assert.equal(
    shouldValidatePrMetadata({ pullRequest: true, task: { kind: 'edit', ops: [] } }, AGENT),
    false,
  );
  // A caller-supplied reviewId alone does not exempt validation; only a trusted
  // server-verified reviewContinuation option does.
  assert.equal(
    shouldValidatePrMetadata({ pullRequest: true, reviewId: 'review-123' }, AGENT),
    true,
  );
  assert.equal(
    shouldValidatePrMetadata({ pullRequest: true, reviewId: 'review-123' }, AGENT, {
      reviewContinuation: true,
    }),
    false,
  );
  assert.equal(
    validatePullRequestBrief({ pullRequest: true, reviewId: 'review-123', body: 'No metadata' }).ok,
    false,
  );
  assert.deepEqual(
    validatePullRequestBrief(
      { pullRequest: true, reviewId: 'review-123', body: 'No metadata' },
      { reviewContinuation: true },
    ),
    {
      ok: true,
      skipped: true,
      skipReason: 'review-continuation',
      errors: [],
      message: '',
    },
  );
  assert.equal(
    shouldValidatePrMetadata({ pullRequest: true, pull: 41, task: { kind: 'llm' } }, AGENT),
    false,
  );
  assert.equal(
    shouldValidatePrMetadata({ pullRequest: true, task: { kind: 'llm' } }, { kind: 'control-api' }),
    false,
  );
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

test('renderJob omits RUNNER_VALIDATE_PR_METADATA by default, strips template copies, and sets true when enabled', () => {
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

  // Template containing RUNNER_VALIDATE_PR_METADATA=true must be stripped when disabled.
  assert.equal(
    'RUNNER_VALIDATE_PR_METADATA' in envMap(renderJob(TEMPLATE_WITH_PR_METADATA, args)),
    false,
  );
  assert.equal(
    'RUNNER_VALIDATE_PR_METADATA' in
      envMap(renderJob(TEMPLATE_WITH_PR_METADATA, { ...args, validatePrMetadata: false })),
    false,
  );
  const enabledFromTemplate = renderJob(TEMPLATE_WITH_PR_METADATA, {
    ...args,
    validatePrMetadata: true,
  });
  const matching = enabledFromTemplate.spec.template.spec.containers[0].env.filter(
    (entry) => entry.name === 'RUNNER_VALIDATE_PR_METADATA',
  );
  assert.deepEqual(matching, [{ name: 'RUNNER_VALIDATE_PR_METADATA', value: 'true' }]);
});
