# modules/dns

Creates the public Cloud DNS managed zone for the delegated hub subdomain and optional initial DNS record sets.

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
| [google_dns_managed_zone.this](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_managed_zone) | resource |
| [google_dns_record_set.this](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/dns_record_set) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| dns\_zone\_domain | Delegated subdomain served by this zone, e.g. axle.example.com (trailing dot optional). | `string` | n/a | yes |
| project\_id | Project that hosts the zone. | `string` | n/a | yes |
| description | Zone description. | `string` | `"Axle hub delegated zone (managed by Terraform)"` | no |
| dnssec | Enable DNSSEC signing. Remember to publish the DS record in the parent zone. | `bool` | `true` | no |
| enable\_logging | Enable Cloud DNS query logging. | `bool` | `false` | no |
| labels | Labels applied to the zone. | `map(string)` | `{}` | no |
| records | Records to create. name is relative to the zone ('' or '@' for apex). | ```list(object({ name = string type = string ttl = optional(number, 300) rrdatas = list(string) }))``` | `[]` | no |
| zone\_name | Managed zone resource name. | `string` | `"axle"` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| dns\_name | Zone DNS name (with trailing dot). |
| name\_servers | Name servers to publish as NS records in the parent zone. |
| record\_names | FQDNs of records created. |
| zone\_name | Managed zone name. |
<!-- END_TF_DOCS -->
