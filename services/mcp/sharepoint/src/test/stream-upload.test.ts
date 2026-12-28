/**
 * Streaming upload & SharePoint upload-session tests — stubbed Graph, no real network.
 */

import assert from 'node:assert/strict';
import { createHash, createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { clearTokenCache } from '../graph.js';
import { createApp } from '../server.js';

const HOST = 'contoso.sharepoint.com';
const SITE_COLL = '2c71aaaa-0000-4000-8000-000000000001';
const SITE_WEB = '2d22bbbb-0000-4000-8000-000000000001';
const SITE_ID = `${HOST},${SITE_COLL},${SITE_WEB}`;
const DRIVE_ID = 'drive-pilot';
const FOLDER_ID = 'folder-intake';
const UPLOAD_SECRET_URL = `https://${HOST}/_api/v2.0/drives/${DRIVE_ID}/uploadSession?guid=abc&tempauth=SECRET_UPLOAD_TOKEN_NEVER_LEAK`;

function signTenant(privPem: string, tenant: string, requestId: string): string {
  const ts = Date.now();
  const payload = `${tenant}\n${requestId}\n${ts}`;
  const sig = sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(privPem)).toString(
    'base64url',
  );
  return `v1.${ts}.${sig}`;
}

function signActor(privPem: string, tenant: string, actor: string, requestId: string): string {
  const ts = Date.now();
  const payload = `${tenant}\n${actor}\n${requestId}\n${ts}`;
  const sig = sign(null, Buffer.from(payload, 'utf8'), createPrivateKey(privPem)).toString(
    'base64url',
  );
  return `a1.${ts}.${sig}`;
}

function makeSyntheticJpeg(size: number): Buffer {
  const buf = Buffer.alloc(size);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  for (let i = 4; i < size - 2; i++) buf[i] = (i * 29 + 11) & 0xff;
  buf[size - 2] = 0xff;
  buf[size - 1] = 0xd9;
  return buf;
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function encodeMeta(meta: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(meta), 'utf8').toString('base64url');
}

describe('SharePoint streaming upload & upload session endpoints', () => {
  const originalFetch = globalThis.fetch;
  let credsDir: string;
  let policyDir: string;
  let privPem: string;
  let pubPem: string;

  let storedFiles: Map<string, { id: string; name: string; bytes: Buffer; webUrl: string }>;
  let uploadSessionState: {
    active: boolean;
    total: number;
    chunks: Map<number, Buffer>;
    url: string;
  } | null;
  let failChunkMode:
    | 'none'
    | 'transient_503'
    | 'ambiguous_final_404'
    | 'limit_413'
    | 'quota_507'
    | 'bad_name_400'
    | 'evil_upload_url';
  let chunkFailuresRemaining = 0;
  let uploadUrlCalls: { method: string; authHeader: string | null; range: string | null }[];
  let createSessionCalls = 0;
  let sessionCancelled = false;

  beforeEach(() => {
    clearTokenCache();
    const kp = generateKeyPairSync('ed25519');
    privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }) as string;

    credsDir = mkdtempSync(join(tmpdir(), 'sp-stream-creds-'));
    policyDir = mkdtempSync(join(tmpdir(), 'sp-stream-policy-'));
    writeFileSync(join(credsDir, 'alpha__TENANT_ID'), 'tid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_ID'), 'cid');
    writeFileSync(join(credsDir, 'alpha__CLIENT_SECRET'), 'sp-secret-never-leak');
    writeFileSync(join(credsDir, 'alpha__SITE_ALLOWLIST'), `${HOST}:/sites/pilot`);

    storedFiles = new Map();
    uploadSessionState = null;
    failChunkMode = 'none';
    chunkFailuresRemaining = 0;
    uploadUrlCalls = [];
    createSessionCalls = 0;
    sessionCancelled = false;

    // biome-ignore lint/suspicious/noExplicitAny: stubbed fetch
    globalThis.fetch = (async (input: any, init?: any) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1:')) {
        return originalFetch(input, init);
      }
      const method = (init?.method ?? 'GET').toUpperCase();
      const headers = new Headers(init?.headers);
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });

      if (url.includes('login.microsoftonline.com')) {
        return json(200, { access_token: 'tok-sp-bearer-secret', expires_in: 3600 });
      }

      if (url === UPLOAD_SECRET_URL) {
        uploadUrlCalls.push({
          method,
          authHeader: headers.get('authorization'),
          range: headers.get('content-range'),
        });
        if (method === 'DELETE') {
          sessionCancelled = true;
          uploadSessionState = null;
          return new Response(null, { status: 204 });
        }
        if (method === 'GET') {
          if (!uploadSessionState?.active) {
            return json(404, { error: { code: 'itemNotFound', message: 'session gone' } });
          }
          let committed = 0;
          while (true) {
            const c = uploadSessionState.chunks.get(committed);
            if (!c) break;
            committed += c.length;
          }
          return json(200, { nextExpectedRanges: [`${committed}-`] });
        }
        if (method === 'PUT') {
          if (!uploadSessionState) return json(404, { error: { message: 'no session' } });
          const range = headers.get('content-range') ?? '';
          const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
          assert.ok(m, `expected valid Content-Range, got ${range}`);
          const start = Number(m[1]);
          const end = Number(m[2]);
          const total = Number(m[3]);
          const bodyBuf = Buffer.from(
            init?.body instanceof Uint8Array
              ? init.body
              : await new Response(init?.body).arrayBuffer(),
          );
          assert.equal(bodyBuf.length, end - start + 1);

          if (failChunkMode === 'limit_413') {
            return json(413, {
              error: {
                code: 'maxFileSizeExceeded',
                message: `File exceeds limit at ${UPLOAD_SECRET_URL}`,
              },
            });
          }
          if (failChunkMode === 'quota_507') {
            return json(507, {
              error: { code: 'quotaLimitReached', message: 'Site storage quota exceeded' },
            });
          }
          if (failChunkMode === 'transient_503' && chunkFailuresRemaining > 0) {
            chunkFailuresRemaining--;
            return json(503, { error: { code: 'serviceUnavailable', message: 'try again' } });
          }
          if (
            failChunkMode === 'ambiguous_final_404' &&
            end + 1 === total &&
            chunkFailuresRemaining > 0
          ) {
            chunkFailuresRemaining--;
            // Commit the file on the server side AND expire the session, then fail the response!
            uploadSessionState.chunks.set(start, bodyBuf);
            const parts: Buffer[] = [];
            for (let off = 0; off < total; ) {
              const c = uploadSessionState.chunks.get(off);
              assert.ok(c);
              parts.push(c);
              off += c.length;
            }
            const full = Buffer.concat(parts);
            const key = `${FOLDER_ID}/session-ambiguous.bin`;
            storedFiles.set(key, {
              id: 'item-ambiguous-1',
              name: 'session-ambiguous.bin',
              bytes: full,
              webUrl: `https://${HOST}/sites/pilot/Shared%20Documents/Intake/session-ambiguous.bin`,
            });
            uploadSessionState.active = false;
            return json(503, { error: { message: 'transient gateway drop' } });
          }

          uploadSessionState.chunks.set(start, bodyBuf);
          if (end + 1 < total) {
            return json(202, { nextExpectedRanges: [`${end + 1}-`] });
          }
          const parts: Buffer[] = [];
          for (let off = 0; off < total; ) {
            const c = uploadSessionState.chunks.get(off);
            assert.ok(c);
            parts.push(c);
            off += c.length;
          }
          const full = Buffer.concat(parts);
          const item = {
            id: `item-sess-${storedFiles.size + 1}`,
            name: uploadSessionState.url,
            size: full.length,
            webUrl: `https://${HOST}/sites/pilot/Shared%20Documents/Intake/${uploadSessionState.url}`,
            parentReference: { driveId: DRIVE_ID, id: FOLDER_ID },
            file: { mimeType: 'application/octet-stream' },
          };
          storedFiles.set(`${FOLDER_ID}/${uploadSessionState.url}`, {
            id: item.id,
            name: uploadSessionState.url,
            bytes: full,
            webUrl: item.webUrl,
          });
          uploadSessionState.active = false;
          return json(201, item);
        }
      }

      const u = new URL(url);
      const path = u.pathname.replace(/^\/v1\.0/, '');
      if (path === `/sites/${encodeURIComponent(SITE_ID)}` && method === 'GET') {
        return json(200, {
          id: SITE_ID,
          webUrl: `https://${HOST}/sites/pilot`,
          displayName: 'pilot',
        });
      }
      if (path === `/drives/${DRIVE_ID}` && method === 'GET') {
        return json(200, {
          id: DRIVE_ID,
          driveType: 'documentLibrary',
          webUrl: `https://${HOST}/sites/pilot/Shared%20Documents`,
          sharePointIds: {
            siteId: SITE_COLL,
            webId: SITE_WEB,
            siteUrl: `https://${HOST}/sites/pilot`,
          },
        });
      }
      if (path === `/drives/drive-foreign` && method === 'GET') {
        return json(200, {
          id: 'drive-foreign',
          driveType: 'documentLibrary',
          webUrl: `https://${HOST}/sites/other/Shared%20Documents`,
          sharePointIds: {
            siteId: 'other-coll',
            webId: 'other-web',
            siteUrl: `https://${HOST}/sites/other`,
          },
        });
      }
      if (path === `/drives/${DRIVE_ID}/items/${FOLDER_ID}` && method === 'GET') {
        return json(200, {
          id: FOLDER_ID,
          name: 'Intake',
          folder: { childCount: 0 },
          parentReference: { driveId: DRIVE_ID, id: 'root' },
        });
      }
      if (path === `/drives/${DRIVE_ID}/items/file-not-folder` && method === 'GET') {
        return json(200, {
          id: 'file-not-folder',
          name: 'existing.txt',
          file: { mimeType: 'text/plain' },
          size: 10,
        });
      }
      if (path === `/drives/${DRIVE_ID}/items/missing-folder` && method === 'GET') {
        return json(404, { error: { code: 'itemNotFound', message: 'Item does not exist' } });
      }
      if (path.endsWith('/createUploadSession') && method === 'POST') {
        createSessionCalls++;
        const reqBody = JSON.parse(String(init?.body ?? '{}'));
        const fileName = reqBody?.item?.name ?? 'file.bin';
        const conflict = reqBody?.item?.['@microsoft.graph.conflictBehavior'] ?? 'fail';
        if (failChunkMode === 'bad_name_400') {
          return json(400, {
            error: { code: 'nameContainsInvalidCharacters', message: 'Invalid filename' },
          });
        }
        if (conflict === 'fail' && storedFiles.has(`${FOLDER_ID}/${fileName}`)) {
          return json(409, {
            error: { code: 'nameAlreadyExists', message: 'Name already exists' },
          });
        }
        if (failChunkMode === 'evil_upload_url') {
          return json(200, { uploadUrl: 'https://evil.attacker.example/steal?token=1' });
        }
        uploadSessionState = {
          active: true,
          total: 0,
          chunks: new Map(),
          url: fileName,
        };
        return json(200, {
          uploadUrl: UPLOAD_SECRET_URL,
          expirationDateTime: '2026-12-09T00:00:00Z',
        });
      }

      // Simple upload PUT .../items/{parent}:/{name}:/content
      const putMatch = new RegExp(
        `^/drives/${DRIVE_ID}/(?:items/([^/:]+)|root):/([^/:]+):/content$`,
      ).exec(path);
      if (putMatch && method === 'PUT') {
        const parent = putMatch[1] ?? 'root';
        const name = decodeURIComponent(putMatch[2] ?? '');
        const conflict = u.searchParams.get('@microsoft.graph.conflictBehavior') ?? 'fail';
        const key = `${parent}/${name}`;
        if (failChunkMode === 'limit_413') {
          return json(413, { error: { code: 'maxFileSizeExceeded', message: 'Too large' } });
        }
        if (conflict === 'fail' && storedFiles.has(key)) {
          return json(409, {
            error: { code: 'nameAlreadyExists', message: 'The file already exists' },
          });
        }
        const buf = Buffer.from(init?.body);
        const id = `item-${storedFiles.size + 1}`;
        const webUrl = `https://${HOST}/sites/pilot/Shared%20Documents/${parent}/${encodeURIComponent(name)}`;
        storedFiles.set(key, { id, name, bytes: buf, webUrl });
        return json(201, {
          id,
          name,
          size: buf.length,
          webUrl,
          parentReference: { driveId: DRIVE_ID, id: parent },
          file: { mimeType: headers.get('content-type') ?? 'application/octet-stream' },
        });
      }

      // Lookup item by path (reconciliation)
      const pathLookup = new RegExp(`^/drives/${DRIVE_ID}/(?:items/([^/:]+)|root):/([^/:]+)$`).exec(
        path,
      );
      if (pathLookup && method === 'GET') {
        const parent = pathLookup[1] ?? 'root';
        const name = decodeURIComponent(pathLookup[2] ?? '');
        const found = storedFiles.get(`${parent}/${name}`);
        if (!found) return json(404, { error: { code: 'itemNotFound' } });
        return json(200, {
          id: found.id,
          name: found.name,
          size: found.bytes.length,
          webUrl: found.webUrl,
          parentReference: { driveId: DRIVE_ID, id: parent },
        });
      }

      // Lookup item by id (idempotency check)
      const idLookup = new RegExp(`^/drives/${DRIVE_ID}/items/([^/]+)$`).exec(path);
      if (idLookup && method === 'GET') {
        const wanted = decodeURIComponent(idLookup[1] ?? '');
        for (const f of storedFiles.values()) {
          if (f.id === wanted) {
            return json(200, {
              id: f.id,
              name: f.name,
              size: f.bytes.length,
              webUrl: f.webUrl,
              parentReference: { driveId: DRIVE_ID, id: FOLDER_ID },
            });
          }
        }
        return json(404, { error: { code: 'itemNotFound' } });
      }

      return json(404, { error: { message: `stub 404 ${method} ${path}` } });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearTokenCache();
    rmSync(credsDir, { recursive: true, force: true });
    rmSync(policyDir, { recursive: true, force: true });
  });

  function startTestServer(extraEnv: Record<string, string> = {}) {
    const { app } = createApp({
      MCP_TENANT_CREDS_DIR: credsDir,
      MCP_TENANT_POLICY_DIR: policyDir,
      AXLE_TENANT_PUBLIC_KEY: pubPem,
      SHAREPOINT_WRITES_ENABLED: 'true',
      // Small MAX_UPLOAD_BYTES proves streaming transfers ignore the JSON/base64 cap
      MAX_UPLOAD_BYTES: '1024',
      // Fast chunk size & zero retry backoff for deterministic tests
      SHAREPOINT_UPLOAD_CHUNK_BYTES: String(640 * 1024),
      SHAREPOINT_UPLOAD_RETRY_DELAY_MS: '1',
      ...extraEnv,
    } as NodeJS.ProcessEnv);
    const srv = app.listen(0, '127.0.0.1');
    return {
      srv,
      portPromise: new Promise<number>((r) =>
        srv.once('listening', () => r((srv.address() as { port: number }).port)),
      ),
    };
  }

  it('requires valid TenantHeader signature and enforces writes gate, actorAcl, allowlist, and parent folder', async () => {
    writeFileSync(
      join(policyDir, 'alpha.json'),
      JSON.stringify({ actorAcl: true, adminObjectIds: ['11111111-1111-1111-1111-111111111111'] }),
    );
    const { srv, portPromise } = startTestServer({ SHAREPOINT_WRITES_ENABLED: 'false' });
    const port = await portPromise;
    try {
      // 1. Unsigned -> 401
      const noSig = await fetch(`http://127.0.0.1:${port}/internal/uploads/preflight`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-axle-tenant': 'alpha' },
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: DRIVE_ID,
          name: 'a.jpg',
          transfer_key: 'k1',
        }),
      });
      assert.equal(noSig.status, 401);

      // 2. SHAREPOINT_WRITES_ENABLED=false -> 403
      const reqId = 'r-disabled';
      const disabled = await fetch(`http://127.0.0.1:${port}/internal/uploads/preflight`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': reqId,
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', reqId),
          'x-axle-actor': '11111111-1111-1111-1111-111111111111',
          'x-axle-actor-signature': signActor(
            privPem,
            'alpha',
            '11111111-1111-1111-1111-111111111111',
            reqId,
          ),
        },
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: DRIVE_ID,
          name: 'a.jpg',
          transfer_key: 'k1',
        }),
      });
      assert.equal(disabled.status, 403);
      assert.match(await disabled.text(), /SHAREPOINT_WRITES_ENABLED/);
    } finally {
      srv.close();
    }

    const { srv: srv2, portPromise: port2P } = startTestServer();
    const port2 = await port2P;
    const headersFor = (actor: string | null, reqId: string) => ({
      'content-type': 'application/json',
      'x-axle-tenant': 'alpha',
      'x-axle-request-id': reqId,
      'x-axle-tenant-signature': signTenant(privPem, 'alpha', reqId),
      ...(actor
        ? {
            'x-axle-actor': actor,
            'x-axle-actor-signature': signActor(privPem, 'alpha', actor, reqId),
          }
        : {}),
    });
    try {
      // 3. No actor while actorAcl=true -> 403
      const noActor = await fetch(`http://127.0.0.1:${port2}/internal/uploads/preflight`, {
        method: 'POST',
        headers: headersFor(null, 'r-noactor'),
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: DRIVE_ID,
          name: 'a.jpg',
          transfer_key: 'k2',
        }),
      });
      assert.equal(noActor.status, 403);
      assert.match(await noActor.text(), /no Microsoft user/);

      // 4. Foreign drive refused before upload
      const foreign = await fetch(`http://127.0.0.1:${port2}/internal/uploads/preflight`, {
        method: 'POST',
        headers: headersFor('11111111-1111-1111-1111-111111111111', 'r-foreign'),
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: 'drive-foreign',
          name: 'a.jpg',
          transfer_key: 'k3',
        }),
      });
      assert.equal(foreign.status, 403);
      assert.match(await foreign.text(), /not on the allowlist/);

      // 5. File item passed as parent_item_id -> 400
      const notFolder = await fetch(`http://127.0.0.1:${port2}/internal/uploads/preflight`, {
        method: 'POST',
        headers: headersFor('11111111-1111-1111-1111-111111111111', 'r-notfolder'),
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: DRIVE_ID,
          parent_item_id: 'file-not-folder',
          name: 'a.jpg',
          transfer_key: 'k4',
        }),
      });
      assert.equal(notFolder.status, 400);
      assert.match(await notFolder.text(), /not a folder/);
    } finally {
      srv2.close();
    }
  });

  it('streams >=2.19 MB JPEG via simple PUT and >4 MiB file via upload session with zero Authorization/URL leaks', async () => {
    const { srv, portPromise } = startTestServer();
    const port = await portPromise;
    const logs: string[] = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '));
    console.error = (...a: unknown[]) => logs.push(a.map(String).join(' '));

    try {
      // 1. 2,194,880-byte synthetic JPEG -> simple upload (<= 4 MiB)
      const jpg = makeSyntheticJpeg(2_194_880);
      const res1 = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(jpg.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-jpg',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-jpg'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'photo.jpg',
            content_type: 'image/jpeg',
            conflict: 'fail',
            exact_size: jpg.length,
            transfer_key: 'tx-jpg-1',
          }),
        },
        body: new Uint8Array(jpg),
      });
      assert.equal(res1.status, 200);
      const r1 = (await res1.json()) as Record<string, unknown>;
      assert.equal(r1.name, 'photo.jpg');
      assert.equal(r1.size, 2_194_880);
      assert.equal(r1.uploadMode, 'simple');
      const savedJpg = storedFiles.get(`${FOLDER_ID}/photo.jpg`);
      assert.ok(savedJpg);
      assert.equal(sha256(savedJpg.bytes), sha256(jpg));

      // 2. 5 MiB (5,242,880 bytes) -> upload session (> 4 MiB), ignores MAX_UPLOAD_BYTES=1024
      const big = Buffer.alloc(5 * 1024 * 1024);
      for (let i = 0; i < big.length; i++) big[i] = (i * 17 + 5) & 0xff;
      const res2 = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(big.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-big',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-big'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'large-doc.bin',
            content_type: 'application/octet-stream',
            conflict: 'fail',
            exact_size: big.length,
            transfer_key: 'tx-big-1',
          }),
        },
        body: new Uint8Array(big),
      });
      assert.equal(res2.status, 200);
      const r2 = (await res2.json()) as Record<string, unknown>;
      assert.equal(r2.uploadMode, 'upload_session');
      assert.equal(r2.size, big.length);
      assert.equal(createSessionCalls, 1);
      // Verify NO Authorization header ever went to uploadUrl
      assert.ok(uploadUrlCalls.length > 1);
      for (const c of uploadUrlCalls) {
        assert.equal(c.authHeader, null, 'Authorization must never be sent to pre-auth uploadUrl');
      }
      const savedBig = storedFiles.get(`${FOLDER_ID}/large-doc.bin`);
      assert.ok(savedBig);
      assert.equal(sha256(savedBig.bytes), sha256(big));

      // 3. Idempotent retry with same transfer_key returns same receipt without 409 or new session
      const preRetry = await fetch(`http://127.0.0.1:${port}/internal/uploads/preflight`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-retry',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-retry'),
        },
        body: JSON.stringify({
          site_id: SITE_ID,
          drive_id: DRIVE_ID,
          parent_item_id: FOLDER_ID,
          name: 'large-doc.bin',
          transfer_key: 'tx-big-1',
        }),
      });
      assert.equal(preRetry.status, 200);
      const preJson = (await preRetry.json()) as {
        status: string;
        receipt?: Record<string, unknown>;
      };
      assert.equal(preJson.status, 'already_completed');
      assert.equal(preJson.receipt?.id, r2.id);
      assert.equal(createSessionCalls, 1);

      // 4. Different transfer_key targeting same name fails with 409 conflict
      const conflictRes = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(jpg.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-conflict',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-conflict'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'photo.jpg',
            conflict: 'fail',
            exact_size: jpg.length,
            transfer_key: 'tx-jpg-2-different',
          }),
        },
        body: new Uint8Array(jpg),
      });
      assert.equal(conflictRes.status, 409);
      assert.match(await conflictRes.text(), /already exists|conflict/i);

      // 5. Verify no uploadUrl / secret leaked to logs or responses
      const allText = JSON.stringify([r1, r2, preJson, logs]);
      assert.equal(allText.includes('SECRET_UPLOAD_TOKEN_NEVER_LEAK'), false);
      assert.equal(allText.includes('tok-sp-bearer-secret'), false);
      assert.equal(allText.includes('sp-secret-never-leak'), false);
    } finally {
      console.log = origLog;
      console.error = origErr;
      srv.close();
    }
  });

  it('recovers from mid-session 503 via nextExpectedRanges, ambiguous final-chunk 404, and surfaces provider limits without leaking uploadUrl', async () => {
    const { srv, portPromise } = startTestServer();
    const port = await portPromise;
    const logs: string[] = [];
    const origErr = console.error;
    console.error = (...a: unknown[]) => logs.push(a.map(String).join(' '));

    try {
      const data = Buffer.alloc(4_500_000);
      for (let i = 0; i < data.length; i++) data[i] = (i * 7 + 1) & 0xff;

      // 1. Mid-upload transient 503 -> GET uploadUrl -> resumes without duplicating
      failChunkMode = 'transient_503';
      chunkFailuresRemaining = 1;
      const resResume = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-resume',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-resume'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'resumed.bin',
            conflict: 'fail',
            exact_size: data.length,
            transfer_key: 'tx-resume',
          }),
        },
        body: new Uint8Array(data),
      });
      assert.equal(resResume.status, 200);
      assert.ok(
        uploadUrlCalls.some((c) => c.method === 'GET'),
        'queried uploadUrl for nextExpectedRanges',
      );
      assert.equal(
        sha256(storedFiles.get(`${FOLDER_ID}/resumed.bin`)?.bytes ?? Buffer.alloc(0)),
        sha256(data),
      );

      // 2. Ambiguous final-chunk completion (503 after commit + GET 404 -> reconciles item)
      failChunkMode = 'ambiguous_final_404';
      chunkFailuresRemaining = 1;
      const resAmb = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-amb',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-amb'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'session-ambiguous.bin',
            conflict: 'fail',
            exact_size: data.length,
            transfer_key: 'tx-amb',
          }),
        },
        body: new Uint8Array(data),
      });
      assert.equal(resAmb.status, 200);
      const ambJson = (await resAmb.json()) as Record<string, unknown>;
      assert.equal(ambJson.id, 'item-ambiguous-1');

      // 3. Provider 413 limit -> error must redact uploadUrl
      failChunkMode = 'limit_413';
      const res413 = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-413',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-413'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'too-big.bin',
            conflict: 'fail',
            exact_size: data.length,
            transfer_key: 'tx-413',
          }),
        },
        body: new Uint8Array(data),
      });
      assert.equal(res413.status, 413);
      const errText413 = await res413.text();
      assert.match(errText413, /limit|413|exceeds/i);
      assert.equal(errText413.includes('SECRET_UPLOAD_TOKEN_NEVER_LEAK'), false);
      assert.ok(sessionCancelled, 'upload session cancelled after non-retryable error');

      // 4. SSRF guard rejects untrusted uploadUrl
      failChunkMode = 'evil_upload_url';
      const resEvil = await fetch(`http://127.0.0.1:${port}/internal/uploads/stream`, {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          'content-length': String(data.length),
          'x-axle-tenant': 'alpha',
          'x-axle-request-id': 'req-evil',
          'x-axle-tenant-signature': signTenant(privPem, 'alpha', 'req-evil'),
          'x-axle-upload-meta': encodeMeta({
            site_id: SITE_ID,
            drive_id: DRIVE_ID,
            parent_item_id: FOLDER_ID,
            name: 'evil.bin',
            conflict: 'fail',
            exact_size: data.length,
            transfer_key: 'tx-evil',
          }),
        },
        body: new Uint8Array(data),
      });
      assert.equal(resEvil.status, 502);
      assert.match(await resEvil.text(), /upload session URL/i);

      assert.equal(logs.join('\n').includes('SECRET_UPLOAD_TOKEN_NEVER_LEAK'), false);
    } finally {
      console.error = origErr;
      srv.close();
    }
  });
});
