# SC04 Spike: `plugins/specialist-router` Dynamic Enum Reload & Dispatch on `openclaw@2026.10.35`

- **Date:** 2026-12-11
- **Unit:** `SC04` (`docs/plan/specialist-cohort-architecture-plan.md`, Question Q3)
- **Pinned runtime audited:** `openclaw@2026.10.35` (`services/gateway-image/Dockerfile:13`)
- **Result:** **Dynamic `enum` refreshes live on the next turn without a gateway restart** via OpenClaw's plugin tool factory registration (`api.registerTool((ctx) => tool, { name })`). Pure routing/metadata updates stay `usableAfter: 'reload'`; seats that alter `mcp.local.json5`, `bindings.local.json5`, or `agent-to-agent.local.json5` keep the sidecar's existing `usableAfter: 'restart'`.

---

## 1. Question Audited (Plan Q3)

Does `plugins/specialist-router`'s dynamic `specialist` `enum` refresh live when the sidecar updates `/home/node/.openclaw/overlay/specialists.local.json5`, or does it require a gateway restart on pinned `openclaw@2026.10.35`?

## 2. Source Audit (`openclaw@2026.10.35`)

Audited directly against the unpacked `openclaw@2026.10.35` npm distribution:

| Seam | Evidence (`openclaw@2026.10.35`) | Behavioral finding |
|---|---|---|
| **Tool factory registration** | `dist/plugin-registration-NlAAjEpI.mjs:270-276`, `dist/tool-plugin-DAYVj3Sj.mjs:63` | `api.registerTool((ctx) => tool \| null, { name: "delegate_to_specialist", workspaceAccess: false })` is natively supported. Passing a factory function instead of a static tool object defers schema construction to tool resolution time. |
| **Per-turn factory invocation** | `dist/tools-DCXjn2mY.mjs:447-520` (`resolvePluginToolsFromRegistry`), `dist/openclaw-tools-Di6KR5wW.mjs:815`, `dist/tool-resolution-DZeZoyqn.mjs:301` | OpenClaw invokes `entry.factory(factoryContext)` on **every** `createOpenClawToolsAsync` call (per agent turn / tool assembly) with `{ agentId, sessionKey, sessionId, workspaceDir, config, runtimeConfig, getRuntimeConfig, assertInvocationCurrent }`. |
| **Manifest tool contract** | `dist/tools-DCXjn2mY.mjs:272` (`resolvePluginToolPluginIds`) | `openclaw.plugin.json` should declare `"contracts": { "tools": ["delegate_to_specialist"] }` so allowlist eligibility matches `delegate_to_specialist` without loading the plugin unnecessarily. |
| **In-process gateway RPC restriction** | `dist/server-plugins-BRgMJmZ_.mjs:1049-1052` (`dispatchTrustedPluginGatewayMethod`) | `api.runtime.gateway.request(...)` is restricted to `origin === "bundled"` or `trustedOfficialInstall === true`. Config-loaded plugins (`/axle/plugins-builtin/*`) receive an error if they call `api.runtime.gateway.request`. |
| **In-process subagent runtime** | `dist/server-plugins-BRgMJmZ_.mjs:398-487` (`createGatewaySubagentRuntime`), `dist/hooks-CWGcSDrs.mjs:262-269` | `api.runtime.subagent.run({ sessionKey, message, deliver: false, idempotencyKey })`, `waitForRun`, and `getSessionMessages` are available to config-loaded plugins. `completionDelivery: "current-requester"` is only valid inside a requester-bound plugin hook, not a normal tool `execute()` call. |
| **Passthrough & durable reply coupling** | `plugins/litellm-end-user/dist/passthrough.js:143-154,325`, `services/gateway-image/patches/async-session-reply/README.md` | Both delegated `actorPassthrough` grant minting (`sourceTool === "sessions_send"`) and restart-durable async completion relays (`async-session-reply`) currently anchor on built-in `sessions_send(timeoutSeconds: 0)`. |

## 3. Architectural Decisions for `SC04`

1. **Use a tool factory with `mtimeMs`/`size` caching:** `plugins/specialist-router` registers a factory `(ctx) => buildDelegateTool(ctx)` that reads `specialists.local.json5` (re-reading only when `statSync` `mtimeMs` or `size` changes). On the next turn after the sidecar updates `specialists.local.json5`, `main` sees the updated `specialist` `enum` and concise routing text immediately — **no gateway restart required for enum refresh**.
2. **Scope visibility to `allowedCallers` (default `["main"]`):** Because `factory(ctx)` receives `ctx.agentId`, non-orchestrator seats (and spokes with zero active specialists) receive `null` from the factory, keeping specialist seats clean and preventing recursive delegation.
3. **Keep `usableAfter` unchanged in Control API/Sidecar:** Pure routing/description updates remain `usableAfter: 'reload'`. Installing or retiring a specialist with MCP clients (`mcp.local.json5`), channel bindings (`bindings.local.json5`), or `agent-to-agent.local.json5` updates continues to require the sidecar's existing idle gateway restart (`usableAfter: 'restart'`).
4. **Support two dispatch modes behind default-off `gateway.specialistRouter.enabled: false`:**
   - **`dispatchMode: "sessions_send"` (default):** Validates `specialist` against the live enum, builds the canonical target `sessionKey` (`agent:<id>:main`, or `agent:<id>:req:<key>` when `requestSessions: true` for `SS30`), formats the structured `SS33` handoff packet (`Objective`, `Context`, `Expected Output`, optional `Follow-up Key`), and either invokes an injected `sessionsSend` dispatcher or returns a structured `sessions_send` handoff contract (`{ nextTool: "sessions_send", sessionsSendArgs: { sessionKey, message, timeoutSeconds: 0 } }`) so `main` dispatches through built-in `sessions_send(timeoutSeconds: 0)` — preserving 100% of `async-session-reply` durability and `litellm-end-user` `actorPassthrough`.
   - **`dispatchMode: "subagent"`:** Dispatches directly in-process via `api.runtime.subagent.run({ sessionKey, message, deliver: false, idempotencyKey })` (optionally awaiting `waitForRun` + `getSessionMessages` when `waitTimeoutMs > 0`) for spokes that want single-step in-process execution without `actorPassthrough`.
5. **Single source of routing text:** Sidecar writes each seat's compact `owns`, `doesNotOwn`, `handoffRule`, `exclusiveDomains`, and active `claims` into `specialists.local.json5` alongside the managed `## Specialists` block in `AGENTS.md` / `main/AGENTS.md` (formerly `TOOLS.md`, retired from `WORKSPACE_BOOTSTRAP_FILENAMES` in OpenClaw `2026.10.35`), eliminating drift between `AGENTS.md`, `plugins/specialist-router`, and `plugins/policy-engine` (`SC05`). `plugins/specialist-router` leads `delegate_to_specialist`'s description with the active seat IDs so deferred Tool Search directory truncation (`180` chars) never hides seat names.
