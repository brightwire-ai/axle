# Codex pull harness

Codex is a queue responder. `axle-assistant` long-polls the MCP edge and starts `codex exec` only when work is waiting for that responder. An empty wait does not start Codex.

## Install with the bootstrap

From a checkout of this repository, on the machine that runs Codex:

```bash
python3 tools/axle-assistant/bootstrap.py --hub-mcp https://mcp.<zone> \
  --responder codex --harness codex --dir ~/hub-admin-<slug>
```

On a legacy hub that still sets `identity.assistant_principal`, also pass `--assistant-principal <assistant account>`.

It writes the workspace (`AGENTS.md`, `.mcp.json`, Cursor rules, `config.json`, the launchd or systemd unit, `jobs/`) and runs the first check. Steps, first-check output, and rollback: `docs/runbooks/hub-admin-kit-install.md`.

The fleet must list the responder `codex` in the `hub-admin-assistant` rule and the realm bootstrap must have created the client `axle-responder-codex`. The client secret goes into the Keychain item `axle-responder-codex.<slug>` (account `client-secret`) the same way as in the [Claude Code guide](claude-code.md#token), with `codex` in place of `claude-code`. On Linux the bootstrap writes `--store secret-service`; load the item with `secret-tool store --label axle-responder-codex service axle-responder-codex.<slug> account client-secret` and type or pipe the value without echoing it.

## Sign in

On **service-client hubs** (the default HK-D7/HK-D8 model), the poller authenticates to Axle MCP with the `axle-responder-codex` client-credentials secret loaded above, never a person's own account; `identity.assistant_principal` is deprecated and may be omitted from `operator_policy`. Interactive MCP OAuth sign-in is only needed for attended sessions or legacy hubs.

Codex keeps MCP servers in `~/.codex/config.toml`. The poller does not edit it: the harness command passes this hub's URL as a per-run override (`-c mcp_servers.axle.url="https://mcp.<zone>/mcp"`). Register and log in once (on a legacy hub that still uses a dedicated assistant account, sign in as `identity.assistant_principal`, never a person's own account):

```bash
codex mcp add axle --url https://mcp.<zone>/mcp
codex mcp login axle
```

The hub realm's pre-registered client id is `codex` (`docs/runbooks/axle-mcp-oauth.md`). A second hub on the same machine is a second workspace; log in for it with the same override (`codex mcp login axle -c 'mcp_servers.axle.url="https://mcp.<other zone>/mcp"'`), and its poller runs override the URL the same way.

## Poller harness command

```json
"harness": ["codex", "exec", "--skip-git-repo-check", "--ephemeral", "--cd", "<workspace>",
            "--sandbox", "read-only", "-c", "mcp_servers.axle.url=\"https://mcp.<zone>/mcp\"", "<prompt>"],
"allowedToolsFlag": null
```

`allowedToolsFlag` is `null`: Codex has no per-run tool flag, and the MCP edge already serves only the tools of the signed-in role. The poller still calls `GET /me` before each launch. The shell sandbox is read-only; the prompt tells Codex to read the kit's `prompt.md` and the `AXLE_*` work ids with `printenv`. There is no message text in the environment.

## What Codex reads first

`AGENTS.md` in the workspace says which hub this folder is for, then: `docs_read`, repo `platform`, path `docs/skills/hub-admin/README.md`, then `operator_policy`.

The Codex command line has not yet been run against a live hub queue. Run `axle_assistant.py --config config.json once` with a test mention before enabling the unit.

## Chat turns

The poller asks for `mention`, `routine`, `event`, and `turn` on every wait.
A turn exports `AXLE_WORK_KIND=turn`, `AXLE_TURN_ID`, `AXLE_DOOR`, and
`AXLE_MENTION_POST_ID` (the claim key), along with `AXLE_RULE` and `AXLE_RESPONDER`.
No turn text, earlier messages, or file names go in the environment or command line.
Read the mention-reply skill's **Chat turn** section at run time: claim with
`mention_queue_ack`, read with `assistant_turn_get`, do the work, and answer once
with `assistant_reply`. The terminal reply handles the row. Do not use
`mattermost_reply` for a turn.

While any harness runs, a helper thread sends a heartbeat and renews its claim.
Config `heartbeatSeconds` sets the interval (default 30 seconds, range 1 to 60).
A refused renew is logged and the harness keeps running; it may not have claimed yet.
The harness run timeout stays the same. Unknown kinds are released without a launch.

## Opt-in resumable sessions for saved Hub Chat turns

By default, Codex runs every turn with `codex exec --ephemeral` and relies on the
bounded replay window carried by Hub Chat (up to 20 prior messages, 32,000 total
characters, 8,000 characters per message). Resumable Codex sessions are **disabled
by default** (`codexResumableSessions.enabled: false`) so operators can adopt and
qualify them opt-in without changing existing behavior.

### Enable opt-in resumable sessions

Add `codexResumableSessions` to the poller `config.json` and restart
`axle-assistant`:

```json
"codexResumableSessions": {
  "enabled": true,
  "storeDir": "/var/lib/axle-assistant/codex-sessions",
  "ttlSeconds": 604800,
  "maxSessions": 64
}
```

- `enabled` (boolean, default `false`): activates resumable sessions **only** for
  verified `kind: turn` work executed by Codex (`codex exec`). Mentions, routines,
  events, and other harnesses always keep their existing ephemeral path.
- `storeDir` (path, default `<config-dir>/.axle-codex-sessions`): private `0700`
  directory holding `index.json` (`0600`), per-session locks (`0600`), and isolated
  per-session `workspace/` + `codex-home/` slots (`0700`).
- `ttlSeconds` (integer `60..7776000`, default `604800` = 7 days): idle expiration
  window; expired slots are automatically deleted from disk.
- `maxSessions` (integer `1..1000`, default `64`): maximum retained slots with LRU
  eviction and automatic directory cleanup.

### How start, resume, isolation, and recovery work

- **Verified `(operator, chatId)` binding:** Control API computes opaque SHA-256
  session binding hashes (`operatorKey`, `chatKey`, `sessionKey`) from the
  verified hub-realm OIDC principal and saved `conversationId`, never from prompt
  text or untrusted display metadata. A second chat or another authorized operator
  cannot resume, inspect, or overwrite an existing thread. If a wait row lacks
  verified `turnSession` metadata, the poller fails closed to `--ephemeral`.
- **Supported Codex CLI interface:** New threads start with
  `codex exec --json --cd <session-workspace> ...` (without `--ephemeral`),
  capturing `thread_id` from Codex's JSONL `thread.started` event. Follow-up turns
  resume with
  `codex exec --json --cd <session-workspace> ... resume <thread_id> <prompt>`.
- **Workspace and `CODEX_HOME` isolation:** Each thread slot gets its own `0700`
  `workspace/` (seeded only with `AGENTS.md` and `prompt.md`) and its own `0700`
  `codex-home/`. Transient `auth.json`, `.credentials.json`, `credentials.json`, and `config.toml` are
  materialized with `0600` only for the duration of a turn and unlinked immediately
  when Codex exits. `index.json` and poller logs record opaque hashes, IDs, and
  timestamps only — never provider credentials, tokens, emails, or transcript text.
- **Reauthorization on every turn:** Every resumed turn still verifies the caller
  at Control API, mints a fresh per-turn row-scoped restricted JWT (when
  `restrictedSession` is enabled), re-queries `GET /me`, and enforces `--sandbox
  read-only` and all tool/policy denials.
- **Serialization and idempotent retries:** Concurrent turns for the same
  `(operator, chatId)` serialize head-of-line via Control API ordering,
  `SlotTracker`, and an in-process + `flock` per-session lock. Completed turn IDs
  and input fingerprints are deduplicated so retries never execute the same input
  twice into a thread.
- **Fork safety:** When carried-over history diverges from every committed branch
  tip for that `(operator, chatId)` (edit, rewind, branch, or regenerate), the
  poller leaves the source thread untouched, allocates a brand-new isolated slot,
  and posts a secret-free `Session notice:` via `assistant_progress`.
- **Missing or corrupt session recovery:** If a session's directory is missing,
  expired past `ttlSeconds`, `index.json` is corrupt, or `codex exec resume` exits
  non-zero before replying, the poller falls back to a fresh `codex exec --json`
  thread with bounded replay and surfaces a secret-free `Session notice:` in chat.

### Rollback

Set `"codexResumableSessions": false` (or remove the key) in `config.json` and
restart `axle-assistant`. The responder immediately returns to
`codex exec --ephemeral` with bounded replay. Existing session directories under
`storeDir` may be removed at any time (`rm -rf <storeDir>`) without affecting
Open WebUI saved chat transcripts.

### Codex progress and subagent visibility

`codex exec --json` emits structured JSONL lifecycle events (`thread.started`,
`turn.started`, `item.started`/`updated`/`completed`, `turn.completed`,
`turn.failed`). Through the existing `assistant_progress` channel (rate-limited,
<= 500 chars, never written to audit text, and without changing `--sandbox
read-only`, row-scoped JWT caps, or approval policy):

- **Safe to surface:** coarse turn milestones, `todo_list` progress summaries,
  sanitized tool/subagent lifecycle updates (e.g., subagent started/completed
  counts or generic role labels), and secret-free `Session notice:` lines. Final
  synthesized subagent findings belong in the main session's single terminal
  `assistant_reply`.
- **Do not surface:** raw `reasoning` traces, shell stdout/stderr, file diffs,
  raw MCP tool arguments/results, or provider/auth errors. Do not turn the Open
  WebUI Pipe into a second agent loop; work outlasting a single browser turn stays
  on Planka cards and coding runners.

Resumable session support for Claude Code is tracked separately after Codex
validation.
