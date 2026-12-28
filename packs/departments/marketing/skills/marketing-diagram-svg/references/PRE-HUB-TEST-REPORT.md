# Pre-Hub-Ticket Test Report — SVG-First Diagram System

**Date:** 2026-09-02  
**Orch:** Sophia  
**Purpose:** Readiness gate before graduating SVG-first to Hub for hardening + fleet deploy  

---

## Automated tests (run 2026-09-02)

| # | Test | Result |
|---|------|--------|
| T1 | All SVG well-formed (XML parse) | **PASS** (5/5) |
| T2 | viewBox parity master↔wire (1280×720) | **PASS** |
| T3 | Shell lint — no div node-graph (`check-shell-no-div-graph.py`) | **PASS** (shell + embed) |
| T4 | Brand font compliance (Manrope; no Inter/Arial) | **PASS** |
| T5 | No real external asset refs (only xmlns namespaces) | **PASS** — portable |
| T6 | Label budget ≤6 primary regions | **PASS** (5 spokes + hub) |
| T7 | **PDF export** via pageforge-pdf (Gotenberg) | **PASS** — 184KB valid `application/pdf` |
| T8 | Tenant portability — brand hex hardcoded | **FLAG** — 32 hardcoded in master, 16 in kit (fleet must tokenize) |
| T9 | Kit example self-contained (no missing symbol defs) | **PASS** |

## Visual QA (marketing-vision)

| Surface | Verdict |
|---------|---------|
| Shell labeled (one-up gold path) | **CLEAN** — elbows correct, balanced, sharp; minor nits (tenant label far right, title gap) |
| master-1280 bottom connectors | **CLEAN** — terminate at spoke bottom edges, no on-box crossing |
| Embed page 1 (master in figure band) | Geometry sound; **nit:** figure band leaves vertical air above top spoke; tighten band or crop |
| Embed page 2 (PNG pin fallback) | Renders; contain-fit OK |

## Honest gaps before hub hardening

1. **Brand tokenization (T8)** — masters hardcode `#331956`/`#fdc65c`. Fleet deploy needs per-tenant token injection (CSS vars in shell + kit variable palette), so Tenant A/Tenant B etc. render their own brand.
2. **No cold-seat QA verdict** — Quinton `GOLD_STYLE` vs Azure F3 not yet run; only orch + vision self-check.
3. **Skill patches pending apply** — lifecycle / wireframe / design-qa / project-planning-oss + a `marketing-diagram-svg` adapter are drafted/live-local but not graduated to seed.
4. **Pin renderer** — used Playwright fallback; `resvg`/`librsvg` not on the image (nice-to-have for speed/determinism).
5. **diagram-maker not on craft seats** — capability exists in `/app`, not mirrored to Iris/Diana operating path.
6. **One stem only** — hub-spoke proven; a second topology (model-harness-body) not yet run through the kit.

## Recommendation

**Two lightweight tests worth doing before the ticket:**
- **Quinton cold GOLD_STYLE** on `master-1280.png` vs Azure F3 (catches craft blind spots; ~1 loop)
- **Second-stem smoke** OR at minimum a **brand-token swap trial** (prove the kit re-skins to a fake tenant palette) — this de-risks the #1 fleet concern (T8)

Everything else (resvg, diagram-maker mirror, skill graduation) is **exactly what the Hub ticket is for** — don't block the handoff on it.

## What the Hub ticket should carry

- This report + P0/P1 pack + tradeoffs doc
- Kit v0 + dogfood stem + shell + embed + lint script + PINS
- Ask: harden (tokenize brand, add resvg, mirror diagram-maker, graduate skills to seed) + deploy to fleet

## Brand token trial (2026-09-02) — PASS

Mechanical hex swap Brightwire → fake tenant (teal/coral). Geometry identical; palette only.
See `docs/svg-first-system/BRAND-TOKEN-TRIAL.md` + Pulse `Marketing/diagrams/brand-token-trial`.
**Hub must graduate with token injection** (not hardcoded BW hex).
