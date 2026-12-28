---
name: marketing-art-direction
description: "AD pack + mid-build geometry gates; no final PF HTML; pairs with marketing-wireframe."
metadata:
  owner: sophia-marketing
  version: 1.0.0
  verification: fixtures/marketing-art-direction.eval.yaml
  origin: "seed shared tier; triage KEEP"
---

# marketing-art-direction

**Owner seat:** ArtDirector (portable)  
**Orchestrator:** Orchestrator (portable)  
**Author:** Author (portable) — consumes direction; does not self-direct flagship  
**Not for:** final PageForge HTML, CRAFT_SHIP stamps, SE claims, external-OK

## Purpose

Turn locked story/claims into a **direction thesis + chrome grammar** before build, then grade mid-build packs **against the wireframe** — not freestyle taste notes.

Best practices live here. Do not rely on chat memory or one-off STANDING paste.

## When to use

- Flagship / multi-page PageForge leave-behinds
- New archetype or direction reopen after ARTD_KILL (alias IRIS_KILL)
- Orchestrator asks for AD pack, 40%/80% gate, NARROW, or KILL
- Chrome grammar / hero-object decisions before Author burns loops

## When NOT to use

| Use instead | For |
|-------------|-----|
| `marketing-wireframe` | Zone % bands, void kills, WIREFRAME_LOCK file |
| `marketing-design-qa*` | Cold CRAFT_SHIP / FIX / VETO (DesignQA) |
| `marketing-adversarial-critique` | T8 second cold pass (AdversarialCritic) |
| PageForge tools (mcp-pageforge) / Author skills | Final HTML |
| Pure strategy chat | No visual asset |

## Pipeline position

```
product-marketing-foundation + claims freeze
  → AD pack (this skill)
  → WIREFRAME_LOCK (marketing-wireframe)
  → Orchestrator DIRECTION_LOCK + BUILD GO
  → Author build
  → ArtDirector 40%/80% gates vs wire (this skill)
  → DesignQA T7 → AdversarialCritic T8 → CommercialGate → Orchestrator GO → HumanExternalOK
```

**Hard ban:** Author BUILD GO without AD + WIREFRAME_LOCK on flagship path (see collab + wireframe skills).  
**Hard ban:** ArtDirector writing final PF HTML.

## Deliverable — AD pack

File: `docs/briefs/YYYY-MM-DD-<asset-id>-art-direction.md`

### Required sections

1. **Job** — one sentence (who forwards this, after what conversation)
2. **Version table** — asset_id, Pulse path, page count/trim, face chrome (NONE vs internal)
3. **Gold compare** — golden_type / ship ids or BINARY_MISSING + trap refs
4. **Locked message** — H1/kicker/dek/chips/products; forbidden face claims
5. **Chrome grammar** — type, color roles, ≤5 containers/page, ≤2 dialects named, footer rule
6. **Direction options** — A default / B alternate / C killed (with why)
7. **Wire handoff** — pointer that WIREFRAME_LOCK must follow before BUILD GO
8. **Author process** — one live pack path; no self-route to ArtDirector; gate caps

ASCII wire sketches may appear in AD pack as **draft**; binding spatial law is only the locked wireframe file.

## Mid-build gates (vs WIREFRAME_LOCK)

| Gate | ArtDirector checks |
|------|--------------------|
| **40%** | Zones exist; major objects placed; required bands present; not inventing new regions |
| **80%** | Void kills held; chrome budget; reading order; CTA+footer unit; density vs thesis |
| **NARROW** | Max per flagship lock (default ≤1 after reopen) — craft inside zones only |
| **CONTINUE** | Geometry law held → Author may EDGE_OUT |
| **KILL** | Same spatial fails repeating → stop Author → Orchestrator DIRECTION_REOPEN (new wire), not 80x alphabet |

### Verdict tokens (use exactly)

Preferred portable tokens (the tenant still accepts IRIS_* aliases):

- `ARTD_40_CONTINUE` | `ARTD_40_NARROW` | `ARTD_40_KILL`
- `ARTD_80_CONTINUE` | `ARTD_80_NARROW` | `ARTD_80_KILL`
- `ARTD_KILL` | `ARTD_DIRECTION_REOPEN_ACK`

Aliases: `IRIS_40_*`, `IRIS_80_*`, `IRIS_KILL`, `IRIS_DIRECTION_REOPEN_ACK` map 1:1.

Every gate cites: pack path, md5 pins (disk-truth), wireframe_lock path, observables (region + failure mode).

## Disk-truth law

- Grade **only** the live pack path Orchestrator freezes
- A2A md5s must match `md5sum` on that path — archive/gate-* never “LIVE”
- Reject Author self-reported pins that don’t match disk
- No mid-build grade on VOID/thrash packs

## Chrome / composition defaults (override with tenant brand tokens)

- Prefer one type family from brand tokens; mixed-face systems need explicit AD justification
- Accent-on-light small type often fails readability — check brand contrast rules
- ≤5 primary containers/page; nested inset counts +1
- ≤2 chrome dialects total
- Prefer one shared frame/table/strip over marketplace card grids
- Face: no INTERNAL DRAFT / page# / gate chrome unless brief says internal-only
- Intentional breath ≠ empty role-less void (see wireframe void table)

## Relationship to other skills

| Skill | Relationship |
|-------|--------------|
| `marketing-wireframe` | Spatial contract ArtDirector drafts; Orchestrator locks |
| `marketing-team-collaboration` | Spine + seats + loop caps |
| `product-marketing-foundation` | Read before AD if claims/story unclear |
| `golden-reference-pack` | Gold compare judgment library |
| `marketing-design-qa` | Does not replace ArtDirector gates; DesignQA owns CRAFT_SHIP |
| OpenPencil R&D | Optional; must emit wireframe contract — not AD replacement |

## Anti-patterns

- Directing pixels after DesignQA owns FIX list (wrong seat)
- Endless NARROW instead of KILL + reopen
- AD pack without chrome budget or killed directions
- Competing direction in chat vs file
- Soft-CONTINUE when void kills fire
- Building “reference HTML” as ArtDirector

## RACI

| Action | R | A | C | I |
|--------|---|---|---|---|
| AD pack | ArtDirector | Orchestrator | CommercialGate if sales | Author |
| Mid-build gate | ArtDirector | Orchestrator | Author | DesignQA |
| Direction reopen | ArtDirector draft | Orchestrator | Author | QA seats |

## Tenant adapter (example — the tenant)

Portable procedure above is the product. Replace this table per tenant; do **not** hard-code agent ids in the procedure body.

| Portable seat | Example agentId (the tenant) |
|---------------|------------------------------|
| Orchestrator | `sophia-marketing` |
| ArtDirector | `iris-artdirector` |
| Author | `diana-designer` |
| DesignQA | `quinton-quality` |
| AdversarialCritic | `vera-critic` |
| CommercialGate | `santiago-sales` |
| HumanExternalOK | human operator (the tenant admin on the tenant) |

Positioning SoT: `docs/marketing/<tenant-slug>-product-marketing.md` (the tenant: `docs/marketing/<tenant>-product-marketing.md`).
Other tenants: adapter table + SoT path only.

## Done definition

Flagship assets have a filed AD pack + locked wire before BUILD; mid-build grades cite wire; KILL patterns become reopen briefs — not memory folklore.
