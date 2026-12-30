/**
 * In-process OOXML tracked-changes acceptance for Word (.docx) files.
 *
 * Accepts WordprocessingML insertions (w:ins), deletions (w:del), and paragraph-mark
 * deletions/insertions (w:pPr/w:rPr/w:del, w:pPr/w:rPr/w:ins) into a clean copy while
 * leaving untouched package parts (styles, numbering, themes, media, relationships,
 * content types, and untouched headers/footers) byte-for-byte identical.
 *
 * Fails closed (SafetyError) on encrypted, macro-enabled, protected, or digitally signed
 * documents, malformed XML/ZIP packages, DTD/entity declarations, or unsupported revision
 * markup (moves, property changes, table structural changes, alternate-content revisions,
 * comments revisions, deleted section breaks, etc.). Zero dependencies; no disk access.
 */
import { deflateRawSync } from 'node:zlib';
import {
  crc32,
  listZipEntries,
  MAX_ARCHIVE_ENTRIES,
  readZipMember,
  type ZipEntry,
} from './archive.js';
import type { GraphDriveItem } from './graph.js';
import { SafetyError } from './policy.js';

export const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
export const MC_NS = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
export const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const STRICT_R_NS = 'http://purl.oclc.org/ooxml/officeDocument/relationships';
export const M_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math';
const STRICT_M_NS = 'http://purl.oclc.org/ooxml/officeDocument/math';
export const W14_NS = 'http://schemas.microsoft.com/office/word/2010/wordml';
const PKG_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OFFICE_DOC_REL_TYPE =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const STRICT_OFFICE_DOC_REL_TYPE =
  'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument';
const VML_NS = 'urn:schemas-microsoft-com:vml';
const OFFICE_NS = 'urn:schemas-microsoft-com:office:office';
const DRAWINGML_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const CHART_NS = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const DOCX_MAIN_CT =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const DOCX_SETTINGS_CT =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml';

export const MAX_XML_PART_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_XML_DEPTH = 512;
export const MAX_PACKAGE_ENTRIES = MAX_ARCHIVE_ENTRIES;

const DOS_DATE_1980_01_01 = 0x0021;
const DOS_TIME_00_00_00 = 0x0000;

const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

const SUPPORTED_CONTENT_PART_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/i;

export const UNSUPPORTED_REVISION_TAGS: ReadonlySet<string> = new Set([
  'moveFrom',
  'moveTo',
  'moveFromRangeStart',
  'moveFromRangeEnd',
  'moveToRangeStart',
  'moveToRangeEnd',
  'rPrChange',
  'pPrChange',
  'sectPrChange',
  'tblPrChange',
  'tblPrExChange',
  'tblGridChange',
  'trPrChange',
  'tcPrChange',
  'numberingChange',
  'cellIns',
  'cellDel',
  'cellMerge',
  'customXmlInsRangeStart',
  'customXmlInsRangeEnd',
  'customXmlDelRangeStart',
  'customXmlDelRangeEnd',
  'customXmlMoveFromRangeStart',
  'customXmlMoveFromRangeEnd',
  'customXmlMoveToRangeStart',
  'customXmlMoveToRangeEnd',
  'delInstrText',
]);

export const UNSUPPORTED_W14_REVISION_TAGS: ReadonlySet<string> = new Set([
  'conflictIns',
  'conflictDel',
  'customXmlConflictInsRangeStart',
  'customXmlConflictInsRangeEnd',
  'customXmlConflictDelRangeStart',
  'customXmlConflictDelRangeEnd',
]);

export const ALL_REVISION_TAGS: ReadonlySet<string> = new Set([
  ...UNSUPPORTED_REVISION_TAGS,
  'ins',
  'del',
  'delText',
]);

const TRUE_VALS = new Set(['1', 'true', 'on']);
const FALSE_VALS = new Set(['0', 'false', 'off']);
const FORBIDDEN_INSIDE_DEL = new Set([
  'fldChar',
  'delInstrText',
  'p',
  'tbl',
  'tr',
  'tc',
  'drawing',
  'pict',
  'object',
  'footnoteReference',
  'endnoteReference',
  'commentReference',
  'commentRangeStart',
  'commentRangeEnd',
  'footnoteRef',
  'endnoteRef',
  'annotationRef',
  'subDoc',
  'altChunk',
  'control',
  'movie',
  'background',
]);
const PROTECTION_ATTRS = new Set(['hash', 'salt', 'cryptProviderType', 'cryptAlgorithmType']);

const WORD_REL_TYPE_SUFFIXES = [
  '/comments',
  '/commentsextended',
  '/commentsids',
  '/commentsextensible',
  '/styles',
  '/numbering',
  '/glossarydocument',
  '/endnotes',
  '/footnotes',
  '/header',
  '/footer',
  '/settings',
  '/websettings',
  '/fonttable',
];

export interface WordAcceptOptions {
  maxPartBytes?: number;
  maxTotalUncompressedBytes?: number;
  maxOutputBytes?: number;
  maxEntries?: number;
}

export interface WordAcceptSummary {
  insertionsAccepted: number;
  deletionsAccepted: number;
  deletedParagraphsAccepted: number;
  trackingDisabled: boolean;
  partsModified: string[];
  partsPreserved: string[];
  remainingRevisions: 0;
  textVerified: true;
}

export interface WordAcceptResult {
  buffer: Buffer;
  summary: WordAcceptSummary;
}

// ---- Lossless XML parser & serializer ---------------------------------------------------------

interface XmlAttr {
  rawName: string;
  prefix: string;
  localName: string;
  nsUri: string;
  quote: '"' | "'";
  rawValue: string;
  value: string;
}

interface XmlElement {
  kind: 'element';
  rawName: string;
  prefix: string;
  localName: string;
  nsUri: string;
  attrs: XmlAttr[];
  children: XmlNode[];
  selfClosing: boolean;
}

interface XmlText {
  kind: 'text';
  raw: string;
}

interface XmlComment {
  kind: 'comment';
  raw: string;
}

interface XmlPI {
  kind: 'pi';
  raw: string;
}

interface XmlCData {
  kind: 'cdata';
  raw: string;
}

type XmlNode = XmlElement | XmlText | XmlComment | XmlPI | XmlCData;

interface XmlDocument {
  prolog: string;
  root: XmlElement;
  epilog: string;
}

function splitQName(rawName: string): { prefix: string; localName: string } {
  const colon = rawName.indexOf(':');
  if (colon < 0) return { prefix: '', localName: rawName };
  return { prefix: rawName.slice(0, colon), localName: rawName.slice(colon + 1) };
}

function isXmlWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function isNameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  if (c <= 0x20) return false;
  return (
    ch !== '<' &&
    ch !== '>' &&
    ch !== '/' &&
    ch !== '=' &&
    ch !== '"' &&
    ch !== "'" &&
    ch !== '?' &&
    ch !== '!'
  );
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (_match, ent: string) => {
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent === 'amp') return '&';
    if (ent.startsWith('#x')) {
      const cp = Number.parseInt(ent.slice(2), 16);
      if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) {
        throw new SafetyError(`malformed XML character reference '&${ent};'`);
      }
      return String.fromCodePoint(cp);
    }
    const cp = Number.parseInt(ent.slice(1), 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) {
      throw new SafetyError(`malformed XML character reference '&${ent};'`);
    }
    return String.fromCodePoint(cp);
  });
}

function parseXml(bytes: Buffer, partName: string): XmlDocument {
  let text = bytes.toString('utf8');
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(text)) {
    throw new SafetyError(`${partName}: DTD or entity declarations are not permitted`);
  }

  const len = text.length;
  let pos = 0;

  const skipWs = (): number => {
    const start = pos;
    while (pos < len) {
      const ch = text[pos];
      if (!ch || !isXmlWhitespaceChar(ch)) break;
      pos += 1;
    }
    return pos - start;
  };

  const readName = (): string => {
    const start = pos;
    while (pos < len) {
      const ch = text[pos];
      if (!ch || !isNameChar(ch)) break;
      pos += 1;
    }
    if (pos === start) {
      throw new SafetyError(`${partName}: malformed XML element or attribute name`);
    }
    return text.slice(start, pos);
  };

  const baseNs = new Map<string, string>([
    ['xml', XML_NS],
    ['xmlns', XMLNS_NS],
  ]);

  const stack: { el: XmlElement; ns: Map<string, string> }[] = [];
  let root: XmlElement | null = null;
  let prologEnd = 0;
  let epilogStart = len;

  while (pos < len) {
    const lt = text.indexOf('<', pos);
    if (lt < 0) {
      const tail = text.slice(pos);
      if (stack.length > 0) {
        throw new SafetyError(`${partName}: unclosed XML element`);
      }
      if (root === null) {
        throw new SafetyError(`${partName}: XML part has no root element`);
      }
      if (tail.trim().length > 0) {
        throw new SafetyError(`${partName}: unexpected text after XML root element`);
      }
      break;
    }

    if (lt > pos) {
      const rawText = text.slice(pos, lt);
      if (stack.length > 0) {
        const current = stack[stack.length - 1];
        if (current) current.el.children.push({ kind: 'text', raw: rawText });
      } else if (rawText.trim().length > 0) {
        throw new SafetyError(`${partName}: unexpected text outside XML root element`);
      }
      pos = lt;
    }

    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos + 4);
      if (end < 0) throw new SafetyError(`${partName}: unterminated XML comment`);
      const raw = text.slice(pos, end + 3);
      if (stack.length > 0) {
        const current = stack[stack.length - 1];
        if (current) current.el.children.push({ kind: 'comment', raw });
      }
      pos = end + 3;
      continue;
    }

    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos + 2);
      if (end < 0) throw new SafetyError(`${partName}: unterminated XML processing instruction`);
      const raw = text.slice(pos, end + 2);
      if (stack.length > 0) {
        const current = stack[stack.length - 1];
        if (current) current.el.children.push({ kind: 'pi', raw });
      }
      pos = end + 2;
      continue;
    }

    if (text.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) {
        throw new SafetyError(`${partName}: CDATA section outside XML root element`);
      }
      const end = text.indexOf(']]>', pos + 9);
      if (end < 0) throw new SafetyError(`${partName}: unterminated XML CDATA section`);
      const raw = text.slice(pos, end + 3);
      const current = stack[stack.length - 1];
      if (current) current.el.children.push({ kind: 'cdata', raw });
      pos = end + 3;
      continue;
    }

    if (text.startsWith('<!', pos)) {
      throw new SafetyError(`${partName}: unsupported XML declaration`);
    }

    if (text.startsWith('</', pos)) {
      pos += 2;
      const closeName = readName();
      skipWs();
      if (text[pos] !== '>') {
        throw new SafetyError(`${partName}: malformed XML closing tag '</${closeName}'`);
      }
      pos += 1;
      const top = stack.pop();
      if (!top || top.el.rawName !== closeName) {
        throw new SafetyError(`${partName}: mismatched XML closing tag '</${closeName}>'`);
      }
      if (stack.length === 0) {
        epilogStart = pos;
      }
      continue;
    }

    // Opening or self-closing tag.
    if (stack.length === 0 && root !== null) {
      throw new SafetyError(`${partName}: XML part contains multiple root elements`);
    }
    const tagStart = pos;
    pos += 1;
    const rawName = readName();
    const rawAttrs: { rawName: string; quote: '"' | "'"; rawValue: string; value: string }[] = [];
    let selfClosing = false;

    while (true) {
      const ws = skipWs();
      if (pos >= len) {
        throw new SafetyError(`${partName}: unterminated XML start tag '<${rawName}'`);
      }
      if (text.startsWith('/>', pos)) {
        selfClosing = true;
        pos += 2;
        break;
      }
      if (text[pos] === '>') {
        pos += 1;
        break;
      }
      if (ws === 0 && rawAttrs.length > 0) {
        throw new SafetyError(`${partName}: missing whitespace between XML attributes`);
      }
      const attrName = readName();
      skipWs();
      if (text[pos] !== '=') {
        throw new SafetyError(`${partName}: malformed XML attribute '${attrName}'`);
      }
      pos += 1;
      skipWs();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") {
        throw new SafetyError(`${partName}: XML attribute '${attrName}' is not quoted`);
      }
      pos += 1;
      const valEnd = text.indexOf(quote, pos);
      if (valEnd < 0) {
        throw new SafetyError(`${partName}: unterminated XML attribute value for '${attrName}'`);
      }
      const rawValue = text.slice(pos, valEnd);
      pos = valEnd + 1;
      rawAttrs.push({
        rawName: attrName,
        quote,
        rawValue,
        value: decodeXmlEntities(rawValue),
      });
    }

    const parentEntry = stack.length > 0 ? stack[stack.length - 1] : undefined;
    const ns = new Map<string, string>(parentEntry ? parentEntry.ns : baseNs);
    for (const a of rawAttrs) {
      if (a.rawName === 'xmlns') {
        ns.set('', a.value);
      } else if (a.rawName.startsWith('xmlns:')) {
        ns.set(a.rawName.slice(6), a.value);
      }
    }

    const attrs: XmlAttr[] = rawAttrs.map((a) => {
      const { prefix, localName } = splitQName(a.rawName);
      let nsUri = '';
      if (a.rawName === 'xmlns' || prefix === 'xmlns') {
        nsUri = XMLNS_NS;
      } else if (prefix) {
        const resolved = ns.get(prefix);
        if (!resolved) {
          throw new SafetyError(`${partName}: unbound XML namespace prefix '${prefix}'`);
        }
        nsUri = resolved;
      }
      return {
        rawName: a.rawName,
        prefix,
        localName,
        nsUri,
        quote: a.quote,
        rawValue: a.rawValue,
        value: a.value,
      };
    });

    const { prefix, localName } = splitQName(rawName);
    let nsUri = '';
    if (prefix) {
      const resolved = ns.get(prefix);
      if (!resolved) {
        throw new SafetyError(`${partName}: unbound XML namespace prefix '${prefix}'`);
      }
      nsUri = resolved;
    } else {
      nsUri = ns.get('') ?? '';
    }
    const el: XmlElement = {
      kind: 'element',
      rawName,
      prefix,
      localName,
      nsUri,
      attrs,
      children: [],
      selfClosing,
    };

    if (parentEntry) {
      parentEntry.el.children.push(el);
    } else {
      prologEnd = tagStart;
      root = el;
    }

    if (selfClosing) {
      if (stack.length === 0) {
        epilogStart = pos;
      }
    } else {
      if (stack.length + 1 > MAX_XML_DEPTH) {
        throw new SafetyError(`${partName}: XML nesting depth exceeds limit (${MAX_XML_DEPTH})`);
      }
      stack.push({ el, ns });
    }
  }

  if (stack.length > 0) {
    throw new SafetyError(`${partName}: unclosed XML element`);
  }
  if (root === null) {
    throw new SafetyError(`${partName}: XML part has no root element`);
  }

  return {
    prolog: text.slice(0, prologEnd),
    root,
    epilog: text.slice(epilogStart),
  };
}

function serializeNode(node: XmlNode): string {
  switch (node.kind) {
    case 'text':
    case 'comment':
    case 'pi':
    case 'cdata':
      return node.raw;
    case 'element': {
      let out = `<${node.rawName}`;
      for (const a of node.attrs) {
        out += ` ${a.rawName}=${a.quote}${a.rawValue}${a.quote}`;
      }
      if (node.children.length === 0 && node.selfClosing) {
        return `${out}/>`;
      }
      out += '>';
      for (const child of node.children) {
        out += serializeNode(child);
      }
      return `${out}</${node.rawName}>`;
    }
  }
}

function serializeXml(doc: XmlDocument): Buffer {
  return Buffer.from(doc.prolog + serializeNode(doc.root) + doc.epilog, 'utf8');
}

// ---- ZIP package helpers ----------------------------------------------------------------------

function isSafeMemberPath(name: string): boolean {
  if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  const parts = trimmed.split('/');
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function isMacroMember(name: string): boolean {
  return /vbaProject/i.test(name) || /(^|\/)vba[^/]*\.bin$/i.test(name);
}

function isSignatureMember(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.startsWith('_xmlsignatures/') || lower.endsWith('.sigs');
}

interface PackageMember {
  name: string;
  isDirectory: boolean;
  data: Buffer;
}

function buildZipFromBuffers(members: PackageMember[], maxEntries = MAX_PACKAGE_ENTRIES): Buffer {
  const effectiveMax = Math.min(maxEntries, 0xffff);
  if (members.length > effectiveMax) {
    throw new SafetyError(
      `Word package entry count (${members.length}) exceeds limit (${effectiveMax})`,
    );
  }
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;

  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    if (name.length > 0xffff) {
      throw new SafetyError(`Word package member name exceeds ZIP limit (${name.length} bytes)`);
    }
    const raw = m.isDirectory ? Buffer.alloc(0) : m.data;
    const method = m.isDirectory || raw.length === 0 ? 0 : 8;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME_00_00_00, 10);
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(DOS_TIME_00_00_00, 12);
    cen.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(raw.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    cens.push(cen, name);
    offset += local.length + name.length + body.length;
  }

  const cd = Buffer.concat(cens);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(members.length, 8);
  eocd.writeUInt16LE(members.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

function getAttr(el: XmlElement, localName: string): string | undefined {
  for (const attr of el.attrs) {
    if (attr.localName === localName && attr.nsUri === '') {
      return attr.value;
    }
  }
  return undefined;
}

function resolveOpcTarget(baseDir: string, rawTarget: string): string {
  const target = rawTarget.trim();
  if (!target || target.includes('\\') || target.includes('\0') || target.includes(':')) {
    throw new SafetyError(`Word package relationship has unsupported target '${rawTarget}'`);
  }
  const baseSegs = target.startsWith('/') || !baseDir ? [] : baseDir.split('/').filter(Boolean);
  const rawSegs = target.replace(/^\/+/, '').split('/');
  const out = [...baseSegs];
  for (const seg of rawSegs) {
    if (!seg || seg === '.') {
      throw new SafetyError(`Word package relationship has invalid target path '${rawTarget}'`);
    }
    if (seg === '..') {
      if (out.length === 0) {
        throw new SafetyError(`Word package relationship target escapes package: '${rawTarget}'`);
      }
      out.pop();
      continue;
    }
    out.push(seg);
  }
  if (out.length === 0) {
    throw new SafetyError(`Word package relationship has empty target '${rawTarget}'`);
  }
  return out.join('/');
}

function isXmlOrWordprocessingPart(name: string, contentType: string): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith('.xml') || lower.endsWith('.rels')) return true;
  const ct = contentType.toLowerCase();
  return (
    ct === 'application/xml' ||
    ct === 'text/xml' ||
    ct.endsWith('+xml') ||
    ct.includes('wordprocessingml') ||
    ct.includes('ms-word.')
  );
}

interface ValidatedPackage {
  members: PackageMember[];
  getContentType: (name: string) => string;
  relReferencedWordParts: Set<string>;
}

async function readValidatedPackage(
  data: Buffer,
  maxPartBytes: number,
  maxTotalBytes: number,
  maxEntries = MAX_PACKAGE_ENTRIES,
): Promise<ValidatedPackage> {
  if (data.length >= 8 && data.subarray(0, 8).equals(OLE2_MAGIC)) {
    throw new SafetyError('encrypted or protected Word documents are not supported');
  }
  if (data.length < 4 || !data.subarray(0, 4).equals(ZIP_LOCAL_MAGIC)) {
    throw new SafetyError('source is not a valid Word (.docx) package');
  }
  const reader = async (start: number, end: number) => data.subarray(start, end);
  let entries: ZipEntry[];
  try {
    entries = await listZipEntries(reader, data.length);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    throw new SafetyError(`source is not a valid Word (.docx) package: ${detail}`);
  }

  const effectiveMaxEntries = Math.min(maxEntries, 0xffff);
  if (entries.length > effectiveMaxEntries) {
    throw new SafetyError(
      `Word package entry count (${entries.length}) exceeds limit (${effectiveMaxEntries})`,
    );
  }

  const seen = new Set<string>();
  const seenLower = new Set<string>();
  for (const entry of entries) {
    if (!isSafeMemberPath(entry.name)) {
      throw new SafetyError(`Word package has an unsafe path '${entry.name}'`);
    }
    const lower = entry.name.toLowerCase();
    if (seen.has(entry.name) || seenLower.has(lower)) {
      throw new SafetyError(`Word package has duplicate entry '${entry.name}'`);
    }
    seen.add(entry.name);
    seenLower.add(lower);
    if (entry.encrypted) {
      throw new SafetyError('encrypted Word documents are not supported');
    }
    if (entry.name === 'EncryptedPackage' || entry.name === 'EncryptionInfo') {
      throw new SafetyError('encrypted Word documents are not supported');
    }
    if (isMacroMember(entry.name)) {
      throw new SafetyError('macro-enabled Word documents are not supported');
    }
    if (isSignatureMember(entry.name)) {
      throw new SafetyError('digitally signed Word documents are not supported');
    }
  }

  const ctEntry = entries.find((e) => !e.isDirectory && e.name === '[Content_Types].xml');
  const rootRelsEntry = entries.find(
    (e) => !e.isDirectory && e.name.toLowerCase() === '_rels/.rels',
  );
  if (!ctEntry || !seenLower.has('word/document.xml')) {
    throw new SafetyError('source is not a valid OOXML Word (.docx) package');
  }
  if (!rootRelsEntry) {
    throw new SafetyError('source is missing _rels/.rels package relationships');
  }

  // Parse [Content_Types].xml first so per-part XML size caps apply to renamed WordprocessingML parts.
  if (ctEntry.size > maxPartBytes) {
    throw new SafetyError(
      `Word package member '[Content_Types].xml' exceeds size limit (${ctEntry.size} > ${maxPartBytes})`,
    );
  }
  const ctBytes = await readZipMember(reader, data.length, ctEntry, maxPartBytes);
  const ctDoc = parseXml(ctBytes, '[Content_Types].xml');
  if (ctDoc.root.nsUri !== CT_NS || ctDoc.root.localName !== 'Types') {
    throw new SafetyError('[Content_Types].xml root is not Types');
  }
  const defaults = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const child of ctDoc.root.children) {
    if (child.kind !== 'element' || child.nsUri !== CT_NS) continue;
    const ct = (getAttr(child, 'ContentType') ?? '').trim();
    if (/macroEnabled|vbaProject/i.test(ct)) {
      throw new SafetyError('source must be a non-macro Word (.docx) document');
    }
    if (child.localName === 'Default') {
      const ext = (getAttr(child, 'Extension') ?? '').trim().toLowerCase();
      if (ext && ct) defaults.set(ext, ct);
    } else if (child.localName === 'Override') {
      const partName = (getAttr(child, 'PartName') ?? '').trim().replace(/^\/+/, '').toLowerCase();
      if (partName && ct) {
        if (ct.toLowerCase() === DOCX_MAIN_CT && partName !== 'word/document.xml') {
          throw new SafetyError(
            `source declares unexpected main document part '/${partName}'; only word/document.xml is supported`,
          );
        }
        if (ct.toLowerCase() === DOCX_SETTINGS_CT && partName !== 'word/settings.xml') {
          throw new SafetyError(
            `source declares unexpected settings part '/${partName}'; only word/settings.xml is supported`,
          );
        }
        overrides.set(partName, ct);
      }
    }
  }

  const getContentType = (name: string): string => {
    const lower = name.toLowerCase();
    const override = overrides.get(lower);
    if (override) return override;
    const base = lower.slice(lower.lastIndexOf('/') + 1);
    const dot = base.lastIndexOf('.');
    if (dot >= 0 && dot < base.length - 1) {
      return defaults.get(base.slice(dot + 1)) ?? '';
    }
    return '';
  };

  const members: PackageMember[] = [];
  let totalBytes = 0;
  for (const entry of entries) {
    if (entry.isDirectory) {
      members.push({ name: entry.name, isDirectory: true, data: Buffer.alloc(0) });
      continue;
    }
    const isXml = isXmlOrWordprocessingPart(entry.name, getContentType(entry.name));
    const cap = isXml ? maxPartBytes : maxTotalBytes;
    if (entry.size > cap) {
      throw new SafetyError(
        `Word package member '${entry.name}' exceeds size limit (${entry.size} > ${cap})`,
      );
    }
    if (totalBytes + entry.size > maxTotalBytes) {
      throw new SafetyError(
        `Word package uncompressed size exceeds limit (${maxTotalBytes} bytes)`,
      );
    }
    const bytes =
      entry.name === ctEntry.name ? ctBytes : await readZipMember(reader, data.length, entry, cap);
    totalBytes += bytes.length;
    if (totalBytes > maxTotalBytes) {
      throw new SafetyError(
        `Word package uncompressed size exceeds limit (${maxTotalBytes} bytes)`,
      );
    }
    members.push({ name: entry.name, isDirectory: false, data: bytes });
  }

  // Validate root officeDocument relationship points exclusively to word/document.xml.
  const rootRelsMember = members.find((m) => m.name.toLowerCase() === '_rels/.rels');
  if (!rootRelsMember) {
    throw new SafetyError('source is missing _rels/.rels package relationships');
  }
  const rootRelsDoc = parseXml(rootRelsMember.data, rootRelsMember.name);
  if (rootRelsDoc.root.nsUri !== PKG_RELS_NS || rootRelsDoc.root.localName !== 'Relationships') {
    throw new SafetyError('_rels/.rels root is not Relationships');
  }
  let officeDocCount = 0;
  for (const child of rootRelsDoc.root.children) {
    if (
      child.kind !== 'element' ||
      child.nsUri !== PKG_RELS_NS ||
      child.localName !== 'Relationship'
    ) {
      continue;
    }
    const relType = (getAttr(child, 'Type') ?? '').trim();
    if (relType !== OFFICE_DOC_REL_TYPE && relType !== STRICT_OFFICE_DOC_REL_TYPE) {
      continue;
    }
    officeDocCount += 1;
    const targetMode = (getAttr(child, 'TargetMode') ?? '').trim().toLowerCase();
    if (targetMode === 'external') {
      throw new SafetyError('external officeDocument relationship is not supported');
    }
    const target = resolveOpcTarget('', getAttr(child, 'Target') ?? '');
    if (target.toLowerCase() !== 'word/document.xml') {
      throw new SafetyError(
        `unsupported main document relationship target '${target}'; only word/document.xml is supported`,
      );
    }
  }
  if (officeDocCount !== 1) {
    throw new SafetyError('source must define exactly one officeDocument relationship');
  }

  const mainDocMember = members.find((m) => m.name.toLowerCase() === 'word/document.xml');
  if (!mainDocMember || getContentType(mainDocMember.name).toLowerCase() !== DOCX_MAIN_CT) {
    throw new SafetyError('source must be a non-macro Word (.docx) document');
  }

  // Validate document relationships and collect any referenced WordprocessingML parts.
  const relReferencedWordParts = new Set<string>();
  const docRelsMember = members.find(
    (m) => m.name.toLowerCase() === 'word/_rels/document.xml.rels',
  );
  if (docRelsMember) {
    const docRelsDoc = parseXml(docRelsMember.data, docRelsMember.name);
    if (docRelsDoc.root.nsUri !== PKG_RELS_NS || docRelsDoc.root.localName !== 'Relationships') {
      throw new SafetyError('word/_rels/document.xml.rels root is not Relationships');
    }
    for (const child of docRelsDoc.root.children) {
      if (
        child.kind !== 'element' ||
        child.nsUri !== PKG_RELS_NS ||
        child.localName !== 'Relationship'
      ) {
        continue;
      }
      const targetMode = (getAttr(child, 'TargetMode') ?? '').trim().toLowerCase();
      if (targetMode === 'external') continue;
      const relType = (getAttr(child, 'Type') ?? '').trim().toLowerCase();
      const rawTarget = getAttr(child, 'Target') ?? '';
      if (!rawTarget) continue;
      const isSettings = relType.endsWith('/relationships/settings');
      const isContentPart =
        relType.endsWith('/relationships/header') ||
        relType.endsWith('/relationships/footer') ||
        relType.endsWith('/relationships/footnotes') ||
        relType.endsWith('/relationships/endnotes');
      const isWordRel =
        relType.includes('wordprocessingml') ||
        WORD_REL_TYPE_SUFFIXES.some((suffix) => relType.endsWith(suffix));
      if (!isSettings && !isContentPart && !isWordRel) continue;
      const target = resolveOpcTarget('word', rawTarget);
      const targetLower = target.toLowerCase();
      if (isSettings && targetLower !== 'word/settings.xml') {
        throw new SafetyError(
          `unsupported settings relationship target '${target}'; only word/settings.xml is supported`,
        );
      }
      if (isContentPart && !SUPPORTED_CONTENT_PART_RE.test(target)) {
        throw new SafetyError(`unsupported Word content part relationship target '${target}'`);
      }
      relReferencedWordParts.add(targetLower);
    }
  }

  refuseUnscannedPreviewOrEmbeddedContent(members);

  return { members, getContentType, relReferencedWordParts };
}

function refuseUnscannedPreviewOrEmbeddedContent(members: PackageMember[]): void {
  for (const member of members) {
    const lower = member.name.toLowerCase();
    if (lower.startsWith('docprops/thumbnail')) {
      throw new SafetyError(
        'Word package contains a thumbnail preview that cannot be checked for tracked changes',
      );
    }
    if (lower.startsWith('word/embeddings/')) {
      throw new SafetyError(
        'Word package contains an embedded package that cannot be checked for tracked changes',
      );
    }
    if (lower.endsWith('.xml')) {
      const doc = parseXml(member.data, member.name);
      if (containsLocalName(doc.root, 'altChunk')) {
        throw new SafetyError(
          'Word package contains an altChunk part that cannot be checked for tracked changes',
        );
      }
    }
    if (!lower.endsWith('.rels')) continue;
    const rels = parseXml(member.data, member.name);
    for (const child of rels.root.children) {
      if (child.kind !== 'element' || child.localName !== 'Relationship') continue;
      const relType = (getAttr(child, 'Type') ?? '').trim().toLowerCase();
      if (relType.endsWith('/thumbnail') || relType.includes('/thumbnail')) {
        throw new SafetyError(
          'Word package contains a thumbnail preview that cannot be checked for tracked changes',
        );
      }
      if (
        relType.endsWith('/altchunk') ||
        relType.endsWith('/afchunk') ||
        relType.includes('altchunk')
      ) {
        throw new SafetyError(
          'Word package contains an altChunk part that cannot be checked for tracked changes',
        );
      }
      if (
        relType.endsWith('/package') ||
        relType.endsWith('/oleobject') ||
        relType.includes('/embeddings')
      ) {
        throw new SafetyError(
          'Word package contains an embedded package that cannot be checked for tracked changes',
        );
      }
    }
  }
}

// ---- XML inspection helpers -------------------------------------------------------------------

function isW(el: XmlElement, localName: string): boolean {
  return el.nsUri === W_NS && el.localName === localName;
}

function getWAttr(el: XmlElement, localName: string): string | undefined {
  for (const attr of el.attrs) {
    if (attr.localName === localName && (attr.nsUri === W_NS || attr.nsUri === '')) {
      return attr.value;
    }
  }
  return undefined;
}

function findFirstChildW(el: XmlElement, localName: string): XmlElement | undefined {
  for (const child of el.children) {
    if (child.kind === 'element' && isW(child, localName)) return child;
  }
  return undefined;
}

function isRelNamespaceAttr(attr: XmlAttr): boolean {
  return attr.nsUri === R_NS || attr.nsUri === STRICT_R_NS;
}

function isPartReferencingElement(el: XmlElement): boolean {
  if (el.nsUri === W_NS && FORBIDDEN_INSIDE_DEL.has(el.localName)) {
    return (
      el.localName !== 'fldChar' &&
      el.localName !== 'delInstrText' &&
      el.localName !== 'p' &&
      el.localName !== 'tbl' &&
      el.localName !== 'tr' &&
      el.localName !== 'tc'
    );
  }
  if (el.nsUri === VML_NS && el.localName === 'imagedata') return true;
  if (el.nsUri === OFFICE_NS && el.localName === 'OLEObject') return true;
  if (el.nsUri === DRAWINGML_NS && (el.localName === 'blip' || el.localName === 'graphic')) {
    return true;
  }
  if (el.nsUri === CHART_NS && el.localName === 'chart') return true;
  return false;
}

function assertNoPartReferences(el: XmlElement, partName: string, context: string): void {
  if (isPartReferencingElement(el)) {
    throw new SafetyError(
      `${partName}: ${context} removes referenced content (${el.rawName}); document was not modified`,
    );
  }
  if (el.attrs.some(isRelNamespaceAttr)) {
    throw new SafetyError(
      `${partName}: ${context} removes relationship-backed content (${el.rawName}); document was not modified`,
    );
  }
  for (const child of el.children) {
    if (child.kind === 'element') {
      assertNoPartReferences(child, partName, context);
    }
  }
}

function hoistNamespaceDecls(fromEl: XmlElement, targets: XmlNode[]): void {
  const nsDecls = fromEl.attrs.filter(
    (a) => a.rawName === 'xmlns' || a.rawName.startsWith('xmlns:'),
  );
  if (nsDecls.length === 0) return;
  for (const node of targets) {
    if (node.kind !== 'element') continue;
    const existing = new Set(node.attrs.map((a) => a.rawName));
    const toAdd = nsDecls.filter((decl) => !existing.has(decl.rawName));
    if (toAdd.length > 0) {
      node.attrs = [...toAdd, ...node.attrs];
    }
  }
}

function hasRevisionElement(el: XmlElement): boolean {
  if (el.nsUri === W_NS && ALL_REVISION_TAGS.has(el.localName)) return true;
  if (el.nsUri === W14_NS && UNSUPPORTED_W14_REVISION_TAGS.has(el.localName)) return true;
  for (const child of el.children) {
    if (child.kind === 'element' && hasRevisionElement(child)) return true;
  }
  return false;
}

function collectRemainingRevisions(el: XmlElement, out: string[]): void {
  if (el.nsUri === W_NS && ALL_REVISION_TAGS.has(el.localName)) {
    out.push(`w:${el.localName}`);
  } else if (el.nsUri === W14_NS && UNSUPPORTED_W14_REVISION_TAGS.has(el.localName)) {
    out.push(`w14:${el.localName}`);
  }
  for (const child of el.children) {
    if (child.kind === 'element') collectRemainingRevisions(child, out);
  }
}

function isProtectedDocumentProtection(el: XmlElement): boolean {
  const enforcement = (getWAttr(el, 'enforcement') ?? '').trim().toLowerCase();
  if (TRUE_VALS.has(enforcement)) return true;
  for (const attr of el.attrs) {
    if ((attr.nsUri === W_NS || attr.nsUri === '') && PROTECTION_ATTRS.has(attr.localName)) {
      return true;
    }
  }
  const edit = getWAttr(el, 'edit');
  if (edit !== undefined && !FALSE_VALS.has(enforcement)) {
    return true;
  }
  return false;
}

function processSettingsXml(bytes: Buffer): {
  bytes: Buffer;
  modified: boolean;
  trackingDisabled: boolean;
} {
  const doc = parseXml(bytes, 'word/settings.xml');
  if (!isW(doc.root, 'settings')) {
    throw new SafetyError('word/settings.xml root is not w:settings');
  }

  for (const child of doc.root.children) {
    if (child.kind !== 'element') continue;
    if (isW(child, 'writeProtection')) {
      throw new SafetyError('write-protected Word documents are not supported');
    }
    if (isW(child, 'documentProtection') && isProtectedDocumentProtection(child)) {
      throw new SafetyError('protected Word documents are not supported');
    }
    if (child.nsUri === W14_NS && child.localName === 'conflictMode') {
      const valAttr = child.attrs.find(
        (a) => a.localName === 'val' && (a.nsUri === W14_NS || a.nsUri === W_NS || a.nsUri === ''),
      );
      const val = (valAttr?.value ?? '').trim().toLowerCase();
      if (!FALSE_VALS.has(val)) {
        throw new SafetyError(
          'word/settings.xml: Word 2010 conflictMode is not supported; document was not modified',
        );
      }
    }
  }

  let removed = 0;
  doc.root.children = doc.root.children.filter((child) => {
    if (child.kind === 'element' && isW(child, 'trackRevisions')) {
      removed += 1;
      return false;
    }
    return true;
  });

  if (removed === 0) {
    return { bytes, modified: false, trackingDisabled: false };
  }
  return {
    bytes: serializeXml(doc),
    modified: true,
    trackingDisabled: true,
  };
}

// ---- Revision validation ----------------------------------------------------------------------

function validateSupportedRevisions(
  el: XmlElement,
  partName: string,
  parent: XmlElement | null,
  inDel: boolean,
  inAlternateContent: boolean,
  inTrPr: boolean,
  inMath: boolean,
): void {
  const isMCAlternate = el.nsUri === MC_NS && el.localName === 'AlternateContent';
  const nextAlt = inAlternateContent || isMCAlternate;
  const nextTrPr = inTrPr || isW(el, 'trPr');
  const nextMath = inMath || el.nsUri === M_NS || el.nsUri === STRICT_M_NS;

  if (el.nsUri === W14_NS && UNSUPPORTED_W14_REVISION_TAGS.has(el.localName)) {
    throw new SafetyError(
      `${partName}: unsupported Word 2010 conflict revision element w14:${el.localName}; document was not modified`,
    );
  }

  if ((inDel || isW(el, 'del')) && el.attrs.some(isRelNamespaceAttr)) {
    throw new SafetyError(
      `${partName}: deletion removes relationship-backed content (${el.rawName}); document was not modified`,
    );
  }
  if (inDel && isPartReferencingElement(el)) {
    throw new SafetyError(
      `${partName}: deletion removes referenced content (${el.rawName}); document was not modified`,
    );
  }
  if (isW(el, 'ins') && el.attrs.some(isRelNamespaceAttr)) {
    throw new SafetyError(
      `${partName}: w:ins carries relationship attribute and is not supported; document was not modified`,
    );
  }

  if (el.nsUri === W_NS) {
    if (UNSUPPORTED_REVISION_TAGS.has(el.localName)) {
      throw new SafetyError(
        `${partName}: unsupported Word revision element w:${el.localName}; document was not modified`,
      );
    }
    if (inDel && FORBIDDEN_INSIDE_DEL.has(el.localName)) {
      throw new SafetyError(
        `${partName}: unsupported element w:${el.localName} inside w:del; document was not modified`,
      );
    }
    if (el.localName === 'delText' && !inDel) {
      throw new SafetyError(
        `${partName}: stray w:delText outside w:del; document was not modified`,
      );
    }
    if (el.localName === 'ins' || el.localName === 'del') {
      if (nextMath) {
        throw new SafetyError(
          `${partName}: tracked revision w:${el.localName} inside Office Math is not supported`,
        );
      }
      if (nextAlt) {
        throw new SafetyError(
          `${partName}: tracked revision w:${el.localName} inside mc:AlternateContent is not supported`,
        );
      }
      if (nextTrPr) {
        throw new SafetyError(
          `${partName}: table row revision w:${el.localName} inside w:trPr is not supported`,
        );
      }
    }
  }

  if (isW(el, 'p')) {
    const pPr = findFirstChildW(el, 'pPr');
    const rPr = pPr ? findFirstChildW(pPr, 'rPr') : undefined;
    const hasDeletedMark =
      rPr?.children.some((c) => c.kind === 'element' && isW(c, 'del')) ?? false;
    if (hasDeletedMark) {
      if (el.attrs.some(isRelNamespaceAttr)) {
        throw new SafetyError(
          `${partName}: deleted paragraph carries relationship attribute; document was not modified`,
        );
      }
      if (pPr) {
        assertNoPartReferences(pPr, partName, 'deleted paragraph properties');
      }
    }
  }

  const nextDel = inDel || isW(el, 'del');
  for (const child of el.children) {
    if (child.kind !== 'element') continue;
    if (isW(el, 'rPr') && (isW(child, 'ins') || isW(child, 'del'))) {
      if (!(parent && isW(parent, 'pPr'))) {
        throw new SafetyError(
          `${partName}: run property revision w:${child.localName} inside w:rPr is not supported`,
        );
      }
      if (
        child.children.some((c) => c.kind === 'element') ||
        child.attrs.some(isRelNamespaceAttr)
      ) {
        throw new SafetyError(
          `${partName}: unsupported content inside paragraph-mark revision w:${child.localName}; document was not modified`,
        );
      }
    }
    validateSupportedRevisions(child, partName, el, nextDel, nextAlt, nextTrPr, nextMath);
  }
}

// ---- Expected text extraction & revision acceptance -------------------------------------------

function collectInlineTextAndContent(
  node: XmlNode,
  nestedTextboxes: XmlElement[],
): { text: string; hasElement: boolean } {
  if (node.kind !== 'element') return { text: '', hasElement: false };
  if (node.nsUri === MC_NS && node.localName === 'Fallback') {
    return { text: '', hasElement: false };
  }
  if (isW(node, 'del')) {
    return { text: '', hasElement: false };
  }
  if (isW(node, 't')) {
    let text = '';
    for (const c of node.children) {
      if (c.kind === 'text') text += decodeXmlEntities(c.raw);
    }
    return { text, hasElement: true };
  }
  if (isW(node, 'tab')) {
    return { text: '\t', hasElement: true };
  }
  if (isW(node, 'br') || isW(node, 'cr')) {
    return { text: '\n', hasElement: true };
  }
  if (isW(node, 'txbxContent')) {
    nestedTextboxes.push(node);
    return { text: '', hasElement: true };
  }
  if (isW(node, 'p') || isW(node, 'tbl')) {
    return { text: '', hasElement: true };
  }
  if (isW(node, 'ins')) {
    let text = '';
    let hasElement = false;
    for (const c of node.children) {
      const sub = collectInlineTextAndContent(c, nestedTextboxes);
      text += sub.text;
      if (sub.hasElement) hasElement = true;
    }
    return { text, hasElement };
  }
  let text = '';
  for (const c of node.children) {
    text += collectInlineTextAndContent(c, nestedTextboxes).text;
  }
  return { text, hasElement: true };
}

function paragraphAcceptedSnapshot(p: XmlElement): {
  text: string;
  isDeletedMark: boolean;
  hasRemainingInline: boolean;
  nestedTextboxes: XmlElement[];
} {
  let isDeletedMark = false;
  let hasRemainingInline = false;
  let text = '';
  const nestedTextboxes: XmlElement[] = [];

  for (const child of p.children) {
    if (child.kind !== 'element') continue;
    if (isW(child, 'pPr')) {
      const rPr = findFirstChildW(child, 'rPr');
      if (rPr) {
        for (const rChild of rPr.children) {
          if (rChild.kind === 'element' && isW(rChild, 'del')) {
            isDeletedMark = true;
          }
        }
      }
      continue;
    }
    const sub = collectInlineTextAndContent(child, nestedTextboxes);
    text += sub.text;
    if (sub.hasElement) hasRemainingInline = true;
  }

  return { text, isDeletedMark, hasRemainingInline, nestedTextboxes };
}

function collectExpectedParagraphsInContainer(
  container: XmlElement,
  isBody: boolean,
  requireNonEmpty: boolean,
  out: string[],
): void {
  let pendingText = '';
  let hasPending = false;
  let emittedParagraphs = 0;

  const flushPendingAsStandalone = () => {
    if (hasPending) {
      out.push(pendingText);
      emittedParagraphs += 1;
      pendingText = '';
      hasPending = false;
    }
  };

  for (const child of container.children) {
    if (child.kind !== 'element') continue;

    if (isW(child, 'sectPr') && isBody) {
      flushPendingAsStandalone();
      continue;
    }

    if (isW(child, 'p')) {
      const snap = paragraphAcceptedSnapshot(child);
      for (const txbx of snap.nestedTextboxes) {
        collectExpectedParagraphsInContainer(txbx, false, false, out);
      }
      if (snap.isDeletedMark) {
        if (snap.hasRemainingInline) {
          pendingText += snap.text;
          hasPending = true;
        }
        continue;
      }
      out.push(hasPending ? pendingText + snap.text : snap.text);
      emittedParagraphs += 1;
      pendingText = '';
      hasPending = false;
      continue;
    }

    // Non-paragraph block element.
    if (hasPending) {
      // Wait: validation during acceptPartRevisions will reject merging pending inline into a non-w:p.
      flushPendingAsStandalone();
    }
    if (isW(child, 'tbl')) {
      for (const row of child.children) {
        if (row.kind !== 'element' || !isW(row, 'tr')) continue;
        for (const cell of row.children) {
          if (cell.kind !== 'element' || !isW(cell, 'tc')) continue;
          collectExpectedParagraphsInContainer(cell, false, true, out);
        }
      }
      continue;
    }
    if (isW(child, 'sdt')) {
      const sdtContent = findFirstChildW(child, 'sdtContent');
      if (sdtContent) {
        collectExpectedParagraphsInContainer(sdtContent, false, false, out);
      }
      continue;
    }
    if (isW(child, 'sdtContent') || isW(child, 'txbxContent')) {
      collectExpectedParagraphsInContainer(child, false, false, out);
    }
  }

  if (hasPending) {
    out.push(pendingText);
    emittedParagraphs += 1;
  } else if (emittedParagraphs === 0 && requireNonEmpty) {
    // Only keep an empty paragraph when a deleted paragraph was actually present in source.
    const hadAnyParagraph = container.children.some((c) => c.kind === 'element' && isW(c, 'p'));
    if (hadAnyParagraph) {
      out.push('');
    }
  }
}

function collectCleanParagraphsInContainer(container: XmlElement, out: string[]): void {
  for (const child of container.children) {
    if (child.kind !== 'element') continue;
    if (isW(child, 'p')) {
      const snap = paragraphAcceptedSnapshot(child);
      for (const txbx of snap.nestedTextboxes) {
        collectCleanParagraphsInContainer(txbx, out);
      }
      out.push(snap.text);
      continue;
    }
    if (isW(child, 'tbl')) {
      for (const row of child.children) {
        if (row.kind !== 'element' || !isW(row, 'tr')) continue;
        for (const cell of row.children) {
          if (cell.kind !== 'element' || !isW(cell, 'tc')) continue;
          collectCleanParagraphsInContainer(cell, out);
        }
      }
      continue;
    }
    if (isW(child, 'sdt')) {
      const sdtContent = findFirstChildW(child, 'sdtContent');
      if (sdtContent) collectCleanParagraphsInContainer(sdtContent, out);
      continue;
    }
    if (isW(child, 'sdtContent') || isW(child, 'txbxContent')) {
      collectCleanParagraphsInContainer(child, out);
    }
  }
}

interface AcceptCounters {
  insertionsAccepted: number;
  deletionsAccepted: number;
  deletedParagraphsAccepted: number;
}

function acceptInlineChildren(
  children: XmlNode[],
  partName: string,
  counters: AcceptCounters,
): XmlNode[] {
  const out: XmlNode[] = [];
  for (const child of children) {
    if (child.kind !== 'element') {
      out.push(child);
      continue;
    }
    if (isW(child, 'del')) {
      counters.deletionsAccepted += 1;
      continue;
    }
    if (isW(child, 'ins')) {
      counters.insertionsAccepted += 1;
      hoistNamespaceDecls(child, child.children);
      const unwrapped = acceptInlineChildren(child.children, partName, counters);
      out.push(...unwrapped);
      continue;
    }
    if (isW(child, 'txbxContent')) {
      acceptBlockContainer(child, false, false, partName, counters);
      out.push(child);
      continue;
    }
    const isRelHyperlink = isW(child, 'hyperlink') && child.attrs.some(isRelNamespaceAttr);
    const hadElement = isRelHyperlink && child.children.some((n) => n.kind === 'element');
    child.children = acceptInlineChildren(child.children, partName, counters);
    if (isRelHyperlink && hadElement && !child.children.some((n) => n.kind === 'element')) {
      throw new SafetyError(
        `${partName}: deletion removes all content from relationship-backed w:hyperlink; document was not modified`,
      );
    }
    out.push(child);
  }
  return out;
}

function processParagraph(
  p: XmlElement,
  partName: string,
  counters: AcceptCounters,
): { isDeletedPara: boolean; pPr: XmlElement | null; inlineNodes: XmlNode[] } {
  let isDeletedPara = false;
  let pPr: XmlElement | null = null;
  let hasSectPr = false;
  const rawInline: XmlNode[] = [];

  for (const child of p.children) {
    if (child.kind === 'element' && isW(child, 'pPr')) {
      pPr = child;
      const nextPprChildren: XmlNode[] = [];
      for (const pChild of child.children) {
        if (pChild.kind === 'element' && isW(pChild, 'sectPr')) {
          hasSectPr = true;
        }
        if (pChild.kind === 'element' && isW(pChild, 'rPr')) {
          pChild.children = pChild.children.filter((rChild) => {
            if (rChild.kind === 'element' && isW(rChild, 'del')) {
              isDeletedPara = true;
              counters.deletedParagraphsAccepted += 1;
              counters.deletionsAccepted += 1;
              return false;
            }
            if (rChild.kind === 'element' && isW(rChild, 'ins')) {
              counters.insertionsAccepted += 1;
              return false;
            }
            return true;
          });
          const hasAnyElement = pChild.children.some((c) => c.kind === 'element');
          if (!hasAnyElement) {
            continue;
          }
        }
        nextPprChildren.push(pChild);
      }
      child.children = nextPprChildren;
      continue;
    }
    rawInline.push(child);
  }

  if (isDeletedPara && hasSectPr) {
    throw new SafetyError(
      `${partName}: deleted section break inside w:pPr/w:sectPr is not supported`,
    );
  }

  const inlineNodes = acceptInlineChildren(rawInline, partName, counters);
  return { isDeletedPara, pPr, inlineNodes };
}

function prependInlineAfterPPr(p: XmlElement, prepend: XmlNode[]): void {
  let insertIdx = 0;
  for (let i = 0; i < p.children.length; i += 1) {
    const child = p.children[i];
    if (child && child.kind === 'element' && isW(child, 'pPr')) {
      insertIdx = i + 1;
      break;
    }
  }
  p.children.splice(insertIdx, 0, ...prepend);
}

function makeEmptyParagraph(p: XmlElement, pPr: XmlElement | null): XmlElement {
  return {
    kind: 'element',
    rawName: p.rawName,
    prefix: p.prefix,
    localName: p.localName,
    nsUri: p.nsUri,
    attrs: p.attrs,
    children: pPr?.children.some((c) => c.kind === 'element') ? [pPr] : [],
    selfClosing: !pPr?.children.some((c) => c.kind === 'element'),
  };
}

function acceptBlockContainer(
  container: XmlElement,
  isBody: boolean,
  requireNonEmpty: boolean,
  partName: string,
  counters: AcceptCounters,
): void {
  const nextChildren: XmlNode[] = [];
  let pendingInline: XmlNode[] = [];
  let pendingHasElement = false;
  let lastDeletedPara: { el: XmlElement; pPr: XmlElement | null } | null = null;
  let emittedParagraphs = 0;

  const flushEnd = () => {
    if (pendingHasElement && lastDeletedPara) {
      const kept = lastDeletedPara.el;
      kept.children = lastDeletedPara.pPr
        ? [lastDeletedPara.pPr, ...pendingInline]
        : [...pendingInline];
      kept.selfClosing = kept.children.length === 0;
      nextChildren.push(kept);
      emittedParagraphs += 1;
    } else if (emittedParagraphs === 0 && lastDeletedPara && requireNonEmpty) {
      nextChildren.push(makeEmptyParagraph(lastDeletedPara.el, lastDeletedPara.pPr));
      emittedParagraphs += 1;
    }
    pendingInline = [];
    pendingHasElement = false;
    lastDeletedPara = null;
  };

  for (const child of container.children) {
    if (child.kind !== 'element') {
      if (!pendingHasElement) {
        nextChildren.push(child);
      }
      continue;
    }

    if (isBody && isW(child, 'sectPr')) {
      flushEnd();
      nextChildren.push(child);
      continue;
    }

    if (isW(child, 'p')) {
      const processed = processParagraph(child, partName, counters);
      if (processed.isDeletedPara) {
        const inlineHasElement = processed.inlineNodes.some((n) => n.kind === 'element');
        if (inlineHasElement) {
          hoistNamespaceDecls(child, processed.inlineNodes);
          pendingInline.push(...processed.inlineNodes);
          pendingHasElement = true;
        }
        lastDeletedPara = { el: child, pPr: processed.pPr };
        continue;
      }
      child.children = processed.pPr
        ? [processed.pPr, ...processed.inlineNodes]
        : processed.inlineNodes;
      child.selfClosing = child.children.length === 0;
      if (pendingHasElement) {
        prependInlineAfterPPr(child, pendingInline);
        pendingInline = [];
        pendingHasElement = false;
        lastDeletedPara = null;
      } else {
        lastDeletedPara = null;
      }
      nextChildren.push(child);
      emittedParagraphs += 1;
      continue;
    }

    if (pendingHasElement) {
      throw new SafetyError(
        `${partName}: cannot merge deleted paragraph mark with following w:${child.localName}`,
      );
    }
    lastDeletedPara = null;

    if (isW(child, 'tbl')) {
      for (const row of child.children) {
        if (row.kind !== 'element' || !isW(row, 'tr')) continue;
        for (const cell of row.children) {
          if (cell.kind !== 'element' || !isW(cell, 'tc')) continue;
          acceptBlockContainer(cell, false, true, partName, counters);
        }
      }
      nextChildren.push(child);
      continue;
    }

    if (isW(child, 'sdt')) {
      const sdtContent = findFirstChildW(child, 'sdtContent');
      if (sdtContent) {
        acceptBlockContainer(sdtContent, false, false, partName, counters);
      }
      nextChildren.push(child);
      continue;
    }

    if (isW(child, 'sdtContent') || isW(child, 'txbxContent')) {
      acceptBlockContainer(child, false, false, partName, counters);
      nextChildren.push(child);
      continue;
    }

    nextChildren.push(child);
  }

  flushEnd();
  container.children = nextChildren;
}

interface ContentPartContainer {
  container: XmlElement;
  isBody: boolean;
  requireNonEmpty: boolean;
}

function getContentPartContainers(doc: XmlDocument, partName: string): ContentPartContainer[] {
  const lower = partName.toLowerCase();
  if (lower === 'word/document.xml') {
    if (!isW(doc.root, 'document')) {
      throw new SafetyError('word/document.xml root is not w:document');
    }
    const body = findFirstChildW(doc.root, 'body');
    if (!body) throw new SafetyError('word/document.xml has no w:body');
    return [{ container: body, isBody: true, requireNonEmpty: true }];
  }
  if (/^word\/header\d*\.xml$/.test(lower)) {
    if (!isW(doc.root, 'hdr')) {
      throw new SafetyError(`${partName} root is not w:hdr`);
    }
    return [{ container: doc.root, isBody: false, requireNonEmpty: true }];
  }
  if (/^word\/footer\d*\.xml$/.test(lower)) {
    if (!isW(doc.root, 'ftr')) {
      throw new SafetyError(`${partName} root is not w:ftr`);
    }
    return [{ container: doc.root, isBody: false, requireNonEmpty: true }];
  }
  if (lower === 'word/footnotes.xml' || lower === 'word/endnotes.xml') {
    const rootName = lower === 'word/footnotes.xml' ? 'footnotes' : 'endnotes';
    const itemName = lower === 'word/footnotes.xml' ? 'footnote' : 'endnote';
    if (!isW(doc.root, rootName)) {
      throw new SafetyError(`${partName} root is not w:${rootName}`);
    }
    const containers: ContentPartContainer[] = [];
    for (const child of doc.root.children) {
      if (child.kind !== 'element') continue;
      if (isW(child, itemName)) {
        containers.push({ container: child, isBody: false, requireNonEmpty: true });
      } else if (hasRevisionElement(child)) {
        throw new SafetyError(
          `${partName}: unsupported revisions inside ${child.rawName}; document was not modified`,
        );
      }
    }
    return containers;
  }
  throw new SafetyError(`${partName}: unsupported Word content part`);
}

// ---- Public API -------------------------------------------------------------------------------

export async function extractWordBodyParagraphs(bytes: Buffer): Promise<string[]> {
  const { members } = await readValidatedPackage(
    bytes,
    MAX_XML_PART_BYTES,
    MAX_TOTAL_UNCOMPRESSED_BYTES,
  );
  const docMember = members.find((m) => m.name.toLowerCase() === 'word/document.xml');
  if (!docMember) throw new SafetyError('source is missing word/document.xml');
  const doc = parseXml(docMember.data, docMember.name);
  if (!isW(doc.root, 'document')) {
    throw new SafetyError('word/document.xml root is not w:document');
  }
  const body = findFirstChildW(doc.root, 'body');
  if (!body) throw new SafetyError('word/document.xml has no w:body');
  const out: string[] = [];
  collectCleanParagraphsInContainer(body, out);
  return out;
}

export function deriveCleanDocxName(sourceName: string, requestedName?: string | null): string {
  const src = String(sourceName ?? '').trim();
  if (!src || !/\.docx$/i.test(src)) {
    throw new SafetyError('source file must be a Word (.docx) document');
  }
  const stem = src.slice(0, -5);
  if (!stem) {
    throw new SafetyError('source file name has no stem before .docx');
  }

  const candidate =
    typeof requestedName === 'string' && requestedName.trim().length > 0
      ? requestedName.trim()
      : `${stem} - clean.docx`;

  if (candidate.length > 255) {
    throw new SafetyError('output file name exceeds 255 characters');
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character rejection is intentional
  if (/[/\\\x00-\x1f]/.test(candidate) || candidate.includes('..')) {
    throw new SafetyError('output file name must be a single path segment without / \\ ..');
  }
  if (!/\.docx$/i.test(candidate)) {
    throw new SafetyError('output file name must end with .docx');
  }
  if (candidate.toLowerCase() === src.toLowerCase()) {
    throw new SafetyError(
      'output file name must differ from the source file name so the source is never overwritten',
    );
  }
  return candidate;
}

export function resolveBesideParentId(meta: GraphDriveItem): string | undefined {
  const parentId = meta.parentReference?.id;
  if (typeof parentId === 'string' && parentId.trim().length > 0) {
    return parentId.trim();
  }
  const parentPath = meta.parentReference?.path;
  if (typeof parentPath === 'string') {
    const colon = parentPath.indexOf(':');
    const rel = colon >= 0 ? parentPath.slice(colon + 1).trim() : '';
    if (rel && rel !== '/') {
      throw new SafetyError(
        'source item parent folder id is missing; refusing to write clean copy to drive root',
      );
    }
  }
  return undefined;
}

export async function acceptWordTrackedChanges(
  input: Buffer,
  options: WordAcceptOptions = {},
): Promise<WordAcceptResult> {
  const maxPartBytes = options.maxPartBytes ?? MAX_XML_PART_BYTES;
  const maxTotalBytes = options.maxTotalUncompressedBytes ?? MAX_TOTAL_UNCOMPRESSED_BYTES;
  const maxOutputBytes = options.maxOutputBytes ?? maxTotalBytes;
  const maxEntries = options.maxEntries ?? MAX_PACKAGE_ENTRIES;

  const { members, getContentType, relReferencedWordParts } = await readValidatedPackage(
    input,
    maxPartBytes,
    maxTotalBytes,
    maxEntries,
  );

  const counters: AcceptCounters = {
    insertionsAccepted: 0,
    deletionsAccepted: 0,
    deletedParagraphsAccepted: 0,
  };
  let trackingDisabled = false;
  const partsModified: string[] = [];
  const partsPreserved: string[] = [];
  const expectedParagraphsByPart = new Map<string, string[]>();
  const outputMembers: PackageMember[] = [];

  for (const member of members) {
    const memberLower = member.name.toLowerCase();
    const isXml =
      !member.isDirectory &&
      (isXmlOrWordprocessingPart(member.name, getContentType(member.name)) ||
        relReferencedWordParts.has(memberLower));

    if (!isXml) {
      outputMembers.push(member);
      if (!member.isDirectory) partsPreserved.push(member.name);
      continue;
    }

    if (memberLower === 'word/settings.xml') {
      const processed = processSettingsXml(member.data);
      trackingDisabled = processed.trackingDisabled;
      outputMembers.push({ name: member.name, isDirectory: false, data: processed.bytes });
      if (processed.modified) partsModified.push(member.name);
      else partsPreserved.push(member.name);
      continue;
    }

    if (SUPPORTED_CONTENT_PART_RE.test(member.name)) {
      const doc = parseXml(member.data, member.name);
      const isMainDoc = memberLower === 'word/document.xml';
      const hasRevs = hasRevisionElement(doc.root);

      if (!isMainDoc && !hasRevs) {
        outputMembers.push(member);
        partsPreserved.push(member.name);
        continue;
      }

      const containers = getContentPartContainers(doc, member.name);
      if (hasRevs) {
        validateSupportedRevisions(doc.root, member.name, null, false, false, false, false);
      }

      const expected: string[] = [];
      for (const c of containers) {
        collectExpectedParagraphsInContainer(c.container, c.isBody, c.requireNonEmpty, expected);
      }
      expectedParagraphsByPart.set(memberLower, expected);

      if (!hasRevs) {
        outputMembers.push(member);
        partsPreserved.push(member.name);
        continue;
      }

      for (const c of containers) {
        acceptBlockContainer(c.container, c.isBody, c.requireNonEmpty, member.name, counters);
      }
      const serialized = serializeXml(doc);
      if (serialized.length > maxPartBytes) {
        throw new SafetyError(`${member.name} exceeds max XML part size after acceptance`);
      }
      outputMembers.push({ name: member.name, isDirectory: false, data: serialized });
      partsModified.push(member.name);
      continue;
    }

    // Any other XML, .rels, or WordprocessingML-typed part anywhere in the package: refuse revisions or misplaced settings.
    const doc = parseXml(member.data, member.name);
    if (isW(doc.root, 'settings')) {
      throw new SafetyError(
        `${member.name}: unexpected Word settings part outside word/settings.xml`,
      );
    }
    if (hasRevisionElement(doc.root)) {
      const found: string[] = [];
      collectRemainingRevisions(doc.root, found);
      throw new SafetyError(
        `${member.name}: unsupported revisions present (${[...new Set(found)].join(', ')})`,
      );
    }
    outputMembers.push(member);
    partsPreserved.push(member.name);
  }

  const outputBuffer = buildZipFromBuffers(outputMembers, maxEntries);
  if (outputBuffer.length > maxOutputBytes) {
    throw new SafetyError(
      `accepted Word document (${outputBuffer.length} bytes) exceeds size cap (${maxOutputBytes})`,
    );
  }

  // Post-serialization self-verification across every XML / WordprocessingML part (fail closed).
  const verified = await readValidatedPackage(
    outputBuffer,
    maxPartBytes,
    maxTotalBytes,
    maxEntries,
  );
  const verifiedParts = new Set<string>();
  for (const member of verified.members) {
    const memberLower = member.name.toLowerCase();
    const isXml =
      !member.isDirectory &&
      (isXmlOrWordprocessingPart(member.name, verified.getContentType(member.name)) ||
        verified.relReferencedWordParts.has(memberLower));
    if (!isXml) continue;

    const doc = parseXml(member.data, member.name);
    const remaining: string[] = [];
    collectRemainingRevisions(doc.root, remaining);
    if (remaining.length > 0) {
      throw new SafetyError(
        `verification failed: remaining revision element(s) in ${member.name}: ${[...new Set(remaining)].join(', ')}`,
      );
    }
    if (memberLower === 'word/settings.xml') {
      const hasTrack = doc.root.children.some(
        (c) => c.kind === 'element' && isW(c, 'trackRevisions'),
      );
      if (hasTrack) {
        throw new SafetyError('verification failed: w:trackRevisions remained in settings.xml');
      }
    }
    const expected = expectedParagraphsByPart.get(memberLower);
    if (expected !== undefined) {
      const containers = getContentPartContainers(doc, member.name);
      const actual: string[] = [];
      for (const c of containers) {
        collectCleanParagraphsInContainer(c.container, actual);
      }
      if (actual.length !== expected.length || actual.some((t, i) => t !== expected[i])) {
        throw new SafetyError(
          `verification failed: accepted clean text in ${member.name} does not match expected redline text`,
        );
      }
      verifiedParts.add(memberLower);
    }
  }

  if (verifiedParts.size !== expectedParagraphsByPart.size) {
    throw new SafetyError(
      'verification failed: one or more expected content parts are missing from accepted output',
    );
  }

  return {
    buffer: outputBuffer,
    summary: {
      insertionsAccepted: counters.insertionsAccepted,
      deletionsAccepted: counters.deletionsAccepted,
      deletedParagraphsAccepted: counters.deletedParagraphsAccepted,
      trackingDisabled,
      partsModified,
      partsPreserved,
      remainingRevisions: 0,
      textVerified: true,
    },
  };
}

function containsLocalName(node: XmlNode, localName: string): boolean {
  if (node.kind !== 'element') return false;
  if (node.localName === localName) return true;
  return node.children.some((child) => containsLocalName(child, localName));
}
