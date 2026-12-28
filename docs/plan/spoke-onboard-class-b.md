# Class-b spoke onboarding

Configuring a new spoke on the Brightwire GCP hub edits core paths in the fleet repository, so the pull request is merge class `core` (a human merge). The hub agent can merge class `a` and class `b` when checks are green. After the one-time migration below, a new spoke is only class `a` and class `b` files.

This page is the design. The chart flag defaults off. An existing hub's rendered manifests stay byte-identical until a fleet turns the flag on. Verified against `policies/merge-classes.yaml` on the fleet default branch: `hub/values.yaml`, `bootstrap/**`, `policies/**`, and `terraform/**` are `core`. `spokes/**`, `roster.yaml`, `versions.yaml`, and `hub/**` except the exact file `hub/values.yaml` are `b`.

## What a new spoke touches today

| File | Class | Why a new spoke edits it |
|---|---|---|
| `hub/values.yaml` | core | One block per spoke: `controlApi.tenants[]` (`packName`, profile, display name), `governedGateway.tenants.<slug>` (policy set, servers, personas, rate), `mcp.servers.<name>.tenants`, `keycloak.realmBootstrap.tenantRealms[]` (clients and redirect URIs), `runners.tenantContentRepos.<slug>`, plus business-only keys (`tenantPolicy`, `sitePublish`, `orgDomains`) |
| `bootstrap/values/axle-argocd-bootstrap.yaml` | core | One `tenants[]` entry (the AppProject list) and one `hubApplication.extraValueFiles` line per custom tool-policy file |
| `policies/tool-policies/<slug>.yaml` | core | Only when the spoke does not use the shared `default` set |
| `terraform/gcp/envs/<installation>/` tfvars `tenant_slugs` | core (in axle) | Tenant GSA and backup bucket already use `for_each` over `tenant_slugs`. The list itself is the per-spoke edit |
| `roster.yaml`, `spokes/**`, `versions.yaml` | b | Already safe for the hub agent |
| `agent-packs` `tenants/<slug>/pack.yaml` | b (unlisted) | No signed digest while `packs.spoke-base` is `0.0.0-dev`. Cloud Build signs the pack; the spoke pin is the class `a` `spoke-pack-pin` shape |

The spoke ApplicationSet already uses a git files generator on `spokes/*/values.yaml`. The bootstrap file list is the AppProject list and the tool-policy value files, not the spoke Application.

## Decision

A spoke that only needs the shared default policy set and the non-business MCP allowlist is a class-b registration. Business servers, a custom policy set, secrets, network, and admission stay on the core path.

Allowlist (`schemas/hub-registration.v1.json`, copied to the chart and to `fleet-template/ci/`):

- Policy set: `default` only. A custom set remains `policies/tool-policies/<name>.yaml` plus an `extraValueFiles` line, both core.
- MCP servers: `image-gen`, `planka`, `serpapi`, `youtube`.
- Realm clients: `control-api`, `docs`, `mattermost`, `open-webui`, `planka`, `pulse`.
- Forbidden anywhere in the file: `actorPassthrough`, `admission`, `env`, `gsaEmail`, `guardExceptions`, `network`, `orgDomains`, `platformSecrets`, `secretName`, `secrets`, `sitePublish`, `tenantPolicy`.

`gmail`, `gdrive`, `outlook`, `sharepoint`, `ms-teams`, `mail`, `akaunting`, `sign` (documenso), `mercury`, `aws`, `cloudflare`, `fireflies`, `crm`, and the modules `twenty` and `site` are not on that list. Joining them is still a `hub/values.yaml` edit.

## Registration file

`spokes/<slug>/hub-registration.yaml` (class `b`, because `spokes/**` is `b`):

```yaml
slug: example
displayName: Example
profile: standard
pack:
  name: spoke-base
  version: 0.1.0
gateway:
  policySet: default
  servers: [planka, serpapi]
  personas: [main]
  rateLimitPerMinute: 120
realm:
  displayName: Example
  clients:
    - clientId: planka
      redirectUris: ["https://boards.example.test/*"]
      webOrigins: ["https://boards.example.test"]
    - clientId: pulse
      audiences: [control-api]
      redirectUris: ["https://pulse.example.test/*"]
    - clientId: control-api
contentRepos:
  - repo: example-org/example-content
    paths: ["wiki/**", "site/**", "documents/**"]
    ops: [write, replace, append-line, fetch]
```

The directory name and `slug` match. Redirect URIs and web origins are `https`.

## Aggregation

`hubRegistration.enabled` defaults to `false`. `documents` defaults to `{}`.

When the flag is off, or on with an empty `documents` map, the chart reads `.Values` exactly as it does today. A render of the current chart with the flag off matches the previous chart byte for byte (`charts/axle-hub/tests/test_hub_registration.sh`).

When the flag is on, each `documents.<slug>` entry is validated and appended:

| Values path | Registration field |
|---|---|
| `controlApi.tenants[]` | `slug`, `displayName`, `profile`, `pack.name`, `pack.version` |
| `governedGateway.tenants.<slug>` | `gateway` |
| `mcp.servers.<name>.tenants` | `gateway.servers` (the server must already be enabled; a registration cannot create a server) |
| `keycloak.realmBootstrap.tenantRealms[]` | `realm` |
| `runners.tenantContentRepos.<slug>` | `contentRepos` |

Helm does not share `.Values` across templates, so the merge runs inside the helpers those templates already call (`axle-hub.gatewayPolicy`, `axle-hub.tenantRealms`, `axle-hub.mcpTenantCreds`, and the MCP server template). A duplicate slug fails the render.

`tools/fleet/fleetlib/hub_registration.py` is the same merge for tests and for the migration. `split_spoke` refuses a spoke that uses a business server, a custom policy set, or a forbidden key, and leaves that spoke inline. `apply_documents(split(values), [doc])` equals `values` for a qualifying spoke.

The Control API applies the same rules when `hub/values.yaml` has `hubRegistration.enabled: true`:

- `spokePersonaLoader` reads `spokes/<slug>/hub-registration.yaml` for that slug.
- The MCP catalog lists `spokes/*/hub-registration.yaml` and admits those slugs on the allowlisted servers.

Site publish, `tenantPolicy`, and `planFleetChange` policy edits still write `hub/values.yaml`. They are core on purpose.

### Roster seed and content-repo env

`charts/axle-hub/templates/control-api/configmap.yaml` and `deployment.yaml` are merge class `core` (`charts/axle-hub/templates/control-api/**`). The roster-seed and content-repo-env change points those two ranges at `axle-hub.hubRegistrationState` when the flag is on and documents is non-empty. With the flag off, both templates still read `.Values` and the render matches the chart without that change. Pin that change together with the hub-registration change before the fleet migration below. Until that pin, the gateway policy, realm bootstrap, and MCP credential mounts can follow a registration, and the roster ConfigMap does not.

### AppProjects

`tenantProject.generateFromSpokes` defaults to `false` and must stay false. The bootstrap chart emits one AppProject per `.Values.tenants` entry. Setting the flag true fails the render.

Argo CD v3.1.0 types `ApplicationSet.spec.template.spec` as an Application. AppProject fields (`sourceRepos`, `destinations`, `clusterResourceWhitelist`, `namespaceResourceWhitelist`, `roles`, and the rest) are not in that schema, and server-side apply rejects the ApplicationSet. Do not put those fields in an ApplicationSet template, and do not delete `tenants` in the hope that a generator will recreate the projects. A sync that drops the projects prunes them.

`hubApplication.extraValueFiles` already lists `policies/tool-policies/default.yaml`. A spoke on `policySet: default` does not add a line.

## Fleet CI guard

`fleet-template/ci/hub_registration_guard.py` rejects a changed `spokes/<slug>/hub-registration.yaml` that fails the allowlist. Deleting the file is allowed. The guard does not widen class `a`. It does not change `hubAgent.mergeWhenGreen`.

The guard is not wired in the live fleet workflow yet. Wiring it is part of the migration pull request, because `.github/**` is core.

## One-time fleet migration

One pull request in the fleet repository. It is class `core`. A human merges it. After it is on the default branch, the next allowlisted spoke does not repeat it.

Do this only after the pinned `axle-hub` and `axle-argocd-bootstrap` charts contain this flag and the ApplicationSet (the hub-registration and roster-seed platform changes). Do not edit site-publish hostnames.

### Preconditions

1. Record the current hub Application sync revision and `axle-hub` / `axle-argocd-bootstrap` pins from `versions.yaml` and `bootstrap/values/axle-argocd-bootstrap.yaml`.
2. Copy `hub/values.yaml` and `bootstrap/values/axle-argocd-bootstrap.yaml` aside. Rollback restores those two files.
3. From a checkout of axle that contains `tools/fleet/fleetlib/hub_registration.py`, run `split_spoke` on a copy of `hub/values.yaml` for each slug in `roster.yaml` `order`. A `RegistrationError` means that spoke stays inline. Write down the two lists: moved, and stayed.

### Files moved

For each moved slug, these keys leave `hub/values.yaml` and land in `spokes/<slug>/hub-registration.yaml`, and again under `hub/spoke-registrations.yaml` `hubRegistration.documents.<slug>`:

| Leave `hub/values.yaml` | Arrive in the registration |
|---|---|
| the `controlApi.tenants[]` object whose `slug` matches | `slug`, `displayName`, `profile`, `pack.name` from `packName`, `pack.version` from `packVersion` |
| `governedGateway.tenants.<slug>` | `gateway` (`policySet`, `servers`, `personas`, `rateLimitPerMinute` only) |
| that slug in `mcp.servers.<name>.tenants` for each allowlisted server | `gateway.servers` |
| the `keycloak.realmBootstrap.tenantRealms[]` object for that slug | `realm` |
| `runners.tenantContentRepos.<slug>` | `contentRepos` |

These keys stay in `hub/values.yaml` for every spoke, moved or not: `mcp.servers.*.tenantPolicy`, `mcp.servers.*.env`, `gsaEmail`, `platformSecrets`, `controlApi.sitePublish`, `orgDomains`, `actorPassthrough`, `guardExceptions`, and any server not on the allowlist. A spoke that `split_spoke` refuses stays entirely inline, including its allowlisted servers.

`hub/values.yaml` also gains:

```yaml
hubRegistration:
  enabled: true
  documents: {}
```

The documents live in `hub/spoke-registrations.yaml`, not in this file. Argo CD does not glob, so the hub Application cannot discover `spokes/*/hub-registration.yaml` by itself. One new class-b file holds the copies:

```yaml
hubRegistration:
  enabled: true
  documents:
    example:
      slug: example
      # the same mapping as spokes/example/hub-registration.yaml
```

`bootstrap/values/axle-argocd-bootstrap.yaml` gains one permanent line and does not gain another per spoke:

```yaml
hubApplication:
  extraValueFiles:
    - policies/tool-policies/default.yaml
    # existing custom-set files stay
    - hub/spoke-registrations.yaml
```

### Merge-classes change

In `policies/merge-classes.yaml`, under the fleet repository's class `b` entry (`repos.<fleet-repo>.b`), add the two paths. Do not add a `depth0` pattern and do not change `hubAgent.mergeWhenGreen`. `spokes/**` and `hub/**` already make these class `b`; the explicit globs document the guard.

```yaml
    b:
      - spokes/**
      - versions.yaml
      - roster.yaml
      - hub/**
      # spokes/<slug>/hub-registration.yaml and hub/spoke-registrations.yaml are class b.
      # ci/hub_registration_guard.py rejects a business MCP server, a non-default policy set,
      # secrets, network, and admission, and requires the two copies to match.
      - spokes/*/hub-registration.yaml
      - hub/spoke-registrations.yaml
```

`hub/values.yaml` stays the more specific `core` glob. `policies/**` and `bootstrap/**` stay `core`. Equal specificity between `spokes/**` and `spokes/*/hub-registration.yaml` stays class `b`.

### ApplicationSet cutover

Do not cut spoke AppProjects over to an ApplicationSet. Spoke Applications already come from a git files generator. Spoke AppProjects stay Helm `AppProject` objects from `tenants`, with the same name (`<namespacePrefix><slug>`), destination namespace, source repos, and cluster-resource whitelist as chart `0.0.0-dev.20260922143239`.

1. Keep `tenantProject.generateFromSpokes` false (or omit it). A true value fails the bootstrap render.
2. Keep the `tenants:` list. Deleting it drops the projects on the next prune, and nothing in the chart recreates them.
3. Keep the fleet CI check that `bootstrap/values/axle-argocd-bootstrap.yaml` lists each `slug`. Keep the `roster.yaml` `order` check and the `spokes/<slug>/values.yaml` check.

### Guard

Copy `fleet-template/ci/hub_registration_guard.py` and `fleet-template/ci/hub-registration.v1.json` into the fleet `ci/` directory. The fleet layering check allows `ci/*.py`. In `.github/workflows/ci.yml`, add a job with the same checkout, fetch, and merge-base as `model-catalog`:

```bash
python3 -m pip install --quiet --user 'pyyaml>=6,<7'
python3 ci/hub_registration_guard.py --base "$base" --head "$HEAD_SHA"
```

`fleet-template/ci/no_silent_deletions.py` already watches `hub/spoke-registrations.yaml` at `hubRegistration.documents`. Copy that watched line into the fleet's `ci/no_silent_deletions.py` if the fleet copy does not have it. Dropping a slug needs `[remove:<slug>]` in the pull request text.

This workflow edit is why the migration pull request is core.

### Render-diff before merge

On the pre-move `hub/values.yaml` and on the post-move values plus `hub/spoke-registrations.yaml`:

```bash
helm template hub oci://<registry>/axle-hub --version <pinned> -f hub/values.yaml > /tmp/before.yaml
helm template hub oci://<registry>/axle-hub --version <pinned> \
  -f hub/values.yaml -f hub/spoke-registrations.yaml > /tmp/after.yaml
diff -u /tmp/before.yaml /tmp/after.yaml
```

The diff is empty for every spoke that moved, because `apply_documents(split_spoke(...))` rebuilds the same values and the chart test `charts/axle-hub/tests/test_hub_registration.sh` locks that. A spoke that stayed inline is absent from `documents` and does not change the render. Do not merge a non-empty diff.

### Pack digest for a new spoke

This is not part of the migration pull request. It is the path for the next spoke, from [pack authoring](../runbooks/pack-authoring.md) sections 5 and 6.

1. In `your-org/packs-repo`, add `tenants/<slug>/pack.yaml` with `extends: spoke-base`. That path is unlisted, so class `b`. Do not copy department skills into the tenant pack. Add departments with `composes`.
2. Merge that pull request. From a clean checkout of `main`, run the Cloud Build in pack authoring section 6 with `_PACK=tenants/<slug>` and `_IMAGE=packs/tenants/<slug>`. The build signs `pack.yaml` to `pack.sig` and prints `PACK_DIGEST`. `packs.spoke-base: 0.0.0-dev` is not a signed digest. Do not invent one, and do not put a digest in the registration file.
3. Open a fleet pull request that changes only `pack.version` and `pack.image` in `spokes/<slug>/values.yaml`. The image line is the `PACK_DIGEST` (`…/packs/tenants/<slug>@sha256:<64 hex>`). That shape is class `a` (`spoke-pack-pin` in `policies/merge-classes.yaml`). The hub agent merges it when checks are green.

### Terraform

The roster-slugs Terraform change adds `terraform/gcp/modules/roster-slugs`. `roster_file` empty keeps `tenant_slugs` in order, so a plan before anyone sets the file has no resource changes. After that change is applied once with `roster_file` still empty:

1. Set `roster_file` to the fleet `roster.yaml` path in the tfvars that are not in git.
2. Plan. `order` is now the live list for storage, identities, the edge, and tenant KMS. `retained_tenant_slugs` stays a variable.
3. If the plan destroys a live tenant GSA, a backup bucket, or a KMS key, stop. `order` does not match the previous `tenant_slugs`. Fix the roster or leave `roster_file` empty. Do not apply.
4. A later class-b edit that appends a slug to `order` plans the new GSA and backup bucket. Apply stays a human step. Do not apply from this repository change.

### Order of operations

1. Merge the hub-registration, roster-seed, and roster-slugs platform changes. Publish the two charts. Do not set `roster_file` yet.
2. Pin the charts in the fleet. Render-diff the hub with the flag still absent. It is empty.
3. Open the fleet migration pull request (files moved, merge-classes, guard). Do not set `tenantProject.generateFromSpokes` and do not delete `tenants`. Render-diff as above. A human merges it.
4. Confirm spoke Applications are Synced and the spoke AppProjects are unchanged.
5. Set `roster_file`, plan, and apply only if the plan has no destroys.
6. The next spoke uses the table in the next section plus the pack steps above.

### Rollback

Roll back the fleet pull request before rolling back Terraform, and only roll back Terraform if `roster_file` was applied.

1. Revert the fleet migration commit. That restores `hub/values.yaml`, the `tenants:` list, `generateFromSpokes: false` (or removes the key), the `extraValueFiles` line, `policies/merge-classes.yaml`, and the workflow job. `spokes/<slug>/hub-registration.yaml` and `hub/spoke-registrations.yaml` may stay. With the aggregate file not in `extraValueFiles`, and with `hubRegistration.enabled` back to false or absent, the chart ignores them.
2. Sync the hub Application and the bootstrap Application. AppProjects return to the static list. Spoke namespaces are not deleted by that sync.
3. If the chart pin moved and the old values file has no `hubRegistration` key, leave the new chart pin. The flag defaults off. Reverting values is enough.
4. If `roster_file` was set and applied, set it back to empty and restore the previous `tenant_slugs` in one plan. Apply only when that plan has no destroys. If the plan destroys a backup bucket or a KMS key, stop.

## New spoke after the migration

| Step | Repo | Paths | Class |
|---|---|---|---|
| Roster | fleet | `roster.yaml` `order` | b |
| Spoke desired state | fleet | `spokes/<slug>/**`, `spokes/<slug>/hub-registration.yaml`, and the same document at `hub/spoke-registrations.yaml` `hubRegistration.documents.<slug>` | b |
| Chart and module pins | fleet | `versions.yaml` only if a pin changes | b |
| Pack | agent-packs | `tenants/<slug>/pack.yaml`, then the Cloud Build in pack authoring section 6 | b |
| Pack pin | fleet | `spokes/<slug>/values.yaml` `pack.version` and `pack.image` only | a |
| Business MCP, custom policy set, `tenantPolicy`, `sitePublish`, secrets | fleet | `hub/values.yaml`, `policies/**`, `bootstrap/**` | core |
| GSA and buckets | terraform plan | `roster.yaml` `order` when `roster_file` is set | human apply |

## What this does not change

- `controlApi.reviewer.autoMerge` and `hubAgent.mergeWhenGreen`.
- Production site publish.
- Merge class of `hub/values.yaml`, `bootstrap/**`, `policies/**`, `terraform/**`, `charts/axle-hub/templates/control-api/**`, `governed-gateway/**`, `secrets/**`, and `.github/**`.

## Open questions

None on the shape. Casey approved the registration file, the ApplicationSet, the roster-driven Terraform list, the signed tenant pack pin, and the guard.

One check only the hub admin can make: the live `tenant_slugs` value is not in git. Before the first `roster_file` apply, compare `roster.yaml` `order` to that list. A mismatch plans destroys. The procedure above says to stop.
