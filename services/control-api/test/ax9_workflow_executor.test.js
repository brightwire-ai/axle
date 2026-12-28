// AX9 tests: fleet-adopt-release workflow executor, immutable digest/signer/downgrade checks,
// dispatch-to-run correlation, duplicate execution-key refusal, OIDC-authenticated envelope fetch
// & workflow-result endpoints, and terminal reconciliation (PRD hub-admin-assistant-kit 9.9, A14).

import assert from 'node:assert/strict';
import { sign as cryptoSign, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { createPlanEnvelopeHook, createPlanWorkflowResultHook } from '../src/app.js';
import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { GITHUB_ACTIONS_ISSUER, GithubActionsVerifier } from '../src/github-oidc.js';
import { HubAdminDirectory } from '../src/hub-admins.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import { createServerExecutors, MemoryPlansStore, PlansService } from '../src/plans.js';
import { DEFAULT_PLAN_ENVELOPE_AUDIENCE } from '../src/plans-contract.js';
import { ASSISTANT_RESTRICTED_SCOPES } from '../src/scopes.js';

const DIGEST_1 = `sha256:${'a'.repeat(64)}`;
const DIGEST_2 = `sha256:${'b'.repeat(64)}`;

function makeGithubOidcHarness(audience = DEFAULT_PLAN_ENVELOPE_AUDIENCE) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = {
    ...publicKey.export({ format: 'jwk' }),
    kid: 'gh-oidc-1',
    alg: 'RS256',
    use: 'sig',
  };
  const verifier = new GithubActionsVerifier({
    audience,
    jwksUrl: 'https://token.actions.githubusercontent.com/.well-known/jwks',
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ keys: [jwk] }),
    }),
  });
  function signOidc(claims) {
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'gh-oidc-1' })).toString(
      'base64url',
    );
    const payload = Buffer.from(
      JSON.stringify({
        iss: GITHUB_ACTIONS_ISSUER,
        aud: audience,
        iat: now - 5,
        nbf: now - 5,
        exp: now + 300,
        ...claims,
      }),
    ).toString('base64url');
    const sig = cryptoSign(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`, 'ascii'),
      privateKey,
    ).toString('base64url');
    return `${header}.${payload}.${sig}`;
  }
  return { verifier, signOidc };
}

function makeAdminIdentities() {
  const directory = new HubAdminDirectory({
    baseUrl: 'https://kc.example.test',
    realm: 'hub',
    clientId: 'control-api-directory',
    clientSecret: 'kc-dir-val',
    fetch: async (url) => {
      const u = String(url);
      if (u.endsWith('/protocol/openid-connect/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'kc-dir-val', expires_in: 300 }),
        };
      }
      if (u.includes('/groups')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'g1', name: 'hub-admins', path: '/hub-admins' }],
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'kc-admin-1', username: 'kc-admin-1', enabled: true }),
      };
    },
  });
  return new ChatIdentities({
    store: new MemoryChatIdentitiesStore(),
    directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
}

function makeAssistant() {
  return {
    kind: 'assistant',
    tier: 'restricted',
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: 'assistant:axle-admin-test',
    client: 'axle-admin-test',
    jti: 'jti-ax9',
    scopes: [...ASSISTANT_RESTRICTED_SCOPES],
    session: {
      rowId: 'row-9',
      threadId: 'mattermost:root-9',
      cardId: 'card-9',
      responder: 'claude',
    },
  };
}

function adoptPolicy(overrides = {}) {
  return {
    valid: true,
    resolvedSha: 'cccc1111dddd2222eeee3333ffff4444aaaa5555',
    securityFloorVersion: 'v1',
    policy: {
      plans: { ttlSeconds: 3600 },
      release: {
        signer:
          'https://github.com/example-org/platform/.github/workflows/release.yml@refs/heads/main',
        issuer: 'https://token.actions.githubusercontent.com',
      },
      actions: {
        allow: ['fleet-adopt-release'],
        auto_run: [],
        targets: {
          'fleet-adopt-release': {
            repos: ['example-org/example-fleet'],
            workflow: 'adopt-release.yml',
            ref: 'main',
            currentVersion: '0.2.0',
          },
        },
      },
      ...overrides,
    },
  };
}

test('AX9 / A14: fleet-adopt-release refuses mutable aliases, wrong workflow/ref/repo, wrong signer, digest mismatch, and unapproved downgrade', async () => {
  const catalog = {
    '0.3.0': {
      version: '0.3.0',
      digest: DIGEST_1,
      signer:
        'https://github.com/example-org/platform/.github/workflows/release.yml@refs/heads/main',
      issuer: 'https://token.actions.githubusercontent.com',
    },
    '0.3.1': {
      version: '0.3.1',
      digest: DIGEST_2,
      signer: 'https://github.com/attacker-org/evil/.github/workflows/release.yml@refs/heads/main',
      issuer: 'https://token.actions.githubusercontent.com',
    },
    '0.1.0': {
      version: '0.1.0',
      digest: DIGEST_1,
      signer:
        'https://github.com/example-org/platform/.github/workflows/release.yml@refs/heads/main',
      issuer: 'https://token.actions.githubusercontent.com',
    },
  };
  const svc = new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({
      github: { dispatchWorkflow: async () => ({ runId: null, url: null }) },
      releases: { get: async (v) => catalog[v] || null },
    }),
    resolvePolicy: async () => adoptPolicy(),
  });
  const assistant = makeAssistant();

  // Mutable version alias (`main`) refused
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: 'main',
        digest: DIGEST_1,
      },
      why: 'adopt main',
    }),
    /format is invalid|mutable/,
  );

  // Wrong workflow file refused
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'other.yml',
        ref: 'main',
        version: '0.3.0',
        digest: DIGEST_1,
      },
      why: 'wrong workflow',
    }),
    /not allowed/,
  );

  // Wrong ref refused
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'feature-branch',
        version: '0.3.0',
        digest: DIGEST_1,
      },
      why: 'wrong ref',
    }),
    /not allowed/,
  );

  // Wrong release signer refused (A14)
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: '0.3.1',
        digest: DIGEST_2,
      },
      why: 'wrong signer',
    }),
    /signer mismatch/,
  );

  // Catalog digest mismatch refused
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: '0.3.0',
        digest: DIGEST_2,
      },
      why: 'digest mismatch',
    }),
    /digest mismatch/,
  );

  // Downgrade refused unless downgrade: true
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: '0.1.0',
        digest: DIGEST_1,
      },
      why: 'downgrade without flag',
    }),
    /downgrade/,
  );

  // Downgrade WITH downgrade: true succeeds
  const dgPlan = await svc.record(assistant, {
    actionId: 'fleet-adopt-release',
    params: {
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      version: '0.1.0',
      digest: DIGEST_1,
      downgrade: true,
    },
    why: 'explicit rollback to 0.1.0',
  });
  assert.equal(dgPlan.state, 'open');
  assert.equal(dgPlan.envelope.targets.downgrade, true);
});

test('AX9: dispatch-to-run correlation, duplicate key refusal, OIDC envelope fetch & single-use consumption, and workflow-result callback', async () => {
  const chatIdentities = makeAdminIdentities();
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  const nowMs = Date.parse('2026-12-10T16:00:00Z');
  const dispatches = [];
  const github = {
    dispatchWorkflow: async (repo, workflow, ref, inputs) => {
      dispatches.push({ repo, workflow, ref, inputs });
      // Standard GitHub 204 returns no runId; listWorkflowRuns correlates it.
      return { runId: null, url: null };
    },
    listWorkflowRuns: async () => [
      {
        id: 9001,
        status: 'in_progress',
        conclusion: null,
        event: 'workflow_dispatch',
        headBranch: 'main',
        createdAt: new Date(nowMs + 1000).toISOString(),
        url: 'https://github.com/example-org/example-fleet/actions/runs/9001',
      },
    ],
  };
  const releases = {
    get: async (v) =>
      v === '0.3.0'
        ? {
            version: '0.3.0',
            digest: DIGEST_1,
            signer:
              'https://github.com/example-org/platform/.github/workflows/release.yml@refs/heads/main',
            issuer: 'https://token.actions.githubusercontent.com',
          }
        : null,
  };
  const store = new MemoryPlansStore();
  const mentionQueue = new MemoryMentionQueue();
  const audits = [];
  const executors = createServerExecutors({ github, releases, now: () => nowMs });
  const svc = new PlansService({
    store,
    executors,
    resolvePolicy: async () => adoptPolicy(),
    chatIdentities,
    mentionQueue,
    audit: {
      async append(e) {
        audits.push(e);
      },
    },
    now: () => nowMs,
  });

  const plan = await svc.record(makeAssistant(), {
    actionId: 'fleet-adopt-release',
    params: {
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      version: '0.3.0',
      digest: DIGEST_1,
    },
    why: 'adopt signed 0.3.0 release',
  });
  const approved = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-adopt-1',
    threadRef: 'mattermost:root-9',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan.n}`,
    postedAt: nowMs + 1000,
  });
  assert.equal(approved.ok, true);

  // Outbox dispatches once, correlates run 9001, moves to `unknown` (`workflow_dispatched`).
  await svc.drainOutbox();
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].inputs.envelope_id, plan.id);
  assert.equal(dispatches[0].inputs.envelope_hash, plan.planHash);
  assert.equal(dispatches[0].inputs.digest, DIGEST_1);
  const afterDispatch = await store.getPlan(plan.id);
  assert.equal(afterDispatch.state, 'unknown');
  assert.equal(afterDispatch.result.detail.runId, '9001');

  // Second dispatch with the same execution key is refused!
  const dup = await executors['fleet-adopt-release'].execute(
    afterDispatch.envelope,
    adoptPolicy().policy,
    afterDispatch.executionKey,
  );
  assert.equal(dup.outcome, 'failed');
  assert.equal(dup.reason, 'duplicate_dispatch');
  assert.equal(dispatches.length, 1);

  // OIDC envelope fetch endpoint:
  const { verifier, signOidc } = makeGithubOidcHarness();
  const envelopeHook = createPlanEnvelopeHook({ plans: svc, verifier });
  const resultHook = createPlanWorkflowResultHook({ plans: svc, verifier });

  // Non-OIDC bearer token refused with 403
  await assert.rejects(
    envelopeHook({
      req: { headers: { authorization: 'Bearer test-non-oidc-token' } },
      params: { id: plan.id },
      body: { envelopeHash: plan.planHash },
    }),
    (err) => err.status === 403,
  );

  // Wrong workflow ref refused with 403
  const wrongWfJwt = signOidc({
    repository: 'example-org/example-fleet',
    job_workflow_ref: 'example-org/example-fleet/.github/workflows/other.yml@refs/heads/main',
    run_id: '9001',
  });
  await assert.rejects(
    envelopeHook({
      req: { headers: { authorization: `Bearer ${wrongWfJwt}` } },
      params: { id: plan.id },
      body: { envelopeHash: plan.planHash },
    }),
    (err) => err.status === 403,
  );

  // Valid OIDC token for run 9001 consumes the envelope once
  const validJwt = signOidc({
    repository: 'example-org/example-fleet',
    job_workflow_ref:
      'example-org/example-fleet/.github/workflows/adopt-release.yml@refs/heads/main',
    run_id: '9001',
  });
  const fetched = await envelopeHook({
    req: { headers: { authorization: `Bearer ${validJwt}` } },
    params: { id: plan.id },
    body: { envelopeHash: plan.planHash },
  });
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.consumedRunId, '9001');
  assert.equal(fetched.body.planHash, plan.planHash);

  // A different run (9002) attempting to consume the same envelope is refused (409)!
  const secondRunJwt = signOidc({
    repository: 'example-org/example-fleet',
    job_workflow_ref:
      'example-org/example-fleet/.github/workflows/adopt-release.yml@refs/heads/main',
    run_id: '9002',
  });
  await assert.rejects(
    envelopeHook({
      req: { headers: { authorization: `Bearer ${secondRunJwt}` } },
      params: { id: plan.id },
      body: { envelopeHash: plan.planHash },
    }),
    (err) => err.status === 409 && /envelope_already_consumed/.test(err.message),
  );

  // Wrong run (9002) cannot report result (409)
  await assert.rejects(
    resultHook({
      req: { headers: { authorization: `Bearer ${secondRunJwt}` } },
      params: { id: plan.id },
      body: { outcome: 'done', draft: true },
    }),
    (err) => err.status === 409,
  );

  // Matching run (9001) reports draft PR result -> settles plan to `done`!
  const reported = await resultHook({
    req: { headers: { authorization: `Bearer ${validJwt}` } },
    params: { id: plan.id },
    body: {
      outcome: 'done',
      prUrl: 'https://github.com/example-org/example-fleet/pull/99',
      prNumber: 99,
      draft: true,
      firewallClosed: true,
    },
  });
  assert.equal(reported.status, 200);
  assert.equal(reported.body.plan.state, 'done');
  assert.equal(reported.body.plan.result.detail.draft, true);
  assert.equal(reported.body.plan.result.detail.firewallClosed, true);
  assert.ok(audits.some((e) => e.event === 'plan.envelope_consumed'));
  assert.ok(audits.some((e) => e.event === 'plan.workflow_completed'));
  const workflowEvent = mentionQueue.rows.get(`plan-finished:${plan.id}:done`);
  assert.ok(workflowEvent, 'workflow completion should enqueue plan-finished event');
  assert.equal(workflowEvent.userId, 'control-api');
  assert.equal(workflowEvent.userName, 'plans');
  assert.equal(workflowEvent.kind, 'plan.finished');
  assert.equal(workflowEvent.caps.source, 'workflow');
  assert.equal(workflowEvent.caps.executor, 'workflow');
  assert.equal(workflowEvent.caps.runId, '9001');
  assert.equal(workflowEvent.caps.prNumber, 99);
});

test('AX9 reconciler: correlates dispatched workflow run to terminal done/failed when callback never arrives', async () => {
  const chatIdentities = makeAdminIdentities();
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  const nowMs = Date.parse('2026-12-10T16:00:00Z');
  let runStatus = {
    id: 7777,
    status: 'in_progress',
    conclusion: null,
    url: 'https://github.com/example-org/example-fleet/actions/runs/7777',
  };
  let dispatchCount = 0;
  const github = {
    dispatchWorkflow: async () => {
      dispatchCount++;
      return { runId: 7777, url: runStatus.url };
    },
    getWorkflowRun: async () => runStatus,
  };
  const releases = {
    get: async () => ({
      version: '0.3.0',
      digest: DIGEST_1,
      signer:
        'https://github.com/example-org/platform/.github/workflows/release.yml@refs/heads/main',
      issuer: 'https://token.actions.githubusercontent.com',
    }),
  };
  const store = new MemoryPlansStore();
  const svc = new PlansService({
    store,
    executors: createServerExecutors({ github, releases, now: () => nowMs }),
    resolvePolicy: async () => adoptPolicy(),
    chatIdentities,
    now: () => nowMs,
  });

  const plan = await svc.record(makeAssistant(), {
    actionId: 'fleet-adopt-release',
    params: {
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      version: '0.3.0',
      digest: DIGEST_1,
    },
    why: 'reconcile test',
  });
  await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-rec-1',
    threadRef: 'mattermost:root-9',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan.n}`,
    postedAt: nowMs + 1000,
  });
  await svc.drainOutbox();
  assert.equal((await store.getPlan(plan.id)).state, 'unknown');
  assert.equal(dispatchCount, 1);

  // While still in progress, reconcile stays unsettled.
  const mid = await svc.reconcileUnknown(plan.id);
  assert.equal(mid.ok, false);
  assert.equal(mid.reason, 'still_unknown');

  // Once GitHub marks the run completed/success, reconciler settles to `done` with zero re-dispatches!
  runStatus = { ...runStatus, status: 'completed', conclusion: 'success' };
  const done = await svc.reconcileUnknown(plan.id);
  assert.equal(done.ok, true);
  assert.equal(done.plan.state, 'done');
  assert.equal(dispatchCount, 1);
});

test('AX9: fleet-adopt-release looks up release_manifests by version (not releases.id) and allows unimported downstream adoption when no catalog signer is required', async () => {
  const { Releases } = await import('../src/releases.js');
  const { FakeAudit, MemPool } = await import('./fakes.js');
  const pool = new MemPool();
  const realReleases = new Releases({
    pool,
    audit: new FakeAudit(),
    config: { ingest: 'github', sources: { image: 'example-org/axle' } },
  });

  // 1. Downstream hub with empty release catalog and NO catalog signer/issuer requirement
  // can plan fleet-adopt-release (adopt-release.yml verifies the immutable digest against
  // keys/brightwire-release.pub before importing).
  const baseAdopt = adoptPolicy();
  const downstreamPolicy = {
    ...baseAdopt,
    policy: {
      ...baseAdopt.policy,
      release: {},
      actions: {
        ...baseAdopt.policy.actions,
        targets: {
          'fleet-adopt-release': {
            repos: ['example-org/example-fleet'],
            workflow: 'adopt-release.yml',
            ref: 'main',
            currentVersion: '0.0.0-dev.20261210045204',
          },
        },
      },
    },
  };
  const downstreamSvc = new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({
      github: { dispatchWorkflow: async () => ({ runId: null, url: null }) },
      releases: realReleases,
    }),
    resolvePolicy: async () => downstreamPolicy,
  });
  const unimportedPlan = await downstreamSvc.record(makeAssistant(), {
    actionId: 'fleet-adopt-release',
    params: {
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      version: '0.0.0-dev.20261211225755',
      digest: DIGEST_1,
    },
    why: 'adopt brand-new signed release on downstream hub before catalog import',
  });
  assert.equal(unimportedPlan.state, 'open');
  assert.equal(unimportedPlan.envelope.targets.digest, DIGEST_1);
  assert.equal(
    unimportedPlan.envelope.preconditions.catalogStatus,
    'unimported-verify-in-workflow',
  );

  // 2. When policy.release.signer IS set, an absent release MUST still fail closed with 404.
  const strictSvc = new PlansService({
    store: new MemoryPlansStore(),
    executors: createServerExecutors({
      github: { dispatchWorkflow: async () => ({ runId: null, url: null }) },
      releases: realReleases,
    }),
    resolvePolicy: async () => adoptPolicy(),
  });
  await assert.rejects(
    strictSvc.record(makeAssistant(), {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: '0.0.0-dev.20261211225755',
        digest: DIGEST_1,
      },
      why: 'strict signer policy must still fail closed when unimported',
    }),
    (e) => e.status === 404 && /not found in hub release catalog/.test(e.message),
  );

  // 3. Once recorded in release_manifests, Releases.getManifestByVersion finds it by version
  // (even though releases.get(version) looks up releases.id UUIDs and returns null) and enforces digest match!
  await pool.query(
    `INSERT INTO release_manifests (version, manifest_digest, commit_sha, provenance, source, images_count, charts_count, packs_count, charts, run_url, recorded_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      '0.0.0-dev.20261211225755',
      DIGEST_1,
      'a'.repeat(40),
      'workflow-main',
      'github-actions',
      3,
      2,
      0,
      [],
      'https://github.com/example-org/axle/actions/runs/999',
      'github-actions:example-org/axle',
    ],
  );
  assert.equal(await realReleases.get('0.0.0-dev.20261211225755'), null);
  const found = await realReleases.getManifestByVersion('0.0.0-dev.20261211225755');
  assert.ok(found);
  assert.equal(found.digest, DIGEST_1);

  // Digest mismatch against release_manifests fails closed with 409!
  await assert.rejects(
    downstreamSvc.record(makeAssistant(), {
      actionId: 'fleet-adopt-release',
      params: {
        repo: 'example-org/example-fleet',
        workflow: 'adopt-release.yml',
        ref: 'main',
        version: '0.0.0-dev.20261211225755',
        digest: DIGEST_2,
      },
      why: 'wrong digest against recorded manifest',
    }),
    (e) => e.status === 409 && /digest mismatch/.test(e.message),
  );

  // Matching digest against release_manifests succeeds with catalogStatus: 'recorded'.
  const recordedPlan = await downstreamSvc.record(makeAssistant(), {
    actionId: 'fleet-adopt-release',
    params: {
      repo: 'example-org/example-fleet',
      workflow: 'adopt-release.yml',
      ref: 'main',
      version: '0.0.0-dev.20261211225755',
      digest: DIGEST_1,
    },
    why: 'matching digest against recorded manifest',
  });
  assert.equal(recordedPlan.state, 'open');
  assert.equal(recordedPlan.envelope.preconditions.catalogStatus, 'recorded');
});
