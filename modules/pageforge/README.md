# PageForge 2.0 module (phase 1a spike)

Spec: [PageForge 2.0 PRD](../../docs/prd/pageforge-2-prd.md). Plan: [implementation plan](../../docs/plans/pageforge-implementation-plan.md). Nothing here is installed on a spoke; phase 2 (module spine) starts only after the 1b eval passes.

| Piece | State |
|---|---|
| `spike/PROBE.md`, `spike/fonts/`, `spike/probe/` | C01: pinned toolchain (Typst 0.15.1, D2 0.9.0, poppler 26.02.0), OFL Manrope static TTFs with hashes, metadata round-trip + `pdffonts` embedding proof. Open decision: Manrope has no italic |
| `spec/collateral_spec.py` | C03: collateral-spec.v1 validation (rejects raw HTML, JSX/expressions, imports, hex colors, unknown blocks) and the structure-only lock hash (copy changes keep it; box/topology/template-version changes break it) |
| `generator/typst_gen.py` | C03: spec-to-Typst generator skeleton. Emits `#metadata` per region for the checker. Template geometry is a STUB — the real `brochure/spread` template is C04 (three reference-informed wireframes, Casey's composition pick) |
| `diagram/bake.py`, `diagram/arrow_check.py`, `diagram/label_check.py` | C05: D2 marker bake (polygon in path user space, no `<marker>` survives, marker defs resolved document-wide — D2 dedupes same-color arrowheads into one def — fail-closed on unsupported SVG) + `edges.json` sidecar (tip = visible arrowhead apex, tail, node rects, flattened path polylines, node/edge label boxes from D2's own ruler: mask knockout rects and the auto-size contract, theme padding 20.5/22.5pt per side; underivable labels recorded unmeasured) + the three-condition `arrow-direction` check + `label-containment` (PRD 5.2 step 6) and `edge-label-collision` (PRD 6.1) checks, both fail-closed on unmeasured geometry. Verified against real D2 0.9.0 output (`tests/fixtures/`, provenance in its README) |
| `tests/` | `python3 -m unittest discover -s modules/pageforge/tests -t .` from the repo root; stdlib only. CI wiring is a follow-up (a workflow change is a core-path PR) |

Checker (C06), defect corpus (C07) and the real template (C04) are not built yet; see the card map in the implementation plan.
