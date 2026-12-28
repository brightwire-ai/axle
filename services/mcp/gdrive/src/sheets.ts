/**
 * Google Sheets for mcp-gdrive (Google Workspace parity plan GW06, decision GW-D1: same server, same identity,
 * same folder allowlist and credentials as Drive and Docs).
 *
 * Every tool proves the spreadsheet is inside the tenant's FOLDER_ALLOWLIST subtree (assertWithinAllowlist, as
 * gdrive_get_doc does) before any Sheets call; new spreadsheets are created through Drive in an allowlisted
 * folder, so they are in scope from birth. Ranges are A1 notation validated here; values are written with
 * valueInputOption USER_ENTERED (formulas pass through as strings). GDRIVE_MAX_CELLS bounds every read and write.
 * gdrive_sheet_update (spoke document capabilities, Casey 2026-10-08) changes structure and formatting in one
 * atomic batchUpdate: clear ranges, insert or delete rows and columns, add, rename or delete tabs (never the
 * last one, and only with the tab's exact title repeated), format, find and replace, sort and freeze. Deleted
 * cells and tabs come back from the spreadsheet's version history, not from Trash. gdrive_sheet_create may
 * add the tenant's optional default domain share after the spreadsheet exists; nothing here grants any other
 * permission. The writes kill switch (GDRIVE_WRITES_ENABLED) is checked by the server.
 */
import {
  applyDefaultShare,
  assertFolder,
  assertWithinAllowlist,
  type DriveFile,
  type DriveOptions,
  driveJson,
  googleFetch,
  withDefaultShare,
} from './drive.js';
import { assertDriveId, assertName, SafetyError } from './policy.js';
import type { TenantCreds } from './tenants.js';

export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const RENDER_OPTIONS = new Set(['FORMATTED_VALUE', 'UNFORMATTED_VALUE', 'FORMULA']);
const MAX_TABS = 50;

export type Cell = string | number | boolean | null;

// ─── A1 ranges ───────────────────────────────────────────────────────────────

/** Column letters to a 1-based number (A=1, Z=26, AA=27). */
function colNumber(letters: string): number {
  let n = 0;
  for (const c of letters.toUpperCase()) n = n * 26 + (c.charCodeAt(0) - 64);
  return n;
}

const SHEET_NAME = "(?:'(?:[^']|'')+'|[A-Za-z0-9_][A-Za-z0-9_ .-]{0,99})";
const CELL = '([A-Za-z]{1,3})?([1-9][0-9]{0,6})?';
const A1_RE = new RegExp(`^(?:(${SHEET_NAME})!)?${CELL}(?::${CELL})?$`);
const SHEET_ONLY_RE = new RegExp(`^${SHEET_NAME}$`);

export interface A1 {
  range: string;
  /** Rows x columns when both corners are fully specified; null for open ranges (A:C, 1:5, a whole tab). */
  area: number | null;
}

/** Validate an A1 range ("Budget!A1:C10", "'Q3 plan'!B:B", "A1", "Budget"); refuse anything else. */
export function parseA1(raw: unknown, field = 'range'): A1 {
  const range = typeof raw === 'string' ? raw.trim() : '';
  if (!range) throw new SafetyError(`${field} is required (A1 notation, e.g. Sheet1!A1:C10)`);
  if (range.length > 200) throw new SafetyError(`${field} is longer than 200 characters`);
  if (SHEET_ONLY_RE.test(range) && !/^[A-Za-z]{1,3}[1-9][0-9]{0,6}$/.test(range))
    return { range, area: null };
  const m = range.match(A1_RE);
  if (!m || (!m[2] && !m[3]))
    throw new SafetyError(
      `${field} '${range.slice(0, 60)}' is not an A1 range (e.g. Sheet1!A1:C10, Sheet1!A:C, 'My tab'!B2)`,
    );
  const [, , c1, r1, c2, r2] = m;
  const colon = range.includes(':');
  if (colon && !c2 && !r2)
    throw new SafetyError(`${field} '${range.slice(0, 60)}' has an empty end cell`);
  if (!colon) return { range, area: c1 && r1 ? 1 : null };
  if (c1 && r1 && c2 && r2) {
    const rows = Math.abs(Number(r2) - Number(r1)) + 1;
    const cols = Math.abs(colNumber(c2) - colNumber(c1)) + 1;
    return { range, area: rows * cols };
  }
  return { range, area: null };
}

/** values[][]: a non-empty array of rows of scalar cells, at most GDRIVE_MAX_CELLS cells. */
export function assertValues(raw: unknown, maxCells: number, field = 'values'): Cell[][] {
  if (!Array.isArray(raw) || !raw.length)
    throw new SafetyError(`${field} must be a non-empty array of rows`);
  let cells = 0;
  const rows = raw.map((row, i) => {
    if (!Array.isArray(row)) throw new SafetyError(`${field}[${i}] must be an array of cells`);
    return row.map((c, j) => {
      if (c === null || typeof c === 'string' || typeof c === 'number' || typeof c === 'boolean') {
        if (typeof c === 'number' && !Number.isFinite(c))
          throw new SafetyError(`${field}[${i}][${j}] must be a finite number`);
        if (typeof c === 'string' && c.length > 50_000)
          throw new SafetyError(
            `${field}[${i}][${j}] is longer than 50000 characters (the Sheets cell limit)`,
          );
        cells++;
        return c;
      }
      throw new SafetyError(`${field}[${i}][${j}] must be a string, number, boolean or null`);
    });
  });
  if (cells > maxCells)
    throw new SafetyError(`${field} has ${cells} cells, over GDRIVE_MAX_CELLS (${maxCells})`);
  return rows;
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

async function sheetsJson<T>(
  creds: TenantCreds,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  params: Record<string, string>,
  body: unknown,
  opts: DriveOptions,
): Promise<T> {
  const qs = new URLSearchParams(params).toString();
  const url = `${opts.sheetsApiBase}${path}${qs ? `?${qs}` : ''}`;
  const step = `Sheets ${method} ${path.replace(/\/spreadsheets\/[A-Za-z0-9_-]{6,}/, '/spreadsheets/<id>').replace(/\/values\/[^:?]+/, '/values/<range>')}`;
  const res = await googleFetch(
    creds,
    step,
    url,
    {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    },
    opts,
  );
  return (await res.json()) as T;
}

async function assertSpreadsheet(creds: TenantCreds, id: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, assertDriveId(id, 'spreadsheetId'), opts);
  if (meta.mimeType !== SHEET_MIME)
    throw new SafetyError(`'${meta.id}' is not a Google Sheet (${meta.mimeType})`);
  return meta;
}

const valuesPath = (id: string, range: string, suffix = '') =>
  `/spreadsheets/${encodeURIComponent(id)}/values/${encodeURIComponent(range)}${suffix}`;

interface SheetProps {
  sheetId: number;
  title: string;
  index?: number;
  gridProperties?: { rowCount?: number; columnCount?: number };
}

// ─── Tools ───────────────────────────────────────────────────────────────────

export async function sheetCreate(
  creds: TenantCreds,
  args: { folderId: string; title: string; sheets?: unknown },
  opts: DriveOptions,
) {
  const title = assertName(args.title, 'title');
  const tabs = parseTabs(args.sheets, opts.maxCells);
  const folder = await assertFolder(creds, args.folderId, opts, 'folderId');
  const created = await driveJson<DriveFile>(
    creds,
    'POST',
    '/files',
    { fields: 'id,name,mimeType,parents,webViewLink' },
    { name: title, mimeType: SHEET_MIME, parents: [folder.id] },
    opts,
  );
  if (tabs.length) {
    // A new spreadsheet has one tab (sheetId 0): rename it to the first title, add the others.
    const requests: unknown[] = [
      {
        updateSheetProperties: {
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          properties: { sheetId: 0, title: tabs[0]!.title },
          fields: 'title',
        },
      },
    ];
    for (const t of tabs.slice(1)) requests.push({ addSheet: { properties: { title: t.title } } });
    await sheetsJson(
      creds,
      'POST',
      `/spreadsheets/${encodeURIComponent(created.id)}:batchUpdate`,
      {},
      { requests },
      opts,
    );
    const data = tabs
      .filter((t) => t.header.length)
      .map((t) => ({ range: `${quoteSheet(t.title)}!A1`, values: [t.header] }));
    if (data.length)
      await sheetsJson(
        creds,
        'POST',
        `/spreadsheets/${encodeURIComponent(created.id)}/values:batchUpdate`,
        {},
        { valueInputOption: 'USER_ENTERED', data },
        opts,
      );
  }
  const share = await applyDefaultShare(creds, created.id, opts);
  return withDefaultShare(
    {
      id: created.id,
      name: created.name,
      mimeType: created.mimeType,
      folderId: folder.id,
      webViewLink: created.webViewLink,
      sheets: tabs.map((t) => t.title),
    },
    share,
  );
}

function parseTabs(raw: unknown, maxCells: number): { title: string; header: Cell[] }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new SafetyError('sheets must be an array of {title, header[]}');
  if (raw.length > MAX_TABS) throw new SafetyError(`at most ${MAX_TABS} sheets`);
  const seen = new Set<string>();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return raw.map((t: any, i) => {
    const title = assertName(t?.title, `sheets[${i}].title`);
    if (title.length > 100)
      throw new SafetyError(`sheets[${i}].title is longer than 100 characters`);
    if (/[[\]*?:]/.test(title))
      throw new SafetyError(`sheets[${i}].title must not contain [ ] * ? :`);
    if (seen.has(title.toLowerCase()))
      throw new SafetyError(`sheets[${i}].title '${title}' is repeated`);
    seen.add(title.toLowerCase());
    const header =
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      t?.header === undefined ? [] : assertValues([t.header], maxCells, `sheets[${i}].header`)[0]!;
    return { title, header };
  });
}

/** A sheet name in A1 notation: quoted unless it is a plain word. */
export function quoteSheet(title: string): string {
  return /^[A-Za-z0-9_]+$/.test(title) ? title : `'${title.replace(/'/g, "''")}'`;
}

export async function sheetRead(
  creds: TenantCreds,
  args: { spreadsheetId: string; range?: string; valueRenderOption?: string },
  opts: DriveOptions,
) {
  const meta = await assertSpreadsheet(creds, args.spreadsheetId, opts);
  const base = { id: meta.id, name: meta.name, webViewLink: meta.webViewLink };
  if (args.range === undefined || args.range === '') {
    // No range: the tabs, so the caller can pick one.
    const s = await sheetsJson<{
      properties?: { title?: string };
      sheets?: { properties: SheetProps }[];
    }>(
      creds,
      'GET',
      `/spreadsheets/${encodeURIComponent(meta.id)}`,
      { fields: 'properties.title,sheets.properties' },
      undefined,
      opts,
    );
    return {
      ...base,
      sheets: (s.sheets ?? []).map((x) => ({
        sheetId: x.properties.sheetId,
        title: x.properties.title,
        rows: x.properties.gridProperties?.rowCount,
        columns: x.properties.gridProperties?.columnCount,
      })),
    };
  }
  const a1 = parseA1(args.range);
  if (a1.area !== null && a1.area > opts.maxCells)
    throw new SafetyError(
      `range ${a1.range} covers ${a1.area} cells, over GDRIVE_MAX_CELLS (${opts.maxCells}); read a smaller range`,
    );
  const render = args.valueRenderOption ?? 'FORMATTED_VALUE';
  if (!RENDER_OPTIONS.has(render))
    throw new SafetyError(
      'valueRenderOption must be FORMATTED_VALUE, UNFORMATTED_VALUE or FORMULA',
    );
  const v = await sheetsJson<{ range?: string; values?: Cell[][] }>(
    creds,
    'GET',
    valuesPath(meta.id, a1.range),
    { valueRenderOption: render, majorDimension: 'ROWS' },
    undefined,
    opts,
  );
  const values: Cell[][] = [];
  let cells = 0;
  let truncated = false;
  for (const row of v.values ?? []) {
    if (cells + row.length > opts.maxCells) {
      truncated = true;
      break;
    }
    values.push(row);
    cells += row.length;
  }
  return {
    ...base,
    range: v.range ?? a1.range,
    valueRenderOption: render,
    rows: values.length,
    cells,
    values,
    truncated,
  };
}

export async function sheetWrite(
  creds: TenantCreds,
  args: { spreadsheetId: string; range: string; values: unknown },
  opts: DriveOptions,
) {
  const a1 = parseA1(args.range);
  const values = assertValues(args.values, opts.maxCells);
  if (a1.area !== null && a1.area > opts.maxCells)
    throw new SafetyError(
      `range ${a1.range} covers ${a1.area} cells, over GDRIVE_MAX_CELLS (${opts.maxCells})`,
    );
  const meta = await assertSpreadsheet(creds, args.spreadsheetId, opts);
  const r = await sheetsJson<{
    updatedRange?: string;
    updatedRows?: number;
    updatedColumns?: number;
    updatedCells?: number;
  }>(
    creds,
    'PUT',
    valuesPath(meta.id, a1.range),
    { valueInputOption: 'USER_ENTERED' },
    { range: a1.range, majorDimension: 'ROWS', values },
    opts,
  );
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    updatedRange: r.updatedRange,
    updatedRows: r.updatedRows,
    updatedColumns: r.updatedColumns,
    updatedCells: r.updatedCells,
  };
}

export async function sheetAppend(
  creds: TenantCreds,
  args: { spreadsheetId: string; range: string; values: unknown },
  opts: DriveOptions,
) {
  const a1 = parseA1(args.range);
  const values = assertValues(args.values, opts.maxCells);
  const meta = await assertSpreadsheet(creds, args.spreadsheetId, opts);
  const r = await sheetsJson<{
    tableRange?: string;
    updates?: { updatedRange?: string; updatedRows?: number; updatedCells?: number };
  }>(
    creds,
    'POST',
    valuesPath(meta.id, a1.range, ':append'),
    { valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' },
    { range: a1.range, majorDimension: 'ROWS', values },
    opts,
  );
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    tableRange: r.tableRange,
    updatedRange: r.updates?.updatedRange,
    updatedRows: r.updates?.updatedRows,
    updatedCells: r.updates?.updatedCells,
  };
}

export async function sheetAdd(
  creds: TenantCreds,
  args: { spreadsheetId: string; title: string; header?: unknown },
  opts: DriveOptions,
) {
  const [tab] = parseTabs([{ title: args.title, header: args.header }], opts.maxCells);
  const meta = await assertSpreadsheet(creds, args.spreadsheetId, opts);
  const r = await sheetsJson<{ replies?: { addSheet?: { properties?: SheetProps } }[] }>(
    creds,
    'POST',
    `/spreadsheets/${encodeURIComponent(meta.id)}:batchUpdate`,
    {},
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    { requests: [{ addSheet: { properties: { title: tab!.title } } }] },
    opts,
  );
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  if (tab!.header.length) {
    await sheetsJson(
      creds,
      'PUT',
      valuesPath(
        meta.id,
        `${
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          quoteSheet(tab!.title)
        }!A1`,
      ),
      { valueInputOption: 'USER_ENTERED' },
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      { majorDimension: 'ROWS', values: [tab!.header] },
      opts,
    );
  }
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    sheetId: r.replies?.[0]?.addSheet?.properties?.sheetId,
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    title: tab!.title,
  };
}

/** Metadata of any file inside the allowlist (no content bytes; gdrive_get_doc reads text). */
export async function getFile(creds: TenantCreds, fileId: string, opts: DriveOptions) {
  const meta = await assertWithinAllowlist(creds, fileId, opts);
  const out: Record<string, unknown> = {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    isFolder: meta.mimeType === 'application/vnd.google-apps.folder',
    parents: meta.parents ?? [],
    allowedRoot: meta.allowedRoot,
  };
  if (meta.modifiedTime) out.modifiedTime = meta.modifiedTime;
  if (meta.webViewLink) out.webViewLink = meta.webViewLink;
  if (meta.size !== undefined) out.size = Number(meta.size);
  return out;
}

// ─── Structural updates ──────────────────────────────────────────────────────

interface GridRange {
  sheetId: number;
  startRowIndex?: number;
  endRowIndex?: number;
  startColumnIndex?: number;
  endColumnIndex?: number;
}

function unquoteSheet(name: string): string {
  return name.startsWith("'") ? name.slice(1, -1).replace(/''/g, "'") : name;
}

function findTab(tabs: SheetProps[], title: string | undefined, field: string): SheetProps {
  if (title === undefined || title === '') {
    if (!tabs.length) throw new SafetyError('the spreadsheet has no tabs');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    return tabs[0]!;
  }
  const want = unquoteSheet(String(title).trim());
  const hit =
    tabs.find((t) => t.title === want) ??
    tabs.find((t) => t.title.toLowerCase() === want.toLowerCase());
  if (!hit)
    throw new SafetyError(
      `${field}: no tab named '${want.slice(0, 80)}' (tabs: ${tabs
        .map((t) => t.title)
        .join(', ')
        .slice(0, 300)})`,
    );
  return hit;
}

/** A1 range -> Sheets GridRange (0-based, end exclusive); open ends stay open. */
export function toGridRange(raw: unknown, tabs: SheetProps[], field = 'range'): GridRange {
  const a1 = parseA1(raw, field);
  const bang = a1.range.lastIndexOf('!');
  let sheetPart: string | undefined;
  let cells = a1.range;
  if (bang >= 0) {
    sheetPart = a1.range.slice(0, bang);
    cells = a1.range.slice(bang + 1);
  } else if (
    !/^[A-Za-z]{0,3}[0-9]{0,7}(:[A-Za-z]{0,3}[0-9]{0,7})?$/.test(a1.range) ||
    tabs.some((t) => t.title === a1.range)
  ) {
    sheetPart = a1.range;
    cells = '';
  }
  const tab = findTab(tabs, sheetPart, field);
  const g: GridRange = { sheetId: tab.sheetId };
  if (!cells) return g;
  const [a, b] = cells.split(':');
  const corner = (c: string) => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const m = c.match(/^([A-Za-z]{0,3})([0-9]{0,7})$/)!;
    return {
      col: m[1] ? colNumber(m[1]) - 1 : undefined,
      row: m[2] ? Number(m[2]) - 1 : undefined,
    };
  };
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const s = corner(a!);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const e = corner(b ?? a!);
  if (s.row !== undefined) g.startRowIndex = Math.min(s.row, e.row ?? s.row);
  if (e.row !== undefined) g.endRowIndex = Math.max(s.row ?? e.row, e.row) + 1;
  if (s.col !== undefined) g.startColumnIndex = Math.min(s.col, e.col ?? s.col);
  if (e.col !== undefined) g.endColumnIndex = Math.max(s.col ?? e.col, e.col) + 1;
  return g;
}

function positiveInt(raw: unknown, field: string, max = 1_000_000): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max)
    throw new SafetyError(`${field} must be a whole number from 1 to ${max}`);
  return n;
}

/** Column as a letter (C) or a 1-based number (3) -> 0-based index. */
function columnIndex(raw: unknown, field: string): number {
  if (typeof raw === 'string' && /^[A-Za-z]{1,3}$/.test(raw.trim()))
    return colNumber(raw.trim()) - 1;
  return positiveInt(raw, field, 18_278) - 1;
}

function color(raw: unknown, field: string): { red: number; green: number; blue: number } {
  const m = typeof raw === 'string' ? raw.trim().match(/^#?([0-9a-f]{6})$/i) : null;
  if (!m) throw new SafetyError(`${field} must be a hex color like #1F4E79`);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const n = parseInt(m[1]!, 16);
  return { red: ((n >> 16) & 255) / 255, green: ((n >> 8) & 255) / 255, blue: (n & 255) / 255 };
}

const NUMBER_FORMATS = new Set([
  'NUMBER',
  'CURRENCY',
  'PERCENT',
  'DATE',
  'TIME',
  'DATE_TIME',
  'SCIENTIFIC',
  'TEXT',
]);
const H_ALIGN = new Set(['LEFT', 'CENTER', 'RIGHT']);

export interface SheetOperation {
  op: string;
  [k: string]: unknown;
}

/** Build the batchUpdate requests for the operations, validating everything before any Sheets write. */
export function sheetRequests(
  ops: unknown,
  tabs: SheetProps[],
  opts: DriveOptions,
): { requests: unknown[]; summary: string[] } {
  if (!Array.isArray(ops) || !ops.length)
    throw new SafetyError('operations must be a non-empty list');
  if (ops.length > opts.maxOperations)
    throw new SafetyError(
      `at most ${opts.maxOperations} operations per call (GDRIVE_MAX_OPERATIONS)`,
    );
  const requests: unknown[] = [];
  const summary: string[] = [];
  let remainingTabs = tabs.length;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ops.forEach((raw: any, i: number) => {
    const f = (k: string) => `operations[${i}].${k}`;
    const op = String(raw?.op ?? '');
    switch (op) {
      case 'clear': {
        const g = toGridRange(raw.range, tabs, f('range'));
        const what = raw.what ?? 'values';
        const fields =
          what === 'values'
            ? 'userEnteredValue'
            : what === 'formats'
              ? 'userEnteredFormat'
              : what === 'all'
                ? 'userEnteredValue,userEnteredFormat,note'
                : null;
        if (!fields) throw new SafetyError(`${f('what')} must be values, formats or all`);
        requests.push({ updateCells: { range: g, fields } });
        summary.push(`clear ${what} ${raw.range}`);
        break;
      }
      case 'insert_rows':
      case 'delete_rows':
      case 'insert_columns':
      case 'delete_columns': {
        const tab = findTab(tabs, raw.sheet, f('sheet'));
        const rows = op.endsWith('rows');
        const at = rows ? positiveInt(raw.at, f('at')) - 1 : columnIndex(raw.at, f('at'));
        const count = positiveInt(raw.count ?? 1, f('count'), 10_000);
        const range = {
          sheetId: tab.sheetId,
          dimension: rows ? 'ROWS' : 'COLUMNS',
          startIndex: at,
          endIndex: at + count,
        };
        requests.push(
          op.startsWith('insert')
            ? { insertDimension: { range, inheritFromBefore: at > 0 } }
            : { deleteDimension: { range } },
        );
        summary.push(`${op} ${tab.title} at ${raw.at} x${count}`);
        break;
      }
      case 'add_tab': {
        const [t] = parseTabs([{ title: raw.title }], opts.maxCells);
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        if (tabs.some((x) => x.title.toLowerCase() === t!.title.toLowerCase()))
          throw new SafetyError(
            `${f('title')}: a tab named '${
              // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
              t!.title
            }' exists`,
          );
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        requests.push({ addSheet: { properties: { title: t!.title } } });
        remainingTabs++;
        summary.push(
          `add tab ${
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            t!.title
          }`,
        );
        break;
      }
      case 'rename_tab': {
        const tab = findTab(tabs, raw.sheet, f('sheet'));
        const [t] = parseTabs([{ title: raw.title }], opts.maxCells);
        requests.push({
          updateSheetProperties: {
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            properties: { sheetId: tab.sheetId, title: t!.title },
            fields: 'title',
          },
        });
        summary.push(
          `rename tab ${tab.title} -> ${
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            t!.title
          }`,
        );
        break;
      }
      case 'delete_tab': {
        const tab = findTab(tabs, raw.sheet, f('sheet'));
        if (String(raw.confirmTitle ?? '').trim() !== tab.title)
          throw new SafetyError(
            `${f('confirmTitle')} must repeat the tab's exact title '${tab.title}'; nothing was changed`,
          );
        if (remainingTabs <= 1)
          throw new SafetyError(
            'delete_tab refused: a spreadsheet keeps at least one tab (trash the whole file with gdrive_trash instead)',
          );
        requests.push({ deleteSheet: { sheetId: tab.sheetId } });
        remainingTabs--;
        summary.push(`delete tab ${tab.title}`);
        break;
      }
      case 'format': {
        const g = toGridRange(raw.range, tabs, f('range'));
        const fmt: Record<string, unknown> = {};
        const text: Record<string, unknown> = {};
        const fields: string[] = [];
        if (raw.bold !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (text.bold = Boolean(raw.bold)), fields.push('userEnteredFormat.textFormat.bold');
        if (raw.italic !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (text.italic = Boolean(raw.italic)), fields.push('userEnteredFormat.textFormat.italic');
        if (raw.fontColor !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (text.foregroundColor = color(raw.fontColor, f('fontColor'))),
            fields.push('userEnteredFormat.textFormat.foregroundColor');
        if (Object.keys(text).length) fmt.textFormat = text;
        if (raw.backgroundColor !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (fmt.backgroundColor = color(raw.backgroundColor, f('backgroundColor'))),
            fields.push('userEnteredFormat.backgroundColor');
        if (raw.numberFormat !== undefined) {
          const type = String(raw.numberFormat?.type ?? '').toUpperCase();
          if (!NUMBER_FORMATS.has(type))
            throw new SafetyError(
              `${f('numberFormat.type')} must be one of ${[...NUMBER_FORMATS].join(', ')}`,
            );
          fmt.numberFormat = {
            type,
            ...(raw.numberFormat?.pattern
              ? { pattern: String(raw.numberFormat.pattern).slice(0, 100) }
              : {}),
          };
          fields.push('userEnteredFormat.numberFormat');
        }
        if (raw.align !== undefined) {
          const a = String(raw.align).toUpperCase();
          if (!H_ALIGN.has(a)) throw new SafetyError(`${f('align')} must be left, center or right`);
          fmt.horizontalAlignment = a;
          fields.push('userEnteredFormat.horizontalAlignment');
        }
        if (raw.wrap !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (fmt.wrapStrategy = raw.wrap ? 'WRAP' : 'OVERFLOW_CELL'),
            fields.push('userEnteredFormat.wrapStrategy');
        if (!fields.length)
          throw new SafetyError(
            `operations[${i}] format needs at least one of bold, italic, fontColor, backgroundColor, numberFormat, align, wrap`,
          );
        requests.push({
          repeatCell: { range: g, cell: { userEnteredFormat: fmt }, fields: fields.join(',') },
        });
        summary.push(`format ${raw.range}`);
        break;
      }
      case 'find_replace': {
        const find = typeof raw.find === 'string' ? raw.find : '';
        if (!find) throw new SafetyError(`${f('find')} is required`);
        if (typeof raw.replace !== 'string')
          throw new SafetyError(`${f('replace')} is required ('' clears the matched text)`);
        const scope = raw.sheet
          ? { sheetId: findTab(tabs, raw.sheet, f('sheet')).sheetId }
          : { allSheets: true };
        requests.push({
          findReplace: {
            find,
            replacement: raw.replace,
            matchCase: raw.matchCase !== false,
            matchEntireCell: Boolean(raw.matchEntireCell),
            ...scope,
          },
        });
        summary.push(`find/replace '${find.slice(0, 40)}'`);
        break;
      }
      case 'sort': {
        const g = toGridRange(raw.range, tabs, f('range'));
        const col = columnIndex(raw.column, f('column'));
        requests.push({
          sortRange: {
            range: g,
            sortSpecs: [
              { dimensionIndex: col, sortOrder: raw.descending ? 'DESCENDING' : 'ASCENDING' },
            ],
          },
        });
        summary.push(`sort ${raw.range} by ${raw.column}`);
        break;
      }
      case 'freeze': {
        const tab = findTab(tabs, raw.sheet, f('sheet'));
        const rows = raw.rows === undefined ? undefined : Number(raw.rows);
        const cols = raw.columns === undefined ? undefined : Number(raw.columns);
        if (
          (rows !== undefined && (!Number.isInteger(rows) || rows < 0 || rows > 100)) ||
          (cols !== undefined && (!Number.isInteger(cols) || cols < 0 || cols > 26))
        ) {
          throw new SafetyError(`operations[${i}] freeze takes rows 0-100 and columns 0-26`);
        }
        const gp: Record<string, number> = {};
        const fields: string[] = [];
        if (rows !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (gp.frozenRowCount = rows), fields.push('gridProperties.frozenRowCount');
        if (cols !== undefined)
          // biome-ignore lint/complexity/noCommaOperator: comma expression keeps the existing evaluation order
          (gp.frozenColumnCount = cols), fields.push('gridProperties.frozenColumnCount');
        if (!fields.length) throw new SafetyError(`operations[${i}] freeze needs rows or columns`);
        requests.push({
          updateSheetProperties: {
            properties: { sheetId: tab.sheetId, gridProperties: gp },
            fields: fields.join(','),
          },
        });
        summary.push(`freeze ${tab.title}`);
        break;
      }
      case 'auto_resize': {
        const tab = findTab(tabs, raw.sheet, f('sheet'));
        const from = columnIndex(raw.from ?? 'A', f('from'));
        const to = columnIndex(raw.to ?? raw.from ?? 'Z', f('to'));
        requests.push({
          autoResizeDimensions: {
            dimensions: {
              sheetId: tab.sheetId,
              dimension: 'COLUMNS',
              startIndex: Math.min(from, to),
              endIndex: Math.max(from, to) + 1,
            },
          },
        });
        summary.push(`auto-resize ${tab.title}`);
        break;
      }
      default:
        throw new SafetyError(
          `operations[${i}].op '${op.slice(0, 40)}' is not one of clear, insert_rows, delete_rows, insert_columns, delete_columns, add_tab, rename_tab, delete_tab, format, find_replace, sort, freeze, auto_resize`,
        );
    }
  });
  return { requests, summary };
}

export async function sheetUpdate(
  creds: TenantCreds,
  args: { spreadsheetId: string; operations: unknown },
  opts: DriveOptions,
) {
  const meta = await assertSpreadsheet(creds, args.spreadsheetId, opts);
  const s = await sheetsJson<{ sheets?: { properties: SheetProps }[] }>(
    creds,
    'GET',
    `/spreadsheets/${encodeURIComponent(meta.id)}`,
    { fields: 'sheets.properties' },
    undefined,
    opts,
  );
  const tabs = (s.sheets ?? []).map((x) => x.properties);
  const { requests, summary } = sheetRequests(args.operations, tabs, opts);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const r = await sheetsJson<{ replies?: any[] }>(
    creds,
    'POST',
    `/spreadsheets/${encodeURIComponent(meta.id)}:batchUpdate`,
    {},
    { requests },
    opts,
  );
  const replaced = (r.replies ?? [])
    .map((x) => x?.findReplace?.occurrencesChanged)
    .filter((n) => typeof n === 'number');
  return {
    id: meta.id,
    name: meta.name,
    webViewLink: meta.webViewLink,
    applied: summary,
    ...(replaced.length ? { occurrencesChanged: replaced.reduce((a, b) => a + b, 0) } : {}),
    note: 'Applied as one atomic change; File > Version history in the spreadsheet restores an earlier state.',
  };
}
