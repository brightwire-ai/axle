#!/usr/bin/env python3
"""Record per-turn OAuth token counts and quota observations (Pulse model usage).

openclaw@2026.9.5 already snapshots ChatGPT/Codex quota into
`models.authStatus` `usage.windows` (`fetchCodexUsage` →
`GET https://chatgpt.com/backend-api/wham/usage`). It does not keep per-agent
token totals, and it does not count the billing/rate_limit failover that
subscription-quota-cooldown logs as `subscription_exhausted_fallback`.
xAI SuperGrok has no usage snapshot in this version; the exhausted body can
carry `tokens (actual/limit): N/M`.

This patch, for oauth and token profiles only:

- on a successful turn, adds that turn's token counts onto
  `usageStats[profileId].axle` inside the auth-store lock
  (`resetAuthProfileFailureState` spreads the existing stats, so `axle` survives)
- on `billing` or `rate_limit`, increments `axle.fallbacks` once inside the
  same lock. Those are the reasons the quota-fallback JSON log uses. Auth and
  timeout failures are not counted. The agent-end log is not a second counter.
- on an assistant error, remembers an xAI usage-window sentence in process
  memory (`noteQuotaText`). The auth-status read merges it. A gateway restart
  drops it until the next observation. A 402 with no fraction is not stored
  as 100%.
- adds `usageRecord` on each `models.authStatus` profile: fallbacks, plan,
  windows (usedPercent, resetAt), tokensByAgent. No credential, email, or header.

Nothing token-shaped is logged. The module never reads `profile.access`.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle usage-oauth-record */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-oauth-usage.mjs"


def require_once(src: str, old: str, name: str) -> None:
    n = src.count(old)
    if n != 1:
        die(f"anchor count {n} in {name}: {old[:70]!r}")


def patch_file(path: str, pairs: list[tuple[str, str]], mode: str) -> None:
    src = open(path, encoding="utf-8").read()
    name = os.path.basename(path)
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old, _new in pairs:
        require_once(src, old, name)
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in pairs:
        src = src.replace(old, new, 1)
    open(path, "w", encoding="utf-8").write(src)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("record oauth turn usage and quota observations")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")

    profiles = find_one(args.dist, "profiles-*.js", must_contain="async function markAuthProfileSuccess")
    patch_file(profiles, [
        (
            "\t\tconst reduction = {\n"
            "\t\t\tkind: \"success\",\n"
            "\t\t\texpectedProfile: profile,\n"
            "\t\t\tlastUsed: Date.now(),\n"
            "\t\t\tmodelId: params.modelId\n"
            "\t\t};\n",
            "\t\tconst reduction = {\n"
            "\t\t\tkind: \"success\",\n"
            "\t\t\texpectedProfile: profile,\n"
            "\t\t\tlastUsed: Date.now(),\n"
            "\t\t\tmodelId: params.modelId,\n"
            f"\t\t\t...params.axleTurn ? {{ axleTurn: params.axleTurn }} : {{}} {MARKER}\n"
            "\t\t};\n",
        ),
    ], args.mode)

    usage = find_one(args.dist, "usage-*.js", must_contain="async function markAuthProfileFailure")
    patch_file(usage, [
        (
            'import { t as formatErrorMessage } from "./errors-D5CuFgYw.mjs";\n',
            'import { t as formatErrorMessage } from "./errors-D5CuFgYw.mjs";\n'
            f'import {{ peekQuota as axlePeekQuota }} from "./{MODULE}"; {MARKER}\n',
        ),
        (
            "\t\t\treturn persist({\n"
            "\t\t\t\tkind: \"failure\",\n"
            "\t\t\t\texpectedProfile: profile,\n",
            "\t\t\treturn persist({\n"
            "\t\t\t\tkind: \"failure\",\n"
            "\t\t\t\texpectedProfile: profile,\n"
            f"\t\t\t\t...(reason === \"billing\" || reason === \"rate_limit\") && (profile.type === \"oauth\" || profile.type === \"token\") ? {{ axleQuota: axlePeekQuota(profile.provider) }} : {{}}, {MARKER}\n",
        ),
    ], args.mode)

    kernel = find_one(args.dist, "usage-kernel-*.js", must_contain="reduceAuthProfileFailure(profile, previous, reduction, now)")
    patch_file(kernel, [
        (
            'import { r as normalizeProviderId } from "./provider-id-D1VImdKk.mjs";\n',
            'import { r as normalizeProviderId } from "./provider-id-D1VImdKk.mjs";\n'
            f'import {{ applyTurn as axleApplyTurn, applyFallback as axleApplyFallback }} from "./{MODULE}"; {MARKER}\n',
        ),
        (
            "\tif (!next) return receipt;\n",
            "\tif (!next) return receipt;\n"
            f"\tif (reduction.kind === \"success\" && reduction.axleTurn && (profile.type === \"oauth\" || profile.type === \"token\")) next.axle = axleApplyTurn(next.axle, reduction.axleTurn); {MARKER}\n"
            "\tif (reduction.kind === \"failure\" && \"axleQuota\" in reduction) next.axle = axleApplyFallback(next.axle, { quota: reduction.axleQuota });\n",
        ),
    ], args.mode)

    agent = find_one(args.dist, "embedded-agent-*.js", must_contain="function markEmbeddedRunAuthProfileSuccess")
    patch_file(agent, [
        (
            'import { n as markAuthProfileSuccess } from "./profiles-BUjEFB3m.mjs";\n',
            'import { n as markAuthProfileSuccess } from "./profiles-BUjEFB3m.mjs";\n'
            f'import {{ axleOauthTurn }} from "./{MODULE}"; {MARKER}\n',
        ),
        (
            "\tconst successStarted = Date.now();\n"
            "\tconst bookkeeping = markAuthProfileSuccess({\n"
            "\t\tstore: input.profileStore,\n"
            "\t\tprovider: successProvider,\n"
            "\t\tmodelId: input.modelId,\n"
            "\t\tprofileId: successProfileId,\n"
            "\t\tagentDir: input.agentDir\n"
            "\t}).then(() => {\n",
            "\tconst successStarted = Date.now();\n"
            "\tconst axleCred = input.profileStore.profiles[successProfileId];\n"
            f"\tconst axleTurn = (axleCred?.type === \"oauth\" || axleCred?.type === \"token\") ? axleOauthTurn(input.agentId, input.usage) : null; {MARKER}\n"
            "\tconst bookkeeping = markAuthProfileSuccess({\n"
            "\t\tstore: input.profileStore,\n"
            "\t\tprovider: successProvider,\n"
            "\t\tmodelId: input.modelId,\n"
            "\t\tprofileId: successProfileId,\n"
            "\t\tagentDir: input.agentDir,\n"
            "\t\t...axleTurn ? { axleTurn } : {}\n"
            "\t}).then(() => {\n",
        ),
        (
            "\t\tmarkEmbeddedRunAuthProfileSuccess({\n"
            "\t\t\tauthProfileStateMode: input.runParams.authProfileStateMode,\n"
            "\t\t\tprofileId: input.authProfileId,\n"
            "\t\t\tprofileStore: input.profileFailureStore,\n"
            "\t\t\tprovider: input.provider,\n"
            "\t\t\tmodelId: input.modelId,\n"
            "\t\t\tagentDir: input.runParams.agentDir,\n"
            "\t\t\trunId: input.runParams.runId,\n"
            "\t\t\tsessionId: input.runParams.sessionId\n"
            "\t\t});\n",
            "\t\tmarkEmbeddedRunAuthProfileSuccess({\n"
            "\t\t\tauthProfileStateMode: input.runParams.authProfileStateMode,\n"
            "\t\t\tprofileId: input.authProfileId,\n"
            "\t\t\tprofileStore: input.profileFailureStore,\n"
            "\t\t\tprovider: input.provider,\n"
            "\t\t\tmodelId: input.modelId,\n"
            "\t\t\tagentDir: input.runParams.agentDir,\n"
            "\t\t\trunId: input.runParams.runId,\n"
            "\t\t\tsessionId: input.runParams.sessionId,\n"
            f"\t\t\tagentId: input.runParams.agentId, {MARKER}\n"
            "\t\t\tusage: input.agentMeta?.lastCallUsage ?? input.agentMeta?.usage\n"
            "\t\t});\n",
        ),
    ], args.mode)

    status = find_one(args.dist, "models-auth-status-*.js", must_contain="function readModelAuthStatusFacts(snapshot, refresh, now) {")
    patch_file(status, [
        (
            'import { c as resolveUsageProviderId, o as providerUsageLabel } from "./provider-usage.shared-CksXGFVr.mjs";\n',
            'import { c as resolveUsageProviderId, o as providerUsageLabel } from "./provider-usage.shared-CksXGFVr.mjs";\n'
            f'import {{ axleProjectProfile }} from "./{MODULE}"; {MARKER}\n',
        ),
        (
            "\t\t\t\t\t\tif (logoutProfileIds.has(prof.profileId)) profile.logoutSupported = true;\n",
            "\t\t\t\t\t\tif (logoutProfileIds.has(prof.profileId)) profile.logoutSupported = true;\n"
            f"\t\t\t\t\t\tObject.assign(profile, axleProjectProfile(store.usageStats?.[prof.profileId], prov.provider)); {MARKER}\n",
        ),
    ], args.mode)

    lifecycle = find_one(args.dist, "sdk-*.js", must_contain="function handleAgentEnd")
    patch_file(lifecycle, [
        (
            'import { n as classifyAssistantFailoverReason } from "./assistant-message-failures-BgEWsnMi.mjs";\n',
            'import { n as classifyAssistantFailoverReason } from "./assistant-message-failures-BgEWsnMi.mjs";\n'
            f'import {{ noteQuotaText as axleNoteQuotaText }} from "./{MODULE}"; {MARKER}\n',
        ),
        (
            "\t\tconst failoverReason = classifyAssistantFailoverReason(lastAssistant, { providerOwner: ctx.params.providerOwner ?? null });\n",
            "\t\tconst failoverReason = classifyAssistantFailoverReason(lastAssistant, { providerOwner: ctx.params.providerOwner ?? null });\n"
            f"\t\taxleNoteQuotaText(lastAssistant?.provider, lastAssistant?.errorMessage); {MARKER}\n",
        ),
    ], args.mode)

    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
