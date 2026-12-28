import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { buildRouter, requireHumanRoute } from '../src/app.js';
import { AzureKeyVaultSecrets } from '../src/cloud/azure.js';
import {
  assertAllowedPublishRunnerSecretName,
  PUBLISH_RUNNER_SECRETS,
  PublishRunnerAppService,
} from '../src/publish-runner-app.js';
import { FakeAudit } from './fakes.js';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const HUB_ADMIN = {
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  coreApproval: true,
  email: 'admin@example.test',
  subject: 'sub-admin',
  client: 'pulse',
  scopes: ['fleet:read'],
};

const SPOKE_ADMIN = {
  kind: 'human',
  role: 'spoke-admin',
  binding: 'tenant:acme',
  coreApproval: false,
  email: 'spoke@example.test',
  subject: 'sub-spoke',
  client: 'pulse',
  scopes: ['secrets:write-value'],
};

const SERVICE_PRINCIPAL = {
  kind: 'hub',
  role: 'hub-agent',
  binding: 'hub',
  scopes: ['fleet:read'],
};

function makeMemorySecretStore() {
  const map = new Map();
  const calls = [];
  return {
    map,
    calls,
    async getSecret(name) {
      calls.push({ op: 'getSecret', name });
      const entry = map.get(name);
      if (!entry) return null;
      return { name, createTime: entry.updatedAt, labels: { ...entry.labels } };
    },
    async createSecret(name, labels = {}) {
      calls.push({ op: 'createSecret', name });
      const existing = map.get(name);
      map.set(name, {
        value: existing?.value ?? '',
        labels: { ...labels },
        updatedAt: '2026-12-20T20:00:00.000Z',
      });
      return !existing;
    },
    async addSecretVersion(name, value) {
      calls.push({ op: 'addSecretVersion', name });
      const existing = map.get(name) || { labels: {} };
      map.set(name, {
        value: String(value),
        labels: { ...existing.labels },
        updatedAt: '2026-12-20T20:00:01.000Z',
      });
      return `${name}/versions/1`;
    },
    async accessManagedSecretValue(name) {
      calls.push({ op: 'accessManagedSecretValue', name });
      return map.get(name)?.value ?? null;
    },
  };
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('#2607: strict allowlist rejects BUILTIN_DENY and non-publish-runner secret prefixes', () => {
  for (const ok of Object.values(PUBLISH_RUNNER_SECRETS)) {
    assert.equal(assertAllowedPublishRunnerSecretName(ok), ok);
  }
  for (const bad of [
    '',
    'admin--ROOT',
    'platform--control-api--GITHUB_APP_PRIVATE_KEY',
    'platform--hub--SESSION_SECRET',
    'platform--llm-proxy--KEY',
    'platform--governed-gateway--SIGNING_KEY',
    'platform--external-secrets--TOKEN',
    'platform--other--GITHUB_APP_ID',
    'platform--publish-runner--ARBITRARY_KEY',
    'platform--publish-runner--GITHUB_APP_ID_EXTRA',
    'tenant--acme--GITHUB_APP_PRIVATE_KEY',
    'int--github--acme--TOKEN',
  ]) {
    assert.throws(
      () => assertAllowedPublishRunnerSecretName(bad),
      (err) => err.status === 403,
      `expected 403 for ${bad}`,
    );
  }
});

test('#2607: non-hub-admin callers are denied (403) on router gate and service methods', async () => {
  const routes = [
    'GET /api/hub/github/publish-runner/status',
    'POST /api/hub/github/publish-runner/convert',
    'POST /api/hub/github/publish-runner/discover-installation',
  ];
  for (const key of routes) {
    const [method, path] = key.split(' ');
    assert.doesNotThrow(() => requireHumanRoute(HUB_ADMIN, method, path, {}));
    for (const principal of [
      SPOKE_ADMIN,
      { ...HUB_ADMIN, binding: 'tenant:acme' },
      { ...HUB_ADMIN, role: 'viewer' },
    ]) {
      assert.throws(
        () => requireHumanRoute(principal, method, path, {}),
        (err) => err.status === 403,
      );
    }
  }

  const service = new PublishRunnerAppService({
    secretStore: makeMemorySecretStore(),
    audit: new FakeAudit(),
  });
  for (const principal of [SPOKE_ADMIN, SERVICE_PRINCIPAL, null]) {
    await assert.rejects(
      () => service.getStatus(principal),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => service.convertManifest(principal, { code: 'validcode12345' }),
      (err) => err.status === 403,
    );
    await assert.rejects(
      () => service.discoverInstallation(principal, {}),
      (err) => err.status === 403,
    );
  }
});

test('#2607: convertManifest, discoverInstallation, and getStatus persist allowlisted secrets without leaking PEM', async () => {
  const store = makeMemorySecretStore();
  const audit = new FakeAudit();
  const fetchCalls = [];
  const clientSecret = `cs_${'x'.repeat(24)}`;
  const webhookSecret = `ws_${'y'.repeat(24)}`;

  const fetchImpl = async (url, init = {}) => {
    fetchCalls.push({
      url,
      method: init.method || 'GET',
      redirect: init.redirect,
      headers: init.headers,
    });
    if (url.endsWith('/app-manifests/testcode1234/conversions')) {
      return jsonResp({
        id: 987654,
        slug: 'example-publish-runner',
        pem: TEST_PEM,
        client_secret: clientSecret,
        webhook_secret: webhookSecret,
      });
    }
    if (url.includes('/app/installations')) {
      const auth = init.headers?.authorization || '';
      assert.ok(auth.startsWith('Bearer '), 'expected App JWT bearer header');
      assert.equal(auth.slice(7).split('.').length, 3, 'expected 3-part RS256 JWT');
      return jsonResp([
        {
          id: 11223344,
          account: { login: 'example-org' },
          repository_selection: 'selected',
        },
      ]);
    }
    return jsonResp({ error: 'not found' }, 404);
  };

  const service = new PublishRunnerAppService({
    secretStore: store,
    config: { cloud: { provider: 'azure', azure: { publishRunner: '' } } },
    fleetRepo: 'example-org/example-fleet',
    audit,
    hubSlug: 'hub',
    fetchImpl,
  });

  // Router wiring check
  const router = buildRouter({ publishRunnerApp: service });
  const statusHandler = router.match('GET', '/api/hub/github/publish-runner/status').route
    .handlers[0];
  const convertHandler = router.match('POST', '/api/hub/github/publish-runner/convert').route
    .handlers[0];
  const discoverHandler = router.match(
    'POST',
    '/api/hub/github/publish-runner/discover-installation',
  ).route.handlers[0];

  const initial = await statusHandler({ principal: HUB_ADMIN });
  assert.equal(initial.step, 'not-started');
  assert.equal(initial.defaultOrg, 'example-org');
  assert.equal(initial.secrets.appId.keyVaultName, 'platform--publish-runner--GITHUB-APP-ID');
  assert.equal(
    initial.secrets.privateKey.keyVaultName,
    'platform--publish-runner--GITHUB-APP-PRIVATE-KEY',
  );
  assert.equal(
    initial.secrets.installId.keyVaultName,
    'platform--publish-runner--GITHUB-APP-INSTALL-ID',
  );

  // Convert
  const converted = await convertHandler({
    principal: HUB_ADMIN,
    body: { code: 'testcode1234', org: 'example-org', scope: 'repo' },
  });
  assert.equal(converted.appId, '987654');
  assert.equal(converted.appSlug, 'example-publish-runner');
  assert.equal(
    converted.installUrl,
    'https://github.com/apps/example-publish-runner/installations/new',
  );
  assert.deepEqual(converted.secretsWritten, [
    'platform--publish-runner--GITHUB-APP-ID',
    'platform--publish-runner--GITHUB-APP-PRIVATE-KEY',
  ]);
  assert.equal(store.map.get(PUBLISH_RUNNER_SECRETS.appId).value, '987654');
  assert.equal(store.map.get(PUBLISH_RUNNER_SECRETS.privateKey).value, TEST_PEM);

  // Status after conversion must NOT call accessManagedSecretValue
  store.calls.length = 0;
  const mid = await statusHandler({ principal: HUB_ADMIN });
  assert.equal(mid.step, 'app-created');
  assert.equal(mid.app.id, '987654');
  assert.equal(mid.app.slug, 'example-publish-runner');
  assert.equal(
    store.calls.some((c) => c.op === 'accessManagedSecretValue'),
    false,
  );

  // Discover installation
  const discovered = await discoverHandler({
    principal: HUB_ADMIN,
    body: { org: 'example-org' },
  });
  assert.equal(discovered.installationId, '11223344');
  assert.equal(discovered.accountLogin, 'example-org');
  assert.equal(discovered.repositorySelection, 'selected');
  assert.equal(store.map.get(PUBLISH_RUNNER_SECRETS.installId).value, '11223344');

  const finalStatus = await statusHandler({ principal: HUB_ADMIN });
  assert.equal(finalStatus.step, 'installed');
  assert.equal(finalStatus.app.installationId, '11223344');

  // Verify redirect: 'manual' was used on every outbound GitHub request
  assert.ok(fetchCalls.every((c) => c.redirect === 'manual'));

  // Verify PEM, client_secret, webhook_secret, and code never appear in responses or audit stream
  const serialized = JSON.stringify({
    converted,
    mid,
    discovered,
    finalStatus,
    audit: audit.events,
  });
  assert.equal(serialized.includes('BEGIN PRIVATE KEY'), false);
  assert.equal(serialized.includes(TEST_PEM.slice(28, 60)), false);
  assert.equal(serialized.includes(clientSecret), false);
  assert.equal(serialized.includes(webhookSecret), false);
  assert.equal(serialized.includes('testcode1234'), false);
});

test('#2607: AzureKeyVaultSecrets translates logical names to hyphenated Key Vault secret names', async () => {
  const putUrls = [];
  const kvFetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    if (method === 'PUT') {
      putUrls.push(url);
      return jsonResp({ id: `${url.split('?')[0]}/v1` });
    }
    return jsonResp({ value: [] }, 404);
  };
  const kv = new AzureKeyVaultSecrets({
    tenantId: '00000000-0000-0000-0000-000000000001',
    clientId: '00000000-0000-0000-0000-000000000002',
    federatedTokenFile: '/dev/null',
    keyVaultPrefix: 'exmpl',
    tokenSource: async () => 'fake-kv-token',
    fetchImpl: kvFetch,
  });

  const service = new PublishRunnerAppService({
    secretStore: kv,
    audit: new FakeAudit(),
    fetchImpl: async () =>
      jsonResp({
        id: 4242,
        slug: 'exmpl-runner',
        pem: TEST_PEM,
      }),
  });

  await service.convertManifest(HUB_ADMIN, { code: 'validcode9999' });
  assert.equal(putUrls.length, 2);
  assert.ok(putUrls[0].includes('/secrets/platform--publish-runner--GITHUB-APP-ID?'));
  assert.ok(putUrls[1].includes('/secrets/platform--publish-runner--GITHUB-APP-PRIVATE-KEY?'));
});

test('#2607: rejects unknown fields, 3xx redirects, missing/ambiguous installations', async () => {
  const store = makeMemorySecretStore();
  const redirectFetch = async () =>
    new Response(null, { status: 302, headers: { location: 'https://evil.example/' } });
  const redirectService = new PublishRunnerAppService({
    secretStore: store,
    audit: new FakeAudit(),
    fetchImpl: redirectFetch,
  });

  await assert.rejects(
    () => redirectService.convertManifest(HUB_ADMIN, { code: 'validcode1234', extra: true }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () => redirectService.convertManifest(HUB_ADMIN, { code: 'bad' }),
    (err) => err.status === 400,
  );
  await assert.rejects(
    () => redirectService.convertManifest(HUB_ADMIN, { code: 'validcode1234' }),
    (err) => err.status === 502 && /redirect/i.test(err.message),
  );

  // Store creds for installation discovery edge cases
  await store.createSecret(PUBLISH_RUNNER_SECRETS.appId, { 'axle-app-slug': 'my-runner' });
  await store.addSecretVersion(PUBLISH_RUNNER_SECRETS.appId, '12345');
  await store.createSecret(PUBLISH_RUNNER_SECRETS.privateKey, {});
  await store.addSecretVersion(PUBLISH_RUNNER_SECRETS.privateKey, TEST_PEM);

  const emptyInstallService = new PublishRunnerAppService({
    secretStore: store,
    audit: new FakeAudit(),
    fetchImpl: async () => jsonResp([]),
  });
  await assert.rejects(
    () => emptyInstallService.discoverInstallation(HUB_ADMIN, {}),
    (err) => err.status === 404,
  );

  const multiInstallService = new PublishRunnerAppService({
    secretStore: store,
    audit: new FakeAudit(),
    fetchImpl: async () =>
      jsonResp([
        { id: 100, account: { login: 'org-a' } },
        { id: 200, account: { login: 'org-b' } },
      ]),
  });
  await assert.rejects(
    () => multiInstallService.discoverInstallation(HUB_ADMIN, {}),
    (err) => err.status === 409,
  );
  await assert.rejects(
    () => multiInstallService.discoverInstallation(HUB_ADMIN, { installationId: '999' }),
    (err) => err.status === 404,
  );
});
