import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { createGateway } from '../server.js';
import { TenantSigner } from '../signing.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

function makeSyntheticJpeg(size: number): Buffer {
  const buf = Buffer.alloc(size);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  for (let i = 4; i < size - 2; i++) buf[i] = (i * 37 + 9) & 0xff;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
}

function sha256(b: Buffer): string {
  return createHash('sha256').update(b).digest('hex');
}

const TOKEN = 'test-outlook-sp-transfer-token';
const ACTOR_ID = '11111111-1111-1111-1111-111111111111';
const listen = async (s: http.Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  // biome-ignore lint/suspicious/noExplicitAny: test helper
  return (s.address() as any).port as number;
};

test('server-side Outlook-to-SharePoint streaming transfer covers large files, retries, conflicts, limits, and denials', async (t) => {
  const audits: AuditRecord[] = [];
  const seenCalls: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');

  let currentBytes = makeSyntheticJpeg(2_194_880);
  let currentName = 'evidence.jpg';
  let currentContentType = 'image/jpeg';
  let currentMetaSize: number | null = currentBytes.length;
  let omitExactSize = false;
  let interruptOnce = false;
  let forceUnsupportedKind = false;
  let forceOutlookDeny = false;
  let forceSpDeny = false;
  let forceProviderLimit413 = false;

  const spStored = new Map<string, { id: string; name: string; bytes: Buffer; webUrl: string }>();
  const spLedger = new Map<string, Record<string, unknown>>();
  let spStreamCalls = 0;

  const upstream = http.createServer(async (req, res) => {
    seenCalls.push({ path: req.url ?? '', headers: req.headers });
    const reqTenant = String(req.headers['x-axle-tenant'] ?? '');
    const reqPersona = String(req.headers['x-axle-persona'] ?? '');
    const reqId = String(req.headers['x-axle-request-id'] ?? '');
    const sig = String(req.headers['x-axle-tenant-signature'] ?? '');
    const [ver, ts, rawSig] = sig.split('.');
    assert.equal(reqTenant, 'alpha');
    assert.equal(reqPersona, 'sales');
    assert.equal(ver, 'v2');
    assert.ok(
      verify(
        null,
        Buffer.from(`${reqTenant}\n${reqPersona}\n${reqId}\n${ts}`),
        publicKey,
        // biome-ignore lint/style/noNonNullAssertion: test assertion
        Buffer.from(rawSig!, 'base64url'),
      ),
      `valid v2 signature on ${req.url}`,
    );

    if (req.url === '/outlook/internal/attachments/metadata') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      if (forceOutlookDeny) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Mailbox not in mailReadMailboxes' }));
        return;
      }
      if (forceUnsupportedKind) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: "attachment kind 'item' is not supported for SharePoint transfer",
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'att-1',
          name: currentName,
          contentType: currentContentType,
          size: currentMetaSize,
          kind: 'file',
        }),
      );
      return;
    }

    if (req.url === '/outlook/internal/attachments/stream') {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'x-axle-attachment-name': encodeURIComponent(currentName),
        'x-axle-attachment-content-type': currentContentType,
      };
      if (!omitExactSize) {
        headers['content-length'] = String(currentBytes.length);
        headers['x-axle-attachment-exact-size'] = String(currentBytes.length);
      }
      if (currentMetaSize !== null) {
        headers['x-axle-attachment-meta-size'] = String(currentMetaSize);
      }
      res.writeHead(200, headers);
      if (interruptOnce) {
        interruptOnce = false;
        res.write(currentBytes.subarray(0, 1024));
        res.destroy(new Error('simulated socket reset'));
        return;
      }
      // Stream in chunks to exercise piping
      const step = 256 * 1024;
      for (let off = 0; off < currentBytes.length; off += step) {
        res.write(currentBytes.subarray(off, off + step));
      }
      res.end();
      return;
    }

    if (req.url === '/sharepoint/internal/uploads/preflight') {
      // Verify actor signature was forwarded to SharePoint too
      const actorSig = String(req.headers['x-axle-actor-signature'] ?? '');
      const [av, ats, araw] = actorSig.split('.');
      assert.equal(req.headers['x-axle-actor'], ACTOR_ID);
      assert.equal(av, 'a1');
      assert.ok(
        verify(
          null,
          Buffer.from(`${reqTenant}\n${ACTOR_ID}\n${reqId}\n${ats}`),
          publicKey,
          // biome-ignore lint/style/noNonNullAssertion: test assertion
          Buffer.from(araw!, 'base64url'),
        ),
      );

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (forceSpDeny) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: 'Outlook/SharePoint writes disabled (SHAREPOINT_WRITES_ENABLED!=true)',
          }),
        );
        return;
      }
      const existing = spLedger.get(body.transfer_key);
      if (existing) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'already_completed',
            receipt: { ...existing, deduplicated: true },
          }),
        );
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'proceed' }));
      return;
    }

    if (req.url === '/sharepoint/internal/uploads/stream') {
      spStreamCalls++;
      const meta = JSON.parse(
        Buffer.from(String(req.headers['x-axle-upload-meta']), 'base64url').toString('utf8'),
      );
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const buf = Buffer.concat(chunks);

      if (meta.exact_size != null && buf.length !== meta.exact_size) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'source_interrupted',
            error: `Stream interrupted at ${buf.length} of ${meta.exact_size}`,
          }),
        );
        return;
      }
      if (meta.exact_size == null && meta.meta_size != null && buf.length !== meta.meta_size) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'size_mismatch',
            actualSize: buf.length,
            error: 'Size mismatch from Exchange metadata',
          }),
        );
        return;
      }
      if (forceProviderLimit413) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'maxFileSizeExceeded',
            error: 'Provider file size limit exceeded (HTTP 413)',
          }),
        );
        return;
      }
      const key = `${meta.parent_item_id ?? 'root'}/${meta.name}`;
      if ((meta.conflict ?? 'fail') === 'fail' && spStored.has(key)) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            code: 'nameAlreadyExists',
            error: 'Destination filename conflict (HTTP 409)',
          }),
        );
        return;
      }
      const id = `sp-item-${spStored.size + 1}`;
      const webUrl = `https://tenant.sharepoint.com/sites/matter/Shared%20Documents/Intake/${encodeURIComponent(meta.name)}`;
      spStored.set(key, { id, name: meta.name, bytes: buf, webUrl });
      const receipt = {
        id,
        name: meta.name,
        size: buf.length,
        webUrl,
        driveId: meta.drive_id,
        parentItemId: meta.parent_item_id,
        contentType: meta.content_type ?? 'application/octet-stream',
        uploadMode: buf.length > 4 * 1024 * 1024 ? 'upload_session' : 'simple',
      };
      spLedger.set(meta.transfer_key, receipt);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(receipt));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const port = await listen(upstream);
  const policy: PolicyDocument = {
    servers: {
      outlook: {
        upstream: `http://127.0.0.1:${port}/outlook`,
        tools: {
          outlook_get_attachment: 'read',
          outlook_save_attachment_to_sharepoint: 'write',
        },
      },
      sharepoint: {
        upstream: `http://127.0.0.1:${port}/sharepoint`,
        tools: { sharepoint_upload_file: 'write' },
      },
    },
    tenants: {
      alpha: {
        servers: ['outlook', 'sharepoint'],
        policySet: 'rw',
        rateLimitPerMinute: 1000,
        personas: ['sales'],
      },
    },
    policySets: {
      rw: {
        defaultDecision: 'deny',
        tiers: { read: { decision: 'allow' }, write: { decision: 'allow' } },
      },
    },
  };

  const handler = createGateway({
    policy: () => policy,
    tokens: () => ({ alpha: { sha256: sha256Hex(TOKEN) } }),
    signer: new TenantSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
    audit: { write: (a) => audits.push(a) },
  });
  const gateway = http.createServer((req, res) => void handler(req, res));
  const gwPort = await listen(gateway);

  t.after(() => {
    gateway.closeAllConnections();
    gateway.close();
    upstream.closeAllConnections();
    upstream.close();
  });

  const callTool = async (args: Record<string, unknown>, bodyOverride?: unknown) => {
    seenCalls.length = 0;
    audits.length = 0;
    const r = await fetch(`http://127.0.0.1:${gwPort}/mcp/outlook`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${TOKEN}`,
        'content-type': 'application/json',
        'x-axle-persona': 'sales',
        'x-axle-actor': ACTOR_ID,
        'x-axle-tenant': 'evil-cross-tenant',
      },
      body: JSON.stringify(
        bodyOverride ?? {
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'outlook_save_attachment_to_sharepoint', arguments: args },
        },
      ),
    });
    return { status: r.status, text: await r.text() };
  };

  const baseArgs = {
    user: 'user@example.test',
    message_id: 'msg-1',
    attachment_id: 'att-1',
    site_id: 'site-1',
    drive_id: 'drive-1',
    parent_item_id: 'folder-intake',
  };

  // 1. Transfer 2,194,880-byte synthetic JPEG
  const r1 = await callTool(baseArgs);
  assert.equal(r1.status, 200);
  assert.doesNotMatch(r1.text, /"isError":true/);
  assert.match(r1.text, /evidence\.jpg/);
  assert.match(r1.text, /2194880/);
  assert.match(r1.text, /https:\/\/tenant\.sharepoint\.com/);
  assert.equal(r1.text.includes('uploadSession'), false);
  assert.equal(
    sha256(spStored.get('folder-intake/evidence.jpg')?.bytes ?? Buffer.alloc(0)),
    sha256(currentBytes),
  );
  assert.equal(
    JSON.stringify(audits).includes(currentBytes.subarray(0, 64).toString('base64')),
    false,
  );
  assert.ok(
    audits.some(
      (a) => a.server === 'outlook' && a.tool === 'outlook_save_attachment_to_sharepoint',
    ),
  );
  assert.ok(audits.some((a) => a.server === 'sharepoint' && a.tool === 'sharepoint_upload_file'));

  // 2. Idempotent retry of same transfer returns deduplicated receipt without 409
  const spCallsBeforeRetry = spStreamCalls;
  const r1Retry = await callTool(baseArgs);
  assert.equal(r1Retry.status, 200);
  assert.doesNotMatch(r1Retry.text, /"isError":true/);
  assert.match(r1Retry.text, /deduplicated: true/);
  assert.equal(spStreamCalls, spCallsBeforeRetry);

  // 3. Transfer >4 MiB (5 MiB) upload-session-sized file with interrupted first stream -> clean retry
  const big = Buffer.alloc(5 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 19 + 3) & 0xff;
  currentBytes = big;
  currentName = 'closing-packet.pdf';
  currentContentType = 'application/pdf';
  currentMetaSize = big.length;
  interruptOnce = true;

  const r2 = await callTool({ ...baseArgs, attachment_id: 'att-big' });
  assert.equal(r2.status, 200);
  assert.doesNotMatch(r2.text, /"isError":true/);
  assert.match(r2.text, /upload_session/);
  assert.equal(
    sha256(spStored.get('folder-intake/closing-packet.pdf')?.bytes ?? Buffer.alloc(0)),
    sha256(big),
  );

  // 4. Unknown Content-Length + slightly off Exchange meta.size -> size_mismatch -> automatic retry with exactSize
  omitExactSize = true;
  currentMetaSize = big.length + 777;
  currentName = 'exchange-overhead.bin';
  const r3 = await callTool({ ...baseArgs, attachment_id: 'att-overhead' });
  assert.equal(r3.status, 200);
  assert.doesNotMatch(r3.text, /"isError":true/);
  assert.equal(
    sha256(spStored.get('folder-intake/exchange-overhead.bin')?.bytes ?? Buffer.alloc(0)),
    sha256(big),
  );
  omitExactSize = false;

  // 5. Filename conflict (same filename, different attachment_id -> 409)
  const rConflict = await callTool({
    ...baseArgs,
    attachment_id: 'att-different',
    name: 'evidence.jpg',
  });
  assert.equal(rConflict.status, 200);
  assert.match(rConflict.text, /"isError":true/);
  assert.match(rConflict.text, /conflict|409/i);

  // 6. Provider 413 limit error
  forceProviderLimit413 = true;
  const rLimit = await callTool({
    ...baseArgs,
    attachment_id: 'att-too-big',
    name: 'giant.bin',
  });
  forceProviderLimit413 = false;
  assert.equal(rLimit.status, 200);
  assert.match(rLimit.text, /"isError":true/);
  assert.match(rLimit.text, /limit|413/i);

  // 7. Unsupported attachment kind & upstream permission denials
  forceUnsupportedKind = true;
  const rUnsupported = await callTool({ ...baseArgs, attachment_id: 'att-item' });
  forceUnsupportedKind = false;
  assert.match(rUnsupported.text, /"isError":true/);
  assert.match(rUnsupported.text, /item/);

  forceOutlookDeny = true;
  assert.match((await callTool(baseArgs)).text, /"isError":true/);
  forceOutlookDeny = false;

  forceSpDeny = true;
  assert.match(
    (await callTool({ ...baseArgs, attachment_id: 'att-new-99', name: 'x.bin' })).text,
    /"isError":true/,
  );
  forceSpDeny = false;

  // 8. Policy denials: missing SharePoint server grant or denied sharepoint_upload_file -> 403, zero upstream calls
  const alphaTenant = policy.tenants.alpha;
  const rwSet = policy.policySets.rw;
  assert.ok(alphaTenant && rwSet);
  alphaTenant.servers = ['outlook'];
  const rNoSp = await callTool(baseArgs);
  assert.equal(rNoSp.status, 403);
  assert.equal(seenCalls.length, 0);
  alphaTenant.servers = ['outlook', 'sharepoint'];

  rwSet.tools = { deny: ['sharepoint_upload_file'] };
  const rDeniedUpload = await callTool(baseArgs);
  assert.equal(rDeniedUpload.status, 403);
  assert.equal(seenCalls.length, 0);

  rwSet.tools = { deny: ['outlook_get_attachment'] };
  const rDeniedGet = await callTool(baseArgs);
  assert.equal(rDeniedGet.status, 403);
  assert.equal(seenCalls.length, 0);
  delete rwSet.tools;

  // 9. Cross-tenant / extra-key argument rejected before upstream calls
  const rBadArg = await callTool({ ...baseArgs, tenant: 'beta' });
  assert.match(rBadArg.text, /"isError":true/);
  assert.equal(seenCalls.length, 0);

  // 10. Batch call rejected before upstream calls
  const rBatch = await callTool(baseArgs, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'outlook_save_attachment_to_sharepoint', arguments: baseArgs },
    },
  ]);
  assert.match(rBatch.text, /"isError":true/);
  assert.equal(seenCalls.length, 0);
});
