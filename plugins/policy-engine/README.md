# policy-engine

Enterprise meta-harness policy-as-code plugin for OpenClaw gateways.

## Hooks

Registered at priority **80** via `register(pluginApi)`:

| Hook | Behavior |
|---|---|
| `message_received` | Records inbound user message arrival per `sessionKey` so the next `before_agent_run` distinguishes a genuine new user turn from a retry (without clearing an active hold immediately). |
| `before_agent_run` | Binds per-turn read budget tracking keyed by `sessionKey`, pins the turn's role, carries budget counts and holds across retries/failovers/continuations, and resets only on a genuine new user turn or distinct `inter_session` delivery. |
| `before_tool_call` | Enforces card-first `sessions_spawn` checks, held-turn read budget locks, optional specialist redirect hints, stacked declarative policies, and per-turn read budget admission (fail-closed on errors and on `ASK` verdicts before returning `requireApproval`). |
| `after_tool_call` | Releases only the repeat key (`pageKey` / `discoveryKey`) when a paginated read or discovery call fails so a charged retry is permitted; never refunds consumed slots or clears a hold. |
| `agent_end` | Frees clean, non-held turns immediately; carries held or errored/aborted runs on the session so retries cannot reset the budget or clear the hold. |
| `gateway_stop` | Clears all active turn-read-budget state and tracking maps. |

Because `before_agent_run` and `message_received` are conversation-bearing hooks on non-bundled plugins, OpenClaw requires `plugins.entries.policy-engine.hooks.allowConversationAccess: true` when `turnReadBudget` is enabled. `charts/axle-spoke` sets this automatically only when `policy.turnReadBudget.enabled` is true or `policy.adminPolicies` includes a `turn_read_budget` entry.

## Builtins

| Type | Behavior |
|---|---|
| `approve_gate` | Returns `ASK` (or `DENY` when `mode: "deny"`) for listed tools. Tool lists union across tiers. |
| `tool_cap` | Per-session call cap. `max_calls` min-merges across tiers. |
| `cost_budget` | Phase 1 shape validation only; `max_cost_usd` min-merges across tiers. |
| `turn_read_budget` | Per-turn remote read and discovery budget backed by `dist/turn-read-budget.js`. Folded parent-to-child (`admin` -> `agent` -> `session`): limits min-merge (new child roles cap at parent `defaultLimits`, or fail closed when parent omits it), `remoteReadTools` / `sideEffectTools` union, and permissive lists (`localTools`, `codeModeTools`, `discoveryTools`) only intersect (child cannot add tools). |

## Per-turn read budget (`turnReadBudget`)

Default **off**. When enabled via plugin config (`turnReadBudget.enabled: true`) or by adding a `{ "type": "turn_read_budget", ... }` entry to `adminPolicies`, the engine enforces a single shared budget per turn across nested tools, retries, and additional Code Mode / Tool Search invocations.

- **No invented defaults:** enabling via `turnReadBudget.enabled: true` requires `defaultLimits` in both `openclaw.plugin.json` and `charts/axle-spoke/values.schema.json` (plus chart render validation). If an enforcer is constructed without valid limits for a role and without `defaultLimits`, every tool category (including writes, messages, and handoffs) fails closed with `invalid_limits`.
- **Gateway hook identity:** keyed primarily by `sessionKey` (matching OpenClaw's hook contract where `before_tool_call` omits `runId` and may omit `agentId`). `sessionId` is mapped to `sessionKey` when seen together on `before_agent_run`.
- **Role pinning & session kinds:** the role is resolved once and pinned for the life of the turn so nested calls presenting a different `agentId` cannot widen limits. Role lookup checks explicit `role` (programmatic callers), then configured session-kind keys derived from `sessionKey` (`cron:<jobId>`, `<agentId>:cron:<jobId>`, `<agentId>:cron`, `cron`, `<agentId>:heartbeat`, `heartbeat`, `<agentId>:subagent`, `subagent`), then `agentId`. OpenClaw hooks have no dynamic per-turn review-escalation field; use a dedicated agent/cron role or programmatic `runTurn({ role })` for wider authorized reviews.
- **Retries vs genuine new turns:** `before_agent_run` with a new `runId` carries the existing ledger and any hold on retries, failovers, continuations, empty events, or unclosed held turns. Only a new inbound `message_received`, a distinct host-set `inter_session` `inputProvenance.runId`, a distinct `messageId` (after `agent_end` or on a non-held turn), or a `trigger: "user"` / `external_user` run with a distinct prompt digest resets the turn. Raw prompts are hashed with SHA-256 and never stored or logged.
- **ASK verdicts charged fail-closed:** `approve_gate` `ASK` results are admitted against the turn budget before returning `requireApproval`; exhaustion blocks instead of prompting. Denying/timing out approval releases only the repeat key while keeping the budget slot charged.
- **Admit before send & paginated retries:** slots are consumed before remote requests are issued, so failed requests count and retries consume another slot. When a paginated read or discovery call fails (`after_tool_call` with error or thrown `remoteFn` in `guardCall`), its repeat key is released so a charged retry is allowed instead of holding the turn as `repeated_page` / `repeated_discovery`. Request arguments, results, and payload fields are never stored in counters, snapshots, decisions, or logs.
- **Explicit partial-coverage hold:** exhaustion (`read_budget_exhausted`, `discovery_budget_exhausted`) or repetition of a succeeded page/query (`repeated_page`, `repeated_discovery`) puts the turn on hold, returns `partialCoverage: true`, `hold: true`, counts, limits, and `actions: { handoff: false, message: false, write: false }`, and blocks subsequent remote reads, Code Mode / Tool Search invocations (`dispatch_action`, `code_execution`, `code_mode`), handoffs, messages, and writes until a genuine new turn begins or `endTurn(turnId)` runs. Local reads remain allowed without consuming budget.
- **Metered shell/spawn tools & known limits:** `exec`, `bash`, `process`, `sessions_spawn`, `delegate_to_specialist`, and `sessions_send` consume a `remote_read` slot even before any hold. Known limits: (1) a single shell call counts as one metered tool call, not individual syscalls or outbound fetches inside the shell process (`axle-spoke` denies `exec` and `process` by default); (2) spawned child sessions run with their own per-turn budget; (3) `before_tool_call` coverage of nested `ToolSearchRuntime` calls depends on the Gateway firing plugin hooks for inner tool dispatches (verified in `test/turn-read-budget-enforcement.test.js` with `tool_call:<parent>:...` IDs, not live against an unpatched external runtime).
- **Bounded retention:** turn metadata, retry aliases, in-flight repeat keys, and session aliases are pruned by TTL (default 30 min) and entry cap (default 512 turns).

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
