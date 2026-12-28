variable "project_id" {
  description = "Project that hosts the keyring."
  type        = string
}

variable "location" {
  description = "KMS location. Use the same region as the buckets it protects (CMEK must be co-located with the bucket location)."
  type        = string
}

variable "keyring_name" {
  description = "Keyring name."
  type        = string
  default     = "axle"
}

variable "tenant_slugs" {
  description = "Tenant slugs; one CMEK named tenant-<slug> is created per entry."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for s in var.tenant_slugs : can(regex("^[a-z][a-z0-9-]{1,22}$", s))])
    error_message = "Tenant slugs must be 2-23 chars of lowercase letters, digits and hyphens, starting with a letter (so that tenant-<slug> fits a 30-char service account ID)."
  }
}

variable "hub_key_names" {
  description = "Hub CMEK names; one key named hub-<name> is created per entry. The storage module expects one per hub bucket."
  type        = list(string)
  default     = ["backups", "audit", "catalog-mirror", "tfstate"]
}

variable "rotation_period" {
  description = "Automatic rotation period for symmetric keys (seconds with 's' suffix). Default 90 days."
  type        = string
  default     = "7776000s"

  validation {
    condition     = can(regex("^[0-9]+s$", var.rotation_period))
    error_message = "rotation_period must be a duration in seconds, e.g. 7776000s."
  }
}

variable "protection_level" {
  description = "SOFTWARE or HSM."
  type        = string
  default     = "SOFTWARE"

  validation {
    condition     = contains(["SOFTWARE", "HSM"], var.protection_level)
    error_message = "protection_level must be SOFTWARE or HSM."
  }
}

variable "create_signing_key" {
  description = "Create the EC P-256 asymmetric signing key used by cosign and the Binary Authorization attestor."
  type        = bool
  default     = true
}

variable "signing_key_name" {
  description = "Name of the signing key."
  type        = string
  default     = "cosign"
}

variable "labels" {
  description = "Labels applied to keys."
  type        = map(string)
  default     = {}
}
