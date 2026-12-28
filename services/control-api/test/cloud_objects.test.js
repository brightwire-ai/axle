// Object storage in the Control API (plan unit A3): the audit stream writes one append-only object per event on
// both providers (gs:// keeps the pre-A3 URI and ifGenerationMatch=0; az:// uses If-None-Match: * on the immutable
// audit container), a storage failure never blocks the event, and the store follows config.cloud.

import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditStream } from '../src/audit.js';
import { createObjectStore } from '../src/cloud/index.js';
import { createObjects } from '../src/cloud/objects/objects.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { fakeStorage } from './fake-storage.js';

const pool = () => {
  const rows = [];
  return {
    rows,
    // biome-ignore lint/correctness/noUnusedFunctionParameters: parameter is part of the existing signature
    query: async (sql, args) => {
      rows.push(args);
      return { rows: [] };
    },
  };
};

for (const [provider, template, root] of [
  ['gcp', 'proj-{slug}-audit', 'gs://proj-acme-audit'],
  ['azure', 'az://stax1hub/{slug}-audit', 'az://stax1hub/acme-audit'],
]) {
  test(`${provider}: audit events land append-only at ${root}/audit/<date>/<ts>-<id>.jsonl and the row records the URI`, async () => {
    const s = await fakeStorage();
    try {
      const objects = createObjects({
        token: async () => 'test-token',
        gcsEndpoint: s.gcsEndpoint,
        blobEndpoint: s.blobEndpoint,
      });
      const p = pool();
      const audit = new AuditStream({ pool: p, objects, bucketTemplate: template });
      const ev = await audit.append({
        slug: 'acme',
        event: 'token.minted',
        actor: 'hub',
        data: { k: 1 },
      });
      assert.match(
        ev.objectUri,
        new RegExp(
          `^${root.replace(/[/.]/g, '\\$&')}/audit/\\d{4}/\\d{2}/\\d{2}/.+-${ev.id}\\.jsonl$`,
        ),
      );
      assert.equal(p.rows[0][7], ev.objectUri);
      const stored = await objects.get(ev.objectUri);
      assert.deepEqual(JSON.parse(stored.data.toString()), {
        id: ev.id,
        ts: ev.ts,
        slug: 'acme',
        event: 'token.minted',
        actor: 'hub',
        subject: '',
        data: { k: 1 },
      });
      assert.equal(stored.contentType, 'application/x-ndjson');
      const write = s.requests.find((r) => r.method === (provider === 'gcp' ? 'POST' : 'PUT'));
      if (provider === 'gcp') assert.equal(write.query.ifGenerationMatch, '0');
      else assert.equal(write.headers['if-none-match'], '*');
    } finally {
      await s.close();
    }
  });
}

test('a storage failure is logged, the row keeps object_uri null and the event still returns', async () => {
  const s = await fakeStorage();
  try {
    s.failNext(1, 403);
    const p = pool();
    const audit = new AuditStream({
      pool: p,
      objects: createObjects({ token: async () => 'test-token', blobEndpoint: s.blobEndpoint }),
      bucketTemplate: 'az://stax1hub/{slug}-audit',
    });
    const ev = await audit.append({ slug: 'acme', event: 'x', actor: 'hub' });
    assert.equal(ev.objectUri, null);
    assert.equal(p.rows[0][7], null);
  } finally {
    await s.close();
  }
});

test('createObjectStore: none without a cloud, objects on gcp with a project and always on azure', () => {
  const identity = { token: async () => 't' };
  assert.equal(
    createObjectStore({ cloud: { provider: 'gcp', azure: {} }, gcpProject: '', identity }),
    null,
  );
  assert.ok(
    createObjectStore({ cloud: { provider: 'gcp', azure: {} }, gcpProject: 'p', identity }),
  );
  const az = createObjectStore({
    cloud: {
      provider: 'azure',
      azure: { blobEndpoint: 'https://{account}.blob.core.usgovcloudapi.net' },
    },
    identity,
  });
  assert.equal(az.blob.base('stax1hub'), 'https://stax1hub.blob.core.usgovcloudapi.net');
});

test('config: bucket templates accept object URLs; the site template derives from an az:// audit template', () => {
  const base = { HUB_TOKEN: 'x'.repeat(40), DB_HOST: '10.0.0.1', DB_PASSWORD: 'pw' };
  const c = loadConfig({ ...base, AUDIT_BUCKET_TEMPLATE: 'az://stax1hub/{slug}-audit' });
  assert.equal(c.siteBucketTemplate, 'az://stax1hub/{slug}-docs');
  assert.equal(
    loadConfig({ ...base, AUDIT_BUCKET_TEMPLATE: 'proj-{slug}-audit' }).siteBucketTemplate,
    'proj-{slug}-docs',
  );
  assert.throws(() => loadConfig({ ...base, AUDIT_BUCKET_TEMPLATE: 's3://x/{slug}' }), ConfigError);
  assert.equal(
    loadConfig({ ...base, AZURE_BLOB_ENDPOINT: 'http://127.0.0.1:1/blob/{account}' }).cloud.azure
      .blobEndpoint,
    'http://127.0.0.1:1/blob/{account}',
  );
});
