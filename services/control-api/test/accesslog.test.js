// 401 and 403 access-log lines name a short refusal reason and a principal kind.
// The reason is the code returned to the caller. The line never carries a token,
// an email, or another personal identifier.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createHandler, requireHumanRoute } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { HttpError, Router } from '../src/http.js';
import { OidcVerifier } from '../src/oidc.js';
import {
  ACME_ISSUER,
  ACME_JWKS,
  claims,
  HUB_JWKS,
  jwksFetch,
  makeKey,
  mint,
  oidcConfig,
} from './oidc_helpers.js';

const HUB = 'H'.repeat(48);

function requestLogs(text) {
  const logs = [];
  for (const line of text.split('\n')) {
    const start = line.indexOf('{"ts":');
    if (start < 0) continue;
    const candidate = line.slice(start);
    if (!candidate.includes('"msg":"request"')) continue;
    logs.push(JSON.parse(candidate));
  }
  return logs;
}

async function traced(base, path, token) {
  let text = '';
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, encoding, cb) => {
    text += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    return write(chunk, encoding, cb);
  };
  try {
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    const res = await fetch(base + path, { headers });
    const body = await res.json();
    return {
      status: res.status,
      body,
      logs: requestLogs(text),
      www: res.headers.get('www-authenticate'),
    };
  } finally {
    process.stdout.write = write;
  }
}

function assertRefusal(res, { status, code, principal, error, secret }) {
  assert.equal(res.status, status);
  assert.equal(res.body.code, code);
  assert.equal(res.body.error, error);
  assert.equal(res.logs.length, 1, JSON.stringify(res.logs));
  const line = res.logs[0];
  assert.equal(line.msg, 'request');
  assert.equal(line.status, status);
  assert.equal(line.reason, res.body.code);
  assert.equal(line.reason, code);
  assert.equal(line.principal, principal);
  assert.equal(line.actor, undefined);
  assert.equal(line.slug, undefined);
  assert.equal(line.persona, undefined);
  assert.equal(line.email, undefined);
  const raw = JSON.stringify(line);
  assert.equal(raw.includes('@'), false, raw);
  assert.equal(/axt_|axh_|axr_|Bearer|eyJ/.test(raw), false, raw);
  if (secret) assert.equal(raw.includes(secret), false, raw);
}

async function withServer(fn) {
  const hubKey = makeKey('RS256', 'hub-rsa-1');
  const acmeKey = makeKey('RS256', 'acme-rsa-1');
  const agent = mintHubAgentToken('reliability');
  const oidc = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (hash) =>
      hash === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            persona: 'reliability',
            role: 'support',
            scopes: [],
          }
        : null,
    oidc,
  });
  const router = new Router();
  router.add('GET', '/api/releases', async ({ principal }) => {
    requireHumanRoute(principal, 'GET', '/api/releases');
    if (principal.kind === 'hub' || principal.kind === 'human') return { releases: [] };
    throw new HttpError(403, 'scope releases:read required');
  });
  router.add('GET', '/api/diagnostics/pods', async () => {
    throw new HttpError(403, 'refused for person@example.com');
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn({ base, hubKey, acmeKey, agent });
  } finally {
    server.close();
  }
}

test('a refused hub-admin read logs the reason code returned to the caller', async () => {
  await withServer(async ({ base, hubKey, acmeKey, agent }) => {
    const missing = await traced(base, '/api/releases');
    assertRefusal(missing, {
      status: 401,
      code: 'missing_token',
      principal: 'anonymous',
      error: 'authentication required',
    });
    assert.equal(missing.www, 'Bearer');

    const expiredToken = mint(
      hubKey,
      claims({ exp: Math.floor(Date.now() / 1000) - 120, email: 'person@example.com' }),
    );
    const expired = await traced(base, '/api/releases', expiredToken);
    assertRefusal(expired, {
      status: 401,
      code: 'expired',
      principal: 'human',
      error: 'invalid token: expired',
      secret: expiredToken,
    });

    const audienceToken = mint(hubKey, claims({ aud: ['other-api'], email: 'person@example.com' }));
    const audience = await traced(base, '/api/releases', audienceToken);
    assertRefusal(audience, {
      status: 401,
      code: 'wrong_audience',
      principal: 'human',
      error: 'invalid token: audience not accepted',
      secret: audienceToken,
    });

    const groupToken = mint(
      hubKey,
      claims({ groups: ['/operators'], email: 'person@example.com' }),
    );
    const group = await traced(base, '/api/releases', groupToken);
    assertRefusal(group, {
      status: 403,
      code: 'not_hub_admin',
      principal: 'human',
      error: 'human principal is in no hub-admin group',
      secret: groupToken,
    });

    const mfaToken = mint(hubKey, claims({ amr: ['pwd'], email: 'person@example.com' }));
    const mfa = await traced(base, '/api/releases', mfaToken);
    assertRefusal(mfa, {
      status: 403,
      code: 'mfa_required',
      principal: 'human',
      error: 'human principal needs multi-factor authentication',
      secret: mfaToken,
    });

    const serviceToken = mint(
      hubKey,
      claims({
        email: undefined,
        email_verified: undefined,
        amr: undefined,
        preferred_username: 'service-account-example-client',
        groups: [],
      }),
    );
    const service = await traced(base, '/api/releases', serviceToken);
    assertRefusal(service, {
      status: 403,
      code: 'not_hub_admin',
      principal: 'service',
      error: 'service account is in no hub-admin group',
      secret: serviceToken,
    });

    const tenantAdmin = mint(acmeKey, claims({ iss: ACME_ISSUER, email: 'person@example.com' }));
    const bound = await traced(base, '/api/releases', tenantAdmin);
    assertRefusal(bound, {
      status: 403,
      code: 'tenant_bound',
      principal: 'human',
      error: 'tenant-bound operator token on a hub route',
      secret: tenantAdmin,
    });

    const agentRefusal = await traced(base, '/api/releases', agent.token);
    assertRefusal(agentRefusal, {
      status: 403,
      code: 'scope_required',
      principal: 'agent',
      error: 'scope releases:read required',
      secret: agent.token,
    });
    assert.equal(JSON.stringify(agentRefusal.logs[0]).includes('reliability'), false);

    const leaked = await traced(base, '/api/diagnostics/pods', HUB);
    assertRefusal(leaked, {
      status: 403,
      code: 'forbidden',
      principal: 'service',
      error: 'refused for person@example.com',
      secret: HUB,
    });
    assert.equal(leaked.body.error.includes('person@example.com'), true);

    const ok = await traced(
      base,
      '/api/releases',
      mint(hubKey, claims({ email: 'person@example.com' })),
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.code, undefined);
    assert.equal(ok.logs.length, 1);
    assert.equal(ok.logs[0].principal, 'human');
    assert.equal(ok.logs[0].reason, undefined);

    const missingRoute = await traced(base, '/api/does-not-exist', HUB);
    assert.equal(missingRoute.status, 404);
    assert.deepEqual(missingRoute.body, { error: 'not found' });
    assert.equal(missingRoute.logs[0].reason, undefined);
    assert.equal(missingRoute.logs[0].principal, undefined);
  });
});
