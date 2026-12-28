# Merge Classes and Review Depth Plan

| Field | Value |
|---|---|
| Amends | `docs/prd/reviewer-seat-prd.md` 3.4 (merge authority: the class list), 7 (run cost); ADR-006 (3) and (4) (the one-class merge rule); `docs/plan/reviewer-seat-plan.md` RS30, RS33 (refined here, not duplicated) |
| Status | v0.2, 2026-09-22: adopted (earlier changes merged 21:29 UTC); P0 done (MC01 to MC03), P1 in progress (coordinator seat); P2 to P6 for the hub team |
| Author | Claude (Fable 5.1) with Casey Brightwire |
| Board | Axle platform board (hub Planka, H01; canary Planka interim) |
| Cost | Dev estimate 200 to 450 USD (21 cards at measured 5 to 25 USD; cap 1.5 x). Run cost after P3: reviewer lane 2 to 5 USD/day at today's PR rate at measured prices (4.1); 15 USD/day ceiling (7.2) |
| Policy file | `your-org-fleet/policies/merge-classes.yaml` (per-repo path globs; the Control API and the interim sweep read the same file) |

---

## 1. Problem

Between 2026-09-19 and 2026-09-22 the four hub repositories merged about 520 pull requests
(axle 219, your-org-fleet 262, agent-packs 38, axle-docs 4), roughly 130 a day, nearly all
squash-merged by Casey through `~/bin/axle-merge`. Casey cannot read that volume, so the click is
a formality that costs attention and delays the fleet. The reviewer-seat PRD (D5, 3.4) already
decided that humans never merge and that the Control API merges after a reviewer verdict plus,
for non-routine paths, a Planka `Human Review` card. What it left open is **where the routine
line sits**: today "routine and mergeable" means product-wiki pages in `axle-docs` and tenant
content paths, nothing else. Everything on the hub repositories is a human merge.

Two related findings from the 2026-09-22 read-only check:

- **Copilot code review is not in use and is not to be added.** Zero Copilot reviews across the
  96 most recently closed PRs; the org's Copilot Business plan has zero seats; no rulesets, no
  Copilot configuration; Code Security is disabled on all four private repos, so there is no
  Advanced Security or CodeQL charge. GitHub bills Copilot review per PR in AI credits (Lite 0.05
  to 1 USD, Balanced 0.25 to 5 USD; bot-authored PRs bill the org). At 130 PRs/day that is 200 to
  19,500 USD/month for a second reviewer the platform does not need.
- **The bill that scales with PR count is the platform's own review lane.** The reviewer-seat
  PRD budgeted 30 reviews/day at 0.10 to 0.40 USD a turn. Actual volume is about four times
  that, so a full model review of every PR runs 400 to 1,500 USD/month. Many of those PRs are
  pin bumps, status notes and runbook edits that need no model at all.
- **Branch protection on `axle` main requires zero approving reviews** (three required checks
  only). Nothing may merge without a human until one approving review with `axle-reviewer[bot]`
  counted is required (RS33, casey-actions 21 and Soon 4).

Backlog on 2026-09-22 21:30 UTC: 19 open PRs (axle 12, fleet 6, axle-docs 1), 15 of them
docs-only, 5 drafts. Section 6 works through them.

## 2. Decisions proposed (Casey decides by merging this PR)

| # | Decision |
|---|---|
| M1 | **Three merge classes, by path globs per repository**, held in `your-org-fleet/policies/merge-classes.yaml`. A PR's class is the highest class of any file it touches. Class A merges on the reviewer's `approve` plus green required checks with no human. Class B needs one human decision (Planka `Human Review` card; interim: a GitHub approval by a human). Class C (the ADR-006 Stage 3 core paths) always needs the human row and the reviewer may not `approve` (verdict recorded as `comment`). |
| M2 | **Review depth follows the class and the diff shape**, not one model for everything: depth 0 (deterministic, no model) for pin bumps, status notes, casey-actions edits and lockfiles; depth 1 (light lane) for Class A docs and small diffs; depth 2 (full lane, second model family) for code, Class B and Class C. |
| M3 | **Every PR on an allowlisted repository is reviewed, whatever its author.** Today only runner PRs (`Reviews.requestForRunner`) get a review; coordinator-seat PRs pushed as the fleet App get none, which is why `axle-docs#7` (wiki pages, the existing auto-merge class) sat unmerged. Self-review stays refused (R4). |
| M4 | **Interim relief before P2 lands**: the coordinator seat runs a deterministic sweep (`tools/pr-sweep.sh`) under the same class file, using the existing `~/bin/axle-merge` protocol: Class A with a reviewer `approve` (or, for the backlog listed in 6.2 only, this PR's merge as the approval of record); Class B with a human GitHub approval; never Class C. Retired when RS30 ships. |
| M5 | **Fewer PRs by convention**: one PR per change across spokes (not one per spoke), status notes batched per day, pin promotions on a daily release-train PR, runner briefs must produce single-class PRs. Written into the Fleet Operations Guide (P6). |
| M6 | **Kill switch and red-canary revert**: `mergeClasses.enabled` per repo in hub values (renders `MERGE_CLASSES=off`); if the canary spoke's post-sync health fails within `revertWindowSeconds` of an auto-merged fleet pin, the Control API opens the revert PR itself and posts to the card. |
| M7 | **Copilot code review stays off**; no Copilot seats are bought for the org. |

Not changed: D1 to D5 of the reviewer-seat PRD; the hard limits in ADR-006 (3); tenant routine
paths (`automerge.js`); customer-facing promotion (publish, send, deploy) stays a human gate (spoke
project workflow D2).

## 3. The classes

The globs below are the initial content of `policies/merge-classes.yaml`. `core` is the ADR-006
Stage 3 list plus the repository-level controls; it never widens without an ADR amendment.
Unlisted paths default to **B** (a human looks), never to A.

### 3.1 `brightwire-ai/axle` (platform code)

| Class | Paths | Why |
|---|---|---|
| C core | `terraform/**`, `charts/axle-platform/**`, `charts/axle-hub/templates/control-api/**`, `charts/axle-hub/templates/governed-gateway/**`, `charts/axle-hub/templates/secrets/**`, `services/control-api/src/{auth,scopes,tokens}.js`, `**/*networkpolicy*`, `**/*admission*`, `.github/**`, `CODEOWNERS` | Identity, money, enforcement, CI itself |
| B | `charts/axle-hub/**` (rest), `services/control-api/**` (rest), `services/governed-gateway/**`, `schemas/**`, `Makefile`, `ci/**` | The hub plane and the merger itself; promoted to A after the P5 soak if the kickback rate stays low |
| A | `docs/**`, `tools/**`, `charts/axle-spoke/**`, `charts/axle-argocd-bootstrap/**`, `services/{sidecar,runner,mcp,site-builder,dataset-producer}/**`, `modules/**`, `tests/**`, `**/README.md` | Docs, tooling, and spoke-side code that reaches tenants only through the canary-first pin path in fleet |

Plans and PRDs (`docs/plan/**`, `docs/prd/**`) are Class A (PRD 3.5 already merges a plan on the
reviewer's approve; this replaces "human marks ready and merges" in ADR-006 (4)). ADRs
(`docs/adr/**`) are Class B: an ADR is a decision. On this repository the class does not
merge by itself. `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list this
repository. Hub agents (the hub's GitHub App and the hub reviewer) do not merge it to `main`. Until
a main ruleset exists, the owner merges green and yellow pull requests. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, the
classes apply through the ruleset, with no bypass for the hub's GitHub App. See MC21.

### 3.2 `your-org/fleet-repo` (configuration)

| Class | Paths | Why |
|---|---|---|
| C core | `terraform/**`, `policies/**`, `bootstrap/**`, `.github/**`, `CODEOWNERS` | Applies, allowlists, the LLM proxy catalog and keys, bootstrap |
| B | `spokes/<customer>/**` (every spoke except the two below), `versions.yaml`, `roster.yaml`, `hub/**`, `spokes/*/modules.yaml` | Customer tenants, fleet-wide promotion, the hub gateway |
| A | `docs/**`, `README.md`, `spokes/canary/**`, `spokes/tenant-a-energy/**` | Runbooks and status; the two Brightwire-owned demo/canary spokes where changes are canaried first |

`spokes/example/**` stays B: it is Brightwire's own tenant but it is production and
customer-facing (chat, mail, site).

### 3.3 `your-org/packs-repo` (personas and skills)

| Class | Paths | Why |
|---|---|---|
| C core | `.github/**`, `validate-pack.py`, `ci/**` | Validation is the enforcement |
| B | `*/pack.yaml`, `*/agents.local.json5*`, `*/tools/**` | Tool allowlists, tiers, model pins, rosters (ADR-006 (3) hard limits live here); the reviewer never approves a loosening |
| A | `**/skills/**`, `**/fixtures/*.eval.yaml`, `*/personas/**`, `*/defaults/**` (prose and templates), `docs/**`, `**/README.md` | Skill text at any depth (including `departments/<dept>/skills/**`), skill eval fixtures, and persona prose; other `fixtures/` files stay B |

### 3.4 `your-org/axle-docs` (product wiki)

| Class | Paths |
|---|---|
| A | `wiki/**` (the existing class) |
| B | everything else (publish workflow config, sync targets) |
| C core | `.github/**` |

### 3.5 Tenant content repositories

Unchanged: `TENANT_ROUTINE_PATHS` (`wiki/**`, `datasets/**`, `dashboards/**`, `content/**`, plus
`site/**` where the hub values say so) are Class A for the tenant's own reviewer persona;
everything else is B with the tenant's named human (PRD O2). Production publish remains a human
gate regardless of class.

## 4. Review depth

| Depth | When | Lane and cap | Verdict |
|---|---|---|---|
| 0 deterministic | Every file matches a depth-0 pattern **and** every hunk matches the shape for that pattern: fleet pin lines only (`chartVersion`, `pack.version`, `pack.image`, `image.digest`), new files under `docs/status/**`, edits to `docs/migration/casey-actions.md`, lockfiles (`package-lock.json`, `uv.lock`) | none (Control API code, no model) | `approve` with `model: none`, body names the pattern; CI still required |
| 1 light | Class A, diff under 400 changed lines, no code files | `review-light` lane (gemini-2.5-flash or gemini-3-flash), 60k input tokens | normal verdict |
| 2 full | Anything with code, Class B, Class C, or over 400 changed lines | `review` lane (gemini-2.5-pro; Claude when the catalog carries it), 200k input tokens; files over 2,000 lines of generated content (images, rendered HTML, datasets) are listed by path and size, not read | normal verdict; core paths recorded as `comment` |

Depth 0 is the only depth without a model. It is bounded by a repo, a path list, a hunk shape,
green CI and an audit row per merge (`review.merged {depth: 0, pattern}`), the same shape of bound
as the wiki class. A depth-0 PR that also touches anything else is not depth 0.

### 4.1 Cost at today's volume (measured 2026-09-22, cards MC01 and MC02)

MC01 classified the 521 PRs merged 2026-09-19 to 22 with the v0.1 globs and shapes:

| Class | Share | Depth 0 | Depth 1 | Depth 2 |
|---|---|---|---|---|
| A | 40% (206) | 55 | 80 | 71 |
| B | 31% (161) | 42 | 0 | 119 |
| core | 30% (154) | 0 | 0 | 154 |

Depth shares: 19% depth 0, 15% depth 1, 66% depth 2. Mixed-class PRs: 193 of 521 (37%), nearly all
because one PR carried a code or config change together with its docs, or one release touched seven
`spokes/<slug>/` directories at once. Two readings: (1) the migration week was core-heavy (Terraform,
bootstrap, hub values, platform chart) and that share falls after the cutovers; (2) the fleet's
`spokes/**` volume was one PR per spoke for the same change, which M5 collapses to one PR per change.

MC02 baseline from the LiteLLM spend log for the `reviewer` key (created 2026-09-21, 50 USD / 30 d):
0.52 USD total, 0.20 USD on 09-21 and 0.32 USD on 09-22, for 5 and 18 posted verdicts, so about
**0.02 to 0.04 USD per review** on gemini-2.5-pro, ten times below the PRD's 0.10 to 0.40 assumption.
The lane is cheap because only runner PRs are reviewed today. Projection once every PR is reviewed (M3):

| Depth | Turns/day at 130 PRs | USD/day |
|---|---|---|
| 0 (19%) | 0 | 0 |
| 1 (15%) on the light lane | 20 | under 0.5 |
| 2 (66%) at the measured 0.02 to 0.04 (gemini-2.5-pro) | 86 | 2 to 4 |
| Total | 106 | **2 to 5** |

So at measured prices the reviewer lane is not a cost problem even at full coverage; the plan keeps
depth 0 and the light lane for latency and for the day a Claude or Grok lane is used for depth 2
(list rates 5 to 15 times gemini-2.5-pro). The 15 USD/day target in 7.2 stands as a ceiling.

### 4.2 Tool-grant filter (expected; the fleet policy file is unchanged)

A tool-grant (TG01) makes the gateway MCP tool filter live. The Control API writes
`gateway.baseConfigOverrides.mcp.servers.<server>` in `your-org-fleet` `spokes/<slug>/values.yaml`
(url, transport, `toolFilter.include`). The pack seed `defaults/mcp.local.json5` is copied into
`overlay/mcp.local.json5` on first boot only, and this block is a sibling of `mcp.servers.$include`, so it
wins. That is the same shape the spoke already uses for `outlook`.

That diff does not match a pin pattern (`fleet-pin-bump`, or a `spoke-pin` limited to `pack.version` and
`pack.image`). Until fleet `policies/merge-classes.yaml` adds a pattern, the spoke PR stays class b
(`spokes/**`). The fleet change this repo does not make:

```yaml
- pattern: spoke-tool-filter
  repos: [your-org/fleet-repo]
  paths: ["spokes/*/values.yaml"]
  # additions only; the line shape is TOOL_GRANT_FILTER_LINE in services/control-api/src/toolgrant.js
  hunk: '^[+]\\s*(?:#\\s*tool-grant\\b.*|(?:toolFilter|[a-z0-9-]+):(?:\\s+\\S.*)?|-\\s+[A-Za-z0-9_]+)\\s*$'
```

A doctrine edit of `agent-packs` `tenants/<slug>/pack.yaml` (allow lines, a patch version bump, and the
changelog `# <version>: tool-grant <server> for <persona>`) still matches the existing depth-0 pack-allow
pattern. The Control API opens that PR only when `personas[].tools.allow` does not already cover the tool.
`server/*` covers `server/<tool>`. The new path does not pin the pack afterwards.

Fleet `policies/delegation.yaml` `integration.tool-grant.pulls` already lists both
`your-org/packs-repo` `tenants/*/pack.yaml` and `your-org/fleet-repo` `spokes/*/values.yaml`.
The live grant is the fleet path. The pack path is the doctrine edit. No pack pin follows.

## 5. Work breakdown

Cards are self-contained briefs; each names its repo, files, acceptance and proof. R-numbers are
the reviewer-seat PRD; RS-numbers its plan.

### P0 Research (read-only, coordinator seat, half a day)

| Card | Repo | What | Acceptance |
|---|---|---|---|
| MC01 | fleet | Classify the merged PRs of 2026-09-19 to 22 (all four repos) with the section 3 globs and the section 4 shapes; report counts per class and depth, and the list of PRs that would have been mixed-class | Table in `docs/status/`; the section 4.1 percentages replaced |
| MC02 | live (LiteLLM) | Reviewer lane baseline: spend on the `reviewer` key per day since 2026-09-19, tokens per review, p95 review duration | Numbers in the status note; the 50 USD/30 d budget on the key confirmed or raised |
| MC03 | GitHub | Confirm the fleet App can merge and close PRs on all four hub repos and that `axle-reviewer[bot]` approvals count toward a required review (P0.3 recheck); confirm `axle-docs` has `autoMerge` configured in hub values | One-line findings; casey-actions 21 and Soon 4 updated if the recheck changes them |

### P1 Interim relief (coordinator seat, this week)

| Card | Repo | What | Acceptance |
|---|---|---|---|
| MC10 | fleet | `policies/merge-classes.yaml` (section 3) and `policies/README.md` entry; schema: `repos.<owner/repo>.{core,b,a}: [globs]`, `depth0: [{pattern, paths, hunk}]`, `defaults.unlisted: b` | File merged (this PR carries v0.1) |
| MC11 | axle | `tools/pr-sweep.sh`: lists open PRs on the four repos, classifies each from the policy file, prints class/depth/state; `--merge` merges Class A PRs with an `axle-reviewer[bot]` APPROVED review and Class B PRs with a human APPROVED review through `~/bin/axle-merge`; never Class C, never drafts, never `DIRTY`; `--backlog <list>` accepts the section 6.2 numbers once; nudges drafts idle over 7 days with a comment | Dry run reproduces section 6.1; merges audited in the run log posted to the status note |
| MC12 | axle, fleet | Backlog run (section 6): rebase `fleet#275`, fix the gitleaks check on `fleet#269` and `fleet#226`, rework or close `fleet#263`, close superseded drafts, merge the Class A list, hand the Class B items to Casey as GitHub approvals | Open PR count under 5, all remaining ones with a named owner and next action |
| MC13 | axle | Fleet Operations Guide: "PR conventions" section (M5): one PR per fleet-wide change, daily status batching, release-train PR for pins, single-class runner briefs; `coder-dispatch` skill text names the rule | Guide merged; skill text PR in agent-packs |

### P2 Merge classes in the Control API (refines RS30)

| Card | Repo | What |
|---|---|---|
| MC20 | axle | `services/control-api/src/mergeclasses.js`: load the policy file (from the fleet checkout the Control API already reads, `GET /api/docs?repo=`), classify files, `classOf(repo, files)`, `depthOf(repo, files, hunks)`; unit tests per repo and for mixed PRs; unlisted defaults to B |
| MC21 | axle | `reviews.js`: record `class` and `depth` on the review row (migration); the review body header shows both; `automerge.js` generalised: Class A approve merges after checks on the hub repos too (R5), Class B waits for `review.human-approved` (RS31, RS32), Class C refuses `approve` and always waits for the human row. This repository is excluded from that auto-merge: `REVIEW_AUTO_MERGE` (`controlApi.reviewer.autoMerge`) does not list it. Hub agents (the hub's GitHub App and the hub reviewer) do not merge it to `main`. Until a main ruleset exists, the owner merges green and yellow pull requests there. The maintainer bot may merge a red pull request through the axle-maintainer GitHub App, never as a human account, once every required CI check is green and the branch is up to date, without waiting for a ruleset. The owner still merges a change to a maintainer policy file, an identity, authentication, or delegated-auth change, and a change under .github/workflows. The bot does not approve a pull request, tag a release, change settings, secrets, or visibility, force-push, or bypass branch protection. After the ruleset exists, these classes apply through the ruleset, with no bypass for the hub's GitHub App |
| MC22 | axle | Review any PR (M3): `POST /api/reviews {repo, prNumber}` (hub token, scope `reviews:write`) and a poller on `pulls?state=open` for the allowlisted repos that creates the review row for PRs without one; runner PRs unchanged; self-review refused (R4) |
| MC23 | axle, fleet | Kill switch and red-canary revert (M6): `mergeClasses.enabled` and `revertWindowSeconds` in hub values; after an auto-merged fleet PR that touched `spokes/canary/**` or `spokes/tenant-a-energy/**`, watch the tenant's health for the window and open `revert: <title>` through the runner with a `## REPORT` on the card when it fails |
| MC24 | axle | Audit events: `review.classified {class, depth}`, `review.merged {class, depth}`, `review.reverted`; digest lists merges by class and human decisions per day |

### P3 Review depth (M2)

| Card | Repo | What |
|---|---|---|
| MC30 | axle | Depth 0: hunk-shape matcher for the section 4 patterns; `approve` with `model: none` posted by the reviewer App with the pattern named; tests with a real pin-bump diff and a poisoned one (a pin bump that also edits a value) |
| MC31 | axle, fleet | Depth 1 lane: `review-light` alias on the LiteLLM proxy (fleet `bootstrap/values/llm-proxy.yaml`, Casey applies the key update), `REVIEW_LANES={light, full}` in hub values; the run-turn message carries the lane; the reviewer persona's model per lane comes from the pack's `modelMatrix.lanes` (RS02 rule extended) |
| MC32 | axle | Input caps and generated-content skipping for depth 2; the review body lists skipped files with sizes |

### P4 GitHub controls (Casey; refines RS33)

| Card | Where | What |
|---|---|---|
| MC40 | GitHub org (Casey) | Rulesets on `axle`, `your-org-fleet`, `agent-packs`, `axle-docs`: one approving review required with `axle-reviewer[bot]` counted, the existing required checks, no force-push, linear history; `agent-packs` main protected (casey-actions 21) |
| MC41 | GitHub org (Casey) | Confirm Copilot code review is not enabled by policy for the org; no seats assigned (M7) |

### P5 Soak and metrics (one week after P2)

| Card | Where | What |
|---|---|---|
| MC50 | axle (digest) | Daily digest section "Merges": auto-merges by class and depth, reviewer verdict mix, reverts, human decisions requested and answered, reviewer-lane USD; weekly roll-up |
| MC51 | docs/status | End-of-soak note with the four numbers against targets: human decisions at or under 5/day, kickback rate (`changes` on Class A) under 10%, zero unreverted regressions, reviewer lane at or under 15 USD/day; recommendation on promoting the axle B-list (3.1) to A |

### P6 Documents

| Card | What |
|---|---|
| MC60 | ADR-006 amendment: (3) "exactly one class" becomes "the classes in `policies/merge-classes.yaml`", (4) the roles table rows for docs, plans, pins and code; reviewer-seat PRD 3.4 table replaced by a pointer to section 3 here and 7 by section 4.1; Fleet Operations Guide 1 and 13; wiki page "hub agents and governance" (functional wording only) |

## 6. Backlog on 2026-09-22 (19 open PRs)

### 6.1 Classification

| PR | Class | Depth | State | Action |
|---|---|---|---|---|
| axle#238 canary consolidation plan (docs, tools/migrate) | A | 2 (over 400 lines) | green, no review | merge in the backlog run |
| axle#184 Teams bots plan | A | 2 | green | merge in the backlog run |
| axle#182 spoke-to-hub tickets PRD | A | 2 | green | merge in the backlog run |
| axle#180 PageForge collateral PRD | A | 1 | green | merge in the backlog run |
| axle#179 platform improvement backlog | A | 1 | green | merge in the backlog run |
| axle#170 spoke project workflow plan v1 | A | 1 | green | merge in the backlog run |
| axle#166 spoke project workflow PRD v0.2 | A | 2 | green (2 checks only, older base) | update branch, then merge |
| axle#150 digest 2026-09-21 guide fold | A | 1 | green, reviewer approved | merge in the backlog run |
| axle#236 GitHub EMU SSO PRD (draft) | A | 1 | green, reviewer approved | owner marks ready within 48 h or it is closed by the sweep |
| axle#168 site module plan hub (draft) | A | 1 | green | superseded by the merged `site-module-plan.md` P1/P2 status: close |
| axle#167 site module plan v0.2 domains (draft) | A | 1 | green | fold the v0.2 text into `site-module-plan.md` (its Status row points at #167) as one ready PR, then close #167 |
| axle#165 Auto-Router PRD (draft) | A | 2 | green | owner marks ready within 48 h or it is closed by the sweep |
| fleet#275 canary consolidation docs | A | 1 | DIRTY (conflicts) | rebase onto main, then merge |
| fleet#269 gitleaks finding fix (docs/migration) | A | 1 | gitleaks check failing | make the allowlist entry satisfy the scan (the fix PR fails its own check), then merge |
| fleet#255 hub Planka URL (2 lines, `hub/values.yaml`) | B | 1 | green, reviewer comment | Casey: one GitHub approval, sweep merges (runbook below) |
| fleet#263 promote tenant-a-energy to canary (roster, hub values, bootstrap) | C (touches `bootstrap/**`) | 2 | blocked: `changes requested`, `no-silent-deletions` and `fleet structure` failing | rework by the canary-consolidation session against the two failing checks; Casey's approval of record on the PR |
| fleet#226 email channel (mixed: hub, brightwire, canary, bootstrap) | C (touches `bootstrap/**`) | 2 | gitleaks failing | split: the `bootstrap/**` and `hub/**` part as one PR (Casey approval), the spoke and docs part as another; fix the gitleaks finding (legacy channel ids, see #269) |
| fleet#190 tenant-c Twenty encryption key (draft) | B | 1 | green | stays a draft until the tenant-c cutover step needs it; not idle-closed (label `hold`) |
| axle-docs#7 wiki: Tenant A demo environment | A | 1 | CLEAN, no review (M3 gap) | merge in the backlog run |

### 6.2 The backlog run (MC12)

1. Merging this PR is Casey's approval of record for the Class A PRs above that are green and
   not drafts: `axle#238 #184 #182 #180 #179 #170 #166 #150`, `fleet#275` (after rebase),
   `fleet#269` (after the check passes), `axle-docs#7`. The sweep merges them with
   `tools/pr-sweep.sh --backlog` and posts the run log to a status note.
2. Drafts: `#168` closed as superseded; `#167` folded and closed; `#236` and `#165` get a
   48-hour comment, then close. `fleet#190` holds.
3. Class B and C: `fleet#255` merges on Casey's GitHub approval; `fleet#263` and `fleet#226` are
   reworked and split, then approved by Casey on the PR.
4. Target at the end of the run: at most 4 open PRs, each with an owner and a next action in
   the status note.

### 6.3 Casey's part

Before merging this PR: nothing.

After merging this PR (one line each; the sweep does the rest):

```
gh pr review 255 --repo your-org/fleet-repo --approve --body "## DECISION approve — Class B, hub Planka URL"
```

Then, when `fleet#263` and the split of `fleet#226` come back green, the same line with their
numbers. Branch protection (MC40) is the existing casey-actions item 21 and Soon item 4; the
fleet PR alongside this one adds the ruleset one-liners.

## 7. Cost, metrics and risks

### 7.1 Run cost

Section 4.1: 2 to 5 USD/day for the reviewer lane at 130 PRs/day with every PR reviewed, at the
measured 0.02 to 0.04 USD per gemini-2.5-pro review, and 0 USD for Copilot.

### 7.2 Metrics (P5)

Human decisions per day (target at or under 5), Class A kickback rate (under 10%), reverts
(zero unreverted), reviewer lane USD/day (at or under 15), open PR count (under 10) and median
PR age (under 24 h).

### 7.3 Risks

| Risk | Mitigation |
|---|---|
| A path-class mistake lets a risky change into Class A | Unlisted paths default to B; core list only widens by ADR; mixed PRs take the highest class; weekly review of the class file in P5; kill switch per repo |
| Depth 0 approves a poisoned pin bump | Hunk-shape match, not path match alone; a bump that also changes any other line is depth 2; CI still gates; canary revert window |
| The interim sweep re-creates "coordinator merges everything" | It merges only under the class file, only with a recorded approval (reviewer or human), logs every merge to a status note, and is retired by MC21; the backlog exception is a one-time list named in this PR |
| Reviewer approves on the light lane what it should have kicked back | Light lane only for docs and small non-code diffs; kickback rate tracked; lane per class is a config knob |
| Batching hides a bad change among good ones | Release-train PRs list each pin with its source PR; revert is per train; canary first still applies |

## 8. Open questions

| # | Question | Proposed |
|---|---|---|
| O1 | Should `spokes/example/**` move to Class A once the Brightwire cutover is done? | Revisit at the P5 soak note |
| O2 | Is 400 changed lines the right depth-1 ceiling for docs? | Yes for v0.1; MC01 reports the distribution |
| O3 | Do depth-0 approvals need a distinct GitHub label so they are visible in the PR list? | Yes: `merge:depth-0` label set by the Control API |

## Change log

- v0.4 (2026-10-21): section 3.3 class A matches skills at any depth (`**/skills/**`) and skill eval
  fixtures (`**/fixtures/*.eval.yaml`), mirroring the fleet `policies/merge-classes.yaml` change.

- v0.3 (2026-10-08): section 4.2 records the spoke toolFilter hunk a tool-grant opens and the fleet
  `spoke-tool-filter` depth-0 pattern still required. The fleet policy files are not edited from axle.
- v0.2 (2026-09-22, 23:00 UTC): adopted; P0 measured (MC01 class/depth shares, MC02 0.02 to 0.04 USD per
  review, MC03 App merge confirmed on all four repos by the backlog run); 4.1 rewritten from measurements;
  casey-actions item renumbered 23 -> 25 (two items had carried 23); backlog run log in
  `docs/status/2026-09-22-merge-classes-backlog.md`.
- v0.1 (2026-09-22): first version from Casey's 2026-09-22 asks: too many PRs to merge by hand,
  the reviewer should merge some; Copilot review cost. Backlog snapshot taken 21:30 UTC.
