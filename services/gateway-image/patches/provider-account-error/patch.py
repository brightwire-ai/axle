#!/usr/bin/env python3
"""Report a provider HTTP 412 or suspended-account error cleanly without cooling litellm.

openclaw@2026.10.35 maps `invalid_request_error` and HTTP 400/422 to failover
reason `format` (user-facing copy: schema rejection), while HTTP 412 has no
status case. Meanwhile, upstream `ERROR_PATTERNS.billing` already matches
"monthly spending limit", which triggers `markAuthProfileFailure` /
`markInlineProviderApiKeyFailure` with `reason === "billing"`. Because every
`litellm/*` alias (including last-resort `litellm/default`) shares one `litellm`
auth profile / inline API key on the gateway, putting `litellm` into billing
cooldown when one upstream provider answers 412 breaks `litellm/default`.

This patch:
1. Leaves `classification-rules-*.mjs` and `message-patterns-*.mjs` unchanged
   (412 is not classified as `billing`; suspended-account wording is not added
   to `ERROR_PATTERNS.billing`).
2. Formats HTTP 412 and suspended-account / billing answers in
   `embedded-agent-helpers-*.mjs` as `The <provider> provider account is
   suspended or over its limit.` (naming the upstream provider, never `litellm`
   and never leaking raw account IDs or reporting a schema error).
3. Guards `markAuthProfileFailure` and `markInlineProviderApiKeyFailure` in
   `usage-*.mjs` so a `billing` failure on the shared `litellm` proxy provider
   never puts `litellm` into cooldown/disable, keeping `litellm/default`
   routable while preserving billing cooldown for direct providers and `auth`
   cooldown for `litellm`.
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER_COPY = "/* axle provider-account-error copy */"
MARKER_FACE = "/* axle provider-account-error face */"
MARKER_USAGE_PROFILE = "/* axle provider-account-error litellm-billing */"
MARKER_USAGE_INLINE = "/* axle provider-account-error inline-litellm-billing */"

HELPER = r"""function axleProviderAccountCopy(raw, opts, msg) {
	/* axle provider-account-error copy */
	const text = String(raw ?? "");
	const code412 = String(msg?.errorCode ?? "").trim() === "412";
	if (!text && !code412) return "";
	const http412 = code412 || /(?:^|\bhttp\s*)412\b|\b(?:error|status|code|http)\W{0,12}412\b|["'](?:status|code)["']\s*:\s*["']?412\b/i.test(text);
	const account = /\baccount\b[^.\n]{0,80}\bsuspended\b|\bsuspended\b[^.\n]{0,80}\baccount\b|(?:monthly\s+)?spend(?:ing)?\s+limit|\bunpaid invoice\b|\bfailure to pay\b|\bpayment required\b|\binsufficient (?:credits|funds|balance)\b/i.test(text);
	if (!http412 && !account) return "";
	const skip = new Set(["litellm", "openai-compatible", "unknown"]);
	const knownRe = /\b(openai-compatible|fireworks_ai|fireworks|vertex_ai|vertex|anthropic|openai|gemini|xai|azure_ai|azure|groq|together|deepseek|bedrock|cohere|mistral|openrouter|perplexity|google)\b/gi;
	let name = "";
	for (const candidate of [text, msg?.model, opts?.model, opts?.provider, msg?.provider]) {
		for (const match of String(candidate ?? "").matchAll(knownRe)) {
			let token = match[1].toLowerCase();
			if (skip.has(token)) continue;
			token = token.replace(/_ai$/, "");
			if (token === "google") token = "gemini";
			if (!skip.has(token)) {
				name = token;
				break;
			}
		}
		if (name) break;
	}
	if (!name) {
		const provider = String(opts?.provider ?? msg?.provider ?? "").trim();
		if (/^[A-Za-z][A-Za-z0-9._-]{0,40}$/.test(provider) && !skip.has(provider.toLowerCase())) name = provider;
	}
	return name ? `The ${name} provider account is suspended or over its limit.` : "The provider account is suspended or over its limit.";
}
"""

OLD_FORMAT = (
    "function formatAssistantErrorText(msg, opts, facts) {\n"
    '\tconst raw = (msg.errorMessage ?? "").trim();\n'
    '\tif (msg.stopReason !== "error" && !raw) return;\n'
    "\tconst providerRefusalText = formatProviderRefusalText(msg);\n"
)
NEW_FORMAT = (
    HELPER + "function formatAssistantErrorText(msg, opts, facts) {\n"
    '\tconst raw = (msg.errorMessage ?? "").trim();\n'
    '\tif (msg.stopReason !== "error" && !raw) return;\n'
    "\tconst axleAccount = axleProviderAccountCopy(raw, opts, msg);\n"
    "\tif (axleAccount) return axleAccount;\n"
    "\tconst providerRefusalText = formatProviderRefusalText(msg);\n"
)

OLD_FACE = (
    "function formatUserFacingAssistantErrorText(msg, opts) {\n"
    '\tif (msg.errorCode === "openclaw_repeated_tool_error") return REPEATED_TOOL_ERROR_MESSAGE;\n'
    "\tconst modelLoadCopy = renderModelLoadFailureCopy(msg);\n"
)
NEW_FACE = (
    "function formatUserFacingAssistantErrorText(msg, opts) {\n"
    '\tif (msg.errorCode === "openclaw_repeated_tool_error") return REPEATED_TOOL_ERROR_MESSAGE;\n'
    f"\tconst axleAccount = axleProviderAccountCopy(msg.errorMessage, opts, msg); {MARKER_FACE}\n"
    "\tif (axleAccount) return axleAccount;\n"
    "\tconst modelLoadCopy = renderModelLoadFailureCopy(msg);\n"
)

OLD_USAGE_PROFILE = (
    "\tconst profile = structuredClone(store.profiles[profileId]);\n"
    "\tif (!profile || profile.setup?.replacement || isAuthCooldownBypassedForProvider(profile.provider, reason)) return;\n"
)
NEW_USAGE_PROFILE = (
    "\tconst profile = structuredClone(store.profiles[profileId]);\n"
    '\tif (!profile || profile.setup?.replacement || isAuthCooldownBypassedForProvider(profile.provider, reason) || reason === "billing" && normalizeProviderId(profile.provider) === "litellm") return; '
    f"{MARKER_USAGE_PROFILE}\n"
)

OLD_USAGE_INLINE = (
    "async function markInlineProviderApiKeyFailure(params) {\n"
    "\tconst { store, provider, reason, agentDir, runId, modelId } = params;\n"
    '\tif (reason !== "auth" && reason !== "auth_permanent" && reason !== "billing") return;\n'
)
NEW_USAGE_INLINE = (
    "async function markInlineProviderApiKeyFailure(params) {\n"
    "\tconst { store, provider, reason, agentDir, runId, modelId } = params;\n"
    '\tif (reason !== "auth" && reason !== "auth_permanent" && reason !== "billing") return;\n'
    f'\tif (reason === "billing" && normalizeProviderId(provider) === "litellm") return; {MARKER_USAGE_INLINE}\n'
)


def main() -> None:
    args = parse_args(
        "provider 412 and suspended-account errors name the provider without cooling litellm"
    )
    helpers = find_one(
        args.dist,
        "embedded-agent-helpers-*.js",
        must_contain="function formatAssistantErrorText",
    )
    replace_once(helpers, OLD_FORMAT, NEW_FORMAT, MARKER_COPY, args.mode)
    replace_once(helpers, OLD_FACE, NEW_FACE, MARKER_FACE, args.mode)

    usage = find_one(
        args.dist,
        "usage-*.js",
        must_contain="async function markInlineProviderApiKeyFailure",
    )
    replace_once(
        usage, OLD_USAGE_PROFILE, NEW_USAGE_PROFILE, MARKER_USAGE_PROFILE, args.mode
    )
    replace_once(
        usage, OLD_USAGE_INLINE, NEW_USAGE_INLINE, MARKER_USAGE_INLINE, args.mode
    )


if __name__ == "__main__":
    main()
