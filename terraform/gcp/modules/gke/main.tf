# GKE Autopilot, regional, private nodes, restricted control plane, Dataplane
# V2, Workload Identity, REGULAR channel, Binary Authorization in enforce
# mode, Gateway API, and a dedicated least-privilege node service account.

locals {
  labels = merge(var.labels, {
    axle-component  = "gke"
    axle-managed-by = "terraform"
  })

  workload_pool = "${var.project_id}.svc.id.goog"

  node_sa_roles = [
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/monitoring.viewer",
    "roles/stackdriver.resourceMetadata.writer",
    "roles/autoscaling.metricsWriter",
    "roles/artifactregistry.reader",
  ]

  manage_attestor = var.manage_binauthz_policy && var.binauthz_default_rule == "REQUIRE_ATTESTATION"
}

# ---------------------------------------------------------------------------
# Node service account (Autopilot lets us set it via auto_provisioning_defaults)
# ---------------------------------------------------------------------------

resource "google_service_account" "nodes" {
  project      = var.project_id
  account_id   = var.node_service_account_id
  display_name = "Axle GKE node service account"
  description  = "Runs GKE Autopilot nodes for ${var.cluster_name}. Logging/monitoring/registry read only."
}

resource "google_project_iam_member" "nodes" {
  for_each = toset(local.node_sa_roles)

  project = var.project_id
  role    = each.value
  member  = google_service_account.nodes.member
}

# ---------------------------------------------------------------------------
# Cluster
# ---------------------------------------------------------------------------

resource "google_container_cluster" "this" {
  provider = google-beta

  project  = var.project_id
  name     = var.cluster_name
  location = var.region

  enable_autopilot    = true
  deletion_protection = var.deletion_protection

  network    = var.network_self_link
  subnetwork = var.subnet_self_link

  # Autopilot always uses Dataplane V2; stated explicitly for auditors.
  datapath_provider = "ADVANCED_DATAPATH"

  networking_mode = "VPC_NATIVE"

  ip_allocation_policy {
    cluster_secondary_range_name  = var.pods_range_name
    services_secondary_range_name = var.services_range_name
    stack_type                    = "IPV4"
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = var.enable_private_endpoint
    master_ipv4_cidr_block  = var.master_ipv4_cidr_block

    master_global_access_config {
      enabled = false
    }
  }

  # Only the listed CIDRs (workstation egress, Cloud Build pool) may reach the
  # control plane endpoint. Google public IP ranges are explicitly excluded.
  master_authorized_networks_config {
    gcp_public_cidrs_access_enabled = false

    dynamic "cidr_blocks" {
      for_each = var.master_authorized_networks
      content {
        cidr_block   = cidr_blocks.value.cidr_block
        display_name = cidr_blocks.value.display_name
      }
    }
  }

  release_channel {
    channel = var.release_channel
  }

  workload_identity_config {
    workload_pool = local.workload_pool
  }

  binary_authorization {
    evaluation_mode = var.binauthz_evaluation_mode
  }

  gateway_api_config {
    channel = "CHANNEL_STANDARD"
  }

  # Control-plane component logs are not collected. Metrics for the API server,
  # controller manager and scheduler stay in monitoring_config below.
  logging_config {
    enable_components = var.logging_components
  }

  monitoring_config {
    enable_components = var.monitoring_components

    managed_prometheus {
      enabled = true
    }
  }

  security_posture_config {
    mode               = "BASIC"
    vulnerability_mode = "VULNERABILITY_BASIC"
  }

  cost_management_config {
    enabled = true
  }

  cluster_autoscaling {
    auto_provisioning_defaults {
      service_account = google_service_account.nodes.email
      oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]
    }
  }

  maintenance_policy {
    recurring_window {
      start_time = var.maintenance_window.start_time
      end_time   = var.maintenance_window.end_time
      recurrence = var.maintenance_window.recurrence
    }
  }

  resource_labels = local.labels

  depends_on = [google_project_iam_member.nodes]
}

# ---------------------------------------------------------------------------
# Binary Authorization: project singleton policy + attestor
#
# TODO(binauthz): validate the attestor public-key wiring against the real
# cosign/Cloud Build signing flow before switching a cluster to enforce with
# REQUIRE_ATTESTATION. Until images are signed, set binauthz_default_rule =
# "ALWAYS_ALLOW" (the cluster flag stays PROJECT_SINGLETON_POLICY_ENFORCE so
# the switch is a policy change, not a cluster change).
# ---------------------------------------------------------------------------

resource "google_container_analysis_note" "attestor" {
  count = local.manage_attestor ? 1 : 0

  project = var.project_id
  name    = "${var.cluster_name}-attestor-note"

  attestation_authority {
    hint {
      human_readable_name = "Axle release attestor"
    }
  }
}

resource "google_binary_authorization_attestor" "release" {
  count = local.manage_attestor ? 1 : 0

  project = var.project_id
  name    = "${var.cluster_name}-release"

  attestation_authority_note {
    note_reference = google_container_analysis_note.attestor[0].name

    public_keys {
      # Attestor key IDs for KMS-backed keys use the //cloudkms URI form.
      id = "//cloudkms.googleapis.com/v1/${var.attestor_signing_key_version_name}"

      pkix_public_key {
        public_key_pem      = var.attestor_signing_key_public_pem
        signature_algorithm = var.attestor_signing_key_algorithm
      }
    }
  }

  lifecycle {
    precondition {
      condition     = var.attestor_signing_key_version_name != null && var.attestor_signing_key_public_pem != null
      error_message = "REQUIRE_ATTESTATION needs attestor_signing_key_version_name and attestor_signing_key_public_pem (from the kms module)."
    }
  }
}

resource "google_binary_authorization_policy" "project" {
  count = var.manage_binauthz_policy ? 1 : 0

  project = var.project_id

  global_policy_evaluation_mode = "ENABLE"

  # System images that GKE itself runs and that we cannot sign.
  dynamic "admission_whitelist_patterns" {
    for_each = toset(var.binauthz_whitelist_patterns)
    content {
      name_pattern = admission_whitelist_patterns.value
    }
  }

  default_admission_rule {
    evaluation_mode  = var.binauthz_default_rule
    enforcement_mode = "ENFORCED_BLOCK_AND_AUDIT_LOG"

    require_attestations_by = local.manage_attestor ? [google_binary_authorization_attestor.release[0].name] : null
  }
}
