// The /confirm page response headers. Inline script and same-origin fetch stay allowed
// so the existing confirmation page still runs.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { OidcVerifier } from '../src/oidc.js';
import { scopesForRole } from '../src/scopes.js';
import { claims, HUB_JWKS, jwksFetch, makeKey, mint, oidcConfig } from './oidc_helpers.js';

const HUB = 'H'.repeat(48);
const hubKey = makeKey('RS256', 'hub-1');
const agent = mintHubAgentToken('support');

async function withConfirmServer(fn, { confirmationAuth = null } = {}) {
  const reqs = {
    'req-acme': { id: 'req-acme', slug: 'acme', status: 'needs-human' },
  };
  const router = buildRouter({
    tenants: {
      mustExist: async (slug) => ({ slug }),
      list: async () => [{ slug: 'acme' }],
      get: async (slug) => ({ slug }),
    },
    directives: {},
    telemetry: {},
    requests: {
      list: async () => Object.values(reqs),
      get: async (id) => reqs[id] || null,
      preview: async (id) => ({
        id,
        kind: 'budget',
        payloadHash: 'abc',
        updatedAt: '2026-10-08T00:00:00.000Z',
        delegation: { inside: true, policy: 'policies/delegation.yaml' },
      }),
      approve: async (id) => ({ id, status: 'approved' }),
    },
    tokens: {},
    audit: { append: async (e) => e, list: async () => [] },
    breakglass: {},
  });
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) =>
      h === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'support',
            persona: 'support',
            scopes: scopesForRole('support'),
          }
        : null,
    oidc: verifier,
  });
  const server = createServer(
    createHandler({
      router,
      authenticator,
      readiness: async () => true,
      confirmationAuth,
    }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, token: mint(hubKey, claims()) });
  } finally {
    server.close();
  }
}

function assertConfirmHeaders(res) {
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /default-src /);
  assert.match(csp, /script-src 'unsafe-inline'/);
}

test('the confirm page sends frame options and a content security policy', async () => {
  await withConfirmServer(async ({ base, token }) => {
    const denied = await fetch(`${base}/api/requests/req-acme/approve`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(denied.status, 403);
    const body = await denied.json();
    assert.match(body.confirmationUrl, /^\/confirm\?id=cnf_/);
    const page = await fetch(base + body.confirmationUrl);
    assert.equal(page.status, 200);
    assertConfirmHeaders(page);
    const html = await page.text();
    assert.match(html, /Confirm this action/);
    assert.match(html, /<script>/);
    assert.match(html, /getElementById\('accept'\)/);
  });
});

test('the confirm login callback sends the same page headers', async () => {
  await withConfirmServer(
    async ({ base, token }) => {
      const denied = await fetch(`${base}/api/requests/req-acme/approve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const body = await denied.json();
      const id = new URL(body.confirmationUrl, base).searchParams.get('id');
      const callback = await fetch(`${base}/?code=abc&state=${id}`);
      assert.equal(callback.status, 200);
      assertConfirmHeaders(callback);
      const html = await callback.text();
      assert.match(html, /Confirm this action/);
      assert.match(html, /auth\.example\.test/);
    },
    { confirmationAuth: { issuer: 'https://auth.example.test/realms/hub', clientId: 'operator' } },
  );
});

test('an unknown confirmation still sends the confirm page headers', async () => {
  await withConfirmServer(async ({ base }) => {
    const page = await fetch(`${base}/confirm?id=cnf_missing`);
    assert.equal(page.status, 404);
    assertConfirmHeaders(page);
  });
});
