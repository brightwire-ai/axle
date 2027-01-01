# Runtime sidecar v1

The only in-namespace component that talks to the Control API on behalf of the platform (PRD 10.4,
ADR-003). Runs as the `sidecar` container of the spoke gateway pod (charts/axle-spoke); zero npm
dependencies; talks to the Kubernetes API (its own namespace only), the local gateway, Google
Cloud (tenant identity via a projected token) and the Control API (tenant token).

## Loops

| Loop | Interval | What |
|---|---|---|
| mcp-jwt | `AXLE_MCP_JWT_REFRESH_SECONDS` (3000s) | Mint the tenant JWT for the governed gateway, write `tokens/mcp-token.jwt`; serve it on the loopback MCP proxy |
| directives | `AXLE_DIRECTIVE_POLL_SECONDS` (10s) | Poll ConfigMap `axle-directives`; execute the directive in annotation `axle.dev/directive` exactly once; write `axle.dev/directive-result` + `data.last-result`; POST the result and a `sidecar.directive.<status>` audit event |
| model-auth lane | `AXLE_DIRECTIVE_POLL_SECONDS` | Second, concurrent directive loop on annotation `axle.dev/model-auth-directive` (result `axle.dev/model-auth-directive-result` + `data.last-model-auth-result`); see Model sign-ins below |
| model-auth status | `AXLE_MODEL_AUTH_STATUS_SECONDS` (300s) | `agents.list` + `models.authStatus` for agents whose chain names `openai/` or `xai/` (plus the default agent); PUT `/api/tenants/<slug>/model-auth/status` |
| telemetry | `AXLE_HASH_CHECK_INTERVAL` (300s) | sha256 of `/axle/base`, `/axle/policy`, `/axle/pack/skills`, `/axle/pack/plugins`, `/axle/pack/pack.yaml`; drift = mismatch against the boot baseline or the hub's expected hashes (`GET .../expected-hashes`); POST health, drift, hashes, pack version, backup freshness |
| backup | `AXLE_BACKUP_SCHEDULE` (cron, UTC) | `tar.gz` of overlay, workspace, memory, tenant-skills streamed from `tar -czf -` into a GCS resumable upload -> `gs://<bucket>/<slug>/state-<ts>.tar.gz` plus `state-<ts>.manifest.json` (bytes, sha256, trees); nothing is staged in `/tmp`, memory is bounded by one chunk (`AXLE_BACKUP_CHUNK_MIB`, 8); a tar failure cancels the session so no partial object lands; `sidecar.backup.completed` / `sidecar.backup.failed` audit events. Manual trigger for drills: `POST 127.0.0.1:9090/backup/run` from inside the container |

## Directive manifest

| Type | v1 behaviour |
|---|---|
| `run-diagnostic` | gateway health, PID, layer hashes and mismatches, state tree sizes, backup status |
| `restart` | **SIGUSR1 to the gateway process** (`AXLE_RESTART_MODE=signal`, needs `shareProcessNamespace`). OpenClaw 2026.9.5 treats an external SIGUSR1 as a restart request and performs its own drain. **Session-aware idle gate** (`Gateway.waitForIdle`): the sidecar connects to the gateway's WebSocket RPC on loopback (protocol 4, `client.id gateway-client`/`mode backend`, the pod's `GATEWAY_AUTH_TOKEN`, scope `operator.read`), polls `sessions.list` (`hasActiveRun`, `activeRunIds`, `status`) and `status` (`tasks.byStatus.running/queued`) every 5 s and signals only when both are zero, bounded by `params.idleWaitSeconds` (default `AXLE_RESTART_IDLE_WAIT_SECONDS`, 600). For the **sidecar idle gate and `idle-status` views only** (directive and loopback `GET /idle-status`; this does not alter OpenClaw's own internal SIGTERM drain during pod replacement), persisted nonterminal task rows from an earlier gateway instance with no live worker are classified out of the live drain count (`drain-task-classify.js` / `drain-tasks.js`), reading metadata read-only from `task_runs`, `subagent_runs`, and `gateway_boot_lifecycle` only when `status` reports nonzero running/queued tasks without a non-empty row list (keeping history untouched; only rows that account for `status.tasks.byStatus` reduce the reported aggregate, while unconfirmed `subagent_runs` rows fail closed on active/unknown/non-object/statusless payloads without clearing unrelated live tasks), choosing the minimum of all resolvable instance-start candidates, treating non-gateway execution owners as unknown, capping reported stale ids to the first 20 plus total count, deduplicating warnings across polls/reads, and emitting `stale-tasks-in-drain-count` on exclusions or `stale-tasks-unclassified` when old/unreadable blocking rows cannot be classified. Active and unknown rows fail closed and keep blocking. On deadline it restarts anyway (OpenClaw still drains) unless `params.requireIdle: true`, which rejects instead. The result records `idleGate: {idle, source: sessions.list|health-only, waitedMs, polls, activity, diagnostic?, unclassifiedDiagnostic?}`; if the RPC is unreachable the gate degrades to health-only and says so. Fallback `AXLE_RESTART_MODE=pod-delete` deletes the pod (Role needs `pods` delete) |
| `apply-overlay-patch` | Tenant-side application of an approved request (PRD 12.3). `params: {file: agents.local.json5, op: merge|remove, patch: {entries: {<id>: {name, model?, description?, identity?, skills?}}}, limits: {maxPersonas}}`. Validates the patch against the overlay contract (only `entries`; base-owned keys such as `defaults` are refused and reported as `sidecar.policy.overlay-refused`), merges into the JSON5 file, enforces the lower of `limits.maxPersonas` and the tenant metadata's `maxPersonas`, writes atomically (tmp + rename, 0640, previous copy kept as `.<file>.prev`), then waits up to `params.reloadWaitSeconds` (60 s) for OpenClaw's hybrid reload, checked through RPC `agents.list` (the running roster; `health.agents` keeps the boot roster). If the running gateway does not show the change, the previous file is restored and the directive fails (`sidecar.policy.overlay-not-reloaded`), so an overlay the gateway did not accept never survives to a restart. Before writing, the roster rule is checked: more than one agent needs base `agents.ownership=explicit` (spoke chart `gateway.agents.ownership`). Patchable files: `agents.local.json5` and `mcp.local.json5` (`src/overlay.js` `OVERLAY_CONTRACT`); `bindings.local.json5` / `accounts.local.json5` changes are an operator edit in the pod plus `restart` (docs/runbooks/channels.md 5) |
| `run-turn` | One bounded agent turn for a board finding (plan C21; issued by the Control API sweep and fast path in `act` mode). The sidecar calls the gateway's own `agent` RPC on the loopback WebSocket (the method `openclaw agent` uses; no CLI in this image): `client.id gateway-client`/`mode backend`, the pod's gateway token, scopes `operator.write` + `operator.admin` (the admin scope is what the gateway requires for the run's provider/model override, the same identity `openclaw agent --model` uses), one connection per turn. Request: `agentId` = `params.agent`, `sessionKey` `agent:<agent>:card:<cardId>`, `model` = the budget lane, `timeout` = `params.timeoutSeconds` (the gateway aborts the run on expiry), `deliver: false`, `disableMessageTool: true` (the turn can never post to a chat channel; the Control API contract carries no channel), `idempotencyKey` `run-turn-<directive id>` (a re-dispatch after a sidecar restart re-attaches with `agent.wait` instead of starting a second turn). Sidecar deadline: timeout + `AXLE_RUN_TURN_GRACE_SECONDS` (30); past it the run is aborted with `chat.abort` and the directive fails. `AXLE_RUN_TURN_MAX_TIMEOUT_SECONDS` (900) caps the timeout. Audit: `sidecar.run-turn.accepted` (run id, agent, card, correlation id) when the gateway accepts, then the directive result (`runId`, `status`, `summary`, `durationMs`, `usage`, reply truncated to 4000 chars; never the message). Rejected without the gateway token. `GITHUB_EVENT` turns also require a persona pack tool policy, a well-formed `tools.deny` (an array of strings when present), and either gateway per-turn allowlist enforcement or `AXLE_GITHUB_EVENT_ALLOW_PACK_POLICY_ENFORCEMENT=true` (default off; only the exact string `true` enables it). A `bundle-mcp` pack deny drops MCP tools the same way the pinned gateway does. Results and `sidecar.run-turn.accepted` audits record `enforcement: pack-policy` or `rejected`. Release note: with the spoke chart default, chart-deployed spokes omit the opt-in env and reject every `GITHUB_EVENT` turn |
| `verify-turn` | One tool check for a spoke seat (`docs/plan/spoke-verify-turn-plan.md`). Issued only by `POST /api/tenants/:slug/verify-turns`. For `mattermost` and `msteams` (`toolPolicySource: "channel-session"`), the sidecar lists that agent's sessions, selects the named channel (not a DM, not a persona-id substring), reads `tools.effective` there, and when `expectTool` is present runs one `agent` RPC on that same key with `deliver: false`, no model override, and no tool allowlist. For `surface: "hub"` (`toolPolicySource: "hub-session"`), the sidecar uses a fresh isolated hub-owned session (`agent:<agent>:verify:<sanitizedDirectiveId>`) with `deliver: false`, no external `deliveryContext`, no channel or model override, and no tool allowlist; if pre-turn `tools.effective` fails because the fresh session does not exist yet, the turn runs first and `tools.effective` is read immediately post-turn, and zero tool calls finishes `passed: false`. The result separates tool discovery (`toolDiscoveryPassed`, `expectToolPresent`, `expectToolDenied`, `inventoryStatus`, `inventoryIncomplete`, `inventoryOmittedExecutedTools`) from operational outcome (`operationalPassed`, `expectToolOutcome`, `expectToolSucceeded`, `expectTargetMatched`, `expectReplyMatched`). Failed, rejected, pending, timeout, or ambiguous tool results (including `sessions_send` with missing/empty/skip-sentinel reply or `phase: "start"` without a result) fail closed (`passed: false`, `operationalPassed: false`) even when the tool is present and called. Optional `expectTarget` (persona id) and `expectReply` (single-line 1-200 chars, never echoed into receipts, HTTP 202 views, or audit) require `expectTool` and must both match a single successful result. Tool receipts strip message content and session identifiers (`message`, `prompt`, `messages`, `history`, `transcript`, `*sessionKey`, `*sessionId`, `canonicalKey`, `storePath`, plus inline `agent:<id>:<rest>` and `sessionId=`/`session_id=`). On a fresh `surface: "hub"` session where a gateway omits a granted custom plugin tool from provider-only `tools.effective`, a verified successful execution (`expectToolSucceeded: true`, `expectToolDenied: false`, `channelPostAttempted: false`, post-turn inventory RPC succeeded, turn ended `ok`) records `expectToolPresent: false`, `inventoryStatus: "incomplete"`, `inventoryIncomplete: true`, `toolDiscoveryPassed: true`, and `passed: true` without retrying; explicit denials, errored or unconfirmed calls, unreadable inventories, `message` tool calls, non-`ok` turn endings, and zero tool calls still fail closed. Execution evidence (`toolCalls`, `expectToolCalled`, `expectToolSucceeded`, `expectToolOutcome`, `expectToolReply`) is also surfaced on post-turn inventory errors, transport errors, and non-`ok` endings. Never automatically retry a write turn once `expectToolCalled: true` and `expectToolSucceeded: true`. To have `tools.effective` include custom plugin tools in both pre-turn and post-turn checks, opt in by setting `AXLE_EFFECTIVE_TOOLS_FULL_REGISTRY=1` on the gateway container via `gateway.extraEnv` (`services/gateway-image/patches/effective-tools-full-registry/README.md`). The message tool stays enabled so a call fails the check. The prompt is not stored in the result. A missing channel session or an unreadable policy fails the directive. A pre-turn missing tool finishes `passed: false` without a turn |
| `reload-config` | Validates the mounted base and re-hashes; OpenClaw's own file watcher (`gateway.reload.mode=hybrid`) applies ConfigMap changes. `params.force=true` restarts |
| `rotate-tokens` | Rejected in v1 (needs Control API rotation endpoints) |
| `pause` / `resume` | Sidecar scope: restart directives rejected while paused; `paused` in telemetry. Gateway-level cooperative suspend is a TODO |

Anything not in the manifest is recorded as `rejected` and never executed.

## Model sign-ins (model-auth lane, MS02)

Hub admins start subscription sign-ins (`openai/openai-device-code`, `xai/xai-oauth`) from hub Pulse, and each
spoke's own Pulse admins start them for their own tenant from spoke Pulse Admin -> Status (MS04b).
The Control API writes the directive to `axle.dev/model-auth-directive`; this lane runs it while the
serial lane keeps serving restart/diagnostic directives. One model-auth directive runs at a time.

- `model-auth-login {agentId, authChoice}`: one `operator.admin` WebSocket session (the gateway binds the
  login to it): `models.authLogin` → loop `wizard.next`. The device-code `progress` step is POSTed as
  directive progress (`device-code`, `userCode`, `verificationUrl` when https on openai.com / chatgpt.com /
  x.ai, `expiresAt`) and re-posted every 20 s. Notes are acknowledged; the one "Keep current restrictions"
  select is answered `keep`; any other input step cancels the wizard (`code: input-required`), so the
  agent's model and default are never changed. Ends on done, code expiry, 15 min
  (`AXLE_MODEL_AUTH_LOGIN_TIMEOUT_SECONDS`), a 409 on progress, or the annotation being cleared or
  replaced (hub cancel). Result `{provider, status, expiresAt?, accountEmail?}` or `{error, code, cancelled?}`.
- `model-auth-logout {agentId, provider, profileIds?}`: removes only that provider's OAuth/token profiles
  (`models.authLogout` with `profileIds`), so saved API keys stay. `profileIds`, when set, must each be a
  removable sign-in profile for `provider` (the id's prefix is `openai` / `openai-codex` or `xai` / `xai-…`,
  and `models.authStatus` lists it as oauth/token with logout supported). Only those profiles are removed.
  Without `profileIds` every such profile for the provider is removed. `agentId` is one agent, or `*` for
  every agent from `agents.list` (a named profile must exist on at least one of them). Profile ids are not
  logged. Axle MCP has no model-auth tool; hub Pulse forwards the same optional `profileIds`.
- `model-auth-refresh {agentId?}`: re-reads status (`refresh: true`) and PUTs it now.
- `model-auth-clear-cooldown {agentId, profileId}`: clears one subscription profile's cooldown
  (`models.authClearCooldown`). `profileId` is one `openai` / `openai-codex` or `xai` / `xai-…` id.
  The id is not logged. The same profile can also be cleared on the gateway host with
  `openclaw models auth clear-cooldown <profileId>`. A new sign-in and a successful
  `models auth activate` clear that profile too. A profile that is still exhausted is
  cooled down again on the next usage read for that profile only.

Codes, verification URLs, tokens and account emails are never logged; the ConfigMap record, `/status`
history and audit payload carry the result without `accountEmail`. `AXLE_MODEL_AUTH_ENABLED=false`
turns the lane and reporter off.

## Tenant MCP JWT and the loopback MCP proxy

With a Control API token the sidecar mints a tenant JWT (`POST /api/tenants/<slug>/mcp-token`,
EdDSA, 1h) every `AXLE_MCP_JWT_REFRESH_SECONDS` (3000; retry after 60 s on failure) and writes it
atomically to `AXLE_TOKENS_DIR/mcp-token.jwt` (0600; the gateway container mounts the same tree
read-only at `~/.openclaw/tokens`). The governed gateway accepts it alongside the legacy hashed
`MCP_TOKEN` (dual mode) and audits `authMode: jwt`.

OpenClaw's MCP client reads header values once at startup and can only substitute environment
variables, so a rotating file cannot be referenced from `mcp.local.json5`. The sidecar therefore
also runs a **loopback-only proxy** on `127.0.0.1:AXLE_MCP_PROXY_PORT` (8090) that forwards
`/mcp/<server>[/...]` to `AXLE_GOVERNED_GATEWAY_URL` with `Authorization: Bearer <current JWT>`
(caller `Authorization` and `X-Axle-*` headers are dropped). A tenant overlay entry becomes
`{ type: "streamable-http", url: "http://127.0.0.1:8090/mcp/planka" }` with no header, and
rotation never touches the gateway. Limits: the proxy answers 503 until the first mint succeeds;
if the Control API is unreachable for longer than the token's lifetime the proxy answers 503
(the legacy `MCP_TOKEN` path keeps working for entries that still name the governed gateway
directly). Retiring `MCP_TOKEN` is a fleet decision per tenant (governed-gateway README).

## Page renders (`GET /render`)

When the pod runs the browser sidecar (`gateway.browser`, chart env `AXLE_BROWSER_CDP_URL`), the sidecar renders one
page on request for the Control API's operator tool `tenants.site_render` (`GET /api/tenants/<slug>/site-render`,
`services/control-api/src/siterender.js`): it opens a fresh tab over the Chrome DevTools Protocol on
`127.0.0.1:<cdpPort>`, sets the viewport, navigates, waits for `load` plus a short settle, screenshots (viewport
or full page, capped), and closes the tab. The reply is JSON with the PNG as base64, the document status, the
title and up to 20 console errors. Query or JSON body: `url`, `width` (320–1920, default 1280), `height` (400–4000,
default 1600), `fullPage` (`true`/`false`).

The URL policy is network position, not a credential: only services in this pod's own namespace (the dev site,
`site-dev-nginx.<ns>.svc.cluster.local`) or public `https://` hosts (production, loaded through the tenant egress
proxy like the agents' browser). Loopback, IP literals and the metadata host are refused. One render runs at a
time; the Control API is the only caller the sidecar port admits (`sidecar-ingress-from-control-api`). A
same-tenant persona reaches that Control API route through this process's loopback proxy
(`GET /control-api/api/tenants/<slug>/site-render`, resource `site-render`, GET only). The proxy then waits
while the Control API calls back to `GET /render`. Without
the browser the route answers 503; `/status` reports `render` counts.

## Probes

`/healthz` = process up. `/readyz` = boot baseline hashed. Pod readiness also gates the gateway
Service, so `/readyz` deliberately does not depend on the Control API or the API server being
reachable; that state is in `/status` (`directives.lastPollError`, `telemetry.lastError`) and in
telemetry.

## Identity

`GOOGLE_APPLICATION_CREDENTIALS` points at the chart's `external_account` credential configuration:
projected KSA token (audience = the cluster's Workload Identity pool) -> STS exchange -> IAM
Credentials `generateAccessToken` for the tenant GSA. The gateway container has neither the token
file nor a network path to the metadata server.

## Develop

```
npm test
```
