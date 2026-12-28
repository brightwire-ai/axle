# Cloud SQL: shared Postgres 16 (regional HA, private IP, PITR, IAM auth,
# TLS only) and an optional MySQL 8 instance for modules that need it
# (Akaunting, Ghost). Databases and roles per tenant are created by the
# Control API provisioning job, not here (plan 4.3).

locals {
  labels = merge(var.labels, {
    axle-component  = "sql"
    axle-managed-by = "terraform"
  })

  postgres_flags = concat([
    { name = "cloudsql.iam_authentication", value = "on" },
    { name = "log_connections", value = "on" },
    { name = "log_disconnections", value = "on" },
    { name = "log_min_duration_statement", value = "1000" },
  ], var.postgres_extra_flags)

  mysql_flags = concat([
    { name = "cloudsql_iam_authentication", value = "on" },
  ], var.mysql_extra_flags)

  cmek = var.encryption_key_name != null
}

# Cloud SQL service agent must be able to use the CMEK before an instance is
# created with encryption_key_name.
resource "google_project_service_identity" "sqladmin" {
  provider = google-beta
  count    = local.cmek ? 1 : 0

  project = var.project_id
  service = "sqladmin.googleapis.com"
}

resource "google_kms_crypto_key_iam_member" "sqladmin" {
  count = local.cmek ? 1 : 0

  crypto_key_id = var.encryption_key_name
  role          = "roles/cloudkms.cryptoKeyEncrypterDecrypter"
  member        = google_project_service_identity.sqladmin[0].member
}

# ---------------------------------------------------------------------------
# Postgres 16
# ---------------------------------------------------------------------------

resource "google_sql_database_instance" "postgres" {
  project             = var.project_id
  name                = var.postgres_instance_name
  region              = var.region
  database_version    = "POSTGRES_16"
  deletion_protection = var.deletion_protection
  encryption_key_name = var.encryption_key_name

  settings {
    tier              = var.postgres_tier
    edition           = "ENTERPRISE"
    availability_type = var.postgres_availability_type
    disk_type         = "PD_SSD"
    disk_size         = var.disk_size_gb
    disk_autoresize   = true
    activation_policy = "ALWAYS"
    user_labels       = local.labels

    # Terraform-level protection in addition to the API flag.
    deletion_protection_enabled = var.deletion_protection

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.network_self_link
      ssl_mode                                      = "ENCRYPTED_ONLY"
      enable_private_path_for_google_cloud_services = true
      # PSA range name is not required here; the peering must already exist.
    }

    backup_configuration {
      enabled                        = true
      start_time                     = var.backup_start_time
      location                       = var.backup_location
      point_in_time_recovery_enabled = true
      transaction_log_retention_days = var.pitr_days

      backup_retention_settings {
        retained_backups = var.retained_backups
        retention_unit   = "COUNT"
      }
    }

    maintenance_window {
      day          = var.maintenance_window.day
      hour         = var.maintenance_window.hour
      update_track = "stable"
    }

    insights_config {
      query_insights_enabled  = true
      record_application_tags = true
      record_client_address   = false
    }

    dynamic "database_flags" {
      for_each = local.postgres_flags
      content {
        name  = database_flags.value.name
        value = database_flags.value.value
      }
    }
  }

  depends_on = [google_kms_crypto_key_iam_member.sqladmin]
}

# IAM database principals that must exist before the Control API can log in
# and provision per-tenant databases and roles. Passwords are never set:
# these are CLOUD_IAM_SERVICE_ACCOUNT users.
resource "google_sql_user" "postgres_iam" {
  for_each = toset(var.postgres_iam_service_accounts)

  project  = var.project_id
  instance = google_sql_database_instance.postgres.name
  # Cloud SQL IAM SA users are named without the .gserviceaccount.com suffix.
  name = trimsuffix(each.value, ".gserviceaccount.com")
  type = "CLOUD_IAM_SERVICE_ACCOUNT"
}

# ---------------------------------------------------------------------------
# Optional MySQL 8 (only when a MySQL-backed module is opted in)
# ---------------------------------------------------------------------------

resource "google_sql_database_instance" "mysql" {
  count = var.enable_mysql ? 1 : 0

  project             = var.project_id
  name                = var.mysql_instance_name
  region              = var.region
  database_version    = "MYSQL_8_0"
  deletion_protection = var.deletion_protection
  encryption_key_name = var.encryption_key_name

  # TODO(mysql): the API creates a root@% user with no password unless
  # root_password is set. Set it through the Control API provisioning job on
  # first boot (or drop the root user) -- never through a tfvars value.

  settings {
    tier              = var.mysql_tier
    edition           = "ENTERPRISE"
    availability_type = var.mysql_availability_type
    disk_type         = "PD_SSD"
    disk_size         = var.disk_size_gb
    disk_autoresize   = true
    activation_policy = "ALWAYS"
    user_labels       = local.labels

    deletion_protection_enabled = var.deletion_protection

    ip_configuration {
      ipv4_enabled                                  = false
      private_network                               = var.network_self_link
      ssl_mode                                      = "ENCRYPTED_ONLY"
      enable_private_path_for_google_cloud_services = true
    }

    backup_configuration {
      enabled                        = true
      binary_log_enabled             = true
      start_time                     = var.backup_start_time
      location                       = var.backup_location
      transaction_log_retention_days = var.pitr_days

      backup_retention_settings {
        retained_backups = var.retained_backups
        retention_unit   = "COUNT"
      }
    }

    maintenance_window {
      day          = var.maintenance_window.day
      hour         = var.maintenance_window.hour
      update_track = "stable"
    }

    dynamic "database_flags" {
      for_each = local.mysql_flags
      content {
        name  = database_flags.value.name
        value = database_flags.value.value
      }
    }
  }

  depends_on = [google_kms_crypto_key_iam_member.sqladmin]
}
