# modules/secrets

Creates Secret Manager secret containers only (no secret versions or values), validating secret names against the `tenant--*`, `platform--*`, and `admin--*` naming conventions.

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| google | >= 8.0.0, < 9.0.0 |
| google-beta | >= 8.0.0, < 9.0.0 |

## Providers

| Name | Version |
| ---- | ------- |
| google | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google_secret_manager_secret.this](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| project\_id | Project that hosts the secrets. | `string` | n/a | yes |
| annotations | Annotations applied to every secret (non-sensitive metadata only). | `map(string)` | `{}` | no |
| labels | Labels applied to secrets. | `map(string)` | `{}` | no |
| replica\_locations | Regions for user-managed replication. Null uses automatic replication. | `list(string)` | `null` | no |
| secret\_names | Secret IDs to create (containers only, no versions). Must follow the Axle naming convention: tenant--<slug>--<name>, int--<server>--<slug>--<name>, platform--<component>--<name>, admin--<NAME>. | `list(string)` | `[]` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| secret\_ids | Map secret name => full resource ID (projects/<project>/secrets/<name>). |
| secret\_names | Secret names created. |
<!-- END_TF_DOCS -->
