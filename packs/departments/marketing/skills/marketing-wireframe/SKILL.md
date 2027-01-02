---
name: marketing-wireframe
description: Iris wire lock + G2 LINE_INVENTORY; no invented center spines; gold-over-wire amend.
metadata:
  owner: sophia-marketing
  version: 1.0.1
  verification: fixtures/marketing-wireframe.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# marketing-wireframe

**Owner seat:** Art Director — the tenant `iris-artdirector` (Iris)  
**Orchestrator:** CMO — `sophia-marketing` (Sophia)  
**Consumer:** Author-Builder — `diana-designer` (Diana)  
**Not for:** Quinton craft QA, Vera T8, final PageForge HTML, Ghost publish

## Purpose

Lock **geometry and reading order** before HTML burn.  
PageForge is the factory. This skill is the **pre-factory skeleton**.

If the wireframe is wrong, BUILD GO is illegal — not a NARROW loop problem.

## When required

**WIREFRAME_LOCK required before Diana BUILD GO when any of:**
- Flagship / leave-behind / multi-page PageForge brochure
- New archetype or direction reopen after IRIS_KILL
- Asset class with known void/chrome thrash (control-plane class, dense solution sheets)
- the tenant admin or Sophia marks `wireframe_required: yes` on the brief

**May skip (Sophia explicit):** single-figure blog diagram with prior slate lock; pure copy revision on frozen geometry; mechanical FIX on SHIP-locked pins.

## Hard outs of scope

- Final PageForge HTML / CSS / export packs (Diana)
- Pixel CRAFT_SHIP / FIX / VETO (Quinton)
- Adversarial T8 (Vera)
- Claims freeze / SE 5-sec (Santiago) — wireframe may *slot* claims, not invent them
- OpenPencil / Figma / external canvas as a **hard dependency**
- Customer-facing design exploration as production surface

OpenPencil (or similar) is **optional R&D only**. Day-one artifact = markdown + zone map. Tool spikes must still emit this skill’s contract.

## Pipeline position

```
Story + claims freeze (Sophia ± Santiago)
  → Iris AD pack (direction thesis + chrome grammar)
  → WIREFRAME_LOCK (this skill)     ← gate
  → Sophia DIRECTION_LOCK + BUILD GO
  → Diana build (40% / 80% gates per collab)
  → Quinton T7 → Vera T8 (flagship) → SE → Sophia GO → the tenant admin external-OK
```

**Ban:** Diana BUILD GO without `wireframe_status: LOCKED` on flagship path.  
**Ban:** Mid-build geometry invention that contradicts the locked wireframe (that is direction reopen, not NARROW polish).

## Deliverable contract — `WIREFRAME_LOCK`

Iris (or Sophia interim AD) files one brief under `docs/briefs/` or `docs/wireframes/`:

`YYYY-MM-DD-<asset-id>-wireframe-lock.md`

### Required header fields

| Field | Rule |
|-------|------|
| `asset_id` | Stable id (matches Pulse / out path) |
| `direction_id` | A/B/C pick from AD pack |
| `pages` | Count + trim (e.g. 3 × US Letter) |
| `surface` | `pageforge-brochure` \| `pageforge-onepager` \| other |
| `chrome_budget` | ≤5 primary containers/page; ≤2 dialects named |
| `gold_compare` | ship id or `BINARY_MISSING` |
| `claims_pointer` | Path/id to claims freeze |
| `void_policy` | Numeric kill thresholds (see below) |
| `wireframe_status` | `DRAFT` \| `LOCKED` |
| `author_may_build` | Always `NO` in this file — Sophia BUILD GO is separate |

### Per-page skeleton (required)

For each page:

1. **Job** — one sentence (what this page must do)
2. **Zone map** — top→bottom bands with **% of page height** (must sum ~100; footer explicit)
3. **Block inventory** — ordered list of content blocks (not final copy polish)
4. **Container count** — primary containers; nested inset policy
5. **Dialect** — which of the ≤2 chrome dialects appear
6. **Void intent** — which empty regions are intentional breath vs forbidden
7. **Kill if** — page-specific spatial fails (measurable)

ASCII or simple markdown boxes are enough:

```
P1 Cover (Letter)
0–8%   kicker band
8–40%  H1 + dek stack
40–52% chips row
52–56% divider (optional)
56–88% lower content band OR intentional field
88–100% footer
```

### Global void kills (defaults — tighten per asset, don’t loosen without Sophia)

| Condition | Default kill |
|-----------|----------------|
| Empty band with no compositional role | ≥18% page height |
| Gap title → primary spine/object | ≥18% |
| Gap spine → mid block | ≥15% |
| Gap mid → CTA | ≥12% |
| Gap CTA → footer | ≥5% |
| “Garnish” pretending to fill void (thin rule, lone logo mid-field) | fail |
| Flex-grow hollow used to “balance” | fail |

### Chrome grammar (must match AD pack)

- Type stack slots only (hierarchy roles: kicker / H1 / dek / body / label / CTA)
- Manrope-only environments: state `type: Manrope`
- Color roles: field / accent / trust — not full token dump
- Face chrome: draft stamps NEVER unless brief says internal-only

### Reading order

Numbered 1…n across the page. If two blocks can be swapped without breaking the job, say so; otherwise order is binding.

## Sophia gates

### Accept → `wireframe_status: LOCKED`

Sophia sets LOCKED only when:

1. Every page has zone % + block inventory + kills  
2. Chrome budget held on paper  
3. Void policy numeric and testable  
4. Claims slots don’t invent forbidden claims  
5. Matches chosen direction thesis (or explicit amend)  
6. One canonical path for the lock file (no duplicate competing wires)

Then Sophia may issue **DIRECTION_LOCK + BUILD GO** citing:
- AD pack
- This WIREFRAME_LOCK file
- Claims freeze

### Reject → stay DRAFT

Missing %, container soup on paper, direction mismatch, or “we’ll figure space in HTML.”

## Diana acceptance (BUILD GO consumer)

Author must:

1. Treat zone % and block order as **law** until REOPEN  
2. EDGE_OUT / mid-build packs cite `wireframe_lock_path` + lock hash/mtime  
3. **Not** open new major regions absent from the wire  
4. NARROW/FIX = craft inside locked zones (spacing within band, type fit, fill)  
5. If spatial law must change → stop → Sophia **DIRECTION_REOPEN** → new WIREFRAME_LOCK — not endless 80x alphabet

Disk-truth: one live pack path; A2A md5s match that path only (existing collab law).

## Iris mid-build role (unchanged ownership, clearer trigger)

| Gate | Iris checks against wireframe |
|------|-------------------------------|
| 40% | Zones exist; major objects placed; no missing required band |
| 80% | Void kills; chrome budget; reading order; CTA+footer unit |
| NARROW | Max per collab/flagship lock — geometry reopen ≠ NARROW |
| KILL | Same spatial fails repeating → direction reopen, not polish |

## Relationship to other skills

| Skill | Relationship |
|-------|--------------|
| `marketing-team-collaboration` | Spine adds WIREFRAME_LOCK after AD / before BUILD |
| `product-marketing-foundation` | Story/claims before wire |
| `marketing-design-qa` / pageforge QA | Grades build vs pins — not a substitute for wire lock |
| `golden-reference-pack` | gold_compare on wire header |
| OpenPencil R&D note | Optional emitter of the same markdown contract |

## Anti-patterns

- Building HTML to “discover” the layout on flagship  
- Wireframe that is only pretty prose without % bands  
- Competing wires (chat vs file vs old AD ASCII)  
- Author self-issuing WIREFRAME_LOCK  
- Tool-first (install canvas) before procedure  
- Using wireframe skill to bypass Quinton/Vera  
- Soft-SHIP because “wire looked good”

## Minimal worked pattern (control-plane class)

**P1 two-zone cover:** upper type stack ends ≤52–55%; lower real content band ≥22%; footer separate; empty purple ≥18% = kill.  
**P2 single-system pages:** one hero object + one table/strip dialect; marketplace card grids killed on paper.  
**P3 vertical unit:** title → spine → mid (hug) → CTA+footer as one unit; no orphan gap under CTA.

Asset-specific numbers live in the lock file; this pattern is the default starting template for industrial solution sheets.

## RACI

| Action | R | A | C | I |
|--------|---|---|---|---|
| Draft wire | Iris | Sophia | Diana (feasibility) | Quinton |
| LOCK wire | Sophia | Sophia | Iris | Diana |
| BUILD GO | Sophia | Sophia | Iris | Diana |
| Change geometry post-lock | Iris draft | Sophia REOPEN | Diana | QA seats |

## Tenant adapter (the tenant)

| Portable seat | agentId |
|---------------|---------|
| Orchestrator | `sophia-marketing` |
| ArtDirector | `iris-artdirector` |
| Author | `diana-designer` |
| DesignQA | `quinton-quality` |
| AdversarialCritic | `vera-critic` |
| CommercialGate | `santiago-sales` |
| HumanExternalOK | the tenant admin |

SoT path: `docs/marketing/<tenant>-product-marketing.md` (or `docs/marketing/<tenant>-product-marketing.md`).
Other tenants: replace adapter table only — keep portable procedure above.

## Done definition

Skill is working when flagship builds start from a LOCKED wire file, mid-build NARROW count drops, and IRIS_KILL reasons are not repeat void-pattern failures that were unspecified on paper.

## LINE_INVENTORY (mandatory — G2 Aspen 2026-08-28)

When gold has grids / capability cells / multi-column structure, the wire MUST include a **line inventory table** stolen from gold — not invented for “completeness.”

| Line class | Required fields |
|------------|-----------------|
| Full-height center spine / mid-column rule | **Y/N from gold** (default N if absent on gold) |
| Cell / icon→text short v-rules | count + zones |
| Column gutter | white gap only vs drawn rule |
| Footer / band rules | band count + colors if present |

**Gold-over-completeness:** Do **not** add full-height center spines, extra column rules, or chrome “to clarify the grid” when gold uses gutter-only separation. G2 burned FIX budget on a wire-mandated spine gold never had.

**Conflict path:** If build/QA/the tenant admin finds wire lines ≠ gold → Iris **amend + re-LOCK** before more Author FIX loops.

## SVG-first diagram wires (2026-09-02)

When the deliverable is a **marketing architecture / hub-spoke / flow figure** (not a multipage brochure wire):

| Rule | Detail |
|------|--------|
| Medium | **SVG wire** (`wire.svg`) with the **same viewBox** as the eventual `master.svg` (default `0 0 1280 720`) |
| IDs | Stable `node-*` / `edge-*` / `boundary-*` — Author must not invent a second graph in HTML |
| Not | HTML absolute `.hub`/`.spoke` div-graphs for the diagram geometry |
| Kit | `marketing-diagram-svg` kit v0 symbols + `packs/departments/marketing/skills/marketing-diagram-svg/scripts/check-shell-no-div-graph.py` on shells |
| Brochure wires | Still HTML zones (PageForge). Hybrid doctrine: multipage = HTML; **figures** = SVG |

Iris locks wire.svg before Diana colors master. See `marketing-diagram-svg` + `docs/svg-first-diagram-runbook.md`.
