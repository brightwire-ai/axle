# Architecture for hub admins

How the running platform fits together, for the person who operates a hub. Words for the pieces (chart, pack, sidecar, pin, sync) are in the [glossary](../glossary.md). Procedures are in the [operations guide](../operations/fleet-operations-guide.md) and the [runbooks](../runbooks/). Decisions are in the [ADRs](../adr/).

These pages describe what the charts and services do today. A heading **Planned, not built** marks a decision or scope that the code does not carry out yet. The example that comes up most often: [ADR-010](../adr/ADR-010-it-operator-principal.md) cross-realm brokering is not implemented. Tenant realms do not trust the hub realm.

```mermaid
flowchart LR
  admin["Hub admin"] --> mcp["Axle MCP"]
  mcp --> api["Control API"]
  api --> side["Spoke sidecar"]
  side --> gw["OpenClaw gateway"]
  git["Fleet git"] --> argo["Argo CD"]
  argo --> api
  argo --> side
```

## Pages

| Page | What it answers |
|---|---|
| [Hub and spoke](hub-and-spoke.md) | One cluster, the namespaces, what runs on the hub and what runs in each spoke, how the three channels stay separate |
| [Control API](control-api.md) | The hub service that records platform actions: route families, requests, card and sweep turns, the Mattermost mention hook, audit |
| [Axle MCP](axle-mcp.md) | The assistant edge: Keycloak sign-in, tool families, Planka and Mattermost gates, `hub_conversation` |
| [Identity and roles](identity-and-roles.md) | Realms, hub admin, spoke admin, spoke user, and the service identities agents use |
| [Models and LiteLLM](models-and-litellm.md) | Seat chains, the `litellm/default` alias, subscription sign-in, pack seat models |
| [Agent runtime](agent-runtime.md) | Gateway, sidecar, packs, personas, sub-agents, compaction |
| [Secure software factory](secure-software-factory.md) | The coding path from a card to a draft pull request, and the practices that bound it |
| [Hub Admin Assistant approvals](hub-admin-approvals.md) | Blast-radius tiers, verified approval, instruction dispatch, and auto-resume |
| [Release and deploy](release-and-deploy.md) | Merge, image and chart publish, fleet pins, Argo CD |
| [Modules](modules.md) | Pulse, boards, chat, the website, CRM, and the other opt-in apps |

## How to read a statement

Each page names the file that owns the behavior. The fleet repo (`your-org-fleet` on this installation) is not in this checkout. Where a fact lives only in fleet values, the page says so and cites the axle chart or service that consumes those values.
