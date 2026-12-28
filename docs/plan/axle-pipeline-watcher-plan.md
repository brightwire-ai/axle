# Axle Pipeline Watcher: implementation plan

<!--
Follows docs/templates/plan-template.md (docs/plan/<topic>-plan.md). Every factual claim carries a
source (`owner/repo:path` or `owner/repo#N`). Nothing not built is described as live. No secret
values, hostnames, addresses, bucket or project names, digests, or customer names.
-->

| Field | Value |
|---|---|
| Status | draft (revised after P0) |
| Author | Casey / implementation pass |
| Reviewer(s) | Hub reviewer (routine `docs/**`); Casey (approves yellow, merges red workflow units) |
| PRD | `docs/prd/axle-pipeline-watcher-prd.md` (merged; section 10 decisions recorded) |
| Date | 2026-12-08 |
| Cost estimate | dev: small (plan + poller tool + 2 red-path workflow PRs; USD/hours tracked against Phase 1 actuals) · run: about 1 AI run/week + 1 per new red failure (USD/month backfilled from Phase 1; see section 7) |

## 1. Summary

This plan implements the decisions recorded in `docs/prd/axle-pipeline-watcher-prd.md` to move Axle Pipeline Watcher from an idle-burning daily 8 AM CT AI sweep to an event-driven architecture. For Casey and the Axle Maintainer team, it replaces 7 scheduled AI sweeps/week with an Option (e) Grok Bot routine event-source poller backed by a deterministic, read-only Node.js poller script (`tools/maintainers/pipeline-watcher-poll.mjs`), a Monday weekly sweep for slow signals, and fail-loud fixes for the silent-green workflows (`#1695`, `#1696`, `#1697`, and `release.yml`). Option (f) (a read-only in-repo watchdog workflow) remains deferred until after the Phase 3 fail-loud fixes land, and Tier 2 registry attestation checks wait until the repository is public.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| PRD & decisions | Merged on `main` (`v0.2` + 2026-12-08 review decisions): wake path **(e)** as a Grok Bot routine event-source poll; **(f)** deferred; fail-loud approved with `#1695` sequencing; weekly cadence once **(e)** is live; Tier 1 log checks now and Tier 2 GHCR checks once public | `brightwire-ai/axle:docs/prd/axle-pipeline-watcher-prd.md`, `brightwire-ai/axle#1754` |
| Secrets & variables | `AXLE_PUBLISH_ENABLED` and `AXLE_DIST_REGISTRY` are set as repository variables. `AXLE_ADMINISTRATION_READ` is **unset** (not in Actions secrets). `install-test` Azure variables and fleet CI secrets are **unset** | Live check (`gh secret list`, `gh variable list`), 2026-12-08 |
| First-audit issues | Issues `#1695` through `#1702` are all open with `needs-triage` and 0 comments | `brightwire-ai/axle#1695` to `#1702` |
| `factory-drift` | Scheduled nightly (`17 6 * * *`). `runFactoryDrift` returns exit code `0` and logs a skip message when `AXLE_ADMINISTRATION_READ` is unset | `brightwire-ai/axle:.github/workflows/factory-drift.yml`, `services/control-api/src/factory-drift.js`, `#1695` |
| `install-test` | `gate` exits `0` with `run=false` when any variable or secret is missing, on both `workflow_dispatch` and `v*` tag pushes | `brightwire-ai/axle:.github/workflows/install-test.yml`, `#1696` |
| `build-images` | `publish` skips when `vars.AXLE_PUBLISH_ENABLED != 'true'`, and `release` skips downstream without failing the run; `publish-charts.yml` already fails loudly with `::error::AXLE_PUBLISH_ENABLED is not true` | `brightwire-ai/axle:.github/workflows/build-images.yml`, `publish-charts.yml`, `#1697` |
| `release` | `release` job has `if: vars.AXLE_DIST_REGISTRY != ''`, so a `v*` tag push with an empty `AXLE_DIST_REGISTRY` skips silently and stays green | `brightwire-ai/axle:.github/workflows/release.yml` |
| Maintainer watch & App docs | Polls live outside `.github/workflows/` in the maintainer's runtime with out-of-clone JSON state; generic maintainer App leaves `actions` unset, whereas the pipeline watcher token needs `actions: read` and `checks: read` (plus `contents: read`, `issues: write`) | `brightwire-ai/axle:docs/maintainers/watch-recipes.md`, `docs/maintainers/github-app-setup.md` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Is `AXLE_ADMINISTRATION_READ` currently provisioned in repository secrets? | PRD Decision #3 forbids landing `#1695` fail-loud on an active nightly cron while the secret is unset | No. Only `SCRUB_DENYLIST` is set in repository Actions secrets (`gh secret list`, 2026-12-08). Therefore `#1695` must pause the nightly `schedule:` trigger when switching `runFactoryDrift` to exit 1 on missing secret, until Casey provisions the secret and re-enables the cron | answered |
| Q2 | Are `AXLE_PUBLISH_ENABLED` and `AXLE_DIST_REGISTRY` currently set? | Determines whether fail-loud edits on `build-images.yml` (`#1697`) and `release.yml` are safe to merge immediately | Yes. Both variables exist on `brightwire-ai/axle` (`gh variable list`, 2026-12-08), and no `v*` tags exist yet, so fail-loud gates on `#1696`, `#1697`, and `release.yml` cause zero spurious failures on `main` | answered |
| Q3 | Do existing tests assert the old silent-skip behavior of `factory-drift` or workflow YAML contracts? | Avoids breaking `make test` / CI checks when modifying workflows | Yes: `services/control-api/test/factory-drift.test.js` explicitly asserts exit code `0` on missing `AXLE_ADMINISTRATION_READ` and `/schedule:/` in `factory-drift.yml`; `tools/fleet/tests/test_install_steps.py` validates `install-test.yml` env contexts and no personal credentials | answered |
| Q4 | Where should the Option (e) deterministic poller live so it is versioned, tested in CI, and usable from the Grok Bot runtime? | Keeps state out of the repo (`watch-recipes.md`) while ensuring the polling, normalization, cooldown, and heartbeat logic have automated tests (`AGENTS.md`) | As a zero-dependency Node.js CLI/module under `tools/maintainers/pipeline-watcher-poll.mjs` with `node --test` coverage in `tools/maintainers/pipeline-watcher-poll.test.mjs`; runtime state remains outside the clone via `--state-file` | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/prd/axle-pipeline-watcher-prd.md` (`main`) — requirements F1–F11, N1–N4, X1–X3, failure signature definition, rollout phases, and Section 10 decisions.
- `brightwire-ai/axle:docs/maintainers/watch-recipes.md` — out-of-clone runtime state convention, `since` cursor minus 60 s overlap, and no-poll-workflow rule.
- `brightwire-ai/axle:docs/maintainers/github-app-setup.md` — zero-dependency Node.js helper pattern (`token.mjs`), permission ceiling, and token revocation rule.
- `brightwire-ai/axle:MAINTAINER.md` and `AGENTS.md` — merge colours (Yellow vs. Red), test-first requirements, and `make lint test` gate.
- `brightwire-ai/axle:.github/workflows/{factory-drift,install-test,build-images,publish-charts,release}.yml` — exact job conditions, gates, and step scripts.
- `brightwire-ai/axle:services/control-api/src/factory-drift.js` and `services/control-api/test/factory-drift.test.js` — current exit-0 skip logic and unit tests.
- `brightwire-ai/axle:tools/fleet/tests/test_install_steps.py` — workflow env-context and credential constraints on `install-test.yml`.

### 3.3 Findings that change the plan

- **Q1 (`AXLE_ADMINISTRATION_READ` unset):** Splits Phase 3 into two separate red-path PRs so `#1696`, `#1697`, and `release.yml` can merge immediately (safe today), while `#1695` pauses `factory-drift.yml`'s nightly cron alongside making `runFactoryDrift` fail loudly (so it cannot loop red every morning until Casey provisions the secret and re-enables the schedule).
- **Q3 (existing tests):** Unit tests for `factory-drift` must be updated in lockstep with `services/control-api/src/factory-drift.js` and `.github/workflows/factory-drift.yml`, and a new contract test should cover the fail-loud gates in `build-images.yml`, `install-test.yml`, and `release.yml`.

### 3.4 Exit

`plan_ok` — all P0 questions are answered and all Section 10 PRD decisions are recorded. Ready for unit execution.

## 4. Target design

```mermaid
flowchart LR
  GH["GitHub Actions API (main, schedule, v* tags)"] -->|"read-only App token (15-30m poll)"| Poll["tools/maintainers/pipeline-watcher-poll.mjs"]
  State["Out-of-clone state JSON (F9 cursor, F2 flakes, F10 cooldown/cap, F11 heartbeat)"] <--> Poll
  Poll -->|"exit 0 / empty wake list (green or suppressed)"| Idle["0 AI runs"]
  Poll -->|"structured JSON wake payload (new failure / repeat flake)"| AI["Grok Bot Axle Pipeline Watcher (AI triage)"]
  Poll -->|"--check-heartbeat > 24h stale"| Alert["Alert Axle Maintainer (F11)"]
  Cron["Monday weekly AI sweep"] -->|"slow signals + 8-day catch-up"| AI
  AI -->|"axle-maintainer[bot], needs-triage only (F7, G6, N4)"| Issues["GitHub Issues"]
```

### 4.1 Option (e) Grok Bot routine event-source poller (`tools/maintainers/pipeline-watcher-poll.mjs`)

- **Zero external dependencies (Node.js stdlib only):** matches `docs/maintainers/github-app-setup.md`. Reads a short-lived `axle-maintainer` App token from `AXLE_GITHUB_TOKEN` (minted by the runtime's token helper with `contents: read`, `actions: read`, `checks: read`; never printed or logged). Performs **no GitHub writes**—only outputs a JSON decision object to stdout for the Grok Bot routine.
- **Watched trigger scope (F1):** inspects completed workflow runs whose event/ref matches:
  - `push` on `main` (`head_branch === 'main'`);
  - `push` on `v*` tags (`head_branch` matches `/^v\d/` or tag ref);
  - `schedule` and `workflow_dispatch` on `main` or `v*` tags.
  - Explicitly ignores `pull_request` and `merge_group` runs.
- **Out-of-clone runtime state schema (F9, F2, F10, F11):** stored at `--state-file <path>` (refuses a path inside the repository working tree, matching `github-app-setup.md`):
  ```json
  {
    "workflow_runs_since": "2026-12-08T00:00:00Z",
    "last_poll_at": "2026-12-08T00:00:00Z",
    "processed_run_ids": [123456789],
    "open_signatures": {
      "ci|lint|Run lint|error: formatting failed": {
        "last_wake_at": "2026-12-08T00:00:00Z",
        "issue_number": 1698
      }
    },
    "wake_timestamps": ["2026-12-08T00:00:00Z"],
    "flake_history": {
      "ci|unit-tests": ["2026-12-07T12:00:00Z"]
    }
  }
  ```
- **Failure signature normalization (PRD §5.1):** `workflow|job|step|normalized_first_error_line`. Normalization strips ISO-8601/RFC-3339 timestamps, 7–40 char hex SHAs, numeric run/job IDs, and duration strings (`12s`, `1m 23s`, `450ms`), collapses whitespace, and lowercases.
- **Flake rule (F2):** if a failed run's `head_sha` + workflow already has a later successful attempt/run on the same commit, record the timestamp in `flake_history[workflow|job]` (pruned to 7 days). Emit a wake only if the job has flaked at least 2 times in the rolling 7-day window; otherwise suppress.
- **Cooldown & outage cap (F10):**
  - If `failure_signature` exists in `open_signatures` with `last_wake_at` within 24 hours (or matches an open `needs-triage` / `accepted` issue passed via read-only issue scan), suppress the wake.
  - Prune `wake_timestamps` to the last 60 minutes; if count is already `>= 4` (configurable via `--max-wakes-per-hour`), suppress additional wakes and record `capped: true` in the poll summary.
- **Heartbeat (F11):** every successful poll updates `last_poll_at`. Running with `--check-heartbeat --max-age-hours 24` reads the state file and exits non-zero with a JSON alert payload if `last_poll_at` is absent or older than 24 hours so the maintainer routine alerts within 24 hours.
- **Weekly Monday sweep:** runs once per week on Mondays once Option (e) is live, covering silent greens (F3), Tier 1 signing/attestation logs (F4), `v*` tag vs. manifest digests (F5), permissions/OIDC/fork/pinning drift (F6), and missed-event catch-up using the cursor or an 8-day fallback when state is absent (F9).

### 4.2 Phase 3 fail-loud workflow edits (Red path — Casey merges)

1. **`build-images.yml` (`#1697`):** in `plan`, when `github.ref == 'refs/heads/main'` and `github.event_name != 'pull_request'` and `github.event_name != 'merge_group'` and `inputs.dry_run != true`, check `vars.AXLE_PUBLISH_ENABLED == 'true'`. If not `true`, emit `::error::AXLE_PUBLISH_ENABLED is not true` and `exit 1` (matching `publish-charts.yml`).
2. **`install-test.yml` (`#1696`):** in `gate`, when any required variable or secret is missing:
   - on `push` (`v*` tag), emit `::error::...` and `exit 1`;
   - on `workflow_dispatch`, keep the existing `exit 0` no-op summary so manual dry runs stay non-blocking before Azure CI is provisioned.
   - Keep `exit 0` when all config is present and a `v*` tag diff touches none of the install-test paths.
3. **`release.yml`:** remove the silent job-level `if: vars.AXLE_DIST_REGISTRY != ''` skip and add an explicit guard step at the start of `release` that emits `::error::AXLE_DIST_REGISTRY is unset; refusing to skip release` and exits `1` when empty.
4. **`factory-drift.yml` & `services/control-api/src/factory-drift.js` (`#1695`):**
   - Change `runFactoryDrift` to emit an error and return `1` when `AXLE_ADMINISTRATION_READ` is unset (instead of returning `0`).
   - Pause the `schedule:` trigger in `.github/workflows/factory-drift.yml` (commented out with instructions to re-enable once `AXLE_ADMINISTRATION_READ` is provisioned), keeping `workflow_dispatch:` active per PRD Decision #3.
   - Update `services/control-api/test/factory-drift.test.js` accordingly.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done (machine-checkable where possible) | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Implementation plan (`docs/plan/axle-pipeline-watcher-plan.md`) | Yellow docs PR | PRD merged | `ci/lint.sh layering` and `ci/lint.sh docs` exit 0; PR approved and merged | none: repository-level CI/maintainer automation; no spoke sees the change | Small (1 PR) |
| 2 | Option (e) deterministic poller & unit tests (`tools/maintainers/pipeline-watcher-poll.{mjs,test.mjs}`) | Yellow code PR | Unit 1 | `node --test tools/maintainers/pipeline-watcher-poll.test.mjs` and `make lint` pass with 0 findings; covers F1, F2, F7 signature, F9 cursor/8-day fallback, F10 cooldown/cap, F11 heartbeat | none: runs in maintainer runtime, not on a spoke | Small (1 PR) |
| 3 | Phase 3a fail-loud workflow gates (`#1696`, `#1697`, `release.yml`) + contract tests | Red workflow PR (Casey merges) | Unit 1 | `actionlint`, `make lint`, and workflow contract tests pass; PR/merge_group behavior unchanged; `main`/`v*` skip paths fail loudly | none: GitHub Actions release/build workflows; no spoke sees the change | Small (1 PR) |
| 4 | Phase 3b fail-loud `factory-drift` (`#1695`) with paused cron per Decision #3 + updated tests | Red workflow PR (Casey merges) | Unit 1 | `node --test services/control-api/test/factory-drift.test.js`, `actionlint`, and `make lint` pass; missing secret returns exit 1; schedule paused until secret provisioned | none: repository governance check; no spoke sees the change | Small (1 PR) |
| 5 | Phase 1 baseline & Phase 2 Grok Bot routine cutover (runtime configuration) | Casey + Axle Maintainer (runtime, outside repo) | Units 1, 2 | 1 week of baseline counts and USD/token actuals recorded in PRD §9; Grok Bot routine polling every 15–30 min with F11 heartbeat; daily sweep moved to Monday weekly; verified 1 red run triaged < 30 min and 0 wakes on green runs | none: external Grok Bot routine configuration | Small (ops setup) |
| 6 | Provision `AXLE_ADMINISTRATION_READ` & re-enable `factory-drift.yml` cron | Casey (human + red PR) | Unit 4 | Secret added to repo Actions secrets; `workflow_dispatch` run passes green with real drift check; 2-line `schedule:` uncommented | none: repository governance secret | Small (human step) |
| 7 | Phase 4 read-only in-repo watchdog (Option f) — **deferred** | Deferred until after Units 3, 4, 6 | Units 3, 4, 6 + explicit `watch-recipes.md` exception | Not scheduled yet; open a separate plan update once Phase 3 has soaked | none: deferred | Deferred |

## 6. Verification and acceptance

- **Docs & layering:** `bash ci/lint.sh layering` and `bash ci/lint.sh docs` exit `0`.
- **Poller unit tests (Unit 2):** `node --test tools/maintainers/pipeline-watcher-poll.test.mjs` passes all cases (green silence, red wake, signature normalization, F2 2-in-7d flake gate, F9 cursor & 8-day fallback, F10 24 h cooldown & 4/hr outage cap, F11 24 h heartbeat staleness, state-path-outside-repo guard, no token leakage) and `bash ci/lint.sh node` (`biome`) exits `0`.
- **Workflow contract & lint checks (Units 3 & 4):**
  - `node --test services/control-api/test/factory-drift.test.js` passes.
  - `node --test tools/maintainers/workflow-fail-loud.test.mjs` verifies the fail-loud guards in `build-images.yml`, `install-test.yml`, and `release.yml`.
  - `bash ci/lint.sh actions` (`actionlint`) and `python3 -m unittest tools/fleet/tests/test_install_steps.py` pass.
- **Runtime acceptance (Unit 5):** observed red run on `main` produces 1 `[Axle Pipeline Watcher]` `needs-triage` triage within 30 minutes; healthy days produce 0 event-path AI runs; stopping the poller triggers an F11 heartbeat alert within 24 hours.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development (LLM spend, runner minutes, human hours) | Small: 4 small PRs (plan, poller + tests, 2 fail-loud workflow PRs) + ~1 h Casey review/runtime wiring; USD/hours actuals backfilled after Phase 1 | Units 1–6 | 1.5 x |
| Run cost (monthly: compute, storage, egress, third-party) | ~4 Monday weekly AI sweeps/month + 1 AI run per new red failure (capped by F10); poller script uses 0 LLM tokens | PRD §9 Option (e) | 1.5 x Phase 1 per-run actuals |
| Cost avoided or removed | ~26 idle AI sweeps/month removed (~6/week vs. daily 7/week baseline) | Option (e) + Monday sweep vs. current daily sweep (a) | n/a |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| `factory-drift` fail-loud loops nightly before secret is provisioned | Low (prevented by Unit 4 pausing cron) / Medium (alert noise) | Unit 4 pauses `schedule:` until Casey provisions `AXLE_ADMINISTRATION_READ` and validates via `workflow_dispatch`; rollback: re-pause schedule or revert PR |
| `build-images` or `release` fail-loud breaks a fork push or PR | Low / Medium | `build-images` guard is scoped strictly to `refs/heads/main` outside `pull_request` and `merge_group` (and excludes `dry_run: true`); `release.yml` only triggers on explicit `v*` tags or `workflow_dispatch`; rollback: revert workflow PR |
| Option (e) poller dies silently in runtime | Medium / High (missed red runs) | F11 `--check-heartbeat` alerts maintainer if `last_poll_at` > 24 h stale; Monday weekly sweep catches up via F9 cursor/8-day scan; rollback: turn off poller and restore daily 8 AM CT sweep |
| Outage storm triggers excessive AI wakes | Medium / Medium (token burn) | F10 24 h per-signature cooldown + 4 wakes/hour cap enforced deterministically in `pipeline-watcher-poll.mjs` before invoking the AI |
| State file placed inside repo checkout and committed | Low / Medium | `pipeline-watcher-poll.mjs` rejects any `--state-file` resolving inside the current working directory (matching `docs/maintainers/github-app-setup.md`) |

Open questions for a human: none — all five decisions from PRD section 10 are recorded.

## 9. Sources

- `brightwire-ai/axle:docs/prd/axle-pipeline-watcher-prd.md` — requirements, decisions, and rollout phases.
- `brightwire-ai/axle:docs/templates/plan-template.md` — plan structure and sourcing rules.
- `brightwire-ai/axle:docs/maintainers/watch-recipes.md` — runtime polling, cursor state, and no-poll-workflow rule.
- `brightwire-ai/axle:docs/maintainers/github-app-setup.md` — zero-dependency Node.js helper conventions and out-of-clone path guard.
- `brightwire-ai/axle:MAINTAINER.md` and `AGENTS.md` — merge policy (Yellow/Red), identity limits, and test/lint rules.
- `brightwire-ai/axle:.github/workflows/{factory-drift,install-test,build-images,publish-charts,release}.yml` — current workflow gates.
- `brightwire-ai/axle:services/control-api/src/factory-drift.js` and `services/control-api/test/factory-drift.test.js` — current drift check implementation and tests.
- `brightwire-ai/axle:tools/fleet/tests/test_install_steps.py` — workflow contract tests for `install-test.yml`.
- `brightwire-ai/axle#1695` — `factory-drift reports green while skipped (AXLE_ADMINISTRATION_READ unset)`.
- `brightwire-ai/axle#1696` — `install-test is a silent no-op until config exists; add a tag-time guard`.
- `brightwire-ai/axle#1697` — `build-images publish/release skip silently when AXLE_PUBLISH_ENABLED is off; fail loudly on main`.

## Implementation status

- 2026-12-08 — Plan drafted (revised after P0) covering Units 1–7, merged.
- 2026-12-08 — Unit 2 landed (`tools/maintainers/pipeline-watcher-poll.mjs` + unit tests).
- 2026-12-08 — Unit 3 (Phase 3a fail-loud gates for `build-images.yml`, `install-test.yml`, `release.yml`) landed.
- 2026-12-08 — Unit 4 (Phase 3b fail-loud `factory-drift` with paused cron) landed.
- 2026-12-08 — Added Option (e) routine runbook (`docs/maintainers/pipeline-watcher-routine.md`) and least-privilege `factory-drift` App manifest (`docs/maintainers/factory-drift-app-manifest.json`, `administration: read` only, since static GitHub App installation tokens expire after 1 hour and cannot sustain a nightly schedule), merged.
- 2026-12-08 — Completed first-audit follow-ups: OIDC & `ci.yml` docs, `factory-drift.yml` short-lived App-token minting, full SHA pinning + contract test, `cosign verify` retry + ref/digest errors, and chart SLSA provenance/SBOM + `fleet-template` checksum. All eight first-audit issues closed.
- 2026-12-08 — Unit 6 completed: provisioned read-only `brightwire-factory-drift` GitHub App (`administration: read`, `metadata: read`), verified live `workflow_dispatch` run (`48173794734`: `factory drift: none`, token revoked), and re-enabled the nightly `schedule:` in `.github/workflows/factory-drift.yml`.
