output "project_id" {
  description = "The project ID."
  value       = var.project_id
}

output "project_number" {
  description = "The numeric project number (used in IAM conditions and budget filters)."
  value       = data.google_project.this.number
}

output "enabled_apis" {
  description = "APIs enabled by this module."
  value       = [for s in google_project_service.apis : s.service]
}

output "enforced_constraints" {
  description = "Org policy constraints enforced at project level."
  value = concat(
    [for p in google_org_policy_policy.boolean : p.name],
    [for p in google_org_policy_policy.vm_external_ip_access : p.name],
  )
}

output "budget_names" {
  description = "Names of the budgets created."
  value       = [for b in google_billing_budget.monthly : b.name]
}
