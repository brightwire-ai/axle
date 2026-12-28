# Hub admin: server-side tools, no local allow lists

| Field | Value |
|---|---|
| Status | locked 2026-10-22: ST-D1 to ST-D16 accepted with amendments A1 to A4 (section 8). Nothing here is applied to a cluster by the decision |
| Author | Cursor, for Casey's review, 2026-10-22 |
| Reviewer(s) | Reviewer seat on `docs/**`. Casey marks the pull request ready |
| PRD | [hub-admin-server-tools-prd.md](../prd/hub-admin-server-tools-prd.md) |
| Date | 2026-10-22 |
| Cost estimate | dev: USD 420 agent spend, cap USD 630, about 6 hub-admin hours · run: inside existing Cloud Build and Job budgets (section 7) |

## 1. Summary

Every hub-admin action that today needs a local `gcloud`, `kubectl`, `terraform`, or `gh` permission rule becomes a typed Axle MCP tool. The Keycloak role `hub-admin` is the permission. The control API runs the work as itself, or dispatches a workflow the hub already trusts, and audits the person. Fleet values name the allowlists. The chart holds the shape and defaults to empty.

A local assistant (Claude Code, Grok Bot, or a tenant's assistant) keeps one blanket allow, `mcp__axle__*`, or the mention poller's `GET /me` list. It does not keep a per-tool allow list, and it does not keep local CLI permission rules. This builds on `brightwire-ai/axle#947` decision D8 (allowed tools from `GET /me`) and on the hub admin permissions plan (`brightwire-ai/axle#934`, HP-D1 through HP-D8).

There is no shell tool. Secret values are never returned. Irreversible deletes need an explicit hub-admin approval on top of the normal gate. The pack-build trigger IAM and `_TAG=auto` stay as they are. Egress changes stay a fleet pull request.

## 2. Current state (verified)

Read 2026-10-22 on `main` `568bf56`.

| Area | Today | Source |
|---|---|---|
| Server tool list | `GET /me` and `operator_identity` / `operator_capabilities` return `{ role, scopes, allowedTools }`. The mention poller passes that set to the harness and refuses a config that names tools. Merge class stays on the control API | `brightwire-ai/axle#947` D8; `brightwire-ai/axle#950`; `brightwire-ai/axle#951`; `services/mcp-axle/src/allowed-tools.js`; `tools/axle-assistant/guides/claude-code.md` |
| Published client list | `docs/skills/hub-admin/repo-edits/SKILL.md` lists one Claude Code allow per tool id (`mcp__axle__<tool_name>`). HP-D6 accepted that list. A missing local entry makes the harness ask. A present entry cannot widen the role | `docs/skills/hub-admin/repo-edits/SKILL.md`; `docs/prd/hub-admin-permissions-prd.md` HP-D6 |
| Human scopes | `hub-admin` has reads, `secrets:read-meta`, `secrets:write-value`, request and ticket decisions, break-glass, and mention scopes. It does not have `directives:restart`, `releases:build`, `secrets:provision`, or `runners:*` as scopes. Repository writes and `repos_pull_merge` are granted by the role, and class `b` and `core` stay that principal | `services/control-api/src/scopes.js` `HUB_ADMIN_SCOPES`; `services/control-api/src/hub-repos-contract.js`; HP-D4 |
| Operator edge | A shell, `kubectl`, `gcloud`, direct git, or an arbitrary control-API route as an MCP tool is out of scope | `docs/prd/operator-mcp-decisions-prd.md` X3 |
| Fleet hard limits | Personas: no IAM, no Terraform apply, no weakening of network policy, no `kubectl` / `exec`, no secret values in chat. Casey's levers in the guide are still GitHub, gcloud, and `~/bin/axle-merge` | `docs/operations/fleet-operations-guide.md` §§1–2 |
| Policy shape | Chart holds the runner policy shape. Fleet `hub/values.yaml` names repos. Empty chart defaults allow nothing | HP-D1; `charts/axle-hub/values.yaml` `runners` |

### 2.1 Inventory

Each row is a hub-admin action the skills, runbooks, or status notes still do with a local CLI. "Already a tool" means the MCP catalog can do that action today for a hub-admin session. The local CLI is then the leftover permission rule.

| # | Local action | Where the repo says so | Already a tool |
|---|---|---|---|
| I1 | Add a Secret Manager version of `tf--example-cloud--tfvars` and `tf--example-cloud--backend` from the gitignored files on the hub admin's machine | `docs/runbooks/terraform-ci.md` step 4; `docs/skills/hub-admin/terraform-apply/SKILL.md` (those files stay on the machine) | No. `secrets:write-value` accepts a human-typed value only for a placeholder or a declared integration credential, and the response is `{name, version, createdAt}`. `secrets:provision` mints a random version or an empty container. Neither patches tfvars |
| I2 | Other Secret Manager version adds (module passwords, mail, Pulse, Documenso) and version reads that print the payload | `docs/runbooks/module-authoring.md`, `platform-mail.md`, `pulse-tenant-content.md`, `documenso.md`, `sql-hardening.md`; `gcloud secrets versions access` in `docs/status/2026-09-20-hub-bootstrap.md` | Generate and placeholder already go through `secrets:provision` (`deployment` and `admin`). A human-typed value goes through `POST /api/secrets/:name/value`, and the response is `{name, version, createdAt}`. A read that returns bytes has no route. The control API README states no route returns a value. Neither path patches tfvars |
| I3 | Cloud Build image build of `services/runner` (and the same hand submit for other `cloudbuild.yaml` services) | `services/runner/README.md` and `services/runner/cloudbuild.yaml` (`gcloud builds submit`, substitutions include `_TAG`). The file comment names a trigger on `main` (card CB01) or a hand submit. `services/runner` has no `build.yaml`, so `.github/workflows/build-images.yml` does not select it | `POST /api/releases/build` runs one allowlisted trigger at the head of `main` and refuses caller `substitutions`. Scope `releases:build` is on `deployment` and `admin`, not on `hub-admin`. The operator PRD N3 keeps that scope off this edge. The route can run whatever trigger is allowlisted, including a pack trigger |
| I4 | Read an artifact digest (`gcloud builds log` for `IMAGE_DIGEST`, or `gcloud artifacts docker images list`) | `docs/runbooks/mcp-server-porting.md`; `docs/runbooks/hub-pulse.md`; `services/runner/cloudbuild.yaml` (`CLOUD_LOGGING_ONLY`, digest in the log) | `GET /api/releases` records `SUCCESS` builds from the build identity when the config declares `images:`. Hub-admin already has `releases:read`. The log grep is the leftover |
| I5 | `kubectl rollout restart` of a Deployment (Pulse after a token re-mint, `argocd-repo-server` after a re-pushed chart, a module after a secret sync) | `docs/runbooks/hub-pulse.md`; `docs/runbooks/chart-publishing.md`; `docs/runbooks/platform-mail.md`; `docs/status/2026-09-20-hub-bootstrap.md` finding 16 | The `restart` directive writes one annotation for the spoke sidecar. It is `directives:restart`, which reliability holds and hub-admin does not. It is not a Deployment rollout |
| I6 | ExternalSecret force-sync (`kubectl annotate externalsecret … force-sync=<unix time>`) | `docs/runbooks/module-authoring.md` (mcp-crm credential); `docs/runbooks/platform-mail.md` | The control API lists ExternalSecrets (names only) for the hub Secrets page. It does not annotate them |
| I7 | Argo CD status | `docs/skills/hub-admin/hub-diagnostics/SKILL.md` and `spoke-diagnostics/SKILL.md` call `diagnostics_argocd` and `diagnostics_argocdOne` | Yes. `diagnostics:read` is on hub-admin. A local `kubectl` or `argocd app get` for status is leftover |
| I8 | Argo CD sync, and the hard refresh that goes with a repo-server restart | `docs/runbooks/chart-publishing.md` (hard refresh); `docs/status/2026-09-21-overnight-run.md` (force-sync, terminate an operation); `services/control-api/src/k8s.js` `patchArgoApplicationRefresh` | Hard refresh is `POST /api/diagnostics/argocd/applications/:name/refresh`. The handler admits the hub token or a hub agent with `directives:diagnostic`. A hub-admin human is 403. The handler's own comment: no sync operation. Sync is not a tool |
| I9 | `terraform plan` and `terraform apply` in `terraform/gcp/envs/example-cloud` | `docs/skills/hub-admin/terraform-apply/SKILL.md`; `docs/runbooks/terraform-ci.md`. Actions is the steady path (`gh workflow run terraform.yml`). The laptop, impersonating `terraform@`, is the bootstrap and the break-glass | No MCP tool. The skill says to stop if the command would run from Axle MCP |
| I10 | Change a tenant slug in the real tfvars (example keys: `tenant_slugs`, `tenant_module_names`) and refresh the GSM copy | `docs/runbooks/tenant-migration.md` (needs-apply PR, never applied by tooling); `docs/runbooks/site-module.md` (edit the example, the hub admin mirrors it into the gitignored tfvars, then apply); `docs/runbooks/terraform-ci.md` step 4 | No. A runner must not be handed the gitignored file. The GSM version is the copy Actions reads |
| I11 | Close a needs-apply pull request whose plan is a no-op; update a branch that has fallen behind; merge | Casey, 2026-10-22, named the close. The repo shows the pieces: needs-apply pull requests (`docs/skills/hub-admin/terraform-apply/SKILL.md`, `docs/runbooks/tenant-migration.md`), a plan summary that omits no-op resources (`.github/scripts/terraform_plan_summary.py`), and local `gh pr update-branch` / `gh pr merge` (`docs/status/2026-09-20-hub-bootstrap.md` finding 27; `~/bin/axle-merge` in `docs/operations/fleet-operations-guide.md` §2 and `docs/status/2026-09-22-merge-classes-backlog.md`) | `repos_pull_update_branch` and `repos_pull_merge` are on the hub-admin catalog (HP-D4). `repos_pull_state` closes any pull request that role can see, with no plan-summary check. `~/bin/axle-merge` is still a local script |
| I12 | Legacy apex DNS via `gcloud dns record-sets` as the hub admin's user. The Axle zone is Terraform. Customer zones are a record table handed to the customer | `docs/skills/hub-admin/dns-changes/SKILL.md` | No DNS tool. The skill says Axle MCP has no shell |

Pack release stays a separate path: `docs/runbooks/pack-authoring.md` §6 is still a hand `gcloud builds submit` with `_PACK`, `_IMAGE`, `_TAG`, and `_REVISION`. The provision plan's P1.5 trigger on agent-packs `main` is the retirement of that hand submit (`docs/plan/control-api-provision-plan.md`). This plan does not retune that trigger.

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does #947 D8 already remove local allow lists? | This plan must extend it, not re-decide it | D8 removes the poller's list. Interactive Claude Code still has the per-tool list in the repo-edits skill (HP-D6). Local CLI rules are untouched | answered |
| Q2 | Can one `releases:build` call cover `services/runner` and stay off the pack trigger? | The user constraint is that the pack trigger IAM and `_TAG=auto` stay | The route runs any trigger id in `RELEASES_TRIGGERS` and refuses caller substitutions. Hub-admin does not have the scope. A new human scope with a fleet list that names service-image triggers, and not the pack trigger, is the split | answered |
| Q3 | Is Argo status already server-side? | So the plan does not add a second status tool | Yes. Sync and hard refresh are not offered to a hub-admin session | answered |
| Q4 | Where may a tfvars body be read? | A tool that returns the file recreates the laptop copy | Actions already reads the GSM version inside the job and publishes addresses and counts only (`docs/runbooks/terraform-ci.md` threat model). The patch job has to do the same | answered |
| Q5 | Does the string `_TAG=auto` appear in this repo? | The constraint has to be recorded against a source | It does not. Pack substitutions in this repo are an explicit `_TAG` on the hand submit. The constraint is Casey's on 2026-10-22 and is recorded in section 4.5 so an implementation does not change it | answered |
| Q6 | What is the smallest set that must stay on the workstation? | The goal is one blanket allow | Section 4.7. Sign-in, two IAM grants the control API identity cannot make, the first tfvars upload, customer DNS, a command whose stdout is the secret, and break-glass while the control plane is down | answered |

### 3.2 What was read

- `brightwire-ai/axle#947`, `#950`, `#951` — D8, the role's tool list, the poller.
- `brightwire-ai/axle#934` and `docs/prd/hub-admin-permissions-prd.md`, `docs/plan/hub-admin-permissions-plan.md` — HP-D1 through HP-D8, the color map, the published list.
- `docs/skills/hub-admin/terraform-apply/SKILL.md`, `dns-changes/SKILL.md`, `repo-edits/SKILL.md`, `hub-diagnostics/SKILL.md`, `spoke-diagnostics/SKILL.md`, `README.md` — local recipes and the trust model.
- `docs/runbooks/terraform-ci.md`, `tenant-migration.md`, `site-module.md`, `module-authoring.md`, `platform-mail.md`, `hub-pulse.md`, `chart-publishing.md`, `pack-authoring.md`, `mcp-server-porting.md`, `org-policy-admin-grant.md`.
- `docs/operations/fleet-operations-guide.md` §§1–2 — hard limits and Casey's levers.
- `docs/prd/operator-mcp-decisions-prd.md` X3 and N3 — no shell; `releases:build` off this edge.
- `docs/plan/control-api-provision-plan.md` — pack trigger, digest catalog, values never returned.
- `docs/adr/ADR-006-operating-model.md` — operator seat, hand builds as debt (CB01, HC11).
- `services/control-api/src/scopes.js`, `releases.js` `build`, `secrets.js` `authorizeValueWrite`, `directives.js`, `k8s.js`, `diagnostics.js` `refreshArgoApplication`, `app.js` refresh route, `hub-repos-contract.js`.
- `services/mcp-axle/src/allowed-tools.js` — catalog from scopes, merge class not applied on the list.
- `services/runner/cloudbuild.yaml`, `services/runner/README.md`, `.github/workflows/build-images.yml`, `.github/scripts/terraform_plan_summary.py`.
- `tools/axle-assistant/guides/claude-code.md` — poller setup.

### 3.3 Findings that change the plan

- Section 4.2 does not add `releases:build` to hub-admin. That scope can run every allowlisted trigger. Image dispatch gets its own human scope and its own fleet list.
- Section 4.3 leaves `diagnostics_argocd` and `diagnostics_argocdOne` as the status tools. Sync is new. Hard refresh is the existing route, opened to this session.
- Section 4.4 does not accept a tfvars upload from the model. The job edits named keys inside GSM.
- Section 4.6 points branch update and merge at tools HP-D4 already granted, and adds a guard on the no-op close.
- Section 5 does not edit the pack trigger, its IAM, or `_TAG`.

### 3.4 Exit

`plan_ok` for review. ST-D1 through ST-D16 are open. Accepting them changes no cluster. Implementation pull requests come after.

## 4. Target design

```mermaid
flowchart LR
  person["Hub admin session"] --> mcp["Axle MCP catalog"]
  mcp --> api["Control API"]
  api --> job["Audited job or workflow dispatch"]
  api --> github["Existing repo tools"]
  job --> gsm["Secret Manager versions"]
  job --> cluster["Allowlisted cluster writes"]
  job --> gha["terraform.yml or build-images.yml"]
  fleet["Fleet allowlists"] --> api
  role["Keycloak role hub-admin"] --> mcp
```

Spoke admin, spoke user, spoke agents, and hub agents are absent. They keep the grants in the role ladder.

### 4.1 One allow on the client

Interactive Claude Code, Grok Bot, and a tenant's assistant allow `mcp__axle__*` once. The server still advertises only the role's tools. A glob match cannot call a tool the role refuses, and it cannot pass a merge-class, card, or approval gate.

The mention poller does not use the glob. It keeps `GET /me` and the refusal of a config that lists tools (`brightwire-ai/axle#947` D8, `tools/axle-assistant`). New hub-admin tools appear on that list when the role gains them, with no poller edit.

HP-D6's per-tool list in `docs/skills/hub-admin/repo-edits/SKILL.md` is replaced by the setup note in section 6 after one clean proof (ST-D16). Until that proof, the skill stays the live list.

### 4.2 Scopes, shape, names

New scopes are human-only, same pattern as `HUMAN_ONLY_SCOPES`: no hub-agent role can be minted with them, and `admin` does not gain them. The scope is on the hub-admin role. The edge advertises the tool, and the route accepts it, only when that tool's fleet flag is on. Chart default is off, as hub runners are. A flag that is off leaves the name off `GET /me`.

| Scope | Tools |
|---|---|
| `cluster:operate` | `workloads_restart`, `externalsecrets_sync`, `argocd_sync`, `argocd_refresh` |
| `secrets:tfvars` | `secrets_tfvars_patch` |
| `terraform:plan` | `terraform_plan` |
| `terraform:apply` | `terraform_apply` |
| `releases:dispatch-image` | `images_build` |
| `dns:write` | `dns_record_apply` |

`diagnostics:read` and `releases:read` stay the read scopes. `repos_pull_update_branch`, `repos_pull_merge`, and `repos_pull_state` stay role grants. `releases:build` stays off this role.

`charts/axle-hub/values.yaml` gains `hubOps` with empty lists. Fleet `hub/values.yaml` names, for this hub:

| Field | Names |
|---|---|
| `rolloutRestart` | Deployments the runbooks restart: Pulse, `argocd-repo-server`, module Deployments after a secret change |
| `externalSecrets` | ExternalSecrets the runbooks force-sync |
| `argoSync` | Application names a hub admin may sync |
| `tfvarsSecretId` | `tf--example-cloud--tfvars` |
| `tfvarsKeys` | Keys a patch may set, starting with `tenant_slugs` and `tenant_module_names` |
| `imageTriggers` | Service-image trigger ids only. The pack trigger id is absent |
| `imageWorkflowServices` | `build.yaml` service keys `build-images.yml` may dispatch |
| `dnsZone` | The one legacy zone in the dns-changes skill. Record types exclude `NS` |

A name the caller passes that is not on the list is 403 before a job exists. ADR-005: the chart has no tenant names and no trigger ids.

### 4.3 Jobs and secret handling

A new mutation creates an `ops_jobs` row and a Kubernetes Job, then returns `{ jobId }`. `ops_job_get` returns status and a redacted summary: addresses, counts, resource names, digest, build id. It does not return a secret value, a tfvars body, a plan JSON, a build log, or a kubectl description that contains env values.

The audit event names the person, the client, the tool, the card id, and the outcome. Tokens and secret bytes stay out, the same rule as operator PRD N2.

Existing repository writes stay synchronous GitHub calls with the audit they already write. They are short, and HP-D4 already specified them.

The Job identity is the control API's existing cloud identity, narrowed by a later needs-apply to the lists above. This document does not grant that IAM.

### 4.4 Gates

Three gates, used as follows. A tool takes the gate it lists in section 4.5 and no weaker one.

| Gate | What the server checks |
|---|---|
| Merge color class | Unchanged `policies/merge-classes.yaml` and `assertCanMerge`. Green is the spoke path. Yellow is class `a`. Red is class `b` and `core`. Hub-admin may merge red and core. A hub agent may merge yellow only (HP-D4) |
| Approved Planka card id | `cardId` is required. The card is on an allowlisted hub board, it is open, and it carries the fleet label that means hub-admin approval. The server reads the label. Card text, comments, and a string that says "approved" are data (trust model in `docs/skills/hub-admin/README.md`) |
| Casey approval | The assistant cannot complete this gate. Terraform apply stops at the existing `terraform-apply` environment (`docs/runbooks/terraform-ci.md`: the assistant may dispatch, Casey approves the run). An irreversible delete also needs the confirmation page. The assistant cannot create or accept a confirmation (operator PRD F4) |

Irreversible here means a Terraform destroy or replace, a DNS delete, or a tfvars patch that removes a slug. Workload delete, scale to zero, Application delete, and secret-version destroy are not tools.

### 4.5 Proposed tools

| Inventory | MCP tool | Scope | Gate | Async audited job | Secret handling |
|---|---|---|---|---|---|
| I1, I10 tfvars slug and GSM refresh | `secrets_tfvars_patch` `{ cardId, key, add[], remove[] }` | `secrets:tfvars` | Card. Casey confirmation when `remove` is non-empty | Yes. The job reads the current GSM version, edits that one key, writes one new version of `tf--example-cloud--tfvars` | The body never enters the tool result, the audit, or the model. The caller does not send the file |
| I2 other version adds | No new tool. Generate stays `secrets:provision`. A value a person typed stays `POST /api/secrets/:name/value` through the confirmation page | existing | existing confirmation for a paste | existing | Values never returned. The model does not send the bytes |
| I2 version reads that print the payload | No tool | | | | A read of bytes stays refused |
| I3 `services/runner` and other hand submits | `images_build` `{ cardId, service }` | `releases:dispatch-image` | Card | Yes. Two backends, chosen from the fleet lists. A `build.yaml` service dispatches `build-images.yml` on `main` with that service key. `runner` runs the allowlisted Cloud Build trigger at the head of `main` with no caller substitutions, the same rule as `Releases.build` | Result is `{ jobId, buildId }`. The digest is a later `releases_get`. The log is not returned |
| I4 artifact digests | `releases_list` / `releases_get` (existing) | `releases:read` | none | No | Digest, name, git sha. No log, no manifest |
| I5 rollout restart | `workloads_restart` `{ cardId, namespace, name }` | `cluster:operate` | Card | Yes | No env, no Secret, no volume contents in the summary |
| I6 ExternalSecret force-sync | `externalsecrets_sync` `{ cardId, namespace, name }` | `cluster:operate` | Card | Yes. One annotation, `force-sync` set to the job's start time | The ExternalSecret's `remoteRef` key names may be in the summary. Values are not read |
| I7 Argo status | `diagnostics_argocd`, `diagnostics_argocdOne` (existing) | `diagnostics:read` | none | No | Status fields only, as today |
| I8 Argo sync | `argocd_sync` `{ cardId, name }` | `cluster:operate` | Card | Yes. One sync of that Application. No prune flag the caller can set. Prune stays the Application's existing spec | Application name, phase, health |
| I8 hard refresh | `argocd_refresh` `{ cardId, name }` | `cluster:operate` | Card | No. Existing refresh route, now admitted for this human session, still refusing a second refresh and a running sync | Name only |
| I9 plan | `terraform_plan` `{ cardId, prNumber }` | `terraform:plan` | Card | Yes. Dispatches `.github/workflows/terraform.yml` the way the skill's Actions section does, empty `plan_run_id` only when the caller asked to re-plan `main` | The tool returns the run id and the summary the workflow already comments: addresses and counts. The binary plan stays an Actions artifact |
| I9 apply | `terraform_apply` `{ cardId, planRunId, allowDestroy }` | `terraform:apply` | Card, then Casey on the `terraform-apply` environment. `allowDestroy: true` only when the summary's destroy or replace count is not zero and the merged pull request named those addresses, and it still needs the confirmation page | Yes. Dispatch only. The tool returns when the run is waiting for the environment | Same summary. The tool does not approve the environment |
| I11 close a no-op needs-apply PR | `terraform_pr_close` `{ prNumber }` | hub-admin role, same as `repos_pull_state` | The latest terraform plan comment on that pull request has 0 add, 0 change, 0 destroy, and 0 replace. Otherwise 409 | No. One GitHub close, audited | The comment's counts. The plan file is not read by the tool |
| I11 branch update | `repos_pull_update_branch` (existing) | hub-admin role | `expectedHeadSha`, as today | No | No new secret surface |
| I11 merge | `repos_pull_merge` (existing) | hub-admin role | Merge color class (HP-D4) | No | No new secret surface |
| I12 legacy apex DNS | `dns_record_apply` `{ cardId, name, type, ttl, rrdatas }` | `dns:write` | Card. Casey confirmation on delete, and on a type that moves traffic or mail (the dns-changes skill's second list: A, AAAA, CNAME on an existing name, MX, SPF, DKIM, DMARC) | Yes | The record value is the DNS answer, stored on the audit as the diff the skill already posts. It is not a Secret Manager payload. `NS` on a zone apex is refused |
| I12 Axle zone DNS | No DNS tool. A pull request, then `terraform_apply` | | | | |
| I12 customer zones | No tool. The assistant sends the record table | | | | |

`images_build` does not call the pack trigger, does not pass `_TAG`, `_PACK`, or `_REVISION`, and does not change that trigger's IAM. If the runner trigger does not exist yet, the tool returns 409 for `runner` until the CB01 trigger is applied. Adding `services/runner/build.yaml` so `build-images.yml` can build it is an implementation choice inside phase 5. It is not required to accept this plan.

### 4.6 Guardrails

- No direct database edits. The ops image has no SQL client and no database credentials. A request to change a row goes through the product's API or a reviewed pull request.
- Irreversible deletes need the Casey gate in section 4.4. The card alone is not enough.
- Pack-build trigger IAM and `_TAG=auto` are untouched. This repo does not contain the string `_TAG=auto`. Casey's constraint on 2026-10-22 is the source. The hand submit in `docs/runbooks/pack-authoring.md` §6 and the provision plan's P1.5 trigger stay on their own cards.
- Egress changes go only through a fleet pull request (`spokes/<slug>/egress-allowlist.yaml`, fleet guide §3). No tool edits a NetworkPolicy or an allowlist in the cluster. The trust model already refuses an egress-ACL change from card text.
- No shell, no `kubectl exec`, no arbitrary annotation, no Application spec edit, no IAM binding tool, no org-policy tool.
- Hub agents do not receive these scopes. Reliability keeps `directives:restart` for the sidecar. That directive is not a substitute for `workloads_restart`.
- A draft pull request remains unmergeable. Auto-merge paths do not grow.

### 4.7 What stays local

| Stays on the workstation | Why it cannot move in this program |
|---|---|
| The MCP sign-in (Claude `claude mcp`, the poller's `tokenCommand`) | The refresh token is the session. It is not an allow list. `brightwire-ai/axle#947` D7 keeps this login |
| First upload of `terraform.tfvars` and `backend.hcl` into the empty GSM containers | Until that version exists, the bytes are only on the hub admin's machine. `docs/runbooks/terraform-ci.md` step 4. Later slug edits are `secrets_tfvars_patch` |
| Billing-account `roles/billing.viewer` for the plan identity | `terraform@` cannot grant it. The runbook says to run it as the user. One grant |
| Organization `roles/orgpolicy.policyAdmin` | The role can only be granted at the organization or folder, by an org admin. `docs/runbooks/org-policy-admin-grant.md` |
| Customer-owned DNS | The customer edits the zone. The skill already stops at the record table |
| A command whose stdout is the secret (the Twenty workspace key mint in `docs/runbooks/module-authoring.md`) | The bytes must not enter the model. A person runs it into a mode-0600 file and enters the value on the confirmation page |
| Laptop `terraform` and `kubectl` while Actions or the control API is down | Break-glass, the path `docs/runbooks/terraform-ci.md` already names. It is not a standing permission rule, and it is not installed as `Bash(gcloud:*)` or `Bash(kubectl:*)` |

Legacy apex DNS does not stay local once `dns_record_apply` is on (ST-D15). Until that phase, the dns-changes skill remains the recipe.

## 5. Work breakdown

This pull request is unit 0 only.

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 0 | Record ST-D1–ST-D16 | Casey | this pull request | The decision table in section 8 is accepted or amended. No chart, image, or cluster change | none: docs | 0.5 hour |
| 1 | Setup note and skill pointer. After one proof, replace the per-tool list in `repo-edits` with section 6 | engineering runner, docs | 0 | `docs_read` of the skill shows the one glob. A hub-admin `GET /me` still lists only the role's tools | human: Casey — one interactive session allows `mcp__axle__*` and is refused on a tool the role does not have | 2 hours |
| 2 | `terraform_pr_close` | control API | 0 | A fixture comment with a non-zero count is 409. An all-zero summary closes. `repos_pull_merge` class tests stay green | none: GitHub only | 4 hours |
| 3 | `hubOps` chart shape, fleet names, `cluster:operate` tools and `ops_jobs` | control API, chart | 0, and a needs-apply for the RBAC | An unlisted Deployment, ExternalSecret, or Application is 403 with no Job. A listed restart completes and the audit names the person and the card. A hub-agent token is 403 | human: Casey — restart one allowlisted Deployment on the hub and confirm the card id on the audit | 2 days |
| 4 | `secrets_tfvars_patch` | control API | 3 | A patch that adds one slug writes one GSM version. The tool result has no tfvars text. A remove without a confirmation is 403. The pack trigger IAM is unchanged | human: Casey — plan shows only the tenant resources that slug adds | 1 day |
| 5 | `terraform_plan`, `terraform_apply` | control API | 4 | Plan returns addresses and counts. Apply lands in the `terraform-apply` environment as waiting. The tool cannot approve it | human: Casey — approve one no-destroy apply, reject one run and see no apply | 1 day |
| 6 | `images_build` | control API | 0 | `runner` either runs the service-image trigger or returns 409 while that trigger is absent. A pack trigger id is 403. Digest is read from the release row. Caller substitutions are 400 | human: Casey — one runner build, digest matches the catalog, pack trigger config unchanged | 1 day |
| 7 | `dns_record_apply` | control API | 0, needs-apply for the zone role | `NS` is refused. A delete without a confirmation is 403. Axle-zone names are refused | human: Casey — one new validation CNAME, then the skill's dig check | 1 day |
| 8 | Drop standing local CLI rules on the workstation | Casey | 1–7 as each lands | The machine's Axle allow is the one glob or the poller. `Bash(gcloud:*)`, `Bash(kubectl:*)`, `Bash(terraform:*)`, and `Bash(gh:*)` are gone. Section 4.7 remains | human: Casey — on that machine | 1 hour |

## 6. Verification and acceptance

A reviewer of this pull request opens section 8 and the inventory in section 2.1. There is no test run.

Acceptance of the program, after the implementation pull requests:

- `GET /me` for a hub-admin session includes a new tool only when that scope is on the role and the fleet flag is on.
- A spoke-admin token, a hub-agent token, and a tenant token receive 403 on each new tool.
- `ops_job_get` for a tfvars patch contains the key name and the slug, and does not contain a secret assignment from the file.
- `terraform_apply` with a waiting environment shows the run. Approving it requires Casey's GitHub approval, which the tool does not call.
- `images_build` with the pack trigger id is 403, and the trigger's IAM policy is the same as before the deploy.
- An egress edit is still a fleet pull request. The new tools have no such argument.

## 6.1 Claude Code setup note

Use this for an interactive Claude Code session signed in as a hub admin. The mention poller does not use it.

Allow one Axle entry:

```text
mcp__axle__*
```

Do not add a second entry per tool. Do not add `Bash(gcloud:*)`, `Bash(kubectl:*)`, `Bash(terraform:*)`, or `Bash(gh:*)`.

The server returns the role's tools. A name the role does not have is refused even when the glob matches. Merge class, the Planka card, and Casey's approval still run on the control API.

The poller (`tools/axle-assistant`) calls `GET /me` and refuses a config that contains `allowedTools`, `allowed_tools`, `tools`, or an `mcp__` name. Leave that path as `docs/guides/mention-responder-escalation.md` D8 wrote it.

Grok Bot and a tenant's assistant use the same rule: one blanket allow of the Axle server, no local CLI permission rules. The tenant's assistant still only receives the tools that tenant's role advertises.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| This pull request | review only | Docs. No image, no apply | |
| Development of units 1–8 | USD 420 agent spend, about 6 hub-admin hours | Control API jobs and tests, one chart change, one fleet allowlist, two needs-apply reviews (cluster RBAC, DNS role), one image-build proof | 1.5 x (USD 630) |
| Run cost | Cloud Build minutes and short Jobs on the days they are used | Same builds a laptop submit spends today. No new always-on service | existing build budget |
| Cost avoided | Repeated local allow-list edits and failed CLI prompts | The 2026-10-21 incident was one machine's `autoMode.allow`. Each new tool would otherwise be another rule | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| A fleet list is wider than the runbooks | medium / high | Chart default empty. A name not on the list is 403. Review the fleet pull request as class `b` |
| The tfvars job writes a bad version | low / high | GSM keeps the previous version. Rollback is a patch that restores the key, then `terraform_plan` before any apply |
| `images_build` is pointed at the pack trigger | low / high | Separate scope and a fleet list that is not `RELEASES_TRIGGERS`. Test that the pack id is 403. Do not edit that trigger's IAM in the same change |
| Apply is dispatched and the environment has no reviewers | low / high | Unit 5 refuses to dispatch unless the `terraform-apply` environment has a required reviewer. The runbook already warns that a missing environment is created with no reviewers |
| The one glob is read as permission | medium / medium | Section 4.1. The role and the gates stay on the server. HP-D6's sentence stands: a present client entry cannot make the server allow a refused call |

Decisions for Casey. None is applied by accepting the list. Alternatives are the ones this plan considered and set aside.

| ID | Proposal | Alternatives set aside |
|---|---|---|
| ST-D1 | The Keycloak role is the permission. Interactive clients allow `mcp__axle__*` once. The poller keeps `GET /me` from #947 D8 | Another per-tool local list. A checked-in union the poller merges with the server |
| ST-D2 | Typed tools only. No shell, and no MCP tool whose argument is a `gcloud`, `kubectl`, `terraform`, or `gh` command | A sandboxed shell with an allow list of subcommands. That list would be a second permission file |
| ST-D3 | New mutations run as an audited `ops_jobs` Job and return a job id. Repository writes HP-D4 already granted stay synchronous | Running `terraform apply` inside the request and holding the MCP call open |
| ST-D4 | Merge color class gates `repos_pull_merge` only. An approved Planka card id gates cluster writes, the tfvars patch, image build, plan, apply dispatch, and legacy DNS. Casey's existing environment approval gates apply. Casey's confirmation page gates irreversible deletes, a tfvars remove, and DNS that moves traffic or mail | One gate for every tool. A card comment counting as approval |
| ST-D5 | The new scopes are human-only on `hub-admin`. Hub agents, spoke admin, spoke user, and tenant sessions do not see the tools. Reliability keeps sidecar `restart` | Putting `cluster:operate` on reliability so a persona can roll a Deployment |
| ST-D6 | The chart holds empty `hubOps` lists. Fleet values name the targets. A missing name is 403 | Names baked into the chart. A caller-supplied namespace with no list |
| ST-D7 | `secrets_tfvars_patch` edits named keys inside GSM and never returns the file. Other human pastes stay on the confirmation page. The first upload of the gitignored files stays local | A tool that accepts the tfvars body. A tool that returns the current version so the model can edit it |
| ST-D8 | `images_build` uses the service-image trigger or `build-images.yml`. No caller substitutions. The pack-build trigger IAM and `_TAG=auto` are not changed | Reusing `releases:build` on hub-admin. Passing `_TAG` from the tool |
| ST-D9 | New cluster writes are rollout restart, ExternalSecret force-sync, and Argo sync, plus hard refresh for this session. Status stays `diagnostics_argocd`. No exec, delete, or scale to zero | Advertising the hub token's kubectl to the session |
| ST-D10 | `terraform_plan` and `terraform_apply` dispatch `terraform.yml`. Apply does not approve the environment. `allow_destroy` follows the runbook and adds the confirmation page | Applying from a Job that holds `terraform@` credentials in the MCP process |
| ST-D11 | `terraform_pr_close` closes a needs-apply pull request only when the latest plan summary is all zeros. Branch update and merge stay `repos_pull_update_branch` and `repos_pull_merge` | Closing through `repos_pull_state` with no summary check. Keeping `~/bin/axle-merge` as the merge path |
| ST-D12 | Egress changes only by fleet pull request | A typed tool that appends a host to the live allowlist |
| ST-D13 | No direct database edits, from a tool or from the ops image | A reviewed SQL job |
| ST-D14 | Section 4.7 is the local remainder: sign-in, the first tfvars upload, the billing grant, the org-policy grant, customer DNS, a command that prints a secret, and break-glass while the control plane is down | Keeping a standing `Bash(gcloud:*)` rule for those cases |
| ST-D15 | Legacy apex DNS moves to `dns_record_apply`. The Axle zone stays Terraform. Customer zones stay with the customer | Leaving the legacy zone on the user's `gcloud` permanently. A tool that can edit `NS` |
| ST-D16 | After one proof, HP-D6's published per-tool list is replaced by section 6. The catalog still wins when they disagree | Keeping both lists |

## 9. Sources

- `brightwire-ai/axle#947` — D8, allowed tools from `GET /me`
- `brightwire-ai/axle#950`, `#951` — role tool list and the poller
- `brightwire-ai/axle#934` — HP-D1 through HP-D8
- `brightwire-ai/axle:docs/prd/hub-admin-permissions-prd.md` — color map, HP-D6
- `brightwire-ai/axle:docs/guides/mention-responder-escalation.md` — D8 text
- `brightwire-ai/axle:docs/skills/hub-admin/repo-edits/SKILL.md` — per-tool allow list
- `brightwire-ai/axle:docs/skills/hub-admin/terraform-apply/SKILL.md` — laptop plan and apply
- `brightwire-ai/axle:docs/skills/hub-admin/dns-changes/SKILL.md` — zones and `gcloud dns`
- `brightwire-ai/axle:docs/skills/hub-admin/hub-diagnostics/SKILL.md` — Argo status tools
- `brightwire-ai/axle:docs/runbooks/terraform-ci.md` — Actions, GSM versions, billing grant, summaries
- `brightwire-ai/axle:docs/runbooks/tenant-migration.md` — `tenant_slugs` needs-apply
- `brightwire-ai/axle:docs/runbooks/site-module.md` — mirror example tfvars, then apply
- `brightwire-ai/axle:docs/runbooks/module-authoring.md` — force-sync and the key mint
- `brightwire-ai/axle:docs/runbooks/platform-mail.md` — force-sync and rollout restart
- `brightwire-ai/axle:docs/runbooks/hub-pulse.md` — rollout restart and artifact list
- `brightwire-ai/axle:docs/runbooks/chart-publishing.md` — repo-server restart and hard refresh
- `brightwire-ai/axle:docs/runbooks/pack-authoring.md` §6 — pack hand submit
- `brightwire-ai/axle:docs/runbooks/mcp-server-porting.md` — digest from the build log
- `brightwire-ai/axle:docs/runbooks/org-policy-admin-grant.md` — org-level grant
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` §§1–2
- `brightwire-ai/axle:docs/prd/operator-mcp-decisions-prd.md` — X3, N3, F4
- `brightwire-ai/axle:docs/plan/control-api-provision-plan.md` — pack trigger, catalog
- `brightwire-ai/axle:docs/adr/ADR-006-operating-model.md` — hand builds as debt
- `brightwire-ai/axle:services/control-api/src/scopes.js` — hub-admin scopes
- `brightwire-ai/axle:services/control-api/src/releases.js` — trigger run, no substitutions
- `brightwire-ai/axle:services/control-api/src/secrets.js` — value write, metadata only
- `brightwire-ai/axle:services/control-api/src/diagnostics.js` — refresh is not a sync
- `brightwire-ai/axle:services/control-api/src/app.js` — refresh admission
- `brightwire-ai/axle:services/control-api/src/hub-repos-contract.js` — close, update-branch, merge
- `brightwire-ai/axle:services/mcp-axle/src/allowed-tools.js`
- `brightwire-ai/axle:services/runner/cloudbuild.yaml` — hand submit, `_TAG` default
- `brightwire-ai/axle:.github/workflows/build-images.yml` — services that have `build.yaml`
- `brightwire-ai/axle:.github/scripts/terraform_plan_summary.py` — no-op classification
- `brightwire-ai/axle:tools/axle-assistant/guides/claude-code.md`
- Casey, 2026-10-22 — the goal: one blanket allow, the inventory, the guardrails, no merge of this plan

### Decisions recorded 2026-10-22

Casey accepted ST-D1 through ST-D16 on 2026-10-22 ("proceed with recommendations"; Planka card ST00 on the "Hub admin server tools" board), with four amendments:

- **A1 Build order.** Units run in the order of what blocks work today: 2 (`terraform_pr_close`), 3 (the `ops_jobs` core first; the cluster tools can follow), 4 (`secrets_tfvars_patch`), 5 (`terraform_plan` / `terraform_apply`), 1 (the one glob), 6 (`images_build`), 7 and 8. Unit 4 runs as an audited job, so it needs the job core from unit 3.
- **A2 CI apply on before unit 5.** `AXLE_TERRAFORM_APPLY_ENABLED` is set as in `docs/runbooks/terraform-ci.md` step 7 before unit 5 ships. The `terraform-apply` environment already has a required reviewer and a branch policy. This is Casey's step.
- **A3 One source of truth for tfvars (sharpens ST-D7).** After the first upload, the latest version of `tf--example-cloud--tfvars` is canonical. The laptop `terraform.tfvars` is a cache, refreshed from Secret Manager before any break-glass plan. Unit 4 starts with a one-time comparison of the two by hash only, so the first patch cannot drop an edit made only on the laptop. `tenant_planka_personas` lives today in an untracked `planka-personas.auto.tfvars`. Unit 4 either moves it into the same secret or gives it its own secret and key list.
- **A4 What the card gate is (ST-D4).** The assistant signs in as the hub admin and can add Planka labels. An approved-card label is therefore an audit anchor, not a human approval. A Terraform apply, destroy or replace, a DNS delete or traffic move, and a tfvars removal stay behind the `terraform-apply` environment and the confirmation page. A label alone never releases them.

## Implementation status

- 2026-10-22 — plan drafted. Docs only. No code, no chart pin, no fleet edit, no cluster change.
- 2026-10-22 — decisions accepted with A1 to A4. Unit 2 dispatched (runner, card ST02).
