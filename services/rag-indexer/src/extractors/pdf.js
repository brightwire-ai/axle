// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// PDF text-layer extractor (pdf-parse v2). The legacy OCR ladder (tesseract) is not carried into
// this image: scanned PDFs are skipped with reason pdf_empty_text until the parse service (RG12)
// handles them. extractPdfPages keeps page numbers for citations.
const { PDFParse } = require('pdf-parse');

const PDF_EMPTY_TEXT_REASON = 'pdf_empty_text';
// pdf-parse v2 separates pages in result.text with "-- N of M --" lines.
const PAGE_MARKER = /^\s*-- \d+ of \d+ --\s*$/gm;

function clean(s) {
  return String(s || '')
    .replace(PAGE_MARKER, '')
    .trim();
}

async function _parse(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const origWarn = console.warn;
  console.warn = () => {};
  const parser = new PDFParse(data);
  try {
    return await parser.getText();
  } catch (e) {
    const err = new Error(`pdf-parse failed: ${e.message}`);
    err.reason = 'extract_failed';
    throw err;
  } finally {
    // Without destroy() pdf.js keeps every loaded document: a long crawl grew until it was OOMKilled (2026-09-28).
    await parser.destroy().catch(() => {});
    console.warn = origWarn;
  }
}

function _empty() {
  const err = new Error(
    `PDF extracted empty text (image-only / scanned) [${PDF_EMPTY_TEXT_REASON}]`,
  );
  err.reason = PDF_EMPTY_TEXT_REASON;
  return err;
}

async function extractPdf(buf) {
  const result = await _parse(buf);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const text = clean(result && result.text);
  if (!text) throw _empty();
  return text;
}

async function extractPdfPages(buf) {
  const result = await _parse(buf);
  const pages = (result && Array.isArray(result.pages) ? result.pages : [])
    .map((p) => ({ page: Number(p.num), text: clean(p.text) }))
    .filter((p) => p.text);
  if (!pages.length) {
    // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
    const text = clean(result && result.text);
    if (!text) throw _empty();
    return { text, pages: [{ page: 1, text }] };
  }
  return { text: pages.map((p) => p.text).join('\n\n'), pages };
}

module.exports = { extractPdf, extractPdfPages, PDF_EMPTY_TEXT_REASON };
