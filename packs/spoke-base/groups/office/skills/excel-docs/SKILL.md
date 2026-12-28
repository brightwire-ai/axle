---
name: excel-docs
description: >-
  Create polished Excel (.xlsx) workbooks via stdlib-only OOXML writer. Use when
  creating new spreadsheets, multi-sheet tables from a text DSL (@sheet + markdown
  tables), brand-styled header rows from BRAND.md (primary fill, white bold),
  numeric cells, and simple formulas (=SUM...). After authoring, hand the file to
  sharepoint-client for upload under _brightwire_excel_docs/. No openpyxl —
  pure stdlib zipfile + XML for gateway portability.
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/excel-docs.eval.yaml
  origin: "seed shared tier; triage KEEP (office group)"
---

# Excel Docs

> **Delivering something for a human to read?** Hand the human a **SharePoint link**,
> never a bare filesystem path. This skill is the "how" for Excel deliverables.

## Why This Skill Exists

Spoke gateways run Python without `openpyxl` / pip. The `write_xlsx.py` script builds
valid SpreadsheetML (XLSX) with pure stdlib (`zipfile`, string XML) so every gateway
can produce formatted workbooks without image changes. Brand tokens mirror `word-docs`.

## Workflow

1. Write a content file (DSL below).
2. Run `write_xlsx.py <OUT.xlsx> <CONTENT> [--brand BRAND.md] ...`
3. Upload via `sharepoint-client` / `mcp-sharepoint` into `_brightwire_excel_docs/`
   (create the folder if missing).
4. Return the SharePoint **webUrl** to the human.

## Content Mini-Language

```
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
| Total Revenue | =Sales!B4 |
```

Rules:

- `@sheet Name` starts a worksheet (Excel name, max 31 chars).
- Markdown-style tables: consecutive `|` rows; separator rows (`|---|`) ignored.
- **First non-separator row = header** → bold white text on brand **primary** fill.
- Integers/floats → numeric cells (`t="n"`).
- Other text → shared strings.
- Cell text starting with `=` → formula cell (`<f>`), e.g. `=SUM(B2:B3)`.
- No `@sheet` markers → single sheet named `Sheet1`.
- Header row is frozen by default.

## CLI

```bash
python3 <skill_dir>/scripts/write_xlsx.py <OUT.xlsx> <CONTENT_FILE> \
  [--brand <BRAND.md>] [--brand-json <brand.json>] \
  [--style-config <style.json>] \
  [--title "Optional core property title"]
```

On success the script prints the **absolute path** of the written `.xlsx`.

Precedence for styling: `--style-config` → `--brand` → `--brand-json` →
`references/style-config.json` → built-in defaults.

## Brand-Driven Styling

Same BRAND.md schema as `word-docs` / `google-docs`:

| Token | Excel use |
|-------|-----------|
| `primary` | Header row fill |
| `secondary` | Body text color |
| `border` | Thin cell borders |
| Body/Heading font | Cell font family (Calibri fallback) |

Header text is always white bold. See `references/fixtures/sample-BRAND.md`.

## SharePoint Upload (agent pattern)

```bash
# 1. whoami to confirm writes
sharepoint_whoami
# 2. list sites/drives (or known path)
sharepoint_list_sites
sharepoint_list_drives <siteId>
# 3. create folder if needed
#    folder name: _brightwire_excel_docs
sharepoint_create_folder
# 4. upload
sharepoint_upload_file driveId parentId name content
# 5. return webUrl — never only a local path
```

Pilot spoke: Tenant C. Folder convention parallels `_brightwire_word_docs/`.

## Verification

```bash
cd <skill_dir> && python3 scripts/test_write_xlsx.py
zip -t <file.xlsx>   # optional manual check
```

Open in Excel Online / desktop: multi-sheet tabs, header fill, formulas calculate.

## Package shape (OOXML)

Minimal valid workbook members:

- `[Content_Types].xml`, `_rels/.rels`
- `xl/workbook.xml`, `xl/_rels/workbook.xml.rels`
- `xl/worksheets/sheetN.xml`, `xl/sharedStrings.xml`, `xl/styles.xml`
- `docProps/core.xml`, `docProps/app.xml`

## Related

- `word-docs` — sibling stdlib OOXML writer for `.docx` (brand parse parity).
- `sharepoint-client` + `mcp-sharepoint` — storage + Graph writes.
- `onlyoffice-spreadsheet` — **different path** (in-spoke OnlyOffice editor); do not
  conflate with this authoring skill.
- Plan: `docs/excel-docs-tdd-plan.md`.

## Non-goals (v1)

Pivot tables, charts, macros, conditional formatting beyond header fill, editing
arbitrary existing corporate templates, openpyxl in the gateway image.
