import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import sharp from 'sharp';
import { boundedJson, type Config, generate } from '../generate.js';
import { createApp } from '../server.js';

const cfg: Config = {
  proxyUrl: 'http://proxy:4000',
  key: 'test-secret',
  handoffs: { brightwire: 'http://handoff' },
};
const identity = { slug: 'brightwire', persona: 'diana-designer' };
test('mock proxy uses only image alias and hands PNG/JPEG bytes to the spoke, never to caller', async () => {
  const fixture = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'red' } })
    .png()
    .toBuffer();
  for (const format of ['png', 'jpeg'] as const) {
    let count = 0;
    const mock = (async (url, init) => {
      count++;
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      const body = JSON.parse(init!.body as string);
      if (count === 1) {
        assert.equal(url, 'http://proxy:4000/v1/images/generations');
        // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
        // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
        assert.equal((init!.headers as any).authorization, 'Bearer test-secret');
        assert.deepEqual(body, {
          model: 'image',
          prompt: 'Test still',
          n: 1,
          size: '1536x864',
          output_format: format,
          user: 'agent:diana-designer',
          metadata: { tags: ['tenant:brightwire', 'agent:diana-designer'] },
          litellm_metadata: {
            tags: ['tenant:brightwire', 'agent:diana-designer'],
            end_user: 'agent:diana-designer',
          },
        });
        return Response.json({ data: [{ b64_json: fixture.toString('base64') }] });
      }
      assert.equal(url, 'http://handoff/image-artifact');
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal((init!.headers as any)['x-axle-tenant'], 'brightwire');
      // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
      // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
      assert.equal((init!.headers as any).authorization, undefined);
      const bytes = Buffer.from(body.data, 'base64');
      const meta = await sharp(bytes).metadata();
      assert.equal(meta.format, format);
      assert.equal(meta.width, 1536);
      assert.equal(meta.height, 864);
      return Response.json({
        path: `site/media/${body.filename}`,
        workspace: '/workspace/diana',
        size: bytes.length,
        sha256: body.sha256,
      });
    }) as typeof fetch;
    const result = await generate(
      { prompt: 'Test still', format, aspect: '16:9' },
      identity,
      { 'x-axle-tenant': 'brightwire' },
      cfg,
      mock,
    );
    assert.equal(count, 2);
    assert.equal(result.width / result.height, 16 / 9);
    assert.doesNotMatch(JSON.stringify(result), /base64|b64_json|test-secret|data:/);
  }
});
test('missing tenant/persona, conflicting geometry, url payloads, upstream errors and oversized responses fail closed', async () => {
  let calls = 0;
  const mock = (async () => {
    calls++;
    return Response.json({ data: [{ url: 'http://evil' }] });
  }) as typeof fetch;
  await assert.rejects(
    generate({ prompt: 'x' }, { ...identity, slug: 'other' }, {}, cfg, mock),
    /not configured/,
  );
  await assert.rejects(
    generate({ prompt: 'x' }, { ...identity, persona: null }, {}, cfg, mock),
    /not configured/,
  );
  await assert.rejects(
    generate({ prompt: 'x', aspect: '16:9', size: '1024x1024' }, identity, {}, cfg, mock),
    /disagree/,
  );
  assert.equal(calls, 0);
  await assert.rejects(generate({ prompt: 'x' }, identity, {}, cfg, mock), /valid bounded image/);
  assert.equal(calls, 1);
  await assert.rejects(boundedJson(new Response('SECRET IMAGE BODY', { status: 500 })), /HTTP 500/);
  await assert.rejects(boundedJson(new Response('12345'), 4), /too large/);
});
test('MCP verifies signatures, lists the tool and sanitizes arbitrary provider errors', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  assert.throws(() => createApp({}), /required/);
  const { app } = createApp(
    {
      AXLE_TENANT_PUBLIC_KEY: pem,
      LLM_PROXY_KEY: 'key',
      IMAGE_GEN_HANDOFFS: JSON.stringify({
        brightwire: 'http://gateway.spoke-example.svc.cluster.local:9090',
      }),
    },
    (async () => {
      throw new Error('SECRET BYTES');
    }) as typeof fetch,
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const port = (server.address() as any).port;
  const ts = String(Date.now());
  const rid = 'req-test';
  const sig = sign(
    null,
    Buffer.from(`brightwire\ndiana-designer\n${rid}\n${ts}`),
    privateKey,
  ).toString('base64url');
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': 'brightwire',
    'x-axle-persona': 'diana-designer',
    'x-axle-request-id': rid,
    'x-axle-tenant-signature': `v2.${ts}.${sig}`,
  };
  try {
    // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
    const post = (method: string, params: any, h = headers) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    assert.equal(
      (await post('tools/list', {}, { ...headers, 'x-axle-persona': 'other' })).status,
      401,
    );
    assert.match(await (await post('tools/list', {})).text(), /image_generate/);
    const result = await (
      await post('tools/call', { name: 'image_generate', arguments: { prompt: 'x' } })
    ).text();
    assert.match(result, /isError/);
    assert.doesNotMatch(result, /SECRET/);
  } finally {
    server.close();
  }
});
