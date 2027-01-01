# modules/logging-exclusions

Produces exclusion filter definitions for the Google-managed `_Default` Cloud Logging sink. Creates no resources; apply the outputs with the commands in [docs/runbooks/logging-default-exclusions.md](../../../../docs/runbooks/logging-default-exclusions.md).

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

No inputs.

## Outputs

| Name | Description |
| ---- | ----------- |
| exclusions | name => {description, filter} for `_Default` sink exclusions. Not applied by this module. |
<!-- END_TF_DOCS -->
