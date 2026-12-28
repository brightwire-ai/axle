variable "zone_name" {
  description = "Delegated platform zone, e.g. axle.example.com (PRD D10: a subdomain of the customer's domain)."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,}$", var.zone_name))
    error_message = "zone_name must be a lowercase DNS name."
  }
}

variable "resource_group_name" {
  description = "Resource group for the zone (rg-<prefix>-network)."
  type        = string
}

variable "tags" {
  description = "Tags applied to the zone."
  type        = map(string)
  default     = {}
}

variable "edge_record_type" {
  description = "How names reach the edge: A (apex + wildcard to edge_ipv4; NGINX Gateway Fabric), CNAME (wildcard to edge_cname; Application Gateway for Containers has an FQDN, no IP), or none."
  type        = string
  default     = "A"

  validation {
    condition     = contains(["A", "CNAME", "none"], var.edge_record_type)
    error_message = "edge_record_type must be A, CNAME or none."
  }
}

variable "edge_ipv4" {
  description = "Edge public IPv4 (edge_record_type = A)."
  type        = string
  default     = null
}

variable "edge_cname" {
  description = "Edge FQDN (edge_record_type = CNAME), e.g. the AGC frontend FQDN."
  type        = string
  default     = null
}

variable "ttl" {
  description = "TTL of the edge records in seconds."
  type        = number
  default     = 300
}
