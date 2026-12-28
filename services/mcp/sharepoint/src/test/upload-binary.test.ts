/**
 * Binary upload / content_base64 regression tests for mcp-sharepoint.
 *
 * Ensures OOXML (.docx) bytes survive base64 → PUT without corruption,
 * path strings are rejected, and Content-Type defaults to OOXML MIME.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { clearTokenCache, SafetyError, uploadSmallFile } from '../graph.js';
import type { TenantCreds } from '../tenants.js';
import {
  assertOoxmlMagicIfNeeded,
  decodeContentBase64,
  defaultContentTypeForName,
  isUtf8Ish,
  isZipMagic,
  looksLikeFilesystemPath,
  normalizeBase64Input,
  OOXML_CONTENT_TYPES,
  resolveUploadContent,
} from '../upload.js';

/** Minimal storeable ZIP with one entry (valid PK\x03\x04 local header). */
function buildMinimalZip(entryName = 'word/document.xml', payload = '<w:doc/>'): Buffer {
  const nameBuf = Buffer.from(entryName, 'utf8');
  const data = Buffer.from(payload, 'utf8');
  const compressed = deflateRawSync(data);
  const crc = crc32(data);

  const local = Buffer.alloc(30 + nameBuf.length);
  local.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(0, 6); // flags
  local.writeUInt16LE(8, 8); // deflate
  local.writeUInt16LE(0, 10); // time
  local.writeUInt16LE(0, 12); // date
  local.writeUInt32LE(crc >>> 0, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28); // extra len
  nameBuf.copy(local, 30);

  const central = Buffer.alloc(46 + nameBuf.length);
  central.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10);
  central.writeUInt16LE(0, 12);
  central.writeUInt16LE(0, 14);
  central.writeUInt32LE(crc >>> 0, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt16LE(0, 32);
  central.writeUInt16LE(0, 34);
  central.writeUInt16LE(0, 36);
  central.writeUInt32LE(0, 38);
  central.writeUInt32LE(0, 42); // relative offset of local header
  nameBuf.copy(central, 46);

  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + compressed.length, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([local, compressed, central, end]);
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

describe('normalizeBase64Input / looksLikeFilesystemPath', () => {
  it('strips whitespace and newlines', () => {
    assert.equal(normalizeBase64Input('YQ==\n'), 'YQ==');
    assert.equal(normalizeBase64Input('YQ\r\n =='), 'YQ==');
    assert.equal(normalizeBase64Input('  YWJj  '), 'YWJj');
  });

  it('converts URL-safe base64', () => {
    assert.equal(normalizeBase64Input('ab+c/d=='), 'ab+c/d==');
    assert.equal(normalizeBase64Input('ab-c_d=='), 'ab+c/d==');
  });

  it('detects absolute and relative path strings', () => {
    assert.equal(looksLikeFilesystemPath('/tmp/out.docx'), true);
    assert.equal(looksLikeFilesystemPath('~/Documents/a.docx'), true);
    assert.equal(looksLikeFilesystemPath('C:\\Users\\a\\file.docx'), true);
    assert.equal(looksLikeFilesystemPath('file:///tmp/x.docx'), true);
    assert.equal(looksLikeFilesystemPath('tmp/out.docx'), true);
    assert.equal(looksLikeFilesystemPath('./report.xlsx'), true);
  });

  it('does not flag real base64 payloads as paths', () => {
    const zip = buildMinimalZip();
    const b64 = zip.toString('base64');
    assert.equal(looksLikeFilesystemPath(b64), false);
    assert.equal(looksLikeFilesystemPath(b64.replace(/\+/g, '-').replace(/\//g, '_')), false);
  });
});

describe('decodeContentBase64', () => {
  it('round-trips binary zip bytes', () => {
    const zip = buildMinimalZip();
    const b64 = zip.toString('base64');
    const decoded = decodeContentBase64(b64);
    assert.equal(Buffer.compare(decoded, zip), 0);
    assert.ok(isZipMagic(decoded));
  });

  it('accepts base64 with embedded newlines (MIME style)', () => {
    const zip = buildMinimalZip();
    const b64 = zip.toString('base64');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const wrapped = b64.match(/.{1,40}/g)!.join('\n');
    const decoded = decodeContentBase64(wrapped);
    assert.equal(Buffer.compare(decoded, zip), 0);
  });

  it('accepts URL-safe base64', () => {
    const zip = buildMinimalZip();
    const b64 = zip.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const decoded = decodeContentBase64(b64);
    assert.equal(Buffer.compare(decoded, zip), 0);
  });

  it('rejects filesystem paths with clear error', () => {
    assert.throws(
      () => decodeContentBase64('/tmp/out.docx'),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match(
          (e as Error).message,
          /content_base64 must be file bytes base64-encoded, not a path/,
        );
        return true;
      },
    );
    assert.throws(() => decodeContentBase64('C:\\work\\file.docx'), /not a path/);
    assert.throws(() => decodeContentBase64('~/out.docx'), /not a path/);
  });

  it('rejects empty input', () => {
    assert.throws(() => decodeContentBase64(''), /empty/);
    assert.throws(() => decodeContentBase64('   \n'), /empty/);
  });
});

describe('defaultContentTypeForName / OOXML magic', () => {
  it('defaults OOXML MIME for office extensions', () => {
    assert.equal(defaultContentTypeForName('Report.docx'), OOXML_CONTENT_TYPES['.docx']);
    assert.equal(defaultContentTypeForName('Sheet.XLSX'), OOXML_CONTENT_TYPES['.xlsx']);
    assert.equal(defaultContentTypeForName('Deck.pptx'), OOXML_CONTENT_TYPES['.pptx']);
    assert.equal(defaultContentTypeForName('blob.bin'), 'application/octet-stream');
  });

  it('assertOoxmlMagicIfNeeded refuses non-zip docx bytes', () => {
    assert.throws(
      () => assertOoxmlMagicIfNeeded('x.docx', Buffer.from('/tmp/out.docx', 'utf8')),
      /ZIP\/OOXML/,
    );
    // valid zip passes
    assert.doesNotThrow(() => assertOoxmlMagicIfNeeded('x.docx', buildMinimalZip()));
  });
});

describe('resolveUploadContent', () => {
  it('prefers content_text when both set (historical contract)', () => {
    const r = resolveUploadContent({
      name: 'note.txt',
      content_text: 'hello',
      content_base64: Buffer.from('nope').toString('base64'),
    });
    assert.equal(r.source, 'text');
    assert.equal(r.content.toString('utf8'), 'hello');
  });

  it('decodes base64 for docx and sets OOXML content-type', () => {
    const zip = buildMinimalZip();
    const r = resolveUploadContent({
      name: 'Probe.docx',
      content_base64: zip.toString('base64'),
    });
    assert.equal(r.source, 'base64');
    assert.equal(Buffer.compare(r.content, zip), 0);
    assert.equal(r.contentType, OOXML_CONTENT_TYPES['.docx']);
  });

  it('rejects path-as-base64 for docx before upload', () => {
    assert.throws(
      () =>
        resolveUploadContent({
          name: 'Probe.docx',
          content_base64: '/tmp/out.docx',
        }),
      /not a path/,
    );
  });

  it('rejects non-zip bytes named .docx', () => {
    // "hello" base64 is valid b64 but not a zip
    assert.throws(
      () =>
        resolveUploadContent({
          name: 'bad.docx',
          content_base64: Buffer.from('hello world').toString('base64'),
        }),
      /ZIP\/OOXML/,
    );
  });

  it('rejects path in content_text for OOXML names', () => {
    assert.throws(
      () =>
        resolveUploadContent({
          name: 'x.docx',
          content_text: '/tmp/out.docx',
        }),
      /filesystem path/,
    );
  });

  it('requires one of text or base64', () => {
    assert.throws(
      () => resolveUploadContent({ name: 'a.txt' }),
      /Provide content_text or content_base64/,
    );
  });
});

describe('uploadSmallFile (stubbed Graph PUT) preserves binary body + OOXML type', () => {
  const creds: TenantCreds = {
    slug: 'alpha',
    tenantId: 'tid-test',
    clientId: 'cid-test',
    clientSecret: 'sec-test',
    siteAllowlist: [],
  };

  const originalFetch = globalThis.fetch;
  let putBodies: Array<{ url: string; contentType: string | null; body: Buffer }> = [];

  beforeEach(() => {
    clearTokenCache();
    putBodies = [];
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
  });

  it('PUTs exact zip bytes with OOXML Content-Type', async () => {
    const zip = buildMinimalZip();
    assert.ok(isZipMagic(zip));
    assert.ok(zip.byteLength > 30);

    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      // token endpoint
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      // getSite
      if (
        url.includes('/sites/') &&
        !url.includes('/content') &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        return new Response(
          JSON.stringify({ id: 'site1', webUrl: 'https://example.sharepoint.com/sites/s' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      // upload PUT
      if ((init?.method ?? '').toUpperCase() === 'PUT' && url.includes('/content')) {
        const headers = new Headers(init?.headers ?? {});
        const ct = headers.get('Content-Type');
        let bodyBuf: Buffer;
        const body = init?.body;
        if (body instanceof Uint8Array) {
          bodyBuf = Buffer.from(body);
        } else if (Buffer.isBuffer(body)) {
          bodyBuf = body;
        } else if (body instanceof ArrayBuffer) {
          bodyBuf = Buffer.from(body);
        } else if (typeof body === 'string') {
          bodyBuf = Buffer.from(body, 'binary');
        } else {
          bodyBuf = Buffer.alloc(0);
        }
        putBodies.push({ url, contentType: ct, body: bodyBuf });
        return new Response(
          JSON.stringify({
            id: 'item1',
            name: 'Probe.docx',
            size: bodyBuf.byteLength,
            file: { mimeType: ct ?? 'application/octet-stream' },
            webUrl: 'https://example.sharepoint.com/sites/s/Probe.docx',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ error: { message: `unexpected ${url}` } }), {
        status: 500,
      });
    }) as typeof fetch;

    // Simulate tool path: base64 → resolve → upload
    const resolved = resolveUploadContent({
      name: 'Probe.docx',
      content_base64: zip.toString('base64'),
      // content_type omitted → OOXML default
    });

    const item = await uploadSmallFile(creds, {
      siteId: 'site1',
      driveId: 'drive1',
      name: 'Probe.docx',
      content: resolved.content,
      conflict: 'replace',
      maxBytes: 4_194_304,
      contentType: resolved.contentType,
    });

    assert.equal(putBodies.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const put = putBodies[0]!;
    assert.equal(Buffer.compare(put.body, zip), 0, 'PUT body must match original zip bytes');
    assert.equal(
      put.contentType,
      OOXML_CONTENT_TYPES['.docx'],
      'Content-Type must be Word OOXML MIME',
    );
    assert.match(put.url, /conflictBehavior=replace/);
    assert.equal(item.name, 'Probe.docx');
    assert.equal(item.size, zip.byteLength);
  });

  it('refuses oversized upload (max bytes gate)', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    globalThis.fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('login.microsoftonline.com')) {
        return new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
          status: 200,
        });
      }
      if (url.includes('/sites/')) {
        return new Response(JSON.stringify({ id: 'site1', webUrl: 'https://x' }), { status: 200 });
      }
      return new Response('should not reach put', { status: 500 });
    }) as typeof fetch;

    await assert.rejects(
      () =>
        uploadSmallFile(creds, {
          siteId: 'site1',
          driveId: 'drive1',
          name: 'big.bin',
          content: Buffer.alloc(100),
          maxBytes: 10,
        }),
      (e: unknown) => {
        assert.ok(e instanceof SafetyError);
        assert.match((e as Error).message, /exceeds MAX_UPLOAD_BYTES/);
        return true;
      },
    );
    assert.equal(putBodies.length, 0);
  });
});

describe('isUtf8Ish download encoding', () => {
  it('treats OOXML MIME as binary even though MIME contains xml', () => {
    const zip = buildMinimalZip();
    const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    assert.equal(isUtf8Ish(zip, docxMime), false);
    assert.equal(
      isUtf8Ish(zip, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
      false,
    );
    assert.equal(
      isUtf8Ish(zip, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'),
      false,
    );
  });

  it('treats ZIP magic as binary even if Content-Type mislabeled as xml', () => {
    const zip = buildMinimalZip();
    assert.equal(isUtf8Ish(zip, 'application/xml'), false);
    assert.equal(isUtf8Ish(zip, 'text/xml'), false);
  });

  it('still treats real text/xml and json as text', () => {
    const xml = Buffer.from('<root>hi</root>', 'utf8');
    assert.equal(isUtf8Ish(xml, 'application/xml'), true);
    assert.equal(isUtf8Ish(xml, 'text/xml'), true);
    assert.equal(isUtf8Ish(Buffer.from('{"a":1}'), 'application/json'), true);
    assert.equal(isUtf8Ish(Buffer.from('hello'), 'text/plain'), true);
  });

  it('round-trip: base64 path preserves zip; utf8 path would corrupt', () => {
    const zip = buildMinimalZip();
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(isUtf8Ish(zip, OOXML_CONTENT_TYPES['.docx']!), false);
    const b64 = zip.toString('base64');
    const viaB64 = Buffer.from(b64, 'base64');
    assert.ok(viaB64.equals(zip));
    // Demonstrate the old bug: utf8 round-trip is not byte-identical for binary zip
    const viaUtf8 = Buffer.from(zip.toString('utf8'), 'utf8');
    // On many zips this diverges; at minimum PK header path must use base64
    assert.equal(isZipMagic(viaB64), true);
    if (!viaUtf8.equals(zip)) {
      assert.ok(true, 'utf8 mangling observed as expected for binary');
    }
  });
});
