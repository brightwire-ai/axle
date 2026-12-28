// Hub Pulse /admin/secrets refactor (#2303):
// - POST /api/secrets/create: human hub-admin creates a new tenant--, int--, or policy-allowlisted platform-- secret + v1.
// - POST /api/secrets/:name/value: hub-admin can update existing axle-kind=human secrets.
// - POST /api/secrets/:name/reveal: human hub-admin views or copies non-protected secret values on demand, audited metadata-only.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildRouter, createHandler } from '../src/app.js';
import { createAuthenticator, mintHubAgentToken } from '../src/auth.js';
import { AzureKeyVaultSecrets } from '../src/cloud/azure.js';
import { ConfirmationStore } from '../src/confirmations.js';
import { GcpClient, isManagedReadableSecretName } from '../src/gcp.js';
import { OidcVerifier } from '../src/oidc.js';
import {
  OBSERVER_ALLOWED_SCOPES,
  SPOKE_ADMIN_SCOPES,
  scopesForHumanRole,
  scopesForRole,
} from '../src/scopes.js';
import {
  parseProvisionPolicy,
  Secrets,
  VALUE_ACTION,
  valuePayloadHash,
  valueResource,
} from '../src/secrets.js';
import { REVEAL_RATE_PER_HOUR, SecretReveal } from '../src/secrets-reveal.js';
import { FakeAudit, FakeGcp } from './fakes.js';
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

const HUB_VALUES = `
mcp:
  servers:
    serpapi:
      tenants: [acme, hub]
`;
const POLICY = { platformNames: ['platform--hub-agents--*'] };

const hubAdmin = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  slug: null,
  email: 'admin@example.test',
  subject: 'sub-admin',
  client: 'pulse',
  scopes: scopesForHumanRole('hub-admin'),
};
const spokeAdmin = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  slug: 'acme',
  email: 'lead@acme.example',
  subject: 'sub-lead',
  client: 'pulse',
  scopes: [...SPOKE_ADMIN_SCOPES],
};
const agentAdmin = {
  kind: 'hub-agent',
  persona: 'carlos',
  role: 'admin',
  scopes: scopesForRole('admin'),
};
const observer = {
  kind: 'observer',
  slug: null,
  role: 'hub-observer',
  tokenId: 'obs-1',
  scopes: [...OBSERVER_ALLOWED_SCOPES],
};
const hubToken = { kind: 'hub', slug: null };
const tenantToken = { kind: 'tenant', slug: 'acme', scopes: [] };

const SENTINEL = 'fixture-secret-reveal-sentinel-91b4';

function build() {
  const audit = new FakeAudit();
  const gcp = new FakeGcp();
  gcp.secrets['tenant--acme--EXISTING_HUMAN'] = {
    labels: { 'axle-managed-by': 'control-api', 'axle-kind': 'human' },
    versions: ['fixture-v1-human'],
  };
  gcp.secrets['platform--hub--PROTECTED_KEY'] = {
    labels: {},
    versions: ['fixture-protected-val'],
  };
  gcp.secrets['platform--control-api--HUB_TOKEN'] = {
    labels: {},
    versions: ['fixture-hub-token-val'],
  };
  gcp.secrets['admin--PROVIDER_KEY'] = {
    labels: {},
    versions: ['fixture-provider-val'],
  };
  const github = { getFile: async () => ({ text: HUB_VALUES }) };
  const tenants = {
    get: async (slug) => (['acme', 'hub'].includes(slug) ? { slug } : null),
  };
  const policy = parseProvisionPolicy(JSON.stringify(POLICY));
  const secrets = new Secrets({
    gcp,
    audit,
    tenants,
    github,
    fleet: { repo: 'org/fleet', base: 'main' },
    policy,
    hubSlug: 'hub',
  });
  const secretReveal = new SecretReveal({ gcp, audit, policy, hubSlug: 'hub' });
  const confirmations = new ConfirmationStore();
  return { audit, gcp, secrets, secretReveal, confirmations };
}

test('createWithValue: hub-admin creates tenant--, int--, and allowlisted platform-- secrets atomically with value or generate', async () => {
  const { audit, gcp, secrets } = build();
  const r1 = await secrets.createWithValue(
    { name: 'tenant--acme--CUSTOM_API_KEY', value: SENTINEL, note: 'created in Pulse' },
    hubAdmin,
  );
  assert.equal(r1.name, 'tenant--acme--CUSTOM_API_KEY');
  assert.equal(r1.family, 'tenant');
  assert.equal(r1.kind, 'human');
  assert.equal(r1.version, '1');
  assert.ok(!('value' in r1));
  assert.deepEqual(gcp.secrets['tenant--acme--CUSTOM_API_KEY'].versions, [SENTINEL]);
  assert.equal(gcp.secrets['tenant--acme--CUSTOM_API_KEY'].labels['axle-kind'], 'human');

  const r2 = await secrets.createWithValue(
    { name: 'platform--hub-agents--NEW_TOKEN', generate: true, bytes: 24, encoding: 'hex' },
    hubAdmin,
  );
  assert.equal(r2.kind, 'generate');
  assert.equal(gcp.secrets['platform--hub-agents--NEW_TOKEN'].versions[0].length, 48);

  const r3 = await secrets.createWithValue(
    { name: 'int--serpapi--acme--API_KEY', value: 'fixture-int-val' },
    hubAdmin,
  );
  assert.equal(r3.family, 'int');

  // Existing secret -> 409
  await assert.rejects(
    secrets.createWithValue({ name: 'tenant--acme--CUSTOM_API_KEY', value: 'other' }, hubAdmin),
    (e) => e.status === 409 && /already exists/.test(e.message),
  );

  // Protected / unallowlisted / non-hub-admin -> 403
  for (const name of [
    'admin--OPENAI_API_KEY',
    'platform--control-api--HUB_TOKEN',
    'platform--hub--ANY',
    'platform--unlisted--KEY',
    'int--unknown--acme--KEY',
  ]) {
    await assert.rejects(
      secrets.createWithValue({ name, value: SENTINEL }, hubAdmin),
      (e) => e.status === 403,
      name,
    );
  }
  await assert.rejects(
    secrets.createWithValue({ name: 'tenant--ghost--KEY', value: SENTINEL }, hubAdmin),
    (e) => e.status === 404,
  );
  for (const p of [spokeAdmin, agentAdmin, observer, hubToken, tenantToken]) {
    await assert.rejects(
      secrets.createWithValue({ name: 'tenant--acme--OTHER_KEY', value: SENTINEL }, p),
      (e) => e.status === 403,
    );
  }

  // Value never appears in any audit record.
  assert.ok(!JSON.stringify(audit.events).includes(SENTINEL));
  const createdEvents = audit.events.filter((e) => e.event === 'secret.created');
  assert.equal(createdEvents.length, 3);
});

test('hub-admin can update existing axle-kind=human secrets via setValue while spoke-admin stays restricted', async () => {
  const { secrets, gcp, confirmations } = build();
  const preview = await secrets.previewValueWrite('tenant--acme--EXISTING_HUMAN', hubAdmin);
  assert.equal(preview.mode, 'human');
  const c = confirmations.create({
    subject: hubAdmin.subject,
    action: VALUE_ACTION,
    payloadHash: valuePayloadHash('tenant--acme--EXISTING_HUMAN'),
    resource: valueResource('tenant--acme--EXISTING_HUMAN'),
  });
  confirmations.accept({ id: c.id, subject: hubAdmin.subject });
  const out = await secrets.setValue(
    'tenant--acme--EXISTING_HUMAN',
    { value: SENTINEL, confirmationId: c.id },
    hubAdmin,
    {
      consumeConfirmation: async (name, id) =>
        confirmations.consume({
          id,
          subject: hubAdmin.subject,
          action: VALUE_ACTION,
          payloadHash: valuePayloadHash(name),
          resource: valueResource(name),
        }),
    },
  );
  assert.equal(out.version, '2');
  assert.equal(gcp.secrets['tenant--acme--EXISTING_HUMAN'].versions[1], SENTINEL);

  // spoke-admin still cannot overwrite a human-kind tenant secret directly.
  await assert.rejects(
    secrets.previewValueWrite('tenant--acme--EXISTING_HUMAN', spokeAdmin),
    (e) => e.status === 409,
  );
});

test('SecretReveal: hub-admin views and copies non-protected secrets, refuses BUILTIN_DENY and non-hub-admin, audits metadata only', async () => {
  const { audit, secretReveal } = build();
  const viewed = await secretReveal.reveal(
    'tenant--acme--EXISTING_HUMAN',
    { mode: 'view' },
    hubAdmin,
  );
  assert.deepEqual(viewed, {
    name: 'tenant--acme--EXISTING_HUMAN',
    value: 'fixture-v1-human',
    mode: 'view',
  });
  const copied = await secretReveal.reveal(
    'tenant--acme--EXISTING_HUMAN',
    { mode: 'copy' },
    hubAdmin,
  );
  assert.equal(copied.mode, 'copy');
  assert.equal(copied.value, 'fixture-v1-human');

  // Protected secrets strictly refused (403).
  for (const name of [
    'admin--PROVIDER_KEY',
    'platform--control-api--HUB_TOKEN',
    'platform--hub--PROTECTED_KEY',
    'platform--llm-proxy--KEY',
    'platform--governed-gateway--KEY',
    'platform--external-secrets--KEY',
  ]) {
    await assert.rejects(
      secretReveal.reveal(name, { mode: 'view' }, hubAdmin),
      (e) => e.status === 403,
      name,
    );
  }

  // Non-hub-admin principals strictly refused (403).
  for (const p of [
    spokeAdmin,
    agentAdmin,
    observer,
    hubToken,
    tenantToken,
    { ...hubAdmin, scopes: ['secrets:read-meta'] },
    { ...hubAdmin, scopes: ['secrets:write-value'] },
    { ...hubAdmin, binding: 'tenant:acme' },
  ]) {
    await assert.rejects(
      secretReveal.reveal('tenant--acme--EXISTING_HUMAN', { mode: 'view' }, p),
      (e) => e.status === 403,
    );
  }

  // Missing secret -> 404
  await assert.rejects(
    secretReveal.reveal('tenant--acme--ABSENT_KEY', { mode: 'view' }, hubAdmin),
    (e) => e.status === 404,
  );

  // Audit records exist and NEVER contain secret values.
  const reads = audit.events.filter((e) => e.event === 'secret.value_read');
  assert.equal(reads.length, 2);
  assert.equal(reads[0].slug, 'acme');
  assert.equal(reads[0].data.mode, 'view');
  assert.equal(reads[1].data.mode, 'copy');
  assert.ok(!JSON.stringify(audit.events).includes('fixture-v1-human'));
  assert.ok(!JSON.stringify(audit.events).includes('fixture-protected-val'));
});

test('SecretReveal: enforces per-admin hourly rate limit', async () => {
  const { secretReveal } = build();
  const p = { ...hubAdmin, subject: 'sub-rate-reveal' };
  for (let i = 0; i < REVEAL_RATE_PER_HOUR; i += 1) {
    await secretReveal.reveal('tenant--acme--EXISTING_HUMAN', { mode: 'copy' }, p);
  }
  await assert.rejects(
    secretReveal.reveal('tenant--acme--EXISTING_HUMAN', { mode: 'copy' }, p),
    (e) => e.status === 429,
  );
});

test('GcpClient and AzureKeyVaultClient enforce managed prefix guard before hitting cloud API', async () => {
  assert.equal(isManagedReadableSecretName('tenant--acme--API_KEY'), true);
  assert.equal(isManagedReadableSecretName('int--serpapi--acme--API_KEY'), true);
  assert.equal(isManagedReadableSecretName('platform--hub-agents--TOKEN'), true);
  for (const bad of [
    'admin--OPENAI_API_KEY',
    'platform--control-api--HUB_TOKEN',
    'platform--hub--KEY',
    'platform--llm-proxy--KEY',
    'platform--governed-gateway--KEY',
    'platform--external-secrets--KEY',
    'unprefixed',
  ]) {
    assert.equal(isManagedReadableSecretName(bad), false, bad);
  }
  let called = 0;
  const gcp = new GcpClient({
    project: 'proj',
    tokenSource: async () => 'tok',
    fetchImpl: async () => {
      called += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ payload: { data: Buffer.from(SENTINEL).toString('base64') } }),
      };
    },
  });
  await assert.rejects(
    gcp.accessManagedSecretValue('platform--control-api--HUB_TOKEN'),
    /protected/,
  );
  assert.equal(called, 0);
  assert.equal(await gcp.accessManagedSecretValue('tenant--acme--API_KEY'), SENTINEL);
  assert.equal(called, 1);

  let kvCalled = 0;
  const kv = new AzureKeyVaultSecrets({
    tenantId: '00000000-0000-0000-0000-000000000001',
    clientId: '00000000-0000-0000-0000-000000000002',
    keyVaultPrefix: 'axle1',
    tokenSource: async () => 'tok',
    fetchImpl: async () => {
      kvCalled += 1;
      return { ok: true, status: 200, json: async () => ({ value: SENTINEL }) };
    },
  });
  await assert.rejects(kv.accessManagedSecretValue('platform--hub--ANY'), /protected/);
  assert.equal(kvCalled, 0);
  assert.equal(await kv.accessManagedSecretValue('tenant--acme--API_KEY'), SENTINEL);
  assert.equal(kvCalled, 1);
});

test('HTTP routes: POST /api/secrets/create and POST /api/secrets/:name/reveal enforce OIDC hub-admin, Cache-Control: no-store, and deny agents/spoke-admins', async () => {
  const { gcp, secrets, secretReveal, confirmations } = build();
  const HUB = 'H'.repeat(48);
  const hubKey = makeKey('RS256', 'hub-sr');
  const acmeKey = makeKey('RS256', 'acme-sr');
  const agent = mintHubAgentToken('carlos');
  const router = buildRouter({
    tenants: {
      mustExist: async (slug) => ({ slug }),
      get: async (slug) => ({ slug }),
      list: async () => [],
    },
    directives: {},
    telemetry: {},
    tokens: {},
    breakglass: {},
    audit: { list: async () => [], append: async (e) => e },
    requests: { get: async () => null, list: async () => [] },
    secrets,
    secretReveal,
    confirmations,
  });
  const verifier = new OidcVerifier({
    config: oidcConfig(),
    fetch: jwksFetch({ [HUB_JWKS]: [hubKey], [ACME_JWKS]: [acmeKey] }),
  });
  const authenticator = createAuthenticator({
    hubToken: HUB,
    lookupTenantToken: async (h) =>
      h === agent.hash
        ? {
            id: 'k',
            slug: 'hub',
            kind: 'hub-agent',
            role: 'admin',
            persona: 'carlos',
            scopes: scopesForRole('admin'),
          }
        : null,
    oidc: verifier,
  });
  const server = createServer(
    createHandler({ router, authenticator, readiness: async () => true }),
  );
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const hubJwt = mint(hubKey, claims({ groups: ['hub-admins'], email: 'admin@example.test' }));
    const spokeJwt = mint(
      acmeKey,
      claims({ iss: ACME_ISSUER, groups: ['spoke-admins'], email: 'lead@acme.example' }),
    );
    const call = async (token, path, body) => {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: res.status,
        cacheControl: res.headers.get('cache-control'),
        body: await res.json(),
      };
    };

    // Hub admin creates a secret and reveals it.
    const created = await call(hubJwt, '/api/secrets/create', {
      name: 'tenant--acme--HTTP_SECRET',
      value: SENTINEL,
    });
    assert.equal(created.status, 201);
    assert.equal(created.cacheControl, 'no-store');
    assert.equal(created.body.name, 'tenant--acme--HTTP_SECRET');
    assert.equal(gcp.secrets['tenant--acme--HTTP_SECRET'].versions[0], SENTINEL);

    const revealed = await call(hubJwt, '/api/secrets/tenant--acme--HTTP_SECRET/reveal', {
      mode: 'copy',
    });
    assert.equal(revealed.status, 200);
    assert.equal(revealed.cacheControl, 'no-store');
    assert.equal(revealed.body.value, SENTINEL);

    // Protected secret -> 403
    const deniedProtected = await call(
      hubJwt,
      '/api/secrets/platform--control-api--HUB_TOKEN/reveal',
      {
        mode: 'view',
      },
    );
    assert.equal(deniedProtected.status, 403);

    // Spoke admin, agent, hub token -> 403 on both create and reveal.
    for (const tok of [spokeJwt, agent.token, HUB]) {
      assert.equal(
        (await call(tok, '/api/secrets/create', { name: 'tenant--acme--NOPE', value: 'x' })).status,
        403,
      );
      assert.equal(
        (await call(tok, '/api/secrets/tenant--acme--HTTP_SECRET/reveal', { mode: 'view' })).status,
        403,
      );
    }
  } finally {
    server.close();
  }
});
