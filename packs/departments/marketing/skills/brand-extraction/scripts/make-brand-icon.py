#!/usr/bin/env python3
"""make-brand-icon.py — square chrome/favicon mark from a customer logo or favicon.

Pulse sidebar chrome is a ~40×40 rounded tile. Wide wordmarks crush illegibly.
This tool:
  1) Prefers already-square inputs (favicon / apple-touch / brand-icon candidates)
  2) Else crops the non-transparent content of a logo to a padded square
  3) Composites onto a solid brand primary (default #331956 Brightwire purple)
  4) Writes brand-icon.png (192×192) + brand-icon.svg (PNG data-URI wrapper)

Usage:
  make-brand-icon.py --in logo.png --out-dir ./brand [--bg '#331956'] [--size 192]
  make-brand-icon.py --in favicon.ico --out-dir ./brand --bg '#00ADEE'

Exit 0 on success; non-zero if input unreadable. Never throws mid-pipeline —
callers may fall back to product default mark.
"""

from __future__ import annotations

import argparse
import base64
import io
import sys
from pathlib import Path

try:
    from PIL import Image, ImageOps
except ImportError as e:  # pragma: no cover
    print(f"make-brand-icon: Pillow required: {e}", file=sys.stderr)
    sys.exit(2)


def parse_hex(s: str) -> tuple[int, int, int]:
    s = s.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        raise ValueError(f"bad hex color: {s}")
    return int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)


def content_bbox(
    im: Image.Image, alpha_min: int = 12
) -> tuple[int, int, int, int] | None:
    """Bounding box of non-near-transparent, non-near-white content."""
    rgba = im.convert("RGBA")
    px = rgba.load()
    w, h = rgba.size
    xs: list[int] = []
    ys: list[int] = []
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a < alpha_min:
                continue
            # skip near-white paper
            if r > 245 and g > 245 and b > 245:
                continue
            xs.append(x)
            ys.append(y)
    if not xs:
        return None
    return min(xs), min(ys), max(xs) + 1, max(ys) + 1


def load_best_frame(path: Path) -> Image.Image:
    im = Image.open(path)
    # ICO/multi-frame: pick largest
    try:
        n = getattr(im, "n_frames", 1) or 1
    except Exception:
        n = 1
    if n > 1:
        best = None
        best_area = -1
        for i in range(n):
            im.seek(i)
            frame = im.convert("RGBA")
            area = frame.size[0] * frame.size[1]
            if area > best_area:
                best = frame.copy()
                best_area = area
        assert best is not None
        return best
    return im.convert("RGBA")


def make_square(
    src: Image.Image,
    size: int,
    bg: tuple[int, int, int],
    pad_ratio: float = 0.14,
) -> Image.Image:
    """Crop content → fit into size×size with padding on solid bg."""
    im = src.convert("RGBA")
    w, h = im.size
    # Prefer already-square-ish assets (favicon/apple-touch)
    aspect = w / max(h, 1)
    bbox = content_bbox(im)
    if bbox and (aspect < 0.85 or aspect > 1.18 or min(w, h) < size):
        im = im.crop(bbox)
        w, h = im.size
        aspect = w / max(h, 1)

    # If still a wide wordmark (aspect > 1.6), try left/mark-biased crop of content
    if aspect > 1.6 and bbox is not None:
        # take a square from the left of the content (common: mark + wordmark)
        cw, ch = im.size
        side = ch
        im = im.crop((0, 0, min(side, cw), ch))
        w, h = im.size

    # Fit into inner box
    pad = int(round(size * pad_ratio))
    inner = max(size - 2 * pad, 8)
    fitted = ImageOps.contain(im, (inner, inner), method=Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (size, size), (*bg, 255))
    ox = (size - fitted.size[0]) // 2
    oy = (size - fitted.size[1]) // 2
    canvas.alpha_composite(fitted, (ox, oy))
    return canvas.convert("RGB")


def write_svg_wrapper(png_bytes: bytes, out_svg: Path, size: int) -> None:
    b64 = base64.b64encode(png_bytes).decode("ascii")
    svg = f"""<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="{size}" height="{size}" viewBox="0 0 {size} {size}" role="img" aria-label="Brand mark">
  <title>Brand mark</title>
  <image width="{size}" height="{size}" href="data:image/png;base64,{b64}" xlink:href="data:image/png;base64,{b64}"/>
</svg>
"""
    out_svg.write_text(svg, encoding="utf-8")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--in", dest="inp", required=True, help="Source logo/favicon path")
    ap.add_argument(
        "--out-dir", required=True, help="Directory for brand-icon.png/.svg"
    )
    ap.add_argument("--bg", default="#331956", help="Background hex (brand primary)")
    ap.add_argument("--size", type=int, default=192, help="Output square size")
    ap.add_argument(
        "--name", default="brand-icon", help="Basename (default brand-icon)"
    )
    args = ap.parse_args()

    src_path = Path(args.inp)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    if not src_path.is_file():
        print(f"make-brand-icon: missing input {src_path}", file=sys.stderr)
        return 1

    try:
        bg = parse_hex(args.bg)
    except ValueError as e:
        print(f"make-brand-icon: {e}", file=sys.stderr)
        return 2

    try:
        src = load_best_frame(src_path)
        square = make_square(src, args.size, bg)
    except Exception as e:
        print(f"make-brand-icon: failed to process {src_path}: {e}", file=sys.stderr)
        return 1

    png_path = out_dir / f"{args.name}.png"
    svg_path = out_dir / f"{args.name}.svg"
    buf = io.BytesIO()
    square.save(buf, format="PNG", optimize=True)
    png_bytes = buf.getvalue()
    png_path.write_bytes(png_bytes)
    write_svg_wrapper(png_bytes, svg_path, args.size)
    print(
        f"make-brand-icon: wrote {png_path} ({len(png_bytes)} B) + {svg_path} "
        f"from {src_path.name} bg=#{args.bg.lstrip('#')} size={args.size}"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
