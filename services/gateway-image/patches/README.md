# Build-time patches

OpenClaw is consumed as the upstream npm package at the version pinned in the
Dockerfile. Anything Axle needs to change in the runtime is a patch in this
directory, applied once at image build by `apply.sh` and never at runtime
(PRD 11: "the running gateway is never modified in place"; PRD 7.3 removes
root-applied `node_modules` patches). The image digest is what the fleet pins.

Rules:

- `enabled.txt` is the only switch. A patch not listed there is not applied.
- Every patch is `<name>/patch.py` using `_lib.py`, with the interface
  `--dist <dir> --root <dir> --mode apply|check`. It must fail (non-zero) when
  an anchor is missing or not unique. `apply.sh` then fails the build. There is
  no "WARN and continue": a version bump either carries the patch or drops it
  explicitly by editing `enabled.txt`.
- Each `<name>/README.md` records what the patch does, why it existed, and the
  assessment against the pinned upstream version.
- Anchor check without building: extract `npm pack openclaw@<version>` and run
  `OPENCLAW_DIST=<pkg>/dist OPENCLAW_ROOT=<pkg> ./apply.sh --check`.

## Summary

The pin is `OPENCLAW_VERSION` in `../build.yaml` (2026.10.35 since 2026-12-10).
The rows below were not all checked on the same version:

- **Checked on 2026.9.5, on 2026-09-20.** Upstream 2026.9.5 ships its `dist/`
  as `.mjs` modules; all four legacy patch scripts globbed `*.js` and would
  silently miss every anchor. Anchors were re-checked against the extracted
  package on 2026-09-20. The Anchors column of the four legacy rows
  (`gaxios-native-fetch`, `auto-router-visibility`, `restart-no-force`,
  `mm-rootid`) is that check, and their own READMEs still assess 2026.9.5.
  All four are off. `enabled.txt` keeps the same reasons in its state block
  for 2026.10.35; nobody re-read their anchors on 2026.10.35 for that block.
- **Checked on the pin, at every image build.** A patch listed in `enabled.txt`
  must find its anchors in the pinned package or `apply.sh` fails the build,
  and the `Dockerfile` applies the channel plugin patches the same way, failing
  the build when an anchor is missing (`cloudbuild.yaml`, kept for break-glass
  hand builds, also runs `--mode check` on them).
  So a row that is on applies to 2026.10.35. Its Anchors text was written when
  the patch was added or last re-anchored and was not re-read cell by cell
  when the pin moved.
- **Superseded in 2026.10.35.** `subagent-settle-retry-backoff` is off; its row
  and its README record the upstream check on 2026.10.35.

`enabled.txt` is the source for which core patches are applied, together with
the channel plugin `patch.py` steps in the `Dockerfile` for the plugin patches
it does not list. Where a core row and `enabled.txt` disagree, `enabled.txt` is
right.

| Patch | Legacy purpose | Anchors | Assessment | Default |
|---|---|---|---|---|
| `gaxios-native-fetch` | Make vendored gaxios prefer Node's native fetch (node-fetch v3 breaks Google OAuth token exchange) | gaxios is transitive via `@google/genai`; not in the openclaw tarball, UNVERIFIED | Not needed by design: the spoke gateway has no Google credential (ADR-002); Workspace access is hub-side MCP | off |
| `auto-router-visibility` | Append the LiteLLM auto-router's selected model as a chat footer | sessions capture anchor moved to `resource-loader-*.mjs`; runner footer anchor gone | Superseded: routing tier visibility is a Pulse / LiteLLM spend-log concern (PRD 16, 18). Not ported | off |
| `restart-no-force` | Never force-kill active sessions when a deferred restart times out; route agent-initiated restarts through the restart arbiter | Seam 1 anchor present in `restart-*.mjs` (`force: true` still upstream) | Candidate. Restarts are owned by the sidecar (idle-gated directive, PRD 10.4). Enable only if canary shows config reloads killing sessions | off |
| `mm-rootid` | Mattermost `root_id` must be a thread root, not a leaf | Channel code moved to `@openclaw/mattermost@2026.9.5`; upstream tracks `threadRootId`; UNVERIFIED end to end | Verify on the canary with the upstream plugin before porting; script is a fail-fast stub | off |
| `msteams-private-channel` | Private-channel @mentions never become a turn | Anchors in `@openclaw/msteams` `dist/.setup/*.cjs`, not the openclaw tarball | Applied by the Dockerfile after the plugin copy. `enabled.txt` cannot see this code | on |
| `xai-usage-failover` | Treat xAI subscription usage-window text as `rate_limit` and `errorCode` `401` as auth so model fallback runs | `extensions/xai/index.js` `classifyXaiFailoverReason`; `assistant-message-failures-*.mjs` status line | On. No config key covers these phrases. See the patch README | on |
| `provider-account-error` | HTTP 412 and suspended-account answers name the upstream provider instead of a schema error, and upstream billing failures never cool the shared `litellm` profile | `embedded-agent-helpers-*.mjs` `axleProviderAccountCopy`; `usage-*.mjs` `markAuthProfileFailure` and `markInlineProviderApiKeyFailure` | On. Keeps `litellm/default` routable and leaves classifier/billing patterns unchanged. See the patch README | on |
| `session-pin-fallback` | A session pin is the first model; the agent's configured fallbacks still run. Failover decisions log call kind and reason | `agent-scope-*.mjs` `resolveModelFallbackAvailability`; embedded failover logger; `model-fallback-runner-*.mjs`; `model-fallback-attempt-*.mjs`; `compact-*.mjs` | On. OpenClaw treats a user pin as strict. See the patch README | on |
| `preflight-compaction-fallback` | Auth-profile cooldown text during compaction is `rate_limit`, so the fallback chain continues | `compact-*.mjs` `classifyCompactionFallbackResult` | On. The plain cooldown sentence is unclassified (RL02). See the patch README | on |
| `compaction-reliability` | Compact at 65% of the real turn budget, hop models on timeout, truncate oldest turns instead of failing the user. Card sessions on xAI or OpenAI compact before the call at 65% of the 252k allowance (`AXLE_CARD_SUBSCRIPTION_GUARD=0` disables) | `model-selection-context-*.mjs`, `agent-runner-memory-*.mjs`, `agent-runner.runtime-*.mjs`, `compact-*.mjs`, `context-engine-maintenance-*.mjs`, `get-reply.types-*.mjs` | On. Auto's declared window is not the turn budget (2026-10-17 hub thread). See the patch README | on |
| `channel-new-root` | `message` `newRoot=true` starts a same-channel Mattermost root or Teams channel topic; `sessions_spawn` `channelPost` grants `message` for that task | `message-action-runner-*.mjs`, outbound context, `@openclaw/mattermost` receipt, `@openclaw/msteams` send context | On. Core via `enabled.txt`. Plugin anchors run again in the Dockerfile after the plugin copy. `mm-rootid` stays off | on |
| `subscription-quota-cooldown` | Weekly subscription quota is used up by design; fall back quietly. A billing cooldown follows that profile's reported reset when its snapshot has an exhausted window, and only upstream's short backoff otherwise. There is no weekly clock. A stored Monday pin is released when that profile's next read is not exhausted. A second account on the same provider is not cooled down | `usage-*.mjs` disable windows, `provider-usage.load-*.mjs` profile stamp, `models-auth-status-*.mjs` (`models.authClearCooldown`), `models-auth-status-usage-cache-*.mjs`, `method-scopes-*.mjs`, `models-cli-*.mjs` `clear-cooldown`, `setup-inference-*.mjs` activate clears the profile, `order-*.mjs` `isProfileInCooldown`, `model-fallback-runner-*.mjs` billing probe, `message-patterns-*.mjs` auth_permanent, `builtin-openclaw-*.mjs` agent-end log | On. Cooldown constants and probe policy have no config key. See the patch README | on |
| `auth-status-health` | `models.authStatus` profiles carry `health` (cooldownUntil, disabledUntil, disabledReason) from the auth store usageStats. An active `auth` cooldown is reported as `disabledReason: auth` | `models-auth-status-*.mjs` `mapProvider` profiles map | On. Hub model sign-in health (MS02, MS12). See the patch README | on |
| `auth-logout-readonly` | Auth logout skips the openclaw.json write when config is read-only and the profile is not referenced; `models.authOrderSet` may omit profiles | `auth-logout-*.mjs` `removeModelAuthCredentials`; `models-auth-order-*.mjs` `models.authOrderSet` | On. One saved profile can be removed under `OPENCLAW_CONFIG_READONLY=1`. See the patch README | on |
| `oauth-expired-refresh` | An expired-token HTTP 401, and "invalidated oauth token" when a refresh token is stored, forces one refresh-token exchange, persists it with `upsertAuthProfileWithLock` (auth store, not openclaw.json), and retries once. Refresh failure is `auth_permanent`. One in-flight refresh and one forced refresh per profile per 10 minutes | `embedded-agent-*.mjs` `maybeRefreshRuntimeAuthForAuthError`; installs `dist/axle-oauth-expired-refresh.mjs` | On. ChatGPT/Codex 401s while the stored expiry is still days away (MS12). A revoked refresh token is not exchanged. See the patch README | on |
| `model-probe-serving-attribution` | Stamp the serving provider/model on `agentMeta.axleServed` for bounded model probes | `embedded-agent-*.mjs` success hook, before `usage-oauth-record` | Additive attribution; no credentials or reply text | on |
| `usage-oauth-record` | Per-turn OAuth token counts and billing/rate_limit fallback counts on `usageStats.axle`; xAI `tokens (actual/limit)` percent; `models.authStatus` `usageRecord` | `profiles-*.mjs` `markAuthProfileSuccess`; `usage-*.mjs` `markAuthProfileFailure`; `embedded-agent-*.mjs` success call; `models-auth-status-*.mjs` `lastUsedAt`; `builtin-openclaw-*.mjs` `classifyAssistantFailoverReason`; installs `dist/axle-oauth-usage.mjs` | On. Pulse Model usage. No tokens logged. See the patch README | on |
| `subagent-settle-retry-backoff` | Subagent settle wake looped every minute on `owner changed before settlement` and kept its task `running` (EC 2026-10-08, MR05) | Superseded upstream in `2026.10.35` (`subagent-completion-mutation.kernel-*.mjs`, `subagent-announce.requester-settle-wake-*.mjs`, `subagent-registry-*.mjs`) | Off in 2026.10.35; per-behavior upstream verification in README + `settle-wake.test.mjs` | off |
| `msteams-line-breaks` | Teams bot text keeps paragraph breaks and list lines | `@openclaw/msteams` `dist/.setup/messenger-*.cjs` `formatMSTeamsMarkdown` | On. Default Teams text mode drops newlines; `<br>` renders (Casey A/B 2026-10-08). Applied by the Dockerfile after the plugin copy. See the patch README | on |
| `browser-screenshot-timeout` | Screenshot capture uses 60s, matching other browser actions, so a rendered page can finish exporting | `constants-*.mjs` `DEFAULT_BROWSER_SCREENSHOT_TIMEOUT_MS`; `plugin-service-*.mjs` screenshot `timeoutMs` | On. The 20s default timed out after render (HUS 018296b4). No config key. See the patch README | on |
| `mattermost-proxy-bypass` | The configured Mattermost host skips the managed egress proxy for HTTP and WebSocket. Other hosts stay proxied | `proxy-lifecycle-*.mjs` `applyProxyEnv`, `ensureInheritedManagedProxyRoutingActive`, `startProxy`; installs `dist/axle-mattermost-proxy-bypass.mjs` | On. `OPENCLAW_PROXY_ACTIVE=1` blanks `NO_PROXY` and proxyline managed mode ignores it. See the patch README | on |
| `session-stream-index` | Stream a large SQLite session into the existing memory publication stage without holding the transcript, rendered text, or embeddings. Optional index-only sync admits sessions for maintenance and CLI without changing configured query sources | `extensions/memory-core/manager-runtime.js` `resolveSessionIndexEntry` and `replaceSource`; installs `dist/axle-session-stream-index.mjs` | On. Inert unless `AXLE_MEMORY_SESSION_STREAM_INDEX=1`. `AXLE_MEMORY_SESSION_INDEX_ONLY=1` is inert unless that flag is also `1`. Does not enable session search or `rememberAcrossConversations`. See the patch README | on |
| `memory-session-isolation` | Memory session search keeps a same-agent transcript only when persisted `session_participants` for the requester cover that private session | `session-search-visibility-*.mjs` `filterMemorySearchHitsBySessionVisibility`; installs `dist/axle-memory-session-isolation.mjs` | Not in `enabled.txt`. Runtime flag `AXLE_MEMORY_SESSION_ISOLATION=1` (default unchanged). See the patch README | off |
| `session-tool-isolation` | User-facing session history, list, search, status, send, and reset/archive keep a private human session only when persisted participants (or a real machine handoff) allow it | `sessions-helpers-*.mjs` `resolveSessionToolAccess`; `openclaw-tools-*.mjs` list, history reference, and search filters; installs `dist/axle-session-tool-isolation.mjs` | Not in `enabled.txt`. Runtime flag `AXLE_SESSION_TOOL_ISOLATION=1` (default unchanged). Does not set `tools.sessions.visibility`. See the patch README | off |
| `docx-inbound-text` | Inbound `.docx` paragraph text is placed in the agent prompt the same way PDF text already is, for every channel | `file-context-*.mjs` PDF admission gate; `input-files-*.mjs` `extractFileContentFromBuffer`; installs `dist/axle-docx-inbound-text.mjs` | On. document-extract advertises PDF only. A zip without `word/document.xml` stays unsupported. See the patch README | on |
| `sessions-send-provenance-run` | A `sessions_send` delivery's `inputProvenance` carries `runId` = the requesting run (host-set). The runtime specialist passthrough binds a delegated run to the exact send that caused it, not to model-visible text (P10) | `openclaw-tools-*.mjs` `createSessionsSendTool({`; `sessions-spawn-tool-*.mjs` sessions_send `inputProvenance` | On. Additive: `runId` is already in the closed gateway schema and the normaliser; reply/announce steps unchanged. See the patch README | on |
| `session-list-catalog` | One process-wide model catalog for `sessions.list` (single-flight, 5 minute TTL, stale while revalidating). Probes with `limit: 1` do not start a rebuild. Unchanged model identity does not dirty every row. Stdio MCP children are reaped when a turn or session ends or maintenance removes the row | `session-row-projection-*.mjs`, `session-utils-list-*.mjs`, `agent-command-*.mjs`, `agent-runner-run-*.mjs`, `embedded-agent-*.mjs`, `session-reset-service-*.mjs`, `cleanup-service-*.mjs`, `mcp-stdio-transport-*.mjs`; installs `dist/axle-session-list-catalog.mjs` and `dist/axle-stdio-mcp-reap.mjs` | On. No config key. First catalog build after start still waits. See the patch README | on |
| `mcp-child-bounds` | Dispose idle session MCP runtimes (mempalace-mcp and the service-child helpers) after a bounded TTL, and dispose the oldest idle ones above a live cap. Active leases stay. The next call starts a new runtime | `agent-bundle-mcp-runtime-shared-*.mjs` `resolveSessionMcpRuntimeIdleTtlMs`; `agent-bundle-mcp-manager-api-*.mjs` `sweepIdleRuntimes` and the admission `reserveRuntimeSlot` call; installs `dist/axle-mcp-child-bounds.mjs` | On. Chart `gateway.mcpChildren` (10 minutes, 4 live). Unset TTL no longer means process lifetime. See the patch README | on |
| `gated-tool-output-schema` | Recognize `gateAgentToolExecution` results as pre-execution blocked in `ToolSearchRuntime` so gated schema-bearing tools (e.g. `automations` on non-owner turns) surface the real gating refusal instead of a bogus `outputSchema` mismatch on `{ gated: true }` | `agent-tool-availability-*.mjs` `gateAgentToolExecution`; `tool-search-*.mjs` `assertCatalogOutputMatchesSchema` and `acceptResultBeforeProjection`; installs `dist/axle-gated-tool-result.mjs` | On. Preserves fail-closed gating and direct result shape; private `WeakMap` prevents spoofing. See the patch README | on |
| `parent-tool-call-id-cap` | Normalize oversized `parentToolCallId` (>1024 chars) to a deterministic content-free `parent-sha256:<hex>` token so deferred tool calls (`control_api_request`, `sessions_send`, MCP/Planka) pass `nested-tool-activity` validation without persisting or logging raw oversized IDs, while keeping <=1024 IDs untouched and preserving parent-child card correlation | `nested-tool-activity-*.mjs` `createNestedToolActivity`; `tool-search-*.mjs` `executeEntry`; `agent-activity-presentation-*.mjs` `groupToolCalls`; installs `dist/axle-parent-tool-call-id.mjs` | On. Keeps `correlationId` strict (`min(1).max(1024)`), leaks zero raw content from oversized IDs, and commutes with `gated-tool-output-schema`. See the patch README | on |
| `doctor-capture-projected-include` | Allow Kubernetes projected ConfigMap `$include` symlinks (such as `/axle/policy/policy.json -> ..data/policy.json`) in Doctor pre-migration baseline capture while pinning symlink metadata, canonical `realpath`, and target `(dev, ino)` across revalidation and post-capture checks; refuse before DB mutation when `AXLE_REQUIRE_PRE_MIGRATION_CAPTURE=1` | `backup-config-capture-*.mjs` `resolveBackupConfigCapture`; `update-recovery-baseline-capture-*.mjs` `captureUpdateRecoveryBaseline`; `doctor-original-capture-*.mjs` `preserveDoctorOriginalState`; installs `dist/axle-doctor-capture-projected-include.mjs` | On. Ordinary tar backups keep rejecting include aliases. Error messages never leak policy contents. See the patch README | on |

## Undeclared-identifier guard

`check-undeclared.mjs <pristine dist> <patched dist>` parses every module the patches changed or
added and fails when a module references a name it never declares or imports, unless the pristine
module already did. `node --check` cannot catch this class: a re-anchored patch that keeps a call to
a helper the new upstream chunk no longer imports parses fine and only throws `ReferenceError` at
runtime (brightwire restart-sentinel `loadGatewaySessionEntry`, 2026-12-14). CI runs it after
applying all enabled patches to the pinned OpenClaw tree.
