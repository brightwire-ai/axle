# Artifact Registry repositories for Axle: container images (cosign-signed,
# pinned by digest in the fleet) and OCI Helm charts (dev channel
# 0.0.0-dev.<UTC ts>, docs/runbooks/chart-publishing.md).
#
# Cleanup (status doc 2026-09-21 "Deferred"): untagged manifests and the
# timestamped dev / drill tags are deleted after `dev_retention_days`; release
# tags, cosign signature tags (`sha256-<digest>.sig`) and the most recent
# `keep_recent_versions` of every package are kept. Keep policies win over
# delete policies in Artifact Registry, so a pinned release can never be
# removed by the dev sweep. `cleanup_dry_run` starts true: the first apply only
# logs.
#
# Both repositories were created by hand on 2026-09-20; the env imports them
# (envs/example-cloud/imports.tf) so Terraform owns them from here on.

locals {
  labels = merge(var.labels, {
    axle-component  = "registry"
    axle-managed-by = "terraform"
  })

  retention = "${var.dev_retention_days * 24 * 60 * 60}s"
}

resource "google_artifact_registry_repository" "repo" {
  for_each = var.repositories

  project       = var.project_id
  location      = var.location
  repository_id = each.key
  description   = each.value.description
  format        = "DOCKER"
  mode          = "STANDARD_REPOSITORY"
  labels        = local.labels

  cleanup_policy_dry_run = var.cleanup_dry_run

  # Release tags and signatures: never swept.
  dynamic "cleanup_policies" {
    for_each = length(each.value.keep_tag_prefixes) > 0 ? [1] : []
    content {
      id     = "keep-release-and-signature-tags"
      action = "KEEP"
      condition {
        tag_state    = "TAGGED"
        tag_prefixes = each.value.keep_tag_prefixes
      }
    }
  }

  # Safety net: the newest tagged versions of each package stay whatever they are called.
  cleanup_policies {
    id     = "keep-recent-versions"
    action = "KEEP"
    most_recent_versions {
      keep_count = var.keep_recent_versions
    }
  }

  # Dev channel and drill tags older than the retention.
  cleanup_policies {
    id     = "delete-dev-tags"
    action = "DELETE"
    condition {
      tag_state    = "TAGGED"
      tag_prefixes = each.value.delete_tag_prefixes
      older_than   = local.retention
    }
  }

  # Manifests nothing points at any more (overwritten tags, superseded indexes).
  cleanup_policies {
    id     = "delete-untagged"
    action = "DELETE"
    condition {
      tag_state  = "UNTAGGED"
      older_than = local.retention
    }
  }
}
