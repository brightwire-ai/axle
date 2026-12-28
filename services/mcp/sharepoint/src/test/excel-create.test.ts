/**
 * sharepoint_excel_create_workbook and the append/update tools that follow it.
 * The flag defaults off (no Graph call). A library allowlist is exact. The upload is the same
 * PUT as sharepoint_upload_file (conflict fail). Append and update refuse a workbook that does
 * not carry the AxleCreated name, and they never delete.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ACL_OFF,
  excelCreateGateMessage,
  libraryMatches,
  normalizeLibraryEntry,
  parseActorAcl,
} from '../actor-acl.js';
import { listZipEntries, readZipMember } from '../archive.js';
import { extractDocumentText } from '../document.js';
import { clearTokenCache } from '../graph.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, TenantResolver } from '../tenants.js';
import { buildXlsx } from '../xlsx-build.js';

const LIB = 'contoso.sharepoint.com:/sites/firm/Shared Documents';
const DRIVE_URL = 'https://contoso.sharepoint.com/sites/firm/Shared%20Documents';

describe('excel workbook policy', () => {
  it('defaults off and does not change the rest of a policy', () => {
    assert.equal(parseActorAcl({}).excelCreate, false);
    assert.deepEqual(parseActorAcl({}).excelLibraries, []);
    assert.equal(
      excelCreateGateMessage(ACL_OFF, 'alpha'),
      excelCreateGateMessage(parseActorAcl({ internalDomains: ['contoso.com'] }), 'alpha'),
    );
    assert.match(excelCreateGateMessage(ACL_OFF, 'alpha') ?? '', /excelCreate is not true/);
    assert.match(
      excelCreateGateMessage(parseActorAcl({ excelCreate: true }), 'alpha') ?? '',
      /excelLibraries is empty/,
    );
    assert.equal(
      excelCreateGateMessage(parseActorAcl({ excelCreate: true, excelLibraries: [LIB] }), 'alpha'),
      null,
    );
    const only = parseActorAcl({ excelCreate: true, excelLibraries: [LIB] });
    assert.equal(only.enabled, false);
    assert.deepEqual(only.internalDomains, []);
  });

  it('normalizes a library path or drive id and rejects a site without a library', () => {
    assert.equal(
      normalizeLibraryEntry(` ${LIB} `),
      'contoso.sharepoint.com/sites/firm/shared documents',
    );
    assert.equal(
      normalizeLibraryEntry(DRIVE_URL),
      'contoso.sharepoint.com/sites/firm/shared documents',
    );
    assert.equal(
      normalizeLibraryEntry(
        'https://contoso-my.sharepoint.com/personal/casey_contoso_com/Documents',
      ),
      'contoso-my.sharepoint.com/personal/casey_contoso_com/documents',
    );
    assert.equal(normalizeLibraryEntry('b!LibDrive1'), 'b!LibDrive1');
    for (const bad of [
      'contoso.sharepoint.com:/sites/firm',
      'https://evil.example/sites/firm/Docs',
      'short',
      'contoso.sharepoint.com',
    ]) {
      assert.equal(normalizeLibraryEntry(bad), null, bad);
    }
    const bad = parseActorAcl({
      excelCreate: true,
      excelLibraries: ['contoso.sharepoint.com:/sites/firm'],
    });
    assert.equal(bad.excelCreate, false);
    assert.equal(bad.enabled, false);
    assert.match(bad.excelCreateError ?? '', /not a drive id/);
    assert.match(excelCreateGateMessage(bad, 'alpha') ?? '', /refusing without calling Graph/);
    assert.equal(
      parseActorAcl({ excelCreate: 'yes' }).excelCreateError?.includes('true or false'),
      true,
    );
  });

  it('matches a drive id or the library webUrl exactly', () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const path = normalizeLibraryEntry(LIB)!;
    const id = 'b!LibDrive1';
    assert.equal(libraryMatches([path], { id: 'other', webUrl: DRIVE_URL }), true);
    assert.equal(
      libraryMatches([path], {
        id: 'other',
        webUrl: 'https://contoso.sharepoint.com/sites/firm/Other',
      }),
      false,
    );
    assert.equal(
      libraryMatches([path], { webUrl: 'https://contoso.sharepoint.com/sites/firm' }),
      false,
    );
    assert.equal(
      libraryMatches([id], { id, webUrl: 'https://elsewhere.sharepoint.com/sites/x/Docs' }),
      true,
    );
    assert.equal(libraryMatches([id], { id: 'b!other' }), false);
  });
});

describe('xlsx package', () => {
  it('writes sheets, a table, formulas and header formatting, and stamps AxleCreated', async () => {
    const buf = buildXlsx(
      [
        {
          name: 'Matters',
          table: true,
          fillColor: '#1F4E79',
          columnFormats: ['@', '#,##0.00'],
          rows: [
            ['Client', 'Hours'],
            ['Smith & Jones', 2],
            ['Total', '=SUM(B2:B2)'],
          ],
        },
        { name: 'Notes', header: false, rows: [['plain']] },
      ],
      100,
    );
    assert.equal(buf.subarray(0, 4).toString('hex'), '504b0304');
    const read = async (start: number, end: number) => buf.subarray(start, end);
    const entries = await listZipEntries(read, buf.length);
    // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const text = async (name: string) =>
      (
        await readZipMember(read, buf.length, entries.find((e) => e.name === name)!, 1 << 20)
      ).toString('utf8');
    // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const workbook = await text('xl/workbook.xml');
    assert.match(workbook, /name="AxleCreated"/);
    assert.match(workbook, /name="Matters"/);
    assert.match(workbook, /name="Notes"/);
    const sheet = await text('xl/worksheets/sheet1.xml');
    assert.match(sheet, /<f>SUM\(B2:B2\)<\/f>/);
    assert.match(sheet, /frozen/);
    const table = await text('xl/tables/Matters.xml');
    assert.match(table, /displayName="Matters"/);
    assert.match(table, /name="Client"/);
    assert.match(table, /name="Hours"/);
    const styles = await text('xl/styles.xml');
    assert.match(styles, /rgb="FF1F4E79"/);
    assert.match(styles, /<b\/>/);
    assert.match(styles, /formatCode="#,##0.00"/);
    const doc = await extractDocumentText(buf, 'Matters.xlsx', '', 1 << 20);
    assert.equal(doc.kind, 'xlsx');
    assert.match(doc.text, /Smith & Jones/);
    assert.match(doc.text, /--- sheet Matters ---/);
    assert.match(doc.text, /--- sheet Notes ---/);
  });

  it('refuses a bad sheet, an external formula, and a cell cap before any bytes are an issue', () => {
    assert.throws(() => buildXlsx([], 100), /non-empty/);
    assert.throws(() => buildXlsx([{ name: 'A:B', rows: [['x']] }], 100), /sheet name/);
    assert.throws(
      () => buildXlsx([{ name: 'A', rows: [['=SUM([Book.xlsx]Sheet1!A1)']] }], 100),
      /another workbook/,
    );
    assert.throws(() => buildXlsx([{ name: 'A', rows: [[1], [2]] }], 1), /cell cap/);
    assert.throws(
      () => buildXlsx([{ name: 'A', table: true, header: false, rows: [['h']] }], 10),
      /header/,
    );
  });
});

const realFetch = globalThis.fetch;
type Call = { method: string; path: string; body: unknown; contentType: string | null };

function tool(
  name: string,
  opts: { writes?: boolean; acl?: ReturnType<typeof parseActorAcl>; maxUploadBytes?: number } = {},
) {
  const env: Record<string, string> = {
    MSFT__ALPHA__TENANT_ID: 'tid',
    MSFT__ALPHA__CLIENT_ID: 'cid',
    MSFT__ALPHA__CLIENT_SECRET: 'sec',
  };
  const mcp = buildMcpServer(
    'alpha',
    {
      resolver: new TenantResolver(new EnvCredSource(env)),
      sitePolicy: loadSharePointSitePolicy(
        opts.writes === false ? {} : { SHAREPOINT_WRITES_ENABLED: 'true' },
      ),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1 << 20,
      maxUploadBytes: opts.maxUploadBytes ?? 1 << 20,
    },
    { actor: null, acl: opts.acl ?? ACL_OFF },
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  ) as any;
  return async (args: Record<string, unknown>) => {
    const res = await mcp._registeredTools[name].handler(args, {});
    return { isError: res.isError === true, text: res.content[0].text as string };
  };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let calls: Call[];
let createdName = false;

const SHEETS = [
  {
    name: 'Matters',
    table: true,
    rows: [
      ['Client', 'Hours'],
      ['Ada', 1],
      ['Total', '=SUM(B2:B2)'],
    ],
  },
];

beforeEach(() => {
  clearTokenCache();
  calls = [];
  createdName = true;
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
    const headers = new Headers(init.headers);
    let body: unknown = init.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        /* bytes or text */
      }
    }
    calls.push({ method, path, body, contentType: headers.get('content-type') });
    if (path === '/sites/S1')
      return json(200, { id: 'S1', webUrl: 'https://contoso.sharepoint.com/sites/firm' });
    if (path.startsWith('/drives/D1?')) {
      return json(200, {
        id: 'D1',
        driveType: 'documentLibrary',
        webUrl: DRIVE_URL,
        sharePointIds: {
          siteId: 'c',
          webId: 'w',
          siteUrl: 'https://contoso.sharepoint.com/sites/firm',
        },
      });
    }
    if (path.startsWith('/drives/D2?')) {
      return json(200, {
        id: 'D2',
        driveType: 'documentLibrary',
        webUrl: 'https://contoso.sharepoint.com/sites/firm/Other',
        sharePointIds: {
          siteId: 'c',
          webId: 'w',
          siteUrl: 'https://contoso.sharepoint.com/sites/firm',
        },
      });
    }
    if (method === 'PUT' && path.includes(':/content')) {
      return json(201, {
        id: 'NEW',
        name: 'Matters.xlsx',
        webUrl: 'https://contoso.sharepoint.com/sites/firm/Shared%20Documents/Matters.xlsx',
        size: 100,
        file: {},
      });
    }
    if (path === '/drives/D1/items/X1')
      return json(200, {
        id: 'X1',
        name: 'Matters.xlsx',
        file: {},
        webUrl: 'https://contoso.sharepoint.com/x',
      });
    if (path === '/drives/D1/items/W1') return json(200, { id: 'W1', name: 'Memo.docx', file: {} });
    if (path.includes("/names('AxleCreated')")) {
      return createdName
        ? json(200, { name: 'AxleCreated' })
        : json(404, { error: { message: 'name not found' } });
    }
    if (path.includes("/tables('Log')/rows/add")) return json(201, { index: 3 });
    if (path.includes('/usedRange'))
      return json(200, { address: 'Matters!A1:B2', rowCount: 2, columnCount: 2 });
    if (path.includes('/range(address=') && method === 'GET')
      return json(200, { address: 'Matters!A1:B2', values: [['Client', 'Hours']] });
    if (path.includes('/range(address=') && method === 'PATCH')
      return json(200, { address: 'Matters!A3:B3' });
    return json(404, { error: { message: `unmocked ${method} ${path}` } });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  }) as any;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

const on = () => parseActorAcl({ excelCreate: true, excelLibraries: [LIB] });

describe('sharepoint_excel_create_workbook', () => {
  it('refuses when the flag is off, before any Graph call, and when writes are off', async () => {
    const off = await tool('sharepoint_excel_create_workbook')({
      site_id: 'S1',
      drive_id: 'D1',
      name: 'Matters.xlsx',
      sheets: SHEETS,
    });
    assert.equal(off.isError, true);
    assert.match(off.text, /excelCreate is not true/);
    assert.equal(calls.length, 0);
    const writes = await tool('sharepoint_excel_create_workbook', { writes: false, acl: on() })({
      site_id: 'S1',
      drive_id: 'D1',
      name: 'Matters.xlsx',
      sheets: SHEETS,
    });
    assert.match(writes.text, /SHAREPOINT_WRITES_ENABLED/);
    assert.equal(calls.length, 0);
  });

  it('uploads a new xlsx with conflict fail into an allowlisted library and does not delete', async () => {
    const r = await tool('sharepoint_excel_create_workbook', { acl: on() })({
      site_id: 'S1',
      drive_id: 'D1',
      name: 'Matters.xlsx',
      parent_item_id: 'FOLDER',
      sheets: SHEETS,
    });
    assert.equal(r.isError, false, r.text);
    assert.match(
      r.text,
      /url=https:\/\/contoso\.sharepoint\.com\/sites\/firm\/Shared%20Documents\/Matters\.xlsx/,
    );
    const put = calls.find((c) => c.method === 'PUT');
    assert.ok(put, 'uploaded');
    assert.match(put.path, /conflictBehavior=fail/);
    assert.match(put.path, /items\/FOLDER:\/Matters\.xlsx:\/content/);
    assert.equal(
      put.contentType,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    const bytes = Buffer.from(put.body as Uint8Array);
    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
    const who = await tool('sharepoint_whoami', { acl: on() })({});
    assert.match(who.text, /excelCreate: on \(1 library\)/);
    assert.match(who.text, /contoso\.sharepoint\.com\/sites\/firm\/shared documents/);
  });

  it('refuses a library that is not listed and a name that is not a new .xlsx, without writing', async () => {
    const name = await tool('sharepoint_excel_create_workbook', { acl: on() })({
      site_id: 'S1',
      drive_id: 'D1',
      name: 'notes.txt',
      sheets: SHEETS,
    });
    assert.match(name.text, /\.xlsx/);
    assert.equal(calls.length, 0);
    const other = await tool('sharepoint_excel_create_workbook', { acl: on() })({
      site_id: 'S1',
      drive_id: 'D2',
      name: 'Matters.xlsx',
      sheets: SHEETS,
    });
    assert.match(other.text, /excelLibraries/);
    assert.equal(
      calls.some((c) => c.method === 'PUT' || c.method === 'DELETE'),
      false,
    );
  });
});

describe('append and update of created workbooks', () => {
  const X = { site_id: 'S1', drive_id: 'D1', item_id: 'X1' };

  it('appends and updates only when the workbook was created here', async () => {
    const append = await tool('sharepoint_excel_append_created', { acl: on() })({
      ...X,
      sheet: 'Matters',
      values: [['Bea', 2]],
    });
    assert.equal(append.isError, false, append.text);
    assert.ok(calls.some((c) => c.method === 'PATCH' && c.path.includes('/range')));
    calls.length = 0;
    const update = await tool('sharepoint_excel_update_created', { acl: on() })({
      ...X,
      sheet: 'Matters',
      address: 'B2',
      values: [[3]],
    });
    assert.equal(update.isError, false, update.text);
    assert.ok(calls.some((c) => c.method === 'PATCH'));
    assert.equal(
      calls.some((c) => c.method === 'DELETE'),
      false,
    );
  });

  it('refuses a workbook it did not create, a Word file, and a call with the flag off', async () => {
    createdName = false;
    const foreign = await tool('sharepoint_excel_append_created', { acl: on() })({
      ...X,
      table: 'Log',
      values: [['x', 1]],
    });
    assert.match(foreign.text, /was not created by sharepoint_excel_create_workbook/);
    assert.equal(
      calls.some((c) => c.method === 'POST' || c.method === 'PATCH' || c.method === 'DELETE'),
      false,
    );
    const word = await tool('sharepoint_excel_update_created', { acl: on() })({
      ...X,
      item_id: 'W1',
      sheet: 'Matters',
      address: 'A1',
      values: [['x']],
    });
    assert.match(word.text, /not an \.xlsx/);
    const off = await tool('sharepoint_excel_update_created')({
      ...X,
      sheet: 'Matters',
      address: 'A1',
      values: [['x']],
    });
    assert.match(off.text, /excelCreate is not true/);
  });
});
