"""C06 checker entry point: merge declared + measured rows into checks.json.

    python3 -m modules.pageforge.checker.run \
        --spec modules/pageforge/wireframes/wf-type-led.json \
        --pdf  modules/pageforge/wireframes/out/type-led.pdf \
        --typ  modules/pageforge/wireframes/out/type-led.typ \
        [--edges modules/pageforge/wireframes/out/type-led-edges.json] \
        --out  checks.json

Every row of PRD 6.1 is written as {id, page, region, status, measured}
with status pass|warn|fail. Any 6.1 id that no stage produced is added
as a fail (fails closed) — nothing is ever silently dropped or left
"unmeasured". Exit code 0 only when no row fails (`fail` blocks every
human gate; `empty-bottom` stays a warn-only extra and is not one of
the 17 rows).

Render mode for the claims row: --mode wireframe|content|auto. Auto
reads the generated header comment ("wireframe render") from the .typ.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import sys
import tempfile

from modules.pageforge.checker import declared, measured, meta, pdftext, raster
from modules.pageforge.spec.collateral_spec import structure_hash, validate

PRD_61_ROWS = [
    "fonts-embedded",
    "pages",
    "overflow",
    "collision",
    "ink-outside-regions",
    "arrow-direction",
    "alignment",
    "contrast-tokens",
    "contrast-raster",
    "grid-of-boxes",
    "dominant-entry",
    "chrome",
    "edge-label-collision",
    "widow-orphan",
    "type-size",
    "claims",
    "pdf-meta",
]

DEFAULT_FONTS = pathlib.Path(__file__).resolve().parents[1] / "spike" / "fonts"


def check_artifact(
    spec_path, pdf_path, typ_path, edges_path=None, mode="auto", font_path=None
):
    """Run every PRD 6.1 row against one compiled artifact. Returns rows."""
    spec = json.loads(pathlib.Path(spec_path).read_text(encoding="utf-8"))
    validate(spec)
    font_path = font_path or DEFAULT_FONTS
    typ_path = pathlib.Path(typ_path)
    pdf_path = pathlib.Path(pdf_path)
    typ_source = typ_path.read_text(encoding="utf-8")
    if mode == "auto":
        mode = "wireframe" if "wireframe render" in typ_source[:400] else "content"

    meta_data = meta.extract(typ_path, font_path=font_path)
    pages_text = pdftext.extract(pdf_path)

    with tempfile.TemporaryDirectory(prefix="pageforge-checker-") as tmp:
        tmp = pathlib.Path(tmp)
        plate_pdf = raster.make_plate_pdf(
            typ_path, tmp / "plate.pdf", font_path=font_path
        )
        full_pngs = raster.rasterize(pdf_path, tmp, "full")
        plate_pngs = raster.rasterize(plate_pdf, tmp, "plate")
        rasters = {}
        for number, full_png in full_pngs.items():
            if number not in plate_pngs:
                raise raster.RasterError(f"plate render lost page {number}")
            rasters[number] = raster.PageRaster(full_png, plate_pngs[number])

        rows = []
        label_pt = measured.diagram_label_pt(typ_path, meta_data)
        rows += declared.run_declared(spec, diagram_label_pt=label_pt)
        rows += measured.check_fonts_embedded(pdf_path)
        rows += measured.check_pages(pdf_path, spec["pages"])
        rows += measured.check_pdf_meta(pdf_path)
        rows += measured.check_overflow(meta_data, typ_source)
        words = measured.assign_words(meta_data["regions"], pages_text)
        measured.analyze_ink(words, rasters)
        rows += measured.check_ink_outside(words, meta_data["regions"], rasters)
        rows += measured.check_collision_ink(words, rasters)
        rows += measured.check_contrast_raster(
            words, rasters, spec, measured.baked_svg_path(typ_path)
        )
        rows += measured.check_chrome(meta_data, words)
        rows += measured.check_widow_orphan(pages_text)
        rows += measured.check_diagram_rows(spec, measured.load_sidecar(edges_path))
        rows += measured.check_claims(spec, mode)

    present = {row["id"] for row in rows}
    for row_id in PRD_61_ROWS:
        if row_id not in present:
            rows.append(
                {
                    "id": row_id,
                    "page": 0,
                    "region": "*",
                    "status": "fail",
                    "measured": "row not measured by any stage (fails closed)",
                }
            )
    order = {row_id: i for i, row_id in enumerate(PRD_61_ROWS)}
    rows.sort(key=lambda r: (order.get(r["id"], 99), r["page"], r["region"]))
    return spec, mode, rows


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--spec", required=True)
    parser.add_argument("--pdf", required=True)
    parser.add_argument("--typ", required=True)
    parser.add_argument("--edges", default=None)
    parser.add_argument("--out", required=True)
    parser.add_argument(
        "--mode", choices=("auto", "wireframe", "content"), default="auto"
    )
    parser.add_argument("--font-path", default=None)
    args = parser.parse_args(argv)

    spec, mode, rows = check_artifact(
        args.spec,
        args.pdf,
        args.typ,
        edges_path=args.edges,
        mode=args.mode,
        font_path=args.font_path,
    )
    name = pathlib.Path(args.pdf).stem
    payload = {
        "candidate": name,
        "structure_hash": structure_hash(spec),
        "render_mode": mode,
        "generated_by": "modules.pageforge.checker.run (C06)",
        "rows": rows,
    }
    pathlib.Path(args.out).write_text(
        json.dumps(payload, indent=2) + "\n", encoding="utf-8"
    )
    fails = [r for r in rows if r["status"] == "fail"]
    warns = [r for r in rows if r["status"] == "warn"]
    ids = {r["id"] for r in rows}
    print(
        f"{name}: {len(rows)} rows, {len(ids)}/{len(PRD_61_ROWS)} PRD 6.1 ids, "
        f"{len(fails)} fail, {len(warns)} warn"
    )
    for row in fails:
        print(
            f"  FAIL {row['id']} p{row['page']} {row['region']}: {row['measured'][:160]}"
        )
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
