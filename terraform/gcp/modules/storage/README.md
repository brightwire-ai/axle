# modules/storage

Creates CMEK-encrypted, versioned GCS buckets with uniform bucket-level access and public access prevention for each tenant and hub plane, including audit retention policies and backup lifecycle rules.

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
| [google_kms_crypto_key_iam_member.gcs](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_storage_bucket.hub](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket) | resource |
| [google_storage_bucket.tenant](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/storage_bucket) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| bucket\_prefix | Globally unique prefix for bucket names: <prefix>-<slug>-<purpose> and <prefix>-hub-<name>. Usually the project ID. | `string` | n/a | yes |
| location | Bucket location (region). Must match the KMS key location. | `string` | n/a | yes |
| project\_id | Project that owns the buckets. | `string` | n/a | yes |
| audit\_retention\_days | Retention policy on audit buckets, in days. | `number` | `400` | no |
| backup\_lifecycle\_prefixes | Object prefixes (relative to <slug>/ or <hub\_backup\_prefix>/) that the backups lifecycle rule ages out: module pre-upgrade dumps and sidecar state snapshots. | `list(string)` | ```[ "modules/", "state-" ]``` | no |
| backup\_retention\_days | Live objects under the backup prefixes in backups buckets become noncurrent after this many days (data contracts ask for 90; set in tfvars). Versioning and the noncurrent-version rules are unchanged. | `number` | `30` | no |
| force\_destroy | Allow Terraform to delete non-empty buckets. Keep false outside disposable environments. | `bool` | `false` | no |
| hub\_backup\_prefix | Top-level prefix the hub writes under in the hub backups bucket (the hub's slug). | `string` | `"hub"` | no |
| hub\_bucket\_names | Hub bucket purposes. | `list(string)` | ```[ "audit", "backups", "catalog-mirror", "tfstate" ]``` | no |
| hub\_bucket\_retention | Retention policy per hub bucket beyond the audit default (audit keeps audit\_retention\_days / lock\_audit\_retention): days and locked. The chat-backups hub bucket (the daily pg\_dump of the hub chat database) sets 365 days. IRREVERSIBLE: a locked policy can only be extended, and the bucket cannot be deleted until every object has aged out of it — locking is an operator decision, never a Terraform default, so every entry ships locked = false. | ```map(object({ days = number locked = bool }))``` | `{}` | no |
| hub\_kms\_key\_ids | Map hub bucket name => CMEK resource ID (kms module hub\_key\_ids). | `map(string)` | `{}` | no |
| labels | Labels applied to buckets. | `map(string)` | `{}` | no |
| lock\_audit\_retention | Lock the audit retention policy. IRREVERSIBLE: a locked policy can only be extended and the bucket cannot be deleted until every object has aged out. | `bool` | `false` | no |
| max\_noncurrent\_versions | Keep at most this many noncurrent versions per object. | `number` | `10` | no |
| noncurrent\_version\_days | Delete noncurrent versions older than this many days (tenant buckets). | `number` | `90` | no |
| retained\_tenant\_purposes | Bucket purposes kept for a retained tenant. backups holds its last state and module dumps; audit is retention-locked and cannot be deleted before its retention ends anyway. | `list(string)` | ```[ "backups", "audit" ]``` | no |
| retained\_tenant\_slugs | Retired tenants (no longer in tenant\_slugs) whose backups and audit buckets stay: the bucket and its CMEK grant to the GCS agent are kept, no tenant GSA role is granted, and the backup\_retention\_days age rule is dropped (no new backups arrive, so the last ones are kept). Same keys (<slug>/<purpose>) as when the tenant was live, so moving a slug here from tenant\_slugs is a no-op for those buckets. | `list(string)` | `[]` | no |
| soft\_delete\_days | Soft-delete retention in days (7-90). | `number` | `14` | no |
| tenant\_bucket\_cors | Map "<slug>/<purpose>" => CORS rules for that tenant bucket (browser uploads and downloads through presigned URLs). | ```map(list(object({ origins = list(string) methods = list(string) response_headers = list(string) max_age_seconds = number })))``` | `{}` | no |
| tenant\_extra\_bucket\_purposes | Map slug => extra bucket purposes for that tenant only (a module's own bucket, e.g. ["documenso"]), named <prefix>-<slug>-<purpose> with the tenant CMEK and the same versioning, lifecycle and soft delete. Not part of tenant\_bucket\_names: the tenant GSA gets no role on them; the module's own identity is granted in the env. | `map(list(string))` | `{}` | no |
| tenant\_kms\_key\_ids | Map slug => CMEK resource ID (kms module tenant\_key\_ids). | `map(string)` | `{}` | no |
| tenant\_purposes | Bucket purposes created per tenant. | `list(string)` | ```[ "docs", "datasets", "dashboards", "filemanager", "backups", "audit" ]``` | no |
| tenant\_slugs | Tenant slugs to create buckets for. | `list(string)` | `[]` | no |
| tfstate\_noncurrent\_versions | Noncurrent versions to keep in the tfstate bucket. | `number` | `50` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| gcs\_service\_agent | GCS service agent email granted on the CMEKs. |
| hub\_bucket\_names | Map hub purpose => bucket name. |
| tenant\_bucket\_names | Map slug => (purpose => bucket name). |
| tenant\_bucket\_names\_flat | Map <slug>/<purpose> => bucket name. |
| tenant\_extra\_bucket\_names | Map <slug>/<purpose> => bucket name for tenant\_extra\_bucket\_purposes. |
| tfstate\_bucket\_name | Terraform state bucket name (null when not in hub\_bucket\_names). |
<!-- END_TF_DOCS -->
