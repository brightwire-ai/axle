// AX13 Merge-permissions matrix endpoint tests (PRD hub-admin-assistant-kit 9.14, 9.15, A21):
// - Matrix computed by the exact same `assertCanMerge` logic as direct merges.
// - A21: every enforced cell matches a direct `assertCanMerge` call on a fixture PR.
// - Stale admin policy is surfaced with `stale: true`.
// - Protected-set paths (security floor + overlay protected_paths) are listed in full.
// - Route guard admits hub-admin human, hub token, and restricted assistant; refuses spoke/poller.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildRouter, requireAssistantRoute, requireHumanRoute } from '../src/app.js';
import {
  applyAssistantMergeProposal,
  computeMergePermissionsMatrix,
  MergePermissionsService,
} from '../src/merge-permissions.js';
import { ASSISTANT_PROTECTED_PATHS } from '../src/plans-contract.js';
import { assertCanMerge } from '../src/repomerge.js';

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'kc-admin-1',
  email: 'admin@example.test',
};

const RESTRICTED_ASSISTANT = {
  kind: 'assistant',
  tier: 'restricted',
  binding: 'hub',
  subject: 'assistant:axle-admin-example',
  scopes: ['assistant:plans-read'],
};

const GREEN_CHECKS = { total: 2, passed: 2, failed: 0, pending: 0 };

function canDirectMerge({
  mergeClass,
  callerKind,
  reviews = [],
  hubAdminMergeWithoutApproval = false,
  hubAgentMergeClasses = [],
}) {
  try {
    assertCanMerge({
      mergeClass,
      reviews,
      checks: GREEN_CHECKS,
      author: 'pr-author',
      reviewerLogins: ['hub-reviewer'],
      humanLogins: ['human-approver'],
      callerKind,
      hubAdminMergeWithoutApproval,
      hubAgentMergeClasses,
    });
    return true;
  } catch {
    return false;
  }
}

test('A21: every enforced cell in GET /api/hub/merge-permissions matches direct assertCanMerge decisions (pilot deployment)', () => {
  for (const hubAdminMergeWithoutApproval of [true, false]) {
    const mergePolicy = {
      hubAdmin: { mergeWithoutApproval: hubAdminMergeWithoutApproval },
      hubAgent: { mergeWhenGreen: [] },
      sha: 'mergeclasses-sha-1234',
      path: 'policies/merge-classes.yaml',
    };
    const adminPolicy = {
      resolvedSha: 'sha256:resolved-policy-1',
      securityFloorVersion: 'v1',
      kit: { version: '1.0.0' },
      stale: false,
      resolved: {
        assistant_merge: {
          class_a: 'plan',
          class_b_own: 'plan',
          class_b_other: 'never',
          core: 'never',
        },
        protected_paths: ['custom/protected/**'],
      },
    };

    const matrix = computeMergePermissionsMatrix({
      mergePolicy,
      adminPolicy,
      now: () => 1_700_000_000_000,
    });

    assert.equal(matrix.resolvedSha, 'sha256:resolved-policy-1');
    assert.equal(matrix.mergeClassesSha, 'mergeclasses-sha-1234');
    assert.equal(matrix.kitVersion, '1.0.0');
    assert.equal(matrix.securityFloorVersion, 'v1');
    assert.equal(matrix.stale, false);
    assert.equal(matrix.columns.length, 5);
    assert.equal(matrix.rows.length, 5);
    for (const p of ASSISTANT_PROTECTED_PATHS) {
      assert.ok(matrix.protectedPaths.includes(p), `missing floor path ${p}`);
    }
    assert.ok(matrix.protectedPaths.includes('custom/protected/**'));

    const rowById = Object.fromEntries(matrix.rows.map((r) => [r.id, r]));

    // 1. Spoke agent: every column never & matches assertCanMerge(callerKind: 'tenant')
    for (const col of ['class_a', 'class_b_own', 'class_b_other', 'core', 'protected_set']) {
      assert.equal(rowById.spoke_agent.cells[col].mode, 'never');
      assert.equal(rowById.spoke_agent.cells[col].enforcement, 'enforced');
    }
    assert.equal(canDirectMerge({ mergeClass: 'a', callerKind: 'tenant' }), false);

    // 2. Hub agent: matches assertCanMerge(callerKind: 'hub-agent')
    assert.equal(
      canDirectMerge({
        mergeClass: 'a',
        callerKind: 'hub-agent',
        reviews: [{ state: 'APPROVED', author: 'hub-reviewer' }],
      }),
      true,
    );
    assert.equal(rowById.hub_agent.cells.class_a.mode, 'approval_required');
    assert.equal(canDirectMerge({ mergeClass: 'b', callerKind: 'hub-agent' }), false);
    assert.equal(rowById.hub_agent.cells.class_b_own.mode, 'never');
    assert.equal(rowById.hub_agent.cells.class_b_other.mode, 'never');
    assert.equal(canDirectMerge({ mergeClass: 'core', callerKind: 'hub-agent' }), false);
    assert.equal(rowById.hub_agent.cells.core.mode, 'never');
    assert.equal(rowById.hub_agent.cells.protected_set.mode, 'never');
    assert.equal(rowById.hub_agent.cells.protected_set.locked, true);

    // 3. Hub admin assistant (unattended): enforced plan/never with floor locked on core & protected_set
    assert.equal(rowById.assistant_unattended.cells.class_a.mode, 'plan');
    assert.equal(rowById.assistant_unattended.cells.class_b_own.mode, 'plan');
    assert.equal(rowById.assistant_unattended.cells.class_b_other.mode, 'never');
    assert.equal(rowById.assistant_unattended.cells.core.mode, 'never');
    assert.equal(rowById.assistant_unattended.cells.core.locked, true);
    assert.equal(rowById.assistant_unattended.cells.protected_set.mode, 'never');
    assert.equal(rowById.assistant_unattended.cells.protected_set.locked, true);
    assert.equal(rowById.assistant_unattended.cells.class_a.enforcement, 'enforced');

    // 4. Hub admin assistant (attended): every cell explicitly marked guidance (human sign-in)
    for (const col of ['class_a', 'class_b_own', 'class_b_other', 'core', 'protected_set']) {
      assert.equal(rowById.assistant_attended.cells[col].enforcement, 'guidance');
    }

    // 5. Hub admin human: matches direct assertCanMerge(callerKind: 'human') with zero reviews
    const humanNoReviewA = canDirectMerge({
      mergeClass: 'a',
      callerKind: 'human',
      hubAdminMergeWithoutApproval,
    });
    const humanNoReviewCore = canDirectMerge({
      mergeClass: 'core',
      callerKind: 'human',
      hubAdminMergeWithoutApproval,
    });
    assert.equal(
      rowById.hub_admin_human.cells.class_a.mode === 'green_only',
      humanNoReviewA,
      `human class_a cell must match assertCanMerge (mergeWithoutApproval=${hubAdminMergeWithoutApproval})`,
    );
    assert.equal(
      rowById.hub_admin_human.cells.core.mode === 'green_only',
      humanNoReviewCore,
      `human core cell must match assertCanMerge (mergeWithoutApproval=${hubAdminMergeWithoutApproval})`,
    );
  }
});

test('AX13: GET /api/hub/merge-permissions surfaces stale policy and enforces hub-admin route guards', async () => {
  const svc = new MergePermissionsService({
    loadMergePolicy: async () => ({
      hubAdmin: { mergeWithoutApproval: true },
      hubAgent: { mergeWhenGreen: ['b'] },
      sha: 'mc-sha-2',
    }),
    loadAdminPolicy: async () => ({
      resolvedSha: 'sha256:stale-policy',
      securityFloorVersion: 'v1',
      kit: { version: '1.1.0' },
      stale: true,
      resolved: {
        assistant_merge: {
          class_a: 'plan',
          class_b_own: 'never',
          class_b_other: 'never',
          core: 'never',
        },
      },
    }),
  });

  const router = buildRouter({ mergePermissions: svc });
  const hit = router.match('GET', '/api/hub/merge-permissions');
  assert.ok(hit?.route, 'GET /api/hub/merge-permissions must be registered');
  const out = await hit.route.handlers[0]({
    principal: HUB_ADMIN,
    params: {},
    query: new URLSearchParams(),
  });
  assert.equal(out.stale, true);
  assert.equal(out.resolvedSha, 'sha256:stale-policy');
  const hubAgentRow = out.rows.find((r) => r.id === 'hub_agent');
  assert.equal(hubAgentRow.cells.class_b_own.mode, 'green_only');
  assert.equal(hubAgentRow.cells.core.mode, 'never');

  // Route guards
  assert.doesNotThrow(() => requireHumanRoute(HUB_ADMIN, 'GET', '/api/hub/merge-permissions'));
  assert.throws(
    () =>
      requireHumanRoute(
        { kind: 'human', role: 'spoke-admin', binding: 'tenant:example' },
        'GET',
        '/api/hub/merge-permissions',
      ),
    /human principal not accepted/,
  );
  assert.doesNotThrow(() =>
    requireAssistantRoute(RESTRICTED_ASSISTANT, 'GET', '/api/hub/merge-permissions'),
  );
  assert.throws(
    () =>
      requireAssistantRoute(
        { kind: 'assistant', tier: 'poller', binding: 'hub' },
        'GET',
        '/api/hub/merge-permissions',
      ),
    /assistant poller principal not accepted/,
  );
});

test('AX13 v2 (PRD 9.15): POST /api/hub/merge-permissions/propose-pr opens draft fleet PR, preserves comments, locks floor cells, and is human-only', async () => {
  const sampleYaml = `# Hub admin policy overlay (keep this comment)
schema: hub-admin-policy.v1
hub:
  slug: example-hub
  chat_provider: mattermost
identity:
  assistant_principal: assistant@example.com
  hub_admin_principal: admin@example.com
handles:
  hub_admin: hub-admin
  assistant: hub-admin-assistant
channels:
  ops: hub-ops
  gates: hub-gates
hours:
  timezone: America/Chicago
  day_start: "09:00"
  hub_hours: "07:00-19:00"
  weekdays_only: true
merge:
  class_a: auto_when_green
  class_b: ask
  core: ask
  superseded_prs: ask
checks:
  ask_before_read_only: false
escalation:
  ask_only_for: [cost_over_usd]
  cost_over_usd: 50
  decision_default_after: 24h
decision_mention:
  prefix: "Decision needed:"
assistant_merge:
  class_a: never
  class_b: never
  core: never
`;

  // 1. Pure YAML editor preserves comments and refuses locked floor cells or invalid modes
  const edited = applyAssistantMergeProposal(sampleYaml, {
    class_a: 'plan',
    class_b: 'plan_own',
    requester: 'admin@example.test',
  });
  assert.ok(edited.yaml.includes('# Hub admin policy overlay (keep this comment)'));
  assert.equal(edited.after.class_a, 'plan');
  assert.equal(edited.after.class_b, 'plan_own');
  assert.equal(edited.before.class_a, 'never');

  assert.throws(
    () => applyAssistantMergeProposal(sampleYaml, { core: 'plan' }),
    /locked|security floor/i,
  );
  assert.throws(
    () => applyAssistantMergeProposal(sampleYaml, { protected_set: 'plan' }),
    /locked|security floor/i,
  );
  assert.throws(
    () => applyAssistantMergeProposal(sampleYaml, { protected_paths: [] }),
    /locked|security floor/i,
  );
  assert.throws(
    () => applyAssistantMergeProposal(sampleYaml, { class_a: 'always' }),
    /must be one of/i,
  );
  assert.throws(
    () => applyAssistantMergeProposal(sampleYaml, { class_b: 'auto_when_green' }),
    /must be one of/i,
  );

  // 2. Service opens a DRAFT PR on policies/hub-admin.yaml only, audits, and refuses non-human callers
  const openedPrs = [];
  const audits = [];
  const svc = new MergePermissionsService({
    loadAdminPolicy: async () => ({
      resolvedSha: 'sha256:resolved-v2',
      stale: false,
      path: 'policies/hub-admin.yaml',
      resolved: {
        assistant_merge: {
          class_a: 'never',
          class_b: 'never',
          core: 'never',
        },
      },
    }),
    github: {
      getFile: async () => ({ text: sampleYaml, sha: 'file-sha-1' }),
      openPullRequest: async (args) => {
        openedPrs.push(args);
        return {
          number: 101,
          url: 'https://github.com/example-org/example-fleet/pull/101',
          branch: args.branch,
          sha: 'commit-sha-1',
          reused: false,
        };
      },
    },
    fleetRepo: 'example-org/example-fleet',
    audit: { append: async (ev) => audits.push(ev) },
    hubSlug: 'example-hub',
    now: () => 1_700_000_000_000,
  });

  // Assistants, hub tokens, and spoke admins MUST be refused (403)
  await assert.rejects(
    () => svc.proposePolicyPr(RESTRICTED_ASSISTANT, { class_a: 'plan' }),
    /human hub-admin/i,
  );
  await assert.rejects(
    () => svc.proposePolicyPr({ kind: 'hub', role: 'hub-token' }, { class_a: 'plan' }),
    /human hub-admin/i,
  );
  assert.throws(
    () =>
      requireAssistantRoute(RESTRICTED_ASSISTANT, 'POST', '/api/hub/merge-permissions/propose-pr'),
    /not accepted/,
  );
  assert.doesNotThrow(() =>
    requireHumanRoute(HUB_ADMIN, 'POST', '/api/hub/merge-permissions/propose-pr'),
  );

  // Human hub-admin succeeds via router -> opens DRAFT PR on policies/hub-admin.yaml only
  const router = buildRouter({ mergePermissions: svc });
  const hit = router.match('POST', '/api/hub/merge-permissions/propose-pr');
  assert.ok(hit?.route, 'POST /api/hub/merge-permissions/propose-pr must be registered');
  const res = await hit.route.handlers[0]({
    principal: HUB_ADMIN,
    body: {
      class_a: 'plan',
      class_b: 'plan_own',
      reason: 'Enable plan-based assistant merges for class A and own class B',
    },
  });
  assert.equal(res.pr.number, 101);
  assert.equal(res.pr.draft, true);
  assert.equal(res.pending.class_a, 'plan');
  assert.equal(res.pending.class_b, 'plan_own');
  assert.equal(openedPrs.length, 1);
  assert.equal(openedPrs[0].draft, true);
  assert.equal(openedPrs[0].repo, 'example-org/example-fleet');
  assert.equal(openedPrs[0].base, 'main');
  assert.deepEqual(Object.keys(openedPrs[0].files), ['policies/hub-admin.yaml']);
  assert.ok(openedPrs[0].body.includes('admin@example.test'));
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'merge_permissions.pr_opened');
});
