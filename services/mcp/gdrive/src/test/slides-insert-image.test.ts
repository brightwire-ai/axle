/**
 * gdrive_slides_insert_image (PageForge Phase 3b): uploads a PNG inside the tenant's allowlist,
 * grants a transient link-only "anyone with the link" reader permission on that PNG only (when
 * DEFAULT_SHARE_DOMAIN is set — otherwise fails closed before any Drive write), calls Slides
 * presentations.batchUpdate createImage on the validated slideId, and deletes the transient
 * permission on every exit path (success, Slides 400 error, and thrown response parse error).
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
  Buffer.from('IHDR fake slide png bytes'),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);

// biome-ignore lint/suspicious/noExplicitAny: existing test pattern
type ToolResult = { text: string; isError: boolean; json: any };

describe('gdrive_slides_insert_image', () => {
  const fake = new FakeGoogle();
  // biome-ignore lint/suspicious/noExplicitAny: test fixture recording
  const slidesSeen: { method: string; path: string; body: any }[] = [];
  let slidesMode: 'ok' | 'error' | 'throw' = 'ok';
  let deckRevision = 'rev-s1';

  const slidesSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const body =
        raw && (req.headers['content-type'] ?? '').toString().includes('json')
          ? JSON.parse(raw)
          : undefined;
      slidesSeen.push({ method: req.method ?? '', path: url.pathname, body });
      const json = (status: number, b: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(b));
      };
      const getMatch = url.pathname.match(/^\/slides\/v1\/presentations\/([^/:]+)$/);
      const batchMatch = url.pathname.match(/^\/slides\/v1\/presentations\/([^/:]+):batchUpdate$/);
      if (getMatch && req.method === 'GET') {
        // biome-ignore lint/style/noNonNullAssertion: regex capture present
        const id = decodeURIComponent(getMatch[1]!);
        const deck = fake.fixture.slides?.[id];
        if (!deck) {
          return json(404, {
            error: { code: 404, message: 'Presentation not found.', status: 'NOT_FOUND' },
          });
        }
        return json(200, {
          presentationId: id,
          revisionId: deckRevision,
          // biome-ignore lint/suspicious/noExplicitAny: fixture object
          slides: deck.slides.map((s: any) => ({ objectId: s.objectId, pageElements: [] })),
        });
      }
      if (batchMatch && req.method === 'POST') {
        // biome-ignore lint/style/noNonNullAssertion: regex capture present
        const id = decodeURIComponent(batchMatch[1]!);
        const required = body?.writeControl?.requiredRevisionId;
        if (required && required !== deckRevision) {
          return json(400, {
            error: {
              code: 400,
              message: 'The presentation was modified since the required revision.',
              status: 'FAILED_PRECONDITION',
            },
          });
        }
        if (slidesMode === 'error') {
          return json(400, {
            error: {
              code: 400,
              message: 'Invalid requests[0].createImage: image URI unreachable.',
              status: 'INVALID_ARGUMENT',
            },
          });
        }
        if (slidesMode === 'throw') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('');
          return;
        }
        deckRevision = 'rev-s2';
        return json(200, {
          presentationId: id,
          replies: [{ createImage: { objectId: 'img-obj-1' } }],
          writeControl: { requiredRevisionId: deckRevision },
        });
      }
      return json(404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } });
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
    assert.equal(res.status, 200);
    const raw = await res.text();
    const data =
      raw
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .find((l) => l.startsWith('{')) ?? raw;
    const msg = JSON.parse(data);
    const text = msg.result?.content?.[0]?.text ?? '';
    // biome-ignore lint/suspicious/noExplicitAny: test parsing
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { text, isError: msg.result?.isError === true, json };
  }

  const permPosts = () =>
    fake.seen.filter((s) => s.method === 'POST' && /\/permissions\?/.test(s.path));
  const permDeletes = (fileId: string) =>
    fake.seen.filter(
      (s) => s.method === 'DELETE' && s.path.startsWith(`/drive/v3/files/${fileId}/permissions/`),
    );
  const upload = () => fake.seen.find((s) => s.path.startsWith('/upload/drive/v3/files'));

  function assertLifecycle(fileId: string) {
    const posts = permPosts();
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]?.body, {
      type: 'anyone',
      role: 'reader',
      allowFileDiscovery: false,
    });
    assert.equal(permDeletes(fileId).length, 1);
    // biome-ignore lint/suspicious/noExplicitAny: fixture object
    const left = (fake.fixture.permissions?.[fileId] ?? []).filter((p: any) => p.type === 'anyone');
    assert.equal(left.length, 0);
  }

  async function seedDeck(p: number) {
    const created = await call(p, 'alpha', 'gdrive_slides_create', {
      folderId: 'fld-alpha-root',
      title: 'Q1 Deck',
      slides: [{ layout: 'TITLE_ONLY', title: 'Architecture' }],
    });
    assert.equal(created.isError, false, created.text);
    return created.json.id as string;
  }

  before(async () => {
    await fake.start();
    fake.registerKey(ALPHA_SA, PUB);
    await new Promise<void>((r) => slidesSrv.listen(0, '127.0.0.1', () => r()));
    const slidesPort = (slidesSrv.address() as AddressInfo).port;
    const env = {
      ...fake.env(),
      GSLIDES_API_BASE: `http://127.0.0.1:${slidesPort}/slides/v1`,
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
    slidesSrv.close();
    fake.stop();
  });

  beforeEach(() => {
    fake.seen.length = 0;
    fake.permissionStatus = 200;
    fake.allowAnyoneGrant = true;
    fake.permissionPostCorrupt = false;
    fake.permissionDeleteFailures = 0;
    fake.permissionListPageSize = 0;
    slidesSeen.length = 0;
    slidesMode = 'ok';
    deckRevision = 'rev-s1';
  });

  it('inserts a PNG on the target slide and revokes the transient permission', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;
    slidesSeen.length = 0;

    const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: PNG.toString('base64'),
      widthPt: 480,
      heightPt: 270,
      xPt: 120,
      yPt: 80,
    });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.json.slideId, 'p');
    assert.equal(r.json.objectId, 'img-obj-1');
    assert.equal(r.json.revisionId, 'rev-s2');
    assertLifecycle(r.json.imageFileId);

    const batch = slidesSeen.find((s) => s.path.endsWith(':batchUpdate'));
    assert.ok(batch);
    const req = batch.body.requests[0].createImage;
    assert.equal(req.elementProperties.pageObjectId, 'p');
    assert.equal(req.elementProperties.size.width.magnitude, 480);
    assert.equal(req.elementProperties.size.height.magnitude, 270);
    assert.equal(req.elementProperties.transform.translateX, 120);
    assert.equal(req.elementProperties.transform.translateY, 80);
  });

  it('revokes transient permission on Slides API error and thrown parse error', async () => {
    const deckId = await seedDeck(port);
    for (const mode of ['error', 'throw'] as const) {
      fake.seen.length = 0;
      slidesMode = mode;
      const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
        presentationId: deckId,
        slideId: 'p',
        imageBase64: PNG.toString('base64'),
      });
      assert.equal(r.isError, true);
      const uploaded = Object.keys(fake.fixture.permissions ?? {}).find((id) =>
        fake.seen.some(
          (s) => s.method === 'DELETE' && s.path.includes(`/files/${id}/permissions/`),
        ),
      );
      assert.ok(uploaded, `expected cleanup on mode=${mode}`);
      assertLifecycle(uploaded);
    }
  });

  it('refuses non-PNG bytes, oversized PNG, invalid slideId, and unknown slideId before uploading', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;

    const nonPng = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: JPEG.toString('base64'),
    });
    assert.equal(nonPng.isError, true);
    assert.match(nonPng.text, /not a PNG/);

    const huge = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024 + 1)]);
    const overCap = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: huge.toString('base64'),
    });
    assert.equal(overCap.isError, true);
    assert.match(overCap.text, /2 MiB/);

    const badId = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'bad/id!',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(badId.isError, true);
    assert.match(badId.text, /slideId/);

    const missingSlide = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'no-such-slide',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(missingSlide.isError, true);
    assert.match(missingSlide.text, /not found/);

    assert.equal(upload(), undefined, 'nothing should be uploaded on validation failure');
  });

  it('fails closed when DEFAULT_SHARE_DOMAIN is unset', async () => {
    const deckId = await seedDeck(port);
    const slidesPort = (slidesSrv.address() as AddressInfo).port;
    const { app } = createApp({
      ...fake.env(),
      GSLIDES_API_BASE: `http://127.0.0.1:${slidesPort}/slides/v1`,
      GDRIVE__ALPHA__SERVICE_ACCOUNT_JSON: SA_JSON,
      GDRIVE__ALPHA__FOLDER_ALLOWLIST: 'fld-alpha-root',
      GDRIVE_TENANT_POLICY__ALPHA: JSON.stringify({ internalDomains: ['example.com'] }),
    } as NodeJS.ProcessEnv);
    const closedSrv = app.listen(0, '127.0.0.1');
    await new Promise((r) => closedSrv.once('listening', r));
    try {
      const closedPort = (closedSrv.address() as AddressInfo).port;
      fake.seen.length = 0;
      const r = await call(closedPort, 'alpha', 'gdrive_slides_insert_image', {
        presentationId: deckId,
        slideId: 'p',
        imageBase64: PNG.toString('base64'),
      });
      assert.equal(r.isError, true);
      assert.match(r.text, /DEFAULT_SHARE_DOMAIN/);
      assert.equal(upload(), undefined);
    } finally {
      closedSrv.close();
    }
  });

  it('recovers and deletes an anyone grant via permissions.list when create response is corrupt', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;
    fake.permissionPostCorrupt = true;

    const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(r.isError, true);
    const listCalls = fake.seen.filter(
      (s) => s.method === 'GET' && /\/drive\/v3\/files\/[^/]+\/permissions\?/.test(s.path),
    );
    assert.ok(listCalls.length >= 1, 'expected fallback permissions.list call');
    // biome-ignore lint/suspicious/noExplicitAny: fixture object
    for (const [, perms] of Object.entries<any[]>(fake.fixture.permissions ?? {})) {
      assert.equal(perms.filter((p) => p.type === 'anyone').length, 0);
    }
  });

  it('retries transient DELETE failure and succeeds once grant is removed', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;
    fake.permissionDeleteFailures = 1;

    const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(r.isError, false, r.text);
    assert.ok(permDeletes(r.json.imageFileId).length >= 2, 'expected retry DELETE call');
    const left = (fake.fixture.permissions?.[r.json.imageFileId] ?? []).filter(
      // biome-ignore lint/suspicious/noExplicitAny: fixture object
      (p: any) => p.type === 'anyone',
    );
    assert.equal(left.length, 0);
  });

  it('fails loudly instead of succeeding silently when all permission deletes fail', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;
    fake.permissionDeleteFailures = 99;

    const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(r.isError, true);
    assert.match(r.text, /cleanup failed/i);
  });

  it('paginates permissions.list and deletes a page-2 anyone grant when create response is corrupt', async () => {
    const deckId = await seedDeck(port);
    fake.seen.length = 0;
    fake.permissionPostCorrupt = true;
    fake.permissionListPageSize = 2;

    const r = await call(port, 'alpha', 'gdrive_slides_insert_image', {
      presentationId: deckId,
      slideId: 'p',
      imageBase64: PNG.toString('base64'),
    });
    assert.equal(r.isError, true);
    const listCalls = fake.seen.filter(
      (s) => s.method === 'GET' && /\/drive\/v3\/files\/[^/]+\/permissions\?/.test(s.path),
    );
    assert.ok(
      listCalls.length >= 2,
      `expected paginated permissions.list calls, got ${listCalls.length}`,
    );
    const firstListCall = listCalls[0];
    assert.ok(firstListCall, 'expected first permissions.list call');
    const page1Params = new URL(firstListCall.path, 'http://127.0.0.1').searchParams;
    assert.equal(page1Params.get('fields'), 'nextPageToken,permissions(id,type,role)');
    assert.equal(page1Params.get('pageSize'), '100');
    assert.ok(
      listCalls.some(
        (s) => new URL(s.path, 'http://127.0.0.1').searchParams.get('pageToken') === '2',
      ),
      'expected follow-up permissions.list call with pageToken=2',
    );
    const deleteCalls = fake.seen.filter(
      (s) => s.method === 'DELETE' && /\/drive\/v3\/files\/[^/]+\/permissions\//.test(s.path),
    );
    assert.equal(deleteCalls.length, 1, 'expected page-2 anyone grant to be deleted');
    const uploadedFileId = deleteCalls[0]?.path.match(
      /^\/drive\/v3\/files\/([^/]+)\/permissions\//,
    )?.[1];
    assert.ok(uploadedFileId, 'expected uploaded image fileId from DELETE call');
    const perms = fake.fixture.permissions?.[decodeURIComponent(uploadedFileId)] ?? [];
    // biome-ignore lint/suspicious/noExplicitAny: fixture object
    assert.equal(perms.filter((p: any) => p.type === 'anyone').length, 0);
  });
});
