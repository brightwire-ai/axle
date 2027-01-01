/**
 * End-to-end over HTTP on an ephemeral port: real multipart and urlencoded
 * bodies, stubbed gateway/metadata/storage fetch (no network), temp tenants dir.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { createApp } from '../app.js';
import { AttachmentStore } from '../attachments.js';
import type { Config } from '../config.js';
import { computeSignature } from '../signature.js';

const KEY = 'unit-test-signing-key';
const NOW = 1_700_000_000_000;
const RECIPIENT = 'agents@alpha.example.test';
const METADATA_URL = 'http://metadata.example.test/token';

interface GwCall {
  url: string;
  headers: Record<string, string>;
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  body: any;
}

let tenantsDir: string;
let server: Server;
let base: string;
let gwCalls: GwCall[];
let gwStatus: number | 'network';
let storageCalls: string[];
let clock: number;
let logs: Record<string, unknown>[];
let tokenCounter = 0;

function makeConfig(over: Partial<Config> = {}): Config {
  return {
    port: 0,
    mailDomainSuffix: 'example.test',
    localpart: 'agents',
    signingKey: KEY,
    tenantsDir,
    gatewayHookUrlTemplate: 'http://gateway.spoke-{slug}.example.test:3737/hooks/email',
    globalAllowedSenders: [],
    maxPerSenderHour: 3,
    maxPerTenantHour: 200,
    maxTextChars: 50,
    maxBodyBytes: 1024 * 1024,
    maxFileBytes: 1024 * 1024,
    maxFiles: 10,
    maxFields: 200,
    maxFieldBytes: 64 * 1024,
    timestampSkewSeconds: 300,
    attachmentBucketTemplate: '',
    attachmentPrefix: 'inbound-mail/',
    maxAttachmentBytes: 1024,
    gceMetadataUrl: METADATA_URL,
    gatewayTimeoutMs: 2000,
    ...over,
  };
}

const stubFetch = async (url: string, init?: RequestInit): Promise<Response> => {
  if (url === METADATA_URL)
    return new Response(JSON.stringify({ access_token: 'tok-metadata', expires_in: 3600 }), {
      status: 200,
    });
  if (url.startsWith('https://storage.googleapis.com/')) {
    storageCalls.push(url);
    return new Response('{}', { status: 200 });
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>))
    headers[k.toLowerCase()] = v;
  gwCalls.push({ url, headers, body: JSON.parse(String(init?.body)) });
  if (gwStatus === 'network') throw new Error('ECONNREFUSED');
  return new Response('{}', { status: gwStatus });
};

async function start(cfg: Config): Promise<void> {
  const app = createApp({
    config: cfg,
    fetch: stubFetch,
    nowMs: () => clock,
    log: (l) => logs.push(l),
    attachmentStore: new AttachmentStore({
      bucketTemplate: cfg.attachmentBucketTemplate,
      prefix: cfg.attachmentPrefix,
      maxBytes: cfg.maxAttachmentBytes,
      metadataUrl: cfg.gceMetadataUrl,
      fetch: stubFetch,
      nowMs: () => clock,
    }),
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop(): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sigFields(): Record<string, string> {
  const timestamp = String(Math.floor(clock / 1000));
  const token = `tok-${++tokenCounter}`;
  return { timestamp, token, signature: computeSignature(KEY, timestamp, token) };
}

function baseFields(
  over: Record<string, string> = {},
  headers: [string, string][] = [],
): Record<string, string> {
  const hdrs: [string, string][] = [
    ['Message-Id', '<m1@sender.example.test>'],
    ['From', 'Sender Person <sender@sender.example.test>'],
    ['To', `Agents <${RECIPIENT}>`],
    ['Cc', 'cc1@example.test, CC Two <cc2@example.test>'],
    ['Date', 'Tue, 14 Nov 2023 22:13:20 +0000'],
    ['In-Reply-To', '<m0@sender.example.test>'],
    ['References', '<m-1@sender.example.test> <m0@sender.example.test>'],
    ...headers,
  ];
  return {
    recipient: RECIPIENT,
    sender: 'sender@sender.example.test',
    from: 'Sender Person <sender@sender.example.test>',
    subject: 'Hello agents',
    'body-plain': 'Hi there\n\n> quoted',
    'stripped-text': 'Hi there',
    'message-headers': JSON.stringify(hdrs),
    'Message-Id': '<m1@sender.example.test>',
    'attachment-count': '0',
    ...sigFields(),
    ...over,
  };
}

function multipart(
  fields: Record<string, string>,
  files: { field: string; name: string; type: string; data: string | Uint8Array }[] = [],
): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const f of files)
    fd.append(f.field, new Blob([f.data as BlobPart], { type: f.type }), f.name);
  return fd;
}

async function post(
  slug: string,
  body: BodyInit,
  contentType?: string,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = {};
  if (contentType) headers['content-type'] = contentType;
  const res = await fetch(`${base}/inbound/${slug}`, { method: 'POST', body, headers });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

async function postRaw(
  slug: string,
  headers: Record<string, string>,
  body: Buffer,
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
): Promise<{ status: number; json: any }> {
  const url = new URL(`${base}/inbound/${slug}`);
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c as Buffer));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

function lastAudit(): Record<string, unknown> {
  const a = logs.filter((l) => l.type === 'mail.inbound').at(-1);
  assert.ok(a, 'audit line present');
  return a;
}

describe('mail-inbound app', () => {
  before(async () => {
    tenantsDir = mkdtempSync(join(tmpdir(), 'mail-inbound-tenants-'));
    writeFileSync(join(tenantsDir, 'alpha__GATEWAY_HOOKS_TOKEN'), 'alpha-hooks-token\n');
    writeFileSync(join(tenantsDir, 'beta__GATEWAY_HOOKS_TOKEN'), 'beta-hooks-token');
    writeFileSync(
      join(tenantsDir, 'beta__ALLOWED_SENDERS'),
      '@partner.example.test, vip@example.test',
    );
    writeFileSync(join(tenantsDir, 'empty__GATEWAY_HOOKS_TOKEN'), '\n');
    writeFileSync(join(tenantsDir, '..data'), 'ignored');
    clock = NOW;
    await start(makeConfig());
  });
  after(async () => {
    await stop();
    rmSync(tenantsDir, { recursive: true, force: true });
  });
  beforeEach(() => {
    gwCalls = [];
    storageCalls = [];
    logs = [];
    gwStatus = 200;
    clock += 2 * 60 * 60 * 1000; // step past the 1h rate window so tests do not share sender counts
  });

  it('GET /healthz reports liveness only', async () => {
    const res = await fetch(`${base}/healthz`);
    const j = await res.json();
    assert.equal(res.status, 200);
    assert.deepEqual(j, { ok: true });
    assert.equal('tenantsConfigured' in j, false);
    assert.equal(JSON.stringify(j).includes('hooks-token'), false);
  });

  it('happy path (multipart): 200, forwards the normalized JSON with the tenant bearer token', async () => {
    const r = await post(
      'alpha',
      multipart(baseFields({ 'message-url': 'https://storage.example.test/msg/1' })),
    );
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.ok, true);
    assert.match(r.json.id, /^[0-9a-f]{24}$/);

    assert.equal(gwCalls.length, 1);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const gw = gwCalls[0]!;
    assert.equal(gw.url, 'http://gateway.spoke-alpha.example.test:3737/hooks/email');
    assert.equal(gw.headers.authorization, 'Bearer alpha-hooks-token');
    assert.equal(gw.headers['content-type'], 'application/json');
    assert.equal(gw.headers['x-axle-tenant'], 'alpha');

    const p = gw.body;
    assert.equal(p.id, r.json.id);
    assert.equal(p.channel, 'email');
    assert.equal(p.tenant, 'alpha');
    assert.equal(p.receivedAt, new Date(clock).toISOString());
    assert.equal(p.recipient, RECIPIENT);
    assert.deepEqual(p.from, { address: 'sender@sender.example.test', name: 'Sender Person' });
    assert.equal(p.sender, 'sender@sender.example.test');
    assert.deepEqual(p.to, [RECIPIENT]);
    assert.deepEqual(p.cc, ['cc1@example.test', 'cc2@example.test']);
    assert.equal(p.subject, 'Hello agents');
    assert.equal(p.date, 'Tue, 14 Nov 2023 22:13:20 +0000');
    assert.equal(p.messageId, '<m1@sender.example.test>');
    assert.equal(p.inReplyTo, '<m0@sender.example.test>');
    assert.deepEqual(p.references, ['<m-1@sender.example.test>', '<m0@sender.example.test>']);
    assert.equal(p.text, 'Hi there');
    assert.equal(p.textTruncated, false);
    assert.deepEqual(p.attachments, []);
    assert.equal(p.storageUrl, 'https://storage.example.test/msg/1');

    const a = lastAudit();
    assert.equal(a.decision, 'accepted');
    assert.equal(a.tenant, 'alpha');
    assert.equal(a.fromDomain, 'sender.example.test');
    assert.equal(a.gatewayStatus, 200);
    assert.equal(a.attachments, 0);
    const line = JSON.stringify(a);
    assert.equal(line.includes('sender@'), false, 'no full addresses in audit');
    assert.equal(line.includes('Hello agents'), false, 'no subject in audit');
    assert.equal(line.includes('hooks-token'), false);
    assert.equal(line.includes(KEY), false);
  });

  it('happy path (urlencoded): body-plain fallback, text cap, null inReplyTo', async () => {
    const f = baseFields({ 'stripped-text': '', 'body-plain': 'x'.repeat(80) });
    delete f['message-headers'];
    const body = new URLSearchParams(f);
    const r = await post('alpha', body.toString(), 'application/x-www-form-urlencoded');
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = gwCalls[0]!.body;
    assert.equal(p.text, 'x'.repeat(50));
    assert.equal(p.textTruncated, true);
    assert.equal(p.inReplyTo, null);
    assert.equal(p.messageId, '<m1@sender.example.test>', 'Message-Id from the individual field');
    assert.equal(p.storageUrl, null);
  });

  it('attachments: denylisted are metadata-only, others are recorded with size', async () => {
    const r = await post(
      'alpha',
      multipart(baseFields({ 'attachment-count': '2' }), [
        { field: 'attachment-1', name: 'report.pdf', type: 'application/pdf', data: 'pdf-bytes' },
        { field: 'attachment-2', name: 'run.exe', type: 'application/octet-stream', data: 'mz' },
        { field: 'unrelated', name: 'x.txt', type: 'text/plain', data: 'ignored' },
      ]),
    );
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const atts = gwCalls[0]!.body.attachments;
    assert.deepEqual(atts, [
      { filename: 'report.pdf', contentType: 'application/pdf', size: 9 },
      {
        filename: 'run.exe',
        contentType: 'application/octet-stream',
        size: 2,
        skipped: 'denylisted-extension',
      },
    ]);
    assert.equal(storageCalls.length, 0, 'no bucket configured -> no upload');
    assert.equal(lastAudit().attachments, 2);
  });

  it('rejects non-form content types with 415', async () => {
    const r = await post('alpha', JSON.stringify({ a: 1 }), 'application/json');
    assert.equal(r.status, 415);
    assert.equal(gwCalls.length, 0);
  });

  it('rejects an oversized Content-Length with 413 before accepting the body', async () => {
    const r = await postRaw(
      'alpha',
      {
        'content-type': 'application/x-www-form-urlencoded',
        'content-length': String(2 * 1024 * 1024),
      },
      Buffer.from('timestamp=1'),
    );
    assert.equal(r.status, 413);
    assert.deepEqual(r.json, { error: 'too large' });
    assert.equal(gwCalls.length, 0);
  });

  it('rejects a chunked body that exceeds the overall size cap with 413', async () => {
    const payload = Buffer.alloc(1024 * 1024 + 64, 97);
    const r = await postRaw(
      'alpha',
      {
        'content-type': 'application/x-www-form-urlencoded',
        'transfer-encoding': 'chunked',
      },
      payload,
    );
    assert.equal(r.status, 413);
    assert.deepEqual(r.json, { error: 'too large' });
    assert.equal(gwCalls.length, 0);
  });

  it('rejects a streamed body that exceeds the overall size cap with 413', async () => {
    const fd = multipart(baseFields({ 'attachment-count': '2' }), [
      {
        field: 'attachment-1',
        name: 'a.bin',
        type: 'application/octet-stream',
        data: new Uint8Array(600 * 1024),
      },
      {
        field: 'attachment-2',
        name: 'b.bin',
        type: 'application/octet-stream',
        data: new Uint8Array(600 * 1024),
      },
    ]);
    const encoded = new Response(fd);
    const body = Buffer.from(await encoded.arrayBuffer());
    const r = await postRaw(
      'alpha',
      {
        'content-type': encoded.headers.get('content-type') ?? 'multipart/form-data',
        'content-length': String(body.length),
      },
      body,
    );
    assert.equal(r.status, 413);
    assert.deepEqual(r.json, { error: 'too large' });
    assert.equal(gwCalls.length, 0);
  });

  it('rejects an invalid signature without storing attachments', async () => {
    const r = await post(
      'alpha',
      multipart(baseFields({ signature: '00', 'attachment-count': '1' }), [
        {
          field: 'attachment-1',
          name: 'secret.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(64 * 1024),
        },
      ]),
    );
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'signature' });
    assert.equal(gwCalls.length, 0);
    assert.equal(storageCalls.length, 0);
  });

  it('returns 401 when a file part arrives before an invalid signature', async () => {
    const fields = baseFields({ signature: '00', 'attachment-count': '1' });
    const boundary = '----axlefilefirst';
    const chunks: Buffer[] = [
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="attachment-1"; filename="a.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`,
      ),
      Buffer.alloc(4096, 1),
      Buffer.from('\r\n'),
    ];
    for (const [k, v] of Object.entries(fields)) {
      chunks.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`),
      );
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`));
    const r = await postRaw(
      'alpha',
      { 'content-type': `multipart/form-data; boundary=${boundary}` },
      Buffer.concat(chunks),
    );
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'signature' });
    assert.equal(gwCalls.length, 0);
    assert.equal(storageCalls.length, 0);
  });

  it('404 for malformed slugs before any parsing', async () => {
    for (const s of ['Alpha', 'a', '..', 'x_y', 'a'.repeat(30)]) {
      const r = await post(s, multipart(baseFields()));
      assert.equal(r.status, 404, s);
    }
  });

  it('401 on bad/missing/stale/replayed signature with an unauthorized audit line', async () => {
    let r = await post('alpha', multipart(baseFields({ signature: '00' })));
    assert.equal(r.status, 401);
    assert.deepEqual(r.json, { error: 'signature' });
    assert.equal(lastAudit().decision, 'unauthorized');

    const noSig = baseFields();
    delete noSig.signature;
    r = await post('alpha', multipart(noSig));
    assert.equal(r.status, 401);

    const stale = baseFields();
    stale.timestamp = String(Math.floor(clock / 1000) - 600);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    stale.signature = computeSignature(KEY, stale.timestamp, stale.token!);
    r = await post('alpha', multipart(stale));
    assert.equal(r.status, 401);
    assert.equal(lastAudit().reason, 'skew');

    const once = baseFields();
    r = await post('alpha', multipart(once));
    assert.equal(r.status, 200);
    r = await post('alpha', multipart(once));
    assert.equal(r.status, 401);
    assert.equal(lastAudit().reason, 'replay');
    assert.equal(gwCalls.length, 1);
  });

  it('406 for a tenant without a token file (or an empty one)', async () => {
    for (const slug of ['gamma', 'empty']) {
      const r = await post(
        slug,
        multipart(baseFields({ recipient: `agents@${slug}.example.test` })),
      );
      assert.equal(r.status, 406, slug);
      assert.deepEqual(r.json, { error: 'tenant not enabled' });
      assert.equal(lastAudit().reason, 'tenant-not-enabled');
    }
    assert.equal(gwCalls.length, 0);
  });

  it('406 when the recipient does not match the slug', async () => {
    let r = await post('alpha', multipart(baseFields({ recipient: 'agents@beta.example.test' })));
    assert.equal(r.status, 406);
    assert.equal(r.json.reason, 'recipient-mismatch');
    r = await post('alpha', multipart(baseFields({ recipient: 'other@alpha.example.test' })));
    assert.equal(r.status, 406);
    r = await post('alpha', multipart(baseFields({ recipient: '<Agents@Alpha.Example.Test>' })));
    assert.equal(r.status, 200, 'angle brackets and case are normalized');
  });

  it('406 with a reason for each guard', async () => {
    const cases: [Record<string, string>, [string, string][], string][] = [
      [{}, [['X-Axle-Agent-Email', '1']], 'loop-stamp'],
      [{}, [['Auto-Submitted', 'auto-replied']], 'auto-submitted'],
      [{}, [['Precedence', 'bulk']], 'precedence'],
      [{}, [['List-Unsubscribe', '<mailto:x@example.test>']], 'list-mail'],
      [{ 'X-Mailgun-Sflag': 'Yes' }, [], 'spam-flag'],
      [{ from: RECIPIENT, sender: RECIPIENT }, [], 'self-addressed'],
      [
        { from: 'agents@beta.example.test', sender: 'agents@beta.example.test' },
        [],
        'agent-to-agent',
      ],
      [{ from: 'noreply@example.test', sender: 'noreply@example.test' }, [], 'system-sender'],
      [{ from: '', sender: '' }, [], 'empty-from'],
    ];
    for (const [over, hdrs, reason] of cases) {
      const r = await post('alpha', multipart(baseFields(over, hdrs)));
      assert.equal(r.status, 406, reason);
      assert.deepEqual(r.json, { rejected: true, reason }, reason);
      assert.equal(lastAudit().decision, 'rejected');
      assert.equal(lastAudit().reason, reason);
    }
    assert.equal(gwCalls.length, 0);
  });

  it('per-tenant allowlist: only listed senders reach the beta gateway', async () => {
    const to = 'agents@beta.example.test';
    let r = await post(
      'beta',
      multipart(
        baseFields({
          recipient: to,
          from: 'x@partner.example.test',
          sender: 'x@partner.example.test',
        }),
      ),
    );
    assert.equal(r.status, 200);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(gwCalls[0]!.headers.authorization, 'Bearer beta-hooks-token');
    r = await post(
      'beta',
      multipart(
        baseFields({ recipient: to, from: 'VIP@example.test', sender: 'vip@example.test' }),
      ),
    );
    assert.equal(r.status, 200);
    r = await post('beta', multipart(baseFields({ recipient: to })));
    assert.equal(r.status, 406);
    assert.equal(r.json.reason, 'sender-not-allowed');
    assert.equal(gwCalls.length, 2);
  });

  it('502 when the gateway fails or is unreachable (Mailgun retries)', async () => {
    gwStatus = 500;
    let r = await post('alpha', multipart(baseFields()));
    assert.equal(r.status, 502);
    assert.deepEqual(r.json, { error: 'gateway' });
    assert.equal(lastAudit().decision, 'error');
    assert.equal(lastAudit().gatewayStatus, 500);

    gwStatus = 'network';
    r = await post('alpha', multipart(baseFields()));
    assert.equal(r.status, 502);
    assert.equal(lastAudit().decision, 'error');
    assert.equal(lastAudit().gatewayStatus, 0);
  });

  it('per-sender hourly cap yields 406 rate-sender and resets after the window', async () => {
    const from = 'burst@example.test';
    const over = { from, sender: from };
    for (let i = 0; i < 3; i++) {
      const r = await post('alpha', multipart(baseFields(over)));
      assert.equal(r.status, 200, `message ${i}`);
    }
    let r = await post('alpha', multipart(baseFields(over)));
    assert.equal(r.status, 406);
    assert.deepEqual(r.json, { rejected: true, reason: 'rate-sender' });
    // a different sender is unaffected
    r = await post(
      'alpha',
      multipart(baseFields({ from: 'calm@example.test', sender: 'calm@example.test' })),
    );
    assert.equal(r.status, 200);
    clock += 61 * 60 * 1000;
    r = await post('alpha', multipart(baseFields(over)));
    assert.equal(r.status, 200, 'window slid');
  });

  it('tenant files are read at request time (adding/removing a tenant needs no restart)', async () => {
    const to = 'agents@delta.example.test';
    let r = await post('delta', multipart(baseFields({ recipient: to })));
    assert.equal(r.status, 406);
    writeFileSync(join(tenantsDir, 'delta__GATEWAY_HOOKS_TOKEN'), 'delta-token');
    r = await post('delta', multipart(baseFields({ recipient: to })));
    assert.equal(r.status, 200);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(gwCalls.at(-1)!.headers.authorization, 'Bearer delta-token');
    unlinkSync(join(tenantsDir, 'delta__GATEWAY_HOOKS_TOKEN'));
    r = await post('delta', multipart(baseFields({ recipient: to })));
    assert.equal(r.status, 406);
  });
});

describe('mail-inbound app with attachment uploads enabled', () => {
  before(async () => {
    tenantsDir = mkdtempSync(join(tmpdir(), 'mail-inbound-tenants-'));
    writeFileSync(join(tenantsDir, 'alpha__GATEWAY_HOOKS_TOKEN'), 'alpha-hooks-token');
    clock = NOW + 10 * 24 * 60 * 60 * 1000;
    gwCalls = [];
    storageCalls = [];
    logs = [];
    gwStatus = 200;
    await start(
      makeConfig({ attachmentBucketTemplate: 'example-project-{slug}-docs', maxPerSenderHour: 20 }),
    );
  });
  after(async () => {
    await stop();
    rmSync(tenantsDir, { recursive: true, force: true });
  });

  it('uploads allowed attachments to the tenant bucket and records gs:// uris', async () => {
    const r = await post(
      'alpha',
      multipart(baseFields({ 'attachment-count': '3' }), [
        {
          field: 'attachment-1',
          name: 'Q3 report.pdf',
          type: 'application/pdf',
          data: 'pdf-bytes',
        },
        { field: 'attachment-2', name: 'macro.js', type: 'text/javascript', data: 'alert(1)' },
        {
          field: 'attachment-3',
          name: 'huge.bin',
          type: 'application/octet-stream',
          data: new Uint8Array(4096),
        },
      ]),
    );
    assert.equal(r.status, 200, JSON.stringify(r.json));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const p = gwCalls[0]!.body;
    const hashPrefix = p.id as string;
    assert.equal(p.attachments.length, 3);
    const [pdf, js, huge] = p.attachments;
    assert.equal(pdf.filename, 'Q3 report.pdf');
    assert.equal(pdf.size, 9);
    assert.match(
      pdf.uri,
      new RegExp(
        `^gs://example-project-alpha-docs/inbound-mail/${hashPrefix}[0-9a-f]{40}/Q3_report\\.pdf$`,
      ),
    );
    assert.equal(pdf.uploadError, undefined);
    assert.deepEqual(js, {
      filename: 'macro.js',
      contentType: 'text/javascript',
      size: 8,
      skipped: 'denylisted-extension',
    });
    assert.equal(huge.skipped, 'too-large');
    assert.equal(huge.uri, undefined);
    assert.equal(storageCalls.length, 1, 'only the pdf was uploaded');
    assert.ok(
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      storageCalls[0]!.startsWith(
        'https://storage.googleapis.com/upload/storage/v1/b/example-project-alpha-docs/o?uploadType=media&name=',
      ),
    );
  });
});
