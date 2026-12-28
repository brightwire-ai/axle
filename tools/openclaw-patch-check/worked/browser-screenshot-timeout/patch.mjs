#!/usr/bin/env node
// browser-screenshot-timeout, re-expressed by top-level name for minified
// OpenClaw builds.
//
// Same behavior as services/gateway-image/patches/browser-screenshot-timeout/patch.py
// (see its README.md): raise the screenshot default timeout from 20s (2e4) to
// 60s (6e4) on both the route constant and the client action fallback.
//
// Two declaration kinds are used:
//   top-level const  DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS is located with
//                    kind: 'const' (ignoring chunks that only import it) and
//                    updated with replaceInConstant.
//   scoped anchor    the fallback `?? 2e4` is a local variable initializer
//                    inside the top-level async function
//                    browserScreenshotAction, not a top-level constant; it is
//                    located by function name and updated with
//                    replaceInFunction.
//
//   node patch.mjs --dist <openclaw dist> [--root <package root>] --mode apply|check
import { commitAll, findModule, main } from '../lib/named-patch.mjs';

const MARKER = '/* axle browser-screenshot-timeout */';

await main('browser screenshot timeout (name-scoped)', ({ dist, mode }) => {
  const constants = findModule(dist, {
    declares: 'DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS',
    kind: 'const',
    marker: MARKER,
  });
  constants.replaceInConstant('DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS', '2e4', `6e4 ${MARKER}`);

  const client = findModule(dist, {
    declares: 'browserScreenshotAction',
    marker: MARKER,
  });
  client.replaceInFunction(
    'browserScreenshotAction',
    'clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 2e4',
    `clampPositiveTimerTimeoutMs($opts.timeoutMs) ?? 6e4 ${MARKER}`,
  );

  commitAll([constants, client], mode);
});
