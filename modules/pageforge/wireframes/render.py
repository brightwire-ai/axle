"""Render the three C04 wireframe candidates (PageForge 2.0 phase 1a).

Usage, from the repo root:

    python3 -m modules.pageforge.wireframes.render \
        --out modules/pageforge/wireframes/out

Per candidate this renders the two-page screen-RGB PDF through the
brochure/spread template with the pinned toolchain (Typst 0.15.1,
D2 0.9.0, poppler 26.02.0 — C01), rasters 144-ppi page PNGs, and
writes checks.json + geometry.json + the structure lock hash.

checks.json honesty: the declared-geometry rows (checker/declared.py)
and the toolchain rows measured here (fonts-embedded, pages,
arrow-direction for the diagram candidate, pdf-meta) are measured.
Every other PRD 6.1 row is written as "unmeasured" — NOT pass — and
blocks gates until the C06 checker lands (uninstrumented ink fails
closed, PRD section 6). Wireframes carry placeholder: true regions,
which is legal on a wireframe render and unpublishable (PRD 6.1
claims row).
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import shutil
import subprocess
import sys

from modules.pageforge.checker import declared
from modules.pageforge.diagram import arrow_check, bake
from modules.pageforge.spec.collateral_spec import structure_hash, validate
from modules.pageforge.template import spread

HERE = pathlib.Path(__file__).resolve().parent
REPO = HERE.parents[2]
FONTS = REPO / "modules" / "pageforge" / "spike" / "fonts"

SPECS = {
    "type-led": HERE / "wf-type-led.json",
    "diagram-led": HERE / "wf-diagram-led.json",
    "editorial-proof-led": HERE / "wf-editorial-proof-led.json",
}

D2_NODE_LABELS = {
    "signal": "Signal in",
    "decision": "Decision",
    "action": "Action out",
    "evidence": "Evidence store",
}


def _run(cmd, **kw):
    return subprocess.run(cmd, check=True, capture_output=True, text=True, **kw)


def _d2_source(diagram):
    colors = spread.KIT["colors"]
    # direction: down keeps the layout aspect near the tall hero region,
    # so the contain-fit scale (and with it label sizes) stays large.
    lines = ["direction: down", ""]
    for node in diagram["nodes"]:
        label = D2_NODE_LABELS.get(node, node)
        lines += [
            f"{node}: {label} {{",
            f'  style.fill: "{colors["primaryLight"]}"',
            f'  style.stroke: "{colors["primary"]}"',
            f'  style.font-color: "{colors["ink"]}"',
            "  style.font-size: 40",
            "  style.border-radius: 2",
            "}",
        ]
    # Distinct per-edge stroke colors: d2 0.9.0 shares one marker def
    # across same-color edges (def only in the first edge group), which
    # the current bake contract fails closed on. Distinct colors give
    # per-edge marker defs. The document-wide-marker bake fix is C05.
    edge_colors = [
        colors["secondary"],
        colors["primary"],
        colors["muted"],
        colors["primaryDark"],
    ]
    for i, edge in enumerate(diagram["edges"]):
        label = edge.get("label", "")
        suffix = f": {label}" if label else ""
        lines.append(f"{edge['from']} -> {edge['to']}{suffix} {{")
        lines.append(f'  style.stroke: "{edge_colors[i % len(edge_colors)]}"')
        lines.append(f'  style.font-color: "{colors["muted"]}"')
        lines.append("  style.font-size: 32")
        lines.append("}")
    lines.append("")
    return "\n".join(lines)


def _render_diagram(diagram, outdir, name):
    src = outdir / f"{name}.d2"
    raw = outdir / f"{name}-raw.svg"
    baked = outdir / f"{name}-baked.svg"
    edges = outdir / f"{name}-edges.json"
    src.write_text(_d2_source(diagram), encoding="utf-8")
    _run(
        [
            "d2",
            "--layout=dagre",
            f"--font-regular={FONTS / 'manrope-regular.ttf'}",
            f"--font-semibold={FONTS / 'manrope-semibold.ttf'}",
            f"--font-bold={FONTS / 'manrope-bold.ttf'}",
            str(src),
            str(raw),
        ]
    )
    bake.bake_file(str(raw), str(baked), str(edges))
    sidecar = json.loads(edges.read_text(encoding="utf-8"))
    arrow_rows = arrow_check.check(sidecar["edges"])  # C05 sidecar: {"edges", "nodes"}
    return baked, edges, arrow_rows


def _svg_size(svg_path):
    text = svg_path.read_text(encoding="utf-8")
    m = re.search(r'viewBox="[\d.\-]+ [\d.\-]+ ([\d.]+) ([\d.]+)"', text)
    if not m:
        raise ValueError(f"{svg_path}: no viewBox")
    return float(m.group(1)), float(m.group(2))  # user units


def _pdffonts(pdf):
    out = _run(["pdffonts", str(pdf)]).stdout.splitlines()[2:]
    fonts = []
    for line in out:
        if not line.strip():
            continue
        parts = line.split()
        # columns from the right: emb sub uni object ID
        fonts.append(
            {
                "name": parts[0],
                "emb": parts[-5] if len(parts) >= 6 else "?",
                "raw": line,
            }
        )
    return fonts


def _pdfinfo(pdf):
    out = _run(["pdfinfo", str(pdf)]).stdout
    info = {}
    for line in out.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            info[k.strip()] = v.strip()
    return info


def render_candidate(name, spec_path, outdir):
    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    validate(spec)
    outdir.mkdir(parents=True, exist_ok=True)
    rows = []
    assets = {}
    diagram_label_pt = None

    if spec.get("diagram"):
        diagram_region = next(r for r in spec["regions"] if r["kind"] == "diagram")
        baked, edges, arrow_rows = _render_diagram(spec["diagram"], outdir, name)
        assets[diagram_region["id"]] = baked.name
        svg_w, svg_h = _svg_size(baked)
        box = diagram_region["box"]
        scale = min(box["w"] / svg_w, box["h"] / svg_h)  # typst fit: contain
        diagram_label_pt = 32.0 * scale  # smallest d2 label size we set (edge labels)
        bad_edges = [r for r in arrow_rows if r["status"] != "pass"]
        rows.append(
            {
                "id": "arrow-direction",
                "page": diagram_region["box"]["page"],
                "region": diagram_region["id"],
                "status": "fail" if bad_edges or not arrow_rows else "pass",
                "measured": f"{len(arrow_rows)} edges checked; failures: {json.dumps(bad_edges)[:300]}",
            }
        )

    typ = outdir / f"{name}.typ"
    pdf = outdir / f"{name}.pdf"
    typ.write_text(spread.generate(spec, assets=assets), encoding="utf-8")
    _run(["typst", "compile", "--font-path", str(FONTS), str(typ), str(pdf)])

    info = _pdfinfo(pdf)
    pages = int(info.get("Pages", "0"))
    rows.append(
        {
            "id": "pages",
            "page": 0,
            "region": "*",
            "status": "pass" if pages == spec["pages"] else "fail",
            "measured": f"pdfinfo Pages={pages}, expected {spec['pages']}",
        }
    )
    fonts = _pdffonts(pdf)
    bad = [f for f in fonts if "Manrope" not in f["name"] or f["emb"] != "yes"]
    rows.append(
        {
            "id": "fonts-embedded",
            "page": 0,
            "region": "*",
            "status": "fail" if bad or not fonts else "pass",
            "measured": "; ".join(f["raw"].strip() for f in fonts)[:400],
        }
    )
    title_ok = bool(info.get("Title"))
    rows.append(
        {
            "id": "pdf-meta",
            "page": 0,
            "region": "*",
            "status": "pass" if title_ok else "fail",
            "measured": f"Title={info.get('Title', '')!r} (language declared in source; PDF/UA deferred per PRD)",
        }
    )

    for page in (1, 2):
        _run(
            [
                "pdftoppm",
                "-png",
                "-r",
                "144",
                "-f",
                str(page),
                "-l",
                str(page),
                str(pdf),
                str(outdir / f"{name}-p{page}"),
            ]
        )

    rows += declared.run_declared(spec, diagram_label_pt=diagram_label_pt)
    measured_ids = {r["id"] for r in rows}
    rows += [r for r in declared.unmeasured_rows() if r["id"] not in measured_ids]

    (outdir / f"{name}-checks.json").write_text(
        json.dumps(
            {"candidate": name, "structure_hash": structure_hash(spec), "rows": rows},
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    (outdir / f"{name}-geometry.json").write_text(
        json.dumps(
            {
                "unit": "pt",
                "template": spec["template"],
                "template_version": spec["template_version"],
                "columns_x": spread.grid_lines_x(),
                "regions": [
                    {"id": r["id"], "kind": r["kind"], "box": r["box"]}
                    for r in spec["regions"]
                ],
            },
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    failing = [r for r in rows if r["status"] == "fail"]
    return {
        "candidate": name,
        "structure_hash": structure_hash(spec),
        "fail": failing,
        "rows": rows,
    }


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default=str(HERE / "out"))
    args = parser.parse_args(argv)
    outdir = pathlib.Path(args.out)
    for tool in ("typst", "d2", "pdffonts", "pdfinfo", "pdftoppm"):
        if not shutil.which(tool):
            print(f"missing pinned tool: {tool}", file=sys.stderr)
            return 2
    results = []
    for name, spec_path in SPECS.items():
        result = render_candidate(name, spec_path, outdir)
        results.append(result)
        state = "GEOMETRY-FAIL" if result["fail"] else "measured rows green"
        print(f"{name}: {state}; structure {result['structure_hash'][:12]}")
        for row in result["fail"]:
            print(
                f"  FAIL {row['id']} p{row['page']} {row['region']}: {row['measured']}"
            )
    hashes = [r["structure_hash"] for r in results]
    if len(set(hashes)) != len(hashes):
        print("structure hashes are not distinct", file=sys.stderr)
        return 1
    return 1 if any(r["fail"] for r in results) else 0


if __name__ == "__main__":
    sys.exit(main())
