# Axle Terraform

Infrastructure foundation for an Axle hub across both GCP (`gcp/`) and Azure
(`azure/`). Both cloud trees share parallel module boundaries and layering rules
so the fleet and charts stay cloud-agnostic.

```
terraform/
  README.md
  Makefile                  fmt / validate / validate-azure / test-azure / plan / docs targets
  .terraform-docs.yml
  gcp/
    modules/
      cloudbuild-events/    cloud-builds Pub/Sub topic and pull subscription for the Control API release catalog
      cloudrun-render/      optional scale-to-zero Cloud Run render service (render-api + Gotenberg sidecar, internal ingress)
      dns/                  Cloud DNS delegated public zone + records
      edge/                 shared L7 edge: static IPv4, Google-managed certificates, Certificate Manager map, DNS records
      gke/                  Autopilot regional private cluster, Binary Authorization, node SA
      identities/           GSAs, Workload Identity bindings, scoped IAM (ADR-001)
      kms/                  keyring, per-tenant CMEK, hub CMEKs, cosign signing key
      logging-exclusions/   filter definitions for Google-managed _Default Cloud Logging sink exclusions (outputs only; no resources)
      network/              VPC, GKE subnet + secondary ranges, Cloud NAT, PSA, firewall baseline
      project/              APIs, project-level org policies, default SA de-privilege, budgets
      registry/             Artifact Registry repositories for container images and OCI Helm charts with cleanup policies
      roster-slugs/         resolves live tenant slugs from tenant_slugs or a fleet roster.yaml file (outputs only; no resources)
      secrets/              Secret Manager containers (names only, convention-checked)
      sql/                  Cloud SQL Postgres 16 HA (+ optional MySQL 8), private IP, IAM auth
      storage/              per-tenant and hub buckets, CMEK, versioning, audit retention
      workstation/          break-glass VM: no external IP, Shielded, OS Login, IAP only
  azure/
    README.md               Azure foundation overview and module index
    modules/                AKS, networking, identities, Key Vault, storage, Postgres, MySQL, DNS, edge, ACR, Foundry, observability, hibernation, Entra, subscription
    envs/
      _template/            root composition, sizing profiles, bootstrap/ for the state account, mocked-provider tests
```

`gcp/` currently ships only `modules/`; no GCP environment root ships in this
repository. Operators supply their own GCP environment root outside this tree
(a GCP environment root template is tracked in
[#407](https://github.com/brightwire-ai/axle/issues/407)).

## Rules that CI enforces on this tree

- No secret values. Secret Manager resources are containers only.
- No tenant slugs, no tenant hostnames, no legacy project IDs (layering law).
  Everything environment-specific is a variable; `*.example.tfvars` use
  neutral placeholders (`axle-example`, `axle.example.com`).
- No `roles/editor`, `roles/owner`, `roles/container.admin` or project-wide
  `roles/secretmanager.admin` on any identity. `modules/identities` fails the
  plan if one appears.
- No `0.0.0.0/0` SSH or RDP. IAP TCP forwarding to the `workstation` tag only.
- Labels: GCP label keys cannot contain `/`, so the Kubernetes labels
  `axle.dev/component` and `axle.dev/tenant` become `axle-component` and
  `axle-tenant` on cloud resources.

See [azure/README.md](azure/README.md) for Azure's parallel rules and
`axle-plane` / `axle-tenant` tag conventions.

## Usage

```sh
make fmt                                       # terraform fmt -recursive
make validate                                  # init -backend=false + validate for GCP modules (+ gcp/envs/$(ENV) if ENV is set)
make validate-azure                            # init -backend=false + validate for Azure modules and envs/_template
make test-azure                                # offline mocked-provider plan tests for Azure sizing profiles
make plan ENV=<env>                            # plan an operator-supplied GCP root under gcp/envs/<env>/ (none ship here)
make docs                                      # terraform-docs for GCP modules, if installed
make docs MODULES=azure/envs/_template/bootstrap/  # regenerate Azure bootstrap README via MODULES override
```

For a working root composition and bootstrap order shipped in this repository,
see [azure/envs/_template/README.md](azure/envs/_template/README.md) and
[azure/envs/_template/bootstrap/README.md](azure/envs/_template/bootstrap/README.md).
Plan and apply from GitHub Actions is [docs/runbooks/terraform-ci.md](../docs/runbooks/terraform-ci.md) (off until `terraform_runner_workflows` is set).

## Provider pins

Terraform `>= 1.6, < 2.0`. GCP modules pin `hashicorp/google` and
`hashicorp/google-beta` `>= 8.0, < 9.0`. Azure modules declare
`hashicorp/azurerm` `>= 4.0, < 5.0` (`foundry`: `>= 4.55, < 5.0`) and
`hashicorp/azuread` `>= 3.0, < 4.0`, while the Azure template root
(`azure/envs/_template/`, and `bootstrap/` for `azurerm`) pins `~> 4.0` and
`~> 3.0` (see [azure/README.md](azure/README.md)). Environment roots commit
`.terraform.lock.hcl`; modules do not carry lock files.
