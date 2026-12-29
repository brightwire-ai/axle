# Modules and the other apps

A module is a tenant-scoped app the platform runs inside `spoke-<slug>`. The spoke opts in with `spokes/<slug>/modules.yaml`. Argo then installs that module's chart into the same namespace. A module that is not in the file is not running. Modules are never deployed at zero replicas as a placeholder ([ADR-004](../adr/ADR-004-package-types.md)).

Pulse is not a module. It is a container in the spoke chart (`services/pulse`, templates in `charts/axle-spoke`), switched on with `pulse.enabled`. The same image serves the hub profile.

MCP servers under `services/mcp/` are also not modules. They run on the hub, in the `platform` namespace, and a spoke reaches them through the governed gateway. The fleet lists them on `hub/values.yaml` (`mcp.servers`, `governedGateway.tenants`), not in `modules.yaml`.

```mermaid
flowchart LR
  spoke["spoke namespace"] --> gw["Gateway and sidecar"]
  spoke --> pulse["Pulse when enabled"]
  spoke --> mods["Modules from modules.yaml"]
  hub["platform namespace"] --> mcp["MCP servers"]
  gw --> mcp
```

## Pulse

Pulse is the console (`services/pulse`). One image, per-tenant config from `spokes/<slug>/pulse-values.yaml`. People sign in with the tenant realm. The hub profile starts as a read-only fleet page and is also where a hub admin previews a request, enters a secret value, and starts a model sign-in.

Dashboards, datasets, brand, and the spoke wiki are tenant content in buckets, not files baked into the image. The spoke wiki is read-only from the content repo. Source: `services/pulse/README.md`, `docs/runbooks/spoke-wiki.md`.

## Modules in this repo

Each row is `modules/<name>/module.yaml`. The display name is the manifest's. The one-line is the manifest description, shortened.

| Module | Display name | What it is |
|---|---|---|
| `planka` | Boards (Planka) | Kanban for the tenant. Agents use `mcp-planka` on the governed gateway. Community image 2.1.x, because later Community builds dropped OIDC |
| `mattermost` | Threads (Mattermost) | The tenant's team chat. OpenID Connect against the tenant realm is the only sign-in. Agents are bots on the OpenClaw Mattermost channel |
| `site` | Site | The public website. Astro and MDX from `services/site-builder`, content in the tenant repo `site/`, nginx in the spoke. Dev follows `main` behind the tenant realm. Prod follows a `site-publish` release |
| `twenty` | CRM (Twenty) | Twenty behind oauth2-proxy on the tenant realm, plus a private Redis. The agent package is `services/mcp/crm`. The module manifest still marks that tool surface `pending-port` |
| `docs` | Docs | Docusaurus from the tenant's published documents, behind the tenant realm. The same documents feed the RAG indexer |
| `rag-api` | RAG | pgvector search over those documents, queried by the gateway's rag MCP tools |
| `open-webui` | Chat (Open WebUI) | A chat console for people, with its own virtual key `tenant-<slug>-chat` so that spend is separate from the agent gateway |
| `documenso` | Sign (Documenso) | E-sign. The tenant's people prepare documents. External recipients sign through a mailed link. The signing certificate stays in Secret Manager |

Akaunting (Books) is bring-your-own. This repository does not ship an Akaunting module. A spoke that runs Akaunting supplies that module from outside this tree. Agents still reach a connected Books instance through `services/mcp/akaunting` on the governed gateway.

Installing or upgrading a module is a fleet pull request. Argo applies it. It is not a `kubectl` from a persona ([ADR-003](../adr/ADR-003-hub-spoke-contract.md)). Authoring a new module follows `docs/runbooks/module-authoring.md`: a manifest, a chart, a data contract, and a catalog entry. A module without a data contract is not installable ([ADR-004](../adr/ADR-004-package-types.md)).

### The website path

The site module is the one customers publish without a hub ticket ([ADR-006](../adr/ADR-006-operating-model.md), amendment of 2026-09-29). A spoke persona edits `site/**` in the content repo. The tenant reviewer approves. The Control API merges. Content CI rebuilds dev. Production is a `site-publish` request. The code default for that gate is `tenant-user`: a hub admin, or the spoke admin of that tenant, approves on a Keycloak token. Fleet can set a tenant's gate to `open`, which applies on the filing persona's attestation after the sha, freeze, and daily-limit checks (`services/control-api/src/sitepublish.js`). A hub agent cannot approve production through Axle MCP. Cancel of a waiting publish is a hub-admin tool, or the spoke admin in Pulse. An already published request is refused. Depth: `docs/runbooks/site-module.md`.

## MCP servers

These processes live on the hub. A tool without a risk tier is not exposed. The governed gateway holds `policy.json` built from each server's `tools.yaml`.

| Server | What the README says it does |
|---|---|
| `gmail` | Gmail read and draft write, domain-wide delegation |
| `outlook` | Outlook calendar, mail, drafts, and send, via Microsoft Graph |
| `gdrive` | Drive, Docs, Sheets, and Slides in allowlisted folders |
| `sharepoint` | SharePoint sites, files, and Excel |
| `ms-teams` | Teams channels, messages, and transcripts |
| `planka` | The tenant's Planka module |
| `crm` | Twenty record create, read, and update. Package is in this repo. The Twenty module manifest still says `pending-port` |
| `mattermost` | Read-only public-channel threads on the tenant server |
| `mail` | Outbound mail through the platform Mailgun path |
| `aws` | Route 53, with the tenant's own IAM keys |
| `cloudflare` | DNS, with the tenant's API token |
| `fireflies` | Transcript read |
| `mercury` | Banking read-only |
| `serpapi` | Web search read |
| `akaunting` | The Books API for a bring-your-own Akaunting instance. The MCP package is in this repository (`services/mcp/akaunting`). The Akaunting module itself is not shipped here |

Credentials for a server are `int--<server>--<slug>--<KEY>` in Secret Manager. A person enters the value in Pulse. The name list comes from the server's credential schema. A persona does not see the value. Source: `services/control-api/README.md`, secret entry; [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (4).

Hub Planka and hub Mattermost tools on Axle MCP are a separate desk for the hub admin. They are not the tenant `mcp-planka` and `mcp-mattermost` servers. See [Axle MCP](axle-mcp.md).

## Planned, not built

**A module operation list generated into a hub-admin role.** [ADR-008](../adr/ADR-008-hub-ticket-escalation.md) (3) says each module manifest should declare operations and the hub admin's list should be generated from the installed modules. The manifests carry the agent tool surface. There is no generated `hubadmin` role in `scopes.js`. The human role remains `hub-admin`, with the scopes that file lists today.

**Customer-brought MCP servers outside the catalog.** ADR-008 defers that. A server the platform does not ship is a package in this repo, or it is not wired.

## Read next

- [Hub and spoke](hub-and-spoke.md)
- [Module authoring](../runbooks/module-authoring.md)
- [Site module](../runbooks/site-module.md)
- [Chat module](../runbooks/chat-module.md)
- [Hub Pulse](../runbooks/hub-pulse.md)
