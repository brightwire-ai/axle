// biome-ignore lint/suspicious/noRedundantUseStrict: CommonJS script; the directive keeps strict mode
'use strict';
// Object storage in the docs builder (plan unit A3): the (bucket, name, token) helpers on the embedded objects
// interface against the fake Cloud Storage and Blob endpoints (listing with MD5s for the rsync comparison,
// cache-control on uploads, delete) for a bare GCS bucket and an az:// container.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const b = require('../build.js');

for (const bucket of ['example-acme-docs', 'az://stax1prod/acme-docs']) {
  test(`${bucket}: upload, list with md5, download, remove`, async () => {
    const { fakeStorage } = await import('./fake-storage.mjs');
    const s = await fakeStorage({ token: 'tok' });
    const saved = process.env.AZURE_BLOB_ENDPOINT;
    process.env.AZURE_BLOB_ENDPOINT = s.blobEndpoint;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (url, init) =>
      realFetch(String(url).replace('https://storage.googleapis.com', s.gcsEndpoint), init);
    try {
      await b.upload(
        bucket,
        'site/index.html',
        Buffer.from('<h1>docs</h1>'),
        'text/html; charset=utf-8',
        'tok',
        'no-cache',
      );
      await b.upload(
        bucket,
        'site/assets/app.js',
        Buffer.from('1'),
        'text/javascript',
        'tok',
        'public, max-age=31536000, immutable',
      );
      assert.strictEqual([...s.objects.values()][0].cacheControl, 'no-cache');
      const listed = await b.list(bucket, 'site/', 'tok');
      assert.deepStrictEqual(
        listed.map((o) => o.name),
        ['site/assets/app.js', 'site/index.html'],
      );
      assert.strictEqual(
        listed[1].md5Hash,
        crypto.createHash('md5').update('<h1>docs</h1>').digest('base64'),
      );
      assert.strictEqual(
        (await b.download(bucket, 'site/index.html', 'tok')).toString(),
        '<h1>docs</h1>',
      );
      await b.remove(bucket, 'site/index.html', 'tok');
      await b.remove(bucket, 'site/index.html', 'tok');
      assert.deepStrictEqual(
        (await b.list(bucket, 'site/', 'tok')).map((o) => o.name),
        ['site/assets/app.js'],
      );
      assert.ok(
        s.requests.every(
          (r) => r.headers.authorization === 'Bearer tok' || r.path.startsWith('/gcs-session/'),
        ),
      );
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.AZURE_BLOB_ENDPOINT;
      else process.env.AZURE_BLOB_ENDPOINT = saved;
      await s.close();
    }
  });
}
