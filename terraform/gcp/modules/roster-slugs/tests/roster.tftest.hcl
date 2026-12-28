# Empty roster_file keeps tenant_slugs in order. A set file replaces that list with roster order.

run "variable_list_when_no_roster_file" {
  command = apply

  variables {
    tenant_slugs = ["example-a", "example-b"]
    roster_file  = ""
  }

  assert {
    condition     = jsonencode(output.tenant_slugs) == jsonencode(["example-a", "example-b"])
    error_message = "An empty roster_file must keep tenant_slugs, in the same order."
  }
}

run "roster_order_replaces_the_variable" {
  command = apply

  variables {
    tenant_slugs = ["stale"]
    roster_file  = "tests/fixtures/roster.yaml"
  }

  assert {
    condition     = jsonencode(output.tenant_slugs) == jsonencode(["example-a", "example-b"])
    error_message = "roster.yaml order must replace tenant_slugs when roster_file is set."
  }
}
