# OpenClaw runtime pin move

How to move the OpenClaw version the gateway image is built on. Written from what the last move changed
(commit `2415041c`, `2026.9.5` to `2026.10.35`) and from the anchor check recorded for the
newer builds. Refs #2884.

> **This runbook authorizes nothing.** An OpenClaw runtime pin move is owner-gated. The owner decision on
> #2758 (Part 5, row 7) is: establish a patch strategy first, then set the target line, the go or no-go and the
> date at an owner checkpoint. Row 8 of the same decision places an owner hold on the pin move. Until the owner
> lifts that hold for a named target version, do not change `OPENCLAW_VERSION` anywhere, do not open a pull
> request that does, and do not build an image from another version for a deployment.

Related pages:

- [Anchor check of the 29 patch scripts on four builds](../status/2026-12-26-openclaw-patch-anchor-check.md):
  what fails today and how to repeat the check.
- [Patch strategy for minified builds](../design/openclaw-minified-dist-patch-strategy.md): the route for each
  patch and the cost. A pin move to any build after `2026.10.35` must follow it. Section 3 below is where it
  enters the procedure.
- [Build-time patches](../../services/gateway-image/patches/README.md) and
  [the gateway image](../../services/gateway-image/README.md).
- [Release and deploy](../architecture/release-and-deploy.md) and the
  [canary spoke](../operations/canary-spoke.md) for how a digest reaches a deployment.

## 1. Why this is not the move #1911 was

#1911 was a re-anchor. Upstream published formatted code, so each patch script kept its form and got new
anchor strings. From `2026.11.34` on, the `openclaw` package ships a minified `dist`. Every one of the 25
scripts in `enabled.txt` fails its anchor check there, and two of the four channel-plugin scripts fail because
upstream changed the plugin code. Re-anchoring exact strings onto minified text is not a maintainable form.
The strategy note replaces it. Budget the move from that note, not from the size of #1911.

## 2. Gate: the owner checkpoint

Bring these to the checkpoint. The checkpoint, not this runbook, picks the target and the date.

| Input | Where it comes from |
| --- | --- |
| Candidate versions and the registry tags that point at them on the day | `npm view openclaw dist-tags --json` |
| Anchor table for each candidate | `tools/openclaw-patch-check/patch_anchor_report.py` (section 3.1) |
| Route and cost per patch | The strategy note, revised for the candidate if it is not a build the note covers |
| Upstream changes that are not patches: config schema, state schema, Node engine, plugin packaging | Section 3.2 |
| Rollback plan and who holds each window | Sections 7 and 8 |

Record the decision on the issue that tracks the move: target version, go or no-go, date, and the person who
lifted the row 8 hold. Whether a pin move counts as a major dependency bump is an open point of the same
decision. Until it is settled, treat the pull request as red and owner-approved.

Checkpoint constraints on the supporting evidence:

- **Local-only patch-check tooling is not CI-enforced.** Neither `tools/openclaw-patch-check/run-tests.sh`
  nor `tools/openclaw-patch-check/verify-worked.sh` runs in CI today; adding CI enforcement is a separate
  change. The checkpoint must **not** treat their outputs as CI-enforced evidence: it must either run the
  suite on the commit under review and record the commands, commit SHA, date and outcomes, or explicitly
  treat the result as unverified by CI.
- **Drops and configuration/hook route changes are blocked on consumer-side repros.** Every `drop` and
  `config/hook` route in the strategy note is provisional and blocked until a consumer-side behavioral or
  runtime repro on the target build passes (section 3.3). None of those repros have been run yet.

## 3. Pre-move checks

Run these before any file in section 5 changes. None of them changes the pin or a running gateway.

### 3.1 Anchor check on the target

```bash
python3 tools/openclaw-patch-check/patch_anchor_report.py fetch --version <target> --workdir <empty dir>
python3 tools/openclaw-patch-check/patch_anchor_report.py report --package <empty dir>/package --census --apply-sh --no-fail
```

`fetch` fails when a tarball does not match the registry's `dist.integrity` and `dist.shasum`. Keep the
checksum table and the 29-row table for the pull request. Run the same two commands on the current pin first:
all 29 rows must pass there, or the working tree is not a clean base.

### 3.2 What upstream changed besides code layout

| Check | How | Why (what #1911 hit) |
| --- | --- | --- |
| Node engine | `engines.node` in the target's `package.json` against `NODE_IMAGE` in `services/gateway-image/Dockerfile`, `build.yaml`, `cloudbuild.yaml` and the `node-version` of the `gateway-image-patches` job | `2026.10.35` needed Node 24; the CI job moved from 22 to 24 |
| Channel plugins | `@openclaw/mattermost@<target>` and `@openclaw/msteams@<target>` exist, their checksums verify, and each still has `openclaw.plugin.json` | The image bakes both at the gateway's own version |
| Config schema | Render the spoke chart's `openclaw.json` (`charts/axle-spoke/tests/run.sh`) and validate it with the target's `openclaw` binary in a scratch directory | Validation is strict. `2026.10.35` rejected `channels.msteams.webhook.port` |
| State schema | Read the target's `CHANGELOG.md` for agent database or session store migrations. Update the pinned release -> required schema mapping in `axle-spoke.agentDbMigrateRequiredSchema` (`charts/axle-spoke/templates/_helpers.tpl`, rendering fails if `Chart.yaml` `appVersion` has no entry), `gateway.agentDbMigrate.targetSchemaVersion` in `charts/axle-spoke/values.yaml`, and `KNOWN_PIN_SCHEMAS` in `charts/axle-spoke/tests/test_agent_db_migrate.sh` so all match the target's exact agent DB `PRAGMA user_version` alongside `Chart.yaml` `appVersion` and `services/gateway-image/Dockerfile` `OPENCLAW_VERSION`. **WARNING:** lowering `targetSchemaVersion` below the pinned release's required schema fails rendering for every image unless `gateway.agentDbMigrate.unsafeAllowSchemaDowngrade: true` is set on a non-default `images.gateway` (emitting render-time warnings and still refused on the default image reference). Because every fleet supplies its own gateway digest, the image reference alone cannot prove which release runs, so `agent-db-migrate` enforces the pinned release again at startup and unconditionally refuses (regardless of the flag) if `openclaw --version` matches the pinned release (numeric tuple, ignoring suffixes) or cannot be parsed | `2026.10.35` refused `sessions.list` until `openclaw doctor --fix` migrated every agent database to `v27` |
| Loader dependencies | Compare the target's `dependencies` with `tools/isolation/package.json` | The isolation harness loads the pristine dist with its own copies |
| Tool families | New upstream tool names against `tools/migrate/lib/canonical-families.json` | #1911 added one family |
| Runtime range | `DEFAULT_SUPPORTED_OPENCLAW_RANGE` in `services/sidecar/src/openclaw-version.js` contains the target | The sidecar reports an observed version outside the range |
| Changelog | Read every entry between the pin and the target for removed config keys, renamed tools and changed defaults | A changed default is a behavior change with no failing anchor |

### 3.3 Patch routes

For each of the 29 patches the strategy note names a route for `2026.11.34` and for a December build. Before
work starts, confirm or revise each route against the actual target. **None of the consumer-side behavioral
or runtime repros for drops or configuration/hook route changes have been run yet.**

1. A patch routed **drop** is **blocked** from leaving `enabled.txt` or retiring until a consumer-side
   behavioral or runtime repro on the target build passes and its command and outcome are recorded. Reading
   upstream code is not enough. If a repro fails (or has not been run), the drop is blocked and the patch
   moves to **re-express** (or requires an explicit owner/product decision). Once the repro passes, remove
   its line from `enabled.txt` with a comment that says why, the way `subagent-settle-retry-backoff` was
   retired in #1911. Required consumer-side repros (none run):
   - `model-probe-serving-attribution`: consumer reader is `servingModelOf` / `runModelProbe` in
     `services/sidecar/src/modelprobe.js` (reads `result.meta.agentMeta.axleServed.model` today and returns
     `unknown` when absent). Blocked until a runtime repro exercises `modelprobe.js` against the target
     gateway's `agent` RPC for direct served, fallback (`served-on-fallback`), and proxied turns, and
     checks whether the current pin patch is a silent no-op on `2026.10.35` (`input.agentMeta` vs
     `input.prepared.agentMeta`).
   - `auth-status-health` (December builds): blocked until `services/pulse/lib/` readers are exercised
     against target gateway auth-status output for active cooldown, short auth cooldown, disabled profile
     and expired window cases.
   - `gated-tool-output-schema`: blocked until gated tool calls through tool-search and caller paths show
     no schema error and no consumer relies on the old `was blocked before execution` text.
   - `preflight-compaction-fallback`: blocked until a preflight compaction cooldown failure, including
     reason `unknown`, hops to the next model on the target build.
   - `oauth-expired-refresh` (December builds): blocked until an expired OAuth 401 (including alongside
     `subscription-quota-cooldown` classification) and a failed token exchange are exercised on the target
     build.
2. A patch routed **configuration or plugin hook** (including the idle-TTL half of `mcp-child-bounds` and
   the December route for `compaction-reliability`) is **blocked** from replacing a patch or half-patch
   until a consumer-side behavioral or runtime repro on the target build passes with the rendered spoke
   chart or plugin configuration and its command and outcome are recorded. None of these repros have been
   run. Only after the repro passes does its chart or plugin change land as its own pull request before the
   pin move.
3. A patch routed **re-express** is rewritten by top-level name (the form shown by the worked patches under
   `tools/openclaw-patch-check/worked/`), with its test ported so that it runs against the patched target.
4. A patch routed **build from source** stops the move until the owner accepts a source build.

No patch is dropped silently. `apply.sh` fails the build on a missing anchor, and that stays true in any new form.

## 4. Order of work

1. Owner checkpoint (section 2). Hold lifted for one named version.
2. Pre-move checks (section 3).
3. Preparatory pull requests that are valid on the current pin: configuration or hook replacements (which
   cannot retire a patch until their target-build consumer-side repro passes), the name-scoped patch helper
   and its CI wiring, ported tests that pass on both the pin and the target. Each is small and leaves the pin
   where it is.
4. The pin-move pull request (section 5). One pull request, red, owner-approved. It changes the version in
   every file of section 5.1 in the same commit, so no build mixes two versions.
5. Verification (section 6).
6. Rollout (section 7).

## 5. Files

Every path #1911 changed is listed here, with what to do to it in a move. A path that needs no change in a
given move is still checked and the pull request says so.

### 5.1 The pin and the build

| Path | Step |
| --- | --- |
| `services/gateway-image/Dockerfile` | `ARG OPENCLAW_VERSION`. The channel-plugin stage and the labels read the same argument. Leave `MEMPALACE_VERSION` alone unless the move needs it: #1911 bumped it in the same change, and a separate pull request is easier to roll back. Update the comments that name a version. If the patch form changes, the plugin-tree patch block near the end of the file changes with it |
| `services/gateway-image/build.yaml` | `buildArgs.OPENCLAW_VERSION`, and the smoke step `openclaw --version \| grep -F <version>`. Each `grep -F 'axle <patch>'` smoke line names a chunk file by glob: fix every glob whose chunk moved, and delete the line of a dropped patch (#1911 deleted three) |
| `services/gateway-image/cloudbuild.yaml` | `_OPENCLAW_VERSION`. The `check-patches` step lists every patch test and `node --check` target by chunk glob: update each, and replace the `patch.py` calls if the patch form changes |
| `.github/workflows/ci.yml` | Job `gateway-image-patches`: every `openclaw@<version>`, `@openclaw/msteams@<version>`, `@openclaw/mattermost@<version>`, tarball name and `/tmp/openclaw-<version>` path, the step names that carry the version, and `node-version` if the engine range moved. Add steps for new patch tests and remove steps for dropped patches |
| `services/gateway-image/README.md` | Version in the layout block, the plugin paragraph, the Node paragraph and the anchor-check example |
| `services/gateway-image/patches/README.md` | The summary table: anchors and assessment per patch for the target. Add a section for the target; keep the older summary as history |
| `services/gateway-image/patches/enabled.txt` | The `State for openclaw@<version>` header. Comment out each dropped patch with the reason. Order matters: `apply.sh` sorts names |

### 5.2 Patch scripts

Each script is re-anchored or re-expressed for the target, or retired by route. #1911 changed these:

| Path | Step |
| --- | --- |
| `services/gateway-image/patches/async-session-reply/patch.py` | Per route |
| `services/gateway-image/patches/auth-logout-readonly/patch.py` | Per route |
| `services/gateway-image/patches/auth-status-health/patch.py` | Per route |
| `services/gateway-image/patches/browser-screenshot-timeout/patch.py` | Per route |
| `services/gateway-image/patches/channel-new-root/patch.py` | Per route. Core half and plugin half; the plugin half runs a second time in the Dockerfile |
| `services/gateway-image/patches/compaction-reliability/patch.py` | Per route |
| `services/gateway-image/patches/docx-inbound-text/patch.py` | Per route |
| `services/gateway-image/patches/effective-tools-full-registry/patch.py` | Per route |
| `services/gateway-image/patches/mattermost-proxy-bypass/patch.py` | Per route |
| `services/gateway-image/patches/mattermost-team-channels/patch.py` | Per route. Plugin-only: applied by the Dockerfile, checked by `cloudbuild.yaml` and CI |
| `services/gateway-image/patches/memory-session-isolation/patch.py` | Per route |
| `services/gateway-image/patches/model-probe-serving-attribution/patch.py` | Per route. Must still run before `usage-oauth-record` |
| `services/gateway-image/patches/msteams-channel-reference/patch.py` | Per route. Plugin-only |
| `services/gateway-image/patches/msteams-line-breaks/patch.py` | Per route. Plugin-only |
| `services/gateway-image/patches/oauth-expired-refresh/patch.py` | Per route |
| `services/gateway-image/patches/preflight-compaction-fallback/patch.py` | Per route |
| `services/gateway-image/patches/session-pin-fallback/patch.py` | Per route |
| `services/gateway-image/patches/session-stream-index/patch.py` | Per route |
| `services/gateway-image/patches/session-tool-isolation/patch.py` | Per route |
| `services/gateway-image/patches/sessions-send-provenance-run/patch.py` | Per route |
| `services/gateway-image/patches/subscription-quota-cooldown/patch.py` | Per route |
| `services/gateway-image/patches/usage-oauth-record/patch.py` | Per route. Sits after `subscription-quota-cooldown` |

The other enabled scripts did not need a change in #1911 and may in the next move:
`gated-tool-output-schema`, `mcp-child-bounds`, `parent-tool-call-id-cap`, `provider-account-error`,
`session-list-catalog`, `xai-usage-failover`, `msteams-private-channel`. The anchor table decides, not this list.

### 5.3 Helper modules installed into `dist`

A helper imports upstream chunks or relies on upstream shapes. Read each against the target.

| Path | Step |
| --- | --- |
| `services/gateway-image/patches/memory-session-isolation/axle-memory-session-isolation.mjs` | Check every upstream call and import it makes. #1911 fixed a runtime bug here |
| `services/gateway-image/patches/session-stream-index/axle-session-stream-index.mjs` | Same. #1911 rewrote large parts for the new memory manager |
| `services/gateway-image/patches/session-tool-isolation/axle-session-tool-isolation.mjs` | Same |

The other helpers (`axle-*.mjs` in `compaction-reliability`, `docx-inbound-text`, `gated-tool-output-schema`,
`mattermost-proxy-bypass`, `mcp-child-bounds`, `oauth-expired-refresh`, `parent-tool-call-id-cap`,
`session-list-catalog`, `subscription-quota-cooldown`, `usage-oauth-record`) get the same read.

### 5.4 Patch tests and fixtures

| Path | Step |
| --- | --- |
| `services/gateway-image/patches/async-session-reply/upstream.test.mjs` | Asserts upstream source text. Port for the target |
| `services/gateway-image/patches/auth-status-health/health.test.mjs` | Port for the target |
| `services/gateway-image/patches/channel-new-root/new-root.test.mjs` | Port for the target |
| `services/gateway-image/patches/channel-new-root/teams-payload.test.mjs` | Runs against the patched plugin tree |
| `services/gateway-image/patches/docx-inbound-text/docx-inbound-text.test.mjs` | Port for the target |
| `services/gateway-image/patches/mattermost-team-channels/team-channels.test.mjs` | Behavior test on the patched plugin tree. Passed unchanged on the worked patch |
| `services/gateway-image/patches/model-probe-serving-attribution/attribution.test.mjs` | Port for the target |
| `services/gateway-image/patches/oauth-expired-refresh/refresh.test.mjs` | Port for the target |
| `services/gateway-image/patches/preflight-compaction-fallback/fixtures/compact-B2DBvubY.mjs` | A copy of one upstream chunk (#1911 renamed it from `compact-CiEVYdQl.mjs`). Regenerate from the target under the target's chunk name and delete the old file, or replace the fixture with a read of the target tree |
| `services/gateway-image/patches/preflight-compaction-fallback/preflight-fallback.test.mjs` | Follows the fixture |
| `services/gateway-image/patches/session-pin-fallback/pin-fallback.test.mjs` | Port for the target |
| `services/gateway-image/patches/session-stream-index/native-index-only.test.mjs` | Runs upstream's native memory code from a pristine copy. Re-run; fix what the target changed |
| `services/gateway-image/patches/session-stream-index/native-publication-fixture.mjs` | Same |
| `services/gateway-image/patches/session-stream-index/native-publication.test.mjs` | Same |
| `services/gateway-image/patches/session-stream-index/stream-index.test.mjs` | Same |
| `services/gateway-image/patches/session-tool-isolation/isolation.test.mjs` | Port for the target |
| `services/gateway-image/patches/sessions-send-provenance-run/provenance-run.test.mjs` | Asserts formatted source text. Port for the target |
| `services/gateway-image/patches/subagent-settle-retry-backoff/README.md` | Retired patch. Re-verify each behavior it lists against the pristine target and record the result |
| `services/gateway-image/patches/subagent-settle-retry-backoff/settle-wake.test.mjs` | Runs against the pristine target to prove upstream still covers the retired patch |

### 5.5 Harnesses outside the image

| Path | Step |
| --- | --- |
| `tools/isolation/package.json` | `@openclaw/ai` at the target version and every other dependency at the version the target declares. The description names the version |
| `tools/isolation/package-lock.json` | Regenerate with `npm install --package-lock-only` in `tools/isolation`, then `npm ci` |
| `tools/isolation/five-user-isolation.mjs` | Run against the pristine target; fix what the target moved |
| `tools/isolation/five-user-profile.mjs` | Same |
| `tools/isolation/five-user-session-tools.mjs` | Same |
| `tools/isolation/register.mjs` | Loader registration. Check it still takes effect in child processes |
| `tools/isolation/run-five-user-profile.mjs` | The error text names the version |
| `tools/isolation/ts-js-resolve-hook.mjs` | Names one upstream chunk by its hashed file name. Update it, or match by stem |
| `tools/migrate/lib/canonical-families.json` | Add tool families the target introduces |

### 5.6 Paths #1911 did not change that name the pin today

Found with `git grep -n '2026\.10\.35'`. Review each; change only what the move makes false.

- `charts/axle-spoke/README.md`, `charts/axle-spoke/values.yaml`, `charts/axle-spoke/values.schema.json`,
  `charts/axle-spoke/templates/_helpers.tpl` (`axle-spoke.agentDbMigrateRequiredSchema`),
  `charts/axle-spoke/templates/configmaps.yaml`, `charts/axle-spoke/templates/deployment-gateway.yaml`: comments
  that explain a `2026.10.35` behavior, the state-volume snapshot advice, and the pinned-release required
  schema mapping. `charts/axle-spoke/Chart.yaml` `appVersion` must match an entry in
  `axle-spoke.agentDbMigrateRequiredSchema` or rendering fails; the sidecar reports the observed version.
- `charts/axle-spoke/tests/*.sh`, `services/sidecar/test/openclaw-version.test.js`,
  `services/control-api/test/openclaw_version.test.js`, `services/pulse/lib/hub/__tests__/diagnostic.test.ts`,
  `tools/migrate/tests/test_openclaw_version_check.py`: version strings in test data. They do not follow the pin.
- Patch scripts, helpers and tests that mention the version in a comment or message.
- `docs/` pages that describe the pinned runtime.

## 6. Verification

Record each command and its result in the pull request.

1. `python3 tools/openclaw-patch-check/patch_anchor_report.py report --package <target package> --apply-sh`
   exits 0: every enabled and plugin-only patch passes check mode on the target.
2. Apply mode on a copy of the target, then `node --check` on every changed module (`apply.sh` does this for
   the enabled set; do it for the plugin-only patches too).
3. `node services/gateway-image/patches/check-undeclared.mjs <pristine dist> <patched dist>`: a patched module
   uses no name it does not declare or import. `node --check` cannot see this class of error.
4. Every patch test against the patched copy, and the tests that run against the pristine copy
   (`settle-wake`, `native-publication`, `native-index-only`).
5. `tools/isolation`: `npm ci`, then the five-user suites against the pristine target.
6. `make lint test`.
7. CI on the pull request: `gateway-image-patches` green on the target version.
8. A local image build (`docker build` with the staged `plugins-builtin`, as `cloudbuild.yaml` does) and the
   `build.yaml` smoke steps against it: `openclaw --version` prints the target, every patch marker is present,
   the image runs as uid 1000.
9. Runtime: start the built image against a rendered spoke configuration with no customer data. The gateway
   reaches ready, `sessions.list` answers, one agent turn completes, and one message goes out on each channel
   the fleet uses. A patch that is inert without an environment flag is exercised with the flag on.
10. Consumer-side repros for every dropped patch and every configuration/hook route change (section 3.3):
    recorded passing behavioral or runtime repros on the target build, including
    `model-probe-serving-attribution` exercised through `services/sidecar/src/modelprobe.js`
    (`servingModelOf` / `runModelProbe`) for direct served, fallback and proxied turns (and the pin no-op
    check on `2026.10.35`). No drop or route change proceeds without this evidence.

## 7. Rollout

A digest moves in this order. Each step waits for the one before it.

1. **Merge.** The merge queue tests the pull request on `main`. The image pipeline builds, signs and publishes
   the gateway digest.
2. **Testbed.** The non-customer testbed adopts the digest. Before the first gateway on a new runtime starts,
   take a snapshot of its state volume. First boot may run the agent database migration and can take tens of
   minutes on a large volume. The testbed runs its conformance and acceptance suite and reports pass or fail.
3. **Canary soak.** The roster canary takes the digest in its pin window and soaks for the roster's soak time
   and through one full business day, with the promotion criteria of the canary page. If the canary does not
   run a channel or module the change touches, the first spoke in roster order that runs it is the canary for
   that path.
4. **Spokes, one at a time.** Interim limit recommended in the review on #2758: a spoke on the earlier runtime
   moves only in its own hub admin's window, and only after the testbed and the canary soak have passed. No
   fleet-wide pin. For each spoke: state-volume snapshot, quiet-gateway check (`tools/gateway-quiet.sh`), pin
   pull request in the fleet repository, watch the first boot to ready, one verification turn, then the next.
5. **Hub gateways.** A hub gateway moves in its own hub admin's window by the same steps, after at least one
   spoke of that deployment has run a business day on the new runtime.

Stop the rollout at the first failed check. Do not continue to the next spoke while one is being rolled back.

## 8. Rollback

| When | Action |
| --- | --- |
| Before merge | Close the pull request. Nothing was built |
| Merged, no deployment has adopted the digest | Revert the pin-move commit on `main` with a new pull request. Preparatory pull requests of step 3 in section 4 stay: they were valid on the old pin |
| Testbed or canary fails | Revert that deployment's pin pull request so it returns to the previous gateway digest. Argo rolls the pod. File the failure with the evidence. Fix forward on `main` or revert as above |
| A spoke fails after others moved | Revert that spoke's pin pull request only. Spokes that passed stay unless the cause is shared |
| The previous runtime does not start on migrated state | Restore the state-volume snapshot taken before the move, then start the previous digest. Sessions written after the snapshot are lost: say so to the hub admin before restoring |

Rules for every rollback:

- Roll back by pinning the previous digest. Never rebuild the old version under a new tag, and never edit a
  running gateway.
- The previous digest must still be in the registry and its signature must verify. Check this before step 2
  of the rollout, not during an incident.
- Whether the previous runtime reads state that the target migrated is not known in advance. Prove it on the
  testbed: move, write sessions, roll back, and confirm `sessions.list` and one turn on the old digest. If it
  fails there, every spoke move needs the snapshot restore path rehearsed first.
- A configuration or hook replacement that was merged for the move stays in place on rollback only if it is
  inert on the old runtime. Otherwise its revert is part of the rollback and is listed in the pull request.
- After a rollback, record what failed, which deployments are on which digest, and the next step, in the form
  of the handoff note in `AGENTS.md`.
