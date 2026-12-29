# Runbook: enable project-level organization policies

Axle's Terraform (`modules/project`) sets eight organization policy constraints on the hub
project: no service account keys, no external IPs on VMs, OS Login required, Shielded VMs
required, uniform bucket access, no public IP on Cloud SQL, no automatic IAM grants for
default service accounts, and skip default network creation.

Writing an org policy on a project requires `roles/orgpolicy.policyAdmin`, and that role
**can only be granted at the organization or folder level**, never on the project. Project
Owner does not include it. Until the grant exists, the environment runs with
`enable_org_policies = false` and every protection is still enforced by construction
(Terraform never creates keys or external IPs; the cluster is private; buckets are uniform).

## Who runs this

A human with `roles/resourcemanager.organizationAdmin` (or folder admin) on the organization
that owns the hub project. In Brightwire Cloud that is the account that created the project.

## Steps (Cloud Shell, ~2 minutes)

Replace `<ORG_ID>` and `<PROJECT_ID>`. The principal is the Terraform identity that applies
the hub project; during bootstrap that is `axle-bootstrap@<PROJECT_ID>`, later `terraform@<PROJECT_ID>`.

```sh
ORG_ID=<ORG_ID>
PROJECT_ID=<PROJECT_ID>
SA="axle-bootstrap@${PROJECT_ID}.iam.gserviceaccount.com"

# 1. Confirm you hold an org-level admin role (must print at least one role)
gcloud organizations get-iam-policy "$ORG_ID" \
  --flatten='bindings[].members' --filter="bindings.members:$(gcloud config get-value account)" \
  --format='value(bindings.role)'

# 2. Grant org policy admin at the organization
gcloud organizations add-iam-policy-binding "$ORG_ID" \
  --member "serviceAccount:$SA" --role roles/orgpolicy.policyAdmin --condition=None

# 3. Verify
gcloud organizations get-iam-policy "$ORG_ID" \
  --flatten='bindings[].members' --filter="bindings.members:$SA" --format='value(bindings.role)'
```

If your organization forbids granting roles to service accounts at the org root, grant on the
**folder** that contains the project instead:

```sh
FOLDER_ID=$(gcloud projects describe "$PROJECT_ID" --format='value(parent.id)')  # only if parent.type=folder
gcloud resource-manager folders add-iam-policy-binding "$FOLDER_ID" \
  --member "serviceAccount:$SA" --role roles/orgpolicy.policyAdmin --condition=None
```

## Then, from the operator seat

`<gcp-environment-root>` is the installation's GCP environment root. This repository ships `terraform/gcp/modules/` and does not contain that root.

```sh
cd <gcp-environment-root>
sed -i 's/^enable_org_policies = false.*/enable_org_policies = true/' terraform.tfvars
terraform plan -out=/tmp/orgpol.tfplan     # expect: 8 google_org_policy_policy to add, nothing else
terraform apply /tmp/orgpol.tfplan
gcloud org-policies list --project "$PROJECT_ID"   # eight constraints listed
```

## Verification and rollback

- `gcloud iam service-accounts keys create` against any SA in the project must fail with
  `constraints/iam.disableServiceAccountKeyCreation`.
- Rollback: set `enable_org_policies = false`, apply (Terraform deletes the eight policies).
  The org-level role grant can stay; it is harmless without policies to write.

## Least-privilege note

The grant is org-wide by necessity. Scope the blast radius by keeping it on the bootstrap
or Terraform identity only, never on hub agents or runtime workloads, and remove it from
`axle-bootstrap@` once `terraform@` (applied by Cloud Build) owns the environment.
