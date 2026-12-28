#!/usr/bin/env python3
"""Put inbound .docx paragraph text on the agent prompt next to PDF text.

openclaw@2026.9.5 document-extract advertises application/pdf only. Inbound
file context admits that MIME and plain text. A saved .docx is OOXML, so the
read tool returns zip bytes. This patch extracts w:t paragraph text on the
shared ingest path. It does not log file bytes or extracted text.
"""
import os
import shutil
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from _lib import die, find_one, parse_args  # noqa: E402

MARKER = "/* axle docx-inbound-text */"
HERE = os.path.dirname(os.path.abspath(__file__))
MODULE = "axle-docx-inbound-text.mjs"
DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"

FILE_IMPORT_OLD = (
    'import { a as renderFileContextBlock, i as sanitizeMimeType, n as renderFileAttachmentOutcome, r as resolveFileExtractionOutcome, t as isSkippedFileOutcome } from "./file-attachment-outcomes-CQgRPzch.mjs";\n'
)
FILE_IMPORT_NEW = (
    FILE_IMPORT_OLD
    + "import { bufferIsInboundDocx as axleBufferIsInboundDocx } "
    + 'from "./axle-docx-inbound-text.mjs"; '
    + MARKER
    + "\n"
)

GATE_OLD = (
    '\tif (classification.class !== "text" && '
    '!(classification.class === "document" && '
    'classification.mime === "application/pdf")) {\n'
)
GATE_NEW = (
    "\tconst axleInboundDocx = axleBufferIsInboundDocx("
    "bufferResult.buffer, classification.mime);\n"
    + '\tif (classification.class !== "text" && '
    '!(classification.class === "document" && '
    'classification.mime === "application/pdf") && !axleInboundDocx) {\n'
)

MIME_OLD = "\tconst mimeType = sanitizeMimeType(classification.mime);\n"
MIME_NEW = (
    "\tconst mimeType = axleInboundDocx ? "
    f'"{DOCX_MIME}" : sanitizeMimeType(classification.mime);\n'
)

ALLOW_OLD = (
    '\tif (!limits.allowedMimesConfigured && classification.class === "text") '
    "allowedMimes.add(mimeType);\n"
)
ALLOW_NEW = (
    ALLOW_OLD + "\tif (!limits.allowedMimesConfigured && axleInboundDocx) "
    f'allowedMimes.add("{DOCX_MIME}");\n'
)

INPUT_IMPORT_OLD = (
    'import { t as extractPdfContent } from "./pdf-extract-Do6ZClQ7.mjs";\n'
)
INPUT_IMPORT_NEW = (
    INPUT_IMPORT_OLD
    + "import { extractDocxParagraphText as axleExtractDocxParagraphText } "
    + 'from "./axle-docx-inbound-text.mjs"; '
    + MARKER
    + "\n"
)

TEXT_RETURN_OLD = (
    "\treturn {\n"
    "\t\tfilename,\n"
    "\t\t...decodeTextContent(buffer, charset, limits.maxChars)\n"
    "\t};\n"
)
TEXT_RETURN_NEW = (
    f'\tif (mimeType === "{DOCX_MIME}") {{\n'
    "\t\tconst axleDocxText = axleExtractDocxParagraphText(buffer, {\n"
    "\t\t\tmaxChars: limits.maxChars,\n"
    "\t\t\tmaxBytes: limits.maxBytes\n"
    "\t\t});\n"
    "\t\tif (axleDocxText == null) "
    'throw new Error("Unsupported file MIME type: not a docx");\n'
    "\t\treturn {\n"
    "\t\t\tfilename,\n"
    "\t\t\ttext: axleDocxText "
    '? truncateUtf16Safe(axleDocxText, limits.maxChars) : ""\n'
    "\t\t};\n"
    "\t}\n"
    + TEXT_RETURN_OLD
)


def splice(src: str, pairs: list[tuple[str, str, str]]) -> str:
    for label, old, _new in pairs:
        count = src.count(old)
        if count != 1:
            die(f"{label} anchor count {count}")
    for _label, old, new in pairs:
        src = src.replace(old, new, 1)
    return src


def patch_file(path: str, pairs: list[tuple[str, str, str]], mode: str) -> None:
    name = os.path.basename(path)
    with open(path, encoding="utf-8") as handle:
        src = handle.read()
    if MARKER in src:
        print(f"  already applied: {name}")
        return
    if mode == "check":
        for label, old, _new in pairs:
            count = src.count(old)
            if count != 1:
                die(f"{label} anchor count {count} in {name}")
        print(f"  anchor ok: {name}")
        return
    updated = splice(src, pairs)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(updated)
    print(f"  patched: {name}")


def main() -> None:
    args = parse_args("inbound docx paragraph text")
    module_src = os.path.join(HERE, MODULE)
    if not os.path.isfile(module_src):
        die(f"missing {module_src}")
    file_context = find_one(
        args.dist,
        "file-context-*.js",
        must_contain='classification.mime === "application/pdf"',
    )
    input_files = find_one(
        args.dist,
        "input-files-*.js",
        must_contain="async function extractFileContentFromBuffer",
    )
    patch_file(
        file_context,
        [
            ("import", FILE_IMPORT_OLD, FILE_IMPORT_NEW),
            ("pdf gate", GATE_OLD, GATE_NEW),
            ("mime", MIME_OLD, MIME_NEW),
            ("allow", ALLOW_OLD, ALLOW_NEW),
        ],
        args.mode,
    )
    patch_file(
        input_files,
        [
            ("import", INPUT_IMPORT_OLD, INPUT_IMPORT_NEW),
            ("text return", TEXT_RETURN_OLD, TEXT_RETURN_NEW),
        ],
        args.mode,
    )
    if args.mode == "apply":
        dest = os.path.join(args.dist, MODULE)
        shutil.copyfile(module_src, dest)
        print(f"  installed: {MODULE}")


if __name__ == "__main__":
    main()
