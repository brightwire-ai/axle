# session-list-catalog

OpenClaw 2026.10.35 `sessions.list` spends its time in the projection readiness phase. The handler in `sessions-read-*.mjs` calls `listProjectedSessions` (`session-utils-list-*.mjs`). That function marks the phase (`materialize`; older builds logged it as `modelCatalog`) and awaits `prepareSelection({ yieldForCatalog: true })`.

`prepareSelection` (`session-row-projection-*.mjs`) starts `catalog.refresh()` and, while the catalog is refreshing, yields until the refresh finishes. Concurrent lists share that one wait. The refresh calls `getModelCatalog` (`agent-command-*.mjs` → `readPreparedServerMethodModelCatalogs`) with no process-wide cache, so a rebuild runs on the gateway event loop.

`changedModelAgents` returns no set when the per-agent row policy is missing or the maps differ in size. `onRefreshed` treats that as a full invalidation, so every resident row is dirty on the next list (`dirtyRowCount` in the thousands) and the catalog is refreshed again.

This patch:

- Builds the catalog once per process, single-flight, with a 5 minute TTL.
- Serves the last good catalog while a rebuild runs. Only the first build, when nothing is cached, is awaited.
- Invalidates that cache when the configured provider or agent model identity changes. API keys are not part of the fingerprint.
- Compares provider/model identity instead of an absent row policy, so an unchanged catalog does not dirty every row.
- Leaves `sessions.list` probes (`limit: 1`, no search, no transcript fields) off the rebuild. That is the heartbeat read.

Stdio MCP children are a separate leak in the same process. The gateway reply path sets `cleanupBundleMcpOnRunEnd` unset (`agent-runner-run-*.mjs`), so a turn does not retire its bundle runtime. Idle TTL defaults to 0, which means "keep for the process lifetime" (`agent-bundle-mcp-runtime-shared`). Session end and maintenance eviction do not retire it either. `mempalace-mcp`, `service-child-relay`, and `service-child-group-anchor` stay up after the session is gone.

This patch retires that runtime when a gateway turn ends, when `emitGatewaySessionEndPluginHook` runs, and when session cleanup removes keys. Spawned stdio owners for the session are recorded and signalled `SIGKILL` on that close. A session that stays open keeps its children between those events; `mcp-child-bounds` disposes them after an idle timeout and caps how many live at once. The recorded command is matched with a trailing `.js` stripped, so `service-child-relay.js` is the same helper as `service-child-relay`.

Anchors are the files named above, plus `agents/agent-bundle-mcp-runtime.js`, `mcp-transport-*.mjs`, and `mcp-stdio-transport-*.mjs`. Applied from `enabled.txt`. No config key. The first catalog build after process start still waits; steady-state lists do not.
