variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "name_suffix" {
  description = "8 lowercase hex characters that make the global custom subdomain unique."
  type        = string

  validation {
    condition     = can(regex("^[a-f0-9]{8}$", var.name_suffix))
    error_message = "name_suffix must be 8 lowercase hex characters."
  }
}

variable "location" {
  description = "Azure region (East US 2 per PRD D16: confirm every deployment type there before applying)."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group for the Foundry resource (rg-<prefix>-platform)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "local_auth_enabled" {
  description = "Allow API-key auth. Default false: LiteLLM authenticates with its Entra workload identity. Turned on anyway when a deployment uses auth = key."
  type        = bool
  default     = false
}

variable "private_endpoints_enabled" {
  description = "Create a private endpoint registered in the cognitiveservices, openai and services.ai zones."
  type        = bool
  default     = false
}

variable "private_endpoint_subnet_id" {
  description = "Private endpoint subnet (required when private_endpoints_enabled)."
  type        = string
  default     = null
}

variable "private_dns_zone_ids" {
  description = "Zone ids for privatelink.cognitiveservices.azure.com, privatelink.openai.azure.com and privatelink.services.ai.azure.com (required when private_endpoints_enabled)."
  type        = list(string)
  default     = []
}

variable "public_network_access_enabled" {
  description = "Public endpoint (behind network_acls default Deny). null = off when the private endpoint is on."
  type        = bool
  default     = null
}

variable "allowed_ip_ranges" {
  description = "Public IPs/CIDRs allowed through the Foundry firewall."
  type        = list(string)
  default     = []
}

variable "allowed_subnet_ids" {
  description = "Subnets (with the Microsoft.CognitiveServices service endpoint) allowed through the firewall."
  type        = list(string)
  default     = []
}

variable "deployments" {
  description = <<-EOT
    Model deployments keyed by deployment name (LiteLLM azure/<name> or azure_ai/<name>). model_format OpenAI for
    Azure OpenAI; Cohere or Anthropic for the partner models (Claude needs the Marketplace offer accepted in the
    subscription first, PRD D5). capacity is in thousands of tokens per minute and needs that much quota in the
    region. auth "entra" (default) is keyless through the llm-proxy workload identity; "key" turns local auth on
    for the whole resource and writes its key to the platform vault (key_vault_id) for LiteLLM to read.
  EOT
  type = map(object({
    model_format           = optional(string, "OpenAI")
    model_name             = string
    model_version          = string
    sku_name               = optional(string, "DataZoneStandard")
    capacity               = optional(number, 10)
    rai_policy_name        = optional(string)
    version_upgrade_option = optional(string, "NoAutoUpgrade")
    auth                   = optional(string, "entra")
  }))
  default = {}

  validation {
    condition     = alltrue([for k, d in var.deployments : can(regex("^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$", k)) && d.capacity > 0])
    error_message = "Deployment names must be 2-64 characters of letters, digits, dot, dash or underscore; capacity must be positive."
  }

  validation {
    condition     = alltrue([for d in values(var.deployments) : contains(["entra", "key"], d.auth)])
    error_message = "Deployment auth must be entra (keyless, the default) or key (Key Vault fallback)."
  }

  validation {
    condition     = alltrue([for d in values(var.deployments) : contains(["OpenAI", "Cohere", "Anthropic"], d.model_format)])
    error_message = "model_format must be OpenAI, Cohere or Anthropic (the formats the fleet catalog knows how to call)."
  }

  validation {
    condition     = alltrue([for d in values(var.deployments) : contains(["DataZoneStandard", "GlobalStandard", "Standard", "DataZoneProvisionedManaged", "GlobalProvisionedManaged", "ProvisionedManaged"], d.sku_name)])
    error_message = "sku_name must be an Azure OpenAI deployment type (DataZoneStandard by default)."
  }
}

variable "roles" {
  description = <<-EOT
    LiteLLM role alias -> deployment key (default, leaf, planner, coder, reviewer, judge, compactor, oss-max, vision,
    embed, rerank, transcribe, ...). Every value must be a key of deployments; output roles maps each alias to its
    deployment name for the fleet catalog (tools/fleet/new-fleet.py).
  EOT
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for r in keys(var.roles) : can(regex("^[a-z][a-z0-9.-]{0,39}$", r))])
    error_message = "Role names are lowercase LiteLLM aliases (letters, digits, dot, dash)."
  }
}

variable "key_vault_id" {
  description = "Platform vault that receives the resource key when a deployment uses auth = key (null: keyless only)."
  type        = string
  default     = null
}

variable "api_key_secret_name" {
  description = "Key Vault secret name of the resource key (logical platform--llm-proxy--FOUNDRY_API_KEY)."
  type        = string
  default     = "platform--llm-proxy--FOUNDRY-API-KEY"
}

variable "llm_proxy_principal_id" {
  description = "Principal id of the llm-proxy workload identity (modules/identities)."
  type        = string
}

variable "llm_proxy_role_names" {
  description = "Roles granted to llm-proxy on the Foundry resource. Cognitive Services User is added when a Cohere or Anthropic deployment exists (azure_ai/ calls, scope https://ai.azure.com/.default)."
  type        = list(string)
  default     = ["Cognitive Services OpenAI User"]
}

variable "project_name" {
  description = "Default Foundry project on the account (Foundry portal access). null: no project and project management off."
  type        = string
  default     = "axle"

  validation {
    condition     = var.project_name == null || can(regex("^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,63}$", var.project_name))
    error_message = "project_name must be 2-64 letters, digits, dot, dash or underscore."
  }
}

variable "project_display_name" {
  description = "Display name of the default Foundry project."
  type        = string
  default     = "Axle"
}

variable "project_description" {
  description = "Description of the default Foundry project. null: \"Axle installation <name_prefix>: model deployments for the hub and spokes\"."
  type        = string
  default     = null
}
