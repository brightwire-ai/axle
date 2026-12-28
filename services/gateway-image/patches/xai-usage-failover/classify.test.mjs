/**
 * The xAI subscription quota sentence must be a failover reason, and HTTP 401
 * stored only on errorCode must still classify as auth. The "model is currently
 * at capacity due to high demand" sentence — including when it arrives inside
 * an HTTP 200 body — must classify as rate_limit.
 * Run: node --test services/gateway-image/patches/xai-usage-failover/classify.test.mjs
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const QUOTA =
  "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 833207/600000. Upgrade to a Grok subscription to continue.";

// Hub lead, Mattermost hub-ops, 2026-10-05T23:14:13Z (6:14 PM CT). Same sentence
// the hook missed on 2026-10-03, with that night's token count and upgrade URL.
const HUB_QUOTA_2026_10_05 =
  "You've used all the included free usage for model grok-4.7 for now. Usage resets over a rolling 24-hour window — tokens (actual/limit): 623382/600000. Upgrade to a Grok subscription for higher limits: https://grok.com/supergrok";

const CAPACITY = 'The model is currently at capacity due to high demand. Please try again shortly.';

// The end-to-end test below drives patch.py through python3. Where no
// interpreter is installed it cannot run at all (spawnSync returns ENOENT), so
// skip it there; the source-level test still covers the inserted classifier.
const PYTHON3 = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const PYTHON3_SKIP = PYTHON3.status === 0 ? false : 'python3 is not installed';

const XAI_UPSTREAM = `const XAI_CREDIT_OR_SPENDING_LIMIT_RE = /\\b(?:used all available credits|run out of credits|monthly spending limit|purchase more credits|raise your spending limit|need a Grok subscription)\\b/i;
const XAI_RATE_LIMIT_RE = /\\b(?:rate limit exceeded|too many requests)\\b/i;
const XAI_PROVIDER_INTERNAL_ERROR_RE = /\\binternal error during token generation\\b/i;
function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {
\tif (XAI_CREDIT_OR_SPENDING_LIMIT_RE.test(errorMessage)) return "billing";
\tif (XAI_RATE_LIMIT_RE.test(errorMessage)) return "rate_limit";
\tif (status === void 0 && code === void 0 && errorType === void 0 && XAI_PROVIDER_INTERNAL_ERROR_RE.test(errorMessage)) return "server_error";
}
export { classifyXaiFailoverReason };
`;

const SIGNAL_UPSTREAM = `function extractErrorHttpStatus(raw) {
\tconst match = /^\\s*(\\d{3})\\b/.exec(String(raw ?? "").trim());
\treturn match ? { code: Number(match[1]) } : null;
}
function buildAssistantFailoverSignal(msg) {
\treturn {
\t\tstatus: extractErrorHttpStatus(msg.errorMessage?.trim() ?? "")?.code,
\t\tcode: msg.errorCode,
\t\tmessage: msg.errorMessage?.trim() || void 0,
\t\tprovider: msg.provider
\t};
}
export { buildAssistantFailoverSignal };
`;

async function applyPatch(dist) {
  const script = path.resolve(import.meta.dirname, 'patch.py');
  const run = spawnSync('python3', [script, '--dist', dist, '--root', dist, '--mode', 'apply'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr || run.stdout);
}

test('upstream xAI hook does not classify the quota sentence or a bare 401 code', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xai-failover-before-'));
  try {
    await writeFile(path.join(dir, 'package.json'), '{"type":"module"}\n');
    const file = path.join(dir, 'index.js');
    await writeFile(file, XAI_UPSTREAM);
    const { classifyXaiFailoverReason } = await import(pathToFileURL(file).href);
    assert.equal(classifyXaiFailoverReason({ errorMessage: QUOTA }), undefined);
    assert.equal(classifyXaiFailoverReason({ errorMessage: HUB_QUOTA_2026_10_05 }), undefined);
    assert.equal(classifyXaiFailoverReason({ errorMessage: CAPACITY, status: 200 }), undefined);
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'provider rejected the credential', code: '401' }),
      undefined,
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'You need a Grok subscription' }),
      'billing',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('patched xAI hook fails over the exact quota body and HTTP 401', {
  skip: PYTHON3_SKIP,
}, async () => {
  const dist = await mkdtemp(path.join(tmpdir(), 'xai-failover-'));
  try {
    const xaiDir = path.join(dist, 'extensions', 'xai');
    await mkdir(xaiDir, { recursive: true });
    await writeFile(path.join(dist, 'package.json'), '{"type":"module"}\n');
    await writeFile(path.join(xaiDir, 'index.js'), XAI_UPSTREAM);
    await writeFile(path.join(dist, 'assistant-message-failures-fixture.mjs'), SIGNAL_UPSTREAM);
    await applyPatch(dist);

    const { classifyXaiFailoverReason } = await import(
      pathToFileURL(path.join(xaiDir, 'index.js')).href
    );
    assert.equal(classifyXaiFailoverReason({ errorMessage: QUOTA }), 'rate_limit');
    assert.equal(classifyXaiFailoverReason({ errorMessage: HUB_QUOTA_2026_10_05 }), 'rate_limit');
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: `⚠️ "${HUB_QUOTA_2026_10_05}"` }),
      'rate_limit',
      'the user-visible warning quote still classifies as the usage window',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: QUOTA, status: 401, code: 'permission_denied' }),
      'rate_limit',
      'a 401 quota body still fails over, as a usage window',
    );
    assert.equal(classifyXaiFailoverReason({ errorMessage: QUOTA, code: '401' }), 'rate_limit');
    assert.equal(
      classifyXaiFailoverReason({
        errorMessage: JSON.stringify({ error: { message: QUOTA, type: 'invalid_request_error' } }),
      }),
      'rate_limit',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'provider rejected the credential', status: 401 }),
      'auth',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'provider rejected the credential', code: '401' }),
      'auth',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'You need a Grok subscription' }),
      'billing',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'Upgrade to a Grok subscription to continue.' }),
      'rate_limit',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: CAPACITY }),
      'rate_limit',
      'the capacity sentence fails over as a usage window',
    );
    assert.equal(
      classifyXaiFailoverReason({
        errorMessage: CAPACITY,
        status: 200,
        code: '200',
        errorType: 'capacity_error',
      }),
      'rate_limit',
      'a capacity message delivered inside an HTTP 200 body still fails over as rate_limit',
    );
    assert.equal(
      classifyXaiFailoverReason({
        errorMessage: JSON.stringify({
          error: { message: CAPACITY, type: 'server_error' },
          status: 200,
        }),
      }),
      'rate_limit',
    );
    assert.equal(classifyXaiFailoverReason({ errorMessage: 'Rate limit exceeded' }), 'rate_limit');
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'used all available credits' }),
      'billing',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'internal error during token generation' }),
      'server_error',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'Incorrect API key provided' }),
      undefined,
    );
    assert.equal(classifyXaiFailoverReason({ errorMessage: '403 Forbidden' }), undefined);

    const { buildAssistantFailoverSignal } = await import(
      pathToFileURL(path.join(dist, 'assistant-message-failures-fixture.mjs')).href
    );
    assert.equal(
      buildAssistantFailoverSignal({ errorMessage: QUOTA, errorCode: '401', provider: 'xai' })
        .status,
      401,
    );
    assert.equal(
      buildAssistantFailoverSignal({
        errorMessage: QUOTA,
        errorCode: 'quota_window',
        provider: 'xai',
      }).status,
      undefined,
      'a non-HTTP errorCode stays out of the status field; the xAI hook still reads the message',
    );
    assert.equal(
      buildAssistantFailoverSignal({ errorMessage: '429 too many requests', errorCode: '401' })
        .status,
      429,
      'a status already written on the message wins',
    );
    const patched = await readFile(
      path.join(dist, 'assistant-message-failures-fixture.mjs'),
      'utf8',
    );
    assert.match(patched, /msg\.errorCode === "401" \? 401/);
  } finally {
    await rm(dist, { recursive: true, force: true });
  }
});

test('the classifier the patch inserts fails over the capacity sentence, including an HTTP 200 body', async () => {
  // Complements the spawn test above: rebuilds the JS the patch inserts
  // straight from patch.py's NEW_CLASSIFY, so the classification is also
  // verifiable where python3 is unavailable.
  const patchSource = await readFile(path.resolve(import.meta.dirname, 'patch.py'), 'utf8');
  const marker = /MARKER = "((?:[^"\\]|\\.)*)"/.exec(patchSource)?.[1];
  const oldBlock = /OLD_CLASSIFY = \(([\s\S]*?)\n\)\n/.exec(patchSource)?.[1];
  const newBlock = /NEW_CLASSIFY = \(([\s\S]*?)\n\)\n/.exec(patchSource)?.[1];
  assert.ok(marker && oldBlock && newBlock, 'patch.py keeps MARKER, OLD_CLASSIFY and NEW_CLASSIFY');
  const literal = (block) =>
    [...block.matchAll(/f?"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => JSON.parse(`"${m[1]}"`))
      .join('')
      .replaceAll('{MARKER}', marker);
  const patched = XAI_UPSTREAM.replace(literal(oldBlock), literal(newBlock));
  assert.notEqual(patched, XAI_UPSTREAM, 'NEW_CLASSIFY replaces the upstream classifier');

  const dir = await mkdtemp(path.join(tmpdir(), 'xai-failover-source-'));
  try {
    await writeFile(path.join(dir, 'package.json'), '{"type":"module"}\n');
    const file = path.join(dir, 'index.js');
    await writeFile(file, patched);
    const { classifyXaiFailoverReason } = await import(pathToFileURL(file).href);
    assert.equal(classifyXaiFailoverReason({ errorMessage: CAPACITY }), 'rate_limit');
    assert.equal(
      classifyXaiFailoverReason({
        errorMessage: CAPACITY,
        status: 200,
        code: '200',
        errorType: 'capacity_error',
      }),
      'rate_limit',
      'a capacity message delivered inside an HTTP 200 body still fails over as rate_limit',
    );
    assert.equal(
      classifyXaiFailoverReason({
        errorMessage: JSON.stringify({
          error: { message: CAPACITY, type: 'server_error' },
          status: 200,
        }),
      }),
      'rate_limit',
    );
    assert.equal(classifyXaiFailoverReason({ errorMessage: QUOTA }), 'rate_limit');
    assert.equal(classifyXaiFailoverReason({ errorMessage: HUB_QUOTA_2026_10_05 }), 'rate_limit');
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'You need a Grok subscription' }),
      'billing',
    );
    assert.equal(
      classifyXaiFailoverReason({ errorMessage: 'provider rejected the credential', code: '401' }),
      'auth',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
