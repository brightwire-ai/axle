output "application_client_ids" {
  description = "Application key (hub-bot, hub-broker, hub-sharepoint, <slug>/{bot,graph,broker,twenty,mail,rag-item-acl}) -> client (app) id."
  value       = { for k, a in azuread_application.app : k => a.client_id }
}

output "application_object_ids" {
  description = "Application key -> application object id."
  value       = { for k, a in azuread_application.app : k => a.object_id }
}

output "service_principal_object_ids" {
  description = "Application key -> service principal (enterprise application) object id."
  value       = { for k, sp in azuread_service_principal.app : k => sp.object_id }
}

output "bots" {
  description = "Bot key (hub or <slug>) -> Azure Bot name, resource id, Microsoft app id and messaging endpoint."
  value = {
    for k, b in azurerm_bot_service_azure_bot.bot : k => {
      name     = b.name
      id       = b.id
      app_id   = b.microsoft_app_id
      endpoint = b.endpoint
    }
  }
}

output "group_object_ids" {
  description = "Group object ids: hub_admins, aks_admins, meeting_transcripts (null when off)."
  value = {
    hub_admins          = azuread_group.hub_admins.object_id
    aks_admins          = azuread_group.aks_admins.object_id
    meeting_transcripts = try(azuread_group.meeting_transcripts[0].object_id, null)
  }
}

output "aks_admin_group_object_id" {
  description = "AKS admins group object id (feeds the aks module's admin_group_object_ids)."
  value       = azuread_group.aks_admins.object_id
}

output "teams_manifest_inputs" {
  description = "Tenant slug -> Teams app package inputs (services/control-api/templates/teams-app/manifest.json): botId and validDomains."
  value = {
    for k, b in local.bots : k => {
      botId        = azuread_application.app[b.app].client_id
      validDomains = [b.hostname]
    } if b.tenant != null
  }
}

output "hub_teams_manifest_inputs" {
  description = "Hub Teams app package inputs (plan unit A11); null when hub_teams_bot_enabled is false."
  value = var.hub_teams_bot_enabled ? {
    botId        = azuread_application.app["hub-bot"].client_id
    validDomains = [var.hub_hostname]
  } : null
}

output "key_vault_secrets" {
  description = "Logical secret name -> vault (platform or tenant/<slug>) and in-vault name, for every credential this module writes."
  value       = { for k, e in local.secrets : k => { vault = e.vault, name = e.name } }
}

output "admin_consent_urls" {
  description = "Delegated-consent URLs a Global Administrator opens when admin_consent_enabled is false. Empty when Terraform grants that consent. Bot, Graph and mail apps are omitted (no reply URL; mail must not get an org-wide Mail.Send grant)."
  value = var.admin_consent_enabled ? {} : {
    for k, a in local.apps : k => "https://login.microsoftonline.com/${local.tenant_id}/adminconsent?client_id=${azuread_application.app[k].client_id}&redirect_uri=${urlencode(local.consent_done_uri)}"
    if length(a.scopes) > 0
  }
}

output "m365_post_consent_inputs" {
  description = "Input of tools/azure/m365-post-consent.ps1 (terraform output -json m365_post_consent_inputs > m365.json)."
  value = {
    tenantId = local.tenant_id
    mailApps = [
      for s, t in var.tenants : {
        slug                     = s
        appId                    = azuread_application.app["${s}/mail"].client_id
        servicePrincipalObjectId = azuread_service_principal.app["${s}/mail"].object_id
        displayName              = azuread_application.app["${s}/mail"].display_name
        mailboxes                = t.mail_mailboxes
      } if t.mail
    ]
    siteGrants = concat(
      [
        for s, t in var.tenants : {
          slug        = s
          appId       = azuread_application.app["${s}/graph"].client_id
          displayName = azuread_application.app["${s}/graph"].display_name
          sites       = t.sharepoint_sites
        } if t.graph && length(t.sharepoint_sites) > 0
      ],
      var.hub_sharepoint_enabled && length(var.hub_sharepoint_sites) > 0 ? [
        {
          slug        = "hub"
          appId       = azuread_application.app["hub-sharepoint"].client_id
          displayName = azuread_application.app["hub-sharepoint"].display_name
          sites       = var.hub_sharepoint_sites
        }
      ] : [],
    )
    graphMailboxApps = [
      for s, t in var.tenants : {
        slug                     = s
        appId                    = azuread_application.app["${s}/graph"].client_id
        servicePrincipalObjectId = azuread_service_principal.app["${s}/graph"].object_id
        displayName              = azuread_application.app["${s}/graph"].display_name
        mailboxes                = t.graph_mailboxes
        roles = [
          for pair in [
            ["Mail.ReadWrite", "Application Mail.ReadWrite"],
            ["Calendars.ReadWrite", "Application Calendars.ReadWrite"],
          ] : pair[1]
          if t.graph_roles == null || contains(coalesce(t.graph_roles, []), pair[0])
        ]
        } if t.graph && (
        t.graph_roles == null ||
        contains(coalesce(t.graph_roles, []), "Mail.ReadWrite") ||
        contains(coalesce(t.graph_roles, []), "Calendars.ReadWrite")
      )
    ]
    meetingTranscripts = var.meeting_transcripts_enabled ? {
      policyName    = "axle-meetings-${var.name_prefix}"
      groupObjectId = azuread_group.meeting_transcripts[0].object_id
      appIds        = [for s, t in var.tenants : azuread_application.app["${s}/graph"].client_id if t.graph]
    } : null
  }
}

output "hub_broker_assignees" {
  description = "Who is assigned to the hub sign-in app: [\"axle-hub-admins\"] with group assignment, otherwise the hub_admin_members object ids."
  value = concat(
    [for a in azuread_app_role_assignment.hub_broker_admins : var.group_names.hub_admins],
    sort(keys(azuread_app_role_assignment.hub_broker_members)),
  )
}

output "graph_permissions" {
  description = "Declared Microsoft Graph permissions per Entra app for Pulse Admin > Integrations (appId, servicePrincipalObjectId, displayName, applicationRoles, delegatedScopes, followUps). No secrets."
  value = {
    tenantId            = local.tenant_id
    adminConsentEnabled = var.admin_consent_enabled
    apps = {
      for k, a in local.apps : k => {
        key                      = k
        tenant                   = a.tenant
        appId                    = azuread_application.app[k].client_id
        servicePrincipalObjectId = azuread_service_principal.app[k].object_id
        displayName              = a.display_name
        applicationRoles = [
          for r in a.roles : {
            name = r
            id   = data.azuread_service_principal.msgraph.app_role_ids[r]
          } if !contains(local.exchange_scoped_graph_roles, r) && r != "Mail.Send"
        ]
        delegatedScopes = [
          for s in a.scopes : {
            name = s
            id   = data.azuread_service_principal.msgraph.oauth2_permission_scope_ids[s]
          }
        ]
        followUps = concat(
          [
            for r in a.roles : {
              kind = "exchange-rbac"
              name = r
            } if contains(local.exchange_scoped_graph_roles, r) || r == "Mail.Send"
          ],
          contains(a.roles, "Sites.Selected") ? [
            {
              kind = "sharepoint-site-grant"
              name = "Sites.Selected"
            }
          ] : [],
        )
      }
    }
  }
}
