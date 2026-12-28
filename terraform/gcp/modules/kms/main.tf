# Cloud KMS: one keyring, one symmetric CMEK per tenant, hub CMEKs, and an
# asymmetric signing key used by Cloud Build (cosign) and the Binary
# Authorization attestor.
#
# Keys carry prevent_destroy: destroying a CMEK makes every object encrypted
# with it unreadable. Remove a tenant by disabling/scheduling the key version
# for destruction out of band after its buckets are gone.

locals {
  labels = merge(var.labels, {
    axle-component  = "kms"
    axle-managed-by = "terraform"
  })
}

resource "google_kms_key_ring" "this" {
  project  = var.project_id
  name     = var.keyring_name
  location = var.location
}

resource "google_kms_crypto_key" "tenant" {
  for_each = toset(var.tenant_slugs)

  name            = "tenant-${each.value}"
  key_ring        = google_kms_key_ring.this.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = var.rotation_period

  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = var.protection_level
  }

  labels = merge(local.labels, { axle-tenant = each.value })

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_kms_crypto_key" "hub" {
  for_each = toset(var.hub_key_names)

  name            = "hub-${each.value}"
  key_ring        = google_kms_key_ring.this.id
  purpose         = "ENCRYPT_DECRYPT"
  rotation_period = var.rotation_period

  version_template {
    algorithm        = "GOOGLE_SYMMETRIC_ENCRYPTION"
    protection_level = var.protection_level
  }

  labels = merge(local.labels, { axle-tenant = "hub" })

  lifecycle {
    prevent_destroy = true
  }
}

# Asymmetric signing key for cosign (Cloud Build) and Binary Authorization.
resource "google_kms_crypto_key" "signing" {
  count = var.create_signing_key ? 1 : 0

  name     = var.signing_key_name
  key_ring = google_kms_key_ring.this.id
  purpose  = "ASYMMETRIC_SIGN"

  version_template {
    algorithm        = "EC_SIGN_P256_SHA256"
    protection_level = var.protection_level
  }

  labels = merge(local.labels, { axle-tenant = "hub" })

  lifecycle {
    prevent_destroy = true
  }
}

data "google_kms_crypto_key_version" "signing" {
  count = var.create_signing_key ? 1 : 0

  crypto_key = google_kms_crypto_key.signing[0].id
  version    = 1
}
