import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdgeServer } from '../src/server.js';

test('GET /platform-repos forwards the caller bearer to the control-api and does not exchange it', async () => {
  const seen = [];
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    scopesSupported: ['openid'],
    exchange: async () => {
      throw new Error('exchange must not run');
    },
    fetchImpl: async (url, init) => {
      seen.push({ url, authorization: init.headers.authorization, method: init.method });
      return {
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ repo: 'brightwire-ai/axle', count: 0, entries: [] }),
      };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(
      `http://127.0.0.1:${server.address().port}/platform-repos/tree?repo=brightwire-ai%2Faxle`,
      {
        headers: { authorization: 'Bearer header.payload.sig' },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'GET');
    assert.equal(
      seen[0].url,
      'http://control.internal/api/platform-repos/tree?repo=brightwire-ai%2Faxle',
    );
    assert.equal(seen[0].authorization, 'Bearer header.payload.sig');
    const missing = await fetch(`http://127.0.0.1:${server.address().port}/platform-repos/file`);
    assert.equal(missing.status, 401);
  } finally {
    server.close();
  }
});
