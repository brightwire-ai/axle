"""Independent PDF text extraction (C06): `pdftotext -bbox-layout` XML.

This is the measurement side of PRD section 6: glyph-run word boxes come
from the compiled PDF via poppler, never from template metadata. Units
are PDF points (the bbox-layout output is in page CropBox units).

Caveat measured on poppler 26.02.0 + Typst 0.15.1 output: word/line
boxes are FONT-METRIC boxes (baseline minus ascent to baseline plus
descent), not ink extents. Manrope's ascent overshoots visible cap
height by up to ~0.35em, so a word box can poke above a region that
fully contains the glyph ink. Containment and collision proofs must
therefore confirm suspicions against the raster ink mask (raster.py),
exactly as PRD 6.1 `collision` requires ("Bounding-box-only suspicions
require ink-mask confirmation").

Stdlib only; poppler is invoked as a subprocess.
"""

from __future__ import annotations

import subprocess
import xml.etree.ElementTree as ET

NS = "{http://www.w3.org/1999/xhtml}"


class PdfTextError(RuntimeError):
    pass


def _box(el):
    return {
        "x0": float(el.get("xMin")),
        "y0": float(el.get("yMin")),
        "x1": float(el.get("xMax")),
        "y1": float(el.get("yMax")),
    }


def extract(pdf_path):
    """Parse `pdftotext -bbox-layout` into pages/blocks/lines/words (pt).

    Returns a list of pages:
        {"number", "width", "height",
         "blocks": [{"box", "lines": [{"box", "words": [{"text", "box"}]}]}]}
    """
    proc = subprocess.run(
        ["pdftotext", "-bbox-layout", str(pdf_path), "-"],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        raise PdfTextError(f"pdftotext failed: {proc.stderr.strip()[:300]}")
    root = ET.fromstring(proc.stdout)
    pages = []
    for number, page in enumerate(root.iter(f"{NS}page"), start=1):
        blocks = []
        for block in page.iter(f"{NS}block"):
            lines = []
            for line in block.iter(f"{NS}line"):
                words = [
                    {"text": (w.text or ""), "box": _box(w)}
                    for w in line.iter(f"{NS}word")
                ]
                lines.append({"box": _box(line), "words": words})
            blocks.append({"box": _box(block), "lines": lines})
        pages.append(
            {
                "number": number,
                "width": float(page.get("width")),
                "height": float(page.get("height")),
                "blocks": blocks,
            }
        )
    return pages


def iter_words(page):
    """Yield {"text", "box", "block", "line"} for every word on a page."""
    for bi, block in enumerate(page["blocks"]):
        for li, line in enumerate(block["lines"]):
            for word in line["words"]:
                yield {
                    "text": word["text"],
                    "box": word["box"],
                    "block": bi,
                    "line": li,
                }
