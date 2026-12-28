variable "project_id" {
  description = "Project that runs Cloud Build and hosts the topic."
  type        = string
}

variable "project_number" {
  description = "Numeric project number (the Cloud Build service agent is service-<number>@gcp-sa-cloudbuild)."
  type        = string
}

variable "control_api_member" {
  description = "IAM member of the Control API service account (serviceAccount:control-api@...), the only subscriber."
  type        = string

  validation {
    condition     = startswith(var.control_api_member, "serviceAccount:")
    error_message = "control_api_member must be a serviceAccount: member."
  }
}

variable "subscription_name" {
  description = "Pull subscription the Control API reads (release ingest)."
  type        = string
  default     = "control-api-releases"
}

variable "topic_retention" {
  description = "Topic message retention (Pub/Sub duration string)."
  type        = string
  default     = "86400s"
}

variable "subscription_retention" {
  description = "Subscription message retention for unacked messages (Pub/Sub duration string; the service allows up to 31 days)."
  type        = string
  default     = "604800s"
}

variable "labels" {
  description = "Labels applied to the topic and subscription."
  type        = map(string)
  default     = {}
}
