# Anchor check of the 29 gateway patch scripts on OpenClaw 2026.10.35, 2026.11.34, 2026.12.17 and 2026.12.20

**Date:** 2026-12-26 · **Kind:** record of a check. Nothing here is built, configured or applied, and the
pinned version is unchanged. Refs #2884.

The gateway image pins OpenClaw `2026.10.35` and applies 29 patch scripts at build time. This note records
whether each script's anchors still match three newer builds, how the check was made, and what it did not
establish. What to do about it is in the
[patch strategy](../design/openclaw-minified-dist-patch-strategy.md). How a pin move would run is in the
[pin-move runbook](../runbooks/openclaw-pin-move.md). A pin move is owner-gated (row 7 and row 8 of the owner
decision on #2758); this note does not propose one.

## Result

| Build | Registry tag on 2026-12-26 | The 25 scripts in `enabled.txt` | The 4 plugin-only scripts | `apply.sh --check` |
|---|---|---|---|---|
| `2026.10.35` | none (the pin) | 25 pass | 4 pass | exit 0 |
| `2026.11.34` | none | 0 pass | 2 pass | exit 1, 25 of 25 failed |
| `2026.12.17` | none | 0 pass | 2 pass | exit 1, 25 of 25 failed |
| `2026.12.20` | none | 0 pass | 2 pass | exit 1, 25 of 25 failed |

All 29 rows pass on the pin. On each newer build the two that pass are `msteams-private-channel` and
`msteams-line-breaks`. The three newer builds fail at the same first anchor in every row, apart from the
hashed chunk names and one row (`oauth-expired-refresh` stops one anchor earlier on `2026.11.34`).

## The 29 scripts

- **25 listed** in `services/gateway-image/patches/enabled.txt`. `apply.sh` runs them, sorted by name, against
  the `openclaw` package before the channel plugins exist in the tree.
- **4 plugin-only**: `msteams-private-channel`, `mattermost-team-channels`, `msteams-channel-reference`,
  `msteams-line-breaks`. They patch `@openclaw/mattermost` or `@openclaw/msteams`. The Dockerfile applies them
  after it copies the plugins into `dist/extensions`.
- **`channel-new-root` runs twice.** It is one of the 25. Its core half applies in the first run. The
  Dockerfile runs the same script again after the plugin copy for its plugin half, where markers make the core
  half a no-op. In check mode on an unpatched tree that already holds the plugins, one run checks both halves,
  so the table has one row for it. See "The second run of `channel-new-root`" below.

## Method

Each build was laid out the way the `check-patches` step of `services/gateway-image/cloudbuild.yaml` lays it
out: the `openclaw` tarball extracted to `package/`, then `@openclaw/mattermost` and `@openclaw/msteams` of
the same version extracted to `package/dist/extensions/<plugin>`. Each script then ran in check mode on a
temporary copy of that layout. Check mode is meant to write nothing, and the report verifies it: it compares
a content manifest of the copy (path, type, mode, size, sha256, symlink target) before and after every run,
and of the package itself before and after the whole report. No run on any of the four builds wrote
anything.

```bash
python3 tools/openclaw-patch-check/patch_anchor_report.py fetch --version <version> --workdir <empty dir>
python3 tools/openclaw-patch-check/patch_anchor_report.py report --package <empty dir>/package --census --apply-sh --no-fail
```

`fetch` runs `npm pack --ignore-scripts` for the three packages and refuses to continue unless each tarball's
sha512 equals the registry's `dist.integrity` and its sha1 equals `dist.shasum`. `report` runs, for each of
the 29 names, `python3 services/gateway-image/patches/<name>/patch.py --dist <copy>/dist --root <copy>
--mode check`, and with `--apply-sh` also `apply.sh --check`. The tables below are that command's output,
unedited. The tool and its tests are in [`tools/openclaw-patch-check`](../../tools/openclaw-patch-check/README.md).

Environment: Linux, Python 3.12.3, Node 24.22.3, repository at `c3c67c57` plus this change. Run on 2026-12-26.
The check was run twice from separately fetched copies of each build; the two extracted trees were identical
and the tables were byte-identical.

Columns:

- **Check mode**: `pass`, or the script's first error. This is what a build would see.
- **File anchors located** and **Text anchors matched**: a second run of the script with recording copies of
  `find_one` and `replace_once` from `patches/_lib.py` that do not stop at a miss. `a/b` means `b` calls were
  reached and `a` of them matched exactly once.
- **Census note**: how many of the script's own inline checks failed (those call `die` directly and are seen
  only when they fail), or why the census run ended early.

## Tarball checksums

Every tarball matched the registry on 2026-12-26 (`npm view <package>@<version> dist --json`).

| Package | sha256 | sha512 (`dist.integrity`) | sha1 (`dist.shasum`) | Registry match |
|---|---|---|---|---|
| `openclaw@2026.10.35` | `c0b74812e460ab261eb408faad1b60162b8369c439572188e99e706ba6a3f469` | `sha512-HJUAz6OeMrpeBVR+ERQqDM0yFBrIJX67RBLi/OKZyaap+TssZrcs3ziHsTIEpUogKBrnrTI2Z2Pi3dvt3hOFpw==` | `86f0f5c89d00bbb663eb3057202285450ea62fb6` | yes |
| `@openclaw/mattermost@2026.10.35` | `04f4d0f3668b712a4fdea2dd71187b1f41498995f457b49078462e209c64990f` | `sha512-amegUnKEcGiqKs8Dq4JiqxjrRBaJwUf0iRhtMYg/kHG/v4X0qqar5QTGCAj3Vt83QdRPfTvfBwpXVlZKh8oPJw==` | `1f1f10faa7a4fb84c6a45198fc8472a60daa9ac9` | yes |
| `@openclaw/msteams@2026.10.35` | `305d15d0d961974c54cfbf7328ee3e4cde34e3cb61dd5ec09aec3a296ff7ba21` | `sha512-48nb1W/8JJUYNpzCXbEa6Id15ZNXp/2ArLxnith07B4YqtSMW2wpsOfCXsEpzwBCVBY9l9d34LKbxl4uVTE2BA==` | `1229f5d9c3af63c21709b44c51b6c943a3d95efb` | yes |
| `openclaw@2026.11.34` | `a44c18d917d532826255abe461fc89b2fbe5696ab3657d3687b3decf89027b05` | `sha512-2NQmpMuHd3fIr+5nM/1VwpIGaF/I4RO7ekaO1WFUnTVEZ2emPRuAVSGhMJvMCq/if7KRYdmyEBhYKbWM9w9fTA==` | `0b6c2d7d29b3c69cd777309597ec546234ccf71f` | yes |
| `@openclaw/mattermost@2026.11.34` | `ae54bdc79b568f9832de48a0105ce9725655eee3f4167c7ff948144297207dd7` | `sha512-pK77aNar3+iW0jyTxXQhmor45COwsiiWFG0+0IZWCXwb7gdnskHPEEuDVKexZffiq0bTH7llCGJfPbOxcnqBfw==` | `ab8f4547093f50cff4286ed7f1cb40fab9e98281` | yes |
| `@openclaw/msteams@2026.11.34` | `e29df2c6a757e440e9877a1e859e34ba234cfb3a63620c3d96f0d827940527a9` | `sha512-cuI/lubRTRPILjd11/uSQVJcdTPgvpSbyB7qLRghdLqvaMhrY9md2aE68RMU6cEt+9YLUgUJhUeHwq1Ki0FYyg==` | `d5cf1585e17c3a13fea91ba856a110ef12da8c9b` | yes |
| `openclaw@2026.12.17` | `0dc3808d51e1c26e860c32fd763b9449fc14f8e951e683141c6cdd188a17f663` | `sha512-UnEfFQuaYms7DV8h7JqOp11KeHwE+UB/4SQ9OhVjkpTs9ENOcRTYL5CMfA9urCJ8zCv7ymj174O63U52RzyXJg==` | `61ff6104e4d051e00b833d0595ceaded593c3c84` | yes |
| `@openclaw/mattermost@2026.12.17` | `d05abf0a222a2972a8b6818b138a89a763b1df8f5cc9cef917f7887b79338d96` | `sha512-+95FXfVf4MrbvgP0Mrkx0ri0j1ZQQI5//uTrtwVa0tSBe+PHhCOfWF7lqdO4vod5srzFZqf/OW1rHezIHOFAxw==` | `c1cef8ce82ba718b99313d7d9fa30914f74736d2` | yes |
| `@openclaw/msteams@2026.12.17` | `efe73ed5ea75ba3a03614ec4ad2043c7eebc07f60f3d77ddde1555f08436e125` | `sha512-8hLXQrhMSyhUgK6bJumlK0i0LNEXStd5evnmc+gEJZikQmfm+OWekwLLyfzklXg1XU+z//hiGlCnkLv43t4AcQ==` | `5b69ffff3dd909e9181eec7005c132c9fa24c664` | yes |
| `openclaw@2026.12.20` | `7cfaf55ab0335a180c33bac718e5aaa260313c1d9bd07d677c8462712f14b46a` | `sha512-L0Go1zZ8hd5skk9X3yxk0kkjv+tPNn1CJAj/T4Cguuii4i6qQ74xiV7WjvNOqgvo+9svAlIhQJii5lPdiiSJ7A==` | `9a268c8ff362fcd52f5a3f832fb32c2879c99358` | yes |
| `@openclaw/mattermost@2026.12.20` | `8ec83d2f83ad633f1bd5f83a1b404837d6f80b672becbd228f68fa8d90661956` | `sha512-jlTYd21/XAFlJ6YuGnabHRy0htu+Do4I3b6IYWOriZcYJBwMUoUqf9WPDo8rMccxGNscWsAmpLnDNIffFJiE1w==` | `98a1d976eb63b04b4a8cb06e40e58bfb2934a996` | yes |
| `@openclaw/msteams@2026.12.20` | `2fa3ba0f82da6fe5f3a680ccd68884313ee91f33374db1c5747f65963266c532` | `sha512-oxwpWsnk3LDO1WsJmVGrxBJwF8T9s5pMlnzKT+Rm4mgbbAFyI7fWmU/DT8FrJvc1XVM3xTpwrvGEKwYzaw0hDg==` | `0ebbb9696d192c41b38faea8646f925889139223` | yes |

## Build 2026.10.35 (the pin)

| # | Script | Set | Check mode | File anchors located | Text anchors matched | Census note |
|---|---|---|---|---|---|---|
| 1 | `async-session-reply` | enabled.txt | pass | 11/11 | 5/5 |  |
| 2 | `auth-logout-readonly` | enabled.txt | pass | 2/2 | 0/0 |  |
| 3 | `auth-status-health` | enabled.txt | pass | 1/1 | 0/0 |  |
| 4 | `browser-screenshot-timeout` | enabled.txt | pass | 2/2 | 2/2 |  |
| 5 | `channel-new-root` | enabled.txt | pass | 15/15 | 24/24 |  |
| 6 | `compaction-reliability` | enabled.txt | pass | 8/8 | 0/0 |  |
| 7 | `docx-inbound-text` | enabled.txt | pass | 2/2 | 0/0 |  |
| 8 | `effective-tools-full-registry` | enabled.txt | pass | 0/0 | 1/1 |  |
| 9 | `gated-tool-output-schema` | enabled.txt | pass | 2/2 | 0/0 |  |
| 10 | `mattermost-proxy-bypass` | enabled.txt | pass | 1/1 | 0/0 |  |
| 11 | `mcp-child-bounds` | enabled.txt | pass | 2/2 | 0/0 |  |
| 12 | `memory-session-isolation` | enabled.txt | pass | 1/1 | 0/0 |  |
| 13 | `model-probe-serving-attribution` | enabled.txt | pass | 1/1 | 1/1 |  |
| 14 | `oauth-expired-refresh` | enabled.txt | pass | 3/3 | 0/0 |  |
| 15 | `parent-tool-call-id-cap` | enabled.txt | pass | 3/3 | 0/0 |  |
| 16 | `preflight-compaction-fallback` | enabled.txt | pass | 1/1 | 1/1 |  |
| 17 | `provider-account-error` | enabled.txt | pass | 2/2 | 4/4 |  |
| 18 | `session-list-catalog` | enabled.txt | pass | 11/11 | 0/0 |  |
| 19 | `session-pin-fallback` | enabled.txt | pass | 5/5 | 12/12 |  |
| 20 | `session-stream-index` | enabled.txt | pass | 1/1 | 9/9 |  |
| 21 | `session-tool-isolation` | enabled.txt | pass | 2/2 | 0/0 |  |
| 22 | `sessions-send-provenance-run` | enabled.txt | pass | 2/2 | 1/1 |  |
| 23 | `subscription-quota-cooldown` | enabled.txt | pass | 13/13 | 5/5 |  |
| 24 | `usage-oauth-record` | enabled.txt | pass | 6/6 | 0/0 |  |
| 25 | `xai-usage-failover` | enabled.txt | pass | 2/2 | 2/2 |  |
| 26 | `msteams-private-channel` | plugin-only | pass | 2/2 | 5/5 |  |
| 27 | `mattermost-team-channels` | plugin-only | pass | 2/2 | 2/2 |  |
| 28 | `msteams-channel-reference` | plugin-only | pass | 1/1 | 1/1 |  |
| 29 | `msteams-line-breaks` | plugin-only | pass | 1/1 | 2/2 |  |

- enabled.txt scripts: 25 of 25 pass
- plugin-only scripts: 4 of 4 pass
- apply.sh --check: exit 0, 0 of 25 FAILED

## Build 2026.11.34

| # | Script | Set | Check mode | File anchors located | Text anchors matched | Census note |
|---|---|---|---|---|---|---|
| 1 | `async-session-reply` | enabled.txt | FAIL: no file matching ['server-instance-runtime-*.mjs'] containing 'sendRecoveryNotice: async (payload)' | 8/11 | 0/5 |  |
| 2 | `auth-logout-readonly` | enabled.txt | FAIL: no file matching ['auth-logout-*.js', 'auth-logout-*.mjs'] containing 'async function removeModelAuthCredentials(params)' | 0/2 | 0/0 | run ended early: script exited 1 |
| 3 | `auth-status-health` | enabled.txt | FAIL: no file matching ['models-auth-status-*.js', 'models-auth-status-*.mjs'] containing 'function readModelAuthStatusFacts(snapshot, refresh, now) {' | 0/1 | 0/0 | run ended early: script exited 1 |
| 4 | `browser-screenshot-timeout` | enabled.txt | FAIL: anchor not found in constants-zheKkSzJ.mjs: 'const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 2e4;' | 2/2 | 0/2 |  |
| 5 | `channel-new-root` | enabled.txt | FAIL: anchor not found in message-action-runner-_Zzgowgd.mjs: 'function suppressesImplicitThreading(actionParams) {\n\treturn actionParams.topLev' | 8/15 | 1/24 |  |
| 6 | `compaction-reliability` | enabled.txt | FAIL: no file matching ['model-selection-context-*.js', 'model-selection-context-*.mjs'] containing 'function resolveContextTokens(params)' | 3/8 | 0/0 | 23 other failed check(s) |
| 7 | `docx-inbound-text` | enabled.txt | FAIL: no file matching ['file-context-*.js', 'file-context-*.mjs'] containing 'classification.mime === "application/pdf"' | 1/2 | 0/0 | 6 other failed check(s) |
| 8 | `effective-tools-full-registry` | enabled.txt | FAIL: no file matching ['tools-effective-inventory-*.js', 'tools-effective-inventory-*.mjs'] containing 'async function acquireEffectiveToolInventoryRuntimeModelContext(params)' | 0/0 | 0/0 | 1 other failed check(s) |
| 9 | `gated-tool-output-schema` | enabled.txt | FAIL: no file matching ['agent-tool-availability-*.mjs'] containing 'function gateAgentToolExecution(tool, message)' | 0/2 | 0/0 | 5 other failed check(s) |
| 10 | `mattermost-proxy-bypass` | enabled.txt | FAIL: no file matching ['proxy-lifecycle-*.js', 'proxy-lifecycle-*.mjs'] containing 'const NO_PROXY_ENV_KEYS = ["no_proxy", "NO_PROXY"];' | 0/1 | 0/0 | 4 other failed check(s) |
| 11 | `mcp-child-bounds` | enabled.txt | FAIL: no file matching ['agent-bundle-mcp-manager-api-*.mjs'] containing 'const sweepIdleRuntimes = async' | 1/2 | 0/0 | 6 other failed check(s) |
| 12 | `memory-session-isolation` | enabled.txt | FAIL: no file matching ['session-search-visibility-*.js', 'session-search-visibility-*.mjs'] containing 'async function filterMemorySearchHitsBySessionVisibility(params)' | 0/1 | 0/0 | 3 other failed check(s) |
| 13 | `model-probe-serving-attribution` | enabled.txt | FAIL: anchor not found in embedded-agent-6iMOf3l4.mjs: '\t\tmarkEmbeddedRunAuthProfileSuccess({\n\t\t\tauthProfileStateMode: input.runParams.a' | 1/1 | 0/1 |  |
| 14 | `oauth-expired-refresh` | enabled.txt | FAIL: no file matching ['embedded-agent-*.js', 'embedded-agent-*.mjs'] containing 'const maybeRefreshRuntimeAuthForAuthError = async (errorText, retried)' | 2/3 | 0/0 | 3 other failed check(s) |
| 15 | `parent-tool-call-id-cap` | enabled.txt | FAIL: no file matching ['nested-tool-activity-*.mjs'] containing 'function createNestedToolActivity(details)' | 0/3 | 0/0 | 7 other failed check(s) |
| 16 | `preflight-compaction-fallback` | enabled.txt | FAIL: no file matching ['compact-*.js', 'compact-*.mjs'] containing 'const failureError = Object.assign(new Error(result.failure?.rawError ?? reason),' | 0/1 | 0/1 |  |
| 17 | `provider-account-error` | enabled.txt | FAIL: no file matching ['embedded-agent-helpers-*.js', 'embedded-agent-helpers-*.mjs'] containing 'function formatAssistantErrorText' | 1/2 | 0/4 |  |
| 18 | `session-list-catalog` | enabled.txt | FAIL: no file matching ['session-row-projection-*.mjs'] containing 'function changedModelAgents(previous, next)' | 5/11 | 0/0 | 26 other failed check(s) |
| 19 | `session-pin-fallback` | enabled.txt | FAIL: no file matching ['agent-scope-*.js', 'agent-scope-*.mjs'] containing 'function resolveModelFallbackAvailability' | 3/5 | 0/12 |  |
| 20 | `session-stream-index` | enabled.txt | FAIL: no file matching ['extensions/memory-core/manager-runtime.js', 'extensions/memory-core/manager-runtime.mjs'] containing 'async replaceSource(replacement, assertCurrent, prepare)' | 0/1 | 0/9 |  |
| 21 | `session-tool-isolation` | enabled.txt | FAIL: no file matching ['sessions-helpers-*.js', 'sessions-helpers-*.mjs'] containing 'async function resolveSessionToolAccess(params)' | 0/2 | 0/0 | 13 other failed check(s) |
| 22 | `sessions-send-provenance-run` | enabled.txt | FAIL: no file matching ['sessions-spawn-tool-*.mjs'] containing 'function createSessionsSendTool(options)' | 1/2 | 0/0 | run ended early: script exited ERROR: requesterTurnRunId: options?.runId missing in openclaw-tools |
| 23 | `subscription-quota-cooldown` | enabled.txt | FAIL: no file matching ['message-patterns-*.js', 'message-patterns-*.mjs'] containing 'HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [' | 1/2 | 0/1 | run ended early: script exited 1 |
| 24 | `usage-oauth-record` | enabled.txt | FAIL: anchor count 0 in profiles-B1T0dZ9-.mjs: '\t\tconst reduction = {\n\t\t\tkind: "success",\n\t\t\texpectedProfile: profile,' | 3/6 | 0/0 | 12 other failed check(s) |
| 25 | `xai-usage-failover` | enabled.txt | FAIL: anchor not found in index.js: 'function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {\n' | 2/2 | 0/2 |  |
| 26 | `msteams-private-channel` | plugin-only | pass | 2/2 | 5/5 |  |
| 27 | `mattermost-team-channels` | plugin-only | FAIL: anchor not found in channel.runtime-BmtSbyll.mjs: '\t\tconst me = await fetchMattermostMe(client);\n\t\tconst channels = await client.re' | 1/2 | 0/2 |  |
| 28 | `msteams-channel-reference` | plugin-only | FAIL: no file matching ['extensions/msteams/dist/.setup/send-*.cjs'] containing 'async function findConversationReference' | 0/1 | 0/1 |  |
| 29 | `msteams-line-breaks` | plugin-only | pass | 1/1 | 2/2 |  |

- enabled.txt scripts: 0 of 25 pass
- plugin-only scripts: 2 of 4 pass
- apply.sh --check: exit 1, 25 of 25 FAILED

## Build 2026.12.17

| # | Script | Set | Check mode | File anchors located | Text anchors matched | Census note |
|---|---|---|---|---|---|---|
| 1 | `async-session-reply` | enabled.txt | FAIL: no file matching ['server-instance-runtime-*.mjs'] containing 'sendRecoveryNotice: async (payload)' | 8/11 | 0/5 |  |
| 2 | `auth-logout-readonly` | enabled.txt | FAIL: no file matching ['auth-logout-*.js', 'auth-logout-*.mjs'] containing 'async function removeModelAuthCredentials(params)' | 0/2 | 0/0 | run ended early: script exited 1 |
| 3 | `auth-status-health` | enabled.txt | FAIL: no file matching ['models-auth-status-*.js', 'models-auth-status-*.mjs'] containing 'function readModelAuthStatusFacts(snapshot, refresh, now) {' | 0/1 | 0/0 | run ended early: script exited 1 |
| 4 | `browser-screenshot-timeout` | enabled.txt | FAIL: anchor not found in constants-zheKkSzJ.mjs: 'const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 2e4;' | 2/2 | 0/2 |  |
| 5 | `channel-new-root` | enabled.txt | FAIL: anchor not found in message-action-runner-CMoyZ9Gn.mjs: 'function suppressesImplicitThreading(actionParams) {\n\treturn actionParams.topLev' | 8/15 | 1/24 |  |
| 6 | `compaction-reliability` | enabled.txt | FAIL: no file matching ['model-selection-context-*.js', 'model-selection-context-*.mjs'] containing 'function resolveContextTokens(params)' | 3/8 | 0/0 | 23 other failed check(s) |
| 7 | `docx-inbound-text` | enabled.txt | FAIL: no file matching ['file-context-*.js', 'file-context-*.mjs'] containing 'classification.mime === "application/pdf"' | 1/2 | 0/0 | 6 other failed check(s) |
| 8 | `effective-tools-full-registry` | enabled.txt | FAIL: no file matching ['tools-effective-inventory-*.js', 'tools-effective-inventory-*.mjs'] containing 'async function acquireEffectiveToolInventoryRuntimeModelContext(params)' | 0/0 | 0/0 | 1 other failed check(s) |
| 9 | `gated-tool-output-schema` | enabled.txt | FAIL: no file matching ['agent-tool-availability-*.mjs'] containing 'function gateAgentToolExecution(tool, message)' | 0/2 | 0/0 | 5 other failed check(s) |
| 10 | `mattermost-proxy-bypass` | enabled.txt | FAIL: no file matching ['proxy-lifecycle-*.js', 'proxy-lifecycle-*.mjs'] containing 'const NO_PROXY_ENV_KEYS = ["no_proxy", "NO_PROXY"];' | 0/1 | 0/0 | 4 other failed check(s) |
| 11 | `mcp-child-bounds` | enabled.txt | FAIL: no file matching ['agent-bundle-mcp-manager-api-*.mjs'] containing 'const sweepIdleRuntimes = async' | 1/2 | 0/0 | 6 other failed check(s) |
| 12 | `memory-session-isolation` | enabled.txt | FAIL: no file matching ['session-search-visibility-*.js', 'session-search-visibility-*.mjs'] containing 'async function filterMemorySearchHitsBySessionVisibility(params)' | 0/1 | 0/0 | 3 other failed check(s) |
| 13 | `model-probe-serving-attribution` | enabled.txt | FAIL: anchor not found in embedded-agent-D-Sp-HoQ.mjs: '\t\tmarkEmbeddedRunAuthProfileSuccess({\n\t\t\tauthProfileStateMode: input.runParams.a' | 1/1 | 0/1 |  |
| 14 | `oauth-expired-refresh` | enabled.txt | FAIL: no file matching ['profiles-*.js', 'profiles-*.mjs'] containing 'upsertAuthProfileWithLock as u' | 1/3 | 0/0 | 3 other failed check(s) |
| 15 | `parent-tool-call-id-cap` | enabled.txt | FAIL: no file matching ['nested-tool-activity-*.mjs'] containing 'function createNestedToolActivity(details)' | 0/3 | 0/0 | 7 other failed check(s) |
| 16 | `preflight-compaction-fallback` | enabled.txt | FAIL: no file matching ['compact-*.js', 'compact-*.mjs'] containing 'const failureError = Object.assign(new Error(result.failure?.rawError ?? reason),' | 0/1 | 0/1 |  |
| 17 | `provider-account-error` | enabled.txt | FAIL: no file matching ['embedded-agent-helpers-*.js', 'embedded-agent-helpers-*.mjs'] containing 'function formatAssistantErrorText' | 1/2 | 0/4 |  |
| 18 | `session-list-catalog` | enabled.txt | FAIL: no file matching ['session-row-projection-*.mjs'] containing 'function changedModelAgents(previous, next)' | 5/11 | 0/0 | 26 other failed check(s) |
| 19 | `session-pin-fallback` | enabled.txt | FAIL: no file matching ['agent-scope-*.js', 'agent-scope-*.mjs'] containing 'function resolveModelFallbackAvailability' | 3/5 | 0/12 |  |
| 20 | `session-stream-index` | enabled.txt | FAIL: no file matching ['extensions/memory-core/manager-runtime.js', 'extensions/memory-core/manager-runtime.mjs'] containing 'async replaceSource(replacement, assertCurrent, prepare)' | 0/1 | 0/9 |  |
| 21 | `session-tool-isolation` | enabled.txt | FAIL: no file matching ['sessions-helpers-*.js', 'sessions-helpers-*.mjs'] containing 'async function resolveSessionToolAccess(params)' | 0/2 | 0/0 | 13 other failed check(s) |
| 22 | `sessions-send-provenance-run` | enabled.txt | FAIL: no file matching ['sessions-spawn-tool-*.mjs'] containing 'function createSessionsSendTool(options)' | 1/2 | 0/0 | run ended early: script exited ERROR: requesterTurnRunId: options?.runId missing in openclaw-tools |
| 23 | `subscription-quota-cooldown` | enabled.txt | FAIL: no file matching ['message-patterns-*.js', 'message-patterns-*.mjs'] containing 'HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [' | 1/2 | 0/1 | run ended early: script exited 1 |
| 24 | `usage-oauth-record` | enabled.txt | FAIL: anchor count 0 in profiles-BhPuPQuu.mjs: '\t\tconst reduction = {\n\t\t\tkind: "success",\n\t\t\texpectedProfile: profile,' | 3/6 | 0/0 | 12 other failed check(s) |
| 25 | `xai-usage-failover` | enabled.txt | FAIL: anchor not found in index.js: 'function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {\n' | 2/2 | 0/2 |  |
| 26 | `msteams-private-channel` | plugin-only | pass | 2/2 | 5/5 |  |
| 27 | `mattermost-team-channels` | plugin-only | FAIL: anchor not found in channel.runtime-BhlAev_p.mjs: '\t\tconst me = await fetchMattermostMe(client);\n\t\tconst channels = await client.re' | 1/2 | 0/2 |  |
| 28 | `msteams-channel-reference` | plugin-only | FAIL: no file matching ['extensions/msteams/dist/.setup/send-*.cjs'] containing 'async function findConversationReference' | 0/1 | 0/1 |  |
| 29 | `msteams-line-breaks` | plugin-only | pass | 1/1 | 2/2 |  |

- enabled.txt scripts: 0 of 25 pass
- plugin-only scripts: 2 of 4 pass
- apply.sh --check: exit 1, 25 of 25 FAILED

## Build 2026.12.20

| # | Script | Set | Check mode | File anchors located | Text anchors matched | Census note |
|---|---|---|---|---|---|---|
| 1 | `async-session-reply` | enabled.txt | FAIL: no file matching ['server-instance-runtime-*.mjs'] containing 'sendRecoveryNotice: async (payload)' | 8/11 | 0/5 |  |
| 2 | `auth-logout-readonly` | enabled.txt | FAIL: no file matching ['auth-logout-*.js', 'auth-logout-*.mjs'] containing 'async function removeModelAuthCredentials(params)' | 0/2 | 0/0 | run ended early: script exited 1 |
| 3 | `auth-status-health` | enabled.txt | FAIL: no file matching ['models-auth-status-*.js', 'models-auth-status-*.mjs'] containing 'function readModelAuthStatusFacts(snapshot, refresh, now) {' | 0/1 | 0/0 | run ended early: script exited 1 |
| 4 | `browser-screenshot-timeout` | enabled.txt | FAIL: anchor not found in constants-zheKkSzJ.mjs: 'const DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS = 2e4;' | 2/2 | 0/2 |  |
| 5 | `channel-new-root` | enabled.txt | FAIL: anchor not found in message-action-runner-DstLiQFF.mjs: 'function suppressesImplicitThreading(actionParams) {\n\treturn actionParams.topLev' | 8/15 | 1/24 |  |
| 6 | `compaction-reliability` | enabled.txt | FAIL: no file matching ['model-selection-context-*.js', 'model-selection-context-*.mjs'] containing 'function resolveContextTokens(params)' | 3/8 | 0/0 | 23 other failed check(s) |
| 7 | `docx-inbound-text` | enabled.txt | FAIL: no file matching ['file-context-*.js', 'file-context-*.mjs'] containing 'classification.mime === "application/pdf"' | 1/2 | 0/0 | 6 other failed check(s) |
| 8 | `effective-tools-full-registry` | enabled.txt | FAIL: no file matching ['tools-effective-inventory-*.js', 'tools-effective-inventory-*.mjs'] containing 'async function acquireEffectiveToolInventoryRuntimeModelContext(params)' | 0/0 | 0/0 | 1 other failed check(s) |
| 9 | `gated-tool-output-schema` | enabled.txt | FAIL: no file matching ['agent-tool-availability-*.mjs'] containing 'function gateAgentToolExecution(tool, message)' | 0/2 | 0/0 | 5 other failed check(s) |
| 10 | `mattermost-proxy-bypass` | enabled.txt | FAIL: no file matching ['proxy-lifecycle-*.js', 'proxy-lifecycle-*.mjs'] containing 'const NO_PROXY_ENV_KEYS = ["no_proxy", "NO_PROXY"];' | 0/1 | 0/0 | 4 other failed check(s) |
| 11 | `mcp-child-bounds` | enabled.txt | FAIL: no file matching ['agent-bundle-mcp-manager-api-*.mjs'] containing 'const sweepIdleRuntimes = async' | 1/2 | 0/0 | 6 other failed check(s) |
| 12 | `memory-session-isolation` | enabled.txt | FAIL: no file matching ['session-search-visibility-*.js', 'session-search-visibility-*.mjs'] containing 'async function filterMemorySearchHitsBySessionVisibility(params)' | 0/1 | 0/0 | 3 other failed check(s) |
| 13 | `model-probe-serving-attribution` | enabled.txt | FAIL: anchor not found in embedded-agent-Cz541iAf.mjs: '\t\tmarkEmbeddedRunAuthProfileSuccess({\n\t\t\tauthProfileStateMode: input.runParams.a' | 1/1 | 0/1 |  |
| 14 | `oauth-expired-refresh` | enabled.txt | FAIL: no file matching ['profiles-*.js', 'profiles-*.mjs'] containing 'upsertAuthProfileWithLock as u' | 1/3 | 0/0 | 3 other failed check(s) |
| 15 | `parent-tool-call-id-cap` | enabled.txt | FAIL: no file matching ['nested-tool-activity-*.mjs'] containing 'function createNestedToolActivity(details)' | 0/3 | 0/0 | 7 other failed check(s) |
| 16 | `preflight-compaction-fallback` | enabled.txt | FAIL: no file matching ['compact-*.js', 'compact-*.mjs'] containing 'const failureError = Object.assign(new Error(result.failure?.rawError ?? reason),' | 0/1 | 0/1 |  |
| 17 | `provider-account-error` | enabled.txt | FAIL: no file matching ['embedded-agent-helpers-*.js', 'embedded-agent-helpers-*.mjs'] containing 'function formatAssistantErrorText' | 1/2 | 0/4 |  |
| 18 | `session-list-catalog` | enabled.txt | FAIL: no file matching ['session-row-projection-*.mjs'] containing 'function changedModelAgents(previous, next)' | 5/11 | 0/0 | 26 other failed check(s) |
| 19 | `session-pin-fallback` | enabled.txt | FAIL: no file matching ['agent-scope-*.js', 'agent-scope-*.mjs'] containing 'function resolveModelFallbackAvailability' | 3/5 | 0/12 |  |
| 20 | `session-stream-index` | enabled.txt | FAIL: no file matching ['extensions/memory-core/manager-runtime.js', 'extensions/memory-core/manager-runtime.mjs'] containing 'async replaceSource(replacement, assertCurrent, prepare)' | 0/1 | 0/9 |  |
| 21 | `session-tool-isolation` | enabled.txt | FAIL: no file matching ['sessions-helpers-*.js', 'sessions-helpers-*.mjs'] containing 'async function resolveSessionToolAccess(params)' | 0/2 | 0/0 | 13 other failed check(s) |
| 22 | `sessions-send-provenance-run` | enabled.txt | FAIL: no file matching ['sessions-spawn-tool-*.mjs'] containing 'function createSessionsSendTool(options)' | 1/2 | 0/0 | run ended early: script exited ERROR: requesterTurnRunId: options?.runId missing in openclaw-tools |
| 23 | `subscription-quota-cooldown` | enabled.txt | FAIL: no file matching ['message-patterns-*.js', 'message-patterns-*.mjs'] containing 'HIGH_CONFIDENCE_AUTH_PERMANENT_PATTERNS = [' | 1/2 | 0/1 | run ended early: script exited 1 |
| 24 | `usage-oauth-record` | enabled.txt | FAIL: anchor count 0 in profiles-Ck-iGpdX.mjs: '\t\tconst reduction = {\n\t\t\tkind: "success",\n\t\t\texpectedProfile: profile,' | 3/6 | 0/0 | 12 other failed check(s) |
| 25 | `xai-usage-failover` | enabled.txt | FAIL: anchor not found in index.js: 'function classifyXaiFailoverReason({ errorMessage, status, code, errorType }) {\n' | 2/2 | 0/2 |  |
| 26 | `msteams-private-channel` | plugin-only | pass | 2/2 | 5/5 |  |
| 27 | `mattermost-team-channels` | plugin-only | FAIL: anchor not found in channel.runtime-DoZmQNrR.mjs: '\t\tconst me = await fetchMattermostMe(client);\n\t\tconst channels = await client.re' | 1/2 | 0/2 |  |
| 28 | `msteams-channel-reference` | plugin-only | FAIL: no file matching ['extensions/msteams/dist/.setup/send-*.cjs'] containing 'async function findConversationReference' | 0/1 | 0/1 |  |
| 29 | `msteams-line-breaks` | plugin-only | pass | 1/1 | 2/2 |  |

- enabled.txt scripts: 0 of 25 pass
- plugin-only scripts: 2 of 4 pass
- apply.sh --check: exit 1, 25 of 25 FAILED

## The second run of `channel-new-root`

The census splits the script's anchors into its two halves:

| Build | Core half: file anchors | Core half: text anchors | Plugin half: file anchors | Plugin half: text anchors |
|---|---|---|---|---|
| `2026.10.35` | 9/9 | 18/18 | 6/6 | 6/6 |
| `2026.11.34` | 4/9 | 0/18 | 4/6 | 1/6 |
| `2026.12.17` | 4/9 | 0/18 | 4/6 | 1/6 |
| `2026.12.20` | 4/9 | 0/18 | 4/6 | 1/6 |

On the newer builds the script stops at its first core anchor, so the Dockerfile's second run would never
reach the plugin half. The plugin half would not pass on its own either. The plugin packages are still
published formatted, but upstream changed their code: four of the six plugin file anchors are found and one
of the six plugin text anchors matches.

## What the patches edit, and whether it is still there

Each script was applied, in image order, to a copy of the pin. For every module a script changed, the
top-level declarations before and after were compared. That gives the exact set of top-level functions,
constants and classes each script edits on the pin. Each was then looked up by name in the newer builds.

| Script | Helper modules installed | Declarations edited on the pin | Present by name on `2026.11.34` | on `2026.12.17` | on `2026.12.20` | In a chunk with a different name stem on `2026.12.20` | Text identical on `2026.11.34` and `2026.12.20` | Not present by name on `2026.12.20` |
|---|---|---|---|---|---|---|---|---|
| `async-session-reply` | 1 | 3 | 3 | 3 | 3 | 0 | 2 | none |
| `auth-logout-readonly` | 0 | 2 | 2 | 2 | 2 | 0 | 0 | none |
| `auth-status-health` | 0 | 1 | 1 | 1 | 1 | 0 | 0 | none |
| `browser-screenshot-timeout` | 0 | 2 | 2 | 2 | 2 | 0 | 2 | none |
| `channel-new-root` | 0 | 24 | 23 | 23 | 23 | 5 | 11 | `extractMattermostToolSend` |
| `compaction-reliability` | 1 | 13 | 13 | 11 | 11 | 2 | 2 | `resolveCompactionThreshold`, `runSessionCompactionIfNeeded` |
| `docx-inbound-text` | 1 | 2 | 1 | 1 | 1 | 0 | 1 | `classifyFileAttachment` |
| `effective-tools-full-registry` | 0 | 1 | 1 | 1 | 1 | 0 | 1 | none |
| `gated-tool-output-schema` | 1 | 3 | 3 | 3 | 3 | 0 | 1 | none |
| `mattermost-proxy-bypass` | 1 | 2 | 2 | 2 | 2 | 0 | 2 | none |
| `mcp-child-bounds` | 1 | 3 | 3 | 3 | 3 | 0 | 1 | none |
| `memory-session-isolation` | 1 | 1 | 1 | 1 | 1 | 0 | 0 | none |
| `model-probe-serving-attribution` | 0 | 1 | 1 | 1 | 1 | 0 | 0 | none |
| `oauth-expired-refresh` | 1 | 1 | 1 | 1 | 1 | 0 | 0 | none |
| `parent-tool-call-id-cap` | 1 | 3 | 3 | 3 | 3 | 0 | 1 | none |
| `preflight-compaction-fallback` | 0 | 1 | 1 | 1 | 1 | 0 | 0 | none |
| `provider-account-error` | 0 | 4 | 4 | 4 | 4 | 2 | 1 | none |
| `session-list-catalog` | 2 | 11 | 11 | 11 | 11 | 2 | 2 | none |
| `session-pin-fallback` | 0 | 7 | 7 | 7 | 7 | 1 | 1 | none |
| `session-stream-index` | 1 | 4 | 4 | 4 | 4 | 0 | 0 | none |
| `session-tool-isolation` | 1 | 6 | 5 | 5 | 5 | 0 | 1 | `listVisibleSearchSessions` |
| `sessions-send-provenance-run` | 0 | 1 | 1 | 1 | 1 | 0 | 1 | none |
| `subscription-quota-cooldown` | 1 | 18 | 18 | 18 | 18 | 2 | 6 | none |
| `usage-oauth-record` | 1 | 7 | 7 | 7 | 7 | 1 | 2 | none |
| `xai-usage-failover` | 0 | 2 | 2 | 2 | 2 | 0 | 1 | none |
| `msteams-private-channel` | 0 | 5 | 5 | 5 | 5 | 0 | 3 | none |
| `mattermost-team-channels` | 0 | 2 | 1 | 1 | 1 | 0 | 1 | `resolveChannelIdByName` |
| `msteams-channel-reference` | 0 | 1 | 0 | 0 | 0 | 0 | 0 | `findConversationReference` |
| `msteams-line-breaks` | 0 | 1 | 1 | 1 | 1 | 0 | 1 | none |
| **Total** | 15 | 132 | 127 | 125 | 125 | 15 | 44 | |

Reading the table:

- "Declarations edited" counts a declaration once per script. `modelsAuthStatusHandlers`, for example, is
  edited by three scripts and counted three times. An edit inside a class method or a nested closure counts
  as its enclosing top-level declaration.
- `channel-new-root` was applied with the plugins present, so its 24 declarations cover both halves.
- 125 of the 132 edited declarations still exist under the same top-level name on `2026.12.20` (127 on
  `2026.11.34`). Top-level names survive minification. That is what the strategy builds on.
- 15 of them sit in a chunk whose name stem changed, so a file glob such as `sessions-spawn-tool-*.mjs` no
  longer finds them even where the function is unchanged.
- 44 have byte-identical text on `2026.11.34` and `2026.12.20`. The other 81 that exist on both differ
  between the November and the December build, so upstream is still changing most patched functions from one
  line to the next.
- Seven are not present by name on `2026.12.20`. For those the logic was inlined, renamed or removed, and the
  patch needs a new seam. The strategy note covers them patch by patch.

## Compared with the table in #2884

The counts agree in every cell: 25 and 4 on the pin, 0 and 2 on each newer build, the same two passing
scripts, `apply.sh --check` exit 0 on the pin and exit 1 with 25 of 25 failed on `2026.12.20`. The plugin-half
run of `channel-new-root` fails at its core anchor, as the issue says. The differences:

| Point | #2884 (run on 2026-12-24) | This note (run on 2026-12-26) | Why |
|---|---|---|---|
| Registry tags | `extended-stable` is `2026.11.34`, `latest` is `2026.12.20` | `extended-stable` is `2026.11.35`, `latest` is `2026.12.21`, `beta` is `2026.12.24-beta.1`. None of the four builds carries a tag | Upstream published two builds in between. See the next section |
| Formatted modules | 6,291 of 9,149 top-level modules on the pin; 5 of 11,171 on `2026.11.34`; 5 of 13,997 on `2026.12.20` | 6,768 of 9,149; 6 of 11,171; 6 of 13,564 on `2026.12.17`; 6 of 13,997 | The totals agree. The issue does not state its rule for "formatted". The rule here: a `.js`, `.mjs` or `.cjs` file directly in `dist/` that has at least one tab-indented line. The conclusion is the same |
| Anchors missed per script | Not known: each script stops at its first miss | Counted for the calls that go through `_lib.py`; inline checks are counted only when they fail | The census run |
| Whether patched functions changed | Not known | Presence by name, chunk moves and text identity between builds are recorded above. Whether the logic of each function changed since the pin is in the strategy note, from reading the code | The edit-site comparison |
| `channel-new-root` plugin half | Fails at its core anchor | Also would not pass alone: 4/6 file anchors, 1/6 text anchors | The census run |
| Why the two failing plugin-only scripts fail | Not separated from minification | `mattermost-team-channels` and `msteams-channel-reference` fail because upstream changed the plugin code. The plugin packages are not minified | Reading the plugin code; see the strategy note |

## The builds the tags point at now

The same two commands were run on `2026.11.35` and `2026.12.21`, because those are what `extended-stable` and
`latest` name on 2026-12-26. Their tarballs matched the registry. The result is the same as their
predecessors: 0 of 25 and 2 of 4 pass, `apply.sh --check` exits 1 with 25 of 25 failed, and every row stops at
the same first anchor as on `2026.11.34` and `2026.12.20` once hashed chunk names are set aside. No 29-row
table is recorded for them here, and no edit-site comparison was made for them.

## Not determined

- **Logic equivalence, mechanically.** No tool here proves that a minified function does what the pin's
  formatted function does. A comparison of string literals and property names was tried and was too noisy to
  record: the minifier rewrites conditionals and merges return statements. The strategy note's
  per-declaration classification comes from reading the code, and says so.
- **Total anchors of the scripts that do not use `replace_once`.** Thirteen scripts make their text edits with
  their own string checks. For those the "Text anchors matched" column reads `0/0` on the pin, and on newer
  builds only the failed checks are counted. Their real anchor totals were not counted.
- **Anchors behind an early exit.** Four census runs on each newer build ended early (see "Census note").
  Anchors after that point were not reached.
- **Whether a patch still does the right thing where its anchors do match.** `msteams-private-channel` and
  `msteams-line-breaks` pass check mode on the newer builds. Both were also applied to a copy of the plugin on
  each newer build: apply mode exits 0 and `node --check` passes on the three changed modules. The
  `msteams-line-breaks` test passes 5 of 6 cases there. Its sixth case fails the same way against the patched
  pin, so it is a stale assertion in the test (see the strategy note, section 4.1). Neither patch was
  exercised in a running gateway on a newer build.
- **Runtime behavior of any newer build.** No newer build was started. No configuration was validated
  against a newer build, and no state migration was run.
- **Builds other than the six named here**, including the `beta` tag.

## How to repeat

Run the two commands under "Method" for the version in question. On the current pin the `report` command
must exit 0. If it does not, a patch or the pin changed since this note and the note is stale.
