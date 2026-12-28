variable "project_id" {
  description = "Project that hosts the cluster."
  type        = string
}

variable "region" {
  description = "Region for the regional Autopilot cluster."
  type        = string
}

variable "cluster_name" {
  description = "Cluster name."
  type        = string
  default     = "axle"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{0,38}[a-z0-9]$", var.cluster_name))
    error_message = "cluster_name must be 2-40 lowercase alphanumeric/hyphen characters."
  }
}

variable "network_self_link" {
  description = "VPC self link."
  type        = string
}

variable "subnet_self_link" {
  description = "Node subnet self link."
  type        = string
}

variable "pods_range_name" {
  description = "Secondary range name for pods."
  type        = string
}

variable "services_range_name" {
  description = "Secondary range name for services."
  type        = string
}

variable "master_ipv4_cidr_block" {
  description = "/28 CIDR for the control plane (must not overlap any VPC range)."
  type        = string
  default     = "172.16.0.0/28"

  validation {
    condition     = can(regex("/28$", var.master_ipv4_cidr_block)) && can(cidrhost(var.master_ipv4_cidr_block, 0))
    error_message = "master_ipv4_cidr_block must be a valid /28."
  }
}

variable "enable_private_endpoint" {
  description = "Disable the public control plane endpoint entirely. When false, the public endpoint exists but only master_authorized_networks may use it."
  type        = bool
  default     = false
}

variable "master_authorized_networks" {
  description = "CIDRs allowed to reach the control plane endpoint (workstation egress, Cloud Build private pool). Keep it short."
  type = list(object({
    cidr_block   = string
    display_name = string
  }))
  default = []

  validation {
    condition     = alltrue([for n in var.master_authorized_networks : can(cidrhost(n.cidr_block, 0)) && n.cidr_block != "0.0.0.0/0"])
    error_message = "Each authorized network must be a valid CIDR and must not be 0.0.0.0/0."
  }
}

variable "release_channel" {
  description = "GKE release channel."
  type        = string
  default     = "REGULAR"

  validation {
    condition     = contains(["RAPID", "REGULAR", "STABLE"], var.release_channel)
    error_message = "release_channel must be RAPID, REGULAR or STABLE."
  }
}

variable "maintenance_window" {
  description = "Recurring maintenance window (RFC 5545 recurrence). Autopilot requires at least 48h of availability per 32 days; the default is 4h daily."
  type = object({
    start_time = string
    end_time   = string
    recurrence = string
  })
  default = {
    start_time = "2026-01-01T03:00:00Z"
    end_time   = "2026-01-01T07:00:00Z"
    recurrence = "FREQ=DAILY"
  }

  validation {
    condition     = can(regex("^FREQ=", var.maintenance_window.recurrence))
    error_message = "maintenance_window.recurrence must be an RFC 5545 RRULE starting with FREQ=."
  }
}

variable "deletion_protection" {
  description = "Terraform-level deletion protection for the cluster."
  type        = bool
  default     = true
}

variable "node_service_account_id" {
  description = "Account ID of the node service account."
  type        = string
  default     = "gke-nodes"
}

variable "logging_components" {
  description = "GKE logging components sent to Cloud Logging. APISERVER, CONTROLLER_MANAGER and SCHEDULER are omitted (control-plane logs). Metrics for those components stay in monitoring_components."
  type        = list(string)
  default     = ["SYSTEM_COMPONENTS", "WORKLOADS"]
}

variable "monitoring_components" {
  description = "GKE monitoring components."
  type        = list(string)
  # TODO(gke): KUBELET/CADVISOR/DCGM components are not accepted on every
  # Autopilot version; add them once the cluster's channel version supports it.
  # APISERVER, CONTROLLER_MANAGER and SCHEDULER are off: their apiserver_* and workqueue_* series were
  # ~60% of Managed Prometheus samples (Dec 2026) and nothing in axle or the fleet reads them.
  default = ["SYSTEM_COMPONENTS", "STORAGE", "POD", "DEPLOYMENT", "STATEFULSET", "DAEMONSET", "HPA"]
}

variable "binauthz_evaluation_mode" {
  description = "Cluster-level Binary Authorization mode."
  type        = string
  default     = "PROJECT_SINGLETON_POLICY_ENFORCE"

  validation {
    condition     = contains(["DISABLED", "PROJECT_SINGLETON_POLICY_ENFORCE"], var.binauthz_evaluation_mode)
    error_message = "binauthz_evaluation_mode must be DISABLED or PROJECT_SINGLETON_POLICY_ENFORCE."
  }
}

variable "manage_binauthz_policy" {
  description = "Manage the project's singleton Binary Authorization policy from this module."
  type        = bool
  default     = true
}

variable "binauthz_default_rule" {
  description = "Default admission rule. Use ALWAYS_ALLOW until the signing pipeline exists, then REQUIRE_ATTESTATION."
  type        = string
  default     = "REQUIRE_ATTESTATION"

  validation {
    condition     = contains(["ALWAYS_ALLOW", "ALWAYS_DENY", "REQUIRE_ATTESTATION"], var.binauthz_default_rule)
    error_message = "binauthz_default_rule must be ALWAYS_ALLOW, ALWAYS_DENY or REQUIRE_ATTESTATION."
  }
}

variable "binauthz_whitelist_patterns" {
  description = "Image patterns exempt from attestation (GKE system images, Autopilot managed components)."
  type        = list(string)
  default = [
    "gke.gcr.io/**",
    "gcr.io/gke-release/**",
    "k8s.gcr.io/**",
    "registry.k8s.io/**",
    "gcr.io/config-management-release/**",
    "gcr.io/google-containers/**",
  ]
}

variable "attestor_signing_key_version_name" {
  description = "KMS key version resource name (projects/.../cryptoKeyVersions/N) backing the attestor. From the kms module."
  type        = string
  default     = null
}

variable "attestor_signing_key_public_pem" {
  description = "PEM public key of that version."
  type        = string
  default     = null
}

variable "attestor_signing_key_algorithm" {
  description = "Signature algorithm of the attestor key (Binary Authorization enum, e.g. ECDSA_P256_SHA256)."
  type        = string
  default     = "ECDSA_P256_SHA256"
}

variable "labels" {
  description = "Cluster resource labels."
  type        = map(string)
  default     = {}
}
