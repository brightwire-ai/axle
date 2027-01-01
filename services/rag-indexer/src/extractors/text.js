// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Decode a downloaded object into indexable text by extension.
//   toText(name, buf)      -> string | null            (v1 contract: plain text, null = unsupported)
//   toDocument(name, buf)  -> {text, pages?, title} | null   (v2: markdown-ish text that keeps
//                             headings and tables, PDF pages, and a title for the chunk header)
const path = require('node:path');
const { extractPdf, extractPdfPages } = require('./pdf');
const { extractDocx, extractDocxMarkdown } = require('./docx');
const { htmlToMarkdown, htmlTitle } = require('./html');
const parse = require('../parse');

const TEXT_EXT = new Set([
  '.md',
  '.mdx',
  '.txt',
  '.markdown',
  '.rst',
  '.json',
  '.yaml',
  '.yml',
  '.csv',
  '.tsv',
  '.adoc',
]);
const MD_EXT = new Set(['.md', '.mdx', '.markdown']);
const HTML_EXT = new Set(['.html', '.htm']);

// PPTX, XLSX and images are indexable only with the parse sidecar (PARSE_URL).
function isIndexable(name, env = process.env) {
  const ext = path.extname(name).toLowerCase();
  return (
    TEXT_EXT.has(ext) ||
    HTML_EXT.has(ext) ||
    ext === '.pdf' ||
    ext === '.docx' ||
    parse.handles(name, env)
  );
}

// v1 plain-text flattening (kept for callers of toText).
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;

function stripFrontMatter(md) {
  const m = FRONT_MATTER.exec(md);
  return m ? md.slice(m[0].length) : md;
}

function frontMatterTitle(md) {
  const m = FRONT_MATTER.exec(md);
  if (!m) return null;
  const t = /^title:\s*(.+)$/m.exec(m[1]);
  return t ? t[1].trim().replace(/^['"]|['"]$/g, '') : null;
}

function firstHeading(md) {
  const m = /^#\s+(.+?)\s*#*\s*$/m.exec(md);
  return m ? m[1].trim() : null;
}

function fileTitle(name) {
  const base = path.basename(name, path.extname(name));
  return base.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim() || base;
}

async function toText(name, buf, env = process.env) {
  const ext = path.extname(name).toLowerCase();
  if (TEXT_EXT.has(ext)) {
    const s = buf.toString('utf8');
    return MD_EXT.has(ext) ? stripFrontMatter(s) : s;
  }
  if (HTML_EXT.has(ext)) return htmlToText(buf.toString('utf8'));
  if (ext === '.pdf') return extractPdf(buf);
  if (ext === '.docx') return extractDocx(buf, env);
  return null;
}

const FALLBACK_EXT = new Set(['.pdf', '.docx']);

// PDFs are read text-first (2026-09-28): the in-image text layer is extracted in well under a second, and the parse
// sidecar (Docling layout, 5-80 s per PDF) is used only when that layer is thin, i.e. a scanned document.
// PARSE_PDF_TEXT_FIRST=false sends every PDF to the sidecar; PARSE_PDF_MIN_CHARS_PER_PAGE (50) sets "thin".
async function pdfTextLayer(buf, env) {
  if (/^(0|false|no|off)$/i.test(String(env.PARSE_PDF_TEXT_FIRST || '').trim())) return null;
  const min =
    Number(env.PARSE_PDF_MIN_CHARS_PER_PAGE) > 0 ? Number(env.PARSE_PDF_MIN_CHARS_PER_PAGE) : 50;
  try {
    // A copy: pdf.js transfers (detaches) the buffer it reads, and a thin layer sends the original on to the sidecar.
    const { text, pages } = await extractPdfPages(Buffer.from(buf));
    const chars = String(text || '').replace(/\s+/g, '').length;
    return chars >= Math.max(1, pages.length) * min ? { text, pages } : null;
  } catch {
    return null; // no text layer: the sidecar OCRs it
  }
}

async function toDocument(name, buf, { env = process.env, fetchImpl } = {}) {
  const ext = path.extname(name).toLowerCase();
  if (ext === '.pdf' && parse.handles(name, env)) {
    const layer = await pdfTextLayer(buf, env);
    if (layer)
      return { text: layer.text, pages: layer.pages, title: fileTitle(name), format: 'pdf:text' };
  }
  if (parse.handles(name, env)) {
    try {
      const r = await parse.parseDocument(name, buf, { env, ...(fetchImpl ? { fetchImpl } : {}) });
      const title = firstHeading(r.text) || fileTitle(name);
      return {
        text: r.text,
        ...(r.pages ? { pages: r.pages } : {}),
        title,
        format: `${ext.slice(1)}:${r.method || 'docling'}`,
      };
    } catch (e) {
      // A scanned page with no text after OCR, or a type only the sidecar reads, is a skip; a
      // sidecar failure on a PDF or DOCX falls back to the in-image extractor.
      if (
        e.reason === 'ocr_empty' ||
        e.reason === 'over_size' ||
        e.reason === 'extracted_over_size' ||
        e.reason === 'over_pages' ||
        !FALLBACK_EXT.has(ext)
      )
        throw e;
    }
  }
  if (MD_EXT.has(ext)) {
    const raw = buf.toString('utf8');
    const text = stripFrontMatter(raw);
    return {
      text,
      title: frontMatterTitle(raw) || firstHeading(text) || fileTitle(name),
      format: 'markdown',
    };
  }
  if (TEXT_EXT.has(ext))
    return { text: buf.toString('utf8'), title: fileTitle(name), format: 'text' };
  if (HTML_EXT.has(ext)) {
    const html = buf.toString('utf8');
    const text = htmlToMarkdown(html);
    return {
      text,
      title: htmlTitle(html) || firstHeading(text) || fileTitle(name),
      format: 'html',
    };
  }
  if (ext === '.pdf') {
    const { text, pages } = await extractPdfPages(buf);
    return { text, pages, title: fileTitle(name), format: 'pdf' };
  }
  if (ext === '.docx') {
    const text = await extractDocxMarkdown(buf, env);
    return { text, title: firstHeading(text) || fileTitle(name), format: 'docx' };
  }
  return null;
}

module.exports = {
  isIndexable,
  toText,
  toDocument,
  htmlToText,
  stripFrontMatter,
  frontMatterTitle,
  firstHeading,
  fileTitle,
  TEXT_EXT,
  HTML_EXT,
};
