# session-stream-index

Opt-in streamed indexing for large SQLite session transcripts on
openclaw@2026.9.5.

**Status: on** (`enabled.txt`). The patch is inert unless
`AXLE_MEMORY_SESSION_STREAM_INDEX=1`. Memory-file indexing, the eager session
path, `memory.search.experimental.sessionMemory`, and
`memory.search.rememberAcrossConversations` are unchanged.
`AXLE_MEMORY_SESSION_INDEX_ONLY=1` is also inert unless that stream flag is
exactly `1`. Unset or `0` leaves sync admission unchanged.

## Why

`buildSessionEntry` loads every transcript event, joins the rendered session,
and `indexFile` keeps every chunk and embedding. The largest marketing
session is 371,094,482 bytes of `event_json` (15,116 rows). Capping bytes or
skipping that session would drop facts. Lowering flush concurrency does not
either: one session is enough to exhaust the heap.

Native publication already stages fragments in a disk SQLite temp table and
replaces source rows in one transaction (`stage.start`, `stage.append`,
`source.replace`). This patch feeds that protocol from a private spool.

## Behavior

When the env var is exactly `1` and the corpus entry is a SQLite transcript:

1. Copy the fenced read-only snapshot row by row into a private directory
   (`AXLE_MEMORY_SESSION_STREAM_DIR`, otherwise the system temp dir). The
   read transaction ends after the copy.
2. Scan that spool for reset cutoff, dreaming, and archive-cron marks.
   Event ids needed for the reset cutoff stay in the spool, not a session-sized
   content array.
3. Render with the same sanitation, redaction, provenance, heartbeat,
   recalled-memory, and inter-session rules as `buildSessionEntryInProcess`.
   Line numbers stay the original transcript positions. A page
   (`AXLE_MEMORY_SESSION_STREAM_PAGE_BYTES`, default 262144) bounds embed
   input. A single record or chunk larger than the page is still indexed.
4. Embed one page at a time and store embeddings on the chunk spool.
5. `stage.start` with the known row count, `stage.append` bounded fragments,
   then one `source.replace`. Discard the stage if replace does not commit.
   Delete the private directory on success and on failure.

Unchanged content hashes refresh source metadata and do not embed. Dreaming,
cron, heartbeat, and all-system sessions are deleted from the index instead
of published. A forgotten-session tombstone still aborts publication. A
redaction-registry change retries once, then throws the native retry error,
and does not publish. Cold transcripts use the native restore helper, then
stream the restored rows.

JSONL session files and `source: "memory"` keep the eager path. The flag does
not admit session search and does not widen user or agent scope.

## Index-only

`AXLE_MEMORY_SESSION_INDEX_ONLY=1` together with the stream flag lets a
maintenance or CLI sync index session transcripts, including retained SQLite
windows, while the configured source list stays whatever the process was
given. Public search keeps `searchSources` (memory-only on Tenant D).
`rememberAcrossConversations` and `experimental.sessionMemory` are not turned
on. Index metadata keeps that configured source list, so the gateway and the
maintenance process still agree. The default manager does not start the
session listener or the startup catch-up. Watch, session-start, and search
sync do not take the index-only path, so the eager in-memory session builder
stays unused. Forgotten-session tombstones and dreaming, cron, and heartbeat
exclusions still apply. `memory_get` still admits only configured markdown
paths. A caller that passes `sources: ["sessions"]` is not given session hits
when the configured sources exclude sessions.

Sqlite corpus entries use the session key as `sessionFile`. Several retained
windows and the active window can share that key, while `storePath` stays the
legacy `sessions.json` path. While the stream flag is on, each sqlite entry's
work path is the native per-session identity path. Stats, the dirty set, and
source replace then keep every window. The canonical SQLite file is still
resolved from `sessions.json` by the native store target helper. Session keys,
configured sources, and search sources are unchanged.

With the flag on, corpus listing also passes `includeRetainedSqlite`. A
SQLite window that has transcript rows and no current `session_nodes`
binding can then be indexed. Native archive cleanup otherwise deletes that
indexed path on the next targeted sync, because the window is not an
active session. While the flag is on, retained SQLite paths are kept. The
existing archive, indexable, forgotten, and dreaming filters still run, so
a tombstone or a dreaming window is not revived. With the flag off, listing
does not ask for retained windows and stale-live cleanup is unchanged.

## Tests

```bash
node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/stream-index.test.mjs
node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/native-publication.test.mjs
node --test --test-concurrency=1 services/gateway-image/patches/session-stream-index/native-index-only.test.mjs
```

The large case builds a synthetic transcript of at least 400MiB and checks
early, middle, late, and huge-record sentinels. Its RSS proof is
`process.resourceUsage().maxRSS` with no `global.gc()` during the index.
That high-water mark must stay under 10GiB. It does not force a collection
between pages.

`native-publication.test.mjs` drives `MemoryIndexManager.sync` through the
real publication worker. It is FTS-only: `provider` is `none` and vector
search is disabled. It proves source and chunk rows, replay, cancellation,
prepublication failure, owner rejection, and forgotten-session rejection.
It also proves a retained SQLite window with no `session_nodes` row is
indexed when the flag is on, absent when the flag is off, unchanged on
replay, and excluded after a tombstone. A dreaming retained window stays
out. This is not a semantic or vector proof.

`native-index-only.test.mjs` is the same FTS-only manager proof with
configured sources `memory`, `rememberAcrossConversations` false, and
`experimental.sessionMemory` false. The retained session stays out of the
index unless both flags are `1`. Public `memory_search` then misses that
session sentinel while the memory file still hits. It is not a semantic or
vector proof.

Cloud Build `check-patches` runs these files. The native tests copy the
pristine package into a private directory before patching, so they do not
write a symlinked pristine tree. None of the tests set either flag outside
their own process, and the image does not export them.

## Limitations

- One SQLite row is parsed whole. A single enormous event occupies heap for
  that row only and is not dropped.
- The read-only snapshot transaction is held for the copy, not for embed.
- With the flag on, session embeds are paged. They are not folded into the
  source-wide 128-file batch.
- Enabling the stream flag does not turn `sessionMemory` or
  `rememberAcrossConversations` on. Those stay fleet configuration.
- `AXLE_MEMORY_SESSION_INDEX_ONLY` does not either. It only admits session
  indexing on maintenance and CLI sync when the stream flag is also `1`.
  Configured sources and `searchSources` stay put.
- Query-time `filterMemorySearchHitsBySessionVisibility` is not modified.
- Native publication coverage is FTS-only. It does not embed with a model
  and does not build a vector index.
- The peak-RSS check is the process high-water mark. It is not a
  post-collection sample.
