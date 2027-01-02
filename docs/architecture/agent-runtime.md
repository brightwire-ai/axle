# Agent runtime

A tenant's agents run in one pod. The OpenClaw gateway is the runtime: personas, tools, channels, and model calls. The sidecar is the platform's agent in that namespace: it polls the hub and calls the gateway on loopback. Packs say who the seats are. The fleet pin says which pack image this pod unpacked.

```mermaid
flowchart LR
  pack["Signed pack image"] --> init["unpack, verify, compose"]
  init --> gw["Gateway container"]
  init --> side["Sidecar container"]
  api["Control API"] --> side
  side --> gw
  gw --> models["LiteLLM or a subscription"]
```

Source: `charts/axle-spoke/templates/deployment-gateway.yaml`, `services/gateway-image`, `services/sidecar`.

## The gateway

The process is `openclaw gateway` from `services/gateway-image`. The base config is mounted read-only at `/axle/base` (`OPENCLAW_CONFIG_READONLY=1`). Persona edits live in an overlay on the state disk. The gateway process cannot write that overlay. The sidecar writes it for the platform.

The gateway container has no Kubernetes token and no cloud identity. Channel plugins for Mattermost and Microsoft Teams are baked into the image. Accounts and bindings stay in the overlay. Mattermost is mention-only: `requireMention` defaults to true, and a bot mentioned at the start of a thread does not answer later posts unless they mention it again. Source: `charts/axle-spoke/README.md`.

`tools.exec` is off unless the profile opts into a sandboxed allowlist. Unsandboxed exec fails the render. The deny list keeps `openclaw` and `gateway`, so a persona cannot restart itself. Restart belongs to the sidecar.

## The sidecar

`services/sidecar` runs as the second container. It is the only in-namespace component that talks to the Control API for the platform. Its service account can read and patch ConfigMap `axle-directives` in its own namespace, and nothing else of consequence. The API token is mounted only in this container.

Loops, from `services/sidecar/README.md`:

| Loop | What it does |
|---|---|
| Directives | About every 10 seconds, run the one directive in annotation `axle.dev/directive`, once, and post the result |
| Model sign-in | A second lane for `model-auth-login`, `model-auth-logout`, and `model-auth-refresh`, so a sign-in does not block a restart |
| MCP token | Refresh the tenant JWT the governed gateway expects |
| Telemetry | Hash the base, the policy, and the pack. Report drift against the boot baseline and the hub's expected hashes |
| Model chain | Lead planning seats with a healthy subscription. See [Models and LiteLLM](models-and-litellm.md) |
| Backup | A scheduled archive of overlay, workspace, memory, and tenant skills to the tenant bucket |

The serial directive manifest (`services/sidecar/src/directives.js`) is:

`restart`, `reload-config`, `run-diagnostic`, `rotate-tokens`, `pause`, `resume`, `apply-overlay-patch`, `run-turn`, `archive-personas`, `chat-turn`, `hub-notice`.

Anything else is rejected and never executed. `rotate-tokens` is on the list and the handler rejects it in v1. `pause` makes the sidecar refuse a restart and report `paused` in telemetry. A gateway-level suspend is still a TODO in the sidecar README. `restart` sends SIGUSR1 after an idle check, and restarts anyway when the wait expires unless the directive set `requireIdle`.

`run-turn` is one bounded gateway `agent` call. Chat delivery is off and the message tool is disabled. Model `agent` leaves the seat chain in place. Any other model id is a pin. Card turns, sweep turns, and conversation turns all use this handler. `chat-turn` is the visible Mattermost path. `hub-notice` is one plain-text post as the spoke's own bot, used for announcements on Teams spokes that have no Hub Agent user.

## Packs

An agent pack is a signed OCI image. The spoke chart copies it in. `verify-pack` checks `pack.sig` over `pack.yaml`, then every file hash the manifest lists. A missing signature or a hash mismatch stops the pod before the gateway starts. Skills and plugins mount read-only.

`compose-config` seeds overlay files and persona markdown from the pack on first boot. A persona file that already exists is kept, so an agent's own edits survive. `pack.refreshPersonaFiles` names files the pack owns, such as `AGENTS.md`. Those are rewritten when the rendered text changes. With `pack.refreshPersonaPolicy`, every boot recopies `skills`, `tools`, `subagents`, and `model` onto pack seats. The pack names no tenant. Placeholders such as `HUB_OPERATOR` come from fleet `pack.placeholders`. Source: `charts/axle-spoke/templates/deployment-gateway.yaml`, `charts/axle-spoke/README.md`.

Public generic pack source lives in this repository under [`packs/`](../../packs/README.md): `spoke-base`, `hub`, `hub-customer`, and `departments/<name>`. Signed generic pack OCI package publication from the release workflow is still pending (#433; `tools/release/public-allowlist.txt` allowlists `packs/hub` and `packs/spoke-base`). Private tenant packs (`tenants/<slug>`) stay outside this public repository in the installation's own private pack repository and are composed from `spoke-base` at a chosen Axle revision (see [Azure hub install](../runbooks/azure-hub-install.md#64-tenant-packs)). A customer spoke runs a tenant pack composed from spoke-base. The canary soaks that composed pack, not a raw spoke-base pin ([ADR-007](../adr/ADR-007-demo-spoke-is-the-canary.md)).

## Personas

One gateway process holds the roster. [ADR-009](../adr/ADR-009-gateway-agent-shape.md) is the shape the hub was rebuilt to: `main` is the chief of staff, the only seat bound to chat by default, and the other seats are backplane. People reach a backplane seat by a card mention, by `sessions_send` from the chief of staff, or by `hub_conversation`. A second bot per specialist is not the default. Microsoft Teams admits one bot app per gateway.

Pack seats are still a pack persona plus a fleet pin. A spoke's main agent can also create a runtime specialist (its own seat, instructions, skills, data access, delegation and model tier) through the control API. That row lives in Postgres and the sidecar projects it on boot, so a reboot does not drop it. The plan and the guardrails are `docs/plan/runtime-specialists-plan.md`. A runtime specialist may also have one chat channel bound to it under the same bot, after the spoke admin approves (plan D10, Casey 2026-11-01); it still has no delegated Microsoft Graph identity. `tools.agentToAgent` stays off, and session visibility stays `self`, unless the fleet sets `gateway.agents.agentToAgent.enabled`. The fleet list is the floor. Boot unions active specialists into the overlay allow file. That allowlist never names another gateway.

Delegation, as ADR-009 names it:

```mermaid
flowchart LR
  main["Tier 0 chief of staff"] --> specialist["Tier 1 sessions_send"]
  main --> harness["Tier 2 card dispatch of a specialist harness"]
  main --> worker["Tier 3 card dispatch of a bare worker"]
```

Tier 1 is a persistent seat with its own memory. Tier 2 is a fresh context that still carries that specialist's instructions and tools. Tier 3 is a bare worker on the caller's id. Tier 2 and tier 3 work is dispatched from a card through the Control API runner routes (`POST /api/tenants/<slug>/runners` on a spoke, `POST /api/runners` on a hub agent). The gateway policy plugin refuses `sessions_spawn` with an inline task; only a channel-post spawn (`channelPost: true`, no task brief) stays allowed. For pack seats, `subagents.allowAgents` comes from the pack and `subagents.model` is stripped so a spawn of those seats uses `agents.defaults.subagents.model` (`litellm/default`). `engineering` is pinned to that alias. A runtime specialist is the exception: boot and the sidecar keep `subagents.model`, on the subscription chain or on the coding alias, whichever tier main chose. Spawn depth and children-per-agent are profile values. The judgment of which tier to use lives in the seat's instructions, not in a separate service.

Code changes go to coding runners, which are jobs on the hub, not a shell inside the spoke.

## Compaction

Long Mattermost and Teams threads compact without a person typing `/compact`. The chart sets the `litellm/Auto` window to 252,000 tokens. Compaction is due at 65 percent of that budget. Under the budget it runs after the turn. At or over the budget the turn waits for it. The poster does not see a context-size warning. The compaction model chain starts at `litellm/gemini-2.5-flash`, then `litellm/gemini-2.5-pro`, then `openai/gpt-5.6-sol`, then `litellm/default`.

The gateway image patches `compaction-reliability` and `preflight-compaction-fallback` implement the clamp, the quiet failure, and the hop when a profile is in auth cooldown. A chart change to the numbers rolls with the next pod. An image change waits for a digest pin. Procedure and rollout: `docs/runbooks/session-compaction.md`.

## Planned, not built

- `rotate-tokens` is rejected in sidecar v1.
- Gateway cooperative pause is a TODO. `pause` today is the sidecar's restart gate plus a telemetry flag.
- `subagents.cleanup: delete` is commented out in the spoke values. The chart does not render it until the OpenClaw build accepts the key.
- Ticket resume turns (`TICKET_RESOLVED`) are accepted by the directive validator and have no issuer in this repo. See [Control API](control-api.md).

## Read next

- [Models and LiteLLM](models-and-litellm.md)
- [Hub and spoke](hub-and-spoke.md)
- [Pack authoring](../runbooks/pack-authoring.md)
- [Sidecar README](../../services/sidecar/README.md)
- [Session compaction](../runbooks/session-compaction.md)
