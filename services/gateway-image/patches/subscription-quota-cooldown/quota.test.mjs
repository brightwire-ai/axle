// node --test quota.test.mjs  (OPENCLAW_DIST=<patched dist>)
// Checks the patched helpers against a real, patched openclaw dist.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const dist = process.env.OPENCLAW_DIST;
const pick = (re, must) => {
  const f = fs
    .readdirSync(dist)
    .filter((n) => re.test(n))
    .map((n) => path.join(dist, n))
    .filter((p) => fs.readFileSync(p, 'utf8').includes(must));
  assert.equal(f.length, 1, `${re} ${must}`);
  return fs.readFileSync(f[0], 'utf8');
};
const fnSrc = (src, name) => {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, name);
  let depth = 0,
    j = src.indexOf('{', i);
  for (let k = j; k < src.length; k++) {
    if (src[k] === '{') depth++;
    else if (src[k] === '}' && --depth === 0) return src.slice(i, k + 1);
  }
};
const reduction = pick(/^usage-reduction-.*\.mjs$/, 'function axleDisabledUntil');
const usage = pick(/^usage-(?!reduction).*\.mjs$/, 'axlePeekProfileReset');
const helpers = new Function(
  `${fnSrc(reduction, 'axleDisabledUntil')}\nreturn { axleDisabledUntil };`,
)();

test("billing with no reported reset waits only upstream's backoff", () => {
  const now = Date.parse('2026-10-07T14:26:05Z'); // Wed
  assert.equal(helpers.axleDisabledUntil('billing', now, now + 6e5), now + 6e5);
  assert.equal(helpers.axleDisabledUntil('billing', now, now + 6e5, null), now + 6e5);
  assert.doesNotMatch(reduction, /axleNextWeeklyResetMs/, 'the weekly clock fallback is gone');
});
test('a provider-reported reset drives the window, and a past reset re-checks', () => {
  const now = Date.parse('2026-10-19T15:14:00Z');
  const reset = Date.parse('2026-10-19T21:10:00Z'); // 4:10 PM CT, not Sun Oct 25 7:00 PM CT
  assert.equal(
    new Date(helpers.axleDisabledUntil('billing', now, now + 6e5, reset)).toISOString(),
    '2026-10-19T21:10:00.000Z',
  );
  assert.equal(helpers.axleDisabledUntil('billing', now, now + 6e5, now - 1000), now + 6e5);
  assert.match(usage, /axlePeekProfileReset\(profileId, observedAt\)/);
  assert.match(reduction, /axleClampBillingDisabledUntil\(params\.computed/);
  const status = pick(/^models-auth-status-.*\.mjs$/, 'axleEntriesFromUsageMap');
  assert.match(status, /axleEntriesFromUsageMap\(usageByProvider\)/);
  const cache = pick(/^models-auth-status-usage-cache-.*\.mjs$/, 'axleEntriesFromSummary');
  assert.match(cache, /retainLastGoodOnTimeout/);
  assert.match(cache, /snap\.profileId/);
  assert.match(status, /models\.authClearCooldown/);
  assert.match(
    pick(/^provider-usage\.load-.*\.mjs$/, 'axleSnapshot.profileId'),
    /authProfileId: profileId/,
  );
  assert.match(
    pick(/^core-method-policy-.*\.mjs$/, 'models.authClearCooldown'),
    /"models.authClearCooldown"/,
  );
  assert.match(pick(/^models-cli-.*\.mjs$/, 'models.authClearCooldown'), /clear-cooldown/);
  assert.match(
    pick(/^setup-inference-turn-.*\.mjs$/, 'axleClearProfileCooldown'),
    /delete activated\.setup/,
  );
  assert.match(
    pick(/^setup-inference-(?!turn-).*\.mjs$/, 'axleForgetProfileReset'),
    /axleForgetProfileReset\(staged\.authProfileId\)/,
  );
  const login = fs
    .readdirSync(dist)
    .filter((name) => /^provider-auth-persistence-.*\.mjs$/.test(name))
    .map((name) => fs.readFileSync(path.join(dist, name), 'utf8'))
    .find((src) => src.includes('async function persistProviderAuthProfilesAfterLogin'));
  assert.ok(login, 'login persistence');
  assert.match(login, /clears only those profiles' failure state/);
  assert.match(login, /resetFailureState: true/);
});
test('auth_permanent lasts until re-sign-in (30 day cap); others unchanged', () => {
  const now = 1e12;
  assert.equal(helpers.axleDisabledUntil('auth_permanent', now, now + 6e5), now + 30 * 864e5);
  assert.equal(helpers.axleDisabledUntil('rate_limit', now, now + 3e4), now + 3e4);
});
test('invalidated oauth token is auth_permanent', async () => {
  const src = pick(/^message-patterns-.*\.mjs$/, 'axle subscription-quota-cooldown');
  const body = src.slice(
    src.indexOf('const HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS'),
    src.indexOf('const AMBIGUOUS_AUTH_ERROR_PATTERNS'),
  );
  const pats = new Function(`${body}; return HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS;`)();
  const hit = (s) =>
    pats.some((p) => (typeof p === 'string' ? s.toLowerCase().includes(p) : p.test(s)));
  assert.ok(hit('401: Encountered invalidated oauth token for user, failing request'));
  assert.ok(!hit("You've used all the included free usage for model grok-4.7"));
});
test('billing primary probe is off unless AXLE_BILLING_PROBE=1; quota log is info', () => {
  assert.match(
    pick(/^model-fallback-runner-.*\.mjs$/, 'resolveCooldownDecision'),
    /shouldProbe && process\.env\.AXLE_BILLING_PROBE === "1"/,
  );
  assert.match(
    pick(/^sdk-.*\.mjs$/, 'embedded run agent end'),
    /ctx\.log\[axleQuotaFallback \? "info" : "warn"\]\(axleQuotaFallback \? "subscription exhausted → fallback"/,
  );
});
test('quota fallback JSON log is isError false without assistant_error; warn branch stays original', () => {
  const src = pick(/^sdk-.*\.mjs$/, 'axleQuotaFallback');
  const start = src.indexOf(
    'const axleQuotaFallback = failoverReason === "billing" || failoverReason === "rate_limit"',
  );
  assert.ok(start >= 0);
  const call = src.slice(start, src.indexOf('consoleMessage:', start));
  assert.match(
    call,
    /event: axleQuotaFallback \? "subscription_exhausted_fallback" : "embedded_run_agent_end"/,
  );
  assert.match(call, /isError: axleQuotaFallback \? false : true/);
  const tags = call.match(/tags: axleQuotaFallback \? \[([\s\S]*?)\] : \[([\s\S]*?)\]/);
  assert.ok(tags, 'tags ternary');
  assert.match(tags[1], /"lifecycle",\s*"agent_end",\s*"subscription_fallback"/);
  assert.doesNotMatch(tags[1], /assistant_error/);
  assert.doesNotMatch(tags[1], /error_handling/);
  assert.match(tags[2], /"error_handling",\s*"lifecycle",\s*"agent_end",\s*"assistant_error"/);
});
