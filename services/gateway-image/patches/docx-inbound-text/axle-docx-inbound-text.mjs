// Inbound .docx paragraph text for the shared file-context path.
// document-extract in openclaw@2026.9.5 advertises PDF only. This module reads
// word/document.xml from the saved zip and returns paragraph text. It does not
// log file bytes or extracted text, and it does not fetch or write anything.
import { inflateRawSync } from 'node:zlib';

const DOCX_MEMBER = 'word/document.xml';
/** Same byte ceiling as inbound file extraction (INBOUND_FILE_EXTRACTION_MAX_BYTES_CAP). */
const MAX_XML_BYTES = 26_214_400;
/** Same default as input-file text (DEFAULT_INPUT_FILE_MAX_CHARS). */
const MAX_TEXT_CHARS = 60_000;
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_EOCD = 0x06054b50;
const ZIP64 = 0xffffffff;

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

function cap(value, fallback) {
  const number = typeof value === 'number' ? value : fallback;
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.floor(number);
}

function isZip(buffer) {
  if (buffer.length < 4) return false;
  const signature = buffer.readUInt32LE(0);
  return (
    signature === ZIP_LOCAL ||
    signature === 0x05064b50 ||
    signature === ZIP_EOCD ||
    signature === 0x07064b50
  );
}

function findEocd(buffer) {
  const min = 22;
  if (buffer.length < min) return -1;
  const start = Math.max(0, buffer.length - (min + 65535));
  for (let index = buffer.length - min; index >= start; index -= 1) {
    if (buffer.readUInt32LE(index) !== ZIP_EOCD) continue;
    const commentLength = buffer.readUInt16LE(index + 20);
    if (index + min + commentLength === buffer.length) return index;
  }
  return -1;
}

function inflateMember(buffer, localOffset, method, compressedSize, uncompressedSize, maxBytes) {
  if (uncompressedSize > maxBytes) return null;
  if (localOffset < 0 || localOffset + 30 > buffer.length) return null;
  if (buffer.readUInt32LE(localOffset) !== ZIP_LOCAL) return null;
  const nameLength = buffer.readUInt16LE(localOffset + 26);
  const extraLength = buffer.readUInt16LE(localOffset + 28);
  const dataStart = localOffset + 30 + nameLength + extraLength;
  const dataEnd = dataStart + compressedSize;
  if (dataStart > buffer.length || dataEnd > buffer.length || dataEnd < dataStart) return null;
  const compressed = buffer.subarray(dataStart, dataEnd);
  if (method === 0) {
    if (compressed.length !== uncompressedSize) return null;
    return Buffer.from(compressed);
  }
  if (method !== 8) return null;
  const inflated = inflateRawSync(compressed, { maxOutputLength: uncompressedSize });
  if (inflated.length !== uncompressedSize) return null;
  return inflated;
}

function readDocumentXml(value, maxBytes) {
  const buffer = asBuffer(value);
  if (!buffer || !isZip(buffer)) return null;
  const eocd = findEocd(buffer);
  if (eocd < 0) return null;
  const total = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (directoryOffset === ZIP64 || directorySize === ZIP64) return null;
  const directoryEnd = directoryOffset + directorySize;
  if (directoryEnd > buffer.length) return null;
  let position = directoryOffset;
  for (let entry = 0; entry < total && position + 46 <= directoryEnd; entry += 1) {
    if (buffer.readUInt32LE(position) !== ZIP_CENTRAL) return null;
    const flags = buffer.readUInt16LE(position + 8);
    const method = buffer.readUInt16LE(position + 10);
    const compressedSize = buffer.readUInt32LE(position + 20);
    const uncompressedSize = buffer.readUInt32LE(position + 24);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const localOffset = buffer.readUInt32LE(position + 42);
    const nameStart = position + 46;
    const nameEnd = nameStart + nameLength;
    const next = nameEnd + extraLength + commentLength;
    if (nameEnd > directoryEnd || next > directoryEnd) return null;
    const name = buffer.toString('utf8', nameStart, nameEnd);
    position = next;
    if (name !== DOCX_MEMBER) continue;
    if (flags & 1) return null;
    if (compressedSize === ZIP64 || uncompressedSize === ZIP64 || localOffset === ZIP64) {
      return null;
    }
    return inflateMember(buffer, localOffset, method, compressedSize, uncompressedSize, maxBytes);
  }
  return null;
}

function fromCode(code) {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) return '';
  if (code >= 0xd800 && code <= 0xdfff) return '';
  return String.fromCodePoint(code);
}

function decodeXml(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => fromCode(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, digits) => fromCode(Number.parseInt(digits, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function normalize(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** UTF-16 truncate that does not split a surrogate pair. Same rule as truncateUtf16Safe. */
function truncateUtf16(text, maxChars) {
  const limit = cap(maxChars, 0);
  if (text.length <= limit) return text;
  let end = limit;
  const previous = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end = end > 0 ? end - 1 : end + 1;
    if (end <= 0) return '';
  }
  return text.slice(0, end);
}

function paragraphText(xml, maxChars) {
  const limit = cap(maxChars, MAX_TEXT_CHARS);
  const parts = [];
  let used = 0;
  const paragraphs = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
  let paragraph = paragraphs.exec(xml);
  while (paragraph) {
    const tokens =
      /<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<w:t\b([^>]*)>([\s\S]*?)<\/w:t>/gi;
    let piece = '';
    let token = tokens.exec(paragraph[1] ?? '');
    while (token) {
      if (/^<w:tab/i.test(token[0])) piece += '\t';
      else if (/^<w:br/i.test(token[0]) || /^<w:cr/i.test(token[0])) piece += '\n';
      else piece += decodeXml(token[2] ?? '');
      if (piece.length > limit) break;
      token = tokens.exec(paragraph[1] ?? '');
    }
    parts.push(piece);
    used += piece.length + 1;
    if (used > limit) break;
    paragraph = paragraphs.exec(xml);
  }
  return normalize(parts.join('\n'));
}

/**
 * True when the bytes are a zip that contains word/document.xml and that
 * member fits in the inbound byte cap. A docx MIME claim without that member
 * is not enough. Other zips, including spreadsheets and lookalike names, are
 * false.
 */
export function bufferIsInboundDocx(buffer, mime) {
  // The classified MIME is not trusted on its own. A claimed docx type without
  // word/document.xml is refused, and a zip that has that member is admitted.
  void mime;
  try {
    return readDocumentXml(buffer, MAX_XML_BYTES) != null;
  } catch {
    return false;
  }
}

/**
 * Paragraph text from a .docx, or null when the bytes are not one.
 * Paragraphs are w:p blocks. Each block keeps w:t text, with w:tab, w:br, and
 * w:cr. The character cap matches the PDF input-file cap unless the caller
 * passes the inbound limit.
 */
export function extractDocxParagraphText(buffer, options = {}) {
  try {
    const xml = readDocumentXml(buffer, cap(options.maxBytes, MAX_XML_BYTES));
    if (xml == null) return null;
    const maxChars = cap(options.maxChars, MAX_TEXT_CHARS);
    return truncateUtf16(paragraphText(xml.toString('utf8'), maxChars), maxChars);
  } catch {
    return null;
  }
}
