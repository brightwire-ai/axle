# Secret Manager: create secret *containers* only. No versions, no values.
# Values are added by operators (gcloud secrets versions add --data-file=-)
# or rotated by the Control API. Naming convention is validated on input:
#   tenant--<slug>--*, tenant--<slug>--int--*, platform--*, admin--*

locals {
  labels = merge(var.labels, {
    axle-component  = "secrets"
    axle-managed-by = "terraform"
  })

  # Derive axle-tenant label for tenant-- secrets.
  secret_tenant = {
    for n in var.secret_names :
    n => startswith(n, "tenant--") ? split("--", n)[1] : startswith(n, "int--") ? split("--", n)[2] : "hub"
  }
}

resource "google_secret_manager_secret" "this" {
  for_each = toset(var.secret_names)

  project   = var.project_id
  secret_id = each.value

  replication {
    dynamic "auto" {
      for_each = var.replica_locations == null ? [1] : []
      content {}
    }

    dynamic "user_managed" {
      for_each = var.replica_locations == null ? [] : [1]
      content {
        dynamic "replicas" {
          for_each = var.replica_locations
          content {
            location = replicas.value
          }
        }
      }
    }
  }

  annotations = var.annotations

  labels = merge(local.labels, {
    axle-tenant = local.secret_tenant[each.value]
    axle-prefix = split("--", each.value)[0]
  })
}
