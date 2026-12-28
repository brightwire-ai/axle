/**
 * gdrive_doc_insert_image (fleet rendering P3-2): the PNG is uploaded inside the tenant's
 * allowlist, granted a transient link-only "anyone with the link" reader permission (only when
 * DEFAULT_SHARE_DOMAIN is configured — otherwise the tool fails closed before any Drive write;
 * the grant is on the uploaded PNG only, never on the Doc), inserted with Docs
 * insertInlineImage, and the permission is deleted again on every exit path: success, a Docs
 * API error, and a thrown (unparseable-response) error — no public grant is left behind.
 * Non-PNG bytes are refused before anything is written to Drive.
 *
 * Drive/auth run against FakeGoogle (fake-google.ts); Docs runs against a small local server
 * here because insertInlineImage is the one Docs request the structural fake body does not
 * model — this server serves documents.get from the same fixture and records batchUpdate.
 */

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../server.js';
import { FakeGoogle } from './fake-google.js';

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

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('IHDR fake png bytes'),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]); // starts \xff\xd8\xff\xe0 JFIF

// biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
type ToolResult = { text: string; isError: boolean; json: any };

describe('gdrive_doc_insert_image', () => {
  const fake = new FakeGoogle();
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const docsSeen: { method: string; path: string; body: any }[] = [];
  /** ok: apply the insert; error: Docs answers 400; throw: Docs answers 200 with an empty body, so parsing the response throws (not a GoogleApiError). */
  let docsMode: 'ok' | 'error' | 'throw' = 'ok';
  const docsSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const body =
        raw && (req.headers['content-type'] ?? '').toString().includes('json')
          ? JSON.parse(raw)
          : raw
            ? raw
            : undefined;
      docsSeen.push({ method: req.method ?? '', path: url.pathname, body });
      const one = url.pathname.match(/^\/docs\/v1\/documents\/([^/:]+)$/);
      const batch = url.pathname.match(/^\/docs\/v1\/documents\/([^/:]+):batchUpdate$/);
      const json = (status: number, b: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      if (one && req.method === 'GET') {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const d = fake.doc(decodeURIComponent(one[1]!));
        if (!d)
          return json(404, {
            error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
          });
        return json(200, d.toJson());
      }
      if (batch && req.method === 'POST') {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const d = fake.doc(decodeURIComponent(batch[1]!));
        if (!d)
          return json(404, {
            error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
          });
        const required = body?.writeControl?.requiredRevisionId;
        if (required && required !== d.revisionId)
          return json(400, {
            error: {
              code: 400,
              message: 'The document was modified since the required revision.',
              status: 'FAILED_PRECONDITION',
            },
          });
        if (docsMode === 'error')
          return json(400, {
            error: {
              code: 400,
              message: 'Invalid requests[0].insertInlineImage: The image URI is not accessible.',
              status: 'INVALID_ARGUMENT',
            },
          });
        if (docsMode === 'throw') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return void res.end('');
        }
        d.revisionId = 'rev-img-1';
        return json(200, {
          documentId: d.documentId,
          replies: [{}],
          writeControl: { requiredRevisionId: d.revisionId },
        });
      }
      return json(404, {
        error: {
          code: 404,
          message: `no fake Docs route for ${req.method} ${url.pathname}`,
          status: 'NOT_FOUND',
        },
      });
    });
  });

  let srv: ReturnType<ReturnType<typeof createApp>['app']['listen']>;
  let port = 0;

  async function call(
    p: number,
    slug: string,
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult> {
    const res = await fetch(`http://127.0.0.1:${p}/mcp`, {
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
    assert.ok(msg.result, `${name}: ${JSON.stringify(msg).slice(0, 400)}`);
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

  const insert = (args: Record<string, unknown> = {}) =>
    call(port, 'alpha', 'gdrive_doc_insert_image', {
      docId: 'doc-alpha-prd',
      heading: 'Runway dashboard PRD',
      imageBase64: PNG.toString('base64'),
      ...args,
    });

  const permPosts = () =>
    fake.seen.filter((s) => s.method === 'POST' && /\/permissions\?/.test(s.path));
  const permDeletes = (fileId: string) =>
    fake.seen.filter(
      (s) => s.method === 'DELETE' && s.path.startsWith(`/drive/v3/files/${fileId}/permissions/`),
    );
  const upload = () => fake.seen.find((s) => s.path.startsWith('/upload/drive/v3/files'));
  const docsBatches = () => docsSeen.filter((d) => d.path.endsWith(':batchUpdate'));

  /** The whole permission lifecycle of one insert: created with the exact anyone-reader shape on the PNG, then deleted. */
  function assertLifecycle(fileId: string) {
    const posts = permPosts();
    assert.equal(posts.length, 1, 'exactly one permission.create');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const post = posts[0]!;
    assert.match(post.path, new RegExp(`^/drive/v3/files/${fileId}/permissions\\?`));
    assert.match(post.path, /sendNotificationEmail=false/);
    assert.match(post.path, /supportsAllDrives=true/);
    assert.deepEqual(
      post.body,
      { type: 'anyone', role: 'reader', allowFileDiscovery: false },
      'a transient link-only anyone reader on the uploaded PNG, nothing broader',
    );
    const dels = permDeletes(fileId);
    assert.equal(dels.length, 1, 'the permission is deleted again');
    assert.ok(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      dels[0]!.path.length > `/drive/v3/files/${fileId}/permissions/`.length,
      'the delete names the created permission id',
    );
    // And it is really gone from the file's grants.
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const left = (fake.fixture.permissions?.[fileId] ?? []).filter((p: any) => p.type === 'anyone');
    assert.equal(left.length, 0, 'no anyone grant remains on the uploaded image');
  }

  before(async () => {
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    await new Promise<void>((r) => docsSrv.listen(0, '127.0.0.1', () => r()));
    const docsPort = (docsSrv.address() as AddressInfo).port;
    const env = {
      ...fake.env(),
      GDOCS_API_BASE: `http://127.0.0.1:${docsPort}/docs/v1`,
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE__ALPHA__DEFAULT_SHARE_DOMAIN: 'example.com',
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['example.com'] }),
    } as NodeJS.ProcessEnv;
    const { app } = createApp(env);
    srv = app.listen(0, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    port = (srv.address() as AddressInfo).port;
  });
  after(() => {
    srv.close();
    docsSrv.close();
    fake.stop();
  });
  beforeEach(() => {
    fake.seen.length = 0;
    fake.permissionStatus = 200;
    fake.allowAnyoneGrant = true; // the transient PNG grant is the one anyone grant this fake accepts
    docsSeen.length = 0;
    docsMode = 'ok';
  });

  it('inserts the PNG below the heading: uploaded inside the allowlist, Docs request shape, revision guard, permission created then deleted', async () => {
    const r = await insert();
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.id, 'doc-alpha-prd');
    assert.equal(r.json.heading, 'Runway dashboard PRD');
    assert.match(r.json.imageFileId, /^upl-/);
    assert.equal(r.json.imageBytes, PNG.length);
    assert.equal(r.json.revisionId, 'rev-img-1');

    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const up = upload()!;
    assert.ok(up, "the PNG is uploaded through Drive's multipart upload");
    const created = fake.file(r.json.imageFileId);
    assert.equal(created.mimeType, 'image/png');
    assert.deepEqual(
      created.parents,
      ['fld-alpha-sub'],
      "stored in the document's own folder, inside the allowlist",
    );

    const batches = docsBatches();
    assert.equal(batches.length, 1);
    // Docs indexes are UTF-16 and half-open. "Runway dashboard PRD\n" is 21 code units
    // and the body starts at 1, so the heading paragraph is [1, 22). endIndex already
    // includes the trailing newline; the image goes at that index (the first index of
    // the next paragraph). The fixture's handwritten 24 is two past the text and would
    // land inside "Goal".
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const heading = fake
      .doc('doc-alpha-prd')!
      .toJson()
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      .body.content.find((el: any) => el.paragraph?.paragraphStyle?.namedStyleType === 'HEADING_1');
    assert.deepEqual([heading.startIndex, heading.endIndex], [1, 22]);
    assert.deepEqual(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      batches[0]!.body.requests,
      [
        {
          insertInlineImage: {
            location: { index: heading.endIndex },
            uri: `https://drive.google.com/uc?id=${r.json.imageFileId}&export=download`,
          },
        },
      ],
      'inserted right below the heading paragraph ([1,22)), after its trailing newline, with the Drive URI the transient link permission serves',
    );
    assert.equal(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      batches[0]!.body.writeControl.requiredRevisionId,
      'rev-1',
      'conflict-checked against the revision just read',
    );

    assertLifecycle(r.json.imageFileId);
    // Docs calls go to the separate local Docs server, so Drive's own record proves the order:
    // upload, grant, revoke — the grant brackets the insert (docsSeen: one get, one batchUpdate).
    const seq = fake.seen.map((s) =>
      s.path.startsWith('/upload/drive/v3/files')
        ? 'upload'
        : s.method === 'POST' && s.path.includes('/permissions?')
          ? 'grant'
          : s.method === 'DELETE' && s.path.includes('/permissions/')
            ? 'revoke'
            : 'other',
    );
    assert.ok(
      seq.indexOf('upload') < seq.indexOf('grant'),
      'the PNG exists in Drive before it is shared',
    );
    assert.ok(seq.indexOf('grant') < seq.indexOf('revoke'), 'the grant is revoked again');
    assert.deepEqual(
      docsSeen.map((d) => `${d.method} ${d.path.endsWith(':batchUpdate') ? 'batchUpdate' : 'get'}`),
      ['GET get', 'POST batchUpdate'],
    );
  });

  it('a Docs API error still deletes the permission (create -> insert fails -> revoke)', async () => {
    docsMode = 'error';
    const r = await insert();
    assert.equal(r.isError, true);
    assert.match(r.text, /HTTP 400/);
    assert.match(r.text, /insertInlineImage/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const up = upload()!;
    assert.ok(up, 'the image was uploaded before the insert failed');
    // The uploaded file id is not in an error result; recover it from the permission calls.
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const created = permPosts()[0]!;
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assertLifecycle(created.path.match(/^\/drive\/v3\/files\/([^/]+)\/permissions/)![1]!);
    assert.equal(
      docsBatches().length,
      1,
      'the failing insert was attempted (and revision-guarded)',
    );
  });

  it('a thrown error (the Docs response cannot be parsed) still deletes the permission', async () => {
    docsMode = 'throw';
    const r = await insert();
    assert.equal(r.isError, true);
    assert.match(r.text, /JSON|fetch failed|terminated/i);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const created = permPosts()[0]!;
    assert.ok(created, 'the permission was created before the throw');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assertLifecycle(created.path.match(/^\/drive\/v3\/files\/([^/]+)\/permissions/)![1]!);
    assert.equal(docsBatches().length, 1, 'the insert was attempted before the throw');
  });

  it('the anyone grant is on the uploaded PNG only; the Doc never receives any permission', async () => {
    await insert(); // success
    docsMode = 'error';
    await insert(); // Docs error
    const posts = permPosts();
    assert.equal(posts.length, 2);
    for (const p of posts) {
      assert.equal(p.body.type, 'anyone');
      assert.equal(p.body.role, 'reader');
      assert.equal(p.body.allowFileDiscovery, false);
      assert.equal(p.body.domain, undefined, 'an anyone grant carries no domain');
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const fileId = p.path.match(/^\/drive\/v3\/files\/([^/]+)\/permissions/)![1]!;
      assert.match(fileId, /^upl-/, 'the grant targets the uploaded PNG');
      assert.notEqual(fileId, 'doc-alpha-prd', 'never the Doc');
    }
    const docPermCalls = fake.seen.filter((s) =>
      /\/drive\/v3\/files\/doc-alpha-prd\/permissions/.test(s.path),
    );
    assert.equal(docPermCalls.length, 0, 'no permission call of any kind is made on the Doc');
  });

  it('a non-PNG image is refused before any Drive write', async () => {
    const r = await insert({ imageBase64: JPEG.toString('base64') });
    assert.equal(r.isError, true);
    assert.match(r.text, /not a PNG/);
    assert.equal(fake.seen.length, 0, 'no Drive call at all, not even a token mint');
    assert.equal(docsSeen.length, 0);
    const badB64 = await insert({ imageBase64: 'not valid base64!!' });
    assert.equal(badB64.isError, true);
    assert.match(badB64.text, /base64/);
    assert.equal(fake.seen.length, 0);
  });

  it('an image over 2 MiB is refused before any Drive write', async () => {
    const big = Buffer.alloc(2 * 1024 * 1024 + 1);
    PNG.subarray(0, 8).copy(big, 0);
    const r = await insert({ imageBase64: big.toString('base64') });
    assert.equal(r.isError, true);
    assert.match(r.text, /2 MiB/);
    assert.equal(fake.seen.length, 0);
    assert.equal(docsSeen.length, 0);
  });

  it('without DEFAULT_SHARE_DOMAIN the tool fails closed before any Drive write', async () => {
    const docsPort = (docsSrv.address() as AddressInfo).port;
    const { app } = createApp({
      ...fake.env(),
      GDOCS_API_BASE: `http://127.0.0.1:${docsPort}/docs/v1`,
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['example.com'] }),
    } as NodeJS.ProcessEnv);
    const local = app.listen(0, '127.0.0.1');
    await new Promise((r) => local.once('listening', r));
    const p = (local.address() as AddressInfo).port;
    try {
      const r = await call(p, 'alpha', 'gdrive_doc_insert_image', {
        docId: 'doc-alpha-prd',
        heading: 'Runway dashboard PRD',
        imageBase64: PNG.toString('base64'),
      });
      assert.equal(r.isError, true);
      assert.match(r.text, /DEFAULT_SHARE_DOMAIN/);
      assert.match(r.text, /fail closed|fails closed/);
      assert.equal(fake.seen.length, 0, 'nothing is uploaded, shared or inserted');
      assert.equal(docsSeen.length, 0);
    } finally {
      local.close();
    }
  });

  it('a document outside the allowlist, or a heading that does not exist, is refused before any upload or permission', async () => {
    const out = await insert({ docId: 'doc-outside' });
    assert.equal(out.isError, true);
    assert.match(out.text, /not inside tenant 'alpha' allowlisted Drive folders/);
    assert.equal(upload(), undefined);
    assert.equal(permPosts().length, 0);
    assert.equal(docsSeen.length, 0);

    fake.seen.length = 0;
    const noHeading = await insert({ heading: 'No such heading' });
    assert.equal(noHeading.isError, true);
    assert.match(noHeading.text, /no heading/);
    assert.match(noHeading.text, /gdrive_doc_outline/);
    assert.equal(upload(), undefined);
    assert.equal(permPosts().length, 0);
  });
});
