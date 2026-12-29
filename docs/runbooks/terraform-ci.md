# Runbook: Terraform from GitHub Actions

This repository ships reusable GCP modules under `terraform/gcp/modules/`. It does not contain a GCP environment root. Plan and apply for a GCP installation run from that installation's own repository, in its GCP environment root, which calls those modules. The Azure root's CI (validate and the ephemeral install test) is the section "Azure: validate and the ephemeral install test" below. The laptop path stays for this bootstrap and for break-glass. Nothing here is live until the steps below are applied.

Workflow: `.github/workflows/terraform.yml`. Identity: `terraform/gcp/modules/identities/terraform_ci.tf`. The variables default to off, so a merge that does not edit `terraform.tfvars` adds no resources.

## What the two jobs do

| Job | When | Identity |
|---|---|---|
| `plan` | pull request that touches `terraform/**` (or the workflow and its scripts), and `workflow_dispatch` with an empty `plan_run_id` | `terraform-plan@` when the gate allows a token. Forks never get one. |
| `apply` | `workflow_dispatch` on `refs/heads/main` only, after the `terraform-apply` environment approves | `terraform@` |

One plan or apply runs at a time (`terraform-example-cloud`). The GCS backend lock is unchanged.

Apply refuses a plan that destroys or replaces a resource unless the dispatch input `allow_destroy` is true.

### OIDC trust conditions (`terraform/gcp/modules/identities/terraform_ci.tf`)

| Identity | WIF attribute | Cloud-side trust condition | Fork PR protection |
|---|---|---|---|
| `terraform-plan@` | `attribute.terraform_plan` | `assertion.repository == 'brightwire-ai/axle'` and either (`refs/heads/main` + `job_workflow_ref` at `refs/heads/main`) or (`event_name == 'pull_request'` + `ref` starts with `refs/pull/` + `job_workflow_ref` starts with `brightwire-ai/axle/.github/workflows/terraform.yml@refs/pull/`). Read-only plan + state lock object only; cannot satisfy `attribute.terraform_runner`. | GitHub does not mint an OIDC token for fork PRs, and `.github/workflows/terraform.yml` also refuses to request one for fork PRs. |
| `terraform@` | `attribute.terraform_runner` | `assertion.repository == 'brightwire-ai/axle'`, `assertion.ref == 'refs/heads/main'`, `assertion.event_name == 'workflow_dispatch'`, `assertion.environment == 'terraform-apply'`, and `job_workflow_ref` at `refs/heads/main`. | Pull-request tokens can never satisfy the apply attribute. |

## One-time bootstrap

Run this on the operator machine, in the installation's GCP environment root (not in this repository), with the existing gitignored `terraform.tfvars` and `backend.hcl`. Do not replace those files from the examples. Do not print them.

`$PROJECT_ID` is `project_id` in `terraform.tfvars`. On this hub that is `example-project-b`.

### 1. Confirm the state prefix

```sh
cd <gcp-environment-root>
grep -E '^prefix[[:space:]]*=' backend.hcl
```

The default `terraform_state_prefix` is `envs/example-cloud`. If the line above is a different prefix, set `terraform_state_prefix` to that value in the next step. The plan identity may create and delete only `<prefix>/default.tflock`.

### 2. Opt in, in the real `terraform.tfvars`

Add these lines. Leave `impersonate_service_account` as it is. The workflow strips that assignment at runtime; the laptop still impersonates `terraform@`.

```hcl
terraform_runner_workflows = ["brightwire-ai/axle/.github/workflows/terraform.yml"]
terraform_ci_secret_ids    = ["tf--example-cloud--tfvars", "tf--example-cloud--backend"]
```

`github_repository_owner` must already be set (the `github-actions` pool). Image publishing uses that pool today.

### 3. Apply

```sh
PROJECT_ID=example-project-b
gcloud config set project "$PROJECT_ID"
gcloud config set auth/impersonate_service_account "terraform@${PROJECT_ID}.iam.gserviceaccount.com"
export GOOGLE_IMPERSONATE_SERVICE_ACCOUNT="terraform@${PROJECT_ID}.iam.gserviceaccount.com"
terraform init -input=false -backend-config=backend.hcl
terraform plan -input=false -out=plan.tfplan
```

Apply only when the plan is **0 to destroy** and the addresses are the list in [Expected plan](#expected-plan). No secret versions. No `roles/editor`, `roles/owner`, `roles/container.admin`, or project-wide `roles/secretmanager.admin`.

```sh
terraform apply -input=false plan.tfplan
```

### 4. Put the local files in Secret Manager

The apply created the containers. Leave impersonation on: `terraform@` can add these two versions and no others.

```sh
gcloud secrets versions add tf--example-cloud--tfvars \
  --project="$PROJECT_ID" \
  --data-file=terraform.tfvars
gcloud secrets versions add tf--example-cloud--backend \
  --project="$PROJECT_ID" \
  --data-file=backend.hcl
```

A 403 in the first minute is IAM propagation. Run the same command again. Do not `cat` the files or the `gcloud` output into a ticket.

### 5. Let the plan identity read budgets

Billing budgets live on the billing account. `terraform@` cannot grant this. Run it as your user.

```sh
BILLING_ACCOUNT=$(awk -F'"' '/^billing_account[[:space:]]*=/{print $2; exit}' terraform.tfvars)
gcloud config unset auth/impersonate_service_account
unset GOOGLE_IMPERSONATE_SERVICE_ACCOUNT
gcloud billing accounts add-iam-policy-binding "$BILLING_ACCOUNT" \
  --member "serviceAccount:terraform-plan@${PROJECT_ID}.iam.gserviceaccount.com" \
  --role roles/billing.viewer
gcloud config set auth/impersonate_service_account "terraform@${PROJECT_ID}.iam.gserviceaccount.com"
export GOOGLE_IMPERSONATE_SERVICE_ACCOUNT="terraform@${PROJECT_ID}.iam.gserviceaccount.com"
```

This binding is not in the Terraform plan.

### 6. Repository variables

`AXLE_WIF_PROVIDER` is already set for image publishing. Do not point it at a different pool.

```sh
gh variable set AXLE_TERRAFORM_PLAN_SA --repo brightwire-ai/axle \
  --body "terraform-plan@${PROJECT_ID}.iam.gserviceaccount.com"
gh variable set AXLE_TERRAFORM_APPLY_SA --repo brightwire-ai/axle \
  --body "terraform@${PROJECT_ID}.iam.gserviceaccount.com"
gh variable set AXLE_TERRAFORM_TFVARS_SECRET --repo brightwire-ai/axle \
  --body "tf--example-cloud--tfvars"
gh variable set AXLE_TERRAFORM_BACKEND_SECRET --repo brightwire-ai/axle \
  --body "tf--example-cloud--backend"
if ! gh variable get AXLE_WIF_PROVIDER --repo brightwire-ai/axle >/dev/null 2>&1; then
  gh variable set AXLE_WIF_PROVIDER --repo brightwire-ai/axle \
    --body "$(terraform output -raw github_wif_provider)"
fi
```

### 7. Environment and reviewers, then the apply switch

Create the environment **before** `AXLE_TERRAFORM_APPLY_ENABLED`. A missing environment is created on first use with no reviewers.

Required reviewers (Casey approves; the assistant may dispatch):

```sh
CASEY_ID=$(gh api users/clean-casey --jq .id)
jq -n --argjson id "$CASEY_ID" '{
  wait_timer: 0,
  prevent_self_review: false,
  reviewers: [{type: "User", id: $id}],
  deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}
}' > /tmp/terraform-apply-env.json
gh api -X PUT repos/brightwire-ai/axle/environments/terraform-apply --input /tmp/terraform-apply-env.json
rm -f /tmp/terraform-apply-env.json
gh api -X POST repos/brightwire-ai/axle/environments/terraform-apply/deployment-branch-policies \
  -f name=main -f type=branch
gh variable set AXLE_TERRAFORM_APPLY_ENABLED --repo brightwire-ai/axle --body "true"
```

`prevent_self_review` is false so a dispatch that uses Casey's own token can still be approved by Casey. The approval is a separate click on the run. Set it to true only when the dispatcher is a different GitHub account that must not approve itself.

Opt-in with no reviewers (anyone who can dispatch on `main` can apply as `terraform@`; the destroy gate still holds):

```sh
jq -n '{
  wait_timer: 0,
  prevent_self_review: false,
  reviewers: [],
  deployment_branch_policy: {protected_branches: false, custom_branch_policies: true}
}' > /tmp/terraform-apply-env.json
gh api -X PUT repos/brightwire-ai/axle/environments/terraform-apply --input /tmp/terraform-apply-env.json
rm -f /tmp/terraform-apply-env.json
gh api -X POST repos/brightwire-ai/axle/environments/terraform-apply/deployment-branch-policies \
  -f name=main -f type=branch
gh variable set AXLE_TERRAFORM_APPLY_ENABLED --repo brightwire-ai/axle --body "true"
```

## Plan

A pull request that changes `terraform/**` runs fmt, validate, and, for a same-repository head, `terraform plan` as `terraform-plan@`. The job summary and the pull request comment list resource addresses and add, change, destroy, and replace counts. They do not list values.

Until step 6 is done, the plan job still fmt-checks and validates, then says the repository variables are unset. That is not a failure.

Fork pull requests fmt-check and validate only.

### Inspecting attribute-level diffs

The job summary and pull request comment list only resource addresses and add, change, destroy, and replace counts so values never leak into public threads. To inspect which attributes changed:

1. **From the CI plan artifact (kept 5 days):** download `terraform-plan` with `gh run download <run-id> -n terraform-plan`, then in the initialized Terraform root inspect the plan with `terraform show -no-color plan.tfplan` (or `terraform show -json plan.tfplan` filtered to resource addresses and attribute keys).
2. **Locally with credentials:** run `terraform plan -input=false -no-color` in the environment root using the read-only plan identity (`terraform-plan@`) or `terraform@`.

Do not paste raw plan output containing secrets or sensitive attribute values into public GitHub issues, comments, or pull requests. Cite only resource addresses and changed attribute names.

## Apply

Dispatch on `main`. Empty `plan_run_id` re-plans in that run and applies that plan. A previous run id applies that run's artifact. The run must be a successful `workflow_dispatch` of this workflow on `main`, and the commit must be in this main history.

```sh
gh workflow run terraform.yml --repo brightwire-ai/axle --ref main \
  -f plan_run_id= \
  -f allow_destroy=false
gh run list --repo brightwire-ai/axle --workflow terraform.yml --limit 1
```

Read the plan job summary. Approve the `terraform-apply` environment on that run. Reject it to stop the apply.

When the summary's destroy or replace count is not zero, the apply job fails unless you dispatched with `-f allow_destroy=true`. Use that only when the pull request named those deletes.

Apply an older plan:

```sh
gh workflow run terraform.yml --repo brightwire-ai/axle --ref main \
  -f plan_run_id=RUN_ID \
  -f allow_destroy=false
```

## Azure: validate and the ephemeral install test

Everything above is the installation's GCP environment root, which lives in that installation's own repository and calls `terraform/gcp/modules/` from this repository. The Azure root `terraform/azure` has no plan
or apply job in this repository: a customer's subscription is applied by its owner ([Azure hub install](azure-hub-install.md)
section 3). Two workflows cover it without customer credentials.

| Workflow | Job | When | What |
|---|---|---|---|
| `.github/workflows/terraform.yml` | `azure validate` | every pull request | `terraform fmt -recursive -check` in `terraform/azure`, `make -C terraform validate-azure` (init `-backend=false` and validate for every module, `envs/_template` and its `bootstrap`), `make -C terraform test-azure` (`terraform test` plans both profiles against mocked providers). No credentials |
| `.github/workflows/install-test.yml` | `ephemeral` | `workflow_dispatch` (input `release`, optional `keep`), and `v*` tags whose diff from the previous tag touches `terraform/azure`, `charts`, `fleet-template` or `tools/{fleet,install,conformance}` | the whole install in the dry-run subscription under a fresh prefix `axc<nnn>`: the staged applies of `envs/_template` with the `ci-ephemeral` profile, the DNS delegation, the release import, a generated fleet on branch `ci/<prefix>` of the CI fleet repository, the fleet's own `tools/install/all.sh`, conformance without the Teams, Entra sign-in and model checks, then `terraform destroy` (also on failure or cancel) |

Run the same checks locally before a pull request that touches `terraform/azure`:

```sh
make -C terraform validate-azure
make -C terraform test-azure
```

The ephemeral test is a no-op (green, with a summary naming what is missing) until its identity and variables exist:
the repository variables `AXLE_CI_AZURE_CLIENT_ID`, `AXLE_CI_AZURE_TENANT_ID`, `AXLE_CI_AZURE_SUBSCRIPTION_ID`,
`AXLE_CI_STATE_RESOURCE_GROUP`, `AXLE_CI_STATE_STORAGE_ACCOUNT`, `AXLE_CI_PARENT_ZONE`,
`AXLE_CI_PARENT_ZONE_RESOURCE_GROUP`, `AXLE_FLEET_CI_REPO` and `AXLE_DIST_REGISTRY`, and the secrets
`AXLE_FLEET_CI_TOKEN` and `AXLE_FLEET_CI_APP_{ID,INSTALL_ID,PRIVATE_KEY}` (the workflow header lists them). The CI
identity's federated credential matches the environment `install-test`. A run costs about 5-10 USD and takes up to
four hours (job timeout 240 minutes). Run it by hand:

```sh
gh workflow run install-test.yml --repo brightwire-ai/axle --ref main -f release=main
```

With `keep=true` the environment stays for debugging; re-run with the same prefix to destroy it. When the destroy step
fails, the fallback step deletes the run's resource groups `rg-<prefix>-*` and lists any Entra objects left in state
for a person to delete.

The install runbook's commands are this workflow's commands; `ci/doc_lint.py` (axle `ci` workflow) checks that the
runbook and [Azure foundation](azure-foundation.md) name only outputs that exist in
`terraform/azure/envs/_template/outputs.tf`.

## Break-glass on the laptop

The hub-admin skill `docs/skills/hub-admin/terraform-apply/SKILL.md` is the laptop recipe. Use it when Actions is down or the change cannot wait for the environment. Do not copy `terraform.example.tfvars` over the real file.

## Rollback

Turn apply off first so a queued dispatch cannot run during the revert.

```sh
gh variable set AXLE_TERRAFORM_APPLY_ENABLED --repo brightwire-ai/axle --body "false"
```

Remove the three lines added in step 2 (or revert the module commit) and apply from the laptop. The plan destroys the CI resources and nothing else:

- `terraform-plan@` and its viewer, `serviceusage.serviceUsageConsumer`, state-bucket reader, and lock role
- the Workload Identity user bindings on `terraform-plan@` and `terraform@`
- the two secret containers, **including their versions** (the laptop files are the source; add the versions again if you re-enable)
- the `attribute.terraform_runner` and `attribute.terraform_plan` entries on the GitHub pool provider

It does not destroy `terraform@`, the state bucket, or state. The provider change is in place, not a replacement. Stop if the plan destroys anything else.

`roles/billing.viewer` on the billing account is outside Terraform. Remove it by hand if you are not turning CI back on.

A rollback applied from Actions needs `allow_destroy=true`.

## Expected plan

After step 2, from this hub, Terraform CI is:

`Plan: 14 to add, 1 to change, 0 to destroy.`

If state does not yet include the axle-charts writer from the chart-publisher grant, the same plan also adds that one binding (15 to add). It is not a Terraform CI resource. If `image_publisher_workflows` gains `publish-charts.yml` in this same edit, that string changes inside the one provider update below. It is still one change, and the provider is not replaced.

**Add**

- `module.identities.google_service_account.terraform_plan[0]` (`terraform-plan@`)
- `module.identities.google_project_iam_member.terraform_plan_viewer[0]` (`roles/viewer`)
- `module.identities.google_project_iam_member.terraform_plan_security_reviewer[0]` (`roles/iam.securityReviewer`, read IAM policies for refresh)
- `module.identities.google_kms_crypto_key_iam_member.terraform_plan_signing_public_key[0]` (`roles/cloudkms.publicKeyViewer` on the cosign key only)
- `module.identities.google_project_iam_member.terraform_plan_service_usage[0]` (`roles/serviceusage.serviceUsageConsumer`)
- `module.identities.google_storage_bucket_iam_member.terraform_plan_state_reader[0]` (`roles/storage.objectViewer` on the tfstate bucket)
- `module.identities.google_project_iam_custom_role.terraform_plan_state_lock[0]` (`axleTerraformPlanStateLock`: `storage.objects.create` and `storage.objects.delete`)
- `module.identities.google_storage_bucket_iam_member.terraform_plan_state_lock[0]` (that role, condition: only `<prefix>/default.tflock`)
- `module.identities.google_service_account_iam_member.github_terraform_plan[0]` (`workloadIdentityUser` for `attribute.terraform_plan/allowed`)
- `module.identities.google_service_account_iam_member.github_terraform_runner[0]` (`workloadIdentityUser` on `terraform@` for `attribute.terraform_runner/allowed`)
- `module.identities.google_secret_manager_secret.terraform_ci["tf--example-cloud--tfvars"]`
- `module.identities.google_secret_manager_secret.terraform_ci["tf--example-cloud--backend"]`
- `module.identities.google_secret_manager_secret_iam_member.terraform_plan_secrets["tf--example-cloud--tfvars"]`
- `module.identities.google_secret_manager_secret_iam_member.terraform_plan_secrets["tf--example-cloud--backend"]`
- `module.identities.google_secret_manager_secret_iam_member.terraform_runner_secrets["tf--example-cloud--tfvars"]`
- `module.identities.google_secret_manager_secret_iam_member.terraform_runner_secrets["tf--example-cloud--backend"]`

**Change** (in place)

- `module.identities.google_iam_workload_identity_pool_provider.github[0]`
  - `attribute_mapping` gains `attribute.terraform_runner` and `attribute.terraform_plan`
  - `attribute_condition` stays as it is
  - `attribute.image_publisher` stays as it is unless this edit also changes `image_publisher_workflows`

**Also add, only when the chart-publisher grant is not in state yet**

- `module.identities.google_artifact_registry_repository_iam_member.image_publisher_writer["projects/example-project-b/locations/us-central1/repositories/axle-charts"]` (`roles/artifactregistry.writer`)

Outputs `terraform_plan_email`, `terraform_ci_secret_ids`, and `github_wif_provider` appear. They are not resources. `roles/billing.viewer` is not in this plan.

With the new variables left unset, this branch adds no resources of its own. A plan against state that predates the chart-publisher grant still adds the axle-charts writer binding above.

## Threat model

**Who can trigger.** Anyone who can open a pull request in `brightwire-ai/axle` runs fmt and validate. A same-repository pull request also runs a plan as `terraform-plan@`. `workflow_dispatch` requires write access. Apply starts only on `main`, only when `AXLE_TERRAFORM_APPLY_ENABLED` is `true`, and only after the `terraform-apply` environment. With the reviewer setup above, the assistant can dispatch and Casey approves. With the no-reviewer opt-in, write access on `main` is enough to apply.

**Forks.** A pull request from a fork runs the workflow file from the merge commit, so the author can edit the gate. GitHub does not issue an OIDC token for that run, and the committed workflow does not request one when `head.repo.fork` is true or the head repository is not `brightwire-ai/axle`. The plan identity's trust still names `brightwire-ai/axle`. Do not switch this workflow to `pull_request_target`.

**Same-repository plan.** The plan job runs the workflow from the pull request. A collaborator can change that file and obtain `terraform-plan@`. They cannot obtain `terraform@`: `attribute.terraform_runner` requires `refs/heads/main`, `workflow_dispatch`, environment `terraform-apply`, and `job_workflow_ref` of this file at `refs/heads/main`. A pull request ref matches none of those.

**Blast radius of `terraform@`.** Unchanged project roles (artifact registry, KMS, SQL, network, cluster admin, IAM admin, storage admin, and the rest of `terraform_roles`). Not `roles/editor`, `roles/owner`, `roles/container.admin`, or project-wide `roles/secretmanager.admin`. This change adds `secretAccessor` on the two CI secrets only, plus the Workload Identity user binding above. A job that drops the environment does not receive a token.

**Blast radius of `terraform-plan@`.** `roles/viewer` on the project (read, not secret payloads), `roles/serviceusage.serviceUsageConsumer` (the provider bills the project), `roles/storage.objectViewer` on the state bucket (state includes sensitive attributes), create/delete of the one lock object, `secretAccessor` on the two CI secrets, and `roles/billing.viewer` on the billing account. It has no `serviceAccountTokenCreator` and no `actAs` on `terraform@`. `roles/viewer` does not include object reads outside that bucket grant.

**Secrets.** `terraform.tfvars` and `backend.hcl` are Secret Manager versions, written to the runner as mode `0600`, with `impersonate_service_account` removed, and deleted at the end of the job. They are not echoed and not uploaded. The plan comment and the job summary are addresses and counts. A successful plan's human diff is discarded. The `terraform-plan` artifact is the binary plan (it contains values), kept five days, visible to people who can read Actions artifacts. The apply log shows Terraform's normal diff, including values, to people who can read the log.

**State.** Locking stays in the GCS backend. The concurrency group stops two Actions runs from planning at once. A laptop apply can still take the lock; the plan waits up to five minutes.
