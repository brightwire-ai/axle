# Axle Terraform

Infrastructure foundation for an Axle hub (implementation plan, Phase 2).
GCP only in v1; the module boundaries are chosen so an AKS port replaces
`gcp/` without touching the fleet or charts.

```
terraform/
  README.md
  Makefile                  fmt / validate / plan / docs targets
  .terraform-docs.yml
  gcp/
    modules/
      project/       APIs, project-level org policies, default SA de-privilege, budgets
      network/       VPC, GKE subnet + secondary ranges, Cloud NAT, PSA, firewall baseline
      gke/           Autopilot regional private cluster, Binary Authorization, node SA
      sql/           Cloud SQL Postgres 16 HA (+ optional MySQL 8), private IP, IAM auth
      kms/           keyring, per-tenant CMEK, hub CMEKs, cosign signing key
      storage/       per-tenant and hub buckets, CMEK, versioning, audit retention
      identities/    GSAs, Workload Identity bindings, scoped IAM (ADR-001)
      dns/           Cloud DNS delegated zone + records
      workstation/   break-glass VM: no external IP, Shielded, OS Login, IAP only
      secrets/       Secret Manager containers (names only, convention-checked)
    envs/
      example-cloud/   root composition + bootstrap for the state bucket
```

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

## Usage

```sh
make fmt        # terraform fmt -recursive
make validate   # init -backend=false + validate for every module and env
make plan ENV=example-cloud
make docs       # terraform-docs, if installed
```

Bootstrap order for a new hub is in `gcp/envs/example-cloud/README.md`.
Plan and apply from GitHub Actions is `docs/runbooks/terraform-ci.md` (off until `terraform_runner_workflows` is set).

## Provider pins

Terraform `>= 1.6, < 2.0`; `hashicorp/google` and `hashicorp/google-beta`
`>= 8.0, < 9.0` in modules, `~> 8.3` in the root. The root's
`.terraform.lock.hcl` is committed; modules do not carry lock files.
