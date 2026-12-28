# Offline plan test of modules/hibernation with a mocked provider:
#   terraform init -backend=false && terraform test

mock_provider "azurerm" {
  mock_resource "azurerm_user_assigned_identity" {
    override_during = plan

    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-ax1-hibernation"
      principal_id = "44444444-4444-4444-4444-444444444444"
      client_id    = "55555555-5555-5555-5555-555555555555"
    }
  }

  mock_resource "azurerm_resource_group_template_deployment" {
    defaults = {
      id             = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.Resources/deployments/deploy-ax1-hibernation"
      output_content = "{}"
    }
  }

  mock_resource "azurerm_role_definition" {
    defaults = {
      role_definition_resource_id = "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
      role_definition_id          = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    }
  }
}

variables {
  name_prefix         = "ax1"
  location            = "eastus2"
  resource_group_name = "rg-ax1-platform"
  aks_cluster_id      = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.ContainerService/managedClusters/aks-ax1"
  postgres_server_ids = [
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql-ax1-platform",
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.DBforPostgreSQL/flexibleServers/psql-ax1-extra",
  ]
  mysql_server_ids = [
    "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.DBforMySQL/flexibleServers/mysql-ax1",
  ]
  # The module default is true. This run checks the shape with no recurrence at all.
  # schedule null is the default: no weekly pause or resume workflow is added.
  keep_paused = false
  schedule    = null
  tags        = { "axle-environment" = "test" }
}

run "runner_role_and_no_schedule" {
  command = plan

  assert {
    condition = toset(azurerm_role_definition.runner.permissions[0].actions) == toset([
      "Microsoft.ContainerService/managedClusters/read",
      "Microsoft.ContainerService/managedClusters/start/action",
      "Microsoft.ContainerService/managedClusters/stop/action",
      "Microsoft.DBforMySQL/flexibleServers/read",
      "Microsoft.DBforMySQL/flexibleServers/start/action",
      "Microsoft.DBforMySQL/flexibleServers/stop/action",
      "Microsoft.DBforPostgreSQL/flexibleServers/read",
      "Microsoft.DBforPostgreSQL/flexibleServers/start/action",
      "Microsoft.DBforPostgreSQL/flexibleServers/stop/action",
    ])
    error_message = "The runner role is exactly read, start and stop on AKS and on PostgreSQL and MySQL flexible servers."
  }

  assert {
    condition = alltrue([
      for action in azurerm_role_definition.runner.permissions[0].actions :
      length(regexall("delete|write|\\*", lower(action))) == 0
    ])
    error_message = "The runner role has no delete, no write and no wildcard."
  }

  assert {
    condition = (
      length(coalesce(azurerm_role_definition.runner.permissions[0].data_actions, [])) == 0 &&
      toset(azurerm_role_definition.runner.assignable_scopes) == toset(concat([var.aks_cluster_id], var.postgres_server_ids, var.mysql_server_ids)) &&
      toset([for _, assignment in azurerm_role_assignment.runner : assignment.scope]) == toset(concat([var.aks_cluster_id], var.postgres_server_ids, var.mysql_server_ids))
    )
    error_message = "Every runner role assignment is one member resource id, and the role can be assigned only there."
  }

  assert {
    condition = (
      length(azurerm_role_definition.control_api) == 0 &&
      length(azurerm_role_assignment.control_api) == 0 &&
      azurerm_role_assignment.history.scope == output.workflow_id &&
      toset(azurerm_role_definition.history.permissions[0].actions) == toset([
        "Microsoft.Logic/workflows/read",
        "Microsoft.Logic/workflows/runs/actions/read",
        "Microsoft.Logic/workflows/runs/read",
      ])
    )
    error_message = "Without a Control API principal there is no invoker role. History read is scoped to the runner workflow only."
  }

  assert {
    condition = alltrue([
      for action in azurerm_role_definition.history.permissions[0].actions :
      length(regexall("delete|\\*", lower(action))) == 0
    ])
    error_message = "The history role has no delete and no wildcard."
  }

  assert {
    condition = (
      output.workflow_name == "logic-ax1-hibernation" &&
      output.workflow_id == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-platform/providers/Microsoft.Logic/workflows/logic-ax1-hibernation" &&
      azurerm_user_assigned_identity.runner.tags["axle-plane"] == "hibernation" &&
      azurerm_user_assigned_identity.runner.tags["axle-environment"] == "test"
    )
    error_message = "The runner name is logic-<prefix>-hibernation and tags include axle-plane = hibernation."
  }

  assert {
    condition = (
      !strcontains(azurerm_resource_group_template_deployment.runner.template_content, "Recurrence") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, var.aks_cluster_id) &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, var.postgres_server_ids[0]) &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, var.postgres_server_ids[1]) &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, var.mysql_server_ids[0])
    )
    error_message = "With no schedule and keep_paused off, the template has no recurrence and it contains every member id."
  }

  assert {
    condition = (
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].name == "logic-ax1-hibernation" &&
      length(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources) == 1 &&
      toset(keys(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.triggers.request.inputs.schema.properties)) == toset(["operation", "planId", "planHash"]) &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.triggers.request.inputs.schema.additionalProperties == false &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.triggers.request.operationOptions == "EnableSchemaValidation" &&
      !strcontains(jsonencode(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.triggers), "resourceId")
    )
    error_message = "The HTTP trigger accepts operation, planId and planHash only, and schema validation is on."
  }

  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.invoker) == 0 &&
      length(azurerm_logic_app_workflow.invoker) == 0 &&
      length(regexall("\"method\":\"POST\"", azurerm_resource_group_template_deployment.runner.template_content)) > 0 &&
      length(regexall("\"method\":\"POST\"", azurerm_resource_group_template_deployment.runner.template_content)) == length(regexall("DisableAsyncPattern", azurerm_resource_group_template_deployment.runner.template_content)) &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "cluster did not stop") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "cluster is running; keep-paused does nothing") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "did not reach Stopped in ") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "an earlier run with this plan hash has no result record") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "\"outcome\":\"unknown\"") &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "not(variables('clusterOk'))") &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.actions.keep_cluster_gate.else.actions.keep_pause_gate.actions.keep_databases.foreach == "@parameters('databaseTargets')" &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.else.actions.work.actions.skip_db.else.actions.read_branch.else.actions.decide.else.actions.call_arm.operationOptions == "DisableAsyncPattern" &&
      strcontains(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.result_core.inputs.outcome, "equals(outputs('fail_count'), 0), 'succeeded'")
    )
    error_message = "With no schedule and keep_paused off there are no invoker deployments. Every POST disables the async pattern, and the pause and keep-paused guards are in the definition."
  }

  assert {
    condition = (
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.parameters.pauseTargets.defaultValue[0].id == var.aks_cluster_id &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.parameters.resumeTargets.defaultValue[3].boundary == "aks" &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.parameters.resumeTargets.defaultValue[3].id == var.aks_cluster_id &&
      length(azurerm_resource_group_template_deployment.runner.template_content) > 0 &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).outputs == {}
    )
    error_message = "Pause lists the cluster first and resume lists it last. The deployment outputs nothing (no callback URL)."
  }

  assert {
    condition = (
      strcontains(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.else.actions.work.actions.skip_db.else.actions.read_branch.else.actions.decide.else.actions.call_arm.inputs.uri, "'/start', '/stop'), '?api-version='") &&
      strcontains(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.actions.keep_cluster_gate.else.actions.keep_pause_gate.actions.keep_databases.actions.keep_db_branch.else.actions.keep_db_decide.else.actions.keep_call.inputs.uri, "item()['id'], '/stop?api-version='") &&
      !strcontains(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.else.actions.work.actions.skip_db.else.actions.read_branch.else.actions.decide.else.actions.call_arm.inputs.uri, "item()['stop']")
    )
    error_message = "Stop and start call <resource id>/stop and <resource id>/start, not the role action name."
  }

  assert {
    condition = (
      !strcontains(azurerm_resource_group_template_deployment.runner.template_content, "\"ManagedIdentity\"") &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.parameters.runnerIdentityId.defaultValue == azurerm_user_assigned_identity.runner.id
    )
    error_message = "HTTP actions use ManagedServiceIdentity with the identity's resource id, not its client id."
  }

  assert {
    condition = (
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.has_prior.actions.stop_after_prior.inputs.runStatus == "Cancelled" &&
      strcontains(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.has_prior.actions.read_prior_result.inputs.uri, "last(body('prior_list'))")
    )
    error_message = "A repeat reads the oldest run with that plan hash, and ends Cancelled so keep-paused never takes it for a new pause."
  }

  # Azure accepts none of these, and a mocked plan does not notice.
  assert {
    condition = (
      !strcontains(azurerm_resource_group_template_deployment.runner.template_content, "filter(") &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.else.actions.work.actions.skip_db.else.actions.read_branch.else.actions.decide.else.actions.call_arm.inputs.retryPolicy.type == "none" &&
      !can(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.actions.route.else.actions.work.actions.skip_db.else.actions.read_branch.else.actions.decide.else.actions.call_arm.retryPolicy) &&
      jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.triggers.request.runtimeConfiguration.concurrency.runs == 1 &&
      length(regexall("\"type\":\"Response\"", azurerm_resource_group_template_deployment.runner.template_content)) == length(regexall("\"operationOptions\":\"Asynchronous\"", azurerm_resource_group_template_deployment.runner.template_content))
    )
    error_message = "Arrays are filtered with Query actions, retryPolicy is inside inputs, and every Response is asynchronous because the trigger runs one at a time."
  }
}

run "control_api_role_is_the_workflow_only" {
  command = plan

  variables {
    control_api_invoker      = true
    control_api_principal_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition = (
      length(azurerm_role_definition.control_api) == 1 &&
      length(azurerm_role_assignment.control_api) == 1 &&
      azurerm_role_assignment.control_api[0].scope == output.workflow_id &&
      toset(azurerm_role_definition.control_api[0].assignable_scopes) == toset([output.workflow_id]) &&
      toset(azurerm_role_definition.control_api[0].permissions[0].actions) == toset([
        "Microsoft.Logic/workflows/read",
        "Microsoft.Logic/workflows/runs/actions/read",
        "Microsoft.Logic/workflows/runs/read",
        "Microsoft.Logic/workflows/triggers/listCallbackUrl/action",
        "Microsoft.Logic/workflows/triggers/read",
      ])
    )
    error_message = "The Control API role exists only with a principal id, and it is scoped to the runner workflow."
  }

  assert {
    condition = alltrue([
      for action in azurerm_role_definition.control_api[0].permissions[0].actions :
      length(regexall("delete|write|\\*", lower(action))) == 0
    ])
    error_message = "The Control API role has no delete, no write and no wildcard."
  }
}

run "schedule_adds_recurrence" {
  command = plan

  variables {
    schedule = {
      stop_days  = ["Saturday"]
      stop_time  = "22:00"
      start_days = ["Monday"]
      start_time = "06:00"
      time_zone  = "UTC"
    }
  }

  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.invoker) == 2 &&
      !strcontains(azurerm_resource_group_template_deployment.runner.template_content, "Recurrence") &&
      strcontains(azurerm_resource_group_template_deployment.invoker["pause"].template_content, "\"type\":\"Recurrence\"") &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.weekDays == ["Saturday"] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.weekDays == ["Monday"] &&
      strcontains(azurerm_resource_group_template_deployment.invoker["pause"].template_content, "\"planId\":\"schedule\"") &&
      length(regexall("\"method\":\"POST\"", azurerm_resource_group_template_deployment.invoker["pause"].template_content)) == length(regexall("DisableAsyncPattern", azurerm_resource_group_template_deployment.invoker["pause"].template_content)) &&
      contains(azurerm_role_definition.history.permissions[0].actions, "Microsoft.Logic/workflows/triggers/listCallbackUrl/action")
    )
    error_message = "A weekly schedule adds its own pause and resume deployments. The runner template has no recurrence."
  }

  assert {
    condition = alltrue([
      for template in azurerm_resource_group_template_deployment.invoker :
      can(regex("^20[0-9-]+T[0-9:]+$", jsondecode(template.template_content).resources[0].properties.definition.triggers.recurrence.recurrence.startTime))
    ])
    error_message = "Every recurrence has a start time. Without one, Azure runs it once as soon as it is created, so adding a schedule would pause the installation."
  }
}

run "schedule_weeknights_list_every_day_on_one_pause_and_one_resume" {
  command = plan

  variables {
    schedule = {
      stop_days  = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
      stop_time  = "22:00"
      start_days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
      start_time = "03:30"
      time_zone  = "Central Standard Time"
    }
  }

  assert {
    condition = (
      toset(keys(azurerm_resource_group_template_deployment.invoker)) == toset(["pause", "resume"]) &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.weekDays == ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.weekDays == ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.hours == [22] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.minutes == [0] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.hours == [3] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.schedule.minutes == [30] &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.timeZone == "Central Standard Time" &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.triggers.recurrence.recurrence.timeZone == "Central Standard Time"
    )
    error_message = "Monday-Friday stop and start days are one pause recurrence and one resume recurrence, with one stop time and one start time."
  }

  assert {
    condition = alltrue([
      for template in azurerm_resource_group_template_deployment.invoker :
      can(regex("^20[0-9-]+T[0-9:]+$", jsondecode(template.template_content).resources[0].properties.definition.triggers.recurrence.recurrence.startTime))
    ])
    error_message = "Every recurrence has a start time. Without one, Azure runs it once as soon as it is created, so adding a schedule would pause the installation."
  }

  assert {
    condition = (
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.actions.start.inputs.body.operation == "pause" &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.actions.start.inputs.body.operation == "resume" &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.actions.start.inputs.body.planId == "schedule" &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.actions.start.inputs.body.planId == "schedule" &&
      jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.actions.start.inputs.body.planHash == jsondecode(azurerm_resource_group_template_deployment.invoker["resume"].template_content).resources[0].properties.definition.actions.start.inputs.body.planHash &&
      strcontains(jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.actions.start.inputs.body.planHash, "Central Standard Time") &&
      strcontains(jsondecode(azurerm_resource_group_template_deployment.invoker["pause"].template_content).resources[0].properties.definition.actions.start.inputs.body.planHash, "yyyy-MM-dd")
    )
    error_message = "Pause and resume share a plan hash dated in the schedule time zone and differ by operation, so one of each is allowed per local day."
  }
}

run "schedule_rejects_an_empty_day_list" {
  command = plan

  variables {
    schedule = {
      stop_days  = []
      stop_time  = "22:00"
      start_days = ["Monday"]
      start_time = "03:30"
      time_zone  = "UTC"
    }
  }

  expect_failures = [var.schedule]
}

run "schedule_rejects_an_empty_start_day_list" {
  command = plan

  variables {
    schedule = {
      stop_days  = ["Friday"]
      stop_time  = "22:00"
      start_days = []
      start_time = "03:30"
      time_zone  = "UTC"
    }
  }

  expect_failures = [var.schedule]
}

run "schedule_rejects_an_unknown_day" {
  command = plan

  variables {
    schedule = {
      stop_days  = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]
      stop_time  = "22:00"
      start_days = ["Notaday"]
      start_time = "03:30"
      time_zone  = "UTC"
    }
  }

  expect_failures = [var.schedule]
}

run "keep_paused_adds_daily_recurrence" {
  command = plan

  variables {
    keep_paused = true
  }

  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.invoker) == 1 &&
      strcontains(azurerm_resource_group_template_deployment.invoker["keep"].template_content, "\"type\":\"Recurrence\"") &&
      strcontains(azurerm_resource_group_template_deployment.invoker["keep"].template_content, "\"frequency\":\"Day\"") &&
      strcontains(azurerm_resource_group_template_deployment.invoker["keep"].template_content, "\"operation\":\"keep-paused\"") &&
      !strcontains(azurerm_resource_group_template_deployment.invoker["keep"].template_content, "weekDays") &&
      !strcontains(azurerm_resource_group_template_deployment.runner.template_content, "Recurrence")
    )
    error_message = "keep_paused adds one daily deployment and, with no schedule, no weekly recurrence."
  }

  assert {
    condition = alltrue([
      for template in azurerm_resource_group_template_deployment.invoker :
      can(regex("^20[0-9-]+T[0-9:]+$", jsondecode(template.template_content).resources[0].properties.definition.triggers.recurrence.recurrence.startTime))
    ])
    error_message = "Every recurrence has a start time. Without one, Azure runs it once as soon as it is created, so adding a schedule would pause the installation."
  }
}

run "schedule_and_keep_paused_are_three_deployments" {
  command = plan

  variables {
    keep_paused = true
    schedule = {
      stop_days  = ["Saturday"]
      stop_time  = "22:00"
      start_days = ["Monday"]
      start_time = "06:00"
      time_zone  = "UTC"
    }
  }

  assert {
    condition = (
      length(azurerm_resource_group_template_deployment.invoker) == 3 &&
      length(azurerm_logic_app_workflow.invoker) == 3 &&
      toset(keys(azurerm_resource_group_template_deployment.invoker)) == toset(["pause", "resume", "keep"])
    )
    error_message = "Schedule plus keep_paused is three invoker deployments, separate from the runner."
  }
}

run "result_blob_role_is_one_container" {
  command = plan

  variables {
    result_storage_account_id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-ax1-data/providers/Microsoft.Storage/storageAccounts/stax1data"
    result_container_name     = "hibernation-results"
  }

  assert {
    condition = (
      length(azurerm_role_definition.results) == 1 &&
      azurerm_role_assignment.results[0].scope == "${var.result_storage_account_id}/blobServices/default/containers/hibernation-results" &&
      toset(azurerm_role_definition.results[0].assignable_scopes) == toset(["${var.result_storage_account_id}/blobServices/default/containers/hibernation-results"]) &&
      alltrue([
        for action in azurerm_role_definition.results[0].permissions[0].data_actions :
        length(regexall("delete|\\*", lower(action))) == 0
      ]) &&
      strcontains(azurerm_resource_group_template_deployment.runner.template_content, "https://stax1data.blob.core.windows.net/hibernation-results")
    )
    error_message = "The result copy role is read and write on that one container, with no delete and no wildcard."
  }
}

run "cluster_only_when_database_lists_are_empty" {
  command = plan

  variables {
    postgres_server_ids = []
    mysql_server_ids    = []
  }

  assert {
    condition = (
      toset([for _, assignment in azurerm_role_assignment.runner : assignment.scope]) == toset([var.aks_cluster_id]) &&
      length(jsondecode(azurerm_resource_group_template_deployment.runner.template_content).resources[0].properties.definition.parameters.pauseTargets.defaultValue) == 1
    )
    error_message = "Empty database lists leave the cluster as the only member."
  }
}

run "first_apply_with_ids_not_known_yet" {
  command = plan

  module {
    source = "./tests/unknown_ids"
  }

  assert {
    condition     = output.workflow_name == "logic-ax1-hibernation"
    error_message = "The module plans before the cluster, the servers and the Control API identity exist."
  }
}
