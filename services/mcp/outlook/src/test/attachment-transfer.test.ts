/**
 * Streaming Outlook attachment transfer tests — stubbed Graph, no real network.
 * Covers:
 * - outlook_save_attachment_to_sharepoint manifest & direct-call fail-closed
 * - POST /internal/attachments/metadata & /stream auth (401 without valid TenantHeader/sig)
 * - mailRead, mailReadMailboxes, MailFolderGuard, and attachmentKind=file enforcement
 * - Streaming >2.19 MB JPEG and >4 MiB upload-session-sized file even when
 *   OUTLOOK_MAX_ATTACHMENT_BYTES / BASE64_BYTES are tiny (inline caps do not apply)
 * - Stream route withholds bytes that carry the client secret, including a secret
 *   that spans a stub chunk boundary, and refuses a file over the stream size cap
 * - Preserving outlook_get_attachment 32 KiB binary cap unchanged
 */

import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache, setGraphFetchImpl } from '../graph.js';
import { createApp, TOOL_NAMES } from '../server.js';

function signTenant(privPem: string, tenant: string, requestId: string): string {
  const ts = Date.now();
  const payload = `${tenant}\n${requestId}\n${ts}`;
  const sig = sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(privPem)).toString(
    'base64url',
  );
  return `v1.${ts}.${sig}`;
}

const USER = 'user@example.test';
const MSG = 'AAMkAGMessage001';
const MSG_CHAT = 'AAMkAGChatItem001';
const SECRET = 'sec-outlook-transfer-never-leak';

const FOLDERS: Record<string, { id: string; isHidden?: boolean; parentFolderId?: string }> = {
  msgfolderroot: { id: 'AAMkF-root', parentFolderId: 'AAMkF-nonipm' },
  conversationhistory: { id: 'AAMkF-convo', parentFolderId: 'AAMkF-root' },
  'AAMkF-root': { id: 'AAMkF-root', parentFolderId: 'AAMkF-nonipm' },
  'AAMkF-inbox': { id: 'AAMkF-inbox', parentFolderId: 'AAMkF-root' },
  'AAMkF-convo': { id: 'AAMkF-convo', parentFolderId: 'AAMkF-root' },
  'AAMkF-teamchat': { id: 'AAMkF-teamchat', parentFolderId: 'AAMkF-convo' },
};

function makeSyntheticJpeg(size: number): Buffer {
  const buf = Buffer.alloc(size);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  for (let i = 4; i < size - 2; i++) buf[i] = (i * 31 + 7) & 0xff;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

const STUB_CHUNK_BYTES = 256 * 1024;

function utf16be(text: string): Buffer {
  return Buffer.from(Buffer.from(text, 'utf16le')).swap16();
}

/** Place `needle` so it starts a few bytes before the stub's 256 KiB chunk boundary. */
function bytesWithNeedleAcrossChunk(needle: Buffer): Buffer {
  const start = STUB_CHUNK_BYTES - Math.min(8, Math.max(1, needle.length - 1));
  const buf = Buffer.alloc(start + needle.length + 64, 0x5a);
  needle.copy(buf, start);
  return buf;
}

function responseContainsSecret(body: Buffer, secret: string): boolean {
  return (
    body.includes(Buffer.from(secret, 'utf8')) ||
    body.includes(Buffer.from(secret, 'utf16le')) ||
    body.includes(utf16be(secret))
  );
}

describe('outlook attachment transfer endpoints & tool', () => {
  let credsDir: string;
  let policyDir: string;
  let attachmentMeta: Record<string, unknown>;
  let attachmentBytes: Buffer;
  let omitContentLength = false;
  let valueCalls = 0;

  beforeEach(() => {
    clearTokenCache();
    valueCalls = 0;
    omitContentLength = false;
    attachmentMeta = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: 'att-jpg',
      name: 'photo.jpg',
      contentType: 'image/jpeg',
      size: 2_194_880,
    };
    attachmentBytes = makeSyntheticJpeg(2_194_880);
    credsDir = mkdtempSync(join(tmpdir(), 'outlook-xfer-creds-'));
    policyDir = mkdtempSync(join(tmpdir(), 'outlook-xfer-policy-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), SECRET);
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ mailRead: true, mailReadMailboxes: [USER] }),
    );
    // biome-ignore lint/suspicious/noExplicitAny: test stub
    setGraphFetchImpl(async (input: any) => {
      const url = String(input);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('login.microsoftonline.com'))
        return json(200, { access_token: 'tok-graph', expires_in: 3600 });
      const u = new URL(url);
      const folder = /\/mailFolders\/([^/]+)$/.exec(u.pathname);
      if (folder) {
        // biome-ignore lint/style/noNonNullAssertion: match guaranteed
        const f = FOLDERS[decodeURIComponent(folder[1]!)];
        return f ? json(200, f) : json(404, { error: { message: 'not found' } });
      }
      if (u.pathname.endsWith(`/messages/${MSG_CHAT}`)) {
        return json(200, { id: MSG_CHAT, parentFolderId: 'AAMkF-teamchat' });
      }
      if (u.pathname.endsWith(`/messages/${MSG}`)) {
        return json(200, { id: MSG, parentFolderId: 'AAMkF-inbox' });
      }
      if (u.pathname.endsWith('/$value')) {
        valueCalls++;
        const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
        if (!omitContentLength) headers['content-length'] = String(attachmentBytes.byteLength);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const chunkSize = STUB_CHUNK_BYTES;
            for (let off = 0; off < attachmentBytes.length; off += chunkSize) {
              controller.enqueue(new Uint8Array(attachmentBytes.subarray(off, off + chunkSize)));
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers });
      }
      if (/\/attachments\/[^/]+$/.test(u.pathname)) return json(200, attachmentMeta);
      return json(404, { error: { message: `stub 404 for ${u.pathname}` } });
    });
  });

  afterEach(() => {
    setGraphFetchImpl(null);
    clearTokenCache();
    rmSync(credsDir, { recursive: true, force: true });
    rmSync(policyDir, { recursive: true, force: true });
  });

  it('registers outlook_save_attachment_to_sharepoint and fails closed if called directly on /mcp', async () => {
    assert.ok((TOOL_NAMES as readonly string[]).includes('outlook_save_attachment_to_sharepoint'));
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'x-axle-tenant': 'alpha',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'outlook_save_attachment_to_sharepoint',
            arguments: {
              user: USER,
              message_id: MSG,
              attachment_id: 'att-jpg',
              site_id: 'site-1',
              drive_id: 'drive-1',
            },
          },
        }),
      });
      const text = await res.text();
      assert.match(text, /"isError":\s*true/);
      assert.match(text, /governed gateway transfer path/i);
      assert.equal(valueCalls, 0);
    } finally {
      srv.close();
    }
  });

  it('requires valid TenantHeader signature on /internal/attachments/* and streams large attachments past the inline caps', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
      // Tiny caps to prove streaming transfer bypasses inline base64/text caps while get_attachment keeps them.
      OUTLOOK_MAX_ATTACHMENT_BYTES: '1024',
      OUTLOOK_MAX_ATTACHMENT_BASE64_BYTES: '512',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;

    const signedHeaders = (slug: string, reqId: string) => ({
      'content-type': 'application/json',
      'x-axle-tenant': slug,
      'x-axle-request-id': reqId,
      'x-axle-tenant-signature': signTenant(privPem, slug, reqId),
    });

    try {
      // 1. Missing or invalid signature -> 401
      const unauth = await fetch(`http://127.0.0.1:${port}/internal/attachments/metadata`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-axle-tenant': 'alpha' },
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-jpg' }),
      });
      assert.equal(unauth.status, 401);

      // 2. Metadata for 2,194,880-byte JPEG
      const metaRes = await fetch(`http://127.0.0.1:${port}/internal/attachments/metadata`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-1'),
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-jpg' }),
      });
      assert.equal(metaRes.status, 200);
      const metaJson = (await metaRes.json()) as Record<string, unknown>;
      assert.equal(metaJson.name, 'photo.jpg');
      assert.equal(metaJson.size, 2_194_880);
      assert.equal(metaJson.kind, 'file');
      assert.equal(valueCalls, 0);

      // 3. Stream 2,194,880-byte JPEG
      const streamRes = await fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-2'),
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-jpg' }),
      });
      assert.equal(streamRes.status, 200);
      assert.equal(streamRes.headers.get('x-axle-attachment-exact-size'), '2194880');
      const streamedJpg = Buffer.from(await streamRes.arrayBuffer());
      assert.equal(streamedJpg.byteLength, 2_194_880);
      assert.equal(sha256(streamedJpg), sha256(attachmentBytes));

      // 4. Stream >4 MiB upload-session-sized file (5,242,880 bytes), even with Content-Length omitted
      const big = Buffer.alloc(5 * 1024 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = (i * 13 + 3) & 0xff;
      attachmentBytes = big;
      omitContentLength = true;
      attachmentMeta = {
        '@odata.type': '#microsoft.graph.fileAttachment',
        id: 'att-big',
        name: 'bundle.bin',
        contentType: 'application/octet-stream',
        size: big.length,
      };
      const bigRes = await fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-3'),
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-big' }),
      });
      assert.equal(bigRes.status, 200);
      assert.equal(bigRes.headers.get('x-axle-attachment-exact-size'), null);
      assert.equal(bigRes.headers.get('x-axle-attachment-meta-size'), String(big.length));
      const streamedBig = Buffer.from(await bigRes.arrayBuffer());
      assert.equal(sha256(streamedBig), sha256(big));

      // 5. Existing outlook_get_attachment still enforces 32 KiB / 512 B cap (returns metadata only)
      const getAttText = await (
        await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: {
            ...signedHeaders('alpha', 'req-4'),
            accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: {
              name: 'outlook_get_attachment',
              arguments: { user: USER, message_id: MSG, attachment_id: 'att-big' },
            },
          }),
        })
      ).text();
      assert.match(getAttText, /content omitted/);

      // 6. Disallowed mailbox, chat history message, and item/reference attachments are refused before $value
      const beforeFailCalls = valueCalls;
      const badBox = await fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-5'),
        body: JSON.stringify({
          user: 'other@example.test',
          message_id: MSG,
          attachment_id: 'att-jpg',
        }),
      });
      assert.equal(badBox.status, 403);

      const chatMsg = await fetch(`http://127.0.0.1:${port}/internal/attachments/metadata`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-6'),
        body: JSON.stringify({ user: USER, message_id: MSG_CHAT, attachment_id: 'att-jpg' }),
      });
      assert.equal(chatMsg.status, 403);

      attachmentMeta = {
        '@odata.type': '#microsoft.graph.itemAttachment',
        id: 'att-item',
        name: 'Fwd',
        size: 100,
      };
      const itemAtt = await fetch(`http://127.0.0.1:${port}/internal/attachments/metadata`, {
        method: 'POST',
        headers: signedHeaders('alpha', 'req-7'),
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-item' }),
      });
      assert.equal(itemAtt.status, 422);
      assert.match(await itemAtt.text(), /item/);
      assert.equal(valueCalls, beforeFailCalls);
    } finally {
      srv.close();
    }
  });

  it('withholds streamed attachment bytes that carry the client secret across a chunk boundary', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    const signedHeaders = (slug: string, reqId: string) => ({
      'content-type': 'application/json',
      'x-axle-tenant': slug,
      'x-axle-request-id': reqId,
      'x-axle-tenant-signature': signTenant(privPem, slug, reqId),
    });

    const cases: Array<{ name: string; needle: Buffer }> = [
      { name: 'utf8', needle: Buffer.from(SECRET, 'utf8') },
      { name: 'utf16le', needle: Buffer.from(SECRET, 'utf16le') },
      { name: 'utf16be', needle: utf16be(SECRET) },
    ];

    try {
      for (const [i, c] of cases.entries()) {
        attachmentBytes = bytesWithNeedleAcrossChunk(c.needle);
        attachmentMeta = {
          '@odata.type': '#microsoft.graph.fileAttachment',
          id: `att-secret-${c.name}`,
          name: `secret-${c.name}.bin`,
          contentType: 'application/octet-stream',
          size: attachmentBytes.length,
        };
        const res = await fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
          method: 'POST',
          headers: signedHeaders('alpha', `req-secret-${i}`),
          body: JSON.stringify({
            user: USER,
            message_id: MSG,
            attachment_id: `att-secret-${c.name}`,
          }),
        });
        const body = Buffer.from(await res.arrayBuffer());
        assert.equal(res.status, 422, c.name);
        assert.deepEqual(JSON.parse(body.toString('utf8')), {
          error: "attachment withheld: content contains this tenant's Graph credential",
          code: 'attachment_withheld',
        });
        assert.equal(responseContainsSecret(body, SECRET), false, c.name);
      }
    } finally {
      srv.close();
    }
  });

  it('streams an attachment without the client secret byte for byte', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    attachmentBytes = Buffer.alloc(STUB_CHUNK_BYTES + 128, 0x3c);
    attachmentBytes[0] = 0x00;
    attachmentBytes[attachmentBytes.length - 1] = 0xff;
    attachmentMeta = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: 'att-clean',
      name: 'clean.bin',
      contentType: 'application/octet-stream',
      size: attachmentBytes.length,
    };

    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-clean',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-clean'),
        },
        body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-clean' }),
      });
      assert.equal(res.status, 200);
      const streamed = Buffer.from(await res.arrayBuffer());
      assert.equal(streamed.byteLength, attachmentBytes.byteLength);
      assert.equal(sha256(streamed), sha256(attachmentBytes));
      assert.equal(res.headers.get('content-length'), String(attachmentBytes.byteLength));
    } finally {
      srv.close();
    }
  });

  it('refuses a streamed attachment over the maximum size without sending bytes', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }) as string;
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

    attachmentBytes = Buffer.alloc(2048, 0x11);
    attachmentMeta = {
      '@odata.type': '#microsoft.graph.fileAttachment',
      id: 'att-oversize',
      name: 'oversize.bin',
      contentType: 'application/octet-stream',
      size: attachmentBytes.length,
    };

    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
      OUTLOOK_MAX_STREAM_ATTACHMENT_BYTES: '1024',
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    const port = (srv.address() as { port: number }).port;
    try {
      const post = (reqId: string) =>
        fetch(`http://127.0.0.1:${port}/internal/attachments/stream`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-axle-tenant': 'alpha',
            'x-axle-request-id': reqId,
            'x-axle-tenant-signature': signTenant(privPem, 'alpha', reqId),
          },
          body: JSON.stringify({ user: USER, message_id: MSG, attachment_id: 'att-oversize' }),
        });

      const declared = await post('req-oversize');
      const declaredBody = Buffer.from(await declared.arrayBuffer());
      assert.equal(declared.status, 413);
      assert.match(declaredBody.toString('utf8'), /exceeds/);
      assert.equal(declaredBody.includes(attachmentBytes), false);

      // Metadata and Content-Length understate the body: the cap still holds while buffering.
      omitContentLength = true;
      attachmentMeta = { ...attachmentMeta, size: 16 };
      const lied = await post('req-oversize-lied');
      const liedBody = Buffer.from(await lied.arrayBuffer());
      assert.equal(lied.status, 413);
      assert.match(liedBody.toString('utf8'), /exceeds/);
      assert.equal(liedBody.includes(attachmentBytes), false);
    } finally {
      srv.close();
    }
  });
});
