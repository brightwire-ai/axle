/**
 * Build a new .xlsx in memory (SpreadsheetML, deflated ZIP). No Graph and no third-party
 * workbook library: the same package shape sharepoint_get_doc already reads.
 *
 * The file always carries the defined name AxleCreated on the first sheet's A1. The append
 * and update tools refuse a workbook that does not have that name, so they only change
 * workbooks this builder produced. There is no delete path here.
 */
import { deflateRawSync } from 'node:zlib';
import { crc32 } from './archive.js';
import { SafetyError } from './policy.js';
import {
  AXLE_CREATED_NAME,
  assertGrid,
  assertSheetName,
  type CellValue,
  numToCol,
} from './workbook.js';

export { AXLE_CREATED_NAME };

const MAX_SHEETS = 20;
const MAX_FORMULA = 1024;
const MAX_TEXT = 32767;
const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DEFAULT_HEADER_FILL = 'FF1F4E79';

export type WorkbookSheetSpec = {
  name: string;
  rows: unknown;
  /** Make the block an Excel table (header row required). */
  table?: boolean;
  /** Bold white header on the brand fill. Default true. Tables require it. */
  header?: boolean;
  /** Header fill #RRGGBB. Default #1F4E79. */
  fillColor?: string;
  /** Excel number formats, one per column, applied to body rows. */
  columnFormats?: string[];
};

type BuiltSheet = {
  name: string;
  rows: CellValue[][];
  table: boolean;
  header: boolean;
  fill: string;
  columnFormats: (string | null)[];
  tableName: string;
};

export function buildXlsx(sheets: WorkbookSheetSpec[], maxCells: number): Buffer {
  const built = validateSheets(sheets, maxCells);
  const strings: string[] = [];
  const stringIndex = new Map<string, number>();
  const intern = (s: string): number => {
    const hit = stringIndex.get(s);
    if (hit != null) return hit;
    const id = strings.length;
    strings.push(s);
    stringIndex.set(s, id);
    return id;
  };

  const fills = new Map<string, number>();
  const fillId = (rgb: string): number => {
    const hit = fills.get(rgb);
    if (hit != null) return hit;
    const id = 2 + fills.size; // 0 none, 1 gray125, then solids
    fills.set(rgb, id);
    return id;
  };
  const formats = new Map<string, number>();
  const formatId = (code: string): number => {
    const hit = formats.get(code);
    if (hit != null) return hit;
    const id = 164 + formats.size;
    formats.set(code, id);
    return id;
  };

  type StyleKey = string;
  const xfs: {
    key: StyleKey;
    numFmtId: number;
    fontId: number;
    fillId: number;
    applyFont: boolean;
    applyFill: boolean;
    applyNum: boolean;
  }[] = [
    {
      key: '0',
      numFmtId: 0,
      fontId: 0,
      fillId: 0,
      applyFont: false,
      applyFill: false,
      applyNum: false,
    },
  ];
  const styleIndex = new Map<StyleKey, number>([['0', 0]]);
  const styleFor = (key: StyleKey, xf: Omit<(typeof xfs)[number], 'key'>): number => {
    const hit = styleIndex.get(key);
    if (hit != null) return hit;
    const id = xfs.length;
    xfs.push({ key, ...xf });
    styleIndex.set(key, id);
    return id;
  };

  const sheetXml: string[] = [];
  const tableXml: { name: string; xml: string }[] = [];
  // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
  built.forEach((sheet, i) => {
    const headerStyle = sheet.header
      ? styleFor(`h:${sheet.fill}`, {
          numFmtId: 0,
          fontId: 1,
          fillId: fillId(sheet.fill),
          applyFont: true,
          applyFill: true,
          applyNum: false,
        })
      : 0;
    const colStyle = sheet.columnFormats.map((fmt) =>
      fmt
        ? styleFor(`n:${fmt}`, {
            numFmtId: formatId(fmt),
            fontId: 0,
            fillId: 0,
            applyFont: false,
            applyFill: false,
            applyNum: true,
          })
        : 0,
    );
    const rowsXml: string[] = [];
    sheet.rows.forEach((row, r) => {
      const cells: string[] = [];
      row.forEach((value, c) => {
        const ref = `${numToCol(c + 1)}${r + 1}`;
        const style = r === 0 && sheet.header ? headerStyle : (colStyle[c] ?? 0);
        const sAttr = style ? ` s="${style}"` : '';
        if (value == null) return;
        if (typeof value === 'number') {
          cells.push(`<c r="${ref}"${sAttr}><v>${value}</v></c>`);
          return;
        }
        if (typeof value === 'boolean') {
          cells.push(`<c r="${ref}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`);
          return;
        }
        if (value.startsWith('=')) {
          cells.push(`<c r="${ref}"${sAttr}><f>${xml(value.slice(1))}</f></c>`);
          return;
        }
        cells.push(`<c r="${ref}"${sAttr} t="s"><v>${intern(value)}</v></c>`);
      });
      if (cells.length) rowsXml.push(`<row r="${r + 1}">${cells.join('')}</row>`);
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const cols = sheet.rows[0]!.length;
    const last = `${numToCol(cols)}${sheet.rows.length}`;
    const colXml = Array.from({ length: cols }, (_, c) => {
      const width = Math.min(40, Math.max(10, columnWidth(sheet.rows, c)));
      return `<col min="${c + 1}" max="${c + 1}" width="${width}" customWidth="1"/>`;
    }).join('');
    const freeze = sheet.header
      ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
      : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
    const tablePart = sheet.table
      ? `<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
      : '';
    sheetXml.push(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<worksheet xmlns="${NS}" xmlns:r="${REL}">` +
        `<dimension ref="A1:${last}"/>${freeze}<cols>${colXml}</cols>` +
        `<sheetData>${rowsXml.join('')}</sheetData>${tablePart}</worksheet>`,
    );
    if (sheet.table) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const headers = sheet.rows[0]!.map((v, idx) => headerText(v, idx));
      const unique = uniqueHeaders(headers);
      tableXml.push({
        name: sheet.tableName,
        xml:
          `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
          `<table xmlns="${NS}" id="${tableXml.length + 1}" name="${xml(sheet.tableName)}" displayName="${xml(sheet.tableName)}" ref="A1:${last}" totalsRowShown="0">` +
          `<autoFilter ref="A1:${last}"/>` +
          `<tableColumns count="${unique.length}">` +
          unique.map((h, idx) => `<tableColumn id="${idx + 1}" name="${xml(h)}"/>`).join('') +
          `</tableColumns>` +
          `<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/>` +
          `</table>`,
      });
    }
  });

  const members: { name: string; data: string }[] = [];
  members.push({
    name: '[Content_Types].xml',
    data: contentTypes(
      built.length,
      tableXml.map((t) => t.name),
      strings.length > 0,
    ),
  });
  members.push({
    name: '_rels/.rels',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="${PKG}">` +
      `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
      `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
      `<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>` +
      `</Relationships>`,
  });
  members.push({
    name: 'docProps/core.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">` +
      `<dc:creator>Axle</dc:creator></cp:coreProperties>`,
  });
  members.push({
    name: 'docProps/app.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Axle</Application></Properties>`,
  });
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const first = built[0]!.name;
  const defined = `'${first.replace(/'/g, "''")}'!$A$1`;
  const sheetTags = built
    .map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
    .join('');
  members.push({
    name: 'xl/workbook.xml',
    data:
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<workbook xmlns="${NS}" xmlns:r="${REL}">` +
      `<sheets>${sheetTags}</sheets>` +
      `<definedNames><definedName name="${AXLE_CREATED_NAME}">${xml(defined)}</definedName></definedNames>` +
      `<calcPr calcMode="auto"/>` +
      `</workbook>`,
  });
  const rels: string[] = [];
  built.forEach((_, i) => {
    rels.push(
      `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
    );
  });
  let nextRel = built.length + 1;
  rels.push(
    `<Relationship Id="rId${nextRel}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  );
  nextRel += 1;
  if (strings.length) {
    rels.push(
      `<Relationship Id="rId${nextRel}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
    );
  }
  members.push({
    name: 'xl/_rels/workbook.xml.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${PKG}">${rels.join('')}</Relationships>`,
  });
  members.push({ name: 'xl/styles.xml', data: stylesXml(xfs, fills, formats) });
  if (strings.length) {
    const sis = strings
      .map((s) => {
        const space = s.startsWith(' ') || s.endsWith(' ') ? ` xml:space="preserve"` : '';
        return `<si><t${space}>${xml(s)}</t></si>`;
      })
      .join('');
    members.push({
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="${NS}" count="${strings.length}" uniqueCount="${strings.length}">${sis}</sst>`,
    });
  }
  // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is existing behavior
  sheetXml.forEach((xmlText, i) =>
    members.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: xmlText }),
  );
  built.forEach((sheet, i) => {
    if (!sheet.table) return;
    const table = tableXml.find((t) => t.name === sheet.tableName);
    members.push({
      name: `xl/worksheets/_rels/sheet${i + 1}.xml.rels`,
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="${PKG}">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/table" Target="../tables/${sheet.tableName}.xml"/>` +
        `</Relationships>`,
    });
    members.push({
      name: `xl/tables/${sheet.tableName}.xml`,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      data: table!.xml,
    });
  });
  return zip(members);
}

function validateSheets(sheets: WorkbookSheetSpec[], maxCells: number): BuiltSheet[] {
  if (!Array.isArray(sheets) || sheets.length === 0)
    throw new SafetyError('sheets must be a non-empty list');
  if (sheets.length > MAX_SHEETS) throw new SafetyError(`at most ${MAX_SHEETS} sheets`);
  const names = new Set<string>();
  const tableNames = new Set<string>();
  let cells = 0;
  return sheets.map((sheet, index) => {
    const name = assertSheetName(sheet?.name ?? '', `sheets[${index}].name`);
    const key = name.toLowerCase();
    if (names.has(key)) throw new SafetyError(`duplicate sheet name '${name}'`);
    names.add(key);
    const rows = assertGrid(sheet.rows, maxCells, `sheets[${index}].rows`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    cells += rows.length * rows[0]!.length;
    if (cells > maxCells) {
      throw new SafetyError(
        `workbook has ${cells} cells, over the ${maxCells}-cell cap (SHAREPOINT_MAX_EXCEL_CELLS); split the workbook`,
      );
    }
    for (const row of rows) {
      for (const value of row) {
        if (typeof value === 'string' && value.startsWith('=')) assertFormula(value);
        else if (typeof value === 'string' && value.length > MAX_TEXT)
          throw new SafetyError("a cell is over Excel's 32767-character limit");
      }
    }
    const header = sheet.header !== false;
    if (sheet.table && !header)
      throw new SafetyError(`sheets[${index}] table requires a header row`);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    if (sheet.table && rows[0]!.some((v) => typeof v === 'string' && v.startsWith('='))) {
      throw new SafetyError(`sheets[${index}] table headers must be text, not formulas`);
    }
    let fill = DEFAULT_HEADER_FILL;
    if (sheet.fillColor != null) {
      if (!COLOR_RE.test(sheet.fillColor))
        throw new SafetyError(`sheets[${index}].fill_color must be a #RRGGBB colour`);
      fill = `FF${sheet.fillColor.slice(1).toUpperCase()}`;
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const width = rows[0]!.length;
    const columnFormats: (string | null)[] = Array.from({ length: width }, () => null);
    if (sheet.columnFormats != null) {
      if (
        !Array.isArray(sheet.columnFormats) ||
        sheet.columnFormats.length !== width ||
        sheet.columnFormats.some((f) => typeof f !== 'string')
      ) {
        throw new SafetyError(
          `sheets[${index}].column_formats must list one format per column (${width})`,
        );
      }
      sheet.columnFormats.forEach((fmt, c) => {
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
        if (fmt.length > 100 || /[\u0000-\u001f]/.test(fmt))
          throw new SafetyError(
            `sheets[${index}].column_formats[${c}] must be at most 100 characters`,
          );
        columnFormats[c] = fmt;
      });
    }
    let tableName = '';
    if (sheet.table) {
      tableName = uniqueTableName(name, tableNames);
      tableNames.add(tableName.toLowerCase());
    }
    return { name, rows, table: sheet.table === true, header, fill, columnFormats, tableName };
  });
}

function assertFormula(value: string): void {
  const body = value.slice(1);
  if (!body.trim()) throw new SafetyError('a formula is empty after =');
  if (body.length > MAX_FORMULA)
    throw new SafetyError(`a formula is over ${MAX_FORMULA} characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[\u0000-\u001f]/.test(body)) throw new SafetyError('a formula contains a control character');
  if (body.includes('[')) throw new SafetyError('a formula must not reference another workbook');
}

function headerText(value: CellValue, index: number): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return `Column${index + 1}`;
}

function uniqueHeaders(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((h) => {
    const base = h.slice(0, 200);
    const n = (seen.get(base.toLowerCase()) ?? 0) + 1;
    seen.set(base.toLowerCase(), n);
    return n === 1 ? base : `${base.slice(0, 190)}_${n}`;
  });
}

function uniqueTableName(sheet: string, taken: Set<string>): string {
  const cleaned = sheet
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/^_+/, '')
    .slice(0, 40);
  let base = /^[A-Za-z_]/.test(cleaned) ? cleaned : `T_${cleaned || 'Sheet'}`;
  base = base.slice(0, 40);
  let name = base;
  let n = 2;
  while (taken.has(name.toLowerCase())) {
    name = `${base.slice(0, 36)}_${n}`;
    n += 1;
  }
  return name;
}

function columnWidth(rows: CellValue[][], col: number): number {
  let n = 8;
  for (const row of rows) {
    const v = row[col];
    const len = v == null ? 0 : String(v).length;
    if (len > n) n = len;
  }
  return n + 2;
}

function stylesXml(
  xfs: {
    numFmtId: number;
    fontId: number;
    fillId: number;
    applyFont: boolean;
    applyFill: boolean;
    applyNum: boolean;
  }[],
  fills: Map<string, number>,
  formats: Map<string, number>,
): string {
  const numFmts = [...formats.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${xml(code)}"/>`)
    .join('');
  const fillXml = [...fills.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(
      ([rgb]) =>
        `<fill><patternFill patternType="solid"><fgColor rgb="${rgb}"/><bgColor indexed="64"/></patternFill></fill>`,
    )
    .join('');
  const xfXml = xfs
    .map((xf) => {
      const apply = `${xf.applyFont ? ` applyFont="1"` : ''}${xf.applyFill ? ` applyFill="1"` : ''}${xf.applyNum ? ` applyNumberFormat="1"` : ''}`;
      return `<xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="0"${apply}/>`;
    })
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="${NS}">` +
    (formats.size ? `<numFmts count="${formats.size}">${numFmts}</numFmts>` : '') +
    `<fonts count="2">` +
    `<font><sz val="11"/><name val="Calibri"/></font>` +
    `<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>` +
    `</fonts>` +
    `<fills count="${2 + fills.size}">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    fillXml +
    `</fills>` +
    `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="${xfs.length}">${xfXml}</cellXfs>` +
    `</styleSheet>`
  );
}

function contentTypes(sheetCount: number, tables: string[], shared: boolean): string {
  const sheets = Array.from(
    { length: sheetCount },
    (_, i) =>
      `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
  ).join('');
  const tableParts = tables
    .map(
      (name) =>
        `<Override PartName="/xl/tables/${name}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml"/>`,
    )
    .join('');
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    (shared
      ? `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`
      : '') +
    `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>` +
    sheets +
    tableParts +
    `</Types>`
  );
}

function xml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function zip(members: { name: string; data: string }[]): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const name = Buffer.from(m.name, 'utf8');
    const data = Buffer.from(m.data, 'utf8');
    const body = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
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
