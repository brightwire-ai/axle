/**
 * Tool handlers end to end through the MCP HTTP endpoint against the fake Google serving the
 * recorded Drive fixture: reads, writes, the folder allowlist (write outside -> refused before any
 * Drive write; read outside -> refused), tenant isolation (alpha never obtains beta's identity or
 * beta's documents), the writes kill switch, caps and no secret material in any output.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server.js';
import { FakeGoogle, FOLDER, GDOC, GSHEET } from './fake-google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const ALPHA_SA = 'alpha-docs@example-project.iam.gserviceaccount.com';
const BETA_SA = 'beta-docs@example-project.iam.gserviceaccount.com';
const SA_JSON = JSON.stringify({
  type: 'service_account',
  private_key_id: 'k1',
  private_key: PEM,
  client_email: ALPHA_SA,
  token_uri: 'https://oauth2.googleapis.com/token',
});

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type ToolResult = { text: string; isError: boolean; json: any };
/** Decode a recorded request path (URLSearchParams encodes spaces as +). */
const dec = (p: string) => decodeURIComponent(p.replace(/\+/g, ' '));

describe('gdrive tools (fake Google, recorded fixture)', () => {
  const fake = new FakeGoogle();
  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;

  async function call(
    slug: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'x-axle-tenant': slug,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    assert.equal(res.status, 200, `${name}: HTTP ${res.status}`);
    const raw = await res.text();
    const data =
      raw
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .find((l) => l.startsWith('{')) ?? raw;
    const msg = JSON.parse(data);
    assert.ok(msg.result, `${name}: ${JSON.stringify(msg).slice(0, 300)}`);
    const text = msg.result.content?.[0]?.text ?? '';
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { text, isError: msg.result.isError === true, json };
  }

  before(async () => {
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    const env = {
      ...fake.env(),
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__BETA__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__BETA__DWD_SUBJECT: 'docs@beta.example.test',
      GDRIVE__BETA__FOLDER_ALLOWLIST: 'https://drive.google.com/drive/folders/fld-beta-root',
      GDRIVE__READER__DWD_GSA_EMAIL: BETA_SA,
      GDRIVE__READER__AUTH_PROFILE: 'shared-drive-reader',
      GDRIVE__READER__FOLDER_ALLOWLIST: 'fld-beta-root',
      GDRIVE_MAX_DOC_CHARS: '60',
      GDRIVE_MAX_RESULTS: '5',
    } as NodeJS.ProcessEnv;
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as { port: number }).port;
  });
  after(() => {
    srv.close();
    fake.stop();
  });
  beforeEach(() => {
    fake.seen.length = 0;
  });

  it('gdrive_status: configured tenant summary without any secret; no Google call', async () => {
    const r = await call('alpha', 'gdrive_status');
    assert.equal(r.isError, false);
    assert.equal(r.json.configured, true);
    assert.equal(r.json.authMode, 'service-account-key');
    assert.equal(r.json.serviceAccount, ALPHA_SA);
    assert.deepEqual(r.json.folders, ['fld-alpha-root']);
    assert.equal(r.json.writesEnabled, true);
    assert.equal(r.text.includes('PRIVATE KEY'), false);
    assert.equal(fake.seen.length, 0);
    const b = await call('beta', 'gdrive_status');
    assert.equal(b.json.authMode, 'keyless-dwd');
    assert.equal(b.json.subject, 'docs@beta.example.test');
    assert.deepEqual(
      b.json.folders,
      ['fld-beta-root'],
      'Drive URL in the allowlist reduced to the folder id',
    );
  });

  it('reader status reports effective scopes and rejects writes without a provider call', async () => {
    const status = await call('reader', 'gdrive_status');
    assert.equal(status.json.configured, true);
    assert.equal(status.json.authProfile, 'shared-drive-reader');
    assert.equal(status.json.writesEnabled, false);
    assert.deepEqual(status.json.scopes, ['https://www.googleapis.com/auth/drive.readonly']);
    assert.equal(status.json.subject, null);
    const write = await call('reader', 'gdrive_create_folder', {
      parentId: 'fld-beta-root',
      name: 'Forbidden',
    });
    assert.equal(write.isError, true);
    assert.match(write.text, /reader profile prohibits writes/);
    assert.equal(fake.seen.length, 0);
  });

  it("gdrive_list_folder: defaults to the tenant's first allowlisted folder; lists a subfolder; refuses a folder outside the allowlist", async () => {
    const root = await call('alpha', 'gdrive_list_folder');
    assert.equal(root.isError, false, root.text);
    assert.equal(root.json.folderId, 'fld-alpha-root');
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const names = root.json.files.map((f: any) => f.name).sort();
    assert.deepEqual(
      names,
      ['Meeting notes', 'README.md', 'Runway dashboard', 'deck.pdf'],
      'trashed files excluded',
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const sub = root.json.files.find((f: any) => f.name === 'Runway dashboard');
    assert.equal(sub.mimeType, FOLDER);
    assert.equal(sub.isFolder, true);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const q = dec(fake.seen.find((s) => s.path.startsWith('/drive/v3/files?'))!.path);
    assert.match(q, /'fld-alpha-root' in parents/);
    assert.match(q, /trashed\s*=\s*false/);
    assert.match(q, /supportsAllDrives=true/);
    assert.match(q, /corpora=allDrives/, 'a Shared Drive root lists its items');

    const inner = await call('alpha', 'gdrive_list_folder', { folderId: 'fld-alpha-sub' });
    assert.equal(inner.isError, false, inner.text);
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      inner.json.files.map((f: any) => f.id),
      ['doc-alpha-prd', 'sheet-alpha-budget'],
    );

    fake.seen.length = 0;
    const out = await call('alpha', 'gdrive_list_folder', { folderId: 'fld-elsewhere' });
    assert.equal(out.isError, true);
    assert.match(out.text, /not inside tenant 'alpha' allowlisted Drive folders/);
    assert.match(out.text, /int--gdrive--alpha--FOLDER_ALLOWLIST/);
    assert.equal(
      fake.seen.some((s) => s.path.startsWith('/drive/v3/files?')),
      false,
      'no listing outside the allowlist',
    );
  });

  it('gdrive_list_folder pages with an opaque token', async () => {
    const first = await call('alpha', 'gdrive_list_folder', { maxResults: 2 });
    assert.equal(first.json.files.length, 2);
    assert.equal(first.json.nextPageToken, '2');
    const second = await call('alpha', 'gdrive_list_folder', {
      maxResults: 2,
      pageToken: first.json.nextPageToken,
    });
    assert.equal(second.json.files.length, 2);
    assert.equal(second.json.nextPageToken, undefined);
    assert.notDeepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      first.json.files.map((f: any) => f.id),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      second.json.files.map((f: any) => f.id),
    );
  });

  it('gdrive_get_doc: Google Doc exported as text (BOM stripped, capped with truncated flag); markdown file read as media; binary answers metadata only', async () => {
    const prd = await call('alpha', 'gdrive_get_doc', { fileId: 'doc-alpha-prd' });
    assert.equal(prd.isError, false, prd.text);
    assert.equal(prd.json.name, 'PRD - Runway dashboard');
    assert.equal(prd.json.mimeType, GDOC);
    assert.equal(
      prd.json.text,
      'Runway dashboard PRD\nGoal: show runway in months per scenario.\n'.slice(0, 60),
    );
    assert.equal(prd.json.textTruncated, true);
    assert.equal(prd.json.webViewLink, 'https://docs.google.com/document/d/doc-alpha-prd/edit');
    assert.equal(prd.json.text.startsWith('﻿'), false);
    assert.ok(
      fake.seen.some(
        (s) =>
          s.path.startsWith('/drive/v3/files/doc-alpha-prd/export?') &&
          s.path.includes('mimeType=text%2Fplain'),
      ),
    );

    const md = await call('alpha', 'gdrive_get_doc', { fileId: 'file-alpha-readme' });
    assert.equal(md.isError, false, md.text);
    assert.equal(md.json.text, '# Alpha\nRunway dashboard readme (markdown).\n');
    assert.equal(md.json.textTruncated, false);

    const pdf = await call('alpha', 'gdrive_get_doc', { fileId: 'file-alpha-deck' });
    assert.equal(pdf.isError, false, pdf.text);
    assert.equal(pdf.json.text, '');
    assert.equal(pdf.json.textSource, 'none');
    // The fixture bytes are not a real PDF: the extractor says so instead of returning text.
    assert.match(pdf.json.note, /not a readable document/i);
  });

  it('gdrive_get_doc refuses a document outside the allowlist without exporting it (read isolation)', async () => {
    const r = await call('alpha', 'gdrive_get_doc', { fileId: 'doc-outside' });
    assert.equal(r.isError, true);
    assert.match(r.text, /not inside tenant 'alpha' allowlisted Drive folders/);
    assert.equal(
      fake.seen.some((s) => s.path.includes('/export')),
      false,
    );
    assert.equal(r.text.includes('OUTSIDE memo content'), false);
    const b = await call('alpha', 'gdrive_get_doc', { fileId: 'doc-beta-board' });
    assert.equal(b.isError, true);
    assert.equal(b.text.includes('BETA CONFIDENTIAL'), false);
  });

  it('gdrive_download_file returns bounded binary data and exports Sheets to XLSX', async () => {
    const pdf = await call('alpha', 'gdrive_download_file', { fileId: 'file-alpha-deck' });
    assert.equal(pdf.isError, false, pdf.text);
    assert.equal(
      Buffer.from(pdf.json.base64, 'base64').toString(),
      fake.fixture.media['file-alpha-deck'],
    );
    assert.equal(pdf.json.mimeType, 'application/pdf');

    const sheet = await call('alpha', 'gdrive_download_file', { fileId: 'sheet-alpha-budget' });
    assert.equal(sheet.isError, false, sheet.text);
    assert.equal(sheet.json.name, 'Budget 2026.xlsx');
    assert.equal(Buffer.from(sheet.json.base64, 'base64').toString(), 'fake xlsx bytes');

    fake.seen.length = 0;
    const outside = await call('alpha', 'gdrive_download_file', { fileId: 'doc-outside' });
    assert.equal(outside.isError, true);
    assert.equal(
      fake.seen.some((s) => s.path.includes('alt=media') || s.path.includes('/export')),
      false,
    );
  });

  it("gdrive_search: full-text search scoped to the allowlisted folders' subtree, page size clamped, trashed excluded", async () => {
    const r = await call('alpha', 'gdrive_search', { query: 'runway', maxResults: 50 });
    assert.equal(r.isError, false, r.text);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.deepEqual(r.json.files.map((f: any) => f.id).sort(), [
      'doc-alpha-prd',
      'file-alpha-readme',
      'fld-alpha-sub',
    ]);
    assert.equal(r.json.maxResults, 5, 'clamped to GDRIVE_MAX_RESULTS');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const q = dec(fake.seen.find((s) => s.path.startsWith('/drive/v3/files?'))!.path);
    assert.match(q, /fullText contains 'runway'/);
    assert.match(q, /trashed = false/);
    assert.match(q, /pageSize=5/);
    assert.match(q, /corpora=allDrives/, 'Shared Drive content is searched too');
    const none = await call('alpha', 'gdrive_search', { query: 'BETA CONFIDENTIAL' });
    assert.deepEqual(none.json.files, [], "another tenant's content never surfaces");
    const quote = await call('alpha', 'gdrive_search', { query: "it's" });
    assert.equal(quote.isError, false, 'quotes are escaped, not injected');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(dec(fake.seen.at(-1)!.path), /fullText contains 'it\\'s'/);
  });

  const brand = {
    schemaVersion: 1,
    company: 'Example Firm',
    revision: 1,
    status: 'LOCKED',
    colors: { primary: '#112233', secondary: '#334455', accent: '#DDAA33', muted: '#666666' },
    fonts: { heading: 'Georgia', body: 'Arial' },
    logo: null,
    approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
  };
  it('branded creation applies named styles; draft fallback is explicit', async () => {
    const r = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Branded',
      text: '# Title\nBody',
      brand,
    });
    assert.equal(r.isError, false);
    assert.equal(r.json.branding, 'approved profile');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(r.json.revisionId, fake.doc(r.json.id)!.revisionId);
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (fake.doc(r.json.id)!.namedStyles.TITLE as any).textStyle.weightedFontFamily.fontFamily,
      'Georgia',
    );
    const draft = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Unapproved',
      text: 'Body',
      brand: { ...brand, status: 'DRAFT', approval: null },
    });
    assert.equal(draft.json.branding, 'standard');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(fake.doc(draft.json.id)!.namedStyles, {});
  });
  it('invalid brand and ambiguous preview refuse before Google calls', async () => {
    for (const extra of [{ brand: { ...brand, approval: null } }, { brand, brandPreview: true }]) {
      fake.seen.length = 0;
      const r = await call('alpha', 'gdrive_create_doc', {
        folderId: 'fld-alpha-sub',
        title: 'Memo',
        text: 'Body',
        ...extra,
      });
      assert.equal(r.isError, true);
      assert.equal(fake.seen.length, 0);
    }
  });
  it('branding errors preserve created document link with incomplete status', async () => {
    // Fake Docs deliberately rejects createFooter; text and named styles already exist.
    const r = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Partial',
      text: 'Saved body',
      brand: { ...brand, footerText: 'Footer' },
    });
    assert.equal(r.json.branding, 'incomplete');
    assert.ok(r.json.webViewLink);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(fake.doc(r.json.id)!.text(), /Saved body/);
    assert.match(r.json.warnings.join(' '), /do not retry/);
  });

  it('gdrive_create_doc brand applies accent header fill, primary header text and primary borders', async () => {
    const bw = {
      ...brand,
      colors: { ...brand.colors, primary: '#331956', accent: '#fdc65c' },
      fonts: { heading: 'Manrope', body: 'Manrope' },
      logo: null,
    };
    const r = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Branded table',
      text: '| Phase | Cost |\n|---|---|\n| P0 | 10 USD |\n',
      brand: bw,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.branding, 'approved profile');
    assert.equal(r.json.headerLogo, 'omitted');
    const rgb = (hex: string) => ({
      red: parseInt(hex.slice(1, 3), 16) / 255,
      green: parseInt(hex.slice(3, 5), 16) / 255,
      blue: parseInt(hex.slice(5, 7), 16) / 255,
    });
    const reqs = fake.batches(r.json.id).flat();
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const cells = reqs.filter((x: any) => x.updateTableCellStyle);
    assert.equal(cells.length, 4);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const headers = cells.filter((x: any) => x.updateTableCellStyle.tableCellStyle.backgroundColor);
    assert.equal(headers.length, 2);
    for (const header of headers) {
      const style = header.updateTableCellStyle.tableCellStyle;
      assert.deepEqual(style.backgroundColor.color.rgbColor, rgb('#fdc65c'));
      for (const side of ['borderTop', 'borderBottom', 'borderLeft', 'borderRight'])
        assert.deepEqual(style[side].color.color.rgbColor, rgb('#331956'));
    }
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const text = reqs.filter((x: any) => x.updateTextStyle?.textStyle?.foregroundColor);
    assert.equal(text.length, 2);
    assert.deepEqual(
      text[0].updateTextStyle.textStyle.foregroundColor.color.rgbColor,
      rgb('#331956'),
    );
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      reqs.some((x: any) => x.createHeader || x.insertInlineImage),
      false,
      'logo null does not create a header',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(fake.doc(r.json.id)!.text(), /Phase/);
  });

  it('gdrive_create_doc (format plain): creates a Google Doc in an allowlisted (sub)folder, inserts the initial text as-is, returns id and link', async () => {
    const r = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Implementation plan',
      text: '# Plan\nP0 research.\n',
      format: 'plain',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.id, /^doc-new-/);
    assert.equal(r.json.name, 'Implementation plan');
    assert.equal(r.json.folderId, 'fld-alpha-sub');
    assert.match(r.json.webViewLink, /^https:\/\/docs\.google\.com\/document\/d\/doc-new-/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const create = fake.seen.find(
      (s) => s.method === 'POST' && s.path.startsWith('/drive/v3/files'),
    )!;
    assert.deepEqual(create.body, {
      name: 'Implementation plan',
      mimeType: GDOC,
      parents: ['fld-alpha-sub'],
    });
    assert.match(create.path, /supportsAllDrives=true/);
    assert.deepEqual(
      create.identity,
      { iss: ALPHA_SA, sub: undefined },
      "written as alpha's identity",
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const batch = fake.seen.find((s) => s.path.endsWith(':batchUpdate'))!;
    assert.equal(
      batch.body.requests[0].insertText.text,
      '# Plan\nP0 research.',
      'one trailing newline stripped (absorbed by the document final newline)',
    );
    assert.equal(
      fake.docText(r.json.id),
      '# Plan\nP0 research.\n',
      "one trailing newline is absorbed by the document's final newline",
    );
    const back = await call('alpha', 'gdrive_get_doc', { fileId: r.json.id });
    assert.equal(back.json.text, '# Plan\nP0 research.\n');
  });

  it('gdrive_create_doc (markdown, the default): headings, lists and a table become Docs structure; tables cost one re-read and one fill', async () => {
    const md =
      '# Plan\n## Scope\n- **P0** research\n  - interviews\n| Phase | Cost |\n|---|---|\n| P0 | 10 USD |\n![diagram](https://x.test/d.png)';
    const r = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Markdown plan',
      text: md,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.format, 'markdown');
    assert.equal(r.json.tables, 1);
    assert.deepEqual(r.json.warnings, ['images are not rendered yet; the image became a link']);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const doc = fake.doc(r.json.id)!;
    assert.deepEqual(doc.outline(), [
      'TITLE|Plan',
      'HEADING_1|Scope',
      'NORMAL_TEXT•0|P0 research',
      'NORMAL_TEXT•1|interviews',
      'NORMAL_TEXT|',
      'table 2x2',
      '  [0,0] NORMAL_TEXT|Phase',
      '  [0,1] NORMAL_TEXT|Cost',
      '  [1,0] NORMAL_TEXT|P0',
      '  [1,1] NORMAL_TEXT|10 USD',
      'NORMAL_TEXT|',
      'NORMAL_TEXT|diagram',
      'NORMAL_TEXT|',
    ]);
    assert.deepEqual(doc.styleOf('P0 research'), { bold: true });
    const docCalls = fake.seen
      .filter((x) => x.path.startsWith(`/docs/v1/documents/${r.json.id}`))
      .map((x) => `${x.method} ${x.path.includes(':batchUpdate') ? 'batchUpdate' : 'get'}`);
    assert.deepEqual(docCalls, ['POST batchUpdate', 'GET get', 'POST batchUpdate']);
    const back = await call('alpha', 'gdrive_get_doc', { fileId: r.json.id });
    assert.match(back.json.text, /^Plan\nScope\nP0 research\ninterviews\n/);
  });

  it('gdrive_append_doc (markdown): new paragraphs after the last one without inheriting its style; the next append fills the trailing empty paragraph', async () => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const before = fake.doc('doc-alpha-prd')!.outline();
    const r = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-alpha-prd',
      text: '## Decisions\n1. Ship monthly\n',
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.format, 'markdown');
    const [first] = fake.batches('doc-alpha-prd');
    assert.deepEqual(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      first![0],
      { insertText: { location: { index: 63 }, text: '\nDecisions\nShip monthly\n' } },
      "after the last paragraph's text, as new paragraphs",
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const after = fake.doc('doc-alpha-prd')!.outline();
    assert.deepEqual(after.slice(0, before.length), before, 'existing content untouched');
    assert.deepEqual(after.slice(before.length), [
      'HEADING_1|Decisions',
      'NORMAL_TEXT•0#|Ship monthly',
      'NORMAL_TEXT|',
    ]);
    fake.seen.length = 0;
    const again = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-alpha-prd',
      text: 'Owner: *finance*',
    });
    assert.equal(again.isError, false, again.text);
    const [second] = fake.batches('doc-alpha-prd');
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      second![0].insertText.text,
      'Owner: finance\n',
      'into the empty trailing paragraph: no leading newline',
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(fake.doc('doc-alpha-prd')!.outline().slice(-2), [
      'NORMAL_TEXT|Owner: finance',
      'NORMAL_TEXT|',
    ]);
  });

  it('markdown writes: blank-only text is refused for append; an unknown format is refused before any Google call', async () => {
    const blank = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-alpha-notes',
      text: '\n\n  \n',
    });
    assert.equal(blank.isError, true);
    fake.seen.length = 0;
    const bad = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'x',
      text: 'y',
      format: 'html',
    });
    assert.equal(bad.isError, true);
    assert.equal(fake.seen.length, 0);
  });

  it('gdrive_sheet_create + write + read + append + add: a round trip inside the allowlist; formulas pass through USER_ENTERED', async () => {
    const c = await call('alpha', 'gdrive_sheet_create', {
      folderId: 'fld-alpha-sub',
      title: 'Invoices',
      sheets: [{ title: 'Open', header: ['Invoice', 'Amount'] }, { title: 'Paid' }],
    });
    assert.equal(c.isError, false, c.text);
    assert.match(c.json.id, /^sheet-new-/);
    assert.deepEqual(c.json.sheets, ['Open', 'Paid']);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const create = fake.seen.find(
      (x) => x.method === 'POST' && x.path.startsWith('/drive/v3/files'),
    )!;
    assert.deepEqual(
      create.body,
      { name: 'Invoices', mimeType: GSHEET, parents: ['fld-alpha-sub'] },
      'created through Drive in the folder: in scope from birth',
    );
    const id = c.json.id;
    const w = await call('alpha', 'gdrive_sheet_write', {
      spreadsheetId: id,
      range: 'Open!A2',
      values: [
        ['INV-1', 120],
        ['INV-2', 80.5],
        ['Total', '=SUM(B2:B3)'],
      ],
    });
    assert.equal(w.isError, false, w.text);
    assert.equal(w.json.updatedCells, 6);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const put = fake.seen.find((x) => x.method === 'PUT')!;
    assert.match(put.path, /valueInputOption=USER_ENTERED/);
    assert.equal(
      put.body.values[2][1],
      '=SUM(B2:B3)',
      'the formula is sent as a string for Sheets to parse',
    );
    const r = await call('alpha', 'gdrive_sheet_read', { spreadsheetId: id, range: 'Open!A1:B4' });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(r.json.values, [
      ['Invoice', 'Amount'],
      ['INV-1', '120'],
      ['INV-2', '80.5'],
      ['Total', '=SUM(B2:B3)'],
    ]);
    assert.equal(r.json.truncated, false);
    const a = await call('alpha', 'gdrive_sheet_append', {
      spreadsheetId: id,
      range: 'Open!A:B',
      values: [['INV-3', 10]],
    });
    assert.equal(a.isError, false, a.text);
    assert.equal(a.json.updatedRows, 1);
    assert.equal(
      fake.fixture.sheets[id].sheets[0].rows[4][0],
      'INV-3',
      'appended after the last row',
    );
    const add = await call('alpha', 'gdrive_sheet_add', {
      spreadsheetId: id,
      title: '2026 Q4',
      header: ['Invoice'],
    });
    assert.equal(add.isError, false, add.text);
    assert.equal(add.json.title, '2026 Q4');
    const tabs = await call('alpha', 'gdrive_sheet_read', { spreadsheetId: id });
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      tabs.json.sheets.map((t: any) => t.title),
      ['Open', 'Paid', '2026 Q4'],
    );
    const q4 = await call('alpha', 'gdrive_sheet_read', {
      spreadsheetId: id,
      range: "'2026 Q4'!A1",
    });
    assert.deepEqual(q4.json.values, [['Invoice']]);
    const dup = await call('alpha', 'gdrive_sheet_add', { spreadsheetId: id, title: 'Paid' });
    assert.equal(dup.isError, true, 'an existing tab name is refused by Sheets and surfaced');
  });

  it('Sheets allowlist: a spreadsheet outside the folders is refused before any Sheets call; a Doc is not a Sheet', async () => {
    for (const [tool, args] of [
      ['gdrive_sheet_read', { spreadsheetId: 'sheet-outside', range: 'A1:B1' }],
      ['gdrive_sheet_write', { spreadsheetId: 'sheet-outside', range: 'A1', values: [['x']] }],
      ['gdrive_sheet_append', { spreadsheetId: 'sheet-outside', range: 'A:B', values: [['x']] }],
      ['gdrive_sheet_add', { spreadsheetId: 'sheet-outside', title: 'x' }],
    ] as const) {
      fake.seen.length = 0;
      const r = await call('alpha', tool, args);
      assert.equal(r.isError, true, tool);
      assert.match(r.text, /not inside tenant 'alpha' allowlisted Drive folders/, tool);
      assert.equal(
        fake.seen.some((x) => x.path.startsWith('/sheets/')),
        false,
        `${tool}: no Sheets call`,
      );
      assert.equal(r.text.includes('SECRET SALARY'), false);
    }
    const doc = await call('alpha', 'gdrive_sheet_read', {
      spreadsheetId: 'doc-alpha-prd',
      range: 'A1',
    });
    assert.equal(doc.isError, true);
    assert.match(doc.text, /not a Google Sheet/);
    const beta = await call('beta', 'gdrive_sheet_read', {
      spreadsheetId: 'sheet-alpha-budget',
      range: 'A1',
    });
    assert.equal(beta.isError, true, "beta cannot read alpha's spreadsheet");
  });

  it('Sheets caps and A1 validation: oversized ranges and value blocks, malformed ranges and cells are refused before any Sheets call', async () => {
    fake.seen.length = 0;
    for (const [tool, args, re] of [
      [
        'gdrive_sheet_read',
        { spreadsheetId: 'sheet-alpha-budget', range: 'Plan!A1:Z1000' },
        /GDRIVE_MAX_CELLS/,
      ],
      [
        'gdrive_sheet_write',
        {
          spreadsheetId: 'sheet-alpha-budget',
          range: 'Plan!A1',
          values: Array.from({ length: 101 }, () => Array(100).fill(1)),
        },
        /GDRIVE_MAX_CELLS/,
      ],
      [
        'gdrive_sheet_write',
        { spreadsheetId: 'sheet-alpha-budget', range: 'Plan!A1/../x', values: [['x']] },
        /not an A1 range/,
      ],
      [
        'gdrive_sheet_write',
        { spreadsheetId: 'sheet-alpha-budget', range: 'Plan!A1', values: [[{ x: 1 }]] },
        /string, number, boolean or null|Invalid input at values\[0\]\[0\]/,
      ],
      [
        'gdrive_sheet_read',
        { spreadsheetId: 'sheet-alpha-budget', range: 'Plan!A1:' },
        /empty end cell|not an A1 range/,
      ],
    ] as const) {
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      const r = await call('alpha', tool, args as any);
      assert.equal(r.isError, true, JSON.stringify(args).slice(0, 80));
      assert.match(r.text, re);
    }
    assert.equal(
      fake.seen.some((x) => x.path.startsWith('/sheets/')),
      false,
    );
    const open = await call('alpha', 'gdrive_sheet_read', {
      spreadsheetId: 'sheet-alpha-budget',
      range: 'Plan!A:C',
      valueRenderOption: 'FORMULA',
    });
    assert.equal(open.isError, false, open.text);
    assert.equal(open.json.rows, 3);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(fake.seen.at(-1)!.path, /valueRenderOption=FORMULA/);
  });

  it('gdrive_get_file: metadata only, any file type, inside the allowlist only', async () => {
    const r = await call('alpha', 'gdrive_get_file', { fileId: 'file-alpha-deck' });
    assert.equal(r.isError, false, r.text);
    assert.deepEqual(
      {
        id: r.json.id,
        mimeType: r.json.mimeType,
        isFolder: r.json.isFolder,
        size: r.json.size,
        allowedRoot: r.json.allowedRoot,
      },
      {
        id: 'file-alpha-deck',
        mimeType: 'application/pdf',
        isFolder: false,
        size: 1048576,
        allowedRoot: 'fld-alpha-root',
      },
    );
    assert.equal(
      fake.seen.some((x) => /alt=media|export/.test(x.path)),
      false,
      'no content read',
    );
    const out = await call('alpha', 'gdrive_get_file', { fileId: 'sheet-outside' });
    assert.equal(out.isError, true);
  });

  it('gdrive_create_doc outside the allowlist is refused before any Drive write', async () => {
    for (const folderId of [
      'fld-elsewhere',
      'fld-beta-root',
      'fld-shared-root',
      'does-not-exist',
    ]) {
      fake.seen.length = 0;
      const r = await call('alpha', 'gdrive_create_doc', { folderId, title: 'Sneaky' });
      assert.equal(r.isError, true, folderId);
      assert.match(r.text, /not inside tenant 'alpha' allowlisted Drive folders|not found/i);
      assert.equal(
        fake.seen.some((s) => s.method === 'POST'),
        false,
        `no write for ${folderId}`,
      );
    }
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      fake.fixture.files.some((f: any) => f.name === 'Sneaky'),
      false,
    );
  });

  it('gdrive_append_doc (format plain): appends at the end of a Google Doc inside the allowlist; refuses non-Docs files and documents outside', async () => {
    const r = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-alpha-notes',
      text: 'Decision: ship it.\n',
      format: 'plain',
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.appendedChars, 'Decision: ship it.\n'.length);
    assert.equal(fake.docText('doc-alpha-notes'), 'Notes 2026-09-19\nDecision: ship it.\n');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const batch = fake.seen.find((s) => s.path.endsWith(':batchUpdate'))!;
    assert.equal(
      batch.body.requests[0].insertText.location.index,
      17,
      'insert before the final newline',
    );
    assert.equal(
      batch.body.requests[0].insertText.text,
      '\nDecision: ship it.',
      "appended as a new paragraph; the doc's final newline is kept",
    );
    fake.seen.length = 0;
    const md = await call('alpha', 'gdrive_append_doc', { docId: 'file-alpha-readme', text: 'x' });
    assert.equal(md.isError, true);
    assert.match(md.text, /Google Doc/);
    assert.equal(
      fake.seen.some((s) => s.path.endsWith(':batchUpdate')),
      false,
    );
    fake.seen.length = 0;
    const out = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-beta-board',
      text: 'alpha was here',
    });
    assert.equal(out.isError, true);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
      "no write to beta's document",
    );
    assert.equal(fake.docText('doc-beta-board').includes('alpha was here'), false);
  });

  it('gdrive_create_folder: creates a subfolder under an allowlisted folder; refuses elsewhere', async () => {
    const r = await call('alpha', 'gdrive_create_folder', {
      parentId: 'fld-alpha-root',
      name: 'Retro',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.id, /^fld-new-/);
    assert.equal(r.json.mimeType, FOLDER);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const create = fake.seen.find((s) => s.method === 'POST')!;
    assert.deepEqual(create.body, { name: 'Retro', mimeType: FOLDER, parents: ['fld-alpha-root'] });
    const nested = await call('alpha', 'gdrive_create_doc', {
      folderId: r.json.id,
      title: 'In the new folder',
    });
    assert.equal(
      nested.isError,
      false,
      'a folder the tenant just created is inside the allowlist subtree',
    );
    fake.seen.length = 0;
    const out = await call('alpha', 'gdrive_create_folder', {
      parentId: 'fld-elsewhere',
      name: 'Nope',
    });
    assert.equal(out.isError, true);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
    );
    const bad = await call('alpha', 'gdrive_create_folder', {
      parentId: 'fld-alpha-root',
      name: 'a/b',
    });
    assert.equal(bad.isError, true, 'slashes and control characters are refused in names');
  });

  it('gdrive_comment: creates an unanchored comment on a file inside the allowlist (Drive requires fields); refuses outside', async () => {
    const r = await call('alpha', 'gdrive_comment', {
      fileId: 'doc-alpha-prd',
      content: 'Reviewed by the owner persona.',
    });
    assert.equal(r.isError, false, r.text);
    assert.match(r.json.id, /^cmt-/);
    assert.equal(r.json.content, 'Reviewed by the owner persona.');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = fake.seen.find((s) => s.method === 'POST')!;
    assert.match(post.path, /^\/drive\/v3\/files\/doc-alpha-prd\/comments\?/);
    assert.match(post.path, /fields=/);
    fake.seen.length = 0;
    const out = await call('alpha', 'gdrive_comment', { fileId: 'doc-outside', content: 'hi' });
    assert.equal(out.isError, true);
    assert.equal(
      fake.seen.some((s) => s.method === 'POST'),
      false,
    );
    const empty = await call('alpha', 'gdrive_comment', {
      fileId: 'doc-alpha-prd',
      content: '   ',
    });
    assert.equal(empty.isError, true);
  });

  it("tenant isolation: beta reads and writes its own folder with its own (DWD) identity; every alpha call used alpha's identity; alpha never minted beta's", async () => {
    const list = await call('beta', 'gdrive_list_folder');
    assert.equal(list.isError, false, list.text);
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      list.json.files.map((f: any) => f.id),
      ['doc-beta-board'],
    );
    const doc = await call('beta', 'gdrive_get_doc', { fileId: 'doc-beta-board' });
    assert.equal(doc.json.text, 'BETA CONFIDENTIAL board figures\n');
    const w = await call('beta', 'gdrive_append_doc', {
      docId: 'doc-beta-board',
      text: 'Q3 update\n',
    });
    assert.equal(w.isError, false, w.text);
    for (const s of fake.seen.filter((s) => s.identity))
      assert.deepEqual(s.identity, { iss: BETA_SA, sub: 'docs@beta.example.test' });
    assert.ok(
      fake.signRequests.every((r) => r.gsa === BETA_SA),
      "signJwt only ever as beta's DWD service account",
    );
    // Beta cannot reach alpha's documents either.
    fake.seen.length = 0;
    const cross = await call('beta', 'gdrive_get_doc', { fileId: 'doc-alpha-prd' });
    assert.equal(cross.isError, true);
    assert.equal(cross.text.includes('Runway dashboard PRD'), false);
    assert.equal(
      fake.seen.some((s) => s.path.includes('/export')),
      false,
    );
    // Identities minted so far: alpha's key-based token(s) and beta's DWD token(s), nothing else.
    const issuers = new Set([...fake.tokens.values()].map((t) => t.iss));
    assert.deepEqual([...issuers].sort(), [ALPHA_SA, BETA_SA]);
  });

  it('an unconfigured tenant fails closed naming the secret; malformed ids are refused before any call', async () => {
    const r = await call('gamma', 'gdrive_list_folder');
    assert.equal(r.isError, true);
    assert.match(r.text, /int--gdrive--gamma--/);
    fake.seen.length = 0;
    const bad = await call('alpha', 'gdrive_get_doc', { fileId: '../../etc' });
    assert.equal(bad.isError, true);
    assert.equal(fake.seen.length, 0);
  });

  it('caps: text over GDRIVE_MAX_WRITE_CHARS is refused; Drive errors surface scrubbed', async () => {
    const big = await call('alpha', 'gdrive_append_doc', {
      docId: 'doc-alpha-notes',
      text: 'x'.repeat(200_001),
    });
    assert.equal(big.isError, true);
    assert.match(big.text, /GDRIVE_MAX_WRITE_CHARS/);
    fake.driveStatus = 503;
    try {
      const r = await call('alpha', 'gdrive_list_folder');
      assert.equal(r.isError, true);
      assert.match(r.text, /HTTP 503/);
      assert.equal(/ya29\./.test(r.text), false);
    } finally {
      fake.driveStatus = 200;
    }
  });
});
