/**
 * Document text extraction for sharepoint_get_doc (EC report 2026-09-30: the assistant could list a
 * Word file and its metadata but sharepoint_download_file hands Office files back as base64, which no
 * spoke tool can decode; exec is denied on spokes). Word goes through mammoth, PDF through pdf-parse
 * (both already vetted in services/rag-indexer), PowerPoint and Excel through the package's own ZIP
 * reader plus a small OOXML text walk. Everything runs in-process on the downloaded bytes; nothing
 * is written to disk and no third-party service sees the document.
 */
import { listZipEntries, type RangeReader, readZipMember, type ZipEntry } from './archive.js';
import { isUtf8Ish } from './upload.js';

export type DocKind = 'docx' | 'pptx' | 'xlsx' | 'pdf' | 'text';

export interface DocText {
  kind: DocKind;
  text: string;
  /** Best-effort notes (empty sections, skipped members); never secrets. */
  warnings: string[];
}

export class UnsupportedDocumentError extends Error {
  /** "pdf_no_text": a PDF without a text layer (scanned or image-only); the caller may fall back to page images. */
  reason: string | undefined;
  constructor(detail: string, reason?: string) {
    super(
      `not a readable document: ${detail}; sharepoint_get_doc reads .docx, .pptx, .xlsx, .pdf and text files`,
    );
    this.name = 'UnsupportedDocumentError';
    this.reason = reason;
  }
}

const EXT_KIND: Record<string, DocKind> = {
  '.docx': 'docx',
  '.docm': 'docx',
  '.pptx': 'pptx',
  '.pptm': 'pptx',
  '.xlsx': 'xlsx',
  '.xlsm': 'xlsx',
  '.pdf': 'pdf',
};

function isPdfMagic(buf: Buffer): boolean {
  return buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}
function isZipMagic(buf: Buffer): boolean {
  return (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    (buf[2] === 3 || buf[2] === 5 || buf[2] === 7)
  );
}

/** Which extractor applies: by extension, then Content-Type, then the bytes themselves (OOXML members). */
export async function detectDocKind(
  name: string,
  contentType: string,
  buf: Buffer,
): Promise<DocKind | null> {
  const n = String(name ?? '')
    .trim()
    .toLowerCase();
  const dot = n.lastIndexOf('.');
  const ext = dot >= 0 ? n.slice(dot) : '';
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (EXT_KIND[ext]) return EXT_KIND[ext]!;
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('wordprocessingml')) return 'docx';
  if (ct.includes('presentationml')) return 'pptx';
  if (ct.includes('spreadsheetml')) return 'xlsx';
  if (ct.includes('application/pdf') || isPdfMagic(buf)) return 'pdf';
  if (isZipMagic(buf)) {
    const names = new Set((await zipEntries(buf)).map((e) => e.name));
    if (names.has('word/document.xml')) return 'docx';
    if (names.has('ppt/presentation.xml')) return 'pptx';
    if (names.has('xl/workbook.xml')) return 'xlsx';
    return null;
  }
  if (isUtf8Ish(buf, contentType)) return 'text';
  return null;
}

/** Extracts readable text from a downloaded document. Throws UnsupportedDocumentError for other bytes. */
export async function extractDocumentText(
  buf: Buffer,
  name: string,
  contentType: string,
  maxMemberBytes: number,
): Promise<DocText> {
  const kind = await detectDocKind(name, contentType, buf);
  if (!kind)
    throw new UnsupportedDocumentError(`${name || 'file'} (${contentType || 'unknown type'})`);
  switch (kind) {
    case 'text':
      return { kind, text: buf.toString('utf8'), warnings: [] };
    case 'docx':
      return { kind, text: await extractDocx(buf), warnings: [] };
    case 'pdf':
      return { kind, text: await extractPdf(buf), warnings: [] };
    case 'pptx':
      return extractPptx(buf, maxMemberBytes);
    case 'xlsx':
      return extractXlsx(buf, maxMemberBytes);
  }
}

/** Cuts text at maxChars on a line boundary where possible. */
export function capText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  let cut = text.lastIndexOf('\n', maxChars);
  if (cut < maxChars * 0.8) cut = maxChars;
  return { text: text.slice(0, cut), truncated: true };
}

// ---- Word (mammoth) ---------------------------------------------------------------------------

async function extractDocx(buf: Buffer): Promise<string> {
  const mammoth = await import('mammoth');
  let value: string;
  try {
    ({ value } = await mammoth.extractRawText({ buffer: buf }));
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  } catch (e: any) {
    throw new UnsupportedDocumentError(
      `Word file could not be opened (${String(e?.message ?? e).slice(0, 120)})`,
    );
  }
  const text = normalize(value);
  if (!text) throw new UnsupportedDocumentError('Word file has no text (image-only or empty)');
  return text;
}

// ---- PDF (pdf-parse v2, text layer only; scanned pages have no text) ----------------------------

const PAGE_MARKER = /^\s*-- \d+ of \d+ --\s*$/gm;

async function extractPdf(buf: Buffer): Promise<string> {
  const { PDFParse } = await import('pdf-parse');
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const parser = new PDFParse({ data });
  let raw: string;
  try {
    raw = (await parser.getText()).text ?? '';
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  } catch (e: any) {
    throw new UnsupportedDocumentError(
      `PDF could not be opened (${String(e?.message ?? e).slice(0, 120)})`,
    );
  } finally {
    await parser.destroy().catch(() => {});
  }
  const text = normalize(raw.replace(PAGE_MARKER, ''));
  if (!text)
    throw new UnsupportedDocumentError(
      'PDF has no text layer (scanned or image-only)',
      'pdf_no_text',
    );
  return text;
}

export interface PageImage {
  page: number;
  /** Strip index within the page (1-based) and strip count, when a tall page was split. */
  strip: number;
  strips: number;
  width: number;
  height: number;
  /** PNG bytes. */
  png: Buffer;
}

export interface PageImagesResult {
  pages: number;
  images: PageImage[];
  /** Pages not rendered (beyond maxPages, or dropped by maxTotalBytes). */
  skipped: number;
}

/**
 * Renders the first pages of a PDF to PNG (pdf-parse over @napi-rs/canvas), for PDFs without a text layer: a
 * scanned letter or a screenshot wrapped in a PDF. The images go back to the model as MCP image content, which
 * the gateway resizes for the model, so this only bounds count and bytes. width is the rendered page width.
 */
export async function renderPdfPages(
  buf: Buffer,
  opts: { maxPages: number; maxTotalBytes: number; width?: number; maxStripHeight?: number },
): Promise<PageImagesResult> {
  const { PDFParse } = await import('pdf-parse');
  const data = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const parser = new PDFParse({ data });
  const width = opts.width ?? 1200;
  // The gateway caps tool images at 1200 px on the longest side, so a tall page (a long screenshot saved as
  // PDF) is split into strips no taller than that; each strip stays readable instead of shrinking to a sliver.
  const maxStrip = opts.maxStripHeight ?? width;
  try {
    const total = (await parser.getInfo()).total ?? 0;
    const want = Math.max(0, Math.min(opts.maxPages, total));
    const images: PageImage[] = [];
    let bytes = 0;
    let rendered = 0;
    if (want > 0) {
      const shot = await parser.getScreenshot({
        first: want,
        desiredWidth: width,
        imageBuffer: true,
      });
      pages: for (const pg of shot.pages) {
        const png = Buffer.from(pg.data ?? new Uint8Array());
        if (png.length === 0) continue;
        const strips = await splitTall(png, Math.round(pg.width), Math.round(pg.height), maxStrip);
        for (const st of strips) {
          if (bytes + st.png.length > opts.maxTotalBytes) break pages;
          bytes += st.png.length;
          images.push({
            page: pg.pageNumber,
            strip: st.index,
            strips: strips.length,
            width: st.width,
            height: st.height,
            png: st.png,
          });
          if (st.index === strips.length) rendered += 1;
        }
      }
    }
    return { pages: total, images, skipped: total - rendered };
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  } catch (e: any) {
    throw new UnsupportedDocumentError(
      `PDF pages could not be rendered (${String(e?.message ?? e).slice(0, 120)})`,
      'pdf_render_failed',
    );
  } finally {
    await parser.destroy().catch(() => {});
  }
}

/** Cuts a rendered page into horizontal strips of at most maxHeight px (a page that fits is returned whole). */
async function splitTall(
  png: Buffer,
  width: number,
  height: number,
  maxHeight: number,
): Promise<{ index: number; width: number; height: number; png: Buffer }[]> {
  if (height <= maxHeight) return [{ index: 1, width, height, png }];
  const { createCanvas, loadImage } = await import('@napi-rs/canvas');
  const img = await loadImage(png);
  const count = Math.ceil(height / maxHeight);
  const stripH = Math.ceil(height / count);
  const out: { index: number; width: number; height: number; png: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    const y = i * stripH;
    const h = Math.min(stripH, height - y);
    const canvas = createCanvas(width, h);
    canvas.getContext('2d').drawImage(img, 0, y, width, h, 0, 0, width, h);
    out.push({ index: i + 1, width, height: h, png: canvas.toBuffer('image/png') });
  }
  return out;
}

// ---- OOXML via the package ZIP reader ---------------------------------------------------------

function bufferReader(buf: Buffer): RangeReader {
  return async (start, end) => buf.subarray(start, end);
}

async function zipEntries(buf: Buffer): Promise<ZipEntry[]> {
  try {
    return await listZipEntries(bufferReader(buf), buf.length);
  } catch {
    return [];
  }
}

async function readMember(
  buf: Buffer,
  entries: ZipEntry[],
  name: string,
  maxBytes: number,
): Promise<string | null> {
  const entry = entries.find((e) => e.name === name);
  if (!entry || entry.isDirectory) return null;
  return (await readZipMember(bufferReader(buf), buf.length, entry, maxBytes)).toString('utf8');
}

/** Numeric sort of ppt/slides/slide12.xml style member names. */
function numberedMembers(entries: ZipEntry[], re: RegExp): { name: string; n: number }[] {
  return (
    entries
      .map((e) => ({ name: e.name, m: e.name.match(re) }))
      .filter((x) => x.m)
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      .map((x) => ({ name: x.name, n: Number(x.m![1]) }))
      .sort((a, b) => a.n - b.n)
  );
}

async function extractPptx(buf: Buffer, maxMemberBytes: number): Promise<DocText> {
  const entries = await zipEntries(buf);
  const slides = numberedMembers(entries, /^ppt\/slides\/slide(\d+)\.xml$/);
  if (slides.length === 0) throw new UnsupportedDocumentError('PowerPoint file has no slides');
  const warnings: string[] = [];
  const parts: string[] = [];
  for (const s of slides) {
    const xml = await readMember(buf, entries, s.name, maxMemberBytes);
    const body = xml ? normalize(xmlText(xml, /<\/a:p>|<a:br\s*\/>/g)) : '';
    parts.push(`--- slide ${s.n} ---\n${body || '(no text)'}`);
    const notes = await readMember(
      buf,
      entries,
      `ppt/notesSlides/notesSlide${s.n}.xml`,
      maxMemberBytes,
    );
    if (notes) {
      const nt = normalize(xmlText(notes, /<\/a:p>|<a:br\s*\/>/g));
      if (nt) parts.push(`(notes) ${nt}`);
    }
  }
  return { kind: 'pptx', text: parts.join('\n'), warnings };
}

async function extractXlsx(buf: Buffer, maxMemberBytes: number): Promise<DocText> {
  const entries = await zipEntries(buf);
  const workbook = await readMember(buf, entries, 'xl/workbook.xml', maxMemberBytes);
  if (!workbook) throw new UnsupportedDocumentError('Excel file has no workbook');
  const warnings: string[] = [];
  const shared: string[] = [];
  const ss = await readMember(buf, entries, 'xl/sharedStrings.xml', maxMemberBytes);
  if (ss) {
    // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g))
      shared.push(xmlText(m[1]!, /<\/t>/g).replace(/\n/g, ''));
    // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  }
  const rels = (await readMember(buf, entries, 'xl/_rels/workbook.xml.rels', maxMemberBytes)) ?? '';
  const relTarget = new Map<string, string>();
  for (const m of rels.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const id = /\bId="([^"]+)"/.exec(m[1]!)?.[1];
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const target = /\bTarget="([^"]+)"/.exec(m[1]!)?.[1];
    if (id && target) relTarget.set(id, target.replace(/^\/?(xl\/)?/, 'xl/'));
  }
  const sheets: { name: string; member: string }[] = [];
  for (const m of workbook.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const name = decodeEntities(/\bname="([^"]*)"/.exec(m[1]!)?.[1] ?? 'sheet');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const rid = /\br:id="([^"]+)"/.exec(m[1]!)?.[1];
    const member = rid ? relTarget.get(rid) : undefined;
    if (member) sheets.push({ name, member });
    else warnings.push(`sheet '${name}' has no worksheet part`);
  }
  if (sheets.length === 0) {
    for (const s of numberedMembers(entries, /^xl\/worksheets\/sheet(\d+)\.xml$/))
      sheets.push({ name: `sheet${s.n}`, member: s.name });
  }
  if (sheets.length === 0) throw new UnsupportedDocumentError('Excel file has no worksheets');
  const parts: string[] = [];
  for (const s of sheets) {
    const xml = await readMember(buf, entries, s.member, maxMemberBytes);
    const rows: string[] = [];
    if (xml) {
      for (const r of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
        const cells: string[] = [];
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        for (const c of r[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          const attrs = c[1]!;
          const inner = c[2] ?? '';
          const t = /\bt="([^"]+)"/.exec(attrs)?.[1];
          let v = '';
          if (t === 's') {
            const idx = Number(/<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? '');
            v = shared[idx] ?? '';
          } else if (t === 'inlineStr') {
            v = xmlText(inner, /<\/t>/g).replace(/\n/g, '');
          } else {
            v = decodeEntities(/<v>([^<]*)<\/v>/.exec(inner)?.[1] ?? '');
          }
          cells.push(v);
        }
        while (cells.length && cells[cells.length - 1] === '') cells.pop();
        if (cells.length) rows.push(cells.join('\t'));
      }
    }
    parts.push(`--- sheet ${s.name} ---\n${rows.length ? rows.join('\n') : '(empty)'}`);
  }
  return { kind: 'xlsx', text: parts.join('\n'), warnings };
}

// ---- helpers ----------------------------------------------------------------------------------

/** Text nodes of an XML fragment: `breaks` become newlines, every other tag is dropped. */
function xmlText(xml: string, breaks: RegExp): string {
  return decodeEntities(
    xml
      .replace(breaks, '\n')
      .replace(/<a:tab\s*\/>|<w:tab\s*\/>/g, '\t')
      .replace(/<[^>]+>/g, ''),
  );
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Trims, normalises line endings and collapses runs of blank lines. */
function normalize(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
