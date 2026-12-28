// Behavior of the name-scoped browser-screenshot-timeout patch on a patched OpenClaw dist.
//
//   OPENCLAW_DIST=<patched dist> node --test behavior.test.mjs
//   OPENCLAW_DIST_PRISTINE=<unpatched dist> adds the control (upstream defaults to 20s).
//
// No upstream patch test exists in services/gateway-image/patches/browser-screenshot-timeout/.
// The top-level constant initializer is parsed statically with acorn (no execution).
// The extracted browserScreenshotAction function runs only inside the sandbox
// (worked/lib/sandbox-eval.mjs: unshare --user --net --pid --fork --kill-child,
// node --permission with no filesystem/child-process/worker/addon flags, empty
// env, cwd='/', and timeout).
import assert from 'node:assert/strict';
import test from 'node:test';

import { findModule, parseNumericLiteral } from '../lib/named-patch.mjs';
import { runInSandbox } from '../lib/sandbox-eval.mjs';

const MARKER = '/* axle browser-screenshot-timeout */';
const dist = process.env.OPENCLAW_DIST;
const pristine = process.env.OPENCLAW_DIST_PRISTINE;

function loadDefaultTimeout(root) {
  const mod = findModule(root, {
    declares: 'DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS',
    kind: 'const',
    marker: MARKER,
  });
  const expr = mod.constInit('DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS');
  return {
    applied: mod.applied,
    value: parseNumericLiteral(expr, 'DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS'),
  };
}

function runScreenshotActionCases(root) {
  const mod = findModule(root, {
    declares: 'browserScreenshotAction',
    marker: MARKER,
  });
  const harness = `
    const clampPositiveTimerTimeoutMs = (v) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
    const postBrowserJson = async (baseUrl, route, body, timeoutMs, opts) => ({
      baseUrl,
      route,
      body,
      timeoutMs,
      opts,
    });
    const projectBrowserOptions = () => ({});
  `;
  const results = runInSandbox({
    harness,
    untrusted: mod.fn('browserScreenshotAction').text,
    invoke: `
      const dflt = await browserScreenshotAction(inputs.baseUrl, {});
      const explicit = await browserScreenshotAction(inputs.baseUrl, { timeoutMs: 5000 });
      return { dflt, explicit };
    `,
    inputs: { baseUrl: 'http://127.0.0.1:1' },
  });
  return { applied: mod.applied, ...results };
}

test('OPENCLAW_DIST is set', () => assert.ok(dist, 'set OPENCLAW_DIST to a patched dist'));

test('upstream alone defaults both screenshot timeout sites to 20s (control)', {
  skip: !pristine,
}, () => {
  const def = loadDefaultTimeout(pristine);
  assert.equal(def.applied, false, 'OPENCLAW_DIST_PRISTINE must be unpatched');
  assert.equal(def.value, 20000);

  const client = runScreenshotActionCases(pristine);
  assert.equal(client.applied, false, 'OPENCLAW_DIST_PRISTINE must be unpatched');
  assert.equal(client.dflt.route, '/screenshot');
  assert.equal(client.dflt.timeoutMs, 20000);
  assert.equal(client.dflt.body.timeoutMs, 20000);
  assert.equal(client.explicit.timeoutMs, 5000);
  assert.equal(client.explicit.body.timeoutMs, 5000);
});

test('patched screenshot timeout sites default to 60s and keep explicit timeoutMs', {
  skip: !dist,
}, () => {
  const def = loadDefaultTimeout(dist);
  assert.equal(def.applied, true, 'OPENCLAW_DIST must carry the patch');
  assert.equal(def.value, 60000);

  const client = runScreenshotActionCases(dist);
  assert.equal(client.applied, true, 'OPENCLAW_DIST must carry the patch');
  assert.equal(client.dflt.route, '/screenshot');
  assert.equal(client.dflt.timeoutMs, 60000);
  assert.equal(client.dflt.body.timeoutMs, 60000);
  assert.equal(client.explicit.timeoutMs, 5000);
  assert.equal(client.explicit.body.timeoutMs, 5000);
});
