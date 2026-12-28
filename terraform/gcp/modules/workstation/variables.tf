variable "project_id" {
  description = "Project that hosts the VM."
  type        = string
}

variable "zone" {
  description = "Zone for the VM (inside the cluster region)."
  type        = string

  validation {
    condition     = can(regex("^[a-z]+-[a-z]+[0-9]-[a-z]$", var.zone))
    error_message = "zone must be a GCP zone such as us-central1-a."
  }
}

variable "name" {
  description = "Instance name."
  type        = string
  default     = "axle-workstation"
}

variable "machine_type" {
  description = "Machine type. Plan 4.5 specifies e2-small."
  type        = string
  default     = "e2-small"

  validation {
    condition     = can(regex("^e2-(micro|small|medium)$", var.machine_type))
    error_message = "machine_type must be e2-micro, e2-small or e2-medium; this is a break-glass box, not a build server."
  }
}

variable "image" {
  description = "Boot image (family or specific image)."
  type        = string
  default     = "debian-cloud/debian-12"
}

variable "disk_size_gb" {
  description = "Boot disk size in GB."
  type        = number
  default     = 30
}

variable "subnetwork_self_link" {
  description = "Subnet self link (the GKE node subnet, so the VM is inside the cluster's authorized range)."
  type        = string
}

variable "network_tag" {
  description = "Network tag matched by the IAP SSH firewall rule."
  type        = string
  default     = "workstation"
}

variable "service_account_id" {
  description = "Account ID for the VM's service account."
  type        = string
  default     = "workstation"
}

variable "deletion_protection" {
  description = "Prevent deletion of the VM."
  type        = bool
  default     = true
}

variable "terraform_version" {
  description = "Terraform version installed on the workstation."
  type        = string
  default     = "1.15.5"

  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+$", var.terraform_version))
    error_message = "terraform_version must be X.Y.Z."
  }
}

variable "iap_tunnel_members" {
  description = "IAM members (user:, group:) allowed to open IAP tunnels to this instance."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.iap_tunnel_members : can(regex("^(user|group):", m))])
    error_message = "iap_tunnel_members must be human principals (user: or group:), never serviceAccount:."
  }
}

variable "oslogin_admin_members" {
  description = "IAM members granted roles/compute.osAdminLogin on this instance only."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for m in var.oslogin_admin_members : can(regex("^(user|group):", m))])
    error_message = "oslogin_admin_members must be human principals (user: or group:)."
  }
}

variable "labels" {
  description = "Labels applied to the VM and disk."
  type        = map(string)
  default     = {}
}
