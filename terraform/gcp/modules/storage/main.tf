# GCS buckets: per tenant (docs, datasets, dashboards, filemanager, backups,
# audit) and hub (audit, backups, catalog-mirror, tfstate). Every bucket:
# CMEK, uniform access, versioning, public access prevention enforced.
# Audit buckets additionally carry a retention policy. Backups buckets age out
# live backup objects (<slug>/modules/..., <slug>/state-...; hub/... on the hub
# bucket) after backup_retention_days; versioning then keeps them as noncurrent
# versions until the existing noncurrent rules delete them.

locals {
  labels = merge(var.labels, {
    axle-component  = "storage"
    axle-managed-by = "terraform"
  })

  # Per-tenant purposes beyond tenant_purposes (a module's own bucket for one tenant, e.g.
  # documenso), same settings; not in tenant_bucket_names, so the tenant GSA gets no role on them.
  tenant_extra_pairs = [
    for x in flatten([
      for slug, purposes in var.tenant_extra_bucket_purposes : [
        for p in purposes : { slug = slug, purpose = p } if contains(var.tenant_slugs, slug) && !contains(var.tenant_purposes, p)
      ]
    ]) : [x.slug, x.purpose]
  ]

  # Retired tenants keep only these buckets (retained_tenant_slugs): same keys, so no destroy when a slug moves here.
  retained_pairs = tolist(setproduct(setsubtract(toset(var.retained_tenant_slugs), toset(var.tenant_slugs)), var.retained_tenant_purposes))

  tenant_buckets = {
    for pair in concat(tolist(setproduct(var.tenant_slugs, var.tenant_purposes)), local.tenant_extra_pairs, local.retained_pairs) :
    "${pair[0]}/${pair[1]}" => {
      slug    = pair[0]
      purpose = pair[1]
      name    = "${var.bucket_prefix}-${pair[0]}-${pair[1]}"
      kms_key = lookup(var.tenant_kms_key_ids, pair[0], null)
      audit   = pair[1] == "audit"
      # A retained (retired) tenant writes no new backups, so its last ones must not age out: no age rule.
      backup_prefixes = pair[1] == "backups" && !contains(var.retained_tenant_slugs, pair[0]) ? [
        for p in var.backup_lifecycle_prefixes : "${pair[0]}/${p}"
      ] : []
    }
  }

  hub_buckets = {
    for n in var.hub_bucket_names :
    n => {
      name    = "${var.bucket_prefix}-hub-${n}"
      kms_key = lookup(var.hub_kms_key_ids, n, null)
      audit   = n == "audit"
      tfstate = n == "tfstate"
      # Audit keeps its own knobs; any other hub bucket names its retention here
      # (chat-backups: 365 days, unlocked).
      retention = n == "audit" ? {
        days   = var.audit_retention_days
        locked = var.lock_audit_retention
      } : lookup(var.hub_bucket_retention, n, null)
      backup_prefixes = n == "backups" ? [
        for p in var.backup_lifecycle_prefixes : "${var.hub_backup_prefix}/${p}"
      ] : []
    }
  }

  # Keyed by static names so for_each is known at plan time even though the
  # key IDs themselves are created in the same apply.
  kms_keys_by_name = merge(
    { for slug in distinct(concat(var.tenant_slugs, var.retained_tenant_slugs)) : "tenant/${slug}" => var.tenant_kms_key_ids[slug] if contains(keys(var.tenant_kms_key_ids), slug) },
    { for n in var.hub_bucket_names : "hub/${n}" => var.hub_kms_key_ids[n] if contains(keys(var.hub_kms_key_ids), n) },
  )
}

data "google_storage_project_service_account" "gcs" {
  project = var.project_id
}

# The GCS service agent must be able to use each CMEK before a bucket is
# created with it.
resource "google_kms_crypto_key_iam_member" "gcs" {
  for_each = local.kms_keys_by_name

  crypto_key_id = each.value
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = data.google_storage_project_service_account.gcs.member
}

resource "google_storage_bucket" "tenant" {
  for_each = local.tenant_buckets

  project  = var.project_id
  name     = each.value.name
  location = var.location

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = var.force_destroy

  versioning {
    enabled = true
  }

  encryption {
    default_kms_key_name = each.value.kms_key
  }

  dynamic "retention_policy" {
    for_each = each.value.audit ? [1] : []
    content {
      retention_period = var.audit_retention_days * 86400
      is_locked        = var.lock_audit_retention
    }
  }

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      num_newer_versions = var.max_noncurrent_versions
      with_state         = "ARCHIVED"
    }
  }

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      days_since_noncurrent_time = var.noncurrent_version_days
      with_state                 = "ARCHIVED"
    }
  }


  # Backups: live objects under the backup prefixes become noncurrent after
  # backup_retention_days (with_state LIVE keeps the noncurrent-version rules
  # above as the only path to permanent deletion).
  dynamic "lifecycle_rule" {
    for_each = length(each.value.backup_prefixes) > 0 ? [1] : []
    content {
      action {
        type = "Delete"
      }
      condition {
        age            = var.backup_retention_days
        matches_prefix = each.value.backup_prefixes
        with_state     = "LIVE"
      }
    }
  }

  soft_delete_policy {
    retention_duration_seconds = var.soft_delete_days * 86400
  }

  # Browser access for modules that hand out presigned URLs (tenant_bucket_cors["<slug>/<purpose>"]).
  dynamic "cors" {
    for_each = lookup(var.tenant_bucket_cors, each.key, [])
    content {
      origin          = cors.value.origins
      method          = cors.value.methods
      response_header = cors.value.response_headers
      max_age_seconds = cors.value.max_age_seconds
    }
  }

  labels = merge(local.labels, {
    axle-tenant  = each.value.slug
    axle-purpose = each.value.purpose
  })

  lifecycle {
    precondition {
      condition     = length(setintersection(toset(var.retained_tenant_slugs), toset(var.tenant_slugs))) == 0
      error_message = "A slug is either live (tenant_slugs) or retained (retained_tenant_slugs), not both."
    }
    precondition {
      condition     = each.value.kms_key != null
      error_message = "No CMEK found for tenant ${each.value.slug}; pass tenant_kms_key_ids from the kms module."
    }
    precondition {
      condition     = length(each.value.name) <= 63
      error_message = "Bucket name ${each.value.name} exceeds 63 characters; shorten bucket_prefix."
    }
  }

  depends_on = [google_kms_crypto_key_iam_member.gcs]
}

resource "google_storage_bucket" "hub" {
  for_each = local.hub_buckets

  project  = var.project_id
  name     = each.value.name
  location = var.location

  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = var.force_destroy

  versioning {
    enabled = true
  }

  encryption {
    default_kms_key_name = each.value.kms_key
  }

  dynamic "retention_policy" {
    for_each = each.value.retention != null ? [1] : []
    content {
      retention_period = each.value.retention.days * 86400
      is_locked        = each.value.retention.locked
    }
  }

  # Plan 4.5: state bucket "with object locking". Object retention lets the
  # apply pipeline place a retain-until on state snapshots.
  enable_object_retention = each.value.tfstate

  lifecycle_rule {
    action {
      type = "Delete"
    }
    condition {
      num_newer_versions = each.value.tfstate ? var.tfstate_noncurrent_versions : var.max_noncurrent_versions
      with_state         = "ARCHIVED"
    }
  }


  # Backups: live objects under the backup prefixes become noncurrent after
  # backup_retention_days (with_state LIVE keeps the noncurrent-version rules
  # above as the only path to permanent deletion).
  dynamic "lifecycle_rule" {
    for_each = length(each.value.backup_prefixes) > 0 ? [1] : []
    content {
      action {
        type = "Delete"
      }
      condition {
        age            = var.backup_retention_days
        matches_prefix = each.value.backup_prefixes
        with_state     = "LIVE"
      }
    }
  }

  soft_delete_policy {
    retention_duration_seconds = var.soft_delete_days * 86400
  }

  labels = merge(local.labels, {
    axle-tenant  = "hub"
    axle-purpose = each.key
  })

  lifecycle {
    precondition {
      condition     = each.value.kms_key != null
      error_message = "No CMEK found for hub bucket ${each.key}; pass hub_kms_key_ids from the kms module (hub_key_names must include ${each.key})."
    }
    precondition {
      condition     = length(each.value.name) <= 63
      error_message = "Bucket name ${each.value.name} exceeds 63 characters; shorten bucket_prefix."
    }
  }

  depends_on = [google_kms_crypto_key_iam_member.gcs]
}
