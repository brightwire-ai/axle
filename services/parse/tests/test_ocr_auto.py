"""PARSE_OCR=auto: PDFs without OCR first, OCR only for a thin text layer; images always OCR (no Docling needed)."""

import types

import pytest
from app import main


class Doc:
    def __init__(self, md, pages=1, first=1):
        self.md, self.pages = md, {first + i: None for i in range(pages)}

    def num_pages(self):
        return len(self.pages)

    def export_to_markdown(self, page_no=None):
        return self.md if page_no is None else f"{self.md} p{page_no}"


def _status():
    from types import SimpleNamespace

    return SimpleNamespace(SUCCESS="s", FAILURE="f", PARTIAL_SUCCESS="p")


@pytest.fixture
def conv(monkeypatch):
    import sys

    fake_models = types.ModuleType("docling.datamodel.base_models")
    fake_models.ConversionStatus = _status()
    sys.modules.setdefault("docling", types.ModuleType("docling"))
    sys.modules.setdefault("docling.datamodel", types.ModuleType("docling.datamodel"))
    monkeypatch.setitem(sys.modules, "docling.datamodel.base_models", fake_models)
    monkeypatch.setattr(main, "OCR_MODE", "auto")
    monkeypatch.setattr(
        main, "pdf_text_layer", lambda data: None
    )  # unit tests use fake bytes
    c = main.Converter()
    c.ready = True
    c.calls = []
    return c


def _results(c, plain_md, ocr_md, pages=1):
    def run(ocr, name, data, page_range=None):
        c.calls.append(
            ("ocr" if ocr else "plain")
            if page_range is None
            else f"ocr{page_range[0]}-{page_range[1]}"
        )
        if page_range:
            n = page_range[1] - page_range[0] + 1
            return types.SimpleNamespace(
                document=Doc(ocr_md, n, page_range[0]), status="s", errors=[]
            )
        return types.SimpleNamespace(
            document=Doc(ocr_md if ocr else plain_md, pages), status="s", errors=[]
        )

    c._run = run


def test_needs_ocr_threshold():
    assert main.needs_ocr("", 1)
    assert main.needs_ocr("x" * 49, 1, 50)
    assert not main.needs_ocr("x" * 50, 1, 50)
    assert main.needs_ocr("x" * 120, 3, 50), "per-page threshold"


def test_text_pdf_skips_ocr(conv):
    _results(conv, "# Report\n\n" + "words " * 40, "unused")
    out = conv.convert("report.pdf", b"%PDF")
    assert conv.calls == ["plain"] and out["method"] == "layout"


def test_scanned_pdf_falls_back_to_ocr(conv):
    _results(conv, "", "# Scanned\n\n" + "ocr text " * 20, pages=2)
    out = conv.convert("scan.pdf", b"%PDF")
    assert conv.calls == ["plain", "ocr"] and out["method"] == "layout+ocr"
    assert out["markdown"].startswith("# Scanned")


def test_images_always_ocr(conv):
    _results(conv, "unused", "text in image " * 5)
    out = conv.convert("shot.png", b"\x89PNG")
    assert conv.calls == ["ocr"] and out["method"] == "layout+ocr"


def test_always_and_never_modes(conv, monkeypatch):
    _results(conv, "plain text " * 20, "ocr text " * 20)
    monkeypatch.setattr(main, "OCR_MODE", "always")
    conv.convert("a.pdf", b"%PDF")
    monkeypatch.setattr(main, "OCR_MODE", "never")
    _results(conv, "", "unused")
    with pytest.raises(main.ParseError) as e:
        conv.convert("b.pdf", b"%PDF")
    assert e.value.reason == "empty"
    assert conv.calls == ["ocr", "plain"], (
        "always -> ocr pipeline; never -> plain only, no fallback"
    )


def test_long_scan_ocrs_in_page_batches(conv, monkeypatch):
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 8)
    _results(conv, "", "scanned words " * 10, pages=20)
    out = conv.convert("bundle.pdf", b"%PDF")
    assert conv.calls == ["plain", "ocr1-8", "ocr9-16", "ocr17-20"]
    assert out["method"] == "layout+ocr" and out["status"] == "ok"
    assert out["page_count"] == 20
    assert [p["page"] for p in out["pages"]] == list(range(1, 21))


def test_short_scan_is_one_ocr_call(conv, monkeypatch):
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 8)
    _results(conv, "", "scanned words " * 10, pages=3)
    conv.convert("letter.pdf", b"%PDF")
    assert conv.calls == ["plain", "ocr"]


def test_batches_stop_at_the_time_budget(conv, monkeypatch):
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 8)
    monkeypatch.setattr(main, "TIMEOUT_S", 0.0)
    _results(conv, "", "scanned words " * 10, pages=40)
    out = conv.convert("archive.pdf", b"%PDF")
    assert conv.calls == ["plain", "ocr1-8"], (
        "the first batch always runs; later batches stop at the budget"
    )
    assert out["status"] == "partial"
    assert any("OCR stopped after page 8 of 40" in w for w in out["warnings"])


def test_always_mode_batches_by_pdf_page_count(conv, monkeypatch):
    monkeypatch.setattr(main, "OCR_MODE", "always")
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 5)
    monkeypatch.setattr(main, "pdf_page_count", lambda data: 12)
    _results(conv, "unused", "ocr text " * 10, pages=12)
    out = conv.convert("fax.pdf", b"%PDF")
    assert conv.calls == ["ocr1-5", "ocr6-10", "ocr11-12"] and out["page_count"] == 12


def test_thin_text_layer_skips_the_layout_pass(conv, monkeypatch):
    monkeypatch.setattr(main, "OCR_BATCH_PAGES", 8)
    monkeypatch.setattr(main, "pdf_text_layer", lambda data: ("", 12))
    _results(conv, "unused", "scanned words " * 10, pages=12)
    out = conv.convert("scan.pdf", b"%PDF")
    assert conv.calls == ["ocr1-8", "ocr9-12"], "no plain pass for a scan"
    assert out["method"] == "layout+ocr" and out["page_count"] == 12


def test_rich_text_layer_keeps_the_layout_pass(conv, monkeypatch):
    monkeypatch.setattr(main, "pdf_text_layer", lambda data: ("words " * 400, 2))
    _results(conv, "# Report\n\n" + "words " * 40, "unused", pages=2)
    conv.convert("report.pdf", b"%PDF")
    assert conv.calls == ["plain"]
