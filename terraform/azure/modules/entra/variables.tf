variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics); appears in app, bot and group names."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "Short hash that makes Azure Bot names globally unique (the root passes sha1(subscription)[0:8])."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9]{4,8}$", var.name_suffix))
    error_message = "name_suffix must be 4-8 lowercase alphanumerics."
  }
}

variable "display_name_prefix" {
  description = "Prefix of every app registration display name (what admins see in Entra and in consent prompts)."
  type        = string
  default     = "Axle"
}

variable "hub_resource_group_name" {
  description = "Resource group for the hub Azure Bot."
  type        = string
}

variable "tenants_resource_group_name" {
  description = "Resource group for the per-tenant Azure Bots."
  type        = string
}

variable "bot_sku" {
  description = "Azure Bot SKU. Teams is a standard channel (no message charge on F0); S1 only for premium channels."
  type        = string
  default     = "F0"

  validation {
    condition     = contains(["F0", "S1"], var.bot_sku)
    error_message = "bot_sku must be F0 or S1."
  }
}

variable "tags" {
  description = "Tags applied to the Azure Bots."
  type        = map(string)
  default     = {}
}

# --- Hostnames (tenant data, from the env's tfvars) ---------------------------------

variable "auth_hostname" {
  description = "Keycloak hostname; broker redirect URIs are https://<auth_hostname>/realms/<realm>/broker/microsoft/endpoint."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.auth_hostname))
    error_message = "auth_hostname must be a lowercase DNS name."
  }
}

variable "hub_hostname" {
  description = "Hub gateway hostname; the hub bot messaging endpoint is https://<hub_hostname>/api/messages."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.hub_hostname))
    error_message = "hub_hostname must be a lowercase DNS name."
  }
}

variable "hub_realm" {
  description = "Keycloak hub realm name (keycloak.realmBootstrap.hubRealm.name)."
  type        = string
  default     = "hub"
}

variable "hub_teams_bot_enabled" {
  description = "Create the hub Teams bot (app, Azure Bot, Teams channel; plan unit A11)."
  type        = bool
  default     = true
}

# --- Tenants --------------------------------------------------------------------------

variable "tenants" {
  description = <<-EOT
    Tenant slug -> Entra objects for that spoke. Every slug needs an entry in tenant_key_vault_ids.
      hostname         spoke gateway host (Teams messaging endpoint https://<hostname>/api/messages, Teams validDomains)
      crm_hostname     Twenty host (redirects /auth/microsoft/redirect, /auth/microsoft-apis/get-access-token); required when twenty
      realm            Keycloak realm (default client-<slug>)
      graph            Graph agent app for mcp-ms-teams, mcp-sharepoint, mcp-outlook
      graph_roles      Graph application permissions of that app (null = the union from the three MCP READMEs, see locals)
      realm_broker     dedicated single-tenant Keycloak broker app for the realm (chart dedicatedApp: true)
      teams_bot        spoke Teams bot app + Azure Bot + Teams channel
      twenty           multi-tenant Twenty sign-in app
      mail             site-forms mail app (Mail.Send, scoped by Exchange Application RBAC in m365-post-consent.ps1)
      mail_mailboxes   mailboxes the mail app may send as (post-consent script input)
      graph_mailboxes  mailboxes the Graph app may read, draft, and edit calendars for (Exchange RBAC; addresses are not Graph consent)
      bot_files_read_all_enabled  spoke bot Files.Read.All for the channel-image fallback; default off
      bot_chat_read_all_enabled   spoke bot Chat.Read.All for that same fallback; default off
      rag_item_acl_enabled        this spoke's RAG verifier app; null follows the module flag rag_item_acl_enabled
      sharepoint_sites Sites.Selected grants for the Graph app: { site = "<host>:/sites/<path>" or site id, role = read|write|manage|fullcontrol }
      sign_in_group_object_ids  groups assigned to the realm broker and Twenty apps (assignment is required on both)
  EOT
  type = map(object({
    hostname                   = string
    crm_hostname               = optional(string)
    realm                      = optional(string)
    graph                      = optional(bool, true)
    graph_roles                = optional(list(string))
    realm_broker               = optional(bool, true)
    teams_bot                  = optional(bool, false)
    bot_files_read_all_enabled = optional(bool, false)
    bot_chat_read_all_enabled  = optional(bool, false)
    rag_item_acl_enabled       = optional(bool)
    twenty                     = optional(bool, false)
    mail                       = optional(bool, false)
    mail_mailboxes             = optional(list(string), [])
    graph_mailboxes            = optional(list(string), [])
    sharepoint_sites           = optional(list(object({ site = string, role = optional(string, "write") })), [])
    sign_in_group_object_ids   = optional(list(string), [])
  }))
  default = {}

  validation {
    condition     = alltrue([for s in keys(var.tenants) : can(regex("^[a-z][a-z0-9-]{1,30}[a-z0-9]$", s)) && !strcontains(s, "--")])
    error_message = "Tenant slugs must match ^[a-z][a-z0-9-]{1,30}[a-z0-9]$ without consecutive hyphens."
  }

  validation {
    condition     = !contains(keys(var.tenants), "hub")
    error_message = "hub is reserved (names.js DEFAULT_HUB_SLUG) and cannot be a tenant slug."
  }

  validation {
    condition = alltrue(flatten([for t in values(var.tenants) : [
      for h in compact([t.hostname, t.crm_hostname]) : can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", h))
    ]]))
    error_message = "Tenant hostname and crm_hostname must be lowercase DNS names."
  }

  validation {
    condition     = alltrue([for t in values(var.tenants) : !t.twenty || t.crm_hostname != null])
    error_message = "A tenant with twenty = true needs crm_hostname."
  }

  validation {
    condition     = alltrue(flatten([for t in values(var.tenants) : [for r in coalesce(t.graph_roles, []) : can(regex("^[A-Z][A-Za-z]+(\\.[A-Za-z]+)+$", r))]]))
    error_message = "graph_roles entries must be Graph application permission names such as Sites.Selected."
  }

  validation {
    condition     = alltrue(flatten([for t in values(var.tenants) : [for p in t.sharepoint_sites : contains(["read", "write", "manage", "fullcontrol"], p.role)]]))
    error_message = "sharepoint_sites role must be read, write, manage or fullcontrol."
  }

  validation {
    condition     = alltrue(flatten([for t in values(var.tenants) : [for m in t.mail_mailboxes : can(regex("^[^@\\s]+@[^@\\s]+$", m))]]))
    error_message = "mail_mailboxes must be e-mail addresses."
  }

  validation {
    condition     = alltrue(flatten([for t in values(var.tenants) : [for m in t.graph_mailboxes : can(regex("^[^@\\s]+@[^@\\s]+$", m))]]))
    error_message = "graph_mailboxes must be e-mail addresses."
  }

  validation {
    condition     = alltrue([for t in values(var.tenants) : t.graph || length(t.graph_mailboxes) == 0])
    error_message = "graph_mailboxes requires graph = true."
  }

  validation {
    condition     = alltrue([for t in values(var.tenants) : t.teams_bot || (!t.bot_files_read_all_enabled && !t.bot_chat_read_all_enabled)])
    error_message = "bot_files_read_all_enabled and bot_chat_read_all_enabled require teams_bot = true."
  }

  validation {
    condition     = alltrue(flatten([for t in values(var.tenants) : [for g in t.sign_in_group_object_ids : can(regex("^[0-9a-fA-F-]{36}$", g))]]))
    error_message = "sign_in_group_object_ids must be GUIDs."
  }
}

# --- Groups ---------------------------------------------------------------------------

variable "group_assignment_enabled" {
  description = "Assign groups to the sign-in apps (axle-hub-admins to the hub broker). Group-based assignment needs Microsoft Entra ID P1 or P2; false assigns each hub_admin_members principal to the hub broker directly (tenants on the free edition)."
  type        = bool
  default     = true
}

variable "hub_admin_members" {
  description = "Object ids (users or groups) of axle-hub-admins; the group is the only assignment of the hub broker app."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.hub_admin_members : can(regex("^[0-9a-fA-F-]{36}$", m))])
    error_message = "hub_admin_members must be object ids (GUIDs)."
  }
}

variable "aks_admin_members" {
  description = "Object ids of the AKS admins group (cluster-admin through Entra RBAC)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.aks_admin_members : can(regex("^[0-9a-fA-F-]{36}$", m))])
    error_message = "aks_admin_members must be object ids (GUIDs)."
  }
}

variable "meeting_transcripts_enabled" {
  description = "Create the meeting-transcript scope group (Teams application access policy target for the Graph apps)."
  type        = bool
  default     = false
}

variable "meeting_transcript_members" {
  description = "Object ids of the organizers whose meetings the Graph apps may read (meeting-transcript group)."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.meeting_transcript_members : can(regex("^[0-9a-fA-F-]{36}$", m))])
    error_message = "meeting_transcript_members must be object ids (GUIDs)."
  }
}

variable "group_names" {
  description = "Display names of the groups (prevent_duplicate_names is on: an existing group of that name fails the apply; import it instead)."
  type = object({
    hub_admins          = optional(string, "axle-hub-admins")
    aks_admins          = optional(string, "axle-aks-admins")
    meeting_transcripts = optional(string, "axle-meeting-transcripts")
  })
  default = {}
}

variable "group_owner_object_ids" {
  description = "Extra owners of the groups and applications (the Terraform identity is always an owner)."
  type        = list(string)
  default     = []
}

# --- Consent, credentials, workload identity ----------------------------------------

variable "admin_consent_enabled" {
  description = "Opt in to granting admin consent from Terraform (app role assignments and delegated grants). Default false: Terraform creates the registrations and a person consents from the checklist. True needs Privileged Role Administrator and keeps that existing path. The hub SharePoint reader, the RAG verifier, and Exchange-scoped mailbox roles are never consented here."
  type        = bool
  default     = false
}

variable "hub_sharepoint_enabled" {
  description = "Create the hub SharePoint reader app (Sites.Selected only). Terraform does not consent it and does not grant a site."
  type        = bool
  default     = false
}

variable "hub_sharepoint_sites" {
  description = "Sites.Selected grants for the hub SharePoint reader: { site = \"<host>:/sites/<path>\" or site id, role = read|write|manage|fullcontrol }. Applied by m365-post-consent.ps1, not by Entra admin consent."
  type        = list(object({ site = string, role = optional(string, "read") }))
  default     = []

  validation {
    condition     = alltrue([for p in var.hub_sharepoint_sites : contains(["read", "write", "manage", "fullcontrol"], p.role)])
    error_message = "hub_sharepoint_sites role must be read, write, manage or fullcontrol."
  }
}

variable "rag_item_acl_enabled" {
  description = "Default for each spoke's RAG verifier app (Files.Read.All and GroupMember.Read.All). A spoke's rag_item_acl_enabled overrides this. Terraform does not consent these apps. Each secret is written only to that spoke's vault."
  type        = bool
  default     = false
}

variable "secret_rotation" {
  description = "Application key -> rotation token (e.g. a date). Changing a token replaces that app's client secret (new one first) and rewrites its Key Vault secrets. Keys: hub-bot, hub-broker, hub-sharepoint, <slug>/rag-item-acl, <slug>/bot, <slug>/graph, <slug>/broker, <slug>/twenty, <slug>/mail."
  type        = map(string)
  default     = {}
}

variable "secret_end_date" {
  description = "Expiry of new client secrets (RFC 3339). null = the provider default (two years from creation)."
  type        = string
  default     = null
}

variable "federated_credentials_enabled" {
  description = "Federate each tenant's Graph app with the MCP service accounts through aks_oidc_issuer (a flag, because the issuer is unknown until AKS exists)."
  type        = bool
  default     = true
}

variable "aks_oidc_issuer" {
  description = "AKS OIDC issuer URL; the Graph apps trust the MCP service accounts through it (keyless). null skips the federated credentials."
  type        = string
  default     = null
}

variable "mcp_namespace" {
  description = "Namespace of the MCP server service accounts (mcp-ms-teams, mcp-sharepoint, mcp-outlook)."
  type        = string
  default     = "platform"
}

# --- Key Vault ------------------------------------------------------------------------

variable "platform_key_vault_id" {
  description = "Platform vault id (platform--keycloak--*, platform--hub-msteams--*)."
  type        = string
}

variable "tenant_key_vault_ids" {
  description = "Tenant slug -> vault id (tenant--* and int--* secrets of that tenant)."
  type        = map(string)
  default     = {}
}
