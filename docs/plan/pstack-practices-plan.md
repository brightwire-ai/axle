# Adopt pstack engineering practices: implementation plan

| Field | Value |
|---|---|
| Status | draft (revised after the 2026-12-01 review) |
| Author | Carlos — Chief of Staff (main) |
| Reviewer(s) | reviewer persona; a human merges this pull request |
| PRD | none: practice adoption into existing skills, not a new product |
| Date | 2026-12-01 |
| Cost estimate | dev: plan runners reported spendUsd 0; later units guessed at USD 23 · run: USD 0-20/month (section 7) |

## 1. Summary

Adapt a short list of engineering practices from the public Cursor plugin pstack into the skills and seat files Axle already runs. A coding brief names one playbook. A bug fix starts from a failing check, or from a recorded repro, or from a stated reason there is no automated repro. A feature names its data shape before code. A refactor keeps current checks green. A review counts only evidence that was opened. A repeated mistake becomes one draft fix plus one fixture, preferring architecture, types, lint, or CI over a docs-only change. Babysit stops at merge-ready.

The audience is every engineering seat, the reviewer seat, and coding runners, on spokes that exist now and spokes created later. Spoke-base ships the skill and the default SOUL lines. Hub and hub-customer keep their own SOUL copies, so those lines are in the hub pin. The real gate is a Control API refusal of every pull-request runner POST that has no Class line or no valid Playbook line. This does not install the plugin, does not copy its text, does not add a persona, and does not let a runner merge or mark a pull request ready.

Casey asked for the practices in fleet-health on 2026-11-30, and on 2026-12-01 asked that existing and future spoke agents get the same dispatch rules. The hub-admin assistant said to add the SOUL lines and the ten coder-dispatch rules on this draft. The screenshot on the first post is still unseen.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| pstack | Public plugin. README blob cbf5488cea9f3bfd850f9bee6afdfab6eb01ebba (28650 bytes), MIT, copyright 2026 Lauren Tan. Not vendored. | Public README and LICENSE, fetched 2026-11-30 |
| Playbook bodies | bug-fix, feature, refactoring, babysit, and opening-a-pr were read in full on 2026-11-30. Keep or drop is section 4. | Those five public files under pstack/skills/poteto-mode/playbooks |
| Hub compose | hub/pack.yaml on main says extends spoke-base. inherit.skills is an explicit list and already names card-execute, coder-dispatch, critical-review, and delegation-tiers. A new skill name is not on a hub seat until that list, and the engineering skills list, name it. | your-org/packs-repo:hub/pack.yaml (version 0.3.89), read for the add7e97 revision |
| Dispatch skill | coder-dispatch 1.4.1. The body starts with Class. A brief missing OWNS or ACCEPTANCE is not dispatched. One resubmit, then Blockers. The skill still says task.kind llm is a planned widening. Live jobs already report Runner report (llm). The runner never merges. | your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md; brightwire-ai/axle#1521; brightwire-ai/axle#1545 |
| Dispatch fixture | spoke-base/fixtures/coder-dispatch.eval.yaml already exists (static skillMarkers). It has no playbook, waiver, or data-shape case. The skill directory itself contains only SKILL.md. | your-org/packs-repo:spoke-base/fixtures/coder-dispatch.eval.yaml, read 2026-12-01 |
| Engineering SOUL | Three copies, not one inherited file. spoke-base heading is How you act. Hub and hub-customer headings are How you act (Axle). None of the five dispatch lines are there. | your-org/packs-repo:spoke-base/defaults/personas/engineering/SOUL.md; hub/defaults/personas/engineering/SOUL.md; hub-customer/defaults/personas/engineering/SOUL.md |
| Reviewer SOUL | Three copies. spoke-base already says a criterion passes only when evidence was opened. Hub and hub-customer use How you act (Axle). None of them say a finding must cite a command, a diff line, or a link. | spoke-base, hub, and hub-customer defaults/personas/reviewer/SOUL.md |
| Work card | One card, cold brief, stay inside OWNS and BUDGET, exit with a REPORT that points at evidence. The author does not move the card to Done. | your-org/packs-repo:spoke-base/skills/card-execute/SKILL.md |
| Review | Different model family, never edits, opens every evidence pointer. Code mode already says tests are written first per the plan. | your-org/packs-repo:spoke-base/skills/critical-review/SKILL.md |
| Lessons | Weekly dry run. Eligible at recurrence 2 or more, two spokes, or label promote. One draft PR, one artefact, one fixture, cap 5, never merges, never bumps a pack. | your-org/packs-repo:hub/skills/lesson-distiller/SKILL.md |
| Runner create | Coding briefs are POSTed two ways: the spoke runner create route and hub POST /api/runners. The create module is services/control-api/src/runners.js. This pass did not line-read that file. No Playbook check exists in a search of that tree. | coder-dispatch SKILL.md; hub engineering SOUL.md; brightwire-ai/axle:services/control-api/src/runners.js (tree, 2026-12-01) |
| Merge | Unlisted paths default to b. The template's generated class block is empty, so this file does not name services/control-api. Class a merges on reviewer approve plus green checks. Class core: the reviewer may not approve. Hub-admin policy: class a auto when green, class b and core ask. | brightwire-ai/axle:fleet-template/policies/merge-classes.yaml, read 2026-12-01; brightwire-ai/axle:fleet-template/policies/hub-admin.yaml |
| Plan index | docs/README.md already links the plan folder. A new plan file does not need its own index row. | brightwire-ai/axle:docs/README.md |
| This draft | Pull request 1575. Previous head 47f044715cdb4bf5bc940422013589ec46e49ac2. Runners 96b5effd and 72cb178b each reported spendUsd 0 and keySpendUsd 0. | Control API |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Image or public repo? | The seat cannot open the image. | The GitHub tree is the source. Screenshot-only practices stay out until Casey pastes them. | answered |
| Q2 | Vendor the plugin? | Cursor commands and an overnight merge do not fit. | No. MIT would allow a copy. We rewrite. Confirmed 2026-11-30: no catalogue change and no autopilot merge. | answered |
| Q3 | Are LLM coder runs real? | The playbook line has to be in a body the runner reads. | axle#1521 and axle#1545 already carry Runner report (llm). The stale sentence is corrected inside unit 7, not as its own pull request. | answered |
| Q4 | Where do repeated corrections go? | A second queue would duplicate lessons. | lesson-distiller. This plan only adds the enforcement order. | answered |
| Q5 | Do hub seats load spoke-base skills? | The new skill has to be reachable. | Yes for names already on inherit.skills. A new file is not inherited until its name is added. That line ships in the hub pin with unit 4. | answered |
| Q6 | Where do the short rules live? | Skill text is not on every turn, and runners do not read SOUL. | Five lines in each engineering SOUL, one line in each reviewer SOUL, the full rules in coder-dispatch 1.5.0, and a Control API refusal of every pull-request runner POST that lacks Class or a valid Playbook. Hub-admin assistant, 2026-12-01. | answered |

### 3.2 What was read

- Public README blob cbf5488cea9f3bfd850f9bee6afdfab6eb01ebba. The first fetch stopped at 20000 of 28650 bytes. The five playbook files were then read in full.
- Public playbooks bug-fix.md, feature.md, refactoring.md, babysit.md, opening-a-pr.md. Fetched 2026-11-30, none truncated.
- Public LICENSE. MIT, copyright 2026 Lauren Tan.
- your-org/packs-repo:hub/pack.yaml for the add7e97 revision. extends spoke-base. inherit.skills is explicit. Not re-read on 2026-12-01.
- your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md at main on 2026-12-01. Version 1.4.1.
- your-org/packs-repo:spoke-base/fixtures/coder-dispatch.eval.yaml at main on 2026-12-01.
- The six SOUL files named in section 2, read 2026-12-01.
- brightwire-ai/axle:docs/README.md. The plan folder is already in the tree index.
- brightwire-ai/axle:docs/plan/pstack-practices-plan.md at 47f0447. The draft this revision replaces.
- brightwire-ai/axle:fleet-template/policies/merge-classes.yaml, read 2026-12-01. Unlisted defaults to b. The generated block is empty.
- brightwire-ai/axle:fleet-template/policies/hub-admin.yaml. class a auto when green; class b and core ask.
- Runner 96b5effd and runner 72cb178b. Both result.spendUsd 0 and keySpendUsd 0.
- Directory listings: spoke-base/skills/coder-dispatch (SKILL.md only), services/control-api/src (runners.js present).
- your-org/packs-repo:tenants/tenant-c/defaults/personas/engineering/SOUL.md and reviewer/SOUL.md, read 2026-12-01. Both have a How you act heading.

Not read, and not treated as fact: the other 17 playbook bodies, the body of runners.js, spoke-base/pack.yaml, lesson-capture, the product wiki, a live generated merge-class block beyond the template, the Tenant D SOUL bodies.

### 3.3 Findings that change the plan

- Section 4 records keep or drop from the five playbook bodies, not from the README index.
- extends spoke-base does not mean every new file appears on the hub. Unit 1 adds the new skill name to inherit.skills and to the engineering skills list. That line ships in the hub pin, with unit 4.
- coder-dispatch is already one inherited skill at version 1.4.1. Unit 7 bumps it to 1.5.0. Units 2 and 5 from add7e97 would have edited that same file, so they are folded into unit 7. Unit 7 does not depend on unit 1.
- The eval fixture already exists. Unit 7 adds cases. It does not create a second fixture path.
- Engineering and reviewer SOUL text is copied per pack. Unit 6 edits six shared files. Unit 11 edits the two Tenant C copies. Tenant D is a hand-off.
- The failing-check gate has a waiver. critical-review checks the reason.
- Babysit stops at merge-ready. It does not merge and does not mark ready.
- docs/README.md already indexes plan/. No index edit.
- The template merge-class file does not list services/control-api. Unit 8 is still a human merge, and the reviewer does not approve it. This plan does not edit the policy file.
- Every pullRequest true runner POST needs Class and a valid Playbook. Leaving Class out does not skip the check.
- This plan's own runners reported spend 0. Section 7 uses that figure and does not pretend later runs are free.

### 3.4 Exit

plan_revise, applied in this file. Screenshot-only practices remain out of scope.

## 4. Target design

A coding brief names one playbook. The words are Axle's. One origin line credits pstack (MIT, Lauren Tan, 2026) and links the public tree. No paragraph is copied. No Cursor model id appears. No model name appears in a brief. The brief carries tier only.

### 4.1 Keep or drop

Keep or drop, from the files read on 2026-11-30:

Bug fix. Keep: reproduce before the patch; rule out causes with runtime evidence; ship the smallest change the evidence supports; verify on the same surface; when a cheap local test exists, the failing check lands in git before the fix. Drop: a named subagent model, Cursor loop, and an architect or interrogate fan-out. Waiver, required: the brief may say repro: recorded, plus a link, or no-automated-repro, plus a reason. A missing check with neither is not dispatched.

Feature. Keep: trace the affected code; name the data shape before anyone writes logic; shared writes stay one card; disjoint work is separate cards; verify on the real surface; small ordered commits. Drop: the arena, the four-item throughput ritual, a named model, and a contested-design interrogate step.

Refactor. Keep: pin current behavior with a test, snapshot, or recorded baseline before structure moves; typecheck alone is not a pin; subtract dead code before adding shape; each step keeps the pin green; a revealed bug or feature is split out, not folded in. Drop: the named principle-skill calls, a named model, and a subjective reader-load revert rule. Reader load stays a non-blocking note.

Babysit. Keep: one pull request at a time; declare the mode in the first line (drive to merge-ready, threads only, or one status check); order is conflicts, then review threads, then CI; a conflict is reported, not force-pushed; a flake gets one fresh run; only the diff's own failures get a commit. Drop: gh, Origin, Graphite, a watch script, and Bugbot reply commands. The runner does not merge and does not mark the pull request ready. It hands the merge-ready pull request to the person hub-admin.yaml requires to be asked. The runner is not that person.

Opening a pull request. Keep: small ordered commits; a conventional title; a short body with why, what changed, scope, tradeoffs, blast radius, and verification; opening the pull request does not start babysit. Drop: a worktree requirement, a deslop command, and opening ready (draft false). Axle stays draft until the class rule or a human marks it ready. The runner does not mark it ready.

Investigation stays the read-only playbook from the first draft. It was not one of the five files in this pass, and it still writes nothing. It is not a Playbook value. The dispatch values are only bug-fix, feature, refactor, and babysit.

Not adopted: installing pstack, Cursor model names, autopilot merge, several writers on one file, new personas, worktree cleanup, a webhook UI.

### 4.2 Seat lines

Insert these five bullets under the engineering How you act heading in spoke-base, hub, and hub-customer. Do not edit AGENTS.md.

- Bug fix: the brief includes a failing check first, or a recorded repro, or a stated reason there's no automated repro.
- Feature: the brief names the data shape before any code.
- Refactor: current checks stay green, with no behavior change.
- Babysit stops at merge-ready. Never mark ready, never merge.
- Repeated mistake: fix it in architecture, types, lint or CI. A MEMORY note alone isn't enough.

Insert this one bullet under the reviewer How you act heading in the same three packs. Do not remove the existing opened-evidence bullet.

- A finding counts only if it cites a command, a diff line or a link.

### 4.3 coder-dispatch 1.5.0

After the Class line, the body says Playbook: bug-fix, feature, refactor, or babysit. A brief without one is not dispatched. The ten rules:

1. Name a playbook, as above.
2. Bug fix: ACCEPTANCE starts with the failing command, or the waiver (repro: recorded, plus a link, or no-automated-repro, plus a reason). The runner's first commit adds the failing test.
3. Feature: a DATA SHAPE section (types or schema) comes before any ops.
4. Refactor: acceptance lists the current checks that must stay green, with no behavior change.
5. Blast radius: the brief lists the callers of each OWNS file (from repo_search) and the check that proves they still work. A guess does not count.
6. Prove one runner before running several. Do not run dependent cards in parallel. Fan out on a board only after its first runner has passed review.
7. Evidence: the runner report carries the commands it ran and links to their output. The reviewer counts a finding only if it cites a command, a diff line, or a link.
8. A repeated failure becomes a rule. Keep the one resubmit. If the same failure happens a second time, it goes to the lessons loop as a fix in lint, types, or CI, not a longer brief.
9. Babysit updates the existing pull request (pr in SCOPE) and stops at merge-ready. It never marks ready and never merges.
10. No model names in briefs. Only tier. Model choice stays with Miguel.

The same diff deletes the sentence that calls task.kind llm a planned widening, because axle#1521 and axle#1545 already report an llm coder. Nothing else in that sentence's neighborhood changes.

### 4.4 The API gate

Every runner POST with pullRequest true is refused before a job exists when the body has no Class line, or when Playbook is missing or not one of bug-fix, feature, refactor, or babysit. Leaving Class out does not skip the check. A bug-fix brief is also refused when ACCEPTANCE does not start with a failing command or a waiver. This covers the spoke runner create route and hub POST /api/runners.

A preview push is pullRequest false, so this check does not apply. A dispatch that does not open a pull request is also unchanged. A plan-document run that does open a pull request is in scope: once unit 8 is deployed, that brief needs Class and Playbook or it gets no job. This plan does not edit the plan-document skill.

Layering elsewhere: no chart and no catalogue change. Agents act through the Control API and pull requests.

## 5. Work breakdown

Merge class is named from the template default: unlisted paths are b, so a human merges, except unit 8, which the review classed core. The template's generated block does not list these paths. Class tokens below are for the runner and the reviewer. Chat says red, yellow, or green.

Units 2 and 5 from add7e97 are folded into unit 7. Two units must not own coder-dispatch/SKILL.md. Unit 7 does not depend on unit 1, so those two can be written in parallel. Implementation still starts with unit 7 alone, and units 1, 3, 4, and 6 wait until that pull request passes review. The old pins unit is now unit 9. The 30-day check is now unit 10. Unit 11 is the Tenant C copy. Tenant D is not a hub pull request.

| # | Unit | Class and who merges | Depends on | Definition of done | Check | Estimate |
|---|---|---|---|---|---|---|
| 0 | Read the five playbook files and record keep or drop. | b, human. Done in the add7e97 revision. | none | Section 4 cites the five files and a keep or drop for each step group. | none: research is in this file | USD 0 |
| 1 | Add spoke-base/skills/engineering-playbooks/SKILL.md and one fixture. Six playbooks from section 4.1, the waiver, the MIT origin line, and no Cursor model id. Also add the skill name to hub/pack.yaml inherit.skills and to the engineering skills list. | b, human. Spoke-base file in the spoke-base pin. The two hub/pack.yaml lines ship in the hub pin with unit 4. | 0 | Fixture green. Diff is the skill, its fixture, and those two name lines. | none until the pins | USD 3 guess |
| 2 | Folded into unit 7. No file of its own. | n/a | 7 | The 1.5.0 list includes the old dispatch gate. | none | USD 0 |
| 3 | critical-review code mode. A blocking finding with no opened command, diff line, or link is missing-evidence. A no-automated-repro line is missing-evidence when the reason is empty or not opened. The reviewer does not merge this pull request. | b, human, not the reviewer. Spoke-base pin with units 1 and 7. | 1 | Fixture green. The new sentences are the only behavior change. | none: the fixture is the check | USD 3 guess |
| 4 | lesson-distiller: prefer architecture, types, lint, or CI before a docs-only change. Cap 5, draft only, one artefact, one fixture, no pack bump. | b, human. Its own hub-pack release and pin. | none | Fixture: a docs-only proposal says why a higher level does not fit. | none: hub cron | USD 3 guess |
| 5 | Folded into unit 7. No file of its own. | n/a | 7 | The 1.5.0 diff replaces the planned-widening sentence. | none | USD 0 |
| 6 | SOUL lines from section 4.2. Five engineering bullets and one reviewer bullet, in spoke-base, hub, and hub-customer. No AGENTS.md edit. | b, human, not the reviewer. Spoke-base files in the spoke-base pin. Hub and hub-customer files in the unit 4 hub pin. | 0 | Diff is those six files, and each new line is present once. | none until the pins | USD 3 guess |
| 7 | coder-dispatch 1.5.0. Section 4.3 in the skill, version metadata 1.4.1 to 1.5.0, and the planned-widening sentence removed. Add four cases to spoke-base/fixtures/coder-dispatch.eval.yaml: missing playbook, missing failing command, valid waiver, missing data shape. | b, human. Spoke-base pin with units 1, 3, and 6. | none | Existing cases still match. The four new cases match the new markers. Diff is the skill and that fixture. | Dry-run in unit 9 | USD 4 guess |
| 8 | Control API refusal from section 4.4, in runners.js, with tests under services/control-api/test. Read card-dispatch.js before editing, and cover it only if that path builds the same body. Do not edit merge-classes.yaml. Tests cover a pullRequest true POST with no Class line, and one with Class but no valid Playbook. | core, human. The reviewer does not approve. Own pull request. Not a pack pin. Starts only after this plan's pull request has merged. | 7 | A pullRequest true POST with no Class line creates no job. A pullRequest true POST with Class but no valid Playbook creates no job. A bug-fix brief with Class, Playbook, and a failing command or a waiver is accepted. A pullRequest false preview push is unchanged. | The refused POSTs in unit 9 | USD 5 guess |
| 9 | Pins and proof. One spoke-base pin for units 1, 3, 6 (spoke-base SOUL only), and 7. One hub pin for unit 4, the unit 1 name lines, and unit 6's hub and hub-customer SOUL files. Owner of both pin pull requests: the hub-admin assistant, who merges them once they are green. After unit 8 is deployed: dispatch one throwaway bug-fix card and do not merge it. Its body must contain Playbook bug-fix and the failing command or a waiver. Two more pullRequest true POSTs must be refused before a job exists: one with no Class line, and one with Class but no valid Playbook. A pullRequest false preview push must still be accepted. Then one canary spoke check that the skill answers with bug-fix and a failing check or a recorded repro first. | Fleet pins follow hub-admin.yaml. The assistant merges them when green. Unit 8 stays a separate human merge. | 1, 3, 4, 6, 7, 8 | Both pins merged. Dry-run body quoted on the card. Both refused POSTs quoted. Preview push still accepted. Canary reply matches. The throwaway pull request is closed unmerged. | Canary persona main, read-only. Customer spokes: no. | human, under USD 1 for the check |
| 10 | 30 days after unit 9. Measure the share of bug-fix pull requests whose first commit adds a failing test, and the share of review findings marked missing-evidence. If either share is low, the follow-up is a CI check that a runner pull request body names a playbook. Not more skill text. | b if a CI pull request is opened. No pull request in this plan. | 9 | A short note with both shares and the decision. | none | human read |
| 11 | Copy the six section 4.2 bullets into Tenant C's own SOUL files: tenants/tenant-c/defaults/personas/engineering/SOUL.md under How you act, and tenants/tenant-c/defaults/personas/reviewer/SOUL.md under How you act. Do not edit Tenant D from the hub. | b, human. Next Tenant C pack pin. Not the spoke-base pin and not the hub pin. Owner of that pin pull request: the hub-admin assistant, who merges it once green. | 6 | Diff is those two files, and each new line is present once. | none: the pin is the delivery | USD 2 guess |

Tenant D ships its own copies at tenants/tenant-d/defaults/personas/engineering/SOUL.md and tenants/tenant-d/defaults/personas/reviewer/SOUL.md. A hub runner does not edit them. The same six bullets go to the Tenant D VM hub-admin assistant. Source: the 2026-12-01 review. This pass did not find a separate written rule file.

## 6. Verification and acceptance

- This file is the only change on pull request 1575.
- Section 4.1 has a keep or drop for each of the five playbooks read in full.
- Q5 cites extends spoke-base and the explicit inherit list. It is not left as a canary unknown.
- Unit 6 names the six SOUL files and does not name AGENTS.md.
- Unit 7 names coder-dispatch 1.5.0, the ten rules, and the four fixture cases in the existing eval file. It does not depend on unit 1.
- Unit 8 refuses every pullRequest true POST that lacks a Class line or a valid Playbook line. A pullRequest false preview push is out of that check. The reviewer does not approve that pull request.
- Unit 11 names the two Tenant C SOUL files. Tenant D is a hand-off, not a hub pull request.
- Units 2 and 5 own no file.
- Unit 9 has two pins. Spoke-base carries units 1, 3, 6 (spoke-base only), and 7. The hub pin carries unit 4, the unit 1 name lines, and the hub and hub-customer SOUL lines.
- Section 7 records spendUsd 0 for runners 96b5effd and 72cb178b.
- docs/README.md already links the plan folder. No index edit.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Plan runners so far | USD 0 reported | Runner 96b5effd at 2026-11-30T17:08:59Z and runner 72cb178b at 2026-11-30T17:26:20Z. Both result.spendUsd 0 and keySpendUsd 0. The record may be unmetered. Do not treat 0 as the price of a later run. | n/a |
| Later development (LLM) | USD 23 guess | Units 1, 3, 4, and 6 at USD 3 each, unit 7 at USD 4, unit 8 at USD 5, unit 11 at USD 2. Units 2 and 5 are folded in, so they add nothing. Not based on axle#1370. | USD 35 |
| Development (human) | 4 hours | Read this revision, review the skill and SOUL drafts, merge two pins and the core pull request. | 4 hours |
| Run cost (monthly) | USD 0-20 | No new service. Spoke checks about USD 0.02-0.40 a turn. The USD 20 is a guess for longer briefs. | USD 30 |
| Cost avoided | no overnight merge | Autopilot stays out. No dollar baseline. | n/a |

The new development guess is above the USD 20 cap in the add7e97 draft. The cap moves to USD 35, which is about 1.5 times the guess. A month over the run cap stops further skill edits until a person raises the cap.

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Skill text is copied from pstack | medium / medium | Rewrite. Revert the packs pull request. |
| Someone adds an overnight merge | low / high | Section 4 forbids it. The runner does not merge or mark ready. |
| The new skill is not on the hub inherit list | medium / medium | Unit 1 names the two lines. Unit 9's dry-run fails if the body has no Playbook line. |
| A tenant ships its own SOUL and never sees unit 6 | medium / medium | Unit 11 copies the six bullets into the Tenant C files. Tenant D is handed to that spoke's hub-admin assistant, not edited here. A spoke that only inherits spoke-base gets unit 6. |
| Unit 8 refuses a plan-document pull request | medium / medium | Section 4.4 says a pullRequest true POST needs Class and Playbook. Preview pushes and dispatches that do not open a pull request stay exempt. plan-document itself is not edited in these units. |
| The empty merge-class block means unit 8 is scored b | medium / low | The brief still says a human merges and the reviewer does not approve. This plan does not edit the policy file. |
| spendUsd 0 hides real cost | medium / low | Section 7 says the figure may be unmetered. The cap still applies to later guesses. |
| The unseen image had more practices | medium / low | Out of scope until pasted. |

Decisions recorded from review:

1. No model-catalogue change and no autopilot merge. Confirmed 2026-11-30.
2. The screenshot is still unseen. Casey can paste it. It is not in these units.
3. The hub-admin assistant merges the fleet pin pull requests once they are green. This plan's own pull request stays a human merge.
4. On 2026-12-01 the dispatch rules go in coder-dispatch, the short lines go in the three shared SOUL copies plus Tenant C's own copies, and every pull-request runner POST needs Class and a valid Playbook. Tenant D's copies are not a hub pull request.

No question is blocking this revision.

## 9. Sources

- Public playbooks bug-fix.md, feature.md, refactoring.md, babysit.md, opening-a-pr.md, read in full 2026-11-30. https://github.com/cursor/plugins/tree/main/pstack
- Public README blob cbf5488cea9f3bfd850f9bee6afdfab6eb01ebba and LICENSE
- your-org/packs-repo:hub/pack.yaml — extends spoke-base; inherit.skills list
- your-org/packs-repo:spoke-base/skills/coder-dispatch/SKILL.md — version 1.4.1
- your-org/packs-repo:spoke-base/fixtures/coder-dispatch.eval.yaml
- your-org/packs-repo engineering and reviewer SOUL.md under spoke-base/defaults/personas, hub/defaults/personas, and hub-customer/defaults/personas
- your-org/packs-repo:tenants/tenant-c/defaults/personas/engineering/SOUL.md
- your-org/packs-repo:tenants/tenant-c/defaults/personas/reviewer/SOUL.md
- brightwire-ai/axle:services/control-api/src/runners.js — create module, not line-read
- brightwire-ai/axle:docs/README.md — plan folder already indexed
- brightwire-ai/axle:docs/templates/plan-template.md
- brightwire-ai/axle:fleet-template/policies/merge-classes.yaml — unlisted b; generated block empty
- brightwire-ai/axle:fleet-template/policies/hub-admin.yaml
- brightwire-ai/axle#1521 and brightwire-ai/axle#1545 — llm runner reports
- brightwire-ai/axle#1575 — this draft, previous head 47f0447
- Runners 96b5effd and 72cb178b — spendUsd 0
- your-org/packs-repo spoke-base skills card-execute, critical-review, delegation-tiers
- your-org/packs-repo:hub/skills/lesson-distiller/SKILL.md
- your-org/packs-repo:hub/skills/spoke-acceptance-test/SKILL.md

## Implementation status

- 2026-11-30 — first draft, pull request 1575, commit b022c4d, runner 96b5effd, reported spend 0.
- 2026-11-30 — revised after review on the same branch, commit add7e97, runner 72cb178b, reported spend 0.
- 2026-12-01 — units 6, 7, and 8 added at 47f0447. Old pins unit moved to 9. Old 30-day check moved to 10. Units 2 and 5 folded into unit 7.
- 2026-12-01 — second review: unit 8 covers every pullRequest true POST, unit 7 no longer depends on unit 1, and unit 11 is the Tenant C SOUL copy.
