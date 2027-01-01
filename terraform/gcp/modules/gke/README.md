# modules/gke

Creates the regional private GKE Autopilot cluster with Dataplane V2, Workload Identity, Binary Authorization, Gateway API, and a least-privilege node service account.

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
| google-beta | >= 8.0.0, < 9.0.0 |

## Resources

| Name | Type |
| ---- | ---- |
| [google-beta_google_container_cluster.this](https://registry.terraform.io/providers/hashicorp/google-beta/latest/docs/resources/google_container_cluster) | resource |
| [google_binary_authorization_attestor.release](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/binary_authorization_attestor) | resource |
| [google_binary_authorization_policy.project](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/binary_authorization_policy) | resource |
| [google_container_analysis_note.attestor](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/container_analysis_note) | resource |
| [google_project_iam_member.nodes](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_service_account.nodes](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| network\_self\_link | VPC self link. | `string` | n/a | yes |
| pods\_range\_name | Secondary range name for pods. | `string` | n/a | yes |
| project\_id | Project that hosts the cluster. | `string` | n/a | yes |
| region | Region for the regional Autopilot cluster. | `string` | n/a | yes |
| services\_range\_name | Secondary range name for services. | `string` | n/a | yes |
| subnet\_self\_link | Node subnet self link. | `string` | n/a | yes |
| attestor\_signing\_key\_algorithm | Signature algorithm of the attestor key (Binary Authorization enum, e.g. ECDSA\_P256\_SHA256). | `string` | `"ECDSA_P256_SHA256"` | no |
| attestor\_signing\_key\_public\_pem | PEM public key of that version. | `string` | `null` | no |
| attestor\_signing\_key\_version\_name | KMS key version resource name (projects/.../cryptoKeyVersions/N) backing the attestor. From the kms module. | `string` | `null` | no |
| binauthz\_default\_rule | Default admission rule. Use ALWAYS\_ALLOW until the signing pipeline exists, then REQUIRE\_ATTESTATION. | `string` | `"REQUIRE_ATTESTATION"` | no |
| binauthz\_evaluation\_mode | Cluster-level Binary Authorization mode. | `string` | `"PROJECT_SINGLETON_POLICY_ENFORCE"` | no |
| binauthz\_whitelist\_patterns | Image patterns exempt from attestation (GKE system images, Autopilot managed components). | `list(string)` | ```[ "gke.gcr.io/**", "gcr.io/gke-release/**", "k8s.gcr.io/**", "registry.k8s.io/**", "gcr.io/config-management-release/**", "gcr.io/google-containers/**" ]``` | no |
| cluster\_name | Cluster name. | `string` | `"axle"` | no |
| deletion\_protection | Terraform-level deletion protection for the cluster. | `bool` | `true` | no |
| enable\_private\_endpoint | Disable the public control plane endpoint entirely. When false, the public endpoint exists but only master\_authorized\_networks may use it. | `bool` | `false` | no |
| labels | Cluster resource labels. | `map(string)` | `{}` | no |
| logging\_components | GKE logging components sent to Cloud Logging. APISERVER, CONTROLLER\_MANAGER and SCHEDULER are omitted (control-plane logs). Metrics for those components stay in monitoring\_components. | `list(string)` | ```[ "SYSTEM_COMPONENTS", "WORKLOADS" ]``` | no |
| maintenance\_window | Recurring maintenance window (RFC 5545 recurrence). Autopilot requires at least 48h of availability per 32 days; the default is 4h daily. | ```object({ start_time = string end_time = string recurrence = string })``` | ```{ "end_time": "2026-01-01T07:00:00Z", "recurrence": "FREQ = DAILY", "start_time": "2026-01-01T03:00:00Z" }``` | no |
| manage\_binauthz\_policy | Manage the project's singleton Binary Authorization policy from this module. | `bool` | `true` | no |
| master\_authorized\_networks | CIDRs allowed to reach the control plane endpoint (workstation egress, Cloud Build private pool). Keep it short. | ```list(object({ cidr_block = string display_name = string }))``` | `[]` | no |
| master\_ipv4\_cidr\_block | /28 CIDR for the control plane (must not overlap any VPC range). | `string` | `"172.16.0.0/28"` | no |
| monitoring\_components | GKE monitoring components. | `list(string)` | ```[ "SYSTEM_COMPONENTS", "STORAGE", "POD", "DEPLOYMENT", "STATEFULSET", "DAEMONSET", "HPA" ]``` | no |
| node\_service\_account\_id | Account ID of the node service account. | `string` | `"gke-nodes"` | no |
| release\_channel | GKE release channel. | `string` | `"REGULAR"` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| attestation\_note\_name | Container Analysis note used by the attestor (null when not managed). Cloud Build needs notes.attacher on it. |
| attestor\_name | Binary Authorization attestor name (null when not managed). |
| cluster\_id | Cluster resource ID. |
| cluster\_name | Cluster name. |
| endpoint | Control plane endpoint IP. |
| location | Cluster region. |
| master\_version | Current control plane version. |
| node\_service\_account\_email | Node service account email. |
| workload\_identity\_pool | Workload Identity pool (<project>.svc.id.goog). |
<!-- END_TF_DOCS -->
