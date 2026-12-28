output "topic_name" {
  description = "Cloud Build events topic (fixed name cloud-builds)."
  value       = google_pubsub_topic.cloud_builds.name
}

output "subscription_name" {
  description = "Pull subscription the Control API consumes; hub values controlApi.releases.subscription."
  value       = google_pubsub_subscription.control_api_releases.name
}

output "subscription_id" {
  description = "Full resource id projects/<project>/subscriptions/<name>."
  value       = google_pubsub_subscription.control_api_releases.id
}
