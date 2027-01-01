# Runbook: authoring, releasing and adopting an agent pack

PRD 14 (agent pack), ADR-002, ADR-004; plan Section 6. Owner: the Hub Admin persona
(`pack-authoring` skill) with a human reviewer; Governance reviews layering. Packs
live in this repository under [`packs/`](../../packs/README.md). Triage of the legacy skills and what shipped where:
`docs/plan/skill-triage-2026-09-20.md` ("Implementation status").

> **Public source vs signed packages:** Generic pack source (`spoke-base`, `hub`, `hub-customer`, and `departments`) is
> public under `packs/`. Signed generic pack OCI publication from the release workflow is still pending (#433;
> `tools/release/public-allowlist.txt` allowlists `packs/hub` and `packs/spoke-base`). For layering a private tenant
> pack on a chosen Axle revision and adopting it by digest, see
> [Azure hub install](azure-hub-install.md#64-tenant-packs).

## 1. What a pack is

An OCI image with `/pack/{pack.yaml,pack.sig,skills/,groups/,plugins/,defaults/}`. The
spoke chart's `unpack-pack` init container copies it, `verify-pack` checks `pack.sig`
(cosign `sign-blob` over `pack.yaml` with KMS `axle/cosign`, public key
`packs/keys/cosign.pub`) and every file's sha256 against `pack.yaml` `files[]`, `compose-config`
seeds the tenant overlay from `defaults/` on first boot, and the gateway mounts `skills/`,
each enabled `groups/<id>/skills/` and `plugins/` read-only. A tampered file or a manifest
edit without a new signature stops the pod.

Layout in the repository (paths from the repository root):

```
packs/spoke-base/                the base every spoke runs
  pack.yaml                      manifest (packs/schemas/pack.schema.json): identity, compatibility, plugins,
                                 skills[] (owner, description, verification), groups[] (profile gating),
                                 personas[] (templates, tool allow/deny, risk-tier decisions, hub scopes),
                                 overlayDefaults[], policy, files[] (generated)
  skills/<name>/                 SKILL.md (+ scripts/, references/)
  groups/<id>/skills/            profile-gated groups (office: excel/word/powerpoint-docs, needs exec)
  fixtures/<skill>.eval.yaml     prompt-eval fixture per doctrine skill
  plugins/<id>/                  openclaw.plugin.json, package.json, dist/
  defaults/                      *.local.json5 overlay seeds, personas/<id>/{SOUL,AGENTS,IDENTITY}.md
packs/hub/                       hub agent team; extends spoke-base
packs/hub-customer/              customer hub pack
packs/departments/<name>/        department teams; extend spoke-base
                                 (packs/departments/_template to start one)
packs/schemas/pack.schema.json   the manifest contract (format v1)
packs/tools/                     build-pack.sh, validate-pack.py, lint-skill.sh, eval-skill.sh,
                                 compose-pack.sh, Dockerfile.pack, sign-pack.sh, verify-sig.js
packs/keys/cosign.pub            pack signing public key
```

Run the commands below from the repository root.

## 2. The pruning rule (what may enter a pack)

A skill ships only with:

| Requirement | Enforced by |
|---|---|
| `name` = directory, `description` (what + when + negative scope) | `packs/tools/lint-skill.sh`, `packs/tools/validate-pack.py` |
| `metadata.owner` (persona id or platform team), `metadata.version`, `metadata.verification` | lint |
| A verification: `fixtures/<skill>.eval.yaml` or a test script | `packs/tools/eval-skill.sh` (static; live eval TODO) |
| No tenant slug, hostname, project id, internal IP, secret path, known tenant domain | lint + CI layering job |
| No `kubectl`, `gcloud`, `argocd`, `helm`, `terraform`, `mmctl`, `systemctl` (a prohibition line may carry `lint-skill: allow`) | lint + CI |
| Markdown under 64 KiB per skill, total under 512 KiB, no `node_modules` or bytecode | lint, `build-pack.sh` |
| Credential-shaped strings absent | lint, gitleaks |

Spoke agents have no shell and no infrastructure identity (ADR-002); hub agents act through
the Control API, coding runners (PRs) and read-only Kubernetes tools (PRD 9.2). A skill that
"needs" a CLI is rewritten onto a tool or does not ship.

## 3. Authoring a skill

1. Start from the triage row (KEEP: copy and sanitize; REWRITE: keep the doctrine, replace the
   mechanism). Put the legacy provenance in `metadata.origin`.
2. Write `SKILL.md`:
   ```yaml
   ---
   name: <name>
   description: "WHAT. Use when <triggers>. Do NOT use for <out of scope>."
   metadata:
     owner: <persona id | axle-platform | hub-admin>
     version: 1.0.0
     verification: fixtures/<name>.eval.yaml
     origin: "<legacy source; triage decision>"
   ---
   ```
   Body: when to use, procedure in terms of tools and Control API requests, rules, failure
   handling, verification. Name the tool (`message`, `sessions_send`, `<server>/<tool>`), never
   a command line.
3. Write the fixture (one or more cases):
   ```yaml
   skill: <name>
   cases:
     - id: <case>
       prompt: <what a user would say>
       expect:
         skillMarkers: [<strings the body must contain>]
         forbidden: [<legacy tokens that must be gone>]
         tools: [<tools the turn should use>]          # not denied for the owner persona
         responseMarkers: [<what a live reply should contain>]   # live eval, TODO
   ```
4. Add the `skills[]` entry to `pack.yaml` (and `groups[]` if the skill is gated), then:
   ```
   packs/tools/build-pack.sh packs/<pack>            # regenerate files[]
   python3 packs/tools/validate-pack.py packs/<pack> # schema + tree
   packs/tools/lint-skill.sh --pack packs/<pack>
   packs/tools/eval-skill.sh --pack packs/<pack>
   packs/tools/compose-pack.sh packs/<pack> .build/<pack>   # what the image will carry
   ```
5. Open the PR (a coding runner does this for hub agents). CI runs the same steps for every
   pack plus an unsigned image build with the verify-pack layout check. A different model or a
   human reviews; a human merges.

## 4. Personas

Templates under `defaults/personas/<id>/` with placeholders declared in `personas[].placeholders`
(`TENANT_NAME`, `PRINCIPAL`, `INDUSTRY`, `BUSINESS_CONTEXT`, `PRIMARY_CHANNEL` for department
packs; `HUB_OPERATOR` for the hub). Tenant-specific text never enters a pack; the tenant supplies
it through the persona request's `identity` field or the overlay. Each persona declares
`tools.allow` / `tools.deny` (`exec`, `process`, `browser` denied everywhere; backplane personas
also deny `message`) and `tools.byTier` decisions per PRD 14.1; hub personas add
`controlApiScopes` and `delegation`.

**Per-seat OpenClaw policy lives in `defaults/agents.local.json5`, not in `pack.yaml`.** `personas[].tools` is the
doctrine summary the validator reads; the seed is what OpenClaw runs: each entry's `skills` (the final set),
`tools.allow/deny` in OpenClaw syntax (`<server>__<tool>`, `<server>__*`), `tools.fs.workspaceOnly: true`, and
`subagents.allowAgents`. On `sessions_spawn` a child gets the overlap of its requester's tools and its own, so
`main` carries the tools its children need and never calls them itself. With the chart value
`pack.refreshPersonaPolicy` compose-config copies `skills`, `tools`, `subagents`, and `model` of every
seed entry onto the live overlay at each boot and adds missing entries; it never removes entries the pack does not
declare. `model` is the seat chain: a string (primary, fallbacks inherited) or `{primary, fallbacks}`. A seed entry
that omits `model` does not clear a live model. The pack chain wins at boot. `pack.seatModelOverrides.<id>` in the
spoke values is the explicit exception and is what makes a Control API model change durable: a persona request may
still merge `model` into the overlay, and the next gateway boot restores the pack chain unless that seat is named
in the override. `sidecar.modelAuthChain.keepAsWritten` (default empty) names planning seats whose chain the
sidecar keeps exactly as written when a subscription is signed in. It does not change this pack copy, and
the chart passes the list only when it is non-empty. The chart then pins `engineering` to
`gateway.models.coding` (`litellm/default`) and deletes per-persona `subagents.model` on pack seats,
including a chain the pack or an override just wrote. `seatModelOverrides` cannot
name `engineering`. Seats the pack does not declare keep a Control API model across boots. A runtime specialist is not one of those seats: main creates it through the control API, and boot keeps its spawn model (`docs/plan/runtime-specialists-plan.md`).

The chart does not apply `personas[].tools` (GT04). The gateway MCP client filter is
`defaults/mcp.local.json5`, and compose-config copies that file into `overlay/mcp.local.json5` on first boot only.
Re-adding a tool later is a spoke values change: `gateway.baseConfigOverrides.mcp.servers.<server>` with `url`,
`transport` and `toolFilter.include` (bare tool names), the same block already used for `outlook`. That entry is a
sibling of `mcp.servers.$include` and wins over the overlay. A Control API tool-grant (TG01) writes that block.
`server/*` on the persona allow list already covers `server/<tool>`, so the pack allow list is edited only when it
does not cover the tool. Argo CD rolls the gateway when the values change merges, because the block is in the pod
template.

**Bootstrap budgets** (`validate-pack.py`): a persona's template files, placeholders counted at 64
characters, sum to at most 8000 characters for `main` and 16000 for any other seat, and no file exceeds 20000. A pack
not yet rebuilt from the template carries `bootstrapBudget.exempt: <reason and card>`; its sizes print, unenforced.

## 5. Composition (`extends`)

Department packs and the hub declare `extends: spoke-base` and optionally `inherit` to narrow
what they take (`skills`, `groups`, `plugins`, `personas`, `overlayDefaults`: `all`, `none` or a
list). `packs/tools/compose-pack.sh` materializes the union into a flat pack (child wins on name
clashes; `requiredMcpServers` and channels are unions) before signing, so `verify-pack` never
sees `extends`. One level only for `extends`. A tenant that needs several departments on one
spoke ships a **tenant pack**. This public repository does not contain tenant packs: the
pack guard rejects a `packs/tenants/` tree. An installation keeps each tenant pack in its
own pack checkout as `tenants/<slug>/`, with `extends: spoke-base` plus
`composes: [marketing, sales, ...]`; `packs/tools/compose-pack.sh` merges the listed packs' own skills,
plugins, personas and overlay defaults after the base (later wins), then the tenant's own entries;
a tenant persona with a department persona's id is merged key by key (templates per key), so the
tenant supplies SOUL/IDENTITY/AGENTS while the department's tool policy stays. Tenant packs are
tenant-owned and may name the tenant's own Axle hostnames (CI layering job, tenant variant); legacy
hostnames, realm names, project ids and secret paths stay forbidden. Release with
`_PACK=tenants/<slug>,_IMAGE=packs/tenants/<slug>` from that installation checkout.

**Compose, never copy.** A tenant that needs a department adds it to `composes`; it never copies the department's
skills, fixtures or persona files into that tenant pack (GT18: three runner passes did, and eval-skill failed).
`composes` brings every department persona's files; only the seats listed in the tenant's
`defaults/agents.local.json5` run, so a subset activation lists just those seats (a per-persona filter for composed
packs is not built). Tenant packs keep `extends: spoke-base` unpinned in `pack.yaml`; checking out a specific Axle
revision (release tag or commit SHA) pins the `spoke-base` version that `packs/tools/compose-pack.sh
<private-packs>/tenants/<slug> <out-dir>` bakes in and records in the `# extends spoke-base <version> (spoke-base)`
provenance header of `<out-dir>/pack.yaml`. For the full install, rebuild, and adopt-by-digest sequence, see
[Azure hub install](azure-hub-install.md#64-tenant-packs).

## 6. Release

The `gcloud builds submit` command below is the Brightwire/GCP Cloud Build pipeline for signed pack releases. The
public GitHub release workflow does not yet build and publish signed generic pack OCI packages (#433); for building
and adopting a private tenant pack with `packs/tools/Dockerfile.pack` and digest pins, see
[Azure hub install](azure-hub-install.md#64-tenant-packs).

```
gcloud builds submit --project <project> --config cloudbuild.yaml \
  --service-account projects/<project>/serviceAccounts/cloud-build@<project>.iam.gserviceaccount.com \
  --substitutions=_PACK=<dir>,_IMAGE=packs/<path>,_TAG=<version>,_REVISION=$(git rev-parse HEAD),_KMS_KEY=gcpkms://projects/<project>/locations/us-central1/keyRings/axle/cryptoKeys/cosign .
```

Run from a clean checkout of `main` (`git archive main | tar -x -C <dir>`); the pipeline
lints, evals, composes, signs `pack.yaml` to `pack.sig`, verifies with the node check the chart
uses, builds `packs/tools/Dockerfile.pack`, runs the layout smoke, pushes, prints `PACK_DIGEST` and
cosign-signs the image. `_PACK`/`_IMAGE`: `spoke-base` / `packs/spoke-base`, `hub` / `packs/hub`,
`departments/<name>` / `packs/departments/<name>`.

Verify a published pack without cloud access:

```
docker run --rm <ref@digest> sh -c 'cat /pack/pack.sig' > pack.sig
docker run --rm <ref@digest> sh -c 'cat /pack/pack.yaml' > pack.yaml
node packs/tools/verify-sig.js packs/keys/cosign.pub pack.sig pack.yaml
```

**Pin by digest, never by tag.** The fleet value `pack.image` takes only the reference Cloud Build prints as
`PACK_DIGEST` (`…/packs/<path>@sha256:<digest>`). A tag (`:<version>`) is never a pin: Argo resolves it at
sync time, and a tag pinned before the image exists (or re-pushed later) leaves the Application in
`ComparisonError` until someone notices. An earlier fleet change pinned six tenant packs by tag before the images
existed; follow-up changes replaced them with digests about 20 hours later. If you do not have the digest,
the pack release has not happened: say "pack release needed" and run this section first; never guess an
image reference.

## 7. Adoption (canary first)

A customer hub that already runs `hub-customer` adopts a later pack revision by the release that carries
that digest ([Azure hub install](azure-hub-install.md) section 7). Pack 0.1.33 carries spoke-onboarding
1.1.0. Do not edit the skill in the fleet repository, and do not guess a digest. Until the signed image
is in a release, the step is pack release needed.

The canary is the roster's canary spoke: the spoke ADR-017 names. Tenant A is the feature testbed, not the
roster canary (ADR-017). The roster canary composes a tenant pack,
so a spoke-base change soaks as a recomposed build of the roster canary's tenant pack (the
installation pack checkout, Cloud Build, signed), pinned in `spokes/<roster-canary>/values.yaml`;
`spokes/canary/` is historical wording for that directory.

1. Fleet PR: `spokes/<roster-canary>/values.yaml` `pack.version` and `pack.image` (the `PACK_DIGEST`, an
   `@sha256:` reference; never a tag, section 6).
   `pack.groups` may override the profile's `packGroups` (chart `axle-spoke`, standard and
   regulated load `office` by default).
2. After Argo syncs: gateway pod restarts; `verify-pack` log shows `pack signature ok` and
   `pack verified: N files`; `openclaw skills list --agent <id>` in the gateway container lists
   the pack skills (and `/axle/skills-<group>` for enabled groups); the gateway log shows
   `[policy-engine] before_tool_call hook attached`; `exec` stays denied.
3. Functional check: a chat-completions call to the gateway with the gateway token (from inside
   the pod, never printed) with a fixture prompt; the reply carries the skill's markers.
4. Soak per `roster.yaml`; then `versions.yaml` `packs.<name>` and `hub/values.yaml`
   `controlApi.tenants[].packVersion` move by PR. Rollback is a revert.

## 8. Verification (what "done" means for a pack change)

- CI green on the packs PR (validate, lint, eval, compose, image layout, layering, gitleaks).
- `PACK_DIGEST` recorded on the release; image cosign-signed.
- Canary `verify-pack` log and skills list match the manifest's file and skill counts.
- The triage status section updated with what shipped and what stays TODO.
