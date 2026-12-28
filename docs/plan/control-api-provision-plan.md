# Control API provision upgrade: secrets and releases

| Field | Value |
|---|---|
| Status | draft (revised after P0; decisions D1/D2 recorded 2026-09-23) |
| Author | Carlos — Hub Admin (`main`); revised 2026-09-23 by the coordinator seat after review against the code |
| Reviewer(s) | Gabriela — Governance (routine `docs/**`); Casey marks ready and merges |
| PRD | none: single program plan (may split a short PRD later if Casey wants product-facing wording) |
| Date | 2026-09-23 |
| Cost estimate | dev: ~300–800 USD LLM + ~20–30 runner hours + ~6–10 Casey hours · run: ~0–10 USD/month (section 7) |

## 1. Summary

Hub operations are blocked on human Secret Manager mint/copy and on manual Cloud Build / pack digest paste into fleet pins. The fix is **not** giving OpenClaw personas GCP data-plane roles. It is extending the **Control API** so hub agents can (1) request allowlisted secret **provision** without ever reading values, and (2) discover **release digests** (packs and service images) that Cloud Build produced and **adopt** them through the existing request → fleet PR path. Release ingest is a **Pub/Sub pull subscription** on the project's Cloud Build topic, so every build (triggered or manually submitted) is recorded with Google-authenticated provenance and no webhook secret exists. Adoption reuses the request machinery (PR, poller, audit, chat) and lands on the canary spoke as a depth-0, class A pin bump under `policies/merge-classes.yaml`, so the whole canary loop runs without a human once the merge-classes cards land. Builds and secret bytes stay on `control-api@`, `cloud-build@`, ESO and MCP GSAs; agents remain judgment + GitOps. This plan covers API shape, IAM gaps, request kinds, phases, verification and explicit non-goals.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Hub agent levers | Control API scoped tokens, runners (PRs), no shell, no SM on persona path | `brightwire-ai/axle:docs/prd/axle-platform-prd.md` §9.2; ADR-006 (3) |
| Control API already writes SM | Hub-agent and tenant **tokens** minted to SM templates; `return: true` one-shot plaintext only when asked; audit without plaintext; `SECRET_NAME_RE` admits `platform--`/`tenant--` only | `brightwire-ai/axle:services/control-api/src/tokens.js`; `src/gcp.js` (REST `secretExists`/`createSecret`/`addSecretVersion`) |
| control-api GSA secrets IAM | Custom role create/list (project-level, **cannot be conditioned**); **conditional** `secretmanager.admin` on `tenant--*` **or** `platform--*` only | `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf` (`control_api_secret_creator`, `control_api_secret_admin`) |
| Narrow-write IAM precedent | Tenant GSA holds conditioned `secretVersionAdder` + `secretmanager.viewer` on `int--planka--<slug>--` (Planka persona keys); no admin, no accessor | same file (`tenant_planka_key_writer`, `tenant_planka_key_viewer`) |
| Integration secret naming | `int--<server>--<slug>--<KEY>`; MCP GSA accessor on `int--<server>--*`; the `mcp` SA *description* still says `tenant--*--int--` (stale) | same file (`mcp_secrets`); PRD §15 |
| Provider keys | `admin--*_API_KEY`: accessor is the LLM proxy only; seeded and rotated by Casey by hand | same file (`llm_proxy_secrets`); `your-org/fleet-repo:docs/migration/casey-actions.md` item 23 |
| hub-gateway GSA | Accessor only `platform--hub--*`; not a provision identity | same file (`hub_gateway_secrets`) |
| Forbidden project roles | No `secretmanager.admin` project-wide on workloads; plan-time `check` blocks | same file; ADR-001 |
| Delegation | `agentApprovable`: budget, persona, module-optin; `policies/**` is a **core** merge class in fleet | `your-org/fleet-repo:policies/delegation.yaml`; `policies/merge-classes.yaml` |
| Request kinds today | `persona, integration, channel, budget, module-optin, policy, skill-promotion, support, site-publish`; `integration` and `channel` have **no application path** (501 "apply by hand"); fleet kinds open `request/<slug>/<id>` PRs via `planFleetChange` + `setNestedScalar`; a 60 s poller flips `applied` on merge | `brightwire-ai/axle:services/control-api/src/requests.js`; `src/fleet.js`; `services/control-api/README.md` requests |
| Merge classes | `spokes/tenant-a/**` and `spokes/canary/**` are class **A**; customer `spokes/**`, `versions.yaml`, `hub/**` class **B**; `bootstrap/**`, `policies/**`, `terraform/**` **core**. Depth-0 pattern `fleet-pin-bump`: `spokes/*/values.yaml`, `hub/values.yaml`, `versions.yaml` with hunks matching `^[+-]\s*(chartVersion\|version\|image\|digest\|tag):\s*\S+\s*$`. Control API side (`mergeclasses.js`, MC20; depth 0, MC30) **not yet in the source tree**; interim sweep `tools/pr-sweep.sh` | `your-org/fleet-repo:policies/merge-classes.yaml`; `brightwire-ai/axle:docs/plan/merge-classes-plan.md` |
| Core paths in axle | `services/control-api/src/{auth,scopes,tokens}.js`, `charts/axle-hub/templates/control-api/**`, `terraform/**` need a human decision whatever the reviewer says | `policies/merge-classes.yaml`; ADR-006 (2) Stage 3 |
| Control API exposure | Hub chart renders no Ingress/HTTPRoute for control-api; existing hooks (LiteLLM budget, Planka) are in-cluster callers with shared secrets; GitHub PR state is **polled**, not pushed | `brightwire-ai/axle:charts/axle-hub/templates/control-api/*`; `src/hooks.js`; `src/hooks/planka.js`; README requests |
| Pack release | Manual `gcloud builds submit` on agent-packs (from a `git archive main` checkout) as `cloud-build@`; step pushes and prints `PACK_DIGEST`; cosign-signs with `-a commit=${_REVISION} -a pack=${_PACK} -a version=${_TAG}`; **no `images:` block**, so the build result carries no digest; human pastes; fleet pin PR | `your-org/packs-repo:cloudbuild.yaml`; `brightwire-ai/axle:docs/runbooks/pack-authoring.md` §6–7; casey-actions item 27 |
| Pack CI on GitHub | agent-packs `ci.yml` builds the image **unsigned and does not push**; no Cloud Build trigger exists; the GitHub → WIF → `cloud-build@` block in Terraform is disabled (`TODO(wif)`) | `your-org/packs-repo:.github/workflows/ci.yml`; identities `main.tf` |
| Service image release | `services/*/cloudbuild.yaml` same shape (push step, `IMAGE_DIGEST`, cosign); fleet values hold `@sha256` digests | `brightwire-ai/axle:services/control-api/cloudbuild.yaml`; `your-org/fleet-repo:hub/values.yaml` |
| Chart release | `make push-dev` from the coordinator's workstation → `0.0.0-dev.<ts>`; a pin moves **four files** together, two under `bootstrap/**` (core); no Cloud Build involvement | `brightwire-ai/axle:docs/runbooks/chart-publishing.md`; `policies/merge-classes.yaml` |
| Canary artefact | `roster.yaml` `canary: tenant-a`, `soakMinutes: 60`; the canary soaks the recomposed **tenant pack** `tenants/tenant-a`, never `spoke-base` directly | `your-org/fleet-repo:roster.yaml`; ADR-007 (1), (5) |
| MCP catalog + admitted tenants | `hub/values.yaml` `mcp.servers.<name>.{image,gsaEmail,tenants}`; comments name the `int--<server>--<slug>--KEY` each server needs | `your-org/fleet-repo:hub/values.yaml` |
| Runner path policy on axle | Hub-agent may `write` under `docs/plan\|prd\|status/**` and `services/control-api/{src,test}/**` (draft + requireSources) | `your-org/fleet-repo:hub/values.yaml` `runners.repoPolicies` |
| Config conventions | Allowlists arrive as env JSON rendered from hub values (`RUNNER_REPO_POLICIES`, `PLANKA_WEBHOOK_SECRETS`, `REVIEW_AUTO_MERGE`); fleet policy files are read from fleet `main` through the GitHub App and cached 60 s (`FLEET_DELEGATION_PATH`) | `brightwire-ai/axle:services/control-api/src/config.js`; README configuration |
| Legacy agent SM skill | `hub-secret-manager` triaged **DROP** | `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` |
| Digest API today | `GET /api/digest` = merged-PR practice digest, **not** artifact digests | README "Digest and docs" |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | May hub-agents hold SM accessor/adder? | Wrong fix for toil | **No.** PRD 9.2 secrets none; ADR-006 (3) | answered |
| Q2 | Who already can create SM secrets in code? | Reuse identity | **control-api@** (`gcp.js`); creation is project-level and unconditioned, so the **code allowlist is the only control on creation** | answered |
| Q3 | Can control-api add versions on `int--*` today? | Integration mint | **No** (condition is tenant-- \| platform--). Needs conditioned `secretVersionAdder` + `viewer` on `int--`, the Planka-writer shape; **not** admin | answered |
| Q4 | How do packs get digests today? | Release API input | Manual Cloud Build; `PACK_DIGEST` stdout; no `images:`; human pastes; pin by fleet PR canary-first | answered |
| Q5 | Existing hook pattern for ingest? | Releases ingest | Shared-secret hooks from in-cluster callers only; the Control API has no ingress, GitHub is polled. A push webhook from Cloud Build or GitHub would not reach it | answered |
| Q6 | Does “use secret” mean agent reads value? | Product language | **No.** Use = MCP/module tools after ESO mount | answered |
| Q7 | Overlap with token mint? | Avoid two designs | Generalize the token-mint “write SM, return metadata, audit” pattern | answered |
| Q8 | Is there already a request kind for integrations? | Avoid a parallel kind | **Yes**: `integration` (and `channel`) exist with no apply path; ADR-006 (4) routes them to a human approver | answered |
| Q9 | Who merges a canary pack pin? | Q-H2 | Decided in `policies/merge-classes.yaml`: `spokes/tenant-a/**` is class A and a pin-line-only hunk is depth 0 → reviewer approves deterministically, Control API merges once MC20/MC30 land | answered |
| Q10 | Where do build events come from without ingress? | Q-H3 | Cloud Build publishes each build's state to the project's `cloud-builds` Pub/Sub topic (build id, status, service account, substitutions, `results.images`); a **pull** subscription read as `control-api@` needs no ingress and no shared secret, and covers Casey's manual submits too | answered |
| Q11 | Can charts ride the same path? | Scope of `releases` | **No**: charts are pushed from a workstation, not Cloud Build, and their pin touches `bootstrap/**` (core). Charts stay a manual-hub record + human merge | answered |
| Q12 | What is the canary artefact for a pack release? | Adopt rule | The recomposed tenant pack of the roster canary (ADR-007 (5)); a `spoke-base` release must be recomposed before it can soak | answered |
| Q13 | Can a persona ever rotate a control-plane secret? | Self-lockout | Must be denied: `platform--control-api--*` (GitHub App key, JWT signing key, DB) and `platform--hub--*` are out of every persona path | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — structure for this document.
- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — planes, hub agent permissions (9.2), Control API (12), integration secret naming (15), break-glass.
- `brightwire-ai/axle:docs/plan/axle-implementation-plan.md` §4.4 — identity matrix.
- `brightwire-ai/axle:services/control-api/README.md` — live routes, scopes, tokens, requests (apply + poller), runners, reviews, digest, hooks, configuration.
- `brightwire-ai/axle:services/control-api/src/{requests,fleet,tokens,gcp,hooks,scopes,config,automerge}.js`, `src/hooks/planka.js` — request kinds and apply paths, `SECRET_NAME_RE`, SM REST calls, hook auth, role→scope table, env conventions.
- `brightwire-ai/axle:services/control-api/openapi.yaml` — contract location for new paths.
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/*` — no ingress/route.
- `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf` — SM conditions; creator role; Planka writer precedent; disabled WIF block.
- `brightwire-ai/axle:services/control-api/cloudbuild.yaml`; `your-org/packs-repo:cloudbuild.yaml`; `your-org/packs-repo:.github/workflows/ci.yml` — build/sign/push shape, no `images:`, CI unsigned.
- `brightwire-ai/axle:docs/runbooks/pack-authoring.md` §6–7; `docs/runbooks/chart-publishing.md` — adopt steps and pin files.
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — M5/M6, depth 0, MC20/MC30/MC40.
- `your-org/fleet-repo:policies/{delegation,merge-classes}.yaml`; `roster.yaml`; `hub/values.yaml`; `spokes/tenant-a/values.yaml`; `versions.yaml` — bounds, classes, canary, MCP catalog, pin shapes.
- `your-org/fleet-repo:docs/migration/casey-actions.md` — items 17, 23, 27 (human SM/build queue).
- ADR-001, ADR-003, ADR-006, ADR-007.
- `brightwire-ai/axle#249` review thread — first-draft findings folded into this revision.

### 3.3 Findings that change the plan

- **IAM gap for `int--*`** is an explicit Terraform unit (P0.2), shaped like the Planka writer (adder + viewer, conditioned), not `secretmanager.admin` (section 4.4).
- **Creation is unconditioned**: the deny tests on the name allowlist are the control, not a nicety (section 6, Secrets 2 and 6).
- **Q-H2 is decided** by `merge-classes.yaml`; the adopt PR must emit the depth-0 hunk shape and P0.7 depends on MC20/MC30 for the no-human merge (section 4.3).
- **Q-H3 is decided**: Pub/Sub pull subscription on the Cloud Build topic; the webhook route, the shared secret and its Casey mint step are removed (section 4.3, 4.4).
- **Provenance is graded**: manual submits self-report the revision; a Cloud Build **trigger on agent-packs `main`** is the real fix and is promoted to P1 because it also removes casey-actions item 27 (section 4.3, P1.5).
- **Reuse `integration`** instead of a new `integration-enable` kind (section 4.2).
- **Rotation only through a request**, never the bare POST; control-plane secrets excluded from every persona path (section 4.2).
- **Placeholder = empty container**, not a sentinel (section 4.2).
- **Charts descoped** to manual-hub records with a human merge (section 4.3).
- **from-ref and provider keys** stay break-glass (Q-H1, Q-H4 resolved; section 4.5).
- **Core paths inside P0.3**: `scopes.js` is core; split into its own one-file PR (P0.3a).
- **Soak/revert** is M6 of the merge-classes plan; cross-referenced, not rebuilt (former P2.2 removed).
- **"Digest" name collision**: `GET /api/digest` stays the practice digest; artifact records are `releases`.

### 3.4 Exit

**plan_ok** (revised) — the design is locked against verified state and every human decision is recorded (section 8); what remains for Casey are the applies and the core-path merges.

## 4. Target design

### 4.1 Doctrine

```text
Cloud Build (cloud-build@) ──publish──> Pub/Sub cloud-builds ──pull (control-api@)──> releases rows
Hub agent ──request (pack-pin | image-pin | secret-rotate | integration)──> Control API
   ├─ allowlist + delegation bounds + audit + rate limit
   ├─ Secret Manager: create container / add random version (bytes never returned)
   └─ fleet PR request/<slug>/<id> (pin lines only) ──> reviewer depth 0 ──> merge (class A) ──> Argo + ESO + MCP
Agent uses tools (status, search, CRM, …)
```

Non-negotiable:

1. No `secretAccessor` / version adder on hub-gateway or any OpenClaw persona identity.
2. No secret **value** in Control API responses to `hub-agent` (hub human token keeps one-shot `return` only for break-glass token mint, existing pattern).
3. No agent-supplied digest without provenance: Pub/Sub build record (service account = `cloud-build@`, status `SUCCESS`) or a hub-token `manual-hub` record with a ticket.
4. All durable wiring still lands as **git** (fleet); SM holds values only.
5. No persona-callable write or rotation on `platform--control-api--*`, `platform--hub--*`, `admin--*`.
6. `from-ref` (copying one secret's payload to another) is break-glass, not an API kind.

### 4.2 Secrets provision API

**Routes:**

- `POST /api/tenants/:slug/secrets` — `tenant--<slug>--<KEY>` and `int--<server>--<slug>--<KEY>` for that slug
- `POST /api/secrets` — hub-scoped names (`int--<server>--hub--<KEY>`, `platform--hub-agents--<KEY>`); hub token or `admin` role
- `GET /api/tenants/:slug/secrets`, `GET /api/secrets` — **metadata only** (`name, exists, versionCount, createdAt, labels`); never payload
- No `GET .../value` for any token kind

**Body:**

```json
{ "name": "int--serpapi--hub--SERPAPI_API_KEY", "kind": "generate | placeholder", "bytes": 32, "encoding": "base64|hex", "ticket": "…", "reason": "…" }
```

**Kinds:**

| kind | Behavior | Agent sees |
|---|---|---|
| `generate` | cryptographically random payload; create container if absent, add version 1 | `{name, versionCount: 1, created: true}` |
| `placeholder` | create the **container only** (no version) so the ExternalSecret can exist; ESO reports `SecretSyncedError` until a human adds the value, which is the honest state; `versionCount: 0` is the "awaiting human value" signal | metadata |

`from-ref` is **removed** from the API (Q-H1/Q-H4): it needs an accessor on the source prefix, which for `admin--*` is exactly the LLM-proxy-only grant today.

**Rotation:** the bare POST on an existing name answers `200 {alreadyExists: true, versionCount}`; there is **no `rotate` flag**. Rotation is the request kind `secret-rotate` (below), because a new version needs a consumer restart to take effect and must be approved and audited as one unit.

**Allowlist (`SECRET_PROVISION_POLICY`, env JSON rendered from `hub/values.yaml` `controlApi.secretProvision`, same shape as `RUNNER_REPO_POLICIES`):**

- `tenant--<slug>--[A-Z0-9_]+` for a slug in the tenant read model, tenant token slug-bound
- `int--<server>--<slug>--[A-Z0-9_]+` where `<server>` is a key of `mcp.servers` in fleet `hub/values.yaml` (read through the GitHub App and cached like `delegation.yaml`; no second hand-kept list) and `<slug>` is a tenant in the read model or `hub`. Admission to the server's `tenants` list is **not** required at provision time: the `integration` apply path provisions first and opens the admit PR second (P1.1), so requiring admission would deadlock onboarding. Tenant tokens may provision `tenant--` names only; `int--` needs a persona scope
- `platform--hub-agents--[A-Z0-9_]+` (random, platform-owned, e.g. persona tokens) — `generate` only
- **Deny always, tested:** `admin--*`, `platform--control-api--*`, `platform--hub--*`, `platform--llm-proxy--*`, `platform--governed-gateway--*`, any name outside the regexes, any `reason`/`ticket` content (never part of the decision)

**Scopes:** `secrets:provision` (POST) and `secrets:read-meta` (GET). Roles: `admin` both; `reliability` and `support` `secrets:read-meta`; `deployment` both (it runs the integration onboarding PRs). `scopes.js` is a core path → its own PR (P0.3a).

**Audit:** `secret.provisioned` | `secret.rotated` | `secret.provision_denied` with `{name, kind, actor, ticket, versionCount}` — never value; tenant stream for `tenant--`/`int--*--<slug>--`, hub stream otherwise.

**Rate limit:** 10 provision calls per persona per hour; denied calls count.

**Request kinds:**

- `secret-rotate` `{name}` — `generate` a new version on an allowlisted **platform-owned random** name, then a `restart` directive for the named consumer if given. **Human-approved** (`approver: {kind: human, identity, ticket}`) through the first soak (D2, Casey 2026-09-23); adding it to `agentApprovable` is a later `delegation.yaml` PR after a clean soak, never part of this program. Never on the deny list above.
- `integration` (**existing kind**, gains its apply path): `payload.{server, slug}` → `placeholder`/`generate` the server's `int--<server>--<slug>--*` names from the catalog comment → fleet PR adding `<slug>` to `mcp.servers.<server>.tenants` and the governed-gateway admit list (`hub/values.yaml`, class B) → `applied` when merged. Stays human-approved (ADR-006 (4)); external consent (Entra, DWD) → `needs-human` with the consent checklist in the PR body.

### 4.3 Releases (packs and service images)

> **Updated 2026-10-22 (plan unit A7).** Build events now arrive by one of two paths, chosen per hub by `RELEASES_INGEST` (`pubsub` | `github` | `both`; hub chart `controlApi.releases.ingest`, default `pubsub`):
> - **Pub/Sub**, described below, unchanged.
> - **GitHub Actions intake**, `POST /api/releases/intake`. The release job posts the release manifest (`schemas/release-manifest.v1.json`) with its OIDC token. The hub verifies it against GitHub's JWKS and checks `repository` ∈ `RELEASES_SOURCES`, `job_workflow_ref` ∈ `RELEASES_GITHUB_WORKFLOWS`, `ref` main or `v*`, and that the manifest is that run's. Grades are `workflow-main` and `workflow-tag`, with `build_id` = run id.
>
> Every hub also records imported releases: `tools/release/import-release.sh --intake` posts with the hub token or the new scope `releases:write` (admin, deployment), graded `imported`. Pins accept `trigger-main`, `workflow-main`, `workflow-tag` and `imported` for any spoke. The tool-grant pin needs a main build (`trigger-main` or `workflow-main`).
>
> Build enqueue now dispatches `RELEASES_WORKFLOWS[kind]` at `main` through the GitHub App (Actions write). Where the App cannot dispatch, it answers 409. `RELEASES_TRIGGERS` stays the trigger-main grade for Pub/Sub, and for one release it remains the deprecated build path.
>
> Charts carry a real digest in the manifest, so the intake records them like images.

**Ingest (no webhook):** a Pub/Sub **pull** subscription `control-api-releases` on the project's `cloud-builds` topic (Terraform: topic if absent, subscription, `roles/pubsub.subscriber` on the subscription for `control-api@`). The Control API polls it on the existing 60 s loop. Accept a message only when `status == SUCCESS` and `serviceAccount` is `cloud-build@`; everything else is acked and dropped (`release.ignored` audit with the reason). One `releases` row per accepted image:

`{id, kind: pack|image, name, version (substitutions._TAG), digest (results.images[].digest), repo (REPO_NAME or substitutions.REPO_NAME), gitSha (substitutions._REVISION or COMMIT_SHA), pack (substitutions._PACK), buildId, provenance, channel: candidate|stable, createdAt}`

**Provenance grades:**

| provenance | When | Adoptable to |
|---|---|---|
| `trigger-main` | `buildTriggerId` = the configured agent-packs/axle trigger and `COMMIT_SHA` on `main` | canary, spokes, hub |
| `manual-submit` | any other `cloud-build@` build; `_REVISION` is self-reported, checked to be reachable from `main` via the GitHub App compare | canary only, until P1.5 makes it rare |
| `manual-hub` | `POST /api/releases` with the hub token + ticket (charts, out-of-band builds) | canary; human merge |

**One-line change in `your-org/packs-repo:cloudbuild.yaml`** (and the `services/*/cloudbuild.yaml` files): declare the pushed reference under `images:` so `results.images` carries the digest; the step's own push stays, the final push is a no-op.

**Routes:**

- `GET /api/releases?kind=&name=&pack=&channel=&provenance=` — every role (`releases:read`, granted like `repos:read`)
- `GET /api/releases/:id`
- `POST /api/releases` — hub token only, `source: manual-hub`, ticket required
- `POST /api/releases/:id/adopt {target}` — convenience that **creates a request** (below) and returns it

**Adopt = request kinds, reusing `applyViaFleetPr`:**

| kind | slug | target | Edits (via `setNestedScalar`) | Merge class |
|---|---|---|---|---|
| `pack-pin` | roster canary or `spoke:<slug>` | `spokes/<slug>/values.yaml` | `pack.version`, `pack.image` — **only** these two lines, so the hunk matches depth-0 `fleet-pin-bump` | canary: **A**, depth 0; customer spoke: B |
| `image-pin` | `hub` | `hub/values.yaml` | the one `image:` key mapped from `name` in `SECRET_PROVISION_POLICY`'s sibling `releaseTargets` map | B (one human decision) |

Rules: a `pack-pin` for the canary accepts only releases whose `pack` is `tenants/<roster canary>` (ADR-007 (5)); `spoke:<slug>` only `tenants/<slug>`; one open pin request per `name`; `manual-submit` provenance is canary-only; `channel: stable` is set by the merge of the `versions.yaml` promotion (M5 release train), not by the API. Chart pins (`versions.yaml` + `bootstrap/**`, core) are **not** automated here: a chart release is a `manual-hub` record and the promotion PR is a human's, per `chart-publishing.md`.

The no-human canary loop (`pack-pin` → reviewer depth 0 → Control API merge) depends on MC20 and MC30 of the merge-classes plan; until they land the interim sweep or a human merges the class A PR. Soak gating and the red-canary revert are M6 of that plan and are not duplicated here.

**Build enqueue (P2):** `POST /api/releases/build {pack}` runs the agent-packs trigger (`cloudbuild.triggers.run`, conditioned to that trigger) as `control-api@` from `main` HEAD; it never builds from a persona-supplied tree. Superseded by A7 (above): it dispatches the workflow at `main`; the trigger path is the deprecated fallback.

### 4.4 IAM / Terraform (needs-apply, Casey)

| Change | Why |
|---|---|
| `control-api@`: conditioned `roles/secretmanager.secretVersionAdder` + `roles/secretmanager.viewer` on `int--` (Planka-writer shape) | integration secret provision; no admin, no accessor |
| Pub/Sub: `cloud-builds` topic (if absent), subscription `control-api-releases`, `roles/pubsub.subscriber` on it for `control-api@` | release ingest without ingress or shared secret |
| P1.5: `google_cloudbuild_trigger` on agent-packs `main` (push), service account `cloud-build@`, substitutions from the runbook; later the same for `services/*` | `trigger-main` provenance; removes casey-actions item 27 |
| P2: `cloudbuild.builds.create` scoped via a custom role + trigger-run on `control-api@` | build enqueue |
| Fix the `mcp` SA description (`tenant--*--int--` → `int--<server>--`) | stale comment, same PR |
| **No change** to hub-gateway SM roles; **no** accessor for control-api on `admin--*`; **no** webhook secret | doctrine |

### 4.5 What stays human / break-glass

- Customer IdP admin consent, DNS cutover, irreversible deletes
- Provider keys (`admin--*`): seeding, rotation and any copy between secrets (`from-ref`) — casey-actions item 23 pattern, **permanently** outside the API (Q-H4)
- Terraform applies (4.4); `policies/delegation.yaml` and `policies/merge-classes.yaml` edits (core)
- Core-path merges: `scopes.js`, chart templates under `templates/control-api/**`
- Chart pins and `versions.yaml` promotion; any `image-pin` on `hub/values.yaml` (class B decision)
- Marking this plan ready and merging it

### 4.6 Agent “use” path (unchanged product shape)

After provision + admit PR + Argo/ESO: persona calls governed MCP tools (`serpapi_status`, `crm_list_objects`, …). Skills document tools, not gcloud.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Estimate |
|---|---|---|---|---|---|
| P0.1 | Plan locked (this doc merged) | human | — | Casey marks ready + merges (D1/D2 already recorded) | 1h human |
| P0.2 | TF: `int--` adder+viewer for control-api; Pub/Sub topic/subscription/subscriber; `mcp` description fix | runner drafts (core → Casey reviews), Casey applies | P0.1 | `terraform plan` shows only the listed members; `check` blocks green; no admin on `int--` | 2h human + 1 card |
| P0.3a | `scopes.js`: `secrets:provision`, `secrets:read-meta`, `releases:read`; role table | runner (core path, one file) | P0.1 | Casey approves; `scopes.test.js` covers every role | 1 card |
| P0.3b | Secrets module: allowlist from `SECRET_PROVISION_POLICY` + fleet `mcp.servers`, `generate`/`placeholder`, metadata GET, audit, rate limit, openapi | runner lane:coder | P0.3a; P0.2 for `int--` (tenant/platform names work before it) | tests in section 6 Secrets 1–8 green; no payload field in any response schema | 2–3 cards |
| P0.4 | Chart/fleet: `controlApi.secretProvision` + `releaseTargets` values → env; `SECRET_PROVISION_POLICY` documented | runner (chart templates are core → Casey merges) + fleet PR (class B) | P0.3b | hub values render the env; README configuration table updated | 1 card |
| P0.5 | Request kinds `secret-rotate`, `pack-pin`, `image-pin` in `REQUEST_KINDS`/`FLEET_KINDS` + `planFleetChange` arms; `delegation.yaml` entry for `pack-pin` (canary target only); `secret-rotate` stays **out** of `agentApprovable` (D2) | runner; delegation entry is a **Casey** merge (core) | P0.3b | 409 outside bounds; `applyViaFleetPr` diff is the two pin lines | 1–2 cards |
| P0.6 | Releases: Pub/Sub puller, filter, rows, `GET /api/releases`, `manual-hub` POST; `images:` in agent-packs and `services/*` cloudbuild files | runner (axle) + runner (agent-packs, class B `cloudbuild.yaml` → one human decision) | P0.2 | a manual pack build appears as a `manual-submit` row within 60 s; a `FAILURE` build and a non-`cloud-build@` build are ignored and audited | 2 cards |
| P0.7 | Adopt: `POST /api/releases/:id/adopt` → `pack-pin` request; canary tenant-pack rule; hunk shape test against the depth-0 regex | runner | P0.5, P0.6 | hub-agent adopt opens a fleet PR on `spokes/<canary>/values.yaml` with exactly two changed lines; reviewer depth 0 approves (MC30) and the Control API merges (MC20); until then the sweep/human merges | 1–2 cards |
| P1.1 | `integration` apply path (existing kind): ensure secrets + `hub/values.yaml` admit PR; consent checklist | runner | P0.3b–P0.7 | one request moves to `applied` when the PR merges; consent-needing servers land `needs-human` | 2 cards |
| P1.2 | `image-pin` end to end (`releaseTargets` map, class B) | runner | P0.7 | hub image adopt opens a one-line `hub/values.yaml` PR | 1 card |
| P1.3 | Runbooks + casey-actions shrink: `pack-authoring.md` §6–7 point at `releases`/adopt; item 27 closed; `tenant-spend.md`/`spoke-wiki.md` secret lines point at `POST .../secrets` | runner docs | P1.x | no `gcloud secrets` or `PACK_DIGEST` paste instruction remains for platform-owned names | 0.5 card |
| P1.4 | Hub skill update: provision and adopt via `control_api_request`, not gcloud | packs PR | P1.1 | skill lint; no gcloud in skill body | 0.5 card |
| P1.5 | Cloud Build trigger on agent-packs `main` (Terraform) + `trigger-main` grading | runner drafts, Casey applies | P0.6 | a merged agent-packs PR yields a `trigger-main` row with no human command | 1 card + 1h human |
| P2.1 | `POST /api/releases/build` (trigger run as `control-api@`) | runner + Casey apply | P1.5 | build id → release row without human gcloud | 1–2 cards |
| P2.2 | `services/*` triggers and `image-pin` for the hub from `trigger-main` only | runner + Casey apply | P1.5, P1.2 | hub image pins require `trigger-main` | 1 card |
| X.1 | Explicit non-goals stay out | all | — | no persona SM IAM; no GET value; no `from-ref`; no chart automation; no live cluster secret patch | — |

## 6. Verification and acceptance

**Secrets P0**

1. Hub-agent `POST` `generate` on an allowlisted `int--<server>--<slug>--KEY` → 201 metadata; SM has one version; response body grep for base64/hex payload patterns is empty.
2. `POST` `admin--X_API_KEY`, `platform--control-api--GITHUB_APP_PRIVATE_KEY`, `platform--hub--ANY` → 403; `secret.provision_denied` audited. (Creation is unconditioned in IAM; these tests are the control.)
3. Tenant token for slug A: `POST`/`GET` on `tenant--B--*` or `int--*--B--*` → 403/404.
4. `int--<unknown-server>--<slug>--KEY` (server not in `mcp.servers`) → 403.
5. Second `POST` on an existing name → 200 `{alreadyExists: true, versionCount}`; **no** new version; a body with `rotate: true` is rejected as an unknown field.
6. `placeholder` → container with `versionCount: 0`; the ExternalSecret referencing it reports a sync error, not `Ready`, until a human adds a version.
7. No route returns a payload for any token kind (openapi schema check + handler test).
8. Drill: prompt-injection style `reason`/`ticket` strings cannot widen the allowlist (the decision reads `name` only).

**Releases P0**

1. Synthetic Pub/Sub message with `status: SUCCESS`, `serviceAccount: cloud-build@…`, `results.images[]` → row; `status: FAILURE`, or another service account, or missing digest → acked, no row, `release.ignored` audited.
2. `GET /api/releases` as hub-agent lists digest, provenance, pack; no build service-account key material or log URLs with tokens.
3. Adopt canary `pack-pin` → fleet PR whose diff has exactly two changed lines under `pack:`; each hunk matches the depth-0 `fleet-pin-bump` regex.
4. Adopt a `spoke-base` release to the canary → 409 (canary soaks the tenant pack).
5. Adopt a `manual-submit` release to `spoke:<customer>` → 409 (canary only).
6. Hub-agent `POST /api/releases` → 403; hub token without ticket → 400.

**Program**

- Isolation audit still passes: hub-gateway lacks `int--`/`tenant--` grants; control-api has no accessor on `int--` or `admin--`.
- casey-actions: item 27 closed by P1.3/P1.5; the platform-owned secret lines in items 17 and 23 change to "approve the `secret-rotate` request" or stay human (provider keys).

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | ~300–800 USD LLM (≈17 cards at the measured 5–25 USD hub card cost, code cards at the upper end with one rerun each) + ~20–30 runner hours + 6–10 Casey hours (three applies, three core-path merges, two policy merges, mark-ready) | LiteLLM spend tagged per project (workflow PRD D5) for the reviewer-seat and modeleval trains; confirm against the spend export when P0 closes | 1.5× |
| Run cost (monthly) | ~0–10 USD | one Pub/Sub subscription, a few SM versions, no new always-on workloads | — |
| Cost avoided | ~2–4 Casey hours/week | manual pack builds, digest paste, SM copies for platform-owned names (casey-actions 17, 23, 27) | — |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Allowlist too broad → wrong secret mint | M/H | default deny; catalog-derived server list; rate limit; audit; no value return bounds a leak; feature flag `SECRET_PROVISION_POLICY` empty = off |
| Persona rotates a control-plane secret | L/H | deny list tested (6 Secrets 2); rotation only via request kind |
| control-api IAM on `int--` too wide | M/H | adder + viewer only, conditioned `startsWith int--`; revert TF |
| Pub/Sub message forged or replayed | L/H | subscription readable by `control-api@` only; publisher is Cloud Build; rows keyed by `buildId` (idempotent); adopt checks `serviceAccount` and provenance |
| `manual-submit` revision misreports the tree | M/M | canary-only until P1.5; `trigger-main` required for customer spokes and hub |
| Adopt PRs thrash fleet | M/M | one open pin per name; canary first; M5 release train for promotion; revert PR |
| Depth 0 approves a poisoned pin | L/H | hunk-shape test in P0.7 and MC30; CI still gates; M6 revert window |
| Implementers “temporarily” grant hub-gateway SM | L/H | ADR-006 (3); identities TF is core |

Open questions for a human: none.

Decisions recorded (Casey, 2026-09-23, `brightwire-ai/axle#249` thread):

1. **D1 — yes.** P1.5 (Cloud Build trigger on agent-packs `main`, Terraform) is in scope for this program's applies; it retires the manual `gcloud builds submit` runs (casey-actions item 27).
2. **D2 — human-approved first.** `secret-rotate` is approved with a human approver record through the first soak; it is not added to `agentApprovable` in this program. Canary `pack-pin` auto-merge (class A, depth 0 per `merge-classes.yaml`) is confirmed.

Resolved from the first draft: Q-H1 (`from-ref` removed; break-glass), Q-H2 (`merge-classes.yaml` decides: canary class A depth 0), Q-H3 (Pub/Sub pull, no webhook), Q-H4 (provider keys permanently out).

## 9. Sources

- `brightwire-ai/axle:docs/prd/axle-platform-prd.md` — hub agent permissions (9.2), Control API (12), integration secrets (15), break-glass
- `brightwire-ai/axle:docs/plan/axle-implementation-plan.md` — identity matrix §4.4
- `brightwire-ai/axle:docs/plan/merge-classes-plan.md` — classes, depth 0, M5/M6, MC20/MC30
- `brightwire-ai/axle:services/control-api/README.md` — tokens, requests + poller, runners, hooks, digest, configuration
- `brightwire-ai/axle:services/control-api/src/requests.js` — `REQUEST_KINDS` (existing `integration`), apply paths
- `brightwire-ai/axle:services/control-api/src/fleet.js` — `FLEET_KINDS`, `planFleetChange`, `setNestedScalar`
- `brightwire-ai/axle:services/control-api/src/tokens.js` — `SECRET_NAME_RE`, one-shot return, SM store pattern
- `brightwire-ai/axle:services/control-api/src/gcp.js` — SM REST calls
- `brightwire-ai/axle:services/control-api/src/hooks.js`, `src/hooks/planka.js` — in-cluster shared-secret hooks
- `brightwire-ai/axle:services/control-api/src/scopes.js` — role → scope table (core path)
- `brightwire-ai/axle:services/control-api/src/config.js` — env JSON conventions
- `brightwire-ai/axle:charts/axle-hub/templates/control-api/*` — no ingress/route
- `brightwire-ai/axle:terraform/gcp/modules/identities/main.tf` — SM conditions; creator role; Planka writer precedent; WIF disabled
- `brightwire-ai/axle:services/control-api/cloudbuild.yaml`; `your-org/packs-repo:cloudbuild.yaml`; `your-org/packs-repo:.github/workflows/ci.yml` — build/push/sign shape; no `images:`; CI unsigned
- `brightwire-ai/axle:docs/runbooks/pack-authoring.md` — `PACK_DIGEST` release/adopt
- `brightwire-ai/axle:docs/runbooks/chart-publishing.md` — four pin files
- `your-org/fleet-repo:policies/merge-classes.yaml` — classes and depth-0 patterns
- `your-org/fleet-repo:policies/delegation.yaml` — `agentApprovable` set
- `your-org/fleet-repo:roster.yaml`; `spokes/tenant-a/values.yaml`; `versions.yaml`; `hub/values.yaml` — canary, pin shapes, MCP catalog, runner policies
- `your-org/fleet-repo:docs/migration/casey-actions.md` — items 17, 23, 27
- `brightwire-ai/axle:docs/plan/skill-triage-2026-09-20.md` — `hub-secret-manager` DROP
- `brightwire-ai/axle:docs/templates/plan-template.md` — document shape
- `brightwire-ai/axle#249` — this plan's PR and review thread
- ADR-001 / ADR-003 / ADR-006 / ADR-007 — planes, Control API, operating model, canary

## Implementation status

- 2026-09-23 — plan drafted (P0 research phase), draft PR `brightwire-ai/axle#249`
- 2026-09-23 — revised after review against the code: Pub/Sub ingest replaces the webhook; merge classes decide the canary merge; `integration` kind reused; adder+viewer IAM; rotation via request only; `from-ref` and charts descoped; Q-H1–Q-H4 resolved, D1/D2 open
- 2026-09-23 — Casey decided D1 (yes: agent-packs Cloud Build trigger in scope) and D2 (`secret-rotate` human-approved through the first soak; canary `pack-pin` auto-merge confirmed); no open questions remain
- 2026-09-23 — P0.2 `brightwire-ai/axle#254` (Terraform, needs-apply) and P0.3a `brightwire-ai/axle#255` (scopes) opened as drafts; P0.3b (secrets module) opened stacked on #255; the int-- allowlist checks the server catalog and the tenant read model, not the server's admitted-tenant list (4.2 corrected)
- 2026-09-23 — P0.6 `brightwire-ai/axle#258` (release catalog, Pub/Sub pull), `#259` + `your-org/packs-repo#46` (`images:` in the Cloud Build configs), P0.5/P0.7 (request kinds `pack-pin`, `image-pin`, `secret-rotate`; `POST /api/releases/:id/adopt`) opened as stacked drafts; `secret-rotate` rotates only API-generated secrets (label `axle-managed-by=control-api`), a rule 4.2 implied and this line makes explicit
- 2026-09-23 — P0.4 `brightwire-ai/axle#263` (chart values -> env, core path) and `your-org/fleet-repo#305` (hub values, gated on the chart pin); P0.5 delegation `your-org/fleet-repo#306` (`pack-pin` for the canary target, core path). P0 code is complete pending Casey's applies and merges; P1.3/P1.4 hand off to the hub agent
- 2026-09-23 — P0 merged to `main` after an independent review pass (17 findings fixed on the branches, recorded on the PRs): `brightwire-ai/axle#254` (Terraform, apply pending), `#255` (scopes + the secrets module; `#256` squashed into it), `#258` (release catalog), `#259` (`images:` in Cloud Build configs), `#260` (pin and rotate kinds, adopt route), `#263` (chart env); `your-org/fleet-repo#306` (delegation `pack-pin.targets: [canary]`). Still open: fleet `#305` (hub values; waits for the axle-hub pin), `your-org/packs-repo#46` (blocked by a stale `spoke-base` manifest on that repo's `main`). Next: Casey applies #254; Control API image built from `main` and pinned; `make push-dev CHARTS=axle-hub` and the pin, then an earlier fleet change; P1.3/P1.4 to the hub agent
- 2026-09-23 — Deployed: Control API image from `main` b49fd83 (Cloud Build `092a1c6a`; fleet `your-org/fleet-repo#307`), `axle-hub 0.0.0-dev.20260923183846` (fleet `#308`), hub values with `secretProvision` and `releases` on (fleet `#305`); hub Application Synced/Healthy, control-api 1/1 with `release ingest on`. Secret provision is live for the hub personas; release rows appear once `#254` is applied (subscription). Open: agent-packs `#46` behind a stale `spoke-base` manifest on that repo's `main`
