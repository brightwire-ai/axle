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
  description = "Resource group for the cluster and its control-plane identity (rg-<prefix>-platform)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "cluster_name" {
  description = "Cluster name. null uses aks-<prefix>."
  type        = string
  default     = null
}

variable "kubernetes_version" {
  description = "Kubernetes version (null = AKS default; patch upgrades follow automatic_upgrade_channel)."
  type        = string
  default     = null
}

variable "sku_tier" {
  description = "AKS control plane tier: Free (small) or Standard (uptime SLA, standard profile)."
  type        = string
  default     = "Standard"

  validation {
    condition     = contains(["Free", "Standard"], var.sku_tier)
    error_message = "sku_tier must be Free or Standard."
  }
}

variable "tenant_id" {
  description = "Entra tenant id for Entra RBAC on the cluster."
  type        = string
}

variable "admin_group_object_ids" {
  description = "Entra group object ids that get cluster-admin through Entra RBAC (local accounts are disabled)."
  type        = list(string)
  default     = []
}

variable "api_server_authorized_ip_ranges" {
  description = "CIDRs allowed to reach the public API server. Empty leaves it open to any address (still Entra-authenticated)."
  type        = list(string)
  default     = []

  validation {
    condition     = !contains(var.api_server_authorized_ip_ranges, "0.0.0.0/0")
    error_message = "Do not authorize 0.0.0.0/0; leave the list empty instead."
  }
}

variable "nodes_subnet_id" {
  description = "Subnet for both node pools."
  type        = string
}

variable "network_resource_group_id" {
  description = "Resource group holding the VNet and public IPs; the cluster identity gets Network Contributor there (subnet join, LB outbound IP, NGF edge IP)."
  type        = string
}

variable "outbound_type" {
  description = "loadBalancer (small: static outbound IP) or userAssignedNATGateway (standard)."
  type        = string
  default     = "userAssignedNATGateway"

  validation {
    condition     = contains(["loadBalancer", "userAssignedNATGateway"], var.outbound_type)
    error_message = "outbound_type must be loadBalancer or userAssignedNATGateway."
  }
}

variable "outbound_ip_address_ids" {
  description = "Public IP ids for the load balancer outbound rule (outbound_type = loadBalancer)."
  type        = list(string)
  default     = []
}

variable "pod_cidr" {
  description = "Azure CNI Overlay pod CIDR (not routed in the VNet)."
  type        = string
  default     = "192.168.0.0/16"
}

variable "service_cidr" {
  description = "Kubernetes service CIDR."
  type        = string
  default     = "172.16.0.0/16"
}

variable "dns_service_ip" {
  description = "CoreDNS service IP inside service_cidr."
  type        = string
  default     = "172.16.0.10"
}

variable "system_node_vm_size" {
  description = "System pool VM size (critical add-ons only)."
  type        = string
  default     = "Standard_D2as_v5"
}

variable "system_node_count" {
  description = "System pool node count."
  type        = number
  default     = 2
}

variable "system_node_zones" {
  description = "Availability zones for the system pool."
  type        = list(string)
  default     = ["1", "2"]
}

variable "system_os_disk_type" {
  description = "System pool OS disk type. Standard_D2as_v5 has no cache or temp disk, so Ephemeral is not available there."
  type        = string
  default     = "Managed"

  validation {
    condition     = contains(["Managed", "Ephemeral"], var.system_os_disk_type)
    error_message = "system_os_disk_type must be Managed or Ephemeral."
  }
}

variable "system_os_disk_size_gb" {
  description = "Optional system OS disk size in GiB. Null retains Azure/provider-computed sizing. Changing this rotates the system pool; check current AKS system-SKU minimums and image capacity."
  type        = number
  default     = null

  validation {
    condition = var.system_os_disk_size_gb == null ? true : (
      var.system_os_disk_size_gb >= 30 && floor(var.system_os_disk_size_gb) == var.system_os_disk_size_gb
    )
    error_message = "system_os_disk_size_gb must be an integer of at least 30 GiB."
  }
}

variable "workload_node_vm_size" {
  description = "Workload pool VM size (memory-optimised E-series fits the Axle request profile)."
  type        = string
  default     = "Standard_E4as_v5"
}

variable "workload_node_count" {
  description = "Workload pool node count. Ignored while workload_min_count and workload_max_count are set: the autoscaler owns the live count."
  type        = number
  default     = 3

  validation {
    condition     = var.workload_node_count >= 1
    error_message = "workload_node_count must be at least 1."
  }
}

variable "workload_min_count" {
  description = "Cluster autoscaler minimum for the workload pool. Set with workload_max_count. Null leaves autoscaling off and Terraform keeps managing node_count. A minimum of 0 is allowed."
  type        = number
  default     = null
}

variable "workload_max_count" {
  description = "Cluster autoscaler maximum for the workload pool. Set with workload_min_count. Null leaves autoscaling off."
  type        = number
  default     = null
}

variable "workload_node_zones" {
  description = "Availability zones for the workload pool."
  type        = list(string)
  default     = ["1", "2", "3"]
}

variable "workload_os_disk_type" {
  description = "Workload pool OS disk type. Ephemeral needs a VM size with a cache or temp disk large enough for os_disk_size_gb (the ...ads_v5 sizes); ...as_v5 sizes must use Managed."
  type        = string
  default     = "Managed"

  validation {
    condition     = contains(["Managed", "Ephemeral"], var.workload_os_disk_type)
    error_message = "workload_os_disk_type must be Managed or Ephemeral."
  }
}

variable "workload_os_disk_size_gb" {
  description = "Workload pool OS disk size in GiB."
  type        = number
  default     = 128
}

variable "workload_max_pods" {
  description = "Optional pod limit per workload node, including DaemonSets. Null keeps the AKS/provider default. Changing this rotates a pool; recheck allocatable memory, pod slots and IP capacity."
  type        = number
  default     = null

  validation {
    condition = var.workload_max_pods == null ? true : (
      var.workload_max_pods >= 10 && var.workload_max_pods <= 250 &&
      floor(var.workload_max_pods) == var.workload_max_pods
    )
    error_message = "workload_max_pods must be an integer between 10 and 250."
  }
}

variable "workload_max_surge" {
  description = "Workload pool upgrade surge (count or percentage). Set this or workload_max_unavailable, not both."
  type        = string
  default     = "1"
}

variable "workload_max_unavailable" {
  description = <<-EOT
    Workload pool nodes drained at once during an upgrade, with no surge node (the provider then sends maxSurge 0).
    Set it with workload_max_surge = null: the pool then needs no spare VM-family quota during upgrades.
  EOT
  type        = string
  default     = null

  validation {
    condition     = (var.workload_max_surge == null) != (var.workload_max_unavailable == null)
    error_message = "Set exactly one of workload_max_surge and workload_max_unavailable (azurerm sends the other as 0)."
  }
}

variable "automatic_upgrade_channel" {
  description = "Cluster auto-upgrade channel (none, patch, stable, rapid, node-image)."
  type        = string
  default     = "patch"
}

variable "node_os_upgrade_channel" {
  description = "Node OS upgrade channel (None, Unmanaged, SecurityPatch, NodeImage)."
  type        = string
  default     = "NodeImage"
}

variable "log_analytics_workspace_id" {
  description = "Log Analytics workspace for the oms_agent (container insights)."
  type        = string
}

variable "container_insights_dcr_enabled" {
  description = "Associate data_collection_rule_id with the cluster (container insights with managed-identity auth)."
  type        = bool
  default     = true
}

variable "data_collection_rule_id" {
  description = "Container insights data collection rule id (modules/observability)."
  type        = string
  default     = null
}

variable "workload_extra_pool" {
  description = <<-EOT
    Optional second User pool in another VM family, for capacity the workload pool's family quota cannot hold.
    name defaults to "workloadx" (set it to adopt a pool that already exists). min_count and max_count together
    turn the cluster autoscaler on; a minimum of 0 is an overflow pool. With both unset, node_count is fixed
    (default 1) and an existing install's plan does not gain autoscaler attributes. Same subnet, OS disk and
    upgrade settings as the workload pool unless overridden.
  EOT
  type = object({
    vm_size         = string
    name            = optional(string) # unset: workloadx
    node_count      = optional(number, 1)
    min_count       = optional(number) # unset with max_count: fixed node_count
    max_count       = optional(number)
    zones           = optional(list(string))
    os_disk_type    = optional(string) # unset: the workload pool's
    os_disk_size_gb = optional(number) # unset: the workload pool's
    max_pods        = optional(number) # unset: provider default (not the workload pool's)
  })
  default = null

  validation {
    condition = var.workload_extra_pool == null ? true : (
      (var.workload_extra_pool.name == null ? true : (
        can(regex("^[a-z][a-z0-9]{0,11}$", var.workload_extra_pool.name)) &&
        !contains(["system", "workload"], var.workload_extra_pool.name)
      )) &&
      (var.workload_extra_pool.os_disk_type == null ? true : contains(["Managed", "Ephemeral"], var.workload_extra_pool.os_disk_type)) &&
      (
        var.workload_extra_pool.min_count == null && var.workload_extra_pool.max_count == null ? var.workload_extra_pool.node_count >= 1 : (
          var.workload_extra_pool.min_count != null && var.workload_extra_pool.max_count != null ? (
            var.workload_extra_pool.min_count >= 0 &&
            var.workload_extra_pool.max_count >= var.workload_extra_pool.min_count &&
            var.workload_extra_pool.max_count >= 1 &&
            floor(var.workload_extra_pool.min_count) == var.workload_extra_pool.min_count &&
            floor(var.workload_extra_pool.max_count) == var.workload_extra_pool.max_count
          ) : false
        )
      ) &&
      (coalesce(var.workload_extra_pool.name, "workloadx") == "workloadx" ? true : format("%st", substr(var.workload_extra_pool.name, 0, 11)) != var.workload_extra_pool.name)
    )
    error_message = "workload_extra_pool: name is 1-12 lowercase letters and digits starting with a letter (default workloadx), must not be system or workload, and must not collide with its rotation name; os_disk_type is Managed or Ephemeral; set min_count and max_count together (integers, min >= 0, max >= min, max >= 1) or leave both unset and set node_count >= 1."
  }
}
