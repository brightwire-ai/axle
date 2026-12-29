# Axle platform documentation

This tree is the documentation for the Axle platform. It lives in this repository so it can be open-sourced and so every deployment, hub agent, and hub admin assistant reads the same pages.

## What belongs in this repository

Platform functionality: how Axle is put together, how to install it, how agents escalate, the decisions, the runbooks, and the skills. A page belongs here when a second deployment can follow it without substituting a customer name, a tenant id, a secret, or an internal URL.

## What stays in a deployment's hub wiki

One installation's facts: that hub's hostnames, its tenant roster, its secret slots, its fleet pins, and decisions that apply only there. The hub wiki is not a second copy of this tree. When a procedure is the same on every hub, edit it here and link it from the wiki.

Dated notes under [status/](status/) record what a particular change did. They are history. The durable rule is the page in the folders below.

## Start here

| If you need | Read |
|---|---|
| How an agent escalates, and when that becomes a GitHub issue | [Agent escalation](guides/agent-escalation.md) |
| Where the hub admin assistant is reached, and who decides what | [HAA front door standard](guides/haa-front-door-standard.md) |
| How the running platform fits together | [Architecture](architecture/README.md) |
| Risk tiers, verified approvals, Auto mode guardrails, and Admin Review migration | [Hub admin approvals & support](architecture/hub-admin-approvals-and-support.md) |
| How a coding run stays inside the factory | [Secure software factory](architecture/secure-software-factory.md) |
| Words the platform uses (chart, pack, sidecar, pin) | [Glossary](glossary.md) |
| A new installation | [Installing Axle](install/README.md) |
| Day-to-day fleet operation | [Fleet operations guide](operations/fleet-operations-guide.md) |
| Hub-admin assistant recipes | [Hub-admin skills](skills/hub-admin/README.md) |
| A new hub admin's first sign-in | [Hub admin onboarding](runbooks/hub-admin-onboarding.md) |
| A hub admin's second factor | [Hub admin second factor](runbooks/hub-admin-mfa.md) |
| Spoke agent recipes that ship with the platform | [Spoke skills](skills/spoke/README.md) |
| Comments on a platform issue across deployments | [Cross-deployment issue coordination](runbooks/cross-deployment-issue-coordination.md) |
| How to maintain this repository (any person or assistant) | [Maintainer docs](maintainers/README.md) |
| How live testbed upgrades and Validation Specs move to the testbed Hub Admin Agent | [Testbed hub verification plan](maintainers/testbed-hub-verification-plan.md) |

## The tree

Nothing in this index moves a file. The links are the existing folders.

| Path | What it holds |
|---|---|
| [adr/](adr/ADR-001-planes-and-identities.md) | Architecture decision records. [ADR-001](adr/ADR-001-planes-and-identities.md) is the first. [ADR-008](adr/ADR-008-hub-ticket-escalation.md) is the spoke capability ladder and hub tickets. [ADR-018](adr/ADR-018-hub-admin-environments-and-msp-commissioning.md) sets the hub admin assistant VM isolation, Grok Bot ops boundary, and customer hand-off policy. [ADR-019](adr/ADR-019-card-result-delivery-to-the-requester-session.md) accepts one opt-in RESULT run-turn into the requester session recorded for a card-dispatched run. |
| [architecture/](architecture/README.md) | How a hub, a spoke, the Control API, Axle MCP, identity, models, the agent runtime, releases, and modules fit together. |
| audits/ | Point-in-time audits of a workflow. Not the procedure. |
| [design/](design/subscription-model-usage.md) | Design notes that are not yet an ADR or a runbook. |
| [guides/](guides/agent-escalation.md) | Procedures an agent follows. [Agent escalation](guides/agent-escalation.md). [Mention events](guides/mattermost-mention-events.md). [Mention responders](guides/mention-responder-escalation.md). |
| [glossary.md](glossary.md) | Short definitions, each pointing at the file that owns the behavior. |
| [install/](install/README.md) | Where to start an installation, and which runbook covers each part. |
| [migration/](migration/azure-spoke-migration.md) | Moving an existing spoke onto the platform. |
| [maintainers/](maintainers/README.md) | How any maintainer, human or assistant, works this repository. Read these pages at the start of a run. Live testbed upgrades and post-merge Validation Specs are [testbed hub verification plan](maintainers/testbed-hub-verification-plan.md). |
| [operations/](operations/fleet-operations-guide.md) | The fleet operations guide and the canary spoke. |
| [plan/](plan/axle-implementation-plan.md) | Implementation plans for platform work. A plan is not the runbook. The channel-agnostic Hub Admin Assistant chat layer is [HAA chat front door](plan/haa-chat-front-door-plan.md), the Open WebUI HAA delivery pilot is [HAA Open WebUI delivery pilot](plan/haa-openwebui-delivery-pilot-plan.md), and consolidating spoke, hub-agent, and HAA subscription sign-in, model selection, and failover under one Hub Pulse framework is [Unified model subscriptions & failover](plan/unified-model-subscriptions-plan.md). |
| [plans/](plans/pageforge-implementation-plan.md) | Older plan notes kept next to `plan/`. New plans go in `plan/`. |
| [prd/](prd/governance-policy-prd.md) | Product requirements. The PRD states the behavior; the skill and the runbook state how to do it. The coding-path factory is [Secure software factory](prd/secure-software-factory-prd.md). Its quality and delivery layer is the [Software factory module](prd/software-factory-module-prd.md). The lane for software that spoke agents build for end users is the [Spoke build lane](prd/spoke-build-lane-prd.md). The channel-agnostic Hub Admin Assistant chat layer is [HAA chat front door](prd/haa-chat-front-door-prd.md). The path a hub admin takes from no hub to day two, and what is missing on it, is the [Hub admin journey](prd/hub-admin-journey.md). The path of a capability request, from a spoke to an upstream issue and back, is the [Hub escalation lifecycle](prd/hub-escalation-lifecycle-prd.md). |
| [reviews/](reviews/pageforge-2-approach-audit.md) | Review notes on a design. |
| [routines/](routines/hub-admin/project-sweep.md) | Versioned hub-admin jobs. Each routine points at the skill that does the work. Schema: [hub-admin-routine.v1](routines/schema/hub-admin-routine.v1.json). |
| [runbooks/](runbooks/hub-agents.md) | Operator procedures: install, incidents, channels, [assistant commissioning](runbooks/hub-admin-assistant-commissioning.md), [spoke app engineering](runbooks/spoke-app-engineering.md), [runner-python derivative](runbooks/runner-python-derivative.md), and [issue coordination](runbooks/cross-deployment-issue-coordination.md). Hub-specific runbooks are under [runbooks/hub/](runbooks/hub/agent-heartbeat.md). |
| [skills/](skills/hub-admin/README.md) | Recipes loaded with `docs_read`. [Hub admin](skills/hub-admin/README.md), [hub agent](skills/hub-agent/spoke-verification/SKILL.md), [shared](skills/shared/project-sweep/SKILL.md), [spoke](skills/spoke/README.md). |
| [status/](status/2026-09-21-product-wiki.md) | Dated notes from a change. History, not the contract. |
| [templates/](templates/spoke-wiki/README.md) | Copy-ready shapes: content repos, fleet values, a spoke wiki, a site, a plan, a PRD. |

The default spoke persona charter (`AGENTS.md`) is not in this tree. It ships in the `spoke-base` pack. [Agent escalation](guides/agent-escalation.md) says what that charter should contain.

For contribution guidelines and DCO sign-off requirements, see [CONTRIBUTING.md](../CONTRIBUTING.md).
