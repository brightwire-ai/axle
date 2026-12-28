---
name: word-docs
description: >-
  Create polished Word (.docx) documents via stdlib-only OOXML writer. Use when
  creating new Word docs, populating them with structured content (headings, body,
  bullets, numbered, bold, tables), applying brand-driven styling from BRAND.md
  (colors, fonts, table header fill), and optional header/footer text + logo PNG.
  Content mini-language mirrors google-docs. After authoring, hand the file to
  sharepoint-client for upload to the customer's SharePoint (CI pilot). No
  python-docx dependency — pure stdlib zipfile + XML for gateway portability.
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/word-docs.eval.yaml
  origin: "seed shared tier; triage KEEP (office group)"
---

# Word Docs

> **Delivering something for a human to read?** Hand the human a **SharePoint link**
> (or Google Doc link if using the sibling skill), never a filesystem path. This
> skill is the "how" for Word deliverables.

## Why This Skill Exists

Spoke gateways run Python without `python-docx`. The `write_docx.py` script builds
OOXML (DOCX) with pure stdlib (`zipfile`, `xml.etree`) so every gateway can produce
formatted Word docs without image changes. Brand styling + content DSL are kept
in parity with the `google-docs` skill.

## Workflow

1. Write content file (mini-language below).
2. Run `write_docx.py <OUT.docx> <CONTENT> [--brand BRAND.md] ...`
3. Upload via `sharepoint-client` / `mcp-sharepoint` (`sharepoint_upload_file`).
4. Return the SharePoint webUrl to the human.

## Content Mini-Language

Each line is a paragraph. Prefix determines style:

```
# Title text
## Subtitle text
### Heading 1 text
#### Heading 2 text
##### Heading 3 text
**Bold paragraph text**
> Metadata line (small, gray, italic)
- Bullet item
  - Nested bullet (2+ spaces or one tab per level → w:ilvl 0..8)
    * Deeper bullet
1. Numbered item
  2. Nested numbered
| Metric | Q1 | Q2 |        ← table (first row = header; separator rows ignored)
|--------|----|----|
Plain body text with **inline bold** and *italic* (markers stripped from body).
!image /path/to/picture.png
![alt](/path/to/picture.png)
```

Empty line = blank paragraph for spacing. Tables: consecutive `|` rows form one
table; first non-separator row is the header (brand primary fill + bold white);
GFM separator rows (`|---|`) are skipped and never emitted as cells. Nested lists
use leading indent before `-` / `*` / `+` / `1.` markers. Inline markdown
emphasis is normalized so literal `**` residue does not leak into Word text.

## CLI

```bash
python3 <skill_dir>/scripts/write_docx.py <OUT.docx> <CONTENT_FILE> \
  [--brand <BRAND.md>] [--brand-json <brand.json>] \
  [--style-config <style.json>] \
  [--logo <logo.png>] [--logo-header | --logo-footer] \
  [--footer-text "© Tenant C — Confidential"] \
  [--title "Optional core property title"] \
  [--validate-dump OUT.txt]

# Smoke checks (stdlib, no pytest):
python3 <skill_dir>/scripts/write_docx.py --self-check
```

- `--brand` / `--brand-json`: derive styles from BRAND.md (same schema as google-docs).
- `--logo-header` (default when logo present) or `--logo-footer`.
- `--footer-text` supports literal text; `{page}` token is currently dropped (no
  auto page-number field in OOXML without more complex sectPr wiring).
- `--validate-dump OUT.txt`: write a plain-text + table cell dump agents can diff
  before SharePoint upload (list ilvl, stripped text, header/body cells).
- `--self-check`: built-in nested-list / md-residue / package smoke test.

## Brand-Driven Styling (parity with google-docs)

Tokens: `primary` → TITLE/H1; `primary-dark` → SUBTITLE/H2/H3; `secondary` →
NORMAL/BULLET/NUMBERED; `muted` → METADATA. Table header fill = primary; header
text = white bold. Font family = heading font (fallback body).


## Signature blocks & counterparty fills

NDA / agreement signature blocks are **plain text**, not underline art. Verified
production pattern (Parliament NDA counterparty-filled v3, Brightwire 2026-08-24):

1. **Filled fields = plain text only.** Example:
   - `Name: Casey Example`
   - `Title: Co-Founder & CEO`
   Do **not** append underscore/tab blank runs after a filled value (no ragged
   `Name: Casey Example________` artifacts in OOXML).
2. **Unfilled wet-ink / DocuSign lines = clean labels only.** Use `By:`, 
   `Date Signed:`, `Signature:` with **no** underscore characters and **no**
   underline-tab filler runs. The signer or DocuSign supplies the mark — the
   template must not pre-draw spacer underscores.
3. **Apply the same cleanup to every party column** (company + counterparty) so
   both sides stay consistent.
4. **Never emit literal underscore spacer runs** (`___`, tab-underline, or empty
   underlined runs) in OOXML for Name / Title / By / Date fields.

Content-file example:

```
### Company
Name: Casey Example
Title: Co-Founder & CEO
By:
Date Signed:

### Counterparty
Name: Jane Example
Title: General Counsel
By:
Date Signed:
```

Agents authoring DOCX NDAs must follow this section even if an older template
used underscore blanks.

## Pictures (logo + body images)

**Logo (header/footer)**
```bash
python3 scripts/write_docx.py out.docx content.txt \
  --logo /path/to/logo.png --logo-header \
  --footer-text "Confidential"
```
- PNG preferred (JPEG also accepted). Large images are scaled to ~2.5" wide.
- Packaging detail agents should not re-implement: logo relationship is
  **part-local** (`word/_rels/header1.xml.rels` or `footer1.xml.rels`). Putting
  the image rel only on `document.xml.rels` makes Word Online show a broken image.

**Body images (inline in content)**
```
# Report
Intro text.
!image /home/node/.openclaw/workspace/brand-assets/chart.png
More text after the picture.
![optional alt](/path/to/photo.jpg)
```
- One image per line. Paths must be readable on the gateway filesystem.
- Scaled to max ~5.5" wide. Multiple images supported (`rIdImg1`, `rIdImg2`, …).
- Missing files become a gray `[missing image: …]` placeholder paragraph.

## SharePoint Upload (agent pattern)

```bash
# 1. whoami to confirm writes
sharepoint_whoami
# 2. list sites/drives (or known path)
sharepoint_list_sites
sharepoint_list_drives <siteId>
# 3. create folder if needed (_brightwire_word_docs)
sharepoint_create_folder
# 4. upload (base64 or text per MCP)
sharepoint_upload_file driveId parentId name content
# 5. return webUrl
```

## Verification

- `zip -t <file.docx>` passes (`ZipFile.testzip()` OK).
- Open in Word Online / desktop: headings colored, table header styled, footer
  text present, logo visible if supplied.
- Nested lists: `document.xml` contains `w:ilvl` 0..n; `numbering.xml` defines
  hybridMultilevel levels 0..8 for bullets and numbered lists.
- No markdown residue: body text should not contain literal `**` or `|---` junk.
- Optional: `--validate-dump` shows stripped text + table cells for agent QA.
- For CI: spoke agent produces file and posts SharePoint link for human review.

## Related

- `google-docs` skill (content DSL + BRAND.md reference implementation).
- `sharepoint-client` + `mcp-sharepoint` (storage + Graph writes for CI).
- Plan: `docs/word-docs-tdd-plan.md`.

<!-- Updated 2026-08-18 nested lists + md residue (support a9b3857c / 0a96722d) -->
<!-- Updated 2026-08-24: Signature blocks & counterparty fills — no underscore spacer runs (spoke-reported: brightwire, support 492c0a0b) -->
