# PageForge quality redesign

| Field | Value |
|---|---|
| Date | 2026-11-05 (R1 reconciliation; historical diagnosis retained) |
| Kind | Draft plan. No product code, no fleet change, no flag flip |
| Question | Why did legacy GCP PageForge produce marketing collateral Casey would not send, and what workflow should Axle run before the Brightwire spoke is allowed to publish brochures, decks, one-pagers, or web-bound pages from it? |
| Builds on | [PageForge migration audit](pageforge-migration-audit.md). Migration state is not restated here |
| Assessment of record | [Collateral PRD](../prd/pageforge-collateral-prd.md) (sections 2.2–2.3). [Module PRD](../prd/pageforge-module-prd.md)  is the technical half. The team PRD named there (`collateral-team-prd.md`) was never written |
| Product spec | [PageForge 2.0 PRD](../prd/pageforge-2-prd.md) (2026-10-27). Casey's answers are recorded there and in section 6. Where this plan and that PRD disagree, the PRD is the spec. This file remains the diagnosis |
| Read this pass | Axle `main` at `492e619b`. `agent-packs` `75efd03` (same pin as the audit): `marketing-pageforge-author`, `marketing-design-qa`, `website-module` and its `references/`. `gcp-admin-docs` `docs/pageforge/authoring.md`. `pulse-docs-brightwire` marketing workflow and Golden Clone Gym. `your-org-content` `brand/brand.json`. A redacted local-session digest of Mac Studio sessions that mention PageForge |
| Not re-read | `client-pageforge` (the 6,587-line skill). `openclaw-seed` and `gcp-admin-portal` are outside the repo allowlist, as in the audit. Live buckets and the spoke PVC were not listed |

---

## Recommendation

Keep `featureFlags.pageforge` false. Do not deploy a private Gotenberg: the approved [fleet rendering PRD](../prd/fleet-rendering-prd.md) (#1124) owns shared Mermaid and HTML-to-PDF. Its F12/X2 retain the per-spoke Typst lane for brand-critical collateral. Main now contains `services/render`; this is repo evidence, not a live enablement claim. The legacy path asks a persona to hand-write HTML and asks Chromium to behave like a print engine. That is why the output looked unfinished: fonts fell back, running headers died, covers shrank and left white slivers, and the team then spent a queue of critics on defects the pipeline guaranteed.

The replacement is the loop the website module already runs, pointed at print. A person approves a brief that names the audience, the one message, the template, and the claims source. A persona writes a spec, not HTML. A template plus a machine-checked brand kit produces the PDF and the page images. A different model grades those images against a written rubric, at most twice. A spoke user may request publish. A spoke admin approves it. An agent does not.

Settle the engine with one spike: a Typst template for a two-page brochure, side by side with the legacy PDF, under the checks in the 2.0 PRD. If that spike fails his eye, change the template, not the persona count. The first composition escalation is a human Figma/Penpot mock translated by the runner (Figma MCP read for measurements). Only after two failed template revisions and that escalation can Canva be considered, with explicit cloud-data clearance. It does not reopen hand-written HTML.

---

## 1. Root causes

### 1.1 What "poor" means in the record

Casey’s own ask, overnight on 2026-09-22, was to spin PageForge off as an opt-in module and to "fix why full-bleed PDFs, decks and diagrams were hard to produce," and to look for mistakes, confusing guidance, and too many harnesses. That line is the origin note of the collateral PRD and of the operator memory `pageforge-collateral-prd-2026-09-22`. The local-session digest does not add a second, sharper complaint. Almost every PageForge hit in it is a copy of that PRD, a skill listing, or a board name. The quality record is the production trail and the skills, not a later rant.

The production trail, from the collateral PRD and the Brightwire marketing wiki:

- One brochure went through 13 PDF revisions in a day (`brochure-v2.pdf` through `brochure-v6.pdf`, `brochure-p4c.pdf`, `final.pdf`, 2026-06-22).
- The AI Control Plane brochure v3 was ship-locked internally and still waiting on external OK when the PRD was written. `marketing-design-qa` records a Casey redline of that brochure on 2026-08-24.
- The same skill records a Sales Overview quality miss the same day, and a 2026-08-23 redline that voided a governance/engagement piece for "box-collage."
- A website loop reached FIX14. A single figure reached FIX6b, plus a voided unauthorized FIX7.
- The Golden Clone Gym (Brightwire wiki, 2026-08-27) states the bench problem in one sentence: nobody had a shared external definition of "good enough." Casey’s miss-list was the ground truth. The gym’s exit criterion was an empty miss-list on at least two gold families before a net-new Brightwire brochure. That exit is not recorded as met.
- The hub authoring guide’s own failure table names the look: "AI slop" from no brand, stock gradients, and random fonts (`gcp-admin-docs` `docs/pageforge/authoring.md`).

Motion Deck is a separate miss. The platform backlog says the notes call Motion Deck and continuous scene "far from correct," and marks them obsolete. The audit says the player never landed in the Axle Pulse tree. This plan leaves them there.

### 1.2 Five causes that explain the output

These are ordered by how much of the visible failure they explain. Each is labeled. A hypothesis is a mechanism that fits the record and was not measured on a named file in this pass.

#### 1. Personas authored unconstrained HTML

**Evidence.** The hub guide defines PageForge as HTML in a bucket. There is no template compiler and no structured input. An agent writes a complete HTML and CSS document. The guide points at `client-pageforge` for the real standard. The collateral PRD measured that skill at 6,587 lines and three reference files (`brand-kit-template.css`, `landscape-deck-template.html`, `example-document.html`).

The skill that is actually installed today still says the same thing. `marketing-pageforge-author` on `agent-packs` `75efd03` tells the author to build "HTML in PageForge grammar," to export PNG and PDF by hand, and to use `mcp-pageforge` for bucket operations. That server does not exist. The skill’s front matter says `owner: sophia-marketing`. `departments/marketing/pack.yaml` says `owner: diana-designer`. Diana’s identity binds the skill. Sophia is told not to build HTML. The procedure and the roster disagree about who types the file.

**Why it made the pages look bad.** Layout, orphans, chrome, and density were re-decided inside a fresh document every time. Diana’s recorded failure mode, cited in the collateral PRD, is the predictable one: an absolutely positioned caption broke when an editorial rebuild dropped the positioning. A 6,587-line skill is the size of the template engine that was missing. Adding more prose to the skill made the next brochure longer, not more stable.

**Hypothesis.** Context pressure made this worse. The authoring guide itself says large docs with inline images wreck the context window, and tells the agent to collapse images before editing. A model that cannot see the whole document will "fix" a page by rewriting it. That matches 13 PDFs in a day. This pass did not measure token counts on those turns.

#### 2. The renderer promised print and delivered a browser

**Evidence.** `services/pulse/lib/pageforge/inline.ts` still strips any script whose `src` contains `paged` before the HTML is sent to the PDF service. The brand kit was written for Paged.js and Prince running elements (`position: running()`, `content: element()`, `counter(pages)`). Chromium does not implement that CSS. The collateral PRD quotes the legacy skill admitting it: Gotenberg and Chromium 131 do not support the running-element mechanism, so logos and titles in the template are silently absent in every PDF.

The same PRD records the rest of the print model, from that skill:

- No `@font-face`. `BRAND.md` required Manrope and banned Inter and system-ui. The kit declared Inter. Nothing embedded either. Quinton’s memory listed "Inter/system font fallback instead of Manrope" as a footgun to fail on sight. The quality gate was catching a defect the pipeline could not avoid.
- A breakout wider than the page made Chromium rescale the whole print. The cover stopped bleeding. White slivers appeared on the right and bottom.
- Preview (Paged.js) and PDF (native Chromium) paginated differently, sometimes by a page.
- The inliner rewrites `src` and `href` only, so `background-image` disappeared in the PDF.
- Raster export topped out near 192 DPI at scale 2, and the PNG path OOM-killed Pulse. The backlog records the written fix (page caps, 413, raster off the request path) as unbuilt.

On Axle the PDF route still returns 501 because `PAGEFORGE_PDF_URL` is unset (audit). Turning the flag on and pointing it at a new Gotenberg restores this class of bug. It does not fix it.

#### 3. Brand inputs never became a contract the renderer could enforce

**Evidence.** Three sources, none sufficient, and they disagreed:

| Source | What it holds | What it does not hold |
|---|---|---|
| `your-org-content` `brand/brand.json`, read 2026-10-27 | Nine colors (`primary` `#331956`, `accent` `#fdc65c`), one horizontal logo, a tagline | Fonts, type scale, spacing, logo variants, chart or diagram themes, forbidden pairs |
| Legacy `BRAND.md` | Manrope, extra tokens, logo variants, cover gradient, diagram rules, voice, "no gold text on light" | A file the PDF service loaded. The 2026-09-27 brand migration onto Axle kept the prose and explicitly did not migrate every table, surface, and spacing rule into the v1 profile |
| Bucket CSS kit `brand-kits/<slug>.css` | A third copy of color aliases, written for a print engine the PDF path stripped | Embedded fonts |

`marketing-diagram-svg` shipped a neutral palette and a test that required the Brightwire purple and gold to be absent, while every persona memory treated those two hexes as law. `marketing-design-qa` fails a master that ships `#331956` / `#fdc65c` as a fleet default. A tenant brand and a neutral pack were never bound, so each skill guessed.

Contrast was a sentence in `BRAND.md` ("no gold text on light") and a footgun caught by eye. Nothing refused the pair at render time.

**Hypothesis.** The office-document brand profile (`brand_profile_get`, Manrope, locked revision 1) fixed memos and did not fix PageForge, because PageForge never called it. The migration memory says Brightwire was not granted `office_document_save` or `brand_logo_import` in that pass, and the exposed brand tool was the reader only. That is consistent with brochures staying on the old HTML path. It is not a measured A/B of memo quality versus brochure quality.

#### 4. Review was a queue, and it graded the wrong artifact

**Evidence.** The Brightwire bench, from `pulse-docs-brightwire` `docs/marketing/marketing-workflow.md` and the collateral PRD:

| Seat | Job | Reaches a person? | Model, as recorded |
|---|---|---|---|
| Casey | Priority and external OK | — | — |
| Sophia | Brief, locks, marketing GO | Threads `#marketing` | Gateway alias, swapped to Opus for hard strategy |
| Iris | Art direction, 40% and 80% geometry | No | `marketing-vision` → `gemini-2.5-pro` |
| Diana | Build | No | Gateway, plus `imageModel: marketing-vision` |
| Quinton | Cold craft SHIP / FIX / VETO | No | `marketing-vision` |
| Vera | Second cold pass | No | `marketing-vision` |
| Santiago | Sales "would I send this?" | — | — |

That is seven seats and eight hand-offs for one brochure, four of them unable to answer a human, three model families, and five verdict vocabularies (`ARTD_40/80`, `SHIP/FIX/VETO`, `CRAFT_SHIP` vs `CUSTOMER_READY`, `CONCUR/DISSENT`, `SE_GO`). The workflow PRD’s stall table, cited by the collateral PRD, records the 2026-08-21 to 2026-08-26 brochure thrash: designer and art director claimed pins that were not on disk. Sophia’s heartbeat then repeated the same "parked, waiting on external OK" line. The only gate that could clear it was Casey, and the system polled him.

The critic text contradicts itself in ways that still ship in `marketing-design-qa`:

- It requires one surface module, and lists `marketing-design-qa-pageforge` as **Live**. A code search of `agent-packs` finds the name only inside the two skills that mention it. The module file is not there. The author skill tells Diana that this missing module is "what QA will grade."
- `CRAFT_SHIP` is not customer-ready, except the team treated craft SHIP as progress and Casey’s redline voided it. The skill says that, and then records that it happened.
- The fix cap is "max 2," and the observed ordinals ran to FIX14. The cap was a sentence, not a tool that refused the third render.
- Cold vision is hard-pinned to `litellm/gemini-2.5-pro`, and `litellm/Auto` is forbidden. The collateral PRD records the deployed marketing default as `litellm/Auto-performance`. The [model-matrix PRD](../prd/model-matrix-prd.md) (accepted 2026-10-08) schedules `gemini-2.5-pro` to retire on 2026-10-16 and says spokes on `Auto` were already falling through to Opus because the provider was out of credits. Whether the live alias still resolves was not re-checked here. The defect that is checked is the hard pin: the skill names a model id, and the platform rule is that model ids live only in the fleet catalog.
- "Good" is mostly adjectives ("5-sec forwardable," "industrial density with breath") plus three numbers (≤5 containers, ≤2 chrome dialects, ≤6 labels). The gym existed because those adjectives were not a shared bar.
- Gold compare was mandatory, and the default when the capture was missing was no `CRAFT_SHIP`. The skill’s own scar on 2026-08-25 is `BINARY_GOLD_MISSING`. The reference library was not on the path the critic could open. Canva gold PDFs of about 15 pages were later skipped by the RAG indexer because they exceeded the 25 MB Drive download cap (operator memory of the 2026-10-01 indexer run). The exemplars were too big to retrieve and often absent from the pack.

Vision ran, and it ran on the broken pipeline. A model asked to compare a screenshot with a gold PDF will spend its findings on font fallback, dead headers, and a page count that does not match the preview. The skill eventually added a "disk-evidence" rule after a vision pass opened a false "fill lost" finding (G2 Aspen, 2026-08-28): HTML truth beats vision prose for structure. That is an admission that the critic was grading pixels the renderer had already corrupted, and sometimes inventing a structural miss.

**Hypothesis.** Putting Iris, Diana’s image model, Quinton, and Vera on the same `marketing-vision` alias did not buy an independent second opinion. LLM-as-judge work finds self-grading and same-family grading weaker than a rubric applied by a different judge to the artifact itself (see section 2). This pass did not score agreement between those four seats.

#### 5. Claims and iteration had no closed loop

**Evidence.** The workflow required a claims freeze. Nothing in the renderer checked it. `marketing-design-qa` lists "claims drift" as a footgun and records Casey redlines, which is what a prose gate looks like after the fact. The website module, written later, is explicit where PageForge was not: invented metrics, quotations, credentials, and client names are a reject, and a `placeholder:` line is not a fact (`website-module` `references/design-quality.md`).

Iteration was not the missing practice. Iteration was unbounded and untargeted. Thirteen PDFs in a day is not a one-shot pipeline. It is a one-shot *representation* (a whole HTML file) rewritten until a person got tired. The author skill says "build to discover layout" is an anti-pattern, and the trail shows that is what happened, because the wire lock was a chat artifact and the file format could express any layout.

Reference handling made the loop worse in two directions at once. Production told Diana to compare with gold. The gym told Diana to build blind, with gold withheld so she would follow the wire. Both were responses to the same hole: there was no template that already contained the craft, so the exemplar had to sit in the prompt, where it either leaked identity or failed to transfer.

**Hypothesis.** Some customer-facing numbers in those brochures were model-filled. The scars name claims drift and quality misses. They do not quote a fabricated statistic. Treat invented proof as a required check, not as a counted incident.

### 1.3 What was already tried

| Attempt | What it fixed | Why the look stayed poor |
|---|---|---|
| Longer authoring skill, Chromium workarounds, "measure, don’t assume" | Documented the white slivers, the dead running elements, the font gap | The PDF path still stripped Paged.js and still did not embed fonts. The template that shipped the dead headers was not changed |
| Seven-seat bench, 40/80 gates, Quinton then Vera, sales gate, Casey external OK | Caught box-collage and claims problems a single author would have shipped | Caps were not enforced. Critics could not talk to the requester. Most cycles were spent on renderer defects. Casey remained the only bar |
| Golden reference pack, layout catalog, Golden Clone Gym | Named the missing definition of good enough. Separated judgment from copying a competitor’s identity | Exit criterion (empty miss-list on two families, then skill patches) is not recorded as met. Gold files were missing, oversized, or withheld from the author |
| `marketing-diagram-svg` token kit and shell lint | Stopped some div-graphs and some PDF arrowhead drift | Tokens were a second brand, asserted both ways |
| PNG OOM runbook | Named the capacity bug | The backlog records the code fix as unbuilt |
| Write-freeze files and `pf-gcs-guard.sh` | Moved a guardrail out of the prompt after bypasses | A filesystem ban is what you add when the tool will accept any HTML |
| Collateral PRD and module PRD (2026-09-22/23), Planka epic, PF00 spike card | Correct diagnosis. Typst, spec-not-HTML, brand kit v2, checks, one critic vocabulary, human publish | The spike did not run. The audit counts the module work as not done. The author skill still points at the missing server |
| Axle brand profile for office documents (2026-09-27) | Manrope and the locked palette for memos, via `brand_profile_get` | PageForge HTML never consumed it |
| Website module (design brief, token CSS, section kit, raster rubric, two-round cap, spoke-admin publish) | The same class of "generic AI page" failure, on a surface that shipped | PageForge skills were not updated to that pattern. Design QA still parks slides "until one PageForge leave-behind clears external OK" |

### 1.4 Causes considered and set aside

- **Motion Deck** made timed presentations worse and consumed a flag and a board. It is not why a static brochure had the wrong font. Leave it out of v1, as the audit and both PRDs already say.
- **The shared docs bucket** can publish a draft as documentation. That is a safety bug (audit, collateral PRD cause 10). It does not by itself make a PDF look cheap. The new store still has to be separate.
- **Tool-catalog size.** A 2026-10-01 spend note says a 750-tool prompt on Brightwire was refused by Grok and fell through to Opus. Sophia’s allow list in later overlays includes `pageforge__*`. That is evidence of a routing and cost failure. It is a hypothesis as a cause of layout quality.

---

## 2. Industry practice, and what it implies here

The practices below are the ones that map onto a failure in section 1. They are not a survey of marketing tools.

### Brief before pixels

A workable agent workflow writes the brief down and gets a person to accept it before drafting. Two published 2026 versions of that loop:

- Approval-first marketing: brief, then research and draft, then a named owner, then execute. The brief is where control is gained or lost. A vague goal is filled with plausible assumptions that show up as generic copy ([Sprites, AI marketing workflow](https://www.sprites.ai/blog/ai-marketing-workflow-approval-first-model)).
- Research, brief, draft, approve. The brief is one page: goal, audience, message, proof, call to action. The reviewer sends it back when a number is not in the proof field, or when the draft argues something the brief did not ([Oppira, 28 September 2026](https://oppira.com/guides/ai-marketing-agent-workflow/)).

Brightwire already required a brief. It did not require the brief to be the only input to a template, so the brief lost to the HTML.

For the page itself, the usual B2B spine is the one Oppira lists (audience, message, proof, ask), which matches the bench’s own "one job per page." Nielsen Norman’s long-standing finding is that people scan rather than read, so a page with equal-weight blocks and no single entry point fails even when the sentences are true ([How users read on the web](https://www.nngroup.com/articles/how-users-read-on-the-web/)). The "box-collage" redline is that finding, in Casey’s words for one asset.

### Brand kits and design tokens, applied by the tool

Canva’s current guidance is the commercial version of cause 3. A Brand Kit (logos, colors, fonts, voice) styles a generation. A Brand Template plus editing locks is what keeps the layout. Kit alone, without a template, produces a brand-colored freeform design, and Canva says the consistent result is the template and the kit together. Placeholder copy should be instructional ("enter the event headline"), not lorem. Charts should be filled from data, not drawn ([Canva, Brand Templates and Brand Kits](https://www.canva.com/help/create-on-brand-designs/)).

Adobe GenStudio takes the same split: brand guidelines, plus Express templates whose locked layers survive generation, plus a content-check panel for brand, accessibility, and platform rules, plus pre-approved fragments (disclaimers, citations) inserted verbatim ([guidelines](https://experienceleague.adobe.com/en/docs/genstudio-for-performance-marketing/user-guide/guidelines/add-guidelines), [Express templates](https://experienceleague.adobe.com/en/docs/genstudio-for-performance-marketing/user-guide/templates/express-templates)).

The W3C Design Tokens Community Group exists so those values are data a tool can load, not a paragraph in a brand book ([design tokens community group](https://www.w3.org/community/design-tokens/)). Axle does not need that file format on day one. It needs the property the format exists for: the renderer reads tokens, and a persona cannot type a second hex.

### Template-constrained generation, not freeform HTML

The Inkwell editor’s write-up of leaving browser print is the same trade the module PRD already chose. HTML-to-PDF looks like a web page flattened onto paper. A typesetting engine embeds fonts, breaks lines as a paragraph problem, and keeps a heading with the text that follows. The cost is real: you give up arbitrary CSS per document ([Inkwell, why Typst](https://inkwell.4worlds.dev/blog/typst-pdf-engine)).

Typst’s own 0.12 notes are the print properties the legacy path lacked: font subsetting and embedding, and PDF/A-2b. The same post says PDF/UA (assistive-technology tagging) was not in that release; it was a stated next step ([Typst 0.12](https://typst.app/blog/2024/typst-0.12/)). A Typst choice does not, by itself, meet a tagged-PDF bar. That remains a check to add, not a property to assume.

Paged.js is a polyfill precisely because browsers do not implement the CSS paged-media and running-element specs. It paginates by rewriting the DOM ([Paged.js position paper](https://lists.w3.org/Archives/Public/public-css-print/2020JanMar/att-0019/position-paper-w3C-workshop.html)). The legacy pipeline loaded the polyfill in the authoring template and then deleted it in `inline.ts`. Running Paged.js inside Chromium at render time, which the collateral PRD preferred, can restore running headers. It keeps a browser’s memory bill, its rescale behavior, and two pagination engines if anyone still previews with the polyfill. The module PRD’s Typst decision drops the browser. Section 6 leaves the final pick to the spike, because that comparison has never been rendered.

### Draft, critique, revise, with a cap

Self-Refine (Madaan et al., NeurIPS 2023) is the research version of draft, critique, revise: the model improves when it is given a specific critique and asked to rewrite ([arXiv:2303.17651](https://arxiv.org/abs/2303.17651)). It is not a license for FIX14. The paper’s loop is a few iterations against feedback. Brightwire’s loop was a rewrite of an unconstrained file against shifting verdicts. The website skill already states the operational cap: two unsuccessful visual rounds, then escalate (`references/visual-review.md`).

LLM-as-judge results (Zheng et al., the MT-Bench judge) are why the critic has to see the artifact under a rubric, and why the author should not be the only judge ([arXiv:2306.05685](https://arxiv.org/abs/2306.05685)). Open-ended "looks premium" is the prompt that produced five vocabularies. A rubric with ids, plus the page image, is the prompt that produced the website checklist.

### Rendered output, then a vision pass, after the deterministic checks

Current visual-review practice, including the website skill in this fleet, splits the work:

1. Deterministic checks first. They are cheap and they do not hallucinate a contrast ratio. WCAG 2.2 SC 1.4.3 is 4.5:1 for ordinary text and 3:1 for large text ([WCAG 2.2](https://www.w3.org/TR/WCAG22/), technique [G18](https://www.w3.org/WAI/WCAG22/Techniques/general/G18)). For a brand kit, the pairs are known in advance, so the check belongs on the tokens the template is allowed to use.
2. A vision model second, on the screenshot, scoring a written rubric (hierarchy, type, rhythm, anti-generic-template). Findings name a region. A DOM dump is not a screenshot. The website skill says this in those words, and tells the seat to call `view_image` on the raster.

Grading HTML, or grading a preview that paginates differently from the PDF, is the legacy bug. The critic’s input is the page PNG the renderer just wrote, tied to a version id.

### Human approval of anything a customer can see

Both 2026 workflows above keep a person on the publish side of the line. Adobe’s locked fragments are the same idea for claims: the model does not get to paraphrase a disclaimer. Axle already has the role split for websites. A spoke user may request a production publish. A spoke admin of that spoke may approve it. An agent may file the request and may not approve it ([site publish roles](../runbooks/site-publish-roles.md)). The [human-role ladder](../prd/human-role-ladder-prd.md) states the same product rule: a spoke user prepares work and cannot publish; a spoke admin holds the in-tenant approval. PageForge external publish should use that split. It should not invent a fifth critic persona to stand in for it.

### Exemplars

Canva and the website skill agree with the gym: a reference teaches structure, it is not a file to copy. `website-module` `references/reference-sites.md` names patterns (measure, split hero, type-led first screen) and forbids copying markup, palette, or illustration. The gym said the same thing about competitor PDFs: steal judgment, not identity. The failure was storing that judgment in a prompt and a Drive folder. The durable place is a template golden and a short note on what the reference does well.

---

## 3. Target workflow on Axle

The 2.0 PRD section 3 is the workflow of record: wireframe locked with Casey, then content, then spoke-admin publish, with geometry checks before each human look. The loop below is the earlier recommendation and still describes the seats and the tools.

### 3.1 Reuse the website pattern, not the website renderer

`website-module` is the quality system PageForge did not have. These pieces transfer. The Astro kit, the CSS tokens, and `site_preview_push` do not. The v1 RGB brochure has a fixed page box and embedded fonts; print/bleed waits. Screen tokens (`--text-body`, a system UI face) are the wrong material.

| Website piece | PageForge use |
|---|---|
| `references/design-brief.template.md` | Same slots for a collateral brief: personality, audience, references the owner named, do and don’t, palette, type. A `placeholder:` line is not copy. The owner fills it. The persona does not invent a brand to fill a gap |
| `references/design-quality.md` | The reject list for generic AI work: interchangeable headlines, invented metrics and quotes, equal cards, accent used as body text, a second palette, a hex in the component. Reword the screen-only lines (no marquee, no entrance fade). Keep the craft idea: one accent moment, one job per page, type from the kit |
| `references/reference-sites.md` | A pattern library, not a swipe file. For print, seed it with Brightwire’s own shipped masters once one clears the bar, plus the gym’s rule: judgment, not identity. Do not paste competitor pages into the skill |
| Section components with locked props | Typst (or other) templates with a schema of blocks. Personas pick a template and fill blocks. They do not edit the template. Template changes are runner pull requests, the same rule as `site/components/**` |
| `references/visual-review.md` | Eight or so rubric ids, scored on the rendered page images, two rounds, then escalate. The author walks the list. A second seat walks it on the pixels. A DOM or HTML reading is not the grade |
| `score_preview.py` style file checks | Deterministic checks in the renderer (`checks.json`), not a second copy of the rules in prose |
| Spoke user requests, spoke admin approves | The publish gate. See 3.4 |

What does not transfer: system-ui as the brand face, the Astro compiler, the website section kit (`Hero`, `FeatureGrid`, `Section`), the dev-site noindex dance, and Lighthouse targets. Manrope is already the Brightwire decision. The template embeds the files from the brand kit.

The 2.0 PRD revises the MDX line in this section. The site authoring shape becomes schema-validated YAML/JSON blocks with Markdown text fields; JSX, expressions, imports and raw HTML are refused. A new spec-to-Typst generator belongs in phase 1a. Astro component reuse is Casey decision C (PRD 11.2), default spec shape only; WeasyPrint is evaluated as the non-browser alternative in PRD 4.3. Diagrams are regenerated from D2 at the target width, with arrow markers baked into polygons before the SVG is embedded. See the PRD, sections 4 and 5.

### 3.2 Recommended path

For a customer-facing one-pager or brochure:

1. **Request.** A spoke user, or Casey on Brightwire, says who it is for and what it has to do. The owner persona (Sophia, for Brightwire marketing) writes a brief: audience, one message, asset kind, template id, format, claims source path, and whether it is external. The brief is a card comment. No HTML.
2. **Brief gate.** External work waits until a person accepts the brief. Internal work can proceed on the persona’s brief. This is the cheap gate. It stops the model filling a vague ask with a plausible customer.
3. **Spec.** The author persona (Diana) writes a collateral spec: YAML/JSON blocks with Markdown text fields (`stat`, `figure`, `diagram`, `quote`, `cta`), data files, and diagram source. She calls `pageforge_render`. She does not write Typst or HTML. The tool refuses those kinds for a persona, as the module PRD’s D5 already says.
4. **Machine checks.** The renderer validates the brand kit, embeds the kit fonts, and returns `checks.json`. A failed check (font not embedded, contrast pair forbidden, overflow, second page on a one-pager, untraced stat, missing alt) is hers to fix. It is not a critic’s finding.
5. **Vision critique.** She walks the rubric on the page PNGs the tool returned. A critic seat, on a different model alias than the author, walks it again. Verdicts are `SHIP`, `FIX` (each item names a page and a rubric id), or `ESCALATE`. Two `FIX` rounds. The third is `ESCALATE` to a person. The critic does not edit.
6. **Publish.** The owner files a publish request for a specific version id. A spoke admin approves. The agent cannot. Publish copies that version to the published prefix. Anything else stays draft.

A deck uses the same loop with a deck template. It is not in the spike. Social images and PPTX wait until the two-page brochure is published or explicitly withheld.

### 3.3 Seats, skills, tools

Keep the department owner, one author, and one critic. Retire Iris’s mid-build gates and Quinton’s second vocabulary after, not before, the first spike asset clears. Until then, do not give them the new tool. Two critic chains on one spec will recreate the queue.

| Role | Brightwire seat | Skill | Does | Does not |
|---|---|---|---|---|
| Owner | `sophia-marketing` | `collateral-brief`, `collateral-publish` | Brief, claims source, card, publish request | HTML, Typst, self-grading the pixels |
| Author | `diana-designer` | `collateral-draft` | Spec, first render, machine-check fixes, first rubric pass | Template edits, `SHIP` of her own external asset |
| Critic | One seat. Default: keep `vera-critic`, point her at the new rubric, different model alias from Diana | `collateral-critique` | Rubric on the version’s PNGs | Edit, second vocabulary, grade HTML |
| Requester | Spoke user | — | Asks, comments, accepts the brief | Approve publish |
| Approver | Spoke admin | — | Approves or rejects a version | Rewrite copy in the approval click |
| Template engineer | Coding runner | — | Templates, schema, goldens, brand-kit validator | Customer copy |

`marketing-pageforge-author`, `marketing-design-qa` (for this surface), `marketing-art-direction` as a gate, and `marketing-adversarial-critique` leave the collateral path when those three skills exist. They should not be re-signed as the production procedure in the meantime. A small pack edit, in `agent-packs` rather than this repo, should say the tool is not installed and the seat must not hand-write a client PDF. That is audit recommendation 6, and it is still true.

Tools are the module PRD’s set, not a new one: `pageforge_status`, `pageforge_list_templates`, `pageforge_get_brand_kit`, `pageforge_render`, `pageforge_preview` (page PNGs as image content, so the critic grades the bytes it was handed), `pageforge_check`, and a destructive `pageforge_publish` that answers 403 without an approval record. `kind: typst` and `kind: html` stay denied to personas.

Brand-critical brochure diagrams use per-spoke D2, static brand fonts, baked markers and `edges.json` (PRD 5). Ordinary Mermaid uses the existing shared `diagram_render`, its checks and previews through the tenant Control API route; no private Chromium/mmdc. Covered HTML-to-PDF also uses the shared service. The current shared API cannot rasterize an uploaded Typst PDF or accept D2; see PRD 4.6 for the verified integration boundary.

### 3.4 Where a human approves

Brief and publish gates below complement the PRD section 3 wireframe and content gates; they do not replace them. Phase 1 review uses card attachments until Pulse exists:

| Gate | Who | When | Blocks |
|---|---|---|---|
| Brief | The requester (spoke user or Casey) | Before the first external render | Spending a critique loop on the wrong message |
| Publish | Spoke admin of that spoke, or hub admin | After every machine check passes and the critic says `SHIP`; a fail cannot be waived | A customer seeing it |

Agents file and do not approve, as in [site publish roles](../runbooks/site-publish-roles.md). `pulse-admins` is a console group. It is not the publish role. Do not equate "can open Pulse" with "can send a brochure."

The module PRD puts the P1 button on the Pulse asset page and waits until P3 for a Control API approval. The website already has the audited request. A Pulse-only button will drift from that role check unless it calls the same helper (`decideSiteReleaseAuthority` or a shared one). The recommended mechanism is a sibling request kind, `collateral-publish`, with the version id and the checks summary in the payload, decided by the same groups. The Pulse page is where the approver looks at the pages. It is not a second permission list.

### 3.5 Options and trade-offs

| Option | What you get | What it costs | Verdict |
|---|---|---|---|
| A. Spec, Typst templates, token checks, one vision rubric, spoke-admin publish | Kills causes 1–3 by construction. Matches the website loop. Renderer is a small binary | Templates are a product. Unusual layouts wait on a runner. PDF/UA is not free | **Recommended.** Confirm on the spike |
| B. Spec plus Chromium with Paged.js actually executed, fonts baked in | Restores running headers without a new language. Closer to the legacy files | Collateral PRD run cost USD 30–45 per opted-in spoke per month at 1 vCPU / 2 GiB. Keeps rescale risk and a browser CVE stream. Two template languages if decks stay HTML | Rejected for new collateral. Existing HTML renders use the shared fleet service; human mock then conditional Canva is the brochure escalation |
| C. Turn the current flag on, point Diana at the bucket | Bytes move. Familiar | Re-buys causes 1–3. Legacy route needs explicit URL/config wiring; adding a renderer alone does not fix legacy HTML defects. Audit recommendation 3 remains historical evidence | Reject |
| D. Author self-reviews, no critic persona | Cheapest. Website’s first pass works this way | The legacy author self-checked and still needed Casey. External pieces are where self-review missed box-collage | Use for internal drafts only |
| E. Keep Iris, Quinton, and Vera | Feels like continuity | Five verdicts, four seats on one vision alias, no human channel. This is cause 4 | Reject for the new tool |
| F. Personas write Typst or HTML "with a better prompt" | No template backlog | Recreates the 6,587-line skill in a new syntax. Module PRD D5 already rejects it | Reject |
| G. Generative illustrations in v1 | Faster hero art | No skill governed `marketing-vision` as an image model. Invented imagery is the same class as invented quotes | Out of v1. Photography and diagrams the brief names only |

### 3.6 Cost

Figures carried forward are planning numbers, not a new quote.

| Item | Order of magnitude | Source |
|---|---|---|
| Typst renderer, per opted-in spoke | USD 10–15 / month (requests 250m CPU / 512Mi, bucket, a share of the MCP server) | Module PRD 7.3 |
| Chromium renderer, per opted-in spoke | USD 30–45 / month | Collateral PRD 6.3 |
| Spike (one two-page brochure template, side-by-side with the legacy PDF) | New planning range: 1a 8–12 runner-days / USD 150–300; 1b 3–5 runner-days / USD 75–150. Total 11–17 runner-days / USD 225–450, excluding audit/operator time, human design fees and review latency; validate after compiler/font probe. Supersedes PF00 USD 40 / one week | 2.0 PRD section 10; planning estimate, not measured spend or authorization |
| Module build after a passed spike | About USD 300–500 of runner and model spend, plus a Terraform apply for the assets bucket | Module PRD 7.3 |
| Vision critique | About 1,600–1,900 input tokens per 1200 px page, about USD 0.007 at the Opus 5.5 input rate used in the document plan. An 8-page brochure, two rounds, is well under a dollar of vision input | [Document reading plan](../plan/document-reading-plan.md) |
| Legacy path, per flagship | USD 8–20 was the PRD’s estimate for three seats and two fixes. Observed behavior was 5–14 fixes, four vision seats, and a 30-minute stall heartbeat | Collateral PRD 6.3 and section 2.3 |

Casey DECIDED default 5 on 2026-11-05: per-spoke Typst collateral. The approved fleet rendering PRD explicitly retains that lane and supplies shared Mermaid/HTML basics; no duplicate Gotenberg or private Mermaid renderer. Scope and custom-font limits are PRD 4.6; a real boundary conflict becomes Casey decision E. Storage of a preservation copy of the legacy bucket is the audit’s step 2. It is not part of this quality cost, and it must not land in `documents/`.

The expensive failure mode is not the vision call. It is another month of four personas rewriting HTML.

---

## 4. Quality bar and eval

The 2.0 PRD section 7 is the eval of record. The first target is a two-page brochure whose claims a person transcribes from the AI Control Plane trail. The three-asset list in 4.2 is the later set. Machine checks now include arrow direction, collisions, a card-grid rule, and raster contrast. Those rows are specified in the PRD, section 6, and they run before any human look.

### 4.1 Rubric of record

Use the [2.0 PRD section 6.1](../prd/pageforge-2-prd.md#61-geometry-and-pixel-checks) machine rows and section 7.1 vision rows. Do not maintain a second rubric here. R1 adds independent PDF/raster ink containment and collisions, unbordered equal-region checks, dominant entry, chrome and edge-label collision. The checker names its score on every machine row; the critic then Casey name theirs on every vision row.

Casey's two required absolute answers: **“Would you send this to a customer as-is?” = yes** and **“Does it look AI-built?” = no**. Score a verified designer-made peer brochure alongside the new and legacy pages, as an anchor for judgment, not a template. Select and name the actual reference set on the phase 1a card; no verified peer file has been supplied here.

### 4.2 First eval and the later comparison set

The 2.0 PRD narrows the first eval to one two-page brochure and keeps the three assets below as the later set. Phase 1a uses explicitly marked placeholders for composition and checker work; no legacy claims are needed. Phase 1b transcribes real claims from the preservation copy (or Casey's named replacement), then evaluates one two-page brochure. The three historical pieces below are later candidates, not a three-asset spike.

| # | Asset | Why this one | Legacy pins to recover first |
|---|---|---|---|
| 1 | AI Control Plane brochure | 13 PDFs in a day, 2026-08-24 redline, flagship still waiting on external OK | Canon pack `ai-control-plane-brochure-v3`, and the 2026-06-22 trail ending in `brochure-v6.pdf` / `final.pdf` |
| 2 | Sales Overview | 2026-08-24 quality miss. Wiki still names Sales Overview v2.2 | The v2.2 pack on the legacy workspace or in the PageForge bucket |
| 3 | Governance / engagement one-pager | 2026-08-23 redline void for box-collage. Wiki names the governance one-pager | `hub-spoke-governance` canon pack |

Those files are not in git. The audit’s first step is to list `gs://brightwire-pageforge-brightwire` and the brochure paths on the spoke PVC and the migration export. Only phase 1b claims/content eval waits on preservation evidence; phase 1a proceeds independently. Copy the three PDFs and their HTML to a preservation prefix (`legacy/` on a future assets bucket, or the backups bucket the audit names). Do not copy them into `documents/`.

Protocol: use PRD section 7.2. Casey first picks among three distinct wireframes derived from the named reference set. The template-work exit explicitly records “composition accepted by Casey,” separate from later per-asset locks. Then lock declared structure (never measured sizes), fill claims, run independent machine checks and the calibrated critic, and record named scorers and both absolute answers beside the peer anchor. A better page than a rejected legacy file is insufficient.

Phase 1a proves all machine fail classes with isolated fixtures and generated golden mutations, goldens pass, bad vision fixtures FIX and golden SHIP, three clean renders have identical PDF/raster hashes, and p95 render plus check meets the proposed 60-second/20-warm-run bar on named hardware (PRD 10). The compiler metadata CLI and static Manrope style availability are risks to resolve first, not assumed features. The runner attaches PDF, page PNGs and `checks.json` to the phase card; Casey records accept or reject plus rubric id there. Pulse is not a spike dependency.

The cut-from-v1 scope is PRD 10.1: screen RGB only; no bleed/print, PDF/UA, separate brand-color delta, photo-DPI check without photos, second-width website D2, runner node-edge JSON, speculative Canva-bound checking, or automated retirement machinery. Counts remain manual on the card. Discovery deck remains a later candidate only after brochure publication or explicit withholding.

---

## 5. Phased plan

The [2.0 PRD section 10](../prd/pageforge-2-prd.md#10-phased-rollout) is the rollout of record.

| Phase | Work | Exit |
|---|---|---|
| 0 (parallel) | Preserve legacy outside `documents/`; separate agent-packs guidance fix; keep flag false | Evidence for 1b claims or Casey's replacement; no live work in this docs PR |
| 1a first | Compiler/font probe, brand-kit slice, named references and peer anchor, three wireframes, generator/template, D2 bake, independent checker, defect/mutation/vision corpus | Composition accepted by Casey plus machinery criteria in PRD 10. No legacy claims dependency |
| 1b after audit preservation | Human-transcribed claims, locked content fill, premium critic, side-by-side eval | Absolute yes/no answers and all machine rows green, or written reject; two template revisions and human mock before conditional Canva |
| 2 | Module spine and shared renderer integration (PRD 4.6) | Governed persona render, checks green, separate assets bucket, publish 403 without approval |
| 3 | Skills, separate-family critic, audited human approval request | One brochure traverses brief, wireframe, content and publish request |
| 4 | Casey's Brightwire approval | Brochure published or explicitly withheld; no deploy/flag flip authorized here |
| 5 | Manual clean-asset counters, then decks/PPTX/other branded spokes and website second-width reuse | Evidence per PRD; no gate retired by date |

No module build starts until 1b passes. The EPIC draft is prepared separately for review; this edit creates no Planka cards.

---

## 6. Decisions

Casey answered on 2026-10-27 and accepted R1 as recommended, closed S2, and accepted the seven defaults on **2026-11-05**, Hub Mattermost `#pageforge`, thread `y7xxwbjh43b43bhrfaf1zgux3h`, post `xpxm9o6eoir6dbtfqnn1xdy5dy`, “proceed with recommendations.” The [PRD section 11](../prd/pageforge-2-prd.md#11-decisions) is the authoritative register.

| # | DECIDED by Casey, 2026-11-05 |
|---|---|
| 1 | Typst first; Canva only after two failed template revisions, with accepted R1's human Figma/Penpot mock as first escalation |
| 2 | RGB leave-behind; no CMYK, PDF/X, print variant or bleed in v1 |
| 3 | Two pages; human-transcribed preserved AI Control Plane claims, or Casey names another source |
| 4 | Wireframe counters 8 to spot-check / 15 to retire; content 10; misses reset; corpus zero false negatives; final never retires. Manual card counts in v1 |
| 5 | One renderer per opted-in spoke for Typst/D2 collateral. The approved fleet rendering PRD retains that lane; use the shared service for covered Mermaid/HTML |
| 6 | Casey only for Brightwire approval with appropriate role membership; agents never approve |
| 7 | Decks/PPTX/other spokes wait on brochure resolution and each spoke's kit |

B1 option c and B2 are accepted: three reference-informed compositions and Casey's pick, a separate template composition exit, human mock escalation, peer anchor and absolute eval questions. S1–S12 and cheap N1–N5 are reflected in the PRD. The remaining **Casey decisions** are brochure copy-fit's one-step limit (B), Astro spec-only reuse versus WeasyPrint investigation (C), and cloud-data permission/designer assignment for Canva or a Figma mock (D); conditional E records any future shared-service scope/tenancy conflict. No #1124 conflict with the seven defaults was found. None of these decisions authorizes live deployment in this PR.

Opt-in packaging, separate tenant assets, no persona bucket credentials, premium author and separate-family critic, no Iris/Quinton gates on the new path, and Motion Deck out remain as recorded in the PRD.

---

## Sources

Axle, this repo:

- [docs/prd/pageforge-2-prd.md](../prd/pageforge-2-prd.md)
- [docs/plans/pageforge-migration-audit.md](pageforge-migration-audit.md)
- [docs/prd/pageforge-collateral-prd.md](../prd/pageforge-collateral-prd.md), [docs/prd/pageforge-module-prd.md](../prd/pageforge-module-prd.md)
- [docs/prd/model-matrix-prd.md](../prd/model-matrix-prd.md), [docs/prd/human-role-ladder-prd.md](../prd/human-role-ladder-prd.md)
- [docs/runbooks/site-publish-roles.md](../runbooks/site-publish-roles.md), [docs/plan/document-reading-plan.md](../plan/document-reading-plan.md)
- `services/pulse/lib/pageforge/inline.ts` (Paged.js script strip)
- `docs/plan/platform-improvement-backlog.md` (M1 "far from correct"; PNG OOM row)

Other Brightwire repos, read-only, 2026-10-27:

- `agent-packs` `75efd03`: `departments/marketing/skills/marketing-pageforge-author/SKILL.md`, `departments/marketing/skills/marketing-design-qa/SKILL.md`, `departments/marketing/pack.yaml`, `spoke-base/skills/website-module/references/{design-quality,visual-review,design-brief.template,reference-sites}.md`
- `gcp-admin-docs`: `docs/pageforge/authoring.md` (AI-slop row, self-QA, no authoring engine)
- `pulse-docs-brightwire`: `docs/marketing/marketing-workflow.md`, `docs/marketing/golden-clone-gym.md`
- `your-org-content`: `brand/brand.json`

Session digest: Mac Studio Claude, Cursor, and Codex excerpts that mention PageForge. Used for Casey’s recorded ask and for confirmation that later sessions mostly replay the PRDs. No credential material copied.

External:

- [Canva, generate on-brand designs with Brand Templates and Brand Kits](https://www.canva.com/help/create-on-brand-designs/)
- [Adobe GenStudio guidelines](https://experienceleague.adobe.com/en/docs/genstudio-for-performance-marketing/user-guide/guidelines/add-guidelines), [Express templates](https://experienceleague.adobe.com/en/docs/genstudio-for-performance-marketing/user-guide/templates/express-templates)
- [W3C Design Tokens Community Group](https://www.w3.org/community/design-tokens/)
- [Typst 0.12](https://typst.app/blog/2024/typst-0.12/), [Inkwell on Typst versus browser print](https://inkwell.4worlds.dev/blog/typst-pdf-engine)
- [Paged.js position paper](https://lists.w3.org/Archives/Public/public-css-print/2020JanMar/att-0019/position-paper-w3C-workshop.html)
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [G18 contrast](https://www.w3.org/WAI/WCAG22/Techniques/general/G18)
- [Sprites, approval-first workflow](https://www.sprites.ai/blog/ai-marketing-workflow-approval-first-model)
- [Oppira, research, brief, draft, approve (28 September 2026)](https://oppira.com/guides/ai-marketing-agent-workflow/)
- [Nielsen Norman Group, how users read on the web](https://www.nngroup.com/articles/how-users-read-on-the-web/)
- Madaan et al., Self-Refine, NeurIPS 2023, [arXiv:2303.17651](https://arxiv.org/abs/2303.17651)
- Zheng et al., MT-Bench LLM-as-a-judge, [arXiv:2306.05685](https://arxiv.org/abs/2306.05685)
