# docx-inbound-text

Inbound `.docx` paragraph text joins the agent prompt the same way PDF text already does, on every channel.

## What openclaw@2026.9.5 does

`extensions/document-extract` advertises one extractor, `pdf`, for `application/pdf`. `extractPdfContent` forces that MIME and throws when the plugin is off.

Mattermost saves each `file_id` with `saveRemoteMedia` and puts `{ path, contentType }` on the inbound context. That context is not channel-specific. `get-reply` calls `applyMediaUnderstanding`, which calls `extractFileContext` unless the turn is audio-only.

`classifyFileAttachment` extracts a buffer only when the bytes classify as text, or as a document whose MIME is `application/pdf`. Anything else, including `application/vnd.openxmlformats-officedocument.wordprocessingml.document`, becomes `unsupported-format`. The prompt then says PDF and plain-text attachments can be read, or names the Office zip and a local path. The read tool returns those zip bytes. Spokes have no shell.

When extraction succeeds, `renderFileAttachmentOutcome` wraps the text with `wrapExternalContent` (`includeWarning: false`) and `renderFileContextBlock` emits:

```text
<file name="…" mime="…">
…text…
</file>
```

`applyMediaUnderstanding` appends that block to `ctx.agentText` and `ctx.Body`. PDF text is capped with `truncateUtf16Safe` at `limits.maxChars` (default `60000`, `DEFAULT_INPUT_FILE_MAX_CHARS`). The file itself is already capped at `limits.maxBytes` (inbound default 20MB, hard cap 25MB).

Teams Word text is a different path: Graph download plus `extractDocumentText` in the SharePoint MCP server (`mammoth`). That code is not in the gateway image. Calling it would add a runtime dependency. This patch does not.

## Patch

On ingest, a buffer is a docx when it is a zip that contains `word/document.xml`. The docx MIME is the usual case; a zip sniffed as `application/zip` with that member is the same file. A zip without that member is refused and stays on the existing unsupported-format path. PDF and plain text keep their anchors.

Paragraph text is the `w:t` runs in each `w:p` (tabs and breaks kept, XML entities decoded), then the same newline normalize `extractDocumentText` uses after mammoth. The visible cap is `limits.maxChars` via `truncateUtf16Safe`. The `word/document.xml` member is refused when its uncompressed size exceeds `limits.maxBytes`. Nothing in this patch logs file bytes or extracted text.

An explicit `allowedMimes` list that omits the docx MIME still rejects it, the same way an explicit list that omits PDF does. The default list does not name docx; the ingest path adds it only when no allowlist is configured.

Anchors: `file-context-*.mjs` (`classification.mime === "application/pdf"`) and `input-files-*.mjs` (`extractFileContentFromBuffer`). The helper is installed as `dist/axle-docx-inbound-text.mjs`. Applied from `enabled.txt`.

## Verify

`node --test services/gateway-image/patches/docx-inbound-text/docx-inbound-text.test.mjs`

The test builds a one-sentence docx in memory. It does not read a customer file.
