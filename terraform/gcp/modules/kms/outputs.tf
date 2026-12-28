output "keyring_id" {
  description = "Keyring resource ID."
  value       = google_kms_key_ring.this.id
}

output "tenant_key_ids" {
  description = "Map slug => CMEK resource ID."
  value       = { for k, v in google_kms_crypto_key.tenant : k => v.id }
}

output "hub_key_ids" {
  description = "Map hub key name => CMEK resource ID."
  value       = { for k, v in google_kms_crypto_key.hub : k => v.id }
}

output "signing_key_id" {
  description = "Signing key resource ID (null when disabled)."
  value       = var.create_signing_key ? google_kms_crypto_key.signing[0].id : null
}

output "signing_key_version_name" {
  description = "Resource name of signing key version 1 (projects/.../cryptoKeyVersions/1), null when disabled."
  value       = var.create_signing_key ? data.google_kms_crypto_key_version.signing[0].name : null
}

output "signing_key_public_pem" {
  description = "PEM public key of the signing key version 1, null when disabled."
  value       = var.create_signing_key ? data.google_kms_crypto_key_version.signing[0].public_key[0].pem : null
}

output "signing_key_algorithm" {
  description = "Algorithm of the signing key version."
  value       = var.create_signing_key ? data.google_kms_crypto_key_version.signing[0].public_key[0].algorithm : null
}
