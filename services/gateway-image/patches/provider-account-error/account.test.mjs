/**
 * A stubbed provider 412 is an account problem that names the provider, not a
 * schema / format error, and never puts the shared `litellm` auth profile or
 * inline API key into billing cooldown (so `litellm/default` stays routable).
 * Run: node --test services/gateway-image/patches/provider-account-error/account.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const PATCH = path.resolve(import.meta.dirname, 'patch.py');

const RULES = `function toReasonClassification(reason) {
	return { kind: "reason", reason };
}
function classifyFailoverClassificationFromHttpStatus(status) {
	if (status === 400 || status === 422) {
		return toReasonClassification("format");
	}
	return null;
}
export { classifyFailoverClassificationFromHttpStatus, toReasonClassification };
`;

const PATTERNS = `const ERROR_PATTERNS = {
	billing: [
		/(?:monthly\\s+)?spend(?:ing)?\\s+limit/i,
		"credit balance"
	]
};
export { ERROR_PATTERNS };
`;

const HELPERS = `function formatProviderRefusalText() {
	return "";
}
function renderModelLoadFailureCopy() {
	return "";
}
const REPEATED_TOOL_ERROR_MESSAGE = "repeated";
function formatAssistantErrorText(msg, opts, facts) {
	const raw = (msg.errorMessage ?? "").trim();
	if (msg.stopReason !== "error" && !raw) return;
	const providerRefusalText = formatProviderRefusalText(msg);
	if (providerRefusalText) return providerRefusalText;
	return raw;
}
function formatUserFacingAssistantErrorText(msg, opts) {
	if (msg.errorCode === "openclaw_repeated_tool_error") return REPEATED_TOOL_ERROR_MESSAGE;
	const modelLoadCopy = renderModelLoadFailureCopy(msg);
	if (modelLoadCopy) return modelLoadCopy;
	return formatAssistantErrorText(msg, opts);
}
export { formatAssistantErrorText, formatUserFacingAssistantErrorText };
`;

const USAGE = `function normalizeProviderId(provider) {
	return String(provider ?? "").trim().toLowerCase();
}
function isAuthCooldownBypassedForProvider() {
	return false;
}
function resolveInlineProviderApiKeyUsageId(provider) {
	return \`inline-api-key:\${normalizeProviderId(provider)}\`;
}
async function persistInlineAuthFailure(_agentDir, input) {
	const nextStats = input.reason === "billing" || input.reason === "auth_permanent"
		? { disabledReason: input.reason, disabledUntil: Date.now() + 60_000 }
		: { cooldownReason: input.reason, cooldownUntil: Date.now() + 60_000 };
	return { store: { usageStats: { [resolveInlineProviderApiKeyUsageId(input.provider)]: nextStats } }, previousStats: void 0, nextStats, now: Date.now() };
}
function applyScopedAuthReadThrough(store) {
	return store;
}
function logAuthProfileFailureStateChange() {}
function logDroppedAuthProfileBookkeeping() {}
async function markAuthProfileFailure(params) {
	const { store, profileId, reason, agentDir, runId, modelId } = params;
	const profile = structuredClone(store.profiles[profileId]);
	if (!profile || profile.setup?.replacement || isAuthCooldownBypassedForProvider(profile.provider, reason)) return;
	store.usageStats ??= {};
	store.usageStats[profileId] = reason === "billing" || reason === "auth_permanent"
		? { disabledReason: reason, disabledUntil: Date.now() + 60_000, modelId }
		: { cooldownReason: reason, cooldownUntil: Date.now() + 60_000, modelId };
}
async function markInlineProviderApiKeyFailure(params) {
	const { store, provider, reason, agentDir, runId, modelId } = params;
	if (reason !== "auth" && reason !== "auth_permanent" && reason !== "billing") return;
	const usageId = resolveInlineProviderApiKeyUsageId(provider);
	const receipt = await persistInlineAuthFailure(agentDir, {
		provider,
		reason,
		modelId
	});
	if (receipt) {
		store.usageStats = { ...(store.usageStats ?? {}), ...applyScopedAuthReadThrough(receipt.store).usageStats };
		logAuthProfileFailureStateChange({ runId, profileId: usageId, provider, reason, previous: receipt.previousStats, next: receipt.nextStats, now: receipt.now });
		return;
	}
	logDroppedAuthProfileBookkeeping("inline_api_key_failure", usageId);
}
export { markAuthProfileFailure, markInlineProviderApiKeyFailure, resolveInlineProviderApiKeyUsageId };
`;

function apply(dist) {
  const run = spawnSync('python3', [PATCH, '--dist', dist, '--root', dist, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
}

function isRoutable(store, usageKey, now = Date.now()) {
  const stats = store.usageStats?.[usageKey];
  if (!stats) return true;
  if (typeof stats.disabledUntil === 'number' && stats.disabledUntil > now) return false;
  if (typeof stats.cooldownUntil === 'number' && stats.cooldownUntil > now) return false;
  return true;
}

test('a stubbed 412 names the provider account, ignores schema errors, and keeps litellm/default routable', async () => {
  const dist = await mkdtemp(path.join(tmpdir(), 'provider-account-'));
  try {
    await writeFile(path.join(dist, 'classification-rules-fixture.mjs'), RULES);
    await writeFile(path.join(dist, 'message-patterns-fixture.mjs'), PATTERNS);
    await writeFile(path.join(dist, 'embedded-agent-helpers-fixture.mjs'), HELPERS);
    await writeFile(path.join(dist, 'usage-fixture.mjs'), USAGE);
    await writeFile(path.join(dist, 'package.json'), '{"type":"module"}\n');
    apply(dist);

    const rules = await readFile(path.join(dist, 'classification-rules-fixture.mjs'), 'utf8');
    assert.equal(rules, RULES, '412 is not classified as billing');
    const patterns = await readFile(path.join(dist, 'message-patterns-fixture.mjs'), 'utf8');
    assert.equal(patterns, PATTERNS, 'suspended-account wording is not added to billing patterns');

    const helpers = await readFile(path.join(dist, 'embedded-agent-helpers-fixture.mjs'), 'utf8');
    const start = helpers.indexOf('function axleProviderAccountCopy');
    const end = helpers.indexOf('function formatAssistantErrorText');
    assert.ok(start >= 0 && end > start);
    const copy = new Function(`${helpers.slice(start, end)}\nreturn axleProviderAccountCopy;`)();

    const fireworks = {
      errorMessage:
        'HTTP 412 {"error":{"message":"Account acct-9 is suspended, possibly due to reaching the monthly spending limit","type":"invalid_request_error","code":"412"}} fireworks_ai/accounts/fireworks/models/glm-5p3',
      stopReason: 'error',
    };
    const named = copy(fireworks.errorMessage, { provider: 'litellm' }, fireworks);
    assert.equal(named, 'The fireworks provider account is suspended or over its limit.');
    assert.equal(named.includes('acct-9'), false);
    assert.equal(/schema|format/i.test(named), false);

    // Pre-rewritten sentence from LiteLLM proxy hook must also pass through cleanly
    const rewritten = {
      errorMessage: 'The fireworks provider account is suspended or over its limit.',
      stopReason: 'error',
    };
    assert.equal(
      copy(rewritten.errorMessage, { provider: 'litellm' }, rewritten),
      'The fireworks provider account is suspended or over its limit.',
    );

    // Status 412 carried only on errorCode still resolves provider from opts/model
    const codeOnly = {
      errorMessage: 'Precondition Failed',
      errorCode: '412',
      stopReason: 'error',
    };
    assert.equal(
      copy(codeOnly.errorMessage, { provider: 'litellm', model: 'gemini-3-flash' }, codeOnly),
      'The gemini provider account is suspended or over its limit.',
    );

    // openai-compatible must not falsely resolve to "openai"
    assert.equal(
      copy('HTTP 412 openai-compatible precondition failed', { provider: 'litellm' }),
      'The provider account is suspended or over its limit.',
    );
    assert.equal(
      copy('HTTP 412 openai-compatible upstream fireworks_ai suspended account', {
        provider: 'litellm',
      }),
      'The fireworks provider account is suspended or over its limit.',
    );

    const fromOpts = copy('412 precondition failed', { provider: 'fireworks' });
    assert.equal(fromOpts, 'The fireworks provider account is suspended or over its limit.');

    const schema = copy('maxOutputTokens 131072 exceeds the limit of 65536', {
      provider: 'litellm',
    });
    assert.equal(schema, '');

    const mod = await import(
      pathToFileURL(path.join(dist, 'embedded-agent-helpers-fixture.mjs')).href
    );
    assert.equal(
      mod.formatUserFacingAssistantErrorText(fireworks, { provider: 'litellm' }),
      'The fireworks provider account is suspended or over its limit.',
    );
    assert.equal(
      mod.formatUserFacingAssistantErrorText(rewritten, { provider: 'litellm' }),
      'The fireworks provider account is suspended or over its limit.',
    );
    const passed = mod.formatAssistantErrorText(
      { errorMessage: 'maxOutputTokens 131072 exceeds the limit of 65536', stopReason: 'error' },
      { provider: 'litellm' },
    );
    assert.match(passed, /maxOutputTokens 131072/);

    // Shared litellm profile & inline API key must NOT enter billing cooldown on one upstream 412 / billing error,
    // leaving litellm/default routable.
    const usage = await import(pathToFileURL(path.join(dist, 'usage-fixture.mjs')).href);
    const store = {
      profiles: {
        'litellm:default': { provider: 'litellm', type: 'api-key' },
        'xai:default': { provider: 'xai', type: 'oauth' },
      },
      usageStats: {},
    };

    await usage.markAuthProfileFailure({
      store,
      profileId: 'litellm:default',
      reason: 'billing',
      modelId: 'glm-5p3',
    });
    assert.equal(
      isRoutable(store, 'litellm:default'),
      true,
      'litellm/default must remain routable after upstream billing failure on another litellm alias',
    );
    assert.equal(store.usageStats['litellm:default'], undefined);

    await usage.markInlineProviderApiKeyFailure({
      store,
      provider: 'litellm',
      reason: 'billing',
      modelId: 'glm-5p3',
    });
    const inlineLitellmKey = usage.resolveInlineProviderApiKeyUsageId('litellm');
    assert.equal(
      isRoutable(store, inlineLitellmKey),
      true,
      'inline litellm API key must not enter billing cooldown',
    );
    assert.equal(store.usageStats[inlineLitellmKey], undefined);

    // Direct provider billing cooldown still works as expected
    await usage.markAuthProfileFailure({
      store,
      profileId: 'xai:default',
      reason: 'billing',
      modelId: 'grok-4.7',
    });
    assert.equal(isRoutable(store, 'xai:default'), false);
    assert.equal(store.usageStats['xai:default'].disabledReason, 'billing');

    // Genuine litellm proxy auth failure (bad key) still cools down litellm
    await usage.markAuthProfileFailure({
      store,
      profileId: 'litellm:default',
      reason: 'auth',
      modelId: 'default',
    });
    assert.equal(isRoutable(store, 'litellm:default'), false);
    assert.equal(store.usageStats['litellm:default'].cooldownReason, 'auth');

    await usage.markInlineProviderApiKeyFailure({
      store,
      provider: 'litellm',
      reason: 'auth',
      modelId: 'default',
    });
    assert.equal(isRoutable(store, inlineLitellmKey), false);
    assert.equal(store.usageStats[inlineLitellmKey].cooldownReason, 'auth');
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('real patched openclaw dist carries all provider-account-error anchors', {
  skip: !process.env.OPENCLAW_DIST,
}, () => {
  const dist = process.env.OPENCLAW_DIST;
  const pick = (re, must) => {
    const files = fs
      .readdirSync(dist)
      .filter((n) => re.test(n))
      .map((n) => path.join(dist, n))
      .filter((p) => fs.readFileSync(p, 'utf8').includes(must));
    assert.equal(files.length, 1, `expected 1 match for ${re} containing ${must}`);
    return fs.readFileSync(files[0], 'utf8');
  };
  const helpers = pick(/^embedded-agent-helpers-.*\.mjs$/, 'axle provider-account-error copy');
  assert.match(helpers, /axle provider-account-error face/);
  const usage = pick(/^usage-.*\.mjs$/, 'axle provider-account-error litellm-billing');
  assert.match(usage, /axle provider-account-error inline-litellm-billing/);

  const start = helpers.indexOf('function axleProviderAccountCopy');
  const end = helpers.indexOf('function formatAssistantErrorText');
  assert.ok(start >= 0 && end > start);
  const copy = new Function(`${helpers.slice(start, end)}\nreturn axleProviderAccountCopy;`)();
  assert.equal(
    copy(
      'HTTP 412 {"error":{"message":"Account acct-9 is suspended, possibly due to reaching the monthly spending limit","type":"invalid_request_error","code":"412"}} fireworks_ai/accounts/fireworks/models/glm-5p3',
      { provider: 'litellm' },
    ),
    'The fireworks provider account is suspended or over its limit.',
  );
});
