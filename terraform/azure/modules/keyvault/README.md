# modules/keyvault

Creates the vaults of PRD D6.

| Vault | Name | Resource group |
|---|---|---|
| Platform | `kv-<prefix>-platform` | platform |
| Admin (break-glass) | `kv-<prefix>-admin` | platform |
| Tenant, per `tenant_slugs` entry | `kv-<prefix>-t-<first 8 hex of sha1(slug)>` | tenants |

All vaults: RBAC authorization, soft delete (90 days) and purge protection, firewall `default_action =
Deny` with `allowed_ip_ranges` and `allowed_subnet_ids`, public access off when private endpoints are on
(override with `public_network_access_enabled`). One private endpoint per vault when
`private_endpoints_enabled`.

The Terraform identity (`deployer_object_id`) gets Key Vault Administrator on every vault: it writes the
generated database passwords, the platform ones into the platform vault and each tenant's module database
passwords (`modules/postgres`, `modules/mysql`, plan unit A16d) into that tenant's vault. Everything else in a
tenant vault is written by the Control API (Secrets Officer, granted in `modules/identities`) and the fleet
install's tenants step (the installer identity, same module). The `*_key_vault_id(s)` outputs are available
only after the deployer's role exists.

Names are global. Two installations with the same `name_prefix` collide on the platform and admin vault
names, and purge protection keeps a deleted name reserved for the retention period.

Data-plane access during apply: Terraform writes secrets from wherever it runs. From outside the VNet put
the runner's egress IP in `allowed_ip_ranges` (and keep `public_network_access_enabled = true` on the
standard profile until applies move to an in-VNet runner).

Outputs: `platform_key_vault_{id,name,uri}`, `admin_key_vault_{id,name,uri}`,
`tenant_key_vault_{ids,names,uris}` (maps keyed by slug).
