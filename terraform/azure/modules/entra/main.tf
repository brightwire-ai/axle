# Customer-side Entra objects (plan unit A14, PRD D20/F17): app registrations,
# service principals, client secrets, admin consent, groups, workload identity
# federation for the Graph apps, the Azure Bots with their Teams channel, and the
# Key Vault secrets that carry the credentials to the charts.
#
# Every credential goes straight into Key Vault under the in-vault name that
# services/control-api/src/cloud/names.js derives from the logical name (tag
# axle-name = the logical name), so the fleet template carries ids only.
#
# Admin consent is off unless admin_consent_enabled is set. The checklist and the
# printed az commands are the consent path. The opt-in still creates an
# azuread_app_role_assignment per consented application permission and one
# delegated grant per app. That opt-in needs Privileged Role Administrator
# (README). Mail.Send, Mail.ReadWrite and Calendars.ReadWrite are not consented:
# Exchange RBAC for Applications scopes them to named mailboxes
# (tools/azure/m365-post-consent.ps1). The hub SharePoint reader and the RAG
# verifier are created without consent.

data "azuread_client_config" "current" {}

data "azuread_service_principal" "msgraph" {
  client_id = local.graph_app_id
}

locals {
  graph_app_id = "00000003-0000-0000-c000-000000000000" # Microsoft Graph (Microsoft constant)
  tenant_id    = data.azuread_client_config.current.tenant_id
  owners       = distinct(concat([data.azuread_client_config.current.object_id], var.group_owner_object_ids))
  default_role = "00000000-0000-0000-0000-000000000000" # "Default Access" when an app defines no roles

  # Union of the least-privileged application permissions in services/mcp/{ms-teams,sharepoint,outlook}/README.md.
  # A permission another entry already includes is left out (TeamMember.Read.All, ChannelMember.Read.All,
  # Group.Read.All, Calendars.Read, Mail.Read). Mail.Send is not here: the tenant-mail PRD forbids it on the
  # shared read app; sending is the separate mail app's job. SharePoint uses Sites.Selected (per-site grants
  # in the post-consent script), not Sites.ReadWrite.All.
  # Meeting roles are not in this list: they are appended only when meeting_transcripts_enabled is true.
  # Calendars.ReadWrite and Mail.ReadWrite are declared separately and are not consented. Exchange RBAC for
  # Applications scopes them to graph_mailboxes (m365-post-consent.ps1), the same way Mail.Send is scoped.
  base_graph_roles = [
    # mcp-ms-teams
    "Team.ReadBasic.All",
    "Channel.ReadBasic.All",
    "Channel.Create",
    "ChannelSettings.ReadWrite.All",
    "ChannelMember.ReadWrite.All",
    "ChannelMessage.Read.All",
    "TeamSettings.ReadWrite.All",
    "TeamMember.ReadWrite.All",
    "TeamsTab.Read.All",
    "TeamsTab.Create",
    "TeamsTab.ReadWriteForTeam.All",
    "TeamsAppInstallation.ReadWriteForTeam.All",
    "Group.ReadWrite.All",
    "User.Read.All",
    # mcp-sharepoint
    "Sites.Selected",
    "Sites.Create.All",
  ]

  meeting_graph_roles = [
    "OnlineMeetings.Read.All",
    "OnlineMeetingTranscript.Read.All",
  ]

  exchange_scoped_graph_roles = [
    "Calendars.ReadWrite",
    "Mail.ReadWrite",
  ]

  default_graph_roles = concat(
    local.base_graph_roles,
    var.meeting_transcripts_enabled ? local.meeting_graph_roles : [],
  )

  # Channel-image fallback (#1234). Files.Read.All and Chat.Read.All are tenant-wide and stay off unless the
  # spoke sets the matching flag. Resource-specific consent can read a channel the app is installed in; it
  # does not cover an arbitrary chat or every file in the tenant, so those two roles stay explicit flags.
  spoke_bot_base_roles  = ["ChannelMessage.Read.All", "User.Read.All"]
  spoke_bot_files_roles = ["Files.Read.All"]
  spoke_bot_chat_roles  = ["Chat.Read.All"]

  hub_sharepoint_roles = ["Sites.Selected"]
  rag_verifier_roles   = ["Files.Read.All", "GroupMember.Read.All"]

  graph_servers = ["ms-teams", "sharepoint", "outlook"]

  # Hub bot reads for the hub_chat_* tools on a Teams hub (plan unit A11): the hub team's channels and their
  # threads. Posting is the Bot Framework, not Graph, so no write permission.
  hub_bot_graph_roles = ["Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All"]

  broker_redirect = "https://${var.auth_hostname}/realms/%s/broker/microsoft/endpoint"
  # Admin consent, when Terraform cannot grant it, must not land on Keycloak (that page reports a missing
  # OIDC state). This is Microsoft's public-client reply page. The apps stay confidential, with implicit
  # grant off, so the page receives admin_consent=True and not a redeemable token.
  consent_done_uri = "https://login.microsoftonline.com/common/oauth2/nativeclient"

  # key -> app. roles = application permissions declared on the app, consent_roles = the ones Terraform
  # grants, scopes = delegated permissions granted for all principals.
  hub_apps = merge(
    var.hub_teams_bot_enabled ? {
      "hub-bot" = {
        display_name        = "${var.display_name_prefix} hub bot"
        audience            = "AzureADMyOrg"
        redirect_uris       = []
        roles               = local.hub_bot_graph_roles
        consent_roles       = local.hub_bot_graph_roles
        scopes              = []
        assignment_required = false
        tenant              = null
        group_claims        = []
        id_token_claims     = []
      }
    } : {},
    {
      # The hub realm brokers this app as OpenID Connect (plan unit A9): openid/profile/email are consented with
      # User.Read, the ID token carries the security-group object ids (groups -> /hub-admins in Keycloak) and the
      # given/family names Keycloak's user profile requires.
      "hub-broker" = {
        display_name        = "${var.display_name_prefix} sign-in (hub)"
        audience            = "AzureADMyOrg"
        redirect_uris       = [format(local.broker_redirect, var.hub_realm)]
        roles               = []
        consent_roles       = []
        scopes              = ["openid", "profile", "email", "User.Read"]
        assignment_required = true
        tenant              = null
        group_claims        = ["SecurityGroup"]
        id_token_claims     = ["given_name", "family_name"]
      }
    },
  )

  # graph_roles null: consent the default set, and declare the Exchange-scoped roles without consenting them.
  # graph_roles set: that list may only narrow. Exchange-scoped names in it are declared and not consented.
  tenant_graph_declared = {
    for s, t in var.tenants : s => distinct(concat(
      coalesce(t.graph_roles, local.default_graph_roles),
      t.graph_roles == null ? local.exchange_scoped_graph_roles : [
        for role in coalesce(t.graph_roles, []) : role if contains(local.exchange_scoped_graph_roles, role)
      ],
    )) if t.graph
  }

  tenant_graph_consent = {
    for s, t in var.tenants : s => distinct([
      for role in coalesce(t.graph_roles, local.default_graph_roles) : role
      if !contains(local.exchange_scoped_graph_roles, role)
    ]) if t.graph
  }

  tenant_bot_roles = {
    for s, t in var.tenants : s => concat(
      local.spoke_bot_base_roles,
      t.bot_files_read_all_enabled ? local.spoke_bot_files_roles : [],
      t.bot_chat_read_all_enabled ? local.spoke_bot_chat_roles : [],
    ) if t.teams_bot
  }

  tenant_apps = merge([
    for s, t in var.tenants : merge(
      t.teams_bot ? {
        # ChannelMessage.Read.All and User.Read.All stay. Files.Read.All and Chat.Read.All are the
        # tenant-wide channel-image fallback and are off unless that spoke's flag is on (#1234, #1728).
        "${s}/bot" = {
          display_name        = "${var.display_name_prefix} Teams bot (${s})"
          audience            = "AzureADMyOrg"
          redirect_uris       = []
          roles               = local.tenant_bot_roles[s]
          consent_roles       = local.tenant_bot_roles[s]
          scopes              = []
          assignment_required = false
          tenant              = s
          group_claims        = []
          id_token_claims     = []
        }
      } : {},
      t.graph ? {
        "${s}/graph" = {
          display_name        = "${var.display_name_prefix} Graph agent (${s})"
          audience            = "AzureADMyOrg"
          redirect_uris       = []
          roles               = local.tenant_graph_declared[s]
          consent_roles       = local.tenant_graph_consent[s]
          scopes              = []
          assignment_required = false
          tenant              = s
          group_claims        = []
          id_token_claims     = []
        }
      } : {},
      t.realm_broker ? {
        "${s}/broker" = {
          display_name        = "${var.display_name_prefix} sign-in (${s})"
          audience            = "AzureADMyOrg"
          redirect_uris       = [format(local.broker_redirect, coalesce(t.realm, "client-${s}"))]
          roles               = []
          consent_roles       = []
          scopes              = ["User.Read"]
          assignment_required = true
          tenant              = s
          group_claims        = ["SecurityGroup"]
          id_token_claims     = []
        }
      } : {},
      # Twenty hard-codes the common endpoint, so its app is multi-tenant (modules/twenty/README.md).
      t.twenty ? {
        "${s}/twenty" = {
          display_name = "${var.display_name_prefix} CRM (${s})"
          audience     = "AzureADMultipleOrgs"
          redirect_uris = [
            "https://${coalesce(t.crm_hostname, t.hostname)}/auth/microsoft/redirect",
            "https://${coalesce(t.crm_hostname, t.hostname)}/auth/microsoft-apis/get-access-token",
          ]
          roles               = []
          consent_roles       = []
          scopes              = ["openid", "email", "profile", "offline_access", "User.Read"]
          assignment_required = true
          tenant              = s
          group_claims        = []
          id_token_claims     = []
        }
      } : {},
      coalesce(t.rag_item_acl_enabled, var.rag_item_acl_enabled) ? {
        # One verifier per spoke. consent_roles stays empty. The secret is written only to this spoke's vault.
        "${s}/rag-item-acl" = {
          display_name        = "${var.display_name_prefix} RAG verifier (${s})"
          audience            = "AzureADMyOrg"
          redirect_uris       = []
          roles               = local.rag_verifier_roles
          consent_roles       = []
          scopes              = []
          assignment_required = false
          tenant              = s
          group_claims        = []
          id_token_claims     = []
        }
      } : {},
      t.mail ? {
        "${s}/mail" = {
          display_name        = "${var.display_name_prefix} site forms mail (${s})"
          audience            = "AzureADMyOrg"
          redirect_uris       = []
          roles               = ["Mail.Send"]
          consent_roles       = [] # Exchange Application RBAC (post-consent script), never an org-wide grant
          scopes              = []
          assignment_required = false
          tenant              = s
          group_claims        = []
          id_token_claims     = []
        }
      } : {},
    )
  ]...)

  # Created without consent: consent_roles stays empty even when admin_consent_enabled is true.
  # A person consents these rows from the printed commands. Sites.Selected still needs a site grant.
  unmanaged_apps = merge(
    var.hub_sharepoint_enabled ? {
      "hub-sharepoint" = {
        display_name        = "${var.display_name_prefix} hub SharePoint reader"
        audience            = "AzureADMyOrg"
        redirect_uris       = []
        roles               = local.hub_sharepoint_roles
        consent_roles       = []
        scopes              = []
        assignment_required = false
        tenant              = null
        group_claims        = []
        id_token_claims     = []
      }
    } : {},
  )

  apps = merge(local.hub_apps, local.unmanaged_apps, local.tenant_apps)

  app_role_grants = var.admin_consent_enabled ? merge([
    for k, a in local.apps : { for r in a.consent_roles : "${k}/${r}" => { app = k, role = r } }
  ]...) : {}

  delegated_grants = var.admin_consent_enabled ? { for k, a in local.apps : k => a.scopes if length(a.scopes) > 0 } : {}

  # Customer groups assigned to the tenant sign-in apps (assignment is required on both).
  sign_in_assignments = merge([
    for s, t in var.tenants : merge([
      for app in compact([t.realm_broker ? "${s}/broker" : "", t.twenty ? "${s}/twenty" : ""]) : {
        for g in t.sign_in_group_object_ids : "${app}/${g}" => { app = app, principal = g }
      }
    ]...)
  ]...)

  # Keyless Graph access: each tenant's Graph app trusts the three MCP service accounts.
  graph_federation = var.federated_credentials_enabled ? merge([
    for s, t in var.tenants : {
      for srv in local.graph_servers : "${s}/${srv}" => { app = "${s}/graph", server = srv }
    } if t.graph
  ]...) : {}

  bots = merge(
    var.hub_teams_bot_enabled ? {
      hub = {
        app                 = "hub-bot"
        name                = "bot-${var.name_prefix}-${var.name_suffix}-hub"
        display_name        = "${var.display_name_prefix} hub"
        hostname            = var.hub_hostname
        resource_group_name = var.hub_resource_group_name
        tenant              = null
        group_claims        = []
        id_token_claims     = []
      }
    } : {},
    {
      for s, t in var.tenants : s => {
        app                 = "${s}/bot"
        name                = "bot-${var.name_prefix}-${var.name_suffix}-t-${s}"
        display_name        = "${var.display_name_prefix} (${s})"
        hostname            = t.hostname
        resource_group_name = var.tenants_resource_group_name
        tenant              = s
        group_claims        = []
        id_token_claims     = []
      } if t.teams_bot
    },
  )

  # --- Key Vault secrets: logical name -> in-vault name (names.js keyVaultSecretName), vault, source ---
  # tenant--<slug>--KEY -> tenant vault "tenant--KEY-DASHED"; int--<server>--<slug>--KEY -> tenant vault
  # "int--<server>--KEY-DASHED"; platform--<group>--KEY -> platform vault "platform--<group>--KEY-DASHED".
  bot_fields    = { APP_ID = "client_id", APP_PASSWORD = "secret", TENANT_ID = "tenant_id" }
  client_fields = { CLIENT_ID = "client_id", CLIENT_SECRET = "secret" }
  int_fields    = { TENANT_ID = "tenant_id", CLIENT_ID = "client_id", CLIENT_SECRET = "secret" }

  hub_secrets = merge(
    # The hub bot's names are defined here (A11 consumes them): platform--hub-msteams--{APP_ID,APP_PASSWORD,TENANT_ID}.
    var.hub_teams_bot_enabled ? {
      for k, f in local.bot_fields : "platform--hub-msteams--${k}" => {
        vault = "platform", name = "platform--hub-msteams--${replace(k, "_", "-")}", app = "hub-bot", field = f
      }
    } : {},
    {
      for k, f in local.client_fields : "platform--keycloak--MICROSOFT_IDP_${k}" => {
        vault = "platform", name = "platform--keycloak--MICROSOFT-IDP-${replace(k, "_", "-")}", app = "hub-broker", field = f
      }
    },
    # Hub int-- names keep the hub slug and live in the platform vault (names.js keyVaultSecretName).
    var.hub_sharepoint_enabled ? {
      for k, f in local.int_fields : "int--sharepoint--hub--${k}" => {
        vault = "platform", name = "int--sharepoint--hub--${replace(k, "_", "-")}", app = "hub-sharepoint", field = f
      }
    } : {},
  )

  tenant_secrets = merge([
    for s, t in var.tenants : merge(
      t.teams_bot ? {
        for k, f in local.bot_fields : "tenant--${s}--TENANT_MSTEAMS_${k}" => {
          vault = "tenant/${s}", name = "tenant--TENANT-MSTEAMS-${replace(k, "_", "-")}", app = "${s}/bot", field = f
        }
      } : {},
      t.graph ? merge([
        for srv in local.graph_servers : {
          for k, f in local.int_fields : "int--${srv}--${s}--${k}" => {
            vault = "tenant/${s}", name = "int--${srv}--${replace(k, "_", "-")}", app = "${s}/graph", field = f
          }
        }
      ]...) : {},
      t.realm_broker ? {
        for k, f in local.client_fields : "platform--keycloak--${s}--MICROSOFT_IDP_${k}" => {
          vault = "platform", name = "platform--keycloak--${s}--MICROSOFT-IDP-${replace(k, "_", "-")}", app = "${s}/broker", field = f
        }
      } : {},
      t.twenty ? {
        for k, f in local.client_fields : "tenant--${s}--TWENTY_MICROSOFT_${k}" => {
          vault = "tenant/${s}", name = "tenant--TWENTY-MICROSOFT-${replace(k, "_", "-")}", app = "${s}/twenty", field = f
        }
      } : {},
      t.mail ? {
        for k, f in local.int_fields : "int--mail--${s}--${k}" => {
          vault = "tenant/${s}", name = "int--mail--${replace(k, "_", "-")}", app = "${s}/mail", field = f
        }
      } : {},
      coalesce(t.rag_item_acl_enabled, var.rag_item_acl_enabled) ? {
        "tenant--${s}--RAG_ITEM_ACL_GRAPH_CLIENT_SECRET" = {
          vault = "tenant/${s}", name = "tenant--RAG-ITEM-ACL-GRAPH-CLIENT-SECRET", app = "${s}/rag-item-acl", field = "secret"
        }
      } : {},
    )
  ]...)

  secrets = merge(local.hub_secrets, local.tenant_secrets)

  vault_ids = merge(
    { platform = var.platform_key_vault_id },
    { for s, id in var.tenant_key_vault_ids : "tenant/${s}" => id },
  )

  # Tenant vaults that receive a Terraform-written secret (the deployer needs Secrets Officer there).
  written_tenant_vaults = toset([for e in values(local.secrets) : trimprefix(e.vault, "tenant/") if startswith(e.vault, "tenant/")])
}

# --- Applications ---------------------------------------------------------------------

resource "azuread_application" "app" {
  for_each = local.apps

  display_name     = each.value.display_name
  sign_in_audience = each.value.audience
  owners           = local.owners
  notes            = "Managed by Terraform (axle terraform/azure/modules/entra, installation ${var.name_prefix}, key ${each.key})."

  lifecycle {
    precondition {
      condition = (
        each.value.tenant == null ||
        !endswith(each.key, "/graph") ||
        var.meeting_transcripts_enabled ||
        var.tenants[each.value.tenant].graph_roles == null ||
        (
          !contains(coalesce(var.tenants[each.value.tenant].graph_roles, []), "OnlineMeetings.Read.All") &&
          !contains(coalesce(var.tenants[each.value.tenant].graph_roles, []), "OnlineMeetingTranscript.Read.All")
        )
      )
      error_message = "OnlineMeetings.Read.All and OnlineMeetingTranscript.Read.All require meeting_transcripts_enabled."
    }

    precondition {
      condition     = var.hub_sharepoint_enabled || length(var.hub_sharepoint_sites) == 0
      error_message = "hub_sharepoint_sites requires hub_sharepoint_enabled."
    }
  }

  # Sign-in brokers: the security-group object ids in the tokens (the hub realm maps axle-hub-admins to
  # /hub-admins). More than 200 groups replace the claim with an overage marker (README).
  group_membership_claims = length(each.value.group_claims) > 0 ? each.value.group_claims : null

  dynamic "optional_claims" {
    for_each = length(each.value.id_token_claims) > 0 ? [1] : []

    content {
      dynamic "id_token" {
        for_each = each.value.id_token_claims

        content {
          name = id_token.value
        }
      }
    }
  }

  dynamic "web" {
    for_each = length(each.value.redirect_uris) > 0 ? [1] : []

    content {
      redirect_uris = concat(
        each.value.redirect_uris,
        !var.admin_consent_enabled && length(each.value.scopes) > 0 ? [local.consent_done_uri] : [],
      )

      implicit_grant {
        access_token_issuance_enabled = false
        id_token_issuance_enabled     = false
      }
    }
  }

  dynamic "required_resource_access" {
    for_each = length(each.value.roles) + length(each.value.scopes) > 0 ? [1] : []

    content {
      resource_app_id = local.graph_app_id

      dynamic "resource_access" {
        for_each = each.value.roles

        content {
          id   = data.azuread_service_principal.msgraph.app_role_ids[resource_access.value]
          type = "Role"
        }
      }

      dynamic "resource_access" {
        for_each = each.value.scopes

        content {
          id   = data.azuread_service_principal.msgraph.oauth2_permission_scope_ids[resource_access.value]
          type = "Scope"
        }
      }
    }
  }
}

# An earlier plan used one shared rag-item-acl app and copied its secret into every spoke vault.
# moved accepts the for_each key; removed does not. The shared app stays in Entra until a person
# revokes its grants and deletes it, after each spoke is using its own verifier secret.
moved {
  from = azuread_application.app["rag-item-acl"]
  to   = azuread_application.shared_rag_verifier
}

removed {
  from = azuread_application.shared_rag_verifier

  lifecycle {
    destroy = false
  }
}

moved {
  from = azuread_service_principal.app["rag-item-acl"]
  to   = azuread_service_principal.shared_rag_verifier
}

removed {
  from = azuread_service_principal.shared_rag_verifier

  lifecycle {
    destroy = false
  }
}

moved {
  from = azuread_application_password.app["rag-item-acl"]
  to   = azuread_application_password.shared_rag_verifier
}

removed {
  from = azuread_application_password.shared_rag_verifier

  lifecycle {
    destroy = false
  }
}

resource "azuread_service_principal" "app" {
  for_each = local.apps

  client_id                    = azuread_application.app[each.key].client_id
  app_role_assignment_required = each.value.assignment_required
  owners                       = local.owners
  notes                        = "Managed by Terraform (axle modules/entra, ${var.name_prefix})."
}

# A rotation token change creates the new secret first, rewrites the vault secrets, then deletes the old one.
resource "azuread_application_password" "app" {
  for_each = local.apps

  application_id      = azuread_application.app[each.key].id
  display_name        = "terraform-${lookup(var.secret_rotation, each.key, "initial")}"
  end_date            = var.secret_end_date
  rotate_when_changed = { rotation = lookup(var.secret_rotation, each.key, "initial") }

  lifecycle {
    create_before_destroy = true
  }
}

resource "azuread_application_federated_identity_credential" "graph" {
  for_each = local.graph_federation

  application_id = azuread_application.app[each.value.app].id
  display_name   = "aks-${var.mcp_namespace}-mcp-${each.value.server}"
  description    = "AKS workload identity of ${var.mcp_namespace}/mcp-${each.value.server}."
  audiences      = ["api://AzureADTokenExchange"]
  issuer         = var.aks_oidc_issuer
  subject        = "system:serviceaccount:${var.mcp_namespace}:mcp-${each.value.server}"

  lifecycle {
    precondition {
      condition     = var.aks_oidc_issuer != null
      error_message = "federated_credentials_enabled needs aks_oidc_issuer."
    }
  }
}

# --- Admin consent ----------------------------------------------------------------------

resource "azuread_app_role_assignment" "graph" {
  for_each = local.app_role_grants

  app_role_id         = data.azuread_service_principal.msgraph.app_role_ids[each.value.role]
  principal_object_id = azuread_service_principal.app[each.value.app].object_id
  resource_object_id  = data.azuread_service_principal.msgraph.object_id
}

resource "azuread_service_principal_delegated_permission_grant" "graph" {
  for_each = local.delegated_grants

  service_principal_object_id          = azuread_service_principal.app[each.key].object_id
  resource_service_principal_object_id = data.azuread_service_principal.msgraph.object_id
  claim_values                         = each.value
}

# --- Groups and sign-in assignments -----------------------------------------------------

resource "azuread_group" "hub_admins" {
  display_name            = var.group_names.hub_admins
  description             = "Axle hub administrators; the only assignment of the hub sign-in app."
  security_enabled        = true
  prevent_duplicate_names = true
  owners                  = local.owners
  members                 = var.hub_admin_members
}

resource "azuread_group" "aks_admins" {
  display_name            = var.group_names.aks_admins
  description             = "Axle AKS cluster administrators (Entra RBAC admin group)."
  security_enabled        = true
  prevent_duplicate_names = true
  owners                  = local.owners
  members                 = var.aks_admin_members
}

resource "azuread_group" "meeting_transcripts" {
  count = var.meeting_transcripts_enabled ? 1 : 0

  display_name            = var.group_names.meeting_transcripts
  description             = "Organizers whose Teams meetings the Axle Graph apps may read (Teams application access policy)."
  security_enabled        = true
  prevent_duplicate_names = true
  owners                  = local.owners
  members                 = var.meeting_transcript_members
}

resource "azuread_app_role_assignment" "hub_broker_admins" {
  count = var.group_assignment_enabled ? 1 : 0

  app_role_id         = local.default_role
  principal_object_id = azuread_group.hub_admins.object_id
  resource_object_id  = azuread_service_principal.app["hub-broker"].object_id
}

# Without Entra ID P1 a group cannot be assigned to an app: the hub admins are assigned one by one. The group
# still exists and still reaches Keycloak in the groups claim (group claims need no P1).
resource "azuread_app_role_assignment" "hub_broker_members" {
  for_each = var.group_assignment_enabled ? toset([]) : toset(var.hub_admin_members)

  app_role_id         = local.default_role
  principal_object_id = each.value
  resource_object_id  = azuread_service_principal.app["hub-broker"].object_id
}

moved {
  from = azuread_app_role_assignment.hub_broker_admins
  to   = azuread_app_role_assignment.hub_broker_admins[0]
}

resource "azuread_app_role_assignment" "sign_in" {
  for_each = local.sign_in_assignments

  app_role_id         = local.default_role
  principal_object_id = each.value.principal
  resource_object_id  = azuread_service_principal.app[each.value.app].object_id
}

# --- Azure Bots -------------------------------------------------------------------------

resource "azurerm_bot_service_azure_bot" "bot" {
  for_each = local.bots

  name                    = each.value.name
  display_name            = each.value.display_name
  resource_group_name     = each.value.resource_group_name
  location                = "global"
  sku                     = var.bot_sku
  microsoft_app_id        = azuread_application.app[each.value.app].client_id
  microsoft_app_type      = "SingleTenant"
  microsoft_app_tenant_id = local.tenant_id
  endpoint                = "https://${each.value.hostname}/api/messages"
  tags                    = merge(var.tags, each.value.tenant == null ? { "axle-plane" = "hub" } : { "axle-plane" = "tenant", "axle-tenant" = each.value.tenant })
}

resource "azurerm_bot_channel_ms_teams" "bot" {
  for_each = local.bots

  bot_name            = azurerm_bot_service_azure_bot.bot[each.key].name
  location            = azurerm_bot_service_azure_bot.bot[each.key].location
  resource_group_name = each.value.resource_group_name
}

# --- Key Vault --------------------------------------------------------------------------

# modules/keyvault gives the deployer Key Vault Administrator on the platform vault only; the
# tenant vaults that receive Entra credentials get Secrets Officer for it here.
resource "azurerm_role_assignment" "deployer_tenant_vault" {
  for_each = local.written_tenant_vaults

  scope                = lookup(var.tenant_key_vault_ids, each.key, null)
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azuread_client_config.current.object_id

  lifecycle {
    precondition {
      condition     = contains(keys(var.tenant_key_vault_ids), each.key)
      error_message = "Tenant ${each.key} has no entry in tenant_key_vault_ids."
    }
  }
}

resource "azurerm_key_vault_secret" "entra" {
  for_each = local.secrets

  name         = each.value.name
  key_vault_id = lookup(local.vault_ids, each.value.vault, null)
  content_type = "text/plain"
  tags         = { "axle-name" = each.key, "axle-managed-by" = "terraform" }

  value = (
    each.value.field == "client_id" ? azuread_application.app[each.value.app].client_id :
    each.value.field == "tenant_id" ? local.tenant_id :
    azuread_application_password.app[each.value.app].value
  )

  depends_on = [azurerm_role_assignment.deployer_tenant_vault]

  lifecycle {
    precondition {
      condition     = contains(keys(local.vault_ids), each.value.vault)
      error_message = "No vault for ${each.key}: every tenant in var.tenants needs an entry in tenant_key_vault_ids."
    }
  }
}
