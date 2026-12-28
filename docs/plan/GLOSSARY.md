# Glossary

Terms used in plans and implementation briefs. Each definition is derived from the linked repository documentation.

- **Hub** — the control-plane installation that governs all tenants and hosts shared platform machinery plus the hub agent team. See [`docs/architecture/hub-and-spoke.md`](../architecture/hub-and-spoke.md).
- **Spoke** — one tenant's isolated namespace, gateway pod, state, pack, and enabled modules, rendered once from the `axle-spoke` chart. See [`docs/architecture/hub-and-spoke.md`](../architecture/hub-and-spoke.md).
- **Tenant** — the isolation boundary represented by one spoke; its agents work only on that tenant's data and tools. See [`docs/glossary.md`](../glossary.md) and [`docs/architecture/hub-and-spoke.md`](../architecture/hub-and-spoke.md).
- **HAA (hub admin assistant)** — the operator-side assistant for an Axle installation, with hub-administration authority including cluster, cloud, fleet-merge, and Keycloak administration. See [`docs/prd/hub-admin-assistant-kit-prd.md`](../prd/hub-admin-assistant-kit-prd.md).
- **Runner** — a short-lived coding job started by the Control API from a card; it works within the card and repository policy boundaries and produces a pull request rather than merging or deploying. See [`docs/architecture/secure-software-factory.md`](../architecture/secure-software-factory.md).
- **Control API** — the hub service and sole runtime interface for recording and applying platform actions such as directives, requests, sweeps, releases, and runner dispatches. See [`docs/architecture/hub-and-spoke.md`](../architecture/hub-and-spoke.md) and [`docs/glossary.md`](../glossary.md).
- **Watchdog** — the Control API's observation path for detecting stalled card work and queuing stable wake events; it detects but does not decide or grant merge authority. See [`docs/runbooks/project-driver.md`](../runbooks/project-driver.md) and [`docs/runbooks/project-fast-path.md`](../runbooks/project-fast-path.md).
- **Mention router** — the server-side Control API path that accepts configured Mattermost mentions, checks and deduplicates them, audits the delivery, and routes them to a persona, webhook, queue, or ignore action. See [`docs/adr/ADR-011-mattermost-mention-router.md`](../adr/ADR-011-mattermost-mention-router.md).
- **Persona** — a seat's voice and instructions, stored in its persona files and installed as part of an agent pack. See [`docs/glossary.md`](../glossary.md).
- **Agent pack** — a signed image defining who agents are and what they may do, including personas, skills, plugins, defaults, tool policy, sub-agent policy, and seat models. See [`docs/glossary.md`](../glossary.md).
- **Planka card / runner-ready card** — a Planka work record is runner-ready when it specifies `runner: coding`, a BRIEF, SCOPE with repository and owned paths, VERIFY criteria, and BUDGET. See [`docs/skills/hub-admin/hub-support-triage/SKILL.md`](../skills/hub-admin/hub-support-triage/SKILL.md) and [`docs/architecture/secure-software-factory.md`](../architecture/secure-software-factory.md).
- **Human Review** — the Planka human-gate list: the owner posts `## DECISION NEEDED`, mentions the named human, waits for their card comment, records the decision, and resumes the loop. See [`docs/prd/spoke-project-workflow-prd.md`](../prd/spoke-project-workflow-prd.md).
- **SSF (Secure Software Factory)** — the coding-path controls that keep autonomous work within enforced policy, identity, supply-chain, network, runtime-isolation, verification, and audit boundaries. See [`docs/prd/secure-software-factory-prd.md`](../prd/secure-software-factory-prd.md) and [`docs/architecture/secure-software-factory.md`](../architecture/secure-software-factory.md).
- **SF (Software Factory)** — the opt-in hub module layered on SSF to prove outcomes and measure whether factory changes improve or regress quality and cost. See [`docs/prd/software-factory-module-prd.md`](../prd/software-factory-module-prd.md).
- **Fleet (`your-org-fleet`)** — the desired-state repository for exact hub, spoke, chart, image, and pack pins; it contains no application code. See [`docs/glossary.md`](../glossary.md) and [`docs/adr/ADR-005-repo-layout-and-gitops.md`](../adr/ADR-005-repo-layout-and-gitops.md).
- **Argo sync** — Argo CD reconciling the running cluster to fleet git, including self-healing drift and pruning objects that desired state removed. See [`docs/glossary.md`](../glossary.md).
- **`egressAllowlist`** — the `runners.egressAllowlist` flag that removes broad runner internet CIDRs and permits only DNS, the Control API, model proxy, source host, and configured package mirrors through the egress path. See [`docs/runbooks/axle-mcp-hub-runners.md`](../runbooks/axle-mcp-hub-runners.md).
- **`coreRequiresHuman`** — the `controlApi.reviewer.coreRequiresHuman` flag that prevents auto-merge when a pull request touches a core path, even after reviewer approval. See [`docs/runbooks/axle-mcp-hub-runners.md`](../runbooks/axle-mcp-hub-runners.md).

## Undefined — needs owner

None of the requested terms lacked a definition in the repository documentation.
