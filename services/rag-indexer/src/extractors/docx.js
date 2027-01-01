// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// DOCX extractors via mammoth (pure JS). extractDocx returns plain text (v1); extractDocxMarkdown
// converts through HTML so headings and tables survive for the structure-aware chunker.
const mammoth = require('mammoth');
const { overLimit } = require('./docxZip');

function _buf(buf) {
  return Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
}

function assertWithinZipCaps(buf, env) {
  const over = overLimit(buf, env);
  if (!over) return;
  const err = new Error(`DOCX skipped: ${over.detail}`);
  err.reason = over.reason;
  throw err;
}

function _empty() {
  const err = new Error('DOCX extracted empty text (image-only or corrupt?)');
  err.reason = 'empty';
  return err;
}

async function readDocx(operation) {
  try {
    return await operation();
  } catch (e) {
    if (e.reason) throw e;
    if (!/zip|xml|uncompressed|element|central directory|corrupt/i.test(String(e.message || '')))
      throw e;
    // Mammoth is a local ZIP/XML decoder. Failures here describe the downloaded
    // bytes, not a transient provider read. Keep full-sync health meaningful while
    // recording the file as an explicit, permanent extraction skip.
    const err = new Error('DOCX could not be extracted');
    err.reason = 'invalid_document';
    throw err;
  }
}

async function extractDocx(buf, env = process.env) {
  const bytes = _buf(buf);
  assertWithinZipCaps(bytes, env);
  const result = await readDocx(() => mammoth.extractRawText({ buffer: bytes }));
  if (!result || typeof result.value !== 'string') {
    throw new Error('mammoth returned no text value');
  }
  const text = result.value.trim();
  if (!text) throw _empty();
  return text;
}

async function extractDocxMarkdown(buf, env = process.env) {
  const bytes = _buf(buf);
  assertWithinZipCaps(bytes, env);
  const { htmlToMarkdown } = require('./html');
  // The Title style becomes the document's H1; Heading 1..n keep their levels below it.
  const styleMap = [
    "p[style-name='Title'] => h1:fresh",
    "p[style-name='Heading 1'] => h2:fresh",
    "p[style-name='Heading 2'] => h3:fresh",
    "p[style-name='Heading 3'] => h4:fresh",
    "p[style-name='Heading 4'] => h5:fresh",
  ];
  const result = await readDocx(() => mammoth.convertToHtml({ buffer: bytes }, { styleMap }));
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const md = htmlToMarkdown((result && result.value) || '').trim();
  if (!md) throw _empty();
  return md;
}

module.exports = { extractDocx, extractDocxMarkdown };
