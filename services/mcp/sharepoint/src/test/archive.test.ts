/**
 * ZIP archive browsing (hub ticket ddb46448): central directory parsing, ranged member reads,
 * ZIP64, caps (zip bombs), encrypted members, unsafe member paths, and the ranged Graph reader.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  crc32,
  isArchiveJunk,
  listZipEntries,
  type RangeReader,
  readZipMember,
  safeMemberPath,
} from '../archive.js';
import { clearTokenCache, openRangedItem, SafetyError } from '../graph.js';
import { DailyQuotaTracker, loadSharePointSitePolicy } from '../policy.js';
import { buildMcpServer } from '../server.js';
import { EnvCredSource, type TenantCreds, TenantResolver } from '../tenants.js';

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

/** In-memory reader that records every range so tests can prove the archive is not read whole. */
function memReader(buf: Buffer): { read: RangeReader; bytesRead: () => number } {
  let n = 0;
  return {
    read: async (s, e) => {
      n += e - s;
      return buf.subarray(s, e);
    },
    bytesRead: () => n,
  };
}

const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const GUIDE = Buffer.from('# Brand guide\nInk navy #1b2a4a\n'.repeat(20), 'utf8');

describe('archive: listing', () => {
  it('lists files and folders with sizes, methods and dates', async () => {
    const zip = buildZip([
      { name: 'Brand/', data: Buffer.alloc(0), method: 0 },
      { name: 'Brand/logo.png', data: LOGO, method: 0 },
      { name: 'Brand/guide.md', data: GUIDE },
    ]);
    const r = memReader(zip);
    const entries = await listZipEntries(r.read, zip.length);
    assert.deepEqual(
      entries.map((e) => [e.name, e.isDirectory, e.method, e.size]),
      [
        ['Brand/', true, 0, 0],
        ['Brand/logo.png', false, 0, LOGO.length],
        ['Brand/guide.md', false, 8, GUIDE.length],
      ],
    );
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(entries[1]!.modified, '2026-09-29T00:00:00Z');
  });

  it('reads ZIP64 end records and extra fields', async () => {
    const zip = buildZip([{ name: 'big/one.txt', data: GUIDE, zip64: true }], { zip64End: true });
    const r = memReader(zip);
    const [e] = await listZipEntries(r.read, zip.length);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(e!.name, 'big/one.txt');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(e!.size, GUIDE.length);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(await readZipMember(r.read, zip.length, e!, 1 << 20), GUIDE);
  });

  it('refuses a file that is not a ZIP', async () => {
    const junk = Buffer.from('not a zip at all, just text'.repeat(4));
    await assert.rejects(
      listZipEntries(memReader(junk).read, junk.length),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (e: any) => e instanceof SafetyError && /not a readable ZIP/.test(e.message),
    );
  });
});

describe('archive: member reads', () => {
  it('reads one member without fetching the others', async () => {
    const big = Buffer.alloc(200_000, 7);
    const zip = buildZip([
      { name: 'huge.bin', data: big, method: 0 },
      { name: 'guide.md', data: GUIDE },
    ]);
    const r = memReader(zip);
    const entries = await listZipEntries(r.read, zip.length);
    const before = r.bytesRead();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const out = await readZipMember(r.read, zip.length, entries[1]!, 1 << 20);
    assert.deepEqual(out, GUIDE);
    assert.ok(
      r.bytesRead() - before < 2_000,
      "only the member's local header and data are fetched",
    );
  });

  it('refuses a member whose declared size is over the cap', async () => {
    const zip = buildZip([{ name: 'guide.md', data: GUIDE }]);
    const r = memReader(zip);
    const [e] = await listZipEntries(r.read, zip.length);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await assert.rejects(readZipMember(r.read, zip.length, e!, 10), /over the 10-byte cap/);
  });

  it('stops a zip bomb that lies about its size', async () => {
    const bomb = Buffer.alloc(5_000_000, 0);
    const zip = buildZip([{ name: 'bomb.txt', data: bomb }]);
    // Rewrite the central directory's uncompressed size to 100 bytes (the lie).
    const cen = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(100, cen + 24);
    const r = memReader(zip);
    const [e] = await listZipEntries(r.read, zip.length);
    await assert.rejects(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      readZipMember(r.read, zip.length, e!, 1000),
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      (x: any) => x instanceof SafetyError && /inflates past/.test(x.message),
    );
  });

  it('refuses encrypted members and unknown methods', async () => {
    const zip = buildZip([
      { name: 'secret.txt', data: GUIDE, flags: 0x1 },
      { name: 'odd.bin', data: LOGO, method: 0 },
    ]);
    const cen = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt16LE(14, cen + 10); // LZMA
    const r = memReader(zip);
    const [enc, odd] = await listZipEntries(r.read, zip.length);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(enc!.encrypted, true);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await assert.rejects(readZipMember(r.read, zip.length, enc!, 1 << 20), /encrypted/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await assert.rejects(readZipMember(r.read, zip.length, odd!, 1 << 20), /compression method 14/);
  });

  it('detects corrupted member bytes by CRC', async () => {
    const zip = buildZip([{ name: 'logo.png', data: LOGO, method: 0 }]);
    const at = 30 + 'logo.png'.length + 3;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    zip[at] = zip[at]! ^ 0xff;
    const r = memReader(zip);
    const [e] = await listZipEntries(r.read, zip.length);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    await assert.rejects(readZipMember(r.read, zip.length, e!, 1 << 20), /CRC mismatch/);
  });

  it('CRC-32 matches the standard check value', () => {
    assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  });
});

describe('archive: member paths', () => {
  it('keeps safe nested paths', () => {
    assert.deepEqual(safeMemberPath('Brand/Logos/logo.png'), ['Brand', 'Logos', 'logo.png']);
    assert.deepEqual(safeMemberPath('Brand/Logos/'), ['Brand', 'Logos']);
  });

  it('refuses traversal, absolute, drive-letter, backslash and control-character names', () => {
    for (const bad of [
      '../x',
      'a/../../x',
      '/etc/passwd',
      'C:/x',
      'a\\b',
      'a/./b',
      'a//b',
      'a\u0000b',
      ' a/b',
      '',
    ]) {
      assert.equal(safeMemberPath(bad), null, bad);
    }
  });

  it('flags macOS metadata as junk', () => {
    assert.ok(isArchiveJunk('__MACOSX/Brand/._logo.png'));
    assert.ok(isArchiveJunk('Brand/._logo.png'));
    assert.ok(isArchiveJunk('Brand/.DS_Store'));
    assert.ok(!isArchiveJunk('Brand/logo.png'));
  });
});

describe('archive: ranged Graph reader', () => {
  const creds: TenantCreds = {
    slug: 't',
    tenantId: 'tid',
    clientId: 'cid',
    clientSecret: 's',
    siteAllowlist: [],
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  } as any;
  const realFetch = globalThis.fetch;
  let zip: Buffer;
  let ranges: string[];
  let honourRange: boolean;

  beforeEach(() => {
    clearTokenCache();
    zip = buildZip([
      { name: 'Brand/guide.md', data: GUIDE },
      { name: 'Brand/logo.png', data: LOGO, method: 0 },
    ]);
    ranges = [];
    honourRange = true;
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      if (u.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (/\/sites\/S1$/.test(u))
        return new Response(
          JSON.stringify({ id: 'S1', webUrl: 'https://x.sharepoint.com/sites/a' }),
          { status: 200 },
        );
      if (/\/drives\/D1$/.test(u) || /\/drives\/D1\?/.test(u)) {
        return new Response(
          JSON.stringify({
            id: 'D1',
            driveType: 'documentLibrary',
            sharePointIds: { siteId: 'S1' },
          }),
          { status: 200 },
        );
      }
      if (/\/items\/Z1\/content/.test(u)) {
        const range = new Headers(init.headers).get('Range');
        ranges.push(range ?? '');
        if (!honourRange || !range) return new Response(new Uint8Array(zip), { status: 200 });
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const m = /bytes=(\d+)-(\d+)/.exec(range)!;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        return new Response(new Uint8Array(zip.subarray(+m[1]!, +m[2]! + 1)), { status: 206 });
      }
      if (/\/items\/Z1$/.test(u)) {
        return new Response(
          JSON.stringify({
            id: 'Z1',
            name: 'Brand.zip',
            size: zip.length,
            file: {},
            parentReference: { id: 'P1' },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: { message: `unmocked ${u}` } }), { status: 404 });
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('lists and reads with Range requests', async () => {
    const src = await openRangedItem(creds, 'S1', 'D1', 'Z1', 1 << 20);
    assert.equal(src.parentId, 'P1');
    const entries = await listZipEntries(src.read, src.size);
    assert.equal(entries.length, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(await readZipMember(src.read, src.size, entries[1]!, 1 << 20), LOGO);
    assert.ok(
      ranges.every((r) => r.startsWith('bytes=')),
      'every content fetch is ranged',
    );
  });

  it('falls back to one whole read when Range is ignored', async () => {
    honourRange = false;
    const src = await openRangedItem(creds, 'S1', 'D1', 'Z1', 1 << 20);
    const entries = await listZipEntries(src.read, src.size);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(await readZipMember(src.read, src.size, entries[0]!, 1 << 20), GUIDE);
    assert.equal(ranges.length, 1, 'the whole file is fetched once and sliced');
  });

  it('refuses an archive over MAX_ARCHIVE_BYTES before any content fetch', async () => {
    await assert.rejects(openRangedItem(creds, 'S1', 'D1', 'Z1', 10), /exceeds MAX_ARCHIVE_BYTES/);
    assert.equal(ranges.length, 0);
  });
});

describe('archive: sharepoint_extract_archive', () => {
  const realFetch = globalThis.fetch;
  let zip: Buffer;
  let uploads: { parent: string; name: string; bytes: number }[];
  let folders: { parent: string; name: string; id: string }[];

  function tool(writes: boolean, name: string, extractTimeBudgetMs?: number) {
    const env = {
      MSFT__ALPHA__TENANT_ID: 'tid',
      MSFT__ALPHA__CLIENT_ID: 'cid',
      MSFT__ALPHA__CLIENT_SECRET: 'sec',
    };
    const mcp = buildMcpServer('alpha', {
      resolver: new TenantResolver(new EnvCredSource(env)),
      sitePolicy: loadSharePointSitePolicy(writes ? { SHAREPOINT_WRITES_ENABLED: 'true' } : {}),
      quotas: new DailyQuotaTracker(),
      maxDownloadBytes: 1 << 20,
      maxUploadBytes: 1000,
      extractTimeBudgetMs,
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
    return (args: Record<string, unknown>) => mcp._registeredTools[name].handler(args, {});
  }

  beforeEach(() => {
    clearTokenCache();
    zip = buildZip([
      { name: 'Brand/', data: Buffer.alloc(0), method: 0 },
      { name: 'Brand/Logos/logo.png', data: LOGO, method: 0 },
      { name: 'Brand/guide.md', data: Buffer.from('# guide') },
      { name: 'Brand/huge.psd', data: Buffer.alloc(5000, 1) },
      { name: '__MACOSX/Brand/._guide.md', data: Buffer.from('rsrc') },
      { name: '../escape.txt', data: Buffer.from('x') },
    ]);
    uploads = [];
    folders = [{ parent: 'P1', name: 'Brand Kit', id: 'F-existing' }];
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (url: any, init: any = {}) => {
      const u = String(url);
      const method = (init.method ?? 'GET').toUpperCase();
      if (u.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (/\/sites\/S1$/.test(u))
        return new Response(JSON.stringify({ id: 'S1' }), { status: 200 });
      if (/\/items\/Z1\/content/.test(u)) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const m = /bytes=(\d+)-(\d+)/.exec(new Headers(init.headers).get('Range') ?? '')!;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        return new Response(new Uint8Array(zip.subarray(+m[1]!, +m[2]! + 1)), { status: 206 });
      }
      if (/\/items\/Z1$/.test(u)) {
        return new Response(
          JSON.stringify({
            id: 'Z1',
            name: 'Brand Kit.zip',
            size: zip.length,
            file: {},
            parentReference: { id: 'P1' },
          }),
          { status: 200 },
        );
      }
      const children = /\/items\/([^/]+)\/children/.exec(u);
      if (children && method === 'GET') {
        const value = folders
          .filter((f) => f.parent === children[1])
          .map((f) => ({ id: f.id, name: f.name, folder: {} }));
        return new Response(JSON.stringify({ value }), { status: 200 });
      }
      if (children && method === 'POST') {
        const body = JSON.parse(init.body);
        const id = `F${folders.length}`;
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        folders.push({ parent: children[1]!, name: body.name, id });
        return new Response(JSON.stringify({ id, name: body.name, folder: {} }), { status: 201 });
      }
      const put = /\/items\/([^/]+):\/([^:]+):\/content/.exec(u);
      if (put && method === 'PUT') {
        uploads.push({
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          parent: put[1]!,
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          name: decodeURIComponent(put[2]!),
          bytes: (init.body as Uint8Array).byteLength,
        });
        return new Response(
          JSON.stringify({
            id: `U${uploads.length}`,
            // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
            name: decodeURIComponent(put[2]!),
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ error: { message: `unmocked ${method} ${u}` } }), {
        status: 404,
      });
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    }) as any;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('extracts into the existing folder next to the zip, rebuilding sub-folders and skipping unsafe or oversized members', async () => {
    const res = await tool(
      true,
      'sharepoint_extract_archive',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1' });
    const text = res.content[0].text as string;
    assert.ok(!res.isError, text);
    const created = folders.filter((f) => f.id !== 'F-existing');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const brand = created.find((f) => f.parent === 'F-existing' && f.name === 'Brand')!;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const logos = created.find((f) => f.parent === brand.id && f.name === 'Logos')!;
    assert.ok(brand && logos, 'Brand/ and Brand/Logos/ created under the reused root folder');
    assert.deepEqual(
      uploads.sort((a, b) => a.name.localeCompare(b.name)),
      [
        { parent: brand.id, name: 'guide.md', bytes: 7 },
        { parent: logos.id, name: 'logo.png', bytes: LOGO.length },
      ],
    );
    assert.match(text, /extracted 2 of 5 files/);
    assert.match(text, /huge\.psd: 5000 bytes, over MAX_UPLOAD_BYTES/);
    assert.match(text, /__MACOSX\/Brand\/\._guide\.md: macOS metadata/);
    assert.match(text, /\.\.\/escape\.txt: unsafe path/);
  });

  it('extracts only the selected members', async () => {
    const res = await tool(
      true,
      'sharepoint_extract_archive',
    )({
      site_id: 'S1',
      drive_id: 'D1',
      item_id: 'Z1',
      members: ['Brand/Logos/'],
      folder_name: 'Logos only',
    });
    assert.ok(!res.isError, res.content[0].text);
    assert.deepEqual(
      uploads.map((u) => u.name),
      ['logo.png'],
    );
    assert.ok(folders.some((f) => f.parent === 'P1' && f.name === 'Logos only'));
  });

  it('lists members it did not reach when the time budget runs out', async () => {
    const res = await tool(
      true,
      'sharepoint_extract_archive',
      -1,
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1' });
    assert.equal(res.isError, true);
    assert.equal(uploads.length, 0);
    assert.match(res.content[0].text, /not reached \(time budget\) 5: call again with members/);
  });

  it('refuses without calling Graph when writes are disabled', async () => {
    const res = await tool(
      false,
      'sharepoint_extract_archive',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1' });
    assert.equal(res.isError, true);
    assert.equal(uploads.length, 0);
  });

  it('list and read tools return the listing and a member', async () => {
    const list = await tool(
      false,
      'sharepoint_list_archive',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1' });
    assert.match(list.content[0].text, /entries: 6 \(files 5/);
    assert.match(list.content[0].text, /• Brand\/Logos\/logo\.png \(file\) size=12/);
    const md = await tool(
      false,
      'sharepoint_read_archive_file',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1', member: 'Brand/guide.md' });
    assert.match(md.content[0].text, /encoding=utf-8\n---\n# guide$/);
    const png = await tool(
      false,
      'sharepoint_read_archive_file',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1', member: 'Brand/Logos/logo.png' });
    assert.match(
      png.content[0].text,
      new RegExp(`encoding=base64\n---\n${LOGO.toString('base64').replace(/[+/]/g, '\\$&')}$`),
    );
    const missing = await tool(
      false,
      'sharepoint_read_archive_file',
    )({ site_id: 'S1', drive_id: 'D1', item_id: 'Z1', member: 'nope' });
    assert.equal(missing.isError, true);
  });
});
