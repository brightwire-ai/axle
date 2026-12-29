# Google Antigravity CLI pull harness

Google Antigravity CLI (`agy`) is a queue responder. `axle-assistant` long-polls the MCP edge and starts `agy -p` only when work is waiting for that responder. An empty wait does not start `agy`.

## Subscription vs. API key licensing

- **Single-admin hubs (Google AI Pro / Ultra / Individual subscription):** Invoking the unmodified `agy` CLI with subscription OAuth (`agy acp --login`, or Hub Pulse `/models#hub-assistant`) is permitted for a single operator's personal workflows. Do **not** share or pool an individual Antigravity subscription across multiple hub admins (Google Antigravity Additional Terms §6(c)), and never wire Antigravity subscription tokens into an OpenClaw Gateway (`hub` or spoke pods).
- **Multi-admin hubs:** Configure `agy` in API-key mode (`{"modelProvider": "gemini", "disableAutoUpdate": true}` in `~/.gemini/antigravity-cli/settings.json`) and supply `GEMINI_API_KEY` via a systemd drop-in or secret environment file, or use an approved Antigravity Enterprise / Cloud Code Assist license.

## Install with the bootstrap

From a checkout of this repository, on the machine that runs `agy`:

```bash
python3 tools/axle-assistant/bootstrap.py --hub-mcp https://mcp.<zone> \
  --responder antigravity --harness antigravity --dir ~/hub-admin-<slug> \
  --assistant-principal <assistant account>
```

It writes the workspace (`AGENTS.md`, `.agents/mcp_config.json`, `config.json`, the launchd or systemd unit, `jobs/`) and runs the first check. For multi-provider failover, pass `--harnesses cursor-agent,antigravity,codex`.

On a dedicated Linux host running `axle-assistant.service` as `axle-runtime`, install `agy` on `PATH` (for example under `/usr/local/bin/agy`) and export `AGY_CLI_DISABLE_AUTO_UPDATE=true` in the service environment. `bootstrap.py --harness antigravity` writes `.agents/mcp_config.json` with the MCP `serverUrl` for interactive OAuth sign-in. In restricted sessions (`--restricted-session auto` or `required`), `tools/axle-assistant/restricted_session.py` handles per-run Bearer token forwarding natively by writing an isolated temporary `.agents/mcp_config.json` with the minted session token's `Authorization` header (and exporting `AXLE_RUN_TOKEN`) and deleting it when `agy` exits. Ambient client-credentials Bearer token injection outside restricted sessions is not configured by `bootstrap.py` and requires external MCP wiring (not part of this repository).

## Sign in

- **Subscription OAuth (single-admin hub):** Use Hub Pulse `/models#hub-assistant` (Sign in -> Google Antigravity, code-paste flow against `accounts.google.com`) or run `sudo -u axle-runtime -H agy acp --login` on the VM.
- **API-key mode (multi-admin hub):** Set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and supply `GEMINI_API_KEY`.

## Poller harness command

```json
"harness": [
  "agy",
  "--dangerously-skip-permissions",
  "--add-dir",
  "<workspace>",
  "--output-format",
  "text",
  "--print-timeout",
  "14m",
  "-p",
  "<prompt>"
],
"allowedToolsFlag": null,
"budgetFlag": null
```

`-p <prompt>` must remain the final argument pair (`agy -p` does not read stdin). When Hub Pulse sets a default model for `antigravity`, `axle-assistant` injects `--model <id>` immediately after `agy` (before `-p`). `allowedToolsFlag` and `budgetFlag` are `null`: the MCP edge already enforces the signed-in role's tools, and capped routines fail closed (`cap_unsupported`) to a harness that supports `--max-budget-usd`.

## What Antigravity reads first

`agy` automatically loads `AGENTS.md` from the `--add-dir` workspace and `~/.gemini/AGENTS.md`, then reads `docs_read`, repo `platform`, path `docs/skills/hub-admin/README.md`, and `operator_policy`.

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
