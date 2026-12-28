# PageForge 2.0 approach audit

| Field | Value |
|---|---|
| Date | 2026-11-19 |
| For | Casey |
| Status | Decided 2026-11-19. This file is the only change. No code, no flag, no fleet pin |
| Question | Can this design, with agents, produce a high-quality marketing asset, how would we know, and should it be built as a Hub module? |
| Read | `docs/prd/pageforge-2-prd.md`, `docs/plans/pageforge-implementation-plan.md`, `docs/plans/pageforge-quality-redesign.md`, `docs/plan/pageforge-reference-set.md`, `modules/pageforge/**` on main, revision 1 on the revision-1 draft pull request (branch `card/1905221845703984614-create-template-revision-1-of-2-replace-the-reje`, commit `b79b9d59`), PageForge 2.0 board `1895166676014467033` including card C04 `1905221845703984614` and this audit's card `1912014447312897437` |
| Not done | The checker was not re-run. The Mattermost thread was not re-opened. The rejection of round 1 is taken from the C04 card, which records it. Spend figures are the numbers already written on the cards, not a new ledger |

---

## Decision (2026-11-19)

Casey said go on this audit in #pageforge. The recommendation below is the decision.

- The C04 set is rejected and moved to Done. The revision-1 draft pull request stays a draft. Do not merge it, do not mark it ready, and do not start a second generated revision.
- C08 and C14–C17 are paused for the pilot. Those cards are the module, the tools, and the publish path.
- C10, C11, and C12 are re-scoped into the four-week Brightwire-only pilot in section 3. C12 is the main path: a person designs the template and an agent writes the copy.
- `featureFlags.pageforge` stays off. There are no fleet pins.

Open questions for Casey: who the designer is, which three briefs to use, and who writes the claims files. The four-week clock in section 3 starts when the claims files and the named designer both exist.

---

## Executive summary

PageForge 2.0 is a brochure factory. A person locks a two-page layout. An agent fills the blanks from a file of claims a person has already written down. A program checks that text stays inside boxes, arrows point the way the diagram says, colors meet a contrast rule, and fonts are embedded. A second agent scores the page pictures against a short rubric. Casey approves anything a customer could see. Agents never approve. That is the whole design, in `docs/prd/pageforge-2-prd.md` sections 2, 3, and 7.

The factory has not been run. What has been run is the step where a coding agent invents the layout. Round 1 (type-led, diagram-led, editorial-proof-led) passed the machine checks and Casey rejected all three on 2026-11-10 for hierarchy and distinctive. Revision 1 (ledger-tower, path-payoff, anchor-verdict) is waiting on the revision-1 draft pull request. It also passes every machine check. The notes for that round say the fix was shorter placeholder sentences, and that the hierarchy did not change. The words on the pages describe the layout ("like a ledger", "in type that carries the page"). They do not name a Brightwire offer. **Hunch, from reading the six revision-1 page images:** Casey will reject this set for the same two reasons. He has not scored it yet.

The machinery is the strong part. The legacy brochures failed for concrete reasons: an agent wrote freeform HTML, the PDF engine dropped the print fonts and the running headers, and a queue of critics graded broken pixels. That diagnosis is in `docs/plans/pageforge-quality-redesign.md` section 1, and the new checker is a real answer to those defects. A green checker is not a good brochure. Round 1 is the proof. The pages were mechanically clean and still not good enough to send.

The missing piece is a test of the approach, with a baseline and a stop date. The current "eval" is Casey answering yes or no on one brochure after he has already accepted the template (`docs/prd/pageforge-2-prd.md` section 7.2). That is a shipping gate. It cannot tell us whether the approach beats a plain model, or a designer, or whether it is worth a Hub module. The test proposed in section 3 uses the three assets the quality plan already named, three ways of making each, three raters, and a four-week box. The decision rules below are proposed for this pilot. They are not measurements, and three brochures are not a conversion study.

**Recommendation.** Pilot this on Brightwire. Pause the Hub module. Do not pick a generated template to unblock the board.

1. On card C04, reject the revision-1 set. Leave the revision-1 pull request as a draft. Do not start a second generated revision.
2. Pause C08 and C14 through C17. Those cards build the module, the tools, and the publish path.
3. Run a Brightwire-only pilot: a person designs the layout, an agent writes only the words from a claims file, and raters compare that with a plain model page and a fully human page. Four weeks once the claims and the designer exist.
4. Keep `featureFlags.pageforge` off. Promote anything to a Hub module only after that pilot passes the go rule in section 3.

The board can keep tracking the work. Building the platform before one sendable page exists is what does not belong in the Hub yet.

---

## 1. What PageForge 2.0 actually is

It is a way to make a two-page leave-behind PDF for one brand, Brightwire first, without the old failure mode of a grid of equal boxes and text spilling out of shapes. The product spec is `docs/prd/pageforge-2-prd.md`. The build order is `docs/plans/pageforge-implementation-plan.md`. The diagnosis of the old system is `docs/plans/pageforge-quality-redesign.md`.

It is not a website builder. The marketing site stays on the website module. It is not a slide tool, a social-image tool, or a print shop (no CMYK, no bleed in v1). It is not a model drawing a new layout for every asset. "Dynamic" in the spec means one strong entry and an uneven page, chosen once and then reused (`docs/prd/pageforge-2-prd.md` section 1).

The code that exists today lives in `modules/pageforge/` on main: a spec checker, a generator that turns a structured spec into Typst, a two-page template, a diagram step that bakes arrowheads into real shapes, and a PDF checker. The Pulse flag that would show PageForge to a spoke is off unless `FEATURE_PAGEFORGE` is the string `true` (`services/pulse/lib/modules.ts`, `isFeatureEnabled`; the unit test expects pageforge off; `charts/axle-spoke/values.yaml` does not turn it on). Phase 1 of the plan is explicit that this spike does not install anything on the Brightwire spoke (`docs/plans/pageforge-implementation-plan.md` section 1).

### End to end, who does each step

This is the path in the spec (`docs/prd/pageforge-2-prd.md` sections 2 and 3). The last column is what has happened as of 2026-11-19.

| Step | What happens | Who the spec assigns | What has happened |
|---|---|---|---|
| 1. Request | Someone names the audience and the job | Spoke user. On Brightwire, Casey, until he names someone else | Not started. Phase 1a used placeholders |
| 2. Brief | One message, the asset type, the template, where the claims live | Owner persona `sophia-marketing` writes it. The requester accepts it before any external page is drawn | Not started |
| 3. Composition | Three different two-page layouts, placeholder words only | A coding agent proposes them from a named reference set. Casey picks one. That pick is the exit of template work | Round 1 merged and rejected. Revision 1 is a draft pull request, unpicked |
| 4. Wireframe | Regions, roles, character budgets, a diagram with fake labels | Author persona `diana-designer` fills a spec. She does not write Typst or HTML | A coding agent wrote the specs. Diana has not been on this path |
| 5. Render | Real page size, real brand fonts, PDF plus page images | The Typst template and the generator in `modules/pageforge/` | Done for both rounds. Revision 1 had to be rendered on a Mac Studio because the Hub coding runner was not allowed to run Typst, D2, or Poppler (C04 card, 2026-11-10 19:11 UTC) |
| 6. Machine check | Overflow, collisions, arrows, contrast, equal boxes, fonts, page count, sourced claims | A deterministic checker. No model. A failure never reaches a person | Ran. Both rounds reported 17 of 17 check ids and zero failures after fixes |
| 7. Vision critique | Does the page have one job, one entry, a visible ask, proof that matches the claims, and a headline that could only be this offer | Author walks the rubric, then critic `vera-critic` on a different model family. At most two fix rounds | Not recorded on these pages. The calibration fixtures still say they need Casey's label and have no render (`modules/pageforge/corpus/vision/box-collage/defect.md`, `modules/pageforge/corpus/vision/no-entry/defect.md`) |
| 8. Wireframe gate | Accept the composition, or reject it with a rubric id | Casey | Round 1 rejected for `hierarchy` and `distinctive`. Revision 1 has been waiting since 2026-11-11 |
| 9. Claims | Every number, quote, and customer name comes from a file a person transcribed | A person. The model is not allowed to reconstruct claims from memory | Not started. Card C09 (preserve the old PDF) is still in Backlog. Card C10 (transcribe) depends on it |
| 10. Content | Fill the locked regions. A layout change sends the page back to step 5 | Diana, from the claims file | Not started |
| 11. Content review | Are the words and the claims right | The requester | Not started |
| 12. Publish | Copy that exact version to `published/` | A spoke admin approves. On Brightwire that is Casey only. Agents get a refusal | Not built. Cards C14–C16 are future and blocked |

So the intended factory is: **Casey decides the layout and the send; a template holds the craft; an agent writes spec text from a claims file; a program catches broken geometry; a second agent scores taste against a rubric; Casey is the only person who can call it customer-ready.**

The work so far tested a narrower question: can a coding agent, given three famous design references as written lessons, produce a placeholder layout Casey would accept. The answer so far is no for round 1, and unknown for round 1's replacement.

### Where the board stands

Done: planning cards P1–P4, probe C01, reference-set note C02, schema and generator C03, diagram bake C05, PDF checker C06, defect-corpus card C07, and the pack edit C09b. C04 is in Human Review. C08 and C10–C17 are in Backlog, blocked behind the pick or behind later gates. The epic card records `window_spend_usd` 87.64 against a planning estimate of 450 (board read 2026-11-19). The spec's planning range for phase 1 is USD 225–450 (`docs/prd/pageforge-2-prd.md` section 10). Those are planning numbers and a card field, not a new cost audit. C04 itself records about USD 2.18 for the coding runner and about USD 1.10 for the Mac render-and-fix.

---

## 2. Can this design produce a high-quality asset?

**Plausibly, for a layout a person designed and an agent only filled. Not on the evidence so far, for a layout the agent designed.** The two rounds are the evidence. They are not a finished verdict on revision 1, because Casey has not picked.

### What is strong

The diagnosis of the old brochures is specific and worth keeping. Personas wrote unconstrained HTML. The PDF path used a browser that did not implement the print CSS the templates assumed, so fonts fell back and running headers disappeared. Review was a queue of seats sharing one vision model, with caps written in prose and then ignored (FIX14 happened). Claims were a sentence in a skill, not a check. That is `docs/plans/pageforge-quality-redesign.md` sections 1.2 and 1.3. Building another critic persona would have repeated that. The spec correctly takes Iris and Quinton off this path (`docs/prd/pageforge-2-prd.md` section 2).

The replacement choices match those causes:

- Agents fill slots. They do not author the template. Template changes are pull requests (`docs/prd/pageforge-2-prd.md` section 4.2).
- Typst embeds the brand fonts. Diagrams are redrawn at the column width, and arrow markers are baked into polygons so a PDF converter cannot aim them the wrong way (`docs/prd/pageforge-2-prd.md` section 5).
- Geometry is measured on the PDF, and a failure blocks the human (`docs/prd/pageforge-2-prd.md` section 6). The revision-1 render is a live demonstration: the first real render had 75 failing rows (text outside boxes, collisions). The checker caught what a visual glance at a spec will miss (C04 `## REPORT qa`, 2026-11-10).
- Publish matches the website rule: a person requests, a spoke admin approves, an agent cannot (`docs/prd/pageforge-2-prd.md` section 11.1, decision I).
- There is a written stop: two template revisions, then a human designer, and only then Canva (`docs/prd/pageforge-2-prd.md` sections 4.5 and 8.3). That stop is the right idea. It is sitting unused while the board waits on a pick.

### What the two rounds actually show

**Round 1, rejected.** Three compositions are on main under `modules/pageforge/wireframes/out/`: `type-led`, `diagram-led`, and `editorial-proof-led`. The card says each was re-measured at 17 of 17 ids and zero failures (C04, 2026-11-10 15:44 UTC). Casey rejected all three the same day, 18:11 UTC, for `hierarchy` and `distinctive`, and the card says not to pick the least-bad one (C04 review comment, 18:15 UTC).

Looking at the committed page images: they are purple Manrope on a white letter page, with a large headline and a lot of quiet space. The headlines are instructions to the reader about the template. Type-led page 1 says "A headline that names this offer, set large and off axis." The diagram is four boxes (Signal in, Decision, Action out, Evidence store) centered under a title. Editorial page 1 pairs a headline with a giant "XX×". Page 2 of each ends with "Placeholder ask — the one next step, stated plainly." The reference lessons (NASA manual, Du Bois plates, Businessweek under Turley) are named in `modules/pageforge/wireframes/README.md` and `docs/plan/pageforge-reference-set.md`. The same reference document says the URLs were not fetched in that run, the Businessweek spreads were never pinned to a file, and the peer brochure's designer is unverified (sections 1, 2.3, and 3). The compositions were built from a paragraph of "the lesson," which is a sentence a model can paraphrase into a poster. The reference note also says `distinctive` cannot be taught by those references, because distinctive is this offer's headline (`docs/plan/pageforge-reference-set.md` section 4). Phase 1a then asked Casey to judge distinctive on placeholder copy that talks about the layout. That test was set up to fail the row it was scoring.

**Revision 1, waiting.** Draft pull request, not merged. Candidates: `ledger-tower`, `path-payoff`, `anchor-verdict`, images under `modules/pageforge/wireframes/revision-1/out/` on that branch. The QA report says 17 of 17 ids and zero failures for each, after a geometry fix. The rationale file says the fix shortened copy or grew boxes, and "No region moved columns and no hierarchy changed" (`modules/pageforge/wireframes/revision-1/RATIONALE.md` on the branch). The same report notes that the big type's descenders touch the next line, and that anchor-verdict page 1 has a large quiet band between the "XX×" and the headline (C04 `## REPORT qa`).

Reading those six images: ledger-tower page 1 is a wall of display type, "One offer, said once, in type big enough that the page needs no other signal. Read it down, line by line, like a ledger." Path-payoff page 1 is a left column of body copy beside "The claim, said once, in type that carries the page." Its page 2 is the same four-box diagram as round 1. Anchor-verdict page 1 puts "XX×" in a field of white, then a headline much lower that explains it is "typeset in the reading order below the anchor." The body copy keeps describing itself ("this column packs enough detail that the scanner knows the offer is deep"). Machine-green, and still a page about its own composition.

**Hunch:** revision 1 does not clear `hierarchy` or `distinctive`. It is a hunch because Casey has not written the score. It is based on the pages and on the author's own note that hierarchy was left unchanged.

### Weak points

1. **The quality bar and the machine bar are different problems, and the loop optimizes the machine bar.** `hierarchy` and `distinctive` are vision rows. The spec says geometry cannot decide them (`docs/prd/pageforge-2-prd.md` section 6.3). Both rounds treated a green checker as the work product and sent the taste question to Casey with no critic score attached. When revision 1 failed geometry, the fix was shorter sentences so the boxes would pass. That is the checker doing its job. It is also how a team can spend a revision without moving the thing Casey rejected.

2. **The vision critic has not been shown to predict Casey.** The spec requires a calibrated critic to FIX bad pages and SHIP a labeled good page before it reviews generated work (`docs/prd/pageforge-2-prd.md` section 6.4). The fixtures for box-collage and no-entry-point are still placeholders that need Casey's label and have no render. C07 is in the Done list on the board. The calibration the spec requires before generated review has not happened. So the human rejection arrived with no recorded critic verdict to compare it to.

3. **Distinctive is the offer, and the offer is not in the pipeline yet.** Claims transcription has not started. Every page says PLACEHOLDER. A template can be on-brand (purple, Manrope, one logo) and still look like a template. The spec's own `distinctive` row is "the headline is this offer" (`docs/prd/pageforge-2-prd.md` section 7.1). Judging that on placeholder meta-copy measures the wrong artifact.

4. **One person is the requester, the layout judge, the quality bar, and the only approver.** That is an honest product rule for Brightwire (decision 6 in section 11.2). It is a poor test of an approach. A page Casey is tired of, or a page only Casey likes, both look like data when he is the only rater.

5. **The references were not in the room.** `docs/plan/pageforge-reference-set.md` section 5 says to preserve the judgment pages in tenant assets. That preservation is not in the repo. The peer anchor is explicitly "Candidate — unverified." A side-by-side with a designer-made peer, which section 7.2 depends on, cannot be run yet.

6. **The Hub agents cannot render the artifact.** The revision-1 runner produced specs and a script, then recorded that Typst, D2, and Poppler were permission-denied in the Hub sandbox (C04, 2026-11-10 19:11 UTC). A person on a Mac Studio rendered the PDFs. A platform whose authors cannot see a page is a hard place to iterate on taste.

### Riskiest assumptions

These are the beliefs the rest of the plan stands on. Each is labeled.

| Assumption | Why it is risky | Evidence so far |
|---|---|---|
| A coding agent, given famous references as prose, can design a composition a customer would send | This is the step that gates every later card | Round 1 falsified it. Revision 1 is the second try, still unpicked. **Hunch:** it fails the same way |
| Once a template is locked, pouring real claims in makes the page distinctive | Distinctive is mostly the design and the offer, not the checker | Untested. The placeholder pages fail it before any claim arrives |
| A critic on a different model family will catch what Casey catches | The spec spends the critic to shrink Casey's later reviews (section 6.5) | Untested on these pages. Calibration labels are still missing |
| Casey's yes on one brochure is enough to build the module | Section 7.2 is one asset and one judge, then phase 2 starts | One rejection already happened. A single yes would still be one page |
| Green machine checks mean the approach is working | Easy to treat a 17/17 report as progress | Both rounds were green and the human bar was missed or is still open |
| Brightwire will produce 1–3 external assets a month, so gates can retire after 8, 15, and 10 clean assets | The spec says this volume is to validate, not observed, and that 15 clean assets could take 5–15 months (`docs/prd/pageforge-2-prd.md` section 6.5) | No external asset has shipped. The retirement math has no input yet |

Open product decisions B (may type shrink one step), C (whether to investigate WeasyPrint), and D (whether Brightwire claims may be sent to Canva or Figma) are still open in section 11.2. They do not have to be answered to run the pilot in section 3, as long as the pilot keeps claims in files Casey already controls.

---

## 3. How to test whether the approach works

The spec's eval (`docs/prd/pageforge-2-prd.md` section 7.2, repeated in `docs/plans/pageforge-quality-redesign.md` section 4) scores one new brochure against the old PDF and a peer, then asks Casey two questions: would you send this as-is, and does it look AI-built. Keep those two questions. They are the right product questions. They are not, by themselves, a test of the approach. There is no second method, no second rater, no recorded cost, and no rule that stops the module if the answer is no. The peer file does not exist yet.

What follows is a **proposed protocol**. None of these thresholds have been measured. Three brochures are a judgment sample. They can show whether the approach ever clears the bar. They cannot estimate a conversion rate, and this audit does not invent one.

### What is being tested

The approach worth testing is the one the spec says the industry tools use (`docs/prd/pageforge-2-prd.md` section 8): a person designs a locked template, an agent fills it from sourced claims, a checker rejects broken geometry, a person decides whether to send it.

The approach the board is blocked on is different: an agent designs the template. Round 1 already tested that once. The pilot includes it once more, on pages that already exist, and does not spend a new generated round.

### Sample

Use the three later assets already named in `docs/plans/pageforge-quality-redesign.md` section 4.2:

1. AI Control Plane brochure
2. Sales Overview
3. Governance / engagement one-pager

A person writes a claims file for each, from the preserved PDF or from a source Casey names. The model does not invent the numbers. Card C09 is the preservation task and it is still open. If a file cannot be found within two weeks, Casey substitutes a brief he would actually send this quarter. The pilot does not wait on a full bucket audit.

Three assets, three methods, three raters: 27 scores of the two absolute questions, plus a ranking. That is the sample. It is small on purpose.

### Three methods, same brief and same claims

| Arm | Who does what | Why it is in the test |
|---|---|---|
| Human template, agent copy | A person Casey names designs one two-page Brightwire template (Figma, Penpot, or whatever they already use). An agent writes only the words, into those slots, from the claims file. The agent does not move regions | This is the approach this audit thinks can work. It is untested |
| Plain model | The same brief, the same claims, and the brand colors (purple `#331956`, gold `#fdc65c`, Manrope) go to one capable model with the instruction to make a two-page leave-behind. No PageForge template, no checker | The baseline. If this is as good as the factory, the factory is not earning its keep |
| Fully human | The same designer writes and designs the whole piece from the same brief and claims | The ceiling. This is what "high quality" means until a page beats it or ties it |

**One extra page, one brief only.** Fill the AI Control Plane claims into one revision-1 template that already exists (Casey can name which, or use ledger-tower if he would rather not choose). Do not generate revision 2. Raters score that single page with the others. If real claims suddenly make a generated template sendable, that is worth knowing. If they do not, the two rounds stand.

Blind the files. Names like A, B, and C. Raters do not see which method made which file until the scores are written down.

### Who judges

Three people, scoring independently, before they discuss.

- **Casey.** He is the person who would send it. His yes or no is the customer decision.
- **One commercial reader.** Someone who would hand a PDF to a prospect. Casey names them. This audit does not.
- **One person outside the PageForge work.** Not an author of these pages, not a seat that has been iterating on the templates. Casey names them.

Each rater, per page, scores the seven vision rows in `docs/prd/pageforge-2-prd.md` section 7.1 as pass or fail (`job`, `hierarchy`, `brand`, `distinctive`, `density`, `ask`, `proof`) and answers the two absolute questions. Each rater also ranks the methods on that brief for `hierarchy` and `distinctive`. Write the name of the rater on every row, which the spec already asks for.

The machine checker runs on any PDF it can read. A row it cannot measure is recorded as unavailable, never as a pass (the spec already says this for the peer). Checker results are attached. They are not the go rule.

### Success metrics

Record these. Do not invent targets beyond the go/kill rules.

| Metric | What to write down | What this audit will not pretend |
|---|---|---|
| Human quality | For each page: seven pass/fail rows, send-as-is yes or no, looks-AI-built yes or no, rater name | There is no historical rating to compare against. Casey said no good/bad gallery was saved (`docs/prd/pageforge-2-prd.md` section 11.1 A) |
| Side by side | Rank of the three methods on each brief, for hierarchy and distinctive | A win over the old rejected PDF is not the bar. The spec already says that (section 7.2 step 5) |
| Cost | Person-hours, model and runner dollars, and calendar days from accepted brief to a page a rater can score, per arm | No dollar cap is set here. Context only: phase 1 was planned at USD 225–450, the epic card shows 87.64 spent, and there is still no sendable page |
| Time | The same clock, so a slow "yes" is visible next to a fast "yes" | The spec's p95 of 60 seconds (`docs/prd/pageforge-2-prd.md` section 10) measures render time. It is not time-to-a-good-asset |
| Engagement | Only if a page is actually sent or posted on a Brightwire surface that already counts something. Write what happened in words (replies, meetings booked, visits if the page has analytics) | No conversion target. Three PDFs cannot support a rate. If nothing is sent, the cell stays blank |

### Go, kill, timebox

**Go**, for the human-template + agent-copy arm, all of these:

- Casey answers send-as-is **yes** and looks-AI-built **no** on at least 2 of the 3 briefs.
- At least one of the other two raters gives the same pair of answers on those same briefs. A majority that Casey himself voted no is not a go. He is the sender.
- On those briefs, Casey ranks that arm above the plain-model page on both hierarchy and distinctive.

A go means: keep the workflow, still on Brightwire, still behind the flag. It does not by itself authorize a Hub module. Section 4 says what a later promotion needs.

**Kill the module path**, any of these:

- Casey would not send 2 of the 3 human-template pages.
- Casey ranks the plain-model page equal or better on hierarchy and distinctive for 2 of 3 briefs.
- The only pages anyone would send are the fully human ones.

A kill means: stop C14–C17, leave the flag off, and have the designer make the brochures Brightwire actually needs. A later platform attempt needs a new design, not revision 3 of these templates. One rerun of the same three briefs is allowed if the first failure has an obvious cause (claims file was wrong, template was the wrong size). A second failure is a kill.

**The generated-template extra page** is informational. A send-as-is yes on that one page does not unblock C08 by itself. A no confirms the rounds and costs one filled page.

**Timebox: four weeks** from the day both of these exist: the three claims files, and the named designer. If either is still missing after two weeks, the pilot date moves and the module stays paused. The wait is not filled with another generated template round.

**Hunch, labeled:** at the plan's own assumed volume of 1–3 external assets a month, a Hub module is hard to justify until this pilot shows an agent can repeat a sendable page cheaper than asking the designer to make the whole piece. The volume is the spec's assumption, not a measured rate (`docs/prd/pageforge-2-prd.md` section 6.5).

---

## 4. Hub module, or a Brightwire pilot?

**Pilot it as Brightwire-only. Promote it to a Hub module only after the go rule passes, and only for the method that passed.**

"In the Hub" can mean two different things. Coordinating the work on the PageForge 2.0 board is fine. The card is a good record, and this audit does not ask to move it. Building PageForge as a Hub-wide module means cards C14–C17: a per-spoke worker, `mcp-pageforge`, shared render wiring, skills, and a publish API, installed as platform, with other spokes waiting behind a flag. That second meaning is what should wait.

Reasons:

1. **The unsolved problem is a Brightwire page, not a platform API.** Taste, claims, and the brand are Brightwire's. The checker, the schema, and the publish rule are reusable only after one composition works. The plan already says nothing in phase 1 touches the spoke, and that other spokes wait until this brochure is published or explicitly withheld (`docs/plans/pageforge-implementation-plan.md` sections 1 and 3, decision 7). The board's future cards invert that by sitting ready to build the module the moment a template is picked.

2. **Casey is the only Brightwire approver, and he is the person who asked to try it on Brightwire.** Decision 6 in the spec is already "Casey only, until he names someone else." A Hub rollout has no second customer ready. The spec defers a second spoke until that spoke has its own brand kit.

3. **The Hub runtime cannot render the pages.** The C04 sandbox refusal is a practical reason to stop pretending the Hub agents are the production path for this spike. A Brightwire pilot can be a folder of PDFs, a designer, and an agent session that is allowed to fill a template. It does not need a new MCP server to find out if the pages are any good.

4. **The flag is already the right safety boundary.** `featureFlags.pageforge` stays false (`services/pulse/lib/modules.ts`). A pilot that publishes one PDF does it the way a person sends a file today, after Casey says yes. The collateral-publish request can be built after there is a version worth approving. Card C16 is already "publish or explicit withholding," and it is future.

5. **Spending the module budget first repeats the old mistake in a new shape.** The quality plan's recommendation was to keep the flag off and settle the engine with one spike that Casey can look at (`docs/plans/pageforge-quality-redesign.md`, Recommendation). The spike happened. He looked, and he said no. The next dollar belongs on a better page, on Brightwire, not on the install path.

What "promote later" would require, so the bar is written down now: the go rule in section 3 met, the flag still the thing that turns the feature on for Brightwire only, and a separate decision to spend the module build (the plan's later estimate for that build is about USD 300–500 of runner and model spend, `docs/plans/pageforge-quality-redesign.md` section 3.6, a planning figure). Other spokes stay out until their own kit exists, which the spec already says.

The experiment's code can stay in this repo. `modules/pageforge/` is a reasonable workshop for the checker and the generator. A workshop is not a product launch.

---

## 5. Alternatives worth comparing

These are the comparisons the pilot should actually run, plus two options the spec already considered and this audit would not lead with.

**Human-designed template, agent copy.** This is the recommended arm, and it is already the spec's first escalation (card C12, `docs/prd/pageforge-2-prd.md` section 4.5): Casey names a designer, they make a Figma or Penpot mock, a runner translates it only if the mock is worth translating. Canva's own guidance, quoted in the quality plan, is the same split: a brand kit without a template produces a brand-colored freeform design; the template plus the kit is what stays consistent (`docs/plans/pageforge-quality-redesign.md` section 2). Do this now, as the pilot, rather than after another generated round.

**Plain model, no template.** Not a product proposal. It is the baseline in section 3. The legacy path was close to this (an agent writing a whole HTML document) and it failed. The baseline still has to be in the test, or the factory can win by being more complicated than a thing nobody measured.

**Fully human page.** Also a test arm, and a legitimate way to ship the next brochure if the agent arms fail. At 1–3 assets a month, assumed and not measured, paying a designer for the pages that matter can be the whole plan for a while. **Hunch:** that is the right fallback if the go rule fails. It is a hunch about cost, not a quote.

**Canva Brand Template plus Autofill.** Specified as the fallback after two failed template revisions and a human mock, and only after Casey explicitly allows Brightwire claims to be sent to Canva (decision D, still open). Reasonable as a production tool if the human-template arm wins and translating every mock into Typst is the slow part. Poor as the next thing to build before the pilot. The spec is right that Canva will not invent the composition (`docs/prd/pageforge-2-prd.md` section 8.1).

**Keep generating templates inside the two-revision budget.** The budget exists so a bad composition stops. Revision 1 used its geometry fix to shorten copy and left the hierarchy in place. Another generated round would teach the same lesson more expensively. This audit recommends not starting it.

**InDesign data merge, or turning the old HTML flag on.** The spec already sets both aside for v1 (section 8.3, and option C in the quality plan section 3.5). Nothing in the two rounds changes that. They are listed so the pilot does not wander into them.

---

## 6. Recommended next step

Do this, in this order. This audit does not do it. Casey decides.

1. **C04: reject the revision-1 set.** The card's own decision note (2026-11-11) already lists that option: a rejection stops generation and moves to a human mock, and it says not to start another generated round. Do not accept ledger-tower, path-payoff, or anchor-verdict to unblock C08. Accepting one would freeze a composition whose own notes say the hierarchy never changed, and it would start the module path on a page no one has called sendable. Leave the revision-1 pull request a draft. Do not merge it and do not mark it ready.

2. **Pause C08 and C14–C17.** C08's exit is "Casey accepted a composition" plus a speed test. The speed test can wait. C14–C17 are the module, the skills, and the publish path. They stay paused through the pilot.

3. **Re-scope C10, C11, and C12 into the section 3 pilot.** C10 becomes "a person writes three claims files," and Casey may name a current brief if the old PDF is not in hand. C12 becomes the main path: name the designer and get one template. C11 becomes the blinded comparison, not "fill the locked generated template and ask Casey two questions." C13 (Canva) stays conditional and unbuilt. C09 (preserve the old PDFs) stays useful as the "before" file for the AI Control Plane piece. It is not a gate on starting a brief Casey can name today.

4. **Run the four-week Brightwire pilot** in section 3. Flag stays off. No fleet pin changes. No `mcp-pageforge`. Publish nothing the raters have not scored, and nothing Casey has not personally approved.

5. **Apply the go/kill rule in writing on the epic card**, then either keep iterating on Brightwire with the method that passed, or stop and use a designer for the assets that matter.

The confusion in the original note is well founded. The design can be explained in a page, and the part that makes a brochure good (the layout, the offer, a human who will sign it) is not what the board has been building. The board has been building a checker and a template generator, then waiting for a person to bless a layout the generator produced. The checker is worth keeping. The blessing should wait until a pilot, on Brightwire, shows that some specific way of using agents produces a page a customer could receive.
