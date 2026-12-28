// Canonical tests for the object URL parser and the objects interface (plan unit A3) against the fake GCS and
// Blob endpoints. Services carry byte-identical copies of url.js, objects.js and fake-storage.js
// (tools/objects/test.sh) plus their own integration tests.

import assert from 'node:assert/strict';
import test from 'node:test';
import { fakeStorage } from '../fake-storage.js';
import { CHUNK_UNIT, createObjects, isPreconditionFailed } from '../objects.js';
import {
  fillObjectUrl,
  isObjectUrl,
  joinObjectUrl,
  parseObjectUrl,
  relativeKey,
  toObjectUrl,
} from '../url.js';

test('url: gs://, az:// and bare bucket names; templates keep placeholders until filled', () => {
  assert.deepEqual(parseObjectUrl('gs://acme-backups/acme/state.tar.gz'), {
    scheme: 'gs',
    provider: 'gcp',
    bucket: 'acme-backups',
    account: null,
    container: 'acme-backups',
    key: 'acme/state.tar.gz',
    root: 'gs://acme-backups',
  });
  assert.deepEqual(parseObjectUrl('az://stax1hub/acme-audit/audit/2026/x.jsonl'), {
    scheme: 'az',
    provider: 'azure',
    bucket: 'acme-audit',
    account: 'stax1hub',
    container: 'acme-audit',
    key: 'audit/2026/x.jsonl',
    root: 'az://stax1hub/acme-audit',
  });
  assert.equal(
    parseObjectUrl('acme-backups').root,
    'gs://acme-backups',
    'a bare name is a GCS bucket',
  );
  assert.equal(toObjectUrl('acme-backups'), 'gs://acme-backups');
  assert.equal(toObjectUrl('az://stax1hub/acme-docs/'), 'az://stax1hub/acme-docs');
  assert.equal(parseObjectUrl('az://stax1hub/{slug}-audit').container, '{slug}-audit');
  assert.equal(
    fillObjectUrl('az://stax1hub/{slug}-audit', { slug: 'acme' }),
    'az://stax1hub/acme-audit',
  );
  assert.equal(fillObjectUrl('proj-{slug}-audit', { slug: 'acme' }), 'gs://proj-acme-audit');
  assert.throws(() => fillObjectUrl('az://stax1hub/{slug}-audit', {}), /unfilled placeholder/);
  for (const bad of [
    '',
    's3://b/k',
    'az://UPPER/c/k',
    'az://stax1hub',
    'az://stax1hub/a--b/k',
    'gs://-bad/k',
    'no-scheme/with/slash',
    'az://st/c/k',
  ]) {
    assert.equal(isObjectUrl(bad), false, bad);
  }
});

test('url: join and relativeKey never double or drop a slash', () => {
  assert.equal(
    joinObjectUrl('acme-backups', 'acme', 'state.tar.gz'),
    'gs://acme-backups/acme/state.tar.gz',
  );
  assert.equal(
    joinObjectUrl('az://stax1hub/acme-backups/', '/acme/', 'x'),
    'az://stax1hub/acme-backups/acme/x',
  );
  assert.equal(joinObjectUrl('gs://b/pre/'), 'gs://b/pre');
  assert.equal(
    relativeKey('az://stax1hub/web/website', 'az://stax1hub/web/website/dev/index.html'),
    'dev/index.html',
  );
  assert.equal(relativeKey('gs://b', 'gs://b/k'), 'k');
  assert.equal(relativeKey('gs://b/web', 'gs://b/website/x'), null);
  assert.equal(relativeKey('gs://b', 'gs://other/k'), null);
});

for (const [name, prefix] of [
  ['gcs', 'gs://acme-docs'],
  ['blob', 'az://stax1hub/acme-docs'],
]) {
  test(`${name}: put/get/head/exists/list/delete round trip with the identity token`, async () => {
    const s = await fakeStorage();
    const scopes = [];
    const objects = createObjects({
      token: async (scope) => {
        scopes.push(scope);
        return 'test-token';
      },
      gcsEndpoint: s.gcsEndpoint,
      blobEndpoint: s.blobEndpoint,
    });
    try {
      const put = await objects.put(`${prefix}/website/dev/index.html`, '<h1>hi</h1>', {
        contentType: 'text/html',
      });
      assert.equal(put.url, `${prefix}/website/dev/index.html`);
      await objects.put(`${prefix}/website/dev/a b&c.css`, Buffer.from('body{}'), {
        contentType: 'text/css',
      });
      await objects.put(`${prefix}/website/prod/index.html`, 'p');
      await objects.put(`${prefix}/other/x`, 'x');
      const got = await objects.get(`${prefix}/website/dev/index.html`);
      assert.equal(got.data.toString(), '<h1>hi</h1>');
      assert.equal(got.contentType, 'text/html');
      const part = await objects.get(`${prefix}/website/dev/index.html`, {
        range: { start: 1, end: 2 },
      });
      assert.equal(part.data.toString(), 'h1');
      assert.equal(await objects.get(`${prefix}/missing`), null);
      const head = await objects.head(`${prefix}/website/dev/a b&c.css`);
      assert.equal(head.size, 6);
      assert.equal(head.contentType, 'text/css');
      assert.equal(await objects.head(`${prefix}/missing`), null);
      assert.equal(await objects.exists(`${prefix}/website/prod/index.html`), true);
      assert.equal(await objects.exists(`${prefix}/nope`), false);
      // three objects under website/, two per fake page: exercises pageToken / marker paging
      const listed = await objects.list(`${prefix}/website/`);
      assert.deepEqual(
        listed.map((o) => o.key),
        ['website/dev/a b&c.css', 'website/dev/index.html', 'website/prod/index.html'],
      );
      assert.equal(listed[0].url, `${prefix}/website/dev/a b&c.css`);
      assert.equal(listed[1].size, 11);
      assert.equal((await objects.list(`${prefix}/website/`, { limit: 1 })).length, 1);
      assert.equal(await objects.delete(`${prefix}/other/x`), true);
      assert.equal(await objects.delete(`${prefix}/other/x`), false);
      assert.ok(
        scopes.length > 0 && scopes.every((x) => x === 'objects'),
        'every call asks for the objects scope',
      );
      assert.ok(
        s.requests
          .filter((r) => r.path.startsWith('/blob/'))
          .every((r) => r.headers['x-ms-version'] === '2024-11-04'),
        'every Blob call pins x-ms-version',
      );
    } finally {
      await s.close();
    }
  });

  test(`${name}: ifNoneMatch makes writes append-only`, async () => {
    const s = await fakeStorage();
    const objects = createObjects({
      token: async () => 'test-token',
      gcsEndpoint: s.gcsEndpoint,
      blobEndpoint: s.blobEndpoint,
    });
    try {
      await objects.put(`${prefix}/audit/1.jsonl`, '{}\n', {
        contentType: 'application/x-ndjson',
        ifNoneMatch: true,
      });
      await assert.rejects(
        objects.put(`${prefix}/audit/1.jsonl`, 'overwrite', { ifNoneMatch: true }),
        (err) => [409, 412].includes(err.status),
      );
      assert.equal((await objects.get(`${prefix}/audit/1.jsonl`)).data.toString(), '{}\n');
      if (name === 'blob')
        assert.equal(
          s.requests.filter((r) => r.method === 'PUT').at(-1).headers['if-none-match'],
          '*',
        );
      else
        assert.equal(
          s.requests.filter((r) => r.method === 'POST').at(-1).query.ifGenerationMatch,
          '0',
        );
    } finally {
      await s.close();
    }
  });

  test(`${name}: putStream commits a multi-chunk stream, retries a transient failure, and hashes what it sent`, async () => {
    const s = await fakeStorage();
    const objects = createObjects({
      token: async () => 'test-token',
      gcsEndpoint: s.gcsEndpoint,
      blobEndpoint: s.blobEndpoint,
      sleep: async () => {},
    });
    try {
      const data = Buffer.alloc(CHUNK_UNIT * 5 + 123, 7);
      const source = (async function* () {
        for (let i = 0; i < data.length; i += 100_000) yield data.subarray(i, i + 100_000);
      })();
      s.failNext(1, 503);
      const up = await objects.putStream(`${prefix}/acme/state.tar.gz`, source, {
        contentType: 'application/gzip',
        chunkBytes: CHUNK_UNIT * 2,
      });
      assert.equal(up.url, `${prefix}/acme/state.tar.gz`);
      assert.equal(up.bytes, data.length);
      const { createHash } = await import('node:crypto');
      assert.equal(up.sha256, createHash('sha256').update(data).digest('hex'));
      const back = await objects.get(`${prefix}/acme/state.tar.gz`);
      assert.ok(back.data.equals(data));
      assert.equal(back.contentType, 'application/gzip');
      // an empty stream lands an empty object
      const empty = await objects.putStream(`${prefix}/acme/empty`, (async function* () {})(), {
        chunkBytes: CHUNK_UNIT,
      });
      assert.equal(empty.bytes, 0);
      assert.equal((await objects.get(`${prefix}/acme/empty`)).size, 0);
    } finally {
      await s.close();
    }
  });

  test(`${name}: a source that throws never lands an object; a 4xx is final`, async () => {
    const s = await fakeStorage();
    const objects = createObjects({
      token: async () => 'test-token',
      gcsEndpoint: s.gcsEndpoint,
      blobEndpoint: s.blobEndpoint,
      sleep: async () => {},
    });
    try {
      const source = (async function* () {
        yield Buffer.alloc(CHUNK_UNIT * 3);
        throw new Error('tar exited 2');
      })();
      await assert.rejects(
        objects.putStream(`${prefix}/acme/broken.tar.gz`, source, { chunkBytes: CHUNK_UNIT }),
        /tar exited 2/,
      );
      assert.equal(await objects.exists(`${prefix}/acme/broken.tar.gz`), false);
      s.failNext(10, 403);
      await assert.rejects(objects.put(`${prefix}/x`, 'y'), (err) => err.status === 403);
      s.failNext(0);
    } finally {
      await s.close();
    }
  });
}

for (const [name, prefix] of [
  ['gcs', 'gs://acme-site'],
  ['blob', 'az://stax1hub/acme-site'],
]) {
  test(`${name}: cacheControl, version-matched put/delete (build locks), md5 + version in list and head`, async () => {
    const s = await fakeStorage();
    const objects = createObjects({
      token: async () => 'test-token',
      gcsEndpoint: s.gcsEndpoint,
      blobEndpoint: s.blobEndpoint,
    });
    try {
      const a = await objects.put(`${prefix}/website/dev/index.html`, '<p>a</p>', {
        contentType: 'text/html',
        cacheControl: 'no-cache',
      });
      const stored = [...s.objects.values()].at(-1);
      assert.equal(stored.cacheControl, 'no-cache');
      assert.equal(stored.contentType, 'text/html');
      assert.equal(stored.data.toString(), '<p>a</p>');
      const { createHash } = await import('node:crypto');
      const md5 = createHash('md5').update('<p>a</p>').digest('base64');
      const head = await objects.head(`${prefix}/website/dev/index.html`);
      assert.equal(head.md5, md5);
      assert.equal(String(head.version).replace(/"/g, ''), String(a.version).replace(/"/g, ''));
      const [listed] = await objects.list(`${prefix}/website/dev/`);
      assert.equal(listed.md5, md5);
      assert.ok(listed.version);
      // a lock: create-only, then replace only over the version we hold, release only our version
      const lock = await objects.put(`${prefix}/website/.lock`, '1', {
        contentType: 'application/json',
        cacheControl: 'no-store',
        ifNoneMatch: true,
      });
      await assert.rejects(
        objects.put(`${prefix}/website/.lock`, '2', { ifNoneMatch: true }),
        isPreconditionFailed,
      );
      const stolen = await objects.put(`${prefix}/website/.lock`, '3', { ifMatch: lock.version });
      await assert.rejects(
        objects.put(`${prefix}/website/.lock`, '4', { ifMatch: lock.version }),
        isPreconditionFailed,
      );
      await assert.rejects(
        objects.delete(`${prefix}/website/.lock`, { ifMatch: lock.version }),
        isPreconditionFailed,
      );
      assert.equal(
        await objects.delete(`${prefix}/website/.lock`, { ifMatch: stolen.version }),
        true,
      );
      assert.equal(await objects.exists(`${prefix}/website/.lock`), false);
    } finally {
      await s.close();
    }
  });
}

test('gcs putStream keeps the 256 KiB chunk rule; blob accepts any block size up to 4000 MiB', async () => {
  const objects = createObjects({ token: async () => 't' });
  await assert.rejects(
    objects.putStream('gs://b/o', (async function* () {})(), { chunkBytes: CHUNK_UNIT + 1 }),
    /multiple of 262144/,
  );
  await assert.rejects(
    objects.putStream('az://stax1hub/c1x/o', (async function* () {})(), { chunkBytes: 0 }),
    /positive integer/,
  );
});

test('blob: requests carry x-ms-version 2024-11-04, x-ms-date and the bearer; endpoint template takes {account}', async () => {
  const s = await fakeStorage();
  const objects = createObjects({ token: async () => 'test-token', blobEndpoint: s.blobEndpoint });
  try {
    await objects.put('az://stax1hub/acme-docs/k', 'v');
    const r = s.requests.at(-1);
    assert.equal(r.path, '/blob/stax1hub/acme-docs/k');
    assert.equal(r.headers['x-ms-version'], '2024-11-04');
    assert.ok(Date.parse(r.headers['x-ms-date']));
    assert.equal(r.headers.authorization, 'Bearer test-token');
    const wrong = createObjects({ token: async () => 'other', blobEndpoint: s.blobEndpoint });
    await assert.rejects(
      wrong.get('az://stax1hub/acme-docs/k'),
      (err) => err.status === 401 && err.code === 'InvalidAuthenticationInfo',
    );
  } finally {
    await s.close();
  }
});
