# Hub and spoke

One installation governs many tenants. The hub is the control plane. A spoke is one tenant. Agents propose and execute. Deterministic software applies the change. That split is [ADR-001](../adr/ADR-001-planes-and-identities.md).

Brightwire Cloud is one GKE Autopilot cluster. The GCP module is `terraform/gcp/modules/gke`. `charts/axle-platform` installs once on that cluster, before any spoke. Argo CD, also on that cluster, is what makes git match the running objects. [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) names Azure and AWS as later targets for the same admission idea. This repo's cluster module is GCP.

```mermaid
flowchart LR
  subgraph hubSide ["Hub side"]
    platformNs["platform namespace"]
    hubNs["hub namespace"]
    runnersNs["runners namespace"]
  end
  subgraph spokeSide ["One spoke"]
    spokeNs["spoke-slug namespace"]
  end
  platformNs --> spokeNs
  hubNs --> spokeNs
```

## Namespaces a hub admin sees

| Namespace | What runs there | Chart |
|---|---|---|
| `platform` | Control API, governed MCP gateway, per-server MCP deployments, secret wiring for Keycloak and LiteLLM | `axle-hub`, destination in `charts/axle-argocd-bootstrap` |
| `hub` | Hub agent gateway, and the hub Mattermost server when chat is enabled | `axle-spoke` with `hub.enabled`, plus hub chat glue from `axle-hub` (`chat.namespace` defaults to `hub`) |
| `runners` | Short-lived coding jobs that open pull requests | `axle-hub` `runners` |
| `argocd` | Argo CD | Upstream chart, Keycloak sign-in, admin group `hub-admins` |
| `external-secrets` | External Secrets operator | Platform chart |
| `spoke-<slug>` | That tenant's gateway pod, state disk, Pulse, and any module that spoke opted into | `axle-spoke`, once per `spokes/<slug>/` |

Keycloak and LiteLLM are upstream charts pinned in the fleet repo (`bootstrap/keycloak.yaml`, `bootstrap/llm-proxy.yaml`). `axle-hub` does not render those servers. It syncs their secrets and runs the realm bootstrap job. Source: `charts/axle-hub/README.md`.

The hub agent team is not a separate product. It is the spoke chart in hub mode, in the `hub` namespace, fed by fleet `hub/agents-values.yaml`. Four things differ from a customer spoke: the namespace is `hub` and is not labelled as a tenant, the pod identity is the hub gateway service account, secrets use the platform store and `platform--hub-agents--` names, and the gateway process still has no Kubernetes token. Source: `charts/axle-spoke/README.md`, "Hub mode".

## What lives on the hub

The hub holds shared machinery and the hub agent team.

- Control API (`services/control-api`): the only runtime interface for platform actions.
- LiteLLM: one proxy. Provider keys stay there. Each tenant gets a virtual key.
- Keycloak: realm `hub`, plus one realm per tenant.
- Governed MCP gateway and the MCP server processes (Gmail, Outlook, Planka, and the rest). They run in `platform`. A spoke reaches them with a short-lived tenant token. It does not run those servers itself.
- Hub agents: the chief of staff and the backplane seats. They read and propose. They do not hold cloud roles or a Kubernetes write verb ([ADR-001](../adr/ADR-001-planes-and-identities.md), [ADR-006](../adr/ADR-006-operating-model.md)).
- Coding runners: a job per task, output is a pull request.

## What lives on a spoke

Argo renders `axle-spoke` once per `spokes/<slug>/` into `spoke-<slug>`. The chart knows no tenant. Slug, hostname, profile, image digests, and the pack pin are fleet values. Source: `charts/axle-spoke/README.md`.

Inside that namespace:

- One gateway pod. Two containers: the OpenClaw gateway and the sidecar. Init containers unpack the signed pack and compose config. Detail: [Agent runtime](agent-runtime.md).
- A state disk for the tenant overlay, workspace, memory, and sessions. The operator base config is a read-only mount at `/axle/base`.
- Pulse, the tenant console, when `pulse.enabled` is set. Pulse is part of the spoke chart, not a module. See [Modules](modules.md).
- Module workloads (boards, chat, website, CRM, and the others) only when `spokes/<slug>/modules.yaml` enables them.

Spoke agents work on that tenant's data and tools. They hold no infrastructure permissions ([ADR-002](../adr/ADR-002-spoke-permission-model.md)): no Kubernetes token on the gateway container, no cloud identity on that container, a read-only root filesystem, and egress limited to LiteLLM, the governed gateway, the Control API, and that tenant's proxy allowlist.

## Isolation

A spoke namespace is the tenant boundary.

- The spokes ApplicationSet creates `spoke-<slug>` with tenant labels. Admission on those namespaces refuses an image that is not `@sha256:` plus 64 hex characters, refuses a secret-write Role other than `sidecar`, and refuses a pod that automounts a service-account token. Source: `charts/axle-platform/templates/admission/`.
- Network policy on the spoke is default-deny, then explicit allows. The gateway and the sidecar share the pod network. There is no path from the gateway container to the metadata server, so it cannot pick up the tenant Google identity. The sidecar can. Source: `charts/axle-spoke/README.md`, "Identity and network".
- Keycloak is one realm per tenant, default name `client-<slug>`, plus the hub realm. Realms do not trust each other. See [Identity and roles](identity-and-roles.md).
- A spoke AppProject may deploy only into `spoke-<slug>`, and only from the fleet repo and the chart registry. Source: `charts/axle-argocd-bootstrap/README.md`.

## Three channels

Hub and spoke meet in three ways. Nothing else is a write path. [ADR-003](../adr/ADR-003-hub-spoke-contract.md).

```mermaid
flowchart LR
  git["Fleet git"] --> argo["Argo CD sync"]
  argo --> spoke["Spoke namespace"]
  api["Control API"] --> note["Directive on axle-directives"]
  note --> side["Sidecar"]
  side --> api
  spokeAgent["Spoke persona"] --> req["Request"]
  req --> api
```

1. **Desired state down through git.** Packs, pins, policies, profiles, and module opt-ins land in the fleet repo by pull request. Argo reconciles them with `selfHeal` and `prune`. A hand edit in the cluster is put back on the next sync.
2. **Directives down to the sidecar.** Restart, reload, diagnostic, pause, a card turn, and the other types in the sidecar manifest. The Control API writes one directive onto ConfigMap `axle-directives`. The sidecar runs it and posts the result. The agent is not the recipient.
3. **Requests up from the spoke.** Budget, persona, module opt-in, and the other request kinds. Approved work becomes a fleet pull request or an overlay write. It does not become a direct infrastructure change.

Telemetry and the audit stream ride the same API. They are records, not a fourth write path.

## Planned, not built

**Cross-realm brokering.** [ADR-010](../adr/ADR-010-it-operator-principal.md) says every tenant realm should trust the hub realm so one hub operator account reaches every spoke. The realm bootstrap does not create that trust. Customer Google and Microsoft sign-in into a tenant realm is a different feature, and that one is in the chart. Detail: [Identity and roles](identity-and-roles.md).

**Ticket service.** [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) describes hub tickets as the path for "I am stuck". Scopes `tickets:read`, `tickets:decide`, and `tickets:attest` are reserved on the human role. There is no `/api/tickets` route in `services/control-api/src`. The directive validator accepts ticket wake rules for a future issuer. The sweep does not emit them.

## Read next

- [Control API](control-api.md)
- [Identity and roles](identity-and-roles.md)
- [Release and deploy](release-and-deploy.md)
- [Glossary](../glossary.md), hub and spoke, fleet pins, Argo CD sync
