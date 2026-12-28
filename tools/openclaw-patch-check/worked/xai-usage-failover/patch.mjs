#!/usr/bin/env node
// xai-usage-failover, re-expressed by top-level name for minified OpenClaw builds.
//
// Same behavior as services/gateway-image/patches/xai-usage-failover/patch.py
// (see its README.md): the xAI subscription usage-window sentence and the
// "model is currently at capacity" sentence classify as rate_limit, and an
// HTTP 401 stored only on errorCode classifies as auth so model fallback runs.
//
// Two forms are shown:
//   wrap           classifyXaiFailoverReason is kept as upstream wrote it and
//                  wrapped by name. The wrapper relies only on its contract
//                  (returns "billing", "rate_limit", "server_error" or
//                  undefined), which the fingerprint list pins to the reviewed
//                  upstream text.
//   scoped anchor  one expression inside buildAssistantFailoverSignal, written
//                  once and matched on formatted and minified text alike.
//
//   node patch.mjs --dist <openclaw dist> [--root <package root>] --mode apply|check
import { commitAll, findModule, main } from '../lib/named-patch.mjs';

const MARKER = '/* axle xai-usage-failover */';

// sha256 prefix of the upstream function text that was read before this
// wrapper was accepted. A build whose function differs fails closed.
const CLASSIFY_REVIEWED = [
  'eda1552360c32f9c', // 2026.10.35 (formatted)
  '8bb44b25a5222636', // 2026.11.34, 2026.12.17, 2026.12.20 (minified)
];

const wrapper = (
  upstream,
) => `const XAI_USAGE_WINDOW_RE = /\\b(?:included free usage|usage resets over a rolling|tokens \\(actual\\/limit\\)|upgrade to a grok subscription|model is currently at capacity due to high demand)\\b/i;
function classifyXaiFailoverReason(signal) {
	${MARKER}
	if (XAI_USAGE_WINDOW_RE.test(signal.errorMessage)) return "rate_limit";
	const upstream = ${upstream}(signal);
	if (upstream === "billing" || upstream === "rate_limit") return upstream;
	if (signal.status === 401 || String(signal.code) === "401") return "auth";
	return upstream;
}`;

await main('xai usage-window and HTTP 401 failover (name-scoped)', ({ dist, mode }) => {
  const xai = findModule(dist, {
    dir: 'extensions/xai',
    declares: 'classifyXaiFailoverReason',
    marker: MARKER,
  });
  xai.expectFingerprint('classifyXaiFailoverReason', CLASSIFY_REVIEWED);
  xai.wrapFunction('classifyXaiFailoverReason', wrapper);

  const signal = findModule(dist, { declares: 'buildAssistantFailoverSignal', marker: MARKER });
  signal.replaceInFunction(
    'buildAssistantFailoverSignal',
    'status: extractErrorHttpStatus($msg.errorMessage?.trim() ?? "")?.code',
    `$& ?? ($msg.errorCode === "401" ? 401 : void 0) ${MARKER}`,
  );

  commitAll([xai, signal], mode);
});
