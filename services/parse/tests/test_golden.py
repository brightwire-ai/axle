"""Golden conversions with the real Docling models (skipped when Docling is not installed).

Runs in the image build (Dockerfile test stage) against the baked models:
  text PDF (pages kept), scanned PDF (OCR finds the text), DOCX with a table (rows preserved as
  markdown), PPTX (one section per slide), XLSX (a table per sheet)."""

import os
import re

import pytest

docling = pytest.importorskip("docling")
from app import main  # noqa: E402

FIX = os.path.join(os.path.dirname(__file__), "fixtures")


@pytest.fixture(scope="module")
def conv():
    c = main.Converter()
    c.load()
    return c


def run(conv, name):
    with open(os.path.join(FIX, name), "rb") as f:
        return conv.convert(name, f.read())


def test_text_pdf_keeps_pages(conv):
    out = run(conv, "two-pages.pdf")
    assert out["page_count"] == 2
    assert [p["page"] for p in out["pages"]] == [1, 2]
    assert "maintenance schedule" in out["pages"][1]["markdown"].lower()


def test_scanned_pdf_is_ocrd(conv):
    out = run(conv, "scanned.pdf")
    text = out["markdown"].lower()
    assert "filters must be replaced" in text or (
        "filters" in text and "six months" in text
    ), out["markdown"][:300]


def test_docx_table_rows(conv):
    out = run(conv, "agreement.docx")
    md = out["markdown"]
    assert out["tables"] >= 1
    assert re.search(r"\|\s*SICHARGE D\s*\|\s*5\s*\|", md), md[:500]
    assert "Warranty" in md


def test_pptx_slides(conv):
    md = run(conv, "review.pptx")["markdown"]
    assert "Quarterly review" in md and "Next steps" in md and "field engineers" in md


def test_xlsx_sheets(conv):
    out = run(conv, "prices.xlsx")
    md = out["markdown"]
    assert out["tables"] >= 2, out
    assert "SICHARGE D" in md and "42000" in md and "Field desk" in md


def test_ocr_page_batches_keep_every_page(conv, monkeypatch):
    """Real Docling: page_range batches of one page return both pages with their own numbers."""
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 1)
    with open(os.path.join(FIX, "two-pages.pdf"), "rb") as f:
        data = f.read()
    assert main.pdf_page_count(data) == 2
    parts = conv._ocr_parts("two-pages.pdf", data, 2, __import__("time").monotonic())
    assert [p["failed"] for p in parts] == [False, False]
    assert [pg["page"] for p in parts for pg in p["pages"]] == [1, 2]
    assert "maintenance schedule" in parts[1]["markdown"].lower()


def test_text_layer_probe(conv):
    with open(os.path.join(FIX, "two-pages.pdf"), "rb") as f:
        text, pages = main.pdf_text_layer(f.read())
    assert pages == 2 and "maintenance schedule" in text.lower()
    with open(os.path.join(FIX, "scanned.pdf"), "rb") as f:
        text, pages = main.pdf_text_layer(f.read())
    assert main.needs_ocr(text, pages), "the scanned fixture has a thin text layer"
