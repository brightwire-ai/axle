// Behavior of the name-scoped xai-usage-failover patch on a patched OpenClaw dist.
//
//   OPENCLAW_DIST=<patched dist> node --test behavior.test.mjs
//   OPENCLAW_DIST_PRISTINE=<unpatched dist> adds the control (upstream alone misses the cases).
//
// The cases and expected values are the ones in
// services/gateway-image/patches/xai-usage-failover/classify.test.mjs. That file
// cannot run here: it writes formatted upstream fixtures and applies patch.py to
// them, so it never reads an OpenClaw dist. This file reads the real patched
// module, takes the functions out by top-level name, and runs them only inside
// the sandbox (worked/lib/sandbox-eval.mjs: unshare --user --net --pid --fork
// --kill-child, node --permission with no filesystem/child-process/worker/addon
// flags, empty env, cwd='/', and timeout).
import assert from 'node:assert/strict';
import test from 'node:test';

import { findModule } from '../lib/named-patch.mjs';
import { runInSandbox } from '../lib/sandbox-eval.mjs';

const MARKER = '/* axle xai-usage-failover */';
const dist = process.env.OPENCLAW_DIST;
const pristine = process.env.OPENCLAW_DIST_PRISTINE;

const QUOTA =
  "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000. Upgrade to a Grok subscription to continue.";
const QUOTA_URL =
  "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 623382/600000. Upgrade to a Grok subscription for higher limits: https://grok.com/supergrok";
const CAPACITY = 'The model is currently at capacity due to high demand. Please try again shortly.';

const UPSTREAM_CONSTS = [
  'XAI_CREDIT_OR_SPENDING_LIMIT_RE',
  'XAI_RATE_LIMIT_RE',
  'XAI_PROVIDER_INTERNAL_ERROR_RE',
];

function runClassifierCases(root, cases) {
  const mod = findModule(root, {
    dir: 'extensions/xai',
    declares: 'classifyXaiFailoverReason',
    marker: MARKER,
  });
  const names = mod.applied ? [...UPSTREAM_CONSTS, 'XAI_USAGE_WINDOW_RE'] : UPSTREAM_CONSTS;
  const fns = mod.applied
    ? ['classifyXaiFailoverReason__axleUpstream', 'classifyXaiFailoverReason']
    : ['classifyXaiFailoverReason'];
  const untrusted = [
    ...names.map((n) => `const ${n} = ${mod.constInit(n)};`),
    ...fns.map((n) => mod.fn(n).text),
  ].join('\n');
  const results = runInSandbox({
    untrusted,
    invoke:
      'return inputs.map((c) => { const r = classifyXaiFailoverReason(c); return { defined: r !== undefined, value: r ?? null }; });',
    inputs: cases,
  });
  return {
    applied: mod.applied,
    results: results.map((r) => (r.defined ? r.value : undefined)),
  };
}

function runSignalCases(root, cases) {
  const mod = findModule(root, { declares: 'buildAssistantFailoverSignal', marker: MARKER });
  const harness = `
    const resolveRetryAfterMs = () => undefined;
    const extractErrorHttpStatus = (raw) => {
      const match = /^\\s*(\\d{3})\\b/.exec(String(raw ?? '').trim());
      return match ? { code: Number(match[1]) } : null;
    };
    const extractFailoverSignalDetails = () => undefined;
  `;
  const results = runInSandbox({
    harness,
    untrusted: mod.fn('buildAssistantFailoverSignal').text,
    invoke:
      'return inputs.map((c) => { const r = buildAssistantFailoverSignal(c); return { statusDefined: r.status !== undefined, status: r.status ?? null }; });',
    inputs: cases,
  });
  return {
    applied: mod.applied,
    results: results.map((r) => ({ status: r.statusDefined ? r.status : undefined })),
  };
}

test('OPENCLAW_DIST is set', () => assert.ok(dist, 'set OPENCLAW_DIST to a patched dist'));

test('upstream alone misses the quota sentence, the capacity sentence and a bare 401 (control)', {
  skip: !pristine,
}, () => {
  const { applied, results } = runClassifierCases(pristine, [
    { errorMessage: QUOTA },
    { errorMessage: QUOTA_URL },
    { errorMessage: CAPACITY, status: 200 },
    { errorMessage: 'provider rejected the credential', code: '401' },
    { errorMessage: 'You need a Grok subscription' },
  ]);
  assert.equal(applied, false, 'OPENCLAW_DIST_PRISTINE must be unpatched');
  assert.equal(results[0], undefined);
  assert.equal(results[1], undefined);
  assert.equal(results[2], undefined);
  assert.equal(results[3], undefined);
  assert.equal(results[4], 'billing');

  const signal = runSignalCases(pristine, [
    { errorMessage: QUOTA, errorCode: '401', provider: 'xai' },
  ]);
  assert.equal(signal.applied, false);
  assert.equal(signal.results[0].status, undefined);
});

test('patched xAI hook fails over the exact quota body and HTTP 401', { skip: !dist }, () => {
  const { applied, results } = runClassifierCases(dist, [
    { errorMessage: QUOTA },
    { errorMessage: QUOTA_URL },
    { errorMessage: `⚠️ "${QUOTA_URL}"` },
    { errorMessage: QUOTA, status: 401, code: 'permission_denied' },
    { errorMessage: QUOTA, code: '401' },
    { errorMessage: JSON.stringify({ error: { message: QUOTA, type: 'invalid_request_error' } }) },
    { errorMessage: 'provider rejected the credential', status: 401 },
    { errorMessage: 'provider rejected the credential', code: '401' },
    { errorMessage: 'You need a Grok subscription' },
    { errorMessage: 'Upgrade to a Grok subscription to continue.' },
    { errorMessage: CAPACITY },
    { errorMessage: CAPACITY, status: 200, code: '200', errorType: 'capacity_error' },
    {
      errorMessage: JSON.stringify({
        error: { message: CAPACITY, type: 'server_error' },
        status: 200,
      }),
    },
    { errorMessage: 'Rate limit exceeded' },
    { errorMessage: 'used all available credits' },
    { errorMessage: 'internal error during token generation' },
    { errorMessage: 'Incorrect API key provided' },
    { errorMessage: '403 Forbidden' },
  ]);
  assert.equal(applied, true, 'OPENCLAW_DIST must carry the patch');
  assert.equal(results[0], 'rate_limit');
  assert.equal(results[1], 'rate_limit');
  assert.equal(results[2], 'rate_limit');
  assert.equal(results[3], 'rate_limit', 'a 401 quota body still fails over, as a usage window');
  assert.equal(results[4], 'rate_limit');
  assert.equal(results[5], 'rate_limit');
  assert.equal(results[6], 'auth');
  assert.equal(results[7], 'auth');
  assert.equal(results[8], 'billing');
  assert.equal(results[9], 'rate_limit');
  assert.equal(results[10], 'rate_limit');
  assert.equal(
    results[11],
    'rate_limit',
    'a capacity message inside an HTTP 200 body still fails over as rate_limit',
  );
  assert.equal(results[12], 'rate_limit');
  assert.equal(results[13], 'rate_limit');
  assert.equal(results[14], 'billing');
  assert.equal(results[15], 'server_error');
  assert.equal(results[16], undefined);
  assert.equal(results[17], undefined);
});

test('patched failover signal reads HTTP 401 from errorCode only when the message has no status', {
  skip: !dist,
}, () => {
  const { applied, results } = runSignalCases(dist, [
    { errorMessage: QUOTA, errorCode: '401', provider: 'xai' },
    { errorMessage: QUOTA, errorCode: 'quota_window', provider: 'xai' },
    { errorMessage: '429 too many requests', errorCode: '401' },
  ]);
  assert.equal(applied, true, 'OPENCLAW_DIST must carry the patch');
  assert.equal(results[0].status, 401);
  assert.equal(results[1].status, undefined, 'a non-HTTP errorCode stays out of the status field');
  assert.equal(results[2].status, 429, 'a status already written on the message wins');
});
