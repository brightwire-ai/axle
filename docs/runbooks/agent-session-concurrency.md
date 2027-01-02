# Per-agent session concurrency

Bounds concurrent sessions per agent on a shared gateway with isolated FIFO queueing, bounded wait times, bounded queue depth, and idempotent slot release on completion, error, cancellation, or timeout.

Defaults remain `0` (unlimited) so existing deployments are unchanged until a fleet opts in.

## Upstream controls checked first (OpenClaw 2026.10.35)

| Upstream control | Scope | Why it does not solve per-agent session bounds |
| --- | --- | --- |
| `agents.defaults.maxConcurrent` | Global `main` lane across all agents combined | One agent can saturate the shared pool and starve others; `subagent:*`, `nested:*`, and `cron-nested` use separate lanes |
| `agents.defaults.subagents.maxConcurrent` | Child runs per spawning controller session | Does not bound target agents or combine with inbound turns |
| `session:<key>` lane | Single session | Serializes turns within one session (concurrency 1), not parallel sessions of the same agent |
| `command-queue` capacity groups | Non-ineligible custom lanes | Explicitly rejects `main`, `subagent`, `nested`, `session:*`, `nested:*`, and `subagent:*` |
| `beginSessionWorkAdmission` | Lifecycle/deletion/drain fence | No concurrency limit or wait queue |
| `installSessionPlacementAdmissionProvider` | Worker placement hook inside `enqueueGlobal` | Owned by worker placement startup; blocking inside `enqueueGlobal` would hold global lane slots and starve other agents |
| `OpenClawSchema` | Strict Zod config schema | Rejects unknown keys; had no `sessionConcurrency` field before this patch |

The gateway image patch `services/gateway-image/patches/agent-session-concurrency/` registers `agents.defaults.sessionConcurrency` and `agents.entries.<id>.sessionConcurrency` in the strict schema and enforces the per-agent queue ahead of global lane acquisition in `embedded-agent-*.mjs`.

## Configuration

Configure under `gateway.agents.sessionConcurrency` in your spoke or hub fleet values file:

```yaml
gateway:
  agents:
    sessionConcurrency:
      default: 0          # 0 = unlimited (default); e.g. 1 when enabled
      overrides: {}       # per-agent id -> cap, e.g. { main: 2, reviewer: 0 }
      maxWaitMs: 60000    # bounded FIFO queue wait in milliseconds
      maxQueuePerAgent: 100  # maximum queued sessions per agent (0 = reject immediately)
```

| Field | Default | Meaning |
| --- | --- | --- |
| `default` | `0` | Default max concurrent sessions per agent. `0` means unlimited. |
| `overrides` | `{}` | Per-agent caps keyed by agent id (`^[a-z][a-z0-9-]{0,63}$`). An explicit `0` overrides a positive `default` back to unlimited for that agent. |
| `maxWaitMs` | `60000` | Maximum milliseconds a queued turn waits for capacity before failing with `AGENT_SESSION_ADMISSION_TIMEOUT`. |
| `maxQueuePerAgent` | `100` | Maximum queued turns allowed per agent before new excess turns fail immediately with `AGENT_SESSION_ADMISSION_QUEUE_FULL`. |

When `default` is `0` and no override is greater than `0`, the chart omits `agents.defaults.sessionConcurrency` completely so the rendered `openclaw.json` is byte-identical to an unconfigured gateway.

> Enabling or changing a live concurrency limit is a separate fleet decision. Example starting shape when opting in: `default: 1`, `overrides: { main: 2 }`.

The runtime also accepts a non-negative integer shorthand directly on `agents.defaults.sessionConcurrency` and per-agent `agents.entries.<id>.sessionConcurrency` (explicit base `overrides` take precedence over entry values).

## Runtime behavior

- **Per-agent isolation:** excess turns for one agent wait in that agent's own FIFO queue before acquiring a global lane slot, so unrelated agents continue to make progress.
- **Idempotent release:** active and queued tickets are released on completion, synchronous/asynchronous error, `AbortSignal` cancellation, wait timeout, and suspend/resume boundaries.
- **Re-entrancy safe:** same-session and `:active-memory:` nested helper runs on the same async stack pass through without self-deadlocking.
- **Dynamic config reload:** raising a cap or setting `default: 0` on hybrid config reload immediately drains matching queued waiters.
- **Fail-closed malformed values:** invalid values are recorded in `invalid` and are not applied. A bad default stays `0` (unlimited). A bad override or per-entry cap is dropped so the default applies. Chart schema validation rejects invalid values before rendering.

## Verification and observability

- **Gateway logs:**
  - `agent-session-concurrency: queued agent=<id> position=<n> maxWaitMs=<ms>`
  - `agent-session-concurrency: timeout agent=<id> maxWaitMs=<ms>`
  - `agent-session-concurrency: rejected agent=<id> reason=<reason> maxQueue=<n>`
- **Sidecar `run-diagnostic`:** reports normalized `sessionConcurrency` state (`default`, `overrides`, `maxWaitMs`, `maxQueuePerAgent`, `invalid`, `active`).
- **Local tests:**
  - `node --test services/gateway-image/patches/agent-session-concurrency/concurrency.test.mjs` (fetches pinned `openclaw@2026.10.35` when `OPENCLAW_DIST` is unset)
  - `OPENCLAW_DIST=<openclaw>/dist node --test services/gateway-image/patches/agent-session-concurrency/concurrency.test.mjs`
  - `bash charts/axle-spoke/tests/test_session_concurrency.sh`
  - `cd services/sidecar && npm test`

## Rollback

1. **Primary rollback (fleet config):** set `gateway.agents.sessionConcurrency.default: 0` and `overrides: {}` (or revert the fleet values change). The chart omits the key from `openclaw.json`, and hybrid config reload drains any queued waiters immediately.
2. **Emergency break-glass (no config rewrite):** set `AXLE_SESSION_CONCURRENCY_DISABLED=1` via `gateway.extraEnv` to bypass enforcement regardless of configured caps.
