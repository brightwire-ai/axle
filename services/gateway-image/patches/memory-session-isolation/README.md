# memory-session-isolation

Opt-in boundary for memory search over session transcripts. Installed through
`enabled.txt`, but inactive unless the runtime flag is exactly `1`. Installing
the patch does not enable a sessions memory source.

## Flag

`AXLE_MEMORY_SESSION_ISOLATION=1`

Any other value, including unset, leaves `filterMemorySearchHitsBySessionVisibility` on its upstream path. `tools.sessions.visibility` stays whatever the chart set (including `all` for private persona routing). `tools.agentToAgent` and `sessions_send` are not modified.

## Runtime path

`patch.py` splices `dist/session-search-visibility-*.mjs` (`filterMemorySearchHitsBySessionVisibility`) and installs `dist/axle-memory-session-isolation.mjs`.

The native visibility, agent, tombstone, and reset-recall checks run first. The new check only drops a hit those checks already kept. An unresolved live stem no longer takes the same-agent shortcut while the flag is on.

The requester is the session key already passed into the filter. Target keys are the ones the native resolver produced, including a reset or archived filename once that resolver maps it. Both sides are loaded with `listSessionParticipantsReadOnly`. A hit is kept only when every target is a private direct session whose authorizing participants are a non-empty subset of the requester's. Authorizing rows are `profile`, `remote`, and `observation` with `senderKind` `human`, matched as `identity_namespace` + `actor_id` through `participantIdentityNamespace`. Agent, bot, unknown, and legacy rows do not authorize. Group and channel transcripts fail closed. There is no caller actor argument and no process-wide participant cache.

## Corpus this patch does not decide

`memory_index_chunks` and `memory_index_chunk_provenance` have path, source, `origin_class`, and `session_kind`. They have no `identity_namespace` or `actor_id`. Non-session memory hits stay as the native filter left them. That per-user file boundary is unproven. `readMemoryEntryOriginsInDatabase` is an agent-and-session query with no actor predicate; it is not, by itself, an authenticated public leak.

## Proof

`isolation.test.mjs` copies `OPENCLAW_DIST`, applies this patch to the copy, and runs `tools/isolation/five-user-isolation.mjs`. The read-only dist is not modified. Baseline (flag off, and the unpatched dist) must still admit the 8 same-persona pairs. Flag on must admit only the requester's own private sessions, including a prior session, a derived reset filename, and an archive row read back through `listSessionTranscriptArchivesReadOnly`.
