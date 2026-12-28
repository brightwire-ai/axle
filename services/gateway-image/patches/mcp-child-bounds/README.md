# mcp-child-bounds

OpenClaw 2026.10.35 spawns one session MCP runtime per gateway session that uses a stdio server. On a spoke or hub gateway that server is `mempalace-mcp` (the memory server). The spawn supervisor wraps it in `service-child-relay` and `service-child-group-anchor` (the helper processes). `resolveSessionMcpRuntimeIdleTtlMs` returns 0 when `mcp.sessionIdleTtlMs` is unset, and 0 means keep the runtime for the session lifetime. Session rows themselves reset on a multi-hour idle, so the children stay up for hours. The only ceiling is 256 live runtimes, which is not a memory bound on a 6 GiB gateway.

This patch:

- Uses a positive idle TTL when the config key is unset. The chart writes `mcp.sessionIdleTtlMs` (default 10 minutes) and `AXLE_MCP_SESSION_IDLE_MS`. An explicit 0 still means session lifetime.
- Disposes idle runtimes on the existing 60 second sweep, and disposes the oldest idle runtimes when a new runtime would put the live count above `AXLE_MCP_MAX_LIVE_RUNTIMES` (default 4, never above 256).
- Skips a runtime with an active lease or an in-flight work-chain entry. Those turns keep their children. A turn that finds the runtime gone creates a new one on the next call, which is the existing acquire path.
- Leaves the upstream 256 refusal in place. A burst of turns that all still hold leases can go above the cap; the sweep brings idle ones back down when they release. The sweep does not fail the new turn.
- Logs `bundle-mcp: children live=<n> reaped=<n> reason=<idle|cap|idle+cap|sweep|cap-saturated>` on each sweep. `live` is the number of session MCP runtimes. Each runtime owns the memory server and its helpers.

The session-end reap in `session-list-catalog` still runs. This patch is what bounds children whose session has not ended.

Anchors: `agent-bundle-mcp-runtime-shared-*.mjs` `resolveSessionMcpRuntimeIdleTtlMs`, `agent-bundle-mcp-manager-api-*.mjs` `sweepIdleRuntimes` and the `reserveRuntimeSlot` call in `getOrCreateRuntimeEntry`. Installs `dist/axle-mcp-child-bounds.mjs`. Applied from `enabled.txt`.
