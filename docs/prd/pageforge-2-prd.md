# PageForge 2.0 PRD

| Field | Value |
|---|---|
| Product | PageForge 2.0: the opt-in collateral module, specified so a two-page brochure can be published without the legacy defects (text outside shapes, arrows aimed the wrong way, a grid of equal boxes, a page nobody looked at) |
| Status | DRAFT (amended 2026-12-20 by unified workspace plan). Docs only. No content migration, no runtime change, no flag flip, no fleet change |
| Plan | [PageForge 2.0 unified workspace plan](../plan/pageforge-2-unified-plan.md) (supersedes `docs/plans/pageforge-implementation-plan.md`; merges [Editable diagrams with draw.io](drawio-diagram-editing-prd.md) v0.9 as Track A, keeps Track B brochures decoupled under the [2026-11-19 approach audit](../reviews/pageforge-2-approach-audit.md)) |
| Date | 2026-11-05 (accepted R1 edit pass; unified plan cross-reference added 2026-12-20) |
| Author | Cursor cloud agent (Grok 4.7), from Casey's answers on the quality-redesign plan |
| Parent | [Quality redesign](../plans/pageforge-quality-redesign.md) (diagnosis). [Module PRD](pageforge-module-prd.md) (packaging: opt-in module, assets bucket, Typst, `mcp-pageforge`). [Collateral PRD](pageforge-collateral-prd.md) (assessment of record) |
| Amends | Module PRD D7 (who publishes), the P0 spike (what is rendered), the contrast check in module PRD 3.6, and the diagram path. Section 11 lists each amendment. Packaging decisions D1, D3, D4, D5, and D6 stand |
| Roles | [Site publish roles](../runbooks/site-publish-roles.md). [Human-role ladder](human-role-ladder-prd.md) F5 and F6 |
| Answers | Casey, 2026-10-27; defaults and R1 recommendations accepted 2026-11-05, Hub Mattermost `#pageforge`, thread `y7xxwbjh43b43bhrfaf1zgux3h`, post `xpxm9o6eoir6dbtfqnn1xdy5dy`: "proceed with recommendations". S2 closed. Section 11 records decisions and remaining Casey items |

---

## Executive summary

PageForge starts with a two-page RGB brochure, a locked composition Casey has picked, and machine checks before every human visual gate. The runner proposes three distinct wireframes from a named reference set; Casey selects one. A human designer's Figma or Penpot mock is the first escalation if the composition fails. Canva is available only after two failed template revisions and an explicit data-boundary decision. The eval must answer both “Would you send this to a customer as-is?” (yes) and “Does it look AI-built?” (no).

Typst remains the accepted first engine for brand-critical collateral. PageForge uses the [shared fleet render service](fleet-rendering-prd.md) for Mermaid and any covered HTML-to-PDF work; it does not install another Chromium or Gotenberg. That PRD explicitly retains the per-spoke Typst collateral lane. Section 4.6 distinguishes implemented shared capabilities from proposed PageForge code.

A spoke user requests publish. A spoke admin approves; on Brightwire that person is Casey only. Agents never approve. This draft changes docs only.
---

## 1. Goals and non-goals

Casey's description of the legacy output, 2026-10-27: there is no saved set of good and bad examples. The recurring defects are already in the HTML, before PDF rendering. Text overflows shapes. Arrows point the wrong way. The pages look unprofessional, and they were clearly never visually inspected. The piece he wants is a two-page brochure that does not look assembled by a model: not a grid of boxes, and not a boring stack of equal regions. It should be dynamic and interesting. "Dynamic" here means a composed spread (a dominant entry, an asymmetric page, one idea per page). It does not mean animation, and it does not mean a model is free to invent a new composition per asset. Motion Deck stays out, as the module PRD and the quality plan already say.

| Goal | Evidence of success |
|---|---|
| G1 The first customer-facing piece is a two-page brochure Casey would send as-is and says does not look AI-built, with a designer-made peer anchor alongside the legacy comparison | Section 7 protocol. Zero machine `fail` on the published version. His note is stored with the golden |
| G2 Obvious defects never reach a person | On a seeded defect corpus (section 6.4), every fixture fails the matching check. A version with any geometry `fail` is not offered for wireframe, content, or final review |
| G3 Layout is agreed before copy is poured in | An external brochure has a wireframe version Casey accepted, and the content render's region hash matches it. A structure change returns to wireframe review |
| G4 Publish authority matches the website | A spoke user can request. A spoke admin of that spoke, or a hub admin, can approve. An agent token cannot. `pulse-admins` cannot |
| G5 Human visual gates shrink on measured misses, and the final approval does not | Section 6.5 manual card counters. Final publish stays a person's act |
| G6 Diagrams in the brochure and, later, on the site come from one source rendered at the target width | Brochure D2 source, brand TTFs, and bake step; website second-width reuse waits until phase 5. Website Mermaid uses the fleet SVG + `.mmd` contract |

Non-goals for this PRD and for v1 of the module:

- Migrating the legacy HTML corpus, flipping `featureFlags.pageforge`, or deploying a private Gotenberg (shared rendering follows an earlier change).
- Motion Deck, continuous scene, video, and generative imagery.
- A WYSIWYG editor or design-tool integration beyond the human-mock escalation and conditional Canva fallback in section 8.
- Commercial-print finishing (CMYK, PDF/X, a printer preflight). The v1 file is a leave-behind PDF. Decision 2.
- Decks, PPTX, social sizes, and a second spoke. They wait until the brochure is published or explicitly withheld.
- Personas authoring HTML, Typst, SVG paths, or templates.
- Replacing the website module or rendering the marketing site through PageForge.

---

## 2. Users and roles

The role split is the website's, applied to a collateral version. Sources: [site publish roles](../runbooks/site-publish-roles.md) and the human-role ladder (spoke user prepares and cannot publish; spoke admin holds the in-tenant approval).

| Role | Who, on Brightwire | May | May not |
|---|---|---|---|
| Requester | Spoke user. Casey until he names another | Ask for a piece. Accept the brief. Accept or reject a wireframe. Read the content render and mark a claims miss | Approve publish |
| Approver | Casey only on Brightwire; must hold spoke-admin or hub-admin authority. Other spokes: spoke admin of that spoke (`spoke-admins` in realm `client-<slug>`), or hub admin | Approve or reject a specific version id at the final gate | Rewrite the page inside the approval action. Approve from `pulse-admins` |
| Owner persona | `sophia-marketing` | Write the brief, name the claims source, file the publish request | Author the file, grade her own pixels, approve |
| Author persona | `diana-designer` | Choose a template, write the wireframe spec, fill blocks from the claims file, fix machine-check failures, walk the rubric once | Edit a template, emit `SHIP` on an external asset, approve |
| Critic | One seat, default `vera-critic`, on a different model family from the author | Score the rubric on the version's page images after geometry is green | Edit, grade HTML, waive a geometry `fail`, use a second vocabulary |
| Template engineer | Coding runner, pull request on `axle` | Templates, schema, goldens, the brand-kit validator, the geometry checker | Customer copy |

Iris (`iris-artdirector`) and Quinton (`quinton-quality`) are off this path. Their recorded footguns (font fallback, gold-on-light, box-collage, dead running headers) become checks in section 6, which is what the quality plan's decision 6 was waiting to do. A pack edit that stops `marketing-pageforge-author` from claiming a live `mcp-pageforge` still belongs in `agent-packs`, as the quality plan's phase 0 says. This PRD does not edit that repo.

Agents file requests. Agents do not approve. A service-account token is not an approver, including when it is the author of the spec. Phase 1 uses card attachments and Casey's recorded accept/reject plus rubric id (section 10); the later Pulse page is where the approver looks at the pages. The decision uses the same groups as `decideSiteReleaseAuthority`, on a sibling request kind `collateral-publish` whose payload is the version id, the region hash, and the checks summary. Module PRD D7 named a `pulse-admins` button. That group is a console group. It is not the publish role. This PRD replaces D7 with the website rule.

---

## 3. Wireframe-first workflow

Review order, from Casey: wireframe and layout first, with him; then content; then a final version. An automated reviewer runs before each of those human looks. The brief is not a fourth visual gate. It is the input that keeps the wireframe about the right audience.

For an external two-page brochure:

1. **Request and brief.** The requester names the audience and the job. The owner writes a brief: audience, one message, asset kind (`brochure`), template id, page count 2, claims-source path, external or internal. The brief is a card comment. External work waits until the requester accepts the brief. The author does not render a wireframe against an unaccepted external brief.
2. **Wireframe spec.** The author picks a template and fills a wireframe: region ids, roles (`entry`, `support`, `proof`, `diagram`, `ask`), target character budgets, and a diagram topology with placeholder labels. Placeholder copy is marked `placeholder: true`. No customer name, number, or quote is allowed in this spec. The tool rejects a wireframe spec that contains a `stat`, `quote`, or claims reference.
3. **Wireframe render.** The renderer compiles the real page size, the real brand fonts, and the real template geometry, with placeholder copy in the regions. Output is a version id, page PNGs, the screen RGB PDF, `checks.json`, and `geometry.json`.
4. **Automated review.** Section 6 runs. Any geometry `fail` returns to the author. The requester is not notified. The cap is two author fix rounds on the spec. A third round, or a failure the template cannot express, is a template card for a runner. It is not a third persona.
5. **Wireframe review.** Only a version whose geometry checks are `pass` is shown to Casey. He accepts the composition or rejects it with a rubric id. Acceptance stores `template_version` and `region_hash`. Ask explicitly about arrow semantics: does each source-to-target relation mean the right thing? Geometry proves fidelity to source, not correctness of that source.
6. **Content.** The author fills the locked regions from the claims file. Copy that needs a different region structure, a different template, or a different diagram topology changes `region_hash` and returns to step 3. The lock is a hash of declared structure only: `template_version`, region ids and kinds, declared boxes or constraints, and diagram topology, canonically serialized. Never hash measured sizes, positions resolved by flow, copy, or timestamps. Content changes may alter measured heights without changing structure; they still rerun all checks.
7. **Automated review of the content render.** Same geometry checks, plus claims, orphans and widows, and the vision rubric (section 6.3). A geometry `fail` still does not reach a person. The vision critic runs only after geometry is green. Two `FIX` rounds, then `ESCALATE` to the requester.
8. **Content review.** The requester checks words and claims against the brief. He is not asked to re-litigate a layout he locked, unless he withdraws the lock. A claims miss he finds that the checker missed is a corpus bug: the fixture is added, and the content-gate counter resets (section 6.5).
9. **Final.** The owner files `collateral-publish` for that version id. A spoke admin approves. Publish copies that version to `published/`. Anything else stays a draft.

Internal drafts may skip step 1's human brief acceptance and, once the wireframe gate is in spot-check mode, may skip step 5. They may not skip step 4 or step 7. Final approval is unchanged for anything a customer can see.

`SHIP` means every machine check is `pass` and every vision row is `pass`. `FIX` names a page and a rubric id, one to five items. `ESCALATE` means the template cannot express the brief, the claims source is missing, or the third round has started. A `fail` cannot be waived. A spoke admin may waive a named `warn` in the approval note.

---

## 4. Rendering stack

### 4.1 What the website module actually is

`services/site-builder` is an Astro kit plus a builder that overlays a tenant `site/` tree and runs `astro build`. Content is Markdown or MDX in collections whose front matter is a Zod schema (`kit/src/content.config.ts`). Pages, blog, and newsletter are those collections. Kit components (`Hero`, `FeatureGrid`, `Section`, and the rest) are platform code. A tenant file that would replace a kit component fails the build (`services/site-builder/README.md`). `brand/brand.json` is generated into `src/styles/brand.css` as palette overrides. The kit's own tokens are screen tokens: `system-ui` and fluid `clamp()` sizes (`kit/src/styles/tokens.css`). Publish of the production site is the spoke-user request and spoke-admin approval in the runbook above.

`FeatureGrid` is the pattern Casey described. It lays equal cells out with `repeat(auto-fit, minmax(260px, 1fr))`, a border, and a radius (`kit/src/components/FeatureGrid.astro`). That component is appropriate for a website feature list. It is the brochure failure mode.

### 4.2 What to reuse

| Website piece | Use on PageForge |
|---|---|
| YAML or JSON blocks with Markdown text fields | The collateral spec. A brochure is a content entry with typed blocks (`stat`, `figure`, `diagram`, `quote`, `cta`, and the wireframe region list). The schema rejects unknown blocks, raw HTML, and a hex color. This is the module PRD's `collateral-spec.v1`, using the site authoring shape without executable MDX: reject JSX, expressions, imports, and raw HTML. The spec-to-Typst generator is new phase 1a code, not an existing MDX compiler |
| `brand/brand.json` as the only palette input | Extended to brand-kit v2 (fonts, type scale, logos, diagram theme, forbidden pairs), which the module PRD already specifies. The site keeps generating `brand.css` from the same file. PageForge reads the file. It does not keep a second CSS kit |
| Locked components, changed only by a reviewed pull request | Brochure templates live in the module. Personas fill slots. The site rule (a tenant file cannot replace a kit component) is the collateral rule |
| Human publish gate | `collateral-publish`, same groups as site publish |

### 4.3 What not to reuse, and why

The Astro compiler emits HTML and needs a PDF engine afterward. The legacy engine was Chromium; WeasyPrint below is a non-browser alternative and should not be dismissed as that same engine. `services/pulse/lib/pageforge/inline.ts` strips any script whose `src` contains `paged` before HTML is sent to the PDF service, and Chromium does not implement the running-element CSS the brand kit was written for (collateral PRD cause 1). Sharing the Astro renderer would put print pagination back on that path and would couple a brochure release to the website image.

The kit tokens cannot be the print tokens. `system-ui` is a different face on every machine, and `clamp()` sizes follow the viewport. The v1 brochure has a fixed page box and embedded faces; bleed is deferred. Manrope is the Brightwire face the office-document profile already locked. The print template embeds the font files.

The section kit cannot be the brochure layout. Dropping brochure copy into `Hero` and `FeatureGrid` reproduces the grid of boxes. Screen components also use hover, viewport units, and fluid type, which have no page.

One shared component package that renders both the website and the PDF was the hope for diagrams, and section 5 says why a shared picture file does not work. Shared source and a shared token file do work. A shared Astro component tree still needs print-specific validation; declining it is the recommendation pending Casey decision C.

Paged.js and Vivliostyle can paginate HTML more honestly than unadorned Chromium, because they exist to implement CSS paged media. They remain a browser, a large image, and a second layout model next to the website. They are not a second spike. The module PRD's option of running both engines was already rejected there (D2).

Satori (JSX to a single SVG) and `@react-pdf/renderer` (flexbox to PDF) are the other code paths people reach for. Satori is an Open Graph image tool. React-pdf does not do paragraph composition, bleed, or running heads at a typesetter's level. Neither is the brochure engine.

| Alternative | Assessment and recommendation |
|---|---|
| WeasyPrint | A non-browser, open-source HTML/CSS paged-media engine ([official documentation](https://doc.courtbouillon.org/weasyprint/stable/)). It could consume Astro-built HTML and shared tokens. Reject a parallel v1 spike: adapting screen components and proving pagination, font metrics, and the same QA still require a print template; this is a scope/validation cost judgment, not evidence it cannot typeset. Keep spec-shape-only reuse as the default pending Casey decision C |

The Astro reuse verdict is a recommendation for Casey decision C in section 11.2, not an agent-settled product decision.

### 4.4 Recommendation

Typst compiles the brand-critical brochure PDF. Page PNGs are rasterized from that exact PDF with pinned tools; they are not a separate Typst preview. Personas never write Typst (D5). The new spec-to-Typst generator takes schema-validated YAML/JSON and Markdown fields. A failed fit blocks review; no page rescale.

The first family is `brochure/spread`, exactly two pages. A comparison is a single `kind: table`, not a row of cards. Machine checks count unbordered equal regions too; declaring zero cards cannot bypass them. The quality ceiling is the chosen composition and the absolute eval in section 7, not merely improvement over the legacy PDF.

**First spike task and risks.** Pin the compiler, rasterizer, D2, font artifacts, and generator. Confirm a metadata round-trip with the chosen compiler's actual CLI (`eval` if supported; document a verified `query` adapter otherwise). The earlier assertion that Typst 0.15, `page.bleed`, and `eval` are available is not an implementation fact. Neither bleed nor PDF/UA is needed for v1. Generate or obtain licensed static Manrope Regular, Italic, SemiBold, and Bold TTF artifacts; verify actual style coverage and metrics in both D2 and Typst. Manrope distribution/style availability and variable-font default-instance behavior are risks, not proof that all four styles exist. If an italic cannot be licensed/produced faithfully, stop that style and return to Casey rather than silently synthesizing or substituting it. Record hashes and licenses. `--font-path` alone does not prove embedding; `pdffonts` does.

### 4.5 Where the composition comes from (B1 option c)

Before template implementation, the runner creates **three distinct wireframe compositions** (type-led asymmetric spread, diagram-led spread, and editorial proof-led spread) from a **named reference set**. The phase 1a card must identify each real reference by title, company/designer, URL or preserved file, and the specific composition judgment it teaches; do not copy identity, art, or copy. Include a designer-made peer-company brochure as section 7's anchor. No verified peer artifact or gallery is supplied in this repo, so selecting and naming the actual set is the first card deliverable, not an invented source in this PRD.

Run machine checks and the calibrated critic on all three; Casey picks at the wireframe gate. **“Composition accepted by Casey” is an explicit exit of template work**, independent of each asset's later wireframe lock. Store the selected composition and rationale with the template golden. If a candidate needs revision, keep the two-template-revision budget. The first escalation is a human designer, named on the card by Casey, making a Figma or Penpot mock; the runner translates that mock to Typst, using **Figma MCP read** for measurements when Figma is chosen. A human designer is not the coding runner role. Cloud exposure is governed by section 11.2 D. Canva can follow only after two failed template revisions and this human-mock escalation.

### 4.6 Relationship to the approved shared renderer (#1124)

Verified against `fleet-rendering-prd.md` F1–F4, F12, N1–N6, X2, sections 6.1–6.2, plus `services/render/README.md`, `services/render/src/{html,validate}.js`, and `services/control-api/src/renderservice.js` on main `ae2051ed` (2026-11-05). Code in git is not proof of live enablement; no cluster or secret was inspected.

| Work | PageForge integration |
|---|---|
| Mermaid to SVG/PNG, neutral or supported brand theme | Call the shared `diagram_render` through the tenant Control API route `/api/tenants/:slug/render/diagram` and existing spoke control-api plugin/proxy. Use returned `checks[]` and preview before embedding; keep source + artifact. No local mmdc or Chromium. Shared Mermaid has its own 3-round cap; PageForge's asset critic stays at two FIX rounds |
| Existing self-contained HTML to PDF and previews | If needed for an archive/comparison, call entitled `html_render` through `/render/html`; no new private Gotenberg. Preserve the original legacy PDF as the comparison of record. Do not route new brochure authoring back to HTML or enable deprecated Pulse routes in this job |
| Brand-critical two-page brochure | Per-spoke Typst remains justified: fixed template geometry, region metadata and brand font control. Fleet X2 and section 6.1 explicitly leave this lane to PageForge, so the accepted one-renderer-per-spoke default is retained **for Typst collateral only**, not fleet basics |
| D2 diagram inside that brochure | Per-spoke D2 plus bake/sidecar checks remain justified for brand-font measurement and arrow geometry; fleet X2 excludes D2 and the current API accepts Mermaid only. Any ordinary Mermaid request uses the shared service instead |
| PNG previews of a Typst PDF | The shared code has a PDF raster helper, but `/v1/html` accepts HTML, not an arbitrary PDF, and `/v1/mermaid` accepts Mermaid. Reuse the existing poppler preview approach in the collateral worker with pinned 144-ppi checker rasters; do not claim an upload-PDF API exists. Sharing that helper as a library is future implementation work, not an invented endpoint |
| Tenancy, fonts, storage | Shared calls follow fleet scoped identity, no-egress inputs, content-free audit, stateless scratch and caller-owned storage. Do not upload custom Manrope files to the shared Mermaid API: its closed curated font set differs from the collateral brand kit. Store collateral only in tenant assets, never a hub cache or `documents/` |

No #1124 conflict with the seven accepted defaults was found: F12/X2 preserve Typst and section 6.1 preserves its spoke lane. Sending brand-critical D2 or custom fonts to a hub would change those boundaries and is Casey decision E; do not silently expand the fleet API. Any newly discovered capability or tenancy conflict stops only the affected integration and is recorded for Casey.

---

## 5. Diagrams

### 5.1 Why a reusable SVG file never worked

The legacy diagram was a hand-authored SVG with absolute coordinates, embedded in the HTML brochure and intended for the website as well (collateral PRD 2.1 and cause 5). The skill's own note is that `marker-end` arrowheads drift in the PDF. Four mechanisms, all visible before a critic is involved, explain the overflow and the wrong-way arrows:

1. **The box was drawn, then the words were typed into it.** SVG text does not wrap to a shape. Line breaks are authored by hand. A longer label, or the same label in a different font, paints outside the rectangle. The HTML showed this before Gotenberg ran, which matches Casey's report.
2. **The font that measured the label was not the font that drew it.** The brand face was often not embedded (collateral PRD cause 2). Fallback metrics are wider or narrower, so a label that fit the editor overflows the PDF, and the reverse.
3. **Arrowheads were markers, not geometry.** An SVG `marker` with `orient="auto"` sits in its own coordinate system on the end of a path. Chromium has a real history of aiming that marker wrong: degenerate curve segments oriented markers to 0° ([crbug 450368](https://bugs.chromium.org/p/chromium/issues/detail?id=450368)), and a 2023 print bug distorted marker arrowheads on later pages ([crbug 1417631](https://bugs.chromium.org/p/chromium/issues/detail?id=1417631)). PDF converters repeat the class of bug ([SVG-to-PDFKit #43](https://github.com/alafr/SVG-to-PDFKit/issues/43)). The legacy skill recorded the fleet's case of it.
4. **One viewBox, two columns.** A diagram drawn for a web column has a fixed size. Placed in a narrower brochure column it is scaled, and hairlines, type, and arrowheads scale with it, or it is left unscaled and overflows the column. CSS on the website can restyle `svg text`. The print pipeline often cannot. `foreignObject` HTML inside an SVG is not a portable way to get wrapping: PDF renderers drop it or draw it differently from the browser.

D2, the engine the module PRD already selected, solves measurement and then reintroduces mechanism 3 in its SVG writer. The CLI measures labels with a font ruler and can be given brand `.ttf` files for regular, italic, bold, and semibold (`--font-regular` and its siblings). Missing styles fall back to Source Sans Pro ([D2 fonts](https://d2lang.com/tour/fonts/)). The SVG renderer then references arrowheads with `marker-end="url(#…)"` (`d2renderers/d2svg/d2svg.go`). Embedding that SVG in a PDF inherits the marker bugs. D2 also does not shrink type to fit. Its own troubleshooting says a label that renders too wide needs newlines, and a crowded node needs an explicit width and height ([D2 troubleshooting](https://d2lang.com/tour/troubleshoot/)). Arrowhead labels are not auto-laid-out ([D2 connections](https://d2lang.com/tour/connections/)).

### 5.2 The approach that works

The reusable object is the diagram source, rendered at a target width with the brand font files. It is not an SVG checked into both the site and the brochure.

1. The author writes D2 for the brochure; a runner node-edge JSON input is deferred. Ordinary Mermaid uses section 4.6's shared service. Labels are the words, not positioned text.
2. The renderer passes the brand TTFs. D2's CLI accepts `.ttf` only, so the brand kit's diagram fonts are TTF files. An OTF-only kit fails validation with the missing file named. Supply every style or accept the documented Source Sans fallback, which the brand check treats as a failure for a customer piece. Sketch mode is off.
3. Layout is dagre or ELK, selected per template. ELK is the engine when a container needs a width ([D2 layouts](https://d2lang.com/tour/layouts/)). Node size comes from the measured label plus the theme padding. The box grows from the text. Type is not shrunk to fit. A label that still exceeds the template's maximum node width fails the render and asks for a newline or a split, which is the D2-documented fix.
4. **Bake arrowheads.** Before the SVG is placed in Typst or in an HTML page, expand each `marker` into a polygon in the same user space as the path, using the marker's endpoint and tangent, then delete `marker-start` and `marker-end`. The baked file contains no `marker` elements. The renderer also writes `edges.json`: for each edge, the source id, the target id, the tip point, the last segment's tail point, and both node rectangles.
5. **Direction check**, on `edges.json`, not on a vision guess. The tip lies within 2pt of the target rectangle's boundary. The vector from tail to tip has a positive dot product with the vector from source center to target center. The tip is closer to the target center than to the source center. Any miss fails `arrow-direction`. A drawing reversed relative to its source cannot pass; a backwards edge in the source still needs the arrow-semantics wireframe review.
6. **Text check.** Each label's measured box lies inside its node box with the theme padding. D2's ruler is the measurement. The SVG is not re-measured with a different font.
7. The brochure includes the baked SVG at the reserved column width. Website reuse at a second width is phase 5; website Mermaid already follows an earlier change's committed SVG + `.mmd` pair. No second-width proof is required to exit phase 1.

Illustrations that are not node-edge diagrams (a product mark, a composed visual) are runner-owned art in the template, or a photo the brief names. They are not a persona-drawn SVG. They still pass collision, contrast, and ink-boundary checks. v1 adds no private Mermaid or Chromium engine beside the justified D2 collateral lane.

Diagram-label shrinking is rejected; brochure copy-fit is separate (Casey decision B, section 11.2). Proposed copy-fit: first rewrite to the wireframe character budget, then permit at most one downward step in the template type scale, never below the `type-size` floor; then fail. Until Casey resolves this new decision, rewrite then fail is the conservative behavior, not a claim that auto-fit was approved. It is how labels become unreadably small and then pass a naive "inside the box" test. The pass condition is: the font size is the theme size, the box fits the text, and the arrow was computed from the boxes.

---

## 6. Automated visual QA

The reviewer inspects the rendered page. It does not inspect the MDX and call that a review. A vision model is one stage, and it is not the stage that sees every pixel. Vision models miss a two-point overflow and invent a structural miss; the legacy critic did the second of those (quality plan, cause 4, the G2 Aspen scar). Geometry and raster measurement run first. They cover every labeled region and a sample under every text run. The vision critic runs second, on the page PNGs, and cannot waive a geometry `fail`.

Region `metadata` carries ids, kinds, declared boxes/constraints, resolved positions and measured content sizes for diagnostics. Phase 1a must verify extraction on the pinned compiler. Metadata is the template's own report, so it cannot independently prove containment or collision. Extract glyph boxes from the **PDF** (`pdftotext -bbox-layout` or a pinned PyMuPDF text dict), plus diagram stroke/label geometry, and compare those to the declared regions. Uninstrumented ink fails closed. Outlined artwork must have a declared art region and raster coverage; never recover text from outlined SVG and pretend it is independently measured PDF text.

### 6.1 Geometry and pixel checks

Each row writes `pass`, `warn`, or `fail` to `checks.json` with the page, the region id, and the measured value. `fail` blocks every human gate.

| Id | What is measured | Pass |
|---|---|---|
| `fonts-embedded` | `pdffonts` | Every font is embedded and is a family in the brand kit |
| `pages` | `pdfinfo` | Count equals `expected_pages`. The brochure template is 2. A third page fails |
| `overflow` | Metadata: measured content width and height versus the region box | Content width and height are each ≤ the box. No page-level rescale. `clip: true` is forbidden on a text region, so overflow cannot be hidden by painting it away |
| `collision` | Region rectangles plus independently extracted PDF glyph ink and diagram strokes | Region intersection area ≤ 4pt² unless mutually declared `overlap`. Glyph-to-glyph and glyph-to-diagram-stroke intersections fail except intended font shaping/kerning within a text run and declared layering. Bounding-box-only suspicions require ink-mask confirmation. Test these exceptions against fixtures; no blanket text-region exemption |
| `ink-outside-regions` | PDF glyph boxes and non-background raster ink against union of declared regions | Every glyph is contained in its declared region; every non-background pixel is within declared content/art/chrome regions (1 raster pixel antialias tolerance). Full-page decorative backgrounds are separately masked and cannot authorize text outside a region. Uninstrumented text or art fails closed; bleed is not enabled in v1 |
| `arrow-direction` | `edges.json` from the bake step | Section 5.2 step 5, for every edge. A diagram with no sidecar fails closed |
| `alignment` | Region edges against the template grid (column edges and a 4pt grid) | Every edge is within 0.75pt of a grid line, or the region is tagged `align: free` in the template. A free tag is template code, not a spec field |
| `contrast-tokens` | Brand-kit forbidden pairs and WCAG 2.2 | Every declared text and background pair meets 4.5:1 for body and 3:1 for large text ([WCAG 2.2](https://www.w3.org/TR/WCAG22/), [G18](https://www.w3.org/WAI/WCAG22/Techniques/general/G18)). Gold on a light field is a forbidden pair for Brightwire |
| `contrast-raster` | A plate PNG of the page with text regions filled by their background and no glyphs, sampled inside each text box | Median color versus the text color meets the same ratios. This catches type on a photograph or a gradient, which the token pair cannot see. Module PRD 3.6 said per-render sampling was unnecessary. That sentence is withdrawn |
| `grid-of-boxes` | All content regions, including unfilled/unbordered text columns and bands, whose width and height match within 8% | Fewer than three near-equal regions share a row or column (common top or left within 4pt), regardless of `kind: card` |
| `dominant-entry` | Declared content-region areas per page, excluding decorative background/chrome | Largest region ≥ 1.5× next largest, or a declared `entry` region covers at least 25% of usable page area; the critic still judges whether it reads as an entry |
| `chrome` | PDF text/ink and template chrome declarations | Running head and folio present wherever declared, with one consistent treatment; a page exempted by the template (e.g. cover) has no stray/dead header |
| `edge-label-collision` | Diagram label ink, edges and node geometry | No edge label intersects another label or node border; no edge crosses a non-endpoint node. Source/target boundary contact is expected |
| `widow-orphan` | Line metadata: page, y, paragraph id, role | No paragraph places exactly one line on a page. No heading is the last block on a page while its following block is on the next page. Typst already avoids a single leftover line and makes headings sticky ([`pagebreak`](https://typst.app/docs/reference/layout/pagebreak/), [`block.sticky`](https://typst.app/docs/reference/layout/block/)). The check catches a template that bypassed both with `place`. A minimum of two lines, in the CSS `widows` sense, is not available as a Typst setting (historical [typst#5931](https://github.com/typst/typst/issues/5931); verify against the pinned compiler) and is not a v1 fail |
| `type-size` | Template minima | Body, caption, and diagram labels meet the brand kit floors |
| `claims` | Spec against the claims file | Every `stat`, named customer, quote, and result has a `source` that resolves. A `placeholder: true` field fails this row on a content render. It is legal on a wireframe render, which cannot be published |
| `pdf-meta` | Document info | Title and language set. PDF/UA and archival/press variants are deferred; no unsupported conformance claim |

`empty-bottom` from the module PRD stays a `warn` on body pages of a longer report. It is not a fail on a designed brochure cover, where a large quiet area can be the composition.

### 6.2 What "pixel-by-pixel" means in this pipeline

The checker uses a 144-ppi page raster and a background plate; it examines all non-background pixels for ink containment and samples under every text run for contrast. Glyph and stroke collision uses independent PDF ink, not only metadata rectangles. CI diffs the fixed-input template golden at the module PRD's 0.5% pixel threshold, after deterministic render proof; a changed golden needs review. This is measured coverage with documented raster tolerance, not a claim that vision can scan every pixel.

### 6.3 Vision critic

After geometry is green, the author walks the rubric on the page PNGs, then the critic walks it. The critic's model family is not the author's (section 9). Inputs are the page PNGs for that version id, the rubric ids, and the claims file. A DOM dump is not an input. Output is `SHIP`, `FIX`, or `ESCALATE`. Each `FIX` item is a page number and a rubric id from section 7.1. Two `FIX` rounds. The critic does not edit the spec.

The vision rows are the ones geometry cannot decide: whether a reader can name the job of the page, whether there is one entry point, whether the page would still be the same page with a different logo, and whether the ask is visible. Arrow fidelity, overflow, contrast, equal-region structure and chrome are machine rows. Semantic arrow direction remains a human wireframe prompt; a machine pass alone cannot establish a good composition.

### 6.4 Defect corpus

Casey has no saved good and bad gallery. The corpus is built, not discovered. Acceptance: at least one isolated fixture per active machine fail id (17 rows in section 6.1), plus the mutations and vision fixtures below; each must fail its intended id and the fixed counterparts must pass.

- One fixture per `fail` id in section 6.1, each with that defect and no other: overflowing copy, a reversed edge, two overlapping regions, a gold-on-light pair, a heading stranded at the bottom of page 1, three equal cards, an unsourced stat, a font outside the kit.
- The legacy HTML and PDF, once the migration audit's preservation copy exists, are scored with the same checks and kept as the "before." They are expected to fail. They are not the golden.
- Add mutation fixtures generated from a fixed golden: copy +20%, an edge reversed relative to declared topology, a region nudged 6pt, and a gold-on-light swap. Include unbordered equal columns and stacked equal bands, missing metadata, out-of-region glyphs, glyph/stroke collisions and absent dominant entry. Do not rely only on hand-built examples from checker authors.
- Vision calibration: Casey labels at least a box-collage and a no-entry-point fixture, plus the accepted composition golden (legacy pages may join after preservation). For initial calibration before a template golden exists, Casey labels a good peer-reference page as the provisional vision golden; this is reference labeling, not approval of an unchecked generated asset. The critic must FIX both bad classes and SHIP that labeled good page before reviewing generated work. Replace/add the accepted composition golden and rerun calibration once it exists. The same set gates the cheaper-critic bake-off.
- The accepted wireframe and the accepted brochure are goldens. They must pass. A check that fails a golden is a broken check or a broken golden. The check is not disabled to clear it.

The corpus is a CI target of the module. Until every fixture fails its own check, the checker is not allowed to stand in front of a person, because a green light would be unearned. Building the fixtures is part of the spike (section 10), not a later hardening pass.

### 6.5 Retiring human gates (manual in v1)

Record the counts and reviewed version ids on the card in v1; no automated retirement service, version-id sampling machinery or counter database is in scope. At spot-check time record a manual 1-in-5 selection plus every new template. Planning assumption, to validate with Casey: 1–3 external assets per month, not observed usage; 15 clean assets could take 5–15 months or longer after resets, so there is no calendar promise.

Each counter is consecutive external assets on one spoke. A miss on that gate resets that counter to zero. Internal drafts do not increment the counter.

| Gate | Who, at the start | Spot-check | Retired | What a miss is |
|---|---|---|---|---|
| Wireframe | Casey, every external asset, and only after geometry is green | After 8 consecutive assets with zero layout redlines, and only while the defect corpus has zero false negatives on overflow, collision, arrow direction, alignment, contrast, and grid-of-boxes. Then 1 in 5 assets, chosen and logged manually on the card, plus every asset whose template version is new | After 15 consecutive assets with zero layout redlines, same corpus condition. New template versions still stop for him | He rejects the wireframe for overflow, collision, an arrow, alignment, contrast, a card grid, or hierarchy. A copy edit is not a layout miss |
| Content | The requester, every external asset | None. This gate is on or off | After 10 consecutive assets where the person found no invented claim, no unsourced number, and no quote the claims check had marked `pass` | A claims or copy defect the checker accepted. A layout complaint at this gate is sent back as a withdrawn wireframe lock, and it counts against the wireframe counter |
| Final publish | Spoke admin, every external asset | Does not become a spot-check | Does not retire | Any reason. The approval is the product decision, not a defect counter |

Zero false negatives means: on the current corpus, every seeded defect fixture fails, and every legacy page that a person has labeled with one of those defect classes also fails the matching check. A fixture that passes is a false negative and blocks retirement, and it also blocks the claim that the checker is ready for the first real brochure review.

---

## 7. Rubric and the first eval

### 7.1 Vision rubric

Scored on the page PNGs of that version by the critic, then Casey for the eval; record each scorer's name per row. `SHIP` is every row `pass`.

| Id | Pass |
|---|---|
| `job` | A reader can say the one job of the page in a sentence |
| `hierarchy` | One entry point, then support, then proof, then the ask. Scanning does not require reading every line |
| `brand` | Kit colors and the correct logo variant. No second palette, no stock gradient, no face outside the kit |
| `distinctive` | The page would not fit another company by swapping the logo. The headline is this offer |
| `density` | The brief's content is on the page, with quiet areas that the template intended. A sparse title stretched to a page fails. A collage fails |
| `ask` | One next step, visible without hunting |
| `proof` | Numbers and quotes on the page match the claims source |

`grid-of-boxes`, `chrome`, overflow, and arrows are machine rows in section 6. They are not re-scored by the critic.

### 7.2 Eval: one two-page brochure

The first eval target is a two-page brochure. The three assets in the quality plan (Sales Overview, the governance one-pager, the longer brochure trail) stay on the list for later. They are not the spike.

Claims are transcribed by a person from the preserved AI Control Plane brochure PDF (the canon pack and the 2026-06-22 trail named in the quality plan, section 4.2). The model does not reconstruct claims from memory. The new piece is two pages even if the legacy file is longer. The comparison is the quality of the page, not equal length. If that PDF cannot be found, phase 1b stops (phase 1a continues) until the audit's preservation step produces it, or until Casey names a different claims file (decision 3).

Protocol:

1. **Phase 1a:** the runner produces three distinct placeholder wireframes from the named reference set (4.5). All applicable machine checks and calibrated critic pass; Casey picks and accepts the template composition. No legacy claims needed.
2. **Phase 1b, after preservation:** a person writes the claims file from the legacy PDF or Casey's replacement. The author prepares the asset wireframe against the accepted `brochure/spread` template; structure changes require a fresh Casey acceptance.
3. The author fills the locked regions from the claims file. Geometry must be green. At most two critic `FIX` rounds.
4. Score the legacy PDF, new PDF, and one **designer-made peer-company brochure** side by side from page images. The peer is a quality anchor, not a template or a source of claims. The phase 1a card records its company, title, source URL/file and designer provenance; do not assert an unverified example is designer-made. Name the scorer in every row: **checker** for each machine row, **critic then Casey** for each vision row. Record pass/fail, page, reason and scorer; if the peer has no metadata, record the affected machine rows as unavailable, never passed. The new PDF must have all machine rows measured and passing.
5. Casey's pass condition, all required: he prefers the new pages on `job`, `hierarchy`, `brand`, and `distinctive`; the new file has zero machine `fail`; he does not redline a card grid or an invented proof; **"Would you send this to a customer as-is?" = yes**; **"Does it look AI-built?" = no**. The peer anchor makes this an absolute quality bar, not just improvement on a rejected page. Record Casey's answers verbatim.
6. Keep the legacy/new pair, peer reference, all rubrics with scorer names, and his absolute answers and note as the golden for `brochure/spread`. Later CI diffs the template against this golden.

A template that cannot hold the content is a template revision, up to two revisions. After those two failed revisions, first use the human-designed mock escalation in section 4.5; if that still fails, open the conditional Canva fallback in section 8. It does not trigger a return to hand-written HTML.

---

## 8. Canva, Figma, and the other design tools

This section is the general practice, not a water-industry practice. It is what the tools are for, what an agent can actually call, and the choice for PageForge.

### 8.1 What people use

Print designers producing a multi-page brochure use Adobe InDesign: master pages, paragraph styles, bleed, and a preflight. The automation product in that family is the InDesign API on Firefly Services: data merge from a file plus an InDesign template, PDF renditions, and custom scripts ([InDesign API overview](https://developer.adobe.com/firefly-services/docs/indesign-apis/)). Marketing teams that need speed use Canva: a Brand Kit (logos, colors, fonts) plus a Brand Template whose fields are filled, including by the Autofill API. Adobe's own write-up of GenStudio splits the same way: guidelines, plus Express templates with locked layers. Product and brand designers use Figma for components, auto layout, and variables, and they export PDF when they need a file to send. Figma's own export help describes that PDF as PDF 1.7 with text as glyphs, and it does not document bleed or CMYK ([Figma export formats](https://help.figma.com/hc/en-us/articles/13402894554519-Export-formats-and-settings-for-static-designs)). Print plugins (Print for Figma, Printery) add CMYK, bleed, and PDF/X. Those plugins are not the MCP export path. Penpot is the open-source design tool in this set. It stores designs as SVG and CSS, it can be self-hosted, and it has an official MCP server.

None of these products get a good brochure by letting a model draw freely on a blank page. Canva's own guidance, already cited in the quality plan, is that a Brand Kit without a template produces a brand-colored freeform design, and the consistent result is the template and the kit together. Adobe's InDesign API is data merge into a template a designer built. The coding-tools version of that sentence is section 4.4.

### 8.2 What an agent can call

| Tool | What an agent can do, as documented | What it does not do |
|---|---|---|
| Canva Connect and the Canva MCP | `autofill-design` fills tagged fields on a Brand Template or an existing design ([autofill-design](https://www.canva.dev/docs/apps/mcp/tools/autofill-design/)). `POST /v1/autofills` is the REST call. As of 2026-09-23 Autofill is available on Pro, Business, and Enterprise, not only Enterprise ([Canva community](https://community.canva.dev/t/autofill-apis-are-now-available-on-canva-pro-and-above/8922)). `POST /v1/exports` exports PDF, PNG, and PPTX. Download URLs last 24 hours ([create export job](https://www.canva.dev/docs/connect/api-reference/exports/create-design-export-job/)). The PDF `size` parameter is documented for Canva Docs only, so a brochure exports at the size the design already is | Invent a composition. Set bleed, crop marks, or PDF/X through the export call reviewed here. Keep drafts inside the tenant: the design lives in Canva |
| Figma remote MCP | Read design context, and write frames, components, variables, and auto layout into a file ([write to canvas](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas/)). Writing is in beta, needs the remote server, edit access, and a Full seat outside drafts. `generate_diagram` writes FigJam from Mermaid. Export of a frame is the PDF 1.7 described above | A Brand-Template-style field lock for print. Bleed and CMYK in the native PDF. A tenant-local file: the source is Figma's cloud |
| Penpot MCP | Official server, now in the Penpot repo (the standalone `penpot-mcp` repo was archived 2026-02-03). Agents run plugin-API code against the open file: create and edit layers, tokens, and components, and export a shape ([Penpot MCP help](https://help.penpot.app/mcp/)). Self-hosting keeps the file in the tenant | Typesetting, bleed, or a paragraph composer. A guarantee that agent-drawn frames escape the card-grid look |
| Adobe InDesign API | REST, OAuth server-to-server, scope `indesign_services`. Data merge, PDF rendition, custom scripts ([getting started](https://developer.adobe.com/firefly-services/docs/indesign-apis/getting-started/)). This is the professional print pipeline | An open-source or in-tenant runtime. A marketing-team tool Casey's personas can treat as lightly as a git template. Adobe Express's separate API is still a beta with an access form ([Express API](https://developer.adobe.com/firefly-services/docs/express-api/)) |
| Typst, D2, the site kit | Sections 4–5: source in git; Typst/D2 collateral per spoke, covered Mermaid/HTML via shared service; checks in CI | A model that composes a new brochure the way a designer does |

### 8.3 Decision

v1 starts with Typst, constrained YAML/JSON specs, D2 collateral diagrams and the checker, reusing shared rendering per section 4.6. Human mock work is the first composition escalation: Casey names the designer on the card; they provide a Figma or Penpot mock, and the runner reads measurements and translates it. Figma's RGB PDF 1.7 is adequate as a leave-behind reference. Its real limits as the automated production path are beta write automation, no Brand-Template-style field lock, and a cloud source of truth, not lack of CMYK.

After two failed template revisions and the human-mock escalation, Casey may activate Canva Connect. **The human designer Casey names on the card builds the Brand Template**, at the fixed two-page size, and the runner wires Autofill from the claims file. Canva sends the template and the data to Canva, which the module PRD tenant boundary (D4) does not allow without a separate decision, exactly as for Adobe. “OK to send Brightwire claims and template to Canva” must be explicitly answered in section 11.2 D before activation; accepting the fallback sequence is not blanket cloud-data approval. Apply the same exposure review to a Figma cloud mock; use tenant-hosted Penpot and placeholder claims while unresolved.

Pull exported PDF and PNGs into tenant assets within the documented download-URL lifetime; Canva is not the system of record. Run all independent PDF/raster and vision checks that apply. Defer engineering on Canva field-bound checks until fallback fires; name unavailable checks `skipped` with reasons and return to Casey, never equate a skip with the all-pass Typst exit. Canva-native diagrams remain out until arrow geometry can be checked. Do not silently lower the absolute quality bar.

InDesign remains an explicit commercial-print/data-exposure decision outside v1. It sends the template and the data to Adobe, which D4 does not allow without a separate decision. If templates remain dull, commission a human composition rather than expanding the persona critic chain.

---

## 9. Model policy

Premium models now. Cost optimization after the brochure eval passes and the defect corpus is clean.

The [model-matrix PRD](model-matrix-prd.md) puts frontier models in class B (Claude Opus 5, Claude Fable 5, GPT-6 Astra, GPT-5.6 Sol, and the others listed there) and says a premium model is reached by an explicit alias, never by falling through from `default` or from a retired `Auto` alias. PageForge follows that.

| Seat | Alias | Rule |
|---|---|---|
| Author (`diana-designer`), for this module's turns | An explicit class-B alias from the fleet catalog at implementation time | Not `default`, not a hidden Auto alias, not a class-A model |
| Critic | An explicit class-B alias in a different family from the author, able to take images | The model-matrix `judge` rule: the grader is outside the author's family. The old hard pin `litellm/gemini-2.5-pro` stays retired (the matrix dated that retirement 2026-10-16) |
| Template engineer | The runner `coder` alias | Unchanged. Template work is code |
| Checker | No model | Section 6.1 is deterministic |

The alias strings are chosen when the spike is implemented, from the catalog that is actually served. This PRD does not add a new pin to `llm/models.yaml`.

A later phase may bake off a cheaper critic against the same machine and labeled vision calibration corpus and the golden brochure. The cheaper model replaces the premium critic only if it misses nothing the premium critic caught on that set, and nothing a person caught in the content-gate counter. Until that bake-off, a spend cap must not downgrade the critic mid-render.

---

## 10. Phased rollout

No phase in this PRD is executed by the pull request that adds the PRD. Order is the quality order. The module PRD's package shape (chart, bucket, MCP server) is the build shape once phase 1 passes. Its P0 spike content is replaced by phase 1 here.

| Phase | Work | Exit |
|---|---|---|
| 0. Preserve and stop the broken path (parallel with 1a) | Keep flag false; audit #1085 preservation outside `documents/`; separate agent-packs task to remove phantom tool guidance | A person can locate and cite preserved claims for 1b, or Casey names a replacement; no live operation is authorized by this docs PR |
| 1a. Composition and machinery, no legacy claims needed | Pin compiler and verify metadata first; static fonts; named reference set and peer anchor; 3 distinct wireframes; new schema-to-Typst generator; template, D2 bake, checker, mutation/vision corpus; wireframe pick | **Composition accepted by Casey**; template golden passes; every machine fixture fails its intended row; vision bads FIX and golden SHIP; deterministic/performance proof below |
| 1b. Claims and brochure eval, after audit preservation | A person transcribes the preserved PDF or Casey's replacement claims; fill locked spread; checker and premium critic; side-by-side peer and legacy comparison | Section 7.2 absolute answers and all-pass machine bar, or reject with rubric id; accepted brochure golden. No module build until this passes |
| 2. Module spine, only after 1b passes on Typst | Opt-in assets bucket, per-spoke Typst/D2 worker, `mcp-pageforge`, shared rendering integration from section 4.6, read-only Pulse review; publish 403 without approval record | Persona renders via governed tools, checks green, docs bucket untouched; no private Gotenberg/mmdc |
| 3. Workflow | Skills, separate-family critic, two-round cap, structure-only lock, audited `collateral-publish` with site authority | Brochure reaches an approval request without Iris/Quinton gates |
| 4. Brightwire publish | Casey approves in the proper role | Brochure published or explicitly withheld with failing row; this docs PR authorizes neither |
| 5. Counts then breadth | Manual section 6.5 counters; only after brochure resolution: decks, PPTX, other spokes with their own kits, website second-width D2 proof, cheaper critic calibration | Counts and evidence on card; no retirement by date |
| Canva fallback | Two failed template revisions, human-mock escalation, then section 11.2 D clearance | Same absolute Casey bar; missing automated checks explicitly returned for decision |

**Phase 1a machinery acceptance.** At least 17 isolated machine fixtures (one per active fail id), all failing their intended check, plus four generated mutations, unbordered row/stack coverage, two labeled vision bad classes and the composition golden. All fixed fixtures and goldens pass. On the same fixed input, pinned compiler/fonts/generator/D2/rasterizer and fixed document timestamps, three clean renders must have the same PDF SHA-256, structure hash and raster hashes. Do not normalize away content differences to pass. Investigate nondeterminism before enabling golden diffs.

Measure render plus machine-check time over 20 warmed two-page runs on the declared runner hardware; proposed spike exit is p95 ≤ 60 seconds, with cold-start and vision time separately recorded. This is a new planning target, not measured performance; if missed, record actuals and seek Casey's exception before 1b review. Phase 1 is a runner spike, not a module install.

**Review surface.** Until Pulse exists, attach the exact version's two page PNGs, PDF, `checks.json`, structure hash and score sheet to the phase card. Casey responds on that card **accept** or **reject + rubric id**, including a composition pick for 1a and both absolute answers for 1b. The runner records his identity and timestamp; an agent cannot accept on his behalf. Reference selection, placeholder composition and checker work do not wait for the legacy claims PDF.

**Re-estimate (planning only, not a spend authorization).** Replace PF00's USD 40 / one week with 8–12 runner-days and USD 150–300 runner/model spend for 1a, plus 3–5 runner-days and USD 75–150 for 1b (total 11–17 runner-days, USD 225–450), excluding audit/operator time, human designer fees and Casey review latency. Range reflects independent ink checks, generator, bake/sidecars, at least 17 fixture classes, mutations and critic calibration. Validate after the compiler/font probe; do not present historical PF00 as the new quote.

### 10.1 Deferred from v1 (accepted R1 cuts)

- Print variant and `bleed` row: screen RGB first; future commercial print needs a new decision.
- PDF/UA in `pdf-meta`, and a separate `brand-colors` channel-delta check: retain title/language, brand tokens and raster contrast.
- Photo-DPI checks while the spike has no photos. Keep meaningful alt text required for figures; if photos enter scope, add a suitable DPI criterion before accepting them.
- Brochure diagram reuse on the website at a second width (G6): phase 5; existing fleet Mermaid website contract remains unchanged.
- Runner node-edge JSON input: author D2 source is sufficient.
- Reimplementation of Canva field-bound checks: only if the fallback actually fires.
- Automated gate-retirement machinery: manual card counts and spot-check choices in v1; the accepted 8/15/10 thresholds remain.

---

## 11. Decisions

### 11.1 Resolved on 2026-10-27

| # | Question | Resolution |
|---|---|---|
| A | Where are the good and bad examples? | None were saved. The defect list he named (overflow, wrong-way arrows, pages that were never visually inspected, card grids) is the corpus in section 6.4 |
| B | What is the first piece? | A two-page brochure that is a composed spread. The quality plan's three-asset spike is narrowed to that brochure, with the other assets later |
| C | Reuse Astro and MDX? | Moved to Casey decision C in 11.2; spec-shape-only is the recommended default, not recorded as settled |
| D | How do diagrams work? | D2 source, brand TTFs, layout engine, markers baked to polygons, direction checked on `edges.json`. One SVG file is not shared across web and print (section 5) |
| E | Which design tool should agents drive? | R1 option c accepted 2026-11-05: three runner compositions, Casey pick; human Figma/Penpot mock first escalation; conditional Canva after two failed template revisions. Cloud exposure still needs decision D |
| F | What is the review order? | Brief, then wireframe with Casey, then content, then spoke-admin final. Geometry before any of the visual human gates (section 3) |
| G | When do human gates go away? | Wireframe and content retire on the counters in section 6.5. Final approval does not |
| H | Which models? | Explicit class-B aliases now. Cheaper critic only after a bake-off against the corpus (section 9) |
| I | Who publishes? | Spoke user requests. Spoke admin approves. Agents never approve. `pulse-admins` does not approve. Amends module PRD D7 |
| J | Iris and Quinton | Off the new path. Footguns move into checks |
| K | Generative imagery | Out of v1 |
| L | Engine before the spike | Typst. Confirmation is decision 1, after he sees pages, not a second research pass |

### 11.2 Decision register

**DECIDED by Casey on 2026-11-05:** the seven Oct 27 defaults, by “proceed with recommendations” in the thread/post recorded above. R1 is accepted as recommended and S2 is closed. This is design authorization, not a deployment or publish approval.

| # | Accepted default | Fleet rendering PRD reconciliation |
|---|---|---|
| 1 | Typst first; Canva only after two failed template revisions. R1 adds human mock as first escalation before Canva | F12/X2 leave brand-critical Typst as the plan of record; shared HTML is not a new brochure fallback. Canva cloud-data approval remains D below |
| 2 | Screen RGB leave-behind; no CMYK, PDF/X, print variant or bleed row in v1 (accepted R1 cut) | No change |
| 3 | Two pages, claims transcribed by a person from the preserved AI Control Plane PDF; Casey may name a replacement if unavailable | No change; claims recovery blocks only 1b |
| 4 | Wireframe spot-check after 8 clean external assets; retire after 15; content after 10; misses reset that gate; zero corpus false negatives; final never retires | No change; v1 counts recorded manually on card |
| 5 | One renderer per opted-in spoke for Typst/D2 collateral | No conflict: fleet 6.1 explicitly retains this lane. Covered Mermaid and HTML use shared fleet rendering; no per-spoke Gotenberg |
| 6 | Casey only for Brightwire approval, with appropriate spoke-admin/hub-admin authority; no other approver until he names one | No change; agents never approve |
| 7 | Decks, PPTX and other spokes wait until brochure published or explicitly withheld; another spoke also needs its kit | No change |

**Open Casey decisions introduced or clarified by R1; do not silently resolve:**

| Id | Decision | Recommendation / safe handling while pending |
|---|---|---|
| B | Brochure copy-fit (S3): may the template shrink within the type scale? | Rewrite to character budget first; at most one scale step, never below floor; then fail. Pending approval, rewrite then fail; do not shrink diagram labels |
| C | Astro component reuse (S4): spec shape only, or add WeasyPrint investigation? | Spec shape/tokens/roles only; YAML/JSON plus Markdown fields, no executable MDX. No second engine spike pending Casey's answer |
| D | Is it OK to send Brightwire claims and template to Canva? May a human use a Figma cloud mock with them? Who is the human designer? | Casey names the designer and explicitly clears destination/data before exposure. Until then use placeholders and tenant-hosted Penpot. Canva sequence approval alone does not waive D4 |
| E (conditional) | A requirement to put brand-critical D2, custom fonts, or Typst PDF raster input into the shared fleet service would change its current API and/or D4 | No such change is required by #1124. If it arises, stop that integration and return the specific capability/tenancy conflict to Casey; retain the accepted spoke lane |

Unchanged: opt-in module, separate tenant assets bucket, no persona bucket credentials, Motion Deck out. No new live access or implementation is authorized by this edit pass.

### 11.3 Amendments to the module PRD

| Module PRD | This PRD |
|---|---|
| D2 Typst for every PDF and raster | Amended scope: Typst for brochure PDFs, raster from exact PDF; covered Mermaid/HTML use shared fleet service (4.6). Decision 1 and human-mock/Canva escalation govern the spike |
| D5 personas write specs, not Typst or HTML | Stands. The spec is non-executable YAML/JSON with Markdown fields (4.2) |
| D7 publish by `pulse-admins`, Control API later | Replaced. `collateral-publish` uses spoke-admin and hub-admin. Agents get 403 |
| 3.6 contrast is static, sampling unnecessary | Withdrawn. `contrast-raster` samples the plate on every render |
| 3.6 overflow via a Typst query label | Metadata retained as diagnostics; independent PDF glyph and raster ink checks fail closed (6.1). Markers baked for D2 |
| P0 spike is `report/brief` and the full brochure v3 | Replaced by section 10 phases 1a and 1b: `brochure/spread`, two pages, the geometry corpus, wireframe lock |
| Diagrams are D2 SVG plus a label bounding-box check | Kept, plus the marker bake and `arrow-direction` |
| O1 engine question | Becomes decision 1 here |

---

## Sources

Axle historical diagnosis read 2026-10-27; renderer integration and paths rechecked on main `ae2051ed` on 2026-11-05:

- [docs/plans/pageforge-quality-redesign.md](../plans/pageforge-quality-redesign.md), [docs/plans/pageforge-migration-audit.md](../plans/pageforge-migration-audit.md)
- [docs/prd/pageforge-module-prd.md](pageforge-module-prd.md), [docs/prd/pageforge-collateral-prd.md](pageforge-collateral-prd.md)
- [docs/prd/model-matrix-prd.md](model-matrix-prd.md), [docs/prd/human-role-ladder-prd.md](human-role-ladder-prd.md)
- [docs/runbooks/site-publish-roles.md](../runbooks/site-publish-roles.md)
- `services/site-builder/README.md`, `kit/src/content.config.ts`, `kit/src/styles/tokens.css`, `kit/src/components/FeatureGrid.astro`
- `services/pulse/lib/pageforge/inline.ts`
- [Fleet rendering PRD](fleet-rendering-prd.md) (#1124), `services/render/README.md`, `services/render/src/{html,validate}.js`, `services/control-api/src/renderservice.js`
- [WeasyPrint official documentation](https://doc.courtbouillon.org/weasyprint/stable/) (checked 2026-11-05; non-browser paged-media alternative)

External, retrieved 2026-10-27:

- [Canva, autofill a design (MCP)](https://www.canva.dev/docs/apps/mcp/tools/autofill-design/), [Autofill on Pro and above, 23 September 2026](https://community.canva.dev/t/autofill-apis-are-now-available-on-canva-pro-and-above/8922), [create design export job](https://www.canva.dev/docs/connect/api-reference/exports/create-design-export-job/), [applying Brand Templates](https://www.canva.dev/blog/developers/applying-canva-brand-templates/)
- [Figma MCP introduction](https://developers.figma.com/docs/figma-mcp-server/), [write to canvas](https://developers.figma.com/docs/figma-mcp-server/write-to-canvas/), [export formats](https://help.figma.com/hc/en-us/articles/13402894554519-Export-formats-and-settings-for-static-designs)
- [Penpot MCP](https://help.penpot.app/mcp/)
- [Adobe InDesign API](https://developer.adobe.com/firefly-services/docs/indesign-apis/), [authentication](https://developer.adobe.com/firefly-services/docs/indesign-apis/getting-started/), [Express API beta](https://developer.adobe.com/firefly-services/docs/express-api/)
- [D2 fonts](https://d2lang.com/tour/fonts/), [layouts](https://d2lang.com/tour/layouts/), [troubleshooting](https://d2lang.com/tour/troubleshoot/), [connections](https://d2lang.com/tour/connections/). Marker emission: `d2renderers/d2svg/d2svg.go` writes `marker-end`
- [Typst 0.15.0](https://typst.app/docs/changelog/0.15.0/) (historical feature claims require the pinned-compiler probe in 4.4; no v1 bleed or PDF/UA dependency), [page breaks, widows and orphans](https://typst.app/docs/reference/layout/pagebreak/), [block sticky and clip](https://typst.app/docs/reference/layout/block/), [metadata](https://typst.app/docs/reference/introspection/metadata/), [SVG export outlines text](https://typst.app/docs/reference/svg/), [typst#5931](https://github.com/typst/typst/issues/5931) (historical finer widow/orphan-count issue; recheck when pinning the compiler)
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/), [G18](https://www.w3.org/WAI/WCAG22/Techniques/general/G18)
- [Chromium marker orientation, crbug 450368](https://bugs.chromium.org/p/chromium/issues/detail?id=450368), [print marker distortion, crbug 1417631](https://bugs.chromium.org/p/chromium/issues/detail?id=1417631), [SVG-to-PDFKit marker orientation](https://github.com/alafr/SVG-to-PDFKit/issues/43)
