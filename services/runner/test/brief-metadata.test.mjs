// Opt-in pull-request Class and Playbook metadata validation in the runner image.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  assertPullRequestMetadata,
  PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
  PULL_REQUEST_CLASSES,
  PULL_REQUEST_PLAYBOOKS,
  prMetadataEnforcementEnabled,
  validatePullRequestMetadata,
} from '../src/brief-metadata.mjs';

const RUNNER_ENTRY = fileURLToPath(new URL('../src/runner.mjs', import.meta.url));
const JOB_ID = '11111111-2222-4333-8444-555555555555';

function makeClaim(overrides = {}) {
  return {
    id: JOB_ID,
    repo: 'example-org/axle',
    base: 'main',
    branch: 'card/120-metadata',
    title: 'docs: update runbook',
    body: 'Update the operator runbook.',
    commitMessage: 'docs: update runbook',
    pullRequest: true,
    task: {
      kind: 'llm',
      brief: 'Update the operator runbook.',
    },
    llm: {
      model: 'coder',
      baseUrl: 'http://127.0.0.1:9',
      key: 'test-key',
    },
    author: { name: 'axle-runner[bot]', email: 'axle-runner@noreply.invalid' },
    github: { token: 'test-token', expiresAt: '2099-01-01T00:00:00Z' },
    ...overrides,
  };
}

test('constants and enforcement default off', () => {
  assert.deepEqual(PULL_REQUEST_CLASSES, ['green', 'a', 'b', 'core']);
  assert.deepEqual(PULL_REQUEST_PLAYBOOKS, ['bug-fix', 'feature', 'refactor', 'babysit']);
  assert.equal(prMetadataEnforcementEnabled({}), false);
  for (const val of ['', 'false', '0', '1', 'TRUE', 'yes']) {
    assert.equal(prMetadataEnforcementEnabled({ RUNNER_VALIDATE_PR_METADATA: val }), false);
  }
  assert.equal(prMetadataEnforcementEnabled({ RUNNER_VALIDATE_PR_METADATA: 'true' }), true);

  // Flag off allows existing claims without Class or Playbook.
  const off = assertPullRequestMetadata(makeClaim(), { env: {} });
  assert.deepEqual(off, {
    ok: true,
    skipped: true,
    skipReason: 'disabled',
    errors: [],
    message: '',
  });

  // Explicit enabled: false overrides env.
  const explicitOff = assertPullRequestMetadata(makeClaim(), {
    enabled: false,
    env: { RUNNER_VALIDATE_PR_METADATA: 'true' },
  });
  assert.deepEqual(explicitOff, {
    ok: true,
    skipped: true,
    skipReason: 'disabled',
    errors: [],
    message: '',
  });
});

test('non-PR claims skip validation even when enforcement is enabled', () => {
  const editPreview = assertPullRequestMetadata(
    makeClaim({ pullRequest: false, branch: 'site-preview/acme', body: '' }),
    { env: { RUNNER_VALIDATE_PR_METADATA: 'true' } },
  );
  assert.deepEqual(editPreview, {
    ok: true,
    skipped: true,
    skipReason: 'non-pr',
    errors: [],
    message: '',
  });

  const llmPreview = assertPullRequestMetadata(
    makeClaim({
      pullRequest: false,
      branch: 'site-preview/acme',
      body: '',
      task: { kind: 'llm', brief: 'Tweak hero text.' },
    }),
    { enabled: true },
  );
  assert.deepEqual(llmPreview, {
    ok: true,
    skipped: true,
    skipReason: 'non-pr',
    errors: [],
    message: '',
  });
});

test('edit-task PR claims and review continuations skip validation when enforcement is enabled', () => {
  const editClaim = makeClaim({
    pullRequest: true,
    body: 'No Class or Playbook line.',
    task: {
      kind: 'edit',
      ops: [{ op: 'append-line', path: 'docs/runbook.md', line: '- note' }],
    },
  });
  const editResult = {
    ok: true,
    skipped: true,
    skipReason: 'edit-task',
    errors: [],
    message: '',
  };
  assert.deepEqual(validatePullRequestMetadata(editClaim), editResult);
  assert.deepEqual(assertPullRequestMetadata(editClaim, { enabled: true }), editResult);

  // An arbitrary claim.reviewId without the Control API's server-derived
  // prMetadataExempt marker must NOT skip validation.
  const forgedReviewClaim = makeClaim({
    pullRequest: true,
    reviewId: 'review-123',
    body: 'Fix failing lint check.',
    task: { kind: 'llm', brief: 'Fix failing lint check.' },
  });
  assert.equal(validatePullRequestMetadata(forgedReviewClaim).ok, false);
  assert.throws(
    () => assertPullRequestMetadata(forgedReviewClaim, { enabled: true }),
    (err) => err.code === 'invalid-pr-metadata',
  );

  // Missing reviewId, empty reviewId, or malformed/wrong-type prMetadataExempt must NOT skip.
  const badExemptClaims = [
    makeClaim({
      pullRequest: true,
      prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      body: 'No reviewId',
      task: { kind: 'llm', brief: 'No reviewId' },
    }),
    makeClaim({
      pullRequest: true,
      reviewId: '   ',
      prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      body: 'Blank reviewId',
      task: { kind: 'llm', brief: 'Blank reviewId' },
    }),
    makeClaim({
      pullRequest: true,
      reviewId: 'review-123',
      prMetadataExempt: true,
      body: 'Boolean exemption',
      task: { kind: 'llm', brief: 'Boolean exemption' },
    }),
    makeClaim({
      pullRequest: true,
      reviewId: 'review-123',
      prMetadataExempt: 'arbitrary',
      body: 'Unknown exemption token',
      task: { kind: 'llm', brief: 'Unknown exemption token' },
    }),
  ];
  for (const claim of badExemptClaims) {
    assert.equal(validatePullRequestMetadata(claim).ok, false);
    assert.throws(
      () => assertPullRequestMetadata(claim, { enabled: true }),
      (err) => err.code === 'invalid-pr-metadata',
    );
  }

  // Arbitrary reviewId WITH valid Class/Playbook passes normally (not skipped).
  const validWithReviewId = validatePullRequestMetadata(
    makeClaim({
      pullRequest: true,
      reviewId: 'review-123',
      body: 'Class: a\nPlaybook: feature',
      task: { kind: 'llm', brief: 'Class: a\nPlaybook: feature' },
    }),
  );
  assert.deepEqual(validWithReviewId, {
    ok: true,
    skipped: false,
    errors: [],
    message: '',
  });

  // Server-derived trusted exemption paired with reviewId skips validation.
  const verifiedReviewClaim = makeClaim({
    pullRequest: true,
    reviewId: 'review-123',
    prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
    body: 'Fix failing lint check.',
    task: { kind: 'llm', brief: 'Fix failing lint check.' },
  });
  const reviewResult = {
    ok: true,
    skipped: true,
    skipReason: 'review-continuation',
    errors: [],
    message: '',
  };
  assert.deepEqual(validatePullRequestMetadata(verifiedReviewClaim), reviewResult);
  assert.deepEqual(assertPullRequestMetadata(verifiedReviewClaim, { enabled: true }), reviewResult);
});

test('valid Class and Playbook values pass including trailing prose', () => {
  const validClaims = [
    makeClaim({ body: 'Class: green\nPlaybook: feature' }),
    makeClaim({
      body: 'Class: a. Reviewer merges on green.\nPlaybook: refactor (no behavior change)',
    }),
    makeClaim({ body: 'Class: b — human merges.\nPlaybook: babysit: fix CI on #12' }),
    makeClaim({ body: 'Class: core (owner merges)\nPlaybook: feature — add opt-in flag' }),
    makeClaim({ body: 'Class: b, human merges\nPlaybook: refactor, keep checks green' }),
    makeClaim({ body: 'Class: b; cost impact: none\nPlaybook: feature; see section 2' }),
    makeClaim({ body: 'Class: a reviewer merges\nPlaybook: feature. Data shape below.' }),
    makeClaim({
      body: 'Card: https://boards.example.test/cards/120',
      task: {
        kind: 'llm',
        brief: [
          'Class: b — human merges.',
          'Playbook: bug-fix — repro first',
          '## ACCEPTANCE',
          '- node --test services/runner/test/brief-metadata.test.mjs',
        ].join('\n'),
      },
    }),
    makeClaim({
      body: 'Class: a\nPlaybook: bug-fix\nno-automated-repro: hardware only',
      task: { kind: 'llm', brief: 'Fix hardware timeout.' },
    }),
    makeClaim({
      body: 'Class: a\nCard: https://boards.example.test/cards/120',
      task: { kind: 'llm', playbook: 'feature', brief: 'Add option.' },
    }),
  ];
  for (const claim of validClaims) {
    const res = validatePullRequestMetadata(claim);
    assert.equal(res.ok, true, res.message);
    assert.equal(assertPullRequestMetadata(claim, { enabled: true }).ok, true);
  }
});

test('unclosed fence in task.brief does not hide Class or Playbook in body', () => {
  const claim = makeClaim({
    body: 'Class: a — reviewer merges\nPlaybook: feature — opt-in flag',
    task: {
      kind: 'llm',
      brief: 'Example:\n```markdown\nunclosed fence',
    },
  });
  const res = validatePullRequestMetadata(claim);
  assert.equal(res.ok, true, res.message);
});

test('missing, malformed, and fenced-only values fail with actionable refusal details', () => {
  const badClaims = [
    [
      'missing both',
      makeClaim({ body: 'Plain description' }),
      [/Class line/, /Playbook line/, /^pull request brief metadata invalid:/],
    ],
    [
      'empty Class and Playbook',
      makeClaim({ body: 'Class:\nPlaybook:' }),
      [/Class line is empty/, /Playbook line is empty/],
    ],
    [
      'invalid Class token',
      makeClaim({ body: 'Class: banana\nPlaybook: feature' }),
      [/invalid Class line value "banana"/],
    ],
    [
      'malformed Class attached suffix',
      makeClaim({ body: 'Class: core-extra\nPlaybook: feature' }),
      [/invalid Class line value "core-extra"/],
    ],
    [
      'dangling Class separator',
      makeClaim({ body: 'Class: a —\nPlaybook: feature' }),
      [/malformed Class line for "a"/],
    ],
    [
      'invalid Playbook token',
      makeClaim({ body: 'Class: a\nPlaybook: investigation' }),
      [/invalid Playbook value "investigation"/],
    ],
    [
      'dangling Playbook separator',
      makeClaim({ body: 'Class: a\nPlaybook: bug-fix —' }),
      [/malformed Playbook line for "bug-fix"/],
    ],
    [
      'malformed structured task.playbook',
      makeClaim({
        body: 'Class: a\nPlaybook: feature',
        task: {
          kind: 'llm',
          playbook: 'bug-fix\n## injected',
          brief: 'Class: a\nPlaybook: feature',
        },
      }),
      [/Playbook/],
    ],
    [
      'fenced examples do not satisfy check',
      makeClaim({
        body: '```markdown\nClass: a\nPlaybook: feature\n```',
      }),
      [/Class line/, /Playbook line/],
    ],
    [
      'bug-fix missing failing command or waiver',
      makeClaim({
        body: 'Class: a\nPlaybook: bug-fix — repro first\n## ACCEPTANCE\n- looks fixed',
      }),
      [/failing command/],
    ],
  ];

  for (const [label, claim, patterns] of badClaims) {
    const res = validatePullRequestMetadata(claim);
    assert.equal(res.ok, false, `expected failure: ${label}`);
    for (const pattern of patterns) {
      assert.match(res.message, pattern, `${label}: ${res.message}`);
    }
    assert.throws(
      () => assertPullRequestMetadata(claim, { enabled: true }),
      (err) => err.code === 'invalid-pr-metadata' && Array.isArray(err.details),
      label,
    );
  }
});

async function runRunnerAgainstMock({ claimPayload, envOverrides = {}, spyBin = false }) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'axle-meta-run-'));
  let claimCalls = 0;
  const results = [];
  const gitLogPath = path.join(workDir, 'spy-git.log');
  const coderLogPath = path.join(workDir, 'spy-coder.log');
  let spyEnv = {};
  if (spyBin) {
    const binDir = path.join(workDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const gitSpy = path.join(binDir, 'git');
    fs.writeFileSync(
      gitSpy,
      [
        '#!/bin/sh',
        'line=""',
        'skip_next=0',
        'for arg in "$@"; do',
        '  if [ "$skip_next" = "1" ]; then skip_next=0; continue; fi',
        '  if [ "$arg" = "-c" ]; then skip_next=1; continue; fi',
        '  if [ -n "$line" ]; then line="$line $arg"; else line="$arg"; fi',
        'done',
        'printf \'%s\\n\' "$line" >> "$SPY_GIT_LOG"',
        'echo "spy-git-stopped-clone" >&2',
        'exit 1',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    fs.chmodSync(gitSpy, 0o755);
    const coderSpy = path.join(binDir, 'fake-coder');
    fs.writeFileSync(
      coderSpy,
      ['#!/bin/sh', 'printf \'coder-invoked\\n\' >> "$SPY_CODER_LOG"', 'exit 0', ''].join('\n'),
      { mode: 0o755 },
    );
    fs.chmodSync(coderSpy, 0o755);
    spyEnv = {
      PATH: `${binDir}:/usr/local/bin:/usr/bin:/bin`,
      SPY_GIT_LOG: gitLogPath,
      SPY_CODER_LOG: coderLogPath,
    };
  }
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === `/api/runners/${JOB_ID}/claim`) {
        claimCalls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(claimPayload));
        return;
      }
      if (req.method === 'POST' && req.url === `/api/runners/${JOB_ID}/heartbeat`) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && req.url === `/api/runners/${JOB_ID}/result`) {
        results.push(JSON.parse(raw || '{}'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const env = {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: workDir,
      RUNNER_WORK_DIR: workDir,
      RUNNER_JOB_ID: JOB_ID,
      AXLE_CONTROL_API_URL: `http://127.0.0.1:${port}`,
      RUNNER_BOOTSTRAP_TOKEN: 'axr_test_bootstrap',
      ...spyEnv,
      ...envOverrides,
    };
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [RUNNER_ENTRY], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.on('error', reject);
      child.on('close', resolve);
    });
    const readLines = (p) =>
      fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean) : [];
    return {
      exitCode,
      claimCalls,
      results,
      repoExists: fs.existsSync(path.join(workDir, 'repo')),
      gitCalls: readLines(gitLogPath),
      coderCalls: readLines(coderLogPath),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

test('runtime: RUNNER_VALIDATE_PR_METADATA=true refuses invalid PR claim after claim and before clone/work', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({ body: 'Class: bogus\nPlaybook: feature' }),
    spyBin: true,
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.claimCalls, 1, 'runner must claim before validating metadata');
  assert.equal(res.exitCode, 1);
  assert.equal(res.repoExists, false, 'runner must not clone repo on invalid metadata');
  assert.deepEqual(res.gitCalls, [], 'runner must not invoke git on invalid metadata');
  assert.deepEqual(res.coderCalls, [], 'runner must not invoke coder on invalid metadata');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /invalid Class line value "bogus"/);
  assert.doesNotMatch(res.results[0].error, /axle-missing-coder-for-test/);
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true allows valid PR claim to proceed past claim and into clone', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      body: 'Class: a. Reviewer merges on green checks.\nPlaybook: feature — opt-in flag',
      task: {
        kind: 'llm',
        brief: [
          'Class: a. Reviewer merges on green checks.',
          'Playbook: feature — opt-in flag',
          'Update the operator runbook.',
        ].join('\n'),
      },
    }),
    spyBin: true,
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'fake-coder',
    },
  });
  assert.equal(res.claimCalls, 1);
  assert.equal(res.exitCode, 1);
  assert.equal(res.gitCalls.length, 1, 'valid metadata must proceed to git clone');
  assert.match(
    res.gitCalls[0],
    /^clone --depth 50 --no-tags --branch main https:\/\/github\.com\/example-org\/axle\.git /,
  );
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /spy-git-stopped-clone/);
  assert.doesNotMatch(
    res.results[0].error,
    /Class line|Playbook|pull request brief metadata invalid/,
  );
});

test('runtime: default-off runner does not refuse PR claim missing Class/Playbook', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({ body: 'No Class or Playbook line.' }),
    envOverrides: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /axle-missing-coder-for-test/);
  assert.doesNotMatch(
    res.results[0].error,
    /Class line|Playbook|pull request brief metadata invalid/,
  );
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true allows non-PR preview claim without Class/Playbook', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      pullRequest: false,
      branch: 'site-preview/acme',
      body: 'No Class or Playbook line.',
    }),
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /axle-missing-coder-for-test/);
  assert.doesNotMatch(
    res.results[0].error,
    /Class line|Playbook|pull request brief metadata invalid/,
  );
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true refuses arbitrary reviewId claim without server exemption before cloning', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      pullRequest: true,
      reviewId: 'forged-review-123',
      body: 'Fix failing lint check.',
      task: { kind: 'llm', brief: 'Fix failing lint check.' },
    }),
    spyBin: true,
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.claimCalls, 1);
  assert.equal(res.exitCode, 1);
  assert.equal(res.repoExists, false, 'runner must not clone repo on untrusted reviewId claim');
  assert.deepEqual(res.gitCalls, [], 'runner must not invoke git on untrusted reviewId claim');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /Class line/);
  assert.match(res.results[0].error, /Playbook/);
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true refuses prMetadataExempt without reviewId before cloning', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      pullRequest: true,
      prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      body: 'Missing reviewId.',
      task: { kind: 'llm', brief: 'Missing reviewId.' },
    }),
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.exitCode, 1);
  assert.equal(res.repoExists, false, 'runner must not clone repo without a valid reviewId');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /Class line/);
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true allows server-verified review continuation without Class/Playbook', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      pullRequest: true,
      reviewId: 'review-123',
      prMetadataExempt: PR_METADATA_EXEMPT_REVIEW_CONTINUATION,
      body: 'Fix failing lint check.',
      task: { kind: 'llm', brief: 'Fix failing lint check.' },
    }),
    envOverrides: {
      RUNNER_VALIDATE_PR_METADATA: 'true',
      RUNNER_CODER_COMMAND: 'axle-missing-coder-for-test',
    },
  });
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /axle-missing-coder-for-test/);
  assert.doesNotMatch(
    res.results[0].error,
    /Class line|Playbook|pull request brief metadata invalid/,
  );
});

test('runtime: RUNNER_VALIDATE_PR_METADATA=true allows edit-task PR claim without Class/Playbook', async () => {
  const res = await runRunnerAgainstMock({
    claimPayload: makeClaim({
      pullRequest: true,
      body: 'No Class or Playbook line.',
      task: {
        kind: 'edit',
        ops: [{ op: 'append-line', path: 'docs/runbook.md', line: '- note' }],
      },
    }),
    spyBin: true,
    envOverrides: { RUNNER_VALIDATE_PR_METADATA: 'true' },
  });
  assert.equal(res.claimCalls, 1);
  assert.equal(res.gitCalls.length, 1, 'edit-task PR claim must proceed to git clone');
  assert.equal(res.results.length, 1);
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /spy-git-stopped-clone/);
  assert.doesNotMatch(
    res.results[0].error,
    /Class line|Playbook|pull request brief metadata invalid/,
  );
});
