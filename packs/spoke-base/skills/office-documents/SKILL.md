---
name: office-documents
description: "Create Word documents and PowerPoint presentations, save a clean Word draft as the next version of an existing file, redline a Word document with tracked changes, accept tracked changes into a clean copy, and review a Word file against a pinned historical SharePoint version. Use for .docx files, .pptx decks, memos, reports, presentations, a new version of a Word file, tracked changes, accepting tracked changes, and pinned version review. Returns a SharePoint file link. Does not accept file bytes or a path."
metadata:
  owner: axle-platform
  version: 1.5.0
  verification: fixtures/office-documents.eval.yaml
---

# Create and save Office documents

Use `office_document_save` to create a real Word (`docx`) or PowerPoint (`pptx`)
file and upload it through the governed SharePoint connection. The tool runs the
packaged word-docs and powerpoint-docs writers. No shell or local file is needed.

1. Discover the appropriate site with `sharepoint_list_sites`, its document library
   with `sharepoint_list_drives`, and the destination folder with `sharepoint_list_folder`.
   Use the destination the user named. Ask if multiple destinations are plausible;
   never guess a matter's folder. Create a folder with `sharepoint_create_folder` only
   when needed for the requested deliverable.
2. Draft the content. For substantive legal work, have the reviewer check the draft
   before saving a final document. Do not invent legal authorities or describe a draft
   as approved. Keep privileged material in the firm's SharePoint, not a public site
   or a repository.
3. Call `office_document_save` with `format`, `name`, complete `content`, `site_id`,
   `drive_id`, and `parent_item_id` when using a folder. The name must end in `.docx`
   or `.pptx`. This tool still refuses to overwrite an existing file. To save a clean
   Word draft as the next version of a file that is already there, use
   `office_document_revise` instead. Maximum content: 96,000 UTF-8 bytes; generated
   file: 2 MiB.
4. Check the result. On `isError`, the deliverable is not confirmed saved. If a
   request times out, inspect the destination before retrying because it may have
   succeeded. Return the actual `webUrl`, never a made-up URL or local path. If the
   Office link needs a sharing link, use `sharepoint_create_link` with
   `scope=organization` only. Never request an anonymous link.

## When an Office save fails

These rules apply to `office_document_save`, `office_document_revise`,
`office_document_redline`, `office_document_accept`,
`sharepoint_word_accept_tracked_changes`, `office_document_download_version`,
`office_document_review_preflight`, `sharepoint_download_version`, and
`sharepoint_word_review_preflight`, on every spoke.

- Tell the person the exact error text the tool returned, including any `type`,
  `code`, `reason` and `requestId`. Say plainly that the Word or PowerPoint file was
  not saved. Never report success.
- Do not save a `.txt`, `.md` or other plain-text upload with `sharepoint_upload_file`
  in place of a requested `.docx` or `.pptx`, and do not rename one. A text file is not
  the deliverable. Save a plain-text copy only if the person asks for one after you
  have told them about the failure, and label it as a plain-text copy, not the Word
  document.
- An error that says the request was refused
  before it reached the governed SharePoint gateway is a platform routing fault. It
  is not a folder or permission problem, so do not try other folders, sites or file
  names. Report it once with the exact error so the platform team can fix it, then
  retry the same save after they say it is fixed.
- A `policy_denied`, `guard_denied` or `workspace_denied` error means this spoke's
  policy refused the write. Report it and ask the person how to proceed. Do not try
  to get around it.
- A `could not complete` or timeout error may have saved the file anyway. Check the
  destination with `sharepoint_list_folder` before you retry.

## Content format

Each line becomes content. Use `# Title`, `## Subtitle`, `### Heading`, plain
paragraphs, `- Bullet`, `1. Numbered item`, and `| Column | Column |` table rows.
Inline **bold** and *italic* are supported by the Word writer. Use a line containing
exactly `---` between PowerPoint slides. Keep slides short and split dense content
across slides; the tool does not visually review slide overflow.

```text
# Matter update
## Draft for review
### Current status
- Documents received
- Review in progress
| Task | Owner |
| Review agreement | Counsel |
```

Body image directives and caller-supplied file paths remain unsupported.
Use the canonical profile for branding; never encode file paths in content. Docusaurus publishing is a separate workflow.

## Redline an existing Word document

Use `office_document_redline` when someone wants tracked changes on a Word file
already in SharePoint. Read it with `sharepoint_get_doc` and copy phrases exactly
from that text. The tool downloads the file itself; do not pass file bytes.

Each edit is one of `replace`, `delete`, `insert_after`, or `insert_before`.
`find` is an exact phrase from a single paragraph. `text` is the new or inserted
wording (omit it for `delete`). `author` is the name of the person who asked.

- A phrase must match once. If the tool says it matched more than once, pass a
  longer phrase or `occurrence` (1 is the first match). Nothing is saved until
  every phrase is unambiguous.
- The tool refuses a source with document protection enforced, a source that
  still has unresolved revision markup in any story part, and a `replace`
  whose `text` equals `find`. Revision markup includes insertions, deletions,
  moves, formatting changes, and table or cell changes in the main document,
  headers, footers, footnotes, endnotes, comments, and the glossary. Report
  the error and leave the original file unchanged. Word 2010 co-authoring
  conflict insertions and deletions are refused the same way. A mixed batch
  writes nothing when any edit is blocked.
- Do not cross a paragraph, a line break, or a table cell. Headers, footers,
  comments, and formatting-only changes are outside this tool. If the phrase is
  only in a header or footer, say so and stop.
- By default, save a new `.docx` name in the source file's folder. The source file
  stays as it was. `office_document_save` is not used for this and still refuses to
  overwrite.
- Pass `save_as=version` only when the person wants the tracked changes as the next
  version of that same item. Omit `name` and `parent_item_id` in that case. The
  check-in comment is the `author`. Any other `save_as` value is refused.
- The tool checks its own work. Tell the person it succeeded only when the result
  includes a file link and `acceptMatchesEdits` is true. Report how many insertions
  and deletions were marked. On `isError`, the redline was not saved.

## Accept tracked changes into a clean copy

Use `office_document_accept` (or `sharepoint_word_accept_tracked_changes` when
calling the SharePoint MCP client directly) when someone wants tracked changes
accepted into a separate clean `.docx` beside the source file. The source item
stays unchanged, and untouched styles, numbering, tables, headers, footers, and
other package parts are preserved.

1. If tracked edits are needed first, run `office_document_redline` first, then call
   `office_document_accept` (or `sharepoint_word_accept_tracked_changes`) with
   `site_id`, `drive_id`, `item_id`, and an optional sibling `name` ending in
   `.docx` (must differ from the source; `conflict=fail`).
2. Availability: the default spoke seat allows `office_document_accept` (through
   the governed SharePoint loopback path, with no separate SharePoint MCP client
   required), as well as `sharepoint-main__sharepoint_word_accept_tracked_changes`
   and `sharepoint__sharepoint_word_accept_tracked_changes` when a SharePoint MCP
   client is wired. A signed-in Microsoft user turn is still required when
   `actorAcl` is enabled (do not delegate to a child turn without user identity).
   If neither tool is available on this seat, say so plainly.
   Comments and reviewer names in `word/comments*.xml` stay in the clean copy.
   Packages with a thumbnail preview, an `altChunk`, or an embedded package are refused.
3. Report the new `webUrl` only when the result reports `remainingRevisions` is `0`
   and `textVerified` is `true`. On `isError`, nothing was saved — report the exact
   error and never substitute a plain-text upload.

## Review a Word document against a pinned historical version

Use `office_document_review_preflight` (or `sharepoint_word_review_preflight`)
when someone wants to compare the current Word file with one earlier SharePoint
version. First list versions with `sharepoint_list_versions` when that tool is
available, then pass `site_id`, `drive_id`, `item_id`, and the exact `version_id`.
Pass `expected_sha256` when the person named a hash. The tools are read-only:
they do not restore the version, accept tracked changes, or write a sibling.

1. `office_document_download_version` (or `sharepoint_download_version`) returns
   the pinned bytes and their SHA-256. A denied read is refused. A hash mismatch
   is refused as stale.
2. The preflight reports existing revisions, unsupported regions, and tagged
   content-control anchors on both copies. When `status` is `unsupported`, say
   so and let the person compare the copies in desktop Word. Do not regenerate
   the supplied document as a generic draft.
3. Availability: the default spoke seat allows `office_document_download_version`
   and `office_document_review_preflight` through the governed SharePoint
   loopback path, as well as the matching SharePoint MCP names when a SharePoint
   client is wired. If neither path is available, say so plainly.
4. On `isError`, nothing was restored or saved. Report the exact error.

## Save the next version of a Word document

Use `office_document_revise` when someone wants a clean Word draft to become the next
version of a `.docx` already in SharePoint. Pass `content`, `site_id`, `drive_id`,
and `item_id`. Pass `comment` as the name of the person who asked. The tool writes
the document itself and saves it on that item.

- Do not pass ZIP bytes, base64, or a file path. Do not upload or replace the Word
  package yourself.
- This does not create a second file. A new file still goes through
  `office_document_save`, which refuses to overwrite.
- Preview branding is not available on a version replace. On `isError`, the next
  version was not saved. Return the file link from the result, never a made-up URL.

## Brand profile

The tool automatically applies the LOCKED canonical BRAND.md palette, heading/body fonts and
checksummed PNG logo. Use brand_profile_get to inspect it and the brand-profile skill to
populate it. Draft or missing profiles use standard styles with an explicit notice. To review
a draft, use brand_mode preview and a DRAFT- filename. Never report preview branding as approved.
