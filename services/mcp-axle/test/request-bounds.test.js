// Request-body bounds on POST /mcp and /mentions/* : authorize first, then cap.

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { createEdgeServer } from '../src/server.js';

const PRINCIPAL = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  subject: 'sub-admin',
  email: 'admin@example.test',
};

const SMALL_CAP = 1024;

async function start(extra = {}) {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    env: { MCP_AXLE_MAX_BODY_BYTES: String(SMALL_CAP) },
    exchange: async (token) => {
      if (token !== 'caller-token') {
        throw Object.assign(new Error('invalid token'), { code: 'unauthenticated' });
      }
      return { principal: PRINCIPAL, controlToken: 'exchanged-token' };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ ok: true }),
    }),
    ...extra,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function postPartial(url, { headers = {}, prefix, restBytes, timeoutMs = 2000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const total = prefix.length + restBytes;
    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(total),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          clearTimeout(timer);
          const bytesWritten = req.socket ? req.socket.bytesWritten : 0;
          req.destroy();
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
            bytesWritten,
          });
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error('response arrived only after the full body'));
    }, timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.write(prefix);
  });
}

test('unauthenticated oversized POST /mcp is refused without reading the whole body', async () => {
  const { server, base } = await start();
  try {
    const prefix = Buffer.from('{"jsonrpc":"2.0"}');
    const restBytes = SMALL_CAP * 4;
    const result = await postPartial(`${base}/mcp`, { prefix, restBytes });
    assert.ok(result.status === 401 || result.status === 413, `status ${result.status}`);
    assert.ok(
      result.bytesWritten < prefix.length + restBytes,
      `wrote ${result.bytesWritten} of ${prefix.length + restBytes}`,
    );
  } finally {
    server.close();
  }
});

test('authenticated oversized POST /mcp returns 413 and the process stays up', async () => {
  const { server, base } = await start();
  try {
    const oversized = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: 'x'.repeat(SMALL_CAP + 1),
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).error, 'body too large');

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);

    const ok = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(ok.status, 200);
  } finally {
    server.close();
  }
});

test('POST /mentions/heartbeat refuses a body over the cap', async () => {
  const seen = [];
  const { server, base } = await start({
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), body: init.body });
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
    },
  });
  try {
    const oversized = await fetch(`${base}/mentions/heartbeat`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: 'x'.repeat(SMALL_CAP + 1),
    });
    assert.equal(oversized.status, 413);
    assert.equal((await oversized.json()).error, 'body too large');
    assert.equal(seen.length, 0);

    const ok = await fetch(`${base}/mentions/heartbeat`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ id: 'claim-1' }),
    });
    assert.equal(ok.status, 200);
    assert.equal(seen.length, 1);
  } finally {
    server.close();
  }
});

test('default body cap is 1 MiB when MCP_AXLE_MAX_BODY_BYTES is unset', async () => {
  const { server, base } = await start({ env: {} });
  try {
    const oversized = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer caller-token',
        'content-type': 'application/json',
      },
      body: 'x'.repeat(1024 * 1024 + 1),
    });
    assert.equal(oversized.status, 413);
  } finally {
    server.close();
  }
});
