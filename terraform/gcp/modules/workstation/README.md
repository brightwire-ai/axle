# modules/workstation

Creates the break-glass workstation VM with no external IP, Shielded VM Secure Boot, OS Login, a minimal logging/metrics service account, and IAP-only SSH access.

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
| [google_compute_instance.workstation](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_instance) | resource |
| [google_compute_instance_iam_member.oslogin](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_instance_iam_member) | resource |
| [google_iap_tunnel_instance_iam_member.tunnel](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/iap_tunnel_instance_iam_member) | resource |
| [google_project_iam_member.workstation](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_iam_member) | resource |
| [google_service_account.workstation](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |
| [google_service_account_iam_member.oslogin_sa_user](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account_iam_member) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| project\_id | Project that hosts the VM. | `string` | n/a | yes |
| subnetwork\_self\_link | Subnet self link (the GKE node subnet, so the VM is inside the cluster's authorized range). | `string` | n/a | yes |
| zone | Zone for the VM (inside the cluster region). | `string` | n/a | yes |
| deletion\_protection | Prevent deletion of the VM. | `bool` | `true` | no |
| disk\_size\_gb | Boot disk size in GB. | `number` | `30` | no |
| iap\_tunnel\_members | IAM members (user:, group:) allowed to open IAP tunnels to this instance. | `list(string)` | `[]` | no |
| image | Boot image (family or specific image). | `string` | `"debian-cloud/debian-12"` | no |
| labels | Labels applied to the VM and disk. | `map(string)` | `{}` | no |
| machine\_type | Machine type. Plan 4.5 specifies e2-small. | `string` | `"e2-small"` | no |
| name | Instance name. | `string` | `"axle-workstation"` | no |
| network\_tag | Network tag matched by the IAP SSH firewall rule. | `string` | `"workstation"` | no |
| oslogin\_admin\_members | IAM members granted roles/compute.osAdminLogin on this instance only. | `list(string)` | `[]` | no |
| service\_account\_id | Account ID for the VM's service account. | `string` | `"workstation"` | no |
| terraform\_version | Terraform version installed on the workstation. | `string` | `"1.15.5"` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| iap\_ssh\_command | Command to reach the workstation through IAP. |
| instance\_name | Workstation instance name. |
| internal\_ip | Internal IP (no external IP exists). |
| service\_account\_email | Workstation service account email. |
| zone | Workstation zone. |
<!-- END_TF_DOCS -->
