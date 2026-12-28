"""Region/grid metadata extraction from the committed .typ artifact (C06).

C01's probe (modules/pageforge/spike/PROBE.md) proved both paths on the
pinned Typst 0.15.1; `typst query` is deprecated there, so this module
uses the supported one:

    typst eval 'query(metadata).map(it => it.value)' \
        --in <file.typ> --font-path <fonts>

`--font-path` matters twice: the document sets Manrope, and the
template's measured-size metadata (`#context [#metadata((... measure(...)
...))]`, template/spread.py) needs real font metrics to lay the content
out. Lengths serialize as strings like "19.66pt" (verified on 0.15.1).

Metadata is the template's own report. It feeds the `overflow` row and
names the declared regions/grid; containment and collision proofs use
independently extracted PDF ink (pdftext.py, raster.py), per PRD 6.
"""

from __future__ import annotations

import json
import re
import subprocess

EVAL_EXPR = "query(metadata).map(it => it.value)"
_PT = re.compile(r"^(-?\d+(?:\.\d+)?(?:e-?\d+)?)pt$")


class MetaError(RuntimeError):
    pass


def parse_pt(value):
    """'19.66pt' -> 19.66; bare numbers pass through."""
    if isinstance(value, (int, float)):
        return float(value)
    m = _PT.match(str(value).strip())
    if not m:
        raise MetaError(f"unparseable length {value!r}")
    return float(m.group(1))


def extract(typ_path, font_path=None):
    """Query all #metadata values from a .typ file.

    Returns {"grid": dict|None,
             "regions": [region dicts with box/kind/...],
             "measured": {region id: {"w", "h", "page"}}}.
    """
    cmd = ["typst", "eval"]
    if font_path:
        cmd += ["--font-path", str(font_path)]
    cmd += [EVAL_EXPR, "--in", str(typ_path)]
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise MetaError(f"typst eval failed on {typ_path}: {proc.stderr.strip()[:400]}")
    values = json.loads(proc.stdout)
    grid = None
    regions = []
    measured = {}
    for value in values:
        if not isinstance(value, dict):
            continue
        if "columns_x" in value:
            grid = value
        elif "measured_region" in value:
            m = value["measured"]
            measured[value["measured_region"]] = {
                "w": parse_pt(m["width"]),
                "h": parse_pt(m["height"]),
                "page": value.get("page"),
            }
        elif "region" in value and "box" in value:
            regions.append(value)
    return {"grid": grid, "regions": regions, "measured": measured}
