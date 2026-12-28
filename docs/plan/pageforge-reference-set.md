# PageForge reference set and peer anchor (phase 1a.2)

| Field | Value |
|---|---|
| Status | Draft for the phase 1a wireframe gate; Casey accepts or replaces entries there |
| Date | 2026-11-10 |
| Author | coding runner (Claude), docs-only run; no network access in this run |
| Parent | `docs/prd/pageforge-2-prd.md` 4.5 and 7.2 step 4; `docs/plans/pageforge-quality-redesign.md` rows 1a ("named references and peer anchor") and 6 ("Select and name the actual reference set on the phase 1a card") |
| Scope | Names the reference set for the three wireframe compositions and one peer-anchor candidate. No template, generator, claims or rendering work in this run |
| Prior attempt | Runner 2ec0be44 (reverted on path only) proposed NASA 1975, Du Bois 1900, Bloomberg Businessweek 2010-2014 and Xylem as peer anchor. The first three are reused below with tightened judgments; the peer anchor is replaced with a better-domain-fit candidate, with Xylem kept as an alternate. The card names `docs/plans/pageforge-implementation-plan.md`; no such file exists on this branch or `origin/main` — the 1a row lives in `docs/plans/pageforge-quality-redesign.md` |

## 1. What this document is, and what the references may not be used for

Per PRD 4.5, the runner builds three distinct wireframe compositions — **type-led asymmetric spread**, **diagram-led spread**, **editorial proof-led spread** — from a named reference set before any template implementation, and Casey picks at the wireframe gate. Per PRD 7.2 step 4, the phase 1a card records the peer anchor's company, title, source URL/file and designer provenance, and does not assert an unverified example is designer-made. This document is that record.

Hard rules:

- **Composition judgment only.** Copying a reference's identity (logo, palette), art (photography, illustration) or copy (headlines, claims) is forbidden (PRD 4.5). The wireframes use the Brightwire brand kit and explicitly marked placeholder content.
- The peer anchor is a **quality anchor, not a template and not a source of claims** (PRD 7.2 step 4).
- No invented galleries. Verification status is stated per entry; nothing below is asserted as verified that this run could not verify.

**URL honesty statement.** This run had no network access, so no URL below was fetched in this run. Every reference is a real, documented artifact named from design-history knowledge that is stable across many independent sources; the URLs are pins to re-confirm when the artifact is preserved, not checked links. At preservation time, confirm each URL resolves and holds the named artifact; if one does not, substitute from the alternates in section 6 and record the swap in this file.

## 2. Reference set for the three wireframe compositions

| Composition | Reference | Company / designer | Where | Verification |
|---|---|---|---|---|
| Type-led asymmetric spread | *NASA Graphics Standards Manual* (NASA NHB 1430.2, issued January 1976; commonly dated 1975) | NASA; designed by Danne & Blackburn (Richard Danne, Bruce Blackburn) | Facsimile reissue by Standards Manual (Jesse Reed, Hamish Smyth), `https://standardsmanual.com/products/nasa`; NASA has also hosted a full public scan of NHB 1430-2 (pin the exact URL at preservation). Preserve the judgment pages listed in 2.1 | Artifact and authorship: beyond reasonable doubt (design-canon work). URLs: pinned, unfetched in this run |
| Diagram-led spread | W.E.B. Du Bois data portraits for the Exhibit of American Negroes, Exposition Universelle, Paris 1900 | Atlanta University; W.E.B. Du Bois with his students and collaborators | Library of Congress collection "African American Photographs Assembled for the 1900 Paris Exposition", `https://www.loc.gov/collections/african-american-photographs-assembled-for-1900-paris-exposition/`; also *W.E.B. Du Bois's Data Portraits: Visualizing Black America* (Princeton Architectural Press, 2018, eds. Whitney Battle-Baptiste and Britt Rusert) | Artifact and authorship: beyond reasonable doubt (LOC-held originals). URL slug: pinned, unfetched in this run |
| Editorial proof-led spread | *Bloomberg Businessweek* feature spreads, 2010-2014 redesign era | Bloomberg L.P.; creative direction Richard Turley with the *Businessweek* art department | No canonical spread archive exists: preserved-file route. Pin two or three 2011-2014 feature spreads from a library or archival copy into the spoke's tenant assets at wireframe stage (section 5). Turley's role and dates are documented in the design and trade press (SPD and design-press coverage; pin citations at preservation) | Publication, era and creative director: beyond reasonable doubt. No URL can exist for a specific spread; specific spreads are chosen at preservation |

### 2.1 Type-led asymmetric spread — NASA Graphics Standards Manual

**The specific composition judgment it teaches:** a spread can be dominated by a single typographic element set asymmetrically against large quiet areas. Hierarchy comes from scale contrast and off-axis placement on a strict grid — not from boxes, rules, or a symmetric center line. Negative space is structural: the empty field directs the eye to the one entry point. This is the composition to choose when the headline and the offer name carry the page and there is little art.

**Judgment pages to preserve:** the cover and the pages demonstrating asymmetric logotype placement and typographic scale against empty fields (page numbers pinned at preservation; the manual is short).

**What it may not supply:** the NASA wordmark ("the worm"), the red, the NASA name or any of its copy. The wireframe's type scale and grid are the transferable part, set in the Brightwire face (Manrope per the office-document profile).

### 2.2 Diagram-led spread — Du Bois data portraits, Paris 1900

**The specific composition judgment it teaches:** the chart is the page. One data graphic occupies the hero region and makes the whole argument; the title states the single message; flat, bold color fields encode the data and double as the composition's structure; labels are set into the graphic, not floated around it; there is no decoration and no filler. This is the composition to choose when the D2 diagram is the strongest asset, and it disciplines the spread against shrinking the diagram into a card: the diagram is sized by its importance, and everything else on the page exists to make its one claim legible.

**Judgment pages to preserve:** three or four plates from the LOC collection, chosen for one-message-per-page clarity (record LOC item identifiers beside the preserved images).

**What it may not supply:** the hand-drawn aesthetic, the 1900 palette, or the content. The lesson is diagram-as-hero composition with integrated labeling, rendered in the brand kit's `diagram` tokens.

### 2.3 Editorial proof-led spread — *Bloomberg Businessweek* under Richard Turley (2010-2014)

**The specific composition judgment it teaches:** proof placed in the editorial reading order. Numbers, pull-stat callouts and small charts sit inline as evidence for the argument — claim, then support, then the number that proves it, then the ask — so a reader scanning the page picks up the proof without hunting for it. Pages of this era are dense but still scan because one oversized typographic anchor holds the entry point and the evidence flows from it. This is the composition to choose when the brochure's persuasiveness rests on numbers and quotes, and it is the direct antidote to the stats-card row: proof is typeset into the flow, never boxed into a card grid.

**Judgment spreads to preserve:** two or three feature spreads from any 2011-2014 issue obtainable from a library or archive; choose ones where a number or chart visibly anchors the page. Record issue date, story title and page numbers beside the preserved images.

**What it may not supply:** *Businessweek*'s typography, layouts, art direction mannerisms or content. The transferable part is the claim-to-proof-to-ask ordering and the anchor-callout device, in the Brightwire kit.

## 3. Peer anchor candidate for the section 7.2 eval (designer-made, peer company)

| Field | Value |
|---|---|
| Company | Monzo Bank Ltd (UK technology/fintech company) |
| Title | Monzo Annual Report 2019 (published 2020; exact edition and PDF URL pinned at preservation) |
| Source | Distributed via Monzo's own site, `https://monzo.com/` (pin the report PDF URL at preservation); preserve page images of the strongest spreads |
| Designer provenance | **Candidate — unverified.** The report received wide design-press coverage and is commonly attributed to Monzo's in-house brand/design team, but this run had no network access and could not verify a named designer or studio. Per PRD 7.2 step 4, this must not be asserted as designer-made until provenance is confirmed |
| Domain fit | A venture-backed technology company publishing designed customer-facing print collateral — a real peer of Brightwire in kind, though consumer-facing rather than B2B. Casey may prefer a B2B-software peer; alternates in section 6 |

**If provenance cannot be confirmed** (either edition): Casey confirms a replacement at or before the wireframe gate. The strongest verification route available is a design-studio case-study brochure — per-project pages on a studio's own site (for example Pentagram's work index) name the partner designers who made the piece, which is published authorship evidence rather than press attribution. Selecting one is a preservation-time step and Casey's pick; it is deliberately not pre-named here rather than guessed.

**At the eval (PRD 7.2 step 4):** the peer is scored from page images alongside the legacy and new PDFs; it is an anchor for judgment, never a template or claims source. If the preserved peer lacks the metadata a machine row needs, record that row `unavailable`, never passed. The new PDF must still have every machine row measured and passing.

## 4. Judgment notes: mapping references to composition lessons

| Reference | Composition lesson for the wireframe | PRD 7.1 rubric rows it exercises | What the placeholder wireframe must demonstrate |
|---|---|---|---|
| NASA Graphics Standards Manual | Asymmetric balance and typographic scale as the only hierarchy device; quiet space as structure | `job`, `hierarchy`, `density` | One typographic entry point set off-axis; intended quiet areas, not a stretched sparse title; scanning does not require reading every line |
| Du Bois data portraits | The diagram as hero: one chart makes the page's single argument, labels integrated, color fields as structure | `job`, `hierarchy`, `proof`, `density` | The D2 diagram sized by importance; its one claim legible at a glance; annotations read left-to-right; no filler around the hero |
| *Businessweek* under Turley | Proof in the reading order: claim, support, number, ask — with an oversized anchor callout, dense but scannable | `hierarchy`, `proof`, `ask`, `density` | At least one proof element typeset into the flow (not a card); the one next step visible without hunting |

Two rows are deliberately not taught by these references, because they cannot be: `brand` is satisfied only by the Brightwire kit (tokens, logo variant, forbidden pairs), and `distinctive` is earned by brand-kit type scale plus a headline that names this offer — the references' own identities are exactly what must not transfer. The three references also triangulate the failure modes the rubric exists to catch: NASA against the card grid (a page with no boxes at all), Du Bois against a shrunken diagram, *Businessweek* against the stats-card row and the buried ask.

The initial vision-critic calibration before a template golden exists uses a labeled good peer-reference page (PRD 6.4); this set supplies that page, and the label is reference labeling, not approval of an unchecked generated asset.

## 5. Preservation protocol

1. **Where:** the spoke's tenant assets, under a `reference-set/` prefix (for example `reference-set/nasa-1975/`, `reference-set/dubois-1900/`, `reference-set/businessweek-2011-2014/`, `reference-set/peer-anchor/`). Never a hub cache and never `documents/` (PRD 4.6 tenancy row).
2. **What to record per preserved file:** source URL (re-confirmed live at fetch time), fetch date, issue/page or item identifier, and a provenance note naming company, designer and evidence type. For the peer anchor, the provenance note must state either the confirmed designer/studio and where the authorship is published, or that confirmation is pending Casey.
3. **URL failures:** if a pinned URL does not resolve or does not hold the named artifact, substitute from section 6, preserve the substitute instead, and record the swap in this file with a one-line reason.
4. **Substitution limit:** the three compositions must stay distinct after any substitution — a replacement must still teach the same composition judgment, or the entry is rewritten rather than silently re-pointed.

## 6. Alternates (all provenance-unverified until confirmed at preservation)

| Alternate | For | Note |
|---|---|---|
| Monzo Annual Report 2020 | Peer anchor | Second Monzo edition if the 2019 report cannot be pinned or its spreads are weaker |
| IBM *THINK* magazine | Peer anchor | IBM in-house design; a B2B-technology company peer, but named-designer attribution unverified |
| Xylem Inc. water-sector report | Peer anchor | Proposed by the prior reverted attempt (runner 2ec0be44) with provenance unverified; retained as an alternate. No water-sector customer is documented anywhere in this repo, so it is not the primary candidate |
| A design-studio case-study brochure (e.g. from Pentagram's published work index, `https://www.pentagram.com/work/`) | Peer anchor | Strongest provenance-verification route: studio case-study pages name the partner designers. Requires Casey's pick at preservation time; deliberately not pre-named |
| Annual reports of *The Economist* or IBM for composition-reference backup | 2.1 or 2.3 | Only if a primary reference cannot be preserved; judgment note must be rewritten for the substitute |

## 7. Open items for Casey at the wireframe gate

1. Accept, reject or replace the peer anchor candidate (section 3) — and, if provenance stays unverified, name the piece he wants used instead.
2. State whether he prefers a B2B-software peer artifact over the Monzo candidate before phase 1b, since the peer anchor is also scored at the 7.2 eval.
3. Confirm the three wireframe compositions against this reference set; his pick records **"composition accepted by Casey"**, the template-work exit (PRD 4.5), stored with the template golden and rationale.
