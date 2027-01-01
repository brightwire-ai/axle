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

const LIMIT_MSG = /daily image limit reached for this tenant/;

async function pngFixture() {
  return sharp({ create: { width: 64, height: 64, channels: 3, background: 'blue' } })
    .png()
    .toBuffer();
}

function signedHeaders(
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  slug: string,
  persona: string,
  rid: string,
) {
  const ts = String(Date.now());
  const sig = sign(null, Buffer.from(`${slug}\n${persona}\n${rid}\n${ts}`), privateKey).toString(
    'base64url',
  );
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'x-axle-tenant': slug,
    'x-axle-persona': persona,
    'x-axle-request-id': rid,
    'x-axle-tenant-signature': `v2.${ts}.${sig}`,
  };
}

async function withImageApp(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch,
  now: () => number,
  run: (port: number) => Promise<void>,
) {
  const { app } = createApp(env, fetchImpl, now);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  // biome-ignore lint/suspicious/noExplicitAny: existing any; retyping is out of scope
  const port = (server.address() as any).port;
  try {
    await run(port);
  } finally {
    server.close();
  }
}

function mockProxy(fixture: Buffer, counts: { proxy: number }) {
  return (async (url, init) => {
    if (String(url).includes('/v1/images/generations')) {
      counts.proxy++;
      return Response.json({ data: [{ b64_json: fixture.toString('base64') }] });
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const body = JSON.parse(init!.body as string);
    const bytes = Buffer.from(body.data, 'base64');
    return Response.json({
      path: `site/media/${body.filename}`,
      workspace: '/workspace/example',
      size: bytes.length,
      sha256: body.sha256,
    });
  }) as typeof fetch;
}

async function callGenerate(
  port: number,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  rid: string,
) {
  const headers = signedHeaders(privateKey, 'example', 'diana-designer', rid);
  return (
    await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'image_generate', arguments: { prompt: 'still' } },
      }),
    })
  ).text();
}

function baseEnv(pem: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    AXLE_TENANT_PUBLIC_KEY: pem,
    LLM_PROXY_KEY: 'key',
    IMAGE_GEN_HANDOFFS: JSON.stringify({
      example: 'http://gateway.spoke-example.svc.cluster.local:9090',
    }),
    ...extra,
  };
}

test('daily cap refuses further generations with zero proxy calls', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  const counts = { proxy: 0 };
  await withImageApp(
    baseEnv(pem, { IMAGE_GEN_MAX_PER_TENANT_PER_DAY: '1' }),
    mockProxy(fixture, counts),
    () => Date.parse('2027-01-01T12:00:00Z'),
    async (port) => {
      const first = await callGenerate(port, privateKey, 'req-cap-1');
      assert.doesNotMatch(first, /isError/);
      assert.equal(counts.proxy, 1);
      const second = await callGenerate(port, privateKey, 'req-cap-2');
      assert.match(second, /isError/);
      assert.match(second, LIMIT_MSG);
      assert.equal(counts.proxy, 1);
    },
  );
});

test('daily cap of zero refuses every generation with zero proxy calls', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  const counts = { proxy: 0 };
  await withImageApp(
    baseEnv(pem, { IMAGE_GEN_MAX_PER_TENANT_PER_DAY: '0' }),
    mockProxy(fixture, counts),
    () => Date.parse('2027-01-01T12:00:00Z'),
    async (port) => {
      const result = await callGenerate(port, privateKey, 'req-zero');
      assert.match(result, /isError/);
      assert.match(result, LIMIT_MSG);
      assert.equal(counts.proxy, 0);
    },
  );
});

test('daily cap resets on a new UTC day', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  const counts = { proxy: 0 };
  let nowMs = Date.parse('2027-01-01T23:59:00Z');
  await withImageApp(
    baseEnv(pem, { IMAGE_GEN_MAX_PER_TENANT_PER_DAY: '1' }),
    mockProxy(fixture, counts),
    () => nowMs,
    async (port) => {
      assert.doesNotMatch(await callGenerate(port, privateKey, 'req-day-1'), /isError/);
      assert.equal(counts.proxy, 1);
      assert.match(await callGenerate(port, privateKey, 'req-day-2'), LIMIT_MSG);
      assert.equal(counts.proxy, 1);
      nowMs = Date.parse('2027-01-02T00:00:00Z');
      assert.doesNotMatch(await callGenerate(port, privateKey, 'req-day-3'), /isError/);
      assert.equal(counts.proxy, 2);
    },
  );
});

test('default daily cap of 50 applies when env is unset', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  const counts = { proxy: 0 };
  await withImageApp(
    baseEnv(pem),
    mockProxy(fixture, counts),
    () => Date.parse('2027-01-01T12:00:00Z'),
    async (port) => {
      for (let i = 0; i < 50; i++) {
        const result = await callGenerate(port, privateKey, `req-default-${i}`);
        assert.doesNotMatch(result, /isError/, result);
      }
      assert.equal(counts.proxy, 50);
      const refused = await callGenerate(port, privateKey, 'req-default-50');
      assert.match(refused, /isError/);
      assert.match(refused, LIMIT_MSG);
      assert.equal(counts.proxy, 50);
    },
  );
});

test('failed generation does not consume the daily cap', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  const counts = { proxy: 0 };
  let failNext = true;
  const fetchImpl = (async (url, init) => {
    if (String(url).includes('/v1/images/generations')) {
      counts.proxy++;
      if (failNext) {
        failNext = false;
        throw new Error('proxy down');
      }
      return Response.json({ data: [{ b64_json: fixture.toString('base64') }] });
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const body = JSON.parse(init!.body as string);
    const bytes = Buffer.from(body.data, 'base64');
    return Response.json({
      path: `site/media/${body.filename}`,
      workspace: '/workspace/example',
      size: bytes.length,
      sha256: body.sha256,
    });
  }) as typeof fetch;
  await withImageApp(
    baseEnv(pem, { IMAGE_GEN_MAX_PER_TENANT_PER_DAY: '1' }),
    fetchImpl,
    () => Date.parse('2027-01-01T12:00:00Z'),
    async (port) => {
      assert.match(await callGenerate(port, privateKey, 'req-fail-1'), /isError/);
      assert.equal(counts.proxy, 1);
      assert.doesNotMatch(await callGenerate(port, privateKey, 'req-fail-2'), /isError/);
      assert.equal(counts.proxy, 2);
    },
  );
});

test('one in-flight generation per tenant is still refused', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const fixture = await pngFixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const began = new Promise<void>((resolve) => {
    started = resolve;
  });
  const counts = { proxy: 0 };
  const fetchImpl = (async (url, init) => {
    if (String(url).includes('/v1/images/generations')) {
      counts.proxy++;
      started();
      await held;
      return Response.json({ data: [{ b64_json: fixture.toString('base64') }] });
    }
    // biome-ignore lint/style/noNonNullAssertion: existing assertion; removal can change control flow
    const body = JSON.parse(init!.body as string);
    const bytes = Buffer.from(body.data, 'base64');
    return Response.json({
      path: `site/media/${body.filename}`,
      workspace: '/workspace/example',
      size: bytes.length,
      sha256: body.sha256,
    });
  }) as typeof fetch;
  await withImageApp(
    baseEnv(pem, { IMAGE_GEN_MAX_PER_TENANT_PER_DAY: '50' }),
    fetchImpl,
    () => Date.parse('2027-01-01T12:00:00Z'),
    async (port) => {
      const first = callGenerate(port, privateKey, 'req-busy-1');
      await began;
      const second = await callGenerate(port, privateKey, 'req-busy-2');
      assert.match(second, /already running for this tenant/);
      assert.equal(counts.proxy, 1);
      release();
      assert.doesNotMatch(await first, /isError/);
    },
  );
});
