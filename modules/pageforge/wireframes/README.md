# C04 wireframe candidates (PageForge 2.0 phase 1a)

Three distinct placeholder compositions for the `brochure/spread`
template, built from the named reference set
(`docs/plan/pageforge-reference-set.md`) per PRD 4.5. Casey picks one
at the wireframe gate (card C04); the pick is an explicit exit of
template work.

| Candidate | Reference lesson | Spec |
|---|---|---|
| `type-led` | NASA Graphics Standards Manual 1975 — asymmetric scale and quiet space as the only hierarchy devices | `wf-type-led.json` |
| `diagram-led` | Du Bois data portraits 1900 — the diagram is the page; one claim, integrated labels | `wf-diagram-led.json` |
| `editorial-proof-led` | Businessweek/Turley 2010–14 — proof in the reading order behind one oversized anchor | `wf-editorial-proof-led.json` |

Rendered artifacts live in `out/` (committed for the card review):
per candidate a two-page screen-RGB PDF, 144-ppi page PNGs,
`*-checks.json` (with the structure lock hash), `*-geometry.json`, and
for the diagram candidate the D2 source, baked SVG and `edges.json`.

Honesty notes:

- `checks.json` rows marked `unmeasured` are exactly the PRD 6.1 rows
  that need the C06 PDF/raster checker. They are not `pass`; they block
  gates until measured (uninstrumented ink fails closed). The measured
  rows here are the declared-geometry subset
  (`modules/pageforge/checker/declared.py`), `fonts-embedded`, `pages`,
  `pdf-meta` (poppler) and `arrow-direction` (edges.json + C05 check).
- Every region is `placeholder: true`; placeholders are legal on a
  wireframe render and unpublishable (PRD 6.1 `claims`).
- No italic anywhere: Manrope has none; decision (a) on card C01 —
  emphasis is SemiBold.
- The D2 edges carry distinct per-edge stroke colors as a workaround:
  d2 0.9.0 emits one shared marker def for same-color edges and the
  C05 bake contract (correctly) fails closed on a missing per-group
  def. The document-wide marker fix is C05 follow-up work.

Regenerate with:

    python3 -m modules.pageforge.wireframes.render \
        --out modules/pageforge/wireframes/out
