import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseGithubDeploymentAppConfig } from '../src/config.js';
import {
  assertAllowedDeploymentAppSecretName,
  DEPLOYMENT_APP_SECRETS,
  DeploymentGitHubAppService,
  evaluateContractPermissions,
  getDeploymentAppsContract,
} from '../src/deployment-github-app.js';
import { isManagedReadableSecretName } from '../src/gcp.js';
import { BUILTIN_DENY } from '../src/secrets.js';

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

const HUB_ADMIN = Object.freeze({
  kind: 'human',
  role: 'hub-admin',
  binding: 'hub',
  email: 'admin@example.test',
  sub: 'admin-1',
});

const COMPLIANT_PERMS = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  metadata: 'read',
  checks: 'read',
  statuses: 'read',
  issues: 'read',
  actions: 'write',
});

function fakeRes(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    redirected: false,
    type: 'basic',
    async text() {
      if (status === 204 || body === undefined) return '';
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
  };
}

function makeFakeSecretStore() {
  const meta = new Map();
  const values = new Map();
  return {
    meta,
    values,
    async getSecret(name) {
      return meta.get(name) || null;
    },
    async createSecret(name, labels = {}) {
      if (!meta.has(name)) {
        meta.set(name, { name, createTime: '2026-12-25T00:00:00Z', labels: { ...labels } });
        return true;
      }
      return false;
    },
    async addSecretVersion(name, value) {
      values.set(name, value);
      return `${name}/versions/1`;
    },
    async accessManagedSecretValue() {
      throw new Error('must never call accessManagedSecretValue');
    },
  };
}

function makeFakeAudit() {
  const rows = [];
  return {
    rows,
    async append(entry) {
      rows.push({ at: '2026-12-25T00:00:00Z', ...entry });
    },
    async list(_slug, { limit = 20, eventPrefix = '' } = {}) {
      return rows.filter((r) => !eventPrefix || r.event.startsWith(eventPrefix)).slice(0, limit);
    },
  };
}

function makeService({
  enabled = true,
  contentRepos = [],
  fleetRepo = 'acme/fleet',
  github = {},
  fetchImpl = async () => {
    throw new Error('unexpected outbound fetch');
  },
  secretStore = makeFakeSecretStore(),
  audit = makeFakeAudit(),
} = {}) {
  return {
    service: new DeploymentGitHubAppService({
      secretStore,
      audit,
      fleetRepo,
      config: {
        github: { appId: '', installationId: '', privateKeyPem: '', appSlug: '', ...github },
        githubDeploymentApp: { enabled, contentRepos },
      },
      fetchImpl,
      now: () => 1_700_000_000_000,
    }),
    secretStore,
    audit,
  };
}

test('contract copy is byte-identical to schemas/github-deployment-apps.v1.json', () => {
  const rootSchema = readFileSync(
    new URL('../../../schemas/github-deployment-apps.v1.json', import.meta.url),
    'utf8',
  );
  const localSchema = readFileSync(
    new URL('../src/schemas/github-deployment-apps.v1.json', import.meta.url),
    'utf8',
  );
  assert.equal(localSchema, rootSchema);
  assert.equal(getDeploymentAppsContract().schemaVersion, '1');
});

test('BUILTIN_DENY and isManagedReadableSecretName remain intact', () => {
  assert.ok(BUILTIN_DENY.includes('platform--control-api--'));
  assert.equal(isManagedReadableSecretName(DEPLOYMENT_APP_SECRETS.privateKey), false);
  assert.equal(
    assertAllowedDeploymentAppSecretName(DEPLOYMENT_APP_SECRETS.appId),
    DEPLOYMENT_APP_SECRETS.appId,
  );
  assert.throws(() => assertAllowedDeploymentAppSecretName('platform--control-api--OTHER_SECRET'), {
    status: 403,
  });
  assert.throws(() => assertAllowedDeploymentAppSecretName('admin--GITHUB-APP-ID'), {
    status: 403,
  });
});

test('parseGithubDeploymentAppConfig defaults off and enforces same-org repos', () => {
  assert.deepEqual(parseGithubDeploymentAppConfig({}), { enabled: false, contentRepos: [] });
  assert.deepEqual(
    parseGithubDeploymentAppConfig({
      FLEET_REPO: 'acme/fleet',
      GITHUB_DEPLOYMENT_APP_ADMIN_ENABLED: 'true',
      GITHUB_DEPLOYMENT_APP_CONTENT_REPOS: 'acme/content, Acme/Content, acme/docs',
    }),
    { enabled: true, contentRepos: ['acme/content', 'acme/docs'] },
  );
  assert.throws(() =>
    parseGithubDeploymentAppConfig({
      FLEET_REPO: 'acme/fleet',
      GITHUB_DEPLOYMENT_APP_CONTENT_REPOS: 'other/content',
    }),
  );
  assert.throws(() =>
    parseGithubDeploymentAppConfig({
      GITHUB_DEPLOYMENT_APP_CONTENT_REPOS: 'acme/content,other/docs',
    }),
  );
  assert.throws(() =>
    parseGithubDeploymentAppConfig({
      GITHUB_DEPLOYMENT_APP_CONTENT_REPOS: 'acme/content,,acme/docs',
    }),
  );
  assert.throws(() =>
    parseGithubDeploymentAppConfig({
      GITHUB_DEPLOYMENT_APP_CONTENT_REPOS: 'acme/..',
    }),
  );
});

test('enforces hub-admin human session on every method', async () => {
  const { service } = makeService();
  const nonAdmins = [
    { kind: 'service-account', role: 'hub-admin', binding: 'hub' },
    { kind: 'human', role: 'spoke-admin', binding: 'acme' },
    { kind: 'hub-agent', role: 'hub-admin', binding: 'hub' },
  ];
  for (const p of nonAdmins) {
    await assert.rejects(() => service.getStatus(p), { status: 403 });
    await assert.rejects(() => service.convertManifest(p, { code: 'validcode123' }), {
      status: 403,
    });
    await assert.rejects(() => service.discoverInstallation(p, {}), { status: 403 });
    await assert.rejects(
      () =>
        service.importCredentials(p, {
          appId: '10',
          installationId: '20',
          privateKeyPem: TEST_PEM,
        }),
      { status: 403 },
    );
  }
});

test('default-off status makes zero outbound fetches and writes return 503', async () => {
  let fetches = 0;
  const { service } = makeService({
    enabled: false,
    github: { appId: '10', installationId: '20', privateKeyPem: TEST_PEM },
    fetchImpl: async () => {
      fetches++;
      throw new Error('must not fetch');
    },
  });
  const status = await service.getStatus(HUB_ADMIN);
  assert.equal(status.enabled, false);
  assert.equal(status.drift.checked, false);
  assert.equal(status.drift.reason, 'disabled');
  assert.equal(fetches, 0);
  await assert.rejects(() => service.convertManifest(HUB_ADMIN, { code: 'validcode123' }), {
    status: 503,
  });
  await assert.rejects(() => service.discoverInstallation(HUB_ADMIN, {}), { status: 503 });
  await assert.rejects(
    () =>
      service.importCredentials(HUB_ADMIN, {
        appId: '10',
        installationId: '20',
        privateKeyPem: TEST_PEM,
      }),
    { status: 503 },
  );
});

test('evaluateContractPermissions rejects non-object payloads and non-string values', () => {
  const nonObj = evaluateContractPermissions(['not-an-object']);
  assert.ok(nonObj.errors.length > 0);
  assert.equal(nonObj.missingPermissions.actions, 'write');

  const nullForbidden = evaluateContractPermissions({ ...COMPLIANT_PERMS, administration: null });
  assert.equal(nullForbidden.forbiddenPermissions.administration, 'invalid(null)');

  const numExtra = evaluateContractPermissions({ ...COMPLIANT_PERMS, custom: 42 });
  assert.equal(numExtra.excessPermissions.custom, 'invalid(number)');

  const issuesWrite = evaluateContractPermissions({ ...COMPLIANT_PERMS, issues: 'write' });
  assert.equal(issuesWrite.errors.length, 0);
  assert.equal(Object.keys(issuesWrite.excessPermissions).length, 0);
});

test('getStatus live drift checks id match, org mismatch abort, pagination, and token revoke', async () => {
  const calls = [];
  const token = ['ghs', 'status', 'fixture'].join('_');
  const { service } = makeService({
    contentRepos: ['acme/content'],
    github: { appId: '102', installationId: '202', privateKeyPem: TEST_PEM },
    fetchImpl: async (url, init) => {
      calls.push({ method: init.method, url });
      assert.equal(init.redirect, 'manual');
      if (url.endsWith('/app')) return fakeRes(200, { id: 102, slug: 'acme-control-api' });
      if (url.endsWith('/app/installations/202')) {
        return fakeRes(200, {
          account: { login: 'other-org' },
          repository_selection: 'selected',
          suspended_at: null,
          permissions: COMPLIANT_PERMS,
        });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    },
  });
  const mismatch = await service.getStatus(HUB_ADMIN);
  assert.equal(mismatch.drift.ok, false);
  assert.equal(mismatch.drift.actualRepos.length, 0);
  assert.equal(mismatch.app.installationSettingsUrl, null);
  assert.ok(!calls.some((c) => c.url.includes('access_tokens')));

  // Multi-page compliant check + revoke verification.
  const revoked = [];
  const { service: okSvc } = makeService({
    contentRepos: ['acme/content'],
    github: { appId: '102', installationId: '202', privateKeyPem: TEST_PEM },
    fetchImpl: async (url, init) => {
      if (init.method === 'DELETE' && url.endsWith('/installation/token')) {
        revoked.push(init.headers.authorization);
        return fakeRes(204);
      }
      if (url.endsWith('/app')) return fakeRes(200, { id: 102, slug: 'acme-control-api' });
      if (url.endsWith('/app/installations/202')) {
        return fakeRes(200, {
          account: { login: 'acme' },
          repository_selection: 'selected',
          suspended_at: null,
          permissions: { ...COMPLIANT_PERMS, issues: 'write' },
        });
      }
      if (url.endsWith('/app/installations/202/access_tokens')) {
        return fakeRes(201, { token });
      }
      if (url.includes('/installation/repositories')) {
        return fakeRes(200, {
          total_count: 2,
          repositories: [{ full_name: 'acme/fleet' }, { full_name: 'acme/content' }],
        });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    },
  });
  const okStatus = await okSvc.getStatus(HUB_ADMIN);
  assert.equal(okStatus.step, 'ready');
  assert.equal(okStatus.drift.ok, true);
  assert.deepEqual(revoked, [`Bearer ${token}`]);
  assert.ok(!JSON.stringify(okStatus).includes(token));
  assert.ok(!JSON.stringify(okStatus).includes('PRIVATE KEY'));
});

test('convert -> discover-installation stores secrets, rejects drift with 409, and clears pending PEM', async () => {
  const token = ['ghs', 'discover', 'fixture'].join('_');
  const whSecret = ['fake', 'hook', 'fixture'].join('-');
  let perms = { ...COMPLIANT_PERMS };
  delete perms.actions;

  const { service, secretStore } = makeService({
    fetchImpl: async (url, init) => {
      if (init.method === 'DELETE' && url.endsWith('/installation/token')) return fakeRes(204);
      if (url.includes('/app-manifests/') && url.endsWith('/conversions')) {
        return fakeRes(201, {
          id: 55,
          slug: 'acme-control-api',
          pem: TEST_PEM,
          client_id: 'Iv1.testclient',
          webhook_secret: whSecret,
        });
      }
      if (url.includes('/app/installations?')) {
        return fakeRes(200, [{ id: 88, account: { login: 'acme' } }]);
      }
      if (url.endsWith('/app')) return fakeRes(200, { id: 55, slug: 'acme-control-api' });
      if (url.endsWith('/app/installations/88')) {
        return fakeRes(200, {
          account: { login: 'acme' },
          repository_selection: 'selected',
          suspended_at: null,
          permissions: perms,
        });
      }
      if (url.endsWith('/app/installations/88/access_tokens')) return fakeRes(201, { token });
      if (url.includes('/installation/repositories')) {
        return fakeRes(200, { total_count: 1, repositories: [{ full_name: 'acme/fleet' }] });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    },
  });

  const conv = await service.convertManifest(HUB_ADMIN, { code: 'oneTimeCode1234', org: 'acme' });
  assert.equal(conv.appId, '55');
  assert.equal(conv.staged, true);
  assert.deepEqual(conv.secretsWritten, []);
  assert.equal(secretStore.values.size, 0);
  assert.ok(!JSON.stringify(conv).includes('PRIVATE KEY'));
  assert.ok(!JSON.stringify(conv).includes(whSecret));
  assert.ok(service.pendingHandoff);

  // Status keeps live app/drift separate from staged pending onboarding metadata.
  const midStatus = await service.getStatus(HUB_ADMIN);
  assert.equal(midStatus.app.id, null);
  assert.equal(midStatus.pending.appId, '55');
  assert.equal(midStatus.pending.appSlug, 'acme-control-api');

  // Missing actions:write must return 409 and write ZERO production secrets.
  await assert.rejects(
    () => service.discoverInstallation(HUB_ADMIN, { org: 'acme' }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.body.drift.missingPermissions.actions, 'write');
      return true;
    },
  );
  assert.equal(secretStore.values.size, 0);

  // Grant actions:write -> writes full coherent credential set atomically and clears pendingHandoff.
  perms = { ...COMPLIANT_PERMS };
  const installed = await service.discoverInstallation(HUB_ADMIN, { org: 'acme' });
  assert.equal(installed.installationId, '88');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.appId), '55');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.installId), '88');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.privateKey), TEST_PEM);
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.clientId), 'Iv1.testclient');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.webhookSecret), whSecret);
  assert.equal(service.pendingHandoff, null);
});

test('importCredentials refuses write on revoke failure, refuses empty repo name, and never echoes PEM', async () => {
  const token = ['ghs', 'import', 'fixture'].join('_');
  let revokeStatus = 500;
  let repoName = 'acme/fleet';
  const { service, secretStore } = makeService({
    fetchImpl: async (url, init) => {
      if (init.method === 'DELETE' && url.endsWith('/installation/token')) {
        return fakeRes(revokeStatus);
      }
      if (url.endsWith('/app')) return fakeRes(200, { id: 77, slug: 'acme-control-api' });
      if (url.endsWith('/app/installations/99')) {
        return fakeRes(200, {
          account: { login: 'acme' },
          repository_selection: 'selected',
          suspended_at: null,
          permissions: COMPLIANT_PERMS,
        });
      }
      if (url.endsWith('/app/installations/99/access_tokens')) return fakeRes(201, { token });
      if (url.includes('/installation/repositories')) {
        return fakeRes(200, { repositories: [{ full_name: repoName }] });
      }
      throw new Error(`unexpected ${init.method} ${url}`);
    },
  });

  // Revoke failure -> 502, zero secrets written.
  await assert.rejects(
    () =>
      service.importCredentials(HUB_ADMIN, {
        org: 'acme',
        appId: '77',
        installationId: '99',
        privateKeyPem: TEST_PEM,
      }),
    { status: 502 },
  );
  assert.equal(secretStore.values.size, 0);

  // Empty repo name -> 409 drift, zero secrets written.
  revokeStatus = 204;
  repoName = '   ';
  await assert.rejects(
    () =>
      service.importCredentials(HUB_ADMIN, {
        org: 'acme',
        appId: '77',
        installationId: '99',
        privateKeyPem: TEST_PEM,
      }),
    { status: 409 },
  );
  assert.equal(secretStore.values.size, 0);

  // Compliant import -> writes ID, INSTALL_ID, PRIVATE_KEY; never echoes PEM.
  repoName = 'acme/fleet';
  const imported = await service.importCredentials(HUB_ADMIN, {
    org: 'acme',
    appId: '77',
    installationId: '99',
    privateKeyPem: TEST_PEM,
  });
  assert.equal(imported.installationId, '99');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.appId), '77');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.installId), '99');
  assert.equal(secretStore.values.get(DEPLOYMENT_APP_SECRETS.privateKey), TEST_PEM);
  assert.ok(!JSON.stringify(imported).includes('PRIVATE KEY'));
  assert.ok(!JSON.stringify(imported).includes(token));
});
