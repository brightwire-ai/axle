# session-tool-isolation

Opt-in boundary for user-facing session tools. Installed by `enabled.txt`. Inactive unless the runtime flag is exactly `1`. `tools.sessions.visibility` is not changed. The memory session flag stays memory-only.

## Flag

`AXLE_SESSION_TOOL_ISOLATION=1`

Any other value, including unset, leaves `sessions_history`, `sessions_list`, `sessions_search`, `session_status`, `sessions_send`, and `sessions` reset/archive on the upstream path.

## Runtime path

Pinned to openclaw@2026.9.5. `patch.py` splices `dist/sessions-helpers-*.mjs` (`resolveSessionToolAccess`) and `dist/openclaw-tools-*.mjs` (factory gateway injection plus the list, history reference, and search filters). It installs `dist/axle-session-tool-isolation.mjs` by copy, not by symlink.

The native visibility decision still runs first. The new check only drops a target that decision already kept. It is synchronous and compared with `=== true`, so a Promise cannot pass as allow. The requester is the factory or runtime session key already on the tool. `actorId` and `requesterKey` arguments are ignored.

Authorizing rows match the memory actor policy: `profile`, `remote`, and `observation` with `senderKind` `human`, matched as `identity_namespace` + `actor_id` through `participantIdentityNamespace`. Agent, bot, unknown, and legacy rows do not authorize. A shared routing-agent participant does not grant a human DM.

A private direct session is kept only when its authorizing human set is a non-empty subset of the requester's. Exact key match and `current` stay allowed, including a bot or agent session reading itself. Group, channel, explicit, and global keys fail closed. Unsigned, bot-only, and agent-only direct sessions fail closed.

## Machine handoff

A non-direct session is a different case. If it has authorizing human rows, those rows must still be a subset of the requester. It is then kept only when the persisted entry `spawnedBy` or `parentSessionKey` is the requester key, or the target agent differs and the target has no authorizing human rows. Native agent-to-agent must already have allowed that cross-agent target. A same-agent main, or a same-agent subagent with no persisted spawn link, is not authority and stays closed while the flag is on. List-row `spawnedBy` is not trusted. There is no participant cache.

A cross-agent handoff (after native agent-to-agent has allowed it) to a target agent's unbound primary session (`agent:<targetAgent>:main` with `chatType: direct`) is also allowed when it has zero authorizing human rows, zero non-agent participant rows (only `type: 'agent'` or `type: 'observation'` with `senderKind: 'agent'`), no external routing metadata (`channel`, `lastChannel`, `lastTo`, `lastAccountId`, `groupId`, `subject`, `route`, `deliveryContext`, or `origin`), a stored `delivery` state that is absent or exactly `{ kind: 'none' }` or `{ kind: 'internal' }` (external, an unknown or missing kind, extra keys, and any non-object are denied), and no `parentSessionKey` or `spawnedBy`. A session with zero participant rows qualifies only when the participant reader returns an empty `Map` and the entry itself carries no `participants` or `participantCount` evidence. Same-agent `main`, `:direct:`/`:dm:` keys, channel/delivery-bound sessions, and sessions with human, bot, legacy, or unknown participant rows continue to fail closed.

## What this patch does not decide

`memory_get` reads a workspace path through `readAgentMemoryFile`. `memory_entry_origins` stores `entry_key`, `agent_id`, `session_id`, `session_key`, `origin_class`, and `observed_at`. It has no actor id. `origin_class` `owner` is a promotion class, not a person. A file path is not an entry key, `session_key` is nullable, and one entry can carry several sessions. Caller identity and a filename cannot authorize a person boundary. That boundary stays unproven. The five-user gate stays NO-GO.

`sessions_spawn`, conversations, message, and email tools are not guarded. Allowed `session_status` continues into `loadPublishedPreparedModelCatalog` after the same access helper history uses. The fixture proves the denial path and does not execute that catalog.

## Proof

`isolation.test.mjs` copies `OPENCLAW_DIST`, applies this patch to the copy, and runs `tools/isolation/five-user-session-tools.mjs`. The read-only dist is not modified. The fixture loader supplies `entities` and `p-limit` because the isolation lock does not ship them. Those stand-ins are not the admission check. CI runs this on Node 24. Flag off must still admit the 8 same-persona private DM reads. Flag on must admit the requester's own DM, prior key, and reset key, allow reset and archive of those keys, allow a spawned child and a cross-agent empty-human handoff only when native agent-to-agent already allowed it, and deny the other 20 private DM reads and sends.
