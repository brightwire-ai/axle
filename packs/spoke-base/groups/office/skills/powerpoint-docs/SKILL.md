---
name: powerpoint-docs
description: >-
  Create polished PowerPoint (.pptx) decks via stdlib-only OOXML writer. Use when
  creating new presentations with structured content (title slides, bullets,
  numbered lists, bold, tables, images), applying brand-driven styling from
  BRAND.md (primary titles, secondary body, table header fill), and optional
  logo PNG. Content mini-language uses --- slide separators. After authoring,
  hand the file to sharepoint-client for upload under _brightwire_powerpoint_docs/.
  No python-pptx dependency — pure stdlib zipfile + XML for gateway portability.
metadata:
  owner: axle-platform
  version: 1.0.0
  verification: fixtures/powerpoint-docs.eval.yaml
  origin: "seed shared tier; triage KEEP (office group)"
---

# PowerPoint Docs

> **Delivering something for a human to read?** Hand the human a **SharePoint link**
> (or Google Slides link if using the sibling skill), never a filesystem path. This
> skill is the "how" for PowerPoint deliverables.

## Why This Skill Exists

Spoke gateways run Python without `python-pptx`. The `write_pptx.py` script builds
OOXML (PPTX) with pure stdlib (`zipfile`, XML strings) so every gateway can produce
formatted decks without image changes. Brand styling + content DSL stay in parity
with `word-docs` / `google-slides`.

## Workflow

1. Write content file (mini-language below).
2. Run `write_pptx.py <OUT.pptx> <CONTENT> [--brand BRAND.md] ...`
3. Upload via `sharepoint-client` / `mcp-sharepoint` to folder **`_brightwire_powerpoint_docs/`**.
4. Return the SharePoint webUrl to the human.

## Content Mini-Language

Slide separator: a line that is **exactly** `---`.

```
# Deck Title
## Deck Subtitle

---
# Slide Title
- Bullet one
- Bullet **two** with inline bold
1. Numbered item

---
# Image slide
!image /path/to/chart.png
Caption text under the image

---
# Table slide
| Col A | Col B |
|-------|-------|
| 1 | 2 |
```

- First slide is treated as a **title slide** when it starts with `#` and has no
  heavy body (bullets / numbered / table / image).
- `#` = title (deck title on first slide; slide title thereafter)
- `##` = subtitle
- `- ` = bullet; `1. ` = numbered
- `!image /path` or `![alt](/path)` = embedded picture
- Consecutive `|` rows = one table (first non-separator row = header)
- Plain lines = body paragraphs; `> ` = caption-style

## CLI

```bash
python3 <skill_dir>/scripts/write_pptx.py <OUT.pptx> <CONTENT_FILE> \
  [--brand <BRAND.md>] [--brand-json <brand.json>] \
  [--style-config <style.json>] \
  [--logo <logo.png>] \
  [--title "Optional core property title"]
```

Prints the **absolute path** of the written `.pptx` on success.

- `--brand` / `--brand-json`: derive styles from BRAND.md (same schema as word-docs).
- `--logo`: PNG/JPEG placed bottom-right on every slide.
- Title color = brand **primary**; body/bullets = brand **secondary**.
- Table header fill = primary with white bold text.
- Font family = heading font (fallback body / Calibri).
- Slide size: widescreen 13.333" × 7.5" (EMUs).

## Brand-Driven Styling

| Element | Brand token |
|---|---|
| Deck title / slide titles | `primary` |
| Subtitles | `primary-dark` (fallback primary) |
| Body, bullets, numbered | `secondary` |
| Captions | `muted` |
| Table header fill | `primary` + white text |

## Pictures (CRITICAL packaging)

**Same bug class as word-docs header logos.**

Images referenced from a slide MUST have relationships on **that slide's**
`ppt/slides/_rels/slideN.xml.rels`, with `r:embed` on `a:blip` inside the slide
XML. Putting the image relationship only on `ppt/_rels/presentation.xml.rels`
(or omitting the slide-part rel) makes **PowerPoint Online** show a broken image.

- Media files live under `ppt/media/`.
- `--logo` and `!image` both use slide-part relationships.
- Missing image paths become a gray `[missing image: …]` placeholder.

```
# Report slide
Intro text.
!image /home/node/.openclaw/workspace/brand-assets/chart.png
```

## SharePoint Upload (agent pattern)

Target folder name: **`_brightwire_powerpoint_docs/`**

```bash
# 1. whoami to confirm writes
sharepoint_whoami
# 2. list sites/drives (or known path)
sharepoint_list_sites
sharepoint_list_drives <siteId>
# 3. create folder if needed (_brightwire_powerpoint_docs)
sharepoint_create_folder
# 4. upload
sharepoint_upload_file driveId parentId name content
# 5. return webUrl
```

## Verification

```bash
cd <skill_dir> && python3 scripts/test_write_pptx.py
```

- `zipfile.testzip()` is None / `zip -t` passes.
- Required parts present: Content_Types, rels, presentation, slideMasters,
  slideLayouts, theme, slides/slideN.xml, docProps.
- Multi-slide via `---`; title + bullets in slide XML; brand primary in theme/runs.
- When logo or `!image` used: media present **and** relationship on the slide part.
- Table markup (`a:tbl`) when content has a table.
- Open in PowerPoint Online / desktop: titles colored, table header styled, images visible.

## Related

- `word-docs` skill (brand parser + image part-local rels lesson).
- `google-slides` skill (content / brand patterns).
- `sharepoint-client` + `mcp-sharepoint` (storage + Graph writes).
- Plan: `docs/powerpoint-docs-tdd-plan.md`.
