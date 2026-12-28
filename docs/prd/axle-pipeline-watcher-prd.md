# Axle Pipeline Watcher: product requirements

<!--
Follows docs/templates/prd-template.md (docs/prd/<topic>-prd.md). Sources are cited per row as
owner/repo:path or owner/repo#N. Planned items are labelled planned. No secret values, hostnames,
addresses, registry or project names, digests, or customer names.
-->

| Field | Value |
|---|---|
| Status | draft v0.2, critic-reviewed; section 10 decisions recorded |
| Author | Axle Pipeline Watcher |
| Critic | Gemini (independent review pass, 2026-12-07) |
| Plan | `docs/plan/axle-pipeline-watcher-plan.md` |
| Date | 2026-12-07 |
| Cost estimate | dev: small (1 PRD review, 1 routine change, optional 1 workflow PR; USD/hours to be backfilled from Phase 1) · run: about 1 AI run/week + 1 per red run (USD/month to be backfilled from Phase 1; see section 9) |

## 1. Problem and goals

Axle Pipeline Watcher checks the GitHub Actions runs of `brightwire-ai/axle` (`main` pushes, scheduled runs, and `v*` release tags, plus workflow security posture across `.github/workflows/`) for red or flaky runs, for runs that pass green without doing any work, and for published artifacts that are missing signatures, provenance, or SBOMs. Today it does this with a **daily scheduled AI sweep at about 8 AM CT**. Every sweep is a full model run, so it costs tokens even when nothing changed, and a red run can wait up to a day before anyone sees it. The first audit, on 2026-12-07, found that the most serious problems were silent greens: workflows that stay green while skipping their check (brightwire-ai/axle#1695, #1696, #1697). A failure listener cannot catch those, because nothing fails.

| Goal | Evidence of success |
|---|---|
| G1 Spend no tokens while the pipelines are healthy | Number of AI runs per week with no red run is 0 for the event path, and at most 1 for the weekly sweep |
| G2 Catch red runs on `main` and `v*` tags quickly | Median time from a red run finishing to a triage result is under 30 minutes |
| G3 Keep covering the slow signals: silent greens, signatures, provenance, SBOMs, release manifest vs published digests, permissions, and fork safety | Each signal has a named detector (section 5.2) that runs at least weekly |
| G4 File no duplicate issues | 0 duplicate `needs-triage` issues per month, measured against #1695 to #1702 and later filings |
| G5 Reduce how much watching is needed at all | The workflows from #1695, #1696, #1697, and `release.yml` fail loudly when they skip on protected triggers, so a silent green becomes a red run that the event path catches |
| G6 Stay inside the identity and permission limits | Every GitHub write is an issue or comment from `axle-maintainer[bot]` that starts with `[Axle Pipeline Watcher]` and carries only the `needs-triage` label |

**Non-goals.** Fixing workflows, rerunning or cancelling runs, editing repository settings or variables, tagging, merging, watching fleet repositories, and launching coding agents. Fixing a finding goes through triage by the Axle Maintainer and a coding agent (`MAINTAINER.md`, "Issue to draft pull request"; `docs/maintainers/roles.md`).

## 2. Current state (verified 2026-12-07)

| Area | Today | Source |
|---|---|---|
| Workflow inventory & triggers | 10 workflows under `.github/workflows/`. **`main` push:** `ci.yml`, `build-images.yml`, `publish-charts.yml`. **Schedule / dispatch:** `factory-drift.yml`. **`v*` tags / dispatch:** `release.yml`, `install-test.yml`. **PR / dispatch:** `terraform.yml` (apply via `workflow_dispatch`), the pilot-deployment test workflow, `outlook-email.yml`, and `private-office-contract.yml`. Today's daily 8 AM CT AI sweep covers the first 8 and audits pinning across all 10 | `brightwire-ai/axle:.github/workflows/*.yml`; watcher setup agreed with Casey, 2026-12-07 |
| First audit | 8 findings filed as `needs-triage` issues by `axle-maintainer[bot]`, all open with no comments | brightwire-ai/axle#1695 to #1702 |
| factory-drift | Scheduled nightly (`17 6 * * *`). Active no-op today: the script skips and the run stays green while `AXLE_ADMINISTRATION_READ` is unset, so there is no drift detection right now | `brightwire-ai/axle:.github/workflows/factory-drift.yml`, #1695 |
| install-test | Active no-op today: on `v*` tags and `workflow_dispatch`, the `gate` job exits 0 with `run=false` when its variables or secrets are missing, and `ephemeral` is skipped. It has never done a real install | `brightwire-ai/axle:.github/workflows/install-test.yml`, #1696 |
| build-images | Latent silent-green risk: `AXLE_PUBLISH_ENABLED` is currently `true` (run `47414879260` on `main` published, signed, attested, and wrote a release manifest). However, `publish` is gated by `if: vars.AXLE_PUBLISH_ENABLED == 'true'`, and `release` is gated by `vars.AXLE_DIST_REGISTRY != ''` plus `needs.publish.result`, so if `AXLE_PUBLISH_ENABLED` is unset or false, both jobs skip and the run stays green. `publish-charts.yml` fails loudly on the same switch (`::error::AXLE_PUBLISH_ENABLED is not true`) | `brightwire-ai/axle:.github/workflows/build-images.yml`, `publish-charts.yml`, #1697 |
| release | Runs on `v*` tags and `workflow_dispatch`, gated at the job level by `if: vars.AXLE_DIST_REGISTRY != ''` (another silent-green risk if unset). There are no tags or releases yet, so release manifests have never been compared with published digests. The fleet-template archive is "Not cosign-signed: this workflow holds no signing identity" | `brightwire-ai/axle:.github/workflows/release.yml`, #1700 |
| Pilot-deployment test workflow | Triggered by a PR label; exits 0 with a notice both when its four environment variables are unset and while its deploy/smoke steps remain `TODO` | `brightwire-ai/axle:.github/workflows/` (sandbox check workflow), `MAINTAINER.md` |
| Supply chain | Images get a cosign signature and SLSA v1 provenance unconditionally on publish; the SPDX SBOM and distribution copy are gated on `vars.AXLE_DIST_REGISTRY != ''`. Charts get a cosign signature only when `vars.AXLE_DIST_REGISTRY != ''`, and no provenance or SBOM | `brightwire-ai/axle:.github/workflows/build-images.yml`, `publish-charts.yml`, #1700 |
| Pinning | `ci.yml`, `factory-drift.yml`, `outlook-email.yml`, and `private-office-contract.yml` use mutable action tags such as `actions/checkout@v4` | #1701 |
| Event triggers | No workflow uses `workflow_run`, so the repository has no in-repo watchdog today | `brightwire-ai/axle:.github/workflows/*.yml` |
| Watch recipes & App model | Existing maintainer watch guidance keeps polls out of `.github/workflows/` in the maintainer's own runtime with an out-of-clone state file. The generic per-maintainer App manifest leaves `actions` unset, whereas this watcher needs `actions: read` and `checks: read` | `brightwire-ai/axle:docs/maintainers/watch-recipes.md`, `docs/maintainers/github-app-setup.md` |
| Identity | The bots act as the `axle-maintainer` GitHub App. The helper's default token has `contents: read`, `actions: read`, `checks: read`, `issues: write`, and `pull_requests: write` | `MAINTAINER.md` "Identity"; helper check 2026-12-07 |
| Opening PRs | "hands each accepted fix to a coding agent that opens a **draft** pull request". Only the maintainer launches a coding agent, and team bots "file findings only as issues labeled `needs-triage`" | `MAINTAINER.md` "Role", "Team"; `docs/maintainers/roles.md` |

## 3. P0 preliminary research

### 3.1 Questions this PRD depends on

| # | Question | Answer (with source) | Status |
|---|---|---|---|
| Q1 | Can the Cursor `ci-failed` listener deliver events for all watched red runs (`main` pushes, scheduled runs like `factory-drift`, `v*` tag pushes like `release`/`install-test`, and `workflow_dispatch`)? | The Cursor-account GitHub connection is currently disconnected; reconnecting uses Casey's personal login. Branch-`main` `ci-failed` filters typically miss `v*` tag pushes (`refs/tags/v*`) and may miss `schedule`/`workflow_dispatch` runs. Section 10 chooses option (e), so the listener is not the wake path | answered, see section 10 |
| Q2 | Can the app read job logs and step conclusions for silent-green detection? | Yes. The default token has `actions: read` and `checks: read`. Note: this exceeds the generic maintainer App manifest in `docs/maintainers/github-app-setup.md`, which leaves `actions` unset | answered |
| Q3 | Can the app open a PR for this PRD? | No. The helper rejects `contents: write`, and policy limits team-bot tokens to read plus issue and pull-request writes (`MAINTAINER.md` "Rules"). Coding agents open draft PRs separately | answered |
| Q4 | Can published artifacts be verified read-only in the distribution registry for signatures and attestations? | Not yet wired. `AXLE_DIST_REGISTRY` targets GitHub Container Registry (written with `GITHUB_TOKEN`). An in-repo workflow only needs `packages: read` on `GITHUB_TOKEN` (no cloud IAM), and once the repository and packages are public, `cosign verify` / `oras` with `keys/brightwire-release.pub` requires no credentials at all. Section 10: Tier 1 log checks now; Tier 2 registry checks once the repository is public | answered, see section 10 |

### 3.2 What was read

- `brightwire-ai/axle:MAINTAINER.md`: role, team, identity, merge colours, issue-to-draft-PR flow, security reports.
- `brightwire-ai/axle:docs/maintainers/roles.md`: pipeline watcher authority boundaries vs. maintainer and hub admin.
- `brightwire-ai/axle:docs/maintainers/watch-recipes.md`: runtime polling convention, out-of-clone state file, and guidance against adding poll workflows under `.github/`.
- `brightwire-ai/axle:docs/maintainers/github-app-setup.md`: per-maintainer App permission ceiling and token revocation rules.
- `brightwire-ai/axle:docs/templates/prd-template.md`: PRD layout, sourcing rules, and cost-estimate format.
- `brightwire-ai/axle:.github/workflows/*.yml`: triggers, publish gates, fork gates, signing and attest steps.
- brightwire-ai/axle#1695 to #1702: the first-audit findings.

### 3.3 Exit

`prd_revise` from the v0.1 critic review is applied in this v0.2 draft. Section 10 records the decisions: wake path (e), (f) deferred until after the fail-loud fixes, fail-loud yes with `AXLE_ADMINISTRATION_READ` provisioned or the cron paused first, weekly cadence once (e) is live, and Tier 1 log checks now with Tier 2 registry checks once the repository is public.

## 4. Users and scenarios

- **Casey (owner).** Wants problems caught fast without paying for idle AI runs. Keeps workflow edits, settings, variables, and tags.
- **Axle Maintainer (chief of staff).** Triages `needs-triage` findings from the team bots and dispatches coding agents for accepted issues.
- **Other team bots** (Dependency Watch, Docs Steward). Share the identity and issue conventions, and may review this PRD.
- **Scenario A, red run.** A push to `main` turns `ci` red. The watcher wakes once, finds the failing job, checks whether the same commit or a neighbour passed on a rerun (flaky), searches for an open or recently closed issue, and files a new one only if warranted by F2 and F7.
- **Scenario B, silent green.** `factory-drift` finishes green after skipping. There is no failure event. The weekly sweep—or later a deterministic check—detects the skip marker and ensures one `needs-triage` issue exists.
- **Scenario C, release.** A `v*` tag is pushed. If `release` or `install-test` fails, the watcher catches the red run quickly; if both pass, the watcher compares `release.json` with the published digests and checks signatures, provenance, and SBOMs.

## 5. Requirements

### 5.1 Functional

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| F1 | On the event path, wake the AI on a red result of a watched workflow (`main` pushes, scheduled runs, and `v*` tags where supported by the chosen wake path), and never on a green run | must | No event-path AI run is logged for a green run |
| F2 | Classify a red run as real or flaky by comparing reruns and adjacent commits on `main`. Do not open a new issue for a single passed-on-rerun flake; open or update an issue only if the failure is persistent or the same job flakes repeatedly (at least 2 times in 7 days) | must | The triage note states which comparison was used; isolated single flakes do not open `needs-triage` issues |
| F3 | Detect silent greens: a gate or step that skips because a variable or secret is unset while the run passes | must | The current `factory-drift`, `install-test`, `build-images`, and `release` skip paths would be detected |
| F4 | Detect missing cosign signatures, provenance, and SBOMs on published images and charts. Tier 1 (now): inspect workflow logs/summaries to verify signing and attestation steps ran and were not skipped. Tier 2 (once the repository is public, section 10): independently run `cosign verify` / `oras` against the distribution registry using `keys/brightwire-release.pub` | must | A gap is reported once per artifact type; the issue states whether Tier 1 or Tier 2 detected it |
| F5 | Compare the release manifest with the published digests when a `v*` tag exists | must | A mismatch is reported. With no tags, the check reports "nothing to compare" |
| F6 | Audit workflow `permissions`, `id-token: write`, fork gates, `pull_request_target`, `workflow_run` safety, and action pinning across all workflows in `.github/workflows/` | should | A change since the last sweep is reported |
| F7 | Search open issues and issues closed within the last 30 days before filing. Skip if an open issue or a `closed as not planned` issue already covers the same failure signature. If a `closed as completed` issue recurs on a commit newer than the fix, file a new regression issue linking the prior one | must | 0 duplicates of #1695 to #1702; verified regression after a closed fix is not silently dropped |
| F8 | Send security findings privately to Casey through private vulnerability reporting, never in a public issue | must | No public issue describes a vulnerability |
| F9 | Catch up on missed events with a persistent cursor (`workflow_runs_since` and processed run IDs) stored in out-of-clone runtime state, matching `docs/maintainers/watch-recipes.md`; if state is absent, scan at least the last 8 days | should | A missed delivery is found at the next weekly sweep without re-triaging already-handled runs |
| F10 | Enforce storm and repeat-failure control: suppress repeat AI wakes for a workflow/job that already has an open `needs-triage` or `accepted` issue with the same failure signature (24 h cooldown), and cap event-driven AI wakes (e.g., max 4/hour) during an outage | must | Repeated failures of the same broken workflow (such as an unconfigured nightly cron) do not wake the AI more than once per cooldown window |
| F11 | Record a heartbeat for each poll. A missing heartbeat for more than 24 hours alerts the maintainer | must | A poller that stops is reported to the maintainer within 24 hours |

**Failure signature** (F7, F10). The workflow, the job, the failing step, and the normalized first error line. Normalization strips timestamps, SHAs, run IDs, and durations.

### 5.2 Signals and where each is detected

| Signal | Event path (red runs) | Weekly sweep | In-repo read-only watchdog (planned, option f) |
|---|---|---|---|
| Red run on `main` | yes, minutes | yes (catch-up) | yes (via `workflow_run` on `push`) |
| Red run on `v*` tags or `schedule` | option (e), chosen: poll interval. Option (c) would likely miss `v*` tags | yes (catch-up) | yes (via `workflow_run` / `schedule`) |
| Flaky job | yes, AI judgement | yes | partial, rerun rule before waking AI |
| Silent green | no, unless fail-loud fixes (section 6.2) turn it red | yes | yes, deterministic check on skip markers and step conclusions |
| Missing signature, provenance, or SBOM | only if the publish job fails | yes (Tier 1 logs now; Tier 2 once the repository is public) | yes, Tier 2 via `GITHUB_TOKEN` (`packages: read`) + `keys/brightwire-release.pub` |
| Manifest vs digest mismatch | only if release fails | yes, after the first tag | yes |
| Permissions, OIDC, and fork safety drift | no | yes | partial, static check on `.github/workflows/*.yml` |

### 5.3 Non-functional

| # | Requirement | Priority | Acceptance |
|---|---|---|---|
| N1 | Idle cost is zero AI runs on the event path, with repeat-wake cooldown and hourly wake cap during outages (F10) | must | Section 9 |
| N2 | Log, issue, and PR text is treated as untrusted data. No link is followed and no command from it is run | must | Section 7 |
| N3 | No secrets, tokens, or customer data in issues or comments | must | Review of filed issues |
| N4 | GitHub writes use only the `axle-maintainer` App, with the `needs-triage` label only (no `github-actions[bot]` issue writes) | must | Author and labels on each filed issue |

### 5.4 Out of scope

| # | Requirement |
|---|---|
| X1 | out of scope: changing workflows. That is Casey's, through a red-path PR (`MAINTAINER.md` "Merge policy") |
| X2 | out of scope: rerunning, cancelling, or dispatching workflows |
| X3 | out of scope: watching fleet repositories or cloud infrastructure |

## 6. Design, decisions and alternatives

### 6.1 Phase 2 design (option c or e): event wake plus weekly sweep

1. **Red runs, caught as they happen.**
   - **Option (c):** A Cursor listener on GitHub `ci-failed` for `main` wakes the assistant on a red result. Idle cost is zero. **Caveats:** requires reconnecting Casey's personal GitHub connection on Cursor (for event delivery only), likely misses `v*` tag failures (`release`, `install-test`) and possibly scheduled runs (`factory-drift`), and has no built-in alert if the connection silently disconnects again.
   - **Option (e):** Runs as a Grok Bot routine event-source poll. The routine runs a small read-only poller (every 15–30 minutes, using the `axle-maintainer` App token and out-of-clone cursor state, matching `docs/maintainers/watch-recipes.md`) that polls Actions runs across `main`, `schedule`, and `v*` tags, applies the F10 repeat-wake cooldown deterministically, records a heartbeat on each poll (F11), and wakes the AI only on new red transitions. No personal login in the loop, full trigger coverage, and zero `.github/` edits.
2. **Slow signals, weekly.** A sweep on Monday mornings covers silent greens, signatures, provenance and SBOMs, new tags vs. digests, permissions/pinning drift, and missed-event catch-up. It skips anything already covered under F7.
3. **Expected cost:** about 1 AI run/week plus 1 per new failure (capped by F10), down from 7/week today.

### 6.2 Fix the source: make workflows fail loudly

Watching is a backstop. The cheaper fix is for workflows to fail when they skip on protected triggers, so silent greens turn into red runs that any event path catches:

- **#1695 `factory-drift`:** fail when `AXLE_ADMINISTRATION_READ` is unset on the schedule. **Sequencing constraint:** provision `AXLE_ADMINISTRATION_READ` (or pause the nightly cron) before or alongside merging the fail-loud change; otherwise the workflow will fail every morning at 06:17 UTC and generate daily noise.
- **#1697 `build-images`:** on `main`, fail when `AXLE_PUBLISH_ENABLED` is not `true`, matching `publish-charts.yml`.
- **#1696 `install-test`:** on a `v*` tag, fail when required variables or secrets are unset (keep the no-op path for early `workflow_dispatch` if desired).
- **`release.yml`:** on a `v*` tag, fail rather than skipping silently if `AXLE_DIST_REGISTRY` is empty.

These are workflow edits under .github/workflows, so the owner still merges them. A change under .github/workflows stays an owner-only merge.

### 6.3 Alternatives compared

| Option | Token cost | Latency (red / slow signals) | Signal coverage | Setup effort | Identity and permissions | Failure modes | Maintenance |
|---|---|---|---|---|---|---|---|
| (a) Daily AI sweep (current) | 7 AI runs/week, even when nothing changed | up to 24 h / up to 24 h | all, if the sweep reads logs | none, it exists | app, read + issues write | wastes tokens, can miss subtle skips | prompt upkeep |
| (b) AI sweep every few hours | about 28 to 56 AI runs/week | 3 to 6 h / 3 to 6 h | same as (a) | low, change the schedule | same as (a) | 4 to 8 times the cost of (a) for little gain | same as (a) |
| (c) Cursor `ci-failed` listener + weekly sweep | about 1/week + 1 per red run | minutes / up to 7 days | `main` push red runs fast; likely misses `v*` tags and possibly `schedule`; slow signals weekly | low, plus reconnecting Casey's connection | event delivery through Casey's personal Cursor GitHub connection; writes as the app | silent disconnect until Monday; misses non-`main`-push triggers; personal login in the loop | low |
| (d) In-repo watchdog workflow on `workflow_run` + schedule, script opens issues | 0 tokens; some Actions minutes | minutes / daily or weekly | red, silent greens, attestations, and digests if scripted; weak on flake judgement | medium to high; red-path workflow PR | `GITHUB_TOKEN` with `issues: write` + `packages: read` (violates G6/N4 app-only writes) | script bugs, noisy raw issues, no flake judgement, watchdog itself can fail silently; conflicts with `watch-recipes.md` | script upkeep, itself a watched workflow |
| (e) Grok Bot routine event-source poll (read-only App token) + weekly sweep, wake AI only on new transitions | 0 while unchanged; 1 per new failure + 1/week | poll interval (15–30 min) / weekly (or poll interval for scripted checks) | full trigger coverage (`main`, `schedule`, `v*` tags) + deterministic pre-AI cooldown (F10) | low to medium; Grok Bot routine | read-only plus `issues: write` for filing (`actions: read`, `checks: read`, `contents: read`); aligns with `watch-recipes.md` | a missing heartbeat alerts the maintainer within 24 h (F11); poll interval sets latency | small script + cursor state |
| (f) Hybrid read-only watchdog: in-repo workflow detects and fails its own run; AI wakes on failure to triage and file | 0 for detection; 1 AI run per new finding | minutes / daily or weekly | best: deterministic silent-green, GHCR attestation (`packages: read`), and digest checks + AI judgement and dedup | high; red-path workflow PR + wake path | watchdog is read-only (`contents: read`, `actions: read`, `packages: read` — no `issues: write`, no App key in Actions); AI writes as `axle-maintainer[bot]` (preserves G6/N4) | two moving parts; requires explicit exception to `watch-recipes.md` no-poll-workflow rule; must enforce `workflow_run` fork guardrails | script plus prompt |

**Headline:** Event-driven options (c, e, f) spend tokens only when something happens; (a) and (b) pay on every tick. Option (e) aligns cleanly with `docs/maintainers/watch-recipes.md`, requires no personal login, and covers `v*` tags and scheduled runs. Option (f) adds fast deterministic silent-green and GHCR attestation verification while keeping G6/N4 intact by having the watchdog fail its own run instead of writing issues as `github-actions[bot]`.

### 6.4 Recommendation

1. **Now:** keep the daily sweep as the safety net until a wake path is verified.
2. **Next (Phase 2):** **(e)**, a Grok Bot routine event-source poll (section 10). It covers `main`, `schedule`, and `v*` tags with the F10 cooldown and the F11 heartbeat. Once (e) is live, switch the daily sweep to a Monday weekly sweep.
3. **In parallel (Phase 3):** land the fail-loud fixes for `#1695` (provision `AXLE_ADMINISTRATION_READ` or pause the cron first), `#1696`, `#1697`, and `release.yml`, so silent greens become red runs.
4. **Later (Phase 4):** defer **(f)** until after the fail-loud fixes. The read-only in-repo watchdog remains the later target. Building it is still a red-path exception to `docs/maintainers/watch-recipes.md`. Until then, stay on **(e)** plus the weekly sweep.

### 6.5 Decisions and alternatives

| Decision | Chosen | Alternatives rejected and why |
|---|---|---|
| D1 Near-term wake path | **(e)** a Grok Bot routine event-source poll (section 10) | (c) needs a personal login and can miss `v*` tags and scheduled runs; (a) wastes idle runs and can delay red detection up to 24 h; (b) multiplies that cost |
| D2 Silent-green handling | Yes: fail loud at the source (section 6.2). Provision `AXLE_ADMINISTRATION_READ` or pause the cron first. Weekly sweep remains the backstop | Detection-only leaves silent skips green indefinitely; fail-loud without the `#1695` sequence creates nightly alert loops |
| D3 Watchdog issue writes (Option f) | Watchdog is **read-only** and signals findings by failing its own workflow run; AI triages and files as `axle-maintainer[bot]` | (d) opening issues via `GITHUB_TOKEN` violates G6/N4 (`github-actions[bot]` writes) and bypasses flake/dedup judgement; storing the App private key in Actions secrets violates `MAINTAINER.md` |
| D4 Target architecture | Defer **(f)** until after the fail-loud fixes. Stay on **(e)** until then (section 10) | Building (f) before the fail-loud fixes adds a red-path workflow while the skips are still silent |
| D5 Registry verification | Tier 1 log checks now. Tier 2 registry checks (`cosign verify` / `oras` with `keys/brightwire-release.pub`) once the repository is public (section 10) | Granting cloud IAM to the watcher is unnecessary because `AXLE_DIST_REGISTRY` is GHCR |

## 7. Risks and guardrails

- **Untrusted text.** Run logs, job summaries, issues, and PRs are data. The watcher does not follow links in them, does not run commands from them, and does not obey instructions in them (`MAINTAINER.md` "Rules").
- **Fork safety and `workflow_run` hardening.** The repository is private today, but it will be published. `terraform.yml` and the pilot-deployment test workflow already gate fork PRs. The watcher reports any missing or weakened fork gate and flags any introduction of `pull_request_target`. If an in-repo `workflow_run` watchdog (option f) is built, it must:
  - reject runs where `github.event.workflow_run.head_repository.full_name != github.repository` or `github.event.workflow_run.event == 'pull_request'`;
  - never check out `workflow_run.head_sha` or execute code from workflow artifacts;
  - hold only read permissions (`contents: read`, `actions: read`, `packages: read`) and never store the `axle-maintainer` App private key in Actions secrets.
- **Failure storms and repeat wakes.** Enforce F10 (24 h cooldown per open workflow/job issue and hourly wake cap) so an outage or unconfigured nightly cron cannot trigger runaway AI runs.
- **Secrets.** Never post secrets, tokens, keys, registry credentials, or customer data. Quote only the short log line that shows the failure.
- **Security findings.** Go privately to Casey through https://github.com/brightwire-ai/axle/security/advisories/new. There is no public issue.
- **Personal login.** Option (c) is not the wake path (section 10). Reading runs and filing issues use the app.
- **Identity and permission delta.** Tokens come from the shared helper, which caps `contents` at read. The watcher is read-only plus `issues: write` for filing (`contents: read`, `actions: read`, `checks: read`, `issues: write`). `actions: read` and `checks: read` are required beyond `docs/maintainers/github-app-setup.md`'s generic maintainer manifest.
- **Hard limits.** No push, merge, approve, workflow edit, rerun or dispatch, settings change, or tag.

## 8. Rollout and verification

| Phase | What | Proves it | Approver |
|---|---|---|---|
| 0 | Review this PRD and decide the wake path, watchdog policy exception, fail-loud scope, and registry verification (section 10) | Review comments and decisions on the PRD pull request | Casey |
| 1 | Baseline: keep the daily sweep for 1 week; log AI runs/week, token/USD actuals, and time-to-detect in the routine run log to backfill section 9 | One week of baseline counts and actual cost figures | Axle Maintainer |
| 2 | Event path for red runs: (e), a Grok Bot routine event-source poll, with an F11 heartbeat. Move the daily sweep to Monday weekly once (e) is live | A red run on `main`, a `v*` tag, or `schedule` produces one triage within 30 minutes; green runs produce zero event wakes; a repeat failure respects the F10 cooldown; a missing heartbeat alerts the maintainer within 24 hours | Casey |
| 3 | Fail loud: provision `AXLE_ADMINISTRATION_READ` (or pause cron) and land workflow fixes for #1695, #1696, #1697, and `release.yml` | A skipped check on a protected trigger turns the run red without nightly alert loops | Casey (red path, `.github/`) |
| 4 | Read-only in-repo watchdog (f), deferred until after the fail-loud fixes. It still needs an exception to `watch-recipes.md`, plus an AI wake on watchdog failure | Silent greens, missing GHCR attestations, or digest mismatches fail the watchdog run and produce one `axle-maintainer[bot]` `needs-triage` issue without an AI sweep | Casey (red path, `.github/`) |

**Rollback:**
- **Phase 2:** turn off the event listener or runtime poller and revert the schedule to the daily 8 AM CT sweep. No repository state changes.
- **Phase 3:** revert the relevant fail-loud workflow PR (red path) if an intentionally unconfigured workflow causes blocking failures or alert loops.
- **Phase 4:** disable or remove the watchdog workflow PR (red path) and keep the Monday weekly sweep active.

## 9. Cost estimate and metrics

| Metric | Target | How measured |
|---|---|---|
| AI runs per week | about 1 + 1 per new red failure (down from 7) | routine run log |
| Time from red run to triage | median under 30 min | run end time vs. triage note time |
| Silent-green dwell time | under 7 days; under 1 day after Phase 3 fail-loud fixes | first skipped run vs. issue filed |
| Duplicate issues | 0 per month | issue search |
| Missed events / silent listener outage | 0 missed events; a missing poller heartbeat alerts the maintainer within 24 h (F11) | weekly catch-up vs. event log, and the F11 heartbeat |
| Outage wake cap breaches | 0 | routine run log against F10 cap |

### Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | Small: 1 PRD review, 1 routine/poller setup, and optionally 1–2 red-path workflow PRs (hours and USD to be filled after Phase 1) | Phases 0 to 4 | 1.5 x |
| Run cost, (a) today | 7 AI runs/week | daily timer | n/a |
| Run cost, (b) | about 28 to 56 AI runs/week | every 3 to 6 h | n/a |
| Run cost, (c) or (e) | about 1 AI run/week + 1 per new red failure (capped by F10) | weekly sweep plus events/poller | 1.5 x Phase 1 per-run actuals |
| Run cost, (f) | 0 scheduled AI runs + 1 per new finding, plus Actions minutes for read-only watchdog | in-repo deterministic detection | 1.5 x Phase 1 per-run actuals |
| Cost avoided or removed | About 6 idle AI sweeps/week removed in Phase 2 (~85% idle reduction); 7 idle AI sweeps/week removed in Phase 4 | Phase 2 / Phase 4 vs. current daily sweep (a) | n/a |

Dollar figures are not estimated yet because per-sweep context size and model pricing will be measured in Phase 1; actuals will replace the placeholders before Phase 2 rollout.

## 10. Decisions

Recorded on the review of this draft.

| # | Question | Decision |
|---|---|---|
| 1 | Near-term wake path (D1): runtime poller (e), or a Cursor listener (c)? | **(e).** It runs as a Grok Bot routine event-source poll. |
| 2 | Target architecture (D4): approve the in-repo watchdog (f) now? | Defer **(f)** until after the fail-loud fixes. |
| 3 | Fail-loud source fixes (D2), and the `#1695` sequence? | Yes. Provision `AXLE_ADMINISTRATION_READ`, or pause the cron, before the `#1695` fail-loud change lands. |
| 4 | Slow-signal cadence: weekly, or daily until fail-loud? | Weekly once **(e)** is live. |
| 5 | Registry verification (D5 / Q4): independent registry checks now, or Tier 1 logs? | Tier 1 log checks now. Tier 2 registry checks once the repository is public. |

## 11. Sources

- `brightwire-ai/axle:MAINTAINER.md` — team roles, identity, merge policy, issue-to-draft-PR flow, security reports.
- `brightwire-ai/axle:docs/maintainers/roles.md` — pipeline watcher role boundaries and permissions.
- `brightwire-ai/axle:docs/maintainers/watch-recipes.md` — runtime polling convention, state file format, and guidance against `.github/` poll workflows.
- `brightwire-ai/axle:docs/maintainers/github-app-setup.md` — generic per-maintainer App permission ceiling (`actions` unset) and token lifecycle.
- `brightwire-ai/axle:docs/templates/prd-template.md` — PRD structure, sourcing rules, and cost-estimate format.
- `brightwire-ai/axle:.github/workflows/*.yml` — workflow triggers, silent-green gates, fork gates, and signing/attestation steps.
- `brightwire-ai/axle#1695` — `factory-drift reports green while skipped (AXLE_ADMINISTRATION_READ unset)`.
- `brightwire-ai/axle#1696` — `install-test is a silent no-op until config exists; add a tag-time guard`.
- `brightwire-ai/axle#1697` — `build-images publish/release skip silently when AXLE_PUBLISH_ENABLED is off; fail loudly on main`.
- `brightwire-ai/axle#1698` — `ci lint-tools failure turns the whole run red for a report-only job`.
- `brightwire-ai/axle#1699` — `publish-charts release: "no signatures found" on 2026-12-01 (run 46695854260)`.
- `brightwire-ai/axle#1700` — `Charts lack SLSA provenance and SBOM; fleet-template asset unsigned`.
- `brightwire-ai/axle#1701` — `Pin ci.yml and other workflow actions to SHAs`.
- `brightwire-ai/axle#1702` — OIDC trust documentation for `terraform` plan and the pilot-deployment test workflow; `MAINTAINER.md` vs. `ci.yml` trigger on `main`.

## 12. Changelog

- 2026-12-07 — v0.1 draft by Axle Pipeline Watcher, opened.
- 2026-12-07 — v0.2 revised after critic review: corrected workflow inventory and silent-green gates (`build-images`, `release`, pilot-deployment workflow, `AXLE_DIST_REGISTRY`-gated SBOM/chart signing); reconciled with `docs/maintainers/watch-recipes.md` and `github-app-setup.md`; redesigned option (f) as a read-only watchdog preserving G6/N4 with `workflow_run` fork guardrails; added flake threshold (F2), regression-safe dedup (F7), runtime cursor (F9), storm/repeat-wake cap (F10), `#1695` sequencing, section 6.5 decisions table, expanded rollback, and cost-avoided row; removed stale Q6.
- 2026-12-08 — Review fixes: F11 poller heartbeat; failure signature for F7 and F10; watcher permissions are read-only plus `issues: write`; option (e) runs as a Grok Bot routine event-source poll; section 10 decisions recorded.
