# PageForge 2.0 implementation plan (P3)

> **Superseded (2026-12-20):** This brochure-only plan is superseded by [PageForge 2.0 unified workspace plan](../plan/pageforge-2-unified-plan.md), which incorporates the 2026-11-19 approach audit ([pageforge-2-approach-audit.md](../reviews/pageforge-2-approach-audit.md)) and merges Editable Diagrams with draw.io (`docs/prd/drawio-diagram-editing-prd.md` v0.9) as Track A alongside the decoupled Track B brochure pilot.

| Field | Value |
|---|---|
| Status | superseded by `docs/plan/pageforge-2-unified-plan.md` (2026-12-20) |
| Date | 2026-11-10 |
| Kind | Implementation plan. Docs only. No product code, no fleet change, no flag flip, no live access is authorized by this file |
| Spec | [PageForge 2.0 PRD](../prd/pageforge-2-prd.md) (accepted R1 edit pass, 2026-11-05). Where this plan and the PRD disagree, the PRD is the spec |
| Diagnosis | [Quality redesign](pageforge-quality-redesign.md). [Migration audit](pageforge-migration-audit.md) (#1085) |
| Authorization | Casey accepted the R1 recommendations and the seven Oct 27 defaults on 2026-11-05 (PRD header). That approved the design, not a deployment or publish. Phase cards below carry their own gates |
| Boards | EPIC card 9000000000000001075 on the PageForge 2.0 board. Work cards C01–C17 are created from section 3 of this plan |

This plan makes the PRD's section 10 phases concrete: ordered tasks, dependencies, and the evidence each task must produce. It is a proposed execution order, not implementation authorization; each card is authorized by its own dispatch and review.

---

## 1. Ordered work (phase 1, the spike)

Phase 1 is a runner spike, not a module install. Nothing in it touches the Brightwire spoke.

| Order | Work | Dependency / proof |
|---|---|---|
| 1a.1 | Pin compiler, D2, rasterizer, generator and font artifacts. Test real metadata extraction CLI. Obtain licensed static Manrope styles; verify actual availability/metrics | First task; record version/hash/license and a tiny metadata round-trip. Missing styles return for decision; no fabricated italic |
| 1a.2 | Name the reference set and verify a peer brochure's designer provenance. Build three distinct placeholder wireframes | Independent of legacy claims. Source links/files and judgment notes mandatory; no identity copying |
| 1a.3 | Schema/generator, one two-page template, structure-only hash, D2 bake/sidecar, checker | Depends on the probe; all required rows measured independently where specified |
| 1a.4 | Isolated defects, fixed counterparts, mutations, vision calibration | Parallel fixture design after the checker contract; at least 17 classes; no false negatives; goldens pass |
| 1a.5 | Casey composition pick and machinery proof | Runner attaches PDF/PNGs/checks to the phase card; Casey accept/reject + rubric id. Three clean identical PDF/structure/raster hashes; 20 warm runs p95 render + check ≤60s on named hardware, cold/vision separate |
| 0 (parallel) | Separate audit/preservation and pack-guidance tasks | #1085 is merged audit documentation, not evidence that preservation is complete. An authorized operator must preserve outside `documents/` and identify the exact PDF. No live work by docs jobs |
| 1b.1 | A person transcribes claims from the verified preservation file, or Casey's replacement | Blocks only 1b. Record source file/hash, transcriber and date |
| 1b.2 | Fill the locked template, premium author / separate-family critic, absolute eval beside peer and legacy | All machine rows pass, ≤2 critic FIX rounds. Casey answers both absolute questions; a reject names the row |
| escalation | Human mock first; conditional Canva after two template revisions fail | Casey names the human; Figma/Penpot mock translated to Typst with read measurements. Cloud exposure approval before real data; no speculative field-bound code |
| 2–4 later | Module spine, shared render integration, governed skills/review, Casey publish | Only after 1b passes; separate implementation and live approvals. Keep the docs bucket untouched and publish 403 without an approval record |
| 5 later | Manual counters then breadth | Brochure published or explicitly withheld before decks/other spokes; own kit required; website second-width proof later |

Planning estimate (PRD section 10, planning only, not a spend authorization): phase 1a 8–12 runner-days / USD 150–300; 1b 3–5 runner-days / USD 75–150; total 11–17 runner-days / USD 225–450. Excludes operator audit time, human design fees and review latency. Validate after the probe. Supersedes PF00's USD 40 / one week.

## 2. Review surface

Phase card attachments of the exact version PDF, two PNGs, `checks.json`, structure hash and scorer sheet. Casey records accept or reject + rubric id on the card, including the composition pick (1a) or the absolute answers (1b). Pulse is not a phase 1 dependency. Gate-retirement counts and manual spot-check selections stay on the card in v1; the expected-volume assumption is 1–3 external assets/month, to validate, so retirement is not promised by a date.

## 3. Card map (P4)

One Planka card per row on the PageForge 2.0 board. Each card carries PRD/plan links and a named reviewer before dispatch. Conditional and future cards are created but stay in Backlog until their trigger.

| Card | Title / deliverable | Depends on | Acceptance evidence |
|---|---|---|---|
| C01 | Phase 1a compiler/font/metadata probe | None | Pinned artifact hashes/licenses; extraction round-trip; actual Manrope style availability, metrics and embedding; risks returned explicitly |
| C02 | Phase 1a named reference set and peer anchor | None; Casey for reference review | Real source links/preserved files, peer designer provenance, judgment notes; no invented peer |
| C03 | Phase 1a schema, generator and structural lock | C01 | YAML/JSON+Markdown only; rejects JSX/expressions/HTML; copy-flow changes keep the structure hash; topology/constraint changes change it |
| C04 | Phase 1a three distinct wireframes and brochure template | C01, C02, C03 | Type-led, diagram-led, editorial proof-led candidates; two-page RGB outputs; Casey records the composition pick; accepted template golden |
| C05 | Phase 1a D2 bake and edge checks | C01, C03 | Baked markers/sidecars, label containment, edge-label/through-node checks; wireframe review prompts arrow semantics |
| C06 | Phase 1a independent PDF/raster checker | C03; C05 for diagrams | All PRD 6.1 rows; outside-region text and glyph/stroke collisions fail independently of template metadata; unbordered equality, dominant entry and chrome covered |
| C07 | Phase 1a defect, mutation and vision calibration corpus | C04–C06 contracts; fixture design can start early | ≥17 isolated classes, intended failures / fixed passes, four generated mutations, equal row/stack, bad vision FIX / golden SHIP; zero false negatives |
| C08 | Phase 1a machinery and wireframe exit | C04–C07 | Three deterministic renders; 20-run p95 ≤60s or a Casey exception with actuals; exact attachments; Casey composition accepted |
| C09 | Audit/preservation evidence and author-guidance correction (separate operator / agent-packs scopes) | Independent parallel track; review audit #1085 | Verified preserved legacy PDF outside docs/RAG; no claim that the audit merge performed migration. Pack removes phantom server guidance. No live work by docs jobs |
| C10 | Phase 1b human claims transcription | C09 or a Casey replacement source | Source file/hash, transcriber/date, sourced numbers/quotes/customer names, no model reconstruction |
| C11 | Phase 1b locked brochure and absolute eval | C08, C10 | All required checks pass; separate-family critic; scorer names; peer/legacy comparison; Casey yes to send-as-is and no to AI-built, or reject + row |
| C12 (conditional) | Human mock escalation | Composition rejection / template revision budget | Casey names the designer; tenant-safe placeholder mock unless exposure approved; Figma MCP read or Penpot measurements; runner translation and re-evaluation |
| C13 (conditional) | Canva fallback feasibility and bounded implementation | Two failed template revisions, C12, Casey cloud-data decision D | Human-built Brand Template; exports to assets; independent checks; unavailable checks surfaced for decision; the same absolute bar |
| C14 (future) | Module spine and shared renderer integration | C11 passes | No private Gotenberg/mmdc; scoped shared calls; per-spoke collateral worker and separate assets; no invented upload-PDF endpoint |
| C15 (future) | Workflow skills, read-only review and publish authority | C14 | Version-bound request, proper role checks, agents cannot approve; Brightwire is Casey only |
| C16 (future human gate) | Brightwire publish or explicit withholding | C15 | Casey's actual decision on the exact version; live publish is separately authorized |
| C17 (later) | Manual gate evidence and breadth planning | C16 | Counters/spot-checks logged, no auto-retirement; decks/other spokes only after brochure resolution and kit readiness |

## 4. Exit

Code tasks have input/output contracts, dependencies and evidence. Unresolved copy-fit/Astro/cloud choices (PRD 11.2 B, C, D) constrain only the affected work. No deployed shared API beyond verified routes is assumed. Open Casey decisions stay visible in PRD 11.2; an unresolved default is not turned into approval through a work-card acceptance clause.
