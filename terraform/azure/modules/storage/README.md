# modules/storage

Creates one StorageV2 account `st<prefix><suffix>` (LRS by default, TLS 1.2, no public blob access, shared
keys disabled, versioning and 14-day soft delete on) and its containers.

| Containers | Names |
|---|---|
| Hub | `audit`, `backups`, `catalog-mirror`, `docs`, `dashboards`, `datasets` (+ `tfstate` when `tfstate_container_enabled`) |
| Per tenant | `<slug>-docs`, `<slug>-datasets`, `<slug>-dashboards`, `<slug>-filemanager`, `<slug>-backups`, `<slug>-audit` |

- Every `*-audit` container carries a time-based immutability policy (`audit_retention_days`, protected
  append writes allowed). It starts unlocked; set `audit_policy_locked = true` once the period is final
  (irreversible). Verify on the first apply that container-level WORM is accepted on the versioning-enabled
  account; if Azure refuses it, move to version-level immutability (account `immutability_policy`).
- Lifecycle: blobs in each `*-backups` container move to Cool after `backup_cool_after_days`; previous
  versions everywhere are deleted after `noncurrent_version_delete_days`.
- Firewall default Deny with `allowed_ip_ranges` (bare IPs, not `/32`) and `allowed_subnet_ids` (service
  endpoint; same-region Azure traffic never matches IP rules). Blob private endpoint when
  `private_endpoints_enabled`.
- Optional CMK (`cmk_enabled`): an RSA 3072 key `storage-cmk` with a rotation policy in `cmk_key_vault_id`
  and a user-assigned identity with Key Vault Crypto Service Encryption User. Default off.

`tfstate`: this root keeps its own state in the bootstrap account (`envs/_template/bootstrap`). The
optional container here is for other roots that want state next to the platform data.

Outputs: `account_name`, `account_id`, `primary_blob_endpoint`, `hub_container_names`/`_ids` (by purpose),
`tenant_container_names`/`_ids` (slug -> purpose).
