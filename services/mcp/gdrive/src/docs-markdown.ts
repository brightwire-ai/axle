/**
 * Markdown -> Google Docs batchUpdate requests (Google Workspace parity plan GW05, decision GW-D5).
 *
 * Ported from the legacy google-docs skill's write_doc.py (openclaw-seed): the part agents used every day,
 * with the index arithmetic moved server-side. Pure: no network, no clock, deterministic output, so golden
 * tests can pin the exact request list.
 *
 * Supported (first cut): headings (# TITLE, ## HEADING_1, ### HEADING_2, #### and deeper HEADING_3, the legacy
 * GFM-aligned map), paragraphs (one per line; a blank line between two body lines stays an empty paragraph,
 * blanks next to headings, rules, tables and list items are dropped), bullet and numbered lists with nesting
 * (indentation), bold, italic, strikethrough, inline code, links (http, https, mailto), pipe tables (first row
 * bold), horizontal rules (a bottom border, no literal dashes), block quotes (indented, italic) and fenced code
 * blocks (monospace, no inline parsing). Images, HTML, headers, footers, logos and brand styling are out of the
 * first cut: they produce warnings and degrade to text.
 *
 * Two phases, because a table's cell indices exist only after Docs creates it:
 *   1. renderMarkdown(): one batchUpdate. insertText of the whole body in one pass, then paragraph and text
 *      styles (all indices still valid), then the index-shifting requests (createParagraphBullets removes the
 *      leading tabs that encode nesting; insertTable adds structure) in DESCENDING start index, so each one only
 *      moves content after itself and every earlier index stays valid.
 *   2. tableFillRequests(): after re-reading the document, the new tables' cell start indices come from Docs
 *      itself (no assumed layout arithmetic); cells are filled last-cell-first, each insert followed by its own
 *      inline and header styling, again so no pending index goes stale.
 */

export type DocsRequest = Record<string, unknown>;

export interface TableSpec {
  /** Index of the placeholder paragraph the table is inserted at (phase 1 coordinates). */
  index: number;
  rows: number;
  columns: number;
  /** Cell text before inline parsing, padded to `columns`; row 0 is the header. */
  cells: string[][];
}

export interface RenderResult {
  /** The phase-1 batchUpdate requests (empty when the body renders to nothing). */
  requests: DocsRequest[];
  /** Tables to fill in phase 2, in document order. */
  tables: TableSpec[];
  /** Characters inserted by the insertText request. */
  insertedChars: number;
  /** Paragraphs plus tables rendered. */
  blocks: number;
  warnings: string[];
}

export interface RenderOptions {
  /** Index the text is inserted at: the start of an empty paragraph, or the end of the last paragraph's text. */
  insertAt: number;
  /** Prefix a newline (appending after a non-empty last paragraph) so the body starts a new paragraph. */
  leadingNewline?: boolean;
  /**
   * Appending to an existing document: inserted paragraphs inherit the style, bullets and text style of the
   * paragraph they split, so reset them over the inserted range before styling.
   */
  append?: boolean;
}

export const BULLET_PRESET = 'BULLET_DISC_CIRCLE_SQUARE';
export const NUMBERED_PRESET = 'NUMBERED_DECIMAL_ALPHA_ROMAN';
export const CODE_FONT = 'Courier New';
const MAX_NESTING = 8;
const MAX_TABLE_COLUMNS = 20;
const SAFE_URL_RE = /^(https?:\/\/|mailto:)[^\s]+$/i;

// ─── Inline markdown ─────────────────────────────────────────────────────────

export interface Span {
  start: number;
  end: number;
  style: { bold?: true; italic?: true; strikethrough?: true; code?: true; link?: string };
}

/** Same token order as the legacy sanitize_inline: bold, code, link, italic; plus strikethrough and escapes. */
const INLINE_RE =
  /\\([\\`*_{}[\]()#+\-.!|~])|\*\*(.+?)\*\*|__(.+?)__|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|~~(.+?)~~|(?<![\w*])\*(?![*\s])([^*]+?)(?<![*\s])\*(?![*\w])|(?<![\w_])_(?![_\s])([^_]+?)(?<![_\s])_(?![_\w])/g;
const LEFTOVER_RE = /\*\*|__|`|\[[^\]]+\]\([^)]+\)/;

/** Strip inline markdown chrome; spans are offsets into the returned plain text. */
export function parseInline(
  text: string,
  warn: (w: string) => void,
): { plain: string; spans: Span[] } {
  const spans: Span[] = [];
  let out = '';
  let pos = 0;
  for (const m of text.matchAll(INLINE_RE)) {
    out += text.slice(pos, m.index);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    pos = m.index! + m[0].length;
    const start = out.length;
    if (m[1] !== undefined) {
      out += m[1];
      continue;
    }
    const bold = m[2] ?? m[3];
    let frag: string;
    let style: Span['style'];
    if (bold !== undefined) [frag, style] = [bold, { bold: true }];
    else if (m[4] !== undefined) [frag, style] = [m[4], { code: true }];
    else if (m[5] !== undefined) {
      frag = m[5];
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (SAFE_URL_RE.test(m[6]!)) style = { link: m[6]! };
      else {
        warn(
          `link target '${
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            m[6]!.slice(0, 60)
          }' is not http(s) or mailto; kept as text`,
        );
        style = {};
      }
    } else if (m[7] !== undefined) [frag, style] = [m[7], { strikethrough: true }];
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    else [frag, style] = [(m[8] ?? m[9])!, { italic: true }];
    out += frag;
    if (Object.keys(style).length) spans.push({ start, end: start + frag.length, style });
  }
  out += text.slice(pos);
  if (LEFTOVER_RE.test(out))
    warn('unbalanced inline markdown (** __ ` or [text](url)) was kept as literal text');
  return { plain: out, spans };
}

function textStyleOf(style: Span['style']): { textStyle: Record<string, unknown>; fields: string } {
  const textStyle: Record<string, unknown> = {};
  const fields: string[] = [];
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  if (style.bold) (textStyle.bold = true), fields.push('bold');
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  if (style.italic) (textStyle.italic = true), fields.push('italic');
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  if (style.strikethrough) (textStyle.strikethrough = true), fields.push('strikethrough');
  if (style.code)
    // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
    (textStyle.weightedFontFamily = { fontFamily: CODE_FONT }), fields.push('weightedFontFamily');
  // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
  if (style.link) (textStyle.link = { url: style.link }), fields.push('link');
  return { textStyle, fields: fields.join(',') };
}

function textStyleRequest(start: number, end: number, style: Span['style']): DocsRequest | null {
  if (end <= start) return null;
  const { textStyle, fields } = textStyleOf(style);
  if (!fields) return null;
  return { updateTextStyle: { range: { startIndex: start, endIndex: end }, textStyle, fields } };
}

// ─── Block tokens ────────────────────────────────────────────────────────────

type Token =
  | { kind: 'blank' }
  | { kind: 'hr' }
  | { kind: 'heading'; named: string; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'list'; indent: number; ordered: boolean; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'table'; rows: string[][] }
  | { kind: 'text'; text: string };

const HR_RE = /^\s{0,3}(\*\s*){3,}$|^\s{0,3}(-\s*){3,}$|^\s{0,3}(_\s*){3,}$/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)(\s+#+)?\s*$/;
const LIST_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const FENCE_RE = /^\s{0,3}(```|~~~)/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_RE = /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/;
const IMAGE_RE = /^\s*!\[([^\]]*)\]\(([^)\s]+)\)\s*$/;
const HTML_RE = /<\/?[a-z][a-z0-9-]*(\s[^>]*)?\/?>/i;

function headingStyle(level: number): string {
  return level === 1
    ? 'TITLE'
    : level === 2
      ? 'HEADING_1'
      : level === 3
        ? 'HEADING_2'
        : 'HEADING_3';
}

function indentWidth(ws: string): number {
  let w = 0;
  for (const c of ws) w += c === '\t' ? 4 : 1;
  return w;
}

/** Split a pipe-table row into trimmed cells; `\|` is a literal pipe. */
function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '\\' && inner[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (inner[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else cur += inner[i];
  }
  cells.push(cur.trim());
  return cells;
}

function tokenize(md: string, warn: (w: string) => void): Token[] {
  const lines = md.replace(/\r\n?/g, '\n').replace(/\n+$/, '').split('\n');
  const out: Token[] = [];
  let fence: string | null = null;
  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '');
    const f = line.match(FENCE_RE);
    if (fence !== null) {
      if (f && f[1] === fence) fence = null;
      else out.push({ kind: 'code', text: raw.replace(/\t/g, '    ') });
      continue;
    }
    if (f) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      fence = f[1]!;
      continue;
    }
    if (line.trim() === '') {
      out.push({ kind: 'blank' });
      continue;
    }
    if (TABLE_ROW_RE.test(line)) {
      const prev = out[out.length - 1];
      const table =
        prev?.kind === 'table'
          ? prev
          : // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
            (out.push({ kind: 'table', rows: [] }),
            out[out.length - 1] as Extract<Token, { kind: 'table' }>);
      if (!TABLE_SEP_RE.test(line)) table.rows.push(splitRow(line));
      continue;
    }
    if (HR_RE.test(line)) {
      out.push({ kind: 'hr' });
      continue;
    }
    const h = line.match(HEADING_RE);
    if (h) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      out.push({ kind: 'heading', named: headingStyle(h[1]!.length), text: h[2]! });
      continue;
    }
    const img = line.match(IMAGE_RE);
    if (img) {
      warn('images are not rendered yet; the image became a link');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const label = img[1]!.trim() || 'image';
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      out.push({ kind: 'text', text: SAFE_URL_RE.test(img[2]!) ? `[${label}](${img[2]})` : label });
      continue;
    }
    if (HTML_RE.test(line)) warn('HTML tags are not rendered; they were kept as text');
    const q = line.match(/^\s{0,3}>\s?(.*)$/);
    if (q) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      out.push({ kind: 'quote', text: q[1]! });
      continue;
    }
    const li = line.match(LIST_RE);
    if (li) {
      out.push({
        kind: 'list',
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        indent: indentWidth(li[1]!),
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        ordered: /\d/.test(li[2]!),
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        text: li[3]!,
      });
      continue;
    }
    out.push({ kind: 'text', text: line.trim() });
  }
  if (fence !== null) warn('a fenced code block was not closed; it runs to the end of the text');
  // Blank lines: keep one between two body lines (text, quote, code) as an empty paragraph, the legacy
  // spacing; drop blanks next to structure (headings, rules, tables, lists, the edges of the text).
  const body = (t: Token | undefined) =>
    t !== undefined && (t.kind === 'text' || t.kind === 'quote' || t.kind === 'code');
  const kept: Token[] = [];
  for (let i = 0; i < out.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const t = out[i]!;
    if (t.kind !== 'blank') {
      kept.push(t);
      continue;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (kept.length && kept[kept.length - 1]!.kind === 'blank') continue;
    let j = i + 1;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    while (j < out.length && out[j]!.kind === 'blank') j++;
    if (body(kept[kept.length - 1]) && body(out[j])) kept.push(t);
  }
  return kept;
}

// ─── Phase 1 ─────────────────────────────────────────────────────────────────

interface Para {
  start: number;
  end: number;
  named: string;
  kind: 'p' | 'hr' | 'quote' | 'code' | 'list' | 'table';
  spans: Span[];
  list?: { level: number; ordered: boolean };
}

/** Render markdown into the phase-1 batchUpdate. Empty or whitespace-only input renders to no request. */
export function renderMarkdown(md: string, opts: RenderOptions): RenderResult {
  const warnings: string[] = [];
  const warn = (w: string) => {
    if (!warnings.includes(w)) warnings.push(w);
  };
  const tokens = tokenize(md ?? '', warn);
  const empty: RenderResult = { requests: [], tables: [], insertedChars: 0, blocks: 0, warnings };
  if (!tokens.length) return empty;

  const first = opts.insertAt + (opts.leadingNewline ? 1 : 0);
  let cursor = first;
  let text = '';
  const paras: Para[] = [];
  const tables: TableSpec[] = [];
  const push = (content: string, p: Omit<Para, 'start' | 'end'>) => {
    const start = cursor;
    // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
    text += content + '\n';
    cursor += content.length + 1;
    paras.push({ ...p, start, end: cursor });
  };

  // Nesting per list run: a stack of indent widths (deeper indent = one level deeper).
  let stack: number[] = [];
  for (const t of tokens) {
    if (t.kind !== 'list') stack = [];
    switch (t.kind) {
      case 'blank':
        push('', { named: 'NORMAL_TEXT', kind: 'p', spans: [] });
        break;
      case 'hr':
        push('', { named: 'NORMAL_TEXT', kind: 'hr', spans: [] });
        break;
      case 'heading': {
        const { plain, spans } = parseInline(t.text, warn);
        push(plain, { named: t.named, kind: 'p', spans });
        break;
      }
      case 'quote': {
        const { plain, spans } = parseInline(t.text, warn);
        push(plain, { named: 'NORMAL_TEXT', kind: 'quote', spans });
        break;
      }
      case 'code':
        push(t.text, { named: 'NORMAL_TEXT', kind: 'code', spans: [] });
        break;
      case 'text': {
        const { plain, spans } = parseInline(t.text, warn);
        push(plain, { named: 'NORMAL_TEXT', kind: 'p', spans });
        break;
      }
      case 'list': {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        while (stack.length && t.indent < stack[stack.length - 1]!) stack.pop();
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (!stack.length || t.indent > stack[stack.length - 1]!) stack.push(t.indent);
        let level = stack.length - 1;
        if (level > MAX_NESTING) {
          warn(`list nesting deeper than ${MAX_NESTING + 1} levels was flattened`);
          level = MAX_NESTING;
        }
        const tabs = '\t'.repeat(level);
        const { plain, spans } = parseInline(t.text, warn);
        push(tabs + plain, {
          named: 'NORMAL_TEXT',
          kind: 'list',
          spans: spans.map((s) => ({ ...s, start: s.start + level, end: s.end + level })),
          list: { level, ordered: t.ordered },
        });
        break;
      }
      case 'table': {
        if (!t.rows.length) break;
        let columns = Math.max(...t.rows.map((r) => r.length));
        if (columns > MAX_TABLE_COLUMNS) {
          warn(`a table wider than ${MAX_TABLE_COLUMNS} columns was cut to ${MAX_TABLE_COLUMNS}`);
          columns = MAX_TABLE_COLUMNS;
        }
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (t.rows.some((r) => r.length !== t.rows[0]!.length))
          warn('table rows had different cell counts; short rows were padded');
        const cells = t.rows.map((r) => Array.from({ length: columns }, (_, i) => r[i] ?? ''));
        tables.push({ index: cursor, rows: cells.length, columns, cells });
        push('', { named: 'NORMAL_TEXT', kind: 'table', spans: [] });
        break;
      }
    }
  }

  const requests: DocsRequest[] = [];
  const bodyEnd = cursor;
  requests.push({
    insertText: {
      location: { index: opts.insertAt },
      text: (opts.leadingNewline ? '\n' : '') + text,
    },
  });
  if (opts.append) {
    requests.push({
      updateTextStyle: {
        range: { startIndex: first, endIndex: bodyEnd },
        textStyle: {},
        fields:
          'bold,italic,underline,strikethrough,link,weightedFontFamily,fontSize,foregroundColor,backgroundColor',
      },
    });
    requests.push({ deleteParagraphBullets: { range: { startIndex: first, endIndex: bodyEnd } } });
  }

  // Named paragraph styles, coalesced over consecutive paragraphs of the same style. A new document's
  // paragraph is NORMAL_TEXT already, so NORMAL_TEXT is only set when appending (inherited styles).
  for (let i = 0; i < paras.length; ) {
    let j = i;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    while (j + 1 < paras.length && paras[j + 1]!.named === paras[i]!.named) j++;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (paras[i]!.named !== 'NORMAL_TEXT' || opts.append)
      requests.push({
        updateParagraphStyle: {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          range: { startIndex: paras[i]!.start, endIndex: paras[j]!.end },
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          paragraphStyle: { namedStyleType: paras[i]!.named },
          fields: 'namedStyleType',
        },
      });
    i = j + 1;
  }

  for (const p of paras) {
    if (p.kind === 'hr') {
      // Legacy thematic break: an empty paragraph with a bottom border, no literal dashes.
      requests.push({
        updateParagraphStyle: {
          range: { startIndex: p.start, endIndex: p.end },
          paragraphStyle: {
            borderBottom: {
              width: { magnitude: 1, unit: 'PT' },
              padding: { magnitude: 6, unit: 'PT' },
              dashStyle: 'SOLID',
              color: { color: { rgbColor: { red: 0.7, green: 0.7, blue: 0.72 } } },
            },
            spaceAbove: { magnitude: 12, unit: 'PT' },
            spaceBelow: { magnitude: 12, unit: 'PT' },
          },
          fields: 'borderBottom,spaceAbove,spaceBelow',
        },
      });
    } else if (p.kind === 'quote') {
      requests.push({
        updateParagraphStyle: {
          range: { startIndex: p.start, endIndex: p.end },
          paragraphStyle: {
            indentStart: { magnitude: 18, unit: 'PT' },
            indentFirstLine: { magnitude: 18, unit: 'PT' },
          },
          fields: 'indentStart,indentFirstLine',
        },
      });
      const r = textStyleRequest(p.start, p.end - 1, { italic: true });
      if (r) requests.push(r);
    } else if (p.kind === 'code') {
      const r = textStyleRequest(p.start, p.end - 1, { code: true });
      if (r) requests.push(r);
    }
    for (const s of p.spans) {
      const r = textStyleRequest(p.start + s.start, p.start + s.end, s.style);
      if (r) requests.push(r);
    }
  }

  // Index-shifting requests, highest start first.
  const shifting: { at: number; req: DocsRequest }[] = [];
  for (let i = 0; i < paras.length; ) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (paras[i]!.kind !== 'list') {
      i++;
      continue;
    }
    // One createParagraphBullets per run of list items whose top-level kind (bullet / numbered) agrees;
    // nested items follow their parent's list. The leading tabs set each item's nesting level.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const ordered = paras[i]!.list!.ordered;
    let j = i;
    while (
      j + 1 < paras.length &&
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      paras[j + 1]!.kind === 'list' &&
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (paras[j + 1]!.list!.level > 0 || paras[j + 1]!.list!.ordered === ordered)
    )
      j++;
    shifting.push({
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      at: paras[i]!.start,
      req: {
        createParagraphBullets: {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          range: { startIndex: paras[i]!.start, endIndex: paras[j]!.end },
          bulletPreset: ordered ? NUMBERED_PRESET : BULLET_PRESET,
        },
      },
    });
    i = j + 1;
  }
  for (const t of tables)
    shifting.push({
      at: t.index,
      req: { insertTable: { rows: t.rows, columns: t.columns, location: { index: t.index } } },
    });
  shifting.sort((a, b) => b.at - a.at);
  for (const s of shifting) requests.push(s.req);

  return {
    requests,
    tables,
    insertedChars: text.length + (opts.leadingNewline ? 1 : 0),
    blocks: paras.length,
    warnings,
  };
}

// ─── Phase 2 ─────────────────────────────────────────────────────────────────

/** A table as Docs reports it after phase 1: its start index and each cell's first content index. */
export interface DocTable {
  startIndex: number;
  cellStarts: number[][];
}

/** The tables of a documents.get response body, in document order, from `minIndex` on. */
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
export function docTables(doc: any, minIndex: number): DocTable[] {
  const out: DocTable[] = [];
  for (const el of doc?.body?.content ?? []) {
    if (!el?.table || (el.startIndex ?? 0) < minIndex) continue;
    out.push({
      startIndex: el.startIndex,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      cellStarts: (el.table.tableRows ?? []).map((row: any) =>
        (row.tableCells ?? []).map(
          // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
          (cell: any) => cell.content?.[0]?.startIndex ?? cell.startIndex + 1,
        ),
      ),
    });
  }
  return out;
}

/**
 * Fill the phase-1 tables. `found` are the document's tables from the first rendered index on, in order;
 * they pair with `specs` one to one. Cells are written in descending index order; each insert is followed by
 * its own styling (header row bold, inline spans), which only touches indices at or above the insert.
 */
export function tableFillRequests(
  specs: TableSpec[],
  found: DocTable[],
  warn: (w: string) => void = () => {},
): DocsRequest[] {
  if (found.length !== specs.length) {
    warn(
      `expected ${specs.length} new table(s) but the document has ${found.length}; table cells were not filled`,
    );
    return [];
  }
  const cells: { at: number; text: string; spans: Span[]; header: boolean }[] = [];
  specs.forEach((spec, t) => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const table = found[t]!;
    for (let r = 0; r < spec.rows; r++) {
      for (let c = 0; c < spec.columns; c++) {
        const at = table.cellStarts[r]?.[c];
        if (at === undefined) {
          warn('a table cell was missing from the document; it was left empty');
          continue;
        }
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const { plain, spans } = parseInline(spec.cells[r]![c]!, warn);
        if (plain) cells.push({ at, text: plain, spans, header: r === 0 });
      }
    }
  });
  cells.sort((a, b) => b.at - a.at);
  const requests: DocsRequest[] = [];
  for (const cell of cells) {
    requests.push({ insertText: { location: { index: cell.at }, text: cell.text } });
    if (cell.header)
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      requests.push(textStyleRequest(cell.at, cell.at + cell.text.length, { bold: true })!);
    for (const s of cell.spans) {
      const r = textStyleRequest(cell.at + s.start, cell.at + s.end, s.style);
      if (r) requests.push(r);
    }
  }
  return requests;
}
