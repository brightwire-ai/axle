# Patch strategy for minified OpenClaw builds

**Status:** recommendation for the owner checkpoint. It chooses no target line and no date, and it changes
nothing that is built or deployed. Refs #2884.

The gateway image applies 29 build-time patch scripts to OpenClaw `2026.10.35`. From `2026.11.34` on, upstream
ships a minified `dist`, and 27 of the 29 scripts fail their anchor check
([status note](../status/2026-12-26-openclaw-patch-anchor-check.md)). The owner decision on #2758 (row 7) asks
for a patch strategy before a target line, a go or no-go and a date are set. This note is that strategy: a
route for each patch on `2026.11.34` and on `2026.12.20`, four patches worked through in the recommended
form, and a cost in hours. The move itself is owner-gated and follows the
[pin-move runbook](../runbooks/openclaw-pin-move.md).

## 1. Recommendation

1. **Re-express patches by top-level name.** Replace exact-string anchors with edits scoped to a named
   top-level declaration (function, constant/variable, or class), found by parsing the module. Top-level names
   survive upstream's minifier by design (section 2). The form keeps today's contract: a missed anchor fails
   the build, a marker makes a second run a no-op, and check mode writes nothing. Section 5 shows it working
   on four patches and three builds.
2. **Shrink the patch set before porting it.** Drop what upstream now does, and move what a documented
   configuration key or plugin seam can carry. On `2026.12.20` five patches are candidate drops and three
   are reduced. On `2026.11.34` three are candidate drops and one is reduced (section 4). Every drop and
   every configuration/hook route change is **blocked** until a consumer-side behavioral or runtime repro on
   the target build passes; none of those repros have been run yet.
3. **Decide two requirements before paying for them.** `async-session-reply` cannot be done sanely against
   the bundle on either build: upstream removed the seams it uses and, on December builds, changed the
   peer-reply contract it extends. Most of `compaction-reliability` has no seam on December builds, where
   upstream redesigned compaction. Both need a product decision on the target's behavior first.
4. **Do not build from source for this move.** It is the only route that removes the minifier from the
   problem. It adds a build pipeline and a supply-chain boundary the image does not have today, and it does
   not reduce the work caused by upstream refactors, which is the larger share (section 3.4). Keep it as the
   fallback if upstream stops preserving top-level names, and as the last resort for `async-session-reply`.
5. **Stepping through `2026.11.34` buys little.** It fails the same check and costs about as much to port
   as a December build. A later move to December then repeats most of the work, because upstream changed
   most patched functions again in between. This is an input to row 7, not a choice of target.

Cost of the patch work for one move, with the assumptions of section 6: **165 to 324 hours to
`2026.12.20`**, or **157 to 298 hours to `2026.11.34`** (the totals of section 6.1). Four patches are
already worked. The rest of a pin move (configuration, state migration, harnesses, rollout) is not in these
figures; section 6 gives a separate estimate.

## 2. What changed upstream

Facts from the four packages, each verified against the registry:

- **The core package is minified from `2026.11.34` on.** In `dist/` of `openclaw@2026.10.35`, 6,768 of 9,149
  top-level modules have tab-indented lines. On `2026.11.34` six of 11,171 do, on `2026.12.20` six of 13,997.
  Whitespace is gone, local names are shortened, string quotes become backticks, and statements are
  compressed (`if` chains become ternaries, `true` becomes `!0`).
- **Top-level names are kept on purpose.** Function declarations, module-level constants and classes keep
  their names. Upstream's build configuration at the `v2026.12.20` tag sets the shared minify option under
  the comment "Update compatibility and standalone codegen need module labels and top-level names"
  (`tsdown.config.ts`). 125 of the 132 top-level declarations that the 29 scripts edit on the pin still exist
  under the same name on `2026.12.20`.
- **Chunk file names are not stable.** Every hash changes per build, and 15 of those 125 declarations sit in
  a chunk with a different name stem. A patch must find its module by what the module declares.
- **Import and export aliases are not stable.** Chunks import each other under short aliases
  (`import { t as loadX } from "./chunk-<hash>.mjs"`). A patch that adds an import has to resolve the alias
  from the exporting chunk at patch time.
- **The channel plugins are not minified.** `@openclaw/mattermost` and `@openclaw/msteams` are still
  published formatted. The two plugin-only scripts that fail there fail because upstream rewrote the code.
- **Upstream keeps changing the patched functions.** Of the declarations present on both `2026.11.34` and
  `2026.12.20`, 44 have identical text and 81 differ. A port to one build is not a port to the next.
- **No source maps are published** (`!dist/**/*.map` in the package's `files`). The source is public: the
  package names its git repository, the license is MIT, and a `v<version>` tag exists for each of the four
  builds.

Minification explains why every script fails. It does not explain all of the work. For 11 of the 29 patches
at least one seam on `2026.12.20` was refactored, moved into another function, or removed by upstream. Those
would have needed more than a re-anchor even on formatted code.

## 3. The four routes

### 3.1 Drop

Upstream appears to do what the patch did, based on a quoted excerpt of the newer `dist` or its
documentation in section 4. **Hard prerequisite:** every drop is **blocked** until a consumer-side
behavioral or runtime repro on the target build passes and its command and outcome are recorded. Reading
minified code is not a test, and none of these repros have been run yet. Until the repro passes, the patch
must not leave `enabled.txt`; if the repro fails (or is not run), the drop is blocked and the patch must be
re-expressed (or explicitly retired by product decision). A dropped patch keeps its directory and README
with the reason, as `subagent-settle-retry-backoff` does today.

### 3.2 Configuration or plugin hook

A documented key, manifest field or plugin seam appears to carry the whole intent. A hook that carries half
of it is recorded in section 4 as partial and does not change the route. This route is preferred where it
exists because it has no anchor to break, and it usually means a chart or pack change merged as its own pull
request before the pin move. **Hard prerequisite:** every configuration or hook route change is **blocked**
until a consumer-side behavioral or runtime repro on the target build passes with the proposed configuration
or hook and its command and outcome are recorded. None of these repros have been run yet. If the repro fails
(or is not run), the route change is blocked and the patch remains on re-express (or requires an explicit
product decision).

### 3.3 Re-express against the minified bundle

The patch stays a build-time edit of `dist`, written against names instead of text. The helper under
`tools/openclaw-patch-check/worked/lib/named-patch.mjs` parses a module with acorn, looks up the declaring
module by top-level declaration kind (`function` by default, `const`/`variable` for top-level
`const`/`let`/`var` including exported declarations, `class` for top-level classes, or `any`), ignores
imports, re-exports, and nested declarations, and offers these forms:

| Form | What it does | Use when | Survives |
| --- | --- | --- | --- |
| **wrap** | Renames the upstream function to `<name>__axleUpstream` and puts an Axle function in its place that calls it | The change is a pre-check or a post-process of arguments or result | Any upstream change that keeps the function's contract. A fingerprint list of reviewed upstream texts fails the build when the body changes |
| **replace** | Replaces the whole named function, guarded by a fingerprint of the upstream text it was ported from | The function is small and the change is in its middle | Nothing: any upstream change fails the fingerprint, and a person re-reads the function. That is the intent |
| **scoped anchor** | One edit inside one named top-level function (`replaceInFunction`), constant/variable initializer (`replaceInConstant`), or class (`replaceInClass`). The anchor is written once in readable form and tolerates whitespace, quote style and renamed locals; `$name` captures a local and carries it into the replacement | The edit is a literal, statement or expression in a function, constant initializer, or class | Minification and unrelated edits elsewhere in the declaration. Not a rewrite of the anchored statement |
| **install and import** | Copies a helper module into `dist` and adds an import line, resolving the export alias from the exporting chunk | The patch logic lives in an `axle-*.mjs` helper | Hash and alias changes |
| **add function** | Adds a top-level function after a named one | Upstream inlined a function the patch or its test needs | Anything that keeps the named neighbor |

Limits of the form, stated so it is not over-trusted:

- A scoped anchor matches tokens, not meaning. It must avoid constructs the minifier rewrites (`true`,
  `undefined`, an `if` with a `return`). Anchor on property names, string literals and called top-level
  names, which survive.
- An edit inside a nested closure needs its locals captured from the anchor. A patch that reads many locals
  of a large closure (`async-session-reply` reads about 14) is not a sane scoped anchor.
- A wrap cannot see inside the function. Where the needed values exist only mid-function, use a scoped anchor.
- The helper needs Node and acorn in the image's build stage. Today's scripts need only Python.
- Text-inspection tests break. 21 of the 29 patches have a test that asserts formatted upstream text or runs
  `patch.py` against a formatted fixture. Those tests are ported with the patch, to tests that take the
  function out of the patched module by name and run it, as the four worked tests do.

### 3.4 Build from source

Check out the upstream tag, apply Axle changes as source patches, build, and install the result in the
image.

What it buys: source is formatted and typed, so patches read like ordinary diffs and minification stops
mattering. What it does not buy: a refactored function still needs a re-written patch, and that is most of
the cost in section 4.

What it costs, as far as was determined without building:

- A build of the upstream workspace inside the image pipeline (pnpm workspace, the upstream build scripts,
  the channel plugin packages). Build time and reproducibility against the published tarball were **not
  determined**: no source build was attempted for this note.
- A new supply-chain boundary. Today the image installs a registry tarball whose checksum can be compared
  with the registry. A source build ships an artifact only Axle has built, so provenance, signing and the
  comparison with upstream's published package become Axle's to prove.
- All 29 patches re-authored as source patches, and their tests re-pointed at a built tree.

A cheaper variant is to build upstream's source with its minify option off and keep today's string-anchored
scripts. The option is a plain build setting, so it is plausible. Whether an unminified build of a December
tag runs correctly was **not determined**, and the scripts would still need the refactor work.

Recommendation: one patch in section 4 (`async-session-reply`) is routed here, because nothing else fits.
Its next step is the product decision of recommendation 3, not a source build.

## 4. Route for each patch

Routes: **drop** (upstream may now cover it; **blocked** pending a passing consumer-side behavioral or
runtime repro on the target build), **config/hook** (configuration or plugin hook; **blocked** pending a
passing consumer-side behavioral or runtime repro on the target build), **re-express** (name-scoped edit of
the bundle, section 3.3), **source** (cannot be done sanely against the bundle), **keep** (the pin's script
still applies as it is, the trivial case of re-express). Every **drop** and **config/hook** entry below is
provisional; none of their consumer-side repros have been run. "December" is `2026.12.20`; `2026.12.17` has
the same route in every row. "Seams" counts the edited declarations on `2026.12.20` as U/C/R/G: unchanged
apart from minification / changed but the edit still fits the same named function / refactored or moved /
gone. Hours are for one patch on one build, including its test.

| # | Patch | Set | Route on `2026.11.34` | Route on December | Forms | Upstream fixed? (11.34 / December) | Seams U/C/R/G | Hours 11.34 | Hours December | Test |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `async-session-reply` | listed | source | source | none that is sane as a dist edit | no / no; upstream changed the peer-reply contract on December builds | 0/0/2/1 | 16 to 32 | 16 to 32 | helper test: none; `upstream.test.mjs`: port |
| 2 | `auth-logout-readonly` | listed | re-express | re-express | add function x2, scoped anchor x2 | no / no | 0/2/0/0 | 2 to 6 | 2 to 6 | port |
| 3 | `auth-status-health` | listed | re-express | drop | 11.34: add function, scoped anchor | no / fully, in a different shape | 1/1/0/0 | 2 to 6 | 4 to 8 | port (11.34); remove (December) |
| 4 | `browser-screenshot-timeout` | listed | re-express (worked) | re-express (worked) | scoped anchor x2 (one top-level constant initializer, one top-level function) | no / no | 2/0/0/0 | 1 to 2 | 1 to 2 | new: `worked/browser-screenshot-timeout/behavior.test.mjs` (no upstream test exists) |
| 5 | `channel-new-root` | listed | re-express | re-express | core: add function, replace, scoped anchors, one seam redesigned. Plugin half: keep the formatted-text script, refresh 4 anchors, redesign 1 | no / no | core 6/6/6/0, plugins 2/3/2/0 | 13 to 24 | 13 to 24 | `new-root.test.mjs`: port; `teams-payload.test.mjs`: expected unchanged, not run |
| 6 | `compaction-reliability` | listed | re-express | config/hook | 11.34: install and import, wrap, replace, about 20 scoped anchors. December: `contextTokens` for the budget clamp; the rest only as a context-engine plugin | partly / partly (upstream redesigned compaction) | 2/5/3/2 | 13 to 24 | 16 to 40 | helper cases: none; dist case: port |
| 7 | `docx-inbound-text` | listed | re-express | re-express | install and import, wrap, scoped anchor x3 in a nested function | no / no | 1/0/1/0 | 3 to 6 | 3 to 6 | helper cases: none; dist case: port |
| 8 | `effective-tools-full-registry` | listed | re-express | re-express | scoped anchor x1 | no / no | 1/0/0/0 | 2 to 6 | 2 to 6 | port |
| 9 | `gated-tool-output-schema` | listed | drop | drop | none | fully / fully | 0/3/0/0 | 1 to 2 | 1 to 2 | remove with the patch |
| 10 | `mattermost-proxy-bypass` | listed | re-express | re-express | install and import, add function, two literal edits (or one wrap) | no / no | 3/1/0/0 | 2 to 4 | 2 to 4 | helper cases: none; runtime case: port |
| 11 | `mcp-child-bounds` | listed | config/hook + re-express | config/hook + re-express | idle TTL: `mcp.sessionIdleTtlMs`. Cap: install and import, scoped anchor, sweep rewritten on upstream's new helpers | partly / partly (eviction exists, limit fixed at 256) | 0/2/1/0 | 3 to 6 | 3 to 6 | none (helper-only test) |
| 12 | `memory-session-isolation` | listed | re-express | re-express | install and import, scoped anchor x2 | no / no | 0/2/0/0 | 3 to 6 | 3 to 6 | port |
| 13 | `model-probe-serving-attribution` | listed | drop | drop | none | candidate / candidate (native fields in `dist`; sidecar RPC contract unverified) | 0/1/0/0 | 3 to 6 | 3 to 6 | remove with the patch (blocked on sidecar repro) |
| 14 | `oauth-expired-refresh` | listed | re-express | drop | 11.34: install and import, scoped anchor in a nested closure | no / fully for the core intent | 0/1/0/0 | 3 to 6 | 2 to 4 | helper cases: none; dist cases: port (11.34) or remove |
| 15 | `parent-tool-call-id-cap` | listed | re-express | re-express | install and import, wrap, scoped anchor x2, replace | no / no | 1/2/0/0 | 2 to 6 | 2 to 6 | helper case: none; dist cases: port |
| 16 | `preflight-compaction-fallback` | listed | drop | drop | none (fallback: one scoped anchor) | partly / partly: the failure status now reaches the classifier | 1/0/0/0 | 1 to 2 | 1 to 2 | remove, or keep the behavior case as a regression check |
| 17 | `provider-account-error` | listed | re-express | re-express | add function, scoped anchor x2, wrap x2 | no / no | 1/2/1/0 | 3 to 6 | 3 to 6 | port |
| 18 | `session-list-catalog` | listed | re-express | re-express | install and import, replace, wrap, scoped anchors; `prepareSelection` redesigned | no / no | 3/5/3/0 | 13 to 24 | 13 to 24 | none (helper-only tests); no dist-level test exists |
| 19 | `session-pin-fallback` | listed | re-express | re-express (reduced) | replace or scoped anchor on the strict return; add function; scoped anchors for the log fields | partly / partly: a user pin in chat now keeps the fallbacks | 1/6/0/0 | 7 to 12 | 5 to 10 | port |
| 20 | `session-stream-index` | listed | re-express | re-express | install and import, scoped anchors at class-method level; December: drop two edits upstream made obsolete | no / partly (retained windows only) | 3/6/0/0 | 7 to 12 | 13 to 24 | port (three behavioral suites) |
| 21 | `session-tool-isolation` | listed | re-express | re-express | install and import, wrap, replace, scoped anchors; search filter redesigned | no / no | 1/3/2/1 | 7 to 12 | 7 to 12 | `unit.test.mjs`: chunk names; `isolation.test.mjs`: port |
| 22 | `sessions-send-provenance-run` | listed | re-express | re-express | scoped anchor x1 in `executeSessionsSend` | no / no | 0/1/1/0 | 1 to 2 | 1 to 2 | port |
| 23 | `subscription-quota-cooldown` | listed | re-express | re-express | install and import, wrap, replace, add key, about 20 scoped anchors | no / partly (one provider's reset only) | 0/18/0/0 | 13 to 24 | 13 to 24 | `reset.test.mjs`: none; `quota.test.mjs`: port |
| 24 | `usage-oauth-record` | listed | re-express | re-express | install and import, scoped anchors x7 | no / no | 2/5/0/0 | 7 to 12 | 7 to 12 | none (helper-only test) |
| 25 | `xai-usage-failover` | listed | re-express (worked) | re-express (worked) | wrap, scoped anchor | no / no | 0/2/0/0 | 1 to 2 | 1 to 2 | ported: `worked/xai-usage-failover/behavior.test.mjs` |
| 26 | `msteams-private-channel` | plugin-only | keep | keep | none: the pin's script passes | no / no | 5/0/0/0 | 1 to 2 | 1 to 2 | no test exists |
| 27 | `mattermost-team-channels` | plugin-only | re-express (worked) | re-express (worked) | replace, import, scoped anchor, add function | no / no | 0/1/1/0 | 1 to 2 | 1 to 2 | own test passes unchanged |
| 28 | `msteams-channel-reference` | plugin-only | re-express (worked) | re-express (worked) | scoped anchor, add function | no / no | 0/0/1/0 | 1 to 2 | 1 to 2 | own test passes unchanged |
| 29 | `msteams-line-breaks` | plugin-only | keep | keep | none: the pin's script passes | no / no | 2/0/0/0 | 1 to 2 | 1 to 2 | own test: 5 of 6 pass, as on the pin (section 4.1) |
| | **Total** | | | | | | | **133 to 258** | **141 to 284** | |

### Per route

| Route | Patches on `2026.11.34` | Hours | Patches on December | Hours |
| --- | --- | --- | --- | --- |
| drop | 3 | 5 to 10 | 5 | 11 to 22 |
| config/hook | 0 | 0 | 1 | 16 to 40 |
| config/hook + re-express | 1 | 3 to 6 | 1 | 3 to 6 |
| re-express | 22 | 107 to 206 | 19 | 93 to 180 |
| keep | 2 | 2 to 4 | 2 | 2 to 4 |
| source | 1 | 16 to 32 | 1 | 16 to 32 |
| **Total** | 29 | 133 to 258 | 29 | 141 to 284 |

### 4.1 Evidence and notes per patch

Excerpts are from the extracted packages. Chunk names are under `dist/` of the named build. All of this is
from reading code and documentation; nothing from a newer build was started, and **none of the consumer-side
behavioral or runtime repros required for drops or configuration/hook route changes have been run**. "Not
determined" is said where that is the case.

**Drops (all blocked pending passing consumer-side repro on the target build)**

- `gated-tool-output-schema` (both builds). Upstream now registers a gated result as a refusal and skips
  schema validation for it. `agent-tool-availability-CntdnYiX.mjs` (`2026.11.34`):
  ``markToolExecutionRefused(textResult(t,{gated:true}),{kind:`gated`,reason:t})``. `tool-search-*.mjs` reads
  it back with `readToolExecutionRefusal` before any schema check. Neither name exists in the pin's chunks.
  One difference: upstream returns the gated message, where the patch threw `was blocked before execution`.
  **Blocking repro (not run):** invoke a gated tool on the target build through the real tool-search and
  caller paths, confirm schema validation does not fail, and confirm no consumer matches the old
  `was blocked before execution` text.
- `preflight-compaction-fallback` (both builds). The gap was a `catch` in `compactEmbeddedAgentSessionDirect`
  that reduced the cooldown error to its text. On `2026.11.34` (`compact-DiXixklY.mjs`) and `2026.12.20`
  (`compact-Cy45RJLS.mjs`) the catch keeps `reason`, `status` and `code`, and the classifier rebuilds the
  error with them. Not determined: a cooldown whose reason is `unknown` may still not hop. **Blocking repro
  (not run):** trigger preflight compaction failure during a provider cooldown on the target build, including
  the `unknown` reason case, and confirm fallback hops to the next model; if it fails, the drop is blocked
  and the fallback is one scoped anchor.
- `model-probe-serving-attribution` (both builds). The run result in `dist` appears to name the serving
  model in `meta.executionTrace.winnerProvider` and `winnerModel`, and `agentMeta.provider` and `model` (true
  on the pin as well). **Consumer reader:** `servingModelOf` / `runModelProbe` in
  `services/sidecar/src/modelprobe.js`, which currently reads `result.meta.agentMeta.axleServed.model` and
  returns `null` (recorded as outcome `unknown`) when absent; it deliberately refuses to trust
  `agentMeta.model` alone so a fallback cannot certify a dead subscription. Not determined: whether the
  gateway `agent` RPC returns `meta.executionTrace` (or accurate `agentMeta.provider`/`model`) unchanged to
  the sidecar across direct, fallback and proxied routes, and whether those fields reliably distinguish
  `served` from `served-on-fallback`. While reading, the existing pin patch looked as if it may be a silent
  no-op on `2026.10.35` (the patch writes `input.agentMeta`; the function's meta object is
  `input.prepared.agentMeta`). That was not checked at runtime. **Blocking repro (not run):** dropping the
  patch or updating `services/sidecar/src/modelprobe.js` is **blocked** until a runtime repro exercises
  `modelprobe.js` against the target gateway's `agent` RPC for direct served, fallback
  (`served-on-fallback`), and proxied turns, and verifies whether the current pin patch actually stamps
  `agentMeta.axleServed` on `2026.10.35`.
- `auth-status-health` (December builds only). `models-auth-status-CK1jU-7Z.mjs` (`2026.12.20`) reports
  `cooldownUntil`, `cooldownReason`, `disabledUntil` and `disabledReason` on each profile, active windows
  only: ``const u=isActiveUnusableWindow(r?.cooldownUntil,a)?r?.cooldownUntil:void 0``. The fields are flat,
  not under `health`, and a short auth cooldown is `cooldownReason: "auth"`. Readers of `health` in
  `services/pulse/lib/` change with the drop. `2026.11.34` has none of this, so the patch is re-expressed
  there. **Blocking repro (not run):** on `2026.12.20`, exercise the `services/pulse/lib/` readers against
  real gateway auth-status output for active cooldown, short auth cooldown, disabled profile and expired
  (inactive) window cases.
- `oauth-expired-refresh` (December builds only). `embedded-agent-Cz541iAf.mjs` (`2026.12.20`) adds
  `canForceRefreshOAuthAuthError`: any 401 classified `auth` on an OAuth profile with a refreshable grant
  forces one refresh and retries. Not upstream: the ten-minute gate across runs and marking `auth_permanent`
  when the exchange fails. One interaction to settle: `subscription-quota-cooldown` classifies
  "invalidated oauth token" as `auth_permanent`, which would skip the native refresh. **Blocking repro (not
  run):** on `2026.12.20`, exercise an expired OAuth 401 (including alongside `subscription-quota-cooldown`
  classification) and a failed token exchange against the target gateway to confirm refresh, retry and
  failure behavior.

**Configuration or plugin hook (all blocked pending passing consumer-side repro on the target build)**

- `mcp-child-bounds`, idle TTL half (both builds). `mcp.sessionIdleTtlMs` is a documented key
  (`docs/gateway/config-extensions.md`) and the chart already writes it. The dist edit only supplied a
  default when the key is unset. The live cap has no key: upstream now evicts the oldest idle runtime at a
  fixed limit of 256. Changing that literal is not the patch: upstream refuses when nothing is idle, and the
  patch lets a busy burst exceed the cap. On December builds stdio servers start on first use; whether that
  makes the cap unnecessary is a measurement, not determined. **Blocking repro (not run):** prove on the
  target build with the rendered spoke configuration that `mcp.sessionIdleTtlMs` retires idle MCP children
  as expected, and confirm whether the default-when-unset path is ever reached.
- `compaction-reliability` (December builds). The budget clamp is a catalog field (`contextTokens`, "effective
  runtime context cap", `docs/plugins/manifest/models.md`). The rest has no seam: `resolveCompactionThreshold`
  and `runSessionCompactionIfNeeded` are gone, `agents.defaults.compaction.model` is no longer read by core,
  and compaction runs inside the embedded run at 85% of the window. The only seam that could carry a model
  chain and a local truncate is a context-engine plugin that owns compaction
  (`docs/concepts/context-engine.md`). That is a new design, not a port, and whether it can also control the
  threshold and the user-facing failure text was not determined. Chart values that set a compaction model
  need review with any December move, whatever happens to the patch. On `2026.11.34` the seams still exist
  and the patch is a large re-express. **Blocking repro (not run):** moving away from the patch on December
  builds is **blocked** until a context-engine plugin (or explicit product decision retiring the behavior)
  and the `contextTokens` budget clamp are exercised end-to-end on the target build, including threshold,
  fallback model chain, local truncate and user-facing failure text.

**Partial alternatives that do not change the route**

- `provider-account-error`: a provider plugin's `formatUserFacingError` hook can carry the wording, only for
  a provider plugin Axle owns. Nothing carries the cooldown half.
- `session-pin-fallback` (December): upstream now keeps the configured fallbacks for a pin a person set in
  chat (`model-selection-config-CUUxlLox.mjs`). A legacy pin with no recorded source stays strict, and which
  entry points count as chat was not traced. The log fields have no upstream equivalent. So the patch is
  reduced, not dropped.
- `channel-new-root`: a spawned child marked `visible: true` keeps the `message` tool, which may cover the
  `channelPost` half. Whether that child is acceptable for the use case was not determined. Nothing covers
  `newRoot`.
- `session-list-catalog`: `mcp.sessionIdleTtlMs` retires idle children, later than the patch does. Nothing
  covers the shared catalog.
- `mattermost-proxy-bypass`: no OpenClaw key. Allowing the chat host at the egress proxy would remove the
  need. That is a platform decision.
- `browser-screenshot-timeout`: no key for the default. A caller can pass `timeoutMs` per call.

**Re-express: what makes the expensive ones expensive**

- `channel-new-root`: 17 core edit sites in 9 chunks, three of which moved chunk (one again between
  `2026.12.17` and `2026.12.20`). The subagent deny list was rebuilt upstream, so that edit is a rewrite. In
  the Mattermost plugin the single-post result became chunked multi-post sending, so the receipt stamp is a
  redesign.
- `subscription-quota-cooldown`: about 31 anchors in 18 declarations over 13 chunks, a new RPC, a CLI command
  and a scope entry. No seam is gone. It splits into four pieces that can ship separately.
- `session-list-catalog`: the nested `prepareSelection` that seven edits target was restructured, and the map
  three of them re-key no longer exists. There is no dist-level test for its 20 splice sites.
- `session-stream-index`: the helper calls about 35 upstream internals by chunk and alias. On December builds
  upstream handles retained windows itself, so two edits are obsolete and the retained-window tests need a
  redesign. If this cannot be kept current, proposing the streamed path upstream is the sustainable route.
- `session-tool-isolation`: on December builds `resolveSessionToolAccess` became a thin wrapper, which suits
  a wrap. The search tool no longer lists sessions on the tool side, so the search filter is a redesign.
- `usage-oauth-record`: eight sites in six chunks. It shares two anchors with other patches.

**Patches that edit the same statement.** A port must keep the apply order or make these edits independent:
`markAuthProfileFailure` (`provider-account-error`, `subscription-quota-cooldown`, `usage-oauth-record`);
`compactEmbeddedAgentSessionDirect` (`session-pin-fallback`, `preflight-compaction-fallback`,
`compaction-reliability`); the `markEmbeddedRunAuthProfileSuccess` call (`model-probe-serving-attribution`,
`usage-oauth-record`); `modelsAuthStatusHandlers` (`auth-status-health`, `subscription-quota-cooldown`,
`usage-oauth-record`).

**Keep.** `msteams-private-channel` and `msteams-line-breaks` still match exactly once per anchor, in the same
functions. Both were applied to a copy of the plugin on `2026.11.34`, `2026.12.17` and `2026.12.20`: apply
mode exits 0 and `node --check` passes on the three changed modules. The code around the edits grew, and the
body of the Teams formatter was rewritten between the two edit sites of `msteams-line-breaks`, so their
behavior on a newer build still needs a runtime check. `msteams-private-channel` has no test.

`msteams-line-breaks/line-breaks.test.mjs` passes 5 of 6 cases against each patched copy. The failing case,
"formatMSTeamsMarkdown returns through the helper", asserts the text of a return statement that the plugin
no longer has. It fails the same way against the patched pin (`2026.10.35`), so it is a stale assertion in
the test and not an effect of the newer builds. Only the `check-patches` step of `cloudbuild.yaml` runs this
test; CI does not. It is left as found here and should be fixed in its own change.

**`2026.12.17` compared with `2026.12.20`.** Every route is the same. Differences seen: one edited
declaration (`STANDARD_MESSAGE_ACTION_PARAM_KEYS`) sits in a differently named chunk, and several patched
functions have different text
(`modelsAuthStatusHandlers`, `loadProviderUsageSummary`, `executeMessageSend` among them). A port to one
December build should be expected to need small fixes on the next, as section 5.3 shows.

## 5. Worked patches

Four patches were re-expressed in the form of section 3.3 and verified on `2026.11.34`, `2026.12.17` and
`2026.12.20`. They are additive files under `tools/openclaw-patch-check/worked/`. Nothing in the image build
loads them, and the existing `patch.py` scripts are unchanged.

| Patch | Kind of target | Why the pin's script fails | Forms shown | Modules changed |
| --- | --- | --- | --- | --- |
| `xai-usage-failover` | Core package, minified. One bundled extension module and one core chunk | Minification only for the signal edit. The classifier was also changed upstream (a new `errorType` branch) | wrap with fingerprint; scoped anchor with a captured local | `extensions/xai/index.js`, `assistant-message-failures-*.mjs` |
| `browser-screenshot-timeout` | Core package, minified. Two core chunks | Minification only. The first site is top-level constant `DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS`; the second site (`?? 2e4`) is a local constant inside top-level function `browserScreenshotAction`, not a top-level constant | declaration-kind-aware lookup (`kind: 'const'`) and `replaceInConstant`; function lookup and `replaceInFunction` with a captured local | `constants-*.mjs`, `client-*.mjs` |
| `mattermost-team-channels` | `@openclaw/mattermost`, formatted ES modules | Upstream changed the code: the directory listing compares NFC-normalized text, and `resolveChannelIdByName` was inlined into `sendMessageMattermost` | replace with fingerprint; import with alias resolved from the exporting chunk; scoped anchor; add function | `channel.runtime-*.mjs`, `send-*.mjs` |
| `msteams-channel-reference` | `@openclaw/msteams`, formatted CommonJS | Upstream inlined `findConversationReference` into `resolveMSTeamsSendContext` | scoped anchor; add function | `send-*.cjs` |

The first two are the minified cases. The other two are the upstream-refactor case, which is the larger cost
driver in section 4. The same `xai-usage-failover` patch file also passes check mode on the formatted pin
(`2026.10.35`), and the same `browser-screenshot-timeout` patch file passes check mode, apply, second apply,
`node --check`, the undeclared-identifier guard and its behavior test on a copy of `2026.10.35`: one patch
text fits formatted and minified code. The two plugin patches are written for the newer plugin code and fail
closed on the pin, as they should.

### 5.1 Verification

```bash
tools/openclaw-patch-check/run-tests.sh
python3 tools/openclaw-patch-check/patch_anchor_report.py fetch --version <version> --workdir <dir>
npm ci --prefix tools/isolation        # acorn, used by the helper and by check-undeclared.mjs
tools/openclaw-patch-check/verify-worked.sh <dir>/package <empty scratch dir>
```

`verify-worked.sh` copies the package, then runs, in order: check mode for the four patches (verified by
content manifest over the whole package copy via `tree_manifest.py`, not mtimes, proving nothing changed);
apply mode; apply mode again (every module must report `already applied`, and a second whole-package content
manifest proves nothing changed); `node --check` on every module that changed (built from the content
manifest difference between the pristine package and the patched copy; it requires exactly seven); the
repository's undeclared-identifier guard, pristine tree against patched tree; the tests against the patched
copy inside a sandbox (requiring Linux `unshare --user --net --pid --fork --kill-child` and Node 24
`--permission`, failing closed if either is unavailable); and a final whole-package content manifest proving no
test modified the copy. The two unchanged channel-plugin tests run under
`env -i unshare --user --net --pid --fork --kill-child node --permission` with read-only filesystem access
scoped strictly to the patched `dist/` and the test's own directory. The two worked behavior tests run with a
stripped environment (`env -i`), parse statically with acorn in the outer process, and execute extracted
function code only inside `worked/lib/sandbox-eval.mjs` (isolated user/network/PID namespaces, zero filesystem
flags, zero child processes/workers/addons, no network including host loopback, empty `env`, `cwd: '/'`, and a
`SIGKILL` timeout). Remaining limits: there is no mount namespace, seccomp filter, or cgroup CPU/memory limit,
so filesystem isolation relies on Node `--permission` defense-in-depth (see
`tools/openclaw-patch-check/README.md`). It removes the copy on exit.

> **Not CI-enforced:** Neither `tools/openclaw-patch-check/run-tests.sh` nor
> `tools/openclaw-patch-check/verify-worked.sh` runs in CI today. Adding CI enforcement is a separate change
> outside the pull request that introduced these tools. The owner checkpoint must **not** treat these
> local-only tests or worked-patch verification outputs as CI-enforced evidence: any checkpoint decision
> must either run the suite on the commit under review and record the commands, commit SHA, date and
> outcomes, or explicitly treat the result as unverified by CI.

Output for `2026.12.20` (Node 24.22.3, run 2026-12-27), with timings and zero-count summary lines removed:

```text
[verify] openclaw 2026.12.20
[verify] check xai-usage-failover
  anchor ok: index.js
  anchor ok: assistant-message-failures-BCRUZsHp.mjs
[verify] check browser-screenshot-timeout
  anchor ok: constants-zheKkSzJ.mjs
  anchor ok: client-Dkn25uis.mjs
[verify] check mattermost-team-channels
  anchor ok: channel.runtime-DoZmQNrR.mjs
  anchor ok: send-B2Us9B8s.mjs
[verify] check msteams-channel-reference
  anchor ok: send-deOQe74S.cjs
[verify] check mode wrote nothing
[verify] apply xai-usage-failover
  patched: index.js
  patched: assistant-message-failures-BCRUZsHp.mjs
[verify] apply browser-screenshot-timeout
  patched: constants-zheKkSzJ.mjs
  patched: client-Dkn25uis.mjs
[verify] apply mattermost-team-channels
  patched: channel.runtime-DoZmQNrR.mjs
  patched: send-B2Us9B8s.mjs
[verify] apply msteams-channel-reference
  patched: send-deOQe74S.cjs
[verify] apply xai-usage-failover
  already applied: index.js
  already applied: assistant-message-failures-BCRUZsHp.mjs
[verify] apply browser-screenshot-timeout
  already applied: constants-zheKkSzJ.mjs
  already applied: client-Dkn25uis.mjs
[verify] apply mattermost-team-channels
  already applied: channel.runtime-DoZmQNrR.mjs
  already applied: send-B2Us9B8s.mjs
[verify] apply msteams-channel-reference
  already applied: send-deOQe74S.cjs
[verify] node --check ok: assistant-message-failures-BCRUZsHp.mjs
[verify] node --check ok: client-Dkn25uis.mjs
[verify] node --check ok: constants-zheKkSzJ.mjs
[verify] node --check ok: extensions/mattermost/dist/.setup/channel.runtime-DoZmQNrR.mjs
[verify] node --check ok: extensions/mattermost/dist/.setup/send-B2Us9B8s.mjs
[verify] node --check ok: extensions/msteams/dist/.setup/send-deOQe74S.cjs
[verify] node --check ok: extensions/xai/index.js
[patches] undeclared-identifier check ok (7 patched modules)
✔ patched tree is present
✔ bare town-square stays ambiguous across teams
✔ team-name/channel resolves to that team's channel
✔ team-id/channel (inbound group_space) resolves
✔ unique names and display names still resolve
✔ channel:<name> by-name resolver is patched
✔ channel:town-square shared by teams is refused, naming the teams
✔ channel:<team>/<name> and <team-id>/<name> resolve to that team's channel
✔ channel:<unique-name> still resolves
ℹ tests 9
ℹ pass 9
ℹ fail 0
✔ patched tree is present
✔ a stored reference is used as before
✔ an unseen channel gets a reference built from a stored channel reference
✔ no channel reference stored, or a non-channel id: still null
ℹ tests 4
ℹ pass 4
ℹ fail 0
✔ OPENCLAW_DIST is set
✔ upstream alone misses the quota sentence, the capacity sentence and a bare 401 (control)
✔ patched xAI hook fails over the exact quota body and HTTP 401
✔ patched failover signal reads HTTP 401 from errorCode only when the message has no status
ℹ tests 4
ℹ pass 4
ℹ fail 0
✔ OPENCLAW_DIST is set
✔ upstream alone defaults both screenshot timeout sites to 20s (control)
✔ patched screenshot timeout sites default to 60s and keep explicit timeoutMs
ℹ tests 3
ℹ pass 3
ℹ fail 0
[verify] openclaw 2026.12.20: all steps passed
```

| Build | Check mode | Apply mode | Second apply | `node --check` | Undeclared-identifier guard | Tests against the patched copy | Exit |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `2026.11.34` | 7 modules `anchor ok`, nothing written | 7 `patched` | 7 `already applied` | 7 of 7 ok | ok (7 modules) | 9 + 4 + 4 + 3 pass, 0 fail | 0 |
| `2026.12.17` | 7 modules `anchor ok`, nothing written | 7 `patched` | 7 `already applied` | 7 of 7 ok | ok (7 modules) | 9 + 4 + 4 + 3 pass, 0 fail | 0 |
| `2026.12.20` | 7 modules `anchor ok`, nothing written | 7 `patched` | 7 `already applied` | 7 of 7 ok | ok (7 modules) | 9 + 4 + 4 + 3 pass, 0 fail | 0 |

The offline suite (`tools/openclaw-patch-check/run-tests.sh`, run 2026-12-27): 30 Python tests pass, 0 fail;
31 Node tests pass, 0 fail (22 in `worked/lib/named-patch.test.mjs` and 9 in
`worked/lib/sandbox-eval.test.mjs`).

### 5.2 Which test is "the patch's own test"

- `mattermost-team-channels`: the patch's own test,
  `services/gateway-image/patches/mattermost-team-channels/team-channels.test.mjs`, **unchanged**, run with
  `OPENCLAW_DIST` set to the patched copy inside
  `unshare --user --net --pid --fork --kill-child node --permission` (read-only access
  scoped to the patched `dist/` and the test directory). 9 pass.
- `msteams-channel-reference`: the patch's own test,
  `services/gateway-image/patches/msteams-channel-reference/channel-reference.test.mjs`, **unchanged**, run
  under the same read-only sandbox. 4 pass.
- `xai-usage-failover`: the patch's own test, `classify.test.mjs`, **cannot run against any package**. It
  writes formatted fixtures of the two upstream functions and applies `patch.py` to them; it never reads an
  OpenClaw `dist`. It still passes as it does today, and proves nothing about a newer build. The worked
  patch therefore ships `worked/xai-usage-failover/behavior.test.mjs`: the same cases and expected values,
  run against the functions taken by name from the patched copy inside `worked/lib/sandbox-eval.mjs`
  (isolated user/network/PID namespaces, zero filesystem flags, no network, empty `env`, `cwd: '/'`, timeout), plus a control that runs the same inputs
  through the unpatched build and shows upstream alone still misses them. 4 pass. This is a ported test, not
  the patch's own test, and the acceptance check in #2884 should be read with that in mind.
- `browser-screenshot-timeout`: **no upstream test exists** in `services/gateway-image/patches/browser-screenshot-timeout/`.
  The worked patch ships `worked/browser-screenshot-timeout/behavior.test.mjs`, which parses the top-level
  constant initializer (`kind: 'const'`) statically with acorn via `parseNumericLiteral` (no execution) and
  runs `browserScreenshotAction` with stand-in dependencies inside `worked/lib/sandbox-eval.mjs` against
  both the patched copy and the unpatched control. 3 pass.

### 5.3 What the worked patches showed about upkeep

The same verification for the three patches worked on 2026-12-26 (`xai-usage-failover`,
`mattermost-team-channels`, and `msteams-channel-reference`) was run on the two builds the registry tags moved
to while this note was written (`browser-screenshot-timeout` was not run on those two builds):

- `2026.11.35`: all steps pass, no change to any patch.
- `2026.12.21`: `xai-usage-failover` passes check mode. `mattermost-team-channels` **fails closed** in check
  mode: `listMattermostDirectoryGroups ... has fingerprint 644ccff9c660be4c, not a reviewed one`. Upstream
  changed two lines of that function one build later (the query now also matches a channel id). Nothing was
  written. This is the replace form doing its job, and it is also the recurring cost of that form: each
  upstream edit to a replaced function is a review and a re-port. The patch was not updated for `2026.12.21`
  here.

The wrap of `classifyXaiFailoverReason` shows the other side. Upstream changed that function's logic between
the pin and `2026.11.34`, and the wrapper needed only a new reviewed fingerprint, because it relies on the
function's return contract and not on its body.

## 6. Cost

All figures are engineering hours for a maintainer or coding agent who knows the patch set, with the
packages extracted locally. They are estimates from reading code, sized in four classes per patch per build:
up to 2 hours, 3 to 6, 7 to 12, and 13 to 24. Nothing but the four worked patches was ported to test them.

### 6.1 Patch work for one move

| Item | To `2026.11.34` | To `2026.12.20` |
| --- | --- | --- |
| The 29 patches by route (section 4, "Per route") | 133 to 258 | 141 to 284 |
| Adopt the name-scoped form in the build: Node and acorn in the build stage, `apply.sh` and the Dockerfile plugin block running the new scripts, CI and `cloudbuild.yaml` wiring, smoke lines | 16 to 24 | 16 to 24 |
| Integration: apply the full set in image order on the target, resolve the shared-statement order, run the undeclared-identifier guard, fix what the set breaks together | 8 to 16 | 8 to 16 |
| **Total** | **157 to 298** | **165 to 324** |

By route on `2026.12.20`: drop 11 to 22 hours (five patches, including the runtime repro and the two reader
changes), configuration or hook 19 to 46 (two patches, most of it the compaction redesign), re-express 93 to
180 (19 patches), keep 2 to 4 (two patches), source 16 to 32 (one patch, costed as a redesign, not as a
source build). On `2026.11.34`: drop 5 to 10 (three patches), configuration or hook 3 to 6 (one), re-express
107 to 206 (22), keep 2 to 4 (two), source 16 to 32 (one).

Four patches carry about 40 percent of either total: `channel-new-root`, `subscription-quota-cooldown`,
`session-list-catalog` and `compaction-reliability`. A decision to retire or defer any of them moves the
total more than any choice of form.

### 6.2 Assumptions

1. One target build. Each further build costs again: a re-check of every fingerprint and anchor, and a
   re-port of the functions upstream changed. Between `2026.11.34` and `2026.12.20`, 81 of 125 edited
   declarations changed text. Section 5.3 shows one replace-form patch needing a re-port one build later.
2. The hours include porting each patch's test to run against the patched target. They do not include
   writing dist-level tests where none exist today (`session-list-catalog`, `usage-oauth-record`,
   `mcp-child-bounds`, `browser-screenshot-timeout`, `msteams-private-channel`).
3. Every drop and every configuration/hook route change is blocked on a passing consumer-side behavioral
   or runtime repro on the target build (none have been run yet). A drop costs its repro. If a repro fails,
   the patch moves to re-express at the size given in section 4.1.
4. `async-session-reply` and the December form of `compaction-reliability` are costed as redesigns after a
   product decision. If the decision is to retire them, subtract 16 to 32 and 16 to 40 hours.
5. Review of each ported patch by a second reader is included at the level the repository asks of any
   change. A separate security review of the three isolation patches is not included.
6. No allowance for a patch that turns out not to work at runtime although its anchors and its test pass.
   The estimate has no contingency line; treat the upper bound as the planning figure.

### 6.3 The rest of a pin move

Not patch work, and not in the totals above: the pre-move checks of the runbook (configuration schema, state
migration, Node engine, plugin packaging), the `tools/isolation` harness and its lock file, the version
strings in CI and the build manifests, the image build and smoke, runtime verification, and attention during
testbed, canary and spoke windows. From the size of #1911 outside its patch files, and the follow-up chart
changes `2026.10.35` needed, a rough figure is **40 to 80 hours**, excluding soak time. This was not
estimated item by item.

### 6.4 Build from source, for comparison

Rough, and without a build attempt: a build pipeline for the upstream workspace with provenance and signing,
40 to 80 hours once; the 29 patches as source patches with their tests re-pointed, 100 to 200 hours, because
the refactor work in section 4 is the same in source form; then a rebase of every source patch per move. It
is not cheaper for this move. It becomes the better route only if the name-scoped form stops holding.

## 7. Risks of the recommended route

- **Upstream may stop keeping top-level names.** The whole form rests on it. The upstream build comment says
  they are kept for upstream's own update and code-generation needs, which is a reason to expect it to hold,
  not a promise. The check for it is cheap: the anchor report on each new build.
- **A matching anchor is not a working patch.** Check mode and `node --check` prove that an edit lands and
  parses. The undeclared-identifier guard catches a missing import. Only a test that runs the patched
  function, and a runtime check, prove behavior. Every port needs both.
- **Fingerprints cost attention.** Wrap and replace fail closed on any upstream change to the function. That
  is the point, and it means each new build produces review work even when nothing is wrong.
- **Minified code is harder to review.** A reviewer reads pretty-printed output of the target function next
  to the pin's formatted function. Mistakes in that reading are the main quality risk of this route.
- **The patch set is large and still growing.** A patch added on the pin from here on carries this cost
  forward. New patches should be written in the name-scoped form from the start, once it is adopted.

## 8. Not determined

- Runtime behavior of any patch on any newer build, apart from the tests of the four worked patches.
- Every consumer-side behavioral or runtime repro required for the five candidate drops and both
  configuration/hook route changes (none have been run), including `model-probe-serving-attribution` against
  `services/sidecar/src/modelprobe.js` (`servingModelOf` / `runModelProbe`) and whether that patch is a
  silent no-op on the current `2026.10.35` pin.
- Each item marked "not determined" in section 4.1.
- Logic equivalence of functions classified as changed in `compaction-reliability` and
  `subscription-quota-cooldown`: they were confirmed present with the patch's key literals, not compared
  line by line.
- Whether a source build reproduces the published package, how long it takes, and whether an unminified
  build of a December tag runs.
- Routes on `2026.11.35`, `2026.12.21` or later builds. The anchor table is the same on those two; the
  per-patch reading was not repeated.

## 9. What the owner checkpoint needs from this note

Row 7 asks for a target line, a go or no-go and a date. This note supplies, for either line: the patch cost
(section 6.1), the candidate patches that could leave the set once their blocking consumer-side repros pass
(section 4; none of those repros have been run, including `model-probe-serving-attribution` /
`services/sidecar/src/modelprobe.js`), the two requirements that need a decision before any port
(recommendation 3), and the form the remaining patches take (sections 3.3 and 5). It does not rank the two
lines beyond recommendation 5, and it sets no date.

Two gates apply when reading this note at the checkpoint:

1. **Tooling and worked patches are not CI-enforced.** Neither `tools/openclaw-patch-check/run-tests.sh` nor
   `tools/openclaw-patch-check/verify-worked.sh` runs in CI today (CI enforcement is a separate change). Do
   not treat their outputs as CI-enforced evidence: either run them on the commit under review and record the
   commands, commit SHA, date and outcomes, or treat the result as unverified by CI.
2. **No drop or configuration/hook route change is approved by code reading alone.** Each remains blocked
   until its consumer-side behavioral or runtime repro passes on the target build and is recorded.
