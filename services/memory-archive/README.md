# memory-archive

The MemPalace archive image (plan unit MP19.1, card
`1904587622278235277-build-services-memory-archive-with-a-hub-chat-ex`; PRD
`docs/prd/mempalace-memory-prd.md`). This service is the shared skeleton plus
the **hub-chat** source: it reads the hub's Mattermost **Postgres database
read-only** and writes redacted **Pi-format convo JSONL** plus a manifest to a
staging prefix, for `mempalace mine --mode convos` to file into a palace. The
MP19 session source (OpenClaw transcripts) is a separate card.

The Mattermost REST API is never contacted: it hides posts before the Entry
cap cutoff, so the exporter queries the database directly.

## CLI

```
memory-archive hub-chat export --dsn-env MM_DSN --out DIR_OR_GS_PREFIX \
    [--max-threads N] [--agent-users a,b] [--dry-run]

memory-archive hub-chat file --staging DIR_OR_GS_PREFIX [--once] \
    [--palace-home DIR] [--hub-url URL] [--hub-token-env NAME] \
    [--schedule CRON] [--poll-seconds N] [--stable-seconds N]

memory-archive hub-notes file [--once] \
    [--control-url URL] [--control-token-env NAME] \
    [--hub-url URL] [--hub-token-env NAME] \
    [--schedule CRON] [--poll-seconds N]
```

- `--dsn-env NAME` reads the DSN from that environment variable (default
  `MM_DSN`), the shape Secret `hub-chat-db` key `MM_CONFIG` holds: a postgres
  URL, possibly with `sslmode` / `connect_timeout` query params. The value is
  never printed.
- `--out` is a local directory or a `gs://bucket/prefix` staging prefix.
- `file` (MP19.2, the hub gateway pod's `hub-chat-filer` container) files the
  staged runs into the palace wing `hub-chat` and verifies them. It never
  opens the palace files: `mempalace mine <dir>` — never `--direct` — resolves
  the pod's served palace from the registry under `--palace-home` (HOME in the
  container) and forwards to the single writer (PRD decision D14), and
  verification calls `mempalace_search` on the same hub over loopback HTTP
  (`--hub-url`, the bearer from `--hub-token-env`, never printed). Manifest
  `file` entries must stay inside the run directory after `..` is resolved;
  absolute paths are refused. Each downloaded file is checked against the
  manifest `sha256`, and a mismatch fails the run. `mempalace mine` is only
  given directories inside that run directory. Local `delete_run` refuses a
  run id that is `..`, contains a path separator, or resolves outside the
  staging root. The palace hub client does not follow redirects. Each pass
  writes `filedAt` and `verified` into the run's `manifest.jsonl`, appends a
  record to `filed.jsonl` at the prefix root, and deletes the staged run
  directory once every row is verified. Without `--once` it loops: a routine
  pass on `--schedule` (UTC cron) and a catch-up pass whenever a complete run
  sits staged (the first backfill files as fast as runs appear).
- `hub-notes file` lists `GET /api/hub/memory/notes?status=queued` and
  `GET /api/hub/memory/uploads?status=queued` (oldest first) with the hub
  tenant token (`--control-token-env`, scope `memory:sources:read`), runs R27
  defense-in-depth secret scanning (`redact.py` + `gitleaks`, fail-closed), and
  files clean items into wing `hub-admin-assistant`: notes in room `notes`,
  `session-summary` uploads in room `sessions`, and `memory-file` uploads in
  room `mirror`. Writes use `mempalace_add_drawer` on the pod's loopback palace
  hub (`--hub-url`, bearer from `--hub-token-env`, auto-reinitializing on hub
  restart) and confirm deterministically via `mempalace_get_drawer` (falling
  back to search). `mempalace mine` cannot pin a room, and this command does
  not open the palace files (PRD D14, one writer). Empty, malformed, or
  secret-flagged items are marked dropped with a short reason; Control API,
  scanner, or palace errors leave the item queued. Without `--once` it polls
  (`--poll-seconds`) and also wakes on `--schedule` (default Sunday 04:00 UTC).
  Content and tokens are never printed.

## Unit, eligibility, scope

The unit of work is a **thread**: a root post plus its replies by `RootId`. A
thread is eligible when its last activity is older than 24 h and newer than the
high-water mark `(last_reply CreateAt, RootId)` kept in `state.json` under the
output prefix. Runs take the oldest eligible threads first — the first runs
backfill from the oldest thread forward — bounded by `--max-threads`
(default 2000).

Channel scope (PRD decision D4):

- `O` and `P` channels: always in scope.
- `D` and `G`: only when a channel member is a bot, or is listed in
  `--agent-users` (default `hub-admin-assistant`, an agent on a regular user
  account). Human-to-human DMs are excluded.
- Posts with `Type <> ''` (system messages) and posts with `DeleteAt > 0` are
  excluded from the output; the deleted count is recorded per thread in the
  manifest.

## Output

Per run `RUNID` (a UTC timestamp), under the prefix:

```
state.json                       {"last_create": <ms>, "last_root": "<id>"}
drops.jsonl                      {"rootId", "channel", "rule"} per dropped thread
filed.jsonl                      one filing record per pass (the filer)
RUNID/<CHANNEL>/<ROOTID>.jsonl   one thread per file
RUNID/manifest.jsonl             rootId, channel, channel type, first/last
                                 CreateAt, post count, deleted-post count,
                                 hasFiles, file path, sha256; the filer adds
                                 filedAt and verified to each row
```

The JSONL is the shape `mine --mode convos` reads (P0 spike note,
`docs/status/2026-10-20-mempalace-p0-spike.md`): a `{"type": "session",
"version": 3, ...}` header line (channel name, rootId, ISO times, the
permalink path `/TEAM/pl/ROOTID`), then `{"type": "message", ...}` lines with
`message.role`/`message.content`. Authors map to display names, bot authors
are suffixed ` [bot]`; attachments are name-only `[attachment: NAME]` lines.

## Secret handling

Every run directory passes `tools/migrate/lib/redact.py --tree` and then
gitleaks (rules `tools/migrate/lib/gitleaks-sweep.toml`, the same image tag
the repo's CI uses). A gitleaks finding drops that thread's file and appends
`{rootId, channel, rule}` to `drops.jsonl`; the secret value is never written.
A missing gitleaks binary fails the run — the scan is never skipped — and the
high-water mark is not advanced, so the batch is retried. A failure anywhere
before the commit discards the staged run.

## Read-only database access

psycopg 3, SELECT statements only. Every session is forced read-only twice:
the `default_transaction_read_only=on` server-side option at connect, plus an
explicit `SET` once the session is open (`memory_archive/db.py`). No code path
writes to Postgres; `tests/test_db.py` asserts both properties against fake
connections.

## Build

`build.yaml` registers the image with `.github/workflows/build-images.yml` (no
workflow edit is needed: its plan step discovers every `services/**/build.yaml`).
The Dockerfile needs the repository root as its build context — it bakes
`redact.py` and the gitleaks rules into the image — and installs the gateway
image's pinned OpenClaw and MemPalace versions itself, because the build job
holds no registry credential and cannot `FROM` the published gateway image
(see the Dockerfile header; MP19.1 wants `openclaw` and `mempalace` present
for the follow-up cards).

## Tests

```
cd services/memory-archive && python -m pytest tests -q
```

Fixtures only, no live DB and no gitleaks binary required: the in-memory repo
in `tests/conftest.py` mirrors the query contract, and a no-findings scanner
stand-in stands in for gitleaks on `PATH`. The one exception is
`tests/test_mine.py` and `tests/test_filer_palace.py`, which use the real
`mempalace` CLI when it is on PATH (it is in the image; the pytest container
skips them): the latter serves a temp palace and files a fixture run through
it — the forward, the search verification and the manifest bookkeeping, the
same path the filer container runs.
