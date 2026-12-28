variable "project_id" {
  description = "Project that hosts the zone."
  type        = string
}

variable "zone_name" {
  description = "Managed zone resource name."
  type        = string
  default     = "axle"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.zone_name))
    error_message = "zone_name must be a valid Cloud DNS zone name."
  }
}

variable "dns_zone_domain" {
  description = "Delegated subdomain served by this zone, e.g. axle.example.com (trailing dot optional)."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}\\.?$", var.dns_zone_domain))
    error_message = "dns_zone_domain must be a DNS name such as axle.example.com."
  }
}

variable "description" {
  description = "Zone description."
  type        = string
  default     = "Axle hub delegated zone (managed by Terraform)"
}

variable "dnssec" {
  description = "Enable DNSSEC signing. Remember to publish the DS record in the parent zone."
  type        = bool
  default     = true
}

variable "enable_logging" {
  description = "Enable Cloud DNS query logging."
  type        = bool
  default     = false
}

variable "records" {
  description = "Records to create. name is relative to the zone ('' or '@' for apex)."
  type = list(object({
    name    = string
    type    = string
    ttl     = optional(number, 300)
    rrdatas = list(string)
  }))
  default = []

  validation {
    condition     = alltrue([for r in var.records : contains(["A", "AAAA", "CNAME", "TXT", "MX", "NS", "CAA", "SRV"], r.type)])
    error_message = "Record type must be one of A, AAAA, CNAME, TXT, MX, NS, CAA, SRV."
  }
}

variable "labels" {
  description = "Labels applied to the zone."
  type        = map(string)
  default     = {}
}
