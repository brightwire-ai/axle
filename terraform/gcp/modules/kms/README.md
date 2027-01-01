# modules/kms

Creates the Cloud KMS keyring, per-tenant and hub symmetric CMEKs (with `prevent_destroy`), and the asymmetric signing key used by cosign and Binary Authorization.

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
| [google_kms_crypto_key.hub](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key) | resource |
| [google_kms_crypto_key.signing](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key) | resource |
| [google_kms_crypto_key.tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key) | resource |
| [google_kms_key_ring.this](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_key_ring) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| location | KMS location. Use the same region as the buckets it protects (CMEK must be co-located with the bucket location). | `string` | n/a | yes |
| project\_id | Project that hosts the keyring. | `string` | n/a | yes |
| create\_signing\_key | Create the EC P-256 asymmetric signing key used by cosign and the Binary Authorization attestor. | `bool` | `true` | no |
| hub\_key\_names | Hub CMEK names; one key named hub-<name> is created per entry. The storage module expects one per hub bucket. | `list(string)` | ```[ "backups", "audit", "catalog-mirror", "tfstate" ]``` | no |
| keyring\_name | Keyring name. | `string` | `"axle"` | no |
| labels | Labels applied to keys. | `map(string)` | `{}` | no |
| protection\_level | SOFTWARE or HSM. | `string` | `"SOFTWARE"` | no |
| rotation\_period | Automatic rotation period for symmetric keys (seconds with 's' suffix). Default 90 days. | `string` | `"7776000s"` | no |
| signing\_key\_name | Name of the signing key. | `string` | `"cosign"` | no |
| tenant\_slugs | Tenant slugs; one CMEK named tenant-<slug> is created per entry. | `list(string)` | `[]` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| hub\_key\_ids | Map hub key name => CMEK resource ID. |
| keyring\_id | Keyring resource ID. |
| signing\_key\_algorithm | Algorithm of the signing key version. |
| signing\_key\_id | Signing key resource ID (null when disabled). |
| signing\_key\_public\_pem | PEM public key of the signing key version 1, null when disabled. |
| signing\_key\_version\_name | Resource name of signing key version 1 (projects/.../cryptoKeyVersions/1), null when disabled. |
| tenant\_key\_ids | Map slug => CMEK resource ID. |
<!-- END_TF_DOCS -->
