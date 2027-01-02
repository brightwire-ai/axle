---
name: "marketing-design-qa"
description: "Cold design QA core: dual verdict craft vs customer-ready; gold binary gate."
metadata:
  owner: sophia-marketing
  version: 1.0.1
  verification: fixtures/marketing-design-qa.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# marketing-design-qa

Cold craft QA **core**. Primary: `quinton-quality`. Orchestrator must **not** replace DesignQA.

## Format modules

| Surface | Module | Status |
|---------|--------|--------|
| PageForge | `marketing-design-qa-pageforge` | Live |
| Site **posts** (blog) | this skill, blog checks | v1 2026-08-25 |
| Site **pages** (website) | this skill, web checks | v1 2026-08-25 |
| Slides | `marketing-design-qa-slides` | Later (park until PF clears the tenant admin external-OK once) |
| Google Docs | — | Out of craft QA until asset class locked |

**Token:** core + **one** surface module. PF figures before blog pack when both apply.

## Dual verdict (P0 — 2026-08-25 quality gap)

| Verdict | Means | Unlocks |
|---------|--------|---------|
| **CRAFT_SHIP** | Kit complete + cold vision + no critical Q + no J01/J03/J04/J06 blockers on **these pins** | Author write-freeze; may proceed to SE if sales-facing |
| **CUSTOMER_READY** | CRAFT_SHIP **+** binary gold side-by-side (or the tenant admin/Sophia written waiver) **+** SE when required **+** **the tenant admin external-OK** on same pins | Customer send / prod publish / “matches gold” claim |

**Hard rules:**
- CRAFT_SHIP ≠ customer send. Never narrate craft SHIP as external-ready.
- the tenant admin / requestor **redline voids CRAFT_SHIP** on those pins → new version id, full cycle.
- Loop-2 exhaustion ≠ SHIP. Checklist Q-all-PASS ≠ SHIP.
- Soft language banned: “mostly fine,” “nits only” when J01/J04 fire.

## Binary gold gate (P0)

Pack path: spoke `research/golden-ref-pack/captures/` (+ Drive Craft Gold mirror).

| State | Behavior |
|-------|----------|
| Captures exist for asset `golden_type` | DesignQA **must** open gold raster beside pack before CRAFT_SHIP; trailer `GOLD_COMPARE: <id> + path` |
| Captures **missing** for that type | Trailer `GOLD_BINARIES: MISSING`. Default = **no CRAFT_SHIP** toward external path without explicit the tenant admin/Sophia waiver on card. Doctrine-only “vs PACK.md URL” is **not** side-by-side. |
| First BW asset clears the tenant admin external-OK | Same day: promote pins into `captures/` as internal gold |

Load judgment library: `golden-reference-pack` + `research/golden-ref-pack/PACK.md`.

## What “good” is (shared eye — lock)

1. **5-sec forwardable** — energy VP would send without us  
2. **One job per page** — one breath offer  
3. **Industrial density with breath** — full of meaning, not boxes; voids intentional  
4. **≤2 chrome dialects** — one border weight + one accent logic  
5. **Container budget** — short leave-behind **≤5 primary containers/page**; nested inset counts +1  
6. **Diagram = canon** — not washed bare, not carnival label stack  
7. **Hierarchy before decoration** — survives B&W; no gold-on-light; no on-face WIP chrome  
8. **Claims freeze** held during craft  

## Model (required — 2026-08-26)

Cold **vision** steps (page rasters, screenshots, gold side-by-side, PDF page renders) run on **`mkt_model:vision_premium`** → hub row name **Marketing vision premium** → live alias **`marketing-vision` → `litellm/gemini-2.5-pro`** (see `docs/marketing-model-policy.md` + `memory/model-matrix.md`).

- Do **not** grade pixels on standing chat default or coding lanes.
- Do **not** use `litellm/Auto` while matrix forbids it.
- Trailer must include `vision_model_id: litellm/gemini-2.5-pro` (or post-crown alias target).
- Kit/trailer prose may use `mkt_model:judgment`; **any open of a raster = vision_premium / marketing-vision first**.
- Seat default for DesignQA is gateway `model: marketing-vision` — do not silently drift to grok for cold vision.

## Procedure

1. Load core  
2. Load **one** surface module  
3. Resolve **vision_premium** model id from matrix (log on trailer)  
4. **Kit gate** (module) — fail → BOUNCE_KIT  
5. **Vision rasters cold** (each page) **on vision_premium**  
6. **Gold side-by-side** when binaries exist (**vision_premium**)  
7. Map findings → module IDs (**IDs after vision, never before**)  
8. Verdict: FIX | VETO | CRAFT_SHIP (never skip to customer language)  
9. Module trailer + T8 on non-SHIP / redline / unnamed  
10. CUSTOMER_READY only after the tenant admin external-OK on same pins  

## Judgment bar

5-sec energy VP/CISO trust. Checklist ≠ grade. Box collage / mixed chrome / washed or carnival diagram → structural fail. Push back until great. Max 2 FIX = loop cap not quality ceiling. After 2 FIX: escalate **options** (incl. new archetype / chrome reset) — not silent loop-3 polish.

## Seats

| Seat | Owns | Must not |
|------|------|----------|
| Quinton | Sole CRAFT_SHIP / FIX / VETO | Build; soft-SHIP |
| Diana | Build + structural preflight | Self-SHIP; numeric J as truth |
| Sophia | Brief, gold type, dispatch, bus, waiver log, T8 workshop | Shadow craft grade; pre-SHIP language |
| Santiago | Claims / 5-sec commercial | Pixel direction |
| the tenant admin | external-OK = CUSTOMER_READY | — |

Ignore Orchestrator pre-grades — re-derive from pins. Author J self-scores are **hypotheses only**.

## Core footguns

BRAND §3 voids, gold-on-light, bare-as-customer, claims drift, on-face chrome, **box soup / nested cards**, **multi chrome languages**, diagram wash **or** carnival, checklist SHIP, waved residuals, **craft SHIP sold as external-ready**, doctrine-only gold compare when captures missing.

## Output

FIX | VETO | CRAFT_SHIP only at craft gate. Module trailer when module loaded.  
Trailer must include: `GOLD_COMPARE:` or `GOLD_BINARIES: MISSING` + waiver ref.

## T8

Modules own IMPROVEMENT_LOG. Promote shared judgment into core over time.  
the tenant admin redline after CRAFT_SHIP → same-turn T8 + bar raise candidate.

## Surface freeze (2026-08-25)

Do **not** expand new surface QA modules until **one** PF leave-behind clears the tenant admin external-OK without redline — unless the tenant admin overrides. Harden PF + binary gold first.

## Scars

- 2026-08-24 Sales Overview quality miss · PF module + no J-average SHIP  
- 2026-08-23 the tenant admin redline void gov/engagement (T10 box-collage)  
- 2026-08-24 control-plane brochure the tenant admin redline  
- 2026-08-25 quality gap: BINARY_GOLD_MISSING; craft SHIP ≠ the tenant admin eye; container/chrome budget  

## Golden compare (2026-08-26)

For leave-behind one-pagers and multi-page brochures, cold QA **must** reference the golden pack when binaries exist:

- Index: `research/golden-ref-pack/v1.1-golden-set-2026-08-21.md`
- Captures: `research/golden-ref-pack/captures/T1-*.pdf` / `T2-*.pdf`

Verdict must state: match/miss vs TYPE1 or TYPE2 **judgment class** (not palette clone).

If seat cannot write files, return the full SHIP/FIX/VETO block in the A2A reply; orchestrator files it.

## LINE_GRAMMAR + disk-evidence (G2 Aspen 2026-08-28)

### LINE_GRAMMAR (grid / capability / multi-rule pages)
Named checklist vs **gold raster** (not only vs wire):
1. Full-height center spine present on gold? (N → OPEN if clone has one)
2. Cell v-rule count vs gold
3. 2×2 / track alignment
4. Footer band structure present/absent
Attach vision crops. Wire-faithful wrong chrome is still FAIL.

### Disk-evidence before regression OPEN
Before OPEN “fill lost / z5 missing / rule gone”:
- grep HTML/CSS for selector/attr on **claimed pins**
- count matches; cite md5
- HTML/CSS truth wins over vision prose for structural claims (G2 false fo/z5 OPEN)

### Gym split (keep)
`ticket_clear` · `gold_class_remaining` · `human_bar` — never one-word SHIP on gym until the tenant admin APPROVED.

### Holds matrix
Every FIX brief hold must be re-verified after the targeted change.

## SVG-first diagram structure gates (2026-09-02)

For PageForge **figures** / one-up diagram shells (skill `marketing-diagram-svg`):

| Gate | Fail if |
|------|---------|
| Div-graph | Shell recreates hub/spoke as absolute CSS `.hub`/`.spoke` nodes — run `packs/departments/marketing/skills/marketing-diagram-svg/scripts/check-shell-no-div-graph.py` |
| Tokens | Production master ships the tenant dogfood `#331956`/`#fdc65c` as **fleet default** without tenant inject — require BRAND.md rewrite or neutral tokens |
| FIX3 embed | Figure uses CSS `scale()` of 1280 canvas instead of `preserveAspectRatio="xMidYMid meet"` in a reserved band |
| Label budget | >6 primary labeled regions on one glance |
| Wire parity | `wire.svg` viewBox ≠ `master.svg` viewBox |
| Hybrid | Multipage brochure converted to mega-SVG “to be pure” without the tenant admin override |

Gold compare for diagrams: prefer **vector-faithful** geometry (connectors terminate cleanly; no line-through cards). PNG pins are export artifacts; SoT is SVG.
