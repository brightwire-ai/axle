variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics) carried by every resource name."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "location" {
  description = "Azure region for the resource groups."
  type        = string
}

variable "subscription_id" {
  description = "Subscription id (GUID) the budget is attached to."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F-]{36}$", var.subscription_id))
    error_message = "subscription_id must be a GUID."
  }
}

variable "tags" {
  description = "Tags applied to every resource group (the plane tag is added per group)."
  type        = map(string)
  default     = {}
}

variable "budget_amount" {
  description = "Monthly subscription budget in the billing currency. null skips the budget."
  type        = number
  default     = null

  validation {
    condition     = var.budget_amount == null || try(var.budget_amount > 0, false)
    error_message = "budget_amount must be positive or null."
  }
}

variable "budget_emails" {
  description = "Recipients of budget alerts. Empty sends to the subscription Owner role instead."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for e in var.budget_emails : can(regex("^[^@\\s]+@[^@\\s]+$", e))])
    error_message = "budget_emails must be e-mail addresses."
  }
}

variable "budget_actual_thresholds" {
  description = "Percentages of budget_amount at which actual spend alerts."
  type        = list(number)
  default     = [50, 80, 100]

  validation {
    condition     = alltrue([for t in var.budget_actual_thresholds : t > 0 && t <= 1000])
    error_message = "Thresholds are percentages between 0 and 1000."
  }
}

variable "budget_forecast_threshold" {
  description = "Percentage of budget_amount at which forecast spend alerts. null disables the forecast alert."
  type        = number
  default     = 100
}

variable "budget_start_date" {
  description = "Budget start (first day of a month, RFC 3339, e.g. 2026-11-01T00:00:00Z). null uses the current month on first apply; later changes are ignored."
  type        = string
  default     = null

  validation {
    condition     = var.budget_start_date == null || can(regex("^[0-9]{4}-[0-9]{2}-01T00:00:00Z$", var.budget_start_date))
    error_message = "budget_start_date must be the first day of a month at 00:00:00Z."
  }
}
