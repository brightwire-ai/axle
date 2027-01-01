# policy-engine

Enterprise meta-harness policy-as-code plugin for OpenClaw gateways.

## Hooks

Registered at priority **80** via `register(pluginApi)`:

| Hook | Behavior |
|---|---|
| `message_received` | Records inbound message arrival per `sessionKey` (or a `sessionId` alias). The bundled gateway payload is event `{ from, content, senderId?, messageId?, sessionKey? }` and context `{ channelId, sessionKey?, senderId?, messageId?, conversationId? }`; `sessionKey` may be absent on both. After `agent_end`, a later inbound message starts a genuine new turn, including another participant in a shared channel or a queued message. Messages without any session identifier stay unbound and only bind when `before_agent_run` reliably matches them (conversation affinity plus `messageId` or prompt content), never releasing a different session's hold. Messages that arrive while a turn is active do not by themselves make the next retry a new turn. |
| `before_agent_run` | Binds per-turn read budget tracking keyed by `sessionKey`, pins the turn's role, carries budget counts and holds across same-`runId` automatic retries, failovers, and continuations, starts independent `heartbeat`/`cron`/`event` runs in their own lane after `agent_end` without clearing a held user turn, and resets on a genuine new requesting turn (including a distinct non-retry `runId` after a cleanly ended turn with no hold or error). |
| `before_tool_call` | Enforces card-first `sessions_spawn` checks, held-turn read budget locks, optional specialist redirect hints, stacked declarative policies, and per-turn read budget admission (fail-closed on errors and on `ASK` verdicts before returning `requireApproval`). Existing policies (`tool_cap`, `decideSpecialistRedirect`) keep `sessionId` precedence over `sessionKey` so behavior is unchanged when `turnReadBudget` is disabled. |
| `after_tool_call` | Releases only the repeat key (`pageKey` / `discoveryKey`) when a paginated read or discovery call fails so a charged retry is permitted; never refunds consumed slots or clears a hold. |
| `agent_end` | Marks the turn ended and carries it in its lane across automatic per-attempt retries (including `success: true` on the same `runId`) until a genuine new turn, TTL/cap pruning, `gateway_stop`, or explicit `endTurn()` / `runTurn()` cleans it up. Records the first post-hold end timestamp once (`firstHoldEndedAt`) without refreshing `lastActivityAt` on a held turn. |
| `gateway_stop` | Clears all active turn-read-budget state and tracking maps. |

Because `before_agent_run` and `message_received` are conversation-bearing hooks on non-bundled plugins, OpenClaw requires `plugins.entries.policy-engine.hooks.allowConversationAccess: true` when `turnReadBudget` is enabled. `charts/axle-spoke` sets this automatically only when `policy.turnReadBudget.enabled` is true or `policy.adminPolicies` includes a `turn_read_budget` entry.

## Builtins

| Type | Behavior |
|---|---|
| `approve_gate` | Returns `ASK` (or `DENY` when `mode: "deny"`) for listed tools. Tool lists union across tiers. |
| `tool_cap` | Per-session call cap. `max_calls` min-merges across tiers. |
| `cost_budget` | Phase 1 shape validation only; `max_cost_usd` min-merges across tiers. |
| `turn_read_budget` | Per-turn remote read and discovery budget backed by `dist/turn-read-budget.js`. Folded parent-to-child (`admin` -> `agent` -> `session`): limits min-merge (new child roles cap at parent `defaultLimits`, or fail closed when parent omits it), `remoteReadTools` union, and permissive lists (`localTools`, `codeModeTools`, `discoveryTools`) only intersect (child cannot add tools). `sideEffectTools` may mark local or already-side-effect tools, but cannot reclassify a remote read, discovery call, or metered shell/spawn tool, so a child cannot loosen metering by adding `sideEffectTools`. |

## Per-turn read budget (`turnReadBudget`)

Default **off**. When enabled via plugin config (`turnReadBudget.enabled: true`) or by adding a `{ "type": "turn_read_budget", ... }` entry to `adminPolicies`, the engine enforces a single shared budget per turn across nested tools, retries, and additional Code Mode / Tool Search invocations.

- **No invented defaults:** enabling via `turnReadBudget.enabled: true` requires `defaultLimits` in both `openclaw.plugin.json` and `charts/axle-spoke/values.schema.json` (plus chart render validation). If an enforcer is constructed without valid limits for a role and without `defaultLimits`, every tool category (including writes, messages, and handoffs) fails closed with `invalid_limits`.
- **Gateway hook identity & existing-policy precedence:** turn read budgets are keyed primarily by `sessionKey` (matching OpenClaw's hook contract where `before_tool_call` omits `runId` and may omit `agentId`). `sessionId` is mapped to `sessionKey` when seen together on `before_agent_run`. Existing policies (`tool_cap`, `decideSpecialistRedirect`) retain `sessionId` precedence over `sessionKey` so `/new` session resets behave identically when `turnReadBudget` is disabled or enabled.
- **Role pinning & session kinds:** the role is resolved once and pinned for the life of the turn so nested calls presenting a different `agentId` cannot widen limits. Role lookup checks explicit `role` (programmatic callers), then configured session-kind keys derived from `sessionKey` (`cron:<jobId>`, `<agentId>:cron:<jobId>`, `<agentId>:cron`, `cron`, `<agentId>:heartbeat`, `heartbeat`, `<agentId>:subagent`, `subagent`), then `agentId`. OpenClaw hooks have no dynamic per-turn review-escalation field; use a dedicated agent/cron role or programmatic `runTurn({ role })` for wider authorized reviews.
- **Retries vs genuine new turns:** `before_agent_run` and `agent_end` fire per attempt, and automatic retries reuse the same `runId` after `agent_end({ success: true })`. `agent_end` therefore carries the turn in its lane rather than freeing it immediately; a same-`runId` retry always continues the same ledger and hold. A distinct non-retry `runId` after a cleanly ended turn (no hold and no error) starts a fresh budget even without inbound `message_received`, covering `sessions_send` deliveries and gateway `agent` RPC turns. A new `runId` carries the ledger and hold on explicit retry/failover/continuation triggers, on active (un-ended) turns, and on held or errored turns (including `trigger: "user"` with a distinct prompt and `inter_session` deliveries). After `agent_end`, independent `heartbeat`, `cron`, and `event` runs (excluding `inter_session`) get their own fresh budget in the scheduled lane without clearing or refreshing a held user turn for retries. A genuine new requesting user turn is also an inbound `message_received` after `agent_end` (including a same-text resend, a later participant in a shared channel, or a message queued while the previous run was active), a same-sender inbound message on an unclosed turn, a distinct `messageId` after `agent_end` when `message_received` omitted `sessionKey`, or a non-retry run on a fixed cron/heartbeat session key after `agent_end`. An inbound message with no session identifier stays unbound until `before_agent_run` reliably matches it by conversation affinity and `messageId` or prompt content; it never releases another session's hold. Per-run cron keys (`agent:<id>:cron:<job>:run:<runId>`) isolate each scheduled invocation. Live held runs never expire by TTL before `agent_end`; once a held turn ends, denied calls on a held turn, retries, and repeated heartbeats do not refresh its hold TTL, so the hold expires `turnTtlMs` (default 30 min) after its first `agent_end`. Raw prompts are hashed with SHA-256 and never stored or logged.
- **ASK verdicts charged fail-closed:** `approve_gate` `ASK` results are admitted against the turn budget before returning `requireApproval`; exhaustion blocks instead of prompting. Denying/timing out approval releases only the repeat key while keeping the budget slot charged.
- **Admit before send & paginated retries:** slots are consumed before remote requests are issued, so failed requests count and retries consume another slot. When a paginated read or discovery call fails (`after_tool_call` with error or thrown `remoteFn` in `guardCall`), its repeat key is released so a charged retry is allowed instead of holding the turn as `repeated_page` / `repeated_discovery`. Request arguments, results, and payload fields are never stored in counters, snapshots, decisions, or logs.
- **Explicit partial-coverage hold:** exhaustion (`read_budget_exhausted`, `discovery_budget_exhausted`) or repetition of a succeeded page/query (`repeated_page`, `repeated_discovery`) puts the turn on hold, returns `partialCoverage: true`, `hold: true`, counts, limits, and `actions: { handoff: false, message: false, write: false }`, and blocks subsequent remote reads, Code Mode / Tool Search invocations (`exec` with host `toolKind: "code_mode_exec"`, unprefixed `wait`, `dispatch_action`, `code_mode`), handoffs, messages, and writes until a genuine new turn begins, the hold expires, or `endTurn(turnId)` runs. `tool_describe` is metered as discovery; `code_execution` (xAI remote Python) is metered as a remote read; plain shell `exec` (without host `toolKind: "code_mode_exec"`) remains a metered side effect. Local reads remain allowed without consuming budget.
- **Metered shell/spawn tools & known limits:** `exec`, `bash`, `process`, `sessions_spawn`, `delegate_to_specialist`, and `sessions_send` consume a `remote_read` slot even before any hold. Known limits: (1) a single shell call counts as one metered tool call, not individual syscalls or outbound fetches inside the shell process (`axle-spoke` denies `exec` and `process` by default); (2) spawned child sessions run with their own per-turn budget; (3) `before_tool_call` coverage of nested `ToolSearchRuntime` calls depends on the Gateway firing plugin hooks for inner tool dispatches (verified in `test/turn-read-budget-enforcement.test.js` with `tool_call:<parent>:...` IDs, not live against an unpatched external runtime).
- **Bounded retention:** turn metadata, retry aliases, in-flight repeat keys, and session aliases are pruned by TTL (default 30 min; live held turns stay pinned until `agent_end`, and ended holds expire `turnTtlMs` after their first `agent_end`) and entry cap (default 512 turns). At the entry cap, pruning prefers evicting ended clean turns first, then ended errored non-held turns, live non-held turns, ended held turns, and live held turns last while still enforcing the bounded cap.

### Configuration example

```json
{
  "enabled": true,
  "adminPolicies": [],
  "turnReadBudget": {
    "enabled": true,
    "defaultLimits": { "maxReads": 40, "maxDiscovery": 15 },
    "limitsByRole": {
      "main": { "maxReads": 40, "maxDiscovery": 15 },
      "engineering": { "maxReads": 120, "maxDiscovery": 30 },
      "cron:maintenance-inventory": { "maxReads": 25, "maxDiscovery": 10 }
    }
  }
}
```

In `charts/axle-spoke`, configure the same structure under `policy.turnReadBudget` (default `enabled: false`).

### Programmatic runtime turn-guard API

Exposed on `api.runtime.policyEngine` and module exports for programmatic/test callers (not called by the Gateway directly, which enforces via the 6 lifecycle hooks above):

- `runTurn({ turnId, sessionKey, sessionId, role, signal }, fn)` — wraps turn execution with guaranteed `endTurn(turnId)` cleanup in `finally` across success, sync/async errors, and `AbortSignal` cancellation. Provides `turn.invoke()`, `turn.codeMode()`, `turn.admit()`, `turn.snapshot()`, and `turn.isHeld()`.
- `guardTurnRead(callSpec, context, remoteFn)` — admits synchronously before sending, refuses before calling `remoteFn` when denied or aborted, and releases only the repeat key if `remoteFn` throws.
- `admitTurnRead(callSpec, context)` — synchronous admission decision.
- `getTurnReadBudgetSnapshot(turnId)` — returns `{ counts, limits }` only (no payload data).
- `endTurn(turnId)` — drops all state and holds for the turn.

## Tests

```bash
node --test plugins/policy-engine/test/*.test.js
```
