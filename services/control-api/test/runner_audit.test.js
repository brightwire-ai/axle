// F6, F7, F12. The opening audit record is append-only. A failed object write
// starts no job. The record holds token scopes, the image digest, and the
// policy digest. The pull request body names the run id, and that id resolves
// on the report route.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { runnerPullRequestBody } from '../../runner/src/pull-request-body.mjs';
import { buildRouter, createHandler } from '../src/app.js';
import { AuditStream } from '../src/audit.js';
import { createAuthenticator } from '../src/auth.js';
import { HttpError } from '../src/http.js';
import {
  buildEvidenceEvent,
  EVIDENCE_MISSING_EVENT,
  EVIDENCE_RECORDED_EVENT,
} from '../src/run-evidence.js';
import { assembleRunRecord, policyDigest } from '../src/runner-audit.js';
import { parseTenantPolicies, Runners, validateTenantRunnerInput } from '../src/runners.js';
import { FakeAudit, FakeGitHubApp, FakeKube, FakeObjects, MemPool } from './fakes.js';

const DIGEST = 'a'.repeat(64);
const IMAGE = `registry.example/axle/runner@sha256:${DIGEST}`;
const TEMPLATE = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: {},
  spec: {
    template: { spec: { containers: [{ name: 'runner', image: IMAGE }] } },
  },
};
const CONTENT = 'example-org/canary-content';
const POLICY_RAW = {
  canary: [{ repo: CONTENT, paths: ['datasets/**', 'wiki/**'], ops: ['write'] }],
};
const POLICIES = parseTenantPolicies(POLICY_RAW);
const BRIEF_MARK = 'UNIQUE-BRIEF-PHRASE';
const BRIEF = {
  title: 'datasets: projects manifest',
  body: 'From card C50.',
  reason: 'card C50',
  card: 'https://boards.example.test/cards/9000000000000001011',
  budget_usd: 6,
  timeout_seconds: 900,
  owns: ['datasets/projects/**'],
  task: {
    kind: 'llm',
    brief: `Create datasets/projects/manifest.json ${BRIEF_MARK} from the template.`,
    verify: ['manifest validates'],
  },
};
const TENANT = { kind: 'tenant', slug: 'canary', persona: 'francisco-finance' };

function rig({ auditRecord = true, objects = new FakeObjects(), failObjectWrite = false } = {}) {
  const pool = new MemPool();
  const audit = new FakeAudit();
  audit.objects = objects;
  audit.failObjectWrite = failObjectWrite;
  const kube = new FakeKube();
  const runners = new Runners({
    pool,
    kube,
    audit,
    github: new FakeGitHubApp(),
    jobTemplate: TEMPLATE,
    config: {
      namespace: 'runners',
      allowedRepos: [],
      timeoutSeconds: 1800,
      bootstrapTtlSeconds: 900,
      hubSlug: 'hub',
      tenantPolicies: POLICIES,
      auditRecord,
      coderVersion: '2.1.278',
      llm: { enabled: true, model: 'coder' },
    },
  });
  const input = validateTenantRunnerInput(BRIEF, {
    slug: 'canary',
    tenantPolicies: POLICIES,
    maxTimeoutSeconds: 1800,
    llmEnabled: true,
  });
  return { pool, audit, kube, runners, input, objects };
}

test('schema rejects UPDATE and DELETE on audit_events the way request_comments does', async () => {
  const sql = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /CREATE OR REPLACE FUNCTION audit_events_append_only\(\)/);
  assert.match(sql, /RAISE EXCEPTION 'audit_events is append-only'/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON audit_events/);
  assert.match(sql, /FOR EACH ROW EXECUTE FUNCTION audit_events_append_only\(\)/);
  assert.match(sql, /BEFORE UPDATE OR DELETE ON request_comments/);

  const pool = new MemPool();
  await pool.query(
    `INSERT INTO audit_events (id, slug, ts, event, actor, subject, data, object_uri) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    ['row-1', 'hub', new Date(), 'runner.audit-record', 'hub', 'run-1', '{}', null],
  );
  await assert.rejects(
    pool.query(`UPDATE audit_events SET event = $2 WHERE id = $1`, ['row-1', 'changed']),
    /audit_events is append-only/,
  );
  await assert.rejects(
    pool.query(`DELETE FROM audit_events WHERE id = $1`, ['row-1']),
    /audit_events is append-only/,
  );
  assert.equal(pool.tables.audit_events[0].event, 'runner.audit-record');
});

test('the opening record has token scopes, the image digest, and the policy digest', async () => {
  const { audit, kube, runners, input, objects } = rig();
  const rec = await runners.create(input, TENANT, { slug: 'canary' });
  assert.equal(kube.jobs.length, 1);
  assert.match(rec.task.runId, /^[0-9a-f-]{36}$/i);
  const opening = audit.events.find((e) => e.event === 'runner.audit-record');
  assert.ok(opening, 'opening record was written');
  assert.equal(objects.puts.length, 1);
  assert.equal(objects.puts[0].ifNoneMatch, true);
  const record = await runners.auditRecord({ runId: rec.task.runId, slug: 'canary' });
  assert.deepEqual(record.tokenScopes, {
    contents: 'write',
    metadata: 'read',
    pull_requests: 'write',
  });
  assert.equal(record.imageDigest, `sha256:${DIGEST}`);
  assert.equal(record.policyDigest, policyDigest(POLICIES.canary[0]));
  assert.equal(record.coderVersion, '2.1.278');
  assert.equal(record.model, 'coder');
  assert.equal(record.budgetUsd, 6);
  assert.equal(record.modelKeyAlias, null);
  assert.deepEqual(record.owns, ['datasets/projects/**']);
  assert.equal(record.repo, CONTENT);
  assert.equal(record.runnerId, rec.id);
  assert.equal(record.parent, null);
  const dumped = JSON.stringify(audit.events);
  assert.equal(dumped.includes(BRIEF_MARK), false, 'the brief body is not in the record');
  assert.equal(dumped.includes('ghp_'), false);
  assert.equal(dumped.includes('sk-'), false);
  const body = runnerPullRequestBody(rec.body, { id: rec.id, runId: rec.task.runId });
  assert.match(body, new RegExp(`Run: \`${rec.task.runId}\``));
  assert.equal((await runners.metrics({ slug: 'canary' })).auditRecorded, 1);
  assert.equal((await runners.metrics({ slug: 'other' })).auditRecorded, 0);
});

test('a failed object write of the opening record leaves no job', async () => {
  const objects = new FakeObjects();
  objects.put = async () => {
    throw new Error('object store denied the write');
  };
  const { audit, kube, runners, input } = rig({ objects });
  await assert.rejects(
    runners.create(input, TENANT, { slug: 'canary' }),
    (err) => err.status === 503 && /no job was started/.test(err.message),
  );
  assert.equal(kube.jobs.length, 0);
  assert.equal(
    audit.events.some((e) => e.event === 'runner.audit-record'),
    false,
  );
  const rows = await runners.list({ slug: 'canary' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'failed');
  assert.equal((await runners.metrics()).auditRecorded, 0);
});

test('the flag off does not write a record and still starts the job', async () => {
  const objects = new FakeObjects();
  objects.put = async () => {
    throw new Error('object store denied the write');
  };
  const { audit, kube, runners, input } = rig({ auditRecord: false, objects });
  const rec = await runners.create(input, TENANT, { slug: 'canary' });
  assert.equal(kube.jobs.length, 1);
  assert.equal(rec.task.runId, undefined);
  assert.equal(
    audit.events.some((e) => e.event === 'runner.audit-record'),
    false,
  );
  const body = runnerPullRequestBody('notes', { id: rec.id });
  assert.doesNotMatch(body, /Run: `/);
});

test('AuditStream requireObject uses ifNoneMatch and does not insert when the put fails', async () => {
  const queries = [];
  const pool = {
    query: async (sql, args) => {
      queries.push({ sql, args });
      return { rows: [], rowCount: 1 };
    },
  };
  const objects = new FakeObjects();
  const audit = new AuditStream({
    pool,
    objects,
    bucketTemplate: 'gs://example-{slug}-audit',
  });
  const written = await audit.append(
    {
      slug: 'hub',
      event: 'runner.audit-record',
      actor: 'hub',
      subject: 'run',
      data: { runId: '00000000-0000-4000-8000-000000000001', tokenScopes: { contents: 'write' } },
    },
    pool,
    { requireObject: true },
  );
  assert.equal(objects.puts[0].ifNoneMatch, true);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /INSERT INTO audit_events/);
  assert.equal(written.objectUri, objects.puts[0].url);

  const failing = new FakeObjects();
  failing.put = async () => {
    throw new Error('precondition failed');
  };
  const denied = [];
  const strict = new AuditStream({
    pool: {
      query: async (sql) => {
        denied.push(sql);
        return { rows: [] };
      },
    },
    objects: failing,
    bucketTemplate: 'gs://example-{slug}-audit',
  });
  await assert.rejects(
    strict.append(
      { slug: 'hub', event: 'runner.audit-record', actor: 'hub', data: { runId: 'x' } },
      undefined,
      { requireObject: true },
    ),
    /precondition failed/,
  );
  assert.equal(denied.length, 0);
});

test('GET /api/runners/report and the tenant report resolve the run id', async () => {
  const { runners, input } = rig();
  const rec = await runners.create(input, TENANT, { slug: 'canary' });
  const runId = rec.task.runId;
  const router = buildRouter({
    tenants: {
      mustExist: async (slug) => {
        if (slug !== 'canary') throw new HttpError(404, 'unknown tenant');
        return { slug };
      },
    },
    directives: {},
    telemetry: {},
    requests: {},
    tokens: {},
    audit: {},
    breakglass: {},
    runners,
  });
  const authenticator = createAuthenticator({
    hubToken: 'hub-token',
    lookupTenantToken: async () => null,
  });
  const handle = createHandler({
    router,
    authenticator,
    readiness: async () => true,
  });
  const call = async (url) => {
    const req = Readable.from([]);
    Object.assign(req, {
      method: 'GET',
      url,
      headers: { authorization: 'Bearer hub-token' },
    });
    let status;
    let result;
    const res = {
      setHeader() {},
      writeHead(code) {
        status = code;
      },
      end(text) {
        result = text ? JSON.parse(text) : null;
      },
    };
    await handle(req, res);
    return { status, body: result };
  };
  const hub = await call(`/api/runners/report?run=${runId}`);
  assert.equal(hub.status, 200);
  assert.equal(hub.body.runId, runId);
  assert.equal(hub.body.usage, null);
  assert.equal(hub.body.imageDigest, `sha256:${DIGEST}`);
  assert.ok(hub.body.tokenScopes.contents);
  const tenant = await call(`/api/tenants/canary/runners/report?run=${runId}`);
  assert.equal(tenant.status, 200);
  assert.equal(tenant.body.runId, runId);
  const missing = await call('/api/runners/report?run=00000000-0000-4000-8000-000000000099');
  assert.equal(missing.status, 404);
  const other = await call(`/api/tenants/other/runners/report?run=${runId}`);
  assert.equal(other.status, 404);
  const counts = await call('/api/runners/report');
  assert.equal(counts.status, 200);
  for (const key of [
    'forcedDraft',
    'policyRefused',
    'coreMergeSkipped',
    'unverifiedMergeRefused',
    'ciMergeRefused',
    'reviewMergeRefused',
    'childScopeRefused',
    'briefRefused',
    'egressDenied',
    'ceilingStopped',
    'mirrorBypassDenied',
    'auditRecorded',
  ]) {
    assert.equal(typeof counts.body[key], 'number', key);
  }
  assert.equal(counts.body.auditRecorded, 1);
});

test('assembleRunRecord sums this run coding turns and is null when there are none', () => {
  const runId = '00000000-0000-4000-8000-0000000000a1';
  const other = '00000000-0000-4000-8000-0000000000b2';
  const opening = {
    runId,
    checkpointShas: [],
    modelKeyAlias: null,
    finalSha: null,
    pullRequestNumber: null,
  };
  const turn = (id, usage) => ({
    event: 'runner.coding-turn',
    data: { runId: id, agent: 'main', ms: 12, usage },
  });
  const record = assembleRunRecord(opening, [
    turn(runId, { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }),
    turn(runId, { prompt_tokens: 3, completion_tokens: null, total_tokens: 3.5 }),
    {
      event: 'runner.coding-turn-failed',
      data: { runId, agent: 'main', ms: 8, status: 502, error: 'must not be summed' },
    },
    turn(other, { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 }),
    { event: 'runner.coding-turn-failed', data: { runId: other, status: 500 } },
    { event: 'runner.progress', data: { runId, sha: 'abc1234' } },
  ]);
  assert.deepEqual(record.usage, {
    requests: 3,
    failed: 1,
    promptTokens: 13,
    completionTokens: 4,
    totalTokens: 14,
    cost: 'unknown',
  });
  assert.deepEqual(record.checkpointShas, ['abc1234']);
  assert.equal(JSON.stringify(record).includes('must not be summed'), false);
  const quiet = assembleRunRecord(opening, [
    { event: 'runner.created', data: { runId, repo: 'example-org/canary-content' } },
  ]);
  assert.equal(quiet.usage, null);
  assert.equal('verify' in quiet, false);
});

test('assembleRunRecord folds runner.evidence-recorded into verify and omits verify when absent', () => {
  const runId = '00000000-0000-4000-8000-0000000000d1';
  const otherRunId = '00000000-0000-4000-8000-0000000000d2';
  const headSha = 'abcdef0123456789abcdef0123456789abcdef01';
  const opening = {
    runId,
    checkpointShas: [],
    modelKeyAlias: null,
    finalSha: null,
    pullRequestNumber: null,
  };

  // Without an evidence event for this run (even if another run or evidence-missing exists),
  // record.verify is not added.
  const withoutEvidence = assembleRunRecord(opening, [
    {
      event: EVIDENCE_RECORDED_EVENT,
      data: buildEvidenceEvent({
        runId: otherRunId,
        runnerId: 'runner-other',
        verify: {
          outcomes: ['pass'],
          total: 1,
          passed: 1,
          failed: 0,
          notRun: 0,
          truncated: false,
        },
        headSha,
      }),
    },
    {
      event: EVIDENCE_MISSING_EVENT,
      data: { runId, runnerId: 'runner-1', headSha, reason: 'missing', expectedLines: 2 },
    },
  ]);
  assert.equal('verify' in withoutEvidence, false);

  // With a matching runner.evidence-recorded event, record.verify is folded and sanitized.
  const evidenceData = buildEvidenceEvent({
    runId,
    runnerId: 'runner-1',
    verify: {
      outcomes: ['pass', 'not-run'],
      total: 2,
      passed: 1,
      failed: 0,
      notRun: 1,
      truncated: false,
    },
    headSha,
    pointers: {
      ciRunId: '777',
      commitSha: headSha,
      logObject: 'gs://example-hub-audit/runs/d1/verify.json',
    },
  });
  const withEvidence = assembleRunRecord(opening, [
    {
      event: EVIDENCE_RECORDED_EVENT,
      data: {
        ...evidenceData,
        brief: 'MUST-NOT-FOLD',
        token: `ghp_${'a'.repeat(36)}`,
      },
    },
    // Malformed later evidence event must not overwrite valid verify or throw.
    {
      event: EVIDENCE_RECORDED_EVENT,
      data: { runId, outcomes: ['invalid-status'] },
    },
  ]);
  assert.deepEqual(withEvidence.verify, {
    outcomes: ['pass', 'not-run'],
    total: 2,
    passed: 1,
    failed: 0,
    notRun: 1,
    truncated: false,
    headSha,
    pointers: {
      ciRunId: '777',
      commitSha: headSha,
      logObject: 'gs://example-hub-audit/runs/d1/verify.json',
    },
  });
  const dumped = JSON.stringify(withEvidence);
  assert.equal(dumped.includes('MUST-NOT-FOLD'), false);
  assert.equal(dumped.includes('ghp_'), false);
});
