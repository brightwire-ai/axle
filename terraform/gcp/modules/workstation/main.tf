# Break-glass workstation: one small VM, no external IP, Shielded VM with
# Secure Boot, OS Login (2FA), reachable only through IAP TCP forwarding
# (firewall rule in the network module keyed on the `workstation` tag).
# Service account holds only log/metric writer.

locals {
  labels = merge(var.labels, {
    axle-component  = "workstation"
    axle-managed-by = "terraform"
  })

  sa_roles = [
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
  ]
}

resource "google_service_account" "workstation" {
  project      = var.project_id
  account_id   = var.service_account_id
  display_name = "Axle break-glass workstation"
  description  = "Attached to the workstation VM. Logging and metrics only; humans authenticate as themselves via OS Login and gcloud auth login."
}

resource "google_project_iam_member" "workstation" {
  for_each = toset(local.sa_roles)

  project = var.project_id
  role    = each.value
  member  = google_service_account.workstation.member
}

resource "google_compute_instance" "workstation" {
  project      = var.project_id
  name         = var.name
  zone         = var.zone
  machine_type = var.machine_type

  deletion_protection       = var.deletion_protection
  allow_stopping_for_update = true
  can_ip_forward            = false

  tags = [var.network_tag]

  boot_disk {
    auto_delete = true
    initialize_params {
      image  = var.image
      size   = var.disk_size_gb
      type   = "pd-balanced"
      labels = local.labels
    }
  }

  network_interface {
    subnetwork         = var.subnetwork_self_link
    subnetwork_project = var.project_id
    # No access_config block => no external IP (also denied by org policy).
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email  = google_service_account.workstation.email
    scopes = ["https://www.googleapis.com/auth/cloud-platform"]
  }

  metadata = {
    enable-oslogin         = "TRUE"
    enable-oslogin-2fa     = "TRUE"
    block-project-ssh-keys = "TRUE"
    serial-port-enable     = "FALSE"
    enable-osconfig        = "TRUE"
  }

  metadata_startup_script = templatefile("${path.module}/startup.sh.tftpl", {
    terraform_version = var.terraform_version
  })

  scheduling {
    automatic_restart   = true
    on_host_maintenance = "MIGRATE"
  }

  labels = local.labels

  lifecycle {
    # The startup script is idempotent; do not recreate the VM on edits.
    ignore_changes = [metadata_startup_script]
  }
}

# Humans who may open an IAP tunnel to this instance.
resource "google_iap_tunnel_instance_iam_member" "tunnel" {
  for_each = toset(var.iap_tunnel_members)

  project  = var.project_id
  zone     = var.zone
  instance = google_compute_instance.workstation.name
  role     = "roles/iap.tunnelResourceAccessor"
  member   = each.value
}

# OS Login on this instance only (instance-level grant, not project-wide),
# plus the serviceAccountUser grant OS Login requires on the VM's SA.
resource "google_compute_instance_iam_member" "oslogin" {
  for_each = toset(var.oslogin_admin_members)

  project       = var.project_id
  zone          = var.zone
  instance_name = google_compute_instance.workstation.name
  role          = "roles/compute.osAdminLogin"
  member        = each.value
}

resource "google_service_account_iam_member" "oslogin_sa_user" {
  for_each = toset(var.oslogin_admin_members)

  service_account_id = google_service_account.workstation.name
  role               = "roles/iam.serviceAccountUser"
  member             = each.value
}
