# Pulse request-publish calls promote-current-dev: implementation plan

| Field | Value |
|---|---|
| Status | draft (P0 research) |
| Author | Carlos — Chief of Staff (`main`) |
| Reviewer(s) | Gabriela — Reviewer (routine `docs/**`); Casey marks the pull request ready |
| PRD | none: one behavior change on an existing path, plus three corrections from the 2026-11-02 publish log. Sibling of `docs/plan/pulse-website-review-plan.md`. |
| Date | 2026-11-02 |
| Cost estimate | dev: 55 USD LLM (guess) and 9 human hours · run: 0 USD/month (section 7) |

## 1. Summary

A publisher who has reviewed the public dev site cannot press Request publish while that build is still a preview. The control stays disabled and says to merge first, which today means asking a spoke agent. The Control API already has promote-current-dev: the exact commit the dev site serves, a promotion pull request when that commit is ahead of main, a merge only when checks are green and a non-author source review has approved, then one needs-human site-publish for the merge commit. Production approval stays a separate Pulse confirmation.

This plan wires Request publish to that path and returns the pull request immediately instead of blocking for the check wait. It also corrects three behaviors the 2026-11-02 publish log exposed: a publisher withdraw is labeled a hub refusal, the page shows only one waiting publish so an already-live row fills the slot, and the disabled control does not say how the preview compares with main or what the dev checks found. The hold on implementation is lifted: the spoke website publish that was in flight on 2026-11-02 is live. This pull request remains the plan only.

## 2. Current state (verified)

| Area | Today | Source |
|---|---|---|
| Request publish control | Disabled, with a reason, when `candidate.onMain` is false. The reason names the short sha and the preview ref and says to merge first. It does not say ahead, behind, or diverged. | `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` (`offMainReason`, `requestPublishBlock`) |
| Request route | `POST /api/website/request` files a site-publish for the dev manifest sha. It checks the role and a waiting request. It does not read `candidate.onMain`. | `brightwire-ai/axle:services/pulse/app/api/website/request/route.ts` |
| promote-current-dev | Body-less `POST /api/tenants/:slug/site-promote`. On main, files one needs-human site-publish. Ahead of main, opens `site-promote/<slug>-<sha10>`, merges only through `promotionMergeGate`, then files one needs-human site-publish for the merge sha. Diverged is refused. Channel is `promote`. The check wait defaults to 600 seconds inside the call. | `brightwire-ai/axle:services/control-api/src/sitepromote.js`; `brightwire-ai/axle:services/control-api/src/app.js` |
| Pulse client | No call to that route. A search of `services/pulse` for the module name returned no hits. | `brightwire-ai/axle:services/pulse/lib/control-api.ts` |
| One waiting row | Site review keeps rows in `open`, `needs-human`, or `approved`, then shows the one whose sha matches the dev build, otherwise the first open row. The page renders that one `pending`. | `brightwire-ai/axle:services/control-api/src/sitereview.js`; `brightwire-ai/axle:services/pulse/app/website/website-review.tsx` |
| Already-live row still occupies the slot | On 2026-11-02 a publisher withdrew the row the page was showing. The slot filled with an older needs-human row for a sha that already had an applied site-publish. The page looked unchanged. | operator `GET /api/requests?kind=site-publish` and `GET /api/tenants/<slug>/site-review`, 2026-11-02 |
| Withdraw copy | Every `rejected` row has outcome `Refused by Hub Admin.` A publisher withdraw sets `approval.decision` to `withdrawn` and a decision note, and the outcome sentence does not change. Pulse maps every rejected row to the badge `changes-requested`. | `brightwire-ai/axle:services/control-api/src/requests.js` (`requestOutcome`); `brightwire-ai/axle:docs/operations/fleet-operations-guide.md`; `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` (`publishState`); the same operator read |
| Compare and checks | Compare returns `ahead`, `behind`, or a diverged status with `aheadBy` and `behindBy`. The dev manifest already carries link, asset, canonical, and `robots.noindexRoutes` checks. The request control shows none of them. On 2026-11-02 the candidate was ahead by 249 and behind by 0, and the dev checks listed noindex routes including the home route. | `GET /api/tenants/<slug>/site-review/compare`; operator site-review, 2026-11-02 |
| Product wiki | Production changes only after a human approves that revision. Spoke users may request. The how-to still says file a publish for a revision on main. | `your-org/axle-docs:wiki/website.md` |
| Open sibling | brightwire-ai/axle#1249 (open, not merged) adds a sha-only form that opens a pull request and stops: no merge, no site-publish. Its sidecar would hide the body-less form from spoke agents. | brightwire-ai/axle#1249 |
| Spoke agents and rejected | Spoke agents treat outcome `Refused by Hub Admin.` as a refusal, and `Closed by Hub Admin, not refused` as not a refusal. A withdraw must not be given the refusal sentence. | `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` |

## 3. P0 preliminary research

### 3.1 Questions the plan depends on

| # | Question | Why it matters | Answer (with source) | Status |
|---|---|---|---|---|
| Q1 | Does a promote path already exist? | Avoid a second merge implementation. | Yes. Pulse does not call it. | answered |
| Q2 | Can the button call today's handler as-is? | The handler waits up to 600 seconds. | No. Return the pull request first and poll a continue step. | answered |
| Q3 | Does promote publish production? | The human gate must stay. | No. It files needs-human and never sets approved. | answered |
| Q4 | What if the preview diverged? | A force-merge would be wrong. | The plan action is refuse. The control shows the reason. | answered |
| Q5 | Who may press it? | Merging main is heavier than filing. | Assumption: the same sessions that may request a publish today. | answered, assumption |
| Q6 | When does code ship? | Casey: after the in-flight publish. | Hold lifted. Site review 2026-11-02 12:27 PM CT shows production built from tag `site-v20261102-1680dc3a`, verify pass, servedSha `1680dc3aa4ca7164dae012b8b45f8095f294e44f`, no noindex routes on prod, nothing pending. Origin: hub ops thread. | answered |
| Q7 | Should a withdraw stop being `rejected`? | Spoke agents key off that status and the outcome sentence. | No new status. `rejected` stays. When `approval.decision` is `withdrawn`, the outcome starts with `Withdrawn by the publisher` and Pulse does not use the changes-requested badge. A hub reject keeps `Refused by Hub Admin.` | answered |
| Q8 | Should an already-live waiting row be auto-rejected? | Auto-reject would repeat the refusal sentence. | No. The picker skips it. The page lists it as already published. The publisher can still withdraw it. | answered |
| Q9 | Should noindex or another check block the merge? | The 2026-11-02 dev checks listed noindex routes. | No. The promote confirmation shows the checks. The publisher decides. Only a diverged compare refuses. | answered |

### 3.2 What was read

- `brightwire-ai/axle:docs/templates/plan-template.md` — required headings.
- `brightwire-ai/axle:services/control-api/src/sitepromote.js` — contract, gate, wait, filing, refusal.
- `brightwire-ai/axle:services/control-api/src/app.js` — the route.
- `brightwire-ai/axle:services/control-api/src/requests.js` — `requestOutcome` for `rejected`.
- `brightwire-ai/axle:services/control-api/src/sitereview.js` — the single pending row.
- `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` — the disable reason, the rejected badge, withdraw versus request.
- `brightwire-ai/axle:services/pulse/app/website/website-review.tsx` — one waiting sentence.
- `brightwire-ai/axle:services/pulse/app/website/review-panel.tsx` — the button.
- `brightwire-ai/axle:services/pulse/app/api/website/request/route.ts` — POST does not check onMain.
- `brightwire-ai/axle:services/pulse/lib/control-api.ts` — no promote helper.
- `brightwire-ai/axle:docs/plan/pulse-website-review-plan.md` — sibling; no mention of this route.
- `brightwire-ai/axle:docs/audits/tenant-d-dev-site-iteration-latency.md` — agents open a pull request into main only when a person asks to promote, and file site-publish only for a sha on main.
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — the rejected outcome sentence.
- `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` — how spoke agents read outcome.
- `your-org/axle-docs:wiki/website.md` — who may request and who approves.
- brightwire-ai/axle#1249 — sha-only form, not merged.
- Operator site-review, compare, and site-publish rows on 2026-11-02.

### 3.3 Findings that change the plan

- Section 4 splits start and continue so the first response is not a 600 second wait.
- Section 4 enforces the off-main rule on the POST route, not only in the panel.
- Section 4 keeps channel `promote` and needs-human so filing is not approval.
- Section 4 replaces the earlier rule that any waiting site-publish blocks until a human withdraws it. An already-live sha does not hold the slot.
- Section 4 does not adopt the sha-only form in brightwire-ai/axle#1249. Pulse calls the merge-and-file behavior.
- Section 4 does not change the generic hub-reject sentence.
- The hold is lifted: the in-flight publish is live (Q6). Implementation units may start once the plan is accepted.

### 3.4 Exit

plan_ok. Q5 is an assumption Casey can overturn without rewriting the rest.

## 4. Target design

1. Dev commit already on main: Request publish files one site-publish, as today. No promotion pull request. The confirmation shows the dev check warnings first.
2. Dev commit ahead of main: the control says the preview is ahead by N and behind by M. Request publish opens the exact-sha promotion pull request and returns its URL. The page polls. When `promotionMergeGate` passes, a continue step merges that sha and files one needs-human site-publish for the merge sha. The page then shows the waiting publish. This step never sets approved. The same confirmation shows link, asset, canonical, and noindex warnings from the dev manifest. Those warnings do not block.
3. Diverged or unknown compare: the control shows that status and the counts when they exist. No branch, no pull request, no site-publish.
4. Waiting publishes: the page lists every open, needs-human, and approved site-publish, with sha and age. The primary row is the one whose sha is the current dev build, when one exists. A row whose sha is already the live release, or which already has an applied site-publish for that sha, is listed as already published and is not the primary row. It does not block Request publish. It is not auto-rejected. The publisher may still withdraw it.
5. A publisher withdraw keeps status `rejected` and `approval.decision` `withdrawn`. The outcome is `Withdrawn by the publisher. Nothing was refused.` Pulse shows a withdrawn badge and the decision note, not changes-requested and not `Refused by Hub Admin.` A hub reject is unchanged.
6. A second continue of an already-merged promotion returns the same site-publish. A red check, a pending check, a draft, or a missing non-author approval leaves the pull request open and returns the gate reason. The page shows that reason. It does not say production is live.

Authorization matches the request route: spoke-user, spoke-admin, or hub-admin. A runtime specialist stays refused. The service token cannot approve the site-publish.

One continue call checks the gate once. The page polls. After pending checks exhaust the existing 600 second budget, continue returns the pending reason and does not merge.

Out of scope: changing the noindex flags on any site, CODEOWNERS changes, weakening the merge gate, auto-approving production, a new spoke-agent phrase, a new request status, auto-rejecting an already-live row, and the sha-only mode in brightwire-ai/axle#1249.

## 5. Work breakdown

| # | Unit | Owner | Depends on | Definition of done | Spoke check | Estimate |
|---|---|---|---|---|---|---|
| 1 | Hold lifted | human (Casey) | plan accepted | The live publish is recorded above (Q6). This pull request does not implement units 2-7. | none: a scheduling hold | 0 |
| 2 | Non-blocking promote | coding runner, then reviewer | 1 | Tests: ahead opens one pull request and returns without the check wait; one continue with a green gate merges that sha and files one needs-human row on channel `promote` that is not applied; a second continue does not file another; diverged creates nothing; red or pending checks leave the pull request open; a specialist is 403. | none: unit tests | 3 h |
| 3 | Server rule | coding runner, then reviewer | 2 | Tests: POST while ahead calls promote start and not create-site-publish; diverged is 409; on main still files a site-publish; decision none stays 403. The response includes compare counts and the dev check warnings for the page to render. | none: route tests | 2 h |
| 4 | Withdraw copy | coding runner, then reviewer | 1 | Tests: a rejected row with `approval.decision` `withdrawn` has outcome starting `Withdrawn by the publisher`; a hub reject is still `Refused by Hub Admin.`; Pulse `publishState` uses a withdrawn badge for the first and `changes-requested` for the second. The spoke request-outcomes skill says the withdrawn sentence is not a refusal. | none: unit tests and a skill paragraph | 2 h |
| 5 | Waiting list | coding runner, then reviewer | 1 | Tests: site review returns every waiting row; an already-applied sha is not `pending` when another row or no row matches the dev sha; the page renders the list and an already-published label; Request publish stays available when the only other row is already live. No row is auto-rejected. | human: Casey, on the Website page, with a fixture or a canary that has an already-applied waiting row and a current dev sha. The old row is listed as already published and is not the only card on the page. | 3 h |
| 6 | Website panel | coding runner, then reviewer | 3, 4, 5 | Tests: ahead shows ahead and behind counts, the pull request link, the gate copy, and the dev check warnings, never a live-production claim; diverged shows diverged; after a site-publish id, the approve gate renders for a publisher. | human: Casey, signed in on a canary Website page, preview ahead of main, not the spoke that just published. Press Request publish. Expect the compare line, the check warnings, a promotion pull request, and no production change until the later Pulse approval. | 3 h |
| 7 | Wiki line | coding runner after 6 is on main | 6 | The website how-to says Request publish on an ahead preview starts the promotion, production still waits for Pulse approval, a withdraw is not a hub refusal, and an already-published waiting row does not hold the slot. | none: wiki text; proof is units 4, 5, and 6 | 1 h |

## 6. Verification and acceptance

- Control API tests cover start, continue, the unchanged merge gate, and a row that is not applied.
- A withdrawn site-publish is distinguishable from a hub refusal in both `outcome` and the Pulse badge.
- An already-applied sha does not occupy `pending` while the current dev sha has no waiting row.
- The off-main control states ahead, behind, or diverged, and the promote confirmation lists the dev manifest checks.
- Pulse tests cover the route and the panel states.
- The canary pull request names the dev sha and is not a model-authored content diff.
- Production changes only after Pulse approval of the merge sha.
- Rollback is a revert of the implementation pull requests. The existing body-less route keeps working. Reverting restores the single `pending` field and the refusal sentence for withdraws.

## 7. Cost estimate

| Kind | Estimate | Basis | Cap |
|---|---|---|---|
| Development | 55 USD LLM and 9 human hours | Guess. Recent draft runners spent 0.05 USD (brightwire-ai/axle#1261), 0.63 USD (brightwire-ai/axle#1255), and 3.47 USD (brightwire-ai/axle#1244). This revision adds the outcome sentence, the waiting list, and the compare line on top of two services plus tests, so the LLM line is padded and labelled a guess. Human hours are review and the canary, not coder time. | 85 USD and 14 hours |
| Run cost | 0 USD/month | No new service. Content-repo checks already exist. | 0 USD |
| Avoided | one spoke-agent turn per promote, and a second withdraw when an old row fills the only slot | Not priced. | |

## 8. Risks, rollback and open questions

| Risk | Likelihood / impact | Mitigation or rollback |
|---|---|---|
| Filing applies production on the open gate | low / high | Channel `promote`, needs-human, test the row is not applied. Revert the implementation pull requests. |
| A large ahead preview merges once one non-author review is green | medium / medium | Do not change the merge gate or CODEOWNERS. Show the compare counts and the pull request before the merge. Refuse a diverged tree. |
| The button waits out the checks | medium / medium | Unit 2 returns the pull request first. |
| Changing the rejected sentence makes spoke agents retry a real refusal | medium / medium | Only the withdrawn decision changes the sentence. Hub reject stays `Refused by Hub Admin.` Unit 4 names that in the spoke skill. |
| Hiding an already-live row drops a real rollback | low / medium | The row stays in the waiting list, labeled already published. It is not deleted. |
| brightwire-ai/axle#1249 removes the body-less route | low / low | Unit 2 keeps an explicit merge-and-file entry for the Website page. |
| Code lands during the in-flight publish | low / high | Unit 1 is the hold. The hold is lifted (Q6). |

Open questions for a human:

- If a spoke-user must not start a merge onto main, say so. Otherwise every session that may request a publish today may start this.
- The hold is lifted: the in-flight website publish is live (Q6). This pull request remains the plan only.

## 9. Sources

- `brightwire-ai/axle:services/control-api/src/sitepromote.js` — promote-current-dev
- `brightwire-ai/axle:services/control-api/src/app.js` — route
- `brightwire-ai/axle:services/control-api/src/requests.js` — rejected outcome
- `brightwire-ai/axle:services/control-api/src/sitereview.js` — single pending row
- `brightwire-ai/axle:services/pulse/lib/website/publish-status.ts` — disable reason and rejected badge
- `brightwire-ai/axle:services/pulse/app/website/website-review.tsx` — one waiting row on the page
- `brightwire-ai/axle:services/pulse/app/website/review-panel.tsx` — button
- `brightwire-ai/axle:services/pulse/app/api/website/request/route.ts` — POST does not check onMain
- `brightwire-ai/axle:services/pulse/lib/control-api.ts` — no promote client
- `brightwire-ai/axle:docs/plan/pulse-website-review-plan.md` — sibling plan
- `brightwire-ai/axle:docs/audits/tenant-d-dev-site-iteration-latency.md` — when agents promote
- `brightwire-ai/axle:docs/operations/fleet-operations-guide.md` — rejected outcome sentence
- `brightwire-ai/axle:docs/skills/spoke/request-outcomes/SKILL.md` — how agents read outcome
- `brightwire-ai/axle:docs/templates/plan-template.md` — headings
- `your-org/axle-docs:wiki/website.md` — who requests and who approves
- brightwire-ai/axle#1249 — open sha-only form
- brightwire-ai/axle#1244, brightwire-ai/axle#1255, brightwire-ai/axle#1261 — spend samples
- Operator site-review, compare, and site-publish reads, 2026-11-02
- Site review 2026-11-02 12:27 PM CT — tag `site-v20261102-1680dc3a`, servedSha `1680dc3aa4ca7164dae012b8b45f8095f294e44f`, verify pass, no noindex routes on prod, nothing pending. Origin: hub ops thread.

## Implementation status

- 2026-11-02 — plan drafted (P0 research phase). Implementation not started.
- 2026-11-02 — revision: withdraw copy, waiting list, and compare plus check warnings added. Implementation not started.
- 2026-11-02 — review c7c32d3a reverted that revision; this revision restores the three improvements. The hold is lifted (Q6). Implementation not started.
