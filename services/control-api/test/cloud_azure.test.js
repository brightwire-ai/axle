import assert from 'node:assert/strict';
import test from 'node:test';
import { AzureKeyVaultSecrets } from '../src/cloud/azure.js';
import { createSecretsProvider } from '../src/cloud/index.js';
import { tenantVaultName } from '../src/cloud/names.js';

/** In-memory Key Vault + Entra token endpoint behind a fetch() double. */
function fakeAzure({ vaults = {}, tokenCalls = { n: 0 } } = {}) {
  const calls = [];
  const json = (status, body) => ({
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Map(),
  });
  const fetchImpl = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      auth: init.headers?.authorization || null,
      body: init.body,
    });
    const u = new URL(String(url));
    if (u.hostname === 'login.microsoftonline.com') {
      tokenCalls.n++;
      const form = new URLSearchParams(String(init.body));
      assert.equal(form.get('grant_type'), 'client_credentials');
      assert.equal(form.get('client_assertion'), 'projected-jwt');
      assert.equal(form.get('scope'), 'https://vault.azure.net/.default');
      return json(200, { access_token: `tok-${tokenCalls.n}`, expires_in: 3600 });
    }
    const vaultName = u.hostname.split('.')[0];
    const vault = vaults[vaultName];
    if (!vault) throw new Error(`getaddrinfo ENOTFOUND ${u.hostname}`);
    assert.match(init.headers?.authorization || '', /^Bearer tok-[0-9]+$/);
    const parts = u.pathname.split('/').filter(Boolean); // secrets, <name>, [versions]
    if (parts[0] !== 'secrets') return json(404, {});
    if (parts.length === 1) {
      return json(200, {
        value: Object.entries(vault).map(([name, v]) => ({
          id: `${u.origin}/secrets/${name}`,
          attributes: v.versions.at(-1).attributes,
          tags: v.versions.at(-1).tags,
        })),
      });
    }
    const name = decodeURIComponent(parts[1]);
    const entry = vault[name];
    if (parts[2] === 'versions') {
      if (!entry) return json(404, { error: { code: 'SecretNotFound' } });
      return json(200, {
        value: entry.versions.map((v, i) => ({
          id: `${u.origin}/secrets/${name}/v${i + 1}`,
          attributes: v.attributes,
          tags: v.tags,
        })),
      });
    }
    if ((init.method || 'GET') === 'PUT') {
      const body = JSON.parse(init.body);
      // biome-ignore lint/suspicious/noAssignInExpressions: assignment expression is intentional
      const e = (vault[name] ||= { versions: [] });
      e.versions.push({
        value: body.value,
        tags: body.tags,
        attributes: { enabled: true, created: 1_760_000_000 + e.versions.length },
      });
      return json(200, {
        id: `${u.origin}/secrets/${name}/v${e.versions.length}`,
        attributes: e.versions.at(-1).attributes,
      });
    }
    if (!entry) return json(404, { error: { code: 'SecretNotFound' } });
    const latest = entry.versions.at(-1);
    return json(200, {
      id: `${u.origin}/secrets/${name}/v${entry.versions.length}`,
      value: latest.value,
      attributes: latest.attributes,
      tags: latest.tags,
    });
  };
  return { fetchImpl, calls, vaults };
}

function client(fake, extra = {}) {
  return new AzureKeyVaultSecrets({
    tenantId: 't-1',
    clientId: 'c-1',
    federatedTokenFile: '/var/run/secrets/azure/tokens/azure-identity-token',
    keyVaultPrefix: 'ax1',
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt\n',
    tenantSlugs: async () => ['acme-law'],
    ...extra,
  });
}

test('create + addVersion writes the tenant vault with the logical name tag; exists/get/versions read metadata only', async () => {
  const fake = fakeAzure({
    vaults: { 'kv-ax1-platform': {}, [tenantVaultName('ax1', 'acme-law')]: {} },
  });
  const c = client(fake);
  assert.equal(await c.secretExists('tenant--acme-law--LLM_PROXY_KEY'), false);
  assert.equal(
    await c.createSecret('tenant--acme-law--LLM_PROXY_KEY', { 'axle-managed-by': 'control-api' }),
    true,
  );
  const version = await c.addSecretVersion('tenant--acme-law--LLM_PROXY_KEY', 'sk-123');
  assert.match(version, /\/secrets\/tenant--LLM-PROXY-KEY\/v1$/);
  const vault = fake.vaults[tenantVaultName('ax1', 'acme-law')];
  assert.deepEqual(vault['tenant--LLM-PROXY-KEY'].versions[0].tags, {
    'axle-managed-by': 'control-api',
    'axle-name': 'tenant--acme-law--LLM_PROXY_KEY',
  });
  assert.equal(await c.secretExists('tenant--acme-law--LLM_PROXY_KEY'), true);
  assert.equal(
    await c.createSecret('tenant--acme-law--LLM_PROXY_KEY'),
    false,
    'second create is a no-op',
  );
  const meta = await c.getSecret('tenant--acme-law--LLM_PROXY_KEY');
  assert.equal(meta.name, 'tenant--acme-law--LLM_PROXY_KEY');
  assert.deepEqual(meta.labels, { 'axle-managed-by': 'control-api' });
  assert.match(meta.createTime, /^2025-10-09T/);
  await c.addSecretVersion('tenant--acme-law--LLM_PROXY_KEY', 'sk-456');
  assert.equal(await c.countSecretVersions('tenant--acme-law--LLM_PROXY_KEY'), 2);
  const versions = await c.listSecretVersionsMeta('tenant--acme-law--LLM_PROXY_KEY');
  assert.deepEqual(
    versions.map((v) => v.id),
    ['v2', 'v1'],
  );
  assert.ok(versions.every((v) => v.state === 'ENABLED'));
  // metadata calls never hit the value endpoint
  assert.ok(
    fake.calls
      .filter((x) => x.method === 'GET')
      .every((x) => /\/versions\?|\/secrets\?/.test(x.url)),
  );
  // one token exchange served every call
  assert.equal(fake.calls.filter((x) => x.url.includes('login.microsoftonline.com')).length, 1);
});

test('accessSecretValue keeps the Teams-credential allow-list and reads the latest value', async () => {
  const slugVault = tenantVaultName('ax1', 'acme-law');
  const fake = fakeAzure({
    vaults: {
      [slugVault]: {
        'tenant--TENANT-MSTEAMS-APP-ID': {
          versions: [{ value: 'app-1', tags: {}, attributes: { enabled: true, created: 1 } }],
        },
      },
    },
  });
  const c = client(fake);
  assert.equal(await c.accessSecretValue('tenant--acme-law--TENANT_MSTEAMS_APP_ID'), 'app-1');
  assert.equal(await c.accessSecretValue('tenant--acme-law--TENANT_MSTEAMS_TENANT_ID'), null);
  await assert.rejects(c.accessSecretValue('tenant--acme-law--LLM_PROXY_KEY'), /not readable/);
  await assert.rejects(c.accessSecretValue('platform--hub--HUB_TOKEN'), /not readable/);
});

test('listSecrets walks the platform and tenant vaults, maps names back, honours the filter hint, skips missing vaults', async () => {
  const slugVault = tenantVaultName('ax1', 'acme-law');
  const fake = fakeAzure({
    vaults: {
      'kv-ax1-platform': {
        'platform--llm-proxy--MASTER-KEY': {
          versions: [
            {
              value: 'x',
              tags: { 'axle-name': 'platform--llm-proxy--MASTER_KEY' },
              attributes: { enabled: true, created: 10 },
            },
          ],
        },
        handmade: {
          versions: [{ value: 'x', tags: {}, attributes: { enabled: true, created: 10 } }],
        },
      },
      [slugVault]: {
        'tenant--MCP-TOKEN': {
          versions: [{ value: 'x', tags: {}, attributes: { enabled: true, created: 20 } }],
        },
        'int--sharepoint--CLIENT-SECRET': {
          versions: [
            {
              value: 'x',
              tags: { 'axle-name': 'int--sharepoint--acme-law--CLIENT_SECRET', env: 'prod' },
              attributes: { enabled: true, created: 30 },
            },
          ],
        },
      },
    },
  });
  const c = client(fake, { tenantSlugs: async () => ['acme-law', 'ghost-tenant'] });
  const all = await c.listSecrets({});
  assert.deepEqual(all.map((s) => s.name).sort(), [
    'int--sharepoint--acme-law--CLIENT_SECRET',
    'platform--llm-proxy--MASTER_KEY',
    'tenant--acme-law--MCP_TOKEN',
  ]);
  assert.deepEqual(all.find((s) => s.name.startsWith('int--')).labels, { env: 'prod' });
  assert.equal(c.warn.length, 1, 'the ghost tenant vault is skipped, not fatal');
  const narrowed = await c.listSecrets({ filter: 'name:"--acme-law--"' });
  assert.deepEqual(narrowed.map((s) => s.name).sort(), [
    'int--sharepoint--acme-law--CLIENT_SECRET',
    'tenant--acme-law--MCP_TOKEN',
  ]);
  const platform = await c.listSecrets({ filter: 'name:"platform--llm-proxy--"' });
  assert.deepEqual(
    platform.map((s) => s.name),
    ['platform--llm-proxy--MASTER_KEY'],
  );
});

test('admin names and non-logical names are refused before any request; token cache expires', async () => {
  const fake = fakeAzure({ vaults: { 'kv-ax1-platform': {} } });
  let t = 0;
  const c = client(fake, { now: () => t });
  await assert.rejects(c.secretExists('admin--GITHUB_APP_PRIVATE_KEY'), /break-glass/);
  await assert.rejects(c.addSecretVersion('not-a-name', 'x'), /logical/);
  assert.equal(fake.calls.length, 0);
  await c.secretExists('platform--hub--HUB_TOKEN');
  t = 3600 * 1000; // past expiry
  await c.secretExists('platform--hub--HUB_TOKEN');
  assert.equal(fake.calls.filter((x) => x.url.includes('login.microsoftonline.com')).length, 2);
});

test('createSecretsProvider returns the GcpClient on gcp and a Key Vault client on azure', () => {
  const gcp = { listSecrets() {} };
  assert.equal(createSecretsProvider({ cloud: { provider: 'gcp', azure: {} }, gcp }), gcp);
  const azure = createSecretsProvider({
    cloud: {
      provider: 'azure',
      azure: { tenantId: 't', clientId: 'c', federatedTokenFile: '/f', keyVaultPrefix: 'ax1' },
    },
  });
  assert.ok(azure instanceof AzureKeyVaultSecrets);
  assert.throws(
    () => createSecretsProvider({ cloud: { provider: 'azure', azure: { tenantId: 't' } } }),
    /required/,
  );
});

test('a new version of an existing secret keeps its ownership tags across fresh instances (seat key rotation)', async () => {
  const { PlankaSeats, seatSecretName } = await import('../src/specialist-planka-seats.js');
  const fake = fakeAzure({
    vaults: { 'kv-ax1-platform': {}, [tenantVaultName('ax1', 'acme-law')]: {} },
  });
  const slot = seatSecretName('acme-law', 'marketing');
  const keys = [];
  const users = [];
  const admin = {
    configured: () => true,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    async findUser(slug, username) {
      return users.find((u) => u.username === username) || null;
    },
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    async createUser(slug, u) {
      const x = { id: '501', ...u, role: 'boardUser', isDeactivated: false };
      users.push(x);
      return { ...x };
    },
    async mintKey() {
      const k = `seat-${keys.length}-${Math.random().toString(36).slice(2)}`;
      keys.push(k);
      return k;
    },
    async setDeactivated() {},
  };
  const seating = {
    async call() {
      return {};
    },
  };
  const audit = { async append() {} };
  const run = async (prev, opts) => {
    // A fresh process each time: new Key Vault client (no pending labels), new provisioner.
    const seats = new PlankaSeats({
      admin,
      seating,
      store: client(fake),
      audit,
      tenants: ['acme-law'],
      emailDomain: 'seats.example.test',
    });
    return seats.ensure('acme-law', 'marketing', { boards: ['101'] }, prev, opts);
  };
  let st = await run(null, {});
  assert.equal(st.status, 'active');
  st = await run(st, { rotate: true });
  assert.equal(st.status, 'active', 'rotation in a fresh instance passes the ownership check');
  st = await run(st, { rotate: true });
  assert.equal(st.status, 'active');
  const versions =
    fake.vaults[tenantVaultName('ax1', 'acme-law')]['int--planka--SEAT-MARKETING-API-KEY'].versions;
  assert.equal(versions.length, 3);
  for (const v of versions) {
    assert.equal(v.tags['axle-kind'], 'planka-seat');
    assert.equal(v.tags['axle-tenant'], 'acme-law');
    assert.equal(v.tags['axle-persona'], 'marketing');
    assert.equal(v.tags['axle-name'], slot);
  }
  assert.equal(versions.at(-1).value, keys.at(-1));
  // The value endpoint is never read for this.
  assert.ok(
    !fake.calls.some(
      (x) =>
        x.method === 'GET' &&
        /\/secrets\/int--planka--SEAT-MARKETING-API-KEY(\?|$)/.test(
          new URL(x.url).pathname + (new URL(x.url).search ? '?' : ''),
        ),
    ),
  );
  // A version written by someone else (foreign persona) stays refused, and a fresh write keeps its foreign tags.
  versions.push({
    value: 'x',
    tags: { ...versions.at(-1).tags, 'axle-persona': 'web-site' },
    attributes: { enabled: true, created: 1_770_000_000 },
  });
  const refused = await run(st, { rotate: true });
  assert.equal(refused.status, 'conflict');
});
