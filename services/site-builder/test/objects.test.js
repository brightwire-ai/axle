// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Object storage in the site builder (plan unit A3): the (bucket, name, token) helpers on the embedded objects
// interface against the fake Cloud Storage and Blob endpoints: listing with MD5s for the rsync comparison, uploads
// with cache-control, the generation/ETag build lock (create-only, replace over the held version, release only our
// version) and object URLs for both bucket forms.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const b = require('../build.js');

async function withStore(fn) {
  const { fakeStorage } = await import('./fake-storage.mjs');
  const s = await fakeStorage({ token: 'tok' });
  const saved = process.env.AZURE_BLOB_ENDPOINT;
  process.env.AZURE_BLOB_ENDPOINT = s.blobEndpoint;
  const realFetch = globalThis.fetch;
  // gs:// helpers talk to storage.googleapis.com: route that host to the fake.
  globalThis.fetch = (url, init) =>
    realFetch(String(url).replace('https://storage.googleapis.com', s.gcsEndpoint), init);
  try {
    await fn(s);
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.AZURE_BLOB_ENDPOINT;
    else process.env.AZURE_BLOB_ENDPOINT = saved;
    await s.close();
  }
}

for (const bucket of ['example-acme-docs', 'az://stax1prod/acme-docs']) {
  test(`${bucket}: upload with cache-control, list with md5 for rsync, download, conditional remove`, async () => {
    await withStore(async (s) => {
      await b.upload(
        bucket,
        'website/dev/index.html',
        Buffer.from('<h1>x</h1>'),
        'text/html; charset=utf-8',
        'tok',
        'no-cache',
      );
      await b.upload(
        bucket,
        'website/dev/_astro/a.css',
        Buffer.from('a{}'),
        'text/css',
        'tok',
        'public, max-age=31536000, immutable',
      );
      const stored = [...s.objects.entries()].find(([k]) =>
        k.endsWith('website/dev/index.html'),
      )[1];
      assert.strictEqual(stored.cacheControl, 'no-cache');
      assert.strictEqual(stored.contentType, 'text/html; charset=utf-8');
      const listed = await b.list(bucket, 'website/dev/', 'tok');
      assert.deepStrictEqual(
        listed.map((o) => o.name),
        ['website/dev/_astro/a.css', 'website/dev/index.html'],
      );
      assert.strictEqual(
        listed[1].md5Hash,
        crypto.createHash('md5').update('<h1>x</h1>').digest('base64'),
        'md5 matches the local rsync digest',
      );
      assert.strictEqual(
        (await b.download(bucket, 'website/dev/index.html', 'tok')).toString(),
        '<h1>x</h1>',
      );
      await assert.rejects(b.download(bucket, 'website/dev/missing.html', 'tok'), /404/);
      const gen = await b.objectGeneration(bucket, 'website/dev/index.html', 'tok');
      assert.ok(gen);
      assert.strictEqual(await b.objectGeneration(bucket, 'website/dev/missing.html', 'tok'), null);
      await b.remove(bucket, 'website/dev/index.html', 'tok', 'stale-version'); // lost precondition: kept, no throw
      assert.ok(await b.objectGeneration(bucket, 'website/dev/index.html', 'tok'));
      await b.remove(bucket, 'website/dev/index.html', 'tok', gen);
      await b.remove(bucket, 'website/dev/index.html', 'tok'); // absent: no throw
      assert.strictEqual(await b.objectGeneration(bucket, 'website/dev/index.html', 'tok'), null);
      assert.strictEqual(
        b.objectUrlOf(bucket, 'website/x'),
        bucket.startsWith('az://')
          ? 'az://stax1prod/acme-docs/website/x'
          : 'gs://example-acme-docs/website/x',
      );
    });
  });

  test(`${bucket}: the build lock is create-only, held by version, and released only by its holder`, async () => {
    await withStore(async () => {
      const env = { SITE_TARGET: 'dev', SITE_BUILD_LOCK_SECONDS: '600' };
      const held = await b.acquireBuildLock(env, bucket, 'website/dev/.build-lock', 'tok');
      assert.ok(held, 'first builder takes the lock');
      assert.strictEqual(
        await b.acquireBuildLock(env, bucket, 'website/dev/.build-lock', 'tok'),
        null,
        'a fresh lock is held',
      );
      const raced = await b.uploadIfMatch(
        bucket,
        'website/dev/.build-lock',
        Buffer.from('{}'),
        'application/json',
        'tok',
        '0',
      );
      assert.deepStrictEqual(
        raced,
        { ok: false, status: 412 },
        'create-only loses against an existing lock',
      );
      const stolen = await b.uploadIfMatch(
        bucket,
        'website/dev/.build-lock',
        Buffer.from('{}'),
        'application/json',
        'tok',
        held,
      );
      assert.ok(
        stolen.ok && stolen.generation && stolen.generation !== held,
        'replace over the held version',
      );
      assert.deepStrictEqual(
        await b.uploadIfMatch(
          bucket,
          'website/dev/.build-lock',
          Buffer.from('{}'),
          'application/json',
          'tok',
          held,
        ),
        { ok: false, status: 412 },
      );
    });
  });
}
