#!/usr/bin/env python3
"""
Stdlib-only PowerPoint .pptx writer.

Usage:
    python3 write_pptx.py <OUT.pptx> <CONTENT_FILE> \
        [--brand BRAND.md] [--brand-json brand.json] [--style-config style.json] \
        [--logo logo.png] [--title "..."]

Content mini-language:
    # Deck Title
    ## Deck Subtitle

    ---
    # Slide Title
    - Bullet one
    - Bullet **two**
    1. Numbered

    ---
    # Image slide
    !image /path/to.png

    ---
    # Table
    | A | B |
    |---|---|
    | 1 | 2 |

Slide separator: a line that is exactly `---`.
First slide can be a title slide if it starts with # without a prior ---.

Images: embed under ppt/media/ with relationships on the **slide part**
(ppt/slides/_rels/slideN.xml.rels) and r:embed on a:blip. Same lesson as
word-docs header logos — package-level-only rels break PowerPoint Online.

ZERO third-party imports — pure stdlib zipfile + XML string templates.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import struct
import sys
import zipfile

# ---------------------------------------------------------------------------
# Constants / defaults
# ---------------------------------------------------------------------------

EMU_PER_INCH = 914400
# Widescreen 16:9
SLIDE_W = int(13.333333 * EMU_PER_INCH)  # 12192000
SLIDE_H = int(7.5 * EMU_PER_INCH)  # 6858000

DEFAULT_FONT_FAMILY = "Calibri"

DEFAULT_STYLES = {
    "TITLE": {
        "size": 40,
        "bold": True,
        "italic": False,
        "r": 0.10,
        "g": 0.10,
        "b": 0.18,
    },
    "SUBTITLE": {
        "size": 20,
        "bold": False,
        "italic": False,
        "r": 0.29,
        "g": 0.29,
        "b": 0.42,
    },
    "SLIDE_TITLE": {
        "size": 28,
        "bold": True,
        "italic": False,
        "r": 0.10,
        "g": 0.10,
        "b": 0.18,
    },
    "BODY": {
        "size": 18,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
    },
    "BULLET": {
        "size": 18,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
    },
    "NUMBERED": {
        "size": 18,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
    },
    "CAPTION": {
        "size": 12,
        "bold": False,
        "italic": True,
        "r": 0.45,
        "g": 0.45,
        "b": 0.45,
    },
    "TABLE": {
        "size": 14,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
    },
    "TABLE_HEADER": {
        "size": 14,
        "bold": True,
        "italic": False,
        "r": 1.0,
        "g": 1.0,
        "b": 1.0,
    },
}

NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
NS_PR = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_CP = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
NS_DC = "http://purl.org/dc/elements/1.1/"
NS_DCTERMS = "http://purl.org/dc/terms/"
NS_XSI = "http://www.w3.org/2001/XMLSchema-instance"
NS_EP = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
NS_VT = "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"


# ---------------------------------------------------------------------------
# Color / style helpers
# ---------------------------------------------------------------------------


def hex_to_rgb(hex_color):
    hex_color = hex_color.lstrip("#")
    if len(hex_color) == 3:
        hex_color = "".join(c * 2 for c in hex_color)
    return {
        "r": int(hex_color[0:2], 16) / 255.0,
        "g": int(hex_color[2:4], 16) / 255.0,
        "b": int(hex_color[4:6], 16) / 255.0,
    }


def hex_to_ooxml(hex_color):
    h = hex_color.lstrip("#").upper()
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    return h


def _strip_backticks(s):
    s = s.strip()
    if s.startswith("`") and s.endswith("`"):
        s = s[1:-1]
    return s


def xml_escape(text):
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


def _float_rgb_to_hex(r, g, b):
    return (
        f"{int(round(r * 255)):02X}{int(round(g * 255)):02X}{int(round(b * 255)):02X}"
    )


# ---------------------------------------------------------------------------
# Brand parsing (same patterns as word-docs)
# ---------------------------------------------------------------------------


def parse_brand_md(path):
    """Parse BRAND.md -> {colors, fonts, logo}."""
    with open(path, encoding="utf-8") as f:
        text = f.read()

    colors = {}
    fonts = {}
    logo = None

    colors_section = re.search(r"## Colors\s*\n(.*?)(?=\n## |\Z)", text, re.DOTALL)
    if colors_section:
        for line in colors_section.group(1).split("\n"):
            line = line.strip()
            m = re.match(
                r"\|\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*\|\s*(`?#[0-9a-fA-F]{3,8}`?)\s*\|",
                line,
            )
            if m:
                colors[m.group(1).strip()] = _strip_backticks(m.group(2).strip())

    fonts_section = re.search(r"## Fonts\s*\n(.*?)(?=\n## |\Z)", text, re.DOTALL)
    if fonts_section:
        for line in fonts_section.group(1).split("\n"):
            line = line.strip()
            m = re.match(r"-\s*\*\*([Hh]eading|[Bb]ody|[Mm]ono):\*\*\s*(.+)", line)
            if m:
                key = m.group(1).strip().lower()
                rest = m.group(2).strip()
                font_name = re.split(r"\s+[—\-]\s*stack:", rest, maxsplit=1)[0].strip()
                if not font_name or font_name == rest.strip():
                    q = re.search(r"'([^']+)'", rest)
                    if q:
                        font_name = q.group(1)
                if font_name:
                    fonts[key] = font_name

    logo_section = re.search(r"## Logo\s*\n(.*?)(?=\n## |\Z)", text, re.DOTALL)
    if logo_section:
        section_text = logo_section.group(1)
        if re.search(r"no\s+logo\s+detected", section_text, re.IGNORECASE):
            logo = None
        else:
            file_match = re.search(r"-\s*File:\s*`([^`]+)`", section_text)
            kind_match = re.search(r"-\s*Kind:\s*(.+)", section_text)
            if file_match:
                file_val = file_match.group(1).strip()
                file_val = re.split(r"\s+\(|\s+/\s*-", file_val, maxsplit=1)[0].strip()
                file_val = re.split(r"\s+\(in\s", file_val, maxsplit=1)[0].strip()
                logo = {
                    "file": file_val,
                    "kind": kind_match.group(1).strip() if kind_match else "image",
                }

    return {"colors": colors, "fonts": fonts, "logo": logo}


def parse_brand_json(path):
    with open(path, encoding="utf-8") as f:
        data = json.load(f)

    colors = {}
    if isinstance(data.get("colors"), dict):
        for k, v in data["colors"].items():
            if isinstance(v, str) and v.startswith("#"):
                colors[k] = v

    fonts = {}
    if isinstance(data.get("fonts"), dict):
        for k in ("heading", "body", "mono"):
            if k in data["fonts"]:
                fonts[k] = data["fonts"][k]

    logo = None
    raw_logo = data.get("logo")
    if isinstance(raw_logo, dict) and raw_logo.get("file"):
        logo = {"file": raw_logo["file"], "kind": raw_logo.get("kind", "image")}

    return {"colors": colors, "fonts": fonts, "logo": logo}


def _brand_color(brand, token, fallback_token=None):
    colors = brand.get("colors", {})
    val = colors.get(token)
    if val:
        return val
    if fallback_token:
        return colors.get(fallback_token)
    return None


def derive_style_config(brand):
    """Map brand -> (styles, font_family, primary_hex, secondary_hex).

    Title/slide titles -> primary. Body/bullets -> secondary.
    """
    styles = {}
    primary = _brand_color(brand, "primary", "secondary") or "#1A1A2E"
    primary_dark = _brand_color(brand, "primary-dark", "primary") or primary
    secondary = _brand_color(brand, "secondary") or "#333333"
    muted = _brand_color(brand, "muted") or "#737373"

    color_map = {
        "TITLE": (primary, "TITLE"),
        "SLIDE_TITLE": (primary, "SLIDE_TITLE"),
        "SUBTITLE": (primary_dark, "SUBTITLE"),
        "BODY": (secondary, "BODY"),
        "BULLET": (secondary, "BULLET"),
        "NUMBERED": (secondary, "NUMBERED"),
        "CAPTION": (muted, "CAPTION"),
        "TABLE": (secondary, "TABLE"),
        "TABLE_HEADER": ("#FFFFFF", "TABLE_HEADER"),
    }

    for style_key, (hex_color, default_key) in color_map.items():
        default = DEFAULT_STYLES[default_key]
        entry = dict(default)
        rgb = hex_to_rgb(hex_color)
        entry["r"] = rgb["r"]
        entry["g"] = rgb["g"]
        entry["b"] = rgb["b"]
        entry["hex"] = hex_to_ooxml(hex_color)
        styles[style_key] = entry

    fonts = brand.get("fonts", {})
    font_family = fonts.get("body") or DEFAULT_FONT_FAMILY
    for key, style in styles.items():
        style["font_family"] = (
            fonts.get(
                "heading"
                if key
                in (
                    "TITLE",
                    "SUBTITLE",
                    "HEADING_1",
                    "HEADING_2",
                    "HEADING_3",
                    "SLIDE_TITLE",
                )
                else "body"
            )
            or font_family
        )
    return styles, font_family, hex_to_ooxml(primary), hex_to_ooxml(secondary)


def _apply_config_data(config_data):
    font_family = config_data.get("fontFamily", DEFAULT_FONT_FAMILY)
    styles = {}
    cfg_styles = config_data.get("styles", {})

    for key, default in DEFAULT_STYLES.items():
        entry = dict(default)
        if key in cfg_styles:
            src = cfg_styles[key]
            entry["size"] = src.get("size", default["size"])
            entry["bold"] = src.get("bold", default["bold"])
            entry["italic"] = src.get("italic", default.get("italic", False))
            color = src.get("color")
            if isinstance(color, str):
                rgb = hex_to_rgb(color)
                entry["r"] = rgb["r"]
                entry["g"] = rgb["g"]
                entry["b"] = rgb["b"]
                entry["hex"] = hex_to_ooxml(color)
            else:
                entry["hex"] = _float_rgb_to_hex(
                    default["r"], default["g"], default["b"]
                )
        else:
            entry["hex"] = _float_rgb_to_hex(default["r"], default["g"], default["b"])
        styles[key] = entry

    primary_hex = styles.get("TITLE", styles.get("SLIDE_TITLE", {})).get(
        "hex", "1A1A2E"
    )
    secondary_hex = styles.get("BODY", {}).get("hex", "333333")
    return styles, font_family, primary_hex, secondary_hex


def load_style_config(config_path=None, brand_md_path=None, brand_json_path=None):
    """Load styles with precedence:
    1. --style-config  2. --brand  3. --brand-json  4. local references  5. defaults
    """
    script_dir = os.path.dirname(os.path.abspath(__file__))
    skill_dir = os.path.dirname(script_dir)

    if config_path:
        if os.path.isfile(config_path):
            with open(config_path, encoding="utf-8") as f:
                return _apply_config_data(json.load(f))
        print(f"Style config not found: {config_path}", file=sys.stderr)
        sys.exit(1)

    if brand_md_path:
        if not os.path.isfile(brand_md_path):
            print(f"Brand file not found: {brand_md_path}", file=sys.stderr)
            sys.exit(1)
        return derive_style_config(parse_brand_md(brand_md_path))

    if brand_json_path:
        if not os.path.isfile(brand_json_path):
            print(f"Brand JSON file not found: {brand_json_path}", file=sys.stderr)
            sys.exit(1)
        return derive_style_config(parse_brand_json(brand_json_path))

    local_path = os.path.join(skill_dir, "references", "style-config.json")
    if os.path.isfile(local_path):
        with open(local_path, encoding="utf-8") as f:
            return _apply_config_data(json.load(f))

    return _apply_config_data({})


# ---------------------------------------------------------------------------
# Content parsing
# ---------------------------------------------------------------------------


def find_inline_bold(text):
    """Find **bold** spans. Returns (stripped_text, [(start, end), ...])."""
    bold_ranges = []
    result = ""
    i = 0
    while i < len(text):
        if text[i : i + 2] == "**":
            end = text.find("**", i + 2)
            if end != -1:
                bold_start = len(result)
                bold_text = text[i + 2 : end]
                result += bold_text
                bold_ranges.append((bold_start, bold_start + len(bold_text)))
                i = end + 2
                continue
        result += text[i]
        i += 1
    return result, bold_ranges


def _is_table_row(line):
    return bool(re.match(r"^\s*\|.*\|\s*$", line))


def _is_table_separator(line):
    stripped = line.strip()
    if not stripped.startswith("|") or not stripped.endswith("|"):
        return False
    inner = stripped[1:-1].strip()
    return bool(re.match(r"^[\-:| ]+$", inner)) and "-" in inner


def _parse_table_row(line):
    return [c.strip() for c in line.strip().strip("|").split("|")]


def parse_line(line):
    """Parse a single content line -> (kind, text_or_payload)."""
    if line == "":
        return ("BLANK", "")
    if line.startswith("!image "):
        return ("IMAGE", line[len("!image ") :].strip().strip('"').strip("'"))
    md_img = re.match(r"^!\[[^\]]*\]\(([^)]+)\)\s*$", line)
    if md_img:
        return ("IMAGE", md_img.group(1).strip().strip('"').strip("'"))
    if line.startswith("# "):
        return ("TITLE", line[2:].strip())
    if line.startswith("## "):
        return ("SUBTITLE", line[3:].strip())
    if line.startswith("### "):
        return ("HEADING", line[4:].strip())
    if line.startswith("> "):
        return ("CAPTION", line[2:].strip())
    if line.startswith("- "):
        return ("BULLET", line[2:].strip())
    if re.match(r"^\d+\.\s", line):
        return ("NUMBERED", re.sub(r"^\d+\.\s", "", line).strip())
    if line.startswith("**") and line.endswith("**") and len(line) > 4:
        return ("BODY", line[2:-2])
    return ("BODY", line)


def parse_slides(content_text):
    """Split content on exact `---` lines into slide blocks."""
    lines = content_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    blocks = []
    current = []
    for line in lines:
        if line.strip() == "---":
            blocks.append(current)
            current = []
        else:
            current.append(line)
    blocks.append(current)

    while blocks and all(not ln.strip() for ln in blocks[0]):
        blocks.pop(0)
    while blocks and all(not ln.strip() for ln in blocks[-1]):
        blocks.pop()

    if not blocks:
        blocks = [[]]

    slides = []
    for bi, block_lines in enumerate(blocks):
        slide = {
            "title": None,
            "subtitle": None,
            "is_title_slide": False,
            "items": [],
        }
        i = 0
        while i < len(block_lines) and not block_lines[i].strip():
            i += 1

        if i < len(block_lines):
            kind, text = parse_line(block_lines[i].rstrip("\n"))
            if kind == "TITLE":
                slide["title"] = text
                i += 1

        while i < len(block_lines) and not block_lines[i].strip():
            i += 1
        if i < len(block_lines):
            kind, text = parse_line(block_lines[i].rstrip("\n"))
            if kind == "SUBTITLE":
                slide["subtitle"] = text
                i += 1

        while i < len(block_lines):
            raw = block_lines[i]
            if not raw.strip():
                i += 1
                continue
            if _is_table_row(raw):
                rows = []
                while i < len(block_lines) and _is_table_row(block_lines[i]):
                    if not _is_table_separator(block_lines[i]):
                        rows.append(_parse_table_row(block_lines[i]))
                    i += 1
                if rows:
                    slide["items"].append(("TABLE", rows))
                continue
            kind, text = parse_line(raw.rstrip("\n"))
            if kind == "TITLE" and slide["title"] is None:
                slide["title"] = text
            elif kind == "SUBTITLE" and slide["subtitle"] is None:
                slide["subtitle"] = text
            elif kind == "TITLE":
                slide["items"].append(("HEADING", text))
            elif kind != "BLANK":
                slide["items"].append((kind, text))
            i += 1

        body_kinds = {k for k, _ in slide["items"]}
        heavy = body_kinds & {"BULLET", "NUMBERED", "TABLE", "IMAGE"}
        if bi == 0 and slide["title"] and not heavy:
            slide["is_title_slide"] = True

        slides.append(slide)

    return slides


# ---------------------------------------------------------------------------
# Image helpers
# ---------------------------------------------------------------------------


def read_image_dimensions(image_bytes, ext):
    """Return (width_px, height_px) for PNG/JPEG; fallback 1x1."""
    ext = (ext or "").lower().lstrip(".")
    try:
        png_sig = b"\x89PNG\r\n\x1a\n"
        if ext == "png" and len(image_bytes) >= 24 and image_bytes[:8] == png_sig:
            w, h = struct.unpack(">II", image_bytes[16:24])
            return int(w), int(h)
        if ext in ("jpg", "jpeg") and image_bytes[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(image_bytes):
                if image_bytes[i] != 0xFF:
                    i += 1
                    continue
                marker = image_bytes[i + 1]
                if marker in (0xC0, 0xC1, 0xC2):
                    h, w = struct.unpack(">HH", image_bytes[i + 5 : i + 9])
                    return int(w), int(h)
                if marker == 0xD9:
                    break
                if marker in (0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0x01):
                    i += 2
                    continue
                if i + 4 > len(image_bytes):
                    break
                seglen = struct.unpack(">H", image_bytes[i + 2 : i + 4])[0]
                i += 2 + seglen
    except Exception:
        pass
    return (1, 1)


def pixels_to_emu(px, dpi=96):
    return int(px * EMU_PER_INCH / dpi)


def scale_to_box(width_px, height_px, max_w_in, max_h_in, dpi=96):
    w_emu = pixels_to_emu(width_px, dpi=dpi)
    h_emu = pixels_to_emu(height_px, dpi=dpi)
    max_w = int(max_w_in * EMU_PER_INCH)
    max_h = int(max_h_in * EMU_PER_INCH)
    scale = 1.0
    if w_emu > max_w and w_emu > 0:
        scale = min(scale, max_w / w_emu)
    if h_emu > max_h and h_emu > 0:
        scale = min(scale, max_h / h_emu)
    w_emu = max(1, int(w_emu * scale))
    h_emu = max(1, int(h_emu * scale))
    return w_emu, h_emu


# ---------------------------------------------------------------------------
# DrawingML text builders
# ---------------------------------------------------------------------------


def _srgb(hex_color):
    return f'<a:srgbClr val="{hex_to_ooxml(hex_color)}"/>'


def _solid_fill(hex_color):
    return f"<a:solidFill>{_srgb(hex_color)}</a:solidFill>"


def _run_props(
    style, font_family, bold_override=None, size_override=None, color_override=None
):
    font_family = style.get("font_family", font_family)
    size_pt = size_override if size_override is not None else style.get("size", 18)
    sz = int(round(size_pt * 100))  # hundredths of a point
    bold = style.get("bold", False) if bold_override is None else bold_override
    italic = style.get("italic", False)
    color = color_override or style.get("hex", "333333")
    b = ' b="1"' if bold else ' b="0"'
    i = ' i="1"' if italic else ""
    return (
        f'<a:rPr lang="en-US" sz="{sz}"{b}{i} dirty="0">'
        f"{_solid_fill(color)}"
        f'<a:latin typeface="{xml_escape(font_family)}"/>'
        f'<a:ea typeface="{xml_escape(font_family)}"/>'
        f'<a:cs typeface="{xml_escape(font_family)}"/>'
        f"</a:rPr>"
    )


def _text_runs(text, style, font_family, force_bold=False, color_override=None):
    if text is None:
        text = ""
    plain, bold_ranges = find_inline_bold(text)
    if not plain and not bold_ranges:
        return (
            f"<a:r>{_run_props(style, font_family, bold_override=force_bold or None, color_override=color_override)}"
            f"<a:t></a:t></a:r>"
        )
    if not bold_ranges and not force_bold:
        return (
            f"<a:r>{_run_props(style, font_family, color_override=color_override)}"
            f"<a:t>{xml_escape(plain)}</a:t></a:r>"
        )
    if force_bold and not bold_ranges:
        return (
            f"<a:r>{_run_props(style, font_family, bold_override=True, color_override=color_override)}"
            f"<a:t>{xml_escape(plain)}</a:t></a:r>"
        )

    parts = []
    bold_set = set()
    for start, end in bold_ranges:
        bold_set.update(range(start, end))
    pos = 0
    while pos < len(plain):
        is_bold = pos in bold_set or force_bold
        end = pos + 1
        while end < len(plain) and ((end in bold_set) or force_bold) == is_bold:
            end += 1
        chunk = plain[pos:end]
        parts.append(
            f"<a:r>{_run_props(style, font_family, bold_override=is_bold, color_override=color_override)}"
            f"<a:t>{xml_escape(chunk)}</a:t></a:r>"
        )
        pos = end
    return "".join(parts)


def _paragraph(
    text,
    style,
    font_family,
    *,
    align="l",
    level=0,
    bullet=False,
    numbered=False,
    num_idx=1,
    force_bold=False,
    color_override=None,
    spc_aft=1200,
):
    algn = {"l": "l", "ctr": "ctr", "r": "r", "center": "ctr"}.get(align, "l")
    lvl = f' lvl="{level}"' if level else ""
    mar_l = 0
    indent = 0
    bu = "<a:buNone/>"
    if bullet:
        mar_l = 342900
        indent = -342900
        bu = '<a:buFont typeface="Arial"/><a:buChar char="•"/>'
    elif numbered:
        mar_l = 342900
        indent = -342900
        bu = f'<a:buFont typeface="Arial"/><a:buAutoNum type="arabicPeriod" startAt="{num_idx}"/>'

    ppr = (
        f'<a:pPr algn="{algn}"{lvl} marL="{mar_l}" indent="{indent}">'
        f"{bu}"
        f'<a:spcAft><a:spcPts val="{spc_aft}"/></a:spcAft>'
        f"</a:pPr>"
    )
    runs = _text_runs(
        text, style, font_family, force_bold=force_bold, color_override=color_override
    )
    return f"<a:p>{ppr}{runs}</a:p>"


def _empty_paragraph():
    return '<a:p><a:pPr/><a:endParaRPr lang="en-US"/></a:p>'


def _shape_transform(x, y, w, h):
    return (
        f"<a:xfrm>"
        f'<a:off x="{int(x)}" y="{int(y)}"/>'
        f'<a:ext cx="{int(w)}" cy="{int(h)}"/>'
        f"</a:xfrm>"
    )


def _nv_sp_pr(shape_id, name):
    return (
        f"<p:nvSpPr>"
        f'<p:cNvPr id="{shape_id}" name="{xml_escape(name)}"/>'
        f'<p:cNvSpPr txBox="1"/>'
        f"<p:nvPr/>"
        f"</p:nvSpPr>"
    )


def _text_body(
    paragraphs_xml, *, anchor="t", lIns=91440, tIns=45720, rIns=91440, bIns=45720
):
    return (
        f"<p:txBody>"
        f'<a:bodyPr wrap="square" lIns="{lIns}" tIns="{tIns}" rIns="{rIns}" bIns="{bIns}" anchor="{anchor}"/>'
        f"<a:lstStyle/>"
        f"{paragraphs_xml}"
        f"</p:txBody>"
    )


def build_text_box(shape_id, name, x, y, w, h, paragraphs_xml, *, anchor="t"):
    return (
        f"<p:sp>"
        f"{_nv_sp_pr(shape_id, name)}"
        f"<p:spPr>"
        f"{_shape_transform(x, y, w, h)}"
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        f"<a:noFill/>"
        f"</p:spPr>"
        f"{_text_body(paragraphs_xml, anchor=anchor)}"
        f"</p:sp>"
    )


def build_picture(shape_id, name, rel_id, x, y, w, h):
    """pic element with r:embed on a:blip — rel must be on the slide part."""
    return (
        f"<p:pic>"
        f"<p:nvPicPr>"
        f'<p:cNvPr id="{shape_id}" name="{xml_escape(name)}"/>'
        f'<p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>'
        f"<p:nvPr/>"
        f"</p:nvPicPr>"
        f"<p:blipFill>"
        f'<a:blip r:embed="{rel_id}"/>'
        f"<a:stretch><a:fillRect/></a:stretch>"
        f"</p:blipFill>"
        f"<p:spPr>"
        f"{_shape_transform(x, y, w, h)}"
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        f"</p:spPr>"
        f"</p:pic>"
    )


def build_table_shape(
    shape_id, name, x, y, w, h, rows, styles, font_family, primary_hex
):
    """Build a graphicFrame containing an a:tbl."""
    if not rows:
        return ""
    n_cols = max(len(r) for r in rows)
    norm = [r + [""] * (n_cols - len(r)) for r in rows]
    col_w = max(1, int(w / n_cols))
    row_h = max(200000, min(400000, int(h / max(1, len(norm)))))

    grid = "".join(f'<a:gridCol w="{col_w}"/>' for _ in range(n_cols))
    header_style = styles.get("TABLE_HEADER", DEFAULT_STYLES["TABLE_HEADER"])
    body_style = styles.get("TABLE", DEFAULT_STYLES["TABLE"])

    trs = []
    for ri, row in enumerate(norm):
        is_header = ri == 0
        tcs = []
        for cell in row:
            if is_header:
                fill = _solid_fill(primary_hex)
                runs = _text_runs(
                    cell,
                    header_style,
                    font_family,
                    force_bold=True,
                    color_override="FFFFFF",
                )
            else:
                fill = _solid_fill("FFFFFF")
                runs = _text_runs(cell, body_style, font_family)
            tc = (
                f"<a:tc>"
                f"<a:txBody>"
                f"<a:bodyPr/><a:lstStyle/>"
                f'<a:p><a:pPr algn="ctr"/>{runs}</a:p>'
                f"</a:txBody>"
                f"<a:tcPr>"
                f"{fill}"
                f'<a:lnL w="12700"><a:solidFill><a:srgbClr val="D0D0D0"/></a:solidFill></a:lnL>'
                f'<a:lnR w="12700"><a:solidFill><a:srgbClr val="D0D0D0"/></a:solidFill></a:lnR>'
                f'<a:lnT w="12700"><a:solidFill><a:srgbClr val="D0D0D0"/></a:solidFill></a:lnT>'
                f'<a:lnB w="12700"><a:solidFill><a:srgbClr val="D0D0D0"/></a:solidFill></a:lnB>'
                f"</a:tcPr>"
                f"</a:tc>"
            )
            tcs.append(tc)
        trs.append(f'<a:tr h="{row_h}">{"".join(tcs)}</a:tr>')

    # GUID braces doubled for .format-safety; we use f-string so single braces
    tbl = (
        f"<a:tbl>"
        f'<a:tblPr firstRow="1" bandRow="0">'
        f"<a:tableStyleId>{{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}}</a:tableStyleId>"
        f"</a:tblPr>"
        f"<a:tblGrid>{grid}</a:tblGrid>"
        f"{''.join(trs)}"
        f"</a:tbl>"
    )

    return (
        f"<p:graphicFrame>"
        f"<p:nvGraphicFramePr>"
        f'<p:cNvPr id="{shape_id}" name="{xml_escape(name)}"/>'
        f'<p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>'
        f"<p:nvPr/>"
        f"</p:nvGraphicFramePr>"
        f"<p:xfrm>"
        f'<a:off x="{int(x)}" y="{int(y)}"/>'
        f'<a:ext cx="{int(w)}" cy="{int(h)}"/>'
        f"</p:xfrm>"
        f"<a:graphic>"
        f'<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">'
        f"{tbl}"
        f"</a:graphicData>"
        f"</a:graphic>"
        f"</p:graphicFrame>"
    )


# ---------------------------------------------------------------------------
# Slide builders
# ---------------------------------------------------------------------------


def _margins():
    left = int(0.6 * EMU_PER_INCH)
    right = int(0.6 * EMU_PER_INCH)
    top = int(0.45 * EMU_PER_INCH)
    content_w = SLIDE_W - left - right
    return left, right, top, content_w


def build_slide_xml(
    slide,
    styles,
    font_family,
    primary_hex,
    secondary_hex,
    slide_images,
    logo_info=None,
    shape_id_start=2,
):
    """Build ppt/slides/slideN.xml and return (xml, rels_list)."""
    left, right, top, content_w = _margins()
    shapes = []
    rels = [
        (
            "rId1",
            "../slideLayouts/slideLayout1.xml",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout",
        )
    ]
    sid = shape_id_start

    title_style = styles.get(
        "SLIDE_TITLE", styles.get("TITLE", DEFAULT_STYLES["SLIDE_TITLE"])
    )
    deck_title_style = styles.get("TITLE", DEFAULT_STYLES["TITLE"])
    subtitle_style = styles.get("SUBTITLE", DEFAULT_STYLES["SUBTITLE"])
    body_style = styles.get("BODY", DEFAULT_STYLES["BODY"])
    bullet_style = styles.get("BULLET", DEFAULT_STYLES["BULLET"])
    numbered_style = styles.get("NUMBERED", DEFAULT_STYLES["NUMBERED"])
    caption_style = styles.get("CAPTION", DEFAULT_STYLES["CAPTION"])
    heading_style = styles.get("SLIDE_TITLE", title_style)

    if slide.get("is_title_slide"):
        paras = []
        if slide.get("title"):
            paras.append(
                _paragraph(
                    slide["title"],
                    deck_title_style,
                    font_family,
                    align="ctr",
                    force_bold=True,
                    color_override=primary_hex,
                    spc_aft=1600,
                )
            )
        if slide.get("subtitle"):
            paras.append(
                _paragraph(
                    slide["subtitle"],
                    subtitle_style,
                    font_family,
                    align="ctr",
                    color_override=subtitle_style.get("hex", secondary_hex),
                    spc_aft=800,
                )
            )
        for kind, payload in slide.get("items", []):
            if kind in ("BODY", "CAPTION", "HEADING"):
                st = caption_style if kind == "CAPTION" else body_style
                paras.append(
                    _paragraph(
                        payload,
                        st,
                        font_family,
                        align="ctr",
                        color_override=st.get("hex"),
                    )
                )
        if not paras:
            paras.append(_empty_paragraph())
        box_h = int(2.5 * EMU_PER_INCH)
        box_y = (SLIDE_H - box_h) // 2 - int(0.3 * EMU_PER_INCH)
        shapes.append(
            build_text_box(
                sid,
                "Title",
                left,
                box_y,
                content_w,
                box_h,
                "".join(paras),
                anchor="ctr",
            )
        )
        sid += 1
    else:
        y_cursor = top
        if slide.get("title"):
            title_h = int(0.9 * EMU_PER_INCH)
            paras = [
                _paragraph(
                    slide["title"],
                    title_style,
                    font_family,
                    align="l",
                    force_bold=True,
                    color_override=primary_hex,
                    spc_aft=400,
                )
            ]
            shapes.append(
                build_text_box(
                    sid,
                    "SlideTitle",
                    left,
                    y_cursor,
                    content_w,
                    title_h,
                    "".join(paras),
                )
            )
            sid += 1
            y_cursor += title_h
        if slide.get("subtitle"):
            sub_h = int(0.5 * EMU_PER_INCH)
            paras = [
                _paragraph(
                    slide["subtitle"],
                    subtitle_style,
                    font_family,
                    color_override=subtitle_style.get("hex", secondary_hex),
                    spc_aft=400,
                )
            ]
            shapes.append(
                build_text_box(
                    sid,
                    "SlideSubtitle",
                    left,
                    y_cursor,
                    content_w,
                    sub_h,
                    "".join(paras),
                )
            )
            sid += 1
            y_cursor += sub_h

        body_top = y_cursor + int(0.1 * EMU_PER_INCH)
        body_bottom = SLIDE_H - int(0.55 * EMU_PER_INCH)
        body_h = max(int(1.0 * EMU_PER_INCH), body_bottom - body_top)

        text_paras = []
        num_counter = 0
        specials = []

        for kind, payload in slide.get("items", []):
            if kind == "IMAGE":
                specials.append(("IMAGE", payload))
            elif kind == "TABLE":
                specials.append(("TABLE", payload))
            elif kind == "BULLET":
                text_paras.append(
                    _paragraph(
                        payload,
                        bullet_style,
                        font_family,
                        bullet=True,
                        color_override=bullet_style.get("hex", secondary_hex),
                    )
                )
            elif kind == "NUMBERED":
                num_counter += 1
                text_paras.append(
                    _paragraph(
                        payload,
                        numbered_style,
                        font_family,
                        numbered=True,
                        num_idx=num_counter,
                        color_override=numbered_style.get("hex", secondary_hex),
                    )
                )
            elif kind == "HEADING":
                text_paras.append(
                    _paragraph(
                        payload,
                        heading_style,
                        font_family,
                        force_bold=True,
                        color_override=primary_hex,
                        spc_aft=800,
                    )
                )
            elif kind == "CAPTION":
                text_paras.append(
                    _paragraph(
                        payload,
                        caption_style,
                        font_family,
                        color_override=caption_style.get("hex"),
                    )
                )
            elif kind == "BODY":
                text_paras.append(
                    _paragraph(
                        payload,
                        body_style,
                        font_family,
                        color_override=body_style.get("hex", secondary_hex),
                    )
                )

        has_special = bool(specials)
        if text_paras and has_special:
            text_h = max(int(1.2 * EMU_PER_INCH), int(body_h * 0.35))
            shapes.append(
                build_text_box(
                    sid,
                    "Content",
                    left,
                    body_top,
                    content_w,
                    text_h,
                    "".join(text_paras),
                )
            )
            sid += 1
            special_top = body_top + text_h + int(0.15 * EMU_PER_INCH)
            special_h = max(int(1.5 * EMU_PER_INCH), body_bottom - special_top)
        elif text_paras:
            shapes.append(
                build_text_box(
                    sid,
                    "Content",
                    left,
                    body_top,
                    content_w,
                    body_h,
                    "".join(text_paras),
                )
            )
            sid += 1
            special_top = body_top
            special_h = body_h
        else:
            special_top = body_top
            special_h = body_h

        for skind, spayload in specials:
            if skind == "IMAGE":
                img = None
                for candidate in slide_images:
                    if candidate["path"] == spayload or os.path.abspath(
                        candidate["path"]
                    ) == os.path.abspath(spayload):
                        img = candidate
                        break
                if img is None or img.get("missing"):
                    shapes.append(
                        build_text_box(
                            sid,
                            "MissingImage",
                            left,
                            special_top,
                            content_w,
                            int(0.4 * EMU_PER_INCH),
                            _paragraph(
                                f"[missing image: {spayload}]",
                                caption_style,
                                font_family,
                                color_override="868484",
                            ),
                        )
                    )
                    sid += 1
                    continue

                slide_rel_id = img["rel_id"]
                rels.append(
                    (
                        slide_rel_id,
                        f"../media/{img['media_name']}",
                        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
                    )
                )
                iw, ih = img["width_emu"], img["height_emu"]
                max_w = content_w
                max_h = special_h
                scale = min(max_w / iw if iw else 1, max_h / ih if ih else 1, 1.0)
                dw = max(1, int(iw * scale))
                dh = max(1, int(ih * scale))
                ix = left + (content_w - dw) // 2
                iy = special_top
                shapes.append(
                    build_picture(
                        sid, img.get("name", "Picture"), slide_rel_id, ix, iy, dw, dh
                    )
                )
                sid += 1
                special_top += dh + int(0.15 * EMU_PER_INCH)
                special_h = max(int(0.8 * EMU_PER_INCH), body_bottom - special_top)

            elif skind == "TABLE":
                rows = spayload
                tbl_h = min(
                    special_h, max(int(0.8 * EMU_PER_INCH), len(rows) * 350000 + 100000)
                )
                shapes.append(
                    build_table_shape(
                        sid,
                        "Table",
                        left,
                        special_top,
                        content_w,
                        tbl_h,
                        rows,
                        styles,
                        font_family,
                        primary_hex,
                    )
                )
                sid += 1
                special_top += tbl_h + int(0.15 * EMU_PER_INCH)

    if logo_info and not logo_info.get("missing"):
        logo_rel = "rIdLogo"
        existing_ids = {r[0] for r in rels}
        if logo_rel in existing_ids:
            logo_rel = "rIdLogo1"
        rels.append(
            (
                logo_rel,
                f"../media/{logo_info['media_name']}",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
            )
        )
        lw = logo_info["width_emu"]
        lh = logo_info["height_emu"]
        lx = SLIDE_W - right - lw
        ly = SLIDE_H - int(0.35 * EMU_PER_INCH) - lh
        shapes.append(build_picture(sid, "Logo", logo_rel, lx, ly, lw, lh))
        sid += 1

    sp_tree = (
        f"<p:spTree>"
        f"<p:nvGrpSpPr>"
        f'<p:cNvPr id="1" name=""/>'
        f"<p:cNvGrpSpPr/>"
        f"<p:nvPr/>"
        f"</p:nvGrpSpPr>"
        f"<p:grpSpPr>"
        f"<a:xfrm>"
        f'<a:off x="0" y="0"/>'
        f'<a:ext cx="0" cy="0"/>'
        f'<a:chOff x="0" y="0"/>'
        f'<a:chExt cx="0" cy="0"/>'
        f"</a:xfrm>"
        f"</p:grpSpPr>"
        f"{''.join(shapes)}"
        f"</p:spTree>"
    )

    xml = (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<p:sld xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}">'
        f"<p:cSld>{sp_tree}</p:cSld>"
        f"<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>"
        f"</p:sld>"
    )
    return xml, rels


def build_slide_rels_xml(rels):
    parts = [
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{NS_PR}">'
    ]
    for rid, target, typ in rels:
        parts.append(
            f'<Relationship Id="{rid}" Type="{typ}" Target="{xml_escape(target)}"/>'
        )
    parts.append("</Relationships>")
    return "".join(parts)


# ---------------------------------------------------------------------------
# Package parts
# ---------------------------------------------------------------------------


def build_theme_xml(primary_hex, secondary_hex, font_family):
    major = xml_escape(font_family)
    minor = xml_escape(font_family)
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<a:theme xmlns:a="{NS_A}" name="BrightwireBrand">',
        "  <a:themeElements>",
        '    <a:clrScheme name="Brightwire">',
        '      <a:dk1><a:srgbClr val="000000"/></a:dk1>',
        '      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>',
        f'      <a:dk2><a:srgbClr val="{secondary_hex}"/></a:dk2>',
        '      <a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>',
        f'      <a:accent1><a:srgbClr val="{primary_hex}"/></a:accent1>',
        f'      <a:accent2><a:srgbClr val="{secondary_hex}"/></a:accent2>',
        '      <a:accent3><a:srgbClr val="A0A0A0"/></a:accent3>',
        '      <a:accent4><a:srgbClr val="70AD47"/></a:accent4>',
        '      <a:accent5><a:srgbClr val="255E91"/></a:accent5>',
        '      <a:accent6><a:srgbClr val="9E480E"/></a:accent6>',
        f'      <a:hlink><a:srgbClr val="{primary_hex}"/></a:hlink>',
        '      <a:folHlink><a:srgbClr val="800080"/></a:folHlink>',
        "    </a:clrScheme>",
        '    <a:fontScheme name="Brightwire">',
        "      <a:majorFont>",
        f'        <a:latin typeface="{major}"/>',
        f'        <a:ea typeface="{major}"/>',
        f'        <a:cs typeface="{major}"/>',
        "      </a:majorFont>",
        "      <a:minorFont>",
        f'        <a:latin typeface="{minor}"/>',
        f'        <a:ea typeface="{minor}"/>',
        f'        <a:cs typeface="{minor}"/>',
        "      </a:minorFont>",
        "    </a:fontScheme>",
        '    <a:fmtScheme name="Brightwire">',
        "      <a:fillStyleLst>",
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        "      </a:fillStyleLst>",
        "      <a:lnStyleLst>",
        '        <a:ln w="12700" cap="flat" cmpd="sng" algn="ctr">',
        '          <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '          <a:prstDash val="solid"/>',
        "        </a:ln>",
        '        <a:ln w="12700" cap="flat" cmpd="sng" algn="ctr">',
        '          <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '          <a:prstDash val="solid"/>',
        "        </a:ln>",
        '        <a:ln w="12700" cap="flat" cmpd="sng" algn="ctr">',
        '          <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '          <a:prstDash val="solid"/>',
        "        </a:ln>",
        "      </a:lnStyleLst>",
        "      <a:effectStyleLst>",
        "        <a:effectStyle><a:effectLst/></a:effectStyle>",
        "        <a:effectStyle><a:effectLst/></a:effectStyle>",
        "        <a:effectStyle><a:effectLst/></a:effectStyle>",
        "      </a:effectStyleLst>",
        "      <a:bgFillStyleLst>",
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        '        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>',
        "      </a:bgFillStyleLst>",
        "    </a:fmtScheme>",
        "  </a:themeElements>",
        "  <a:objectDefaults/>",
        "  <a:extraClrSchemeLst/>",
        "</a:theme>",
        "",
    ]
    return "\n".join(lines)


def build_slide_layout_xml():
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<p:sldLayout xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}" type="blank" preserve="1">',
        '  <p:cSld name="Blank">',
        "    <p:spTree>",
        "      <p:nvGrpSpPr>",
        '        <p:cNvPr id="1" name=""/>',
        "        <p:cNvGrpSpPr/>",
        "        <p:nvPr/>",
        "      </p:nvGrpSpPr>",
        "      <p:grpSpPr>",
        "        <a:xfrm>",
        '          <a:off x="0" y="0"/>',
        '          <a:ext cx="0" cy="0"/>',
        '          <a:chOff x="0" y="0"/>',
        '          <a:chExt cx="0" cy="0"/>',
        "        </a:xfrm>",
        "      </p:grpSpPr>",
        "    </p:spTree>",
        "  </p:cSld>",
        "  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>",
        "</p:sldLayout>",
        "",
    ]
    return "\n".join(lines)


def build_slide_layout_rels_xml():
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<Relationships xmlns="{NS_PR}">',
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>',
        "</Relationships>",
        "",
    ]
    return "\n".join(lines)


def build_slide_master_xml():
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<p:sldMaster xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}">',
        "  <p:cSld>",
        "    <p:bg>",
        '      <p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef>',
        "    </p:bg>",
        "    <p:spTree>",
        "      <p:nvGrpSpPr>",
        '        <p:cNvPr id="1" name=""/>',
        "        <p:cNvGrpSpPr/>",
        "        <p:nvPr/>",
        "      </p:nvGrpSpPr>",
        "      <p:grpSpPr>",
        "        <a:xfrm>",
        '          <a:off x="0" y="0"/>',
        '          <a:ext cx="0" cy="0"/>',
        '          <a:chOff x="0" y="0"/>',
        '          <a:chExt cx="0" cy="0"/>',
        "        </a:xfrm>",
        "      </p:grpSpPr>",
        "    </p:spTree>",
        "  </p:cSld>",
        '  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>',
        "  <p:sldLayoutIdLst>",
        '    <p:sldLayoutId id="2147483649" r:id="rId1"/>',
        "  </p:sldLayoutIdLst>",
        "</p:sldMaster>",
        "",
    ]
    return "\n".join(lines)


def build_slide_master_rels_xml():
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<Relationships xmlns="{NS_PR}">',
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
        '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>',
        "</Relationships>",
        "",
    ]
    return "\n".join(lines)


def build_presentation_xml(n_slides):
    sld_ids = []
    for i in range(1, n_slides + 1):
        sld_ids.append(f'    <p:sldId id="{255 + i}" r:id="rId{i + 1}"/>')
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<p:presentation xmlns:a="{NS_A}" xmlns:r="{NS_R}" xmlns:p="{NS_P}" saveSubsetFonts="1">',
        "  <p:sldMasterIdLst>",
        '    <p:sldMasterId id="2147483648" r:id="rId1"/>',
        "  </p:sldMasterIdLst>",
        "  <p:sldIdLst>",
        *sld_ids,
        "  </p:sldIdLst>",
        f'  <p:sldSz cx="{SLIDE_W}" cy="{SLIDE_H}" type="screen16x9"/>',
        '  <p:notesSz cx="6858000" cy="9144000"/>',
        "</p:presentation>",
        "",
    ]
    return "\n".join(lines)


def build_presentation_rels_xml(n_slides):
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<Relationships xmlns="{NS_PR}">',
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    ]
    for i in range(1, n_slides + 1):
        lines.append(
            f'  <Relationship Id="rId{i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide{i}.xml"/>'
        )
    rid_theme = n_slides + 2
    rid_table_styles = n_slides + 3
    lines.append(
        f'  <Relationship Id="rId{rid_theme}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>'
    )
    lines.append(
        f'  <Relationship Id="rId{rid_table_styles}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles" Target="tableStyles.xml"/>'
    )
    lines.append("</Relationships>")
    lines.append("")
    return "\n".join(lines)


def build_table_styles_xml():
    """ppt/tableStyles.xml — required companion when slides use a:tableStyleId."""
    # Medium Style 2 - Accent 1 (Office default GUID used by build_table_shape)
    style_id = "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<a:tblStyleLst xmlns:a="{NS_A}" def="{style_id}">'
        f'<a:tblStyle styleId="{style_id}" styleName="Medium Style 2 - Accent 1">'
        f"<a:wholeTbl>"
        f'<a:tcTxStyle b="on" i="off"><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef>'
        f'<a:schemeClr val="dk1"/></a:tcTxStyle>'
        f'<a:tcStyle><a:tcBdr/><a:fill><a:solidFill><a:schemeClr val="lt1"/></a:solidFill></a:fill></a:tcStyle>'
        f"</a:wholeTbl>"
        f"<a:firstRow>"
        f'<a:tcTxStyle b="on" i="off"><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef>'
        f'<a:schemeClr val="lt1"/></a:tcTxStyle>'
        f'<a:tcStyle><a:tcBdr/><a:fill><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:fill></a:tcStyle>'
        f"</a:firstRow>"
        f"</a:tblStyle>"
        f"</a:tblStyleLst>"
    )


def build_content_types_xml(n_slides, image_exts):
    defaults = [
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
        '<Default Extension="xml" ContentType="application/xml"/>',
    ]
    ext_map = {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "bmp": "image/bmp",
        "webp": "image/webp",
    }
    for ext in sorted(image_exts):
        ct = ext_map.get(ext, "application/octet-stream")
        defaults.append(f'<Default Extension="{ext}" ContentType="{ct}"/>')

    overrides = [
        '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
        '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
        '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
        '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
        '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>',
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
        '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
    ]
    for i in range(1, n_slides + 1):
        overrides.append(
            f'<Override PartName="/ppt/slides/slide{i}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>'
        )

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Types xmlns="{NS_CT}">' + "".join(defaults) + "".join(overrides) + "</Types>"
    )


def build_root_rels_xml():
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<Relationships xmlns="{NS_PR}">',
        '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>',
        '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>',
        '  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>',
        "</Relationships>",
        "",
    ]
    return "\n".join(lines)


def build_core_xml(title=None):
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: UP017
    title_xml = xml_escape(title) if title else "Presentation"
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<cp:coreProperties xmlns:cp="{NS_CP}" xmlns:dc="{NS_DC}" xmlns:dcterms="{NS_DCTERMS}" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="{NS_XSI}">',
        f"  <dc:title>{title_xml}</dc:title>",
        "  <dc:creator>powerpoint-docs</dc:creator>",
        "  <cp:lastModifiedBy>powerpoint-docs</cp:lastModifiedBy>",
        f'  <dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created>',
        f'  <dcterms:modified xsi:type="dcterms:W3CDTF">{now}</dcterms:modified>',
        "</cp:coreProperties>",
        "",
    ]
    return "\n".join(lines)


def build_app_xml(n_slides=1):
    lines = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        f'<Properties xmlns="{NS_EP}" xmlns:vt="{NS_VT}">',
        "  <Application>powerpoint-docs</Application>",
        "  <PresentationFormat>On-screen Show (16:9)</PresentationFormat>",
        f"  <Slides>{n_slides}</Slides>",
        "  <ScaleCrop>false</ScaleCrop>",
        "  <Company>Brightwire</Company>",
        "  <LinksUpToDate>false</LinksUpToDate>",
        "  <SharedDoc>false</SharedDoc>",
        "  <HyperlinksChanged>false</HyperlinksChanged>",
        "  <AppVersion>16.0000</AppVersion>",
        "</Properties>",
        "",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Media collection
# ---------------------------------------------------------------------------


def _load_image(path, rel_id, media_name, max_w_in=8.0, max_h_in=5.0):
    if not path or not os.path.isfile(path):
        return {
            "path": path or "",
            "rel_id": rel_id,
            "media_name": media_name,
            "width_emu": int(2 * EMU_PER_INCH),
            "height_emu": int(1 * EMU_PER_INCH),
            "name": media_name,
            "bytes": None,
            "ext": "png",
            "missing": True,
        }
    with open(path, "rb") as f:
        data = f.read()
    ext = os.path.splitext(path)[1].lstrip(".").lower() or "png"
    if ext not in ("png", "jpg", "jpeg", "gif", "bmp", "webp"):
        ext = "png"
    w, h = read_image_dimensions(data, ext)
    w_emu, h_emu = scale_to_box(w, h, max_w_in, max_h_in)
    base = os.path.splitext(media_name)[0]
    media_name = f"{base}.{ext}"
    return {
        "path": path,
        "rel_id": rel_id,
        "media_name": media_name,
        "width_emu": w_emu,
        "height_emu": h_emu,
        "name": base,
        "bytes": data,
        "ext": ext,
        "missing": False,
    }


def collect_content_images(slides):
    images = []
    seen = {}
    idx = 0
    for slide in slides:
        for kind, payload in slide.get("items", []):
            if kind != "IMAGE":
                continue
            key = os.path.abspath(payload) if payload else payload
            if key in seen:
                continue
            idx += 1
            img = _load_image(
                payload,
                rel_id=f"rIdImg{idx}",
                media_name=f"image{idx}.png",
                max_w_in=10.0,
                max_h_in=5.5,
            )
            seen[key] = img
            images.append(img)
    return images


# ---------------------------------------------------------------------------
# Writer
# ---------------------------------------------------------------------------


def write_pptx(
    out_path,
    content_file,
    styles,
    font_family,
    primary_hex,
    secondary_hex,
    logo_path=None,
    title=None,
):
    """Write a .pptx file. Returns absolute path."""
    with open(content_file, encoding="utf-8") as f:
        content_text = f.read()

    slides = parse_slides(content_text)
    if not slides:
        slides = [
            {
                "title": title or "Presentation",
                "subtitle": None,
                "is_title_slide": True,
                "items": [],
            }
        ]

    if not title and slides and slides[0].get("title"):
        title = slides[0]["title"]

    content_images = collect_content_images(slides)
    by_path = {}
    for img in content_images:
        by_path[img["path"]] = img
        by_path[os.path.abspath(img["path"])] = img

    logo_info = None
    image_exts = set()
    media_parts = []

    if logo_path:
        logo_info = _load_image(
            logo_path,
            rel_id="rIdLogo",
            media_name="logo.png",
            max_w_in=1.8,
            max_h_in=0.7,
        )
        if not logo_info.get("missing") and logo_info.get("bytes") is not None:
            media_parts.append(
                (f"ppt/media/{logo_info['media_name']}", logo_info["bytes"])
            )
            image_exts.add(logo_info["ext"])

    for img in content_images:
        if not img.get("missing") and img.get("bytes") is not None:
            media_parts.append((f"ppt/media/{img['media_name']}", img["bytes"]))
            image_exts.add(img["ext"])

    n_slides = len(slides)
    slide_xmls = []
    slide_rels_list = []

    for slide in slides:
        slide_imgs = []
        for kind, payload in slide.get("items", []):
            if kind == "IMAGE":
                img = by_path.get(payload) or by_path.get(
                    os.path.abspath(payload) if payload else ""
                )
                if img:
                    slide_imgs.append(img)
        sxml, srels = build_slide_xml(
            slide,
            styles,
            font_family,
            primary_hex,
            secondary_hex,
            slide_images=slide_imgs,
            logo_info=logo_info if logo_info and not logo_info.get("missing") else None,
        )
        slide_xmls.append(sxml)
        slide_rels_list.append(srels)

    out_path = os.path.abspath(out_path)
    parent = os.path.dirname(out_path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml", build_content_types_xml(n_slides, image_exts)
        )
        zf.writestr("_rels/.rels", build_root_rels_xml())
        zf.writestr("docProps/core.xml", build_core_xml(title=title))
        zf.writestr("docProps/app.xml", build_app_xml(n_slides=n_slides))
        zf.writestr("ppt/presentation.xml", build_presentation_xml(n_slides))
        zf.writestr(
            "ppt/_rels/presentation.xml.rels", build_presentation_rels_xml(n_slides)
        )
        zf.writestr(
            "ppt/theme/theme1.xml",
            build_theme_xml(primary_hex, secondary_hex, font_family),
        )
        zf.writestr("ppt/tableStyles.xml", build_table_styles_xml())
        zf.writestr("ppt/slideMasters/slideMaster1.xml", build_slide_master_xml())
        zf.writestr(
            "ppt/slideMasters/_rels/slideMaster1.xml.rels",
            build_slide_master_rels_xml(),
        )
        zf.writestr("ppt/slideLayouts/slideLayout1.xml", build_slide_layout_xml())
        zf.writestr(
            "ppt/slideLayouts/_rels/slideLayout1.xml.rels",
            build_slide_layout_rels_xml(),
        )
        # zip(strict=) needs Python 3.10; these scripts run on Python 3.9.
        for i, (sxml, srels) in enumerate(
            zip(slide_xmls, slide_rels_list),  # noqa: B905
            start=1,
        ):
            zf.writestr(f"ppt/slides/slide{i}.xml", sxml)
            zf.writestr(
                f"ppt/slides/_rels/slide{i}.xml.rels",
                build_slide_rels_xml(srels),
            )
        for zip_name, data in media_parts:
            zf.writestr(zip_name, data)

    return out_path


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser(description="Stdlib-only PowerPoint .pptx writer")
    parser.add_argument("output", help="Output .pptx path")
    parser.add_argument("content", help="Content file path")
    parser.add_argument("--brand", help="BRAND.md path")
    parser.add_argument("--brand-json", help="brand.json path")
    parser.add_argument("--style-config", help="style-config.json path")
    parser.add_argument("--logo", help="Logo PNG path (bottom-right on slides)")
    parser.add_argument("--title", help="Core property title")
    args = parser.parse_args()

    if not os.path.isfile(args.content):
        print(f"Content file not found: {args.content}", file=sys.stderr)
        sys.exit(1)

    styles, font_family, primary_hex, secondary_hex = load_style_config(
        config_path=args.style_config,
        brand_md_path=args.brand,
        brand_json_path=args.brand_json,
    )

    try:
        abs_path = write_pptx(
            args.output,
            args.content,
            styles,
            font_family,
            primary_hex,
            secondary_hex,
            logo_path=args.logo,
            title=args.title,
        )
        print(abs_path)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
