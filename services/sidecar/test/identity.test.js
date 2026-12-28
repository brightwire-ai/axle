import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Backup } from '../src/backup.js';
import { loadConfig } from '../src/config.js';
import {
  AZURE_SCOPES,
  AzureIdentity,
  createIdentity,
  EXPIRY_MARGIN_MS,
  GcpProviderIdentity,
} from '../src/identity.js';
import { createObjects } from '../src/objects/objects.js';
import { fakeStorage } from './fake-storage.js';

/** Fake metadata server + Entra authority + GCS behind a fetch() double; every call is recorded. */
function fakeEndpoints() {
  const calls = [];
  const json = (status, body) => ({
    ok: status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    headers: new Map(),
  });
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    calls.push({
      url: String(url),
      method: init.method || 'GET',
      body: init.body ? String(init.body) : null,
    });
    if (u.hostname === '169.254.169.254')
      return json(200, { access_token: `gcp-${++n}`, expires_in: 3599 });
    if (u.hostname === 'login.microsoftonline.com') {
      const form = new URLSearchParams(String(init.body));
      if (
        u.pathname !== '/tenant-1/oauth2/v2.0/token' ||
        form.get('client_assertion') !== 'projected-jwt'
      )
        return json(401, { error: 'invalid_client' });
      return json(200, { access_token: `az-${++n}-${form.get('scope')}`, expires_in: 3599 });
    }
    return json(500, { error: 'unexpected host' });
  };
  return { fetchImpl, calls };
}

test('azure: client_credentials with the projected assertion, one cached token per scope, refreshed inside the margin', async () => {
  const fake = fakeEndpoints();
  let t = 0;
  let reads = 0;
  const id = new AzureIdentity({
    tenantId: 'tenant-1',
    clientId: 'client-1',
    federatedTokenFile: '/var/run/secrets/azure/tokens/azure-identity-token',
    authorityHost: 'https://login.microsoftonline.com/',
    fetchImpl: fake.fetchImpl,
    readFileImpl: async (p) => {
      reads++;
      assert.equal(p, '/var/run/secrets/azure/tokens/azure-identity-token');
      return 'projected-jwt\n';
    },
    now: () => t,
  });
  assert.deepEqual(id.describe(), {
    provider: 'azure',
    mode: 'workload-identity',
    clientId: 'client-1',
    tenantId: 'tenant-1',
  });
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`);
  assert.equal(await id.token('objects'), `az-1-${AZURE_SCOPES.objects}`, 'cached');
  assert.equal(await id.token('secrets'), `az-2-${AZURE_SCOPES.secrets}`);
  assert.equal(
    await id.token('https://custom.example/.default'),
    'az-3-https://custom.example/.default',
  );
  const form = new URLSearchParams(fake.calls[0].body);
  assert.equal(fake.calls[0].method, 'POST');
  assert.equal(fake.calls[0].url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  assert.equal(form.get('grant_type'), 'client_credentials');
  assert.equal(
    form.get('client_assertion_type'),
    'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
  );
  assert.equal(form.get('client_id'), 'client-1');
  assert.equal(reads, 3, 'the assertion is re-read for every exchange');
  t = 3599 * 1000 - EXPIRY_MARGIN_MS + 1;
  assert.equal(
    await id.token('objects'),
    `az-4-${AZURE_SCOPES.objects}`,
    'refreshed five minutes before expiry',
  );
  const before = fake.calls.length;
  await Promise.all([id.token('graph'), id.token('graph')]);
  assert.equal(fake.calls.length - before, 1, 'concurrent callers share one exchange');
  assert.ok(
    fake.calls.every((c) => !c.url.includes('169.254.169.254')),
    'the metadata server is never called on azure',
  );
});

test('azure: errors name the stage and never carry the assertion; settings are checked up front', async () => {
  const fake = fakeEndpoints();
  const id = new AzureIdentity({
    tenantId: 'other',
    clientId: 'c',
    federatedTokenFile: '/f',
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => 'projected-jwt',
  });
  await assert.rejects(id.token('objects'), (err) => err.message === 'entra token: 401');
  const empty = new AzureIdentity({
    tenantId: 'tenant-1',
    clientId: 'c',
    federatedTokenFile: '/f',
    fetchImpl: fake.fetchImpl,
    readFileImpl: async () => '',
  });
  await assert.rejects(empty.token('objects'), /federated token file is empty/);
  assert.throws(
    () => new AzureIdentity({ tenantId: 't', clientId: 'c' }),
    /azure\.federatedTokenFile is required/,
  );
  assert.throws(() => createIdentity({ cloud: { provider: 'aws' } }), /unknown provider/);
});

test('gcp: createIdentity keeps the GcpIdentity path (metadata without a credential file) under the provider contract', async () => {
  const fake = fakeEndpoints();
  const id = createIdentity({
    cloud: { provider: 'gcp', azure: {} },
    gcpCredentialsPath: '',
    fetchImpl: fake.fetchImpl,
  });
  assert.ok(id instanceof GcpProviderIdentity);
  assert.deepEqual(id.describe(), { provider: 'gcp', mode: 'metadata' });
  assert.equal(await id.token('objects'), 'gcp-1');
  assert.equal(await id.token('secrets'), 'gcp-1', 'scope ignored and cached on gcp');
  assert.equal(fake.calls.length, 1);
  assert.ok(fake.calls[0].url.startsWith('http://169.254.169.254/'));
});

test('a backup on azure lands in Blob: Entra objects token, Put Block + Put Block List, manifest beside it; no metadata server, no GCS', async () => {
  const fake = fakeEndpoints();
  const storage = await fakeStorage({ token: 'az-1-https://storage.azure.com/.default' });
  const root = await fs.mkdtemp(join(tmpdir(), 'id-'));
  try {
    for (const d of ['overlay', 'workspace', 'memory', 'tenant-skills'])
      await fs.mkdir(join(root, d), { recursive: true });
    await fs.writeFile(join(root, 'overlay', 'agents.local.json5'), '{}\n');
    const identity = createIdentity({
      cloud: {
        provider: 'azure',
        azure: { tenantId: 'tenant-1', clientId: 'client-1', federatedTokenFile: '/f' },
      },
      fetchImpl: fake.fetchImpl,
      readFileImpl: async () => 'projected-jwt',
    });
    const objects = createObjects({
      token: (scope) => identity.token(scope),
      blobEndpoint: storage.blobEndpoint,
    });
    const audits = [];
    const controlApi = {
      enabled: true,
      async postAudit(type, payload) {
        audits.push({ type, payload });
      },
    };
    const config = {
      stateDir: root,
      backup: {
        bucket: 'az://stax1hub/acme-backups',
        include: ['overlay', 'workspace', 'memory', 'tenant-skills'],
        tmpDir: await fs.mkdtemp(join(tmpdir(), 'id-tmp-')),
        chunkBytes: 256 * 1024,
      },
    };
    // A tar stand-in that writes ~600 KiB, so the archive spans three 256 KiB blocks whatever tar the host has.
    const fakeTar = join(root, 'fake-tar.sh');
    await fs.writeFile(fakeTar, '#!/bin/sh\nhead -c 600000 /dev/urandom\n', { mode: 0o755 });
    const backup = new Backup({ config, objects, controlApi, slug: 'acme', tarCommand: fakeTar });
    const r = await backup.runOnce('manual');
    assert.equal(r.bytes, 600000);
    assert.match(r.object, /^az:\/\/stax1hub\/acme-backups\/acme\/state-.+\.tar\.gz$/);
    assert.equal(r.manifest, r.object.replace(/\.tar\.gz$/, '.manifest.json'));
    const archive = storage.objects.get(r.object.replace('az://', ''));
    assert.equal(archive.data.length, r.bytes);
    assert.equal(archive.contentType, 'application/gzip');
    assert.equal(
      JSON.parse(storage.objects.get(r.manifest.replace('az://', '')).data).sha256,
      r.sha256,
    );
    assert.equal(storage.requests.filter((q) => q.query.comp === 'block').length, 3);
    assert.equal(storage.requests.filter((q) => q.query.comp === 'blocklist').length, 1);
    assert.equal(fake.calls.length, 1, 'one Entra token exchange served every Blob call');
    assert.equal(fake.calls[0].url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
    assert.ok(
      audits.some((a) => a.type === 'sidecar.backup.completed'),
      JSON.stringify(audits),
    );
  } finally {
    await storage.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('config: AXLE_CLOUD_PROVIDER defaults to gcp; azure requires the webhook-injected AZURE_* variables', () => {
  const base = { AXLE_TENANT_SLUG: 'acme', AXLE_CONTROL_API_URL: 'http://control-api' };
  assert.deepEqual(loadConfig(base).cloud, {
    provider: 'gcp',
    azure: {
      tenantId: '',
      clientId: '',
      federatedTokenFile: '',
      authorityHost: 'https://login.microsoftonline.com',
      blobEndpoint: '',
    },
  });
  assert.throws(
    () => loadConfig({ ...base, AXLE_CLOUD_PROVIDER: 'azure' }),
    /AZURE_TENANT_ID is required when AXLE_CLOUD_PROVIDER=azure/,
  );
  assert.throws(() => loadConfig({ ...base, AXLE_CLOUD_PROVIDER: 'aws' }), /gcp or azure/);
  const az = loadConfig({
    ...base,
    AXLE_CLOUD_PROVIDER: 'azure',
    AZURE_TENANT_ID: 't',
    AZURE_CLIENT_ID: 'c',
    AZURE_FEDERATED_TOKEN_FILE: '/f',
    AZURE_AUTHORITY_HOST: 'https://login.microsoftonline.us',
  });
  assert.deepEqual(az.cloud, {
    provider: 'azure',
    azure: {
      tenantId: 't',
      clientId: 'c',
      federatedTokenFile: '/f',
      authorityHost: 'https://login.microsoftonline.us',
      blobEndpoint: '',
    },
  });
  assert.throws(
    () => loadConfig({ ...base, AXLE_BACKUP_BUCKET: 's3://x/y' }),
    /AXLE_BACKUP_BUCKET must be an object URL/,
  );
  assert.equal(
    loadConfig({ ...base, AXLE_BACKUP_BUCKET: 'az://stax1hub/acme-backups' }).backup.bucket,
    'az://stax1hub/acme-backups',
  );
});
