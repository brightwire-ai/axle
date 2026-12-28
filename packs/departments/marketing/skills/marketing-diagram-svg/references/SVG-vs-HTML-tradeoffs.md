# SVG vs HTML — trade-offs (Casey FAQ)

**Date:** 2026-09-02 · Sophia

## Short answer

**Can we build an entire brochure as one big SVG?**  
Technically yes. **We should not** as the default for multipage leave-behinds.

**SVG-first** means: the *diagram* (and tight illustration figures) are SVG.  
**PageForge HTML** remains the *document*: multipage Letter, type hierarchy, photos, CTAs, SE claims slots, PDF export path we already trust.

---

## What each medium is good at

| Job | Prefer | Why |
|-----|--------|-----|
| Hub/spoke, flow, architecture one-glance | **SVG** | Stable geometry, sharp zoom, reusable kit, gold matches vector |
| Multi-page brochure narrative | **HTML/PageForge** | Pages, columns, long copy, lists, CTAs, brand chrome |
| Photography / hero bands | **HTML + img** | Photos are raster; SVG is a bad photo container |
| Dense SE claims / tables | **HTML** | Selection, accessibility, edit speed |
| Wireframe of a *diagram* | **SVG grayscale** | Same coords as master |
| Wireframe of a *brochure* | **HTML zones** | Page structure, not node graph |
| PDF export we already run | **HTML shell → PDF** | Gotenberg/pageforge-pdf path |
| Logo / monoline icon | **SVG** | Always |

---

## Why full-brochure-as-SVG hurts

1. **Text & layout** — Brochure copy wants normal document flow (wrap, lists, hierarchy). SVG text is absolutely placed; every rewrite is coordinate math.
2. **Multipage** — HTML `@page` / slide sections map to our PDF pipeline. One mega-SVG is a single canvas; multipage becomes manual artboards.
3. **Photos & mixed media** — Covers and proof bands are images; HTML already embeds them correctly (`img` data-URI doctrine).
4. **Team & skills** — Iris/Diana/Quinton brochure craft is HTML PageForge. Full-SVG brochures throw away that muscle for little gain on non-diagram pages.
5. **A11y / SEO / CMS** — Ghost/web pages need HTML. SVG-only docs are a dead end for site.
6. **Edit cost** — “Change the third paragraph” is trivial in HTML; expensive in SVG.

## Why diagram-as-HTML-cards hurts (the problem we are fixing)

1. Geometry is CSS position soup — wires ≠ builds.  
2. Gold (Azure etc.) is vector — soft PNG compare fails style.  
3. No reusable node/connector kit.  
4. Orch ends up hand-repairing layout.

## The hybrid we want (locked direction)

```
Brochure / leave-behind  =  PageForge HTML document
                              ├── chrome, type, photos, CTA
                              └── <figure> → master.svg (inline) or pin.png
One-up diagram asset     =  master.svg + thin shell (title optional)
```

**Not** “SVG replaces PageForge.”  
**Is** “SVG replaces div-graphs *inside* figures.”

## When a full-SVG page *is* OK

- Single-figure poster / 16:9 diagram leave-behind (what hub-spoke shell is)
- Icon sheets, kit legends
- Tight illustration with almost no body copy

Even then: optional HTML shell for title/footer is fine.

## Embed rules (FIX3)

1. Reserve a **figure band** in the page (absolute box).  
2. Inline **production master.svg** with `width/height 100%` + `preserveAspectRatio="xMidYMid meet"`.  
3. Do **not** CSS `scale()` a 1280×720 SVG into a smaller box (causes the bad kit demo).  
4. Do **not** use the crude kit example as the customer figure — kit is Lego; master is the product.  
5. PNG pin embed is fallback for stubborn PDF paths; SoT stays SVG.
