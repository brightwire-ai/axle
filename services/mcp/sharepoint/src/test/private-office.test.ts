import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { parseActorAcl } from '../actor-acl.js';
import { crc32 } from '../archive.js';
import { hubAgentToolRefusal } from '../hub-agent.js';
import {
  assertOfficeDocx,
  DOCX_MIME,
  officeReceipt,
  parsePrivateOffice,
  rememberOfficeSave,
} from '../private-office.js';
import { TenantHeader } from '../tenant-header.js';

const turn = '11111111-1111-4111-8111-111111111111';
const office = () => ({ tenant: 'alpha', turn, expires: Date.now() + 60000 });
const acl = parseActorAcl({ hubAgent: true });
const audit = 'Hub agent (Carlos) for Casey';
const scope = () => ({ audit, grants: [], fetchMalformed: false, office: office() });
type Member = { name: string; data: Buffer; method?: 0 | 8; flags?: number; zip64?: boolean };

/** Builds a ZIP in memory; `zip64` members carry saturated 32-bit fields plus a ZIP64 extra. */
function buildZip(members: Member[], opts: { zip64End?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const cens: Buffer[] = [];
  let offset = 0;
  for (const m of members) {
    const method = m.method ?? 8;
    const name = Buffer.from(m.name, 'utf8');
    const body = method === 8 ? deflateRawSync(m.data) : m.data;
    const crc = crc32(m.data);
    const flags = (m.flags ?? 0) | 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE((46 << 9) | (9 << 5) | 29, 12); // 2026-09-29
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(m.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, body);

    let extra = Buffer.alloc(0);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(flags, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE((46 << 9) | (9 << 5) | 29, 14);
    cen.writeUInt32LE(crc, 16);
    if (m.zip64) {
      cen.writeUInt32LE(0xffffffff, 20);
      cen.writeUInt32LE(0xffffffff, 24);
      cen.writeUInt32LE(0xffffffff, 42);
      extra = Buffer.alloc(4 + 24);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(m.data.length), 4);
      extra.writeBigUInt64LE(BigInt(body.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    } else {
      cen.writeUInt32LE(body.length, 20);
      cen.writeUInt32LE(m.data.length, 24);
      cen.writeUInt32LE(offset, 42);
    }
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt16LE(extra.length, 30);
    cen.writeUInt16LE(0, 32);
    cens.push(cen, name, extra);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(cens);
  const parts = [...locals, cd];
  const cdOffset = offset;
  if (opts.zip64End) {
    const z64 = Buffer.alloc(56);
    z64.writeUInt32LE(0x06064b50, 0);
    z64.writeBigUInt64LE(44n, 4);
    z64.writeBigUInt64LE(BigInt(members.length), 24);
    z64.writeBigUInt64LE(BigInt(members.length), 32);
    z64.writeBigUInt64LE(BigInt(cd.length), 40);
    z64.writeBigUInt64LE(BigInt(cdOffset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(cdOffset + cd.length), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z64, loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(opts.zip64End ? 0xffff : members.length, 8);
  eocd.writeUInt16LE(opts.zip64End ? 0xffff : members.length, 10);
  eocd.writeUInt32LE(opts.zip64End ? 0xffffffff : cd.length, 12);
  eocd.writeUInt32LE(opts.zip64End ? 0xffffffff : cdOffset, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
}

function docx() {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<Types>application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml</Types>',
      ),
    },
    {
      name: 'word/document.xml',
      data: Buffer.from('<w:document xmlns:w="x"><w:body/></w:document>'),
    },
  ]);
}
test('scope rejects wrong tenant, expiry, extra keys and malformed ids', () => {
  const v = office();
  assert.deepEqual(parsePrivateOffice(JSON.stringify(v), 'alpha'), v);
  for (const bad of [
    { ...v, tenant: 'beta' },
    { ...v, expires: Date.now() - 1 },
    { ...v, expires: Date.now() + 72000000 },
    { ...v, turn: 'bad' },
    { ...v, write: true },
  ])
    assert.equal(parsePrivateOffice(JSON.stringify(bad), 'alpha'), null);
});
test('only audited private turns discover folders or create new DOCX; no broader writes', () => {
  for (const name of ['sharepoint_list_folder', 'sharepoint_get_item', 'sharepoint_upload_file']) {
    const args = { name: 'Memo.docx', conflict: 'fail' };
    assert.equal(hubAgentToolRefusal(name, args, 'alpha', acl, scope()), null);
    for (const s of [
      { ...scope(), office: undefined },
      { ...scope(), audit: '' },
      { ...scope(), office: { ...office(), tenant: 'beta' } },
    ])
      assert.match(hubAgentToolRefusal(name, args, 'alpha', acl, s) || '', /allowlist/);
    assert.match(
      hubAgentToolRefusal(name, args, 'alpha', parseActorAcl({ hubAgent: false }), scope()) || '',
      /switched off/,
    );
  }
  for (const name of [
    'sharepoint_delete_item',
    'sharepoint_replace_file',
    'sharepoint_create_folder',
    'sharepoint_create_link',
    'sharepoint_get_doc',
    'sharepoint_search',
  ])
    assert.match(hubAgentToolRefusal(name, {}, 'alpha', acl, scope()) || '', /allowlist/);
  for (const args of [
    { name: 'a.txt' },
    { name: 'a.docx', conflict: 'replace' },
    { name: 'a.docx', conflict: 'rename' },
    { name: 'a.docx', content_text: 'hi' },
    { name: '../a.docx' },
  ])
    assert.match(
      hubAgentToolRefusal('sharepoint_upload_file', args, 'alpha', acl, scope()) || '',
      /new DOCX/,
    );
});
test('download requires same tenant, turn, site, drive, saved item and unchanged digest', () => {
  const s = scope(),
    bytes = docx();
  const args = { site_id: 'site', drive_id: 'drive', item_id: 'created' };
  assert.notEqual(hubAgentToolRefusal('sharepoint_download_file', args, 'alpha', acl, s), null);
  rememberOfficeSave(s.office, 'site', 'drive', 'created', bytes);
  assert.equal(hubAgentToolRefusal('sharepoint_download_file', args, 'alpha', acl, s), null);
  assert.equal(officeReceipt(s.office, 'site', 'drive', 'created', bytes), true);
  assert.equal(officeReceipt(s.office, 'site', 'drive', 'created', Buffer.from('changed')), false);
  // biome-ignore-start lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  for (const [site, drive, item] of [
    ['other', 'drive', 'created'],
    ['site', 'other', 'created'],
    ['site', 'drive', 'existing'],
  ])
    assert.equal(officeReceipt(s.office, site!, drive!, item!), false);
  // biome-ignore-end lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.equal(
    officeReceipt({ ...s.office, turn: turn.replace(/^1/, '2') }, 'site', 'drive', 'created'),
    false,
  );
  assert.equal(officeReceipt({ ...s.office, tenant: 'beta' }, 'site', 'drive', 'created'), false);
});
test('DOCX checks reject renamed files, PK-only bytes, missing Word parts and macros', async () => {
  await assertOfficeDocx('Memo.docx', DOCX_MIME, docx());
  await assert.rejects(assertOfficeDocx('Memo.txt', DOCX_MIME, docx()));
  await assert.rejects(assertOfficeDocx('Memo.docx', 'application/zip', docx()));
  await assert.rejects(assertOfficeDocx('Memo.docx', DOCX_MIME, Buffer.from('PK\x03\x04')));
  await assert.rejects(
    assertOfficeDocx(
      'Memo.docx',
      DOCX_MIME,
      buildZip([{ name: 'file.txt', data: Buffer.from('hi') }]),
    ),
  );
  await assert.rejects(
    assertOfficeDocx(
      'Memo.docx',
      DOCX_MIME,
      buildZip([{ name: 'word/vbaProject.bin', data: Buffer.from('macro') }]),
    ),
  );
});
test('a4 binds office scope; a2 cannot acquire it; swapped tenant or scope fails closed', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519'),
    now = Date.now();
  const th = new TenantHeader({
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    now: () => now,
  });
  const raw = JSON.stringify(office());
  const h = {
    'x-axle-tenant': 'alpha',
    'x-axle-request-id': 'r',
    'x-axle-actor': 'hub-agent',
    'x-axle-hub-agent-audit': audit,
    'x-axle-private-office': raw,
  };
  const sig = (v: string, tail: string) =>
    `${v}.${now}.${sign(null, Buffer.from(`alpha\nhub-agent\nr\n${now}\n${audit}\n${tail}`), privateKey).toString('base64url')}`;
  const signed = { ...h, 'x-axle-actor-signature': sig('a4', `\n${raw}`) };
  assert.deepEqual(th.resolveTurn(signed).hubAgent.office, JSON.parse(raw));
  assert.equal(
    th.resolveTurn({
      ...signed,
      'x-axle-private-office': JSON.stringify({ ...office(), turn: turn.replace(/^1/, '2') }),
    }).actor,
    null,
  );
  assert.equal(th.resolveTurn({ ...signed, 'x-axle-tenant': 'beta' }).actor, null);
  assert.equal(
    th.resolveTurn({ ...h, 'x-axle-actor-signature': sig('a2', '') }).hubAgent.office,
    undefined,
  );
});

test('private save/download through MCP preserves bytes, write gate, site/drive policy and audit', async () => {
  const { buildMcpServer } = await import('../server.js');
  const { TenantResolver, EnvCredSource } = await import('../tenants.js');
  const { DailyQuotaTracker, loadSharePointSitePolicy } = await import('../policy.js');
  const { clearTokenCache } = await import('../graph.js');
  const original = globalThis.fetch,
    log = console.log,
    records: string[] = [];
  const calls: { url: string; method: string }[] = [],
    bytes = docx();
  const site =
    'contoso.sharepoint.com,11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222';
  const s = scope();
  let changed = false;
  const server = (enabled = true) =>
    buildMcpServer(
      'alpha',
      {
        resolver: new TenantResolver(
          new EnvCredSource({
            MSFT__ALPHA__TENANT_ID: 'test-tid',
            MSFT__ALPHA__CLIENT_ID: 'test-cid',
            MSFT__ALPHA__CLIENT_SECRET: 'EXAMPLE-fixture',
            MSFT__ALPHA__SITE_ALLOWLIST: site,
          }),
        ),
        sitePolicy: loadSharePointSitePolicy({ SHAREPOINT_WRITES_ENABLED: String(enabled) }),
        quotas: new DailyQuotaTracker(),
        maxDownloadBytes: 100000,
        maxUploadBytes: 100000,
      },
      { actor: 'hub-agent', acl, hubAgent: s },
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    ) as any;
  const args = {
    site_id: site,
    drive_id: 'drive',
    name: 'Memo.docx',
    content_base64: bytes.toString('base64'),
    conflict: 'fail',
  };
  try {
    clearTokenCache();
    console.log = (v: unknown) => records.push(String(v));
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init: any = {}) => {
      const url = String(input),
        method = init.method || 'GET';
      calls.push({ url, method });
      const json = (v: unknown) =>
        new Response(JSON.stringify(v), { headers: { 'Content-Type': 'application/json' } });
      if (url.includes('login.microsoftonline.com'))
        return json({ access_token: 'EXAMPLE-access', expires_in: 3600 });
      const path = decodeURIComponent(new URL(url).pathname.replace(/^\/v1\.0/, ''));
      if (path.startsWith('/sites/'))
        return json({ id: site, webUrl: 'https://contoso.sharepoint.com/sites/Company' });
      if (path === '/drives/drive')
        return json({
          id: 'drive',
          driveType: 'documentLibrary',
          sharePointIds: {
            siteId: site.split(',')[1],
            webId: site.split(',')[2],
            siteUrl: 'https://contoso.sharepoint.com/sites/Company',
          },
        });
      if (path === '/drives/foreign')
        return json({
          id: 'foreign',
          driveType: 'documentLibrary',
          webUrl: 'https://contoso.sharepoint.com/sites/Other',
          sharePointIds: { siteId: 'other', webId: 'other' },
        });
      if (method === 'PUT') {
        assert.equal(new URL(url).searchParams.get('@microsoft.graph.conflictBehavior'), 'fail');
        assert.deepEqual(Buffer.from(init.body), bytes);
        return json({ id: 'saved', name: 'Memo.docx', file: { mimeType: DOCX_MIME } });
      }
      if (path.endsWith('/content'))
        return new Response(new Uint8Array(changed ? Buffer.from('changed') : bytes), {
          headers: { 'Content-Type': DOCX_MIME },
        });
      if (path.endsWith('/children'))
        return json({ value: [{ id: 'folder', name: 'Openclaw Admin', folder: {} }] });
      return json({ id: 'saved', name: 'Memo.docx', file: { mimeType: DOCX_MIME } });
    }) as typeof fetch;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const call = async (name: string, a: any, enabled = true) =>
      server(enabled)._registeredTools[name].handler(a, {});
    const off = await call('sharepoint_upload_file', args, false);
    assert.equal(off.isError, true);
    assert.equal(calls.length, 0);
    assert.equal(
      (await call('sharepoint_list_folder', { site_id: site, drive_id: 'drive' })).isError,
      undefined,
    );
    const foreign = await call('sharepoint_upload_file', { ...args, drive_id: 'foreign' });
    assert.equal(foreign.isError, true);
    assert.equal(
      calls.some((c) => c.method === 'PUT'),
      false,
    );
    const uploaded = await call('sharepoint_upload_file', args);
    assert.equal(uploaded.isError, undefined, JSON.stringify(uploaded));
    const download = { site_id: site, drive_id: 'drive', item_id: 'saved' };
    const downloaded = await call('sharepoint_download_file', download);
    assert.equal(downloaded.isError, undefined, JSON.stringify(downloaded));
    assert.ok(JSON.stringify(downloaded).includes(bytes.toString('base64')));
    const before = calls.length;
    assert.equal(
      (await call('sharepoint_download_file', { ...download, item_id: 'existing' })).isError,
      true,
    );
    assert.equal(calls.length, before);
    changed = true;
    assert.equal((await call('sharepoint_download_file', download)).isError, true);
    assert.ok(
      records.some(
        (r) =>
          r.includes('"tool":"sharepoint_upload_file"') &&
          r.includes('"decision":"allowed"') &&
          r.includes(audit),
      ),
    );
    assert.ok(
      records.some(
        (r) =>
          r.includes('"tool":"sharepoint_download_file"') && r.includes('"decision":"refused"'),
      ),
    );
  } finally {
    globalThis.fetch = original;
    console.log = log;
    clearTokenCache();
  }
});
