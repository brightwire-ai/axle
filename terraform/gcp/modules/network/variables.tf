variable "project_id" {
  description = "Project that hosts the VPC."
  type        = string
}

variable "region" {
  description = "Region for the GKE subnet, Cloud NAT and proxy-only subnet."
  type        = string

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]$", var.region))
    error_message = "region must be a GCP region such as us-central1."
  }
}

variable "network_name" {
  description = "Name of the VPC."
  type        = string
  default     = "axle-vpc"
}

variable "subnet_name" {
  description = "Name of the primary (node) subnet."
  type        = string
  default     = "axle-gke"
}

variable "subnet_cidr" {
  description = "Primary CIDR for GKE nodes and the workstation."
  type        = string
  default     = "10.10.0.0/20"

  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0))
    error_message = "subnet_cidr must be a valid IPv4 CIDR."
  }
}

variable "pods_range_name" {
  description = "Name of the secondary range for pods."
  type        = string
  default     = "pods"
}

variable "pods_cidr" {
  description = "Secondary CIDR for GKE pods."
  type        = string
  default     = "10.20.0.0/16"

  validation {
    condition     = can(cidrhost(var.pods_cidr, 0))
    error_message = "pods_cidr must be a valid IPv4 CIDR."
  }
}

variable "services_range_name" {
  description = "Name of the secondary range for services."
  type        = string
  default     = "services"
}

variable "services_cidr" {
  description = "Secondary CIDR for GKE services."
  type        = string
  default     = "10.30.0.0/20"

  validation {
    condition     = can(cidrhost(var.services_cidr, 0))
    error_message = "services_cidr must be a valid IPv4 CIDR."
  }
}

variable "create_proxy_only_subnet" {
  description = "Create the REGIONAL_MANAGED_PROXY subnet required by regional external HTTPS load balancers (GKE Gateway API)."
  type        = bool
  default     = true
}

variable "proxy_only_cidr" {
  description = "CIDR for the proxy-only subnet."
  type        = string
  default     = "10.40.0.0/23"

  validation {
    condition     = can(cidrhost(var.proxy_only_cidr, 0))
    error_message = "proxy_only_cidr must be a valid IPv4 CIDR."
  }
}

variable "psa_range_prefix_length" {
  description = "Prefix length of the Private Service Access range reserved for Cloud SQL."
  type        = number
  default     = 20

  validation {
    condition     = var.psa_range_prefix_length >= 16 && var.psa_range_prefix_length <= 24
    error_message = "psa_range_prefix_length must be between 16 and 24."
  }
}

variable "psa_range_address" {
  description = "Optional fixed first address of the PSA range (e.g. 10.50.0.0). Leave null to let Google allocate."
  type        = string
  default     = null
}

variable "enable_nat" {
  description = "Create Cloud Router + Cloud NAT so private nodes can reach the internet for egress."
  type        = bool
  default     = true
}

variable "nat_min_ports_per_vm" {
  description = "Minimum NAT ports per VM."
  type        = number
  default     = 128
}

variable "nat_log_filter" {
  description = "Cloud NAT logging filter."
  type        = string
  default     = "ERRORS_ONLY"

  validation {
    condition     = contains(["ERRORS_ONLY", "TRANSLATIONS_ONLY", "ALL"], var.nat_log_filter)
    error_message = "nat_log_filter must be ERRORS_ONLY, TRANSLATIONS_ONLY or ALL."
  }
}

variable "flow_log_sampling" {
  description = "VPC flow log sampling rate (0.0-1.0) on the GKE subnet. 0.1 keeps a sample for troubleshooting; 0.5 stored about five times the volume."
  type        = number
  default     = 0.1

  validation {
    condition     = var.flow_log_sampling >= 0 && var.flow_log_sampling <= 1
    error_message = "flow_log_sampling must be between 0 and 1."
  }
}

variable "workstation_tag" {
  description = "Network tag that identifies the break-glass workstation for the IAP SSH rule."
  type        = string
  default     = "workstation"
}

variable "allow_internal" {
  description = "Create an allow rule for traffic between the VPC's own node/pod/service ranges."
  type        = bool
  default     = true
}

variable "labels" {
  description = "Labels applied to labelable resources."
  type        = map(string)
  default     = {}
}

variable "enable_googleapis_private_dns" {
  description = <<-EOT
    Create a private Cloud DNS zone for googleapis.com that answers cloud
    control-plane names with the restricted Private Google Access VIP
    (199.36.153.4/30), while exact Google Workspace API names use the Private
    Google Access VIP (199.36.153.8/30). Required for spoke sidecars: the tenant network baseline
    (charts/axle-spoke network.googleApis.cidrs) allows egress only to that VIP,
    and without the zone the public Google front ends are resolved and blocked
    (verified live 2026-09-20). Applies to the whole VPC: every workload's
    Google API traffic moves to the restricted VIP, which serves only
    VPC-SC-supported APIs (Storage, STS, IAM Credentials, Secret Manager,
    Vertex AI, Cloud SQL Admin, Logging, Monitoring, GKE are all supported).
    Workspace APIs are not VPC-SC services and return 403 on the restricted VIP,
    so Drive, Docs, Sheets, Gmail, Calendar and www.googleapis.com are routed to
    the Private VIP instead.
  EOT
  type        = bool
  default     = false
}
