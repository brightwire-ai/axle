# envs/_template/bootstrap

Creates the Azure Storage account and `tfstate` container used as the remote Terraform backend for an Azure installation root (`../`). Run once with local state before initializing the main root (see [envs/_template/README.md](../README.md)).

The storage account is Entra-only (shared keys disabled), ZRS, versioned, soft-deleted (30 days), protected by a `CanNotDelete` lock, and restricted to `allowed_ip_ranges`.

To regenerate the reference tables below, run from `terraform/`:

```sh
make docs MODULES=azure/envs/_template/bootstrap/
```

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| azurerm | ~> 4.0 |

## Providers

| Name | Version |
| ---- | ------- |
| azurerm | ~> 4.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [azurerm_management_lock.tfstate](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/management_lock) | resource |
| [azurerm_resource_group.tfstate](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/resource_group) | resource |
| [azurerm_role_assignment.deployer](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/role_assignment) | resource |
| [azurerm_storage_account.tfstate](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/storage_account) | resource |
| [azurerm_storage_container.tfstate](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/storage_container) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| allowed\_ip\_ranges | Public IPs allowed through the state account firewall (bare IPs or CIDRs up to /30). Required and non-empty: the firewall denies every other source, and Entra auth is still required for the allowed ones. | `list(string)` | n/a | yes |
| name\_prefix | Must equal the main root's name\_prefix (3-6 lowercase alphanumerics). | `string` | n/a | yes |
| subscription\_id | Subscription id (GUID); same as the main root. | `string` | n/a | yes |
| tenant\_id | Entra tenant id (GUID); same as the main root. | `string` | n/a | yes |
| location | Region; must equal the main root's location. | `string` | `"eastus2"` | no |
| state\_key | Blob name of the main root's state (backend.hcl key). | `string` | `"axle/terraform.tfstate"` | no |
| tags | Tags on the state resource group and account. | `map(string)` | `{}` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| backend\_hcl | Contents for ../backend.hcl. |
| resource\_group\_name | State resource group. |
| state\_container\_id | State container resource id (main root variable terraform\_state\_container\_id, for terraform-ci). |
| storage\_account\_name | State storage account. |
<!-- END_TF_DOCS -->
