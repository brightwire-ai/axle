# oauth-expired-refresh

Model sign-ins project, card MS12. Tenant D spoke (2026-10-08):
ChatGPT/Codex device-code sign-in stored an access-token expiry about 10 days
out. The first real turn got HTTP 401 `Your authentication token has expired.
Please try refreshing it.` from the ChatGPT Responses endpoint. The gateway
fell back to LiteLLM and did not exchange the refresh token. Pulse still
showed the profile as signed in.

Hub gateway, image `dev-33e539a` (2026-10-09): `openai:admin@brightwire.ai`
still has a stored expiry of Oct 19, and every OpenAI call returns that same
401. The gateway never refreshes, so every turn falls back to `litellm/default`.

## What openclaw@2026.9.5 does

`resolveOAuthAccess` (`oauth-*.mjs`) returns the stored access token with no
refresh when `hasUsableOAuthCredential` is true. That check treats the token
as usable until `expires` is inside `DEFAULT_OAUTH_REFRESH_MARGIN_MS` (5
minutes), unless the caller passes `forceRefresh`.

`maybeRefreshRuntimeAuthForAuthError` (`embedded-agent-*.mjs`) is the 401
retry hook. It returns immediately when `runtimeAuthState` is null.
`runtimeAuthState` is set only if the provider plugin's `prepareRuntimeAuth`
returns an api key. The OpenAI Codex plugin implements `refreshOAuth`
(`refreshOpenAICodexToken`, a refresh-token grant) and does not implement
`prepareRuntimeAuth`, so this hook never runs for ChatGPT/Codex.

A 401 is not in the transient retry statuses. It is classified `auth` (short
cooldown, `cooldownReason`, not `disabledReason`) unless the message is
`auth_permanent`. OpenAI `invalidated oauth token` is `auth_permanent` via
subscription-quota-cooldown, which skips the profile until a new sign-in.
That message is still worth one refresh-token exchange when a refresh token
is stored: the access token was rejected and the refresh token may still
work. A revoked refresh token is not. The short `auth` cooldown ends before
the next model-auth status report, and `models.authStatus` still says `ok`
because the stored expiry has not passed, so Pulse shows "Signed in".

## Patch

| Hunk | File | Change |
|---|---|---|
| module | `dist/axle-oauth-expired-refresh.mjs` | `shouldForceOAuthRefresh` and a process-wide gate: one in-flight refresh per profile, one forced refresh per profile per 10 minutes |
| hook | `embedded-agent-*.mjs` `maybeRefreshRuntimeAuthForAuthError` | on an expired-token 401, or on `invalidated oauth token`, for an OAuth profile that has a refresh token: `resolveApiKeyForProfile({ forceRefresh: true })`, persist with `upsertAuthProfileWithLock`, copy the saved profile onto the run's auth store, and return true so the existing `authRetryPending` path retries that request once. Refresh failure marks `auth_permanent` (unless auth bookkeeping is read-only). A revoked refresh token is not exchanged. The previous runtime-auth refresh is unchanged for every other auth error |

`forceRefresh` is OpenClaw's own refresh path (`refreshOAuthTokenQueued` →
the provider `refreshOAuth` hook). That path writes the auth store. The hook
then calls `upsertAuthProfileWithLock` (`profiles-*.mjs`), which is the same
locked auth-store write and does not call `updateConfig`. Gateways run with
`OPENCLAW_CONFIG_READONLY=1`; a config write would throw `ConfigReadOnlyError`
and drop the new token. The run holds an auth-store snapshot, so the saved
profile is also copied onto `params.authStore` before the retry. The next
attempt calls `resolveApiKeyForProfile` without `forceRefresh` and would
otherwise return the rejected access token while `expires` is still days away.

The OpenClaw queue is one refresh at a time per profile. This gate is what
stops a new force on every 401: the retry passes `retried`, a joined caller
waits on the in-flight exchange, and a later 401 inside 10 minutes does not
start another one. `auth_permanent` is applied only when the exchange fails.
A second 401 after a successful refresh is not refreshed again and is not
marked `auth_permanent` by this hook. The exchange writes the auth store
before it returns; `upsertAuthProfileWithLock` writes that same credential
again through the public auth-store path. If that second write is rejected,
the hook still retries with the exchanged credential.

Logs name the provider only. The refresh-token string, the access token, and
the provider error text are not logged.

An `auth_permanent` failure is already `signin-required` on the hub
(auth-status-health copies `disabledReason`; the Control API and the sidecar
chain treat `auth` and `auth_permanent` as sign-in required). An active short
`auth` cooldown is projected the same way by auth-status-health: while
`cooldownReason` is `auth` and `cooldownUntil` is still ahead, the profile
health reports `disabledReason: "auth"`. A real `disabledReason` wins. That
projection is unchanged.

## Verify

`OPENCLAW_DIST=<openclaw dist> node --test services/gateway-image/patches/oauth-expired-refresh/refresh.test.mjs`

The test applies this patch to a copy of `embedded-agent-*.mjs` (the given
dist is never written), checks the missing-anchor failure, and exercises the
gate. `node --check` the patched module after `apply.sh`.
