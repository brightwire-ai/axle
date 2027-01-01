# modules/registry

Creates Artifact Registry repositories for container images and OCI Helm charts with cleanup policies that retain releases, cosign signatures, and recent versions (see [docs/runbooks/chart-publishing.md](../../../../docs/runbooks/chart-publishing.md)).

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
| [google_artifact_registry_repository.repo](https://registry.terraform.io/providers/hashicorp/google/latest/docs/resources/artifact_registry_repository) | resource |

## Inputs

| Name | Description | Type | Default | Required |
| ---- | ----------- | ---- | ------- | :------: |
| location | Repository location (region). | `string` | n/a | yes |
| project\_id | Project that owns the Artifact Registry repositories. | `string` | n/a | yes |
| repositories | Docker-format repositories (container images and OCI Helm charts), keyed by repository id. Each entry names the tag patterns that may be deleted once older than `dev_retention_days` and the patterns that are always kept (release tags, cosign signature tags). Untagged manifests older than the retention are deleted in every repository. | ```map(object({ description = string delete_tag_prefixes = list(string) keep_tag_prefixes = optional(list(string), []) }))``` | n/a | yes |
| cleanup\_dry\_run | When true the cleanup policies only log what they would delete (Cloud Audit Logs, method DeleteVersion with dry\_run). Leave on for the first apply, review one daily cycle, then flip to false by PR. | `bool` | `true` | no |
| dev\_retention\_days | Age after which untagged manifests and dev/drill tags are deleted. | `number` | `14` | no |
| keep\_recent\_versions | Most recent tagged versions of every package that are always kept, whatever their tag. | `number` | `5` | no |
| labels | Labels applied to every repository. | `map(string)` | `{}` | no |

## Outputs

| Name | Description |
| ---- | ----------- |
| registry\_hosts | Docker/OCI host path per repository (<location>-docker.pkg.dev/<project>/<repo>). |
| repository\_names | Fully qualified repository names, keyed by repository id. |
<!-- END_TF_DOCS -->
