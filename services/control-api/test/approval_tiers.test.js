import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APPROVAL_TIERS,
  AUTO_MODE_GUARDRAILS,
  assertApproverAllowed,
  classifyActionTier,
  DEFAULT_UNKNOWN_TIER,
  evaluateEscalationPolicy,
  maxTier,
  PROTECTED_CATEGORIES,
  uiRiskTier,
} from '../src/approval-tiers.js';
import {
  AssistantSettings,
  MemoryAssistantSettingsStore,
  NeedsAdminCoordinator,
} from '../src/assistant-settings.js';
import { classifySupportGap } from '../src/support-gap.js';
import {
  classifyCardDecisionRouting,
  classifyDecisionRouting,
  isNeedsAdminListName,
} from '../src/ticket-routing.js';

test('approval-tiers: unknown, empty, and malformed inputs fail closed to T3_VERIFIED (human-only)', () => {
  assert.equal(DEFAULT_UNKNOWN_TIER, 'T3_VERIFIED');
  assert.deepEqual(APPROVAL_TIERS, ['T0', 'T1', 'T2', 'T3_VERIFIED', 'T3_ATTENDED']);

  for (const input of [
    undefined,
    null,
    'not-an-object',
    [],
    {},
    { actionId: '' },
    { actionId: 'brand-new-unclassified-op' },
    { kind: 'mystery-request-kind' },
  ]) {
    const cls = classifyActionTier(input);
    assert.equal(
      cls.tier,
      'T3_VERIFIED',
      `input ${JSON.stringify(input)} must default to T3_VERIFIED`,
    );
    assert.equal(cls.riskTier, 'human-only');
    assert.equal(cls.humanOnly, true);
    assert.equal(cls.autoEligible, false);
    assert.equal(cls.gated, true);
    assert.equal(cls.requiresConfirmationStep, true);
  }
});

test('approval-tiers: classifies T0, T1, T2, T3_VERIFIED, and T3_ATTENDED with locked uiRiskTier mapping', () => {
  const t0 = classifyActionTier({ actionId: 'diagnostics:read' });
  assert.equal(t0.tier, 'T0');
  assert.equal(t0.riskTier, 'low');
  assert.equal(t0.autoEligible, true);

  const t1 = classifyActionTier({ actionId: 'argocd-hard-refresh' });
  assert.equal(t1.tier, 'T1');
  assert.equal(t1.riskTier, 'low');
  assert.equal(t1.autoEligible, true);

  const supportT1 = classifyActionTier({ kind: 'support' });
  assert.equal(supportT1.tier, 'T1');
  assert.equal(supportT1.riskTier, 'low');

  const t2 = classifyActionTier({ actionId: 'aks-rollout-restart' });
  assert.equal(t2.tier, 'T2');
  assert.equal(t2.riskTier, 'medium');
  assert.equal(t2.autoEligible, false);
  assert.equal(t2.gated, true);
  assert.equal(t2.requiresConfirmationStep, false);

  const t3Cloud = classifyActionTier({ actionId: 'cloud-power-pause' });
  assert.equal(t3Cloud.tier, 'T3_VERIFIED');
  assert.equal(t3Cloud.riskTier, 'high');
  assert.equal(t3Cloud.requiresConfirmationStep, true);
  assert.equal(t3Cloud.autoEligible, false);

  const t3HumanOnly = classifyActionTier({ kind: 'site-publish' });
  assert.equal(t3HumanOnly.tier, 'T3_VERIFIED');
  assert.equal(t3HumanOnly.riskTier, 'human-only');
  assert.equal(t3HumanOnly.humanOnly, true);

  const t3Attended = classifyActionTier({ actionId: 'terraform-apply' });
  assert.equal(t3Attended.tier, 'T3_ATTENDED');
  assert.equal(t3Attended.riskTier, 'human-only');
  assert.equal(t3Attended.attendedOnly, true);

  assert.equal(uiRiskTier('T0'), 'low');
  assert.equal(uiRiskTier('T1'), 'low');
  assert.equal(uiRiskTier('T2'), 'medium');
  assert.equal(uiRiskTier('T3_VERIFIED'), 'high');
  assert.equal(uiRiskTier('T3_VERIFIED', { humanOnly: true }), 'human-only');
  assert.equal(uiRiskTier('T3_ATTENDED'), 'human-only');
  assert.equal(uiRiskTier('bogus-tier'), 'human-only');
});

test('approval-tiers: highest tier wins and policy overlays can tighten but never downgrade', () => {
  assert.equal(maxTier('T0', 'T1'), 'T1');
  assert.equal(maxTier('T1', 'T2', 'T0'), 'T2');
  assert.equal(maxTier('T2', 'T3_VERIFIED'), 'T3_VERIFIED');
  assert.equal(maxTier('T3_VERIFIED', 'T3_ATTENDED'), 'T3_ATTENDED');
  assert.equal(maxTier('T0', 'unknown-tier'), 'T3_VERIFIED');

  // merge-pr is T2 normally, but touching a security-floor protected path (including rename!) upgrades to T3_VERIFIED.
  const regularMerge = classifyActionTier({
    actionId: 'merge-pr',
    files: [{ filename: 'docs/guide.md' }],
  });
  assert.equal(regularMerge.tier, 'T2');

  const protectedMerge = classifyActionTier({
    actionId: 'merge-pr',
    files: [{ filename: 'docs/renamed.md', previous_filename: 'policies/hub-admin.yaml' }],
  });
  assert.equal(protectedMerge.tier, 'T3_VERIFIED');
  assert.equal(protectedMerge.riskTier, 'human-only');
  assert.deepEqual(protectedMerge.protectedPaths, ['policies/hub-admin.yaml']);

  // Policy overlay attempting to set minTier: 'T0' CANNOT downgrade T2 or T3_VERIFIED!
  const cannotDowngrade = classifyActionTier({
    actionId: 'cloud-power-pause',
    policy: { minTier: 'T0' },
  });
  assert.equal(cannotDowngrade.tier, 'T3_VERIFIED');

  // Policy overlay CAN tighten spend threshold to T3_VERIFIED
  const overSpend = classifyActionTier({
    kind: 'budget',
    request: { id: 'req-b1', slug: 'alpha', kind: 'budget', payload: { monthlyUsd: 500 } },
    policy: { escalation: { cost_over_usd: 100 } },
  });
  assert.equal(overSpend.tier, 'T3_VERIFIED');
  assert.equal(overSpend.riskTier, 'human-only');
});

test('approval-tiers: Auto Mode ON (#95) unlocks ONLY T1 routine handling and never weakens T2/T3/protected/hard-limit/excluded/unknown', () => {
  const routineSupport = classifyActionTier({
    kind: 'support',
    request: { id: 'req-1', slug: 'alpha', kind: 'support', summary: 'Check pod logs' },
    gap: classifySupportGap({ kind: 'support', summary: 'Check pod logs', payload: {} }),
  });
  assert.equal(routineSupport.tier, 'T1');

  const evalOff = evaluateEscalationPolicy({
    classification: routineSupport,
    autoModeEnabled: false,
  });
  assert.equal(evalOff.allowAuto, false);
  assert.equal(evalOff.mode, 'escalate');

  const evalOn = evaluateEscalationPolicy({
    classification: routineSupport,
    autoModeEnabled: true,
  });
  assert.equal(evalOn.allowAuto, true);
  assert.equal(evalOn.mode, 'autonomous');

  // T2, T3_VERIFIED, T3_ATTENDED, protected, hard-limit, excluded, unknown remain blocked even with Auto Mode ON
  const blockedCases = [
    classifyActionTier({ actionId: 'aks-rollout-restart' }),
    classifyActionTier({ actionId: 'cloud-power-pause' }),
    classifyActionTier({ actionId: 'terraform-apply' }),
    classifyActionTier({ kind: 'site-publish' }),
    classifyActionTier({ kind: 'secret-rotate' }),
    classifyActionTier({ kind: 'image-pin' }),
    classifyActionTier({ kind: 'policy' }),
    classifyActionTier({ kind: 'budget' }),
    classifyActionTier({
      kind: 'support',
      request: {
        id: 'req-2',
        slug: 'alpha',
        kind: 'support',
        summary: 'Please rotate the API secret',
      },
      gap: classifySupportGap({
        kind: 'support',
        summary: 'Please rotate the API secret',
        payload: {},
      }),
    }),
    classifyActionTier({
      kind: 'support',
      request: { id: 'req-ex', slug: 'vip', kind: 'support' },
      excludeSlugs: ['vip'],
    }),
    classifyActionTier({
      kind: 'support',
      card: { id: 'c1', labels: [{ name: 'human-only' }], state: {} },
    }),
    classifyActionTier({ actionId: 'unlisted-action' }),
  ];

  for (const cls of blockedCases) {
    const decision = evaluateEscalationPolicy({ classification: cls, autoModeEnabled: true });
    assert.equal(
      decision.allowAuto,
      false,
      `Auto Mode ON must NOT allow ${cls.tier}/${cls.reason}`,
    );
    assert.equal(decision.requiresHumanApproval, true);
  }
});

test('assertApproverAllowed: admits only hub-realm human hub-admin with MFA and not in assistantAccounts', () => {
  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.test',
    subject: 'sub-admin-1',
    client: 'hub-pulse',
  };
  assert.equal(
    assertApproverAllowed({ tier: 'T2', principal: hubAdmin, surface: 'pulse-chat' }).ok,
    true,
  );
  assert.equal(
    assertApproverAllowed({ tier: 'T3_VERIFIED', principal: hubAdmin, surface: 'pulse-chat' }).ok,
    true,
  );

  // T3_ATTENDED is ALWAYS refused in-hub even for hub-admin
  const attendedRes = assertApproverAllowed({
    tier: 'T3_ATTENDED',
    principal: hubAdmin,
    surface: 'pulse-chat',
  });
  assert.equal(attendedRes.ok, false);
  assert.equal(attendedRes.code, 'attended_only');

  // Non-human, non-admin, spoke, MFA-missing, and assistantAccounts are all refused
  const refusedPrincipals = [
    { kind: 'assistant', tier: 'poller', clientId: 'poller' },
    { kind: 'assistant', tier: 'restricted', clientId: 'restricted', jti: 'j1' },
    { kind: 'service-account', clientId: 'svc-1' },
    { kind: 'hub-agent', persona: 'sonya-support' },
    { kind: 'tenant', slug: 'alpha' },
    { kind: 'observer', tokenId: 'obs-1' },
    {
      kind: 'human',
      role: 'spoke-admin',
      binding: 'tenant',
      slug: 'alpha',
      email: 'spoke@example.test',
    },
    { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'admin@example.test', mfa: false },
    { kind: 'human', role: 'hub-admin', binding: 'hub', email: 'assistant@example.test' },
  ];
  for (const principal of refusedPrincipals) {
    const res = assertApproverAllowed({
      tier: 'T2',
      principal,
      assistantAccounts: ['human:assistant@example.test'],
      surface: 'pulse-chat',
    });
    assert.equal(res.ok, false, `principal ${JSON.stringify(principal)} must be refused`);
    assert.equal(res.status, 403);
  }
});

test('ticket-routing and assistant-settings: Admin Review alias, surface audit, guardrails, and cardId deduplication', async () => {
  assert.equal(isNeedsAdminListName('Admin Review'), true);
  assert.equal(isNeedsAdminListName('Needs Admin'), true);
  assert.equal(isNeedsAdminListName('Needs Human'), true);
  assert.equal(isNeedsAdminListName('Human Review'), true);
  assert.equal(isNeedsAdminListName('In Progress'), false);

  const routed = classifyDecisionRouting({
    id: 'r1',
    slug: 'alpha',
    kind: 'support',
    summary: 'Help',
  });
  assert.equal(routed.target, 'assistant');
  assert.equal(routed.tier, 'T1');
  assert.equal(routed.riskTier, 'low');

  const cardGated = classifyCardDecisionRouting({
    id: 'c1',
    name: 'Routine card',
    labels: ['protected'],
    state: {},
  });
  assert.equal(cardGated.target, 'human');
  assert.equal(cardGated.tier, 'T3_VERIFIED');
  assert.equal(cardGated.riskTier, 'human-only');

  const audits = [];
  const settings = new AssistantSettings({
    store: new MemoryAssistantSettingsStore(),
    audit: {
      async append(e) {
        audits.push(e);
      },
    },
    deploymentId: 'hub',
  });
  const hubAdmin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.test',
    subject: 'sub-1',
  };

  const initial = await settings.get(hubAdmin);
  assert.deepEqual(initial.behavior.protectedCategories, [...PROTECTED_CATEGORIES]);
  assert.equal(initial.behavior.guardrails.length, AUTO_MODE_GUARDRAILS.length);

  await assert.rejects(
    settings.update(hubAdmin, { needsAdminAutoMode: true, surface: 'invalid-surface' }),
    (err) => err.status === 400,
  );

  const updated = await settings.update(hubAdmin, {
    needsAdminAutoMode: true,
    surface: 'pulse-support',
  });
  assert.equal(updated.needsAdminAutoMode, true);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].event, 'assistant.settings.updated');
  assert.equal(audits[0].data.surface, 'pulse-support');

  // handleBoardCards deduplicates duplicate cardIds in mixed boards
  const coord = new NeedsAdminCoordinator({
    assistantSettings: settings,
    audit: { async append() {} },
    deploymentId: 'hub',
  });
  const results = await coord.handleBoardCards({
    slug: 'hub',
    boardId: 'b1',
    summary: {
      lists: [
        { id: 'l1', name: 'Admin Review' },
        { id: 'l2', name: 'Human Review' },
      ],
      cards: [
        { id: 'dup-card-1', listId: 'l1', name: 'Card A', labels: ['human-only'] },
        { id: 'dup-card-1', listId: 'l2', name: 'Card A copy', labels: ['human-only'] },
      ],
    },
  });
  assert.equal(results.length, 1, 'duplicate cardId must be processed exactly once');
});
