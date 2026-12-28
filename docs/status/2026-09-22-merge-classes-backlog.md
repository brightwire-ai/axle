# 2026-09-22 late: merge classes adopted, backlog run, baselines

Plan `docs/plan/merge-classes-plan.md` (v0.2) adopted by Casey at 21:28 UTC with the policy file
`your-org-fleet/policies/merge-classes.yaml` (21:29 UTC). This note is the run log the plan's
card MC12 asks for, plus the P0 baselines (MC01 to MC03). Coordinator seat, 21:30 to 23:30 UTC.

## 1. Backlog run (MC11, MC12)

Sweep: `tools/pr-sweep.sh` (this PR), dry run first, then `--backlog` with the section 6.2 list. Every
merge went through the strict `~/bin/axle-merge` protocol (update-branch when BEHIND, wait for CLEAN,
squash, delete branch). Approval of record for the Class A list: the merge of.

| PR | Class | Outcome |
|---|---|---|
| earlier change | A | merged (sweep 1) |
| axle-docs #7 | A (wiki) | merged (sweep 1); it had waited because coordinator PRs get no review (plan M3) |
| earlier change | A | rebased onto main (a stale merge commit made it DIRTY), then merged (sweep 3) |
| earlier change | A | conflict in `casey-actions.md` resolved, rebased, merged (sweep 2) |
| earlier change | B, human approved by Casey | merged by the sweep on the human approval (sweep 2), see 1.2 |
| earlier change | A, stacked on #226 | merged into #226's branch by the sweep **with its gitleaks check failing**: the base is a feature branch with no required checks, so GitHub reported CLEAN and `axle-merge` proceeded. No harm (docs on an unmerged branch, same finding #226 already has) but a real gap: the sweep now judges checks itself and never merges a PR whose base is not `main` (section 1.1). #226 still needs the fingerprint (section 3) |
| earlier change | A (draft) | closed as superseded by the merged site module plan |
| earlier change | A (draft) | comment: fold the v0.2 text into `site-module-plan.md` as one ready PR, then close |
| earlier change | A (drafts) | comment: mark ready within 48 h or the sweep closes them |
| earlier change | B (draft) | labelled `hold` (waits for the tenant-c cutover step) |
| earlier change | **B** (edits ADR-006) | comment: needs one human GitHub approval; the plan's 6.1 table said A before ADRs were made B in the policy |
| earlier change | **core** (`bootstrap/**`) | comment: core, two checks failing, changes requested; owner is the canary-consolidation session |
| earlier change | **core** (`bootstrap/**`, `hub/**`) | comment: core, DIRTY; rebase, take the #269 fix, split the `spokes/**` and docs part out |
| (new, another session) | A | DIRTY against main; comment about the item numbering (use 27) |
| agent-packs #42 (new) | B (`tenants/*/pack.yaml` is unlisted) | comment: one human approval |

Open PRs: 20 at 21:30 UTC, 10 after the run (4 drafts, 2 core awaiting rework, #238 and packs #42 awaiting
one approval each, #278 awaiting its author's rebase, #279 new from another session). Target in the plan
was "at most 4 with an owner"; every remaining one has an owner and a next action above.

### 1.1 Finding: stacked PRs bypass the check gate

`~/bin/axle-merge` trusts `mergeStateStatus`; for a PR whose base is a feature branch GitHub applies no
branch protection, so a failing check does not block. `tools/pr-sweep.sh` now (a) reads the check
rollup and refuses to merge with any failing non-CodeQL check and (b) treats a non-`main` base as
"stacked: human merge". The Control API rule (MC21) must do the same: merge only into the default branch,
checks judged from the rollup, not from the merge state.

### 1.2 Casey's runbook item was renumbered

`casey-actions.md` on main carried two items numbered 23 (LiteLLM keys, merged earlier in the day; Merge
classes). The #275 rebase renumbered Merge classes to **25** and added Canary consolidation as
**26**; should take 27. The plan PR descriptions that say "item 23" mean item 25.

## 2. Baselines (MC01, MC02, MC03)

**MC01, class and depth of the 521 PRs merged 2026-09-19 to 22** with the v0.1 globs (script in the
plan PR discussion; to be folded into `tools/pr-sweep.sh --history`):

| Repo | Merged | Mixed-class | A | B | core |
|---|---|---|---|---|---|
| axle | 222 | 65 | 128 | 50 | 44 |
| your-org-fleet | 264 | 104 | 76 | 84 | 104 |
| agent-packs | 31 | 22 | 0 | 26 | 5 |
| axle-docs | 4 | 2 | 2 | 1 | 1 |
| total | 521 | 193 (37%) | 206 (40%) | 161 (31%) | 154 (30%) |

Depth shares: 19% depth 0 (no model), 15% depth 1, 66% depth 2. The migration week was core-heavy and
the fleet volume was one PR per spoke for the same change; the plan's M5 (one PR per change) and the end
of the cutovers are what move the A share up. agent-packs has no Class A merges because every pack PR
touches `pack.yaml`.

**MC02, reviewer lane cost** from the LiteLLM spend log, key alias `reviewer` (gemini-2.5-pro, 50 USD /
30 d budget, created 2026-09-21): 0.52 USD total; 0.20 USD on 09-21 for 5 verdicts, 0.32 USD on 09-22 for
18 verdicts, so **0.02 to 0.04 USD per review**, ten times below the PRD assumption. Verdict mix on
09-22: 3 approve, 10 changes requested, 5 comment. At full coverage (M3) and today's volume the lane
projects to 2 to 5 USD/day; the plan's 4.1 was rewritten from these numbers.

**MC03, GitHub**: the fleet App merged PRs on all four hub repositories during the run, so merge and
close permissions are present. Branch protection is unchanged: 0 approving reviews required on axle,
fleet and axle-docs; agent-packs main unprotected. Casey's one-liners are casey-actions item 25.

## 3. Casey (one line each)

1. gitleaks fingerprint for the rebased commit on branch (legacy Mattermost channel ids, not
   tokens; the same finding is already allowlisted under its pre-rebase sha d5ec13b8). The seat's permission
   classifier refused to edit a secret-scanner allowlist, so it is yours:
   ```
   git clone -q --branch email/brightwire-automations https://github.com/your-org/fleet-repo /tmp/f226 && cd /tmp/f226 && printf '%s\n' "7e10f24b6deea15adf4024876b8a4247e4782ea5:docs/migration/brightwire-automations.md:mattermost-access-token:16" >> .gitleaksignore && git commit -qam "gitleaks: fingerprint for the rebased brightwire-automations commit (channel ids, not tokens)" && git push -q origin email/brightwire-automations
   ```
2. Approvals for the two Class B PRs that are ready:
   ```
   gh pr review 238 --repo brightwire-ai/axle --approve --body "## DECISION approve — Class B, ADR-006 edit" && gh pr review 42 --repo your-org/packs-repo --approve --body "## DECISION approve — Class B, tenant pack"
   ```
3. This PR (sweep script, plan v0.2, this note) is Class A but has no reviewer verdict because the review
   trigger still covers runner PRs only (MC22): one GitHub approval, and the sweep merges it.
4. Rulesets and Copilot-off: casey-actions item 25.

## 4. Next (coordinator seat)

- Hourly `tools/pr-sweep.sh --merge` and daily `--nudge` until MC21/MC22 land in the Control API.
- MC13: PR conventions in the Fleet Operations Guide and the `coder-dispatch` skill.
- Hand P2 (MC20 to MC24) to the hub team as cards on the platform board.
