variable "project_id" {
  description = "Project that owns the Artifact Registry repositories."
  type        = string
}

variable "location" {
  description = "Repository location (region)."
  type        = string
}

variable "repositories" {
  description = <<-EOT
    Docker-format repositories (container images and OCI Helm charts), keyed by
    repository id. Each entry names the tag patterns that may be deleted once
    older than `dev_retention_days` and the patterns that are always kept
    (release tags, cosign signature tags). Untagged manifests older than the
    retention are deleted in every repository.
  EOT
  type = map(object({
    description         = string
    delete_tag_prefixes = list(string)
    keep_tag_prefixes   = optional(list(string), [])
  }))
}

variable "dev_retention_days" {
  description = "Age after which untagged manifests and dev/drill tags are deleted."
  type        = number
  default     = 14

  validation {
    condition     = var.dev_retention_days >= 1 && var.dev_retention_days <= 365
    error_message = "dev_retention_days must be between 1 and 365."
  }
}

variable "keep_recent_versions" {
  description = "Most recent tagged versions of every package that are always kept, whatever their tag."
  type        = number
  default     = 5
}

variable "cleanup_dry_run" {
  description = <<-EOT
    When true the cleanup policies only log what they would delete (Cloud Audit
    Logs, method DeleteVersion with dry_run). Leave on for the first apply,
    review one daily cycle, then flip to false by PR.
  EOT
  type        = bool
  default     = true
}

variable "labels" {
  description = "Labels applied to every repository."
  type        = map(string)
  default     = {}
}
