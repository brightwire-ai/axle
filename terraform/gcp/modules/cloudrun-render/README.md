# cloudrun-render

Fleet render service on Cloud Run, scale to zero. One service, two containers (render-api and
Gotenberg on loopback), internal ingress, and `roles/run.invoker` for a single service account.

The env root calls this module only when `render_service_enabled` is true, so a plan with the
default does not create it. Rollout steps are `docs/runbooks/hub-render-service.md`.

VPC flow logs on the render subnet sample at `flow_log_sampling` (default 0.1, the same rate as
the GKE subnet).

No secret values live here. The public JWT key is the existing Secret Manager id
`platform--control-api--TENANT_JWT_PUBLIC_KEY` (override with `jwt_public_key_secret`).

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
| [google-beta_google_project_service_identity.run](https://registry.terraform.io/providers/hashicorp/google-beta/latest/docs/resources/google_project_service_identity) | resource |
| [google_artifact_registry_repository_iam_member.service_agent](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/artifact_registry_repository_iam_member) | resource |
| [google_cloud_run_v2_service.render](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/cloud_run_v2_service) | resource |
| [google_cloud_run_v2_service_iam_member.invoker](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/cloud_run_v2_service_iam_member) | resource |
| [google_compute_firewall.deny_egress](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_firewall) | resource |
| [google_compute_subnetwork.render](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_subnetwork) | resource |
| [google_dns_managed_zone.run_app_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_managed_zone) | resource |
| [google_dns_managed_zone.run_app_region](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_managed_zone) | resource |
| [google_dns_record_set.run_app_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.run_app_region](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_project_service.run](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/project_service) | resource |
| [google_secret_manager_secret_iam_member.runtime](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret_iam_member) | resource |
| [google_secret_manager_secret_iam_member.service_agent](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/secret_manager_secret_iam_member) | resource |
| [google_service_account.runtime](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_account) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| gotenberg\_image | Digest-pinned render-gotenberg image in Artifact Registry (the mirrored upstream Gotenberg 9 chromium image). | `string` | n/a | yes |
| invoker\_member | Single IAM member allowed to invoke the service. The hub passes serviceAccount:<control-api GSA>. | `string` | n/a | yes |
| network\_name | VPC network name the render subnet and the deny-egress firewall attach to. | `string` | n/a | yes |
| network\_self\_link | VPC self link for the private DNS zones that steer run.app to Private Google Access. | `string` | n/a | yes |
| project\_id | GCP project that hosts the hub. | `string` | n/a | yes |
| region | Cloud Run region. Must match the hub VPC region. | `string` | n/a | yes |
| render\_api\_image | Digest-pinned render-api image in Artifact Registry (build-images image name render). | `string` | n/a | yes |
| subnet\_cidr | Dedicated /28 (or larger) for the render service's Direct VPC NIC. Must not overlap the node, pod, service, proxy-only, or PSA ranges. | `string` | n/a | yes |
| deletion\_protection | When true, Terraform refuses to destroy the Cloud Run service. Set false and apply before turning render\_service\_enabled off. | `bool` | `true` | no |
| flow\_log\_sampling | VPC flow log sampling rate (0.0-1.0) on the render subnet. Matches the GKE subnet default. | `number` | `0.1` | no |
| jwt\_public\_key\_secret | Secret Manager secret id (not the payload) holding the Control API tenant JWT public key PEM. Mounted read-only into render-api. | `string` | `"platform--control-api--TENANT_JWT_PUBLIC_KEY"` | no |
| labels | Labels applied to resources that accept them. | `map(string)` | `{}` | no |
| max\_instances | Cloud Run max instances. Min instances is 0 (scale to zero). | `number` | `3` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| name | Cloud Run service name. |
| runtime\_service\_account | Runtime service account of the revision. It has no project roles; image pull and the public-key mount use the Cloud Run service agent. |
| subnet\_cidr | CIDR of the render Direct VPC subnet. |
| uri | Cloud Run service URL. This is the ID-token audience and the fleet render.cloudRun.url value. |
<!-- END_TF_DOCS -->
