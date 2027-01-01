# Per-tenant content publisher identities

Status: prepared change, not active. Both identities modules default to `content_publisher_isolation = "shared"`,
which keeps the current layout. Moving to per-tenant identities is an apply by the installation owner.

## Current layout

Each cloud has one content publisher identity that every content repository federates into:

- GCP: `content-publisher@` (`terraform/gcp/modules/identities`). Every `<owner>/<slug>-content` repository, and
  every repository in `content_publisher_extra_repositories`, holds `roles/iam.workloadIdentityUser` on it. It holds
  `roles/storage.objectAdmin` on every tenant's dashboards and docs buckets and on `content_publisher_extra_buckets`.
- Azure: `id-<prefix>-content-publisher` (`terraform/azure/modules/identities`). Every repository in
  `content_publisher_repositories` has a federated credential on it (subject `repo:<owner>/<repo>`). It holds
  Storage Blob Data Contributor on every tenant's dashboards and docs containers and on the hub's.

The identity a content repository signs in as can therefore read, write and delete the published dashboards and
docs of every tenant and of the hub. Tenant separation rests on each repository's workflow only publishing its own
paths.

## Target layout

| Publisher | Federated to | Writes |
|---|---|---|
| GCP `cp-<slug>@` (one per slug in `tenant_slugs`) | `<owner>/<slug>-content` only | that tenant's dashboards and docs buckets |
| GCP `docs-publisher@` | repositories in `content_publisher_extra_repositories` | `content_publisher_extra_buckets` |
| Azure `id-<prefix>-cp-<slug>` (one per slug in `tenant_slugs`) | `<slug>-content`, when listed in `content_publisher_repositories` | that tenant's dashboards and docs containers |
| Azure `id-<prefix>-docs-publisher` | repositories in `content_publisher_repositories` not named `<slug>-content` for a known slug (hub content, docs repositories) | hub dashboards and docs containers |

The per-repository binding shape is unchanged: GCP binds `attribute.repository`, Azure binds the `repo` subject.
Binding publishers to publishing refs and workflow files is a separate change and can be added on top of these
identities later.

`content_publisher_isolation` has three values:

| Value | Shared identity | Per-tenant identities |
|---|---|---|
| `shared` (default) | keeps all bindings | not created |
| `dual` | keeps all bindings | created, federated and granted |
| `per_tenant` | kept, but every repository binding, federated credential and bucket/container grant is removed | kept |

The shared identity is never destroyed by this change, so a rollback re-creates only bindings.

Outputs for the fleet and repository settings:

- GCP: `content_publisher_tenant_emails` (slug -> `cp-<slug>@` email), `content_docs_publisher_email`.
- Azure: `content_publisher_client_ids` (slug -> client id, plus `hub` -> docs-publisher client id),
  `content_publisher_principal_ids`, `content_publisher_tenant_subjects`.

## Where each content repository names its publisher

- GCP tenant content repositories and the hub content repository write the service account email literally in
  `.github/workflows/publish.yml` (`google-github-actions/auth` `service_account:`). Moving a repository means a
  reviewed change to that file in that repository.
- Azure content repositories read the repository variable `AZURE_CONTENT_PUBLISHER_CLIENT_ID`. Moving a repository
  means changing that variable. The Control API writes this variable at site opt-in from the single hub value
  `cloud.azure.clientIds.contentPublisher`, so after the move a new opt-in would write the shared identity's client
  id again unless the hub value or the Control API is updated (see "Follow-ups").

## Migration (no publishing downtime)

Do one cloud at a time. Before starting, record the current publisher of every content repository.

1. **Prepare the roots.** The module input must be reachable from the environment root.
   - Azure: `terraform/azure/envs/_template` declares `content_publisher_isolation` (default `shared`) and
     passes it to `module.identities`. Leave it unset to keep the current layout.
   - GCP: installation roots are kept outside this repository. Declare the same `content_publisher_isolation`
     variable on the root (default `shared`) and pass it to the identities module.
2. **Merge the module change.** With the default `shared`, a plan shows no changes.
3. **Apply `dual`.** Plan, review, apply. Expect only additions: per-tenant identities, their federation and their
   grants. The shared identity is unchanged, so every repository keeps publishing.
4. **Check the new identities before switching.** For each slug, confirm from the plan or state that `cp-<slug>`
   (Azure `id-<prefix>-cp-<slug>`) is federated only to `<slug>-content` and granted only on that slug's dashboards
   and docs storage, and that docs-publisher covers only the hub/docs repositories and storage.
5. **Switch repositories one at a time.** GCP: change `service_account:` in the repository's publish workflow to
   `cp-<slug>@<project>.iam.gserviceaccount.com` (hub/docs repositories: `docs-publisher@<project>.iam.gserviceaccount.com`).
   Azure: set `AZURE_CONTENT_PUBLISHER_CLIENT_ID` to `content_publisher_client_ids[<slug>]` (hub: `["hub"]`).
6. **Verify each repository.** Re-run or trigger its publish job on `main`, on `site-preview/<slug>` where used, and
   on a `site-v*` tag where used. Confirm the job signs in and the published objects carry the new commit. Check
   the cloud audit log: writes to that tenant's storage come from the new identity.
7. **Apply `per_tenant`** only after every content repository has been switched and verified. Plan and check that the
   only removals are the shared identity's repository bindings, federated credentials and bucket/container grants.
8. **Verify again** by triggering one publish per repository. Then confirm that the shared identity has no storage
   grants and that no content repository can federate into it.

## Rollback

- Before step 7: switch the affected repositories back (GCP workflow line, Azure variable) to the shared identity.
  Optionally apply `shared` to remove the per-tenant identities.
- After step 7: apply `dual`. This restores the shared identity's bindings on the existing account or identity, so
  repositories switched back to it work again. Then switch repositories back as above.
- Do not delete the shared identity during the migration; deleted GCP service accounts cannot be recreated with the
  same email for 30 days.

## Owner actions

1. Approve the design and the module change.
2. GCP: add the root pass-through for `content_publisher_isolation` on each installation root (those roots
   live outside this repository). Azure: the template root in this repository already passes the variable.
3. Run plan and apply for `dual`, then for `per_tenant`, in each installation.
4. Change the GCP content repositories' publish workflow `service_account:` lines, and the Azure content
   repositories' `AZURE_CONTENT_PUBLISHER_CLIENT_ID` variables.
5. Decide the follow-ups below.

## Follow-ups

- Control API site opt-in writes one Azure publisher client id for every tenant. Make it choose the tenant's client
  id (for example a per-tenant map in the hub values) before new tenants opt in after the move.
- GCP content workflows could read the service account from a repository variable, so later identity changes do not
  need workflow edits. That is a workflow change in each content repository.
- Bind publishers to publishing refs and workflow files (separate finding).

## Blast radius after the change

A content repository's publish identity can read, write and delete only its own tenant's dashboards and docs
storage. The hub and docs repositories' identity reaches only the hub/docs buckets or containers. Within one
repository, any workflow run that can mint an OIDC token for it still reaches that repository's identity, as today.

## Tests

- `terraform/gcp/modules/identities/tests/content_publisher.tftest.hcl`
- `terraform/azure/modules/identities/tests/content_publisher.tftest.hcl`

They check the default layout is unchanged, that `dual` adds one identity per tenant federated to its own
repository with each storage grant held by that tenant's identity, that docs-publisher covers only the hub/docs
repositories and storage, that `per_tenant` removes the shared identity's bindings, and that an unknown mode is
rejected.
