# Assistant CLI profiles: settings inventory

| Field | Value |
|---|---|
| Status | Inventory of settings the Hub Admin Assistant path supports today. A design note, not a runtime change and not a chart default change |
| Related issue | Refs #129 |
| Scope | Open WebUI Pipe, polling worker, and the Codex, Claude Code, Antigravity, and Cursor CLI adapters |
| Non-goals | Changing live deployment values, wiring reasoning-effort flags, raising parallel-agent defaults, or exposing a chart key in this inventory |

This page records what each layer owns today. Responder selection is a separate concern from delegated coding.

Words used below. A **door** is a place a hub admin starts an assistant turn (`assistantQueue.doors`). A **responder** is the queue claimant that answers that turn. A **CLI adapter** is the argv and poller flags the bootstrap writes for one harness. **Delegated coding** is a later repository change sent to the hub runner, or to a fallback harness when that runner cannot take the job.

## 1. Layers

| Layer | Owns | Does not own |
|---|---|---|
| Fleet `assistantQueue.doors.<door>.responders` | Which responders may claim a turn, in priority order | CLI flags, reasoning effort, native resume |
| Control API assistant queue | Turn create, claim, progress, reply, queue and turn timeouts | Which model a CLI starts |
| Open WebUI Pipe | Chat envelope, wait budget, bounded auto-continue, status text shown in the chat | Which CLI runs, model id, reasoning effort |
| Chart `hub.pipes.*` on `module-open-webui` | Reconciled Pipe valves listed in section 2 | `auto_continue_max_turns` (no chart key today) |
| Polling worker `tools/axle-assistant` | Harness launch, concurrency, routine caps, optional `--model` injection, opt-in Codex resume | Responder priority on the door |
| CLI adapter (bootstrap argv) | Per-CLI process flags for one mention or turn | Parallel workers inside one CLI process |
| Hub runner and `policy.delegation.routes` | Delegated coding after the assistant decides a repository change is needed | Which responder answers the Open WebUI turn |

## 2. Open WebUI Pipe

Source: `modules/open-webui/functions/hub_admin_assistant.py` and the packaged copy `modules/open-webui/chart/files/hub_admin_assistant.py`. The two files stay byte-identical.

The Pipe posts a turn to the Control API and polls for the stored reply. It does not start a CLI. Status events show the claiming responder and progress text. They do not show model, reasoning effort, parallel-agent count, or resume mode.

| Setting | Default | Ceiling / notes | Chart key today |
|---|---|---|---|
| `control_api_url` | in-cluster Control API URL | | `hub.pipes.controlApiUrl` (empty uses the in-cluster default) |
| `door` | `openwebui` | | `hub.pipes.door` |
| `sign_in_url` | `/oauth/oidc/login` | | `hub.pipes.signInUrl` |
| `max_queue_seconds` | 900 | opt-in max 1800 | `hub.pipes.maxQueueSeconds` |
| `max_turn_seconds` | 900 | opt-in max 3600 | `hub.pipes.maxTurnSeconds` |
| `wait_buffer_seconds` | 60 | max 600 | `hub.pipes.waitBufferSeconds` |
| `poll_interval_seconds` | 2.0 | | `hub.pipes.pollIntervalSeconds` |
| `request_timeout_seconds` | 30.0 | | none (Pipe valve only) |
| `max_text_chars` | 8000 | | none (Pipe valve only) |
| `max_conversation_messages` | 20 | | none (Pipe valve only) |
| `max_conversation_chars` | 32000 | | none (Pipe valve only) |
| `auto_continue_max_turns` | **0** (off) | clamp 0..5 | **none** |

`hub.pipes.enabled` defaults to `false`. Enabling it writes Pipe source and the chart-owned valves on sync. Reconciliation (`desired_valves` in `reconcile_pipes.py`) sets the chart-owned valves above. It does not set `auto_continue_max_turns`, so a reconciled Pipe keeps the valve default of 0 unless an operator edits the valve by hand.

When `auto_continue_max_turns` is greater than 0 and a reply ends with `<!-- axle:continue -->`, the Pipe starts another turn with a fixed continuation prompt, up to that many extra hops. Continuation is a fresh Control API turn. It is not a native CLI session resume. The mention-reply skill tells the harness to omit the marker when waiting on approval or background work.

Progress: the Pipe reads `progress`, `progressUpdates`, and `sessionNotices` from the poll payload and emits Open WebUI status lines. Parallel worker findings are not reconciled by the Pipe; one claimed responder writes one terminal reply.

## 3. Polling worker

Source: `tools/axle-assistant/axle_assistant.py`, `bootstrap.py`, `model_auth_worker.py`, `codex_sessions.py`.

The poller long-polls the mention queue and starts the configured harness only when a row is waiting. An empty wait starts nothing. Defaults below are the process defaults, not a live fleet pin.

| Setting | Default | Range / notes | Owner |
|---|---|---|---|
| `timeoutSeconds` | 25 | 0..60, wait HTTP timeout | poller config |
| `heartbeatSeconds` | 30 | 1..60 | poller config |
| `maxConcurrent` | **1** | 1..16 | poller config |
| `maxPerHarness` | **1** | 1..16 | poller config |
| harness run timeout | 900 s | turn `maxTurnSeconds` up to 3600; a routine `minutes` cap can raise it | poller, from the queue row |
| `budgetFlag` | `--max-budget-usd` for `claude`, else none | routine `usd_per_run` | poller / harness entry |
| `turnsFlag` | unset unless configured | routine `caps.turns` | poller / harness entry |
| `modelAuth` | true | reads Hub Pulse default models | poller config |
| `defaultModel` | unset until model-auth applies one | injected as `--model <id>` when valid and absent | model-auth worker |
| `codexResumableSessions.enabled` | **false** | Codex `kind: turn` only | poller config |
| `restrictedSession` | `off` | `auto` or `required` when opted in | poller config |
| `autoHarnesses` / `harnesses` | single `harness` | ordered failover list | poller config |

Concurrency is poller slots across queue rows, not parallel agents inside one CLI. Two turns in the same conversation never run together. Default `maxConcurrent: 1` keeps one-row-at-a-time behavior.

Model injection: `inject_model_flag` adds `--model <id>` when model-auth supplies a valid id and argv does not already contain `--model`. For `codex exec`, the flag is inserted after `exec`. No adapter receives a reasoning-effort flag from the poller.

Routine caps: Claude Code can take `--max-budget-usd`. A harness with no budget flag refuses a capped routine (`cap_unsupported`) unless `turnsFlag` and a minutes cap are both present. Antigravity bootstrap sets `budgetFlag: null`.

## 4. CLI adapters

Bootstrap (`bootstrap.py --harness`) writes the argv below. Guides: `tools/axle-assistant/guides/`. None of these commands pass a reasoning-effort flag. Native parallel-agent flags are not passed. Session persistence is off on the default argv.

### 4.1 Codex (`codex exec`)

| Capability | Today |
|---|---|
| Default argv | `codex exec --skip-git-repo-check --ephemeral --cd <workspace> --sandbox read-only -c mcp_servers.axle.url=... <prompt>` |
| Model | Optional `--model` from model-auth; otherwise the CLI default |
| Reasoning effort | Not wired |
| Parallel agents | Not wired. Poller `maxConcurrent` is the only concurrency cap |
| Resume | Default `--ephemeral` plus bounded chat replay (20 messages / 32000 characters / 8000 per message from the Pipe). Opt-in `codexResumableSessions.enabled` drops `--ephemeral`, adds `--json`, and may `resume <thread_id>` for a verified `(door, operator, chat, session)` binding |
| Budget flag | none by default; kit install may set `turnsFlag: --max-turns` |
| Session persistence on default path | off (`--ephemeral`) |

Native resume, when opted in, continues the same Codex thread. A missing, expired, or failed resume starts a fresh thread and surfaces a session notice. That is distinct from a Pipe auto-continue hop, which is a new queue turn with a checkpoint prompt.

### 4.2 Claude Code (`claude -p`)

| Capability | Today |
|---|---|
| Default argv | `claude -p --strict-mcp-config --mcp-config <path> --tools "" --permission-mode dontAsk --no-session-persistence --append-system-prompt-file <prompt>` |
| Model | Optional `--model` from model-auth; otherwise the CLI default |
| Reasoning effort | Not wired |
| Parallel agents | Not wired |
| Resume | `--no-session-persistence`. No Claude session store in the poller |
| Budget flag | `--max-budget-usd` |
| Tool flag | `--allowedTools` with the server list |

### 4.3 Cursor (`cursor-agent -p`)

| Capability | Today |
|---|---|
| Default argv | `cursor-agent -p --output-format text --workspace <workspace> --trust --approve-mcps <prompt>` |
| Model | Optional `--model` from model-auth; otherwise the CLI default |
| Reasoning effort | Not wired |
| Parallel agents | Not wired |
| Resume | No native session store in the poller. Each launch is a new process; conversation continuity is the bounded chat replay on the turn |
| Budget flag | none by default; kit install may set `turnsFlag: --max-turns` |

### 4.4 Antigravity (`agy`)

| Capability | Today |
|---|---|
| Default argv | `agy --dangerously-skip-permissions --add-dir <workspace> --output-format text --print-timeout 14m -p <prompt>` (`-p` must stay last) |
| Model | Optional `--model` injected immediately after `agy` |
| Reasoning effort | Not wired |
| Parallel agents | Not wired |
| Resume | No native session store in the poller |
| Budget flag | `null`. Capped routines fail closed to a harness that supports a budget flag |

## 5. Responder selection versus delegated coding

These are different decisions.

**Responder selection** chooses who answers a mention or an Open WebUI turn. The door or mention-router rule lists responders in priority order. The first successful `mention_queue_ack` wins. A pull responder is a CLI adapter started by the poller. A webhook responder is a separate process. Failover among configured harnesses on one workstation (`harnesses` / `autoHarnesses`) is local to that poller after it has already claimed, or when quota cooldown skips a harness. The Pipe reports the claiming `responder` name in status text. It does not choose the CLI.

**Delegated coding** starts after the answering assistant decides a repository change is needed. The hub runner is first (`runners_create` on a card). A CLI harness, private worker, or cloud agent is a fallback only when that runner cannot take the job. Routing rows live in the hub policy file under `policy.delegation.routes`. That table picks a coding harness and model for the fallback launch. It does not pick the Open WebUI responder, and it does not set Pipe valves.

A profile that sets reasoning effort or resume on the mention-responder CLI would still leave delegated coding on the runner path. Mixing the two would hide which layer spent the tokens.

## 6. Resume: native session versus checkpoint

| Path | When it applies | What is preserved | Default |
|---|---|---|---|
| Codex native resume | `codexResumableSessions.enabled` is true, the row is `kind: turn`, and the harness is Codex | Codex thread id and isolated workspace bound to the verified session | off |
| Pipe auto-continue | `auto_continue_max_turns` > 0 and the reply ends with `<!-- axle:continue -->` | A new turn whose prompt asks the harness to continue from the last checkpoint; bounded conversation replay | off (`0`) |
| Manual continue | The operator replies `continue` after a timeout message that includes last progress | Same as a new turn with conversation history | always available as a user action |
| Claude / Cursor / Antigravity native resume | Not implemented in the poller | Each launch is a new process | n/a |

A deadline that stops the harness leaves the last progress on the turn. Native resume applies only on the opt-in Codex path. Every other adapter, and Codex with the default `--ephemeral` flag, starts a fresh process and relies on checkpoint text plus bounded replay. Continuation must stop when the work is done, when the harness is waiting on approval, or when background work is still pending (omit the continue marker).

## 7. What is not visible today

- Requested versus effective model, reasoning effort, parallel agents, and resume mode are not shown in the Pipe reply or status line.
- Reasoning effort is not wired for any of the four CLI adapters.
- Parallel agents inside one CLI are not configured. Poller concurrency defaults to 1.
- `auto_continue_max_turns` has no chart key, so GitOps reconciliation cannot set it.
- High reasoning and parallel work are not defaults.

## 8. Smallest safe follow-up this inventory supports

A data-driven profile resolver can name the four adapters, accept requested `model`, `reasoning_effort`, `parallel_agents`, and `resume`, clamp parallel agents to poller concurrency limits, and report unsupported settings without changing launch argv, Pipe valves, or chart values. Wiring that resolver into the poller or the Pipe, adding a chart key for continuation, defaulting reasoning to high, and checkpoint resume across a two-step task remain later slices.

The unwired resolver is `tools/axle-assistant/cli_profiles.py`. `resolve_profile` returns requested values, effective values, unsupported fields, clamped fields, and the flags that would map today. `applied` stays false. Defaults match section 4: no model override, reasoning effort unset, one parallel agent, resume off.
