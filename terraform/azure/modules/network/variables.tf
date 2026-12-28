variable "name_prefix" {
  description = "Short installation prefix (3-6 lowercase alphanumerics)."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]{2,5}$", var.name_prefix))
    error_message = "name_prefix must be 3-6 lowercase alphanumerics starting with a letter."
  }
}

variable "location" {
  description = "Azure region."
  type        = string
}

variable "resource_group_name" {
  description = "Resource group for the VNet, NSG, NAT Gateway, public IPs and private DNS zones (rg-<prefix>-network)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "address_space" {
  description = "VNet address space. Pods use the AKS overlay CIDR, not this range."
  type        = list(string)
  default     = ["10.40.0.0/16"]

  validation {
    condition     = length(var.address_space) > 0 && alltrue([for c in var.address_space : can(cidrhost(c, 0))])
    error_message = "address_space must be a non-empty list of CIDRs."
  }
}

variable "subnet_cidrs" {
  description = "Subnet CIDRs inside address_space. agc needs at least a /24; postgres and mysql need a dedicated delegated subnet each."
  type = object({
    nodes             = optional(string, "10.40.0.0/20")
    postgres          = optional(string, "10.40.16.0/24")
    mysql             = optional(string, "10.40.17.0/24")
    private_endpoints = optional(string, "10.40.18.0/24")
    agc               = optional(string, "10.40.20.0/24")
  })
  default = {}

  validation {
    condition     = alltrue([for k, c in var.subnet_cidrs : can(cidrhost(c, 0))])
    error_message = "Every subnet_cidrs entry must be a CIDR."
  }

  validation {
    condition     = tonumber(split("/", var.subnet_cidrs.agc)[1]) <= 24
    error_message = "The agc subnet must be a /24 or larger (Application Gateway for Containers requirement)."
  }
}

variable "mysql_subnet_enabled" {
  description = "Create the delegated MySQL Flexible Server subnet."
  type        = bool
  default     = true
}

variable "agc_subnet_enabled" {
  description = "Create the subnet delegated to Application Gateway for Containers (edge = agc)."
  type        = bool
  default     = false
}

variable "nat_gateway_enabled" {
  description = "Egress through a NAT Gateway on the nodes subnet (standard profile). False creates a static outbound public IP for the AKS load balancer instead (small profile)."
  type        = bool
  default     = false
}

variable "node_service_endpoints" {
  description = "Service endpoints on the nodes subnet, used when PaaS firewalls allow the subnet instead of private endpoints (e.g. Microsoft.Storage, Microsoft.KeyVault, Microsoft.CognitiveServices)."
  type        = list(string)
  default     = []
}

variable "edge_inbound_open" {
  description = "Allow inbound TCP 80/443 from Internet on the nodes NSG (edge = ngf: the Standard Load Balancer forwards straight to the nodes)."
  type        = bool
  default     = false
}

variable "private_dns_zones" {
  description = "Private DNS zones to create and link, by key: postgres, mysql, vault, blob, acr, cognitiveservices, openai, aiservices."
  type        = list(string)
  default     = ["postgres", "mysql"]

  validation {
    condition = alltrue([for z in var.private_dns_zones : contains(
      ["postgres", "mysql", "vault", "blob", "acr", "cognitiveservices", "openai", "aiservices"], z
    )])
    error_message = "Unknown private DNS zone key."
  }
}
