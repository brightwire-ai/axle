# Review: docs/prd/axle-oss-maintenance-prd.md (v0.1)

- **Status:** Point-in-time review of v0.1. Not a current PRD.

Reviewer: Claude Fable 5, independent maintainer/platform-architect pass, 2026-11-11.
Method: every repo-facing claim checked against the worktree (`brightwire-ai/axle` @ `docs/oss-maint-prd-20261111`): CODEOWNERS, `.github/workflows/*`, `.github/ISSUE_TEMPLATE/deployment-issue.md`, `fleet-template/policies/hub-admin.yaml`, `schemas/hub-admin-policy.v1.json`, ADR-006/-015/-016, `docs/runbooks/msp-access.md`, `docs/runbooks/axle-mcp-hub-runners.md`, `docs/prd/reviewer-seat-prd.md`, `docs/prd/hub-admin-assistant-kit-prd.md`, `docs/prd/azure-enterprise-deployment-prd.md`, `docs/plan/merge-classes-plan.md`, `docs/plan/axle-implementation-plan.md`, the hub-admin skills. GitHub API was not reachable from this session; repo visibility is taken from the repo's own documents.

## Verdict

**Not ready as v0.1.** The document is unusually well grounded — almost every file path, policy key, cap value, ADR citation and quoted mechanism checks out against the repo — but it is built on an unstated premise (the repo is already public) that the repo's own planning documents contradict, and it has two internal contradictions in its security story. With the must-fix and should-fix changes applied (done in v0.2 alongside this review), it is ready for Casey's open decisions.

What verified clean (no finding): missing LICENSE/SECURITY.md/CONTRIBUTING.md/CHANGELOG.md at root; CODEOWNERS content and paths; `axle-reviewer[bot]` exists (reviews.js posts as it); `release.yml` mechanics (`v*` tags, `0.0.0-dev.<ts>`, KMS manifest, release.json, `AXLE_DIST_REGISTRY` empty = off); `provenance.py` and `sigstore_refs.sh`; `install-test.yml`; `tools/release/import-release.sh`; ADR-016 details (tenant-c canary, Mon–Thu 08:00–11:00 Central, 240-min soak, decision 4, fleet-canary USD 85–95 not built); ADR-015 mechanics incl. shadow mode and ids-only rows; MSP access §1 (A18 issues-only App, support persona step); kit PRD §1 (Grok Bot single-vendor on Casey's human MCP sign-in) and §9 (controlled-PR ruleset verification); Azure PRD D3 (scoped GitHub Apps, vendor proposer); policy template keys (`hours.hub_hours` 07:00–19:00 ≈ 12 hourly runs, `follow.max_replies_per_run: 5`, `delegation.routes` incl. `cursor_cloud` fallback and `hard_coding` on Opus 5.5 with `why_required`, `conventions.budgets_warn_only`); `schemas/hub-admin-policy.v1.json`; merge classes (plans/PRDs class A, class C human-only, reviewer records `comment`); runner runbook (BRIEF/SCOPE/VERIFY/BUDGET, `budget_usd`, `RUNNER_REPO_POLICIES` + `human` principal, `RUNNER_LLM_ENABLED`); `axle.work.v1 kind: event` shape; no `pull_request_target` in any workflow today; the curl/Stenberg AI-report policy reference.

## Must-fix

### M1. The PRD assumes `brightwire-ai/axle` is public. It is private, and the existing plan opens *fresh* public repos instead.

Evidence: `docs/plan/merge-classes-plan.md` §1 (2026-09-22 read-only check): "Code Security is disabled on all four private repos" — the four being axle, your-org-fleet, agent-packs, axle-docs. `docs/plan/axle-implementation-plan.md` phase 8: "Fresh public repositories for `axle` and `axle-docs`, license chosen by Casey."

Impact: the PRD's problem statement ("For a public project, the missing license matters most"), threat model ("Public GitHub issue text is the least trusted input Axle will ever read"), §4 flood failure mode, §8.3 fork gating, §10 private vulnerability reporting, and the spam/outside-contributor machinery all presuppose a public surface that does not exist yet. Worse, if phase 8's "fresh public repositories" decision stands, the maintainer App, labels, rulesets and templates built in phase 0 would be built on a repo that is not the public one. The PRD must state current visibility, add an open decision (publish this repo vs. the planned fresh public repo, and when), and condition the public-only phase 0 items on it. Until then, issue intake is effectively A18/customer-hub and internal only — which also changes the urgency ranking in §1 (the missing license matters at publication, not today).

**Disposition: applied in v0.2** (§1 new bullet, §10, OSS-D15, §14 phase 0 gate, §0.1 caveat).

### M2. §11's trust-boundary row contradicts §5.3 and §8.1.

§11 says "Maintainer role to any installation: None, except read-only diagnostics on Brightwire GCP". But §5.3(1), §8.1 and R6 give the role Planka writes on the OSS board and `runners_create` on the Brightwire hub. `runners_create` is the single most consequential grant in the design: the identity that reads untrusted public issue text can dispatch budgeted runner jobs. The mitigations exist elsewhere in the PRD (card-briefed only, `RUNNER_REPO_POLICIES` bound to `axle`, caps) but the boundary table — the row a security reviewer will read first — must name the write and its bounds, not deny it.

**Disposition: applied in v0.2** (§11 row rewritten).

### M3. The wake-path separation names no mechanism, and the default mechanism wakes the wrong identity.

§5.3(2) and §7.1 claim GitHub events "never enqueue `@hub-admin-assistant`". But ADR-015 dispatches routine rows "through the responders ladder of the configured rule (default `hub-admin-assistant`)", and today's responders (Grok Bot webhook, pull responders) sign in with Casey's human MCP credentials (kit PRD §1, problem 3). A poller routine added per R7 with no further work would wake exactly the privileged identity G4 forbids. The PRD needs a dedicated responder rule and a maintainer-principal responder as an explicit requirement (R6/R7), or the seam exists only on paper.

**Disposition: applied in v0.2** (§5.3(2), §7.1, R6, R7).

## Should-fix

### S1. The ruleset story overstates what exists and what rulesets can do.

(a) As of the 2026-09-22 check, "Branch protection on `axle` main requires zero approving reviews (three required checks only)" (merge-classes plan §1). CODEOWNERS is therefore advisory today: nothing enforces the Casey gate the PRD leans on. Phase 0 must include requiring an approving review with CODEOWNERS enforcement on `main`, not just keeping the new App off bypass lists. (b) "Contents: write, restricted by a ruleset to `bot/**` branches only" and "cannot edit `.github/**` …" rely on push/branch rulesets whose restrictions apply to every non-bypass actor, not just the App — the controlled-PR verification in R1 should check side effects on humans and (future) contributors too.

**Disposition: applied in v0.2** (§6 rules, R1, R2).

### S2. §7.2 area labels are not "from the top-level folders".

`control-api`, `gateway`, `runner` and `pulse` are `services/*`; `release` is not a folder (it is `tools/release/` plus `release.yml`). Top level is charts, ci, docs, fleet-template, keys, modules, plugins, schemas, services, terraform, tests, tools. Reworded to "from the repo layout" and the mapping made honest.

**Disposition: applied in v0.2.**

### S3. Nobody is named as the token minter, and the minter is effectively the App.

§6 puts the App private key in GCP Secret Manager "used only by the minting step"; R11 mints per job. Whatever service or session performs the mint, and whoever may call it, holds the App's full write power — that locus must be chosen deliberately (Control API endpoint under the scoped principal vs. an attended local step), and it belongs with OSS-D3.

**Disposition: applied in v0.2** (§6 bullet, R11, OSS-D3).

### S4. §8.2 assumes every maintainer-App PR gets a reviewer pass automatically. Today it would not.

Merge-classes plan M3: "Today only runner PRs (`Reviews.requestForRunner`) get a review; coordinator-seat PRs pushed as the fleet App get none." A hub-runner-drafted PR gets its review via the runner path; a maintainer-App PR drafted on the Mac Studio or Cursor cloud gets none until merge-classes M3 ships. Noted as a dependency in §8.2.

**Disposition: applied in v0.2.**

## Nits

- N1. `deployment-issue.md` sets `labels: ""` — the template applies no label, so `kind/deployment` and `source/customer-hub` "(from the template)" must be inferred by triage (title prefix `[deployment] `, A18 sender). Clarified in §7.2. **Applied.**
- N2. The §7 intake diagram includes "discussion created", but no label group, reply rule, cap or metric covers Discussions. One line added: Discussions are out of scope until OSS-D15 resolves (and the feature is enabled). **Applied.**
- N3. CODEOWNERS lists `/policies/` but no `policies/` directory exists at the axle repo root today (it exists in fleet repos; ADR-006's core list includes it prospectively). Harmless, parenthetical added in §8.3. **Applied.**
- N4. Metric "Comments from personal handles that a bot wrote — must be zero" is unmeasurable as stated (one cannot read authorship intent off a comment). Reworded to the verifiable form: no harness holds a personal GitHub token after phase 0, spot-checked. **Applied.**
- N5. §8.4 mixes a hard cap ("enforced by configuration", G6) with `budgets_warn_only` in the same row; clarified that the OSS caps are enforced and the warn-only convention applies to the monthly figure only. **Applied.**

## Missing open decisions (now added or folded)

- **OSS-D15 (new, from M1):** when `axle` becomes public, and whether the public surface is this repository or the fresh public repos of implementation-plan phase 8. Everything in §8.3, most of §10 and half of §1 hangs off this.
- **Folded into OSS-D3 (from S3):** where App installation tokens are minted and who may call the minter.
- **Folded into R6/R7 (from M3):** the dedicated responder rule and principal for maintainer wakes. Treated as a requirement, not a decision — there is no acceptable alternative.

Not added, considered and rejected: a decision on GitHub Discussions (premature before OSS-D15; one scoping line suffices); a decision on issue-backlog migration (there is no public backlog; customer issues are already covered by OSS-D8).
