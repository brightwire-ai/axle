# modules/cloudbuild-events

Creates the `cloud-builds` Pub/Sub topic and pull subscription so the Control API can consume Cloud Build state events for the release catalog.

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| google | >= 8.0.0, < 9.0.0 |

## Providers

| Name | Version |
| ---- | ------- |
| google | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google_pubsub_subscription.control_api_releases](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/pubsub_subscription) | resource |
| [google_pubsub_subscription_iam_member.control_api_subscriber](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/pubsub_subscription_iam_member) | resource |
| [google_pubsub_topic.cloud_builds](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/pubsub_topic) | resource |
| [google_pubsub_topic_iam_member.cloud_build_publisher](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/pubsub_topic_iam_member) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| control\_api\_member | IAM member of the Control API service account (serviceAccount:control-api@...), the only subscriber. | `string` | n/a | yes |
| project\_id | Project that runs Cloud Build and hosts the topic. | `string` | n/a | yes |
| project\_number | Numeric project number (the Cloud Build service agent is service-<number>@gcp-sa-cloudbuild). | `string` | n/a | yes |
| labels | Labels applied to the topic and subscription. | `map(string)` | `{}` | no |
| subscription\_name | Pull subscription the Control API reads (release ingest). | `string` | `"control-api-releases"` | no |
| subscription\_retention | Subscription message retention for unacked messages (Pub/Sub duration string; the service allows up to 31 days). | `string` | `"604800s"` | no |
| topic\_retention | Topic message retention (Pub/Sub duration string). | `string` | `"86400s"` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| subscription\_id | Full resource id projects/<project>/subscriptions/<name>. |
| subscription\_name | Pull subscription the Control API consumes; hub values controlApi.releases.subscription. |
| topic\_name | Cloud Build events topic (fixed name cloud-builds). |
<!-- END_TF_DOCS -->
