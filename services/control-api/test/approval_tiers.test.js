import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_TIER_CATALOG,
  APPROVAL_TIERS,
  assertApproverAllowed,
  classifyActionTier,
  classifyDraftPrDispatch,
  DEFAULT_UNKNOWN_TIER,
  evaluateEscalationPolicy,
} from '../src/approval-tiers.js';

test('unknown and malformed actions resolve to T3_VERIFIED', () => {
  assert.equal(DEFAULT_UNKNOWN_TIER, 'T3_VERIFIED');
  assert.deepEqual(APPROVAL_TIERS, ['T0', 'T1', 'T2', 'T3_VERIFIED', 'T3_ATTENDED']);
  for (const input of [
    undefined,
    null,
    [],
    {},
    { actionId: '' },
    { actionId: 'not-a-real-action' },
  ]) {
    const cls = classifyActionTier(input);
    assert.equal(cls.tier, 'T3_VERIFIED');
    assert.equal(cls.humanOnly, true);
    assert.equal(cls.autoEligible, false);
  }
});

test('every catalog entry classifies to its declared tier', () => {
  for (const [actionId, def] of Object.entries(ACTION_TIER_CATALOG)) {
    const cls = classifyActionTier({ actionId });
    assert.equal(cls.tier, def.tier, actionId);
    assert.equal(cls.autoEligible, def.tier === 'T0' || def.tier === 'T1', actionId);
  }
});

test('runner.dispatch.draft_pr is T1 only for a draft PR with no protected path or topology', () => {
  const ok = classifyDraftPrDispatch({ pullRequest: true, draft: true, owns: ['docs/**'] });
  assert.equal(ok.tier, 'T1');
  const prot = classifyDraftPrDispatch({
    pullRequest: true,
    draft: true,
    owns: ['services/control-api/src/auth.js'],
  });
  assert.equal(prot.tier, 'T3_VERIFIED');
  const merge = classifyDraftPrDispatch({ merge: true, owns: ['docs/**'] });
  assert.equal(merge.tier, 'T2');
  const rollout = classifyDraftPrDispatch({ rollout: true, owns: ['docs/**'] });
  assert.equal(rollout.tier, 'T2');
  const decommission = classifyDraftPrDispatch({
    pullRequest: true,
    draft: true,
    owns: ['docs/decommission-notes.md'],
  });
  assert.equal(decommission.tier, 'T3_VERIFIED');
  const brief = classifyDraftPrDispatch({
    pullRequest: true,
    draft: true,
    owns: ['docs/**'],
    brief: 'Decommission the retired spoke after the retention window.',
  });
  assert.equal(brief.tier, 'T3_VERIFIED');
  const malformed = classifyDraftPrDispatch({
    pullRequest: true,
    draft: true,
    owns: ['docs/**'],
    decommission: 'yes',
  });
  assert.equal(malformed.tier, 'T3_VERIFIED');
  const underscored = classifyDraftPrDispatch({
    pullRequest: true,
    draft: true,
    owns: ['docs/decommission_notes.md'],
  });
  assert.equal(underscored.tier, 'T3_VERIFIED');
});

test('T2 and T3 never proceed on Auto mode', () => {
  for (const actionId of [
    'aks-rollout-restart',
    'merge-pr',
    'site-publish',
    'terraform-apply',
    'unknown-op',
  ]) {
    const cls = classifyActionTier({ actionId });
    const decision = evaluateEscalationPolicy({ classification: cls, autoModeEnabled: true });
    assert.equal(decision.allowAuto, false, actionId);
    assert.equal(decision.requiresHumanApproval, true, actionId);
  }
});

test('only a verified human hub-admin session may approve', () => {
  const admin = {
    kind: 'human',
    role: 'hub-admin',
    binding: 'hub',
    email: 'admin@example.com',
    subject: 'admin-sub',
    mfa: true,
  };
  assert.equal(assertApproverAllowed({ tier: 'T2', principal: admin }).ok, true);
  assert.equal(
    assertApproverAllowed({
      tier: 'T2',
      principal: { kind: 'assistant', role: 'hub-admin', binding: 'hub', email: 'bot@example.com' },
    }).ok,
    false,
  );
  assert.equal(assertApproverAllowed({ tier: 'T3_ATTENDED', principal: admin }).ok, false);
});
