# modules/project

Configures the GCP project baseline: required APIs, project-level organization policy constraints, de-privileged default compute service account, and budget alerts.

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |
| google | >= 8.0.0, < 9.0.0 |
| google-beta | >= 8.0.0, < 9.0.0 |

## Providers

| Name | Version |
| ---- | ------- |
| google | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google_billing_budget.monthly](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/billing_budget) | resource |
| [google_monitoring_notification_channel.budget](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/monitoring_notification_channel) | resource |
| [google_org_policy_policy.boolean](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/org_policy_policy) | resource |
| [google_org_policy_policy.vm_external_ip_access](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/org_policy_policy) | resource |
| [google_project_default_service_accounts.deprivilege](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_default_service_accounts) | resource |
| [google_project_service.apis](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_service) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| project\_id | ID of the pre-created GCP project that hosts this Axle hub. | `string` | n/a | yes |
| activate\_apis | APIs to enable explicitly on the project. Nothing else is enabled implicitly. | `list(string)` | ```[ "aiplatform.googleapis.com", "artifactregistry.googleapis.com", "billingbudgets.googleapis.com", "binaryauthorization.googleapis.com", "calendar-json.googleapis.com", "certificatemanager.googleapis.com", "cloudbuild.googleapis.com", "cloudkms.googleapis.com", "cloudresourcemanager.googleapis.com", "compute.googleapis.com", "container.googleapis.com", "containeranalysis.googleapis.com", "containersecurity.googleapis.com", "discoveryengine.googleapis.com", "dns.googleapis.com", "docs.googleapis.com", "drive.googleapis.com", "gmail.googleapis.com", "iam.googleapis.com", "iamcredentials.googleapis.com", "iap.googleapis.com", "logging.googleapis.com", "monitoring.googleapis.com", "orgpolicy.googleapis.com", "oslogin.googleapis.com", "pubsub.googleapis.com", "secretmanager.googleapis.com", "servicenetworking.googleapis.com", "serviceusage.googleapis.com", "sheets.googleapis.com", "slides.googleapis.com", "sqladmin.googleapis.com", "storage.googleapis.com", "sts.googleapis.com" ]``` | no |
| billing\_account | Billing account ID (format XXXXXX-XXXXXX-XXXXXX) used for budget alerts. Set to null to skip budget creation (the project must already be linked to billing out of band). | `string` | `null` | no |
| budget\_alert\_amounts | Monthly spend amounts (in budget\_currency\_code) at which to alert. One budget is created per amount. | `list(number)` | ```[ 500, 1500, 3000 ]``` | no |
| budget\_currency\_code | ISO 4217 currency code for budgets. Must match the billing account currency. | `string` | `"USD"` | no |
| budget\_disable\_default\_recipients | When notification emails are configured, stop also emailing billing-account IAM recipients. | `bool` | `false` | no |
| budget\_notification\_emails | Email addresses that receive budget alerts via Cloud Monitoring notification channels. | `list(string)` | `[]` | no |
| enable\_org\_policies | Manage project-level org policy constraints. Requires roles/orgpolicy.policyAdmin on the project. Disable only for the very first bootstrap apply if the role is not yet granted. | `bool` | `true` | no |
| extra\_boolean\_constraints | Additional boolean org policy constraints to enforce at project level (e.g. compute.requireShieldedVm, compute.skipDefaultNetworkCreation). | `list(string)` | `[]` | no |
| labels | Labels applied to labelable resources in this module. GCP label keys cannot contain '/', so Axle uses axle-component / axle-tenant instead of axle.dev/*. | `map(string)` | `{}` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| budget\_names | Names of the budgets created. |
| enabled\_apis | APIs enabled by this module. |
| enforced\_constraints | Org policy constraints enforced at project level. |
| project\_id | The project ID. |
| project\_number | The numeric project number (used in IAM conditions and budget filters). |
<!-- END_TF_DOCS -->
