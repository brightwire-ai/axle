# modules/network

Creates the hub VPC, GKE subnet with secondary pod/service ranges, Cloud NAT, Private Google Access, Private Service Access range for Cloud SQL, and the least-privilege firewall baseline (IAP-only SSH to the `workstation` tag).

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
| [google_compute_firewall.allow_google_health_checks](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_firewall) | resource |
| [google_compute_firewall.allow_iap_ssh_workstation](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_firewall) | resource |
| [google_compute_firewall.allow_internal](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_firewall) | resource |
| [google_compute_firewall.deny_all_ingress](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_firewall) | resource |
| [google_compute_global_address.psa](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_global_address) | resource |
| [google_compute_network.vpc](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_network) | resource |
| [google_compute_router.nat](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_router) | resource |
| [google_compute_router_nat.nat](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_router_nat) | resource |
| [google_compute_subnetwork.gke](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_subnetwork) | resource |
| [google_compute_subnetwork.proxy_only](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/compute_subnetwork) | resource |
| [google_dns_managed_zone.googleapis](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_managed_zone) | resource |
| [google_dns_record_set.googleapis_private_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.googleapis_restricted_a](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.googleapis_wildcard_cname](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_dns_record_set.googleapis_workspace_private_cname](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |
| [google_service_networking_connection.psa](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/service_networking_connection) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| project\_id | Project that hosts the VPC. | `string` | n/a | yes |
| region | Region for the GKE subnet, Cloud NAT and proxy-only subnet. | `string` | n/a | yes |
| allow\_internal | Create an allow rule for traffic between the VPC's own node/pod/service ranges. | `bool` | `true` | no |
| create\_proxy\_only\_subnet | Create the REGIONAL\_MANAGED\_PROXY subnet required by regional external HTTPS load balancers (GKE Gateway API). | `bool` | `true` | no |
| enable\_googleapis\_private\_dns | Create a private Cloud DNS zone for googleapis.com that answers cloud control-plane names with the restricted Private Google Access VIP (199.36.153.4/30), while exact Google Workspace API names use the Private Google Access VIP (199.36.153.8/30). Required for spoke sidecars: the tenant network baseline (charts/axle-spoke network.googleApis.cidrs) allows egress only to that VIP, and without the zone the public Google front ends are resolved and blocked (verified live 2026-09-20). Applies to the whole VPC: every workload's Google API traffic moves to the restricted VIP, which serves only VPC-SC-supported APIs (Storage, STS, IAM Credentials, Secret Manager, Vertex AI, Cloud SQL Admin, Logging, Monitoring, GKE are all supported). Workspace APIs are not VPC-SC services and return 403 on the restricted VIP, so Drive, Docs, Sheets, Gmail, Calendar and www.googleapis.com are routed to the Private VIP instead. | `bool` | `false` | no |
| enable\_nat | Create Cloud Router + Cloud NAT so private nodes can reach the internet for egress. | `bool` | `true` | no |
| flow\_log\_sampling | VPC flow log sampling rate (0.0-1.0) on the GKE subnet. 0.1 keeps a sample for troubleshooting; 0.5 stored about five times the volume. | `number` | `0.1` | no |
| labels | Labels applied to labelable resources. | `map(string)` | `{}` | no |
| nat\_log\_filter | Cloud NAT logging filter. | `string` | `"ERRORS_ONLY"` | no |
| nat\_min\_ports\_per\_vm | Minimum NAT ports per VM. | `number` | `128` | no |
| network\_name | Name of the VPC. | `string` | `"axle-vpc"` | no |
| pods\_cidr | Secondary CIDR for GKE pods. | `string` | `"10.20.0.0/16"` | no |
| pods\_range\_name | Name of the secondary range for pods. | `string` | `"pods"` | no |
| proxy\_only\_cidr | CIDR for the proxy-only subnet. | `string` | `"10.40.0.0/23"` | no |
| psa\_range\_address | Optional fixed first address of the PSA range (e.g. 10.50.0.0). Leave null to let Google allocate. | `string` | `null` | no |
| psa\_range\_prefix\_length | Prefix length of the Private Service Access range reserved for Cloud SQL. | `number` | `20` | no |
| services\_cidr | Secondary CIDR for GKE services. | `string` | `"10.30.0.0/20"` | no |
| services\_range\_name | Name of the secondary range for services. | `string` | `"services"` | no |
| subnet\_cidr | Primary CIDR for GKE nodes and the workstation. | `string` | `"10.10.0.0/20"` | no |
| subnet\_name | Name of the primary (node) subnet. | `string` | `"axle-gke"` | no |
| workstation\_tag | Network tag that identifies the break-glass workstation for the IAP SSH rule. | `string` | `"workstation"` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| nat\_name | Cloud NAT name (null when disabled). |
| network\_id | VPC resource ID. |
| network\_name | VPC name. |
| network\_self\_link | VPC self link (for Cloud SQL private\_network). |
| pods\_range\_name | Secondary range name for pods. |
| psa\_connection\_id | Service networking connection ID; depend on this before creating Cloud SQL instances. |
| psa\_range\_name | Name of the reserved Private Service Access range. |
| services\_range\_name | Secondary range name for services. |
| subnet\_cidr | Primary subnet CIDR. |
| subnet\_id | Primary subnet ID. |
| subnet\_name | Primary subnet name. |
| subnet\_self\_link | Primary subnet self link. |
| workstation\_tag | Network tag the workstation must carry for IAP SSH. |
<!-- END_TF_DOCS -->
