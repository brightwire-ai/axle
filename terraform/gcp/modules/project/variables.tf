variable "project_id" {
  description = "ID of the pre-created GCP project that hosts this Axle hub."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be 6-30 chars, lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "billing_account" {
  description = "Billing account ID (format XXXXXX-XXXXXX-XXXXXX) used for budget alerts. Set to null to skip budget creation (the project must already be linked to billing out of band)."
  type        = string
  default     = null

  validation {
    condition     = var.billing_account == null || can(regex("^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$", var.billing_account))
    error_message = "billing_account must look like 012345-6789AB-CDEF01 or be null."
  }
}

variable "activate_apis" {
  description = "APIs to enable explicitly on the project. Nothing else is enabled implicitly."
  type        = list(string)
  default = [
    "aiplatform.googleapis.com",
    "artifactregistry.googleapis.com",
    "billingbudgets.googleapis.com",
    "binaryauthorization.googleapis.com",
    "calendar-json.googleapis.com",
    "certificatemanager.googleapis.com",
    "cloudbuild.googleapis.com",
    "cloudkms.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "compute.googleapis.com",
    "container.googleapis.com",
    "containeranalysis.googleapis.com",
    "containersecurity.googleapis.com",
    "discoveryengine.googleapis.com",
    "dns.googleapis.com",
    "docs.googleapis.com",
    "drive.googleapis.com",
    "gmail.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "iap.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "orgpolicy.googleapis.com",
    "oslogin.googleapis.com",
    "pubsub.googleapis.com",
    "secretmanager.googleapis.com",
    "servicenetworking.googleapis.com",
    "serviceusage.googleapis.com",
    "sheets.googleapis.com",
    "slides.googleapis.com",
    "sqladmin.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ]

  validation {
    condition     = alltrue([for a in var.activate_apis : can(regex("^[a-z0-9-]+\\.googleapis\\.com$", a))])
    error_message = "Every entry in activate_apis must be a *.googleapis.com service name."
  }
}

variable "enable_org_policies" {
  description = "Manage project-level org policy constraints. Requires roles/orgpolicy.policyAdmin on the project. Disable only for the very first bootstrap apply if the role is not yet granted."
  type        = bool
  default     = true
}

variable "extra_boolean_constraints" {
  description = "Additional boolean org policy constraints to enforce at project level (e.g. compute.requireShieldedVm, compute.skipDefaultNetworkCreation)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for c in var.extra_boolean_constraints : can(regex("^[a-z]+\\.[A-Za-z]+$", c))])
    error_message = "Constraints must look like service.constraintName (e.g. compute.requireShieldedVm)."
  }
}

variable "budget_alert_amounts" {
  description = "Monthly spend amounts (in budget_currency_code) at which to alert. One budget is created per amount."
  type        = list(number)
  default     = [500, 1500, 3000]

  validation {
    condition     = alltrue([for a in var.budget_alert_amounts : a > 0 && floor(a) == a])
    error_message = "Budget amounts must be positive whole numbers."
  }
}

variable "budget_currency_code" {
  description = "ISO 4217 currency code for budgets. Must match the billing account currency."
  type        = string
  default     = "USD"

  validation {
    condition     = can(regex("^[A-Z]{3}$", var.budget_currency_code))
    error_message = "budget_currency_code must be a 3-letter ISO 4217 code."
  }
}

variable "budget_notification_emails" {
  description = "Email addresses that receive budget alerts via Cloud Monitoring notification channels."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.budget_notification_emails : can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", e))])
    error_message = "Every budget notification recipient must be an email address."
  }
}

variable "budget_disable_default_recipients" {
  description = "When notification emails are configured, stop also emailing billing-account IAM recipients."
  type        = bool
  default     = false
}

variable "labels" {
  description = "Labels applied to labelable resources in this module. GCP label keys cannot contain '/', so Axle uses axle-component / axle-tenant instead of axle.dev/*."
  type        = map(string)
  default     = {}
}
