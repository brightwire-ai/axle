#!/usr/bin/env python3
"""
Stdlib-only Word .docx writer.

Usage:
    python3 write_docx.py <OUT.docx> <CONTENT_FILE> \
        [--brand BRAND.md] [--brand-json brand.json] [--style-config style.json] \
        [--logo logo.png] [--logo-header|--logo-footer] \
        [--footer-text "..."] [--title "..."] \
        [--validate-dump OUT.txt]

Content mini-language matches google-docs:
    # Title
    ## Subtitle
    ### Heading 1
    #### Heading 2
    ##### Heading 3
    **Bold paragraph**
    > Metadata
    - Bullet
      - Nested bullet (2+ spaces or tab per level, ilvl 0..8)
        * Deeper bullet
    1. Numbered
      2. Nested numbered
    | a | b |
    |---|---|
    | 1 | 2 |
    Plain with **inline bold** and *italic*
    !image /path/to/picture.png
    ![optional alt](/path/to/picture.png)

Empty line = blank paragraph. Consecutive | rows = one table; first non-separator
row = header (primary fill + white bold text). Leading indent on list markers
sets w:ilvl (0..8). Inline markdown emphasis is stripped/normalized so literal
** / * markers do not leak into body text. --validate-dump writes a plain-text
+ table cell dump for agent diffs before upload.

Images: logo via --logo goes in header/footer with a PART-LOCAL relationship
(word/_rels/header1.xml.rels or footer1.xml.rels). Body images via !image or
markdown image syntax embed under word/media/ and relate from document.xml.rels.

ZERO third-party imports — pure stdlib zipfile + XML string templates.
"""

import argparse
import datetime
import json
import os
import re
import struct
import sys
import zipfile

# ---------------------------------------------------------------------------
# Default style configuration
# ---------------------------------------------------------------------------
DEFAULT_FONT_FAMILY = "Calibri"
DEFAULT_LINE_SPACING = 115  # percent

DEFAULT_STYLES = {
    "TITLE": {
        "size": 26,
        "bold": True,
        "italic": False,
        "r": 0.10,
        "g": 0.10,
        "b": 0.18,
        "above": 0,
        "below": 2,
    },
    "SUBTITLE": {
        "size": 15,
        "bold": False,
        "italic": False,
        "r": 0.29,
        "g": 0.29,
        "b": 0.42,
        "above": 0,
        "below": 14,
    },
    "HEADING_1": {
        "size": 20,
        "bold": True,
        "italic": False,
        "r": 0.10,
        "g": 0.10,
        "b": 0.18,
        "above": 24,
        "below": 8,
    },
    "HEADING_2": {
        "size": 16,
        "bold": True,
        "italic": False,
        "r": 0.29,
        "g": 0.29,
        "b": 0.42,
        "above": 18,
        "below": 6,
    },
    "HEADING_3": {
        "size": 12,
        "bold": True,
        "italic": False,
        "r": 0.29,
        "g": 0.29,
        "b": 0.42,
        "above": 14,
        "below": 4,
    },
    "NORMAL_TEXT": {
        "size": 11,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
        "above": 0,
        "below": 3,
    },
    "METADATA": {
        "size": 10,
        "bold": False,
        "italic": True,
        "r": 0.45,
        "g": 0.45,
        "b": 0.45,
        "above": 0,
        "below": 2,
    },
    "BULLET": {
        "size": 11,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
        "above": 0,
        "below": 2,
    },
    "NUMBERED": {
        "size": 11,
        "bold": False,
        "italic": False,
        "r": 0.20,
        "g": 0.20,
        "b": 0.20,
        "above": 0,
        "below": 2,
    },
}

# ---------------------------------------------------------------------------
# Color / style helpers
# ---------------------------------------------------------------------------


def hex_to_rgb(hex_color):
    """Convert #RRGGBB to float RGB dict."""
    hex_color = hex_color.lstrip("#")
    return {
        "r": int(hex_color[0:2], 16) / 255.0,
        "g": int(hex_color[2:4], 16) / 255.0,
        "b": int(hex_color[4:6], 16) / 255.0,
    }


def hex_to_ooxml(hex_color):
    """Convert #RRGGBB to OOXML hex string (no #, uppercase)."""
    return hex_color.lstrip("#").upper()


def _strip_backticks(s):
    s = s.strip()
    if s.startswith("`") and s.endswith("`"):
        s = s[1:-1]
    return s


# ---------------------------------------------------------------------------
# Brand parsing (adapted from google-docs write_doc.py)
# ---------------------------------------------------------------------------


def parse_brand_md(path):
    """Parse BRAND.md → {colors, fonts, logo}."""
    with open(path, encoding="utf-8") as f:
        text = f.read()

    colors = {}
    fonts = {}
    logo = None

    # Colors section
    colors_section = re.search(r"## Colors\s*\n(.*?)(?=\n## |\Z)", text, re.DOTALL)
    if colors_section:
        for line in colors_section.group(1).split("\n"):
            line = line.strip()
            m = re.match(
                r"\|\s*([a-zA-Z][a-zA-Z0-9_-]*)\s*\|\s*(`?#[0-9a-fA-F]{3,8}`?)\s*\|",
                line,
            )
            if m:
                token = m.group(1).strip()
                hex_val = _strip_backticks(m.group(2).strip())
                colors[token] = hex_val

    # Fonts section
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

    # Logo section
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
    """Parse brand.json → {colors, fonts, logo}."""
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
    """Map parsed brand dict → (styles, font_family, line_spacing).

    TITLE/H1 → primary; SUBTITLE/H2/H3 → primary-dark;
    NORMAL/BULLET/NUMBERED → secondary; METADATA → muted.
    """
    styles = {}
    primary = _brand_color(brand, "primary", "secondary")
    primary_dark = _brand_color(brand, "primary-dark", "primary")
    secondary = _brand_color(brand, "secondary")
    muted = _brand_color(brand, "muted")

    color_map = {
        "TITLE": (primary, "TITLE"),
        "HEADING_1": (primary, "HEADING_1"),
        "SUBTITLE": (primary_dark, "SUBTITLE"),
        "HEADING_2": (primary_dark, "HEADING_2"),
        "HEADING_3": (primary_dark, "HEADING_3"),
        "NORMAL_TEXT": (secondary, "NORMAL_TEXT"),
        "BULLET": (secondary, "BULLET"),
        "NUMBERED": (secondary, "NUMBERED"),
        "METADATA": (muted, "METADATA"),
    }

    for style_key, (hex_color, default_key) in color_map.items():
        default = DEFAULT_STYLES[default_key]
        entry = dict(default)
        if hex_color:
            rgb = hex_to_rgb(hex_color)
            entry["r"] = rgb["r"]
            entry["g"] = rgb["g"]
            entry["b"] = rgb["b"]
            entry["hex"] = hex_to_ooxml(hex_color)
        else:
            # Derive hex from default float values
            entry["hex"] = "{:02X}{:02X}{:02X}".format(
                int(round(default["r"] * 255)),
                int(round(default["g"] * 255)),
                int(round(default["b"] * 255)),
            )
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
    line_spacing = DEFAULT_LINE_SPACING

    return styles, font_family, line_spacing


# ---------------------------------------------------------------------------
# Style config loading (same precedence as google-docs)
# ---------------------------------------------------------------------------


def _apply_config_data(config_data):
    """Convert style-config JSON → (styles, font_family, line_spacing)."""
    font_family = config_data.get("fontFamily", DEFAULT_FONT_FAMILY)
    line_spacing = config_data.get("lineSpacing", DEFAULT_LINE_SPACING)
    styles = {}

    for key, default in DEFAULT_STYLES.items():
        if key in config_data.get("styles", {}):
            src = config_data["styles"][key]
            entry = dict(default)
            entry["size"] = src.get("size", default["size"])
            entry["bold"] = src.get("bold", default["bold"])
            entry["italic"] = src.get("italic", default.get("italic", False))
            entry["above"] = src.get("above", default["above"])
            entry["below"] = src.get("below", default["below"])

            color = src.get("color")
            if isinstance(color, str):
                rgb = hex_to_rgb(color)
                entry["r"] = rgb["r"]
                entry["g"] = rgb["g"]
                entry["b"] = rgb["b"]
                entry["hex"] = hex_to_ooxml(color)
            elif isinstance(color, dict):
                entry["r"] = color.get("r", default["r"])
                entry["g"] = color.get("g", default["g"])
                entry["b"] = color.get("b", default["b"])
                entry["hex"] = "{:02X}{:02X}{:02X}".format(
                    int(round(entry["r"] * 255)),
                    int(round(entry["g"] * 255)),
                    int(round(entry["b"] * 255)),
                )
            else:
                entry["hex"] = "{:02X}{:02X}{:02X}".format(
                    int(round(default["r"] * 255)),
                    int(round(default["g"] * 255)),
                    int(round(default["b"] * 255)),
                )
            styles[key] = entry
        else:
            entry = dict(default)
            entry["hex"] = "{:02X}{:02X}{:02X}".format(
                int(round(default["r"] * 255)),
                int(round(default["g"] * 255)),
                int(round(default["b"] * 255)),
            )
            styles[key] = entry

    return styles, font_family, line_spacing


def load_style_config(config_path=None, brand_md_path=None, brand_json_path=None):
    """Load style config with precedence:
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

    return _apply_config_data({}), DEFAULT_FONT_FAMILY, DEFAULT_LINE_SPACING


# ---------------------------------------------------------------------------
# Content parsing (matches google-docs parse_line / find_inline_bold)
# ---------------------------------------------------------------------------


def _leading_indent_level(line):
    """Count list nest level from leading tabs/spaces (tab or 2+ spaces = 1 level)."""
    i = 0
    n = len(line)
    level = 0
    while i < n:
        ch = line[i]
        if ch == "\t":
            level += 1
            i += 1
            continue
        if ch == " ":
            # Consume a run of spaces; 2 spaces = one level (common markdown)
            run = 0
            while i < n and line[i] == " ":
                run += 1
                i += 1
            if run >= 1:
                # 1 space alone is weak indent; treat 1 as 0, 2-3 as 1, 4-5 as 2, ...
                if run == 1:
                    pass
                else:
                    level += max(1, run // 2)
            continue
        break
    return min(level, 8), line[i:]


def parse_line(line):
    """Parse content line → (style_key, display_text[, ilvl]).

    List items may include a third tuple element ilvl (0..8) from leading indent.
    Backward compatible: non-list returns 2-tuple.
    """
    if line == "":
        return ("NORMAL_TEXT", "")
    # Body image: !image /path.png  OR  ![alt](/path.png) — no indent nesting
    stripped_full = line.lstrip(" \t")
    if stripped_full.startswith("!image "):
        return ("IMAGE", stripped_full[len("!image ") :].strip().strip('"').strip("'"))
    md_img = re.match(r"^!\[[^\]]*\]\(([^)]+)\)\s*$", stripped_full)
    if md_img:
        return ("IMAGE", md_img.group(1).strip().strip('"').strip("'"))

    # Headings / metadata ignore indent (use left-stripped form for markers)
    if stripped_full.startswith("# "):
        return ("TITLE", stripped_full[2:])
    if stripped_full.startswith("## "):
        return ("SUBTITLE", stripped_full[3:])
    if stripped_full.startswith("### "):
        return ("HEADING_1", stripped_full[4:])
    if stripped_full.startswith("#### "):
        return ("HEADING_2", stripped_full[5:])
    if stripped_full.startswith("##### "):
        return ("HEADING_3", stripped_full[6:])
    if stripped_full.startswith("> "):
        return ("METADATA", stripped_full[2:])

    # Nested lists: leading spaces/tabs + marker
    ilvl, rest = _leading_indent_level(line)
    bullet_m = re.match(r"^([-*+])\s+(.*)$", rest)
    if bullet_m:
        return ("BULLET", bullet_m.group(2), ilvl)
    num_m = re.match(r"^(\d+)\.\s+(.*)$", rest)
    if num_m:
        return ("NUMBERED", num_m.group(2), ilvl)

    # Whole-paragraph bold (**text**) — strip markers; bold applied via style/runs
    if (
        stripped_full.startswith("**")
        and stripped_full.endswith("**")
        and len(stripped_full) > 4
    ):
        inner = stripped_full[2:-2]
        # Avoid treating unmatched mid-line ** as whole-paragraph bold when nested
        if "**" not in inner:
            return ("NORMAL_TEXT", inner)

    return ("NORMAL_TEXT", line if line == stripped_full else stripped_full)


def find_inline_bold(text):
    """Find **bold** / __bold__ spans. Returns (stripped_text, [(start, end), ...]).

    Also normalizes leftover markdown emphasis so literal ** or unpaired * do not
    leak into Word body text when possible.
    """
    if not text:
        return "", []

    bold_ranges = []
    result = []
    i = 0
    n = len(text)

    def _append(s):
        result.append(s)

    while i < n:
        # Escaped markers
        if text[i] == "\\" and i + 1 < n and text[i + 1] in "*_":
            _append(text[i + 1])
            i += 2
            continue

        # **bold** or __bold__
        for marker in ("**", "__"):
            if text.startswith(marker, i):
                end = text.find(marker, i + 2)
                if end != -1:
                    bold_text = text[i + 2 : end]
                    # Do not treat empty or newline-spanning as bold
                    if bold_text and "\n" not in bold_text:
                        bold_start = sum(len(x) for x in result)
                        _append(bold_text)
                        bold_ranges.append((bold_start, bold_start + len(bold_text)))
                        i = end + 2
                        break
                # Unclosed marker — drop the marker chars (residue cleanup)
                i += 2
                break
        else:
            # Single *italic* or _italic_ → keep text, drop markers (no italic runs yet)
            if text[i] in "*_" and i + 1 < n:
                ch = text[i]
                # Avoid treating list-like or decimal leftovers; require closing
                end = text.find(ch, i + 1)
                if (
                    end != -1
                    and end > i + 1
                    and "\n" not in text[i + 1 : end]
                    and text[i + 1] != " "
                ):
                    # If it's actually part of ** already handled; single char wrap
                    inner = text[i + 1 : end]
                    # Skip if looks like emphasis of whitespace-only
                    if inner.strip():
                        _append(inner)
                        i = end + 1
                        continue
            _append(text[i])
            i += 1

    cleaned = "".join(result)
    # Final residue sweep: stray ** or __ sequences
    cleaned2 = re.sub(r"\*\*|__", "", cleaned)
    if cleaned2 != cleaned:
        # Bold ranges invalid after residue strip — recompute none (safe fallback)
        # Prefer keeping bold when only trailing junk removed from outside ranges
        if "**" in cleaned or "__" in cleaned:
            # Rebuild without bold if we had to strip residue from content
            bold_ranges = []
            cleaned = cleaned2
        else:
            cleaned = cleaned2
    return cleaned, bold_ranges


def strip_markdown_residue(text):
    """Normalize inline markdown that should not appear as literal body text."""
    if not text:
        return text
    clean, _ = find_inline_bold(text)
    # Backticks: `code` → code
    clean = re.sub(r"`([^`]+)`", r"\1", clean)
    # Stray leftover pipes from broken table fragments on non-table lines
    # (only collapse markdown separator leftovers like |---|)
    clean = re.sub(r"\|?\s*:?-{3,}:?\s*\|?", "", clean)
    # Collapse leftover lone emphasis markers
    clean = clean.replace("**", "").replace("__", "")
    return clean


def _is_table_row(line):
    """True for markdown table data/separator rows (pipe-delimited)."""
    stripped = line.strip()
    if not stripped.startswith("|"):
        return False
    # Require a closing pipe OR at least two pipes (row with cells)
    if stripped.count("|") < 2:
        return False
    # Reject lines that are clearly prose mentioning a pipe
    # Table rows should not start with list/heading markers after optional space
    if re.match(r"^\s*#{1,5}\s", line):
        return False
    return True


def _is_table_separator(line):
    """Markdown table separator: |---|:---| or |-| etc."""
    stripped = line.strip()
    if not stripped.startswith("|"):
        return False
    # Allow missing trailing pipe
    if stripped.endswith("|"):
        inner = stripped[1:-1]
    else:
        inner = stripped[1:]
    inner = inner.strip()
    if not inner or "-" not in inner:
        return False
    # Each cell is dashes with optional leading/trailing colon and spaces
    cells = inner.split("|")
    if not cells:
        return False
    cell_re = re.compile(r"^\s*:?-{1,}:?\s*$")
    return all(cell_re.match(c) is not None for c in cells if c != "")


def _parse_table_cells(line):
    """Split a table row into cell strings; strip cells; drop markdown residue."""
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    cells = [strip_markdown_residue(c.strip()) for c in stripped.split("|")]
    return cells


# ---------------------------------------------------------------------------
# XML escaping
# ---------------------------------------------------------------------------


def xml_escape(text):
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


# ---------------------------------------------------------------------------
# OOXML builders
# ---------------------------------------------------------------------------

# Namespace constants
NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS_WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
NS_PIC = "http://schemas.openxmlformats.org/drawingml/2006/picture"
NS_CT = "http://schemas.openxmlformats.org/package/2006/content-types"
NS_PR = "http://schemas.openxmlformats.org/package/2006/relationships"
NS_DC = "http://purl.org/dc/elements/1.1/"
NS_DCTERMS = "http://purl.org/dc/terms/"
NS_CP = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
NS_EP = "http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"


def _style_id(style_key):
    """Map internal style keys to OOXML style IDs."""
    mapping = {
        "TITLE": "Title",
        "SUBTITLE": "Subtitle",
        "HEADING_1": "Heading1",
        "HEADING_2": "Heading2",
        "HEADING_3": "Heading3",
        "NORMAL_TEXT": "Normal",
        "METADATA": "Normal",  # no built-in metadata style; use Normal + run props
        "BULLET": "ListParagraph",
        "NUMBERED": "ListParagraph",
    }
    return mapping.get(style_key, "Normal")


def _style_name(style_key):
    mapping = {
        "TITLE": "Title",
        "SUBTITLE": "Subtitle",
        "HEADING_1": "heading 1",
        "HEADING_2": "heading 2",
        "HEADING_3": "heading 3",
        "NORMAL_TEXT": "Normal",
        "METADATA": "Normal",
        "BULLET": "List Paragraph",
        "NUMBERED": "List Paragraph",
    }
    return mapping.get(style_key, "Normal")


def _half_pt(pt):
    """Word sizes are in half-points."""
    return str(int(pt * 2))


def _twentieth_pt(pt):
    """Spacing values are in twentieths of a point."""
    return str(int(pt * 20))


def _line_spacing_val(percent):
    """Line spacing in 240ths (240 = single)."""
    return str(int(240 * percent / 100))


def build_styles_xml(styles, font_family, line_spacing):
    """Build word/styles.xml."""
    parts = []
    parts.append('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>')
    parts.append(f'<w:styles xmlns:w="{NS_W}" xmlns:r="{NS_R}">')

    # DocDefaults
    parts.append(
        f"<w:docDefaults><w:rPrDefault><w:rPr>"
        f'<w:rFonts w:ascii="{xml_escape(font_family)}" w:hAnsi="{xml_escape(font_family)}" w:cs="{xml_escape(font_family)}"/>'
        f'<w:sz w:val="{_half_pt(11)}"/>'
        f'<w:szCs w:val="{_half_pt(11)}"/>'
        f"</w:rPr></w:rPrDefault>"
        f"<w:pPrDefault><w:pPr>"
        f'<w:spacing w:after="{_twentieth_pt(3)}" w:line="{_line_spacing_val(line_spacing)}" w:lineRule="auto"/>'
        f"</w:pPr></w:pPrDefault>"
        f"</w:docDefaults>"
    )

    # Normal style
    parts.append(
        f'<w:style w:type="paragraph" w:default="1" w:styleId="Normal">'
        f'<w:name w:val="Normal"/>'
        f'<w:pPr><w:spacing w:after="{_twentieth_pt(3)}" w:line="{_line_spacing_val(line_spacing)}" w:lineRule="auto"/></w:pPr>'
        f'<w:rPr><w:rFonts w:ascii="{xml_escape(font_family)}" w:hAnsi="{xml_escape(font_family)}" w:cs="{xml_escape(font_family)}"/></w:rPr>'
        f"</w:style>"
    )

    # ListParagraph for bullets/numbered
    parts.append(
        '<w:style w:type="paragraph" w:styleId="ListParagraph">'
        '<w:name w:val="List Paragraph"/>'
        '<w:basedOn w:val="Normal"/>'
        '<w:pPr><w:ind w:left="720"/><w:contextualSpacing/></w:pPr>'
        "</w:style>"
    )

    # Named styles for Title, Subtitle, Heading1-3
    named = [
        ("TITLE", "Title", "Title"),
        ("SUBTITLE", "Subtitle", "Subtitle"),
        ("HEADING_1", "Heading1", "heading 1"),
        ("HEADING_2", "Heading2", "heading 2"),
        ("HEADING_3", "Heading3", "heading 3"),
    ]

    for style_key, style_id, style_name in named:
        cfg = styles[style_key]
        hex_col = cfg.get("hex", "000000")
        parts.append(
            f'<w:style w:type="paragraph" w:styleId="{style_id}">'
            f'<w:name w:val="{xml_escape(style_name)}"/>'
            f'<w:basedOn w:val="Normal"/>'
            f"<w:pPr>"
            f'<w:spacing w:before="{_twentieth_pt(cfg["above"])}" w:after="{_twentieth_pt(cfg["below"])}" w:line="{_line_spacing_val(line_spacing)}" w:lineRule="auto"/>'
            f"</w:pPr>"
            f"<w:rPr>"
            f'<w:rFonts w:ascii="{xml_escape(cfg.get("font_family", font_family))}" w:hAnsi="{xml_escape(cfg.get("font_family", font_family))}" w:cs="{xml_escape(cfg.get("font_family", font_family))}"/>'
            f"{'<w:b/>' if cfg['bold'] else ''}"
            f"{'<w:i/>' if cfg.get('italic', False) else ''}"
            f'<w:color w:val="{hex_col}"/>'
            f'<w:sz w:val="{_half_pt(cfg["size"])}"/>'
            f'<w:szCs w:val="{_half_pt(cfg["size"])}"/>'
            f"</w:rPr>"
            f"</w:style>"
        )

    # Table styles (TableNormal first — TableGrid basedOn)
    parts.append(
        '<w:style w:type="table" w:default="1" w:styleId="TableNormal">'
        '<w:name w:val="Normal Table"/>'
        '<w:uiPriority w:val="99"/>'
        "<w:semiHidden/>"
        "<w:unhideWhenUsed/>"
        "<w:tblPr>"
        '<w:tblInd w:w="0" w:type="dxa"/>'
        "<w:tblCellMar>"
        '<w:top w:w="0" w:type="dxa"/>'
        '<w:left w:w="108" w:type="dxa"/>'
        '<w:bottom w:w="0" w:type="dxa"/>'
        '<w:right w:w="108" w:type="dxa"/>'
        "</w:tblCellMar>"
        "</w:tblPr>"
        "</w:style>"
    )
    parts.append(
        '<w:style w:type="table" w:styleId="TableGrid">'
        '<w:name w:val="Table Grid"/>'
        '<w:basedOn w:val="TableNormal"/>'
        "<w:tblPr>"
        "<w:tblBorders>"
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        "</w:tblBorders>"
        "</w:tblPr>"
        "</w:style>"
    )

    parts.append("</w:styles>")
    return "".join(parts)


def build_numbering_xml():
    """Build word/numbering.xml with hybridMultilevel bullet + numbered lists.

    Levels ilvl 0..8. Bullet glyphs cycle o / § / · style ASCII-safe Symbol
    font markers (Word-desktop safe; avoid bare Unicode bullets). Numbered
    levels cycle decimal / lowerLetter / lowerRoman.
    """
    # Indent: level 0 left=720 hanging=360; each deeper level +720
    bullet_glyphs = ["o", "§", "·", "o", "§", "·", "o", "§", "·"]
    num_fmts = [
        ("decimal", "%1."),
        ("lowerLetter", "%2."),
        ("lowerRoman", "%3."),
        ("decimal", "%4."),
        ("lowerLetter", "%5."),
        ("lowerRoman", "%6."),
        ("decimal", "%7."),
        ("lowerLetter", "%8."),
        ("lowerRoman", "%9."),
    ]

    def _bullet_lvl(ilvl):
        left = 720 + (ilvl * 720)
        hanging = 360
        glyph = bullet_glyphs[ilvl]
        return (
            f'<w:lvl w:ilvl="{ilvl}">'
            f'<w:start w:val="1"/>'
            f'<w:numFmt w:val="bullet"/>'
            f'<w:lvlText w:val="{glyph}"/>'
            f'<w:lvlJc w:val="left"/>'
            f'<w:pPr><w:ind w:left="{left}" w:hanging="{hanging}"/></w:pPr>'
            f'<w:rPr><w:rFonts w:ascii="Symbol" w:hAnsi="Symbol" w:hint="default"/></w:rPr>'
            f"</w:lvl>"
        )

    def _num_lvl(ilvl):
        left = 720 + (ilvl * 720)
        hanging = 360
        fmt, lvl_text = num_fmts[ilvl]
        return (
            f'<w:lvl w:ilvl="{ilvl}">'
            f'<w:start w:val="1"/>'
            f'<w:numFmt w:val="{fmt}"/>'
            f'<w:lvlText w:val="{lvl_text}"/>'
            f'<w:lvlJc w:val="left"/>'
            f'<w:pPr><w:ind w:left="{left}" w:hanging="{hanging}"/></w:pPr>'
            f"</w:lvl>"
        )

    bullet_lvls = "".join(_bullet_lvl(i) for i in range(9))
    num_lvls = "".join(_num_lvl(i) for i in range(9))

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:numbering xmlns:w="{NS_W}">'
        f'<w:abstractNum w:abstractNumId="0">'
        f'<w:nsid w:val="FFFFFFFE"/>'
        f'<w:multiLevelType w:val="hybridMultilevel"/>'
        f"{bullet_lvls}"
        f"</w:abstractNum>"
        f'<w:abstractNum w:abstractNumId="1">'
        f'<w:nsid w:val="FFFFFFFD"/>'
        f'<w:multiLevelType w:val="hybridMultilevel"/>'
        f"{num_lvls}"
        f"</w:abstractNum>"
        f'<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
        f'<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>'
        f"</w:numbering>"
    )


def _build_run(text, cfg, font_family, bold_override=None):
    """Build a <w:r> element string for a text run with inline bold support."""
    font_family = cfg.get("font_family", font_family)
    hex_col = cfg.get("hex", "000000")
    is_bold = cfg["bold"]
    is_italic = cfg.get("italic", False)
    size = cfg["size"]

    if bold_override is True:
        is_bold = True

    run_props = (
        f"<w:rPr>"
        f'<w:rFonts w:ascii="{xml_escape(font_family)}" w:hAnsi="{xml_escape(font_family)}" w:cs="{xml_escape(font_family)}"/>'
        f"{'<w:b/>' if is_bold else ''}"
        f"{'<w:i/>' if is_italic else ''}"
        f'<w:color w:val="{hex_col}"/>'
        f'<w:sz w:val="{_half_pt(size)}"/>'
        f'<w:szCs w:val="{_half_pt(size)}"/>'
        f"</w:rPr>"
    )
    return f'<w:r>{run_props}<w:t xml:space="preserve">{xml_escape(text)}</w:t></w:r>'


def _build_paragraph(
    style_key,
    text,
    styles,
    font_family,
    line_spacing,
    num_id=None,
    ilvl=0,
    table_header=False,
    primary_hex=None,
):
    """Build a <w:p> element string.

    ilvl: numbering level 0..8 for BULLET/NUMBERED (ignored otherwise).
    """
    cfg = styles.get(style_key, styles["NORMAL_TEXT"])
    style_id = _style_id(style_key)

    try:
        ilvl_i = int(ilvl or 0)
    except (TypeError, ValueError):
        ilvl_i = 0
    ilvl_i = max(0, min(8, ilvl_i))

    # Paragraph properties
    ppr_parts = []

    if table_header:
        # Table header cell paragraph — no special list, just normal
        ppr_parts.append('<w:pStyle w:val="Normal"/>')
    elif style_key in ("BULLET", "NUMBERED"):
        ppr_parts.append('<w:pStyle w:val="ListParagraph"/>')
        if num_id:
            ppr_parts.append(
                f'<w:numPr><w:ilvl w:val="{ilvl_i}"/><w:numId w:val="{num_id}"/></w:numPr>'
            )
    elif style_id != "Normal":
        ppr_parts.append(f'<w:pStyle w:val="{style_id}"/>')

    # Spacing
    if not table_header:
        ppr_parts.append(
            f'<w:spacing w:before="{_twentieth_pt(cfg["above"])}" '
            f'w:after="{_twentieth_pt(cfg["below"])}" '
            f'w:line="{_line_spacing_val(line_spacing)}" w:lineRule="auto"/>'
        )

    ppr = f"<w:pPr>{''.join(ppr_parts)}</w:pPr>" if ppr_parts else ""

    # Runs with inline bold support
    clean_text, bold_ranges = find_inline_bold(text)

    if not clean_text and not bold_ranges:
        # Empty paragraph
        return f"<w:p>{ppr}</w:p>"

    if bold_ranges:
        # Split into segments: normal / bold
        runs = []
        pos = 0
        for bs, be in bold_ranges:
            if pos < bs:
                runs.append(_build_run(clean_text[pos:bs], cfg, font_family))
            runs.append(
                _build_run(clean_text[bs:be], cfg, font_family, bold_override=True)
            )
            pos = be
        if pos < len(clean_text):
            runs.append(_build_run(clean_text[pos:], cfg, font_family))
        all_runs = "".join(runs)
    else:
        all_runs = _build_run(clean_text, cfg, font_family)

    return f"<w:p>{ppr}{all_runs}</w:p>"


def _build_table(rows, styles, font_family, line_spacing, primary_hex):
    """Build a <w:tbl> element string from parsed rows (first row = header)."""
    if not rows:
        return ""

    num_cols = max(len(r) for r in rows)
    # Pad short rows
    rows = [r + [""] * (num_cols - len(r)) for r in rows]

    parts = []
    # Table properties
    parts.append(
        "<w:tbl>"
        "<w:tblPr>"
        '<w:tblStyle w:val="TableGrid"/>'
        '<w:tblW w:w="0" w:type="auto"/>'
        "<w:tblBorders>"
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
        "</w:tblBorders>"
        '<w:tblLook w:val="04A3"/>'
        "</w:tblPr>"
        "<w:tblGrid>"
        + "".join(f'<w:gridCol w:w="{int(9000 / num_cols)}"/>' for _ in range(num_cols))
        + "</w:tblGrid>"
    )

    for row_idx, row_cells in enumerate(rows):
        is_header = row_idx == 0
        parts.append("<w:tr>")

        for cell_text in row_cells:
            # Cell properties
            if is_header:
                shading = (
                    f"<w:tcPr>"
                    f'<w:shd w:val="clear" w:color="auto" w:fill="{primary_hex}"/>'
                    f"</w:tcPr>"
                )
            else:
                shading = "<w:tcPr></w:tcPr>"
            parts.append(f"<w:tc>{shading}")

            # Build paragraph inside cell
            if is_header:
                # White bold text for header (md residue already stripped at parse)
                hdr_cfg = {
                    "size": 11,
                    "bold": True,
                    "italic": False,
                    "hex": "FFFFFF",
                    "r": 1.0,
                    "g": 1.0,
                    "b": 1.0,
                    "above": 0,
                    "below": 0,
                }
                clean, _bold_ranges = find_inline_bold(cell_text)
                run = _build_run(clean, hdr_cfg, font_family)
                parts.append(f'<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>{run}</w:p>')
            else:
                # Body cells: strip md residue + honor inline bold; no after-spacing
                cell_cfg = {
                    "size": 11,
                    "bold": False,
                    "italic": False,
                    "hex": styles.get("NORMAL_TEXT", {}).get("hex", "333333"),
                    "r": 0.2,
                    "g": 0.2,
                    "b": 0.2,
                    "above": 0,
                    "below": 0,
                }
                clean, bold_ranges = find_inline_bold(cell_text)
                if bold_ranges:
                    runs = []
                    pos = 0
                    for bs, be in bold_ranges:
                        if pos < bs:
                            runs.append(
                                _build_run(clean[pos:bs], cell_cfg, font_family)
                            )
                        runs.append(
                            _build_run(
                                clean[bs:be], cell_cfg, font_family, bold_override=True
                            )
                        )
                        pos = be
                    if pos < len(clean):
                        runs.append(_build_run(clean[pos:], cell_cfg, font_family))
                    run_xml = "".join(runs)
                else:
                    run_xml = _build_run(clean, cell_cfg, font_family)
                parts.append(
                    f'<w:p><w:pPr><w:spacing w:after="0"/></w:pPr>{run_xml}</w:p>'
                )

            parts.append("</w:tc>")

        parts.append("</w:tr>")

    parts.append("</w:tbl>")
    # Add an empty paragraph after table (required by Word)
    parts.append("<w:p/>")

    return "".join(parts)


def build_document_xml(
    content_file,
    styles,
    font_family,
    line_spacing,
    primary_hex,
    has_header=False,
    has_footer=False,
    body_images=None,
):
    """Build word/document.xml from content file.

    body_images: list of dicts with keys path, rel_id, media_name, width_emu,
    height_emu, name — already resolved by write_docx().
    Returns (document_xml, body_image_rels) where body_image_rels is a list of
    (rel_id, media_name) for document.xml.rels.
    """
    body_images = body_images or []
    by_path = {}
    for img in body_images:
        by_path[os.path.abspath(img["path"])] = img
        by_path[img["path"]] = img

    with open(content_file, encoding="utf-8") as f:
        lines = f.read().rstrip("\n").split("\n")

    # Group lines into blocks (text / table)
    blocks = []
    current_block = []
    current_type = "text"

    i = 0
    while i < len(lines):
        line = lines[i]
        if _is_table_row(line):
            if current_type != "table":
                if current_block:
                    blocks.append((current_type, current_block))
                current_block = []
                current_type = "table"
            current_block.append(line)
        else:
            if current_type == "table":
                blocks.append((current_type, current_block))
                current_block = []
                current_type = "text"
            current_block.append(line)
        i += 1

    if current_block:
        blocks.append((current_type, current_block))

    body_parts = []
    used_body_rels = []  # (rel_id, media_name)
    doc_pr_id = 10

    for block_type, block_lines in blocks:
        if block_type == "text":
            for line in block_lines:
                parsed = parse_line(line)
                style_key = parsed[0]
                text_val = parsed[1]
                ilvl = parsed[2] if len(parsed) > 2 else 0

                if style_key == "IMAGE":
                    img_path = text_val
                    abs_path = os.path.abspath(img_path) if img_path else ""
                    img = by_path.get(img_path) or by_path.get(abs_path)
                    if not img:
                        warn = f"[missing image: {img_path}]"
                        body_parts.append(
                            _build_paragraph(
                                "METADATA", warn, styles, font_family, line_spacing
                            )
                        )
                        continue
                    body_parts.append(
                        _build_image_paragraph(
                            img["rel_id"],
                            img["width_emu"],
                            img["height_emu"],
                            name=img.get("name") or "Picture",
                            doc_pr_id=doc_pr_id,
                        )
                    )
                    doc_pr_id += 1
                    used_body_rels.append((img["rel_id"], img["media_name"]))
                    continue

                # Normalize markdown residue for non-image text
                if style_key != "IMAGE":
                    text_val = (
                        text_val  # find_inline_bold inside _build_paragraph strips **
                    )

                if style_key == "BULLET":
                    para = _build_paragraph(
                        style_key,
                        text_val,
                        styles,
                        font_family,
                        line_spacing,
                        num_id=1,
                        ilvl=ilvl,
                    )
                elif style_key == "NUMBERED":
                    para = _build_paragraph(
                        style_key,
                        text_val,
                        styles,
                        font_family,
                        line_spacing,
                        num_id=2,
                        ilvl=ilvl,
                    )
                else:
                    para = _build_paragraph(
                        style_key, text_val, styles, font_family, line_spacing
                    )
                body_parts.append(para)

        elif block_type == "table":
            rows = []
            for line in block_lines:
                if _is_table_separator(line):
                    # Separator confirms prior row is header (GFM). Keep first data row
                    # as header regardless; skip separator junk so |--- never emits.
                    continue
                cells = _parse_table_cells(line)
                # Skip empty residue-only rows
                if not any(c.strip() for c in cells):
                    continue
                rows.append(cells)
            if rows:
                # If the only row looks like a separator slipped through, drop it
                body_parts.append(
                    _build_table(rows, styles, font_family, line_spacing, primary_hex)
                )

    sectpr_inner = []
    if has_header:
        sectpr_inner.append('<w:headerReference w:type="default" r:id="rIdHeader1"/>')
    if has_footer:
        sectpr_inner.append('<w:footerReference w:type="default" r:id="rIdFooter1"/>')

    sectpr = (
        f"<w:sectPr>"
        f"{''.join(sectpr_inner)}"
        f'<w:pgSz w:w="12240" w:h="15840"/>'
        f'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
        f"</w:sectPr>"
    )
    body_parts.append(sectpr)
    body_xml = "".join(body_parts)

    document_xml = (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document xmlns:w="{NS_W}" xmlns:r="{NS_R}" '
        f'xmlns:wp="{NS_WP}" xmlns:a="{NS_A}" xmlns:pic="{NS_PIC}">'
        f"<w:body>{body_xml}</w:body>"
        f"</w:document>"
    )
    return document_xml, used_body_rels


def _build_drawing_xml(rel_id, width_emu, height_emu, name="Picture", doc_pr_id=1):
    """Inline DrawingML for a picture related by rel_id (part-local)."""
    return (
        f"<w:drawing>"
        f'<wp:inline distT="0" distB="0" distL="0" distR="0">'
        f'<wp:extent cx="{width_emu}" cy="{height_emu}"/>'
        f'<wp:effectExtent l="0" t="0" r="0" b="0"/>'
        f'<wp:docPr id="{doc_pr_id}" name="{xml_escape(name)}"/>'
        f"<wp:cNvGraphicFramePr>"
        f'<a:graphicFrameLocks xmlns:a="{NS_A}" noChangeAspect="1"/>'
        f"</wp:cNvGraphicFramePr>"
        f'<a:graphic xmlns:a="{NS_A}">'
        f'<a:graphicData uri="{NS_PIC}">'
        f'<pic:pic xmlns:pic="{NS_PIC}">'
        f"<pic:nvPicPr>"
        f'<pic:cNvPr id="{doc_pr_id}" name="{xml_escape(name)}"/>'
        f"<pic:cNvPicPr/>"
        f"</pic:nvPicPr>"
        f"<pic:blipFill>"
        f'<a:blip r:embed="{rel_id}"/>'
        f"<a:stretch><a:fillRect/></a:stretch>"
        f"</pic:blipFill>"
        f"<pic:spPr>"
        f"<a:xfrm>"
        f'<a:off x="0" y="0"/>'
        f'<a:ext cx="{width_emu}" cy="{height_emu}"/>'
        f"</a:xfrm>"
        f'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
        f"</pic:spPr>"
        f"</pic:pic>"
        f"</a:graphicData>"
        f"</a:graphic>"
        f"</wp:inline>"
        f"</w:drawing>"
    )


def _build_image_paragraph(
    rel_id, width_emu, height_emu, name="Picture", doc_pr_id=1, align="left"
):
    """Body paragraph containing a single inline image."""
    drawing = _build_drawing_xml(
        rel_id, width_emu, height_emu, name=name, doc_pr_id=doc_pr_id
    )
    return (
        f'<w:p><w:pPr><w:jc w:val="{align}"/><w:spacing w:before="120" w:after="120"/></w:pPr>'
        f"<w:r>{drawing}</w:r></w:p>"
    )


def build_part_image_rels_xml(rel_id, media_name):
    """Build header/footer part-local relationships for an image.

    CRITICAL: Images drawn in header1.xml / footer1.xml MUST be related from
    word/_rels/header1.xml.rels (or footer1.xml.rels), NOT document.xml.rels.
    Word Online drops drawings whose r:embed target is missing from the part.
    """
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{NS_PR}">'
        f'<Relationship Id="{rel_id}" '
        f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" '
        f'Target="media/{media_name}"/>'
        f"</Relationships>"
    )


def build_header_xml(logo_rel_id=None, logo_width_emu=2286000, logo_height_emu=228600):
    """Build word/header1.xml. Logo optional (r:embed must resolve via header1.xml.rels)."""
    if logo_rel_id:
        drawing = _build_drawing_xml(
            logo_rel_id, logo_width_emu, logo_height_emu, name="Logo", doc_pr_id=1
        )
        body = f'<w:p><w:pPr><w:jc w:val="left"/></w:pPr><w:r>{drawing}</w:r></w:p>'
    else:
        body = "<w:p/>"

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:hdr xmlns:w="{NS_W}" xmlns:r="{NS_R}" '
        f'xmlns:wp="{NS_WP}" xmlns:a="{NS_A}" xmlns:pic="{NS_PIC}">'
        f"{body}"
        f"</w:hdr>"
    )


def build_footer_xml(footer_text=None):
    """Build word/footer1.xml."""
    if footer_text:
        body = (
            f'<w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
            f'<w:r><w:rPr><w:sz w:val="18"/><w:color w:val="737373"/></w:rPr>'
            f'<w:t xml:space="preserve">{xml_escape(footer_text)}</w:t></w:r>'
            f"</w:p>"
        )
    else:
        body = "<w:p/>"

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:ftr xmlns:w="{NS_W}" xmlns:r="{NS_R}">'
        f"{body}"
        f"</w:ftr>"
    )


def build_settings_xml():
    """word/settings.xml — Word desktop expects this part on modern docs."""
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:settings xmlns:w="{NS_W}">'
        f'<w:zoom w:percent="100"/>'
        f'<w:defaultTabStop w:val="720"/>'
        f'<w:characterSpacingControl w:val="doNotCompress"/>'
        f"<w:compat>"
        f'<w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>'
        f"</w:compat>"
        f"</w:settings>"
    )


def build_font_table_xml(font_family):
    """word/fontTable.xml — declare fonts used in the document."""
    ff = xml_escape(font_family)
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:fonts xmlns:w="{NS_W}">'
        f'<w:font w:name="{ff}">'
        f'<w:panose1 w:val="020F0502020204030204"/>'
        f'<w:charset w:val="00"/>'
        f'<w:family w:val="swiss"/>'
        f'<w:pitch w:val="variable"/>'
        f"</w:font>"
        f'<w:font w:name="Symbol">'
        f'<w:panose1 w:val="05050102010706020507"/>'
        f'<w:charset w:val="02"/>'
        f'<w:family w:val="roman"/>'
        f'<w:pitch w:val="variable"/>'
        f"</w:font>"
        f'<w:font w:name="Times New Roman">'
        f'<w:charset w:val="00"/>'
        f'<w:family w:val="roman"/>'
        f'<w:pitch w:val="variable"/>'
        f"</w:font>"
        f"</w:fonts>"
    )


def build_content_types_xml(has_header=False, has_footer=False, image_exts=None):
    """Build [Content_Types].xml."""
    overrides = [
        (
            "/word/document.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        ),
        (
            "/word/styles.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
        ),
        (
            "/word/numbering.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml",
        ),
        (
            "/word/settings.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml",
        ),
        (
            "/word/fontTable.xml",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml",
        ),
        (
            "/docProps/core.xml",
            "application/vnd.openxmlformats-package.core-properties+xml",
        ),
        (
            "/docProps/app.xml",
            "application/vnd.openxmlformats-officedocument.extended-properties+xml",
        ),
    ]
    if has_header:
        overrides.append(
            (
                "/word/header1.xml",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml",
            )
        )
    if has_footer:
        overrides.append(
            (
                "/word/footer1.xml",
                "application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml",
            )
        )

    default_ext = (
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
    )
    ext_map = {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "gif": "image/gif",
        "bmp": "image/bmp",
        "webp": "image/webp",
    }
    for ext in sorted(set(image_exts or [])):
        ct = ext_map.get(ext.lower())
        if ct:
            default_ext += f'<Default Extension="{ext.lower()}" ContentType="{ct}"/>'

    overrides_xml = "".join(
        f'<Override PartName="{part}" ContentType="{ct}"/>' for part, ct in overrides
    )

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Types xmlns="{NS_CT}">{default_ext}{overrides_xml}</Types>'
    )


def build_root_rels_xml():
    """Build _rels/.rels."""
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{NS_PR}">'
        f'<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
        f'<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
        f'<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
        f"</Relationships>"
    )


def build_document_rels_xml(has_header=False, has_footer=False, body_image_rels=None):
    """Build word/_rels/document.xml.rels.

    body_image_rels: list of (rel_id, media_name) for images drawn in document.xml.
    Header/footer logos are NOT listed here — they belong in header1.xml.rels /
    footer1.xml.rels (part-local relationships).
    """
    rels = [
        (
            "rIdStyles",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles",
            "styles.xml",
        ),
        (
            "rIdNumbering",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering",
            "numbering.xml",
        ),
        (
            "rIdSettings",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings",
            "settings.xml",
        ),
        (
            "rIdFontTable",
            "http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable",
            "fontTable.xml",
        ),
    ]
    if has_header:
        rels.append(
            (
                "rIdHeader1",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/header",
                "header1.xml",
            )
        )
    if has_footer:
        rels.append(
            (
                "rIdFooter1",
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer",
                "footer1.xml",
            )
        )
    for rid, media_name in body_image_rels or []:
        rels.append(
            (
                rid,
                "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image",
                f"media/{media_name}",
            )
        )

    rels_xml = "".join(
        f'<Relationship Id="{rid}" Type="{rtype}" Target="{target}"/>'
        for rid, rtype, target in rels
    )

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Relationships xmlns="{NS_PR}">{rels_xml}</Relationships>'
    )


def build_core_xml(title=None):
    """Build docProps/core.xml."""
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: UP017
    title_xml = f"<dc:title>{xml_escape(title)}</dc:title>" if title else "<dc:title/>"

    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<cp:coreProperties xmlns:cp="{NS_CP}" xmlns:dc="{NS_DC}" '
        f'xmlns:dcterms="{NS_DCTERMS}" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
        f"{title_xml}"
        f"<dc:creator>OpenClaw</dc:creator>"
        f"<cp:lastModifiedBy>OpenClaw</cp:lastModifiedBy>"
        f'<dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created>'
        f'<dcterms:modified xsi:type="dcterms:W3CDTF">{now}</dcterms:modified>'
        f"</cp:coreProperties>"
    )


def build_app_xml():
    """Build docProps/app.xml."""
    return (
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<Properties xmlns="{NS_EP}" '
        f'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
        f"<Application>OpenClaw word-docs</Application>"
        f"<DocSecurity>0</DocSecurity>"
        f"<ScaleCrop>false</ScaleCrop>"
        f"<SharedDoc>false</SharedDoc>"
        f"<HyperlinksChanged>false</HyperlinksChanged>"
        f"<AppVersion>16.0000</AppVersion>"
        f"</Properties>"
    )


# ---------------------------------------------------------------------------
# PNG helpers (for logo embedding)
# ---------------------------------------------------------------------------


def read_png_dimensions(png_bytes):
    """Read width/height from a PNG file. Returns (width, height) in pixels."""
    if len(png_bytes) < 24:
        return (1, 1)
    # PNG header is 8 bytes, then IHDR chunk: 4 length + 4 type + 4 width + 4 height
    if png_bytes[:8] != b"\x89PNG\r\n\x1a\n":
        return (1, 1)
    width = struct.unpack(">I", png_bytes[16:20])[0]
    height = struct.unpack(">I", png_bytes[20:24])[0]
    return (width, height)


def read_image_dimensions(image_bytes, ext):
    """Best-effort dimensions. PNG fully supported; other formats fall back to 1x1."""
    ext = (ext or "").lower().lstrip(".")
    if ext == "png":
        return read_png_dimensions(image_bytes)
    # JPEG SOF markers (minimal) — best effort
    if ext in ("jpg", "jpeg") and image_bytes[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(image_bytes):
            if image_bytes[i] != 0xFF:
                i += 1
                continue
            marker = image_bytes[i + 1]
            if marker in (0xC0, 0xC1, 0xC2):
                h = struct.unpack(">H", image_bytes[i + 5 : i + 7])[0]
                w = struct.unpack(">H", image_bytes[i + 7 : i + 9])[0]
                return (w, h)
            if marker == 0xD9:
                break
            if marker in (0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0x01, 0x00):
                i += 2
                continue
            if i + 4 > len(image_bytes):
                break
            seglen = struct.unpack(">H", image_bytes[i + 2 : i + 4])[0]
            i += 2 + seglen
        return (1, 1)
    return (1, 1)


def pixels_to_emu(px, dpi=96):
    """Convert pixels to EMUs (914400 EMU per inch)."""
    return int(px * 914400 / dpi)


def scale_to_max_width(width_px, height_px, max_width_in=2.5, dpi=96):
    """Scale pixel dims to EMUs, capping width to max_width_in inches."""
    w_emu = pixels_to_emu(width_px, dpi=dpi)
    h_emu = pixels_to_emu(height_px, dpi=dpi)
    max_w = int(max_width_in * 914400)
    if w_emu > max_w and w_emu > 0:
        scale = max_w / w_emu
        w_emu = int(max_w)
        h_emu = int(h_emu * scale)
    # Guard zero dims
    if w_emu <= 0:
        w_emu = max_w
    if h_emu <= 0:
        h_emu = int(max_w * 0.3)
    return w_emu, h_emu


def collect_body_image_paths(content_file):
    """Scan content file for !image / markdown image lines; return ordered unique paths."""
    paths = []
    seen = set()
    with open(content_file, encoding="utf-8") as f:
        for line in f.read().splitlines():
            parsed = parse_line(line)
            style, text = parsed[0], parsed[1]
            if style != "IMAGE" or not text:
                continue
            key = os.path.abspath(text)
            if key in seen:
                continue
            seen.add(key)
            paths.append(text)
    return paths


# ---------------------------------------------------------------------------
# Main docx writer
# ---------------------------------------------------------------------------


def write_docx(
    out_path,
    content_file,
    styles,
    font_family,
    line_spacing,
    primary_hex,
    logo_path=None,
    logo_placement="header",
    footer_text=None,
    title=None,
):
    """Write a .docx file. Returns absolute path of written file."""

    has_logo = logo_path is not None and os.path.isfile(logo_path)
    has_header = has_logo and logo_placement == "header"
    # Footer exists if text provided OR logo placed in footer
    has_footer = (footer_text is not None) or (has_logo and logo_placement == "footer")
    # Always create header if logo-header OR if we want empty header? only when logo header
    # Also create header when only logo header
    if has_logo and logo_placement == "header":
        has_header = True

    # --- Logo ---
    logo_bytes = None
    logo_ext = "png"
    logo_width_emu = 2286000
    logo_height_emu = 228600
    logo_rel_id = "rIdLogo"
    logo_media_name = "logo.png"
    if has_logo:
        with open(logo_path, "rb") as f:
            logo_bytes = f.read()
        logo_ext = os.path.splitext(logo_path)[1].lstrip(".").lower() or "png"
        if logo_ext not in ("png", "jpg", "jpeg", "gif", "bmp", "webp"):
            logo_ext = "png"
        logo_media_name = f"logo.{logo_ext}"
        w, h = read_image_dimensions(logo_bytes, logo_ext)
        logo_width_emu, logo_height_emu = scale_to_max_width(w, h, max_width_in=2.5)

    # --- Body images from content ---
    body_images = []
    image_exts = set()
    if has_logo:
        image_exts.add(logo_ext)
    for idx, img_path in enumerate(collect_body_image_paths(content_file), start=1):
        if not os.path.isfile(img_path):
            # still register so document can emit missing placeholder
            body_images.append(
                {
                    "path": img_path,
                    "rel_id": f"rIdImg{idx}",
                    "media_name": f"image{idx}.png",
                    "width_emu": 2286000,
                    "height_emu": 1143000,
                    "name": f"Picture{idx}",
                    "bytes": None,
                    "ext": "png",
                    "missing": True,
                }
            )
            continue
        with open(img_path, "rb") as f:
            data = f.read()
        ext = os.path.splitext(img_path)[1].lstrip(".").lower() or "png"
        if ext not in ("png", "jpg", "jpeg", "gif", "bmp", "webp"):
            ext = "png"
        image_exts.add(ext)
        w, h = read_image_dimensions(data, ext)
        # Body images can be a bit wider
        w_emu, h_emu = scale_to_max_width(w, h, max_width_in=5.5)
        media_name = f"image{idx}.{ext}"
        body_images.append(
            {
                "path": img_path,
                "rel_id": f"rIdImg{idx}",
                "media_name": media_name,
                "width_emu": w_emu,
                "height_emu": h_emu,
                "name": f"Picture{idx}",
                "bytes": data,
                "ext": ext,
                "missing": False,
            }
        )

    # Build XML parts
    content_types_xml = build_content_types_xml(
        has_header=has_header, has_footer=has_footer, image_exts=image_exts
    )
    root_rels_xml = build_root_rels_xml()
    document_xml, used_body_rels = build_document_xml(
        content_file,
        styles,
        font_family,
        line_spacing,
        primary_hex,
        has_header=has_header,
        has_footer=has_footer,
        body_images=body_images,
    )
    styles_xml = build_styles_xml(styles, font_family, line_spacing)
    numbering_xml = build_numbering_xml()
    settings_xml = build_settings_xml()
    font_table_xml = build_font_table_xml(font_family)
    # Only include body image rels that were actually drawn (exist + referenced)
    doc_rels_xml = build_document_rels_xml(
        has_header=has_header, has_footer=has_footer, body_image_rels=used_body_rels
    )
    core_xml = build_core_xml(title=title)
    app_xml = build_app_xml()

    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", content_types_xml)
        zf.writestr("_rels/.rels", root_rels_xml)
        zf.writestr("word/document.xml", document_xml)
        zf.writestr("word/styles.xml", styles_xml)
        zf.writestr("word/numbering.xml", numbering_xml)
        zf.writestr("word/settings.xml", settings_xml)
        zf.writestr("word/fontTable.xml", font_table_xml)
        zf.writestr("word/_rels/document.xml.rels", doc_rels_xml)
        zf.writestr("docProps/core.xml", core_xml)
        zf.writestr("docProps/app.xml", app_xml)

        # Header with part-local image relationship (THE fix for Word Online)
        if has_header:
            zf.writestr(
                "word/header1.xml",
                build_header_xml(
                    logo_rel_id=logo_rel_id
                    if (has_logo and logo_placement == "header")
                    else None,
                    logo_width_emu=logo_width_emu,
                    logo_height_emu=logo_height_emu,
                ),
            )
            if has_logo and logo_placement == "header":
                zf.writestr(
                    "word/_rels/header1.xml.rels",
                    build_part_image_rels_xml(logo_rel_id, logo_media_name),
                )

        # Footer
        if has_footer:
            if has_logo and logo_placement == "footer":
                zf.writestr(
                    "word/footer1.xml",
                    _build_footer_with_logo(
                        logo_rel_id,
                        logo_width_emu,
                        logo_height_emu,
                        footer_text,
                        font_family,
                    ),
                )
                zf.writestr(
                    "word/_rels/footer1.xml.rels",
                    build_part_image_rels_xml(logo_rel_id, logo_media_name),
                )
            else:
                zf.writestr("word/footer1.xml", build_footer_xml(footer_text))

        # Media parts
        if has_logo and logo_bytes is not None:
            zf.writestr(f"word/media/{logo_media_name}", logo_bytes)
        for img in body_images:
            if img.get("bytes") is not None and not img.get("missing"):
                zf.writestr(f"word/media/{img['media_name']}", img["bytes"])

    return os.path.abspath(out_path)


def _build_footer_with_logo(
    logo_rel_id, width_emu, height_emu, footer_text, font_family
):
    """Build footer XML with logo image and optional text."""
    drawing = _build_drawing_xml(
        logo_rel_id, width_emu, height_emu, name="FooterLogo", doc_pr_id=2
    )
    parts = [
        f'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:ftr xmlns:w="{NS_W}" xmlns:r="{NS_R}" '
        f'xmlns:wp="{NS_WP}" xmlns:a="{NS_A}" xmlns:pic="{NS_PIC}">'
        f'<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r>{drawing}</w:r></w:p>'
    ]
    if footer_text:
        parts.append(
            f'<w:p><w:pPr><w:jc w:val="center"/></w:pPr>'
            f'<w:r><w:rPr><w:sz w:val="18"/><w:color w:val="737373"/></w:rPr>'
            f'<w:t xml:space="preserve">{xml_escape(footer_text)}</w:t></w:r>'
            f"</w:p>"
        )
    parts.append("</w:ftr>")
    return "".join(parts)


def _resolve_primary_hex(styles):
    """Get the primary color hex from TITLE style (fallback to H1, then default)."""
    for key in ("TITLE", "HEADING_1"):
        hex_val = styles.get(key, {}).get("hex")
        if hex_val:
            return hex_val
    return "1A1A2E"


# ---------------------------------------------------------------------------
# Validate dump (plain text + tables for agent diff before upload)
# ---------------------------------------------------------------------------


def build_validate_dump(content_file):
    """Return plain-text dump of parsed content (text + table cells + list levels)."""
    with open(content_file, encoding="utf-8") as f:
        lines = f.read().rstrip("\n").split("\n")

    blocks = []
    current_block = []
    current_type = "text"
    for line in lines:
        if _is_table_row(line):
            if current_type != "table":
                if current_block:
                    blocks.append((current_type, current_block))
                current_block = []
                current_type = "table"
            current_block.append(line)
        else:
            if current_type == "table":
                blocks.append((current_type, current_block))
                current_block = []
                current_type = "text"
            current_block.append(line)
    if current_block:
        blocks.append((current_type, current_block))

    out = []
    out.append("# word-docs validate-dump")
    out.append(f"# source: {content_file}")
    out.append("")

    for block_type, block_lines in blocks:
        if block_type == "text":
            for line in block_lines:
                parsed = parse_line(line)
                style_key = parsed[0]
                text_val = parsed[1]
                ilvl = parsed[2] if len(parsed) > 2 else 0
                if style_key == "IMAGE":
                    out.append(f"[IMAGE] {text_val}")
                    continue
                clean, bold_ranges = find_inline_bold(text_val)
                bold_note = f" bold_spans={bold_ranges}" if bold_ranges else ""
                if style_key in ("BULLET", "NUMBERED"):
                    out.append(f"[{style_key} ilvl={ilvl}] {clean}{bold_note}")
                elif clean == "" and style_key == "NORMAL_TEXT":
                    out.append("[BLANK]")
                else:
                    out.append(f"[{style_key}] {clean}{bold_note}")
            out.append("")
        else:
            out.append("[TABLE]")
            row_i = 0
            for line in block_lines:
                if _is_table_separator(line):
                    out.append("  --- (separator skipped)")
                    continue
                cells = _parse_table_cells(line)
                role = "header" if row_i == 0 else f"row{row_i}"
                # Pretty cell dump
                cell_bits = " | ".join(cells)
                out.append(f"  [{role}] {cell_bits}")
                for ci, c in enumerate(cells):
                    out.append(f"    cell[{ci}]={c!r}")
                row_i += 1
            out.append("")

    return "\n".join(out).rstrip() + "\n"


def write_validate_dump(content_file, dump_path):
    """Write validate dump to dump_path; return absolute path."""
    text = build_validate_dump(content_file)
    parent = os.path.dirname(os.path.abspath(dump_path))
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(dump_path, "w", encoding="utf-8") as f:
        f.write(text)
    return os.path.abspath(dump_path)


# ---------------------------------------------------------------------------
# Self-check / smoke tests
# ---------------------------------------------------------------------------


def _self_check():
    """Lightweight unit-style checks (no pytest). Returns list of error strings."""
    errors = []

    # Nested list parse
    cases = [
        ("- top", ("BULLET", "top", 0)),
        ("  - nested", ("BULLET", "nested", 1)),
        ("    * deeper", ("BULLET", "deeper", 2)),
        ("\t- tabbed", ("BULLET", "tabbed", 1)),
        ("1. one", ("NUMBERED", "one", 0)),
        ("  2. two", ("NUMBERED", "two", 1)),
        ("- flat", ("BULLET", "flat", 0)),
    ]
    for line, expected in cases:
        got = parse_line(line)
        if got != expected:
            errors.append(f"parse_line({line!r}) => {got!r}, want {expected!r}")

    # Inline bold + residue
    cleaned, ranges = find_inline_bold("Hello **world** x")
    if cleaned != "Hello world x" or ranges != [(6, 11)]:
        errors.append(f"find_inline_bold bold failed: {cleaned!r} {ranges!r}")
    cleaned, ranges = find_inline_bold("no close **bold")
    if "**" in cleaned:
        errors.append(f"residue ** leaked: {cleaned!r}")
    cleaned, _ = find_inline_bold("use *italic* here")
    if "*" in cleaned or cleaned != "use italic here":
        errors.append(f"italic strip failed: {cleaned!r}")

    # Table separator / header detection
    if not _is_table_separator("|---|---|"):
        errors.append("separator |---|---| not detected")
    if not _is_table_separator("| :--- | ---: |"):
        errors.append("alignment separator not detected")
    if _is_table_separator("| a | b |"):
        errors.append("data row misclassified as separator")
    if not _is_table_row("| a | b |"):
        errors.append("table row not detected")

    cells = _parse_table_cells("| **A** | b |")
    if cells != ["A", "b"]:
        errors.append(f"table cell md strip failed: {cells!r}")

    # numbering xml has ilvl 0..8
    num_xml = build_numbering_xml()
    for i in range(9):
        if f'w:ilvl="{i}"' not in num_xml:
            errors.append(f"numbering missing ilvl {i}")
    if (
        num_xml.count("w:abstractNum ") < 2
        and num_xml.count("w:abstractNum w:abstractNumId") < 2
    ):
        errors.append("expected two abstractNum definitions")

    # Round-trip mini docx in memory dir
    import tempfile

    td = tempfile.mkdtemp(prefix="worddocs-smoke-")
    try:
        content = os.path.join(td, "c.txt")
        with open(content, "w", encoding="utf-8") as f:
            f.write(
                "# Title\n"
                "- L0\n"
                "  - L1\n"
                "    - L2\n"
                "Plain with **bold** and *em*.\n"
                "| H1 | H2 |\n"
                "|----|----|\n"
                "| **a** | b |\n"
            )
        out = os.path.join(td, "out.docx")
        dump = os.path.join(td, "dump.txt")
        styles, font_family, line_spacing = _apply_config_data({})
        # _apply_config_data returns 3-tuple
        primary = _resolve_primary_hex(styles)
        write_docx(out, content, styles, font_family, line_spacing, primary)
        write_validate_dump(content, dump)
        with zipfile.ZipFile(out, "r") as zf:
            bad = zf.testzip()
            if bad:
                errors.append(f"testzip bad entry: {bad}")
            doc = zf.read("word/document.xml").decode("utf-8")
            num = zf.read("word/numbering.xml").decode("utf-8")
            # required parts
            for part in (
                "word/settings.xml",
                "word/fontTable.xml",
                "word/styles.xml",
                "[Content_Types].xml",
            ):
                if part not in zf.namelist():
                    errors.append(f"missing part {part}")
        if 'w:ilvl w:val="0"' not in doc and 'w:ilvl w:val="0"' not in doc.replace(
            " ", ""
        ):
            # namespace form
            if 'w:val="0"' not in doc or "w:ilvl" not in doc:
                errors.append("document.xml missing ilvl for lists")
        if 'w:ilvl w:val="1"' not in doc and not re.search(
            r'w:ilvl[^>]*w:val="1"', doc
        ):
            errors.append("document.xml missing ilvl=1")
        if 'w:ilvl w:val="2"' not in doc and not re.search(
            r'w:ilvl[^>]*w:val="2"', doc
        ):
            errors.append("document.xml missing ilvl=2")
        if "**" in doc:
            errors.append("literal ** found in document.xml")
        if "|---" in doc or "|----|" in doc:
            errors.append("table separator residue in document.xml")
        dump_txt = open(dump, encoding="utf-8").read()
        if "BULLET ilvl=2" not in dump_txt and "[BULLET ilvl=2]" not in dump_txt:
            errors.append(
                "validate dump missing nested bullet: " + repr(dump_txt[:400])
            )
        if "[TABLE]" not in dump_txt:
            errors.append("validate dump missing TABLE section")
        if "bold" not in dump_txt.lower() and "world" not in dump_txt:
            pass  # optional
        # numbering levels 0-8 present
        for i in range(9):
            if f'w:ilvl="{i}"' not in num:
                errors.append(f"packaged numbering missing ilvl {i}")
    finally:
        import shutil

        shutil.rmtree(td, ignore_errors=True)

    return errors


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main():
    parser = argparse.ArgumentParser(description="Stdlib-only Word .docx writer")
    parser.add_argument("output", nargs="?", help="Output .docx path")
    parser.add_argument("content", nargs="?", help="Content file path")
    parser.add_argument("--brand", help="BRAND.md path")
    parser.add_argument("--brand-json", help="brand.json path")
    parser.add_argument("--style-config", help="style-config.json path")
    parser.add_argument("--logo", help="Logo PNG path")
    parser.add_argument(
        "--logo-header", action="store_true", help="Place logo in header (default)"
    )
    parser.add_argument(
        "--logo-footer", action="store_true", help="Place logo in footer"
    )
    parser.add_argument("--footer-text", help="Footer text")
    parser.add_argument("--title", help="Core property title")
    parser.add_argument(
        "--validate-dump",
        metavar="OUT.txt",
        help="Also write plain-text + table cell dump for agent diff/QA",
    )
    parser.add_argument(
        "--self-check",
        action="store_true",
        help="Run built-in smoke checks and exit (0=pass)",
    )

    args = parser.parse_args()

    if args.self_check:
        errs = _self_check()
        if errs:
            print("SELF-CHECK FAIL", file=sys.stderr)
            for e in errs:
                print(f"  - {e}", file=sys.stderr)
            sys.exit(1)
        print("SELF-CHECK OK")
        sys.exit(0)

    if not args.output or not args.content:
        parser.error("output and content are required unless --self-check")

    # Load style config
    styles, font_family, line_spacing = load_style_config(
        config_path=args.style_config,
        brand_md_path=args.brand,
        brand_json_path=args.brand_json,
    )

    primary_hex = _resolve_primary_hex(styles)

    # Determine logo placement
    logo_placement = "footer" if args.logo_footer else "header"
    logo_path = args.logo

    try:
        abs_path = write_docx(
            args.output,
            args.content,
            styles,
            font_family,
            line_spacing,
            primary_hex=primary_hex,
            logo_path=logo_path,
            logo_placement=logo_placement,
            footer_text=args.footer_text,
            title=args.title,
        )
        print(abs_path)
        if args.validate_dump:
            dump_path = write_validate_dump(args.content, args.validate_dump)
            print(dump_path)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
