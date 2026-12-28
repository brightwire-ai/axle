# Cursor pull harness

Cursor is a queue responder. `axle-assistant` long-polls the MCP edge and starts `cursor-agent -p` only when work is waiting for that responder. An empty wait does not start Cursor.

## Install with the bootstrap

From a checkout of this repository, on the machine that runs Cursor:

```bash
python3 tools/axle-assistant/bootstrap.py --hub-mcp https://mcp.<zone> \
  --responder cursor --harness cursor --dir ~/hub-admin-<slug>
```

On a legacy hub that still sets `identity.assistant_principal`, also pass `--assistant-principal <assistant account>`.

It writes the workspace (`AGENTS.md`, `.cursor/rules/hub-admin.mdc`, `.cursor/mcp.json`, `.cursor/cli.json`, `.mcp.json`, `config.json`, the launchd or systemd unit, `jobs/`) and runs the first check. Steps, first-check output, and rollback: `docs/runbooks/hub-admin-kit-install.md`.

The fleet must list the responder `cursor` in the `hub-admin-assistant` rule and the realm bootstrap must have created the client `axle-responder-cursor`. The client secret goes into the Keychain item `axle-responder-cursor.<slug>` (account `client-secret`) the same way as in the [Claude Code guide](claude-code.md#token), with `cursor` in place of `claude-code`.

## Sign in

On **service-client hubs** (the default HK-D7/HK-D8 model), the poller authenticates to Axle MCP with the `axle-responder-cursor` client-credentials secret loaded above, never a person's own account; `identity.assistant_principal` is deprecated and may be omitted from `operator_policy`. Interactive MCP OAuth sign-in is only needed for attended sessions or legacy hubs.

Open the workspace folder in Cursor (or run `cursor-agent` in it) and sign in to the MCP server `axle` from `.cursor/mcp.json` (on a legacy hub that still uses a dedicated assistant account, sign in as `identity.assistant_principal`, never a person's own account). Cursor's pre-registered client id on the hub realm is `cursor`; a Cursor build that registers itself also works (`docs/runbooks/axle-mcp-oauth.md`).

## Poller harness command

```json
"harness": ["cursor-agent", "-p", "--output-format", "text", "--workspace", "<workspace>",
            "--trust", "--approve-mcps", "<prompt>"],
"allowedToolsFlag": null
```

`allowedToolsFlag` is `null`: Cursor has no per-run tool flag, and the MCP edge already serves only the tools of the signed-in role. The poller still calls `GET /me` before each launch and does not start Cursor when it fails. The prompt tells the agent to read the kit's `prompt.md` and to read the `AXLE_*` work ids with `printenv`; `.cursor/cli.json` allows that one shell command and nothing else. There is no message text in the environment.

## What Cursor reads first

`AGENTS.md` and `.cursor/rules/hub-admin.mdc` (always applied) say which hub this folder is for, then: `docs_read`, repo `platform`, path `docs/skills/hub-admin/README.md`, then `operator_policy`.

The Cursor command line has not yet been run against a live hub queue. Run `axle_assistant.py --config config.json once` with a test mention before enabling the unit.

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
