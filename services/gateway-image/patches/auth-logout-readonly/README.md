# auth-logout-readonly

Gateways run OpenClaw 2026.9.5 with `OPENCLAW_CONFIG_READONLY=1`. Removing one
saved model auth profile (`models.authLogout`, and `openclaw models auth logout
<profileId>`) always wrote `openclaw.json`. The write throws
`ConfigReadOnlyError` before the credential is deleted from the auth store,
even when the profile is not mentioned in config.

Each gateway keeps one login per model provider. An admin has to remove one
profile, for example `openai:<email>`, and leave another `openai:` profile in
place. `models.authOrderSet` also refused any order that did not name every
saved profile for that provider, so a profile could not be left out of the
try-order.

`OPENCLAW_CONFIG_READONLY=1` stays set. Nothing else is allowed to write config.

## Patch

| Hunk | File | Change |
|---|---|---|
| skip predicate | `auth-logout-*.mjs` | `axleAuthLogoutSkipsConfigWrite` before `removeModelAuthCredentials` |
| logout | same, `beforeRemove` | return before `updateConfig` when the predicate is true |
| order predicate | `models-auth-order-*.mjs` | `axleAuthOrderOmissionError` |
| order | same, `models.authOrderSet` | a non-empty order may omit profiles |

`removeModelAuthCredentials` is what both the gateway RPC and the CLI call.

The write is skipped only when all of these hold:

- `OPENCLAW_CONFIG_READONLY=1` or `OPENCLAW_NIX_MODE=1` (the same read-only check the config write guard uses)
- the logout is not an API-key removal (`apiKeyProvider` unset). That path can strip a literal `models.providers.*.apiKey` that is not equal to the profile id, so it still goes through `updateConfig` and throws when config is read-only
- every removed profile id is absent from `auth.profiles`, from every `auth.order` list, and from `models.providers.*.apiKey`

The auth-store deletion still runs. If any id is referenced, `updateConfig` runs as before and `ConfigReadOnlyError` (or the Nix mutation error) is thrown, and the credential is not removed. No other caller of `updateConfig` changes.

`models.authOrderSet` writes the auth store, not `openclaw.json`. Upstream already tries only the profiles named in an explicit store order, so an order that omits a profile simply does not try it. Unknown ids, and providers whose order is pinned in config, are still rejected. An empty list clears the store order, which makes every profile tried again, so an empty list is still rejected when the provider has profiles.

Both files must match their anchors exactly once. A miss fails the image build.

## Verify

`OPENCLAW_DIST=<openclaw dist> node --test services/gateway-image/patches/auth-logout-readonly/logout.test.mjs`

The test copies the two modules into a temp dir (the given dist is never written), checks anchors, apply, idempotence, and `node --check`, and runs the skip predicate and the order predicate.
