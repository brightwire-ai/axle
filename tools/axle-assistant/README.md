# axle-assistant

Generic poller for an Axle mention responder that pulls work instead of receiving a webhook. Grok Bot stays on the webhook. Claude Code, Codex, Cursor, and Google Antigravity CLI (`agy`) use this process and differ by the `harness` command.

Tool names come from the MCP edge `GET /me`. The poller passes that set through. It does not contain an allow list. Write and merge tools are included when the server includes them. Merge class stays on the control API.

Setup: [Claude Code](guides/claude-code.md), [Cursor](guides/cursor.md), [Codex](guides/codex.md), [Antigravity](guides/antigravity.md), [Grok Bot](guides/grok-bot.md). Failover decisions: `docs/guides/mention-responder-escalation.md`. Current Pipe, poller, and CLI adapter settings are inventoried in [`docs/design/assistant-cli-profiles.md`](../../docs/design/assistant-cli-profiles.md). `cli_profiles.py` resolves a requested per-CLI profile against that inventory and reports effective values and unsupported settings. It is not wired into launch, so defaults stay unchanged.

```sh
python3 -m unittest discover -s tools/axle-assistant/tests
python3 tools/axle-assistant/axle_assistant.py --config config.json once
```

`once` is a single wait. `run` loops until SIGTERM. An empty wait does not start the harness. Config keys `allowedTools`, `allowed_tools`, and `tools` are refused.

## Bootstrap

`bootstrap.py` writes a hub admin assistant workspace for one hub and runs the first check:

```sh
python3 tools/axle-assistant/bootstrap.py --hub-mcp https://mcp.<zone> --responder claude-code \
  --harness claude-code --dir ~/hub-admin-<slug> [--hub-slug <slug>] [--assistant-principal <email>] \
  [--platform launchd|systemd|none] [--skip-check] [--force]
```

| Written | From |
|---|---|
| `CLAUDE.md`, `AGENTS.md`, `.cursor/rules/hub-admin.mdc` | `templates/ASSISTANT.md.tmpl` (one text), `templates/cursor-rules.mdc.tmpl` |
| `.mcp.json` (server `axle`), `.cursor/mcp.json`, `.agents/mcp_config.json` (when `antigravity` is configured) | `templates/mcp.json.tmpl`, the hub MCP URL |
| `config.json` | poller config: `mcpBase`, `responder`, `tokenCommand` (the client-credentials helper against Keychain or Secret Service item `axle-responder-<harness>.<slug>`), the harness command for `claude-code`, `cursor`, `codex`, or `antigravity` |
| `launchd/axle.assistant.<slug>.plist` or `systemd/axle-assistant-<slug>.service` | `launchd/` and `systemd/` templates, absolute paths |
| `workspace.json`, `jobs/` | the inputs (for `--check-only`), the scratch folder |

No token or secret is written. The first check runs `tokenCommand` and calls `GET /me`: role `hub-admin` and `operator_identity`, `docs_list`, `docs_read` in `allowedTools`. The checks that need a signed-in MCP session (`operator_identity` principal, `docs_list` repo `platform` path `docs/skills/hub-admin`, `operator_policy` hub slug) are printed as next steps; `--check-only --identity-json <f> --policy-json <f>` checks their saved output, and fails when `operator_identity` names a principal other than `identity.assistant_principal` (HK-D7). Install runbook: `docs/runbooks/hub-admin-kit-install.md`.

## Routine runs

When the hub scheduler is live ([ADR-015](../../docs/adr/ADR-015-hub-admin-routines-on-the-server.md)), `/mentions/wait` also returns routine runs. The row carries `kind: routine`, `routine`, `runId`, `slot`, and `caps`, and no text. The poller exports `AXLE_WORK_KIND`, `AXLE_ROUTINE`, `AXLE_RUN_ID`, `AXLE_SLOT`, `AXLE_CAP_USD_PER_RUN`, `AXLE_CAP_USD_PER_DAY` and `AXLE_CAP_MINUTES`. It swaps the value after `--append-system-prompt-file` for `prompts/routine.md` (config `routinePrompt`, `null` to keep the mention prompt). It passes `caps.usd_per_run` to the harness with `budgetFlag` (default `--max-budget-usd` for `claude`, none otherwise). A harness with no budget flag refuses a capped routine (`cap_unsupported`) and releases the row to the next responder. The harness timeout is 900 seconds, or the routine's `minutes` cap plus one minute when that is longer.

## Chat turns

The poller asks for `mention`, `routine`, `event`, and `turn` on every wait.
A turn exports `AXLE_WORK_KIND=turn`, `AXLE_TURN_ID`, `AXLE_DOOR`, and
`AXLE_MENTION_POST_ID` (the claim key), along with `AXLE_RULE` and `AXLE_RESPONDER`.
`AXLE_QUEUE_RESPONDER` carries the same queue claim name as `AXLE_RESPONDER`.
`AXLE_HARNESS` names the harness entry that runs, which differs from the claim name after a failover.
No turn text, earlier messages, or file names go in the environment or command line.
Read the mention-reply skill's **Chat turn** section at run time: claim with
`mention_queue_ack`, read with `assistant_turn_get`, do the work, and answer once
with `assistant_reply`. The terminal reply handles the row. Do not use
`mattermost_reply` for a turn.

While any harness runs, a helper thread sends a heartbeat and renews its claim.
Config `heartbeatSeconds` sets the interval (default 30 seconds, range 1 to 60).
A refused renew is logged and the harness keeps running; it may not have claimed yet.
When a heartbeat fails, the helper runs `tokenCommand` again and uses the new token
from the next interval; a refused renew alone does not.
The harness run timeout stays the same. Unknown kinds are released without a launch.

## Multi-subscription failover and auth status

A config can replace single-harness `harness` with an ordered `harnesses` failover list (see `config.failover.example.json` or `bootstrap.py --harnesses cursor-agent,codex,claude-code`). Single-harness `config.json` files remain 100% backwards-compatible.

Each entry in `harnesses` has a unique slug `name` and a `harness` (or `command`) argv list, with optional per-harness `allowedToolsFlag`, `toolPrefix`, `budgetFlag`, `routinePrompt`, `cooldownSeconds` (default `2700`, 45 minutes), `quotaExitCodes` (default `[75]`), `quotaPatterns`, `provider`, `authCheck`, `authCheckCommand`, `authLoginCommand`, and `maxConcurrent` (per-harness slot cap, defaulting to top-level `maxPerHarness`). Tool allow-list keys (`allowedTools`, `allowed_tools`, `tools`) and smuggled `--allowedTools` / `mcp__*` arguments are refused in every entry.

- **Poller concurrency (`maxConcurrent` / `maxPerHarness`):** Set `maxConcurrent` (integer `1..16`, default `1`) and `maxPerHarness` (integer `1..16`, default `1`) in `config.json`. With default `maxConcurrent: 1`, the poller keeps exact sequential one-row-at-a-time behavior. With `maxConcurrent > 1` and multiple ready harnesses, the poller runs independent worker slots concurrently: while harness A is busy on turn 1, a queued turn from another conversation is claimed within one wait interval and dispatched immediately to an idle ready harness B. Non-busy harnesses are preferred first while honoring per-harness slot caps and quota cooldowns. Two turns in the same conversation never run concurrently (enforced both server-side and locally in the poller). When `maxConcurrent > 1`, heartbeats safely include `busySlots`, `maxConcurrent`, and per-harness `busySlots` (with no prompts, outputs, or tokens), and `SIGTERM`/`SIGINT` drains worker slots and terminates any remaining child process groups cleanly without orphaned subprocesses.
- **Auto-harness prompt inheritance (`autoHarnesses: true`):** When `autoHarnesses: true` is combined with a configured single `harness` pointing at a custom local prompt or MCP config, auto-built fallback entries inherit that prompt (and custom `--mcp-config` or workspace `mcp-axle.json` when `.mcp.json` is absent) so failover matches primary behavior.

- **Quota detection and local cooldown:** When a harness exits with exit code `75` (or any non-zero exit with deterministic HTTP 429 / rate-limit / quota output), the poller places that harness into a local cooldown (`cooldownSeconds`, persisted in `stateFile` with slugs and UTC timestamps only — zero message text or tokens) and immediately runs the next ready harness in `harnesses` on the same claimed row without releasing the claim.
- **All harnesses exhausted:** When every configured harness is in cooldown, the poller releases any active claim cleanly and reports `POST /mentions/heartbeat` with `status: "quota"` (and skips `/mentions/wait` while all harnesses remain in cooldown). Once a cooldown expires, the harness automatically returns to `ready`.
- **Per-harness heartbeat metadata:** Multi-harness heartbeats include backwards-compatible optional `activeHarness` and `harnesses` fields reporting each harness's `status` (`ready`, `quota-cooldown` with `cooldownUntil`, or `auth-missing`) and `authFlow` (`device-code` or `interactive`) without ever sending OAuth tokens.
- **Launch identity:** Immediately before each harness process starts, the poller prints one `harness_launch` event with `postId`, `responder` (the queue claim name), `harness` (the entry that runs, or the executable basename for a single `harness`), `provider` (a known provider kind or `custom`), `attempt` (0-based failover attempt), and `harnessVersion`. The version is the first line of `<executable> --version` for a known provider, read with a 3-second timeout in a minimal environment and cached per executable path and modification time; any failure reports `null` and the launch continues. `harness_exit` carries the same `responder` and `harnessVersion`, so a launch and its exit correlate by `postId`. Neither event holds prompt text, output, environment, or credentials.
- **CLI auth helpers:**

```sh
python3 tools/axle-assistant/axle_assistant.py --config config.json auth-status
python3 tools/axle-assistant/axle_assistant.py --config config.json auth-login --harness codex
python3 tools/axle-assistant/axle_assistant.py --config config.json auth-login --harness cursor-agent
```

`auth-status` checks each configured harness's CLI sign-in state and local cooldown without printing tokens. `auth-login --harness <name>` runs device-code OAuth where supported (`codex`, `xai`) with token-redacted output, or prints the exact one-line interactive re-auth command (`cursor-agent login`, `claude auth login`) for browser-only CLIs.

## Restricted row-scoped sessions

When the hub opts the responder's OIDC client into `mcpAxle.assistantClients`, enable per-row restricted session minting in `config.json` (or pass `--restricted-session required` to `bootstrap.py`):

- `restrictedSession`: `"off"` (default, legacy behavior), `"auto"` (mint via `POST /work/<rowId>/session` and fall back only on `403`/`404`/`503`), or `"required"` (fail closed and release the claim if a row-scoped JWT cannot be minted).
- `cleanEnv`: defaults to `true` whenever `restrictedSession` is `"auto"` or `"required"`. Strips ambient cloud/GitHub/Kubernetes credentials (`GITHUB_TOKEN`, `GH_TOKEN`, `KUBECONFIG`, `AZURE_*`, `ARM_*`, `AWS_*`, `GOOGLE_APPLICATION_CREDENTIALS`, `AXLE_MENTION_TEXT`) and cross-provider model API keys, keeping only baseline OS/TLS variables, active-provider model auth, and optional `envAllowlist` / `harnessPath` entries.
- Per-run MCP isolation: the poller calls `GET /me` with the minted row-scoped JWT, materializes a private (`0700`/`0600`) per-run MCP configuration (`--strict-mcp-config --mcp-config` for Claude Code, isolated `CODEX_HOME` with `bearer_token_env_var = "AXLE_RUN_TOKEN"` for Codex, isolated `.cursor/mcp.json` workspace for Cursor CLI), never places the token on `argv`, and deletes the temporary run directory as soon as the harness exits.

