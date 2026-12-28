# Filters for the Google-managed `_Default` logging sink.
#
# This module creates no resources. The `_Default` sink already exists.
# Managing it with google_logging_project_sink would import the sink and take
# ownership of its filter and destination. google_logging_project_exclusion
# would drop the same lines from every sink except `_Required`, which is wider
# than a `_Default` exclusion.
#
# Apply the output with the gcloud commands in
# docs/runbooks/logging-default-exclusions.md. Each filter is one line and
# contains no commas so it can be passed to --add-exclusion.

locals {
  exclusions = {
    axle-kube-system-below-warning = {
      description = "Drop kube-system container logs below WARNING"
      filter      = "resource.type=\"k8s_container\" AND resource.labels.namespace_name=\"kube-system\" AND severity<WARNING"
    }
    axle-argocd-controller-repo-info = {
      description = "Drop Argo CD application-controller and repo-server INFO"
      filter      = "resource.type=\"k8s_container\" AND resource.labels.namespace_name=\"argocd\" AND (resource.labels.container_name=\"application-controller\" OR resource.labels.container_name=\"repo-server\" OR resource.labels.pod_name=~\"^argocd-application-controller\" OR resource.labels.pod_name=~\"^argocd-repo-server\") AND (severity=INFO OR textPayload=~\"level=info\" OR jsonPayload.level=\"info\")"
    }
    axle-spoke-nginx-access = {
      description = "Drop spoke site and docs nginx access logs"
      filter      = "resource.type=\"k8s_container\" AND resource.labels.container_name=\"nginx\" AND resource.labels.namespace_name=~\"^spoke-\" AND textPayload=~\"^[0-9a-fA-F:.]+ - \""
    }
    axle-llm-proxy-info = {
      description = "Drop llm-proxy INFO"
      filter      = "resource.type=\"k8s_container\" AND resource.labels.namespace_name=\"platform\" AND (resource.labels.container_name=\"litellm\" OR resource.labels.container_name=\"llm-proxy\" OR resource.labels.pod_name=~\"^llm-proxy-\") AND (severity=INFO OR textPayload=~\"^INFO[: ]\" OR jsonPayload.level=\"INFO\")"
    }
    axle-severity-debug = {
      description = "Drop DEBUG severity"
      filter      = "severity=DEBUG"
    }
    axle-k8s-node-below-warning = {
      description = "Drop GKE node logs below WARNING"
      filter      = "resource.type=\"k8s_node\" AND severity<WARNING"
    }
    axle-cloudsql-below-warning = {
      description = "Drop Cloud SQL database logs below WARNING"
      filter      = "resource.type=\"cloudsql_database\" AND severity<WARNING"
    }
  }
}

check "default_log_exclusion_filters_are_gcloud_safe" {
  assert {
    condition = alltrue([
      for name, spec in local.exclusions :
      length(name) > 0 && length(spec.filter) > 0 && !strcontains(spec.filter, ",") && !strcontains(spec.filter, "\n") && !strcontains(spec.description, ",")
    ])
    error_message = "Each _Default exclusion filter and description must be a single line without commas (gcloud --add-exclusion splits on commas)."
  }
}

output "exclusions" {
  description = "name => {description, filter} for `_Default` sink exclusions. Not applied by this module."
  value       = local.exclusions
}
