import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeRunners } from '../src/runner-metrics.js';
import { Runners } from '../src/runners.js';
import { SF_COUNTER_EVENTS } from '../src/sf-counters.js';
import { FakeAudit, MemPool } from './fakes.js';

test('summarizeRunners counts successes, timeouts, and checkpoints that still have a PR', () => {
  const report = summarizeRunners(
    [
      { status: 'succeeded', pr: { url: 'https://github.com/acme/fleet/pull/1', number: 1 } },
      {
        status: 'failed',
        result: { error: 'coder timed out after 1710 s (spend so far 3.81)' },
        pr: { url: 'https://github.com/acme/fleet/pull/2', number: 2 },
      },
      { status: 'timed-out', result: { error: 'no result within timeout' } },
      {
        status: 'failed',
        result: {
          error:
            'diff outside the allowed paths (OWNS / repo policy); no in-scope changes kept: charts/x.yaml',
        },
      },
      { status: 'running' },
      { status: 'queued' },
    ],
    { limit: 200 },
  );
  assert.equal(report.total, 6);
  assert.equal(report.terminal, 4);
  assert.equal(report.succeeded, 1);
  assert.equal(report.failed, 2);
  assert.equal(report.timedOut, 1);
  assert.equal(report.checkpointed, 1);
  assert.equal(report.forcedDraft, 0);
  assert.equal(report.policyRefused, 0);
  assert.equal(report.coreMergeSkipped, 0);
  assert.equal(report.unverifiedMergeRefused, 0);
  assert.equal(report.childScopeRefused, 0);
  assert.equal(report.briefRefused, 0);
  assert.equal(report.ceilingStopped, 0);
  assert.equal(report.egressDenied, 0);
  assert.equal(report.mirrorBypassDenied, 0);
  assert.equal(report.ciMergeRefused, 0);
  assert.equal(report.reviewMergeRefused, 0);
  assert.equal(report.auditRecorded, 0);
  assert.equal(report.evidenceRecorded, 0);
  assert.equal(report.evidenceMissing, 0);
  assert.equal(report.withPr, 2);
  assert.equal(report.byErrorClass.timeout, 2);
  assert.equal(report.byErrorClass['path-policy'], 1);
  assert.equal(report.successRate, 0.25);
  assert.equal(report.timeoutRate, 0.5);
  assert.equal(report.limit, 200);
  assert.equal(summarizeRunners([]).successRate, null);
  assert.equal(summarizeRunners([]).forcedDraft, 0);
  assert.equal(summarizeRunners([]).policyRefused, 0);
  assert.equal(summarizeRunners([]).coreMergeSkipped, 0);
  assert.equal(summarizeRunners([]).unverifiedMergeRefused, 0);
  assert.equal(summarizeRunners([]).childScopeRefused, 0);
  assert.equal(summarizeRunners([]).briefRefused, 0);
  assert.equal(summarizeRunners([]).ceilingStopped, 0);
  assert.equal(summarizeRunners([]).egressDenied, 0);
  assert.equal(summarizeRunners([]).mirrorBypassDenied, 0);
  assert.equal(summarizeRunners([]).ciMergeRefused, 0);
  assert.equal(summarizeRunners([]).reviewMergeRefused, 0);
  assert.equal(summarizeRunners([]).auditRecorded, 0);
  assert.equal(summarizeRunners([]).evidenceRecorded, 0);
  assert.equal(summarizeRunners([]).evidenceMissing, 0);
  for (const key of Object.keys(SF_COUNTER_EVENTS)) {
    assert.equal(report[key], 0);
    assert.equal(summarizeRunners([])[key], 0);
  }
});

test('summarizeRunners counts a fixed failure reason, not a raw error class', () => {
  const verify =
    'verify failed (npm test exited 1; VERIFY line: cd services/control-api && npm ci && ' +
    'npm test); no commit, no push, no pull request';
  const gateway =
    'coder exited 1; \n--- coder stdout (last 1 lines) ---\n' +
    'API Error: 502 {"error":"coding turn failed (502): hub gateway coding turn failed: ' +
    'internal error"}';
  const report = summarizeRunners([
    { status: 'failed', error: verify },
    { status: 'failed', errorClass: 'coder timed out', error: gateway },
  ]);
  assert.equal(report.byErrorClass['verify-failed'], 1);
  assert.equal(report.byErrorClass['gateway-error'], 1);
});

test('summarizeRunners counts a spend ceiling stop and unlisted egress denials from the run record', () => {
  const report = summarizeRunners([
    {
      status: 'failed',
      result: { ceilingStopped: true, error: 'spend ceiling reached' },
      pr: { number: 9 },
    },
    {
      status: 'failed',
      result: {
        egressDenied: 2,
        mirrorBypassDenied: 3,
        error: 'egress denied: evil.example',
      },
    },
    { status: 'succeeded', result: { egressDenied: 0 } },
    { status: 'failed', result: { error: 'coder exited 1' } },
  ]);
  assert.equal(report.ceilingStopped, 1);
  assert.equal(report.egressDenied, 2);
  assert.equal(report.mirrorBypassDenied, 3);
  assert.equal(report.checkpointed, 1);
});

test('summarizeRunners counts llm runs the force-draft flag marked', () => {
  const report = summarizeRunners([
    { status: 'queued', task: { kind: 'llm', draft: true, forcedDraft: true } },
    {
      status: 'succeeded',
      task: { kind: 'llm', draft: true },
      pr: { url: 'https://github.com/acme/fleet/pull/3', number: 3 },
    },
    { status: 'succeeded', task: { kind: 'edit' } },
    { status: 'failed', task: { kind: 'llm', draft: true, forcedDraft: true }, pr: { number: 4 } },
  ]);
  assert.equal(report.forcedDraft, 2);
  assert.equal(report.succeeded, 2);
});

test('runner report coreMergeSkipped counts only core review.merge-skipped events, per tenant', async () => {
  const audit = new FakeAudit();
  const runners = new Runners({ pool: new MemPool(), audit, config: {} });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r1',
    data: { reason: 'core path requires a human', core: true },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r2',
    data: { reason: 'checks failed' },
  });
  await audit.append({
    slug: 'other',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r3',
    data: { reason: 'core path requires a human', core: true },
  });
  assert.equal((await runners.metrics()).coreMergeSkipped, 2);
  assert.equal((await runners.metrics({ slug: 'hub' })).coreMergeSkipped, 1);
  assert.equal((await runners.metrics({ slug: 'other' })).coreMergeSkipped, 1);
  assert.equal((await runners.metrics()).policyRefused, 0);
  assert.equal((await runners.metrics()).unverifiedMergeRefused, 0);
});

test('runner report unverifiedMergeRefused counts only unverified review.merge-skipped events, per tenant', async () => {
  const audit = new FakeAudit();
  const runners = new Runners({ pool: new MemPool(), audit, config: {} });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r1',
    data: { reason: 'required checks did not conclude success on the head sha', unverified: true },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r2',
    data: { reason: 'checks failed on the head commit' },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r3',
    data: { reason: 'core path requires a human', core: true },
  });
  await audit.append({
    slug: 'other',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'r4',
    data: { reason: 'reviewer approved a different sha', unverified: true },
  });
  assert.equal((await runners.metrics()).unverifiedMergeRefused, 2);
  assert.equal((await runners.metrics({ slug: 'hub' })).unverifiedMergeRefused, 1);
  assert.equal((await runners.metrics({ slug: 'other' })).unverifiedMergeRefused, 1);
  assert.equal((await runners.metrics()).coreMergeSkipped, 1);
  assert.equal((await runners.metrics()).ciMergeRefused, 0);
  assert.equal((await runners.metrics()).reviewMergeRefused, 0);
});

test('runner report carries every phase count from the run record, not card text', async () => {
  const audit = new FakeAudit();
  const runners = new Runners({ pool: new MemPool(), audit, config: {} });
  const cardText = 'CARD-BODY-SHOULD-NOT-BE-COUNTED';
  const report = summarizeRunners([
    {
      status: 'failed',
      body: cardText,
      task: { kind: 'llm', forcedDraft: true },
      result: { ceilingStopped: true, egressDenied: 2, mirrorBypassDenied: 4 },
      pr: { number: 9 },
    },
  ]);
  assert.equal(report.forcedDraft, 1);
  assert.equal(report.ceilingStopped, 1);
  assert.equal(report.egressDenied, 2);
  assert.equal(report.mirrorBypassDenied, 4);
  assert.equal(JSON.stringify(report).includes(cardText), false);

  await audit.append({
    slug: 'hub',
    event: 'runner.policy-refused',
    actor: 'hub-agent:coder',
    subject: 'repo',
    data: { reason: 'unbound' },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'core',
    data: { core: true, reason: 'core path' },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'ci',
    data: { unverified: true, kind: 'failed', reason: 'checks failed on the head sha' },
  });
  await audit.append({
    slug: 'hub',
    event: 'review.merge-skipped',
    actor: 'control-api',
    subject: 'review',
    data: { unverified: true, kind: 'review', reason: 'reviewer did not approve the head sha' },
  });
  await audit.append({
    slug: 'hub',
    event: 'runner.child-scope-refused',
    actor: 'hub-agent:coder',
    subject: 'card',
    data: { reason: 'budget' },
  });
  await audit.append({
    slug: 'hub',
    event: 'runner.brief-refused',
    actor: 'hub-agent:coder',
    subject: 'card',
    data: { heading: 'SCOPE' },
  });
  await audit.append({
    slug: 'hub',
    event: 'runner.audit-record',
    actor: 'hub-agent:coder',
    subject: 'run',
    data: { runId: '00000000-0000-4000-8000-000000000002' },
  });
  const live = await runners.metrics({ slug: 'hub' });
  assert.equal(live.policyRefused, 1);
  assert.equal(live.coreMergeSkipped, 1);
  assert.equal(live.unverifiedMergeRefused, 2);
  assert.equal(live.ciMergeRefused, 1);
  assert.equal(live.reviewMergeRefused, 1);
  assert.equal(live.childScopeRefused, 1);
  assert.equal(live.briefRefused, 1);
  assert.equal(live.auditRecorded, 1);
  assert.equal(live.evidenceRecorded, 0);
  assert.equal(live.evidenceMissing, 0);
  assert.equal(JSON.stringify(live).includes(cardText), false);
  const tenant = await runners.metrics({ slug: 'other' });
  assert.equal(tenant.policyRefused, 0);
  assert.equal(tenant.ciMergeRefused, 0);
  assert.equal(tenant.reviewMergeRefused, 0);
  assert.equal(tenant.auditRecorded, 0);
  assert.equal(tenant.evidenceRecorded, 0);
  assert.equal(tenant.evidenceMissing, 0);
});

test('Runners accepts softwareFactory in config and stays non-breaking when omitted', () => {
  const sf = { enabled: true, evidenceLog: true };
  const withSf = new Runners({
    pool: new MemPool(),
    audit: new FakeAudit(),
    config: { softwareFactory: sf },
  });
  assert.deepEqual(withSf.cfg.softwareFactory, sf);
  const withoutSf = new Runners({ pool: new MemPool(), audit: new FakeAudit(), config: {} });
  assert.equal(withoutSf.cfg.softwareFactory, undefined);
});

test('summarizeRunners accumulates coding-turn and llm usage and keeps zero-usage counts null', () => {
  const empty = summarizeRunners([]);
  assert.deepEqual(empty.usage, {
    runsWithUsage: 0,
    requests: null,
    failed: null,
    tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
  });

  const unmeteredOnly = summarizeRunners([
    { status: 'succeeded', task: { kind: 'edit' }, result: {} },
    { status: 'failed', task: { kind: 'llm' }, result: { error: 'boom' } },
  ]);
  assert.deepEqual(unmeteredOnly.usage, {
    runsWithUsage: 0,
    requests: null,
    failed: null,
    tokens: { input: null, cacheRead: null, cacheWrite: null, output: null },
  });

  const mixed = summarizeRunners([
    {
      status: 'succeeded',
      task: { kind: 'llm' },
      result: {
        usage: {
          requests: 4,
          failed: 1,
          promptTokens: 1200,
          completionTokens: 300,
          cacheReadTokens: 4000,
          cacheWriteTokens: 500,
          cost: 'unknown',
        },
      },
    },
    {
      status: 'failed',
      task: { kind: 'llm' },
      result: {
        ceilingStopped: true,
        usage: {
          requests: 2,
          failed: 0,
          promptTokens: 800,
          completionTokens: 150,
        },
      },
    },
    { status: 'succeeded', task: { kind: 'edit' }, result: {} },
  ]);
  assert.deepEqual(mixed.usage, {
    runsWithUsage: 2,
    requests: 6,
    failed: 1,
    tokens: {
      input: 2000,
      cacheRead: 4000,
      cacheWrite: 500,
      output: 450,
    },
  });
  assert.equal(mixed.ceilingStopped, 1);
});
