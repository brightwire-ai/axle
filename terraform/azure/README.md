# Axle Terraform: Azure

Foundation for installing Axle in a customer's Azure subscription (Azure enterprise deployment plan,
unit 13). Parallel to `../gcp/`: same module boundaries where the clouds allow, same layering rules.

```
azure/
  modules/
    subscription/   plane resource groups, monthly budget
    network/        VNet, subnets (nodes, postgres, mysql, private-endpoints, agc), NSG, NAT or LB egress IP, private DNS
    aks/            AKS (Free|Standard), workload identity, CNI Overlay + Cilium, Entra RBAC, system + workload pools
    identities/     managed identities + federated credentials per KSA, GitHub OIDC identities, all data-plane RBAC
    keyvault/       platform, admin and per-tenant vaults (PRD D6)
    storage/        one account, hub + tenant containers, WORM on audit, lifecycle, optional CMK
    postgres/       Flexible Server 16 (+ extra servers), extensions, password in Key Vault
    mysql/          Flexible Server 8.0 for Books
    dns/            delegated public zone + edge records
    edge/           Application Gateway for Containers or the NGINX Gateway Fabric public IP
    registry/       ACR (Standard|Premium), cache rules
    foundry/        AIServices resource + Azure OpenAI deployments + llm-proxy role
    observability/  Log Analytics (daily cap), container insights rule (interval, streams), action group
    hibernation/    opt-in Logic App outside the cluster: pause and resume AKS and flexible servers
  envs/
    _template/      root composition, profiles, bootstrap/ for the state account, mocked-provider tests
```

Rules (as for `gcp/`):

- No tenant slugs, customer hostnames, subscription ids or secrets in `.tf` files. Real values live in the
  git-ignored `terraform.tfvars` / `backend.hcl`; examples use `example.com` and zero GUIDs.
- Modules take explicit arguments; only `envs/_template/main.tf` knows the `small` / `standard` sizing profiles and the opt-in `cost_profile` (`default` or `small`). `cost_profile = "default"` leaves the sizing profile unchanged. The customer standard is `docs/runbooks/azure-cost-standard.md`.
- Tags: Azure tag names cannot contain `/`, so `axle.dev/plane` and `axle.dev/tenant` are `axle-plane` and
  `axle-tenant` on cloud resources.
- No identity gets Owner, User Access Administrator or a subscription-wide data role; `terraform-ci` gets
  Contributor on two resource groups only.

Usage from `terraform/`: `make validate-azure`, `make test-azure`, `make fmt`. Bootstrap order, profiles and
costs: `envs/_template/README.md`. Runbook: `docs/runbooks/azure-foundation.md`.

Provider pins: Terraform `>= 1.6, < 2.0`; `hashicorp/azurerm ~> 4.0`, `hashicorp/azuread ~> 3.0` (read-only
client config), `hashicorp/random`. Roots commit `.terraform.lock.hcl`; modules do not.
