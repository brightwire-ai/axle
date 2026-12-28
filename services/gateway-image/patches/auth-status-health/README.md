# auth-status-health

Model sign-ins project, card MS02 (2026-10-08). The hub shows each tenant
gateway's subscription sign-in health (xAI SuperGrok OAuth, OpenAI
ChatGPT/Codex OAuth). The sidecar reads `models.authStatus` and reports it to
the Control API (`PUT /api/tenants/:slug/model-auth/status`).

## What openclaw@2026.9.5 returns

`models.authStatus` gives each profile's credential state (`status`,
`reasonCode`, `expiry`) but not the runtime usage state the auth store keeps
in `usageStats[profileId]`. A profile that is signed in but quota-exhausted
under a billing disable (subscription-quota-cooldown) looks the same as a
healthy one, and a revoked sign-in (`auth_permanent`) looks `ok` until the
token expires.

## Patch

| Hunk | File | Change |
|---|---|---|
| helper | `models-auth-status-*.mjs` | `axleProfileHealth(stats)` before `mapProvider` |
| profile field | same, `mapProvider` → `profiles: prov.profiles.map(...)` | each profile gets `health: { cooldownUntil?, disabledUntil?, disabledReason? }` from `store.usageStats?.[profileId]` when any is set |

Values are epoch ms (finite numbers only) and a short reason string (`billing`,
`rate_limit`, `auth_permanent`, ...; capped at 64 chars). No token, email,
credential stamp, error count or other field is copied. Profiles without usage
state are unchanged, so the Control UI and other clients see the same shape as
before plus an optional field.

A short `auth` failure is stored as `cooldownReason: "auth"` and `cooldownUntil`,
not `disabledReason` (that field is `billing` / `auth_permanent` only). While
that cooldown is still ahead, the helper reports `disabledReason: "auth"` so
the existing Control API and sidecar rule (MS12) shows sign-in required instead
of "Signed in" or a subscription-limit cooldown. An `auth` cooldown that has
ended is not relabeled. A real `disabledReason` wins over `cooldownReason`.

Both anchors must match exactly once, and the profile anchor must sit inside
`mapProvider`'s `profiles: prov.profiles.map(` block. Otherwise the script exits
non-zero and the build fails.

## Verify

`OPENCLAW_DIST=<openclaw dist> node --test services/gateway-image/patches/auth-status-health/health.test.mjs`

The test copies `models-auth-status-*.mjs` into a temp dir, applies the patch
there (the given dist is never written), checks idempotence and the
missing-anchor failure, and runs the patched `mapProvider` with stubbed imports.
