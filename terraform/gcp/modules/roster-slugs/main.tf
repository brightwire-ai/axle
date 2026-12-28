# Live tenant slugs for a hub.
#
# roster_file empty: tenant_slugs is the list, unchanged.
# roster_file set: roster.yaml order is the list. The variable is ignored.
# Retained slugs are not this module's job. The caller still passes them beside this list.

variable "tenant_slugs" {
  description = "Live tenant slugs used when roster_file is empty."
  type        = list(string)
  default     = []
}

variable "roster_file" {
  description = "Path to a fleet roster.yaml. Empty keeps tenant_slugs. When set, order is the live slug list."
  type        = string
  default     = ""
}

locals {
  roster = var.roster_file == "" ? null : yamldecode(file(var.roster_file))
  order  = tolist(var.roster_file == "" ? var.tenant_slugs : local.roster.order)
}

output "tenant_slugs" {
  description = "Live tenant slugs, in roster order when roster_file is set."
  value       = local.order
}

check "roster_order_is_slugs" {
  assert {
    condition = alltrue([
      for slug in local.order : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", slug))
    ])
    error_message = "Each live tenant slug must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$."
  }
}
