/**
 * A structural Google Docs body for the fake (Docs REST v1 semantics the renderer depends on), so tests
 * exercise real index arithmetic instead of trusting it:
 *
 *   - indices: the section break is [0,1); a paragraph spans its text including the trailing newline; a
 *     table spans 1 (table) + per row 1 + per cell 1 + the cell's paragraphs; there is no end marker;
 *   - insertText splits paragraphs on "\n"; new paragraphs inherit the split paragraph's style and bullet;
 *     inserted characters inherit the text style of the character before them;
 *   - an insert is legal at [paragraph start, paragraph end - 1]; nothing may be inserted after the final
 *     newline; style ranges must be non-empty and may not include the body's final newline (stricter than
 *     Docs, which keeps the renderer away from that edge);
 *   - createParagraphBullets counts and REMOVES leading tabs (nesting level), shifting later indices;
 *   - insertTable inserts a newline at the location and the table after it; every cell holds one empty
 *     paragraph;
 *   - deleteContentRange works on top-level body content: whole tables only, partial paragraphs at either end;
 *     a range that crosses a paragraph boundary merges the two remainders (the first paragraph's style wins);
 *   - replaceAllText replaces within paragraphs (never across a newline) and reports occurrencesChanged.
 * Anything else is refused with 400, like an unknown request kind.
 */

type Style = Record<string, unknown>;

interface Para {
  kind: 'p';
  chars: string[];
  styles: Style[];
  pstyle: Style;
  bullet?: { listId: string; nestingLevel: number; preset: string };
}
interface Table {
  kind: 't';
  rows: { cells: Para[][] }[];
  /** "row,col" -> tableCellStyle fields applied by updateTableCellStyle. */
  cellStyles: Record<string, Style>;
}
type El = Para | Table;

export class DocsError extends Error {}

function para(text: string, pstyle: Style = { namedStyleType: 'NORMAL_TEXT' }): Para {
  const chars = [...text];
  return { kind: 'p', chars, styles: chars.map(() => ({})), pstyle: { ...pstyle } };
}

function sameStyle(a: Style, b: Style): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class FakeDoc {
  body: El[] = [];
  namedStyles: Record<string, unknown> = {};
  headers: Record<string, { headerId: string }> = {};
  defaultHeaderId?: string;
  headerImages: { segmentId: string; uri: string }[] = [];
  private lists = 0;
  private headerSeq = 0;

  constructor(
    readonly documentId: string,
    public title: string,
    public revisionId = 'rev-0',
  ) {}

  /** From a recorded documents.get JSON (paragraphs only, as in the fixture) or a fresh empty document. */
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  static fromJson(json: any): FakeDoc {
    const d = new FakeDoc(json.documentId, json.title ?? '', json.revisionId ?? 'rev-0');
    for (const el of json.body?.content ?? []) {
      if (!el.paragraph) continue;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const text = (el.paragraph.elements ?? []).map((e: any) => e.textRun?.content ?? '').join('');
      d.body.push(para(text, el.paragraph.paragraphStyle ?? { namedStyleType: 'NORMAL_TEXT' }));
    }
    if (!d.body.length) d.body.push(para('\n'));
    return d;
  }

  static empty(documentId: string, title: string): FakeDoc {
    const d = new FakeDoc(documentId, title);
    d.body.push(para('\n'));
    return d;
  }

  // ─── traversal ───

  /** Every paragraph with its absolute start index and its container (body or a cell). */
  private paragraphs(): {
    p: Para;
    start: number;
    container: Para[] | El[];
    idx: number;
    inTable: boolean;
  }[] {
    const out: {
      p: Para;
      start: number;
      container: Para[] | El[];
      idx: number;
      inTable: boolean;
    }[] = [];
    let pos = 1;
    this.body.forEach((el, idx) => {
      if (el.kind === 'p') {
        out.push({ p: el, start: pos, container: this.body, idx, inTable: false });
        pos += el.chars.length;
        return;
      }
      pos += 1;
      for (const row of el.rows) {
        pos += 1;
        for (const cell of row.cells) {
          pos += 1;
          cell.forEach((p, i) => {
            out.push({ p, start: pos, container: cell, idx: i, inTable: true });
            pos += p.chars.length;
          });
        }
      }
    });
    return out;
  }

  get endIndex(): number {
    const ps = this.paragraphs();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const last = ps[ps.length - 1]!;
    return last.start + last.p.chars.length;
  }

  text(): string {
    return this.paragraphs()
      .map((x) => x.p.chars.join(''))
      .join('');
  }

  private locate(index: number) {
    for (const x of this.paragraphs())
      if (index >= x.start && index < x.start + x.p.chars.length) return x;
    return null;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private checkRange(kind: string, range: any): { s: number; e: number } {
    const s = range?.startIndex;
    const e = range?.endIndex;
    if (typeof s !== 'number' || typeof e !== 'number' || s < 1 || e <= s)
      throw new DocsError(`Invalid ${kind}: the range should not be empty (${s}..${e}).`);
    if (e > this.endIndex - 1)
      throw new DocsError(
        `Invalid ${kind}: range end ${e} reaches the final newline (end ${this.endIndex}).`,
      );
    return { s, e };
  }

  private overlapping(s: number, e: number) {
    return this.paragraphs().filter((x) => x.start < e && x.start + x.p.chars.length > s);
  }

  // ─── requests ───

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  apply(r: any): void {
    if (r.updateNamedStyle) {
      const u = r.updateNamedStyle;
      if (!u.namedStyle?.namedStyleType || !u.fields?.includes('namedStyleType'))
        throw new DocsError('named style requires its type');
      this.namedStyles[u.namedStyle.namedStyleType] = structuredClone(u.namedStyle);
      return;
    }
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.insertText) return this.insertText(r.insertText.location?.index, r.insertText.text);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.updateParagraphStyle) return this.updateParagraphStyle(r.updateParagraphStyle);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.updateTextStyle) return this.updateTextStyle(r.updateTextStyle);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.createParagraphBullets) return this.createBullets(r.createParagraphBullets);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.deleteParagraphBullets) return this.deleteBullets(r.deleteParagraphBullets);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.insertTable) return this.insertTable(r.insertTable);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.updateTableCellStyle) return this.updateTableCellStyle(r.updateTableCellStyle);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.createHeader) return this.createHeader(r.createHeader);
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.insertInlineImage) return this.insertInlineImage(r.insertInlineImage);
    if (r.createFooter) throw new DocsError('createFooter is not supported by the fake');
    // biome-ignore lint/correctness/noVoidTypeReturn: existing void return is part of the signature
    if (r.deleteContentRange) return this.deleteRange(r.deleteContentRange);
    if (r.replaceAllText) {
      this.lastReply = {
        replaceAllText: { occurrencesChanged: this.replaceAll(r.replaceAllText) },
      };
      return;
    }
    throw new DocsError(`unsupported request kind in fake: ${Object.keys(r).join(',')}`);
  }

  insertText(index: number, text: string): void {
    if (typeof text !== 'string' || !text)
      throw new DocsError('Invalid insertText: text is required.');
    const end = this.endIndex;
    if (typeof index !== 'number' || index < 1 || index > end - 1)
      throw new DocsError(
        `Invalid insertText: Index ${index} must be less than the end index of the referenced segment, ${end}.`,
      );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const x = this.locate(index)!;
    const rel = index - x.start;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const inherit = rel > 0 ? x.p.styles[rel - 1]! : {};
    const chars = [...x.p.chars.slice(0, rel), ...text, ...x.p.chars.slice(rel)];
    const styles = [
      ...x.p.styles.slice(0, rel),
      ...[...text].map(() => ({ ...inherit })),
      ...x.p.styles.slice(rel),
    ];
    const parts: Para[] = [];
    let cur: Para = {
      kind: 'p',
      chars: [],
      styles: [],
      pstyle: { ...x.p.pstyle },
      bullet: x.p.bullet && { ...x.p.bullet },
    };
    chars.forEach((c, i) => {
      cur.chars.push(c);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      cur.styles.push(styles[i]!);
      if (c === '\n') {
        parts.push(cur);
        cur = {
          kind: 'p',
          chars: [],
          styles: [],
          pstyle: { ...x.p.pstyle },
          bullet: x.p.bullet && { ...x.p.bullet },
        };
      }
    });
    if (cur.chars.length) throw new DocsError('fake: paragraph without newline');
    (x.container as El[]).splice(x.idx, 1, ...parts);
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private updateParagraphStyle(u: any): void {
    const { s, e } = this.checkRange('updateParagraphStyle', u.range);
    const fields = String(u.fields ?? '')
      .split(',')
      .filter(Boolean);
    if (!fields.length) throw new DocsError('Invalid updateParagraphStyle: fields is required.');
    for (const x of this.overlapping(s, e))
      for (const f of fields) {
        if (u.paragraphStyle?.[f] === undefined) delete x.p.pstyle[f];
        else x.p.pstyle[f] = u.paragraphStyle[f];
      }
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private updateTextStyle(u: any): void {
    const { s, e } = this.checkRange('updateTextStyle', u.range);
    const fields = String(u.fields ?? '')
      .split(',')
      .filter(Boolean);
    if (!fields.length) throw new DocsError('Invalid updateTextStyle: fields is required.');
    for (const x of this.overlapping(s, e)) {
      for (let i = 0; i < x.p.chars.length; i++) {
        const at = x.start + i;
        if (at < s || at >= e) continue;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const st = { ...x.p.styles[i]! };
        for (const f of fields) {
          if (u.textStyle?.[f] === undefined) delete st[f];
          else st[f] = u.textStyle[f];
        }
        x.p.styles[i] = st;
      }
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private createBullets(u: any): void {
    const { s, e } = this.checkRange('createParagraphBullets', u.range);
    const listId = `kix.list-${++this.lists}`;
    for (const x of this.overlapping(s, e)) {
      let tabs = 0;
      while (x.p.chars[tabs] === '\t') tabs++;
      x.p.chars.splice(0, tabs);
      x.p.styles.splice(0, tabs);
      x.p.bullet = { listId, nestingLevel: tabs, preset: u.bulletPreset };
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private deleteBullets(u: any): void {
    const { s, e } = this.checkRange('deleteParagraphBullets', u.range);
    for (const x of this.overlapping(s, e)) delete x.p.bullet;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private insertTable(u: any): void {
    const rows = u.rows;
    const cols = u.columns;
    const index = u.location?.index;
    if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1)
      throw new DocsError('Invalid insertTable: rows and columns must be positive.');
    const x = this.locate(index);
    if (!x || x.inTable || index > this.endIndex - 1)
      throw new DocsError(`Invalid insertTable: index ${index} is not inside a body paragraph.`);
    this.insertText(index, '\n');
    // The paragraph ending in the inserted newline is at x.idx; the table goes right after it.
    const table: Table = {
      kind: 't',
      rows: Array.from({ length: rows }, () => ({
        cells: Array.from({ length: cols }, () => [para('\n')]),
      })),
      cellStyles: {},
    };
    this.body.splice(x.idx + 1, 0, table);
  }

  private tableAt(index: number): Table | null {
    let pos = 1;
    for (const el of this.body) {
      if (el.kind === 'p') {
        pos += el.chars.length;
        continue;
      }
      if (pos === index) return el;
      pos += this.size(el);
    }
    return null;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private updateTableCellStyle(u: any): void {
    const loc = u.tableRange?.tableCellLocation;
    const start = loc?.tableStartLocation?.index;
    const rowIndex = loc?.rowIndex;
    const columnIndex = loc?.columnIndex;
    const rowSpan = u.tableRange?.rowSpan ?? 1;
    const columnSpan = u.tableRange?.columnSpan ?? 1;
    if (typeof start !== 'number' || !Number.isInteger(rowIndex) || !Number.isInteger(columnIndex))
      throw new DocsError('Invalid updateTableCellStyle: table range is required.');
    const fields = String(u.fields ?? '')
      .split(',')
      .filter(Boolean);
    if (!fields.length) throw new DocsError('Invalid updateTableCellStyle: fields is required.');
    const table = this.tableAt(start);
    if (!table) throw new DocsError(`Invalid updateTableCellStyle: no table at index ${start}.`);
    for (let r = rowIndex; r < rowIndex + rowSpan; r++) {
      for (let c = columnIndex; c < columnIndex + columnSpan; c++) {
        if (!table.rows[r]?.cells[c])
          throw new DocsError(`Invalid updateTableCellStyle: cell ${r},${c} is outside the table.`);
        const key = `${r},${c}`;
        const style = { ...(table.cellStyles[key] ?? {}) };
        for (const field of fields) {
          if (u.tableCellStyle?.[field] === undefined) delete style[field];
          else style[field] = u.tableCellStyle[field];
        }
        table.cellStyles[key] = style;
      }
    }
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private createHeader(u: any): void {
    const type = u.type ?? 'DEFAULT';
    if (type === 'DEFAULT' && this.defaultHeaderId)
      throw new DocsError('A header of type DEFAULT already exists.');
    const headerId = `kix.header.${++this.headerSeq}`;
    this.headers[headerId] = { headerId };
    if (type === 'DEFAULT') this.defaultHeaderId = headerId;
    this.lastReply = { createHeader: { headerId } };
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private insertInlineImage(u: any): void {
    const segmentId = u.endOfSegmentLocation?.segmentId;
    if (u.location || typeof segmentId !== 'string' || !segmentId)
      throw new DocsError('Invalid insertInlineImage: the image must name a header segment.');
    if (segmentId !== this.defaultHeaderId && !this.headers[segmentId])
      throw new DocsError(`Invalid insertInlineImage: header segment ${segmentId} does not exist.`);
    if (!this.headers[segmentId]) this.headers[segmentId] = { headerId: segmentId };
    if (typeof u.uri !== 'string' || !u.uri)
      throw new DocsError('Invalid insertInlineImage: uri is required.');
    this.headerImages.push({ segmentId, uri: u.uri });
    this.lastReply = { insertInlineImage: { objectId: `img-${this.headerImages.length}` } };
  }

  /** Reply of the last request that has one (replaceAllText); the fake server collects it per request. */
  lastReply: unknown = undefined;

  private size(el: El): number {
    if (el.kind === 'p') return el.chars.length;
    let n = 1;
    for (const row of el.rows) {
      n += 1;
      for (const cell of row.cells) n += 1 + cell.reduce((a, p) => a + p.chars.length, 0);
    }
    return n;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private deleteRange(u: any): void {
    const s = u.range?.startIndex;
    const e = u.range?.endIndex;
    if (typeof s !== 'number' || typeof e !== 'number' || s < 1 || e <= s)
      throw new DocsError(`Invalid deleteContentRange: empty range (${s}..${e}).`);
    if (e > this.endIndex - 1)
      throw new DocsError(
        'Invalid deleteContentRange: the range cannot include the final newline of the segment.',
      );
    const kept: El[] = [];
    let pos = 1;
    let carry: Para | null = null; // head of a paragraph cut at its end, waiting for the next remainder
    for (const el of this.body) {
      const start = pos;
      const end = pos + this.size(el);
      pos = end;
      if (end <= s || start >= e) {
        if (carry && el.kind === 'p') throw new DocsError('fake: dangling paragraph head');
        kept.push(el);
        continue;
      }
      if (el.kind === 't') {
        if (start < s || end > e)
          throw new DocsError('Invalid deleteContentRange: cannot delete part of a table.');
        continue;
      }
      const from = Math.max(s, start) - start;
      const to = Math.min(e, end) - start;
      const chars = [...el.chars.slice(0, from), ...el.chars.slice(to)];
      const styles = [...el.styles.slice(0, from), ...el.styles.slice(to)];
      const endsWithNewline = chars[chars.length - 1] === '\n';
      if (carry) {
        carry.chars.push(...el.chars.slice(to));
        carry.styles.push(...el.styles.slice(to));
        if (carry.chars[carry.chars.length - 1] === '\n') {
          kept.push(carry);
          carry = null;
        }
        continue;
      }
      if (!chars.length) continue;
      const p: Para = { kind: 'p', chars, styles, pstyle: el.pstyle, bullet: el.bullet };
      if (endsWithNewline) kept.push(p);
      else carry = p;
    }
    if (carry) throw new DocsError('fake: delete left a paragraph without its newline');
    this.body = kept;
  }

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  private replaceAll(u: any): number {
    const find = u.containsText?.text;
    if (typeof find !== 'string' || !find)
      throw new DocsError('Invalid replaceAllText: containsText.text is required.');
    const repl = String(u.replaceText ?? '');
    const matchCase = u.containsText?.matchCase === true;
    let n = 0;
    for (const x of this.paragraphs()) {
      let text = x.p.chars.join('');
      let from = 0;
      for (;;) {
        const hay = matchCase ? text : text.toLowerCase();
        const i = hay.indexOf(matchCase ? find : find.toLowerCase(), from);
        if (i < 0) break;
        const st = x.p.styles[i] ?? {};
        x.p.chars.splice(i, find.length, ...repl);
        x.p.styles.splice(i, find.length, ...[...repl].map(() => ({ ...st })));
        text = x.p.chars.join('');
        from = i + repl.length;
        n++;
      }
    }
    return n;
  }

  // ─── documents.get ───

  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  toJson(): any {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const content: any[] = [
      { endIndex: 1, sectionBreak: { sectionStyle: { columnSeparatorStyle: 'NONE' } } },
    ];
    let pos = 1;
    const paraJson = (p: Para) => {
      const start = pos;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const elements: any[] = [];
      let runStart = 0;
      for (let i = 1; i <= p.chars.length; i++) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (i === p.chars.length || !sameStyle(p.styles[i]!, p.styles[runStart]!)) {
          elements.push({
            startIndex: start + runStart,
            endIndex: start + i,
            textRun: {
              content: p.chars.slice(runStart, i).join(''),
              textStyle: { ...p.styles[runStart] },
            },
          });
          runStart = i;
        }
      }
      pos += p.chars.length;
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const out: any = {
        startIndex: start,
        endIndex: pos,
        paragraph: { elements, paragraphStyle: { ...p.pstyle } },
      };
      if (p.bullet)
        out.paragraph.bullet = { listId: p.bullet.listId, nestingLevel: p.bullet.nestingLevel };
      return out;
    };
    for (const el of this.body) {
      if (el.kind === 'p') {
        content.push(paraJson(el));
        continue;
      }
      const tStart = pos;
      pos += 1;
      const tableRows = el.rows.map((row) => {
        const rStart = pos;
        pos += 1;
        const tableCells = row.cells.map((cell) => {
          const cStart = pos;
          pos += 1;
          const cellContent = cell.map(paraJson);
          return { startIndex: cStart, endIndex: pos, content: cellContent };
        });
        return { startIndex: rStart, endIndex: pos, tableCells };
      });
      content.push({
        startIndex: tStart,
        endIndex: pos,
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        table: { rows: el.rows.length, columns: el.rows[0]!.cells.length, tableRows },
      });
    }
    const documentStyle: Record<string, string> = {};
    if (this.defaultHeaderId) documentStyle.defaultHeaderId = this.defaultHeaderId;
    return {
      documentId: this.documentId,
      title: this.title,
      revisionId: this.revisionId,
      documentStyle,
      headers: this.headers,
      body: { content },
    };
  }

  /** Test view: one line per paragraph, "<style>[•level]|text", tables as "table RxC" then cells. */
  outline(): string[] {
    const out: string[] = [];
    const line = (p: Para, prefix = '') => {
      const text = p.chars.join('').replace(/\n$/, '');
      const b = p.bullet
        ? `•${p.bullet.nestingLevel}${p.bullet.preset.startsWith('NUMBERED') ? '#' : ''}`
        : '';
      out.push(`${prefix}${p.pstyle.namedStyleType ?? '?'}${b}|${text}`);
    };
    for (const el of this.body) {
      if (el.kind === 'p') line(el);
      else {
        out.push(
          `table ${el.rows.length}x${
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            el.rows[0]!.cells.length
          }`,
        );
        // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
        el.rows.forEach((row, r) =>
          // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
          row.cells.forEach((cell, c) => cell.forEach((p) => line(p, `  [${r},${c}] `))),
        );
      }
    }
    return out;
  }

  /** Text styles of the characters of `needle` (first occurrence), merged. */
  styleOf(needle: string): Style | null {
    for (const x of this.paragraphs()) {
      const t = x.p.chars.join('');
      const i = t.indexOf(needle);
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      if (i >= 0) return x.p.styles[i]!;
    }
    return null;
  }
}
