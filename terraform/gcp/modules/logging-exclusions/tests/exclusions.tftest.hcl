# Offline plan of the _Default exclusion catalog. No providers and no resources.

run "seven_named_filters" {
  command = plan

  assert {
    condition = toset(keys(output.exclusions)) == toset([
      "axle-kube-system-below-warning",
      "axle-argocd-controller-repo-info",
      "axle-spoke-nginx-access",
      "axle-llm-proxy-info",
      "axle-severity-debug",
      "axle-k8s-node-below-warning",
      "axle-cloudsql-below-warning",
    ])
    error_message = "The _Default exclusion catalog must stay the seven low-risk filters."
  }

  assert {
    condition = (
      strcontains(output.exclusions["axle-k8s-node-below-warning"].filter, "resource.type=\"k8s_node\"") &&
      strcontains(output.exclusions["axle-k8s-node-below-warning"].filter, "severity<WARNING") &&
      strcontains(output.exclusions["axle-cloudsql-below-warning"].filter, "resource.type=\"cloudsql_database\"") &&
      strcontains(output.exclusions["axle-cloudsql-below-warning"].filter, "severity<WARNING")
    )
    error_message = "The node and Cloud SQL exclusions must keep WARNING and above."
  }

  assert {
    condition = (
      strcontains(output.exclusions["axle-kube-system-below-warning"].filter, "namespace_name=\"kube-system\"") &&
      strcontains(output.exclusions["axle-kube-system-below-warning"].filter, "severity<WARNING") &&
      strcontains(output.exclusions["axle-argocd-controller-repo-info"].filter, "namespace_name=\"argocd\"") &&
      strcontains(output.exclusions["axle-argocd-controller-repo-info"].filter, "severity=INFO") &&
      strcontains(output.exclusions["axle-spoke-nginx-access"].filter, "container_name=\"nginx\"") &&
      strcontains(output.exclusions["axle-spoke-nginx-access"].filter, "namespace_name=~\"^spoke-\"") &&
      strcontains(output.exclusions["axle-llm-proxy-info"].filter, "namespace_name=\"platform\"") &&
      strcontains(output.exclusions["axle-llm-proxy-info"].filter, "severity=INFO") &&
      output.exclusions["axle-severity-debug"].filter == "severity=DEBUG"
    )
    error_message = "An exclusion filter no longer matches the runbook (docs/runbooks/logging-default-exclusions.md)."
  }

  assert {
    condition = alltrue([
      for name, spec in output.exclusions :
      length(spec.filter) > 0 && !strcontains(spec.filter, ",") && !strcontains(spec.filter, "\n") && !strcontains(spec.description, ",")
    ])
    error_message = "gcloud --add-exclusion splits on commas. Keep each filter and description on one line with no commas."
  }
}
