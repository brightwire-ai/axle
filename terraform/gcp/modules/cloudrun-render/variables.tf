variable "project_id" {
  description = "GCP project that hosts the hub."
  type        = string
}

variable "region" {
  description = "Cloud Run region. Must match the hub VPC region."
  type        = string
}

variable "network_name" {
  description = "VPC network name the render subnet and the deny-egress firewall attach to."
  type        = string
}

variable "network_self_link" {
  description = "VPC self link for the private DNS zones that steer run.app to Private Google Access."
  type        = string
}

variable "subnet_cidr" {
  description = "Dedicated /28 (or larger) for the render service's Direct VPC NIC. Must not overlap the node, pod, service, proxy-only, or PSA ranges."
  type        = string

  validation {
    condition     = can(cidrhost(var.subnet_cidr, 0))
    error_message = "subnet_cidr must be a valid IPv4 CIDR."
  }
}

variable "render_api_image" {
  description = "Digest-pinned render-api image in Artifact Registry (build-images image name render)."
  type        = string

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.render_api_image))
    error_message = "render_api_image must be digest-pinned (image@sha256: plus 64 hex digits)."
  }
}

variable "gotenberg_image" {
  description = "Digest-pinned render-gotenberg image in Artifact Registry (the mirrored upstream Gotenberg 8 chromium image)."
  type        = string

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.gotenberg_image))
    error_message = "gotenberg_image must be digest-pinned (image@sha256: plus 64 hex digits)."
  }
}

variable "invoker_member" {
  description = "Single IAM member allowed to invoke the service. The hub passes serviceAccount:<control-api GSA>."
  type        = string

  validation {
    condition     = can(regex("^serviceAccount:[^@]+@[^@]+\\.iam\\.gserviceaccount\\.com$", var.invoker_member))
    error_message = "invoker_member must be one serviceAccount: email. allUsers and allAuthenticatedUsers are not allowed."
  }
}

variable "jwt_public_key_secret" {
  description = "Secret Manager secret id (not the payload) holding the Control API tenant JWT public key PEM. Mounted read-only into render-api."
  type        = string
  default     = "platform--control-api--TENANT_JWT_PUBLIC_KEY"
}

variable "max_instances" {
  description = "Cloud Run max instances. Min instances is 0 (scale to zero)."
  type        = number
  default     = 3

  validation {
    condition     = var.max_instances >= 1 && var.max_instances <= 10
    error_message = "max_instances must be between 1 and 10."
  }
}

variable "deletion_protection" {
  description = "When true, Terraform refuses to destroy the Cloud Run service. Set false and apply before turning render_service_enabled off."
  type        = bool
  default     = true
}

variable "flow_log_sampling" {
  description = "VPC flow log sampling rate (0.0-1.0) on the render subnet. Matches the GKE subnet default."
  type        = number
  default     = 0.1

  validation {
    condition     = var.flow_log_sampling >= 0 && var.flow_log_sampling <= 1
    error_message = "flow_log_sampling must be between 0 and 1."
  }
}

variable "labels" {
  description = "Labels applied to resources that accept them."
  type        = map(string)
  default     = {}
}
