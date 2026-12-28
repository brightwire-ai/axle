# Subscription baseline: one resource group per plane and a monthly budget.
#
# TODO (not required for unit 13): azurerm_subscription_policy_assignment for the
# customer's baseline initiative (allowed locations = var.location, required tags,
# deny public IPs outside rg-<prefix>-network). Leave it to the customer's landing
# zone when they have one; AKS already runs Azure Policy (modules/aks).

locals {
  groups = {
    network  = "network"
    platform = "platform"
    data     = "data"
    tenants  = "tenants"
  }

  budget_contact_roles = length(var.budget_emails) == 0 ? ["Owner"] : []
}

resource "azurerm_resource_group" "this" {
  for_each = local.groups

  name     = "rg-${var.name_prefix}-${each.key}"
  location = var.location
  tags     = merge(var.tags, { "axle-plane" = each.value })
}

resource "azurerm_consumption_budget_subscription" "this" {
  count = var.budget_amount == null ? 0 : 1

  name            = "budget-${var.name_prefix}-monthly"
  subscription_id = "/subscriptions/${var.subscription_id}"
  amount          = var.budget_amount
  time_grain      = "Monthly"

  time_period {
    start_date = coalesce(var.budget_start_date, formatdate("YYYY-MM-01'T'00:00:00Z", timestamp()))
  }

  dynamic "notification" {
    for_each = toset(var.budget_actual_thresholds)
    content {
      enabled        = true
      threshold      = notification.value
      threshold_type = "Actual"
      operator       = "GreaterThanOrEqualTo"
      contact_emails = var.budget_emails
      contact_roles  = local.budget_contact_roles
    }
  }

  dynamic "notification" {
    for_each = var.budget_forecast_threshold == null ? [] : [var.budget_forecast_threshold]
    content {
      enabled        = true
      threshold      = notification.value
      threshold_type = "Forecasted"
      operator       = "GreaterThanOrEqualTo"
      contact_emails = var.budget_emails
      contact_roles  = local.budget_contact_roles
    }
  }

  lifecycle {
    # start_date defaults to timestamp(); never move it after creation.
    ignore_changes = [time_period]
  }
}
