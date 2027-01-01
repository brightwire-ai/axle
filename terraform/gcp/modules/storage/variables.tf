variable "project_id" {
  description = "Project that owns the buckets."
  type        = string
}

variable "location" {
  description = "Bucket location (region). Must match the KMS key location."
  type        = string
}

variable "bucket_prefix" {
  description = "Globally unique prefix for bucket names: <prefix>-<slug>-<purpose> and <prefix>-hub-<name>. Usually the project ID."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{2,30}[a-z0-9]$", var.bucket_prefix))
    error_message = "bucket_prefix must be 4-32 lowercase alphanumeric/hyphen characters."
  }
}

variable "tenant_slugs" {
  description = "Tenant slugs to create buckets for."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "Tenant slugs must be 2-23 chars of lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "retained_tenant_slugs" {
  description = "Retired tenants (no longer in tenant_slugs) whose backups and audit buckets stay: the bucket and its CMEK grant to the GCS agent are kept, no tenant GSA role is granted, and the backup_retention_days age rule is dropped (no new backups arrive, so the last ones are kept). Same keys (<slug>/<purpose>) as when the tenant was live, so moving a slug here from tenant_slugs is a no-op for those buckets."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.retained_tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "Retained tenant slugs must match ^[a-z][a-z0-9-]{1,22}$."
  }
}

variable "retained_tenant_purposes" {
  description = "Bucket purposes kept for a retained tenant. backups holds its last state and module dumps; audit is retention-locked and cannot be deleted before its retention ends anyway."
  type        = list(string)
  default     = ["backups", "audit"]

  validation {
    condition     = alltrue([for p in var.retained_tenant_purposes : contains(["docs", "datasets", "dashboards", "filemanager", "backups", "audit"], p)])
    error_message = "retained_tenant_purposes must be tenant purposes."
  }
}

variable "tenant_purposes" {
  description = "Bucket purposes created per tenant."
  type        = list(string)
  default     = ["docs", "datasets", "dashboards", "filemanager", "backups", "audit"]

  validation {
    condition     = contains(var.tenant_purposes, "audit") && contains(var.tenant_purposes, "backups")
    error_message = "tenant_purposes must include at least audit and backups (PRD S8, section 20)."
  }
}

variable "tenant_extra_bucket_purposes" {
  description = "Map slug => extra bucket purposes for that tenant only (a module's own bucket, e.g. [\"documenso\"]), named <prefix>-<slug>-<purpose> with the tenant CMEK and the same versioning, lifecycle and soft delete. Not part of tenant_bucket_names: the tenant GSA gets no role on them; the module's own identity is granted in the env."
  type        = map(list(string))
  default     = {}

  validation {
    condition     = alltrue(flatten([for s, ps in var.tenant_extra_bucket_purposes : [for p in ps : can(regex("^[a-z][a-z0-9-]{1,20}$", p))]]))
    error_message = "Extra purposes must be 2-21 lowercase letters, digits and hyphens."
  }
}

variable "tenant_bucket_cors" {
  description = "Map \"<slug>/<purpose>\" => CORS rules for that tenant bucket (browser uploads and downloads through presigned URLs)."
  type = map(list(object({
    origins          = list(string)
    methods          = list(string)
    response_headers = list(string)
    max_age_seconds  = number
  })))
  default = {}
}

variable "hub_bucket_names" {
  description = "Hub bucket purposes."
  type        = list(string)
  default     = ["audit", "backups", "catalog-mirror", "tfstate"]
}

variable "tenant_kms_key_ids" {
  description = "Map slug => CMEK resource ID (kms module tenant_key_ids)."
  type        = map(string)
  default     = {}
}

variable "hub_kms_key_ids" {
  description = "Map hub bucket name => CMEK resource ID (kms module hub_key_ids)."
  type        = map(string)
  default     = {}
}

variable "hub_bucket_retention" {
  description = "Retention policy per hub bucket beyond the audit default (audit keeps audit_retention_days / lock_audit_retention): days and locked. The chat-backups hub bucket (the daily pg_dump of the hub chat database) sets 365 days. IRREVERSIBLE: a locked policy can only be extended, and the bucket cannot be deleted until every object has aged out of it — locking is an operator decision, never a Terraform default, so every entry ships locked = false."
  type = map(object({
    days   = number
    locked = bool
  }))
  default = {}

  validation {
    condition     = alltrue([for r in var.hub_bucket_retention : r.days >= 1])
    error_message = "hub_bucket_retention days must be at least 1."
  }
}

variable "audit_retention_days" {
  description = "Retention policy on audit buckets, in days."
  type        = number
  default     = 400

  validation {
    condition     = var.audit_retention_days >= 30
    error_message = "audit_retention_days must be at least 30."
  }
}

variable "lock_audit_retention" {
  description = "Lock the audit retention policy. IRREVERSIBLE: a locked policy can only be extended and the bucket cannot be deleted until every object has aged out."
  type        = bool
  default     = false
}

variable "max_noncurrent_versions" {
  description = "Keep at most this many noncurrent versions per object."
  type        = number
  default     = 10
}

variable "tfstate_noncurrent_versions" {
  description = "Noncurrent versions to keep in the tfstate bucket."
  type        = number
  default     = 50
}

variable "noncurrent_version_days" {
  description = "Delete noncurrent versions older than this many days (tenant buckets)."
  type        = number
  default     = 90
}

variable "backup_retention_days" {
  description = "Live objects under the backup prefixes in backups buckets become noncurrent after this many days (data contracts ask for 90; set in tfvars). Versioning and the noncurrent-version rules are unchanged."
  type        = number
  default     = 30

  validation {
    condition     = var.backup_retention_days >= 1
    error_message = "backup_retention_days must be at least 1."
  }
}

variable "backup_lifecycle_prefixes" {
  description = "Object prefixes (relative to <slug>/ or <hub_backup_prefix>/) that the backups lifecycle rule ages out: module pre-upgrade dumps and sidecar state snapshots."
  type        = list(string)
  default     = ["modules/", "state-"]
}

variable "hub_backup_prefix" {
  description = "Top-level prefix the hub writes under in the hub backups bucket (the hub's slug)."
  type        = string
  default     = "hub"
}

variable "soft_delete_days" {
  description = "Soft-delete retention in days (7-90)."
  type        = number
  default     = 14

  validation {
    condition     = var.soft_delete_days >= 7 && var.soft_delete_days <= 90
    error_message = "soft_delete_days must be between 7 and 90."
  }
}

variable "force_destroy" {
  description = "Allow Terraform to delete non-empty buckets. Keep false outside disposable environments."
  type        = bool
  default     = false
}

variable "labels" {
  description = "Labels applied to buckets."
  type        = map(string)
  default     = {}
}
