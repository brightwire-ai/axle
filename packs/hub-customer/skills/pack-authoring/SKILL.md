---
name: pack-authoring
description: >-
  How a skill, persona or plugin change ships in Axle: a PR to the packs repository (schema,
  lint, prompt-eval fixture, layering law), CI, a signed pack image built by Cloud Build,
  and a fleet PR that pins the digest canary-first. Use when a tenant skill-promotion request
  is approved, when a hub skill needs a fix, or when a department pack is created.
  Do NOT copy skills into workspaces or roll a seed image; those paths no longer exist.
metadata:
  owner: hub-admin
  version: 1.0.1
  verification: fixtures/pack-authoring.eval.yaml
  origin: "seed hub create-global-skill; triage REWRITE (seed image roll replaced by packs PR, CI, signed release); hub-customer 0.1.0: three role seats (main, engineering, reviewer), no persona names"
---

# Pack authoring (skills, personas, plugins)

## The rule

A skill enters a pack only with an **owner**, a **description** (what and when, with a
negative scope), a **verification** (prompt-eval fixture or test script), no credentials or
hostnames, and no infrastructure CLIs. CI enforces it; the pack is signed; the spoke verifies
it at boot. Runbook: axle `docs/runbooks/pack-authoring.md`.

## Where things live

| Thing | Path in the packs repository |
|---|---|
| Base skills | `spoke-base/skills/<name>/SKILL.md` (+ `scripts/`, `references/`) |
| Profile-gated group skills | `spoke-base/groups/<group>/skills/<name>/` |
| Department skills and personas | `departments/<name>/{skills,defaults/personas}` (pack `extends: spoke-base`) |
| Hub skills and personas | `hub/` (also `extends: spoke-base`) |
| Fixture | `<pack>/fixtures/<skill>.eval.yaml` |
| Manifest entry | `<pack>/pack.yaml` `skills[]` with `name`, `owner`, `description`, `verification`, optional `group`, `requires` |

## Procedure

1. **Brief a coding runner** (Control API runner request) with: the pack, the skill name,
   the change (full SKILL.md for a new skill), the fixture cases (prompt, skillMarkers,
   forbidden, tools), the manifest entry, and `tools/build-pack.sh <pack>` to regenerate
   hashes. The runner opens the PR.
2. **CI** validates the manifest against the schema, lints every skill, runs every fixture
   and test, composes `extends`, builds an unsigned image and checks the layout.
3. **Review**: a different model or a human (`cross-review`); the `reviewer` seat (Hub Reviewer) reviews layering.
   You never merge.
4. **Release**: after merge, Cloud Build (`cloudbuild.yaml`, `_PACK`, `_IMAGE`, `_TAG`) signs
   `pack.yaml` into `pack.sig`, builds, pushes, prints `PACK_DIGEST` and cosign-signs the image.
   A human or the release job runs it with the build service account.
5. **Pin**: Adopt a release via Control API (`GET /api/releases?kind=pack&name=tenants/<slug>`, then `POST /api/releases/<id>/adopt {target: "canary"}`). The `pack-pin` request is approvable for the canary by personas with `requests:approve`; all other targets go `needs-human` (a human authorises the pin). A spoke pack-pin fleet PR is yellow (class a) and you merge it yourself (Casey 2026-11-02): one `spokes/<slug>/values.yaml` changing only `pack.version` and the `pack.image` `/packs/...@sha256:` digest, optional added `#` comment lines, `image: >-` kept or collapsed (fleet `policies/merge-classes.yaml` depth0 `spoke-pack-pin`). Merge with `repos_pull_merge` only after the spoke admin or hub admin authorised the pin, the idle check and quiet window in the hub-admin `spoke-diagnostics` "Before a pin" passed, and the reviewer approved with checks green. Anything else in that PR (chart, gateway image, other keys, a second file) keeps it red.
6. **Notify** the requesting tenant through the request decision note.

## Persona changes

Templates under `defaults/personas/<id>/{SOUL,AGENTS,IDENTITY}.md` with placeholders declared
in the manifest; tool allow/deny and risk-tier decisions in `personas[]`. A new hub persona
also needs its Control API scopes and a `hub-delegation-router` row.

## Never

- Edit a skill in a running gateway (read-only, verified; the pod would not start).
- Ship a skill without an owner or a fixture "to fix later".
- Include a tenant name, hostname, project id or IP "as an example".

## Cost note (pack crons)

Every `crons:` entry in the pull request needs `costEstimateUsdMonthly` from the
`cron-job-authoring` formula (or from measured tokens after the first day). Say the
basis in the pull request body (runs per month, tokens per run, USD per million tokens).

- Over 25 USD/month: `approvedBy`, and the same spoke-admin OK in the job description.
- `necessity` `temporary` or `ops-temporary`: `expires` as `YYYY-MM-DD` and a cleanup owner.
- An agent turn with `every` of 30 minutes or faster: `cadenceOverride` with the reason.
  Watchdog and polling jobs are not agent turns, and a name containing those words is refused.
- Warn above 15 USD/month. After 24 hours, re-estimate from measured tokens and disable the
  job if the actual cost is more than twice the estimate.

## Verification

- PR checks green; `PACK_DIGEST` recorded on the release; canary verify-pack log shows the new file count.

## Secret and Release Rules

- Secrets are never read back once provisioned.
- `secret-rotate` is a request a human must approve.
- Pack pins only ever target the spoke's own tenant pack.
