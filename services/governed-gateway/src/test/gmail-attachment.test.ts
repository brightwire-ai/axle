import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, verify } from 'node:crypto';
import http from 'node:http';
import { test } from 'node:test';
import { sha256Hex } from '../auth.js';
import { createGateway } from '../server.js';
import { TenantSigner } from '../signing.js';
import type { AuditRecord, PolicyDocument } from '../types.js';

const bytes = Buffer.alloc(1024 * 1024 + 137);
for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const token = 'test-attachment-reference-token';
const listen = async (s: http.Server) => {
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  return (s.address() as any).port;
};

test('server-side Gmail transfer preserves >1 MiB, policy, tenant signatures and small results', async (t) => {
  const audits: AuditRecord[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const seen: { path: string; headers: http.IncomingHttpHeaders; args: any }[] = [];
  let sourceMode = 'sse';
  let sourceEntered: () => void = () => {};
  let releaseSource: () => void = () => {};
  let sourceHold = Promise.resolve();
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const upstream = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    seen.push({ path: req.url!, headers: req.headers, args: rpc.params.arguments });
    const source = req.url === '/gmail/mcp';
    if (sourceMode === 'hold' && source) {
      sourceEntered();
      await sourceHold;
    }
    if (sourceMode === 'http-error' && source) {
      res.writeHead(503);
      res.end('SECRET-source-error');
      return;
    }
    const attachment = {
      id: 'msg123',
      filename: 'large.bin',
      size: bytes.length,
      data: bytes.toString('base64'),
      mimeType: 'application/octet-stream',
    };
    if (sourceMode === 'bad-size') attachment.size++;
    const result = source
      ? {
          content: [
            {
              type: 'text',
              text: sourceMode === 'malformed' ? 'SECRET-bad-json' : JSON.stringify(attachment),
            },
          ],
          ...(sourceMode === 'tool-error' ? { isError: true } : {}),
        }
      : {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                id: 'drive123',
                bytes: Buffer.from(rpc.params.arguments.attachmentBase64, 'base64').length,
              }),
            },
          ],
        };
    const response = JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    res.writeHead(200, {
      'content-type': sourceMode === 'sse' && source ? 'text/event-stream' : 'application/json',
    });
    res.end(sourceMode === 'sse' && source ? `event: message\ndata: ${response}\n\n` : response);
  });
  const port = await listen(upstream);
  const policy: PolicyDocument = {
    servers: {
      gmail: { upstream: `http://127.0.0.1:${port}/gmail`, tools: { gmail_get_message: 'read' } },
      gdrive: {
        upstream: `http://127.0.0.1:${port}/drive`,
        tools: { gdrive_upload_file: 'write' },
      },
    },
    tenants: {
      alpha: {
        servers: ['gmail', 'gdrive'],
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
    tokens: () => ({ alpha: { sha256: sha256Hex(token) } }),
    signer: new TenantSigner(privateKey.export({ type: 'pkcs8', format: 'pem' }) as string),
    audit: { write: (a) => audits.push(a) },
  });
  const gateway = http.createServer((req, res) => void handler(req, res));
  const gatewayPort = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections();
    gateway.close();
    upstream.closeAllConnections();
    upstream.close();
  });
  const args = {
    folderId: 'folder123',
    name: 'large.bin',
    gmailAttachment: { mailbox: 'sales@example.com', id: 'msg123', index: 0 },
  };
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const rpc = (a: any) => ({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'gdrive_upload_file', arguments: a },
  });
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const call = async (body: any) => {
    seen.length = 0;
    audits.length = 0;
    const r = await fetch(`http://127.0.0.1:${gatewayPort}/mcp/gdrive`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-axle-persona': 'sales',
        'x-axle-tenant': 'evil',
      },
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  };
  for (const mode of ['sse', 'json']) {
    sourceMode = mode;
    const result = await call(rpc(args));
    assert.equal(result.status, 200);
    assert.ok(result.text.length < 300);
    assert.match(result.text, /drive123/);
    assert.equal(seen.length, 2);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(digest(Buffer.from(seen[1]!.args.attachmentBase64, 'base64')), digest(bytes));
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(seen[1]!.args.gmailAttachment, undefined);
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.equal(seen[1]!.args.folderId, 'folder123');
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    assert.deepEqual(seen[0]!.args, {
      mailbox: 'sales@example.com',
      id: 'msg123',
      attachment: { index: 0 },
    });
    for (const call of seen) {
      assert.equal(call.headers.authorization, undefined);
      assert.equal(call.headers['x-axle-tenant'], 'alpha');
      assert.equal(call.headers['x-axle-persona'], 'sales');
      const [v, ts, sig] = String(call.headers['x-axle-tenant-signature']).split('.');
      assert.equal(v, 'v2');
      assert.ok(
        verify(
          null,
          Buffer.from(`alpha\nsales\n${call.headers['x-axle-request-id']}\n${ts}`),
          publicKey,
          // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
          Buffer.from(sig!, 'base64url'),
        ),
      );
    }
    assert.deepEqual(audits.map((a) => a.tool).sort(), ['gdrive_upload_file', 'gmail_get_message']);
    assert.equal(JSON.stringify(audits).includes(bytes.toString('base64').slice(0, 100)), false);
  }
  for (const mode of ['http-error', 'tool-error', 'malformed', 'bad-size']) {
    sourceMode = mode;
    const result = await call(rpc(args));
    assert.match(result.text, /isError/);
    assert.equal(result.text.includes('SECRET'), false);
    assert.equal(seen.length, 1, 'source failures never reach Drive');
  }
  sourceMode = 'hold';
  const entered = new Promise<void>((r) => {
    sourceEntered = r;
  });
  sourceHold = new Promise<void>((r) => {
    releaseSource = r;
  });
  const pending = call(rpc(args));
  await entered;
  try {
    assert.match((await call(rpc(args))).text, /transfer busy/);
    assert.equal(seen.length, 0, 'concurrent transfer is refused before the source read');
  } finally {
    releaseSource();
  }
  assert.match((await pending).text, /drive123/);
  sourceMode = 'json';
  for (const denied of ['gmail', 'gdrive']) {
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    policy.tenants.alpha!.servers = denied === 'gmail' ? ['gdrive'] : ['gmail'];
    const result = await call(rpc(args));
    assert.equal(seen.length, 0, 'policy denial prevents any upstream access');
    assert.ok(result.status === 403 || result.text.includes('isError'));
  }
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.tenants.alpha!.servers = ['gmail', 'gdrive'];
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  policy.policySets.rw!.tools = { deny: ['gmail_get_message'] };
  assert.match((await call(rpc(args))).text, /isError/);
  assert.equal(seen.length, 0);
  // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
  delete policy.policySets.rw!.tools;
  for (const invalid of [
    { ...args, base64: 'YQ==' },
    { ...args, gmailAttachment: { ...args.gmailAttachment, filename: 'also.bin' } },
    { ...args, gmailAttachment: { ...args.gmailAttachment, index: -1 } },
    { ...args, gmailAttachment: { ...args.gmailAttachment, url: 'http://evil' } },
  ]) {
    assert.match((await call(rpc(invalid))).text, /isError/);
    assert.equal(seen.length, 0);
  }
  assert.match((await call([rpc(args)])).text, /isError/);
  assert.equal(seen.length, 0);
});
