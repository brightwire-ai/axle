import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createEdgeServer,
  DEFAULT_SCOPES_SUPPORTED,
  parseScopesSupported,
  protectedResourceMetadata,
} from '../src/server.js';

const FIVE = ['openid', 'profile', 'email', 'offline_access', 'axle-mcp'];

test('default scopes are the five a self-registered MCP client may ask for', () => {
  assert.deepEqual([...DEFAULT_SCOPES_SUPPORTED], FIVE);
  // The hub realm's anonymous registration refuses these. Asking for them is what broke Claude.
  for (const refused of [
    'roles',
    'service_account',
    'address',
    'phone',
    'microprofile-jwt',
    'web-origins',
    'acr',
    'organization',
  ]) {
    assert.equal(DEFAULT_SCOPES_SUPPORTED.includes(refused), false, refused);
  }
  assert.ok(DEFAULT_SCOPES_SUPPORTED.includes('axle-mcp'), 'audience scope for the token exchange');
});

test('MCP_SCOPES_SUPPORTED parsing', () => {
  assert.deepEqual(parseScopesSupported(undefined), FIVE);
  assert.deepEqual(parseScopesSupported(''), FIVE);
  assert.deepEqual(parseScopesSupported('   '), FIVE);
  assert.deepEqual(parseScopesSupported([]), FIVE);
  assert.deepEqual(parseScopesSupported('openid axle-mcp'), ['openid', 'axle-mcp']);
  assert.deepEqual(parseScopesSupported('openid,profile , axle-mcp'), [
    'openid',
    'profile',
    'axle-mcp',
  ]);
  assert.deepEqual(parseScopesSupported(' openid\taxle-mcp\nopenid '), ['openid', 'axle-mcp']);
  assert.deepEqual(parseScopesSupported(['openid', 'axle-mcp', 'openid']), ['openid', 'axle-mcp']);
  assert.throws(() => parseScopesSupported('openid a"b'), /not an OAuth scope/);
  assert.throws(() => parseScopesSupported('openid a\\b'), /not an OAuth scope/);
  const copy = parseScopesSupported(undefined);
  copy.push('roles');
  assert.deepEqual([...DEFAULT_SCOPES_SUPPORTED], FIVE, 'the default list is not shared');
});

test('protected-resource metadata carries scopes_supported', () => {
  assert.deepEqual(
    protectedResourceMetadata({
      resource: 'https://mcp.example.test/mcp',
      issuer: 'https://auth.example.test/realms/hub',
    }),
    {
      resource: 'https://mcp.example.test/mcp',
      authorization_servers: ['https://auth.example.test/realms/hub'],
      scopes_supported: FIVE,
      bearer_methods_supported: ['header'],
    },
  );
});

async function start(extra = {}) {
  const server = createEdgeServer({
    resource: 'https://mcp.example.test/mcp',
    issuer: 'https://auth.example.test/realms/hub',
    controlApiBase: 'http://control.internal',
    exchange: async () => {
      throw Object.assign(new Error('authentication required'), { code: 'unauthenticated' });
    },
    fetchImpl: async () => {
      throw new Error('control API must not be called');
    },
    ...extra,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('HTTP metadata serves the default scopes on both paths, and the 401 challenge names no scope', async () => {
  const { server, base } = await start();
  try {
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      const body = await res.json();
      assert.deepEqual(body.scopes_supported, FIVE, path);
      assert.equal(body.resource, 'https://mcp.example.test/mcp');
      assert.deepEqual(body.authorization_servers, ['https://auth.example.test/realms/hub']);
      assert.deepEqual(body.bearer_methods_supported, ['header']);
    }
    const denied = await fetch(`${base}/mcp`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    assert.equal(denied.status, 401);
    const challenge = denied.headers.get('www-authenticate');
    assert.equal(
      challenge,
      'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"',
    );
    assert.equal(/scope=/.test(challenge), false);
  } finally {
    server.close();
  }
});

test('HTTP metadata serves configured scopes', async () => {
  const { server, base } = await start({
    scopesSupported: parseScopesSupported('openid profile email axle-mcp'),
  });
  try {
    const body = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.deepEqual(body.scopes_supported, ['openid', 'profile', 'email', 'axle-mcp']);
  } finally {
    server.close();
  }
});
