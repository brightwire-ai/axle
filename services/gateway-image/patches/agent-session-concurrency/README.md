# agent-session-concurrency

Enforces per-agent concurrent session limits with isolated FIFO queues, bounded waits, bounded queue depth, and idempotent release on completion, error, cancellation, or timeout.

## Upstream audit (OpenClaw 2026.10.35)

Before adding this patch, existing upstream admission controls were checked in `openclaw@2026.10.35`:

- `agents.defaults.maxConcurrent` (`dist/agent-limits-*.mjs` -> `dist/hook-client-ip-config-*.mjs`) caps only the global `main` lane across all agents combined; one agent can starve others, and `subagent:*`, `nested:*`, and `cron-nested` use separate lanes.
- `agents.defaults.subagents.maxConcurrent` caps child runs per spawning controller session (`subagent:<owner>`), not per target agent and not combined with inbound turns.
- `session:<key>` lanes serialize turns on a single session (concurrency 1), not parallel sessions of the same agent.
- `command-queue` capacity groups (`dist/command-queue-*.mjs`) explicitly reject `main`, `subagent`, `nested`, `session:*`, `nested:*`, and `subagent:*`.
- `beginSessionWorkAdmission` (`dist/session-lifecycle-admission-*.mjs`) is a lifecycle/deletion/drain fence with no concurrency limit or wait queue.
- `installSessionPlacementAdmissionProvider` (`dist/session-placement-admission-*.mjs`) is owned by `dist/server-worker-placement-startup-*.mjs` and runs *inside* `enqueueGlobal`; blocking there would hold global `main` lane slots and starve other agents.
- `OpenClawSchema` (`AgentDefaultsSchema` and `AgentEntryBaseSchema`) uses `.strict()` and has no `sessionConcurrency` key.

## What this patch changes

1. **`zod-schema-*.mjs`** (`AgentDefaultsSchema`): registers `sessionConcurrency` accepting either a non-negative integer shorthand or `{ default?, overrides?, maxWaitMs?, maxQueuePerAgent? }`.
2. **`zod-schema.core-*.mjs`** (`AgentEntryBaseSchema`): registers optional per-agent `sessionConcurrency` (non-negative integer).
3. **`embedded-agent-*.mjs`** (`createEmbeddedRunLaneController`): wraps global-lane `enqueue(...)` inside `axleWithAgentSessionAdmission(...)` so excess turns wait in a per-agent FIFO queue *before* acquiring global lane slots, keeping other agents responsive.
4. Installs:
   - `dist/axle-session-admission-queue.mjs` (pure queue state machine matching `services/sidecar/src/session-admission-queue.js`)
   - `dist/axle-agent-session-concurrency.mjs` (runtime async controller, timers, `AbortSignal`, re-entrancy protection, dynamic config drain, and peak tracking)

## Configuration and rollback

Defaults remain `0` (unlimited) in `charts/axle-spoke/values.yaml` so rendered `openclaw.json` is unchanged until a fleet opts in.

- **Rollback (primary):** set `gateway.agents.sessionConcurrency.default: 0` and `overrides: {}` (or revert the fleet values change). Setting a cap back to `0` immediately drains queued waiters on hybrid config reload.
- **Emergency break-glass:** set `AXLE_SESSION_CONCURRENCY_DISABLED=1` via `gateway.extraEnv`.

See `docs/runbooks/agent-session-concurrency.md` for full configuration, observability, and rollback instructions.
