# Gateway restart authority

Who may restart a gateway, and the idle rule that gates it. Seats are the roles in [Fleet Operations Guide section 2](../operations/fleet-operations-guide.md) and [identity and roles](../architecture/identity-and-roles.md).

A directive goes to the spoke sidecar, never to the agent ([ADR-003](../adr/ADR-003-hub-spoke-contract.md)). Spoke agents hold no infrastructure permission and cannot restart a gateway ([ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-002](../adr/ADR-002-spoke-permission-model.md)). A fleet roll is a pull request that Argo reconciles, merged by a human ([ADR-005](../adr/ADR-005-repo-layout-and-gitops.md), [ADR-006](../adr/ADR-006-operating-model.md)). Break-glass stays a human grant on that person's own identity ([ADR-006](../adr/ADR-006-operating-model.md) (5)).

## Restart classes

| Class | What it is | Turns in flight |
|---|---|---|
| Soft reload | Directive `reload-config`. The gateway watches its config (`gateway.reload.mode=hybrid`) and applies the mounted base. The sidecar re-hashes and records the result. `params.force=true` is not this class: it calls `restart` and runs the idle gate | Kept, when the gateway accepts the reload |
| Hard restart | Directive `restart`. Default `sidecar.restart.mode` is `signal`: SIGUSR2 to an OpenClaw 2026.10.35 gateway process, which drains and restarts (`shareProcessNamespace` is required). An observed 2026.9.5 gateway still receives SIGUSR1. An unknown or unsupported observed version refuses the signal restart. `pod-delete` deletes the pod and the Deployment recreates it | Lost when the process is signaled or the pod is replaced |
| Fleet roll | A pack, chart, or image pin in a fleet pull request. Argo sync replaces the pod | Lost when the pod is replaced. The quiet-window rule below applies |

Prefer a soft reload when the change is config the gateway already watches. A pin is a fleet roll because the image, the chart, or the environment changed. Batch pins for one spoke into one pull request so the pod restarts once.

## Who may request what

`directives:restart` is on the `reliability` role and on the `admin` role (`services/control-api/src/scopes.js`). The human `hub-admin` scope set has no `directives:*`. That role may send `run-diagnostic` and the model-auth directives (`HUMAN_DIRECTIVE_TYPES` in `services/control-api/src/app.js`). A restart posted by a hub-admin human is refused.

| Who | Axle role | Soft reload | Hard restart | Fleet roll |
|---|---|---|---|---|
| Reliability seat | `reliability` (`directives:restart`, `directives:diagnostic`) | Yes | Yes. Idle-gated. Set `params.requireIdle: true` | Opens a pull request. Does not merge it |
| Admin seat | `admin` (includes `directives:restart`) | Yes | Yes. Same idle gate and the same `requireIdle: true` | Opens a pull request. Does not merge it |
| Deployment seat | `deployment` (`directives:diagnostic` only) | `reload-config` only | No | Opens the pin pull request |
| Support seat | `support` (`directives:diagnostic` only) | `reload-config` only | No | No |
| Human hub admin | `hub-admin` (group `hub-admins`) | No restart directive. `run-diagnostic` is allowed | No restart directive | Merges the pin. A hand delete of a pod is break-glass on that person's identity |
| Spoke admin (person) | `spoke-admins` on `client-<slug>` (`secrets:write-value` for that tenant) | No | No | No |
| Spoke agent | No infrastructure role | No | No | No |

A paused tenant rejects `restart` until `resume`. Cite the directive id when a restart was issued.

## The idle rule

Idle means the gateway RPC shows no active session run and no running or queued task. The sidecar polls `sessions.list` and `status` every 5 seconds, up to `params.idleWaitSeconds` (chart default `sidecar.restart.idleWaitSeconds` 600, allowed range 0–3600). The result records `idleGate.source: sessions.list` when that probe succeeds ([`services/sidecar/README.md`](../../services/sidecar/README.md)).

When the gateway is busy, the directive waits. With `params.requireIdle: true` the sidecar rejects the directive at the deadline and does not signal. That is the path the reliability and admin seats use: defer, and leave the turn running. A restart that omits `requireIdle` signals after the deadline even while a turn is active, and the result records `timedOut: true`. This runbook uses `requireIdle: true`.

A probe error is not idle. When the RPC fails, the gate records `rpcError` and returns `source: health-only`. Health that is merely up does not show whether a turn is in flight. Treat `health-only` or `rpcError` as not idle: do not start a fleet roll on that result, and do not record the restart as a clean idle restart. A human decides. The operator rule is fail-closed on the probe.

The chart default `sidecar.restart.mode` is `signal`. `pod-delete` is the fallback and adds `pods` delete on the sidecar Role. Neither mode skips the idle gate.

## Before a fleet roll

A pin that restarts a spoke gateway waits for three things ([guide section 6](../operations/fleet-operations-guide.md), [spoke-diagnostics](../skills/hub-admin/spoke-diagnostics/SKILL.md) under "Before a pin"):

1. The gateway is idle. The merger runs `tools/gateway-quiet.sh <slug|hub> --wait` and merges when it exits 0.
2. The window is quiet for that tenant. Prefer off-hours when the change is not urgent. A turn can arrive during the minutes a rollout takes.
3. Pins for the same spoke are batched. An open pin for that spoke, or one that landed in the last hour, takes this change on the same pull request so the gateway restarts once.

The hub-admin recipe for the log check lives in that skill. This page is the authority table.
