import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { intakeHandler } from '../src/intake-http.mjs';
import { parseBindings } from '../src/runtime-config.mjs';

const binding = {
  slug: 'pilot',
  tenantId: 'directory',
  mailboxId: 'mailbox',
  receiverServiceAccount: 'system:serviceaccount:platform:worker',
};
const id = 'a'.repeat(64);
const row = { tenant: 'pilot', tenantId: 'directory', mailboxId: 'mailbox', inboundId: id };
// biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
const route = '/internal/outlook/pilot/inbound/' + id;

test('intake admits only a bound, in-audience worker for this mailbox and exposes no send or review route', async (t) => {
  let current,
    authorization,
    calls = 0;
  const ok = {
    authenticated: true,
    audiences: ['axle-mail-service'],
    user: {
      username: binding.receiverServiceAccount,
      uid: 'uid',
      extra: { 'authentication.kubernetes.io/pod-uid': ['pod-uid'] },
    },
  };
  const server = createServer(
    intakeHandler({
      bindings: parseBindings([binding]),
      ready: async () => {},
      receiver: {
        read: async () => {
          calls++;
          return current;
        },
        accept: async (_, value) => {
          calls++;
          // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
          return (current = value);
        },
      },
      reviewToken: async (token) => (token === 'opaque-fixture' ? authorization : null),
    }),
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  // biome-ignore lint/style/useTemplate: concatenation keeps the existing conversion order
  const base = 'http://127.0.0.1:' + server.address().port;
  const request = (path = route, method = 'GET', body, auth = true) =>
    fetch(base + path, {
      method,
      headers: {
        ...(auth ? { Authorization: 'Bearer opaque-fixture' } : {}),
        'Content-Type': 'application/json',
      },
      body: body && JSON.stringify(body),
    });
  assert.equal((await request(route, 'GET', undefined, false)).status, 401);
  for (const status of [
    { ...ok, authenticated: false },
    { ...ok, audiences: ['kubernetes'] },
    { ...ok, user: { ...ok.user, username: 'system:serviceaccount:platform:another' } },
    { ...ok, user: { ...ok.user, extra: {} } },
  ]) {
    authorization = status;
    assert.equal((await request()).status, 403);
  }
  assert.equal(calls, 0);
  authorization = ok;
  assert.equal((await request()).status, 404);
  assert.equal((await request(route, 'PUT', { ...row, tenant: 'other' })).status, 400);
  assert.equal((await request(route, 'PUT', { ...row, mailboxId: 'other' })).status, 400);
  const response = await request(route, 'PUT', row);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), row);
  assert.deepEqual(await (await request()).json(), row);
  assert.equal((await request('/internal/outlook/pilot/review', 'POST', {})).status, 404);
  assert.equal((await request('/reply', 'POST', {})).status, 404);
  assert.equal((await request(route.replace('pilot', 'unconfigured'))).status, 403);
  assert.equal((await request(route, 'PUT', { ...row, message: 'x'.repeat(140000) })).status, 413);
});
