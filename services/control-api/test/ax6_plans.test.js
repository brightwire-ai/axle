// AX6 tests: Plans, kit-authz.v1 canonical authorization envelope, transactional outbox,
// approval verification (chat + Planka ## APPROVE PLAN N), concurrency/fencing leases,
// auto-run, protected-path & head-SHA merge-pr, fail-closed persistence, and unknown reconciler
// (docs/prd/hub-admin-assistant-kit-prd.md sections 7.1-7.5, 7.7, 9.7-9.9, A4-A7, A11, A12).

import assert from 'node:assert/strict';
import test from 'node:test';

import { ChatIdentities, MemoryChatIdentitiesStore } from '../src/chat-identities.js';
import { HubAdminDirectory } from '../src/hub-admins.js';
import { MemoryMentionQueue } from '../src/mention-queue.js';
import {
  AmbiguousExecutionError,
  createServerExecutors,
  MemoryPlansStore,
  PlansService,
} from '../src/plans.js';
import {
  buildAuthorizationEnvelope,
  canonicalJson,
  ENVELOPE_SCHEMA,
  findProtectedPaths,
  hashEnvelope,
  KIT_ACTIONS,
  parseCardPlanCommand,
  parsePlanCommand,
  verifyEnvelopeHash,
} from '../src/plans-contract.js';
import { ASSISTANT_RESTRICTED_SCOPES } from '../src/scopes.js';

function makeKeycloak({ adminIds = ['kc-admin-1'] } = {}) {
  const adminSet = new Set(adminIds);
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
      const gm = /\/admin\/realms\/hub\/users\/([^/]+)\/groups$/.exec(u);
      if (gm) {
        const sub = decodeURIComponent(gm[1]);
        return {
          ok: true,
          status: 200,
          json: async () =>
            adminSet.has(sub) ? [{ id: 'g1', name: 'hub-admins', path: '/hub-admins' }] : [],
        };
      }
      const um = /\/admin\/realms\/hub\/users\/([^/?]+)$/.exec(u);
      if (um) {
        const sub = decodeURIComponent(um[1]);
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: sub, username: sub, enabled: true }),
        };
      }
      return { ok: false, status: 404, text: async () => '{}' };
    },
  });
  return { directory, adminSet };
}

function makePrincipal({
  kind = 'assistant',
  tier = 'restricted',
  threadId = 'mattermost:root-1',
  cardId = 'card-1',
  rowId = 'row-1',
  client = 'axle-admin-test',
} = {}) {
  if (kind === 'human') {
    return {
      kind: 'human',
      role: 'hub-admin',
      binding: 'hub',
      subject: 'kc-admin-1',
      email: 'admin@example.test',
    };
  }
  return {
    kind: 'assistant',
    tier,
    role: 'hub-admin-assistant',
    binding: 'hub',
    subject: `assistant:${client}`,
    client,
    jti: 'jti-1',
    scopes: [...ASSISTANT_RESTRICTED_SCOPES],
    session: { rowId, threadId, cardId, responder: 'claude-code' },
  };
}

function basePolicy(overrides = {}) {
  return {
    valid: true,
    resolvedSha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
    securityFloorVersion: 'v1',
    policy: {
      plans: { ttlSeconds: 3600 },
      actions: {
        allow: [
          'aks-rollout-restart',
          'gke-rollout-restart',
          'argocd-hard-refresh',
          'force-sync',
          'argocd-sync',
          'merge-pr',
        ],
        auto_run: [],
        cooldownSeconds: 1800,
        targets: {
          'aks-rollout-restart': {
            namespaces: ['tenant-alpha', 'platform'],
            exclude: ['keycloak'],
          },
          'gke-rollout-restart': { namespaces: ['tenant-alpha'], exclude: [] },
          'argocd-hard-refresh': { apps: ['hub', 'tenant-alpha'], exclude: [] },
          'force-sync': { apps: ['hub', 'tenant-alpha'], exclude: [] },
          'argocd-sync': { apps: ['hub', 'tenant-alpha'], exclude: [] },
          'merge-pr': { repos: ['example-org/example-repo'] },
        },
      },
      assistant_merge: { class_a: 'plan', class_b: 'never', core: 'never' },
      ...overrides,
    },
  };
}

test('AX6 canonical envelope (kit-authz.v1) & command parsers', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), '{"a":{"c":3,"d":2},"b":1}');
  const { envelope, planHash } = buildAuthorizationEnvelope({
    hub: 'hub',
    audience: 'server:aks-rollout-restart',
    action: KIT_ACTIONS['aks-rollout-restart'],
    params: { deployment: 'gateway', namespace: 'tenant-alpha' },
    targets: { namespace: 'tenant-alpha', deployment: 'gateway', deploymentUid: 'uid-1' },
    preconditions: { availableReplicas: 1 },
    display: { why: 'restart stuck pod', effect: 'restarts pods', rollback: 'undo' },
    policy: { resolvedSha: 'abc123', securityFloorVersion: 'v1' },
    plan: {
      id: 'p-1',
      threadRef: 'mattermost:r1',
      cardId: null,
      n: 1,
      expiresAt: '2026-12-10T12:00:00.000Z',
    },
    requester: { principal: 'assistant:axle-admin-test', rowId: 'row-1' },
  });
  assert.equal(envelope.schema, ENVELOPE_SCHEMA);
  assert.ok(planHash.startsWith('sha256:'));
  assert.equal(verifyEnvelopeHash(envelope, planHash), true);
  // Altered params invalidate the hash.
  const tampered = { ...envelope, params: { ...envelope.params, deployment: 'other' } };
  assert.equal(verifyEnvelopeHash(tampered, planHash), false);
  assert.equal(hashEnvelope(envelope), planHash);

  assert.deepEqual(parsePlanCommand('@hub-admin-assistant approve plan 4'), {
    verb: 'approve',
    n: 4,
    text: '',
  });
  assert.deepEqual(parsePlanCommand('reject plan 2'), { verb: 'reject', n: 2, text: '' });
  assert.deepEqual(parsePlanCommand('change plan 3 use namespace beta'), {
    verb: 'change',
    n: 3,
    text: 'use namespace beta',
  });
  assert.equal(parsePlanCommand('please approve plan 4 later'), null);
  assert.deepEqual(parseCardPlanCommand('## APPROVE PLAN 5\n\nLooks good.'), {
    verb: 'approve',
    n: 5,
  });
  assert.deepEqual(parseCardPlanCommand('## REJECT PLAN 2'), { verb: 'reject', n: 2 });
  assert.equal(parseCardPlanCommand('Not a heading\n## APPROVE PLAN 5'), null);
});

test('A4: plan_record refuses out-of-schema params, disallowed action/target, protected/attended action, and invalid policy without posting', async () => {
  const store = new MemoryPlansStore();
  const posted = [];
  let currentPolicy = basePolicy();
  const kube = {
    getDeployment: async (ns, name) => ({
      metadata: { uid: `uid-${ns}-${name}` },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
  };
  const actions = {
    ...KIT_ACTIONS,
    'iam-role-change': {
      schema: 'kit-action.v1',
      id: 'iam-role-change',
      version: '1.0.0',
      executor: 'attended',
      risk: 'high',
      idempotency: 'key',
      protected_effect: true,
      params: { role: { type: 'string' } },
      requiredParams: ['role'],
    },
  };
  const svc = new PlansService({
    store,
    actions,
    executors: createServerExecutors({ kube }),
    resolvePolicy: async () => currentPolicy,
    postPlan: async (p) => {
      posted.push(p);
      return { postRef: 'mm:p1' };
    },
  });
  const assistant = makePrincipal();

  // Out-of-schema param (extra key)
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-alpha', deployment: 'gateway', extra: 'bad' },
      why: 'test',
    }),
    /not allowed/,
  );
  // Disallowed namespace target
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'kube-system', deployment: 'coredns' },
      why: 'test',
    }),
    /not in policy/,
  );
  // Excluded deployment
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'platform', deployment: 'keycloak' },
      why: 'test',
    }),
    /excluded by policy/,
  );
  // Protected / attended effect
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'iam-role-change',
      params: { role: 'owner' },
      why: 'test',
    }),
    /protected or attended/,
  );
  // Invalid policy blocks plan_record (A8)
  currentPolicy = { valid: false, errors: ['security floor removed'] };
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-alpha', deployment: 'gateway' },
      why: 'test',
    }),
    /security floor removed/,
  );
  // Action not in policy.actions.allow
  currentPolicy = basePolicy({ actions: { allow: [], targets: {} } });
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'aks-rollout-restart',
      params: { namespace: 'tenant-alpha', deployment: 'gateway' },
      why: 'test',
    }),
    /not allowed by resolved operator policy/,
  );

  assert.equal(posted.length, 0, 'refused plan_record must post nothing');
  assert.equal(store.plans.size, 0, 'refused plan_record must create zero rows');
});

test('A5: approval refusals (edited, deleted, reaction ok, expired, reused, predating, ambiguous, non-member, revoked) + Planka ## APPROVE PLAN N', async () => {
  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async (id) =>
      id === 'mmadmin1111'
        ? {
            id: 'mmadmin1111',
            auth_service: 'openid',
            auth_data: 'kc-admin-1',
            delete_at: 0,
            is_bot: false,
          }
        : null,
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });
  await chatIdentities.enrollFromPlankaBinding({
    plankaUserId: '1000000001',
    subject: 'kc-admin-1',
  });

  let nowMs = Date.parse('2026-12-10T10:00:00Z');
  let postMeta = { deleted: false, edited: false, authorId: 'bot-assistant-1' };
  const store = new MemoryPlansStore();
  const audits = [];
  const kube = {
    getDeployment: async (ns, name) => ({
      metadata: { uid: `uid-${ns}-${name}` },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => ({}),
  };
  const svc = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => basePolicy(),
    chatIdentities,
    audit: {
      async append(e) {
        audits.push(e);
      },
    },
    postPlan: async ({ plan }) => ({ postRef: `mm-post-${plan.n}` }),
    postPlanCard: async ({ plan }) => ({ postRef: `planka-comment-${plan.n}` }),
    fetchPlanPost: async () => postMeta,
    expectedBotAuthorId: 'bot-assistant-1',
    now: () => nowMs,
  });

  const assistant = makePrincipal();
  const plan1 = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'restart gateway',
  });
  assert.equal(plan1.n, 1);
  assert.equal(plan1.state, 'open');

  // 1. Predating publication -> refused
  const rPredate = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-predate',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: Date.parse('2026-12-10T09:59:00Z'),
  });
  assert.equal(rPredate.ok, false);
  assert.equal(rPredate.reason, 'predates_publication');

  nowMs += 60_000;

  // 2. Non-member / unenrolled author -> refused
  const rNonMember = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-nonmember',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mm-stranger-9',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: nowMs,
  });
  assert.equal(rNonMember.ok, false);

  // 3. Content-edited plan post -> refused
  postMeta = { deleted: false, edited: true, authorId: 'bot-assistant-1' };
  const rEdited = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-edited',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: nowMs,
  });
  assert.equal(rEdited.ok, false);
  assert.equal(rEdited.reason, 'plan_post_edited');

  // 4. Deleted plan post -> refused
  postMeta = { deleted: true, edited: false, authorId: 'bot-assistant-1' };
  const rDeleted = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-deleted',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: nowMs,
  });
  assert.equal(rDeleted.ok, false);
  assert.equal(rDeleted.reason, 'plan_post_deleted');

  // Restore untouched post (reactions do NOT set edited=true, R19).
  postMeta = { deleted: false, edited: false, authorId: 'bot-assistant-1' };

  // 5. Open a second plan -> `approve` with no number is refused as ambiguous!
  const plan2 = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'worker' },
    why: 'restart worker',
  });
  assert.equal(plan2.n, 2);
  const rAmbig = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-ambig',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve',
    postedAt: nowMs + 1000,
  });
  assert.equal(rAmbig.ok, false);
  assert.equal(rAmbig.reason, 'ambiguous_plan');

  // 6. Approve plan 1 with `msg-ok-1` succeeds (reactions ignored).
  const rOk1 = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-ok-1',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 1',
    postedAt: nowMs + 1000,
  });
  assert.equal(rOk1.ok, true);
  assert.equal(rOk1.plan.state, 'approved');
  assert.equal(rOk1.plan.authorizer, 'human:kc-admin-1');

  // 7. Replaying `msg-ok-1` against plan 2 is refused (`approval_message_reused`)!
  const rReplay = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-ok-1',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 2',
    postedAt: nowMs + 2000,
  });
  assert.equal(rReplay.ok, false);
  assert.equal(rReplay.reason, 'approval_message_reused');

  // 8. Revoked member -> live Keycloak check refuses!
  kc.adminSet.delete('kc-admin-1');
  const rRevoked = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-revoked',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: '@hub-admin-assistant approve plan 2',
    postedAt: nowMs + 3000,
  });
  assert.equal(rRevoked.ok, false);
  kc.adminSet.add('kc-admin-1');

  // 9. Planka card `## APPROVE PLAN 2` from unenrolled user refused; enrolled Planka admin succeeds!
  const rPlankaBad = await svc.handleApproval({
    provider: 'planka',
    messageId: 'pcomment-bad',
    cardId: 'card-1',
    authorProviderUserId: '9999999999',
    text: '## APPROVE PLAN 2',
    postedAt: nowMs + 4000,
  });
  assert.equal(rPlankaBad.ok, false);
  const rPlankaOk = await svc.handleApproval({
    provider: 'planka',
    messageId: 'pcomment-ok',
    cardId: 'card-1',
    authorProviderUserId: '1000000001',
    text: '## APPROVE PLAN 2',
    postedAt: nowMs + 4000,
  });
  assert.equal(rPlankaOk.ok, true);
  assert.equal(rPlankaOk.plan.state, 'approved');

  // 10. Expired plan -> refused and marked expired
  const plan3 = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'cron' },
    why: 'restart cron',
  });
  nowMs += 4000 * 1000;
  const rExp = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-exp',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan3.n}`,
    postedAt: nowMs,
  });
  assert.equal(rExp.ok, false);
  assert.equal(rExp.reason, 'plan_expired');
  assert.equal((await store.getPlan(plan3.id)).state, 'expired');
});

test('A6: concurrent approve/reject and double execution lease have exactly one winner and at most one effect', async () => {
  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  let patchCalls = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'uid-dep-1' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
    patchDeploymentRestart: async () => {
      patchCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return {};
    },
  };
  const store = new MemoryPlansStore();
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  const svc = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => basePolicy(),
    chatIdentities,
    now: () => nowMs,
  });
  const assistant = makePrincipal();

  // Race 1: concurrent approve vs reject on plan 1 -> exactly one winner.
  const p1 = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'race test 1',
  });
  const [resApprove, resReject] = await Promise.all([
    svc.handleApproval({
      provider: 'mattermost',
      messageId: 'race-a',
      threadRef: 'mattermost:root-1',
      authorProviderUserId: 'mmadmin1111',
      text: `approve plan ${p1.n}`,
      postedAt: nowMs + 1000,
    }),
    svc.handleApproval({
      provider: 'mattermost',
      messageId: 'race-r',
      threadRef: 'mattermost:root-1',
      authorProviderUserId: 'mmadmin1111',
      text: `reject plan ${p1.n}`,
      postedAt: nowMs + 1000,
    }),
  ]);
  // Note: reject is permitted on approved BEFORE lease, so if approve wins first and reject runs before lease
  // the plan ends cleanly closed; if reject wins first, approve is refused. Either way, at most one approval/effect.
  const finalP1 = await store.getPlan(p1.id);
  assert.ok(['approved', 'closed'].includes(finalP1.state));
  assert.ok(resApprove.ok || resReject.ok);

  // Race 2: double concurrent execution lease on approved plan 2 -> exactly one winner, 1 patch call!
  const p2 = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'double lease test',
  });
  const app2 = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'ok-p2',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${p2.n}`,
    postedAt: nowMs + 1000,
  });
  assert.equal(app2.ok, true);

  const [e1, e2] = await Promise.all([svc.executePlan(p2.id), svc.executePlan(p2.id)]);
  assert.equal([e1.ok, e2.ok].filter(Boolean).length, 1, 'exactly one execution lease must win');
  assert.equal(patchCalls, 1, 'at most one external side effect may occur');
  assert.equal((await store.getPlan(p2.id)).state, 'done');
});

test('A7: auto-run records authorizer policy:<sha>#actions.auto_run with no human approver, and never auto-runs medium-risk actions', async () => {
  const store = new MemoryPlansStore();
  const audits = [];
  const kube = {
    getArgoApplication: async () => ({
      metadata: { uid: 'uid-app-1' },
      status: { sync: { status: 'OutOfSync' }, health: { status: 'Healthy' } },
    }),
    patchArgoApplicationRefresh: async () => ({}),
    getDeployment: async () => ({
      metadata: { uid: 'uid-dep-1' },
      status: { availableReplicas: 2 },
      spec: { template: { metadata: { annotations: {} } } },
    }),
  };
  const policyDoc = basePolicy({
    actions: {
      ...basePolicy().policy.actions,
      auto_run: ['argocd-hard-refresh', 'aks-rollout-restart'],
    },
  });
  const svc = new PlansService({
    store,
    executors: createServerExecutors({ kube }),
    resolvePolicy: async () => policyDoc,
    audit: {
      async append(e) {
        audits.push(e);
      },
    },
  });
  const assistant = makePrincipal();

  // Low-risk + natural idempotency -> auto-approved with policy authorizer and null approverSubject.
  const lowPlan = await svc.record(assistant, {
    actionId: 'argocd-hard-refresh',
    params: { app: 'hub' },
    why: 'refresh argo app',
  });
  assert.equal(lowPlan.state, 'approved');
  assert.equal(lowPlan.authorizer, `policy:${policyDoc.resolvedSha}#actions.auto_run`);
  assert.equal(lowPlan.approverSubject, null);

  // Medium-risk action -> stays `open` even if listed in auto_run!
  const medPlan = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'restart gateway',
  });
  assert.equal(medPlan.state, 'open');
  assert.equal(medPlan.authorizer, null);
});

test('A11: merge-pr refuses protected set (including renames out of it), and stale head SHA gives stale_target', async () => {
  assert.deepEqual(
    findProtectedPaths([
      { filename: 'docs/notes.md', previous_filename: 'policies/hub-admin.yaml' },
    ]),
    ['policies/hub-admin.yaml'],
  );
  assert.deepEqual(findProtectedPaths([{ filename: 'services/control-api/src/plans.js' }]), [
    'services/control-api/src/plans.js',
  ]);
  assert.deepEqual(findProtectedPaths([{ filename: 'docs/runbooks/example.md' }]), []);

  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  const sha1 = '1111111111111111111111111111111111111111';
  const sha2 = '2222222222222222222222222222222222222222';
  let prState = { state: 'open', merged: false, draft: false, headSha: sha1 };
  let prFiles = [{ filename: 'docs/notes.md', previous_filename: 'policies/hub-admin.yaml' }];
  let mergeCalls = 0;

  const github = {
    pullRequest: async () => prState,
    pullRequestFiles: async () => prFiles,
    mergePullRequest: async () => {
      mergeCalls++;
      return { sha: 'merged-commit-sha' };
    },
  };
  const store = new MemoryPlansStore();
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  const svc = new PlansService({
    store,
    executors: createServerExecutors({
      github,
      classifyMergeClass: async () => 'a',
      now: () => nowMs,
    }),
    resolvePolicy: async () => basePolicy(),
    chatIdentities,
    now: () => nowMs,
  });
  const assistant = makePrincipal();

  // Rename out of protected set is refused at plan_record!
  await assert.rejects(
    svc.record(assistant, {
      actionId: 'merge-pr',
      params: { repo: 'example-org/example-repo', number: 42, sha: sha1 },
      why: 'merge docs PR',
    }),
    /protected set/,
  );

  // Safe file passes plan_record, gets approved, then head SHA moves -> stale_target!
  prFiles = [{ filename: 'docs/runbooks/notes.md' }];
  const plan = await svc.record(assistant, {
    actionId: 'merge-pr',
    params: { repo: 'example-org/example-repo', number: 42, sha: sha1 },
    why: 'merge docs PR',
  });
  const app = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'approve-pr-42',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan.n}`,
    postedAt: nowMs + 1000,
  });
  assert.equal(app.ok, true);

  // Move head SHA before execution!
  prState = { ...prState, headSha: sha2 };
  const execStale = await svc.executePlan(plan.id);
  assert.equal(execStale.ok, true);
  assert.equal(execStale.plan.state, 'failed');
  assert.equal(execStale.plan.result.reason, 'stale_target');
  assert.equal(mergeCalls, 0, 'moved head SHA must never be merged');

  // Matching head SHA executes cleanly!
  prState = { ...prState, headSha: sha2 };
  const planOk = await svc.record(assistant, {
    actionId: 'merge-pr',
    params: { repo: 'example-org/example-repo', number: 43, sha: sha2 },
    why: 'merge clean PR',
  });
  await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'approve-pr-43',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${planOk.n}`,
    postedAt: nowMs + 2000,
  });
  const execOk = await svc.executePlan(planOk.id);
  assert.equal(execOk.ok, true);
  assert.equal(execOk.plan.state, 'done');
  assert.equal(mergeCalls, 1);
});

test('A12: audit/DB outage rolls back approval fail-closed; lost result gives unknown, is not retried, and reconciles to done', async () => {
  const kc = makeKeycloak({ adminIds: ['kc-admin-1'] });
  const idStore = new MemoryChatIdentitiesStore();
  const chatIdentities = new ChatIdentities({
    store: idStore,
    directory: kc.directory,
    realm: 'hub',
    mattermostUser: async () => ({
      id: 'mmadmin1111',
      auth_service: 'openid',
      auth_data: 'kc-admin-1',
      delete_at: 0,
      is_bot: false,
    }),
  });
  await chatIdentities.enrollFromMattermostSso({ providerUserId: 'mmadmin1111' });

  let auditDown = false;
  let restartedAt = null;
  let patchCalls = 0;
  const kube = {
    getDeployment: async () => ({
      metadata: { uid: 'uid-dep-9' },
      status: { availableReplicas: 2 },
      spec: {
        template: {
          metadata: {
            annotations: restartedAt ? { 'kubectl.kubernetes.io/restartedAt': restartedAt } : {},
          },
        },
      },
    }),
    patchDeploymentRestart: async (_ns, _dep, ts) => {
      patchCalls++;
      // Simulate effect occurring on cluster but response lost over the network!
      restartedAt = ts;
      throw new AmbiguousExecutionError('response socket closed after PATCH sent');
    },
  };
  const store = new MemoryPlansStore();
  const mentionQueue = new MemoryMentionQueue();
  const nowMs = Date.parse('2026-12-10T10:00:00Z');
  const svc = new PlansService({
    store,
    executors: createServerExecutors({ kube, now: () => nowMs }),
    resolvePolicy: async () => basePolicy(),
    chatIdentities,
    mentionQueue,
    audit: {
      async append(e) {
        if (auditDown && e.event === 'plan.approved') {
          throw new Error('object store / audit sink unavailable');
        }
      },
    },
    now: () => nowMs,
  });
  const assistant = makePrincipal();

  const plan = await svc.record(assistant, {
    actionId: 'aks-rollout-restart',
    params: { namespace: 'tenant-alpha', deployment: 'gateway' },
    why: 'restart with outage test',
  });

  // Audit sink outage -> approval fails closed and plan stays `open` with zero outbox rows!
  auditDown = true;
  const rFail = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-outage',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan.n}`,
    postedAt: nowMs + 1000,
  });
  assert.equal(rFail.ok, false);
  assert.equal(rFail.reason, 'persistence_failed');
  assert.equal((await store.getPlan(plan.id)).state, 'open');
  assert.equal((await store.listPendingOutbox('execute')).length, 0);

  // Restore audit sink -> approval succeeds and writes outbox row.
  auditDown = false;
  const rOk = await svc.handleApproval({
    provider: 'mattermost',
    messageId: 'msg-outage',
    threadRef: 'mattermost:root-1',
    authorProviderUserId: 'mmadmin1111',
    text: `approve plan ${plan.n}`,
    postedAt: nowMs + 1000,
  });
  assert.equal(rOk.ok, true);
  assert.equal((await store.listPendingOutbox('execute')).length, 1);

  // Outbox execution loses response -> plan moves to `unknown`, emits plan.finished row.
  await svc.drainOutbox();
  assert.equal((await store.getPlan(plan.id)).state, 'unknown');
  assert.equal(patchCalls, 1);
  assert.equal(mentionQueue.rows.size, 1);
  const finishedRow = [...mentionQueue.rows.values()][0];
  assert.equal(finishedRow.userId, 'control-api');
  assert.equal(finishedRow.userName, 'plans');
  assert.equal(finishedRow.kind, 'plan.finished');
  assert.equal(finishedRow.caps.source, 'plan');
  assert.equal(finishedRow.caps.executor, 'server');
  assert.equal(finishedRow.caps.planId, plan.id);
  assert.equal(finishedRow.caps.state, 'unknown');

  // Re-running drainOutbox or executePlan NEVER retries an `unknown` plan!
  await svc.drainOutbox();
  const retry = await svc.executePlan(plan.id);
  assert.equal(retry.ok, false);
  assert.equal(patchCalls, 1, 'unknown plan must never be retried automatically');

  // Reconciler inspects live Deployment annotation and resolves `unknown -> done` without re-patching!
  const rec = await svc.reconcileUnknown(plan.id);
  assert.equal(rec.ok, true);
  assert.equal(rec.plan.state, 'done');
  assert.equal(patchCalls, 1);
});
