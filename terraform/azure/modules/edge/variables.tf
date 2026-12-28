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
  description = "Resource group for the edge resources (rg-<prefix>-network; the AKS identity has Network Contributor there)."
  type        = string
}

variable "tags" {
  description = "Tags applied to every resource."
  type        = map(string)
  default     = {}
}

variable "edge_type" {
  description = "agc (Application Gateway for Containers Standard, PRD D7/D21) or ngf (NGINX Gateway Fabric behind the AKS Standard Load Balancer; small profile)."
  type        = string
  default     = "agc"

  validation {
    condition     = contains(["agc", "ngf"], var.edge_type)
    error_message = "edge_type must be agc or ngf."
  }
}

variable "agc_subnet_id" {
  description = "Subnet delegated to Microsoft.ServiceNetworking/trafficControllers (edge_type = agc)."
  type        = string
  default     = null
}

variable "agc_subnet_cidr" {
  description = "Address prefix of agc_subnet_id (network subnet_cidrs[\"agc\"]); re-exported for the charts' edge source ranges."
  type        = string
  default     = null
}

variable "ngf_namespace" {
  description = "Namespace of the NGINX Gateway Fabric control plane (axle-argocd-bootstrap edgeControllers.ngf.namespace)."
  type        = string
  default     = "nginx-gateway"
}
