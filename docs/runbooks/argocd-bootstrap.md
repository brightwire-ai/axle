# Runbook: Argo CD bootstrap for a new hub cluster

Phase 3 items 1 and 2. Run from the break-glass workstation with cluster
credentials from the Terraform output `get_credentials_command`.

## Provider

| Cloud | How the bootstrap runs |
|---|---|
| GCP (Brightwire's hub, `terraform/gcp`) | by hand, with the steps on this page |
| Azure (customer installations, `terraform/azure`) | by the fleet repository's `install` workflow, never by hand: [Azure hub install](azure-hub-install.md) section 5. Its scripts (`fleet-template/tools/install/`) are steps 1-4 below with Azure credentials: `argocd.sh` is step 1, `repo-secrets.sh` step 2 (GitHub App from the admin Key Vault, a first ACR token), `root.sh` step 3, `wait.sh` step 4 |

Steps 1, 3 and 4 are the same on both clouds. Step 2's credential commands are
GCP-only (Secret Manager and an Artifact Registry token); on Azure,
`repo-secrets.sh` writes the same two Secrets from Key Vault and ACR, and the
registry credential refresher uses `registryCredentialRefresher.azure`. The
admin-and-boards steps (6) apply to both; on Azure the hub admins come from the
Entra group `axle-hub-admins` instead of `hubRealm.users[]`
([identity and roles](../architecture/identity-and-roles.md)). When the hub is up, card verification is
[deploy/verify/README.md](../../deploy/verify/README.md). A card with a verify id stays open until those checks pass.

Order: install Argo CD → create repository Secrets → apply the `root`
Application → Argo pulls `bootstrap/` from the fleet repo → `axle-platform`
policies and namespaces land (wave 0) → `axle-argocd-bootstrap` creates
projects, the hub Application and the `spokes` ApplicationSet (wave 10) →
the ApplicationSet creates the first spoke Application.

Placeholders: `<fleet-repo-url>`, `<fleet-checkout>`, `<registry>` (Artifact
Registry path, no `oci://` when used inside Argo objects), `<chart-version>`,
`<argocd-chart-version>` (see `charts/axle-argocd-bootstrap/Chart.yaml`
annotations), `<project-id>`.

## 0. Preconditions

- Phase 2 Terraform applied; `kubectl get nodes` works.
- Charts `axle-platform` and `axle-argocd-bootstrap` pushed to `<registry>` at
  `<chart-version>` (`helm push` from the release workflow, or a dev push).
- The fleet repo has `bootstrap/`, `bootstrap/values/`, `hub/`, `spokes/<slug>/`.
- A GitHub App installation with `contents: read` on the fleet repo; its id,
  installation id and private key are in Secret Manager under `admin--*` (GCP;
  on Azure in the admin Key Vault, `admin--GITHUB-APP-*`).

## 1. Install Argo CD

```bash
helm repo add argo https://argoproj.github.io/argo-helm
helm repo update
helm upgrade --install argocd argo/argo-cd \
  --version <argocd-chart-version> \
  --namespace argocd --create-namespace \
  -f charts/axle-argocd-bootstrap/argocd-values.yaml \
  -f <fleet-checkout>/bootstrap/values/argocd-overrides.yaml
kubectl -n argocd rollout status deploy/argocd-server --timeout=5m
```

Until Keycloak exists, sign in with the generated local admin password:

```bash
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo
kubectl -n argocd port-forward svc/argocd-server 8080:80
```

Rotate or disable local admin (`configs.cm.admin.enabled: "false"` in the
fleet override) once OIDC is live.

### Upgrading from `8.x` (`v3.1.0`) to `10.20.14` (`v3.6.7`)

Back up existing Argo CD CRDs and release values before upgrading:

```bash
kubectl get crd applications.argoproj.io applicationsets.argoproj.io appprojects.argoproj.io -o yaml > /tmp/argocd-crds-backup.yaml
helm -n argocd get values argocd -o yaml > /tmp/argocd-values-backup.yaml
helm -n argocd get values argocd --all -o yaml > /tmp/argocd-values-all-backup.yaml
```

- **NetworkPolicies (`10.0.0+`):** `argocd-values.yaml` sets
  `global.networkPolicy.create: true` (upstream default), isolating
  `argocd-repo-server` and `argocd-redis` ingress while leaving `argocd-server`
  open for the shared Gateway. Set `global.networkPolicy.create: false` in
  `argocd-overrides.yaml` only if custom mesh/CNI policies manage `argocd`.
- **CRDs:** Chart `10.20.14` packages CRDs in `templates/crds/` with
  `crds.install: true`, `crds.keep: true`, and `ServerSideApply=true`. If CRDs
  are applied out of band (`crds.install: false`), use
  `kubectl apply --server-side --force-conflicts` because
  `applicationsets.argoproj.io` exceeds 262 KiB.
- **Headless Service (`10.13.0+`):** Confirm no hand-created Service named
  `argocd-application-controller` exists before upgrading.
- **One-time pod roll (`10.17.0+`) & Redis `8.6.4-alpine`:** Removal of
  `helm.sh/chart` from pod template labels rolls all Argo CD workloads once;
  selectors are unchanged and Redis remains an ephemeral cache.
- **External Helm `$ref` (`v3.6`):** Applications using charts with external
  JSON Schema `$ref` URLs fail validation on Helm `4.3.3` unless fixed or set to
  `skipSchemaValidation: true`. (Axle's bundled schemas contain internal `$ref`
  targets only.)

## 2. Repository credentials (GCP)

GCP only: the commands below read Secret Manager and mint an Artifact Registry
token. On Azure the install workflow's `repo-secrets.sh` does this step.

Secrets carry the label `argocd.argoproj.io/secret-type=repository`. Create
them imperatively; never commit them and never leave them in
`last-applied-configuration`.

```bash
APP_ID=$(gcloud secrets versions access latest --secret=admin--GITHUB_APP_ID --project=<project-id>)
INSTALL_ID=$(gcloud secrets versions access latest --secret=admin--GITHUB_APP_INSTALL_ID --project=<project-id>)
gcloud secrets versions access latest --secret=admin--GITHUB_APP_PRIVATE_KEY --project=<project-id> > /tmp/gh-app.pem
kubectl -n argocd create secret generic repo-fleet \
  --from-literal=type=git \
  --from-literal=url=<fleet-repo-url> \
  --from-literal=githubAppID="$APP_ID" \
  --from-literal=githubAppInstallationID="$INSTALL_ID" \
  --from-file=githubAppPrivateKey=/tmp/gh-app.pem
kubectl -n argocd label secret repo-fleet argocd.argoproj.io/secret-type=repository
rm -f /tmp/gh-app.pem

# Chart registry (Helm OCI). Artifact Registry accepts an OAuth access token as
# the password. Mint the first one by hand (valid ~1h); once axle-argocd-bootstrap
# is synced, its CronJob argocd/argocd-registry-refresher (Workload Identity ->
# argocd-registry-refresher@, Artifact Registry reader) rewrites the password
# every 30 minutes. Set registryCredentialRefresher.gsaEmail in the fleet values.
kubectl -n argocd create secret generic repo-axle-charts \
  --from-literal=type=helm \
  --from-literal=name=axle-charts \
  --from-literal=url=<registry> \
  --from-literal=enableOCI=true \
  --from-literal=username=oauth2accesstoken \
  --from-literal=password="$(gcloud auth print-access-token)"
kubectl -n argocd label secret repo-axle-charts argocd.argoproj.io/secret-type=repository
```

After the bootstrap chart has synced, run the refresher once and confirm the
password changed and Argo still pulls:

```bash
kubectl -n argocd create job --from=cronjob/argocd-registry-refresher refresh-now
kubectl -n argocd wait --for=condition=complete job/refresh-now --timeout=2m
kubectl -n argocd annotate application spoke-<slug> argocd.argoproj.io/refresh=hard --overwrite
```

## 3. Apply the root Application

Render only the root Application from the bootstrap chart with the fleet's
values, so the hand-applied object is identical to the one the chart will own:

```bash
helm template axle-argocd-bootstrap oci://<registry>/axle-argocd-bootstrap \
  --version <chart-version> \
  -f <fleet-checkout>/bootstrap/values/axle-argocd-bootstrap.yaml \
  --show-only templates/application-root.yaml \
  | kubectl apply -f -
```

Without registry access, the same from a checkout of `axle`:

```bash
helm template axle-argocd-bootstrap charts/axle-argocd-bootstrap \
  -f <fleet-checkout>/bootstrap/values/axle-argocd-bootstrap.yaml \
  --show-only templates/application-root.yaml | kubectl apply -f -
```

## 4. Watch it settle

```bash
kubectl -n argocd get applications -w
# expected order: root -> axle-platform (Healthy) -> axle-argocd-bootstrap -> hub, spoke-<slug>
kubectl get validatingadmissionpolicies,validatingadmissionpolicybindings | grep axle-
kubectl -n platform get networkpolicies
kubectl get appprojects -n argocd
kubectl get ns -l axle.dev/tenant --show-labels
# Edge (Phase 3 item 4): the shared Gateway is Programmed on the Terraform static address
kubectl -n platform get gateway axle-edge
```

`hub` stays `Unknown`/`Missing` until the `axle-hub` chart is published
(Phase 3 items 3 to 11); that is expected at this stage.

## 5. Acceptance (plan 5.3)

```bash
# Argo bootstrap: delete a policy, it comes back within the sync interval.
kubectl delete validatingadmissionpolicy axle-image-digest-pinned
sleep 200; kubectl get validatingadmissionpolicy axle-image-digest-pinned

# Admission: a :latest Deployment in a tenant namespace is rejected with a readable message.
kubectl -n spoke-<slug> create deployment probe --image=busybox:latest --dry-run=server
```

## 6. Hub admins (SSO and boards)

A hub admin is one list in the fleet repo, and the hub derives everything else from it: the Keycloak
account, the admin group, Argo and Pulse access, and full rights on the hub boards. Set it before the
first sync of `hub` and `hub-boards`, so that no hub starts with boards its humans cannot see. The
first hub (2026-09) was built without the boards part: its admins saw no boards until the fix landed.

In `hub/values.yaml` (chart `axle-hub`):

```yaml
admin:
  groups: [hub-admins]            # the hub admin group; also Planka's admin role below
  mfaRequired: true
keycloak:
  realmBootstrap:
    hubRealm:
      users:                      # one entry per human admin, in the admin group
        - username: <user>
          email: <user>@<org-domain>
          groups: [hub-admins]
          requiredActions: [UPDATE_PASSWORD, CONFIGURE_TOTP]
          initialPasswordRemoteKey: <USER>_TEMP_PASSWORD   # platform--keycloak--<key> in Secret Manager
```

In `bootstrap/values/hub-boards.yaml` (module `planka` in the hub; full sample in
`modules/planka/chart/tests/values-hub.yaml`):

```yaml
sso:
  realm: hub
  ignoreRoles: false              # Planka role from the groups claim at every sign-in
  adminRoles: hub-admins          # = admin.groups above
humanAdmins:
  enabled: true
  humans:                         # = the hubRealm.users e-mails above
    - email: <user>@<org-domain>
  managerPersonas: [<chief-of-staff persona>]
```

What this gives, on Planka 2.1: each hub admin who signs in with SSO is a Planka admin, and so sees
every shared project, including future ones. After each sync, the `module-planka-human-admins`
PostSync hook does four things:

- makes the local admin's own visible private projects shared
- makes the admins and the chief-of-staff persona project managers of every shared project
- makes them editors on every board
- raises that persona to project owner, which Planka requires of a manager

Two rules follow:

- **Create hub projects as shared.** A private project owned by someone other than the local admin
  stays invisible to everyone else.
- **Admin rights come from the group only.** SSO users outside the admin group are board users, and
  Planka refuses to change an SSO user's role by hand. To make someone an admin, add them to the
  group, and to `humanAdmins.humans` so they get project management too.

A human who has never signed in is skipped (the hook logs it). Their first SSO sign-in creates the
Planka user, and the next sync converges it. Force one with an Argo refresh or sync of `hub-boards`.

Acceptance:

```bash
# The hook converged (one line per run; no credential is ever printed).
kubectl -n hub logs job/module-planka-human-admins | tail -3
# expect: human-admins ok: N project(s) ..., and no "no Planka user" for anyone who has signed in
```

Then sign in at `https://boards.<domain>` with SSO as a hub admin: every shared project and board is
listed, and cards can be edited.

### Standing projects

A Planka project is a standing area of ownership; a board is a deliverable or a stream inside one.
Personas are board users and cannot create projects, and no MCP tool manages them, so the module
provisions them from the `projects` values (off by default, set per instance in the fleet).
A `boardUser` who calls project creation gets HTTP 404 `E_NOT_FOUND`. The hook below raises the
listed managers to project owner on those projects only. It does not promote them to Planka admin.
The Azure order, the human-key load, and the sweep key are in
[Hub Planka on Axle MCP](axle-mcp-hub-planka.md).

```yaml
projects:
  enabled: true
  items:                          # exact project names; managers are persona ids
    - name: <Department>          # spoke: one per pack department, its lead persona
      managers: [<lead persona>]
    - name: Cross-department      # spoke: the spoke admin persona, normally main
      managers: [main]
  boardRole: editor               # managers' role on the project's boards; "" = none
```

The hub lists its platform areas instead (`Axle platform`, `Fleet rollout`, `Hub operations`) with
the chief-of-staff persona as manager. The pack does not hand the chart its departments and their
leads, so the list is explicit.

The `module-planka-projects` PostSync hook (wave 2) runs after the identities hook (wave 1) and before
human-admins (wave 3). On every sync, for each item:

- if no project visible to the local admin has that exact name, it creates one as a shared project
- if the local admin has a private project with that name, it makes the project shared (a hidden one,
  such as the template project, is left alone)
- it raises the listed personas to project owner and makes them managers of that project only, and
  editors on its boards
- human-admins then makes the humans and `managerPersonas` managers of it, in the same sync

It never deletes a project, renames only through `renameFrom` (below), and never touches an unlisted one. Removing an item stops the
convergence and leaves the project as it is. Two projects with the same name are both converged,
and the hook logs a warning: rename one by hand, since `planka_create_board_from_template` refuses an
ambiguous `project` name. A persona without a Planka user yet is skipped and converged on the next
sync.

#### Legacy names (`renameFrom`)

A tenant that already has projects under other names can list them on a shared item:

```yaml
    - name: Sales
      managers: [<sales lead persona>]
      renameFrom: [Sales RevOps]
```

The hook renames a legacy project only in this case: no project visible to the local admin has the
item's name, and exactly one visible, shared, not hidden project has one of its `renameFrom` names.
The legacy project keeps its id, its boards and its members, and the hook then converges it as the
item. To rename, the local admin first becomes a manager of it, because Planka 2.1.1 lets only a
project manager change the name.

The hook leaves things as they are and logs a `WARNING` in two cases: a project with the item's name
exists as well as a legacy one, or several legacy projects match. It never renames a private or a
hidden project. A legacy private project owned by another account, such as a legacy bot user, is
invisible to the local admin, so the hook cannot find it. Its owner has to make it shared first
(Project settings, or `PATCH /api/projects/<id>` with `{"ownerProjectManagerId": null}` using the
owner's own key). Do this before the item first syncs. Otherwise the hook creates a new, empty
project with the item's name, and once the legacy one is shared both exist: the hook logs a
`WARNING` and renames nothing, so the boards have to be moved by hand.

The chart refuses to render when a `renameFrom` name equals any item name, when the same
`renameFrom` name appears twice, or when a private item has `renameFrom`.

```bash
kubectl -n <namespace> logs job/module-planka-projects | tail -3
# expect: projects ok: N listed, ... created, ... manager membership(s) added, ...
```

#### Private projects

Some personas work for one human only, such as a coach. Their project must be invisible to every
other persona and human, admins included. Mark the item `private`:

```yaml
    - name: "Coaching — <human>"
      private: true
      owner: <coach persona>      # must be in identities.personas
      humans: [<human e-mail>]    # added to every board in the project
      humanRole: editor           # editor | viewer
```

Planka 2.1.1 behaves like this for private projects (from the server source at tag `2.1.1`,
`server/api/controllers/`):

- A private project has exactly one manager, its owner. No one can add another manager
  (`project-managers/create.js`), and no one can transfer ownership (`projects/update.js`).
- Nobody else sees it, admins included, unless they are a member of one of its boards. A board
  member sees only their own boards (`projects/index.js`, `projects/show.js`, `boards/show.js`).
- Only its manager can create boards and board memberships in it. Adding another user also needs
  the admin or project-owner role (`boards/create.js`, `board-memberships/create.js`).
- A project owner can create a project with its own API key (`config/policies.js`: `projects/create`
  needs admin or project owner).

So the local admin cannot create a private project for a persona. Handing it over afterwards would
make it shared, and so visible to every admin, for a moment. So the owner persona creates the
project itself: the hook reads the persona's key `int--planka--<slug>--<PERSONA>_API_KEY` from
Secret Manager and acts as that persona. On every sync the hook:

- raises the persona to project owner
- creates `name` as a private project if the persona does not own one by that name
- adds each listed human to every board in the project, as `humanRole`

A human who has never signed in has no Planka user yet. The hook skips them with a log line and
adds them on a later sync. The persona creates its boards as needed, for example with
`planka_create_board_from_template` and `project: "<name>"`, and can add its human there too.

`human-admins` never shares, manages or adds members to a private item. It skips these by name,
even when the local admin can see a project with that name. Planka also hides the real private
projects from the local admin.

Prerequisites:

- `identities.enabled`, with the owner persona in `identities.personas`, so that the key exists
- `secrets.projectId` is set
- Terraform `tenant_planka_private_owners = { "<slug>" = ["<owner persona>", ...] }`. This grants
  the tenant GSA `secretAccessor` on exactly those keys, and needs a human to apply it.

Without the grant, the hook fails with "no read access to ...". It creates nothing before that
point.

## Stuck sync: a hook Job holds the application

Symptom: an Application sits in operation Running for many minutes while nothing
else changes; `kubectl -n argocd describe application <name>` shows the sync
waiting on a resource that is already Completed and marked for deletion.

Cause: a Helm/Argo hook Job finished but its deletion is held by the
`argocd.argoproj.io/hook-finalizer` finalizer, so the sync never concludes
(observed in the fleet, 2026-10; operator memory).

The hub admin may clear it (hub admin only, never a persona):

```bash
kubectl -n <app namespace> get jobs -l app.kubernetes.io/instance=<name>
# a Completed job with deletionTimestamp set and finalizer argocd.argoproj.io/hook-finalizer
kubectl -n <app namespace> patch job <job> --type=json -p='[{"op":"remove","path":"/metadata/finalizers"}]'
# then hard-refresh the application so Argo re-evaluates the sync
kubectl -n argocd annotate application <name> argocd.argoproj.io/refresh=hard --overwrite
```

Confirm `kubectl -n argocd get application <name>` returns to Synced/Healthy. If
the job is not Completed, do not remove the finalizer; diagnose the job first.

## Rollback

Delete `Application/root` (no finalizer, so children stay), fix the fleet
repo, re-apply step 3. Removing Argo CD entirely: `helm -n argocd uninstall argocd`.

If an Argo CD `10.20.14` (`v3.6.7`) upgrade must be rolled back, revert the chart
pin in the fleet repo and re-run `helm upgrade`. Because Helm keeps CRDs
(`crds.keep: true`), prefer rolling forward to a patched `3.6.x` / `3.4.19+`
release rather than returning to EOL `v3.1.0`; restore `/tmp/argocd-crds-backup.yaml`
only if a downgrade is strictly required.
