import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdgeServer } from '../src/server.js';

function syntheticBearer(tag = 'sig') {
  return `Bearer ${['hdr', 'pay', `token_${tag}_1234567890`].join('.')}`;
}

test('POST /releases/intake forwards caller bearer unchanged to control-api without token exchange', async () => {
  const seen = [];
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    scopesSupported: ['openid'],
    exchange: async () => {
      throw new Error('exchange must not run for /releases/intake');
    },
    fetchImpl: async (url, init) => {
      seen.push({
        url,
        method: init.method,
        authorization: init.headers.authorization,
        userAgent: init.headers['user-agent'],
        contentType: init.headers['content-type'],
        releaseDigest: init.headers['x-axle-release-digest'],
        body: Buffer.isBuffer(init.body) ? init.body.toString('utf8') : String(init.body || ''),
      });
      return {
        status: 201,
        ok: true,
        text: async () =>
          JSON.stringify({
            version: '0.0.0-dev.20261211153613',
            provenance: 'workflow-main',
            buildId: '12345',
            recorded: 2,
            present: 0,
          }),
      };
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const payload = JSON.stringify({ version: '0.0.0-dev.20261211153613', images: [] });
    const bearer = syntheticBearer('oidc');
    const digest = `sha256:${'a'.repeat(64)}`;
    const res = await fetch(`${base}/releases/intake`, {
      method: 'POST',
      headers: {
        authorization: bearer,
        'content-type': 'application/json',
        'x-axle-release-digest': digest,
      },
      body: payload,
    });
    assert.equal(res.status, 201);
    const out = await res.json();
    assert.equal(out.version, '0.0.0-dev.20261211153613');
    assert.equal(out.recorded, 2);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].method, 'POST');
    assert.equal(seen[0].url, 'http://control.internal/api/releases/intake');
    assert.equal(seen[0].authorization, bearer);
    assert.equal(seen[0].userAgent, 'axle-mcp-releases-intake');
    assert.equal(seen[0].contentType, 'application/json');
    assert.equal(seen[0].releaseDigest, digest);
    assert.equal(seen[0].body, payload);
  } finally {
    server.close();
  }
});

test('POST /releases/intake enforces POST-only (405), auth (401), body size limit (413), and redacts upstream errors', async () => {
  const bearer = syntheticBearer('secret');
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    scopesSupported: ['openid'],
    exchange: async () => {
      throw new Error('exchange must not run');
    },
    fetchImpl: async () => {
      throw new Error(`connect refused with ${bearer}`);
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const getRes = await fetch(`${base}/releases/intake`, {
      method: 'GET',
      headers: { authorization: bearer },
    });
    assert.equal(getRes.status, 405);
    assert.equal(getRes.headers.get('allow'), 'POST');

    const unauth = await fetch(`${base}/releases/intake`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(unauth.status, 401);

    const tooBig = await fetch(`${base}/releases/intake`, {
      method: 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json' },
      body: 'x'.repeat(256 * 1024 + 1),
    });
    assert.equal(tooBig.status, 413);

    const errRes = await fetch(`${base}/releases/intake`, {
      method: 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(errRes.status, 502);
    const errBody = await errRes.json();
    assert.match(errBody.error, /Bearer \[redacted\]/);
    assert.doesNotMatch(errBody.error, /token_secret/);
  } finally {
    server.close();
  }
});
