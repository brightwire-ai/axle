# Axle

Axle is a hub-and-spoke platform for governed agent teams. A **hub** governs many **spokes**; each spoke is a customizable team of AI agents wired into one organization's data and tools. The hub keeps central control of security, guardrails, skills, cost, and integrations through deterministic software, not through agents.

- Operator glossary: [`docs/glossary.md`](docs/glossary.md)
- Architecture for hub admins: [`docs/architecture/`](docs/architecture/README.md)
- Product requirements: [`docs/prd/axle-platform-prd.md`](docs/prd/axle-platform-prd.md)
- Implementation plan: [`docs/plan/axle-implementation-plan.md`](docs/plan/axle-implementation-plan.md)
- Architecture decisions: [`docs/adr/`](docs/adr/)
- Operations guide: [`docs/operations/fleet-operations-guide.md`](docs/operations/fleet-operations-guide.md)
- Runbooks: [`docs/runbooks/`](docs/runbooks/)
- Current plans and delivery notes: [`docs/plan/`](docs/plan/) and [`docs/status/`](docs/status/)

## Community

- Contributing: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- Security reports: [`SECURITY.md`](SECURITY.md)
- Code of conduct: [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md)
- License: [`LICENSE`](LICENSE) (Apache-2.0)

## Checks

`make lint` runs the local lint suite and installs its pinned tools on first use. `make lint-fix` applies the ruff and Biome autofixes. The CI lint job runs the same checks and fails the workflow when `make lint` exits non-zero. It is blocking, and it is not yet a required check. What each tool covers, and what stays in the other CI jobs: [`ci/README.md`](ci/README.md).

## Layering law

Core knows no tenants. Fleet knows no code. Tenant knows no infrastructure. CI enforces it.

## Repositories

| Repo | Layer |
|---|---|
| `axle` (this) | Framework charts, services, modules, plugins, policies, Terraform, schemas, catalog, docs |
| `agent-packs` | Signed persona, skill, and policy bundles |
| `<org>-fleet` | Desired state for one hub installation (config only) |
| `<slug>-content` | One tenant's brand, site, kiosk bundles, datasets, wiki, and other tenant-owned content |
| `axle-docs` | Published documentation |

## Repository map

| Path | Purpose |
|---|---|
| `charts/` | Helm charts for the platform, hub, spokes, and Argo CD bootstrap |
| `services/` | Control API, gateways, runners, Pulse, site builder, and MCP services |
| `modules/`, `plugins/` | Installable spoke capabilities and gateway extensions |
| `terraform/` | Cloud infrastructure and identity provisioning |
| `schemas/`, `ci/`, `tests/` | Contracts and automated validation |
| `docs/` | Glossary, architecture pages, product requirements, plans, ADRs, operations guides, runbooks, and status notes |

## Where to start

- For the words a hub admin uses (chart, pack, sidecar, pin, sync), start with the glossary.
- For how those pieces fit in the running system, read the architecture pages.
- For product boundaries and the decisions behind them, read the PRD and ADRs above.
- For installation and fleet operations, start with the operations guide and the relevant runbook.
- Before changing a chart, service, module, or policy, check its README, schema, and tests alongside the fleet contract it consumes.
- Treat dated status notes and implementation plans as the source for delivery state; this README describes the repository and avoids a phase-level status that quickly goes stale.
