# Pause and resume one installation from outside the cluster.
#
# The Control API runs on the cluster, so it cannot stop that cluster itself.
# A Consumption Logic App does. azurerm_logic_app_workflow has no definition
# argument in azurerm 4.x, and this repo does not pin azapi, so the definition
# is workflow.json.tftpl rendered with templatefile and deployed with
# azurerm_resource_group_template_deployment (Microsoft.Logic/workflows).
# Targets are definition parameters. The HTTP trigger body is only operation,
# planId and planHash.

locals {
  tags               = merge(var.tags, { "axle-plane" = "hibernation" })
  subscription_scope = regex("^/subscriptions/[^/]+", var.aks_cluster_id)
  workflow_name      = "logic-${var.name_prefix}-hibernation"
  workflow_id        = "${local.subscription_scope}/resourceGroups/${var.resource_group_name}/providers/Microsoft.Logic/workflows/${local.workflow_name}"

  aks_target = {
    id        = var.aks_cluster_id
    api       = "2024-01-01"
    stop      = "Microsoft.ContainerService/managedClusters/stop/action"
    start     = "Microsoft.ContainerService/managedClusters/start/action"
    stopped   = "Stopped"
    running   = "Running"
    stateKind = "power"
    boundary  = "aks"
  }

  postgres_targets = [for id in var.postgres_server_ids : {
    id        = id
    api       = "2024-08-01"
    stop      = "Microsoft.DBforPostgreSQL/flexibleServers/stop/action"
    start     = "Microsoft.DBforPostgreSQL/flexibleServers/start/action"
    stopped   = "Stopped"
    running   = "Ready"
    stateKind = "server"
    boundary  = "db"
  }]

  mysql_targets = [for id in var.mysql_server_ids : {
    id        = id
    api       = "2023-12-30"
    stop      = "Microsoft.DBforMySQL/flexibleServers/stop/action"
    start     = "Microsoft.DBforMySQL/flexibleServers/start/action"
    stopped   = "Stopped"
    running   = "Ready"
    stateKind = "server"
    boundary  = "db"
  }]

  # Pause stops the cluster, then databases only if the cluster reaches Stopped.
  # Resume starts databases, then the cluster. keep-paused never stops the cluster.
  pause_targets    = concat([local.aks_target], local.postgres_targets, local.mysql_targets)
  resume_targets   = concat(local.postgres_targets, local.mysql_targets, [local.aks_target])
  database_targets = concat(local.postgres_targets, local.mysql_targets)

  # Keys are positions, not ids: on a first apply the ids are not known until the servers exist.
  members = merge(
    { aks = var.aks_cluster_id },
    { for index, id in var.postgres_server_ids : "postgres-${index}" => id },
    { for index, id in var.mysql_server_ids : "mysql-${index}" => id },
  )

  blob_account_name   = var.result_storage_account_id == null ? null : regex("storageAccounts/([^/]+)$", var.result_storage_account_id)[0]
  blob_url            = var.result_storage_account_id == null ? "" : "https://${local.blob_account_name}.blob.core.windows.net/${var.result_container_name}"
  result_container_id = var.result_storage_account_id == null ? null : "${var.result_storage_account_id}/blobServices/default/containers/${var.result_container_name}"

  invokers_enabled = var.schedule != null || var.keep_paused

  # A recurrence with no start time runs once as soon as it is created. For a weekly schedule that
  # would pause the installation on apply. A past start time waits for the next scheduled time.
  recurrence_start = "2026-01-01T00:00:00"

  # planHash is schedule- plus the local date. The runner appends the operation, so the
  # idempotency key is the operation plus that date: one scheduled pause and one scheduled
  # resume per local day. The expression stays inside the schedule branch so a null schedule
  # does not read time_zone.
  schedule_plan_hash = var.schedule == null ? null : "@{concat('schedule-', formatDateTime(convertTimeZone(utcNow(), 'UTC', '${var.schedule.time_zone}'), 'yyyy-MM-dd'))}"

  # Read run history for idempotency. listCallbackUrl is only for the schedule and keep-paused invokers.
  history_actions = concat(
    [
      "Microsoft.Logic/workflows/read",
      "Microsoft.Logic/workflows/runs/actions/read",
      "Microsoft.Logic/workflows/runs/read",
    ],
    local.invokers_enabled ? [
      "Microsoft.Logic/workflows/triggers/listCallbackUrl/action",
      "Microsoft.Logic/workflows/triggers/read",
    ] : [],
  )

  definition = jsondecode(templatefile("${path.module}/workflow.json.tftpl", {
    pause_targets_json     = jsonencode(local.pause_targets)
    resume_targets_json    = jsonencode(local.resume_targets)
    database_targets_json  = jsonencode(local.database_targets)
    aks_id                 = var.aks_cluster_id
    resume_wait_minutes    = var.resume_wait_minutes
    verify_timeout_minutes = var.verify_timeout_minutes
    runner_identity_id     = azurerm_user_assigned_identity.runner.id
    blob_url               = local.blob_url
  }))

  runner_arm = {
    type       = "Microsoft.Logic/workflows"
    apiVersion = "2019-05-01"
    name       = local.workflow_name
    location   = var.location
    tags       = local.tags
    identity = {
      type = "UserAssigned"
      userAssignedIdentities = {
        (azurerm_user_assigned_identity.runner.id) = {}
      }
    }
    properties = {
      state      = "Enabled"
      definition = local.definition
    }
  }

  # Each invoker is its own deployment. Incremental mode does not delete a Logic App when
  # the deployment is destroyed, so each invoker is also an azurerm_logic_app_workflow.
  # Removing schedule or keep_paused drops that key, and Terraform deletes the workflow.
  # recurrence is a JSON string so the weekly object (weekDays) and the daily object share one map.
  invokers = merge(
    var.schedule == null ? {} : {
      pause = {
        name      = "${local.workflow_name}-pause"
        operation = "pause"
        plan_id   = "schedule"
        plan_hash = local.schedule_plan_hash
        recurrence = jsonencode({
          frequency = "Week"
          interval  = 1
          startTime = local.recurrence_start
          timeZone  = var.schedule.time_zone
          schedule = {
            hours    = [tonumber(split(":", var.schedule.stop_time)[0])]
            minutes  = [tonumber(split(":", var.schedule.stop_time)[1])]
            weekDays = var.schedule.stop_days
          }
        })
      }
      resume = {
        name      = "${local.workflow_name}-resume"
        operation = "resume"
        plan_id   = "schedule"
        plan_hash = local.schedule_plan_hash
        recurrence = jsonencode({
          frequency = "Week"
          interval  = 1
          startTime = local.recurrence_start
          timeZone  = var.schedule.time_zone
          schedule = {
            hours    = [tonumber(split(":", var.schedule.start_time)[0])]
            minutes  = [tonumber(split(":", var.schedule.start_time)[1])]
            weekDays = var.schedule.start_days
          }
        })
      }
    },
    var.keep_paused ? {
      keep = {
        name      = "${local.workflow_name}-keep"
        operation = "keep-paused"
        plan_id   = "keep-paused"
        plan_hash = "@{concat('keep-paused-', formatDateTime(utcNow(), 'yyyy-MM-dd'))}"
        recurrence = jsonencode({
          frequency = "Day"
          interval  = 1
          startTime = local.recurrence_start
          timeZone  = "UTC"
          schedule = {
            hours   = [4]
            minutes = [0]
          }
        })
      }
    } : {},
  )

  runner_template = jsonencode({
    "$schema"      = "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#"
    contentVersion = "1.0.0.0"
    parameters     = {}
    variables      = {}
    resources      = [local.runner_arm]
    outputs        = {}
  })

  invoker_template = { for key, spec in local.invokers : key => jsonencode({
    "$schema"      = "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#"
    contentVersion = "1.0.0.0"
    parameters     = {}
    variables      = {}
    resources = [{
      type       = "Microsoft.Logic/workflows"
      apiVersion = "2019-05-01"
      name       = spec.name
      location   = var.location
      tags       = local.tags
      identity = {
        type = "UserAssigned"
        userAssignedIdentities = {
          (azurerm_user_assigned_identity.runner.id) = {}
        }
      }
      properties = {
        state = "Enabled"
        definition = {
          "$schema"      = "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#"
          contentVersion = "1.0.0.0"
          parameters     = {}
          triggers = {
            recurrence = {
              type       = "Recurrence"
              recurrence = jsondecode(spec.recurrence)
            }
          }
          actions = {
            callback = {
              type = "Http"
              inputs = {
                method = "POST"
                uri    = "https://management.azure.com${local.workflow_id}/triggers/request/listCallbackUrl?api-version=2016-06-01"
                authentication = {
                  type     = "ManagedServiceIdentity"
                  audience = "https://management.azure.com"
                  identity = azurerm_user_assigned_identity.runner.id
                }
                retryPolicy = { type = "none" }
              }
              operationOptions = "DisableAsyncPattern"
            }
            start = {
              type = "Http"
              inputs = {
                method = "POST"
                uri    = "@{body('callback')?['value']}"
                headers = {
                  "Content-Type" = "application/json"
                }
                body = {
                  operation = spec.operation
                  planId    = spec.plan_id
                  planHash  = spec.plan_hash
                }
                retryPolicy = { type = "none" }
              }
              operationOptions = "DisableAsyncPattern"
              runAfter         = { callback = ["Succeeded"] }
            }
          }
        }
      }
    }]
    outputs = {}
  }) }
}

resource "azurerm_user_assigned_identity" "runner" {
  name                = "id-${var.name_prefix}-hibernation"
  location            = var.location
  resource_group_name = var.resource_group_name
  tags                = local.tags
}

# The workflow resource is what Terraform deletes. The deployment only sets the definition.
# An Incremental deployment, deleted on its own, leaves the Logic App in the resource group.
resource "azurerm_logic_app_workflow" "runner" {
  name                = local.workflow_name
  location            = var.location
  resource_group_name = var.resource_group_name
  enabled             = true
  tags                = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runner.id]
  }

  # The template deployment owns the definition and its parameters.
  lifecycle {
    ignore_changes = [parameters, workflow_parameters]
  }
}

resource "azurerm_resource_group_template_deployment" "runner" {
  name                = "deploy-${var.name_prefix}-hibernation"
  resource_group_name = var.resource_group_name
  deployment_mode     = "Incremental"
  template_content    = local.runner_template
  tags                = local.tags

  depends_on = [azurerm_logic_app_workflow.runner]

  lifecycle {
    precondition {
      condition     = (var.result_storage_account_id == null) == (var.result_container_name == null)
      error_message = "Set result_storage_account_id and result_container_name together, or leave both unset."
    }

    precondition {
      condition = alltrue([
        for id in concat(var.postgres_server_ids, var.mysql_server_ids) : startswith(id, local.subscription_scope)
      ])
      error_message = "Database server ids must be in the same subscription as the AKS cluster."
    }

    precondition {
      condition     = var.result_storage_account_id == null ? true : startswith(var.result_storage_account_id, local.subscription_scope)
      error_message = "result_storage_account_id must be in the same subscription as the AKS cluster."
    }
  }
}

resource "azurerm_logic_app_workflow" "invoker" {
  for_each = local.invokers

  name                = each.value.name
  location            = var.location
  resource_group_name = var.resource_group_name
  enabled             = true
  tags                = local.tags

  identity {
    type         = "UserAssigned"
    identity_ids = [azurerm_user_assigned_identity.runner.id]
  }

  depends_on = [azurerm_logic_app_workflow.runner]
}

resource "azurerm_resource_group_template_deployment" "invoker" {
  for_each = local.invokers

  name                = "deploy-${var.name_prefix}-hibernation-${each.key}"
  resource_group_name = var.resource_group_name
  deployment_mode     = "Incremental"
  template_content    = local.invoker_template[each.key]
  tags                = local.tags

  depends_on = [azurerm_logic_app_workflow.invoker, azurerm_resource_group_template_deployment.runner]
}

# Stop and start only. Assignments are on each member resource, never on a resource group or the subscription.
resource "azurerm_role_definition" "runner" {
  name        = "axle-${var.name_prefix}-hibernation-runner"
  scope       = local.subscription_scope
  description = "Axle hibernation: read, start and stop one installation's AKS cluster and flexible servers."

  permissions {
    actions = [
      "Microsoft.ContainerService/managedClusters/read",
      "Microsoft.ContainerService/managedClusters/start/action",
      "Microsoft.ContainerService/managedClusters/stop/action",
      "Microsoft.DBforMySQL/flexibleServers/read",
      "Microsoft.DBforMySQL/flexibleServers/start/action",
      "Microsoft.DBforMySQL/flexibleServers/stop/action",
      "Microsoft.DBforPostgreSQL/flexibleServers/read",
      "Microsoft.DBforPostgreSQL/flexibleServers/start/action",
      "Microsoft.DBforPostgreSQL/flexibleServers/stop/action",
    ]
  }

  assignable_scopes = sort(values(local.members))
}

resource "azurerm_role_assignment" "runner" {
  for_each = local.members

  scope              = each.value
  role_definition_id = azurerm_role_definition.runner.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.runner.principal_id
  principal_type     = "ServicePrincipal"
}

# Run history for idempotency, and listCallbackUrl when a schedule or the daily check calls the runner.
resource "azurerm_role_definition" "history" {
  name        = "axle-${var.name_prefix}-hibernation-history"
  scope       = local.subscription_scope
  description = "Axle hibernation: read this runner workflow's runs. When a schedule or the daily check is on, also fetch its trigger URL at run time."

  permissions {
    actions = local.history_actions
  }

  assignable_scopes = [local.workflow_id]

  depends_on = [azurerm_resource_group_template_deployment.runner]
}

resource "azurerm_role_assignment" "history" {
  scope              = local.workflow_id
  role_definition_id = azurerm_role_definition.history.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.runner.principal_id
  principal_type     = "ServicePrincipal"

  depends_on = [azurerm_resource_group_template_deployment.runner]
}

resource "azurerm_role_definition" "control_api" {
  count = var.control_api_invoker ? 1 : 0

  name        = "axle-${var.name_prefix}-hibernation-invoker"
  scope       = local.subscription_scope
  description = "Axle hibernation: start a run of this runner workflow and read its runs. No other workflow, and no write."

  permissions {
    actions = [
      "Microsoft.Logic/workflows/read",
      "Microsoft.Logic/workflows/runs/actions/read",
      "Microsoft.Logic/workflows/runs/read",
      "Microsoft.Logic/workflows/triggers/listCallbackUrl/action",
      "Microsoft.Logic/workflows/triggers/read",
    ]
  }

  assignable_scopes = [local.workflow_id]

  depends_on = [azurerm_resource_group_template_deployment.runner]
}

resource "azurerm_role_assignment" "control_api" {
  count = var.control_api_invoker ? 1 : 0

  scope              = local.workflow_id
  role_definition_id = azurerm_role_definition.control_api[0].role_definition_resource_id
  principal_id       = var.control_api_principal_id
  principal_type     = "ServicePrincipal"

  depends_on = [azurerm_resource_group_template_deployment.runner]
}

resource "azurerm_role_definition" "results" {
  count = var.result_container_name == null ? 0 : 1

  name        = "axle-${var.name_prefix}-hibernation-results"
  scope       = local.subscription_scope
  description = "Axle hibernation: write the result record into one blob container. No delete."

  permissions {
    data_actions = [
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read",
      "Microsoft.Storage/storageAccounts/blobServices/containers/blobs/write",
    ]
  }

  assignable_scopes = [local.result_container_id]
}

resource "azurerm_role_assignment" "results" {
  count = var.result_container_name == null ? 0 : 1

  scope              = local.result_container_id
  role_definition_id = azurerm_role_definition.results[0].role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.runner.principal_id
  principal_type     = "ServicePrincipal"
}
