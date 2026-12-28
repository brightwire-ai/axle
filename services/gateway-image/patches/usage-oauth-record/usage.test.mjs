// node --test usage.test.mjs
// Pure recorders. No OpenClaw dist, no credentials, no logging.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentIdOf,
  applyFallback,
  applyTurn,
  axleOauthTurn,
  axleProjectProfile,
  noteQuotaText,
  peekQuota,
  projectUsage,
  QUOTA_WARN_PERCENT,
  quotaFromCodexHeaders,
  quotaFromWhamUsage,
  quotaFromXaiText,
  resetNotedQuota,
  tokenCounts,
} from './axle-oauth-usage.mjs';

test('token counts accept OpenAI, Codex, and OpenClaw field names and skip a body with none', () => {
  assert.deepEqual(tokenCounts({ prompt_tokens: 3, completion_tokens: 1 }), {
    prompt: 3,
    completion: 1,
    total: 4,
  });
  assert.deepEqual(tokenCounts({ input_tokens: 2, output_tokens: 5, total_tokens: 9 }), {
    prompt: 2,
    completion: 5,
    total: 9,
  });
  assert.deepEqual(tokenCounts({ input: 4, output: 6 }), { prompt: 4, completion: 6, total: 10 });
  assert.equal(tokenCounts({}), null);
  assert.equal(tokenCounts(null), null);
  assert.equal(axleOauthTurn('not an id', { input: 1, output: 1 }).agentId, 'unattributed');
  assert.equal(axleOauthTurn('main', {}), null);
  assert.equal(agentIdOf('Main'), null);
});

test('a successful turn accumulates per agent inside the lock-shaped stats and caps the agent list', () => {
  let axle = applyTurn(null, axleOauthTurn('main', { input: 10, output: 2 }));
  axle = applyTurn(axle, axleOauthTurn('main', { prompt_tokens: 1, completion_tokens: 1 }));
  axle = applyTurn(axle, axleOauthTurn('research', { input: 4, output: 4 }));
  assert.equal(axle.tokensByAgent.main.total, 14);
  assert.equal(axle.tokensByAgent.research.prompt, 4);
  assert.equal(axle.fallbacks, 0);
  const projected = projectUsage({ axle, errorCount: 0, access: 'must-not-leak' });
  assert.deepEqual(projected.tokensByAgent, [
    { agentId: 'main', prompt: 11, completion: 3, total: 14 },
    { agentId: 'research', prompt: 4, completion: 4, total: 8 },
  ]);
  assert.equal(JSON.stringify(projected).includes('must-not-leak'), false);
});

test("billing and rate_limit each add one fallback; other reasons are the caller's job", () => {
  const once = applyFallback(null);
  const twice = applyFallback(once);
  assert.equal(twice.fallbacks, 2);
  assert.equal(projectUsage({ axle: twice }).fallbacks, 2);
});

test('Codex headers and the wham usage body become used-percent windows', () => {
  const headers = new Headers({
    'x-codex-primary-used-percent': '81.5',
    'x-codex-primary-window-minutes': '300',
    'x-codex-primary-reset-at': '1700000000',
    'x-codex-secondary-used-percent': '12',
    'x-codex-secondary-reset-at': '1700003600',
    'x-codex-credits-balance': '40',
  });
  const fromHeaders = quotaFromCodexHeaders(headers);
  assert.equal(fromHeaders.windows[0].usedPercent, 81.5);
  assert.equal(fromHeaders.windows[0].resetAt, 1700000000 * 1000);
  assert.equal(fromHeaders.windows[0].windowMinutes, 300);
  assert.equal(fromHeaders.windows[1].label, 'secondary');
  assert.equal(JSON.stringify(fromHeaders).includes('credits'), false);

  const fromBody = quotaFromWhamUsage({
    plan_type: 'plus',
    rate_limit: {
      primary_window: { used_percent: 40, reset_at: 1700000000, limit_window_seconds: 18000 },
      secondary_window: { used_percent: 90, reset_at: 1700600000, limit_window_seconds: 604800 },
    },
    credits: { balance: 12 },
  });
  assert.equal(fromBody.plan, 'plus');
  assert.deepEqual(
    fromBody.windows.map((w) => w.label),
    ['5h', 'Week'],
  );
  assert.equal(fromBody.windows[1].usedPercent, 90);
  assert.equal(JSON.stringify(fromBody).includes('balance'), false);
  assert.equal(quotaFromWhamUsage({ rate_limit: {} }), null);
});

test('xAI text yields a percent only from tokens (actual/limit); a 402 phrase is not 100%', () => {
  const live =
    "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000.";
  const q = quotaFromXaiText(live);
  assert.equal(q.windows[0].label, '24h');
  assert.equal(q.windows[0].usedPercent, 100);
  assert.equal(q.exhausted, true);
  assert.equal(q.windows[0].resetAt, undefined);
  const partial = quotaFromXaiText('tokens (actual/limit): 100/400 over a rolling 24-hour window');
  assert.equal(partial.windows[0].usedPercent, 25);
  assert.equal(partial.exhausted, false);
  const bare = quotaFromXaiText('usage balance exhausted');
  assert.deepEqual(bare, { exhausted: true, windows: [] });
  assert.equal(quotaFromXaiText('x-ratelimit-remaining-tokens: 10'), null);
  assert.equal(QUOTA_WARN_PERCENT, 80);
});

test('noted xAI quota merges onto the profile at read time and does not invent a reset', () => {
  resetNotedQuota();
  assert.equal(noteQuotaText('xai', 'tokens (actual/limit): 320/400. rolling 24-hour'), true);
  assert.equal(noteQuotaText('openai', 'tokens (actual/limit): 1/2'), false);
  const projected = axleProjectProfile(
    { axle: { fallbacks: 3, tokensByAgent: { main: { prompt: 1, completion: 1, total: 2 } } } },
    'xai',
  );
  assert.equal(projected.usageRecord.fallbacks, 3);
  assert.equal(projected.usageRecord.windows[0].usedPercent, 80);
  assert.equal(projected.usageRecord.windows[0].resetAt, undefined);
  assert.equal(peekQuota('xai').windows[0].label, '24h');
  assert.deepEqual(axleProjectProfile(null, 'openai'), {});
  resetNotedQuota();
});

test('the higher used percent wins when two observations share a label', () => {
  const first = applyTurn(null, {
    agentId: 'main',
    prompt: 1,
    completion: 0,
    total: 1,
    quota: { windows: [{ label: '5h', usedPercent: 10 }] },
  });
  const second = applyTurn(first, {
    agentId: 'main',
    prompt: 1,
    completion: 0,
    total: 1,
    quota: { windows: [{ label: '5h', usedPercent: 70, resetAt: 99 }] },
  });
  assert.equal(second.quota.windows[0].usedPercent, 70);
  assert.equal(second.quota.windows[0].resetAt, 99);
  assert.equal(second.tokensByAgent.main.total, 2);
});
