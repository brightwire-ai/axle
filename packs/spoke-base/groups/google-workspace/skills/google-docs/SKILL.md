---
name: google-docs
description: >-
  Write and edit Google Docs through the gdrive MCP tools: create (gdrive_create_doc), append
  (gdrive_append_doc), rewrite, insert or delete a section by its heading (gdrive_doc_outline,
  gdrive_doc_section), find and replace or delete words (gdrive_doc_replace_text), comment
  (gdrive_comment, gdrive_comment_reply), restyle an existing Doc in place
  (gdrive_doc_apply_brand with docId), and insert a rendered diagram
  (diagram_render, then gdrive_doc_insert_image under a heading). Markdown is rendered
  server-side into real headings, lists and tables. A bold table header row is not branded.
  A markdown image is not an inline picture. Use for any change to a Google
  Doc's text, brand chrome, or inline diagram. Do NOT use for cells (google-sheets), slides (google-slides),
  renaming, moving, trashing or sharing the file (google-drive), or Word files in SharePoint.
metadata:
  owner: axle-platform
  version: 2.2.0
  verification: fixtures/google-docs.eval.yaml
  origin: "seed shared google-docs; REWRITE as MCP doctrine (write_doc.py and its index math moved into mcp-gdrive); 2.0.0 in-place text edits; 2.1.0 restores table chrome (accent fill, primary header text, primary borders) and the page-header logo, applied with gdrive_create_doc brand and gdrive_doc_apply_brand; 2.1.2 calls gdrive_doc_apply_brand with docId, brand, and optional brandPreview (mcp-gdrive 0.5.5); 2.2.0 inserts a rendered PNG with gdrive_doc_insert_image (workspace file from diagram_render, directly below a heading)"
---

# Google Docs

Documents are written through the **gdrive** MCP server. You write **markdown**; the server
renders it into native Docs structure (real headings, real bullets, real tables), so the legacy
rule "never compute character indices" is now simply true: there are none to compute.

## Before you write

1. **Where.** `ENVIRONMENT.md` names the documents location. Put project documents in the
   project's folder (google-drive: list the projects folder, create the project folder once).
   Unsure of the folder id: `gdrive_status`.
2. **New or existing.** A new deliverable is `gdrive_create_doc`. Search or
   list first so you do not create "PRD (2)" next to "PRD". A change to a document that exists is an edit of that
   document (below), not a new copy, unless the person asks for a new version or the document is
   an archived record. Rebranding a document that exists is `gdrive_doc_apply_brand` on that
   same doc id (see Restyle). Never create a new copy as the fix.

## Editing an existing document

| Request | Tool |
|---|---|
| Add a log entry or status update at the end | `gdrive_append_doc` |
| See the document's sections | `gdrive_doc_outline` (headings, and the `revisionId`) |
| Rewrite a section (keep its heading) | `gdrive_doc_section` `action: replace` |
| Add to the end of one section | `gdrive_doc_section` `action: append_to` |
| A new section before or after an existing one | `gdrive_doc_section` `insert_before` / `insert_after`, text starting with its own `## Heading` |
| Remove a section (heading and everything under it) | `gdrive_doc_section` `action: delete` |
| Fix a name, figure, date or typo everywhere | `gdrive_doc_replace_text` |
| Delete a word or phrase | `gdrive_doc_replace_text` with `replace: ""` |
| Apply or refresh brand chrome on this document | `gdrive_doc_apply_brand` (`docId`, `brand`, optional `brandPreview`; same doc id; no body text) |
| Insert a rendered diagram under a heading | `diagram_render`, then `gdrive_doc_insert_image` (`docId`, `file` from the render, exact heading) |

- Address sections by the **exact heading text** from `gdrive_doc_outline`. A section runs to the
  next heading of the same or a higher level, so replacing `## Risks` also replaces its `###`
  subsections. Include them in the new text if they should stay.
- Read the section first (`gdrive_get_doc`) so the rewrite keeps what should stay.
- For find and replace, pass `expectedCount` when you know how many matches there should be. A
  different count changes nothing and tells you how many there are. Matching is exact text within
  one paragraph, not a pattern.
- Every edit is conflict-checked: if a person changed the document since it was read, the edit
  is refused. Read again and redo the change; never force it.
- Deleted text is recoverable from **File > Version history** in the Doc, not from Trash. Say what
  you removed. To delete the whole document, use `gdrive_trash` (google-drive).
- Archived records (signed, sent or closed documents) are not edited: copy them (`gdrive_copy`)
  and change the copy. A restyle of a living document is not an archive copy.
- A Word file in Drive is read with `gdrive_get_doc`. To edit it, convert a copy to a Google Doc
  (`gdrive_copy` with `convertToGoogle: true`), edit that, and `gdrive_export` it back to `docx`
  if the person needs Word.

## Writing the body (markdown)

| You write | The Doc gets |
|---|---|
| `# Title` | Title style (use once, at the top) |
| `## Section`, `### Subsection`, `#### Detail` | Heading 1, Heading 2, Heading 3 |
| One line of text | One paragraph (a blank line between paragraphs keeps a gap) |
| `- item`, `1. item`, indented two spaces to nest | Real bulleted and numbered lists |
| `**bold**`, `*italic*`, `~~struck~~`, `` `code` `` | Inline formatting |
| `[label](https://...)` | A link (http, https and mailto only) |
| `\| a \| b \|` rows, first row the header | A real table. The header row is bold. A bold header row is not branded |
| `---` | A horizontal rule (no literal dashes) |
| `> note` | An indented italic paragraph (use for "Prepared for ... / date" lines) |
| fenced code block | Monospace lines, nothing parsed inside |

Content rules (kept from the legacy skill, they are what readers noticed):

- One idea per paragraph; headings are short noun phrases; lists for parallel items only.
- Put the answer or decision first, then the reasoning.
- Tables for comparisons and figures, with units in the header (`Cost (USD)`), not in every cell.
- No raw markdown chrome in the output: if the result's `warnings[]` says something stayed as
  literal text (unbalanced `**`, an image, HTML), fix the source and append a corrected section,
  or tell the human what could not be rendered.
- A markdown image is not inserted. It stays in `warnings[]` as literal text. Do not paste a
  link in its place. A diagram goes in through Diagrams, below.

## Diagrams

Markdown does not carry the picture. `diagram_render` writes a PNG under `diagrams/` in your
workspace and returns `file`. `gdrive_doc_insert_image` reads that file and inserts it on the
next line, directly below a heading. You do not pass image bytes or `imageBase64`.

1. Write the Mermaid source (skill `mermaid` when it is on your list: one diagram, labelled,
   one direction).
2. Call `diagram_render` with `source` (no fence), `format: png`, `scale: 2`. Look at the
   preview. An error check means fix the source and render again, at most 3 rounds. If
   `diagram_render` is not in your tool list, say rendering is not provisioned for this seat,
   give the fenced source, and stop. Do not fake an image.
3. Call `gdrive_doc_outline`. Use the **exact heading text** the picture belongs under, and
   pass `revisionId` when the outline returns one.
4. Call `gdrive_doc_insert_image` with `docId` (the Google Doc id), `heading` (that exact
   text), and `file` (the path `diagram_render` returned, a PNG under `diagrams/`). Pass
   `occurrence` only when that heading text appears more than once (1-based). PNG only, at
   most 2 MiB.
5. Do not call `gdrive__gdrive_doc_insert_image` or `gdrive-<you>__gdrive_doc_insert_image`
   with base64. Those arguments do not fit the session. This tool reads the file and calls
   mcp-gdrive.
6. Reply with the Doc `webViewLink` and the heading the picture sits under.

If the tool says this tenant has no `DEFAULT_SHARE_DOMAIN`, stop and report that. Do not
publish the image and do not retry with another permission. If `gdrive_doc_insert_image` is
not in your tool list, say so, leave the fenced source and the Doc link, and do not substitute
a link for the picture.

## Table branding

Markdown makes the header row bold. That is structure, not brand chrome. Header cells must
carry the fill. Borders go on every row, not only the header.

Map the firm's profile (`brand_profile_get`, the `axle-brand-v1` block) onto the table.
The same keys are what a style-config `table` object uses; pass the profile, not a second palette.

| Role | Brand token | style-config key | Alias |
|---|---|---|---|
| Header cell fill | `accent` | `table.headerFill` | `headerFill` |
| Header text | `primary` | `table.headerText` | `headerText` |
| Borders on all rows | `primary` | `table.border` | `border` |

Fallback when `accent` is absent: header fill is `primary`, header text is white (`#ffffff`).
Do not invent a fill. Do not treat the body's text color as the header fill.

`gdrive_create_doc` applies this when you pass `brand`. `gdrive_doc_apply_brand` applies it
to tables already in the document. Neither call is finished until the read-back shows the
header cell fill (see After writing).

## Restyle an existing document

To rebrand a Doc that already exists, call `gdrive_doc_apply_brand` on that same doc id.

- Pass `docId` and `brand` (the exact profile from `brand_profile_get`). `brandPreview` is
  optional; pass `brandPreview: true` only for an explicit DRAFT preview. Do not pass body
  markdown. The tool changes named styles, fonts, colors, table chrome and the optional
  header logo. It does not rewrite body text.
- Never create a new copy as the fix. `gdrive_create_doc` is for a document that does not
  exist yet. A second file, a "branded" twin, or a retry that makes another Doc is a failure
  even when the new file looks styled.
- Never rewrite body text to restyle. Do not clear the document, do not `gdrive_doc_section`
  the whole body, and do not append a branded replacement of text that is already there.
- `logo: null` means no logo. Leave it null. Do not add a logo because the header looks
  empty. Task orders stay logo null.
- The call is conflict-checked like any other edit. If it is refused, read again and retry
  the apply on the same id.
- If the result says `branding: incomplete`, report that and the existing document link.
  Do not create a duplicate to try again.

`branding: approved profile` by itself is not proof. A bold header row is not proof.

## Headers / Footers + Logo

The horizontal logo goes in the page header, not in the body and not as a footer image.

- On create, pass the profile as `brand` to `gdrive_create_doc`. On a document that exists,
  pass `docId` and the same profile as `brand` to `gdrive_doc_apply_brand`.
- LOCKED applies heading and body fonts and colors, the table chrome above, an optional
  logo in the header, and `footerText` in the footer. DRAFT uses standard styles unless
  you are explicitly previewing with `brandPreview: true` and a `DRAFT-` title.
- Google requires an already-public logo URL. A private-only logo is omitted with a warning.
  Never publish a private logo for convenience.
- Segment discipline: the logo is one image in the default header segment, not a body
  paragraph and not a second header. A footer string lives in the default footer segment.
- A re-run reuses the existing header (and the existing footer). It must not create another
  header beside the one already on the document. Append inherits the document's styles and
  does not replace its header or footer.
- `logo: null` means no logo. Task orders stay logo null.

## Review notes

| Goal | Use |
|---|---|
| A visible note in the body | Append a paragraph `**[REVIEW: ...]**` under the section it concerns, via `gdrive_append_doc` at the end, naming the section |
| A formal, resolvable discussion | `gdrive_comment` (shows only in the Docs comment pane, not anchored to text) |
| Answer or close a person's comment | `gdrive_list_comments`, then `gdrive_comment_reply` (`resolve: true` once the change is made) |

Highlights, anchored comments and suggestion-mode edits cannot be created through the tools.

## After writing

1. Read the result: `warnings` empty or handled; `tables` as many as you wrote.
2. For an important document, read it back with `gdrive_get_doc` and check the text is complete.
   On a restyle, the body text is unchanged and the id is the same doc id.
3. For a branded table or a restyle, confirm the header cell fill color before you report
   success. Read that same document back. The fill on the header cells must be `accent`
   (`table.headerFill`), or `primary` with white header text when `accent` is absent.
   Borders are `primary` (`table.border`) on all rows. A bold header row is not branded.
   `branding: approved profile` without that fill is not success. If the read does not
   include the header cell fill, say the fill is unconfirmed and do not report success.
   Do not create a new copy to obtain a fill.
4. **Hand the human the `webViewLink`**, never a path. Link it from the project's EPIC card when
   it is a project document (board-conventions).
5. If a person cannot open the link, share it with them when they are inside the organisation
   (`gdrive_share`, google-drive); otherwise the folder owner shares it.

Refusals (outside the folder, writes disabled, text over the size cap, not configured) are
explained in google-drive; do not retry a refused write in a loop.

## PageForge PNG handoff

To embed an existing verified PageForge diagram instead of rendering fresh Mermaid,
call `pageforge_fetch_image` (returns a 2x PNG path under `diagrams/`, <= 2 MiB), look
up the exact target heading with `gdrive_doc_outline`, and call
`gdrive_doc_insert_image` with `docId`, `heading`, and that `file` path. Keep the
editable `/pageforge/<kind>/<id>` link noted in the reply; delegate diagram changes to
the `pageforge` specialist (see `pageforge-module`).
