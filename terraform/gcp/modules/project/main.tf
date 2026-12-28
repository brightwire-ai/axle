# Project baseline: API enablement, project-level org policy constraints,
# de-privileged default compute service account, and budget alerts.
#
# The project itself is created out of band (see envs/*/README.md, step 1):
# creating a project requires folder-level rights that the Terraform service
# account deliberately does not hold.

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  labels = merge(var.labels, {
    axle-component  = "project"
    axle-managed-by = "terraform"
  })

  # Boolean constraints enforced at the project level (plan 4.1).
  boolean_constraints = concat([
    "iam.disableServiceAccountKeyCreation",
    "compute.requireOsLogin",
    "storage.uniformBucketLevelAccess",
    "sql.restrictPublicIp",
    # Enforcing this constraint *disables* the automatic editor grant to
    # default service accounts in newly enabled services.
    "iam.automaticIamGrantsForDefaultServiceAccounts",
  ], var.extra_boolean_constraints)

  budget_channel_ids = [for c in google_monitoring_notification_channel.budget : c.id]
}

# ---------------------------------------------------------------------------
# APIs
# ---------------------------------------------------------------------------

resource "google_project_service" "apis" {
  for_each = toset(var.activate_apis)

  project = var.project_id
  service = each.value

  # Never disable APIs (or their dependents) on destroy; that is a
  # break-glass action, not a reconciliation step.
  disable_on_destroy         = false
  disable_dependent_services = false
}

# ---------------------------------------------------------------------------
# Default compute service account: strip roles/editor
# ---------------------------------------------------------------------------

resource "google_project_default_service_accounts" "deprivilege" {
  project = var.project_id
  action  = "DEPRIVILEGE"
  # If this resource is destroyed, leave the SA de-privileged.
  restore_policy = "NONE"

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------------------
# Org policy constraints at project level
# ---------------------------------------------------------------------------

resource "google_org_policy_policy" "boolean" {
  for_each = var.enable_org_policies ? toset(local.boolean_constraints) : toset([])

  name   = "projects/${var.project_id}/policies/${each.value}"
  parent = "projects/${var.project_id}"

  spec {
    rules {
      enforce = "TRUE"
    }
  }

  depends_on = [google_project_service.apis]
}

# compute.vmExternalIpAccess is a list constraint: deny all values.
resource "google_org_policy_policy" "vm_external_ip_access" {
  count = var.enable_org_policies ? 1 : 0

  name   = "projects/${var.project_id}/policies/compute.vmExternalIpAccess"
  parent = "projects/${var.project_id}"

  spec {
    rules {
      deny_all = "TRUE"
    }
  }

  depends_on = [google_project_service.apis]
}

# ---------------------------------------------------------------------------
# Budget alerts (plan 4.1: 500 / 1500 / 3000 per month)
# One budget per alert amount so that each threshold is a standalone alert
# and can be edited or removed independently.
# ---------------------------------------------------------------------------

resource "google_monitoring_notification_channel" "budget" {
  for_each = var.billing_account == null ? toset([]) : toset(var.budget_notification_emails)

  project      = var.project_id
  display_name = "axle budget alerts (${each.value})"
  type         = "email"

  labels = {
    email_address = each.value
  }

  user_labels = local.labels

  depends_on = [google_project_service.apis]
}

resource "google_billing_budget" "monthly" {
  for_each = var.billing_account == null ? {} : { for a in var.budget_alert_amounts : tostring(a) => a }

  billing_account = var.billing_account
  display_name    = "axle-${var.project_id}-monthly-${each.key}"

  budget_filter {
    projects               = ["projects/${data.google_project.this.number}"]
    calendar_period        = "MONTH"
    credit_types_treatment = "INCLUDE_ALL_CREDITS"
  }

  amount {
    specified_amount {
      currency_code = var.budget_currency_code
      units         = tostring(each.value)
    }
  }

  # Alert when actual spend crosses the amount, and when the forecast does.
  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "CURRENT_SPEND"
  }

  threshold_rules {
    threshold_percent = 1.0
    spend_basis       = "FORECASTED_SPEND"
  }

  all_updates_rule {
    monitoring_notification_channels = local.budget_channel_ids
    # Billing account admins/users are still notified by default.
    disable_default_iam_recipients = length(local.budget_channel_ids) > 0 ? var.budget_disable_default_recipients : false
  }

  depends_on = [google_project_service.apis]
}
