/**
 * Provider-reported subscription resets.
 * Run: node --test services/gateway-image/patches/subscription-quota-cooldown/reset.test.mjs
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  alignmentPatch,
  applyResetPlans,
  clampBillingDisabledUntil,
  clearProfileCooldown,
  entriesFromSummary,
  entriesFromUsageMap,
  forgetProfileReset,
  normalizeResetMs,
  noteProfileUsage,
  peekProfileReset,
  planResetUpdates,
  reportedResetMs,
  resetNotedResetsForTest,
  resolveUsageProfileId,
} from './axle-subscription-reset.mjs';

const NOW = Date.parse('2026-10-19T15:14:00Z');
const RESET = Date.parse('2026-10-19T21:10:00Z'); // 4:10 PM CT
const SUNDAY = Date.parse('2026-10-26T00:00:00Z'); // Sun Oct 25, 7:00 PM CT

test("an exhausted window's reset is the cooldown, including unix seconds", () => {
  assert.equal(normalizeResetMs(RESET), RESET);
  assert.equal(normalizeResetMs(Math.floor(RESET / 1000)), RESET);
  assert.equal(normalizeResetMs('2026-10-19T21:10:00Z'), RESET);
  const windows = [
    { label: '5h', usedPercent: 40, resetAt: SUNDAY },
    { label: 'Week', usedPercent: 100, resetAt: RESET },
  ];
  assert.equal(reportedResetMs(windows, NOW), RESET);
  assert.equal(
    reportedResetMs([{ used_percent: 100, reset_at: Math.floor(RESET / 1000) }], NOW),
    RESET,
  );
  assert.equal(
    reportedResetMs(
      [
        { usedPercent: 100, resetAt: NOW - 1000 },
        { usedPercent: 100, resetAt: RESET },
      ],
      NOW,
    ),
    RESET,
  );
});

test('a reset that has passed asks for a re-check, and a partial snapshot does not', () => {
  assert.equal(reportedResetMs([{ usedPercent: 100, resetAt: NOW - 1000 }], NOW), 0);
  assert.equal(reportedResetMs([{ usedPercent: 80, resetAt: RESET }], NOW), null);
  assert.equal(reportedResetMs([{ usedPercent: 100 }], NOW), null);
  assert.equal(reportedResetMs([], NOW), null);
  assert.equal(reportedResetMs(undefined, NOW), null);
});

test('Sunday billing shortens to the reported reset and a past reset releases it', () => {
  const sunday = {
    disabledReason: 'billing',
    disabledUntil: SUNDAY,
    cooldownUntil: NOW + 30_000,
    cooldownReason: 'rate_limit',
  };
  assert.deepEqual(alignmentPatch(sunday, RESET, NOW), {
    disabledUntil: RESET,
    disabledReason: 'billing',
  });
  const released = alignmentPatch(sunday, 0, NOW);
  assert.equal(released.disabledUntil, NOW);
  assert.equal(released.cooldownUntil, undefined, 'a token-per-minute cooldown is not moved');
  assert.equal(
    alignmentPatch({ disabledReason: 'billing', disabledUntil: RESET }, RESET, NOW),
    null,
  );
  assert.equal(alignmentPatch(sunday, null, NOW), null);
  const signin = { disabledReason: 'auth_permanent', disabledUntil: NOW + 30 * 864e5 };
  assert.equal(alignmentPatch(signin, RESET, NOW), null);
  const block = {
    blockedReason: 'subscription_limit',
    blockedUntil: SUNDAY,
    disabledReason: 'billing',
    disabledUntil: SUNDAY,
  };
  assert.deepEqual(alignmentPatch(block, RESET, NOW), {
    disabledUntil: RESET,
    disabledReason: 'billing',
    blockedUntil: RESET,
  });
});

test('the only oauth profile of that provider takes the reset; other profiles and a short rate limit do not', () => {
  resetNotedResetsForTest();
  const store = {
    profiles: {
      'xai:default': { provider: 'xai', type: 'oauth' },
      'xai:key': { provider: 'xai', type: 'api_key' },
      'openai:default': { provider: 'openai', type: 'oauth' },
    },
    usageStats: {
      'xai:default': {
        disabledReason: 'billing',
        disabledUntil: SUNDAY,
        cooldownUntil: NOW + 30_000,
        cooldownReason: 'rate_limit',
      },
      'openai:default': { disabledReason: 'billing', disabledUntil: SUNDAY },
    },
  };
  const plans = planResetUpdates(
    store,
    [{ provider: 'xai', windows: [{ usedPercent: 100, resetAt: RESET }] }],
    NOW,
  );
  assert.deepEqual(
    plans.map((plan) => plan.profileId),
    ['xai:default'],
  );
  assert.equal(applyResetPlans(store, plans), true);
  assert.equal(store.usageStats['xai:default'].disabledUntil, RESET);
  assert.equal(store.usageStats['xai:default'].cooldownUntil, NOW + 30_000);
  assert.equal(store.usageStats['openai:default'].disabledUntil, SUNDAY);
  assert.equal(store.usageStats['xai:key'], undefined);
  assert.equal(peekProfileReset('xai:default', NOW), RESET);
  assert.equal(peekProfileReset('openai:default', NOW), null);
});

test("a second xAI account does not inherit the exhausted account's billing window", () => {
  resetNotedResetsForTest();
  const casey = 'xai:casey@brightwire.ai';
  const admin = 'xai:admin@brightwire.ai';
  const store = {
    profiles: {
      [casey]: { provider: 'xai', type: 'oauth', email: 'casey@brightwire.ai' },
      [admin]: { provider: 'xai', type: 'oauth', email: 'admin@brightwire.ai' },
    },
    usageStats: {
      [casey]: { disabledReason: 'billing', disabledUntil: SUNDAY },
    },
  };
  const windows = [{ label: 'Week', usedPercent: 100, resetAt: RESET }];
  const plans = planResetUpdates(store, [{ provider: 'xai', profileId: casey, windows }], NOW);
  assert.deepEqual(
    plans.map((plan) => plan.profileId),
    [casey],
  );
  assert.equal(applyResetPlans(store, plans), true);
  assert.equal(store.usageStats[casey].disabledUntil, RESET);
  assert.equal(store.usageStats[admin], undefined);
  assert.equal(peekProfileReset(casey, NOW), RESET);
  assert.equal(peekProfileReset(admin, NOW), null);
  assert.equal(
    resolveUsageProfileId(store, { provider: 'xai', windows }),
    null,
    'two profiles and no identity updates nobody',
  );
  assert.deepEqual(planResetUpdates(store, [{ provider: 'xai', windows }], NOW), []);
  assert.equal(store.usageStats[admin], undefined);
  const byEmail = planResetUpdates(
    store,
    [{ provider: 'xai', accountEmail: 'admin@brightwire.ai', windows }],
    NOW,
  );
  assert.deepEqual(
    byEmail.map((plan) => plan.profileId),
    [admin],
  );
  assert.equal(applyResetPlans(store, byEmail), true);
  assert.equal(store.usageStats[admin].disabledUntil, RESET);
  assert.equal(store.usageStats[admin].disabledReason, 'billing');
  assert.equal(store.usageStats[casey].disabledUntil, RESET);
});

test('clearing one profile drops its billing window and its noted reset', () => {
  resetNotedResetsForTest();
  noteProfileUsage('xai:admin@brightwire.ai', [{ usedPercent: 100, resetAt: RESET }], NOW);
  const cleared = clearProfileCooldown({
    disabledReason: 'billing',
    disabledUntil: 1792972800000,
    cooldownUntil: NOW + 30_000,
    cooldownReason: 'rate_limit',
    errorCount: 4,
    lastUsedAt: NOW,
  });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.stats.disabledUntil, undefined);
  assert.equal(cleared.stats.disabledReason, undefined);
  assert.equal(cleared.stats.cooldownUntil, undefined);
  assert.equal(cleared.stats.errorCount, 0);
  assert.equal(cleared.stats.lastUsedAt, NOW);
  assert.equal(clearProfileCooldown({ errorCount: 0, lastUsedAt: NOW }).changed, false);
  assert.equal(clearProfileCooldown(undefined).changed, false);
  forgetProfileReset('xai:admin@brightwire.ai');
  assert.equal(peekProfileReset('xai:admin@brightwire.ai', NOW), null);
});

test('a partial snapshot drops the noted reset and releases the stale billing window', () => {
  resetNotedResetsForTest();
  noteProfileUsage('openai:default', [{ label: 'Week', usedPercent: 100, resetAt: RESET }], NOW);
  assert.equal(noteProfileUsage('openai:default', [], NOW), false);
  assert.equal(peekProfileReset('openai:default', NOW), RESET);
  noteProfileUsage('openai:default', [{ label: 'Week', usedPercent: 40, resetAt: SUNDAY }], NOW);
  assert.equal(peekProfileReset('openai:default', NOW), null);
  const store = {
    profiles: { 'openai:default': { provider: 'openai', type: 'token' } },
    usageStats: { 'openai:default': { disabledReason: 'billing', disabledUntil: RESET } },
  };
  const plans = planResetUpdates(
    store,
    [{ provider: 'openai', windows: [{ usedPercent: 40, resetAt: SUNDAY }] }],
    NOW,
  );
  assert.deepEqual(plans, [
    { profileId: 'openai:default', patch: { disabledUntil: NOW, disabledReason: 'billing' } },
  ]);
  assert.equal(applyResetPlans(store, plans), true);
  assert.equal(store.usageStats['openai:default'].disabledUntil, NOW);
  const summary = entriesFromSummary({
    providers: [
      { provider: 'xai', error: 'Timeout', windows: [] },
      { provider: 'openai', windows: [{ usedPercent: 100, resetAt: RESET }] },
    ],
  });
  assert.deepEqual(
    summary.map((row) => row.provider),
    ['openai'],
  );
  assert.equal(summary[0].profileId, undefined);
  const identified = entriesFromSummary({
    providers: [
      {
        provider: 'xai',
        profileId: 'xai:casey@brightwire.ai',
        accountEmail: 'casey@brightwire.ai',
        windows: [{ usedPercent: 100, resetAt: RESET }],
      },
    ],
  });
  assert.equal(identified[0].profileId, 'xai:casey@brightwire.ai');
  assert.equal(identified[0].accountEmail, 'casey@brightwire.ai');
});

// SUNDAY is Monday 00:00 UTC: the pin the removed weekly clock used to write.
const billingStore = (profileId, extra = {}) => ({
  profiles: {
    'xai:casey@brightwire.ai': { provider: 'xai', type: 'oauth', email: 'casey@brightwire.ai' },
    'xai:admin@brightwire.ai': { provider: 'xai', type: 'oauth', email: 'admin@brightwire.ai' },
  },
  usageStats: { [profileId]: { disabledReason: 'billing', disabledUntil: SUNDAY, ...extra } },
});

test('a stored Monday billing pin is released when that profile reads no window at all', () => {
  resetNotedResetsForTest();
  const casey = 'xai:casey@brightwire.ai';
  const store = billingStore(casey, {
    cooldownUntil: NOW + 30_000,
    cooldownReason: 'rate_limit',
    blockedUntil: SUNDAY,
    blockedReason: 'subscription_limit',
  });
  const plans = planResetUpdates(store, [{ provider: 'xai', profileId: casey, windows: [] }], NOW);
  assert.deepEqual(plans, [
    { profileId: casey, patch: { disabledUntil: NOW, disabledReason: 'billing' } },
  ]);
  assert.equal(applyResetPlans(store, plans), true);
  assert.equal(store.usageStats[casey].disabledUntil, NOW);
  assert.equal(store.usageStats[casey].disabledReason, 'billing');
  assert.equal(
    store.usageStats[casey].blockedUntil,
    SUNDAY,
    'a subscription_limit block is not released',
  );
  assert.equal(
    store.usageStats[casey].cooldownUntil,
    NOW + 30_000,
    'a token-per-minute cooldown is not released',
  );
});

test("an empty read for one account leaves the other account's pin alone", () => {
  resetNotedResetsForTest();
  const casey = 'xai:casey@brightwire.ai';
  const admin = 'xai:admin@brightwire.ai';
  const store = billingStore(casey);
  assert.deepEqual(
    planResetUpdates(store, [{ provider: 'xai', profileId: admin, windows: [] }], NOW),
    [],
  );
  assert.equal(store.usageStats[casey].disabledUntil, SUNDAY);
  assert.equal(store.usageStats[admin], undefined);
  assert.deepEqual(
    planResetUpdates(store, [{ provider: 'xai', windows: [] }], NOW),
    [],
    'no resolvable profile plans nothing',
  );
  assert.equal(store.usageStats[casey].disabledUntil, SUNDAY);
});

test('a pin backed by a noted exhausted window is kept', () => {
  resetNotedResetsForTest();
  const casey = 'xai:casey@brightwire.ai';
  noteProfileUsage(casey, [{ label: 'Week', usedPercent: 100, resetAt: RESET }], NOW);
  assert.equal(peekProfileReset(casey, NOW), RESET);
  const store = billingStore(casey);
  assert.deepEqual(
    planResetUpdates(store, [{ provider: 'xai', profileId: casey, windows: [] }], NOW),
    [],
  );
  assert.equal(store.usageStats[casey].disabledUntil, SUNDAY);
});

test("a pin is released when the profile's window is well under the limit", () => {
  resetNotedResetsForTest();
  const casey = 'xai:casey@brightwire.ai';
  const store = billingStore(casey);
  const plans = planResetUpdates(
    store,
    [
      {
        provider: 'xai',
        profileId: casey,
        windows: [{ label: 'Week', usedPercent: 40, resetAt: SUNDAY }],
      },
    ],
    NOW,
  );
  assert.deepEqual(plans, [
    { profileId: casey, patch: { disabledUntil: NOW, disabledReason: 'billing' } },
  ]);
  assert.equal(applyResetPlans(store, plans), true);
  assert.equal(store.usageStats[casey].disabledUntil, NOW);
  const signin = {
    profiles: store.profiles,
    usageStats: { [casey]: { disabledReason: 'auth_permanent', disabledUntil: SUNDAY } },
  };
  assert.deepEqual(
    planResetUpdates(signin, [{ provider: 'xai', profileId: casey, windows: [] }], NOW),
    [],
    'auth_permanent is not released',
  );
  const expired = {
    profiles: store.profiles,
    usageStats: { [casey]: { disabledReason: 'billing', disabledUntil: NOW - 1000 } },
  };
  assert.deepEqual(
    planResetUpdates(expired, [{ provider: 'xai', profileId: casey, windows: [] }], NOW),
    [],
    'an already-expired window is left alone',
  );
});

test('a successful empty read reaches the planner and releases the Monday pin', () => {
  const casey = 'xai:casey@brightwire.ai';
  for (const entriesOf of [
    () => entriesFromUsageMap(new Map([['xai', { profileId: casey, windows: [] }]])),
    () => entriesFromSummary({ providers: [{ provider: 'xai', profileId: casey, windows: [] }] }),
  ]) {
    resetNotedResetsForTest();
    const entries = entriesOf();
    assert.deepEqual(
      entries.map((row) => row.profileId),
      [casey],
      'a successful empty read is not dropped',
    );
    const store = billingStore(casey);
    const plans = planResetUpdates(store, entries, NOW);
    assert.deepEqual(plans, [
      { profileId: casey, patch: { disabledUntil: NOW, disabledReason: 'billing' } },
    ]);
    assert.equal(applyResetPlans(store, plans), true);
    assert.equal(store.usageStats[casey].disabledUntil, NOW);
  }
});

test('an empty read that failed is dropped and leaves the stored pin alone', () => {
  const casey = 'xai:casey@brightwire.ai';
  for (const entriesOf of [
    () =>
      entriesFromUsageMap(new Map([['xai', { profileId: casey, error: 'Timeout', windows: [] }]])),
    () =>
      entriesFromSummary({
        providers: [{ provider: 'xai', profileId: casey, error: 'Timeout', windows: [] }],
      }),
  ]) {
    resetNotedResetsForTest();
    const entries = entriesOf();
    assert.deepEqual(entries, [], 'an error row says nothing about usage');
    const store = billingStore(casey);
    assert.deepEqual(planResetUpdates(store, entries, NOW), []);
    assert.equal(store.usageStats[casey].disabledUntil, SUNDAY);
  }
});

test('a successful empty read with no identity is dropped', () => {
  resetNotedResetsForTest();
  assert.deepEqual(entriesFromUsageMap(new Map([['xai', { windows: [] }]])), []);
  assert.deepEqual(entriesFromSummary({ providers: [{ provider: 'xai', windows: [] }] }), []);
});

test('a wham block pulls a longer billing disable back to that reset', () => {
  assert.equal(
    clampBillingDisabledUntil({ disabledReason: 'billing', disabledUntil: SUNDAY }, RESET),
    RESET,
  );
  assert.equal(
    clampBillingDisabledUntil({ disabledReason: 'billing', disabledUntil: RESET }, SUNDAY),
    RESET,
  );
  assert.equal(
    clampBillingDisabledUntil({ disabledReason: 'auth_permanent', disabledUntil: SUNDAY }, RESET),
    SUNDAY,
  );
  assert.equal(
    clampBillingDisabledUntil({ disabledReason: 'rate_limit', cooldownUntil: NOW + 30_000 }, RESET),
    undefined,
  );
});
