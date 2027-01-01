# modules/sql

Creates the shared Cloud SQL PostgreSQL 16 regional HA instance (private IP, PITR, IAM auth, TLS only) and an optional MySQL 8 instance.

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
| google-beta | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google-beta_google_project_service_identity.sqladmin](https://registry.terraform.io/providers/hashicorp/google-beta/latest/docs/resources/google_project_service_identity) | resource |
| [google_kms_crypto_key_iam_member.sqladmin](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/kms_crypto_key_iam_member) | resource |
| [google_sql_database_instance.mysql](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/sql_database_instance) | resource |
| [google_sql_database_instance.postgres](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/sql_database_instance) | resource |
| [google_sql_user.postgres_iam](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/sql_user) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| network\_self\_link | VPC self link with an existing Private Service Access peering. | `string` | n/a | yes |
| project\_id | Project that hosts the instances. | `string` | n/a | yes |
| region | Region for the instances (same as the cluster). | `string` | n/a | yes |
| backup\_location | Backup location (region or multi-region such as us). Null lets Cloud SQL choose. | `string` | `null` | no |
| backup\_start\_time | Daily backup window start (HH:MM, UTC). | `string` | `"02:00"` | no |
| deletion\_protection | Deletion protection (Terraform and API). | `bool` | `true` | no |
| disk\_size\_gb | Initial disk size in GB (autoresize is on). | `number` | `20` | no |
| enable\_mysql | Create the optional MySQL 8 instance (Akaunting, Ghost). | `bool` | `false` | no |
| encryption\_key\_name | Optional CMEK resource ID for both instances (must be in the same region). Null uses Google-managed encryption. | `string` | `null` | no |
| labels | User labels applied to instances. | `map(string)` | `{}` | no |
| maintenance\_window | Maintenance window: day 1-7 (Monday=1), hour 0-23 UTC. | ```object({ day = number hour = number })``` | ```{ "day": 7, "hour": 4 }``` | no |
| mysql\_availability\_type | ZONAL or REGIONAL for MySQL. | `string` | `"ZONAL"` | no |
| mysql\_extra\_flags | Additional MySQL database flags. | ```list(object({ name = string value = string }))``` | `[]` | no |
| mysql\_instance\_name | MySQL instance name. | `string` | `"axle-mysql"` | no |
| mysql\_tier | Machine tier for MySQL (axle-mysql, Books/Akaunting). db-g1-small is a shared-core machine with 1.7 GB RAM and no Cloud SQL SLA. October 2026 memory p95 on db-custom-1-3840 was about 790 MB. Rollback is db-custom-1-3840, which restarts the instance again. axle-pg uses postgres\_tier and stays REGIONAL. | `string` | `"db-g1-small"` | no |
| pitr\_days | Transaction log retention for point-in-time recovery (1-7 for Postgres). | `number` | `7` | no |
| postgres\_availability\_type | ZONAL or REGIONAL for axle-pg. REGIONAL adds a standby in a second zone (about double the vCPU and RAM cost); ZONAL relies on automated backups and point-in-time recovery. | `string` | `"REGIONAL"` | no |
| postgres\_extra\_flags | Additional Postgres database flags. | ```list(object({ name = string value = string }))``` | `[]` | no |
| postgres\_iam\_service\_accounts | Service account emails to create as CLOUD\_IAM\_SERVICE\_ACCOUNT users on the Postgres instance (Control API, tenant SAs). | `list(string)` | `[]` | no |
| postgres\_instance\_name | Postgres instance name. Cloud SQL names cannot be reused for about a week after deletion. | `string` | `"axle-pg"` | no |
| postgres\_tier | Machine tier for Postgres. | `string` | `"db-custom-2-7680"` | no |
| retained\_backups | Number of daily automated backups to retain. | `number` | `14` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| mysql\_connection\_name | MySQL connection name (null when disabled). |
| mysql\_private\_ip | MySQL private IP (null when disabled). |
| postgres\_connection\_name | Postgres connection name (project:region:instance) for the Cloud SQL proxy. |
| postgres\_iam\_users | IAM database users created. |
| postgres\_instance\_name | Postgres instance name. |
| postgres\_private\_ip | Postgres private IP address. |
| postgres\_self\_link | Postgres instance self link. |
<!-- END_TF_DOCS -->
