# Glossary

A short map for a hub admin. Each entry is the word as the running platform uses it, with the file that owns the behavior. Deeper procedures live in the [operations guide](operations/fleet-operations-guide.md) and the [runbooks](runbooks/).

## How a spoke is assembled

Three published artifacts plus one fleet file become the pod that serves a tenant. The Helm chart is the recipe. The fleet file names the exact image digests and the signed agent pack. Argo CD renders the chart with that file and starts one gateway pod. Init containers in that pod unpack the pack, check its signature and file hashes, and seed persona files. The pod then runs two containers: the OpenClaw gateway and the sidecar.

```mermaid
flowchart LR
  chart["axle-spoke chart"] --> argo["Argo CD sync"]
  pins["Fleet values and pins"] --> argo
  argo --> pod["Gateway pod"]
  pod --> gw["Gateway container"]
  pod --> side["Sidecar container"]
```

## Hub and spoke

The **hub** is the one installation that governs every tenant. It runs the Control API, LiteLLM, Keycloak, the governed MCP gateway, and the hub agent team. Chart `axle-hub` (`charts/axle-hub`) is the control-plane glue for that installation: secret wiring, MCP servers, realm bootstrap. The hub agent team itself is chart `axle-spoke` with `hub.enabled`, in the `hub` namespace, fed by fleet `hub/agents-values.yaml`.

A **spoke** is one tenant. Argo renders `axle-spoke` once per `spokes/<slug>/` directory into namespace `spoke-<slug>`. That namespace holds one gateway pod, that tenant's state disk, and the pack that tenant runs. Spoke agents work on that tenant's data and tools. Hub agents propose fleet changes and talk to spokes through the Control API.

## Helm chart

A Helm chart is a packaged recipe. Given a values file, it renders the Kubernetes objects Argo applies: the pod, its service, the network rules, the config files.

| Chart | What it renders | Values come from |
|---|---|---|
| `axle-spoke` | One tenant, or the hub agent team in hub mode | `spokes/<slug>/` or `hub/agents-values.yaml` |
| `axle-hub` | Control-plane glue on the hub cluster | `hub/values.yaml` |

`axle-spoke` knows no tenant. Slug, hostname, profile, digests, and the pack pin are fleet values. The chart's base config is mounted read-only at `/axle/base`. Persona edits live in an overlay on the state disk. Source: `charts/axle-spoke/README.md`.

## Agent pack

An agent pack is a signed image of who the agents are and what they may do. Packs live in `your-org/packs-repo` (`spoke-base`, `hub`, `departments/<name>`, `tenants/<slug>`). The image carries `pack.yaml`, `pack.sig`, `skills/`, `plugins/`, and `defaults/`. The spoke chart copies that tree in, verifies it, and mounts skills and plugins read-only.

| Piece | Where it lives | What it decides |
|---|---|---|
| Persona | `defaults/personas/<id>/` (`SOUL.md`, `AGENTS.md`, `IDENTITY.md`, `MEMORY.md`) | The seat's voice and instructions |
| Skills | `skills/<name>/SKILL.md` | Procedures that seat is allowed to follow |
| Tools | `defaults/agents.local.json5` `tools.allow` / `tools.deny` | Which tools that seat can call |
| Sub-agents | `subagents.allowAgents` on that seat | Which other seats this seat may spawn |
| Seat model | `model` on that seat | The model chain the gateway runs for the seat |

**Seat models**. The pack's `model` is the chain for that seat. A string sets the primary model. An object `{primary, fallbacks}` sets the primary and the fallback list. `pack.refreshPersonaPolicy: true` in the spoke values makes every boot copy `skills`, `tools`, `subagents`, and `model` from the pack onto each pack seat. A pack entry that omits `model` leaves the live model in place. Seats the pack does not declare are left as they are.

`pack.seatModelOverrides.<id>` in the same values file replaces the pack chain for that seat. The chart accepts the map only while `refreshPersonaPolicy` is true. The map cannot name `engineering`. After the copy, compose-config pins `engineering` to `gateway.models.coding` (`litellm/default`) and removes `subagents.model` on pack seats, so a spawn of those seats shares `agents.defaults.subagents.model`. A runtime specialist keeps `subagents.model` (`docs/plan/runtime-specialists-plan.md`).

A Control API persona edit can still change `model` between boots. The next pod start writes the pack chain back, or the override when that seat is named there. A durable model change for a pack seat is a pack release, or `seatModelOverrides` for one tenant. On a planning seat, the sidecar may still lead that chain with a signed-in subscription model (`xai/grok-4.7` when the xAI sign-in is healthy and the seat is under the tool cap, then `openai/gpt-5.6-sol` when ChatGPT is signed in). `sidecar.modelAuthChain.keepAsWritten` (default empty) names planning seats whose chain stays exactly as written; the list is passed to the sidecar only when it is non-empty. Coding seats stay on the LiteLLM alias. Source: `charts/axle-spoke/values.yaml` `pack.*`, `charts/axle-spoke/templates/deployment-gateway.yaml`.

## Sidecar

The sidecar is the second container in the gateway pod (`services/sidecar`). It is the platform's agent inside the tenant namespace: it polls the hub, and it calls the gateway on loopback.

The Control API writes one directive at a time onto ConfigMap `axle-directives`, annotation `axle.dev/directive`. The sidecar runs that directive once and posts the result back. A card turn is directive type `run-turn`. The sidecar calls the gateway's `agent` method for one bounded turn, session `agent:<seat>:card:<cardId>`, with chat delivery off. The same call serves a sweep turn and a fast-path turn. The sidecar also refreshes the tenant MCP token, reports health and pack hashes, takes backups, and runs model sign-in.

## Gateway

The gateway is the OpenClaw process in that pod (`services/gateway-image`, entry `openclaw gateway`). It is the agent runtime: personas, channels, tools, and model calls. `litellm/...` models go to the hub LiteLLM proxy. `xai/...` and `openai/...` models use the subscription sign-in on this gateway. The base config is read-only. The overlay is the tenant-writable layer, and the sidecar is who writes it for the platform.

## Control API

The Control API (`services/control-api`) is the hub service that records and applies platform actions: directives, requests, the project sweep, releases. A sweep in `act` mode, and the fast path, create a `run-turn` when a fresh card finding should wake a persona. The default model on that directive is the sentinel `agent`, which tells the sidecar to leave the model override off so the seat's own chain runs. An explicit pin such as `litellm/default` is sent through as the model for that turn. Spend for the turn is read back later by the correlation id `sweep:<slug>:<cardId>:<ms>`. The same sentinel is what a Hub Mattermost mention uses when a persona rule fires (`POST /api/hooks/mattermost`, session `agent:<persona>:mention:<threadId>`). That router is off until the fleet enables it.

```mermaid
flowchart LR
  api["Hub control-api"] --> note["axle-directives run-turn"]
  note --> side["Spoke sidecar"]
  side --> gw["Gateway agent RPC"]
  gw --> chain["Seat model chain"]
```

The seat model chain, when the directive says `agent`, is the one composed at boot and then led by a signed-in subscription: `xai/grok-4.7` when that sign-in is up, then `openai/gpt-5.6-sol` when that sign-in is up, then the seat's LiteLLM model from the pack or from `seatModelOverrides`.

## Fleet repo pins

`your-org-fleet` holds desired state and no application code. A pin is the exact artifact a spoke or the hub runs. Argo follows exact versions. A range or a floating tag is not a pin.

| Pin | Fleet file | What lands |
|---|---|---|
| Image digest | `spokes/<slug>/values.yaml` `images.gateway`, `images.sidecar`, `images.pulse` | The container images, each `name@sha256:…` |
| Pack digest | `spokes/<slug>/values.yaml` `pack.image` and `pack.version` | The signed pack that pod unpacks |
| Chart version | `versions.yaml` `axle.charts.axle-spoke`, `axle.charts.axle-hub` | The chart Argo renders for everyone |
| Canary chart | `spokes/tenant-a/values.yaml` `chartVersion` | One spoke soaking a newer chart |
| Hub image | `hub/values.yaml` image lines, for example `controlApi.image` | A hub service image |

`versions.yaml` `packs.<name>` records the pack version the fleet has adopted. The digest each spoke runs stays on that spoke's `pack.image`. New gateway, sidecar, and pulse digests land on the canary spoke first (`spokes/tenant-a/values.yaml` `images.*`), then move spoke by spoke. The admission policy rejects an image reference that is not `@sha256:` plus 64 hex characters. Rollback is a revert of the fleet pull request.

## Argo CD sync

Argo CD watches the fleet git repo. The `spokes` ApplicationSet creates one Application per `spokes/<slug>/values.yaml` and installs the pinned `axle-spoke` chart with those values. Sync means the cluster is made to match that git. `selfHeal` and `prune` are on, so a hand edit in the cluster is put back on the next sync. A merged pin pull request is what rolls a pod: Argo sees the new digest or chart version and starts the new pod. Synced and Healthy means the objects match git and their health checks pass.

```mermaid
flowchart LR
  merge["Axle PR merged to main"] --> images["Image build publishes a digest"]
  merge --> charts["Chart publish publishes a version"]
  images --> fleet["Fleet PR pins digest and chart version"]
  charts --> fleet
  fleet --> roll["Argo CD sync rolls the spoke"]
```

A merge that changes a service publishes that image from `.github/workflows/build-images.yml` (digest and cosign signature). A merge that changes a chart publishes that chart from `.github/workflows/publish-charts.yml` as `0.0.0-dev.<UTC timestamp>`. A docs-only merge publishes neither. Those publishes leave the fleet repo untouched. The fleet pull request is the step that makes a digest or a chart version live. A pack follows the same shape from `your-org/packs-repo`: merge, signed image, then a fleet pull request on `pack.image`.

## Read next

- [Architecture for hub admins](architecture/README.md), the longer map these entries point at
- [Fleet operations guide](operations/fleet-operations-guide.md), section 9, for canary then stable promotion
- [Chart publishing](runbooks/chart-publishing.md) for how a chart version is pushed and pinned
- [Pack authoring](runbooks/pack-authoring.md) for personas, skills, and the pack release
- [Sidecar](../services/sidecar/README.md) for the directive list
- [axle-spoke chart](../charts/axle-spoke/README.md) for what the recipe renders
