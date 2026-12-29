# policy-engine

Enterprise meta-harness policy-as-code plugin for OpenClaw gateways.

## Hooks

Registered at priority **80** via `register(pluginApi)`:

| Hook | Behavior |
|---|---|
| `before_agent_run` | Binds per-turn read budget tracking and clears any stale unclosed turn previously bound to the same session. |
| `before_tool_call` | Enforces card-first `sessions_spawn` checks, held-turn read budget locks, optional specialist redirect hints, stacked declarative policies, and per-turn read budget admission (fail-closed on errors). |
| `agent_end` | Unconditionally runs `endTurn()` cleanup across success, error, and cancellation paths. |
| `gateway_stop` | Clears all active turn-read-budget state. |

## Builtins

| Type | Behavior |
|---|---|
| `approve_gate` | Returns `ASK` (or `DENY` when `mode: "deny"`) for listed tools. Tool lists union across tiers. |
| `tool_cap` | Per-session call cap. `max_calls` min-merges across tiers. |
| `cost_budget` | Phase 1 shape validation only; `max_cost_usd` min-merges across tiers. |
| `turn_read_budget` | Per-turn remote read and discovery budget backed by `dist/turn-read-budget.js`. `limitsByRole` and `defaultLimits` min-merge across tiers so a child cannot loosen a parent limit. |

## Per-turn read budget (`turnReadBudget`)

Default **off**. When enabled via plugin config (`turnReadBudget.enabled: true`) or by adding a `{ "type": "turn_read_budget", ... }` entry to `adminPolicies`, the engine enforces a single shared budget per turn across nested tools, retries, and additional Code Mode invocations.

- **No invented defaults:** missing or invalid limits fail closed with `invalid_limits`.
- **Admit before send:** slots are consumed before remote requests are issued, so failed requests count and retries consume another slot.
- **Repeat detection without payload storage:** paginated reads and discovery calls are keyed with truncated SHA-256 digests of canonicalized params; unkeyed retries consume another slot. Request arguments, results, and payload fields are never stored in counters, snapshots, decisions, or logs.
- **Explicit partial-coverage hold:** exhaustion (`read_budget_exhausted`, `discovery_budget_exhausted`) or repetition (`repeated_page`, `repeated_discovery`) puts the turn on hold, returns `partialCoverage: true`, `hold: true`, counts, limits, and `actions: { handoff: false, message: false, write: false }`, and blocks subsequent remote reads, Code Mode invocations, handoffs, messages, and writes until `endTurn(turnId)`. Local reads remain allowed without consuming budget.

### Configuration example

```json
{
  "enabled": true,
  "adminPolicies": [],
  "turnReadBudget": {
    "enabled": true,
    "limitsByRole": {
      "maintenance-inventory": { "maxReads": 25, "maxDiscovery": 10 },
      "authorized-review": { "maxReads": 120, "maxDiscovery": 30 }
    }
  }
}
```

In `charts/axle-spoke`, configure the same structure under `policy.turnReadBudget` (default `enabled: false`). Larger authorized reviews can use a role with higher limits.

### Runtime turn-guard API

Exposed on `api.runtime.policyEngine` and module exports:

- `runTurn({ turnId, sessionId, role, signal }, fn)` — wraps turn execution with guaranteed `endTurn(turnId)` cleanup in `finally` across success, sync/async errors, and `AbortSignal` cancellation. Provides `turn.invoke()`, `turn.codeMode()`, `turn.admit()`, `turn.snapshot()`, and `turn.isHeld()`.
- `guardTurnRead(callSpec, context, remoteFn)` — admits synchronously before sending and refuses before calling `remoteFn` when denied or aborted.
- `admitTurnRead(callSpec, context)` — synchronous admission decision.
- `getTurnReadBudgetSnapshot(turnId)` — returns `{ counts, limits }` only (no payload data).
- `endTurn(turnId)` — drops all state and holds for the turn.

## Tests

```bash
node --test plugins/policy-engine/test/*.test.js
```
