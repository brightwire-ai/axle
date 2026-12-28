# hub-admin-local-runner

Workstation-side pieces of the hub-admin local runner (plan: `docs/plan/hub-admin-local-runner-plan.md`, cards HAR-B12 and HAR-D1 on the Hub Operations board). Today this is the **HAR-D1 Claude Code wake adapter** for the attended Mac Studio test. It is not the full HAR-B10 runner.

## How it fits

```
launchd ai.brightwire.hub-admin-wake-claude, every 5 min (05:00–22:00 CT)
  └─ wake_claude.py --poll: Mattermost search with the assistant's token from the Keychain (no LLM)
       ├─ @hub-admin-assistant from an allowed author → validate ids → allowlist → age → dedupe → 6/hour cap → lock
       │    └─ one `claude -p` turn per accepted post, Axle MCP only:
       │         get_thread(post) → (Planka, if enabled) → one mattermost_reply in that thread, or none if already answered
       └─ @ping_user from ping_from authors → macOS notification only
```

This replaces the interim Mac watcher (`~/Library/Application Support/hub-admin-watcher/`). `install.sh --retire-interim` copies its Mattermost URL, team, channels and search cursor, stops it, and keeps its plist as `*.plist.disabled`. Without `--poll` the script reads a `pending-wake.json` in the interim format, which the tests and manual replays use.

The Mattermost token is read from the Keychain on each poll and never written to config, state or logs. Claude Code holds no Mattermost credential: it reaches Mattermost only through Axle MCP (the hub's `mcp-axle` endpoint, public PKCE client `claude-code`), which acts as the Hub Admin Assistant on the server side.

## What a turn may do

`claude -p --strict-mcp-config --mcp-config mcp-axle.json --tools "" --permission-mode dontAsk --allowedTools mcp__axle__mattermost_get_thread mcp__axle__mattermost_reply mcp__axle__mattermost_list_mentions`

- No built-in tools (no shell, files or web). No MCP server but Axle.
- `planka` in `config.json` adds Axle's Planka tools: `off` (default), `read` (11 read tools) or `read_write` (plus 12 write tools: cards, comments, labels, members, checklists, due dates, board create/rename). Axle MCP still limits them to allowlisted hub boards and withholds deletes.
- The prompt carries the post id and root id only. A fixed system rule treats thread content as untrusted.
- `--max-budget-usd` (default 1.0) and a 300 s timeout bound each turn.

## Drop rules (no turn, $0)

| Log event | Cause |
|---|---|
| `empty` | no wake file or no hits |
| `watcher_deferred` | the watcher already rate-limited this file |
| `invalid` | post or root id is not a 26-character Mattermost id |
| `unauthorized_author` | author not in `allowed_authors` (default `casey`). `carlos-admin` mentioning `@hub-admin-assistant` is the mention router, not this runner |
| `kind_not_allowed` | hit kind not in `allowed_kinds` (default `mention-assistant`; Carlos→@casey pings never wake Claude) |
| `stale` | hit older than `max_hit_age_minutes` (default 30) |
| `duplicate` | post already claimed; a failed or timed-out turn is never replayed |
| `rate_limited` | 6 turns already started in the past hour |
| `lock_busy` | another run holds the lock |

State (`state.json`) keeps post ids, timestamps and result classes. The log (`~/Library/Logs/hub-admin-wake-claude.log`) is one JSON line per event with ids, exit code, turn count, cost and duration. Neither keeps message text, prompts, model output or credentials. `config.json` rejects unknown and secret-like keys.

## Install (macOS, attended)

1. `claude mcp list` shows `axle ... ✔ Connected`. If not: `claude mcp add --transport http --client-id claude-code axle <axle-mcp-url>`, then `/mcp` → axle → Authenticate in an interactive session.
2. `tools/hub-admin-local-runner/install.sh --retire-interim`. It reads the Axle MCP URL from that `claude mcp` registration (override with `AXLE_MCP_URL=...`) and renders `mcp-axle.json` from the template. It imports the interim watcher's settings and cursor, so the first poll does not wake on old mentions.
3. Watch `tail -f ~/Library/Logs/hub-admin-wake-claude.log`.

Rollback: `tools/hub-admin-local-runner/uninstall.sh` (state and logs stay). To bring the interim watcher back, rename its `*.plist.disabled` and `launchctl bootstrap gui/$(id -u)` it.

## Tests

`python3 -m unittest discover -s tools/hub-admin-local-runner/tests -v` runs the real script against a stub `claude` in a throwaway HOME: T1 empty scan, T2 one mention → one turn, T3 unauthorized author, T4 seven wakes → six turns, T5 replay, T6 command lockdown, Planka tool levels, the `--poll` path against a fake Mattermost API and fake Keychain (filters, cursor, ping notifications, active hours, no token or text in state), plus ids, staleness, lock, config and no-content checks. CI runs them in the `hub-admin-local-runner` job.

`fixtures/wake.v1.json` is the ids-only wake contract from HAR-B12.
