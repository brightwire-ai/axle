#!/usr/bin/env python3
"""Graceful subscription-quota fallback (Casey, 2026-10-07).

Hub and spokes use up the xAI and OpenAI subscription quota every week by
design, then fall back to litellm/default. openclaw@2026.9.5 treats that as
an error path:

1. A billing/quota disable lasts 10 minutes (doubling to 24 h), and the
   primary model is probed again during the window, so every turn can try
   the exhausted provider again.
2. Each failed provider attempt logs `embedded run agent end isError=true`
   at warn level.
3. A revoked OAuth sign-in (OpenAI "invalidated oauth token") is ordinary
   `auth` with a 30 s to 5 min cooldown, so it is retried all day and nobody
   is asked to sign in again.

This patch:

- billing (quota/credit exhausted): disables the profile whose credential
  was queried until the reset named by that profile's usage or status
  snapshot when the snapshot has an exhausted window. Another account on
  the same provider is left alone. With no reported reset the window is
  upstream's own backoff: there is no weekly-clock fallback, so a profile
  whose snapshot never named a reset re-checks soon instead of sitting out
  until Monday. A reset that has passed re-checks on the short backoff,
  and a stored billing Monday pin is cleared the next time that profile's
  snapshot is read without an exhausted window. The same rule applies
  to OpenAI wham windows: a billing disable is not left running past the
  wham blockedUntil. Stops the primary-model probe during that window
  (AXLE_BILLING_PROBE=1 restores upstream probing).
- classifies "invalidated oauth token" / revoked refresh tokens as
  auth_permanent, and disables that profile until the credential changes
  (a new sign-in) or 30 days pass.
- logs a quota failover at info as "subscription exhausted -> fallback",
  with structured event subscription_exhausted_fallback, isError false, and
  no assistant_error tag. Other failovers stay warn with the original event,
  tags, and isError true.
- on the first transition into auth_permanent (deduplicated by the persisted
  disable window, so restarts and repeat failures do not re-alert), POSTs one
  message to AXLE_SIGNIN_ALERT_WEBHOOK (Mattermost incoming webhook for
  #hub-alerts). Unset = no alert, log only.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import find_one, parse_args, replace_once  # noqa: E402

MARKER = "/* axle subscription-quota-cooldown */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-subscription-reset.mjs"

# 1. Revoked OAuth tokens are permanent until someone signs in again.
OLD_PERM = 'const HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [\n'
NEW_PERM = (
    'const HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [\n'
    f'\t{MARKER}\n'
    '\t/invalidated oauth token/i,\n'
    '\t/refresh[_ ]token (?:has been |was )?(?:revoked|invalidated)/i,\n'
)

# 2. Disable windows: billing until the reported reset, auth_permanent until re-sign-in.
OLD_DISABLE = (
    "\tconst recomputedUntil = resolveUsageWindowUntil(params.now, backoffMs);\n"
    "\tupdatedStats[window] = typeof existingUntil === \"number\" && Number.isFinite(existingUntil) && existingUntil > params.now ? existingUntil : recomputedUntil;\n"
    "\tif (disabledFailureReason) updatedStats.disabledReason = disabledFailureReason;\n"
)
NEW_DISABLE = (
    "\tconst axleUpstreamUntil = resolveUsageWindowUntil(params.now, backoffMs);\n"
    "\tconst axleReported = params.axleReportedResetMs;\n"
    f"\tconst recomputedUntil = disabledFailureReason ? axleDisabledUntil(disabledFailureReason, params.now, axleUpstreamUntil, axleReported) : axleUpstreamUntil; {MARKER}\n"
    "\tupdatedStats[window] = disabledFailureReason === \"billing\" && typeof axleReported === \"number\" && Number.isFinite(axleReported) ? recomputedUntil : (typeof existingUntil === \"number\" && Number.isFinite(existingUntil) && existingUntil > params.now ? existingUntil : recomputedUntil);\n"
    "\tif (disabledFailureReason) {\n"
    "\t\tupdatedStats.disabledReason = disabledFailureReason;\n"
    "\t\tif (disabledFailureReason === \"auth_permanent\" && params.axleCredentialStamp !== void 0) updatedStats.axleCredentialStamp = params.axleCredentialStamp;\n"
    "\t}\n"
)
OLD_COMPUTE_HEAD = "function computeNextProfileUsageStats(params) {\n"
NEW_COMPUTE_HEAD = (
    "function axleDisabledUntil(reason, now, upstreamUntil, reportedResetMs) {\n"
    "\tif (reason === \"billing\") {\n"
    "\t\tif (typeof reportedResetMs === \"number\" && Number.isFinite(reportedResetMs)) return reportedResetMs > now ? reportedResetMs : upstreamUntil;\n"
    "\t\treturn upstreamUntil;\n"
    "\t}\n"
    "\tif (reason === \"auth_permanent\") return Math.max(upstreamUntil, now + 30 * 864e5);\n"
    "\treturn upstreamUntil;\n"
    "}\n"
    "function axleCredentialStampOf(profile) {\n"
    "\tif (!profile) return void 0;\n"
    "\treturn `${profile.type ?? \"\"}:${profile.expires ?? \"\"}:${profile.updatedAt ?? \"\"}`;\n"
    "}\n"
    f"{MARKER}\n"
    "function computeNextProfileUsageStats(params) {\n"
)
# Pass the credential stamp into compute and alert once on the auth_permanent transition.
OLD_CALL = (
    "\tconst computed = computeNextProfileUsageStats({\n"
    "\t\texisting,\n"
    "\t\tnow,\n"
    "\t\treason,\n"
    "\t\tmodelId,\n"
    "\t\tretryAfterMs\n"
    "\t});\n"
)
NEW_CALL = (
    "\tconst computed = computeNextProfileUsageStats({\n"
    "\t\texisting,\n"
    "\t\tnow,\n"
    "\t\treason,\n"
    "\t\tmodelId,\n"
    "\t\tretryAfterMs,\n"
    f"\t\taxleCredentialStamp: axleCredentialStampOf(profile), {MARKER}\n"
    "\t\taxleReportedResetMs: input.axleReportedResetMs\n"
    "\t});\n"
)
OLD_REDUCTION_IMPORT = 'import { r as normalizeProviderId } from "./provider-id-D1VImdKk.mjs";\n'
NEW_REDUCTION_IMPORT = (
    OLD_REDUCTION_IMPORT
    + f'import {{ clampBillingDisabledUntil as axleClampBillingDisabledUntil }} from "./{MODULE}"; {MARKER}\n'
)
OLD_USAGE_IMPORT = 'import { C as updateAuthProfileStoreWithLock, g as loadAuthProfileStoreWithoutExternalProfilesAsync, y as resolvePersistedAuthProfileOwnerAgentDirAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
NEW_USAGE_IMPORT = (
    OLD_USAGE_IMPORT
    + 'import { t as redactIdentifier } from "./node-crypto-BG4u3UnX.mjs";\n'
    # openclaw@2026.10.35 usage-*.mjs already imports cancelUnreadResponseBody (upstream line 24);
    # a second import is a duplicate declaration and the gateway refuses to start.
    + f'import {{ peekProfileReset as axlePeekProfileReset }} from "./{MODULE}"; {MARKER}\n'
)
OLD_USAGE_PERSIST = (
    "\t\t\treturn persist({\n"
    "\t\t\t\tkind: \"failure\",\n"
    "\t\t\t\texpectedProfile: profile,\n"
    "\t\t\t\tobservedAt,\n"
    "\t\t\t\treason,\n"
)
NEW_USAGE_PERSIST = (
    "\t\t\tif (reason === \"auth_permanent\" && !(observed?.usageStats?.disabledReason === \"auth_permanent\" && typeof observed.usageStats.disabledUntil === \"number\" && observed.usageStats.disabledUntil > observedAt && observed.usageStats.axleCredentialStamp === axleCredentialStampOfUsage(profile))) axleSigninAlert({ provider: profile.provider, profileRef: redactIdentifier(profileId) });\n"
    "\t\t\treturn persist({\n"
    "\t\t\t\tkind: \"failure\",\n"
    "\t\t\t\texpectedProfile: profile,\n"
    "\t\t\t\tobservedAt,\n"
    "\t\t\t\taxleReportedResetMs: axlePeekProfileReset(profileId, observedAt),\n"
    "\t\t\t\treason,\n"
)
OLD_USAGE_LOG_HEAD = 'const authProfileUsageLog = createSubsystemLogger("agent/embedded");\n'
NEW_USAGE_LOG_HEAD = (
    OLD_USAGE_LOG_HEAD
    + "function axleCredentialStampOfUsage(profile) {\n"
    + "\tif (!profile) return void 0;\n"
    + "\treturn `${profile.type ?? \"\"}:${profile.expires ?? \"\"}:${profile.updatedAt ?? \"\"}`;\n"
    + "}\n"
    + "function axleSigninAlert(params) {\n"
    + "\tconst url = process.env.AXLE_SIGNIN_ALERT_WEBHOOK;\n"
    + "\tconst tenant = process.env.AXLE_TENANT ?? process.env.AXLE_TENANT_ID ?? \"gateway\";\n"
    + "\tconst text = `:key: **${tenant}**: ${params.provider} sign-in was revoked (profile ${params.profileRef}). Agents are skipping ${params.provider} and using the fallback models. Please sign in again: \\`openclaw models auth login --provider ${params.provider}\\`.`;\n"
    + "\tauthProfileUsageLog.info(`subscription sign-in required: provider=${params.provider} profile=${params.profileRef} alert=${url ? \"sent\" : \"no-webhook\"}`);\n"
    + "\tif (!url) return;\n"
    + "\ttry { fetch(url, { method: \"POST\", headers: { \"content-type\": \"application/json\" }, body: JSON.stringify({ text }) }).then(cancelUnreadResponseBody, () => {}); } catch {}\n"
    + "}\n"
)
OLD_WHAM = (
    "\tif (params.whamResult.blockedUntil) return {\n"
    "\t\t...params.computed,\n"
    "\t\tlastProbeAt: params.now,\n"
    "\t\tblockedUntil: Math.max(existingActiveBlockedUntil, params.whamResult.blockedUntil),\n"
    "\t\tblockedReason: \"subscription_limit\",\n"
)
NEW_WHAM = (
    "\tif (params.whamResult.blockedUntil) return {\n"
    "\t\t...params.computed,\n"
    "\t\tlastProbeAt: params.now,\n"
    "\t\tblockedUntil: Math.max(existingActiveBlockedUntil, params.whamResult.blockedUntil),\n"
    "\t\tdisabledUntil: axleClampBillingDisabledUntil(params.computed, Math.max(existingActiveBlockedUntil, params.whamResult.blockedUntil)),\n"
    "\t\tblockedReason: \"subscription_limit\",\n"
)
OLD_STATUS_IMPORT = 'import { c as ensureAuthProfileStoreWithoutExternalProfilesAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
NEW_STATUS_IMPORT = (
    OLD_STATUS_IMPORT
    + f'import {{ C as axleUpdateAuthProfileStoreWithLock }} from "./store-runtime-DmqEbTnz.mjs"; {MARKER}\n'
    + f'import {{ planResetUpdates as axlePlanResetUpdates, applyResetPlans as axleApplyResetPlans, entriesFromUsageMap as axleEntriesFromUsageMap, clearProfileCooldown as axleClearProfileCooldown, forgetProfileReset as axleForgetProfileReset }} from "./{MODULE}";\n'
)
OLD_STATUS_USAGE = (
    "\t\t\tconst usageByProvider = readProviderUsageStaleWhileRevalidate({\n"
    "\t\t\t\tagentId,\n"
    "\t\t\t\tagentDir,\n"
    "\t\t\t\tauthStore: providerUsageRuntime.store,\n"
    "\t\t\t\tconfigRef: cfg,\n"
    "\t\t\t\tcredentialKey: providerUsageRuntime.credentialKey,\n"
    "\t\t\t\tforceRefresh: refreshRequested,\n"
    "\t\t\t\tproviderIds: usageProviderIds,\n"
    "\t\t\t\tnow\n"
    "\t\t\t});\n"
)
NEW_STATUS_USAGE = (
    "\t\t\tconst usageByProvider = readProviderUsageStaleWhileRevalidate({\n"
    "\t\t\t\tagentId,\n"
    "\t\t\t\tagentDir,\n"
    "\t\t\t\tauthStore: providerUsageRuntime.store,\n"
    "\t\t\t\tconfigRef: cfg,\n"
    "\t\t\t\tcredentialKey: providerUsageRuntime.credentialKey,\n"
    "\t\t\t\tforceRefresh: refreshRequested,\n"
    "\t\t\t\tproviderIds: usageProviderIds,\n"
    "\t\t\t\tnow\n"
    "\t\t\t});\n"
    "\t\t\t{\n"
    "\t\t\t\tconst axleEntries = axleEntriesFromUsageMap(usageByProvider);\n"
    f"\t\t\t\tconst axlePlans = axlePlanResetUpdates(store, axleEntries, now); {MARKER}\n"
    "\t\t\t\taxleApplyResetPlans(store, axlePlans);\n"
    "\t\t\t\tif (axlePlans.length && agentDir) axleUpdateAuthProfileStoreWithLock({ agentDir, updater: (fresh) => axleApplyResetPlans(fresh, axlePlanResetUpdates(fresh, axleEntries, Date.now())) }).catch(() => {});\n"
    "\t\t\t}\n"
)
OLD_REFRESH = "\t\tconst usage = retainLastGoodOnTimeout(freshUsage, params.lastGood);\n"
NEW_REFRESH = (
    "\t\tconst usage = retainLastGoodOnTimeout(freshUsage, params.lastGood);\n"
    f"\t\tif (params.agentDir) axleUpdateAuthProfileStoreWithLock({{ agentDir: params.agentDir, updater: (fresh) => axleApplyResetPlans(fresh, axlePlanResetUpdates(fresh, axleEntriesFromSummary(usage), Date.now())) }}).catch(() => {{}}); {MARKER}\n"
)
OLD_USAGE_MAP = "\t\t...snap.accountEmail ? { accountEmail: snap.accountEmail } : {}\n"
NEW_USAGE_MAP = (
    "\t\t...snap.accountEmail ? { accountEmail: snap.accountEmail } : {},\n"
    f"\t\t...snap.profileId ? {{ profileId: snap.profileId }} : {{}} {MARKER}\n"
)
OLD_CACHE_IMPORT = 'import { i as ensureAuthProfileStoreAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
NEW_CACHE_IMPORT = (
    OLD_CACHE_IMPORT
    + f'import {{ C as axleUpdateAuthProfileStoreWithLock }} from "./store-runtime-DmqEbTnz.mjs"; {MARKER}\n'
    + f'import {{ planResetUpdates as axlePlanResetUpdates, applyResetPlans as axleApplyResetPlans, entriesFromSummary as axleEntriesFromSummary }} from "./{MODULE}";\n'
)

# 3. A new sign-in (credential stamp changed) ends the auth_permanent window.
OLD_INCOOLDOWN = (
    "\tconst ts = now ?? Date.now();\n"
    "\tif (shouldBypassModelScopedCooldown(stats, ts, forModel)) return false;\n"
)
NEW_INCOOLDOWN = (
    "\tconst ts = now ?? Date.now();\n"
    f"\tif (stats.disabledReason === \"auth_permanent\" && stats.axleCredentialStamp !== void 0 && stats.axleCredentialStamp !== `${{store.profiles[profileId]?.type ?? \"\"}}:${{store.profiles[profileId]?.expires ?? \"\"}}:${{store.profiles[profileId]?.updatedAt ?? \"\"}}` && !(typeof stats.cooldownUntil === \"number\" && stats.cooldownUntil > ts) && !(typeof stats.blockedUntil === \"number\" && stats.blockedUntil > ts)) return false; {MARKER}\n"
    "\tif (shouldBypassModelScopedCooldown(stats, ts, forModel)) return false;\n"
)

# 4. No primary probe while a billing disable is active.
OLD_PROBE = (
    "\tif (!(inferredReason === \"billing\" ? params.isPrimary && shouldProbe :"
)
NEW_PROBE = (
    f"\tif (!(inferredReason === \"billing\" ? params.isPrimary && shouldProbe && process.env.AXLE_BILLING_PROBE === \"1\" : {MARKER}"
)

# 5. Quota failover logs at info, not as an agent error. The structured
# entry (event, tags, isError) follows the same axleQuotaFallback split so a
# billing/rate_limit failover is not tagged assistant_error. The warn branch
# keeps the upstream event, tags, and isError:true.
OLD_LOGOUT = '\t"models.authLogout": async ({ params, respond, context }) => {\n'
NEW_LOGOUT = (
    '\t"models.authClearCooldown": async ({ params, respond, context }) => {\n'
    '\t\tconst profileId = typeof params?.profileId === "string" ? params.profileId.trim() : "";\n'
    '\t\tif (!profileId) {\n'
    '\t\t\trespond(false, void 0, errorShape(ErrorCodes.INVALID_REQUEST, "profileId is required"));\n'
    '\t\t\treturn;\n'
    '\t\t}\n'
    '\t\tawait respondUnavailableOnThrow(respond, async () => {\n'
    '\t\t\tconst cfg = context.getRuntimeConfig();\n'
    '\t\t\tconst scope = resolveModelAuthAgentScope(cfg, params.agentId);\n'
    '\t\t\tif (!scope.ok) {\n'
    '\t\t\t\trespond(false, void 0, scope.error);\n'
    '\t\t\t\treturn;\n'
    '\t\t\t}\n'
    '\t\t\tlet found = false;\n'
    '\t\t\tlet cleared = false;\n'
    '\t\t\tconst updated = await axleUpdateAuthProfileStoreWithLock({\n'
    '\t\t\t\tagentDir: scope.agentDir,\n'
    '\t\t\t\tupdater: (store) => {\n'
    '\t\t\t\t\tif (!store?.profiles?.[profileId]) return false;\n'
    '\t\t\t\t\tfound = true;\n'
    '\t\t\t\t\tconst result = axleClearProfileCooldown(store.usageStats?.[profileId]);\n'
    '\t\t\t\t\tif (!result.changed) return false;\n'
    '\t\t\t\t\tstore.usageStats = { ...store.usageStats, [profileId]: result.stats };\n'
    '\t\t\t\t\tcleared = true;\n'
    '\t\t\t\t\treturn true;\n'
    '\t\t\t\t}\n'
    '\t\t\t});\n'
    '\t\t\tif (updated === null) throw new Error("auth store update failed");\n'
    '\t\t\tif (!found) {\n'
    '\t\t\t\trespond(false, void 0, errorShape(ErrorCodes.INVALID_REQUEST, "unknown auth profile"));\n'
    '\t\t\t\treturn;\n'
    '\t\t\t}\n'
    '\t\t\taxleForgetProfileReset(profileId);\n'
    '\t\t\tconst warning = await refreshAfterCredentialMutation(context, scope.agentId);\n'
    '\t\t\trespond(true, { cleared, ...warning ? { warning } : {} }, void 0);\n'
    '\t\t});\n'
    '\t},\n'
    '\t"models.authLogout": async ({ params, respond, context }) => {\n'
)
OLD_SCOPE = (
    '\t\t"models.authLogout",\n'
    '\t\t"models-auth-status",\n'
    '\t\t"operator.admin",\n'
    '\t\t"<=2026.7",\n'
    '\t\tCONTROL_PLANE_WRITE\n'
    '\t],\n'
)
NEW_SCOPE = (
    OLD_SCOPE
    + '\t[\n'
    + '\t\t"models.authClearCooldown",\n'
    + '\t\t"models-auth-status",\n'
    + '\t\t"operator.admin",\n'
    + '\t\t"<=2026.7",\n'
    + f'\t\tCONTROL_PLANE_WRITE {MARKER}\n'
    + '\t],\n'
)
OLD_OAUTH_RETURN = (
    '\t\t\treturn {\n'
    '\t\t\t\tprovider: params.provider,\n'
    '\t\t\t\ttoken: resolved.apiKey,\n'
    '\t\t\t\t...credential.type === "oauth" && credential.authFlow ? { authFlow: credential.authFlow } : {},\n'
)
NEW_OAUTH_RETURN = (
    '\t\t\treturn {\n'
    '\t\t\t\tprovider: params.provider,\n'
    '\t\t\t\ttoken: resolved.apiKey,\n'
    '\t\t\t\tauthProfileId: profileId,\n'
    '\t\t\t\t...credential.type === "oauth" && credential.authFlow ? { authFlow: credential.authFlow } : {},\n'
)
OLD_PLUGIN_TOKEN = (
    '\treturn {\n'
    '\t\ttoken: auth.token,\n'
    '\t\t...auth.authFlow ? { authFlow: auth.authFlow } : {},\n'
)
NEW_PLUGIN_TOKEN = (
    '\treturn {\n'
    '\t\ttoken: auth.token,\n'
    '\t\t...auth.authProfileId ? { authProfileId: auth.authProfileId } : {},\n'
    '\t\t...auth.authFlow ? { authFlow: auth.authFlow } : {},\n'
)
OLD_FETCH = (
    '\t\t\tif (!auth) return;\n'
    '\t\t\treturn await resolveProviderUsageSnapshotWithPlugin({\n'
)
NEW_FETCH = (
    '\t\t\tif (!auth) return;\n'
    '\t\t\tconst axleSnapshot = await resolveProviderUsageSnapshotWithPlugin({\n'
)
OLD_FETCH_END = (
    '\t\t\t}) ?? {\n'
    '\t\t\t\tprovider: auth.provider,\n'
    '\t\t\t\tdisplayName: providerUsageLabel(auth.provider) ?? auth.provider,\n'
    '\t\t\t\twindows: [],\n'
    '\t\t\t\terror: "Unsupported provider"\n'
    '\t\t\t};\n'
)
NEW_FETCH_END = (
    '\t\t\t}) ?? {\n'
    '\t\t\t\tprovider: auth.provider,\n'
    '\t\t\t\tdisplayName: providerUsageLabel(auth.provider) ?? auth.provider,\n'
    '\t\t\t\twindows: [],\n'
    '\t\t\t\terror: "Unsupported provider"\n'
    '\t\t\t};\n'
    '\t\t\tif (axleSnapshot && typeof axleSnapshot === "object") {\n'
    '\t\t\t\tif (!axleSnapshot.profileId && typeof auth.authProfileId === "string") axleSnapshot.profileId = auth.authProfileId;\n'
    '\t\t\t\tif (!axleSnapshot.accountEmail && typeof auth.email === "string") axleSnapshot.accountEmail = auth.email;\n'
    '\t\t\t}\n'
    f'\t\t\treturn axleSnapshot; {MARKER}\n'
)
OLD_ACTIVATE_IMPORT = 'import { f as loadAuthProfileStoreForRuntimeAsync, g as loadAuthProfileStoreWithoutExternalProfilesAsync, y as resolvePersistedAuthProfileOwnerAgentDirAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
NEW_ACTIVATE_IMPORT = (
    OLD_ACTIVATE_IMPORT
    + f'import {{ clearProfileCooldown as axleClearProfileCooldown }} from "./{MODULE}"; {MARKER}\n'
)
OLD_ACTIVATE_WRITE = '\t\t\t\tprepared.store.profiles[params.profileId] = structuredClone(next);\n'
NEW_ACTIVATE_WRITE = (
    '\t\t\t\tprepared.store.profiles[params.profileId] = structuredClone(next);\n'
    '\t\t\t\t{\n'
    '\t\t\t\t\tconst axleCleared = axleClearProfileCooldown(prepared.store.usageStats?.[params.profileId]);\n'
    '\t\t\t\t\tif (axleCleared.changed) {\n'
    '\t\t\t\t\t\tprepared.store.usageStats = { ...prepared.store.usageStats, [params.profileId]: axleCleared.stats };\n'
    '\t\t\t\t\t}\n'
    '\t\t\t\t}\n'
)
OLD_ACTIVATE_OK = (
    '\t\treturn {\n'
    '\t\t\tok: true,\n'
    '\t\t\tmodelRef: staged.modelRef,\n'
    '\t\t\t...staged.modelTarget ? { modelTarget: staged.modelTarget } : {},\n'
    '\t\t\tlatencyMs: verification.latencyMs,\n'
    '\t\t\tlines\n'
    '\t\t};\n'
)
NEW_ACTIVATE_OK = (
    '\t\tif (staged.authProfileId) {\n'
    '\t\t\ttry {\n'
    '\t\t\t\tawait axleUpdateAuthProfileStoreWithLock({\n'
    '\t\t\t\t\tagentDir: ctx.agentDir,\n'
    '\t\t\t\t\tupdater: (store) => {\n'
    '\t\t\t\t\t\taxleForgetProfileReset(staged.authProfileId);\n'
    '\t\t\t\t\t\tconst axleCleared = axleClearProfileCooldown(store.usageStats?.[staged.authProfileId]);\n'
    '\t\t\t\t\t\tif (!axleCleared.changed) return false;\n'
    '\t\t\t\t\t\tstore.usageStats = { ...store.usageStats, [staged.authProfileId]: axleCleared.stats };\n'
    '\t\t\t\t\t\treturn true;\n'
    '\t\t\t\t\t}\n'
    '\t\t\t\t});\n'
    '\t\t\t} catch {}\n'
    '\t\t}\n'
    '\t\treturn {\n'
    '\t\t\tok: true,\n'
    '\t\t\tmodelRef: staged.modelRef,\n'
    '\t\t\t...staged.modelTarget ? { modelTarget: staged.modelTarget } : {},\n'
    '\t\t\tlatencyMs: verification.latencyMs,\n'
    '\t\t\tlines\n'
    '\t\t};\n'
)
OLD_SETUP_IMPORT = 'import { g as loadAuthProfileStoreWithoutExternalProfilesAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
NEW_SETUP_IMPORT = (
    'import { C as axleUpdateAuthProfileStoreWithLock, g as loadAuthProfileStoreWithoutExternalProfilesAsync } from "./store-runtime-DmqEbTnz.mjs";\n'
    f'import {{ clearProfileCooldown as axleClearProfileCooldown, forgetProfileReset as axleForgetProfileReset }} from "./{MODULE}"; {MARKER}\n'
)
OLD_CLI = '\tauth.command("logout").description("Remove a saved auth profile (see `models auth list` for ids)")'
NEW_CLI = (
    '\tauth.command("clear-cooldown").description("Clear one saved profile\'s billing, rate-limit, or sign-in cooldown").argument("<profileId>", "Auth profile id from models auth list").option("--agent <id>", "Agent id (default: configured default agent)").action(async (profileId, opts, command) => {\n'
    '\t\tconst id = String(profileId ?? "").trim();\n'
    '\t\tif (!id) throw new Error("Missing profile id. Run `openclaw models auth list` to see saved profile ids.");\n'
    '\t\tawait withModelsRuntime(async ({ defaultRuntime, resolveModelAgentOption }) => {\n'
    '\t\t\tconst agent = resolveModelAgentOption(command, opts);\n'
    '\t\t\tconst { r: callGateway } = await import("./call-I-Gzl1TZ.mjs");\n'
    '\t\t\tconst result = await callGateway({\n'
    '\t\t\t\tmethod: "models.authClearCooldown",\n'
    '\t\t\t\tparams: { profileId: id, ...agent ? { agentId: agent } : {} },\n'
    '\t\t\t\ttimeoutMs: 2e4\n'
    '\t\t\t});\n'
    '\t\t\tdefaultRuntime.log(result?.cleared ? "Cleared that profile\'s cooldown." : "That profile had no cooldown stored.");\n'
    '\t\t});\n'
    '\t});\n'
    f'\t{MARKER}\n'
    '\tauth.command("logout").description("Remove a saved auth profile (see `models auth list` for ids)")'
)
OLD_LOG = '\t\tctx.log.warn("embedded run agent end", {\n'
NEW_LOG = (
    '\t\tconst axleQuotaFallback = failoverReason === "billing" || failoverReason === "rate_limit"; ' + MARKER + '\n'
    '\t\tctx.log[axleQuotaFallback ? "info" : "warn"](axleQuotaFallback ? "subscription exhausted \u2192 fallback" : "embedded run agent end", {\n'
)
OLD_LOG_EVENT = '\t\t\tevent: "embedded_run_agent_end",\n'
NEW_LOG_EVENT = '\t\t\tevent: axleQuotaFallback ? "subscription_exhausted_fallback" : "embedded_run_agent_end",\n'
OLD_LOG_TAGS = (
    "\t\t\ttags: [\n"
    "\t\t\t\t\"error_handling\",\n"
    "\t\t\t\t\"lifecycle\",\n"
    "\t\t\t\t\"agent_end\",\n"
    "\t\t\t\t\"assistant_error\"\n"
    "\t\t\t],\n"
)
NEW_LOG_TAGS = (
    "\t\t\ttags: axleQuotaFallback ? [\n"
    "\t\t\t\t\"lifecycle\",\n"
    "\t\t\t\t\"agent_end\",\n"
    "\t\t\t\t\"subscription_fallback\"\n"
    "\t\t\t] : [\n"
    "\t\t\t\t\"error_handling\",\n"
    "\t\t\t\t\"lifecycle\",\n"
    "\t\t\t\t\"agent_end\",\n"
    "\t\t\t\t\"assistant_error\"\n"
    "\t\t\t],\n"
)
OLD_LOG_ISERROR = "\t\t\trunId: ctx.params.runId,\n\t\t\tisError: true,\n"
NEW_LOG_ISERROR = "\t\t\trunId: ctx.params.runId,\n\t\t\tisError: axleQuotaFallback ? false : true,\n"
OLD_LOG_MSG = "\t\t\tconsoleMessage: `embedded run agent end: runId=${safeRunId} isError=true model="
NEW_LOG_MSG = "\t\t\tconsoleMessage: `${axleQuotaFallback ? \"subscription exhausted \u2192 fallback\" : \"embedded run agent end\"}: runId=${safeRunId} isError=${axleQuotaFallback ? \"false\" : \"true\"} reason=${failoverReason ?? \"none\"} model="


def patch_anchors(path: str, pairs: list[tuple[str, str]], mode: str) -> None:
    src = open(path, encoding="utf-8").read()
    name = os.path.basename(path)
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    for old, _new in pairs:
        found = src.count(old)
        if found != 1:
            print(f"ERROR: anchor count {found} in {name}: {old[:70]!r}", file=sys.stderr)
            sys.exit(1)
    if mode == "check":
        print(f"  anchor ok: {name}")
        return
    for old, new in pairs:
        src = src.replace(old, new, 1)
    open(path, "w", encoding="utf-8").write(src)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("graceful subscription-quota fallback")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        print(f"ERROR: missing {module_src}", file=sys.stderr)
        sys.exit(1)
    pats = find_one(args.dist, "message-patterns-*.js", must_contain="HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [")
    replace_once(pats, OLD_PERM, NEW_PERM, MARKER, args.mode)
    reduction = find_one(args.dist, "usage-reduction-*.js", must_contain="function computeNextProfileUsageStats")
    patch_anchors(reduction, [
        (OLD_REDUCTION_IMPORT, NEW_REDUCTION_IMPORT),
        (OLD_COMPUTE_HEAD, NEW_COMPUTE_HEAD),
        (OLD_DISABLE, NEW_DISABLE),
        (OLD_CALL, NEW_CALL),
        (OLD_WHAM, NEW_WHAM),
    ], args.mode)
    usage = find_one(args.dist, "usage-*.js", must_contain='const authProfileUsageLog = createSubsystemLogger("agent/embedded");')
    patch_anchors(usage, [
        (OLD_USAGE_IMPORT, NEW_USAGE_IMPORT),
        (OLD_USAGE_LOG_HEAD, NEW_USAGE_LOG_HEAD),
        (OLD_USAGE_PERSIST, NEW_USAGE_PERSIST),
    ], args.mode)
    status = find_one(args.dist, "models-auth-status-*.js", must_contain="function readModelAuthStatusFacts(snapshot, refresh, now) {")
    patch_anchors(status, [
        (OLD_STATUS_IMPORT, NEW_STATUS_IMPORT),
        (OLD_STATUS_USAGE, NEW_STATUS_USAGE),
        (OLD_LOGOUT, NEW_LOGOUT),
    ], args.mode)
    cache = find_one(args.dist, "models-auth-status-usage-cache-*.js", must_contain="function scheduleProviderUsageRefresh")
    patch_anchors(cache, [
        (OLD_CACHE_IMPORT, NEW_CACHE_IMPORT),
        (OLD_REFRESH, NEW_REFRESH),
        (OLD_USAGE_MAP, NEW_USAGE_MAP),
    ], args.mode)
    usage_load = find_one(args.dist, "provider-usage.load-*.js", must_contain="async function resolveOAuthToken")
    patch_anchors(usage_load, [
        (OLD_OAUTH_RETURN, NEW_OAUTH_RETURN),
        (OLD_PLUGIN_TOKEN, NEW_PLUGIN_TOKEN),
        (OLD_FETCH, NEW_FETCH),
        (OLD_FETCH_END, NEW_FETCH_END),
    ], args.mode)
    scopes = find_one(args.dist, "core-method-policy-*.js", must_contain='"models.authLogout"')
    replace_once(scopes, OLD_SCOPE, NEW_SCOPE, MARKER, args.mode)
    setup_turn = find_one(args.dist, "setup-inference-turn-*.js", must_contain="async function activateSavedSetupCredential")
    patch_anchors(setup_turn, [
        (OLD_ACTIVATE_IMPORT, NEW_ACTIVATE_IMPORT),
        (OLD_ACTIVATE_WRITE, NEW_ACTIVATE_WRITE),
    ], args.mode)
    setup = find_one(args.dist, "setup-inference-*.js", must_contain="async function activateSetupInference")
    patch_anchors(setup, [
        (OLD_SETUP_IMPORT, NEW_SETUP_IMPORT),
        (OLD_ACTIVATE_OK, NEW_ACTIVATE_OK),
    ], args.mode)
    cli = find_one(args.dist, "models-cli-*.js", must_contain='auth.command("logout")')
    replace_once(cli, OLD_CLI, NEW_CLI, MARKER, args.mode)
    order = find_one(args.dist, "user-model-account-authority-*.js", must_contain="function isProfileInCooldown(store, profileId, now, forModel)")
    replace_once(order, OLD_INCOOLDOWN, NEW_INCOOLDOWN, MARKER, args.mode)
    runner = find_one(args.dist, "model-fallback-runner-*.js", must_contain="function resolveCooldownDecision")
    replace_once(runner, OLD_PROBE, NEW_PROBE, MARKER, args.mode)
    lifecycle = find_one(args.dist, "sdk-*.js", must_contain='"embedded run agent end"')
    src = open(lifecycle, encoding="utf-8").read()
    if MARKER in src:
        print(f"  already applied: {os.path.basename(lifecycle)}")
    else:
        for old in (OLD_LOG, OLD_LOG_EVENT, OLD_LOG_TAGS, OLD_LOG_ISERROR, OLD_LOG_MSG):
            if src.count(old) != 1:
                print(f"ERROR: anchor count {src.count(old)} in {os.path.basename(lifecycle)}: {old[:60]!r}", file=sys.stderr)
                sys.exit(1)
        if args.mode == "apply":
            src = src.replace(OLD_LOG, NEW_LOG, 1).replace(OLD_LOG_EVENT, NEW_LOG_EVENT, 1).replace(OLD_LOG_TAGS, NEW_LOG_TAGS, 1).replace(OLD_LOG_ISERROR, NEW_LOG_ISERROR, 1).replace(OLD_LOG_MSG, NEW_LOG_MSG, 1)
            open(lifecycle, "w", encoding="utf-8").write(src)
            print(f"  patched: {os.path.basename(lifecycle)}")
        else:
            print(f"  anchor ok: {os.path.basename(lifecycle)}")
    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
