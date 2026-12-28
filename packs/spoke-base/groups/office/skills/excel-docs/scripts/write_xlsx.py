#!/usr/bin/env python3
"""
Stdlib-only Excel .xlsx writer.

Usage:
    python3 write_xlsx.py <OUT.xlsx> <CONTENT_FILE> \
        [--brand BRAND.md] [--brand-json brand.json] [--style-config style.json] \
        [--title "..."]

Content mini-language:
    @sheet Sales
    | Month | Revenue | Cost |
    |-------|---------|------|
    | Jan | 100 | 40 |
    | Feb | 120 | 45 |
    | Total | =SUM(B2:B3) | =SUM(C2:C3) |

    @sheet Summary
    | Metric | Value |
    |--------|-------|
    | Note | plain |

- First non-separator row of each table = header (bold white on primary fill).
- Numbers become numeric cells; text goes through shared strings.
- Cell text starting with '=' becomes a formula cell (<f>).
- Default single sheet "Sheet1" if no @sheet markers.

ZERO third-party imports — pure stdlib zipfile + XML string templates.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import sys
import zipfile
from typing import Any, Union

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------

DEFAULT_FONT_FAMILY = "Calibri"
DEFAULT_FONT_SIZE = 11  # pt
DEFAULT_HEADER_FONT_SIZE = 11  # pt
DEFAULT_PRIMARY = "#1F4E79"
DEFAULT_BODY_COLOR = "#333333"
DEFAULT_HEADER_TEXT = "#FFFFFF"
DEFAULT_BORDER = "#D0D0D0"

# Column width heuristic (Excel character units)
DEFAULT_COL_WIDTH = 14
MIN_COL_WIDTH = 8
MAX_COL_WIDTH = 48


# ---------------------------------------------------------------------------
# Color / brand helpers (parity with word-docs)
# ---------------------------------------------------------------------------


def hex_to_ooxml(hex_color: str) -> str:
    """Convert #RRGGBB or RRGGBB to OOXML hex (no #, uppercase)."""
    h = hex_color.lstrip("#").strip().upper()
    if len(h) == 3:
        h = "".join(c * 2 for c in h)
    if len(h) == 8:  # AARRGGBB → RRGGBB
        h = h[2:]
    return h


def _strip_backticks(s: str) -> str:
    s = s.strip()
    if s.startswith("`") and s.endswith("`"):
        s = s[1:-1]
    return s


def parse_brand_md(path: str) -> dict[str, Any]:
    """Parse BRAND.md → {colors, fonts, logo}."""
    with open(path, encoding="utf-8") as f:
        text = f.read()

    colors: dict[str, str] = {}
    fonts: dict[str, str] = {}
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
                token = m.group(1).strip()
                hex_val = _strip_backticks(m.group(2).strip())
                colors[token] = hex_val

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


def parse_brand_json(path: str) -> dict[str, Any]:
    """Parse brand.json → {colors, fonts, logo}."""
    with open(path, encoding="utf-8") as f:
        data = json.load(f)

    colors: dict[str, str] = {}
    if isinstance(data.get("colors"), dict):
        for k, v in data["colors"].items():
            if isinstance(v, str) and v.startswith("#"):
                colors[k] = v

    fonts: dict[str, str] = {}
    if isinstance(data.get("fonts"), dict):
        for k in ("heading", "body", "mono"):
            if k in data["fonts"]:
                fonts[k] = data["fonts"][k]

    logo = None
    raw_logo = data.get("logo")
    if isinstance(raw_logo, dict) and raw_logo.get("file"):
        logo = {"file": raw_logo["file"], "kind": raw_logo.get("kind", "image")}

    return {"colors": colors, "fonts": fonts, "logo": logo}


def _brand_color(
    brand: dict[str, Any], token: str, fallback_token: str | None = None
) -> str | None:
    colors = brand.get("colors", {})
    val = colors.get(token)
    if val:
        return val
    if fallback_token:
        return colors.get(fallback_token)
    return None


def derive_xlsx_style(brand: dict[str, Any]) -> dict[str, Any]:
    """Map brand → xlsx style config."""
    primary = _brand_color(brand, "primary", "secondary") or DEFAULT_PRIMARY
    body = _brand_color(brand, "secondary") or DEFAULT_BODY_COLOR
    border = _brand_color(brand, "border") or DEFAULT_BORDER
    fonts = brand.get("fonts", {})
    font_family = fonts.get("body") or fonts.get("heading") or DEFAULT_FONT_FAMILY
    return {
        "fontFamily": font_family,
        "fontSize": DEFAULT_FONT_SIZE,
        "headerFontSize": DEFAULT_HEADER_FONT_SIZE,
        "primary": primary,
        "headerText": DEFAULT_HEADER_TEXT,
        "bodyColor": body,
        "border": border,
        "freezeHeader": True,
    }


def load_style_config(
    config_path: str | None = None,
    brand_md_path: str | None = None,
    brand_json_path: str | None = None,
) -> dict[str, Any]:
    """Load style config with precedence:
    1. --style-config  2. --brand  3. --brand-json  4. local references  5. defaults
    """
    script_dir = os.path.dirname(os.path.abspath(__file__))
    skill_dir = os.path.dirname(script_dir)

    defaults = {
        "fontFamily": DEFAULT_FONT_FAMILY,
        "fontSize": DEFAULT_FONT_SIZE,
        "headerFontSize": DEFAULT_HEADER_FONT_SIZE,
        "primary": DEFAULT_PRIMARY,
        "headerText": DEFAULT_HEADER_TEXT,
        "bodyColor": DEFAULT_BODY_COLOR,
        "border": DEFAULT_BORDER,
        "freezeHeader": True,
    }

    def _merge(data: dict[str, Any]) -> dict[str, Any]:
        out = dict(defaults)
        for k in defaults:
            if k in data and data[k] is not None:
                out[k] = data[k]
        # Allow nested styles-like keys if present
        styles = data.get("styles") or {}
        if isinstance(styles, dict):
            header = styles.get("HEADER") or styles.get("header") or {}
            body = (
                styles.get("BODY")
                or styles.get("body")
                or styles.get("NORMAL_TEXT")
                or {}
            )
            if isinstance(header, dict):
                if header.get("fill"):
                    out["primary"] = header["fill"]
                if header.get("color"):
                    out["headerText"] = header["color"]
                if header.get("size"):
                    out["headerFontSize"] = header["size"]
                if header.get("fontFamily"):
                    out["fontFamily"] = header["fontFamily"]
            if isinstance(body, dict):
                if body.get("color"):
                    out["bodyColor"] = body["color"]
                if body.get("size"):
                    out["fontSize"] = body["size"]
                if body.get("fontFamily"):
                    out["fontFamily"] = body["fontFamily"]
        if data.get("fontFamily"):
            out["fontFamily"] = data["fontFamily"]
        return out

    if config_path:
        if not os.path.isfile(config_path):
            print(f"Style config not found: {config_path}", file=sys.stderr)
            sys.exit(1)
        with open(config_path, encoding="utf-8") as f:
            return _merge(json.load(f))

    if brand_md_path:
        if not os.path.isfile(brand_md_path):
            print(f"Brand file not found: {brand_md_path}", file=sys.stderr)
            sys.exit(1)
        return derive_xlsx_style(parse_brand_md(brand_md_path))

    if brand_json_path:
        if not os.path.isfile(brand_json_path):
            print(f"Brand JSON file not found: {brand_json_path}", file=sys.stderr)
            sys.exit(1)
        return derive_xlsx_style(parse_brand_json(brand_json_path))

    local_path = os.path.join(skill_dir, "references", "style-config.json")
    if os.path.isfile(local_path):
        with open(local_path, encoding="utf-8") as f:
            return _merge(json.load(f))

    return dict(defaults)


# ---------------------------------------------------------------------------
# Content parsing
# ---------------------------------------------------------------------------

CellValue = Union[str, int, float, None]  # noqa: UP007  # evaluated at runtime; X | Y needs Python 3.10


class Cell:
    __slots__ = ("raw", "kind", "value", "formula")

    def __init__(self, raw: str):
        self.raw = raw if raw is not None else ""
        text = self.raw.strip()
        self.kind = "s"  # s | n | f | empty
        self.value: CellValue = text
        self.formula: str | None = None

        if text == "":
            self.kind = "empty"
            self.value = None
            return

        if text.startswith("="):
            self.kind = "f"
            self.formula = text[1:] if text.startswith("=") else text
            # Keep formula without leading '=' in <f>; Excel stores without '='
            if self.formula.startswith("="):
                self.formula = self.formula[1:]
            self.value = None
            return

        # Numeric? int or float (no thousands separators in v1)
        if re.fullmatch(r"[+-]?\d+", text):
            try:
                self.kind = "n"
                self.value = int(text)
                return
            except ValueError:
                pass
        if re.fullmatch(r"[+-]?(\d+\.\d*|\.\d+)([eE][+-]?\d+)?", text) or re.fullmatch(
            r"[+-]?\d+[eE][+-]?\d+", text
        ):
            try:
                self.kind = "n"
                self.value = float(text)
                return
            except ValueError:
                pass

        self.kind = "s"
        self.value = text


def _is_table_row(line: str) -> bool:
    return bool(re.match(r"^\s*\|.*\|\s*$", line))


def _is_table_separator(line: str) -> bool:
    stripped = line.strip()
    if not stripped.startswith("|") or not stripped.endswith("|"):
        return False
    inner = stripped[1:-1].strip()
    return bool(re.match(r"^[\-:| ]+$", inner)) and "-" in inner


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [c.strip() for c in stripped.split("|")]


def parse_content(text: str) -> list[dict[str, Any]]:
    """Parse content DSL → list of sheets: {name, rows: List[List[Cell]], has_header}."""
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    sheets: list[dict[str, Any]] = []
    current_name: str | None = None
    current_rows: list[list[Cell]] = []
    saw_sheet_marker = False

    def flush():
        nonlocal current_name, current_rows
        if current_name is None and not current_rows:
            return
        name = current_name or "Sheet1"
        # Drop fully empty trailing rows
        while current_rows and all(c.kind == "empty" for c in current_rows[-1]):
            current_rows.pop()
        sheets.append(
            {
                "name": _safe_sheet_name(name, len(sheets) + 1),
                "rows": current_rows,
                "has_header": bool(current_rows),
            }
        )
        current_name = None
        current_rows = []

    i = 0
    while i < len(lines):
        line = lines[i]
        sheet_m = re.match(r"^\s*@sheet\s+(.+?)\s*$", line, re.IGNORECASE)
        if sheet_m:
            flush()
            saw_sheet_marker = True
            current_name = sheet_m.group(1).strip()
            i += 1
            continue

        if _is_table_row(line):
            if _is_table_separator(line):
                i += 1
                continue
            cells = [Cell(c) for c in _split_table_row(line)]
            current_rows.append(cells)
            i += 1
            continue

        # Non-table content: treat non-empty lines as single-cell rows (rare)
        stripped = line.strip()
        if stripped:
            current_rows.append([Cell(stripped)])
        i += 1

    flush()

    if not sheets:
        # Empty content → one empty sheet
        sheets.append({"name": "Sheet1", "rows": [], "has_header": False})
    elif not saw_sheet_marker and len(sheets) == 1:
        sheets[0]["name"] = "Sheet1"

    # Deduplicate sheet names
    used: dict[str, int] = {}
    for s in sheets:
        base = s["name"]
        if base not in used:
            used[base] = 1
        else:
            used[base] += 1
            s["name"] = f"{base} ({used[base]})"
            used[s["name"]] = 1

    return sheets


def _safe_sheet_name(name: str, index: int) -> str:
    # Excel sheet name max 31 chars; forbid : \ / ? * [ ]
    cleaned = re.sub(r"[:\\/?*\[\]]", "_", name).strip() or f"Sheet{index}"
    if len(cleaned) > 31:
        cleaned = cleaned[:31]
    return cleaned


# ---------------------------------------------------------------------------
# Shared strings + XML helpers
# ---------------------------------------------------------------------------


def xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
        .replace("'", "&apos;")
    )


class SharedStrings:
    def __init__(self):
        self._index: dict[str, int] = {}
        self._list: list[str] = []

    def add(self, s: str) -> int:
        if s in self._index:
            return self._index[s]
        idx = len(self._list)
        self._list.append(s)
        self._index[s] = idx
        return idx

    def __len__(self) -> int:
        return len(self._list)

    def to_xml(self) -> str:
        # count = unique; uniqueCount same for our simple table
        parts = [
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
            f'<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
            f'count="{len(self._list)}" uniqueCount="{len(self._list)}">',
        ]
        for s in self._list:
            # Preserve spaces
            if s != s.strip() or "  " in s or s.startswith(" ") or s.endswith(" "):
                parts.append(f'<si><t xml:space="preserve">{xml_escape(s)}</t></si>')
            else:
                parts.append(f"<si><t>{xml_escape(s)}</t></si>")
        parts.append("</sst>")
        return "\n".join(parts)


def col_letter(n: int) -> str:
    """1-based column index → Excel letters (1=A, 27=AA)."""
    result = []
    while n > 0:
        n, rem = divmod(n - 1, 26)
        result.append(chr(65 + rem))
    return "".join(reversed(result)) or "A"


def cell_ref(row_1: int, col_1: int) -> str:
    return f"{col_letter(col_1)}{row_1}"


# ---------------------------------------------------------------------------
# Styles XML
# ---------------------------------------------------------------------------


def build_styles_xml(style: dict[str, Any]) -> str:
    font_family = xml_escape(str(style.get("fontFamily") or DEFAULT_FONT_FAMILY))
    font_size = int(style.get("fontSize") or DEFAULT_FONT_SIZE)
    header_size = int(style.get("headerFontSize") or DEFAULT_HEADER_FONT_SIZE)
    primary = hex_to_ooxml(str(style.get("primary") or DEFAULT_PRIMARY))
    header_text = hex_to_ooxml(str(style.get("headerText") or DEFAULT_HEADER_TEXT))
    body_color = hex_to_ooxml(str(style.get("bodyColor") or DEFAULT_BODY_COLOR))
    border = hex_to_ooxml(str(style.get("border") or DEFAULT_BORDER))

    # fonts: 0=body, 1=header (bold white)
    # fills: 0=none, 1=gray125 pattern (required), 2=solid primary
    # borders: 0=none, 1=thin
    # cellXfs: 0=body default, 1=header, 2=body+border (optional same as 0 with border)
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font>
      <sz val="{font_size}"/>
      <color rgb="FF{body_color}"/>
      <name val="{font_family}"/>
      <family val="2"/>
      <scheme val="minor"/>
    </font>
    <font>
      <b/>
      <sz val="{header_size}"/>
      <color rgb="FF{header_text}"/>
      <name val="{font_family}"/>
      <family val="2"/>
      <scheme val="minor"/>
    </font>
  </fonts>
  <fills count="3">
    <fill>
      <patternFill patternType="none"/>
    </fill>
    <fill>
      <patternFill patternType="gray125"/>
    </fill>
    <fill>
      <patternFill patternType="solid">
        <fgColor rgb="FF{primary}"/>
        <bgColor indexed="64"/>
      </patternFill>
    </fill>
  </fills>
  <borders count="2">
    <border>
      <left/><right/><top/><bottom/><diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FF{border}"/></left>
      <right style="thin"><color rgb="FF{border}"/></right>
      <top style="thin"><color rgb="FF{border}"/></top>
      <bottom style="thin"><color rgb="FF{border}"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="3">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1">
      <alignment vertical="center" wrapText="1"/>
    </xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
  <dxfs count="0"/>
  <tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>
</styleSheet>
"""


# Style indices used in sheets
STYLE_BODY = 0
STYLE_HEADER = 1
STYLE_BODY_WRAP = 2


# ---------------------------------------------------------------------------
# Sheet / workbook builders
# ---------------------------------------------------------------------------


def _estimate_col_widths(rows: list[list[Cell]]) -> list[float]:
    max_cols = 0
    for r in rows:
        max_cols = max(max_cols, len(r))
    if max_cols == 0:
        return [DEFAULT_COL_WIDTH]
    widths = [MIN_COL_WIDTH] * max_cols
    for r in rows:
        for i, c in enumerate(r):
            text = c.raw if c.raw is not None else ""
            # rough width: char count + padding
            w = min(MAX_COL_WIDTH, max(MIN_COL_WIDTH, len(text) + 2))
            if w > widths[i]:
                widths[i] = float(w)
    # bump a bit for readability
    return [min(MAX_COL_WIDTH, max(DEFAULT_COL_WIDTH, w + 1)) for w in widths]


def build_sheet_xml(
    sheet: dict[str, Any],
    shared: SharedStrings,
    freeze_header: bool = True,
) -> str:
    rows: list[list[Cell]] = sheet["rows"]
    has_header = bool(sheet.get("has_header") and rows)
    widths = _estimate_col_widths(rows)
    max_col = len(widths)
    max_row = max(len(rows), 1)

    cols_xml = ["  <cols>"]
    for i, w in enumerate(widths, start=1):
        cols_xml.append(
            f'    <col min="{i}" max="{i}" width="{w:.2f}" customWidth="1"/>'
        )
    cols_xml.append("  </cols>")

    sheet_data = ["  <sheetData>"]
    for r_idx, row in enumerate(rows, start=1):
        # pad conceptually; only emit present cells
        cells_xml = []
        for c_idx, cell in enumerate(row, start=1):
            ref = cell_ref(r_idx, c_idx)
            style = STYLE_HEADER if (has_header and r_idx == 1) else STYLE_BODY_WRAP

            if cell.kind == "empty":
                cells_xml.append(f'<c r="{ref}" s="{style}"/>')
            elif cell.kind == "n":
                cells_xml.append(
                    f'<c r="{ref}" s="{style}" t="n"><v>{cell.value}</v></c>'
                )
            elif cell.kind == "f":
                # formula cell; optional empty cached value
                f_esc = xml_escape(cell.formula or "")
                cells_xml.append(f'<c r="{ref}" s="{style}"><f>{f_esc}</f></c>')
            else:
                # shared string
                idx = shared.add(str(cell.value) if cell.value is not None else "")
                cells_xml.append(f'<c r="{ref}" s="{style}" t="s"><v>{idx}</v></c>')
        sheet_data.append(
            f'    <row r="{r_idx}" spans="1:{max(max_col, 1)}">'
            + "".join(cells_xml)
            + "</row>"
        )
    sheet_data.append("  </sheetData>")

    dim = f"A1:{col_letter(max(max_col, 1))}{max_row}"

    freeze_xml = ""
    if freeze_header and has_header and rows:
        freeze_xml = """  <sheetViews>
    <sheetView workbookViewId="0">
      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
      <selection pane="bottomLeft" activeCell="A2" sqref="A2"/>
    </sheetView>
  </sheetViews>
"""
    else:
        freeze_xml = """  <sheetViews>
    <sheetView workbookViewId="0"/>
  </sheetViews>
"""

    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\n'
        f'  <dimension ref="{dim}"/>\n'
        f"{freeze_xml}"
        '  <sheetFormatPr defaultRowHeight="15"/>\n'
        + "\n".join(cols_xml)
        + "\n"
        + "\n".join(sheet_data)
        + "\n"
        '  <pageMargins left="0.7" right="0.7" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>\n'
        "</worksheet>\n"
    )


def build_workbook_xml(sheets: list[dict[str, Any]]) -> str:
    sheet_entries = []
    for i, s in enumerate(sheets, start=1):
        name = xml_escape(s["name"])
        sheet_entries.append(f'    <sheet name="{name}" sheetId="{i}" r:id="rId{i}"/>')
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
        'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">\n'
        '  <fileVersion appName="xl" lastEdited="7" lowestEdited="7" rupBuild="0"/>\n'
        '  <workbookPr defaultThemeVersion="166925"/>\n'
        "  <sheets>\n" + "\n".join(sheet_entries) + "\n  </sheets>\n"
        '  <calcPr calcId="0"/>\n'
        "</workbook>\n"
    )


def build_workbook_rels(n_sheets: int) -> str:
    rels = [
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    ]
    for i in range(1, n_sheets + 1):
        rels.append(
            f'<Relationship Id="rId{i}" '
            f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" '
            f'Target="worksheets/sheet{i}.xml"/>'
        )
    # sharedStrings + styles + theme after sheets
    rid_ss = n_sheets + 1
    rid_styles = n_sheets + 2
    rid_theme = n_sheets + 3
    rels.append(
        f'<Relationship Id="rId{rid_ss}" '
        f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" '
        f'Target="sharedStrings.xml"/>'
    )
    rels.append(
        f'<Relationship Id="rId{rid_styles}" '
        f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" '
        f'Target="styles.xml"/>'
    )
    rels.append(
        f'<Relationship Id="rId{rid_theme}" '
        f'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" '
        f'Target="theme/theme1.xml"/>'
    )
    rels.append("</Relationships>")
    return "\n".join(rels) + "\n"


def build_theme_xml(primary_hex: str = "1A1A2E", font_family: str = "Calibri") -> str:
    """Minimal xl/theme/theme1.xml — Excel Desktop prefers a theme part present."""
    phex = (primary_hex or "1A1A2E").lstrip("#").upper()
    ff = xml_escape(font_family or "Calibri")
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="excel-docs">
  <a:themeElements>
    <a:clrScheme name="excel-docs">
      <a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>
      <a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="1F1F1F"/></a:dk2>
      <a:lt2><a:srgbClr val="F2F2F2"/></a:lt2>
      <a:accent1><a:srgbClr val="{phex}"/></a:accent1>
      <a:accent2><a:srgbClr val="ED7D31"/></a:accent2>
      <a:accent3><a:srgbClr val="A5A5A5"/></a:accent3>
      <a:accent4><a:srgbClr val="FFC000"/></a:accent4>
      <a:accent5><a:srgbClr val="5B9BD5"/></a:accent5>
      <a:accent6><a:srgbClr val="70AD47"/></a:accent6>
      <a:hlink><a:srgbClr val="0563C1"/></a:hlink>
      <a:folHlink><a:srgbClr val="954F72"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="excel-docs">
      <a:majorFont><a:latin typeface="{ff}"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
      <a:minorFont><a:latin typeface="{ff}"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="excel-docs">
      <a:fillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
      </a:fillStyleLst>
      <a:lnStyleLst>
        <a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>
        <a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>
        <a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>
      </a:lnStyleLst>
      <a:effectStyleLst>
        <a:effectStyle><a:effectLst/></a:effectStyle>
        <a:effectStyle><a:effectLst/></a:effectStyle>
        <a:effectStyle><a:effectLst/></a:effectStyle>
      </a:effectStyleLst>
      <a:bgFillStyleLst>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
        <a:solidFill><a:schemeClr val="phClr"/></a:solidFill>
      </a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>
"""


def build_root_rels() -> str:
    return """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>
"""


def build_content_types(n_sheets: int) -> str:
    overrides = [
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
        '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>',
        '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
        '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
        '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
    ]
    for i in range(1, n_sheets + 1):
        overrides.insert(
            1,
            f'<Override PartName="/xl/worksheets/sheet{i}.xml" '
            f'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
        )
    return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n'
        '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>\n'
        '  <Default Extension="xml" ContentType="application/xml"/>\n'
        + "\n".join(f"  {o}" for o in overrides)
        + "\n</Types>\n"
    )


def build_core_xml(title: str | None = None) -> str:
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: UP017
    title_xml = xml_escape(title) if title else "Workbook"
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/"
  xmlns:dcterms="http://purl.org/dc/terms/"
  xmlns:dcmitype="http://purl.org/dc/dcmitype/"
  xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>{title_xml}</dc:title>
  <dc:creator>excel-docs</dc:creator>
  <cp:lastModifiedBy>excel-docs</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">{now}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">{now}</dcterms:modified>
</cp:coreProperties>
"""


def build_app_xml(sheets: list[dict[str, Any]]) -> str:
    titles = "\n".join(f"<vt:lpstr>{xml_escape(s['name'])}</vt:lpstr>" for s in sheets)
    n = len(sheets)
    return f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"
  xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">
  <Application>excel-docs</Application>
  <DocSecurity>0</DocSecurity>
  <ScaleCrop>false</ScaleCrop>
  <HeadingPairs>
    <vt:vector size="2" baseType="variant">
      <vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant>
      <vt:variant><vt:i4>{n}</vt:i4></vt:variant>
    </vt:vector>
  </HeadingPairs>
  <TitlesOfParts>
    <vt:vector size="{n}" baseType="lpstr">
      {titles}
    </vt:vector>
  </TitlesOfParts>
  <Company></Company>
  <LinksUpToDate>false</LinksUpToDate>
  <SharedDoc>false</SharedDoc>
  <HyperlinksChanged>false</HyperlinksChanged>
  <AppVersion>16.0000</AppVersion>
</Properties>
"""


# ---------------------------------------------------------------------------
# Writer
# ---------------------------------------------------------------------------


def write_xlsx(
    out_path: str,
    content_path: str,
    style: dict[str, Any],
    title: str | None = None,
) -> str:
    """Build .xlsx at out_path from content file. Returns absolute path."""
    with open(content_path, encoding="utf-8") as f:
        text = f.read()

    sheets = parse_content(text)
    shared = SharedStrings()
    freeze = bool(style.get("freezeHeader", True))

    sheet_xmls: list[str] = []
    for sheet in sheets:
        sheet_xmls.append(build_sheet_xml(sheet, shared, freeze_header=freeze))

    # Ensure shared strings part exists even if empty (still valid)
    if len(shared) == 0:
        # Excel tolerates empty sst; keep one empty uniqueCount=0
        pass

    primary_hex = (
        (style.get("header") or {}).get("fill")
        or (style.get("colors") or {}).get("primary")
        or "1A1A2E"
    )
    if isinstance(primary_hex, str):
        primary_hex = primary_hex.lstrip("#")
    font_family = style.get("fontFamily") or style.get("font_family") or "Calibri"

    parts: dict[str, str] = {
        "[Content_Types].xml": build_content_types(len(sheets)),
        "_rels/.rels": build_root_rels(),
        "docProps/core.xml": build_core_xml(title=title),
        "docProps/app.xml": build_app_xml(sheets),
        "xl/workbook.xml": build_workbook_xml(sheets),
        "xl/_rels/workbook.xml.rels": build_workbook_rels(len(sheets)),
        "xl/styles.xml": build_styles_xml(style),
        "xl/sharedStrings.xml": shared.to_xml(),
        "xl/theme/theme1.xml": build_theme_xml(
            primary_hex=str(primary_hex), font_family=str(font_family)
        ),
    }
    for i, xml in enumerate(sheet_xmls, start=1):
        parts[f"xl/worksheets/sheet{i}.xml"] = xml

    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)

    with zipfile.ZipFile(out_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        # Order similar to Excel for friendliness
        ordered = [
            "[Content_Types].xml",
            "_rels/.rels",
            "docProps/core.xml",
            "docProps/app.xml",
            "xl/workbook.xml",
            "xl/_rels/workbook.xml.rels",
            "xl/styles.xml",
            "xl/sharedStrings.xml",
            "xl/theme/theme1.xml",
        ]
        for i in range(1, len(sheets) + 1):
            ordered.append(f"xl/worksheets/sheet{i}.xml")
        written = set()
        for name in ordered:
            if name in parts:
                zf.writestr(name, parts[name].encode("utf-8"))
                written.add(name)
        for name, content in parts.items():
            if name not in written:
                zf.writestr(name, content.encode("utf-8"))

    return out_path


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Stdlib-only Excel .xlsx writer (excel-docs skill)."
    )
    parser.add_argument("out_xlsx", help="Output .xlsx path")
    parser.add_argument("content_file", help="Content DSL file")
    parser.add_argument("--brand", dest="brand_md", default=None, help="BRAND.md path")
    parser.add_argument(
        "--brand-json", dest="brand_json", default=None, help="brand.json path"
    )
    parser.add_argument(
        "--style-config",
        dest="style_config",
        default=None,
        help="style-config.json path",
    )
    parser.add_argument("--title", default=None, help="Core property title")
    args = parser.parse_args(argv)

    if not os.path.isfile(args.content_file):
        print(f"Content file not found: {args.content_file}", file=sys.stderr)
        return 1

    style = load_style_config(
        config_path=args.style_config,
        brand_md_path=args.brand_md,
        brand_json_path=args.brand_json,
    )

    out = write_xlsx(
        args.out_xlsx,
        args.content_file,
        style,
        title=args.title,
    )
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
