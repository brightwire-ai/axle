/**
 * Excel workbook tools (src/workbook.ts) through the registered MCP tools, stubbed Graph:
 * every tool runs the item gate first (site allowlist), refuses a non-.xlsx file and, for
 * writes, a closed kill switch before any workbook call; reads are capped at the cell cap;
 * write dimensions must match the address; a sheet delete needs confirm_name and never takes
 * the last sheet.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache, SafetyError } from '../graph.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import { addressShape, assertGrid, assertSheetName, formatA1, parseA1 } from '../workbook.js';

const realFetch = globalThis.fetch;
// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type Call = { method: string; path: string; body: any };
let calls: Call[];
let sheets: Array<{ id: string; name: string; position: number; visibility: string }>;
const used: Record<string, string> = {};

function tool(
  name: string,
  opts: { writes?: boolean; allowlist?: string; maxExcelCells?: number } = {},
) {
  const env: Record<string, string> = {
    MSFT__ALPHA__TENANT_ID: 'tid',
    MSFT__ALPHA__CLIENT_ID: 'cid',
    MSFT__ALPHA__CLIENT_SECRET: 'sec',
  };
  if (opts.allowlist) env.MSFT__ALPHA__SITE_ALLOWLIST = opts.allowlist;
  const mcp = buildMcpServer('alpha', {
    resolver: new TenantResolver(new EnvCredSource(env)),
    sitePolicy: loadSharePointSitePolicy(
      opts.writes === false ? {} : { SHAREPOINT_WRITES_ENABLED: 'true' },
    ),
    quotas: new DailyQuotaTracker(),
    maxDownloadBytes: 1 << 20,
    maxUploadBytes: 1 << 20,
    maxExcelCells: opts.maxExcelCells,
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
  return async (args: Record<string, unknown>) => {
    const res = await mcp._registeredTools[name].handler(args, {});
    return { isError: res.isError === true, text: res.content[0].text as string };
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

/** Value of a cell in the fake grid: its own A1 name. */
function grid(address: string): string[][] {
  const r = parseA1(address, true);
  return Array.from({ length: r.r2 - r.r1 + 1 }, (_, i) =>
    Array.from({ length: r.c2 - r.c1 + 1 }, (_, j) =>
      formatA1({ c1: r.c1 + j, r1: r.r1 + i, c2: r.c1 + j, r2: r.r1 + i }),
    ),
  );
}

beforeEach(() => {
  clearTokenCache();
  calls = [];
  sheets = [
    { id: 's1', name: 'Data', position: 0, visibility: 'Visible' },
    { id: 's2', name: 'Big', position: 1, visibility: 'Visible' },
    { id: 's3', name: 'Empty', position: 2, visibility: 'Visible' },
  ];
  used.Data = 'Data!A1:C3';
  used.Big = 'Big!A1:E100';
  used.Empty = 'Empty!A1';
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  globalThis.fetch = (async (url: any, init: any = {}) => {
    const u = String(url);
    const method = (init.method ?? 'GET').toUpperCase();
    if (u.includes('login.microsoftonline.com'))
      return json(200, { access_token: 'tok', expires_in: 3600 });
    const path = decodeURIComponent(new URL(u).pathname + new URL(u).search).replace(
      /^\/v1\.0/,
      '',
    );
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (path === '/sites/S1')
      return json(200, { id: 'S1', webUrl: 'https://contoso.sharepoint.com/sites/firm' });
    if (path.startsWith('/drives/D1?')) {
      return json(200, {
        id: 'D1',
        driveType: 'documentLibrary',
        sharePointIds: {
          siteId: 'c',
          webId: 'w',
          siteUrl: 'https://contoso.sharepoint.com/sites/firm',
        },
      });
    }
    if (path === '/drives/D1/items/X1')
      return json(200, { id: 'X1', name: 'Budget.xlsx', file: {} });
    if (path === '/drives/D1/items/W1') return json(200, { id: 'W1', name: 'Memo.docx', file: {} });
    const wb = /^\/drives\/D1\/items\/X1\/workbook(.*)$/.exec(path);
    if (!wb) return json(404, { error: { message: `unmocked ${method} ${path}` } });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const rest = wb[1]!;
    if (rest.startsWith('/worksheets?') && method === 'GET') return json(200, { value: sheets });
    if (rest === '/worksheets/add' && method === 'POST')
      return json(201, { name: body.name, position: sheets.length });
    if (rest.startsWith("/tables('Log')/rows/add")) return json(201, { index: 7 });
    const ws = /^\/worksheets\('((?:[^']|'')+)'\)(.*)$/.exec(rest);
    if (!ws) return json(404, { error: { message: `unmocked ${method} ${path}` } });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const sheet = ws[1]!.replace(/''/g, "'");
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const tail = ws[2]!;
    if (tail === '' && method === 'PATCH') return json(200, { name: body.name });
    if (tail === '' && method === 'DELETE') return new Response(null, { status: 204 });
    if (tail.startsWith('/usedRange(valuesOnly=true)')) {
      const r = parseA1(used[sheet] ?? `${sheet}!A1`, true);
      return json(200, {
        address: used[sheet],
        rowCount: r.r2 - r.r1 + 1,
        columnCount: r.c2 - r.c1 + 1,
      });
    }
    const rg = /^\/range\(address='([^']+)'\)(.*)$/.exec(tail);
    if (rg) {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const addr = rg[1]!;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const after = rg[2]!;
      if (method === 'GET') {
        const r = parseA1(addr);
        const values = sheet === 'Empty' ? [['']] : grid(addr);
        return json(200, {
          address: `${sheet}!${addr}`,
          rowCount: r.r2 - r.r1 + 1,
          columnCount: r.c2 - r.c1 + 1,
          values,
          formulas: values,
        });
      }
      if (after === '' && method === 'PATCH') return json(200, { address: `${sheet}!${addr}` });
      return new Response(null, { status: 204 });
    }
    return json(404, { error: { message: `unmocked ${method} ${path}` } });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const X = { site_id: 'S1', drive_id: 'D1', item_id: 'X1' };
const workbookCalls = () => calls.filter((c) => c.path.includes('/workbook'));
const writes = () => calls.filter((c) => c.method !== 'GET');

describe('A1 helpers', () => {
  it('parses cells, blocks, whole rows and columns, and refuses names and other sheets', () => {
    assert.deepEqual(parseA1('B2'), { c1: 2, r1: 2, c2: 2, r2: 2 });
    assert.deepEqual(parseA1('$A$1:C10'), { c1: 1, r1: 1, c2: 3, r2: 10 });
    assert.deepEqual(parseA1('AA:AB').c1, 27);
    assert.equal(parseA1('2:5').r2, 5);
    assert.equal(formatA1(parseA1('C3:A1')), 'A1:C3');
    assert.equal(formatA1(parseA1('2:5')), '2:5');
    assert.equal(formatA1(parseA1('B:C')), 'B:C');
    assert.deepEqual(parseA1('Sheet 1!A1:B2', true), { c1: 1, r1: 1, c2: 2, r2: 2 });
    for (const bad of ['Sheet1!A1', 'MyName', 'A1:B2:C3', 'XFE1', 'A0', "'); DROP"])
      assert.throws(() => parseA1(bad), SafetyError, bad);
    assert.equal(addressShape('3:5'), 'rows');
    assert.equal(addressShape('B:C'), 'columns');
    assert.equal(addressShape('B2:C3'), 'cells');
  });

  it("grids must be rectangular, typed and within the cap; sheet names follow Excel's rules", () => {
    assert.throws(() => assertGrid([[1, 2], [3]], 100), /rectangular/);
    assert.throws(() => assertGrid([[{}]], 100), /strings, finite numbers/);
    assert.throws(() => assertGrid([[1, 2, 3]], 2), /over the 2-cell cap/);
    assert.deepEqual(assertGrid([['=SUM(A1:A2)', null, true]], 3), [['=SUM(A1:A2)', null, true]]);
    assert.throws(() => assertSheetName('a/b'), SafetyError);
    assert.throws(() => assertSheetName('x'.repeat(32)), SafetyError);
    assert.equal(assertSheetName(' Q3 '), 'Q3');
  });
});

describe('Excel reads', () => {
  it('list_sheets returns names, positions, visibility and used ranges', async () => {
    const r = await tool('sharepoint_excel_list_sheets')(X);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /sheets 3/);
    assert.match(r.text, /• Data position=0 visibility=Visible usedRange=Data!A1:C3/);
  });

  it('read_range returns the used range as JSON when address is omitted', async () => {
    const r = await tool('sharepoint_excel_read_range')({ ...X, sheet: 'Data' });
    assert.equal(r.isError, false, r.text);
    const j = JSON.parse(r.text);
    assert.equal(j.address, 'Data!A1:C3');
    assert.equal(j.truncated, false);
    assert.deepEqual(j.values[2], ['A3', 'B3', 'C3']);
    assert.equal(j.formulas, undefined);
    const f = JSON.parse(
      (
        await tool('sharepoint_excel_read_range')({
          ...X,
          sheet: 'Data',
          address: 'B2',
          formulas: true,
        })
      ).text,
    );
    assert.deepEqual(f.formulas, [['B2']]);
  });

  it('read_range fetches only the top-left block within the cell cap and says truncated', async () => {
    const r = await tool('sharepoint_excel_read_range', { maxExcelCells: 12 })({
      ...X,
      sheet: 'Big',
    });
    const j = JSON.parse(r.text);
    assert.equal(j.rowCount, 100);
    assert.equal(j.columnCount, 5);
    assert.equal(j.truncated, true);
    assert.equal(j.returnedRows, 2);
    assert.equal(j.returnedColumns, 5);
    assert.ok(
      calls.some((c) => c.method === 'GET' && c.path.includes("range(address='A1:E2')")),
      'only A1:E2 was fetched',
    );
    assert.equal(
      calls.some((c) => c.path.includes("range(address='A1:E100')")),
      false,
      'the full range never crossed the wire',
    );
  });

  it('refuses a non-.xlsx file before any workbook call', async () => {
    const r = await tool('sharepoint_excel_read_range')({
      site_id: 'S1',
      drive_id: 'D1',
      item_id: 'W1',
      sheet: 'Data',
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /not an \.xlsx workbook/);
    assert.deepEqual(workbookCalls(), []);
  });

  it('refuses a site outside the allowlist before any item or workbook call', async () => {
    for (const name of [
      'sharepoint_excel_list_sheets',
      'sharepoint_excel_read_range',
      'sharepoint_excel_write_range',
      'sharepoint_excel_delete_sheet',
    ]) {
      calls = [];
      const r = await tool(name, { allowlist: 'contoso.sharepoint.com:/sites/other' })({
        ...X,
        sheet: 'Data',
        address: 'A1',
        values: [[1]],
        confirm_name: 'Data',
      });
      assert.equal(r.isError, true, name);
      assert.match(r.text, /not on allowlist/, name);
      assert.equal(
        calls.some((c) => c.path.includes('/items/')),
        false,
        `${name}: no item call`,
      );
    }
  });
});

describe('Excel writes', () => {
  const writeTools: Array<[string, Record<string, unknown>]> = [
    ['sharepoint_excel_write_range', { sheet: 'Data', address: 'A1', values: [[1]] }],
    ['sharepoint_excel_append_rows', { sheet: 'Data', values: [[1]] }],
    ['sharepoint_excel_clear_range', { sheet: 'Data', address: 'A1' }],
    ['sharepoint_excel_insert_delete', { sheet: 'Data', address: '2:2', action: 'insert' }],
    ['sharepoint_excel_add_sheet', { name: 'New' }],
    ['sharepoint_excel_rename_sheet', { sheet: 'Data', new_name: 'Facts' }],
    ['sharepoint_excel_delete_sheet', { sheet: 'Big', confirm_name: 'Big' }],
    ['sharepoint_excel_format_range', { sheet: 'Data', address: 'A1', bold: true }],
  ];

  for (const [name, args] of writeTools) {
    it(`${name}: refused without any Graph call when writes are disabled`, async () => {
      const r = await tool(name, { writes: false })({ ...X, ...args });
      assert.equal(r.isError, true);
      assert.match(r.text, /SHAREPOINT_WRITES_ENABLED/);
      assert.deepEqual(calls, []);
    });

    it(`${name}: succeeds on an allowed .xlsx`, async () => {
      const r = await tool(name, { allowlist: 'contoso.sharepoint.com:/sites/firm' })({
        ...X,
        ...args,
      });
      assert.equal(r.isError, false, r.text);
      assert.ok(writes().length >= 1, 'a workbook write was sent');
    });
  }

  it('write_range sends values (formulas as = strings) to the exact address', async () => {
    const r = await tool('sharepoint_excel_write_range')({
      ...X,
      sheet: 'Data',
      address: 'B2:C3',
      values: [
        ['a', 1],
        ['=SUM(C2:C2)', null],
      ],
    });
    assert.equal(r.isError, false, r.text);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const patch = writes()[0]!;
    assert.equal(patch.method, 'PATCH');
    assert.match(patch.path, /worksheets\('Data'\)\/range\(address='B2:C3'\)$/);
    assert.deepEqual(patch.body, {
      values: [
        ['a', 1],
        ['=SUM(C2:C2)', null],
      ],
    });
  });

  it('write_range refuses values whose size does not match the address, before any Graph call', async () => {
    const r = await tool('sharepoint_excel_write_range')({
      ...X,
      sheet: 'Data',
      address: 'A1:C1',
      values: [[1, 2]],
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /values are 1x2 but A1:C1 is 1x3/);
    assert.deepEqual(calls, []);
  });

  it('write_range refuses a grid over the cell cap', async () => {
    const r = await tool('sharepoint_excel_write_range', { maxExcelCells: 3 })({
      ...X,
      sheet: 'Data',
      address: 'A1:B2',
      values: [
        [1, 2],
        [3, 4],
      ],
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /over the 3-cell cap/);
    assert.deepEqual(writes(), []);
  });

  it('append_rows writes under the used range, at A1 on an empty sheet, and to a table via rows/add', async () => {
    await tool('sharepoint_excel_append_rows')({
      ...X,
      sheet: 'Data',
      values: [
        [1, 2, 3],
        [4, 5, 6],
      ],
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writes()[0]!.path, /worksheets\('Data'\)\/range\(address='A4:C5'\)$/);
    calls = [];
    await tool('sharepoint_excel_append_rows')({ ...X, sheet: 'Empty', values: [['h1', 'h2']] });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writes()[0]!.path, /worksheets\('Empty'\)\/range\(address='A1:B1'\)$/);
    calls = [];
    const t = await tool('sharepoint_excel_append_rows')({
      ...X,
      table: 'Log',
      values: [['x', 1]],
    });
    assert.match(t.text, /table Log/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(writes()[0]!.body, { index: null, values: [['x', 1]] });
  });

  it('clear_range defaults to contents; insert_delete picks the shift for rows and refuses a wrong one', async () => {
    await tool('sharepoint_excel_clear_range')({ ...X, sheet: 'Data', address: 'A1:B2' });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(writes()[0]!.body, { applyTo: 'Contents' });
    calls = [];
    await tool('sharepoint_excel_insert_delete')({
      ...X,
      sheet: 'Data',
      address: '3:4',
      action: 'delete',
    });
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(writes()[0]!.path, /range\(address='3:4'\)\/delete$/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(writes()[0]!.body, { shift: 'Up' });
    calls = [];
    const bad = await tool('sharepoint_excel_insert_delete')({
      ...X,
      sheet: 'Data',
      address: 'B2:C3',
      action: 'insert',
      shift: 'up',
    });
    assert.equal(bad.isError, true);
    assert.match(bad.text, /insert shifts down or right/);
    const need = await tool('sharepoint_excel_insert_delete')({
      ...X,
      sheet: 'Data',
      address: 'B2:C3',
      action: 'insert',
    });
    assert.match(need.text, /shift is required/);
    assert.deepEqual(writes(), []);
  });

  it('format_range applies font, fill, number format and autofit; refuses a bad colour', async () => {
    const r = await tool('sharepoint_excel_format_range')({
      ...X,
      sheet: 'Data',
      address: 'A1:B1',
      bold: true,
      fill_color: '#FFEE00',
      number_format: '0.00',
      autofit_columns: true,
    });
    assert.equal(r.isError, false, r.text);
    const paths = writes().map(
      (c) => `${c.method} ${c.path.replace(/^.*\/range\(address='A1:B1'\)/, '')}`,
    );
    assert.deepEqual(paths, [
      'PATCH /format/font',
      'PATCH /format/fill',
      'PATCH ',
      'POST /format/autofitColumns',
    ]);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(writes()[2]!.body, { numberFormat: [['0.00', '0.00']] });
    calls = [];
    const bad = await tool('sharepoint_excel_format_range')({
      ...X,
      sheet: 'Data',
      address: 'A1',
      font_color: 'red',
    });
    assert.equal(bad.isError, true);
    assert.deepEqual(calls, []);
  });

  it('delete_sheet needs confirm_name equal to the sheet name', async () => {
    const r = await tool('sharepoint_excel_delete_sheet')({
      ...X,
      sheet: 'Data',
      confirm_name: 'data ',
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /confirm_name mismatch/);
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
  });

  it('delete_sheet refuses the last sheet and the last visible sheet', async () => {
    sheets = [{ id: 's1', name: 'Data', position: 0, visibility: 'Visible' }];
    const last = await tool('sharepoint_excel_delete_sheet')({
      ...X,
      sheet: 'Data',
      confirm_name: 'Data',
    });
    assert.equal(last.isError, true);
    assert.match(last.text, /only sheet/);
    sheets = [
      { id: 's1', name: 'Data', position: 0, visibility: 'Visible' },
      { id: 's2', name: 'Hidden', position: 1, visibility: 'Hidden' },
    ];
    const visible = await tool('sharepoint_excel_delete_sheet')({
      ...X,
      sheet: 'Data',
      confirm_name: 'Data',
    });
    assert.equal(visible.isError, true);
    assert.match(visible.text, /only visible sheet/);
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
    const hidden = await tool('sharepoint_excel_delete_sheet')({
      ...X,
      sheet: 'Hidden',
      confirm_name: 'Hidden',
    });
    assert.equal(hidden.isError, false, hidden.text);
    assert.match(hidden.text, /restore the previous file version/);
  });
});
