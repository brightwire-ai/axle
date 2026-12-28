# subscription-quota-cooldown

Approved by Casey 2026-10-07. Hub and spokes use up the xAI and OpenAI
subscription quota every week **by design**, then fall back to
`litellm/default`. That is expected, so it should be quiet and cheap.

## What openclaw@2026.9.5 did (hub gateway, 2026-10-07)

- xAI 402 "usage balance exhausted" is `billing`: a 10 min disable doubling to
  24 h, and the primary model is **probed again during the window**
  (`probe_cooldown_candidate`), so turns keep re-trying xAI.
- OpenAI `401: Encountered invalidated oauth token` is plain `auth` (30 s to
  5 min cooldown), so it is re-tried all day and nobody is asked to sign in.
- Each failed attempt logs `embedded run agent end isError=true` at warn.

No OpenClaw config key covers any of this: `AUTH_COOLDOWN_CONFIG` and the
probe policy are constants in `usage-*.mjs` / `model-fallback-runner-*.mjs`,
and `OPENCLAW_FALLBACK_SKIP_TTL_MS` is session-scoped and capped at 10 min.

## Patch

| Hunk | File | Change |
|---|---|---|
| auth_permanent patterns | `message-patterns-*.mjs` | `invalidated oauth token` and revoked/invalidated refresh tokens are `auth_permanent` |
| disable windows | `usage-*.mjs` | `billing` disabled until the reported reset of the profile whose credential was queried, when that snapshot has an exhausted window; otherwise only upstream's own backoff. There is no weekly-clock fallback. A second account on the same provider is not updated. A stored window shortens when a reset arrives, a reset that has passed re-checks on the short backoff, and a stored Monday pin is released when that profile reads a snapshot with no exhausted window. `auth_permanent` disabled until the credential changes (new sign-in) or 30 days |
| sign-in alert | `usage-*.mjs` | first transition into `auth_permanent` POSTs one message to `AXLE_SIGNIN_ALERT_WEBHOOK` (#hub-alerts). Dedup is the persisted disable window plus credential stamp, so repeats and restarts do not re-alert. Unset = info log only |
| re-sign-in clears | `order-*.mjs` | `isProfileInCooldown` ends an `auth_permanent` window when the profile's non-secret stamp (`type:expires:updatedAt`) changes |
| no billing probe | `model-fallback-runner-*.mjs` | the primary is not probed during a billing disable (`AXLE_BILLING_PROBE=1` restores upstream) |
| info log | `builtin-openclaw-*.mjs` | `billing` / `rate_limit` failovers log at info as `subscription exhausted → fallback ... isError=false`. The structured entry is event `subscription_exhausted_fallback`, `isError: false`, tags `lifecycle` / `agent_end` / `subscription_fallback` (no `assistant_error`). Other failovers stay warn with `embedded_run_agent_end`, `isError: true`, and the original tags |

Codex and xAI usage snapshots (`models.authStatus` windows: `usedPercent`,
`resetAt`) carry the reset the provider named. The snapshot is stamped with
the profile id of the credential that was queried. An exhausted window uses
that timestamp for that profile's billing disable and for an existing
`subscription_limit` block on that same profile. A second oauth profile for
the provider, such as a freshly signed-in `xai:admin@…` next to an exhausted
`xai:casey@…`, keeps its own window. OpenAI's wham probe `blockedUntil` is
no longer extended by a longer billing disable. A partial snapshot (under
100%, or no reset) does not move a token-per-minute `rate_limit` cooldown,
a `subscription_limit` block, or an `auth_permanent` window. It does release
a stored `billing` disable on that one profile — back to `now`, so the next
turn re-checks — when nothing this process has seen for the profile carries
an exhausted window. That is how a Monday pin written by the old weekly
clock lifts on the next `models.authStatus` read. The xAI 402 classifier
still has no reset of its own; the noted usage snapshot for that profile
supplies it, and without one the disable is just upstream's short backoff.

A new sign-in already clears failure state for the profiles just written
(`persistProviderAuthProfilesAfterLogin`). A successful `models auth activate`
clears that profile's cooldown as well. An operator can clear one profile
without editing the auth store: `openclaw models auth clear-cooldown <profileId>`
or the sidecar directive `model-auth-clear-cooldown` `{agentId, profileId}`
(`models.authClearCooldown`). The profile id is not logged. Clearing a
profile that is still exhausted comes back on the next usage read for that
profile only.

Env (all optional): `AXLE_BILLING_PROBE`, `AXLE_SIGNIN_ALERT_WEBHOOK`,
`AXLE_TENANT`. `AXLE_SUBSCRIPTION_RESET_DOW` and
`AXLE_SUBSCRIPTION_RESET_HOUR_UTC` are gone with the weekly clock.

To bring xAI back early after adding credit: sign in again or clear the
profile's cooldown (`openclaw models auth list --json` shows the window).

## Verify

`node --test services/gateway-image/patches/subscription-quota-cooldown/reset.test.mjs`

`OPENCLAW_DIST=<patched dist> node --test services/gateway-image/patches/subscription-quota-cooldown/quota.test.mjs`
