#!/usr/bin/env python3
"""Refresh an OAuth profile once on an expired-token HTTP 401 (Model sign-ins, MS12).

openclaw@2026.9.5 `resolveOAuthAccess` returns the stored access token without
a refresh-token exchange when `hasUsableOAuthCredential` is true. That is
true whenever the stored `expires` is more than 5 minutes away
(`DEFAULT_OAUTH_REFRESH_MARGIN_MS`). ChatGPT/Codex can reject that token
sooner. The 401 path `maybeRefreshRuntimeAuthForAuthError` only calls
`refreshRuntimeAuth`, and that no-ops unless `prepareRuntimeAuth` populated
`runtimeAuthState`. The OpenAI Codex plugin has `refreshOAuth` and no
`prepareRuntimeAuth`, so the 401 never reaches `refreshOpenAICodexToken`.

This patch, on an expired-token HTTP 401, and on "invalidated oauth token"
when the profile still has a refresh token:

- calls `resolveApiKeyForProfile({ forceRefresh: true })`, which is OpenClaw's
  own refresh-token exchange (`refreshOAuth` / `refreshOAuthTokenQueued`)
- persists that credential with `upsertAuthProfileWithLock` (the auth-profile
  store, not `openclaw.json`, so `OPENCLAW_CONFIG_READONLY=1` does not throw)
  and copies the saved profile onto the run's in-memory auth store so the
  retry does not keep the rejected access token. The exchange already wrote
  the auth store; a rejected second write still retries with that credential
- retries the same request once (`authRetryPending`). `retried` and the
  module gate stop a second exchange
- on refresh failure, `markAuthProfileFailure` with `auth_permanent`
  (skipped when auth bookkeeping is read-only). A successful exchange is
  not marked `auth_permanent`

A revoked refresh token is not exchanged. `auth_permanent` is not applied
when the exchange succeeds. The gate allows one in-flight refresh per profile
and one forced refresh per profile per 10 minutes.

Nothing token-shaped is logged.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle oauth-expired-refresh */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-oauth-expired-refresh.mjs"

OLD_IMPORT = 'import { n as markAuthProfileFailure, r as markInlineProviderApiKeyFailure } from "./usage-BDqYd000.mjs";\n'


def import_block(oauth_base: str, profiles_base: str) -> str:
    return (
        OLD_IMPORT
        + f'import {{ shouldForceOAuthRefresh as axleShouldForceOAuthRefresh, runForcedOAuthRefresh as axleRunForcedOAuthRefresh }} from "./{MODULE}"; {MARKER}\n'
        + f'import {{ n as axleResolveApiKeyForProfile }} from "./{oauth_base}"; {MARKER}\n'
        + f'import {{ u as axleUpsertAuthProfileWithLock }} from "./{profiles_base}"; {MARKER}\n'
    )

OLD_FN = (
    "\tconst maybeRefreshRuntimeAuthForAuthError = async (errorText, retried) => {\n"
    "\t\tif (retried || classifyFailoverReason(errorText, { provider: params.provider }) !== \"auth\") return false;\n"
    "\t\ttry {\n"
    "\t\t\tif (state.runtimeAuthState) {\n"
    "\t\t\t\tawait refreshRuntimeAuth(\"auth-error\");\n"
    "\t\t\t\tscheduleRuntimeAuthRefresh();\n"
    "\t\t\t} else if (params.provider === \"openai\" && state.lastProfileId && state.apiKeyInfo?.mode === \"oauth\" && state.apiKeyInfo.authFlow === \"chatgpt-token-sharing\" && /\\btoken_expired\\b|\\bauthentication token is expired\\b/iu.test(errorText)) await applyApiKeyInfo(state.lastProfileId, state.profileIndex, true);\n"
    "\t\t\telse return false;\n"
    "\t\t\treturn true;\n"
    "\t\t} catch (error) {\n"
    "\t\t\tif (authSignal.aborted) throw error;\n"
    "\t\t\treturn false;\n"
    "\t\t}\n"
    "\t};\n"
)

NEW_FN = """\tconst maybeRefreshRuntimeAuthForAuthError = async (errorText, retried) => {
\t\tif (!retried && axleShouldForceOAuthRefresh(errorText)) {
\t\t\tconst profileId = state.lastProfileId || params.profileCandidates?.[state.profileIndex];
\t\t\tconst cred = profileId && params.authStore?.profiles ? params.authStore.profiles[profileId] : void 0;
\t\t\tif (cred?.type === "oauth" && typeof cred.refresh === "string" && cred.refresh.trim()) {
\t\t\t\tconst outcome = await axleRunForcedOAuthRefresh(profileId, async () => {
\t\t\t\t\tconst resolved = await axleResolveApiKeyForProfile({
\t\t\t\t\t\tcfg: params.config,
\t\t\t\t\t\tstore: params.authStore,
\t\t\t\t\t\tprofileId,
\t\t\t\t\t\tagentDir: params.agentDir,
\t\t\t\t\t\tforceRefresh: true,
\t\t\t\t\t\tallowProfileFallback: false
\t\t\t\t\t});
\t\t\t\t\tif (!resolved?.apiKey) throw new Error("oauth refresh returned no access token");
\t\t\t\t\tconst next = resolved.credential;
\t\t\t\t\tconst extra = next && typeof next === "object" ? next : {};
\t\t\t\t\tconst merged = { ...cred, ...extra, type: "oauth" };
\t\t\t\t\tif (typeof merged.access !== "string" || !merged.access || typeof merged.refresh !== "string" || !merged.refresh.trim()) throw new Error("oauth refresh returned no access token");
\t\t\t\t\tlet persisted = merged;
\t\t\t\t\ttry {
\t\t\t\t\t\tconst saved = await axleUpsertAuthProfileWithLock({ profileId, credential: merged, agentDir: params.agentDir });
\t\t\t\t\t\tconst savedProfile = saved?.profiles?.[profileId];
\t\t\t\t\t\tif (savedProfile?.type === "oauth" && typeof savedProfile.access === "string" && savedProfile.access) persisted = savedProfile;
\t\t\t\t\t} catch {}
\t\t\t\t\treturn { apiKey: resolved.apiKey, profileId: resolved.profileId ?? profileId, provider: resolved.provider || persisted.provider || cred.provider || params.provider, credential: persisted };
\t\t\t\t}); """ + MARKER + """
\t\t\t\tif (outcome.status === "ok") {
\t\t\t\t\tconst resolved = outcome.value;
\t\t\t\t\tif (params.authStore?.profiles) params.authStore.profiles[profileId] = resolved.credential;
\t\t\t\t\tstate.apiKeyInfo = { ...(state.apiKeyInfo ?? {}), apiKey: resolved.apiKey, profileId: resolved.profileId ?? profileId };
\t\t\t\t\tconst provider = resolved.provider;
\t\t\t\t\ttry { params.authStorage?.setRuntimeApiKey?.(provider, resolved.apiKey); } catch {}
\t\t\t\t\tif (state.runtimeAuthState && typeof resolved.credential?.expires === "number") state.runtimeAuthState = { ...state.runtimeAuthState, expiresAt: resolved.credential.expires };
\t\t\t\t\tparams.log?.info?.(`oauth access token refreshed after 401; retrying once provider=${provider}`);
\t\t\t\t\treturn true;
\t\t\t\t}
\t\t\t\tif (outcome.status === "failed" && params.authProfileStateMode !== "read-only") {
\t\t\t\t\ttry {
\t\t\t\t\t\tawait markAuthProfileFailure({
\t\t\t\t\t\t\tstore: params.authStore,
\t\t\t\t\t\t\tprofileId,
\t\t\t\t\t\t\treason: "auth_permanent",
\t\t\t\t\t\t\tcfg: params.config,
\t\t\t\t\t\t\tagentDir: params.agentDir,
\t\t\t\t\t\t\trunId: params.runId,
\t\t\t\t\t\t\tmodelId: params.modelId
\t\t\t\t\t\t});
\t\t\t\t\t} catch {}
\t\t\t\t\tparams.log?.warn?.(`oauth refresh failed after 401; profile marked auth_permanent provider=${cred.provider || params.provider}`);
\t\t\t\t}
\t\t\t\treturn false;
\t\t\t}
\t\t}
\t\tif (retried || classifyFailoverReason(errorText, { provider: params.provider }) !== "auth") return false;
\t\ttry {
\t\t\tif (state.runtimeAuthState) {
\t\t\t\tawait refreshRuntimeAuth("auth-error");
\t\t\t\tscheduleRuntimeAuthRefresh();
\t\t\t} else if (params.provider === "openai" && state.lastProfileId && state.apiKeyInfo?.mode === "oauth" && state.apiKeyInfo.authFlow === "chatgpt-token-sharing" && /\btoken_expired\b|\bauthentication token is expired\b/iu.test(errorText)) await applyApiKeyInfo(state.lastProfileId, state.profileIndex, true);
\t\t\telse return false;
\t\t\treturn true;
\t\t} catch (error) {
\t\t\tif (authSignal.aborted) throw error;
\t\t\treturn false;
\t\t}
\t};
"""


def main() -> None:
    args = parse_args("force one OAuth refresh on an expired-token 401")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")
    oauth = find_one(
        args.dist,
        "oauth-*.js",
        must_contain="resolveApiKeyForProfile as n",
    )
    profiles = find_one(
        args.dist,
        "profiles-*.js",
        must_contain="upsertAuthProfileWithLock as u",
    )
    agent = find_one(
        args.dist,
        "embedded-agent-*.js",
        must_contain="const maybeRefreshRuntimeAuthForAuthError = async (errorText, retried)",
    )
    oauth_base = os.path.basename(oauth)
    profiles_base = os.path.basename(profiles)
    with open(agent, encoding="utf-8") as agent_file:
        src = agent_file.read()
    name = os.path.basename(agent)
    if "markAuthProfileFailure" not in src or "refreshRuntimeAuth(\"auth-error\")" not in src:
        die(f"auth refresh helpers are not in scope in {name}")
    if MARKER not in src:
        import_line = import_block(oauth_base, profiles_base)
        if src.count(OLD_IMPORT) != 1:
            die(f"import anchor count {src.count(OLD_IMPORT)} in {name}")
        if src.count(OLD_FN) != 1:
            die(f"maybeRefreshRuntimeAuthForAuthError anchor count {src.count(OLD_FN)} in {name}")
        if args.mode == "check":
            print(f"  anchor ok: {name}")
        else:
            src = src.replace(OLD_IMPORT, import_line, 1).replace(OLD_FN, NEW_FN, 1)
            with open(agent, "w", encoding="utf-8") as agent_file:
                agent_file.write(src)
            print(f"  patched: {name}")
    else:
        print(f"  already applied: {name}")
    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
