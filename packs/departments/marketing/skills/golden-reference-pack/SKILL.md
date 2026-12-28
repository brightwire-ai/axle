---
name: "golden-reference-pack"
description: "Compile and use industry golden craft refs for customer-ready visual QA; self-improving SHIP/TRAP pack."
metadata:
  owner: sophia-marketing
  version: 1.0.0
  verification: fixtures/golden-reference-pack.eval.yaml
  origin: "seed shared tier; triage KEEP"
---
# Golden Reference Pack

Fleet-portable skill for **compiling, using, and improving** a small industry-matched set of external + first-party craft references so cold design QA can answer: *would our buyer trust this in ~5 seconds?*

**Not** a mood board. **Not** a scrape-and-clone swipe file. **Yes** a teachable bar for “customer ready” craft judgment.

## When to use

- Standing up marketing/design QA on a new spoke or industry vertical
- Before calling customer-facing visuals Done when the team lacks a shared eye
- Closeout after SHIP/FIX cycles when refs should be promoted/demoted
- Requestor asks “what does good look like?” for leave-behinds, brochures, landings

## When not to use

- Pure strategy/copy with no visual craft bar
- One-off pixel nit with an already-SHIP’d prior version of the *same* asset
- Replacing brand SOT, claims freeze, or human external-OK
- Bulk web scraping or cloning third-party brand systems

## Related skills

| Skill | Relationship |
|-------|----------------|
| `marketing-design-qa` (or spoke craft QA) | **Uses** this pack during cold review |
| `marketing-team-collaboration` / work-topology T8 | Closeout promotes pack changes |
| Brand pack / `BRAND.md` | Tokens + hard rules — pack does not override |
| `client-skill-authoring` / `report-skill-bug` | Local drafts vs hub graduation |
| Drive / file storage skills | Binary archive of captures |

## Roles

| Seat | Owns |
|------|------|
| **Orchestrator** (CMO / marketing lead) | Buyer filter, peer categories, veto wrong comps, Drive hygiene |
| **DesignQA** | Final SHIP/TRAP craft calls; annotations; use in reviews |
| **Author** | May suggest comps; **read-only** on the bar |
| **CommercialGate** | Optional: reject comps that train wrong commercial tone |
| **Requestor** | Approves peer categories once; not ongoing pixel eye |

Author never grades the bar. DesignQA never becomes the brand owner.

---

## Doctrine (hard)

1. **Buyer-matched first.** Peers the *customer* already trusts beat “best AI marketing.”
2. **Curate, don’t scrape.** Public pages/PDFs; light manual capture; no bulk clone.
3. **Job-specific gold.** One-pager ≠ brochure ≠ landing. Score per asset type.
4. **SHIP + TRAP.** Fails teach as much as wins. Name the disease.
5. **Steal judgment, not identity.** Hierarchy/density/trust cues only — never paste brand systems, logos, or copy decks.
6. **Steady-state = our SHIPs.** Externals bootstrap; first-party assets that cleared full gates become primary gold.
7. **Small pack.** Cap ~8–12 external SHIP refs total across types. Museum = failure.
8. **Self-improve.** Every closeout may promote/demote/annotate; skill + pack log get patches via T8.

### Peer tiers

| Tier | Who | Use |
|------|-----|-----|
| **A — Buyer peers** | Vendors/services the industry buyer already evaluates | Trust density, leave-behind tone |
| **B — Industrial / enterprise authority** | Adjacent critical-systems vendors | Brochure discipline, solution-sheet clarity |
| **C — Craft benchmarks** | Selective serious B2B pages (structure only) | Hierarchy, section rhythm |
| **Out / TRAP** | Consumer AI candy, template marketplaces, wrong-ICP polish | Explicit anti-patterns |

---

## Procedure

### Phase 0 — Lock the industry frame (Orchestrator)

Write `research/golden-ref-pack/INDUSTRY.md` (or spoke equivalent):

```markdown
# Industry frame
- Industry / vertical:
- Primary buyer titles:
- Risk posture (what “trust in 5s” means):
- Language to avoid (hype, banned claims):
- Asset types in scope (default 3): one-pager | multi-page leave-behind | web landing
- Peer tier A examples (names only):
- Explicit OUT list:
```

Requestor rubber-stamps peer categories before mass collection.

### Phase 1 — Collect candidates (Orchestrator + DesignQA)

For each asset type, gather **candidates** (not gold yet):

- 4–8 public URLs (PDF or live page)
- Source URL + date accessed + one-line “why candidate”
- Prefer downloadable public PDFs and stable product/offering pages

**Ethics / legal floor**

- Public marketing materials only
- No gated content bypass, no credentialed scrape, no ToS-hostile bulk download
- Store captures as **reference** with attribution URL; do not republish as own collateral
- Do not reverse-engineer or copy proprietary visual systems into customer assets

**Binary fetch ladder (do not ticket-per-PDF)**

Spoke egress is **default-deny** (Squid allowlist). Full policy: hub `docs/spoke-egress-research-policy.md`.

1. **Drive first** — if binaries already live under Brand Assets / Craft Gold (or spoke equivalent), mirror into `research/golden-ref-pack/captures/`. Clear `GOLD_BINARIES: MISSING` from Drive, not from hub courier tickets.
2. **Direct fetch** — if the host is on the platform egress allowlist class `public-marketing-assets` (or another approved class), `curl` the public URL yourself via the normal proxy.
3. **New hosts** — one Control API request ticket `category=access` with **host list + why + blast**, asking for an allowlist class add. Not “please download these N files.”
4. **Break-glass hub/human drop** — only while allowlist is in flight, or content is gated/ToS-hostile / must not be on egress. Files land in Drive; you mirror Drive.

Anti-pattern: every blocked PDF becomes a hub download ticket. That is ops break-glass, not the product workflow.

**Capture kit (per candidate)**

| Field | Required |
|-------|----------|
| `id` | e.g. `1.1-aspen-dataworks` |
| `type` | one-pager \| brochure \| web |
| `title` | Human title |
| `source_url` | Canonical URL |
| `accessed` | YYYY-MM-DD |
| `tier` | A \| B \| C \| TRAP |
| `job_of_asset` | One line |
| `local_path` / Drive id | Binary or screenshot path |
| `status` | candidate \| SHIP \| TRAP \| retired |

Store index: `research/golden-ref-pack/INDEX.md`  
Binaries: Marketing Drive `Brand Assets/Reference — Craft Gold v1/` (or spoke Brand Assets equivalent) + optional workspace mirror.

If egress still blocks after ladder step 2: file **host** access ticket (step 3) or use Drive/human capture (step 1/4); still record URL + date.

### Phase 2 — Score into SHIP / TRAP (DesignQA owns craft)

Cold review each candidate (rasters/PDF first, silence):

**SHIP if most are true**

- Clears industry 5-sec trust bar for *this* buyer
- Clear hierarchy (one dominant idea)
- Appropriate density (not sparse theater, not wall-of-text)
- Forwardable / leave-behind credible
- Specific craft lesson you can name in ≤3 bullets

**TRAP if**

- Wrong ICP aesthetics that would pull our work off-strategy
- Template-marketplace or consumer-launch energy
- Equal-weight feature grids with no hero idea
- Hype-first with no operational substance
- Beautiful but unusable as a teaching ref (no transferable lesson)

**Annotation block (mandatory on SHIP/TRAP)**

```markdown
### <id> — <title>
- Verdict: SHIP | TRAP
- Job:
- Why (3 bullets max):
- Steal:
- Reject:
- the tenant/spoke translation:
```

Cap: **2–4 SHIP + 2 TRAP per asset type** for v1. Cut the rest (status: retired).

### Phase 3 — Publish the working pack

Write `research/golden-ref-pack/PACK.md` (vN):

1. How to use (cold QA steps)
2. Collection rules
3. Per-type: job · SHIP table · TRAP table · 5-sec checklist
4. Cross-type always/never
5. Recommended “print this” core set (≤7 SHIP + named TRAPs)
6. Capture status + next actions

Link pack from craft QA skill (“Prior SHIP reference” = pack entry or first-party SHIP).

### Phase 4 — Use in production QA

On every customer-facing visual review:

1. Load asset-type section of `PACK.md`
2. Optional: open 1 SHIP + 1 TRAP side-by-side with candidate rasters
3. Verdict still follows craft QA skill (SHIP/FIX/VETO) — pack **informs**, does not auto-pass
4. Cite pack ids in FIX notes when helpful (`density fails vs 1.1 solution-sheet bar`)

### Phase 5 — Self-improve (required closeout)

After each asset that used the pack (or should have):

```markdown
## GOLDEN_REF_SCORECARD
- asset_type:
- pack_version:
- refs_consulted: (ids)
- first_pass_craft_ship: yes/no
- pack_gap: none | missing_type | weak_SHIP | weak_TRAP | wrong_ICP_creep
- promote_first_party: yes/no (asset id → primary gold?)
- demote_external: id + reason (or none)
- annotation_patch: (one line or none)
- skill_patch_candidate: yes/no
```

**Promotion rules**

| Event | Action |
|-------|--------|
| First-party asset clears DesignQA + Commercial (if needed) + human external-OK | Eligible for **primary gold**; add to PACK with `tier: first-party` |
| External SHIP unused for 5 similar assets | Consider demote/retire |
| Repeated FIX theme not named in TRAP list | Add TRAP entry or checklist line |
| Wrong-ICP ref kept “because pretty” | DesignQA VETO from pack; Orchestrator removes |
| Pack > 12 external SHIPs | Forced cut to core set |

**T8 log** (append-only): `research/golden-ref-pack/IMPROVEMENT_LOG.md`

```markdown
## YYYY-MM-DD — <asset or review id>
- change:
- why:
- pack_version: vN → vN+1
- scorecard_ref:
```

Bump `PACK.md` version on any SHIP/TRAP membership change.

**Skill self-improve**

- Procedural drift (scoring rules, phases, ethics) → patch this skill via Skill Workshop / hub graduation (seeded skills are read-only on spokes)
- Spoke-only industry examples → keep in `PACK.md` / `INDUSTRY.md`, not necessarily in global skill body
- File `report-skill-bug` when the skill procedure is wrong fleet-wide

---

## Default asset types (v1 template)

Spokes may add types (deck module, email, social) only with a job statement + checklist.

### 1) Leave-behind one-pager / solution sheet

**Job:** VP can forward after a call without you in the room.  
**5-sec checklist**

- [ ] Offer in one breath without banned hype
- [ ] Low-risk / phased start visible when relevant
- [ ] Survives B&W / projector contrast
- [ ] One primary CTA
- [ ] Operator-grade, not demo-day

### 2) Multi-page brochure / explainer

**Job:** Teach a frame; emailable; not a whitepaper dump.  
**5-sec checklist**

- [ ] Page 1: category + who for
- [ ] Journey/phases visual, not buried
- [ ] Every spread has a job
- [ ] Claims in text, not only in images
- [ ] Closer to industry authority than consumer AI launch PDF

### 3) Web landing

**Job:** First-visit clarity for skeptical buyer. Desktop + mobile.  
**5-sec checklist**

- [ ] Hero: who + problem + credible start
- [ ] CTA matches funnel stage
- [ ] Mobile hierarchy holds
- [ ] Proof specific, not adjective stack
- [ ] Closer to industry software/services than AI-lab launch

### Cross-type always / never

**Always:** hierarchy before decoration; buyer vocabulary; one job; one primary CTA; contrast; claims freeze separate from craft.  
**Never:** hype-first identity; equal-weight chip walls; large dead voids as “premium”; low-contrast accent-on-light chrome; template-marketplace look; craft edits that break frozen claims.

---

## the tenant adapter (example industry pack)

Non-normative example — full research: spoke path  
`agents/sophia-marketing/workspace/research/golden-ref-pack/v1-golden-set-2026-08-21.md`

| Type | Example SHIP direction | Example TRAP |
|------|------------------------|--------------|
| One-pager | Industrial solution sheets (e.g. AspenTech-class); energy services overviews (Stem-class) | Canva/Visme template one-pagers |
| Brochure | Energy services brochures; grid OEM services PDFs; structure recipes from enterprise guides | AI-lab consumer PDFs; Big-4 wall-of-text as craft north star |
| Web | Vertical energy offerings (Palantir Energy-class); grid software (GridOS-class); energy data platforms | OpenAI/Anthropic consumer surfaces as taste default; builder-chic as energy default |

Craft benchmarks (Stripe/Snowflake-class): **hierarchy only**, never vibe-copy.

---

## Outputs checklist

- [ ] `INDUSTRY.md` locked + requestor ack on peer categories  
- [ ] `INDEX.md` with candidates  
- [ ] DesignQA annotations → SHIP/TRAP  
- [ ] `PACK.md` v1 published and linked from craft QA  
- [ ] Drive folder for binaries with source URL + date  
- [ ] First production review cites pack  
- [ ] Scorecard + improvement log after first 2 SHIPs  
- [ ] First-party gold promotion path understood  

## Anti-patterns

- Scraping AI giants as the primary corpus for non-AI-native buyers  
- 50-example museums  
- Author-owned “inspiration” folder used as QA bar  
- Copying competitor visual identity into customer deliverables  
- Skipping TRAP set  
- No version bump when membership changes  
- Using pack to bypass human external-OK or claims freeze  

## Verification

Skill applied when:

1. Pack exists with ≤12 external SHIPs and named TRAPs  
2. Cold QA references pack ids at least once on a real asset  
3. A scorecard was filed on closeout  
4. Improvement log has ≥1 entry after second full-gate SHIP **or** explicit “no pack change” note  

---

## Hub graduation note

Intended as **fleet global** skill (seed). Spoke-local drafts live under `skills/auto/golden-reference-pack` until hub promotes. Industry `PACK.md` content stays **per-spoke** data; this skill is the procedure + self-improve loop only.
