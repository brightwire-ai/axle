# preflight-compaction-fallback

Preflight and in-turn compaction follow the agent's fallback chain when the
selected auth profile is in cooldown.

On 2026-10-04 the hub lead session failed to resume after the gateway
restarted:

> Preflight compaction required but failed: Auth profile "xai:casey@brightwire.ai" is temporarily unavailable for xai/grok-4.7.

Card RL02, id 1878439133156738819.

## Why the chain stopped

openclaw@2026.9.5 `prepare-auth` throws a plain `Error` for that sentence
(`prepare-auth-*.mjs`). Compaction turns the throw into `{ ok: false, reason,
failure }` and asks `classifyCompactionFallbackResult` whether to hop.
`runWithModelFallback` continues only when that returns `{ error: FailoverError }`.
`coerceToFailoverError` returns null for the sentence, so the loop stops on
the primary and preflight throws once.

The same sentence with `status: 429` is already `rate_limit`. No second
phrase list is added. The patch re-asks the shared classifier with that
status, on this compaction function only.

`modelSelectionLocked` and an explicit `modelFallbacksOverride` stay strict
(`resolveCompactionFallbacksOverride`). An exhausted chain still surfaces the
single preflight error.

## Patch

`compact-*.mjs` `classifyCompactionFallbackResult`: if the shared classifier
returns null and the text matches

`Auth profile "<id>" is temporarily unavailable for <provider>/<model>.`

call `coerceToFailoverError` again with `status: 429`. A recognized result is
returned as `{ error }` and logged:

`[compaction] model_fallback_hop callKind=compaction reason=<reason> from=<provider>/<model> cause=auth_profile_cooldown`

An error the shared classifier already recognizes is returned unchanged. Any
other unclassified error still returns null.

## Verify

`node --test services/gateway-image/patches/preflight-compaction-fallback/preflight-fallback.test.mjs`

The test checks and applies the patch on a fixture of `compact-CiEVYdQl.mjs`
from openclaw@2026.9.5 (sha256 `f192108f77c763b7dc9364552b886f8e49990827785c36a35d32d091f5b1afd5`),
checks the marker on a second apply, and `node --check`s the patched file.
It then runs the patched `classifyCompactionFallbackResult` against
`coerceToFailoverError` from `failover-error-C1AGxxJP.mjs` in that package.
For provider `xai` the patched xAI hook is the plugin, so the subscription
usage-window sentence is `rate_limit` without a second phrase list. The same
sentence for another provider stays unclassified.
Set `OPENCLAW_DIST` to an extracted `openclaw@2026.9.5` dist to reuse one;
otherwise the test packs the package.

Cloud Build `check-patches` anchor-checks `enabled.txt` against the same
tarball and runs this test on the patched tree.

## How it ships

The patch is applied when the gateway image is built (`enabled.txt`,
`patches/apply.sh`). Merging to `main` does not publish an image: there is no
Cloud Build trigger on `main`. After the image is built and signed, your-org-fleet
must pin the new gateway digest and roll the gateway. Until that pin, running
pods keep the previous image.
