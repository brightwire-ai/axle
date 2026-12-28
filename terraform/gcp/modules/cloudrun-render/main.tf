# Fleet render service on Cloud Run (docs/runbooks/hub-render-service.md).
#
# One service, two containers, matching the in-cluster pod: render-api receives traffic and
# Gotenberg listens on 127.0.0.1 only. A second Cloud Run service would publish Gotenberg or add
# another cold start. Min instances is 0. Ingress is internal, and the only invoker is the
# Control API service account. The runtime service account has secretAccessor on the
# public-key secret only: Cloud Run mounts that secret as the revision identity.
#
# The org policy iam.automaticIamGrantsForDefaultServiceAccounts is on, so the Cloud Run service
# agent does not receive Artifact Registry or Secret Manager access by itself. This module grants
# those two roles, scoped to the image repository and the one public-key secret.

locals {
  labels = merge(var.labels, {
    axle-component  = "render"
    axle-managed-by = "terraform"
  })

  # Private Google Access VIP (private.googleapis.com). Traffic from the hub subnet to these
  # addresses stays on the VPC, so Cloud Run classifies it as internal. The restricted VIP is
  # wrong here: this project uses it for VPC-eligible googleapis, and Workspace APIs 403 on it.
  private_google_vips = ["199.36.153.8", "199.36.153.9", "199.36.153.10", "199.36.153.11"]

  # Same flags as charts/axle-hub templates/render/render.yaml. args replace the image CMD;
  # tini stays the entrypoint and execs `gotenberg`.
  gotenberg_args = [
    "gotenberg",
    "--api-bind-ip=127.0.0.1",
    "--api-port=3000",
    "--api-timeout=60s",
    "--api-disable-download-from=true",
    "--chromium-disable-javascript=true",
    "--chromium-allow-list=^file:///tmp/.*",
    "--chromium-deny-list=^(?!file:///tmp/).*",
    "--chromium-max-concurrency=2",
    "--chromium-max-queue-size=16",
    "--chromium-auto-start=true",
    "--webhook-disable=true",
    "--prometheus-disable-collect=true",
    "--log-format=json",
  ]
}

resource "google_project_service" "run" {
  project = var.project_id
  service = "run.googleapis.com"

  disable_on_destroy         = false
  disable_dependent_services = false
}

# Created when the API is enabled. Pinning it makes the IAM grants below wait for the identity.
resource "google_project_service_identity" "run" {
  provider = google-beta
  project  = var.project_id
  service  = "run.googleapis.com"

  depends_on = [google_project_service.run]
}

resource "google_service_account" "runtime" {
  project      = var.project_id
  account_id   = "render"
  display_name = "Axle fleet render (Cloud Run runtime)"
  description  = "Identity of the fleet-render revision. No project roles: the container has no cloud API to call."
}

resource "google_artifact_registry_repository_iam_member" "service_agent" {
  project    = var.project_id
  location   = var.region
  repository = "axle-images"
  role       = "roles/artifactregistry.reader"
  member     = google_project_service_identity.run.member
}

resource "google_secret_manager_secret_iam_member" "service_agent" {
  project   = var.project_id
  secret_id = var.jwt_public_key_secret
  role      = "roles/secretmanager.secretAccessor"
  member    = google_project_service_identity.run.member
}

# Cloud Run checks the revision identity, not only the service agent, before it mounts
# the secret. This is the runtime account's only role, and it is this secret only.
resource "google_secret_manager_secret_iam_member" "runtime" {
  project   = var.project_id
  secret_id = var.jwt_public_key_secret
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}

resource "google_compute_subnetwork" "render" {
  project                  = var.project_id
  name                     = "${var.network_name}-render"
  region                   = var.region
  network                  = var.network_name
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true
  purpose                  = "PRIVATE"
  stack_type               = "IPV4_ONLY"
  description              = "Direct VPC NIC for the fleet render Cloud Run service. Egress is denied."

  log_config {
    aggregation_interval = "INTERVAL_5_MIN"
    flow_sampling        = var.flow_log_sampling
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

# Cloud NAT covers every subnet, so a route to the internet exists. This rule drops it.
# Image pulls and the secret mount are the Cloud Run service agent, not this NIC.
resource "google_compute_firewall" "deny_egress" {
  project     = var.project_id
  name        = "${var.network_name}-render-deny-egress"
  network     = var.network_name
  direction   = "EGRESS"
  priority    = 900
  description = "Fleet render Cloud Run: containers have no egress. Loopback is not subject to VPC firewall."

  target_tags        = ["axle-render"]
  destination_ranges = ["0.0.0.0/0"]

  deny {
    protocol = "all"
  }

  log_config {
    metadata = "EXCLUDE_ALL_METADATA"
  }
}

# GKE egress is Cloud NAT. A public run.app address would arrive as internet traffic and
# internal ingress would reject it. These zones make the hub resolve both URL shapes to the
# Private Google Access VIP, which Cloud Run treats as internal.
resource "google_dns_managed_zone" "run_app_a" {
  project     = var.project_id
  name        = "${var.network_name}-run-app-a"
  dns_name    = "a.run.app."
  description = "Private Google Access for Cloud Run URLs of the form *.a.run.app (managed by Terraform)"
  visibility  = "private"
  labels      = local.labels

  private_visibility_config {
    networks {
      network_url = var.network_self_link
    }
  }
}

resource "google_dns_record_set" "run_app_a" {
  project      = var.project_id
  managed_zone = google_dns_managed_zone.run_app_a.name
  name         = "*.a.run.app."
  type         = "A"
  ttl          = 300
  rrdatas      = local.private_google_vips
}

resource "google_dns_managed_zone" "run_app_region" {
  project     = var.project_id
  name        = "${var.network_name}-run-app-region"
  dns_name    = "${var.region}.run.app."
  description = "Private Google Access for Cloud Run URLs of the form *.REGION.run.app (managed by Terraform)"
  visibility  = "private"
  labels      = local.labels

  private_visibility_config {
    networks {
      network_url = var.network_self_link
    }
  }
}

resource "google_dns_record_set" "run_app_region" {
  project      = var.project_id
  managed_zone = google_dns_managed_zone.run_app_region.name
  name         = "*.${var.region}.run.app."
  type         = "A"
  ttl          = 300
  rrdatas      = local.private_google_vips
}

resource "google_cloud_run_v2_service" "render" {
  project             = var.project_id
  name                = "fleet-render"
  location            = var.region
  deletion_protection = var.deletion_protection
  ingress             = "INGRESS_TRAFFIC_INTERNAL_ONLY"
  labels              = local.labels

  # invoker_iam_disabled stays false: Cloud Run checks roles/run.invoker.
  description = "Fleet render service (render-api + Gotenberg). Scale to zero. Internal ingress."

  scaling {
    min_instance_count = 0
    max_instance_count = var.max_instances
  }

  template {
    # Bumped when the revision identity gained secretAccessor, so an existing failed
    # revision is replaced after that grant.
    annotations = {
      "axle.dev/render-secret-access" = "runtime-subnet26"
    }

    scaling {
      min_instance_count = 0
      max_instance_count = var.max_instances
    }

    timeout                          = "300s"
    max_instance_request_concurrency = 2
    service_account                  = google_service_account.runtime.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"

    vpc_access {
      egress = "ALL_TRAFFIC"
      network_interfaces {
        network    = var.network_name
        subnetwork = google_compute_subnetwork.render.name
        tags       = ["axle-render"]
      }
    }

    containers {
      name  = "render-api"
      image = var.render_api_image

      ports {
        name           = "http1"
        container_port = 8080
      }

      # Cloud Run injects PORT from container_port and rejects a user-supplied PORT.
      # render-api reads PORT and defaults to 8080 (services/render/src/main.js).
      env {
        name  = "RENDER_JWT_PUBLIC_KEYS_FILE"
        value = "/etc/render/keys/public.pem"
      }
      env {
        name  = "GOTENBERG_URL"
        value = "http://127.0.0.1:3000"
      }
      env {
        name  = "RENDER_CONCURRENCY"
        value = "2"
      }
      env {
        name  = "RENDER_TENANT_CONCURRENCY"
        value = "1"
      }
      env {
        name  = "RENDER_RESERVE_INTERACTIVE"
        value = "1"
      }
      env {
        name  = "RENDER_QUEUE_MAX"
        value = "32"
      }
      env {
        name  = "RENDER_TENANT_QUEUE_MAX"
        value = "8"
      }
      env {
        name  = "RENDER_QUEUE_WAIT_MS"
        value = "30000"
      }
      env {
        name  = "RENDER_MERMAID_TIMEOUT_MS"
        value = "30000"
      }
      env {
        name  = "RENDER_HTML_TIMEOUT_MS"
        value = "60000"
      }
      env {
        name  = "RENDER_PREVIEW_MAX_PAGES"
        value = "10"
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "2Gi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      volume_mounts {
        name       = "tmp"
        mount_path = "/tmp"
      }
      volume_mounts {
        name       = "jwt"
        mount_path = "/etc/render/keys"
      }

      startup_probe {
        initial_delay_seconds = 0
        timeout_seconds       = 5
        period_seconds        = 10
        failure_threshold     = 24
        http_get {
          path = "/readyz"
          port = 8080
        }
      }

      liveness_probe {
        timeout_seconds   = 5
        period_seconds    = 30
        failure_threshold = 3
        http_get {
          path = "/healthz"
          port = 8080
        }
      }
    }

    containers {
      name  = "gotenberg"
      image = var.gotenberg_image
      args  = local.gotenberg_args

      resources {
        limits = {
          cpu    = "1"
          memory = "2Gi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }

      volume_mounts {
        name       = "gotenberg-tmp"
        mount_path = "/tmp"
      }
      volume_mounts {
        name       = "gotenberg-home"
        mount_path = "/home/gotenberg"
      }
    }

    volumes {
      name = "tmp"
      empty_dir {
        medium     = "MEMORY"
        size_limit = "512Mi"
      }
    }
    volumes {
      name = "gotenberg-tmp"
      empty_dir {
        medium     = "MEMORY"
        size_limit = "512Mi"
      }
    }
    volumes {
      name = "gotenberg-home"
      empty_dir {
        medium     = "MEMORY"
        size_limit = "64Mi"
      }
    }
    # Cloud Run rejects mounts under /dev, so there is no /dev/shm volume. Gotenberg 8.21+
    # already passes --disable-dev-shm-usage, and render-api does the same (CHROMIUM_ARGS).
    # Both write that scratch on the memory-backed /tmp volumes above.
    volumes {
      name = "jwt"
      secret {
        secret = var.jwt_public_key_secret
        items {
          version = "latest"
          path    = "public.pem"
        }
      }
    }
  }

  depends_on = [
    google_project_service.run,
    google_artifact_registry_repository_iam_member.service_agent,
    google_secret_manager_secret_iam_member.service_agent,
    google_secret_manager_secret_iam_member.runtime,
    google_compute_firewall.deny_egress,
  ]
}

resource "google_cloud_run_v2_service_iam_member" "invoker" {
  project  = var.project_id
  location = var.region
  name     = google_cloud_run_v2_service.render.name
  role     = "roles/run.invoker"
  member   = var.invoker_member
}
