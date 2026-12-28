import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEdgeServer } from '../src/server.js';

function responderPrincipal() {
  return {
    subject: 'sa-responder-1',
    email: null,
    client: 'axle-responder-primary',
    kind: 'service-account',
    role: 'hub-admin',
    scopes: [],
    binding: 'hub',
  };
}

async function startEdge(fetchImpl, exchangeImpl = null) {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange:
      exchangeImpl ||
      (async (token) => {
        if (token !== 'caller-token') {
          const err = new Error('invalid token');
          err.code = 'unauthenticated';
          throw err;
        }
        return { principal: responderPrincipal(), controlToken: 'exchanged-control-token' };
      }),
    fetchImpl,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('mcp-axle /model-auth/* pass-through endpoints proxy all 6 responder routes and preserve 204', async () => {
  const seen = [];
  const { server, base } = await startEdge(async (url, init) => {
    seen.push({
      url,
      method: init.method,
      authorization: init.headers.authorization,
      body: init.body ? Buffer.from(init.body).toString('utf8') : null,
    });
    if (url.endsWith('/directives/pull') && seen.length === 1) {
      return { ok: true, status: 204, text: async () => '' };
    }
    if (url.endsWith('/directives/pull')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ directive: { id: 'dir-1', type: 'model-auth-login' } }),
      };
    }
    if (url.endsWith('/consume-code') && seen.length === 4) {
      return { ok: true, status: 204, text: async () => '' };
    }
    if (url.endsWith('/consume-code')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ code: 'AUTH-CODE-1234' }),
      };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  });

  try {
    // Missing token -> 401 with WWW-Authenticate challenge
    const unauth = await fetch(`${base}/model-auth/directives/pull`);
    assert.equal(unauth.status, 401);

    // 1. GET /model-auth/directives/pull -> 204 preserved
    const pullEmpty = await fetch(`${base}/model-auth/directives/pull`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(pullEmpty.status, 204);
    assert.equal(await pullEmpty.text(), '');

    // 1b. GET /model-auth/directives/pull -> 200 JSON
    const pullHit = await fetch(`${base}/model-auth/directives/pull`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(pullHit.status, 200);
    assert.equal((await pullHit.json()).directive.id, 'dir-1');

    // 2. POST /model-auth/directives/:id/progress
    const progressRes = await fetch(`${base}/model-auth/directives/dir-1/progress`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' },
      body: JSON.stringify({ progress: { stage: 'awaiting-code' } }),
    });
    assert.equal(progressRes.status, 200);

    // 3. POST /model-auth/directives/:id/consume-code -> 204 then 200
    const consumeEmpty = await fetch(`${base}/model-auth/directives/dir-1/consume-code`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(consumeEmpty.status, 204);
    const consumeOk = await fetch(`${base}/model-auth/directives/dir-1/consume-code`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(consumeOk.status, 200);
    assert.deepEqual(await consumeOk.json(), { code: 'AUTH-CODE-1234' });

    // 4. POST /model-auth/directives/:id/complete
    const completeRes = await fetch(`${base}/model-auth/directives/dir-1/complete`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'done', result: { status: 'ok' } }),
    });
    assert.equal(completeRes.status, 200);

    // 5. PUT /model-auth/status
    const statusRes = await fetch(`${base}/model-auth/status`, {
      method: 'PUT',
      headers: { authorization: 'Bearer caller-token', 'content-type': 'application/json' },
      body: JSON.stringify({ reportedAt: '2026-12-08T16:00:00Z', agents: [] }),
    });
    assert.equal(statusRes.status, 200);

    // 6. GET /model-auth/config
    const configRes = await fetch(`${base}/model-auth/config`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(configRes.status, 200);

    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      [
        'GET http://control.internal/api/tenants/hub-assistant/directives/pull',
        'GET http://control.internal/api/tenants/hub-assistant/directives/pull',
        'POST http://control.internal/api/tenants/hub-assistant/directives/dir-1/progress',
        'POST http://control.internal/api/tenants/hub-assistant/directives/dir-1/consume-code',
        'POST http://control.internal/api/tenants/hub-assistant/directives/dir-1/consume-code',
        'POST http://control.internal/api/tenants/hub-assistant/directives/dir-1/complete',
        'PUT http://control.internal/api/tenants/hub-assistant/model-auth/status',
        'GET http://control.internal/api/tenants/hub-assistant/model-auth/config',
      ],
    );
    for (const call of seen) {
      assert.equal(call.authorization, 'Bearer exchanged-control-token');
    }
  } finally {
    server.close();
  }
});

test('mcp-axle /model-auth/* rejects wrong methods, unknown paths, path traversal, and forwards 403', async () => {
  const { server, base } = await startEdge(async () => ({
    ok: false,
    status: 403,
    text: async () => JSON.stringify({ error: 'forbidden' }),
  }));
  try {
    const wrongMethod = await fetch(`${base}/model-auth/directives/pull`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(wrongMethod.status, 405);

    const traversal = await fetch(`${base}/model-auth/directives/..%2Fetc/progress`, {
      method: 'POST',
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(traversal.status, 404);

    const unknown = await fetch(`${base}/model-auth/unknown`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(unknown.status, 404);

    const denied = await fetch(`${base}/model-auth/config`, {
      headers: { authorization: 'Bearer caller-token' },
    });
    assert.equal(denied.status, 403);
  } finally {
    server.close();
  }
});
