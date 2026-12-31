// HTTP path, method, body, and upstream-failure coverage for the mcp-axle edge.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdgeServer, toolContent } from '../src/server.js';

const PRINCIPAL = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin',
  email: 'admin@example.test',
};

async function start(extra = {}) {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async (token) => {
      if (token !== 'caller-token') {
        throw Object.assign(new Error('invalid token'), { code: 'unauthenticated' });
      }
      return { principal: PRINCIPAL, controlToken: 'exchanged-token' };
    },
    fetchImpl: async () => {
      throw new Error('control API must not be called');
    },
    ...extra,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('toolContent keeps image arrays, defaults mime types, and drops images without base64', () => {
  const content = toolContent({
    images: [
      { base64: 'aaa', mimeType: 'image/jpeg' },
      { base64: 'bbb' },
      { mimeType: 'image/png' },
      null,
    ],
    slug: 'example',
  });
  assert.deepEqual(content, [
    { type: 'image', data: 'aaa', mimeType: 'image/jpeg' },
    { type: 'image', data: 'bbb', mimeType: 'image/png' },
    { type: 'text', text: '{"slug":"example"}' },
  ]);
});

test('health, parse errors, method refusals, and unknown paths stay local', async () => {
  const { server, base } = await start();
  try {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');
    const root = await fetch(`${base}/`);
    assert.equal(root.status, 200);

    const parse = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' },
      body: '{',
    });
    assert.equal(parse.status, 400);
    assert.equal((await parse.json()).error.code, -32700);

    const missing = await fetch(`${base}/no-such-path`);
    assert.equal(missing.status, 404);

    const platformPut = await fetch(`${base}/platform-repos/tree`, { method: 'PUT' });
    assert.equal(platformPut.status, 405);
    assert.equal(platformPut.headers.get('allow'), 'GET, POST');

    const workGet = await fetch(`${base}/work/row-1/session`);
    assert.equal(workGet.status, 405);
    const workBad = await fetch(`${base}/work/%E0%A4%A/session`, { method: 'POST' });
    assert.equal(workBad.status, 404);
  } finally {
    server.close();
  }
});

test('mention renew validates JSON, fields, and required ids before proxying', async () => {
  const seen = [];
  const { server, base } = await start({
    fetchImpl: async (url, init) => {
      seen.push({ url, body: init.body ? Buffer.from(init.body).toString('utf8') : null });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    },
  });
  try {
    const headers = {
      authorization: 'Bearer caller-token',
      'content-type': 'application/json',
    };
    const badJson = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: '{',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'invalid JSON body');

    const arrayBody = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: '[]',
    });
    assert.equal(arrayBody.status, 400);
    assert.equal((await arrayBody.json()).error, 'request body must be an object');

    const extra = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ postId: 'post-1', extra: true }),
    });
    assert.equal(extra.status, 400);
    assert.match((await extra.json()).error, /unexpected field extra/);

    const badType = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ postId: 12 }),
    });
    assert.equal(badType.status, 400);
    assert.equal((await badType.json()).error, 'invalid renew field');

    const missing = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ responder: 'hub' }),
    });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error, 'postId is required');

    const ok = await fetch(`${base}/mentions/renew`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'claim-1', postId: 'post-1', responder: 'hub' }),
    });
    assert.equal(ok.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://control.internal/api/hub/mentions');
  } finally {
    server.close();
  }
});

test('model-auth and mention proxies map authorize and upstream failures', async () => {
  const { server, base } = await start({
    exchange: async () => {
      throw Object.assign(new Error('exchange unavailable'), { code: 'forbidden' });
    },
  });
  try {
    const modelAuth = await fetch(`${base}/model-auth/config`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(modelAuth.status, 502);
    assert.equal((await modelAuth.json()).error, 'exchange unavailable');

    const mention = await fetch(`${base}/mentions/wait`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(mention.status, 502);
  } finally {
    server.close();
  }

  const oversized = await start({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });
  try {
    const big = 'x'.repeat(64 * 1024 + 1);
    const res = await fetch(`${oversized.base}/model-auth/status`, {
      method: 'PUT',
      headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' },
      body: big,
    });
    assert.equal(res.status, 413);
  } finally {
    oversized.server.close();
  }

  const upstream = await start({
    fetchImpl: async () => {
      throw new Error('Bearer leaked-token boom');
    },
  });
  try {
    const res = await fetch(`${upstream.base}/model-auth/config`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.includes('leaked-token'), false);
    assert.match(body.error, /Bearer \[redacted\]/);

    const mention = await fetch(`${upstream.base}/mentions/heartbeat`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
      body: '{}',
    });
    assert.equal(mention.status, 502);
  } finally {
    upstream.server.close();
  }
});

test('platform-repos redacts upstream bearer tokens and rejects oversized bodies', async () => {
  const { server, base } = await start({
    fetchImpl: async () => {
      throw new Error('Bearer leaked-token unavailable');
    },
  });
  try {
    const res = await fetch(`${base}/platform-repos/tree`, {
      headers: { authorization: 'Bearer header.payload.signature' },
    });
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.includes('leaked-token'), false);
  } finally {
    server.close();
  }

  const sized = await start({
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '{}' }),
  });
  try {
    const res = await fetch(`${sized.base}/platform-repos/tree`, {
      method: 'POST',
      headers: { authorization: 'Bearer header.payload.signature' },
      body: 'x'.repeat(256 * 1024 + 1),
    });
    assert.equal(res.status, 413);
  } finally {
    sized.server.close();
  }
});
