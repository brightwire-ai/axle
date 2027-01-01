# Installing Axle

Start with the public path. The customer admin installs from the exported snapshot and the public registry
`ghcr.io/brightwire-ai/axle`, with anonymous pull and no vendor credential. The [launch test](launch-test.md) is that
path: the steps, the exact pass criteria, and the evidence template. It follows the
[Azure hub install](../runbooks/azure-hub-install.md). A release read token is only for a private mirror.
`SOURCE_USERNAME` and `SOURCE_PASSWORD` stay unset on the public path. Generic pack source is public in this repository
under [`packs/`](../../packs/README.md) (`packs/spoke-base`, `packs/hub`, `packs/hub-customer`, and `packs/departments`).
Signed generic pack OCI publication from the release workflow is still pending (#433; `tools/release/public-allowlist.txt`
allowlists `packs/hub` and `packs/spoke-base`). The runbook's `hubPack` repository examples keep `example-vendor/...`
placeholders until signed generic pack publication is wired. Private tenant packs stay outside this repository as
`tenants/<slug>/` and layer on a chosen Axle revision's `spoke-base`
([Azure hub install](../runbooks/azure-hub-install.md#64-tenant-packs),
[Pack authoring](../runbooks/pack-authoring.md#5-composition-extends)).

The supported target for a customer installation is Azure (PRD `docs/prd/azure-enterprise-deployment-prd.md`). A vendor
hub on GCP was installed by hand ([Argo CD bootstrap](../runbooks/argocd-bootstrap.md)).

| Read | For |
|---|---|
| [Launch test](launch-test.md) | the public path from the exported snapshot: steps, pass criteria, evidence template (commands, tool versions, duration, failures, secrets removed). Start here |
| [Azure hub install](../runbooks/azure-hub-install.md) | the runbook (v2, 2026-10-28): preflight checklist, measured day-0 timeline, prerequisites, every person step with its owner, Terraform, seat access, the fleet repository, the install workflow, the first spoke, tenant packs, release adoption, day two, troubleshooting. The launch test follows this page |
| [Generic packs](../../packs/README.md) | the public generic agent pack source (`spoke-base`, `hub`, `hub-customer`, `departments`), schemas, and pack tools |
| [Pack authoring](../runbooks/pack-authoring.md) | authoring, composing (`extends` / `composes`), validating, signing, and adopting agent packs |
| [Azure foundation](../runbooks/azure-foundation.md) | the Terraform reference: what the root creates, outputs, release import, edge, Keycloak, secrets on Azure |
| [Azure cost standard](../runbooks/azure-cost-standard.md) | the one customer cost profile (`cost_profile = "small"`). Hub admins adopt it and report deltas on an issue |
| [Cloud power inventory](../runbooks/cloud-power-inventory.md) | the support matrix and the read-only inventory of what an installation could pause |
| `terraform/azure/envs/_template/README.md` | the Terraform root itself: profiles, human steps, bootstrap order, known retries |
| [Fleet template](../../fleet-template/README.md) | what the generated fleet repository contains, which files the customer owns, every Terraform output and the value it becomes |
| [Install steps](../../fleet-template/tools/install/README.md) | the scripts the `install` and `adopt-release` workflows run, one per step |
| [Conformance](../../tools/conformance/README.md) | the checks that define "installed": what each proves, what it needs, why it SKIPs |
| [Install verification](../../deploy/verify/README.md) | the card checks the hub admin assistant runs on the customer VM (`deploy/verify/run.mjs`). A card with a verify id stays open until those checks pass |
| [MSP access](../runbooks/msp-access.md) | what Brightwire can and cannot see; issues, the outbound installation status, time-boxed hub-admin access |
| [Mail on Exchange Online](../runbooks/mail-exchange-online.md) | the mail provider on an Azure installation, and what is not built yet |
| [Release and deploy](../architecture/release-and-deploy.md) | how a release reaches the customer registry and the fleet pins |
| [Identity and roles](../architecture/identity-and-roles.md) | Keycloak realms, the Entra hub realm, people and service identities |

The Terraform CI checks (`azure validate`) and the per-release ephemeral install test are in
[Terraform from GitHub Actions](../runbooks/terraform-ci.md). `ci/doc_lint.py` keeps the install runbook and the
Terraform reference in step with `terraform/azure/envs/_template/outputs.tf` and the chart values.
