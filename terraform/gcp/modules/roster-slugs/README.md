# modules/roster-slugs

Resolves the live tenant slug list from `tenant_slugs` or, when `roster_file` is set, from the `order` field of a fleet `roster.yaml` file. Creates no resources.

<!-- BEGIN_TF_DOCS -->
## Requirements

| Name | Version |
| ---- | ------- |
| terraform | >= 1.6.0, < 2.0.0 |

## Providers

No providers.

## Resources

No resources.

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| roster\_file | Path to a fleet roster.yaml. Empty keeps tenant\_slugs. When set, order is the live slug list. | `string` | `""` | no |
| tenant\_slugs | Live tenant slugs used when roster\_file is empty. | `list(string)` | `[]` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| tenant\_slugs | Live tenant slugs, in roster order when roster\_file is set. |
<!-- END_TF_DOCS -->
