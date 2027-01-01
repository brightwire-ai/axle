"""
parse: document conversion for the RAG indexer (Axle, docs/plan/rag-platform-plan.md RG12, PRD 5.2 L2).

Bytes in, structured markdown out. Runs as a native sidecar of the module's indexer and connector
Jobs (plan v0.3 RP-D7): it listens on 127.0.0.1 only, lives as long as the Job, and the document
never leaves the tenant namespace. Docling does the work: PDF (text layer and OCR for scanned
pages), DOCX, PPTX, XLSX, HTML and images, with layout analysis and table structure, models baked
into the image at build time (the platform has no outbound HTTPS for model downloads).

Endpoints:
  GET  /healthz            {ok, version, converter: ready|loading, engine}
  POST /convert            raw bytes; X-File-Name: <name.ext> (required). Answers
                           {markdown, pages: [{page, markdown}], page_count, tables, status,
                            method, warnings, elapsed_ms}
Errors carry {reason} from the indexer's skip taxonomy:
  400 bad_request   413 over_size   415 unsupported   422 empty (no text, even after OCR)
  422 over_pages    504 timeout     500 convert_failed

Env: PARSE_HOST (127.0.0.1) PARSE_PORT (8200) PARSE_MAX_BYTES (26214400) PARSE_MAX_PAGES (200)
     PARSE_TIMEOUT_S (120) PARSE_OCR (auto) PARSE_TABLES (1) DOCLING_ARTIFACTS_PATH (baked models)
     PARSE_OCR_MIN_CHARS_PER_PAGE (50) PARSE_OCR_BATCH_PAGES (8) PARSE_THREADS (2)

PARSE_OCR: "auto" (default, 2026-09-28) converts a PDF without OCR first and converts it again with OCR only
when the text layer is thin (fewer than PARSE_OCR_MIN_CHARS_PER_PAGE characters per page, i.e. scanned);
images always use OCR. On Tenant C's SharePoint crawl, OCR on every page cost 78 s per PDF on average
(145 PDFs, 3.1 h). "1"/"always" and "0"/"never" keep the fixed behaviour. The OCR pipeline loads lazily.
"""

import gc
import logging
import os
import threading
import time
from contextlib import asynccontextmanager
from io import BytesIO

from fastapi import FastAPI, Header, Request
from fastapi.responses import JSONResponse

VERSION = "0.1.1"
log = logging.getLogger("parse")
logging.basicConfig(
    level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s"
)

MAX_BYTES = int(os.environ.get("PARSE_MAX_BYTES", str(25 * 1024 * 1024)))
MAX_PAGES = int(os.environ.get("PARSE_MAX_PAGES", "200"))
MAX_OUTPUT_CHARS = int(os.environ.get("PARSE_MAX_OUTPUT_CHARS", "2000000"))
TIMEOUT_S = float(os.environ.get("PARSE_TIMEOUT_S", "120"))
_OCR_RAW = os.environ.get("PARSE_OCR", "auto").strip().lower()
OCR_MODE = (
    "never"
    if _OCR_RAW in ("0", "false", "no", "never", "off")
    else ("always" if _OCR_RAW in ("1", "true", "yes", "always", "on") else "auto")
)
DO_OCR = OCR_MODE != "never"  # OCR is available (always, or as the auto fallback)
OCR_MIN_CHARS_PER_PAGE = int(os.environ.get("PARSE_OCR_MIN_CHARS_PER_PAGE", "50"))
DO_TABLES = os.environ.get("PARSE_TABLES", "1") not in ("0", "false", "no")
# OCR of a long scanned PDF in one Docling call keeps every page image in memory and OOM-killed the 4 GiB sidecar on
# Brightwire's and Tenant C's crawls (2026-09-27..10-01, up to 15 restarts per run; the file then fell back to the
# text extractor and was skipped as pdf_empty_text). The OCR pass runs page_range batches of this size and keeps only
# their text; TIMEOUT_S bounds the whole pass, so a long scan returns the pages done as status "partial". 0 = one pass.
OCR_BATCH_PAGES = int(os.environ.get("PARSE_OCR_BATCH_PAGES", "8"))
# Docling's default is 4 threads; the sidecar is limited to 2 CPUs (module-rag-api indexer.parse.resources), so more
# threads only contend. Measured 2026-10-01 on a 60-page scan: ~40 s per OCR page at the default.
THREADS = max(1, int(os.environ.get("PARSE_THREADS", "2")))
ARTIFACTS = os.environ.get("DOCLING_ARTIFACTS_PATH") or None

# Extension -> docling InputFormat name. Anything else is 415 unsupported.
FORMATS = {
    ".pdf": "PDF",
    ".docx": "DOCX",
    ".pptx": "PPTX",
    ".xlsx": "XLSX",
    ".html": "HTML",
    ".htm": "HTML",
    ".png": "IMAGE",
    ".jpg": "IMAGE",
    ".jpeg": "IMAGE",
    ".tif": "IMAGE",
    ".tiff": "IMAGE",
    ".bmp": "IMAGE",
    ".webp": "IMAGE",
}


class ParseError(Exception):
    def __init__(self, status: int, reason: str, detail: str = ""):
        super().__init__(detail or reason)
        self.status, self.reason, self.detail = status, reason, detail


def ext_of(name: str) -> str:
    return os.path.splitext(name or "")[1].lower()


def needs_ocr(
    markdown: str, page_count: int, min_chars_per_page: int = OCR_MIN_CHARS_PER_PAGE
) -> bool:
    """A PDF converted without OCR needs an OCR pass when its text layer is thin (scanned pages)."""
    chars = len("".join((markdown or "").split()))
    return chars < max(1, int(page_count or 1)) * max(1, min_chars_per_page)


class Converter:
    """Docling DocumentConverters built once (model load is the slow part); conversions are serial.

    Two pipelines: `plain` (no OCR) and `ocr`. In auto mode PDFs go through `plain` first and through `ocr` only
    when needs_ocr(); images always use `ocr`. The `ocr` pipeline is built on first use.
    """

    def __init__(self):
        self._plain = None
        self._ocr = None
        self._lock = threading.Lock()
        self.engine = "docling"
        self.ready = False

    def _build(self, ocr: bool):
        from docling.datamodel.base_models import InputFormat
        from docling.datamodel.pipeline_options import PdfPipelineOptions
        from docling.document_converter import (
            DocumentConverter,
            ImageFormatOption,
            PdfFormatOption,
        )

        pdf = PdfPipelineOptions(
            artifacts_path=ARTIFACTS,
            do_ocr=ocr,
            do_table_structure=DO_TABLES,
            document_timeout=TIMEOUT_S,
        )
        try:
            from docling.datamodel.accelerator_options import AcceleratorOptions
        except ImportError:  # older Docling layout
            from docling.datamodel.pipeline_options import AcceleratorOptions
        pdf.accelerator_options = AcceleratorOptions(num_threads=THREADS, device="cpu")
        conv = DocumentConverter(
            allowed_formats=[
                getattr(InputFormat, f) for f in sorted(set(FORMATS.values()))
            ],
            format_options={
                InputFormat.PDF: PdfFormatOption(pipeline_options=pdf),
                InputFormat.IMAGE: ImageFormatOption(pipeline_options=pdf),
            },
        )
        # Warm the PDF pipeline so the first real request does not pay for model initialisation.
        conv.initialize_pipeline(InputFormat.PDF)
        return conv

    def load(self):
        if OCR_MODE == "always":
            self._ocr = self._build(True)
        else:
            self._plain = self._build(False)
        self.ready = True

    def _pipeline(self, ocr: bool):
        if ocr:
            if self._ocr is None:
                self._ocr = self._build(True)
            return self._ocr
        return self._plain if self._plain is not None else self._pipeline(True)

    def _run(self, ocr: bool, name: str, data: bytes, page_range=None):
        from docling.datamodel.base_models import DocumentStream

        conv = self._pipeline(ocr)
        kw = {"page_range": page_range} if page_range else {}
        return conv.convert(
            DocumentStream(name=name, stream=BytesIO(data)),
            raises_on_error=False,
            max_num_pages=MAX_PAGES,
            max_file_size=MAX_BYTES,
            **kw,
        )

    @staticmethod
    def _part(res) -> dict:
        """Reduce one conversion result to its text so the Docling document (page images included) can be freed."""
        from docling.datamodel.base_models import ConversionStatus

        warnings = [str(e.error_message)[:200] for e in (res.errors or [])]
        doc = res.document
        if res.status == ConversionStatus.FAILURE or doc is None:
            return {"failed": True, "warnings": warnings}
        page_count = (
            doc.num_pages()
            if hasattr(doc, "num_pages")
            else len(getattr(doc, "pages", {}) or {})
        )
        pages = []
        for p in sorted((getattr(doc, "pages", {}) or {}).keys()):
            md = doc.export_to_markdown(page_no=p).strip()
            if md:
                pages.append({"page": int(p), "markdown": md})
        return {
            "failed": False,
            "markdown": doc.export_to_markdown().strip(),
            "pages": pages,
            "page_count": int(page_count or 0),
            "tables": len(getattr(doc, "tables", []) or []),
            "partial": res.status == ConversionStatus.PARTIAL_SUCCESS,
            "warnings": warnings,
        }

    def _ocr_parts(self, name: str, data: bytes, page_count: int, t0: float) -> list:
        """The OCR pass: one call, or page_range batches for a PDF longer than OCR_BATCH_PAGES."""
        if OCR_BATCH_PAGES <= 0 or not page_count or page_count <= OCR_BATCH_PAGES:
            return [self._part(self._run(True, name, data))]
        parts = []
        last = min(page_count, MAX_PAGES)
        for start in range(1, last + 1, OCR_BATCH_PAGES):
            if parts and time.monotonic() - t0 >= TIMEOUT_S:
                parts.append(
                    {
                        "failed": False,
                        "markdown": "",
                        "pages": [],
                        "page_count": 0,
                        "tables": 0,
                        "partial": True,
                        "warnings": [
                            f"OCR stopped after page {start - 1} of {page_count}: PARSE_TIMEOUT_S={TIMEOUT_S:g}s reached"
                        ],
                    }
                )
                break
            end = min(start + OCR_BATCH_PAGES - 1, last)
            parts.append(self._part(self._run(True, name, data, (start, end))))
            gc.collect()
        return parts

    def convert(self, name: str, data: bytes) -> dict:
        if not self.ready:
            raise ParseError(503, "loading", "converter is still loading its models")
        t0 = time.monotonic()
        is_image = FORMATS.get(ext_of(name)) == "IMAGE"
        use_ocr = OCR_MODE == "always" or (OCR_MODE == "auto" and is_image)
        with self._lock:
            if use_ocr:
                parts = (
                    [self._part(self._run(True, name, data))]
                    if is_image
                    else self._ocr_parts(name, data, pdf_page_count(data), t0)
                )
            elif (
                OCR_MODE == "auto"
                and (layer := pdf_text_layer(data)) is not None
                and needs_ocr(layer[0], layer[1])
            ):
                # The text layer is thin (a scan): skip the no-OCR layout pass, which cost 306 s on a 60-page scan only
                # to find no text, and go straight to OCR.
                parts = self._ocr_parts(name, data, layer[1], t0)
                use_ocr = True
            else:
                first = self._part(self._run(False, name, data))
                parts = [first]
                if (
                    OCR_MODE == "auto"
                    and not first["failed"]
                    and needs_ocr(first["markdown"], first["page_count"])
                ):
                    pc = first["page_count"]
                    del first, parts
                    gc.collect()
                    parts = self._ocr_parts(name, data, pc, t0)
                    use_ocr = True
        elapsed = (time.monotonic() - t0) * 1000
        warnings = [w for p in parts for w in p["warnings"]]
        good = [p for p in parts if not p["failed"]]
        if not good:
            joined = " ".join(warnings).lower()
            if "timeout" in joined or elapsed / 1000 >= TIMEOUT_S:
                raise ParseError(504, "timeout", "; ".join(warnings)[:300])
            if "page" in joined and ("limit" in joined or "max" in joined):
                raise ParseError(422, "over_pages", "; ".join(warnings)[:300])
            raise ParseError(
                500,
                "convert_failed",
                "; ".join(warnings)[:300] or "docling reported failure",
            )
        pages = [pg for p in good for pg in p["pages"]]
        page_count = (
            sum(p["page_count"] for p in good)
            if len(parts) > 1
            else good[0]["page_count"]
        )
        if page_count <= 1:
            pages = []
        markdown = "\n\n".join(p["markdown"] for p in good if p["markdown"]).strip()
        if not markdown:
            raise ParseError(
                422,
                "empty",
                "no text found (after OCR)"
                if use_ocr
                else "no text layer and OCR is off",
            )
        partial = any(p["partial"] for p in good) or len(good) < len(parts)
        return {
            "markdown": markdown,
            "pages": pages,
            "page_count": int(page_count or 0),
            "tables": sum(p["tables"] for p in good),
            "status": "partial" if partial else "ok",
            "method": "layout+ocr" if use_ocr else "layout",
            "warnings": warnings,
            "elapsed_ms": round(elapsed, 1),
        }


def pdf_text_layer(data: bytes):
    """(text, page_count) of a PDF's embedded text layer via pypdfium2, in milliseconds; None when unreadable."""
    try:
        import pypdfium2 as pdfium

        doc = pdfium.PdfDocument(data)
        try:
            chunks = []
            for i in range(len(doc)):
                page = doc[i]
                tp = page.get_textpage()
                try:
                    chunks.append(tp.get_text_range() or "")
                finally:
                    tp.close()
                    page.close()
            return "\n".join(chunks), len(doc)
        finally:
            doc.close()
    except Exception:  # noqa: BLE001 - fall back to the Docling layout pass, which reports its own errors
        return None


def pdf_page_count(data: bytes):
    """Page count without converting (pypdfium2 ships with Docling); None when the bytes are not a readable PDF."""
    try:
        import pypdfium2 as pdfium

        doc = pdfium.PdfDocument(data)
        try:
            return len(doc)
        finally:
            doc.close()
    except Exception:  # noqa: BLE001 - an unreadable PDF falls back to one OCR call, which reports its own error
        return None


converter = Converter()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if os.environ.get("PARSE_SKIP_LOAD") != "1":  # unit tests inject a fake converter
        t0 = time.monotonic()
        converter.load()
        log.info(
            '{"type": "parse.start", "version": "%s", "load_s": %.1f, "ocr": "%s", "tables": %s}',
            VERSION,
            time.monotonic() - t0,
            OCR_MODE,
            str(DO_TABLES).lower(),
        )
    yield


app = FastAPI(title="parse", version=VERSION, lifespan=lifespan)


@app.get("/healthz")
def healthz():
    return {
        "ok": converter.ready,
        "version": VERSION,
        "converter": "ready" if converter.ready else "loading",
        "engine": converter.engine,
    }


class BodyTooLarge(Exception):
    def __init__(self, size: int):
        super().__init__(size)
        self.size = size


async def read_body_capped(request: Request, max_bytes: int) -> bytes:
    """Read the request body, stopping once it would pass `max_bytes`.

    A Content-Length above the cap is refused before the body is read.
    """
    raw_len = request.headers.get("content-length")
    if raw_len is not None:
        try:
            declared = int(raw_len)
        except ValueError:
            declared = None
        else:
            if declared > max_bytes:
                raise BodyTooLarge(declared)
    buf = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(buf) + len(chunk) > max_bytes:
            raise BodyTooLarge(len(buf) + len(chunk))
        buf.extend(chunk)
    return bytes(buf)


@app.post("/convert")
async def convert(request: Request, x_file_name: str | None = Header(default=None)):
    name = (x_file_name or "").strip()
    if not name:
        return JSONResponse(
            {"reason": "bad_request", "detail": "X-File-Name header required"},
            status_code=400,
        )
    if ext_of(name) not in FORMATS:
        return JSONResponse(
            {
                "reason": "unsupported",
                "detail": f"extension {ext_of(name) or '(none)'} not supported",
            },
            status_code=415,
        )
    try:
        data = await read_body_capped(request, MAX_BYTES)
    except BodyTooLarge as exc:
        return JSONResponse(
            {
                "reason": "over_size",
                "detail": f"{exc.size} bytes > PARSE_MAX_BYTES={MAX_BYTES}",
            },
            status_code=413,
        )
    if not data:
        return JSONResponse(
            {"reason": "empty", "detail": "empty body"}, status_code=422
        )
    try:
        out = converter.convert(os.path.basename(name), data)
    except ParseError as e:
        log.info(
            '{"type": "parse.skip", "reason": "%s", "ext": "%s", "bytes": %d}',
            e.reason,
            ext_of(name),
            len(data),
        )
        return JSONResponse(
            {"reason": e.reason, "detail": e.detail[:300]}, status_code=e.status
        )
    except Exception as e:  # noqa: BLE001 - a converter crash is one skipped document, not a dead sidecar
        log.exception("convert failed")
        return JSONResponse(
            {
                "reason": "convert_failed",
                "detail": f"{type(e).__name__}: {str(e)[:200]}",
            },
            status_code=500,
        )
    if len(out.get("markdown", "")) > MAX_OUTPUT_CHARS:
        return JSONResponse(
            {
                "reason": "extracted_over_size",
                "detail": "extracted text exceeds PARSE_MAX_OUTPUT_CHARS",
            },
            status_code=422,
        )
    log.info(
        '{"type": "parse.ok", "ext": "%s", "bytes": %d, "pages": %d, "tables": %d, "ms": %.0f}',
        ext_of(name),
        len(data),
        out["page_count"],
        out["tables"],
        out["elapsed_ms"],
    )
    return out
