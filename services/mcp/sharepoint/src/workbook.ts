/**
 * Excel workbook tools for mcp-sharepoint (Graph /drives/{d}/items/{i}/workbook/...).
 *
 * Every call first runs getItem, which is the same site allowlist, drive → site binding and
 * team-membership gate as the other item tools, and then refuses anything that is not an .xlsx
 * file (Graph's workbook API only opens .xlsx). The kill switch and the no-user write gate stay in
 * server.ts (writeGate), as for every other write tool.
 *
 * Sessionless calls on purpose: each tool makes one to three workbook calls, and Graph persists a
 * sessionless change as it lands. A persistent session (createSession persistChanges=true) would
 * add a create and a close round trip to every tool and leave an open session behind whenever a
 * call fails between them; it only pays off for long batches of edits in one request, which these
 * tools do not do. Graph documents sessionless mode as slower on big workbooks, not less correct.
 *
 * Sheet names and cell contents are untrusted user data. Addresses are A1 references on one
 * sheet (A1, A1:C10, A:C, 2:5), never a sheet-qualified or named reference, and are passed as one
 * OData string literal so they cannot change the Graph path.
 */

import { type GraphDriveItem, getItem, graphJson } from './graph.js';
import { SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

/** Defined name stamped into workbooks sharepoint_excel_create_workbook writes. */
export const AXLE_CREATED_NAME = 'AxleCreated';

/** Default cell cap for one read or write (SHAREPOINT_MAX_EXCEL_CELLS). */
export const DEFAULT_MAX_EXCEL_CELLS = 20_000;
/** Excel's grid. */
const MAX_ROW = 1_048_576;
const MAX_COL = 16_384;
/** Sheets for which list_sheets also asks the used range (one call each). */
const MAX_USED_RANGE_LOOKUPS = 25;

export type CellValue = string | number | boolean | null;

export type A1Range = { c1: number; r1: number; c2: number; r2: number };

export type WorkbookTarget = { siteId: string; driveId: string; itemId: string };

// ─── A1 addresses ────────────────────────────────────────────────────────────

/** Column letters → 1-based number (A=1, Z=26, AA=27). */
export function colToNum(col: string): number {
  let n = 0;
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n;
}

/** 1-based column number → letters. */
export function numToCol(n: number): string {
  let s = '';
  let x = n;
  while (x > 0) {
    const r = (x - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    x = Math.floor((x - 1) / 26);
  }
  return s;
}

const CELL_RE = /^\$?([A-Za-z]{1,3})\$?(\d{1,7})$/;
const COL_RE = /^\$?([A-Za-z]{1,3})$/;
const ROW_RE = /^\$?(\d{1,7})$/;

/**
 * Parse an A1 reference on one sheet: a cell (B2), a block (A1:C10), whole columns (A:C) or whole
 * rows (2:5). A Graph address comes back sheet-qualified (Sheet1!A1:C3); `allowSheet` strips that
 * prefix. Throws SafetyError for anything else (names, other sheets, out of the grid).
 */
export function parseA1(address: string, allowSheet = false): A1Range {
  let raw = (address ?? '').trim();
  if (allowSheet && raw.includes('!')) raw = raw.slice(raw.lastIndexOf('!') + 1);
  if (!raw) throw new SafetyError('address is required (A1 form, e.g. A1:C10)');
  if (raw.length > 32 || raw.includes('!')) {
    throw new SafetyError(
      `address '${address}' must be an A1 reference on the given sheet (A1, A1:C10, A:C or 2:5); pass the sheet separately`,
    );
  }
  const [a, b = a] = raw.split(':');
  if (raw.split(':').length > 2 || !a || !b)
    throw new SafetyError(`address '${address}' is not an A1 reference`);
  let out: A1Range | null = null;
  const ca = CELL_RE.exec(a);
  const cb = CELL_RE.exec(b);
  if (ca && cb) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    out = { c1: colToNum(ca[1]!), r1: Number(ca[2]), c2: colToNum(cb[1]!), r2: Number(cb[2]) };
  } else if (COL_RE.test(a) && COL_RE.test(b) && raw.includes(':')) {
    out = {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      c1: colToNum(COL_RE.exec(a)![1]!),
      r1: 1,
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      c2: colToNum(COL_RE.exec(b)![1]!),
      r2: MAX_ROW,
    };
  } else if (ROW_RE.test(a) && ROW_RE.test(b) && raw.includes(':')) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    out = { c1: 1, r1: Number(ROW_RE.exec(a)![1]), c2: MAX_COL, r2: Number(ROW_RE.exec(b)![1]) };
  }
  if (!out)
    throw new SafetyError(`address '${address}' is not an A1 reference (A1, A1:C10, A:C or 2:5)`);
  const norm = {
    c1: Math.min(out.c1, out.c2),
    c2: Math.max(out.c1, out.c2),
    r1: Math.min(out.r1, out.r2),
    r2: Math.max(out.r1, out.r2),
  };
  if (norm.c1 < 1 || norm.r1 < 1 || norm.c2 > MAX_COL || norm.r2 > MAX_ROW) {
    throw new SafetyError(`address '${address}' is outside the Excel grid`);
  }
  return norm;
}

/** A1 text for a range; whole rows (2:5) and whole columns (A:C) keep that form. */
export function formatA1(r: A1Range): string {
  if (r.c1 === 1 && r.c2 === MAX_COL) return `${r.r1}:${r.r2}`;
  if (r.r1 === 1 && r.r2 === MAX_ROW) return `${numToCol(r.c1)}:${numToCol(r.c2)}`;
  const tl = `${numToCol(r.c1)}${r.r1}`;
  const br = `${numToCol(r.c2)}${r.r2}`;
  return tl === br ? tl : `${tl}:${br}`;
}

export function rangeRows(r: A1Range): number {
  return r.r2 - r.r1 + 1;
}
export function rangeCols(r: A1Range): number {
  return r.c2 - r.c1 + 1;
}

/** Whole rows (2:5) or whole columns (A:C), from the address as written. */
export function addressShape(address: string): 'rows' | 'columns' | 'cells' {
  const raw = (address ?? '').trim();
  if (/^\$?\d{1,7}:\$?\d{1,7}$/.test(raw)) return 'rows';
  if (/^\$?[A-Za-z]{1,3}:\$?[A-Za-z]{1,3}$/.test(raw)) return 'columns';
  return 'cells';
}

/**
 * A rectangular grid of cell values, at most maxCells. Strings starting with '=' are formulas
 * (Excel reads them that way); null leaves that cell as it is.
 */
export function assertGrid(values: unknown, maxCells: number, label = 'values'): CellValue[][] {
  if (!Array.isArray(values) || values.length === 0)
    throw new SafetyError(`${label} must be a non-empty 2D array (rows of cells)`);
  const width = Array.isArray(values[0]) ? values[0].length : 0;
  if (width === 0) throw new SafetyError(`${label} rows must be non-empty arrays`);
  for (const row of values) {
    if (!Array.isArray(row) || row.length !== width)
      throw new SafetyError(`${label} must be rectangular: every row needs ${width} cells`);
    for (const v of row) {
      if (
        !(
          v === null ||
          typeof v === 'string' ||
          typeof v === 'boolean' ||
          (typeof v === 'number' && Number.isFinite(v))
        )
      ) {
        throw new SafetyError(`${label} cells must be strings, finite numbers, booleans or null`);
      }
    }
  }
  if (values.length * width > maxCells) {
    throw new SafetyError(
      `${label} has ${values.length * width} cells, over the ${maxCells}-cell cap (SHAREPOINT_MAX_EXCEL_CELLS); split the write`,
    );
  }
  return values as CellValue[][];
}

/** Excel sheet name rules: 1-31 characters, none of : \ / ? * [ ], no leading or trailing apostrophe. */
export function assertSheetName(name: string, label = 'sheet'): string {
  const n = (name ?? '').trim();
  if (!n) throw new SafetyError(`${label} is required`);
  if (n.length > 31) throw new SafetyError(`${label} must be at most 31 characters`);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
  if (/[:\\/?*[\]\u0000-\u001f]/.test(n) || n.startsWith("'") || n.endsWith("'")) {
    throw new SafetyError(
      `${label} '${n}' is not a valid Excel sheet name (no : \\ / ? * [ ], no leading or trailing apostrophe)`,
    );
  }
  return n;
}

// ─── Graph paths ─────────────────────────────────────────────────────────────

function wbBase(t: WorkbookTarget): string {
  return `/drives/${encodeURIComponent(t.driveId)}/items/${encodeURIComponent(t.itemId)}/workbook`;
}

function sheetPath(t: WorkbookTarget, sheet: string): string {
  // OData key literal: sheet names may hold spaces, dots and apostrophes (doubled).
  return `${wbBase(t)}/worksheets('${encodeURIComponent(sheet.replace(/'/g, "''"))}')`;
}

function rangePath(t: WorkbookTarget, sheet: string, r: A1Range | null): string {
  return r
    ? `${sheetPath(t, sheet)}/range(address='${encodeURIComponent(formatA1(r))}')`
    : `${sheetPath(t, sheet)}/usedRange(valuesOnly=true)`;
}

function jsonInit(method: string, body: unknown) {
  return { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

/**
 * Gate + type check: the item must pass the item-tool gates and be an .xlsx file.
 * Returns the item so callers can name it.
 */
export async function openWorkbook(creds: TenantCreds, t: WorkbookTarget): Promise<GraphDriveItem> {
  const item = await getItem(creds, t.siteId, t.driveId, t.itemId);
  if (item.folder && !item.file)
    throw new SafetyError('this is a folder; the Excel tools work on an .xlsx file');
  const name = (item.name ?? '').trim();
  if (!/\.xlsx$/i.test(name)) {
    throw new SafetyError(
      `'${name || '?'}' is not an .xlsx workbook; the Excel tools only open .xlsx files (use sharepoint_get_doc to read other documents)`,
    );
  }
  return item;
}

/**
 * The workbook must carry the AxleCreated defined name that sharepoint_excel_create_workbook
 * writes. Anything else is refused before a cell changes, so these tools cannot edit an
 * existing firm workbook. openWorkbook has already applied the item gates.
 */
export async function assertCreatedWorkbook(
  creds: TenantCreds,
  t: WorkbookTarget,
): Promise<GraphDriveItem> {
  const item = await openWorkbook(creds, t);
  try {
    await graphJson(creds, `${wbBase(t)}/names('${AXLE_CREATED_NAME}')`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('HTTP 404')) {
      throw new SafetyError(
        `'${item.name ?? 'workbook'}' was not created by sharepoint_excel_create_workbook, so rows are not appended or updated`,
      );
    }
    throw e;
  }
  return item;
}

// ─── Sheets ──────────────────────────────────────────────────────────────────

export type WorksheetInfo = {
  id?: string;
  name?: string;
  position?: number;
  visibility?: string;
  usedRange?: string | null;
};

type GraphRange = {
  address?: string;
  rowCount?: number;
  columnCount?: number;
  values?: CellValue[][];
  formulas?: CellValue[][];
};

export async function listWorksheets(
  creds: TenantCreds,
  t: WorkbookTarget,
  withUsedRange = true,
): Promise<WorksheetInfo[]> {
  await openWorkbook(creds, t);
  const data = await graphJson<{ value?: WorksheetInfo[] }>(
    creds,
    `${wbBase(t)}/worksheets?$select=id,name,position,visibility`,
  );
  const sheets = (data.value ?? []).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  if (!withUsedRange) return sheets;
  for (const s of sheets.slice(0, MAX_USED_RANGE_LOOKUPS)) {
    if (!s.name) continue;
    try {
      const r = await graphJson<GraphRange>(creds, `${rangePath(t, s.name, null)}?$select=address`);
      s.usedRange = r.address ?? null;
    } catch {
      s.usedRange = null; // a sheet Graph cannot range (chart sheet) is still listed
    }
  }
  return sheets;
}

/** Exact sheet name match first, then a unique case-insensitive one (Excel names are case-insensitive). */
function findSheet(sheets: WorksheetInfo[], name: string): WorksheetInfo | undefined {
  return (
    sheets.find((s) => s.name === name) ??
    (() => {
      const hits = sheets.filter((s) => (s.name ?? '').toLowerCase() === name.toLowerCase());
      return hits.length === 1 ? hits[0] : undefined;
    })()
  );
}

export async function addWorksheet(
  creds: TenantCreds,
  t: WorkbookTarget,
  name: string,
): Promise<WorksheetInfo> {
  const n = assertSheetName(name);
  await openWorkbook(creds, t);
  return graphJson<WorksheetInfo>(
    creds,
    `${wbBase(t)}/worksheets/add`,
    jsonInit('POST', { name: n }),
  );
}

export async function renameWorksheet(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  newName: string,
): Promise<WorksheetInfo> {
  const from = assertSheetName(sheet);
  const to = assertSheetName(newName, 'new_name');
  await openWorkbook(creds, t);
  return graphJson<WorksheetInfo>(creds, sheetPath(t, from), jsonInit('PATCH', { name: to }));
}

/**
 * Deletes one sheet. confirm_name must equal the sheet's exact name, and the last sheet (or the
 * last visible one) is refused: Excel cannot hold a workbook without a visible sheet.
 */
export async function deleteWorksheet(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  confirmName: string,
): Promise<WorksheetInfo> {
  const n = assertSheetName(sheet);
  const confirm = (confirmName ?? '').trim();
  if (!confirm) throw new SafetyError('confirm_name is required and must equal the sheet name');
  const sheets = await listWorksheets(creds, t, false);
  const target = findSheet(sheets, n);
  if (!target?.name)
    throw new SafetyError(
      `no sheet '${n}' in this workbook; use sharepoint_excel_list_sheets for exact names`,
    );
  if (confirm !== target.name)
    throw new SafetyError(
      `confirm_name mismatch: expected '${confirm}' but the sheet is named '${target.name}'`,
    );
  if (sheets.length <= 1)
    throw new SafetyError(
      `'${target.name}' is the only sheet; a workbook needs at least one, so it is not deleted`,
    );
  const visible = sheets.filter((s) => (s.visibility ?? 'Visible').toLowerCase() === 'visible');
  if ((target.visibility ?? 'Visible').toLowerCase() === 'visible' && visible.length <= 1) {
    throw new SafetyError(
      `'${target.name}' is the only visible sheet; Excel needs one visible sheet, so it is not deleted`,
    );
  }
  await graphJson(creds, sheetPath(t, target.name), { method: 'DELETE' });
  return target;
}

// ─── Ranges ──────────────────────────────────────────────────────────────────

export type ReadRangeResult = {
  sheet: string;
  address: string;
  rowCount: number;
  columnCount: number;
  returnedRows: number;
  returnedColumns: number;
  truncated: boolean;
  values: CellValue[][];
  formulas?: CellValue[][];
};

/**
 * Reads a range (or the sheet's used range when address is omitted). The size is asked first, and
 * only the top-left block that fits maxCells is fetched, so a whole-column or huge sheet never
 * arrives in full; truncated says so.
 */
export async function readRange(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  address: string | null | undefined,
  opts: { maxCells: number; formulas?: boolean },
): Promise<ReadRangeResult> {
  const s = assertSheetName(sheet);
  // biome-ignore lint/complexity/useOptionalChain: rewrite can change short-circuit behavior
  const asked = address && address.trim() ? parseA1(address) : null;
  await openWorkbook(creds, t);
  const sel = opts.formulas
    ? 'address,rowCount,columnCount,values,formulas'
    : 'address,rowCount,columnCount,values';
  const head = await graphJson<GraphRange>(
    creds,
    `${rangePath(t, s, asked)}?$select=address,rowCount,columnCount`,
  );
  const full = parseA1(head.address ?? (asked ? formatA1(asked) : 'A1'), true);
  const rows = head.rowCount ?? rangeRows(full);
  const cols = head.columnCount ?? rangeCols(full);
  const max = Math.max(1, opts.maxCells);
  let fetch = full;
  let truncated = false;
  if (rows * cols > max) {
    const keepCols = Math.min(cols, max);
    const keepRows = Math.max(1, Math.min(rows, Math.floor(max / keepCols)));
    fetch = { c1: full.c1, r1: full.r1, c2: full.c1 + keepCols - 1, r2: full.r1 + keepRows - 1 };
    truncated = true;
  }
  const body = await graphJson<GraphRange>(creds, `${rangePath(t, s, fetch)}?$select=${sel}`);
  const values = body.values ?? [];
  return {
    sheet: s,
    address: head.address ?? formatA1(full),
    rowCount: rows,
    columnCount: cols,
    returnedRows: values.length,
    returnedColumns: values[0]?.length ?? 0,
    truncated,
    values,
    ...(opts.formulas ? { formulas: body.formulas ?? [] } : {}),
  };
}

/** Writes values to exactly the given address; the grid must match the address's size. */
export async function writeRange(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  address: string,
  values: unknown,
  maxCells: number,
): Promise<GraphRange> {
  const s = assertSheetName(sheet);
  const r = parseA1(address);
  const grid = assertGrid(values, maxCells);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (grid.length !== rangeRows(r) || grid[0]!.length !== rangeCols(r)) {
    throw new SafetyError(
      `values are ${grid.length}x${
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        grid[0]!.length
      } but ${formatA1(r)} is ${rangeRows(r)}x${rangeCols(r)} (rows x columns); they must match`,
    );
  }
  await openWorkbook(creds, t);
  return graphJson<GraphRange>(creds, rangePath(t, s, r), jsonInit('PATCH', { values: grid }));
}

/**
 * Appends rows under the sheet's used range (first column of that range; row 1 of column A on an
 * empty sheet), or to a named table through tables/{name}/rows/add, which grows the table.
 */
export async function appendRows(
  creds: TenantCreds,
  t: WorkbookTarget,
  target: { sheet?: string | null; table?: string | null },
  values: unknown,
  maxCells: number,
): Promise<{ address: string; rows: number; table?: string }> {
  const grid = assertGrid(values, maxCells);
  const table = (target.table ?? '').trim();
  if (table) {
    if (!/^[A-Za-z_][A-Za-z0-9_.]{0,254}$/.test(table))
      throw new SafetyError(`table '${table}' is not a valid Excel table name`);
    await openWorkbook(creds, t);
    const res = await graphJson<{ index?: number }>(
      creds,
      `${wbBase(t)}/tables('${encodeURIComponent(table)}')/rows/add`,
      jsonInit('POST', { index: null, values: grid }),
    );
    return {
      address: `table ${table}${res?.index != null ? ` (first new row index ${res.index})` : ''}`,
      rows: grid.length,
      table,
    };
  }
  const s = assertSheetName(target.sheet ?? '', 'sheet (or table)');
  await openWorkbook(creds, t);
  const used = await graphJson<GraphRange>(
    creds,
    `${rangePath(t, s, null)}?$select=address,rowCount,columnCount`,
  );
  const u = parseA1(used.address ?? 'A1', true);
  let empty = false;
  if ((used.rowCount ?? 1) === 1 && (used.columnCount ?? 1) === 1) {
    const cell = await graphJson<GraphRange>(creds, `${rangePath(t, s, u)}?$select=values`);
    const v = cell.values?.[0]?.[0];
    empty = v === '' || v == null;
  }
  const startRow = empty ? u.r1 : u.r2 + 1;
  const startCol = u.c1;
  const dest: A1Range = {
    c1: startCol,
    r1: startRow,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    c2: startCol + grid[0]!.length - 1,
    r2: startRow + grid.length - 1,
  };
  if (dest.r2 > MAX_ROW || dest.c2 > MAX_COL)
    throw new SafetyError('the appended rows would run past the end of the sheet');
  await graphJson(creds, rangePath(t, s, dest), jsonInit('PATCH', { values: grid }));
  return { address: formatA1(dest), rows: grid.length };
}

export type ClearApplyTo = 'contents' | 'formats' | 'all';

export async function clearRange(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  address: string,
  applyTo: ClearApplyTo = 'contents',
): Promise<void> {
  const s = assertSheetName(sheet);
  const r = parseA1(address);
  const map: Record<ClearApplyTo, string> = {
    contents: 'Contents',
    formats: 'Formats',
    all: 'All',
  };
  const apply = map[applyTo];
  if (!apply) throw new SafetyError('apply_to must be contents, formats or all');
  await openWorkbook(creds, t);
  await graphJson(creds, `${rangePath(t, s, r)}/clear`, jsonInit('POST', { applyTo: apply }));
}

export type InsertDeleteShift = 'down' | 'right' | 'up' | 'left';

/**
 * Inserts or deletes cells, rows or columns. Whole rows (2:5) default to shift down / up and whole
 * columns (B:C) to right / left; a block of cells needs shift. Insert shifts down|right, delete
 * shifts up|left.
 */
export async function insertDeleteRange(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  address: string,
  action: 'insert' | 'delete',
  shift?: InsertDeleteShift | null,
): Promise<{ address: string; shift: string }> {
  const s = assertSheetName(sheet);
  const r = parseA1(address);
  if (action !== 'insert' && action !== 'delete')
    throw new SafetyError('action must be insert or delete');
  const shape = addressShape(address);
  let sh = shift ?? null;
  if (!sh) {
    if (shape === 'rows') sh = action === 'insert' ? 'down' : 'up';
    else if (shape === 'columns') sh = action === 'insert' ? 'right' : 'left';
    else
      throw new SafetyError(
        `shift is required for a block of cells (${action === 'insert' ? 'down or right' : 'up or left'})`,
      );
  }
  const allowed = action === 'insert' ? ['down', 'right'] : ['up', 'left'];
  if (!allowed.includes(sh))
    throw new SafetyError(`${action} shifts ${allowed.join(' or ')}, not ${sh}`);
  await openWorkbook(creds, t);
  const graphShift = sh.charAt(0).toUpperCase() + sh.slice(1);
  await graphJson(
    creds,
    `${rangePath(t, s, r)}/${action}`,
    jsonInit('POST', { shift: graphShift }),
  );
  return { address: formatA1(r), shift: sh };
}

export type RangeFormat = {
  bold?: boolean;
  italic?: boolean;
  fontColor?: string;
  fillColor?: string;
  numberFormat?: string;
  autofitColumns?: boolean;
};

const COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

/** The safe formatting subset: bold, italic, font and fill colour (#RRGGBB), one number format, column autofit. */
export async function formatRange(
  creds: TenantCreds,
  t: WorkbookTarget,
  sheet: string,
  address: string,
  fmt: RangeFormat,
  maxCells: number,
): Promise<string[]> {
  const s = assertSheetName(sheet);
  const r = parseA1(address);
  for (const [k, v] of [
    ['font_color', fmt.fontColor],
    ['fill_color', fmt.fillColor],
  ] as const) {
    if (v != null && !COLOR_RE.test(v)) throw new SafetyError(`${k} must be a #RRGGBB colour`);
  }
  if (
    fmt.numberFormat != null &&
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control character is intentional in this pattern
    (fmt.numberFormat.length > 100 || /[\u0000-\u001f]/.test(fmt.numberFormat))
  ) {
    throw new SafetyError('number_format must be at most 100 characters');
  }
  if (fmt.numberFormat != null && rangeRows(r) * rangeCols(r) > maxCells) {
    throw new SafetyError(
      `number_format needs one entry per cell and ${formatA1(r)} is over the ${maxCells}-cell cap; use a smaller range`,
    );
  }
  const font: Record<string, unknown> = {};
  if (fmt.bold != null) font.bold = fmt.bold;
  if (fmt.italic != null) font.italic = fmt.italic;
  if (fmt.fontColor != null) font.color = fmt.fontColor;
  const done: string[] = [];
  if (
    !Object.keys(font).length &&
    fmt.fillColor == null &&
    fmt.numberFormat == null &&
    !fmt.autofitColumns
  ) {
    throw new SafetyError(
      'nothing to format: set bold, italic, font_color, fill_color, number_format or autofit_columns',
    );
  }
  await openWorkbook(creds, t);
  const base = rangePath(t, s, r);
  if (Object.keys(font).length) {
    await graphJson(creds, `${base}/format/font`, jsonInit('PATCH', font));
    done.push(...Object.keys(font).map((k) => `font.${k}`));
  }
  if (fmt.fillColor != null) {
    await graphJson(creds, `${base}/format/fill`, jsonInit('PATCH', { color: fmt.fillColor }));
    done.push('fill.color');
  }
  if (fmt.numberFormat != null) {
    const grid = Array.from({ length: rangeRows(r) }, () =>
      Array.from({ length: rangeCols(r) }, () => fmt.numberFormat),
    );
    await graphJson(creds, base, jsonInit('PATCH', { numberFormat: grid }));
    done.push('numberFormat');
  }
  if (fmt.autofitColumns) {
    await graphJson(creds, `${base}/format/autofitColumns`, { method: 'POST' });
    done.push('autofitColumns');
  }
  return done;
}
