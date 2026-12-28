// GitHub webhook admin tools: hub-admin session only. Read does not repair. Repair is explicit.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedToolNames, authorize, callTool, toolCatalog } from '../src/edge.js';

const hubAdmin = {
  subject: 'sub-1',
  email: 'admin@example.test',
  role: 'hub-admin',
  client: 'cursor',
  kind: 'human',
  binding: 'hub',
};
const spoke = {
  kind: 'tenant',
  role: 'spoke-admin',
  binding: 'tenant:example',
  slug: 'example',
  subject: 'spoke-1',
};

function authFor(principal) {
  return authorize('mcp-token', {
    exchange: async () => ({ principal, controlToken: 'api-token' }),
  });
}

test('github webhook tools are listed for a hub admin and refused for a spoke', async () => {
  const names = toolCatalog(process.env, hubAdmin).map((tool) => tool.name);
  assert.ok(names.includes('github_webhook_status'));
  assert.ok(names.includes('github_webhook_hook'));
  assert.ok(allowedToolNames(process.env, hubAdmin).includes('github_webhook_hook'));
  assert.equal(
    toolCatalog(process.env, spoke).some((tool) => tool.name.startsWith('github_webhook')),
    false,
  );
  const hook = toolCatalog(process.env, hubAdmin).find(
    (tool) => tool.name === 'github_webhook_hook',
  );
  assert.match(hook.description, /does not run by itself/i);
  await assert.rejects(
    () =>
      callTool(
        'github_webhook_hook',
        { action: 'repair' },
        { principal: spoke, controlToken: 'x' },
        {
          controlApiBase: 'http://control.internal',
          fetchImpl: async () => {
            throw new Error('must not be called');
          },
        },
      ),
    (err) => err.code === 'forbidden',
  );
});

test('read does not post, and repair posts repair true', async () => {
  const auth = await authFor(hubAdmin);
  const seen = [];
  const deps = {
    controlApiBase: 'http://control.internal',
    fetchImpl: async (url, init = {}) => {
      seen.push({ url, method: init.method || 'GET', body: init.body || null });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ enabled: true, repaired: init.method === 'POST' }),
      };
    },
  };
  const status = await callTool('github_webhook_status', { ping: true }, auth, deps);
  assert.equal(status.enabled, true);
  const read = await callTool('github_webhook_hook', { action: 'read' }, auth, deps);
  assert.equal(read.repaired, false);
  const repaired = await callTool(
    'github_webhook_hook',
    { action: 'repair', redeliverPing: false },
    auth,
    deps,
  );
  assert.equal(repaired.repaired, true);
  assert.deepEqual(
    seen.map((call) => ({ url: call.url, method: call.method })),
    [
      { url: 'http://control.internal/api/github/webhooks/status?ping=true', method: 'GET' },
      { url: 'http://control.internal/api/github/hook/config', method: 'GET' },
      { url: 'http://control.internal/api/github/hook/config', method: 'POST' },
    ],
  );
  assert.deepEqual(JSON.parse(seen[2].body), { repair: true, redeliverPing: false });
});
