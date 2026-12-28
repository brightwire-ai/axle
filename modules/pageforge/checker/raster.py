"""Raster layer for the C06 checker: 144-ppi page PNGs and the plate.

THE PLATE, exactly: the background-plate render is the SAME .typ source
with one line injected at the very top:

    #show regex("[^\n]+"): it => hide(it)

`hide` lays text out identically but paints nothing, so every Typst
glyph disappears while every non-text paint (fills, rules, embedded
SVG images — including any text INSIDE an SVG, which is image ink, not
PDF text) stays byte-identical. Verified on Typst 0.15.1: a probe page
had 0 ink pixels left in its text zone while the non-text zone matched
the normal render pixel-for-pixel, and the hidden text contributed no
pdftotext output. The injected file is written NEXT TO the original
(same dir) so relative image() paths keep resolving, compiled with the
same --font-path, then deleted.

Therefore: full-render pixel != plate pixel  <=>  PDF text-layer glyph
ink. That difference mask is what confirms bounding-box collision
suspicions and locates per-word ink extents; the plate alone is the
background for contrast-raster sampling (PRD 6.1/6.2).

PNG reading is stdlib-only (zlib + struct): pdftoppm -png emits 8-bit
non-interlaced images, RGB (color type 2) or grayscale (color type 0)
for ink-free pages; both are normalized to flat RGB bytes here.
"""

from __future__ import annotations

import os
import pathlib
import struct
import subprocess
import zlib

PPI = 144
PX_PER_PT = PPI / 72.0  # 2.0

HIDE_RULE = '#show regex("[^\\n]+"): it => hide(it)'


class RasterError(RuntimeError):
    pass


def _run(cmd):
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RasterError(f"{cmd[0]} failed: {proc.stderr.strip()[:300]}")
    return proc


def read_png(path):
    """Decode a PNG to (width, height, flat RGB bytes). Stdlib only.

    Supports what pdftoppm -png produces: 8-bit, non-interlaced,
    color type 2 (RGB) or 0 (grayscale).
    """
    data = pathlib.Path(path).read_bytes()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise RasterError(f"{path}: not a PNG")
    pos = 8
    idat = b""
    width = height = None
    color_type = None
    while pos < len(data):
        length, typ = struct.unpack(">I4s", data[pos : pos + 8])
        pos += 8
        chunk = data[pos : pos + length]
        pos += length + 4  # skip CRC
        if typ == b"IHDR":
            width, height, depth, color_type, _comp, _filt, interlace = struct.unpack(
                ">IIBBBBB", chunk
            )
            if depth != 8 or color_type not in (0, 2) or interlace != 0:
                raise RasterError(
                    f"{path}: unsupported PNG (depth {depth}, color {color_type}, "
                    f"interlace {interlace}); expected pdftoppm 8-bit RGB/gray"
                )
        elif typ == b"IDAT":
            idat += chunk
        elif typ == b"IEND":
            break
    raw = zlib.decompress(idat)
    bpp = 3 if color_type == 2 else 1
    stride = width * bpp
    out = bytearray(height * stride)
    prev = bytearray(stride)
    pos = 0
    for y in range(height):
        filt = raw[pos]
        pos += 1
        line = bytearray(raw[pos : pos + stride])
        pos += stride
        if filt == 1:  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif filt == 2:  # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif filt == 3:  # Average
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + (left + prev[i]) // 2) & 0xFF
        elif filt == 4:  # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                b = prev[i]
                c = prev[i - bpp] if i >= bpp else 0
                p = a + b - c
                pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                pred = a if (pa <= pb and pa <= pc) else (b if pb <= pc else c)
                line[i] = (line[i] + pred) & 0xFF
        elif filt != 0:
            raise RasterError(f"{path}: unknown PNG filter {filt}")
        out[y * stride : (y + 1) * stride] = line
        prev = line
    if color_type == 0:  # expand grayscale to RGB
        rgb = bytearray(width * height * 3)
        for i, v in enumerate(out):
            rgb[3 * i] = rgb[3 * i + 1] = rgb[3 * i + 2] = v
        out = rgb
    return width, height, bytes(out)


def rasterize(pdf_path, outdir, prefix):
    """pdftoppm -png -r 144; returns {page number: png path}."""
    outdir = pathlib.Path(outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    stem = outdir / prefix
    _run(["pdftoppm", "-png", "-r", str(PPI), str(pdf_path), str(stem)])
    pages = {}
    for path in sorted(outdir.glob(f"{prefix}-*.png")):
        try:
            number = int(path.stem.rsplit("-", 1)[1])
        except ValueError:
            continue
        pages[number] = path
    if not pages:
        raise RasterError(f"pdftoppm produced no pages for {pdf_path}")
    return pages


def make_plate_pdf(typ_path, pdf_out, font_path=None):
    """Compile the glyph-hidden plate PDF for a .typ artifact (see module doc)."""
    typ_path = pathlib.Path(typ_path)
    source = typ_path.read_text(encoding="utf-8")
    tmp = typ_path.with_name(f"{typ_path.stem}.plate-{os.getpid()}.typ")
    tmp.write_text(HIDE_RULE + "\n" + source, encoding="utf-8")
    try:
        cmd = ["typst", "compile"]
        if font_path:
            cmd += ["--font-path", str(font_path)]
        _run(cmd + [str(tmp), str(pdf_out)])
    finally:
        tmp.unlink(missing_ok=True)
    return pathlib.Path(pdf_out)


class PageRaster:
    """Full render + plate for one page, with ink/mask helpers (pt in, pt out)."""

    def __init__(self, full_png, plate_png):
        self.w, self.h, self.full = read_png(full_png)
        pw, ph, self.plate = read_png(plate_png)
        if (pw, ph) != (self.w, self.h):
            raise RasterError(
                f"plate raster {pw}x{ph} does not match full render {self.w}x{self.h}"
            )

    def _px_rect(self, rect_pt, pad_px=0):
        x0 = max(0, int(rect_pt[0] * PX_PER_PT) - pad_px)
        y0 = max(0, int(rect_pt[1] * PX_PER_PT) - pad_px)
        x1 = min(self.w, int(rect_pt[2] * PX_PER_PT + 1) + pad_px)
        y1 = min(self.h, int(rect_pt[3] * PX_PER_PT + 1) + pad_px)
        return x0, y0, x1, y1

    def glyph_ink_box_pt(self, rect_pt, pad_px=1):
        """Bounding box (pt) of PDF-text glyph ink (full != plate) inside rect.

        Returns None when the rect contains no glyph ink (e.g. SVG text,
        which paints identically in both renders).
        """
        x0, y0, x1, y1 = self._px_rect(rect_pt, pad_px)
        mnx = mny = None
        mxx = mxy = -1
        for y in range(y0, y1):
            base = y * self.w * 3
            row_full = self.full[base + 3 * x0 : base + 3 * x1]
            row_plate = self.plate[base + 3 * x0 : base + 3 * x1]
            if row_full == row_plate:
                continue
            for i in range(0, len(row_full), 3):
                if row_full[i : i + 3] != row_plate[i : i + 3]:
                    x = x0 + i // 3
                    if mnx is None or x < mnx:
                        mnx = x
                    if x > mxx:
                        mxx = x
                    if mny is None:
                        mny = y
                    mxy = y
        if mnx is None:
            return None
        return (
            mnx / PX_PER_PT,
            mny / PX_PER_PT,
            (mxx + 1) / PX_PER_PT,
            (mxy + 1) / PX_PER_PT,
        )

    def glyph_pixels(self, rect_pt, pad_px=0):
        """Yield (x, y, full RGB, plate RGB) for glyph-ink pixels in rect."""
        x0, y0, x1, y1 = self._px_rect(rect_pt, pad_px)
        for y in range(y0, y1):
            base = y * self.w * 3
            for x in range(x0, x1):
                i = base + 3 * x
                f = self.full[i : i + 3]
                p = self.plate[i : i + 3]
                if f != p:
                    yield x, y, (f[0], f[1], f[2]), (p[0], p[1], p[2])

    def plate_pixels(self, rect_pt, pad_px=0):
        """Yield plate RGB tuples inside rect (background sampling)."""
        x0, y0, x1, y1 = self._px_rect(rect_pt, pad_px)
        for y in range(y0, y1):
            base = y * self.w * 3
            for x in range(x0, x1):
                i = base + 3 * x
                yield (self.plate[i], self.plate[i + 1], self.plate[i + 2])

    def plate_ink_count(self, rect_pt, background=(255, 255, 255), pad_px=0):
        """Count plate pixels differing from the background inside rect."""
        x0, y0, x1, y1 = self._px_rect(rect_pt, pad_px)
        bg = bytes(background)
        n = 0
        for y in range(y0, y1):
            base = y * self.w * 3
            for x in range(x0, x1):
                if self.plate[base + 3 * x : base + 3 * x + 3] != bg:
                    n += 1
        return n

    def non_background_outside(
        self, allowed_rects_pt, background=(255, 255, 255), tol_px=1
    ):
        """Full-render pixels that are non-background AND outside every
        allowed rect (each expanded by tol_px). Returns (count, samples_pt).
        """
        bg = bytes(background)
        white_row = bg * self.w
        intervals = {}  # y -> list of (x0, x1) allowed, merged
        rect_px = []
        for rect in allowed_rects_pt:
            rect_px.append(self._px_rect(rect, pad_px=tol_px))

        def allowed_spans(y):
            spans = sorted(
                (rx0, rx1) for rx0, ry0, rx1, ry1 in rect_px if ry0 <= y < ry1
            )
            merged = []
            for s in spans:
                if merged and s[0] <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(merged[-1][1], s[1]))
                else:
                    merged.append((s[0], s[1]))
            return merged

        count = 0
        samples = []
        for y in range(self.h):
            row = self.full[y * self.w * 3 : (y + 1) * self.w * 3]
            if row == white_row:
                continue
            if y not in intervals:
                intervals[y] = allowed_spans(y)
            spans = intervals[y]
            for x in range(self.w):
                if row[3 * x : 3 * x + 3] == bg:
                    continue
                ok = any(s0 <= x < s1 for s0, s1 in spans)
                if not ok:
                    count += 1
                    if len(samples) < 5:
                        samples.append(
                            (round(x / PX_PER_PT, 1), round(y / PX_PER_PT, 1))
                        )
        return count, samples
