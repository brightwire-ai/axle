<h1 align="center">Axle</h1>

<p align="center">
  <strong>A hub-and-spoke platform for governed AI agent teams.</strong><br />
  Agents propose and execute. Deterministic software applies the change.
</p>

<p align="center">
  <a href="https://github.com/brightwire-ai/axle/actions/workflows/ci.yml"><img src="https://github.com/brightwire-ai/axle/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/brightwire-ai/axle/actions/workflows/dco.yml"><img src="https://github.com/brightwire-ai/axle/actions/workflows/dco.yml/badge.svg" alt="DCO" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/brightwire-ai/axle" alt="License" /></a>
</p>

<p align="center">
  <a href="docs/README.md">Docs</a> |
  <a href="docs/install/README.md">Install</a> |
  <a href="docs/architecture/README.md">Architecture</a> |
  <a href="docs/glossary.md">Glossary</a> |
  <a href="docs/operations/fleet-operations-guide.md">Operations</a> |
  <a href="docs/runbooks/">Runbooks</a> |
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

## What is Axle

Axle is a hub-and-spoke platform for governed agent teams. A **hub** governs many **spokes**; each spoke is a customizable team of AI agents wired into one organization's data and tools. The hub keeps central control of security, guardrails, skills, cost, and integrations through deterministic software, not through agents ([ADR-001](docs/adr/ADR-001-planes-and-identities.md)).

Axle enforces a strict **layering law** across repositories:

> **Core knows no tenants. Fleet knows no code. Tenant knows no infrastructure. CI enforces it.**

## Why Axle

- **Deterministic control plane:** Agents read, propose, and execute bounded tasks; only deterministic software (the Control API, Argo CD, and CI) applies changes to git or cluster state ([ADR-001](docs/adr/ADR-001-planes-and-identities.md)).
- **Zero infrastructure permissions in spokes:** Spoke agent gateways run with no Kubernetes API token, no cloud identity, a read-only root filesystem, and default-deny network policies ([ADR-002](docs/adr/ADR-002-spoke-permission-model.md)).
- **Centralized models, identity, and secrets:** One hub LiteLLM proxy holds provider keys and issues per-tenant virtual keys; Keycloak isolates each tenant in its own realm; integration credentials stay in secret storage and never reach agent personas.
- **GitOps desired state and digest-pinned admission:** Packs, image digests, chart versions, policies, and opt-in modules live in a config-only fleet repository reconciled by Argo CD. Cluster admission rejects any image not pinned by SHA-256 digest.
- **Governed tool access and isolated coding runners:** Spoke agents reach hub-hosted MCP servers through a policy-enforced gateway with short-lived tenant tokens, and coding work runs in short-lived, read-only runner jobs that open pull requests instead of mutating clusters.

## Features

<details open>
<summary><b>Hub-and-spoke control plane &amp; Control API</b></summary>

The hub (`platform`, `hub`, and `runners` namespaces) holds shared machinery: the **Control API** (`services/control-api`, the only runtime interface for platform actions), LiteLLM proxy, Keycloak, the governed MCP gateway and MCP servers, hub agents, and coding runners. Hub and spoke meet through three write channels only: desired state down through fleet git via Argo CD, bounded directives down to the spoke sidecar on ConfigMap `axle-directives`, and structured requests up from the spoke to the Control API.

Read more: [Hub and spoke](docs/architecture/hub-and-spoke.md) · [Control API](docs/architecture/control-api.md)

</details>

<details>
<summary><b>Isolated spoke runtime, signed packs &amp; Pulse console</b></summary>

Each tenant runs in its own `spoke-<slug>` namespace containing one gateway pod (**OpenClaw gateway** + runtime **sidecar**), a state disk for tenant overlay, memory, and workspace, an optional **Pulse** console (`pulse.enabled`), and opt-in modules. Init containers verify signed agent packs (`verify-pack`) and mount base configuration read-only before the gateway starts. A chief-of-staff persona (`main`) delegates to specialist seats and sub-agents without shell access to the cluster.

Read more: [Agent runtime](docs/architecture/agent-runtime.md) · [Modules and Pulse](docs/architecture/modules.md)

</details>

<details>
<summary><b>Identity, roles &amp; Axle MCP assistant edge</b></summary>

Keycloak runs a `hub` realm (with Entra SSO support on Azure installations) plus one isolated `client-<slug>` realm per tenant. Group membership maps directly to roles (`hub-admins`, `spoke-admins`, `spoke-users`), while hub agents, spoke agents, and runners use scoped service tokens. **Axle MCP** (`services/mcp-axle`) lets hub-admin assistants (Claude, Codex, Cursor) sign in as the human via OAuth/PKCE and RFC 8693 token exchange—holding no standing admin token.

Read more: [Identity and roles](docs/architecture/identity-and-roles.md) · [Axle MCP](docs/architecture/axle-mcp.md)

</details>

<details>
<summary><b>Model routing, LiteLLM proxy &amp; spend guardrails</b></summary>

Provider API keys stay on the hub LiteLLM proxy, and each tenant receives a scoped virtual key (`tenant-<slug>`) governed by a model allowlist and budget alerts. Seats follow ordered model chains with automatic failover across subscription sign-ins and `litellm/default`, opt-in `max` tier delegation on cards, and automated thread compaction.

Read more: [Models and LiteLLM](docs/architecture/models-and-litellm.md)

</details>

<details>
<summary><b>Secure software factory &amp; coding runners</b></summary>

Coding tasks dispatch from structured cards (`BRIEF`, `SCOPE`, `VERIFY`, `BUDGET`) into short-lived batch jobs in the `runners` namespace. Each runner container executes non-root with a read-only root filesystem, no Kubernetes token, path-scoped repo policies, a short-lived GitHub installation token, a per-run LiteLLM virtual key, periodic branch checkpointing, and draft pull-request output.

Read more: [Secure software factory](docs/architecture/secure-software-factory.md)

</details>

<details>
<summary><b>Multi-channel communication (Mattermost, Teams, email)</b></summary>

Spoke gateways bundle trusted `@openclaw/mattermost` and `@openclaw/msteams` channel plugins directly in the gateway image for mention-routed team chat, alongside inbound spoke email hooks routed through the hub receiver.

Read more: [Chat channels runbook](docs/runbooks/channels.md)

</details>

<details>
<summary><b>Opt-in spoke modules &amp; governed MCP servers</b></summary>

Modules are tenant-scoped applications enabled declaratively in `spokes/<slug>/modules.yaml` and never deployed at zero replicas ([ADR-004](docs/adr/ADR-004-package-types.md)). Hub-hosted MCP servers under `services/mcp/` sit behind `governed-gateway`, which enforces risk-tiered tool policies from each server's `tools.yaml` and keeps credentials out of spoke namespaces.

Read more: [Modules and MCP servers](docs/architecture/modules.md)

</details>

## Modules, channels & MCP servers

### Channels

| Channel | Integration | Reference |
|---|---|---|
| Mattermost | Bundled `@openclaw/mattermost` plugin (`requireMention` default) | [Channels runbook](docs/runbooks/channels.md) |
| Microsoft Teams | Bundled `@openclaw/msteams` plugin (webhook ingress + Teams app) | [Channels runbook](docs/runbooks/channels.md) |
| Email | Inbound gateway hooks from hub receiver + outbound platform mail | [Channels runbook](docs/runbooks/channels.md) |

### Opt-in spoke modules (`modules/`)

Enabled per tenant via `spokes/<slug>/modules.yaml` (see [Modules](docs/architecture/modules.md)):

| Module | Display name | Purpose |
|---|---|---|
| `planka` | Boards (Planka) | Tenant Kanban boards; agents connect via `mcp-planka` |
| `mattermost` | Threads (Mattermost) | Tenant team chat (OIDC-only sign-in) with agent bots |
| `site` | Site | Astro + MDX public website with dev preview and human-gated prod publish |
| `twenty` | CRM (Twenty) | Tenant CRM behind `oauth2-proxy` and a private Valkey instance |
| `docs` | Docs | Per-tenant Docusaurus site built from published tenant documents |
| `rag-api` | RAG | pgvector hybrid document retrieval (`services/rag-api`) and indexing |
| `open-webui` | Chat (Open WebUI) | Human chat console with its own `tenant-<slug>-chat` LiteLLM virtual key |
| `documenso` | Sign (Documenso) | Tenant e-signature with signing certificates held in secret storage |

### Governed MCP servers (`services/mcp/`)

Run hub-side in the `platform` namespace behind `governed-gateway`; spokes call them with short-lived tenant tokens:

| Category | Servers | What they cover |
|---|---|---|
| Google Workspace | `gmail`, `gdrive` | Mailbox read/draft/gated send, Calendar read, allowlisted Drive/Docs/Sheets/Slides |
| Microsoft 365 | `outlook`, `sharepoint`, `ms-teams` | Outlook mail/calendar, SharePoint sites/files/Excel, Teams channels/messages/transcripts via Microsoft Graph |
| Tenant modules | `planka`, `mattermost`, `crm`, `sign`, `akaunting` | Boards, public Threads history, Twenty CRM, Documenso e-sign, Books API |
| Mail & meetings | `mail`, `fireflies` | Outbound spoke email via platform Mailgun; read-only Fireflies transcripts |
| Cloud, code & DNS | `github`, `aws`, `cloudflare` | Governed GitHub repo/issue/PR workflows; tenant Route 53 DNS; tenant Cloudflare DNS |
| Finance, search & media | `mercury`, `serpapi`, `drawio`, `image-gen`, `youtube` | Read-only Mercury banking; SerpApi search; offline diagram XML validation; LiteLLM image generation; public YouTube captions |

## Quick start

Axle is a Kubernetes platform deployed via Terraform, Helm, and Argo CD—there is no `pip`/`npm` package, standalone end-user Docker image, or `docker compose` stack.

The supported customer installation target is **Azure**, and the documented public path is the [launch test](docs/install/launch-test.md) using the public distribution registry `ghcr.io/brightwire-ai/axle` with anonymous pull (no vendor credentials). Generic agent packs are not yet public; see [Installing Axle](docs/install/README.md) for current prerequisites and placeholders.

```bash
# 1. Verify Azure subscription prerequisites and region readiness
python3 tools/azure/preflight.py --region <region> --profile small

# 2. Dry-run the public release import against your ACR (anonymous pull, verifies signatures)
tools/release/import-release.sh --public --dry-run main <acr>
```

From there, follow the [launch test](docs/install/launch-test.md) and the [Azure hub install runbook](docs/runbooks/azure-hub-install.md) to provision infrastructure with Terraform (`terraform/azure/envs/_template`), render your fleet repository from `fleet-template/`, and run the install and conformance workflows.

## How it works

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

- **Hub (`platform`, `hub`, `runners`):** Hosts the Control API, LiteLLM proxy, Keycloak, governed MCP gateway and servers, hub agent team, and short-lived coding runners.
- **Spoke (`spoke-<slug>`):** Hosts one tenant's OpenClaw gateway + runtime sidecar, state disk, optional Pulse console, and opt-in modules.
- **Three write channels ([ADR-003](docs/adr/ADR-003-hub-spoke-contract.md)):** Fleet git via Argo CD reconciles desired state (`prune: true`, `selfHeal: true`); the Control API issues bounded directives on `axle-directives` for the sidecar; spoke personas file requests back to the Control API for approval and PR generation.

<details>
<summary><b>Architecture documentation index</b></summary>

| Page | Covers |
|---|---|
| [Hub and spoke](docs/architecture/hub-and-spoke.md) | Cluster namespaces, hub vs. spoke responsibilities, isolation, three write channels |
| [Control API](docs/architecture/control-api.md) | Route families, request approvals, card/sweep turns, mention hook, audit log |
| [Axle MCP](docs/architecture/axle-mcp.md) | Keycloak OAuth + RFC 8693 token exchange, assistant tools, `hub_conversation` |
| [Identity and roles](docs/architecture/identity-and-roles.md) | Realms, Entra hub SSO, human groups, scoped service tokens |
| [Models and LiteLLM](docs/architecture/models-and-litellm.md) | Seat model chains, `litellm/default`, subscription failover, `max` tier, budgets |
| [Agent runtime](docs/architecture/agent-runtime.md) | OpenClaw gateway, sidecar loops, signed packs, personas, compaction |
| [Secure software factory](docs/architecture/secure-software-factory.md) | Card-driven coding runners, isolation boundaries, verification gates |
| [Release and deploy](docs/architecture/release-and-deploy.md) | Image/chart publishing, cosign attestations, public import, fleet pins, Argo CD |
| [Modules](docs/architecture/modules.md) | Pulse console, opt-in spoke modules, hub MCP servers |

</details>

## Deployment

| Layer | Location | What it provides |
|---|---|---|
| Cloud foundation (Azure) | [`terraform/azure/`](terraform/azure/README.md) ([template](terraform/azure/envs/_template/README.md)) | AKS, Key Vault, ACR, PostgreSQL, storage, networking, workload identities, and Entra setup ([Azure foundation](docs/runbooks/azure-foundation.md)) |
| Platform & admission chart | [`charts/axle-platform`](charts/axle-platform/README.md) | Cluster-wide admission policies (digest-only images, no automounted tokens) and External Secrets wiring |
| Hub chart | [`charts/axle-hub`](charts/axle-hub/README.md) | Control API, governed MCP gateway, per-server MCP deployments, coding runners, Keycloak realm bootstrap |
| Spoke chart | [`charts/axle-spoke`](charts/axle-spoke/README.md) | Per-tenant OpenClaw gateway, runtime sidecar, state disk, network policies, and optional Pulse console |
| Argo CD bootstrap chart | [`charts/axle-argocd-bootstrap`](charts/axle-argocd-bootstrap/README.md) | App-of-apps reconciling `hub`, `spokes`, and enabled spoke modules from the fleet repository |
| Fleet repository template | [`fleet-template/`](fleet-template/README.md) | Config-only desired state (`bootstrap/`, `hub/`, `spokes/<slug>/`, `versions.yaml`, `policies/`) with `install` and `adopt-release` workflows |

## Release verification & supply chain

- **Public distribution registry:** Platform images, charts, and allowlisted artifacts publish to `ghcr.io/brightwire-ai/axle` with anonymous pull via the `public-releases` manifest.
- **Signatures & attestations:** Container images and Helm charts are signed with **cosign** (sigstore bundles attached as OCI referrers). Published images also carry **SLSA provenance** and **SPDX SBOM** attestations.
- **Digest-pinned import & admission:** `tools/release/import-release.sh --public` verifies the signed manifest and referrers before copying exact SHA-256 digests into a customer registry and writing fleet pins. Cluster admission (`charts/axle-platform`) rejects any image not pinned to `@sha256:<64 hex>`.

Read more: [Release and deploy](docs/architecture/release-and-deploy.md)

## Repository layout

<details>
<summary><b>Multi-repository layering &amp; directory map</b></summary>

### Repositories

| Repo | Layer |
|---|---|
| `axle` (this) | Framework charts, services, modules, plugins, policies, Terraform, schemas, catalog, docs |
| `agent-packs` | Signed persona, skill, and policy bundles |
| `<org>-fleet` | Desired state for one hub installation (config only) |
| `<slug>-content` | One tenant's brand, site, kiosk bundles, datasets, wiki, and other tenant-owned content |
| `axle-docs` | Published documentation |

### Directory map

| Path | Purpose |
|---|---|
| `charts/` | Helm charts for the platform, hub, spokes, and Argo CD bootstrap |
| `services/` | Control API, gateways, runners, Pulse, site builder, and MCP services |
| `modules/`, `plugins/` | Installable spoke capabilities and gateway extensions |
| `terraform/` | Cloud infrastructure and identity provisioning |
| `fleet-template/` | Generator template for customer fleet repositories |
| `schemas/`, `ci/`, `tests/` | Contracts and automated validation |
| `docs/` | Glossary, architecture pages, PRDs, plans, ADRs, operations guides, runbooks, and status notes |

</details>

### Key documentation links

- Documentation index: [`docs/README.md`](docs/README.md)
- Operator glossary: [`docs/glossary.md`](docs/glossary.md)
- Product requirements & plans: [`docs/prd/axle-platform-prd.md`](docs/prd/axle-platform-prd.md) · [`docs/plan/axle-implementation-plan.md`](docs/plan/axle-implementation-plan.md)
- Architecture decisions: [`docs/adr/`](docs/adr/)
- Operations guide & runbooks: [`docs/operations/fleet-operations-guide.md`](docs/operations/fleet-operations-guide.md) · [`docs/runbooks/`](docs/runbooks/)
- Status notes: [`docs/status/`](docs/status/)

## Checks

`make lint` runs the local lint suite and installs its pinned tools on first use. `make lint-fix` applies the ruff and Biome autofixes. The CI lint job runs the same checks and fails the workflow when `make lint` exits non-zero. It is blocking, and it is not yet a required check. What each tool covers, and what stays in the other CI jobs: [`ci/README.md`](ci/README.md).

## Contributing

Contributions are welcome. Fork the repository, create a feature branch, run the local checks, sign off every commit with `git commit -s` (DCO), and open a pull request.

```bash
git clone https://github.com/brightwire-ai/axle.git
cd axle
make lint
make test
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for issue templates, DCO sign-off rules, and CI behavior on fork pull requests, and [`AGENTS.md`](AGENTS.md) for the change and testing playbook.

## Community, security & license

- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Security reports:** [`SECURITY.md`](SECURITY.md) (report vulnerabilities privately; do not open a public issue)
- **Code of conduct:** [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- **License:** Apache-2.0 — see [`LICENSE`](LICENSE), [`NOTICE`](NOTICE), and [`docs/legal/third-party-licenses.md`](docs/legal/third-party-licenses.md)
