import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../server.js';
import { SignClient, schemas } from '../sign.js';
import { DirCredSource, TenantResolver } from '../tenants.js';

const transfer = {
  driveUrl: 'http://mcp-gdrive:8080',
  repairTemplate: 'http://repair-{slug}',
  headers: {},
};
const token = 'api_test_only_secret';
const creds = { slug: 'example', token };
const recipient = { email: 'signer@example.test', name: 'Signer', role: 'SIGNER' };
const field = {
  recipientId: 7,
  type: 'SIGNATURE',
  pageNumber: 3,
  pageX: 10,
  pageY: 60,
  width: 30,
  height: 8,
};
const doc = {
  id: 42,
  title: 'Agreement',
  status: 'DRAFT',
  recipients: [
    {
      id: 7,
      ...recipient,
      token: 'recipient-secret',
      signingUrl: 'https://example.test/sign/secret',
    },
  ],
  fields: [{ id: 9, ...field }],
  apiToken: token,
};
const response = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status });

test('pending job: one uploaded PDF, signer, page 3 field, readback, NONE; only mocked upstream', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = new SignClient(
    creds,
    undefined,
    async (url, init) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calls.push({ url: String(url), init: init! });
      if (String(url).includes('/draft/')) {
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        const b = Buffer.from(init!.body as Uint8Array),
          h = createHash('sha256').update(b).digest('hex');
        return response({
          documentId: 42,
          status: 'DRAFT',
          sourceSha256: h,
          uploadedSha256: h,
          hashMatch: true,
          bytes: b.length,
          pages: 1,
        });
      }
      if (String(url).endsWith('/document/create')) return response({ id: 42, token });
      if (String(url).endsWith('/recipient/create')) return response(doc.recipients[0]);
      if (String(url).endsWith('/field/create')) return response(doc.fields[0]);
      if (String(url).endsWith('/distribute')) return response({ ...doc, status: 'PENDING' });
      return response(doc);
    },
    transfer,
  );
  const pdf = Buffer.from('%PDF-1.7\nfixture');
  const h = createHash('sha256').update(pdf).digest('hex');
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const created: any = await client.call('sign_create_document', {
    title: 'Agreement',
    pdfBase64: pdf.toString('base64'),
    sourceSha256: h,
    recipients: [recipient],
    confirmed: true,
  });
  assert.equal(created.id, 42);
  assert.equal(created.hashMatch, true);
  assert.equal(created.uploadedSha256, h);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const form = calls[0]!.init.body as FormData;
  const payload = JSON.parse(String(form.get('payload')));
  assert.deepEqual(payload.recipients, [recipient]);
  assert.equal(payload.meta.distributionMethod, 'NONE');
  assert.equal((form.get('file') as Blob).type, 'application/pdf');
  await client.call('sign_add_recipient', { documentId: 42, recipient, confirmed: true });
  await client.call('sign_add_field', { documentId: 42, field, confirmed: true });
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const body = JSON.parse(calls[3]!.init.body as string);
  assert.equal(body.field.pageNumber, 3);
  assert.deepEqual(body.field.fieldMeta, { type: 'signature' });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const readback: any = await client.call('sign_get_document', { documentId: 42 });
  assert.equal(readback.title, 'Agreement');
  assert.equal(readback.recipients[0].id, 7);
  assert.equal(readback.fields[0].pageNumber, 3);
  assert.deepEqual(await client.call('sign_distribute', { documentId: 42, confirmed: true }), {
    id: 42,
    status: 'PENDING',
  });
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  assert.deepEqual(JSON.parse(calls.at(-1)!.init.body as string), {
    documentId: 42,
    meta: { distributionMethod: 'NONE' },
  });
  assert.deepEqual(await client.call('sign_get_status', { documentId: 42 }), {
    id: 42,
    status: 'DRAFT',
  });
  for (const call of calls) {
    if (call.url.includes('/draft/')) continue;
    assert.match(
      call.url,
      /^http:\/\/documenso\.spoke-example\.svc\.cluster\.local:3000\/api\/v2\/document/,
    );
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    assert.equal((call.init.headers as any).Authorization, token);
    assert.equal(call.init.redirect, 'error');
  }
  assert.doesNotMatch(JSON.stringify(readback), /recipient-secret|signingUrl|api_test|https:/);
});

test('confirmation, PDF, fields and EMAIL guard failures do not mutate', async () => {
  let calls = 0;
  const client = new SignClient(creds, undefined, async (_u, init) => {
    calls++;
    assert.equal(init?.method, 'GET');
    return response({ ...doc, fields: [] });
  });
  await assert.rejects(
    client.call('sign_create_document', {
      title: 'x',
      recipients: [recipient],
      pdfBase64: 'bm90IHBkZg==',
      confirmed: true,
    }),
  );
  await assert.rejects(
    client.call('sign_create_document', {
      title: 'x',
      recipients: [recipient],
      pdfBase64: '%%%',
      confirmed: true,
    }),
  );
  await assert.rejects(
    client.call('sign_add_recipient', { documentId: 42, recipient, confirmed: false }),
  );
  await assert.rejects(
    client.call('sign_add_recipient', {
      documentId: 42,
      recipient: { ...recipient, email: 'not-an-email' },
      confirmed: true,
    }),
  );
  await assert.rejects(
    client.call('sign_add_field', {
      documentId: 42,
      field: { ...field, pageNumber: 0 },
      confirmed: true,
    }),
  );
  await assert.rejects(
    client.call('sign_add_field', {
      documentId: 42,
      field: { ...field, width: 99 },
      confirmed: true,
    }),
  );
  await assert.rejects(
    client.call('sign_distribute', {
      documentId: 42,
      distributionMethod: 'EMAIL',
      confirmed: true,
    }),
  );
  assert.equal(calls, 0);
  await assert.rejects(
    client.call('sign_distribute', { documentId: 42, confirmed: true }),
    /SIGNATURE/,
  );
  assert.equal(calls, 1);
});

test('EMAIL works only when explicitly requested, non-DRAFT cannot be resent', async () => {
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  let posted: any;
  const client = new SignClient(creds, undefined, async (_u, init) => {
    if (init?.method === 'GET') return response(doc);
    posted = JSON.parse(init?.body as string);
    return response({ id: 42, status: 'PENDING' });
  });
  await client.call('sign_distribute', {
    documentId: 42,
    confirmed: true,
    distributionMethod: 'EMAIL',
    emailRequested: true,
  });
  assert.equal(posted.meta.distributionMethod, 'EMAIL');
  const pending = new SignClient(creds, undefined, async (_u, init) => {
    assert.equal(init?.method, 'GET');
    return response({ ...doc, status: 'PENDING' });
  });
  await assert.rejects(
    pending.call('sign_distribute', { documentId: 42, confirmed: true }),
    /DRAFT/,
  );
});

test('list projects only safe metadata, including free-text URL/token suppression', async () => {
  const client = new SignClient(creds, undefined, async (u) => {
    assert.match(String(u), /page=2&perPage=10/);
    return response({
      data: [{ ...doc, title: `${token} https://example.test/sign/private` }],
      count: 1,
      token,
    });
  });
  const result = await client.call('sign_list_documents', { page: 2, perPage: 10 });
  assert.doesNotMatch(JSON.stringify(result), /api_test|recipient-secret|https:|signingUrl/);
});

test('credential mount reads per request, fails closed across tenants and traversal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sign-creds-'));
  try {
    const resolver = new TenantResolver(new DirCredSource(dir));
    assert.throws(() => resolver.credsFor('brightwire'));
    writeFileSync(join(dir, 'brightwire__DOCUMENSO_API_TOKEN'), token);
    assert.equal(resolver.credsFor('brightwire').token, token);
    assert.throws(() => resolver.credsFor('another-tenant'));
    assert.throws(() => resolver.credsFor('../brightwire'));
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('HTTP MCP authenticates signed persona identity, lists all tools, redacts upstream failures', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const app = createApp(
    {
      SIGN__BRIGHTWIRE__DOCUMENSO_API_TOKEN: token,
      AXLE_TENANT_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    },
    async () => response({ error: token, signingUrl: 'https://private/sign/token' }, 401),
  );
  const listener = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => listener.once('listening', r));
  const address = listener.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${address.port}/mcp`);
  try {
    const denied = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-axle-tenant': 'brightwire' },
      body: '{}',
    });
    assert.equal(denied.status, 401);
    const ts = String(Date.now()),
      reqId = 'test-id';
    const signature = sign(
      null,
      Buffer.from(`brightwire\nmaria-legal\n${reqId}\n${ts}`),
      privateKey,
    ).toString('base64url');
    const headers = {
      'X-Axle-Tenant': 'brightwire',
      'X-Axle-Persona': 'maria-legal',
      'X-Axle-Request-Id': reqId,
      'X-Axle-Tenant-Signature': `v2.${ts}.${signature}`,
    };
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name).sort(), Object.keys(schemas).sort());
    const addField = listed.tools.find((t) => t.name === 'sign_add_field');
    assert.match(addField?.description ?? '', /SIGNATURE/);
    assert.match(addField?.description ?? '', /NAME/);
    assert.match(addField?.description ?? '', /TEXT/);
    assert.match(addField?.description ?? '', /DATE/);
    const addFieldSchema = JSON.stringify(addField?.inputSchema);
    for (const type of ['SIGNATURE', 'NAME', 'TEXT', 'DATE'])
      assert.match(addFieldSchema, new RegExp(type));
    const result = await client.callTool({
      name: 'sign_get_document',
      arguments: { documentId: 42 },
    });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /api_test|https:|signingUrl/);
    await client.close();
    const tampered = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'X-Axle-Tenant': 'other-tenant', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(tampered.status, 401);
  } finally {
    listener.closeAllConnections();
    await new Promise<void>((r) => listener.close(() => r()));
  }
});

test('Drive-to-Sign never decodes text or returns base64 and source mismatch never writes', async () => {
  const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 128, 255, 13, 10])]);
  const h = createHash('sha256').update(pdf).digest('hex');
  let writes = 0;
  const request: typeof fetch = async (url, init) => {
    if (String(url).includes('/internal/pdf/'))
      return new Response(new Uint8Array(pdf), { headers: { 'x-source-sha256': h } });
    if (String(url).endsWith('/document/create')) {
      writes++;
      const uploaded = Buffer.from(
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        await ((init!.body as FormData).get('file') as Blob).arrayBuffer(),
      );
      assert.deepEqual(uploaded, pdf);
      return response({ id: 42 });
    }
    if (String(url).includes('/draft/')) {
      writes++;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.deepEqual(Buffer.from(init!.body as Uint8Array), pdf);
      return response({
        documentId: 42,
        status: 'DRAFT',
        sourceSha256: h,
        uploadedSha256: h,
        bytes: pdf.length,
        hashMatch: true,
        pages: 1,
      });
    }
    return response(doc);
  };
  const c = new SignClient(creds, undefined, request, transfer);
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const out: any = await c.call('sign_create_document', {
    title: 'binary',
    driveFileId: 'drive-file-123',
    recipients: [recipient],
    confirmed: true,
  });
  assert.equal(out.hashMatch, true);
  assert.equal(writes, 2);
  assert.ok(!JSON.stringify(out).includes('base64'));
  writes = 0;
  await assert.rejects(
    c.call('sign_create_document', {
      title: 'changed',
      driveFileId: 'drive-file-123',
      sourceSha256: '0'.repeat(64),
      recipients: [recipient],
      confirmed: true,
    }),
    /SOURCE_HASH_MISMATCH/,
  );
  assert.equal(writes, 0);
  const corrupt = new SignClient(
    creds,
    undefined,
    async (u, i) =>
      String(u).includes('/draft/')
        ? response({
            documentId: 42,
            status: 'DRAFT',
            uploadedSha256: '0'.repeat(64),
            sourceSha256: h,
            bytes: pdf.length,
            hashMatch: true,
          })
        : request(u, i),
    transfer,
  );
  await assert.rejects(
    corrupt.call('sign_replace_pdf', {
      documentId: 42,
      pdfBase64: pdf.toString('base64'),
      sourceSha256: h,
      confirmed: true,
    }),
    /UPLOAD_HASH_MISMATCH/,
  );
});

test('sign_add_field uses the matching Documenso type and rejects an unknown type', async () => {
  const meta = { SIGNATURE: 'signature', NAME: 'name', TEXT: 'text', DATE: 'date' } as const;
  for (const type of ['SIGNATURE', 'NAME', 'TEXT', 'DATE'] as const) {
    const calls: { url: string; init: RequestInit }[] = [];
    const client = new SignClient(creds, undefined, async (url, init) => {
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      calls.push({ url: String(url), init: init! });
      return response({
        id: 9,
        recipientId: 7,
        type,
        page: 3,
        positionX: 10,
        positionY: 60,
        width: 30,
        height: 8,
        token: 'recipient-secret',
        signingUrl: 'https://example.test/sign/secret',
        customText: 'prefilled',
      });
    });
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const out: any = await client.call('sign_add_field', {
      documentId: 42,
      field: { ...field, type },
      confirmed: true,
    });
    assert.equal(calls.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.match(calls[0]!.url, /\/document\/field\/create$/);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const body = JSON.parse(calls[0]!.init.body as string);
    assert.equal(body.field.type, type);
    assert.deepEqual(body.field.fieldMeta, { type: meta[type] });
    assert.equal(body.field.recipientId, 7);
    assert.equal(body.field.pageNumber, 3);
    assert.equal(body.field.pageX, 10);
    assert.equal(body.field.pageY, 60);
    assert.equal(body.field.width, 30);
    assert.equal(body.field.height, 8);
    assert.deepEqual(out, {
      id: 9,
      recipientId: 7,
      type,
      pageNumber: 3,
      pageX: 10,
      pageY: 60,
      width: 30,
      height: 8,
    });
    assert.doesNotMatch(
      JSON.stringify(out),
      /recipient-secret|signingUrl|api_test|https:|prefilled/,
    );
  }
  const omittedCalls: { url: string; init: RequestInit }[] = [];
  const omitted = new SignClient(creds, undefined, async (url, init) => {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    omittedCalls.push({ url: String(url), init: init! });
    return response({
      id: 9,
      recipientId: 7,
      type: 'SIGNATURE',
      page: 3,
      positionX: 10,
      positionY: 60,
      width: 30,
      height: 8,
    });
  });
  await omitted.call('sign_add_field', {
    documentId: 42,
    field: { recipientId: 7, pageNumber: 3, pageX: 10, pageY: 60, width: 30, height: 8 },
    confirmed: true,
  });
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  const omittedBody = JSON.parse(omittedCalls[0]!.init.body as string);
  assert.equal(omittedBody.field.type, 'SIGNATURE');
  assert.deepEqual(omittedBody.field.fieldMeta, { type: 'signature' });
  let writes = 0;
  const rejecting = new SignClient(creds, undefined, async () => {
    writes++;
    return response(doc);
  });
  for (const type of ['INITIALS', 'signature', 'TITLE', 'EMAIL']) {
    await assert.rejects(
      rejecting.call('sign_add_field', {
        documentId: 42,
        field: { ...field, type },
        confirmed: true,
      }),
    );
  }
  assert.equal(writes, 0);
});

test('field readback maps Documenso page/position properties including zero coordinates', async () => {
  const c = new SignClient(creds, undefined, async () =>
    response({
      ...doc,
      fields: [
        {
          id: 9,
          recipientId: 7,
          type: 'SIGNATURE',
          page: 3,
          positionX: 0,
          positionY: 43.5,
          width: 47.4,
          height: 6,
          signingUrl: 'https://secret',
        },
      ],
    }),
  );
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const out: any = await c.call('sign_get_document', { documentId: 42 });
  assert.deepEqual(out.fields[0], {
    id: 9,
    recipientId: 7,
    type: 'SIGNATURE',
    pageNumber: 3,
    pageX: 0,
    pageY: 43.5,
    width: 47.4,
    height: 6,
  });
});
