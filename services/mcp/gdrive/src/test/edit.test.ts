/**
 * Spoke document capabilities (Casey 2026-10-08) end to end through the MCP endpoint against the fake Google:
 * trash-only delete with name confirmation and restore, rename/move/copy/upload/export inside the allowlist,
 * internal-only sharing (fail closed without a tenant policy, atomic refusal of any external recipient), comment
 * replies, in-place Docs section edits and find/replace with revision guards, Sheets structure operations, Slides,
 * and Office files stored in Drive read as text.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, beforeEach, describe, it } from 'node:test';
import { crc32 } from '../archive.js';
import { createApp } from '../server.js';
import { FakeGoogle, GSLIDES } from './fake-google.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }) as string;
const ALPHA_SA = 'alpha-docs@example-project.iam.gserviceaccount.com';
const SA_JSON = JSON.stringify({
  type: 'service_account',
  private_key_id: 'k1',
  private_key: PEM,
  client_email: ALPHA_SA,
  token_uri: 'https://oauth2.googleapis.com/token',
});

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type ToolResult = { text: string; isError: boolean; json: any };

/** A stored (uncompressed) ZIP with the given members: enough OOXML for the extractor. */
function zip(members: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(members)) {
    const data = Buffer.from(text, 'utf8');
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(members).length, 8);
  end.writeUInt16LE(Object.keys(members).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

describe('gdrive document capabilities (fake Google)', () => {
  const fake = new FakeGoogle();
  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;
  const audit: string[] = [];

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
  const writesSince = (from: number) =>
    fake
      .since(from)
      .filter(
        (s) =>
          s.method !== 'GET' &&
          !s.path.startsWith('/oauth') &&
          !s.path.startsWith('/iam') &&
          !s.path.startsWith('/metadata'),
      );
  const lockedBrand = {
    schemaVersion: 1,
    company: 'Brightwire',
    revision: 1,
    status: 'LOCKED' as const,
    colors: { primary: '#331956', secondary: '#5c4d7a', accent: '#fdc65c', muted: '#8a8494' },
    fonts: { heading: 'Manrope', body: 'Manrope' },
    logo: null,
    approval: { by: 'owner', at: '2026-09-27T12:00:00Z', evidence: 'Approved revision 1' },
  };
  const rgb = (hex: string) => ({
    red: parseInt(hex.slice(1, 3), 16) / 255,
    green: parseInt(hex.slice(3, 5), 16) / 255,
    blue: parseInt(hex.slice(5, 7), 16) / 255,
  });

  before(async () => {
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    const env = {
      ...fake.env(),
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__NOPOLICY__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__NOPOLICY__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['alpha.example.test'] }),
    } as NodeJS.ProcessEnv;
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as { port: number }).port;
    void audit;
  });
  after(() => {
    srv.close();
    fake.stop();
  });
  beforeEach(() => {
    fake.seen.length = 0;
  });

  it('gdrive_status reports trash-only delete and the internal sharing domains', async () => {
    const r = await call('alpha', 'gdrive_status');
    assert.equal(r.json.delete, 'trash-only (restorable)');
    assert.equal(r.json.sharing, 'internal-only');
    assert.deepEqual(r.json.internalDomains, ['alpha.example.test']);
    const n = await call('nopolicy', 'gdrive_status');
    assert.equal(n.json.sharing, 'off');
  });

  it('gdrive_trash: needs the exact name, never touches an allowlisted root or a file outside; restore brings it back', async () => {
    const wrong = await call('alpha', 'gdrive_trash', {
      fileId: 'doc-alpha-notes',
      confirmName: 'Meeting',
    });
    assert.equal(wrong.isError, true);
    assert.match(wrong.text, /does not match/);
    const root = await call('alpha', 'gdrive_trash', {
      fileId: 'fld-alpha-root',
      confirmName: 'Alpha Projects',
    });
    assert.equal(root.isError, true);
    assert.match(root.text, /allowlisted root/);
    const outside = await call('alpha', 'gdrive_trash', {
      fileId: 'doc-outside',
      confirmName: 'Unrelated memo',
    });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /not inside tenant 'alpha' allowlisted/);
    assert.equal(writesSince(0).length, 0, 'no Drive write for any refusal');

    const ok = await call('alpha', 'gdrive_trash', {
      fileId: 'doc-alpha-notes',
      confirmName: 'Meeting notes',
    });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.json.trashed, true);
    assert.match(ok.json.restorable, /Trash/);
    assert.equal(fake.file('doc-alpha-notes').trashed, true);
    assert.ok(
      !fake.seen.some(
        (s) => s.method === 'DELETE' && s.path.startsWith('/drive/v3/files/doc-alpha-notes'),
      ),
      'never a permanent delete',
    );

    const listed = await call('alpha', 'gdrive_list_folder', {
      folderId: 'fld-alpha-root',
      trashed: true,
    });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.ok(listed.json.files.some((f: any) => f.id === 'doc-alpha-notes'));

    const back = await call('alpha', 'gdrive_restore', { fileId: 'doc-alpha-notes' });
    assert.equal(back.isError, false, back.text);
    assert.equal(fake.file('doc-alpha-notes').trashed, false);
  });

  it('rename, move (inside the allowlist only), copy with conversion, upload and replace, export', async () => {
    const ren = await call('alpha', 'gdrive_rename', {
      fileId: 'file-alpha-readme',
      name: 'README-v2.md',
    });
    assert.equal(ren.json.previousName, 'README.md');
    assert.equal(fake.file('file-alpha-readme').name, 'README-v2.md');

    const out = await call('alpha', 'gdrive_move', {
      fileId: 'file-alpha-readme',
      folderId: 'fld-elsewhere',
    });
    assert.equal(out.isError, true, 'destination outside the allowlist');
    const loop = await call('alpha', 'gdrive_move', {
      fileId: 'fld-alpha-sub',
      folderId: 'fld-alpha-sub',
    });
    assert.equal(loop.isError, true);
    const mv = await call('alpha', 'gdrive_move', {
      fileId: 'file-alpha-readme',
      folderId: 'fld-alpha-sub',
    });
    assert.equal(mv.isError, false, mv.text);
    assert.deepEqual(fake.file('file-alpha-readme').parents, ['fld-alpha-sub']);

    const up = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'notes.md',
      text: '# Hello\n',
    });
    assert.equal(up.isError, false, up.text);
    assert.equal(fake.fixture.media[up.json.id], '# Hello\n');
    const rep = await call('alpha', 'gdrive_upload_file', {
      fileId: up.json.id,
      text: '# Hello again\n',
    });
    assert.equal(rep.json.replaced, true);
    assert.equal(fake.fixture.media[up.json.id], '# Hello again\n');
    const both = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'x.txt',
      text: 'a',
      base64: 'YQ==',
    });
    assert.equal(both.isError, true);
    const gdoc = await call('alpha', 'gdrive_upload_file', { fileId: 'doc-alpha-prd', text: 'x' });
    assert.equal(gdoc.isError, true, 'Google files are edited, not replaced');

    const docx = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'Contract.docx',
      base64: Buffer.from('PK fake').toString('base64'),
    });

    // attachmentBase64: a third content source (the base64 gmail_get_message returns), same multipart upload.
    const attBytes = 'plain attachment bytes not-a-jwt';
    const att = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'Attachment.txt',
      attachmentBase64: Buffer.from(attBytes, 'utf8').toString('base64'),
    });
    assert.equal(att.isError, false, att.text);
    assert.equal(fake.fixture.media[att.json.id], attBytes);
    const attRep = await call('alpha', 'gdrive_upload_file', {
      fileId: att.json.id,
      attachmentBase64: Buffer.from('replacement bytes', 'utf8').toString('base64'),
    });
    assert.equal(attRep.isError, false, attRep.text);
    assert.equal(attRep.json.replaced, true);
    assert.equal(fake.fixture.media[att.json.id], 'replacement bytes');
    const beforeRefusals = fake.seen.length;
    const unresolved = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'x.txt',
      gmailAttachment: { mailbox: 'sales@example.com', id: 'msg123', index: 0 },
    });
    assert.equal(unresolved.isError, true, 'an older gateway cannot silently ignore a reference');
    assert.match(unresolved.text, /requires a governed gateway/);
    const twoWithText = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'x.txt',
      text: 'a',
      attachmentBase64: 'YQ==',
    });
    assert.equal(twoWithText.isError, true, 'text and attachmentBase64 are two content sources');
    assert.match(twoWithText.text, /exactly one of text/);
    const twoWithB64 = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'x.txt',
      base64: 'YQ==',
      attachmentBase64: 'YQ==',
    });
    assert.equal(twoWithB64.isError, true, 'base64 and attachmentBase64 are two content sources');
    const badB64 = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-alpha-sub',
      name: 'x.txt',
      attachmentBase64: 'not-base64!',
    });
    assert.equal(badB64.isError, true, 'attachmentBase64 is validated like base64');
    const outside = await call('alpha', 'gdrive_upload_file', {
      folderId: 'fld-elsewhere',
      name: 'x.txt',
      attachmentBase64: 'YQ==',
    });
    assert.equal(outside.isError, true, 'destination outside the allowlist');
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      fake.seen.slice(beforeRefusals).some((s: any) => s.method !== 'GET'),
      false,
      'no Drive write for any refusal',
    );

    const conv = await call('alpha', 'gdrive_copy', {
      fileId: docx.json.id,
      convertToGoogle: true,
    });
    assert.equal(conv.isError, false, conv.text);
    assert.equal(conv.json.mimeType, 'application/vnd.google-apps.document');
    assert.equal(conv.json.name, 'Contract');

    const ex = await call('alpha', 'gdrive_export', { fileId: 'doc-alpha-prd', format: 'docx' });
    assert.equal(ex.isError, false, ex.text);
    assert.equal(ex.json.name, 'PRD - Runway dashboard.docx');
    const bad = await call('alpha', 'gdrive_export', { fileId: 'doc-alpha-prd', format: 'xlsx' });
    assert.equal(bad.isError, true);

    const revs = await call('alpha', 'gdrive_list_revisions', { fileId: 'doc-alpha-prd' });
    assert.equal(revs.json.revisions.length, 2);
  });

  it('gdrive_share is internal-only and atomic; refused without a tenant policy; unshare keeps owner, inherited and own grants', async () => {
    const none = await call('nopolicy', 'gdrive_share', {
      fileId: 'doc-alpha-prd',
      recipients: [{ email: 'ana@alpha.example.test', role: 'reader' }],
    });
    assert.equal(none.isError, true);
    assert.match(none.text, /internalDomains/);

    for (const recipients of [
      [
        { email: 'ana@alpha.example.test', role: 'writer' },
        { email: 'eve@evil.test', role: 'reader' },
      ],
      [{ email: 'x@alpha.example.test.evil.test', role: 'reader' }],
      [{ email: 'x@notalpha.example.test', role: 'reader' }],
      [{ domain: 'gmail.com', role: 'reader' }],
    ]) {
      const r = await call('alpha', 'gdrive_share', { fileId: 'doc-alpha-prd', recipients });
      assert.equal(r.isError, true, JSON.stringify(recipients));
    }
    assert.equal(writesSince(0).length, 0, 'nothing shared when any recipient is external');
    const owner = await call('alpha', 'gdrive_share', {
      fileId: 'doc-alpha-prd',
      recipients: [{ email: 'ana@alpha.example.test', role: 'owner' }],
    });
    assert.equal(owner.isError, true);

    const ok = await call('alpha', 'gdrive_share', {
      fileId: 'doc-alpha-prd',
      recipients: [
        { email: 'Ana@Alpha.Example.Test', role: 'commenter' },
        { email: 'ops@eu.alpha.example.test', type: 'group', role: 'reader' },
      ],
      notify: false,
    });
    assert.equal(ok.isError, false, ok.text);
    assert.equal(ok.json.granted.length, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = fake.seen.find(
      (s) => s.method === 'POST' && s.path.startsWith('/drive/v3/files/doc-alpha-prd/permissions'),
    )!;
    assert.match(post.path, /sendNotificationEmail=false/);

    const perms = await call('alpha', 'gdrive_list_permissions', { fileId: 'doc-alpha-prd' });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const ana = perms.json.permissions.find((p: any) => p.email === 'ana@alpha.example.test');
    assert.ok(ana);
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal(perms.json.permissions.find((p: any) => p.id === 'perm-drive').inherited, true);
    assert.equal(
      (
        await call('alpha', 'gdrive_unshare', {
          fileId: 'doc-alpha-prd',
          permissionId: 'perm-owner',
        })
      ).isError,
      true,
    );
    assert.equal(
      (
        await call('alpha', 'gdrive_unshare', {
          fileId: 'doc-alpha-prd',
          permissionId: 'perm-drive',
        })
      ).isError,
      true,
    );
    const rm = await call('alpha', 'gdrive_unshare', {
      fileId: 'doc-alpha-prd',
      permissionId: ana.id,
    });
    assert.equal(rm.isError, false, rm.text);
  });

  it('comments: list open ones, reply and resolve', async () => {
    const c = await call('alpha', 'gdrive_comment', {
      fileId: 'doc-alpha-prd',
      content: 'Is the date right?',
    });
    const list = await call('alpha', 'gdrive_list_comments', { fileId: 'doc-alpha-prd' });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.ok(list.json.comments.some((x: any) => x.id === c.json.id));
    const r = await call('alpha', 'gdrive_comment_reply', {
      fileId: 'doc-alpha-prd',
      commentId: c.json.id,
      content: 'Fixed.',
      resolve: true,
    });
    assert.equal(r.isError, false, r.text);
    const after = await call('alpha', 'gdrive_list_comments', { fileId: 'doc-alpha-prd' });
    assert.ok(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      !after.json.comments.some((x: any) => x.id === c.json.id),
      'resolved comments are hidden by default',
    );
  });

  it('Docs: outline, replace a section, delete a section, append, find/replace with expectedCount and revision guard', async () => {
    const created = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Plan',
      text: '## Goals\nShip v1.\n## Risks\nOld risk one.\nOld risk two.\n### Detail\nNested.\n## Budget\nTen dollars.',
    });
    const id = created.json.id;
    const outline = await call('alpha', 'gdrive_doc_outline', { docId: id });
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      outline.json.headings.map((h: any) => h.text),
      ['Goals', 'Risks', 'Detail', 'Budget'],
    );

    const rep = await call('alpha', 'gdrive_doc_section', {
      docId: id,
      heading: 'risks',
      action: 'replace',
      text: '- New risk\n- **Bold** risk',
    });
    assert.equal(rep.isError, false, rep.text);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    let lines = fake.doc(id)!.outline();
    assert.ok(lines.includes('HEADING_1|Risks'));
    assert.ok(lines.some((l) => l.includes('|New risk')));
    assert.ok(
      !lines.some((l) => l.includes('Old risk') || l.includes('Detail')),
      'the subsection went with its parent section',
    );
    assert.ok(lines.includes('HEADING_1|Budget'), 'the next section is untouched');
    assert.ok(
      !lines.some((l) => l.startsWith('HEADING_1') && l.includes('New risk')),
      'new paragraphs do not inherit the heading style',
    );

    const del = await call('alpha', 'gdrive_doc_section', {
      docId: id,
      heading: 'Goals',
      action: 'delete',
    });
    assert.equal(del.isError, false, del.text);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    lines = fake.doc(id)!.outline();
    assert.ok(!lines.some((l) => l.includes('Goals') || l.includes('Ship v1')));

    const app = await call('alpha', 'gdrive_doc_section', {
      docId: id,
      heading: 'Budget',
      action: 'append_to',
      text: 'Plus tax.',
      format: 'plain',
    });
    assert.equal(app.isError, false, app.text);
    assert.ok(
      fake.docText(id).includes('Ten dollars.\nPlus tax.'),
      JSON.stringify(fake.docText(id)),
    );

    const lastRep = await call('alpha', 'gdrive_doc_section', {
      docId: id,
      heading: 'Budget',
      action: 'replace',
      text: 'Twenty dollars.',
    });
    assert.equal(lastRep.isError, false, lastRep.text);
    assert.ok(
      fake.docText(id).includes('Twenty dollars.') && !fake.docText(id).includes('Ten dollars'),
    );

    const missing = await call('alpha', 'gdrive_doc_section', {
      docId: id,
      heading: 'Nope',
      action: 'delete',
    });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /gdrive_doc_outline/);

    const count = await call('alpha', 'gdrive_doc_replace_text', {
      docId: id,
      find: 'risk',
      replace: 'issue',
      matchCase: false,
      expectedCount: 9,
    });
    assert.equal(count.isError, true);
    assert.match(count.text, /expected 9/);
    const fr = await call('alpha', 'gdrive_doc_replace_text', {
      docId: id,
      find: 'risk',
      replace: '',
      expectedCount: 2,
    });
    assert.equal(fr.isError, false, fr.text);
    assert.equal(fr.json.occurrencesChanged, 2);
    assert.equal(fr.json.deleted, true);

    const stale = await call('alpha', 'gdrive_doc_replace_text', {
      docId: id,
      find: 'Twenty',
      replace: 'Thirty',
      revisionId: 'rev-old',
    });
    assert.equal(stale.isError, true, 'a concurrent edit is a conflict, not an overwrite');
    assert.ok(fake.docText(id).includes('Twenty'));
  });

  it('Sheets: delete rows, clear, rename and delete tabs (never the last), find/replace, format; refused outside', async () => {
    const sh = await call('alpha', 'gdrive_sheet_create', {
      folderId: 'fld-alpha-sub',
      title: 'Tracker',
      sheets: [{ title: 'Main', header: ['a', 'b'] }, { title: 'Old' }],
    });
    const id = sh.json.id;
    await call('alpha', 'gdrive_sheet_append', {
      spreadsheetId: id,
      range: 'Main!A:B',
      values: [
        ['1', 'x'],
        ['2', 'y'],
        ['3', 'z'],
      ],
    });
    const r = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: id,
      operations: [
        { op: 'delete_rows', sheet: 'Main', at: 3, count: 1 },
        { op: 'find_replace', find: 'z', replace: 'zz' },
        { op: 'format', range: 'Main!A1:B1', bold: true, backgroundColor: '#1F4E79' },
        { op: 'rename_tab', sheet: 'Main', title: 'Live' },
        { op: 'delete_tab', sheet: 'Old', confirmTitle: 'Old' },
        { op: 'freeze', sheet: 'Main', rows: 1 },
      ],
    });
    assert.equal(r.isError, false, r.text);
    const book = fake.fixture.sheets[id];
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      book.sheets.map((s: any) => s.title),
      ['Live'],
    );
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      book.sheets[0].rows.map((row: any[]) => row[0]),
      ['a', '1', '3'],
    );
    assert.equal(book.sheets[0].rows[2][1], 'zz');
    assert.equal(r.json.occurrencesChanged, 1);

    const last = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: id,
      operations: [{ op: 'delete_tab', sheet: 'Live', confirmTitle: 'Live' }],
    });
    assert.equal(last.isError, true);
    assert.match(last.text, /at least one tab/);
    const confirm = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: id,
      operations: [
        { op: 'add_tab', title: 'B' },
        { op: 'delete_tab', sheet: 'B', confirmTitle: 'b' },
      ],
    });
    assert.equal(
      confirm.isError,
      true,
      'a tab added in the same batch is not yet known; confirmTitle must match exactly',
    );
    const clear = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: id,
      operations: [{ op: 'clear', range: 'Live!A2:B3' }],
    });
    assert.equal(clear.isError, false, clear.text);
    assert.equal(book.sheets[0].rows[1][0], '');
    const unknown = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: id,
      operations: [{ op: 'drop_everything' }],
    });
    assert.equal(unknown.isError, true);
    const outside = await call('alpha', 'gdrive_sheet_update', {
      spreadsheetId: 'sheet-outside',
      operations: [{ op: 'clear', range: 'A1' }],
    });
    assert.equal(outside.isError, true);
  });

  it('Slides: create with slides and notes, read ids, edit (replace, set text, move, delete, never the last slide)', async () => {
    const c = await call('alpha', 'gdrive_slides_create', {
      folderId: 'fld-alpha-sub',
      title: 'Board deck',
      slides: [
        { layout: 'TITLE', title: 'Q3 review', body: 'Brightwire' },
        { title: 'Numbers', body: 'Revenue up', notes: 'Say it slowly' },
      ],
    });
    assert.equal(c.isError, false, c.text);
    const id = c.json.id;
    assert.equal(fake.file(id).mimeType, GSLIDES);
    const read = await call('alpha', 'gdrive_slides_read', { presentationId: id });
    assert.equal(read.json.slideCount, 2, 'the blank starter slide was replaced');
    assert.equal(read.json.slides[1].notes, 'Say it slowly');
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const body = read.json.slides[1].elements.find((e: any) => e.placeholder === 'BODY');
    assert.equal(body.text, 'Revenue up');

    const u = await call('alpha', 'gdrive_slides_update', {
      presentationId: id,
      operations: [
        { op: 'replace_text', find: 'Q3', replace: 'Q4' },
        { op: 'set_text', objectId: body.objectId, text: 'Revenue up 12%' },
        { op: 'add_slide', layout: 'TITLE_AND_BODY', title: 'Next steps', at: 1 },
        { op: 'move_slide', slideId: read.json.slides[0].slideId, to: 3 },
        { op: 'set_notes', slideId: read.json.slides[1].slideId, text: '' },
      ],
    });
    assert.equal(u.isError, false, u.text);
    const deck = fake.fixture.slides[id];
    assert.equal(deck.slides[0].elements[0].text, 'Next steps');
    assert.equal(deck.slides[2].elements[0].text, 'Q4 review');
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      deck.slides[1].elements.find((e: any) => e.placeholder === 'BODY').text,
      'Revenue up 12%',
    );
    assert.equal(deck.slides[1].notes, '');

    // `to` is the final position, forward and backward (live canary: Slides counts insertionIndex before the move).
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const before = deck.slides.map((s: any) => s.objectId);
    const fwd = await call('alpha', 'gdrive_slides_update', {
      presentationId: id,
      operations: [{ op: 'move_slide', slideId: before[0], to: 3 }],
    });
    assert.equal(fwd.isError, false, fwd.text);
    assert.deepEqual(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      deck.slides.map((s: any) => s.objectId),
      [before[1], before[2], before[0]],
    );
    const back = await call('alpha', 'gdrive_slides_update', {
      presentationId: id,
      operations: [
        { op: 'move_slide', slideId: before[0], to: 1 },
        { op: 'duplicate_slide', slideId: before[0] },
      ],
    });
    assert.equal(back.isError, false, back.text);
    assert.equal(deck.slides[0].objectId, before[0]);
    assert.equal(deck.slides.length, 4);
    const dupId = deck.slides[1].objectId;
    assert.equal(
      (
        await call('alpha', 'gdrive_slides_update', {
          presentationId: id,
          operations: [{ op: 'delete_slide', slideId: dupId }],
        })
      ).isError,
      false,
    );

    const del = await call('alpha', 'gdrive_slides_update', {
      presentationId: id,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      operations: deck.slides.map((s: any) => ({ op: 'delete_slide', slideId: s.objectId })),
    });
    assert.equal(del.isError, true);
    assert.match(del.text, /at least one slide/);
    assert.equal(deck.slides.length, 3, 'an invalid batch changes nothing');

    const stale = await call('alpha', 'gdrive_slides_update', {
      presentationId: id,
      revisionId: 'srev-old',
      operations: [{ op: 'replace_text', find: 'Q4', replace: 'Q5' }],
    });
    assert.equal(stale.isError, true);

    const text = await call('alpha', 'gdrive_get_doc', { fileId: id });
    assert.equal(text.json.textSource, 'google-slides');
    assert.match(text.json.text, /Q4 review/);
  });

  it('gdrive_get_doc reads a PowerPoint file stored in Drive', async () => {
    const pptx = zip({
      '[Content_Types].xml': '<Types/>',
      'ppt/presentation.xml': '<p:presentation/>',
      'ppt/slides/slide1.xml': '<p:sld><a:p><a:r><a:t>Hello deck</a:t></a:r></a:p></p:sld>',
    });
    fake.fixture.files.push({
      id: 'file-alpha-pptx',
      name: 'Pitch.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      parents: ['fld-alpha-root'],
      size: String(pptx.length),
    });
    fake.fixture.media['file-alpha-pptx'] = pptx;
    const r = await call('alpha', 'gdrive_get_doc', { fileId: 'file-alpha-pptx' });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.textSource, 'office');
    assert.match(r.json.text, /Hello deck/);
  });

  it('gdrive_doc_apply_brand restyles in place: same id, body text unchanged, header fill #fdc65c and borders #331956', async () => {
    const created = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Task order',
      text: 'Keep this sentence.\n\n| Phase | Cost |\n|---|---|\n| P0 | 10 USD |\n',
    });
    assert.equal(created.isError, false, created.text);
    const id = created.json.id as string;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const before = fake.doc(id)!.text();
    const mark = fake.seen.length;
    const applied = await call('alpha', 'gdrive_doc_apply_brand', {
      docId: id,
      brand: lockedBrand,
    });
    assert.equal(applied.isError, false, applied.text);
    assert.equal(applied.json.id, id);
    assert.equal(applied.json.branding, 'approved profile');
    assert.equal(applied.json.headerLogo, 'omitted');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.doc(id)!.text(), before, 'body text is unchanged');
    const reqs = fake
      .since(mark)
      .filter((s) => s.path.endsWith(':batchUpdate'))
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      .flatMap((s) => s.body.requests as any[]);
    assert.equal(
      reqs.some((r) => r.insertText || r.deleteContentRange || r.replaceAllText || r.insertTable),
      false,
      'brand apply does not rewrite body text',
    );
    assert.equal(
      reqs.some((r) => r.createHeader || r.insertInlineImage),
      false,
      'logo null does not create a header',
    );
    const cells = reqs.filter((r) => r.updateTableCellStyle);
    assert.equal(cells.length, 4, 'every cell is styled');
    const headers = cells.filter((r) => r.updateTableCellStyle.tableCellStyle.backgroundColor);
    assert.equal(headers.length, 2);
    for (const header of headers) {
      const style = header.updateTableCellStyle.tableCellStyle;
      assert.deepEqual(style.backgroundColor.color.rgbColor, rgb('#fdc65c'));
      for (const side of ['borderTop', 'borderBottom', 'borderLeft', 'borderRight'])
        assert.deepEqual(style[side].color.color.rgbColor, rgb('#331956'));
    }
    for (const cell of cells)
      for (const side of ['borderTop', 'borderBottom', 'borderLeft', 'borderRight'])
        assert.deepEqual(
          cell.updateTableCellStyle.tableCellStyle[side].color.color.rgbColor,
          rgb('#331956'),
        );
    assert.equal(
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      (fake.doc(id)!.namedStyles.HEADING_1 as any).textStyle.weightedFontFamily.fontFamily,
      'Manrope',
    );
    const draft = await call('alpha', 'gdrive_doc_apply_brand', {
      docId: id,
      brand: { ...lockedBrand, status: 'DRAFT', approval: null },
    });
    assert.equal(draft.isError, false, draft.text);
    assert.equal(draft.json.id, id);
    assert.equal(draft.json.branding, 'standard');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(fake.doc(id)!.text(), before);
  });

  it('gdrive_doc_apply_brand reuses an existing default header and still leaves body text alone', async () => {
    const created = await call('alpha', 'gdrive_create_doc', {
      folderId: 'fld-alpha-sub',
      title: 'Letterhead',
      text: 'Body stays.\n',
    });
    assert.equal(created.isError, false, created.text);
    const id = created.json.id as string;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const doc = fake.doc(id)!;
    doc.defaultHeaderId = 'kix.header.existing';
    doc.headers['kix.header.existing'] = { headerId: 'kix.header.existing' };
    const before = doc.text();
    const mark = fake.seen.length;
    const logo = { sha256: 'ab'.repeat(32), publicUrl: 'https://example.com/logo.png' };
    const applied = await call('alpha', 'gdrive_doc_apply_brand', {
      docId: id,
      brand: { ...lockedBrand, logo },
    });
    assert.equal(applied.isError, false, applied.text);
    assert.equal(applied.json.id, id);
    assert.equal(applied.json.headerLogo, 'reused');
    assert.equal(doc.text(), before);
    const reqs = fake
      .since(mark)
      .filter((s) => s.path.endsWith(':batchUpdate'))
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      .flatMap((s) => s.body.requests as any[]);
    assert.equal(
      reqs.some((r) => r.createHeader),
      false,
      'an existing default header is not created again',
    );
    assert.equal(
      reqs.find((r) => r.insertInlineImage).insertInlineImage.endOfSegmentLocation.segmentId,
      'kix.header.existing',
    );
    assert.equal(
      reqs.some((r) => r.insertText || r.deleteContentRange || r.replaceAllText),
      false,
    );
    const outside = await call('alpha', 'gdrive_doc_apply_brand', {
      docId: 'doc-outside',
      brand: lockedBrand,
    });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /allowlisted/);
  });

  it('every new write honours the kill switch before any Google call', async () => {
    const { app } = createApp({
      ...fake.env(),
      GDRIVE_WRITES_ENABLED: 'false',
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
    } as NodeJS.ProcessEnv);
    const s2 = app.listen(0, '127.0.0.1');
    await new Promise((r) => s2.once('listening', r));
    const savedPort = port;
    port = (s2.address() as { port: number }).port;
    try {
      for (const [name, args] of [
        ['gdrive_trash', { fileId: 'doc-alpha-prd', confirmName: 'PRD - Runway dashboard' }],
        ['gdrive_doc_section', { docId: 'doc-alpha-prd', heading: 'x', action: 'delete' }],
        ['gdrive_doc_apply_brand', { docId: 'doc-alpha-prd', brand: lockedBrand }],
        [
          'gdrive_sheet_update',
          { spreadsheetId: 'sheet-alpha-budget', operations: [{ op: 'clear', range: 'A1' }] },
        ],
        [
          'gdrive_slides_update',
          { presentationId: 'x', operations: [{ op: 'delete_slide', slideId: 'p' }] },
        ],
        [
          'gdrive_slides_insert_image',
          { presentationId: 'x', slideId: 'p', imageBase64: 'iVBORw0KGgo=' },
        ],
        [
          'gdrive_share',
          {
            fileId: 'doc-alpha-prd',
            recipients: [{ email: 'a@alpha.example.test', role: 'reader' }],
          },
        ],
      ] as const) {
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        const r = await call('alpha', name, args as any);
        assert.equal(r.isError, true, name);
        assert.match(r.text, /GDRIVE_WRITES_ENABLED=false/, name);
      }
      assert.equal(fake.seen.length, 0);
    } finally {
      port = savedPort;
      s2.close();
    }
  });
});
