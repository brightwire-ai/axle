# Cloud Build events for the Control API release catalog (docs/plan/control-api-provision-plan.md 4.3).
#
# Cloud Build publishes every build state change to the project's `cloud-builds` topic when that
# topic exists (build id, status, service account, substitutions, results.images with digests).
# The Control API reads it through one *pull* subscription as control-api@: no ingress, no shared
# secret, and every build counts, whether a trigger ran it or a human submitted it. Messages older
# than the retention are dropped; the consumer keys rows by build id, so redelivery is idempotent.

locals {
  cloud_build_service_agent = "serviceAccount:service-${var.project_number}@gcp-sa-cloudbuild.iam.gserviceaccount.com"
}

resource "google_pubsub_topic" "cloud_builds" {
  project = var.project_id
  # The name is fixed by Cloud Build; nothing else may publish here (see the IAM below).
  name   = "cloud-builds"
  labels = var.labels

  message_retention_duration = var.topic_retention
}

# Cloud Build's service agent publishes. Its predefined role already carries pubsub.topics.publish;
# the explicit topic grant documents the one intended publisher and survives a role change.
resource "google_pubsub_topic_iam_member" "cloud_build_publisher" {
  project = var.project_id
  topic   = google_pubsub_topic.cloud_builds.name
  role    = "roles/pubsub.publisher"
  member  = local.cloud_build_service_agent
}

resource "google_pubsub_subscription" "control_api_releases" {
  project = var.project_id
  name    = var.subscription_name
  topic   = google_pubsub_topic.cloud_builds.id
  labels  = var.labels

  ack_deadline_seconds       = 60
  message_retention_duration = var.subscription_retention
  retain_acked_messages      = false
  enable_message_ordering    = false

  # Never expire for inactivity: the Control API may be down for longer than a day during a rollout.
  expiration_policy {
    ttl = ""
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }
}

# The Control API pulls and acks on this subscription only. Subscriber on the subscription is
# enough for pull/ack; no project-level Pub/Sub role, no publish, no other subscription.
resource "google_pubsub_subscription_iam_member" "control_api_subscriber" {
  project      = var.project_id
  subscription = google_pubsub_subscription.control_api_releases.name
  role         = "roles/pubsub.subscriber"
  member       = var.control_api_member
}
